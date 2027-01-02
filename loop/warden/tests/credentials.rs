//! Credentials and spending end to end, against a fake GitHub over HTTP and a fake V3 Studio.

mod fakes;

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

use fakes::{
    FakeGitHub, FakeStudio, FakeStudioHttp, Mode, PUNCTUATION_TOKEN, RUN_AS_TOKEN, TestKey, live,
    make_key, studio_answer,
};
use loop_warden::audit::{AuditLog, Peer, Verdict};
use loop_warden::config::read_private;
use loop_warden::credentials::Credentials;
use loop_warden::github::{BUILDER, BUILDER_CHANGING_CI, HttpGitHub, Permissions, REVIEWER};
use loop_warden::http::Base;
use loop_warden::policy::Policies;
use loop_warden::secret::Secret;
use loop_warden::server::unix_now;
use loop_warden::studio::{HttpStudio, LookupError, Sites, StepView, Studio};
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
        self.warden_proxied_by(studio, PROXY.uid)
    }

    /// A warden whose egress proxy is the uid `proxy`.
    fn warden_proxied_by(&self, studio: Box<dyn Studio>, proxy: u32) -> Warden {
        self.warden_choosing(studio, proxy, BTreeSet::new())
    }

    /// A warden whose builders in the projects `changing_ci` may change CI files.
    fn warden_choosing(
        &self,
        studio: Box<dyn Studio>,
        proxy: u32,
        changing_ci: BTreeSet<String>,
    ) -> Warden {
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
        .with_proxies(BTreeSet::from([proxy]))
        .with_builders_changing_ci(changing_ci);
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
    json!({"op": "credentials", "run": run, "step": step, "repo": repo, "role": role,
        "time_limit_secs": 4 * 3600})
}

fn ticket(ticket: &str) -> Value {
    json!({"op": "ticket", "ticket": ticket})
}

/// The launcher's proxy ticket for `request`'s step.
fn ticket_of(w: &Warden, request: Value) -> String {
    let reply = ask(w, request, Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    reply
        .credentials
        .unwrap()
        .proxy_ticket
        .expose_str()
        .unwrap()
        .to_owned()
}

/// The launcher's ticket for `request`'s step, then the proxy's claim of it: the claim's reply,
/// which carries the session and its first token. A ticket refused is the launcher's reply.
fn claimed(w: &Warden, request: Value) -> Reply {
    let reply = ask(w, request, Some(LAUNCHER));
    let Some(granted) = &reply.credentials else {
        return reply;
    };
    ask(
        w,
        ticket(granted.proxy_ticket.expose_str().unwrap()),
        Some(PROXY),
    )
}

/// The session's token, from a claim's or renewal's reply.
fn token_of(reply: &Reply) -> String {
    reply
        .session
        .as_ref()
        .unwrap()
        .token
        .expose_str()
        .unwrap()
        .to_owned()
}

/// The session's key, from a claim's reply.
fn key_of(reply: &Reply) -> String {
    reply
        .session
        .as_ref()
        .unwrap()
        .key
        .as_ref()
        .unwrap()
        .expose_str()
        .unwrap()
        .to_owned()
}

fn renew(key: &str) -> Value {
    json!({"op": "renew", "session": key})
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
fn the_launcher_gets_a_ticket_and_no_token() {
    let s = setup("ticket-alone");
    let w = s.warden();
    let reply = ask(&w, credentials("run-1", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let granted = reply.credentials.as_ref().unwrap();
    assert_eq!(granted.repo, "o/r");
    let wpt = granted.proxy_ticket.expose_str().unwrap();
    assert!(wpt.starts_with("wpt_"));
    // GitHub isn't asked: the launcher's reply holds no token, and nothing names one.
    assert!(s.github.state().seen.is_empty());
    let text = serde_json::to_value(&reply).unwrap();
    assert!(text["credentials"].get("token").is_none(), "{text}");

    // The proxy will find the step by its ticket.
    let of = w.ticket_for(wpt, unix_now()).unwrap();
    assert_eq!(
        (
            of.run.as_str(),
            of.step.as_str(),
            of.repo.as_str(),
            of.role.as_str()
        ),
        ("run-1", "build", "o/r", "builder")
    );
    assert!(w.ticket_for("wpt_unknown", unix_now()).is_none());
    let records = s.records();
    let record = records.last().unwrap();
    assert_eq!(record["op"], "credentials");
    assert_eq!(record["decision"], "allow");
    assert!(record.get("grant").is_none_or(Value::is_null), "{record}");
}

#[test]
fn a_session_lasts_the_box_s_time_limit_and_never_past_four_hours() {
    let s = setup("deadline");
    let w = s.warden();
    for (limit, lasts) in [(600, 600), (4 * 3600, 4 * 3600), (7 * 24 * 3600, 4 * 3600)] {
        let mut request = credentials("run-1", "build", "o/r");
        request["time_limit_secs"] = json!(limit);
        let before = unix_now();
        let reply = claimed(&w, request);
        assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
        let session = reply.session.as_ref().unwrap();
        assert!(
            (before + lasts..=unix_now() + lasts).contains(&session.deadline),
            "{limit}: {}",
            session.deadline
        );
        assert!(session.expires_at <= session.deadline);
    }
}

#[test]
fn grants_a_token_for_the_runs_repo_alone() {
    let s = setup("grant");
    let w = s.warden();
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let session = reply.session.as_ref().unwrap();
    assert_eq!(
        (
            session.run.as_str(),
            session.step.as_str(),
            session.repo.as_str()
        ),
        ("run-1", "build", "o/r")
    );
    assert!(token_of(&reply).starts_with("ghs_fake"));
    assert!(key_of(&reply).starts_with("wps_"));
    assert!(session.expires_at > unix_now());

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

    // The record keeps the repo, the role and the expiry, and nothing of the token.
    let records = s.records();
    let record = records.last().unwrap();
    assert_eq!(record["op"], "ticket");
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
    let reply = claimed(
        &w,
        credentials_as("run-1", "review/1/glm", "o/r", "reviewer"),
    );
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    // GitHub was asked for read alone, and granted it: no contents or pull_requests write.
    let asked = asked_permissions(&s.github, 0);
    assert_eq!(asked, as_map(REVIEWER));
    assert!(asked.values().all(|level| level == "read"), "{asked:?}");
    assert!(
        reply
            .reasons
            .iter()
            .any(|r| r.starts_with("proxy ticket for o/r claimed: a reviewer token until")),
        "{:?}",
        reply.reasons
    );
    let records = s.records();
    let record = records.last().unwrap();
    assert_eq!(record["grant"]["role"], "reviewer");
    assert!(!s.audit().contains(&token_of(&reply)));
}

#[test]
fn only_a_chosen_projects_builder_may_change_ci() {
    let s = setup("changing-ci");
    let chosen = BTreeSet::from(["p".to_owned()]);
    let w = s.warden_choosing(Box::new(s.studio.clone()), PROXY.uid, chosen.clone());
    // In project `p`, chosen: the builder's token may change CI files, the reviewer's and the
    // dispatcher's are as ever.
    for (n, (step, role)) in [
        ("build", "builder"),
        ("review/1/glm", "reviewer"),
        ("triage", "dispatch"),
    ]
    .into_iter()
    .enumerate()
    {
        s.studio.set(
            "run-1",
            step,
            Ok(StepView {
                role: Some(role.into()),
                ..live(Some("o/r"))
            }),
        );
        let reply = claimed(&w, credentials_as("run-1", step, "o/r", role));
        assert_eq!(
            reply.decision,
            Verdict::Allow,
            "{role}: {:?}",
            reply.reasons
        );
        let asked = asked_permissions(&s.github, n);
        assert_eq!(asked.contains_key("workflows"), role == "builder", "{role}");
    }
    assert_eq!(asked_permissions(&s.github, 0), as_map(BUILDER_CHANGING_CI));
    assert_eq!(asked_permissions(&s.github, 1), as_map(REVIEWER));
    // A builder in project `q`, not chosen, gets the builder's token as ever.
    s.studio.set(
        "run-1",
        "build",
        Ok(StepView {
            project: Some("q".into()),
            ..live(Some("o/r"))
        }),
    );
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert_eq!(asked_permissions(&s.github, 3), as_map(BUILDER));
    // A step moved out of the chosen project while GitHub answers gets nothing.
    s.studio.set("run-1", "build", Ok(live(Some("o/r"))));
    let wpt = ticket_of(&w, credentials("run-1", "build", "o/r"));
    s.studio.then(
        "run-1",
        "build",
        Ok(StepView {
            project: Some("q".into()),
            ..live(Some("o/r"))
        }),
    );
    let reply = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny, "{:?}", reply.reasons);
    assert_eq!(asked_permissions(&s.github, 4), as_map(BUILDER_CHANGING_CI));
    let state = s.github.state();
    assert_eq!(state.revoked.last(), state.minted.last());
    drop(state);
    // An App without GitHub's Workflows permission is refused, and the reason says so.
    s.studio.set("run-1", "build", Ok(live(Some("o/r"))));
    s.github.set(Mode::Refuse);
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply
            .reasons
            .iter()
            .any(|r| r.contains("Workflows permission")),
        "{:?}",
        reply.reasons
    );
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
        json!({"op": "credentials", "run": "run-1", "step": "build", "repo": "o/r",
            "time_limit_secs": 60}),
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
    let reply = claimed(
        &w,
        credentials_as("run-1", "review/1/glm", "o/r", "reviewer"),
    );
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert_eq!(asked_permissions(&s.github, 0), as_map(REVIEWER));
}

#[test]
fn a_role_changed_while_github_answers_gets_nothing() {
    let s = setup("role-changed");
    let w = s.warden();
    // Read once as the builder's at the claim, then V3 Studio names the step a reviewer's.
    let wpt = ticket_of(&w, credentials("run-1", "build", "o/r"));
    s.studio.then(
        "run-1",
        "build",
        Ok(StepView {
            role: Some("reviewer".into()),
            ..live(Some("o/r"))
        }),
    );
    let reply = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny, "{:?}", reply.reasons);
    assert!(reply.session.is_none());
    let state = s.github.state();
    assert_eq!(state.minted.len(), 1);
    assert_eq!(state.revoked, state.minted);
    drop(state);
    // And then the step gets no role at all.
    s.studio.set("run-1", "build", Ok(live(Some("o/r"))));
    let wpt = ticket_of(&w, credentials("run-1", "build", "o/r"));
    s.studio.then(
        "run-1",
        "build",
        Ok(StepView {
            role: None,
            ..live(Some("o/r"))
        }),
    );
    let reply = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny, "{:?}", reply.reasons);
    let state = s.github.state();
    assert_eq!(state.minted.len(), 2);
    assert_eq!(state.revoked, state.minted);
}

