//! The audit log: one JSON record per line, each holding the digest of the line before it.

use std::collections::{BTreeMap, VecDeque};
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, ErrorKind, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::digest::sha256_hex;
use crate::request::Selector;

/// The format version each record carries.
pub const VERSION: u32 = 1;
/// The `prev` of the first record.
pub const GENESIS: &str = "0000000000000000000000000000000000000000000000000000000000000000";
/// Most records one explain answer holds: the newest ones.
pub const MAX_EXPLAIN: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    pub v: u32,
    pub seq: u64,
    /// Unix seconds.
    pub time: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer: Option<Peer>,
    /// The request's op, or "invalid" for one that didn't parse.
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<String>,
    /// For a check, its principal, action and resource as Cedar names them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// SHA-256 of each input, by name; "request" is the whole request line.
    pub inputs: BTreeMap<String, String>,
    pub decision: Verdict,
    pub policy_version: String,
    pub reasons: Vec<String>,
    /// SHA-256 of the previous record's line, without its newline.
    pub prev: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Allow,
    Deny,
}

/// Who sent a request, as the kernel reports the socket's peer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Peer {
    pub uid: u32,
    pub gid: u32,
    pub pid: i32,
}

impl Record {
    pub fn new(time: u64, peer: Option<Peer>, op: &str) -> Self {
        Record {
            v: VERSION,
            seq: 0,
            time,
            peer,
            op: op.to_owned(),
            run: None,
            pr: None,
            subject: None,
            inputs: BTreeMap::new(),
            decision: Verdict::Deny,
            policy_version: String::new(),
            reasons: Vec::new(),
            prev: String::new(),
        }
    }

    fn matches(&self, selector: &Selector) -> bool {
        match selector {
            Selector::Run(run) => self.run.as_ref() == Some(run),
            Selector::Pr(pr) => self.pr.as_ref() == Some(pr),
            Selector::Time { from, to } => (*from..=*to).contains(&self.time),
        }
    }
}

#[derive(Debug)]
pub struct AuditLog {
    path: PathBuf,
    file: File,
    next_seq: u64,
    prev: String,
    /// Set after a failed write, which may have left part of a line: every later append fails.
    broken: bool,
}

