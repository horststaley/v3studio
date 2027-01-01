//! The gate's decision: whether `loop/gate` may go on a head, from what the warden read itself.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::answer::{MERGE, NotCounted, merge_body, owner_answer};
use crate::config::GATE_CONTEXT;
use crate::github::format_utc;
use crate::holds::Hold;
use crate::policy::{MAX_REASON, MergePolicy};
use crate::pulls::{CheckResult, PullRequest, Pulls, Required, require};
use crate::request::{Gate, PrRef, clip};
use crate::runs::{REVIEWERS, Run, Runs, merge_asking, read_run, round_number};

/// Everything the gate decides on, each part read by the warden: the PR, its checks and the
/// required ones from GitHub, the run from V3 Studio, the rest from the owner's config.
#[derive(Debug, Clone)]
pub struct Facts {
    pub pull: PullRequest,
    pub required: Required,
    pub checks: Vec<CheckResult>,
    /// The warden's own App's id, read when the rules require `loop/gate` from an App.
    pub app: Option<u64>,
    /// The owner's holds in force on the PR, from the warden's own state.
    pub holds: Vec<Hold>,
    pub run: Run,
    /// The fewest reviewers a run may merge with, from the owner's config.
    pub reviewers: usize,
    pub confirmed: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub allow: bool,
    /// One line for each of the four conditions, in order, saying whether it held and why.
    pub reasons: Vec<String>,
    /// All that stops it is that the owner's answer came from a session that isn't confirmed.
    pub unlisted_device: bool,
}

/// What `gather` reads from GitHub and V3 Studio.
pub struct Gathered {
    pub pull: PullRequest,
    pub required: Required,
    pub checks: Vec<CheckResult>,
    pub app: Option<u64>,
    pub run: Run,
}

/// Reads what the gate decides on. Any read that fails refuses the gate.
pub fn gather(
    github: &dyn Pulls,
    studio: &dyn Runs,
    pr: &PrRef,
    gate: &Gate,
    configured: &BTreeSet<String>,
) -> Result<Gathered, String> {
    let pull = github
        .pull(pr)
        .map_err(|e| format!("reading the PR from GitHub: {e}"))?;
    let mut required = github
        .required_checks(&pr.repo, &pull.base)
        .map_err(|e| format!("reading {}'s rules from GitHub: {e}", pull.base))?;
    for name in configured {
        require(&mut required, name.clone(), None)?;
    }
    let app = match required.get(GATE_CONTEXT) {
        Some(Some(_)) => Some(
            github
                .app_id()
                .map_err(|e| format!("reading the warden's App from GitHub: {e}"))?,
        ),
        _ => None,
    };
    let checks = github
        .checks(&pr.repo, &gate.head)
        .map_err(|e| format!("reading the head's checks from GitHub: {e}"))?;
    let run = read_run(studio, &gate.run, &gate.head)
        .map_err(|e| format!("reading run {:?} from V3 Studio: {e}", gate.run))?;
    Ok(Gathered {
        pull,
        required,
        checks,
        app,
        run,
    })
}

/// Allows only when all four hold: the head is the open PR's head; a ruleset on the base requires
/// `loop/gate` from the warden's own App, every other required check passed on it, and no hold
/// is set; every reviewer the run had, and no fewer than the config asks for, approved it in the
/// run's latest round; and a permit allows the merge, or the owner answered a merge question for it, with no forbid.
/// `policy` says what Cedar decides, given whether the owner answered.
pub fn decide(gate: &Gate, facts: &Facts, policy: impl FnOnce(bool) -> MergePolicy) -> Decision {
    let merge = merge_allowed(gate, facts, policy);
    let unlisted = matches!(merge, Err(NotCounted::Unlisted(_)));
    let results = [
        head_holds(gate, facts),
        checks_hold(facts),
        reviews_hold(gate, facts),
        merge.map_err(String::from),
    ];
    let allow = results.iter().all(Result::is_ok);
    let unlisted_device = unlisted && results[..3].iter().all(Result::is_ok);
    let reasons = results
        .into_iter()
        .zip(["head", "checks", "reviews", "merge"])
        .map(|(result, what)| match result {
            Ok(why) => clip(&format!("{what}: holds, {why}"), MAX_REASON),
            Err(why) => clip(&format!("{what}: refused, {why}"), MAX_REASON),
        })
        .collect();
    Decision {
        allow,
        reasons,
        unlisted_device,
    }
}

fn head_holds(gate: &Gate, facts: &Facts) -> Result<String, String> {
    if !facts.pull.open {
        return Err("the PR isn't open".into());
    }
    if facts.pull.head != gate.head {
        return Err(format!(
            "the PR's head is {}, not {}",
            facts.pull.head, gate.head
        ));
    }
    Ok(format!("{} is the open PR's head", gate.head))
}

