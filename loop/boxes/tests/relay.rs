//! The box image's entrypoint, outside a box: it runs the program as its child, passes on its
//! signals and exit code, and carries connections on its port to the proxy's socket.

mod common;

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use common::{TEST_LIMIT, skip, watch};

/// A relay listening on a port of its own: the box's port may be taken outside a box.
fn relay() -> (Command, String) {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let listen = format!("127.0.0.1:{port}");
    let mut command = Command::new(env!("CARGO_BIN_EXE_loop-box-relay"));
    command.env("LOOP_BOX_RELAY_LISTEN", &listen);
    (command, listen)
}

fn wait_for_port(listen: &str) -> TcpStream {
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        match TcpStream::connect(listen) {
            Ok(stream) => return stream,
            Err(_) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => panic!("the relay never listened: {e}"),
        }
    }
}

fn finish(mut child: Child) -> i32 {
    let status = child.wait().unwrap();
    status.code().unwrap()
}

#[test]
fn passes_the_program_s_exit_code_and_output() {
    let _watch = watch(TEST_LIMIT, None);
    let out = relay()
        .0
        .args(["sh", "-c", "echo out; echo err >&2; exit 7"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(7));
    assert_eq!(out.stdout, b"out\n");
    assert_eq!(out.stderr, b"err\n");
    let killed = relay()
        .0
        .args(["sh", "-c", "kill -KILL $$"])
        .status()
        .unwrap();
    assert_eq!(killed.code(), Some(128 + 9));
    let missing = relay().0.arg("/no/such/program").status().unwrap();
    assert_eq!(missing.code(), Some(127));
    assert_eq!(relay().0.status().unwrap().code(), Some(125));
}

#[test]
fn passes_a_signal_on_to_the_program() {
    let _watch = watch(TEST_LIMIT, None);
    let child = relay()
        .0
        .args([
            "sh",
            "-c",
            "trap 'exit 42' TERM; echo ready; while :; do sleep 0.05; done",
        ])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut child = child;
    let mut ready = [0u8; 6];
    child
        .stdout
        .as_mut()
        .unwrap()
        .read_exact(&mut ready)
        .unwrap();
    // SAFETY: signalling the relay this test started.
    unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(finish(child), 42);
}

#[test]
fn answers_502_when_the_box_has_no_proxy_socket() {
    let _watch = watch(TEST_LIMIT, None);
    let (mut command, listen) = relay();
    let child = command
        .env("LOOP_BOX_PROXY_SOCKET", "/nonexistent/proxy.sock")
        .args(["sleep", "5"])
        .spawn()
        .unwrap();
    let mut stream = wait_for_port(&listen);
    stream
        .write_all(b"CONNECT github.com:443 HTTP/1.1\r\n\r\n")
        .unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).unwrap();
    assert!(answer.starts_with("HTTP/1.1 502"), "{answer}");
    let mut child = child;
    child.kill().unwrap();
    child.wait().unwrap();
}

#[test]
fn carries_a_connection_to_the_proxy_socket_and_back() {
    let _watch = watch(TEST_LIMIT, None);
    use std::os::unix::net::UnixListener;
    let dir = std::env::temp_dir().join(format!("loop-box-relay-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path: PathBuf = dir.join("proxy.sock");
    let _ = std::fs::remove_file(&path);
    let listener = match UnixListener::bind(&path) {
        Ok(listener) => listener,
        Err(e) => {
            skip(&format!("can't make a Unix socket here: {e}"));
            return;
        }
    };
    let proxy = std::thread::spawn(move || {
        // The proxy answers only once the box has ended its sending: a half-close is passed on
        // as just that, and the answer still comes back.
        let (mut conn, _) = listener.accept().unwrap();
        let mut got = Vec::new();
        conn.read_to_end(&mut got).unwrap();
        conn.write_all(b"echo:").unwrap();
        conn.write_all(&got).unwrap();
    });
    let (mut command, listen) = relay();
    let child = command
        .env("LOOP_BOX_PROXY_SOCKET", &path)
        .args(["sleep", "5"])
        .spawn()
        .unwrap();
    let mut stream = wait_for_port(&listen);
    stream.write_all(b"hello").unwrap();
    stream.shutdown(std::net::Shutdown::Write).unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).unwrap();
    assert_eq!(answer, b"echo:hello");
    proxy.join().unwrap();
    let mut child = child;
    child.kill().unwrap();
    child.wait().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}
