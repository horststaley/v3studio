//! The control socket and a box's socket, over real Unix sockets, with a fake warden. They skip
//! where Unix sockets can't be made, and say so; Fork CI sets LOOP_BOX_CI, which makes a skip fail.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use loop_proxy::config::{Config, ConfigFile};
use loop_proxy::control::{CONTROL_SOCKET, Server};
use loop_proxy::log::MemoryLog;
use loop_proxy::net::RealNet;
use loop_proxy::proxy::{Proxy, now};
use loop_proxy::warden::{MemorySpending, TicketSession, Warden, ticket_shape};

fn skip(why: &str) -> bool {
    if std::env::var_os("LOOP_BOX_CI").is_some() {
        panic!("LOOP_BOX_CI is set, so this can't be skipped: {why}");
    }
    eprintln!("skipped: {why}");
    true
}

/// Hands each ticket's session out once, as the warden does.
struct FakeWarden(Mutex<BTreeMap<String, TicketSession>>);

impl Warden for FakeWarden {
    fn claim(&self, ticket: &str) -> Result<TicketSession, String> {
        if !ticket_shape(ticket) {
            return Err("that isn't a proxy ticket".into());
        }
        self.0.lock().unwrap().remove(ticket).ok_or_else(|| {
            "no live proxy ticket matches: unknown, expired or claimed already".into()
        })
    }
}

fn ticket(n: u8) -> String {
    format!("wpt_{}", format!("{n:02x}").repeat(32))
}

struct Rig {
    dir: PathBuf,
    log: Arc<MemoryLog>,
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
            },
        ),
        (
            ticket(2),
            TicketSession {
                run: "run-2".into(),
                step: "build".into(),
                repo: "other/repo".into(),
                expires_at: now() + 3600,
            },
        ),
        (
            ticket(3),
            TicketSession {
                run: "run-3".into(),
                step: "build".into(),
                repo: "owner/repo".into(),
                expires_at: now().saturating_sub(1),
            },
        ),
        (
            ticket(4),
            TicketSession {
                run: "run-4".into(),
                step: "review".into(),
                repo: "owner/repo".into(),
                expires_at: now() + 3600,
            },
        ),
        (
            ticket(5),
            TicketSession {
                run: "run-5".into(),
                step: "build".into(),
                repo: "owner/repo".into(),
                expires_at: now() + 2,
            },
        ),
    ]);
    let log = Arc::new(MemoryLog::default());
    let server = Arc::new(Server::new(
        config,
        Proxy {
            net: Arc::new(RealNet),
            log: log.clone(),
            spending: Arc::new(MemorySpending::default()),
        },
        Box::new(FakeWarden(Mutex::new(sessions))),
        log.clone(),
    ));
    std::thread::spawn(move || server.run());
    let until = Instant::now() + Duration::from_secs(10);
    while !dir.join(CONTROL_SOCKET).exists() {
        assert!(Instant::now() < until, "the control socket never appeared");
        std::thread::sleep(Duration::from_millis(20));
    }
    Some(Rig { dir, log })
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
    // The others' tickets haven't ended, so their sockets are still there.
    assert!(one.exists() && four.exists());
    let _ = std::fs::remove_dir_all(&rig.dir);
}
