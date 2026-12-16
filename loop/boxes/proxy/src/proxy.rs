//! One box's connection: a tunnel to an allowed host, a request on a route the proxy adds a
//! credential to, or a request to V3 Studio's MCP endpoint. Anything else is refused.

use std::io::{self, Read, Write};
use std::net::{IpAddr, Shutdown, TcpStream};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::addr;
use crate::config::{self, Allowlist, Credential, ROUTE_DOMAIN, Route, UpstreamHost};
use crate::http::{self, Framing, HeadError, Input, Request};
use crate::log::{Entry, Log};
use crate::net::{self, Conn, DialError, Net, Upstream};
use crate::secret::{Scanner, wipe};
use crate::tls::{self, Hello};

/// A box's whole request head must arrive within this.
pub const HEAD_TIMEOUT: Duration = Duration::from_secs(30);
/// A connection with nothing read either way for this long is closed. A model's answer can take
/// minutes before its first byte.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(600);

/// The session a box's ticket was issued for, and its project's allowlist.
#[derive(Debug)]
pub struct Session {
    pub run: String,
    pub step: String,
    pub repo: String,
    /// Unix seconds: the ticket's, after which the box's socket takes nothing more.
    pub expires_at: u64,
    pub allowlist: Arc<Allowlist>,
}

impl Session {
    pub fn expired(&self) -> bool {
        now() >= self.expires_at
    }
}

/// How long a read or a write may wait: the idle limit, or less when the ticket ends sooner, to
/// the millisecond. (A socket takes no zero timeout; an operation that starts after the ticket's
/// end is refused before it reaches the socket.)
fn time_limit(expires_at: u64) -> Duration {
    let end = UNIX_EPOCH + Duration::from_secs(expires_at);
    let left = end
        .duration_since(SystemTime::now())
        .unwrap_or(Duration::ZERO);
    IDLE_TIMEOUT.min(left).max(Duration::from_millis(1))
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(u64::MAX)
}

pub struct Proxy {
    pub net: Arc<dyn Net>,
    pub log: Arc<dyn Log>,
}

/// What became of one request, for the log.
struct Outcome<'a> {
    kind: &'a str,
    host: Option<&'a str>,
    port: Option<u16>,
    route: Option<&'a str>,
}

const NONE: Outcome<'static> = Outcome {
    kind: "refused",
    host: None,
    port: None,
    route: None,
};

impl Proxy {
    /// Serves one connection from the box `session` names, then closes it.
    pub fn serve(&self, conn: Box<dyn Conn>, session: &Session) {
        let Ok(mut out) = conn.clone_conn() else {
            return;
        };
        // The whole head within HEAD_TIMEOUT, and none of it after the ticket's end: each read
        // waits only what is left of the two.
        let mut reading = Input::new(Timed {
            inner: conn,
            // A ticket that has ended already still gets its refusal, after the head.
            expires_at: if session.expired() {
                now() + HEAD_TIMEOUT.as_secs()
            } else {
                (now() + HEAD_TIMEOUT.as_secs()).min(session.expires_at)
            },
            limit: Half::limit,
        });
        let head = reading.read_head();
        let (timed, early) = reading.into_parts();
        let input = Input::with_buffered(timed.inner, early);
        let head = match head {
            Ok(head) => head,
            Err(HeadError::Closed | HeadError::Io(_)) => return,
            Err(HeadError::TooLong) => {
                self.refuse(&mut out, session, &NONE, 431, "the head is too long");
                return;
            }
            Err(HeadError::Malformed) => {
                self.refuse(&mut out, session, &NONE, 400, "a malformed request");
                return;
            }
        };
        if session.expired() {
            self.refuse(
                &mut out,
                session,
                &NONE,
                403,
                "the box's proxy ticket has expired",
            );
            return;
        }
        let req = match Request::parse(&head) {
            Ok(req) => req,
            Err(why) => {
                self.refuse(&mut out, session, &NONE, 400, why);
                return;
            }
        };
        if req.method == "CONNECT" {
            self.tunnel(input, out, session, &req);
        } else if let Some(rest) = req.target.strip_prefix("http://") {
            let (authority, path) = match rest.find(['/', '?']) {
                Some(i) => (&rest[..i], &rest[i..]),
                None => (rest, "/"),
            };
            let path = if path.starts_with('?') {
                format!("/{path}")
            } else {
                path.to_owned()
            };
            self.plain(input, out, session, &req, authority, &path);
        } else {
            self.refuse(
                &mut out,
                session,
                &NONE,
                400,
                "send requests through the proxy: CONNECT for https, or a route's http:// address",
            );
        }
    }

