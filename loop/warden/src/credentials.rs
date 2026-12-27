//! What the warden hands a session as it starts, and what it lets the session spend.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write;
use std::sync::{Mutex, MutexGuard};

use serde::Serialize;

use crate::audit::{DailySpent, Reservation};
use crate::digest::sha256_hex;
use crate::github::{GitHub, MAX_LIFETIME, Permissions, RepoName, permissions_for};
use crate::secret::Secret;
use crate::studio::{LookupError, StepView, Studio};

/// Most proxy tickets live at once.
pub const MAX_TICKETS: usize = 10_000;
/// How long a proxy ticket waits to be claimed, in seconds.
pub const TICKET_LIFE: u64 = 3600;
/// The longest a box's session lasts from its grant, in seconds, whatever time limit the
/// launcher names: the box's default limit.
pub const MAX_SESSION: u64 = 4 * 3600;
/// Most box sessions live at once.
pub const MAX_SESSIONS: usize = 10_000;

/// Why a minted token isn't counted as a box session's.
#[derive(Debug, PartialEq, Eq)]
pub enum NotAdded {
    /// A live session holds it already, so it's that session's, and isn't revoked.
    Held,
    /// No session took it, so it's revoked.
    Refused(String),
}

/// What a session gets as it starts: a ticket the egress proxy takes for it. The proxy, not the
/// box, gets the session's GitHub token, when it claims the ticket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Granted {
    pub repo: String,
    pub proxy_ticket: Secret,
    pub proxy_ticket_expires_at: String,
    /// When the session's access ends at the latest, whatever it renews.
    pub deadline: String,
}

/// Where a project's spending stands today, in millionths of a US dollar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SpendState {
    pub project: String,
    pub spent_today: u64,
    pub daily_floor: u64,
}

/// The step a proxy ticket, and the box session it opens, are for: the warden's own copy, so a
/// renewal is for the same run, step, repo and role as the grant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionOf {
    pub run: String,
    pub step: String,
    pub repo: String,
    pub role: String,
    /// Unix seconds: the grant's time and the box's time limit. No access passes it.
    pub deadline: u64,
}

/// A box's session as the egress proxy gets it, with a GitHub token, as it claims the ticket and
/// at each renewal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProxySession {
    pub run: String,
    pub step: String,
    pub repo: String,
    /// Unix seconds: when the token expires, or the deadline if that's sooner. The session's
    /// access ends then unless it's renewed.
    pub expires_at: u64,
    /// Unix seconds: when the session's access ends, whatever it renews.
    pub deadline: u64,
    /// The key the proxy renews, revokes and ends the session by: in the claim's reply alone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<Secret>,
    /// The session's GitHub token, which the proxy adds on GitHub's routes.
    pub token: Secret,
    /// Whether the proxy may ask for the sites its box may reach: in a dispatcher's claim alone.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub sites: bool,
}

/// Who may ask, and the services and limits credentials come from.
pub struct Credentials {
    github: Box<dyn GitHub>,
    studio: Box<dyn Studio>,
    /// The uids that may ask for credentials or spend: the box launcher's.
    callers: BTreeSet<u32>,
    /// The uids that may claim a proxy ticket: the egress proxy's.
    proxies: BTreeSet<u32>,
    /// The most each V3 Studio project may spend in a UTC day, in millionths of a US dollar.
    floors: BTreeMap<String, u64>,
    /// The V3 Studio projects whose builders' tokens may change CI files.
    builders_changing_ci: BTreeSet<String>,
    tickets: Mutex<Tickets>,
    sessions: Mutex<Sessions>,
    ledger: Mutex<Ledger>,
}

impl Credentials {
    pub fn new(
        github: Box<dyn GitHub>,
        studio: Box<dyn Studio>,
        callers: BTreeSet<u32>,
        floors: BTreeMap<String, u64>,
    ) -> Self {
        Credentials {
            github,
            studio,
            callers,
            proxies: BTreeSet::new(),
            floors,
            builders_changing_ci: BTreeSet::new(),
            tickets: Mutex::new(Tickets::default()),
            sessions: Mutex::new(Sessions::default()),
            ledger: Mutex::new(Ledger::default()),
        }
    }

    pub fn github(&self) -> &dyn GitHub {
        self.github.as_ref()
    }

    /// The egress proxy's uids, which may claim proxy tickets.
    pub fn with_proxies(mut self, proxies: BTreeSet<u32>) -> Self {
        self.proxies = proxies;
        self
    }

    /// The V3 Studio projects whose builders' tokens also get `workflows: write`.
    pub fn with_builders_changing_ci(mut self, projects: BTreeSet<String>) -> Self {
        self.builders_changing_ci = projects;
        self
    }

