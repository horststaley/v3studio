//! A whole launch through a stand-in warden on a Unix socket: refused, nothing starts; granted,
//! the grant reaches the box through sudo and nowhere else.

mod common;

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixListener;
use std::process::Output;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use common::*;

/// How long the stand-in warden waits to be asked, and then for the request's line.
const WAIT: Duration = Duration::from_secs(60);

/// Answers one request with `reply`, and hands back the request, or why there was none: it waits
/// at most [`WAIT`], so a launcher that never asks fails its test rather than hanging it.
fn warden(bed: &Bed, reply: Option<String>) -> Option<JoinHandle<Result<String, String>>> {
    let path = bed.root.join("warden.sock");
    let listener = match UnixListener::bind(&path) {
        Ok(listener) => listener,
        Err(e) => {
            skip(&format!("can't make a Unix socket here: {e}"));
            return None;
        }
    };
    listener.set_nonblocking(true).unwrap();
    Some(std::thread::spawn(move || {
        let end = Instant::now() + WAIT;
        let stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if Instant::now() >= end {
                        return Err(format!("nothing asked the warden within {WAIT:?}"));
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(e) => return Err(format!("the warden's accept failed: {e}")),
            }
        };
        stream.set_nonblocking(false).map_err(|e| e.to_string())?;
        stream
            .set_read_timeout(Some(WAIT))
            .map_err(|e| e.to_string())?;
        let mut line = String::new();
        BufReader::new(&stream)
            .read_line(&mut line)
            .map_err(|e| format!("reading the request: {e}"))?;
        if let Some(reply) = reply {
            (&stream)
                .write_all(reply.as_bytes())
                .map_err(|e| format!("answering: {e}"))?;
        }
        Ok(line)
    }))
}

/// The request the stand-in warden was sent, failing with the launcher's output if there was none.
fn asked(warden: JoinHandle<Result<String, String>>, out: &Output) -> String {
    match warden.join() {
        Ok(Ok(line)) => line,
        Ok(Err(why)) => panic!("{why}: {}", show(out)),
        Err(_) => panic!("the stand-in warden panicked: {}", show(out)),
    }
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
                "proxy_ticket": TICKET,
                "proxy_ticket_expires_at": "2026-12-14T13:00:00Z",
                "deadline": "2026-12-14T16:00:00Z",
            }
        })
    )
}

fn step(bed: &Bed, args: &[&str]) -> std::process::Command {
    let mut c = bed.step();
    c.env("T3CODE_THREAD_ID", THREAD)
        .env("ANTHROPIC_API_KEY", "the owner's own")
        .args(args);
    c
}

#[test]
fn a_granted_step_runs_boxed_with_its_grant() {
    let bed = Bed::new("granted");
    if bed.proxy().is_none() {
        return;
    }
    let Some(warden) = warden(&bed, Some(grant())) else {
        return;
    };
    bed.set("exit-code", "9");
    let out = run_with(&mut step(&bed, &["-p", "two words"]), b"in");
    let request: serde_json::Value = serde_json::from_str(&asked(warden, &out)).unwrap();
    assert_eq!(out.status.code(), Some(9), "{}", show(&out));
    assert_eq!(out.stdout, b"in");

    assert_eq!(
        request,
        serde_json::json!({
            "op": "credentials",
            "run": RUN,
            "step": STEP,
            "repo": "o/r",
            "role": ROLE,
            "time_limit_secs": 14400,
        })
    );
    let sudo = bed.recorded("sudo.args").unwrap();
    let mut wanted = vec!["-n".to_string(), "-u".into(), me(), "--".into()];
    wanted.push(bed.bin.canonicalize().unwrap().display().to_string());
    wanted.extend(["inner", "run", "claude", RUN, STEP, ROLE].map(String::from));
    wanted.push(bed.worktree.canonicalize().unwrap().display().to_string());
    // Where the worktree starts: its commit and branch, which the box's checkout is made at.
    wanted.extend([bed.commit.as_str(), BRANCH, "--", "-p", "two words"].map(String::from));
    assert_eq!(sudo, wanted);
    // sudo gets the grant in its environment and nothing else of the caller's.
    assert_eq!(
        bed.recorded_text("sudo.env").unwrap(),
        "LOOP_BOX_PROXY_TICKET\nPATH\nT3CODE_THREAD_ID\n"
    );
    assert!(!sudo.iter().any(|a| a.contains(TICKET)));
    assert_eq!(
        bed.provider_env("GH_TOKEN").as_deref(),
        Some(GH_PLACEHOLDER)
    );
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
    asked(warden, &out);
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
    asked(warden, &out);
    assert_eq!(out.status.code(), Some(125), "{}", show(&out));
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("ended early"),
        "{}",
        show(&out)
    );
    assert!(bed.recorded("sudo.args").is_none(), "sudo ran");
}
