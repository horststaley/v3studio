//! Requests end to end: parsed, decided, recorded, explained.

use std::io::{BufRead, BufReader, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

use loop_warden::audit::{AuditLog, Verdict};
use loop_warden::policy::{Policies, lock_folder};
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
    let w = warden(
        &dir,
        "permit (principal, action == Loop::Action::\"push\", resource);",
    );
    let first_version = w.policy_version();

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
    // The two pushes; the explain for run r1 has no PR.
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
    let w = Warden::new(
        Policies::load(&dir.join("policies")).unwrap(),
        AuditLog::open(&dir.join("audit.log")).unwrap(),
    );
    assert_eq!(w.policy_version(), added.policy_version);
    assert_eq!(w.handle(PUSH, None, 16).decision, Verdict::Deny);

    let lines = audit_lines(&dir);
    assert_eq!(lines.len(), 7);
    // An explain is found under the run it asked about.
    assert_eq!(lines[3]["op"], "explain");
    assert_eq!(lines[3]["run"], "r1");
    assert_eq!(
        lines[0]["subject"],
        "Loop::Agent::\"a\" Loop::Action::\"push\" Loop::Branch::\"b\" in Loop::Repo::\"o/r\""
    );
    assert_eq!(lines[1]["op"], "forbid");
    assert_eq!(lines[1]["inputs"].as_object().unwrap().len(), 3);
}

#[test]
fn without_a_config_permit_and_gate_are_refused_and_change_nothing() {
    let dir = temp_dir("permit");
    let w = warden(&dir, "");
    let version = w.policy_version();
    for request in [
        br#"{"op":"permit","policy":"permit (principal, action, resource);","reason":"go"}"#
            as &[u8],
        br#"{"op":"permit","run":"r1","question":"widen"}"#,
        br#"{"op":"gate","run":"r1","pr":"o/r#1","head":"0123456789abcdef0123456789abcdef01234567"}"#,
    ] {
        let reply = w.handle(request, None, 1);
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(reply.seq.is_some());
    }
    assert_eq!(w.policy_version(), version);
    assert_eq!(w.handle(PUSH, None, 2).reasons, ["no permit allows it"]);
    assert_eq!(std::fs::read_dir(dir.join("policies")).unwrap().count(), 1);
}

#[test]
fn malformed_requests_are_refused_and_recorded() {
    let dir = temp_dir("malformed");
    let w = warden(&dir, "permit (principal, action, resource);");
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
        credentials: None,
        spend: None,
        sites: None,
        holds: None,
        session: None,
        settings: None,
        confirmed: None,
        unlisted_device: false,
        login: None,
    })
}

#[test]
fn a_connection_is_rate_limited_and_closed() {
    let dir = temp_dir("rate");
    let w = warden(&dir, "permit (principal, action, resource);");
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
    // The refused request is still found by its run.
    let explained = w.handle(br#"{"op":"explain","run":"r1"}"#, None, 1);
    let records = explained.records.unwrap();
    assert_eq!(records.len(), 4);
    assert_eq!(records[3].op, "check");
    assert_eq!(records[3].decision, Verdict::Deny);
    assert_eq!(records[3].reasons, ["over the connection's request rate"]);
}

#[test]
fn an_over_long_line_is_refused_and_closed() {
    let dir = temp_dir("long");
    let w = warden(&dir, "");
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

#[test]
fn a_line_trickled_a_byte_at_a_time_is_cut_off() {
    let dir = temp_dir("trickle");
    let w = warden(&dir, "");
    let (mut client, server) = UnixStream::pair().unwrap();
    let limits = Limits {
        idle: Duration::from_millis(300),
        ..Limits::default()
    };
    std::thread::scope(|s| {
        let handle = s.spawn(|| connection(server, &w, limits));
        let started = std::time::Instant::now();
        // Each byte comes well within the deadline, but the line never ends.
        while client.write_all(b" ").is_ok() && started.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(50));
        }
        handle.join().unwrap().unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
    });
}

#[test]
fn a_second_warden_cant_open_the_same_log() {
    let dir = temp_dir("second");
    let _first = warden(&dir, "");
    let err = AuditLog::open(&dir.join("audit.log")).unwrap_err();
    assert!(err.contains("another warden has it open"), "{err}");
}

