//! A whole launch through a stand-in warden on a Unix socket: refused, nothing starts; granted,
//! the grant reaches the box through sudo and nowhere else.

mod common;

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixListener;
use std::thread::JoinHandle;

use common::*;

/// Answers one request with `reply`, and hands back the request.
fn warden(bed: &Bed, reply: Option<String>) -> Option<JoinHandle<String>> {
    let path = bed.root.join("warden.sock");
    let listener = match UnixListener::bind(&path) {
        Ok(listener) => listener,
        Err(e) => {
            skip(&format!("can't make a Unix socket here: {e}"));
            return None;
        }
    };
    Some(std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut line = String::new();
        BufReader::new(&stream).read_line(&mut line).unwrap();
        if let Some(reply) = reply {
            (&stream).write_all(reply.as_bytes()).unwrap();
        }
        line
    }))
}

fn grant() -> String {
    format!(
        "{}\n",
        serde_json::json!({
            "decision": "allow",
            "reasons": ["permit base.cedar#4"],
            "policy_version": "v",
            "seq": 13,
            "credentials": {
                "repo": "o/r",
                "token": TOKEN,
                "expires_at": "2026-12-14T13:00:00Z",
                "permissions": {"contents": "write"},
                "proxy_ticket": TICKET,
                "proxy_ticket_expires_at": "2026-12-14T13:00:00Z",
            }
        })
    )
}

fn step(bed: &Bed, args: &[&str]) -> std::process::Command {
    let mut c = bed.provider();
    c.env("T3CODE_WORKFLOW_RUN_ID", RUN)
        .env("T3CODE_WORKFLOW_STEP", STEP)
        .env("T3CODE_THREAD_ID", THREAD)
        .env("ANTHROPIC_API_KEY", "the owner's own")
        .args(args);
    c
}

#[test]
fn a_granted_step_runs_boxed_with_its_grant() {
    let bed = Bed::new("granted");
    let Some(warden) = warden(&bed, Some(grant())) else {
        return;
    };
    bed.set("exit-code", "9");
    let out = run_with(&mut step(&bed, &["-p", "two words"]), b"in");
    assert_eq!(out.status.code(), Some(9), "{}", show(&out));
    assert_eq!(out.stdout, b"in");

    let request: serde_json::Value = serde_json::from_str(&warden.join().unwrap()).unwrap();
    assert_eq!(
        request,
        serde_json::json!({"op": "credentials", "run": RUN, "step": STEP, "repo": "o/r"})
    );
    let sudo = bed.recorded("sudo.args").unwrap();
    let mut wanted = vec!["-n".to_string(), "-u".into(), me(), "--".into()];
    wanted.push(bed.bin.canonicalize().unwrap().display().to_string());
    wanted.extend(["inner", "run", "claude", RUN, STEP].map(String::from));
    wanted.push(bed.worktree.canonicalize().unwrap().display().to_string());
    wanted.extend(["--", "-p", "two words"].map(String::from));
    assert_eq!(sudo, wanted);
    // sudo gets the grant in its environment and nothing else of the caller's.
    assert_eq!(
        bed.recorded_text("sudo.env").unwrap(),
        "LOOP_BOX_GITHUB_TOKEN\nLOOP_BOX_PROXY_TICKET\nPATH\nT3CODE_THREAD_ID\n"
    );
    assert!(!sudo.iter().any(|a| a.contains(TOKEN) || a.contains(TICKET)));
    assert_eq!(bed.provider_env("GH_TOKEN").as_deref(), Some(TOKEN));
    assert_eq!(
        bed.provider_env("T3CODE_THREAD_ID").as_deref(),
        Some(THREAD)
    );
    assert_eq!(bed.provider_env("ANTHROPIC_API_KEY"), None);
    assert_eq!(bed.recorded("provider.args").unwrap(), ["-p", "two words"]);
}

#[test]
fn a_refused_step_starts_nothing_and_says_why() {
    let bed = Bed::new("refused");
    let reply = "{\"decision\":\"deny\",\"reasons\":[\"step review/2/glm is completed\"],\"policy_version\":\"v\",\"seq\":4}\n";
    let Some(warden) = warden(&bed, Some(reply.into())) else {
        return;
    };
    let out = run_with(&mut step(&bed, &[]), b"");
    warden.join().unwrap();
    assert_eq!(out.status.code(), Some(125), "{}", show(&out));
    assert!(
        String::from_utf8_lossy(&out.stderr)
            .contains("the warden refused credentials: step review/2/glm is completed"),
        "{}",
        show(&out)
    );
    assert!(bed.recorded("sudo.args").is_none(), "sudo ran");
    assert!(bed.recorded("provider.args").is_none(), "the provider ran");
}

#[test]
fn a_warden_that_hangs_up_starts_nothing() {
    let bed = Bed::new("hung-up");
    let Some(warden) = warden(&bed, None) else {
        return;
    };
    let out = run_with(&mut step(&bed, &[]), b"");
    warden.join().unwrap();
    assert_eq!(out.status.code(), Some(125), "{}", show(&out));
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("ended early"),
        "{}",
        show(&out)
    );
    assert!(bed.recorded("sudo.args").is_none(), "sudo ran");
}
