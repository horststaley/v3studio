//! One request per line, as JSON. Every bound is checked before serde sees the bytes.

use serde::Deserialize;

use crate::confirm::{ConfirmRequest, is_change};
use crate::github::{RepoName, permissions_for};
use crate::login::{LoginRequest, UseRequest};

/// Longest request line, in bytes, without its newline.
pub const MAX_LINE: usize = 64 * 1024;
/// Deepest JSON nesting a request may have. The deepest request shape needs 2.
pub const MAX_DEPTH: usize = 8;
/// Longest reason a refusal carries, so an echo of bad input stays small.
const MAX_ERROR: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum Request {
    Check(Check),
    Forbid(PolicyRequest),
    Permit(Permit),
    Gate(Gate),
    Explain(Explain),
    Credentials(CredentialsRequest),
    Spend(SpendRequest),
    Sites(SitesRequest),
    Hold(HoldRequest),
    Release(ReleaseRequest),
    Holds(HoldsRequest),
    Ticket(TicketRequest),
    Usage(UsageRequest),
    Renew(RenewRequest),
    End(EndRequest),
    Revoke(RevokeRequest),
    Settings(SettingsRequest),
    Confirm(ConfirmRequest),
    Login(LoginRequest),
    Use(UseRequest),
}

/// Longest run id or step name a credentials or spend request may carry.
pub const MAX_NAME: usize = 256;
/// Most one spend request may ask for, in millionths of a US dollar: a million dollars.
pub const MAX_SPEND: u64 = 1_000_000_000_000;

/// The box launcher's request as a session starts: a proxy ticket for the agent step `step` of
/// run `run`, in `repo`, whose role the launcher was told is `role`, for a box that runs at most
/// `time_limit_secs`. It's issued only if V3 Studio names the same role for the step.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CredentialsRequest {
    pub run: String,
    pub step: String,
    pub repo: String,
    pub role: String,
    pub time_limit_secs: u64,
}

/// The egress proxy's request as a box's socket is opened: the session `ticket` was issued for.
/// The warden answers it once for each ticket.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TicketRequest {
    pub ticket: String,
}

impl std::fmt::Debug for TicketRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TicketRequest(redacted)")
    }
}

/// A proxy ticket as the warden makes them: `wpt_` and 64 lowercase hex digits.
pub fn is_ticket(text: &str) -> bool {
    is_key(text, "wpt_")
}

/// A box session's key as the warden makes them: `wps_` and 64 lowercase hex digits.
pub fn is_session_key(text: &str) -> bool {
    is_key(text, "wps_")
}

fn is_key(text: &str, prefix: &str) -> bool {
    text.len() == 68
        && text.starts_with(prefix)
        && text[4..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Longest GitHub token a revoke or end may name, in bytes.
pub const MAX_TOKEN: usize = 8192;

/// A GitHub token as a revoke or end names it: printable ASCII with no space, as the warden
/// takes GitHub's tokens to be, so any token it hands out can be named to revoke it.
fn is_token(text: &str) -> bool {
    !text.is_empty() && text.len() <= MAX_TOKEN && text.bytes().all(|b| b.is_ascii_graphic())
}

/// The egress proxy's renewal of a box's session, by the key the warden gave it with the claim:
/// a new token for the same step, repo and role.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RenewRequest {
    pub session: String,
}

/// The egress proxy's end of a box's session: `token`, the session's last, is revoked, and the
/// session forgotten.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EndRequest {
    pub session: String,
    pub token: String,
}

/// The egress proxy's revocation of `token`, one the session has renewed past.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RevokeRequest {
    pub session: String,
    pub token: String,
}

/// Wipes a string the request held a secret in.
fn wipe_text(text: &mut str) {
    // SAFETY: zeros keep the String valid UTF-8.
    crate::secret::wipe(unsafe { text.as_bytes_mut() });
}

impl Drop for TicketRequest {
    fn drop(&mut self) {
        wipe_text(&mut self.ticket);
    }
}

impl Drop for RenewRequest {
    fn drop(&mut self) {
        wipe_text(&mut self.session);
    }
}

impl Drop for EndRequest {
    fn drop(&mut self) {
        wipe_text(&mut self.session);
        wipe_text(&mut self.token);
    }
}