    fn refuse(
        &self,
        out: &mut Box<dyn Conn>,
        s: &Session,
        o: &Outcome<'_>,
        status: u16,
        why: &str,
    ) {
        self.log_deny(s, o, why);
        let reason = match status {
            400 => "Bad Request",
            403 => "Forbidden",
            431 => "Request Header Fields Too Large",
            502 => "Bad Gateway",
            _ => "Service Unavailable",
        };
        let _ = out.write_all(&http::answer(
            status,
            reason,
            &format!("loop-proxy: {why}\n"),
        ));
    }

    /// Writes the line for an allowed request first: a request whose line can't be written
    /// reaches nothing.
    fn log_deny(&self, s: &Session, o: &Outcome<'_>, why: &str) {
        let _ = self.log.write(&Entry {
            run: &s.run,
            step: &s.step,
            repo: &s.repo,
            kind: o.kind,
            host: o.host,
            port: o.port,
            route: o.route,
            decision: "deny",
            reason: why,
        });
    }

    fn allow(&self, out: &mut Box<dyn Conn>, s: &Session, o: &Outcome<'_>) -> bool {
        let written = self.log.write(&Entry {
            run: &s.run,
            step: &s.step,
            repo: &s.repo,
            kind: o.kind,
            host: o.host,
            port: o.port,
            route: o.route,
            decision: "allow",
            reason: "on the project's allowlist",
        });
        if written.is_err() {
            let _ = out.write_all(&http::answer(
                503,
                "Service Unavailable",
                "loop-proxy: can't log the request\n",
            ));
            return false;
        }
        true
    }

    fn tunnel(
        &self,
        input: Input<Box<dyn Conn>>,
        mut out: Box<dyn Conn>,
        s: &Session,
        req: &Request,
    ) {
        let parsed = if req.target.contains(':') {
            addr::authority(&req.target, 443)
        } else {
            Err("CONNECT names a host and a port")
        };
        let (host, port) = match parsed {
            Ok(found) => found,
            Err(why) => {
                self.refuse(&mut out, s, &NONE, 400, why);
                return;
            }
        };
        let o = Outcome {
            kind: "tunnel",
            host: Some(&host),
            port: Some(port),
            route: None,
        };
        if !s.allowlist.allows_host(&host, port) {
            self.refuse(
                &mut out,
                s,
                &o,
                403,
                "the host isn't on the project's allowlist",
            );
            return;
        }
        // Resolved and checked, then logged, then connected: nothing is reached unlogged.
        let addrs = match net::resolve_public(self.net.as_ref(), &host, port) {
            Ok(addrs) => addrs,
            Err(e) => {
                self.refuse(&mut out, s, &o, 502, dial_reason(&e));
                return;
            }
        };
        if !self.allow(&mut out, s, &o) {
            return;
        }
        let upstream = match net::connect(self.net.as_ref(), &addrs, port) {
            Ok(upstream) => upstream,
            Err(e) => {
                self.refuse(&mut out, s, &o, 502, dial_reason(&e));
                return;
            }
        };
        // A connect can take seconds: the ticket may have ended meanwhile.
        if s.expired() {
            self.refuse(&mut out, s, &o, 403, "the box's proxy ticket has expired");
            return;
        }
        out.limit(time_limit(s.expires_at));
        if out
            .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
            .is_err()
        {
            return;
        }
        let (mut boxed, mut first) = input.into_parts();
        // Only TLS, and only for the host the CONNECT named: the ClientHello's server name, sent
        // in the clear, must be that host, so the tunnel can't be turned to another server at
        // the allowed name's address. Read within the head's time, and none of it past the
        // ticket's end.
        let hello_by = (now() + HEAD_TIMEOUT.as_secs()).min(s.expires_at);
        let refused = loop {
            match tls::server_name(&first) {
                Hello::Name(name) if name.eq_ignore_ascii_case(&host) => break None,
                Hello::Name(_) => break Some("the TLS server name isn't the tunnel's host"),
                Hello::NoName => break Some("the TLS hello names no server"),
                Hello::Hidden => break Some("the TLS hello hides the server it is for"),
                Hello::NotTls => break Some("a tunnel carries only TLS"),
                Hello::More => {}
            }
            if first.len() >= tls::MAX_HELLO {
                break Some("the TLS hello is too long");
            }
            if now() >= hello_by {
                break Some("no TLS hello in time");
            }
            boxed.limit(time_limit(hello_by));
            let mut buf = [0u8; 8192];
            match boxed.read(&mut buf) {
                Ok(0) => break Some("the box ended the tunnel before its TLS hello"),
                Err(_) => break Some("no TLS hello in time"),
                Ok(n) => first.extend_from_slice(&buf[..n]),
            }
        };
        if let Some(why) = refused {
            // The box has its 200: the tunnel just ends, and the log says why.
            self.log_deny(s, &o, why);
            boxed.close();
            out.close();
            upstream.close();
            return;
        }
        pipe(boxed, upstream, first, s.expires_at);
    }

