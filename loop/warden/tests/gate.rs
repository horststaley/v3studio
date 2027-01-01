//! The gate and permit requests against a fake GitHub and a fake V3 Studio.

use std::collections::HashMap;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, mpsc};

use loop_warden::answer::MAX_PERMIT;
use loop_warden::audit::{AuditLog, Peer, Verdict};
use loop_warden::config::GateConfig;
use loop_warden::policy::Policies;
use loop_warden::pulls::{CheckResult, PullRequest, Pulls, Required};
use loop_warden::request::PrRef;
use loop_warden::runs::{Run, Runs, Step, StepRead};
use loop_warden::warden::{Outside, Reply, Warden};
use serde_json::{Value, json};

const HEAD: &str = "1111111111111111111111111111111111111111";
const OTHER: &str = "2222222222222222222222222222222222222222";
const PHONE: &str = "session-phone";
const BASE: &str = r#"
@reason("merging needs the owner")
forbid (principal, action == Loop::Action::"merge", resource) unless { context.owner_answered };
"#;

#[derive(Default)]
struct Hub {
    pull: Option<PullRequest>,
    /// The PR as later reads find it, once `reads` reads have happened.
    moves_to: Option<(usize, PullRequest)>,
    reads: usize,
    checks: Vec<CheckResult>,
    required: Required,
    fail_post: bool,
    unreachable: bool,
    posted: Vec<(String, String, String)>,
    /// Holds the next read of the PR: says it started, then waits to be let go.
    pause: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
}

#[derive(Clone, Default)]
struct FakeGitHub(Arc<Mutex<Hub>>);

impl Pulls for FakeGitHub {
    fn pull(&self, pr: &PrRef) -> Result<PullRequest, String> {
        let pause = self.0.lock().unwrap().pause.take();
        if let Some((started, go)) = pause {
            started.send(()).unwrap();
            go.recv().unwrap();
        }
        let mut hub = self.0.lock().unwrap();
        if hub.unreachable {
            return Err("connection refused".into());
        }
        assert_eq!((pr.repo.as_str(), pr.number), ("o/r", 7));
        hub.reads += 1;
        if let Some((after, moved)) = &hub.moves_to
            && hub.reads > *after
        {
            return Ok(moved.clone());
        }
        Ok(hub.pull.clone().unwrap())
    }

    fn checks(&self, repo: &str, head: &str) -> Result<Vec<CheckResult>, String> {
        assert_eq!((repo, head), ("o/r", HEAD));
        Ok(self.0.lock().unwrap().checks.clone())
    }

    fn required_checks(&self, _repo: &str, branch: &str) -> Result<Required, String> {
        let hub = self.0.lock().unwrap();
        assert_eq!(branch, hub.pull.as_ref().unwrap().base);
        Ok(hub.required.clone())
    }

    fn post_gate(&self, repo: &str, head: &str, description: &str) -> Result<(), String> {
        let mut hub = self.0.lock().unwrap();
        if hub.fail_post {
            return Err("HTTP 502".into());
        }
        hub.posted
            .push((repo.to_owned(), head.to_owned(), description.to_owned()));
        Ok(())
    }

    fn app_id(&self) -> Result<u64, String> {
        Ok(OWN_APP)
    }
}

/// The warden's own App, as the fake GitHub numbers it.
const OWN_APP: u64 = 99;

#[derive(Default)]
struct Rereads {
    /// How many times the run's steps were listed: a run's read starts with its list.
    lists: usize,
    /// Runs as the run starts to be read the second time, before posting.
    change: Option<Box<dyn FnOnce() + Send>>,
    /// Why listing the run's steps fails, if it does.
    list_fails: Option<String>,
    /// Holds the next read of one step: says it started, then waits to be let go.
    pause: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
}

#[derive(Clone, Default)]
struct FakeStudio(Arc<Mutex<HashMap<String, Run>>>, Arc<Mutex<Rereads>>);

impl Runs for FakeStudio {
    fn step_names(&self, run_id: &str) -> Result<Option<Vec<String>>, String> {
        let mut rereads = self.1.lock().unwrap();
        if let Some(why) = &rereads.list_fails {
            return Err(why.clone());
        }
        rereads.lists += 1;
        if rereads.lists == 2
            && let Some(change) = rereads.change.take()
        {
            drop(rereads);
            change();
        }
        let runs = self.0.lock().unwrap();
        Ok(runs
            .get(run_id)
            .map(|run| run.steps.iter().map(|s| s.name.clone()).collect()))
    }

    fn step(&self, run_id: &str, name: &str) -> Result<Option<StepRead>, String> {
        let pause = self.1.lock().unwrap().pause.take();
        if let Some((started, go)) = pause {
            started.send(()).unwrap();
            go.recv().unwrap();
        }
        let runs = self.0.lock().unwrap();
        let Some(run) = runs.get(run_id) else {
            return Ok(None);
        };
        Ok(run
            .steps
            .iter()
            .find(|s| s.name == name)
            .map(|step| StepRead {
                workflow: run.workflow.clone(),
                status: "running".into(),
                step: step.clone(),
            }))
    }
}

fn pull(head: &str) -> PullRequest {
    PullRequest {
        head: head.to_owned(),
        open: true,
        base: "base".to_owned(),
    }
}

fn passed(name: &str) -> CheckResult {
    CheckResult {
        name: name.to_owned(),
        passed: true,
        state: "completed/success".to_owned(),
        app: None,
    }
}

fn review(round: u64, who: &str, verdict: &str, head: &str) -> Step {
    Step {
        name: format!("review/{round}/{who}"),
        kind: "agent".into(),
        status: "completed".into(),
        result: json!({"verdict": verdict, "head": head}),
        request: Value::Null,
        asking: None,
    }
}

/// The step a run journals the names of the reviewers it has in.
fn run_reviewers(names: &[&str]) -> Step {
    Step {
        name: "reviewers".into(),
        kind: "step".into(),
        status: "completed".into(),
        result: json!(names),
        request: Value::Null,
        asking: None,
    }
}

/// The asking every question here is open under, which its answer names.
const ASKING: &str = "asking-2";

fn question(name: &str, kind: &str, data: Value, mut answer: Value) -> Step {
    if let Some(answer) = answer.as_object_mut() {
        answer.entry("asking").or_insert(json!(ASKING));
    }
    Step {
        name: name.into(),
        kind: "ask".into(),
        status: "completed".into(),
        result: answer,
        request: json!({"title": "?", "choices": ["Merge", "Hold"], "kind": kind, "data": data}),
        asking: Some(ASKING.into()),
    }
}

fn merge_answer(session: Option<&str>, choice: &str) -> Step {
    let mut answer = json!({"choice": choice, "answeredBy": "V3 Studio on iPhone"});
    if let Some(session) = session {
        answer["answeredBySession"] = json!(session);
    }
    question(
        &format!("merge/{HEAD}"),
        "merge",
        json!({
            "pr": "o/r#7", "base": "base", "head": HEAD,
            "body": format!("Merge o/r#7 into base at {HEAD}"),
        }),
        answer,
    )
}

/// The body a permit question must show: its policy, exactly, in a cedar block.
fn cedar_block(policy: &str) -> String {
    format!("```cedar\n{policy}\n```")
}

fn good_run() -> Run {
    Run {
        run_id: "run-1".into(),
        workflow: "ticket".into(),
        steps: vec![
            review(1, "glm", "approve", HEAD),
            review(1, "kimi", "approve", HEAD),
            run_reviewers(&["glm", "kimi"]),
            merge_answer(Some(PHONE), "Merge"),
        ],
    }
}

struct Setup {
    dir: PathBuf,
    warden: Arc<Warden>,
    github: FakeGitHub,
    studio: FakeStudio,
}

impl Setup {
    fn gate(&self) -> Reply {
        let line = format!(r#"{{"op":"gate","run":"run-1","pr":"o/r#7","head":"{HEAD}"}}"#);
        self.warden.handle(line.as_bytes(), None, 100)
    }

    fn set_run(&self, run: Run) {
        self.studio
            .0
            .lock()
            .unwrap()
            .insert(run.run_id.clone(), run);
    }

    fn edit_run(&self, edit: impl FnOnce(&mut Run)) {
        let mut runs = self.studio.0.lock().unwrap();
        edit(runs.get_mut("run-1").unwrap());
    }

    /// Makes `change` as the run starts to be read again, before posting.
    fn on_run_reread(&self, change: impl FnOnce() + Send + 'static) {
        self.studio.1.lock().unwrap().change = Some(Box::new(change));
    }

    fn hub(&self) -> std::sync::MutexGuard<'_, Hub> {
        self.github.0.lock().unwrap()
    }

    fn records(&self) -> Vec<Value> {
        records(&self.dir)
    }
}

