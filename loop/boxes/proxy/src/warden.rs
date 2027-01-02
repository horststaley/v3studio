//! Asks the warden whose a proxy ticket is, over its Unix socket, renews and ends the box
//! sessions it opens, and asks what a model request may spend. The warden hands each ticket's
//! session to one asking only: a ticket opens one box's socket, once.

use std::io::{self, BufRead, Read, Write};
use std::os::fd::FromRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::secret::{Secret, wipe};
use crate::sites::Lists;
use crate::usage::{Charge, warden_name};

const TIMEOUT: Duration = Duration::from_secs(10);
/// A claim or renewal asks V3 Studio twice and GitHub once, 15 s each at most, and revokes a bad
/// token: waited for past all of that, so no token the warden mints goes unanswered for.
const MINT_TIMEOUT: Duration = Duration::from_secs(90);
/// A revoke asks GitHub once, 15 s at most.
const REVOKE_TIMEOUT: Duration = Duration::from_secs(30);
/// An end revokes each live token of the session, one after another, 15 s each at most: a token
/// renewed every 50 minutes or so over four hours, with those the proxy renewed past revoked
/// already as no request carried them, leaves a few at most.
const END_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_REPLY: u64 = 64 * 1024;
/// Most connections the proxy holds to the warden at once for one kind of request, ten in all,
/// well inside the warden's 16, which the box launcher and the gate's clients share: boxes'
/// sessions, whose mints can take a minute, spending, which no slow mint holds up, and a
/// dispatcher's sites, which hold up neither.
static SESSIONS: Pool = Pool::new(4);
static SPENDING: Pool = Pool::new(4);
static SITES: Pool = Pool::new(2);

/// The session a ticket was issued for, as the warden says.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct TicketSession {
    pub run: String,
    pub step: String,
    pub repo: String,
    /// Unix seconds: when the session's first grant ends.
    pub expires_at: u64,
    /// Unix seconds: when the session's access ends, whatever it renews.
    pub deadline: u64,
    /// Whether its box may open tunnels to the sites its project's owner allows: a dispatcher's.
    #[serde(default)]
    pub sites: bool,
}

/// A ticket claimed: the box's session, the key it renews and ends by, and its first token.
#[derive(Debug)]
pub struct Claimed {
    pub session: TicketSession,
    pub key: Secret,
    pub token: Secret,
}

/// A session renewed: its new token, and when it expires.
#[derive(Debug)]
pub struct Renewed {
    pub token: Secret,
    /// Unix seconds.
    pub expires_at: u64,
}

pub trait Warden: Send + Sync {
    /// Claims `ticket`: its session, or why not. A ticket is claimed once.
    fn claim(&self, ticket: &str) -> Result<Claimed, String>;
    /// A new token for the session `key`, or why not: one `unavailable` is worth asking again.
    fn renew(&self, key: &Secret) -> Result<Renewed, Refusal>;
    /// Revokes `token`, one the session `key` has renewed past.
    fn revoke(&self, key: &Secret, token: &Secret) -> Result<(), String>;
    /// Ends the session `key`, revoking `token`, its last.
    fn end(&self, key: &Secret, token: &Secret) -> Result<(), String>;
}

/// Why a reservation wasn't made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    /// The warden couldn't be asked, or couldn't record its answer: worth asking again later.
    pub unavailable: bool,
    pub why: String,
}

/// The warden's spending ledger, as a model route asks it.
pub trait Spending: Send + Sync {
    /// Reserves `usd_micros` of the step's project's day for one request: the reservation's id,
    /// or why not.
    fn reserve(&self, run: &str, step: &str, usd_micros: u64) -> Result<u64, Refusal>;
    /// Settles the reservation `reservation` with what the request was charged.
    fn settle(
        &self,
        run: &str,
        step: &str,
        reservation: u64,
        charge: &Charge,
    ) -> Result<(), String>;
}

