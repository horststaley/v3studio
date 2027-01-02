//! The box image: its git credential helper here, and the image itself built and looked into
//! with podman. Building it downloads Claude Code, Codex, Node and Rust, so it runs only where
//! LOOP_BOX_IMAGE is set (Fork CI's Loop Box job sets it), and skips otherwise.

mod common;

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{TEST_LIMIT, git, run_within, skip, watch};

/// The longest one image's build may take, and one look into it.
const BUILD_LIMIT: Duration = Duration::from_secs(12 * 60);
const RUN_LIMIT: Duration = Duration::from_secs(120);
/// Longer than `box-browser selftest` gives itself, five minutes.
const SELFTEST_LIMIT: Duration = Duration::from_secs(6 * 60);
/// The longest the whole image test may take: both roles' builds, the builder's browser image's,
/// and their looks, inside the Loop Box job's 60 minutes.
const IMAGE_TEST_LIMIT: Duration = Duration::from_secs(50 * 60);

const HELPER: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/image/git-credential-loop");

fn helper(arg: &str, input: &str, token: Option<&str>) -> Output {
    let mut command = Command::new("sh");
    command
        .arg(HELPER)
        .arg(arg)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(token) = token {
        command.env("GH_TOKEN", token);
    }
    let mut child = command.spawn().unwrap();
    // `store` and `erase` exit without reading what git sends, so the pipe may close first.
    let written = child.stdin.take().unwrap().write_all(input.as_bytes());
    if let Err(e) = written {
        assert_eq!(e.kind(), std::io::ErrorKind::BrokenPipe, "{e}");
    }
    child.wait_with_output().unwrap()
}

#[test]
fn the_credential_helper_gives_the_session_s_token_to_github_s_route_alone() {
    let _watch = watch(TEST_LIMIT, None);
    let asked = "protocol=http\nhost=github.localhost\npath=o/r.git\n\n";
    let out = helper("get", asked, Some("ghs_0123456789abcdef"));
    assert!(out.status.success());
    assert_eq!(
        String::from_utf8(out.stdout).unwrap(),
        "username=x-access-token\npassword=ghs_0123456789abcdef\n"
    );
    // GitHub's stateless shape, `ghs_<app>_<JWT>`, made up here.
    let stateless = "ghs_42_eyJhbGciOiJSUzI1NiJ9.eyJmYWtlIjp7fX0.c2lnbmVk-_c2ln";
    let out = helper("get", asked, Some(stateless));
    assert_eq!(
        String::from_utf8(out.stdout).unwrap(),
        format!("username=x-access-token\npassword={stateless}\n")
    );
    for (input, token) in [
        // Another host or route, another protocol, GitHub's own host, which no box reaches but
        // through the route, or a host that only starts like the route's.
        (
            "protocol=http\nhost=evil.example\n\n",
            "ghs_0123456789abcdef",
        ),
        (
            "protocol=https\nhost=github.localhost\n\n",
            "ghs_0123456789abcdef",
        ),
        (
            "protocol=https\nhost=github.com\n\n",
            "ghs_0123456789abcdef",
        ),
        ("protocol=http\nhost=github.com\n\n", "ghs_0123456789abcdef"),
        (
            "protocol=http\nhost=github.localhost.evil.example\n\n",
            "ghs_0123456789abcdef",
        ),
        (
            "protocol=http\nhost=npm.loop.internal\n\n",
            "ghs_0123456789abcdef",
        ),
        (
            "protocol=http\nhost=github.localhost:8080\n\n",
            "ghs_0123456789abcdef",
        ),
        (
            "protocol=http\nhost=api.github.localhost\n\n",
            "ghs_0123456789abcdef",
        ),
        (
            "protocol=http\nhost=github.loop.internal\n\n",
            "ghs_0123456789abcdef",
        ),
        // A token that would add a line to the answer, or none.
        (asked, "ghs_x\npassword=other"),
        (asked, "ghs_x\rpassword=other"),
        (asked, "ghs_x password=other"),
        (asked, ""),
    ] {
        let out = helper("get", input, Some(token));
        assert!(out.status.success());
        assert!(
            out.stdout.is_empty(),
            "{input:?}: {:?}",
            String::from_utf8_lossy(&out.stdout)
        );
    }
    assert!(helper("get", asked, None).stdout.is_empty());
    // It stores and erases nothing.
    for op in ["store", "erase"] {
        let out = helper(
            op,
            "protocol=http\nhost=github.localhost\npassword=x\n\n",
            Some("ghs_y"),
        );
        assert!(out.status.success() && out.stdout.is_empty());
    }
}

#[test]
fn the_pins_name_a_version_and_a_digest_for_each_download() {
    let _watch = watch(TEST_LIMIT, None);
    let pins = pins();
    for (version, digest, len) in [
        ("CLAUDE_CODE_VERSION", "CLAUDE_CODE_SHA512", 128),
        ("CODEX_VERSION", "CODEX_SHA512", 128),
        ("NODE_VERSION", "NODE_SHA256", 64),
        ("GH_VERSION", "GH_SHA256", 64),
        ("RUST_VERSION", "RUST_SHA256", 64),
    ] {
        let v = &pins[version];
        assert!(
            !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit() || b == b'.'),
            "{version}"
        );
        let d = &pins[digest];
        assert_eq!(d.len(), len, "{digest}");
        assert!(
            d.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
            "{digest}"
        );
    }
    let containerfile = std::fs::read_to_string(image_dir().join("Containerfile")).unwrap();
    // Every download is checked against a pinned digest, on the next line, before it is used;
    // and nothing that would download more on its own (rustup, an npm install) runs.
    let lines: Vec<&str> = containerfile.lines().map(str::trim).collect();
    let mut fetched = 0;
    for (i, line) in lines.iter().enumerate() {
        let Some(rest) = line.strip_prefix("fetch ") else {
            continue;
        };
        fetched += 1;
        let file = rest.split_whitespace().next().unwrap();
        let next = lines[i + 1];
        assert!(
            next.starts_with("echo \"${")
                && next.contains(&format!("}}  {file}\""))
                && (next.contains("| sha256sum -c -") || next.contains("| sha512sum -c -")),
            "{file} isn't checked: {next}"
        );
    }
    assert_eq!(fetched, 5);
    for never in ["rustup", "npm install", "npm i ", "curl ", "wget ", "pip "] {
        let uses = lines
            .iter()
            .filter(|l| !l.starts_with('#') && l.contains(never))
            .count();
        let allowed = usize::from(never == "curl ");
        assert_eq!(uses, allowed, "{never}");
    }
    let base = containerfile
        .lines()
        .find_map(|l| l.strip_prefix("ARG BASE="))
        .unwrap();
    let digest = base.split_once("@sha256:").unwrap().1;
    assert_eq!(digest.len(), 64, "the base image is pinned by digest");
    // The Node the image carries is the one the repo asks for.
    let package =
        std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../package.json"));
    if let Ok(package) = package {
        let engines: serde_json::Value = serde_json::from_str(&package).unwrap();
        assert_eq!(engines["engines"]["node"], pins["NODE_VERSION"]);
    }
}

