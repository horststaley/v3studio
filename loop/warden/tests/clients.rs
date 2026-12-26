//! The gate's reads and post through the real GitHub and V3 Studio clients, against a local
//! HTTP server standing in for both.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use loop_warden::answer::{MAX_PERMIT, permit_body};
use loop_warden::github::{HttpGitHub, format_utc};
use loop_warden::http::Base;
use loop_warden::pulls::Pulls;
use loop_warden::request::PrRef;
use loop_warden::runs::Runs;
use loop_warden::secret::Secret;
use loop_warden::server::unix_now;
use loop_warden::studio::HttpStudio;
use serde_json::{Value, json};

#[derive(Debug, Clone)]
struct Seen {
    method: String,
    path: String,
    authorization: String,
    body: Value,
}

type Answer = Box<dyn Fn(&Seen) -> (u16, Vec<(&'static str, String)>, String) + Send>;

/// Serves one request per connection with `answer`, and keeps what it was sent.
fn serve(answer: Answer) -> Option<(String, Arc<Mutex<Vec<Seen>>>)> {
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(listener) => listener,
        Err(e) => {
            eprintln!("skipped: can't listen on loopback here ({e})");
            return None;
        }
    };
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let kept = Arc::clone(&seen);
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let mut parts = line.split_whitespace();
            let (method, path) = (
                parts.next().unwrap().to_owned(),
                parts.next().unwrap().to_owned(),
            );
            let (mut length, mut authorization) = (0, String::new());
            loop {
                let mut header = String::new();
                reader.read_line(&mut header).unwrap();
                let header = header.trim_end();
                if header.is_empty() {
                    break;
                }
                let (name, value) = header.split_once(':').unwrap();
                match name.to_ascii_lowercase().as_str() {
                    "content-length" => length = value.trim().parse().unwrap(),
                    "authorization" => authorization = value.trim().to_owned(),
                    _ => {}
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let seen = Seen {
                method,
                path,
                authorization,
                body: serde_json::from_slice(&body).unwrap_or(Value::Null),
            };
            let (status, headers, text) = answer(&seen);
            kept.lock().unwrap().push(seen);
            let mut out = format!(
                "HTTP/1.1 {status} X\r\nconnection: close\r\ncontent-length: {}\r\n",
                text.len()
            );
            for (name, value) in headers {
                out.push_str(&format!("{name}: {value}\r\n"));
            }
            out.push_str("\r\n");
            out.push_str(&text);
            let _ = stream.write_all(out.as_bytes());
        }
    });
    Some((url, seen))
}

fn key() -> Option<String> {
    let made = std::process::Command::new("openssl")
        .args(["genrsa", "-traditional", "2048"])
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    assert!(made.status.success());
    Some(String::from_utf8(made.stdout).unwrap())
}

const HEAD: &str = "1111111111111111111111111111111111111111";
const TOKEN: &str = "ghs_gate0123456789";

/// GitHub's answer to the gate's token request, with `permissions`.
fn token_answer(permissions: Value) -> String {
    token_lasting(permissions, 3600)
}

/// The same, for a token that expires `seconds` from now.
fn token_lasting(permissions: Value, seconds: u64) -> String {
    json!({
        "token": TOKEN,
        "expires_at": format_utc(unix_now() + seconds),
        "permissions": permissions,
        "repository_selection": "selected",
        "repositories": [{"full_name": "o/r"}],
    })
    .to_string()
}

fn gate_permissions() -> Value {
    json!({"checks": "read", "metadata": "read", "pull_requests": "read", "statuses": "write"})
}

fn app(url: &str, pem: String) -> HttpGitHub {
    HttpGitHub::new(
        Base::parse(url).unwrap(),
        "42".into(),
        BTreeMap::from([("o".to_owned(), 7)]),
        &Secret::from_string(pem),
    )
    .unwrap()
}