    fn plain(
        &self,
        input: Input<Box<dyn Conn>>,
        mut out: Box<dyn Conn>,
        s: &Session,
        req: &Request,
        authority: &str,
        path: &str,
    ) {
        if let Some(Ok((host, port))) = route_host(authority) {
            let o = Outcome {
                kind: "route",
                host: Some(&host),
                port: Some(port),
                route: None,
            };
            let name = &host[..host.len() - ROUTE_DOMAIN.len()];
            let Some(route) = s.allowlist.routes.get(name).filter(|_| port == 80) else {
                self.refuse(
                    &mut out,
                    s,
                    &o,
                    403,
                    "the route isn't on the project's allowlist",
                );
                return;
            };
            self.route(input, out, s, req, route, path);
            return;
        }
        if let Some(mcp) = &s.allowlist.mcp
            && let Some((ip, port)) = ip_authority(authority)
            && ip == mcp.ip
            && port == mcp.port
        {
            let host = ip_text(ip, port);
            let o = Outcome {
                kind: "mcp",
                host: Some(&host),
                port: Some(port),
                route: None,
            };
            if !mcp.allows_path(path) || !clean_path(path) {
                self.refuse(
                    &mut out,
                    s,
                    &o,
                    403,
                    "only V3 Studio's MCP endpoint is allowed there",
                );
                return;
            }
            let framing = match checked_request(req) {
                Ok(f) => f,
                Err(why) => {
                    self.refuse(&mut out, s, &o, 400, why);
                    return;
                }
            };
            if !self.allow(&mut out, s, &o) {
                return;
            }
            let upstream = match net::dial_loopback(self.net.as_ref(), ip, port) {
                Ok(tcp) => Upstream::Plain(tcp),
                Err(e) => {
                    self.refuse(&mut out, s, &o, 502, dial_reason(&e));
                    return;
                }
            };
            let _ = forward(
                input,
                &mut out,
                req,
                framing,
                upstream,
                &host,
                path,
                Auth::Box,
                s.expires_at,
            );
            return;
        }
        let host = addr::authority(authority, 80).ok();
        let o = Outcome {
            kind: "refused",
            host: host.as_ref().map(|(h, _)| h.as_str()),
            port: host.as_ref().map(|(_, p)| *p),
            route: None,
        };
        self.refuse(
            &mut out,
            s,
            &o,
            403,
            "plain http goes only to a route or V3 Studio's MCP endpoint; use https",
        );
    }

