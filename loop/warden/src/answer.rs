//! The owner-answer check: an answer counts only when V3 Studio recorded it from one of the
//! owner's confirmed sessions, a list the owner keeps in the warden's config.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::runs::Step;
use crate::signed::{self, Signers};

/// The choice that approves a `merge` question.
pub const MERGE: &str = "Merge";
/// The choice that approves a `permit` question.
pub const PERMIT: &str = "Permit";
/// The choice that sets a hold, answering a `hold` question.
pub const HOLD: &str = "Hold";
/// The choice that ends one, answering a `release` question.
pub const RELEASE: &str = "Release";

/// The longest permit policy the warden takes. Its question carries it twice, as `data.policy`
/// and in `data.body`, and JSON escaping at most doubles each copy, so the question's step stays
/// within one step read with a fifth of the read left for the rest of it.
pub const MAX_PERMIT: usize = crate::http::MAX_BODY as usize / 5;

/// The body a permit question must show for `policy`: the apps show a question's title, choices
/// and `data.body`, never `data.policy`, so the owner approves only text the body is exactly.
/// Exactly, as the body is Markdown, which can hide text it merely contains. None for a policy
/// with a backtick, which could end the block early, with `**` or `__`, which the phone's plain
/// text drops even inside the block, or with anything but printable ASCII, tabs and newlines:
/// bidi and other invisible controls, even in a comment or annotation, can reorder or hide what
/// the owner reads.
pub fn permit_body(policy: &str) -> Option<String> {
    let shown = policy
        .bytes()
        .all(|b| b.is_ascii_graphic() || matches!(b, b' ' | b'\t' | b'\n'))
        && !policy.contains('`')
        && !policy.contains("**")
        && !policy.contains("__");
    shown.then(|| format!("```cedar\n{policy}\n```"))
}

/// The body a merge question must show, for the same reason: the PR, the base it merges into,
/// and the head it merges. None when the apps could show it as other text (see `shows_as_written`).
pub fn merge_body(pr: &str, base: &str, head: &str) -> Option<String> {
    let body = format!("Merge {pr} into {base} at {head}");
    shows_as_written(&body).then_some(body)
}

/// Text that both apps show as written: the web app renders a body as Markdown, and the phone
/// drops `**`, `__` and backticks. Letters, digits, spaces, `.`, `/`, `#` and `-` are shown as
/// they are, and so is `_` between two letters or digits; next to anything else it can open or
/// close emphasis. Anything else may be shown as other text, so it's refused.
pub fn shows_as_written(text: &str) -> bool {
    let bytes = text.as_bytes();
    let word = |i: Option<usize>| {
        i.and_then(|i| bytes.get(i))
            .is_some_and(u8::is_ascii_alphanumeric)
    };
    bytes.iter().enumerate().all(|(i, b)| match b {
        b'_' => word(i.checked_sub(1)) && word(Some(i + 1)),
        b => b.is_ascii_alphanumeric() || matches!(b, b' ' | b'.' | b'/' | b'#' | b'-'),
    })
}

/// An answer that passed the check, and what its question asked.
#[derive(Debug, Clone, PartialEq)]
pub struct OwnerAnswer<'a> {
    pub choice: &'a str,
    pub session: &'a str,
    /// The question's `data`; null when it had none.
    pub data: &'a Value,
}

/// Why an answer doesn't count.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotCounted {
    /// It is right in all else, but came from a session that isn't confirmed.
    Unlisted(String),
    Other(String),
}

impl From<NotCounted> for String {
    fn from(why: NotCounted) -> Self {
        match why {
            NotCounted::Unlisted(why) | NotCounted::Other(why) => why,
        }
    }
}

/// The answer to `step`, a question of `kind`, if the owner gave it from a confirmed session to
/// the asking `step.request` is. Says why not otherwise. What the step's own value says of who
/// answered is never read: V3 Studio stamps `answeredBySession` from the answering connection's
/// session, and drops any the sender names. It takes an answer only to the asking the answer
/// names, and stamps that asking on it. A kind that needs a signature gets no answer here, but from
/// `signed_answer`.
pub fn owner_answer<'a>(
    step: &'a Step,
    kind: &str,
    confirmed: &BTreeSet<String>,
) -> Result<OwnerAnswer<'a>, NotCounted> {
    if signed::needed(kind) {
        return Err(NotCounted::Other(format!(
            "a {kind} question's answer counts only with the signature of the owner's phone"
        )));
    }
    confirmed_answer(step, kind, confirmed)
}