#[test]
fn a_slow_reader_is_cut_off() {
    let dir = temp_dir("slow-reader");
    let w = warden(&dir, "permit (principal, action, resource);");
    // A reply of 100 records, each with a long subject: far more than the socket buffers hold.
    let long = format!(
        r#"{{"op":"check","run":"r1","principal":"{}","action":"push","resource":{{"type":"Branch","id":"b","repo":"o/r"}}}}"#,
        "a".repeat(4000)
    );
    for i in 0..100 {
        w.handle(long.as_bytes(), None, i);
    }
    let (mut client, server) = UnixStream::pair().unwrap();
    let small: libc::c_int = 4096;
    for (fd, opt) in [
        (server.as_raw_fd(), libc::SO_SNDBUF),
        (client.as_raw_fd(), libc::SO_RCVBUF),
    ] {
        // SAFETY: `small` outlives the call, and the length is its size.
        let rc = unsafe {
            libc::setsockopt(
                fd,
                libc::SOL_SOCKET,
                opt,
                (&raw const small).cast(),
                size_of::<libc::c_int>() as libc::socklen_t,
            )
        };
        assert_eq!(rc, 0);
    }
    let limits = Limits {
        write: Duration::from_millis(300),
        ..Limits::default()
    };
    std::thread::scope(|s| {
        let handle = s.spawn(|| connection(server, &w, limits));
        client
            .write_all(b"{\"op\":\"explain\",\"run\":\"r1\"}\n")
            .unwrap();
        // Sending nothing more, so the connection ends as soon as the reply is out.
        client.shutdown(std::net::Shutdown::Write).unwrap();
        let started = std::time::Instant::now();
        let mut chunk = [0u8; 4096];
        // Each write is taken well within the deadline, but the whole reply never is.
        while !handle.is_finished() && started.elapsed() < Duration::from_secs(10) {
            let _ = std::io::Read::read(&mut client, &mut chunk);
            std::thread::sleep(Duration::from_millis(100));
        }
        handle.join().unwrap().unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{:?}",
            started.elapsed()
        );
    });
}

#[test]
fn a_forbid_is_in_force_only_once_committed() {
    let dir = temp_dir("pending");
    let mut policies = Policies::load(&dir.join("policies")).unwrap();
    let version = policies.version().to_owned();
    let pending = policies
        .prepare_forbid("forbid (principal, action, resource);")
        .unwrap();
    assert_eq!(policies.version(), version);
    policies.save(&pending).unwrap();
    assert_eq!(std::fs::read_dir(dir.join("policies")).unwrap().count(), 1);
    policies.unsave(&pending).unwrap();
    assert_eq!(std::fs::read_dir(dir.join("policies")).unwrap().count(), 0);
    assert_eq!(policies.version(), version);
    policies.save(&pending).unwrap();
    let next = pending.version.clone();
    policies.commit(pending);
    assert_eq!(policies.version(), next);
}

#[test]
fn the_connection_limit_reply_has_the_policy_version() {
    let dir = temp_dir("limit");
    let w = warden(&dir, "");
    let reply = w.too_many_connections();
    assert_eq!(reply.decision, Verdict::Deny);
    assert_eq!(reply.policy_version, w.policy_version());
    assert_eq!(reply.seq, None);
}

#[test]
fn a_forbid_saved_without_its_record_is_recorded_at_start() {
    let dir = temp_dir("recover");
    let w = warden(&dir, "");
    let added = w.handle(
        br#"{"op":"forbid","policy":"forbid (principal, action == Loop::Action::\"merge\", resource);","reason":"x"}"#,
        None,
        1,
    );
    assert_eq!(added.decision, Verdict::Allow);
    assert_eq!(w.recover_forbids(2).unwrap(), 0);
    drop(w);
    // As if the warden died after saving this one and before recording it.
    let policies = Policies::load(&dir.join("policies")).unwrap();
    let lost = policies
        .prepare_forbid("forbid (principal, action == Loop::Action::\"push\", resource);")
        .unwrap();
    policies.save(&lost).unwrap();
    drop(policies);

    let w = Warden::new(
        Policies::load(&dir.join("policies")).unwrap(),
        AuditLog::open(&dir.join("audit.log")).unwrap(),
    );
    assert_eq!(w.recover_forbids(3).unwrap(), 1);
    assert_eq!(w.recover_forbids(4).unwrap(), 0);
    assert_eq!(w.handle(PUSH, None, 5).decision, Verdict::Deny);
    let lines = audit_lines(&dir);
    let recovered: Vec<_> = lines.iter().filter(|l| l["op"] == "recover").collect();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0]["subject"], lost.id.as_str());
    assert_eq!(recovered[0]["decision"], "allow");
}

#[test]
fn a_temp_file_left_by_a_crash_doesnt_block_the_forbid() {
    let dir = temp_dir("leftover");
    let mut policies = Policies::load(&dir.join("policies")).unwrap();
    let source = "forbid (principal, action, resource);";
    let pending = policies.prepare_forbid(source).unwrap();
    let name = pending.id.trim_end_matches("#0").to_owned();
    std::fs::write(dir.join("policies").join(format!(".{name}.tmp")), "half").unwrap();
    policies.add_forbid(source).unwrap();
    let names: Vec<_> = std::fs::read_dir(dir.join("policies"))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(names, [name]);
}

#[test]
fn recovery_claims_only_files_that_hold_one_forbid() {
    let dir = temp_dir("claims");
    let fake = format!("forbid-{}.cedar", "0".repeat(32));
    std::fs::write(
        dir.join("policies").join(fake),
        "permit (principal, action, resource);",
    )
    .unwrap();
    let w = warden(&dir, "");
    assert_eq!(w.recover_forbids(1).unwrap(), 0);
}

