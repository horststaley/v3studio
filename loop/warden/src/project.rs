//! The owner's Yes to setting up a project, read for `v3studio-project add` by the rules a merge's
//! is: the one question of a live setup run, answered from a confirmed session, whose body is
//! exactly the settings it holds. `body` and `problem` are `cardBody` and `cardProblems` of
//! `loop/workflows/lib/projectCard.ts`, to the letter: `tests/project-cards.json` holds both to it.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::config::{Config, GATE_CONTEXT};
use crate::github::{RepoName, setup_permissions};
use crate::runs::{Asked, Runs, owner_yes};
use crate::signed::Signers;

/// The workflow whose runs may set up a project, its one question, and what a Yes is.
pub const WORKFLOW: &str = "loop-project-setup";
pub const QUESTION: &str = "setup";
pub const KIND: &str = "project";
pub const SET_UP: &str = "Set up";
const ASKED: Asked = Asked {
    workflow: WORKFLOW,
    question: QUESTION,
    kind: KIND,
    yes: &[SET_UP],
};

/// V3 Studio's own list of tickets, and GitHub's issues, by their trackers' names.
const OWN_LIST: &str = "v3studio";
const GITHUB: &str = "github";

const LINE: usize = 100;
const TITLE: usize = 200;
const INSTRUCTIONS: usize = 6000;
const TICKET: usize = 4000;
const PACKAGES: usize = 100;
const IMAGE: usize = 16_000;
const CENT: u64 = 10_000;
const DOLLAR: u64 = 1_000_000;

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub project: String,
    pub name: String,
    pub repo: String,
    pub checkout: String,
    pub worktrees: String,
    pub base: String,
    pub daily_usd_micros: u64,
    pub checks: Vec<String>,
    pub builders_change_checks: bool,
    pub planner: Model,
    pub builder: Model,
    pub reviewers: Vec<Model>,
    pub workspace: String,
    /// The Ubuntu packages the server adds to that workspace for this project alone. Left out, the
    /// project keeps what it has, and the card says nothing of them.
    #[serde(
        default,
        deserialize_with = "given",
        skip_serializing_if = "Option::is_none"
    )]
    pub packages: Option<Vec<String>>,
    /// The project's own image file, which that workspace is built from in place of packages.
    #[serde(
        default,
        deserialize_with = "given",
        skip_serializing_if = "Option::is_none"
    )]
    pub image: Option<Image>,
    pub sites: String,
    /// The list its tickets live on. An app from before the choice leaves it out.
    #[serde(
        default,
        deserialize_with = "given",
        skip_serializing_if = "Option::is_none"
    )]
    pub tickets: Option<TicketList>,
    /// The list it leaves for that one; left out for a project nobody had put on one.
    #[serde(
        default,
        deserialize_with = "given",
        skip_serializing_if = "Option::is_none"
    )]
    pub from: Option<TicketList>,
    pub labels: Vec<String>,
    #[serde(deserialize_with = "named")]
    pub started: Option<String>,
    pub done: String,
    pub instructions: String,
    #[serde(deserialize_with = "named")]
    pub first_ticket: Option<Ticket>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Model {
    pub instance_id: String,
    pub model: String,
    /// None and an empty list are one setting.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<ModelOption>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ModelOption {
    pub id: String,
    pub value: OptionValue,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(untagged)]
pub enum OptionValue {
    Switch(bool),
    Word(String),
}

/// An image file in the project's repository, and the text it has at that commit.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Image {
    pub path: String,
    pub commit: String,
    pub text: String,
}

/// One list of tickets: a tracker, and the prefix, repository or team on it.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TicketList {
    pub tracker: String,
    pub scope: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Ticket {
    pub title: String,
    pub body: String,
}

/// A field that may be null but not left out: its absence isn't an answer.
fn named<'de, D, T>(d: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d)
}

/// A field that may be left out but not null.
fn given<'de, D, T>(d: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(d).map(Some)
}

fn small(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'
}

pub(crate) fn all(text: &str, allowed: fn(u8) -> bool) -> bool {
    !text.is_empty() && text.bytes().all(allowed)
}

/// Whether an app could show `text` as something else than it is: a `_` not between letters or
/// digits can open or close emphasis, and a `/` that starts a path or a URL makes a link, which may
/// show its end alone.
fn loose(text: &str) -> bool {
    let bytes = text.as_bytes();
    let at = |at: Option<usize>| at.and_then(|at| bytes.get(at)).copied().unwrap_or(b' ');
    (0..bytes.len()).any(|i| {
        let (before, after) = (at(i.checked_sub(1)), at(Some(i + 1)));
        match bytes[i] {
            b'_' => !(before.is_ascii_alphanumeric() && after.is_ascii_alphanumeric()),
            b'/' => after != b' ' && !(before.is_ascii_alphanumeric() || b"._-".contains(&before)),
            _ => false,
        }
    })
}