/// The warden's answer on the sites a dispatcher's box may reach.
pub trait Sites: Send + Sync {
    /// The lists for the live step `step` of `run`, or why they can't be had.
    fn sites(&self, run: &str, step: &str) -> Result<Lists, String>;
}

pub struct SocketWarden<'a> {
    pub socket: &'a Path,
}

#[derive(Serialize)]
struct Ask<'a> {
    op: &'static str,
    ticket: &'a str,
}

#[derive(Serialize)]
struct Renew<'a> {
    op: &'static str,
    session: &'a str,
}

#[derive(Serialize)]
struct Retire<'a> {
    op: &'static str,
    session: &'a str,
    token: &'a str,
}

#[derive(Deserialize)]
struct Reply {
    decision: String,
    #[serde(default)]
    reasons: Vec<String>,
    session: Option<SessionReply>,
    /// The audit record the warden made: a reservation's id.
    seq: Option<u64>,
}

/// The session as the warden's reply carries it, its key and token wiped when dropped.
#[derive(Deserialize)]
struct SessionReply {
    run: String,
    step: String,
    repo: String,
    expires_at: u64,
    deadline: u64,
    key: Option<String>,
    token: String,
    /// Any value but `true` is no error, and no.
    sites: Option<serde_json::Value>,
}

#[derive(Serialize)]
struct AskSites<'a> {
    op: &'static str,
    run: &'a str,
    step: &'a str,
}

#[derive(Deserialize)]
struct SitesReply {
    decision: String,
    sites: Option<Lists>,
}

impl Drop for SessionReply {
    fn drop(&mut self) {
        for text in [self.key.as_mut(), Some(&mut self.token)]
            .into_iter()
            .flatten()
        {
            // SAFETY: zeros keep the String valid UTF-8.
            wipe(unsafe { text.as_bytes_mut() });
        }
    }
}

impl SessionReply {
    fn take_token(&mut self) -> Secret {
        Secret::new(std::mem::take(&mut self.token).into_bytes())
    }
}

#[derive(Serialize)]
struct Reserve<'a> {
    op: &'static str,
    run: &'a str,
    step: &'a str,
    usd_micros: u64,
    reserve: bool,
}

#[derive(Serialize)]
struct Usage<'a> {
    op: &'static str,
    run: &'a str,
    step: &'a str,
    reservation: u64,
    usd_micros: u64,
    basis: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<&'a str>,
}

/// Connections to the warden in use for one kind of request, `most` at once.
struct Pool {
    most: usize,
    asking: Mutex<usize>,
    freed: Condvar,
}

impl Pool {
    const fn new(most: usize) -> Pool {
        Pool {
            most,
            asking: Mutex::new(0),
            freed: Condvar::new(),
        }
    }
}

