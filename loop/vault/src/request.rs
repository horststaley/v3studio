//! What a request may say, how the warden is asked, and how its answer is read.

use serde::Serialize;

use crate::code::{Key, number_from_1};
use crate::json::{Json, Object};
use crate::uses::{Lasts, Target, Use, Yes};

/// Longest line of a request, and of the warden's answer, in bytes without its newline.
pub const MAX_LINE: usize = 64 * 1024;
/// Deepest nesting of a request, its own object the first. The deepest shape needs 3.
const MAX_DEPTH: usize = 8;

/// Why a request is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code {
    BadRequest,
    InvalidName,
    InvalidSites,
    InvalidUserName,
    InvalidPassword,
    InvalidSetupKey,
    Damaged,
    NotFound,
    Full,
    Unconfirmed,
    Unchecked,
    NotSaved,
    Unsure,
    NoYes,
    Ended,
    OtherUse,
}

impl Code {
    /// Its name and its reason in a refusal. Always the same words, so that a refusal quotes neither
    /// the request nor the store.
    pub fn words(self) -> (&'static str, &'static str) {
        match self {
            Code::BadRequest => ("bad_request", "this is no request the store knows"),
            Code::InvalidName => ("invalid_name", "a name is 1 to 100 characters on one line"),
            Code::InvalidSites => (
                "invalid_sites",
                "a login has 1 to 10 sites, each a host such as shop.example",
            ),
            Code::InvalidUserName => (
                "invalid_user_name",
                "a user name is at most 256 characters on one line",
            ),
            Code::InvalidPassword => (
                "invalid_password",
                "a password or key is 1 to 4096 bytes on one line",
            ),
            Code::InvalidSetupKey => ("invalid_setup_key", "this is no 2-factor setup key"),
            Code::Damaged => (
                "damaged",
                "the store's file is missing or can't be read whole",
            ),
            Code::NotFound => ("not_found", "no login has this id"),
            Code::Full => ("full", "the store is full"),
            Code::Unconfirmed => ("unconfirmed", "no confirmed session asked for this change"),
            Code::Unchecked => ("unchecked", "the warden didn't give an answer that counts"),
            Code::NotSaved => (
                "not_saved",
                "the store couldn't write its file, so nothing changed",
            ),
            Code::Unsure => (
                "unsure",
                "the change is in place, but the disk didn't confirm it",
            ),
            Code::NoYes => (
                "no_yes",
                "the warden found no Yes of the owner's to this use",
            ),
            Code::Ended => ("ended", "the owner's Yes to this use has ended"),
            Code::OtherUse => ("other_use", "the owner's Yes is for another use"),
        }
    }
}

/// A password, API key or setup key. It shows its value to `expose` and the store's file alone.
#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: String) -> Self {
        Secret(value)
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("Secret")
    }
}

#[derive(Debug)]
pub enum Request {
    List,
    File,
    /// `change` is the number V3 Studio's server gave it, for the warden to ask about.
    Change {
        change: String,
        what: Change,
    },
    /// `number` is the one V3 Studio's server gave this use, for the warden to ask about.
    Use {
        number: String,
        what: Use,
    },
    /// Ends the Yeses of one thread, or all of them.
    End {
        thread: Option<String>,
    },
}

#[derive(Debug)]
pub enum Change {
    Add(Fields),
    Edit { id: u64, fields: Edit },
    Delete { id: u64 },
}

impl Change {
    pub fn op(&self) -> &'static str {
        match self {
            Change::Add(_) => "add",
            Change::Edit { .. } => "change",
            Change::Delete { .. } => "delete",
        }
    }

    /// Whether every field keeps its rule; the code of the first that doesn't.
    pub fn check(&self) -> Result<(), Code> {
        match self {
            Change::Add(fields) => fields.check(),
            Change::Edit { fields, .. } => fields.check(),
            Change::Delete { .. } => Ok(()),
        }
    }
}

/// What a person types for a login.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Fields {
    pub name: String,
    pub sites: Vec<String>,
    pub user_name: String,
    pub password: Secret,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup_key: Option<Secret>,
}

