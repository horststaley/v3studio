//! The owner's Yes to one command as root, read for `v3studio-root run` by the rules a merge's is:
//! the one question of a live `loop-root-command` run, answered from a confirmed session at most 15
//! minutes ago and signed by one of the owner's phones, whose body is exactly the command it holds. `body` and `problem` are `rootBody` and
//! `rootProblem` of `loop/workflows/lib/rootCard.ts`, to the letter: `tests/root-cards.json` holds
//! both to it.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::config::Config;
use crate::digest::sha256_hex;
use crate::github::parse_utc;
use crate::phones::{PhoneKey, Phones, server_name};
use crate::project::{all, fenced, line, word};
use crate::runs::{Asked, Runs, owner_yes};
use crate::server::unix_now;
use crate::signed::Signers;

const ASKED: Asked = Asked {
    workflow: "loop-root-command",
    question: "root",
    kind: "root",
    yes: "Run it",
};
/// How long a Yes counts, in seconds.
const COUNTS: u64 = 15 * 60;

const SENTENCE: usize = 300;
const WORDS: usize = 100;
const COMMAND: usize = 1000;
const SCRIPTS: usize = 5;
const NAME: usize = 64;
/// All scripts' texts together.
const TEXTS: usize = 8000;
const MINUTES: u64 = 240;

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Command {
    /// What it does and why, in the agent's words.
    pub does: String,
    pub reason: String,
    /// The server it is for, by its host name.
    pub machine: String,
    /// The program and its arguments.
    pub words: Vec<String>,
    /// The files put into the folder it starts in.
    pub scripts: Vec<Script>,
    pub minutes: u64,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Script {
    pub name: String,
    pub text: String,
}

/// A word as a shell would take it: in single quotes unless every sign in it is a plain one.
fn quoted(word: &str) -> String {
    if all(word, |b| {
        b.is_ascii_alphanumeric() || b"./_+:=@%,-".contains(&b)
    }) {
        word.to_owned()
    } else {
        format!("'{}'", word.replace('\'', r"'\''"))
    }
}

fn block(text: &str) -> String {
    format!("```text\n{text}\n```")
}

impl Command {
    /// The command as the card shows it. No two lists of words read the same.
    fn shown(&self) -> String {
        let words: Vec<String> = self.words.iter().map(|word| quoted(word)).collect();
        words.join(" ")
    }

    /// The first part a card can't show as written, or that is over its limit, by its name.
    pub fn problem(&self) -> Option<&'static str> {
        let names: BTreeSet<&str> = self.scripts.iter().map(|s| s.name.as_str()).collect();
        let texts = self
            .scripts
            .iter()
            .fold(0, |sum: usize, s| sum.saturating_add(s.text.len()));
        [
            (line(&self.does, SENTENCE), "does"),
            (line(&self.reason, SENTENCE), "reason"),
            (
                self.machine.len() <= NAME
                    && all(&self.machine, |b| {
                        b.is_ascii_alphanumeric() || b".-".contains(&b)
                    }),
                "machine",
            ),
            (
                self.words.len() <= WORDS
                    && self.words.first().is_some_and(|program| {
                        !program.starts_with('-')
                            && all(program, |b| {
                                b.is_ascii_alphanumeric() || b"./_+-".contains(&b)
                            })
                    })
                    && !self.words.iter().any(|w| w.contains(['\t', '\n']))
                    && fenced(&self.shown(), COMMAND),
                "command",
            ),
            (
                self.scripts.len() <= SCRIPTS
                    && names.len() == self.scripts.len()
                    && texts <= TEXTS
                    && self.scripts.iter().all(|script| {
                        script.name.len() <= NAME
                            && script.name.starts_with(|c: char| c.is_ascii_alphanumeric())
                            && word(&script.name)
                            && fenced(&script.text, TEXTS)
                    }),
                "scripts",
            ),
            ((1..=MINUTES).contains(&self.minutes), "minutes"),
        ]
        .into_iter()
        .find_map(|(right, name)| (!right).then_some(name))
    }

    /// The card's text for a command `problem` finds nothing in. No two commands have one text.
    /// Never change a word here alone.
    pub fn body(&self) -> String {
        let mut parts = vec![
            format!("What it does, in the agent's words: {}", self.does),
            format!("Why, in the agent's words: {}", self.reason),
            format!("On {}, once, exactly this:", self.machine),
            block(&self.shown()),
        ];
        for Script { name, text } in &self.scripts {
            let digest = sha256_hex(text.as_bytes());
            parts.push(format!("The script {name}, whole, with SHA-256 {digest}:"));
            parts.push(block(text));
        }
        parts.push(format!(
            "It starts in a new folder that only root can change, {}. It gets no input, and is stopped after {}. The agent then sees how it ended and at most the last 4000 characters it printed, so a secret in them reaches the agent. Your Yes counts for 15 minutes, for one start.",
            if self.scripts.is_empty() { "with nothing in it" } else { "with only the above in it" },
            if self.minutes == 1 { "1 minute".to_owned() } else { format!("{} minutes", self.minutes) },
        ));
        parts.push("This has all of the server's rights.".into());
        parts.join("\n\n")
    }
}

