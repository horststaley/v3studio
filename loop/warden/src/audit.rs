//! The audit log: one JSON record per line, each holding the digest of the line before it.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Seek, SeekFrom, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::digest::sha256_hex;
use crate::holds::{HoldChange, Holds};
use crate::request::Selector;

/// The format version each record carries.
pub const VERSION: u32 = 1;
/// The `prev` of the first record.
pub(crate) const GENESIS: &str = "0000000000000000000000000000000000000000000000000000000000000000";
/// Most records one explain answer holds: the newest ones.
pub const MAX_EXPLAIN: usize = 100;
/// Most bytes of records one explain answer holds, so a few answers can't exhaust memory.
pub const MAX_EXPLAIN_BYTES: usize = 1024 * 1024;
/// Most of the log one explain reads, from its end, so the log's growth can't make an explain
/// hold its connection for long.
pub(crate) const MAX_EXPLAIN_SCAN: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    pub v: u32,
    pub seq: u64,
    /// Unix seconds.
    pub time: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer: Option<Peer>,
    /// The request's op, "invalid" for one that didn't parse, or "recover" for a policy found
    /// saved without its record.
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<String>,
    /// For a credentials or spend request, the run's step it's for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    /// For a check or credentials request, its principal, action and resource as Cedar names
    /// them; for a forbid or permit, its policy id; for a gate, the head.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// SHA-256 of each input, by name; "request" is the whole request line.
    pub inputs: BTreeMap<String, String>,
    pub decision: Verdict,
    pub policy_version: String,
    pub reasons: Vec<String>,
    /// For credentials handed out: the repo and when its token expires, and nothing else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant: Option<Grant>,
    /// For a spend allowed: the project and how much.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spend: Option<Spent>,
    /// For a hold or release: the PR, and the hold a release ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold: Option<HoldChange>,
    /// SHA-256 of the previous record's line, without its newline.
    pub prev: String,
}

/// A token handed out, as the log keeps it: never the token, only its repo, role and expiry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    pub repo: String,
    /// The step's role the token was minted for, which decided its permissions. Empty in a
    /// record from before roles.
    #[serde(default)]
    pub role: String,
    /// Unix seconds.
    pub expires_at: u64,
}

/// A spend allowed, in millionths of a US dollar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Spent {
    pub project: String,
    pub usd_micros: u64,
    /// A reservation, which counts until a usage record settles it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reserve: bool,
    /// For a usage record: the seq of the reservation it settles, charging this in its place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settles: Option<u64>,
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
            step: None,
            subject: None,
            inputs: BTreeMap::new(),
            decision: Verdict::Deny,
            policy_version: String::new(),
            reasons: Vec::new(),
            grant: None,
            spend: None,
            hold: None,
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
    /// Set when a failed write couldn't be undone: every later append fails.
    broken: bool,
    /// The log's length up to its last synced record, which explain reads no further than.
    synced: Arc<AtomicU64>,
    /// The holds in force, as the log's records left them when it was opened.
    holds: Holds,
    /// Makes the next append fail after writing its record, as if it couldn't be undone.
    #[cfg(test)]
    fail_after_writing: bool,
}

/// Why an append failed, and whether its record may be in the log all the same: it is when the
/// write couldn't be cut back off.
#[derive(Debug)]
pub struct AppendError {
    pub message: String,
    pub may_remain: bool,
}

impl AuditLog {
    /// Opens the log for appending, locks it against a second warden, and checks every
    /// record's sequence and chain.
    pub fn open(path: &Path) -> Result<Self, String> {
        let at = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
        let file = OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(|e| at(&e))?;
        // The log's folder entry must outlast a crash too, or a fresh log would restart the chain.
        let dir = match path.parent() {
            Some(dir) if !dir.as_os_str().is_empty() => dir,
            _ => Path::new("."),
        };
        File::open(dir)
            .and_then(|d| d.sync_all())
            .map_err(|e| at(&e))?;
        // The lock lasts as long as `file`.
        if file.try_lock().is_err() {
            return Err(at(&"another warden has it open"));
        }
        let (next_seq, prev, holds) =
            verify(open_read(path).map_err(|e| at(&e))?).map_err(|e| at(&e))?;
        let len = file.metadata().map_err(|e| at(&e))?.len();
        Ok(AuditLog {
            path: path.to_path_buf(),
            file,
            next_seq,
            prev,
            broken: false,
            synced: Arc::new(AtomicU64::new(len)),
            holds,
            #[cfg(test)]
            fail_after_writing: false,
        })
    }