#[test]
fn the_proxy_claims_a_ticket_once_and_no_one_else_can() {
    let s = setup("ticket");
    let w = s.warden();
    let wpt = ticket_of(&w, credentials("run-1", "build", "o/r"));

    // Neither the launcher, nor a caller the socket can't name, may claim it, and trying
    // doesn't use it up.
    for peer in [Some(LAUNCHER), None] {
        let reply = ask(&w, ticket(&wpt), peer);
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(reply.session.is_none());
    }
    assert!(s.github.state().seen.is_empty());
    let reply = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let session = reply.session.as_ref().unwrap();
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
    assert_eq!(s.github.state().minted.len(), 1);

    // The records name the session, never the ticket, the key or the token.
    let records = s.records();
    let claim = records
        .iter()
        .find(|r| r["op"] == "ticket" && r["decision"] == "allow")
        .unwrap();
    assert_eq!(claim["run"], "run-1");
    assert_eq!(claim["step"], "build");
    let audit = s.audit();
    assert!(!audit.contains(&wpt[4..]));
    assert!(!audit.contains(&key_of(&reply)[4..]));
    assert!(!audit.contains(&token_of(&reply)[4..]));
    let reply_text = serde_json::to_string(&again).unwrap();
    assert!(!reply_text.contains(&wpt[4..]));
}

#[test]
fn a_forbid_for_the_run_stops_its_ticket_too() {
    let s = setup("ticket-forbid");
    let w = s.warden();
    let wpt = ticket_of(&w, credentials("run-1", "build", "o/r"));
    let forbid = json!({
        "op": "forbid",
        "policy": "forbid (principal, action, resource) when { context.run_id == \"run-1\" };",
        "reason": "stop run-1",
    });
    assert_eq!(ask(&w, forbid, None).decision, Verdict::Allow);
    let reply = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
    // Refused before GitHub is asked.
    assert!(s.github.state().seen.is_empty());
}

#[test]
fn a_step_that_ended_before_the_claim_gets_no_token() {
    let s = setup("ticket-ended");
    let w = s.warden();
    let wpt = ticket_of(&w, credentials("run-1", "build", "o/r"));
    s.studio.set(
        "run-1",
        "build",
        Ok(StepView {
            step_status: "completed".into(),
            ..live(Some("o/r"))
        }),
    );
    let reply = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("the step is completed"),
        "{:?}",
        reply.reasons
    );
    assert!(s.github.state().seen.is_empty());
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

/// The fake V3 Studio, which runs `hook` as it's read the `at`th time (from 0): after the mint,
/// when the warden asks again whether the run is live.
struct AfterMint {
    studio: FakeStudio,
    reads: AtomicUsize,
    at: usize,
    hook: Arc<OnceLock<Box<dyn Fn() + Send + Sync>>>,
}

