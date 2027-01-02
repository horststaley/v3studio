//! A box's requests through the proxy, over loopback TCP standing in for the box's socket, with a
//! fake resolver and dialler, and fake upstreams on this machine.

use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use loop_proxy::config::{Config, ConfigFile};
use loop_proxy::http::MAX_HEAD;
use loop_proxy::log::MemoryLog;
use loop_proxy::net::{Net, tls_config};
use loop_proxy::proxy::{Proxy, Session, now};
use loop_proxy::secret::Secret;
use loop_proxy::usage::{Basis, Charge, Why};
use loop_proxy::warden::{MemorySites, MemorySpending, Refusal};

const KEY: &str = "sk-ant-real-0123456789abcdef";
/// The session's GitHub token, which the proxy adds on GitHub's routes.
const GH_TOKEN: &str = "ghs_session0123456789abcdefghij";
const FIREWORKS_KEY: &str = "fw-real-0123456789abcdef";

/// Resolves names from a table, and dials every address to one local server.
struct FakeNet {
    names: BTreeMap<String, Vec<SocketAddr>>,
    /// Every name the proxy asked to resolve.
    resolved: Mutex<Vec<String>>,
    target: Mutex<Option<SocketAddr>>,
    dialled: Mutex<Vec<SocketAddr>>,
    /// This machine's own addresses, as the fake has it.
    own: Mutex<Vec<IpAddr>>,
    /// How long each dial takes.
    delay: Mutex<Duration>,
    /// How long each name takes to resolve.
    resolving: Mutex<Duration>,
    /// The certificates the proxy trusts.
    roots: Mutex<Vec<rustls::pki_types::CertificateDer<'static>>>,
    /// Whether the proxy's connections get small send buffers, so a host that doesn't read
    /// holds its writes up.
    small: Mutex<bool>,
}

/// Shrinks a socket's send or receive buffer.
fn shrink(fd: std::os::fd::RawFd, option: libc::c_int) {
    // The kernel raises it to its least.
    let size: libc::c_int = 512;
    // SAFETY: `fd` is an open socket, and the option's value is a c_int that outlives the call.
    let set = unsafe {
        libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            option,
            (&raw const size).cast(),
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
    assert_eq!(set, 0);
}

impl Net for FakeNet {
    fn resolve(&self, host: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        self.resolved.lock().unwrap().push(host.to_owned());
        thread::sleep(*self.resolving.lock().unwrap());
        self.names
            .get(host)
            .map(|addrs| {
                addrs
                    .iter()
                    .map(|a| SocketAddr::new(a.ip(), port))
                    .collect()
            })
            .ok_or_else(|| io::ErrorKind::NotFound.into())
    }
    fn dial(&self, addr: SocketAddr) -> io::Result<TcpStream> {
        self.dialled.lock().unwrap().push(addr);
        thread::sleep(*self.delay.lock().unwrap());
        let stream = if addr.ip().is_loopback() {
            TcpStream::connect(addr)?
        } else {
            let target = self
                .target
                .lock()
                .unwrap()
                .ok_or(io::ErrorKind::ConnectionRefused)?;
            TcpStream::connect(target)?
        };
        if *self.small.lock().unwrap() {
            use std::os::fd::AsRawFd;
            shrink(stream.as_raw_fd(), libc::SO_SNDBUF);
        }
        Ok(stream)
    }
    fn tls(&self) -> Arc<rustls::ClientConfig> {
        let mut roots = rustls::RootCertStore::empty();
        for cert in self.roots.lock().unwrap().iter() {
            roots.add(cert.clone()).unwrap();
        }
        Arc::new(tls_config(roots))
    }
    fn own(&self) -> io::Result<Vec<IpAddr>> {
        Ok(self.own.lock().unwrap().clone())
    }
}

struct Rig {
    proxy: Arc<Proxy>,
    net: Arc<FakeNet>,
    log: Arc<MemoryLog>,
    spending: Arc<MemorySpending>,
    config: Config,
}

/// The example config with the `anthropic` route sent to a server on this machine at
/// `route_port`, under a path, and unmetered: a route that adds its credential, as any may.
fn rig(route_port: u16, mcp_port: u16) -> Rig {
    let mut config: serde_json::Value = serde_json::from_str(
        &include_str!("../config.example.json")
            .replace("127.0.0.1:3773", &format!("127.0.0.1:{mcp_port}")),
    )
    .unwrap();
    let route = &mut config["routes"]["anthropic"];
    route["upstream"] = format!("http://127.0.0.1:{route_port}/base").into();
    route.as_object_mut().unwrap().remove("usage");
    rig_from(&config.to_string())
}

/// The example config with `route` sent to a server on this machine at `port`.
fn rig_route(route: &str, port: u16) -> Rig {
    let mut config: serde_json::Value =
        serde_json::from_str(include_str!("../config.example.json")).unwrap();
    config["routes"][route]["upstream"] = format!("http://127.0.0.1:{port}").into();
    rig_from(&config.to_string())
}

/// The example config as it is: the `anthropic` route goes over TLS to its host's name.
fn tls_rig() -> Rig {
    rig_from(include_str!("../config.example.json"))
}

fn rig_from(text: &str) -> Rig {
    let file: ConfigFile = serde_json::from_str(text).unwrap();
    let config = Config::build(file, |path: &Path| {
        Ok(if path.ends_with("anthropic") {
            format!("{KEY}\n").into_bytes()
        } else if path.ends_with("fireworks") {
            FIREWORKS_KEY.as_bytes().to_vec()
        } else {
            b"sk-openai-0123456789".to_vec()
        })
    })
    .unwrap();
    let public: SocketAddr = "140.82.112.3:0".parse().unwrap();
    let names = BTreeMap::from([
        ("github.com".to_owned(), vec![public]),
        ("api.anthropic.com".to_owned(), vec![public]),
        ("static.crates.io".to_owned(), vec![public]),
        (
            "registry.npmjs.org".to_owned(),
            vec!["127.0.0.1:0".parse().unwrap()],
        ),
        (
            "index.crates.io".to_owned(),
            vec![public, "[fd00:ec2::254]:0".parse().unwrap()],
        ),
        (
            "api.github.com".to_owned(),
            vec!["169.254.169.254:0".parse().unwrap()],
        ),
    ]);
    let net = Arc::new(FakeNet {
        names,
        resolved: Mutex::new(Vec::new()),
        target: Mutex::new(None),
        dialled: Mutex::new(Vec::new()),
        own: Mutex::new(Vec::new()),
        delay: Mutex::new(Duration::ZERO),
        resolving: Mutex::new(Duration::ZERO),
        roots: Mutex::new(Vec::new()),
        small: Mutex::new(false),
    });
    let log = Arc::new(MemoryLog::default());
    let spending = Arc::new(MemorySpending::default());
    let proxy = Arc::new(Proxy {
        net: net.clone(),
        log: log.clone(),
        spending: spending.clone(),
        sites: Arc::new(MemorySites::default()),
        own_addresses: config.own_addresses.clone(),
    });
    Rig {
        proxy,
        net,
        log,
        spending,
        config,
    }
}

impl Rig {
    fn session(&self, expires_at: u64) -> Session {
        Session::new(
            "run-1".into(),
            "build".into(),
            "owner/repo".into(),
            self.config.allowlist("owner/repo").unwrap(),
            expires_at,
            u64::MAX,
            Secret::new(GH_TOKEN.as_bytes().to_vec()),
        )
    }

    /// A connection from the box, served by the proxy in a thread of its own.
    fn connect(&self) -> TcpStream {
        self.connect_until(now() + 3600)
    }

    fn connect_until(&self, expires_at: u64) -> TcpStream {
        self.connect_to(Arc::new(self.session(expires_at)))
    }

    /// A connection from the box, in `session`, which the test may renew or end.
    fn connect_to(&self, session: Arc<Session>) -> TcpStream {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let proxy = Arc::clone(&self.proxy);
        thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            proxy.serve(Box::new(stream), &session);
        });
        let client = TcpStream::connect(addr).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        client
    }

    fn lines(&self) -> Vec<String> {
        self.log.lines.lock().unwrap().clone()
    }
}

/// The `authorization` header the proxy adds for a session's GitHub token.
fn github_header(token: &str) -> String {
    let encoded = loop_proxy::secret::base64(format!("x-access-token:{token}").as_bytes());
    format!(
        "authorization: Basic {}\r\n",
        std::str::from_utf8(encoded.expose()).unwrap()
    )
}

fn read_all(mut s: TcpStream) -> String {
    let mut out = Vec::new();
    let _ = s.read_to_end(&mut out);
    String::from_utf8_lossy(&out).into_owned()
}

/// A server that answers each connection with `answer`, after recording the whole request it
/// was sent (up to the end of its body or the client's close).
fn upstream(answer: &'static [u8]) -> (u16, Arc<Mutex<Vec<Vec<u8>>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&seen);
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            stream
                .set_read_timeout(Some(Duration::from_millis(500)))
                .unwrap();
            let mut got = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                match stream.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        got.extend_from_slice(&buf[..n]);
                        if done(&got) {
                            break;
                        }
                    }
                }
            }
            record.lock().unwrap().push(got);
            let _ = stream.write_all(answer);
        }
    });
    (port, seen)
}

/// Whether a request is whole: its head, and a chunked body's end or a length's worth.
fn done(got: &[u8]) -> bool {
    let text = String::from_utf8_lossy(got);
    let Some(end) = text.find("\r\n\r\n") else {
        return false;
    };
    let head = text[..end].to_ascii_lowercase();
    if head.contains("transfer-encoding: chunked") {
        return text.ends_with("0\r\n\r\n");
    }
    match head
        .lines()
        .find_map(|l| l.strip_prefix("content-length: "))
    {
        Some(n) => got.len() >= end + 4 + n.trim().parse::<usize>().unwrap(),
        None => true,
    }
}