    fn route(
        &self,
        input: Input<Box<dyn Conn>>,
        mut out: Box<dyn Conn>,
        s: &Session,
        req: &Request,
        route: &Route,
        path: &str,
    ) {
        let up = &route.upstream;
        let host_text = match &up.host {
            UpstreamHost::Name(name) => name.clone(),
            UpstreamHost::Loopback(ip) => ip_text(*ip, up.port),
        };
        let o = Outcome {
            kind: "route",
            host: Some(&host_text),
            port: Some(up.port),
            route: Some(&route.name),
        };
        if !clean_path(path) {
            self.refuse(
                &mut out,
                s,
                &o,
                400,
                "a path with . or .. segments or escaped dots or slashes",
            );
            return;
        }
        let framing = match checked_request(req) {
            Ok(f) => f,
            Err(why) => {
                self.refuse(&mut out, s, &o, 400, why);
                return;
            }
        };
        // Resolved and checked, then logged, then connected: nothing is reached unlogged.
        let addrs = match &up.host {
            UpstreamHost::Name(name) => match net::resolve_public(self.net.as_ref(), name, up.port)
            {
                Ok(addrs) => addrs,
                Err(e) => {
                    self.refuse(&mut out, s, &o, 502, dial_reason(&e));
                    return;
                }
            },
            UpstreamHost::Loopback(ip) => vec![std::net::SocketAddr::new(*ip, up.port)],
        };
        if !self.allow(&mut out, s, &o) {
            return;
        }
        let tcp = match net::connect(self.net.as_ref(), &addrs, up.port) {
            Ok(tcp) => tcp,
            Err(e) => {
                self.refuse(&mut out, s, &o, 502, dial_reason(&e));
                return;
            }
        };
        let upstream = if up.tls {
            // The config takes TLS only to a host name.
            let UpstreamHost::Name(name) = &up.host else {
                self.refuse(&mut out, s, &o, 502, "TLS needs a host name");
                return;
            };
            // No handshake step waits past the ticket's end, or starts after it; `forward`
            // checks it again once the handshake is done.
            let each_step = |tcp: &TcpStream| {
                if s.expired() {
                    return Err(io::Error::new(io::ErrorKind::TimedOut, "the ticket ended"));
                }
                tcp.limit(time_limit(s.expires_at));
                Ok(())
            };
            match Upstream::tls(self.net.as_ref(), name, tcp, each_step) {
                Ok(u) => u,
                Err(_) => {
                    self.refuse(&mut out, s, &o, 502, "can't start TLS to the route's host");
                    return;
                }
            }
        } else {
            Upstream::Plain(tcp)
        };
        let host_header = host_header(up);
        let full_path = format!("{}{}", up.base_path, path);
        if let Err(Cut::Quoted) = forward(
            input,
            &mut out,
            req,
            framing,
            upstream,
            &host_header,
            &full_path,
            Auth::Route(route.credential.as_ref()),
            s.expires_at,
        ) {
            let _ = self.log.write(&Entry {
                run: &s.run,
                step: &s.step,
                repo: &s.repo,
                kind: "route",
                host: Some(&host_text),
                port: Some(up.port),
                route: Some(&route.name),
                decision: "cut",
                reason: "the answer quoted the route's credential, so the box got none of what followed",
            });
        }
    }
}

fn dial_reason(e: &DialError) -> &'static str {
    match e {
        DialError::NotPublic => {
            "the host resolves to this machine or an address off the public internet"
        }
        DialError::NoAddress => "the host doesn't resolve",
        DialError::Failed => "can't connect to the host",
    }
}

/// The Host header for a route's host: its name, with the port unless it's the scheme's own.
fn host_header(up: &config::Upstream) -> String {
    match (&up.host, up.tls, up.port) {
        (UpstreamHost::Name(n), true, 443) | (UpstreamHost::Name(n), false, 80) => n.clone(),
        (UpstreamHost::Name(n), _, port) => format!("{n}:{port}"),
        (UpstreamHost::Loopback(ip), _, port) => ip_text(*ip, port),
    }
}

