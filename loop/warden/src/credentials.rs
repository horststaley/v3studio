//! What the warden hands a session as it starts, and what it lets the session spend.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write;
use std::sync::{Mutex, MutexGuard};

use serde::Serialize;

use crate::audit::Reservation;
use crate::digest::sha256_hex;
use crate::github::{GitHub, Permissions, RepoName, permissions_for};
use crate::secret::Secret;
use crate::studio::{LookupError, StepView, Studio};

/// Most proxy tickets live at once. Each lasts as long as its token, an hour at most.
pub const MAX_TICKETS: usize = 10_000;

/// What a session gets: a token for one repo, and a ticket the egress proxy takes for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Granted {
    pub repo: String,
    pub token: Secret,
    pub expires_at: String,
    pub permissions: BTreeMap<String, String>,
    pub proxy_ticket: Secret,
    pub proxy_ticket_expires_at: String,
}

/// Where a project's spending stands today, in millionths of a US dollar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SpendState {
    pub project: String,
    pub spent_today: u64,
    pub daily_floor: u64,
}

/// The session a proxy ticket was issued for, and what the egress proxy learns of one it claims.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProxySession {
    pub run: String,
    pub step: String,
    pub repo: String,
    /// Unix seconds.
    pub expires_at: u64,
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
    tickets: Mutex<Tickets>,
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
            tickets: Mutex::new(Tickets::default()),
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

    pub fn is_proxy(&self, uid: Option<u32>) -> bool {
        uid.is_some_and(|uid| self.proxies.contains(&uid))
    }

    /// The session of the live ticket `ticket`, claimed if `record` says so: a claimed ticket
    /// is gone, so a second claim finds nothing. The ticket store is held throughout, so two
    /// claims of one ticket can't both be granted.
    pub fn claim_ticket(
        &self,
        ticket: &str,
        now: u64,
        record: impl FnOnce(Option<&ProxySession>) -> bool,
    ) -> Option<ProxySession> {
        let mut tickets = lock(&self.tickets);
        let found = tickets.resolve(ticket.as_bytes(), now);
        if record(found.as_ref()) && found.is_some() {
            tickets.live.remove(&sha256_hex(ticket.as_bytes()));
            found
        } else {
            None
        }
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
    /// the warden mints for it and it's the role `asked`. A step with no role gets none, and a
    /// session can't claim another role than its step's. A role the warden doesn't know isn't
    /// quoted: it's V3 Studio's text.
    pub fn step_role(view: &StepView, asked: &str) -> Result<Permissions, String> {
        let theirs = view
            .role
            .as_deref()
            .ok_or("V3 Studio names no role for the step, so it gets no token")?;
        let permissions = permissions_for(theirs)
            .ok_or("the step's role in V3 Studio isn't one the warden mints tokens for")?;
        if theirs != asked {
            return Err(format!(
                "the step's role in V3 Studio is {theirs}, not the {} asked for",
                if permissions_for(asked).is_some() {
                    asked
                } else {
                    "role"
                }
            ));
        }
        Ok(permissions)
    }

    /// Issues a proxy ticket for `session`.
    pub fn issue_ticket(&self, session: ProxySession, now: u64) -> Result<Secret, String> {
        lock(&self.tickets).issue(session, now)
    }

    /// Takes back a ticket whose grant couldn't be recorded.
    pub fn withdraw_ticket(&self, ticket: &Secret) {
        lock(&self.tickets)
            .live
            .remove(&sha256_hex(ticket.expose()));
    }

    /// The session a live proxy ticket was issued for, as the egress proxy will ask.
    pub fn proxy_session(&self, ticket: &str, now: u64) -> Option<ProxySession> {
        lock(&self.tickets).resolve(ticket.as_bytes(), now)
    }

    #[cfg(test)]
    pub(crate) fn live_tickets(&self) -> usize {
        lock(&self.tickets).live.len()
    }

    pub fn daily_floor(&self, project: &str) -> Option<u64> {
        self.floors.get(project).copied()
    }

    /// The spending ledger, held while a spend is decided and recorded.
    pub fn ledger(&self) -> MutexGuard<'_, Ledger> {
        lock(&self.ledger)
    }
}

/// Live proxy tickets, by the SHA-256 of each, so the tickets themselves aren't kept.
#[derive(Default)]
struct Tickets {
    live: HashMap<String, ProxySession>,
}

