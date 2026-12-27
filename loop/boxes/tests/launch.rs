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
    if bed.proxy().is_none() {
        return;
    }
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
    assert_eq!(podman[image + 1], bed.stub.to_str().unwrap());
    assert_eq!(&podman[image + 2..], AWKWARD);
    // A checkout of its own where the worktree was, the project's objects to read, and its
    // proxy socket: nothing of the worktree, and no other host folder.
    let mounts: Vec<&String> = podman[..image]
        .iter()
        .filter(|a| a.starts_with("--mount"))
        .collect();
    assert_eq!(mounts.len(), 3, "{mounts:?}");
    assert_eq!(
        mounts[0],
        &format!(
            "--mount=type=volume,destination={},U=true",
            bed.worktree.display()
        )
    );
    assert_eq!(
        mounts[1],
        &format!(
            "--mount=type=bind,source={},destination=/run/loop-box/objects,ro=true",
            bed.repo.join(".git/objects").display()
        )
    );
    assert!(mounts[2].ends_with(",destination=/run/loop-box/proxy.sock"));
    // Which checkout to make: where the worktree starts, and the project's repo to push to.
    assert_eq!(
        bed.provider_env("LOOP_BOX_COMMIT").as_deref(),
        Some(bed.commit.as_str())
    );
    assert_eq!(bed.provider_env("LOOP_BOX_BRANCH").as_deref(), Some(BRANCH));
    assert_eq!(bed.provider_env("LOOP_BOX_REPO").as_deref(), Some("o/r"));
    // The box's names for its session, and a placeholder for the token the proxy adds, never in
    // podman's arguments.
    assert_eq!(
        bed.provider_env("GH_TOKEN").as_deref(),
        Some(GH_PLACEHOLDER)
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
            .any(|a| a.contains(GH_PLACEHOLDER) || a.contains(TICKET))
    );
}

#[test]
fn a_signal_reaches_the_provider_and_its_exit_comes_back() {
    let bed = Bed::new("signal");
    if bed.proxy().is_none() {
        return;
    }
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
    let out = run_with(&mut bed.step(), b"");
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
    let out = run_with(bed.step().env("T3CODE_THREAD_ID", not_utf8), b"");
    refused(&out, "T3CODE_THREAD_ID isn't UTF-8");
}

#[test]
fn a_step_outside_a_project_s_worktrees_starts_nothing() {
    let bed = Bed::new("elsewhere");
    let out = run_with(bed.step().current_dir(&bed.root), b"");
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
    let dotted = format!("{}/../proj/wt-1", bed.worktree.parent().unwrap().display());

    for (worktree, why) in [
        (outside.to_str().unwrap(), "isn't a worktree of a project"),
        (dotted.as_str(), "must be an absolute path"),
        ("/w/a,b", "must be an absolute path"),
        (
            bed.worktree.parent().unwrap().to_str().unwrap(),
            "isn't a worktree of a project",
        ),
    ] {
        let out = Command::new(&bed.bin)
            .env("LOOP_BOX_PROXY_TICKET", TICKET)
            .env("SUDO_UID", me_uid().to_string())
            .args(["inner", "run", "claude", RUN, STEP, ROLE, worktree])
            .args([&bed.commit, BRANCH, "--"])
            .output()
            .unwrap();
        refused(&out, why);
    }
    let wt = bed.worktree.to_str().unwrap();
    let c = bed.commit.as_str();
    for (args, why) in [
        (
            vec![
                "inner", "run", "other", RUN, STEP, ROLE, wt, c, BRANCH, "--",
            ],
            "no provider",
        ),
        (
            vec![
                "inner", "run", "claude", "", STEP, ROLE, wt, c, BRANCH, "--",
            ],
            "run must be",
        ),
        (
            vec![
                "inner", "run", "claude", RUN, STEP, ROLE, wt, c, BRANCH, "x",
            ],
            "usage",
        ),
        (
            vec!["inner", "run", "claude", RUN, STEP, ROLE, wt, c, BRANCH],
            "usage",
        ),
        // The forms before checkouts and before roles.
        (
            vec!["inner", "run", "claude", RUN, STEP, ROLE, wt, "--"],
            "usage",
        ),
        (vec!["inner", "run", "claude", RUN, STEP, wt, "--"], "usage"),
        (
            vec![
                "inner", "run", "claude", RUN, STEP, ROLE, wt, "HEAD", BRANCH, "--",
            ],
            "isn't a commit's id",
        ),
        (
            vec!["inner", "run", "claude", RUN, STEP, ROLE, wt, c, "-b", "--"],
            "isn't a branch's name",
        ),
        (
            vec![
                "inner", "run", "claude", RUN, STEP, ROLE, wt, c, "a..b", "--",
            ],
            "isn't a branch's name",
        ),
    ] {
        let out = Command::new(&bed.bin)
            .env("LOOP_BOX_PROXY_TICKET", TICKET)
            .env("SUDO_UID", me_uid().to_string())
            .args(&args)
            .output()
            .unwrap();
        refused(&out, why);
    }
    let out = bed
        .inner_run(&[])
        .env("LOOP_BOX_PROXY_TICKET", "a b")
        .output()
        .unwrap();
    refused(&out, "isn't a token");
    assert!(bed.recorded("podman-run.args").is_none(), "podman ran");
}

