//! Requests end to end: parsed, decided, recorded, explained.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use loop_warden::audit::{AuditLog, Verdict};
use loop_warden::policy::Policies;
use loop_warden::server::{Limits, connection};
use loop_warden::warden::{Reply, Warden};
use serde_json::Value;

const PUSH: &[u8] = br#"{"op":"check","run":"r1","pr":"o/r#1","principal":"a","action":"push","resource":{"type":"Branch","id":"b","repo":"o/r"}}"#;

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("loop-warden-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("policies")).unwrap();
    dir
}

fn warden(dir: &Path, policy: &str) -> Warden {
    std::fs::write(dir.join("policies/base.cedar"), policy).unwrap();
    let policies = Policies::load(&dir.join("policies")).unwrap();
    Warden::new(policies, AuditLog::open(&dir.join("audit.log")).unwrap())
}

fn audit_lines(dir: &Path) -> Vec<Value> {
    std::fs::read_to_string(dir.join("audit.log"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

#[test]
fn checks_forbids_and_explains() {
    let dir = temp_dir("flow");
    let mut w = warden(
        &dir,
        "permit (principal, action == Loop::Action::\"push\", resource);",
    );
    let first_version = w.policies().version().to_owned();

    let allowed = w.handle(PUSH, None, 10);
    assert_eq!(allowed.decision, Verdict::Allow);
    assert_eq!(allowed.reasons, ["permit base.cedar#0"]);

    let forbid = br#"{"op":"forbid","policy":"forbid (principal, action, resource) when { context.run_id == \"r1\" };","reason":"stop r1","run":"r1"}"#;
    let added = w.handle(forbid, None, 11);
    assert_eq!(added.decision, Verdict::Allow, "{:?}", added.reasons);
    assert_ne!(added.policy_version, first_version);

    let denied = w.handle(PUSH, None, 12);
    assert_eq!(denied.decision, Verdict::Deny);
    assert!(
        denied.reasons[0].starts_with("forbid forbid-"),
        "{:?}",
        denied.reasons
    );

    let explained = w.handle(br#"{"op":"explain","run":"r1"}"#, None, 13);
    let records = explained.records.unwrap();
    assert_eq!(records.iter().map(|r| r.seq).collect::<Vec<_>>(), [1, 2, 3]);
    assert_eq!(records[2].decision, Verdict::Deny);
    assert_eq!(explained.truncated, Some(false));
    let by_pr = w.handle(br#"{"op":"explain","pr":"o/r#1"}"#, None, 14);
    assert_eq!(by_pr.records.unwrap().len(), 2);
    let by_time = w.handle(br#"{"op":"explain","from":11,"to":12}"#, None, 15);
    assert_eq!(
        by_time
            .records
            .unwrap()
            .iter()
            .map(|r| r.seq)
            .collect::<Vec<_>>(),
        [2, 3]
    );

    // The forbid outlives a restart.
    drop(w);
    let mut w = Warden::new(
        Policies::load(&dir.join("policies")).unwrap(),
        AuditLog::open(&dir.join("audit.log")).unwrap(),
    );
    assert_eq!(w.policies().version(), added.policy_version);
    assert_eq!(w.handle(PUSH, None, 16).decision, Verdict::Deny);

    let lines = audit_lines(&dir);
    assert_eq!(lines.len(), 7);
    assert_eq!(
        lines[0]["subject"],
        "Loop::Agent::\"a\" Loop::Action::\"push\" Loop::Branch::\"b\" in Loop::Repo::\"o/r\""
    );
    assert_eq!(lines[1]["op"], "forbid");
    assert_eq!(lines[1]["inputs"].as_object().unwrap().len(), 3);
}

#[test]
fn permit_requests_are_refused_and_change_nothing() {
    let dir = temp_dir("permit");
    let mut w = warden(&dir, "");
    let version = w.policies().version().to_owned();
    let reply = w.handle(
        br#"{"op":"permit","policy":"permit (principal, action, resource);","reason":"go"}"#,
        None,
        1,
    );
    assert_eq!(reply.decision, Verdict::Deny);
    assert_eq!(w.policies().version(), version);
    assert_eq!(w.handle(PUSH, None, 2).reasons, ["no permit allows it"]);
    assert_eq!(std::fs::read_dir(dir.join("policies")).unwrap().count(), 1);
}

#[test]
fn malformed_requests_are_refused_and_recorded() {
    let dir = temp_dir("malformed");
    let mut w = warden(&dir, "permit (principal, action, resource);");
    for line in [&b"{"[..], b"\xff", b"", b"{\"op\":\"check\"}", &[b'['; 100]] {
        let reply = w.handle(line, None, 1);
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(reply.seq.is_some());
    }
    let lines = audit_lines(&dir);
    assert_eq!(lines.len(), 5);
    assert!(
        lines
            .iter()
            .all(|l| l["op"] == "invalid" && l["decision"] == "deny")
    );
}

fn round_trip(
    stream: &mut UnixStream,
    reader: &mut BufReader<UnixStream>,
    line: &[u8],
) -> Option<Reply> {
    stream.write_all(line).ok()?;
    stream.write_all(b"\n").ok()?;
    let mut reply = String::new();
    reader.read_line(&mut reply).ok()?;
    let value: Value = serde_json::from_str(&reply).ok()?;
    Some(Reply {
        decision: serde_json::from_value(value["decision"].clone()).ok()?,
        reasons: serde_json::from_value(value["reasons"].clone()).ok()?,
        policy_version: value["policy_version"].as_str()?.to_owned(),
        seq: value["seq"].as_u64(),
        records: None,
        truncated: None,
    })
}

#[test]
fn a_connection_is_rate_limited_and_closed() {
    let dir = temp_dir("rate");
    let w = Mutex::new(warden(&dir, "permit (principal, action, resource);"));
    let (mut client, server) = UnixStream::pair().unwrap();
    let limits = Limits {
        burst: 3,
        per_second: 1,
        idle: Duration::from_secs(5),
        ..Limits::default()
    };
    std::thread::scope(|s| {
        let handle = s.spawn(|| connection(server, &w, limits));
        let mut reader = BufReader::new(client.try_clone().unwrap());
        for _ in 0..3 {
            let reply = round_trip(&mut client, &mut reader, PUSH).unwrap();
            assert_eq!(reply.decision, Verdict::Allow);
        }
        let over = round_trip(&mut client, &mut reader, PUSH).unwrap();
        assert_eq!(over.decision, Verdict::Deny);
        assert_eq!(over.reasons, ["over the connection's request rate"]);
        let mut rest = String::new();
        assert_eq!(reader.read_line(&mut rest).unwrap(), 0);
        handle.join().unwrap().unwrap();
    });
}

#[test]
fn an_over_long_line_is_refused_and_closed() {
    let dir = temp_dir("long");
    let w = Mutex::new(warden(&dir, ""));
    let (mut client, server) = UnixStream::pair().unwrap();
    std::thread::scope(|s| {
        let handle = s.spawn(|| connection(server, &w, Limits::default()));
        let mut reader = BufReader::new(client.try_clone().unwrap());
        let long = vec![b' '; loop_warden::request::MAX_LINE + 10];
        let writer = s.spawn(move || {
            let _ = client.write_all(&long);
            client
        });
        let mut reply = String::new();
        reader.read_line(&mut reply).unwrap();
        assert!(reply.contains("longer than"), "{reply}");
        let mut rest = String::new();
        assert_eq!(reader.read_line(&mut rest).unwrap(), 0);
        handle.join().unwrap().unwrap();
        drop(writer.join().unwrap());
    });
}