#[test]
fn refuses_every_connect_and_logs_it() {
    // The proxy makes every connection itself: a CONNECT reaches nothing, whatever host it
    // names, a route's own among them, and whatever the box sends after it.
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let r = rig(port, 1);
    *r.net.target.lock().unwrap() = Some(format!("127.0.0.1:{port}").parse().unwrap());
    let targets = [
        "github.com:443",
        "api.anthropic.com:443",
        "example.com:443",
        "github.com:80",
        "140.82.112.3:443",
        "anthropic.loop.internal:80",
    ];
    for target in targets {
        let mut c = r.connect();
        write!(
            c,
            "CONNECT {target} HTTP/1.1\r\nhost: {target}\r\n\r\n\x16\x03\x01\x00\x05hello GET / HTTP/1.1\r\n\r\n"
        )
        .unwrap();
        let answer = read_all(c);
        assert!(answer.starts_with("HTTP/1.1 403"), "{target}: {answer}");
        assert!(answer.contains("no CONNECT"), "{target}: {answer}");
    }
    assert!(r.net.dialled.lock().unwrap().is_empty());
    assert!(seen.lock().unwrap().is_empty());
    let lines = r.lines();
    assert_eq!(lines.len(), targets.len(), "{lines:?}");
    assert!(
        lines
            .iter()
            .all(|l| l.contains(r#""kind":"connect""#) && l.contains(r#""decision":"deny""#))
    );
    assert!(
        lines[0].contains(r#""host":"github.com","port":443"#),
        "{}",
        lines[0]
    );
    assert!(lines[0].contains(r#""run":"run-1","step":"build","repo":"owner/repo""#));
}

#[test]
fn refuses_a_host_that_is_no_route_and_logs_it() {
    let r = rig(1, 1);
    for target in [
        "http://example.com/",
        "http://github.com/o/r.git/info/refs",
        "http://github.loop.internal.evil.com/",
        "http://evil.com/.loop.internal/",
        "http://registry.npmjs.org:443/",
    ] {
        let mut c = r.connect();
        write!(c, "GET {target} HTTP/1.1\r\n\r\n").unwrap();
        let answer = read_all(c);
        assert!(answer.starts_with("HTTP/1.1 403"), "{target}: {answer}");
    }
    assert!(r.net.dialled.lock().unwrap().is_empty());
    let lines = r.lines();
    assert_eq!(lines.len(), 5);
    assert!(lines.iter().all(|l| l.contains(r#""decision":"deny""#)));
    assert!(lines[0].contains(r#""host":"example.com""#));
}

#[test]
fn refuses_a_route_whose_host_resolves_off_the_public_internet() {
    let r = rig(1, 1);
    for route in ["npm", "github-api", "crates-index"] {
        let mut c = r.connect();
        write!(c, "GET http://{route}.loop.internal/x HTTP/1.1\r\n\r\n").unwrap();
        let answer = read_all(c);
        assert!(answer.starts_with("HTTP/1.1 502"), "{route}: {answer}");
        assert!(answer.contains("off the public internet"), "{answer}");
    }
    assert!(r.net.dialled.lock().unwrap().is_empty());
}

#[test]
fn refuses_addresses_and_anything_but_routes_over_plain_http() {
    let r = rig(1, 1);
    for (request, status) in [
        ("CONNECT [::1]:443 HTTP/1.1\r\n\r\n", "403"),
        ("CONNECT github.com HTTP/1.1\r\n\r\n", "403"),
        ("GET http://github.com/ HTTP/1.1\r\n\r\n", "403"),
        ("GET http://140.82.112.3/ HTTP/1.1\r\n\r\n", "403"),
        ("GET http://127.0.0.1:9/ HTTP/1.1\r\n\r\n", "403"),
        ("GET http://nope.loop.internal/ HTTP/1.1\r\n\r\n", "403"),
        (
            "GET http://anthropic.loop.internal:8080/ HTTP/1.1\r\n\r\n",
            "403",
        ),
        ("GET / HTTP/1.1\r\nhost: github.com\r\n\r\n", "400"),
        (
            "GET /x HTTP/1.1\r\nhost: github.loop.internal\r\n\r\n",
            "400",
        ),
        ("GET https://github.com/ HTTP/1.1\r\n\r\n", "400"),
        ("GET http://github.com/ HTTP/1.0\r\n\r\n", "400"),
    ] {
        let mut c = r.connect();
        c.write_all(request.as_bytes()).unwrap();
        let answer = read_all(c);
        assert!(
            answer.starts_with(&format!("HTTP/1.1 {status}")),
            "{request:?}: {answer}"
        );
    }
    assert!(r.net.dialled.lock().unwrap().is_empty());
}

#[test]
fn adds_the_route_s_credential_and_never_lets_the_box_s_through() {
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: keep-alive\r\n\r\ndata: hello\n\n");
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(
        b"POST http://anthropic.loop.internal/v1/messages?beta=true HTTP/1.1\r\n\
          host: anthropic.loop.internal\r\n\
          x-api-key: box-placeholder\r\n\
          authorization: Bearer box-placeholder\r\n\
          proxy-authorization: Basic eDp5\r\n\
          accept-encoding: gzip\r\n\
          connection: keep-alive, x-hop\r\n\
          x-hop: 1\r\n\
          anthropic-version: 2023-06-01\r\n\
          transfer-encoding: chunked\r\n\r\n\
          5\r\nhello\r\n0\r\n\r\n",
    )
    .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200 OK\r\n"), "{answer}");
    assert!(answer.contains("connection: close\r\n"));
    assert!(!answer.contains("keep-alive"));
    assert!(answer.ends_with("data: hello\n\n"));
    let sent = String::from_utf8(seen.lock().unwrap()[0].clone()).unwrap();
    assert!(
        sent.starts_with("POST /base/v1/messages?beta=true HTTP/1.1\r\n"),
        "{sent}"
    );
    assert!(
        sent.contains(&format!("\r\nx-api-key: {KEY}\r\n")),
        "{sent}"
    );
    assert!(sent.contains(&format!("host: 127.0.0.1:{port}\r\n")));
    assert!(sent.contains("anthropic-version: 2023-06-01\r\n"));
    assert!(sent.contains("accept-encoding: identity\r\n"));
    assert!(sent.contains("transfer-encoding: chunked\r\n"));
    assert!(sent.ends_with("\r\n\r\n5\r\nhello\r\n0\r\n\r\n"));
    for gone in [
        "box-placeholder",
        "proxy-authorization",
        "x-hop",
        "gzip",
        "keep-alive",
    ] {
        assert!(!sent.contains(gone), "{gone} reached the host: {sent}");
    }
    let lines = r.lines();
    assert_eq!(lines.len(), 1);
    assert!(lines[0].contains(r#""kind":"route""#) && lines[0].contains(r#""route":"anthropic""#));
    assert!(!lines[0].contains(KEY) && !lines[0].contains("/v1/messages"));
}

#[test]
fn cuts_an_answer_that_quotes_the_credential() {
    let quoted: &'static [u8] = Box::leak(
        format!(
            "HTTP/1.1 401 Unauthorized\r\ncontent-length: 60\r\n\r\n{{\"error\":\"bad key {KEY}\"}}"
        )
        .into_bytes()
        .into_boxed_slice(),
    );
    let (port, _) = upstream(quoted);
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(!answer.contains(KEY), "{answer}");
    assert!(!answer.contains("sk-ant-real"), "{answer}");
    let lines = r.lines();
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(lines[1].contains(r#""decision":"cut""#));
    assert!(lines.iter().all(|l| !l.contains(KEY)));

    // Split across the head and the body, too. The head ends with a blank line, which no
    // credential holds, so no run of it can span the two: the body's part, a run of its own, is
    // cut, and the head's, shorter than a run, is no more than any answer may hold anywhere.
    let split: &'static [u8] = Box::leak(
        format!(
            "HTTP/1.1 200 OK\r\nx-echo: {}\r\n\r\n{}",
            &KEY[..10],
            &KEY[10..]
        )
        .into_bytes()
        .into_boxed_slice(),
    );
    let (port, _) = upstream(split);
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(!answer.contains(&KEY[10..]), "{answer}");
    const { assert!(10 < loop_proxy::secret::RUN) };
}

#[test]
fn withholds_a_quote_split_across_two_reads_whole() {
    // The host sends the credential's first 15 characters, then the rest a moment later, so the
    // proxy reads them apart: the box gets none of the quote, its start included.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut got = Vec::new();
        let mut buf = [0u8; 4096];
        while !done(&got) {
            match stream.read(&mut buf) {
                Ok(0) | Err(_) => return,
                Ok(n) => got.extend_from_slice(&buf[..n]),
            }
        }
        let first = format!("HTTP/1.1 200 OK\r\n\r\npadding {}", &KEY[..15]);
        let _ = stream.write_all(first.as_bytes());
        thread::sleep(Duration::from_millis(300));
        let _ = stream.write_all(format!("{} tail", &KEY[15..]).as_bytes());
    });
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert!(answer.contains("padding"), "{answer}");
    assert!(!answer.contains(&KEY[..4]), "{answer}");
    assert!(!answer.contains("tail"), "{answer}");
    assert!(r.lines()[1].contains(r#""decision":"cut""#));
}

#[test]
fn an_answer_s_last_bytes_still_reach_the_box() {
    // Holding back the end of each piece loses nothing of an answer that quotes nothing.
    let (port, _) = upstream(b"HTTP/1.1 200 OK\r\n\r\nshort");
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.ends_with("\r\n\r\nshort"), "{answer}");
}

#[test]
fn meets_a_box_s_expect_100_continue_itself() {
    // A client that waits for `100 Continue` before its body gets it from the proxy; the host
    // isn't asked for it.
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(
        b"POST http://anthropic.loop.internal/v1/messages HTTP/1.1\r\ncontent-length: 5\r\nexpect: 100-continue\r\n\r\n",
    )
    .unwrap();
    let mut interim = [0u8; 25];
    c.read_exact(&mut interim).unwrap();
    assert_eq!(&interim, b"HTTP/1.1 100 Continue\r\n\r\n");
    c.write_all(b"hello").unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    let seen = seen.lock().unwrap();
    let got = String::from_utf8_lossy(&seen[0]);
    assert!(got.ends_with("\r\n\r\nhello"), "{got}");
    assert!(!got.to_ascii_lowercase().contains("expect"), "{got}");
}

#[test]
fn a_host_that_stops_reading_gets_nothing_after_the_ticket_ends() {
    // The host takes the connection, then reads nothing until well after the ticket ends; the
    // box's head is larger than the sockets' buffers, with the credential after its padding. The
    // proxy's write gives up when the ticket ends, so the credential never reaches the host.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    {
        use std::os::fd::AsRawFd;
        shrink(listener.as_raw_fd(), libc::SO_RCVBUF);
    }
    let port = listener.local_addr().unwrap().port();
    let ends = now() + 2;
    let seen = Arc::new(Mutex::new(None));
    let record = Arc::clone(&seen);
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        while now() < ends + 2 {
            thread::sleep(Duration::from_millis(50));
        }
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut got = Vec::new();
        let _ = stream.read_to_end(&mut got);
        *record.lock().unwrap() = Some(got);
    });
    let r = rig(port, 1);
    *r.net.small.lock().unwrap() = true;
    let mut c = r.connect_until(ends);
    let head = format!(
        "GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\nx-pad: {}\r\n\r\n",
        "a".repeat(60_000)
    );
    c.write_all(head.as_bytes()).unwrap();
    let answer = read_all(c);
    assert!(!answer.starts_with("HTTP/1.1 200"), "{answer}");
    let until = Instant::now() + Duration::from_secs(10);
    while seen.lock().unwrap().is_none() && Instant::now() < until {
        thread::sleep(Duration::from_millis(50));
    }
    let got = seen.lock().unwrap().take().expect("the host read");
    assert!(
        got.starts_with(b"GET /base/v1/models "),
        "the host got {} bytes",
        got.len()
    );
    assert!(
        !String::from_utf8_lossy(&got).contains(KEY),
        "the host got the credential after the session ended"
    );
}

#[test]
fn refuses_a_body_framed_two_ways_before_the_host_sees_it() {
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(
        b"POST http://anthropic.loop.internal/v1 HTTP/1.1\r\ncontent-length: 4\r\ntransfer-encoding: chunked\r\n\r\n0\r\n\r\nGET /x HTTP/1.1\r\n\r\n",
    )
    .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 400"), "{answer}");
    // Refused before the host was even dialled.
    assert!(r.net.dialled.lock().unwrap().is_empty());
    assert!(seen.lock().unwrap().is_empty());

    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/../admin HTTP/1.1\r\n\r\n")
        .unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 400"));
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/ws HTTP/1.1\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n").unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 400"));
    assert!(r.net.dialled.lock().unwrap().is_empty());
}

#[test]
fn reaches_studio_s_mcp_endpoint_and_nothing_else_of_studio() {
    let (mcp_port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}");
    let r = rig(1, mcp_port);
    let mut c = r.connect();
    write!(
        c,
        "POST http://127.0.0.1:{mcp_port}/mcp HTTP/1.1\r\nauthorization: Bearer box-own-mcp-token\r\ncontent-length: 2\r\n\r\n{{}}"
    )
    .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    let sent = String::from_utf8(seen.lock().unwrap()[0].clone()).unwrap();
    assert!(sent.starts_with("POST /mcp HTTP/1.1\r\n"));
    // The box's own MCP credential, which V3 Studio gave it, goes through as it is.
    assert!(sent.contains("authorization: Bearer box-own-mcp-token\r\n"));
    for path in [
        "/api/auth/session",
        "/mcp/../api",
        "/mcpx",
        "/mcp/%2e%2e/api",
    ] {
        let mut c = r.connect();
        write!(c, "GET http://127.0.0.1:{mcp_port}{path} HTTP/1.1\r\n\r\n").unwrap();
        assert!(read_all(c).starts_with("HTTP/1.1 403"), "{path}");
    }
    let mut c = r.connect();
    write!(c, "GET http://localhost:{mcp_port}/mcp HTTP/1.1\r\n\r\n").unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 403"));
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[test]
fn refuses_everything_once_the_ticket_expires() {
    let r = rig(1, 1);
    let mut c = r.connect_until(now().saturating_sub(1));
    c.write_all(b"GET http://github.loop.internal/o/r.git/info/refs HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
    assert!(answer.contains("expired"));
    assert!(r.net.dialled.lock().unwrap().is_empty());
}

#[test]
fn serves_a_ticket_whose_end_is_past_what_the_clock_holds() {
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
    let r = rig(port, 1);
    for expires_at in [(1 << 63) - 1, 1 << 63, u64::MAX] {
        let mut c = r.connect_until(expires_at);
        c.write_all(
            b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\
              host: anthropic.loop.internal\r\n\r\n",
        )
        .unwrap();
        let answer = read_all(c);
        assert!(
            answer.starts_with("HTTP/1.1 200 OK\r\n"),
            "{expires_at}: {answer}"
        );
        assert!(answer.ends_with("\r\n\r\nok"), "{expires_at}: {answer}");
    }
    assert_eq!(seen.lock().unwrap().len(), 3);
}

#[test]
fn reaches_nothing_when_the_log_can_t_be_written() {
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let r = rig(port, 1);
    *r.net.target.lock().unwrap() = Some(format!("127.0.0.1:{port}").parse().unwrap());
    r.log.fail.store(true, Ordering::SeqCst);
    let mut c = r.connect();
    c.write_all(b"GET http://github.loop.internal/o/r.git/info/refs HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 503"), "{answer}");
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1 HTTP/1.1\r\n\r\n")
        .unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 503"));
    // Nothing was even connected to: the line comes before the dial.
    assert!(r.net.dialled.lock().unwrap().is_empty());
    assert!(seen.lock().unwrap().is_empty());
}

/// The body of an answer, after its head.
fn body_of(answer: &str) -> &str {
    answer.split_once("\r\n\r\n").map_or("", |(_, body)| body)
}

/// A chunked answer's body, decoded; `None` if it has no last chunk, as one cut short hasn't.
fn chunked_body_of(answer: &str) -> Option<String> {
    assert!(
        answer
            .to_ascii_lowercase()
            .contains("\r\ntransfer-encoding: chunked\r\n"),
        "{answer}"
    );
    assert!(
        !answer.to_ascii_lowercase().contains("content-length"),
        "{answer}"
    );
    let mut rest = body_of(answer);
    let mut body = String::new();
    loop {
        let (size, after) = rest.split_once("\r\n")?;
        let size = usize::from_str_radix(size, 16).unwrap();
        if size == 0 {
            assert_eq!(after, "\r\n", "{answer}");
            return Some(body);
        }
        body.push_str(after.get(..size)?);
        rest = after[size..].strip_prefix("\r\n")?;
    }
}

#[test]
fn reads_a_chunked_answer_as_the_box_will() {
    // A chunked answer goes on decoded, so no chunk's framing hides the credential between two
    // pieces of it from the proxy.
    let mut chunked = String::from("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n");
    for piece in KEY.as_bytes().chunks(6) {
        chunked.push_str(&format!(
            "{:x}\r\n{}\r\n",
            piece.len(),
            String::from_utf8_lossy(piece)
        ));
    }
    chunked.push_str("0\r\n\r\n");
    let (port, _) = upstream(Box::leak(chunked.into_bytes().into_boxed_slice()));
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(!answer.contains(&KEY[..16]), "{answer}");
    let lines = r.lines();
    assert!(lines[1].contains(r#""decision":"cut""#), "{lines:?}");

    // An ordinary chunked answer reaches the box whole, chunked afresh.
    let (port, _) = upstream(
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6;x=y\r\n world\r\n0\r\ntrailer: 1\r\n\r\n",
    );
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert_eq!(chunked_body_of(&answer).as_deref(), Some("hello world"));
    assert!(!answer.contains("trailer"), "{answer}");
}

#[test]
fn an_answer_cut_short_reaches_the_box_cut_short() {
    // A body the box gets chunked ends with the last chunk only when the host's ended whole, so
    // the box can tell one the host cut short from a whole one.
    for (route, target, answer, whole) in [
        // Chunked at the host: whole, and cut short.
        (
            "npm",
            "http://npm.loop.internal/x",
            &b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n"[..],
            Some("hello"),
        ),
        (
            "npm",
            "http://npm.loop.internal/x",
            b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n9\r\nwor",
            None,
        ),
        // A length the proxy rewrites, and so can't pass on: whole, and cut short.
        (
            "crates-index",
            "http://crates-index.loop.internal/config.json",
            b"HTTP/1.1 200 OK\r\ncontent-length: 11\r\n\r\n{\"ok\":true}",
            Some("{\"ok\":true}"),
        ),
        (
            "crates-index",
            "http://crates-index.loop.internal/config.json",
            b"HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\n{\"ok\":true}",
            None,
        ),
    ] {
        let (port, _) = upstream(answer);
        let r = rig_route(route, port);
        let mut c = r.connect();
        c.write_all(format!("GET {target} HTTP/1.1\r\n\r\n").as_bytes())
            .unwrap();
        let got = read_all(c);
        assert!(got.starts_with("HTTP/1.1 200"), "{got}");
        assert_eq!(chunked_body_of(&got).as_deref(), whole, "{got}");
    }
    // A body the host ends at its close is rewritten and ends at the box's close too: nothing
    // tells whether it was whole, so no last chunk claims it was.
    let (port, _) =
        upstream(b"HTTP/1.1 200 OK\r\n\r\n{\"dl\":\"https://static.crates.io/crates\"}");
    let r = rig_route("crates-index", port);
    let mut c = r.connect();
    c.write_all(b"GET http://crates-index.loop.internal/config.json HTTP/1.1\r\n\r\n")
        .unwrap();
    let got = read_all(c);
    assert!(got.starts_with("HTTP/1.1 200"), "{got}");
    assert!(
        !got.to_ascii_lowercase().contains("transfer-encoding"),
        "{got}"
    );
    assert!(
        !got.to_ascii_lowercase().contains("content-length"),
        "{got}"
    );
    assert_eq!(
        body_of(&got),
        "{\"dl\":\"http://crates.loop.internal/crates\"}"
    );
    // A length the proxy passes on stays the box's measure of a whole body.
    let (port, _) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\nshort");
    let r = rig_route("npm", port);
    let mut c = r.connect();
    c.write_all(b"GET http://npm.loop.internal/x HTTP/1.1\r\n\r\n")
        .unwrap();
    let got = read_all(c);
    assert!(got.contains("\r\ncontent-length: 1000\r\n"), "{got}");
    assert!(
        !got.to_ascii_lowercase().contains("transfer-encoding"),
        "{got}"
    );
    // Nor can the host take it away by naming it its connection's own: the answer is refused.
    let (port, _) = upstream(
        b"HTTP/1.1 200 OK\r\nconnection: content-length\r\ncontent-length: 1000\r\n\r\nshort",
    );
    let r = rig_route("npm", port);
    let mut c = r.connect();
    c.write_all(b"GET http://npm.loop.internal/x HTTP/1.1\r\n\r\n")
        .unwrap();
    let got = read_all(c);
    assert!(got.starts_with("HTTP/1.1 502"), "{got}");
    assert!(!got.contains("short"), "{got}");
}

#[test]
fn refuses_a_compressed_answer_on_a_route() {
    // The proxy asks for an uncompressed answer; one that comes compressed anyway could hide the
    // credential from it, so the box gets none of it.
    let (port, _) = upstream(
        b"HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 4\r\n\r\n\x1f\x8b\x08\x00",
    );
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 502"), "{answer}");
    assert!(answer.contains("compressed"), "{answer}");
}

#[test]
fn a_github_answer_that_quotes_the_session_s_token_is_cut_and_a_compressed_one_refused() {
    // The token itself, its base64, and the header's: any of them, the box gets none of.
    let header = loop_proxy::secret::base64(format!("x-access-token:{GH_TOKEN}").as_bytes());
    let header = std::str::from_utf8(header.expose()).unwrap().to_owned();
    let encoded = loop_proxy::secret::base64(GH_TOKEN.as_bytes());
    let encoded = std::str::from_utf8(encoded.expose()).unwrap().to_owned();
    for quote in [GH_TOKEN.to_owned(), encoded, header] {
        let body = format!("{{\"message\":\"Bad credentials {quote}\"}}");
        let quoted: &'static [u8] = Box::leak(
            format!(
                "HTTP/1.1 401 Unauthorized\r\ncontent-length: {}\r\n\r\n{body}",
                body.len()
            )
            .into_bytes()
            .into_boxed_slice(),
        );
        let (port, _) = upstream(quoted);
        let r = rig_route("github", port);
        let mut c = r.connect();
        c.write_all(b"GET http://github.localhost/o/r.git/info/refs HTTP/1.1\r\n\r\n")
            .unwrap();
        let answer = read_all(c);
        assert!(!answer.contains(&quote[..20]), "{answer}");
        let lines = r.lines();
        assert!(
            lines
                .last()
                .unwrap()
                .contains("the answer quoted a credential the proxy adds"),
            "{lines:?}"
        );
        assert!(lines.iter().all(|l| !l.contains(&quote[..20])), "{lines:?}");
    }
    // One that comes compressed could hide the token from the scan, so the box gets none of it.
    let (port, _) = upstream(
        b"HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 4\r\n\r\n\x1f\x8b\x08\x00",
    );
    let r = rig_route("github", port);
    let mut c = r.connect();
    c.write_all(b"GET http://github.localhost/o/r.git/info/refs HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 502"), "{answer}");
    assert!(answer.contains("compressed"), "{answer}");
}

#[test]
fn a_request_still_coming_when_the_ticket_ends_goes_no_further() {
    // The host records everything it is sent until the proxy hangs up.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&seen);
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        let mut got = Vec::new();
        let _ = stream.read_to_end(&mut got);
        *record.lock().unwrap() = got;
    });
    let r = rig(port, 1);
    let mut c = r.connect_until(now() + 2);
    c.write_all(
        b"POST http://anthropic.loop.internal/v1/messages HTTP/1.1\r\ncontent-length: 10\r\n\r\na",
    )
    .unwrap();
    // The rest comes after the ticket has ended.
    thread::sleep(Duration::from_secs(4));
    let _ = c.write_all(b"bcdefghij");
    let answer = read_all(c);
    assert!(!answer.starts_with("HTTP/1.1 200"), "{answer}");
    let until = Instant::now() + Duration::from_secs(10);
    while seen.lock().unwrap().is_empty() && Instant::now() < until {
        thread::sleep(Duration::from_millis(50));
    }
    // The head went out while the ticket held; what of the body was still in the proxy's buffer
    // when it ended is dropped, not sent.
    let got = String::from_utf8_lossy(&seen.lock().unwrap()).into_owned();
    assert!(
        got.starts_with("POST /base/v1/messages "),
        "the host got {got:?}"
    );
    assert!(got.ends_with("\r\n\r\n"), "the host got {got:?}");
}

#[test]
fn refuses_a_route_whose_host_resolves_to_this_machine_s_own_public_address() {
    let r = rig(1, 1);
    // github.com resolves to 140.82.112.3 here: make that this machine's own.
    *r.net.own.lock().unwrap() = vec!["140.82.112.3".parse().unwrap()];
    let mut c = r.connect();
    c.write_all(b"GET http://github.loop.internal/ HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 502"), "{answer}");
    assert!(answer.contains("resolves to this machine"), "{answer}");
    assert!(r.net.dialled.lock().unwrap().is_empty());
}

#[test]
fn the_machine_s_own_addresses_are_read() {
    let own = loop_proxy::net::own_addresses().unwrap();
    assert!(own.iter().any(IpAddr::is_loopback), "{own:?}");
    // getifaddrs reads them over netlink: a unit that refused the family would leave the proxy
    // refusing every named host.
    let unit = include_str!("../loop-proxy.service");
    let families = unit
        .lines()
        .find_map(|l| l.strip_prefix("RestrictAddressFamilies="))
        .expect("the unit restricts address families");
    assert!(
        families.split_whitespace().any(|f| f == "AF_NETLINK"),
        "{families}"
    );
}

#[test]
fn a_dial_that_ends_after_the_ticket_sends_nothing() {
    // The session ends while the proxy is still connecting: the route's credential never goes
    // out. It lasts 1 to 2 s, so the request is in before it ends; the dial takes 3.
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let r = rig(port, 1);
    *r.net.delay.lock().unwrap() = Duration::from_secs(3);
    let mut c = r.connect_until(now() + 2);
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
    assert!(answer.contains("expired"), "{answer}");
    thread::sleep(Duration::from_millis(700));
    assert!(
        seen.lock()
            .unwrap()
            .iter()
            .all(|got| !String::from_utf8_lossy(got).contains(KEY)),
        "the host got the credential"
    );
    // Logged as allowed before the dial, and then as refused.
    let lines = r.lines();
    assert!(lines[0].contains(r#""decision":"allow""#), "{lines:?}");
    assert!(
        lines.last().unwrap().contains(r#""decision":"deny""#)
            && lines
                .last()
                .unwrap()
                .contains("ended as the host was reached"),
        "{lines:?}"
    );
}

#[test]
fn a_head_still_coming_when_the_ticket_ends_is_dropped() {
    // A box that sends its head a byte at a time doesn't keep the connection past its ticket.
    let r = rig(1, 1);
    let mut c = r.connect_until(now() + 1);
    let started = Instant::now();
    for b in b"GET http://github.loop.internal/ HTTP/1.1\r\n" {
        if c.write_all(&[*b]).is_err() {
            break;
        }
        thread::sleep(Duration::from_millis(150));
    }
    let answer = read_all(c);
    assert!(!answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert!(
        started.elapsed() < Duration::from_secs(9),
        "{:?}",
        started.elapsed()
    );
    assert!(r.net.dialled.lock().unwrap().is_empty());
}

/// What a fake host records, one entry a connection.
type Recorded<T> = Arc<Mutex<Vec<T>>>;

/// A TLS server for `api.anthropic.com` whose certificate the rig's proxy trusts. It holds each
/// handshake until `hold` says go, then records what it was sent and answers `200 ok`.
fn tls_upstream(r: &Rig, hold: fn()) -> Arc<Mutex<Vec<Vec<u8>>>> {
    tls_upstream_as(r, "api.anthropic.com", true, hold).0
}

/// A TLS server with a certificate for `name`, which the proxy trusts if `trusted`. It records
/// what it was sent, and the server name each TLS hello asked for.
fn tls_upstream_as(
    r: &Rig,
    name: &str,
    trusted: bool,
    hold: fn(),
) -> (Recorded<Vec<u8>>, Recorded<String>) {
    let made = rcgen::generate_simple_self_signed(vec![name.to_owned()]).unwrap();
    let cert = made.cert.der().clone();
    let key = rustls::pki_types::PrivateKeyDer::Pkcs8(made.signing_key.serialize_der().into());
    if trusted {
        r.net.roots.lock().unwrap().push(cert.clone());
    }
    // `ring`, as the proxy's own.
    #[allow(deprecated)]
    let provider = rustls::crypto::ring::default_provider();
    let config = Arc::new(
        rustls::ServerConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)
            .unwrap(),
    );
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    *r.net.target.lock().unwrap() = Some(listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let names = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&seen);
    let record_name = Arc::clone(&names);
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut tcp = stream.unwrap();
            hold();
            tcp.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut tls = rustls::ServerConnection::new(Arc::clone(&config)).unwrap();
            let mut got = Vec::new();
            while tls.is_handshaking() {
                if !matches!(tls.complete_io(&mut tcp), Ok((r, w)) if r + w > 0) {
                    break;
                }
            }
            record_name
                .lock()
                .unwrap()
                .push(tls.server_name().unwrap_or_default().to_owned());
            let mut stream = rustls::StreamOwned::new(tls, tcp);
            let mut buf = [0u8; 4096];
            while !done(&got) {
                match stream.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => got.extend_from_slice(&buf[..n]),
                }
            }
            record.lock().unwrap().push(got);
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
            stream.conn.send_close_notify();
            let _ = stream.flush();
        }
    });
    (seen, names)
}

/// Sends a TLS record's header claiming 16 KiB, then a byte of it every 200 ms for 20 s, so a
/// reader that waits for the whole record always has something come before any timeout.
fn trickle(tcp: &mut TcpStream) {
    let _ = tcp.write_all(&[0x17, 0x03, 0x03, 0x40, 0x00]);
    for _ in 0..100 {
        if tcp.write_all(&[0]).is_err() {
            return;
        }
        thread::sleep(Duration::from_millis(200));
    }
}

#[test]
fn a_host_that_trickles_its_handshake_is_cut_within_a_second_of_the_end() {
    let r = tls_rig();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    *r.net.target.lock().unwrap() = Some(listener.local_addr().unwrap());
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut tcp = stream.unwrap();
            thread::spawn(move || trickle(&mut tcp));
        }
    });
    let session = Arc::new(r.session(now() + 3600));
    let mut c = r.connect_to(Arc::clone(&session));
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    thread::sleep(Duration::from_secs(1));
    let ended = Instant::now();
    session.finish();
    let answer = read_all(c);
    assert!(ended.elapsed() < Duration::from_secs(3), "{answer}");
    assert!(!answer.starts_with("HTTP/1.1 200"), "{answer}");
}

