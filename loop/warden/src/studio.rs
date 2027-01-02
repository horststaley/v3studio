//! What the warden asks V3 Studio, with a read-only token: is this run's step live, and whose is
//! it; and, for the gate, what a step produced and what a question asked.

use serde::{Deserialize, Serialize};

use crate::confirm::ChangeRead;
use crate::http::{self, Base, encode_segment};
use crate::login::UseRead;
use crate::object::{Object, object, objects};
use crate::phones::OfferedKey;
use crate::secret::{Matcher, Secret};

/// One step of one run, as V3 Studio has it now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepView {
    /// The run's status: `running`, `waiting`, `paused`, `completed`, `stopped`, `skipped` or
    /// `cancelled`.
    pub run_status: String,
    /// The step's kind: `agent` for a step a session runs.
    pub step_kind: String,
    /// The step's status: `running`, `completed` or `failed`.
    pub step_status: String,
    /// The V3 Studio project of the step's thread; None for a step with no thread on that server.
    pub project: Option<String>,
    /// That project's GitHub repo as `owner/name`, if it has one.
    pub repo: Option<String>,
    /// The step's role, from its thread's workflow origin as V3 Studio holds it; None for a step
    /// with no thread on that server, or none V3 Studio names.
    pub role: Option<String>,
    /// The internet sites the step may reach; None but for a dispatcher's step on that server.
    pub sites: Option<Sites>,
}

/// The role of a project's dispatcher, the only one that has sites.
pub const DISPATCHER: &str = "dispatcher";

/// The internet sites a dispatcher may reach, as its project's owner set them. The egress proxy
/// judges a site by them; the warden passes them on as V3 Studio gives them.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct Sites {
    /// Whether every site not refused is allowed.
    pub all: bool,
    pub allowed: Vec<String>,
    pub refused: Vec<String>,
    /// The sites open over SSH. None, and left out of the warden's answer, from a V3 Studio older
    /// than they are, so the proxy can tell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh: Option<Vec<String>>,
}

impl StepView {
    /// None if a session may act for this step now, or why not. Only a running agent step of a
    /// run that's running, or waiting on another of its steps, is live.
    /// V3 Studio's words are quoted only when they're ones the contract names: anything else
    /// could be any text, even a secret V3 Studio had no business holding.
    pub fn not_live(&self) -> Option<String> {
        if !matches!(self.run_status.as_str(), "running" | "waiting") {
            return Some(match known(&self.run_status, RUN_STATUSES) {
                Some(status) => format!("the run is {status}"),
                None => "the run's status isn't one the warden knows".into(),
            });
        }
        if self.step_kind != "agent" {
            return Some(match known(&self.step_kind, STEP_KINDS) {
                Some(kind) => format!("the step is a {kind} step, not an agent's"),
                None => "the step's kind isn't one the warden knows".into(),
            });
        }
        if self.step_status != "running" {
            return Some(match known(&self.step_status, STEP_STATUSES) {
                Some(status) => format!("the step is {status}"),
                None => "the step's status isn't one the warden knows".into(),
            });
        }
        None
    }
}

/// The contracts' `WorkflowRunStatus`, and `WorkflowStep`'s kinds and statuses.
const RUN_STATUSES: &[&str] = &[
    "running",
    "waiting",
    "paused",
    "completed",
    "stopped",
    "skipped",
    "cancelled",
];
const STEP_KINDS: &[&str] = &["step", "wait", "agent", "ask", "sleep", "queue"];
const STEP_STATUSES: &[&str] = &["running", "completed", "failed"];

fn known<'a>(word: &'a str, words: &[&str]) -> Option<&'a str> {
    words.contains(&word).then_some(word)
}

/// Why a lookup found nothing to go on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LookupError {
    /// V3 Studio has no such run, or no such step in it.
    NotFound,
    /// V3 Studio couldn't be asked, or answered in a way the warden doesn't read.
    Failed(String),
}

