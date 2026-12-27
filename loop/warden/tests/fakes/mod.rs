//! A fake GitHub on a loopback port and a fake V3 Studio, for the credentials tests.

#![allow(dead_code)]

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use loop_warden::github::format_utc;
use loop_warden::studio::{LookupError, StepView, Studio};
use ring::signature::{RSA_PKCS1_2048_8192_SHA256, UnparsedPublicKey};
use serde_json::{Value, json};

/// A throwaway RSA key made for the test, PKCS#1 as GitHub hands App keys out, with its public
/// half as DER.
pub struct TestKey {
    pub pem: PathBuf,
    pub public_der: Vec<u8>,
}

pub fn make_key(dir: &Path) -> TestKey {
    let pem = dir.join("app-key.pem");
    let made = Command::new("openssl")
        .args(["genrsa", "-traditional", "-out"])
        .arg(&pem)
        .arg("2048")
        .output()
        .expect("openssl makes the test's throwaway key");
    assert!(made.status.success(), "openssl genrsa failed");
    let public = Command::new("openssl")
        .args(["rsa", "-RSAPublicKey_out", "-outform", "DER", "-in"])
        .arg(&pem)
        .output()
        .unwrap();
    assert!(public.status.success(), "openssl rsa failed");
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&pem, std::fs::Permissions::from_mode(0o600)).unwrap();
    TestKey {
        pem,
        public_der: public.stdout,
    }
}

/// A token `Mode::RunAsToken` gives, which a test also uses as a run's id.
pub const RUN_AS_TOKEN: &str = "run-named-like-a-token-0123";

/// A token `Mode::PunctuationToken` gives: JSON's own text, spanning two fields of a record's line.
pub const PUNCTUATION_TOKEN: &str = "\",\"policy_version\":\"";

/// A token `Mode::GenesisToken` gives: the chain digest a new audit log's first record carries.
pub const GENESIS_TOKEN: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// How the fake answers a token request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// A token for the one repo asked for, as GitHub would.
    Good,
    /// A token for that repo and another.
    TwoRepos,
    /// HTTP 422, as when the App lacks a permission.
    Refuse,
    /// HTTP 401 whose message quotes the request's Authorization header.
    Echo,
    /// HTTP 403 that carries a token anyway.
    RefuseWithToken,
    /// A good answer, but with the App's JWT as the token.
    JwtAsToken,
    /// A token for two repos that also holds the start of the App's JWT.
    TwoReposWithJwtPart,
    /// A good answer whose token is GitHub's stateless shape, `ghs_<app>_<JWT>`, its JWT
    /// GitHub's own but with the App's JWT's header.
    Stateless,
    /// A good answer whose token is the App's whole JWT in that shape.
    JwtInToken,
    /// The same with the JWT's claims and signature, which the public header rebuilds.
    JwtClaimsInToken,
    /// The same with the JWT's signature alone.
    JwtSignatureInToken,
    /// HTTP 401 that gives the App's JWT back as a token.
    RefuseEchoingJwt,
    /// A good answer whose token is `RUN_AS_TOKEN`, text a request can hold too.
    RunAsToken,
    /// A good answer whose token is `GENESIS_TOKEN`, text the first record holds as its `prev`.
    GenesisToken,
    /// A good answer whose token is `PUNCTUATION_TOKEN`, which no field holds but the line does.
    PunctuationToken,
    /// A good answer whose token is `State::chain`, as a test sets it: the chain digest the next
    /// record carries as its `prev`.
    Chain,
}

/// One request the fake saw.
#[derive(Debug, Clone)]
pub struct Seen {
    pub method: String,
    pub path: String,
    pub authorization: String,
    pub body: Value,
}

#[derive(Default)]
pub struct State {
    pub seen: Vec<Seen>,
    pub minted: Vec<String>,
    pub revoked: Vec<String>,
    pub jwts: Vec<String>,
    pub bad_jwts: usize,
    /// The token `Mode::Chain` gives.
    pub chain: String,
    /// Whether a revoke is answered HTTP 500, the token left live.
    pub refuse_revokes: bool,
}

pub struct FakeGitHub {
    pub url: String,
    pub state: Arc<Mutex<State>>,
    pub mode: Arc<Mutex<Mode>>,
}

/// One request a fake server got.
pub struct Asked {
    pub method: String,
    pub path: String,
    pub authorization: String,
    pub body: Value,
}

