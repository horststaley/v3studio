//! `podman` command lines: the one that runs a box, and the ones that find and remove boxes.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::Path;

use serde::Deserialize;

use crate::checkout::BOX_OBJECTS;
use crate::config::Limits;
use crate::proxy::BOX_SOCKET;

pub const LABEL_RUN: &str = "loop-box.run";
pub const LABEL_STEP: &str = "loop-box.step";
/// The uid that asked for the box, as sudo names it: `clean` and `stale` see only their own.
pub const LABEL_CALLER: &str = "loop-box.caller";

/// The variables a box's program gets, by name, from podman's own environment, so no value is
/// in podman's arguments. The proxy ticket is not one: the box has its socket instead. The
/// `LOOP_BOX_` ones tell the image's relay which checkout to make.
pub const BOX_ENV: [&str; 7] = [
    "GH_TOKEN",
    "T3CODE_THREAD_ID",
    "T3CODE_WORKFLOW_RUN_ID",
    "T3CODE_WORKFLOW_STEP",
    "LOOP_BOX_COMMIT",
    "LOOP_BOX_BRANCH",
    "LOOP_BOX_REPO",
];

/// The box's home and scratch: tmpfs, counted in its memory, but for a dispatcher's lasting home.
pub const BOX_HOME: &str = "/home/box";

pub struct Box<'a> {
    pub name: &'a str,
    pub run: &'a str,
    pub step: &'a str,
    /// The session's worktree, where the box's own checkout appears inside it. Nothing of the
    /// worktree itself is mounted.
    pub checkout: &'a str,
    /// The project's objects, which the box's checkout borrows, read-only.
    pub objects: &'a Path,
    /// A dispatcher's lasting home, on the host. With none, the box's home is empty and its own.
    pub home: Option<&'a Path>,
    pub limits: &'a Limits,
    /// The image for the step's role, pinned by digest.
    pub image: &'a str,
    /// The box's own socket, which the egress proxy made for its ticket.
    pub proxy_socket: &'a Path,
    pub program: &'a str,
    /// Who asked for the box, by uid.
    pub caller: u32,
    /// The uid and gid the box's program runs as: the agents' user's own.
    pub user: (u32, u32),
    /// The provider's arguments, after the image and the program: podman reads none of them as
    /// its own.
    pub args: &'a [OsString],
}

/// `podman run` for one box. Every option is fixed here; nothing the caller sends is one.
pub fn run_args(b: &Box<'_>) -> Vec<OsString> {
    let limits = b.limits;
    let mut args: Vec<String> = vec![
        "run".into(),
        "--rm".into(),
        "--interactive".into(),
        // The program's stdio is podman's own: no copy, no log, nothing changed.
        "--log-driver=passthrough".into(),
        "--init".into(),
        format!("--name={}", b.name),
        format!("--label={LABEL_RUN}={}", b.run),
        format!("--label={LABEL_STEP}={}", b.step),
        format!("--label={LABEL_CALLER}={}", b.caller),
        "--pull=missing".into(),
        // A pull's progress would land on the program's stderr; its errors still do.
        "--quiet".into(),
        // Loopback only. The box reaches the egress proxy through its own socket, mounted below,
        // which the image's relay serves on the box's loopback.
        "--network=none".into(),
        "--userns=keep-id".into(),
        // As the agents' user itself, whatever user the image names: its uid is the one the
        // objects' ACLs and the disk quota count, and keep-id maps it to itself.
        format!("--user={}:{}", b.user.0, b.user.1),
        "--cap-drop=all".into(),
        "--security-opt=no-new-privileges".into(),
        "--read-only".into(),
        match b.home {
            None => format!("--tmpfs={BOX_HOME}:rw,nosuid,nodev,mode=1777"),
            Some(home) => format!(
                "--mount=type=bind,source={},destination={BOX_HOME}",
                home.display()
            ),
        },
        format!("--env=HOME={BOX_HOME}"),
        // The box's checkout: a volume of its own, made empty for this box, the box's user's,
        // and removed with the box. Nothing of the owner's ever reads it.
        format!("--mount=type=volume,destination={},U=true", b.checkout),
        format!(
            "--mount=type=bind,source={},destination={BOX_OBJECTS},ro=true",
            b.objects.display()
        ),
        format!(
            "--mount=type=bind,source={},destination={BOX_SOCKET}",
            b.proxy_socket.display()
        ),
        format!("--workdir={}", b.checkout),
        format!("--memory={}m", limits.memory_mib),
        format!("--memory-swap={}m", limits.memory_mib),
        format!("--pids-limit={}", limits.pids),
        format!("--timeout={}", limits.time_limit_secs),
    ];
    args.extend(BOX_ENV.iter().map(|name| format!("--env={name}")));
    // The image's entrypoint, the relay, starts the program: the first argument after the image.
    args.push(b.image.to_string());
    args.push(b.program.to_string());
    let mut args: Vec<OsString> = args.into_iter().map(OsString::from).collect();
    args.extend(b.args.iter().cloned());
    args
}