#[test]
fn the_inner_half_lends_a_box_only_its_caller_s_objects() {
    // Asked for directly through sudo, the inner half skips the outer half's checks, so it takes
    // its caller from sudo's SUDO_UID, serves only the owner the config names, and lends a box
    // only project objects that caller owns.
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
    // The owner's caller check stays: objects that aren't the caller's aren't lent to a box.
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
    if bed.proxy().is_none() {
        return;
    }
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
        let out = run_with(&mut bed.step(), b"");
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
        [
            "rm",
            "--force",
            "--volumes",
            "--time",
            "10",
            "--",
            "aa11",
            "cc33"
        ]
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
    if bed.proxy().is_none() {
        return;
    }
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

#[test]
fn a_step_with_no_role_or_a_role_with_no_image_starts_no_box() {
    let bed = Bed::new("roles");
    // The outer half refuses before it asks the warden: no credentials for a box that can't start.
    for (role, why) in [
        (None, "with no role (T3CODE_WORKFLOW_ROLE) starts no box"),
        (Some("reviewer"), "names no image for the role \"reviewer\""),
        (Some("dispatch"), "names no image for the role \"dispatch\""),
        (Some("root"), "\"root\" isn't a role"),
        (Some(""), "\"\" isn't a role"),
    ] {
        let mut step = bed.step();
        match role {
            Some(role) => step.env("T3CODE_WORKFLOW_ROLE", role),
            None => step.env_remove("T3CODE_WORKFLOW_ROLE"),
        };
        let out = run_with(&mut step, b"");
        refused(&out, why);
        assert!(!show(&out).contains("warden"), "{}", show(&out));
    }
    assert!(bed.recorded("sudo.args").is_none(), "sudo ran");
    assert!(bed.recorded("provider.args").is_none(), "ran unboxed");
    // The inner half, asked directly, refuses the same, before the proxy sees the ticket.
    let wt = bed.worktree.to_str().unwrap();
    for (role, why) in [
        ("reviewer", "names no image for the role \"reviewer\""),
        ("root", "\"root\" isn't a role"),
    ] {
        let out = Command::new(&bed.bin)
            .env("LOOP_BOX_PROXY_TICKET", TICKET)
            .env("SUDO_UID", me_uid().to_string())
            .args(["inner", "run", "claude", RUN, STEP, role, wt])
            .args([&bed.commit, BRANCH, "--"])
            .output()
            .unwrap();
        refused(&out, why);
    }
    assert!(bed.recorded("podman-run.args").is_none(), "podman ran");
    if let Some(proxy) = &bed.proxy {
        assert!(
            proxy.tickets.lock().unwrap().is_empty(),
            "the proxy was asked"
        );
    }
}

#[test]
fn only_a_dispatcher_s_box_has_its_project_s_lasting_home() {
    const TMPFS: &str = "--tmpfs=/home/box:rw,nosuid,nodev,mode=1777";
    // One bed each: a ticket opens one box.
    let options = |role: &str, homes: bool| {
        let bed = Bed::new("home-mount");
        bed.proxy()?;
        let home = bed.with_homes(&["reviewer", "dispatch", "dispatcher"]);
        fs::create_dir_all(&home).unwrap();
        // Another project's home beside it, which nothing may mount.
        fs::create_dir_all(bed.root.join("homes/o/other/home")).unwrap();
        if !homes {
            bed.edit_config(|config| {
                config.remove("homes");
            });
        }
        let out = bed.inner_run_role(RUN, role, &[]).output().unwrap();
        assert!(out.status.success(), "{role}: {}", show(&out));
        let podman = bed.recorded("podman-run.args").unwrap();
        let image = podman.iter().position(|a| a == IMAGE).unwrap();
        // The box's name is random, and each bed has folders of its own.
        let options: Vec<String> = podman[..image]
            .iter()
            .filter(|a| !a.starts_with("--name="))
            .map(|a| a.replace(bed.root.to_str().unwrap(), "ROOT"))
            .map(|a| a.replace(bed.proxy_dir.to_str().unwrap(), "PROXY"))
            .collect();
        Some(options)
    };
    let Some(builder) = options("builder", false) else {
        return;
    };
    assert_eq!(builder.iter().filter(|a| *a == TMPFS).count(), 1);
    // Every other role's box is the same, option for option, with homes in the config or without.
    for role in ["builder", "reviewer", "dispatch"] {
        assert_eq!(options(role, true).unwrap(), builder, "{role}");
    }
    assert_eq!(options("dispatcher", false).unwrap(), builder);
    // A dispatcher's differs in its home alone.
    let wanted: Vec<String> = builder
        .iter()
        .map(|a| match a.as_str() {
            TMPFS => "--mount=type=bind,source=ROOT/homes/o/r/home,destination=/home/box".into(),
            _ => a.clone(),
        })
        .collect();
    assert_eq!(options("dispatcher", true).unwrap(), wanted);
}

#[test]
fn a_dispatcher_whose_home_isn_t_there_starts_no_box() {
    let bed = Bed::new("home-missing");
    let home = bed.with_homes(&["dispatcher"]);
    let refuses = |why: &str| {
        let out = bed.inner_run_role(RUN, "dispatcher", &[]).output().unwrap();
        refused(&out, why);
        assert!(show(&out).contains("home.sh"), "{}", show(&out));
    };
    refuses("can't resolve");
    let elsewhere = bed.root.join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    fs::create_dir_all(home.parent().unwrap()).unwrap();
    symlink(&elsewhere, &home).unwrap();
    refuses("isn't its own canonical path");
    fs::remove_file(&home).unwrap();
    fs::write(&home, "").unwrap();
    refuses("isn't a folder");
    // Refused before the image is pulled and before the ticket is spent.
    for command in ["podman-image.args", "podman-pull.args", "podman-run.args"] {
        assert!(bed.recorded(command).is_none(), "{command}");
    }
    if let Some(proxy) = &bed.proxy {
        assert!(
            proxy.tickets.lock().unwrap().is_empty(),
            "the proxy was asked"
        );
    }
}

#[test]
fn a_box_reaches_the_proxy_only_through_its_own_socket() {
    let bed = Bed::new("own-socket");
    let Some(proxy) = bed.proxy() else { return };
    let out = bed.inner_run(&[]).output().unwrap();
    assert!(out.status.success(), "{}", show(&out));
    // The proxy was handed the ticket once and made one socket; that socket, and nothing else of
    // the proxy's, is the box's, where the image's relay looks for it.
    assert_eq!(*proxy.tickets.lock().unwrap(), [TICKET]);
    let made = proxy.made.lock().unwrap().clone();
    assert_eq!(made.len(), 1);
    let podman = bed.recorded("podman-run.args").unwrap();
    let image = podman.iter().position(|a| a == IMAGE).unwrap();
    let options = &podman[..image];
    let proxy_dir = bed.proxy_dir.to_str().unwrap();
    let touching: Vec<&String> = options.iter().filter(|o| o.contains(proxy_dir)).collect();
    assert_eq!(
        touching,
        [&format!(
            "--mount=type=bind,source={},destination=/run/loop-box/proxy.sock",
            made[0].display()
        )]
    );
    assert!(options.contains(&"--network=none".to_string()));

    // The ticket is single-use: the same ticket again gets no socket, so no box.
    std::fs::remove_file(bed.record.join("podman-run.args")).unwrap();
    let again = bed.inner_run(&[]).output().unwrap();
    refused(
        &again,
        "the egress proxy refused the box a socket: no such ticket",
    );
    assert!(bed.recorded("podman-run.args").is_none(), "podman ran");
    // No proxy, no box: a box never starts without its socket.
    proxy.answer(Answer::Deny);
    refused(
        &bed.inner_run(&[]).output().unwrap(),
        "the egress proxy refused the box a socket",
    );
    std::fs::remove_file(bed.proxy_dir.join("control.sock")).unwrap();
    refused(
        &bed.inner_run(&[]).output().unwrap(),
        "can't reach the egress proxy",
    );
    assert!(bed.recorded("podman-run.args").is_none(), "podman ran");
}

#[test]
fn another_box_s_socket_is_never_mounted() {
    use std::os::unix::net::UnixListener;
    let bed = Bed::new("other-socket");
    let Some(proxy) = bed.proxy() else { return };
    // Another box's socket, a socket elsewhere, and things that aren't a box's socket.
    let name = |n: u32| format!("box-{n:032x}.sock");
    let other = bed.proxy_dir.join(name(7));
    let _other = UnixListener::bind(&other).unwrap();
    let elsewhere = bed.proxy_dir.join("sub");
    std::fs::create_dir(&elsewhere).unwrap();
    let _elsewhere = UnixListener::bind(elsewhere.join(name(8))).unwrap();
    symlink(&other, bed.proxy_dir.join(name(9))).unwrap();
    std::fs::write(bed.proxy_dir.join(name(10)), "").unwrap();
    let dir = bed.proxy_dir.display();
    for (socket, why) in [
        (
            format!("{dir}/sub/{}", name(8)),
            "beside the proxy's control socket",
        ),
        (
            format!("{dir}/./{}", name(7)),
            "beside the proxy's control socket",
        ),
        (
            format!("{dir}/control.sock"),
            "beside the proxy's control socket",
        ),
        (format!("{dir}/{}", name(9)), "isn't a socket"),
        (format!("{dir}/{}", name(10)), "isn't a socket"),
        (format!("{dir}/{}", name(11)), "No such file"),
        ("relative.sock".into(), "beside the proxy's control socket"),
    ] {
        proxy.answer(Answer::Socket(socket.clone()));
        let out = bed.inner_run(&[]).output().unwrap();
        refused(&out, why);
        assert!(
            bed.recorded("podman-run.args").is_none(),
            "{socket}: podman ran"
        );
    }
    // The proxy's own: what the bed's proxy makes for a ticket is the only socket mounted.
    proxy.answer(Answer::Open);
    let out = bed.inner_run(&[]).output().unwrap();
    assert!(out.status.success(), "{}", show(&out));
    let podman = bed.recorded("podman-run.args").unwrap();
    assert!(!podman.iter().any(|a| a.contains(&name(7))));
}

#[test]
fn the_ticket_never_enters_the_box() {
    let bed = Bed::new("no-ticket");
    let Some(proxy) = bed.proxy() else { return };
    let out = run_with(&mut bed.inner_run(&[]), b"");
    assert!(out.status.success(), "{}", show(&out));
    assert_eq!(*proxy.tickets.lock().unwrap(), [TICKET]);
    // Not in the box's environment, nor podman's, nor podman's arguments.
    let box_env = bed.recorded_text("provider.env").unwrap();
    assert!(!box_env.contains(TICKET), "the box has the ticket");
    assert!(!box_env.contains("TICKET="), "{box_env}");
    let podman_env = bed.recorded_text("podman-run.env").unwrap();
    assert!(!podman_env.contains(TICKET), "podman has the ticket");
    let podman = bed.recorded("podman-run.args").unwrap();
    assert!(
        !podman
            .iter()
            .any(|a| a.contains(TICKET) || a.contains("TICKET"))
    );
    // gh and git's credential helper get a placeholder; the proxy adds the session's token.
    assert_eq!(
        bed.provider_env("GH_TOKEN").as_deref(),
        Some(GH_PLACEHOLDER)
    );
}

#[test]
fn an_image_podman_can_t_get_spends_no_ticket() {
    let bed = Bed::new("no-image");
    bed.set("no-image", "");
    let out = bed.inner_run(&[]).output().unwrap();
    refused(&out, "can't get the image");
    assert_eq!(
        bed.recorded("podman-pull.args").unwrap(),
        ["pull", "--quiet", IMAGE]
    );
    assert!(bed.recorded("podman-run.args").is_none(), "podman ran");
    if let Some(proxy) = &bed.proxy {
        assert!(
            proxy.tickets.lock().unwrap().is_empty(),
            "the ticket was spent"
        );
    }
}

#[test]
fn a_box_starts_from_a_folder_the_agents_user_can_t_enter() {
    let bed = Bed::new("shut");
    let shut = Shut::new(&bed.root);
    // The stand-in, like rootless podman, can't work in the shut folder.
    let mut exists = Command::new(bed.root.join("fakes/podman"));
    exists.args(["image", "exists", IMAGE]);
    let out = run_with(shut.start_in(&mut exists), b"");
    assert_eq!(out.status.code(), Some(1), "{}", show(&out));
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("cannot chdir to"),
        "{}",
        show(&out)
    );
    let worked_in_root = |command: &str| {
        let cwd = bed.recorded_text(&format!("podman-{command}.cwd"));
        assert_eq!(cwd.as_deref(), Some("/\n"), "podman {command}");
    };
    // As sudo leaves it, the inner half works in the caller's folder; every podman it starts
    // works in `/`. Clean's and stale's first.
    let uid = me_uid();
    bed.set(
        "podman-ps.json",
        &format!(
            r#"[{{"Id":"aa11","Created":1,"Labels":{{"loop-box.run":"{RUN}","loop-box.caller":"{uid}"}}}}]"#
        ),
    );
    for args in [&["inner", "clean", RUN][..], &["inner", "stale"]] {
        let out = run_with(
            shut.start_in(bed.admin(args).env("SUDO_UID", uid.to_string())),
            b"",
        );
        assert!(out.status.success(), "{args:?}: {}", show(&out));
    }
    worked_in_root("ps");
    worked_in_root("rm");
    // Then a box, with the image podman has.
    if bed.proxy().is_none() {
        return;
    }
    let out = run_with(shut.start_in(&mut bed.inner_run(&[])), b"in");
    assert_eq!(out.status.code(), Some(0), "{}", show(&out));
    assert_eq!(out.stdout, b"in");
    assert!(bed.recorded("podman-pull.args").is_none(), "podman pulled");
    worked_in_root("image");
    worked_in_root("run");
}

