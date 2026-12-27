//! The host log: one JSON line for every host a session reaches or is refused.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// What one line says. It names hosts and routes, never a path, a header or a body, so nothing
/// a request carries, the credentials the proxy adds among it, can reach the log. Of an answer
/// it names at most a key of its usage, saying why it's charged its reservation.
#[derive(Debug, Serialize)]
pub struct Entry<'a> {
    pub run: &'a str,
    pub step: &'a str,
    pub repo: &'a str,
    /// `open`, `connect` (allowed only to a dispatcher), `tunnel` for one's end, `route`, `mcp`,
    /// `refused`, or `usage` for what a model request was charged.
    pub kind: &'a str,
    pub host: Option<&'a str>,
    pub port: Option<u16>,
    pub route: Option<&'a str>,
    pub decision: &'a str,
    pub reason: &'a str,
}

#[derive(Serialize)]
struct Line<'a> {
    time: u64,
    #[serde(flatten)]
    entry: &'a Entry<'a>,
}

/// A line the log couldn't take.
#[derive(Debug)]
pub struct Unwritten;

pub trait Log: Send + Sync {
    /// Writes the line; a request whose line can't be written is refused.
    fn write(&self, entry: &Entry<'_>) -> Result<(), Unwritten>;
}

pub struct HostLog {
    file: Mutex<File>,
}

impl HostLog {
    /// Opens the log to append, making it if missing: mode 0600, owned by the proxy's user, in
    /// a folder no one else may write.
    pub fn open(path: &Path) -> Result<HostLog, String> {
        let euid = unsafe { libc::geteuid() };
        let dir = path
            .parent()
            .ok_or_else(|| format!("{} has no folder", path.display()))?;
        let meta = std::fs::metadata(dir)
            .map_err(|e| format!("can't read {}: {}", dir.display(), e.kind()))?;
        if meta.uid() != euid || meta.mode() & 0o022 != 0 {
            return Err(format!(
                "{} must be owned by uid {euid} and writable by no one else",
                dir.display()
            ));
        }
        let file = OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
            .map_err(|e| format!("can't open {}: {}", path.display(), e.kind()))?;
        let meta = file
            .metadata()
            .map_err(|e| format!("can't read {}: {}", path.display(), e.kind()))?;
        if !meta.is_file() || meta.uid() != euid || meta.mode() & 0o077 != 0 {
            return Err(format!(
                "{} must be a file owned by uid {euid}, mode 0600",
                path.display()
            ));
        }
        Ok(HostLog {
            file: Mutex::new(file),
        })
    }
}

pub fn line(entry: &Entry<'_>) -> Vec<u8> {
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut out = serde_json::to_vec(&Line { time, entry }).expect("an entry serializes");
    out.push(b'\n');
    out
}

impl Log for HostLog {
    fn write(&self, entry: &Entry<'_>) -> Result<(), Unwritten> {
        let bytes = line(entry);
        let mut file = self.file.lock().unwrap_or_else(|e| e.into_inner());
        // One write of the whole line, to a file opened to append: lines never interleave.
        file.write_all(&bytes).map_err(|_| Unwritten)
    }
}

/// A log kept in memory, for tests.
#[derive(Default)]
pub struct MemoryLog {
    pub lines: Mutex<Vec<String>>,
    pub fail: std::sync::atomic::AtomicBool,
}

impl Log for MemoryLog {
    fn write(&self, entry: &Entry<'_>) -> Result<(), Unwritten> {
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(Unwritten);
        }
        let text = String::from_utf8(line(entry)).expect("JSON is UTF-8");
        self.lines
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(text);
        Ok(())
    }
}
