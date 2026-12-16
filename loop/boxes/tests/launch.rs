//! The launcher with stand-ins for sudo, podman and the provider: what passes through unchanged,
//! and what is refused before anything starts.

mod common;

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::process::{Command, Stdio};
use std::time::Duration;

use common::*;

const AWKWARD: [&str; 8] = [
    "--privileged",
    "-v",
    "/:/host",
    "",
    "two words",
    "line\nbreak",
    "--env=GH_TOKEN=stolen",
    "'quote\"",
];

#[test]
fn the_box_passes_arguments_stdio_and_the_exit_code_through() {
    let bed = Bed::new("pass");
    bed.set("exit-code", "42");
    let input: Vec<u8> = (0..=255u8).cycle().take(300_000).collect();
    let out = run_with(&mut bed.inner_run(&AWKWARD), &input);
    assert_eq!(out.status.code(), Some(42), "{}", show(&out));
    assert!(out.stdout == input, "stdout differs from stdin");
    assert_eq!(
        String::from_utf8_lossy(&out.stderr),
        "to stderr\n",
        "{}",
        show(&out)
    );
    assert_eq!(bed.recorded("provider.args").unwrap(), AWKWARD);
    assert_eq!(
        bed.recorded_text("provider.cwd").unwrap().trim(),
        bed.worktree.to_str().unwrap()
    );

    let podman = bed.recorded("podman-run.args").unwrap();
    let image = podman.iter().position(|a| a == IMAGE).unwrap();
    assert_eq!(&podman[image + 1..], AWKWARD);
    assert!(podman[..image].contains(&format!(
        "--mount=type=bind,source={0},destination={0}",
        bed.worktree.display()
    )));
    // The grant reaches the box under its own names, and never podman's arguments.
    assert_eq!(bed.provider_env("GH_TOKEN").as_deref(), Some(TOKEN));
    assert_eq!(
        bed.provider_env("LOOP_PROXY_TICKET").as_deref(),
        Some(TICKET)
    );
    assert_eq!(
        bed.provider_env("T3CODE_WORKFLOW_RUN_ID").as_deref(),
        Some(RUN)
    );
    assert_eq!(
        bed.provider_env("T3CODE_WORKFLOW_STEP").as_deref(),
        Some(STEP)
    );
    assert_eq!(
        bed.provider_env("T3CODE_THREAD_ID").as_deref(),
        Some(THREAD)
    );
    assert_eq!(bed.provider_env("LOOP_BOX_GITHUB_TOKEN"), None);
    assert!(
        !podman
            .iter()
            .any(|a| a.contains(TOKEN) || a.contains(TICKET))
    );
}

#[test]
fn a_signal_reaches_the_provider_and_its_exit_comes_back() {
    let bed = Bed::new("signal");
    bed.set("mode", "wait");
    let mut child = bed
        .inner_run(&[])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut ready = String::new();
    std::io::BufRead::read_line(
        &mut std::io::BufReader::new(child.stdout.as_mut().unwrap()),
        &mut ready,
    )
    .unwrap();
    if ready != "ready\n" {
        let _ = child.kill();
        let out = child.wait_with_output().unwrap();
        panic!("the provider never said ready ({ready:?}): {}", show(&out));
    }
    // SAFETY: the child's pid is ours to signal; it hasn't been waited for.
    assert_eq!(unsafe { libc::kill(child.id() as i32, libc::SIGTERM) }, 0);
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(143), "{}", show(&out));
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("got TERM"),
        "{}",
        show(&out)
    );
}

#[test]
fn a_session_that_isn_t_a_workflow_step_runs_unboxed_and_unchanged() {
    let bed = Bed::new("unboxed");
    bed.set("exit-code", "3");
    let out = run_with(bed.provider().args(AWKWARD), b"hello");
    assert_eq!(out.status.code(), Some(3), "{}", show(&out));
    assert_eq!(out.stdout, b"hello", "{}", show(&out));
    assert_eq!(bed.recorded("provider.args").unwrap(), AWKWARD);
    assert!(bed.recorded("sudo.args").is_none(), "sudo ran");
    assert!(bed.recorded("podman-run.args").is_none(), "podman ran");
}

