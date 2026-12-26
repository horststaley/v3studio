//! The run the gate reads from V3 Studio: one step at a time, through V3 Studio's read-only
//! route for it, `GET /api/workflows/runs/:runId/steps/:step`, with a token that holds only
//! `orchestration:read`.

use std::time::{Duration, Instant};

use serde_json::Value;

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

/// One step, with the name of the workflow its run belongs to.
#[derive(Debug, Clone, PartialEq)]
pub struct StepRead {
    pub workflow: String,
    pub step: Step,
}

pub trait Runs: Send + Sync {
    /// The step `name` of run `run_id`; none when the run or step doesn't exist.
    fn step(&self, run_id: &str, name: &str) -> Result<Option<StepRead>, String>;
    /// The name of every step of run `run_id`, whole; none when the run doesn't exist.
    fn step_names(&self, run_id: &str) -> Result<Option<Vec<String>>, String>;
}

/// Longest the gate spends reading one run, however many steps that takes, checked before and
/// after each read: a read under way when it passes runs on to its own timeout (15 seconds) and
/// then counts for nothing, so a run's read ends within about 75 seconds.
pub const READ_DEADLINE: Duration = Duration::from_secs(60);

/// The steps the gate decides on: every review step the run lists, `review/<round>/<reviewer>`
/// for a configured reviewer in any round, so the latest round is the run's own, and the merge
/// question for `head`, named `merge/<head>`. A review under a reviewer the config doesn't name
/// is never read. A run whose list can't be read, a configured reviewer's review step whose round
/// isn't a number from 1 up, a listed review that can't then be read, or a read that takes longer
/// than `READ_DEADLINE` is refused.
pub fn read_run<'a>(
    studio: &dyn Runs,
    run_id: &str,
    reviewers: impl IntoIterator<Item = &'a String> + Clone,
    head: &str,
) -> Result<Run, String> {
    read_run_by(
        studio,
        run_id,
        reviewers,
        head,
        Instant::now() + READ_DEADLINE,
    )
}

fn read_run_by<'a>(
    studio: &dyn Runs,
    run_id: &str,
    reviewers: impl IntoIterator<Item = &'a String> + Clone,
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
    for name in &names {
        let Some((round, reviewer)) = name
            .strip_prefix("review/")
            .and_then(|rest| rest.split_once('/'))
        else {
            continue;
        };
        let Some(reviewer) = reviewers.clone().into_iter().find(|r| *r == reviewer) else {
            continue;
        };
        // Its round isn't quoted: it's V3 Studio's text, and could be anything.
        let round = round_number(round).ok_or_else(|| {
            format!("the run has a review step for {reviewer} whose round isn't a number from 1 up")
        })?;
        reviews.push((round, reviewer, name));
    }
    reviews.sort();
    for (_, _, name) in reviews {
        match read(name)? {
            Some(step) => keep(&mut run, step)?,
            None => return Err(format!("the run listed {name} but it can't be read")),
        }
    }
    // A merge question the run lists but that can't be read holds, as it would if read.
    let merge = format!("merge/{head}");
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
}

impl From<studio::StepRead> for StepRead {
    fn from(read: studio::StepRead) -> Self {
        StepRead {
            workflow: read.run.workflow,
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
    let read: studio::StepRead = serde_json::from_value(value.clone())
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
    fn reads_every_listed_review_of_a_configured_reviewer_in_any_round() {
        let reviewers = [String::from("a"), String::from("b")];
        // A gap, then a round far past any limit: every one is read, in round order.
        let run = read_run(
            &listed(&[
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
            &reviewers,
            "abc",
        )
        .unwrap();
        assert_eq!(
            names(&run),
            ["review/1/a", "review/41/a", "review/1000/b", "merge/abc"]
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
        assert!(
            read_run(&Gone, "r1", &reviewers, "abc")
                .unwrap()
                .steps
                .is_empty()
        );
    }

    #[test]
    fn refuses_a_run_it_cant_list_or_read_whole() {
        let reviewers = [String::from("a")];
        let failed = Listed {
            names: Err("V3 Studio: it answered HTTP 500".into()),
            unreadable: None,
        };
        let why = read_run(&failed, "r1", &reviewers, "abc").unwrap_err();
        assert!(why.starts_with("listing the run's steps: "), "{why}");
        let vanished = Listed {
            names: Ok(vec!["review/1/a", "review/2/a"]),
            unreadable: Some("review/2/a"),
        };
        let why = read_run(&vanished, "r1", &reviewers, "abc").unwrap_err();
        assert!(why.contains("listed review/2/a"), "{why}");
        let merge_gone = Listed {
            names: Ok(vec!["review/1/a", "merge/abc"]),
            unreadable: Some("merge/abc"),
        };
        let why = read_run(&merge_gone, "r1", &reviewers, "abc").unwrap_err();
        assert!(why.contains("listed merge/abc"), "{why}");
        // A configured reviewer's review whose round isn't one could hide the latest round.
        for odd in [
            "review/01/a",
            "review/x/a",
            "review//a",
            "review/99999999999999999999/a",
        ] {
            let why = read_run(&listed(&["review/1/a", odd]), "r1", &reviewers, "abc").unwrap_err();
            assert!(why.contains("isn't a number from 1 up"), "{odd}: {why}");
            assert!(!why.contains(odd), "{why}");
        }
    }

    #[test]
    fn a_slow_studio_counts_for_nothing_past_the_deadline() {
        let reviewers = [String::from("a")];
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
        let crossed = read_run_by(&Slow, "r1", &reviewers, "abc", soon).unwrap_err();
        assert!(crossed.contains("took longer"), "{crossed}");
        // Nor does a slow V3 Studio hold the gate past its deadline.
        let late = Instant::now() - Duration::from_secs(1);
        let slow = read_run_by(&listed(&["review/1/a"]), "r1", &reviewers, "abc", late);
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
        // A question asked before the side table has no request: it reads as null.
        let mut unasked = answer.clone();
        unasked["step"].as_object_mut().unwrap().remove("request");
        let read = parse_step(&unasked, "r1", "merge/abc").unwrap();
        assert_eq!(read.step.request, Value::Null);
    }
}
