//! The two halves of a launch. The outer one runs as V3 Studio's user and asks the warden; the
//! inner one runs as the agents' user, through the one sudoers line, and starts podman.

use std::ffi::{CStr, CString, OsString};
use std::os::unix::ffi::OsStringExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::config::{Config, Project};
use crate::podman::{self, LABEL_RUN, LABEL_STEP};
use crate::{acl, checkout, names, proxy, warden};

/// What the outer half hands the inner half through sudo's `env_keep`, and nothing else.
pub const PASSED_ENV: [&str; 2] = ["LOOP_BOX_PROXY_TICKET", "T3CODE_THREAD_ID"];

/// The box's `GH_TOKEN`, for git's credential helper and gh, which want one: the proxy drops
/// any credential the box sends GitHub and adds the session's own token, which the box never has.
pub const GH_PLACEHOLDER: &str = "added-by-the-loop-proxy";

/// A box older than this is on the health check's list.
pub const STALE_SECS: i64 = 24 * 60 * 60;

/// The only `PATH` the launcher's own programs (git, podman, sudo) get.
pub(crate) const PATH: &str = "/usr/local/bin:/usr/bin:/bin";

/// Starts a session for `provider` with V3 Studio's `args`, boxed when it is a workflow step.
/// Returns only on failure: on success this process becomes the provider, or sudo.
pub fn outer(config: &Config, exe: &Path, provider: &str, args: Vec<OsString>) -> String {
    let Some(program) = config.providers.get(provider) else {
        return format!("no provider {provider:?} in the config");
    };
    // V3 Studio sets these only for a workflow step's session. Everything else it runs with this
    // binary (a version probe, Claude's compaction, an ordinary thread) runs as it would unboxed.
    // Only an absent run is unboxed: one that is set, even empty or not UTF-8, is a step's.
    let run = match optional_env("T3CODE_WORKFLOW_RUN_ID") {
        Ok(Some(run)) => run,
        Ok(None) => {
            let e = Command::new(&program.host_program).args(&args).exec();
            return format!("can't start {}: {e}", program.host_program.display());
        }
        Err(e) => return e,
    };
    let step = match optional_env("T3CODE_WORKFLOW_STEP") {
        Ok(Some(step)) => step,
        Ok(None) => return "T3CODE_WORKFLOW_RUN_ID is set without T3CODE_WORKFLOW_STEP".into(),
        Err(e) => return e,
    };
    if let Err(e) = names::run_or_step("run", &run).and(names::run_or_step("step", &step)) {
        return e;
    }
    // The step's role picks its image. V3 Studio sets it from the thread's workflow origin, which
    // only the server writes; a step with none starts no box, and runs nothing unboxed either.
    let role = match optional_env("T3CODE_WORKFLOW_ROLE") {
        Ok(Some(role)) => role,
        Ok(None) => {
            return "a workflow step with no role (T3CODE_WORKFLOW_ROLE) starts no box".into();
        }
        Err(e) => return e,
    };
    let thread = match thread_from_env() {
        Ok(thread) => thread,
        Err(e) => return e,
    };
    let worktree = match current_worktree() {
        Ok(path) => path,
        Err(e) => return e,
    };
    let Some(project) = config.project_of(&worktree) else {
        return format!(
            "{} isn't a worktree of a project the config names",
            worktree.display()
        );
    };
    if let Err(e) = git_file(&worktree) {
        return e;
    }
    // Before the warden is asked, so a step that can't have a box gets no credentials.
    if let Err(e) = project.image_for(&role) {
        return e;
    }
    // The box gets a checkout of its own of where the worktree starts, never the worktree.
    // SAFETY: getuid can't fail.
    let home = match home_of(unsafe { libc::getuid() }) {
        Ok(home) => home,
        Err(e) => return format!("can't find the owner's home: {e}"),
    };
    // The owner's own config folder too, as git reads it; a relative one means none.
    let config_home = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    let start = match checkout::start_of(&worktree, &home, config_home.as_deref()) {
        Ok(start) => start,
        Err(e) => return e,
    };
    if let Err(e) = same_repository(&start.common_dir, &project.checkout) {
        return e;
    }
    let agent = match uid_of(&config.agent_user) {
        Ok(uid) => uid,
        Err(e) => return e,
    };
    // SAFETY: getuid can't fail.
    let me = unsafe { libc::getuid() };
    if let Err(e) = acl::share_objects(&project.objects(), me, agent) {
        return e;
    }
    // The box's session with the warden lasts as long as the box may run, and no longer.
    let granted = match warden::credentials(
        &config.warden_socket,
        &run,
        &step,
        &project.repo,
        &role,
        config.limits.time_limit_secs,
    ) {
        Ok(granted) => granted,
        Err(e) => return e,
    };
    let mut sudo = Command::new(&config.sudo);
    sudo.env_clear()
        .env("PATH", PATH)
        .env("LOOP_BOX_PROXY_TICKET", &granted.proxy_ticket);
    if let Some(thread) = &thread {
        sudo.env("T3CODE_THREAD_ID", thread);
    }
    sudo.args(["-n", "-u", &config.agent_user, "--"])
        .arg(exe)
        .args(["inner", "run", provider, &run, &step, &role])
        .arg(&worktree)
        .args([&start.commit, start.branch.as_deref().unwrap_or("")])
        .arg("--")
        .args(&args);
    let e = sudo.exec();
    format!("can't start {}: {e}", config.sudo.display())
}

