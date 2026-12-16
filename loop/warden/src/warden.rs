//! Answers one request line: decide, record, reply.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard, TryLockError};
use std::time::Instant;

use cedar_policy::Effect;
use serde::Serialize;

use crate::answer::{PERMIT, owner_answer, permit_body};
use crate::audit::{self, AuditLog, Grant, Peer, Record, Spent, Verdict};
use crate::config::{GATE_CONTEXT, GateConfig};
use crate::credentials::{Credentials, Granted, ProxySession, SpendState, scrub, utc_day};
use crate::digest::sha256_hex;
use crate::gate::{Facts, Gathered, decide, gather, held_by};
use crate::github::{RepoName, format_utc};
use crate::policy::{MAX_REASON, Policies};
use crate::pulls::{MAX_PAGES, PullRequest, Pulls};
use crate::rate::TokenBucket;
use crate::request::{
    Check, CredentialsRequest, Gate, MAX_LINE, Permit, PolicyRequest, PrRef, Request, Resource,
    ResourceKind, SpendRequest, clip, parse_request,
};
use crate::runs::{Runs, read_run};

const OVER_RATE: &str = "over the connection's request rate";
const NOT_CONFIGURED: &str = "credentials and spending aren't configured on this warden";
const GATE_NOT_CONFIGURED: &str =
    "the gate isn't configured on this warden, so it reads neither GitHub nor V3 Studio for it";
const OVER_OUTSIDE_RATE: &str = "over the warden's rate for gate and permit requests";
const OUTSIDE_BUSY: &str = "another gate or permit request is under way; send it again after";

/// Gate and permit requests read GitHub and V3 Studio, so they share one bucket across every
/// connection: a client that reconnects gets no new tokens. Each costs the most calls a gate can
/// make on the installation's limit: an App token, the PR twice, one page of rules, `MAX_PAGES`
/// each of check runs and statuses, the commit's check suite count, the post, and revoking the
/// token when an answer quotes it. So the warden takes 10 at once, then one every 13 seconds: at
/// most about 3,700 calls in an hour, under GitHub's 5,000 for an installation. The App's own id,
/// kept once read with its JWT, counts on the App's own limit, not the installation's.
const OUTSIDE_BURST: u64 = 10 * OUTSIDE_COST;
const OUTSIDE_COST: u64 = 7 + 2 * MAX_PAGES as u64;
const OUTSIDE_PER_SECOND: u64 = 1;

/// What the warden reads and writes outside itself, and the owner's config for it.
pub struct Outside {
    pub config: GateConfig,
    pub github: Box<dyn Pulls>,
    pub studio: Box<dyn Runs>,
}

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
    /// What an allowed credentials request hands the caller. Only this reply carries it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credentials: Option<Granted>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spend: Option<SpendState>,
}

impl Reply {
    fn new(decision: Verdict, reasons: Vec<String>, policy_version: String) -> Self {
        Reply {
            decision,
            reasons,
            policy_version,
            seq: None,
            records: None,
            truncated: None,
            credentials: None,
            spend: None,
        }
    }
}

/// Checks share the policies; a forbid takes them alone. The audit log has its own lock, and
/// explain reads the file without either, so a long scan holds up no one.
pub struct Warden {
    policies: RwLock<Policies>,
    audit: Mutex<AuditLog>,
    audit_path: PathBuf,
    synced: Arc<AtomicU64>,
    credentials: Option<Credentials>,
    outside: Option<Outside>,
    /// One gate or permit at a time.
    outside_turn: Mutex<TokenBucket>,
}

impl Warden {
    pub fn new(policies: Policies, audit: AuditLog) -> Self {
        Warden {
            policies: RwLock::new(policies),
            audit_path: audit.path().to_path_buf(),
            synced: audit.synced(),
            audit: Mutex::new(audit),
            credentials: None,
            outside: None,
            outside_turn: Mutex::new(TokenBucket::new(
                OUTSIDE_BURST,
                OUTSIDE_PER_SECOND,
                Instant::now(),
            )),
        }
    }

    /// The warden with what gate and permit requests read and post through.
    pub fn with_outside(mut self, outside: Outside) -> Self {
        self.outside = Some(outside);
        self
    }

    /// Hands out credentials and decides spending, with the ledger restored from the log.
    pub fn with_credentials(mut self, credentials: Credentials, now: u64) -> Result<Self, String> {
        let day = utc_day(now);
        let spent = audit::spent_on(&self.audit_path, day)?;
        credentials.ledger().restore(day, spent);
        self.credentials = Some(credentials);
        Ok(self)
    }

    /// The session a live proxy ticket was issued for.
    pub fn proxy_session(&self, ticket: &str, now: u64) -> Option<ProxySession> {
        self.credentials.as_ref()?.proxy_session(ticket, now)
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
        Reply::new(
            Verdict::Deny,
            vec!["too many connections".into()],
            self.policy_version(),
        )
    }

