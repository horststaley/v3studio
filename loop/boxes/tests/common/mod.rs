//! A test bed: the binary installed beside its config, with stand-ins for sudo, podman and the
//! provider that record what they were given.
#![allow(dead_code)]

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use loop_box::checkout::BOX_OBJECTS;

pub const IMAGE: &str = "mirror.gcr.io/library/alpine@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab";
pub const RUN: &str = "run-41";
pub const STEP: &str = "review/2/glm";
/// The box's `GH_TOKEN`: no token of GitHub's reaches the launcher or the box.
#[allow(unused_imports)]
pub use loop_box::launch::GH_PLACEHOLDER;
pub const TICKET: &str = "wpt_testticket0123456789";
/// The role the bed's project has an image for.
pub const ROLE: &str = "builder";
/// The bed's worktree's branch.
pub const BRANCH: &str = "loop/bed-1";
/// As V3 Studio makes them: `encodeURIComponent` leaves `%`, `!`, `'`, `(` and `)`.
pub const THREAD: &str = "node:delegated-task:command%3Amcp%3Af3c8%3Adelegate-task%3A(it's)!";

/// In CI every test must run: a missing tool or a sandbox that refuses one fails instead.
pub fn skip(why: &str) -> bool {
    if std::env::var_os("LOOP_BOX_CI").is_some() {
        panic!("LOOP_BOX_CI is set, so this can't be skipped: {why}");
    }
    eprintln!("skipped: {why}");
    true
}