#[test]
fn each_role_s_settings_are_claude_code_settings() {
    let _watch = watch(TEST_LIMIT, None);
    for role in ["builder", "reviewer"] {
        let dir = image_dir().join("roles").join(role);
        let settings: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("managed-settings.json")).unwrap(),
        )
        .unwrap();
        let deny = settings["permissions"]["deny"].as_array().unwrap();
        assert!(deny.iter().any(|d| d == "Bash(gh pr merge:*)"), "{role}");
        let skills: Vec<_> = std::fs::read_dir(dir.join("skills"))
            .unwrap()
            .flatten()
            .collect();
        assert!(!skills.is_empty(), "{role} has no skill");
        for skill in skills {
            let text = std::fs::read_to_string(skill.path().join("SKILL.md")).unwrap();
            let name = skill.file_name();
            assert!(
                text.starts_with(&format!("---\nname: {}\n", name.to_str().unwrap())),
                "{role}: {name:?}"
            );
        }
    }
    // A builder pushes its own branch, never with force in any of git's forms, wherever on the
    // line they come.
    let builder =
        std::fs::read_to_string(image_dir().join("roles/builder/managed-settings.json")).unwrap();
    for denied in [
        "Bash(git push --force:*)",
        "Bash(git push --force-with-lease:*)",
        "Bash(git push --force-if-includes:*)",
        "Bash(git push -f:*)",
        "Bash(git push * --force*)",
        "Bash(git push * -f*)",
        "Bash(git push * +*)",
    ] {
        assert!(builder.contains(denied), "the builder may {denied}");
    }
    let reviewer =
        std::fs::read_to_string(image_dir().join("roles/reviewer/managed-settings.json")).unwrap();
    for denied in ["\"Edit\"", "\"Write\"", "\"Bash(git push:*)\""] {
        assert!(reviewer.contains(denied), "the reviewer may {denied}");
    }
}

#[test]
fn the_browser_image_pins_each_download_and_installs_from_the_snapshot_alone() {
    let _watch = watch(TEST_LIMIT, None);
    let pins = browser_pins();
    for (version, digest, len) in [
        ("PLAYWRIGHT_VERSION", "PLAYWRIGHT_SHA512", 128),
        ("CHROME_VERSION", "CHROME_SHA256", 64),
    ] {
        let v = &pins[version];
        assert!(
            !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit() || b == b'.'),
            "{version}"
        );
        let d = &pins[digest];
        assert_eq!(d.len(), len, "{digest}");
        assert!(
            d.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
            "{digest}"
        );
    }
    let snapshot = pins["UBUNTU_SNAPSHOT"].as_bytes();
    assert!(
        snapshot.len() == 16
            && snapshot[8] == b'T'
            && snapshot[15] == b'Z'
            && snapshot[..8]
                .iter()
                .chain(&snapshot[9..15])
                .all(u8::is_ascii_digit),
        "UBUNTU_SNAPSHOT"
    );

    let containerfile = std::fs::read_to_string(image_dir().join("browser/Containerfile")).unwrap();
    let lines: Vec<&str> = containerfile.lines().map(str::trim).collect();
    let mut fetched = 0;
    for (i, line) in lines.iter().enumerate() {
        let Some(rest) = line.strip_prefix("fetch ") else {
            continue;
        };
        fetched += 1;
        let file = rest.split_whitespace().next().unwrap();
        let next = lines[i + 1];
        assert!(
            next.starts_with("echo \"${")
                && next.contains(&format!("}}  {file}\""))
                && (next.contains("| sha256sum -c -") || next.contains("| sha512sum -c -")),
            "{file} isn't checked: {next}"
        );
    }
    assert_eq!(fetched, 2);
    for never in [
        "npm install",
        "npm i ",
        "npx ",
        "playwright install",
        "curl ",
        "wget ",
        "pip ",
    ] {
        let uses = lines
            .iter()
            .filter(|l| !l.starts_with('#') && l.contains(never))
            .count();
        assert_eq!(uses, usize::from(never == "curl "), "{never}");
    }
    // apt reads the pinned snapshot and nothing else: the base's sources are removed first.
    assert!(containerfile.contains("rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*;"));
    assert!(
        containerfile.contains("\"URIs: https://snapshot.ubuntu.com/ubuntu/${UBUNTU_SNAPSHOT}\"")
    );
    assert_eq!(containerfile.matches("URIs:").count(), 1);
    // The box image's proxy variables name its relay, which isn't there at build time: both steps
    // that download unset them, and apt fails on an index it can't fetch.
    assert_eq!(
        containerfile
            .matches("unset HTTPS_PROXY HTTP_PROXY https_proxy http_proxy;")
            .count(),
        2
    );
    assert_eq!(containerfile.matches("apt-get update").count(), 1);
    assert!(containerfile.contains("apt-get update --error-on=any;"));

    let skill = image_dir().join("browser/skills/box-browser/SKILL.md");
    let text = std::fs::read_to_string(skill).unwrap();
    assert!(text.starts_with("---\nname: box-browser\n"), "{text}");
}

#[test]
fn every_image_waits_out_a_short_outage_of_ubuntu_s_archive() {
    let _watch = watch(TEST_LIMIT, None);
    for file in [
        "browser/Containerfile",
        "dispatcher/Containerfile",
        "packages/add-packages",
    ] {
        let text = std::fs::read_to_string(image_dir().join(file)).unwrap();
        let settings = text
            .find(r#"'Acquire::Retries "14";' 'Acquire::https::Timeout "5";'"#)
            .unwrap_or_else(|| panic!("{file} keeps apt's own patience"));
        let first = text.find("    apt-get update").unwrap();
        assert!(settings < first, "{file} sets it too late");
    }
}

fn browser_pins() -> BTreeMap<String, String> {
    std::fs::read_to_string(image_dir().join("browser/pins"))
        .unwrap()
        .lines()
        .filter(|l| !l.starts_with('#') && !l.trim().is_empty())
        .map(|l| {
            let (k, v) = l.split_once('=').unwrap();
            (k.to_owned(), v.to_owned())
        })
        .collect()
}

fn image_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("image")
}

fn pins() -> BTreeMap<String, String> {
    std::fs::read_to_string(image_dir().join("pins"))
        .unwrap()
        .lines()
        .filter(|l| !l.starts_with('#') && !l.trim().is_empty())
        .map(|l| {
            let (k, v) = l.split_once('=').unwrap();
            (k.to_owned(), v.to_owned())
        })
        .collect()
}

