//! Holds: what the owner sets to keep a PR from passing the gate. They live in the warden, where
//! sessions can't reach them, and only the owner sets or clears one. The audit log is where they
//! are kept: each hold and release is a record, and the warden replays the log as it opens it, so
//! a restart forgets none.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::audit::{Record, Verdict};
use crate::github::parse_utc;
use crate::request::PrRef;

/// What a hold or release record keeps beside the record's own fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HoldChange {
    /// The PR, as `hold_key` names it.
    pub pr: String,
    /// For a release, the hold it ends: the seq of the record that set it. None for a hold,
    /// which its own record's seq names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub releases: Option<u64>,
}

/// A hold in force.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Hold {
    /// The seq of the record that set it.
    pub hold: u64,
    pub pr: String,
    /// Unix seconds.
    pub time: u64,
    /// Who set it, and how, as its record says.
    pub why: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Holds {
    live: BTreeMap<u64, Hold>,
    /// Each question, by run and step, whose answer set or released a hold: it counts once.
    used: BTreeSet<(String, String)>,
}

/// A PR's name as holds key it: GitHub's repo names ignore case, so the repo in lower case.
pub fn hold_key(pr: &PrRef) -> String {
    format!("{}#{}", pr.repo.to_ascii_lowercase(), pr.number)
}

/// The body a hold question must show, exactly.
pub fn hold_body(pr: &str) -> String {
    format!("Hold {pr}")
}

/// The body a release question must show, exactly.
pub fn release_body(hold: u64, pr: &str) -> String {
    format!("Release hold {hold} on {pr}")
}

/// V3 Studio's `answeredAt`, `YYYY-MM-DDTHH:MM:SS` with an optional fraction and `Z`, as Unix
/// seconds, the fraction dropped. None for anything else.
pub fn answered_at(text: &str) -> Option<u64> {
    let (seconds, fraction) = match text.split_once('.') {
        Some((seconds, rest)) => (seconds, rest.strip_suffix('Z')?),
        None => (text.strip_suffix('Z')?, "0"),
    };
    if fraction.is_empty() || fraction.len() > 9 || !fraction.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    parse_utc(&format!("{seconds}Z"))
}

impl Holds {
    /// The holds in force on `pr`, a `hold_key`, oldest first.
    pub fn on(&self, pr: &str) -> Vec<&Hold> {
        self.live.values().filter(|hold| hold.pr == pr).collect()
    }

    /// Every hold in force, oldest first.
    pub fn all(&self) -> Vec<&Hold> {
        self.live.values().collect()
    }

    /// Whether the answer to `question` of `run` already set or released a hold.
    pub fn used(&self, run: &str, question: &str) -> bool {
        self.used.contains(&(run.to_owned(), question.to_owned()))
    }

    /// Hold `hold`, if it's in force on `pr`.
    pub fn find(&self, hold: u64, pr: &str) -> Result<&Hold, String> {
        self.live
            .get(&hold)
            .filter(|live| live.pr == pr)
            .ok_or_else(|| format!("{pr} has no hold {hold} in force"))
    }

    /// Whether an answer given at `answered` (Unix seconds) may release `hold` on `pr`: the hold
    /// is in force on that PR, and wasn't set after the answer, which then couldn't have meant it.
    pub fn may_release(&self, hold: u64, pr: &str, answered: Option<u64>) -> Result<(), String> {
        let live = self.find(hold, pr)?;
        match answered {
            Some(at) if at >= live.time => Ok(()),
            Some(_) => Err(format!(
                "the answer was given before hold {hold} was set, so it can't mean that hold"
            )),
            None => Err("the answer has no time V3 Studio stamped".into()),
        }
    }