/// Asks the inner half, as the agents' user, to remove a run's boxes or list old ones.
pub fn outer_admin(config: &Config, exe: &Path, args: &[String]) -> String {
    let mut sudo = Command::new(&config.sudo);
    sudo.env_clear()
        .env("PATH", PATH)
        .args(["-n", "-u", &config.agent_user, "--"])
        .arg(exe)
        .arg("inner")
        .args(args);
    let e = sudo.exec();
    format!("can't start {}: {e}", config.sudo.display())
}

/// `inner run PROVIDER RUN STEP ROLE WORKTREE COMMIT BRANCH -- ARGS...`, as the agents' user.
/// BRANCH is empty for a detached HEAD.
pub fn inner_run(config: &Config, args: &[OsString]) -> String {
    if let Err(e) = as_agent(config) {
        return e;
    }
    // Boxes serve one caller, the owner; anyone else is refused before any path is read.
    let caller = match caller(config) {
        Ok(uid) => uid,
        Err(e) => return e,
    };
    let fields: Option<Vec<&str>> = args.iter().take(8).map(|a| a.to_str()).collect();
    let Some(&[provider, run, step, role, worktree, commit, branch, "--"]) = fields.as_deref()
    else {
        return "usage: inner run PROVIDER RUN STEP ROLE WORKTREE COMMIT BRANCH -- ARGS...".into();
    };
    let Some(program) = config.providers.get(provider) else {
        return format!("no provider {provider:?} in the config");
    };
    if let Err(e) = names::run_or_step("run", run).and(names::run_or_step("step", step)) {
        return e;
    }
    // Only a name here: the box's checkout appears at the worktree's path, and nothing of the
    // worktree itself is read or mounted.
    if let Err(e) = names::box_path(worktree) {
        return e;
    }
    let Some(project) = config.project_of(Path::new(worktree)) else {
        return format!("{worktree} isn't a worktree of a project the config names");
    };
    let image = match project.image_for(role) {
        Ok(image) => image,
        Err(e) => return e,
    };
    if let Err(e) = names::commit(commit) {
        return e;
    }
    if !branch.is_empty()
        && let Err(e) = names::branch(branch)
    {
        return e;
    }
    // The outer half's checks (the owner's ACL walk, the warden) are the caller's; the inner half
    // can be asked for directly, so it lends a box only objects its caller owns.
    let objects = match checked_folder(&project.objects(), caller, "the caller's") {
        Ok(path) => path,
        Err(e) => return e,
    };
    let home = match &config.homes {
        Some(homes) if role == "dispatcher" => match checked_home(project, homes) {
            Ok(path) => Some(path),
            Err(e) => return e,
        },
        _ => None,
    };
    let ticket = match secret_from_env("LOOP_BOX_PROXY_TICKET") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let thread = match thread_from_env() {
        Ok(thread) => thread,
        Err(e) => return e,
    };
    let name = match box_name() {
        Ok(name) => name,
        Err(e) => return e,
    };
    // The image first: a box that can't be had shouldn't spend its ticket.
    if let Err(e) = have_image(config, image) {
        return e;
    }
    // Last, once nothing else can refuse the box: the proxy claims the ticket, once, and makes
    // the box's own socket. The ticket goes no further; the box gets the socket.
    let socket = proxy::open(&config.proxy_socket, &ticket);
    proxy::wipe(ticket);
    let socket = match socket {
        Ok(socket) => socket,
        Err(e) => return e,
    };
    let podman_args = podman::run_args(&podman::Box {
        name: &name,
        run,
        step,
        checkout: worktree,
        objects: &objects,
        home: home.as_deref(),
        limits: &config.limits,
        image,
        proxy_socket: &socket,
        program: &program.box_program,
        caller,
        // SAFETY: getuid and getgid can't fail.
        user: unsafe { (libc::getuid(), libc::getgid()) },
        args: &args[8..],
    });
    let mut podman = podman_command(config);
    podman
        .env("GH_TOKEN", GH_PLACEHOLDER)
        .env("T3CODE_WORKFLOW_RUN_ID", run)
        .env("T3CODE_WORKFLOW_STEP", step)
        .env("LOOP_BOX_COMMIT", commit)
        .env("LOOP_BOX_BRANCH", branch)
        .env("LOOP_BOX_REPO", &project.repo)
        .args(podman_args);
    if let Some(thread) = thread {
        podman.env("T3CODE_THREAD_ID", thread);
    }
    let e = podman.exec();
    format!("can't start {}: {e}", config.podman.display())
}

