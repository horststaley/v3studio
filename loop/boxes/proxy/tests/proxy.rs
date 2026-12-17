//! A box's requests through the proxy, over loopback TCP standing in for the box's socket, with a
//! fake resolver and dialler, and fake upstreams on this machine.

use std::collections::BTreeMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use loop_proxy::config::{Config, ConfigFile};
use loop_proxy::http::MAX_HEAD;
use loop_proxy::log::MemoryLog;
use loop_proxy::net::{Net, tls_config};
use loop_proxy::proxy::{Proxy, Session, now};
use loop_proxy::tls::{hello_for, hello_with};

const KEY: &str = "sk-ant-real-0123456789abcdef";

/// A box's CONNECT to github.com, its ClientHello for github.com, and then `rest`.
fn connect_github(rest: &[u8]) -> Vec<u8> {
    let mut sent = b"CONNECT github.com:443 HTTP/1.1\r\n\r\n".to_vec();
    sent.extend_from_slice(&hello_for(Some("github.com")));
    sent.extend_from_slice(rest);
    sent
}

/// Resolves names from a table, and dials every address to one local server.
struct FakeNet {
    names: BTreeMap<String, Vec<SocketAddr>>,
    target: Mutex<Option<SocketAddr>>,
    dialled: Mutex<Vec<SocketAddr>>,
    /// This machine's own addresses, as the fake has it.
    own: Mutex<Vec<IpAddr>>,
    /// How long each dial takes.
    delay: Mutex<Duration>,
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
    config: Config,
}

fn rig(route_port: u16, mcp_port: u16) -> Rig {
    rig_from(
        &include_str!("../config.example.json")
            .replace(
                "\"https://api.anthropic.com\"",
                &format!("\"http://127.0.0.1:{route_port}/base\""),
            )
            .replace("127.0.0.1:3773", &format!("127.0.0.1:{mcp_port}")),
    )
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
        } else {
            b"sk-openai-0123456789".to_vec()
        })
    })
    .unwrap();
    let public: SocketAddr = "140.82.112.3:0".parse().unwrap();
    let names = BTreeMap::from([
        ("github.com".to_owned(), vec![public]),
        ("api.anthropic.com".to_owned(), vec![public]),
        (
            "registry.npmjs.org".to_owned(),
            vec!["127.0.0.1:0".parse().unwrap()],
        ),
        (
            "objects.githubusercontent.com".to_owned(),
            vec![public, "[fd00:ec2::254]:0".parse().unwrap()],
        ),
        (
            "api.github.com".to_owned(),
            vec!["169.254.169.254:0".parse().unwrap()],
        ),
    ]);
    let net = Arc::new(FakeNet {
        names,
        target: Mutex::new(None),
        dialled: Mutex::new(Vec::new()),
        own: Mutex::new(Vec::new()),
        delay: Mutex::new(Duration::ZERO),
        roots: Mutex::new(Vec::new()),
        small: Mutex::new(false),
    });
    let log = Arc::new(MemoryLog::default());
    let proxy = Arc::new(Proxy {
        net: net.clone(),
        log: log.clone(),
    });
    Rig {
        proxy,
        net,
        log,
        config,
    }
}

impl Rig {
    fn session(&self, expires_at: u64) -> Session {
        Session {
            run: "run-1".into(),
            step: "build".into(),
            repo: "owner/repo".into(),
            expires_at,
            allowlist: self.config.allowlist("owner/repo").unwrap(),
        }
    }

    /// A connection from the box, served by the proxy in a thread of its own.
    fn connect(&self) -> TcpStream {
        self.connect_until(now() + 3600)
    }

    fn connect_until(&self, expires_at: u64) -> TcpStream {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let proxy = Arc::clone(&self.proxy);
        let session = self.session(expires_at);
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

fn echo_server() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            thread::spawn(move || {
                let mut reader = stream.try_clone().unwrap();
                let _ = io::copy(&mut reader, &mut stream);
            });
        }
    });
    addr
}