    /// The log's length up to its last synced record, kept current as records are added.
    pub fn synced(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.synced)
    }

    #[cfg(test)]
    pub(crate) fn fail_next_after_writing(&mut self) {
        self.fail_after_writing = true;
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// The holds the log's records left in force when it was opened; empty once taken.
    pub fn take_holds(&mut self) -> Holds {
        std::mem::take(&mut self.holds)
    }

    /// Gives `record` the version, sequence number and chain digest it will be written with, so
    /// a caller holding the log can check the line it is about to write.
    pub fn stamp(&self, record: &mut Record) {
        record.v = VERSION;
        record.seq = self.next_seq;
        record.prev = self.prev.clone();
    }

    /// Appends `record`, giving it the next sequence number and the chain's digest, and syncs it
    /// to disk. Returns its sequence number. A failed write is cut back off the file.
    pub fn append(&mut self, mut record: Record) -> Result<u64, AppendError> {
        let failed = |message: String, may_remain| AppendError {
            message,
            may_remain,
        };
        if self.broken {
            return Err(failed(
                "an earlier write couldn't be undone; restart the warden to check the log".into(),
                false,
            ));
        }
        self.stamp(&mut record);
        let mut line = serde_json::to_vec(&record).map_err(|e| failed(e.to_string(), false))?;
        let digest = sha256_hex(&line);
        line.push(b'\n');
        let before = self.synced.load(Ordering::Acquire);
        let written = self
            .file
            .write_all(&line)
            .and_then(|()| self.file.sync_data());
        #[cfg(test)]
        if std::mem::take(&mut self.fail_after_writing) {
            self.broken = true;
            return Err(failed("failing after writing, for a test".into(), true));
        }
        if let Err(e) = written {
            let undone = self
                .file
                .set_len(before)
                .and_then(|()| self.file.sync_data());
            self.broken = undone.is_err();
            return Err(failed(
                format!("writing {}: {e}", self.path.display()),
                self.broken,
            ));
        }
        self.synced
            .store(before + line.len() as u64, Ordering::Release);
        self.next_seq += 1;
        self.prev = digest;
        Ok(record.seq)
    }
}

/// The newest records `selector` matches in the first `synced` bytes of the log at `path`, at
/// most `MAX_EXPLAIN` of them and `MAX_EXPLAIN_BYTES` of their lines, searching only the last
/// `MAX_EXPLAIN_SCAN` of those bytes; and whether any matching ones were left out, or older
/// ones went unsearched. Takes no lock, and reads no record that isn't synced yet.
pub fn explain(
    path: &Path,
    synced: u64,
    selector: &Selector,
) -> Result<(Vec<Record>, bool), String> {
    explain_within(path, synced, MAX_EXPLAIN_SCAN, selector)
}

fn explain_within(
    path: &Path,
    synced: u64,
    scan: u64,
    selector: &Selector,
) -> Result<(Vec<Record>, bool), String> {
    let at = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
    let mut file = open_read(path).map_err(|e| at(&e))?;
    // Start one byte before the window and skip to the first line that begins in it; that byte
    // is the previous line's newline when the window starts on a line.
    let start = synced.saturating_sub(scan).saturating_sub(1);
    file.seek(SeekFrom::Start(start)).map_err(|e| at(&e))?;
    let mut reader = BufReader::new(std::io::Read::take(file, synced - start));
    let mut found = VecDeque::new();
    let (mut bytes, mut truncated) = (0usize, start > 0);
    let mut line = Vec::new();
    if start > 0 {
        reader.read_until(b'\n', &mut line).map_err(|e| at(&e))?;
    }
    loop {
        line.clear();
        reader.read_until(b'\n', &mut line).map_err(|e| at(&e))?;
        if line.pop() != Some(b'\n') {
            return Ok((found.into_iter().map(|(r, _)| r).collect(), truncated));
        }
        let record: Record = serde_json::from_slice(&line).map_err(|e| at(&e))?;
        if record.matches(selector) {
            if line.len() > MAX_EXPLAIN_BYTES {
                truncated = true;
                continue;
            }
            found.push_back((record, line.len()));
            bytes += line.len();
            while found.len() > MAX_EXPLAIN || bytes > MAX_EXPLAIN_BYTES {
                if let Some((_, len)) = found.pop_front() {
                    bytes -= len;
                }
                truncated = true;
            }
        }
    }
}

