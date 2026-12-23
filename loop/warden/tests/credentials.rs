//! Credentials and spending end to end, against a fake GitHub over HTTP and a fake V3 Studio.

mod fakes;

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

use fakes::{
    FakeGitHub, FakeStudio, FakeStudioHttp, GENESIS_TOKEN, Mode, PUNCTUATION_TOKEN, RUN_AS_TOKEN,
    TestKey, live, make_key, studio_answer,
};
use loop_warden::audit::{AuditLog, Peer, Verdict};
use loop_warden::config::read_private;
use loop_warden::credentials::Credentials;
use loop_warden::github::{BUILDER, HttpGitHub, Permissions, REVIEWER};
use loop_warden::http::Base;
use loop_warden::policy::Policies;
use loop_warden::secret::Secret;
use loop_warden::server::unix_now;
use loop_warden::studio::{HttpStudio, LookupError, StepView, Studio};
use loop_warden::warden::{Reply, Warden};
use serde_json::{Value, json};

const LAUNCHER: Peer = Peer {
    uid: 4242,
    gid: 4242,
    pid: 1,
};
const PROXY: Peer = Peer {
    uid: 5151,
    gid: 5151,
    pid: 2,
};
const CLIENT_ID: &str = "Iv1.test";
const POLICY: &str =
    r#"permit (principal, action == Loop::Action::"credentials", resource == Loop::Repo::"o/r");"#;

struct Setup {
    dir: PathBuf,
    key: TestKey,
    github: FakeGitHub,
    studio: FakeStudio,
}