fn refused(out: &std::process::Output, why: &str) {
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(125), "{}", show(out));
    assert!(stderr.contains(why), "wanted {why:?} in {stderr:?}");
}

#[test]
fn a_step_with_no_warden_starts_nothing() {
    let bed = Bed::new("no-warden");
    let out = run_with(
        bed.provider()
            .env("T3CODE_WORKFLOW_RUN_ID", RUN)
            .env("T3CODE_WORKFLOW_STEP", STEP),
        b"",
    );
    refused(&out, "can't reach the warden");
    assert!(bed.recorded("sudo.args").is_none());
    assert!(bed.recorded("provider.args").is_none());
}

#[test]
fn a_provider_the_launcher_can_t_box_starts_nothing() {
    // V3 Studio gives only Claude's and Codex's steps processes of their own with the step in
    // their environment; another provider's step could share an unboxed process.
    let bed = Bed::new("other-provider");
    let other = bed.libexec.join("loop-box-opencode");
    symlink(&bed.bin, &other).unwrap();
    let host = run_with(&mut Command::new(&other), b"");
    refused(&host, "no provider \"opencode\"");
    let step = run_with(
        Command::new(&other)
            .env("T3CODE_WORKFLOW_RUN_ID", RUN)
            .env("T3CODE_WORKFLOW_STEP", STEP),
        b"",
    );
    refused(&step, "no provider \"opencode\"");
    assert!(bed.recorded("provider.args").is_none(), "ran unboxed");
    assert!(bed.recorded("sudo.args").is_none());
}

#[test]
fn a_config_that_names_no_owner_starts_nothing() {
    let bed = Bed::new("no-owner");
    bed.edit_config(|config| {
        config.remove("owner_uid");
    });
    // Neither a step, nor a session that isn't one, nor the inner half.
    let step = run_with(
        bed.provider()
            .env("T3CODE_WORKFLOW_RUN_ID", RUN)
            .env("T3CODE_WORKFLOW_STEP", STEP),
        b"",
    );
    refused(&step, "config.json doesn't parse");
    let host = run_with(&mut bed.provider(), b"");
    refused(&host, "config.json doesn't parse");
    let inner = bed.inner_run(&[]).output().unwrap();
    refused(&inner, "config.json doesn't parse");
    assert!(bed.recorded("provider.args").is_none(), "ran unboxed");
    assert!(bed.recorded("sudo.args").is_none());
    assert!(bed.recorded("podman-run.args").is_none(), "podman ran");
}

#[test]
fn a_run_that_is_set_but_unusable_starts_nothing() {
    use std::os::unix::ffi::OsStrExt;
    let bed = Bed::new("bad-run");
    let not_utf8 = std::ffi::OsStr::from_bytes(b"run-\xff");
    for (run, why) in [
        (std::ffi::OsStr::new(""), "run must be 1 to"),
        (not_utf8, "T3CODE_WORKFLOW_RUN_ID isn't UTF-8"),
    ] {
        let out = run_with(
            bed.provider()
                .env("T3CODE_WORKFLOW_RUN_ID", run)
                .env("T3CODE_WORKFLOW_STEP", STEP),
            b"",
        );
        refused(&out, why);
        assert!(bed.recorded("provider.args").is_none(), "ran unboxed");
        assert!(bed.recorded("sudo.args").is_none());
    }
    let out = run_with(
        bed.provider()
            .env("T3CODE_WORKFLOW_RUN_ID", RUN)
            .env("T3CODE_WORKFLOW_STEP", STEP)
            .env("T3CODE_THREAD_ID", not_utf8),
        b"",
    );
    refused(&out, "T3CODE_THREAD_ID isn't UTF-8");
}

