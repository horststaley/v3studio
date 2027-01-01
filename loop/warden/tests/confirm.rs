//! `confirm`, through the real V3 Studio client against a local stand-in: who may change the logins.
//! The numbers are those of the README's rules, "A change to the logins".

mod fakes;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use fakes::serve_http;
use loop_warden::audit::{AuditLog, Verdict};
use loop_warden::config::GateConfig;
use loop_warden::http::Base;
use loop_warden::policy::Policies;
use loop_warden::pulls::{CheckResult, PullRequest, Pulls, Required};
use loop_warden::request::PrRef;
use loop_warden::secret::Secret;
use loop_warden::studio::HttpStudio;
use loop_warden::warden::{Outside, Reply, Warden};
use serde_json::{Value, json};

const CHANGE: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const PHONE: &str = "session-phone";
const TOKEN: &str = "read-only-token-0123";

/// A login change reads nothing of GitHub's.
struct NoGitHub;

impl Pulls for NoGitHub {
    fn pull(&self, _: &PrRef) -> Result<PullRequest, String> {
        panic!("a confirm read GitHub")
    }
    fn checks(&self, _: &str, _: &str) -> Result<Vec<CheckResult>, String> {
        panic!("a confirm read GitHub")
    }
    fn required_checks(&self, _: &str, _: &str) -> Result<Required, String> {
        panic!("a confirm read GitHub")
    }
    fn post_gate(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
        panic!("a confirm posted to GitHub")
    }
    fn app_id(&self) -> Result<u64, String> {
        panic!("a confirm read GitHub")
    }
}

struct Setup {
    dir: PathBuf,
    warden: Warden,
    asked: Arc<Mutex<Vec<String>>>,
}

/// A warden that confirms `sessions`, whose V3 Studio answers every request with `status` and `body`.
fn setup(name: &str, sessions: &[&str], status: u16, body: Value) -> Setup {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&asked);
    let url = serve_http(move |request| {
        assert_eq!(request.authorization, format!("Bearer {TOKEN}"));
        seen.lock()
            .unwrap()
            .push(format!("{} {}", request.method, request.path));
        (status, body.clone())
    });
    let config: GateConfig = serde_json::from_value(json!({
        "confirmed_sessions": sessions, "reviewers": 2, "repos": {},
    }))
    .unwrap();
    let (dir, warden) = warden(name);
    let warden = warden.with_outside(Outside {
        config,
        github: Box::new(NoGitHub),
        studio: Box::new(HttpStudio::new(
            Base::parse(&url).unwrap(),
            Secret::from_string(TOKEN.into()),
        )),
        phones: Box::new(|| Err("a confirm reads no phone".into())),
    });
    Setup { dir, warden, asked }
}