fn setup(name: &str) -> Setup {
    let dir = std::env::temp_dir().join(format!("loop-warden-creds-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("policies")).unwrap();
    // The key's folder must be the warden's alone to write, as `read_private` checks.
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::write(dir.join("policies/base.cedar"), POLICY).unwrap();
    let key = make_key(&dir);
    let github = FakeGitHub::start(key.public_der.clone(), CLIENT_ID);
    let studio = FakeStudio::default();
    studio.set("run-1", "build", Ok(live(Some("o/r"))));
    Setup {
        dir,
        key,
        github,
        studio,
    }
}

fn floors() -> BTreeMap<String, u64> {
    BTreeMap::from([("p".to_owned(), 1_000)])
}

impl Setup {
    fn warden(&self) -> Warden {
        self.warden_with(Box::new(self.studio.clone()))
    }

    fn warden_with(&self, studio: Box<dyn Studio>) -> Warden {
        let github = HttpGitHub::new(
            Base::parse(&self.github.url).unwrap(),
            CLIENT_ID.into(),
            BTreeMap::from([("O".to_owned(), 7)]),
            &read_private(&self.key.pem).unwrap(),
        )
        .unwrap();
        let credentials = Credentials::new(
            Box::new(github),
            studio,
            BTreeSet::from([LAUNCHER.uid]),
            floors(),
        )
        .with_proxies(BTreeSet::from([PROXY.uid]));
        Warden::new(
            Policies::load(&self.dir.join("policies")).unwrap(),
            AuditLog::open(&self.dir.join("audit.log")).unwrap(),
        )
        .with_credentials(credentials, unix_now())
        .unwrap()
    }

    fn audit(&self) -> String {
        std::fs::read_to_string(self.dir.join("audit.log")).unwrap()
    }

    fn records(&self) -> Vec<Value> {
        self.audit()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }
}

fn ask(warden: &Warden, request: Value, peer: Option<Peer>) -> Reply {
    warden.handle(request.to_string().as_bytes(), peer, unix_now())
}

fn credentials(run: &str, step: &str, repo: &str) -> Value {
    credentials_as(run, step, repo, "builder")
}

fn credentials_as(run: &str, step: &str, repo: &str, role: &str) -> Value {
    json!({"op": "credentials", "run": run, "step": step, "repo": repo, "role": role})
}

/// The permissions GitHub was asked for in its `n`th request.
fn asked_permissions(github: &FakeGitHub, n: usize) -> BTreeMap<String, String> {
    serde_json::from_value(github.state().seen[n].body["permissions"].clone()).unwrap()
}

fn as_map(permissions: Permissions) -> BTreeMap<String, String> {
    permissions
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect()
}

#[test]
fn grants_a_token_for_the_runs_repo_alone() {
    let s = setup("grant");
    let w = s.warden();
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let granted = reply.credentials.as_ref().unwrap();
    assert_eq!(granted.repo, "o/r");
    assert!(granted.token.expose_str().unwrap().starts_with("ghs_fake"));
    let ticket = granted.proxy_ticket.expose_str().unwrap();
    assert!(ticket.starts_with("wpt_"));
    assert_eq!(granted.expires_at, granted.proxy_ticket_expires_at);

    // GitHub was asked once, as installation 7, for exactly one repo and the fewest permissions,
    // with a JWT the App's key signed.
    let state = s.github.state();
    assert_eq!(state.seen.len(), 1);
    let seen = &state.seen[0];
    assert_eq!(seen.method, "POST");
    assert_eq!(seen.path, "/app/installations/7/access_tokens");
    assert_eq!(seen.body["repositories"], json!(["r"]));
    assert_eq!(seen.body.as_object().unwrap().len(), 2, "{}", seen.body);
    assert_eq!(state.bad_jwts, 0);
    drop(state);
    assert_eq!(asked_permissions(&s.github, 0), as_map(BUILDER));

    // The proxy will find the session by its ticket.
    let session = w.proxy_session(ticket, unix_now()).unwrap();
    assert_eq!(
        (
            session.run.as_str(),
            session.step.as_str(),
            session.repo.as_str()
        ),
        ("run-1", "build", "o/r")
    );
    assert!(w.proxy_session("wpt_unknown", unix_now()).is_none());

    // The record keeps the repo, the role and the expiry, and nothing of the token.
    let records = s.records();
    let record = records.last().unwrap();
    assert_eq!(record["op"], "credentials");
    assert_eq!(record["decision"], "allow");
    assert_eq!(record["run"], "run-1");
    assert_eq!(record["step"], "build");
    assert_eq!(record["grant"]["repo"], "o/r");
    assert_eq!(record["grant"]["role"], "builder");
    assert!(record["grant"]["expires_at"].as_u64().unwrap() > unix_now());
    assert_eq!(record["grant"].as_object().unwrap().len(), 3);
}

#[test]
fn a_reviewer_gets_a_token_that_cannot_push() {
    let s = setup("reviewer");
    s.studio.set(
        "run-1",
        "review/1/glm",
        Ok(StepView {
            role: Some("reviewer".into()),
            ..live(Some("o/r"))
        }),
    );
    let w = s.warden();
    let reply = ask(
        &w,
        credentials_as("run-1", "review/1/glm", "o/r", "reviewer"),
        Some(LAUNCHER),
    );
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    // GitHub was asked for read alone, and granted it: no contents or pull_requests write.
    let asked = asked_permissions(&s.github, 0);
    assert_eq!(asked, as_map(REVIEWER));
    assert!(asked.values().all(|level| level == "read"), "{asked:?}");
    let granted = reply.credentials.as_ref().unwrap();
    assert_eq!(
        granted.permissions.get("contents").map(String::as_str),
        Some("read")
    );
    assert!(
        granted.permissions.values().all(|level| level == "read"),
        "{:?}",
        granted.permissions
    );
    assert!(
        reply
            .reasons
            .iter()
            .any(|r| r.starts_with("reviewer token and proxy ticket for o/r")),
        "{:?}",
        reply.reasons
    );
    let records = s.records();
    let record = records.last().unwrap();
    assert_eq!(record["grant"]["role"], "reviewer");
    let token = granted.token.expose_str().unwrap();
    assert!(!s.audit().contains(token));
}

#[test]
fn a_step_with_no_role_or_one_the_warden_doesnt_name_gets_no_token() {
    let s = setup("no-role");
    let w = s.warden();
    for (n, role) in [None, Some("owner"), Some("ghs_not_a_role"), Some("")]
        .into_iter()
        .enumerate()
    {
        let step = format!("step-{n}");
        s.studio.set(
            "run-1",
            &step,
            Ok(StepView {
                role: role.map(str::to_owned),
                ..live(Some("o/r"))
            }),
        );
        let reply = ask(&w, credentials("run-1", &step, "o/r"), Some(LAUNCHER));
        assert_eq!(reply.decision, Verdict::Deny, "{role:?}");
        assert!(reply.credentials.is_none());
        let why = reply.reasons.join("; ");
        assert!(
            why.contains("no role") || why.contains("isn't one the warden mints tokens for"),
            "{why}"
        );
        // V3 Studio's words the warden doesn't know aren't quoted.
        assert!(!why.contains("owner") && !why.contains("ghs_"), "{why}");
    }
    // A request naming no role, or one the warden doesn't mint for, is refused as it's read.
    for request in [
        json!({"op": "credentials", "run": "run-1", "step": "build", "repo": "o/r"}),
        credentials_as("run-1", "build", "o/r", "owner"),
        credentials_as("run-1", "build", "o/r", "Builder"),
    ] {
        let reply = ask(&w, request.clone(), Some(LAUNCHER));
        assert_eq!(reply.decision, Verdict::Deny, "{request}");
    }
    // GitHub was never asked.
    assert!(s.github.state().seen.is_empty());
}

#[test]
fn a_session_cant_claim_another_role_than_its_steps() {
    let s = setup("claim");
    s.studio.set(
        "run-1",
        "review/1/glm",
        Ok(StepView {
            role: Some("reviewer".into()),
            ..live(Some("o/r"))
        }),
    );
    let w = s.warden();
    // A reviewer's box asking as a builder, or a builder's as a dispatcher.
    for (step, role) in [("review/1/glm", "builder"), ("build", "dispatch")] {
        let reply = ask(
            &w,
            credentials_as("run-1", step, "o/r", role),
            Some(LAUNCHER),
        );
        assert_eq!(reply.decision, Verdict::Deny, "{step} as {role}");
        assert!(reply.credentials.is_none());
        assert!(
            reply.reasons[0].contains(&format!("not the {role} asked for")),
            "{:?}",
            reply.reasons
        );
    }
    assert!(s.github.state().seen.is_empty());
    // Each step still gets its own role's token.
    let reply = ask(
        &w,
        credentials_as("run-1", "review/1/glm", "o/r", "reviewer"),
        Some(LAUNCHER),
    );
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert_eq!(asked_permissions(&s.github, 0), as_map(REVIEWER));
}

#[test]
fn a_role_changed_while_github_answers_gets_nothing() {
    let s = setup("role-changed");
    let w = s.warden();
    // Read once as the builder's, then V3 Studio names the step a reviewer's.
    s.studio.then(
        "run-1",
        "build",
        Ok(StepView {
            role: Some("reviewer".into()),
            ..live(Some("o/r"))
        }),
    );
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny, "{:?}", reply.reasons);
    assert!(reply.credentials.is_none());
    let state = s.github.state();
    assert_eq!(state.minted.len(), 1);
    assert_eq!(state.revoked, state.minted);
    drop(state);
    // And then the step gets no role at all.
    s.studio.then(
        "run-1",
        "build",
        Ok(StepView {
            role: None,
            ..live(Some("o/r"))
        }),
    );
    s.studio.set("run-1", "build", Ok(live(Some("o/r"))));
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny, "{:?}", reply.reasons);
    let state = s.github.state();
    assert_eq!(state.minted.len(), 2);
    assert_eq!(state.revoked, state.minted);
}