impl std::fmt::Display for LookupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LookupError::NotFound => f.write_str("V3 Studio has no such run and step"),
            LookupError::Failed(why) => write!(f, "V3 Studio: {why}"),
        }
    }
}

/// V3 Studio, read-only.
pub trait Studio: Send + Sync {
    fn step(&self, run: &str, step: &str) -> Result<StepView, LookupError>;
}

/// V3 Studio's answer to `GET /api/workflows/runs/:runId/steps/:step`: the run, the step as the
/// contracts' `WorkflowStep`, and the step's project. Only the fields named here are read.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct StepRead {
    #[serde(deserialize_with = "object")]
    pub run: RunRead,
    #[serde(deserialize_with = "object")]
    pub step: StepState,
    /// The role of the step's own thread, which only V3 Studio's server writes. An answer
    /// without it names none.
    #[serde(default)]
    pub role: Option<String>,
    pub project: Option<ProjectRead>,
    /// A dispatcher's sites. Absent or null is none; anything else but whole lists makes the
    /// answer unreadable.
    #[serde(default, deserialize_with = "sites")]
    pub sites: Option<Sites>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRead {
    pub run_id: String,
    /// The workflow's name.
    pub workflow: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepState {
    pub name: String,
    pub kind: String,
    pub status: String,
    /// Null for a step with no thread; an answer without the field is refused.
    #[serde(deserialize_with = "nullable")]
    pub thread_id: Option<String>,
    /// Null for a thread on V3 Studio's own server; an answer without it is refused, since its
    /// absence must not read as "here".
    #[serde(deserialize_with = "nullable")]
    pub environment_id: Option<String>,
    /// What the step produced: for a question, its answer. Null while it has none.
    #[serde(default)]
    pub result: serde_json::Value,
    /// For a question, what was asked: its title, choices, kind and data.
    #[serde(default)]
    pub request: serde_json::Value,
    /// For a question, which asking of it `request` is; its answer in `result` names the asking
    /// it answered. None for a question that closed before V3 Studio named askings.
    #[serde(default)]
    pub asking: Option<String>,
}

/// A field that must be present, though it may be null. (`deserialize_with` takes away serde's
/// default of None for a missing `Option`.)
fn nullable<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(d)
}

/// An object of a `Sites`, or null. Read as a map first, since serde takes a struct from an array
/// of its fields too.
fn sites<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Sites>, D::Error> {
    let Some(fields) = Option::<serde_json::Map<String, serde_json::Value>>::deserialize(d)? else {
        return Ok(None);
    };
    serde_json::from_value(fields.into())
        .map(Some)
        .map_err(|_| serde::de::Error::custom("sites isn't all, allowed, refused and ssh"))
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ProjectRead {
    pub id: String,
    pub repository: Option<RepositoryRead>,
}

/// The repo the project's checkout pushes to.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct RepositoryRead {
    pub provider: Option<String>,
    /// The host the remote resolves to, past any SSH host alias, such as `github.com`.
    pub host: String,
    pub owner: String,
    pub name: String,
    pub remote: String,
}

impl StepRead {
    /// What the warden goes on. The project counts only when the step's thread is on that
    /// server, and its repo only when it's on GitHub at `github_host`, the host whose API the
    /// warden mints tokens from: the same owner and name elsewhere are another repo.
    pub fn view(self, github_host: &str) -> StepView {
        // V3 Studio's thread ids are never blank; a blank one is no thread, not this server's.
        let here = self
            .step
            .thread_id
            .as_deref()
            .is_some_and(|id| !id.trim().is_empty())
            && self.step.environment_id.is_none();
        let role = self.role.filter(|_| here);
        let sites = self.sites.filter(|_| role.as_deref() == Some(DISPATCHER));
        let (project, repo) = match self.project.filter(|_| here) {
            Some(project) => {
                let repo = project
                    .repository
                    .filter(|r| {
                        r.provider.as_deref() == Some("github")
                            && r.host.eq_ignore_ascii_case(github_host)
                    })
                    .map(|r| format!("{}/{}", r.owner, r.name));
                (Some(project.id), repo)
            }
            None => (None, None),
        };
        StepView {
            run_status: self.run.status,
            step_kind: self.step.kind,
            step_status: self.step.status,
            project,
            repo,
            role,
            sites,
        }
    }
}