fn records(dir: &Path) -> Vec<Value> {
    std::fs::read_to_string(dir.join("audit.log"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

fn config() -> GateConfig {
    serde_json::from_value(json!({
        "confirmed_sessions": [PHONE],
        "reviewers": 2,
        "repos": {"o/r": {"required_checks": ["Lint"]}},
    }))
    .unwrap()
}

fn setup(name: &str, policy: &str) -> Setup {
    let dir = std::env::temp_dir().join(format!("loop-warden-gate-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("policies")).unwrap();
    std::fs::write(dir.join("policies/base.cedar"), policy).unwrap();
    let github = FakeGitHub::default();
    {
        let mut hub = github.0.lock().unwrap();
        hub.pull = Some(pull(HEAD));
        hub.checks = vec![passed("Lint"), passed("Test")];
        // The base requires the gate's own status from the warden's App, as the gate demands.
        hub.required = Required::from([
            ("Test".to_owned(), None),
            ("loop/gate".to_owned(), Some(OWN_APP)),
        ]);
    }
    let studio = FakeStudio::default();
    let warden = Arc::new(load(&dir, &github, &studio));
    let setup = Setup {
        dir,
        warden,
        github,
        studio,
    };
    setup.set_run(good_run());
    setup
}

fn load(dir: &Path, github: &FakeGitHub, studio: &FakeStudio) -> Warden {
    let policies = Policies::load(&dir.join("policies")).unwrap();
    Warden::new(policies, AuditLog::open(&dir.join("audit.log")).unwrap()).with_outside(Outside {
        config: config(),
        github: Box::new(github.clone()),
        studio: Box::new(studio.clone()),
        phones: Box::new(|| Err("a gate reads no phone".into())),
    })
}

/// A named change to what a fake holds.
type Case<T> = (&'static str, fn(&mut T));

fn refused_only(reply: &Reply, condition: &str) {
    assert_eq!(reply.decision, Verdict::Deny, "{:?}", reply.reasons);
    for line in &reply.reasons {
        let refused = line.contains(": refused, ");
        assert_eq!(
            refused,
            line.starts_with(&format!("{condition}: ")),
            "{:?}",
            reply.reasons
        );
    }
}

#[test]
fn all_four_holding_posts_the_gate_on_that_head() {
    let s = setup("pass", BASE);
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert!(
        reply
            .reasons
            .iter()
            .take(4)
            .all(|r| r.contains(": holds, "))
    );
    assert!(reply.reasons[3].contains(PHONE), "{:?}", reply.reasons);
    let seq = reply.seq.unwrap();
    assert_eq!(
        s.hub().posted,
        [(
            "o/r".to_owned(),
            HEAD.to_owned(),
            format!("warden record {seq}: o/r#7 into base, run run-1")
        )]
    );
    // The head was read once to decide and once more right before posting.
    assert_eq!(s.hub().reads, 2);
    assert!(
        reply
            .reasons
            .last()
            .unwrap()
            .ends_with(&format!("on {HEAD} for o/r#7 into base")),
        "{:?}",
        reply.reasons
    );
    let records = s.records();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0]["op"], "gate");
    assert_eq!(records[0]["decision"], "allow");
    assert_eq!(records[0]["subject"], format!("head {HEAD}"));
    assert_eq!(records[0]["pr"], "o/r#7");
}

#[test]
fn every_reason_stays_within_its_cap() {
    // A base branch's name is the PR's to choose, and long names reach the allow record.
    let s = setup("long-base", BASE);
    let base = "b".repeat(600);
    s.hub().pull.as_mut().unwrap().base = base.clone();
    // The owner's answer names the base it merges into.
    s.edit_run(move |run| {
        let data = &mut run.steps.last_mut().unwrap().request["data"];
        data["body"] = json!(format!("Merge o/r#7 into {base} at {HEAD}"));
        data["base"] = json!(base);
    });
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    for reason in &reply.reasons {
        assert!(
            reason.chars().count() <= 501,
            "{} chars",
            reason.chars().count()
        );
    }
    assert!(reply.reasons.last().unwrap().ends_with('…'));
}

#[test]
fn the_head_failing_alone_refuses() {
    let s = setup("head", BASE);
    s.hub().pull = Some(pull(OTHER));
    refused_only(&s.gate(), "head");
    assert!(s.hub().posted.is_empty());

    let s = setup("closed", BASE);
    s.hub().pull.as_mut().unwrap().open = false;
    refused_only(&s.gate(), "head");
    assert!(s.hub().posted.is_empty());
}

#[test]
fn the_checks_failing_alone_refuse() {
    let cases: [Case<Hub>; 8] = [
        ("failing", |hub| {
            hub.checks[0].passed = false;
            hub.checks[0].state = "completed/failure".into();
        }),
        ("missing", |hub| hub.checks.retain(|c| c.name != "Test")),
        // A failing run beside a passing one of the same name still fails.
        ("twice", |hub| {
            let mut again = passed("Lint");
            again.passed = false;
            hub.checks.push(again);
        }),
        // A check a rule requires from one app doesn't pass on another's run of that name.
        ("other-app", |hub| {
            hub.required.insert("Test".to_owned(), Some(42));
        }),
        // The gate's own status, required on the branch, doesn't count toward itself.
        ("own", |hub| {
            hub.required = Required::from([("loop/gate".to_owned(), Some(OWN_APP))]);
            hub.checks.push(passed("loop/gate"));
            hub.checks.retain(|c| c.name != "Lint");
        }),
        // Required from any source, anything that writes statuses could post it instead.
        ("gate-from-anyone", |hub| {
            hub.required.insert("loop/gate".to_owned(), None);
        }),
        // Required from another App, that App could post it instead.
        ("gate-from-another-app", |hub| {
            hub.required.insert("loop/gate".to_owned(), Some(42));
        }),
        // Not required by any ruleset the warden reads: a merge needn't wait for the gate.
        ("gate-unrequired", |hub| {
            hub.required.remove("loop/gate");
        }),
    ];
    for (name, edit) in cases {
        let s = setup(&format!("checks-{name}"), BASE);
        edit(&mut s.hub());
        refused_only(&s.gate(), "checks");
        assert!(s.hub().posted.is_empty(), "{name}");
    }
}

#[test]
fn loop_gate_required_from_the_wardens_app_alone_passes() {
    let s = setup("gate-pinned", BASE);
    assert_eq!(
        s.hub().required.get("loop/gate"),
        Some(&Some(OWN_APP)),
        "the setup's base requires it so"
    );
    assert_eq!(s.gate().decision, Verdict::Allow);
}

#[test]
fn a_check_a_rule_requires_from_an_app_passes_on_that_apps_run() {
    let s = setup("pinned", BASE);
    {
        let mut hub = s.hub();
        hub.required.insert("Test".to_owned(), Some(42));
        let mut ours = passed("Test");
        ours.app = Some(42);
        hub.checks.push(ours);
    }
    assert_eq!(s.gate().decision, Verdict::Allow);
    assert_eq!(s.hub().posted.len(), 1);
}

#[test]
fn nothing_required_refuses() {
    let s = setup("none-required", BASE);
    let mut config = config();
    config.repos.get_mut("o/r").unwrap().required_checks.clear();
    s.hub().required.clear();
    let warden = Warden::new(
        Policies::load(&s.dir.join("policies")).unwrap(),
        AuditLog::open(&s.dir.join("other.log")).unwrap(),
    )
    .with_outside(Outside {
        config,
        github: Box::new(s.github.clone()),
        studio: Box::new(s.studio.clone()),
        phones: Box::new(|| Err("a gate reads no phone".into())),
    });
    drop(s.warden);
    let line = format!(r#"{{"op":"gate","run":"run-1","pr":"o/r#7","head":"{HEAD}"}}"#);
    refused_only(&warden.handle(line.as_bytes(), None, 1), "checks");
}

#[test]
fn the_reviews_failing_alone_refuse() {
    let cases: [Case<Run>; 9] = [
        ("rejected", |run| {
            run.steps[1] = review(1, "kimi", "changes", HEAD)
        }),
        ("other-head", |run| {
            run.steps[1] = review(1, "kimi", "approve", OTHER)
        }),
        ("missing", |run| {
            run.steps.remove(1);
        }),
        ("running", |run| run.steps[1].status = "running".into()),
        // A later round that hasn't approved this head hides the earlier one.
        ("later-round", |run| {
            run.steps.push(review(2, "glm", "approve", OTHER))
        }),
        ("none", |run| run.steps.retain(|s| s.kind != "agent")),
        // After a gap, a round far on that asks for changes is the latest, and holds the gate.
        ("late-round-after-gap", |run| {
            run.steps.push(review(41, "glm", "changes", HEAD));
            run.steps.push(review(41, "kimi", "approve", HEAD));
        }),
        // However many digits the latest round has, it decides.
        ("ten-digit-round", |run| {
            run.steps
                .push(review(1_000_000_000, "glm", "changes", HEAD));
            run.steps
                .push(review(1_000_000_000, "kimi", "changes", HEAD));
        }),
        ("last-round", |run| {
            run.steps.push(review(u64::MAX, "glm", "approve", HEAD));
            run.steps.push(review(u64::MAX, "kimi", "changes", HEAD));
        }),
    ];
    for (name, edit) in cases {
        let s = setup(&format!("reviews-{name}"), BASE);
        s.edit_run(edit);
        refused_only(&s.gate(), "reviews");
        assert!(s.hub().posted.is_empty(), "{name}");
    }
    // A later round that approves the head passes, though an earlier one didn't.
    let s = setup("reviews-later-passes", BASE);
    s.edit_run(|run| {
        run.steps[1] = review(1, "kimi", "changes", OTHER);
        run.steps.push(review(2, "glm", "approve", HEAD));
        run.steps.push(review(2, "kimi", "approve", HEAD));
    });
    assert_eq!(s.gate().decision, Verdict::Allow);
    // And after a gap, a round far on that approves it decides, though round 1 didn't.
    let s = setup("reviews-late-round-passes", BASE);
    s.edit_run(|run| {
        run.steps[1] = review(1, "kimi", "changes", HEAD);
        run.steps.push(review(1000, "glm", "approve", HEAD));
        run.steps.push(review(1000, "kimi", "approve", HEAD));
    });
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert!(
        reply.reasons[2].contains("round 1000"),
        "{:?}",
        reply.reasons
    );
}

#[test]
fn a_run_whose_steps_cant_be_listed_holds_the_gate() {
    let s = setup("list-fails", BASE);
    s.studio.1.lock().unwrap().list_fails = Some("V3 Studio: it answered HTTP 500".into());
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply
            .reasons
            .iter()
            .any(|r| r.contains("listing the run's steps: V3 Studio: it answered HTTP 500")),
        "{:?}",
        reply.reasons
    );
    assert!(s.hub().posted.is_empty());
}

/// Sets the reviewers the run's `reviewers` step names.
fn had(run: &mut Run, reviewers: &[&str]) {
    *run.steps
        .iter_mut()
        .find(|s| s.name == "reviewers")
        .unwrap() = run_reviewers(reviewers);
}

#[test]
fn every_reviewer_the_run_had_must_approve() {
    let cases: [Case<Run>; 6] = [
        // One of three has no review at all, though the two there are meet the config's number.
        ("missing", |run| had(run, &["glm", "kimi", "third"])),
        ("third-refuses", |run| {
            had(run, &["glm", "kimi", "third"]);
            run.steps.push(review(1, "third", "changes", HEAD));
        }),
        ("third-on-another-head", |run| {
            had(run, &["glm", "kimi", "third"]);
            run.steps.push(review(1, "third", "approve", OTHER));
        }),
        // It approved in an earlier round, and has no review in the latest.
        ("third-only-earlier", |run| {
            had(run, &["glm", "kimi", "third"]);
            run.steps.push(review(1, "third", "approve", HEAD));
            run.steps.push(review(2, "glm", "approve", HEAD));
            run.steps.push(review(2, "kimi", "approve", HEAD));
        }),
        // A review under a name the run never listed can't be passed over either.
        ("unlisted-refuses", |run| {
            run.steps.push(review(1, "other", "changes", HEAD));
        }),
        ("unlisted-later-round", |run| {
            run.steps.push(review(2, "other", "approve", HEAD));
        }),
    ];
    for (name, edit) in cases {
        let s = setup(&format!("all-reviewers-{name}"), BASE);
        s.edit_run(edit);
        refused_only(&s.gate(), "reviews");
        assert!(s.hub().posted.is_empty(), "{name}");
    }
    let s = setup("all-reviewers-three", BASE);
    s.edit_run(|run| {
        had(run, &["glm", "kimi", "third"]);
        run.steps.push(review(1, "third", "approve", HEAD));
    });
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert!(
        reply.reasons[2].contains("round 1's 3 reviews"),
        "{:?}",
        reply.reasons
    );
}

#[test]
fn a_run_with_fewer_reviewers_than_the_config_asks_for_is_refused() {
    let cases: [Case<Run>; 4] = [
        ("one", |run| {
            had(run, &["glm"]);
            run.steps.remove(1);
        }),
        ("none", |run| {
            had(run, &[]);
            run.steps.drain(0..2);
        }),
        // One reviewer named twice is one.
        ("twice", |run| {
            had(run, &["glm", "glm"]);
            run.steps.remove(1);
        }),
        // Reviews the run's own list doesn't name don't make up the number.
        ("made-up", |run| had(run, &["glm"])),
    ];
    for (name, edit) in cases {
        let s = setup(&format!("too-few-{name}"), BASE);
        s.edit_run(edit);
        let reply = s.gate();
        refused_only(&reply, "reviews");
        assert!(
            reply.reasons[2].contains("of the 2 reviewers or more the warden's config asks for"),
            "{name}: {:?}",
            reply.reasons
        );
        assert!(s.hub().posted.is_empty(), "{name}");
    }
}

#[test]
fn a_run_that_doesnt_say_its_reviewers_is_refused() {
    let cases: [Case<Run>; 5] = [
        // Reviews that all approve aren't enough without the run's own word on who they are.
        ("no-step", |run| run.steps.retain(|s| s.name != "reviewers")),
        ("unfinished", |run| run.steps[2].status = "running".into()),
        ("no-list", |run| {
            run.steps[2].result = json!({"glm": "kimi"})
        }),
        // As V3 Studio shows a result too long for it: its JSON cut short, as text.
        ("cut-short", |run| {
            run.steps[2].result = json!(r#"["glm","kimi…"#)
        }),
        ("no-name", |run| {
            run.steps[2].result[1] = json!({"name": "kimi"})
        }),
    ];
    for (name, edit) in cases {
        let s = setup(&format!("unsaid-reviewers-{name}"), BASE);
        s.edit_run(edit);
        refused_only(&s.gate(), "reviews");
        assert!(s.hub().posted.is_empty(), "{name}");
    }
}

#[test]
fn reviewers_changed_in_the_app_change_only_later_runs() {
    // Two runs of one project, before and after a reviewer was swapped and one added: each is held
    // to the reviewers its own `reviewers` step names, by whatever names it has them.
    let s = setup("reviewers-changed", BASE);
    let mut later = good_run();
    later.steps = vec![
        run_reviewers(&["reviewer-1", "reviewer-2", "reviewer-3"]),
        review(1, "reviewer-1", "approve", HEAD),
        review(1, "reviewer-2", "approve", HEAD),
        merge_answer(Some(PHONE), "Merge"),
    ];
    let earlier = s.gate();
    assert_eq!(earlier.decision, Verdict::Allow, "{:?}", earlier.reasons);
    s.set_run(later);
    refused_only(&s.gate(), "reviews");
    s.edit_run(|run| {
        run.steps
            .insert(3, review(1, "reviewer-3", "approve", HEAD))
    });
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
}

#[test]
fn a_merge_answer_holds_for_a_base_the_apps_would_show_otherwise() {
    // The web app renders the body as Markdown and the phone drops `__` and backticks, so these
    // would show as `main`; even asked and answered for exactly that base, it holds.
    for base in ["`main`", "_main_", "ma__in", "**main**", "main_", "a/_b_"] {
        let s = setup("merge-markdown-base", BASE);
        s.hub().pull.as_mut().unwrap().base = base.into();
        s.edit_run(|run| {
            let data = &mut run.steps.last_mut().unwrap().request["data"];
            data["base"] = json!(base);
            data["body"] = json!(format!("Merge o/r#7 into {base} at {HEAD}"));
        });
        refused_only(&s.gate(), "merge");
        assert!(s.hub().posted.is_empty(), "{base}");
    }
    // A plain `_` between letters shows as written.
    let s = setup("merge-underscore-base", BASE);
    s.hub().pull.as_mut().unwrap().base = "release_1".into();
    s.edit_run(|run| {
        let data = &mut run.steps.last_mut().unwrap().request["data"];
        data["base"] = json!("release_1");
        data["body"] = json!(format!("Merge o/r#7 into release_1 at {HEAD}"));
    });
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
}

#[test]
fn a_merge_answer_holds_only_for_the_base_it_named() {
    // The owner answered Merge into "base"; the PR has since been retargeted.
    let s = setup("merge-retargeted", BASE);
    s.hub().pull.as_mut().unwrap().base = "release".into();
    refused_only(&s.gate(), "merge");
    assert!(s.hub().posted.is_empty());
    // Asked again for the base it merges into now, the owner's Merge carries it.
    let s = setup("merge-new-base", BASE);
    s.hub().pull.as_mut().unwrap().base = "release".into();
    s.edit_run(|run| {
        let data = &mut run.steps.last_mut().unwrap().request["data"];
        data["base"] = json!("release");
        data["body"] = json!(format!("Merge o/r#7 into release at {HEAD}"));
    });
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert_eq!(s.hub().posted.len(), 1);
}

#[test]
fn the_merge_approval_failing_alone_refuses() {
    let cases: [Case<Run>; 13] = [
        ("unanswered", |run| {
            run.steps.pop();
        }),
        ("held", |run| {
            *run.steps.last_mut().unwrap() = merge_answer(Some(PHONE), "Hold")
        }),
        ("other-head", |run| {
            run.steps.last_mut().unwrap().request["data"]["head"] = json!(OTHER);
        }),
        ("other-pr", |run| {
            run.steps.last_mut().unwrap().request["data"]["pr"] = json!("o/r#8");
        }),
        ("not-merge", |run| {
            run.steps.last_mut().unwrap().request["kind"] = json!("ship");
        }),
        // The body is what the owner saw: it must name exactly this PR and head, and nothing more.
        ("other-body", |run| {
            run.steps.last_mut().unwrap().request["data"]["body"] =
                json!(format!("Merge o/r#8 into base at {HEAD}"));
        }),
        ("wrapped-body", |run| {
            run.steps.last_mut().unwrap().request["data"]["body"] =
                json!(format!("**Merge o/r#7 into base at {HEAD}**"));
        }),
        ("no-body", |run| {
            let data = &mut run.steps.last_mut().unwrap().request["data"];
            data.as_object_mut().unwrap().remove("body");
        }),
        // The base it was asked for: a question naming none, or one the body doesn't show,
        // holds, as one for a PR since retargeted does (below).
        ("no-base", |run| {
            let data = &mut run.steps.last_mut().unwrap().request["data"];
            data.as_object_mut().unwrap().remove("base");
            data["body"] = json!(format!("Merge o/r#7 at {HEAD}"));
        }),
        ("body-without-base", |run| {
            run.steps.last_mut().unwrap().request["data"]["body"] =
                json!(format!("Merge o/r#7 at {HEAD}"));
        }),
        ("other-base-in-data", |run| {
            run.steps.last_mut().unwrap().request["data"]["base"] = json!("main");
        }),
        ("other-base-in-body", |run| {
            run.steps.last_mut().unwrap().request["data"]["body"] =
                json!(format!("Merge o/r#7 into main at {HEAD}"));
        }),
        // Only the step named for the head is the merge question, whatever another one asks.
        ("review-named", |run| {
            let mut asked = run.steps.pop().unwrap();
            asked.name = "review/1/glm".into();
            run.steps.retain(|step| step.name != "review/1/glm");
            run.steps.push(asked);
            run.steps.push(review(2, "glm", "approve", HEAD));
            run.steps.push(review(2, "kimi", "approve", HEAD));
        }),
    ];
    for (name, edit) in cases {
        let s = setup(&format!("merge-{name}"), BASE);
        s.edit_run(edit);
        refused_only(&s.gate(), "merge");
        assert!(s.hub().posted.is_empty(), "{name}");
    }
}

#[test]
fn a_merge_answer_counts_only_from_a_confirmed_session() {
    for (name, session) in [
        ("no-session", None),
        ("unknown", Some("session-laptop")),
        ("empty", Some("")),
    ] {
        let s = setup(&format!("session-{name}"), BASE);
        s.edit_run(|run| *run.steps.last_mut().unwrap() = merge_answer(session, "Merge"));
        let reply = s.gate();
        refused_only(&reply, "merge");
        assert!(s.hub().posted.is_empty());
    }
    // A name in the answer's own value isn't a session; only the recorded field counts.
    let s = setup("session-named", BASE);
    s.edit_run(|run| {
        let step = run.steps.last_mut().unwrap();
        step.result = json!({"choice": "Merge", "answeredBy": PHONE, "session": PHONE});
    });
    refused_only(&s.gate(), "merge");
}

const ALLOW_MERGE: &str = r#"permit (principal == Loop::Agent::"ticket", action == Loop::Action::"merge", resource in Loop::Repo::"o/r");"#;

/// The merge question asked again about the same head, as the run's `n`th asking.
fn asked_again(n: u64, session: Option<&str>, choice: &str) -> Step {
    let mut step = merge_answer(session, choice);
    step.name = format!("merge/{HEAD}/{n}");
    step
}

#[test]
fn a_merge_from_an_unlisted_device_says_so_and_counts_once_a_listed_one_answers_the_next_asking() {
    let s = setup("unlisted", BASE);
    s.edit_run(|run| {
        *run.steps.last_mut().unwrap() = merge_answer(Some("session-browser"), "Merge");
    });
    // Each asking an unlisted device answers is refused, and told apart.
    for next in [2, 3] {
        let reply = s.gate();
        refused_only(&reply, "merge");
        assert!(reply.unlisted_device);
        assert_eq!(
            serde_json::to_value(&reply).unwrap()["unlisted_device"],
            json!(true)
        );
        s.edit_run(|run| {
            run.steps
                .push(asked_again(next, Some("session-browser"), "Merge"));
        });
    }
    assert!(s.gate().unlisted_device);
    assert!(s.hub().posted.is_empty());
    s.edit_run(|run| run.steps.push(asked_again(4, Some(PHONE), "Merge")));
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert!(!reply.unlisted_device);
    let sent = serde_json::to_value(&reply).unwrap();
    assert_eq!(sent.get("unlisted_device"), None);
    assert_eq!(s.hub().posted.len(), 1);
}

#[test]
fn only_the_newest_asking_counts() {
    // The first asking has the owner's Merge in each: nothing newer that isn't one passes.
    let cases: [Case<Run>; 6] = [
        ("held", |run| {
            run.steps.push(asked_again(2, Some(PHONE), "Hold"))
        }),
        ("unlisted", |run| {
            run.steps
                .push(asked_again(2, Some("session-browser"), "Merge"));
        }),
        ("open", |run| {
            let mut open = asked_again(2, Some(PHONE), "Merge");
            open.status = "running".into();
            open.result = Value::Null;
            run.steps.push(open);
        }),
        ("other-head-shown", |run| {
            let mut other = asked_again(2, Some(PHONE), "Merge");
            other.request["data"]["head"] = json!(OTHER);
            run.steps.push(other);
        }),
        ("other-kind", |run| {
            let mut other = asked_again(2, Some(PHONE), "Merge");
            other.request["kind"] = json!("refused");
            run.steps.push(other);
        }),
        // Listed in any order, the greatest number is the newest.
        ("out-of-order", |run| {
            run.steps.insert(0, asked_again(3, Some(PHONE), "Hold"));
            run.steps.push(asked_again(2, Some(PHONE), "Merge"));
        }),
    ];
    for (name, edit) in cases {
        for (policy, beside) in [(BASE.to_owned(), ""), (ALLOW_MERGE.to_owned(), "-permit")] {
            let s = setup(&format!("newest-{name}{beside}"), &policy);
            s.edit_run(edit);
            let reply = s.gate();
            refused_only(&reply, "merge");
            assert_eq!(reply.unlisted_device, name == "unlisted", "{name}");
            assert!(s.hub().posted.is_empty(), "{name}");
        }
    }
    // Another head's asking is no asking of this one.
    let s = setup("newest-other-head", BASE);
    s.edit_run(|run| {
        let mut other = merge_answer(Some(PHONE), "Hold");
        other.name = format!("merge/{OTHER}/2");
        run.steps.push(other);
    });
    assert_eq!(s.gate().decision, Verdict::Allow);
    // One under this head's name that is no asking refuses the run.
    let s = setup("newest-odd", BASE);
    s.edit_run(|run| {
        let mut odd = merge_answer(Some(PHONE), "Merge");
        odd.name = format!("merge/{HEAD}/02");
        run.steps.push(odd);
    });
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.reasons[0].contains("whose asking isn't a number"));
    assert!(s.hub().posted.is_empty());
}

#[test]
fn an_asking_that_comes_before_the_post_refuses() {
    let s = setup("newer-before-post", BASE);
    let studio = s.studio.clone();
    s.on_run_reread(move || {
        let mut runs = studio.0.lock().unwrap();
        let run = runs.get_mut("run-1").unwrap();
        run.steps.push(asked_again(2, Some(PHONE), "Merge"));
    });
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.reasons[0].contains("merge question changed before posting"));
    assert!(s.hub().posted.is_empty());
}

#[test]
fn a_refusal_is_the_devices_only_when_nothing_else_stops_it() {
    let others: [Case<Run>; 5] = [
        ("no-session", |run| {
            *run.steps.last_mut().unwrap() = merge_answer(None, "Merge");
        }),
        ("held", |run| {
            *run.steps.last_mut().unwrap() = merge_answer(Some(PHONE), "Hold");
        }),
        ("unasked", |run| {
            run.steps.pop();
        }),
        ("other-body", |run| {
            let step = run.steps.last_mut().unwrap();
            step.request["data"]["body"] = json!("Merge");
        }),
        ("unreviewed", |run| {
            run.steps[0] = review(1, "glm", "changes", HEAD);
        }),
    ];
    for (name, edit) in others {
        let s = setup(&format!("not-the-device-{name}"), BASE);
        s.edit_run(|run| {
            *run.steps.last_mut().unwrap() = merge_answer(Some("session-browser"), "Merge");
            edit(run);
        });
        let reply = s.gate();
        assert_eq!(reply.decision, Verdict::Deny, "{name}");
        assert!(!reply.unlisted_device, "{name}");
    }
    // Beside a forbid that a listed device's answer wouldn't lift, the owner gets that refusal.
    let s = setup("not-the-device-forbid", BASE);
    let forbid = r#"{"op":"forbid","policy":"forbid (principal, action == Loop::Action::\"merge\", resource) when { context.run_id == \"run-1\" };","reason":"stop run-1"}"#;
    let added = s.warden.handle(forbid.as_bytes(), None, 1);
    assert_eq!(added.decision, Verdict::Allow);
    s.edit_run(|run| {
        *run.steps.last_mut().unwrap() = merge_answer(Some("session-browser"), "Merge");
    });
    let reply = s.gate();
    refused_only(&reply, "merge");
    assert!(!reply.unlisted_device);
    // Beside a failing check, or a head that moved, the device isn't all that stops it.
    let s = setup("not-the-device-checks", BASE);
    s.edit_run(|run| {
        *run.steps.last_mut().unwrap() = merge_answer(Some("session-browser"), "Merge");
    });
    s.hub().checks[0].passed = false;
    assert!(!s.gate().unlisted_device);
    s.hub().checks[0].passed = true;
    s.hub().pull = Some(pull(OTHER));
    assert!(!s.gate().unlisted_device);
}

#[test]
fn an_answer_to_an_earlier_asking_never_counts() {
    // The question was asked again under its name; the answer read beside it is the earlier
    // asking's, or names none.
    for (name, answered) in [
        ("earlier", Some("asking-1")),
        ("none", None),
        ("blank", Some("")),
    ] {
        let s = setup(&format!("stale-merge-{name}"), BASE);
        s.edit_run(|run| {
            let step = run.steps.last_mut().unwrap();
            match answered {
                Some(asking) => step.result["asking"] = json!(asking),
                None => drop(step.result.as_object_mut().unwrap().remove("asking")),
            }
        });
        refused_only(&s.gate(), "merge");
        assert!(s.hub().posted.is_empty(), "{name}");

        let s = setup(&format!("stale-permit-{name}"), BASE);
        s.edit_run(|run| {
            let mut step = permit_question(WIDEN, Some(PHONE), "Permit");
            match answered {
                Some(asking) => step.result["asking"] = json!(asking),
                None => drop(step.result.as_object_mut().unwrap().remove("asking")),
            }
            run.steps.push(step);
        });
        let version = s.warden.policy_version();
        let reply = s.warden.handle(
            br#"{"op":"permit","run":"run-1","question":"widen"}"#,
            None,
            1,
        );
        assert_eq!(reply.decision, Verdict::Deny, "{name}");
        assert_eq!(s.warden.policy_version(), version, "{name}");
    }
    // A question that closed before V3 Studio named askings has none to match.
    let s = setup("stale-merge-unnamed-question", BASE);
    s.edit_run(|run| run.steps.last_mut().unwrap().asking = None);
    refused_only(&s.gate(), "merge");
}

#[test]
fn a_moved_head_between_check_and_post_refuses() {
    let s = setup("moved", BASE);
    // The first read decides; the one right before posting finds a new head.
    s.hub().moves_to = Some((1, pull(OTHER)));
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains(&format!("moved to {OTHER}")),
        "{:?}",
        reply.reasons
    );
    assert!(s.hub().posted.is_empty());
    let records = s.records();
    assert_eq!(records.len(), 2);
    assert_eq!(records[0]["decision"], "allow");
    assert_eq!(records[1]["decision"], "deny");
    assert_eq!(records[1]["op"], "gate");
    assert!(
        records[1]["reasons"][1]
            .as_str()
            .unwrap()
            .contains("record 1's decision wasn't carried out")
    );

    let s = setup("closed-before-post", BASE);
    let mut closed = pull(HEAD);
    closed.open = false;
    s.hub().moves_to = Some((1, closed));
    assert_eq!(s.gate().decision, Verdict::Deny);
    assert!(s.hub().posted.is_empty());
}

#[test]
fn a_new_answer_between_check_and_post_refuses() {
    for (name, choice) in [
        ("answered-again", "Hold"),
        ("asked-again", ""),
        ("asked-and-answered-again", "Merge"),
    ] {
        let s = setup(name, BASE);
        let studio = s.studio.clone();
        let choice = choice.to_owned();
        s.on_run_reread(move || {
            let mut runs = studio.0.lock().unwrap();
            let merge = format!("merge/{HEAD}");
            let step = runs
                .get_mut("run-1")
                .unwrap()
                .steps
                .iter_mut()
                .find(|step| step.name == merge)
                .unwrap();
            if choice.is_empty() {
                step.status = "running".into();
                step.result = Value::Null;
            } else {
                step.result["choice"] = json!(choice);
            }
            // The same answer, given to a new asking of the question.
            if choice == "Merge" {
                step.asking = Some("asking-3".into());
                step.result["asking"] = json!("asking-3");
            }
        });
        let reply = s.gate();
        assert_eq!(reply.decision, Verdict::Deny, "{name}");
        assert!(
            reply.reasons[0].contains("merge question changed before posting"),
            "{name}: {reply:?}"
        );
        assert!(s.hub().posted.is_empty(), "{name}");
    }
}

#[test]
fn a_new_base_or_review_between_check_and_post_refuses() {
    let s = setup("rebased-before-post", BASE);
    let mut moved = pull(HEAD);
    moved.base = "release".into();
    s.hub().moves_to = Some((1, moved));
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("base changed from base to release"),
        "{reply:?}"
    );
    assert!(s.hub().posted.is_empty());

    let s = setup("reviewed-before-post", BASE);
    let studio = s.studio.clone();
    s.on_run_reread(move || {
        let mut runs = studio.0.lock().unwrap();
        let run = runs.get_mut("run-1").unwrap();
        run.steps.push(review(2, "glm", "approve", HEAD));
        run.steps.push(review(2, "kimi", "changes", HEAD));
    });
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("reviews or merge question changed"),
        "{reply:?}"
    );
    assert!(s.hub().posted.is_empty());
    assert_eq!(s.records().len(), 2);
}

