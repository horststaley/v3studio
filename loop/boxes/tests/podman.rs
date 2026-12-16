//! Real boxes, with rootless podman as the user running the tests. They skip where podman can't
//! run, and say so; Fork CI's loop-box job sets LOOP_BOX_CI, which makes a skip fail.

mod common;

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant};

use common::*;

/// The longest a real box's test may take, its wait for the shared image and that image's
/// first pull included.
const PODMAN_TEST_LIMIT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

fn podman() -> Option<PathBuf> {
    let found = std::env::var_os("PATH").and_then(|path| {
        std::env::split_paths(&path)
            .map(|dir| dir.join("podman"))
            .find(|p| p.is_file())
    });
    let Some(podman) = found else {
        skip("podman isn't installed here");
        return None;
    };
    let works = Command::new(&podman)
        .args(["info", "--format", "{{.Host.Security.Rootless}}"])
        .output()
        .is_ok_and(|out| out.status.success() && out.stdout.starts_with(b"true"));
    if !works {
        skip("rootless podman can't run here");
        return None;
    }
    Some(podman)
}

/// The test image is shared by every test here but the one that removes it to see a first pull.
static IMAGE_IN_USE: RwLock<()> = RwLock::new(());

fn shared_image() -> RwLockReadGuard<'static, ()> {
    IMAGE_IN_USE.read().unwrap_or_else(PoisonError::into_inner)
}

fn image_alone() -> RwLockWriteGuard<'static, ()> {
    IMAGE_IN_USE.write().unwrap_or_else(PoisonError::into_inner)
}

fn bed(name: &str, podman: PathBuf, time_limit_secs: u64) -> Bed {
    Bed::with(
        name,
        Options {
            podman: Some(podman),
            time_limit_secs,
            ..Options::default()
        },
    )
}

fn run_id(name: &str) -> String {
    format!("{name}-{}", std::process::id())
}