fn ticket(ticket: &str) -> Value {
    json!({"op": "ticket", "ticket": ticket})
}

#[test]
fn the_proxy_claims_a_ticket_once_and_no_one_else_can() {
    let s = setup("ticket");
    let w = s.warden();
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    let granted = reply.credentials.unwrap();
    let wpt = granted.proxy_ticket.expose_str().unwrap().to_owned();

    // Neither the launcher, nor a caller the socket can't name, may claim it, and trying
    // doesn't use it up.
    for peer in [Some(LAUNCHER), None] {
        let reply = ask(&w, ticket(&wpt), peer);
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(reply.session.is_none());
    }
    let reply = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let session = reply.session.unwrap();
    assert_eq!(
        (
            session.run.as_str(),
            session.step.as_str(),
            session.repo.as_str()
        ),
        ("run-1", "build", "o/r")
    );
    assert!(session.expires_at > unix_now());
    // Claimed once: a second claim, of a copy say, finds nothing.
    let again = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(again.decision, Verdict::Deny);
    assert!(
        again.reasons[0].contains("claimed already"),
        "{:?}",
        again.reasons
    );
    let unknown = ask(&w, ticket(&format!("wpt_{}", "ab".repeat(32))), Some(PROXY));
    assert_eq!(unknown.decision, Verdict::Deny);

    // The records name the session, never the ticket.
    let records = s.records();
    let claim = records
        .iter()
        .find(|r| r["op"] == "ticket" && r["decision"] == "allow")
        .unwrap();
    assert_eq!(claim["run"], "run-1");
    assert_eq!(claim["step"], "build");
    assert!(!s.audit().contains(&wpt[4..]));
    let reply_text = serde_json::to_string(&again).unwrap();
    assert!(!reply_text.contains(&wpt[4..]));
}

#[test]
fn a_forbid_for_the_run_stops_its_ticket_too() {
    let s = setup("ticket-forbid");
    let w = s.warden();
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    let wpt = reply
        .credentials
        .unwrap()
        .proxy_ticket
        .expose_str()
        .unwrap()
        .to_owned();
    let forbid = json!({
        "op": "forbid",
        "policy": "forbid (principal, action, resource) when { context.run_id == \"run-1\" };",
        "reason": "stop run-1",
    });
    assert_eq!(ask(&w, forbid, None).decision, Verdict::Allow);
    let reply = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
}

#[test]
fn refuses_a_dead_run_a_finished_step_or_another_repo() {
    let s = setup("refuse");
    let w = s.warden();
    let view = |run: &str, kind: &str, step: &str| {
        Ok(StepView {
            run_status: run.into(),
            step_kind: kind.into(),
            step_status: step.into(),
            ..live(Some("o/r"))
        })
    };
    let cases: Vec<(&str, Result<StepView, LookupError>, &str)> = vec![
        (
            "completed run",
            view("completed", "agent", "running"),
            "the run is completed",
        ),
        (
            "cancelled run",
            view("cancelled", "agent", "running"),
            "the run is cancelled",
        ),
        (
            "stopped run",
            view("stopped", "agent", "running"),
            "the run is stopped",
        ),
        (
            "paused run",
            view("paused", "agent", "running"),
            "the run is paused",
        ),
        (
            "finished step",
            view("running", "agent", "completed"),
            "the step is completed",
        ),
        (
            "failed step",
            view("running", "agent", "failed"),
            "the step is failed",
        ),
        (
            "not an agent",
            view("running", "ask", "running"),
            "not an agent's",
        ),
        ("unknown", Err(LookupError::NotFound), "has no step"),
        (
            "down",
            Err(LookupError::Failed("didn't answer".into())),
            "didn't answer",
        ),
        (
            "other repo",
            Ok(live(Some("o/other"))),
            "isn't the repo of the run's project",
        ),
        ("no repo", Ok(live(None)), "has no GitHub repo"),
    ];
    for (name, found, why) in cases {
        s.studio.set("run-x", name, found);
        let reply = ask(&w, credentials("run-x", name, "o/r"), Some(LAUNCHER));
        assert_eq!(reply.decision, Verdict::Deny, "{name}");
        assert!(reply.credentials.is_none());
        assert!(
            reply.reasons.iter().any(|r| r.contains(why)),
            "{name}: {:?}",
            reply.reasons
        );
    }
    // A repo the policies don't permit is refused before V3 Studio or GitHub is asked.
    s.studio.set("run-1", "build", Ok(live(Some("o/q"))));
    let reply = ask(&w, credentials("run-1", "build", "o/q"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert_eq!(reply.reasons, ["no permit allows it"]);
    assert!(s.github.state().seen.is_empty());
}

#[test]
fn only_the_launcher_may_ask() {
    let s = setup("callers");
    let w = s.warden();
    let other = Peer { uid: 1, ..LAUNCHER };
    for peer in [Some(other), None] {
        let reply = ask(&w, credentials("run-1", "build", "o/r"), peer);
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(
            reply.reasons[0].contains("may not ask"),
            "{:?}",
            reply.reasons
        );
        let spend = ask(
            &w,
            json!({"op":"spend","run":"run-1","step":"build","usd_micros":1}),
            peer,
        );
        assert_eq!(spend.decision, Verdict::Deny);
    }
    assert!(s.github.state().seen.is_empty());
}

#[test]
fn a_forbid_stops_credentials_for_its_run() {
    let s = setup("forbid");
    let w = s.warden();
    let forbid = json!({"op":"forbid","reason":"stop run-1",
        "policy":"forbid (principal, action, resource) when { context.run_id == \"run-1\" };"});
    assert_eq!(ask(&w, forbid, None).decision, Verdict::Allow);
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(s.github.state().seen.is_empty());
}

/// The fake V3 Studio, which runs `hook` as it's read the second time: after the mint, when the
/// warden asks again whether the run is live.
struct AfterMint {
    studio: FakeStudio,
    reads: AtomicUsize,
    hook: Arc<OnceLock<Box<dyn Fn() + Send + Sync>>>,
}

impl Studio for AfterMint {
    fn step(&self, run: &str, step: &str) -> Result<StepView, LookupError> {
        if self.reads.fetch_add(1, Ordering::SeqCst) == 1
            && let Some(hook) = self.hook.get()
        {
            hook();
        }
        self.studio.step(run, step)
    }
}

#[test]
fn a_forbid_recorded_while_github_answers_wins() {
    let s = setup("forbid-late");
    let hook = Arc::new(OnceLock::new());
    let w = Arc::new(s.warden_with(Box::new(AfterMint {
        studio: s.studio.clone(),
        reads: AtomicUsize::new(0),
        hook: Arc::clone(&hook),
    })));
    let weak = Arc::downgrade(&w);
    let forbid = json!({"op":"forbid","reason":"stop run-1",
        "policy":"forbid (principal, action, resource) when { context.run_id == \"run-1\" };"});
    let hooked: Box<dyn Fn() + Send + Sync> = Box::new(move || {
        let w = weak.upgrade().unwrap();
        assert_eq!(ask(&w, forbid.clone(), None).decision, Verdict::Allow);
    });
    assert!(hook.set(hooked).is_ok());

    // V3 Studio still says the run is live: only the policies, decided again, stop it.
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny, "{:?}", reply.reasons);
    assert!(reply.credentials.is_none());
    assert!(
        reply
            .reasons
            .iter()
            .any(|r| r.starts_with("forbid forbid-")),
        "{:?}",
        reply.reasons
    );
    let state = s.github.state();
    assert_eq!(state.minted.len(), 1);
    assert_eq!(state.revoked, state.minted);
    drop(state);
    let records = s.records();
    let last = records.last().unwrap();
    assert_eq!(last["op"], "credentials", "{last}");
    assert_eq!(last["decision"], "deny", "{last}");
    assert!(last.get("grant").is_none_or(Value::is_null), "{last}");
}

#[test]
fn a_token_wider_than_asked_is_revoked_not_handed_out() {
    let s = setup("wide");
    let w = s.warden();
    s.github.set(Mode::TwoRepos);
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.credentials.is_none());
    assert!(
        reply.reasons[0].contains("isn't for o/r alone") && reply.reasons[0].contains("revoked"),
        "{:?}",
        reply.reasons
    );
    let state = s.github.state();
    assert_eq!(state.revoked, state.minted);
    assert_eq!(state.revoked.len(), 1);
    drop(state);

    s.github.set(Mode::Refuse);
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.reasons[0].contains("HTTP 422"), "{:?}", reply.reasons);
}