/// A connection's place in its pool, given back when dropped.
struct Turn(&'static Pool);

impl Turn {
    /// Waits up to `TIMEOUT` for a place in `pool`.
    fn take(pool: &'static Pool) -> Result<Turn, String> {
        let until = Instant::now() + TIMEOUT;
        let mut asking = pool.asking.lock().unwrap_or_else(|e| e.into_inner());
        while *asking >= pool.most {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err("the warden is busy".into());
            }
            asking = pool
                .freed
                .wait_timeout(asking, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        *asking += 1;
        Ok(Turn(pool))
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        *self.0.asking.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        self.0.freed.notify_one();
    }
}

/// A proxy ticket as the warden makes them: `wpt_` and 64 lowercase hex digits.
pub fn ticket_shape(ticket: &str) -> bool {
    ticket.len() == 68
        && ticket.starts_with("wpt_")
        && ticket[4..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl SocketWarden<'_> {
    /// Sends `request` as one line, over a connection of `pool`'s, and reads the warden's
    /// one-line reply, each read waiting `within` at most.
    fn ask<R: DeserializeOwned>(
        &self,
        request: &impl Serialize,
        pool: &'static Pool,
        within: Duration,
    ) -> Result<R, String> {
        let _turn = Turn::take(pool)?;
        let mut stream = connect_within(self.socket, TIMEOUT)
            .map_err(|e| format!("can't reach the warden: {}", e.kind()))?;
        stream
            .set_read_timeout(Some(within))
            .and_then(|()| stream.set_write_timeout(Some(TIMEOUT)))
            .map_err(|e| format!("can't set the warden socket's timeouts: {}", e.kind()))?;
        // A request may hold a ticket, a key or a token: measured first, so the buffer never
        // grows and leaves a copy behind in the one it outgrew, and wiped once sent.
        let mut size = Count(0);
        serde_json::to_writer(&mut size, request).expect("a request serializes");
        let mut line = Vec::with_capacity(size.0 + 1);
        serde_json::to_writer(&mut line, request).expect("a request serializes");
        line.push(b'\n');
        let sent = stream.write_all(&line);
        wipe(&mut line);
        sent.map_err(|e| format!("can't ask the warden: {}", e.kind()))?;
        // A claim's or renewal's reply holds a key or a token: the buffer is wiped once read.
        read_line(Wiping::new(stream.take(MAX_REPLY)))
    }
}

impl Warden for SocketWarden<'_> {
    fn claim(&self, ticket: &str) -> Result<Claimed, String> {
        if !ticket_shape(ticket) {
            return Err("that isn't a proxy ticket".into());
        }
        claimed_of(self.ask(
            &Ask {
                op: "ticket",
                ticket,
            },
            &SESSIONS,
            MINT_TIMEOUT,
        )?)
    }

    fn renew(&self, key: &Secret) -> Result<Renewed, Refusal> {
        let session = text(key).map_err(|why| Refusal {
            unavailable: false,
            why,
        })?;
        let reply = self
            .ask(
                &Renew {
                    op: "renew",
                    session,
                },
                &SESSIONS,
                MINT_TIMEOUT,
            )
            .map_err(|why| Refusal {
                unavailable: true,
                why,
            })?;
        renewed_of(reply)
    }

    fn revoke(&self, key: &Secret, token: &Secret) -> Result<(), String> {
        self.retire("revoke", key, token, REVOKE_TIMEOUT)
    }

    fn end(&self, key: &Secret, token: &Secret) -> Result<(), String> {
        self.retire("end", key, token, END_TIMEOUT)
    }
}

impl SocketWarden<'_> {
    fn retire(
        &self,
        op: &'static str,
        key: &Secret,
        token: &Secret,
        within: Duration,
    ) -> Result<(), String> {
        let reply: Reply = self.ask(
            &Retire {
                op,
                session: text(key)?,
                token: text(token)?,
            },
            &SESSIONS,
            within,
        )?;
        match reply.decision.as_str() {
            "allow" => Ok(()),
            _ if reply.seq.is_some() => {
                Err(format!("the warden refused: {}", reply.reasons.join("; ")))
            }
            _ => Err("the warden couldn't record it".into()),
        }
    }
}

/// Connects to the Unix socket at `path`, waiting `within` at most: a blocking connect waits as
/// long as the listener's backlog is full, and a request held up there would hold its box's
/// connection past the session's end.
fn connect_within(path: &Path, within: Duration) -> io::Result<UnixStream> {
    let bytes = path.as_os_str().as_bytes();
    // SAFETY: sockaddr_un is plain data, for which all zeroes is valid.
    let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    if bytes.is_empty() || bytes.len() >= addr.sun_path.len() || bytes.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
    for (to, from) in addr.sun_path.iter_mut().zip(bytes) {
        *to = *from as libc::c_char;
    }
    let len = (std::mem::size_of::<libc::sa_family_t>() + bytes.len() + 1) as libc::socklen_t;
    // SAFETY: no pointers; the fd it returns is owned by the stream at once.
    let fd = unsafe {
        libc::socket(
            libc::AF_UNIX,
            libc::SOCK_STREAM | libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC,
            0,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a socket just made, owned by nothing else.
    let stream = unsafe { UnixStream::from_raw_fd(fd) };
    let until = Instant::now() + within;
    loop {
        // SAFETY: the address and its length are those just filled in, and outlive the call.
        let rc = unsafe { libc::connect(fd, (&raw const addr).cast::<libc::sockaddr>(), len) };
        if rc == 0 {
            break;
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EISCONN) => break,
            // A full backlog, or a connect cut short: tried again, till the time is up.
            Some(libc::EAGAIN | libc::EINTR | libc::EINPROGRESS | libc::EALREADY) => {
                if Instant::now() >= until {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => return Err(error),
        }
    }
    stream.set_nonblocking(false)?;
    Ok(stream)
}

/// A key or token as the text the warden takes.
fn text(secret: &Secret) -> Result<&str, String> {
    std::str::from_utf8(secret.expose()).map_err(|_| "a key or token that isn't text".to_owned())
}

impl Spending for SocketWarden<'_> {
    fn reserve(&self, run: &str, step: &str, usd_micros: u64) -> Result<u64, Refusal> {
        let reply = self
            .ask(
                &Reserve {
                    op: "spend",
                    run,
                    step,
                    usd_micros,
                    reserve: true,
                },
                &SPENDING,
                TIMEOUT,
            )
            .map_err(|why| Refusal {
                unavailable: true,
                why,
            })?;
        reservation_of(reply)
    }

    fn settle(
        &self,
        run: &str,
        step: &str,
        reservation: u64,
        charge: &Charge,
    ) -> Result<(), String> {
        let model = charge.model.as_deref().map(warden_name);
        let reply = self.ask(
            &Usage {
                op: "usage",
                run,
                step,
                reservation,
                usd_micros: charge.usd_micros,
                basis: charge.basis.name(),
                model: model.as_deref(),
            },
            &SPENDING,
            TIMEOUT,
        )?;
        report_of(reply)
    }
}

impl Sites for SocketWarden<'_> {
    fn sites(&self, run: &str, step: &str) -> Result<Lists, String> {
        let request = AskSites {
            op: "sites",
            run,
            step,
        };
        let reply: SitesReply = self.ask(&request, &SITES, TIMEOUT)?;
        reply
            .sites
            .filter(|_| reply.decision == "allow")
            .ok_or_else(|| "the warden gave no lists".to_owned())
    }
}

/// Lists kept in memory, for tests: None can't be had.
#[derive(Default)]
pub struct MemorySites {
    pub lists: Mutex<Option<Lists>>,
    pub asked: Mutex<Vec<(String, String)>>,
}

impl Sites for MemorySites {
    fn sites(&self, run: &str, step: &str) -> Result<Lists, String> {
        let mut asked = self.asked.lock().unwrap_or_else(|e| e.into_inner());
        asked.push((run.to_owned(), step.to_owned()));
        let lists = self.lists.lock().unwrap_or_else(|e| e.into_inner());
        lists.clone().ok_or_else(|| "no lists".to_owned())
    }
}

/// A ledger kept in memory, for tests: it reserves while `refuse` is unset, and keeps every
/// reservation and settlement.
#[derive(Default)]
pub struct MemorySpending {
    pub refuse: Mutex<Option<Refusal>>,
    pub reserved: Mutex<Vec<(String, String, u64)>>,
    pub settled: Mutex<Vec<(u64, Charge)>>,
}

impl Spending for MemorySpending {
    fn reserve(&self, run: &str, step: &str, usd_micros: u64) -> Result<u64, Refusal> {
        if let Some(refusal) = self
            .refuse
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return Err(refusal);
        }
        let mut reserved = self.reserved.lock().unwrap_or_else(|e| e.into_inner());
        reserved.push((run.to_owned(), step.to_owned(), usd_micros));
        Ok(reserved.len() as u64)
    }

    fn settle(&self, _: &str, _: &str, reservation: u64, charge: &Charge) -> Result<(), String> {
        self.settled
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((reservation, charge.clone()));
        Ok(())
    }
}

/// Reads the warden's one-line reply, its text wiped once parsed.
fn read_line<R: DeserializeOwned>(mut reader: impl BufRead) -> Result<R, String> {
    // As long as the longest reply from the first, so it never grows and leaves a copy behind.
    let mut reply = Vec::with_capacity(MAX_REPLY as usize);
    let read = reader.read_until(b'\n', &mut reply);
    let parsed = match read {
        Err(e) => Err(format!("no whole answer from the warden: {}", e.kind())),
        Ok(_) if reply.last() != Some(&b'\n') => Err("no whole answer from the warden".into()),
        Ok(_) => serde_json::from_slice(&reply)
            .map_err(|_| "the warden's answer doesn't parse".to_owned()),
    };
    wipe(&mut reply);
    parsed
}

/// Counts what's written to it, to size a buffer that won't grow.
struct Count(usize);

impl Write for Count {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// A buffered reader whose buffer is wiped when dropped.
struct Wiping<R> {
    inner: R,
    buf: Box<[u8; 4096]>,
    pos: usize,
    filled: usize,
}

impl<R: Read> Wiping<R> {
    fn new(inner: R) -> Self {
        Wiping {
            inner,
            buf: Box::new([0; 4096]),
            pos: 0,
            filled: 0,
        }
    }
}

impl<R> Drop for Wiping<R> {
    fn drop(&mut self) {
        wipe(&mut self.buf[..]);
    }
}

impl<R: Read> Read for Wiping<R> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let n = self.fill_buf()?.len().min(out.len());
        out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
        self.consume(n);
        Ok(n)
    }
}