    fn answer(&self, line: &[u8], peer: Option<Peer>, now: u64, over_rate: bool) -> Reply {
        let request = match parse_request(line) {
            Ok(request) => request,
            Err(why) => {
                let mut record = Record::new(now, peer, "invalid");
                record.inputs.insert("request".into(), sha256_hex(line));
                record.policy_version = self.policy_version();
                record.reasons = vec![why.to_string()];
                return self.record(record);
            }
        };
        let mut record = Record::new(now, peer, op_name(&request));
        record.inputs.insert("request".into(), sha256_hex(line));
        describe(&request, &mut record);
        if over_rate {
            record.policy_version = self.policy_version();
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
            Request::Forbid(forbid) => {
                let reason = clip(&forbid.reason, MAX_REASON);
                return self.add_policy(record, &forbid.policy, Effect::Forbid, &reason);
            }
            Request::Credentials(asked) => return self.credentials(record, asked, peer, now),
            Request::Spend(asked) => return self.spend(record, asked, peer, now),
            Request::Permit(permit) => return self.permit(record, permit),
            Request::Gate(gate) => return self.gate(record, gate),
            Request::Explain(explain) => {
                match explain.selector() {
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
                }
                record.policy_version = self.policy_version();
            }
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

    /// Takes a turn at reading outside the warden: one at a time, within the shared rate. An
    /// error says why not. A request that finds another's turn under way is refused, not queued,
    /// so waiting gates never hold the connections a forbid needs.
    fn outside_turn(&self) -> Result<MutexGuard<'_, TokenBucket>, &'static str> {
        let mut turn = match self.outside_turn.try_lock() {
            Ok(turn) => turn,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => return Err(OUTSIDE_BUSY),
        };
        if turn.take_n(Instant::now(), OUTSIDE_COST) {
            Ok(turn)
        } else {
            Err(OVER_OUTSIDE_RATE)
        }
    }

    /// Posts `loop/gate` on the head when everything the warden reads allows it. The decision is
    /// recorded before the post, the head read again right before it, and any failure after
    /// the decision recorded too, as a refusal of that record.
    fn gate(&self, mut record: Record, gate: &Gate) -> Reply {
        record.policy_version = self.policy_version();
        let Some(outside) = &self.outside else {
            record.reasons = vec![GATE_NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        let _turn = match self.outside_turn() {
            Ok(turn) => turn,
            Err(why) => {
                record.reasons = vec![why.to_owned()];
                return self.record(record);
            }
        };
        let pr = match PrRef::parse(&gate.pr) {
            Ok(pr) => pr,
            Err(why) => {
                record.reasons = vec![why.to_string()];
                return self.record(record);
            }
        };
        let Some(repo) = outside.config.repos.get(&pr.repo) else {
            record.reasons = vec![format!("{} isn't a repo the gate serves", pr.repo)];
            return self.record(record);
        };
        let gathered = gather(
            outside.github.as_ref(),
            outside.studio.as_ref(),
            &pr,
            gate,
            &repo.required_checks,
            &outside.config.reviewers,
        );
        let Gathered {
            pull,
            required,
            checks,
            app,
            run,
        } = match gathered {
            Ok(gathered) => gathered,
            Err(why) => {
                record.reasons = vec![clip(&why, MAX_REASON)];
                return self.record(record);
            }
        };
        let facts = Facts {
            pull,
            required,
            checks,
            app,
            hold_labels: repo.hold_labels.clone(),
            run,
            reviewers: outside.config.reviewers.clone(),
            confirmed: outside.config.confirmed_sessions.clone(),
        };
        // Held until the post is done, so a forbid takes effect before the decision or after it.
        let policies = self.read_policies();
        record.policy_version = policies.version().to_owned();
        let decision = decide(gate, &facts, |owner_answered| {
            policies.merge(
                &facts.run.workflow,
                &gate.run,
                &pr.repo,
                &gate.pr,
                owner_answered,
            )
        });
        record.reasons = decision.reasons;
        if !decision.allow {
            return self.record(record);
        }
        let mut refusal = record.clone();
        record.decision = Verdict::Allow;
        record.reasons.push(clip(
            &format!(
                "posting {GATE_CONTEXT} on {} for {} into {}",
                gate.head, gate.pr, facts.pull.base
            ),
            MAX_REASON,
        ));
        let reply = self.record(record);
        let Some(seq) = reply.seq.filter(|_| reply.decision == Verdict::Allow) else {
            return reply;
        };
        // Whether the post was tried: a post that fails may still have landed, its answer lost.
        let mut tried = false;
        // The run is read again first, as it takes longest; the PR is read last, right before
        // posting, so a hold or new head that comes during the run's read is still seen.
        let failed =
            self.run_changed(outside, gate, &facts)
                .or_else(|| match outside.github.pull(&pr) {
                    Ok(now) => Self::pull_changed(gate, &facts, &now).or_else(|| {
                        tried = true;
                        let description = format!(
                            "warden record {seq}: {} into {}, run {}",
                            gate.pr, now.base, gate.run
                        );
                        outside
                            .github
                            .post_gate(&pr.repo, &gate.head, &description)
                            .err()
                            .map(|why| format!("posting failed: {why}"))
                    }),
                    Err(why) => Some(format!("re-reading the PR before posting: {why}")),
                });
        let Some(why) = failed else {
            return reply;
        };
        let outcome = if tried {
            format!(
                "so record {seq}'s decision may not have been carried out: read {GATE_CONTEXT} on {} to know",
                gate.head
            )
        } else {
            format!("so record {seq}'s decision wasn't carried out")
        };
        refusal.reasons = vec![clip(&why, MAX_REASON), outcome];
        let mut refused = self.record(refusal);
        refused.decision = Verdict::Deny;
        refused
    }

    /// What changed since the decision that it rested on: the PR's base, a hold label set on it,
    /// or anything in the run the gate read (a review round, the merge question). None when
    /// nothing did. The checks aren't read again: the branch's rules or protection, which the
    /// config's `required_checks` are to mirror, guard them at merge.
    fn run_changed(&self, outside: &Outside, gate: &Gate, facts: &Facts) -> Option<String> {
        match read_run(
            outside.studio.as_ref(),
            &gate.run,
            &facts.reviewers,
            &gate.head,
        ) {
            Ok(run) if run == facts.run => None,
            Ok(_) => Some("the run's reviews or merge question changed before posting".to_owned()),
            Err(why) => Some(format!("re-reading the run before posting: {why}")),
        }
    }

    /// Says what about the PR, read again right before posting, no longer matches what was
    /// decided on, if anything.
    fn pull_changed(gate: &Gate, facts: &Facts, now: &PullRequest) -> Option<String> {
        if !now.open {
            return Some("the PR closed before posting".to_owned());
        }
        if now.head != gate.head {
            return Some(format!("the head moved to {} before posting", now.head));
        }
        if now.base != facts.pull.base {
            return Some(format!(
                "the PR's base changed from {} to {} before posting",
                facts.pull.base, now.base
            ));
        }
        if let Some(label) = held_by(&now.labels, &facts.hold_labels).first() {
            return Some(format!("the PR was held with {label} before posting"));
        }
        None
    }

    /// Adds the permit held in the data of a `permit` question the owner answered, read from
    /// V3 Studio and passing the answer check.
    fn permit(&self, mut record: Record, permit: &Permit) -> Reply {
        record.policy_version = self.policy_version();
        let Some(outside) = &self.outside else {
            record.reasons = vec![GATE_NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        // Held until the permit is added or refused: gate and permit requests run one at a time.
        let _turn = match self.outside_turn() {
            Ok(turn) => turn,
            Err(why) => {
                record.reasons = vec![why.to_owned()];
                return self.record(record);
            }
        };
        let step = match outside.studio.step(&permit.run, &permit.question) {
            Ok(Some(read)) => read.step,
            Ok(None) => {
                record.reasons = vec![clip(
                    &format!("run {:?} has no question {:?}", permit.run, permit.question),
                    MAX_REASON,
                )];
                return self.record(record);
            }
            Err(why) => {
                record.reasons = vec![clip(
                    &format!("reading run {:?} from V3 Studio: {why}", permit.run),
                    MAX_REASON,
                )];
                return self.record(record);
            }
        };
        let answer = match owner_answer(&step, "permit", &outside.config.confirmed_sessions) {
            Ok(answer) => answer,
            Err(why) => {
                record.reasons = vec![clip(&why, MAX_REASON)];
                return self.record(record);
            }
        };
        if answer.choice != PERMIT {
            record.reasons = vec![clip(
                &format!("the owner answered {:?}, not {PERMIT:?}", answer.choice),
                MAX_REASON,
            )];
            return self.record(record);
        }
        let Some(policy) = answer.data["policy"].as_str() else {
            record.reasons = vec!["the question's data holds no policy text".to_owned()];
            return self.record(record);
        };
        // No longer than a forbid request could carry.
        if policy.len() > MAX_LINE {
            record.reasons = vec![format!("the policy text is longer than {MAX_LINE} bytes")];
            return self.record(record);
        }
        // What the owner saw is the body; anything but the policy shown exactly is no consent.
        let Some(body) = permit_body(policy) else {
            record.reasons = vec![
                "the policy text holds a backtick, `**`, `__` or something other than printable \
                 ASCII, tabs and newlines, which the apps could show as other text, so no body \
                 can show it"
                    .into(),
            ];
            return self.record(record);
        };
        if answer.data["body"].as_str() != Some(body.as_str()) {
            record.reasons = vec![
                "the question's body isn't exactly its policy in a cedar block, so the owner \
                 wasn't shown what they answered"
                    .into(),
            ];
            return self.record(record);
        }
        record
            .inputs
            .insert("policy".into(), sha256_hex(policy.as_bytes()));
        let why = clip(
            &format!(
                "the owner answered {:?} of run {:?} from session {}",
                permit.question, permit.run, answer.session
            ),
            MAX_REASON,
        );
        self.add_policy(record, policy, Effect::Permit, &why)
    }

    /// Saves one policy, records it, and only then puts it in force. If the record can't be
    /// written, the saved file is taken back out, unless the failed write may have left the
    /// record in the log: then the file stays, so a restart finds the two agreeing.
    fn add_policy(&self, mut record: Record, source: &str, effect: Effect, why: &str) -> Reply {
        let mut policies = self.write_policies();
        let prepared = match effect {
            Effect::Forbid => policies.prepare_forbid(source),
            Effect::Permit => policies.prepare_permit(source),
        };
        let pending = prepared.and_then(|pending| policies.save(&pending).map(|()| pending));
        let pending = match pending {
            Ok(pending) => pending,
            Err(why) => {
                record.policy_version = policies.version().to_owned();
                record.reasons = vec![why];
                return self.record(record);
            }
        };
        let what = match effect {
            Effect::Forbid => "forbid",
            Effect::Permit => "permit",
        };
        record.subject = Some(pending.id.clone());
        record.policy_version = pending.version.clone();
        record.decision = Verdict::Allow;
        record.reasons = vec![clip(
            &format!("{what} {} added: {why}", pending.id),
            MAX_REASON,
        )];
        let (mut reply, may_remain) = self.append(record);
        if reply.decision == Verdict::Allow {
            policies.commit(pending);
        } else {
            reply.policy_version = policies.version().to_owned();
            if may_remain {
                // The next start settles it by the log: a recorded policy is put in force, and
                // an unrecorded permit taken back out.
                reply.reasons.push(match effect {
                    Effect::Forbid => "the record may be in the log, so the forbid stays saved, \
                                       and takes effect at the next start"
                        .to_owned(),
                    Effect::Permit => "the record may be in the log, so the permit stays saved; \
                                       at the next start it takes effect if the record is there, \
                                       and is taken back out if not"
                        .to_owned(),
                });
            } else if let Err(why) = policies.unsave(&pending) {
                // Unrecorded, it's settled at the next start as a crash would leave it.
                let next_start = match effect {
                    Effect::Forbid => "and takes effect at the next start",
                    Effect::Permit => "until the next start takes it back out",
                };
                reply.reasons.push(clip(
                    &format!("the {what} stays saved, {next_start}: {why}"),
                    MAX_REASON,
                ));
            }
        }
        reply
    }

    /// Checks the caller, the policies and V3 Studio, mints a token for the one repo, issues a
    /// proxy ticket, and records the grant before handing either out. A token whose grant isn't
    /// recorded is revoked, and its ticket withdrawn.
    fn credentials(
        &self,
        mut record: Record,
        asked: &CredentialsRequest,
        peer: Option<Peer>,
        now: u64,
    ) -> Reply {
        record.policy_version = self.policy_version();
        let Some(service) = &self.credentials else {
            record.reasons = vec![NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        if !service.may_ask(peer.map(|p| p.uid)) {
            record.reasons = vec![not_a_caller(peer)];
            return self.record(record);
        }
        let repo = match RepoName::parse(&asked.repo) {
            Ok(repo) => repo,
            Err(why) => {
                record.reasons = vec![clip(&why, MAX_REASON)];
                return self.record(record);
            }
        };
        let check = credentials_check(asked, &repo);
        let outcome = {
            let policies = self.read_policies();
            record.policy_version = policies.version().to_owned();
            policies.check(&check)
        };
        if !outcome.allow {
            record.reasons = outcome.reasons;
            return self.record(record);
        }
        let view = match service.live_step(&asked.run, &asked.step) {
            Ok(view) => view,
            Err(why) => {
                record.reasons = vec![clip(&why, MAX_REASON)];
                return self.record(record);
            }
        };
        if let Err(why) = Credentials::project_repo(&view, &repo) {
            record.reasons = vec![clip(&why, MAX_REASON)];
            return self.record(record);
        }
        let minted = match service.github().mint(&repo, now) {
            Ok(minted) => minted,
            Err(why) => {
                record.reasons = vec![clip(&why, MAX_REASON)];
                return self.record(record);
            }
        };
        // Asked again, so a run stopped while GitHub answered gets nothing.
        let still = service
            .live_step(&asked.run, &asked.step)
            .and_then(|view| Credentials::project_repo(&view, &repo));
        if let Err(why) = still {
            record.reasons = vec![clip(&why, MAX_REASON)];
            revoke_into(service, &minted.token, &mut record.reasons);
            // V3 Studio's words, after the token exists: checked against it like any grant's.
            scrub(&mut record.reasons, &[&minted.token]);
            return self.record(record);
        }
        let session = ProxySession {
            run: asked.run.clone(),
            step: asked.step.clone(),
            repo: repo.full(),
            expires_at: minted.expires_at,
        };
        let ticket = match service.issue_ticket(session, now) {
            Ok(ticket) => ticket,
            Err(why) => {
                record.reasons = vec![why];
                revoke_into(service, &minted.token, &mut record.reasons);
                scrub(&mut record.reasons, &[&minted.token]);
                return self.record(record);
            }
        };
        // Decided again, holding the policies until the grant is recorded, so a forbid recorded
        // while the token was minted wins.
        let policies = self.read_policies();
        let outcome = policies.check(&check);
        record.policy_version = policies.version().to_owned();
        record.reasons = outcome.reasons;
        if outcome.allow {
            record.decision = Verdict::Allow;
            record.grant = Some(Grant {
                repo: repo.full(),
                expires_at: minted.expires_at,
            });
            record.reasons.push(format!(
                "token and proxy ticket for {} until {}",
                repo.full(),
                format_utc(minted.expires_at)
            ));
        }
        scrub(&mut record.reasons, &[&minted.token, &ticket]);
        // A token that is text the record holds anyway (the run, the step, the repo, the chain's
        // digest) would be written with it: refused, and so revoked below, like any other bad
        // answer. The log is held from the check to the write, so the line checked is the line
        // written.
        let mut audit = lock(&self.audit);
        audit.stamp(&mut record);
        if record.decision == Verdict::Allow && holds(&record, &minted.token) {
            record.decision = Verdict::Deny;
            record.grant = None;
            record.reasons =
                vec!["GitHub's token is text the record holds, so it was refused".to_owned()];
        }
        let mut reply = append_to(&mut audit, record).0;
        drop(audit);
        drop(policies);
        if reply.decision == Verdict::Allow {
            reply.credentials = Some(Granted {
                repo: repo.full(),
                token: minted.token,
                expires_at: format_utc(minted.expires_at),
                permissions: minted.permissions,
                proxy_ticket: ticket,
                proxy_ticket_expires_at: format_utc(minted.expires_at),
            });
        } else {
            service.withdraw_ticket(&ticket);
            revoke_into(service, &minted.token, &mut reply.reasons);
            scrub(&mut reply.reasons, &[&minted.token, &ticket]);
        }
        reply
    }

    /// Allows a spend that keeps the step's project within its daily floor, and counts it once
    /// its record is written.
    fn spend(
        &self,
        mut record: Record,
        asked: &SpendRequest,
        peer: Option<Peer>,
        now: u64,
    ) -> Reply {
        record.policy_version = self.policy_version();
        let Some(service) = &self.credentials else {
            record.reasons = vec![NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        if !service.may_ask(peer.map(|p| p.uid)) {
            record.reasons = vec![not_a_caller(peer)];
            return self.record(record);
        }
        let view = match service.live_step(&asked.run, &asked.step) {
            Ok(view) => view,
            Err(why) => {
                record.reasons = vec![clip(&why, MAX_REASON)];
                return self.record(record);
            }
        };
        let Some(project) = view.project else {
            record.reasons = vec!["the step has no thread in a project on V3 Studio".to_owned()];
            return self.record(record);
        };
        // Named only once it's a project the config names: until then it's V3 Studio's text.
        let Some(floor) = service.daily_floor(&project) else {
            record.reasons = vec!["the run's project has no daily floor set".to_owned()];
            return self.record(record);
        };
        let mut ledger = service.ledger();
        if ledger.behind(now) {
            record.reasons =
                vec!["the UTC day turned while this spend was asked; ask again".to_owned()];
            return self.record(record);
        }
        let spent = ledger.spent(&project, now);
        // Checked, not saturating: a sum stuck at u64::MAX would never pass a floor that high.
        let within = spent
            .checked_add(asked.usd_micros)
            .filter(|total| *total <= floor);
        if let Some(total) = within {
            record.decision = Verdict::Allow;
            record.spend = Some(Spent {
                project: project.clone(),
                usd_micros: asked.usd_micros,
            });
            record.reasons = vec![clip(
                &format!("project {project:?} has spent {total} of its {floor} today"),
                MAX_REASON,
            )];
        } else {
            record.reasons = vec![clip(
                &format!(
                    "project {project:?} has spent {spent} of its {floor} today; {} more would pass it",
                    asked.usd_micros
                ),
                MAX_REASON,
            )];
        }
        let mut reply = self.record(record);
        let spent_today = if reply.decision == Verdict::Allow {
            ledger.add(&project, asked.usd_micros, now);
            spent + asked.usd_micros
        } else {
            spent
        };
        reply.spend = Some(SpendState {
            project,
            spent_today,
            daily_floor: floor,
        });
        reply
    }

    /// Settles each policy the warden saved but never recorded, which only a crash between the
    /// two leaves. A forbid stays in force, as a forbid can only narrow; a permit is taken back
    /// out, as nothing widens without a record. Each is recorded under the op `recover`.
    /// Returns how many it found.
    pub fn recover_forbids(&self, now: u64) -> Result<usize, String> {
        let recorded = audit::recorded_policies(&self.audit_path)?;
        let (forbids, permits) = {
            let policies = self.read_policies();
            let lost = |saved: Vec<(String, String)>| -> Vec<(String, String)> {
                saved
                    .into_iter()
                    .filter(|(id, _)| !recorded.contains(id))
                    .collect()
            };
            (
                lost(policies.saved_forbids()),
                lost(policies.saved_permits()),
            )
        };
        for (id, digest) in &permits {
            // Recorded before the file goes, so a crash between the two leaves the file to be
            // found and recorded again at the next start, never a removal with no record.
            let mut policies = self.write_policies();
            let mut record = Record::new(now, None, "recover");
            record.policy_version = policies.version().to_owned();
            record.subject = Some(id.clone());
            record.inputs.insert("policy".into(), digest.clone());
            record.reasons = vec![format!(
                "permit {id} was saved but its record was lost; it is being taken back out"
            )];
            let reply = self.record(record.clone());
            if reply.seq.is_none() {
                return Err(reply.reasons.join("; "));
            }
            if let Err(why) = policies.remove_saved(id) {
                // The log says so too, so it never holds a removal that didn't happen.
                record.reasons = vec![
                    clip(
                        &format!("permit {id} couldn't be taken back out: {why}"),
                        MAX_REASON,
                    ),
                    "the warden doesn't start, and the next start tries again".to_owned(),
                ];
                self.record(record);
                return Err(why);
            }
        }
        for (id, digest) in &forbids {
            let mut record = Record::new(now, None, "recover");
            record.policy_version = self.policy_version();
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
        Ok(forbids.len() + permits.len())
    }

    /// Appends `record`, its policy version already set, and answers with it.
    fn record(&self, record: Record) -> Reply {
        self.append(record).0
    }

    /// Appends `record` and answers with it, saying too whether a failed record may be in the
    /// log all the same.
    fn append(&self, record: Record) -> (Reply, bool) {
        append_to(&mut lock(&self.audit), record)
    }

    fn read_policies(&self) -> RwLockReadGuard<'_, Policies> {
        self.policies.read().unwrap_or_else(|e| e.into_inner())
    }

    fn write_policies(&self) -> RwLockWriteGuard<'_, Policies> {
        self.policies.write().unwrap_or_else(|e| e.into_inner())
    }
}

/// Appends `record` to the log held and answers with it, saying too whether a failed record
/// may be in the log all the same.
fn append_to(audit: &mut AuditLog, record: Record) -> (Reply, bool) {
    let (decision, reasons, policy_version) = (
        record.decision,
        record.reasons.clone(),
        record.policy_version.clone(),
    );
    match audit.append(record) {
        Ok(seq) => {
            let mut reply = Reply::new(decision, reasons, policy_version);
            reply.seq = Some(seq);
            (reply, false)
        }
        Err(e) => {
            let why = format!("audit log unavailable, so denied: {}", e.message);
            (
                Reply::new(Verdict::Deny, vec![why], policy_version),
                e.may_remain,
            )
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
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
        Request::Forbid(PolicyRequest {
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
        Request::Permit(permit) => {
            record.run = Some(permit.run.clone());
            record.pr = permit.pr.clone();
            record.subject = Some(format!("question {:?}", permit.question));
        }
        Request::Gate(gate) => {
            record.run = Some(gate.run.clone());
            record.pr = Some(gate.pr.clone());
            record.subject = Some(format!("head {}", gate.head));
        }
        Request::Explain(explain) => {
            record.run = explain.run.clone();
            record.pr = explain.pr.clone();
        }
        Request::Credentials(asked) => {
            record.run = Some(asked.run.clone());
            record.step = Some(asked.step.clone());
            if let Ok(repo) = RepoName::parse(&asked.repo) {
                record.subject = Some(subject(&credentials_check(asked, &repo)));
            }
        }
        Request::Spend(asked) => {
            record.run = Some(asked.run.clone());
            record.step = Some(asked.step.clone());
        }
    }
}

/// The Cedar question a credentials request asks: may the step have credentials for the repo,
/// named in lowercase as GitHub names are the same in any case.
fn credentials_check(asked: &CredentialsRequest, repo: &RepoName) -> Check {
    Check {
        run: asked.run.clone(),
        pr: None,
        principal: asked.step.clone(),
        action: "credentials".into(),
        resource: Resource {
            kind: ResourceKind::Repo,
            id: repo.full().to_ascii_lowercase(),
            repo: None,
        },
    }
}

fn not_a_caller(peer: Option<Peer>) -> String {
    match peer {
        Some(peer) => format!("uid {} may not ask for credentials or spending", peer.uid),
        None => "a caller the socket can't name may not ask for credentials or spending".into(),
    }
}

/// Whether the line `record` is written as, or any string or key in it once decoded, holds the
/// whole of `secret`: a token of JSON's own punctuation could span fields in the line, and one
/// with escaped characters would be in a decoded string but not the line.
fn holds(record: &Record, secret: &crate::secret::Secret) -> bool {
    fn any(value: &serde_json::Value, secret: &str) -> bool {
        match value {
            serde_json::Value::String(text) => text.contains(secret),
            serde_json::Value::Array(items) => items.iter().any(|item| any(item, secret)),
            serde_json::Value::Object(fields) => fields
                .iter()
                .any(|(key, item)| key.contains(secret) || any(item, secret)),
            _ => false,
        }
    }
    let line = match serde_json::to_vec(record) {
        Ok(line) => line,
        // Unwritable: say it does, and the grant is refused.
        Err(_) => return true,
    };
    let bytes = secret.expose();
    if bytes.is_empty() || line.windows(bytes.len()).any(|window| window == bytes) {
        return true;
    }
    match (serde_json::to_value(record), secret.expose_str()) {
        (Ok(value), Some(secret)) => any(&value, secret),
        // Unreadable either way: say it does, and the grant is refused.
        _ => true,
    }
}

/// Revokes a token that won't be handed out, saying so in `reasons` if it fails.
fn revoke_into(service: &Credentials, token: &crate::secret::Secret, reasons: &mut Vec<String>) {
    if let Err(why) = service.github().revoke(token) {
        reasons.push(clip(
            &format!("revoking the unused token failed: {why}"),
            MAX_REASON,
        ));
    }
}

fn op_name(request: &Request) -> &'static str {
    match request {
        Request::Check(_) => "check",
        Request::Forbid(_) => "forbid",
        Request::Permit(_) => "permit",
        Request::Gate(_) => "gate",
        Request::Explain(_) => "explain",
        Request::Credentials(_) => "credentials",
        Request::Spend(_) => "spend",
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

    fn warden(name: &str) -> (std::path::PathBuf, Warden) {
        let dir =
            std::env::temp_dir().join(format!("loop-warden-unit-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("policies")).unwrap();
        let policies = Policies::load(&dir.join("policies")).unwrap();
        let warden = Warden::new(policies, AuditLog::open(&dir.join("audit.log")).unwrap());
        (dir, warden)
    }

    const FORBID: &[u8] =
        br#"{"op":"forbid","policy":"forbid (principal, action, resource);","reason":"r"}"#;

    fn saved(dir: &std::path::Path) -> usize {
        std::fs::read_dir(dir.join("policies")).unwrap().count()
    }

    struct OneRepo {
        revoked: Arc<Mutex<Vec<Vec<u8>>>>,
    }

    impl crate::github::GitHub for OneRepo {
        fn mint(&self, _: &RepoName, now: u64) -> Result<crate::github::Minted, String> {
            Ok(crate::github::Minted {
                token: crate::secret::Secret::from_string("ghs_unit".into()),
                expires_at: now + 3600,
                permissions: Default::default(),
            })
        }
        fn revoke(&self, token: &crate::secret::Secret) -> Result<(), String> {
            self.revoked.lock().unwrap().push(token.expose().to_vec());
            Ok(())
        }
    }

    struct Live;

    impl crate::studio::Studio for Live {
        fn step(
            &self,
            _: &str,
            _: &str,
        ) -> Result<crate::studio::StepView, crate::studio::LookupError> {
            Ok(crate::studio::StepView {
                run_status: "running".into(),
                step_kind: "agent".into(),
                step_status: "running".into(),
                project: Some("p".into()),
                repo: Some("o/r".into()),
            })
        }
    }

    #[test]
    fn a_grant_that_isnt_recorded_is_revoked_and_its_ticket_withdrawn() {
        let (dir, warden) = warden("unrecorded-grant");
        drop(warden);
        std::fs::write(
            dir.join("policies/base.cedar"),
            "permit (principal, action, resource);",
        )
        .unwrap();
        let warden = Warden::new(
            Policies::load(&dir.join("policies")).unwrap(),
            AuditLog::open(&dir.join("audit.log")).unwrap(),
        );
        let revoked = Arc::new(Mutex::new(Vec::new()));
        let service = Credentials::new(
            Box::new(OneRepo {
                revoked: Arc::clone(&revoked),
            }),
            Box::new(Live),
            [7].into(),
            Default::default(),
        );
        let warden = warden.with_credentials(service, 1).unwrap();
        lock(&warden.audit).fail_next_after_writing();
        let peer = Some(Peer {
            uid: 7,
            gid: 7,
            pid: 1,
        });
        let reply = warden.handle(
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/r"}"#,
            peer,
            1,
        );
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(reply.credentials.is_none());
        assert_eq!(*revoked.lock().unwrap(), [b"ghs_unit".to_vec()]);
        assert_eq!(warden.credentials.as_ref().unwrap().live_tickets(), 0);
    }

    #[test]
    fn a_spend_asked_before_midnight_and_answered_after_is_refused() {
        let (dir, warden) = warden("midnight");
        drop(warden);
        let open = |now: u64| {
            let service = Credentials::new(
                Box::new(OneRepo {
                    revoked: Default::default(),
                }),
                Box::new(Live),
                [7].into(),
                [("p".to_owned(), 1000)].into(),
            );
            Warden::new(
                Policies::load(&dir.join("policies")).unwrap(),
                AuditLog::open(&dir.join("audit.log")).unwrap(),
            )
            .with_credentials(service, now)
            .unwrap()
        };
        let peer = Some(Peer {
            uid: 7,
            gid: 7,
            pid: 1,
        });
        let spend = |warden: &Warden, micros: u64, now: u64| {
            let line = format!(r#"{{"op":"spend","run":"r","step":"s","usd_micros":{micros}}}"#);
            warden.handle(line.as_bytes(), peer, now).decision
        };
        const MIDNIGHT: u64 = 20 * 86400;
        let warden = open(MIDNIGHT - 100);
        assert_eq!(spend(&warden, 600, MIDNIGHT + 10), Verdict::Allow);
        // Stamped before midnight, answered after the ledger moved on: refused, not counted.
        assert_eq!(spend(&warden, 400, MIDNIGHT - 5), Verdict::Deny);
        drop(warden);
        // After a restart the day's total is the same 600, so 400 more fits and 1 more doesn't.
        let warden = open(MIDNIGHT + 20);
        assert_eq!(spend(&warden, 400, MIDNIGHT + 30), Verdict::Allow);
        assert_eq!(spend(&warden, 1, MIDNIGHT + 40), Verdict::Deny);
    }

    #[test]
    fn a_spend_that_would_overflow_the_days_total_is_refused() {
        let (dir, warden) = warden("overflow");
        drop(warden);
        let service = Credentials::new(
            Box::new(OneRepo {
                revoked: Default::default(),
            }),
            Box::new(Live),
            [7].into(),
            [("p".to_owned(), u64::MAX)].into(),
        );
        let warden = Warden::new(
            Policies::load(&dir.join("policies")).unwrap(),
            AuditLog::open(&dir.join("audit.log")).unwrap(),
        )
        .with_credentials(service, 100)
        .unwrap();
        let peer = Some(Peer {
            uid: 7,
            gid: 7,
            pid: 1,
        });
        let spend = |micros: u64| {
            let line = format!(r#"{{"op":"spend","run":"r","step":"s","usd_micros":{micros}}}"#);
            warden.handle(line.as_bytes(), peer, 200).decision
        };
        let near_the_top = u64::MAX - 5;
        let credentials = warden.credentials.as_ref().unwrap();
        credentials.ledger().add("p", near_the_top, 200);
        // A floor of u64::MAX: 10 more would wrap, and a saturating sum would read as within it.
        assert_eq!(spend(10), Verdict::Deny);
        assert_eq!(spend(5), Verdict::Allow);
        assert_eq!(spend(1), Verdict::Deny);
    }

    #[test]
    fn a_forbid_stays_saved_when_its_record_may_be_in_the_log() {
        let (dir, warden) = warden("may-remain");
        lock(&warden.audit).fail_next_after_writing();
        let reply = warden.handle(FORBID, None, 1);
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(
            reply.reasons.iter().any(|r| r.contains("stays saved")),
            "{:?}",
            reply.reasons
        );
        assert_eq!(saved(&dir), 1);
        // The record is in the log, and nothing more is written until a restart.
        assert_eq!(
            std::fs::read_to_string(dir.join("audit.log"))
                .unwrap()
                .lines()
                .count(),
            1
        );
        let reply = warden.handle(FORBID, None, 2);
        assert_eq!(reply.decision, Verdict::Deny);
    }

    #[test]
    fn a_forbid_is_taken_back_out_when_its_record_surely_isnt_in_the_log() {
        let (dir, warden) = warden("not-written");
        lock(&warden.audit).fail_next_after_writing();
        warden.handle(br#"{"op":"permit","run":"r","question":"q"}"#, None, 1);
        // The log now refuses every append before writing anything.
        let reply = warden.handle(FORBID, None, 2);
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(!reply.reasons.iter().any(|r| r.contains("stays saved")));
        assert_eq!(saved(&dir), 0);
    }

    #[test]
    fn a_lost_permit_stays_on_disk_until_its_recovery_is_recorded() {
        let (dir, warden) = warden("recover-unrecorded");
        {
            let policies = warden.read_policies();
            let pending = policies
                .prepare_permit("permit (principal, action, resource);")
                .unwrap();
            policies.save(&pending).unwrap();
        }
        drop(warden);
        // Started again, it finds the permit saved with no record.
        let policies = Policies::load(&dir.join("policies")).unwrap();
        let warden = Warden::new(policies, AuditLog::open(&dir.join("audit.log")).unwrap());
        assert_eq!(saved(&dir), 1);
        lock(&warden.audit).fail_next_after_writing();
        assert!(warden.recover_forbids(1).is_err());
        // The file stays for the next start to find and record again.
        assert_eq!(saved(&dir), 1);
    }

    #[test]
    fn a_lost_permit_that_cant_be_removed_is_recorded_as_still_there() {
        let (dir, warden) = warden("recover-unremovable");
        {
            let policies = warden.read_policies();
            let pending = policies
                .prepare_permit("permit (principal, action, resource);")
                .unwrap();
            policies.save(&pending).unwrap();
        }
        drop(warden);
        let policies = Policies::load(&dir.join("policies")).unwrap();
        let warden = Warden::new(policies, AuditLog::open(&dir.join("audit.log")).unwrap());
        // Gone from the folder behind the warden's back, so removing it fails.
        for entry in std::fs::read_dir(dir.join("policies")).unwrap() {
            std::fs::remove_file(entry.unwrap().path()).unwrap();
        }
        assert!(warden.recover_forbids(1).is_err());
        let log = std::fs::read_to_string(dir.join("audit.log")).unwrap();
        let reasons: Vec<String> = log
            .lines()
            .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
            .map(|record| record["reasons"][0].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(reasons.len(), 2, "{reasons:?}");
        assert!(
            reasons[0].contains("is being taken back out"),
            "{reasons:?}"
        );
        assert!(
            reasons[1].contains("couldn't be taken back out"),
            "{reasons:?}"
        );
    }
}