/// Serves HTTP on a loopback port, one request per connection, answering each with `answer`'s
/// status and JSON body (none for null). Returns its base URL.
pub fn serve_http(answer: impl Fn(Asked) -> (u16, Value) + Send + 'static) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            if let Some(asked) = read_request(&stream) {
                let (status, body) = answer(asked);
                respond(stream, status, &body);
            }
        }
    });
    url
}

fn read_request(stream: &TcpStream) -> Option<Asked> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut line = String::new();
    if reader.read_line(&mut line).ok()? == 0 {
        return None;
    }
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_owned();
    let path = parts.next()?.to_owned();
    let (mut length, mut authorization) = (0usize, String::new());
    loop {
        let mut header = String::new();
        reader.read_line(&mut header).ok()?;
        let header = header.trim_end();
        if header.is_empty() {
            break;
        }
        let (name, value) = header.split_once(':')?;
        match name.to_ascii_lowercase().as_str() {
            "content-length" => length = value.trim().parse().ok()?,
            "authorization" => authorization = value.trim().to_owned(),
            _ => {}
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    Some(Asked {
        method,
        path,
        authorization,
        body: serde_json::from_slice(&body).unwrap_or(Value::Null),
    })
}

fn respond(mut stream: TcpStream, status: u16, body: &Value) {
    let text = if body.is_null() {
        String::new()
    } else {
        body.to_string()
    };
    let _ = write!(
        stream,
        "HTTP/1.1 {status} Fake\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
        text.len()
    );
}

impl FakeGitHub {
    pub fn start(public_der: Vec<u8>, client_id: &str) -> Self {
        let state = Arc::new(Mutex::new(State::default()));
        let mode = Arc::new(Mutex::new(Mode::Good));
        let (s, m, id) = (Arc::clone(&state), Arc::clone(&mode), client_id.to_owned());
        let url = serve_http(move |asked| github(asked, &s, &m, &public_der, &id));
        FakeGitHub { url, state, mode }
    }

    pub fn set(&self, mode: Mode) {
        *self.mode.lock().unwrap() = mode;
    }

    pub fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }
}

