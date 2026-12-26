//! Keeps a box's session for as long as its box runs: renews the session's GitHub token with the
//! warden before each grant ends, has each token it renews past revoked once no request carries
//! it, and ends the session when the box's process exits, its time is up, the warden refuses, or
//! a grant ends unrenewed.

use std::os::fd::{AsRawFd, OwnedFd};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use crate::log::{Entry, Log};
use crate::proxy::{Session, now};
use crate::secret::Secret;
use crate::warden::{Refusal, Warden};

/// When the keeper acts.
#[derive(Debug, Clone)]
pub struct Timing {
    /// Renew once the grant has this many seconds left.
    pub renew_before: u64,
    /// Ask again this often while the warden can't be asked.
    pub retry_every: Duration,
    /// How often the keeper looks: at most this long passes between the box's process exiting
    /// and its session ending.
    pub tick: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing {
            renew_before: 600,
            retry_every: Duration::from_secs(30),
            tick: Duration::from_secs(1),
        }
    }
}

/// The process that asked for the box's socket, which becomes the box's `podman run`: when it
/// exits, the box has ended.
pub struct BoxProcess(OwnedFd);

impl BoxProcess {
    /// The process a pidfd names.
    pub fn new(pidfd: OwnedFd) -> BoxProcess {
        BoxProcess(pidfd)
    }

    /// A pidfd for the process `pid`, for tests: the proxy takes its own from the connection.
    pub fn of_pid(pid: u32) -> std::io::Result<BoxProcess> {
        // SAFETY: pidfd_open takes a pid and flags, and returns a new descriptor or -1.
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: the descriptor is new and ours alone.
        Ok(BoxProcess(unsafe {
            std::os::fd::FromRawFd::from_raw_fd(fd as i32)
        }))
    }

    /// Waits up to `wait` for the process to exit: whether it has. A pidfd that can't be polled
    /// counts as an exit, so the session ends.
    fn exited(&self, wait: Duration) -> bool {
        let mut fds = [libc::pollfd {
            fd: self.0.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        }];
        let ms = wait.as_millis().min(i32::MAX as u128) as i32;
        // SAFETY: one valid pollfd for the pidfd, which outlives the call.
        let n = unsafe { libc::poll(fds.as_mut_ptr(), 1, ms) };
        if n < 0 {
            return std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted;
        }
        n > 0
    }
}

/// Keeps `session` until it ends, then ends it with the warden: the tokens it renewed past
/// revoked, and its last with the session.
pub fn keep(
    session: &Session,
    key: &Secret,
    process: &BoxProcess,
    warden: &dyn Warden,
    log: &dyn Log,
    timing: &Timing,
) {
    let note = |decision: &str, reason: &str| {
        let _ = log.write(&Entry {
            run: &session.run,
            step: &session.step,
            repo: &session.repo,
            kind: "session",
            host: None,
            port: None,
            route: None,
            decision,
            reason,
        });
    };
    let mut retired: Vec<Arc<Secret>> = Vec::new();
    let exited = AtomicBool::new(false);
    let why = std::thread::scope(|scope| {
        // The box's process is watched apart, so a slow warden never holds its end up.
        let watch = std::thread::Builder::new().spawn_scoped(scope, || {
            while !session.expired() {
                if process.exited(timing.tick) {
                    exited.store(true, Ordering::SeqCst);
                    session.finish();
                }
            }
        });
        let why = if watch.is_err() {
            "the box's process can't be watched".to_owned()
        } else {
            renew_until_the_end(session, key, warden, timing, &exited, &mut retired, &note)
        };
        // Ends the watch too.
        session.finish();
        why
    });
    note("deny", &format!("the box's session ended: {why}"));
    for token in retired {
        if let Err(why) = warden.revoke(key, &token) {
            note(
                "deny",
                &format!("a token renewed past wasn't shown revoked: {why}"),
            );
        }
    }
    if let Err(why) = warden.end(key, &session.token()) {
        note(
            "deny",
            &format!(
                "the warden wasn't shown the session's end, so its tokens live out their hour: {why}"
            ),
        );
    }
}

/// Renews `session` while it lasts, revoking each token renewed past once no request carries it,
/// and says why it ended.
fn renew_until_the_end(
    session: &Session,
    key: &Secret,
    warden: &dyn Warden,
    timing: &Timing,
    exited: &AtomicBool,
    retired: &mut Vec<Arc<Secret>>,
    note: &dyn Fn(&str, &str),
) -> String {
    let mut next_try = Instant::now();
    loop {
        // A token no request carries any more is revoked, first: the warden may take a while,
        // and what follows is decided after.
        retired.retain(|token| {
            if Arc::strong_count(token) > 1 {
                return true;
            }
            if let Err(why) = warden.revoke(key, token) {
                note(
                    "deny",
                    &format!("a token renewed past wasn't shown revoked: {why}"),
                );
            }
            false
        });
        if exited.load(Ordering::SeqCst) {
            return "the box's process ended".to_owned();
        }
        let now = now();
        if now >= session.deadline {
            return "the box's time limit is up".to_owned();
        }
        if now >= session.end() {
            // The watch marks an exit before it ends the session, so an end it caused says so.
            if exited.load(Ordering::SeqCst) {
                return "the box's process ended".to_owned();
            }
            return "its grant ended unrenewed".to_owned();
        }
        let end = session.end();
        if end < session.deadline
            && end.saturating_sub(now) <= timing.renew_before
            && Instant::now() >= next_try
        {
            match warden.renew(key) {
                Ok(renewed) => {
                    // A renewal that comes once the process has ended, or the session has, is
                    // dropped, not taken: the warden revokes it with the session's end.
                    if exited.load(Ordering::SeqCst) {
                        return "the box's process ended".to_owned();
                    }
                    let Some(old) = session.renew(renewed.token, renewed.expires_at) else {
                        note("deny", "a renewal came after the session had ended");
                        continue;
                    };
                    retired.push(old);
                    // Asked again no sooner, should the token's end come early too, but well
                    // before a short token's end, so a healthy warden is asked in time.
                    let left =
                        Duration::from_secs(session.end().saturating_sub(crate::proxy::now()) / 2);
                    next_try = Instant::now() + timing.retry_every.min(left);
                    note("allow", &format!("renewed until {}", session.end()));
                }
                Err(Refusal {
                    unavailable: true,
                    why,
                }) => {
                    next_try = Instant::now() + timing.retry_every;
                    note("deny", &format!("not renewed yet, asking again: {why}"));
                }
                Err(refusal) => {
                    // The process may have ended while the warden was asked.
                    if exited.load(Ordering::SeqCst) {
                        return "the box's process ended".to_owned();
                    }
                    return refusal.why;
                }
            }
        }
        std::thread::sleep(timing.tick);
    }
}
