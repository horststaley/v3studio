//! A dispatcher's tunnels: a `CONNECT` to port 443 of a site its project's owner allows, or to
//! port 22 of one they allow over SSH, by the lists the warden gives. No other session opens one.

use std::io::{self, Write};
use std::net::{IpAddr, Shutdown};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::addr;
use crate::config::{LOCAL_DOMAIN, ROUTE_DOMAIN};
use crate::net::Conn;
use crate::proxy::{SLICE, Session, ip_authority};

/// How long the warden's lists serve a session's decisions, and the longest a tunnel goes
/// without another.
const REUSE: Duration = Duration::from_secs(5);

pub const HTTPS: u16 = 443;
pub const SSH: u16 = 22;

const OPEN: &[u8] = b"HTTP/1.1 200 Connection established\r\n\r\n";

/// The sites a dispatcher's box may reach, as the warden gives them. An entry is a host name, or
/// `*.` and one, which covers it and every name under it.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Lists {
    pub all: bool,
    pub allowed: Vec<String>,
    pub refused: Vec<String>,
    /// The sites open over SSH, each by its own name alone. None from a warden or a V3 Studio
    /// older than SSH sites.
    #[serde(default)]
    pub ssh: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    Allowed,
    /// The owner said no to it.
    Refused,
    NotAsked,
    /// There are no lists, or a refused entry can't be read: nothing is allowed.
    Unreadable,
    /// The lists are older than SSH sites, so none is allowed over SSH.
    Older,
}

impl Lists {
    /// How `port`, `HTTPS` or `SSH`, of `host`, as `addr::host_name` gives it, stands: a refused
    /// entry wins, and only `ssh` opens SSH.
    pub fn standing(&self, host: &str, port: u16) -> Standing {
        let mut refused = false;
        for entry in &self.refused {
            match covers(entry, host) {
                Some(covered) => refused |= covered,
                None => return Standing::Unreadable,
            }
        }
        let allowed = match (&self.ssh, port) {
            _ if refused => return Standing::Refused,
            (_, HTTPS) => self.all || self.allowed.iter().any(|e| covers(e, host) == Some(true)),
            (Some(ssh), SSH) => ssh
                .iter()
                .any(|e| addr::host_name(e).is_ok_and(|name| name == host)),
            (None, SSH) => return Standing::Older,
            _ => false,
        };
        if allowed {
            Standing::Allowed
        } else {
            Standing::NotAsked
        }
    }
}

/// Whether `entry` covers `host`; None when it isn't an entry.
fn covers(entry: &str, host: &str) -> Option<bool> {
    let (under, name) = match entry.strip_prefix("*.") {
        Some(name) => (true, name),
        None => (false, entry),
    };
    let name = addr::host_name(name).ok()?;
    Some(host == name || under && is_under(host, &name))
}

fn is_under(host: &str, name: &str) -> bool {
    host.strip_suffix(name).is_some_and(|h| h.ends_with('.'))
}

/// The lists as the warden last gave them for one session, None if it couldn't, and when.
#[derive(Debug, Default)]
pub struct Held(Mutex<Option<(Instant, Option<Arc<Lists>>)>>);

impl Held {
    /// How `port` of `host` stands by lists no older than `REUSE`, asked for by `ask` when there
    /// are none. Callers that come while one asks share its answer, a failure among them.
    pub fn standing(
        &self,
        host: &str,
        port: u16,
        ask: impl FnOnce() -> Result<Lists, String>,
    ) -> Standing {
        let came = Instant::now();
        let lists = {
            let mut last = self.0.lock().unwrap_or_else(|e| e.into_inner());
            match &*last {
                Some((at, lists)) if at.elapsed() < REUSE && (lists.is_some() || *at >= came) => {
                    lists.clone()
                }
                _ => {
                    let lists = ask().ok().map(Arc::new);
                    *last = Some((Instant::now(), lists.clone()));
                    lists
                }
            }
        };
        lists.map_or(Standing::Unreadable, |l| l.standing(host, port))
    }
}

/// Why a target is refused whatever the lists say: the status, the host and port it names if it
/// names a host, and the words.
pub type Refused = (u16, Option<(String, u16)>, String);

