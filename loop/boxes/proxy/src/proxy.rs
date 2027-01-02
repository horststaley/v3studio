//! One box's connection: a request on a route, which the proxy sends on to the route's host
//! itself, or a request to V3 Studio's MCP endpoint, or a dispatcher's CONNECT to a site its
//! owner allows. Anything else, any other session's CONNECT among it, is refused.

use std::io::{self, Read, Write};
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::addr;
use crate::config::{Allowlist, Credential, LOCAL_DOMAIN, ROUTE_DOMAIN, Route, UpstreamHost};
use crate::http::{self, Body, Framing, HeadError, Input, Request};
use crate::links::{Links, Rewriter};
use crate::log::{Entry, Log, Unwritten};
use crate::net::{self, Conn, DialError, Net, Upstream};
use crate::secret::{Scanner, Secret, base64, wipe};
use crate::sites::{self, Held, Standing, Tunnel};
use crate::usage::{self, Charge, Reader};
use crate::warden::{Sites, Spending};

/// A box's whole request head must arrive within this.
pub const HEAD_TIMEOUT: Duration = Duration::from_secs(30);
/// A connection with nothing read either way for this long is closed. A model's answer can take
/// minutes before its first byte.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(600);

/// Most a read or a write waits before it looks again at when its session ends: a renewal moves
/// the end later, and a refusal or the box's exit ends it at once.
pub(crate) const SLICE: Duration = Duration::from_secs(1);

/// The session a box's ticket was issued for, its project's allowlist, and its GitHub token. Its
/// end moves with each renewal, never past its deadline, and is now once it has ended.
#[derive(Debug)]
pub struct Session {
    pub run: String,
    pub step: String,
    pub repo: String,
    pub allowlist: Arc<Allowlist>,
    /// Unix seconds: the box's time limit, which no renewal passes.
    pub deadline: u64,
    /// The lists a dispatcher's tunnels are opened by. None for every other session, which opens
    /// no tunnel.
    pub sites: Option<Held>,
    /// Unix seconds: the current grant's end, after which the box's socket takes nothing more.
    end: AtomicU64,
    /// The session's GitHub token, shared with each request that carries it.
    token: Mutex<Arc<Secret>>,
}

impl Session {
    /// A session whose grant ends at `expires_at`, or at its `deadline` if that's sooner.
    pub fn new(
        run: String,
        step: String,
        repo: String,
        allowlist: Arc<Allowlist>,
        expires_at: u64,
        deadline: u64,
        token: Secret,
    ) -> Session {
        Session {
            run,
            step,
            repo,
            allowlist,
            deadline,
            sites: None,
            end: AtomicU64::new(expires_at.min(deadline)),
            token: Mutex::new(Arc::new(token)),
        }
    }

    /// Unix seconds: when the session's access ends, as it stands.
    pub fn end(&self) -> u64 {
        self.end.load(Ordering::SeqCst)
    }

    pub fn expired(&self) -> bool {
        now() >= self.end()
    }

    /// Takes a renewal: `token`, until `expires_at` or the deadline, sooner than the grant it
    /// replaces if the token's end is. The token it replaces is returned, still shared with any
    /// request that carries it. A session that has ended stays ended and takes no token: None,
    /// and `token` is dropped, to be revoked with the session's end.
    pub fn renew(&self, token: Secret, expires_at: u64) -> Option<Arc<Secret>> {
        let mut held = self.token.lock().unwrap_or_else(|e| e.into_inner());
        let until = expires_at.min(self.deadline);
        self.end
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |end| {
                (end > now()).then_some(until)
            })
            .ok()?;
        Some(std::mem::replace(&mut *held, Arc::new(token)))
    }

    /// Ends the session now: every read and write through it stops within `SLICE`.
    pub fn finish(&self) {
        self.end.store(0, Ordering::SeqCst);
    }

    /// The session's token as it stands, for one request to hold while it lasts.
    pub fn token(&self) -> Arc<Secret> {
        Arc::clone(&self.token.lock().unwrap_or_else(|e| e.into_inner()))
    }
}

/// When a read or write must stop: the session's end, as it moves, or a fixed one, whichever is
/// sooner.
#[derive(Clone, Copy)]
struct Until<'a> {
    session: Option<&'a Session>,
    at: u64,
}

impl<'a> Until<'a> {
    fn session(session: &'a Session) -> Self {
        Until {
            session: Some(session),
            at: u64::MAX,
        }
    }

    /// At `at`, whatever becomes of any session.
    fn fixed(at: u64) -> Self {
        Until { session: None, at }
    }

    /// The session's end, or `at` if that's sooner.
    fn sooner(self, at: u64) -> Self {
        Until {
            session: self.session,
            at: self.at.min(at),
        }
    }

