//! A dispatcher's tunnels, over loopback TCP standing in for the box's socket, with a fake
//! resolver, and one far side on this machine whatever address is dialled.

use std::io::{self, Read, Write};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use loop_proxy::config::{Config, ConfigFile};
use loop_proxy::log::MemoryLog;
use loop_proxy::net::{Net, RealNet};
use loop_proxy::proxy::{Proxy, Session, now};
use loop_proxy::secret::Secret;
use loop_proxy::sites::{Held, Lists};
use loop_proxy::warden::{MemorySites, MemorySpending};

const TOKEN: &str = "a-session-token";
const CREDENTIAL: &str = "a-route-credential";

/// Longer than the lists serve.
const OVER_FIVE: Duration = Duration::from_millis(5_500);
/// An address that takes that long to fail.
const SLOW: &str = "140.82.112.9";
/// And one that takes as long to answer.
const LATE: &str = "140.82.112.8";

struct FakeNet {
    far: Mutex<Option<SocketAddr>>,
    resolved: Mutex<Vec<String>>,
    dialled: Mutex<Vec<SocketAddr>>,
}

impl Net for FakeNet {
    fn resolve(&self, host: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        self.resolved.lock().unwrap().push(host.to_owned());
        let ips: &[&str] = match host {
            "private.example.com" => &["10.0.0.7"],
            "metadata.example.com" => &["169.254.169.254"],
            "mixed.example.com" => &["140.82.112.3", "192.168.1.1"],
            "neighbour.example.com" => &["93.184.216.99"],
            "machine.example.com" => &["93.184.216.34"],
            "router.example.com" => &["93.184.200.1"],
            "mapped.example.com" => &["::ffff:93.184.200.1"],
            "v6.example.com" => &["2606:4700:10::9"],
            "nowhere.example.com" => &[],
            "slow.example.com" => {
                thread::sleep(OVER_FIVE);
                &["140.82.112.3"]
            }
            "two.example.com" => &[SLOW, "140.82.112.3"],
            "late.example.com" => &[LATE],
            "unknown.example.com" => return Err(io::ErrorKind::NotFound.into()),
            _ => &["140.82.112.3"],
        };
        Ok(ips
            .iter()
            .map(|ip| SocketAddr::new(ip.parse().unwrap(), port))
            .collect())
    }
    fn dial(&self, addr: SocketAddr) -> io::Result<TcpStream> {
        self.dialled.lock().unwrap().push(addr);
        if addr.ip().to_string() == SLOW {
            thread::sleep(OVER_FIVE);
            return Err(io::ErrorKind::TimedOut.into());
        }
        if addr.ip().to_string() == LATE {
            thread::sleep(OVER_FIVE);
        }
        let far = *self.far.lock().unwrap();
        TcpStream::connect(far.ok_or(io::ErrorKind::ConnectionRefused)?)
    }
    fn tls(&self) -> Arc<rustls::ClientConfig> {
        RealNet.tls()
    }
    fn own(&self) -> io::Result<Vec<IpAddr>> {
        Ok(vec!["93.184.216.34".parse().unwrap()])
    }
    fn networks(&self) -> io::Result<Vec<(IpAddr, IpAddr)>> {
        let ip = |text: &str| text.parse().unwrap();
        Ok(vec![
            (ip("93.184.216.34"), ip("255.255.255.0")),
            (ip("2606:4700:10::1"), ip("ffff:ffff:ffff:ffff::")),
        ])
    }
}

struct Rig {
    proxy: Arc<Proxy>,
    net: Arc<FakeNet>,
    log: Arc<MemoryLog>,
    sites: Arc<MemorySites>,
    spending: Arc<MemorySpending>,
    session: Arc<Session>,
    far: TcpListener,
}

fn lists(all: bool, allowed: &[&str], refused: &[&str]) -> Lists {
    let own = |entries: &[&str]| entries.iter().map(|e| (*e).to_owned()).collect();
    Lists {
        all,
        allowed: own(allowed),
        refused: own(refused),
        ssh: Some(Vec::new()),
    }
}

/// Lists that open `ssh` over SSH, and nothing else but what `lists` does.
fn over_ssh(ssh: &[&str], lists: Lists) -> Lists {
    Lists {
        ssh: Some(ssh.iter().map(|e| (*e).to_owned()).collect()),
        ..lists
    }
}

