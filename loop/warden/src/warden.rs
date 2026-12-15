//! Answers one request line: decide, record, reply.

use serde::Serialize;

use crate::audit::{AuditLog, Peer, Record, Verdict};
use crate::digest::sha256_hex;
use crate::policy::Policies;
use crate::request::{Check, Request, parse_request};

const PERMIT_STUB: &str = "permit requests wait for the owner-answer check, which isn't built yet";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Reply {
    pub decision: Verdict,
    pub reasons: Vec<String>,
    pub policy_version: String,
    /// The audit record this request made.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub records: Option<Vec<Record>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

pub struct Warden {
    policies: Policies,
    audit: AuditLog,
}

impl Warden {
    pub fn new(policies: Policies, audit: AuditLog) -> Self {
        Warden { policies, audit }
    }

    pub fn policies(&self) -> &Policies {
        &self.policies
    }

    /// Handles one request line, its newline removed. Nothing is allowed unless its audit
    /// record was written.
    pub fn handle(&mut self, line: &[u8], peer: Option<Peer>, now: u64) -> Reply {
        let request = match parse_request(line) {
            Ok(request) => request,
            Err(why) => return self.refuse(line, peer, now, &why.to_string()),
        };
        let mut record = Record::new(now, peer, op_name(&request));
        record.inputs.insert("request".into(), sha256_hex(line));
        let mut reply_records = None;
        let (allow, reasons) = match &request {
            Request::Check(check) => {
                record.run = Some(check.run.clone());
                record.pr = check.pr.clone();
                record.subject = Some(subject(check));
                let outcome = self.policies.check(check);
                (outcome.allow, outcome.reasons)
            }
            Request::Forbid(forbid) => {
                record.run = forbid.run.clone();
                record.pr = forbid.pr.clone();
                record
                    .inputs
                    .insert("policy".into(), sha256_hex(forbid.policy.as_bytes()));
                record
                    .inputs
                    .insert("reason".into(), sha256_hex(forbid.reason.as_bytes()));
                match self.policies.add_forbid(&forbid.policy) {
                    Ok(id) => (true, vec![format!("forbid {id} added: {}", forbid.reason)]),
                    Err(why) => (false, vec![why]),
                }
            }
            Request::Permit(permit) => {
                record.run = permit.run.clone();
                record.pr = permit.pr.clone();
                record
                    .inputs
                    .insert("policy".into(), sha256_hex(permit.policy.as_bytes()));
                record
                    .inputs
                    .insert("reason".into(), sha256_hex(permit.reason.as_bytes()));
                (false, vec![PERMIT_STUB.to_owned()])
            }
            Request::Explain(explain) => match explain.selector() {
                Ok(selector) => match self.audit.explain(&selector) {
                    Ok(found) => {
                        reply_records = Some(found);
                        (true, Vec::new())
                    }
                    Err(why) => (false, vec![format!("reading the audit log: {why}")]),
                },
                Err(why) => (false, vec![why.to_string()]),
            },
        };
        record.decision = if allow { Verdict::Allow } else { Verdict::Deny };
        record.reasons = reasons;
        let mut reply = self.record(record);
        if reply.decision == Verdict::Allow
            && let Some((records, truncated)) = reply_records
        {
            reply.records = Some(records);
            reply.truncated = Some(truncated);
        }
        reply
    }

    /// Refuses a request without acting on it, and records the refusal.
    pub fn refuse(&mut self, line: &[u8], peer: Option<Peer>, now: u64, why: &str) -> Reply {
        let mut record = Record::new(now, peer, "invalid");
        record.inputs.insert("request".into(), sha256_hex(line));
        record.reasons = vec![why.to_owned()];
        self.record(record)
    }

    fn record(&mut self, mut record: Record) -> Reply {
        record.policy_version = self.policies.version().to_owned();
        let decision = record.decision;
        let reasons = record.reasons.clone();
        let policy_version = record.policy_version.clone();
        match self.audit.append(record) {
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
                reasons: std::iter::once(format!("audit log unavailable, so denied: {why}"))
                    .chain(reasons)
                    .collect(),
                policy_version,
                seq: None,
                records: None,
                truncated: None,
            },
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