/// Pulls `image` unless podman has it. Pull's output is podman's, on stderr; nothing on stdout,
/// which is the program's. A podman that fails is reported as such, never as a missing image.
fn have_image(config: &Config, image: &str) -> Result<(), String> {
    // Errors alone: a warning on stderr would read as a failure.
    let exists = podman_command(config)
        .args(["--log-level=error", "image", "exists", image])
        .stdout(Stdio::null())
        .output()
        .map_err(|e| format!("can't start {}: {e}", config.podman.display()))?;
    match image_check(exists.status.code(), &exists.stderr) {
        ImageCheck::Present => return Ok(()),
        ImageCheck::Absent => {}
        ImageCheck::Failed(said) => {
            return Err(format!(
                "can't tell whether podman has the image {image}: podman image exists failed: {}{said}",
                exists.status
            ));
        }
    }
    let pulled = podman_command(config)
        .args(["pull", "--quiet", image])
        .stdout(Stdio::null())
        .status()
        .map_err(|e| format!("can't start {}: {e}", config.podman.display()))?;
    if !pulled.success() {
        return Err(format!(
            "can't get the image {image}: podman pull failed: {pulled}"
        ));
    }
    Ok(())
}

/// What `podman image exists` said.
#[derive(Debug, PartialEq, Eq)]
enum ImageCheck {
    Present,
    Absent,
    /// Podman failed; what it said, as `": ..."`, or nothing.
    Failed(String),
}

/// Podman says an image is absent by exiting 1 and saying nothing. It exits 1 for some failures
/// of its own too (one that can't enter its working folder), but says why.
fn image_check(code: Option<i32>, stderr: &[u8]) -> ImageCheck {
    let said = String::from_utf8_lossy(stderr);
    let said = said.trim();
    match code {
        Some(0) => ImageCheck::Present,
        Some(1) if said.is_empty() => ImageCheck::Absent,
        _ if said.is_empty() => ImageCheck::Failed(String::new()),
        _ => ImageCheck::Failed(format!(": {said}")),
    }
}

/// `inner clean RUN`: removes every box of the run, running or not.
pub fn inner_clean(config: &Config, run: &str) -> Result<String, String> {
    as_agent(config)?;
    names::run_or_step("run", run)?;
    let listed = list(config, caller(config)?)?;
    let ids: Vec<String> = podman::of_run(&listed, run)
        .into_iter()
        .map(|b| b.id.clone())
        .collect();
    if ids.is_empty() {
        return Ok(format!("no boxes for run {run:?}"));
    }
    let status = podman_command(config)
        .args(podman::remove_args(&ids))
        .stdout(Stdio::null())
        .status()
        .map_err(|e| format!("can't start {}: {e}", config.podman.display()))?;
    if !status.success() {
        return Err(format!("podman rm failed: {status}"));
    }
    Ok(format!("removed {} boxes of run {run:?}", ids.len()))
}

/// `inner stale`: one JSON line for each box made over a day ago.
pub fn inner_stale(config: &Config) -> Result<Vec<String>, String> {
    as_agent(config)?;
    let listed = list(config, caller(config)?)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "the clock is before 1970")?
        .as_secs() as i64;
    Ok(podman::older_than(&listed, now, STALE_SECS)
        .into_iter()
        .map(|b| {
            serde_json::json!({
                "id": b.id,
                "run": b.label(LABEL_RUN),
                "step": b.label(LABEL_STEP),
                "created": b.created,
                "state": b.state,
            })
            .to_string()
        })
        .collect())
}

/// The caller's boxes alone.
fn list(config: &Config, caller: u32) -> Result<Vec<podman::Listed>, String> {
    let out = podman_command(config)
        .args(podman::list_args())
        .stderr(Stdio::inherit())
        .output()
        .map_err(|e| format!("can't start {}: {e}", config.podman.display()))?;
    if !out.status.success() {
        return Err(format!("podman ps failed: {}", out.status));
    }
    Ok(podman::of_caller(podman::parse_list(&out.stdout)?, caller))
}