    /// The most each V3 Studio project may spend in a UTC day, in millionths of a US dollar.
    pub fn floors(&self) -> &BTreeMap<String, u64> {
        &self.floors
    }

    /// The V3 Studio projects whose builders' tokens also get `workflows: write`.
    pub fn builders_changing_ci(&self) -> &BTreeSet<String> {
        &self.builders_changing_ci
    }

    pub fn is_proxy(&self, uid: Option<u32>) -> bool {
        uid.is_some_and(|uid| self.proxies.contains(&uid))
    }

    /// Takes the live ticket `ticket`: the step it was issued for, or None. A ticket taken is
    /// gone, so two claims of one can't both find it.
    pub fn take_ticket(&self, ticket: &str, now: u64) -> Option<(SessionOf, u64)> {
        let mut tickets = lock(&self.tickets);
        let key = sha256_hex(ticket.as_bytes());
        let found = tickets.resolve(&key, now)?;
        tickets.live.remove(&key);
        Some(found)
    }

    /// Puts back a ticket whose claim couldn't be recorded, as it was.
    pub fn restore_ticket(&self, ticket: &str, of: SessionOf, expires_at: u64) {
        lock(&self.tickets)
            .live
            .insert(sha256_hex(ticket.as_bytes()), (of, expires_at));
    }

    pub fn may_ask(&self, uid: Option<u32>) -> bool {
        uid.is_some_and(|uid| self.callers.contains(&uid))
    }

    /// The step if a session may act for it now, or why not.
    pub fn live_step(&self, run: &str, step: &str) -> Result<StepView, String> {
        let view = self.studio.step(run, step).map_err(|e| match e {
            LookupError::NotFound => format!("V3 Studio has no step {step:?} in run {run:?}"),
            other => other.to_string(),
        })?;
        match view.not_live() {
            Some(why) => Err(format!("run {run:?}, step {step:?}: {why}")),
            None => Ok(view),
        }
    }

    /// The repo `asked` names, if it's the step's project's repo. The project's id isn't quoted:
    /// it's V3 Studio's text, which could be anything, a secret included.
    pub fn project_repo(view: &StepView, asked: &RepoName) -> Result<(), String> {
        if view.project.is_none() {
            return Err("the step has no thread in a project on V3 Studio".into());
        }
        let theirs = view
            .repo
            .as_deref()
            .ok_or("the run's project has no GitHub repo in V3 Studio")?;
        match RepoName::parse(theirs) {
            Ok(theirs) if theirs.same(asked) => Ok(()),
            _ => Err(format!(
                "{} isn't the repo of the run's project",
                asked.full()
            )),
        }
    }

    /// The permissions of the step's token: those of the role V3 Studio names for the step, if
    /// the warden mints for it and it's the role `asked`, a builder's with `workflows` in a
    /// project the config names for it. A step with no role gets none, and a session can't claim
    /// another role than its step's. A role the warden doesn't know isn't quoted: it's V3
    /// Studio's text.
    pub fn step_role(&self, view: &StepView, asked: &str) -> Result<Permissions, String> {
        let theirs = view
            .role
            .as_deref()
            .ok_or("V3 Studio names no role for the step, so it gets no token")?;
        let changes_ci = view
            .project
            .as_ref()
            .is_some_and(|project| self.builders_changing_ci.contains(project));
        let permissions = permissions_for(theirs, changes_ci)
            .ok_or("the step's role in V3 Studio isn't one the warden mints tokens for")?;
        if theirs != asked {
            return Err(format!(
                "the step's role in V3 Studio is {theirs}, not the {} asked for",
                if permissions_for(asked, false).is_some() {
                    asked
                } else {
                    "role"
                }
            ));
        }
        Ok(permissions)
    }

    /// Issues a proxy ticket for `of`, lasting `TICKET_LIFE`: the ticket and its expiry.
    pub fn issue_ticket(&self, of: SessionOf, now: u64) -> Result<(Secret, u64), String> {
        lock(&self.tickets).issue(of, now)
    }

    /// Takes back a ticket whose grant couldn't be recorded.
    pub fn withdraw_ticket(&self, ticket: &Secret) {
        lock(&self.tickets)
            .live
            .remove(&sha256_hex(ticket.expose()));
    }

    /// The step a live proxy ticket was issued for, as the egress proxy will claim it.
    pub fn ticket_for(&self, ticket: &str, now: u64) -> Option<SessionOf> {
        lock(&self.tickets)
            .resolve(&sha256_hex(ticket.as_bytes()), now)
            .map(|(of, _)| of)
    }

    #[cfg(test)]
    pub(crate) fn live_tickets(&self) -> usize {
        lock(&self.tickets).live.len()
    }

