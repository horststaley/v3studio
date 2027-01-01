//! The run the gate reads from V3 Studio: one step at a time, through V3 Studio's read-only
//! route for it, `GET /api/workflows/runs/:runId/steps/:step`, with a token that holds only
//! `orchestration:read`.

use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::confirm::ChangeRead;
use crate::login::UseRead;
use crate::object::Object;
use crate::signed::Signers;
use crate::studio::{self, HttpStudio, LookupError};

/// A workflow run as the gate sees it: the steps it read, by name.
#[derive(Debug, Clone, PartialEq)]
pub struct Run {
    pub run_id: String,
    pub workflow: String,
    pub steps: Vec<Step>,
}

/// One step of a run. A question's step carries what was asked (`request`: its title, choices,
/// kind and data) and, once answered, the answer as its `result`.
#[derive(Debug, Clone, PartialEq)]
pub struct Step {
    pub name: String,
    pub kind: String,
    pub status: String,
    pub result: Value,
    pub request: Value,
    /// For a question, which asking of it `request` is.
    pub asking: Option<String>,
}

/// One step, with its run's workflow and status.
#[derive(Debug, Clone, PartialEq)]
pub struct StepRead {
    pub workflow: String,
    pub status: String,
    pub step: Step,
}

pub trait Runs: Send + Sync {
    /// The step `name` of run `run_id`; none when the run or step doesn't exist.
    fn step(&self, run_id: &str, name: &str) -> Result<Option<StepRead>, String>;
    /// The name of every step of run `run_id`, whole; none when the run doesn't exist.
    fn step_names(&self, run_id: &str) -> Result<Option<Vec<String>>, String>;
    /// Who asked for the login change numbered `change`; none when no such change is under way.
    fn login_change(&self, _change: &str) -> Result<Option<ChangeRead>, String> {
        Err("it can't be asked for login changes".into())
    }
    /// The run the use of a login numbered `number` is for; none when no such use is under way.
    fn login_use(&self, _number: &str) -> Result<Option<UseRead>, String> {
        Err("it can't be asked for the use of logins".into())
    }
}

/// The one question of a workflow whose Yes lets something happen, and what a Yes to it is.
pub struct Asked {
    pub workflow: &'static str,
    pub question: &'static str,
    pub kind: &'static str,
    pub yes: &'static [&'static str],
}

/// The question `asked` of `run`, a live run of its workflow, once the owner said Yes to it from a
/// confirmed session, or why that doesn't count. The step's `choice` says which Yes. All that root does
/// on a Yes, and each use of a stored login, rests on this check.
/// `signers` is what a signature is held against, for a kind whose Yes needs one, and is asked for once
/// V3 Studio has answered, so that the time that takes counts too.
pub fn owner_yes<'a>(
    studio: &dyn Runs,
    run: &str,
    asked: &Asked,
    confirmed: &BTreeSet<String>,
    signers: impl FnOnce() -> Signers<'a>,
) -> Result<Step, String> {
    let read = studio
        .step(run, asked.question)?
        .ok_or("V3 Studio has no such run, or it hasn't asked yet")?;
    if read.step.name != asked.question {
        return Err("V3 Studio answered with another step".into());
    }
    if read.workflow != asked.workflow {
        return Err(format!("the run isn't one of {}", asked.workflow));
    }
    if !matches!(read.status.as_str(), "running" | "waiting") {
        return Err("the run has ended or is paused, so its Yes no longer counts".into());
    }
    // An unsigned No comes back as an answer too, so only a Yes may pass here.
    let answer = crate::answer::signed_answer(&read.step, run, asked.kind, confirmed, signers())?;
    if !asked.yes.contains(&answer.choice) {
        return Err("the owner didn't say Yes to it".into());
    }
    Ok(read.step)
}

/// Longest the gate spends reading one run, however many steps that takes, checked before and
/// after each read: a read under way when it passes runs on to its own timeout (15 seconds) and
/// then counts for nothing, so a run's read ends within about 75 seconds.
pub const READ_DEADLINE: Duration = Duration::from_secs(60);

/// The step a run journals the names of its reviewers in, a list of strings.
pub const REVIEWERS: &str = "reviewers";

/// The steps the gate decides on: the run's `reviewers` step, which names them; every
/// review step the run lists, `review/<round>/<reviewer>` in any round, so the latest round is the
/// run's own; and the run's newest asking of the merge question for `head` (see `merge_asking`), so
/// no answer to an older one counts. A run whose list can't be read, a review step that names no
/// reviewer or whose round isn't a number from 1 up, a merge question for `head` whose asking isn't
/// one from 2 up, a listed review or newest asking that can't then be read, or a read that takes
/// longer than `READ_DEADLINE` is refused.
pub fn read_run(studio: &dyn Runs, run_id: &str, head: &str) -> Result<Run, String> {
    read_run_by(studio, run_id, head, Instant::now() + READ_DEADLINE)
}