#[test]
fn a_run_cancelled_while_github_answers_gets_nothing() {
    let s = setup("cancelled");
    let w = s.warden();
    s.studio.then(
        "run-1",
        "build",
        Ok(StepView {
            run_status: "cancelled".into(),
            ..live(Some("o/r"))
        }),
    );
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.credentials.is_none());
    assert!(
        reply.reasons[0].contains("the run is cancelled"),
        "{:?}",
        reply.reasons
    );
    let state = s.github.state();
    assert_eq!(state.minted.len(), 1);
    assert_eq!(state.revoked, state.minted);
}

#[test]
fn a_late_answer_that_quotes_the_new_token_is_not_recorded() {
    let s = setup("late-echo");
    let w = s.warden();
    // The fake's first token, which V3 Studio's second answer names as the project.
    let token = format!("ghs_fake{:032}", 1);
    s.studio.then(
        "run-1",
        "build",
        Ok(StepView {
            project: Some(token.clone()),
            ..live(Some("o/other"))
        }),
    );
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.credentials.is_none());
    assert_eq!(s.github.state().minted, std::slice::from_ref(&token));
    assert_eq!(s.github.state().revoked, std::slice::from_ref(&token));
    assert!(
        reply.reasons[0].contains("o/r isn't the repo of the run's project"),
        "{:?}",
        reply.reasons
    );
    assert!(!s.audit().contains(&token[4..]));
    assert!(!reply.reasons.iter().any(|r| r.contains(&token[4..])));
}

#[test]
fn v3_studios_project_id_is_never_quoted() {
    // The project id is V3 Studio's text, which could be anything: no reason quotes it, before
    // a mint or for a spend, until it's a project the config names.
    let s = setup("project-words");
    let w = s.warden();
    let echoed = "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJJdjEudGVzdCJ9.c2lnbmF0dXJl";
    for (step, repo) in [("other", Some("o/other")), ("none", None)] {
        s.studio.set(
            "run-1",
            step,
            Ok(StepView {
                project: Some(echoed.into()),
                ..live(repo)
            }),
        );
        let reply = ask(&w, credentials("run-1", step, "o/r"), Some(LAUNCHER));
        assert_eq!(reply.decision, Verdict::Deny, "{step}");
        assert!(!reply.reasons.iter().any(|r| r.contains("eyJ")), "{step}");
        let spent = ask(
            &w,
            json!({"op":"spend","run":"run-1","step":step,"usd_micros":1}),
            Some(LAUNCHER),
        );
        assert_eq!(spent.decision, Verdict::Deny, "{step}");
        assert!(
            spent.reasons == ["the run's project has no daily floor set"],
            "{:?}",
            spent.reasons
        );
    }
    assert!(s.github.state().seen.is_empty());
    assert!(!s.audit().contains("eyJ"));
}