#[test]
fn the_github_client_reads_and_posts_with_a_scoped_token() {
    let Some(pem) = key() else {
        eprintln!("skipped: no openssl here");
        return;
    };
    let Some((url, seen)) = serve(Box::new(|seen| {
        let ok = |body: Value| (200, vec![], body.to_string());
        match (seen.method.as_str(), seen.path.as_str()) {
            ("POST", "/app/installations/7/access_tokens") => {
                (201, vec![], token_answer(gate_permissions()))
            }
            ("GET", "/repos/o/r/pulls/7") => ok(json!({
                "state": "open", "merged": false, "head": {"sha": HEAD},
                "base": {"ref": "team/main"}, "labels": [{"name": "x"}],
            })),
            ("GET", path)
                if path.starts_with(
                    "/repos/o/r/commits/1111111111111111111111111111111111111111/check-runs",
                ) =>
            {
                ok(
                    json!({"total_count": 1, "check_runs": [{"name": "Lint", "status": "completed", "conclusion": "success"}]}),
                )
            }
            ("GET", path)
                if path.starts_with(
                    "/repos/o/r/commits/1111111111111111111111111111111111111111/check-suites",
                ) =>
            {
                ok(json!({"total_count": 1000, "check_suites": []}))
            }
            ("GET", path)
                if path.starts_with(
                    "/repos/o/r/commits/1111111111111111111111111111111111111111/status",
                ) =>
            {
                ok(json!({"total_count": 1, "statuses": [{"context": "ci/x", "state": "pending"}]}))
            }
            ("GET", path) if path.starts_with("/repos/o/r/rules/branches/team/main") => ok(json!([
                {"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": "Lint"}]}},
            ])),
            ("POST", "/repos/o/r/statuses/1111111111111111111111111111111111111111") => {
                (201, vec![], "{}".into())
            }
            _ => (404, vec![], "{}".into()),
        }
    })) else {
        return;
    };
    let client = app(&url, pem);
    let pr = PrRef::parse("o/r#7").unwrap();
    let pull = client.pull(&pr).unwrap();
    assert_eq!(
        (pull.head.as_str(), pull.base.as_str(), pull.open),
        (HEAD, "team/main", true)
    );
    let checks = client.checks("o/r", HEAD).unwrap();
    assert_eq!(
        checks
            .iter()
            .map(|c| (c.name.as_str(), c.passed))
            .collect::<Vec<_>>(),
        [("Lint", true), ("ci/x", false)]
    );
    assert_eq!(
        client.required_checks("o/r", &pull.base).unwrap(),
        BTreeMap::from([("Lint".to_owned(), None)])
    );
    client
        .post_gate("o/r", HEAD, "run run-1, warden record 3")
        .unwrap();
    assert!(client.post_gate("o/r", "HEAD", "x").is_err());

    let seen = seen.lock().unwrap();
    // One installation token, for this repo alone, then reused.
    let minted: Vec<&Seen> = seen
        .iter()
        .filter(|s| s.path.starts_with("/app/"))
        .collect();
    assert_eq!(minted.len(), 1);
    assert!(minted[0].authorization.starts_with("Bearer ey"));
    assert_eq!(minted[0].body["repositories"], json!(["r"]));
    assert_eq!(
        minted[0].body["permissions"],
        json!({"checks": "read", "pull_requests": "read", "statuses": "write"})
    );
    for call in seen.iter().filter(|s| s.path.starts_with("/repos/")) {
        assert_eq!(
            call.authorization,
            format!("Bearer {TOKEN}"),
            "{}",
            call.path
        );
    }
    let posted = seen.iter().find(|s| s.path.contains("/statuses/")).unwrap();
    assert_eq!(posted.body["state"], "success");
    assert_eq!(posted.body["context"], "loop/gate");
}

#[test]
fn a_commit_past_githubs_check_suite_limit_is_refused() {
    let Some(pem) = key() else {
        eprintln!("skipped: no openssl here");
        return;
    };
    let Some((url, seen)) = serve(Box::new(|seen| {
        let ok = |body: Value| (200, vec![], body.to_string());
        match seen.path.as_str() {
            "/app/installations/7/access_tokens" => (201, vec![], token_answer(gate_permissions())),
            path if path.contains("/check-runs") => ok(json!({"total_count": 1, "check_runs": [
                {"name": "Lint", "status": "completed", "conclusion": "success"},
            ]})),
            path if path.contains("/check-suites") => {
                ok(json!({"total_count": 1001, "check_suites": []}))
            }
            _ => ok(json!({"total_count": 0, "statuses": []})),
        }
    })) else {
        return;
    };
    let err = app(&url, pem).checks("o/r", HEAD).unwrap_err();
    assert!(err.contains("more than 1000 check suites"), "{err}");
    // Counted after the check runs are read.
    let seen = seen.lock().unwrap();
    let at = |part: &str| seen.iter().position(|s| s.path.contains(part)).unwrap();
    assert!(at("/check-runs") < at("/check-suites"));
}