impl Studio for AfterMint {
    fn step(&self, run: &str, step: &str) -> Result<StepView, LookupError> {
        if self.reads.fetch_add(1, Ordering::SeqCst) == self.at
            && let Some(hook) = self.hook.get()
        {
            hook();
        }
        self.studio.step(run, step)
    }
}

/// A warden whose V3 Studio forbids run-1 as it's read the `at`th time.
fn forbidding_at(s: &Setup, at: usize) -> Arc<Warden> {
    let hook = Arc::new(OnceLock::new());
    let w = Arc::new(s.warden_with(Box::new(AfterMint {
        studio: s.studio.clone(),
        reads: AtomicUsize::new(0),
        at,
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
    w
}

#[test]
fn a_forbid_recorded_while_github_answers_wins() {
    let s = setup("forbid-late");
    // Read once for the ticket, once before the mint, then after it.
    let w = forbidding_at(&s, 2);
    // V3 Studio still says the run is live: only the policies, decided again, stop it.
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Deny, "{:?}", reply.reasons);
    assert!(reply.session.is_none());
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
    assert_eq!(last["op"], "ticket", "{last}");
    assert_eq!(last["decision"], "deny", "{last}");
    assert!(last.get("grant").is_none_or(Value::is_null), "{last}");
}

#[test]
fn a_token_wider_than_asked_is_revoked_not_handed_out() {
    let s = setup("wide");
    let w = s.warden();
    s.github.set(Mode::TwoRepos);
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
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
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.reasons[0].contains("HTTP 422"), "{:?}", reply.reasons);
}

#[test]
fn a_run_cancelled_while_github_answers_gets_nothing() {
    let s = setup("cancelled");
    let w = s.warden();
    let wpt = ticket_of(&w, credentials("run-1", "build", "o/r"));
    s.studio.then(
        "run-1",
        "build",
        Ok(StepView {
            run_status: "cancelled".into(),
            ..live(Some("o/r"))
        }),
    );
    let reply = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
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
    let wpt = ticket_of(&w, credentials("run-1", "build", "o/r"));
    // The fake's first token, which V3 Studio's second answer at the claim names as the project.
    let token = format!("ghs_fake{:032}", 1);
    s.studio.then(
        "run-1",
        "build",
        Ok(StepView {
            project: Some(token.clone()),
            ..live(Some("o/other"))
        }),
    );
    let reply = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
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
        let wpt = ticket_of(&w, credentials("run-1", "build", "o/r"));
        s.studio.then("run-1", "build", Ok(late));
        let reply = ask(&w, ticket(&wpt), Some(PROXY));
        assert_eq!(reply.decision, Verdict::Deny);
        assert!(reply.session.is_none());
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
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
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
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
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
        let reply = claimed(&w, credentials("run-1", "build", "o/r"));
        assert_eq!(reply.decision, Verdict::Deny, "{mode:?}");
        assert!(reply.session.is_none());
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
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert_eq!(token_of(&reply).len(), 40);

    // And since: `ghs_<app>_<JWT>`, a JWT of GitHub's whose header is the App's JWT's.
    s.github.set(Mode::Stateless);
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let token = token_of(&reply);
    let state = s.github.state();
    assert_eq!(state.minted.last(), Some(&token));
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
    let reply = claimed(&w, credentials(RUN_AS_TOKEN, "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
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
    // Each record carries the digest of the line before it as its `prev`: a token of just that
    // would be written there.
    let s = setup("chain-token");
    let w = s.warden();
    let wpt = ticket_of(&w, credentials("run-1", "build", "o/r"));
    let records = s.records();
    assert_eq!(records.len(), 1);
    let audit = s.audit();
    let line = audit.lines().last().unwrap();
    s.github.state().chain = loop_warden::digest::sha256_hex(line.as_bytes());
    s.github.set(Mode::Chain);
    let reply = ask(&w, ticket(&wpt), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
    assert_eq!(
        reply.reasons,
        ["GitHub's token is text the record holds, so it was refused"]
    );
    let state = s.github.state();
    assert_eq!(state.minted, std::slice::from_ref(&state.chain));
    assert_eq!(state.revoked, state.minted);
    let records = s.records();
    assert_eq!(records.len(), 2);
    assert_eq!(records[1]["prev"], state.chain, "{}", records[1]);
    assert_eq!(records[1]["decision"], "deny", "{}", records[1]);
    assert!(records[1].get("grant").is_none_or(Value::is_null));
}

#[test]
fn a_token_that_spans_fields_of_the_records_line_is_refused() {
    // No string or key holds it, but the line written does, across two fields.
    let s = setup("punctuation-token");
    let w = s.warden();
    s.github.set(Mode::PunctuationToken);
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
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
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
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
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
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
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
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
    let mut tickets = Vec::new();
    let mut ask_twice = |request: Value, replies: &mut Vec<Reply>| {
        let reply = ask(&w, request, Some(LAUNCHER));
        if let Some(granted) = &reply.credentials {
            let wpt = granted.proxy_ticket.expose_str().unwrap().to_owned();
            replies.push(ask(&w, ticket(&wpt), Some(PROXY)));
            tickets.push(wpt);
        }
        replies.push(reply);
    };
    ask_twice(credentials("run-1", "build", "o/r"), &mut replies);
    ask_twice(credentials("run-1", "build", "o/r"), &mut replies);
    s.github.set(Mode::TwoRepos);
    ask_twice(credentials("run-1", "build", "o/r"), &mut replies);
    s.github.set(Mode::Refuse);
    ask_twice(credentials("run-1", "build", "o/r"), &mut replies);
    s.github.set(Mode::Good);
    ask_twice(credentials("run-x", "gone", "o/r"), &mut replies);
    // A renewal, a revoke and an end of the first session.
    let key = key_of(&replies[0]);
    let first = token_of(&replies[0]);
    let renewed = ask(&w, renew(&key), Some(PROXY));
    let revoke = json!({"op": "revoke", "session": key, "token": first});
    let revoked = ask(&w, revoke, Some(PROXY));
    let end = json!({"op": "end", "session": key, "token": token_of(&renewed)});
    let ended = ask(&w, end, Some(PROXY));
    assert_eq!(revoked.decision, Verdict::Allow, "{:?}", revoked.reasons);
    assert_eq!(ended.decision, Verdict::Allow, "{:?}", ended.reasons);
    let mut keys = vec![key];
    keys.push(key_of(&replies[2]));
    replies.extend([renewed, revoked, ended]);
    let explained = ask(&w, json!({"op":"explain","run":"run-1"}), None);
    let explained = serde_json::to_string(&explained).unwrap();

    let state = s.github.state();
    assert_eq!(state.minted.len(), 4);
    let mut secrets: Vec<String> = state.minted.clone();
    secrets.extend(state.jwts.iter().cloned());
    secrets.extend(tickets);
    secrets.extend(keys);
    // Four tokens minted, five JWTs (the refused request had one too), four tickets, two keys.
    assert_eq!(secrets.len(), 4 + 5 + 4 + 2);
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
            // Nothing but the credentials or session field may carry one, and only the caller's
            // own.
            let mut bare = reply.clone();
            bare.credentials = None;
            bare.session = None;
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
fn a_renewal_mints_the_same_role_s_token_for_the_same_repo() {
    let s = setup("renew");
    s.studio.set(
        "run-1",
        "review/1/glm",
        Ok(StepView {
            role: Some("reviewer".into()),
            ..live(Some("o/r"))
        }),
    );
    let w = s.warden();
    let claim = claimed(
        &w,
        credentials_as("run-1", "review/1/glm", "o/r", "reviewer"),
    );
    assert_eq!(claim.decision, Verdict::Allow, "{:?}", claim.reasons);
    let first = claim.session.as_ref().unwrap();
    let reply = ask(&w, renew(&key_of(&claim)), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let renewed = reply.session.as_ref().unwrap();
    assert_eq!(
        (
            renewed.run.as_str(),
            renewed.step.as_str(),
            renewed.repo.as_str()
        ),
        ("run-1", "review/1/glm", "o/r")
    );
    // A new token, the same deadline, and no new key: the session is the same.
    assert_ne!(token_of(&reply), token_of(&claim));
    assert_eq!(renewed.deadline, first.deadline);
    assert!(renewed.key.is_none());
    // The same one repo and the same role's permissions, never more.
    let state = s.github.state();
    assert_eq!(state.seen.len(), 2);
    assert_eq!(state.seen[1].body, state.seen[0].body);
    drop(state);
    assert_eq!(asked_permissions(&s.github, 1), as_map(REVIEWER));
    let last = s.records().pop().unwrap();
    assert_eq!(last["op"], "renew");
    assert_eq!(last["decision"], "allow");
    assert_eq!(last["run"], "run-1");
    assert_eq!(last["step"], "review/1/glm");
    assert_eq!(last["grant"]["role"], "reviewer");
    assert_eq!(last["grant"]["repo"], "o/r");
    assert!(!s.audit().contains(&token_of(&reply)[4..]));
}

#[test]
fn a_renewal_is_refused_once_the_step_ends_or_its_run_is_forbidden() {
    let s = setup("renew-refused");
    let w = s.warden();
    // The step finished, the run was cancelled or paused, or the step's role or repo changed.
    let ended: Vec<(StepView, &str)> = vec![
        (
            StepView {
                step_status: "completed".into(),
                ..live(Some("o/r"))
            },
            "the step is completed",
        ),
        (
            StepView {
                run_status: "cancelled".into(),
                ..live(Some("o/r"))
            },
            "the run is cancelled",
        ),
        (
            StepView {
                role: Some("reviewer".into()),
                ..live(Some("o/r"))
            },
            "not the builder asked for",
        ),
        (live(Some("o/other")), "isn't the repo of the run's project"),
    ];
    for (view, why) in ended {
        s.studio.set("run-1", "build", Ok(live(Some("o/r"))));
        let claim = claimed(&w, credentials("run-1", "build", "o/r"));
        assert_eq!(claim.decision, Verdict::Allow, "{:?}", claim.reasons);
        let minted = s.github.state().minted.len();
        s.studio.set("run-1", "build", Ok(view));
        let reply = ask(&w, renew(&key_of(&claim)), Some(PROXY));
        assert_eq!(reply.decision, Verdict::Deny, "{why}");
        assert!(reply.session.is_none());
        assert!(
            reply.reasons.iter().any(|r| r.contains(why)),
            "{why}: {:?}",
            reply.reasons
        );
        // Refused before GitHub was asked.
        assert_eq!(s.github.state().minted.len(), minted, "{why}");
    }
    // A forbid for the run.
    s.studio.set("run-1", "build", Ok(live(Some("o/r"))));
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    let forbid = json!({"op":"forbid","reason":"stop run-1",
        "policy":"forbid (principal, action, resource) when { context.run_id == \"run-1\" };"});
    assert_eq!(ask(&w, forbid, None).decision, Verdict::Allow);
    let minted = s.github.state().minted.len();
    let reply = ask(&w, renew(&key_of(&claim)), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply
            .reasons
            .iter()
            .any(|r| r.starts_with("forbid forbid-")),
        "{:?}",
        reply.reasons
    );
    assert_eq!(s.github.state().minted.len(), minted);
}

#[test]
fn a_renewal_checks_github_s_token_and_v3_studio_again_as_the_first_mint_does() {
    let s = setup("renew-checks");
    let w = s.warden();
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    let key = key_of(&claim);
    // GitHub answers a token for two repos: revoked, not handed out.
    s.github.set(Mode::TwoRepos);
    let reply = ask(&w, renew(&key), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("isn't for o/r alone"),
        "{:?}",
        reply.reasons
    );
    let state = s.github.state();
    assert_eq!(state.revoked.len(), 1);
    assert_eq!(state.revoked[0], state.minted[1]);
    drop(state);
    // The run is cancelled while GitHub answers: revoked too.
    s.github.set(Mode::Good);
    s.studio.then(
        "run-1",
        "build",
        Ok(StepView {
            run_status: "cancelled".into(),
            ..live(Some("o/r"))
        }),
    );
    let reply = ask(&w, renew(&key), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("the run is cancelled"),
        "{:?}",
        reply.reasons
    );
    let state = s.github.state();
    assert_eq!(state.revoked.len(), 2);
    assert_eq!(state.revoked[1], state.minted[2]);
    drop(state);
    // The first token is still the session's, and still live: neither refusal touched it.
    let first = token_of(&claim);
    assert!(!s.github.state().revoked.contains(&first));
}

#[test]
fn a_forbid_recorded_while_a_renewal_s_token_is_minted_wins() {
    let s = setup("renew-forbid-late");
    // Read for the ticket, before and after the claim's mint, before the renewal's, then after.
    let w = forbidding_at(&s, 4);
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(claim.decision, Verdict::Allow, "{:?}", claim.reasons);
    let reply = ask(&w, renew(&key_of(&claim)), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny, "{:?}", reply.reasons);
    assert!(reply.session.is_none());
    let state = s.github.state();
    assert_eq!(state.minted.len(), 2);
    assert_eq!(state.revoked, [state.minted[1].clone()]);
}

#[test]
fn only_the_proxy_may_renew_revoke_or_end_and_only_by_the_session_s_key() {
    let s = setup("renew-who");
    let w = s.warden();
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    let key = key_of(&claim);
    let token = token_of(&claim);
    let asks = [
        renew(&key),
        json!({"op": "revoke", "session": key, "token": token}),
        json!({"op": "end", "session": key, "token": token}),
    ];
    for peer in [Some(LAUNCHER), None] {
        for request in &asks {
            let reply = ask(&w, request.clone(), peer);
            assert_eq!(reply.decision, Verdict::Deny, "{request} from {peer:?}");
            assert!(reply.reasons[0].contains("may not"), "{:?}", reply.reasons);
        }
    }
    // Another key opens nothing.
    let other = format!("wps_{}", "ab".repeat(32));
    for request in [
        renew(&other),
        json!({"op": "revoke", "session": other, "token": token}),
        json!({"op": "end", "session": other, "token": token}),
    ] {
        let reply = ask(&w, request.clone(), Some(PROXY));
        assert_eq!(reply.decision, Verdict::Deny, "{request}");
    }
    // Nothing was minted or revoked, and the session still renews.
    assert_eq!(s.github.state().minted.len(), 1);
    assert!(s.github.state().revoked.is_empty());
    assert_eq!(ask(&w, renew(&key), Some(PROXY)).decision, Verdict::Allow);
}

#[test]
fn revoke_takes_only_the_session_s_own_tokens_once() {
    let s = setup("revoke");
    let w = s.warden();
    let one = claimed(&w, credentials("run-1", "build", "o/r"));
    let two = claimed(&w, credentials("run-1", "build", "o/r"));
    let renewed = ask(&w, renew(&key_of(&one)), Some(PROXY));
    let first = token_of(&one);
    let revoke = |key: &str, token: &str| {
        ask(
            &w,
            json!({"op": "revoke", "session": key, "token": token}),
            Some(PROXY),
        )
    };
    // Another session's token, by this session's key: refused, not revoked.
    let reply = revoke(&key_of(&one), &token_of(&two));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(s.github.state().revoked.is_empty());
    // The session's first, once.
    let reply = revoke(&key_of(&one), &first);
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert_eq!(s.github.state().revoked, std::slice::from_ref(&first));
    assert_eq!(revoke(&key_of(&one), &first).decision, Verdict::Deny);
    assert_eq!(s.github.state().revoked.len(), 1);
    // The session still renews, and its renewed token is still its own.
    assert_eq!(
        ask(&w, renew(&key_of(&one)), Some(PROXY)).decision,
        Verdict::Allow
    );
    assert_eq!(
        revoke(&key_of(&one), &token_of(&renewed)).decision,
        Verdict::Allow
    );
    let last = s.records().pop().unwrap();
    assert_eq!(last["op"], "revoke");
    assert_eq!(last["run"], "run-1");
}

#[test]
fn end_revokes_the_session_s_token_and_renews_nothing_more() {
    let s = setup("end");
    let w = s.warden();
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    let key = key_of(&claim);
    let token = token_of(&claim);
    let end = json!({"op": "end", "session": key, "token": token});
    let reply = ask(&w, end.clone(), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert!(
        reply.reasons.iter().any(|r| r == "its token revoked"),
        "{:?}",
        reply.reasons
    );
    assert_eq!(s.github.state().revoked, std::slice::from_ref(&token));
    // Gone: no renewal, no second end.
    let renewed = ask(&w, renew(&key), Some(PROXY));
    assert_eq!(renewed.decision, Verdict::Deny);
    assert!(
        renewed.reasons[0].contains("no live box session"),
        "{:?}",
        renewed.reasons
    );
    assert_eq!(ask(&w, end, Some(PROXY)).decision, Verdict::Deny);
    assert_eq!(s.github.state().minted.len(), 1);
    assert_eq!(s.github.state().revoked.len(), 1);
    // An end naming a token that isn't the session's ends it all the same, revoking every token
    // the session holds, and says so with a deny, which the proxy logs as a token left to its
    // hour.
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    let end = json!({"op": "end", "session": key_of(&claim), "token": "ghs_not+its/own="});
    let reply = ask(&w, end, Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.seq.is_some());
    assert!(
        reply
            .reasons
            .iter()
            .any(|r| r == "the token named isn't one of the session's live tokens"),
        "{:?}",
        reply.reasons
    );
    assert_eq!(s.github.state().revoked, [token, token_of(&claim)]);
    assert_eq!(
        ask(&w, renew(&key_of(&claim)), Some(PROXY)).decision,
        Verdict::Deny
    );
}

#[test]
fn end_revokes_every_token_the_session_holds_not_just_the_one_named() {
    let s = setup("end-all");
    let w = s.warden();
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    let key = key_of(&claim);
    let renewed = ask(&w, renew(&key), Some(PROXY));
    assert_eq!(renewed.decision, Verdict::Allow, "{:?}", renewed.reasons);
    // The proxy names its last token; the first, not revoked yet, goes with it.
    let end = json!({"op": "end", "session": key, "token": token_of(&renewed)});
    let reply = ask(&w, end, Some(PROXY));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert!(
        reply.reasons.iter().any(|r| r == "2 of its tokens revoked"),
        "{:?}",
        reply.reasons
    );
    let mut revoked = s.github.state().revoked.clone();
    revoked.sort();
    let mut both = vec![token_of(&claim), token_of(&renewed)];
    both.sort();
    assert_eq!(revoked, both);
    // No record spells out a token.
    let log = s.audit();
    assert!(!log.contains(&token_of(&claim)) && !log.contains(&token_of(&renewed)));
}

#[test]
fn ends_at_once_end_the_session_once_and_each_record_says_whose() {
    let s = setup("end-race");
    let w = s.warden();
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    let key = key_of(&claim);
    let end = json!({"op": "end", "session": key, "token": token_of(&claim)});
    let replies: Vec<Reply> = std::thread::scope(|scope| {
        let asks: Vec<_> = (0..8)
            .map(|_| scope.spawn(|| ask(&w, end.clone(), Some(PROXY))))
            .collect();
        asks.into_iter().map(|a| a.join().unwrap()).collect()
    });
    let allowed = replies
        .iter()
        .filter(|r| r.decision == Verdict::Allow)
        .count();
    assert_eq!(allowed, 1, "{replies:?}");
    assert_eq!(s.github.state().revoked, [token_of(&claim)]);
    // The one end allowed names the step it ended; the rest find no session.
    let ends: Vec<Value> = s
        .records()
        .into_iter()
        .filter(|r| r["op"] == "end")
        .collect();
    assert_eq!(ends.len(), 8);
    for record in &ends {
        if record["decision"] == "allow" {
            assert_eq!(record["run"], "run-1", "{record}");
            assert_eq!(record["step"], "build", "{record}");
        } else {
            assert_eq!(record["reasons"][0], "no box session matches", "{record}");
        }
    }
}

#[test]
fn a_session_renews_nothing_past_its_deadline_but_can_still_be_ended() {
    let s = setup("past-deadline");
    let w = s.warden();
    let mut request = credentials("run-1", "build", "o/r");
    request["time_limit_secs"] = json!(60);
    let claim = claimed(&w, request);
    assert_eq!(claim.decision, Verdict::Allow, "{:?}", claim.reasons);
    let session = claim.session.as_ref().unwrap();
    // The token's hour is cut to the box's minute.
    assert_eq!(session.expires_at, session.deadline);
    let at = |line: Value, now: u64| w.handle(line.to_string().as_bytes(), Some(PROXY), now);
    let key = key_of(&claim);
    let past = session.deadline;
    let reply = at(renew(&key), past);
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("past its deadline"),
        "{:?}",
        reply.reasons
    );
    assert_eq!(s.github.state().minted.len(), 1);
    // Ended after it, its token is still revoked.
    let end = json!({"op": "end", "session": key, "token": token_of(&claim)});
    assert_eq!(at(end, past + 10).decision, Verdict::Allow);
    assert_eq!(s.github.state().revoked, [token_of(&claim)]);
}

#[test]
fn a_restarted_warden_renews_no_session_it_didn_t_open() {
    let s = setup("restart");
    let w = s.warden();
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    let wpt = ticket_of(&w, credentials("run-1", "build", "o/r"));
    drop(w);
    // The same config, policies and log: its sessions and tickets were in memory alone.
    let w = s.warden();
    let reply = ask(&w, renew(&key_of(&claim)), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("opened before the warden started"),
        "{:?}",
        reply.reasons
    );
    assert_eq!(ask(&w, ticket(&wpt), Some(PROXY)).decision, Verdict::Deny);
    assert_eq!(s.github.state().minted.len(), 1);
}

fn sites(run: &str, step: &str) -> Value {
    json!({"op": "sites", "run": run, "step": step})
}

/// A dispatcher's live step in project `p`, with the sites `allowed`.
fn dispatching(allowed: &[&str]) -> StepView {
    StepView {
        role: Some("dispatcher".into()),
        sites: Some(Sites {
            all: false,
            allowed: allowed.iter().map(|&s| s.to_owned()).collect(),
            refused: vec!["tracker.example.net".into()],
            ssh: Some(vec!["git.example.com".into()]),
        }),
        ..live(Some("o/r"))
    }
}

#[test]
fn the_proxy_gets_a_dispatchers_sites_as_v3_studio_has_them_now() {
    let s = setup("sites");
    let w = s.warden();
    s.studio
        .set("run-1", "wake", Ok(dispatching(&["docs.example.com"])));
    let before = s.audit();
    let reply = ask(&w, sites("run-1", "wake"), Some(PROXY));
    // Whole, as the proxy reads it: with its lists, and no record.
    assert_eq!(
        serde_json::to_value(&reply).unwrap(),
        json!({
            "decision": "allow",
            "reasons": ["the sites the project's owner allows its dispatcher"],
            "policy_version": w.policy_version(),
            "sites": {
                "all": false,
                "allowed": ["docs.example.com"],
                "refused": ["tracker.example.net"],
                "ssh": ["git.example.com"],
            },
        })
    );
    s.studio.set("run-1", "wake", Ok(dispatching(&[])));
    let reply = ask(&w, sites("run-1", "wake"), Some(PROXY));
    assert!(reply.sites.unwrap().allowed.is_empty());
    assert_eq!(s.audit(), before);
    assert!(s.github.state().seen.is_empty());
}

#[test]
fn no_one_else_gets_sites_and_each_refusal_is_recorded() {
    let s = setup("no-sites");
    let w = s.warden();
    let mut ended = dispatching(&["docs.example.com"]);
    ended.run_status = "cancelled".into();
    s.studio
        .set("run-1", "wake", Ok(dispatching(&["docs.example.com"])));
    s.studio.set("run-1", "ended", Ok(ended));
    s.studio.set(
        "run-1",
        "down",
        Err(LookupError::Failed("it couldn't be reached".into())),
    );
    let stranger = Peer { uid: 1, ..PROXY };
    let refused = [
        (
            "wake",
            Some(LAUNCHER),
            "uid 4242 may not ask for a box's sites",
        ),
        (
            "wake",
            Some(stranger),
            "uid 1 may not ask for a box's sites",
        ),
        ("wake", None, "a caller the socket can't name may not"),
        // A builder's step, which has none.
        (
            "build",
            Some(PROXY),
            "V3 Studio names no sites for the step",
        ),
        ("ended", Some(PROXY), "the run is cancelled"),
        ("down", Some(PROXY), "it couldn't be reached"),
        ("unknown", Some(PROXY), "V3 Studio has no step"),
    ];
    for (step, peer, why) in refused {
        let before = s.records().len();
        let reply = ask(&w, sites("run-1", step), peer);
        assert_eq!(reply.decision, Verdict::Deny, "{step} {peer:?}");
        assert!(reply.sites.is_none(), "{step} {peer:?}");
        assert!(reply.reasons[0].contains(why), "{:?}", reply.reasons);
        let records = s.records();
        assert_eq!(records.len(), before + 1);
        let record = records.last().unwrap();
        assert_eq!(record["op"], "sites");
        assert_eq!(record["decision"], "deny");
        assert_eq!(record["run"], "run-1");
        assert_eq!(record["step"], step);
        assert_eq!(record["seq"].as_u64(), reply.seq);
    }
    let over = w.refuse_over_rate(
        sites("run-1", "wake").to_string().as_bytes(),
        Some(PROXY),
        unix_now(),
    );
    assert_eq!(over.decision, Verdict::Deny);
    assert!(over.sites.is_none());
    assert_eq!(s.records().last().unwrap()["op"], "sites");
    assert!(!s.audit().contains("docs.example.com"));

    // A warden without credentials has no proxy to answer.
    std::fs::create_dir_all(s.dir.join("bare")).unwrap();
    let bare = Warden::new(
        Policies::load(&s.dir.join("policies")).unwrap(),
        AuditLog::open(&s.dir.join("bare/audit.log")).unwrap(),
    );
    let reply = ask(&bare, sites("run-1", "wake"), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.sites.is_none());
}

#[test]
fn only_a_dispatchers_claim_says_its_box_has_sites() {
    let s = setup("sites-session");
    let w = s.warden();
    for (step, role) in [
        ("build", "builder"),
        ("review/1", "reviewer"),
        ("triage", "dispatch"),
        ("wake", "dispatcher"),
    ] {
        s.studio.set(
            "run-1",
            step,
            Ok(StepView {
                role: Some(role.into()),
                ..live(Some("o/r"))
            }),
        );
        let claim = claimed(&w, credentials_as("run-1", step, "o/r", role));
        assert_eq!(
            claim.decision,
            Verdict::Allow,
            "{role}: {:?}",
            claim.reasons
        );
        let session = |reply: &Reply| serde_json::to_value(reply).unwrap()["session"].clone();
        let fields = |session: &Value| -> Vec<String> {
            session.as_object().unwrap().keys().cloned().collect()
        };
        let mut expected = vec!["deadline", "expires_at", "key", "repo", "run"];
        if role == "dispatcher" {
            expected.push("sites");
            assert_eq!(session(&claim)["sites"], true);
        }
        expected.extend(["step", "token"]);
        let mut got = fields(&session(&claim));
        got.sort();
        assert_eq!(got, expected, "{role}");
        let renewed = ask(&w, renew(&key_of(&claim)), Some(PROXY));
        assert_eq!(renewed.decision, Verdict::Allow, "{:?}", renewed.reasons);
        assert!(
            !fields(&session(&renewed)).contains(&"sites".to_owned()),
            "{role}"
        );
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
    // The settings show it, read back from the log and added to since.
    let shown = serde_json::to_value(ask(&w, json!({"op": "settings"}), None)).unwrap();
    let days = &shown["settings"]["spent"]["p"];
    assert_eq!(days.as_array().unwrap().len(), 1);
    assert_eq!(days[0]["usd_micros"], 1_000);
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
        )
        .with_proxies(BTreeSet::from([PROXY.uid])),
        unix_now(),
    )
    .unwrap();
    let reply = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert!(token_of(&reply).starts_with("ghs_"));
    let reply = ask(&w, credentials("run-2", "build", "o/r"), Some(LAUNCHER));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("has no step"),
        "{:?}",
        reply.reasons
    );
}

#[test]
fn a_claim_s_reply_that_isnt_delivered_revokes_its_token_and_ends_its_session() {
    let s = setup("undelivered-claim");
    let w = s.warden();
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(claim.decision, Verdict::Allow, "{:?}", claim.reasons);
    let token = token_of(&claim);
    w.undelivered(&claim, Some(PROXY), unix_now());
    assert_eq!(s.github.state().revoked, std::slice::from_ref(&token));
    // No one got the key, and the session renews nothing.
    let reply = ask(&w, renew(&key_of(&claim)), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    let records = s.records();
    let undelivered = records.iter().find(|r| r["op"] == "undelivered").unwrap();
    assert_eq!(undelivered["decision"], "allow");
    assert_eq!(undelivered["run"], "run-1");
    let audit = s.audit();
    assert!(!audit.contains(&token) && !audit.contains(&key_of(&claim)));
}

#[test]
fn a_renewal_s_reply_that_isnt_delivered_revokes_its_token_and_the_session_goes_on() {
    let s = setup("undelivered-renewal");
    let w = s.warden();
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    let key = key_of(&claim);
    let renewed = ask(&w, renew(&key), Some(PROXY));
    assert_eq!(renewed.decision, Verdict::Allow, "{:?}", renewed.reasons);
    let lost = token_of(&renewed);
    w.undelivered(&renewed, Some(PROXY), unix_now());
    assert_eq!(s.github.state().revoked, std::slice::from_ref(&lost));
    // The lost token is the session's no longer; the session renews again.
    let revoke = json!({"op": "revoke", "session": key, "token": lost});
    assert_eq!(ask(&w, revoke, Some(PROXY)).decision, Verdict::Deny);
    let again = ask(&w, renew(&key), Some(PROXY));
    assert_eq!(again.decision, Verdict::Allow, "{:?}", again.reasons);
}

#[test]
fn a_token_a_session_holds_already_is_refused_and_not_revoked() {
    let s = setup("held-token");
    let w = s.warden();
    let claim = claimed(&w, credentials("run-1", "build", "o/r"));
    let key = key_of(&claim);
    // GitHub hands the renewal the token the session holds.
    s.github.state().chain = token_of(&claim);
    s.github.set(Mode::Chain);
    let reply = ask(&w, renew(&key), Some(PROXY));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.session.is_none());
    assert_eq!(
        reply.reasons,
        ["GitHub's token is one a box session holds already"]
    );
    assert!(s.github.state().revoked.is_empty());
    // It is still the session's, and the session's end revokes it.
    let end = json!({"op": "end", "session": key, "token": token_of(&claim)});
    assert_eq!(ask(&w, end, Some(PROXY)).decision, Verdict::Allow);
    assert_eq!(s.github.state().revoked, [token_of(&claim)]);
}

#[test]
fn a_held_token_github_won_t_revoke_stays_its_session_s_to_be_revoked_at_its_end() {
    let s = setup("held-unrevoked");
    let w = s.warden();
    let token = "run-held-0123456789";
    s.github.state().chain = token.to_owned();
    s.github.set(Mode::Chain);
    let first = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(token_of(&first), token);
    s.studio.set(token, "build", Ok(live(Some("o/r"))));
    s.github.state().refuse_revokes = true;
    let reply = claimed(&w, credentials(token, "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply
            .reasons
            .iter()
            .any(|r| r.starts_with("revoking the unused token failed")),
        "{:?}",
        reply.reasons
    );
    assert!(s.github.state().revoked.is_empty());
    // Still the first session's: its end revokes it.
    s.github.state().refuse_revokes = false;
    let end = json!({"op": "end", "session": key_of(&first), "token": token});
    let ended = ask(&w, end, Some(PROXY));
    assert_eq!(ended.decision, Verdict::Allow, "{:?}", ended.reasons);
    assert_eq!(s.github.state().revoked, [token]);
}

#[test]
fn a_token_github_won_t_revoke_once_its_session_ended_goes_to_no_other_session() {
    let s = setup("ended-unrevoked");
    let w = s.warden();
    let token = "ghs_ended-unrevoked-0123";
    s.github.state().chain = token.to_owned();
    s.github.set(Mode::Chain);
    let first = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(token_of(&first), token);
    s.github.state().refuse_revokes = true;
    let end = json!({"op": "end", "session": key_of(&first), "token": token});
    let ended = ask(&w, end, Some(PROXY));
    assert_eq!(ended.decision, Verdict::Deny, "{:?}", ended.reasons);
    // GitHub hands another session the token it wouldn't revoke: it's held still, so refused.
    s.studio.set("run-2", "build", Ok(live(Some("o/r"))));
    let second = claimed(&w, credentials("run-2", "build", "o/r"));
    assert_eq!(second.decision, Verdict::Deny);
    assert!(
        second
            .reasons
            .iter()
            .any(|r| r == "GitHub's token is one a box session holds already"),
        "{:?}",
        second.reasons
    );
    assert!(second.session.is_none());
    // GitHub hands it, unrevoked still, to a run named like it, whose refusal's record holds it:
    // the revoke GitHub refuses again leaves it held.
    let token_run = token.to_owned();
    s.studio.set(&token_run, "build", Ok(live(Some("o/r"))));
    let third = claimed(&w, credentials(&token_run, "build", "o/r"));
    assert_eq!(third.decision, Verdict::Deny);
    assert!(
        third
            .reasons
            .iter()
            .any(|r| r.starts_with("revoking the unused token failed")),
        "{:?}",
        third.reasons
    );
    let fourth = claimed(&w, credentials("run-2", "build", "o/r"));
    assert_eq!(fourth.decision, Verdict::Deny);
    assert!(
        fourth
            .reasons
            .iter()
            .any(|r| r == "GitHub's token is one a box session holds already"),
        "{:?}",
        fourth.reasons
    );
    assert!(s.github.state().revoked.is_empty());
}

#[test]
fn a_held_token_that_is_text_the_record_holds_is_revoked() {
    let s = setup("held-and-written");
    let w = s.warden();
    // GitHub hands every mint the same token, which is also a run's name.
    let token = "run-held-0123456789";
    s.github.state().chain = token.to_owned();
    s.github.set(Mode::Chain);
    let first = claimed(&w, credentials("run-1", "build", "o/r"));
    assert_eq!(first.decision, Verdict::Allow, "{:?}", first.reasons);
    assert_eq!(token_of(&first), token);
    // The run named by that text is given it too: its refusal's record must name the run.
    s.studio.set(token, "build", Ok(live(Some("o/r"))));
    let reply = claimed(&w, credentials(token, "build", "o/r"));
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply
            .reasons
            .iter()
            .any(|r| r == "and is text the record holds, so it was revoked"),
        "{:?}",
        reply.reasons
    );
    assert_eq!(s.github.state().revoked, [token]);
    // Taken from the session that held it too: its end has nothing of it left to revoke.
    let end = json!({"op": "end", "session": key_of(&first), "token": token});
    let ended = ask(&w, end, Some(PROXY));
    assert!(
        ended
            .reasons
            .iter()
            .any(|r| r == "the token named isn't one of the session's live tokens"),
        "{:?}",
        ended.reasons
    );
    assert_eq!(s.github.state().revoked, [token]);
}

/// Sends `request` over `stream` as one line and reads the one-line answer.
fn ask_over(stream: &mut std::os::unix::net::UnixStream, request: &Value) -> Value {
    use std::io::{BufRead, Write};
    stream.write_all(format!("{request}\n").as_bytes()).unwrap();
    let mut line = String::new();
    std::io::BufReader::new(&*stream)
        .read_line(&mut line)
        .unwrap();
    serde_json::from_str(&line).unwrap()
}

/// A session's claim, renewal and end over the warden's own connection handling, as the egress
/// proxy makes them; and a claim whose answer can't be sent, as the proxy has gone, whose token
/// is revoked and whose session is ended.
#[test]
fn a_session_goes_over_the_socket_and_a_claim_no_one_hears_is_revoked() {
    use loop_warden::server::{Limits, connection};
    use std::io::Write;
    use std::os::unix::net::UnixStream;
    let s = setup("socket");
    // SAFETY: geteuid has no preconditions.
    let me = unsafe { libc::geteuid() };
    let w = s.warden_proxied_by(Box::new(s.studio.clone()), me);
    let (mut ours, theirs) = match UnixStream::pair() {
        Ok(pair) => pair,
        Err(e) => {
            // Fork CI sets this, so the test can't pass there without running.
            assert!(
                std::env::var_os("LOOP_WARDEN_REQUIRE_SOCKET").is_none(),
                "can't make a Unix socket: {e}"
            );
            eprintln!("skipped: this sandbox can't make a Unix socket ({e})");
            return;
        }
    };
    std::thread::scope(|scope| {
        scope.spawn(|| connection(theirs, &w, Limits::default()));
        let first = ticket_of(&w, credentials("run-1", "build", "o/r"));
        let claim = ask_over(&mut ours, &ticket(&first));
        assert_eq!(claim["decision"], "allow", "{claim}");
        let key = claim["session"]["key"].as_str().unwrap().to_owned();
        let token = claim["session"]["token"].as_str().unwrap().to_owned();
        assert!(
            key.starts_with("wps_") && token.starts_with("ghs_"),
            "{claim}"
        );
        let renewed = ask_over(&mut ours, &renew(&key));
        assert_eq!(renewed["decision"], "allow", "{renewed}");
        let last = renewed["session"]["token"].as_str().unwrap().to_owned();
        assert_ne!(last, token);
        let end = ask_over(
            &mut ours,
            &json!({"op": "end", "session": key, "token": last}),
        );
        assert_eq!(end["decision"], "allow", "{end}");
        drop(ours);
    });
    assert_eq!(s.github.state().revoked.len(), 2);

    // The proxy sends its claim and is gone before the answer.
    let (mut ours, theirs) = UnixStream::pair().unwrap();
    let second = ticket_of(&w, credentials("run-1", "build", "o/r"));
    ours.write_all(format!("{}\n", ticket(&second)).as_bytes())
        .unwrap();
    drop(ours);
    let _ = connection(theirs, &w, Limits::default());
    let state = s.github.state();
    assert_eq!(state.minted.len(), 3);
    assert_eq!(state.revoked.len(), 3);
    assert_eq!(state.revoked.last(), state.minted.last());
    let record = s.records().pop().unwrap();
    assert_eq!(record["op"], "undelivered", "{record}");
    assert_eq!(record["decision"], "allow", "{record}");
    let audit = s.audit();
    for token in &state.minted {
        assert!(
            !audit.contains(token.as_str()),
            "the audit log holds a token"
        );
    }
}

#[test]
fn settings_shows_the_floors_and_never_a_key_or_id() {
    let s = setup("settings");
    let w = s.warden_choosing(
        Box::new(s.studio.clone()),
        PROXY.uid,
        BTreeSet::from(["p".to_owned()]),
    );
    let reply = ask(&w, json!({"op": "settings"}), None);
    assert_eq!(reply.decision, Verdict::Allow);
    let text = serde_json::to_string(&reply).unwrap();
    assert!(!text.contains(CLIENT_ID), "the App's id is shown: {text}");
    let key = s.key.pem.to_string_lossy();
    assert!(
        !text.contains(key.as_ref()),
        "the App's key is named: {text}"
    );
    let shown: Value = serde_json::from_str(&text).unwrap();
    // Only these, so no installation id or other part of the config rides along.
    let fields: Vec<&String> = shown["settings"].as_object().unwrap().keys().collect();
    assert_eq!(
        fields,
        [
            "daily_floors",
            "spent",
            "builders_change_ci",
            "gate",
            "policies",
            "project_tickets",
            "project_image"
        ]
    );
    assert_eq!(shown["settings"]["daily_floors"], json!({"p": 1000}));
    assert_eq!(shown["settings"]["spent"], json!({"p": []}));
    assert_eq!(shown["settings"]["builders_change_ci"], json!(["p"]));
    assert_eq!(shown["settings"]["gate"], Value::Null);
}