pub fn me() -> String {
    let out = Command::new("id").arg("-un").output().unwrap();
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

pub struct Bed {
    pub root: PathBuf,
    pub libexec: PathBuf,
    pub bin: PathBuf,
    /// The project's main checkout, a real repository with one commit.
    pub repo: PathBuf,
    /// A linked worktree of it, on [`BRANCH`] at [`Bed::commit`].
    pub worktree: PathBuf,
    pub commit: String,
    /// The stand-in provider, as the host sees it.
    pub stub: PathBuf,
    pub record: PathBuf,
    /// The egress proxy's folder: its control socket and the boxes' sockets. Short, as a socket's
    /// path must be.
    pub proxy_dir: PathBuf,
    /// The stand-in proxy, where Unix sockets can be made.
    pub proxy: Option<FakeProxy>,
    /// Ends the whole test binary, saying which test and what it ran, if this test outlives
    /// [`TEST_LIMIT`].
    watch: Watch,
}

/// The longest a test with a bed may run, real podman's first pull included. The test harness has
/// no timeout of its own, and a hung test would otherwise hold CI until its job's limit.
pub const TEST_LIMIT: Duration = Duration::from_secs(300);
/// The longest one command a test starts through [`run_with`] may run before it is killed.
pub const RUN_LIMIT: Duration = Duration::from_secs(240);

/// Ends the whole test binary, naming the test that made it, if it isn't dropped within its
/// limit. The test harness has no timeout of its own: without this a hung test holds the run.
pub struct Watch(Arc<AtomicBool>);

/// Starts a [`Watch`] on the calling test, which shows `record` (what its stand-ins were given)
/// if it fires.
pub fn watch(limit: Duration, record: Option<PathBuf>) -> Watch {
    let done = Arc::new(AtomicBool::new(false));
    let test = std::thread::current()
        .name()
        .unwrap_or("a test")
        .to_string();
    let watching = done.clone();
    std::thread::spawn(move || {
        let end = Instant::now() + limit;
        while Instant::now() < end {
            if watching.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        if watching.load(Ordering::SeqCst) {
            return;
        }
        eprintln!("{test} still running after {limit:?}, so the tests end here");
        if let Some(record) = record {
            show_record(&record);
        }
        std::process::exit(124);
    });
    Watch(done)
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// What the stand-ins were given (not the environments they recorded, which may hold the
/// runner's own).
fn show_record(record: &Path) {
    let mut names: Vec<_> = fs::read_dir(record)
        .map(|dir| dir.flatten().map(|e| e.file_name()).collect())
        .unwrap_or_default();
    names.sort();
    eprintln!("  recorded {names:?}");
    for name in names {
        let name = name.to_string_lossy();
        if name.ends_with(".args") {
            let bytes = fs::read(record.join(&*name)).unwrap_or_default();
            let args: Vec<_> = bytes
                .split(|b| *b == 0)
                .filter(|a| !a.is_empty())
                .map(String::from_utf8_lossy)
                .collect();
            eprintln!("  {name}: {args:?}");
        }
    }
}

/// What the stand-in proxy answers an `open`.
#[derive(Clone)]
pub enum Answer {
    /// As the proxy does: a new socket for the bed's ticket, once.
    Open,
    /// Allows, naming this socket.
    Socket(String),
    Deny,
}

/// The egress proxy's control socket, answering as `answer` says and recording what it is sent
/// and the sockets it makes.
pub struct FakeProxy {
    pub answer: Arc<Mutex<Answer>>,
    pub tickets: Arc<Mutex<Vec<String>>>,
    pub made: Arc<Mutex<Vec<PathBuf>>>,
}

impl FakeProxy {
    fn start(dir: &Path) -> Result<FakeProxy, String> {
        let listener = UnixListener::bind(dir.join("control.sock")).map_err(|e| e.to_string())?;
        let proxy = FakeProxy {
            answer: Arc::new(Mutex::new(Answer::Open)),
            tickets: Arc::default(),
            made: Arc::default(),
        };
        let (answer, tickets, made) = (
            proxy.answer.clone(),
            proxy.tickets.clone(),
            proxy.made.clone(),
        );
        let dir = dir.to_path_buf();
        // The tickets it has made a socket for: each opens one, once.
        let mut claimed: Vec<String> = Vec::new();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut line = String::new();
                if BufReader::new(&stream).read_line(&mut line).is_err() {
                    continue;
                }
                let asked: serde_json::Value = serde_json::from_str(&line).unwrap_or_default();
                let ticket = asked["ticket"].as_str().unwrap_or_default().to_string();
                let first = !claimed.contains(&ticket);
                tickets.lock().unwrap().push(ticket.clone());
                let answer = answer.lock().unwrap().clone();
                let reply = match answer {
                    Answer::Open if asked["op"] == "open" && ticket == TICKET && first => {
                        let n = made.lock().unwrap().len();
                        let path = dir.join(format!("box-{:032x}.sock", n + 1));
                        let box_socket = UnixListener::bind(&path).unwrap();
                        // Like the proxy, a box's socket answers; this one says so, and nothing more.
                        std::thread::spawn(move || {
                            for conn in box_socket.incoming().flatten() {
                                let _ = (&conn).write_all(b"proxied\n");
                            }
                        });
                        made.lock().unwrap().push(path.clone());
                        claimed.push(ticket);
                        serde_json::json!({"decision": "allow", "reasons": [], "socket": path})
                    }
                    Answer::Socket(path) => {
                        serde_json::json!({"decision": "allow", "reasons": [], "socket": path})
                    }
                    _ => serde_json::json!({"decision": "deny", "reasons": ["no such ticket"]}),
                };
                let _ = writeln!(stream, "{reply}");
            }
        });
        Ok(proxy)
    }

    pub fn answer(&self, answer: Answer) {
        *self.answer.lock().unwrap() = answer;
    }
}

pub struct Options {
    /// The real podman's path, or none for the recording stand-in.
    pub podman: Option<PathBuf>,
    pub time_limit_secs: u64,
    /// The provider's program inside the box; the stub in the worktree when none.
    pub box_program: Option<String>,
    pub image: String,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            podman: None,
            time_limit_secs: 14400,
            box_program: None,
            image: IMAGE.into(),
        }
    }
}

/// Writes an executable as a child process does, never through a descriptor of this one. Tests run
/// in threads, and a child another thread forks meanwhile holds a copy of every descriptor open
/// here until its exec; while it does, an exec of a file open for writing fails "text file busy".
/// `install` writes the file in its own process, whose descriptors no fork here inherits.
fn install_exec(from: &Path, to: &Path) {
    let out = Command::new("install")
        .args(["-m", "0755"])
        .arg(from)
        .arg(to)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "install {}: {}",
        to.display(),
        show(&out)
    );
}

fn write_exec(path: &Path, text: &str) {
    // The text is never run, so a descriptor of it left in a forked child is harmless.
    let text_path = path.with_extension("text");
    fs::write(&text_path, text).unwrap();
    install_exec(&text_path, path);
    fs::remove_file(&text_path).unwrap();
}