#[test]
fn a_pr_change_during_the_runs_reread_is_seen_before_posting() {
    // The run is read again before the PR's last read, so what changes on the PR meanwhile
    // still stops the post.
    let changes: [Case<PullRequest>; 3] = [
        ("rebased-during-reread", |pr| pr.base = "release".into()),
        ("moved-during-reread", |pr| pr.head = OTHER.into()),
        ("closed-during-reread", |pr| pr.open = false),
    ];
    for (name, change) in changes {
        let s = setup(name, BASE);
        let github = s.github.clone();
        s.on_run_reread(move || {
            let mut hub = github.0.lock().unwrap();
            change(hub.pull.as_mut().unwrap());
        });
        let reply = s.gate();
        assert_eq!(reply.decision, Verdict::Deny, "{name}");
        assert!(
            reply.reasons[0].contains("before posting"),
            "{name}: {reply:?}"
        );
        assert!(s.hub().posted.is_empty(), "{name}");
        assert_eq!(s.hub().reads, 2, "{name}");
        assert_eq!(s.records().len(), 2, "{name}");
    }
}

#[test]
fn a_failed_post_or_read_refuses_and_is_recorded() {
    let s = setup("post-fails", BASE);
    s.hub().fail_post = true;
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.reasons[0].contains("posting failed"));
    // A post's answer can be lost after it landed, so the record doesn't claim it didn't.
    assert!(
        reply.reasons[1].contains("may not have been carried out"),
        "{reply:?}"
    );
    assert_eq!(s.records().len(), 2);

    let s = setup("unreachable", BASE);
    s.hub().unreachable = true;
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("connection refused"),
        "{:?}",
        reply.reasons
    );
    assert_eq!(s.records().len(), 1);

    let s = setup("no-run", BASE);
    s.studio.0.lock().unwrap().clear();
    assert_eq!(s.gate().decision, Verdict::Deny);
}

