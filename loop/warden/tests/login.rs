//! `login` and `use`, through the real V3 Studio client against a local stand-in: the owner's Yes to the
//! use of a stored login. The numbers are those of the README's rules, "The use of a login".

mod fakes;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use fakes::serve_http;
use loop_warden::audit::{AuditLog, Verdict};
use loop_warden::config::GateConfig;
use loop_warden::github::format_utc;
use loop_warden::http::Base;
use loop_warden::phones::PhoneKey;
use loop_warden::policy::Policies;
use loop_warden::pulls::{CheckResult, PullRequest, Pulls, Required};
use loop_warden::request::PrRef;
use loop_warden::runs::Step;
use loop_warden::secret::Secret;
use loop_warden::server::unix_now;
use loop_warden::signed::message;
use loop_warden::studio::HttpStudio;
use loop_warden::warden::{Outside, Reply, Warden};
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};
use serde_json::{Value, json};

const USE: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const RUN: &str = "run-1";
const SERVER: &str = "garden-server";
const PHONE: &str = "session-phone";
const TOKEN: &str = "read-only-token-0123";

/// The use of a login reads nothing of GitHub's.
struct NoGitHub;

impl Pulls for NoGitHub {
    fn pull(&self, _: &PrRef) -> Result<PullRequest, String> {
        panic!("a login read GitHub")
    }
    fn checks(&self, _: &str, _: &str) -> Result<Vec<CheckResult>, String> {
        panic!("a login read GitHub")
    }
    fn required_checks(&self, _: &str, _: &str) -> Result<Required, String> {
        panic!("a login read GitHub")
    }
    fn post_gate(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
        panic!("a login posted to GitHub")
    }
    fn app_id(&self) -> Result<u64, String> {
        panic!("a login read GitHub")
    }
}

struct Setup {
    dir: PathBuf,
    warden: Warden,
    asked: Arc<Mutex<Vec<String>>>,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn phone() -> EcdsaKeyPair {
    let (kind, random) = (&ECDSA_P256_SHA256_ASN1_SIGNING, SystemRandom::new());
    let key = EcdsaKeyPair::generate_pkcs8(kind, &random).unwrap();
    EcdsaKeyPair::from_pkcs8(kind, key.as_ref(), &random).unwrap()
}

/// A warden whose V3 Studio answers every request with `status` and `body`, and whose owner has `phones`.
fn setup(
    name: &str,
    phones: Result<Vec<&EcdsaKeyPair>, String>,
    status: u16,
    body: Value,
) -> Setup {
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
        "confirmed_sessions": [PHONE], "reviewers": 2, "repos": {},
    }))
    .unwrap();
    let keys = phones.map(|phones| {
        let keys = phones
            .iter()
            .map(|phone| PhoneKey::parse(&hex(phone.public_key().as_ref())).unwrap());
        (SERVER.to_owned(), keys.collect::<Vec<_>>())
    });
    let (dir, warden) = warden(name);
    let warden = warden.with_outside(Outside {
        config,
        github: Box::new(NoGitHub),
        studio: Box::new(HttpStudio::new(
            Base::parse(&url).unwrap(),
            Secret::from_string(TOKEN.into()),
        )),
        phones: Box::new(move || keys.clone()),
    });
    Setup { dir, warden, asked }
}

