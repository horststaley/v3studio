//! A box's session past its first grant, with tokens that last seconds: the keeper renews them
//! with a fake warden while git, gh and a model stream go through the proxy, over loopback TCP
//! standing in for the box's socket, and a child process stands in for the box's podman.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use loop_proxy::config::{Config, ConfigFile};
use loop_proxy::keeper::{BoxProcess, Timing, keep};
use loop_proxy::log::MemoryLog;
use loop_proxy::net::RealNet;
use loop_proxy::proxy::{Proxy, Session, now};
use loop_proxy::secret::{Secret, base64};
use loop_proxy::warden::{Claimed, MemorySites, MemorySpending, Refusal, Renewed, Warden};

const FIRST: &str = "ghs_first0123456789abcdefghij";
const KEY: &str = "wps_session-key";

fn skip(why: &str) -> bool {
    if std::env::var_os("LOOP_BOX_CI").is_some() {
        panic!("LOOP_BOX_CI is set, so this can't be skipped: {why}");
    }
    eprintln!("skipped: {why}");
    true
}

/// What the fake warden has done.
#[derive(Default)]
struct Ledger {
    /// Every token of the session, the first included.
    minted: Vec<String>,
    revoked: Vec<String>,
    /// The last token of each `end`.
    ended: Vec<String>,
    renewals: usize,
    /// How long each renewal takes the warden to answer.
    slow: Duration,
}

impl Ledger {
    fn live(&self, token: &str) -> bool {
        self.minted.iter().any(|t| t == token)
            && !self.revoked.iter().any(|t| t == token)
            && self.ended.is_empty()
    }
}

/// Renews with tokens that last `life` seconds, or refuses as `refusal` says.
struct FakeWarden {
    life: u64,
    refusal: Mutex<Option<Refusal>>,
    ledger: Arc<Mutex<Ledger>>,
}

impl Warden for FakeWarden {
    fn claim(&self, _: &str) -> Result<Claimed, String> {
        Err("the keeper never claims".into())
    }

    fn renew(&self, key: &Secret) -> Result<Renewed, Refusal> {
        assert_eq!(key.expose(), KEY.as_bytes());
        let slow = self.ledger.lock().unwrap().slow;
        thread::sleep(slow);
        if let Some(refusal) = self.refusal.lock().unwrap().clone() {
            return Err(refusal);
        }
        let mut ledger = self.ledger.lock().unwrap();
        ledger.renewals += 1;
        let token = format!("ghs_renewed{:04}abcdefghijklmnop", ledger.renewals);
        ledger.minted.push(token.clone());
        Ok(Renewed {
            token: Secret::new(token.into_bytes()),
            expires_at: now() + self.life,
        })
    }

    fn revoke(&self, key: &Secret, token: &Secret) -> Result<(), String> {
        assert_eq!(key.expose(), KEY.as_bytes());
        let token = String::from_utf8(token.expose().to_vec()).unwrap();
        self.ledger.lock().unwrap().revoked.push(token);
        Ok(())
    }

    fn end(&self, key: &Secret, token: &Secret) -> Result<(), String> {
        assert_eq!(key.expose(), KEY.as_bytes());
        let token = String::from_utf8(token.expose().to_vec()).unwrap();
        self.ledger.lock().unwrap().ended.push(token);
        Ok(())
    }
}

/// Which of the session's tokens a request's `authorization: Basic …` header carries, as GitHub
/// reads it.
fn token_in(head: &str, ledger: &Mutex<Ledger>) -> Option<String> {
    let value = head
        .lines()
        .find_map(|l| l.strip_prefix("authorization: Basic "))?
        .trim();
    let ledger = ledger.lock().unwrap();
    ledger
        .minted
        .iter()
        .find(|token| {
            base64(format!("x-access-token:{token}").as_bytes()).expose() == value.as_bytes()
        })
        .cloned()
}

/// GitHub and Fireworks on this machine. GitHub's paths answer only a live token of the
/// session's; each request's token is kept, and `/slow` and Fireworks' stream take `hold` to
/// answer.
struct Upstream {
    port: u16,
    tokens: Arc<Mutex<Vec<String>>>,
}