#[test]
fn a_repo_outside_the_config_is_refused() {
    let s = setup("repo", BASE);
    // Nor is a served repo named in another case: a policy naming it in lower case wouldn't
    // match it.
    for pr in ["o/x#7", "O/r#7", "o/R#7"] {
        let line = format!(r#"{{"op":"gate","run":"run-1","pr":"{pr}","head":"{HEAD}"}}"#);
        let reply = s.warden.handle(line.as_bytes(), None, 1);
        assert_eq!(reply.decision, Verdict::Deny, "{pr}");
        assert!(
            reply.reasons[0].contains("isn't a repo the gate serves"),
            "{pr}"
        );
    }
    assert!(s.hub().posted.is_empty());
}

#[test]
fn a_permit_passes_without_an_answer_and_a_forbid_beats_an_answer() {
    let s = setup(
        "permit-merges",
        r#"permit (principal == Loop::Agent::"ticket", action == Loop::Action::"merge", resource in Loop::Repo::"o/r");"#,
    );
    s.edit_run(|run| {
        run.steps.pop();
    });
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert!(reply.reasons[3].contains("permit base.cedar#0"));
    // The owner's "Hold" beats a standing permit.
    s.edit_run(|run| run.steps.push(merge_answer(Some(PHONE), "Hold")));
    refused_only(&s.gate(), "merge");
    // So does the question asked again, which drops the "Hold": it stands without a "Merge".
    s.edit_run(|run| {
        let step = run.steps.last_mut().unwrap();
        step.status = "running".into();
        step.result = Value::Null;
    });
    let reply = s.gate();
    refused_only(&reply, "merge");
    assert!(
        reply.reasons[3].contains("stands without the owner's Merge"),
        "{:?}",
        reply.reasons
    );
    // And an answer from a session that isn't confirmed.
    s.edit_run(|run| *run.steps.last_mut().unwrap() = merge_answer(Some("session-other"), "Merge"));
    refused_only(&s.gate(), "merge");
    // And anything else asked under the name, which drops the "Hold" all the same, even
    // answered "Merge".
    let others: [Case<Step>; 6] = [
        ("other-kind", |step| step.request["kind"] = json!("check")),
        ("other-body", |step| {
            step.request["data"]["body"] = json!("Merge")
        }),
        ("other-head", |step| {
            step.request["data"]["head"] = json!(OTHER)
        }),
        ("other-pr", |step| {
            step.request["data"]["pr"] = json!("o/r#8")
        }),
        ("not-asked", |step| step.kind = "agent".into()),
        // Answered before the side table, with its wait closed: no request was kept.
        ("no-request", |step| step.request = Value::Null),
    ];
    for (name, change) in others {
        s.edit_run(|run| {
            let mut step = merge_answer(Some(PHONE), "Merge");
            change(&mut step);
            *run.steps.last_mut().unwrap() = step;
        });
        let reply = s.gate();
        refused_only(&reply, "merge");
        assert!(
            reply.reasons[3].contains("isn't the merge question"),
            "{name}: {:?}",
            reply.reasons
        );
    }

    let s = setup("forbid-wins", BASE);
    let forbid = r#"{"op":"forbid","policy":"forbid (principal, action == Loop::Action::\"merge\", resource) when { context.run_id == \"run-1\" };","reason":"stop run-1"}"#;
    assert_eq!(
        s.warden.handle(forbid.as_bytes(), None, 1).decision,
        Verdict::Allow
    );
    let reply = s.gate();
    refused_only(&reply, "merge");
    assert!(
        reply.reasons[3].contains("forbid forbid-"),
        "{:?}",
        reply.reasons
    );
}

#[test]
fn a_check_cant_claim_the_owner_answered() {
    let s = setup("check-merge", BASE);
    let check = br#"{"op":"check","run":"run-1","principal":"ticket","action":"merge","resource":{"type":"PullRequest","id":"o/r#7","repo":"o/r"}}"#;
    let reply = s.warden.handle(check, None, 1);
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(reply.reasons[0].contains("merging needs the owner"));
}

#[test]
fn gate_and_permit_share_one_rate_across_connections() {
    let s = setup("rate", BASE);
    s.hub().pull = Some(pull(OTHER));
    let mut over = 0;
    for _ in 0..12 {
        let reply = s.gate();
        if reply.reasons[0].contains("over the warden's rate") {
            over += 1;
        }
    }
    assert_eq!(over, 2);
    let permit = br#"{"op":"permit","run":"run-1","question":"widen"}"#;
    assert!(s.warden.handle(permit, None, 1).reasons[0].contains("over the warden's rate"));
}

#[test]
fn a_gate_sent_while_another_is_under_way_is_refused_not_queued() {
    let s = setup("busy", BASE);
    let (started, on_start) = mpsc::channel();
    let (go, on_go) = mpsc::channel();
    s.hub().pause = Some((started, on_go));
    std::thread::scope(|scope| {
        let first = scope.spawn(|| s.gate());
        on_start.recv().unwrap();
        let second = s.gate();
        assert_eq!(second.decision, Verdict::Deny);
        assert!(second.reasons[0].contains("under way"), "{second:?}");
        // Local requests go on meanwhile.
        let forbid = br#"{"op":"forbid","policy":"forbid (principal, action == Loop::Action::\"comment\", resource);","reason":"quiet"}"#;
        assert_eq!(s.warden.handle(forbid, None, 2).decision, Verdict::Allow);
        go.send(()).unwrap();
        assert_eq!(first.join().unwrap().decision, Verdict::Allow);
    });
}

#[test]
fn a_gate_sent_while_a_permit_is_under_way_is_refused() {
    let s = setup("busy-permit", BASE);
    s.edit_run(|run| {
        run.steps
            .push(permit_question(WIDEN, Some(PHONE), "Permit"))
    });
    let (started, on_start) = mpsc::channel();
    let (go, on_go) = mpsc::channel();
    s.studio.1.lock().unwrap().pause = Some((started, on_go));
    std::thread::scope(|scope| {
        let permit = br#"{"op":"permit","run":"run-1","question":"widen"}"#;
        let first = scope.spawn(|| s.warden.handle(permit, None, 1));
        on_start.recv().unwrap();
        let second = s.gate();
        // Let the permit go before asserting, so a failure can't leave it waiting.
        go.send(()).unwrap();
        assert_eq!(second.decision, Verdict::Deny);
        assert!(second.reasons[0].contains("under way"), "{second:?}");
        let first = first.join().unwrap();
        assert_eq!(first.decision, Verdict::Allow, "{:?}", first.reasons);
    });
    assert_eq!(s.gate().decision, Verdict::Allow);
}

const WIDEN: &str = r#"@reason("the owner lets ticket comment") permit (principal == Loop::Agent::"ticket", action == Loop::Action::"comment", resource in Loop::Repo::"o/r");"#;
const COMMENT: &[u8] = br#"{"op":"check","run":"run-1","principal":"ticket","action":"comment","resource":{"type":"PullRequest","id":"o/r#7","repo":"o/r"}}"#;

fn permit_question(policy: &str, session: Option<&str>, choice: &str) -> Step {
    let mut answer = json!({"choice": choice});
    if let Some(session) = session {
        answer["answeredBySession"] = json!(session);
    }
    question(
        "widen",
        "permit",
        json!({"policy": policy, "body": cedar_block(policy)}),
        answer,
    )
}

#[test]
fn an_answered_permit_question_adds_its_policy() {
    let s = setup("permit", BASE);
    s.edit_run(|run| {
        run.steps
            .push(permit_question(WIDEN, Some(PHONE), "Permit"))
    });
    assert_eq!(s.warden.handle(COMMENT, None, 1).decision, Verdict::Deny);
    let version = s.warden.policy_version();
    let reply = s.warden.handle(
        br#"{"op":"permit","run":"run-1","question":"widen"}"#,
        None,
        2,
    );
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert_ne!(reply.policy_version, version);
    assert!(reply.reasons[0].contains(PHONE));
    let allowed = s.warden.handle(COMMENT, None, 3);
    assert_eq!(allowed.decision, Verdict::Allow);
    assert_eq!(
        allowed.reasons[0]
            .split(':')
            .next()
            .unwrap()
            .split('#')
            .count(),
        2
    );
    let saved: Vec<_> = std::fs::read_dir(s.dir.join("policies"))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| n.starts_with("permit-"))
        .collect();
    assert_eq!(saved.len(), 1);
    let record = &s.records()[1];
    assert_eq!(record["op"], "permit");
    assert_eq!(record["subject"], format!("{}#0", saved[0]));
    assert!(record["inputs"]["policy"].is_string());

    // It lasts across a restart: the warden started again still allows what it permits.
    let dir = s.dir.clone();
    drop(s.warden);
    let warden = load(&dir, &s.github, &s.studio);
    assert_eq!(warden.recover_forbids(4).unwrap(), 0);
    assert_eq!(warden.handle(COMMENT, None, 5).decision, Verdict::Allow);

    // A forbid still wins over it, and lasts across a restart too.
    let forbid = br#"{"op":"forbid","policy":"forbid (principal, action == Loop::Action::\"comment\", resource);","reason":"quiet"}"#;
    assert_eq!(warden.handle(forbid, None, 6).decision, Verdict::Allow);
    assert_eq!(warden.handle(COMMENT, None, 7).decision, Verdict::Deny);
    drop(warden);
    let warden = load(&dir, &s.github, &s.studio);
    assert_eq!(warden.recover_forbids(8).unwrap(), 0);
    assert_eq!(warden.handle(COMMENT, None, 9).decision, Verdict::Deny);
}