/// A dispatcher's session, or with `held` None another's, whose owner gave `lists`.
fn rig(held: Option<Held>, given: Option<Lists>) -> Rig {
    let file: ConfigFile = serde_json::from_str(include_str!("../config.example.json")).unwrap();
    let config = Config::build(file, |_| Ok(CREDENTIAL.as_bytes().to_vec())).unwrap();
    let far = TcpListener::bind("127.0.0.1:0").unwrap();
    let net = Arc::new(FakeNet {
        far: Mutex::new(Some(far.local_addr().unwrap())),
        resolved: Mutex::default(),
        dialled: Mutex::default(),
    });
    let log = Arc::new(MemoryLog::default());
    let sites = Arc::new(MemorySites::default());
    *sites.lists.lock().unwrap() = given;
    let spending = Arc::new(MemorySpending::default());
    let proxy = Arc::new(Proxy {
        net: net.clone(),
        log: log.clone(),
        spending: spending.clone(),
        sites: sites.clone(),
        own_addresses: vec!["93.184.200.1".parse().unwrap()],
    });
    let mut session = Session::new(
        "run-1".into(),
        "wake".into(),
        "owner/repo".into(),
        config.allowlist("owner/repo").unwrap(),
        now() + 3600,
        u64::MAX,
        Secret::new(TOKEN.as_bytes().to_vec()),
    );
    session.sites = held;
    Rig {
        proxy,
        net,
        log,
        sites,
        spending,
        session: Arc::new(session),
        far,
    }
}

fn dispatcher(given: Lists) -> Rig {
    rig(Some(Held::default()), Some(given))
}

impl Rig {
    /// A connection from the box, which has sent `text`.
    fn send(&self, text: &str) -> TcpStream {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (proxy, session) = (Arc::clone(&self.proxy), Arc::clone(&self.session));
        thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            proxy.serve(Box::new(stream), &session);
        });
        let mut client = TcpStream::connect(addr).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        client.write_all(text.as_bytes()).unwrap();
        client
    }

    fn connect(&self, target: &str) -> TcpStream {
        self.send(&format!(
            "CONNECT {target} HTTP/1.1\r\nhost: {target}\r\n\r\n"
        ))
    }

    fn answer(&self, target: &str) -> String {
        rest(self.connect(target))
    }

    /// An open tunnel: the box's end and the far side's.
    fn open(&self, target: &str) -> (TcpStream, TcpStream) {
        let mut near = self.connect(target);
        let (far, _) = self.far.accept().unwrap();
        far.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        assert_eq!(
            take(&mut near, OPEN.len()),
            OPEN,
            "the tunnel to {target} opens"
        );
        (near, far)
    }

    fn lines(&self) -> Vec<String> {
        self.log.lines.lock().unwrap().clone()
    }

    fn untouched(&self) -> bool {
        self.net.resolved.lock().unwrap().is_empty() && self.net.dialled.lock().unwrap().is_empty()
    }

    /// Waits for the tunnel's last line.
    fn ended(&self) -> String {
        let until = Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(line) = self.lines().into_iter().find(|l| l.contains("\"tunnel\"")) {
                return line;
            }
            assert!(Instant::now() < until, "the tunnel's end is never logged");
            thread::sleep(Duration::from_millis(20));
        }
    }
}

const OPEN: &str = "HTTP/1.1 200 Connection established\r\n\r\n";

fn wait_for(met: impl Fn() -> bool) {
    let by = Instant::now() + Duration::from_secs(10);
    while !met() {
        assert!(Instant::now() < by, "never happened");
        thread::sleep(Duration::from_millis(10));
    }
}

fn take(from: &mut TcpStream, n: usize) -> String {
    let mut buf = vec![0; n];
    from.read_exact(&mut buf).unwrap();
    String::from_utf8(buf).unwrap()
}

fn rest(mut from: TcpStream) -> String {
    let mut all = Vec::new();
    let _ = from.read_to_end(&mut all);
    String::from_utf8(all).unwrap()
}