    fn at(&self) -> u64 {
        self.session.map_or(self.at, |s| s.end().min(self.at))
    }

    fn passed(&self) -> bool {
        now() >= self.at()
    }
}

/// How long a read or a write may wait: the idle limit, or less when the session ends sooner, to
/// the millisecond. (A socket takes no zero timeout; an operation that starts after the session's
/// end is refused before it reaches the socket.)
fn time_limit(expires_at: u64) -> Duration {
    // An end past what SystemTime holds is further off than the idle limit.
    let left = UNIX_EPOCH
        .checked_add(Duration::from_secs(expires_at))
        .map_or(IDLE_TIMEOUT, |end| {
            end.duration_since(SystemTime::now())
                .unwrap_or(Duration::ZERO)
        });
    IDLE_TIMEOUT.min(left).max(Duration::from_millis(1))
}

/// Why a request is refused once the box's session is over.
const ENDED: &str = "the box's session has ended or expired";
/// Logged for a request allowed whose session ended as its host was dialled or its TLS begun.
const ENDED_ON_THE_WAY: &str =
    "the box's session ended as the host was reached, so the request carried nothing";

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(u64::MAX)
}

pub struct Proxy {
    pub net: Arc<dyn Net>,
    pub log: Arc<dyn Log>,
    /// The warden's ledger, which a model route's every request reserves from first.
    pub spending: Arc<dyn Spending>,
    /// The warden's lists of the sites a dispatcher's box may reach.
    pub sites: Arc<dyn Sites>,
    /// The config's `own_addresses`, which no tunnel goes to.
    pub own_addresses: Vec<IpAddr>,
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
        // The whole head within HEAD_TIMEOUT, and none of it after the session's end: each read
        // waits only what is left of the two.
        let head_by = now().saturating_add(HEAD_TIMEOUT.as_secs());
        let mut reading = Input::new(Timed {
            inner: conn,
            // A session that has ended already, as a connection is taken while it ends, still
            // gets its refusal if its head comes within a second or so, and is closed if not.
            // `now` is in whole seconds, so two of them are one at least.
            until: if session.expired() {
                Until::fixed(head_by.min(now().saturating_add(2)))
            } else {
                Until::session(session).sooner(head_by)
            },
            limit: |c, d| limit_conn(c.as_ref(), d),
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
            self.refuse(&mut out, session, &NONE, 403, ENDED);
            return;
        }
        let req = match Request::parse(&head) {
            Ok(req) => req,
            Err(why) => {
                self.refuse(&mut out, session, &NONE, 400, why);
                return;
            }
        };
        if req.method == "CONNECT"
            && let Some(held) = &session.sites
        {
            self.tunnel(input, out, session, held, &req.target);
        } else if req.method == "CONNECT" {
            let asked = addr::authority(&req.target, 443).ok();
            let o = Outcome {
                kind: "connect",
                host: asked.as_ref().map(|(h, _)| h.as_str()),
                port: asked.as_ref().map(|(_, p)| *p),
                route: None,
            };
            self.refuse(
                &mut out,
                session,
                &o,
                403,
                "the proxy makes every connection itself: no CONNECT; use a route's http:// address",
            );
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
                "send requests through the proxy, to a route's http:// address",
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
            // A client often shows a refused CONNECT's status line alone.
            _ if s.sites.is_some() && o.kind == "connect" => why,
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
    /// Writes the log's line for a request of `s`'s box.
    fn record(
        &self,
        s: &Session,
        o: &Outcome<'_>,
        decision: &str,
        reason: &str,
    ) -> Result<(), Unwritten> {
        self.log.write(&Entry {
            run: &s.run,
            step: &s.step,
            repo: &s.repo,
            kind: o.kind,
            host: o.host,
            port: o.port,
            route: o.route,
            decision,
            reason,
        })
    }

    fn log_deny(&self, s: &Session, o: &Outcome<'_>, why: &str) {
        let _ = self.record(s, o, "deny", why);
    }

    fn allow(&self, out: &mut Box<dyn Conn>, s: &Session, o: &Outcome<'_>, reason: &str) -> bool {
        let written = self.record(s, o, "allow", reason);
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

    fn plain(
        &self,
        input: Input<Box<dyn Conn>>,
        mut out: Box<dyn Conn>,
        s: &Session,
        req: &Request,
        authority: &str,
        path: &str,
    ) {
        if let Some((host, port)) = route_host(authority) {
            let o = Outcome {
                kind: "route",
                host: Some(&host),
                port: Some(port),
                route: None,
            };
            let Some(route) = s.allowlist.route_for(&host).filter(|_| port == 80) else {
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
            // As on a route: a session that has ended is neither logged as allowed nor dialled.
            if s.expired() {
                self.refuse(&mut out, s, &o, 403, ENDED);
                return;
            }
            if !self.allow(&mut out, s, &o, ALLOWED) {
                return;
            }
            let upstream = match net::dial_loopback(self.net.as_ref(), ip, port) {
                Ok(tcp) => Upstream::Plain(tcp),
                Err(e) => {
                    self.refuse(&mut out, s, &o, 502, dial_reason(&e));
                    return;
                }
            };
            if let Err(Cut::Ended) = forward(
                input,
                &mut out,
                req,
                framing,
                upstream,
                &host,
                path,
                Auth::Box,
                None,
                None,
                Until::session(s),
            ) {
                let _ = self.record(s, &o, "deny", ENDED_ON_THE_WAY);
            }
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
            if s.sites.is_some() {
                "requests go only to a route or V3 Studio's MCP endpoint: use https for a site"
            } else {
                "requests go only to a route or V3 Studio's MCP endpoint"
            },
        );
    }

    /// Opens a dispatcher's tunnel to the site `target` names, if its owner allows it, and keeps
    /// it until it ends. Nothing is resolved before the lists allow the site, or dialled before
    /// they allow it still and the log has its line.
    fn tunnel(
        &self,
        input: Input<Box<dyn Conn>>,
        mut out: Box<dyn Conn>,
        s: &Session,
        held: &Held,
        target: &str,
    ) {
        let outcome = |host, port| Outcome {
            kind: "connect",
            host,
            port,
            route: None,
        };
        let (host, port) = match sites::site(target) {
            Ok(site) => site,
            Err((status, named, why)) => {
                let named = named.as_ref();
                let o = outcome(named.map(|(h, _)| h.as_str()), named.map(|(_, p)| *p));
                self.refuse(&mut out, s, &o, status, &why);
                return;
            }
        };
        let o = outcome(Some(&host), Some(port));
        let over_ssh = port == sites::SSH;
        let standing = || held.standing(&host, port, || self.sites.sites(&s.run, &s.step));
        let refusal = || match standing() {
            Standing::Allowed => None,
            Standing::Refused => Some((403, format!("the owner said no to {host}"))),
            // V3 Studio leaves a site refused over SSH alone out of the list, and doesn't say so.
            Standing::NotAsked if over_ssh => Some((
                403,
                format!(
                    "the owner hasn't allowed {host} over SSH: unless they said no to it, ask \
                     with t3_dispatch, action `site`, with `ssh` true"
                ),
            )),
            Standing::Older => Some((
                503,
                "this server can't open sites over SSH yet: it needs an update".to_owned(),
            )),
            Standing::NotAsked => Some((
                403,
                format!("the owner hasn't allowed {host}: ask with t3_dispatch, action `site`"),
            )),
            Standing::Unreadable => Some((
                503,
                "can't read which sites are allowed just now: try again later".to_owned(),
            )),
        };
        if let Some((status, why)) = refusal() {
            self.refuse(&mut out, s, &o, status, &why);
            return;
        }
        let addrs = match net::resolve_public_until(&self.net, &host, port, SLICE, &|| s.expired())
        {
            Some(found) => found.and_then(|addrs| {
                let networks = self.net.networks().map_err(|_| DialError::Failed)?;
                let near = |ip| sites::near(ip, &self.own_addresses, &networks);
                match addrs.iter().any(|a| near(a.ip())) {
                    true => Err(DialError::NotPublic),
                    false => Ok(addrs),
                }
            }),
            None => {
                self.refuse(&mut out, s, &o, 403, ENDED);
                return;
            }
        };
        let addrs = match addrs {
            Ok(addrs) => addrs,
            Err(e) => {
                let status = if e == DialError::NotPublic { 403 } else { 502 };
                self.refuse(&mut out, s, &o, status, dial_reason(&e));
                return;
            }
        };
        // The session can end while the lists are asked for, so it is looked at after them too.
        let closed = || {
            let refused = if s.expired() { None } else { refusal() };
            if s.expired() {
                Some((403, ENDED.to_owned()))
            } else {
                refused
            }
        };
        // The owner may have refused the site while its name was looked up.
        if let Some((status, why)) = closed() {
            self.refuse(&mut out, s, &o, status, &why);
            return;
        }
        // The box alone is told of what fails from here: the log has its line, or can't take one.
        let tell = |out: &mut Box<dyn Conn>, status, why: &str| {
            let _ = out.write_all(&http::answer(status, why, &format!("loop-proxy: {why}\n")));
        };
        let reason = match over_ssh {
            true => "a site the owner allows over SSH",
            false => "a site the owner allows",
        };
        if self.record(s, &o, "allow", reason).is_err() {
            tell(&mut out, 503, "can't log the request");
            return;
        }
        // An address can take seconds to fail: each is dialled only if the site is allowed still.
        let stop = || closed().is_some();
        let far = net::connect(self.net.as_ref(), &addrs, port, &stop);
        // The session may have ended, or the owner refused the site, as it was reached.
        let far = match (closed(), far) {
            (None, Ok(far)) => far,
            (Some((status, why)), _) => {
                tell(&mut out, status, &why);
                return;
            }
            (None, Err(e)) => {
                tell(&mut out, 502, dial_reason(&e));
                return;
            }
        };
        let _ = far.set_nodelay(true);
        let allowed = || standing() == Standing::Allowed;
        let (conn, early) = input.into_parts();
        let (from_box, to_box) =
            Tunnel::new(s, &allowed, IDLE_TIMEOUT).run(conn, &early, Box::new(far));
        let o = Outcome {
            kind: "tunnel",
            ..o
        };
        let reason = format!("ended: {from_box} bytes from the box, {to_box} to it");
        let _ = self.record(s, &o, "end", &reason);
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
        // A model API's route takes only the requests whose cost it can read.
        let metered = match &route.usage {
            None => None,
            Some(metering) => match usage::path_kind(metering.api, &req.method, path) {
                Some(kind) => Some(Reader::new(metering, kind)),
                None => {
                    self.refuse(
                        &mut out,
                        s,
                        &o,
                        403,
                        "a model API's route takes its model requests, token counts and model \
                         lists alone: the proxy can't count what anything else costs",
                    );
                    return;
                }
            },
        };
        // Resolved and checked, then logged, then connected: nothing is reached unlogged.
        // A name can take seconds to resolve: a session that ends meanwhile is waited for no
        // longer, and reserves nothing.
        let addrs = match &up.host {
            UpstreamHost::Name(name) => {
                match net::resolve_public_until(&self.net, name, up.port, SLICE, &|| s.expired()) {
                    Some(Ok(addrs)) => addrs,
                    Some(Err(e)) => {
                        self.refuse(&mut out, s, &o, 502, dial_reason(&e));
                        return;
                    }
                    None => {
                        self.refuse(&mut out, s, &o, 403, ENDED);
                        return;
                    }
                }
            }
            UpstreamHost::Loopback(ip) => vec![std::net::SocketAddr::new(*ip, up.port)],
        };
        if s.expired() {
            self.refuse(&mut out, s, &o, 403, ENDED);
            return;
        }
        let Some(mut meter) = metered else {
            self.reach(
                input, out, s, req, route, path, framing, &addrs, &o, None, ALLOWED,
            );
            return;
        };
        // Reserved before anything reaches the host, and settled whatever becomes of the
        // request, with what the answer says it cost.
        let reserve = route.usage.as_ref().map_or(0, |m| m.reserve_usd_micros);
        let reservation = match self.spending.reserve(&s.run, &s.step, reserve) {
            Ok(id) => id,
            Err(refusal) => {
                let status = if refusal.unavailable { 503 } else { 403 };
                self.refuse(&mut out, s, &o, status, &refusal.why);
                return;
            }
        };
        let reason = format!("on the project's allowlist, with reservation {reservation}");
        self.reach(
            input,
            out,
            s,
            req,
            route,
            path,
            framing,
            &addrs,
            &o,
            Some(&mut meter),
            &reason,
        );
        self.settle(s, &o, reservation, &meter.charge());
    }

    /// Reports what a model request was charged, settling its reservation, and logs it. A
    /// reservation the warden doesn't settle stays charged in full; one whose answer was lost
    /// may have been, and the warden's log, the ledger, says which.
    fn settle(&self, s: &Session, o: &Outcome<'_>, reservation: u64, charge: &Charge) {
        let settled = self.spending.settle(&s.run, &s.step, reservation, charge);
        let by = match &charge.why {
            Some(why) => format!("{} ({why})", charge.basis.name()),
            None => charge.basis.name().to_owned(),
        };
        let mut reason = format!(
            "reservation {reservation} settled: {} charged, by {by}",
            charge.usd_micros
        );
        if let Some(model) = &charge.model {
            reason.push_str(&format!(", model {model}"));
        }
        let decision = match settled {
            Ok(()) => "allow",
            Err(why) => {
                reason = format!(
                    "reservation {reservation} not shown settled ({} charged, by {by}): {why}; \
                     unless the warden's log settles it, it stays charged in full",
                    charge.usd_micros
                );
                "deny"
            }
        };
        let o = Outcome {
            kind: "usage",
            host: o.host,
            port: o.port,
            route: o.route,
        };
        let _ = self.record(s, &o, decision, &reason);
    }

    /// Logs the request, connects to the route's host and forwards it, its answer read by
    /// `meter` on a model route.
    #[allow(clippy::too_many_arguments)]
    fn reach(
        &self,
        input: Input<Box<dyn Conn>>,
        mut out: Box<dyn Conn>,
        s: &Session,
        req: &Request,
        route: &Route,
        path: &str,
        framing: Framing,
        addrs: &[std::net::SocketAddr],
        o: &Outcome<'_>,
        meter: Option<&mut Reader<'_>>,
        reason: &str,
    ) {
        let up = &route.upstream;
        // Nor is a request logged as allowed once the session has ended.
        if s.expired() {
            self.refuse(&mut out, s, o, 403, ENDED);
            return;
        }
        if !self.allow(&mut out, s, o, reason) {
            return;
        }
        // A dial under way when the session ends is the last; what it connects carries nothing.
        let tcp = match net::connect(self.net.as_ref(), addrs, up.port, &|| s.expired()) {
            Ok(tcp) => tcp,
            Err(e) => {
                self.refuse(&mut out, s, o, 502, dial_reason(&e));
                return;
            }
        };
        let upstream = if up.tls {
            // The config takes TLS only to a host name.
            let UpstreamHost::Name(name) = &up.host else {
                self.refuse(&mut out, s, o, 502, "TLS needs a host name");
                return;
            };
            // The handshake waits in slices, so it follows the session's end as renewals move it
            // and stops within a slice of it, and lasts the idle limit at most. `forward` checks
            // the end again once the handshake is done.
            let started = Instant::now();
            let each_step = |tcp: &net::Sliced| {
                if s.expired() {
                    return Err(io::Error::new(io::ErrorKind::TimedOut, "the session ended"));
                }
                let left = IDLE_TIMEOUT.saturating_sub(started.elapsed());
                if left.is_zero() {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "the handshake stalled",
                    ));
                }
                tcp.limit(time_limit(s.end()).min(SLICE).min(left));
                Ok(())
            };
            match Upstream::tls(self.net.as_ref(), name, tcp, each_step) {
                Ok(u) => u,
                Err(_) => {
                    self.refuse(&mut out, s, o, 502, "can't start TLS to the route's host");
                    return;
                }
            }
        } else {
            Upstream::Plain(tcp)
        };
        let full_path = format!("{}{}", up.base_path, path);
        // Held for the whole request, so a token renewed past isn't revoked under it. A session
        // with no token adds none.
        let token = route
            .session_credential
            .then(|| s.token())
            .filter(|t| !t.expose().is_empty());
        let links = s.allowlist.links();
        let answer = Answer {
            links: &links,
            rewrite_body: route.rewrite_urls,
        };
        match forward(
            input,
            &mut out,
            req,
            framing,
            upstream,
            &up.authority(),
            &full_path,
            Auth::Route {
                credential: route.credential.as_ref(),
                session: token.as_deref(),
            },
            Some(answer),
            meter,
            Until::session(s),
        ) {
            Err(Cut::Quoted) => {
                let _ = self.record(
                    s,
                    o,
                    "cut",
                    "the answer quoted a credential the proxy adds, so the box got none of what followed",
                );
            }
            Err(Cut::Ended) => {
                let _ = self.record(s, o, "deny", ENDED_ON_THE_WAY);
            }
            _ => {}
        }
    }
}

const ALLOWED: &str = "on the project's allowlist";

fn dial_reason(e: &DialError) -> &'static str {
    match e {
        DialError::NotPublic => {
            "the host resolves to this machine or an address off the public internet"
        }
        DialError::NoAddress => "the host doesn't resolve",
        DialError::Failed => "can't connect to the host",
    }
}

/// `<route>.loop.internal[:port]` or `<name>.localhost[:port]`, the reserved names routes go
/// by: the host and port.
fn route_host(authority: &str) -> Option<(String, u16)> {
    let (host, port) = addr::authority(authority, 80).ok()?;
    let name = host
        .strip_suffix(ROUTE_DOMAIN)
        .filter(|name| !name.contains('.'))
        .or_else(|| host.strip_suffix(LOCAL_DOMAIN))?;
    (!name.is_empty()).then_some((host, port))
}

/// `IP:port` or `[IPv6]:port`, as V3 Studio's MCP address is written.
pub(crate) fn ip_authority(authority: &str) -> Option<(IpAddr, u16)> {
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
    /// The session ended as the host was reached, before anything was sent to it.
    Ended,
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
    /// A route: the route's own if it has one, or the session's GitHub token on a route that
    /// adds it; never one of the box's.
    Route {
        credential: Option<&'a Credential>,
        session: Option<&'a Secret>,
    },
}

/// What GitHub takes a token by, for git and its API alike: Basic, as `x-access-token`.
/// 15 bytes, a whole number of base64's 3-byte groups: the header's base64 holds the token's own
/// base64 as it is, which the answer's scan looks for.
const GITHUB_USER: &[u8] = b"x-access-token:";

/// The `authorization` value for a session's GitHub token, a secret too.
fn github_authorization(token: &Secret) -> Secret {
    let mut user = Vec::with_capacity(GITHUB_USER.len() + token.expose().len());
    user.extend_from_slice(GITHUB_USER);
    user.extend_from_slice(token.expose());
    let encoded = base64(&user);
    wipe(&mut user);
    let mut value = Vec::with_capacity(b"Basic ".len() + encoded.expose().len());
    value.extend_from_slice(b"Basic ");
    value.extend_from_slice(encoded.expose());
    Secret::new(value)
}

/// How a route's answer is rewritten for the box.
#[derive(Clone, Copy)]
struct Answer<'a> {
    /// The box's routes, which a `Location` or `Link` naming their upstreams is rewritten to.
    links: &'a Links,
    /// The body's upstream URLs are rewritten too.
    rewrite_body: bool,
}