#[test]
fn a_permit_question_is_refused_unless_the_owner_approved_a_valid_permit() {
    // A permit of valid Cedar padded one byte past the limit: refused for its length before
    // it's parsed.
    let long = format!("{WIDEN}{}", " ".repeat(MAX_PERMIT + 1 - WIDEN.len()));
    // What the owner is shown is the body, so only the policy shown exactly is consent.
    let blanket = "permit (principal, action, resource);";
    let shown = |policy: &str, body: String| {
        question(
            "widen",
            "permit",
            json!({"policy": policy, "body": body}),
            json!({"choice": "Permit", "answeredBySession": PHONE}),
        )
    };
    let cases: [(&str, Step); 19] = [
        ("other-body", shown(blanket, cedar_block(WIDEN))),
        // The phone drops `**` and `__` even in the block: it would show another repo.
        (
            "underscores",
            permit_question(&WIDEN.replace("o/r", "o/r__"), Some(PHONE), "Permit"),
        ),
        (
            "asterisks",
            permit_question(&WIDEN.replace("o/r", "o/r**"), Some(PHONE), "Permit"),
        ),
        (
            "wrapped-body",
            shown(
                WIDEN,
                format!("Let ticket comment:\n\n{}", cedar_block(WIDEN)),
            ),
        ),
        ("unfenced-body", shown(WIDEN, WIDEN.to_owned())),
        ("no-body", {
            let mut step = permit_question(WIDEN, Some(PHONE), "Permit");
            step.request["data"].as_object_mut().unwrap().remove("body");
            step
        }),
        (
            "backtick",
            permit_question(
                r#"@reason("`ticket` comments") permit (principal == Loop::Agent::"ticket", action == Loop::Action::"comment", resource in Loop::Repo::"o/r");"#,
                Some(PHONE),
                "Permit",
            ),
        ),
        // Bidi controls in an annotation or a comment can reorder what the owner reads.
        (
            "bidi-annotation",
            permit_question(
                &WIDEN.replace("the owner", "the \u{202e}owner"),
                Some(PHONE),
                "Permit",
            ),
        ),
        (
            "bidi-comment",
            permit_question(
                &format!("{WIDEN} // \u{2066}note\u{2069}"),
                Some(PHONE),
                "Permit",
            ),
        ),
        ("no-session", permit_question(WIDEN, None, "Permit")),
        ("long", permit_question(&long, Some(PHONE), "Permit")),
        (
            "unknown",
            permit_question(WIDEN, Some("session-laptop"), "Permit"),
        ),
        ("declined", permit_question(WIDEN, Some(PHONE), "Decline")),
        (
            "forbid",
            permit_question(
                "forbid (principal, action, resource);",
                Some(PHONE),
                "Permit",
            ),
        ),
        (
            "two",
            permit_question(&format!("{WIDEN}\n{WIDEN}"), Some(PHONE), "Permit"),
        ),
        (
            "schema",
            permit_question(
                r#"permit (principal, action == Loop::Action::"delete_repo", resource);"#,
                Some(PHONE),
                "Permit",
            ),
        ),
        (
            "garbage",
            permit_question("permit (", Some(PHONE), "Permit"),
        ),
        (
            "not-permit-kind",
            question(
                "widen",
                "merge",
                json!({"policy": WIDEN, "body": cedar_block(WIDEN)}),
                json!({"choice": "Permit", "answeredBySession": PHONE}),
            ),
        ),
        (
            "no-policy",
            question(
                "widen",
                "permit",
                json!({"text": WIDEN}),
                json!({"choice": "Permit", "answeredBySession": PHONE}),
            ),
        ),
    ];
    for (name, step) in cases {
        let s = setup(&format!("permit-{name}"), BASE);
        s.edit_run(|run| run.steps.push(step));
        let version = s.warden.policy_version();
        let reply = s.warden.handle(
            br#"{"op":"permit","run":"run-1","question":"widen"}"#,
            None,
            1,
        );
        assert_eq!(reply.decision, Verdict::Deny, "{name}");
        assert!(reply.seq.is_some(), "{name}");
        let expected = match name {
            "long" => "longer than 52428 bytes",
            "backtick" | "underscores" | "asterisks" | "bidi-annotation" | "bidi-comment" => {
                "holds a backtick, `**`, `__` or something other than printable ASCII"
            }
            "other-body" | "wrapped-body" | "unfenced-body" | "no-body" => {
                "isn't exactly its policy in a cedar block"
            }
            _ => "",
        };
        assert!(reply.reasons[0].contains(expected), "{name}: {reply:?}");
        assert_eq!(s.warden.policy_version(), version, "{name}");
        assert_eq!(s.warden.handle(COMMENT, None, 2).decision, Verdict::Deny);
        assert_eq!(
            std::fs::read_dir(s.dir.join("policies")).unwrap().count(),
            1,
            "{name}"
        );
    }
    let s = setup("permit-no-question", BASE);
    let reply = s.warden.handle(
        br#"{"op":"permit","run":"run-1","question":"widen"}"#,
        None,
        1,
    );
    assert!(reply.reasons[0].contains("has no question"));
}