#[test]
fn a_host_that_trickles_its_answer_over_tls_is_cut_within_a_second_of_the_end() {
    let r = tls_rig();
    let made = rcgen::generate_simple_self_signed(vec!["api.anthropic.com".to_owned()]).unwrap();
    let cert = made.cert.der().clone();
    let key = rustls::pki_types::PrivateKeyDer::Pkcs8(made.signing_key.serialize_der().into());
    r.net.roots.lock().unwrap().push(cert.clone());
    #[allow(deprecated)]
    let provider = rustls::crypto::ring::default_provider();
    let config = Arc::new(
        rustls::ServerConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)
            .unwrap(),
    );
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    *r.net.target.lock().unwrap() = Some(listener.local_addr().unwrap());
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut tcp = stream.unwrap();
            let config = Arc::clone(&config);
            thread::spawn(move || {
                let mut tls = rustls::ServerConnection::new(config).unwrap();
                while tls.is_handshaking() {
                    if !matches!(tls.complete_io(&mut tcp), Ok((r, w)) if r + w > 0) {
                        return;
                    }
                }
                let mut stream = rustls::StreamOwned::new(tls, tcp);
                let mut buf = [0u8; 4096];
                let mut got = Vec::new();
                while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut buf) {
                        Ok(0) | Err(_) => return,
                        Ok(n) => got.extend_from_slice(&buf[..n]),
                    }
                }
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 100000\r\n\r\n");
                let _ = stream.flush();
                trickle(&mut stream.sock);
            });
        }
    });
    let session = Arc::new(r.session(now() + 3600));
    let mut c = r.connect_to(Arc::clone(&session));
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    thread::sleep(Duration::from_secs(2));
    let ended = Instant::now();
    session.finish();
    let answer = read_all(c);
    assert!(ended.elapsed() < Duration::from_secs(3), "{answer}");
    // Its head came before the end: the body was what trickled.
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
}