/// V3 Studio over HTTP, with a token that holds only `orchestration:read`.
pub struct HttpStudio {
    base: Base,
    token: Secret,
    agent: ureq::Agent,
    github_host: String,
}

impl HttpStudio {
    /// A client that counts a repo on `github.com` alone; see `for_github_host`.
    pub fn new(base: Base, token: Secret) -> Self {
        let agent = http::agent(&base);
        HttpStudio {
            base,
            token,
            agent,
            github_host: "github.com".into(),
        }
    }

    /// Counts a repo only on `host`, the GitHub the warden mints tokens for.
    pub fn for_github_host(mut self, host: &str) -> Self {
        self.github_host = host.to_owned();
        self
    }

    /// One step of one run, as V3 Studio answers it.
    pub fn read_step(&self, run: &str, step: &str) -> Result<StepRead, LookupError> {
        let parsed = self.get(
            &format!(
                "/api/workflows/runs/{}/steps/{}",
                encode_segment(run),
                encode_segment(step)
            ),
            http::MAX_BODY,
        )?;
        let Object(read): Object<StepRead> = serde_json::from_value(parsed)
            .map_err(|_| LookupError::Failed("its answer didn't parse".into()))?;
        if read.run.run_id != run || read.step.name != step {
            return Err(LookupError::Failed(
                "it answered for another run or step".into(),
            ));
        }
        Ok(read)
    }

    /// The name of every step of one run, as V3 Studio lists them. A run's list may be long, so
    /// it may run to `MAX_PAGE`; a longer one is refused, never read in part.
    pub fn step_names(&self, run: &str) -> Result<Vec<String>, LookupError> {
        let parsed = self.get(
            &format!("/api/workflows/runs/{}/steps", encode_segment(run)),
            http::MAX_PAGE,
        )?;
        let list: StepNames = serde_json::from_value(parsed)
            .map_err(|_| LookupError::Failed("its list of steps didn't parse".into()))?;
        if list.run_id != run {
            return Err(LookupError::Failed(
                "it listed the steps of another run".into(),
            ));
        }
        Ok(list.steps)
    }

    /// The session that asked for a change to the logins, by the change's number.
    pub fn login_change(&self, change: &str) -> Result<ChangeRead, LookupError> {
        let parsed = self.get(
            &format!("/api/logins/changes/{}", encode_segment(change)),
            http::MAX_BODY,
        )?;
        serde_json::from_value(parsed)
            .map(|Object(read)| read)
            .map_err(|_| LookupError::Failed("its answer didn't parse".into()))
    }

    /// The run that the use of a login is for, by the use's number.
    pub fn login_use(&self, number: &str) -> Result<UseRead, LookupError> {
        let parsed = self.get(
            &format!("/api/logins/uses/{}", encode_segment(number)),
            http::MAX_BODY,
        )?;
        serde_json::from_value(parsed)
            .map(|Object(read)| read)
            .map_err(|_| LookupError::Failed("its answer didn't parse".into()))
    }

    /// The keys that apps gave V3 Studio for its owner to add, each with the app's name. Its code isn't
    /// among them: `crate::phones` works that out from the key.
    pub fn phone_keys(&self) -> Result<Vec<OfferedKey>, String> {
        #[derive(Deserialize)]
        struct Offered {
            #[serde(deserialize_with = "objects")]
            keys: Vec<OfferedKey>,
        }
        let parsed = self
            .get("/api/workflows/phone-keys", http::MAX_BODY)
            .map_err(|why| match why {
                LookupError::NotFound => {
                    "this V3 Studio passes no phones' keys on; update it first".to_owned()
                }
                why => why.to_string(),
            })?;
        serde_json::from_value(parsed)
            .map(|Object(Offered { keys })| keys)
            .map_err(|_| "V3 Studio's list of phones' keys didn't parse".to_owned())
    }

