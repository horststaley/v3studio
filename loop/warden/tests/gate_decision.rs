//! Property tests over the gate's decision, against a model written from the ticket's four
//! conditions.

use std::collections::BTreeSet;

use loop_warden::gate::{Facts, decide};
use loop_warden::holds::Hold;
use loop_warden::policy::MergePolicy;
use loop_warden::pulls::{CheckResult, PullRequest};
use loop_warden::request::Gate;
use loop_warden::runs::{Run, Step};
use proptest::prelude::*;
use serde_json::{Value, json};

const HEADS: [&str; 2] = [
    "1111111111111111111111111111111111111111",
    "2222222222222222222222222222222222222222",
];
const CHECKS: [&str; 3] = ["A", "B", "loop/gate"];
/// The warden's GitHub App, which the branch's rules require `loop/gate` from.
const GATE_APP: u64 = 99;
const REVIEWERS: [&str; 3] = ["glm", "kimi", "x"];
const SESSIONS: [Option<&str>; 3] = [None, Some("phone"), Some("laptop")];
const PRS: [&str; 2] = ["o/r#7", "o/r#8"];

#[derive(Debug, Clone)]
enum Kind {
    Review {
        round: u64,
        who: usize,
        agent: bool,
        done: bool,
        approve: bool,
        head: usize,
    },
    Merge {
        session: usize,
        merge: bool,
        pr: usize,
        head: usize,
        done: bool,
        kind_merge: bool,
    },
}

fn kind() -> impl Strategy<Value = Kind> {
    prop_oneof![
        (
            1u64..4,
            0..3usize,
            any::<bool>(),
            any::<bool>(),
            any::<bool>(),
            0..2usize
        )
            .prop_map(|(round, who, agent, done, approve, head)| Kind::Review {
                round,
                who,
                agent,
                done,
                approve,
                head
            }),
        (
            0..3usize,
            any::<bool>(),
            0..2usize,
            0..2usize,
            any::<bool>(),
            any::<bool>()
        )
            .prop_map(|(session, merge, pr, head, done, kind_merge)| Kind::Merge {
                session,
                merge,
                pr,
                head,
                done,
                kind_merge
            }),
    ]
}

