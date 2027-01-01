//! The Unix socket: one thread a connection, one request each.

use std::io::{self, ErrorKind, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use crate::request::{Code, MAX_LINE};
use crate::store::{self, Saved};
use crate::vault::{Outside, Vault};

const MAX_CONNECTIONS: usize = 16;
/// How long a peer may take to send its line, and to take its reply.
const PEER: Duration = Duration::from_secs(10);
/// The warden asks V3 Studio, for which it takes 15 seconds at most. A use asks it twice.
/// V3 Studio's server waits 45 for the store.
const WARDEN: Duration = Duration::from_secs(20);

/// The machine the service runs on.
pub struct Machine {
    pub store: PathBuf,
    /// The file of the owner's Yeses.
    pub uses: PathBuf,
    pub warden: PathBuf,
}

impl Outside for Machine {
    fn read(&self) -> Option<Vec<u8>> {
        std::fs::read(&self.store).ok()
    }

    fn ask_warden(&self, line: &str) -> Option<Vec<u8>> {
        ask(&self.warden, line).ok().flatten()
    }

    fn save(&self, file: &[u8]) -> Saved {
        store::replace(&self.store, file)
    }

    fn read_uses(&self) -> Result<Option<Vec<u8>>, Code> {
        match std::fs::read(&self.uses) {
            Ok(file) => Ok(Some(file)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(_) => Err(Code::Damaged),
        }
    }

    fn save_uses(&self, file: &[u8]) -> Saved {
        store::replace(&self.uses, file)
    }

    fn now(&self) -> u64 {
        // A clock before 1970 is before every Yes, so none is live.
        UNIX_EPOCH.elapsed().map_or(0, |since| since.as_secs())
    }

    fn log(&self, line: &str) {
        // Unlike eprintln, no panic if the log is gone: the change is made.
        let _ = writeln!(io::stderr(), "loop-vault: {line}");
    }
}

fn ask(warden: &Path, line: &str) -> io::Result<Option<Vec<u8>>> {
    let deadline = Instant::now() + WARDEN;
    let mut stream = UnixStream::connect(warden)?;
    write_by(&mut stream, line.as_bytes(), deadline)?;
    Ok(match read_line_by(&mut stream, deadline)? {
        Line::Whole(answer) => Some(answer),
        Line::TooLong(_) | Line::None => None,
    })
}

/// Answers each connection of `incoming`, a listener's, whose next one waits there for a free place.
pub fn serve<O: Outside + Send + Sync + 'static>(
    mut incoming: impl Iterator<Item = io::Result<UnixStream>>,
    vault: Vault<O>,
) {
    let vault = Arc::new(vault);
    let places = Arc::new(Places::default());
    loop {
        let place = Place::wait_for(&places);
        let stream = match incoming.next() {
            Some(Ok(stream)) => stream,
            Some(Err(_)) => {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            None => return,
        };
        let vault = Arc::clone(&vault);
        // A thread that can't start drops the connection.
        let _ = std::thread::Builder::new().spawn(move || {
            let _place = place;
            let _ = connection(stream, &vault);
        });
    }
}

/// How many connections are open, and the word that one closed.
#[derive(Default)]
struct Places {
    taken: Mutex<usize>,
    freed: Condvar,
}

/// One of the `MAX_CONNECTIONS`, free again when dropped.
struct Place(Arc<Places>);

impl Place {
    fn wait_for(places: &Arc<Places>) -> Self {
        let taken = places.taken.lock().unwrap();
        let full = |taken: &mut usize| *taken >= MAX_CONNECTIONS;
        *places.freed.wait_while(taken, full).unwrap() += 1;
        Place(Arc::clone(places))
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        *self.0.taken.lock().unwrap() -= 1;
        self.0.freed.notify_one();
    }
}

fn connection<O: Outside>(mut stream: UnixStream, vault: &Vault<O>) -> io::Result<()> {
    let line = match read_line_by(&mut stream, Instant::now() + PEER)? {
        Line::Whole(line) | Line::TooLong(line) => line,
        Line::None => return Ok(()),
    };
    let reply = vault.answer(&line);
    write_by(&mut stream, &reply, Instant::now() + PEER)
}

enum Line {
    /// Without its newline.
    Whole(Vec<u8>),
    /// More than `MAX_LINE` bytes came with no newline: those bytes.
    TooLong(Vec<u8>),
    /// The peer stopped before a newline.
    None,
}

/// Reads to the first newline; what comes after it counts for nothing.
fn read_line_by(stream: &mut UnixStream, deadline: Instant) -> io::Result<Line> {
    let mut line = Vec::new();
    let mut chunk = [0; 4096];
    loop {
        stream.set_read_timeout(Some(left(deadline)?))?;
        let read = match stream.read(&mut chunk) {
            Ok(0) => return Ok(Line::None),
            Ok(read) => read,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        let newline = chunk[..read].iter().position(|&byte| byte == b'\n');
        line.extend_from_slice(&chunk[..newline.unwrap_or(read)]);
        if line.len() > MAX_LINE {
            return Ok(Line::TooLong(line));
        }
        if newline.is_some() {
            return Ok(Line::Whole(line));
        }
    }
}

fn write_by(stream: &mut UnixStream, bytes: &[u8], deadline: Instant) -> io::Result<()> {
    let mut rest = bytes;
    while !rest.is_empty() {
        stream.set_write_timeout(Some(left(deadline)?))?;
        // One write of a lot can wait out the time once for each part of it; a small one can't.
        match stream.write(&rest[..rest.len().min(4096)]) {
            Ok(0) => return Err(ErrorKind::WriteZero.into()),
            Ok(written) => rest = &rest[written..],
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn left(deadline: Instant) -> io::Result<Duration> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(ErrorKind::TimedOut.into());
    }
    Ok(left)
}