#[test]
fn a_podman_that_fails_isn_t_taken_for_a_missing_image() {
    for code in ["1", "125"] {
        let bed = Bed::new("podman-fails");
        bed.set("podman-fails", code);
        let out = bed.inner_run(&[]).output().unwrap();
        refused(
            &out,
            &format!(
                "can't tell whether podman has the image {IMAGE}: podman image exists failed: \
                 exit status: {code}: fake podman: storage is broken"
            ),
        );
        assert_eq!(
            bed.recorded("podman-image.args").unwrap(),
            ["--log-level=error", "image", "exists", IMAGE]
        );
        assert!(bed.recorded("podman-pull.args").is_none(), "podman pulled");
        assert!(bed.recorded("podman-run.args").is_none(), "podman ran");
        if let Some(proxy) = &bed.proxy {
            assert!(
                proxy.tickets.lock().unwrap().is_empty(),
                "the ticket was spent"
            );
        }
    }
}

#[test]
fn a_step_gets_a_checkout_only_of_the_project_s_own_repository() {
    let bed = Bed::new("other-repo");
    // A worktree in the project's folder, but of another repository.
    let other = bed.root.join("other");
    fs::create_dir(&other).unwrap();
    fs::write(other.join("f"), "other").unwrap();
    git(&other, &["init", "--quiet"]);
    git(&other, &["add", "f"]);
    git(&other, &["commit", "--quiet", "-m", "other"]);
    let elsewhere = bed.worktree.with_file_name("wt-2");
    git(
        &other,
        &["worktree", "add", "--quiet", elsewhere.to_str().unwrap()],
    );
    let out = run_with(bed.step().current_dir(&elsewhere), b"");
    refused(&out, "not the project's checkout");
    assert!(!show(&out).contains("warden"), "{}", show(&out));
    // The caller's git settings can't point the launcher at another repository: it reads the
    // project's worktree as it is, and goes on to ask the warden.
    let out = run_with(
        bed.step()
            .env("GIT_DIR", other.join(".git"))
            .env("GIT_COMMON_DIR", other.join(".git"))
            .env("GIT_CONFIG_PARAMETERS", "'core.bare'='true'"),
        b"",
    );
    refused(&out, "can't reach the warden");
    assert!(bed.recorded("sudo.args").is_none(), "sudo ran");
}

