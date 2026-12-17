//! `relay PROGRAM ARGS…`, the box image's entrypoint. First it makes the box's checkout in its
//! working folder, the box's own volume, when the launcher names one. The box has no network but
//! its loopback, so the relay listens there, at the address the image's `HTTPS_PROXY` names, and
//! carries each connection to the egress proxy's socket, which the launcher mounts into the box.
//! Then it runs the provider's program as its child, passing on its signals, and exits as the
//! program did.

use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Command, ExitCode};

use loop_box::checkout::{self, BOX_OBJECTS};
use loop_box::proxy::BOX_SOCKET;

/// Where the box's tools send their proxy requests.
const LISTEN: &str = "127.0.0.1:3128";

/// The signals passed on to the program.
const FORWARDED: [libc::c_int; 7] = [
    libc::SIGTERM,
    libc::SIGINT,
    libc::SIGHUP,
    libc::SIGQUIT,
    libc::SIGUSR1,
    libc::SIGUSR2,
    libc::SIGWINCH,
];

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let Some(program) = args.next() else {
        eprintln!("loop-box-relay: usage: relay PROGRAM ARGS…");
        return ExitCode::from(125);
    };
    if let Err(e) = make_checkout() {
        eprintln!("loop-box-relay: can't make the box's checkout: {e}");
        return ExitCode::from(125);
    }
    // Another socket and address only for the relay's own tests; podman sets the box's
    // environment, and the image sets neither.
    let socket = std::env::var_os("LOOP_BOX_PROXY_SOCKET").unwrap_or_else(|| BOX_SOCKET.into());
    let listen = std::env::var("LOOP_BOX_RELAY_LISTEN").unwrap_or_else(|_| LISTEN.into());
    let listener = match TcpListener::bind(&listen) {
        Ok(listener) => listener,
        Err(e) => {
            eprintln!("loop-box-relay: can't listen on {listen}: {e}");
            return ExitCode::from(125);
        }
    };
    // Blocked here, before any thread starts, so every thread inherits the mask and the main
    // thread alone takes them, by sigwait.
    let set = signal_set();
    // SAFETY: a valid set, and no handler is involved.
    unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut()) };
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let socket = socket.clone();
            std::thread::spawn(move || relay(stream, &socket));
        }
    });
    let mut command = Command::new(program);
    command.args(args);
    // SAFETY: only sigprocmask, which is async-signal-safe, between fork and exec.
    unsafe {
        command.pre_exec(|| {
            let mut empty: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut empty);
            if libc::sigprocmask(libc::SIG_SETMASK, &empty, std::ptr::null_mut()) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            eprintln!("loop-box-relay: can't start the program: {e}");
            return ExitCode::from(if e.kind() == io::ErrorKind::NotFound {
                127
            } else {
                126
            });
        }
    };
    let pid = child.id() as libc::pid_t;
    loop {
        let mut sig: libc::c_int = 0;
        // SAFETY: a valid set and an out-parameter.
        if unsafe { libc::sigwait(&set, &mut sig) } != 0 {
            continue;
        }
        if sig != libc::SIGCHLD {
            // SAFETY: signalling our own child.
            unsafe { libc::kill(pid, sig) };
            continue;
        }
        let mut status: libc::c_int = 0;
        // SAFETY: an out-parameter for our own child's status.
        let got = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
        if got == pid {
            let code = if libc::WIFEXITED(status) {
                libc::WEXITSTATUS(status)
            } else if libc::WIFSIGNALED(status) {
                128 + libc::WTERMSIG(status)
            } else {
                continue;
            };
            return ExitCode::from(code as u8);
        }
    }
}

/// The launcher names the commit, branch and repo; without a commit there's no checkout to make.
fn make_checkout() -> Result<(), String> {
    let Some(commit) = text("LOOP_BOX_COMMIT")? else {
        return Ok(());
    };
    let branch = text("LOOP_BOX_BRANCH")?.unwrap_or_default();
    let repo = text("LOOP_BOX_REPO")?.unwrap_or_default();
    // Other objects only for the relay's own tests, as with the socket.
    let objects = text("LOOP_BOX_OBJECTS")?.unwrap_or_else(|| BOX_OBJECTS.into());
    let here = std::env::current_dir().map_err(|e| format!("no working folder: {e}"))?;
    checkout::make(
        &here,
        &objects,
        &commit,
        Some(branch.as_str()).filter(|b| !b.is_empty()),
        &repo,
    )
}

/// A variable the launcher set, which must be text if it is set at all.
fn text(name: &str) -> Result<Option<String>, String> {
    match std::env::var(name) {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => Err(format!("{name} isn't text")),
    }
}

fn signal_set() -> libc::sigset_t {
    // SAFETY: the set is initialised by sigemptyset before use.
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for sig in FORWARDED {
            libc::sigaddset(&mut set, sig);
        }
        libc::sigaddset(&mut set, libc::SIGCHLD);
        set
    }
}

/// Carries one connection to the proxy's socket and back, bytes as they are.
fn relay(tcp: TcpStream, socket: &std::ffi::OsStr) {
    let Ok(unix) = UnixStream::connect(socket) else {
        let mut tcp = tcp;
        let text = "loop-box-relay: the box has no proxy socket\n";
        let _ = write!(
            tcp,
            "HTTP/1.1 502 Bad Gateway\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
            text.len()
        );
        // Read what the client sent before closing, so the answer isn't lost to a reset.
        let _ = tcp.shutdown(Shutdown::Write);
        let _ = tcp.set_read_timeout(Some(std::time::Duration::from_secs(1)));
        let _ = io::copy(&mut (&tcp).take(64 * 1024), &mut io::sink());
        return;
    };
    let (Ok(tcp_back), Ok(unix_back)) = (tcp.try_clone(), unix.try_clone()) else {
        return;
    };
    let out = std::thread::spawn(move || {
        copy(tcp, unix);
    });
    copy(unix_back, tcp_back);
    let _ = out.join();
}

trait Close {
    fn shut(&self, how: Shutdown);
}

impl Close for TcpStream {
    fn shut(&self, how: Shutdown) {
        let _ = self.shutdown(how);
    }
}

impl Close for UnixStream {
    fn shut(&self, how: Shutdown) {
        let _ = self.shutdown(how);
    }
}

/// Copies one way. A side that ends its sending is passed on as just that, so the other way
/// still carries the answer; a failure ends both ways.
fn copy(mut from: impl Read + Close, mut to: impl Write + Close) {
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        match from.read(&mut buf) {
            Ok(0) => {
                to.shut(Shutdown::Write);
                return;
            }
            Ok(n) => {
                if to.write_all(&buf[..n]).is_err() {
                    break;
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
    from.shut(Shutdown::Both);
    to.shut(Shutdown::Both);
}