fn warden(name: &str) -> (PathBuf, Warden) {
    let dir = std::env::temp_dir().join(format!("loop-warden-login-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("policies")).unwrap();
    let policies = Policies::load(&dir.join("policies")).unwrap();
    let audit = AuditLog::open(&dir.join("audit.log")).unwrap();
    (dir, Warden::new(policies, audit))
}

fn ask(warden: &Warden, request: &Value) -> Reply {
    warden.handle(request.to_string().as_bytes(), None, 100)
}

fn last_record(dir: &std::path::Path) -> Value {
    let log = std::fs::read_to_string(dir.join("audit.log")).unwrap();
    serde_json::from_str(log.lines().last().unwrap()).unwrap()
}

fn card() -> (Value, String) {
    let cards: Value = serde_json::from_str(include_str!("login-cards.json")).unwrap();
    let body: Vec<&str> = cards["cards"][0]["body"]
        .as_array()
        .unwrap()
        .iter()
        .map(|line| line.as_str().unwrap())
        .collect();
    (cards["use"].clone(), body.join("\n"))
}

/// V3 Studio's answer about the fixture's question, as `phone` signs `choice` to it now.
fn answered(phone: &EcdsaKeyPair, choice: &str) -> Value {
    let (what, body) = card();
    let at = format_utc(unix_now());
    let mut step = Step {
        name: "login".into(),
        kind: "ask".into(),
        status: "completed".into(),
        result: json!({"choice": choice, "asking": "a1", "answeredBySession": PHONE,
            "signedAt": at, "answeredAt": at}),
        request: json!({"title": "Sign in?", "kind": "login",
            "choices": ["Yes, once", "Yes, for this thread", "No"],
            "data": {"use": what, "body": body}}),
        asking: Some("a1".into()),
    };
    let bytes = message(SERVER, RUN, &step, choice, &at).unwrap();
    let signature = phone.sign(&SystemRandom::new(), &bytes).unwrap();
    step.result["signature"] = hex(signature.as_ref()).into();
    json!({
        "run": {"runId": RUN, "workflow": "loop-login", "status": "waiting"},
        "step": {"name": step.name, "kind": step.kind, "status": step.status, "threadId": null,
            "environmentId": null, "result": step.result, "request": step.request, "asking": "a1"},
        "project": null,
    })
}

#[test]
fn a_signed_yes_gives_the_store_its_use_once_recorded() {
    let phone = phone();
    for (choice, lasts) in [("Yes, once", "once"), ("Yes, for this thread", "thread")] {
        let setup = setup(lasts, Ok(vec![&phone]), 200, answered(&phone, choice));
        let before = unix_now();
        let reply = ask(&setup.warden, &json!({"op": "login", "run": RUN}));
        assert_eq!(reply.decision, Verdict::Allow, "{reply:?}");
        let login = &serde_json::to_value(&reply).unwrap()["login"];
        assert_eq!(login["use"], card().0);
        assert_eq!(login["lasts"], lasts);
        assert!(login["signed_at"].as_u64().unwrap() <= unix_now());
        assert!(login["signed_at"].as_u64().unwrap() + 60 >= before);
        assert_eq!(
            *setup.asked.lock().unwrap(),
            [format!("GET /api/workflows/runs/{RUN}/steps/login")]
        );
        let record = last_record(&setup.dir);
        assert_eq!(
            (&record["op"], &record["run"]),
            (&json!("login"), &json!(RUN))
        );
        assert!(
            record["reasons"][0]
                .as_str()
                .unwrap()
                .contains("login 3 on shop.example")
        );
    }
}

#[test]
fn everything_else_is_denied_without_the_use() {
    let (phone, other) = (phone(), phone());
    let cases = [
        ("no", Ok(vec![&phone]), 200, answered(&phone, "No")),
        (
            "other",
            Ok(vec![&phone]),
            200,
            answered(&other, "Yes, once"),
        ),
        ("no-phone", Ok(vec![]), 200, answered(&phone, "Yes, once")),
        (
            "unread-phones",
            Err("phones.json: not a list of phones".into()),
            200,
            answered(&phone, "Yes, once"),
        ),
        ("gone", Ok(vec![&phone]), 404, json!({})),
        (
            "failed",
            Ok(vec![&phone]),
            500,
            answered(&phone, "Yes, once"),
        ),
    ];
    for (name, phones, status, body) in cases {
        let setup = setup(name, phones, status, body);
        let reply = ask(&setup.warden, &json!({"op": "login", "run": RUN}));
        assert_eq!(reply.decision, Verdict::Deny, "{name}");
        let text = serde_json::to_string(&reply).unwrap();
        assert!(!text.contains("\"login\":"), "{name}: {text}");
        assert_eq!(last_record(&setup.dir)["decision"], "deny", "{name}");
    }
}

#[test]
fn a_use_is_allowed_only_while_v3_studio_asks_for_it() {
    let asked = json!({"op": "use", "use": USE, "run": RUN});
    let right = setup("use", Ok(vec![]), 200, json!({"use": USE, "run": RUN}));
    let reply = ask(&right.warden, &asked);
    assert_eq!(reply.decision, Verdict::Allow, "{reply:?}");
    assert_eq!(
        *right.asked.lock().unwrap(),
        [format!("GET /api/logins/uses/{USE}")]
    );
    let record = last_record(&right.dir);
    assert_eq!(record["subject"], format!("use {USE}"));
    assert_eq!(record["run"], RUN);
    for (name, status, body) in [
        ("another-run", 200, json!({"use": USE, "run": "run-2"})),
        (
            "another-use",
            200,
            json!({"use": USE.replace("00", "11"), "run": RUN}),
        ),
        ("a-list", 200, json!([USE, RUN])),
        ("no-run", 200, json!({"use": USE})),
        ("unknown", 404, json!({"use": USE, "run": RUN})),
        ("failed", 500, json!({"use": USE, "run": RUN})),
    ] {
        let setup = setup(&format!("use-{name}"), Ok(vec![]), status, body);
        assert_eq!(ask(&setup.warden, &asked).decision, Verdict::Deny, "{name}");
    }
}

#[test]
fn a_malformed_request_never_reaches_v3_studio() {
    let setup = setup(
        "malformed",
        Ok(vec![]),
        200,
        json!({"use": USE, "run": RUN}),
    );
    for request in [
        json!({"op": "login"}),
        json!({"op": "login", "run": ""}),
        json!({"op": "login", "run": RUN, "login": 3}),
        json!({"op": "use", "use": USE}),
        json!({"op": "use", "use": USE, "run": ""}),
        json!({"op": "use", "use": &USE[1..], "run": RUN}),
        json!({"op": "use", "use": USE.to_uppercase(), "run": RUN}),
    ] {
        assert_eq!(
            ask(&setup.warden, &request).decision,
            Verdict::Deny,
            "{request}"
        );
    }
    assert!(setup.asked.lock().unwrap().is_empty());
}

#[test]
fn a_warden_without_a_gate_allows_neither() {
    let (_, warden) = warden("no-gate");
    for request in [
        json!({"op": "login", "run": RUN}),
        json!({"op": "use", "use": USE, "run": RUN}),
    ] {
        assert_eq!(ask(&warden, &request).decision, Verdict::Deny);
    }
}