#[test]
fn the_inner_half_lends_only_the_caller_s_own_objects() {
    let bed = Bed::new("objects");
    // Through a link: the checkout named by a path that isn't its own.
    let link = bed.root.join("repo-link");
    symlink(&bed.repo, &link).unwrap();
    bed.edit_config(|config| {
        config["projects"][0]["checkout"] = link.to_str().unwrap().into();
    });
    refused(
        &bed.inner_run(&[]).output().unwrap(),
        "isn't its own canonical path",
    );
    // A checkout that isn't a repository.
    bed.edit_config(|config| {
        config["projects"][0]["checkout"] = bed.root.join("libexec").to_str().unwrap().into();
    });
    refused(&bed.inner_run(&[]).output().unwrap(), "can't resolve");
    assert!(bed.recorded("podman-run.args").is_none(), "podman ran");
}

#[test]
fn the_launcher_reads_a_branch_or_a_detached_head_from_the_worktree() {
    let bed = Bed::new("start");
    let home = owner_home(&bed);
    let start = loop_box::checkout::start_of(&bed.worktree, &home, None).unwrap();
    assert_eq!(start.commit, bed.commit);
    assert_eq!(start.branch.as_deref(), Some(BRANCH));
    assert_eq!(
        start.common_dir.canonicalize().unwrap(),
        bed.repo.join(".git").canonicalize().unwrap()
    );
    git(&bed.worktree, &["checkout", "--quiet", "--detach"]);
    let detached = loop_box::checkout::start_of(&bed.worktree, &home, None).unwrap();
    assert_eq!(detached.commit, bed.commit);
    assert_eq!(detached.branch, None);
}