impl Tickets {
    fn issue(&mut self, session: ProxySession, now: u64) -> Result<Secret, String> {
        self.live.retain(|_, s| s.expires_at > now);
        if self.live.len() >= MAX_TICKETS {
            return Err(format!("{MAX_TICKETS} proxy tickets are live already"));
        }
        let mut text = String::with_capacity(4 + 64);
        text.push_str("wpt_");
        push_random_hex::<32>(&mut text)?;
        let ticket = Secret::from_string(text);
        self.live.insert(sha256_hex(ticket.expose()), session);
        Ok(ticket)
    }

    fn resolve(&self, ticket: &[u8], now: u64) -> Option<ProxySession> {
        self.live
            .get(&sha256_hex(ticket))
            .filter(|s| s.expires_at > now)
            .cloned()
    }
}

/// Most reservations open at once.
pub const MAX_RESERVATIONS: usize = 10_000;
/// How long a reservation stays open, in seconds. The request it was made for ends with its
/// proxy ticket, within the hour; one left open past this stays charged in full.
pub const RESERVATION_LIFE: u64 = 2 * 3600;

impl Reservation {
    /// Whether it's within its life at `now`: past it, it's forgotten and stays charged in full.
    fn alive(&self, now: u64) -> bool {
        self.time.saturating_add(RESERVATION_LIFE) > now
    }
}

/// What each project spent today, open reservations included, rebuilt from the audit log at
/// start.
#[derive(Default)]
pub struct Ledger {
    day: u64,
    spent: HashMap<String, u64>,
    /// Reservations no usage has settled yet, by the seq of the spend's record.
    reserved: BTreeMap<u64, Reservation>,
}

impl Ledger {
    /// Starts the ledger from what the log says was spent on `day`, and the reservations it
    /// left open.
    pub fn restore(
        &mut self,
        day: u64,
        spent: HashMap<String, u64>,
        reserved: BTreeMap<u64, Reservation>,
    ) {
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
    /// never adds to the next day's total on top of what that day reserves. A day the ledger has
    /// left is no longer counted.
    pub fn settle(&mut self, seq: u64, usd_micros: u64) -> Option<Reservation> {
        let reserved = self.reserved.remove(&seq)?;
        if utc_day(reserved.time) == self.day {
            let total = self.spent.entry(reserved.project.clone()).or_insert(0);
            *total = total
                .saturating_sub(reserved.usd_micros)
                .saturating_add(usd_micros);
        }
        Some(reserved)
    }

    /// What `project` spent on the UTC day of `now`.
    pub fn spent(&mut self, project: &str, now: u64) -> u64 {
        self.roll(now);
        self.spent.get(project).copied().unwrap_or(0)
    }

    pub fn add(&mut self, project: &str, amount: u64, now: u64) {
        self.roll(now);
        let total = self.spent.entry(project.to_owned()).or_insert(0);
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
            self.spent.clear();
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
        // SAFETY: the pointer and length name the unfilled rest of `buf`.
        let n =
            unsafe { libc::getrandom(buf[filled..].as_mut_ptr().cast(), buf.len() - filled, 0) };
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

    fn session(expires_at: u64) -> ProxySession {
        ProxySession {
            run: "r".into(),
            step: "s".into(),
            repo: "o/r".into(),
            expires_at,
        }
    }

    #[test]
    fn tickets_resolve_until_they_expire() {
        let mut tickets = Tickets::default();
        let ticket = tickets.issue(session(100), 10).unwrap();
        let text = ticket.expose_str().unwrap();
        assert!(
            text.starts_with("wpt_") && text.len() == 68,
            "{}",
            text.len()
        );
        assert_eq!(tickets.resolve(ticket.expose(), 99), Some(session(100)));
        assert_eq!(tickets.resolve(ticket.expose(), 100), None);
        assert_eq!(tickets.resolve(b"wpt_nope", 10), None);
        let other = tickets.issue(session(100), 10).unwrap();
        assert_ne!(ticket, other);
        // The map keeps digests, not tickets.
        assert!(!tickets.live.contains_key(text));
    }

    #[test]
    fn tickets_are_bounded_and_pruned() {
        let mut tickets = Tickets::default();
        for _ in 0..MAX_TICKETS {
            tickets.issue(session(50), 10).unwrap();
        }
        assert!(tickets.issue(session(50), 10).is_err());
        // Once those expire they make room.
        assert!(tickets.issue(session(500), 60).is_ok());
        assert_eq!(tickets.live.len(), 1);
    }

    #[test]
    fn the_ledger_starts_each_day_at_zero() {
        let mut ledger = Ledger::default();
        ledger.restore(1, HashMap::from([("p".to_owned(), 5)]), BTreeMap::new());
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