#[test]
fn a_route_over_tls_adds_the_credential() {
    let r = tls_rig();
    let seen = tls_upstream(&r, || {});
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert!(answer.ends_with("ok"), "{answer}");
    let seen = seen.lock().unwrap();
    let got = String::from_utf8_lossy(&seen[0]);
    assert!(got.starts_with("GET /v1/models HTTP/1.1\r\n"), "{got}");
    assert!(got.contains("host: api.anthropic.com\r\n"), "{got}");
    assert!(got.contains(KEY), "the host didn't get the credential");
}

#[test]
fn a_route_reaches_its_own_host_whatever_host_the_box_names() {
    // The TLS server name and the Host header are the route's host's alone: none the box sends,
    // in its head or its target, reaches the host.
    let r = tls_rig();
    let (seen, names) = tls_upstream_as(&r, "api.anthropic.com", true, || {});
    for (request, status) in [
        (
            "GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\nhost: other.example\r\nHost: other.example:443\r\n\r\n",
            "200",
        ),
        (
            "GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\nx-forwarded-host: other.example\r\nforwarded: host=other.example\r\nx-original-url: http://other.example/\r\nX-Original-URI: http://other.example/\r\n\r\n",
            "200",
        ),
        // Not a header in HTTP/1.1: refused before any connection.
        (
            "GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n:authority: other.example\r\n\r\n",
            "400",
        ),
    ] {
        let mut c = r.connect();
        c.write_all(request.as_bytes()).unwrap();
        let answer = read_all(c);
        assert!(
            answer.starts_with(&format!("HTTP/1.1 {status}")),
            "{request}: {answer}"
        );
    }
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 2, "{seen:?}");
    for got in seen.iter() {
        let got = String::from_utf8_lossy(got).to_ascii_lowercase();
        assert!(!got.contains("other.example"), "{got}");
        assert_eq!(got.matches("\r\nhost: ").count(), 1, "{got}");
        assert!(got.contains("\r\nhost: api.anthropic.com\r\n"), "{got}");
        assert!(!got.contains("\r\nhost: other"), "{got}");
    }
    assert!(
        names
            .lock()
            .unwrap()
            .iter()
            .all(|n| n == "api.anthropic.com"),
        "{names:?}"
    );
}