#[test]
fn check_runs_or_statuses_past_one_page_are_refused() {
    for long in ["/check-runs", "/status?"] {
        let Some(pem) = key() else {
            eprintln!("skipped: no openssl here");
            return;
        };
        let Some((url, seen)) = serve(Box::new(move |seen| {
            let ok = |body: Value| (200, vec![], body.to_string());
            // A page of one that GitHub counts as 101: more than the one page the gate reads, or
            // a list that changed under it.
            let count = |part: &str| if long == part { 101 } else { 1 };
            match seen.path.as_str() {
                "/app/installations/7/access_tokens" => {
                    (201, vec![], token_answer(gate_permissions()))
                }
                path if path.contains("/check-runs") => ok(json!({
                    "total_count": count("/check-runs"),
                    "check_runs": [{"name": "Lint", "status": "completed", "conclusion": "success"}],
                })),
                path if path.contains("/check-suites") => {
                    ok(json!({"total_count": 1, "check_suites": []}))
                }
                _ => ok(json!({
                    "total_count": count("/status?"),
                    "statuses": [{"context": "ci/x", "state": "success"}],
                })),
            }
        })) else {
            return;
        };
        let err = app(&url, pem).checks("o/r", HEAD).unwrap_err();
        assert!(err.contains("GitHub counts 101"), "{long}: {err}");
        // Each list is one request, never a second page.
        let seen = seen.lock().unwrap();
        assert!(!seen.iter().any(|s| s.path.contains("page=2")), "{long}");
    }
}

#[test]
fn a_github_refusal_is_an_error() {
    let Some(pem) = key() else {
        eprintln!("skipped: no openssl here");
        return;
    };
    let Some((url, _)) = serve(Box::new(|seen| match seen.path.as_str() {
        "/app/installations/7/access_tokens" => (201, vec![], token_answer(gate_permissions())),
        _ => (
            403,
            vec![],
            json!({"message": "Resource not accessible"}).to_string(),
        ),
    })) else {
        return;
    };
    let client = app(&url, pem);
    let err = client.pull(&PrRef::parse("o/r#7").unwrap()).unwrap_err();
    assert!(err.contains("403"), "{err}");
    assert!(client.post_gate("o/r", HEAD, "x").is_err());
}

#[test]
fn a_gate_token_wider_than_asked_is_revoked_and_never_used() {
    let Some(pem) = key() else {
        eprintln!("skipped: no openssl here");
        return;
    };
    let Some((url, seen)) = serve(Box::new(|seen| match seen.path.as_str() {
        "/app/installations/7/access_tokens" => {
            let mut wider = gate_permissions();
            wider["contents"] = json!("write");
            (201, vec![], token_answer(wider))
        }
        "/installation/token" => (204, vec![], String::new()),
        _ => (200, vec![], "{}".into()),
    })) else {
        return;
    };
    let client = app(&url, pem);
    let err = client.pull(&PrRef::parse("o/r#7").unwrap()).unwrap_err();
    assert!(err.contains("wasn't asked for"), "{err}");
    let seen = seen.lock().unwrap();
    assert!(
        seen.iter()
            .any(|s| s.method == "DELETE" && s.authorization == format!("Bearer {TOKEN}"))
    );
    assert!(!seen.iter().any(|s| s.path.starts_with("/repos/")));
}