    /// Opens a box's session for `of`, whose first token is `token`: the session's key.
    pub fn open_session(
        &self,
        of: SessionOf,
        token: &Secret,
        now: u64,
    ) -> Result<Secret, NotAdded> {
        lock(&self.sessions).open(of, token, now)
    }

    /// The session `key` names, if it's before its deadline: one that may renew.
    pub fn session(&self, key: &str, now: u64) -> Option<SessionOf> {
        let mut sessions = lock(&self.sessions);
        sessions.prune(now);
        sessions
            .live
            .get(&sha256_hex(key.as_bytes()))
            .map(|live| live.of.clone())
            .filter(|of| of.deadline > now)
    }

    /// The session `key` names, past its deadline too, until its tokens are surely dead: one
    /// whose tokens may still be revoked.
    pub fn session_any(&self, key: &str) -> Option<SessionOf> {
        lock(&self.sessions)
            .live
            .get(&sha256_hex(key.as_bytes()))
            .map(|live| live.of.clone())
    }

    /// Counts `token` as the session `key`'s, once minted for it, unless a live session holds it
    /// already or the session has ended since.
    pub fn add_token(&self, key: &str, token: &Secret) -> Result<(), NotAdded> {
        let mut sessions = lock(&self.sessions);
        let digest = sha256_hex(token.expose());
        if sessions.holds(&digest) {
            return Err(NotAdded::Held);
        }
        match sessions.live.get_mut(&sha256_hex(key.as_bytes())) {
            Some(live) => {
                live.tokens.insert(digest, token.clone());
                Ok(())
            }
            None => Err(NotAdded::Refused(
                "the session ended while GitHub answered".to_owned(),
            )),
        }
    }

    /// Whether `token` is one minted for the session `key` and not revoked yet; if it is, it's
    /// the session's no longer, so it's revoked once, and held till `revoke` says how that went.
    pub fn take_token(&self, key: &str, token: &str) -> bool {
        let mut sessions = lock(&self.sessions);
        let of = sha256_hex(key.as_bytes());
        let digest = sha256_hex(token.as_bytes());
        let taken = sessions
            .live
            .get_mut(&of)
            .is_some_and(|live| live.tokens.remove(&digest).is_some());
        if taken {
            sessions.revoking.insert(digest, Revoking::From(of));
        }
        taken
    }

    /// Revokes `token`; `taken` if this caller took it from a session to revoke it. A token taken
    /// is held till GitHub answers, so no other session can take it meanwhile; if GitHub refused,
    /// it goes back to its session, to be revoked at its end, or, that session ended, is held till
    /// it's surely dead. Once GitHub has revoked it, it's held no more; a refusal to a caller that
    /// didn't take it leaves any hold as it was.
    pub fn revoke(&self, token: &Secret, taken: bool, now: u64) -> Result<(), String> {
        let revoked = self.github.revoke(token);
        let digest = sha256_hex(token.expose());
        let mut sessions = lock(&self.sessions);
        if revoked.is_ok() {
            sessions.revoking.remove(&digest);
            return revoked;
        }
        if !taken {
            return revoked;
        }
        let Some(Revoking::From(of)) = sessions.revoking.get(&digest) else {
            return revoked;
        };
        let of = of.clone();
        match sessions.live.get_mut(&of) {
            Some(live) => {
                live.tokens.insert(digest.clone(), token.clone());
                sessions.revoking.remove(&digest);
            }
            None => {
                let until = now.saturating_add(MAX_LIFETIME);
                sessions.revoking.insert(digest, Revoking::Until(until));
            }
        }
        revoked
    }

    /// Takes `token` from the session that holds it, and ends that session too if `close`: the
    /// step it was for, and, if it ended, the session's other live tokens, to be revoked. None if
    /// no session holds it.
    pub fn forget_token(&self, token: &Secret, close: bool) -> Option<(SessionOf, Vec<Secret>)> {
        let digest = sha256_hex(token.expose());
        let mut sessions = lock(&self.sessions);
        let key = sessions
            .live
            .iter()
            .find(|(_, live)| live.tokens.contains_key(&digest))
            .map(|(key, _)| key.clone())?;
        let live = sessions.live.get_mut(&key)?;
        live.tokens.remove(&digest);
        sessions
            .revoking
            .insert(digest, Revoking::From(key.clone()));
        if !close {
            let of = sessions.live.get(&key)?.of.clone();
            return Some((of, Vec::new()));
        }
        sessions.close(&key)
    }

    /// Ends the session `key` at its proxy's word, in one hold of the sessions, so a second end
    /// finds it gone whole: whether `token` was one of its live tokens, and, if it was live, the
    /// step it was for and its other live tokens, to be revoked.
    pub fn end_session(&self, key: &str, token: &str) -> (bool, Option<(SessionOf, Vec<Secret>)>) {
        let mut sessions = lock(&self.sessions);
        let of = sha256_hex(key.as_bytes());
        let digest = sha256_hex(token.as_bytes());
        let ours = sessions
            .live
            .get(&of)
            .is_some_and(|live| live.tokens.contains_key(&digest));
        let Some((session, mut rest)) = sessions.close(&of) else {
            return (false, None);
        };
        if ours {
            rest.retain(|live| live.expose() != token.as_bytes());
        }
        (ours, Some((session, rest)))
    }