#[test]
fn a_late_answer_in_words_the_warden_doesnt_know_is_not_quoted() {
    // After the mint, V3 Studio's own words could hold anything, the App's JWT included: only
    // words the contract names are quoted.
    let echoed = "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJJdjEudGVzdCJ9.c2lnbmF0dXJl";
    for (n, late) in [
        StepView {
            run_status: echoed.into(),
            ..live(Some("o/r"))
        },
        StepView {
            step_kind: echoed.into(),
            ..live(Some("o/r"))
        },
        StepView {
            step_status: echoed.into(),
            ..live(Some("o/r"))
        },
    ]
    .into_iter()
    .enumerate()
    {
        let s = setup(&format!("late-words-{n}"));
        let w = s.warden();
        s.studio.then("run-1", "build", Ok(late));
        let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(reply.credentials.is_none());
        assert!(
            reply.reasons[0].contains("isn't one the warden knows"),
            "{:?}",
            reply.reasons
        );
        assert!(!reply.reasons.iter().any(|r| r.contains("eyJ")));
        assert!(!s.audit().contains("eyJ"));
        let state = s.github.state();
        assert_eq!(state.revoked, state.minted);
    }
}

#[test]
fn the_apps_jwt_given_back_as_the_token_is_refused() {
    let s = setup("jwt-as-token");
    let w = s.warden();
    s.github.set(Mode::JwtAsToken);
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.credentials.is_none());
    assert!(
        reply.reasons[0].contains("App's JWT"),
        "{:?}",
        reply.reasons
    );
    let state = s.github.state();
    // Not sent back to be revoked, and not in the log.
    assert!(state.revoked.is_empty());
    let jwt = &state.jwts[0];
    assert!(!s.audit().contains(&jwt[jwt.len() - 32..]));
    drop(state);

    // A token that only holds part of the JWT is another token, refused and revoked.
    s.github.set(Mode::TwoReposWithJwtPart);
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.credentials.is_none());
    assert!(reply.reasons[0].contains("revoked"), "{:?}", reply.reasons);
    let state = s.github.state();
    assert_eq!(state.revoked, state.minted);
    assert_eq!(state.revoked.len(), 1);
    drop(state);

    // A token that holds the whole JWT, its claims and signature, which the public header
    // rebuilds, or its signature alone, is refused as the JWT, and revoked as another token.
    for (n, mode) in [
        Mode::JwtInToken,
        Mode::JwtClaimsInToken,
        Mode::JwtSignatureInToken,
    ]
    .into_iter()
    .enumerate()
    {
        s.github.set(mode);
        let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
        assert_eq!(reply.decision, Verdict::Deny, "{mode:?}");
        assert!(reply.credentials.is_none());
        assert!(
            reply.reasons[0].contains("App's JWT") && reply.reasons[0].contains("revoked"),
            "{mode:?}: {:?}",
            reply.reasons
        );
        let state = s.github.state();
        assert_eq!(state.revoked, state.minted);
        assert_eq!(state.revoked.len(), n + 2);
        let jwt = state.jwts.last().unwrap();
        let signature = jwt.rsplit('.').next().unwrap();
        assert!(state.revoked[n + 1].ends_with(signature), "{mode:?}");
        assert!(!s.audit().contains(&jwt[jwt.len() - 32..]));
    }
}

#[test]
fn grants_githubs_stateless_tokens_and_its_short_ones() {
    let s = setup("stateless");
    let w = s.warden();
    // GitHub's tokens before October 2026: 40 characters.
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let token = reply
        .credentials
        .as_ref()
        .unwrap()
        .token
        .expose_str()
        .unwrap();
    assert_eq!(token.len(), 40);

    // And since: `ghs_<app>_<JWT>`, a JWT of GitHub's whose header is the App's JWT's.
    s.github.set(Mode::Stateless);
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let token = reply
        .credentials
        .as_ref()
        .unwrap()
        .token
        .expose_str()
        .unwrap();
    let state = s.github.state();
    assert_eq!(state.minted.last().map(String::as_str), Some(token));
    let header = state.jwts.last().unwrap().split('.').next().unwrap();
    assert!(token.starts_with(&format!("ghs_42_{header}.")));
    assert!(token.len() > 500, "{}", token.len());
    assert!(state.revoked.is_empty());
}

#[test]
fn a_token_that_is_the_requests_own_text_is_refused() {
    // Handed out, it would be written to the log as the run's id: refused and revoked instead.
    let s = setup("run-as-token");
    let w = s.warden();
    s.studio.set(RUN_AS_TOKEN, "build", Ok(live(Some("o/r"))));
    s.github.set(Mode::RunAsToken);
    let reply = ask(
        &w,
        credentials(RUN_AS_TOKEN, "build", "o/r"),
        Some(LAUNCHER),
    );
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.credentials.is_none());
    assert_eq!(
        reply.reasons,
        ["GitHub's token is text the record holds, so it was refused"]
    );
    let state = s.github.state();
    assert_eq!(state.minted, [RUN_AS_TOKEN]);
    assert_eq!(state.revoked, state.minted);
    drop(state);
    let last = s.records().pop().unwrap();
    assert_eq!(last["decision"], "deny", "{last}");
    assert!(last.get("grant").is_none_or(Value::is_null), "{last}");
}