#[test]
fn a_route_reaches_only_a_host_whose_certificate_it_checks() {
    // A certificate the proxy doesn't trust, or one for another name, ends the connection
    // before any of the request, the credential among it, goes out.
    for (name, trusted) in [("api.anthropic.com", false), ("other.example", true)] {
        let r = tls_rig();
        let (seen, _) = tls_upstream_as(&r, name, trusted, || {});
        let mut c = r.connect();
        c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
            .unwrap();
        let answer = read_all(c);
        assert!(answer.starts_with("HTTP/1.1 502"), "{name}: {answer}");
        assert!(answer.contains("can't start TLS"), "{answer}");
        thread::sleep(Duration::from_millis(200));
        assert!(
            seen.lock().unwrap().iter().all(Vec::is_empty),
            "{name}: the host was sent a request"
        );
        let lines = r.lines();
        assert!(lines.iter().all(|l| !l.contains(KEY)), "{lines:?}");
    }
}

#[test]
fn a_route_speaks_only_tls_to_its_host() {
    // A host that answers in plain HTTP on the route's port gets a TLS hello, never the request.
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
    let r = tls_rig();
    *r.net.target.lock().unwrap() = Some(format!("127.0.0.1:{port}").parse().unwrap());
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 502"), "{answer}");
    assert!(!answer.contains("ok"), "{answer}");
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].first(), Some(&0x16), "not a TLS handshake");
    assert!(!String::from_utf8_lossy(&seen[0]).contains("/v1/models"));
    assert!(!String::from_utf8_lossy(&seen[0]).contains(KEY));
}