/// What a command did, for a failed assertion: enough to tell a refusal from a race.
pub fn show(out: &Output) -> String {
    use std::os::unix::process::ExitStatusExt;
    format!(
        "exit {:?}, signal {:?}\n--- stdout ---\n{}\n--- stderr ---\n{}",
        out.status.code(),
        out.status.signal(),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

impl Bed {
    pub fn new(name: &str) -> Bed {
        Bed::with(name, Options::default())
    }

    pub fn with(name: &str, options: Options) -> Bed {
        static N: AtomicUsize = AtomicUsize::new(0);
        let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!(
            "bed-{name}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&root);
        let proxy_dir = std::env::temp_dir().join(format!(
            "lbp-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&proxy_dir);
        fs::create_dir_all(&proxy_dir).unwrap();
        let proxy = FakeProxy::start(&proxy_dir).ok();
        let libexec = root.join("libexec");
        let fakes = root.join("fakes");
        let worktrees = root.join("worktrees/proj");
        let worktree = worktrees.join("wt-1");
        let repo = root.join("repo");
        for dir in [&libexec, &fakes, &worktrees, &repo] {
            fs::create_dir_all(dir).unwrap();
        }
        for dir in [&root, &libexec] {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o755)).unwrap();
        }
        // The project's checkout, and a worktree of it as V3 Studio makes one.
        fs::write(repo.join("README"), "from the owner's repo\n").unwrap();
        git(&repo, &["init", "--quiet"]);
        git(&repo, &["add", "README"]);
        git(&repo, &["commit", "--quiet", "-m", "start"]);
        git(
            &repo,
            &[
                "worktree",
                "add",
                "--quiet",
                "-b",
                BRANCH,
                worktree.to_str().unwrap(),
            ],
        );
        let commit = git(&repo, &["rev-parse", "HEAD"]);
        // What the stand-ins record and the stub's orders, beside the objects: the one folder of
        // the host a real box sees, read-only there. git ignores a folder of another name there.
        let control = repo.join(".git/objects/bed");
        let record = control.join("record");
        fs::create_dir_all(&record).unwrap();
        let bin = libexec.join("loop-box");
        install_exec(Path::new(env!("CARGO_BIN_EXE_loop-box")), &bin);
        symlink(&bin, libexec.join("loop-box-claude")).unwrap();

        let r = record.display();
        // sudo: checks the launcher's form, then runs the command with only env_keep's variables,
        // as env_reset does, and the caller's uid in SUDO_UID, as sudo sets it.
        write_exec(
            &fakes.join("sudo"),
            &format!(
                r#"#!/bin/bash
printf '%s\0' "$@" > {r}/sudo.args
tr '\0' '\n' < /proc/$$/environ | cut -d= -f1 | sort > {r}/sudo.env
[[ $1 == -n && $2 == -u && $4 == -- ]] || {{ echo "fake sudo: unexpected form" >&2; exit 1; }}
shift 4
keep=()
for name in LOOP_BOX_PROXY_TICKET T3CODE_THREAD_ID; do
  [[ -n ${{!name+x}} ]] && keep+=("$name=${{!name}}")
done
exec env -i PATH=/usr/bin:/bin "${{keep[@]}}" SUDO_UID="$(id -u)" "$@"
"#
            ),
        );
        // podman: like rootless podman, refuses a working folder it can't enter by its path, then
        // records its arguments and folder under its command's name; `run` starts the entrypoint
        // with the variables named by --env, in --workdir; `ps` prints the bed's list; `rm` only
        // records; `image exists` fails as `podman-fails` says, with its exit code.
        write_exec(
            &fakes.join("podman"),
            &format!(
                r#"#!/bin/bash
here=$(pwd -P)
cd "$here" 2>/dev/null || {{ echo "cannot chdir to $here: Permission denied" >&2; exit 1; }}
all=("$@")
while [[ $1 == --* ]]; do shift; done
printf '%s\0' "${{all[@]}}" > {r}/podman-$1.args
env > {r}/podman-$1.env
echo "$here" > {r}/podman-$1.cwd
case $1 in
  ps) cat {control}/podman-ps.json 2>/dev/null || echo '[]'; exit 0 ;;
  rm) exit 0 ;;
  image) [[ -e {control}/podman-fails ]] && {{ echo "fake podman: storage is broken" >&2; exit "$(cat {control}/podman-fails)"; }}
    [[ -e {control}/no-image ]] && exit 1; exit 0 ;;
  pull) [[ -e {control}/no-image ]] && {{ echo "fake podman: no such image" >&2; exit 125; }}; exit 0 ;;
  run) ;;
  *) exit 125 ;;
esac
shift
envs=() dir=
while [[ $# -gt 0 && $1 != {image} ]]; do
  case $1 in
    --env=*=*) envs+=("${{1#--env=}}") ;;
    --env=*) n=${{1#--env=}}; envs+=("$n=${{!n}}") ;;
    --entrypoint=*) echo "fake podman: the image's entrypoint is the box's" >&2; exit 125 ;;
    --workdir=*) dir=${{1#--workdir=}} ;;
  esac
  shift
done
# The image, then the program, which the image's entrypoint (the relay) starts.
shift
cd "$dir" && exec env -i PATH=/usr/bin:/bin "${{envs[@]}}" "$@"
"#,
                control = control.display(),
                image = options.image,
            ),
        );
        // The provider: records its arguments, folder and environment, where it can (a real box
        // sees the record read-only), then does what the bed's `mode` file says. It finds the
        // bed's orders beside itself, on the host or in a box.
        let stub = r#"#!/bin/sh
control=$(dirname "$0")
{
  printf '%s\0' "$@" > "$control/record/provider.args"
  pwd > "$control/record/provider.cwd"
  env > "$control/record/provider.env"
} 2>/dev/null
mode=$(cat "$control/mode" 2>/dev/null || echo cat)
case $mode in
  cat) cat; echo "to stderr" >&2; exit "$(cat "$control/exit-code" 2>/dev/null || echo 0)" ;;
  args) printf '%s\0' "$@"; cat; echo "to stderr" >&2; exit "$(cat "$control/exit-code" 2>/dev/null || echo 0)" ;;
  wait) trap 'echo got TERM >&2; exit 143' TERM; echo ready; while :; do sleep 0.1; done ;;
  sleep) echo ready; exec sleep 300 ;;
  run) exec sh -c "$(cat "$control/script")" ;;
