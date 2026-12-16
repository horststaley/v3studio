//! What the gate reads from GitHub, and the one thing it writes: the `loop/gate` status. The
//! App's client in `github` does both, with a token of its own for each repo.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::config::GATE_CONTEXT;
use crate::request::{PrRef, is_commit_id};

/// A PR as GitHub has it now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequest {
    pub head: String,
    pub open: bool,
    /// The branch it merges into.
    pub base: String,
    pub labels: BTreeSet<String>,
}

/// One check run or commit status on a commit: the latest check run of its name in each check
/// suite, or the latest status of its context.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckResult {
    pub name: String,
    pub passed: bool,
    /// What GitHub says of it, for the record.
    pub state: String,
    /// The GitHub App that made a check run; none for a commit status.
    pub app: Option<u64>,
}

/// Required checks by name, each with the GitHub App a rule requires it from, if any.
pub type Required = BTreeMap<String, Option<u64>>;

pub trait Pulls: Send + Sync {
    fn pull(&self, pr: &PrRef) -> Result<PullRequest, String>;
    /// Every check run and commit status on `head`: GitHub's latest check runs, which may hold
    /// one of a name for each check suite, and the latest status of each context.
    fn checks(&self, repo: &str, head: &str) -> Result<Vec<CheckResult>, String>;
    /// The checks the rules on `branch` require.
    fn required_checks(&self, repo: &str, branch: &str) -> Result<Required, String>;
    /// Posts a `loop/gate` success status on `head`.
    fn post_gate(&self, repo: &str, head: &str, description: &str) -> Result<(), String>;
    /// The id GitHub gives the warden's own App: what a rule names to require a check from it.
    fn app_id(&self) -> Result<u64, String>;
}

/// The branch rules, check runs and statuses each come in one page of this many, GitHub's most:
/// a list read over pages can shift as it changes, and miss an entry still in force. Rules that
/// fill the page, or check runs or statuses GitHub counts past it, are refused.
pub const PAGE: usize = 100;

/// The most check suites on one commit whose check runs GitHub lists: past it, it lists only the
/// newest suites' runs, so an older suite's failing run could go unseen.
pub const MAX_SUITES: usize = 1000;

/// How many check suites GitHub's answer says a commit has.
pub fn suite_count(value: &Value) -> Result<usize, String> {
    total(value)
}

/// A branch name in a URL path: its `/` kept, as GitHub routes them, everything else not
/// unreserved escaped.
pub fn encode_branch(branch: &str) -> String {
    let mut out = String::new();
    for b in branch.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn text<'a>(value: &'a Value, what: &str) -> Result<&'a str, String> {
    value
        .as_str()
        .ok_or_else(|| format!("GitHub's answer has no {what}"))
}

pub fn parse_pull(value: &Value) -> Result<PullRequest, String> {
    let head = text(&value["head"]["sha"], "head commit")?;
    if !is_commit_id(head) {
        return Err("GitHub's head commit isn't a commit id".into());
    }
    let labels = match &value["labels"] {
        Value::Array(labels) => labels
            .iter()
            .map(|l| text(&l["name"], "label name").map(str::to_owned))
            .collect::<Result<_, _>>()?,
        _ => return Err("GitHub's answer has no labels".into()),
    };
    Ok(PullRequest {
        head: head.to_owned(),
        open: text(&value["state"], "state")? == "open" && value["merged"] != Value::Bool(true),
        base: text(&value["base"]["ref"], "base branch")?.to_owned(),
        labels,
    })
}

fn total(value: &Value) -> Result<usize, String> {
    value["total_count"]
        .as_u64()
        .map(|n| n as usize)
        .ok_or_else(|| "GitHub's answer has no total_count".into())
}

pub fn parse_check_runs(value: &Value) -> Result<(Vec<CheckResult>, usize), String> {
    let runs = value["check_runs"]
        .as_array()
        .ok_or("GitHub's answer has no check_runs")?;
    let runs = runs
        .iter()
        .map(|run| {
            let status = text(&run["status"], "check run status")?;
            let conclusion = run["conclusion"].as_str().unwrap_or("none");
            Ok(CheckResult {
                name: text(&run["name"], "check run name")?.to_owned(),
                passed: status == "completed" && conclusion == "success",
                state: format!("{status}/{conclusion}"),
                app: run["app"]["id"].as_u64(),
            })
        })
        .collect::<Result<_, String>>()?;
    Ok((runs, total(value)?))
}

pub fn parse_statuses(value: &Value) -> Result<(Vec<CheckResult>, usize), String> {
    let statuses = value["statuses"]
        .as_array()
        .ok_or("GitHub's answer has no statuses")?;
    let statuses = statuses
        .iter()
        .map(|status| {
            let state = text(&status["state"], "status state")?;
            Ok(CheckResult {
                name: text(&status["context"], "status context")?.to_owned(),
                passed: state == "success",
                state: state.to_owned(),
                app: None,
            })
        })
        .collect::<Result<_, String>>()?;
    Ok((statuses, total(value)?))
}