/// One line both apps show as written: the signs no Markdown reads, and single spaces.
pub(crate) fn line(text: &str, most: usize) -> bool {
    text.len() <= most
        && text.split(' ').all(|word| {
            all(word, |b| {
                b.is_ascii_alphanumeric() || b"./#,():+@='&_-".contains(&b)
            })
        })
        && !loose(text)
}

/// Text a fenced block shows as written, as `answer::permit_body` takes a policy.
pub(crate) fn fenced(text: &str, most: usize) -> bool {
    text.len() <= most
        && !text.trim_matches([' ', '\t', '\n']).is_empty()
        && text
            .bytes()
            .all(|b| matches!(b, b'\t' | b'\n' | b' '..=b'~') && b != b'`')
        && !text.contains("**")
        && !text.contains("__")
}

fn branch(text: &str) -> bool {
    line(text, LINE)
        && all(text, |b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
        && !text.starts_with('-')
        && !text.contains("..")
        && text.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && !part.ends_with('.')
                && !part.ends_with(".lock")
        })
}

fn repo(text: &str) -> bool {
    line(text, 140) && *text == text.to_ascii_lowercase() && RepoName::parse(text).is_ok()
}

fn folder(text: &str) -> bool {
    text.len() <= 400
        && !text.contains("__")
        && text.strip_prefix('/').is_some_and(|rest| {
            rest.split('/').all(|part| {
                all(part, |b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                    && part != "."
                    && part != ".."
                    && !part.starts_with('-')
            })
        })
}

pub(crate) fn word(text: &str) -> bool {
    text.len() <= LINE
        && all(text, |b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && !loose(text)
}

/// A package's name as Ubuntu has them, which apt can't take for an option, nor a shell for more.
fn package(text: &str) -> bool {
    (2..=100).contains(&text.len())
        && all(text, |b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || b"+.-".contains(&b)
        })
        && !text.starts_with(['+', '.', '-'])
}

impl Image {
    fn shows(&self) -> bool {
        line(&self.path, LINE)
            && !self.path.starts_with('/')
            && folder(&format!("/{}", self.path))
            && self.commit.len() == 40
            && all(&self.commit, |b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            && fenced(&self.text, IMAGE)
    }
}

/// 1 to `most` of them, no two the same.
fn some_unlike<'a>(texts: impl IntoIterator<Item = &'a String>, most: usize) -> bool {
    let mut count = 0;
    let unlike: BTreeSet<&String> = texts.into_iter().inspect(|_| count += 1).collect();
    (1..=most).contains(&count) && unlike.len() == count
}

impl Model {
    fn shows(&self) -> bool {
        let options = &self.options;
        let ids: BTreeSet<&str> = options.iter().map(|option| option.id.as_str()).collect();
        word(&self.instance_id)
            && self.model.len() <= LINE
            && self.model.starts_with(|c: char| c.is_ascii_alphanumeric())
            && all(&self.model, |b| {
                b.is_ascii_alphanumeric() || b"._/:@[]-".contains(&b)
            })
            && !loose(&self.model)
            && options.len() <= 10
            && ids.len() == options.len()
            && options.iter().all(|option| {
                word(&option.id)
                    && match &option.value {
                        OptionValue::Word(value) => word(value),
                        OptionValue::Switch(_) => true,
                    }
            })
    }

    /// As a person knows it: the last part of its name, and its options in words.
    fn words(&self) -> String {
        let last = self
            .model
            .rsplit('/')
            .next()
            .filter(|part| !part.is_empty());
        self.with_options(last.unwrap_or(&self.model).to_owned(), ' ')
    }

    fn exactly(&self) -> String {
        self.with_options(format!("{} on {}", self.model, self.instance_id), '=')
    }

    fn with_options(&self, mut words: String, is: char) -> String {
        for ModelOption { id, value } in &self.options {
            words.push_str(&match value {
                OptionValue::Word(value) => format!(", {id}{is}{value}"),
                OptionValue::Switch(on) => format!(", {id} {}", if *on { "on" } else { "off" }),
            });
        }
        words
    }
}

impl TicketList {
    /// Whether a card can say where it is, and nothing else reads the same.
    fn shows(&self) -> bool {
        let starts =
            |text: &str, first: fn(&u8) -> bool| text.as_bytes().first().is_some_and(first);
        match self.tracker.as_str() {
            OWN_LIST => {
                self.scope.len() <= 20
                    && starts(&self.scope, u8::is_ascii_uppercase)
                    && all(&self.scope, |b| {
                        b.is_ascii_uppercase() || b.is_ascii_digit()
                    })
            }
            GITHUB => repo(&self.scope),
            tracker => {
                tracker.len() <= 40
                    && starts(tracker, u8::is_ascii_lowercase)
                    && all(tracker, small)
                    && line(&self.scope, LINE)
            }
        }
    }

    fn is(&self, other: &Self) -> bool {
        self.tracker == other.tracker && self.scope.eq_ignore_ascii_case(&other.scope)
    }

    /// In plain words, for a list that `shows`.
    fn words(&self) -> String {
        let Self { tracker, scope } = self;
        match tracker.as_str() {
            OWN_LIST => format!("V3 Studio's own list, with numbers that start with {scope}"),
            GITHUB => format!("GitHub's issues of {scope}"),
            _ => {
                let (first, rest) = tracker.split_at(1);
                format!("{scope} in {}{rest}", first.to_ascii_uppercase())
            }
        }
    }
}

impl Settings {
    /// The first setting a card can't show as written, or that isn't one, by its name.
    pub fn problem(&self) -> Option<&'static str> {
        let id = |b: u8| b.is_ascii_alphanumeric() || b == b'-';
        let models: BTreeSet<&str> = self.reviewers.iter().map(|m| m.model.as_str()).collect();
        [
            (
                self.project.len() <= 100 && all(&self.project, id),
                "project",
            ),
            (
                self.name.len() <= 40 && all(&self.name, small) && !self.name.starts_with('-'),
                "name",
            ),
            (repo(&self.repo), "repo"),
            (branch(&self.base), "base"),
            (
                (DOLLAR..=500 * DOLLAR).contains(&self.daily_usd_micros)
                    && self.daily_usd_micros.is_multiple_of(CENT),
                "dailyUsdMicros",
            ),
            (
                some_unlike(&self.checks, 20)
                    && self
                        .checks
                        .iter()
                        .all(|check| line(check, LINE) && check != GATE_CONTEXT),
                "checks",
            ),
            (self.planner.shows(), "planner"),
            (self.builder.shows(), "builder"),
            (
                (1..=6).contains(&self.reviewers.len())
                    && models.len() == self.reviewers.len()
                    && self.reviewers.iter().all(Model::shows),
                "reviewers",
            ),
            (line(&self.workspace, 140), "workspace"),
            (
                self.packages.as_ref().is_none_or(|names| {
                    names.is_empty()
                        || some_unlike(names, PACKAGES) && names.iter().all(|name| package(name))
                }),
                "packages",
            ),
            (
                self.image.as_ref().is_none_or(|image| {
                    self.packages.as_ref().is_none_or(Vec::is_empty) && image.shows()
                }),
                "image",
            ),
            (line(&self.sites, LINE), "sites"),
            (
                some_unlike(&self.labels, 10) && self.labels.iter().all(|l| line(l, LINE)),
                "labels",
            ),
            (
                [&self.tickets, &self.from]
                    .into_iter()
                    .flatten()
                    .all(TicketList::shows),
                "tickets",
            ),
            (
                self.from.as_ref().is_none_or(|from| {
                    self.tickets
                        .as_ref()
                        .is_some_and(|tickets| !tickets.is(from))
                }),
                "tickets",
            ),
            (
                self.started.as_ref().is_none_or(|state| line(state, LINE)),
                "started",
            ),
            (line(&self.done, LINE), "done"),
            (self.started.as_ref() != Some(&self.done), "started"),
            (
                fenced(&self.instructions, INSTRUCTIONS) && !self.instructions.contains("{{"),
                "instructions",
            ),
            (
                self.first_ticket.as_ref().is_none_or(|ticket| {
                    line(&ticket.title, TITLE) && fenced(&ticket.body, TICKET)
                }),
                "firstTicket",
            ),
            (folder(&self.checkout), "checkout"),
            (
                folder(&self.worktrees) && self.worktrees != self.checkout,
                "worktrees",
            ),
        ]
        .into_iter()
        .find_map(|(right, name)| (!right).then_some(name))
    }

    /// The card's text for settings `problem` finds nothing in: what the owner decides on in short
    /// words, then every exact name, so no two settings have one text. Never change a word here alone.
    pub fn body(&self) -> String {
        let mut lines = vec![
            format!("Set up {} for the workflows with exactly this:", self.repo),
            String::new(),
            format!("- Finished changes merge into: {}", self.base),
            format!(
                "- Its agents may spend each day: {}.{:02} US dollars",
                self.daily_usd_micros / DOLLAR,
                self.daily_usd_micros % DOLLAR / CENT
            ),
        ];
        let each = |label: &'static str, values: &[String]| -> Vec<String> {
            values.iter().map(|v| format!("- {label}: {v}")).collect()
        };
        lines.extend(each("Must pass before a merge", &self.checks));
        lines.push(
            if self.builders_change_checks {
                "- Its builders may change the files that define the checks, so look at such a change before you say Yes to it"
            } else {
                "- Its builders may not change the files that define the checks"
            }
            .into(),
        );
        lines.push(format!("- Planner: {}", self.planner.words()));
        lines.push(format!("- Builder: {}", self.builder.words()));
        for (at, reviewer) in self.reviewers.iter().enumerate() {
            lines.push(format!("- Reviewer {}: {}", at + 1, reviewer.words()));
        }
        lines.push(format!("- Workspace: {}", self.workspace));
        let names = self.packages.as_deref().map(|names| names.join(", "));
        if let Some(names) = &names {
            let names = if names.is_empty() { "none" } else { names };
            lines.push(format!("- Ubuntu packages added to it: {names}"));
        }
        if let Some(Image { path, commit, .. }) = &self.image {
            lines.push(format!("- Image file it is built from: {path}"));
            lines.push(format!("- With the files of this commit: {commit}"));
        }
        lines.push(format!("- Sites its agents may reach: {}", self.sites));
        if let Some(tickets) = &self.tickets {
            lines.push(format!("- Its tickets live in: {}", tickets.words()));
        }
        if let Some(from) = &self.from {
            lines.push(format!(
                "- It leaves this list, whose tickets stay there: {}",
                from.words()
            ));
        }
        lines.extend(each("Its tickets have the label", &self.labels));
        lines.push(match &self.started {
            None => "- A ticket stays in its state when work starts".into(),
            Some(state) => format!("- A ticket moves when work starts to: {state}"),
        });
        lines.push(format!(
            "- A ticket moves when it is merged to: {}",
            self.done
        ));
        let block =
            |title: &str, text: &str| ["", title, "", "```text", text, "```"].map(String::from);
        lines.extend(block(
            "What every agent is told about it:",
            &self.instructions,
        ));
        match &self.first_ticket {
            Some(ticket) => lines.extend(block(
                "The first ticket, filed at the end:",
                &format!("{}\n\n{}", ticket.title, ticket.body),
            )),
            None => lines.extend(["", "This files no first ticket."].map(String::from)),
        }
        if names.is_some_and(|names| !names.is_empty()) {
            lines.extend(["", "The server builds that workspace for this project alone, with exactly these packages and what they need, from Ubuntu's own archive."].map(String::from));
        }
        if let Some(image) = &self.image {
            lines.extend(block("What that image file says:", &image.text));
            lines.extend(["", "The server builds that workspace for this project alone, by running this file with the files of that commit. The build may use the internet. The file adds to the workspace: if it changes how a box starts, what V3 Studio tells its agents, or the settings of git and npm, it isn't used. When the workspace itself is a new one, the server builds this same file on it again. A later change to the file needs a new Yes."].map(String::from));
        }
        if let Some(TicketList { tracker, scope }) = &self.tickets
            && tracker == OWN_LIST
        {
            lines.push(String::new());
            lines.push(format!("If V3 Studio's own list has no numbers that start with {scope} yet, or lacks one of those labels, the setup adds them."));
        }
        lines.push(String::new());
        lines.push("GitHub then lets nobody change that branch but the workflows, after the checks and your Yes, and you as the repository's administrator. If the workspace has a box for a project dispatcher and the server keeps homes for them, it gets 20 GiB of the server's disk. The setup doesn't turn the project on. You do that in the workflows' settings.".into());
        lines.extend(["", "The exact names, for the record:", ""].map(String::from));
        lines.push(format!("- Planner: {}", self.planner.exactly()));
        lines.push(format!("- Builder: {}", self.builder.exactly()));
        for (at, reviewer) in self.reviewers.iter().enumerate() {
            lines.push(format!("- Reviewer {}: {}", at + 1, reviewer.exactly()));
        }
        lines.push(format!("- V3 Studio project: {}", self.project));
        lines.push(format!("- Its name in the settings: {}", self.name));
        lines.extend(
            [
                "- Its folder on the server, and the folder of its worktrees:",
                "",
                "```text",
                &self.checkout,
                &self.worktrees,
                "```",
            ]
            .map(String::from),
        );
        lines.join("\n")
    }
}