/// Who ran the inner half through sudo, which sets `SUDO_UID` itself whatever the caller's
/// environment held. It must be the owner the config names: boxes serve one caller.
fn caller(config: &Config) -> Result<u32, String> {
    let uid: u32 = std::env::var("SUDO_UID")
        .ok()
        .and_then(|uid| uid.parse().ok())
        .ok_or("the inner half runs only through sudo, which names its caller")?;
    if uid != config.owner_uid {
        return Err(format!(
            "uid {uid} isn't the owner (uid {}) the config names, the one caller boxes serve",
            config.owner_uid
        ));
    }
    Ok(uid)
}

/// Podman with only what rootless podman needs of the environment, working in `/`: the caller's
/// working folder is the step's worktree, in the owner's home, which the agents' user can't enter.
fn podman_command(config: &Config) -> Command {
    let mut podman = Command::new(&config.podman);
    podman.env_clear().env("PATH", PATH).current_dir("/");
    // SAFETY: getuid can't fail.
    let uid = unsafe { libc::getuid() };
    if let Ok(home) = home_of(uid) {
        podman.env("HOME", home);
    }
    let runtime = format!("/run/user/{uid}");
    if Path::new(&runtime).is_dir() {
        podman.env("XDG_RUNTIME_DIR", runtime);
    }
    podman
}

/// The inner half runs only as the agents' user, never as its caller.
fn as_agent(config: &Config) -> Result<(), String> {
    let agent = uid_of(&config.agent_user)?;
    // SAFETY: getuid and geteuid can't fail.
    let (uid, euid) = unsafe { (libc::getuid(), libc::geteuid()) };
    if uid != agent || euid != agent {
        return Err(format!("runs only as {}", config.agent_user));
    }
    Ok(())
}

/// The session's worktree: V3 Studio starts the provider in it.
fn current_worktree() -> Result<PathBuf, String> {
    let cwd = std::env::current_dir().map_err(|e| format!("can't read the working folder: {e}"))?;
    let canonical = cwd
        .canonicalize()
        .map_err(|e| format!("can't resolve {}: {e}", cwd.display()))?;
    names::box_path(&canonical.to_string_lossy())?;
    Ok(canonical)
}

/// The worktree's repository must be the project's main checkout, whose objects its box borrows.
fn same_repository(common_dir: &Path, checkout: &Path) -> Result<(), String> {
    let theirs = common_dir
        .canonicalize()
        .map_err(|e| format!("can't resolve {}: {e}", common_dir.display()))?;
    let ours = checkout
        .join(".git")
        .canonicalize()
        .map_err(|e| format!("can't resolve {}/.git: {e}", checkout.display()))?;
    if theirs != ours {
        return Err(format!(
            "the worktree's repository is {}, not the project's checkout {}",
            theirs.display(),
            checkout.display()
        ));
    }
    Ok(())
}

/// A folder a box gets of the host: its own canonical path, no link in it, and `owner`'s, whom
/// `whose` names in the refusal.
fn checked_folder(folder: &Path, owner: u32, whose: &str) -> Result<PathBuf, String> {
    let canonical = folder
        .canonicalize()
        .map_err(|e| format!("can't resolve {}: {e}", folder.display()))?;
    if canonical != folder {
        return Err(format!("{} isn't its own canonical path", folder.display()));
    }
    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("can't read {}: {e}", folder.display()))?;
    if !meta.is_dir() {
        return Err(format!("{} isn't a folder", folder.display()));
    }
    if meta.uid() != owner {
        return Err(format!(
            "{} is uid {}'s, not {whose} (uid {owner})",
            folder.display(),
            meta.uid()
        ));
    }
    Ok(canonical)
}

/// The home the project's dispatcher keeps, which must be the agents' user's: the folder under
/// one that isn't mounted is root's.
fn checked_home(project: &Project, homes: &Path) -> Result<PathBuf, String> {
    // SAFETY: getuid can't fail.
    let agent = unsafe { libc::getuid() };
    checked_folder(&project.home(homes), agent, "the agents' user's").map_err(|e| {
        format!(
            "the dispatcher's home isn't ready: {e}; `sudo ./home.sh {}` in loop/boxes makes and mounts it",
            project.repo
        )
    })
}