/// The command the owner said Yes to in `run`, at most 15 minutes before `now`, or why there is none.
/// One of `phones` must have signed it on this `server`. The clock is read once V3 Studio has answered,
/// so the time that takes counts too.
pub fn agreed(
    studio: &dyn Runs,
    run: &str,
    confirmed: &BTreeSet<String>,
    server: &str,
    phones: &[PhoneKey],
    now: impl Fn() -> u64,
) -> Result<Command, String> {
    let step = owner_yes(studio, run, &ASKED, confirmed, || Signers {
        server,
        phones,
        now: now(),
    })?;
    let answered = step.result["answeredAt"]
        .as_str()
        .and_then(whole_seconds)
        .ok_or("the Yes doesn't say when it was given")?;
    if now().checked_sub(answered).is_none_or(|age| age > COUNTS) {
        return Err("the Yes was not given in the last 15 minutes".into());
    }
    let data = step.request["data"]
        .as_object()
        .filter(|data| data.len() == 2)
        .ok_or("the question holds something else than a command and a body")?;
    // Never serde's words: they quote what the question holds. Written again it must be the same, since
    // serde also reads a list of values as a struct.
    let held = data.get("command").unwrap_or(&Value::Null);
    let command = Command::deserialize(held)
        .ok()
        .filter(|command| json!(command) == *held)
        .ok_or("the question's command isn't one")?;
    if let Some(name) = command.problem() {
        return Err(format!("the question's {name} isn't one a card can show"));
    }
    if data.get("body").and_then(Value::as_str) != Some(command.body().as_str()) {
        return Err("the question didn't show the owner exactly its command".into());
    }
    Ok(command)
}

/// V3 Studio's time, `2026-12-29T15:46:01.123Z`, as Unix seconds, its fraction dropped.
fn whole_seconds(text: &str) -> Option<u64> {
    let whole = text.strip_suffix('Z')?;
    let whole = match whole.split_once('.') {
        Some((whole, fraction)) if all(fraction, |b| b.is_ascii_digit()) => whole,
        Some(_) => return None,
        None => whole,
    };
    // Its fixed places are bytes, so nothing else than ASCII gets there.
    if !whole.is_ascii() {
        return None;
    }
    parse_utc(&format!("{whole}Z"))
}

/// What `loop-warden root RUN` prints: the command the owner said Yes to, and its scripts' digests.
/// It writes nothing and changes nothing.
pub fn report(config: &Config, phones: &Phones, run: &str) -> Result<Value, String> {
    let gate = config
        .gate
        .as_ref()
        .ok_or("the config has no gate, so no Yes counts")?;
    let studio = config.studio()?;
    let command = agreed(
        &studio,
        run,
        &gate.confirmed_sessions,
        &server_name()?,
        &phones.keys(),
        unix_now,
    )?;
    let scripts: Vec<Value> = command
        .scripts
        .iter()
        .map(|Script { name, text }| {
            json!({"name": name, "text": text, "sha256": sha256_hex(text.as_bytes())})
        })
        .collect();
    Ok(json!({
        "machine": command.machine,
        "words": command.words,
        "scripts": scripts,
        "minutes": command.minutes,
    }))
}

#[cfg(test)]
mod tests {
    use std::sync::LazyLock;
    use std::sync::atomic::{AtomicU64, Ordering};