/// Whether the settings and each model, option, image, list of tickets and ticket in them is an object:
/// serde would also take a list of its fields in their order.
fn names_its_fields(settings: &Value) -> bool {
    fn each(list: &Value) -> impl Iterator<Item = &Value> {
        list.as_array().into_iter().flatten()
    }
    let ticket = &settings["firstTicket"];
    settings.is_object()
        && [&settings["planner"], &settings["builder"]]
            .into_iter()
            .chain(each(&settings["reviewers"]))
            .all(|model| model.is_object() && each(&model["options"]).all(Value::is_object))
        && ["image", "tickets", "from"]
            .into_iter()
            .all(|list| settings.get(list).is_none_or(Value::is_object))
        && (ticket.is_null() || ticket.is_object())
}

/// The settings `value` holds, if it is a project's and a card can show each as written.
pub fn parse(value: &Value) -> Result<Settings, String> {
    // Never serde's words: they quote what the question holds.
    let none = || "the question's settings aren't a project's".to_owned();
    if !names_its_fields(value) {
        return Err(none());
    }
    let settings = Settings::deserialize(value).map_err(|_| none())?;
    match settings.problem() {
        Some(name) => Err(format!("the question's {name} isn't one a card can show")),
        None => Ok(settings),
    }
}

/// The settings the owner said Yes to in `run`, a live run of the setup workflow, or why there
/// are none. `reviewers` is the fewest the gate takes.
pub fn agreed(
    studio: &dyn Runs,
    run: &str,
    confirmed: &BTreeSet<String>,
    reviewers: usize,
) -> Result<Settings, String> {
    let step = owner_yes(studio, run, &ASKED, confirmed, || Signers::NONE)?;
    let data = step.request["data"]
        .as_object()
        .filter(|data| data.len() == 2)
        .ok_or("the question holds something else than settings and a body")?;
    let settings = parse(data.get("settings").unwrap_or(&Value::Null))?;
    if data.get("body").and_then(Value::as_str) != Some(settings.body().as_str()) {
        return Err("the question didn't show the owner exactly its settings".into());
    }
    if settings.reviewers.len() < reviewers {
        return Err(format!("the gate wants {reviewers} reviewers or more"));
    }
    Ok(settings)
}