#[test]
fn the_github_route_adds_the_session_s_token_and_none_of_the_box_s() {
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
    let r = rig_route("github", port);
    let mut c = r.connect();
    c.write_all(
        b"POST http://github.loop.internal/o/r.git/git-receive-pack HTTP/1.1\r\n\
          host: github.loop.internal\r\n\
          authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hzX2JveA==\r\n\
          x-api-key: box-key\r\n\
          proxy-authorization: Basic eDp5\r\n\
          content-type: application/x-git-receive-pack-request\r\n\
          content-length: 4\r\n\r\n\
          0000",
    )
    .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    let sent = String::from_utf8_lossy(&seen.lock().unwrap()[0]).into_owned();
    assert!(
        sent.starts_with("POST /o/r.git/git-receive-pack HTTP/1.1\r\n"),
        "{sent}"
    );
    assert!(
        sent.contains(&format!("host: 127.0.0.1:{port}\r\n")),
        "{sent}"
    );
    // The session's token, as GitHub takes it for git, in place of the box's.
    assert!(sent.contains(&github_header(GH_TOKEN)), "{sent}");
    assert_eq!(sent.matches("authorization:").count(), 1, "{sent}");
    for gone in [
        "Z2hzX2JveA",
        "box-key",
        "proxy-authorization",
        "github.loop.internal",
    ] {
        assert!(!sent.contains(gone), "{gone} reached the host: {sent}");
    }
    // Neither the model's credentials nor any other route's go with it.
    assert!(!sent.contains(KEY) && !sent.contains("sk-openai"), "{sent}");
    let lines = r.lines();
    assert!(lines[0].contains(r#""route":"github""#), "{lines:?}");
    assert!(!lines[0].contains("eC1hY2Nlc3M") && !lines[0].contains("/o/r.git"));
}

#[test]
fn reaches_a_route_by_its_local_name() {
    // gh names a GitHub it speaks plain http to `github.localhost`, and its API
    // `api.github.localhost`: the routes that carry those names, and no others, answer to them.
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
    let r = rig_route("github-api", port);
    let mut c = r.connect();
    c.write_all(
        b"POST http://api.github.localhost/graphql HTTP/1.1\r\nhost: api.github.localhost\r\nauthorization: token ghs_box\r\ncontent-length: 2\r\n\r\n{}",
    )
    .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    let sent = String::from_utf8_lossy(&seen.lock().unwrap()[0]).into_owned();
    assert!(sent.starts_with("POST /graphql HTTP/1.1\r\n"), "{sent}");
    assert!(sent.contains(&github_header(GH_TOKEN)), "{sent}");
    assert!(!sent.contains("ghs_box"), "{sent}");
    assert!(
        sent.contains(&format!("host: 127.0.0.1:{port}\r\n")),
        "{sent}"
    );
    for target in [
        "http://localhost/",
        "http://other.localhost/",
        "http://api.github.localhost:8080/",
        "http://evil.api.github.localhost/",
    ] {
        let mut c = r.connect();
        write!(c, "GET {target} HTTP/1.1\r\n\r\n").unwrap();
        let answer = read_all(c);
        assert!(answer.starts_with("HTTP/1.1 403"), "{target}: {answer}");
    }
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[test]
fn a_local_name_reaches_its_route_s_real_host_and_nothing_on_this_machine() {
    // A `.localhost` name is the box's name for a route: the proxy resolves and dials the
    // route's own host, never the name, and no other name of that domain, nor this machine's
    // addresses, reaches anything.
    let r = rig(1, 1);
    for target in [
        "http://github.localhost/o/r.git/info/refs",
        "http://api.github.localhost/repos/o/r",
        "http://GitHub.localhost/o/r.git/info/refs",
        "http://localhost/",
        "http://other.localhost/",
        "http://x.github.localhost/",
        "http://github.localhost.evil.example/",
        "http://127.0.0.1/",
        "http://[::1]/",
        "http://127.0.0.1:3773/api",
        "http://0.0.0.0/",
    ] {
        let mut c = r.connect();
        write!(c, "GET {target} HTTP/1.1\r\nhost: localhost\r\n\r\n").unwrap();
        let _ = read_all(c);
    }
    let resolved = r.net.resolved.lock().unwrap().clone();
    // github.com resolves to a public address here, api.github.com to a metadata one, which is
    // refused before any dial.
    assert_eq!(resolved, ["github.com", "api.github.com", "github.com"]);
    let dialled = r.net.dialled.lock().unwrap().clone();
    assert_eq!(dialled.len(), 2, "{dialled:?}");
    assert!(
        dialled
            .iter()
            .all(|a| *a == "140.82.112.3:443".parse::<SocketAddr>().unwrap()),
        "{dialled:?}"
    );
}

#[test]
fn a_redirect_is_never_followed_and_takes_no_credential_elsewhere() {
    // GitHub's route answers with a redirect to another host: the proxy passes it back and
    // follows nothing; the box's next request there reaches nothing; and a redirect to another
    // route's host brings the box to that route, which passes no box credential on.
    let (port, seen) = upstream(
        b"HTTP/1.1 302 Found\r\nlocation: https://evil.example/o/r.git\r\ncontent-length: 0\r\n\r\n",
    );
    let r = rig_route("github", port);
    let mut c = r.connect();
    c.write_all(
        b"GET http://github.localhost/o/r.git/info/refs HTTP/1.1\r\nauthorization: Basic Ym94OnRva2Vu\r\n\r\n",
    )
    .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 302"), "{answer}");
    assert!(
        answer.contains("location: https://evil.example/o/r.git\r\n"),
        "{answer}"
    );
    assert!(!answer.contains("Ym94OnRva2Vu"), "{answer}");
    for next in [
        "GET http://evil.example/o/r.git HTTP/1.1\r\nauthorization: Basic Ym94OnRva2Vu\r\n\r\n",
        "CONNECT evil.example:443 HTTP/1.1\r\n\r\n",
    ] {
        let mut c = r.connect();
        c.write_all(next.as_bytes()).unwrap();
        assert!(read_all(c).starts_with("HTTP/1.1 403"), "{next}");
    }
    assert_eq!(seen.lock().unwrap().len(), 1);
    assert!(
        r.net
            .resolved
            .lock()
            .unwrap()
            .iter()
            .all(|n| !n.contains("evil")),
        "{:?}",
        r.net.resolved
    );
    let lines = r.lines();
    assert!(
        lines.iter().all(|l| !l.contains("Ym94OnRva2Vu")),
        "{lines:?}"
    );

    // To another route's host: the box is sent to that route, which drops its credential.
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let r = rig_route("npm", port);
    let mut c = r.connect();
    c.write_all(
        b"GET http://npm.loop.internal/-/x.tgz HTTP/1.1\r\nauthorization: Basic Ym94OnRva2Vu\r\n\r\n",
    )
    .unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 200"));
    let sent = String::from_utf8_lossy(&seen.lock().unwrap()[0]).into_owned();
    assert!(!sent.contains("Ym94OnRva2Vu"), "{sent}");
}

#[test]
fn names_a_route_in_place_of_its_host_in_a_redirect() {
    // A redirect to a route's host names the route, so the box's next request goes to it; one
    // to any other host is passed on as it is, and goes nowhere.
    let (port, _) = upstream(
        b"HTTP/1.1 302 Found\r\n\
          Location: https://static.crates.io/crates/a/1.0.0/download\r\n\
          Link: <https://api.github.com/repos/o/r/pulls?page=2>; rel=\"next\", <https://evil.example/x>; rel=\"last\"\r\n\
          content-length: 0\r\n\r\n",
    );
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 302"), "{answer}");
    assert!(
        answer.contains("\r\nLocation: http://crates.loop.internal/crates/a/1.0.0/download\r\n"),
        "{answer}"
    );
    assert!(
        answer.contains("<http://api.github.localhost/repos/o/r/pulls?page=2>; rel=\"next\", <https://evil.example/x>"),
        "{answer}"
    );
    for elsewhere in [
        "https://evil.example/static.crates.io",
        "https://static.crates.io.evil.example/",
        "https://static.crates.io:8443/",
    ] {
        let (port, _) = upstream(Box::leak(
            format!("HTTP/1.1 301 Moved\r\nlocation: {elsewhere}\r\ncontent-length: 0\r\n\r\n")
                .into_bytes()
                .into_boxed_slice(),
        ));
        let r = rig(port, 1);
        let mut c = r.connect();
        c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
            .unwrap();
        let answer = read_all(c);
        assert!(
            answer.contains(&format!("\r\nlocation: {elsewhere}\r\n")),
            "{answer}"
        );
    }
}

#[test]
fn rewrites_an_index_s_download_url_to_its_route() {
    // crates.io's index names its download host in its config: the route that rewrites its
    // answers names the box's route there instead.
    let (port, _) = upstream(
        b"HTTP/1.1 200 OK\r\ncontent-type: application/octet-stream\r\ncontent-length: 76\r\n\r\n\
          {\n  \"dl\": \"https://static.crates.io/crates\",\n  \"api\": \"https://crates.io\"\n}\n",
    );
    let r = rig_route("crates-index", port);
    let mut c = r.connect();
    c.write_all(b"GET http://crates-index.loop.internal/config.json HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    // Its length changed: it goes to the box chunked.
    assert_eq!(
        chunked_body_of(&answer).as_deref(),
        Some(
            "{\n  \"dl\": \"http://crates.loop.internal/crates\",\n  \"api\": \"https://crates.io\"\n}\n"
        )
    );
    // A route that doesn't rewrite its answers passes the same body on as it is.
    let (port, _) = upstream(
        b"HTTP/1.1 200 OK\r\ncontent-length: 41\r\n\r\n{\"dl\": \"https://static.crates.io/crates\"}",
    );
    let r = rig_route("npm", port);
    let mut c = r.connect();
    c.write_all(b"GET http://npm.loop.internal/x HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.contains("content-length: 41\r\n"), "{answer}");
    assert_eq!(
        body_of(&answer),
        "{\"dl\": \"https://static.crates.io/crates\"}"
    );
}

#[test]
fn a_tls_handshake_that_ends_after_the_ticket_sends_nothing() {
    // The host holds its side of the handshake until just past the ticket's end, inside the
    // read's time limit: the request, with the credential, still never goes out.
    static ENDS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let r = tls_rig();
    let seen = tls_upstream(&r, || {
        while now() < ENDS.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(20));
        }
        thread::sleep(Duration::from_millis(100));
    });
    let ends = now() + 2;
    ENDS.store(ends, Ordering::SeqCst);
    let mut c = r.connect_until(ends);
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(!answer.starts_with("HTTP/1.1 200"), "{answer}");
    thread::sleep(Duration::from_millis(500));
    assert!(
        seen.lock()
            .unwrap()
            .iter()
            .all(|got| !String::from_utf8_lossy(got).contains(KEY)),
        "the host got the credential"
    );
}

#[test]
fn a_session_that_ends_while_its_host_s_name_resolves_is_refused_within_a_second() {
    // The name takes 20 s to resolve; the session ends a second in.
    let r = tls_rig();
    *r.net.resolving.lock().unwrap() = Duration::from_secs(20);
    let session = Arc::new(r.session(now() + 3600));
    let mut c = r.connect_to(Arc::clone(&session));
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    thread::sleep(Duration::from_secs(1));
    let ended = Instant::now();
    session.finish();
    let answer = read_all(c);
    assert!(ended.elapsed() < Duration::from_secs(2), "{answer}");
    assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
    assert!(r.net.dialled.lock().unwrap().is_empty());
    assert!(r.spending.reserved.lock().unwrap().is_empty());
}

#[test]
fn a_session_that_ends_mid_handshake_cuts_it_within_a_second() {
    // The host holds its side of the handshake for 20 s; the session ends a second in.
    let r = tls_rig();
    let seen = tls_upstream(&r, || thread::sleep(Duration::from_secs(20)));
    let session = Arc::new(r.session(now() + 3600));
    let mut c = r.connect_to(Arc::clone(&session));
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    thread::sleep(Duration::from_secs(1));
    let ended = Instant::now();
    session.finish();
    let answer = read_all(c);
    assert!(ended.elapsed() < Duration::from_secs(2), "{answer}");
    assert!(!answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert!(
        seen.lock()
            .unwrap()
            .iter()
            .all(|got| !String::from_utf8_lossy(got).contains(KEY)),
        "the host got the credential"
    );
}

#[test]
fn a_renewal_moves_the_session_s_end_either_way_and_an_ended_one_stays_ended() {
    let r = rig(1, 1);
    let s = r.session(now() + 600);
    let renewed = |n: u8| Secret::new(format!("ghs_renewed{n}").into_bytes());
    // A token that ends sooner than the grant it replaces ends the session sooner.
    assert!(s.renew(renewed(1), now() + 60).is_some());
    assert!(s.end() <= now() + 60);
    assert!(s.renew(renewed(2), now() + 3600).is_some());
    assert!(s.end() > now() + 600);
    assert_eq!(s.token().expose(), b"ghs_renewed2");
    // Once ended, it takes no token: the one it held stays, for the warden's `end`.
    s.finish();
    assert!(s.renew(renewed(3), now() + 3600).is_none());
    assert!(s.expired());
    assert_eq!(s.token().expose(), b"ghs_renewed2");
}

#[test]
fn a_connection_taken_as_the_session_ends_waits_a_second_or_so_for_its_head() {
    // Taken once the session has ended: a whole head gets its refusal, one that never ends is
    // closed in about a second, not the head's 30.
    let r = rig(1, 1);
    let session = Arc::new(r.session(now() + 3600));
    session.finish();
    // Taken late in a second of the clock, its head comes in the next.
    while SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .subsec_millis()
        < 900
    {
        thread::sleep(Duration::from_millis(5));
    }
    let mut c = r.connect_to(Arc::clone(&session));
    thread::sleep(Duration::from_millis(300));
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
    let mut c = r.connect_to(Arc::clone(&session));
    let started = Instant::now();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(started.elapsed() < Duration::from_secs(3), "{answer}");
    assert!(!answer.starts_with("HTTP/1.1 200"), "{answer}");
}

#[test]
fn a_renewal_mid_handshake_lets_it_finish() {
    // The handshake takes 4 s; the session would end 2 to 3 s in, but is renewed a second in.
    let r = tls_rig();
    tls_upstream(&r, || thread::sleep(Duration::from_secs(4)));
    let session = Arc::new(r.session(now() + 3));
    let mut c = r.connect_to(Arc::clone(&session));
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    thread::sleep(Duration::from_secs(1));
    assert!(
        session
            .renew(Secret::new(GH_TOKEN.as_bytes().to_vec()), now() + 3600)
            .is_some()
    );
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
}

#[test]
fn a_route_with_no_credential_still_drops_the_box_s() {
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let text = include_str!("../config.example.json").replace(
        "\"https://api.anthropic.com\"",
        &format!("\"http://127.0.0.1:{port}/base\""),
    );
    let mut config: serde_json::Value = serde_json::from_str(&text).unwrap();
    let route = config["routes"]["anthropic"].as_object_mut().unwrap();
    route.remove("credential");
    route.remove("usage");
    let r = rig_from(&config.to_string());
    let mut c = r.connect();
    c.write_all(
        b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\nauthorization: Bearer box-secret\r\nx-api-key: box-key\r\n\r\n",
    )
    .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    let sent = String::from_utf8_lossy(&seen.lock().unwrap()[0]).into_owned();
    assert!(!sent.contains("box-secret"), "{sent}");
    assert!(!sent.contains("box-key"), "{sent}");
}

#[test]
fn logs_a_malformed_or_oversized_head() {
    let r = rig(1, 1);
    let mut c = r.connect();
    c.write_all(b"GET / HTTP/1.1\r\n").unwrap();
    c.shutdown(std::net::Shutdown::Write).unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 400"), "{answer}");
    let mut c = r.connect();
    let mut request = b"GET / HTTP/1.1\r\nx: ".to_vec();
    request.extend(std::iter::repeat_n(b'a', MAX_HEAD + 1));
    request.extend_from_slice(b"\r\n\r\n");
    let _ = c.write_all(&request);
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 431"), "{answer}");
    let lines = r.lines();
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(lines.iter().all(|l| l.contains(r#""decision":"deny""#)));
}

/// Serves one connection from a box whose socket's send buffer is small, and says when the
/// proxy is done with it.
fn serve_small(r: &Rig, ends: u64) -> (TcpStream, std::sync::mpsc::Receiver<()>) {
    use std::os::fd::AsRawFd;
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let (done, finished) = std::sync::mpsc::channel();
    let proxy = Arc::clone(&r.proxy);
    let session = r.session(ends);
    thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        shrink(stream.as_raw_fd(), libc::SO_SNDBUF);
        proxy.serve(Box::new(stream), &session);
        let _ = done.send(());
    });
    let c = TcpStream::connect(addr).unwrap();
    shrink(c.as_raw_fd(), libc::SO_RCVBUF);
    (c, finished)
}

#[test]
fn an_answer_to_a_box_that_stops_reading_ends_with_the_ticket() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut got = Vec::new();
        let mut buf = [0u8; 4096];
        while !done(&got) {
            match stream.read(&mut buf) {
                Ok(0) | Err(_) => return,
                Ok(n) => got.extend_from_slice(&buf[..n]),
            }
        }
        // The answer comes late, when a limit set as the head was read would outlast the ticket.
        thread::sleep(Duration::from_secs(3));
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 1000000\r\n\r\n");
        let _ = stream.write_all(&vec![b'x'; 1_000_000]);
    });
    let r = rig(port, 1);
    let ends = now() + 4;
    let (mut c, finished) = serve_small(&r, ends);
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    // The box reads nothing more: the proxy gives up its write when the ticket ends.
    assert!(
        finished.recv_timeout(Duration::from_secs(6)).is_ok(),
        "the write to the box outlived the ticket"
    );
    drop(c);
}

#[test]
fn a_write_blocked_in_the_ticket_s_last_second_ends_with_it() {
    use std::time::{SystemTime, UNIX_EPOCH};

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    {
        use std::os::fd::AsRawFd;
        shrink(listener.as_raw_fd(), libc::SO_RCVBUF);
    }
    let port = listener.local_addr().unwrap().port();
    let ends = now() + 3;
    let seen = Arc::new(Mutex::new(None));
    let record = Arc::clone(&seen);
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let read_at = UNIX_EPOCH + Duration::from_secs(ends) + Duration::from_millis(200);
        while SystemTime::now() < read_at {
            thread::sleep(Duration::from_millis(5));
        }
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut got = Vec::new();
        let _ = stream.read_to_end(&mut got);
        *record.lock().unwrap() = Some(got);
    });

    let r = rig(port, 1);
    *r.net.small.lock().unwrap() = true;
    let mut c = r.connect_until(ends);
    let send_at = UNIX_EPOCH + Duration::from_secs(ends) - Duration::from_millis(500);
    while SystemTime::now() < send_at {
        thread::sleep(Duration::from_millis(2));
    }
    let head = format!(
        "GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\nx-pad: {}\r\n\r\n",
        "a".repeat(60_000)
    );
    c.write_all(head.as_bytes()).unwrap();
    let _ = read_all(c);
    let until = Instant::now() + Duration::from_secs(10);
    while seen.lock().unwrap().is_none() && Instant::now() < until {
        thread::sleep(Duration::from_millis(50));
    }
    let got = seen.lock().unwrap().take().expect("the host read");
    assert!(
        !String::from_utf8_lossy(&got).contains(KEY),
        "the host got the credential after the session ended ({} bytes)",
        got.len()
    );
}