    use ring::rand::SystemRandom;
    use ring::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};

    use super::*;
    use crate::runs::{Step, StepRead};
    use crate::signed::message;

    fn cards() -> Value {
        serde_json::from_str(include_str!("../tests/root-cards.json")).unwrap()
    }

    /// The fixture's command with one case's change.
    fn changed(cards: &Value, change: &Value) -> Command {
        let mut command = cards["command"].clone();
        for (field, value) in change.as_object().unwrap() {
            command[field] = value.clone();
        }
        serde_json::from_value(command).unwrap()
    }

    #[test]
    fn the_cards_are_the_workflow_s_to_the_letter() {
        let cards = cards();
        for case in cards["cards"].as_array().unwrap() {
            let command = changed(&cards, &case["change"]);
            assert_eq!(command.problem(), None, "{}", case["name"]);
            let body = case["body"].as_array().unwrap();
            let body: Vec<&str> = body.iter().map(|line| line.as_str().unwrap()).collect();
            assert_eq!(command.body(), body.join("\n"), "{}", case["name"]);
        }
        for case in cards["refused"].as_array().unwrap() {
            let command = changed(&cards, &case["change"]);
            assert_eq!(command.problem(), case["part"].as_str(), "{case}");
        }
    }

    struct One(StepRead);

    impl Runs for One {
        fn step(&self, run: &str, name: &str) -> Result<Option<StepRead>, String> {
            Ok((run == "r1" && name == ASKED.question).then(|| self.0.clone()))
        }
        fn step_names(&self, _: &str) -> Result<Option<Vec<String>>, String> {
            Ok(None)
        }
    }

    /// 2026-12-29T15:46:01Z, when the fixture's Yes was given.
    const THEN: u64 = 1_798_559_161;

    const SERVER: &str = "garden-server";
    /// The owner's phone, and one that isn't added.
    static PHONE: LazyLock<EcdsaKeyPair> = LazyLock::new(new_phone);
    static OTHER: LazyLock<EcdsaKeyPair> = LazyLock::new(new_phone);

    fn new_phone() -> EcdsaKeyPair {
        let (kind, random) = (&ECDSA_P256_SHA256_ASN1_SIGNING, SystemRandom::new());
        let key = EcdsaKeyPair::generate_pkcs8(kind, &random).unwrap();
        EcdsaKeyPair::from_pkcs8(kind, key.as_ref(), &random).unwrap()
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    /// The question as `phone` signs its answer at `at`, here `server` and `run`.
    fn signed(
        mut read: StepRead,
        phone: &EcdsaKeyPair,
        server: &str,
        run: &str,
        at: &str,
    ) -> StepRead {
        let choice = read.step.result["choice"].as_str().unwrap();
        let bytes = message(server, run, &read.step, choice, at).unwrap();
        let signature = phone.sign(&SystemRandom::new(), &bytes).unwrap();
        read.step.result["signature"] = hex(signature.as_ref()).into();
        read.step.result["signedAt"] = at.into();
        read
    }

    /// As the owner's phone signs it when it is answered.
    fn by_phone(read: StepRead) -> StepRead {
        signed(read, &PHONE, SERVER, "r1", "2026-12-29T15:46:01Z")
    }

    /// The question answered with a Yes that nobody signed.
    fn asked() -> StepRead {
        let cards = cards();
        let command = changed(&cards, &cards["cards"][3]["change"]);
        StepRead {
            workflow: ASKED.workflow.into(),
            status: "running".into(),
            step: Step {
                name: ASKED.question.into(),
                kind: "ask".into(),
                status: "completed".into(),
                result: json!({"choice": ASKED.yes, "asking": "a1", "answeredBySession": "phone",
                    "answeredAt": "2026-12-29T15:46:01.999Z"}),
                request: json!({"title": "Run?", "choices": [ASKED.yes, "No"], "kind": ASKED.kind,
                    "data": {"command": command, "body": command.body()}}),
                asking: Some("a1".into()),
            },
        }
    }

    fn agreed_by(
        studio: &dyn Runs,
        run: &str,
        phones: &[&EcdsaKeyPair],
        now: impl Fn() -> u64,
    ) -> Result<Command, String> {
        let keys = phones.iter().map(|phone| hex(phone.public_key().as_ref()));
        let keys: Vec<PhoneKey> = keys.map(|key| PhoneKey::parse(&key).unwrap()).collect();
        let confirmed = BTreeSet::from(["phone".to_owned()]);
        agreed(studio, run, &confirmed, SERVER, &keys, now)
    }

    fn read(step: StepRead, now: u64) -> Result<Command, String> {
        agreed_by(&One(step), "r1", &[&PHONE], || now)
    }

    #[test]
    fn a_yes_counts_only_as_one_of_the_owner_s_phones_signed_it() {
        let at = "2026-12-29T15:46:01Z";
        let right = by_phone(asked());
        assert!(read(right.clone(), THEN).is_ok());
        let says = |step: StepRead, why: &str| {
            let said = read(step, THEN).unwrap_err();
            assert!(said.contains(why), "{why}: {said}");
        };
        says(asked(), "isn't signed by the owner's phone");
        let none = "none of the owner's phones signed this answer";
        says(signed(asked(), &OTHER, SERVER, "r1", at), none);
        says(signed(asked(), &PHONE, "other-server", "r1", at), none);
        says(signed(asked(), &PHONE, SERVER, "r2", at), none);
        // Signed as the answer to an earlier asking, whose text was the same.
        let mut earlier = asked();
        earlier.step.asking = Some("a0".into());
        let mut again = asked();
        again.step.result = signed(earlier, &PHONE, SERVER, "r1", at).step.result;
        says(again, none);
        // Another command, which V3 Studio put in the place of the one signed, body and all.
        let mut swapped = right.clone();
        let data = &mut swapped.step.request["data"];
        data["command"]["words"][1] = "--none".into();
        let command: Command = serde_json::from_value(data["command"].clone()).unwrap();
        data["body"] = command.body().into();
        says(swapped, none);
        // A Yes made of a signed No.
        let mut no = asked();
        no.step.result["choice"] = "No".into();
        let mut no = by_phone(no);
        says(no.clone(), "didn't say Yes");
        no.step.result["choice"] = ASKED.yes.into();
        says(no, none);
        // An old one that V3 Studio gives out as just answered.
        for (at, counts) in [
            ("2026-12-29T14:46:01Z", true),
            ("2026-12-29T14:46:00Z", false),
        ] {
            let old = read(signed(asked(), &PHONE, SERVER, "r1", at), THEN);
            assert_eq!(old.is_ok(), counts, "{at}");
        }
        // Where no phone is added, no Yes counts.
        let alone = agreed_by(&One(right.clone()), "r1", &[], || THEN).unwrap_err();
        assert!(alone.contains("no phone is added"), "{alone}");
        assert!(agreed_by(&One(right), "r1", &[&OTHER, &PHONE], || THEN).is_ok());
    }

    #[test]
    fn a_yes_counts_for_15_minutes() {
        for now in [THEN, THEN + 1, THEN + 900] {
            let command = read(by_phone(asked()), now).unwrap();
            assert_eq!(command.words, ["./fix_it.sh", "--all"]);
        }
        for now in [THEN - 1, THEN + 901] {
            let said = read(by_phone(asked()), now).unwrap_err();
            assert!(said.contains("last 15 minutes"), "{now}: {said}");
        }
        for now in [0, u64::MAX] {
            assert!(read(by_phone(asked()), now).is_err(), "{now}");
        }
        let at = |time: Value| {
            let mut step = by_phone(asked());
            step.step.result["answeredAt"] = time;
            read(step, THEN)
        };
        assert!(at("2026-12-29T15:46:01Z".into()).is_ok());
        for time in [
            Value::Null,
            json!(THEN),
            "".into(),
            "Z".into(),
            "2026-12-29T15:46:01".into(),
            "2026-12-29T15:46:01.Z".into(),
            "2026-12-29T15:46:01.1.1Z".into(),
            "2026-12-29T15:46:01.5+00:00Z".into(),
            "2026-12-29T15:46:01+01:00".into(),
            "2026-12-29T15:46:0éZ".into(),
            "2026-13-29T15:46:01Z".into(),
        ] {
            let said = at(time.clone()).unwrap_err();
            assert!(said.contains("doesn't say when"), "{time}: {said}");
        }
    }

    #[test]
    fn a_yes_that_ran_out_while_v3_studio_answered_counts_no_more() {
        /// V3 Studio, which takes so many seconds to answer.
        struct Slow(AtomicU64, u64);
        impl Runs for Slow {
            fn step(&self, run: &str, name: &str) -> Result<Option<StepRead>, String> {
                self.0.fetch_add(self.1, Ordering::Relaxed);
                One(by_phone(asked())).step(run, name)
            }
            fn step_names(&self, _: &str) -> Result<Option<Vec<String>>, String> {
                Ok(None)
            }
        }
        let read = |seconds| {
            let studio = Slow(AtomicU64::new(THEN + 895), seconds);
            let now = || studio.0.load(Ordering::Relaxed);
            agreed_by(&studio, "r1", &[&PHONE], now)
        };
        assert!(read(5).is_ok());
        assert!(read(6).unwrap_err().contains("last 15 minutes"));
    }

    #[test]
    fn only_the_owner_s_yes_to_exactly_this_command_counts() {
        type Change = fn(&mut StepRead);
        let refused: &[(&str, Change)] = &[
            ("another step", |s| s.step.name = "other".into()),
            ("isn't one of", |s| s.workflow = "loop-project-setup".into()),
            ("has ended or is paused", |s| s.status = "completed".into()),
            ("has ended or is paused", |s| s.status = "cancelled".into()),
            ("isn't a root question", |s| {
                s.step.request["kind"] = "project".into();
            }),
            ("isn't answered", |s| s.step.status = "running".into()),
            ("didn't say Yes", |s| s.step.result["choice"] = "No".into()),
            ("asking it was given for", |s| {
                s.step.result["asking"] = "a0".into();
            }),
            ("confirmed sessions", |s| {
                s.step.result["answeredBySession"] = "laptop".into();
            }),
            ("no session", |s| {
                s.step.result["answeredBySession"] = Value::Null;
            }),
            ("exactly its command", |s| {
                s.step.request["data"]["command"]["words"][1] = "--none".into();
            }),
            ("exactly its command", |s| {
                s.step.request["data"]["command"]["scripts"][0]["text"] = "true".into();
            }),
            ("exactly its command", |s| {
                s.step.request["data"]["command"]["minutes"] = 239.into();
            }),
            ("exactly its command", |s| {
                s.step.request["data"]["command"]["machine"] = "other".into();
            }),
            ("exactly its command", |s| {
                let body = &mut s.step.request["data"]["body"];
                *body = format!("{} ", body.as_str().unwrap()).into();
            }),
            ("something else", |s| {
                s.step.request["data"]["note"] = "x".into();
            }),
            ("command isn't one", |s| {
                s.step.request["data"]["command"]["folder"] = "/".into();
            }),
            ("command isn't one", |s| {
                s.step.request["data"]["command"]["scripts"][0]["mode"] = 1.into();
            }),
            ("command isn't one", |s| {
                let command = &mut s.step.request["data"]["command"];
                let fields = ["does", "reason", "machine", "words", "scripts", "minutes"];
                *command = fields.map(|field| command[field].clone()).to_vec().into();
            }),
            ("command isn't one", |s| {
                let script = &mut s.step.request["data"]["command"]["scripts"][0];
                *script = json!([script["name"], script["text"]]);
            }),
            ("command isn't one", |s| {
                s.step.request["data"]["command"]["words"] = "reboot".into();
            }),
            ("command isn't one", |s| {
                s.step.request["data"]["command"]["minutes"] = 1.5.into();
            }),
            ("command isn't one a card", |s| {
                s.step.request["data"]["command"]["words"][1] = "a ` b".into();
            }),
        ];
        // Each is signed as it then is, so the signature never is what fails.
        for (why, change) in refused {
            let mut step = asked();
            change(&mut step);
            let said = read(by_phone(step), THEN).unwrap_err();
            assert!(said.contains(why), "{why}: {said}");
        }
        let other = agreed_by(&One(by_phone(asked())), "r2", &[&PHONE], || THEN);
        assert!(other.unwrap_err().contains("no such run"));
    }
}