/// Says why the owner's holds keep the PR back: each one's id, when it was set, and how.
pub fn held<'a>(holds: impl IntoIterator<Item = &'a Hold>) -> String {
    let each: Vec<String> = holds
        .into_iter()
        .map(|hold| {
            format!(
                "hold {} since {} ({})",
                hold.name(),
                format_utc(hold.time),
                hold.why
            )
        })
        .collect();
    format!("the owner holds the PR: {}", each.join("; "))
}

fn checks_hold(facts: &Facts) -> Result<String, String> {
    if !facts.holds.is_empty() {
        return Err(held(&facts.holds));
    }
    // Required from any source, or from another App, the gate's own status could be posted by
    // something else, with no gate at all.
    match facts.required.get(GATE_CONTEXT) {
        Some(None) => {
            return Err(format!(
                "the base branch's rules require {GATE_CONTEXT} from any source, so another \
                 status writer could stand in for the gate; require it from the warden's GitHub App"
            ));
        }
        Some(Some(app)) if facts.app != Some(*app) => {
            return Err(format!(
                "the base branch's rules require {GATE_CONTEXT} from app {app}, not the warden's \
                 GitHub App, so that app could stand in for the gate; require it from the warden's"
            ));
        }
        Some(Some(_)) => {}
        // Unrequired, the gate's status binds nothing: what merges needn't wait for it. Classic
        // branch protection may require it, but the warden can't read that, so it holds too.
        None => {
            return Err(format!(
                "no ruleset on the base branch requires {GATE_CONTEXT}, so a merge needn't wait \
                 for the gate; require it in a ruleset, from the warden's GitHub App"
            ));
        }
    }
    let required: Vec<(&String, &Option<u64>)> = facts
        .required
        .iter()
        .filter(|(name, _)| *name != GATE_CONTEXT)
        .collect();
    if required.is_empty() {
        return Err("no check is required, so none can say the head is green".into());
    }
    let mut failing = Vec::new();
    for (name, app) in &required {
        let found: Vec<&CheckResult> = facts.checks.iter().filter(|c| &c.name == *name).collect();
        if found.is_empty() {
            failing.push(format!("{name} hasn't run"));
        } else if let Some(app) = app
            && !found.iter().any(|c| c.app == Some(*app))
        {
            // As the rule says: only that app's run counts, whoever else posts the name.
            failing.push(format!("{name} hasn't run from app {app}"));
        }
        for check in found.into_iter().filter(|c| !c.passed) {
            failing.push(format!("{name} is {}", check.state));
        }
    }
    if !failing.is_empty() {
        return Err(failing.join("; "));
    }
    Ok(format!(
        "{} required checks passed, and no hold",
        required.len()
    ))
}

/// The round and reviewer a step named `review/<round>/<reviewer>` belongs to.
pub fn review_step(name: &str) -> Option<(u64, &str)> {
    let (round, reviewer) = name.strip_prefix("review/")?.split_once('/')?;
    if reviewer.is_empty() {
        return None;
    }
    Some((round_number(round)?, reviewer))
}

/// The reviewers the run had: those its `reviewers` step names, which it journals once from the
/// settings it started with, so a change to them since changes nothing here.
fn run_reviewers(run: &Run) -> Result<BTreeSet<&str>, String> {
    let unnamed = || "the run's reviewers step doesn't name its reviewers".to_owned();
    run.steps
        .iter()
        .find(|step| step.name == REVIEWERS && step.status == "completed")
        .and_then(|step| step.result.as_array())
        .ok_or_else(unnamed)?
        .iter()
        .map(|reviewer| reviewer.as_str().ok_or_else(unnamed))
        .collect()
}

fn reviews_hold(gate: &Gate, facts: &Facts) -> Result<String, String> {
    let reviewers = run_reviewers(&facts.run)?;
    if reviewers.len() < facts.reviewers {
        return Err(format!(
            "the run had {} of the {} reviewers or more the warden's config asks for",
            reviewers.len(),
            facts.reviewers
        ));
    }
    let reviews: Vec<_> = facts
        .run
        .steps
        .iter()
        .filter_map(|step| review_step(&step.name).map(|(round, who)| (round, who, step)))
        .collect();
    let Some(round) = reviews.iter().map(|(round, _, _)| *round).max() else {
        return Err("the run has no review steps".into());
    };
    let latest: Vec<_> = reviews.iter().filter(|(r, _, _)| *r == round).collect();
    let mut problems = Vec::new();
    for reviewer in &reviewers {
        if !latest.iter().any(|(_, who, _)| who == reviewer) {
            problems.push(format!("{reviewer} hasn't reviewed in round {round}"));
        }
    }
    for (_, who, step) in &latest {
        let approves = step.kind == "agent"
            && step.status == "completed"
            && step.result["verdict"] == "approve"
            && step.result["head"].as_str() == Some(gate.head.as_str());
        if !approves {
            problems.push(format!(
                "{who} didn't approve {} in round {round}",
                gate.head
            ));
        }
    }
    if !problems.is_empty() {
        return Err(problems.join("; "));
    }
    Ok(format!(
        "round {round}'s {} reviews approve it",
        latest.len()
    ))
}