    /// Folds in one record, as it was written. Only an allowed hold or release changes anything.
    pub fn apply(&mut self, record: &Record) {
        let Some(change) = &record.hold else {
            return;
        };
        if record.decision != Verdict::Allow {
            return;
        }
        match (record.op.as_str(), change.releases) {
            ("hold", None) => {
                self.live.insert(
                    record.seq,
                    Hold {
                        hold: record.seq,
                        pr: change.pr.clone(),
                        time: record.time,
                        why: record.reasons.first().cloned().unwrap_or_default(),
                    },
                );
            }
            ("release", Some(hold)) => {
                if self
                    .live
                    .get(&hold)
                    .is_some_and(|live| live.pr == change.pr)
                {
                    self.live.remove(&hold);
                }
            }
            _ => return,
        }
        if let (Some(run), Some(step)) = (&record.run, &record.step) {
            self.used.insert((run.clone(), step.clone()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(
        seq: u64,
        op: &str,
        pr: &str,
        releases: Option<u64>,
        question: Option<&str>,
    ) -> Record {
        let mut record = Record::new(seq * 10, None, op);
        record.seq = seq;
        record.decision = Verdict::Allow;
        record.reasons = vec![format!("why {seq}")];
        record.hold = Some(HoldChange {
            pr: pr.into(),
            releases,
        });
        if let Some(question) = question {
            record.run = Some("r".into());
            record.step = Some(question.into());
        }
        record
    }

    #[test]
    fn holds_until_a_release_names_the_hold_on_its_pr() {
        let mut holds = Holds::default();
        holds.apply(&record(1, "hold", "o/r#7", None, Some("h")));
        holds.apply(&record(2, "hold", "o/r#7", None, None));
        assert_eq!(holds.on("o/r#7").len(), 2);
        assert!(holds.used("r", "h"));
        // Another PR's release, an unknown hold, a denied release, or another op: nothing.
        holds.apply(&record(3, "release", "o/r#8", Some(1), None));
        holds.apply(&record(4, "release", "o/r#7", Some(9), None));
        let mut denied = record(5, "release", "o/r#7", Some(1), None);
        denied.decision = Verdict::Deny;
        holds.apply(&denied);
        holds.apply(&record(6, "gate", "o/r#7", Some(1), None));
        holds.apply(&record(7, "hold", "o/r#7", Some(1), None));
        holds.apply(&record(8, "release", "o/r#7", None, None));
        assert_eq!(
            holds.on("o/r#7").iter().map(|h| h.hold).collect::<Vec<_>>(),
            [1, 2]
        );
        holds.apply(&record(9, "release", "o/r#7", Some(1), Some("x")));
        assert_eq!(holds.on("o/r#7")[0].hold, 2);
        assert_eq!(holds.on("o/r#7")[0].why, "why 2");
        assert!(holds.used("r", "x"));
        holds.apply(&record(10, "release", "o/r#7", Some(2), None));
        assert!(holds.on("o/r#7").is_empty());
    }

    #[test]
    fn a_release_answer_from_before_the_hold_cant_release_it() {
        let mut holds = Holds::default();
        holds.apply(&record(3, "hold", "o/r#7", None, None));
        assert!(holds.may_release(3, "o/r#7", Some(30)).is_ok());
        assert!(holds.may_release(3, "o/r#7", Some(29)).is_err());
        assert!(holds.may_release(3, "o/r#7", None).is_err());
        assert!(holds.may_release(3, "o/r#8", Some(30)).is_err());
        assert!(holds.may_release(4, "o/r#7", Some(30)).is_err());
    }

    #[test]
    fn reads_v3_studios_answer_times() {
        assert_eq!(answered_at("1970-01-01T00:00:10Z"), Some(10));
        assert_eq!(answered_at("1970-01-01T00:00:10.999Z"), Some(10));
        for bad in [
            "",
            "Z",
            ".Z",
            "1970-01-01T00:00:10",
            "1970-01-01T00:00:10.Z",
            "1970-01-01T00:00:10.5",
            "1970-01-01T00:00:10.1234567890Z",
            "1970-01-01T00:00:10.-1Z",
            "1970-01-01T00:00:10+00:00",
            "1970-02-30T00:00:10Z",
            "1970-01-01T00:00:10.5.5Z",
            "é970-01-01T00:00:10Z",
        ] {
            assert_eq!(answered_at(bad), None, "{bad}");
        }
    }

    #[test]
    fn keys_a_pr_by_its_repo_in_lower_case() {
        let pr = PrRef::parse("Owner/Repo#7").unwrap();
        assert_eq!(hold_key(&pr), "owner/repo#7");
    }
}