#[test]
fn a_step_outside_a_project_s_worktrees_starts_nothing() {
    let bed = Bed::new("elsewhere");
    let out = run_with(
        bed.provider()
            .current_dir(&bed.root)
            .env("T3CODE_WORKFLOW_RUN_ID", RUN)
            .env("T3CODE_WORKFLOW_STEP", STEP),
        b"",
    );
    refused(&out, "isn't a worktree of a project");
    let out = run_with(
        bed.provider()
            .env("T3CODE_WORKFLOW_RUN_ID", RUN)
            .env_remove("T3CODE_WORKFLOW_STEP"),
        b"",
    );
    refused(&out, "without T3CODE_WORKFLOW_STEP");
    let out = run_with(
        bed.provider()
            .env("T3CODE_WORKFLOW_RUN_ID", "run\u{7}")
            .env("T3CODE_WORKFLOW_STEP", STEP),
        b"",
    );
    refused(&out, "control character");
    assert!(bed.recorded("sudo.args").is_none());
}

#[test]
fn the_inner_half_refuses_what_it_wasn_t_built_for() {
    let bed = Bed::new("inner-refusals");
    let outside = bed.root.join("outside");
    fs::create_dir(&outside).unwrap();
    let link = bed.worktree.parent().unwrap().join("link");
    symlink(&outside, &link).unwrap();
    let dotted = format!("{}/../proj/wt-1", bed.worktree.parent().unwrap().display());

    for (worktree, why) in [
        (outside.to_str().unwrap(), "isn't a worktree of a project"),
        (link.to_str().unwrap(), "isn't its own canonical path"),
        (dotted.as_str(), "must be an absolute path"),
        ("/w/a,b", "must be an absolute path"),
        (
            bed.worktree.parent().unwrap().to_str().unwrap(),
            "isn't a worktree of a project",
        ),
    ] {
        let out = Command::new(&bed.bin)
            .env("LOOP_BOX_GITHUB_TOKEN", TOKEN)
            .env("LOOP_BOX_PROXY_TICKET", TICKET)
            .env("SUDO_UID", me_uid().to_string())
            .args(["inner", "run", "claude", RUN, STEP, worktree, "--"])
            .output()
            .unwrap();
        refused(&out, why);
    }
    let wt = bed.worktree.to_str().unwrap();
    for (args, why) in [
        (
            vec!["inner", "run", "other", RUN, STEP, wt, "--"],
            "no provider",
        ),
        (
            vec!["inner", "run", "claude", "", STEP, wt, "--"],
            "run must be",
        ),
        (vec!["inner", "run", "claude", RUN, STEP, wt, "x"], "usage"),
        (vec!["inner", "run", "claude", RUN, STEP, wt], "usage"),
    ] {
        let out = Command::new(&bed.bin)
            .env("LOOP_BOX_GITHUB_TOKEN", TOKEN)
            .env("LOOP_BOX_PROXY_TICKET", TICKET)
            .env("SUDO_UID", me_uid().to_string())
            .args(&args)
            .output()
            .unwrap();
        refused(&out, why);
    }
    let out = bed
        .inner_run(&[])
        .env_remove("LOOP_BOX_GITHUB_TOKEN")
        .output()
        .unwrap();
    refused(&out, "LOOP_BOX_GITHUB_TOKEN isn't set");
    let out = bed
        .inner_run(&[])
        .env("LOOP_BOX_PROXY_TICKET", "a b")
        .output()
        .unwrap();
    refused(&out, "isn't a token");
    assert!(bed.recorded("podman-run.args").is_none(), "podman ran");
}