fn merge_allowed(
    gate: &Gate,
    facts: &Facts,
    policy: impl FnOnce(bool) -> MergePolicy,
) -> Result<String, NotCounted> {
    let (mut approved, mut refused, mut ignored) = (Vec::new(), Vec::new(), Vec::new());
    // Whether every step ignored is one whose answer came from a session that isn't confirmed.
    let mut unlisted = true;
    for step in &facts.run.steps {
        if merge_asking(&step.name, &gate.head).is_none() {
            continue;
        }
        // Whatever else is asked under the name drops the answer before it, as asking again
        // does: it holds too.
        // The body is what the owner saw, so it must name exactly this PR, the base it merges
        // into now, and this head. A PR retargeted since, or a question naming no base, holds.
        let data = &step.request["data"];
        let base = &facts.pull.base;
        if step.kind != "ask"
            || step.request["kind"] != "merge"
            || data["pr"] != Value::String(gate.pr.clone())
            || data["base"] != Value::String(base.clone())
            || data["head"] != Value::String(gate.head.clone())
            || merge_body(&gate.pr, base, &gate.head).is_none_or(|body| data["body"] != body)
        {
            unlisted = false;
            ignored.push(format!(
                "the run's step {:?} isn't the merge question for {} into its base at this head",
                step.name, gate.pr
            ));
            continue;
        }
        match owner_answer(step, "merge", &facts.confirmed) {
            Ok(answer) if answer.choice == MERGE => {
                approved.push(format!("{:?} from {}", step.name, answer.session));
            }
            Ok(answer) => refused.push(format!("{:?} answered {:?}", step.name, answer.choice)),
            Err(why) => {
                unlisted &= matches!(why, NotCounted::Unlisted(_));
                ignored.push(why.into());
            }
        }
    }
    if !refused.is_empty() {
        return Err(NotCounted::Other(format!(
            "the owner held the merge: {}",
            refused.join("; ")
        )));
    }
    // A question asked again under its name drops its earlier answer, so a step standing there
    // without an owner's `Merge` may be a `Hold` taken away: it holds, even beside a permit.
    if !ignored.is_empty() {
        let why = format!(
            "the run's merge/<head> step stands without the owner's Merge: {}",
            ignored.join("; ")
        );
        // A forbid or a policy error would refuse a confirmed session's `Merge` too, so then the
        // device isn't all that stops it.
        let device_alone = unlisted
            && matches!(
                policy(true),
                MergePolicy::Permitted(_) | MergePolicy::NoPermit
            );
        return Err(if device_alone {
            NotCounted::Unlisted(why)
        } else {
            NotCounted::Other(why)
        });
    }
    let owner_answered = !approved.is_empty();
    match policy(owner_answered) {
        MergePolicy::Errored(why) | MergePolicy::Forbidden(why) => {
            Err(NotCounted::Other(why.join("; ")))
        }
        MergePolicy::Permitted(why) => Ok(why.join("; ")),
        MergePolicy::NoPermit if owner_answered => {
            Ok(format!("the owner answered merge: {}", approved.join("; ")))
        }
        MergePolicy::NoPermit => Err(NotCounted::Other(
            "no permit allows it, and the owner answered no merge question for this head".into(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::review_step;

    #[test]
    fn names_review_steps() {
        assert_eq!(review_step("review/3/glm"), Some((3, "glm")));
        assert_eq!(review_step("review/1/a/b"), Some((1, "a/b")));
        // Every round the run read keeps, however long.
        assert_eq!(
            review_step("review/1234567890/a"),
            Some((1_234_567_890, "a"))
        );
        assert_eq!(
            review_step("review/18446744073709551615/a"),
            Some((u64::MAX, "a"))
        );
        for name in [
            "review/0/glm",
            "review/18446744073709551616/a",
            "review/03/glm",
            "review//glm",
            "review/3/",
            "review/x/glm",
            "review/3",
            "reviews/3/a",
            "review/+3/a",
        ] {
            assert_eq!(review_step(name), None, "{name}");
        }
    }
}
