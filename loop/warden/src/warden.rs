//! Answers one request line: decide, record, reply.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};

use serde::Serialize;

use crate::audit::{self, AuditLog, Peer, Record, Verdict};
use crate::digest::sha256_hex;
use crate::policy::Policies;
use crate::request::{Check, Forbid, Permit, Request, parse_request};

const PERMIT_STUB: &str = "permit requests wait for the owner-answer check, which isn't built yet";
const OVER_RATE: &str = "over the connection's request rate";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Reply {
    pub decision: Verdict,
    pub reasons: Vec<String>,
    pub policy_version: String,
    /// The audit record this request made; none when no record was made.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub records: Option<Vec<Record>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

/// Checks share the policies; a forbid takes them alone. The audit log has its own lock, and
/// explain reads the file without either, so a long scan holds up no one.
pub struct Warden {
    policies: RwLock<Policies>,
    audit: Mutex<AuditLog>,
    audit_path: PathBuf,
    synced: Arc<AtomicU64>,
}

impl Warden {
    pub fn new(policies: Policies, audit: AuditLog) -> Self {
        Warden {
            policies: RwLock::new(policies),
            audit_path: audit.path().to_path_buf(),
            synced: audit.synced(),
            audit: Mutex::new(audit),
        }
    }

    pub fn policy_version(&self) -> String {
        self.read_policies().version().to_owned()
    }

    /// Handles one request line, its newline removed. Nothing is allowed unless its audit
    /// record was written.
    pub fn handle(&self, line: &[u8], peer: Option<Peer>, now: u64) -> Reply {
        self.answer(line, peer, now, false)
    }

    /// Records a request that came over its connection's rate, and refuses it without acting.
    pub fn refuse_over_rate(&self, line: &[u8], peer: Option<Peer>, now: u64) -> Reply {
        self.answer(line, peer, now, true)
    }

    /// The answer to a connection over the limit, which has sent nothing yet and gets no record.
    pub fn too_many_connections(&self) -> Reply {
        Reply {
            decision: Verdict::Deny,
            reasons: vec!["too many connections".into()],
            policy_version: self.policy_version(),
            seq: None,
            records: None,
            truncated: None,
        }
    }

    fn answer(&self, line: &[u8], peer: Option<Peer>, now: u64, over_rate: bool) -> Reply {
        let request = match parse_request(line) {
            Ok(request) => request,
            Err(why) => {
                let mut record = Record::new(now, peer, "invalid");
                record.inputs.insert("request".into(), sha256_hex(line));
                record.reasons = vec![why.to_string()];
                return self.record(record);
            }
        };
        let mut record = Record::new(now, peer, op_name(&request));
        record.inputs.insert("request".into(), sha256_hex(line));
        describe(&request, &mut record);
        if over_rate {
            record.reasons = vec![OVER_RATE.to_owned()];
            return self.record(record);
        }
        let mut found = None;
        match &request {
            Request::Check(check) => {
                let policies = self.read_policies();
                let outcome = policies.check(check);
                record.policy_version = policies.version().to_owned();
                record.decision = verdict(outcome.allow);
                record.reasons = outcome.reasons;
            }
            Request::Forbid(forbid) => return self.forbid(record, forbid),
            Request::Permit(_) => record.reasons = vec![PERMIT_STUB.to_owned()],
            Request::Explain(explain) => match explain.selector() {
                Ok(selector) => match audit::explain(
                    &self.audit_path,
                    self.synced.load(Ordering::Acquire),
                    &selector,
                ) {
                    Ok(records) => {
                        found = Some(records);
                        record.decision = Verdict::Allow;
                    }
                    Err(why) => record.reasons = vec![format!("reading the audit log: {why}")],
                },
                Err(why) => record.reasons = vec![why.to_string()],
            },
        }
        let mut reply = self.record(record);
        if reply.decision == Verdict::Allow
            && let Some((records, truncated)) = found
        {
            reply.records = Some(records);
            reply.truncated = Some(truncated);
        }
        reply
    }

    /// Saves the forbid, records it, and only then puts it in force. If the record can't be
    /// written, the saved file is taken back out, unless the failed write may have left the
    /// record in the log: then the file stays, so a restart finds the two agreeing.
    fn forbid(&self, mut record: Record, forbid: &Forbid) -> Reply {
        let mut policies = self.write_policies();
        let pending = policies
            .prepare_forbid(&forbid.policy)
            .and_then(|pending| policies.save(&pending).map(|()| pending));
        let pending = match pending {
            Ok(pending) => pending,
            Err(why) => {
                record.policy_version = policies.version().to_owned();
                record.reasons = vec![why];
                return self.record(record);
            }
        };
        record.subject = Some(pending.id.clone());
        record.policy_version = pending.version.clone();
        record.decision = Verdict::Allow;
        record.reasons = vec![crate::policy::clip_errors(&format!(
            "forbid {} added: {}",
            pending.id, forbid.reason
        ))];
        let mut reply = self.record(record);
        if reply.decision == Verdict::Allow {
            policies.commit(pending);
        } else {
            reply.policy_version = policies.version().to_owned();
            if lock(&self.audit).broken() {
                reply.reasons.push(
                    "the record may be in the log, so the forbid stays saved, and takes effect at \
                     the next start"
                        .into(),
                );
            } else if let Err(why) = policies.unsave(&pending) {
                reply.reasons.push(format!(
                    "the forbid stays saved, and takes effect at the next start: {why}"
                ));
            }
        }
        reply
    }

    /// Records each forbid the warden saved but never recorded, which only a crash between the
    /// two leaves. It stays in force, as a forbid can only narrow. Returns how many it found.
    pub fn recover_forbids(&self, now: u64) -> Result<usize, String> {
        let recorded = audit::recorded_forbids(&self.audit_path)?;
        let lost: Vec<_> = self
            .read_policies()
            .saved_forbids()
            .into_iter()
            .filter(|(id, _)| !recorded.contains(id))
            .collect();
        for (id, digest) in &lost {
            let mut record = Record::new(now, None, "recover");
            record.subject = Some(id.clone());
            record.inputs.insert("policy".into(), digest.clone());
            record.decision = Verdict::Allow;
            record.reasons = vec![format!(
                "forbid {id} was saved but its record was lost; it stays in force"
            )];
            let reply = self.record(record);
            if reply.seq.is_none() {
                return Err(reply.reasons.join("; "));
            }
        }
        Ok(lost.len())
    }

    /// Appends `record` and answers with it. A record without a policy version takes the current
    /// one under the policies' read lock, so a caller holding the write lock must set it first.
    fn record(&self, mut record: Record) -> Reply {
        if record.policy_version.is_empty() {
            record.policy_version = self.policy_version();
        }
        let decision = record.decision;
        let reasons = record.reasons.clone();
        let policy_version = record.policy_version.clone();
        match lock(&self.audit).append(record) {
            Ok(seq) => Reply {
                decision,
                reasons,
                policy_version,
                seq: Some(seq),
                records: None,
                truncated: None,
            },
            Err(why) => Reply {
                decision: Verdict::Deny,
                reasons: vec![format!("audit log unavailable, so denied: {why}")],
                policy_version,
                seq: None,
                records: None,
                truncated: None,
            },
        }
    }

    fn read_policies(&self) -> RwLockReadGuard<'_, Policies> {
        self.policies.read().unwrap_or_else(|e| e.into_inner())
    }

    fn write_policies(&self) -> RwLockWriteGuard<'_, Policies> {
        self.policies.write().unwrap_or_else(|e| e.into_inner())
    }
}