/// Sends `req` to `upstream` with the proxy's own framing and, on a route, the route's
/// credential in place of any of the box's, and passes the answer back, rewritten as `answer`
/// says. The answer is cut the moment it quotes the credential.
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
    answer_as: Option<Answer<'_>>,
    mut meter: Option<&mut Reader<'_>>,
    until: Until<'_>,
) -> Result<(), Cut> {
    let (credential, session) = match auth {
        Auth::Box => (None, None),
        Auth::Route {
            credential,
            session,
        } => (credential, session),
    };
    let github = session.map(github_authorization);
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
        let replaced = match auth {
            Auth::Box => false,
            Auth::Route { credential, .. } => {
                name == "authorization"
                    || name == "x-api-key"
                    || credential.is_some_and(|c| *name == c.header)
            }
        };
        if own
            || replaced
            || names_a_host(name)
            || http::HOP_BY_HOP.contains(&name.as_str())
            || named.contains(name)
        {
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
    if let Some(value) = &github {
        head.extend_from_slice(b"authorization: ");
        head.extend_from_slice(value.expose());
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
    // goes out once the session has ended.
    if until.passed() {
        wipe(&mut head);
        let _ = out.write_all(&http::answer(
            403,
            "Forbidden",
            &format!("loop-proxy: {ENDED}\n"),
        ));
        return Err(Cut::Ended);
    }
    // Written now, not buffered: a buffer flushed later, or as it's dropped, could send the
    // credential after the session ends. No write to the host waits past the session's end, and
    // none starts after it.
    let mut upstream = Timed {
        inner: upstream,
        until,
        limit: limit_upstream,
    };
    // From the first byte written, the host may get all of the request, whatever fails here
    // after: only a request nothing of which was written is sure to cost nothing.
    if let Some(meter) = meter.as_deref_mut() {
        meter.sent();
    }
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
    // read waits past the session's end, and none starts after it.
    let (conn, early) = input.into_parts();
    let mut body = Input::with_buffered(
        Timed {
            inner: conn,
            until,
            limit: |c, d| limit_conn(c.as_ref(), d),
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
    if copied.is_err() || until.passed() || up.flush().is_err() {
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
    // The answer is cut the moment it quotes what the proxy added: the route's credential, or
    // the session's token, as it is or as its header encodes it.
    let encoded = session.map(|token| base64(token.expose()));
    let secrets: Vec<&[u8]> = match (credential, session, &encoded) {
        (Some(c), _, _) => vec![c.secret()],
        (None, Some(token), Some(encoded)) => vec![token.expose(), encoded.expose()],
        _ => Vec::new(),
    };
    let mut scan = Scanner::with(&secrets);
    let mut answer = Input::new(Timed {
        inner: upstream,
        until,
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
    if let Some(meter) = meter.as_deref_mut() {
        meter.answer(response.code, event_stream(&response.head));
        if response.body == Body::Close {
            meter.ends_at_close();
        }
    }
    // The proxy reads what the box will: a body in a coding it can't read could hide the
    // credential, so a route's answer must come as it was asked for, uncompressed.
    if !secrets.is_empty() && response.encoded {
        return failed(
            out,
            "the host's answer was compressed, which a route doesn't pass on",
        );
    }
    // Nor does a write to the box: one it stops reading ends with the session.
    let mut to_box = Timed {
        inner: &mut *out,
        until,
        limit: |out: &&mut Box<dyn Conn>, d| limit_conn(out.as_ref(), d),
    };
    let mut rewriter = answer_as
        .filter(|a| a.rewrite_body && response.body != Body::None && !response.encoded)
        .map(|a| a.links.rewriter());
    // A body whose length the box can't be told goes to it chunked, so one the host cuts short
    // doesn't end as a whole one does: only a whole body gets the last chunk. One the host ends
    // at its close ends at the box's too, as nothing tells whether it was whole.
    let chunked = match response.body {
        Body::Chunked => true,
        Body::Length(_) => rewriter.is_some(),
        Body::None | Body::Close => false,
    };
    let mut head = match answer_as {
        Some(a) => edit_head(&response.head, a.links, rewriter.is_some()),
        None => response.head,
    };
    if chunked {
        head.truncate(head.len() - 2);
        head.extend_from_slice(b"transfer-encoding: chunked\r\n\r\n");
    }
    if to_box.write_all(&head).is_err() {
        return Err(Cut::Failed);
    }
    let mut to_box = Chunks {
        inner: &mut to_box,
        on: chunked,
    };
    // The last bytes of each piece wait for the next: a quote of the credential that starts in
    // one piece and ends in the next is withheld whole, its start included.
    let mut quoted = false;
    let mut held = Vec::new();
    let mut rewritten = Vec::new();
    let copied = http::copy_response_body(response.body, &mut answer, |piece| {
        if until.passed() {
            return Err(io::Error::other("the session ended"));
        }
        if let Some(meter) = meter.as_deref_mut() {
            meter.push(piece);
        }
        if scan.found(piece) {
            quoted = true;
            return Err(io::Error::other("quoted"));
        }
        held.extend_from_slice(piece);
        let ready = held.len().saturating_sub(scan.holds_back());
        send(
            &mut to_box,
            rewriter.as_mut(),
            &held[..ready],
            &mut rewritten,
        )?;
        held.drain(..ready);
        Ok(())
    });
    if quoted {
        wipe(&mut held);
        if let Some(meter) = meter {
            meter.finish(false);
        }
        return Err(Cut::Quoted);
    }
    // The answer ended whole: what was held back quotes too little of the credential to matter.
    let sent = copied
        .and_then(|()| send(&mut to_box, rewriter.as_mut(), &held, &mut rewritten))
        .and_then(|()| match rewriter.as_mut() {
            Some(r) => {
                r.finish(&mut rewritten);
                to_box.write_all(&rewritten)
            }
            None => Ok(()),
        })
        .and_then(|()| match chunked {
            true => to_box.inner.write_all(b"0\r\n\r\n"),
            false => Ok(()),
        });
    wipe(&mut held);
    // The box got the answer whole only once its last byte was written.
    if let Some(meter) = meter {
        meter.finish(sent.is_ok());
    }
    sent.map_err(|_| Cut::Failed)
}

/// Whether an answer's head says its body is a stream of server-sent events.
fn event_stream(head: &[u8]) -> bool {
    head.split(|b| *b == b'\n').skip(1).any(|line| {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(colon) = line.iter().position(|b| *b == b':') else {
            return false;
        };
        let (name, value) = (&line[..colon], &line[colon + 1..]);
        // The media type alone, without its parameters.
        let media = value.split(|b| *b == b';').next().unwrap_or_default();
        name.trim_ascii().eq_ignore_ascii_case(b"content-type")
            && media
                .trim_ascii()
                .eq_ignore_ascii_case(b"text/event-stream")
    })
}

/// Writes `bytes` of an answer's body to the box, through `rewriter` if there is one.
fn send(
    to_box: &mut impl Write,
    rewriter: Option<&mut Rewriter<'_>>,
    bytes: &[u8],
    buf: &mut Vec<u8>,
) -> io::Result<()> {
    match rewriter {
        None => to_box.write_all(bytes),
        Some(r) => {
            buf.clear();
            r.push(bytes, buf);
            let sent = to_box.write_all(buf);
            buf.clear();
            sent
        }
    }
}

/// An answer's head as the box gets it: a `Location` or `Link` that names a route's upstream
/// names the route, and a body the proxy rewrites has no `Content-Length`.
fn edit_head(head: &[u8], links: &Links, body_rewritten: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(head.len() + 64);
    let text = head.strip_suffix(b"\r\n\r\n").unwrap_or(head);
    for (i, line) in text.split(|b| *b == b'\n').enumerate() {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(colon) = line.iter().position(|b| *b == b':').filter(|_| i > 0) else {
            out.extend_from_slice(line);
            out.extend_from_slice(b"\r\n");
            continue;
        };
        let name = line[..colon].to_ascii_lowercase();
        let value = line[colon + 1..].trim_ascii();
        let value = match name.as_slice() {
            b"content-length" if body_rewritten => continue,
            b"location" => links.url(value).unwrap_or_else(|| value.to_vec()),
            b"link" => {
                let mut rewritten = Vec::with_capacity(value.len());
                let mut r = links.rewriter();
                r.push(value, &mut rewritten);
                r.finish(&mut rewritten);
                rewritten
            }
            _ => value.to_vec(),
        };
        out.extend_from_slice(&line[..colon]);
        out.extend_from_slice(b": ");
        out.extend_from_slice(&value);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"\r\n");
    out
}

/// Writes each piece of a body as a chunk, when `on`.
struct Chunks<W> {
    inner: W,
    on: bool,
}

impl<W: Write> Write for Chunks<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if !self.on || buf.is_empty() {
            return self.inner.write(buf);
        }
        write!(self.inner, "{:x}\r\n", buf.len())?;
        self.inner.write_all(buf)?;
        self.inner.write_all(b"\r\n")?;
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// A stream whose every read or write waits no longer than the idle limit or what is left of the
/// session, whichever is less, and none starts once the session has ended. Each wait is cut into
/// slices, so a renewal that moves the end later lets it wait on, and an end that comes sooner
/// stops it within a slice.
struct Timed<'a, R> {
    inner: R,
    until: Until<'a>,
    /// Sets the stream's timeouts.
    limit: fn(&R, Duration),
}

impl<R> Timed<'_, R> {
    /// Sets the next slice's timeout for a wait that began at `started`, or says why it's over.
    fn ready(&self, started: Instant) -> io::Result<()> {
        if self.until.passed() {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "the session ended"));
        }
        let idle = IDLE_TIMEOUT.saturating_sub(started.elapsed());
        if idle.is_zero() {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "idle too long"));
        }
        let slice = time_limit(self.until.at()).min(idle).min(SLICE);
        (self.limit)(&self.inner, slice.max(Duration::from_millis(1)));
        Ok(())
    }

    /// Runs `op` slice by slice until it does something, fails, or the wait is over.
    fn waiting<T>(&mut self, mut op: impl FnMut(&mut R) -> io::Result<T>) -> io::Result<T> {
        let started = Instant::now();
        loop {
            self.ready(started)?;
            match op(&mut self.inner) {
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) => {}
                done => return done,
            }
        }
    }
}