#[test]
fn a_token_that_is_the_records_chain_digest_is_refused() {
    // A new log's first record carries sixty-four zeroes as its `prev`: a token of just that
    // would be written there.
    let s = setup("genesis-token");
    let w = s.warden();
    assert!(s.records().is_empty());
    s.github.set(Mode::GenesisToken);
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.credentials.is_none());
    assert_eq!(
        reply.reasons,
        ["GitHub's token is text the record holds, so it was refused"]
    );
    let state = s.github.state();
    assert_eq!(state.minted, [GENESIS_TOKEN]);
    assert_eq!(state.revoked, state.minted);
    drop(state);
    let records = s.records();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0]["prev"], GENESIS_TOKEN);
    assert_eq!(records[0]["decision"], "deny", "{}", records[0]);
    assert!(records[0].get("grant").is_none_or(Value::is_null));
}

#[test]
fn a_token_that_spans_fields_of_the_records_line_is_refused() {
    // No string or key holds it, but the line written does, across two fields.
    let s = setup("punctuation-token");
    let w = s.warden();
    s.github.set(Mode::PunctuationToken);
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.credentials.is_none());
    assert_eq!(
        reply.reasons,
        ["GitHub's token is text the record holds, so it was refused"]
    );
    let state = s.github.state();
    assert_eq!(state.minted, [PUNCTUATION_TOKEN]);
    assert_eq!(state.revoked, state.minted);
    drop(state);
    let last = s.records().pop().unwrap();
    assert_eq!(last["decision"], "deny", "{last}");
}

#[test]
fn the_apps_jwt_in_a_refusal_is_not_sent_back_to_be_revoked() {
    let s = setup("refuse-jwt");
    let w = s.warden();
    s.github.set(Mode::RefuseEchoingJwt);
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.reasons[0].contains("HTTP 401"), "{:?}", reply.reasons);
    let state = s.github.state();
    assert!(state.revoked.is_empty());
    assert!(state.seen.iter().all(|seen| seen.method == "POST"));
}

#[test]
fn a_token_in_a_refusal_is_revoked() {
    let s = setup("stray");
    let w = s.warden();
    s.github.set(Mode::RefuseWithToken);
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.credentials.is_none());
    assert!(reply.reasons[0].contains("HTTP 403"), "{:?}", reply.reasons);
    assert!(reply.reasons[0].contains("revoked"), "{:?}", reply.reasons);
    // Its message quoted the token, so it isn't quoted on.
    assert!(reply.reasons[0].contains("withheld"), "{:?}", reply.reasons);
    let state = s.github.state();
    assert_eq!(state.minted.len(), 1);
    assert_eq!(state.revoked, state.minted);
    let audit = s.audit();
    // The fake's token is `ghs_stray` and digits, so its prefix marks any part of it.
    for text in [reply.reasons[0].as_str(), audit.as_str()] {
        assert!(!text.contains("ghs_stray"), "{text}");
    }
}

#[test]
fn an_error_that_echoes_the_jwt_is_not_quoted() {
    let s = setup("echo");
    let w = s.warden();
    s.github.set(Mode::Echo);
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.reasons[0].contains("HTTP 401"), "{:?}", reply.reasons);
    assert!(reply.reasons[0].contains("withheld"), "{:?}", reply.reasons);
    let jwt = s.github.state().jwts[0].clone();
    let audit = s.audit();
    // Not the JWT, nor any 16 characters of it.
    for part in jwt.as_bytes().windows(16) {
        let part = std::str::from_utf8(part).unwrap();
        assert!(!audit.contains(part), "the audit log quotes the JWT");
        assert!(
            !reply.reasons.iter().any(|r| r.contains(part)),
            "a reason quotes the JWT"
        );
    }
}

#[test]
fn logs_and_audit_never_hold_the_token_ticket_or_key() {
    let s = setup("grep");
    let w = s.warden();
    let mut replies = Vec::new();
    replies.push(ask(
        &w,
        credentials("run-1", "build", "o/r"),
        Some(LAUNCHER),
    ));
    replies.push(ask(
        &w,
        credentials("run-1", "build", "o/r"),
        Some(LAUNCHER),
    ));
    s.github.set(Mode::TwoRepos);
    replies.push(ask(
        &w,
        credentials("run-1", "build", "o/r"),
        Some(LAUNCHER),
    ));
    s.github.set(Mode::Refuse);
    replies.push(ask(
        &w,
        credentials("run-1", "build", "o/r"),
        Some(LAUNCHER),
    ));
    s.github.set(Mode::Good);
    replies.push(ask(&w, credentials("run-x", "gone", "o/r"), Some(LAUNCHER)));
    let explained = ask(&w, json!({"op":"explain","run":"run-1"}), None);
    let explained = serde_json::to_string(&explained).unwrap();

    let state = s.github.state();
    assert_eq!(state.minted.len(), 3);
    let mut secrets: Vec<String> = state.minted.clone();
    secrets.extend(state.jwts.iter().cloned());
    for reply in &replies {
        if let Some(granted) = &reply.credentials {
            secrets.push(granted.proxy_ticket.expose_str().unwrap().to_owned());
        }
    }
    // Three tokens minted, four JWTs (the refused request had one too), two tickets.
    assert_eq!(secrets.len(), 3 + 4 + 2);
    // Every line of the key's body.
    let pem = String::from_utf8(read_private(&s.key.pem).unwrap().expose().to_vec()).unwrap();
    secrets.extend(
        pem.lines()
            .filter(|l| !l.starts_with("-----") && l.len() > 16)
            .map(str::to_owned),
    );
    let audit = s.audit();
    for secret in &secrets {
        assert!(
            !audit.contains(secret.as_str()),
            "the audit log holds a secret"
        );
        assert!(
            !explained.contains(secret.as_str()),
            "explain holds a secret"
        );
        for reply in &replies {
            assert!(
                !reply.reasons.iter().any(|r| r.contains(secret.as_str())),
                "a reason holds a secret"
            );
            // Nothing but the credentials field may carry one, and only the caller's own.
            let mut bare = reply.clone();
            bare.credentials = None;
            assert!(
                !serde_json::to_string(&bare)
                    .unwrap()
                    .contains(secret.as_str()),
                "a reply holds a secret outside its credentials"
            );
        }
    }
    // A reply's Debug, which a failed assertion prints, shows no token either.
    let debug = format!("{replies:?}");
    for secret in &secrets {
        assert!(!debug.contains(secret.as_str()), "Debug shows a secret");
    }
}