/// Every box's container, running or not, as JSON.
pub fn list_args() -> Vec<OsString> {
    [
        "ps",
        "--all",
        "--filter",
        &format!("label={LABEL_RUN}"),
        "--format",
        "json",
    ]
    .into_iter()
    .map(OsString::from)
    .collect()
}

/// Removes the given containers and their checkouts, stopping each first, ten seconds' grace.
pub fn remove_args(ids: &[String]) -> Vec<OsString> {
    let mut args: Vec<OsString> = ["rm", "--force", "--volumes", "--time", "10", "--"]
        .into_iter()
        .map(OsString::from)
        .collect();
    args.extend(ids.iter().map(OsString::from));
    args
}

#[derive(Debug, Deserialize)]
pub struct Listed {
    #[serde(rename = "Id")]
    pub id: String,
    #[serde(rename = "Created")]
    pub created: i64,
    #[serde(rename = "State", default)]
    pub state: String,
    #[serde(rename = "Labels", default)]
    pub labels: Option<BTreeMap<String, String>>,
}

impl Listed {
    pub fn label(&self, key: &str) -> Option<&str> {
        self.labels.as_ref()?.get(key).map(String::as_str)
    }
}

pub fn parse_list(json: &[u8]) -> Result<Vec<Listed>, String> {
    let listed: Vec<Listed> =
        serde_json::from_slice(json).map_err(|e| format!("podman's list doesn't parse: {e}"))?;
    for box_ in &listed {
        if box_.id.is_empty() || !box_.id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("podman listed a container id that isn't hex".into());
        }
    }
    Ok(listed)
}

/// The boxes of one run, by exact label.
pub fn of_run<'a>(listed: &'a [Listed], run: &str) -> Vec<&'a Listed> {
    listed
        .iter()
        .filter(|b| b.label(LABEL_RUN) == Some(run))
        .collect()
}

/// The boxes `caller` asked for.
pub fn of_caller(listed: Vec<Listed>, caller: u32) -> Vec<Listed> {
    let caller = caller.to_string();
    listed
        .into_iter()
        .filter(|b| b.label(LABEL_CALLER) == Some(caller.as_str()))
        .collect()
}

