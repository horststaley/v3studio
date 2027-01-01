use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use loop_warden::audit::AuditLog;
use loop_warden::config::Config;
use loop_warden::phones::Phones;
use loop_warden::policy::Policies;
use loop_warden::server::{Limits, serve, unix_now};
use loop_warden::warden::Warden;

const USAGE: &str =
    "usage: loop-warden [--socket PATH] [--policies DIR] [--audit FILE] [--config FILE]

  --socket PATH    Unix socket to listen on (default /run/loop-warden/sock)
  --policies DIR   folder of *.cedar policy files (default /var/lib/loop-warden/policies)
  --audit FILE     append-only audit log (default /var/lib/loop-warden/audit.log)
  --config FILE    the config for credentials, spending and the gate; without it, credentials,
                   spend, gate and permit requests are refused

       loop-warden holds [OWNER/REPO#N] [--socket PATH]
       loop-warden hold OWNER/REPO#N [--socket PATH] [--] REASON
       loop-warden release OWNER/REPO#N HOLD [--socket PATH]

  Ask a running warden for the holds in force, or, as root or the warden's own user, hold a PR
  or release one of its holds. Prints the warden's reply. After `--`, every word is an argument.

       loop-warden project RUN --config FILE

  As the warden's own user: print the settings of the project the owner said Yes to in RUN, and
  what the App may do in its repo, or say why there are none. Changes nothing.

       loop-warden root RUN --config FILE

  As the warden's own user: print the command the owner said Yes to as root in RUN, or say why
  there is none. Changes nothing.

       loop-warden phone add CODE [--config FILE]
       loop-warden phone list [--config FILE]
       loop-warden phone remove CODE [--config FILE]

  As root: add the phone whose key has the CODE it shows in Settings, Sharing & access, list the
  phones added, or remove one. Their signature makes the owner's Yes to a command as root or a
  login count. --config is /var/lib/loop-warden/config.json unless given.";

/// Where the warden listens, and the command line sends, unless `--socket` says otherwise.
const DEFAULT_SOCKET: &str = "/run/loop-warden/sock";

/// The config whose owner's phones `loop-warden phone` keeps, unless `--config` says otherwise.
const DEFAULT_CONFIG: &str = "/var/lib/loop-warden/config.json";

/// Longest a CLI request waits for its reply: a hold waits for a gate that is posting, which
/// can take a gate's whole read of its run.
const CLI_WAIT: Duration = Duration::from_secs(180);

struct Options {
    socket: PathBuf,
    policies: PathBuf,
    audit: PathBuf,
    config: Option<PathBuf>,
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if matches!(
        args.first().map(String::as_str),
        Some("holds" | "hold" | "release")
    ) {
        let (socket, request) = match client_request(&args) {
            Ok(asked) => asked,
            Err(why) => {
                eprintln!("loop-warden: {why}\n{USAGE}");
                return ExitCode::from(2);
            }
        };
        return match send(&socket, &request) {
            Ok(true) => ExitCode::SUCCESS,
            Ok(false) => ExitCode::FAILURE,
            Err(why) => {
                eprintln!("loop-warden: {why}");
                ExitCode::FAILURE
            }
        };
    }
    if let Some(what @ ("project" | "root")) = args.first().map(String::as_str) {
        let [_, run, option, config] = args.as_slice() else {
            eprintln!("loop-warden: expected {what} RUN --config FILE\n{USAGE}");
            return ExitCode::from(2);
        };
        if option != "--config" {
            eprintln!("loop-warden: expected {what} RUN --config FILE\n{USAGE}");
            return ExitCode::from(2);
        }
        let path = Path::new(config);
        let report = Config::load(path).and_then(|config| {
            if what == "root" {
                loop_warden::root::report(&config, &Phones::load(path)?, run)
            } else {
                loop_warden::project::report(&config, run)
            }
        });
        return match report {
            Ok(said) => {
                println!("{said}");
                ExitCode::SUCCESS
            }
            Err(why) => {
                eprintln!("loop-warden: {why}");
                ExitCode::FAILURE
            }
        };
    }
    if args.first().is_some_and(|word| word == "phone") {
        let Some((asked, config)) = phone_request(&args[1..]) else {
            eprintln!("loop-warden: expected phone add CODE, list or remove CODE\n{USAGE}");
            return ExitCode::from(2);
        };
        return match phone(&asked, &config) {
            Ok(said) => {
                println!("{said}");
                ExitCode::SUCCESS
            }
            Err(why) => {
                eprintln!("loop-warden: {why}");
                ExitCode::FAILURE
            }
        };
    }
    let options = match parse_args(args.into_iter()) {
        Ok(Some(options)) => options,
        Ok(None) => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(why) => {
            eprintln!("loop-warden: {why}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    match run(&options) {
        Ok(()) => ExitCode::SUCCESS,
        Err(why) => {
            eprintln!("loop-warden: {why}");
            ExitCode::FAILURE
        }
    }
}

fn parse_args(mut args: impl Iterator<Item = String>) -> Result<Option<Options>, String> {
    let mut options = Options {
        socket: PathBuf::from(DEFAULT_SOCKET),
        policies: PathBuf::from("/var/lib/loop-warden/policies"),
        audit: PathBuf::from("/var/lib/loop-warden/audit.log"),
        config: None,
    };
    while let Some(arg) = args.next() {
        let slot = match arg.as_str() {
            "--socket" => &mut options.socket,
            "--policies" => &mut options.policies,
            "--audit" => &mut options.audit,
            "--config" => options.config.insert(PathBuf::new()),
            "-h" | "--help" => return Ok(None),
            other => return Err(format!("unknown argument {other:?}")),
        };
        *slot = PathBuf::from(args.next().ok_or_else(|| format!("{arg} needs a value"))?);
    }
    Ok(Some(options))
}

enum PhoneRequest {
    Add(String),
    List,
    Remove(String),
}

/// What `loop-warden phone` is asked, and the config it is for. A code may be typed with spaces.
fn phone_request(args: &[String]) -> Option<(PhoneRequest, PathBuf)> {
    let mut config = PathBuf::from(DEFAULT_CONFIG);
    let mut words = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if arg == "--config" {
            config = PathBuf::from(rest.next()?);
        } else {
            words.push(arg.as_str());
        }
    }
    let asked = match words.as_slice() {
        ["list"] => PhoneRequest::List,
        ["add", code @ ..] if !code.is_empty() => PhoneRequest::Add(code.concat()),
        ["remove", code @ ..] if !code.is_empty() => PhoneRequest::Remove(code.concat()),
        _ => return None,
    };
    Some((asked, config))
}

fn phone(asked: &PhoneRequest, config: &Path) -> Result<String, String> {
    become_owner_of(config)?;
    // SAFETY: umask only sets this process's file creation mask.
    unsafe { libc::umask(0o077) };
    let read = Config::load(config)?;
    let mut phones = Phones::load(config)?;
    match asked {
        PhoneRequest::Add(code) => phones.add(code, &read.phone_keys()?),
        PhoneRequest::Remove(code) => phones.remove(code),
        PhoneRequest::List => Ok(match phones.lines() {
            lines if lines.is_empty() => "No phone is added.".into(),
            lines => lines.join("\n"),
        }),
    }
}

/// Goes on as the config's own user, for good, when root asks: the warden reads only what is its
/// user's, so that user has to write it. Anyone else goes on as themselves, and can read neither.
fn become_owner_of(config: &Path) -> Result<(), String> {
    if euid() != 0 {
        return Ok(());
    }
    let meta = fs::symlink_metadata(config).map_err(|e| format!("{}: {e}", config.display()))?;
    // SAFETY: each only changes who this process is, and has no other preconditions; no thread
    // runs beside it yet. An empty list of groups may be null.
    let changed = unsafe {
        libc::setgroups(0, std::ptr::null()) == 0
            && libc::setgid(meta.gid()) == 0
            && libc::setuid(meta.uid()) == 0
    };
    if !changed {
        return Err(format!(
            "can't go on as the owner of {}: {}",
            config.display(),
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

/// The socket and the holds, hold or release request the command line asks for.
fn client_request(args: &[String]) -> Result<(PathBuf, serde_json::Value), String> {
    let mut socket = PathBuf::from(DEFAULT_SOCKET);
    let mut words = Vec::new();
    let mut rest = args.iter();
    // After `--`, every word is an argument, so a reason may be `--socket` too.
    let mut options = true;
    while let Some(arg) = rest.next() {
        if options && arg == "--socket" {
            socket = PathBuf::from(rest.next().ok_or("--socket needs a value")?);
        } else if options && arg == "--" {
            options = false;
        } else {
            words.push(arg.as_str());
        }
    }
    let request = match words.as_slice() {
        ["holds"] => serde_json::json!({"op": "holds"}),
        ["holds", pr] => serde_json::json!({"op": "holds", "pr": pr}),
        ["hold", pr, reason] => serde_json::json!({"op": "hold", "pr": pr, "reason": reason}),
        ["release", pr, hold] => {
            let hold: u64 = hold
                .parse()
                .map_err(|_| format!("hold {hold:?} isn't a hold's number"))?;
            serde_json::json!({"op": "release", "pr": pr, "hold": hold})
        }
        _ => return Err("expected holds, hold or release with their arguments".into()),
    };
    Ok((socket, request))
}

/// Sends one request to a running warden and prints its reply. Whether the warden allowed it.
fn send(socket: &Path, request: &serde_json::Value) -> Result<bool, String> {
    let at = |e: std::io::Error| format!("{}: {e}", socket.display());
    let mut stream = UnixStream::connect(socket).map_err(at)?;
    stream.set_read_timeout(Some(CLI_WAIT)).map_err(at)?;
    stream.set_write_timeout(Some(CLI_WAIT)).map_err(at)?;
    stream
        .write_all(format!("{request}\n").as_bytes())
        .map_err(at)?;
    let mut reply = String::new();
    BufReader::new(stream).read_line(&mut reply).map_err(at)?;
    let value: serde_json::Value = serde_json::from_str(&reply)
        .map_err(|e| format!("the warden's reply didn't parse: {e}"))?;
    println!("{}", serde_json::to_string_pretty(&value).unwrap_or(reply));
    Ok(value["decision"] == "allow")
}

fn run(options: &Options) -> Result<(), String> {
    // SAFETY: umask only sets this process's file creation mask.
    unsafe { libc::umask(0o077) };
    private_dir(&options.policies, 0o077)?;
    let _folder = loop_warden::policy::lock_folder(&options.policies)?;
    let audit_dir = parent(&options.audit);
    private_dir(audit_dir, 0o077)?;
    if fs::symlink_metadata(&options.audit).is_ok() {
        private_file(&options.audit)?;
    }
    let policies = Policies::load(&options.policies)?;
    let audit = AuditLog::open(&options.audit)?;
    let mut warden = Warden::new(policies, audit);
    if let Some(config) = &options.config {
        let path = config;
        let config = Config::load(path)?;
        warden = warden.with_credentials(config.credentials()?, unix_now())?;
        eprintln!("loop-warden: credentials and spending configured");
        if let Some(outside) = config.outside(path)? {
            warden = warden.with_outside(outside);
            eprintln!("loop-warden: the gate is configured");
        }
    }
    let recovered = warden.recover_forbids(unix_now())?;
    if recovered > 0 {
        eprintln!("loop-warden: recorded {recovered} policies saved without a record");
    }
    let (listener, _socket_lock) = listen(&options.socket)?;
    eprintln!(
        "loop-warden: listening on {}, policy version {}",
        options.socket.display(),
        warden.policy_version()
    );
    serve(listener, Arc::new(warden), Limits::default());
    Ok(())
}

fn parent(path: &Path) -> &Path {
    match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir,
        _ => Path::new("."),
    }
}

fn euid() -> u32 {
    // SAFETY: geteuid has no preconditions.
    unsafe { libc::geteuid() }
}

/// A folder this user owns, with none of the `forbidden` mode bits.
fn private_dir(path: &Path, forbidden: u32) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_dir() {
        return Err(format!("{}: not a folder", path.display()));
    }
    owned_and_private(path, &meta, forbidden)
}

/// A file only this user may read or write.
fn private_file(path: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{}: not a regular file", path.display()));
    }
    owned_and_private(path, &meta, 0o077)
}

fn owned_and_private(path: &Path, meta: &fs::Metadata, forbidden: u32) -> Result<(), String> {
    if meta.uid() != euid() {
        return Err(format!(
            "{}: not owned by the warden's user",
            path.display()
        ));
    }
    if meta.mode() & forbidden != 0 {
        return Err(format!(
            "{}: mode {:o} lets others in; it must be {:o} or narrower",
            path.display(),
            meta.mode() & 0o7777,
            0o777 & !forbidden
        ));
    }
    Ok(())
}

/// Binds the socket, replacing a stale one, and lets the warden's group connect. Holds a lock
/// file beside it for as long as the returned file is open, so no second warden can take the
/// socket between finding it stale and binding its own.
fn listen(path: &Path) -> Result<(UnixListener, fs::File), String> {
    // Others may read and enter it, so a client in the group can reach the socket.
    private_dir(parent(path), 0o022)?;
    let mut lock_path = path.as_os_str().to_owned();
    lock_path.push(".lock");
    let lock_path = PathBuf::from(lock_path);
    let lock = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .mode(0o600)
        // Not blocking, so something other than a file there fails rather than hangs.
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&lock_path)
        .map_err(|e| format!("{}: {e}", lock_path.display()))?;
    let meta = lock
        .metadata()
        .map_err(|e| format!("{}: {e}", lock_path.display()))?;
    if !meta.is_file() {
        return Err(format!("{}: not a regular file", lock_path.display()));
    }
    // Anyone who could open it could hold its lock and keep every warden from starting.
    owned_and_private(&lock_path, &meta, 0o077)?;
    if lock.try_lock().is_err() {
        return Err(format!(
            "{}: another warden is listening, or starting to",
            path.display()
        ));
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_socket() => {
            // Only a refused connection shows the socket is stale; any other answer may be a live one.
            match UnixStream::connect(path) {
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {}
                Ok(_) => return Err(format!("{}: another warden is listening", path.display())),
                Err(e) => {
                    return Err(format!(
                        "{}: can't tell if it's in use: {e}",
                        path.display()
                    ));
                }
            }
            fs::remove_file(path).map_err(|e| format!("removing stale {}: {e}", path.display()))?;
        }
        Ok(_) => return Err(format!("{}: exists and isn't a socket", path.display())),
        Err(_) => {}
    }
    let listener = UnixListener::bind(path).map_err(|e| format!("{}: {e}", path.display()))?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o660))
        .map_err(|e| format!("{}: {e}", path.display()))?;
    Ok((listener, lock))
}