/// The checks the rules' `required_status_checks` name. A required workflow or code scanning rule
/// names a workflow or a tool, not checks, so it adds none: the README has the owner name those
/// checks in `required_checks`.
pub fn parse_required(rules: &[Value]) -> Result<Required, String> {
    let mut required = Required::new();
    for rule in rules {
        if rule["type"] != "required_status_checks" {
            continue;
        }
        let checks = rule["parameters"]["required_status_checks"]
            .as_array()
            .ok_or("a required_status_checks rule lists no checks")?;
        for check in checks {
            let name = text(&check["context"], "required check")?.to_owned();
            let app = match &check["integration_id"] {
                Value::Null => None,
                id => Some(
                    id.as_u64()
                        .ok_or("a required check's app id isn't a number")?,
                ),
            };
            // Refused here, before `require` folds it into a rule that pins it to an App: any
            // status writer could still meet this rule, with no gate at all.
            if name == GATE_CONTEXT && app.is_none() {
                return Err(format!(
                    "a rule requires {GATE_CONTEXT} from any source, so another status writer \
                     could stand in for the gate; require it from the warden's GitHub App"
                ));
            }
            require(&mut required, name, app)?;
        }
    }
    Ok(required)
}

/// Adds a required check. Two rules that pin one name to different apps can't both be met.
pub fn require(required: &mut Required, name: String, app: Option<u64>) -> Result<(), String> {
    let entry = required.entry(name).or_insert(app);
    match (*entry, app) {
        (Some(a), Some(b)) if a != b => Err("rules require one check from two apps".into()),
        (None, Some(b)) => {
            *entry = Some(b);
            Ok(())
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use serde_json::json;

    #[test]
    fn reads_github_answers() {
        let pull = parse_pull(&json!({
            "state": "open", "merged": false,
            "head": {"sha": "0123456789abcdef0123456789abcdef01234567"},
            "base": {"ref": "horststaley/workflows-loop"},
            "labels": [{"name": "loop/hold"}],
        }))
        .unwrap();
        assert!(pull.open && pull.labels.contains("loop/hold"));
        let closed = json!({
            "state": "closed", "merged": true,
            "head": {"sha": "0123456789abcdef0123456789abcdef01234567"},
            "base": {"ref": "main"}, "labels": [],
        });
        assert!(!parse_pull(&closed).unwrap().open);
        let bad_head =
            json!({"state": "open", "head": {"sha": "HEAD"}, "base": {"ref": "m"}, "labels": []});
        assert!(parse_pull(&bad_head).is_err());

        let (runs, total) = parse_check_runs(&json!({"total_count": 3, "check_runs": [
            {"name": "Lint", "status": "completed", "conclusion": "success", "app": {"id": 42}},
            {"name": "Test", "status": "completed", "conclusion": "skipped"},
            {"name": "Build", "status": "in_progress", "conclusion": null},
        ]}))
        .unwrap();
        assert_eq!(total, 3);
        assert_eq!(
            runs.iter().map(|r| (r.passed, r.app)).collect::<Vec<_>>(),
            [(true, Some(42)), (false, None), (false, None)]
        );

        let required = parse_required(&[
            json!({"type": "pull_request"}),
            json!({"type": "workflows", "parameters": {"workflows": [
                {"path": ".github/workflows/verify.yml", "repository_id": 1}]}}),
            json!({"type": "code_scanning", "parameters": {"code_scanning_tools": [
                {"tool": "CodeQL", "alerts_threshold": "errors"}]}}),
            json!({"type": "required_status_checks", "parameters": {"required_status_checks": [
                {"context": "Lint"}, {"context": "Test", "integration_id": 42},
            ]}}),
        ])
        .unwrap();
        assert_eq!(
            required,
            Required::from([("Lint".to_owned(), None), ("Test".to_owned(), Some(42))])
        );
        let two_apps = parse_required(&[
            json!({"type": "required_status_checks", "parameters": {"required_status_checks": [
                {"context": "Test", "integration_id": 42}, {"context": "Test", "integration_id": 7},
            ]}}),
        ]);
        assert!(two_apps.is_err());
        // `loop/gate` from any source refuses, even beside a rule that pins it to an App.
        let pinned = json!({"type": "required_status_checks", "parameters": {
            "required_status_checks": [{"context": "loop/gate", "integration_id": 99}]}});
        let anyone = json!({"type": "required_status_checks", "parameters": {
            "required_status_checks": [{"context": "loop/gate"}]}});
        assert!(parse_required(std::slice::from_ref(&pinned)).is_ok());
        for rules in [[pinned.clone(), anyone.clone()], [anyone, pinned]] {
            let why = parse_required(&rules).unwrap_err();
            assert!(why.contains("from any source"), "{why}");
        }
        assert_eq!(encode_branch("a/b c#"), "a/b%20c%23");
    }
}
