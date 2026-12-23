//! Asks the egress proxy for a box's own socket, over the proxy's control socket.
//!
//! The inner half hands the proxy the warden's proxy ticket; the proxy claims it with the warden
//! and makes one socket for that ticket alone, which the box gets mounted and nothing else of the
//! proxy's. The ticket never enters the box.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

use crate::warden::Deadline;

/// Where a box finds its socket. The image's relay listens on the box's loopback and carries
/// each connection here.
pub const BOX_SOCKET: &str = "/run/loop-box/proxy.sock";

/// The proxy has the warden claim the ticket, which mints the session's first token: the proxy
/// waits 90 s at most for that, so this is ample. A launcher that gives up anyway never becomes
/// podman, and the proxy ends the session when it exits.
const REPLY_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_REPLY: u64 = 64 * 1024;

#[derive(Deserialize)]
struct Reply {
    decision: String,
    #[serde(default)]
    reasons: Vec<String>,
    socket: Option<String>,
}

/// The box's own socket for `ticket`, checked to be the proxy's.
pub fn open(control: &Path, ticket: &str) -> Result<PathBuf, String> {
    let stream = UnixStream::connect(control)
        .map_err(|e| format!("can't reach the egress proxy at {}: {e}", control.display()))?;
    stream
        .set_write_timeout(Some(REPLY_TIMEOUT))
        .map_err(|e| format!("can't set the proxy socket's timeouts: {e}"))?;
    let reader = stream
        .try_clone()
        .map_err(|e| format!("can't read the proxy's socket: {e}"))?;
    let socket = ask(
        stream,
        Deadline::new(reader, REPLY_TIMEOUT, "the egress proxy"),
        ticket,
    )?;
    checked_socket(control, &socket)
}

/// One `open` request and its one-line reply: the socket the proxy names.
pub fn ask(mut writer: impl Write, reader: impl Read, ticket: &str) -> Result<String, String> {
    let mut line = serde_json::to_string(&serde_json::json!({ "op": "open", "ticket": ticket }))
        .map_err(|e| format!("can't write the request: {e}"))?;
    line.push('\n');
    let sent = writer
        .write_all(line.as_bytes())
        .and_then(|()| writer.flush());
    wipe(line);
    sent.map_err(|e| format!("can't send the egress proxy the request: {e}"))?;
    let mut reply = Vec::new();
    BufReader::new(reader.take(MAX_REPLY))
        .read_until(b'\n', &mut reply)
        .map_err(|e| format!("no answer from the egress proxy: {e}"))?;
    if reply.last() != Some(&b'\n') {
        return Err("the egress proxy's answer ended early or was too long".into());
    }
    let reply: Reply = serde_json::from_slice(&reply)
        .map_err(|_| "the egress proxy's answer doesn't parse".to_string())?;
    if reply.decision != "allow" {
        let because = if reply.reasons.is_empty() {
            String::new()
        } else {
            format!(": {}", reply.reasons.join("; "))
        };
        return Err(format!(
            "the egress proxy refused the box a socket{because}"
        ));
    }
    reply
        .socket
        .ok_or_else(|| "the egress proxy allowed a socket but named none".into())
}

/// Overwrites a copy of the ticket before it is dropped, as the proxy does its own.
pub fn wipe(text: String) {
    wipe_bytes(&mut text.into_bytes());
}

