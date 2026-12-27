#![no_main]

//! A gate request line, and a V3 Studio answer read as the gate's merge question. No step read
//! under that name, however it's made, lets the gate pass without a confirmed session's merge
//! answer for that head, with or without a permit.

use std::collections::{BTreeMap, BTreeSet};

use libfuzzer_sys::fuzz_target;
use loop_warden::gate::{Facts, decide};
use loop_warden::policy::MergePolicy;
use loop_warden::pulls::{CheckResult, PullRequest};
use loop_warden::request::{Gate, PrRef, Request, is_commit_id, parse_request};
use loop_warden::runs::{Run, Step, parse_step};
use serde_json::{Value, json};

const HEAD: &str = "1111111111111111111111111111111111111111";

fuzz_target!(|data: &[u8]| {
    if let Ok(Request::Gate(gate)) = parse_request(data) {
        assert!(PrRef::parse(&gate.pr).is_ok());
        assert!(is_commit_id(&gate.head));
        assert!(!gate.run.is_empty());
    }
    let Ok(value) = serde_json::from_slice::<Value>(data) else {
        return;
    };
    let Ok(read) = parse_step(&value, "run-1", &format!("merge/{HEAD}")) else {
        return;
    };
    let project = Step {
        name: "project".into(),
        kind: "step".into(),
        status: "completed".into(),
        result: json!({"reviewers": [{"name": "glm"}]}),
        request: Value::Null,
        asking: None,
    };
    let review = Step {
        name: "review/1/glm".into(),
        kind: "agent".into(),
        status: "completed".into(),
        result: json!({"verdict": "approve", "head": HEAD}),
        request: Value::Null,
        asking: None,
    };
    let run = Run {
        run_id: "run-1".into(),
        workflow: read.workflow,
        steps: vec![project, review, read.step],
    };
    let gate = Gate {
        run: "run-1".into(),
        pr: "o/r#7".into(),
        head: HEAD.into(),
    };
    let facts = Facts {
        pull: PullRequest {
            head: HEAD.into(),
            open: true,
            base: "main".into(),
        },
        required: BTreeMap::from([("A".to_owned(), None)]),
        checks: vec![CheckResult {
            name: "A".into(),
            passed: true,
            state: String::new(),
            app: None,
        }],
        app: None,
        holds: Vec::new(),
        run,
        reviewers: 1,
        confirmed: BTreeSet::from(["phone".to_owned()]),
    };
    let answered = facts.run.steps.iter().any(|s| {
        s.kind == "ask"
            && s.status == "completed"
            && s.request["kind"] == "merge"
            && s.request["data"]["pr"] == "o/r#7"
            && s.request["data"]["head"] == HEAD
            && s.request["data"]["base"] == "main"
            && s.request["data"]["body"] == format!("Merge o/r#7 into main at {HEAD}")
            && s.result["choice"] == "Merge"
            && s.result["answeredBySession"] == "phone"
            && s.asking
                .as_deref()
                .is_some_and(|asking| s.result["asking"] == asking)
    });
    let decision = decide(&gate, &facts, |_| MergePolicy::NoPermit);
    if decision.allow {
        assert!(answered, "{:?}", decision.reasons);
    }
    // The step was read under the merge question's name: whatever it holds, short of that
    // question answered `Merge` from a confirmed session, holds the merge even beside a permit.
    let permitted = decide(&gate, &facts, |_| MergePolicy::Permitted(vec!["p".into()]));
    if permitted.allow {
        assert!(answered, "{:?}", permitted.reasons);
    }
    let forbidden = decide(&gate, &facts, |_| MergePolicy::Forbidden(vec!["f".into()]));
    assert!(!forbidden.allow);
});