fn step(kind: &Kind) -> Step {
    match *kind {
        Kind::Review {
            round,
            who,
            agent,
            done,
            approve,
            head,
        } => Step {
            name: format!("review/{round}/{}", REVIEWERS[who]),
            kind: if agent { "agent" } else { "ask" }.into(),
            status: if done { "completed" } else { "running" }.into(),
            result: json!({"verdict": if approve { "approve" } else { "changes" }, "head": HEADS[head]}),
            request: Value::Null,
            asking: None,
        },
        Kind::Merge {
            session,
            merge,
            pr,
            head,
            done,
            kind_merge,
        } => {
            let mut result =
                json!({"choice": if merge { "Merge" } else { "Hold" }, "asking": "asking-1"});
            if let Some(session) = SESSIONS[session] {
                result["answeredBySession"] = json!(session);
            }
            Step {
                // Named for the head it asks about, as the workflow asks it.
                name: format!("merge/{}", HEADS[head]),
                kind: "ask".into(),
                status: if done { "completed" } else { "running" }.into(),
                result: if done { result } else { Value::Null },
                request: json!({
                    "kind": if kind_merge { "merge" } else { "ship" },
                    "data": {
                        "pr": PRS[pr],
                        "base": "main",
                        "head": HEADS[head],
                        "body": format!("Merge {} into main at {}", PRS[pr], HEADS[head]),
                    },
                }),
                asking: Some("asking-1".into()),
            }
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum Policy {
    Permitted,
    Forbidden,
    NoPermit,
    Errored,
}

fn policy() -> impl Strategy<Value = Policy> {
    prop_oneof![
        Just(Policy::Permitted),
        Just(Policy::Forbidden),
        Just(Policy::NoPermit),
        Just(Policy::Errored)
    ]
}

fn cedar(policy: Policy) -> MergePolicy {
    match policy {
        Policy::Permitted => MergePolicy::Permitted(vec!["permit p".into()]),
        Policy::Forbidden => MergePolicy::Forbidden(vec!["forbid f".into()]),
        Policy::NoPermit => MergePolicy::NoPermit,
        Policy::Errored => MergePolicy::Errored(vec!["policy error".into()]),
    }
}

#[derive(Debug, Clone)]
struct Case {
    head: usize,
    open: bool,
    held: bool,
    required: Vec<usize>,
    checks: Vec<(usize, bool)>,
    steps: Vec<Kind>,
    /// The reviewers the run's `reviewers` step names; none for a run without that step.
    had: Option<Vec<usize>>,
    /// How many reviewers the config asks for at least.
    fewest: usize,
    confirmed: Vec<usize>,
    /// What Cedar says when the owner didn't answer, and when they did.
    policy: (Policy, Policy),
}

/// A case where all four hold, by an answer or by a permit, then changed in up to three ways,
/// so allows and the refusals next to them both come up often.
fn near_case() -> impl Strategy<Value = Case> {
    (
        any::<bool>(),
        proptest::collection::vec((0..21u8, kind(), 0..3usize), 0..4),
    )
        .prop_map(|(by_permit, changes)| {
            let review = |who| Kind::Review {
                round: 1,
                who,
                agent: true,
                done: true,
                approve: true,
                head: 0,
            };
            let mut case = Case {
                head: 0,
                open: true,
                held: false,
                required: vec![0, 2],
                checks: vec![(0, true), (1, false)],
                steps: vec![review(0), review(1)],
                had: Some(vec![0, 1]),
                fewest: 2,
                confirmed: vec![1],
                policy: (Policy::NoPermit, Policy::NoPermit),
            };
            if by_permit {
                case.policy = (Policy::Permitted, Policy::Permitted);
            } else {
                case.steps.push(Kind::Merge {
                    session: 1,
                    merge: true,
                    pr: 0,
                    head: 0,
                    done: true,
                    kind_merge: true,
                });
            }
            for (change, kind, n) in changes {
                let last = case.steps.len().saturating_sub(1);
                match change {
                    0 => case.head = 1,
                    1 => case.open = false,
                    2 => case.held = true,
                    3 => case.required.push(n),
                    4 => case.required.clear(),
                    5 => case.checks.push((n, false)),
                    6 => case.checks.retain(|c| c.0 != n),
                    7 => case.steps.push(kind),
                    8 => {
                        if !case.steps.is_empty() {
                            case.steps.remove(n.min(last));
                        }
                    }
                    9 => {
                        if let Some(step) = case.steps.get_mut(n.min(last)) {
                            *step = kind;
                        }
                    }
                    10 => case.confirmed.clear(),
                    11 => case.confirmed = vec![2],
                    12 => case.policy.0 = Policy::Forbidden,
                    13 => case.policy = (Policy::Errored, Policy::Errored),
                    14 => case.policy.1 = Policy::Forbidden,
                    15 => case.policy = (Policy::NoPermit, Policy::NoPermit),
                    16 => case.policy.0 = Policy::Permitted,
                    17 => case.had = None,
                    18 => case.had.get_or_insert_default().push(n),
                    19 => case.had.get_or_insert_default().retain(|&i| i != n),
                    20 => case.fewest = n + 1,
                    _ => case.required.retain(|&i| i != 2),
                }
            }
            case
        })
}

fn case() -> impl Strategy<Value = Case> {
    prop_oneof![random_case(), near_case()]
}

fn random_case() -> impl Strategy<Value = Case> {
    (
        0..2usize,
        any::<bool>(),
        any::<bool>(),
        proptest::collection::vec(0..3usize, 0..3),
        proptest::collection::vec((0..3usize, any::<bool>()), 0..5),
        proptest::collection::vec(kind(), 0..7),
        (
            proptest::option::of(proptest::collection::vec(0..3usize, 0..4)),
            1..4usize,
        ),
        proptest::collection::vec(1..3usize, 0..2),
        (policy(), policy()),
    )
        .prop_map(
            |(head, open, held, required, checks, steps, (had, fewest), confirmed, policy)| Case {
                head,
                open,
                held,
                required,
                checks,
                steps,
                had,
                fewest,
                confirmed,
                policy,
            },
        )
}

/// The run's `reviewers` step, naming those it had.
fn run_reviewers(case: &Case) -> Option<Step> {
    let had = case.had.as_ref()?;
    let names: Vec<&str> = had.iter().map(|&i| REVIEWERS[i]).collect();
    Some(Step {
        name: "reviewers".into(),
        kind: "step".into(),
        status: "completed".into(),
        result: json!(names),
        request: Value::Null,
        asking: None,
    })
}

fn facts(case: &Case) -> Facts {
    let holds = match case.held {
        true => vec![Hold {
            hold: 3,
            code: "0123456789ab".into(),
            pr: PRS[0].into(),
            time: 0,
            why: "held by the owner".into(),
        }],
        false => Vec::new(),
    };
    Facts {
        pull: PullRequest {
            head: HEADS[case.head].to_owned(),
            open: case.open,
            base: "main".into(),
        },
        required: case
            .required
            .iter()
            // The gate's own status, required as it must be: from the warden's App.
            .map(|&i| (CHECKS[i].to_owned(), (i == 2).then_some(GATE_APP)))
            .collect(),
        checks: case
            .checks
            .iter()
            .map(|&(i, passed)| CheckResult {
                name: CHECKS[i].to_owned(),
                passed,
                state: String::new(),
                app: None,
            })
            .collect(),
        app: Some(GATE_APP),
        holds,
        run: Run {
            run_id: "run-1".into(),
            workflow: "ticket".into(),
            steps: run_reviewers(case)
                .into_iter()
                .chain(case.steps.iter().map(step))
                .collect(),
        },
        reviewers: case.fewest,
        confirmed: case
            .confirmed
            .iter()
            .map(|&i| SESSIONS[i].unwrap().to_owned())
            .collect(),
    }
}

fn gate() -> Gate {
    Gate {
        run: "run-1".into(),
        pr: PRS[0].into(),
        head: HEADS[0].into(),
    }
}

/// The ticket's four conditions, written out again apart from the code.
fn model(case: &Case) -> bool {
    let head_ok = case.open && case.head == 0;
    let required: BTreeSet<usize> = case.required.iter().copied().filter(|&i| i != 2).collect();
    // A ruleset on the base must require the gate's own status, from the warden's App.
    let checks_ok = !case.held
        && case.required.contains(&2)
        && !required.is_empty()
        && required.iter().all(|r| {
            case.checks.iter().any(|(i, _)| i == r)
                && case.checks.iter().filter(|(i, _)| i == r).all(|(_, p)| *p)
        });
    let reviews: Vec<_> = case
        .steps
        .iter()
        .filter_map(|k| match k {
            Kind::Review {
                round,
                who,
                agent,
                done,
                approve,
                head,
            } => Some((*round, *who, *agent && *done && *approve && *head == 0)),
            Kind::Merge { .. } => None,
        })
        .collect();
    let had: Option<BTreeSet<usize>> = case.had.as_ref().map(|had| had.iter().copied().collect());
    let reviews_ok = match (had, reviews.iter().map(|r| r.0).max()) {
        (Some(had), Some(latest)) => {
            let round: Vec<_> = reviews.iter().filter(|r| r.0 == latest).collect();
            had.len() >= case.fewest
                && had.iter().all(|who| round.iter().any(|r| r.1 == *who))
                && round.iter().all(|r| r.2)
        }
        _ => false,
    };
    let confirmed = |s: usize| s != 0 && case.confirmed.contains(&s);
    let (mut approved, mut refused) = (false, false);
    for k in &case.steps {
        if let Kind::Merge {
            session,
            merge,
            pr,
            head,
            done,
            kind_merge,
        } = *k
            && head == 0
        {
            // Anything under this head's name short of the owner's `Merge` to its merge
            // question holds: a `Hold`, an open question, an answer from a session that isn't
            // confirmed, or another question.
            if kind_merge && pr == 0 && done && confirmed(session) && merge {
                approved = true;
            } else {
                refused = true;
            }
        }
    }
    let merge_ok = !refused
        && match if approved {
            case.policy.1
        } else {
            case.policy.0
        } {
            Policy::Permitted => true,
            Policy::NoPermit => approved,
            Policy::Forbidden | Policy::Errored => false,
        };
    head_ok && checks_ok && reviews_ok && merge_ok
}

fn run(case: &Case) -> loop_warden::gate::Decision {
    let facts = facts(case);
    decide(&gate(), &facts, |answered| {
        cedar(if answered {
            case.policy.1
        } else {
            case.policy.0
        })
    })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(4096))]

    /// The decision is the model's, and says why for each condition.
    #[test]
    fn decides_as_the_four_conditions_say(case in case()) {
        let decision = run(&case);
        prop_assert_eq!(decision.allow, model(&case), "{:?}", decision.reasons);
        prop_assert_eq!(decision.reasons.len(), 4);
        prop_assert_eq!(
            decision.allow,
            decision.reasons.iter().all(|r| r.contains(": holds, "))
        );
    }

    /// Without a permit, only an answer from a confirmed session can allow a merge; and taking
    /// sessions off the list never turns a refusal into an allow, as an answer from a session
    /// that isn't confirmed holds the merge. The second holds for a policy that doesn't read
    /// `owner_answered`.
    #[test]
    fn only_confirmed_sessions_stand_in_for_a_permit(mut case in case()) {
        case.policy.1 = case.policy.0;
        let mut no_permit = case.clone();
        no_permit.policy = (Policy::NoPermit, Policy::NoPermit);
        let mut nobody = no_permit.clone();
        nobody.confirmed.clear();
        prop_assert!(!run(&nobody).allow);
        for i in 0..case.confirmed.len() {
            let mut fewer = case.clone();
            fewer.confirmed.remove(i);
            prop_assert!(!run(&fewer).allow || run(&case).allow);
        }
    }

    /// The device is all that stops a gate only where the same answers, from confirmed sessions,
    /// would pass or be the owner's own no; and no gate that passes says so.
    #[test]
    fn the_device_is_told_apart_only_when_it_is_all_that_stops_the_gate(mut case in case()) {
        case.policy = (Policy::NoPermit, Policy::NoPermit);
        let decision = run(&case);
        if decision.unlisted_device {
            prop_assert!(!decision.allow);
            prop_assert!(decision.reasons[..3].iter().all(|r| r.contains(": holds, ")));
            let held = case.steps.iter().any(|k| matches!(k, Kind::Merge { merge: false, head: 0, .. }));
            case.confirmed = vec![1, 2];
            prop_assert!(run(&case).allow || held, "{:?}", run(&case).reasons);
        }
    }

    /// A forbid or a policy error refuses whatever else holds.
    #[test]
    fn a_forbid_or_error_always_refuses(case in case(), errored in any::<bool>()) {
        let mut forbidden = case;
        let p = if errored { Policy::Errored } else { Policy::Forbidden };
        forbidden.policy = (p, p);
        prop_assert!(!run(&forbidden).allow);
    }

    /// However many reviewers the config asks for, no allow has fewer approving the head, and
    /// asking for more never turns a refusal into an allow.
    #[test]
    fn allows_no_fewer_than_the_config_asks_for(case in case()) {
        if run(&case).allow {
            let approving: BTreeSet<usize> = case
                .steps
                .iter()
                .filter_map(|k| match k {
                    Kind::Review { who, agent: true, done: true, approve: true, head: 0, .. } => {
                        Some(*who)
                    }
                    _ => None,
                })
                .collect();
            prop_assert!(approving.len() >= case.fewest);
        } else {
            let mut more = case;
            more.fewest += 1;
            prop_assert!(!run(&more).allow);
        }
    }

    /// An allow is always for the open PR's current head, with its reviews on that head.
    #[test]
    fn allows_only_the_exact_head(case in case()) {
        if run(&case).allow {
            prop_assert!(case.open && case.head == 0);
        }
    }
}

/// The cases above reach allows of both kinds, or comparing with the model would show little.
#[test]
fn the_cases_reach_every_way_to_allow() {
    use proptest::strategy::ValueTree;
    use proptest::test_runner::TestRunner;
    let mut runner = TestRunner::deterministic();
    let (mut by_answer, mut by_permit, mut total) = (0, 0, 0);
    for _ in 0..20_000 {
        let case = case().new_tree(&mut runner).unwrap().current();
        let decision = run(&case);
        total += 1;
        if decision.allow {
            if decision.reasons[3].contains("the owner answered merge") {
                by_answer += 1;
            } else {
                by_permit += 1;
            }
        }
    }
    assert!(
        by_answer >= 5 && by_permit >= 5,
        "{by_answer} {by_permit} of {total}"
    );
}