impl Drop for RevokeRequest {
    fn drop(&mut self) {
        wipe_text(&mut self.session);
        wipe_text(&mut self.token);
    }
}

impl std::fmt::Debug for RenewRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RenewRequest(redacted)")
    }
}

impl std::fmt::Debug for EndRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("EndRequest(redacted)")
    }
}

impl std::fmt::Debug for RevokeRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RevokeRequest(redacted)")
    }
}

/// May the agent step `step` of run `run` spend `usd_micros` (millionths of a US dollar)? A
/// `reserve` is the egress proxy's, before a model request: the most the request may cost,
/// counted until a `usage` settles it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpendRequest {
    pub run: String,
    pub step: String,
    pub usd_micros: u64,
    #[serde(default)]
    pub reserve: bool,
}

/// Which internet sites may the box of the agent step `step` of run `run` reach? The egress
/// proxy's alone to ask, and answered only for a project's dispatcher.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SitesRequest {
    pub run: String,
    pub step: String,
}

/// The egress proxy's report of what a model request cost: settles the reservation
/// `reservation` (its spend's record) of step `step` in run `run`, charging `usd_micros` in its
/// place.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UsageRequest {
    pub run: String,
    pub step: String,
    pub reservation: u64,
    pub usd_micros: u64,
    /// How the cost was read.
    pub basis: UsageBasis,
    /// The model, as the proxy reports it: its price table's name, each `/` written `:`.
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageBasis {
    /// The answer's usage, priced.
    Usage,
    /// Nothing the provider bills: the request never reached it, or it refused it.
    Unbilled,
    /// The reservation itself: the answer's usage couldn't be read whole, or priced.
    Reserved,
}

impl UsageBasis {
    pub fn describe(self) -> &'static str {
        match self {
            UsageBasis::Usage => "by the answer's usage",
            UsageBasis::Unbilled => "nothing billed",
            UsageBasis::Reserved => {
                "the reservation, as the answer's usage couldn't be read whole or priced"
            }
        }
    }
}

/// Longest model name a usage report may carry.
pub const MAX_MODEL: usize = 64;

/// May `principal` do `action` on `resource`, in run `run`?
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Check {
    pub run: String,
    #[serde(default)]
    pub pr: Option<String>,
    pub principal: String,
    pub action: String,
    pub resource: Resource,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Resource {
    #[serde(rename = "type")]
    pub kind: ResourceKind,
    pub id: String,
    /// The repo a branch or PR belongs to; a repo has none.
    #[serde(default)]
    pub repo: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum ResourceKind {
    Repo,
    Branch,
    PullRequest,
}

/// A `forbid`, which adds one Cedar forbid policy.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyRequest {
    pub policy: String,
    pub reason: String,
    #[serde(default)]
    pub run: Option<String>,
    #[serde(default)]
    pub pr: Option<String>,
}

/// Adds the permit the owner approved by answering the question `question` of run `run`. The
/// policy is the question's, read from V3 Studio; the request names only where to find it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Permit {
    pub run: String,
    pub question: String,
    #[serde(default)]
    pub pr: Option<String>,
}

/// Posts `loop/gate` on `head` of `pr` (`owner/repo#n`) for run `run`, if everything the warden
/// reads for itself allows it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Gate {
    pub run: String,
    pub pr: String,
    pub head: String,
}

/// Sets a hold on a PR: the one the owner's answer to the question `question` of run `run` names,
/// or, from root or the warden's own user over the socket, `pr`, saying `reason`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HoldRequest {
    #[serde(default)]
    pub run: Option<String>,
    #[serde(default)]
    pub question: Option<String>,
    #[serde(default)]
    pub pr: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

/// Ends a hold: the one the owner's answer to the question `question` of run `run` names, or,
/// from root or the warden's own user over the socket, hold `hold` on `pr`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReleaseRequest {
    #[serde(default)]
    pub run: Option<String>,
    #[serde(default)]
    pub question: Option<String>,
    #[serde(default)]
    pub pr: Option<String>,
    #[serde(default)]
    pub hold: Option<u64>,
}