/// The site a `CONNECT`'s target names, and its port, `HTTPS` or `SSH`.
pub fn site(target: &str) -> Result<(String, u16), Refused> {
    let address = || {
        let why = "an IP address isn't reached and can't be asked for, only a site's name";
        (403, None, why.to_owned())
    };
    let malformed = || (400, None, "a CONNECT names a site and its port".to_owned());
    if target.starts_with('[') {
        return Err(ip_authority(target).map_or_else(malformed, |_| address()));
    }
    if !target.contains(':') {
        return Err(malformed());
    }
    let (host, port) = addr::authority(target, 443).map_err(|why| {
        if why == addr::AN_ADDRESS {
            address()
        } else {
            malformed()
        }
    })?;
    let local = [LOCAL_DOMAIN, ROUTE_DOMAIN]
        .iter()
        .any(|domain| host.ends_with(domain) || host == domain[1..]);
    let why = if local {
        format!("{host} is this machine's or the proxy's own name, not a site's")
    } else if port != HTTPS && port != SSH {
        format!("only ports 443 (https) and 22 (SSH) are open, not {port}")
    } else if github_over_ssh(&host, port) {
        "GitHub isn't reached over SSH: git and gh reach it over https".to_owned()
    } else {
        return Ok((host, port));
    };
    Err((403, Some((host, port)), why))
}

/// Whether GitHub answers SSH there, where a push would go around the loop's gate: `ssh.github.com`
/// does on 443 too.
fn github_over_ssh(host: &str, port: u16) -> bool {
    match port {
        SSH => host == "github.com" || is_under(host, "github.com"),
        _ => host == "ssh.github.com",
    }
}

/// Whether `ip` is one of `own`, or in the network of an interface: its address and netmask.
pub fn near(ip: IpAddr, own: &[IpAddr], networks: &[(IpAddr, IpAddr)]) -> bool {
    // An IPv4 address as IPv6 maps it, so either form of one compares the same.
    let wide = |ip: IpAddr| match ip {
        IpAddr::V4(v4) => u128::from(v4.to_ipv6_mapped()),
        IpAddr::V6(v6) => u128::from(v6),
    };
    let wide_mask = |mask: IpAddr| match mask {
        IpAddr::V4(v4) => !u128::from(u32::MAX) | u128::from(u32::from(v4)),
        IpAddr::V6(v6) => u128::from(v6),
    };
    own.iter().any(|o| wide(*o) == wide(ip))
        || networks
            .iter()
            .any(|(at, mask)| (wide(*at) ^ wide(ip)) & wide_mask(*mask) == 0)
}

/// One open tunnel. Each way copies on a thread of its own, and either ends both.
pub struct Tunnel<'a> {
    session: &'a Session,
    /// Whether the site is still allowed: asked as each way starts, and again within every `REUSE`.
    allowed: &'a (dyn Fn() -> bool + Sync),
    idle: Duration,
    /// When either side last sent anything.
    heard: Mutex<Instant>,
    over: AtomicBool,
}

