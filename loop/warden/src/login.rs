//! The owner's Yes to one use of a stored login, for `loop-vault`, which gives a login's values out
//! on nothing else. The README's "The use of a login" lists the rules this keeps. `Use::body` and
//! `Use::problem` are `loginBody` and `loginProblem` of `loop/workflows/lib/loginCard.ts`, to the
//! letter: `tests/login-cards.json` holds both to it.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::github::parse_utc;
use crate::phones::PhoneKey;
use crate::project::{all, line};
use crate::root::whole_seconds;
use crate::runs::{Asked, Runs, owner_yes};
use crate::signed::Signers;

const ONCE: &str = "Yes, once";
const THREAD: &str = "Yes, for this thread";
const ASKED: Asked = Asked {
    workflow: "loop-login",
    question: "login",
    kind: "login",
    yes: &[ONCE, THREAD],
};

const LINE: usize = 100;
const SITE: usize = 260;
const REASON: usize = 300;
const HEADER: usize = 64;
/// The highest whole number that JavaScript, which writes the card, has exactly.
const MOST_LOGIN: u64 = (1 << 53) - 1;

/// `loop-vault`'s question about the owner's Yes in a run.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LoginRequest {
    pub run: String,
}

/// `loop-vault`'s question whether V3 Studio asks it, right now, for the use numbered `number`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UseRequest {
    #[serde(rename = "use")]
    pub number: String,
    pub run: String,
}

/// V3 Studio's answer to `GET /api/logins/uses/:use`: the run whose Yes the use is on.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct UseRead {
    #[serde(rename = "use")]
    pub number: String,
    pub run: String,
}

/// What a card asks the owner for.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Use {
    /// The login's number in the store, and its name and user name as a card can show them.
    pub login: u64,
    pub name: String,
    /// Empty for a login that has none.
    pub user_name: String,
    pub site: String,
    /// In the agent's words.
    pub reason: String,
    pub thread: String,
    pub thread_title: String,
    pub project: String,
    pub target: Target,
}

/// Where the login goes: a tab of the server's browser, or a header in an MCP server's settings.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Target {
    Tab {
        tab: String,
    },
    Server {
        server: String,
        header: String,
        scope: Scope,
    },
}

/// Whose settings have the MCP server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    All,
    Project,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Lasts {
    Once,
    Thread,
}

/// A Yes that counts: what it is for, how long it was given for, and when a phone signed it. A phone's
/// clock may be ahead, so that is never later than V3 Studio took the answer: the store ends every Yes
/// signed until the owner says so, by this server's clock.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Yes {
    #[serde(rename = "use")]
    pub what: Use,
    pub lasts: Lasts,
    pub signed_at: u64,
}

/// The card's last line has more than one id, so a space in one could make two uses read the same.
fn id(text: &str) -> bool {
    line(text, LINE) && !text.contains(' ')
}

impl Use {
    /// The first part a card can't show as written, or that is over its limit, by its name.
    pub fn problem(&self) -> Option<&'static str> {
        [
            ((1..=MOST_LOGIN).contains(&self.login), "login"),
            (line(&self.name, LINE), "name"),
            (
                self.user_name.is_empty() || line(&self.user_name, LINE),
                "user_name",
            ),
            (line(&self.site, SITE), "site"),
            (line(&self.reason, REASON), "reason"),
            (id(&self.thread), "thread"),
            (line(&self.thread_title, LINE), "thread_title"),
            (line(&self.project, LINE), "project"),
            (
                match &self.target {
                    Target::Tab { tab } => id(tab),
                    Target::Server { server, header, .. } => {
                        line(server, LINE)
                            && header.len() <= HEADER
                            && all(header, |b| b.is_ascii_alphanumeric() || b == b'-')
                    }
                },
                "target",
            ),
        ]
        .into_iter()
        .find_map(|(right, name)| (!right).then_some(name))
    }

    /// The card's text for a use `problem` finds nothing in. No two uses have one text.
    /// Never change a word here alone.
    pub fn body(&self) -> String {
        let mut parts = vec![
            format!("Login: {}", self.name),
            if self.user_name.is_empty() {
                "It has no user name.".to_owned()
            } else {
                format!("User name: {}", self.user_name)
            },
            format!("Site: {}", self.site),
        ];
        if let Target::Server { server, scope, .. } = &self.target {
            let whose = match scope {
                Scope::All => "every",
                Scope::Project => "this",
            };
            parts.push(format!("MCP server of {whose} project: {server}"));
        }
        parts.extend([
            format!("Asked for by an agent in the thread: {}", self.thread_title),
            format!("Of the project: {}", self.project),
            format!("Why, in the agent's words: {}", self.reason),
        ]);
        let (means, place): (&[&str], _) = match &self.target {
            Target::Tab { tab } => (
                &[
                    "V3 Studio types the login into this site's page in its own browser. The agent never sees the password or the code. Once signed in, the agent can do there whatever this account can.",
                    "Yes, once is for one sign-in: V3 Studio can type the login into one browser tab for 5 minutes. Yes, for this thread is for every sign-in with this login on this site from this thread, until the thread ends, 24 hours at most.",
                ],
                format!("tab {tab}"),
            ),
            Target::Server { header, .. } => (
                &[
                    "V3 Studio saves the key in that MCP server's settings, if its address is https on this site.",
                    "From then on a chat agent on this server can read the key.",
                    "Your Yes is for saving it once, within 5 minutes. It can't be taken back here: to end the key, delete it on the site.",
                ],
                format!("header {header}"),
            ),
        };
        parts.extend(means.iter().map(|&text| text.to_owned()));
        parts.push(format!(
            "For the record: login {}, {place}, thread {}",
            self.login, self.thread
        ));
        parts.join("\n\n")
    }
}