#[test]
fn the_inner_half_boxes_only_its_caller_s_worktree() {
    // Asked for directly through sudo, the inner half skips the outer half's checks, so it takes
    // its caller from sudo's SUDO_UID, serves only the owner the config names, and boxes only a
    // worktree that caller owns.
    let bed = Bed::new("inner-caller");
    let out = bed.inner_run(&[]).env_remove("SUDO_UID").output().unwrap();
    refused(&out, "runs only through sudo");
    let other = (me_uid() + 1).to_string();
    let out = bed.inner_run(&[]).env("SUDO_UID", &other).output().unwrap();
    refused(&out, "isn't the owner");
    for admin in [&["clean", RUN][..], &["stale"][..]] {
        let out = Command::new(&bed.bin)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("SUDO_UID", &other)
            .arg("inner")
            .args(admin)
            .output()
            .unwrap();
        refused(&out, "isn't the owner");
    }
    // The owner's caller check stays: a worktree that isn't the caller's isn't boxed.
    bed.edit_config(|config| {
        config.insert("owner_uid".into(), (me_uid() + 1).into());
    });
    let out = bed.inner_run(&[]).env("SUDO_UID", &other).output().unwrap();
    refused(&out, "not the caller's");
    assert!(bed.recorded("podman-run.args").is_none(), "podman ran");
    bed.edit_config(|config| {
        config.insert("owner_uid".into(), me_uid().into());
    });
    // Its own worktree, it boxes, and the box says whose it is.
    let out = bed.inner_run(&[]).output().unwrap();
    assert!(out.status.success(), "{}", show(&out));
    assert!(
        bed.recorded("podman-run.args")
            .unwrap()
            .contains(&format!("--label=loop-box.caller={}", me_uid()))
    );
}

#[test]
fn a_worktree_without_its_own_git_file_starts_nothing() {
    let bed = Bed::new("git-file");
    let git = bed.worktree.join(".git");
    let elsewhere = bed.root.join("elsewhere-git");
    fs::write(&elsewhere, "gitdir: .\n").unwrap();
    // No `.git`, a folder (a repository the box could write), and a link.
    let cases: [(&str, &dyn Fn()); 3] = [
        ("missing", &|| fs::remove_file(&git).unwrap()),
        ("folder", &|| fs::create_dir(&git).unwrap()),
        ("link", &|| {
            fs::remove_dir(&git).unwrap();
            symlink(&elsewhere, &git).unwrap();
        }),
    ];
    for (case, make) in cases {
        make();
        let out = bed.inner_run(&[]).output().unwrap();
        refused(&out, "must be a git worktree's .git file");
        let out = run_with(
            bed.provider()
                .env("T3CODE_WORKFLOW_RUN_ID", RUN)
                .env("T3CODE_WORKFLOW_STEP", STEP),
            b"",
        );
        refused(&out, "must be a git worktree's .git file");
        assert!(
            bed.recorded("podman-run.args").is_none(),
            "{case}: podman ran"
        );
        assert!(bed.recorded("sudo.args").is_none(), "{case}: sudo ran");
    }
}

#[test]
fn the_inner_half_runs_only_as_the_agents_user() {
    let bed = Bed::new("not-agent");
    let config = bed.libexec.join("config.json");
    let text = fs::read_to_string(&config).unwrap().replace(
        &format!("\"agent_user\":\"{}\"", me()),
        "\"agent_user\":\"nobody\"",
    );
    fs::write(&config, text).unwrap();
    let out = bed.inner_run(&[]).output().unwrap();
    refused(&out, "runs only as nobody");
    let out = bed.admin(&["inner", "stale"]).output().unwrap();
    refused(&out, "runs only as nobody");
    assert!(bed.recorded("podman-run.args").is_none());
}

#[test]
fn a_config_others_could_change_is_refused() {
    let bed = Bed::new("config");
    let config = bed.libexec.join("config.json");
    fs::set_permissions(&config, fs::Permissions::from_mode(0o666)).unwrap();
    refused(
        &bed.inner_run(&[]).output().unwrap(),
        "writable by no one else",
    );
    fs::set_permissions(&config, fs::Permissions::from_mode(0o644)).unwrap();
    fs::set_permissions(&bed.libexec, fs::Permissions::from_mode(0o777)).unwrap();
    refused(
        &bed.inner_run(&[]).output().unwrap(),
        "writable by no one else",
    );
    fs::set_permissions(&bed.libexec, fs::Permissions::from_mode(0o755)).unwrap();
    let real = bed.root.join("config.json");
    fs::rename(&config, &real).unwrap();
    symlink(&real, &config).unwrap();
    refused(&bed.inner_run(&[]).output().unwrap(), "can't open");
    assert!(bed.recorded("podman-run.args").is_none());
}

