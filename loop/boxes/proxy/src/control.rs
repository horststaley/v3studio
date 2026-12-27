//! The control socket, where the box launcher trades a box's ticket for a socket of its own, and
//! each box's socket, its one way out, for as long as the box's process runs and the warden
//! renews its session.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::config::Config;
use crate::keeper::{BoxProcess, Timing, keep};
use crate::log::{Entry, Log};
use crate::proxy::{Proxy, Session, now};
use crate::secret::{Secret, wipe};
use crate::sites::Held;
use crate::warden::Warden;

/// Most boxes with a live socket at once.
pub const MAX_BOXES: usize = 256;
/// Most connections at once from one box.
pub const MAX_PER_BOX: usize = 64;
/// Most connections at once from all boxes, a thread each and one more for a tunnel, which keeps the
/// proxy's threads well inside its unit's `TasksMax`.
pub const MAX_CONNECTIONS: usize = 1024;
/// Most control requests at once.
const MAX_CONTROL: usize = 16;
const CONTROL_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_LINE: u64 = 4096;

pub const CONTROL_SOCKET: &str = "control.sock";

pub struct Server {
    pub config: Config,
    pub proxy: Proxy,
    pub warden: Box<dyn Warden>,
    pub log: Arc<dyn Log>,
    /// When each box's session is renewed.
    pub timing: Timing,
    boxes: Arc<AtomicUsize>,
    connections: Arc<AtomicUsize>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Open {
    op: String,
    ticket: String,
}

impl Drop for Open {
    fn drop(&mut self) {
        // SAFETY: zeros keep the String valid UTF-8.
        wipe(unsafe { self.ticket.as_bytes_mut() });
    }
}

#[derive(Serialize)]
struct Reply<'a> {
    decision: &'a str,
    reasons: Vec<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    socket: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<u64>,
}

impl Server {
    pub fn new(config: Config, proxy: Proxy, warden: Box<dyn Warden>, log: Arc<dyn Log>) -> Server {
        Server {
            config,
            proxy,
            warden,
            log,
            timing: Timing::default(),
            boxes: Arc::new(AtomicUsize::new(0)),
            connections: Arc::new(AtomicUsize::new(0)),
        }
    }