#[test]
fn a_gate_token_too_short_lived_to_keep_is_revoked_and_never_used() {
    let Some(pem) = key() else {
        eprintln!("skipped: no openssl here");
        return;
    };
    // Valid for GitHub, but within the ten minutes before expiry when the gate mints anew.
    let Some((url, seen)) = serve(Box::new(|seen| match seen.path.as_str() {
        "/app/installations/7/access_tokens" => {
            (201, vec![], token_lasting(gate_permissions(), 590))
        }
        "/installation/token" => (204, vec![], String::new()),
        _ => (200, vec![], "{}".into()),
    })) else {
        return;
    };
    let client = app(&url, pem);
    let err = client.pull(&PrRef::parse("o/r#7").unwrap()).unwrap_err();
    assert!(err.contains("too soon for a gate"), "{err}");
    let seen = seen.lock().unwrap();
    assert!(
        seen.iter()
            .any(|s| s.method == "DELETE" && s.authorization == format!("Bearer {TOKEN}"))
    );
    assert!(!seen.iter().any(|s| s.path.starts_with("/repos/")));
}

#[test]
fn the_gate_takes_githubs_stateless_tokens() {
    let Some(pem) = key() else {
        eprintln!("skipped: no openssl here");
        return;
    };
    // `ghs_<app>_<JWT>`, its JWT made up here but with the header of the JWT the gate sent.
    let Some((url, seen)) = serve(Box::new(|seen| match seen.path.as_str() {
        "/app/installations/7/access_tokens" => {
            let header = seen.authorization["Bearer ".len()..].split('.').next();
            let signature = "c2lnbmVkLWJ5LWdpdGh1Yg-_".repeat(19);
            let token = format!("ghs_42_{}.eyJmYWtlIjp7fX0.{signature}", header.unwrap());
            let mut answer: Value =
                serde_json::from_str(&token_answer(gate_permissions())).unwrap();
            answer["token"] = json!(token);
            (201, vec![], answer.to_string())
        }
        "/repos/o/r/pulls/7" => (
            200,
            vec![],
            json!({"state": "open", "merged": false, "head": {"sha": HEAD},
                   "base": {"ref": "main"}, "labels": []})
            .to_string(),
        ),
        _ => (404, vec![], "{}".into()),
    })) else {
        return;
    };
    let client = app(&url, pem);
    let pull = client.pull(&PrRef::parse("o/r#7").unwrap()).unwrap();
    assert_eq!(pull.head, HEAD);
    let seen = seen.lock().unwrap();
    let read = seen
        .iter()
        .find(|s| s.path == "/repos/o/r/pulls/7")
        .unwrap();
    assert!(read.authorization.starts_with("Bearer ghs_42_eyJ"));
    assert!(!seen.iter().any(|s| s.method == "DELETE"));
}
#[test]
fn a_github_answer_quoting_another_jwt_passes_but_one_quoting_the_gate_tokens_signature_does_not() {
    // A stateless gate token, its JWT made up here with the header of the one the gate sent.
    let signature = "c2lnbmVkLWJ5LWdpdGh1Yg-_".repeat(19);
    let other = format!(
        "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJmYWtlIjp7fX0.{}",
        "b3RoZXItand0LXNpZ25lZA".repeat(15)
    );
    for (body, quoted) in [
        (format!("Fixes a bug. A JWT: {other}"), false),
        (format!("Part of it: ...{}...", &signature[40..60]), true),
    ] {
        let Some(pem) = key() else {
            eprintln!("skipped: no openssl here");
            return;
        };
        let signature = signature.clone();
        let Some((url, seen)) = serve(Box::new(move |seen| match seen.path.as_str() {
            "/app/installations/7/access_tokens" => {
                let header = seen.authorization["Bearer ".len()..].split('.').next();
                let token = format!("ghs_42_{}.eyJmYWtlIjp7fX0.{signature}", header.unwrap());
                let mut answer: Value =
                    serde_json::from_str(&token_answer(gate_permissions())).unwrap();
                answer["token"] = json!(token);
                (201, vec![], answer.to_string())
            }
            "/installation/token" => (204, vec![], String::new()),
            "/repos/o/r/pulls/7" => (
                200,
                vec![],
                json!({"state": "open", "merged": false, "head": {"sha": HEAD},
                       "base": {"ref": "main"}, "labels": [], "body": body})
                .to_string(),
            ),
            _ => (404, vec![], "{}".into()),
        })) else {
            return;
        };
        let client = app(&url, pem);
        let pull = client.pull(&PrRef::parse("o/r#7").unwrap());
        let seen = seen.lock().unwrap();
        let revoked = seen.iter().any(|s| s.method == "DELETE");
        if quoted {
            let err = pull.unwrap_err();
            assert!(err.contains("quoted the gate's token"), "{err}");
            assert!(revoked);
        } else {
            assert_eq!(pull.unwrap().head, HEAD);
            assert!(!revoked);
        }
    }
}