/// The holds in force, on one PR or on all.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HoldsRequest {
    #[serde(default)]
    pub pr: Option<String>,
}

/// What the config holds that is safe to show: `{"op":"settings"}`, nothing more.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsRequest {}

/// Longest reason a hold set over the socket may give, in characters.
pub const MAX_HOLD_REASON: usize = 200;

/// A pull request named `owner/repo#n`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrRef {
    pub repo: String,
    pub number: u64,
}

impl PrRef {
    /// Parses `owner/repo#n`, with GitHub's own limits on the names, so the parts are safe in a
    /// URL path as they stand.
    pub fn parse(text: &str) -> Result<Self, ParseError> {
        let invalid = || ParseError::Invalid(format!("pr {:?} isn't owner/repo#n", clip(text, 80)));
        let (repo, number) = text.split_once('#').ok_or_else(invalid)?;
        let digits_ok = !number.is_empty()
            && number.len() <= 10
            && number.bytes().all(|b| b.is_ascii_digit())
            && !number.starts_with('0');
        if RepoName::parse(repo).is_err() || !digits_ok {
            return Err(invalid());
        }
        Ok(PrRef {
            repo: repo.to_owned(),
            number: number.parse().map_err(|_| invalid())?,
        })
    }
}

/// A commit id as GitHub gives it: 40 lowercase hex digits.
pub fn is_commit_id(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Recorded decisions for one run, one PR, or a time range (Unix seconds, inclusive).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Explain {
    #[serde(default)]
    pub run: Option<String>,
    #[serde(default)]
    pub pr: Option<String>,
    #[serde(default)]
    pub from: Option<u64>,
    #[serde(default)]
    pub to: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Selector {
    Run(String),
    Pr(String),
    Time { from: u64, to: u64 },
}

impl Explain {
    pub fn selector(&self) -> Result<Selector, ParseError> {
        let time = self.from.is_some() || self.to.is_some();
        match (&self.run, &self.pr, time) {
            (Some(run), None, false) => Ok(Selector::Run(run.clone())),
            (None, Some(pr), false) => Ok(Selector::Pr(pr.clone())),
            (None, None, true) => {
                let from = self.from.unwrap_or(0);
                let to = self.to.unwrap_or(u64::MAX);
                if from > to {
                    return Err(ParseError::Invalid("explain: from is after to".into()));
                }
                Ok(Selector::Time { from, to })
            }
            _ => Err(ParseError::Invalid(
                "explain needs exactly one of run, pr, or from/to".into(),
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseError {
    TooLong,
    NotUtf8,
    Empty,
    TooDeep,
    Invalid(String),
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ParseError::TooLong => write!(f, "request longer than {MAX_LINE} bytes"),
            ParseError::NotUtf8 => write!(f, "request is not UTF-8"),
            ParseError::Empty => write!(f, "empty request"),
            ParseError::TooDeep => write!(f, "request nested deeper than {MAX_DEPTH}"),
            ParseError::Invalid(why) => write!(f, "malformed request: {why}"),
        }
    }
}

/// Parses one request line, its newline already removed.
pub fn parse_request(line: &[u8]) -> Result<Request, ParseError> {
    if line.len() > MAX_LINE {
        return Err(ParseError::TooLong);
    }
    let text = std::str::from_utf8(line).map_err(|_| ParseError::NotUtf8)?;
    let text = text.trim();
    if text.is_empty() {
        return Err(ParseError::Empty);
    }
    if nesting_depth(text.as_bytes()) > MAX_DEPTH {
        return Err(ParseError::TooDeep);
    }
    let request: Request = serde_json::from_str(text)
        .map_err(|e| ParseError::Invalid(clip(&e.to_string(), MAX_ERROR)))?;
    validate(&request)?;
    Ok(request)
}

fn validate(request: &Request) -> Result<(), ParseError> {
    let required = |name: &str, value: &str| {
        if value.is_empty() {
            Err(ParseError::Invalid(format!("{name} is empty")))
        } else {
            Ok(())
        }
    };
    let optional = |name: &str, value: &Option<String>| match value {
        Some(v) => required(name, v),
        None => Ok(()),
    };
    match request {
        Request::Check(c) => {
            required("run", &c.run)?;
            optional("pr", &c.pr)?;
            required("principal", &c.principal)?;
            required("action", &c.action)?;
            required("resource.id", &c.resource.id)?;
            match (c.resource.kind, &c.resource.repo) {
                (ResourceKind::Repo, None) => Ok(()),
                (ResourceKind::Repo, Some(_)) => {
                    Err(ParseError::Invalid("a Repo resource takes no repo".into()))
                }
                (_, Some(repo)) => required("resource.repo", repo),
                (_, None) => Err(ParseError::Invalid(
                    "a Branch or PullRequest resource needs its repo".into(),
                )),
            }
        }
        Request::Forbid(PolicyRequest {
            policy,
            reason,
            run,
            pr,
        }) => {
            required("policy", policy)?;
            required("reason", reason)?;
            optional("run", run)?;
            optional("pr", pr)
        }
        Request::Permit(p) => {
            required("run", &p.run)?;
            required("question", &p.question)?;
            optional("pr", &p.pr)
        }
        Request::Gate(g) => {
            required("run", &g.run)?;
            PrRef::parse(&g.pr)?;
            if !is_commit_id(&g.head) {
                return Err(ParseError::Invalid(
                    "head isn't a commit id of 40 lowercase hex digits".into(),
                ));
            }
            Ok(())
        }
        Request::Explain(e) => {
            optional("run", &e.run)?;
            optional("pr", &e.pr)?;
            e.selector().map(|_| ())
        }
        Request::Credentials(c) => {
            run_or_step("run", &c.run)?;
            run_or_step("step", &c.step)?;
            if permissions_for(&c.role, false).is_none() {
                return Err(ParseError::Invalid(
                    "role isn't one the warden mints tokens for".into(),
                ));
            }
            if c.time_limit_secs == 0 {
                return Err(ParseError::Invalid(
                    "time_limit_secs must be at least 1".into(),
                ));
            }
            RepoName::parse(&c.repo)
                .map(|_| ())
                .map_err(|why| ParseError::Invalid(clip(&why, MAX_ERROR)))
        }
        Request::Hold(h) => match (&h.run, &h.question, &h.pr, &h.reason) {
            (Some(run), Some(question), None, None) => {
                run_or_step("run", run)?;
                run_or_step("question", question)
            }
            (None, None, Some(pr), Some(reason)) => {
                PrRef::parse(pr)?;
                if reason.trim().is_empty()
                    || reason.chars().count() > MAX_HOLD_REASON
                    || reason.chars().any(char::is_control)
                {
                    return Err(ParseError::Invalid(format!(
                        "reason must be 1 to {MAX_HOLD_REASON} characters, with no control character"
                    )));
                }
                Ok(())
            }
            _ => Err(ParseError::Invalid(
                "hold takes run and question, or pr and reason".into(),
            )),
        },
        Request::Release(r) => match (&r.run, &r.question, &r.pr, r.hold) {
            (Some(run), Some(question), None, None) => {
                run_or_step("run", run)?;
                run_or_step("question", question)
            }
            (None, None, Some(pr), Some(_)) => PrRef::parse(pr).map(|_| ()),
            _ => Err(ParseError::Invalid(
                "release takes run and question, or pr and hold".into(),
            )),
        },
        Request::Settings(_) => Ok(()),
        Request::Confirm(c) => {
            if is_change(&c.change) {
                Ok(())
            } else {
                Err(ParseError::Invalid(
                    "change must be 64 lowercase hex digits".into(),
                ))
            }
        }
        Request::Login(l) => run_or_step("run", &l.run),
        Request::Use(u) => {
            run_or_step("run", &u.run)?;
            if is_change(&u.number) {
                Ok(())
            } else {
                Err(ParseError::Invalid(
                    "use must be 64 lowercase hex digits".into(),
                ))
            }
        }
        Request::Holds(h) => match &h.pr {
            Some(pr) => PrRef::parse(pr).map(|_| ()),
            None => Ok(()),
        },
        Request::Ticket(t) => {
            if is_ticket(&t.ticket) {
                Ok(())
            } else {
                Err(ParseError::Invalid("ticket isn't a proxy ticket".into()))
            }
        }
        Request::Renew(r) => session_key(&r.session),
        Request::End(EndRequest { session, token })
        | Request::Revoke(RevokeRequest { session, token }) => {
            session_key(session)?;
            if is_token(token) {
                Ok(())
            } else {
                Err(ParseError::Invalid(format!(
                    "token must be 1 to {MAX_TOKEN} printable characters, no space"
                )))
            }
        }
        Request::Spend(s) => {
            run_or_step("run", &s.run)?;
            run_or_step("step", &s.step)?;
            if s.usd_micros == 0 || s.usd_micros > MAX_SPEND {
                return Err(ParseError::Invalid(format!(
                    "usd_micros must be from 1 to {MAX_SPEND}"
                )));
            }
            Ok(())
        }
        Request::Sites(s) => {
            run_or_step("run", &s.run)?;
            run_or_step("step", &s.step)
        }
        Request::Usage(u) => {
            run_or_step("run", &u.run)?;
            run_or_step("step", &u.step)?;
            if u.reservation == 0 {
                return Err(ParseError::Invalid(
                    "reservation must be a record's seq".into(),
                ));
            }
            if u.usd_micros > MAX_SPEND {
                return Err(ParseError::Invalid(format!(
                    "usd_micros must be from 0 to {MAX_SPEND}"
                )));
            }
            if let Some(model) = &u.model {
                let named = !model.is_empty()
                    && model.len() <= MAX_MODEL
                    && model
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b));
                if !named {
                    return Err(ParseError::Invalid(format!(
                        "model must be 1 to {MAX_MODEL} letters, digits, '.', '_', ':' or '-'"
                    )));
                }
            }
            Ok(())
        }
    }
}

fn session_key(text: &str) -> Result<(), ParseError> {
    if is_session_key(text) {
        Ok(())
    } else {
        Err(ParseError::Invalid(
            "session isn't a box session's key".into(),
        ))
    }
}

/// A run id or step name: not empty, not too long, and no control characters.
fn run_or_step(field: &str, value: &str) -> Result<(), ParseError> {
    if value.is_empty() || value.chars().count() > MAX_NAME {
        return Err(ParseError::Invalid(format!(
            "{field} must be 1 to {MAX_NAME} characters"
        )));
    }
    if value.chars().any(char::is_control) {
        return Err(ParseError::Invalid(format!(
            "{field} has a control character"
        )));
    }
    Ok(())
}

/// The deepest nesting of `[` and `{` outside JSON strings. Over-counts on malformed input
/// (an unmatched closer never lowers it below zero), never under-counts.
pub fn nesting_depth(bytes: &[u8]) -> usize {
    let (mut depth, mut deepest) = (0usize, 0usize);
    let (mut in_string, mut escaped) = (false, false);
    for &b in bytes {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'[' | b'{' => {
                depth += 1;
                deepest = deepest.max(depth);
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    deepest
}

/// `text` cut to `max` characters, with an ellipsis if it was longer.
pub(crate) fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check_line(extra: &str) -> String {
        format!(
            r#"{{"op":"check","run":"r1","principal":"a","action":"push","resource":{{"type":"Branch","id":"b","repo":"o/r"}}{extra}}}"#
        )
    }

    #[test]
    fn parses_each_op() {
        let check = parse_request(check_line("").as_bytes()).unwrap();
        assert!(matches!(check, Request::Check(Check { ref run, .. }) if run == "r1"));
        let forbid = parse_request(
            br#"{"op":"forbid","policy":"forbid(principal,action,resource);","reason":"stop"}"#,
        )
        .unwrap();
        assert!(matches!(forbid, Request::Forbid(_)));
        let permit = parse_request(br#"{"op":"permit","run":"r1","question":"widen"}"#).unwrap();
        assert!(matches!(permit, Request::Permit(_)));
        let gate = parse_request(
            br#"{"op":"gate","run":"r1","pr":"o/r#7","head":"0123456789abcdef0123456789abcdef01234567"}"#,
        )
        .unwrap();
        assert!(matches!(gate, Request::Gate(_)));
        let explain = parse_request(br#"{"op":"explain","pr":"o/r#1"}"#).unwrap();
        assert!(matches!(explain, Request::Explain(_)));
        let credentials = parse_request(
            br#"{"op":"credentials","run":"r","step":"build","repo":"o/r","role":"builder","time_limit_secs":60}"#,
        )
        .unwrap();
        assert!(matches!(credentials, Request::Credentials(_)));
        let spend =
            parse_request(br#"{"op":"spend","run":"r","step":"build","usd_micros":1500}"#).unwrap();
        assert!(matches!(spend, Request::Spend(_)));
        let usage = parse_request(
            br#"{"op":"usage","run":"r","step":"s","reservation":4,"usd_micros":0,"basis":"unbilled"}"#,
        )
        .unwrap();
        assert!(matches!(usage, Request::Usage(_)));
        for line in [
            &br#"{"op":"hold","run":"r","question":"q"}"#[..],
            br#"{"op":"hold","pr":"o/r#7","reason":"not yet"}"#,
        ] {
            assert!(matches!(parse_request(line), Ok(Request::Hold(_))));
        }
        for line in [
            &br#"{"op":"release","run":"r","question":"q"}"#[..],
            br#"{"op":"release","pr":"o/r#7","hold":4}"#,
        ] {
            assert!(matches!(parse_request(line), Ok(Request::Release(_))));
        }
        for line in [&br#"{"op":"holds"}"#[..], br#"{"op":"holds","pr":"o/r#7"}"#] {
            assert!(matches!(parse_request(line), Ok(Request::Holds(_))));
        }
        let ticket = parse_request(
            format!(r#"{{"op":"ticket","ticket":"wpt_{}"}}"#, "0a".repeat(32)).as_bytes(),
        )
        .unwrap();
        assert!(matches!(ticket, Request::Ticket(_)));
        let key = format!("wps_{}", "0a".repeat(32));
        let renew = parse_request(format!(r#"{{"op":"renew","session":"{key}"}}"#).as_bytes());
        assert!(matches!(renew, Ok(Request::Renew(_))));
        for op in ["end", "revoke"] {
            for token in ["ghs_abc", "ghs_12_eyJh.eyJz.c2ln-_"] {
                let line = format!(r#"{{"op":"{op}","session":"{key}","token":"{token}"}}"#);
                assert!(parse_request(line.as_bytes()).is_ok(), "{line}");
            }
        }
        // A ticket in a Debug, as a failed assertion prints, shows nothing of it.
        assert!(!format!("{ticket:?}").contains("0a0a"));
    }

    #[test]
    fn takes_a_sites_request_with_names_as_long_as_a_spends() {
        let line = |name: &str| format!(r#"{{"step":"{name}", "run":"r","op":"sites"}}"#);
        let longest = "é".repeat(MAX_NAME);
        assert_eq!(
            parse_request(line(&longest).as_bytes()),
            Ok(Request::Sites(SitesRequest {
                run: "r".into(),
                step: longest.clone(),
            }))
        );
        assert!(parse_request(line(&format!("{longest}é")).as_bytes()).is_err());
    }

    #[test]
    fn refuses_malformed_requests() {
        let refused: &[&[u8]] = &[
            b"",
            b"   ",
            b"\xff\xfe",
            b"not json",
            b"[]",
            b"{}",
            br#"{"op":"grant"}"#,
            br#"{"op":"explain"}"#,
            br#"{"op":"explain","run":"r","pr":"p"}"#,
            br#"{"op":"explain","from":5,"to":4}"#,
            br#"{"op":"forbid","policy":"","reason":"x"}"#,
            br#"{"op":"forbid","policy":"p","reason":"x","extra":1}"#,
            br#"{"op":"check","run":"r","principal":"a","action":"push","resource":{"type":"Repo","id":"o/r","repo":"o/r"}}"#,
            br#"{"op":"check","run":"r","principal":"a","action":"push","resource":{"type":"Branch","id":"b"}}"#,
            br#"{"op":"check","run":"r","principal":"a","action":"push","resource":{"type":"Ticket","id":"b"}}"#,
            br#"{"op":"credentials","run":"r","step":"s","role":"builder","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"","step":"s","repo":"o/r","role":"builder","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"r","step":"","repo":"o/r","role":"builder","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"r","step":"s\n","repo":"o/r","role":"builder","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/r/x","role":"builder","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/..","role":"builder","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":["o/r","o/q"],"role":"builder","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/r","role":"builder","token":"x","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/r","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/r","role":"","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/r","role":"owner","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/r","role":"Reviewer","time_limit_secs":60}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/r","role":null,"time_limit_secs":60}"#,
            br#"{"op":"spend","run":"r","step":"s","usd_micros":0}"#,
            br#"{"op":"spend","run":"r","step":"s","usd_micros":-1}"#,
            br#"{"op":"spend","run":"r","step":"s","usd_micros":1.5}"#,
            br#"{"op":"spend","run":"r","step":"s","usd_micros":1000000000001}"#,
            br#"{"op":"spend","run":"r","step":"s","usd_micros":1,"project":"p"}"#,
            br#"{"op":"spend","run":"r","step":"s","usd_micros":1,"reserve":"yes"}"#,
            br#"{"op":"sites","run":"r"}"#,
            br#"{"op":"sites","step":"s"}"#,
            br#"{"op":"sites","run":"","step":"s"}"#,
            br#"{"op":"sites","run":"r","step":"s\n"}"#,
            br#"{"op":"sites","run":"r","step":1}"#,
            br#"{"op":"sites","run":"r","step":"s","site":"docs.example.com"}"#,
            br#"{"op":"usage","run":"r","step":"s","reservation":0,"usd_micros":1,"basis":"usage"}"#,
            br#"{"op":"usage","run":"r","step":"s","reservation":1,"usd_micros":1000000000001,"basis":"usage"}"#,
            br#"{"op":"usage","run":"r","step":"s","reservation":1,"usd_micros":1,"basis":"guess"}"#,
            br#"{"op":"usage","run":"r","step":"s","reservation":1,"usd_micros":1}"#,
            br#"{"op":"usage","run":"r","step":"s","reservation":1,"usd_micros":1,"basis":"usage","model":"a b"}"#,
            br#"{"op":"usage","run":"r","step":"s","reservation":1,"usd_micros":1,"basis":"usage","model":""}"#,
            br#"{"op":"usage","run":"r","step":"s","reservation":1,"usd_micros":1,"basis":"usage","project":"p"}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/r","role":"builder"}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/r","role":"builder","time_limit_secs":0}"#,
            br#"{"op":"credentials","run":"r","step":"s","repo":"o/r","role":"builder","time_limit_secs":-1}"#,
            br#"{"op":"ticket","ticket":"ghs_0123"}"#,
            br#"{"op":"ticket","ticket":"wpt_0123"}"#,
            br#"{"op":"ticket"}"#,
            br#"{"op":"permit","policy":"permit(principal,action,resource);","reason":"go"}"#,
            br#"{"op":"permit","run":"r","question":""}"#,
            br#"{"op":"permit","run":"r","question":"q","policy":"p"}"#,
            br#"{"op":"gate","run":"r","pr":"o/r#7"}"#,
            br#"{"op":"gate","run":"r","pr":"o/r#7","head":"0123456789ABCDEF0123456789abcdef01234567"}"#,
            br#"{"op":"gate","run":"r","pr":"o/r#7","head":"0123456789abcdef"}"#,
            br#"{"op":"gate","run":"r","pr":"o/r","head":"0123456789abcdef0123456789abcdef01234567"}"#,
            br#"{"op":"gate","run":"","pr":"o/r#7","head":"0123456789abcdef0123456789abcdef01234567"}"#,
            br#"{"op":"hold"}"#,
            br#"{"op":"hold","run":"r"}"#,
            br#"{"op":"hold","pr":"o/r#7"}"#,
            br#"{"op":"hold","pr":"o/r#7","reason":" "}"#,
            br#"{"op":"hold","pr":"o/r#7","reason":"a\nb"}"#,
            br#"{"op":"hold","pr":"o/r","reason":"x"}"#,
            br#"{"op":"hold","run":"r","question":"q","pr":"o/r#7","reason":"x"}"#,
            br#"{"op":"hold","run":"r","question":"q","pr":"o/r#7"}"#,
            br#"{"op":"hold","run":"r","question":""}"#,
            br#"{"op":"hold","run":"r","question":"q","by":"phone"}"#,
            br#"{"op":"release","pr":"o/r#7"}"#,
            br#"{"op":"release","pr":"o/r#7","hold":-1}"#,
            br#"{"op":"release","pr":"o/r#7","hold":"4"}"#,
            br#"{"op":"release","run":"r","question":"q","hold":4}"#,
            br#"{"op":"release","run":"r"}"#,
            br#"{"op":"holds","pr":"o/r"}"#,
            br#"{"op":"holds","run":"r"}"#,
        ];
        for line in refused {
            assert!(
                parse_request(line).is_err(),
                "accepted {:?}",
                String::from_utf8_lossy(line)
            );
        }
        assert!(parse_request(check_line(r#","extra":true"#).as_bytes()).is_err());
        let long = format!(
            r#"{{"op":"credentials","run":"{}","step":"s","repo":"o/r","role":"builder","time_limit_secs":60}}"#,
            "r".repeat(MAX_NAME + 1)
        );
        assert!(parse_request(long.as_bytes()).is_err());
        let key = format!("wps_{}", "0a".repeat(32));
        for line in [
            r#"{"op":"renew"}"#.to_owned(),
            format!(r#"{{"op":"renew","session":"wpt_{}"}}"#, "0a".repeat(32)),
            format!(r#"{{"op":"renew","session":"wps_{}"}}"#, "0A".repeat(32)),
            format!(r#"{{"op":"renew","session":"{key}","token":"ghs_x"}}"#),
            format!(r#"{{"op":"end","session":"{key}"}}"#),
            format!(r#"{{"op":"end","session":"{key}","token":""}}"#),
            format!(r#"{{"op":"end","session":"{key}","token":"ghs x"}}"#),
            format!(r#"{{"op":"revoke","session":"{key}","token":"ghs\nx"}}"#),
            format!(
                r#"{{"op":"revoke","session":"{key}","token":"{}"}}"#,
                "t".repeat(MAX_TOKEN + 1)
            ),
            r#"{"op":"revoke","session":"wps_0a","token":"ghs_x"}"#.to_owned(),
        ] {
            assert!(parse_request(line.as_bytes()).is_err(), "accepted {line}");
        }
        let long = format!(
            r#"{{"op":"hold","pr":"o/r#7","reason":"{}"}}"#,
            "r".repeat(MAX_HOLD_REASON + 1)
        );
        assert!(parse_request(long.as_bytes()).is_err());
    }

    #[test]
    fn parses_pull_request_names() {
        assert_eq!(
            PrRef::parse("horst-staley/v3.studio_x#12"),
            Ok(PrRef {
                repo: "horst-staley/v3.studio_x".into(),
                number: 12
            })
        );
        for bad in [
            "o/r",
            "o/r#",
            "o/r#0",
            "o/r#07",
            "o/r#-1",
            "o/r#1x",
            "o/r#12345678901",
            "o#1",
            "/r#1",
            "o/#1",
            "o/..#1",
            "o/.#1",
            "o/r/x#1",
            "o_x/r#1",
            "o/r?x#1",
            "o/r #1",
        ] {
            assert!(PrRef::parse(bad).is_err(), "accepted {bad}");
        }
    }

    #[test]
    fn bounds_the_line_length() {
        let base = check_line("");
        let pad = |n: usize| format!("{}{}", base, " ".repeat(n - base.len()));
        assert!(parse_request(pad(MAX_LINE).as_bytes()).is_ok());
        assert_eq!(
            parse_request(pad(MAX_LINE + 1).as_bytes()),
            Err(ParseError::TooLong)
        );
    }

    #[test]
    fn bounds_the_nesting() {
        let deep = format!("{}{}", "[".repeat(MAX_DEPTH + 1), "]".repeat(MAX_DEPTH + 1));
        assert_eq!(parse_request(deep.as_bytes()), Err(ParseError::TooDeep));
        assert_eq!(nesting_depth(br#"{"a":"[[[[{{{{\"[[["}"#), 1);
        assert_eq!(nesting_depth(br#"{"a":[{"b":[]}]}"#), 4);
        assert_eq!(nesting_depth(br#"]]]]{"#), 1);
    }
}