#[test]
fn the_launcher_refuses_a_project_its_box_s_checkout_can_t_carry_whole() {
    let bed = Bed::new("whole");
    let home = owner_home(&bed);
    // Submodules: their objects and checkouts aren't the project's own. The commit's
    // `.gitmodules` counts, not the worktree's.
    let modules = bed.worktree.join(".gitmodules");
    std::fs::write(&modules, "").unwrap();
    assert!(loop_box::checkout::start_of(&bed.worktree, &home, None).is_ok());
    git(&bed.worktree, &["add", ".gitmodules"]);
    git(&bed.worktree, &["commit", "--quiet", "-m", "modules"]);
    std::fs::remove_file(&modules).unwrap();
    let e = loop_box::checkout::start_of(&bed.worktree, &home, None).unwrap_err();
    assert!(e.contains("submodules"), "{e}");
    // A submodule's entry with no `.gitmodules` is one too.
    git(&bed.worktree, &["rm", "--quiet", "--cached", ".gitmodules"]);
    let gitlink = format!("160000,{},sub", bed.commit);
    git(
        &bed.worktree,
        &["update-index", "--add", "--cacheinfo", &gitlink],
    );
    git(&bed.worktree, &["commit", "--quiet", "-m", "gitlink"]);
    let e = loop_box::checkout::start_of(&bed.worktree, &home, None).unwrap_err();
    assert!(e.contains("submodules"), "{e}");
    // A replacement (`refs/replace`) the box wouldn't have hides nothing: the launcher reads the
    // commit itself, as the box will.
    let tree = git(
        &bed.worktree,
        &["rev-parse", &format!("{}^{{tree}}", bed.commit)],
    );
    let plain = git(&bed.worktree, &["commit-tree", &tree, "-m", "plain"]);
    git(&bed.worktree, &["replace", "HEAD", &plain]);
    let e = loop_box::checkout::start_of(&bed.worktree, &home, None).unwrap_err();
    assert!(e.contains("submodules"), "{e}");
    git(
        &bed.worktree,
        &["replace", "-d", &git(&bed.worktree, &["rev-parse", "HEAD"])],
    );
    git(&bed.worktree, &["rm", "--quiet", "--cached", "sub"]);
    git(&bed.worktree, &["commit", "--quiet", "-m", "no gitlink"]);
    assert!(loop_box::checkout::start_of(&bed.worktree, &home, None).is_ok());
    // Files kept in Git LFS: the box would hold only their pointers.
    std::fs::create_dir(bed.worktree.join("assets")).unwrap();
    std::fs::write(
        bed.worktree.join("assets/.gitattributes"),
        "*.bin filter=lfs diff=lfs merge=lfs -text\n",
    )
    .unwrap();
    std::fs::write(bed.worktree.join("assets/a.bin"), "a\n").unwrap();
    git(&bed.worktree, &["add", "assets"]);
    git(&bed.worktree, &["commit", "--quiet", "-m", "lfs"]);
    // The commit's attributes count, not the worktree's.
    std::fs::remove_file(bed.worktree.join("assets/.gitattributes")).unwrap();
    let e = loop_box::checkout::start_of(&bed.worktree, &home, None).unwrap_err();
    assert!(e.contains("Git LFS"), "{e}");
    // A shallow clone: its history ends where the clone cut it.
    git(
        &bed.repo,
        &["commit", "--quiet", "--allow-empty", "-m", "two"],
    );
    let shallow = bed.repo.with_file_name("shallow");
    let from = format!("file://{}", bed.repo.display());
    git(
        bed.repo.parent().unwrap(),
        &[
            "clone",
            "--quiet",
            "--depth",
            "1",
            &from,
            shallow.to_str().unwrap(),
        ],
    );
    let e = loop_box::checkout::start_of(&shallow, &home, None).unwrap_err();
    assert!(e.contains("shallow"), "{e}");
    // A partial clone: its missing objects would come from its promisor remote on demand.
    git(&bed.repo, &["config", "uploadpack.allowFilter", "true"]);
    let partial = bed.repo.with_file_name("partial");
    git(
        bed.repo.parent().unwrap(),
        &[
            "clone",
            "--quiet",
            "--filter=blob:none",
            &from,
            partial.to_str().unwrap(),
        ],
    );
    let e = loop_box::checkout::start_of(&partial, &home, None).unwrap_err();
    assert!(e.contains("partial clone"), "{e}");
    // A repository that borrows another's objects: the box would see only its own.
    let shared = bed.repo.with_file_name("shared");
    git(
        bed.repo.parent().unwrap(),
        &[
            "clone",
            "--quiet",
            "--shared",
            &bed.repo.display().to_string(),
            shared.to_str().unwrap(),
        ],
    );
    let e = loop_box::checkout::start_of(&shared, &home, None).unwrap_err();
    assert!(e.contains("borrows objects"), "{e}");
    // An alternate named with spaces alone is one too: git doesn't trim the name, and reads the
    // store of that name beside its own.
    std::fs::create_dir(shared.join(".git/objects/ ")).unwrap();
    std::fs::write(shared.join(".git/objects/info/alternates"), " \n").unwrap();
    let e = loop_box::checkout::start_of(&shared, &home, None).unwrap_err();
    assert!(e.contains("borrows objects"), "{e}");
}