/// The boxes made more than `max_age_secs` before `now`.
pub fn older_than(listed: &[Listed], now: i64, max_age_secs: i64) -> Vec<&Listed> {
    listed
        .iter()
        .filter(|b| now.saturating_sub(b.created) > max_age_secs)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_box_s_options_come_before_its_image_and_its_program_s_after() {
        let limits = Limits::default();
        let image = format!("mirror.gcr.io/library/alpine@sha256:{}", "a".repeat(64));
        let socket = format!("/run/loop-proxy/box-{}.sock", "0a".repeat(16));
        let provider_args: Vec<OsString> = ["--privileged", "-v", "/:/host", "", "a b"]
            .into_iter()
            .map(OsString::from)
            .collect();
        let mut spec = Box {
            name: "loop-box-0123",
            caller: 1000,
            user: (1001, 1002),
            run: "run-41",
            step: "review/2/glm",
            checkout: "/w/p/gen-86",
            objects: Path::new("/h/repo/.git/objects"),
            home: None,
            limits: &limits,
            image: &image,
            proxy_socket: Path::new(&socket),
            program: "/usr/local/bin/claude",
            args: &provider_args,
        };
        let args = run_args(&spec);
        let at = args.iter().position(|a| *a == *image).unwrap();
        assert_eq!(args[at + 1], "/usr/local/bin/claude");
        assert_eq!(&args[at + 2..], &provider_args[..]);
        let image = at;
        let options: Vec<&str> = args[..image].iter().map(|a| a.to_str().unwrap()).collect();
        for wanted in [
            "run",
            "--rm",
            "--interactive",
            "--log-driver=passthrough",
            "--init",
            "--pull=missing",
            "--quiet",
            "--network=none",
            "--userns=keep-id",
            "--user=1001:1002",
            "--cap-drop=all",
            "--security-opt=no-new-privileges",
            "--read-only",
            "--workdir=/w/p/gen-86",
            "--memory=16384m",
            "--memory-swap=16384m",
            "--pids-limit=4096",
            "--timeout=14400",
            "--label=loop-box.run=run-41",
            "--label=loop-box.step=review/2/glm",
            "--label=loop-box.caller=1000",
            "--env=GH_TOKEN",
            "--env=LOOP_BOX_COMMIT",
            "--env=LOOP_BOX_BRANCH",
            "--env=LOOP_BOX_REPO",
        ] {
            assert!(
                options.contains(&wanted),
                "{wanted} missing from {options:?}"
            );
        }
        // The box's own checkout, the project's objects read-only and the box's own proxy socket,
        // and no other host path; one network; and no option that would widen the box, or choose
        // its entrypoint over the image's relay.
        let mounts: Vec<&&str> = options
            .iter()
            .filter(|o| o.starts_with("--mount"))
            .collect();
        assert_eq!(
            mounts,
            [
                &"--mount=type=volume,destination=/w/p/gen-86,U=true",
                &"--mount=type=bind,source=/h/repo/.git/objects,destination=/run/loop-box/objects,ro=true",
                &&*format!(
                    "--mount=type=bind,source={socket},destination=/run/loop-box/proxy.sock"
                ),
            ]
        );
        assert_eq!(options.iter().filter(|o| o.starts_with("--net")).count(), 1);
        for never in [
            "--privileged",
            "--volume",
            "-v",
            "--env-host",
            "--group-add",
            "--device",
            "--entrypoint",
        ] {
            assert!(!options.iter().any(|o| o.starts_with(never)), "{never}");
        }
        // No value of the environment is in the arguments.
        assert!(
            options
                .iter()
                .filter(|o| o.starts_with("--env="))
                .all(|o| { !o.contains("TOKEN=") && !o.contains("TICKET=") })
        );
        // Nor is the ticket passed by name.
        assert!(!options.iter().any(|o| o.contains("TICKET")));
        // A dispatcher's lasting home stands where the empty one does, and nothing else differs.
        let tmpfs = "--tmpfs=/home/box:rw,nosuid,nodev,mode=1777";
        let home = "--mount=type=bind,source=/homes/o/r/home,destination=/home/box";
        spec.home = Some(Path::new("/homes/o/r/home"));
        let wanted: Vec<OsString> = args
            .iter()
            .map(|a| if a == tmpfs { home.into() } else { a.clone() })
            .collect();
        assert_ne!(wanted, args);
        assert_eq!(run_args(&spec), wanted);
    }

    #[test]
    fn finds_a_run_s_boxes_and_old_ones() {
        let json = br#"[
            {"Id":"aa","Created":1000,"State":"running","Labels":{"loop-box.run":"run-1","loop-box.step":"s"}},
            {"Id":"bb","Created":90000,"State":"exited","Labels":{"loop-box.run":"run-1x"}},
            {"Id":"cc","Created":95000,"Labels":null}
        ]"#;
        let listed = parse_list(json).unwrap();
        let of_one: Vec<&str> = of_run(&listed, "run-1")
            .iter()
            .map(|b| b.id.as_str())
            .collect();
        assert_eq!(of_one, ["aa"]);
        let old: Vec<&str> = older_than(&listed, 100_000, 86_400)
            .iter()
            .map(|b| b.id.as_str())
            .collect();
        assert_eq!(old, ["aa"]);
        assert!(parse_list(br#"[{"Id":"-rf","Created":1}]"#).is_err());
        assert_eq!(remove_args(&["aa".into()])[6], "aa");
        assert!(remove_args(&[]).contains(&OsString::from("--volumes")));
    }
}