    /// Ends the session `key`: the step it was for and its live tokens, to be revoked, or None if
    /// it wasn't live.
    pub fn close_session(&self, key: &str) -> Option<(SessionOf, Vec<Secret>)> {
        lock(&self.sessions).close(&sha256_hex(key.as_bytes()))
    }

    #[cfg(test)]
    pub(crate) fn live_sessions(&self) -> usize {
        lock(&self.sessions).live.len()
    }

    pub fn daily_floor(&self, project: &str) -> Option<u64> {
        self.floors.get(project).copied()
    }

    /// The spending ledger, held while a spend is decided and recorded.
    pub fn ledger(&self) -> MutexGuard<'_, Ledger> {
        lock(&self.ledger)
    }
}

/// Live proxy tickets, by the SHA-256 of each, so the tickets themselves aren't kept: the step
/// each is for, and when it expires.
#[derive(Default)]
struct Tickets {
    live: HashMap<String, (SessionOf, u64)>,
}

impl Tickets {
    fn issue(&mut self, of: SessionOf, now: u64) -> Result<(Secret, u64), String> {
        self.live.retain(|_, (_, expires_at)| *expires_at > now);
        if self.live.len() >= MAX_TICKETS {
            return Err(format!("{MAX_TICKETS} proxy tickets are live already"));
        }
        let mut text = String::with_capacity(4 + 64);
        text.push_str("wpt_");
        push_random_hex::<32>(&mut text)?;
        let ticket = Secret::from_string(text);
        let expires_at = now.saturating_add(TICKET_LIFE).min(of.deadline);
        self.live
            .insert(sha256_hex(ticket.expose()), (of, expires_at));
        Ok((ticket, expires_at))
    }

    /// The ticket whose SHA-256 is `key`, if it's live at `now`.
    fn resolve(&self, key: &str, now: u64) -> Option<(SessionOf, u64)> {
        self.live
            .get(key)
            .filter(|(_, expires_at)| *expires_at > now)
            .cloned()
    }
}

/// Box sessions, by the SHA-256 of each one's key, so the keys aren't kept: the step each is for,
/// and each token minted for it and not revoked, by its SHA-256, so that ending the session
/// revokes them all. The tokens are held in memory alone, wiped as they're dropped.
#[derive(Default)]
struct Sessions {
    live: HashMap<String, Live>,
    /// Tokens taken from a session to be revoked, by SHA-256: still held, so no other session
    /// takes one, while GitHub is asked, and, if GitHub refused once their session had ended,
    /// till they're surely dead.
    revoking: HashMap<String, Revoking>,
}

enum Revoking {
    /// Being revoked, taken from the session whose key's SHA-256 this is.
    From(String),
    /// Not revoked, its session ended: held till then, Unix seconds.
    Until(u64),
}

struct Live {
    of: SessionOf,
    tokens: BTreeMap<String, Secret>,
}

impl Sessions {
    fn open(&mut self, of: SessionOf, token: &Secret, now: u64) -> Result<Secret, NotAdded> {
        self.open_keyed(of, token, now, || {
            let mut text = String::with_capacity(4 + 64);
            text.push_str("wps_");
            push_random_hex::<32>(&mut text)?;
            Ok(Secret::from_string(text))
        })
    }

    /// `open`, with the new session's key from `new_key`: the seam that lets a test repeat one.
    fn open_keyed(
        &mut self,
        of: SessionOf,
        token: &Secret,
        now: u64,
        new_key: impl FnOnce() -> Result<Secret, String>,
    ) -> Result<Secret, NotAdded> {
        self.prune(now);
        let digest = sha256_hex(token.expose());
        if self.holds(&digest) {
            return Err(NotAdded::Held);
        }
        if self.live.len() >= MAX_SESSIONS {
            return Err(NotAdded::Refused(format!(
                "{MAX_SESSIONS} box sessions are live already"
            )));
        }
        let key = new_key().map_err(NotAdded::Refused)?;
        let of_key = sha256_hex(key.expose());
        // Inserted over a live session, the new one would drop that one's tokens unrevoked.
        if self.live.contains_key(&of_key) {
            return Err(NotAdded::Refused(
                "the new box session's key is a live session's already".to_owned(),
            ));
        }
        self.live.insert(
            of_key,
            Live {
                of,
                tokens: BTreeMap::from([(digest, token.clone())]),
            },
        );
        Ok(key)
    }