#[test]
fn spending_stops_at_the_projects_daily_floor_and_survives_a_restart() {
    let s = setup("spend");
    let spend = |usd_micros: u64| json!({"op":"spend","run":"run-1","step":"build","usd_micros":usd_micros});
    let w = s.warden();
    let first = ask(&w, spend(600), Some(LAUNCHER));
    assert_eq!(first.decision, Verdict::Allow, "{:?}", first.reasons);
    assert_eq!(first.spend.as_ref().unwrap().spent_today, 600);
    let over = ask(&w, spend(401), Some(LAUNCHER));
    assert_eq!(over.decision, Verdict::Deny);
    assert_eq!(over.spend.as_ref().unwrap().spent_today, 600);
    drop(w);

    // The log is the ledger: a restart remembers what was spent today.
    let w = s.warden();
    assert_eq!(ask(&w, spend(401), Some(LAUNCHER)).decision, Verdict::Deny);
    let last = ask(&w, spend(400), Some(LAUNCHER));
    assert_eq!(last.decision, Verdict::Allow);
    assert_eq!(last.spend.as_ref().unwrap().spent_today, 1_000);
    assert_eq!(ask(&w, spend(1), Some(LAUNCHER)).decision, Verdict::Deny);

    // A project with no floor spends nothing, and a dead step spends nothing.
    s.studio.set(
        "run-2",
        "build",
        Ok(StepView {
            project: Some("q".into()),
            ..live(Some("o/r"))
        }),
    );
    let reply = ask(
        &w,
        json!({"op":"spend","run":"run-2","step":"build","usd_micros":1}),
        Some(LAUNCHER),
    );
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("no daily floor"),
        "{:?}",
        reply.reasons
    );
    s.studio.set(
        "run-3",
        "build",
        Ok(StepView {
            run_status: "completed".into(),
            ..live(Some("o/r"))
        }),
    );
    let reply = ask(
        &w,
        json!({"op":"spend","run":"run-3","step":"build","usd_micros":1}),
        Some(LAUNCHER),
    );
    assert_eq!(reply.decision, Verdict::Deny);

    let allowed: u64 = s
        .records()
        .iter()
        .filter(|r| r["op"] == "spend" && r["decision"] == "allow")
        .map(|r| r["spend"]["usd_micros"].as_u64().unwrap())
        .sum();
    assert_eq!(allowed, 1_000);
}

#[test]
fn the_proxy_reserves_before_a_model_request_and_settles_once_with_its_cost() {
    let s = setup("reserve");
    s.studio.set("run-1", "review", Ok(live(Some("o/r"))));
    let reserve = |step: &str, usd_micros: u64| json!({"op":"spend","run":"run-1","step":step,"usd_micros":usd_micros,"reserve":true});
    let usage = |step: &str, reservation: u64, usd_micros: u64| json!({"op":"usage","run":"run-1","step":step,"reservation":reservation,"usd_micros":usd_micros,"basis":"usage","model":"example-model"});
    let w = s.warden();
    // Only the proxy reserves and reports; only the launcher spends outright.
    assert_eq!(
        ask(&w, reserve("build", 1), Some(LAUNCHER)).decision,
        Verdict::Deny
    );
    let plain = json!({"op":"spend","run":"run-1","step":"build","usd_micros":1});
    assert_eq!(ask(&w, plain, Some(PROXY)).decision, Verdict::Deny);

    // Two requests at once each reserve their most: the third doesn't fit the floor.
    let first = ask(&w, reserve("build", 400), Some(PROXY));
    assert_eq!(first.decision, Verdict::Allow, "{:?}", first.reasons);
    let second = ask(&w, reserve("review", 400), Some(PROXY));
    assert_eq!(second.decision, Verdict::Allow);
    let third = ask(&w, reserve("build", 400), Some(PROXY));
    assert_eq!(third.decision, Verdict::Deny);
    assert_eq!(third.spend.as_ref().unwrap().spent_today, 800);
    let (first, second) = (first.seq.unwrap(), second.seq.unwrap());

    // A report settles its own step's reservation once, and no one else may report.
    assert_eq!(
        ask(&w, usage("build", first, 30), Some(LAUNCHER)).decision,
        Verdict::Deny
    );
    assert_eq!(
        ask(&w, usage("review", first, 30), Some(PROXY)).decision,
        Verdict::Deny
    );
    let settled = ask(&w, usage("build", first, 30), Some(PROXY));
    assert_eq!(settled.decision, Verdict::Allow, "{:?}", settled.reasons);
    assert_eq!(settled.spend.as_ref().unwrap().spent_today, 430);
    assert_eq!(
        ask(&w, usage("build", first, 0), Some(PROXY)).decision,
        Verdict::Deny
    );
    drop(w);

    // After a restart the open reservation still counts, and still settles, past the floor
    // when the request cost more than it reserved: the cost has happened.
    let w = s.warden();
    assert_eq!(
        ask(&w, reserve("build", 571), Some(PROXY)).decision,
        Verdict::Deny
    );
    let over = ask(&w, usage("review", second, 900), Some(PROXY));
    assert_eq!(over.decision, Verdict::Allow, "{:?}", over.reasons);
    assert_eq!(over.spend.as_ref().unwrap().spent_today, 930);
    assert_eq!(
        ask(&w, reserve("build", 71), Some(PROXY)).decision,
        Verdict::Deny
    );
    drop(w);
    let w = s.warden();
    let state = ask(&w, reserve("build", 70), Some(PROXY));
    assert_eq!(state.decision, Verdict::Allow);
    assert_eq!(state.spend.as_ref().unwrap().spent_today, 1_000);

    // The log names the project, the amounts and the model's name, nothing of a request.
    let records = s.records();
    let usages: Vec<&Value> = records.iter().filter(|r| r["op"] == "usage").collect();
    assert_eq!(usages.len(), 5);
    let allowed: Vec<&&Value> = usages.iter().filter(|r| r["decision"] == "allow").collect();
    assert_eq!(allowed.len(), 2);
    assert_eq!(allowed[0]["spend"]["settles"], first);
    assert_eq!(allowed[0]["spend"]["project"], "p");
    assert!(
        allowed[0]["reasons"][0]
            .as_str()
            .unwrap()
            .contains("model example-model")
    );
    assert!(
        records
            .iter()
            .filter(|r| r["op"] == "spend" && r["decision"] == "allow")
            .all(|r| r["spend"]["reserve"] == true)
    );
}