/// The App as GitHub has it, and its installation on a repo.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppOnRepo {
    /// Its id, and its name in its GitHub address.
    pub id: u64,
    pub slug: String,
    /// The installation that reaches the repo, and what it may do there; None if none does.
    pub installation: Option<(u64, BTreeMap<String, String>)>,
}

/// What `loop-warden project RUN` prints: the settings the owner said Yes to, and whether the
/// App can work in the repo. It writes nothing and changes nothing.
pub fn report(config: &Config, run: &str) -> Result<Value, String> {
    let gate = config
        .gate
        .as_ref()
        .ok_or("the config has no gate, so no Yes counts")?;
    let settings = agreed(
        &config.studio()?,
        run,
        &gate.confirmed_sessions,
        gate.reviewers,
    )?;
    let app = config.app()?.on_repo(&RepoName::parse(&settings.repo)?)?;
    let (installation, lacks) = match &app.installation {
        None => (None, Vec::new()),
        Some((id, has)) => (Some(*id), lacking(has, settings.builders_change_checks)),
    };
    Ok(json!({
        "settings": settings,
        "app": {"id": app.id, "slug": app.slug, "installation": installation, "lacks": lacks},
    }))
}

/// The permissions a project's agents and its gate need that an installation hasn't.
fn lacking(has: &BTreeMap<String, String>, changes_ci: bool) -> Vec<String> {
    setup_permissions(changes_ci)
        .into_iter()
        .filter(|(name, level)| {
            let have = has.get(*name).map(String::as_str);
            !(have == Some("write") || have == Some(level))
        })
        .map(|(name, level)| format!("{name}: {level}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runs::{Step, StepRead};

    fn cards() -> Value {
        serde_json::from_str(include_str!("../tests/project-cards.json")).unwrap()
    }

    /// The fixture's settings with one case's change.
    fn changed(cards: &Value, change: &Value) -> Value {
        let mut settings = cards["settings"].clone();
        for (field, value) in change.as_object().unwrap() {
            settings[field] = value.clone();
        }
        settings
    }

    #[test]
    fn the_cards_are_the_workflow_s_to_the_letter() {
        let cards = cards();
        for case in cards["cards"].as_array().unwrap() {
            let settings: Settings =
                serde_json::from_value(changed(&cards, &case["change"])).unwrap();
            assert_eq!(settings.problem(), None, "{}", case["name"]);
            let body = case["body"].as_array().unwrap();
            let body: Vec<&str> = body.iter().map(|line| line.as_str().unwrap()).collect();
            assert_eq!(settings.body(), body.join("\n"), "{}", case["name"]);
        }
        for case in cards["refused"].as_array().unwrap() {
            let settings: Settings =
                serde_json::from_value(changed(&cards, &case["change"])).unwrap();
            assert_eq!(settings.problem(), case["choice"].as_str(), "{case}");
        }
    }

    #[test]
    fn packages_are_written_out_as_they_were_agreed() {
        let cards = cards();
        let written = |settings: &Settings| serde_json::to_value(settings).unwrap();
        let old = parse(&cards["settings"]).unwrap();
        assert_eq!(old.packages, None);
        assert!(written(&old).get("packages").is_none());
        let longest = "a".repeat(100);
        let most: Vec<String> = (0..100).map(|n| format!("p{n}")).collect();
        let mut bodies = BTreeSet::from([old.body()]);
        for packages in [
            json!([]),
            json!(["none"]),
            json!(["xvfb", "g++"]),
            json!(["g++", "xvfb"]),
            json!(["7zip", "ab", "libstdc++-13-dev", longest]),
            json!(most),
        ] {
            let settings = parse(&changed(&cards, &json!({"packages": packages}))).unwrap();
            assert_eq!(written(&settings)["packages"], packages);
            assert_eq!(parse(&written(&settings)).unwrap(), settings);
            assert!(
                bodies.insert(settings.body()),
                "{packages} has another's body"
            );
        }
    }

    #[test]
    fn every_image_file_has_a_card_of_its_own() {
        let cards = cards();
        let old = parse(&cards["settings"]).unwrap();
        assert!(
            serde_json::to_value(&old).unwrap().get("image").is_none(),
            "an old card says nothing of it"
        );
        let long = "a".repeat(LINE);
        let most = "a".repeat(IMAGE);
        let mut bodies = BTreeSet::from([old.body()]);
        for path in ["Containerfile", ".ci/a-b_c.1", &long] {
            for commit in ["0".repeat(40), "f".repeat(40)] {
                for text in ["FROM a", "FROM a\n", "\n\tFROM a", &most] {
                    let image = json!({"path": path, "commit": commit, "text": text});
                    let settings = parse(&changed(&cards, &json!({"image": image}))).unwrap();
                    let written = serde_json::to_value(&settings).unwrap();
                    assert_eq!(written["image"], image);
                    assert_eq!(parse(&written).unwrap(), settings);
                    assert!(bodies.insert(settings.body()), "{path} {commit} {text:.9}");
                }
            }
        }
    }

    #[test]
    fn every_list_of_tickets_has_a_card_of_its_own() {
        let cards = cards();
        let list = |(tracker, scope): (&str, &str)| json!({"tracker": tracker, "scope": scope});
        let old = parse(&cards["settings"]).unwrap();
        let shown = serde_json::to_value(&old).unwrap();
        assert!(shown.get("tickets").is_none() && shown.get("from").is_none());
        let longest = ("G".repeat(20), "a".repeat(40), "a".repeat(100));
        let lists = [
            ("v3studio", "G"),
            ("v3studio", "GEN2"),
            ("v3studio", &longest.0),
            ("github", "example/engine"),
            ("linear", "GEN"),
            ("linear", "Gen"),
            ("linear", "GEN in Jira"),
            ("jira", "GEN"),
            ("jira", "GitHub's issues of example/engine"),
            (&longest.1, &longest.2),
        ];
        let mut bodies = BTreeSet::from([old.body()]);
        for tickets in lists {
            for from in std::iter::once(None).chain(lists.map(Some)) {
                let mut change = json!({"tickets": list(tickets)});
                if let Some(from) = from {
                    change["from"] = list(from);
                }
                let read = parse(&changed(&cards, &change));
                if from.is_some_and(|(tracker, scope)| {
                    tracker == tickets.0 && scope.eq_ignore_ascii_case(tickets.1)
                }) {
                    assert!(read.is_err(), "{change}");
                    continue;
                }
                let settings = read.unwrap();
                assert_eq!(
                    parse(&serde_json::to_value(&settings).unwrap()).unwrap(),
                    settings
                );
                assert!(
                    bodies.insert(settings.body()),
                    "{change} has another's body"
                );
            }
        }
    }

    #[test]
    fn settings_of_another_shape_are_none() {
        let cards = cards();
        let none = |value: &Value| {
            parse(value) == Err("the question's settings aren't a project's".to_owned())
        };
        assert!(parse(&cards["settings"]).is_ok());
        let builder = |options| {
            let model = json!({"instanceId": "a", "model": "b", "options": options});
            parse(&changed(&cards, &json!({"builder": model}))).unwrap()
        };
        assert_eq!(builder(json!([])), {
            let model = json!({"instanceId": "a", "model": "b"});
            parse(&changed(&cards, &json!({"builder": model}))).unwrap()
        });
        for change in [
            json!({"command": "x"}),
            json!({"dailyUsdMicros": 1.5}),
            json!({"dailyUsdMicros": -1}),
            json!({"dailyUsdMicros": "20000000"}),
            json!({"checks": "Test"}),
            json!({"packages": null}),
            json!({"packages": "g++"}),
            json!({"packages": {}}),
            json!({"packages": ["g++", 1]}),
            json!({"packages": ["g++", null]}),
            json!({"image": null}),
            json!({"image": "loop/Containerfile"}),
            json!({"image": ["loop/Containerfile", "0".repeat(40), "FROM a"]}),
            json!({"image": {"path": "loop/Containerfile", "commit": "0".repeat(40)}}),
            json!({"image": {"path": "loop/Containerfile", "commit": null, "text": "FROM a"}}),
            json!({"image": {"path": "a", "commit": "0".repeat(40), "text": "FROM a", "args": "x"}}),
            json!({"buildersChangeChecks": "false"}),
            json!({"planner": {"instanceId": "a", "model": "b", "image": "c"}}),
            json!({"builder": {"instanceId": "a", "model": "b", "options": [{"id": "x", "value": 1}]}}),
            json!({"planner": ["a", "b"]}),
            json!({"builder": ["a", "b", []]}),
            json!({"reviewers": [{"instanceId": "a", "model": "b"}, ["a", "c"]]}),
            json!({"builder": {"instanceId": "a", "model": "b", "options": [["x", true]]}}),
            json!({"reviewers": [{"instanceId": "a", "model": "b", "options": [["x", "y"]]}]}),
            json!({"firstTicket": ["t", "b"]}),
            json!({"tickets": null}),
            json!({"tickets": "GEN"}),
            json!({"tickets": ["v3studio", "GEN"]}),
            json!({"tickets": {"tracker": "v3studio"}}),
            json!({"tickets": {"tracker": "v3studio", "scope": null}}),
            json!({"tickets": {"tracker": "v3studio", "scope": "GEN", "host": "x"}}),
            json!({"tickets": {"tracker": "v3studio", "scope": "GEN"}, "from": null}),
            json!({"tickets": {"tracker": "v3studio", "scope": "GEN"}, "from": ["linear", "A"]}),
        ] {
            assert!(none(&changed(&cards, &change)), "{change}");
        }
        for field in cards["settings"].as_object().unwrap().keys() {
            let mut settings = cards["settings"].clone();
            settings.as_object_mut().unwrap().remove(field);
            assert!(none(&settings), "{field} left out");
        }
        // All of them as a list, in the order of the fields.
        let named = parse(&changed(
            &cards,
            &json!({
                "packages": [],
                "image": {"path": "a", "commit": "0".repeat(40), "text": "FROM a"},
                "tickets": {"tracker": "v3studio", "scope": "GEN"},
                "from": {"tracker": "linear", "scope": "A"},
            }),
        ))
        .unwrap();
        let listed = json!([
            named.project,
            named.name,
            named.repo,
            named.checkout,
            named.worktrees,
            named.base,
            named.daily_usd_micros,
            named.checks,
            named.builders_change_checks,
            named.planner,
            named.builder,
            named.reviewers,
            named.workspace,
            named.packages,
            named.image,
            named.sites,
            named.tickets,
            named.from,
            named.labels,
            named.started,
            named.done,
            named.instructions,
            named.first_ticket
        ]);
        assert_eq!(Settings::deserialize(&listed).unwrap(), named);
        assert!(none(&listed));
    }

    struct One(StepRead);

    impl Runs for One {
        fn step(&self, run: &str, name: &str) -> Result<Option<StepRead>, String> {
            Ok((run == "r1" && name == QUESTION).then(|| self.0.clone()))
        }
        fn step_names(&self, _: &str) -> Result<Option<Vec<String>>, String> {
            Ok(None)
        }
    }

    fn asked() -> StepRead {
        let settings: Settings = serde_json::from_value(cards()["settings"].clone()).unwrap();
        StepRead {
            workflow: WORKFLOW.into(),
            status: "running".into(),
            step: Step {
                name: QUESTION.into(),
                kind: "ask".into(),
                status: "completed".into(),
                result: json!({"choice": SET_UP, "asking": "a1", "answeredBySession": "phone",
                    "answeredAt": 1}),
                request: json!({"title": "Set up?", "choices": [SET_UP, "No"], "kind": KIND,
                    "data": {"settings": settings, "body": settings.body()}}),
                asking: Some("a1".into()),
            },
        }
    }

    fn read(step: StepRead) -> Result<Settings, String> {
        agreed(&One(step), "r1", &BTreeSet::from(["phone".to_owned()]), 2)
    }

    #[test]
    fn only_the_owner_s_yes_to_exactly_these_settings_counts() {
        assert_eq!(read(asked()).unwrap().repo, "example/engine");
        type Change = fn(&mut StepRead);
        let refused: &[(&str, Change)] = &[
            ("another step", |s| s.step.name = "other".into()),
            ("isn't one of", |s| s.workflow = "ticket".into()),
            ("has ended or is paused", |s| s.status = "completed".into()),
            ("has ended or is paused", |s| s.status = "paused".into()),
            ("has ended or is paused", |s| s.status = "cancelled".into()),
            ("isn't a project question", |s| {
                s.step.request["kind"] = "merge".into();
            }),
            ("isn't a question", |s| s.step.kind = "step".into()),
            ("isn't answered", |s| s.step.status = "running".into()),
            ("didn't say Yes", |s| s.step.result["choice"] = "No".into()),
            ("didn't say Yes", |s| {
                s.step.result["choice"] = "set up".into();
            }),
            ("asking it was given for", |s| {
                s.step.result["asking"] = "a0".into();
            }),
            ("confirmed sessions", |s| {
                s.step.result["answeredBySession"] = "laptop".into();
            }),
            ("no session", |s| {
                s.step.result["answeredBySession"] = Value::Null;
            }),
            ("exactly its settings", |s| {
                s.step.request["data"]["settings"]["dailyUsdMicros"] = 30_000_000.into();
            }),
            ("exactly its settings", |s| {
                s.step.request["data"]["settings"]["packages"] = json!(["g++"]);
            }),
            ("exactly its settings", |s| {
                s.step.request["data"]["settings"]["packages"] = json!([]);
            }),
            ("packages isn't one", |s| {
                s.step.request["data"]["settings"]["packages"] = json!(["-y"]);
            }),
            ("exactly its settings", |s| {
                let body = &mut s.step.request["data"]["body"];
                *body = format!("{} ", body.as_str().unwrap()).into();
            }),
            ("exactly its settings", |s| {
                s.step.request["data"]["body"] = Value::Null;
            }),
            ("something else", |s| {
                s.step.request["data"]["note"] = "x".into();
            }),
            ("something else", |s| {
                s.step.request["data"] = Value::Null;
            }),
            ("aren't a project's", |s| {
                s.step.request["data"]["settings"]["homes"] = "/".into();
            }),
            ("instructions isn't one", |s| {
                s.step.request["data"]["settings"]["instructions"] = "a ` b".into();
            }),
        ];
        for (why, change) in refused {
            let mut step = asked();
            change(&mut step);
            let said = read(step).unwrap_err();
            assert!(said.contains(why), "{why}: {said}");
        }
        let few = agreed(&One(asked()), "r1", &BTreeSet::from(["phone".into()]), 3);
        assert!(few.unwrap_err().contains("3 reviewers"));
        let other = agreed(&One(asked()), "r2", &BTreeSet::from(["phone".into()]), 2);
        assert!(other.unwrap_err().contains("no such run"));
    }

    #[test]
    fn names_what_the_app_may_not_do() {
        let has = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> {
            pairs
                .iter()
                .map(|(name, level)| ((*name).into(), (*level).into()))
                .collect()
        };
        let whole = [
            ("actions", "write"),
            ("checks", "read"),
            ("contents", "write"),
            ("issues", "write"),
            ("metadata", "read"),
            ("pull_requests", "write"),
            ("statuses", "write"),
        ];
        assert!(lacking(&has(&whole), false).is_empty());
        assert_eq!(lacking(&has(&whole), true), ["workflows: write"]);
        assert_eq!(
            lacking(&has(&whole[1..5]), false),
            ["actions: write", "pull_requests: write", "statuses: write"]
        );
    }
}