#[test]
fn a_permit_saved_without_its_record_is_taken_back_out_at_start() {
    let s = setup("permit-recover", BASE);
    let source = WIDEN;
    let policies = Policies::load(&s.dir.join("policies")).unwrap();
    let pending = policies.prepare_permit(source).unwrap();
    policies.save(&pending).unwrap();
    drop(s.warden);
    let warden = load(&s.dir, &s.github, &s.studio);
    assert_eq!(warden.handle(COMMENT, None, 1).decision, Verdict::Allow);
    assert_eq!(warden.recover_forbids(2).unwrap(), 1);
    assert_eq!(warden.handle(COMMENT, None, 3).decision, Verdict::Deny);
    assert_eq!(
        std::fs::read_dir(s.dir.join("policies")).unwrap().count(),
        1
    );
    let records = records(&s.dir);
    let recover = records.iter().find(|r| r["op"] == "recover").unwrap();
    assert_eq!(recover["decision"], "deny");
    assert_eq!(warden.recover_forbids(4).unwrap(), 0);
}

/// The test's own user, which the warden runs as here: like root, it may hold over the socket.
fn own(dir: &Path) -> Option<Peer> {
    Some(Peer {
        uid: std::fs::metadata(dir).unwrap().uid(),
        gid: 0,
        pid: 1,
    })
}