#[test]
fn the_launcher_reads_the_repository_s_own_promisors_grafts_and_attributes() {
    let bed = Bed::new("repo-state");
    let home = owner_home(&bed);
    let config_home = bed.root.join("owner-config");
    let start = || loop_box::checkout::start_of(&bed.worktree, &home, None);
    let start_with_config_home =
        || loop_box::checkout::start_of(&bed.worktree, &home, Some(&config_home));
    // A file the attributes below may put in Git LFS.
    std::fs::write(bed.worktree.join("data.bin"), "data\n").unwrap();
    git(&bed.worktree, &["add", "data.bin"]);
    git(&bed.worktree, &["commit", "--quiet", "-m", "data"]);
    let info = bed.repo.join(".git/info");
    std::fs::create_dir_all(&info).unwrap();
    // A promisor set false is no partial clone; set true, it is.
    git(&bed.repo, &["config", "remote.origin.promisor", "false"]);
    assert!(start().is_ok());
    git(&bed.repo, &["config", "remote.origin.promisor", "true"]);
    let e = start().unwrap_err();
    assert!(e.contains("partial clone"), "{e}");
    git(&bed.repo, &["config", "--unset", "remote.origin.promisor"]);
    // `extensions.partialClone` set at all, even to nothing, is one too.
    git(&bed.repo, &["config", "extensions.partialClone", ""]);
    let e = start().unwrap_err();
    assert!(e.contains("partial clone"), "{e}");
    git(&bed.repo, &["config", "--unset", "extensions.partialClone"]);
    // Grafts: the owner's git would see another history than the box's checkout.
    std::fs::write(info.join("grafts"), format!("{}\n", bed.commit)).unwrap();
    let e = start().unwrap_err();
    assert!(e.contains("grafts"), "{e}");
    std::fs::remove_file(info.join("grafts")).unwrap();
    // Git LFS by the repository's own attributes, which the box's checkout doesn't have.
    std::fs::write(info.join("attributes"), "*.bin filter=lfs\n").unwrap();
    let e = start().unwrap_err();
    assert!(e.contains("Git LFS"), "{e}");
    std::fs::remove_file(info.join("attributes")).unwrap();
    // Git LFS's own store, whichever attributes filled it.
    std::fs::create_dir_all(bed.repo.join(".git/lfs/objects")).unwrap();
    let e = start().unwrap_err();
    assert!(e.contains("lfs folder"), "{e}");
    std::fs::remove_dir_all(bed.repo.join(".git/lfs")).unwrap();
    // Only a set attribute counts, not a comment or another filter's name.
    std::fs::write(
        info.join("attributes"),
        "# filter=lfs isn't used here\n*.bin filter=lfs-off\n",
    )
    .unwrap();
    assert!(start().is_ok());
    std::fs::remove_file(info.join("attributes")).unwrap();
    assert!(start().is_ok());
    // Git LFS by the owner's own attributes, which the box's checkout doesn't have either: the
    // default file in the owner's home, and one the owner's git config names.
    let own = home.join(".config/git/attributes");
    std::fs::create_dir_all(own.parent().unwrap()).unwrap();
    std::fs::write(&own, "*.bin filter=lfs\n").unwrap();
    let e = start().unwrap_err();
    assert!(e.contains("Git LFS"), "{e}");
    std::fs::rename(&own, home.join("elsewhere")).unwrap();
    assert!(start().is_ok());
    std::fs::write(
        home.join(".gitconfig"),
        format!(
            "[core]\n\tattributesFile = {}\n",
            home.join("elsewhere").display()
        ),
    )
    .unwrap();
    let e = start().unwrap_err();
    assert!(e.contains("Git LFS"), "{e}");
    std::fs::remove_file(home.join(".gitconfig")).unwrap();
    // And by the attributes in the owner's own config folder, if it isn't the default.
    std::fs::create_dir_all(config_home.join("git")).unwrap();
    std::fs::write(config_home.join("git/attributes"), "*.bin filter=lfs\n").unwrap();
    assert!(start().is_ok());
    let e = start_with_config_home().unwrap_err();
    assert!(e.contains("Git LFS"), "{e}");
}

/// An empty home for the owner's git, whose config and attributes a test may fill.
fn owner_home(bed: &Bed) -> std::path::PathBuf {
    let home = bed.root.join("owner-home");
    std::fs::create_dir_all(&home).unwrap();
    home
}