/// A worktree's `.git` must be a file of the worktree's owner naming the project's repository:
/// a folder there would be a repository of its own, whose settings git would read.
fn git_file(worktree: &Path) -> Result<(), String> {
    let git = worktree.join(".git");
    let refused = |why: String| {
        format!(
            "{} must be a git worktree's .git file, owned by the worktree's owner: {why}",
            git.display()
        )
    };
    let meta = std::fs::symlink_metadata(&git).map_err(|e| refused(e.to_string()))?;
    let owner = std::fs::metadata(worktree)
        .map_err(|e| format!("can't read {}: {e}", worktree.display()))?
        .uid();
    if !meta.file_type().is_file() {
        return Err(refused("it isn't a file".into()));
    }
    if meta.uid() != owner {
        return Err(refused(format!("uid {} owns it", meta.uid())));
    }
    Ok(())
}

/// A variable that may be absent. One that is set must be UTF-8.
/// The session's thread, if V3 Studio named one.
fn thread_from_env() -> Result<Option<String>, String> {
    let thread = optional_env("T3CODE_THREAD_ID")?;
    if let Some(thread) = &thread {
        names::thread_id(thread)?;
    }
    Ok(thread)
}

fn optional_env(name: &str) -> Result<Option<String>, String> {
    match std::env::var_os(name) {
        None => Ok(None),
        Some(value) => value
            .into_string()
            .map(Some)
            .map_err(|_| format!("{name} isn't UTF-8")),
    }
}

fn secret_from_env(name: &str) -> Result<String, String> {
    let value = std::env::var(name).map_err(|_| format!("{name} isn't set"))?;
    names::secret(name, &value)?;
    Ok(value)
}

fn box_name() -> Result<String, String> {
    let mut bytes = [0u8; 8];
    // SAFETY: `bytes` is valid for its length.
    let n = unsafe { libc::getrandom(bytes.as_mut_ptr().cast(), bytes.len(), 0) };
    if n != bytes.len() as isize {
        return Err("can't read random bytes".into());
    }
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!("loop-box-{hex}"))
}

fn passwd(name: Option<&CStr>, uid: u32) -> Result<(u32, PathBuf), String> {
    // SAFETY: an all-zero passwd is a valid value for getpw*_r to fill.
    let mut pw: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    let mut buf = vec![0 as libc::c_char; 16 * 1024];
    // SAFETY: every pointer is valid for the call, and `buf` for its length.
    let rc = unsafe {
        match name {
            Some(name) => libc::getpwnam_r(
                name.as_ptr(),
                &mut pw,
                buf.as_mut_ptr(),
                buf.len(),
                &mut found,
            ),
            None => libc::getpwuid_r(uid, &mut pw, buf.as_mut_ptr(), buf.len(), &mut found),
        }
    };
    if rc != 0 || found.is_null() {
        return Err("no such user".into());
    }
    // SAFETY: getpw*_r filled `pw`, whose strings live in `buf`. The home's bytes as they are:
    // a path needn't be UTF-8.
    let home = unsafe { CStr::from_ptr(pw.pw_dir) }.to_bytes().to_vec();
    Ok((pw.pw_uid, PathBuf::from(OsString::from_vec(home))))
}

pub fn uid_of(user: &str) -> Result<u32, String> {
    let name = CString::new(user).map_err(|_| format!("{user:?} isn't a user's name"))?;
    passwd(Some(&name), 0)
        .map(|(uid, _)| uid)
        .map_err(|_| format!("there is no user {user:?}; run the setup first"))
}

fn home_of(uid: u32) -> Result<PathBuf, String> {
    passwd(None, uid).map(|(_, home)| home)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_silent_exit_1_is_a_missing_image() {
        assert_eq!(image_check(Some(0), b""), ImageCheck::Present);
        assert_eq!(image_check(Some(1), b""), ImageCheck::Absent);
        assert_eq!(image_check(Some(1), b" \n"), ImageCheck::Absent);
        let chdir = b"cannot chdir to /home/o/wt: Permission denied\n";
        assert_eq!(
            image_check(Some(1), chdir),
            ImageCheck::Failed(": cannot chdir to /home/o/wt: Permission denied".into())
        );
        assert_eq!(
            image_check(Some(125), b"Error: database is locked"),
            ImageCheck::Failed(": Error: database is locked".into())
        );
        assert_eq!(
            image_check(Some(125), b""),
            ImageCheck::Failed(String::new())
        );
        assert_eq!(image_check(None, b""), ImageCheck::Failed(String::new()));
    }

    #[test]
    fn podman_works_in_a_folder_anyone_can_enter() {
        let config: Config = serde_json::from_str(include_str!("../config.example.json")).unwrap();
        assert_eq!(
            podman_command(&config).get_current_dir(),
            Some(Path::new("/"))
        );
    }
}