/// The policy ids of every forbid and permit the log records as added.
pub fn recorded_policies(path: &Path) -> Result<HashSet<String>, String> {
    let at = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
    let mut found = HashSet::new();
    let mut reader = BufReader::new(open_read(path).map_err(|e| at(&e))?);
    let mut line = Vec::new();
    loop {
        line.clear();
        reader.read_until(b'\n', &mut line).map_err(|e| at(&e))?;
        if line.pop() != Some(b'\n') {
            return Ok(found);
        }
        let record: Record = serde_json::from_slice(&line).map_err(|e| at(&e))?;
        if matches!(record.op.as_str(), "forbid" | "permit" | "recover")
            && record.decision == Verdict::Allow
            && let Some(id) = record.subject
        {
            found.insert(id);
        }
    }
}

/// A reservation no usage record has settled yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reservation {
    pub project: String,
    pub run: String,
    pub step: String,
    pub usd_micros: u64,
    /// Unix seconds.
    pub time: u64,
}

/// Each project's total, by day (Unix days, UTC).
pub type DailySpent = BTreeMap<u64, HashMap<String, u64>>;
/// Each project's daily totals, and the reservations left open, by their records' seq.
pub type Spending = (DailySpent, BTreeMap<u64, Reservation>);

/// What the log says each project spent on each day from `from` on (Unix days, UTC), and the
/// reservations it leaves open that were made after `since`. A day's total is its allowed spends
/// and reservations, each settled one's usage counted in its place, on the day it was made. The
/// log is the ledger, so a restart forgets nothing spent.
pub fn spent_from(path: &Path, from: u64, since: u64) -> Result<Spending, String> {
    let at = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
    let mut spent = DailySpent::new();
    let mut add = |project: String, usd_micros: u64, time: u64| {
        if time / 86400 >= from {
            let day = spent.entry(time / 86400).or_default();
            let total = day.entry(project).or_default();
            *total = total.saturating_add(usd_micros);
        }
    };
    let mut open = BTreeMap::new();
    let mut reader = BufReader::new(open_read(path).map_err(|e| at(&e))?);
    let mut line = Vec::new();
    loop {
        line.clear();
        reader.read_until(b'\n', &mut line).map_err(|e| at(&e))?;
        if line.pop() != Some(b'\n') {
            break;
        }
        let record: Record = serde_json::from_slice(&line).map_err(|e| at(&e))?;
        let Some(spend) = record.spend.filter(|_| record.decision == Verdict::Allow) else {
            continue;
        };
        let mut time = record.time;
        match record.op.as_str() {
            "spend" if spend.reserve => {
                open.insert(
                    record.seq,
                    Reservation {
                        project: spend.project,
                        run: record.run.unwrap_or_default(),
                        step: record.step.unwrap_or_default(),
                        usd_micros: spend.usd_micros,
                        time: record.time,
                    },
                );
                continue;
            }
            "usage" => {
                // Counted on the day of the reservation it settles.
                if let Some(reserved) = spend.settles.and_then(|seq| open.remove(&seq)) {
                    time = reserved.time;
                }
            }
            "spend" => {}
            _ => continue,
        }
        add(spend.project, spend.usd_micros, time);
    }
    for reserved in open.values() {
        add(reserved.project.clone(), reserved.usd_micros, reserved.time);
    }
    open.retain(|_, r| r.time > since);
    Ok((spent, open))
}