/// What the ledger was asked to settle, once the proxy has: it settles after the box's
/// connection closes.
fn settled(r: &Rig, n: usize) -> Vec<(u64, Charge)> {
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        let settled = r.spending.settled.lock().unwrap().clone();
        if settled.len() >= n {
            return settled;
        }
        assert!(Instant::now() < until, "only {} settled", settled.len());
        thread::sleep(Duration::from_millis(10));
    }
}

/// The log, once it has `n` lines: the proxy logs a settlement after the ledger has it.
fn logged(r: &Rig, n: usize) -> Vec<String> {
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        let lines = r.lines();
        if lines.len() >= n {
            return lines;
        }
        assert!(
            Instant::now() < until,
            "only {} logged: {lines:?}",
            lines.len()
        );
        thread::sleep(Duration::from_millis(10));
    }
}

const PROMPT: &str = "a prompt the log must never hold";

fn model_request(route: &str, path: &str) -> String {
    let body = format!(
        r#"{{"model":"example-model","stream":true,"messages":[{{"role":"user","content":"{PROMPT}"}}]}}"#
    );
    format!(
        "POST http://{route}.loop.internal{path} HTTP/1.1\r\nx-api-key: placeholder\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
        body.len()
    )
}

#[test]
fn a_model_request_is_reserved_first_and_charged_what_its_answer_says() {
    let (port, seen) = upstream(
        b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 142\r\n\r\n\
{\"type\":\"message\",\"model\":\"example-model-20250101\",\"content\":[],\"usage\":{\"input_tokens\":1000,\"output_tokens\":100,\"cache_read_input_tokens\":0}}",
    );
    let r = rig_route("anthropic", port);
    let mut c = r.connect();
    c.write_all(model_request("anthropic", "/v1/messages?beta=true").as_bytes())
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert!(answer.contains("\"output_tokens\":100"), "{answer}");
    assert_eq!(
        *r.spending.reserved.lock().unwrap(),
        [("run-1".to_owned(), "build".to_owned(), 2_000_000)]
    );
    // 1000 input at 1,000,000 and 100 output at 5,000,000 a million tokens.
    let settled = settled(&r, 1);
    assert_eq!(
        settled,
        [(
            1,
            Charge {
                usd_micros: 1_500,
                basis: Basis::Usage,
                model: Some("example-model".into()),
                why: None,
            }
        )]
    );
    let sent = String::from_utf8_lossy(&seen.lock().unwrap()[0]).into_owned();
    assert!(sent.contains(&format!("x-api-key: {KEY}")), "{sent}");
    // The log has the reservation and its settlement, and nothing of the request or the key.
    let lines = logged(&r, 2);
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(lines[0].contains("with reservation 1"), "{}", lines[0]);
    assert!(lines[1].contains(r#""kind":"usage""#), "{}", lines[1]);
    assert!(lines[1].contains("1500 charged, by usage, model example-model"));
    for line in &lines {
        assert!(!line.contains(PROMPT) && !line.contains(KEY) && !line.contains("/v1/"));
    }
}

#[test]
fn a_model_request_over_the_limit_reaches_nothing() {
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let r = rig_route("anthropic", port);
    for (unavailable, status) in [(false, "403"), (true, "503")] {
        *r.spending.refuse.lock().unwrap() = Some(Refusal {
            unavailable,
            why: "project \"p\" has spent 900 of its 1000 today".into(),
        });
        let mut c = r.connect();
        c.write_all(model_request("anthropic", "/v1/messages").as_bytes())
            .unwrap();
        let answer = read_all(c);
        assert!(
            answer.starts_with(&format!("HTTP/1.1 {status}")),
            "{answer}"
        );
        assert!(
            answer.contains("has spent 900 of its 1000 today"),
            "{answer}"
        );
    }
    assert!(r.net.dialled.lock().unwrap().is_empty());
    assert!(seen.lock().unwrap().is_empty());
    assert!(r.spending.settled.lock().unwrap().is_empty());
    assert!(r.lines().iter().all(|l| l.contains(r#""decision":"deny""#)));
}

#[test]
fn a_model_route_refuses_what_it_can_t_count() {
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let r = rig_route("anthropic", port);
    for path in [
        "/v1/messages/batches",
        "/v1/files",
        "/v1/complete",
        "/v1/messages/",
    ] {
        let mut c = r.connect();
        c.write_all(model_request("anthropic", path).as_bytes())
            .unwrap();
        let answer = read_all(c);
        assert!(answer.starts_with("HTTP/1.1 403"), "{path}: {answer}");
        assert!(answer.contains("can't count"), "{path}: {answer}");
    }
    let r2 = rig_route("openai", port);
    let mut c = r2.connect();
    c.write_all(model_request("openai", "/v1/batches").as_bytes())
        .unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 403"));
    assert!(seen.lock().unwrap().is_empty());
    assert!(r.spending.reserved.lock().unwrap().is_empty());
    assert!(r2.spending.reserved.lock().unwrap().is_empty());
}

#[test]
fn a_free_request_is_reserved_and_charged_nothing() {
    let (port, _) = upstream(
        b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 19\r\n\r\n{\"input_tokens\":12}",
    );
    let r = rig_route("anthropic", port);
    let mut c = r.connect();
    c.write_all(model_request("anthropic", "/v1/messages/count_tokens").as_bytes())
        .unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 200"));
    assert_eq!(settled(&r, 1)[0].1.basis, Basis::Unbilled);
}

#[test]
fn a_stream_the_host_cuts_short_is_charged_its_reservation() {
    // Chunked, its message_start read, then the host goes before the usage that ends it.
    let (port, _) = upstream(
        b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n\
87\r\nevent: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"example-model\",\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n\r\n",
    );
    let r = rig_route("anthropic", port);
    let mut c = r.connect();
    c.write_all(model_request("anthropic", "/v1/messages").as_bytes())
        .unwrap();
    let answer = read_all(c);
    assert!(answer.contains("message_start"), "{answer}");
    assert!(!answer.ends_with("0\r\n\r\n"), "{answer}");
    let (_, charge) = &settled(&r, 1)[0];
    assert_eq!(charge.basis, Basis::Reserved);
    assert_eq!(charge.usd_micros, 2_000_000);
}

#[test]
fn an_openai_stream_is_charged_by_its_completed_response() {
    let (port, _) = upstream(
        b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream; charset=utf-8\r\n\r\n\
event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"model\":\"example-model\",\"usage\":null}}\n\n\
event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"object\":\"response\",\"status\":\"completed\",\"model\":\"example-model\",\"output\":[],\"usage\":{\"input_tokens\":2000,\"input_tokens_details\":{\"cached_tokens\":1000},\"output_tokens\":10}}}\n\n",
    );
    let r = rig_route("openai", port);
    let mut c = r.connect();
    c.write_all(model_request("openai", "/v1/responses").as_bytes())
        .unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 200"));
    // 1000 at 1,000,000, 1000 cached at 100,000 and 10 out at 5,000,000 a million.
    let (_, charge) = &settled(&r, 1)[0];
    assert_eq!((charge.usd_micros, charge.basis), (1_150, Basis::Usage));
}

#[test]
fn a_model_request_that_never_reaches_its_host_is_charged_nothing() {
    let r = rig_route("anthropic", 1);
    let mut c = r.connect();
    c.write_all(model_request("anthropic", "/v1/messages").as_bytes())
        .unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 502"));
    // Nothing reached the host: nothing billed.
    assert_eq!(settled(&r, 1)[0].1.basis, Basis::Unbilled);
}

#[test]
fn a_model_request_cut_once_its_host_has_some_of_it_is_charged_its_reservation() {
    let (port, _seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let r = rig_route("anthropic", port);
    let mut c = r.connect();
    // The head says more body than the box sends before it stops.
    let request = model_request("anthropic", "/v1/messages");
    let (head, body) = request.split_once("\r\n\r\n").unwrap();
    let head = head.replace(
        &format!("content-length: {}", body.len()),
        &format!("content-length: {}", body.len() + 100),
    );
    c.write_all(format!("{head}\r\n\r\n{body}").as_bytes())
        .unwrap();
    c.shutdown(std::net::Shutdown::Write).unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 502"));
    // The host may have all it needs to bill it: what's reserved stays charged.
    let (_, charge) = &settled(&r, 1)[0];
    assert_eq!(
        (charge.usd_micros, charge.basis),
        (2_000_000, Basis::Reserved)
    );
}

#[test]
fn an_error_answer_that_ends_at_the_host_s_close_is_charged_its_reservation() {
    // No length and no chunks: the host's close ends it, cut or not.
    let (port, _seen) = upstream(
        b"HTTP/1.1 500 Internal Server Error\r\ncontent-type: application/json\r\n\r\n{\"type\":\"error\",\"error\":{\"type\":\"api_error\"",
    );
    let r = rig_route("anthropic", port);
    let mut c = r.connect();
    c.write_all(model_request("anthropic", "/v1/messages").as_bytes())
        .unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 500"));
    let (_, charge) = &settled(&r, 1)[0];
    assert_eq!(
        (charge.usd_micros, charge.basis),
        (2_000_000, Basis::Reserved)
    );
}

/// The example config with the `fireworks` route sent to a stand-in for Fireworks on this
/// machine at `port`, under Fireworks' own prefix.
fn fireworks_rig(port: u16) -> Rig {
    let mut config: serde_json::Value =
        serde_json::from_str(include_str!("../config.example.json")).unwrap();
    let fireworks: serde_json::Value =
        serde_json::from_str(include_str!("../config.fireworks.example.json")).unwrap();
    let mut route = fireworks["routes"]["fireworks"].clone();
    route["upstream"] = format!("http://127.0.0.1:{port}/inference").into();
    config["routes"]["fireworks"] = route;
    config["allowlists"]["example"]["routes"]
        .as_array_mut()
        .unwrap()
        .push("fireworks".into());
    rig_from(&config.to_string())
}

/// A request as Claude Code sends one to Fireworks' route, with the box's placeholders for both
/// of Anthropic's credentials.
fn fireworks_request(method: &str, path: &str) -> String {
    let body = format!(
        r#"{{"model":"accounts/fireworks/models/example-model","max_tokens":64,"messages":[{{"role":"user","content":"{PROMPT}"}}]}}"#
    );
    format!(
        "{method} http://fireworks.loop.internal{path} HTTP/1.1\r\nx-api-key: added-by-the-loop-proxy\r\nauthorization: Bearer added-by-the-loop-proxy\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
        body.len()
    )
}

/// The request line and head the stand-in was sent.
fn head_sent(seen: &Arc<Mutex<Vec<Vec<u8>>>>, n: usize) -> String {
    let sent = String::from_utf8_lossy(&seen.lock().unwrap()[n]).into_owned();
    sent.split("\r\n\r\n").next().unwrap().to_owned()
}

#[test]
fn a_prefixed_model_route_sends_its_api_s_paths_under_the_prefix() {
    let (port, seen) = upstream(
        b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 246\r\n\r\n\
{\"id\":\"msg_0\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"accounts/fireworks/models/example-model\",\"content\":[{\"type\":\"text\",\"text\":\"No findings.\"}],\"stop_reason\":\"end_turn\",\"stop_sequence\":null,\"usage\":{\"input_tokens\":1000,\"output_tokens\":100}}",
    );
    let r = fireworks_rig(port);
    for (method, path) in [
        ("POST", "/v1/messages?beta=true"),
        ("POST", "/v1/messages/count_tokens"),
        ("GET", "/v1/models"),
        ("GET", "/v1/models/kimi-k3p1-pro"),
    ] {
        let mut c = r.connect();
        c.write_all(fireworks_request(method, path).as_bytes())
            .unwrap();
        let answer = read_all(c);
        assert!(answer.starts_with("HTTP/1.1 200"), "{path}: {answer}");
    }
    let heads: Vec<String> = (0..4).map(|n| head_sent(&seen, n)).collect();
    for (head, line) in heads.iter().zip([
        "POST /inference/v1/messages?beta=true HTTP/1.1",
        "POST /inference/v1/messages/count_tokens HTTP/1.1",
        "GET /inference/v1/models HTTP/1.1",
        "GET /inference/v1/models/kimi-k3p1-pro HTTP/1.1",
    ]) {
        assert!(head.starts_with(&format!("{line}\r\n")), "{head}");
        // The route's key in Fireworks' header, and neither of the box's placeholders.
        let lower = head.to_ascii_lowercase();
        assert!(
            head.contains(&format!("\r\nauthorization: Bearer {FIREWORKS_KEY}")),
            "{head}"
        );
        assert_eq!(lower.matches("\r\nauthorization:").count(), 1, "{head}");
        assert!(
            !lower.contains("x-api-key") && !head.contains("added-by"),
            "{head}"
        );
        assert!(
            head.contains(&format!("\r\nhost: 127.0.0.1:{port}\r\n")),
            "{head}"
        );
    }
    // Each was reserved first; the model request is charged its usage at the table's prices
    // for Fireworks' name, the count and the list nothing.
    assert_eq!(r.spending.reserved.lock().unwrap().len(), 4);
    let settled = settled(&r, 4);
    assert_eq!(
        settled[0].1,
        Charge {
            usd_micros: 1_500,
            basis: Basis::Usage,
            model: Some("accounts/fireworks/models/example-model".into()),
            why: None,
        }
    );
    assert_eq!(settled[1].1.basis, Basis::Unbilled);
    assert_eq!(settled[2].1.basis, Basis::Unbilled);
    assert_eq!(settled[3].1.basis, Basis::Unbilled);
    for line in logged(&r, 8) {
        assert!(!line.contains(PROMPT) && !line.contains(FIREWORKS_KEY) && !line.contains("/v1/"));
    }
}

#[test]
fn a_prefixed_model_route_reaches_no_other_path_on_its_host() {
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let r = fireworks_rig(port);
    for (method, path, status) in [
        // Fireworks' other APIs on the same host, and Anthropic's that can't be counted.
        ("POST", "/v1/chat/completions", "403"),
        ("POST", "/v1/completions", "403"),
        ("POST", "/v1/messages/batches", "403"),
        ("GET", "/v1/accounts/fireworks/models", "403"),
        ("GET", "/v1/models/a/b", "403"),
        // A Fireworks model's own name is more than one segment.
        (
            "GET",
            "/v1/models/accounts/fireworks/models/kimi-k3p1-pro",
            "403",
        ),
        ("GET", "/v1/models/..", "400"),
        ("GET", "/v1/models/%2e%2e", "400"),
        ("GET", "/v1/models/accounts%2ffireworks", "400"),
        ("POST", "/v1/files", "403"),
        // The prefix named again, or a path that would climb out of it.
        ("POST", "/inference/v1/messages", "403"),
        ("POST", "/", "403"),
        ("POST", "/v1/../v1/messages", "400"),
        ("POST", "/v1/messages/../../v1/chat/completions", "400"),
        ("POST", "/%2e%2e/v1/messages", "400"),
        ("POST", "/v1%2fmessages", "400"),
        ("GET", "/v1/messages", "403"),
    ] {
        let mut c = r.connect();
        c.write_all(fireworks_request(method, path).as_bytes())
            .unwrap();
        let answer = read_all(c);
        assert!(
            answer.starts_with(&format!("HTTP/1.1 {status}")),
            "{method} {path}: {answer}"
        );
    }
    assert!(seen.lock().unwrap().is_empty());
    assert!(r.net.dialled.lock().unwrap().is_empty());
    assert!(r.spending.reserved.lock().unwrap().is_empty());
}

#[test]
fn a_fireworks_stream_is_charged_by_its_usage() {
    let (port, seen) = upstream(
        b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream; charset=utf-8\r\n\r\n\
event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_0\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"accounts/fireworks/models/example-model\",\"content\":[],\"stop_reason\":null,\"stop_sequence\":null,\"usage\":{\"input_tokens\":1000,\"output_tokens\":1,\"cache_read_input_tokens\":1000}}}\n\n\
event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n\
event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"No findings.\"}}\n\n\
event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n\
event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",\"stop_sequence\":null},\"usage\":{\"output_tokens\":100}}\n\n\
event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
    );
    let r = fireworks_rig(port);
    let mut c = r.connect();
    c.write_all(fireworks_request("POST", "/v1/messages").as_bytes())
        .unwrap();
    let answer = read_all(c);
    assert!(answer.contains("No findings."), "{answer}");
    assert!(head_sent(&seen, 0).starts_with("POST /inference/v1/messages HTTP/1.1\r\n"));
    // 1000 input at 1,000,000, 1000 cached at 100,000 and 100 out at 5,000,000 a million.
    let (_, charge) = &settled(&r, 1)[0];
    assert_eq!(
        (charge.usd_micros, charge.basis, charge.model.as_deref()),
        (
            1_600,
            Basis::Usage,
            Some("accounts/fireworks/models/example-model")
        )
    );
}

#[test]
fn a_fireworks_model_the_table_doesn_t_price_is_charged_its_reservation() {
    let (port, _) = upstream(
        b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 129\r\n\r\n\
{\"type\":\"message\",\"model\":\"accounts/fireworks/models/example-model-2\",\"content\":[],\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}",
    );
    let r = fireworks_rig(port);
    let mut c = r.connect();
    c.write_all(fireworks_request("POST", "/v1/messages").as_bytes())
        .unwrap();
    assert!(read_all(c).starts_with("HTTP/1.1 200"));
    assert_eq!(
        settled(&r, 1)[0].1,
        Charge {
            usd_micros: 2_000_000,
            basis: Basis::Reserved,
            model: None,
            why: Some(Why::Unpriced("the table prices no model it names")),
        }
    );
    // The log says why, and nothing of the answer's text.
    let lines = logged(&r, 2);
    assert!(
        lines[1].contains(
            "2000000 charged, by reserved (unpriced: the table prices no model it names)"
        ),
        "{}",
        lines[1]
    );
    assert!(!lines[1].contains("example-model"), "{}", lines[1]);
}