/// A user that is neither root nor the warden's own, as a session's would be.
fn stranger(dir: &Path) -> Option<Peer> {
    let uid = own(dir).unwrap().uid;
    Some(Peer {
        uid: if uid == 4242 { 4243 } else { 4242 },
        gid: 0,
        pid: 1,
    })
}

/// An answered question of `kind` named `name`, whose data is `data`.
fn asked(name: &str, kind: &str, data: Value, choice: &str, session: Option<&str>) -> Step {
    let mut answer = json!({"choice": choice, "answeredAt": "1970-01-01T00:02:00.000Z"});
    if let Some(session) = session {
        answer["answeredBySession"] = json!(session);
    }
    let mut step = question(name, kind, data, answer);
    step.request["choices"] = json!(["Hold", "Release", "Cancel"]);
    step
}

fn hold_question(name: &str) -> Step {
    asked(
        name,
        "hold",
        json!({"pr": "o/r#7", "body": "Hold o/r#7"}),
        "Hold",
        Some(PHONE),
    )
}

fn release_question(name: &str, hold: &str) -> Step {
    asked(
        name,
        "release",
        json!({"pr": "o/r#7", "hold": hold, "body": format!("Release hold {hold} on o/r#7")}),
        "Release",
        Some(PHONE),
    )
}

impl Setup {
    fn ask(&self, request: Value, peer: Option<Peer>) -> Reply {
        self.warden
            .handle(request.to_string().as_bytes(), peer, 100)
    }

    fn add_step(&self, step: Step) {
        self.edit_run(|run| run.steps.push(step));
    }

    /// Holds o/r#7 over the socket as the warden's own user, and returns the hold's number.
    fn hold(&self) -> u64 {
        let reply = self.ask(
            json!({"op": "hold", "pr": "o/r#7", "reason": "not yet"}),
            own(&self.dir),
        );
        assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
        reply.seq.unwrap()
    }

    fn held(&self) -> Vec<u64> {
        let reply = self.ask(json!({"op": "holds", "pr": "o/r#7"}), None);
        reply.holds.unwrap().iter().map(|hold| hold.hold).collect()
    }

    /// How a release question names o/r#7's hold `hold`: its number and code, as `holds` says.
    fn hold_name(&self, hold: u64) -> String {
        let reply = self.ask(json!({"op": "holds", "pr": "o/r#7"}), None);
        let holds = reply.holds.unwrap();
        holds.iter().find(|h| h.hold == hold).unwrap().name()
    }
}

#[test]
fn a_hold_the_owner_answered_holds_the_gate_until_they_release_it() {
    let s = setup("hold-answered", BASE);
    s.add_step(hold_question("hold/1"));
    let reply = s.ask(
        json!({"op": "hold", "run": "run-1", "question": "hold/1"}),
        None,
    );
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let hold = reply.seq.unwrap();
    assert!(reply.reasons[0].contains(PHONE), "{reply:?}");
    let name = s.hold_name(hold);

    let refused = s.gate();
    refused_only(&refused, "checks");
    assert!(
        refused.reasons[1].contains(&format!("the owner holds the PR: hold {name} since 1970-01-01T00:01:40Z (held by the owner from session {PHONE}")),
        "{refused:?}"
    );
    assert!(s.hub().posted.is_empty());
    assert_eq!(s.held(), [hold]);
    let all = s.ask(json!({"op": "holds"}), None).holds.unwrap();
    assert_eq!((all.len(), all[0].pr.as_str()), (1, "o/r#7"));

    s.add_step(release_question("release/1", &name));
    let reply = s.ask(
        json!({"op": "release", "run": "run-1", "question": "release/1"}),
        None,
    );
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    assert!(s.held().is_empty());
    assert_eq!(s.gate().decision, Verdict::Allow);
    assert_eq!(s.hub().posted.len(), 1);

    // Every hold and release is in the log, with who set it.
    let records = s.records();
    let changes: Vec<_> = records
        .iter()
        .filter(|r| r["hold"].is_object())
        .map(|r| (r["op"].clone(), r["hold"].clone(), r["step"].clone()))
        .collect();
    assert_eq!(
        changes,
        [
            (
                json!("hold"),
                json!({"pr": "o/r#7", "code": name[name.len() - 12..]}),
                json!("hold/1")
            ),
            (
                json!("release"),
                json!({"pr": "o/r#7", "releases": hold}),
                json!("release/1")
            ),
        ]
    );
}

#[test]
fn a_session_cant_clear_a_hold() {
    let s = setup("hold-session", BASE);
    let hold = s.hold();
    // Not over the socket, as anyone but root or the warden's own user.
    for peer in [None, stranger(&s.dir)] {
        let reply = s.ask(json!({"op": "release", "pr": "o/r#7", "hold": hold}), peer);
        assert_eq!(reply.decision, Verdict::Deny, "{peer:?}");
        let reply = s.ask(json!({"op": "hold", "pr": "o/r#7", "reason": "mine"}), peer);
        assert_eq!(reply.decision, Verdict::Deny, "{peer:?}");
    }
    // Nor by an answer that isn't the owner's release of that hold, by its number and code.
    let name = s.hold_name(hold);
    let body = format!("Release hold {name} on o/r#7");
    let data = json!({"pr": "o/r#7", "hold": name, "body": body});
    let mut cases: Vec<(&str, Step)> = vec![
        (
            "unconfirmed",
            asked(
                "r1",
                "release",
                data.clone(),
                "Release",
                Some("session-laptop"),
            ),
        ),
        (
            "no-session",
            asked("r2", "release", data.clone(), "Release", None),
        ),
        (
            "held",
            asked("r3", "release", data.clone(), "Hold", Some(PHONE)),
        ),
        (
            "kind",
            asked("r4", "merge", data.clone(), "Release", Some(PHONE)),
        ),
        (
            "body",
            asked(
                "r5",
                "release",
                json!({"pr": "o/r#7", "hold": name, "body": "Release o/r#7"}),
                "Release",
                Some(PHONE),
            ),
        ),
        (
            "other-pr",
            asked(
                "r6",
                "release",
                json!({"pr": "o/r#8", "hold": name, "body": format!("Release hold {name} on o/r#8")}),
                "Release",
                Some(PHONE),
            ),
        ),
        (
            "other-hold",
            asked(
                "r7",
                "release",
                json!({"pr": "o/r#7", "hold": format!("{}-{}", hold + 1, &name[name.len() - 12..]), "body": format!("Release hold {}-{} on o/r#7", hold + 1, &name[name.len() - 12..])}),
                "Release",
                Some(PHONE),
            ),
        ),
        (
            "markdown",
            asked(
                "r8",
                "release",
                json!({"pr": "o/r#7", "hold": name, "body": format!("**{body}**")}),
                "Release",
                Some(PHONE),
            ),
        ),
    ];
    // Asked before the hold was set, a question can only guess its code, or name its number.
    for (question, guess) in [
        ("r9", format!("{hold}-000000000000")),
        ("r10", hold.to_string()),
        ("r11", format!("0{name}")),
    ] {
        cases.push(("guessed", release_question(question, &guess)));
    }
    let mut numbered = release_question("r12", &name);
    numbered.request["data"]["hold"] = json!(hold);
    cases.push(("by-number", numbered));
    let mut open = release_question("r13", &name);
    open.status = "running".into();
    cases.push(("unanswered", open));
    for (name, step) in cases {
        let question = step.name.clone();
        s.add_step(step);
        let reply = s.ask(
            json!({"op": "release", "run": "run-1", "question": question}),
            None,
        );
        assert_eq!(reply.decision, Verdict::Deny, "{name}: {:?}", reply.reasons);
        assert_eq!(s.held(), [hold], "{name}");
    }
    let reply = s.ask(
        json!({"op": "release", "run": "run-1", "question": "missing"}),
        None,
    );
    assert_eq!(reply.decision, Verdict::Deny);
    refused_only(&s.gate(), "checks");
    assert!(s.hub().posted.is_empty());
}