esac
"#;
        let stub_path = control.join("stub.sh");
        write_exec(&stub_path, stub);
        // A real box sees the stub where it sees the objects.
        let box_stub = if options.podman.is_some() {
            format!("{BOX_OBJECTS}/bed/stub.sh")
        } else {
            stub_path.display().to_string()
        };

        let podman = options
            .podman
            .clone()
            .unwrap_or_else(|| fakes.join("podman"));
        let config = serde_json::json!({
            "agent_user": me(),
            "owner_uid": me_uid(),
            "warden_socket": root.join("warden.sock"),
            "proxy_socket": proxy_dir.join("control.sock"),
            "sudo": fakes.join("sudo"),
            "podman": podman,
            "limits": { "time_limit_secs": options.time_limit_secs },
            "providers": {
                "claude": {
                    "host_program": stub_path,
                    "box_program": options.box_program.unwrap_or(box_stub),
                }
            },
            "projects": [{
                "worktrees": worktrees,
                "checkout": repo,
                "repo": "o/r",
                "images": { ROLE: options.image },
            }],
        });
        let config_path = libexec.join("config.json");
        fs::write(&config_path, config.to_string()).unwrap();
        fs::set_permissions(&config_path, fs::Permissions::from_mode(0o644)).unwrap();
        let watch = watch(TEST_LIMIT, Some(record.clone()));
        Bed {
            watch,
            root,
            libexec,
            bin,
            repo,
            worktree,
            commit,
            stub: stub_path,
            record,
            proxy_dir,
            proxy,
        }
    }

    /// The stand-in proxy, for a test that starts a box; none, and a skip, where it can't run.
    pub fn proxy(&self) -> Option<&FakeProxy> {
        if self.proxy.is_none() {
            skip("can't make a Unix socket here, so no box can have its proxy socket");
        }
        self.proxy.as_ref()
    }

    /// Changes the bed's config.json.
    pub fn edit_config(&self, edit: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>)) {
        let path = self.libexec.join("config.json");
        let mut config: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        edit(config.as_object_mut().unwrap());
        fs::write(&path, config.to_string()).unwrap();
    }

    /// Gives the bed's project the same image for each of `roles`, and turns homes on. Returns the
    /// project's home, which isn't made yet.
    pub fn with_homes(&self, roles: &[&str]) -> PathBuf {
        let homes = self.root.join("homes");
        self.edit_config(|config| {
            config.insert("homes".into(), homes.to_str().unwrap().into());
            let images = config["projects"][0]["images"].as_object_mut().unwrap();
            let image = images[ROLE].clone();
            for role in roles {
                images.insert((*role).into(), image.clone());
            }
        });
        homes.join("o/r/home")
    }

    /// The bed's orders to the stub, beside it.
    pub fn set(&self, file: &str, text: &str) {
        fs::write(self.stub.with_file_name(file), text).unwrap();
    }

    /// The binary as `loop-box-claude`, the name V3 Studio would start it by.
    pub fn provider(&self) -> Command {
        let mut c = Command::new(self.libexec.join("loop-box-claude"));
        c.current_dir(&self.worktree)
            .env_remove("T3CODE_WORKFLOW_RUN_ID")
            .env_remove("T3CODE_WORKFLOW_STEP")
            .env_remove("T3CODE_WORKFLOW_ROLE")
            .env_remove("T3CODE_THREAD_ID");
        c
    }

    /// The binary as V3 Studio starts it for a workflow step with the bed's role.
    pub fn step(&self) -> Command {
        let mut c = self.provider();
        c.env("T3CODE_WORKFLOW_RUN_ID", RUN)
            .env("T3CODE_WORKFLOW_STEP", STEP)
            .env("T3CODE_WORKFLOW_ROLE", ROLE);
        c
    }

    /// The inner half, as sudo would start it, with the warden's grant in its environment.
    pub fn inner_run(&self, args: &[&str]) -> Command {
        self.inner_run_as(RUN, args)
    }

    pub fn inner_run_as(&self, run: &str, args: &[&str]) -> Command {
        self.inner_run_role(run, ROLE, args)
    }

    pub fn inner_run_role(&self, run: &str, role: &str, args: &[&str]) -> Command {
        let mut c = Command::new(&self.bin);
        c.env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LOOP_BOX_PROXY_TICKET", TICKET)
            .env("T3CODE_THREAD_ID", THREAD)
            .env("SUDO_UID", me_uid().to_string())
            .args(["inner", "run", "claude", run, STEP, role])
            .arg(&self.worktree)
            .args([&self.commit, BRANCH])
            .arg("--")
            .args(args);
        c
    }

    pub fn admin(&self, args: &[&str]) -> Command {
        let mut c = Command::new(&self.bin);
        c.args(args);
        c
    }

    pub fn recorded(&self, name: &str) -> Option<Vec<String>> {
        let bytes = fs::read(self.record.join(name)).ok()?;
        Some(
            bytes
                .split(|b| *b == 0)
                .map(|s| String::from_utf8_lossy(s).into_owned())
                .collect::<Vec<_>>()
                .split_last()
                .map(|(_, rest)| rest.to_vec())
                .unwrap_or_default(),
        )
    }

    pub fn recorded_text(&self, name: &str) -> Option<String> {
        fs::read_to_string(self.record.join(name)).ok()
    }

    /// The provider's environment, as `NAME=value` lines.
    pub fn provider_env(&self, name: &str) -> Option<String> {
        self.recorded_text("provider.env")?
            .lines()
            .find_map(|l| l.strip_prefix(&format!("{name}=")).map(str::to_string))
    }
}