    /// Serves the control socket until the process ends.
    pub fn run(self: Arc<Self>) -> Result<(), String> {
        let dir = &self.config.run_dir;
        remove_stale(dir);
        let path = dir.join(CONTROL_SOCKET);
        let listener = bind(&path)?;
        let busy = Arc::new(AtomicUsize::new(0));
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let Some(guard) = Slot::take(&busy, MAX_CONTROL) else {
                continue;
            };
            let server = Arc::clone(&self);
            // A thread that can't be made drops the request, not the proxy.
            let _ = std::thread::Builder::new().spawn(move || {
                let _guard = guard;
                server.control(stream);
            });
        }
        Ok(())
    }

    fn control(self: &Arc<Self>, mut stream: UnixStream) {
        let _ = stream.set_read_timeout(Some(CONTROL_TIMEOUT));
        let _ = stream.set_write_timeout(Some(CONTROL_TIMEOUT));
        let reply = match self.open(&stream) {
            Ok((socket, expires_at)) => serde_json::to_vec(&Reply {
                decision: "allow",
                reasons: vec!["a socket for the box"],
                socket: socket.to_str(),
                expires_at: Some(expires_at),
            }),
            Err(why) => serde_json::to_vec(&Reply {
                decision: "deny",
                reasons: vec![&why],
                socket: None,
                expires_at: None,
            }),
        };
        if let Ok(mut reply) = reply {
            reply.push(b'\n');
            let _ = stream.write_all(&reply);
        }
    }

    /// Claims the ticket the caller sends, and opens a socket for its session, which lasts while
    /// the caller's process runs: the launcher's inner half, which becomes the box's podman.
    fn open(self: &Arc<Self>, stream: &UnixStream) -> Result<(PathBuf, u64), String> {
        let uid = peer_uid(stream).ok_or("can't tell who asked")?;
        if !self.config.callers.contains(&uid) {
            return Err("only the box launcher may ask for a socket".into());
        }
        // Taken before the ticket is claimed, so a box whose process the proxy can't follow
        // never gets a session.
        let process = peer_process(stream).ok_or("can't tell which process asked")?;
        let mut line = Vec::new();
        let read = BufReader::new(stream.take(MAX_LINE)).read_until(b'\n', &mut line);
        let parsed = match read {
            Ok(_) if line.last() == Some(&b'\n') => serde_json::from_slice::<Open>(&line).ok(),
            _ => None,
        };
        wipe(&mut line);
        let open = parsed.ok_or("a malformed request")?;
        if open.op != "open" {
            return Err("the only request is open".into());
        }
        let Some(slot) = Slot::take(&self.boxes, MAX_BOXES) else {
            return Err(format!("{MAX_BOXES} boxes have sockets already"));
        };
        let claimed = self.warden.claim(&open.ticket)?;
        drop(open);
        let (ticket, key) = (claimed.session, Arc::new(claimed.key));
        // A session that opens no socket is ended with the warden at once, its token revoked.
        let abandon = |token: &Secret, why: String| {
            if let Err(failed) = self.warden.end(&key, token) {
                let _ = self.log.write(&Entry {
                    run: &ticket.run,
                    step: &ticket.step,
                    repo: &ticket.repo,
                    kind: "session",
                    host: None,
                    port: None,
                    route: None,
                    decision: "deny",
                    reason: &format!(
                        "the warden wasn't shown the session's end, so its tokens live out their hour: {failed}"
                    ),
                });
            }
            Err(why)
        };
        if ticket.expires_at <= now() {
            return abandon(&claimed.token, "the ticket has expired".into());
        }
        let allowlist = self.config.allowlist(&ticket.repo);
        let entry = |decision, reason| Entry {
            run: &ticket.run,
            step: &ticket.step,
            repo: &ticket.repo,
            kind: "open",
            host: None,
            port: None,
            route: None,
            decision,
            reason,
        };
        let Some(allowlist) = allowlist else {
            let _ = self
                .log
                .write(&entry("deny", "no allowlist names the repo"));
            return abandon(
                &claimed.token,
                "no allowlist names the session's repo".into(),
            );
        };
        let path = match random_hex() {
            Ok(name) => self.config.run_dir.join(format!("box-{name}.sock")),
            Err(why) => return abandon(&claimed.token, why),
        };
        let listener = match bind(&path) {
            Ok(listener) => listener,
            Err(why) => return abandon(&claimed.token, why),
        };
        if self
            .log
            .write(&entry("allow", "a socket for the box"))
            .is_err()
        {
            let _ = std::fs::remove_file(&path);
            return abandon(&claimed.token, "can't log the box's socket".into());
        }
        let mut session = Session::new(
            ticket.run.clone(),
            ticket.step.clone(),
            ticket.repo.clone(),
            allowlist,
            ticket.expires_at,
            ticket.deadline,
            claimed.token,
        );
        session.sites = ticket.sites.then(Held::default);
        let session = Arc::new(session);
        let expires_at = session.end();
        // The keeper first: a socket no keeper renews and ends isn't served.
        let server = Arc::clone(self);
        let (kept, kept_key) = (Arc::clone(&session), Arc::clone(&key));
        let keeper = std::thread::Builder::new().spawn(move || {
            keep(
                &kept,
                &kept_key,
                &process,
                server.warden.as_ref(),
                server.log.as_ref(),
                &server.timing,
            );
        });
        if keeper.is_err() {
            session.finish();
            let _ = std::fs::remove_file(&path);
            return abandon(
                &session.token(),
                "can't start keeping the box's session".into(),
            );
        }
        let server = Arc::clone(self);
        let socket = path.clone();
        let served = Arc::clone(&session);
        let spawned = std::thread::Builder::new().spawn(move || {
            let _slot = slot;
            server.serve_box(listener, &socket, served);
        });
        if spawned.is_err() {
            // Logged first, since the keeper's own line can only say the grant ended. The keeper
            // ends the session, and tells the warden.
            let _ = self
                .log
                .write(&entry("deny", "can't start serving the box's socket"));
            session.finish();
            let _ = std::fs::remove_file(&path);
            return Err("can't start serving the box's socket".into());
        }
        Ok((path, expires_at))
    }

    /// Takes the box's connections until its session ends, then removes its socket.
    fn serve_box(self: &Arc<Self>, listener: UnixListener, path: &Path, session: Arc<Session>) {
        let busy = Arc::new(AtomicUsize::new(0));
        while !session.expired() {
            if !readable(&listener, 1000) {
                continue;
            }
            let Ok((stream, _)) = listener.accept() else {
                // Out of descriptors, say: the connection stays pending, so wait a little
                // rather than spin on it.
                std::thread::sleep(std::time::Duration::from_millis(100));
                continue;
            };
            if !peer_uid(&stream).is_some_and(|uid| self.config.callers.contains(&uid)) {
                continue;
            }
            let Some(guard) = Slot::take(&busy, MAX_PER_BOX) else {
                continue;
            };
            let Some(all) = Slot::take(&self.connections, MAX_CONNECTIONS) else {
                continue;
            };
            let server = Arc::clone(self);
            let session = Arc::clone(&session);
            // A thread that can't be made drops the connection, not the proxy.
            let _ = std::thread::Builder::new().spawn(move || {
                let _guard = (guard, all);
                server.proxy.serve(Box::new(stream), &session);
            });
        }
        let _ = std::fs::remove_file(path);
    }
}