#[test]
fn tunnels_to_an_allowed_host_and_logs_it() {
    let r = rig(1, 1);
    *r.net.target.lock().unwrap() = Some(echo_server());
    let mut c = r.connect();
    let hello = hello_for(Some("github.com"));
    let mut sent = b"CONNECT github.com:443 HTTP/1.1\r\nhost: github.com:443\r\n\r\n".to_vec();
    sent.extend_from_slice(&hello);
    sent.extend_from_slice(b"early");
    c.write_all(&sent).unwrap();
    let mut reader = BufReader::new(c.try_clone().unwrap());
    let mut status = String::new();
    reader.read_line(&mut status).unwrap();
    assert_eq!(status, "HTTP/1.1 200 Connection established\r\n");
    let mut blank = String::new();
    reader.read_line(&mut blank).unwrap();
    c.write_all(b" and later").unwrap();
    let mut echoed = vec![0u8; hello.len() + 15];
    reader.read_exact(&mut echoed).unwrap();
    assert_eq!(&echoed[..hello.len()], &hello[..]);
    assert_eq!(&echoed[hello.len()..], b"early and later");
    let lines = r.lines();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(
        lines[0].contains(r#""kind":"tunnel","host":"github.com","port":443"#),
        "{}",
        lines[0]
    );
    assert!(lines[0].contains(r#""decision":"allow""#));
    assert!(lines[0].contains(r#""run":"run-1","step":"build","repo":"owner/repo""#));
}

#[test]
fn refuses_a_host_off_the_list_and_logs_it() {
    let r = rig(1, 1);
    for target in [
        "example.com:443",
        "github.com:22",
        "github.com.evil.com:443",
        "githubusercontent.com:443",
    ] {
        let mut c = r.connect();
        write!(c, "CONNECT {target} HTTP/1.1\r\n\r\n").unwrap();
        let answer = read_all(c);
        assert!(answer.starts_with("HTTP/1.1 403"), "{target}: {answer}");
    }
    assert!(r.net.dialled.lock().unwrap().is_empty());
    let lines = r.lines();
    assert_eq!(lines.len(), 4);
    assert!(lines.iter().all(|l| l.contains(r#""decision":"deny""#)));
    assert!(lines[0].contains(r#""host":"example.com""#));
}

#[test]
fn refuses_an_allowed_name_that_resolves_off_the_public_internet() {
    let r = rig(1, 1);
    for target in [
        "registry.npmjs.org:443",
        "api.github.com:443",
        "objects.githubusercontent.com:443",
    ] {
        let mut c = r.connect();
        write!(c, "CONNECT {target} HTTP/1.1\r\n\r\n").unwrap();
        let answer = read_all(c);
        assert!(answer.starts_with("HTTP/1.1 502"), "{target}: {answer}");
        assert!(answer.contains("off the public internet"), "{answer}");
    }
    assert!(r.net.dialled.lock().unwrap().is_empty());
}

#[test]
fn refuses_addresses_and_anything_but_routes_over_plain_http() {
    let r = rig(1, 1);
    for (request, status) in [
        ("CONNECT 140.82.112.3:443 HTTP/1.1\r\n\r\n", "400"),
        ("CONNECT [::1]:443 HTTP/1.1\r\n\r\n", "400"),
        ("CONNECT github.com HTTP/1.1\r\n\r\n", "400"),
        ("GET http://github.com/ HTTP/1.1\r\n\r\n", "403"),
        ("GET http://127.0.0.1:9/ HTTP/1.1\r\n\r\n", "403"),
        ("GET http://nope.loop.internal/ HTTP/1.1\r\n\r\n", "403"),
        (
            "GET http://anthropic.loop.internal:8080/ HTTP/1.1\r\n\r\n",
            "403",
        ),
        ("GET / HTTP/1.1\r\nhost: github.com\r\n\r\n", "400"),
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
        "the host got the credential after the ticket ended"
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
    *r.net.target.lock().unwrap() = Some(echo_server());
    let mut c = r.connect_until(now().saturating_sub(1));
    c.write_all(b"CONNECT github.com:443 HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
    assert!(answer.contains("expired"));
    assert!(r.net.dialled.lock().unwrap().is_empty());
}

#[test]
fn reaches_nothing_when_the_log_can_t_be_written() {
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let r = rig(port, 1);
    *r.net.target.lock().unwrap() = Some(echo_server());
    r.log.fail.store(true, Ordering::SeqCst);
    let mut c = r.connect();
    c.write_all(b"CONNECT github.com:443 HTTP/1.1\r\n\r\nhello")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 503"), "{answer}");
    assert!(!answer.contains("hello"));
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
    assert!(
        !answer.to_ascii_lowercase().contains("transfer-encoding"),
        "{answer}"
    );
    assert!(!body_of(&answer).contains(&KEY[..16]), "{answer}");
    let lines = r.lines();
    assert!(lines[1].contains(r#""decision":"cut""#), "{lines:?}");

    // An ordinary chunked answer reaches the box whole, decoded.
    let (port, _) = upstream(
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6;x=y\r\n world\r\n0\r\ntrailer: 1\r\n\r\n",
    );
    let r = rig(port, 1);
    let mut c = r.connect();
    c.write_all(b"GET http://anthropic.loop.internal/v1/models HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert_eq!(body_of(&answer), "hello world");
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
fn refuses_an_allowed_name_that_resolves_to_this_machine_s_own_public_address() {
    let r = rig(1, 1);
    *r.net.target.lock().unwrap() = Some(echo_server());
    // github.com resolves to 140.82.112.3 here: make that this machine's own.
    *r.net.own.lock().unwrap() = vec!["140.82.112.3".parse().unwrap()];
    let mut c = r.connect();
    c.write_all(b"CONNECT github.com:443 HTTP/1.1\r\n\r\n")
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
    // The ticket ends while the proxy is still connecting: the route's credential never goes out,
    // and a tunnel's early bytes don't either.
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let r = rig(port, 1);
    *r.net.delay.lock().unwrap() = Duration::from_secs(2);
    let mut c = r.connect_until(now() + 1);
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

    let echo = echo_server();
    *r.net.target.lock().unwrap() = Some(echo);
    let mut c = r.connect_until(now() + 1);
    c.write_all(b"CONNECT github.com:443 HTTP/1.1\r\n\r\nhello")
        .unwrap();
    let answer = read_all(c);
    assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
    assert!(!answer.contains("hello"), "{answer}");
}

#[test]
fn a_head_still_coming_when_the_ticket_ends_is_dropped() {
    // A box that sends its head a byte at a time doesn't keep the connection past its ticket.
    let r = rig(1, 1);
    let mut c = r.connect_until(now() + 1);
    let started = Instant::now();
    for b in b"CONNECT github.com:443 HTTP/1.1\r\n" {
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

/// A TLS server for `api.anthropic.com` whose certificate the rig's proxy trusts. It holds each
/// handshake until `hold` says go, then records what it was sent and answers `200 ok`.
fn tls_upstream(r: &Rig, hold: fn()) -> Arc<Mutex<Vec<Vec<u8>>>> {
    let made = rcgen::generate_simple_self_signed(vec!["api.anthropic.com".to_owned()]).unwrap();
    let cert = made.cert.der().clone();
    let key = rustls::pki_types::PrivateKeyDer::Pkcs8(made.signing_key.serialize_der().into());
    r.net.roots.lock().unwrap().push(cert.clone());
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
    let record = Arc::clone(&seen);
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
    seen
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
fn a_route_with_no_credential_still_drops_the_box_s() {
    let (port, seen) = upstream(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    let text = include_str!("../config.example.json").replace(
        "\"https://api.anthropic.com\"",
        &format!("\"http://127.0.0.1:{port}/base\""),
    );
    let mut config: serde_json::Value = serde_json::from_str(&text).unwrap();
    config["routes"]["anthropic"]
        .as_object_mut()
        .unwrap()
        .remove("credential");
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

#[test]
fn a_tunnel_carries_the_answer_after_the_box_ends_its_sending() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let target = listener.local_addr().unwrap();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut got = Vec::new();
        let _ = stream.read_to_end(&mut got);
        let _ = stream.write_all(b"answer-after-");
        let _ = stream.write_all(&got);
    });
    let r = rig(1, 1);
    *r.net.target.lock().unwrap() = Some(target);
    let mut c = r.connect();
    c.write_all(&connect_github(b"request")).unwrap();
    c.shutdown(std::net::Shutdown::Write).unwrap();
    let answer = read_all(c);
    assert!(answer.contains("\r\n\r\nanswer-after-"), "{answer:?}");
    assert!(answer.ends_with("request"), "{answer:?}");
}

#[test]
fn a_tunnel_carries_only_tls_for_the_host_it_named() {
    let (port, got) = upstream(b"");
    let target: SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
    let r = rig(1, 1);
    *r.net.target.lock().unwrap() = Some(target);
    let wrong = [
        (
            hello_for(Some("not-github.example")),
            "the TLS server name isn't the tunnel's host",
        ),
        (hello_for(None), "the TLS hello names no server"),
        (
            hello_with(Some("github.com"), &[(0xfe0d, &[0, 1, 2, 3])]),
            "the TLS hello hides the server it is for",
        ),
        (
            b"GET / HTTP/1.1\r\nhost: not-github.example\r\n\r\n".to_vec(),
            "a tunnel carries only TLS",
        ),
    ];
    for (first, why) in &wrong {
        let mut c = r.connect();
        let mut sent = b"CONNECT github.com:443 HTTP/1.1\r\n\r\n".to_vec();
        sent.extend_from_slice(first);
        sent.extend_from_slice(b"and the rest");
        c.write_all(&sent).unwrap();
        // The box had its 200; then the tunnel ends, with nothing passed on.
        let answer = read_all(c);
        assert_eq!(
            answer, "HTTP/1.1 200 Connection established\r\n\r\n",
            "{why}"
        );
    }
    // A hello that never comes ends the tunnel too, within the ticket.
    let mut c = r.connect_until(now() + 2);
    c.write_all(b"CONNECT github.com:443 HTTP/1.1\r\n\r\n")
        .unwrap();
    let answer = read_all(c);
    assert_eq!(answer, "HTTP/1.1 200 Connection established\r\n\r\n");
    thread::sleep(Duration::from_millis(200));
    assert!(
        got.lock().unwrap().iter().all(|request| request.is_empty()),
        "the host was sent something"
    );
    let lines = r.lines();
    let mut reasons = wrong.iter().map(|(_, why)| *why).collect::<Vec<_>>();
    reasons.push("no TLS hello in time");
    assert_eq!(lines.len(), 2 * reasons.len(), "{lines:?}");
    for (pair, why) in lines.chunks(2).zip(reasons) {
        assert!(pair[0].contains(r#""decision":"allow""#), "{pair:?}");
        assert!(pair[1].contains(r#""decision":"deny""#), "{pair:?}");
        assert!(pair[1].contains(why), "{why}: {pair:?}");
    }
    // The host's own name, in any case, opens the tunnel, though its hello comes in pieces.
    let hello = hello_for(Some("GitHub.com"));
    let mut c = r.connect();
    c.write_all(b"CONNECT github.com:443 HTTP/1.1\r\n\r\n")
        .unwrap();
    c.write_all(&hello[..20]).unwrap();
    thread::sleep(Duration::from_millis(100));
    c.write_all(&hello[20..]).unwrap();
    c.shutdown(std::net::Shutdown::Write).unwrap();
    let _ = read_all(c);
    thread::sleep(Duration::from_millis(200));
    assert!(
        got.lock().unwrap().iter().any(|request| request == &hello),
        "the hello didn't reach the host"
    );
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
fn a_tunnel_s_first_bytes_to_a_host_that_stops_reading_end_with_the_ticket() {
    use std::os::fd::AsRawFd;
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    shrink(listener.as_raw_fd(), libc::SO_RCVBUF);
    let target = listener.local_addr().unwrap();
    thread::spawn(move || {
        let (_stream, _) = listener.accept().unwrap();
        thread::sleep(Duration::from_secs(10));
    });
    let r = rig(1, 1);
    *r.net.target.lock().unwrap() = Some(target);
    *r.net.small.lock().unwrap() = true;
    let ends = now() + 2;
    let (mut c, finished) = serve_small(&r, ends);
    c.write_all(&connect_github(&[b'x'; 60_000])).unwrap();
    assert!(
        finished.recv_timeout(Duration::from_secs(6)).is_ok(),
        "the tunnel's first write outlived the ticket"
    );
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
        "the host got the credential after the ticket ended ({} bytes)",
        got.len()
    );
}