#[test]
fn an_unconfigured_warden_refuses_credentials_and_spending() {
    let s = setup("unconfigured");
    let w = Warden::new(
        Policies::load(&s.dir.join("policies")).unwrap(),
        AuditLog::open(&s.dir.join("audit.log")).unwrap(),
    );
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.reasons[0].contains("aren't configured"));
    assert!(s.github.state().seen.is_empty());
}

#[test]
fn the_studio_client_reads_the_step_route_with_its_token() {
    let mut answer = studio_answer();
    answer["step"]["name"] = json!("build stage/1");
    let fake = FakeStudioHttp::start("studio-token-0123456789", answer);
    let client = |token: &str| {
        HttpStudio::new(
            Base::parse(&fake.url).unwrap(),
            Secret::from_string(token.into()),
        )
    };
    let studio = client("studio-token-0123456789");
    let view = studio.step("run-1", "build stage/1").unwrap();
    assert_eq!(view, live(Some("o/r")));
    assert_eq!(
        fake.asked.lock().unwrap()[0],
        (
            "/api/workflows/runs/run-1/steps/build%20stage%2F1".to_owned(),
            "Bearer studio-token-0123456789".to_owned()
        )
    );
    assert_eq!(studio.step("run-2", "build"), Err(LookupError::NotFound));
    assert_eq!(studio.step("run-1", "other"), Err(LookupError::NotFound));
    match client("wrong-token-0123456789").step("run-1", "build stage/1") {
        Err(LookupError::Failed(why)) => {
            assert!(why.contains("refused the warden's token"), "{why}");
            assert!(!why.contains("wrong-token"), "{why}");
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn the_studio_client_takes_an_answer_only_for_what_it_asked() {
    let token = "studio-token-0123456789";
    let studio = |answer: Value| {
        let fake = FakeStudioHttp::start_for_any_step(token, answer);
        let client = HttpStudio::new(
            Base::parse(&fake.url).unwrap(),
            Secret::from_string(token.into()),
        );
        (fake, client)
    };
    let failed = |result: Result<_, LookupError>| match result {
        Err(LookupError::Failed(why)) => why,
        other => panic!("{other:?}"),
    };

    // An answer for another step, or another run, is no answer.
    let (_fake, client) = studio(studio_answer());
    assert!(failed(client.step("run-1", "deploy")).contains("another run or step"));
    let mut other_run = studio_answer();
    other_run["run"]["runId"] = json!("run-9");
    let (_fake, client) = studio(other_run);
    assert!(failed(client.step("run-1", "build")).contains("another run or step"));

    // An answer that echoes the token it was sent is refused without quoting it.
    let mut echo = studio_answer();
    echo["run"]["status"] = json!(token);
    let (_fake, client) = studio(echo);
    let why = failed(client.step("run-1", "build"));
    assert!(why.contains("quoted the warden's token"), "{why}");
    assert!(!why.contains("0123456789"), "{why}");

    // A project counts only for a step whose thread is on that server.
    let mut elsewhere = studio_answer();
    elsewhere["step"]["environmentId"] = json!("env-2");
    let (_fake, client) = studio(elsewhere);
    let view = client.step("run-1", "build").unwrap();
    assert_eq!((view.project, view.repo, view.role), (None, None, None));
    let mut threadless = studio_answer();
    threadless["step"]["threadId"] = Value::Null;
    let (_fake, client) = studio(threadless);
    assert_eq!(client.step("run-1", "build").unwrap().repo, None);
}

#[test]
fn grants_through_both_http_clients() {
    let s = setup("http-studio");
    let fake = FakeStudioHttp::start("studio-token-0123456789", studio_answer());
    let github = HttpGitHub::new(
        Base::parse(&s.github.url).unwrap(),
        CLIENT_ID.into(),
        BTreeMap::from([("o".to_owned(), 7)]),
        &read_private(&s.key.pem).unwrap(),
    )
    .unwrap();
    let studio = HttpStudio::new(
        Base::parse(&fake.url).unwrap(),
        Secret::from_string("studio-token-0123456789".into()),
    );
    let w = Warden::new(
        Policies::load(&s.dir.join("policies")).unwrap(),
        AuditLog::open(&s.dir.join("audit.log")).unwrap(),
    )
    .with_credentials(
        Credentials::new(
            Box::new(github),
            Box::new(studio),
            BTreeSet::from([LAUNCHER.uid]),
            floors(),
        ),
        unix_now(),
    )
    .unwrap();
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let reply = ask(&w, credentials("run-2", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("has no step"),
        "{:?}",
        reply.reasons
    );
}
