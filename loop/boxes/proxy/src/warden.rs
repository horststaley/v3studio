//! Asks the warden whose a proxy ticket is, over its Unix socket. The warden hands each ticket's
//! session to one asking only: a ticket opens one box's socket, once.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::secret::wipe;

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_REPLY: u64 = 64 * 1024;

/// The session a ticket was issued for, as the warden says.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct TicketSession {
    pub run: String,
    pub step: String,
    pub repo: String,
    /// Unix seconds.
    pub expires_at: u64,
}

pub trait Warden: Send + Sync {
    /// Claims `ticket`: its session, or why not. A ticket is claimed once.
    fn claim(&self, ticket: &str) -> Result<TicketSession, String>;
}

pub struct SocketWarden<'a> {
    pub socket: &'a Path,
}

#[derive(Serialize)]
struct Ask<'a> {
    op: &'static str,
    ticket: &'a str,
}

#[derive(Deserialize)]
struct Reply {
    decision: String,
    #[serde(default)]
    reasons: Vec<String>,
    session: Option<TicketSession>,
}

/// A proxy ticket as the warden makes them: `wpt_` and 64 lowercase hex digits.
pub fn ticket_shape(ticket: &str) -> bool {
    ticket.len() == 68
        && ticket.starts_with("wpt_")
        && ticket[4..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl Warden for SocketWarden<'_> {
    fn claim(&self, ticket: &str) -> Result<TicketSession, String> {
        if !ticket_shape(ticket) {
            return Err("that isn't a proxy ticket".into());
        }
        let mut stream = UnixStream::connect(self.socket)
            .map_err(|e| format!("can't reach the warden: {}", e.kind()))?;
        stream
            .set_read_timeout(Some(TIMEOUT))
            .and_then(|()| stream.set_write_timeout(Some(TIMEOUT)))
            .map_err(|e| format!("can't set the warden socket's timeouts: {}", e.kind()))?;
        let mut line = serde_json::to_vec(&Ask {
            op: "ticket",
            ticket,
        })
        .expect("a request serializes");
        line.push(b'\n');
        let sent = stream.write_all(&line);
        wipe(&mut line);
        sent.map_err(|e| format!("can't ask the warden: {}", e.kind()))?;
        read_reply(BufReader::new(stream.take(MAX_REPLY)))
    }
}

pub fn read_reply(mut reader: impl BufRead) -> Result<TicketSession, String> {
    let mut reply = Vec::new();
    reader
        .read_until(b'\n', &mut reply)
        .map_err(|e| format!("no whole answer from the warden: {}", e.kind()))?;
    if reply.last() != Some(&b'\n') {
        return Err("no whole answer from the warden".into());
    }
    let reply: Reply = serde_json::from_slice(&reply)
        .map_err(|_| "the warden's answer doesn't parse".to_owned())?;
    match (reply.decision.as_str(), reply.session) {
        ("allow", Some(session)) => Ok(session),
        _ => Err(format!(
            "the warden refused the ticket: {}",
            reply.reasons.join("; ")
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_warden_s_answer() {
        let ok = br#"{"decision":"allow","reasons":[],"session":{"run":"r","step":"s","repo":"o/r","expires_at":5}}
"#;
        assert_eq!(read_reply(&ok[..]).unwrap().repo, "o/r");
        let no = br#"{"decision":"deny","reasons":["claimed already"]}
"#;
        assert!(read_reply(&no[..]).unwrap_err().contains("claimed already"));
        assert!(read_reply(&br#"{"decision":"allow"}"#[..]).is_err());
        assert!(read_reply(&b"{\"decision\":\"allow\"}\n"[..]).is_err());
    }

    #[test]
    fn knows_a_ticket_s_shape() {
        assert!(ticket_shape(&format!("wpt_{}", "0a".repeat(32))));
        assert!(!ticket_shape(&format!("wpt_{}", "0A".repeat(32))));
        assert!(!ticket_shape(&format!("wpt_{}\n", "0a".repeat(32))));
        assert!(!ticket_shape("ghs_x"));
    }
}