fn read_run_by(
    studio: &dyn Runs,
    run_id: &str,
    head: &str,
    deadline: Instant,
) -> Result<Run, String> {
    let late = || {
        (Instant::now() > deadline).then(|| {
            format!(
                "reading the run took longer than {}s",
                READ_DEADLINE.as_secs()
            )
        })
    };
    // Checked after each read too, so one that ends past the deadline counts for nothing.
    let read = |name: &str| match late() {
        Some(why) => Err(why),
        None => studio
            .step(run_id, name)
            .and_then(|step| late().map_or(Ok(step), Err)),
    };
    let mut run = Run {
        run_id: run_id.to_owned(),
        workflow: String::new(),
        steps: Vec::new(),
    };
    if let Some(why) = late() {
        return Err(why);
    }
    let names = studio
        .step_names(run_id)
        .map_err(|why| format!("listing the run's steps: {why}"))?
        .unwrap_or_default();
    let mut reviews = Vec::new();
    let mut newest = 1;
    for name in &names {
        if let Some(asking) = merge_asking(name, head) {
            let asking = asking
                .ok_or("the run has a merge question whose asking isn't a number from 2 up")?;
            newest = newest.max(asking);
        }
        let Some((round, reviewer)) = name
            .strip_prefix("review/")
            .and_then(|rest| rest.split_once('/'))
        else {
            continue;
        };
        // Not quoted: it's V3 Studio's text, and could be anything.
        if reviewer.is_empty() {
            return Err("the run has a review step that names no reviewer".into());
        }
        let round = round_number(round)
            .ok_or("the run has a review step whose round isn't a number from 1 up")?;
        reviews.push((round, reviewer, name));
    }
    reviews.sort();
    if let Some(step) = read(REVIEWERS)? {
        keep(&mut run, step)?;
    }
    for (_, _, name) in reviews {
        match read(name)? {
            Some(step) => keep(&mut run, step)?,
            None => return Err(format!("the run listed {name} but it can't be read")),
        }
    }
    // A merge question the run lists but that can't be read holds, as it would if read.
    let merge = match newest {
        1 => format!("merge/{head}"),
        _ => format!("merge/{head}/{newest}"),
    };
    match read(&merge)? {
        Some(step) => keep(&mut run, step)?,
        None if names.contains(&merge) => {
            return Err(format!("the run listed {merge} but it can't be read"));
        }
        None => {}
    }
    Ok(run)
}

/// A round as a workflow numbers it: digits, from 1, with no leading zero, up to `u64::MAX`.
/// The one parser for rounds, so the gate decides on every round the run read keeps.
pub fn round_number(text: &str) -> Option<u64> {
    let canonical =
        !text.is_empty() && !text.starts_with('0') && text.bytes().all(|b| b.is_ascii_digit());
    canonical.then(|| text.parse().ok()).flatten()
}

/// Which asking of the merge question for `head` the step `name` is: 1 for `merge/<head>`, and n
/// for `merge/<head>/<n>`, from 2 up. None for another step, and `Some(None)` for one under that
/// question's name that is no such asking.
pub fn merge_asking(name: &str, head: &str) -> Option<Option<u64>> {
    let rest = name.strip_prefix("merge/")?.strip_prefix(head)?;
    if rest.is_empty() {
        return Some(Some(1));
    }
    let asking = rest.strip_prefix('/')?;
    Some(round_number(asking).filter(|asking| *asking > 1))
}

fn keep(run: &mut Run, read: StepRead) -> Result<(), String> {
    if run.workflow.is_empty() {
        run.workflow = read.workflow;
    } else if run.workflow != read.workflow {
        return Err("V3 Studio named two workflows for one run".into());
    }
    run.steps.push(read.step);
    Ok(())
}

impl Runs for HttpStudio {
    fn step(&self, run_id: &str, name: &str) -> Result<Option<StepRead>, String> {
        match self.read_step(run_id, name) {
            Ok(read) => Ok(Some(read.into())),
            Err(LookupError::NotFound) => Ok(None),
            Err(why) => Err(why.to_string()),
        }
    }

    fn step_names(&self, run_id: &str) -> Result<Option<Vec<String>>, String> {
        match HttpStudio::step_names(self, run_id) {
            Ok(names) => Ok(Some(names)),
            Err(LookupError::NotFound) => Ok(None),
            Err(why) => Err(why.to_string()),
        }
    }