#[test]
fn a_forbid_never_replaces_an_edited_file_of_its_name() {
    let dir = temp_dir("edited");
    let narrow = "forbid (principal, action == Loop::Action::\"push\", resource);";
    let mut policies = Policies::load(&dir.join("policies")).unwrap();
    let id = policies.add_forbid(narrow).unwrap();
    let name = id.trim_end_matches("#0").to_owned();
    // The owner edits the saved forbid by hand, then the warden restarts.
    let edited = "forbid (principal, action, resource);";
    std::fs::write(dir.join("policies").join(&name), edited).unwrap();
    let mut policies = Policies::load(&dir.join("policies")).unwrap();
    let err = policies.add_forbid(narrow).unwrap_err();
    assert!(err.contains("exists with other contents"), "{err}");
    assert_eq!(
        std::fs::read_to_string(dir.join("policies").join(&name)).unwrap(),
        edited
    );
}

#[test]
fn files_the_warden_doesnt_load_may_have_any_name() {
    use std::os::unix::ffi::OsStrExt;
    let dir = temp_dir("names");
    let odd = std::ffi::OsStr::from_bytes(b"backup-\xff");
    std::fs::write(dir.join("policies").join(odd), "anything").unwrap();
    assert!(Policies::load(&dir.join("policies")).is_ok());
}

#[test]
fn an_explain_answer_stays_within_its_byte_limit() {
    let dir = temp_dir("bytes");
    let w = warden(&dir, "permit (principal, action, resource);");
    let check = format!(
        r#"{{"op":"check","run":"r1","principal":"{}","action":"push","resource":{{"type":"Branch","id":"b","repo":"o/r"}}}}"#,
        "a".repeat(60_000)
    );
    for i in 0..30 {
        let reply = w.handle(check.as_bytes(), None, i);
        assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    }
    let reply = w.handle(br#"{"op":"explain","run":"r1"}"#, None, 99);
    let records = reply.records.unwrap();
    assert!(
        !records.is_empty() && records.len() < 30,
        "{}",
        records.len()
    );
    assert_eq!(reply.truncated, Some(true));
    let size = serde_json::to_vec(&records).unwrap().len();
    assert!(size <= loop_warden::audit::MAX_EXPLAIN_BYTES, "{size}");
    assert_eq!(records.last().unwrap().seq, 30);
}

#[test]
fn only_one_warden_holds_a_policy_folder() {
    let dir = temp_dir("lock");
    let held = lock_folder(&dir.join("policies")).unwrap();
    let err = lock_folder(&dir.join("policies")).unwrap_err();
    assert!(
        err.contains("another warden uses this policy folder"),
        "{err}"
    );
    drop(held);
    assert!(lock_folder(&dir.join("policies")).is_ok());
}

#[test]
fn a_forbid_reply_clips_its_reason() {
    let dir = temp_dir("reason");
    let w = warden(&dir, "permit (principal, action, resource);");
    let forbid = format!(
        r#"{{"op":"forbid","policy":"forbid (principal, action, resource);","reason":"{}"}}"#,
        "z".repeat(5_000)
    );
    let reply = w.handle(forbid.as_bytes(), None, 1);
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert!(reply.reasons.iter().all(|r| r.chars().count() <= 501));
    let record = &audit_lines(&dir)[0];
    assert!(record["reasons"][0].as_str().unwrap().chars().count() <= 501);
}

#[test]
fn every_reply_and_record_carries_the_policy_version() {
    let dir = temp_dir("version");
    let w = warden(&dir, "permit (principal, action, resource);");
    let version = w.policy_version();
    let requests: [&[u8]; 5] = [
        PUSH,
        br#"{"op":"explain","run":"r1"}"#,
        br#"{"op":"permit","run":"r","question":"q"}"#,
        b"not json",
        br#"{"op":"forbid","policy":"permit (principal, action, resource);","reason":"r"}"#,
    ];
    for (i, request) in requests.iter().enumerate() {
        let reply = w.handle(request, None, i as u64);
        assert_eq!(
            reply.policy_version,
            version,
            "{}",
            String::from_utf8_lossy(request)
        );
    }
    for record in audit_lines(&dir) {
        assert_eq!(record["policy_version"], version, "{record}");
    }
}

#[test]
fn settings_without_a_config_shows_only_the_policy_files() {
    let dir = temp_dir("settings");
    let w = warden(&dir, "");
    let reply = w.handle(br#"{"op":"settings"}"#, None, 1);
    assert_eq!(reply.decision, Verdict::Allow);
    assert!(reply.seq.is_some());
    let shown = serde_json::to_value(&reply).unwrap()["settings"].clone();
    assert_eq!(
        shown,
        serde_json::json!({
            "daily_floors": null,
            "spent": null,
            "builders_change_ci": null,
            "gate": null,
            "policies": ["base.cedar"],
            "project_tickets": true,
            "project_image": true,
        })
    );
    // It takes nothing else.
    let refused = w.handle(br#"{"op":"settings","repo":"o/r"}"#, None, 2);
    assert_eq!(refused.decision, Verdict::Deny);
    assert!(refused.settings.is_none());
}