/// A place counted against a limit, given back when dropped.
struct Slot(Arc<AtomicUsize>);

impl Slot {
    fn take(count: &Arc<AtomicUsize>, max: usize) -> Option<Slot> {
        count
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                (n < max).then_some(n + 1)
            })
            .ok()
            .map(|_| Slot(Arc::clone(count)))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Binds a socket at `path` that the agents' group may connect to: mode 0660, in a folder whose
/// set-group-id bit gives each socket the agents' group. A socket left at the path is replaced.
fn bind(path: &Path) -> Result<UnixListener, String> {
    if let Ok(meta) = std::fs::symlink_metadata(path)
        && meta.file_type().is_socket()
    {
        let _ = std::fs::remove_file(path);
    }
    let listener = UnixListener::bind(path)
        .map_err(|e| format!("can't make {}: {}", path.display(), e.kind()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o660))
        .map_err(|e| format!("can't set {}'s mode: {}", path.display(), e.kind()))?;
    Ok(listener)
}

/// Removes box sockets a proxy that stopped left behind: no box can use them now.
fn remove_stale(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let euid = unsafe { libc::geteuid() };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let ours = name.starts_with("box-") && name.ends_with(".sock");
        if let Ok(meta) = entry.metadata()
            && ours
            && meta.file_type().is_socket()
            && meta.uid() == euid
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn readable(listener: &UnixListener, timeout_ms: i32) -> bool {
    let mut fds = [libc::pollfd {
        fd: listener.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    }];
    // SAFETY: one valid pollfd for the listener, which outlives the call.
    let n = unsafe { libc::poll(fds.as_mut_ptr(), 1, timeout_ms) };
    n > 0 && fds[0].revents & libc::POLLIN != 0
}

/// The process at the other end, as it was when it connected, by a pidfd the kernel gives for
/// it: no pid that a new process could take.
fn peer_process(stream: &UnixStream) -> Option<BoxProcess> {
    // Linux's own number for it, the same on every architecture the proxy builds for.
    const SO_PEERPIDFD: libc::c_int = 77;
    let mut fd: libc::c_int = -1;
    let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
    // SAFETY: `fd` and `len` are valid for the call and sized for an int.
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            SO_PEERPIDFD,
            (&mut fd as *mut libc::c_int).cast(),
            &mut len,
        )
    };
    if rc != 0 || fd < 0 || len as usize != std::mem::size_of::<libc::c_int>() {
        return None;
    }
    // SAFETY: the kernel made the descriptor for this call alone.
    Some(BoxProcess::new(unsafe { OwnedFd::from_raw_fd(fd) }))
}

/// The uid of the process at the other end, as the kernel says.
pub fn peer_uid(stream: &UnixStream) -> Option<u32> {
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: `cred` and `len` are valid for the call and sized for SO_PEERCRED.
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    (rc == 0 && len as usize == std::mem::size_of::<libc::ucred>()).then_some(cred.uid)
}

fn random_hex() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    let mut filled = 0;
    while filled < bytes.len() {
        // SAFETY: writes at most the rest of `bytes`.
        let n = unsafe {
            libc::getrandom(bytes[filled..].as_mut_ptr().cast(), bytes.len() - filled, 0)
        };
        if n <= 0 {
            return Err("no randomness for a socket's name".into());
        }
        filled += n as usize;
    }
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
