//! The program itself: its commands, and its socket with a stand-in for the warden. A sandbox may forbid
//! Unix sockets; then the socket's tests pass unrun, unless LOOP_VAULT_REQUIRE_SOCKET is set.

use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const PASSWORD: &str = "tulip-Bucket-90210";

struct Folder(PathBuf);

impl Folder {
    /// A folder with a server's key, and nothing else.
    fn new(name: &str) -> Self {
        let path = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        let folder = Folder(path);
        folder.new_key();
        folder
    }

    fn new_key(&self) {
        let key = self.run(&["key"], "");
        assert!(key.status.success());
        fs::write(self.0.join("server-key"), key.stdout).unwrap();
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_loop-vault"));
        command
            .args(args)
            .current_dir(&self.0)
            .env("CREDENTIALS_DIRECTORY", &self.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    fn run(&self, args: &[&str], input: &str) -> Output {
        let mut child = self.command(args).spawn().unwrap();
        // A command that refuses may stop before it reads.
        let _ = child.stdin.take().unwrap().write_all(input.as_bytes());
        child.wait_with_output().unwrap()
    }

    fn file(&self) -> Option<Vec<u8>> {
        fs::read(self.0.join("logins.age")).ok()
    }

    /// Makes a store and gives back its recovery key.
    fn make(&self) -> String {
        let made = self.run(&["make", "--store", "logins.age"], "");
        assert!(made.status.success());
        assert_eq!(made.stderr, b"");
        String::from_utf8(made.stdout)
            .unwrap()
            .trim_end()
            .to_owned()
    }

    fn restore(&self, recovery: &str, backup: &[u8]) -> bool {
        let backup = String::from_utf8_lossy(backup);
        let input = format!("{recovery}\n{backup}");
        let done = self.run(&["restore", "--store", "logins.age"], &input);
        let said = String::from_utf8([done.stdout, done.stderr].concat()).unwrap();
        assert!(!said.contains("AGE-SECRET-KEY"));
        done.status.success()
    }

    /// Starts the service; none where Unix sockets are forbidden.
    fn serve(&self) -> Option<Service> {
        let paths = [
            "--socket",
            "sock",
            "--store",
            "logins.age",
            "--warden",
            "warden",
        ];
        let mut command = self.command(&[&["serve"], &paths[..]].concat());
        command.stderr(
            fs::File::options()
                .create(true)
                .append(true)
                .open(self.0.join("log"))
                .unwrap(),
        );
        let service = Service(command.spawn().unwrap());
        let until = Instant::now() + Duration::from_secs(10);
        while UnixStream::connect(self.0.join("sock")).is_err() {
            assert!(Instant::now() < until, "the service doesn't start");
            std::thread::sleep(Duration::from_millis(5));
        }
        Some(service)
    }

    fn send(&self, request: &[u8]) -> Option<Value> {
        let mut stream = UnixStream::connect(self.0.join("sock")).ok()?;
        stream.write_all(request).ok()?;
        let _ = stream.shutdown(Shutdown::Write);
        let mut reply = String::new();
        stream.read_to_string(&mut reply).ok()?;
        serde_json::from_str(reply.strip_suffix('\n')?).ok()
    }

    fn ask(&self, request: &Value) -> Option<Value> {
        self.send(format!("{request}\n").as_bytes())
    }

    fn names(&self) -> Vec<String> {
        let list = self.ask(&json!({ "op": "list" })).unwrap();
        let logins = list["logins"].as_array().unwrap();
        logins
            .iter()
            .map(|login| login["name"].as_str().unwrap().to_owned())
            .collect()
    }

    /// A warden that allows every change whose number starts with `a`, and says nothing about `c`.
    fn warden(&self) -> bool {
        let listener = match UnixListener::bind(self.0.join("warden")) {
            Err(e) if e.kind() == ErrorKind::PermissionDenied => {
                assert!(
                    std::env::var_os("LOOP_VAULT_REQUIRE_SOCKET").is_none(),
                    "Unix sockets are forbidden here"
                );
                return false;
            }
            bound => bound.unwrap(),
        };
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut line = String::new();
                BufReader::new(&stream).read_line(&mut line).unwrap();
                let answer: &[u8] = match line.strip_prefix(r#"{"op":"confirm","change":""#) {
                    Some(change) if change.starts_with('a') => {
                        b"{\"ok\":true,\"decision\":\"allow\",\"session\":\"phone\"}\n"
                    }
                    Some(change) if change.starts_with('c') => b"",
                    _ => b"{\"ok\":true,\"decision\":\"deny\",\"reason\":\"no\"}\n",
                };
                let _ = stream.write_all(answer);
            }
        });
        true
    }
}

struct Service(Child);

