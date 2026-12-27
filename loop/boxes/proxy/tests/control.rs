//! The control socket and a box's socket, over real Unix sockets, with a fake warden. They skip
//! where Unix sockets can't be made, and say so; Fork CI sets LOOP_BOX_CI, which makes a skip fail.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use loop_proxy::config::{Config, ConfigFile};
use loop_proxy::control::{CONTROL_SOCKET, Server};
use loop_proxy::log::MemoryLog;
use loop_proxy::net::RealNet;
use loop_proxy::proxy::{Proxy, now};
use loop_proxy::secret::Secret;
use loop_proxy::warden::{
    Claimed, MemorySites, MemorySpending, Refusal, Renewed, TicketSession, Warden, ticket_shape,
};

fn skip(why: &str) -> bool {
    if std::env::var_os("LOOP_BOX_CI").is_some() {
        panic!("LOOP_BOX_CI is set, so this can't be skipped: {why}");
    }
    eprintln!("skipped: {why}");
    true
}

/// Hands each ticket's session out once, as the warden does, with a key and token named for its
/// run; renews nothing, as a warden that can't be reached; and keeps each session ended.
struct FakeWarden {
    sessions: Mutex<BTreeMap<String, TicketSession>>,
    ended: Arc<Mutex<Vec<(String, String)>>>,
}

impl Warden for FakeWarden {
    fn claim(&self, ticket: &str) -> Result<Claimed, String> {
        if !ticket_shape(ticket) {
            return Err("that isn't a proxy ticket".into());
        }
        let session = self
            .sessions
            .lock()
            .unwrap()
            .remove(ticket)
            .ok_or_else(|| {
                "no live proxy ticket matches: unknown, expired or claimed already".to_owned()
            })?;
        Ok(Claimed {
            key: Secret::new(format!("wps_{}", session.run).into_bytes()),
            token: Secret::new(format!("ghs_{}", session.run).into_bytes()),
            session,
        })
    }

    fn renew(&self, _: &Secret) -> Result<Renewed, Refusal> {
        Err(Refusal {
            unavailable: true,
            why: "can't reach the warden".into(),
        })
    }

    fn revoke(&self, _: &Secret, _: &Secret) -> Result<(), String> {
        Ok(())
    }

    fn end(&self, key: &Secret, token: &Secret) -> Result<(), String> {
        let text = |s: &Secret| String::from_utf8(s.expose().to_vec()).unwrap();
        self.ended.lock().unwrap().push((text(key), text(token)));
        Ok(())
    }
}

fn ticket(n: u8) -> String {
    format!("wpt_{}", format!("{n:02x}").repeat(32))
}

struct Rig {
    dir: PathBuf,
    log: Arc<MemoryLog>,
    /// The sessions the warden was told ended: each key and its last token.
    ended: Arc<Mutex<Vec<(String, String)>>>,
}

