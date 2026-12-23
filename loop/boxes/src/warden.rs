//! Asks the warden for a session's credentials, over its Unix socket.

use std::fmt;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::names;

/// The warden answers within 15 s for each of V3 Studio and GitHub, twice over for V3 Studio.
/// The whole exchange gets this long, not each read: a reply that trickles in still ends.
const REPLY_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_REPLY: u64 = 1024 * 1024;

/// The ticket the warden hands one session, which the proxy trades for the session's GitHub
/// token: no token reaches the launcher or the box. Never printed.
pub struct Granted {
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
    proxy_ticket: String,
}

/// The step's credentials, asked as its `role`: the warden grants for the role V3 Studio names
/// for the step, and refuses when it isn't this one. The session it opens lasts the box's
/// `time_limit_secs` at most, and never past the warden's own limit.
pub fn credentials(
    socket: &Path,
    run: &str,
    step: &str,
    repo: &str,
    role: &str,
    time_limit_secs: u64,
) -> Result<Granted, String> {
    let stream = UnixStream::connect(socket)
        .map_err(|e| format!("can't reach the warden at {}: {e}", socket.display()))?;
    stream
        .set_read_timeout(Some(REPLY_TIMEOUT))
        .and_then(|()| stream.set_write_timeout(Some(REPLY_TIMEOUT)))
        .map_err(|e| format!("can't set the warden socket's timeouts: {e}"))?;
    let reader = stream
        .try_clone()
        .map_err(|e| format!("can't read the warden's socket: {e}"))?;
    ask(
        stream,
        Deadline::new(reader, REPLY_TIMEOUT, "the warden"),
        run,
        step,
        repo,
        role,
        time_limit_secs,
    )
}

/// A socket read only until a fixed time: each read waits at most what is left of it.
pub(crate) struct Deadline {
    stream: UnixStream,
    until: Instant,
    /// Who answers, for the error.
    who: &'static str,
}

impl Deadline {
    pub(crate) fn new(stream: UnixStream, within: Duration, who: &'static str) -> Deadline {
        Deadline {
            stream,
            until: Instant::now() + within,
            who,
        }
    }
}

impl Read for Deadline {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let who = self.who;
        let too_long =
            || std::io::Error::new(std::io::ErrorKind::TimedOut, format!("{who} took too long"));
        let left = self.until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(too_long());
        }
        self.stream.set_read_timeout(Some(left))?;
        // A read that times out says only "would block".
        self.stream.read(buf).map_err(|e| match e.kind() {
            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut => too_long(),
            _ => e,
        })
    }
}

/// One `credentials` request and its one-line reply.
pub fn ask(
    mut writer: impl Write,
    reader: impl Read,
    run: &str,
    step: &str,
    repo: &str,
    role: &str,
    time_limit_secs: u64,
) -> Result<Granted, String> {
    let mut line = serde_json::to_string(&serde_json::json!({
        "op": "credentials",
        "run": run,
        "step": step,
        "repo": repo,
        "role": role,
        "time_limit_secs": time_limit_secs,
    }))
    .map_err(|e| format!("can't write the request: {e}"))?;
    line.push('\n');
    writer
        .write_all(line.as_bytes())
        .and_then(|()| writer.flush())
        .map_err(|e| format!("can't send the warden the request: {e}"))?;

    let mut raw = Vec::new();
    let read = BufReader::new(reader.take(MAX_REPLY)).read_until(b'\n', &mut raw);
    // The answer's text holds the ticket: it is wiped once read, whatever it held.
    let parsed = match read {
        Err(e) => Err(format!("no answer from the warden: {e}")),
        Ok(_) if raw.last() != Some(&b'\n') => {
            Err("the warden's answer ended early or was too long".into())
        }
        Ok(_) => serde_json::from_slice::<Reply>(&raw)
            .map_err(|_| "the warden's answer doesn't parse".to_string()),
    };
    crate::proxy::wipe_bytes(&mut raw);
    let reply = parsed?;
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
    names::secret("the proxy ticket", &granted.proxy_ticket)?;
    Ok(Granted {
        proxy_ticket: granted.proxy_ticket,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reply_that_trickles_in_still_times_out() {
        let Ok((ours, theirs)) = UnixStream::pair() else {
            eprintln!("skipped: no socket pairs here");
            return;
        };
        // A byte every 20 ms, never a newline: each read succeeds within any per-read timeout.
        let trickle = std::thread::spawn(move || {
            let mut theirs = theirs;
            let started = Instant::now();
            while started.elapsed() < Duration::from_secs(5) {
                if theirs.write_all(b" ").is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        let started = Instant::now();
        let reader = Deadline::new(
            ours.try_clone().unwrap(),
            Duration::from_millis(300),
            "the warden",
        );
        let result = ask(
            std::io::sink(),
            reader,
            "run-41",
            "build",
            "o/r",
            "builder",
            3600,
        );
        let took = started.elapsed();
        drop(ours);
        let Err(e) = result else {
            panic!("a reply with no end was taken")
        };
        assert!(e.contains("took too long"), "{e}");
        assert!(took < Duration::from_secs(2), "took {took:?}");
        trickle.join().unwrap();
    }

    fn asked(reply: &str) -> (Result<Granted, String>, String) {
        let mut sent = Vec::new();
        let result = ask(
            &mut sent,
            reply.as_bytes(),
            "run-41",
            "build",
            "o/r",
            "builder",
            3600,
        );
        (result, String::from_utf8(sent).unwrap())
    }

    #[test]
    fn sends_one_credentials_request() {
        let (_, sent) = asked("{}\n");
        assert_eq!(
            sent,
            "{\"op\":\"credentials\",\"repo\":\"o/r\",\"role\":\"builder\",\"run\":\"run-41\",\"step\":\"build\",\"time_limit_secs\":3600}\n"
        );
    }

    #[test]
    fn takes_a_grant() {
        let (granted, _) = asked(
            r#"{"decision":"allow","reasons":["permit"],"policy_version":"v","seq":3,"credentials":{"repo":"O/R","proxy_ticket":"wpt_y","proxy_ticket_expires_at":"t","deadline":"t"}}
"#,
        );
        let granted = granted.unwrap();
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
                "{\"decision\":\"allow\",\"credentials\":{\"repo\":\"o/other\",\"proxy_ticket\":\"p\"}}\n",
                "another repo",
            ),
            (
                "{\"decision\":\"allow\",\"credentials\":{\"repo\":\"o/r\",\"proxy_ticket\":\"a b\"}}\n",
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