#[test]
fn a_github_answer_quoting_the_gate_token_is_refused_and_the_token_revoked() {
    // As it is, and with every character `\u`-escaped, which hides it from the bytes.
    let escaped: String = TOKEN.bytes().map(|b| format!("\\u{b:04x}")).collect();
    for status in [format!("\"{TOKEN}\""), format!("\"{escaped}\"")] {
        let Some(pem) = key() else {
            eprintln!("skipped: no openssl here");
            return;
        };
        let runs = format!(
            r#"{{"total_count": 1, "check_runs": [{{"name": "Lint", "status": {status}, "conclusion": "failure"}}]}}"#
        );
        let Some((url, seen)) = serve(Box::new(move |seen| match seen.path.as_str() {
            "/app/installations/7/access_tokens" => (201, vec![], token_answer(gate_permissions())),
            "/installation/token" => (204, vec![], String::new()),
            path if path.contains("/check-runs") => (200, vec![], runs.clone()),
            _ => (
                200,
                vec![],
                json!({"total_count": 0, "statuses": []}).to_string(),
            ),
        })) else {
            return;
        };
        let client = app(&url, pem);
        let err = client.checks("o/r", HEAD).unwrap_err();
        assert!(err.contains("quoted the gate's token"), "{err}");
        assert!(err.contains("the token was revoked"), "{err}");
        assert!(!err.contains(TOKEN) && !err.contains("gate0123"), "{err}");
        // Revoked, and not kept: the next call mints another.
        let _ = client.pull(&PrRef::parse("o/r#7").unwrap());
        let seen = seen.lock().unwrap();
        assert!(
            seen.iter()
                .any(|s| s.method == "DELETE" && s.authorization == format!("Bearer {TOKEN}"))
        );
        let mints = seen
            .iter()
            .filter(|s| s.path == "/app/installations/7/access_tokens")
            .count();
        assert_eq!(mints, 2, "{status}");
    }
}

/// The most calls one gate makes on the installation's limit: an App token, the PR twice, one page
/// each of rules, check runs and statuses, the check suite count, the post, and revoking a token
/// an answer quoted. The warden charges a gate request for this many. The App's own id, kept once
/// read with its JWT (see `the_apps_own_id_is_read_once_with_its_jwt`), is on the App's limit
/// instead.
#[test]
fn a_gate_makes_at_most_nine_installation_calls() {
    let Some(pem) = key() else {
        eprintln!("skipped: no openssl here");
        return;
    };
    let Some((url, seen)) = serve(Box::new(move |seen| {
        let ok = |body: Value| (200, vec![], body.to_string());
        match seen.path.as_str() {
            "/app/installations/7/access_tokens" => (201, vec![], token_answer(gate_permissions())),
            "/installation/token" => (204, vec![], String::new()),
            "/repos/o/r/pulls/7" => ok(json!({
                "state": "open", "merged": false, "head": {"sha": HEAD},
                "base": {"ref": "main"}, "labels": [],
            })),
            // Just short of a full page: all the rules there are.
            path if path.contains("/rules/branches/") => {
                ok(Value::Array(vec![json!({"type": "pull_request"}); 99]))
            }
            // Full pages GitHub counts as all there are.
            path if path.contains("/check-runs") => {
                let runs: Vec<Value> = (0..100)
                    .map(|i| json!({"name": format!("c{i}"), "status": "completed", "conclusion": "success"}))
                    .collect();
                ok(json!({"total_count": 100, "check_runs": runs}))
            }
            path if path.contains("/check-suites") => {
                ok(json!({"total_count": 1, "check_suites": []}))
            }
            path if path.contains("/status?") => {
                let statuses: Vec<Value> = (0..100)
                    .map(|i| json!({"context": format!("s{i}"), "state": "success"}))
                    .collect();
                ok(json!({"total_count": 100, "statuses": statuses}))
            }
            // The post's answer quotes the token, so it's revoked.
            path if path.starts_with("/repos/o/r/statuses/") => {
                (201, vec![], json!({"description": TOKEN}).to_string())
            }
            _ => (404, vec![], "{}".into()),
        }
    })) else {
        return;
    };
    let client = app(&url, pem);
    let pr = PrRef::parse("o/r#7").unwrap();
    let pull = client.pull(&pr).unwrap();
    client.required_checks("o/r", &pull.base).unwrap();
    assert_eq!(client.checks("o/r", HEAD).unwrap().len(), 200);
    client.pull(&pr).unwrap();
    let err = client.post_gate("o/r", HEAD, "x").unwrap_err();
    assert!(err.contains("the token was revoked"), "{err}");
    assert_eq!(seen.lock().unwrap().len(), 9);
}