impl Drop for Service {
    fn drop(&mut self) {
        // SIGKILL, so every stop of the service in these tests is a kill.
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn add(who: char, name: &str) -> Value {
    json!({ "op": "add", "change": who.to_string().repeat(64),
            "login": { "name": name, "sites": ["garden.example"], "user_name": "sam", "password": PASSWORD } })
}

#[test]
fn a_store_is_made_once_and_its_recovery_key_shown_once() {
    let folder = Folder::new("make");
    let recovery = folder.make();
    assert!(recovery.starts_with("AGE-SECRET-KEY-PQ-1"));
    let file = folder.file().unwrap();
    assert!(!String::from_utf8(file.clone()).unwrap().contains(&recovery));
    let mode = fs::metadata(folder.0.join("logins.age")).unwrap().mode();
    assert_eq!(mode & 0o777, 0o600);

    let again = folder.run(&["make", "--store", "logins.age"], "");
    assert!(!again.status.success());
    assert_eq!(again.stdout, b"");
    assert_eq!(folder.file().unwrap(), file);
    assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 2);
}

#[test]
fn a_file_goes_back_with_the_recovery_key_and_with_no_other() {
    let folder = Folder::new("restore");
    let recovery = folder.make();
    let backup = folder.file().unwrap();
    // Another server: another key, and a store of its own.
    folder.new_key();
    fs::remove_file(folder.0.join("logins.age")).unwrap();
    let others = folder.make();
    let own = folder.file();

    let server_key = fs::read_to_string(folder.0.join("server-key")).unwrap();
    for (key, file) in [
        (others.as_str(), &backup[..]),
        (server_key.trim_end(), &backup),
        ("", &backup),
        ("AGE-SECRET-KEY-PQ-1", &backup),
        (&recovery, b""),
        (&recovery, &backup[..backup.len() - 100]),
        (&recovery, own.as_deref().unwrap()),
    ] {
        assert!(!folder.restore(key, file));
        assert_eq!(folder.file(), own);
    }
    assert!(folder.restore(&recovery, &backup));
    let back = folder.file().unwrap();
    assert_ne!(Some(&back), own.as_ref());
    assert_ne!(back, backup, "it is encrypted anew, for this server's key");
    // Also where no store is, and as often as one likes.
    fs::remove_file(folder.0.join("logins.age")).unwrap();
    assert!(folder.restore(&format!(" {recovery} "), &back));
}

#[test]
fn a_command_it_does_not_know_does_nothing() {
    let folder = Folder::new("usage");
    for args in [
        &[][..],
        &["show"],
        &["make"],
        &["make", "--store", "logins.age", "--force"],
    ] {
        assert_eq!(folder.run(args, "").status.code(), Some(2));
    }
    fs::write(folder.0.join("server-key"), "no key").unwrap();
    assert!(
        !folder
            .run(&["make", "--store", "logins.age"], "")
            .status
            .success()
    );
    assert_eq!(folder.file(), None);
}

#[test]
fn the_service_answers_on_its_socket() {
    let folder = Folder::new("serve");
    if !folder.warden() {
        return;
    }
    let recovery = folder.make();
    let service = folder.serve();
    assert_eq!(
        fs::metadata(folder.0.join("sock")).unwrap().mode() & 0o777,
        0o660
    );
    assert_eq!(
        folder.ask(&add('a', "Garden shop")),
        Some(json!({ "ok": true, "id": 1 }))
    );
    assert_eq!(
        folder.ask(&add('b', "Other")).unwrap()["code"],
        "unconfirmed"
    );
    assert_eq!(folder.ask(&add('c', "Other")).unwrap()["code"], "unchecked");
    assert_eq!(folder.names(), ["Garden shop"]);

    // Only the first line counts, and only when it is whole.
    let line = add('a', "Half").to_string();
    assert_eq!(folder.send(line.as_bytes()), None);
    let two = format!("{{\"op\":\"list\"}}\n{line}\n");
    assert_eq!(folder.send(two.as_bytes()).unwrap()["ok"], true);
    assert_eq!(folder.names(), ["Garden shop"]);
    // Read to the last byte that counts, so that no reset takes the reply away.
    assert_eq!(
        folder.send(&[b' '; 64 * 1024 + 1]).unwrap()["code"],
        "bad_request"
    );

    // The file it gives out goes back with the recovery key, on another server.
    let file = folder.ask(&json!({ "op": "file" })).unwrap();
    folder.ask(&add('a', "Later")).unwrap();
    drop(service);
    folder.new_key();
    assert!(folder.restore(&recovery, file["file"].as_str().unwrap().as_bytes()));
    let _service = folder.serve();
    assert_eq!(folder.names(), ["Garden shop"]);

    let log = fs::read_to_string(folder.0.join("log")).unwrap();
    assert!(
        log.contains("loop-vault: add login 1 \"Garden shop\", asked for by session \"phone\"\n")
    );
    assert!(!log.contains(PASSWORD));
}

#[test]
fn a_kill_at_any_moment_keeps_every_change_that_was_answered() {
    let folder = Folder::new("kill");
    if !folder.warden() {
        return;
    }
    folder.make();
    let (mut answered, mut asked) = (Vec::new(), 0);
    for round in 0..25 {
        let service = folder.serve();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                std::thread::sleep(Duration::from_micros(3_000 + 1_000 * round));
                drop(service);
            });
            loop {
                asked += 1;
                let name = format!("login {asked}");
                match folder.ask(&add('a', &name)) {
                    Some(reply) => {
                        assert_eq!(reply["ok"], true, "{reply}");
                        answered.push(name);
                    }
                    None => break,
                }
            }
        });
        let _service = folder.serve();
        let names = folder.names();
        // The one asked last may be there too: it was killed before its answer.
        answered.extend(names.get(answered.len()).cloned());
        assert_eq!(names, answered, "round {round}");
    }
}