impl<R: Read> BufRead for Wiping<R> {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        if self.pos == self.filled {
            self.filled = self.inner.read(&mut self.buf[..])?;
            self.pos = 0;
        }
        Ok(&self.buf[self.pos..self.filled])
    }

    fn consume(&mut self, n: usize) {
        self.pos = (self.pos + n).min(self.filled);
    }
}

pub fn read_reply(reader: impl BufRead) -> Result<Claimed, String> {
    claimed_of(read_line(reader)?)
}

fn claimed_of(reply: Reply) -> Result<Claimed, String> {
    match (reply.decision.as_str(), reply.session) {
        ("allow", Some(mut session)) => {
            let key = session
                .key
                .take()
                .ok_or("the warden gave the session no key")?;
            Ok(Claimed {
                key: Secret::new(key.into_bytes()),
                token: session.take_token(),
                session: TicketSession {
                    run: std::mem::take(&mut session.run),
                    step: std::mem::take(&mut session.step),
                    repo: std::mem::take(&mut session.repo),
                    expires_at: session.expires_at,
                    deadline: session.deadline,
                    sites: session.sites == Some(true.into()),
                },
            })
        }
        _ => Err(format!(
            "the warden refused the ticket: {}",
            reply.reasons.join("; ")
        )),
    }
}