impl<'a> Tunnel<'a> {
    pub fn new(
        session: &'a Session,
        allowed: &'a (dyn Fn() -> bool + Sync),
        idle: Duration,
    ) -> Tunnel<'a> {
        Tunnel {
            session,
            allowed,
            idle,
            heard: Mutex::new(Instant::now()),
            over: AtomicBool::new(false),
        }
    }

    /// Tells the box the tunnel is open, as its caller just found the site allowed, then passes
    /// `early`, what the box sent already, and everything after it each way, until the tunnel ends
    /// and both connections are closed: how many bytes went from the box, and to it.
    pub fn run(self, boxed: Box<dyn Conn>, early: &[u8], far: Box<dyn Conn>) -> (u64, u64) {
        let (from_box, to_box) = (AtomicU64::new(0), AtomicU64::new(0));
        // Set once for both directions: the clones share their socket's timeouts.
        let ready = |conn: &dyn Conn| {
            conn.set_timeouts(Some(SLICE), Some(SLICE))?;
            conn.clone_conn()
        };
        if let (Ok(mut box_out), Ok(mut far_out)) = (ready(boxed.as_ref()), ready(far.as_ref())) {
            let (mut box_in, mut far_in) = (boxed, far);
            std::thread::scope(|threads| {
                let judged = &mut Some(Instant::now());
                if self.send(&mut box_out, OPEN, judged, |_| {}).is_none() {
                    return;
                }
                let out = std::thread::Builder::new().spawn_scoped(threads, || {
                    self.way(&mut box_in, &mut far_out, early, &from_box);
                });
                if out.is_ok() {
                    self.way(&mut far_in, &mut box_out, &[], &to_box);
                }
            });
        }
        (from_box.into_inner(), to_box.into_inner())
    }

    /// Passes `early` and all `from` sends on to `to`, and then its end; anything else that stops
    /// it closes both.
    fn way(
        &self,
        from: &mut Box<dyn Conn>,
        to: &mut Box<dyn Conn>,
        early: &[u8],
        passed: &AtomicU64,
    ) {
        if self.pass(from, to, early, passed).is_some() {
            to.shutdown(Shutdown::Write);
        } else {
            self.over.store(true, Ordering::SeqCst);
            from.shutdown(Shutdown::Both);
            to.shutdown(Shutdown::Both);
        }
    }

    /// None when the tunnel is over, rather than `from` at its end.
    fn pass(
        &self,
        from: &mut Box<dyn Conn>,
        to: &mut Box<dyn Conn>,
        early: &[u8],
        passed: &AtomicU64,
    ) -> Option<()> {
        let mut judged = None;
        let count = |n: usize| {
            passed.fetch_add(n as u64, Ordering::SeqCst);
        };
        self.send(to, early, &mut judged, count)?;
        let mut buf = vec![0; 16 * 1024];
        loop {
            let n = self.turn(&mut judged, || from.read(&mut buf))?;
            if n == 0 {
                return Some(());
            }
            *self.heard.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
            self.send(to, &buf[..n], &mut judged, count)?;
        }
    }

    fn send(
        &self,
        to: &mut Box<dyn Conn>,
        mut bytes: &[u8],
        judged: &mut Option<Instant>,
        count: impl Fn(usize),
    ) -> Option<()> {
        while !bytes.is_empty() {
            let n = self.turn(judged, || to.write(bytes)).filter(|n| *n > 0)?;
            count(n);
            bytes = &bytes[n..];
        }
        Some(())
    }

    /// Runs `op`, a read or a write that waits `SLICE` at most, until it does something; None
    /// when it fails or the tunnel is over.
    fn turn(
        &self,
        judged: &mut Option<Instant>,
        mut op: impl FnMut() -> io::Result<usize>,
    ) -> Option<usize> {
        while self.goes_on(judged) {
            match op() {
                Ok(n) => return Some(n),
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock
                            | io::ErrorKind::TimedOut
                            | io::ErrorKind::Interrupted
                    ) => {}
                Err(_) => return None,
            }
        }
        None
    }

    fn goes_on(&self, judged: &mut Option<Instant>) -> bool {
        let over = || self.over.load(Ordering::SeqCst) || self.session.expired();
        if over() {
            return false;
        }
        // A slice early, as the read or write that follows can wait that long.
        if judged.is_none_or(|at| at.elapsed() >= REUSE - SLICE) {
            if !(self.allowed)() {
                return false;
            }
            *judged = Some(Instant::now());
        }
        let heard = *self.heard.lock().unwrap_or_else(|e| e.into_inner());
        !over() && heard.elapsed() < self.idle
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_entry_covers_its_name_or_all_under_it() {
        for (entry, host, covered) in [
            ("example.com", "example.com", Some(true)),
            ("Example.COM", "example.com", Some(true)),
            ("example.com", "a.example.com", Some(false)),
            ("*.example.com", "example.com", Some(true)),
            ("*.example.com", "a.b.example.com", Some(true)),
            ("*.example.com", "badexample.com", Some(false)),
            ("*.example.com", "example.com.evil.net", Some(false)),
            ("*", "example.com", None),
            ("*.*.example.com", "a.example.com", None),
            ("1.2.3.4", "example.com", None),
            ("example.com.", "example.com", None),
            ("ex ample.com", "example.com", None),
            ("", "example.com", None),
        ] {
            assert_eq!(covers(entry, host), covered, "{entry} {host}");
        }
    }

    #[test]
    fn only_its_own_exact_entry_opens_a_site_over_ssh() {
        let own = |entries: &[&str]| entries.iter().map(|e| (*e).to_owned()).collect::<Vec<_>>();
        let lists = Lists {
            all: true,
            allowed: own(&["*.example.com", "web.example.net"]),
            refused: own(&["no.example.org"]),
            ssh: Some(own(&[
                "Git.Example.com",
                "*.example.net",
                "no.example.org",
                "not a name",
            ])),
        };
        for (host, over_ssh) in [
            ("git.example.com", Standing::Allowed),
            ("a.git.example.com", Standing::NotAsked),
            ("example.com", Standing::NotAsked),
            ("web.example.net", Standing::NotAsked),
            ("example.net", Standing::NotAsked),
            ("no.example.org", Standing::Refused),
        ] {
            assert_eq!(lists.standing(host, SSH), over_ssh, "{host}");
        }
        let ssh_alone = Lists {
            all: false,
            ..lists.clone()
        };
        let other = Lists {
            allowed: vec![],
            ..ssh_alone
        };
        assert_eq!(other.standing("git.example.com", HTTPS), Standing::NotAsked);
        let older = Lists { ssh: None, ..lists };
        assert_eq!(older.standing("git.example.com", SSH), Standing::Older);
        assert_eq!(older.standing("no.example.org", SSH), Standing::Refused);
        assert_eq!(older.standing("git.example.com", HTTPS), Standing::Allowed);
    }

    #[test]
    fn a_failure_is_shared_with_those_who_waited_and_no_one_later() {
        let held = Held::default();
        let fails = || Err("no lists".to_owned());
        let waiting = std::sync::Barrier::new(2);
        std::thread::scope(|threads| {
            let waiter = threads.spawn(|| {
                waiting.wait();
                held.standing("example.com", HTTPS, || panic!("asked, not waited"))
            });
            let asked = held.standing("example.com", HTTPS, || {
                waiting.wait();
                // Long enough for the other to come and wait.
                std::thread::sleep(Duration::from_millis(500));
                fails()
            });
            assert_eq!(asked, Standing::Unreadable);
            assert_eq!(waiter.join().unwrap(), Standing::Unreadable);
        });
        let all = Lists {
            all: true,
            ..Lists::default()
        };
        assert_eq!(
            held.standing("example.com", HTTPS, || Ok(all)),
            Standing::Allowed
        );
        // Held for a while, for this session alone.
        assert_eq!(
            held.standing("example.com", HTTPS, fails),
            Standing::Allowed
        );
        assert_eq!(
            Held::default().standing("example.com", HTTPS, fails),
            Standing::Unreadable
        );
    }

    #[test]
    fn a_tunnel_neither_side_uses_closes_and_one_in_use_does_not() {
        let list = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let pair = || {
            let one = std::net::TcpStream::connect(list.local_addr().unwrap()).unwrap();
            (one, list.accept().unwrap().0)
        };
        let ((mut client, boxed), (far, mut server)) = (pair(), pair());
        let allowlist = Arc::new(crate::config::Allowlist {
            routes: Default::default(),
            mcp: None,
        });
        let token = crate::secret::Secret::new(Vec::new());
        let text = String::new;
        let session = Session::new(text(), text(), text(), allowlist, u64::MAX, u64::MAX, token);
        let allowed = || true;
        let idle = Duration::from_millis(2500);
        let started = Instant::now();
        std::thread::scope(|threads| {
            let tunnel = Tunnel::new(&session, &allowed, idle);
            let run = threads.spawn(|| tunnel.run(Box::new(boxed), b"", Box::new(far)));
            // One side alone keeps it open, past the limit.
            for _ in 0..4 {
                std::thread::sleep(Duration::from_secs(1));
                server.write_all(b"x").unwrap();
            }
            let mut got = Vec::new();
            io::Read::read_to_end(&mut client, &mut got).unwrap();
            assert_eq!(got, [OPEN, b"xxxx"].concat());
            assert_eq!(run.join().unwrap(), (0, 4));
        });
        assert!(started.elapsed() > Duration::from_secs(6));
    }
}