/// Overwrites bytes that held a secret.
pub fn wipe_bytes(bytes: &mut [u8]) {
    for b in bytes.iter_mut() {
        // SAFETY: `b` is a valid, aligned byte of `bytes`.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

/// A box's socket is `box-<32 lowercase hex>.sock` beside the control socket.
pub fn socket_name(name: &str) -> bool {
    name.strip_prefix("box-")
        .and_then(|rest| rest.strip_suffix(".sock"))
        .is_some_and(|hex| {
            hex.len() == 32
                && hex
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
}

/// Mounts only what the proxy made: a socket, not a link, named as the proxy names a box's, in
/// the control socket's own folder, and owned by the control socket's owner.
fn checked_socket(control: &Path, socket: &str) -> Result<PathBuf, String> {
    let refused = |why: &str| format!("the egress proxy named {socket:?}, which {why}");
    let path = PathBuf::from(socket);
    let (Some(folder), Some(name)) = (path.parent(), path.file_name().and_then(|n| n.to_str()))
    else {
        return Err(refused("isn't a socket's path"));
    };
    // Exactly the folder's path and the name, so the path podman is given is the one checked.
    let beside = control.parent().map(|dir| dir.join(name));
    if Some(folder) != control.parent()
        || !socket_name(name)
        || beside.as_deref().map(Path::as_os_str) != Some(path.as_os_str())
    {
        return Err(refused(
            "isn't a box's socket beside the proxy's control socket",
        ));
    }
    let meta = std::fs::symlink_metadata(&path).map_err(|e| refused(&e.to_string()))?;
    if !meta.file_type().is_socket() {
        return Err(refused("isn't a socket"));
    }
    let owner = std::fs::symlink_metadata(control)
        .map_err(|e| format!("can't read {}: {e}", control.display()))?
        .uid();
    if meta.uid() != owner {
        return Err(refused("isn't the proxy's"));
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(reply: &str) -> (Result<String, String>, String) {
        let mut sent = Vec::new();
        let result = ask(&mut sent, reply.as_bytes(), "wpt_ticket");
        (result, String::from_utf8(sent).unwrap())
    }

    #[test]
    fn sends_the_ticket_and_takes_the_named_socket() {
        let (result, sent) =
            asked("{\"decision\":\"allow\",\"reasons\":[],\"socket\":\"/run/p/box-a.sock\"}\n");
        assert_eq!(result.unwrap(), "/run/p/box-a.sock");
        assert_eq!(sent, "{\"op\":\"open\",\"ticket\":\"wpt_ticket\"}\n");
    }

    #[test]
    fn a_refusal_or_a_broken_answer_gives_no_socket() {
        for reply in [
            "{\"decision\":\"deny\",\"reasons\":[\"claimed already\"]}\n",
            "{\"decision\":\"deny\",\"socket\":\"/run/p/box-a.sock\"}\n",
            "{\"decision\":\"allow\"}\n",
            "{\"decision\":\"allow\",\"socket\":\"/run/p/box-a.sock\"}",
            "",
            "not json\n",
        ] {
            assert!(asked(reply).0.is_err(), "{reply}");
        }
        let refusal = asked("{\"decision\":\"deny\",\"reasons\":[\"claimed already\"]}\n").0;
        assert!(refusal.unwrap_err().ends_with(": claimed already"));
    }

    #[test]
    fn names_only_a_box_s_socket() {
        let hex = "0123456789abcdef0123456789abcdef";
        assert!(socket_name(&format!("box-{hex}.sock")));
        for bad in [
            "control.sock".to_owned(),
            format!("box-{}.sock", hex.to_uppercase()),
            format!("box-{hex}0.sock"),
            format!("box-{hex}.sock.x"),
            format!("x-{hex}.sock"),
        ] {
            assert!(!socket_name(&bad), "{bad}");
        }
    }

    #[test]
    fn refuses_a_socket_outside_the_proxy_s_folder_before_reading_it() {
        let hex = "0123456789abcdef0123456789abcdef";
        let control = Path::new("/run/loop-proxy/control.sock");
        for bad in [
            format!("/run/loop-proxy/sub/box-{hex}.sock"),
            format!("/run/other/box-{hex}.sock"),
            format!("/run/loop-proxy/../loop-proxy/box-{hex}.sock"),
            format!("/run/loop-proxy/./box-{hex}.sock"),
            format!("/run/loop-proxy//box-{hex}.sock"),
            "/run/loop-proxy/control.sock".to_owned(),
            "relative.sock".to_owned(),
            String::new(),
        ] {
            let e = checked_socket(control, &bad).unwrap_err();
            assert!(e.contains("isn't"), "{bad}: {e}");
        }
    }
}
