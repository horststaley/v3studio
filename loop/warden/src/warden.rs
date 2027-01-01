//! Answers one request line: decide, record, reply.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard, TryLockError};
use std::time::Instant;

use cedar_policy::Effect;
use serde::Serialize;

use crate::answer::{
    HOLD, MAX_PERMIT, PERMIT, RELEASE, owner_answer, permit_body, shows_as_written,
};
use crate::audit::{self, AuditLog, Grant, Peer, Record, Reservation, Spent, Verdict};
use crate::config::{GATE_CONTEXT, GateConfig};
use crate::confirm::{ConfirmRequest, confirmed_session};
use crate::credentials::{
    Credentials, Granted, MAX_RESERVATIONS, MAX_SESSION, NotAdded, ProxySession, RESERVATION_LIFE,
    SessionOf, SpendState, first_kept, push_random_hex, scrub, utc_day,
};
use crate::digest::sha256_hex;
use crate::gate::{Facts, Gathered, decide, gather, held};
use crate::github::{Minted, RepoName, format_utc};
use crate::holds::{CODE_BYTES, Hold, HoldChange, Holds, hold_body, hold_key, release_body};
use crate::login::{LoginRequest, UseRequest, Yes, agreed, under_way};
use crate::phones::PhoneKey;
use crate::policy::{MAX_REASON, Policies};
use crate::pulls::{PullRequest, Pulls};
use crate::rate::TokenBucket;
use crate::request::{
    Check, CredentialsRequest, EndRequest, Gate, HoldRequest, Permit, PolicyRequest, PrRef,
    ReleaseRequest, RenewRequest, Request, Resource, ResourceKind, RevokeRequest, SitesRequest,
    SpendRequest, TicketRequest, UsageRequest, clip, parse_request,
};
use crate::runs::{Runs, Step, read_run};
use crate::secret::Secret;
use crate::server::unix_now;
use crate::studio::{DISPATCHER, Sites};

const OVER_RATE: &str = "over the connection's request rate";
const NOT_CONFIGURED: &str = "credentials and spending aren't configured on this warden";
const GATE_NOT_CONFIGURED: &str =
    "the gate isn't configured on this warden, so it reads neither GitHub nor V3 Studio for it";
const OVER_OUTSIDE_RATE: &str = "over the warden's rate for gate and permit requests";
const OUTSIDE_BUSY: &str = "another gate or permit request is under way; send it again after";

/// Gate and permit requests read GitHub and V3 Studio, so they share one bucket across every
/// connection: a client that reconnects gets no new tokens. Each costs the most calls a gate can
/// make on the installation's limit: an App token, the PR twice, one page each of rules, check
/// runs and statuses, the commit's check suite count, the post, and revoking the token when an
/// answer quotes it. So the warden takes 10 at once, then one every 9 seconds: at most about
/// 3,700 calls in an hour, under GitHub's 5,000 for an installation. The App's own id, kept once
/// read with its JWT, counts on the App's own limit, not the installation's.
const OUTSIDE_BURST: u64 = 10 * OUTSIDE_COST;
const OUTSIDE_COST: u64 = 9;
const OUTSIDE_PER_SECOND: u64 = 1;

/// What the warden reads and writes outside itself, and the owner's config for it.
pub struct Outside {
    pub config: GateConfig,
    pub github: Box<dyn Pulls>,
    pub studio: Box<dyn Runs>,
    pub phones: ReadPhones,
}

/// Reads this server's name and the owner's phones as they are now, so one that was removed counts no
/// more from then on.
pub type ReadPhones = Box<dyn Fn() -> Result<(String, Vec<PhoneKey>), String> + Send + Sync>;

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
    /// The sites a dispatcher's box may reach, for an allowed `sites` request.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sites: Option<Sites>,
    /// The holds in force, for a `holds` request.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub holds: Option<Vec<Hold>>,
    /// The session a claimed proxy ticket was issued for, to the proxy that claimed it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<ProxySession>,
    /// What the config holds that is safe to show, for a `settings` request.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<Shown>,
    /// The confirmed session that asked for a login change, for an allowed `confirm`. No other reply
    /// has it, and that one has no box's session.
    #[serde(rename = "session", skip_serializing_if = "Option::is_none")]
    pub confirmed: Option<String>,
    /// All that stops a refused `gate` is that the owner's answer came from a session that isn't
    /// confirmed, so the run may ask again. Left out when false.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unlisted_device: bool,
    /// The owner's Yes to the use of a login, for an allowed `login`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login: Option<Yes>,
}

/// The config's parts a `settings` request shows. Never a key, a token, an App or installation
/// id, or a session id: confirmed sessions are only counted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Shown {
    /// Each V3 Studio project's daily spending limit, in millionths of a US dollar. Null when
    /// credentials and spending aren't configured.
    pub daily_floors: Option<BTreeMap<String, u64>>,
    /// What each of those projects spent on each of the last eight UTC days it spent on, today
    /// included, oldest first; null as `daily_floors` is.
    pub spent: Option<BTreeMap<String, Vec<DaySpent>>>,
    /// The projects whose builders may change CI files; null as `daily_floors` is.
    pub builders_change_ci: Option<BTreeSet<String>>,
    /// The gate's part; null when the gate isn't configured.
    pub gate: Option<ShownGate>,
    /// The policy files' names.
    pub policies: Vec<String>,
    /// Always true: this warden can read where a project's tickets live on a setup's card.
    pub project_tickets: bool,
    /// Always true: it can read a project's own image file there.
    pub project_image: bool,
}

/// What a project spent on a day, as its daily floor counts it: open reservations included.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DaySpent {
    /// Days since 1970-01-01, UTC.
    pub day: u64,
    pub usd_micros: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ShownGate {
    /// The fewest reviewers a run may merge with.
    pub reviewers: usize,
    pub repos: BTreeMap<String, ShownRepo>,
    /// How many of the owner's devices the gate takes answers from.
    pub confirmed_sessions: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ShownRepo {
    pub required_checks: BTreeSet<String>,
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
            sites: None,
            holds: None,
            session: None,
            settings: None,
            confirmed: None,
            unlisted_device: false,
            login: None,
        }
    }
}

/// Checks share the policies; a forbid takes them alone. The audit log has its own lock, and
/// explain reads the file without either, so a long scan holds up no one. A gate shares the
/// holds from its last read of them to its post; a hold or release takes them alone.
pub struct Warden {
    policies: RwLock<Policies>,
    holds: RwLock<Holds>,
    /// The warden's own user, which, beside root, may hold and release over the socket.
    own_uid: u32,
    audit: Mutex<AuditLog>,
    audit_path: PathBuf,
    synced: Arc<AtomicU64>,
    credentials: Option<Credentials>,
    outside: Option<Outside>,
    /// One gate or permit at a time.
    outside_turn: Mutex<TokenBucket>,
}