    fn login_change(&self, change: &str) -> Result<Option<ChangeRead>, String> {
        match HttpStudio::login_change(self, change) {
            Ok(read) => Ok(Some(read)),
            Err(LookupError::NotFound) => Ok(None),
            Err(why) => Err(why.to_string()),
        }
    }

    fn login_use(&self, number: &str) -> Result<Option<UseRead>, String> {
        match HttpStudio::login_use(self, number) {
            Ok(read) => Ok(Some(read)),
            Err(LookupError::NotFound) => Ok(None),
            Err(why) => Err(why.to_string()),
        }
    }
}

impl From<studio::StepRead> for StepRead {
    fn from(read: studio::StepRead) -> Self {
        StepRead {
            workflow: read.run.workflow,
            status: read.run.status,
            step: Step {
                name: read.step.name,
                kind: read.step.kind,
                status: read.step.status,
                result: read.step.result,
                request: read.step.request,
                asking: read.step.asking,
            },
        }
    }
}

/// A step from V3 Studio's route, which must be the run and step asked for, read as
/// `HttpStudio` reads one.
pub fn parse_step(value: &Value, run_id: &str, name: &str) -> Result<StepRead, String> {
    let Object(read): Object<studio::StepRead> = serde_json::from_value(value.clone())
        .map_err(|_| "V3 Studio's answer didn't parse".to_owned())?;
    if read.run.run_id != run_id || read.step.name != name {
        return Err("V3 Studio answered for another run or step".into());
    }
    Ok(read.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A run that lists these steps and reads each one listed, or fails to list them.
    struct Listed {
        names: Result<Vec<&'static str>, String>,
        unreadable: Option<&'static str>,
    }

    fn listed(names: &[&'static str]) -> Listed {
        Listed {
            names: Ok(names.to_vec()),
            unreadable: None,
        }
    }

    impl Runs for Listed {
        fn step(&self, _run_id: &str, name: &str) -> Result<Option<StepRead>, String> {
            let names = self.names.as_ref().map_err(Clone::clone)?;
            Ok(
                (names.contains(&name) && self.unreadable != Some(name)).then(|| StepRead {
                    workflow: "ticket".into(),
                    status: "running".into(),
                    step: Step {
                        name: name.into(),
                        kind: "agent".into(),
                        status: "completed".into(),
                        result: Value::Null,
                        request: Value::Null,
                        asking: None,
                    },
                }),
            )
        }

        fn step_names(&self, _run_id: &str) -> Result<Option<Vec<String>>, String> {
            self.names
                .clone()
                .map(|names| Some(names.into_iter().map(String::from).collect()))
        }
    }

    fn names(run: &Run) -> Vec<&str> {
        run.steps.iter().map(|s| s.name.as_str()).collect()
    }

    #[test]
    fn reads_the_reviewers_and_every_listed_review_in_any_round() {
        // A gap, then a round far past any limit: every one is read, in round order.
        let run = read_run(
            &listed(&[
                "reviewers",
                "build",
                "review/1000/b",
                "review/2/other",
                "review/41/a",
                "review/1/a",
                "review/2/a/extra",
                "reviewed/3/a",
                "merge/abc",
            ]),
            "r1",
            "abc",
        )
        .unwrap();
        assert_eq!(
            names(&run),
            [
                "reviewers",
                "review/1/a",
                "review/2/a/extra",
                "review/2/other",
                "review/41/a",
                "review/1000/b",
                "merge/abc"
            ]
        );
        // A run V3 Studio doesn't have has no steps.
        struct Gone;
        impl Runs for Gone {
            fn step(&self, _: &str, _: &str) -> Result<Option<StepRead>, String> {
                Ok(None)
            }
            fn step_names(&self, _: &str) -> Result<Option<Vec<String>>, String> {
                Ok(None)
            }
        }
        assert!(read_run(&Gone, "r1", "abc").unwrap().steps.is_empty());
    }

    #[test]
    fn reads_the_newest_asking_of_the_merge_question_alone() {
        // A gap, an order of its own, and another head's: the greatest number for this head counts.
        let run = read_run(
            &listed(&[
                "merge/abc",
                "merge/abc/10",
                "merge/abc/9",
                "merge/abd/11",
                "merge/abcd",
                "merged/abc/12",
            ]),
            "r1",
            "abc",
        )
        .unwrap();
        assert_eq!(names(&run), ["merge/abc/10"]);
        // One it can't read holds the gate: an older answer never stands in for it.
        let gone = Listed {
            names: Ok(vec!["merge/abc", "merge/abc/2"]),
            unreadable: Some("merge/abc/2"),
        };
        let why = read_run(&gone, "r1", "abc").unwrap_err();
        assert!(why.contains("listed merge/abc/2"), "{why}");
        for odd in [
            "merge/abc/",
            "merge/abc/0",
            "merge/abc/1",
            "merge/abc/02",
            "merge/abc/+2",
            "merge/abc/2/x",
            "merge/abc/18446744073709551616",
        ] {
            let why = read_run(&listed(&["merge/abc", odd]), "r1", "abc").unwrap_err();
            assert!(why.contains("whose asking isn't a number"), "{odd}: {why}");
            assert!(!why.contains(odd), "{why}");
        }
    }

    #[test]
    fn refuses_a_run_it_cant_list_or_read_whole() {
        let failed = Listed {
            names: Err("V3 Studio: it answered HTTP 500".into()),
            unreadable: None,
        };
        let why = read_run(&failed, "r1", "abc").unwrap_err();
        assert!(why.starts_with("listing the run's steps: "), "{why}");
        let vanished = Listed {
            names: Ok(vec!["review/1/a", "review/2/a"]),
            unreadable: Some("review/2/a"),
        };
        let why = read_run(&vanished, "r1", "abc").unwrap_err();
        assert!(why.contains("listed review/2/a"), "{why}");
        let merge_gone = Listed {
            names: Ok(vec!["review/1/a", "merge/abc"]),
            unreadable: Some("merge/abc"),
        };
        let why = read_run(&merge_gone, "r1", "abc").unwrap_err();
        assert!(why.contains("listed merge/abc"), "{why}");
        // A review whose round isn't one could hide the latest round, whoever's it is.
        for odd in [
            "review/01/a",
            "review/x/a",
            "review//a",
            "review/99999999999999999999/a",
            "review/2/",
        ] {
            let why = read_run(&listed(&["review/1/a", odd]), "r1", "abc").unwrap_err();
            assert!(why.contains("the run has a review step"), "{odd}: {why}");
            assert!(!why.contains(odd), "{why}");
        }
    }

    #[test]
    fn a_slow_studio_counts_for_nothing_past_the_deadline() {
        // A read that starts in time and ends past the deadline counts for nothing.
        struct Slow;
        impl Runs for Slow {
            fn step(&self, _run_id: &str, _name: &str) -> Result<Option<StepRead>, String> {
                std::thread::sleep(Duration::from_millis(50));
                Ok(None)
            }
            fn step_names(&self, _run_id: &str) -> Result<Option<Vec<String>>, String> {
                Ok(Some(vec!["review/1/a".into()]))
            }
        }
        let soon = Instant::now() + Duration::from_millis(10);
        let crossed = read_run_by(&Slow, "r1", "abc", soon).unwrap_err();
        assert!(crossed.contains("took longer"), "{crossed}");
        // Nor does a slow V3 Studio hold the gate past its deadline.
        let late = Instant::now() - Duration::from_secs(1);
        let slow = read_run_by(&listed(&["review/1/a"]), "r1", "abc", late);
        assert!(slow.unwrap_err().contains("took longer"));
    }

    #[test]
    fn reads_the_step_asked_for() {
        let answer = json!({
            "run": {"runId": "r1", "workflow": "ticket", "status": "running"},
            "step": {"name": "merge/abc", "kind": "ask", "status": "completed",
                     "threadId": null, "environmentId": null,
                     "result": {"choice": "Merge"}, "request": {"kind": "merge"}},
            // The route also names the step's project, which the gate doesn't read.
            "project": null,
        });
        let read = parse_step(&answer, "r1", "merge/abc").unwrap();
        assert_eq!(read.workflow, "ticket");
        assert_eq!(read.step.request["kind"], "merge");
        assert!(parse_step(&answer, "r2", "merge/abc").is_err());
        assert!(parse_step(&answer, "r1", "merge/abd").is_err());
        assert!(parse_step(&json!({"step": {}}), "r1", "merge/abc").is_err());
        // The same fields in order, as a list, aren't an answer.
        let run = json!(["r1", "loop", "running"]);
        let step = json!([
            "merge/abc",
            "ask",
            "completed",
            null,
            null,
            {},
            {},
            "asking-1"
        ]);
        for (at, list) in [("run", run), ("step", step)] {
            let mut listed = answer.clone();
            listed[at] = list;
            assert!(parse_step(&listed, "r1", "merge/abc").is_err(), "{at}");
        }
        let listed = json!([answer["run"], answer["step"], null, null, null]);
        assert!(parse_step(&listed, "r1", "merge/abc").is_err());
        // A question asked before the side table has no request: it reads as null.
        let mut unasked = answer.clone();
        unasked["step"].as_object_mut().unwrap().remove("request");
        let read = parse_step(&unasked, "r1", "merge/abc").unwrap();
        assert_eq!(read.step.request, Value::Null);
    }
}
