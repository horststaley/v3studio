//! One request per line, as JSON. Every bound is checked before serde sees the bytes.

use serde::Deserialize;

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
    Forbid(Forbid),
    Permit(Permit),
    Explain(Explain),
}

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

/// Adds one Cedar forbid policy.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Forbid {
    pub policy: String,
    pub reason: String,
    #[serde(default)]
    pub run: Option<String>,
    #[serde(default)]
    pub pr: Option<String>,
}

/// Asks to add a Cedar permit policy. Refused until the owner-answer check exists.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Permit {
    pub policy: String,
    pub reason: String,
    #[serde(default)]
    pub run: Option<String>,
    #[serde(default)]
    pub pr: Option<String>,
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
    let request: Request =
        serde_json::from_str(text).map_err(|e| ParseError::Invalid(clip(&e.to_string())))?;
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
            required("policy", policy)?;
            required("reason", reason)?;
            optional("run", run)?;
            optional("pr", pr)
        }
        Request::Explain(e) => {
            optional("run", &e.run)?;
            optional("pr", &e.pr)?;
            e.selector().map(|_| ())
        }
    }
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

fn clip(text: &str) -> String {
    match text.char_indices().nth(MAX_ERROR) {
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
        let permit = parse_request(
            br#"{"op":"permit","policy":"permit(principal,action,resource);","reason":"go"}"#,
        )
        .unwrap();
        assert!(matches!(permit, Request::Permit(_)));
        let explain = parse_request(br#"{"op":"explain","pr":"o/r#1"}"#).unwrap();
        assert!(matches!(explain, Request::Explain(_)));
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
        ];
        for line in refused {
            assert!(
                parse_request(line).is_err(),
                "accepted {:?}",
                String::from_utf8_lossy(line)
            );
        }
        assert!(parse_request(check_line(r#","extra":true"#).as_bytes()).is_err());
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