    /// Whether a live session holds the token whose SHA-256 is `digest`, or one did and it isn't
    /// surely revoked.
    fn holds(&self, digest: &str) -> bool {
        self.revoking.contains_key(digest)
            || self
                .live
                .values()
                .any(|live| live.tokens.contains_key(digest))
    }

    /// Ends the session whose key's SHA-256 is `of`: the step it was for and its live tokens,
    /// held till each is revoked.
    fn close(&mut self, of: &str) -> Option<(SessionOf, Vec<Secret>)> {
        let live = self.live.remove(of)?;
        for digest in live.tokens.keys() {
            self.revoking
                .insert(digest.clone(), Revoking::From(of.to_owned()));
        }
        Some((live.of, live.tokens.into_values().collect()))
    }

    /// Forgets the sessions whose every token has surely expired: GitHub's longest token life
    /// past the deadline, as none is minted after it. Till then, a session past its deadline
    /// renews nothing, but the proxy can still end it and have its tokens revoked.
    fn prune(&mut self, now: u64) {
        self.live
            .retain(|_, live| live.of.deadline.saturating_add(MAX_LIFETIME) > now);
        self.revoking.retain(|_, revoking| match revoking {
            Revoking::From(_) => true,
            Revoking::Until(until) => *until > now,
        });
    }
}

/// Most reservations open at once.
pub const MAX_RESERVATIONS: usize = 10_000;
/// How long a reservation stays open, in seconds. The request it was made for ends with its box's
/// session, within `MAX_SESSION`; one left open past this stays charged in full.
pub const RESERVATION_LIFE: u64 = MAX_SESSION + 3600;

impl Reservation {
    /// Whether it's within its life at `now`: past it, it's forgotten and stays charged in full.
    fn alive(&self, now: u64) -> bool {
        self.time.saturating_add(RESERVATION_LIFE) > now
    }
}

/// How many days' totals the ledger keeps, today's included: today's decide, and the seven before
/// are for `settings` to show.
pub const DAYS_KEPT: u64 = 8;

/// The first of the days kept on `day`.
pub fn first_kept(day: u64) -> u64 {
    day.saturating_sub(DAYS_KEPT - 1)
}

/// What each project spent today and on the days before it, open reservations included, rebuilt
/// from the audit log at start.
#[derive(Default)]
pub struct Ledger {
    day: u64,
    spent: DailySpent,
    /// Reservations no usage has settled yet, by the seq of the spend's record.
    reserved: BTreeMap<u64, Reservation>,
}

impl Ledger {
    /// Starts the ledger on `day` from what the log says was spent by then, and the reservations
    /// it left open.
    pub fn restore(&mut self, day: u64, spent: DailySpent, reserved: BTreeMap<u64, Reservation>) {
        self.day = day;
        self.spent = spent;
        self.reserved = reserved;
    }

    /// Whether another reservation may open at `now`, once those past their life are forgotten.
    pub fn room_to_reserve(&mut self, now: u64) -> bool {
        self.reserved.retain(|_, r| r.alive(now));
        self.reserved.len() < MAX_RESERVATIONS
    }

    /// Opens the reservation recorded as `seq`; its amount was added with `add`.
    pub fn reserve(&mut self, seq: u64, reservation: Reservation) {
        self.reserved.insert(seq, reservation);
    }

    /// The open reservation `seq`, if it was made for step `step` of run `run` and is within
    /// its life at `now`.
    pub fn reservation(&self, seq: u64, run: &str, step: &str, now: u64) -> Option<&Reservation> {
        self.reserved
            .get(&seq)
            .filter(|r| r.run == run && r.step == step && r.alive(now))
    }

    /// Closes the reservation `seq`, charging `usd_micros` in its place on the day it was made:
    /// a request reserved before midnight is counted against that day, whenever it ends, so it
    /// never adds to the next day's total on top of what that day reserves. A day the ledger no
    /// longer keeps isn't counted.
    pub fn settle(&mut self, seq: u64, usd_micros: u64) -> Option<Reservation> {
        let reserved = self.reserved.remove(&seq)?;
        if let Some(day) = self.spent.get_mut(&utc_day(reserved.time)) {
            let total = day.entry(reserved.project.clone()).or_insert(0);
            *total = total
                .saturating_sub(reserved.usd_micros)
                .saturating_add(usd_micros);
        }
        Some(reserved)
    }

    /// What `project` spent on the UTC day of `now`.
    pub fn spent(&mut self, project: &str, now: u64) -> u64 {
        self.roll(now);
        self.on(self.day, project)
    }

    /// What `project` spent on each day the ledger keeps at `now` that it spent on, oldest first.
    pub fn recent(&mut self, project: &str, now: u64) -> Vec<(u64, u64)> {
        self.roll(now);
        self.spent
            .keys()
            .map(|day| (*day, self.on(*day, project)))
            .filter(|(_, spent)| *spent > 0)
            .collect()
    }