/// Shares no run of the proxy's leak scan with any token.
const REF: &str = "5d3e9c1f7a2b48e6905c3d1f7e2a4b6c8d0e1f2a";

fn pkt(line: &str) -> String {
    format!("{:04x}{line}", line.len() + 4)
}

fn upstream(ledger: Arc<Mutex<Ledger>>, hold: Duration) -> Upstream {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let tokens = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&tokens);
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { return };
            let (ledger, seen) = (Arc::clone(&ledger), Arc::clone(&seen));
            thread::spawn(move || answer(stream, &ledger, &seen, hold));
        }
    });
    Upstream { port, tokens }
}

fn answer(stream: TcpStream, ledger: &Mutex<Ledger>, seen: &Mutex<Vec<String>>, hold: Duration) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut head = String::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        head.push_str(&line);
        if line == "\r\n" {
            break;
        }
    }
    let length = head
        .lines()
        .find_map(|l| l.strip_prefix("content-length: "))
        .map_or(0, |n| n.trim().parse::<usize>().unwrap());
    let mut body = vec![0; length];
    let _ = reader.read_exact(&mut body);
    let path = head.split(' ').nth(1).unwrap_or_default().to_owned();
    let mut out = stream;
    if path.starts_with("/inference/") {
        // Fireworks' stream: its start, then the rest once `hold` has passed.
        let start = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"accounts/fireworks/models/example-model\",\"content\":[],\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n";
        let rest = "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":5}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
        let _ = write!(
            out,
            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n{:x}\r\n{start}\r\n",
            start.len()
        );
        thread::sleep(hold);
        let _ = write!(out, "{:x}\r\n{rest}\r\n0\r\n\r\n", rest.len());
        return;
    }
    let token = token_in(&head, ledger);
    if let Some(token) = &token {
        seen.lock().unwrap().push(token.clone());
    }
    if !token.is_some_and(|t| ledger.lock().unwrap().live(&t)) {
        let _ = out.write_all(
            b"HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: 27\r\n\r\n{\"message\":\"Bad credentials\"}",
        );
        return;
    }
    let (kind, body): (&str, String) = if path.starts_with("/o/r.git/info/refs") {
        let mut body = pkt("# service=git-upload-pack\n");
        body.push_str("0000");
        body.push_str(&pkt(&format!(
            "{REF} HEAD\0symref=HEAD:refs/heads/main agent=git/fake\n"
        )));
        body.push_str(&pkt(&format!("{REF} refs/heads/main\n")));
        body.push_str("0000");
        ("application/x-git-upload-pack-advertisement", body)
    } else if path == "/slow" {
        thread::sleep(hold);
        ("text/plain", "slow".into())
    } else {
        (
            "application/json; charset=utf-8",
            r#"{"login":"loop-box","id":1}"#.into(),
        )
    };
    let _ = write!(
        out,
        "HTTP/1.1 200 OK\r\ncontent-type: {kind}\r\ncontent-length: {}\r\n\r\n{body}",
        body.len()
    );
}

struct Rig {
    log: Arc<MemoryLog>,
    spending: Arc<MemorySpending>,
    ledger: Arc<Mutex<Ledger>>,
    session: Arc<Session>,
    upstream: Upstream,
    /// Where the box's connections go: the stand-in for its socket.
    box_port: u16,
    child: Child,
    keeper: Option<thread::JoinHandle<()>>,
    dir: PathBuf,
}