/// New values for some of a login's fields; the others stay.
#[derive(Debug, Default)]
pub struct Edit {
    pub name: Option<String>,
    pub sites: Option<Vec<String>>,
    pub user_name: Option<String>,
    pub password: Option<Secret>,
    /// `Some(None)` takes the setup key away.
    pub setup_key: Option<Option<Secret>>,
}

impl Fields {
    pub fn check(&self) -> Result<(), Code> {
        check(
            Some(&self.name),
            Some(&self.sites),
            Some(&self.user_name),
            Some(&self.password),
            self.setup_key.as_ref(),
        )
    }

    /// Reads all of them out of `from`, which must hold a name, sites, a user name and a password.
    pub fn take(from: &mut Object) -> Option<Fields> {
        let edit = Edit::take(from)?;
        Some(Fields {
            name: edit.name?,
            sites: edit.sites?,
            user_name: edit.user_name?,
            password: edit.password?,
            setup_key: edit.setup_key.flatten(),
        })
    }
}

impl Edit {
    fn check(&self) -> Result<(), Code> {
        check(
            self.name.as_deref(),
            self.sites.as_deref(),
            self.user_name.as_deref(),
            self.password.as_ref(),
            self.setup_key.as_ref().and_then(Option::as_ref),
        )
    }

    /// Reads those that `from` holds; none if one is of the wrong type.
    fn take(from: &mut Object) -> Option<Edit> {
        let mut edit = Edit::default();
        if let Some(name) = from.take("name") {
            edit.name = Some(name.text()?);
        }
        if let Some(sites) = from.take("sites") {
            edit.sites = Some(sites.texts()?);
        }
        if let Some(user_name) = from.take("user_name") {
            edit.user_name = Some(user_name.text()?);
        }
        if let Some(password) = from.take("password") {
            edit.password = Some(Secret(password.text()?));
        }
        edit.setup_key = match from.take("setup_key") {
            None => None,
            Some(Json::Null) => Some(None),
            Some(key) => Some(Some(Secret(key.text()?))),
        };
        Some(edit)
    }
}

fn check(
    name: Option<&str>,
    sites: Option<&[String]>,
    user_name: Option<&str>,
    password: Option<&Secret>,
    setup_key: Option<&Secret>,
) -> Result<(), Code> {
    if name.is_some_and(|name| !is_name(name)) {
        Err(Code::InvalidName)
    } else if sites.is_some_and(|sites| !are_sites(sites)) {
        Err(Code::InvalidSites)
    } else if user_name.is_some_and(|name| !is_user_name(name)) {
        Err(Code::InvalidUserName)
    } else if password.is_some_and(|password| !is_password(password.expose())) {
        Err(Code::InvalidPassword)
    } else if setup_key.is_some_and(|key| !is_setup_key(key.expose())) {
        Err(Code::InvalidSetupKey)
    } else {
        Ok(())
    }
}

fn plain(text: &str) -> bool {
    !text.chars().any(char::is_control)
}

pub fn is_name(text: &str) -> bool {
    plain(text) && (1..=100).contains(&text.chars().count())
}

pub fn is_user_name(text: &str) -> bool {
    plain(text) && text.chars().count() <= 256
}

pub fn is_password(text: &str) -> bool {
    plain(text) && (1..=4096).contains(&text.len())
}

pub fn is_setup_key(text: &str) -> bool {
    plain(text) && (1..=1024).contains(&text.len()) && Key::read(text).is_some()
}

pub fn are_sites(sites: &[String]) -> bool {
    (1..=10).contains(&sites.len()) && sites.iter().all(|site| is_site(site))
}

/// `host` or `host:port`, in lower case.
fn is_site(site: &str) -> bool {
    let (host, port) = match site.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (site, None),
    };
    let is_label = |label: &str| {
        (1..=63).contains(&label.len())
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    host.len() <= 253
        && host.split('.').all(is_label)
        && port.is_none_or(|port| number_from_1(port, 65535).is_some())
}

