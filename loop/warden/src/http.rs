//! The one HTTP client the warden uses, for GitHub and V3 Studio: no proxy from the environment,
//! no redirects, bounded time and size, and TLS unless the server is on this machine.

use std::sync::Arc;
use std::time::Duration;

use ureq::Agent;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

/// Most bytes of a response body the warden reads.
pub const MAX_BODY: u64 = 256 * 1024;
/// Most bytes of a page of check runs, statuses or branch rules the gate reads from GitHub: a
/// hundred check runs, each with its App, can pass `MAX_BODY`.
pub const MAX_PAGE: u64 = 4 * 1024 * 1024;
/// How long one whole call may take, connecting and reading included.
const TIMEOUT: Duration = Duration::from_secs(15);

/// A server's base URL, checked: `https://`, or `http://` to this machine alone, with no user,
/// query, fragment or space, a host of letters, digits, `-` and `.` or a bracketed IPv6 address,
/// and any port a number from 1 to 65535. Kept without its trailing slash.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Base(String);

impl Base {
    pub fn parse(url: &str) -> Result<Self, String> {
        // The URL isn't quoted: a bad one could hold a password, and this goes to the journal.
        let bad = |why: &str| Err(format!("the URL is refused: {why}"));
        let (https, rest) = if let Some(rest) = url.strip_prefix("https://") {
            (true, rest)
        } else if let Some(rest) = url.strip_prefix("http://") {
            (false, rest)
        } else {
            return bad("not an http or https URL");
        };
        if rest.contains(['@', '?', '#', '\\'])
            || rest
                .chars()
                .any(|c| c.is_ascii_control() || c.is_whitespace())
        {
            return bad("a base URL takes no user, query, fragment or space");
        }
        let host = rest.split('/').next().unwrap_or("");
        if host.is_empty() {
            return bad("no host");
        }
        if !valid_authority(host) {
            return bad("its host or port isn't one");
        }
        if !https && !is_loopback(host) {
            return bad("plain http is only for a server on this machine");
        }
        Ok(Base(url.trim_end_matches('/').to_owned()))
    }

    /// This base with `path`, which starts with a slash, after it.
    pub fn join(&self, path: &str) -> String {
        format!("{}{path}", self.0)
    }

    /// The host this base names, in lower case, without its port.
    pub fn host(&self) -> String {
        let rest = self.0.split_once("://").map_or("", |(_, rest)| rest);
        let authority = rest.split('/').next().unwrap_or("");
        let host = match authority.rsplit_once(':') {
            Some((host, port)) if !host.contains(']') || host.ends_with(']') => {
                if port.bytes().all(|b| b.is_ascii_digit()) {
                    host
                } else {
                    authority
                }
            }
            _ => authority,
        };
        host.to_ascii_lowercase()
    }

    /// The path after the host, without a trailing slash: empty for `https://api.github.com`.
    pub fn path(&self) -> &str {
        let rest = self.0.split_once("://").map_or("", |(_, rest)| rest);
        rest.find('/').map_or("", |at| &rest[at..])
    }

    fn is_https(&self) -> bool {
        self.0.starts_with("https://")
    }
}

/// `127.0.0.1`, `[::1]` or `localhost`, with or without a port.
fn is_loopback(host: &str) -> bool {
    let name = if let Some(v6) = host.strip_prefix('[') {
        match v6.split_once(']') {
            Some((addr, port)) if port.is_empty() || port.starts_with(':') => {
                return addr == "::1" && valid_port(port);
            }
            _ => return false,
        }
    } else {
        match host.split_once(':') {
            Some((name, port)) => {
                if !valid_port(&format!(":{port}")) {
                    return false;
                }
                name
            }
            None => host,
        }
    };
    name == "127.0.0.1" || name.eq_ignore_ascii_case("localhost")
}

fn valid_port(port: &str) -> bool {
    match port.strip_prefix(':') {
        None => port.is_empty(),
        Some(digits) => {
            !digits.is_empty()
                && digits.bytes().all(|b| b.is_ascii_digit())
                && digits.parse::<u16>().is_ok_and(|p| p > 0)
        }
    }
}

/// A host of letters, digits, `-` and `.`, or a bracketed IPv6 address, with any port valid.
fn valid_authority(authority: &str) -> bool {
    if let Some(v6) = authority.strip_prefix('[') {
        return match v6.split_once(']') {
            Some((addr, port)) => addr.parse::<std::net::Ipv6Addr>().is_ok() && valid_port(port),
            None => false,
        };
    }
    let (name, port) = match authority.split_once(':') {
        Some((name, port)) => (name, Some(port)),
        None => (authority, None),
    };
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
        && port.is_none_or(|port| valid_port(&format!(":{port}")))
}