#[test]
fn branch_rules_are_read_in_one_page_and_a_full_one_is_refused() {
    let Some(pem) = key() else {
        eprintln!("skipped: no openssl here");
        return;
    };
    let Some((url, seen)) = serve(Box::new(|seen| match seen.path.as_str() {
        "/app/installations/7/access_tokens" => (201, vec![], token_answer(gate_permissions())),
        path if path.contains("/rules/branches/") => (
            200,
            vec![],
            Value::Array(vec![json!({"type": "pull_request"}); 100]).to_string(),
        ),
        _ => (404, vec![], "{}".into()),
    })) else {
        return;
    };
    let err = app(&url, pem).required_checks("o/r", "main").unwrap_err();
    assert!(err.contains("fill the one page of 100"), "{err}");
    let seen = seen.lock().unwrap();
    let reads: Vec<&str> = seen
        .iter()
        .filter(|s| s.path.contains("/rules/"))
        .map(|s| s.path.as_str())
        .collect();
    assert_eq!(reads, ["/repos/o/r/rules/branches/main?per_page=100"]);
}

#[test]
fn a_gate_token_github_refuses_is_dropped_and_the_next_gate_mints_another() {
    let Some(pem) = key() else {
        eprintln!("skipped: no openssl here");
        return;
    };
    let Some((url, seen)) = serve(Box::new(|seen| match seen.path.as_str() {
        "/app/installations/7/access_tokens" => (201, vec![], token_answer(gate_permissions())),
        _ => (
            401,
            vec![],
            json!({"message": "Bad credentials"}).to_string(),
        ),
    })) else {
        return;
    };
    let client = app(&url, pem);
    let pr = PrRef::parse("o/r#7").unwrap();
    for _ in 0..2 {
        let err = client.pull(&pr).unwrap_err();
        assert!(err.contains("401"), "{err}");
    }
    let seen = seen.lock().unwrap();
    let mints = seen
        .iter()
        .filter(|s| s.path == "/app/installations/7/access_tokens")
        .count();
    assert_eq!(mints, 2);
}

#[test]
fn the_apps_own_id_is_read_once_with_its_jwt() {
    let Some(pem) = key() else {
        eprintln!("skipped: no openssl here");
        return;
    };
    let Some((url, seen)) = serve(Box::new(|seen| match seen.path.as_str() {
        "/app" => (
            200,
            vec![],
            json!({"id": 1234, "slug": "warden"}).to_string(),
        ),
        _ => (404, vec![], "{}".into()),
    })) else {
        return;
    };
    let client = app(&url, pem);
    assert_eq!(client.app_id(), Ok(1234));
    assert_eq!(client.app_id(), Ok(1234));
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(
        (seen[0].method.as_str(), seen[0].path.as_str()),
        ("GET", "/app")
    );
    assert!(seen[0].authorization.starts_with("Bearer ey"));
    drop(seen);

    // An answer with no id is an error, and isn't kept.
    let Some(pem) = key() else { return };
    let Some((url, _)) = serve(Box::new(|_| (200, vec![], "{}".into()))) else {
        return;
    };
    assert!(app(&url, pem).app_id().is_err());
}