fn open_read(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

/// Checks every line's sequence number and chain digest. Returns the next sequence number, the
/// last line's digest, and the holds its records leave in force.
pub fn verify(file: impl std::io::Read) -> Result<(u64, String, Holds), String> {
    let mut reader = BufReader::new(file);
    let (mut next_seq, mut prev) = (1u64, GENESIS.to_owned());
    let mut holds = Holds::default();
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = reader
            .read_until(b'\n', &mut line)
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok((next_seq, prev, holds));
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
        holds.apply(&record);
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
        let (found, truncated) = explain(
            &path,
            log.synced().load(Ordering::Acquire),
            &Selector::Run("r0".into()),
        )
        .unwrap();
        assert_eq!(found.iter().map(|r| r.seq).collect::<Vec<_>>(), [1, 3]);
        assert!(!truncated);
        let (found, _) = explain(
            &path,
            log.synced().load(Ordering::Acquire),
            &Selector::Time { from: 101, to: 200 },
        )
        .unwrap();
        assert_eq!(found.iter().map(|r| r.seq).collect::<Vec<_>>(), [2, 3, 4]);
    }

    #[test]
    fn explain_leaves_out_a_record_over_its_byte_limit() {
        let path = temp_log("huge");
        let mut log = AuditLog::open(&path).unwrap();
        let mut record = Record::new(1, None, "check");
        record.reasons = vec!["x".repeat(MAX_EXPLAIN_BYTES)];
        log.append(record).unwrap();
        let synced = log.synced().load(Ordering::Acquire);
        let (found, truncated) =
            explain(&path, synced, &Selector::Time { from: 0, to: 9 }).unwrap();
        assert!(found.is_empty());
        assert!(truncated);
    }

    #[test]
    fn a_record_over_the_byte_limit_doesnt_push_out_the_rest() {
        let path = temp_log("mixed");
        let mut log = AuditLog::open(&path).unwrap();
        log.append(Record::new(1, None, "check")).unwrap();
        let mut huge = Record::new(2, None, "check");
        huge.reasons = vec!["x".repeat(MAX_EXPLAIN_BYTES)];
        log.append(huge).unwrap();
        let synced = log.synced().load(Ordering::Acquire);
        let (found, truncated) =
            explain(&path, synced, &Selector::Time { from: 0, to: 9 }).unwrap();
        assert_eq!(found.iter().map(|r| r.seq).collect::<Vec<_>>(), [1]);
        assert!(truncated);
    }

    #[test]
    fn explain_searches_only_the_end_of_a_long_log() {
        let path = temp_log("scan");
        let mut log = AuditLog::open(&path).unwrap();
        let mut ends = vec![0];
        for i in 0..4 {
            log.append(Record::new(i, None, "check")).unwrap();
            ends.push(log.synced().load(Ordering::Acquire));
        }
        let all = Selector::Time { from: 0, to: 9 };
        let seqs = |scan| {
            let (found, truncated) = explain_within(&path, ends[4], scan, &all).unwrap();
            (found.iter().map(|r| r.seq).collect::<Vec<_>>(), truncated)
        };
        assert_eq!(seqs(ends[4]), (vec![1, 2, 3, 4], false));
        // A window that starts on a line keeps that line; one that starts inside a line skips it.
        assert_eq!(seqs(ends[4] - ends[2]), (vec![3, 4], true));
        assert_eq!(seqs(ends[4] - ends[2] - 1), (vec![4], true));
        assert_eq!(seqs(ends[4] - ends[2] + 1), (vec![3, 4], true));
    }

    #[test]
    fn explain_reads_only_what_was_synced() {
        let path = temp_log("synced");
        let mut log = AuditLog::open(&path).unwrap();
        log.append(Record::new(1, None, "check")).unwrap();
        let synced = log.synced().load(Ordering::Acquire);
        // A record still being written lies past the synced length.
        log.append(Record::new(2, None, "check")).unwrap();
        let (found, _) = explain(&path, synced, &Selector::Time { from: 0, to: 9 }).unwrap();
        assert_eq!(found.iter().map(|r| r.seq).collect::<Vec<_>>(), [1]);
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
    fn spent_from_sums_each_days_allowed_spends() {
        let path = temp_log("spent");
        let mut log = AuditLog::open(&path).unwrap();
        let spend = |time: u64, project: &str, usd_micros: u64, decision: Verdict| {
            let mut record = Record::new(time, None, "spend");
            record.decision = decision;
            record.spend = Some(Spent {
                project: project.into(),
                usd_micros,
                reserve: false,
                settles: None,
            });
            record
        };
        log.append(spend(86400 - 1, "p", 100, Verdict::Allow))
            .unwrap();
        log.append(spend(86400, "p", 5, Verdict::Allow)).unwrap();
        log.append(spend(86400 + 9, "p", 7, Verdict::Allow))
            .unwrap();
        log.append(spend(86400 + 9, "q", 1, Verdict::Allow))
            .unwrap();
        log.append(spend(86400 + 9, "p", 50, Verdict::Deny))
            .unwrap();
        log.append(Record::new(86400 + 9, None, "check")).unwrap();
        let today = HashMap::from([("p".into(), 12), ("q".into(), 1)]);
        let (spent, reserved) = spent_from(&path, 1, 0).unwrap();
        assert_eq!(spent, BTreeMap::from([(1, today.clone())]));
        assert!(reserved.is_empty());
        let (spent, _) = spent_from(&path, 0, 0).unwrap();
        let yesterday = HashMap::from([("p".into(), 100)]);
        assert_eq!(spent, BTreeMap::from([(0, yesterday), (1, today)]));
    }

    #[test]
    fn spent_from_counts_a_reservation_until_its_usage_settles_it() {
        let path = temp_log("holds");
        let mut log = AuditLog::open(&path).unwrap();
        let record = |time: u64, op: &str, usd_micros: u64, reserve: bool, settles: Option<u64>| {
            let mut record = Record::new(time, None, op);
            record.decision = Verdict::Allow;
            record.run = Some("r".into());
            record.step = Some("s".into());
            record.spend = Some(Spent {
                project: "p".into(),
                usd_micros,
                reserve,
                settles,
            });
            record
        };
        const DAY: u64 = 86400;
        // Yesterday's reservation, settled today: yesterday is charged the usage, today nothing.
        let late = log
            .append(record(DAY - 5, "spend", 1000, true, None))
            .unwrap();
        // Today's reservations: one settled, one still open, one refused.
        let settled = log
            .append(record(DAY + 1, "spend", 1000, true, None))
            .unwrap();
        let open = log
            .append(record(DAY + 2, "spend", 1000, true, None))
            .unwrap();
        let mut refused = record(DAY + 2, "spend", 1000, true, None);
        refused.decision = Verdict::Deny;
        log.append(refused).unwrap();
        log.append(record(DAY + 3, "usage", 40, false, Some(settled)))
            .unwrap();
        log.append(record(DAY + 4, "usage", 7, false, Some(late)))
            .unwrap();
        let (spent, reserved) = spent_from(&path, 0, 0).unwrap();
        assert_eq!(spent[&1], HashMap::from([("p".into(), 1000 + 40)]));
        assert_eq!(spent[&0], HashMap::from([("p".into(), 7)]));
        assert_eq!(reserved.keys().copied().collect::<Vec<_>>(), [open]);
        assert_eq!(reserved[&open].run, "r");
        // Reservations made before `since` are forgotten, but still counted.
        let (spent, reserved) = spent_from(&path, 1, DAY + 3).unwrap();
        assert_eq!(spent[&1]["p"], 1040);
        assert!(reserved.is_empty());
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
        let (found, truncated) = explain(
            &path,
            log.synced().load(Ordering::Acquire),
            &Selector::Pr("o/r#1".into()),
        )
        .unwrap();
        assert!(truncated);
        assert_eq!(found.len(), MAX_EXPLAIN);
        assert_eq!(found[0].seq, 6);
    }
}