/// An agent for `base`: it never follows a redirect (which could carry a token elsewhere),
/// ignores proxy settings in the environment, and refuses plain http unless `base` is local.
pub fn agent(base: &Base) -> Agent {
    // ring, which the App's JWT signing needs anyway, rather than a second crypto library in C.
    // rustls deprecates it only for want of post-quantum key exchange; a token lives an hour.
    #[allow(deprecated)]
    let crypto = rustls::crypto::ring::default_provider();
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .root_certs(RootCerts::WebPki)
        .unversioned_rustls_crypto_provider(Arc::new(crypto))
        .build();
    Agent::config_builder()
        .https_only(base.is_https())
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_global(Some(TIMEOUT))
        .user_agent("loop-warden")
        .tls_config(tls)
        .build()
        .new_agent()
}

/// A response's status and its body, read up to `MAX_BODY`. The body is wiped when dropped,
/// since it may hold a token.
pub struct Answer {
    pub status: u16,
    pub body: crate::secret::Secret,
}

/// Sends a built request and reads its answer. The error says what failed but never echoes the
/// request: its headers carry credentials.
pub fn call(
    sent: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    server: &str,
) -> Result<Answer, String> {
    call_within(sent, server, MAX_BODY)
}

/// `call`, reading up to `limit` bytes of the body.
pub fn call_within(
    sent: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    server: &str,
    limit: u64,
) -> Result<Answer, String> {
    let mut response = sent.map_err(|e| format!("{server} didn't answer: {}", describe(&e)))?;
    let status = response.status().as_u16();
    let body = response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|e| format!("reading {server}'s answer: {}", describe(&e)))?;
    Ok(Answer {
        status,
        body: crate::secret::Secret::new(body),
    })
}

/// What kind of failure an HTTP error was, in words that can't carry a request's contents.
fn describe(error: &ureq::Error) -> &'static str {
    use ureq::Error;
    match error {
        Error::Timeout(_) => "timed out",
        Error::Io(_) => "connection failed",
        Error::HostNotFound => "host not found",
        Error::BodyExceedsLimit(_) => "answer too long",
        Error::RequireHttpsOnly(_) => "plain http refused",
        Error::Tls(_) | Error::Rustls(_) => "TLS failed",
        Error::TooManyRedirects | Error::RedirectFailed => "redirected",
        Error::StatusCode(_) => "error status",
        _ => "request failed",
    }
}

/// `segment` with every byte but letters, digits, `-`, `_` and `~` percent-encoded, for one path
/// segment. Dots are encoded too, so no segment reads as `.` or `..`.
pub fn encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for &b in segment.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The `message` GitHub or V3 Studio put in an error body, clipped, or nothing.
pub fn error_message(body: &[u8]) -> String {
    let message = serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(str::to_owned));
    match message {
        Some(m) if !m.is_empty() => format!(": {}", crate::request::clip(&m, 200)),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_https_and_local_http_alone() {
        for good in [
            "https://api.github.com",
            "https://ghe.example/api/v3/",
            "http://127.0.0.1:3773",
            "http://localhost:8080",
            "http://[::1]:9",
            "http://127.0.0.1",
            "http://[::1]",
            "https://studio.example:8443/v3",
            "https://[2001:db8::1]:8443",
            "https://studio-1.example.org",
        ] {
            assert!(Base::parse(good).is_ok(), "{good}");
        }
        for bad in [
            "http://api.github.com",
            "http://127.0.0.1.evil.example",
            "http://localhost.evil.example:80",
            "http://127.0.0.1:0",
            "http://127.0.0.1:99999",
            "http://[::1]x",
            "https://user@api.github.com",
            "https://api.github.com?x=1",
            "https://api.github.com#x",
            "ftp://x",
            "https://",
            "https:///path",
            "https://a\nb",
            "https://a b",
            "https://studio.example/v3 x",
            "https://studio.example:x",
            "https://studio.example:+1",
            "https://studio.example:",
            "https://studio.example:70000",
            "https://[]:443",
            "https://[::1]x",
            "http://[::1",
            "https://[:::]",
            "https://[deadbeef]",
            "https://[1:2:3:4:5:6:7:8:9]:443",
            "https://under_score.example",
        ] {
            assert!(Base::parse(bad).is_err(), "{bad}");
        }
        // A refused URL isn't quoted: it could hold a password.
        let why = Base::parse("https://me:hunter2-secret@api.github.com").unwrap_err();
        assert!(!why.contains("hunter2"), "{why}");
        assert_eq!(
            Base::parse("https://ghe.example/api/v3/")
                .unwrap()
                .join("/app"),
            "https://ghe.example/api/v3/app"
        );
    }

    #[test]
    fn encodes_path_segments() {
        assert_eq!(encode_segment("run-41_ab~"), "run-41_ab~");
        assert_eq!(encode_segment("a/b c?#%"), "a%2Fb%20c%3F%23%25");
        assert_eq!(encode_segment(".."), "%2E%2E");
    }
}