/// A renewal the warden made, or why not. A refusal it made no record of (too many connections,
/// or a record it couldn't write) is worth asking again.
fn renewed_of(reply: Reply) -> Result<Renewed, Refusal> {
    match (reply.decision.as_str(), reply.session, reply.seq) {
        ("allow", Some(mut session), _) => Ok(Renewed {
            token: session.take_token(),
            expires_at: session.expires_at.min(session.deadline),
        }),
        ("deny", _, Some(_)) => Err(Refusal {
            unavailable: false,
            why: format!(
                "the warden refused the renewal: {}",
                reply.reasons.join("; ")
            ),
        }),
        _ => Err(Refusal {
            unavailable: true,
            why: "the warden couldn't record a renewal: ask again later".into(),
        }),
    }
}

/// A reservation the warden made, or why not. A refusal it made no record of (too many
/// connections, or a record it couldn't write) is worth asking again, and its reasons, about
/// the warden's own state, aren't the box's to read.
fn reservation_of(reply: Reply) -> Result<u64, Refusal> {
    match (reply.decision.as_str(), reply.seq) {
        ("allow", Some(seq)) => Ok(seq),
        ("deny", Some(_)) => Err(Refusal {
            unavailable: false,
            why: format!(
                "the warden refused to reserve spending: {}",
                reply.reasons.join("; ")
            ),
        }),
        _ => Err(Refusal {
            unavailable: true,
            why: "the warden couldn't record a reservation: ask again later".into(),
        }),
    }
}

