//! The built binary, over its socket. Skipped where the sandbox can't make Unix sockets.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

use serde_json::{Value, json};

mod fakes;

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn private_dir(path: &Path) {
    fs::create_dir_all(path).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn setup(name: &str, socket: bool) -> Option<PathBuf> {
    let dir = std::env::temp_dir().join(format!("loop-warden-bin-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    private_dir(&dir);
    private_dir(&dir.join("policies"));
    private_dir(&dir.join("run"));
    if !socket {
        return Some(dir);
    }
    let probe = dir.join("run/probe");
    if let Err(e) = UnixListener::bind(&probe) {
        // Fork CI sets this, so the test can't pass there without running.
        assert!(
            std::env::var_os("LOOP_WARDEN_REQUIRE_SOCKET").is_none(),
            "can't make a Unix socket: {e}"
        );
        eprintln!("skipped: this sandbox can't make a Unix socket ({e})");
        return None;
    }
    fs::remove_file(probe).unwrap();
    Some(dir)
}

fn start(dir: &Path) -> Result<Running, String> {
    start_with(dir, "policies", "audit.log")
}

fn start_with(dir: &Path, policies: &str, audit: &str) -> Result<Running, String> {
    start_args(dir, policies, audit, &[])
}

fn start_args(dir: &Path, policies: &str, audit: &str, extra: &[&Path]) -> Result<Running, String> {
    let child = Command::new(env!("CARGO_BIN_EXE_loop-warden"))
        .arg("--socket")
        .arg(dir.join("run/sock"))
        .arg("--policies")
        .arg(dir.join(policies))
        .arg("--audit")
        .arg(dir.join(audit))
        .args(extra)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut running = Running(child);
    // The warden says it's listening on stderr once the socket is up, or why it stopped. Other
    // lines, such as a recovery note, may come first.
    let mut stderr = BufReader::new(running.0.stderr.take().unwrap());
    let mut said = String::new();
    loop {
        let mut line = String::new();
        if stderr.read_line(&mut line).unwrap() == 0 {
            let status = running.0.wait().unwrap();
            return Err(format!("exited {status}: {said}"));
        }
        if line.contains("listening on") {
            return Ok(running);
        }
        said.push_str(&line);
    }
}

fn ask(reader: &mut BufReader<UnixStream>, request: &Value) -> Value {
    let stream = reader.get_mut();
    stream.write_all(format!("{request}\n").as_bytes()).unwrap();
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

#[test]
fn serves_requests_over_its_socket() {
    let Some(dir) = setup("serve", true) else {
        return;
    };
    fs::write(
        dir.join("policies/base.cedar"),
        "permit (principal, action == Loop::Action::\"push\", resource);",
    )
    .unwrap();
    // A socket left by an earlier run is replaced.
    drop(UnixListener::bind(dir.join("run/sock")).unwrap());
    let _warden = start(&dir).unwrap();
    let mode = fs::metadata(dir.join("run/sock"))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o660);

    // A second warden can share neither the policy folder, nor the log, nor a socket in use.
    let err = start(&dir).err().unwrap();
    assert!(
        err.contains("another warden uses this policy folder"),
        "{err}"
    );
    private_dir(&dir.join("other"));
    let err = start_with(&dir, "other", "audit.log").err().unwrap();
    assert!(err.contains("another warden has it open"), "{err}");
    let err = start_with(&dir, "other", "other.log").err().unwrap();
    assert!(err.contains("another warden is listening"), "{err}");
    assert!(dir.join("run/sock.lock").exists());

    let mut reader = BufReader::new(UnixStream::connect(dir.join("run/sock")).unwrap());
    let push = json!({"op":"check","run":"r1","principal":"a","action":"push",
        "resource":{"type":"Branch","id":"b","repo":"o/r"}});
    assert_eq!(ask(&mut reader, &push)["decision"], "allow");
    let forbid =
        json!({"op":"forbid","policy":"forbid (principal, action, resource);","reason":"stop"});
    assert_eq!(ask(&mut reader, &forbid)["decision"], "allow");
    let denied = ask(&mut reader, &push);
    assert_eq!(denied["decision"], "deny");
    let explained = ask(&mut reader, &json!({"op":"explain","run":"r1"}));
    assert_eq!(explained["records"].as_array().unwrap().len(), 2);
    assert_eq!(explained["records"][0]["peer"]["uid"], json!(my_uid()));

    let mode = fs::metadata(dir.join("audit.log"))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
    let forbids: Vec<_> = fs::read_dir(dir.join("policies"))
        .unwrap()
        .map(|e| e.unwrap())
        .filter(|e| e.file_name().to_string_lossy().starts_with("forbid-"))
        .collect();
    assert_eq!(forbids.len(), 1);
    assert_eq!(
        forbids[0].metadata().unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[test]
fn starts_after_recording_a_forbid_saved_without_its_record() {
    let Some(dir) = setup("recover", true) else {
        return;
    };
    let name = format!("forbid-{}.cedar", "0".repeat(32));
    fs::write(
        dir.join("policies").join(name),
        "forbid (principal, action, resource);",
    )
    .unwrap();
    let _warden = start(&dir).unwrap();
    let mut reader = BufReader::new(UnixStream::connect(dir.join("run/sock")).unwrap());
    let explained = ask(&mut reader, &json!({"op":"explain","from":0}));
    assert_eq!(explained["records"][0]["op"], "recover");
}

#[test]
fn refuses_a_socket_lock_that_isnt_a_file() {
    let Some(dir) = setup("fifo", false) else {
        return;
    };
    // A pipe with no reader would hold a blocking open forever.
    let fifo = std::ffi::CString::new(
        dir.join("run/sock.lock")
            .into_os_string()
            .into_encoded_bytes(),
    )
    .unwrap();
    // SAFETY: the path is a valid C string for the call.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let err = start(&dir).err().unwrap();
    assert!(err.contains("sock.lock"), "{err}");
}

#[test]
fn refuses_a_socket_lock_others_can_open() {
    let Some(dir) = setup("open-lock", false) else {
        return;
    };
    fs::write(dir.join("run/sock.lock"), "").unwrap();
    fs::set_permissions(dir.join("run/sock.lock"), fs::Permissions::from_mode(0o666)).unwrap();
    let err = start(&dir).err().unwrap();
    assert!(
        err.contains("sock.lock") && err.contains("lets others in"),
        "{err}"
    );
}

#[test]
fn refuses_to_start_with_files_others_can_reach() {
    let Some(dir) = setup("private", false) else {
        return;
    };
    fs::set_permissions(dir.join("policies"), fs::Permissions::from_mode(0o750)).unwrap();
    let err = start(&dir).err().unwrap();
    assert!(err.contains("lets others in"), "{err}");
    fs::set_permissions(dir.join("policies"), fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(dir.join("audit.log"), "").unwrap();
    fs::set_permissions(dir.join("audit.log"), fs::Permissions::from_mode(0o640)).unwrap();
    let err = start(&dir).err().unwrap();
    assert!(err.contains("lets others in"), "{err}");
}

/// A config in `dir/conf`, naming a key and a token in `dir/secrets`, each written private.
fn write_config(dir: &Path) -> PathBuf {
    private_dir(&dir.join("conf"));
    private_dir(&dir.join("secrets"));
    let config = dir.join("conf/config.json");
    let body = json!({
        "callers": [my_uid()],
        // Out of reach on purpose: no test calls the real GitHub.
        "github": {"api": "http://127.0.0.1:9/api/v3", "client_id": "Iv1.test",
                   "installations": {"o": 7}, "private_key": dir.join("secrets/app.pem")},
        "studio": {"url": "http://127.0.0.1:9", "token": dir.join("secrets/token")},
        "gate": {
            "confirmed_sessions": ["session-phone"],
            "reviewers": 2,
            "repos": {"o/r": {"required_checks": ["Lint"]}},
        },
    });
    for (path, text) in [
        (config.clone(), body.to_string()),
        (dir.join("secrets/app.pem"), "not a key".to_owned()),
        (
            dir.join("secrets/token"),
            "token-value-0123456789\n".to_owned(),
        ),
    ] {
        fs::write(&path, text).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    config
}

/// An RSA key from openssl, as GitHub gives an App's; none where openssl isn't installed.
fn rsa_key(dir: &Path) -> Option<()> {
    let made = Command::new("openssl")
        .args(["genrsa", "-traditional", "-out"])
        .arg(dir.join("secrets/app.pem"))
        .arg("2048")
        .stderr(Stdio::null())
        .status()
        .ok()?;
    assert!(made.success());
    fs::set_permissions(
        dir.join("secrets/app.pem"),
        fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    Some(())
}

#[test]
fn refuses_a_config_or_secret_others_can_reach() {
    let Some(dir) = setup("config", false) else {
        return;
    };
    let config = write_config(&dir);
    let start = || {
        start_args(
            &dir,
            "policies",
            "audit.log",
            &[Path::new("--config"), &config],
        )
        .err()
        .unwrap()
    };
    let opened = |path: &Path, mode: u32, then: u32| {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
        let err = start();
        fs::set_permissions(path, fs::Permissions::from_mode(then)).unwrap();
        err
    };
    for (path, mode, then) in [
        (config.clone(), 0o640, 0o600),
        (config.clone(), 0o604, 0o600),
        (dir.join("conf"), 0o770, 0o700),
        (dir.join("secrets/app.pem"), 0o640, 0o600),
        (dir.join("secrets"), 0o720, 0o700),
    ] {
        let err = opened(&path, mode, then);
        assert!(err.contains("lets others in"), "{}: {err}", path.display());
    }
    // A key that isn't one is refused without saying what the file holds.
    let err = start();
    assert!(
        err.contains("private key") && !err.contains("not a key"),
        "{err}"
    );
    if rsa_key(&dir).is_none() {
        eprintln!("skipped the token's checks: no openssl here");
        return;
    }
    let err = opened(&dir.join("secrets/token"), 0o644, 0o600);
    assert!(err.contains("lets others in"), "{err}");
    fs::write(dir.join("secrets/token"), " \n").unwrap();
    let err = start();
    assert!(err.contains("not one token"), "{err}");
}

#[test]
fn starts_with_a_config_it_never_changes() {
    let Some(dir) = setup("configured", true) else {
        return;
    };
    let config = write_config(&dir);
    if rsa_key(&dir).is_none() {
        eprintln!("skipped: no openssl here");
        return;
    }
    let before = fs::read(&config).unwrap();
    let modified = fs::metadata(&config).unwrap().modified().unwrap();
    let warden = start_args(
        &dir,
        "policies",
        "audit.log",
        &[Path::new("--config"), &config],
    )
    .unwrap();
    let mut reader = BufReader::new(UnixStream::connect(dir.join("run/sock")).unwrap());
    // V3 Studio and GitHub are out of reach here, so both refuse, and are recorded.
    let head = "1".repeat(40);
    let gate = json!({"op":"gate","run":"run-1","pr":"o/r#7","head":head});
    let refused = ask(&mut reader, &gate);
    assert_eq!(refused["decision"], "deny");
    assert!(refused["seq"].is_u64());
    let permit = json!({"op":"permit","run":"run-1","question":"widen"});
    assert_eq!(ask(&mut reader, &permit)["decision"], "deny");
    drop(warden);
    assert_eq!(fs::read(&config).unwrap(), before);
    assert_eq!(fs::metadata(&config).unwrap().modified().unwrap(), modified);
}

/// The owner holds and releases a PR with the binary's own commands, as the warden's user, and
/// the hold lasts across a restart.
#[test]
fn holds_and_releases_from_the_command_line_across_a_restart() {
    let Some(dir) = setup("holds", true) else {
        return;
    };
    let config = write_config(&dir);
    if rsa_key(&dir).is_none() {
        eprintln!("skipped: no openssl here");
        return;
    }
    let start = || {
        start_args(
            &dir,
            "policies",
            "audit.log",
            &[Path::new("--config"), &config],
        )
        .unwrap()
    };
    let cli = |args: &[&str]| -> (bool, Value) {
        // The socket goes before any `--` in `args`, after which it would be an argument.
        let out = Command::new(env!("CARGO_BIN_EXE_loop-warden"))
            .arg(args[0])
            .arg("--socket")
            .arg(dir.join("run/sock"))
            .args(&args[1..])
            .output()
            .unwrap();
        (
            out.status.success(),
            serde_json::from_slice(&out.stdout).unwrap(),
        )
    };
    let warden = start();
    let (allowed, held) = cli(&["hold", "o/r#7", "not yet"]);
    assert!(allowed, "{held}");
    let hold = held["seq"].as_u64().unwrap();
    drop(warden);

    let warden = start();
    let (allowed, listed) = cli(&["holds", "o/r#7"]);
    assert!(allowed, "{listed}");
    assert_eq!(listed["holds"][0]["hold"], hold, "{listed}");
    assert!(
        listed["holds"][0]["why"]
            .as_str()
            .unwrap()
            .contains("not yet"),
        "{listed}"
    );
    let (allowed, released) = cli(&["release", "o/r#7", &hold.to_string()]);
    assert!(allowed, "{released}");
    let (_, listed) = cli(&["holds"]);
    assert_eq!(listed["holds"], json!([]), "{listed}");
    let (allowed, again) = cli(&["release", "o/r#7", &hold.to_string()]);
    assert!(!allowed, "{again}");
    // After `--`, a reason may look like an option.
    let (allowed, held) = cli(&["hold", "o/r#7", "--", "--socket"]);
    assert!(allowed, "{held}");
    assert!(
        held["reasons"][0].as_str().unwrap().ends_with(": --socket"),
        "{held}"
    );
    drop(warden);
}

fn my_uid() -> u32 {
    // SAFETY: geteuid has no preconditions.
    unsafe { libc::geteuid() }
}

/// The built binary hands out credentials over its socket, against the fake GitHub and V3
/// Studio, and neither its stderr nor its audit log holds the ticket. The launcher gets no
/// token: GitHub isn't asked for one until the proxy claims the ticket.
#[test]
fn hands_out_credentials_and_logs_no_secret() {
    let Some(dir) = setup("credentials", true) else {
        return;
    };
    fs::write(
        dir.join("policies/base.cedar"),
        r#"permit (principal, action == Loop::Action::"credentials", resource == Loop::Repo::"o/r");"#,
    )
    .unwrap();
    let key = fakes::make_key(&dir);
    let github = fakes::FakeGitHub::start(key.public_der.clone(), "Iv1.bin");
    let studio_token = "studio-read-token-0123456789";
    // Served as a GitHub Enterprise Server on 127.0.0.1, so the repo must be on that host.
    let mut answer = fakes::studio_answer();
    answer["project"]["repository"]["host"] = json!("127.0.0.1");
    let studio = fakes::FakeStudioHttp::start(studio_token, answer);
    let private = |name: &str, text: &str| {
        let path = dir.join(name);
        fs::write(&path, text).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        path
    };
    let token_path = private("studio-token", &format!("{studio_token}\n"));
    let config = json!({
        "callers": [my_uid()],
        "github": {"api": format!("{}/api/v3", github.url), "client_id": "Iv1.bin", "installations": {"o": 7},
                   "private_key": key.pem},
        "studio": {"url": studio.url, "token": token_path},
        "daily_floors": {"p": 1000},
    });
    let config = private("config.json", &config.to_string());

    let child = Command::new(env!("CARGO_BIN_EXE_loop-warden"))
        .arg("--socket")
        .arg(dir.join("run/sock"))
        .arg("--policies")
        .arg(dir.join("policies"))
        .arg("--audit")
        .arg(dir.join("audit.log"))
        .arg("--config")
        .arg(&config)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut running = Running(child);
    // Read until it says it's listening, as `start_with` does, then keep the rest of what it
    // says, all of which is grepped for secrets once it has stopped.
    let mut stderr = BufReader::new(running.0.stderr.take().unwrap());
    let mut said = String::new();
    while !said.contains("listening on") {
        let read = stderr.read_line(&mut said).unwrap();
        assert!(read > 0, "the warden stopped: {said}");
    }
    let rest = std::thread::spawn(move || {
        let mut rest = String::new();
        stderr.read_to_string(&mut rest).unwrap();
        rest
    });

    let mut reader = BufReader::new(UnixStream::connect(dir.join("run/sock")).unwrap());
    let asked = json!({"op":"credentials","run":"run-1","step":"build","repo":"o/r",
        "role":"builder","time_limit_secs":600});
    let granted = ask(&mut reader, &asked);
    assert_eq!(granted["decision"], "allow", "{granted}");
    let ticket = granted["credentials"]["proxy_ticket"]
        .as_str()
        .unwrap()
        .to_owned();
    let spent = ask(
        &mut reader,
        &json!({"op":"spend","run":"run-1","step":"build","usd_micros":10}),
    );
    assert_eq!(spent["decision"], "allow", "{spent}");
    assert!(granted["credentials"].get("token").is_none(), "{granted}");
    drop(reader);
    drop(running);

    let state = github.state();
    assert!(state.seen.is_empty());
    let mut secrets = state.minted.clone();
    secrets.extend(state.jwts.iter().cloned());
    secrets.push(ticket);
    secrets.push(studio_token.to_owned());
    let pem = fs::read_to_string(&key.pem).unwrap();
    secrets.extend(
        pem.lines()
            .filter(|l| !l.starts_with("-----") && l.len() > 16)
            .map(str::to_owned),
    );
    let (stderr, audit) = (
        said + &rest.join().unwrap(),
        fs::read_to_string(dir.join("audit.log")).unwrap(),
    );
    assert!(audit.contains("\"op\":\"credentials\""), "{audit}");
    for secret in &secrets {
        assert!(!stderr.contains(secret.as_str()), "stderr holds a secret");
        assert!(
            !audit.contains(secret.as_str()),
            "the audit log holds a secret"
        );
    }
    // V3 Studio was asked with its read-only token, for the step by name.
    let asked = studio.asked.lock().unwrap();
    assert_eq!(asked[0].0, "/api/workflows/runs/run-1/steps/build");
    assert_eq!(asked[0].1, format!("Bearer {studio_token}"));
}

#[test]
fn adds_a_phone_by_the_code_it_shows_and_removes_it() {
    let dir = setup("phones", false).unwrap();
    let shared: Value = serde_json::from_str(include_str!("signed-yes.json")).unwrap();
    let (key, code) = (&shared["phone"]["key"], &shared["phone"]["code"]);
    let code = code.as_str().unwrap();
    let keys = json!({"keys": [
        {"publicKey": shared["other_phone"]["key"], "name": "Another phone"},
        {"publicKey": key, "name": "Pixel 9"},
    ]});
    let token = "studio-read-token-0123456789";
    let studio = fakes::serve_http(move |asked| {
        let mine = asked.authorization == format!("Bearer {token}")
            && (asked.method.as_str(), asked.path.as_str()) == ("GET", "/api/workflows/phone-keys");
        if mine {
            (200, keys.clone())
        } else {
            (404, json!({}))
        }
    });
    let private = |name: &str, text: &str| {
        let path = dir.join(name);
        fs::write(&path, text).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        path
    };
    let config = json!({
        "callers": [1],
        "github": {"client_id": "Iv1.bin", "installations": {"o": 7}, "private_key": "/k.pem"},
        "studio": {"url": studio, "token": private("studio-token", token)},
    });
    private("config.json", &config.to_string());
    let phone = |words: &[&str]| {
        let done = Command::new(env!("CARGO_BIN_EXE_loop-warden"))
            .arg("phone")
            .args(words)
            // A path without a folder, as typed in the config's own.
            .args(["--config", "config.json"])
            .current_dir(&dir)
            .output()
            .unwrap();
        (
            done.status.code().unwrap(),
            String::from_utf8(done.stdout).unwrap(),
            String::from_utf8(done.stderr).unwrap(),
        )
    };
    assert_eq!(phone(&["list"]).1, "No phone is added.\n");
    let (status, said, why) = phone(&["add", "0000-0000-0000-0000-0000"]);
    assert_eq!((status, said.as_str()), (1, ""));
    assert!(why.contains("nothing was added"), "{why}");
    let line = format!("{code}  Pixel 9\n");
    let typed: Vec<String> = code.to_lowercase().split('-').map(str::to_owned).collect();
    let mut words = vec!["add"];
    words.extend(typed.iter().map(String::as_str));
    assert_eq!(phone(&words).1, format!("Added: {line}"));
    assert_eq!(phone(&["list"]).1, line);
    let kept = fs::metadata(dir.join("phones.json")).unwrap();
    assert_eq!(kept.permissions().mode() & 0o777, 0o600);
    assert_eq!(phone(&["remove", code]).1, format!("Removed: {line}"));
    assert_eq!(phone(&["remove", code]).0, 1);
    assert_eq!(phone(&["list"]).1, "No phone is added.\n");
    for wrong in [&["add"][..], &["list", "all"], &[], &["forget", code]] {
        assert_eq!(phone(wrong).0, 2, "{wrong:?}");
    }
    let _ = fs::remove_dir_all(dir);
}
