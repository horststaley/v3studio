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

/// The run's box's checkout: its one volume, by name.
fn checkout_of(podman: &PathBuf, run: &str) -> String {
    let id = boxes_of(podman, run);
    let out = Command::new(podman)
        .args([
            "inspect",
            "--format",
            "{{range .Mounts}}{{if eq .Type \"volume\"}}{{.Name}} {{end}}{{end}}",
            id.trim(),
        ])
        .output()
        .unwrap();
    let names = String::from_utf8_lossy(&out.stdout).trim().to_string();
    assert!(
        !names.is_empty() && !names.contains(' '),
        "wanted one volume: {names:?}"
    );
    names
}

/// Whether podman has the volume: it says no by exiting 1, and anything else but yes is an error.
fn volume_exists(podman: &PathBuf, name: &str) -> bool {
    let status = Command::new(podman)
        .args(["volume", "exists", name])
        .status()
        .unwrap();
    match status.code() {
        Some(0) => true,
        Some(1) => false,
        _ => panic!("podman volume exists {name}: {status}"),
    }
}

/// Every file of the project's `.git` but the bed's own folder, with what it holds.
fn snapshot(git_dir: &std::path::Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut found = Vec::new();
    let mut folders = vec![git_dir.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(&folder).unwrap() {
            let path = entry.unwrap().path();
            if path.ends_with("objects/bed") {
                continue;
            }
            if std::fs::symlink_metadata(&path).unwrap().is_dir() {
                folders.push(path);
            } else {
                found.push((path.clone(), std::fs::read(&path).unwrap_or_default()));
            }
        }
    }
    found.sort();
    found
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
    // The box can't write the bed's record, so the stub says its arguments first, on stdout.
    bed.set("mode", "args");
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
    let mut said: Vec<u8> = args
        .iter()
        .flat_map(|a| [a.as_bytes(), b"\0"].concat())
        .collect();
    said.extend_from_slice(&input);
    assert!(out.stdout == said, "stdout isn't the arguments, then stdin");
    assert_eq!(stderr, "to stderr\n");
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
fn a_real_box_starts_from_a_folder_the_agents_user_can_t_enter() {
    let _watch = watch(PODMAN_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let _image = shared_image();
    let bed = bed("shut", podman.clone(), 600);
    let shut = Shut::new(&bed.root);
    // As sudo leaves it: the inner half in the caller's folder, which it can't enter by its path.
    let run = run_id("shut");
    let out = run_with(shut.start_in(&mut bed.inner_run_as(&run, &[])), b"in");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(0), "{stderr}");
    assert_eq!(out.stdout, b"in");
    assert_eq!(stderr, "to stderr\n");
    let out = run_with(
        shut.start_in(
            bed.admin(&["inner", "clean", &run])
                .env("SUDO_UID", me_uid().to_string()),
        ),
        b"",
    );
    assert!(out.status.success(), "{}", show(&out));
    assert_eq!(boxes_of(&podman, &run), "");
}

#[test]
fn a_real_box_sees_its_own_checkout_and_nothing_else() {
    let _watch = watch(PODMAN_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let _image = shared_image();
    let bed = bed("walls", podman, 600);
    std::fs::write(bed.root.join("outside.txt"), "host").unwrap();
    let wt = bed.worktree.display();
    let root = bed.root.display();
    let repo = bed.repo.display();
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
echo "commit=$LOOP_BOX_COMMIT"
echo "branch=$LOOP_BOX_BRANCH"
echo "repo=$LOOP_BOX_REPO"
echo "memory=$(cat /sys/fs/cgroup/memory.max)"
echo "pids=$(cat /sys/fs/cgroup/pids.max)"
grep -E '^(CapEff|NoNewPrivs):' /proc/self/status | tr -d ' \t' | tr ':' '='
echo "siblings=$(ls {wt}/.. | tr '\n' ' ')"
echo "here=$(pwd)"
echo "checkout=$(ls -A {wt} | tr '\n' ' ')"
echo "checkout_owner=$(stat -c %u {wt})"
say outside "test -e {root}/outside.txt"
say owner_repo "test -e {repo}"
# The keep-id user couldn't write the image's root folders anyway: look at the mount itself.
echo "root_mount=$(awk '$5 == "/" {{ split($6, o, ","); print o[1] }}' /proc/self/mountinfo)"
say root_writable "touch /etc/x"
# Its checkout is its own to write in full, settings and hooks among it.
say checkout_writable "echo from-box > {wt}/from-box"
say git_planted "mkdir -p {wt}/.git/hooks && echo 'echo ran' > {wt}/.git/hooks/post-checkout && echo '[core]' > {wt}/.git/config && echo '* filter=x' > {wt}/.gitattributes"
# The project's objects, to read and never to change.
say objects_readable "ls /run/loop-box/objects/info"
say objects_writable "touch /run/loop-box/objects/x"
say objects_removable "rm -rf /run/loop-box/objects/info"
# The bed's objects are the box's own uid's, so only the mounts stand between it and them: a
# hard link from the read-only mount into its writable checkout crosses mounts, which link()
# refuses, even on one filesystem.
obj=$(find /run/loop-box/objects -type f -path '*/[0-9a-f][0-9a-f]/*' | head -n 1)
echo "object_found=$(test -n "$obj" && echo yes || echo no)"
say objects_linkable "ln $obj {wt}/linked"
echo "objects_mount=$(awk '$5 == "/run/loop-box/objects" {{ split($6, o, ","); print o[1] }}' /proc/self/mountinfo)"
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
    let before = snapshot(&bed.repo.join(".git"));
    let worktree_before = snapshot(&bed.worktree);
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
        format!("token={GH_PLACEHOLDER}"),
        "passed=unset".into(),
        format!("commit={}", bed.commit),
        format!("branch={BRANCH}"),
        "repo=o/r".into(),
        format!("memory={}", 16u64 << 30),
        "pids=4096".into(),
        "CapEff=0000000000000000".into(),
        "NoNewPrivs=1".into(),
        "siblings=wt-1 ".into(),
        format!("here={wt}"),
        // A fresh, empty checkout of its own where the worktree is, and nothing of the worktree.
        "checkout=".into(),
        format!("checkout_owner={me}"),
        "outside=no".into(),
        "owner_repo=no".into(),
        "root_mount=ro".into(),
        "root_writable=no".into(),
        "checkout_writable=yes".into(),
        "git_planted=yes".into(),
        "objects_readable=yes".into(),
        "objects_writable=no".into(),
        "objects_removable=no".into(),
        "object_found=yes".into(),
        "objects_linkable=no".into(),
        "objects_mount=ro".into(),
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
    // Nothing the box wrote reached the owner's worktree or repository.
    assert_eq!(snapshot(&bed.worktree), worktree_before);
    assert_eq!(snapshot(&bed.repo.join(".git")), before);
}

#[test]
fn a_real_dispatcher_s_home_lasts_from_box_to_box() {
    let _watch = watch(PODMAN_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let _image = shared_image();
    // A bed each, as a ticket opens one box; the home is one folder, as two wakes of one
    // dispatcher see it.
    let first = bed("home-first", podman.clone(), 600);
    let home = first.with_homes(&["dispatcher"]);
    std::fs::create_dir_all(&home).unwrap();
    first.set("mode", "run");
    first.set(
        "script",
        r#"echo kept > "$HOME/note" && printf '#!/bin/sh\necho ran\n' > "$HOME/tool" && chmod +x "$HOME/tool""#,
    );
    let run = run_id("home-first");
    let out = run_with(&mut first.inner_run_role(&run, "dispatcher", &[]), b"");
    assert!(out.status.success(), "{}", show(&out));
    assert_eq!(
        std::fs::read_to_string(home.join("note")).unwrap(),
        "kept\n"
    );

    let read =
        r#"cat "$HOME/note" 2>/dev/null || echo none; "$HOME/tool" 2>/dev/null || echo none"#;
    for (role, wanted) in [("dispatcher", "kept\nran\n"), (ROLE, "none\nnone\n")] {
        let next = bed("home-next", podman.clone(), 600);
        next.with_homes(&["dispatcher"]);
        let homes = first.root.join("homes");
        next.edit_config(|config| {
            config.insert("homes".into(), homes.to_str().unwrap().into());
        });
        next.set("mode", "run");
        next.set("script", read);
        let run = run_id(&format!("home-next-{role}"));
        let out = run_with(&mut next.inner_run_role(&run, role, &[]), b"");
        assert!(out.status.success(), "{role}: {}", show(&out));
        assert_eq!(String::from_utf8_lossy(&out.stdout), wanted, "{role}");
    }
}

#[test]
fn a_real_box_s_checkout_goes_with_it() {
    let _watch = watch(PODMAN_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let _image = shared_image();
    let bed = bed("checkout-gone", podman.clone(), 600);
    bed.set("mode", "wait");
    let run = run_id("checkout-gone");
    let child = started(&mut bed.inner_run_as(&run, &[]));
    let checkout = checkout_of(&podman, &run);
    assert!(volume_exists(&podman, &checkout));
    // SAFETY: the child's pid is ours to signal; it hasn't been waited for.
    assert_eq!(unsafe { libc::kill(child.id() as i32, libc::SIGTERM) }, 0);
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(143), "{out:?}");
    assert_eq!(boxes_of(&podman, &run), "");
    assert!(
        !volume_exists(&podman, &checkout),
        "the checkout outlived its box"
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
    let checkout = checkout_of(&podman, &run);
    assert!(volume_exists(&podman, &checkout));
    let out = child.wait_with_output().unwrap();
    assert!(!out.status.success(), "{out:?}");
    assert!(
        started_at.elapsed() < Duration::from_secs(60),
        "{:?}",
        started_at.elapsed()
    );
    // The time limit takes the box's checkout with it, as it does a killed podman's box.
    assert_eq!(boxes_of(&podman, &run), "");
    assert!(
        !volume_exists(&podman, &checkout),
        "{checkout} outlived its box"
    );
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
    let checkout = checkout_of(&podman, &run);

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
    assert!(
        !volume_exists(&podman, &checkout),
        "clean left the checkout"
    );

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