fn podman() -> Option<PathBuf> {
    if std::env::var_os("LOOP_BOX_IMAGE").is_none() {
        skip("LOOP_BOX_IMAGE isn't set, so the image isn't built here");
        return None;
    }
    // Missing altogether: a skip, not a failure to start it.
    if Command::new("podman").arg("--version").output().is_err() {
        skip("there's no podman here");
        return None;
    }
    let out = run_within(
        Command::new("podman").args(["info", "--format", "{{.Host.Security.Rootless}}"]),
        b"",
        RUN_LIMIT,
    );
    let works = out.status.success() && out.stdout.starts_with(b"true");
    if !works {
        skip("rootless podman can't run here");
        return None;
    }
    Some(PathBuf::from("podman"))
}

fn sh(podman: &Path, image: &str, extra: &[&str], script: &str) -> Output {
    let mut command = Command::new(podman);
    command
        .args([
            "run",
            "--rm",
            "--network=none",
            "--read-only",
            "--user=1000:1000",
        ])
        .args(["--cap-drop=all", "--security-opt=no-new-privileges"])
        .args(extra)
        .args(["--entrypoint=/bin/sh", image, "-c", script]);
    run_within(&mut command, b"", RUN_LIMIT)
}

fn text(out: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

#[test]
fn builds_each_role_s_image_with_its_pins_and_walls() {
    let _watch = watch(IMAGE_TEST_LIMIT, None);
    let Some(podman) = podman() else { return };
    let pins = pins();
    let mut tags = Vec::new();
    for role in ["builder", "reviewer"] {
        let tag = format!("localhost/loop-box-test:{role}-{}", std::process::id());
        let built = run_within(
            Command::new(&podman)
                .current_dir(env!("CARGO_MANIFEST_DIR"))
                .args(["build", "--pull=missing", "--build-arg"])
                .arg(format!("ROLE={role}"))
                .args(["-f", "image/Containerfile", "-t", &tag, "."]),
            b"",
            BUILD_LIMIT,
        );
        assert!(
            built.status.success(),
            "building the {role} image failed: {}",
            common::show(&built)
        );

        // The pinned versions, and the role's files, root's and closed to the agent.
        let out = sh(
            &podman,
            &tag,
            &[],
            "claude --version; codex --version; node --version; \
             cat /etc/loop-box-role; cat /etc/claude-code/managed-settings.json; \
             stat -c '%u %a %n' /etc/claude-code/managed-settings.json /etc/claude-code/CLAUDE.md \
               /etc/claude-code/.claude/skills /usr/local/bin/claude /usr/local/lib/codex/bin/codex \
               /usr/local/libexec/loop-box/relay /usr/local/libexec/loop-box/git-credential-loop /etc/gitconfig \
               /usr/local/etc/npmrc /.cargo /.cargo/config.toml; \
             echo \"proxy=$HTTPS_PROXY\"; echo \"model=$ANTHROPIC_BASE_URL\"",
        );
        let said = text(&out);
        assert!(out.status.success(), "{said}");
        assert!(said.contains(&pins["CLAUDE_CODE_VERSION"]), "{said}");
        assert!(said.contains(&pins["CODEX_VERSION"]), "{said}");
        assert!(
            said.contains(&format!("v{}", pins["NODE_VERSION"])),
            "{said}"
        );
        assert!(said.contains(&format!("{role}\n")), "{said}");
        let settings = std::fs::read_to_string(
            image_dir()
                .join("roles")
                .join(role)
                .join("managed-settings.json"),
        )
        .unwrap();
        assert!(said.contains(settings.trim()), "{said}");
        for line in said.lines().filter(|l| l.contains(" /")) {
            let mut parts = line.split(' ');
            let (uid, mode) = (parts.next().unwrap(), parts.next().unwrap());
            assert_eq!(uid, "0", "{line}");
            let bits = u32::from_str_radix(mode, 8).unwrap();
            assert_eq!(bits & 0o022, 0, "{line}");
        }
        assert!(said.contains("proxy=http://127.0.0.1:3128"), "{said}");
        assert!(
            said.contains("model=http://anthropic.loop.internal\n"),
            "{said}"
        );

        // Even with the root writable, the agent's user can't change the role's rules or tools.
        let mut out = Command::new(&podman);
        out.args([
            "run",
            "--rm",
            "--network=none",
            "--user=1000:1000",
            "--entrypoint=/bin/sh",
            &tag,
            "-c",
        ])
        .arg(
            "for f in /etc/claude-code/managed-settings.json /etc/claude-code/CLAUDE.md \
                   /etc/claude-code/.claude/skills/new /usr/local/bin/claude /etc/gitconfig \
                   /usr/local/etc/npmrc /.cargo/config.toml /.cargo/new \
                   /usr/local/libexec/loop-box/relay; do \
                   if (echo x >> \"$f\") 2>/dev/null; then echo \"wrote $f\"; fi; done; \
                 if mkdir /etc/claude-code/managed-settings.d 2>/dev/null; then echo made; fi",
        );
        let out = run_within(&mut out, b"", RUN_LIMIT);
        assert!(out.status.success(), "{}", text(&out));
        assert!(out.stdout.is_empty(), "{}", text(&out));

        // git names GitHub's route for GitHub, and the helper gives the session's token to that
        // route alone; npm names its route for the registry.
        let out = sh(
            &podman,
            &tag,
            &[
                "--env=GH_TOKEN=ghs_imagetest0123",
                "--tmpfs=/home/box:rw,mode=1777",
                "--env=HOME=/home/box",
            ],
            "git ls-remote --get-url https://github.com/o/r.git; \
             printf 'protocol=http\\nhost=github.localhost\\n\\n' | git credential fill; \
             printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 git credential fill; \
             npm config get registry; echo end",
        );
        let said = text(&out);
        assert!(said.contains("http://github.localhost/o/r.git\n"), "{said}");
        assert!(said.contains("password=ghs_imagetest0123\n"), "{said}");
        assert_eq!(said.matches("password=").count(), 1, "{said}");
        assert!(said.contains("\nhttp://npm.loop.internal/\n"), "{said}");

        // The relay is the entrypoint: the program's exit code comes through it.
        let out = run_within(
            Command::new(&podman)
                .args([
                    "run",
                    "--rm",
                    "--network=none",
                    "--read-only",
                    "--user=1000:1000",
                    &tag,
                ])
                .args(["sh", "-c", "exit 3"]),
            b"",
            RUN_LIMIT,
        );
        assert_eq!(out.status.code(), Some(3), "{}", text(&out));

        a_box_commits_in_its_own_checkout(&podman, &tag, role);
        if role == "builder" {
            the_browser_image_pictures_a_local_page_in_a_box(&podman, &tag);
            tags.push(the_dispatcher_image_keeps_what_it_installs(&podman, &tag));
        }
        if role == "reviewer" {
            a_fireworks_reviewer_reviews_through_its_route(&podman, &tag);
        }
        tags.push(tag);
    }
    a_project_s_own_image_file_is_built_on_each(&podman, &tags);
    run_within(
        Command::new(&podman).args(["rmi", "--force"]).args(&tags),
        b"",
        RUN_LIMIT,
    );
}

/// `packages.sh file` on each role's image, by its digest as a workspace names it.
fn a_project_s_own_image_file_is_built_on_each(podman: &Path, tags: &[String]) {
    let mut script = Command::new("tests/image-file.sh");
    script.current_dir(env!("CARGO_MANIFEST_DIR"));
    for tag in tags {
        let out = run_within(
            Command::new(podman).args(["image", "inspect", "--format={{.Digest}}", tag]),
            b"",
            RUN_LIMIT,
        );
        let digest = String::from_utf8(out.stdout).unwrap();
        script.arg(format!("localhost/loop-box-test@{}", digest.trim()));
    }
    let out = run_within(&mut script, b"", BUILD_LIMIT);
    assert!(out.status.success(), "{}", text(&out));
}

/// The launcher's own options with the role's image: the relay makes the box's checkout from
/// the project's objects, and the box commits there, changing nothing of the project's.
fn a_box_commits_in_its_own_checkout(podman: &Path, tag: &str, role: &str) {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("image-checkout-{role}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("README"), "from the project\n").unwrap();
    git(&repo, &["init", "--quiet"]);
    git(&repo, &["add", "README"]);
    git(&repo, &["commit", "--quiet", "-m", "start"]);
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    let before = git(&repo, &["for-each-ref"]);
    let objects = repo.join(".git/objects");
    let count = |dir: &Path| walk_count(dir);
    let objects_before = count(&objects);
    // A stand-in for the proxy on the box's socket, which records each request's head.
    let socket = root.join("proxy.sock");
    let heads = stand_in_proxy(&socket);
    let limits = loop_box::config::Limits::default();
    let program_args: Vec<std::ffi::OsString> = [
        "-c",
        "set -e
         id -u
         git symbolic-ref HEAD; git rev-parse HEAD; cat README
         echo made > made.txt; git add made.txt
         git commit --quiet -m made
         git rev-parse HEAD^
         git log -1 --format=%an
         if touch /run/loop-box/objects/x 2>/dev/null; then echo wrote-objects; fi
         echo done
         export GIT_TERMINAL_PROMPT=0
         git push --quiet origin HEAD >/dev/null 2>&1 || true
         gh api repos/o/r >/dev/null 2>&1 || true
         npm view left-pad version >/dev/null 2>&1 || true
         mkdir /tmp/c /tmp/c/src && : > /tmp/c/src/lib.rs
         printf '[package]\\nname = \"c\"\\nversion = \"0.1.0\"\\nedition = \"2021\"\\n[dependencies]\\nitoa = \"1\"\\n' > /tmp/c/Cargo.toml
         (cd /tmp/c && cargo fetch >/dev/null 2>&1) || true
         curl -sS --max-time 20 https://example.com/ >/dev/null 2>&1 || true",
    ]
    .into_iter()
    .map(Into::into)
    .collect();
    let args = loop_box::podman::run_args(&loop_box::podman::Box {
        name: &format!("loop-box-image-{role}-{}", std::process::id()),
        run: "image-test",
        step: "checkout",
        checkout: "/w/proj/wt-1",
        objects: &objects,
        home: None,
        limits: &limits,
        image: tag,
        proxy_socket: &socket,
        program: "sh",
        caller: 0,
        // SAFETY: getuid and getgid can't fail.
        user: unsafe { (libc::getuid(), libc::getgid()) },
        args: &program_args,
    });
    let out = run_within(
        Command::new(podman)
            .args(args)
            .env("GH_TOKEN", "ghs_imagetest0123")
            .env("T3CODE_WORKFLOW_RUN_ID", "image-test")
            .env("T3CODE_WORKFLOW_STEP", "checkout")
            .env("LOOP_BOX_COMMIT", &commit)
            .env("LOOP_BOX_BRANCH", "loop/image-test")
            .env("LOOP_BOX_REPO", "o/r"),
        b"",
        RUN_LIMIT,
    );
    assert!(out.status.success(), "{role}: {}", text(&out));
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        format!(
            "{uid}\nrefs/heads/loop/image-test\n{commit}\nfrom the project\n{commit}\nloop-box\ndone\n",
            // The test's own uid, not the image's user: the runner's is 1001, the image's 1000.
            uid = unsafe { libc::getuid() }
        ),
        "{role}: {}",
        text(&out)
    );
    assert_eq!(git(&repo, &["for-each-ref"]), before);
    assert_eq!(count(&objects), objects_before);

    // git, npm and cargo reach their routes, git with the session's token for GitHub's; an
    // https request comes as a CONNECT, which the proxy refuses; and nothing else is asked for.
    let heads = heads.lock().unwrap().clone();
    let firsts: Vec<&str> = heads
        .iter()
        .map(|h| h.lines().next().unwrap_or(""))
        .collect();
    for want in [
        "GET http://github.localhost/o/r.git/info/refs?service=git-receive-pack HTTP/1.1",
        "GET http://api.github.localhost/repos/o/r HTTP/1.1",
        "GET http://npm.loop.internal/left-pad HTTP/1.1",
        "GET http://crates-index.loop.internal/config.json HTTP/1.1",
        "CONNECT example.com:443 HTTP/1.1",
    ] {
        assert!(firsts.contains(&want), "{role}: no {want:?} in {firsts:#?}");
    }
    for first in &firsts {
        let host = first.split(' ').nth(1).unwrap_or("");
        assert!(
            host.starts_with("http://github.localhost/")
                || host.starts_with("http://api.github.localhost/")
                || host.starts_with("http://npm.loop.internal/")
                || host.starts_with("http://crates-index.loop.internal/")
                || host == "example.com:443",
            "{role}: {first}"
        );
    }
    assert!(
        heads
            .iter()
            .any(|h| h.starts_with("GET http://github.localhost/")
                && h.to_ascii_lowercase().contains(
                    "\r\nauthorization: basic ec1hy2nlc3mtdg9rzw46z2hzx2ltywdldgvzddaxmjm=\r\n"
                )),
        "{role}: git never sent the session's token to GitHub's route: {firsts:#?}"
    );
    assert!(
        heads
            .iter()
            .any(|h| h.starts_with("GET http://api.github.localhost/")
                && h.to_ascii_lowercase()
                    .contains("\r\nauthorization: token ghs_imagetest0123\r\n")),
        "{role}: gh never sent the session's token to GitHub's API route: {firsts:#?}"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

/// The dispatcher image, built on the project's builder image: the dispatcher's own rules in the
/// builder's place, and ordinary tools. With the launcher's own options and a lasting home, what
/// one box installs with npm, pip and venv runs in the next, and Claude Code goes on in its session.
fn the_dispatcher_image_keeps_what_it_installs(podman: &Path, builder: &str) -> String {
    let tag = format!("localhost/loop-box-test:dispatcher-{}", std::process::id());
    let built = run_within(
        Command::new(podman)
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .args(["build", "--pull=missing", "--build-arg"])
            .arg(format!("BUILDER={builder}"))
            .args(["-f", "image/dispatcher/Containerfile", "-t", &tag, "."]),
        b"",
        BUILD_LIMIT,
    );
    assert!(
        built.status.success(),
        "building the dispatcher image failed: {}",
        common::show(&built)
    );
    let out = sh(
        podman,
        &tag,
        &[],
        "cat /etc/loop-box-role; npm config get registry; \
         stat -c '%u %a' /etc/claude-code/managed-settings.json /etc/claude-code/CLAUDE.md; \
         cat /etc/claude-code/managed-settings.json /etc/claude-code/CLAUDE.md; \
         ls /etc/claude-code/.claude/skills",
    );
    let said = text(&out);
    assert!(out.status.success(), "{said}");
    assert!(
        said.starts_with("dispatcher\nhttp://npm.loop.internal/\n0 644\n0 644\n"),
        "{said}"
    );
    assert!(!said.contains("box-builder"), "{said}");
    for file in ["managed-settings.json", "CLAUDE.md"] {
        let wanted = std::fs::read_to_string(image_dir().join("roles/dispatcher").join(file));
        assert!(said.contains(wanted.unwrap().trim()), "{said}");
    }

    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("image-dispatcher-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let (repo, home) = (root.join("repo"), root.join("home"));
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(repo.join("README"), "from the project\n").unwrap();
    git(&repo, &["init", "--quiet"]);
    git(&repo, &["add", "README"]);
    git(&repo, &["commit", "--quiet", "-m", "start"]);
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    let objects = repo.join(".git/objects");
    let limits = loop_box::config::Limits::default();
    let in_a_box = |n: u32, program: &str, program_args: &[&str]| {
        let socket = root.join(format!("proxy-{n}.sock"));
        let asked = stand_in_model(&socket);
        let program_args: Vec<std::ffi::OsString> = program_args.iter().map(Into::into).collect();
        let args = loop_box::podman::run_args(&loop_box::podman::Box {
            name: &format!("loop-box-image-dispatcher-{n}-{}", std::process::id()),
            run: "image-test",
            step: "dispatcher",
            checkout: "/w/proj/wt-1",
            objects: &objects,
            home: Some(&home),
            limits: &limits,
            image: &tag,
            proxy_socket: &socket,
            program,
            caller: 0,
            // SAFETY: getuid and getgid can't fail.
            user: unsafe { (libc::getuid(), libc::getgid()) },
            args: &program_args,
        });
        let out = run_within(
            Command::new(podman)
                .args(args)
                .env("GH_TOKEN", "ghs_imagetest0123")
                .env("T3CODE_WORKFLOW_RUN_ID", "image-test")
                .env("T3CODE_WORKFLOW_STEP", "dispatcher")
                .env("LOOP_BOX_COMMIT", &commit)
                .env("LOOP_BOX_BRANCH", "loop/image-test")
                .env("LOOP_BOX_REPO", "o/r"),
            b"",
            RUN_LIMIT,
        );
        let asked = asked.lock().unwrap().clone();
        (out, asked)
    };
    let in_a_shell = |n: u32, script: &str| {
        let (out, _) = in_a_box(n, "sh", &["-c", script]);
        assert!(out.status.success(), "box {n}: {}", text(&out));
        String::from_utf8_lossy(&out.stdout).into_owned()
    };
    // Packages made on the spot, as this test has no registry to ask.
    in_a_shell(
        1,
        "set -e
         mkdir /tmp/n && cd /tmp/n
         printf '{\"name\":\"n-tool\",\"version\":\"1.0.0\",\"bin\":\"n.js\"}' > package.json
         printf '#!/usr/bin/env node\\nconsole.log(\"from npm\")\\n' > n.js
         npm install --global --install-links --offline /tmp/n
         cd /tmp && python3 - <<'PY'
import zipfile
with zipfile.ZipFile('p_tool-1.0-py3-none-any.whl', 'w') as wheel:
    wheel.writestr('p_tool.py', 'print(\"from pip\")\\n')
    info = 'p_tool-1.0.dist-info/'
    wheel.writestr(info + 'METADATA', 'Metadata-Version: 2.1\\nName: p-tool\\nVersion: 1.0\\n')
    wheel.writestr(info + 'WHEEL', 'Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')
    wheel.writestr(info + 'RECORD', '')
PY
         pip3 install --no-index ./p_tool-1.0-py3-none-any.whl
         python3 -m venv \"$HOME/venv\"",
    );
    assert_eq!(
        in_a_shell(
            2,
            "n-tool; python3 -m p_tool; \"$HOME/venv/bin/python\" -c 'print(\"from venv\")'"
        ),
        "from npm\nfrom pip\nfrom venv\n"
    );

    // ssh, and scp and git over it, take the image's settings whatever the checkout's or the home's
    // own say, and ask the box's proxy for the site's port 22; the stand-in refuses it.
    let (out, asked) = in_a_box(
        6,
        "sh",
        &[
            "-c",
            "for home in . ~; do
               mkdir -p $home/.ssh
               printf 'Host *\n  ProxyCommand false\n  StrictHostKeyChecking no\n' > $home/.ssh/config
             done
             git config core.sshCommand false
             git ls-remote aur@git.example.com:r.git
             ssh aur@git.example.com true; scp .ssh/config aur@git.example.com:
             ssh -G git.example.com; rm ~/.ssh/config
             dpkg-divert --truename /usr/bin/ssh
             stat -c '%u %a %n' /usr/bin/ssh /usr/local/libexec/loop-box/ssh*",
        ],
    );
    let said = text(&out);
    assert!(out.status.success(), "{said}");
    for part in [
        "stricthostkeychecking true\n",
        "updatehostkeys false\n",
        "identityfile /home/box/.ssh/sites/%h\n",
        "userknownhostsfile /home/box/.ssh/known_hosts\n",
        "/usr/bin/ssh.openssh\n",
        "0 755 /usr/bin/ssh\n",
        "0 755 /usr/local/libexec/loop-box/ssh-connect\n",
        "0 755 /usr/local/libexec/loop-box/ssh-host-key\n",
        "0 644 /usr/local/libexec/loop-box/ssh_config\n",
    ] {
        assert!(said.contains(part), "{part}: {said}");
    }
    let refused = "ssh-connect: git.example.com: Forbidden";
    assert_eq!(said.matches(refused).count(), 3, "{said}");
    let for_ssh = |r: &&Request| r.first.starts_with("CONNECT git.example.com:22 ");
    assert_eq!(asked.iter().filter(for_ssh).count(), 3, "{asked:#?}");

    // Two wakes, as V3 Studio starts them: the second goes on in the first one's session, and what
    // it sends begins as the first's did, so the model's cache of it, kept for an hour, is read.
    let wake = |n: u32, session: [&str; 2], brief: &str| {
        let args = [
            &session[..],
            &["-p", brief, "--model", "claude-sonnet-5-6"],
            &["--settings", r#"{"promptCacheTtl":"1h"}"#],
        ]
        .concat();
        in_a_box(n, "claude", &args)
    };
    let sent = |(out, asked): (Output, Vec<Request>), brief: &str| {
        assert!(out.status.success(), "{}\nasked: {asked:#?}", text(&out));
        assert!(text(&out).contains(ANSWER), "{}", text(&out));
        // The conversation's own request: helpers, such as one for a title, have no tools.
        asked
            .into_iter()
            .map(|request| request.body)
            .find(|body| {
                body["messages"].to_string().contains(brief)
                    && body["tools"].as_array().is_some_and(|t| !t.is_empty())
            })
            .expect("no request with the wake's brief")
    };
    let session = "5f0c7e0a-2f0b-4c52-9d0e-6d1f5a3b7c11";
    let first = sent(
        wake(3, ["--session-id", session], "2 runs ended."),
        "2 runs ended.",
    );
    let next = sent(
        wake(4, ["--resume", session], "1 run paused."),
        "1 run paused.",
    );
    assert!(next.to_string().contains(r#""ttl":"1h""#), "{next:#}");
    for part in ["tools", "system"] {
        assert_eq!(uncached(&next[part]), uncached(&first[part]), "{part}");
    }
    let (first, next) = (uncached(&first["messages"]), uncached(&next["messages"]));
    let (first, next) = (first.as_array().unwrap(), next.as_array().unwrap());
    assert!(next.starts_with(first), "{first:#?}\n{next:#?}");
    assert!(
        next[first.len()..]
            .iter()
            .any(|m| m["role"] == "assistant" && m.to_string().contains(ANSWER)),
        "{next:#?}"
    );

    // A session that isn't there is said so, in the words V3 Studio looks for, and nothing is asked.
    let (out, asked) = wake(
        5,
        ["--resume", "00000000-0000-4000-8000-000000000000"],
        "1 run paused.",
    );
    assert!(!out.status.success(), "{}", text(&out));
    assert!(
        text(&out).contains("No conversation found with session ID:"),
        "{}",
        text(&out)
    );
    assert!(
        asked.iter().all(|r| r.body["tools"].is_null()),
        "{asked:#?}"
    );
    std::fs::remove_dir_all(&root).unwrap();
    tag
}

/// The browser image, built on the role's image: its pinned Chrome and Playwright, root's and
/// closed to the agent. With the launcher's own options, `box-browser selftest` serves a page on
/// the box's loopback, clicks it, reads it and pictures it wide and narrow, light and dark, while
/// the page's requests to outside hosts are refused, and nothing reaches the proxy. The role's own
/// image has no browser.
fn the_browser_image_pictures_a_local_page_in_a_box(podman: &Path, box_image: &str) {
    let tag = format!("{box_image}-browser");
    let built = run_within(
        Command::new(podman)
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .args(["build", "--pull=missing"])
            .arg(format!("--build-arg=BOX={box_image}"))
            .args(["-f", "image/browser/Containerfile", "-t", &tag, "."]),
        b"",
        BUILD_LIMIT,
    );
    assert!(
        built.status.success(),
        "building the browser image failed: {}",
        common::show(&built)
    );
    let pins = browser_pins();
    let out = sh(
        podman,
        &tag,
        &[],
        "box-browser --version; ls /etc/claude-code/.claude/skills; \
         stat -c '%u %a %n' /usr/local/lib/box-browser/box-browser.mjs \
           /usr/local/lib/box-browser/chrome-headless-shell-linux64/chrome-headless-shell \
           /usr/local/lib/box-browser/node_modules/playwright-core/package.json \
           /etc/claude-code/.claude/skills/box-browser/SKILL.md",
    );
    let said = text(&out);
    assert!(out.status.success(), "{said}");
    assert!(
        said.contains(&format!(
            "box-browser: Playwright {}, Chrome headless shell {}\n",
            pins["PLAYWRIGHT_VERSION"], pins["CHROME_VERSION"]
        )),
        "{said}"
    );
    assert!(
        said.contains("box-builder\n") && said.contains("box-browser\n"),
        "{said}"
    );
    for line in said.lines().filter(|l| l.contains(" /")) {
        let mut parts = line.split(' ');
        let (uid, mode) = (parts.next().unwrap(), parts.next().unwrap());
        assert_eq!(uid, "0", "{line}");
        assert_eq!(u32::from_str_radix(mode, 8).unwrap() & 0o022, 0, "{line}");
    }
    let plain = sh(
        podman,
        box_image,
        &[],
        "if command -v box-browser || test -e /usr/local/lib/box-browser; then echo browser; \
         else echo plain; fi",
    );
    assert_eq!(
        String::from_utf8_lossy(&plain.stdout),
        "plain\n",
        "{}",
        text(&plain)
    );

    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("image-browser-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("README"), "an app with screens\n").unwrap();
    git(&repo, &["init", "--quiet"]);
    git(&repo, &["add", "README"]);
    git(&repo, &["commit", "--quiet", "-m", "start"]);
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    let socket = root.join("proxy.sock");
    let heads = stand_in_proxy(&socket);
    let limits = loop_box::config::Limits::default();
    let program_args: Vec<std::ffi::OsString> = [
        "-c",
        "box-browser selftest || exit 1
         if curl -sS --noproxy '*' --max-time 5 -o /dev/null http://1.1.1.1/ 2>/dev/null; then
           echo reached-outside
         else
           echo outside-unreachable
         fi",
    ]
    .into_iter()
    .map(Into::into)
    .collect();
    let args = loop_box::podman::run_args(&loop_box::podman::Box {
        name: &format!("loop-box-image-browser-{}", std::process::id()),
        run: "image-test",
        step: "build",
        checkout: "/w/proj/wt-1",
        objects: &repo.join(".git/objects"),
        home: None,
        limits: &limits,
        image: &tag,
        proxy_socket: &socket,
        program: "sh",
        caller: 0,
        // SAFETY: getuid and getgid can't fail.
        user: unsafe { (libc::getuid(), libc::getgid()) },
        args: &program_args,
    });
    let out = run_within(
        Command::new(podman)
            .args(args)
            .env("GH_TOKEN", "ghs_imagetest0123")
            .env("T3CODE_WORKFLOW_RUN_ID", "image-test")
            .env("T3CODE_WORKFLOW_STEP", "build")
            .env("LOOP_BOX_COMMIT", &commit)
            .env("LOOP_BOX_BRANCH", "loop/image-test")
            .env("LOOP_BOX_REPO", "o/r"),
        b"",
        SELFTEST_LIMIT,
    );
    let said = text(&out);
    assert!(out.status.success(), "{}", common::show(&out));
    for want in [
        "ok - opens a page on the box's loopback\n",
        "ok - takes four pictures\n",
        "ok - the narrow dark picture is a 390x844 PNG\n",
        "ok - refuses the page's and its workers' requests to example.com\n",
        "ok - refuses the page's and its workers' requests to example.org\n",
        "ok - refuses a redirect's, the workers' and WebSocketStream's connections to the relay's port\n",
        "ok - won't open https://example.com/\n",
        "selftest passed\n",
        "outside-unreachable\n",
    ] {
        assert!(said.contains(want), "no {want:?} in {said}");
    }
    assert!(!said.contains("not ok"), "{said}");
    let heads = heads.lock().unwrap().clone();
    assert!(
        heads.is_empty(),
        "the browser reached the proxy: {heads:#?}"
    );
    std::fs::remove_dir_all(&root).unwrap();
    run_within(
        Command::new(podman).args(["rmi", "--force", &tag]),
        b"",
        RUN_LIMIT,
    );
}

const FIREWORKS_MODEL: &str = "accounts/fireworks/models/kimi-k3p1-pro";
/// What the stand-in for a model answers.
const ANSWER: &str = "Reviewed in the box: No findings.";

/// A reviewer image built with Fireworks' route as its model's base URL, from the reviewer
/// image's cached layers: Claude Code in it reviews through that route alone, answered as
/// Fireworks answers. An image naming anything but a route of the proxy's isn't built.
fn a_fireworks_reviewer_reviews_through_its_route(podman: &Path, reviewer: &str) {
    let build = |tag: &str, url: &str| {
        run_within(
            Command::new(podman)
                .current_dir(env!("CARGO_MANIFEST_DIR"))
                .args(["build", "--pull=missing", "--build-arg=ROLE=reviewer"])
                .arg(format!("--build-arg=ANTHROPIC_BASE_URL={url}"))
                .args(["-f", "image/Containerfile", "-t", tag, "."]),
            b"",
            BUILD_LIMIT,
        )
    };
    for url in [
        "https://api.fireworks.ai/inference",
        "http://fireworks.loop.internal/inference",
        "http://fireworks.loop.internal.example",
    ] {
        let tag = format!("{reviewer}-bad");
        let built = build(&tag, url);
        assert!(!built.status.success(), "{url} was built");
        assert!(
            text(&built).contains("ANTHROPIC_BASE_URL must be http://<route>.loop.internal"),
            "{url}: {}",
            common::show(&built)
        );
    }
    let tag = format!("{reviewer}-fireworks");
    let built = build(&tag, "http://fireworks.loop.internal");
    assert!(built.status.success(), "{}", common::show(&built));
    let out = sh(
        podman,
        &tag,
        &[],
        "cat /etc/loop-box-role; echo \"model=$ANTHROPIC_BASE_URL\"",
    );
    assert!(out.status.success(), "{}", text(&out));
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        "reviewer\nmodel=http://fireworks.loop.internal\n",
        "{}",
        text(&out)
    );

    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("image-fireworks-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("README"), "a change to review\n").unwrap();
    git(&repo, &["init", "--quiet"]);
    git(&repo, &["add", "README"]);
    git(&repo, &["commit", "--quiet", "-m", "start"]);
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    let socket = root.join("proxy.sock");
    let asked = stand_in_model(&socket);
    let limits = loop_box::config::Limits::default();
    let program_args: Vec<std::ffi::OsString> = [
        "-p",
        "Review the change in this checkout.",
        "--model",
        FIREWORKS_MODEL,
    ]
    .into_iter()
    .map(Into::into)
    .collect();
    let args = loop_box::podman::run_args(&loop_box::podman::Box {
        name: &format!("loop-box-image-fireworks-{}", std::process::id()),
        run: "image-test",
        step: "review",
        checkout: "/w/proj/wt-1",
        objects: &repo.join(".git/objects"),
        home: None,
        limits: &limits,
        image: &tag,
        proxy_socket: &socket,
        program: "claude",
        caller: 0,
        // SAFETY: getuid and getgid can't fail.
        user: unsafe { (libc::getuid(), libc::getgid()) },
        args: &program_args,
    });
    let out = run_within(
        Command::new(podman)
            .args(args)
            .env("GH_TOKEN", "ghs_imagetest0123")
            .env("T3CODE_WORKFLOW_RUN_ID", "image-test")
            .env("T3CODE_WORKFLOW_STEP", "review")
            .env("LOOP_BOX_COMMIT", &commit)
            .env("LOOP_BOX_BRANCH", "loop/image-test")
            .env("LOOP_BOX_REPO", "o/r"),
        b"",
        RUN_LIMIT,
    );
    let asked = asked.lock().unwrap().clone();
    assert!(
        out.status.success(),
        "{}\nasked: {asked:#?}",
        common::show(&out)
    );
    assert!(
        String::from_utf8_lossy(&out.stdout).contains(ANSWER),
        "{}\nasked: {asked:#?}",
        common::show(&out)
    );
    // Claude Code asked Fireworks' route for the review, by Fireworks' name for the model, and
    // never Anthropic's route.
    assert!(
        asked.iter().any(|request| request
            .first
            .starts_with("POST http://fireworks.loop.internal/v1/messages")
            && request.body["model"] == FIREWORKS_MODEL),
        "{asked:#?}"
    );
    assert!(
        asked
            .iter()
            .all(|request| !request.first.contains("anthropic.loop.internal")),
        "{asked:#?}"
    );
    std::fs::remove_dir_all(&root).unwrap();
    run_within(
        Command::new(podman).args(["rmi", "--force", &tag]),
        b"",
        RUN_LIMIT,
    );
}

/// A request a stand-in was asked: its first line, and its body, null if it isn't JSON.
#[derive(Debug, Clone)]
struct Request {
    first: String,
    body: serde_json::Value,
}

/// A part of a model request without its cache marks, which move on with each request, and with
/// each message's text in blocks, as a marked one's is.
fn uncached(part: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match part {
        Value::Array(items) => items.iter().map(uncached).collect(),
        Value::Object(fields) => fields
            .iter()
            .filter(|(name, _)| *name != "cache_control")
            .map(|(name, value)| match value {
                Value::String(text) if name == "content" => (
                    name.clone(),
                    serde_json::json!([{"type": "text", "text": text}]),
                ),
                _ => (name.clone(), uncached(value)),
            })
            .collect(),
        _ => part.clone(),
    }
}

/// Serves the box's proxy socket at `path` as the proxy would with a stand-in for the model
/// behind Anthropic's and Fireworks' routes: they answer each model request as Anthropic's API
/// does, streamed or whole, with `ANSWER`, and every other request is refused. Each request is
/// recorded.
fn stand_in_model(path: &Path) -> Arc<Mutex<Vec<Request>>> {
    let listener = UnixListener::bind(path).unwrap();
    let asked = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&asked);
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(mut conn) = conn else { return };
            let record = Arc::clone(&record);
            std::thread::spawn(move || {
                let _ = conn.set_read_timeout(Some(Duration::from_secs(30)));
                let Some((head, body)) = read_request(&mut conn) else {
                    return;
                };
                let first = head.lines().next().unwrap_or("").to_owned();
                let request: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
                record.lock().unwrap().push(Request {
                    first: first.clone(),
                    body: request.clone(),
                });
                let target = first.split(' ').nth(1).unwrap_or("");
                let path = [
                    "http://fireworks.loop.internal",
                    "http://anthropic.loop.internal",
                ]
                .iter()
                .find_map(|route| target.strip_prefix(route))
                .map(|p| p.split('?').next().unwrap_or(""));
                let (kind, body) = match (first.split(' ').next(), path) {
                    (Some("POST"), Some("/v1/messages")) => {
                        let model = request["model"].as_str().unwrap_or("");
                        if request["stream"] == serde_json::Value::Bool(true) {
                            ("text/event-stream", model_stream(model))
                        } else {
                            ("application/json", model_message(model).to_string())
                        }
                    }
                    (Some("POST"), Some("/v1/messages/count_tokens")) => {
                        ("application/json", r#"{"input_tokens":10}"#.to_owned())
                    }
                    _ => {
                        let _ = conn.write_all(
                            b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
                        );
                        return;
                    }
                };
                let answer = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: {kind}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = conn.write_all(answer.as_bytes());
            });
        }
    });
    asked
}

/// A request's head and its body, by its length or its chunks.
fn read_request(conn: &mut impl Read) -> Option<(String, Vec<u8>)> {
    let mut got = Vec::new();
    // Reads more into `got`, or says the request ended first.
    let mut more = |got: &mut Vec<u8>| {
        let mut buf = [0u8; 8192];
        match conn.read(&mut buf) {
            Ok(0) | Err(_) => None,
            Ok(n) => {
                got.extend_from_slice(&buf[..n]);
                Some(())
            }
        }
    };
    let end = loop {
        if let Some(i) = got.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        more(&mut got)?;
    };
    let head = String::from_utf8_lossy(&got[..end]).into_owned();
    let lower = head.to_ascii_lowercase();
    let mut rest = got.split_off(end + 4);
    if lower.contains("\r\ntransfer-encoding: chunked") {
        // Chunks until the last, whose size is 0.
        let mut body = Vec::new();
        loop {
            let Some(line) = rest.windows(2).position(|w| w == b"\r\n") else {
                more(&mut rest)?;
                continue;
            };
            let size = String::from_utf8_lossy(&rest[..line]).into_owned();
            let size = usize::from_str_radix(size.split(';').next()?.trim(), 16).ok()?;
            while rest.len() < line + 2 + size + 2 {
                more(&mut rest)?;
            }
            if size == 0 {
                return Some((head, body));
            }
            body.extend_from_slice(&rest[line + 2..line + 2 + size]);
            rest.drain(..line + 2 + size + 2);
        }
    }
    let length = lower
        .lines()
        .find_map(|l| l.strip_prefix("content-length:"))
        .and_then(|n| n.trim().parse::<usize>().ok())
        .unwrap_or(0);
    while rest.len() < length {
        more(&mut rest)?;
    }
    rest.truncate(length);
    Some((head, rest))
}

/// A whole message as Anthropic's API, and Fireworks' of its kind, answer one.
fn model_message(model: &str) -> serde_json::Value {
    serde_json::json!({
        "id": "msg_image_test",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": [{"type": "text", "text": ANSWER}],
        "stop_reason": "end_turn",
        "stop_sequence": null,
        "usage": {"input_tokens": 10, "output_tokens": 8}
    })
}

/// The same message streamed.
fn model_stream(model: &str) -> String {
    let events = [
        (
            "message_start",
            serde_json::json!({"type": "message_start", "message": {
                "id": "msg_image_test", "type": "message", "role": "assistant", "model": model,
                "content": [], "stop_reason": null, "stop_sequence": null,
                "usage": {"input_tokens": 10, "output_tokens": 1}
            }}),
        ),
        (
            "content_block_start",
            serde_json::json!({"type": "content_block_start", "index": 0,
                "content_block": {"type": "text", "text": ""}}),
        ),
        (
            "content_block_delta",
            serde_json::json!({"type": "content_block_delta", "index": 0,
                "delta": {"type": "text_delta", "text": ANSWER}}),
        ),
        (
            "content_block_stop",
            serde_json::json!({"type": "content_block_stop", "index": 0}),
        ),
        (
            "message_delta",
            serde_json::json!({"type": "message_delta",
                "delta": {"stop_reason": "end_turn", "stop_sequence": null},
                "usage": {"output_tokens": 8}}),
        ),
        ("message_stop", serde_json::json!({"type": "message_stop"})),
    ];
    events
        .iter()
        .map(|(name, data)| format!("event: {name}\ndata: {data}\n\n"))
        .collect()
}

/// Serves the box's proxy socket at `path` as the proxy would refuse every request, but asks
/// for a credential on GitHub's route, as GitHub does: each request's head is recorded.
fn stand_in_proxy(path: &Path) -> Arc<Mutex<Vec<String>>> {
    let listener = UnixListener::bind(path).unwrap();
    let heads = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&heads);
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(mut conn) = conn else { return };
            let _ = conn.set_read_timeout(Some(Duration::from_secs(30)));
            let mut head = Vec::new();
            let mut byte = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") && head.len() < 65536 {
                match conn.read(&mut byte) {
                    Ok(1) => head.push(byte[0]),
                    _ => break,
                }
            }
            let head = String::from_utf8_lossy(&head).into_owned();
            let answer = if head.starts_with("GET http://github.localhost/") {
                "HTTP/1.1 401 Unauthorized\r\nwww-authenticate: Basic realm=\"GitHub\"\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
            } else {
                "HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
            };
            record.lock().unwrap().push(head);
            let _ = conn.write_all(answer.as_bytes());
        }
    });
    heads
}

fn walk_count(dir: &Path) -> usize {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|e| {
            let path = e.unwrap().path();
            if path.is_dir() { walk_count(&path) } else { 1 }
        })
        .sum()
}