    /// GETs `path`, read up to `limit`, as JSON, refused if any of it quotes the warden's token.
    fn get(&self, path: &str, limit: u64) -> Result<serde_json::Value, LookupError> {
        if self.token.expose_str().is_none() {
            return Err(LookupError::Failed("the token isn't text".into()));
        }
        let auth = self.token.bearer();
        let answer = http::call_within(
            self.agent
                .get(self.base.join(path))
                .header("Accept", "application/json")
                .header("Authorization", auth.expose_str().unwrap_or_default())
                .call(),
            "V3 Studio",
            limit,
        )
        .map_err(LookupError::Failed)?;
        // Its words go into reasons and the audit log, so they mustn't hold the token it was sent.
        if self.token.appears_in(answer.body.expose()) {
            return Err(LookupError::Failed(
                "its answer quoted the warden's token".into(),
            ));
        }
        match answer.status {
            200 => {
                let parsed: serde_json::Value = serde_json::from_slice(answer.body.expose())
                    .map_err(|_| LookupError::Failed("its answer didn't parse".into()))?;
                // Checked again as decoded, since a `\u` escape hides it from the bytes.
                if quotes(&parsed, &self.token.matcher()) {
                    return Err(LookupError::Failed(
                        "its answer quoted the warden's token".into(),
                    ));
                }
                Ok(parsed)
            }
            404 => Err(LookupError::NotFound),
            401 | 403 => Err(LookupError::Failed(format!(
                "it refused the warden's token (HTTP {}); it needs orchestration:read",
                answer.status
            ))),
            status => Err(LookupError::Failed(format!("it answered HTTP {status}"))),
        }
    }
}

/// V3 Studio's answer to `GET /api/workflows/runs/:runId/steps`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StepNames {
    run_id: String,
    steps: Vec<String>,
}

/// Whether any string in `value`, keys included, holds any part of the secret `secret` finds.
/// One matcher for the whole answer: an answer of many short strings costs no more than one.
pub(crate) fn quotes(value: &serde_json::Value, secret: &Matcher<'_>) -> bool {
    use serde_json::Value;
    match value {
        Value::String(text) => secret.found_in(text.as_bytes()),
        Value::Array(items) => items.iter().any(|item| quotes(item, secret)),
        Value::Object(fields) => fields
            .iter()
            .any(|(key, item)| secret.found_in(key.as_bytes()) || quotes(item, secret)),
        _ => false,
    }
}