impl Drop for Bed {
    fn drop(&mut self) {
        // A failed test shows what the stand-ins were given.
        if std::thread::panicking() {
            eprintln!("bed {}:", self.root.display());
            show_record(&self.record);
        }
        let _ = fs::remove_dir_all(&self.root);
        let _ = fs::remove_dir_all(&self.proxy_dir);
    }
}

/// A folder in one its user can't search, as the owner's home is to the agents' user: a command
/// [`Shut::start_in`] starts works in it, but nothing it starts can enter it by its path.
/// Opened again when dropped, so declare it after the bed whose folder holds it.
pub struct Shut {
    pub outer: PathBuf,
    pub inner: PathBuf,
}

impl Shut {
    pub fn new(root: &Path) -> Shut {
        let outer = root.join("shut");
        let inner = outer.join("in");
        fs::create_dir_all(&inner).unwrap();
        Shut { outer, inner }
    }

    /// Starts `command` in the inner folder, and shuts the outer one just before it runs.
    pub fn start_in<'a>(&self, command: &'a mut Command) -> &'a mut Command {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::process::CommandExt;
        // Open, for the child to enter, if an earlier command shut it.
        fs::set_permissions(&self.outer, fs::Permissions::from_mode(0o755)).unwrap();
        let outer = std::ffi::CString::new(self.outer.as_os_str().as_bytes()).unwrap();
        command.current_dir(&self.inner);
        // SAFETY: chmod is async-signal-safe, and the closure owns the path it is given.
        unsafe {
            command.pre_exec(move || match libc::chmod(outer.as_ptr(), 0) {
                0 => Ok(()),
                _ => Err(std::io::Error::last_os_error()),
            });
        }
        command
    }
}