/// `<route>.loop.internal[:port]`, the reserved names routes go by.
fn route_host(authority: &str) -> Option<Result<(String, u16), &'static str>> {
    let found = addr::authority(authority, 80);
    match &found {
        Ok((host, _)) if host.ends_with(ROUTE_DOMAIN) && host.len() > ROUTE_DOMAIN.len() => {
            let name = &host[..host.len() - ROUTE_DOMAIN.len()];
            (!name.contains('.')).then_some(found)
        }
        _ => None,
    }
}

/// `IP:port` or `[IPv6]:port`, as V3 Studio's MCP address is written.
fn ip_authority(authority: &str) -> Option<(IpAddr, u16)> {
    let (ip, port) = match authority.strip_prefix('[') {
        Some(rest) => rest.split_once("]:")?,
        None => authority.rsplit_once(':')?,
    };
    if !port.bytes().all(|b| b.is_ascii_digit()) || port.is_empty() || port.len() > 5 {
        return None;
    }
    Some((ip.parse().ok()?, port.parse().ok()?))
}

fn ip_text(ip: IpAddr, port: u16) -> String {
    match ip {
        IpAddr::V4(v4) => format!("{v4}:{port}"),
        IpAddr::V6(v6) => format!("[{v6}]:{port}"),
    }
}

/// A path the upstream can't read as another: no `.` or `..` segment, no escaped dot, slash or
/// backslash, and no backslash.
fn clean_path(path: &str) -> bool {
    let only_path = path.split('?').next().unwrap_or_default();
    let lower = only_path.to_ascii_lowercase();
    only_path.starts_with('/')
        && !only_path.contains('\\')
        && !lower.contains("%2e")
        && !lower.contains("%2f")
        && !lower.contains("%5c")
        && !only_path.split('/').any(|seg| seg == "." || seg == "..")
}

enum Cut {
    /// The answer quoted the credential the proxy added.
    Quoted,
    Failed,
}

/// What a request must be before its host is even dialled: framed one way, and no upgrade.
fn checked_request(req: &Request) -> Result<Framing, &'static str> {
    let framing = http::framing(req)?;
    if req.has("upgrade") {
        return Err("no protocol upgrades");
    }
    Ok(framing)
}

/// Whose credentials a request carries on to its host.
#[derive(Clone, Copy)]
enum Auth<'a> {
    /// V3 Studio's MCP endpoint: the box's own, which V3 Studio gave it.
    Box,
    /// A route: never the box's, and the route's own if it has one.
    Route(Option<&'a Credential>),
}

