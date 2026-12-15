use std::fs;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use loop_warden::audit::AuditLog;
use loop_warden::policy::Policies;
use loop_warden::server::{Limits, serve};
use loop_warden::warden::Warden;

const USAGE: &str = "usage: loop-warden [--socket PATH] [--policies DIR] [--audit FILE]

  --socket PATH    Unix socket to listen on (default /run/loop-warden/sock)
  --policies DIR   folder of *.cedar policy files (default /var/lib/loop-warden/policies)
  --audit FILE     append-only audit log (default /var/lib/loop-warden/audit.log)";

struct Options {
    socket: PathBuf,
    policies: PathBuf,
    audit: PathBuf,
}

fn main() -> ExitCode {
    let options = match parse_args(std::env::args().skip(1)) {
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
        socket: PathBuf::from("/run/loop-warden/sock"),
        policies: PathBuf::from("/var/lib/loop-warden/policies"),
        audit: PathBuf::from("/var/lib/loop-warden/audit.log"),
    };
    while let Some(arg) = args.next() {
        let slot = match arg.as_str() {
            "--socket" => &mut options.socket,
            "--policies" => &mut options.policies,
            "--audit" => &mut options.audit,
            "-h" | "--help" => return Ok(None),
            other => return Err(format!("unknown argument {other:?}")),
        };
        *slot = PathBuf::from(args.next().ok_or_else(|| format!("{arg} needs a value"))?);
    }
    Ok(Some(options))
}

fn run(options: &Options) -> Result<(), String> {
    // SAFETY: umask only sets this process's file creation mask.
    unsafe { libc::umask(0o077) };
    private_dir(&options.policies)?;
    let _folder = loop_warden::policy::lock_folder(&options.policies)?;
    let audit_dir = parent(&options.audit)?;
    private_dir(audit_dir)?;
    if fs::symlink_metadata(&options.audit).is_ok() {
        private_file(&options.audit)?;
    }
    let policies = Policies::load(&options.policies)?;
    let audit = AuditLog::open(&options.audit)?;
    let warden = Warden::new(policies, audit);
    let recovered = warden.recover_forbids(unix_now())?;
    if recovered > 0 {
        eprintln!("loop-warden: recorded {recovered} forbid(s) saved without a record");
    }
    let listener = listen(&options.socket)?;
    eprintln!(
        "loop-warden: listening on {}, policy version {}",
        options.socket.display(),
        warden.policy_version()
    );
    serve(listener, Arc::new(warden), Limits::default());
    Ok(())
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn parent(path: &Path) -> Result<&Path, String> {
    match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => Ok(dir),
        _ => Ok(Path::new(".")),
    }
}

fn euid() -> u32 {
    // SAFETY: geteuid has no preconditions.
    unsafe { libc::geteuid() }
}

/// A folder only this user may read or write.
fn private_dir(path: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_dir() {
        return Err(format!("{}: not a folder", path.display()));
    }
    owned_and_private(path, &meta, 0o077)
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

/// Binds the socket, replacing a stale one, and lets the warden's group connect.
fn listen(path: &Path) -> Result<UnixListener, String> {
    let dir = parent(path)?;
    let meta = fs::symlink_metadata(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    if !meta.is_dir() {
        return Err(format!("{}: not a folder", dir.display()));
    }
    owned_and_private(dir, &meta, 0o022)?;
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
    Ok(listener)
}