/// The use the owner said Yes to in `run`, a live run of the login workflow, or why there is none.
/// One of `phones` must have signed it on this `server`. The clock is read once V3 Studio has
/// answered, so the time that takes counts too.
pub fn agreed(
    studio: &dyn Runs,
    run: &str,
    confirmed: &BTreeSet<String>,
    server: &str,
    phones: &[PhoneKey],
    now: impl FnOnce() -> u64,
) -> Result<Yes, String> {
    let step = owner_yes(studio, run, &ASKED, confirmed, || Signers {
        server,
        phones,
        now: now(),
    })?;
    let signed_at = step.result["signedAt"]
        .as_str()
        .and_then(parse_utc)
        .ok_or("the Yes doesn't say when it was signed")?;
    let answered = step.result["answeredAt"]
        .as_str()
        .and_then(whole_seconds)
        .ok_or("the Yes doesn't say when it was given")?;
    let data = step.request["data"]
        .as_object()
        .filter(|data| data.len() == 2)
        .ok_or("the question holds something else than a use and a body")?;
    // Never serde's words: they quote what the question holds. Written again it must be the same,
    // since serde also reads a list of values as a struct.
    let held = data.get("use").unwrap_or(&Value::Null);
    let what = Use::deserialize(held)
        .ok()
        .filter(|what| json!(what) == *held)
        .ok_or("the question's use isn't one")?;
    if let Some(name) = what.problem() {
        return Err(format!("the question's {name} isn't one a card can show"));
    }
    if data.get("body").and_then(Value::as_str) != Some(what.body().as_str()) {
        return Err("the question didn't show the owner exactly its use".into());
    }
    let lasts = match (step.result["choice"].as_str(), &what.target) {
        (Some(ONCE), _) => Lasts::Once,
        (Some(THREAD), Target::Tab { .. }) => Lasts::Thread,
        _ => return Err("a Yes for the whole thread is only for a browser tab".into()),
    };
    Ok(Yes {
        what,
        lasts,
        signed_at: signed_at.min(answered),
    })
}