fn github(
    asked: Asked,
    state: &Mutex<State>,
    mode: &Mutex<Mode>,
    key: &[u8],
    id: &str,
) -> (u16, Value) {
    let mut state = state.lock().unwrap();
    state.seen.push(Seen {
        method: asked.method.clone(),
        path: asked.path.clone(),
        authorization: asked.authorization.clone(),
        body: asked.body.clone(),
    });
    let bearer = asked
        .authorization
        .strip_prefix("Bearer ")
        .unwrap_or("")
        .to_owned();
    // A GitHub Enterprise Server answers under /api/v3; GitHub itself at the root.
    let path = asked.path.strip_prefix("/api/v3").unwrap_or(&asked.path);
    match (asked.method.as_str(), path) {
        ("POST", p) if p.starts_with("/app/installations/") => {
            state.jwts.push(bearer.clone());
            if !jwt_ok(&bearer, key, id) {
                state.bad_jwts += 1;
                return (
                    401,
                    json!({"message": "A JSON web token could not be decoded"}),
                );
            }
            let mode = *mode.lock().unwrap();
            if mode == Mode::TwoReposWithJwtPart {
                let token = format!("ghs_{}", &bearer[..24]);
                state.minted.push(token.clone());
                let now = loop_warden::server::unix_now();
                return (
                    201,
                    json!({
                        "token": token,
                        "expires_at": format_utc(now + 3600),
                        "permissions": asked.body["permissions"].clone(),
                        "repository_selection": "selected",
                        "repositories": [{"full_name": "o/r"}, {"full_name": "o/other"}],
                    }),
                );
            }
            let shaped = match mode {
                Mode::Stateless => Some(stateless_token(&bearer, state.minted.len() + 1)),
                Mode::JwtInToken => Some(format!("ghs_42_{bearer}")),
                Mode::JwtClaimsInToken => bearer
                    .split_once('.')
                    .map(|(_, rest)| format!("ghs_42_{rest}")),
                Mode::JwtSignatureInToken => bearer
                    .rsplit_once('.')
                    .map(|(_, signature)| format!("ghs_42_{signature}")),
                _ => None,
            };
            if let Some(token) = shaped {
                state.minted.push(token.clone());
                let now = loop_warden::server::unix_now();
                return (
                    201,
                    json!({
                        "token": token,
                        "expires_at": format_utc(now + 3600),
                        "permissions": asked.body["permissions"].clone(),
                        "repository_selection": "selected",
                        "repositories": [{"full_name": "o/r"}],
                    }),
                );
            }
            if mode == Mode::JwtAsToken {
                let now = loop_warden::server::unix_now();
                return (
                    201,
                    json!({
                        "token": bearer,
                        "expires_at": format_utc(now + 3600),
                        "permissions": asked.body["permissions"].clone(),
                        "repository_selection": "selected",
                        "repositories": [{"full_name": "o/r"}],
                    }),
                );
            }
            if mode == Mode::RefuseEchoingJwt {
                return (401, json!({"message": "Bad credentials", "token": bearer}));
            }
            let chain = state.chain.clone();
            let fixed = match mode {
                Mode::RunAsToken => Some(RUN_AS_TOKEN),
                Mode::GenesisToken => Some(GENESIS_TOKEN),
                Mode::PunctuationToken => Some(PUNCTUATION_TOKEN),
                Mode::Chain => Some(chain.as_str()),
                _ => None,
            };
            if let Some(token) = fixed {
                state.minted.push(token.to_owned());
                let now = loop_warden::server::unix_now();
                return (
                    201,
                    json!({
                        "token": token,
                        "expires_at": format_utc(now + 3600),
                        "permissions": asked.body["permissions"].clone(),
                        "repository_selection": "selected",
                        "repositories": [{"full_name": "o/r"}],
                    }),
                );
            }
            if mode == Mode::RefuseWithToken {
                let token = format!("ghs_stray{:032}", state.minted.len() + 1);
                state.minted.push(token.clone());
                return (
                    403,
                    json!({"message": format!("Forbidden: {token}"), "token": token}),
                );
            }
            if mode == Mode::Echo {
                return (
                    401,
                    json!({"message": format!("Bad credentials: {}", asked.authorization)}),
                );
            }
            if mode == Mode::Refuse {
                return (
                    422,
                    json!({"message": "The permissions requested are not granted to this installation."}),
                );
            }
            let name = asked.body["repositories"][0]
                .as_str()
                .unwrap_or("")
                .to_owned();
            let repos = match mode {
                Mode::TwoRepos => {
                    json!([{"full_name": format!("o/{name}")}, {"full_name": "o/other"}])
                }
                _ => json!([{"full_name": format!("o/{name}")}]),
            };
            let token = format!("ghs_fake{:032}", state.minted.len() + 1);
            state.minted.push(token.clone());
            let now = loop_warden::server::unix_now();
            (
                201,
                json!({
                    "token": token,
                    "expires_at": format_utc(now + 3600),
                    "permissions": asked.body["permissions"].clone(),
                    "repository_selection": "selected",
                    "repositories": repos,
                }),
            )
        }
        ("DELETE", "/installation/token") if state.refuse_revokes => {
            (500, json!({"message": "Server Error"}))
        }
        ("DELETE", "/installation/token") => {
            state.revoked.push(bearer);
            (204, Value::Null)
        }
        _ => (404, json!({"message": "Not Found"})),
    }
}

/// V3 Studio's step route over HTTP: answers `answer` for the step of run `run-1` it names (or,
/// from `start_for_any_step`, for any step at all), to the bearer of `token` alone, and keeps
/// each request's path and authorization.
pub struct FakeStudioHttp {
    pub url: String,
    pub asked: Arc<Mutex<Vec<(String, String)>>>,
}

impl FakeStudioHttp {
    pub fn start(token: &str, answer: Value) -> Self {
        let name = answer["step"]["name"].as_str().unwrap_or("");
        let path = format!(
            "/api/workflows/runs/run-1/steps/{}",
            loop_warden::http::encode_segment(name)
        );
        Self::serve(token, answer, move |asked| asked == path)
    }

    pub fn start_for_any_step(token: &str, answer: Value) -> Self {
        Self::serve(token, answer, |asked| {
            asked.starts_with("/api/workflows/runs/run-1/steps/")
        })
    }

    fn serve(
        token: &str,
        answer: Value,
        answers: impl Fn(&str) -> bool + Send + Sync + 'static,
    ) -> Self {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let (seen, token) = (Arc::clone(&asked), format!("Bearer {token}"));
        let url = serve_http(move |request| {
            seen.lock()
                .unwrap()
                .push((request.path.clone(), request.authorization.clone()));
            if request.authorization != token {
                return (401, json!({"code": "unauthorized"}));
            }
            if request.method != "GET" || !answers(&request.path) {
                return (
                    404,
                    json!({"code": "not_found", "reason": "workflow_run_not_found"}),
                );
            }
            (200, answer.clone())
        });
        FakeStudioHttp { url, asked }
    }
}