impl<W: Write> Write for Timed<'_, W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.waiting(|w| w.write(buf))
    }
    fn flush(&mut self) -> io::Result<()> {
        self.waiting(|w| w.flush())
    }
}

/// Bounds the next read or write of a route's connection to its host.
fn limit_upstream(upstream: &Upstream, limit: Duration) {
    upstream.limit(limit);
}

impl<R: Read> Read for Timed<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.waiting(|r| r.read(buf))
    }
}

/// A header a front end may take in place of the Host header, or as the URL asked for: the
/// route's host is the only one the proxy names.
fn names_a_host(name: &str) -> bool {
    name == "forwarded"
        || name.starts_with("x-forwarded-")
        || matches!(
            name,
            "x-host" | "x-original-host" | "x-original-uri" | "x-original-url" | "x-rewrite-url"
        )
}

/// Sets both timeouts of a box's connection.
fn limit_conn(conn: &dyn Conn, limit: Duration) {
    let _ = conn.set_timeouts(Some(limit), Some(limit));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_github_header_holds_the_token_s_own_base64() {
        let token = Secret::new(b"a made-up token".to_vec());
        let header = github_authorization(&token);
        let encoded = base64(token.expose());
        assert!(
            header
                .expose()
                .windows(encoded.expose().len())
                .any(|w| w == encoded.expose())
        );
    }

    #[test]
    fn a_session_s_end_past_what_the_clock_holds_waits_the_idle_limit() {
        for expires_at in [(1 << 63) - 1, 1 << 63, u64::MAX] {
            assert_eq!(time_limit(expires_at), IDLE_TIMEOUT, "{expires_at}");
        }
        assert_eq!(time_limit(0), Duration::from_millis(1));
        let soon = time_limit(now() + 60);
        assert!(soon > Duration::from_secs(55) && soon <= Duration::from_secs(60));
    }

    #[test]
    fn knows_an_event_stream_by_its_media_type() {
        for (head, stream) in [
            (
                &b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\n"[..],
                true,
            ),
            (
                b"HTTP/1.1 200 OK\r\nContent-Type: Text/Event-Stream; charset=utf-8\r\n\r\n",
                true,
            ),
            (
                b"HTTP/1.1 200 OK\r\ncontent-type: text/event-streaming\r\n\r\n",
                false,
            ),
            (
                b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n",
                false,
            ),
        ] {
            assert_eq!(
                event_stream(head),
                stream,
                "{}",
                String::from_utf8_lossy(head)
            );
        }
    }

    #[test]
    fn reads_route_and_mcp_addresses() {
        assert_eq!(
            route_host("anthropic.loop.internal").unwrap(),
            ("anthropic.loop.internal".into(), 80)
        );
        assert!(route_host("a.b.loop.internal").is_none());
        assert_eq!(
            route_host("API.GitHub.localhost").unwrap(),
            ("api.github.localhost".into(), 80)
        );
        assert!(route_host("localhost").is_none());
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