    fn on(&self, day: u64, project: &str) -> u64 {
        let totals = self.spent.get(&day);
        totals.and_then(|t| t.get(project)).copied().unwrap_or(0)
    }

    pub fn add(&mut self, project: &str, amount: u64, now: u64) {
        self.roll(now);
        let today = self.spent.entry(self.day).or_default();
        let total = today.entry(project.to_owned()).or_insert(0);
        *total = total.saturating_add(amount);
    }

    /// Whether `now` is a day the ledger has already left: a request that began before midnight
    /// and is answered after another day's spends. Its record would carry the old day, so it is
    /// refused rather than counted against either.
    pub fn behind(&self, now: u64) -> bool {
        utc_day(now) < self.day
    }

    /// Moves to `now`'s day, never back.
    fn roll(&mut self, now: u64) {
        let day = utc_day(now);
        if day > self.day {
            self.day = day;
            self.spent.retain(|kept, _| *kept >= first_kept(day));
        }
    }
}

pub fn utc_day(now: u64) -> u64 {
    now / 86400
}

/// Replaces any reason that holds one of `secrets` (as `Secret::appears_in` finds it) with a note
/// that it was withheld. No reason should; this is the last guard before the log.
pub fn scrub(reasons: &mut [String], secrets: &[&Secret]) {
    for reason in reasons.iter_mut() {
        if secrets.iter().any(|s| s.appears_in(reason.as_bytes())) {
            *reason = "a reason was withheld: it held a credential".into();
        }
    }
}

/// Appends `N` random bytes to `text` as hex, and scrubs them.
pub(crate) fn push_random_hex<const N: usize>(text: &mut String) -> Result<(), String> {
    let mut bytes = [0u8; N];
    fill_random(&mut bytes)?;
    for b in bytes {
        let _ = write!(text, "{b:02x}");
    }
    bytes.fill(0);
    Ok(())
}