/// Whether the warden settled a report. A refusal it made no record of names the warden's own
/// state (a log it couldn't write names its file), not the report's: the proxy's log gets a
/// fixed reason.
fn report_of(reply: Reply) -> Result<(), String> {
    match (reply.decision.as_str(), reply.seq) {
        ("allow", _) => Ok(()),
        ("deny", Some(_)) => Err(format!(
            "the warden refused the report: {}",
            reply.reasons.join("; ")
        )),
        _ => Err("the warden couldn't record the report".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_warden_socket_whose_backlog_is_full_is_given_up_on() {
        let dir = std::env::temp_dir().join(format!("loop-proxy-backlog-{}", std::process::id()));
        let _ = std::fs::create_dir(&dir);
        let path = dir.join("w.sock");
        let _ = std::fs::remove_file(&path);
        let listener = match std::os::unix::net::UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(why) => {
                let _ = std::fs::remove_dir(&dir);
                assert!(
                    std::env::var_os("LOOP_BOX_CI").is_none(),
                    "LOOP_BOX_CI is set, so this can't be skipped: {why}"
                );
                eprintln!("skipped: can't make a Unix socket here: {why}");
                return;
            }
        };
        // Nothing is accepted, so the backlog fills; a connect past it ends in time.
        let mut held = Vec::new();
        let timed_out = loop {
            let started = Instant::now();
            match connect_within(&path, Duration::from_millis(200)) {
                Ok(stream) => held.push(stream),
                Err(e) => {
                    assert_eq!(e.kind(), io::ErrorKind::TimedOut, "{e}");
                    assert!(started.elapsed() < Duration::from_secs(2));
                    break true;
                }
            }
            if held.len() > 100_000 {
                break false;
            }
        };
        assert!(timed_out, "{} connects, none waited", held.len());
        // One the listener takes is an ordinary blocking stream.
        drop(held);
        drop(listener);
        let _ = std::fs::remove_file(&path);
        let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        let stream = connect_within(&path, Duration::from_secs(1)).unwrap();
        let (mut accepted, _) = listener.accept().unwrap();
        accepted.write_all(b"x").unwrap();
        let mut byte = [0];
        (&stream).read_exact(&mut byte).unwrap();
        assert_eq!(&byte, b"x");
        assert!(connect_within(&dir.join("none.sock"), Duration::from_secs(1)).is_err());
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn reads_a_reply_past_its_buffer_s_size() {
        let mut long = br#"{"decision":"deny","reasons":[""#.to_vec();
        long.extend(std::iter::repeat_n(b'x', 10_000));
        long.extend_from_slice(b"\"]}\n");
        let reply: Reply = read_line(Wiping::new(&long[..])).unwrap();
        assert_eq!(reply.reasons[0].len(), 10_000);
    }

    #[test]
    fn only_true_makes_a_session_a_dispatcher_s() {
        let sites = |field: &str| {
            let reply = format!(
                r#"{{"decision":"allow","session":{{"run":"r","step":"s","repo":"o/r","expires_at":5,"deadline":9,"key":"k","token":"t"{field}}}}}"#
            );
            let read = read_reply(format!("{reply}\n").as_bytes());
            read.unwrap().session.sites
        };
        assert!(sites(r#","sites":true"#));
        for no in [
            "",
            r#","sites":false"#,
            r#","sites":null"#,
            r#","sites":"true""#,
            r#","sites":1"#,
            r#","sites":{}"#,
        ] {
            assert!(!sites(no), "{no}");
        }
    }

    #[test]
    fn asks_for_a_step_s_sites_and_takes_only_whole_lists() {
        let dir = std::env::temp_dir().join(format!("loop-proxy-sites-{}", std::process::id()));
        let _ = std::fs::create_dir(&dir);
        let path = dir.join("w.sock");
        let _ = std::fs::remove_file(&path);
        let whole = r#"{"all":false,"allowed":["example.com"],"refused":[],"more":1}"#;
        let replies = [
            (
                format!(r#"{{"decision":"allow","reasons":[],"sites":{whole}}}"#),
                true,
            ),
            (
                format!(r#"{{"decision":"deny","reasons":[],"sites":{whole}}}"#),
                false,
            ),
            (r#"{"decision":"allow","reasons":[]}"#.to_owned(), false),
            (
                r#"{"decision":"allow","sites":{"all":true,"allowed":[]}}"#.to_owned(),
                false,
            ),
            (
                r#"{"decision":"allow","sites":{"all":1,"allowed":[],"refused":[]}}"#.to_owned(),
                false,
            ),
            (
                r#"{"decision":"allow","sites":{"all":true,"allowed":[1],"refused":[]}}"#
                    .to_owned(),
                false,
            ),
            (
                r#"{"decision":"allow","sites":{"all":true,"allowed":[],"refused":[],"ssh":5}}"#
                    .to_owned(),
                false,
            ),
            (
                r#"{"decision":"allow","sites":{"all":true,"allowed":[],"refused":[],"ssh":[1]}}"#
                    .to_owned(),
                false,
            ),
            (
                r#"{"decision":"allow","sites":{"all":true,"allowed":[],"refused":[],"ssh":null}}"#
                    .to_owned(),
                true,
            ),
            (
                r#"{"decision":"allow","sites":{"all":true,"allowed":[],"refused":[],"ssh":["*.example.com",""]}}"#
                    .to_owned(),
                true,
            ),
        ];
        let listener = match std::os::unix::net::UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(why) => {
                let _ = std::fs::remove_dir(&dir);
                assert!(
                    std::env::var_os("LOOP_BOX_CI").is_none(),
                    "LOOP_BOX_CI is set, so this can't be skipped: {why}"
                );
                eprintln!("skipped: can't make a Unix socket here: {why}");
                return;
            }
        };
        let warden = SocketWarden { socket: &path };
        for (reply, taken) in &replies {
            let got = std::thread::scope(|threads| {
                let asked = threads.spawn(|| warden.sites("run-1", "wake"));
                let (mut stream, _) = listener.accept().unwrap();
                let mut line = String::new();
                io::BufReader::new(&stream).read_line(&mut line).unwrap();
                assert_eq!(
                    line,
                    "{\"op\":\"sites\",\"run\":\"run-1\",\"step\":\"wake\"}\n"
                );
                stream.write_all(format!("{reply}\n").as_bytes()).unwrap();
                asked.join().unwrap()
            });
            assert_eq!(got.is_ok(), *taken, "{reply}");
        }
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn reads_the_warden_s_answer() {
        let ok = br#"{"decision":"allow","reasons":[],"session":{"run":"r","step":"s","repo":"o/r","expires_at":5,"deadline":9,"key":"wps_k","token":"ghs_t"}}
"#;
        let claimed = read_reply(&ok[..]).unwrap();
        assert_eq!(claimed.session.repo, "o/r");
        assert_eq!(
            (claimed.session.expires_at, claimed.session.deadline),
            (5, 9)
        );
        assert_eq!(claimed.key.expose(), b"wps_k");
        assert_eq!(claimed.token.expose(), b"ghs_t");
        // A claim with no key opens nothing.
        let keyless = br#"{"decision":"allow","reasons":[],"session":{"run":"r","step":"s","repo":"o/r","expires_at":5,"deadline":9,"token":"ghs_t"}}
"#;
        assert!(read_reply(&keyless[..]).is_err());
        let no = br#"{"decision":"deny","reasons":["claimed already"]}
"#;
        assert!(read_reply(&no[..]).unwrap_err().contains("claimed already"));
        assert!(read_reply(&br#"{"decision":"allow"}"#[..]).is_err());
        assert!(read_reply(&b"{\"decision\":\"allow\"}\n"[..]).is_err());
    }

    #[test]
    fn reads_a_renewal() {
        let read = |line: &[u8]| renewed_of(read_line(line).unwrap());
        let renewed = read(br#"{"decision":"allow","reasons":[],"seq":7,"session":{"run":"r","step":"s","repo":"o/r","expires_at":50,"deadline":40,"token":"ghs_n"}}
"#)
        .unwrap();
        // Never past the deadline.
        assert_eq!(renewed.expires_at, 40);
        assert_eq!(renewed.token.expose(), b"ghs_n");
        let refused =
            read(b"{\"decision\":\"deny\",\"reasons\":[\"the step is completed\"],\"seq\":8}\n")
                .unwrap_err();
        assert!(!refused.unavailable && refused.why.contains("the step is completed"));
        let unrecorded =
            read(b"{\"decision\":\"deny\",\"reasons\":[\"audit log unavailable\"]}\n").unwrap_err();
        assert!(unrecorded.unavailable && !unrecorded.why.contains("audit"));
    }

    #[test]
    fn reads_a_reservation() {
        let read = |line: &[u8]| reservation_of(read_line(line).unwrap());
        assert_eq!(
            read(b"{\"decision\":\"allow\",\"reasons\":[],\"seq\":41}\n"),
            Ok(41)
        );
        let over = read(b"{\"decision\":\"deny\",\"reasons\":[\"over its floor\"],\"seq\":42}\n")
            .unwrap_err();
        assert!(!over.unavailable && over.why.contains("over its floor"));
        // No record made: too many connections, or a log the warden couldn't write, whose
        // reasons name the warden's own files and stay out of what the box is told.
        let broken = read(
            b"{\"decision\":\"deny\",\"reasons\":[\"audit log unavailable: writing /srv/w/audit.jsonl\"]}\n",
        )
        .unwrap_err();
        assert!(broken.unavailable && !broken.why.contains("audit"));
        assert!(
            read(b"{\"decision\":\"allow\",\"reasons\":[]}\n")
                .unwrap_err()
                .unavailable
        );
    }

    #[test]
    fn reads_a_report_s_answer() {
        let read = |line: &[u8]| report_of(read_line(line).unwrap());
        assert_eq!(
            read(b"{\"decision\":\"allow\",\"reasons\":[],\"seq\":43}\n"),
            Ok(())
        );
        let refused =
            read(b"{\"decision\":\"deny\",\"reasons\":[\"no open reservation 9\"],\"seq\":44}\n");
        assert!(refused.unwrap_err().contains("no open reservation 9"));
        let broken = read(
            b"{\"decision\":\"deny\",\"reasons\":[\"audit log unavailable: writing /srv/w/audit.jsonl\"]}\n",
        );
        assert!(!broken.unwrap_err().contains("audit"));
    }

    #[test]
    fn names_each_priced_model_as_the_warden_takes_it() {
        // The warden's rule for a usage report's model (loop/warden/src/request.rs).
        let takes = |m: &str| {
            !m.is_empty()
                && m.len() <= 64
                && m.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        };
        for (name, sent) in [
            ("example-model", "example-model"),
            (
                "accounts/fireworks/models/kimi-k3p1-pro",
                "accounts:fireworks:models:kimi-k3p1-pro",
            ),
        ] {
            assert_eq!(warden_name(name), sent);
            assert!(takes(&warden_name(name)), "{name}");
        }
        let longest = format!("accounts/fireworks/models/{}", "x".repeat(38));
        assert!(takes(&warden_name(&longest)));
    }

    #[test]
    fn knows_a_ticket_s_shape() {
        assert!(ticket_shape(&format!("wpt_{}", "0a".repeat(32))));
        assert!(!ticket_shape(&format!("wpt_{}", "0A".repeat(32))));
        assert!(!ticket_shape(&format!("wpt_{}\n", "0a".repeat(32))));
        assert!(!ticket_shape("ghs_x"));
    }
}