/// Sends `req` to `upstream` with the proxy's own framing and, on a route, the route's
/// credential in place of any of the box's, and passes the answer back. The answer is cut the
/// moment it quotes the credential.
#[allow(clippy::too_many_arguments)]
fn forward(
    input: Input<Box<dyn Conn>>,
    out: &mut Box<dyn Conn>,
    req: &Request,
    framing: Framing,
    upstream: Upstream,
    host_header: &str,
    path: &str,
    auth: Auth<'_>,
    expires_at: u64,
) -> Result<(), Cut> {
    let credential = match auth {
        Auth::Box => None,
        Auth::Route(credential) => credential,
    };
    let named = http::connection_named(req.headers.iter().map(|(n, v)| (n.as_str(), v.as_slice())));
    let mut head = Vec::with_capacity(4096);
    head.extend_from_slice(req.method.as_bytes());
    head.push(b' ');
    head.extend_from_slice(path.as_bytes());
    head.extend_from_slice(b" HTTP/1.1\r\nhost: ");
    head.extend_from_slice(host_header.as_bytes());
    head.extend_from_slice(b"\r\n");
    for (name, value) in &req.headers {
        let own = matches!(
            name.as_str(),
            "host" | "content-length" | "transfer-encoding" | "accept-encoding" | "expect"
        );
        let replaced = matches!(auth, Auth::Route(_))
            && (name == "authorization"
                || name == "x-api-key"
                || credential.is_some_and(|c| *name == c.header));
        if own || replaced || http::HOP_BY_HOP.contains(&name.as_str()) || named.contains(name) {
            continue;
        }
        head.extend_from_slice(name.as_bytes());
        head.extend_from_slice(b": ");
        head.extend_from_slice(value);
        head.extend_from_slice(b"\r\n");
    }
    if let Some(c) = credential {
        head.extend_from_slice(c.header.as_bytes());
        head.extend_from_slice(b": ");
        head.extend_from_slice(c.value.expose());
        head.extend_from_slice(b"\r\n");
    }
    // An answer the proxy can read, so it can tell if it quotes the credential.
    head.extend_from_slice(b"accept-encoding: identity\r\n");
    match framing {
        Framing::None => {}
        Framing::Length(n) => head.extend_from_slice(format!("content-length: {n}\r\n").as_bytes()),
        Framing::Chunked => head.extend_from_slice(b"transfer-encoding: chunked\r\n"),
    }
    head.extend_from_slice(b"connection: close\r\n\r\n");

    // A connect or a TLS handshake (finished in `Upstream::tls`) can take seconds: no credential
    // goes out once the ticket has ended.
    if now() >= expires_at {
        wipe(&mut head);
        let _ = out.write_all(&http::answer(
            403,
            "Forbidden",
            "loop-proxy: the box's proxy ticket has expired\n",
        ));
        return Err(Cut::Failed);
    }
    // Written now, not buffered: a buffer flushed later, or as it's dropped, could send the
    // credential after the ticket ends. No write to the host waits past the ticket's end, and
    // none starts after it.
    let mut upstream = Timed {
        inner: upstream,
        expires_at,
        limit: limit_upstream,
    };
    let sent = upstream.write_all(&head).and_then(|()| upstream.flush());
    wipe(&mut head);
    if sent.is_err() {
        let _ = out.write_all(&http::answer(
            502,
            "Bad Gateway",
            "loop-proxy: the host closed the connection\n",
        ));
        return Err(Cut::Failed);
    }
    // The body can take as long as the box needs between reads, up to the idle limit, but no
    // read waits past the ticket's end, and none starts after it.
    let (conn, early) = input.into_parts();
    let mut body = Input::with_buffered(
        Timed {
            inner: conn,
            expires_at,
            limit: Half::limit,
        },
        early,
    );
    // The proxy takes the body's framing on itself, so it meets the box's `Expect:
    // 100-continue` itself too: the host is never asked to.
    if !matches!(framing, Framing::None)
        && req
            .all("expect")
            .any(|v| v.trim_ascii().eq_ignore_ascii_case(b"100-continue"))
        && out.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").is_err()
    {
        return Err(Cut::Failed);
    }
    let mut up = io::BufWriter::new(upstream);
    let copied = http::copy_body(framing, &mut body, &mut up);
    if copied.is_err() || now() >= expires_at || up.flush().is_err() {
        // What's left in the buffer is dropped, not sent.
        drop(up.into_parts());
        let _ = out.write_all(&http::answer(
            502,
            "Bad Gateway",
            "loop-proxy: the request's body didn't arrive whole\n",
        ));
        return Err(Cut::Failed);
    }
    let upstream = match up.into_inner() {
        Ok(u) => u.inner,
        Err(_) => return Err(Cut::Failed),
    };
    let secret = credential.map(Credential::secret).unwrap_or_default();
    let mut scan = Scanner::new(secret);
    let mut answer = Input::new(Timed {
        inner: upstream,
        expires_at,
        limit: limit_upstream,
    });
    let failed = |out: &mut Box<dyn Conn>, why: &str| {
        let _ = out.write_all(&http::answer(
            502,
            "Bad Gateway",
            &format!("loop-proxy: {why}\n"),
        ));
        Err(Cut::Failed)
    };
    // Interim answers (`103 Early Hints`) are read and dropped; the box gets the final one.
    let mut interim = 0;
    let response = loop {
        let Ok(head) = answer.read_head() else {
            return failed(out, "no answer from the host");
        };
        if scan.found(&head) {
            let _ = out.write_all(&http::answer(
                502,
                "Bad Gateway",
                "loop-proxy: the host's answer was withheld\n",
            ));
            return Err(Cut::Quoted);
        }
        match http::response(&head, req.method == "HEAD") {
            Ok(r) if r.code == 101 => return failed(out, "no protocol upgrades"),
            Ok(r) if r.code < 200 && interim < 8 => interim += 1,
            Ok(r) if r.code >= 200 => break r,
            _ => return failed(out, "a malformed answer"),
        }
    };
    // The proxy reads what the box will: a body in a coding it can't read could hide the
    // credential, so a route's answer must come as it was asked for, uncompressed.
    if credential.is_some() && response.encoded {
        return failed(
            out,
            "the host's answer was compressed, which a route doesn't pass on",
        );
    }
    // Nor does a write to the box: one it stops reading ends with the ticket.
    let mut to_box = Timed {
        inner: &mut *out,
        expires_at,
        limit: |out: &&mut Box<dyn Conn>, d| out.limit(d),
    };
    if to_box.write_all(&response.head).is_err() {
        return Err(Cut::Failed);
    }
    // The last bytes of each piece wait for the next: a quote of the credential that starts in
    // one piece and ends in the next is withheld whole, its start included.
    let mut quoted = false;
    let mut held = Vec::new();
    let copied = http::copy_response_body(response.body, &mut answer, |piece| {
        if now() >= expires_at {
            return Err(io::Error::other("the ticket ended"));
        }
        if scan.found(piece) {
            quoted = true;
            return Err(io::Error::other("quoted"));
        }
        held.extend_from_slice(piece);
        let ready = held.len().saturating_sub(scan.holds_back());
        to_box.write_all(&held[..ready])?;
        held.drain(..ready);
        Ok(())
    });
    if quoted {
        wipe(&mut held);
        return Err(Cut::Quoted);
    }
    // The answer ended whole: what was held back quotes too little of the credential to matter.
    let sent = copied.and_then(|()| to_box.write_all(&held));
    wipe(&mut held);
    sent.map_err(|_| Cut::Failed)
}

