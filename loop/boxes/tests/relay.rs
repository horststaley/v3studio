//! The box image's entrypoint, outside a box: it makes the box's checkout, runs the program as
//! its child, passes on its signals and exit code, and carries connections on its port to the
//! proxy's socket.

mod common;

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use common::{TEST_LIMIT, git, show, skip, watch};

/// A relay listening on a port of its own: the box's port may be taken outside a box.
fn relay() -> (Command, String) {
    let listen = format!("127.0.0.1:{}", free_port());
    let mut command = Command::new(env!("CARGO_BIN_EXE_loop-box-relay"));
    command.env("LOOP_BOX_RELAY_LISTEN", &listen);
    (command, listen)
}

/// A free port below the range the kernel hands out for port 0, and one this process hasn't
/// handed out before: the relays of tests running beside this one, which bind port 0 or another
/// of these, can't take it between this and the relay's own bind.
fn free_port() -> u16 {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let base = std::process::id().wrapping_mul(64);
    loop {
        let port = 20000 + (base.wrapping_add(NEXT.fetch_add(1, Ordering::Relaxed)) % 10000) as u16;
        if std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
}

fn wait_for_port(listen: &str) -> TcpStream {
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        match TcpStream::connect(listen) {
            Ok(stream) => return stream,
            Err(_) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => panic!("the relay never listened: {e}"),
        }
    }
}

fn finish(mut child: Child) -> i32 {
    let status = child.wait().unwrap();
    status.code().unwrap()
}

#[test]
fn passes_the_program_s_exit_code_and_output() {
    let _watch = watch(TEST_LIMIT, None);
    let out = relay()
        .0
        .args(["sh", "-c", "echo out; echo err >&2; exit 7"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(7));
    assert_eq!(out.stdout, b"out\n");
    assert_eq!(out.stderr, b"err\n");
    let killed = relay()
        .0
        .args(["sh", "-c", "kill -KILL $$"])
        .status()
        .unwrap();
    assert_eq!(killed.code(), Some(128 + 9));
    let missing = relay().0.arg("/no/such/program").status().unwrap();
    assert_eq!(missing.code(), Some(127));
    assert_eq!(relay().0.status().unwrap().code(), Some(125));
}

#[test]
fn passes_a_signal_on_to_the_program() {
    let _watch = watch(TEST_LIMIT, None);
    let child = relay()
        .0
        .args([
            "sh",
            "-c",
            "trap 'exit 42' TERM; echo ready; while :; do sleep 0.05; done",
        ])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut child = child;
    let mut ready = [0u8; 6];
    child
        .stdout
        .as_mut()
        .unwrap()
        .read_exact(&mut ready)
        .unwrap();
    // SAFETY: signalling the relay this test started.
    unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(finish(child), 42);
}

#[test]
fn answers_502_when_the_box_has_no_proxy_socket() {
    let _watch = watch(TEST_LIMIT, None);
    let (mut command, listen) = relay();
    let child = command
        .env("LOOP_BOX_PROXY_SOCKET", "/nonexistent/proxy.sock")
        .args(["sleep", "5"])
        .spawn()
        .unwrap();
    let mut stream = wait_for_port(&listen);
    stream
        .write_all(b"CONNECT github.com:443 HTTP/1.1\r\n\r\n")
        .unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).unwrap();
    assert!(answer.starts_with("HTTP/1.1 502"), "{answer}");
    let mut child = child;
    child.kill().unwrap();
    child.wait().unwrap();
}