fn fill_random(buf: &mut [u8]) -> Result<(), String> {
    let mut filled = 0;
    while filled < buf.len() {
        let rest = &mut buf[filled..];
        // The length is read before the pointer is taken, so no read of `buf` follows it.
        let len = rest.len();
        // SAFETY: the pointer and length name the unfilled rest of `buf`.
        let n = unsafe { libc::getrandom(rest.as_mut_ptr().cast(), len, 0) };
        if n < 0 {
            let e = std::io::Error::last_os_error();
            if e.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(format!("no randomness for a proxy ticket: {e}"));
        }
        filled += n as usize;
    }
    Ok(())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A step whose box's time is up at `deadline`.
    fn step(deadline: u64) -> SessionOf {
        SessionOf {
            run: "r".into(),
            step: "s".into(),
            repo: "o/r".into(),
            role: "builder".into(),
            deadline,
        }
    }

    #[test]
    fn tickets_resolve_until_they_expire() {
        let mut tickets = Tickets::default();
        let (ticket, expires_at) = tickets.issue(step(10_000), 10).unwrap();
        assert_eq!(expires_at, 10 + TICKET_LIFE);
        let text = ticket.expose_str().unwrap();
        assert!(
            text.starts_with("wpt_") && text.len() == 68,
            "{}",
            text.len()
        );
        let key = sha256_hex(ticket.expose());
        assert_eq!(
            tickets.resolve(&key, expires_at - 1),
            Some((step(10_000), expires_at))
        );
        assert_eq!(tickets.resolve(&key, expires_at), None);
        assert_eq!(tickets.resolve(&sha256_hex(b"wpt_nope"), 10), None);
        let (other, _) = tickets.issue(step(10_000), 10).unwrap();
        assert_ne!(ticket, other);
        // The map keeps digests, not tickets.
        assert!(!tickets.live.contains_key(text));
        // A ticket never outlasts its session's deadline.
        assert_eq!(tickets.issue(step(100), 10).unwrap().1, 100);
    }

    #[test]
    fn sessions_last_until_their_tokens_are_dead_and_keep_no_key() {
        let mut sessions = Sessions::default();
        let token = Secret::from_string("ghs_first".into());
        let key = sessions.open(step(100), &token, 10).unwrap();
        let text = key.expose_str().unwrap().to_owned();
        assert!(text.starts_with("wps_") && text.len() == 68);
        let live = &sessions.live[&sha256_hex(key.expose())];
        assert_eq!(live.of, step(100));
        assert_eq!(live.tokens[&sha256_hex(b"ghs_first")], token);
        assert!(!sessions.live.contains_key(&text));
        // A token a live session holds opens no other.
        assert_eq!(
            sessions.open(step(100), &token, 10).unwrap_err(),
            NotAdded::Held
        );
        // Past its deadline it renews nothing, but stays to be ended until its tokens are dead.
        sessions.prune(100 + MAX_LIFETIME - 1);
        assert_eq!(sessions.live.len(), 1);
        sessions.prune(100 + MAX_LIFETIME);
        assert!(sessions.live.is_empty());
    }

    #[test]
    fn a_key_a_live_session_has_opens_no_other() {
        let mut sessions = Sessions::default();
        let same = || Ok(Secret::from_string("wps_same".into()));
        let first = Secret::from_string("ghs_first".into());
        let key = sessions.open_keyed(step(100), &first, 10, same).unwrap();
        let second = Secret::from_string("ghs_second".into());
        let Err(NotAdded::Refused(why)) = sessions.open_keyed(step(200), &second, 20, same) else {
            panic!("a repeated key opened a session");
        };
        assert!(!why.contains("wps_same"));
        // The first session and its token are as they were, and the refused token isn't held.
        assert_eq!(sessions.live.len(), 1);
        let live = &sessions.live[&sha256_hex(key.expose())];
        assert_eq!(live.of, step(100));
        assert_eq!(live.tokens.len(), 1);
        assert_eq!(live.tokens[&sha256_hex(b"ghs_first")], first);
        assert!(sessions.revoking.is_empty());
        assert!(!sessions.holds(&sha256_hex(b"ghs_second")));
        // Once pruning has forgotten that session, the key is free again.
        assert!(
            sessions
                .open_keyed(step(5000), &second, 100 + MAX_LIFETIME, same)
                .is_ok()
        );
    }

    #[test]
    fn a_token_taken_to_be_revoked_opens_no_session_till_it_s_surely_dead() {
        let mut sessions = Sessions::default();
        let token = Secret::from_string("ghs_ending".into());
        let key = sessions.open(step(100), &token, 10).unwrap();
        let (_, tokens) = sessions.close(&sha256_hex(key.expose())).unwrap();
        assert_eq!(tokens, std::slice::from_ref(&token));
        // While GitHub is asked to revoke it, it's held still.
        assert_eq!(
            sessions.open(step(100), &token, 20).unwrap_err(),
            NotAdded::Held
        );
        // GitHub refused, its session gone: held till its life is surely over.
        let digest = sha256_hex(token.expose());
        sessions
            .revoking
            .insert(digest.clone(), Revoking::Until(20 + MAX_LIFETIME));
        assert_eq!(
            sessions
                .open(step(5000), &token, 20 + MAX_LIFETIME - 1)
                .unwrap_err(),
            NotAdded::Held
        );
        assert!(sessions.open(step(5000), &token, 20 + MAX_LIFETIME).is_ok());
        assert!(!sessions.revoking.contains_key(&digest));
    }

    #[test]
    fn sessions_are_bounded_and_pruned() {
        let mut sessions = Sessions::default();
        let token = |n: usize| Secret::from_string(format!("ghs_t{n}"));
        for n in 0..MAX_SESSIONS {
            sessions.open(step(50), &token(n), 10).unwrap();
        }
        assert!(matches!(
            sessions.open(step(50), &token(MAX_SESSIONS), 10),
            Err(NotAdded::Refused(_))
        ));
        assert!(
            sessions
                .open(step(500), &token(0), 50 + MAX_LIFETIME)
                .is_ok()
        );
        assert_eq!(sessions.live.len(), 1);
    }

    #[test]
    fn tickets_are_bounded_and_pruned() {
        let mut tickets = Tickets::default();
        for _ in 0..MAX_TICKETS {
            tickets.issue(step(50), 10).unwrap();
        }
        assert!(tickets.issue(step(50), 10).is_err());
        // Once those expire they make room.
        assert!(tickets.issue(step(5000), 60).is_ok());
        assert_eq!(tickets.live.len(), 1);
    }

    #[test]
    fn the_ledger_starts_each_day_at_zero() {
        let mut ledger = Ledger::default();
        let restored = HashMap::from([("p".to_owned(), 5)]);
        ledger.restore(1, BTreeMap::from([(1, restored)]), BTreeMap::new());
        assert_eq!(ledger.spent("p", 86400 + 10), 5);
        ledger.add("p", 7, 86400 + 20);
        assert_eq!(ledger.spent("p", 86400 + 30), 12);
        assert_eq!(ledger.spent("q", 86400 + 30), 0);
        assert_eq!(ledger.spent("p", 2 * 86400), 0);
        // A request that began yesterday doesn't take the ledger back and wipe today.
        ledger.add("p", 600, 2 * 86400 + 1);
        assert!(ledger.behind(2 * 86400 - 1));
        assert!(!ledger.behind(2 * 86400 + 2));
        assert_eq!(ledger.spent("p", 2 * 86400 - 5), 600);
        assert_eq!(ledger.spent("p", 2 * 86400 + 5), 600);
    }

    #[test]
    fn the_ledger_keeps_the_days_before_today_to_show() {
        const DAY: u64 = 86400;
        let mut ledger = Ledger::default();
        ledger.add("p", 5, 10 * DAY);
        ledger.reserve(
            1,
            Reservation {
                project: "p".into(),
                run: "r".into(),
                step: "s".into(),
                usd_micros: 5,
                time: 10 * DAY,
            },
        );
        ledger.add("q", 1, 10 * DAY);
        ledger.add("p", 7, 12 * DAY);
        assert_eq!(ledger.recent("p", 12 * DAY), [(10, 5), (12, 7)]);
        // Settled two days later, its own day takes the charge, and today's total stays.
        ledger.settle(1, 3);
        assert_eq!(ledger.recent("p", 12 * DAY), [(10, 3), (12, 7)]);
        assert_eq!(ledger.spent("p", 12 * DAY), 7);
        // The eighth day still shows the first, and the ninth lets go of it.
        assert_eq!(ledger.recent("p", 17 * DAY), [(10, 3), (12, 7)]);
        assert_eq!(ledger.recent("p", 18 * DAY), [(12, 7)]);
        assert_eq!(ledger.spent("p", 18 * DAY), 0);
    }

    #[test]
    fn a_reservation_counts_until_settled_once_and_only_for_its_step() {
        let mut ledger = Ledger::default();
        let reservation = |time: u64| Reservation {
            project: "p".into(),
            run: "r".into(),
            step: "s".into(),
            usd_micros: 100,
            time,
        };
        const DAY: u64 = 86400;
        ledger.add("p", 100, DAY + 1);
        ledger.reserve(7, reservation(DAY + 1));
        ledger.add("p", 5, DAY + 2);
        assert_eq!(ledger.spent("p", DAY + 3), 105);
        assert!(ledger.reservation(7, "r", "other", DAY + 3).is_none());
        assert!(ledger.reservation(7, "other", "s", DAY + 3).is_none());
        assert!(ledger.reservation(8, "r", "s", DAY + 3).is_none());
        assert!(ledger.reservation(7, "r", "s", DAY + 3).is_some());
        assert_eq!(ledger.settle(7, 30).unwrap().usd_micros, 100);
        assert_eq!(ledger.spent("p", DAY + 4), 35);
        assert!(ledger.settle(7, 30).is_none());
        assert_eq!(ledger.spent("p", DAY + 4), 35);
        // Yesterday's reservation, settled today, is yesterday's: today's total doesn't move.
        ledger.reserve(9, reservation(DAY - 1));
        assert_eq!(ledger.settle(9, 1000).unwrap().usd_micros, 100);
        assert_eq!(ledger.spent("p", DAY + 5), 35);
        // Nor does one made before midnight and settled after it, past the floor or not.
        ledger.add("p", 100, 2 * DAY - 1);
        ledger.reserve(11, reservation(2 * DAY - 1));
        assert_eq!(ledger.spent("p", 2 * DAY - 1), 135);
        ledger.add("p", 100, 2 * DAY + 1);
        assert_eq!(ledger.settle(11, 1000).unwrap().usd_micros, 100);
        assert_eq!(ledger.spent("p", 2 * DAY + 2), 100);
        // A reservation past its life can't be settled, before any other reservation forgets
        // it, and room comes back.
        ledger.reserve(10, reservation(DAY + 6));
        let end = DAY + 6 + RESERVATION_LIFE;
        assert!(ledger.reservation(10, "r", "s", end - 1).is_some());
        assert!(ledger.reservation(10, "r", "s", end).is_none());
        assert!(ledger.room_to_reserve(end - 1));
        assert!(ledger.reservation(10, "r", "s", end - 1).is_some());
        assert!(ledger.room_to_reserve(end));
        assert!(ledger.reservation(10, "r", "s", end - 1).is_none());
        for seq in 0..MAX_RESERVATIONS as u64 {
            ledger.reserve(100 + seq, reservation(DAY + 7));
        }
        assert!(!ledger.room_to_reserve(DAY + 8));
    }

    #[test]
    fn scrubs_a_reason_holding_any_part_of_a_secret() {
        let token = Secret::from_string("ghs_0123456789abcdef".into());
        let mut reasons = vec![
            "fine".to_owned(),
            "leaked ghs_0123456789abcdef here".to_owned(),
            "part 6789abcdef".to_owned(),
        ];
        scrub(&mut reasons, &[&token]);
        assert_eq!(reasons[0], "fine");
        assert!(reasons[1].contains("withheld"));
        assert!(reasons[2].contains("withheld"));
    }
}