impl Warden {
    pub fn new(policies: Policies, mut audit: AuditLog) -> Self {
        Warden {
            policies: RwLock::new(policies),
            holds: RwLock::new(audit.take_holds()),
            // SAFETY: geteuid has no preconditions.
            own_uid: unsafe { libc::geteuid() },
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
        let (spent, reserved) = audit::spent_from(
            &self.audit_path,
            first_kept(day),
            now.saturating_sub(RESERVATION_LIFE),
        )?;
        credentials.ledger().restore(day, spent, reserved);
        self.credentials = Some(credentials);
        Ok(self)
    }

    /// The step a live proxy ticket was issued for.
    pub fn ticket_for(&self, ticket: &str, now: u64) -> Option<SessionOf> {
        self.credentials.as_ref()?.ticket_for(ticket, now)
    }

    pub fn policy_version(&self) -> String {
        self.read_policies().version().to_owned()
    }

    /// What the config holds that is safe to show (see `Shown`).
    fn shown(&self, now: u64) -> Shown {
        Shown {
            daily_floors: self.credentials.as_ref().map(|c| c.floors().clone()),
            spent: self.credentials.as_ref().map(|c| {
                let mut ledger = c.ledger();
                let days = |(day, usd_micros)| DaySpent { day, usd_micros };
                c.floors()
                    .keys()
                    .map(|p| {
                        let recent = ledger.recent(p, now).into_iter().map(days).collect();
                        (p.clone(), recent)
                    })
                    .collect()
            }),
            builders_change_ci: self
                .credentials
                .as_ref()
                .map(|c| c.builders_changing_ci().clone()),
            gate: self.outside.as_ref().map(|outside| ShownGate {
                reviewers: outside.config.reviewers,
                repos: outside
                    .config
                    .repos
                    .iter()
                    .map(|(repo, config)| {
                        let required_checks = config.required_checks.clone();
                        (repo.clone(), ShownRepo { required_checks })
                    })
                    .collect(),
                confirmed_sessions: outside.config.confirmed_sessions.len(),
            }),
            policies: self.read_policies().file_names(),
            project_tickets: true,
            project_image: true,
        }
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
            Request::Sites(asked) => return self.sites(record, asked, peer),
            Request::Usage(asked) => return self.usage(record, asked, peer, now),
            Request::Ticket(asked) => return self.ticket(record, asked, peer, now),
            Request::Renew(asked) => return self.renew(record, asked, peer, now),
            Request::End(asked) => return self.end(record, asked, peer),
            Request::Revoke(asked) => return self.revoke(record, asked, peer),
            Request::Permit(permit) => return self.permit(record, permit),
            Request::Gate(gate) => return self.gate(record, gate),
            Request::Hold(asked) => return self.hold(record, asked, peer),
            Request::Confirm(asked) => return self.confirm(record, asked),
            Request::Login(asked) => return self.login(record, asked),
            Request::Use(asked) => return self.login_use(record, asked),
            Request::Release(asked) => return self.release(record, asked, peer),
            Request::Holds(asked) => {
                record.policy_version = self.policy_version();
                let holds = self.read_holds();
                let shown: Vec<Hold> = match asked.pr.as_deref().map(PrRef::parse) {
                    None => holds.all().into_iter().cloned().collect(),
                    Some(Ok(pr)) => holds.on(&hold_key(&pr)).into_iter().cloned().collect(),
                    Some(Err(why)) => {
                        record.reasons = vec![why.to_string()];
                        return self.record(record);
                    }
                };
                drop(holds);
                record.decision = Verdict::Allow;
                record.reasons = vec![format!("{} holds in force", shown.len())];
                let mut reply = self.record(record);
                if reply.decision == Verdict::Allow {
                    reply.holds = Some(shown);
                }
                return reply;
            }
            Request::Settings(_) => {
                record.policy_version = self.policy_version();
                let shown = self.shown(now);
                record.decision = Verdict::Allow;
                record.reasons = vec!["the config's parts that are safe to show".to_owned()];
                let mut reply = self.record(record);
                if reply.decision == Verdict::Allow {
                    reply.settings = Some(shown);
                }
                return reply;
            }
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
        let key = hold_key(&pr);
        let holds = self.read_holds().on(&key).into_iter().cloned().collect();
        let facts = Facts {
            pull,
            required,
            checks,
            app,
            holds,
            run,
            reviewers: outside.config.reviewers,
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
            let mut reply = self.record(record);
            // Unrecorded, the refusal is the log's.
            reply.unlisted_device = decision.unlisted_device && reply.seq.is_some();
            return reply;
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
        // The run is read again first, as it takes longest; then the holds; the PR is read last,
        // right before posting, so a hold or new head that comes during the run's read is still
        // seen. The holds are shared until the post is done: a hold set before this read stops
        // the post, and one sent after it waits for the post, then takes effect.
        let failed = self.run_changed(outside, gate, &facts).or_else(|| {
            let holds = self.read_holds();
            let now_held = holds.on(&key);
            if !now_held.is_empty() {
                return Some(format!("{} before posting", held(now_held)));
            }
            match outside.github.pull(&pr) {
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
            }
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

    /// What changed in the run since the decision that rested on it: anything the gate read (a
    /// review round, the merge question). None when nothing did. The checks aren't read again:
    /// the branch's rules or protection, which the config's `required_checks` are to mirror,
    /// guard them at merge.
    fn run_changed(&self, outside: &Outside, gate: &Gate, facts: &Facts) -> Option<String> {
        match read_run(outside.studio.as_ref(), &gate.run, &gate.head) {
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
                record.reasons = vec![clip(&String::from(why), MAX_REASON)];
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
        // Short enough that its question fits one step read, whatever its text escapes to.
        if policy.len() > MAX_PERMIT {
            record.reasons = vec![format!("the policy text is longer than {MAX_PERMIT} bytes")];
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

    /// Sets a hold on a PR: the one the owner's answer to a hold question names, or one root or
    /// the warden's own user asks for over the socket. It's in force once its record is written.
    fn hold(&self, mut record: Record, asked: &HoldRequest, peer: Option<Peer>) -> Reply {
        record.policy_version = self.policy_version();
        let Some(outside) = &self.outside else {
            record.reasons = vec![GATE_NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        let (pr, why) = match (&asked.run, &asked.question, &asked.pr, &asked.reason) {
            (Some(run), Some(question), _, _) => match hold_answer(outside, run, question) {
                Ok(answered) => answered,
                Err(why) => {
                    record.reasons = vec![clip(&why, MAX_REASON)];
                    return self.record(record);
                }
            },
            (_, _, Some(pr), Some(reason)) => match self.owner_on_socket(peer) {
                Ok(uid) => (
                    pr.clone(),
                    format!("held by uid {uid} over the warden's socket: {reason}"),
                ),
                Err(why) => {
                    record.reasons = vec![why];
                    return self.record(record);
                }
            },
            _ => {
                record.reasons = vec!["hold takes run and question, or pr and reason".into()];
                return self.record(record);
            }
        };
        let key = match served(outside, &pr) {
            Ok(key) => key,
            Err(why) => {
                record.reasons = vec![clip(&why, MAX_REASON)];
                return self.record(record);
            }
        };
        record.pr = Some(key.clone());
        let mut holds = self.write_holds();
        if let Some(why) = used(&holds, &record) {
            record.reasons = vec![why];
            return self.record(record);
        }
        // Drawn now, so no one can know it before the hold is set: a release names it.
        let mut code = String::with_capacity(2 * CODE_BYTES);
        if let Err(why) = push_random_hex::<CODE_BYTES>(&mut code) {
            record.reasons = vec![clip(&format!("drawing the hold's code: {why}"), MAX_REASON)];
            return self.record(record);
        }
        record.hold = Some(HoldChange {
            pr: key,
            releases: None,
            code: Some(code),
        });
        record.decision = Verdict::Allow;
        record.reasons = vec![clip(&why, MAX_REASON)];
        self.append_hold(&mut holds, record)
    }

    /// Ends a hold: the one the owner's answer to a release question names by its number and
    /// code, or one root or the warden's own user names by its number over the socket.
    fn release(&self, mut record: Record, asked: &ReleaseRequest, peer: Option<Peer>) -> Reply {
        record.policy_version = self.policy_version();
        let Some(outside) = &self.outside else {
            record.reasons = vec![GATE_NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        // An answer names the hold by its number and code; root names it by its number.
        let (pr, hold, why) = match (&asked.run, &asked.question, &asked.pr, asked.hold) {
            (Some(run), Some(question), _, _) => match release_answer(outside, run, question) {
                Ok((pr, name, why)) => (pr, Err(name), why),
                Err(why) => {
                    record.reasons = vec![clip(&why, MAX_REASON)];
                    return self.record(record);
                }
            },
            (_, _, Some(pr), Some(hold)) => match self.owner_on_socket(peer) {
                Ok(uid) => (
                    pr.clone(),
                    Ok(hold),
                    format!("released by uid {uid} over the warden's socket"),
                ),
                Err(why) => {
                    record.reasons = vec![why];
                    return self.record(record);
                }
            },
            _ => {
                record.reasons = vec!["release takes run and question, or pr and hold".into()];
                return self.record(record);
            }
        };
        record.subject = Some(match &hold {
            Ok(number) => format!("hold {number}"),
            Err(name) => clip(&format!("hold {name}"), MAX_REASON),
        });
        let key = match served(outside, &pr) {
            Ok(key) => key,
            Err(why) => {
                record.reasons = vec![clip(&why, MAX_REASON)];
                return self.record(record);
            }
        };
        record.pr = Some(key.clone());
        let mut holds = self.write_holds();
        if let Some(why) = used(&holds, &record) {
            record.reasons = vec![why];
            return self.record(record);
        }
        let found = match &hold {
            Ok(number) => holds.find(*number, &key),
            Err(name) => holds.named(name, &key),
        };
        let hold = match found {
            Ok(live) => live.hold,
            Err(why) => {
                record.reasons = vec![clip(&why, MAX_REASON)];
                return self.record(record);
            }
        };
        record.subject = Some(format!("hold {hold}"));
        record.hold = Some(HoldChange {
            pr: key,
            releases: Some(hold),
            code: None,
        });
        record.decision = Verdict::Allow;
        record.reasons = vec![clip(&why, MAX_REASON)];
        self.append_hold(&mut holds, record)
    }

    /// Root, or the warden's own user: the only peers that may hold or release over the socket.
    /// Either could already write the warden's config and state, so each stands for the owner.
    fn owner_on_socket(&self, peer: Option<Peer>) -> Result<u32, String> {
        match peer {
            Some(peer) if peer.uid == 0 || peer.uid == self.own_uid => Ok(peer.uid),
            Some(peer) => Err(format!(
                "uid {} may not hold or release over the socket: only root or the warden's own \
                 user may, or the owner by answering a question",
                peer.uid
            )),
            None => {
                Err("a caller the socket can't name may not hold or release over the socket".into())
            }
        }
    }

    /// Writes a hold or release record and puts it in force once written. A hold whose record
    /// may be in the log all the same is put in force too, as the next start may find it there; a
    /// release is put in force only once surely written.
    fn append_hold(&self, holds: &mut Holds, mut record: Record) -> Reply {
        let mut audit = lock(&self.audit);
        audit.stamp(&mut record);
        let written = record.clone();
        let (mut reply, may_remain) = append_to(&mut audit, record);
        drop(audit);
        let setting = written.hold.as_ref().is_some_and(|h| h.releases.is_none());
        if reply.decision == Verdict::Allow {
            holds.apply(&written);
        } else if may_remain && setting {
            holds.apply(&written);
            reply.reasons.push(format!(
                "the record may be in the log, so hold {} is in force",
                written.seq
            ));
        } else if may_remain {
            reply.reasons.push(
                "the record may be in the log, so the hold stays in force until the next start, \
                 which releases it if the record is there"
                    .into(),
            );
        }
        reply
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

    /// Checks the caller, the policies and V3 Studio, issues a proxy ticket for the step, and
    /// records it before handing it out. No token is minted: the egress proxy gets the session's
    /// as it claims the ticket. A ticket whose record isn't written is withdrawn.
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
        let check = credentials_check(&asked.run, &asked.step, &repo);
        let outcome = {
            let policies = self.read_policies();
            record.policy_version = policies.version().to_owned();
            policies.check(&check)
        };
        if !outcome.allow {
            record.reasons = outcome.reasons;
            return self.record(record);
        }
        let live = service.live_step(&asked.run, &asked.step).and_then(|view| {
            Credentials::project_repo(&view, &repo)?;
            service.step_role(&view, &asked.role).map(|_| ())
        });
        if let Err(why) = live {
            record.reasons = vec![clip(&why, MAX_REASON)];
            return self.record(record);
        }
        let of = SessionOf {
            run: asked.run.clone(),
            step: asked.step.clone(),
            repo: repo.full(),
            role: asked.role.clone(),
            deadline: now.saturating_add(asked.time_limit_secs.min(MAX_SESSION)),
        };
        let deadline = of.deadline;
        let (ticket, ticket_expires_at) = match service.issue_ticket(of, now) {
            Ok(issued) => issued,
            Err(why) => {
                record.reasons = vec![why];
                return self.record(record);
            }
        };
        // Decided again, holding the policies until the ticket is recorded, so a forbid recorded
        // meanwhile wins.
        let policies = self.read_policies();
        let outcome = policies.check(&check);
        record.policy_version = policies.version().to_owned();
        record.reasons = outcome.reasons;
        if outcome.allow {
            record.decision = Verdict::Allow;
            record.reasons.push(format!(
                "{} proxy ticket for {} until {}, its session until {} at the latest",
                asked.role,
                repo.full(),
                format_utc(ticket_expires_at),
                format_utc(deadline)
            ));
        }
        scrub(&mut record.reasons, &[&ticket]);
        let mut reply = self.record(record);
        drop(policies);
        if reply.decision == Verdict::Allow {
            reply.credentials = Some(Granted {
                repo: repo.full(),
                proxy_ticket: ticket,
                proxy_ticket_expires_at: format_utc(ticket_expires_at),
                deadline: format_utc(deadline),
            });
        } else {
            service.withdraw_ticket(&ticket);
            scrub(&mut reply.reasons, &[&ticket]);
        }
        reply
    }

    /// Hands the egress proxy the session a live ticket was issued for, once, with the session's
    /// first GitHub token and the key it renews the session by: the claim takes the ticket, so
    /// it opens one box's socket. The policies and V3 Studio are asked again, as for the
    /// credentials, so a forbid for the run, or a step that ended, since stops the box's way out
    /// too. A claim whose record isn't written leaves the ticket as it was.
    fn ticket(
        &self,
        mut record: Record,
        asked: &TicketRequest,
        peer: Option<Peer>,
        now: u64,
    ) -> Reply {
        record.policy_version = self.policy_version();
        let Some(service) = &self.credentials else {
            record.reasons = vec![NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        if !service.is_proxy(peer.map(|p| p.uid)) {
            record.reasons = vec![not_the_proxy(peer, "claim proxy tickets")];
            return self.record(record);
        }
        let Some((of, ticket_expires_at)) = service.take_ticket(&asked.ticket, now) else {
            record.reasons = vec![
                "no live proxy ticket matches: unknown, expired or claimed already".to_owned(),
            ];
            return self.record(record);
        };
        let ticket = Secret::from_string(asked.ticket.clone());
        let mut reply = self.mint_session(service, record, &of, None, now);
        if reply.decision != Verdict::Allow && reply.seq.is_none() {
            service.restore_ticket(&asked.ticket, of, ticket_expires_at);
        }
        scrub(&mut reply.reasons, &[&ticket]);
        reply
    }

    /// A new token for a box's session, for the same run, step, repo and role as its first: the
    /// egress proxy's, by the session's key, before the deadline. The policies and V3 Studio are
    /// asked again, as for the first.
    fn renew(
        &self,
        mut record: Record,
        asked: &RenewRequest,
        peer: Option<Peer>,
        now: u64,
    ) -> Reply {
        record.policy_version = self.policy_version();
        let Some(service) = &self.credentials else {
            record.reasons = vec![NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        if !service.is_proxy(peer.map(|p| p.uid)) {
            record.reasons = vec![not_the_proxy(peer, "renew box sessions")];
            return self.record(record);
        }
        let Some(of) = service.session(&asked.session, now) else {
            record.reasons = vec![
                "no live box session matches: unknown, ended, past its deadline, or opened before \
                 the warden started"
                    .to_owned(),
            ];
            return self.record(record);
        };
        let key = Secret::from_string(asked.session.clone());
        let mut reply = self.mint_session(service, record, &of, Some(&asked.session), now);
        scrub(&mut reply.reasons, &[&key]);
        reply
    }

    /// Asks the policies and V3 Studio, mints the step's token for `of`, and records it, holding
    /// the policies until the record is written: at a claim (`key` None), opening the session;
    /// at a renewal, for the session `key`. Every token not handed out is revoked.
    fn mint_session(
        &self,
        service: &Credentials,
        mut record: Record,
        of: &SessionOf,
        key: Option<&str>,
        now: u64,
    ) -> Reply {
        record.run = Some(of.run.clone());
        record.step = Some(of.step.clone());
        let check = match RepoName::parse(&of.repo) {
            Ok(repo) => credentials_check(&of.run, &of.step, &repo),
            Err(why) => {
                record.reasons = vec![clip(&why, MAX_REASON)];
                return self.record(record);
            }
        };
        record.subject = Some(subject(&check));
        let outcome = {
            let policies = self.read_policies();
            record.policy_version = policies.version().to_owned();
            policies.check(&check)
        };
        if !outcome.allow {
            record.reasons = outcome.reasons;
            return self.record(record);
        }
        let minted = match mint_for(service, of, now) {
            Ok(minted) => minted,
            Err(reasons) => {
                record.reasons = reasons;
                return self.record(record);
            }
        };
        let opened = match key {
            None => service
                .open_session(of.clone(), &minted.token, now)
                .map(Some),
            Some(key) => service.add_token(key, &minted.token).map(|()| None),
        };
        let opened = match opened {
            Ok(opened) => opened,
            // A token a session holds already is that session's: refused, and not revoked, so
            // revoking one session's token never takes another's. Unless it's text the refusal's
            // record holds anyway (its run, its step, its repo): written with it, it would be a
            // live token the log spells out, so it's revoked, the other session's though it is.
            Err(NotAdded::Held) => {
                record.reasons =
                    vec!["GitHub's token is one a box session holds already".to_owned()];
                // A record that doesn't hold it is checked and written under one hold of the
                // log, so the line checked is the line written, its chain digest included.
                let mut audit = lock(&self.audit);
                audit.stamp(&mut record);
                if !holds(&record, &minted.token) {
                    return append_to(&mut audit, record).0;
                }
                drop(audit);
                // Revoked before it's written, so the line spells out no live token. The record
                // is written all the same, as every decision is: its text is the run's, step's or
                // repo's, which the run's records held before this one. It's taken from the
                // session that held it, and held still till GitHub answers; if GitHub refused, it
                // goes back to that session, and its end tries again.
                let taken = service.forget_token(&minted.token, false).is_some();
                if revoke_into(service, &minted.token, taken, &mut record.reasons, now) {
                    record
                        .reasons
                        .push("and is text the record holds, so it was revoked".to_owned());
                }
                scrub(&mut record.reasons, &[&minted.token]);
                return self.record(record);
            }
            Err(NotAdded::Refused(why)) => {
                record.reasons = vec![why];
                revoke_into(service, &minted.token, false, &mut record.reasons, now);
                scrub(&mut record.reasons, &[&minted.token]);
                return self.record(record);
            }
        };
        let expires_at = minted.expires_at.min(of.deadline);
        let said = match key {
            None => format!(
                "proxy ticket for {} claimed: a {} token until {}, the session until {} at the latest",
                of.repo,
                of.role,
                format_utc(expires_at),
                format_utc(of.deadline)
            ),
            Some(_) => format!(
                "the box session for {} renewed: a {} token until {}, the session until {} at the latest",
                of.repo,
                of.role,
                format_utc(expires_at),
                format_utc(of.deadline)
            ),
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
                repo: of.repo.clone(),
                role: of.role.clone(),
                expires_at: minted.expires_at,
            });
            record.reasons.push(said);
        }
        let mut secrets = vec![&minted.token];
        secrets.extend(opened.as_ref());
        scrub(&mut record.reasons, &secrets);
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
            reply.session = Some(ProxySession {
                run: of.run.clone(),
                step: of.step.clone(),
                repo: of.repo.clone(),
                expires_at,
                deadline: of.deadline,
                sites: key.is_none() && of.role == DISPATCHER,
                key: opened,
                token: minted.token,
            });
            return reply;
        }
        // The session opened here holds no token but this one, as no one has its key.
        let taken = match (&opened, key) {
            (Some(opened), _) => opened
                .expose_str()
                .is_some_and(|opened| service.close_session(opened).is_some()),
            (None, Some(key)) => minted
                .token
                .expose_str()
                .is_some_and(|token| service.take_token(key, token)),
            (None, None) => false,
        };
        revoke_into(service, &minted.token, taken, &mut reply.reasons, now);
        scrub(&mut reply.reasons, &secrets);
        reply
    }

    /// Revokes a token of a box's session, one the egress proxy has renewed past, once the
    /// requests that carried it are done. Only a token minted for that session, and not revoked
    /// yet, is revoked.
    fn revoke(&self, mut record: Record, asked: &RevokeRequest, peer: Option<Peer>) -> Reply {
        record.policy_version = self.policy_version();
        let Some(service) = &self.credentials else {
            record.reasons = vec![NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        if !service.is_proxy(peer.map(|p| p.uid)) {
            record.reasons = vec![not_the_proxy(peer, "revoke box sessions' tokens")];
            return self.record(record);
        }
        let Some(of) = service.session_any(&asked.session) else {
            record.reasons = vec!["no box session matches".to_owned()];
            return self.record(record);
        };
        record.run = Some(of.run.clone());
        record.step = Some(of.step.clone());
        record.subject = Some(format!("a {} token for {}", of.role, of.repo));
        let token = Secret::from_string(asked.token.clone());
        let key = Secret::from_string(asked.session.clone());
        if !service.take_token(&asked.session, &asked.token) {
            record.reasons = vec!["the token isn't one of the session's live tokens".to_owned()];
            return self.record(record);
        }
        record.reasons = vec!["a token the session renewed past".to_owned()];
        match service.revoke(&token, true, record.time) {
            Ok(()) => record.decision = Verdict::Allow,
            Err(why) => record
                .reasons
                .push(clip(&format!("revoking it failed: {why}"), MAX_REASON)),
        }
        scrub(&mut record.reasons, &[&token, &key]);
        self.record(record)
    }

    /// Ends a box's session, as the egress proxy does when the box's process exits, its time is
    /// up, or its access ended: every live token of the session is revoked, `token`, the one the
    /// proxy last held, among them, and the session forgotten, so it renews nothing more.
    fn end(&self, mut record: Record, asked: &EndRequest, peer: Option<Peer>) -> Reply {
        record.policy_version = self.policy_version();
        let Some(service) = &self.credentials else {
            record.reasons = vec![NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        if !service.is_proxy(peer.map(|p| p.uid)) {
            record.reasons = vec![not_the_proxy(peer, "end box sessions")];
            return self.record(record);
        }
        let token = Secret::from_string(asked.token.clone());
        let key = Secret::from_string(asked.session.clone());
        let (ours, ended) = service.end_session(&asked.session, &asked.token);
        let Some((of, rest)) = ended else {
            record.reasons = vec!["no box session matches".to_owned()];
            return self.record(record);
        };
        record.run = Some(of.run.clone());
        record.step = Some(of.step.clone());
        record.subject = Some(format!("the box session for {}", of.repo));
        record.reasons = vec!["the box session ended".to_owned()];
        let mut revoking = Vec::new();
        if ours {
            revoking.push(token.clone());
        }
        revoking.extend(rest);
        if !ours {
            record
                .reasons
                .push("the token named isn't one of the session's live tokens".into());
        }
        let mut failed = 0;
        for live in &revoking {
            if let Err(why) = service.revoke(live, true, record.time) {
                failed += 1;
                record
                    .reasons
                    .push(clip(&format!("revoking a token failed: {why}"), MAX_REASON));
            }
        }
        // Allowed only once the token named is revoked, and every other the session held:
        // anything less, the proxy logs as a token left to live out its hour.
        if ours && failed == 0 {
            record.decision = Verdict::Allow;
        }
        record.reasons.push(match revoking.len() - failed {
            1 => "its token revoked".to_owned(),
            n => format!("{n} of its tokens revoked"),
        });
        let mut secrets: Vec<&Secret> = vec![&token, &key];
        secrets.extend(&revoking);
        scrub(&mut record.reasons, &secrets);
        self.record(record)
    }

    /// A `ticket` or `renew` reply that couldn't be sent: no one got its token, so it's revoked
    /// and taken from its session. A claim's session, whose key no one got either, is ended.
    pub fn undelivered(&self, reply: &Reply, peer: Option<Peer>, now: u64) {
        let (Some(service), Some(session)) = (&self.credentials, &reply.session) else {
            return;
        };
        let claim = session.key.is_some();
        let Some((of, rest)) = service.forget_token(&session.token, claim) else {
            return;
        };
        let mut record = Record::new(now, peer, "undelivered");
        record.run = Some(of.run.clone());
        record.step = Some(of.step.clone());
        record.subject = Some(format!("a {} token for {}", of.role, of.repo));
        record.policy_version = self.policy_version();
        record.reasons = vec![match reply.seq {
            Some(seq) => format!("the reply to record {seq} wasn't delivered"),
            None => "a reply wasn't delivered".to_owned(),
        }];
        // A claim's session holds no other token, as no one had its key to renew it; any it
        // did hold would be revoked with it.
        let mut failed = false;
        for live in std::iter::once(&session.token).chain(&rest) {
            if let Err(why) = service.revoke(live, true, now) {
                failed = true;
                record
                    .reasons
                    .push(clip(&format!("revoking a token failed: {why}"), MAX_REASON));
            }
        }
        if !failed {
            record.decision = Verdict::Allow;
            record.reasons.push("its token revoked".into());
        }
        if claim {
            record.reasons.push("its session ended".into());
        }
        let mut secrets = vec![&session.token];
        secrets.extend(session.key.as_ref());
        secrets.extend(&rest);
        scrub(&mut record.reasons, &secrets);
        let _ = self.record(record);
    }

    /// Allows a spend that keeps the step's project within its daily floor, and counts it once
    /// its record is written. A reservation, the egress proxy's alone, counts until a `usage`
    /// settles it; the reply's `seq` names it.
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
        let uid = peer.map(|p| p.uid);
        if asked.reserve && !service.is_proxy(uid) {
            record.reasons = vec![match peer {
                Some(peer) => format!("uid {} may not reserve spending", peer.uid),
                None => "a caller the socket can't name may not reserve spending".into(),
            }];
            return self.record(record);
        }
        if !asked.reserve && !service.may_ask(uid) {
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
        if asked.reserve && !ledger.room_to_reserve(now) {
            record.reasons = vec![format!("{MAX_RESERVATIONS} reservations are open already")];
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
                reserve: asked.reserve,
                settles: None,
            });
            record.reasons = vec![clip(
                &format!(
                    "project {project:?} has spent {total} of its {floor} today{}",
                    if asked.reserve {
                        ", this reservation included"
                    } else {
                        ""
                    }
                ),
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
            if asked.reserve
                && let Some(seq) = reply.seq
            {
                ledger.reserve(
                    seq,
                    Reservation {
                        project: project.clone(),
                        run: asked.run.clone(),
                        step: asked.step.clone(),
                        usd_micros: asked.usd_micros,
                        time: now,
                    },
                );
            }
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

    /// Tells the egress proxy which sites a dispatcher's box may reach, as V3 Studio has them now.
    /// The proxy asks every few seconds while a box is busy, so an answer makes no record: the
    /// proxy logs what the box then reaches. A refusal is recorded like any other.
    fn sites(&self, mut record: Record, asked: &SitesRequest, peer: Option<Peer>) -> Reply {
        record.policy_version = self.policy_version();
        let Some(service) = &self.credentials else {
            record.reasons = vec![NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        if !service.is_proxy(peer.map(|p| p.uid)) {
            record.reasons = vec![not_the_proxy(peer, "ask for a box's sites")];
            return self.record(record);
        }
        let view = match service.live_step(&asked.run, &asked.step) {
            Ok(view) => view,
            Err(why) => {
                record.reasons = vec![clip(&why, MAX_REASON)];
                return self.record(record);
            }
        };
        let Some(sites) = view.sites else {
            record.reasons = vec!["V3 Studio names no sites for the step".to_owned()];
            return self.record(record);
        };
        let mut reply = Reply::new(
            Verdict::Allow,
            vec!["the sites the project's owner allows its dispatcher".to_owned()],
            record.policy_version,
        );
        reply.sites = Some(sites);
        reply
    }

    /// Whether a confirmed session asked for a change to the logins. It reads V3 Studio once and
    /// changes nothing, so it takes no turn from the gate.
    fn confirm(&self, mut record: Record, asked: &ConfirmRequest) -> Reply {
        record.policy_version = self.policy_version();
        let session = match &self.outside {
            None => Err(GATE_NOT_CONFIGURED.to_owned()),
            Some(outside) => confirmed_session(
                outside.studio.as_ref(),
                &asked.change,
                &outside.config.confirmed_sessions,
            ),
        };
        match &session {
            Ok(session) => {
                record.decision = Verdict::Allow;
                record.reasons = vec![format!("the confirmed session {session} asked for it")];
            }
            Err(why) => record.reasons = vec![clip(why, MAX_REASON)],
        }
        let mut reply = self.record(record);
        if reply.decision == Verdict::Allow {
            reply.confirmed = session.ok();
        }
        reply
    }

    /// The owner's signed Yes to the use of a login. It reads V3 Studio once and changes nothing.
    fn login(&self, mut record: Record, asked: &LoginRequest) -> Reply {
        record.policy_version = self.policy_version();
        let yes = match &self.outside {
            None => Err(GATE_NOT_CONFIGURED.to_owned()),
            Some(outside) => (outside.phones)().and_then(|(server, phones)| {
                agreed(
                    outside.studio.as_ref(),
                    &asked.run,
                    &outside.config.confirmed_sessions,
                    &server,
                    &phones,
                    unix_now,
                )
            }),
        };
        match &yes {
            Ok(yes) => {
                record.decision = Verdict::Allow;
                record.reasons = vec![format!(
                    "the owner's phone signed a Yes for login {} on {}, for the thread {}",
                    yes.what.login, yes.what.site, yes.what.thread
                )];
            }
            Err(why) => record.reasons = vec![clip(why, MAX_REASON)],
        }
        let mut reply = self.record(record);
        if reply.decision == Verdict::Allow {
            reply.login = yes.ok();
        }
        reply
    }

    /// Whether V3 Studio asks for this use of a login right now. As `login`, it only reads.
    fn login_use(&self, mut record: Record, asked: &UseRequest) -> Reply {
        record.policy_version = self.policy_version();
        let asks = match &self.outside {
            None => Err(GATE_NOT_CONFIGURED.to_owned()),
            Some(outside) => under_way(outside.studio.as_ref(), asked),
        };
        match asks {
            Ok(()) => {
                record.decision = Verdict::Allow;
                record.reasons = vec!["V3 Studio asks for it now".to_owned()];
            }
            Err(why) => record.reasons = vec![clip(&why, MAX_REASON)],
        }
        self.record(record)
    }

    /// Settles a reservation the egress proxy made, charging what the request cost in its place,
    /// to the reservation's project, past its floor if need be: the cost has happened. Each
    /// reservation is settled once, by a report for its own run and step.
    fn usage(
        &self,
        mut record: Record,
        asked: &UsageRequest,
        peer: Option<Peer>,
        now: u64,
    ) -> Reply {
        record.policy_version = self.policy_version();
        let Some(service) = &self.credentials else {
            record.reasons = vec![NOT_CONFIGURED.to_owned()];
            return self.record(record);
        };
        if !service.is_proxy(peer.map(|p| p.uid)) {
            record.reasons = vec![match peer {
                Some(peer) => format!("uid {} may not report usage", peer.uid),
                None => "a caller the socket can't name may not report usage".into(),
            }];
            return self.record(record);
        }
        let mut ledger = service.ledger();
        let Some(reserved) = ledger
            .reservation(asked.reservation, &asked.run, &asked.step, now)
            .cloned()
        else {
            record.reasons = vec![format!(
                "no open reservation {} for this step: unknown, settled already or past its \
                 life, so it stays charged as it is",
                asked.reservation
            )];
            return self.record(record);
        };
        let project = reserved.project;
        record.decision = Verdict::Allow;
        record.spend = Some(Spent {
            project: project.clone(),
            usd_micros: asked.usd_micros,
            reserve: false,
            settles: Some(asked.reservation),
        });
        record.reasons = vec![clip(
            &format!(
                "reservation {} of {} for project {project:?} settled: {} charged, {}{}",
                asked.reservation,
                reserved.usd_micros,
                asked.usd_micros,
                asked.basis.describe(),
                match &asked.model {
                    Some(model) => format!(", model {model}"),
                    None => String::new(),
                }
            ),
            MAX_REASON,
        )];
        let mut reply = self.record(record);
        if reply.decision == Verdict::Allow {
            ledger.settle(asked.reservation, asked.usd_micros);
            reply.spend = Some(SpendState {
                spent_today: ledger.spent(&project, now),
                daily_floor: service.daily_floor(&project).unwrap_or(0),
                project,
            });
        }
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

    fn read_holds(&self) -> RwLockReadGuard<'_, Holds> {
        self.holds.read().unwrap_or_else(|e| e.into_inner())
    }

    fn write_holds(&self) -> RwLockWriteGuard<'_, Holds> {
        self.holds.write().unwrap_or_else(|e| e.into_inner())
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

/// The PR's hold key, if it's in a repo the gate serves: a hold elsewhere would hold nothing.
fn served(outside: &Outside, pr: &str) -> Result<String, String> {
    let parsed = PrRef::parse(pr).map_err(|why| why.to_string())?;
    let key = hold_key(&parsed);
    let repo = parsed.repo.to_ascii_lowercase();
    if !outside.config.repos.contains_key(&repo) {
        return Err(format!("{repo} isn't a repo the gate serves"));
    }
    Ok(key)
}

/// Why the record's question can't count, if its answer already set or released a hold.
fn used(holds: &Holds, record: &Record) -> Option<String> {
    let (run, question) = (record.run.as_ref()?, record.step.as_ref()?);
    holds.used(run, question).then(|| {
        clip(
            &format!(
                "the answer to {question:?} of run {run:?} already counted once, and counts only once"
            ),
            MAX_REASON,
        )
    })
}

/// A question step of `kind` that the owner answered `choice` from a confirmed session, with its
/// `data`'s `pr` and `body`.
fn answered<'a>(
    outside: &Outside,
    step: &'a Step,
    kind: &str,
    choice: &str,
) -> Result<(&'a str, &'a str, String), String> {
    let answer = owner_answer(step, kind, &outside.config.confirmed_sessions)?;
    if answer.choice != choice {
        return Err(format!(
            "the owner answered {:?}, not {choice:?}",
            answer.choice
        ));
    }
    let (Some(pr), Some(body)) = (answer.data["pr"].as_str(), answer.data["body"].as_str()) else {
        return Err(format!("the {kind} question's data names no pr or body"));
    };
    Ok((pr, body, answer.session.to_owned()))
}

/// Reads the question `question` of run `run` from V3 Studio.
fn read_question(outside: &Outside, run: &str, question: &str) -> Result<Step, String> {
    match outside.studio.step(run, question) {
        Ok(Some(read)) => Ok(read.step),
        Ok(None) => Err(format!("run {run:?} has no question {question:?}")),
        Err(why) => Err(format!("reading run {run:?} from V3 Studio: {why}")),
    }
}

/// Why a hold or release question whose body the apps could show as other text is refused: a
/// PR's name may hold a `_` they'd take for emphasis, as `o/a__b#7` shows as `o/ab#7` on the
/// phone.
const NOT_SHOWN: &str = "the apps may show the question's body as other text, so the owner \
                         wasn't shown what they answered; hold or release this PR from the \
                         command line";

/// The PR a hold question names, and who held it, when the owner answered `Hold` from a confirmed
/// session to a question whose body is exactly `Hold <pr>`.
fn hold_answer(outside: &Outside, run: &str, question: &str) -> Result<(String, String), String> {
    let step = read_question(outside, run, question)?;
    let (pr, body, session) = answered(outside, &step, "hold", HOLD)?;
    shown_as(
        body,
        &hold_body(pr),
        "the hold question's body isn't exactly `Hold <pr>`",
    )?;
    Ok((
        pr.to_owned(),
        format!("held by the owner from session {session}, answering {question:?} of run {run:?}"),
    ))
}

/// The PR and hold a release question names, when the owner answered `Release` from a confirmed
/// session to a question whose body is exactly `Release hold <number>-<code> on <pr>`, with who
/// released it.
fn release_answer(
    outside: &Outside,
    run: &str,
    question: &str,
) -> Result<(String, String, String), String> {
    let step = read_question(outside, run, question)?;
    let (pr, body, session) = answered(outside, &step, "release", RELEASE)?;
    let Some(hold) = step.request["data"]["hold"].as_str() else {
        return Err("the release question's data names no hold".into());
    };
    shown_as(
        body,
        &release_body(hold, pr),
        "the release question's body isn't exactly `Release hold <number>-<code> on <pr>`",
    )?;
    Ok((
        pr.to_owned(),
        hold.to_owned(),
        format!(
            "released by the owner from session {session}, answering {question:?} of run {run:?}"
        ),
    ))
}

/// Whether a question's `body` is exactly `shown`, and text the apps show as written; `wrong`
/// says how it isn't, when it isn't that text.
fn shown_as(body: &str, shown: &str, wrong: &str) -> Result<(), String> {
    if body != shown {
        return Err(format!(
            "{wrong}, so the owner wasn't shown what they answered"
        ));
    }
    if !shows_as_written(shown) {
        return Err(NOT_SHOWN.into());
    }
    Ok(())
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
                record.subject = Some(subject(&credentials_check(&asked.run, &asked.step, &repo)));
            }
        }
        Request::Spend(asked) => {
            record.run = Some(asked.run.clone());
            record.step = Some(asked.step.clone());
        }
        Request::Sites(asked) => {
            record.run = Some(asked.run.clone());
            record.step = Some(asked.step.clone());
        }
        Request::Usage(asked) => {
            record.run = Some(asked.run.clone());
            record.step = Some(asked.step.clone());
            record.subject = Some(format!("reservation {}", asked.reservation));
        }
        Request::Hold(HoldRequest {
            run,
            question,
            pr,
            reason,
        }) => {
            record.run = run.clone();
            record.step = question.clone();
            record.pr = pr.clone();
            if let Some(reason) = reason {
                record
                    .inputs
                    .insert("reason".into(), sha256_hex(reason.as_bytes()));
            }
        }
        Request::Release(ReleaseRequest {
            run,
            question,
            pr,
            hold,
        }) => {
            record.run = run.clone();
            record.step = question.clone();
            record.pr = pr.clone();
            record.subject = hold.map(|hold| format!("hold {hold}"));
        }
        Request::Holds(asked) => record.pr = asked.pr.clone(),
        Request::Settings(_) => {}
        Request::Confirm(asked) => record.subject = Some(format!("change {}", asked.change)),
        Request::Login(asked) => record.run = Some(asked.run.clone()),
        Request::Use(asked) => {
            record.run = Some(asked.run.clone());
            record.subject = Some(format!("use {}", asked.number));
        }
        // Named once the ticket or session is found: the request holds only its key, and a
        // token.
        Request::Ticket(_) | Request::Renew(_) | Request::End(_) | Request::Revoke(_) => {}
    }
}

/// The Cedar question a credentials request asks: may the step have credentials for the repo,
/// named in lowercase as GitHub names are the same in any case.
fn credentials_check(run: &str, step: &str, repo: &RepoName) -> Check {
    Check {
        run: run.to_owned(),
        pr: None,
        principal: step.to_owned(),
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

/// Asks V3 Studio whether `of`'s step is live, in its repo and with its role, mints that role's
/// token for the repo, and asks V3 Studio again, so a run stopped, or a role, repo or project
/// changed, while GitHub answered gets nothing: the token, or why not, any token minted revoked.
fn mint_for(service: &Credentials, of: &SessionOf, now: u64) -> Result<Minted, Vec<String>> {
    let repo = RepoName::parse(&of.repo).map_err(|why| vec![clip(&why, MAX_REASON)])?;
    let live = |service: &Credentials| {
        let view = service.live_step(&of.run, &of.step)?;
        Credentials::project_repo(&view, &repo)?;
        service.step_role(&view, &of.role)
    };
    let permissions = live(service).map_err(|why| vec![clip(&why, MAX_REASON)])?;
    let minted = service
        .github()
        .mint(&repo, permissions, now)
        .map_err(|why| vec![clip(&why, MAX_REASON)])?;
    // A step moved to a project whose builders' tokens differ gets nothing either.
    let again = live(service).and_then(|now_permitted| {
        if now_permitted == permissions {
            Ok(())
        } else {
            Err("the step's project in V3 Studio changed while GitHub answered".to_owned())
        }
    });
    if let Err(why) = again {
        let mut reasons = vec![clip(&why, MAX_REASON)];
        revoke_into(service, &minted.token, false, &mut reasons, now);
        // V3 Studio's words, after the token exists: checked against it like any grant's.
        scrub(&mut reasons, &[&minted.token]);
        return Err(reasons);
    }
    Ok(minted)
}

fn not_the_proxy(peer: Option<Peer>, what: &str) -> String {
    match peer {
        Some(peer) => format!("uid {} may not {what}", peer.uid),
        None => format!("a caller the socket can't name may not {what}"),
    }
}

/// Revokes a token that won't be handed out, `taken` if the caller took it from a session, saying
/// so in `reasons` if it fails: whether it was revoked.
fn revoke_into(
    service: &Credentials,
    token: &crate::secret::Secret,
    taken: bool,
    reasons: &mut Vec<String>,
    now: u64,
) -> bool {
    match service.revoke(token, taken, now) {
        Ok(()) => true,
        Err(why) => {
            reasons.push(clip(
                &format!("revoking the unused token failed: {why}"),
                MAX_REASON,
            ));
            false
        }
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
        Request::Sites(_) => "sites",
        Request::Usage(_) => "usage",
        Request::Hold(_) => "hold",
        Request::Release(_) => "release",
        Request::Holds(_) => "holds",
        Request::Settings(_) => "settings",
        Request::Confirm(_) => "confirm",
        Request::Login(_) => "login",
        Request::Use(_) => "use",
        Request::Ticket(_) => "ticket",
        Request::Renew(_) => "renew",
        Request::End(_) => "end",
        Request::Revoke(_) => "revoke",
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
        fn mint(
            &self,
            _: &RepoName,
            _: crate::github::Permissions,
            now: u64,
        ) -> Result<crate::github::Minted, String> {
            // A token of its own for each second, as GitHub's are each their own.
            Ok(crate::github::Minted {
                token: crate::secret::Secret::from_string(format!("ghs_unit_{now}")),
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
                role: Some("builder".into()),
                sites: None,
            })
        }
    }

    /// A warden that allows everything, with uid 7 its launcher and uid 8 its proxy, and the
    /// tokens it revokes.
    fn granting(name: &str) -> (Warden, Arc<Mutex<Vec<Vec<u8>>>>) {
        let (dir, warden) = warden(name);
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
        )
        .with_proxies([8].into());
        (warden.with_credentials(service, 1).unwrap(), revoked)
    }

    fn peer(uid: u32) -> Option<Peer> {
        Some(Peer {
            uid,
            gid: uid,
            pid: 1,
        })
    }

    const CREDENTIALS: &[u8] = br#"{"op":"credentials","run":"r","step":"s","repo":"o/r","role":"builder","time_limit_secs":600}"#;

    #[test]
    fn a_ticket_that_isnt_recorded_is_withdrawn() {
        let (warden, revoked) = granting("unrecorded-ticket");
        lock(&warden.audit).fail_next_after_writing();
        let reply = warden.handle(CREDENTIALS, peer(7), 1);
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(reply.credentials.is_none());
        assert!(revoked.lock().unwrap().is_empty());
        assert_eq!(warden.credentials.as_ref().unwrap().live_tickets(), 0);
    }

    #[test]
    fn a_claim_that_isnt_recorded_is_revoked_and_leaves_the_ticket_as_it_was() {
        let (warden, revoked) = granting("unrecorded-claim");
        let granted = warden.handle(CREDENTIALS, peer(7), 1).credentials.unwrap();
        let claim = format!(
            r#"{{"op":"ticket","ticket":"{}"}}"#,
            granted.proxy_ticket.expose_str().unwrap()
        );
        lock(&warden.audit).fail_next_after_writing();
        let reply = warden.handle(claim.as_bytes(), peer(8), 2);
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(reply.session.is_none());
        assert_eq!(*revoked.lock().unwrap(), [b"ghs_unit_2".to_vec()]);
        let service = warden.credentials.as_ref().unwrap();
        assert_eq!(service.live_sessions(), 0);
        assert!(
            service
                .ticket_for(granted.proxy_ticket.expose_str().unwrap(), 2)
                .is_some()
        );
    }

    #[test]
    fn a_claim_opens_a_session_until_the_box_s_time_limit() {
        let (warden, _) = granting("claim");
        let granted = warden.handle(CREDENTIALS, peer(7), 1).credentials.unwrap();
        let claim = format!(
            r#"{{"op":"ticket","ticket":"{}"}}"#,
            granted.proxy_ticket.expose_str().unwrap()
        );
        let reply = warden.handle(claim.as_bytes(), peer(8), 3);
        assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
        let session = reply.session.unwrap();
        assert_eq!(session.token.expose(), b"ghs_unit_3");
        assert!(session.key.is_some());
        // The launcher's 600 s from the grant, before the token's hour.
        assert_eq!(session.deadline, 601);
        assert_eq!(session.expires_at, 601);
        let service = warden.credentials.as_ref().unwrap();
        assert_eq!(service.live_tickets(), 0);
        assert_eq!(service.live_sessions(), 1);
    }

    #[test]
    fn a_renewal_that_isnt_recorded_is_revoked_and_counts_for_nothing() {
        let (warden, revoked) = granting("unrecorded-renewal");
        let granted = warden.handle(CREDENTIALS, peer(7), 1).credentials.unwrap();
        let claim = format!(
            r#"{{"op":"ticket","ticket":"{}"}}"#,
            granted.proxy_ticket.expose_str().unwrap()
        );
        let session = warden.handle(claim.as_bytes(), peer(8), 2).session.unwrap();
        let key = session.key.unwrap();
        let key = key.expose_str().unwrap();
        lock(&warden.audit).fail_next_after_writing();
        let renew = format!(r#"{{"op":"renew","session":"{key}"}}"#);
        let reply = warden.handle(renew.as_bytes(), peer(8), 3);
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(reply.session.is_none());
        assert_eq!(*revoked.lock().unwrap(), [b"ghs_unit_3".to_vec()]);
        // The session stays, to be renewed again or ended.
        let service = warden.credentials.as_ref().unwrap();
        assert!(service.session(key, 3).is_some());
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

    struct Nowhere;

    impl Pulls for Nowhere {
        fn pull(&self, _: &PrRef) -> Result<PullRequest, String> {
            Err("unreachable".into())
        }
        fn checks(&self, _: &str, _: &str) -> Result<Vec<crate::pulls::CheckResult>, String> {
            Err("unreachable".into())
        }
        fn required_checks(&self, _: &str, _: &str) -> Result<crate::pulls::Required, String> {
            Err("unreachable".into())
        }
        fn post_gate(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
            Err("unreachable".into())
        }
        fn app_id(&self) -> Result<u64, String> {
            Err("unreachable".into())
        }
    }

    impl Runs for Nowhere {
        fn step(&self, _: &str, _: &str) -> Result<Option<crate::runs::StepRead>, String> {
            Err("unreachable".into())
        }
        fn step_names(&self, _: &str) -> Result<Option<Vec<String>>, String> {
            Err("unreachable".into())
        }
    }

    fn gated(dir: &std::path::Path) -> Warden {
        Warden::new(
            Policies::load(&dir.join("policies")).unwrap(),
            AuditLog::open(&dir.join("audit.log")).unwrap(),
        )
        .with_outside(Outside {
            config: serde_json::from_value(serde_json::json!({
                "confirmed_sessions": ["phone"],
                "reviewers": 1,
                "repos": {"o/r": {}},
            }))
            .unwrap(),
            github: Box::new(Nowhere),
            studio: Box::new(Nowhere),
            phones: Box::new(|| Err("unreachable".into())),
        })
    }

    #[test]
    fn a_hold_whose_record_may_be_in_the_log_is_in_force() {
        let (dir, warden) = warden("hold-may-remain");
        drop(warden);
        let warden = gated(&dir);
        let own = Some(Peer {
            uid: warden.own_uid,
            gid: 0,
            pid: 1,
        });
        lock(&warden.audit).fail_next_after_writing();
        let reply = warden.handle(br#"{"op":"hold","pr":"o/r#7","reason":"r"}"#, own, 1);
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(
            reply
                .reasons
                .iter()
                .any(|r| r.contains("hold 1 is in force")),
            "{:?}",
            reply.reasons
        );
        assert_eq!(warden.read_holds().on("o/r#7").len(), 1);
        // With the log broken, a release isn't written, so the hold stays.
        let reply = warden.handle(br#"{"op":"release","pr":"o/r#7","hold":1}"#, own, 2);
        assert_eq!(reply.decision, Verdict::Deny);
        assert_eq!(warden.read_holds().on("o/r#7").len(), 1);
        drop(warden);
        // The record was written whole, so the next start finds the hold.
        assert_eq!(gated(&dir).read_holds().on("o/r#7").len(), 1);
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