#[test]
fn a_session_that_is_no_dispatcher_s_opens_no_tunnel_and_asks_for_no_lists() {
    let r = rig(
        None,
        Some(over_ssh(
            &["example.com"],
            lists(true, &["example.com"], &[]),
        )),
    );
    for target in [
        "example.com:443",
        "example.com:22",
        "example.com",
        "[::1]:443",
    ] {
        assert_eq!(
            r.answer(target),
            "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain; charset=utf-8\r\n\
             content-length: 95\r\nconnection: close\r\n\r\nloop-proxy: the proxy makes every \
             connection itself: no CONNECT; use a route's http:// address\n",
            "{target}"
        );
    }
    let http = rest(r.send("GET http://example.com/ HTTP/1.1\r\n\r\n"));
    assert!(http.ends_with("only to a route or V3 Studio's MCP endpoint\n"));
    assert!(r.untouched());
    assert!(r.sites.asked.lock().unwrap().is_empty());
}

#[test]
fn a_tunnel_carries_each_side_s_bytes_as_they_are_and_nothing_else() {
    let r = dispatcher(lists(false, &["*.example.com", "api.anthropic.com"], &[]));
    // The first bytes come with the head; the Host header names another site; and a model API's
    // host is a site like any other, with no credential.
    let mut near = r.send(
        "CONNECT API.anthropic.com.:443 HTTP/1.1\r\nhost: evil.example\r\ncontent-length: 5\r\n\r\nfirst ",
    );
    let (mut far, _) = r.far.accept().unwrap();
    assert_eq!(take(&mut near, OPEN.len()), OPEN);
    near.write_all(b"second").unwrap();
    assert_eq!(take(&mut far, 12), "first second");
    let long = "x".repeat(300_000);
    let sent = long.clone();
    let mut writer = far.try_clone().unwrap();
    let sending = thread::spawn(move || writer.write_all(sent.as_bytes()).unwrap());
    assert_eq!(take(&mut near, long.len()), long);
    sending.join().unwrap();
    // The box ends its sending: the far side sees that, and may still answer.
    near.shutdown(Shutdown::Write).unwrap();
    assert_eq!(far.read(&mut [0; 8]).unwrap(), 0);
    far.write_all(b"bye").unwrap();
    drop(far);
    assert_eq!(rest(near), "bye");
    let end = r.ended();
    assert!(
        end.contains(r#""host":"api.anthropic.com","port":443,"route":null,"decision":"end","reason":"ended: 12 bytes from the box, 300003 to it""#),
        "{end}"
    );
    let lines = r.lines();
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(lines[0].contains(r#""kind":"connect","host":"api.anthropic.com""#));
    assert!(lines[0].contains(r#""decision":"allow""#));
    assert!(lines[0].contains(r#""run":"run-1","step":"wake""#));
    for secret in [TOKEN, CREDENTIAL, "first", "evil"] {
        assert!(lines.iter().all(|l| !l.contains(secret)));
    }
    assert_eq!(*r.net.resolved.lock().unwrap(), ["api.anthropic.com"]);
    assert_eq!(
        *r.net.dialled.lock().unwrap(),
        ["140.82.112.3:443".parse().unwrap()]
    );
    // It costs nothing, and the lists were asked for by the session's own run and step.
    assert!(r.spending.reserved.lock().unwrap().is_empty());
    assert_eq!(
        *r.sites.asked.lock().unwrap(),
        [("run-1".to_owned(), "wake".to_owned())]
    );
}

#[test]
fn the_lists_decide_and_a_refusal_says_what_to_do() {
    let r = dispatcher(lists(true, &["no.example.com"], &["no.example.com"]));
    assert!(
        r.answer("no.example.com:443")
            .contains("the owner said no to no.example.com\n")
    );
    let r = dispatcher(lists(false, &["example.com"], &[]));
    let answer = r.answer("docs.example.com:443");
    let why = "the owner hasn't allowed docs.example.com: ask with t3_dispatch, action `site`";
    assert!(
        answer.starts_with(&format!("HTTP/1.1 403 {why}\r\n")),
        "{answer}"
    );
    assert!(answer.ends_with(&format!("\r\n\r\nloop-proxy: {why}\n")));
    assert!(r.untouched());
    assert!(r.lines()[0].contains(r#""host":"docs.example.com","port":443"#));
    // No lists, or a refused entry that can't be read: nothing at all.
    let unreadable = lists(true, &["example.com"], &["*"]);
    for given in [None, Some(unreadable)] {
        let r = rig(Some(Held::default()), given);
        let answer = r.answer("example.com:443");
        assert!(answer.starts_with("HTTP/1.1 503 "), "{answer}");
        assert!(answer.contains("try again later"), "{answer}");
        assert!(r.untouched());
    }
}

#[test]
fn what_is_no_public_site_is_refused_whatever_the_lists_say() {
    let names = [
        "localhost",
        "x.loop.internal",
        "github.com",
        "gist.github.com",
        "ssh.github.com",
    ];
    let r = dispatcher(over_ssh(&names, lists(true, &names, &[])));
    for (target, status, says) in [
        (
            "example.com:80",
            403,
            "only ports 443 (https) and 22 (SSH) are open, not 80",
        ),
        ("example.com:8443", 403, "not 8443"),
        // GitHub answers SSH on one of its names' port 443 too.
        ("github.com:22", 403, "GitHub isn't reached over SSH"),
        ("GitHub.com.:22", 403, "GitHub isn't reached over SSH"),
        ("gist.github.com:22", 403, "GitHub isn't reached over SSH"),
        ("ssh.github.com:22", 403, "GitHub isn't reached over SSH"),
        ("SSH.github.com:443", 403, "GitHub isn't reached over SSH"),
        ("localhost:22", 403, "localhost is this machine's"),
        ("10.0.0.7:22", 403, "an IP address"),
        ("127.0.0.1:443", 403, "an IP address"),
        ("1.2.3.4.:443", 403, "an IP address"),
        ("2130706433:443", 403, "an IP address"),
        ("0x7f.1:443", 403, "an IP address"),
        ("[::1]:443", 403, "an IP address"),
        ("localhost:443", 403, "localhost is this machine's"),
        ("a.localhost.:443", 403, "a.localhost is this machine's"),
        ("github.loop.internal:443", 403, "own name"),
        ("loop.internal:443", 403, "own name"),
        ("example.com", 400, "names a site and its port"),
        ("example.com:", 400, "names a site and its port"),
        ("example.com:99999", 400, "names a site and its port"),
        ("example.com..:443", 400, "names a site and its port"),
        (".:443", 400, "names a site and its port"),
        (":443", 400, "names a site and its port"),
        ("[::1]", 400, "names a site and its port"),
        ("[example.com]:443", 400, "names a site and its port"),
        ("user:pass@example.com:443", 400, "names a site"),
        ("example.com/x:443", 400, "names a site"),
    ] {
        let answer = r.answer(target);
        assert!(
            answer.starts_with(&format!("HTTP/1.1 {status} ")) && answer.contains(says),
            "{target}: {answer}"
        );
        assert!(!answer.contains("owner"), "{target}: {answer}");
        assert_eq!(answer.lines().count(), 6, "{target}: {answer}");
    }
    assert!(r.untouched());
    assert!(r.sites.asked.lock().unwrap().is_empty());
    // Plain http gets a hint, and nothing else.
    let http = rest(r.send("GET http://example.com/ HTTP/1.1\r\n\r\n"));
    assert!(http.starts_with("HTTP/1.1 403 Forbidden"), "{http}");
    assert!(http.contains("use https for a site"), "{http}");
    assert!(r.untouched());
}

#[test]
fn only_a_yes_over_ssh_opens_port_22_and_it_opens_that_alone() {
    let r = dispatcher(over_ssh(
        &["git.example.com", "no.example.com"],
        lists(false, &["web.example.com"], &["no.example.com"]),
    ));
    for (target, says) in [
        (
            "web.example.com:22",
            "the owner hasn't allowed web.example.com over SSH: unless they said no to it, \
             ask with t3_dispatch, action `site`, with `ssh` true",
        ),
        (
            "git.example.com:443",
            "the owner hasn't allowed git.example.com: ask with t3_dispatch, action `site`",
        ),
        ("no.example.com:22", "the owner said no to no.example.com"),
    ] {
        let answer = r.answer(target);
        assert!(
            answer.starts_with(&format!("HTTP/1.1 403 {says}\r\n")),
            "{target}: {answer}"
        );
    }
    assert!(r.untouched());

    let (near, mut far) = r.open("Git.example.com:22");
    far.write_all(b"SSH-2.0-test\r\n").unwrap();
    drop(far);
    assert_eq!(rest(near), "SSH-2.0-test\r\n");
    assert_eq!(
        *r.net.dialled.lock().unwrap(),
        ["140.82.112.3:22".parse().unwrap()]
    );
    let end = r.ended();
    assert!(
        end.contains(r#""host":"git.example.com","port":22,"#),
        "{end}"
    );
    let allowed = r
        .lines()
        .into_iter()
        .find(|l| l.contains(r#""allow""#))
        .unwrap();
    assert!(
        allowed.contains(r#""port":22,"route":null,"decision":"allow","reason":"a site the owner allows over SSH""#),
        "{allowed}"
    );

    // All sites is never SSH, and lists older than SSH sites open https as ever.
    let all = dispatcher(lists(true, &[], &[]));
    assert!(
        all.answer("git.example.com:22")
            .contains("over SSH: unless they said no")
    );
    assert!(all.untouched());
    let older = dispatcher(Lists {
        ssh: None,
        ..lists(true, &[], &[])
    });
    let answer = older.answer("git.example.com:22");
    assert!(
        answer.starts_with(
            "HTTP/1.1 503 this server can't open sites over SSH yet: it needs an update"
        ),
        "{answer}"
    );
    assert!(older.untouched());
    older.open("git.example.com:443");
}

#[test]
fn a_site_that_leads_anywhere_near_is_never_dialled() {
    let hosts = [
        "private.example.com",
        "metadata.example.com",
        "mixed.example.com",
        "machine.example.com",
        "neighbour.example.com",
        "router.example.com",
    ];
    let r = dispatcher(over_ssh(&hosts, lists(false, &[], &[])));
    for host in hosts {
        let answer = r.answer(&format!("{host}:22"));
        assert!(
            answer.starts_with("HTTP/1.1 403 the host resolves to"),
            "{host}: {answer}"
        );
    }
    assert!(r.net.dialled.lock().unwrap().is_empty());

    let r = dispatcher(lists(true, &[], &[]));
    for (host, status) in [
        ("private.example.com", 403),
        ("metadata.example.com", 403),
        ("mixed.example.com", 403),
        // This machine's own address, one in its interface's network, and the config's.
        ("machine.example.com", 403),
        ("neighbour.example.com", 403),
        ("v6.example.com", 403),
        ("router.example.com", 403),
        ("mapped.example.com", 403),
        ("nowhere.example.com", 502),
        ("unknown.example.com", 502),
    ] {
        let answer = r.answer(&format!("{host}:443"));
        assert!(
            answer.starts_with(&format!("HTTP/1.1 {status} ")),
            "{host}: {answer}"
        );
    }
    assert!(r.net.dialled.lock().unwrap().is_empty());
    assert!(r.lines().iter().all(|l| l.contains(r#""deny""#)));
    assert_eq!(r.lines().len(), 10);
}

#[test]
fn nothing_is_dialled_unlogged_and_a_failed_dial_leaves_one_line() {
    let r = dispatcher(lists(true, &[], &[]));
    r.log.fail.store(true, Ordering::SeqCst);
    let answer = r.answer("example.com:443");
    assert!(answer.starts_with("HTTP/1.1 503 "), "{answer}");
    assert!(answer.ends_with("loop-proxy: can't log the request\n"));
    assert!(r.net.dialled.lock().unwrap().is_empty());
    r.log.fail.store(false, Ordering::SeqCst);
    *r.net.far.lock().unwrap() = None;
    let answer = r.answer("example.com:443");
    assert!(answer.starts_with("HTTP/1.1 502 "), "{answer}");
    assert_eq!(r.lines().len(), 1);
}

#[test]
fn a_tunnel_closes_once_its_site_is_refused_or_the_lists_can_t_be_had() {
    for later in [Some(lists(true, &[], &["example.com"])), None] {
        let r = dispatcher(lists(false, &["example.com"], &[]));
        let (near, far) = r.open("example.com:443");
        *r.sites.lists.lock().unwrap() = later;
        let started = Instant::now();
        assert_eq!(rest(near), "");
        assert_eq!(rest(far), "");
        let took = started.elapsed();
        assert!(took < Duration::from_secs(12), "{took:?}");
        r.ended();
    }
}

#[test]
fn an_ssh_tunnel_closes_once_its_site_is_taken_back_though_https_stays_open() {
    let open = lists(true, &["git.example.com"], &[]);
    let r = dispatcher(over_ssh(&["git.example.com"], open.clone()));
    let (near, far) = r.open("git.example.com:22");
    let (_web, _web_far) = r.open("git.example.com:443");
    *r.sites.lists.lock().unwrap() = Some(open);
    let started = Instant::now();
    assert_eq!(rest(near), "");
    assert_eq!(rest(far), "");
    let took = started.elapsed();
    assert!(took < Duration::from_secs(12), "{took:?}");
    assert!(r.ended().contains(r#""port":22"#));
    thread::sleep(OVER_FIVE);
    let ends = r
        .lines()
        .iter()
        .filter(|l| l.contains("\"tunnel\""))
        .count();
    assert_eq!(ends, 1);
}

#[test]
fn a_site_refused_while_its_name_is_looked_up_is_not_dialled() {
    let r = dispatcher(lists(false, &["slow.example.com"], &[]));
    let box_end = r.connect("slow.example.com:443");
    wait_for(|| !r.net.resolved.lock().unwrap().is_empty());
    *r.sites.lists.lock().unwrap() = Some(lists(true, &[], &["slow.example.com"]));
    let answer = rest(box_end);
    assert!(
        answer.starts_with("HTTP/1.1 403 the owner said no to slow.example.com"),
        "{answer}"
    );
    assert!(r.net.dialled.lock().unwrap().is_empty());
    let lines = r.lines();
    assert!(lines.len() == 1 && lines[0].contains("deny"), "{lines:?}");
}

#[test]
fn a_session_that_ends_while_the_lists_are_asked_for_is_not_logged_as_allowed() {
    let r = dispatcher(lists(true, &[], &[]));
    let box_end = r.connect("slow.example.com:443");
    wait_for(|| !r.net.resolved.lock().unwrap().is_empty());
    // The lists are asked for again after the lookup, and the answer waits for this.
    let answer = r.sites.lists.lock().unwrap();
    // Its `asked` is held while it waits.
    wait_for(|| r.sites.asked.try_lock().is_err());
    r.session.finish();
    drop(answer);
    let answer = rest(box_end);
    assert!(
        answer.starts_with("HTTP/1.1 403 the box's session has ended"),
        "{answer}"
    );
    assert!(r.net.dialled.lock().unwrap().is_empty());
    let lines = r.lines();
    assert!(lines.len() == 1 && lines[0].contains("deny"), "{lines:?}");
}

#[test]
fn a_site_refused_while_one_address_fails_is_not_dialled_at_the_next() {
    let r = dispatcher(lists(false, &["two.example.com"], &[]));
    let box_end = r.connect("two.example.com:443");
    wait_for(|| !r.net.dialled.lock().unwrap().is_empty());
    *r.sites.lists.lock().unwrap() = Some(lists(true, &[], &["two.example.com"]));
    let answer = rest(box_end);
    assert!(
        answer.starts_with("HTTP/1.1 403 the owner said no to two.example.com"),
        "{answer}"
    );
    assert_eq!(r.net.dialled.lock().unwrap().len(), 1);
}

#[test]
fn a_box_is_told_why_a_site_it_reached_too_late_is_closed() {
    let refuse =
        |r: &Rig| *r.sites.lists.lock().unwrap() = Some(lists(true, &[], &["*.example.com"]));
    let end = |r: &Rig| r.session.finish();
    let late = |why: &str, then: &dyn Fn(&Rig)| {
        let r = dispatcher(lists(true, &[], &[]));
        let box_end = r.connect("late.example.com:443");
        wait_for(|| !r.net.dialled.lock().unwrap().is_empty());
        then(&r);
        let answer = rest(box_end);
        assert!(
            answer.starts_with(&format!("HTTP/1.1 403 {why}")),
            "{answer}"
        );
        assert_eq!(rest(r.far.accept().unwrap().0), "");
    };
    thread::scope(|threads| {
        threads.spawn(|| late("the owner said no to late.example.com", &refuse));
        threads.spawn(|| late("the box's session has ended", &end));
    });
}

#[test]
fn a_tunnel_closes_with_its_session() {
    let r = dispatcher(lists(true, &[], &[]));
    let (near, far) = r.open("example.com:443");
    // One whose far side has ended its sending closes too.
    let (half, half_far) = r.open("other.example.com:443");
    half_far.shutdown(Shutdown::Write).unwrap();
    r.session.finish();
    let started = Instant::now();
    for end in [near, far, half, half_far] {
        assert_eq!(rest(end), "");
    }
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn tunnels_share_one_answer_for_a_while() {
    let r = dispatcher(lists(true, &[], &[]));
    let open: Vec<_> = (0..8).map(|_| r.open("example.com:443")).collect();
    assert_eq!(r.sites.asked.lock().unwrap().len(), 1);
    drop(open);
}