#[test]
fn a_hold_question_must_show_what_it_holds() {
    let s = setup("hold-shown", BASE);
    let cases = [
        asked(
            "h1",
            "hold",
            json!({"pr": "o/r#7", "body": "Hold o/r#8"}),
            "Hold",
            Some(PHONE),
        ),
        asked(
            "h2",
            "hold",
            json!({"pr": "o/r#7", "body": "**Hold** o/r#7"}),
            "Hold",
            Some(PHONE),
        ),
        asked(
            "h3",
            "hold",
            json!({"pr": "o/r#7", "body": "Hold o/r#7"}),
            "Hold",
            Some("session-laptop"),
        ),
        asked(
            "h4",
            "hold",
            json!({"pr": "o/r#7", "body": "Hold o/r#7"}),
            "Release",
            Some(PHONE),
        ),
        asked(
            "h5",
            "hold",
            json!({"pr": "x/y#7", "body": "Hold x/y#7"}),
            "Hold",
            Some(PHONE),
        ),
        asked(
            "h6",
            "hold",
            json!({"body": "Hold o/r#7"}),
            "Hold",
            Some(PHONE),
        ),
    ];
    for step in cases {
        let question = step.name.clone();
        s.add_step(step);
        let reply = s.ask(
            json!({"op": "hold", "run": "run-1", "question": question}),
            None,
        );
        assert_eq!(
            reply.decision,
            Verdict::Deny,
            "{question}: {:?}",
            reply.reasons
        );
    }
    assert!(s.held().is_empty());
    // A PR whose name the phone would show as `o/ab#7` can't be held from the apps, only from
    // the command line.
    s.add_step(asked(
        "h7",
        "hold",
        json!({"pr": "o/a__b#7", "body": "Hold o/a__b#7"}),
        "Hold",
        Some(PHONE),
    ));
    let reply = s.ask(
        json!({"op": "hold", "run": "run-1", "question": "h7"}),
        None,
    );
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("from the command line"),
        "{:?}",
        reply.reasons
    );
    assert!(s.held().is_empty());
    // Over the socket too, only a repo the gate serves; in any case, as GitHub's names are.
    let reply = s.ask(
        json!({"op": "hold", "pr": "x/y#7", "reason": "r"}),
        own(&s.dir),
    );
    assert_eq!(reply.decision, Verdict::Deny);
    let reply = s.ask(
        json!({"op": "hold", "pr": "O/R#7", "reason": "r"}),
        own(&s.dir),
    );
    assert_eq!(reply.decision, Verdict::Allow);
    assert_eq!(s.held(), [reply.seq.unwrap()]);
    refused_only(&s.gate(), "checks");
}

#[test]
fn an_answer_sets_or_releases_once() {
    let s = setup("hold-once", BASE);
    s.add_step(hold_question("hold/1"));
    let hold = json!({"op": "hold", "run": "run-1", "question": "hold/1"});
    let first = s.ask(hold.clone(), None).seq.unwrap();
    s.add_step(release_question("release/1", &s.hold_name(first)));
    let release = json!({"op": "release", "run": "run-1", "question": "release/1"});
    assert_eq!(s.ask(release.clone(), None).decision, Verdict::Allow);
    // The same answer again can't hold the PR the owner released.
    let again = s.ask(hold, None);
    assert_eq!(again.decision, Verdict::Deny);
    assert!(again.reasons[0].contains("counts only once"), "{again:?}");
    assert!(s.held().is_empty());
    assert_eq!(s.gate().decision, Verdict::Allow);
    assert_eq!(s.ask(release, None).decision, Verdict::Deny);
}

#[test]
fn an_answer_to_an_earlier_asking_sets_and_releases_no_hold() {
    let s = setup("hold-asking", BASE);
    // The question was asked again since the answer: the answer names the earlier asking, or none.
    let reasked = |mut step: Step, answered: Option<&str>| {
        step.asking = Some("asking-3".into());
        let answer = step.result.as_object_mut().unwrap();
        answer.remove("asking");
        if let Some(asking) = answered {
            answer.insert("asking".into(), json!(asking));
        }
        step
    };
    let hold = json!({"op": "hold", "run": "run-1", "question": "hold/1"});
    for answered in [Some(ASKING), None] {
        s.edit_run(|run| run.steps.retain(|step| step.name != "hold/1"));
        s.add_step(reasked(hold_question("hold/1"), answered));
        let reply = s.ask(hold.clone(), None);
        assert_eq!(reply.decision, Verdict::Deny, "{answered:?}");
        assert!(
            reply.reasons[0].contains("doesn't name the asking"),
            "{reply:?}"
        );
        assert!(s.held().is_empty());
    }
    // A refused answer doesn't use the question up: the answer to the asking it reads counts.
    s.edit_run(|run| run.steps.retain(|step| step.name != "hold/1"));
    s.add_step(reasked(hold_question("hold/1"), Some("asking-3")));
    let held = s.ask(hold, None);
    assert_eq!(held.decision, Verdict::Allow, "{:?}", held.reasons);
    let held = held.seq.unwrap();

    let name = s.hold_name(held);
    let release = json!({"op": "release", "run": "run-1", "question": "release/1"});
    for answered in [Some(ASKING), None] {
        s.edit_run(|run| run.steps.retain(|step| step.name != "release/1"));
        s.add_step(reasked(release_question("release/1", &name), answered));
        let reply = s.ask(release.clone(), None);
        assert_eq!(reply.decision, Verdict::Deny, "{answered:?}");
        assert!(
            reply.reasons[0].contains("doesn't name the asking"),
            "{reply:?}"
        );
        assert_eq!(s.held(), [held]);
    }
    assert_eq!(s.gate().decision, Verdict::Deny);
    assert!(s.hub().posted.is_empty());
}

#[test]
fn holds_survive_a_restart() {
    let s = setup("hold-restart", BASE);
    s.add_step(hold_question("hold/1"));
    let hold = s
        .ask(
            json!({"op": "hold", "run": "run-1", "question": "hold/1"}),
            None,
        )
        .seq
        .unwrap();
    let name = s.hold_name(hold);
    let Setup {
        dir,
        warden,
        github,
        studio,
    } = s;
    drop(warden);
    let s = Setup {
        warden: Arc::new(load(&dir, &github, &studio)),
        dir,
        github,
        studio,
    };
    assert_eq!(s.held(), [hold]);
    // Its code is read back from its record's line, so a release question asked before the
    // restart still names it.
    assert_eq!(s.hold_name(hold), name);
    refused_only(&s.gate(), "checks");
    // The answer that set it still counts only once.
    let again = s.ask(
        json!({"op": "hold", "run": "run-1", "question": "hold/1"}),
        None,
    );
    assert_eq!(again.decision, Verdict::Deny);
    let reply = s.ask(
        json!({"op": "release", "pr": "o/r#7", "hold": hold}),
        own(&s.dir),
    );
    assert_eq!(reply.decision, Verdict::Allow, "{:?}", reply.reasons);
    let Setup {
        dir,
        warden,
        github,
        studio,
    } = s;
    drop(warden);
    let s = Setup {
        warden: Arc::new(load(&dir, &github, &studio)),
        dir,
        github,
        studio,
    };
    assert!(s.held().is_empty());
    assert_eq!(s.gate().decision, Verdict::Allow);
}

#[test]
fn a_hold_set_while_the_run_is_read_again_stops_the_post() {
    let s = setup("hold-during-reread", BASE);
    let warden = Arc::clone(&s.warden);
    let peer = own(&s.dir);
    s.on_run_reread(move || {
        let line = br#"{"op":"hold","pr":"o/r#7","reason":"wait"}"#;
        assert_eq!(warden.handle(line, peer, 100).decision, Verdict::Allow);
    });
    let reply = s.gate();
    assert_eq!(reply.decision, Verdict::Deny);
    assert!(
        reply.reasons[0].contains("the owner holds the PR")
            && reply.reasons[0].contains("before posting"),
        "{reply:?}"
    );
    assert!(s.hub().posted.is_empty());
    // The decision, the hold, and the refusal of that decision.
    let ops: Vec<_> = s.records().iter().map(|r| r["op"].clone()).collect();
    assert_eq!(ops, [json!("gate"), json!("hold"), json!("gate")]);
}

#[test]
fn a_hold_sent_while_the_gate_posts_waits_for_the_post() {
    let s = setup("hold-during-post", BASE);
    let (started, on_started) = mpsc::channel();
    let (go, on_go) = mpsc::channel();
    let github = s.github.clone();
    let pause = Mutex::new(Some((started, on_go)));
    // The PR's last read, under the holds, waits to be let go.
    s.on_run_reread(move || github.0.lock().unwrap().pause = pause.lock().unwrap().take());
    let s = &s;
    std::thread::scope(|scope| {
        let gate = scope.spawn(|| s.gate());
        on_started.recv().unwrap();
        let (done, on_done) = mpsc::channel();
        let hold = scope.spawn(move || {
            let reply = s.ask(
                json!({"op": "hold", "pr": "o/r#7", "reason": "late"}),
                own(&s.dir),
            );
            done.send(()).unwrap();
            reply
        });
        // The hold waits while the gate posts.
        assert!(
            on_done
                .recv_timeout(std::time::Duration::from_millis(300))
                .is_err()
        );
        go.send(()).unwrap();
        let gated = gate.join().unwrap();
        let held = hold.join().unwrap();
        assert_eq!(gated.decision, Verdict::Allow, "{:?}", gated.reasons);
        assert_eq!(held.decision, Verdict::Allow, "{:?}", held.reasons);
        assert!(held.seq > gated.seq);
    });
    assert_eq!(s.hub().posted.len(), 1);
    // It takes effect after: the next gate is held.
    refused_only(&s.gate(), "checks");
}

#[test]
fn settings_shows_the_gate_and_counts_the_confirmed_sessions() {
    let s = setup("settings", BASE);
    let reply = s.warden.handle(br#"{"op":"settings"}"#, None, 1);
    assert_eq!(reply.decision, Verdict::Allow);
    let text = serde_json::to_string(&reply).unwrap();
    assert!(!text.contains(PHONE), "a session id is shown: {text}");
    let shown: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        shown["settings"]["gate"],
        json!({
            "reviewers": 2,
            "repos": {"o/r": {"required_checks": ["Lint"]}},
            "confirmed_sessions": 1,
        })
    );
    // Spending isn't configured on this warden.
    assert_eq!(shown["settings"]["daily_floors"], Value::Null);
    // It reads neither GitHub nor V3 Studio.
    assert_eq!(s.hub().reads, 0);
}
