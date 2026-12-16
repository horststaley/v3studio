//! The owner-answer check: an answer counts only when V3 Studio recorded it from one of the
//! owner's confirmed sessions, a list the owner keeps in the warden's config.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::runs::Step;

/// The choice that approves a `merge` question.
pub const MERGE: &str = "Merge";
/// The choice that approves a `permit` question.
pub const PERMIT: &str = "Permit";

/// The body a permit question must show for `policy`: the apps show a question's title, choices
/// and `data.body`, never `data.policy`, so the owner approves only text the body is exactly.
/// Exactly, as the body is Markdown, which can hide text it merely contains. None for a policy
/// with a backtick, which could end the block early.
pub fn permit_body(policy: &str) -> Option<String> {
    (!policy.contains('`')).then(|| format!("```cedar\n{policy}\n```"))
}

/// The body a merge question must show, for the same reason: the PR, the base it merges into,
/// and the head it merges.
pub fn merge_body(pr: &str, base: &str, head: &str) -> String {
    format!("Merge {pr} into {base} at {head}")
}

/// An answer that passed the check, and what its question asked.
#[derive(Debug, Clone, PartialEq)]
pub struct OwnerAnswer<'a> {
    pub choice: &'a str,
    pub session: &'a str,
    /// The question's `data`; null when it had none.
    pub data: &'a Value,
}

/// The answer to `step`, a question of `kind`, if the owner gave it from a confirmed session.
/// Says why not otherwise. What the step's own value says of who answered is never read: V3
/// Studio stamps `answeredBySession` from the answering connection's session, and drops any the
/// sender names.
pub fn owner_answer<'a>(
    step: &'a Step,
    kind: &str,
    confirmed: &BTreeSet<String>,
) -> Result<OwnerAnswer<'a>, String> {
    let name = &step.name;
    if step.kind != "ask" {
        return Err(format!("step {name:?} isn't a question"));
    }
    if step.request["kind"].as_str() != Some(kind) {
        return Err(format!("question {name:?} isn't a {kind} question"));
    }
    if step.status != "completed" {
        return Err(format!("question {name:?} isn't answered"));
    }
    let Some(choice) = step.result["choice"].as_str() else {
        return Err(format!("question {name:?} ended with no answer"));
    };
    let session = match step.result.get("answeredBySession") {
        Some(Value::String(session)) if !session.is_empty() => session,
        _ => {
            return Err(format!(
                "question {name:?} was answered outside the owner's apps (no session)"
            ));
        }
    };
    if !confirmed.contains(session) {
        return Err(format!(
            "question {name:?} was answered from session {session:?}, which isn't one of the owner's confirmed sessions"
        ));
    }
    Ok(OwnerAnswer {
        choice,
        session,
        data: &step.request["data"],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn step(kind: &str, result: Value) -> Step {
        Step {
            name: "q".into(),
            kind: "ask".into(),
            status: "completed".into(),
            result,
            request: json!({"kind": kind, "data": {"x": 1}}),
        }
    }

    #[test]
    fn accepts_only_a_confirmed_sessions_answer() {
        let confirmed = BTreeSet::from(["phone".to_owned()]);
        let answered = step(
            "merge",
            json!({"choice": "Merge", "answeredBySession": "phone"}),
        );
        let answer = owner_answer(&answered, "merge", &confirmed).unwrap();
        assert_eq!((answer.choice, answer.session), ("Merge", "phone"));
        assert_eq!(answer.data, &json!({"x": 1}));

        for result in [
            json!({"choice": "Merge"}),
            json!({"choice": "Merge", "answeredBySession": null}),
            json!({"choice": "Merge", "answeredBySession": ""}),
            json!({"choice": "Merge", "answeredBySession": "laptop"}),
            json!({"choice": "Merge", "answeredBySession": "PHONE"}),
            json!({"choice": "Merge", "answeredBySession": ["phone"]}),
            json!({"withdrawn": {"by": "x"}}),
            Value::Null,
        ] {
            assert!(
                owner_answer(&step("merge", result.clone()), "merge", &confirmed).is_err(),
                "{result}"
            );
        }
        assert!(owner_answer(&answered, "permit", &confirmed).is_err());
        assert!(owner_answer(&answered, "merge", &BTreeSet::new()).is_err());
        let mut running = answered.clone();
        running.status = "running".into();
        assert!(owner_answer(&running, "merge", &confirmed).is_err());
        let mut agent = answered;
        agent.kind = "agent".into();
        assert!(owner_answer(&agent, "merge", &confirmed).is_err());
    }
}