/// As `owner_answer`, for a question of `run` of any kind. If the kind needs it, one of the owner's
/// phones must also have signed the answer within the last hour, over all that it was shown. A `No`
/// needs no signature, so the caller must hold the choice to the one that is its Yes.
pub fn signed_answer<'a>(
    step: &'a Step,
    run: &str,
    kind: &str,
    confirmed: &BTreeSet<String>,
    signers: Signers<'_>,
) -> Result<OwnerAnswer<'a>, String> {
    let answer = confirmed_answer(step, kind, confirmed)?;
    if signed::needed(kind) && answer.choice != signed::NO {
        signed::check(step, run, answer.choice, signers)?;
    }
    Ok(answer)
}

fn confirmed_answer<'a>(
    step: &'a Step,
    kind: &str,
    confirmed: &BTreeSet<String>,
) -> Result<OwnerAnswer<'a>, NotCounted> {
    let name = &step.name;
    if step.kind != "ask" {
        return Err(NotCounted::Other(format!("step {name:?} isn't a question")));
    }
    if step.request["kind"].as_str() != Some(kind) {
        return Err(NotCounted::Other(format!(
            "question {name:?} isn't a {kind} question"
        )));
    }
    if step.status != "completed" {
        return Err(NotCounted::Other(format!(
            "question {name:?} isn't answered"
        )));
    }
    let Some(choice) = step.result["choice"].as_str() else {
        return Err(NotCounted::Other(format!(
            "question {name:?} ended with no answer"
        )));
    };
    // An answer to an earlier asking under this name is never this question's.
    match (step.asking.as_deref(), step.result.get("asking")) {
        (Some(asking), Some(Value::String(answered)))
            if !asking.is_empty() && answered == asking => {}
        _ => {
            return Err(NotCounted::Other(format!(
                "question {name:?}'s answer doesn't name the asking it was given for"
            )));
        }
    }
    let session = match step.result.get("answeredBySession") {
        Some(Value::String(session)) if !session.is_empty() => session,
        _ => {
            return Err(NotCounted::Other(format!(
                "question {name:?} was answered outside the owner's apps (no session)"
            )));
        }
    };
    if !confirmed.contains(session) {
        return Err(NotCounted::Unlisted(format!(
            "question {name:?} was answered from session {session:?}, which isn't one of the owner's confirmed sessions"
        )));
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

    fn step(kind: &str, mut result: Value) -> Step {
        if let Some(answer) = result.as_object_mut() {
            answer.entry("asking").or_insert(json!("asking-2"));
        }
        Step {
            name: "q".into(),
            kind: "ask".into(),
            status: "completed".into(),
            result,
            request: json!({"kind": kind, "data": {"x": 1}}),
            asking: Some("asking-2".into()),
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

    #[test]
    fn accepts_only_an_answer_to_the_asking_it_reads() {
        let confirmed = BTreeSet::from(["phone".to_owned()]);
        let answer = json!({"choice": "Merge", "answeredBySession": "phone"});
        assert!(owner_answer(&step("merge", answer.clone()), "merge", &confirmed).is_ok());
        // An answer to an earlier asking, one naming none, and a question with no asking.
        for asking in [
            json!("asking-1"),
            json!(""),
            json!(null),
            json!(["asking-2"]),
        ] {
            let mut stale = answer.clone();
            stale["asking"] = asking.clone();
            assert!(
                owner_answer(&step("merge", stale), "merge", &confirmed).is_err(),
                "{asking}"
            );
        }
        let mut unnamed = step("merge", answer.clone());
        unnamed.result.as_object_mut().unwrap().remove("asking");
        assert!(owner_answer(&unnamed, "merge", &confirmed).is_err());
        for asking in [None, Some(String::new())] {
            let mut old = step("merge", answer.clone());
            old.asking = asking.clone();
            if let Some(asking) = &asking {
                old.result["asking"] = json!(asking);
            }
            assert!(
                owner_answer(&old, "merge", &confirmed).is_err(),
                "{asking:?}"
            );
        }
    }

    #[test]
    fn a_signed_kind_counts_only_with_the_phone_s_signature_and_a_confirmed_session() {
        use crate::signed::tests::{answered, phone, shared, signed_at};
        let confirmed = BTreeSet::from(["phone".to_owned()]);
        let phones = [phone("phone")];
        for example in shared()["examples"].as_array().unwrap() {
            let kind = example["request"]["kind"].as_str().unwrap();
            let run = example["run"].as_str().unwrap();
            let signers = Signers {
                server: example["server"].as_str().unwrap(),
                phones: &phones,
                now: signed_at(example),
            };
            let step = answered(example);
            let answer = signed_answer(&step, run, kind, &confirmed, signers).unwrap();
            assert_eq!(answer.choice, example["choice"].as_str().unwrap());
            // Who doesn't know the phones gets no answer, signed or not.
            assert!(owner_answer(&step, kind, &confirmed).is_err());
            // The signature is one more condition, and takes none of the others away.
            assert!(signed_answer(&step, run, kind, &BTreeSet::new(), signers).is_err());
            let mut stale = step.clone();
            stale.result["asking"] = json!("asking-1");
            assert!(signed_answer(&stale, run, kind, &confirmed, signers).is_err());
            let mut unsigned = step.clone();
            unsigned.result.as_object_mut().unwrap().remove("signature");
            assert!(signed_answer(&unsigned, run, kind, &confirmed, signers).is_err());
            let late = Signers {
                now: signers.now + 3601,
                ..signers
            };
            assert!(signed_answer(&step, run, kind, &confirmed, late).is_err());
            // Only a No counts without one, and only from a confirmed session.
            for choice in ["no", "No ", "", "Yes"] {
                unsigned.result["choice"] = json!(choice);
                assert!(signed_answer(&unsigned, run, kind, &confirmed, signers).is_err());
            }
            unsigned.result["choice"] = json!("No");
            let no = signed_answer(&unsigned, run, kind, &confirmed, signers).unwrap();
            assert_eq!(no.choice, "No");
            assert!(signed_answer(&unsigned, run, kind, &BTreeSet::new(), signers).is_err());
            unsigned.result["choice"] = example["choice"].clone();
            // A question can't say of itself that it needs none: its kind must be the one asked for.
            let mut merge = unsigned;
            merge.request["kind"] = json!("merge");
            assert!(signed_answer(&merge, run, kind, &confirmed, signers).is_err());
        }
    }

    #[test]
    fn other_kinds_are_answered_as_ever_whatever_their_signature() {
        let confirmed = BTreeSet::from(["phone".to_owned()]);
        let signers = Signers {
            server: "garden-server",
            phones: &[],
            now: 0,
        };
        for kind in ["merge", "permit", "hold", "release", "project"] {
            for signature in [None, Some(json!("30")), Some(json!(1))] {
                let mut answered =
                    step(kind, json!({"choice": "Yes", "answeredBySession": "phone"}));
                if let Some(signature) = signature {
                    answered.result["signature"] = signature;
                }
                assert!(owner_answer(&answered, kind, &confirmed).is_ok());
                assert!(signed_answer(&answered, "run-1", kind, &confirmed, signers).is_ok());
            }
        }
    }

    #[test]
    fn takes_only_bodies_the_apps_show_as_written() {
        let head = "0123456789abcdef0123456789abcdef01234567";
        for base in ["main", "release/1.2", "team-a/main", "release_1", "a_b_c"] {
            assert_eq!(
                merge_body("o/r#7", base, head),
                Some(format!("Merge o/r#7 into {base} at {head}")),
                "{base}"
            );
        }
        for base in [
            "_main",
            "main_",
            "a__b",
            "a/_b",
            "`main`",
            "**main**",
            "*main*",
            "~~main~~",
            "[main](x)",
            "<b>main",
            "ma\\in",
            "ma\nin",
            "mäin",
        ] {
            assert_eq!(merge_body("o/r#7", base, head), None, "{base}");
        }
        assert!(permit_body("permit (principal, action, resource);").is_some());
        assert!(permit_body("permit (principal, action, resource);\n\t// ok").is_some());
        for policy in [
            "a `b`",
            "a **b**",
            "a __b__",
            "a \u{202e}b",
            "a \u{2066}b\u{2069}",
            "a \u{200b}b",
            "a\rb",
            "a\u{7f}b",
            "a\u{c}b",
        ] {
            assert_eq!(permit_body(policy), None, "{policy}");
        }
    }
}