fn start(name: &str, callers: &[u32]) -> Option<Rig> {
    let dir = std::env::temp_dir().join(format!("loop-proxy-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    if let Err(e) = std::os::unix::net::UnixListener::bind(dir.join("probe.sock")) {
        skip(&format!("can't make a Unix socket here: {e}"));
        return None;
    }
    let _ = std::fs::remove_file(dir.join("probe.sock"));
    Some(serve(dir, callers))
}

/// A proxy serving the control socket in `dir`, as one that starts there.
fn serve(dir: PathBuf, callers: &[u32]) -> Rig {
    let callers: Vec<String> = callers.iter().map(u32::to_string).collect();
    let text = include_str!("../config.example.json")
        .replace("[990]", &format!("[{}]", callers.join(",")))
        .replace("/run/loop-proxy", dir.to_str().unwrap());
    let file: ConfigFile = serde_json::from_str(&text).unwrap();
    let config = Config::build(file, |_: &Path| Ok(b"sk-test-0123456789".to_vec())).unwrap();
    let sessions = BTreeMap::from([
        (
            ticket(1),
            TicketSession {
                run: "run-1".into(),
                step: "build".into(),
                repo: "owner/repo".into(),
                expires_at: now() + 3600,
                deadline: now() + 4 * 3600,
                sites: false,
            },
        ),
        (
            ticket(2),
            TicketSession {
                run: "run-2".into(),
                step: "build".into(),
                repo: "other/repo".into(),
                expires_at: now() + 3600,
                deadline: now() + 4 * 3600,
                sites: false,
            },
        ),
        (
            ticket(3),
            TicketSession {
                run: "run-3".into(),
                step: "build".into(),
                repo: "owner/repo".into(),
                expires_at: now().saturating_sub(1),
                deadline: now() + 4 * 3600,
                sites: false,
            },
        ),
        (
            ticket(4),
            TicketSession {
                run: "run-4".into(),
                step: "review".into(),
                repo: "owner/repo".into(),
                expires_at: now() + 3600,
                deadline: now() + 4 * 3600,
                sites: false,
            },
        ),
        (
            ticket(5),
            TicketSession {
                run: "run-5".into(),
                step: "build".into(),
                repo: "owner/repo".into(),
                expires_at: now() + 2,
                deadline: now() + 4 * 3600,
                sites: false,
            },
        ),
        (
            ticket(6),
            TicketSession {
                run: "run-6".into(),
                step: "wake".into(),
                repo: "owner/repo".into(),
                expires_at: now() + 3600,
                deadline: now() + 4 * 3600,
                sites: true,
            },
        ),
    ]);
    let log = Arc::new(MemoryLog::default());
    let ended = Arc::new(Mutex::new(Vec::new()));
    let server = Arc::new(Server::new(
        config,
        Proxy {
            net: Arc::new(RealNet),
            log: log.clone(),
            spending: Arc::new(MemorySpending::default()),
            sites: Arc::new(MemorySites::default()),
            own_addresses: Vec::new(),
        },
        Box::new(FakeWarden {
            sessions: Mutex::new(sessions),
            ended: Arc::clone(&ended),
        }),
        log.clone(),
    ));
    std::thread::spawn(move || server.run());
    let until = Instant::now() + Duration::from_secs(10);
    while UnixStream::connect(dir.join(CONTROL_SOCKET)).is_err() {
        assert!(Instant::now() < until, "the control socket never appeared");
        std::thread::sleep(Duration::from_millis(20));
    }
    Rig { dir, log, ended }
}

/// Waits for `what`, for up to 10 s.
fn within(what: &str, mut done: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < until, "{what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn ended(rig: &Rig, run: &str) -> bool {
    let session = (format!("wps_{run}"), format!("ghs_{run}"));
    rig.ended.lock().unwrap().contains(&session)
}

fn open(rig: &Rig, line: &str) -> serde_json::Value {
    let mut stream = UnixStream::connect(rig.dir.join(CONTROL_SOCKET)).unwrap();
    stream.write_all(line.as_bytes()).unwrap();
    let mut reply = String::new();
    BufReader::new(stream).read_line(&mut reply).unwrap();
    serde_json::from_str(&reply).unwrap()
}

fn me() -> u32 {
    unsafe { libc::getuid() }
}

#[test]
fn a_ticket_opens_one_socket_for_its_box_once() {
    let Some(rig) = start("once", &[me()]) else {
        return;
    };
    let reply = open(
        &rig,
        &format!("{{\"op\":\"open\",\"ticket\":\"{}\"}}\n", ticket(1)),
    );
    assert_eq!(reply["decision"], "allow", "{reply}");
    let socket = PathBuf::from(reply["socket"].as_str().unwrap());
    assert_eq!(socket.parent().unwrap(), rig.dir);
    let name = socket.file_name().unwrap().to_str().unwrap();
    assert!(
        name.starts_with("box-") && name.ends_with(".sock") && name.len() == 41,
        "{name}"
    );
    let mode = std::fs::metadata(&socket).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o660);

    // Through the box's socket, the project's allowlist holds.
    let mut conn = UnixStream::connect(&socket).unwrap();
    conn.write_all(b"GET http://example.com/ HTTP/1.1\r\n\r\n")
        .unwrap();
    let mut answer = String::new();
    conn.read_to_string(&mut answer).unwrap();
    assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");

    // The same ticket again, a ticket of another shape, or none, opens nothing.
    for line in [
        format!("{{\"op\":\"open\",\"ticket\":\"{}\"}}\n", ticket(1)),
        "{\"op\":\"open\",\"ticket\":\"ghs_token\"}\n".to_owned(),
        "{\"op\":\"open\"}\n".to_owned(),
        format!("{{\"op\":\"close\",\"ticket\":\"{}\"}}\n", ticket(9)),
        format!(
            "{{\"op\":\"open\",\"ticket\":\"{}\",\"socket\":\"/tmp/x\"}}\n",
            ticket(9)
        ),
    ] {
        let reply = open(&rig, &line);
        assert_eq!(reply["decision"], "deny", "{line}: {reply}");
        assert!(reply.get("socket").is_none());
    }
    // An expired ticket, and a repo no allowlist names, open nothing either.
    for n in [2, 3] {
        let reply = open(
            &rig,
            &format!("{{\"op\":\"open\",\"ticket\":\"{}\"}}\n", ticket(n)),
        );
        assert_eq!(reply["decision"], "deny", "{reply}");
    }
    let lines = rig.log.lines.lock().unwrap().clone();
    assert!(
        lines
            .iter()
            .any(|l| l.contains(r#""kind":"open""#) && l.contains(r#""decision":"allow""#))
    );
    assert!(
        lines.iter().all(|l| !l.contains(&ticket(1)[4..])),
        "{lines:?}"
    );
    let _ = std::fs::remove_dir_all(&rig.dir);
}

#[test]
fn only_a_ticket_that_says_so_opens_tunnels() {
    let Some(rig) = start("sites", &[me()]) else {
        return;
    };
    // The test's warden has no lists to give, which only a dispatcher's box is told.
    for (n, says) in [(1, "no CONNECT"), (6, "can't read which sites")] {
        let reply = open(
            &rig,
            &format!("{{\"op\":\"open\",\"ticket\":\"{}\"}}\n", ticket(n)),
        );
        let mut conn = UnixStream::connect(reply["socket"].as_str().unwrap()).unwrap();
        conn.write_all(b"CONNECT example.com:443 HTTP/1.1\r\n\r\n")
            .unwrap();
        let mut answer = String::new();
        conn.read_to_string(&mut answer).unwrap();
        assert!(answer.contains(says), "{n}: {answer}");
    }
    let _ = std::fs::remove_dir_all(&rig.dir);
}

#[test]
fn only_the_launcher_s_user_may_open_a_socket() {
    let Some(rig) = start("caller", &[me() + 1]) else {
        return;
    };
    let reply = open(
        &rig,
        &format!("{{\"op\":\"open\",\"ticket\":\"{}\"}}\n", ticket(1)),
    );
    assert_eq!(reply["decision"], "deny", "{reply}");
    // Refused before the ticket was claimed: it isn't spent.
    let entries: Vec<_> = std::fs::read_dir(&rig.dir).unwrap().flatten().collect();
    assert!(
        entries
            .iter()
            .all(|e| !e.file_name().to_str().unwrap().starts_with("box-"))
    );
    let _ = std::fs::remove_dir_all(&rig.dir);
}

/// Sends a refused request through a box's socket and returns the proxy's status line.
fn refused_through(socket: &Path, host: &str) -> String {
    let mut conn = UnixStream::connect(socket).unwrap();
    write!(conn, "GET http://{host}/ HTTP/1.1\r\n\r\n").unwrap();
    let mut answer = String::new();
    conn.read_to_string(&mut answer).unwrap();
    answer.lines().next().unwrap_or_default().to_string()
}

#[test]
fn each_box_s_socket_serves_its_own_ticket_alone_and_ends_with_it() {
    let Some(rig) = start("own", &[me()]) else {
        return;
    };
    let socket = |n: u8| {
        let reply = open(
            &rig,
            &format!("{{\"op\":\"open\",\"ticket\":\"{}\"}}\n", ticket(n)),
        );
        assert_eq!(reply["decision"], "allow", "{reply}");
        PathBuf::from(reply["socket"].as_str().unwrap())
    };
    let (one, four) = (socket(1), socket(4));
    assert_ne!(one, four);
    // Each socket is its own ticket's session: what goes through it is logged as that run's.
    assert!(refused_through(&one, "one.example").starts_with("HTTP/1.1 403"));
    assert!(refused_through(&four, "four.example").starts_with("HTTP/1.1 403"));
    let lines = rig.log.lines.lock().unwrap().clone();
    let of = |host: &str| -> serde_json::Value {
        let line = lines.iter().find(|l| l.contains(host)).unwrap();
        serde_json::from_str(line).unwrap()
    };
    assert_eq!(of("one.example")["run"], "run-1");
    assert_eq!(of("four.example")["run"], "run-4");
    assert_eq!(of("four.example")["step"], "review");

    // A socket lasts as long as its ticket: when the ticket ends, so does the socket.
    let five = socket(5);
    assert!(five.exists());
    let until = Instant::now() + Duration::from_secs(10);
    while five.exists() {
        assert!(Instant::now() < until, "the socket outlived its ticket");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(UnixStream::connect(&five).is_err());
    // The warden is told, with its last token, so it revokes the token.
    within("the warden wasn't told the session ended", || {
        ended(&rig, "run-5")
    });
    // The others' tickets haven't ended, so their sockets are still there.
    assert!(one.exists() && four.exists());
    assert!(!ended(&rig, "run-1") && !ended(&rig, "run-4"));
    let _ = std::fs::remove_dir_all(&rig.dir);
}

/// The launcher's inner half, which asks for the box's socket and then becomes podman: here, a
/// Python process that asks and then sleeps.
const INNER_HALF: &str = "import socket, sys, time
s = socket.socket(socket.AF_UNIX)
s.connect(sys.argv[1])
s.sendall(sys.argv[2].encode())
print(s.makefile().readline(), flush=True)
time.sleep(600)
";

#[test]
fn the_session_ends_when_the_process_that_asked_ends() {
    let Some(rig) = start("process", &[me()]) else {
        return;
    };
    if Command::new("python3").arg("--version").output().is_err() {
        skip("no python3 here");
        return;
    }
    let mut podman = Command::new("python3")
        .args(["-c", INNER_HALF])
        .arg(rig.dir.join(CONTROL_SOCKET))
        .arg(format!(
            "{{\"op\":\"open\",\"ticket\":\"{}\"}}\n",
            ticket(1)
        ))
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut reply = String::new();
    BufReader::new(podman.stdout.take().unwrap())
        .read_line(&mut reply)
        .unwrap();
    let reply: serde_json::Value = serde_json::from_str(&reply).unwrap();
    assert_eq!(reply["decision"], "allow", "{reply}");
    let socket = PathBuf::from(reply["socket"].as_str().unwrap());
    // A connection the box holds open, from a process that isn't the one that asked: the
    // container, which can outlive podman.
    let mut held = UnixStream::connect(&socket).unwrap();
    held.write_all(b"GET http://example.com/ HTTP/1.1\r\n")
        .unwrap();
    std::thread::sleep(Duration::from_millis(500));
    assert!(!ended(&rig, "run-1"));

    // Podman's process ends, and with it the box's network: the connection it held is cut, its
    // socket goes, and the warden is told, with its last token.
    podman.kill().unwrap();
    podman.wait().unwrap();
    let cut = Instant::now();
    held.set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let mut answer = String::new();
    let _ = held.read_to_string(&mut answer);
    assert!(cut.elapsed() < Duration::from_secs(5), "{answer}");
    within("the warden wasn't told the session ended", || {
        ended(&rig, "run-1")
    });
    within("the box's socket outlived its process", || !socket.exists());
    assert!(UnixStream::connect(&socket).is_err());
    let lines = rig.log.lines.lock().unwrap().clone();
    assert!(
        lines.iter().any(|l| l.contains("the box's process ended")),
        "{lines:?}"
    );
    let _ = std::fs::remove_dir_all(&rig.dir);
}

#[test]
fn a_restarted_proxy_leaves_no_box_a_way_out() {
    let Some(rig) = start("restart", &[me()]) else {
        return;
    };
    let reply = open(
        &rig,
        &format!("{{\"op\":\"open\",\"ticket\":\"{}\"}}\n", ticket(1)),
    );
    assert_eq!(reply["decision"], "allow", "{reply}");
    let socket = PathBuf::from(reply["socket"].as_str().unwrap());
    assert!(socket.exists());
    // A proxy that starts again in the same folder removes the sockets the stopped one left: a
    // box that had one has no network from then on. Its ticket was claimed, so the warden opens
    // it no second session. (The first proxy still runs in this process; a stopped one's
    // listeners, connections and tokens end with its process, which no test here can stage.)
    let control = rig.dir.join(CONTROL_SOCKET);
    let first = std::fs::metadata(&control).unwrap().ino();
    let again = serve(rig.dir.clone(), &[me()]);
    // The first proxy's control socket answers too, so `serve` may return before the new one
    // has bound its own, which comes after it removes the stale sockets.
    within("the restarted proxy never bound its control socket", || {
        std::fs::metadata(&control).is_ok_and(|m| m.ino() != first)
            && UnixStream::connect(&control).is_ok()
    });
    assert!(!socket.exists());
    assert!(UnixStream::connect(&socket).is_err());
    // The new proxy serves other boxes.
    let reply = open(
        &again,
        &format!("{{\"op\":\"open\",\"ticket\":\"{}\"}}\n", ticket(4)),
    );
    assert_eq!(reply["decision"], "allow", "{reply}");
    let _ = std::fs::remove_dir_all(&rig.dir);
}