#[test]
fn a_permit_question_at_the_longest_policy_fits_one_step_read() {
    // The longest policy the warden takes, its comment all backslashes, which JSON doubles: the
    // question carries it twice, as the policy and in the body.
    let start = r#"permit (principal, action == Loop::Action::"comment", resource);"#;
    let policy = format!("{start}\n// {}", "\\".repeat(MAX_PERMIT - start.len() - 4));
    assert_eq!(policy.len(), MAX_PERMIT);
    let body = permit_body(&policy).unwrap();
    let answer = json!({
        "run": {"runId": "run-1", "workflow": "ticket", "status": "running"},
        "step": {"name": "widen", "kind": "ask", "status": "completed",
                 "threadId": null, "environmentId": null,
                 "result": {"choice": "Permit", "answeredBySession": "phone",
                            "reason": "r".repeat(8_000)},
                 "request": {"kind": "permit", "title": "t".repeat(1_000),
                             "choices": ["Permit", "Decline"],
                             "data": {"policy": policy, "body": body}}},
        "project": null,
    })
    .to_string();
    assert!(answer.len() > 4 * MAX_PERMIT);
    let Some((url, _)) = serve(Box::new(move |_| (200, vec![], answer.clone()))) else {
        return;
    };
    let studio = HttpStudio::new(
        Base::parse(&url).unwrap(),
        Secret::from_string("read-only-token-0123".into()),
    );
    let read = studio.step("run-1", "widen").unwrap().unwrap();
    assert_eq!(
        read.step.request["data"]["policy"].as_str().unwrap().len(),
        MAX_PERMIT
    );
}

#[test]
fn the_studio_client_reads_one_step_with_its_token() {
    let Some((url, seen)) = serve(Box::new(|seen| match seen.path.as_str() {
        "/api/workflows/runs/run-1/steps/merge%2F1111111111111111111111111111111111111111" => (
            200,
            vec![("content-type", "application/json".to_owned())],
            json!({
                "run": {"runId": "run-1", "workflow": "ticket", "status": "running"},
                "step": {"name": format!("merge/{HEAD}"), "kind": "ask", "status": "completed",
                         "threadId": null, "environmentId": null,
                         "result": {"choice": "Merge", "answeredBySession": "phone",
                                    "asking": "asking-1"},
                         "request": {"kind": "merge", "data": {"head": HEAD}},
                         "asking": "asking-1"},
                "project": null,
            })
            .to_string(),
        ),
        "/api/workflows/runs/run-1/steps/review%2F1%2Fglm" => (500, vec![], String::new()),
        "/api/workflows/runs/run-1/steps" => (
            200,
            vec![],
            json!({"runId": "run-1", "steps": ["review/1/glm", format!("merge/{HEAD}")]})
                .to_string(),
        ),
        "/api/workflows/runs/run-2/steps" => (
            200,
            vec![],
            json!({"runId": "run-1", "steps": []}).to_string(),
        ),
        _ => (404, vec![], String::new()),
    })) else {
        return;
    };
    let studio = HttpStudio::new(
        Base::parse(&url).unwrap(),
        Secret::from_string("read-only-token-0123".into()),
    );
    let read = studio
        .step("run-1", &format!("merge/{HEAD}"))
        .unwrap()
        .unwrap();
    assert_eq!(read.workflow, "ticket");
    assert_eq!(read.step.result["answeredBySession"], "phone");
    assert_eq!(read.step.request["data"]["head"], HEAD);
    assert_eq!(read.step.asking.as_deref(), Some("asking-1"));
    assert_eq!(studio.step("run-1", "nothing").unwrap(), None);
    assert!(studio.step("run-1", "review/1/glm").is_err());
    assert_eq!(
        Runs::step_names(&studio, "run-1").unwrap(),
        Some(vec!["review/1/glm".to_owned(), format!("merge/{HEAD}")])
    );
    assert_eq!(Runs::step_names(&studio, "run-3").unwrap(), None);
    // A list for another run is refused, never read as this one's.
    let other = Runs::step_names(&studio, "run-2").unwrap_err();
    assert!(other.contains("another run"), "{other}");

    let seen = seen.lock().unwrap();
    assert!(
        seen.iter()
            .all(|s| s.method == "GET" && s.authorization == "Bearer read-only-token-0123")
    );
}
