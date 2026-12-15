//! Asks the warden for a session's credentials, over its Unix socket.

use std::fmt;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

use serde::Deserialize;

use crate::names;

/// The warden answers within 15 s for each of V3 Studio and GitHub, twice over for V3 Studio.
const REPLY_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_REPLY: u64 = 1024 * 1024;

/// The token and ticket the warden hands one session. Never printed.
pub struct Granted {
    pub token: String,
    pub proxy_ticket: String,
}

impl fmt::Debug for Granted {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Granted(redacted)")
    }
}

#[derive(Deserialize)]
struct Reply {
    decision: String,
    #[serde(default)]
    reasons: Vec<String>,
    credentials: Option<Credentials>,
}

#[derive(Deserialize)]
struct Credentials {
    repo: String,
    token: String,
    proxy_ticket: String,
}

pub fn credentials(socket: &Path, run: &str, step: &str, repo: &str) -> Result<Granted, String> {
    let stream = UnixStream::connect(socket)
        .map_err(|e| format!("can't reach the warden at {}: {e}", socket.display()))?;
    stream
        .set_read_timeout(Some(REPLY_TIMEOUT))
        .and_then(|()| stream.set_write_timeout(Some(REPLY_TIMEOUT)))
        .map_err(|e| format!("can't set the warden socket's timeouts: {e}"))?;
    let reader = stream
        .try_clone()
        .map_err(|e| format!("can't read the warden's socket: {e}"))?;
    ask(stream, reader, run, step, repo)
}

/// One `credentials` request and its one-line reply.
pub fn ask(
    mut writer: impl Write,
    reader: impl Read,
    run: &str,
    step: &str,
    repo: &str,
) -> Result<Granted, String> {
    let mut line = serde_json::to_string(&serde_json::json!({
        "op": "credentials",
        "run": run,
        "step": step,
        "repo": repo,
    }))
    .map_err(|e| format!("can't write the request: {e}"))?;
    line.push('\n');
    writer
        .write_all(line.as_bytes())
        .and_then(|()| writer.flush())
        .map_err(|e| format!("can't send the warden the request: {e}"))?;

    let mut reply = Vec::new();
    BufReader::new(reader.take(MAX_REPLY))
        .read_until(b'\n', &mut reply)
        .map_err(|e| format!("no answer from the warden: {e}"))?;
    if reply.last() != Some(&b'\n') {
        return Err("the warden's answer ended early or was too long".into());
    }
    let reply: Reply = serde_json::from_slice(&reply)
        .map_err(|_| "the warden's answer doesn't parse".to_string())?;
    let because = || {
        if reply.reasons.is_empty() {
            String::new()
        } else {
            format!(": {}", reply.reasons.join("; "))
        }
    };
    if reply.decision != "allow" {
        return Err(format!("the warden refused credentials{}", because()));
    }
    let Some(granted) = reply.credentials else {
        return Err("the warden allowed credentials but sent none".into());
    };
    if !granted.repo.eq_ignore_ascii_case(repo) {
        return Err("the warden's credentials are for another repo".into());
    }
    names::secret("the token", &granted.token)?;
    names::secret("the proxy ticket", &granted.proxy_ticket)?;
    Ok(Granted {
        token: granted.token,
        proxy_ticket: granted.proxy_ticket,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(reply: &str) -> (Result<Granted, String>, String) {
        let mut sent = Vec::new();
        let result = ask(&mut sent, reply.as_bytes(), "run-41", "build", "o/r");
        (result, String::from_utf8(sent).unwrap())
    }

    #[test]
    fn sends_one_credentials_request() {
        let (_, sent) = asked("{}\n");
        assert_eq!(
            sent,
            "{\"op\":\"credentials\",\"repo\":\"o/r\",\"run\":\"run-41\",\"step\":\"build\"}\n"
        );
    }

    #[test]
    fn takes_a_grant() {
        let (granted, _) = asked(
            r#"{"decision":"allow","reasons":["permit"],"policy_version":"v","seq":3,"credentials":{"repo":"O/R","token":"ghs_x","expires_at":"t","permissions":{},"proxy_ticket":"wpt_y","proxy_ticket_expires_at":"t"}}
"#,
        );
        let granted = granted.unwrap();
        assert_eq!(granted.token, "ghs_x");
        assert_eq!(granted.proxy_ticket, "wpt_y");
        assert_eq!(format!("{granted:?}"), "Granted(redacted)");
    }

    #[test]
    fn a_refusal_says_the_warden_s_reasons() {
        let (refused, _) = asked(
            r#"{"decision":"deny","reasons":["step build is completed"],"policy_version":"v","seq":4}
"#,
        );
        assert_eq!(
            refused.unwrap_err(),
            "the warden refused credentials: step build is completed"
        );
    }

    #[test]
    fn refuses_answers_it_can_t_trust() {
        let cases = [
            ("", "ended early"),
            (r#"{"decision":"allow"}"#, "ended early"),
            ("not json\n", "doesn't parse"),
            ("{\"decision\":\"allow\"}\n", "sent none"),
            (
                "{\"decision\":\"allow\",\"credentials\":{\"repo\":\"o/other\",\"token\":\"t\",\"proxy_ticket\":\"p\"}}\n",
                "another repo",
            ),
            (
                "{\"decision\":\"allow\",\"credentials\":{\"repo\":\"o/r\",\"token\":\"a b\",\"proxy_ticket\":\"p\"}}\n",
                "isn't a token",
            ),
            ("{\"decision\":\"maybe\"}\n", "refused"),
        ];
        for (reply, why) in cases {
            let (result, _) = asked(reply);
            let error = result.unwrap_err();
            assert!(error.contains(why), "{reply:?}: {error}");
        }
    }

    #[test]
    fn an_endless_answer_is_cut_off() {
        let long = "x".repeat(MAX_REPLY as usize + 10);
        let (result, _) = asked(&long);
        assert!(result.unwrap_err().contains("too long"));
    }
}