/// A session whose first grant lasts `first` seconds and the box `limit`, renewed with tokens
/// that last `life`, or refused as `refusal` says, and kept by `timing`.
fn start(
    name: &str,
    first: u64,
    limit: u64,
    life: u64,
    refusal: Option<Refusal>,
    hold: Duration,
    timing: Timing,
) -> Rig {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("renewal-{name}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let ledger = Arc::new(Mutex::new(Ledger {
        minted: vec![FIRST.to_owned()],
        ..Ledger::default()
    }));
    let upstream = upstream(Arc::clone(&ledger), hold);
    let mut config: serde_json::Value =
        serde_json::from_str(include_str!("../config.example.json")).unwrap();
    for route in ["github", "github-api"] {
        config["routes"][route]["upstream"] = format!("http://127.0.0.1:{}", upstream.port).into();
    }
    let fireworks: serde_json::Value =
        serde_json::from_str(include_str!("../config.fireworks.example.json")).unwrap();
    let mut route = fireworks["routes"]["fireworks"].clone();
    route["upstream"] = format!("http://127.0.0.1:{}/inference", upstream.port).into();
    config["routes"]["fireworks"] = route;
    config["allowlists"]["example"]["routes"]
        .as_array_mut()
        .unwrap()
        .push("fireworks".into());
    let file: ConfigFile = serde_json::from_str(&config.to_string()).unwrap();
    let config = Config::build(file, |_: &Path| Ok(b"fw-real-0123456789abcdef".to_vec())).unwrap();
    let log = Arc::new(MemoryLog::default());
    let spending = Arc::new(MemorySpending::default());
    let proxy = Arc::new(Proxy {
        net: Arc::new(RealNet),
        log: log.clone(),
        spending: spending.clone(),
        sites: Arc::new(MemorySites::default()),
        own_addresses: Vec::new(),
    });
    let session = Arc::new(Session::new(
        "run-1".into(),
        "build".into(),
        "owner/repo".into(),
        config.allowlist("owner/repo").unwrap(),
        now() + first,
        now() + limit,
        Secret::new(FIRST.as_bytes().to_vec()),
    ));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let box_port = listener.local_addr().unwrap().port();
    {
        let (proxy, session) = (Arc::clone(&proxy), Arc::clone(&session));
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                let (proxy, session) = (Arc::clone(&proxy), Arc::clone(&session));
                thread::spawn(move || proxy.serve(Box::new(stream), &session));
            }
        });
    }
    // The box's podman, as far as the keeper can tell.
    let child = Command::new("sleep").arg("600").spawn().unwrap();
    let process = BoxProcess::of_pid(child.id()).unwrap();
    let warden = FakeWarden {
        life,
        refusal: Mutex::new(refusal),
        ledger: Arc::clone(&ledger),
    };
    let keeper = {
        let (session, log) = (Arc::clone(&session), Arc::clone(&log));
        thread::spawn(move || {
            keep(
                &session,
                &Secret::new(KEY.as_bytes().to_vec()),
                &process,
                &warden,
                log.as_ref(),
                &timing,
            );
        })
    };
    Rig {
        log,
        spending,
        ledger,
        session,
        upstream,
        box_port,
        child,
        keeper: Some(keeper),
        dir,
    }
}

/// Renews when 3 of a grant's seconds are left, and looks every 50 ms.
fn quick() -> Timing {
    Timing {
        renew_before: 3,
        retry_every: Duration::from_millis(200),
        tick: Duration::from_millis(50),
    }
}

impl Rig {
    /// One request from the box: the proxy's whole answer.
    fn ask(&self, request: &str) -> String {
        let mut c = TcpStream::connect(("127.0.0.1", self.box_port)).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        c.write_all(request.as_bytes()).unwrap();
        let mut answer = Vec::new();
        let _ = c.read_to_end(&mut answer);
        String::from_utf8_lossy(&answer).into_owned()
    }

    fn git(&self) -> Option<Command> {
        if Command::new("git").arg("--version").output().is_err() {
            skip("no git here");
            return None;
        }
        let mut git = Command::new("git");
        self.isolated(&mut git);
        git.env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_TERMINAL_PROMPT", "0")
            .args([
                "-c",
                &format!("http.proxy=http://127.0.0.1:{}", self.box_port),
                "-c",
                "credential.helper=",
                "ls-remote",
                "http://github.localhost/o/r.git",
            ]);
        Some(git)
    }