impl Drop for Shut {
    fn drop(&mut self) {
        let _ = fs::set_permissions(&self.outer, fs::Permissions::from_mode(0o755));
    }
}

/// Runs `command` with `input` on its stdin, killing it, and failing with what it printed, if it
/// runs past [`RUN_LIMIT`].
pub fn run_with(command: &mut Command, input: &[u8]) -> Output {
    run_within(command, input, RUN_LIMIT)
}

/// As [`run_with`], within `limit`. The command leads a process group of its own, so killing it
/// kills what it started too (a box's provider under sudo and the inner half, say).
pub fn run_within(command: &mut Command, input: &[u8], limit: Duration) -> Output {
    use std::io::{Read, Write};
    use std::os::unix::process::CommandExt;
    let mut child = command
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let input = input.to_vec();
    // Not waited for: a stdin nobody reads ends with the last process holding it.
    std::thread::spawn(move || {
        let _ = stdin.write_all(&input);
    });
    // Read as it comes, so a command killed for running too long still shows what it printed.
    fn collect(
        mut from: impl Read + Send + 'static,
    ) -> (Arc<Mutex<Vec<u8>>>, std::thread::JoinHandle<()>) {
        let got = Arc::new(Mutex::new(Vec::new()));
        let into = got.clone();
        let reader = std::thread::spawn(move || {
            let mut buf = [0; 8192];
            while let Ok(n @ 1..) = from.read(&mut buf) {
                into.lock().unwrap().extend_from_slice(&buf[..n]);
            }
        });
        (got, reader)
    }
    let (stdout, out_reader) = collect(child.stdout.take().unwrap());
    let (stderr, err_reader) = collect(child.stderr.take().unwrap());
    let output = |status| Output {
        status,
        stdout: stdout.lock().unwrap().clone(),
        stderr: stderr.lock().unwrap().clone(),
    };
    let end = Instant::now() + limit;
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() >= end {
            // SAFETY: the group is the child's, which hasn't been waited for.
            unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
            let status = child.wait().unwrap();
            std::thread::sleep(Duration::from_millis(200));
            panic!(
                "{:?} still running after {limit:?}, so killed: {}",
                command.get_program(),
                show(&output(status))
            );
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    // Its output ends when the last process holding it closes it; one it left behind may not.
    let end = Instant::now() + Duration::from_secs(10);
    while !(out_reader.is_finished() && err_reader.is_finished()) {
        if Instant::now() >= end {
            // SAFETY: the group the child led; its pid isn't reused while the group lives.
            unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
            panic!(
                "{:?} ended, but something it started still holds its output: {}",
                command.get_program(),
                show(&output(status))
            );
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    output(status)
}

/// Runs git in `dir` as the bed's owner, with a name to commit as and nothing of this machine's
/// settings; its output, trimmed.
pub fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_AUTHOR_NAME", "bed")
        .env("GIT_AUTHOR_EMAIL", "bed@example.invalid")
        .env("GIT_COMMITTER_NAME", "bed")
        .env("GIT_COMMITTER_EMAIL", "bed@example.invalid")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", show(&out));
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

/// This test's own uid, which the stand-in sudo names as the caller.
pub fn me_uid() -> u32 {
    // SAFETY: getuid can't fail.
    unsafe { libc::getuid() }
}