fn warden(name: &str) -> (PathBuf, Warden) {
    let dir =
        std::env::temp_dir().join(format!("loop-warden-confirm-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("policies")).unwrap();
    let policies = Policies::load(&dir.join("policies")).unwrap();
    let audit = AuditLog::open(&dir.join("audit.log")).unwrap();
    (dir, Warden::new(policies, audit))
}

fn confirm(warden: &Warden, change: &str) -> Reply {
    let line = json!({"op": "confirm", "change": change}).to_string();
    warden.handle(line.as_bytes(), None, 100)
}

fn last_record(dir: &std::path::Path) -> Value {
    let log = std::fs::read_to_string(dir.join("audit.log")).unwrap();
    serde_json::from_str(log.lines().last().unwrap()).unwrap()
}

fn answer(session: &str) -> Value {
    json!({"change": CHANGE, "session": session})
}

#[test]
fn a_change_a_confirmed_session_asked_for_is_allowed_and_names_it() {
    let setup = setup("allowed", &["laptop", PHONE], 200, answer(PHONE));
    let reply = confirm(&setup.warden, CHANGE);
    assert_eq!(reply.decision, Verdict::Allow, "{reply:?}");
    assert_eq!(serde_json::to_value(&reply).unwrap()["session"], PHONE);
    assert_eq!(
        *setup.asked.lock().unwrap(),
        [format!("GET /api/logins/changes/{CHANGE}")]
    );
    let record = last_record(&setup.dir);
    assert_eq!(record["op"], "confirm");
    assert_eq!(record["decision"], "allow");
    assert_eq!(record["subject"], format!("change {CHANGE}"));
    assert!(record["reasons"][0].as_str().unwrap().contains(PHONE));
}

#[test]
fn everything_else_is_denied_without_the_session() {
    let other = CHANGE.replace("00", "11");
    let long = "x".repeat(300 * 1024);
    let cases: Vec<(&str, &[&str], u16, Value)> = vec![
        ("unconfirmed", &[PHONE], 200, answer("session-agent")),
        ("near", &[PHONE], 200, answer("session-phone ")),
        ("case", &[PHONE], 200, answer("Session-Phone")),
        ("none-confirmed", &[], 200, answer(PHONE)),
        (
            "another-change",
            &[PHONE],
            200,
            json!({"change": other, "session": PHONE}),
        ),
        ("a-list", &[PHONE], 200, json!([CHANGE, PHONE])),
        ("no-change", &[PHONE], 200, json!({"session": PHONE})),
        ("no-session", &[PHONE], 200, json!({"change": CHANGE})),
        (
            "null-session",
            &[PHONE],
            200,
            json!({"change": CHANGE, "session": null}),
        ),
        ("not-an-object", &[PHONE], 200, json!(PHONE)),
        ("empty", &[PHONE], 200, Value::Null),
        (
            "too-long",
            &[PHONE],
            200,
            json!({"change": CHANGE, "session": PHONE, "more": long}),
        ),
        ("unknown", &[PHONE], 404, answer(PHONE)),
        ("created", &[PHONE], 201, answer(PHONE)),
        ("refused", &[PHONE], 403, answer(PHONE)),
        ("failed", &[PHONE], 500, answer(PHONE)),
    ];
    for (name, sessions, status, body) in cases {
        let setup = setup(name, sessions, status, body);
        let reply = confirm(&setup.warden, CHANGE);
        assert_eq!(reply.decision, Verdict::Deny, "{name}");
        let text = serde_json::to_string(&reply).unwrap();
        assert!(!text.contains("\"session\""), "{name}: {text}");
        assert!(!text.to_lowercase().contains("session-"), "{name}: {text}");
        let record = last_record(&setup.dir);
        assert_eq!(record["op"], "confirm", "{name}");
        assert_eq!(record["decision"], "deny", "{name}");
        assert!(!record.to_string().contains("session-"), "{name}: {record}");
    }
}

#[test]
fn a_malformed_change_never_reaches_v3_studio() {
    let setup = setup("malformed", &[PHONE], 200, answer(PHONE));
    for change in [
        "",
        &CHANGE[1..],
        &format!("{CHANGE}0"),
        &CHANGE.to_uppercase(),
        &format!("{}/", &CHANGE[1..]),
        &format!("{}é", &CHANGE[2..]),
    ] {
        assert_eq!(confirm(&setup.warden, change).decision, Verdict::Deny);
    }
    for line in [
        json!({"op": "confirm"}).to_string(),
        json!({"op": "confirm", "change": CHANGE, "session": PHONE}).to_string(),
        json!({"op": "confirm", "change": [CHANGE]}).to_string(),
        format!(r#"{{"op":"confirm","change":"{CHANGE}","change":"{CHANGE}"}}"#),
    ] {
        let reply = setup.warden.handle(line.as_bytes(), None, 100);
        assert_eq!(reply.decision, Verdict::Deny, "{line}");
    }
    assert!(setup.asked.lock().unwrap().is_empty());
}

#[test]
fn a_warden_without_a_gate_confirms_nothing() {
    let (_, warden) = warden("no-gate");
    assert_eq!(confirm(&warden, CHANGE).decision, Verdict::Deny);
}