#[test]
fn carries_a_connection_to_the_proxy_socket_and_back() {
    let _watch = watch(TEST_LIMIT, None);
    use std::os::unix::net::UnixListener;
    let dir = std::env::temp_dir().join(format!("loop-box-relay-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path: PathBuf = dir.join("proxy.sock");
    let _ = std::fs::remove_file(&path);
    let listener = match UnixListener::bind(&path) {
        Ok(listener) => listener,
        Err(e) => {
            skip(&format!("can't make a Unix socket here: {e}"));
            return;
        }
    };
    let proxy = std::thread::spawn(move || {
        // The proxy answers only once the box has ended its sending: a half-close is passed on
        // as just that, and the answer still comes back.
        let (mut conn, _) = listener.accept().unwrap();
        let mut got = Vec::new();
        conn.read_to_end(&mut got).unwrap();
        conn.write_all(b"echo:").unwrap();
        conn.write_all(&got).unwrap();
    });
    let (mut command, listen) = relay();
    let child = command
        .env("LOOP_BOX_PROXY_SOCKET", &path)
        .args(["sleep", "5"])
        .spawn()
        .unwrap();
    let mut stream = wait_for_port(&listen);
    stream.write_all(b"hello").unwrap();
    stream.shutdown(std::net::Shutdown::Write).unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).unwrap();
    assert_eq!(answer, b"echo:hello");
    proxy.join().unwrap();
    let mut child = child;
    child.kill().unwrap();
    child.wait().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

/// The project's checkout, with a branch of two commits, and an empty folder for the box's.
struct Project {
    root: PathBuf,
    repo: PathBuf,
    commit: String,
    first: String,
    checkout: PathBuf,
}

fn project(name: &str) -> Project {
    project_in(name, "sha1")
}

fn project_in(name: &str, format: &str) -> Project {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("relay-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let repo = root.join("repo");
    let checkout = root.join("box");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::create_dir_all(&checkout).unwrap();
    git(
        &repo,
        &["init", "--quiet", &format!("--object-format={format}")],
    );
    std::fs::write(repo.join("README"), "one\n").unwrap();
    git(&repo, &["add", "README"]);
    git(&repo, &["commit", "--quiet", "-m", "one"]);
    let first = git(&repo, &["rev-parse", "HEAD"]);
    std::fs::create_dir(repo.join("src")).unwrap();
    std::fs::write(repo.join("src/lib.rs"), "two\n").unwrap();
    git(&repo, &["add", "src"]);
    git(&repo, &["commit", "--quiet", "-m", "two"]);
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    Project {
        root,
        repo,
        commit,
        first,
        checkout,
    }
}

/// Every file of the project's `.git`, with what it holds: its objects, refs, hooks and config.
fn snapshot(git_dir: &std::path::Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut found = Vec::new();
    let mut folders = vec![git_dir.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(&folder).unwrap() {
            let path = entry.unwrap().path();
            let meta = std::fs::symlink_metadata(&path).unwrap();
            if meta.is_dir() {
                folders.push(path);
            } else {
                found.push((path.clone(), std::fs::read(&path).unwrap_or_default()));
            }
        }
    }
    found.sort();
    found
}

/// The relay as the launcher starts it in a box: in the box's empty checkout, naming the commit,
/// the branch and the repo, with the project's objects where the box would see them. It listens
/// on a port the system picks, which no other test's relay can be given too.
fn in_checkout(p: &Project, branch: &str) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_loop-box-relay"));
    command
        .env("LOOP_BOX_RELAY_LISTEN", "127.0.0.1:0")
        .current_dir(&p.checkout)
        .env("LOOP_BOX_COMMIT", &p.commit)
        .env("LOOP_BOX_BRANCH", branch)
        .env("LOOP_BOX_REPO", "o/r")
        .env("LOOP_BOX_OBJECTS", p.repo.join(".git/objects"))
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_AUTHOR_NAME", "box")
        .env("GIT_AUTHOR_EMAIL", "box@example.invalid")
        .env("GIT_COMMITTER_NAME", "box")
        .env("GIT_COMMITTER_EMAIL", "box@example.invalid");
    command
}

#[test]
fn makes_the_box_s_checkout_and_the_box_commits_only_in_it() {
    let _watch = watch(TEST_LIMIT, None);
    let p = project("checkout");
    let before = snapshot(&p.repo.join(".git"));
    // The box commits, and plants what would run as whoever next used git there.
    let out = in_checkout(&p, "loop/gen-100")
        .args([
            "sh",
            "-c",
            "set -e
             git symbolic-ref HEAD
             git rev-parse HEAD
             git remote get-url origin
             git config branch.loop/gen-100.remote
             git config branch.loop/gen-100.merge
             git status --porcelain
             cat README src/lib.rs
             echo made > made.txt
             git add made.txt
             git commit --quiet -m made
             git rev-parse HEAD^
             printf '#!/bin/sh\\necho hook ran > /dev/stderr\\n' > .git/hooks/post-checkout
             chmod +x .git/hooks/post-checkout
             git config core.fsmonitor 'echo fsmonitor ran'
             echo '* filter=evil' > .gitattributes",
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", show(&out));
    let said = String::from_utf8_lossy(&out.stdout);
    let wanted = format!(
        "refs/heads/loop/gen-100\n{c}\nhttps://github.com/o/r.git\norigin\nrefs/heads/loop/gen-100\none\ntwo\n{c}\n",
        c = p.commit
    );
    assert_eq!(said, wanted, "{}", show(&out));
    // The box's commit and objects are its own: the project's `.git` is as it was.
    assert_eq!(snapshot(&p.repo.join(".git")), before);
    let alternates =
        std::fs::read_to_string(p.checkout.join(".git/objects/info/alternates")).unwrap();
    assert_eq!(
        alternates.trim(),
        p.repo.join(".git/objects").to_str().unwrap()
    );
    std::fs::remove_dir_all(&p.root).unwrap();
}

#[test]
fn a_sha256_project_s_checkout_is_sha256_too() {
    let _watch = watch(TEST_LIMIT, None);
    let p = project_in("sha256", "sha256");
    assert_eq!(p.commit.len(), 64);
    let out = in_checkout(&p, "main")
        .args([
            "sh",
            "-c",
            "git rev-parse --show-object-format; git rev-parse HEAD; cat src/lib.rs",
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", show(&out));
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        format!("sha256\n{}\ntwo\n", p.commit)
    );
    std::fs::remove_dir_all(&p.root).unwrap();
}

#[test]
fn a_detached_head_s_checkout_is_detached() {
    let _watch = watch(TEST_LIMIT, None);
    let p = project("detached");
    let out = in_checkout(&p, "")
        .args([
            "sh",
            "-c",
            "git symbolic-ref -q HEAD || echo detached; git rev-parse HEAD; git for-each-ref refs/heads",
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", show(&out));
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        format!("detached\n{}\n", p.commit)
    );
    std::fs::remove_dir_all(&p.root).unwrap();
}

#[test]
fn a_branch_named_as_git_allows_is_the_checkout_s_branch() {
    let _watch = watch(TEST_LIMIT, None);
    let p = project("odd-branch");
    let branch = "feature/review@1,a=b+ü";
    let out = in_checkout(&p, branch)
        .args([
            "sh",
            "-c",
            "git symbolic-ref HEAD; git rev-parse HEAD; git for-each-ref --format='%(upstream:remotename) %(upstream:remoteref)' refs/heads",
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", show(&out));
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        format!(
            "refs/heads/{branch}\n{}\norigin refs/heads/{branch}\n",
            p.commit
        )
    );
    std::fs::remove_dir_all(&p.root).unwrap();
}

#[test]
fn a_checkout_that_can_t_be_made_runs_no_program() {
    let _watch = watch(TEST_LIMIT, None);
    let p = project("refused");
    let ran = p.root.join("ran");
    let program = ["sh", "-c", "touch \"$0\"", ran.to_str().unwrap()];
    // A folder that isn't empty: a checkout is only ever made afresh.
    std::fs::write(p.checkout.join("left"), "").unwrap();
    let out = in_checkout(&p, "main").args(program).output().unwrap();
    assert_eq!(out.status.code(), Some(125), "{}", show(&out));
    assert!(String::from_utf8_lossy(&out.stderr).contains("isn't empty"));
    std::fs::remove_file(p.checkout.join("left")).unwrap();
    // A commit the objects don't hold, and names git or the launcher wouldn't take.
    for (var, value) in [
        ("LOOP_BOX_COMMIT", "0".repeat(40)),
        ("LOOP_BOX_COMMIT", "HEAD".into()),
        ("LOOP_BOX_BRANCH", "-x".into()),
        ("LOOP_BOX_REPO", "o/r/x".into()),
    ] {
        let out = in_checkout(&p, "main")
            .env(var, &value)
            .args(program)
            .output()
            .unwrap();
        assert_eq!(
            out.status.code(),
            Some(125),
            "{var}={value}: {}",
            show(&out)
        );
        for leftover in std::fs::read_dir(&p.checkout).unwrap() {
            std::fs::remove_dir_all(leftover.unwrap().path()).unwrap();
        }
    }
    assert!(!ran.exists(), "the program ran");
    // The first commit, an ancestor, is a start like any other.
    let out = in_checkout(&p, "main")
        .env("LOOP_BOX_COMMIT", &p.first)
        .args(["git", "rev-parse", "HEAD"])
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), p.first);
    std::fs::remove_dir_all(&p.root).unwrap();
}

#[test]
fn a_commit_branch_repo_or_objects_that_isn_t_text_runs_no_program() {
    use std::os::unix::ffi::OsStrExt;
    let _watch = watch(TEST_LIMIT, None);
    for name in [
        "LOOP_BOX_COMMIT",
        "LOOP_BOX_BRANCH",
        "LOOP_BOX_REPO",
        "LOOP_BOX_OBJECTS",
    ] {
        let p = project("not-text");
        let ran = p.root.join("ran");
        let out = in_checkout(&p, "main")
            .env(name, std::ffi::OsStr::from_bytes(b"\xff"))
            .args(["sh", "-c", "touch \"$0\"", ran.to_str().unwrap()])
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(125), "{name}: {}", show(&out));
        assert!(!ran.exists(), "{name}: the program ran");
        std::fs::remove_dir_all(&p.root).unwrap();
    }
}

/// The box's work leaves by push, to the project's repo on GitHub, through the relay and the
/// proxy's socket, the one way out a box has: as plain http to GitHub's route, which the image's
/// git config names in place of GitHub.
#[test]
fn the_box_pushes_to_github_s_route_through_the_proxy_socket() {
    let _watch = watch(TEST_LIMIT, None);
    use std::io::{BufRead, BufReader};
    use std::os::unix::net::UnixListener;
    let p = project("push");
    let path = p.root.join("proxy.sock");
    let listener = match UnixListener::bind(&path) {
        Ok(listener) => listener,
        Err(e) => {
            skip(&format!("can't make a Unix socket here: {e}"));
            return;
        }
    };
    // The proxy reads the request's first line, then refuses it, as it would a route off the list.
    let proxy = std::thread::spawn(move || {
        let (conn, _) = listener.accept().unwrap();
        let mut line = String::new();
        BufReader::new(&conn).read_line(&mut line).unwrap();
        let _ = (&conn).write_all(b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
        line
    });
    let listen = relay().1;
    let out = in_checkout(&p, "loop/gen-100")
        .env("LOOP_BOX_RELAY_LISTEN", &listen)
        .env("LOOP_BOX_PROXY_SOCKET", &path)
        .env_remove("GIT_CONFIG_NOSYSTEM")
        .env(
            "GIT_CONFIG_SYSTEM",
            concat!(env!("CARGO_MANIFEST_DIR"), "/image/gitconfig"),
        )
        .env("HTTPS_PROXY", format!("http://{listen}"))
        .env("https_proxy", format!("http://{listen}"))
        .env("http_proxy", format!("http://{listen}"))
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(["git", "push", "--quiet", "origin", "HEAD"])
        .output()
        .unwrap();
    assert!(!out.status.success(), "{}", show(&out));
    assert_eq!(
        proxy.join().unwrap(),
        "GET http://github.localhost/o/r.git/info/refs?service=git-receive-pack HTTP/1.1\r\n"
    );
    std::fs::remove_dir_all(&p.root).unwrap();
}