/// What V3 Studio answers for a running builder step whose project pushes to `o/r`.
pub fn studio_answer() -> Value {
    json!({
        "run": {"runId": "run-1", "workflow": "loop", "status": "running"},
        "step": {"name": "build", "kind": "agent", "status": "running", "attempts": 1,
                 "detail": null, "threadId": "thread-1", "environmentId": null,
                 "result": null, "said": null,
                 "startedAt": "2026-12-14T00:00:00.000Z", "endedAt": null},
        "role": "builder",
        "project": {"id": "p", "repository":
            {"provider": "github", "host": "github.com", "owner": "o", "name": "r",
             "remote": "origin"}},
    })
}

/// A made-up token in GitHub's stateless shape: `ghs_42_`, then a JWT with `jwt`'s header and a
/// payload and signature of its own, about as long as GitHub's.
pub fn stateless_token(jwt: &str, n: usize) -> String {
    let header = jwt.split('.').next().unwrap_or("");
    let signature = "c2lnbmVkLWJ5LWdpdGh1Yg-_".repeat(19);
    format!("ghs_42_{header}.eyJmYWtlIjp7Im4iOnt9fX0{n:04}.{signature}")
}

/// An RS256 JWT signed by the App's key, issued as `id`, good for at most ten minutes.
fn jwt_ok(jwt: &str, public_der: &[u8], id: &str) -> bool {
    let parts: Vec<&str> = jwt.split('.').collect();
    let [header, claims, signature] = parts.as_slice() else {
        return false;
    };
    let (Some(h), Some(c), Some(sig)) = (
        decode64url(header),
        decode64url(claims),
        decode64url(signature),
    ) else {
        return false;
    };
    let signed = format!("{header}.{claims}");
    if UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, public_der)
        .verify(signed.as_bytes(), &sig)
        .is_err()
    {
        return false;
    }
    let (Ok(h), Ok(c)) = (
        serde_json::from_slice::<Value>(&h),
        serde_json::from_slice::<Value>(&c),
    ) else {
        return false;
    };
    let (iat, exp) = (
        c["iat"].as_u64().unwrap_or(0),
        c["exp"].as_u64().unwrap_or(0),
    );
    h["alg"] == "RS256" && c["iss"] == id && exp > iat && exp - iat <= 600
}

fn decode64url(text: &str) -> Option<Vec<u8>> {
    let value = |c: u8| -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        } as u32)
    };
    let mut out = Vec::new();
    for chunk in text.as_bytes().chunks(4) {
        let mut n = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            n |= value(c)? << (18 - 6 * i);
        }
        for i in 0..chunk.len().saturating_sub(1) {
            out.push((n >> (16 - 8 * i)) as u8);
        }
    }
    Some(out)
}

type Steps = HashMap<(String, String), Result<StepView, LookupError>>;

/// V3 Studio as a table of steps.
#[derive(Default, Clone)]
pub struct FakeStudio {
    pub steps: Arc<Mutex<Steps>>,
    /// What a step becomes once it has been read, as when its run is cancelled meanwhile.
    pub then: Arc<Mutex<Steps>>,
}

impl FakeStudio {
    pub fn set(&self, run: &str, step: &str, view: Result<StepView, LookupError>) {
        self.steps
            .lock()
            .unwrap()
            .insert((run.to_owned(), step.to_owned()), view);
    }

    /// After the next read of this step, it answers `view`.
    pub fn then(&self, run: &str, step: &str, view: Result<StepView, LookupError>) {
        self.then
            .lock()
            .unwrap()
            .insert((run.to_owned(), step.to_owned()), view);
    }
}

impl Studio for FakeStudio {
    fn step(&self, run: &str, step: &str) -> Result<StepView, LookupError> {
        let key = (run.to_owned(), step.to_owned());
        let mut steps = self.steps.lock().unwrap();
        let view = steps
            .get(&key)
            .cloned()
            .unwrap_or(Err(LookupError::NotFound));
        if let Some(next) = self.then.lock().unwrap().remove(&key) {
            steps.insert(key, next);
        }
        view
    }
}

/// A running builder step of a running run, in project `p` whose repo is `repo`.
pub fn live(repo: Option<&str>) -> StepView {
    StepView {
        run_status: "running".into(),
        step_kind: "agent".into(),
        step_status: "running".into(),
        project: Some("p".into()),
        repo: repo.map(str::to_owned),
        role: Some("builder".into()),
        sites: None,
    }
}