/// The number of a change or a use: 64 lowercase hex digits.
fn is_number(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A run's id: letters, digits and `-`, as V3 Studio makes them.
fn is_run(text: &str) -> bool {
    (1..=100).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// The request a line stands for, its newline taken off; none if its shape is no request's. The
/// fields' own rules are `Change::check`'s.
pub fn read_request(line: &[u8]) -> Option<Request> {
    if line.len() > MAX_LINE {
        return None;
    }
    let json = Json::read(line)?;
    if json.depth() > MAX_DEPTH {
        return None;
    }
    let mut members = json.object()?;
    let op = members.take("op")?.text()?;
    let request = match op.as_str() {
        "list" => Request::List,
        "file" => Request::File,
        "add" | "change" | "delete" => {
            let change = members.take("change")?.text().filter(|c| is_number(c))?;
            let what = if op == "add" {
                let mut login = members.take("login")?.object()?;
                let fields = Fields::take(&mut login)?;
                login.done()?;
                Change::Add(fields)
            } else {
                let id = members.take("id")?.count()?;
                if op == "delete" {
                    Change::Delete { id }
                } else {
                    let mut login = members.take("login")?.object()?;
                    let fields = Edit::take(&mut login)?;
                    login.done()?;
                    Change::Edit { id, fields }
                }
            };
            Request::Change { change, what }
        }
        "use" => Request::Use {
            number: members.take("use")?.text().filter(|n| is_number(n))?,
            what: Use {
                run: members.take("run")?.text().filter(|run| is_run(run))?,
                login: members.take("login")?.count()?,
                site: members.take("site")?.text()?,
                thread: members.take("thread")?.text()?,
                target: Target::take(&mut members)?,
            },
        },
        "end" => Request::End {
            thread: match members.take("thread") {
                None => None,
                Some(thread) => Some(thread.text()?),
            },
        },
        _ => return None,
    };
    members.done()?;
    Some(request)
}

/// The line that asks the warden whether a confirmed session made `change`.
pub fn warden_question(change: &str) -> String {
    format!("{{\"op\":\"confirm\",\"change\":\"{change}\"}}\n")
}

/// The line that asks the warden whether V3 Studio asks for the use `number` of `run` right now.
pub fn use_question(number: &str, run: &str) -> String {
    format!("{{\"op\":\"use\",\"use\":\"{number}\",\"run\":\"{run}\"}}\n")
}

/// The line that asks the warden for the owner's signed Yes in `run`.
pub fn login_question(run: &str) -> String {
    format!("{{\"op\":\"login\",\"run\":\"{run}\"}}\n")
}

/// The confirmed session the warden names, or why the change doesn't count.
pub fn read_warden_answer(answer: Option<&[u8]>) -> Result<String, Code> {
    read_allowed(answer, Code::Unconfirmed, |members| {
        let session = members.take("session")?.text()?;
        let named = (1..=256).contains(&session.len())
            && !session.chars().any(|c| c.is_whitespace() || c.is_control());
        named.then_some(session)
    })
}

/// Whether the warden says that V3 Studio asks for the use.
pub fn read_use_answer(answer: Option<&[u8]>) -> Result<(), Code> {
    read_allowed(answer, Code::NoYes, |_| Some(()))
}

/// The Yes the warden read, or why there is none that counts.
pub fn read_login_answer(answer: Option<&[u8]>) -> Result<Yes, Code> {
    read_allowed(answer, Code::NoYes, |members| {
        let mut login = members.take("login")?.object()?;
        let mut what = login.take("use")?.object()?;
        // For people alone.
        what.take("reason")?.text()?;
        let yes = Yes {
            lasts: Lasts::take(&mut login)?,
            signed_at: login.take("signed_at")?.count()?,
            ..Yes::take_shown(&mut what)?
        };
        what.done()?;
        login.done()?;
        Some(yes)
    })
}

/// What `read` finds in an answer that allows, or `denied` for one that denies. `answer` is the
/// warden's line, the newline taken off; none if no whole line came. A line that `Json` can't read
/// whole is no answer, even if the part it can't read is one that doesn't count.
fn read_allowed<A>(
    answer: Option<&[u8]>,
    denied: Code,
    read: impl FnOnce(&mut Object) -> Option<A>,
) -> Result<A, Code> {
    let read = || {
        let mut members = Json::read(answer.filter(|line| line.len() <= MAX_LINE)?)?.object()?;
        let decision = members.take("decision")?.text()?;
        match decision.as_str() {
            "allow" => read(&mut members).map(Ok),
            "deny" => Some(Err(denied)),
            _ => None,
        }
    };
    read().unwrap_or(Err(Code::Unchecked))
}
