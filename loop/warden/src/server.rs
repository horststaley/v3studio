//! The Unix socket: one thread per connection, a few connections at once.

use std::io::{BufRead, BufReader, ErrorKind, Write};
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::audit::Peer;
use crate::rate::TokenBucket;
use crate::request::MAX_LINE;
use crate::secret::wipe;
use crate::warden::{Reply, Warden};

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub max_connections: usize,
    pub burst: u64,
    pub per_second: u64,
    /// A connection that doesn't send a whole line within this long is closed.
    pub idle: Duration,
    /// A reply the peer doesn't read whole within this long closes the connection.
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

pub fn serve(listener: UnixListener, warden: Arc<Warden>, limits: Limits) {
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
            let _ = send(&mut stream, &warden.too_many_connections(), limits.write);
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

/// Serves one connection until it closes, is slow to send a line, sends an over-long line or
/// goes over its rate.
pub fn connection(stream: UnixStream, warden: &Warden, limits: Limits) -> std::io::Result<()> {
    let peer = peer_of(&stream);
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);
    let mut bucket = TokenBucket::new(limits.burst, limits.per_second, Instant::now());
    let mut line = Vec::new();
    loop {
        line.clear();
        match read_line(&mut reader, &mut line, limits.idle) {
            Ok(true) => {}
            Ok(false) => return Ok(()),
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                return Ok(());
            }
            Err(e) => return Err(e),
        }
        if line.last() == Some(&b'\n') {
            line.pop();
        }
        let too_long = line.len() > MAX_LINE;
        let over_rate = !bucket.take(Instant::now());
        let reply = if over_rate && !too_long {
            warden.refuse_over_rate(&line, peer, unix_now())
        } else {
            warden.handle(&line, peer, unix_now())
        };
        // The line may hold a ticket, a session's key or a token.
        wipe(&mut line);
        let sent = send(&mut writer, &reply, limits.write);
        if sent.is_err() {
            // A token no one got is revoked.
            warden.undelivered(&reply, peer, unix_now());
        }
        match sent {
            Ok(()) => {}
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                return Ok(());
            }
            Err(e) => return Err(e),
        }
        if too_long || over_rate {
            return Ok(());
        }
    }
}

/// Reads up to a newline, or `MAX_LINE + 1` bytes, all of which must come within `within`: a
/// timeout on each read alone would let a client trickle a byte at a time and hold its
/// connection forever. Returns false at the end of the stream with nothing read.
fn read_line(
    reader: &mut BufReader<UnixStream>,
    line: &mut Vec<u8>,
    within: Duration,
) -> std::io::Result<bool> {
    let deadline = Instant::now() + within;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(ErrorKind::TimedOut.into());
        }
        reader.get_ref().set_read_timeout(Some(left))?;
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(!line.is_empty());
        }
        let room = (MAX_LINE + 1 - line.len()).min(available.len());
        let (taken, done) = match available[..room].iter().position(|&b| b == b'\n') {
            Some(newline) => (newline + 1, true),
            None => (room, line.len() + room > MAX_LINE),
        };
        line.extend_from_slice(&available[..taken]);
        reader.consume(taken);
        if done {
            return Ok(true);
        }
    }
}

/// A writer that only counts what it's given.
struct Count(usize);

impl Write for Count {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 += bytes.len();
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Bytes wiped when dropped.
struct Wiped(Vec<u8>);

impl Drop for Wiped {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

/// Writes one reply line, all of which must be taken within `within`: a timeout on each write
/// alone would let a slow reader hold its connection forever.
fn send(stream: &mut UnixStream, reply: &Reply, within: Duration) -> std::io::Result<()> {
    // A grant's reply holds its token and ticket, so it's wiped once sent, or not. Measured
    // first, so the buffer never grows and leaves a copy behind in the one it outgrew.
    let mut size = Count(0);
    serde_json::to_writer(&mut size, reply).map_err(std::io::Error::other)?;
    let mut out = Wiped(Vec::with_capacity(size.0 + 1));
    serde_json::to_writer(&mut out.0, reply).map_err(std::io::Error::other)?;
    out.0.push(b'\n');
    let deadline = Instant::now() + within;
    let mut rest = &out.0[..];
    while !rest.is_empty() {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(ErrorKind::TimedOut.into());
        }
        stream.set_write_timeout(Some(left))?;
        // One write of a large buffer can wait out the timeout once per chunk; small ones can't.
        match stream.write(&rest[..rest.len().min(4096)]) {
            Ok(0) => return Err(ErrorKind::WriteZero.into()),
            Ok(n) => rest = &rest[n..],
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

pub fn unix_now() -> u64 {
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
