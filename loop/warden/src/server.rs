//! The Unix socket: one thread per connection, a few connections at once.

use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::audit::Peer;
use crate::rate::TokenBucket;
use crate::request::MAX_LINE;
use crate::warden::Warden;

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub max_connections: usize,
    pub burst: u64,
    pub per_second: u64,
    /// A connection that sends nothing for this long is closed.
    pub idle: Duration,
    /// A reply the peer doesn't read within this long closes the connection.
    pub write: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_connections: 16,
            burst: 20,
            per_second: 10,
            idle: Duration::from_secs(60),
            write: Duration::from_secs(10),
        }
    }
}

pub fn serve(listener: UnixListener, warden: Arc<Mutex<Warden>>, limits: Limits) {
    let active = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming() {
        let mut stream = match stream {
            Ok(stream) => stream,
            Err(e) => {
                eprintln!("loop-warden: accept: {e}");
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
        };
        if active.fetch_add(1, Ordering::SeqCst) >= limits.max_connections {
            active.fetch_sub(1, Ordering::SeqCst);
            let _ = stream.set_write_timeout(Some(limits.write));
            let _ = stream.write_all(br#"{"decision":"deny","reasons":["too many connections"]}"#);
            let _ = stream.write_all(b"\n");
            continue;
        }
        let warden = Arc::clone(&warden);
        let guard = ActiveGuard(Arc::clone(&active));
        let spawned = std::thread::Builder::new()
            .name("connection".into())
            .spawn(move || {
                let _guard = guard;
                if let Err(e) = connection(stream, &warden, limits) {
                    eprintln!("loop-warden: connection: {e}");
                }
            });
        if let Err(e) = spawned {
            eprintln!("loop-warden: spawning a connection thread: {e}");
        }
    }
}

struct ActiveGuard(Arc<AtomicUsize>);

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Serves one connection until it closes, idles out, sends an over-long line or goes over its rate.
pub fn connection(
    stream: UnixStream,
    warden: &Mutex<Warden>,
    limits: Limits,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(limits.idle))?;
    stream.set_write_timeout(Some(limits.write))?;
    let peer = peer_of(&stream);
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);
    let mut bucket = TokenBucket::new(limits.burst, limits.per_second, Instant::now());
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = match (&mut reader)
            .take(MAX_LINE as u64 + 1)
            .read_until(b'\n', &mut line)
        {
            Ok(read) => read,
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                return Ok(());
            }
            Err(e) => return Err(e),
        };
        if read == 0 {
            return Ok(());
        }
        if line.last() == Some(&b'\n') {
            line.pop();
        }
        let too_long = line.len() > MAX_LINE;
        let over_rate = !bucket.take(Instant::now());
        let reply = {
            let mut warden = warden
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if over_rate && !too_long {
                warden.refuse(
                    &line,
                    peer,
                    unix_now(),
                    "over the connection's request rate",
                )
            } else {
                warden.handle(&line, peer, unix_now())
            }
        };
        let mut out = serde_json::to_vec(&reply).map_err(std::io::Error::other)?;
        out.push(b'\n');
        writer.write_all(&out)?;
        if too_long || over_rate {
            return Ok(());
        }
    }
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

#[cfg(not(target_os = "linux"))]
fn peer_of(_stream: &UnixStream) -> Option<Peer> {
    None
}

#[cfg(target_os = "linux")]
fn peer_of(stream: &UnixStream) -> Option<Peer> {
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: `cred` and `len` are valid for writes, and `len` holds `cred`'s size.
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&raw mut cred).cast(),
            &raw mut len,
        )
    };
    (rc == 0 && len as usize == std::mem::size_of::<libc::ucred>()).then_some(Peer {
        uid: cred.uid,
        gid: cred.gid,
        pid: cred.pid,
    })
}