fn boxes_of(podman: &PathBuf, run: &str) -> String {
    let out = Command::new(podman)
        .args(["ps", "--all", "--quiet", "--filter"])
        .arg(format!("label=loop-box.run={run}"))
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// Starts a box and waits for its program's first line.
fn started(command: &mut Command) -> Child {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.as_mut().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert_eq!(line, "ready\n");
    child
}

#[test]
fn a_real_box_passes_arguments_stdio_and_the_exit_code_through() {
    let _watch = watch(PODMAN_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let _image = shared_image();
    let bed = bed("pass", podman.clone(), 600);
    bed.set("exit-code", "42");
    let args = [
        "--privileged",
        "-v",
        "/:/host",
        "",
        "two words",
        "--env=GH_TOKEN=x",
    ];
    let input: Vec<u8> = (0..=255u8).cycle().take(300_000).collect();
    let run = run_id("pass");
    let out = run_with(&mut bed.inner_run_as(&run, &args), &input);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(42), "{stderr}");
    assert!(out.stdout == input, "stdout differs from stdin");
    assert_eq!(stderr, "to stderr\n");
    assert_eq!(bed.recorded("provider.args").unwrap(), args);
    assert_eq!(boxes_of(&podman, &run), "", "the box outlived its program");
}

#[test]
fn a_first_run_s_stderr_is_the_program_s_alone() {
    let _watch = watch(PODMAN_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let _image = image_alone();
    // No image yet, so this run pulls it. Removing one that isn't there fails, which is fine.
    let _ = Command::new(&podman)
        .args(["rmi", "--force", IMAGE])
        .output()
        .unwrap();
    let gone = Command::new(&podman)
        .args(["image", "exists", IMAGE])
        .status()
        .unwrap();
    assert!(!gone.success(), "the image is still here");
    let bed = bed("first-pull", podman.clone(), 600);
    let out = run_with(&mut bed.inner_run_as(&run_id("first-pull"), &[]), b"in");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(0), "{stderr}");
    assert_eq!(out.stdout, b"in");
    assert_eq!(stderr, "to stderr\n");
    let pulled = Command::new(&podman)
        .args(["image", "exists", IMAGE])
        .status()
        .unwrap();
    assert!(pulled.success(), "the run didn't pull the image");
}

#[test]
fn a_real_box_sees_its_worktree_and_nothing_else() {
    let _watch = watch(PODMAN_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let _image = shared_image();
    let bed = bed("walls", podman, 600);
    std::fs::write(bed.root.join("outside.txt"), "host").unwrap();
    let wt = bed.worktree.display();
    let root = bed.root.display();
    let proxy_dir = bed.proxy_dir.display();
    bed.set("mode", "run");
    bed.set(
        "script",
        &format!(
            r#"
say() {{ if eval "$2" >/dev/null 2>&1; then echo "$1=yes"; else echo "$1=no"; fi; }}
echo "uid=$(id -u)"
echo "home=$HOME"
echo "token=$GH_TOKEN"
echo "passed=${{LOOP_BOX_GITHUB_TOKEN:-unset}}"
echo "memory=$(cat /sys/fs/cgroup/memory.max)"
echo "pids=$(cat /sys/fs/cgroup/pids.max)"
grep -E '^(CapEff|NoNewPrivs):' /proc/self/status | tr -d ' \t' | tr ':' '='
echo "siblings=$(ls {wt}/.. | tr '\n' ' ')"
say outside "test -e {root}/outside.txt"
# The keep-id user couldn't write the image's root folders anyway: look at the mount itself.
echo "root_mount=$(awk '$5 == "/" {{ split($6, o, ","); print o[1] }}' /proc/self/mountinfo)"
say root_writable "touch /etc/x"
say worktree_writable "echo from-box > {wt}/from-box"
say git_readable "grep -q gitdir {wt}/.git"
say git_writable "echo 'gitdir: .' > {wt}/.git"
say git_movable "mv {wt}/.git {wt}/moved-git"
say git_removable "rm -f {wt}/.git"
echo "interfaces=$(ls /sys/class/net | tr '\n' ' ')"
say proxy_socket "test -S /run/loop-box/proxy.sock"
say proxy_folder "test -e {proxy_dir}"
say ticket_in_env "env | grep -q -e TICKET -e {TICKET}"
say ticket_in_init "grep -q {TICKET} /proc/1/environ"
say ip "timeout 5 wget -q -T 3 -O /dev/null http://1.1.1.1/"
say dns "timeout 5 wget -q -T 3 -O /dev/null http://example.com/"
"#
        ),
    );
    let out = run_with(&mut bed.inner_run_as(&run_id("walls"), &[]), b"");
    let said = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success(),
        "{said}{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let me = me_uid();
    for wanted in [
        format!("uid={me}"),
        "home=/home/box".into(),
        format!("token={TOKEN}"),
        "passed=unset".into(),
        format!("memory={}", 16u64 << 30),
        "pids=4096".into(),
        "CapEff=0000000000000000".into(),
        "NoNewPrivs=1".into(),
        "siblings=wt-1 ".into(),
        "outside=no".into(),
        "root_mount=ro".into(),
        "root_writable=no".into(),
        "worktree_writable=yes".into(),
        "git_readable=yes".into(),
        "git_writable=no".into(),
        "git_movable=no".into(),
        "git_removable=no".into(),
        "interfaces=lo ".into(),
        // Its own proxy socket, and nothing else of the proxy's; no ticket anywhere.
        "proxy_socket=yes".into(),
        "proxy_folder=no".into(),
        "ticket_in_env=no".into(),
        "ticket_in_init=no".into(),
        "ip=no".into(),
        "dns=no".into(),
    ] {
        assert!(
            said.lines().any(|l| l == wanted),
            "wanted {wanted:?} in:\n{said}"
        );
    }
    let git = std::fs::read_to_string(bed.worktree.join(".git")).unwrap();
    assert!(git.starts_with("gitdir: /"), "{git}");
    let made = bed.worktree.join("from-box");
    assert_eq!(std::fs::read_to_string(&made).unwrap(), "from-box\n");
    assert_eq!(
        std::os::unix::fs::MetadataExt::uid(&std::fs::metadata(&made).unwrap()),
        me
    );
}

#[test]
fn a_signal_reaches_the_program_in_a_real_box() {
    let _watch = watch(PODMAN_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let _image = shared_image();
    let bed = bed("signal", podman, 600);
    bed.set("mode", "wait");
    let child = started(&mut bed.inner_run_as(&run_id("signal"), &[]));
    // SAFETY: the child's pid is ours to signal; it hasn't been waited for.
    assert_eq!(unsafe { libc::kill(child.id() as i32, libc::SIGTERM) }, 0);
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(143), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stderr).contains("got TERM"));
}

#[test]
fn the_time_limit_stops_a_real_box() {
    let _watch = watch(PODMAN_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let _image = shared_image();
    let bed = bed("time-limit", podman.clone(), 3);
    bed.set("mode", "sleep");
    let run = run_id("time-limit");
    let started_at = Instant::now();
    let child = started(&mut bed.inner_run_as(&run, &[]));
    let out = child.wait_with_output().unwrap();
    assert!(!out.status.success(), "{out:?}");
    assert!(
        started_at.elapsed() < Duration::from_secs(60),
        "{:?}",
        started_at.elapsed()
    );
    assert_eq!(boxes_of(&podman, &run), "");
}

#[test]
fn clean_stops_and_removes_a_run_s_boxes() {
    let _watch = watch(PODMAN_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let _image = shared_image();
    let bed = bed("clean", podman.clone(), 600);
    bed.set("mode", "sleep");
    let run = run_id("clean");
    let child = started(&mut bed.inner_run_as(&run, &[]));
    assert_ne!(boxes_of(&podman, &run), "");

    // As sudo starts it, naming the caller, whose boxes alone it sees.
    let out = bed
        .admin(&["inner", "clean", &run])
        .env("SUDO_UID", me_uid().to_string())
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        format!("removed 1 boxes of run {run:?}\n")
    );
    let out = child.wait_with_output().unwrap();
    assert!(!out.status.success());
    assert_eq!(boxes_of(&podman, &run), "");

    let out = bed
        .admin(&["inner", "stale"])
        .env("SUDO_UID", me_uid().to_string())
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let listed: serde_json::Value = serde_json::from_str(line).unwrap();
        assert_ne!(listed["run"], run.as_str());
    }
}

#[test]
fn an_image_podman_can_t_get_fails_the_launch_and_leaves_nothing() {
    let _watch = watch(PODMAN_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let _image = shared_image();
    let bed = Bed::with(
        "no-image",
        Options {
            podman: Some(podman.clone()),
            image: format!("mirror.gcr.io/library/alpine@sha256:{}", "0".repeat(64)),
            ..Options::default()
        },
    );
    let run = run_id("no-image");
    let out = run_with(&mut bed.inner_run_as(&run, &[]), b"");
    assert_eq!(out.status.code(), Some(125), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stderr).contains("can't get the image"));
    assert!(bed.recorded("provider.args").is_none());
    assert_eq!(boxes_of(&podman, &run), "");
    // The pull failed before the proxy was asked, so the ticket isn't spent.
    if let Some(proxy) = &bed.proxy {
        assert!(proxy.tickets.lock().unwrap().is_empty());
    }
}