/// A stream whose every read or write waits no longer than the idle limit or what is left of the
/// ticket, whichever is less, and none starts once the ticket has ended.
struct Timed<R> {
    inner: R,
    expires_at: u64,
    /// Sets the stream's timeouts.
    limit: fn(&R, Duration),
}

impl<R> Timed<R> {
    fn ready(&self) -> io::Result<()> {
        if now() >= self.expires_at {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "the ticket ended"));
        }
        (self.limit)(&self.inner, time_limit(self.expires_at));
        Ok(())
    }
}

impl<W: Write> Write for Timed<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.ready()?;
        self.inner.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.ready()?;
        self.inner.flush()
    }
}

/// Sets both timeouts of a route's connection to its host.
fn limit_upstream(upstream: &Upstream, limit: Duration) {
    upstream.tcp().limit(limit);
}

impl<R: Read> Read for Timed<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.ready()?;
        self.inner.read(buf)
    }
}

/// Copies each way, `early` (what the box sent after its CONNECT) first, until both sides end,
/// either fails or is idle too long, or the ticket expires.
fn pipe(boxed: Box<dyn Conn>, upstream: TcpStream, early: Vec<u8>, expires_at: u64) {
    let (Ok(boxed_w), Ok(up_r)) = (boxed.clone_conn(), upstream.try_clone()) else {
        return;
    };
    // A read waits no longer than the ticket lasts, so a quiet tunnel ends with it too.
    boxed.limit(time_limit(expires_at));
    upstream.limit(time_limit(expires_at));
    let up_w = upstream;
    // A thread that can't be made ends the tunnel, not the proxy.
    let Ok(outward) = std::thread::Builder::new().spawn(move || {
        copy_until(boxed, up_w, &early, expires_at);
    }) else {
        boxed_w.close();
        up_r.close();
        return;
    };
    copy_until(up_r, boxed_w, &[], expires_at);
    let _ = outward.join();
}