/// That V3 Studio asks for exactly the use `asked` names, right now, or why it doesn't count.
pub fn under_way(studio: &dyn Runs, asked: &UseRequest) -> Result<(), String> {
    let read = studio
        .login_use(&asked.number)
        .map_err(|why| format!("asking V3 Studio for the use: {why}"))?
        .ok_or("V3 Studio has no such use under way")?;
    if read.number != asked.number || read.run != asked.run {
        return Err("V3 Studio answered for another use or run".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runs::{Step, StepRead};
    use crate::signed::tests::Phone;

    fn cards() -> Value {
        serde_json::from_str(include_str!("../tests/login-cards.json")).unwrap()
    }

    /// The fixture's use with one case's change.
    fn changed(cards: &Value, change: &Value) -> Use {
        let mut what = cards["use"].clone();
        for (field, value) in change.as_object().unwrap() {
            what[field] = value.clone();
        }
        serde_json::from_value(what).unwrap()
    }

    #[test]
    fn the_cards_are_the_workflow_s_to_the_letter() {
        let cards = cards();
        let mut bodies = BTreeSet::new();
        for case in cards["cards"].as_array().unwrap() {
            let what = changed(&cards, &case["change"]);
            assert_eq!(what.problem(), None, "{}", case["name"]);
            let body = case["body"].as_array().unwrap();
            let body: Vec<&str> = body.iter().map(|line| line.as_str().unwrap()).collect();
            assert_eq!(what.body(), body.join("\n"), "{}", case["name"]);
            assert!(bodies.insert(what.body()), "{}", case["name"]);
        }
        for case in cards["refused"].as_array().unwrap() {
            let what = changed(&cards, &case["change"]);
            assert_eq!(what.problem(), case["part"].as_str(), "{case}");
        }
        for (login, fits) in [(MOST_LOGIN, true), (MOST_LOGIN + 1, false)] {
            assert_eq!(
                changed(&cards, &json!({"login": login}))
                    .problem()
                    .is_none(),
                fits
            );
        }
    }

    const SERVER: &str = "garden-server";
    const AT: &str = "2026-12-29T15:46:01Z";
    const THEN: u64 = 1_798_559_161;

    struct One(StepRead);

    impl Runs for One {
        fn step(&self, run: &str, name: &str) -> Result<Option<StepRead>, String> {
            Ok((run == "r1" && name == ASKED.question).then(|| self.0.clone()))
        }
        fn step_names(&self, _: &str) -> Result<Option<Vec<String>>, String> {
            Ok(None)
        }
    }

    /// The question about the fixture's card at `card`, answered with `choice`, which nobody signed.
    fn asked(card: usize, choice: &str) -> StepRead {
        let cards = cards();
        let what = changed(&cards, &cards["cards"][card]["change"]);
        StepRead {
            workflow: ASKED.workflow.into(),
            status: "waiting".into(),
            step: Step {
                name: ASKED.question.into(),
                kind: "ask".into(),
                status: "completed".into(),
                result: json!({"choice": choice, "asking": "a1", "answeredBySession": "phone",
                    "answeredAt": "2026-12-29T15:46:01.999Z"}),
                request: json!({"title": "Sign in?", "choices": [ONCE, THREAD, "No"],
                    "kind": ASKED.kind, "data": {"use": what, "body": what.body()}}),
                asking: Some("a1".into()),
            },
        }
    }

    fn read(step: StepRead, phones: &[&Phone], now: u64) -> Result<Yes, String> {
        let keys: Vec<PhoneKey> = phones.iter().map(|phone| phone.key()).collect();
        let confirmed = BTreeSet::from(["phone".to_owned()]);
        agreed(&One(step), "r1", &confirmed, SERVER, &keys, || now)
    }

    #[test]
    fn a_signed_yes_gives_its_use_and_how_long_it_was_given_for() {
        let phone = Phone::new();
        for (card, choice, lasts) in [
            (0, ONCE, Lasts::Once),
            (0, THREAD, Lasts::Thread),
            (1, ONCE, Lasts::Once),
        ] {
            let step = phone.signs(asked(card, choice), SERVER, "r1", AT);
            let yes = read(step, &[&phone], THEN + 3600).unwrap();
            let cards = cards();
            assert_eq!(yes.what, changed(&cards, &cards["cards"][card]["change"]));
            assert_eq!((yes.lasts, yes.signed_at), (lasts, THEN));
        }
        // The phone's clock is 2 minutes ahead: the Yes is as old as V3 Studio's own clock has it.
        let ahead = "2026-12-29T15:48:01Z";
        let mut step = phone.signs(asked(0, ONCE), SERVER, "r1", ahead);
        assert_eq!(read(step.clone(), &[&phone], THEN).unwrap().signed_at, THEN);
        step.step.result["answeredAt"] = Value::Null;
        let why = read(step, &[&phone], THEN).unwrap_err();
        assert!(why.contains("when it was given"), "{why}");
        // A key is for one save, however the question was put.
        let step = phone.signs(asked(1, THREAD), SERVER, "r1", AT);
        let why = read(step, &[&phone], THEN).unwrap_err();
        assert!(why.contains("only for a browser tab"), "{why}");
    }

    #[test]
    fn nothing_but_a_signed_yes_of_the_last_hour_counts() {
        let (phone, other) = (Phone::new(), Phone::new());
        let says = |step: StepRead, now: u64, why: &str| {
            let said = read(step, &[&phone], now).unwrap_err();
            assert!(said.contains(why), "{why}: {said}");
        };
        let right = phone.signs(asked(0, ONCE), SERVER, "r1", AT);
        says(asked(0, ONCE), THEN, "isn't signed by the owner's phone");
        says(asked(0, "No"), THEN, "didn't say Yes");
        says(right.clone(), THEN + 3601, "has run out");
        let none = "none of the owner's phones signed this answer";
        says(other.signs(asked(0, ONCE), SERVER, "r1", AT), THEN, none);
        says(phone.signs(asked(0, ONCE), "other", "r1", AT), THEN, none);
        says(phone.signs(asked(0, ONCE), SERVER, "r2", AT), THEN, none);
        // A Yes to one sign-in, given out as one for the whole thread.
        let mut longer = right.clone();
        longer.step.result["choice"] = THREAD.into();
        says(longer, THEN, none);
        // Another login, put in the place of the one signed, body and all.
        let mut swapped = right.clone();
        let mut what: Use =
            serde_json::from_value(swapped.step.request["data"]["use"].clone()).unwrap();
        what.login += 1;
        swapped.step.request["data"] = json!({"use": what, "body": what.body()});
        says(swapped, THEN, none);
        let alone = read(right, &[], THEN).unwrap_err();
        assert!(alone.contains("no phone is added"), "{alone}");
    }

    #[test]
    fn only_a_live_question_that_showed_exactly_its_use_counts() {
        type Change = fn(&mut StepRead);
        let refused: &[(&str, Change)] = &[
            ("isn't one of", |s| s.workflow = "loop-root-command".into()),
            ("has ended or is paused", |s| s.status = "completed".into()),
            ("isn't a login question", |s| {
                s.step.request["kind"] = "root".into();
            }),
            ("isn't answered", |s| s.step.status = "running".into()),
            ("confirmed sessions", |s| {
                s.step.result["answeredBySession"] = "laptop".into();
            }),
            ("exactly its use", |s| {
                s.step.request["data"]["use"]["login"] = 4.into();
            }),
            ("exactly its use", |s| {
                s.step.request["data"]["use"]["site"] = "other.example".into();
            }),
            ("exactly its use", |s| {
                s.step.request["data"]["use"]["thread"] = "thread-2".into();
            }),
            ("exactly its use", |s| {
                s.step.request["data"]["use"]["target"]["tab"] = "tab-2".into();
            }),
            ("exactly its use", |s| {
                s.step.request["data"]["use"]["target"] =
                    json!({"server": "orders", "header": "X-Api-Key", "scope": "all"});
            }),
            ("exactly its use", |s| {
                let body = &mut s.step.request["data"]["body"];
                *body = format!("{} ", body.as_str().unwrap()).into();
            }),
            ("something else", |s| {
                s.step.request["data"]["note"] = "x".into();
            }),
            ("something else", |s| {
                s.step.request["data"]
                    .as_object_mut()
                    .unwrap()
                    .remove("use");
            }),
            ("use isn't one", |s| {
                s.step.request["data"]["use"]["until"] = 1.into();
            }),
            ("use isn't one", |s| {
                s.step.request["data"]["use"]["target"]["server"] = "orders".into();
            }),
            ("use isn't one", |s| {
                s.step.request["data"]["use"]["target"] = json!(["tab-1"]);
            }),
            ("use isn't one", |s| {
                s.step.request["data"]["use"]["login"] = "3".into();
            }),
            ("isn't one a card can show", |s| {
                s.step.request["data"]["use"]["reason"] = "a\n\nSite: b".into();
            }),
        ];
        // Each is signed as it then is, so the signature never is what fails.
        let phone = Phone::new();
        for (why, change) in refused {
            let mut step = asked(0, ONCE);
            change(&mut step);
            let step = phone.signs(step, SERVER, "r1", AT);
            let said = read(step, &[&phone], THEN).unwrap_err();
            assert!(said.contains(why), "{why}: {said}");
        }
    }

    #[test]
    fn a_use_counts_only_as_v3_studio_asks_for_it() {
        struct Asks(Result<Option<UseRead>, String>);
        impl Runs for Asks {
            fn step(&self, _: &str, _: &str) -> Result<Option<StepRead>, String> {
                Ok(None)
            }
            fn step_names(&self, _: &str) -> Result<Option<Vec<String>>, String> {
                Ok(None)
            }
            fn login_use(&self, _: &str) -> Result<Option<UseRead>, String> {
                self.0.clone()
            }
        }
        let read = |number: &str, run: &str| UseRead {
            number: number.into(),
            run: run.into(),
        };
        let asked = UseRequest {
            number: "a".repeat(64),
            run: "r1".into(),
        };
        let told = |answer| under_way(&Asks(answer), &asked);
        assert!(told(Ok(Some(read(&asked.number, "r1")))).is_ok());
        for answer in [
            Ok(None),
            Err("HTTP 500".into()),
            Ok(Some(read(&asked.number, "r2"))),
            Ok(Some(read(&"b".repeat(64), "r1"))),
        ] {
            assert!(told(answer.clone()).is_err(), "{answer:?}");
        }
    }
}