impl AuditLog {
    /// Opens the log for appending, after checking every record's sequence and chain.
    pub fn open(path: &Path) -> Result<Self, String> {
        let (next_seq, prev) = match open_read(path) {
            Ok(file) => verify(file).map_err(|e| format!("{}: {e}", path.display()))?,
            Err(e) if e.kind() == ErrorKind::NotFound => (1, GENESIS.to_owned()),
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        let file = OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(AuditLog {
            path: path.to_path_buf(),
            file,
            next_seq,
            prev,
            broken: false,
        })
    }

    /// Appends `record`, giving it the next sequence number and the chain's digest, and syncs it
    /// to disk. Returns its sequence number.
    pub fn append(&mut self, mut record: Record) -> Result<u64, String> {
        if self.broken {
            return Err("an earlier write failed; restart the warden to check the log".into());
        }
        record.v = VERSION;
        record.seq = self.next_seq;
        record.prev = self.prev.clone();
        let mut line = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
        let digest = sha256_hex(&line);
        line.push(b'\n');
        if let Err(e) = self
            .file
            .write_all(&line)
            .and_then(|()| self.file.sync_data())
        {
            self.broken = true;
            return Err(format!("writing {}: {e}", self.path.display()));
        }
        self.next_seq += 1;
        self.prev = digest;
        Ok(record.seq)
    }

    /// The newest records `selector` matches, at most `MAX_EXPLAIN`, and whether older ones
    /// were left out.
    pub fn explain(&self, selector: &Selector) -> Result<(Vec<Record>, bool), String> {
        let file = open_read(&self.path).map_err(|e| format!("{}: {e}", self.path.display()))?;
        let mut found = VecDeque::new();
        let mut truncated = false;
        for line in BufReader::new(file).lines() {
            let line = line.map_err(|e| format!("{}: {e}", self.path.display()))?;
            let record: Record =
                serde_json::from_str(&line).map_err(|e| format!("{}: {e}", self.path.display()))?;
            if record.matches(selector) {
                if found.len() == MAX_EXPLAIN {
                    found.pop_front();
                    truncated = true;
                }
                found.push_back(record);
            }
        }
        Ok((found.into(), truncated))
    }
}

fn open_read(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

/// Checks every line's sequence number and chain digest. Returns the next sequence number and
/// the last line's digest.
pub fn verify(file: impl std::io::Read) -> Result<(u64, String), String> {
    let mut reader = BufReader::new(file);
    let (mut next_seq, mut prev) = (1u64, GENESIS.to_owned());
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = reader
            .read_until(b'\n', &mut line)
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok((next_seq, prev));
        }
        if line.pop() != Some(b'\n') {
            return Err(format!("record {next_seq} is cut short (no newline)"));
        }
        let record: Record = serde_json::from_slice(&line)
            .map_err(|e| format!("record {next_seq} doesn't parse: {e}"))?;
        if record.seq != next_seq {
            return Err(format!("record {next_seq} has seq {}", record.seq));
        }
        if record.prev != prev {
            return Err(format!(
                "record {next_seq} doesn't chain to the one before it"
            ));
        }
        prev = sha256_hex(&line);
        next_seq += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_log(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("loop-warden-audit-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("audit.log")
    }

    #[test]
    fn appends_a_chain_that_reopens() {
        let path = temp_log("chain");
        let mut log = AuditLog::open(&path).unwrap();
        for i in 0..3 {
            let mut record = Record::new(100 + i, None, "check");
            record.run = Some(format!("r{}", i % 2));
            assert_eq!(log.append(record).unwrap(), i + 1);
        }
        drop(log);
        let mut log = AuditLog::open(&path).unwrap();
        assert_eq!(log.append(Record::new(200, None, "explain")).unwrap(), 4);
        let (found, truncated) = log.explain(&Selector::Run("r0".into())).unwrap();
        assert_eq!(found.iter().map(|r| r.seq).collect::<Vec<_>>(), [1, 3]);
        assert!(!truncated);
        let (found, _) = log.explain(&Selector::Time { from: 101, to: 200 }).unwrap();
        assert_eq!(found.iter().map(|r| r.seq).collect::<Vec<_>>(), [2, 3, 4]);
    }

    #[test]
    fn refuses_to_open_a_tampered_log() {
        let path = temp_log("tamper");
        let mut log = AuditLog::open(&path).unwrap();
        for i in 0..3 {
            log.append(Record::new(i, None, "check")).unwrap();
        }
        drop(log);
        let text = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, text.replacen("\"time\":1", "\"time\":9", 1)).unwrap();
        assert!(
            AuditLog::open(&path)
                .unwrap_err()
                .contains("record 3 doesn't chain")
        );
        let lines: Vec<&str> = text.lines().collect();
        std::fs::write(&path, format!("{}\n{}\n", lines[0], lines[2])).unwrap();
        assert!(
            AuditLog::open(&path)
                .unwrap_err()
                .contains("record 2 has seq 3")
        );
        std::fs::write(&path, &text[..text.len() - 1]).unwrap();
        assert!(AuditLog::open(&path).unwrap_err().contains("cut short"));
    }

    #[test]
    fn keeps_the_newest_explain_matches() {
        let path = temp_log("explain");
        let mut log = AuditLog::open(&path).unwrap();
        for i in 0..(MAX_EXPLAIN as u64 + 5) {
            let mut record = Record::new(i, None, "check");
            record.pr = Some("o/r#1".into());
            log.append(record).unwrap();
        }
        let (found, truncated) = log.explain(&Selector::Pr("o/r#1".into())).unwrap();
        assert!(truncated);
        assert_eq!(found.len(), MAX_EXPLAIN);
        assert_eq!(found[0].seq, 6);
    }
}