trait Half: Read + Write {
    fn close(&self);
    /// Ends this side's sending; its reading goes on.
    fn finish(&self);
    /// Sets how long a read or a write may wait.
    fn limit(&self, limit: Duration);
}

impl Half for Box<dyn Conn> {
    fn close(&self) {
        self.as_ref().shutdown(Shutdown::Both);
    }
    fn finish(&self) {
        self.as_ref().shutdown(Shutdown::Write);
    }
    fn limit(&self, limit: Duration) {
        let _ = self.set_timeouts(Some(limit), Some(limit));
    }
}

impl Half for TcpStream {
    fn close(&self) {
        let _ = TcpStream::shutdown(self, Shutdown::Both);
    }
    fn finish(&self) {
        let _ = TcpStream::shutdown(self, Shutdown::Write);
    }
    fn limit(&self, limit: Duration) {
        let _ = self.set_read_timeout(Some(limit));
        let _ = self.set_write_timeout(Some(limit));
    }
}

/// Copies one way: `first`, then what `from` sends. A side that ends its sending is passed on as
/// just that, so the other way still carries the answer; a failure, the idle limit or the
/// ticket's end ends both ways.
fn copy_until(mut from: impl Half, mut to: impl Half, first: &[u8], expires_at: u64) {
    // Each read or write waits no longer than the ticket has left, and none starts after it, so
    // a quiet or stalled tunnel ends with it.
    let mut buf = vec![0u8; 16 * 1024];
    let mut ok = first.is_empty() || {
        to.limit(time_limit(expires_at));
        now() < expires_at && to.write_all(first).is_ok()
    };
    while ok && now() < expires_at {
        from.limit(time_limit(expires_at));
        match from.read(&mut buf) {
            Ok(0) => {
                to.finish();
                return;
            }
            Ok(n) => {
                to.limit(time_limit(expires_at));
                ok = now() < expires_at && to.write_all(&buf[..n]).is_ok();
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => ok = false,
        }
    }
    // Either side failing ends both: the other thread's read returns at once.
    from.close();
    to.close();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_route_and_mcp_addresses() {
        assert_eq!(
            route_host("anthropic.loop.internal").unwrap().unwrap(),
            ("anthropic.loop.internal".into(), 80)
        );
        assert!(route_host("a.b.loop.internal").is_none());
        assert!(route_host("loop.internal").is_none());
        assert!(route_host("github.com").is_none());
        assert_eq!(
            ip_authority("127.0.0.1:3773"),
            Some(("127.0.0.1".parse().unwrap(), 3773))
        );
        assert_eq!(
            ip_authority("[::1]:3773"),
            Some(("::1".parse().unwrap(), 3773))
        );
        assert_eq!(ip_authority("localhost:3773"), None);
        assert_eq!(ip_authority("127.0.0.1:+1"), None);
    }

    #[test]
    fn names_the_port_in_the_host_header_unless_it_is_the_scheme_s_own() {
        let up = |host: UpstreamHost, port| config::Upstream {
            tls: matches!(host, UpstreamHost::Name(_)),
            host,
            port,
            base_path: String::new(),
        };
        let name = || UpstreamHost::Name("api.example.com".into());
        assert_eq!(host_header(&up(name(), 443)), "api.example.com");
        assert_eq!(host_header(&up(name(), 8443)), "api.example.com:8443");
        assert_eq!(
            host_header(&up(
                UpstreamHost::Loopback("127.0.0.1".parse().unwrap()),
                8080
            )),
            "127.0.0.1:8080"
        );
    }

    #[test]
    fn refuses_paths_an_upstream_could_read_as_another() {
        assert!(clean_path("/mcp"));
        assert!(clean_path("/v1/messages?beta=true&x=../y"));
        for bad in [
            "/mcp/../api",
            "/mcp/%2e%2e/api",
            "/mcp/%2E./api",
            "/mcp%2fx",
            "/mcp\\..\\x",
            "mcp",
            "/./mcp",
        ] {
            assert!(!clean_path(bad), "{bad}");
        }
    }
}