impl Studio for HttpStudio {
    fn step(&self, run: &str, step: &str) -> Result<StepView, LookupError> {
        self.read_step(run, step)
            .map(|read| read.view(&self.github_host))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(run: &str, kind: &str, step: &str) -> StepView {
        StepView {
            run_status: run.into(),
            step_kind: kind.into(),
            step_status: step.into(),
            project: Some("p".into()),
            repo: Some("o/r".into()),
            role: Some("builder".into()),
            sites: None,
        }
    }

    #[test]
    fn refuses_a_step_without_its_thread_or_environment() {
        let step = |fields: &str| {
            serde_json::from_str::<StepState>(&format!(
                r#"{{"name": "b", "kind": "agent", "status": "running"{fields}}}"#
            ))
        };
        let both = step(r#", "threadId": "t", "environmentId": null"#).unwrap();
        assert_eq!(
            (both.thread_id.as_deref(), both.environment_id),
            (Some("t"), None)
        );
        assert!(step(r#", "threadId": "t""#).is_err());
        assert!(step(r#", "environmentId": null"#).is_err());
    }

    #[test]
    fn finds_a_token_hidden_by_json_escapes() {
        let token = Secret::from_string("studio-token-0123456789".into());
        // Every character `\u`-escaped: the bytes hold none of the token, the decoded text does.
        let hidden: String = "studio-token-0123456789"
            .bytes()
            .map(|b| format!("\\u{b:04x}"))
            .collect();
        let escaped = format!(r#"{{"project": {{"id": "{hidden}"}}}}"#);
        assert!(!token.appears_in(escaped.as_bytes()));
        assert!(quotes(
            &serde_json::from_str(&escaped).unwrap(),
            &token.matcher()
        ));
        let in_key = format!(r#"{{"x": [{{"{hidden}": 1}}]}}"#);
        assert!(quotes(
            &serde_json::from_str(&in_key).unwrap(),
            &token.matcher()
        ));
        let clean = r#"{"project": {"id": "p", "n": [1, true, null]}}"#;
        assert!(!quotes(
            &serde_json::from_str(clean).unwrap(),
            &token.matcher()
        ));
    }

    #[test]
    fn checks_an_answer_of_many_strings_quickly() {
        // A 4 KiB token against an answer of 80,000 short strings: one sort, not one per string.
        let token = Secret::new((0..4096u32).map(|i| b'!' + (i * 7 % 90) as u8).collect());
        let many = serde_json::Value::Array(vec![serde_json::json!("ab"); 80_000]);
        let started = std::time::Instant::now();
        assert!(!quotes(&many, &token.matcher()));
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    #[test]
    fn reads_v3_studios_answer() {
        let answer = r#"{
            "run": {"runId": "run-1", "workflow": "loop", "status": "running"},
            "step": {"name": "build", "kind": "agent", "status": "running", "attempts": 1,
                     "detail": null, "threadId": "t", "environmentId": null,
                     "result": {"any": "json"}, "said": null,
                     "startedAt": "2026-12-14T00:00:00.000Z", "endedAt": null, "later": 1},
            "role": "builder",
            "project": {"id": "p", "repository":
                {"provider": "github", "host": "github.com", "owner": "o",
                 "name": "r", "remote": "origin"}},
            "questions": []
        }"#;
        let read: StepRead = serde_json::from_str(answer).unwrap();
        assert_eq!(read.step.thread_id.as_deref(), Some("t"));
        assert_eq!(read.run.workflow, "loop");
        assert_eq!(
            read.clone().view("github.com"),
            view("running", "agent", "running")
        );
        assert_eq!(read.clone().view("GitHub.com").repo, Some("o/r".into()));
        // The same owner and name on another GitHub are another repo.
        assert_eq!(read.clone().view("ghe.example").repo, None);

        let mut other = read.clone();
        other
            .project
            .as_mut()
            .unwrap()
            .repository
            .as_mut()
            .unwrap()
            .provider = Some("gitlab".into());
        assert_eq!(other.view("github.com").repo, None);
        // A blank thread id is no thread: neither the project nor the role counts.
        for blank in ["", "  "] {
            let mut blank_thread = read.clone();
            blank_thread.step.thread_id = Some(blank.into());
            let blank_thread = blank_thread.view("github.com");
            assert_eq!(
                (blank_thread.project, blank_thread.repo, blank_thread.role),
                (None, None, None)
            );
        }
        // Nor for a thread on a linked machine, whose role this server doesn't hold.
        let mut elsewhere = read.clone();
        elsewhere.step.environment_id = Some("env-2".into());
        assert_eq!(elsewhere.view("github.com").role, None);
        // An answer that names no role, as an older server's, gives none.
        let mut unnamed: serde_json::Value = serde_json::from_str(answer).unwrap();
        unnamed.as_object_mut().unwrap().remove("role");
        let unnamed: StepRead = serde_json::from_value(unnamed).unwrap();
        assert_eq!(unnamed.view("github.com").role, None);
        let mut none = read;
        none.project = None;
        let none = none.view("github.com");
        assert_eq!((none.project, none.repo), (None, None));
    }

    #[test]
    fn a_dispatchers_step_here_alone_has_sites() {
        // The answer for a step of role `role`, with `sites` as given, or without the field.
        let answer = |role: &str, sites: Option<&str>| {
            let sites = sites.map_or(String::new(), |sites| format!(r#", "sites": {sites}"#));
            serde_json::from_str::<serde_json::Value>(&format!(
                r#"{{"run": {{"runId": "r", "workflow": "loop", "status": "running"}},
                    "step": {{"name": "s", "kind": "agent", "status": "running",
                              "threadId": "t", "environmentId": null}},
                    "role": "{role}", "project": null{sites}}}"#
            ))
            .and_then(serde_json::from_value::<StepRead>)
        };
        let given = r#"{"all": false, "allowed": ["b.example", "", "b.example", "\u0000*"],
                        "refused": ["é"], "note": 1}"#;
        let lists = Sites {
            all: false,
            allowed: ["b.example", "", "b.example", "\0*"]
                .map(String::from)
                .into(),
            refused: vec!["é".into()],
            ssh: None,
        };
        let read = answer("dispatcher", Some(given)).unwrap();
        assert_eq!(read.clone().view("github.com").sites, Some(lists.clone()));
        assert!(!serde_json::to_string(&lists).unwrap().contains("ssh"));
        let over_ssh = given.replace(r#""note": 1"#, r#""ssh": ["Git.example", "", "*"]"#);
        let passed = answer("dispatcher", Some(&over_ssh)).unwrap();
        let passed = passed.view("github.com").sites.unwrap();
        assert_eq!(
            serde_json::to_value(passed).unwrap(),
            serde_json::from_str::<serde_json::Value>(&over_ssh).unwrap()
        );

        for role in ["builder", "dispatch", "Dispatcher", " dispatcher", ""] {
            let read = answer(role, Some(given)).unwrap();
            assert_eq!(read.view("github.com").sites, None, "{role:?}");
        }
        let mut elsewhere = read.clone();
        elsewhere.step.environment_id = Some("env-2".into());
        assert_eq!(elsewhere.view("github.com").sites, None);
        let mut blank_thread = read;
        blank_thread.step.thread_id = Some(" ".into());
        assert_eq!(blank_thread.view("github.com").sites, None);

        for absent in [None, Some("null")] {
            let read = answer("dispatcher", absent).unwrap();
            assert_eq!(read.view("github.com").sites, None);
        }
        // Lists that aren't whole make the answer unreadable, whatever the role.
        for broken in [
            "{}",
            "[]",
            "true",
            r#"[true, [], []]"#,
            r#"{"all": true, "allowed": []}"#,
            r#"{"all": 1, "allowed": [], "refused": []}"#,
            r#"{"all": true, "allowed": null, "refused": []}"#,
            r#"{"all": true, "allowed": [], "refused": [1]}"#,
        ] {
            for role in ["dispatcher", "builder"] {
                assert!(answer(role, Some(broken)).is_err(), "{role}: {broken}");
            }
        }
    }

    #[test]
    fn only_a_running_agent_step_of_a_live_run_is_live() {
        assert_eq!(view("running", "agent", "running").not_live(), None);
        assert_eq!(view("waiting", "agent", "running").not_live(), None);
        for run in ["paused", "completed", "stopped", "skipped", "cancelled", ""] {
            assert!(view(run, "agent", "running").not_live().is_some(), "{run}");
        }
        for step in ["completed", "failed", ""] {
            assert!(
                view("running", "agent", step).not_live().is_some(),
                "{step}"
            );
        }
        assert!(view("running", "step", "running").not_live().is_some());
        assert_eq!(
            view("cancelled", "agent", "running").not_live().as_deref(),
            Some("the run is cancelled")
        );
        // Words the contract doesn't name aren't quoted: they could be anything.
        for (run, kind, step) in [
            ("secret-ish", "agent", "running"),
            ("running", "secret-ish", "running"),
            ("running", "agent", "secret-ish"),
        ] {
            let why = view(run, kind, step).not_live().unwrap();
            assert!(!why.contains("secret-ish"), "{why}");
            assert!(why.contains("isn't one the warden knows"), "{why}");
        }
    }
}