#[test]
fn clean_removes_exactly_a_run_s_boxes_through_sudo() {
    let bed = Bed::new("clean");
    let uid = me_uid();
    // dd44 is the same run's, but another caller's: theirs to clean.
    bed.set(
        "podman-ps.json",
        &format!(
            r#"[{{"Id":"aa11","Created":1,"Labels":{{"loop-box.run":"run-41","loop-box.caller":"{uid}"}}}},
            {{"Id":"bb22","Created":1,"Labels":{{"loop-box.run":"run-41x","loop-box.caller":"{uid}"}}}},
            {{"Id":"cc33","Created":1,"Labels":{{"loop-box.run":"run-41","loop-box.step":"s","loop-box.caller":"{uid}"}}}},
            {{"Id":"dd44","Created":1,"Labels":{{"loop-box.run":"run-41","loop-box.caller":"{other}"}}}}]"#,
            other = uid + 1
        ),
    );
    let out = bed.admin(&["clean", RUN]).output().unwrap();
    assert!(out.status.success(), "{}", show(&out));
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        "removed 2 boxes of run \"run-41\"\n"
    );
    let sudo = bed.recorded("sudo.args").unwrap();
    assert_eq!(&sudo[..4], ["-n", "-u", &me(), "--"]);
    assert_eq!(&sudo[5..], ["inner", "clean", RUN]);
    assert_eq!(bed.recorded_text("sudo.env").unwrap(), "PATH\n");
    assert_eq!(
        bed.recorded("podman-rm.args").unwrap(),
        ["rm", "--force", "--time", "10", "--", "aa11", "cc33"]
    );
}

#[test]
fn stale_lists_boxes_over_a_day_old() {
    let bed = Bed::new("stale");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let uid = me_uid();
    // cc33 is old too, but another caller's.
    bed.set(
        "podman-ps.json",
        &format!(
            r#"[{{"Id":"aa11","Created":{old},"State":"running","Labels":{{"loop-box.run":"old","loop-box.step":"s","loop-box.caller":"{uid}"}}}},
                {{"Id":"bb22","Created":{new},"State":"running","Labels":{{"loop-box.run":"new","loop-box.caller":"{uid}"}}}},
                {{"Id":"cc33","Created":{old},"State":"running","Labels":{{"loop-box.run":"old","loop-box.caller":"{other}"}}}}]"#,
            old = now - 25 * 3600,
            new = now - 3600,
            other = uid + 1
        ),
    );
    let out = bed.admin(&["stale"]).output().unwrap();
    assert!(out.status.success(), "{}", show(&out));
    let lines: Vec<serde_json::Value> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0]["id"], "aa11");
    assert_eq!(lines[0]["run"], "old");
    assert_eq!(lines[0]["step"], "s");
}

#[test]
fn the_launcher_waits_for_no_one() {
    // A box that never reads its stdin still exits when its program does.
    let bed = Bed::new("no-stdin");
    bed.set("mode", "run");
    bed.set("script", "exit 7");
    let mut child = bed
        .inner_run(&[])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        // A file, not a pipe: a pipe no one reads could block the box it waits on.
        .stderr(fs::File::create(bed.root.join("no-stdin.stderr")).unwrap())
        .spawn()
        .unwrap();
    let stderr = || fs::read_to_string(bed.root.join("no-stdin.stderr")).unwrap_or_default();
    let started = std::time::Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "still running; stderr: {}",
            stderr()
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    assert_eq!(status.code(), Some(7), "stderr: {}", stderr());
}