fn lock(audit: &Mutex<AuditLog>) -> MutexGuard<'_, AuditLog> {
    audit.lock().unwrap_or_else(|e| e.into_inner())
}

fn verdict(allow: bool) -> Verdict {
    if allow { Verdict::Allow } else { Verdict::Deny }
}

/// What the record says about a request before it's decided: its labels and input digests.
fn describe(request: &Request, record: &mut Record) {
    match request {
        Request::Check(check) => {
            record.run = Some(check.run.clone());
            record.pr = check.pr.clone();
            record.subject = Some(subject(check));
        }
        Request::Forbid(Forbid {
            policy,
            reason,
            run,
            pr,
        })
        | Request::Permit(Permit {
            policy,
            reason,
            run,
            pr,
        }) => {
            record.run = run.clone();
            record.pr = pr.clone();
            record
                .inputs
                .insert("policy".into(), sha256_hex(policy.as_bytes()));
            record
                .inputs
                .insert("reason".into(), sha256_hex(reason.as_bytes()));
        }
        Request::Explain(explain) => {
            record.run = explain.run.clone();
            record.pr = explain.pr.clone();
        }
    }
}

fn op_name(request: &Request) -> &'static str {
    match request {
        Request::Check(_) => "check",
        Request::Forbid(_) => "forbid",
        Request::Permit(_) => "permit",
        Request::Explain(_) => "explain",
    }
}

fn subject(check: &Check) -> String {
    let resource = &check.resource;
    let kind = format!("{:?}", resource.kind);
    let resource = match &resource.repo {
        Some(repo) => format!("Loop::{kind}::{:?} in Loop::Repo::{repo:?}", resource.id),
        None => format!("Loop::{kind}::{:?}", resource.id),
    };
    format!(
        "Loop::Agent::{:?} Loop::Action::{:?} {resource}",
        check.principal, check.action
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_forbid_stays_saved_when_its_record_may_be_in_the_log() {
        let dir =
            std::env::temp_dir().join(format!("loop-warden-unit-{}-broken", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("policies")).unwrap();
        let policies = Policies::load(&dir.join("policies")).unwrap();
        let warden = Warden::new(policies, AuditLog::open(&dir.join("audit.log")).unwrap());
        // As after a write that failed and couldn't be cut back off.
        lock(&warden.audit).break_for_test();
        let reply = warden.handle(
            br#"{"op":"forbid","policy":"forbid (principal, action, resource);","reason":"r"}"#,
            None,
            1,
        );
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(
            reply.reasons.iter().any(|r| r.contains("stays saved")),
            "{:?}",
            reply.reasons
        );
        let saved = std::fs::read_dir(dir.join("policies")).unwrap().count();
        assert_eq!(saved, 1);
    }
}