    fn gh(&self) -> Option<Command> {
        if Command::new("gh").arg("--version").output().is_err() {
            skip("no gh here");
            return None;
        }
        let mut gh = Command::new("gh");
        self.isolated(&mut gh);
        let proxy = format!("http://127.0.0.1:{}", self.box_port);
        // As the image sets gh up: a placeholder token the proxy drops, and GitHub by the name
        // gh speaks plain http to.
        gh.env("GH_HOST", "github.localhost")
            .env("GH_TOKEN", "loop-box-placeholder")
            .env("GH_CONFIG_DIR", self.dir.join("gh"))
            .env("GH_NO_UPDATE_NOTIFIER", "1")
            .env("GH_PROMPT_DISABLED", "1")
            .env("HTTP_PROXY", &proxy)
            .env("HTTPS_PROXY", &proxy)
            .args(["api", "user", "--jq", ".login"]);
        Some(gh)
    }

    /// Only what the tool needs of the environment: no proxy settings of this machine's.
    fn isolated(&self, command: &mut Command) {
        command
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", &self.dir)
            .stdin(Stdio::null());
    }

    fn lines(&self) -> Vec<String> {
        self.log.lines.lock().unwrap().clone()
    }

    /// The keeper's lines: its renewals and the session's end.
    fn kept(&self) -> Vec<String> {
        self.lines()
            .into_iter()
            .filter(|l| l.contains(r#""kind":"session""#))
            .collect()
    }

    /// Waits for the keeper to end the session, within `within`.
    fn ended_within(&mut self, within: Duration) {
        let until = Instant::now() + within;
        let keeper = self.keeper.take().unwrap();
        while !keeper.is_finished() {
            assert!(Instant::now() < until, "the session outlived its end");
            thread::sleep(Duration::from_millis(20));
        }
        keeper.join().unwrap();
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn ran(what: &str, out: std::io::Result<std::process::Output>) -> String {
    let out = out.unwrap();
    assert!(
        out.status.success(),
        "{what} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn fireworks_stream() -> String {
    let body = r#"{"model":"accounts/fireworks/models/example-model","max_tokens":8,"stream":true,"messages":[{"role":"user","content":"hi"}]}"#;
    format!(
        "POST http://fireworks.loop.internal/v1/messages HTTP/1.1\r\nx-api-key: added-by-the-loop-proxy\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
        body.len()
    )
}

#[test]
fn git_gh_and_a_model_stream_work_past_the_first_grant() {
    // A first grant of 4 s, renewed with 4 s tokens when 3 are left: about once a second.
    let mut r = start("past", 4, 60, 4, None, Duration::from_secs(6), quick());
    let first_end = r.session.end();
    let (Some(mut git), Some(mut gh)) = (r.git(), r.gh()) else {
        return;
    };
    // A model stream that runs across the first grant's end.
    let stream = {
        let request = fireworks_stream();
        let port = r.box_port;
        thread::spawn(move || {
            let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
            c.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
            c.write_all(request.as_bytes()).unwrap();
            let mut answer = Vec::new();
            let _ = c.read_to_end(&mut answer);
            String::from_utf8_lossy(&answer).into_owned()
        })
    };
    assert!(ran("git ls-remote", git.output()).contains("refs/heads/main"));
    let early = r.upstream.tokens.lock().unwrap().len();
    // Past the first grant's end, and its token's.
    while now() <= first_end + 1 {
        thread::sleep(Duration::from_millis(100));
    }
    assert!(!r.ledger.lock().unwrap().live(FIRST));
    let mut git = r.git().unwrap();
    let refs = ran("git ls-remote", git.output());
    assert!(refs.contains(&format!("{REF}\trefs/heads/main")), "{refs}");
    assert_eq!(ran("gh api user", gh.output()).trim(), "loop-box");
    // The stream ended whole, its last chunk and all, and was reserved and settled once.
    let answer = stream.join().unwrap();
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert!(answer.contains("message_stop"), "{answer}");
    assert!(answer.ends_with("0\r\n\r\n"), "{answer}");
    assert_eq!(r.spending.reserved.lock().unwrap().len(), 1);
    assert_eq!(r.spending.settled.lock().unwrap().len(), 1);
    // Each GitHub request carried a token live as it was sent (the stand-in takes no other),
    // and those after the first token's end carried renewed ones.
    let tokens = r.upstream.tokens.lock().unwrap().clone();
    assert!(tokens.len() > early, "{tokens:?}");
    assert!(tokens[early..].iter().all(|t| t != FIRST), "{tokens:?}");
    let ledger = r.ledger.lock().unwrap();
    assert!(ledger.renewals >= 2, "{}", ledger.renewals);
    // Every token renewed past is revoked once nothing carries it: all but the newest, or the
    // one before it if the keeper hasn't looked since.
    assert!(
        ledger.revoked.len() + 2 >= ledger.minted.len(),
        "{:?}",
        ledger.revoked
    );
    assert!(ledger.revoked.iter().any(|t| t == FIRST));
    drop(ledger);
    // The box's process ends: so does the session, and the warden is told, with its last token.
    let _ = r.child.kill();
    r.ended_within(Duration::from_secs(5));
    let ledger = r.ledger.lock().unwrap();
    assert_eq!(ledger.ended.len(), 1);
    assert_eq!(Some(&ledger.ended[0]), ledger.minted.last());
    drop(ledger);
    assert!(r.session.expired());
    let kept = r.kept();
    assert!(kept.iter().any(|l| l.contains("renewed until")), "{kept:?}");
    assert!(
        kept.last().unwrap().contains("the box's process ended"),
        "{kept:?}"
    );
    // No line holds a token.
    for line in r.lines() {
        assert!(!line.contains("ghs_"), "{line}");
    }
}

#[test]
fn a_token_renewed_past_is_revoked_only_once_no_request_carries_it() {
    // A first grant of 6 s, so no renewal is due for the first 2.
    let r = start("held", 6, 60, 4, None, Duration::from_secs(5), quick());
    // A GitHub request that takes 5 s, carrying the first token across its renewal.
    let slow = {
        let port = r.box_port;
        thread::spawn(move || {
            let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
            c.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
            c.write_all(b"GET http://api.github.localhost/slow HTTP/1.1\r\n\r\n")
                .unwrap();
            let mut answer = String::new();
            let _ = c.read_to_string(&mut answer);
            answer
        })
    };
    // It reached GitHub with the first token, before any renewal.
    let until = Instant::now() + Duration::from_secs(2);
    while !r.upstream.tokens.lock().unwrap().iter().any(|t| t == FIRST) {
        assert!(
            Instant::now() < until,
            "the slow request never reached GitHub"
        );
        thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(r.ledger.lock().unwrap().renewals, 0);
    let until = Instant::now() + Duration::from_secs(10);
    while r.ledger.lock().unwrap().renewals < 1 {
        assert!(Instant::now() < until, "no renewals");
        thread::sleep(Duration::from_millis(50));
    }
    // The keeper looks again a few times.
    thread::sleep(Duration::from_millis(300));
    // Renewed past, but the slow request still carries it.
    assert!(!r.ledger.lock().unwrap().revoked.iter().any(|t| t == FIRST));
    let answer = slow.join().unwrap();
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert!(answer.ends_with("slow"), "{answer}");
    let until = Instant::now() + Duration::from_secs(5);
    while !r.ledger.lock().unwrap().revoked.iter().any(|t| t == FIRST) {
        assert!(Instant::now() < until, "the first token was never revoked");
        thread::sleep(Duration::from_millis(50));
    }
    // Once.
    thread::sleep(Duration::from_millis(500));
    let ledger = r.ledger.lock().unwrap();
    assert_eq!(ledger.revoked.iter().filter(|t| *t == FIRST).count(), 1);
}

#[test]
fn a_refused_renewal_ends_the_box_s_access_at_once() {
    let refusal = Refusal {
        unavailable: false,
        why: "the warden refused the renewal: run \"run-1\", step \"build\": the step is completed"
            .into(),
    };
    // The first renewal is due 2 s in, while a stream is going.
    let mut r = start(
        "refused",
        5,
        600,
        600,
        Some(refusal),
        Duration::from_secs(20),
        quick(),
    );
    // A stream that was going is cut, and the box reaches nothing more.
    let started = Instant::now();
    let answer = r.ask(&fireworks_stream());
    assert!(started.elapsed() < Duration::from_secs(10), "{answer}");
    assert!(!answer.ends_with("0\r\n\r\n"), "{answer}");
    r.ended_within(Duration::from_secs(5));
    let refused = r.ask("GET http://api.github.localhost/user HTTP/1.1\r\n\r\n");
    assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
    assert!(refused.contains("expired"), "{refused}");
    let ledger = r.ledger.lock().unwrap();
    assert_eq!(ledger.renewals, 0);
    assert_eq!(ledger.ended, [FIRST]);
    drop(ledger);
    let kept = r.kept();
    let last = kept.last().unwrap();
    assert!(last.contains("the box's session ended"), "{last}");
    assert!(last.contains("the step is completed"), "{last}");
    // The refused stream was still settled.
    assert_eq!(r.spending.settled.lock().unwrap().len(), 1);
}

#[test]
fn the_box_s_process_ending_cuts_a_box_that_lives_on() {
    // Podman's process ends while the container, which still holds its connections, lives on.
    let mut r = start(
        "podman",
        600,
        600,
        600,
        None,
        Duration::from_secs(20),
        quick(),
    );
    let held = {
        let port = r.box_port;
        thread::spawn(move || {
            let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
            c.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
            c.write_all(b"GET http://api.github.localhost/slow HTTP/1.1\r\n\r\n")
                .unwrap();
            let started = Instant::now();
            let mut answer = String::new();
            let _ = c.read_to_string(&mut answer);
            (answer, started.elapsed())
        })
    };
    thread::sleep(Duration::from_millis(500));
    let _ = r.child.kill();
    let _ = r.child.wait();
    r.ended_within(Duration::from_secs(5));
    let (answer, took) = held.join().unwrap();
    assert!(took < Duration::from_secs(5), "{took:?}: {answer}");
    assert!(!answer.ends_with("slow"), "{answer}");
    let refused = r.ask("GET http://api.github.localhost/user HTTP/1.1\r\n\r\n");
    assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
    assert_eq!(r.ledger.lock().unwrap().ended, [FIRST]);
    assert!(
        r.kept().last().unwrap().contains("the box's process ended"),
        "{:?}",
        r.kept()
    );
}

#[test]
fn no_renewal_passes_the_box_s_time_limit() {
    // Tokens of a minute, renewed when 3 s are left, for a box whose limit is 5 s away.
    let mut r = start("limit", 2, 5, 60, None, Duration::from_secs(1), quick());
    let deadline = r.session.deadline;
    let until = Instant::now() + Duration::from_secs(10);
    while r.ledger.lock().unwrap().renewals < 1 {
        assert!(Instant::now() < until, "no renewal");
        thread::sleep(Duration::from_millis(50));
    }
    // Renewed, but only to the limit, and not again: the keeper takes it as the warden answers.
    let until = Instant::now() + Duration::from_secs(2);
    while r.session.end() != deadline {
        assert!(Instant::now() < until, "the renewal wasn't taken");
        thread::sleep(Duration::from_millis(20));
    }
    r.ended_within(Duration::from_secs(10));
    assert!(now() >= deadline);
    assert_eq!(r.ledger.lock().unwrap().renewals, 1);
    let refused = r.ask("GET http://api.github.localhost/user HTTP/1.1\r\n\r\n");
    assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
    assert!(
        r.kept().last().unwrap().contains("time limit"),
        "{:?}",
        r.kept()
    );
}

#[test]
fn tokens_shorter_than_the_retry_wait_are_renewed_in_time() {
    // Tokens of 4 s, renewed when 3 s are left, with 30 s between tries: each is renewed again
    // before it ends all the same.
    let mut timing = quick();
    timing.retry_every = Duration::from_secs(30);
    let r = start("short", 4, 600, 4, None, Duration::from_secs(1), timing);
    let until = Instant::now() + Duration::from_secs(12);
    while Instant::now() < until {
        assert!(!r.session.expired(), "{:?}", r.kept());
        thread::sleep(Duration::from_millis(100));
    }
    assert!(r.ledger.lock().unwrap().renewals >= 3, "{:?}", r.kept());
    let answer = r.ask("GET http://api.github.localhost/user HTTP/1.1\r\n\r\n");
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
}

#[test]
fn a_warden_that_can_t_be_asked_leaves_access_only_until_the_grant_ends() {
    let refusal = Refusal {
        unavailable: true,
        why: "can't reach the warden: NotFound".into(),
    };
    let mut r = start(
        "unreachable",
        3,
        600,
        600,
        Some(refusal),
        Duration::from_secs(1),
        quick(),
    );
    let end = r.session.end();
    // It works till then.
    let answer = r.ask("GET http://api.github.localhost/user HTTP/1.1\r\n\r\n");
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    r.ended_within(Duration::from_secs(10));
    assert!(now() >= end);
    let kept = r.kept();
    assert!(
        kept.iter()
            .any(|l| l.contains("not renewed yet, asking again")),
        "{kept:?}"
    );
    assert!(
        kept.last().unwrap().contains("its grant ended unrenewed"),
        "{kept:?}"
    );
    let refused = r.ask("GET http://api.github.localhost/user HTTP/1.1\r\n\r\n");
    assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
}

#[test]
fn a_restarted_warden_s_refusal_cuts_the_box_at_its_next_renewal() {
    // The warden forgot the session: its answer to the renewal is a refusal it recorded.
    let refusal = Refusal {
        unavailable: false,
        why: "the warden refused the renewal: no live box session matches: unknown, ended, past \
              its deadline, or opened before the warden started"
            .into(),
    };
    let mut r = start(
        "warden-restart",
        5,
        600,
        600,
        Some(refusal),
        Duration::from_secs(1),
        quick(),
    );
    // Until the renewal is due, the box works on its grant.
    let answer = r.ask("GET http://api.github.localhost/user HTTP/1.1\r\n\r\n");
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    r.ended_within(Duration::from_secs(10));
    let refused = r.ask("GET http://api.github.localhost/user HTTP/1.1\r\n\r\n");
    assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
    assert!(
        r.kept()
            .last()
            .unwrap()
            .contains("opened before the warden started"),
        "{:?}",
        r.kept()
    );
    assert_eq!(r.ledger.lock().unwrap().ended, [FIRST]);
}

#[test]
fn the_box_s_process_ending_cuts_it_while_the_warden_is_slow_to_renew() {
    // A first grant of a minute, renewed when 59 s are left: the renewal is due a second in,
    // and the warden takes 15 s to answer it. The grant alone would last a minute.
    let mut timing = quick();
    timing.renew_before = 59;
    let mut r = start("slow", 60, 600, 600, None, Duration::from_secs(20), timing);
    r.ledger.lock().unwrap().slow = Duration::from_secs(15);
    // A request the container holds open across podman's end.
    let held = {
        let port = r.box_port;
        thread::spawn(move || {
            let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
            c.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
            c.write_all(b"GET http://api.github.localhost/slow HTTP/1.1\r\n\r\n")
                .unwrap();
            let mut answer = String::new();
            let _ = c.read_to_string(&mut answer);
            answer
        })
    };
    thread::sleep(Duration::from_secs(3));
    let _ = r.child.kill();
    let _ = r.child.wait();
    let killed = Instant::now();
    let answer = held.join().unwrap();
    assert!(killed.elapsed() < Duration::from_secs(3), "{answer}");
    assert!(!answer.ends_with("slow"), "{answer}");
    assert!(r.session.expired());
    // The renewal the warden is still answering didn't hold any of it up.
    assert_eq!(r.ledger.lock().unwrap().renewals, 0);
    let refused = r.ask("GET http://api.github.localhost/user HTTP/1.1\r\n\r\n");
    assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
}
