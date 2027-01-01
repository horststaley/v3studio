//! One request, from its line to its reply.

use std::sync::{Mutex, PoisonError};

use age::pq::Identity;
use serde::Serialize;

use crate::book::{Book, Changed, Shown};
use crate::code::Key;
use crate::request::{
    Change, Code, Request, login_question, read_login_answer, read_request, read_use_answer,
    read_warden_answer, use_question, warden_question,
};
use crate::store::{self, Saved};
use crate::uses::{Hold, LastUse, Lasts, Target, Use, Uses};

/// What a request may reach.
pub trait Outside {
    /// The store's file, whole; none if it can't be read.
    fn read(&self) -> Option<Vec<u8>>;
    /// Sends the warden a line and gives back the one it answers with, its newline taken off; none if
    /// no whole line came in time.
    fn ask_warden(&self, line: &str) -> Option<Vec<u8>>;
    fn save(&self, file: &[u8]) -> Saved;
    /// The file of the owner's Yeses, whole: none if there is none yet, `Damaged` if it can't be read.
    fn read_uses(&self) -> Result<Option<Vec<u8>>, Code>;
    fn save_uses(&self, file: &[u8]) -> Saved;
    fn log(&self, line: &str);
    /// Seconds since 1970.
    fn now(&self) -> u64;
}

pub struct Vault<O> {
    key: Identity,
    outside: O,
    /// Held by a change from its read of the file to its log line, so changes go one at a time.
    turn: Mutex<()>,
    /// Held from a read of the file of Yeses until it is written, by a use and by an end. Never while
    /// the warden is asked, so that an end waits for nothing.
    uses_turn: Mutex<()>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Reply<'a> {
    List {
        ok: bool,
        logins: Vec<Listed<'a>>,
        /// Left out if the file of Yeses is damaged.
        #[serde(skip_serializing_if = "Option::is_none")]
        yeses: Option<Vec<Held<'a>>>,
    },
    Used {
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        user_name: Option<&'a str>,
        password: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        until: u64,
    },
    File {
        ok: bool,
        file: &'a str,
    },
    Added {
        ok: bool,
        id: u64,
    },
    Done {
        ok: bool,
    },
    Refused {
        ok: bool,
        code: &'a str,
        reason: &'a str,
    },
}

#[derive(Serialize)]
struct Listed<'a> {
    #[serde(flatten)]
    login: Shown<'a>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_use: Option<Last<'a>>,
}

#[derive(Serialize)]
struct Last<'a> {
    at: u64,
    thread_title: &'a str,
    project: &'a str,
}

/// A Yes that holds.
#[derive(Serialize)]
struct Held<'a> {
    run: &'a str,
    login: u64,
    site: &'a str,
    thread: &'a str,
    thread_title: &'a str,
    project: &'a str,
    /// The only tab it is for; left out for a Yes that covers every tab of its thread.
    #[serde(skip_serializing_if = "Option::is_none")]
    tab: Option<&'a str>,
    until: u64,
}

impl<'a> From<&'a LastUse> for Last<'a> {
    fn from(last: &'a LastUse) -> Self {
        Last {
            at: last.at,
            thread_title: &last.thread_title,
            project: &last.project,
        }
    }
}

impl<'a> From<&'a Hold> for Held<'a> {
    fn from(
        Hold {
            run, yes, until, ..
        }: &'a Hold,
    ) -> Self {
        Held {
            run,
            login: yes.login,
            site: &yes.site,
            thread: &yes.thread,
            thread_title: &yes.thread_title,
            project: &yes.project,
            tab: match (yes.lasts, &yes.target) {
                (Lasts::Once, Target::Tab { tab }) => Some(tab),
                _ => None,
            },
            until: *until,
        }
    }
}

impl<O: Outside> Vault<O> {
    pub fn new(key: Identity, outside: O) -> Self {
        Vault {
            key,
            outside,
            turn: Mutex::new(()),
            uses_turn: Mutex::new(()),
        }
    }

    /// The reply to one line, its newline taken off. The reply ends in one.
    pub fn answer(&self, line: &[u8]) -> Vec<u8> {
        let reply = match read_request(line) {
            None => Err(Code::BadRequest),
            Some(Request::List) => self.list(),
            Some(Request::File) => self.file(),
            Some(Request::Change { change, what }) => {
                let _turn = self.turn.lock().unwrap_or_else(PoisonError::into_inner);
                let op = what.op();
                self.change(&change, what).inspect_err(|code| {
                    // An unsure change is in place, and logged as made.
                    if *code != Code::Unsure {
                        self.outside
                            .log(&format!("{op} refused: {}", code.words().0));
                    }
                })
            }
            Some(Request::Use { number, what }) => self.give(&number, &what).inspect_err(|code| {
                self.outside
                    .log(&format!("use refused: {}", code.words().0));
            }),
            Some(Request::End { thread }) => self.end(thread.as_deref()),
        };
        reply.unwrap_or_else(refusal)
    }

    fn list(&self) -> Result<Vec<u8>, Code> {
        let (_, book) = self.read()?;
        let uses = self.read_uses().ok();
        let last_use = |login| uses.as_ref()?.last(login).map(Last::from);
        let now = self.outside.now();
        Ok(line(&Reply::List {
            ok: true,
            logins: book
                .list()
                .into_iter()
                .map(|login| Listed {
                    last_use: last_use(login.id),
                    login,
                })
                .collect(),
            yeses: uses
                .as_ref()
                .map(|uses| uses.live(now).map(Held::from).collect()),
        }))
    }

    fn file(&self) -> Result<Vec<u8>, Code> {
        let (file, _) = self.read()?;
        let file = str::from_utf8(&file).map_err(|_| Code::Damaged)?;
        Ok(line(&Reply::File { ok: true, file }))
    }

    fn change(&self, change: &str, what: Change) -> Result<Vec<u8>, Code> {
        what.check()?;
        let (_, mut book) = self.read()?;
        let op = what.op();
        let Changed { id, name } = book.apply(what)?;
        // Asked last: all else about the change is in order.
        let answer = self.outside.ask_warden(&warden_question(change));
        let session = read_warden_answer(answer.as_deref())?;
        let file = store::seal(&book, &self.key.to_public()).ok_or(Code::NotSaved)?;
        let saved = self.outside.save(&file);
        if saved == Saved::NotSaved {
            return Err(Code::NotSaved);
        }
        let unsure = saved == Saved::Unsure;
        // `{:?}` puts each in quotes and on one line, whatever is in it.
        self.outside.log(&format!(
            "{op} login {id} {name:?}, asked for by session {session:?}{}",
            if unsure { ", unsure" } else { "" }
        ));
        match op {
            _ if unsure => Err(Code::Unsure),
            "add" => Ok(line(&Reply::Added { ok: true, id })),
            _ => Ok(line(&Reply::Done { ok: true })),
        }
    }

    /// Gives a login's values out for a use the owner said Yes to.
    fn give(&self, number: &str, what: &Use) -> Result<Vec<u8>, Code> {
        let answer = self.outside.ask_warden(&use_question(number, &what.run));
        read_use_answer(answer.as_deref())?;
        let taken = self.read_uses()?.hold(&what.run).is_some();
        let yes = if taken {
            None
        } else {
            let answer = self.outside.ask_warden(&login_question(&what.run));
            Some(read_login_answer(answer.as_deref())?)
        };

        let _turn = self
            .uses_turn
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let (_, book) = self.read()?;
        let mut uses = self.read_uses()?;
        let now = self.outside.now();
        // Another use of the same run may have taken its Yes meanwhile.
        if let Some(yes) = yes.filter(|_| uses.hold(&what.run).is_none()) {
            uses.prune(&book.logins, now);
            uses.take(&what.run, yes, now)?;
        }
        let login = book.login(what.login).ok_or(Code::NotFound)?;
        let until = uses.spend(what, login, now)?;
        // On the disk before a value goes out, so that neither a kill nor a power cut gives the Yes again.
        match self.outside.save_uses(&uses.encode()) {
            Saved::Saved => {}
            Saved::NotSaved => return Err(Code::NotSaved),
            Saved::Unsure => return Err(Code::Unsure),
        }
        let hold = uses.hold(&what.run).ok_or(Code::NoYes)?;
        self.outside.log(&format!(
            "use login {} {:?} on {:?}, for the thread {:?} ({:?}) of {:?}, on the Yes of run {}",
            login.id,
            hold.yes.name,
            hold.yes.site,
            hold.yes.thread_title,
            hold.yes.thread,
            hold.yes.project,
            hold.run,
        ));
        let fields = &login.fields;
        let (user_name, code) = match what.target {
            Target::Tab { .. } => (
                Some(fields.user_name.as_str()),
                fields
                    .setup_key
                    .as_ref()
                    .and_then(|key| Key::read(key.expose()))
                    .map(|key| key.code(now)),
            ),
            Target::Server { .. } => (None, None),
        };
        Ok(line(&Reply::Used {
            ok: true,
            user_name,
            password: fields.password.expose(),
            code,
            until,
        }))
    }

    /// Ends the Yeses of one thread, or all of them. Anyone who reaches the store may: it takes away
    /// and gives nothing.
    fn end(&self, thread: Option<&str>) -> Result<Vec<u8>, Code> {
        let _turn = self
            .uses_turn
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let uses = self.read_uses();
        let now = self.outside.now();
        let uses = match thread {
            Some(thread) => {
                let mut uses = uses?;
                if !uses.end_thread(thread) {
                    return Ok(line(&Reply::Done { ok: true }));
                }
                uses
            }
            // This is also the way out of a damaged file: none of it counts any more.
            None => {
                let mut uses = uses.unwrap_or_else(|_| Uses::empty());
                uses.end_all(now);
                uses
            }
        };
        let saved = self.outside.save_uses(&uses.encode());
        self.outside.log(&format!(
            "end {}{}",
            match thread {
                Some(thread) => format!("every Yes of the thread {thread:?}"),
                None => "every Yes".to_owned(),
            },
            match saved {
                Saved::Saved => "",
                Saved::NotSaved => " refused: not_saved",
                Saved::Unsure => ", unsure",
            }
        ));
        match saved {
            Saved::Saved => Ok(line(&Reply::Done { ok: true })),
            Saved::NotSaved => Err(Code::NotSaved),
            Saved::Unsure => Err(Code::Unsure),
        }
    }

    fn read_uses(&self) -> Result<Uses, Code> {
        match self.outside.read_uses()? {
            None => Ok(Uses::empty()),
            Some(file) => Uses::decode(&file).ok_or(Code::Damaged),
        }
    }

    /// The file as it is now, and the book in it.
    fn read(&self) -> Result<(Vec<u8>, Book), Code> {
        let file = self.outside.read().ok_or(Code::Damaged)?;
        let book = store::open(&file, &self.key).ok_or(Code::Damaged)?;
        Ok((file, book))
    }
}

fn line(reply: &impl Serialize) -> Vec<u8> {
    let mut line = serde_json::to_vec(reply).expect("a reply is plain JSON");
    line.push(b'\n');
    line
}

fn refusal(code: Code) -> Vec<u8> {
    let (code, reason) = code.words();
    line(&Reply::Refused {
        ok: false,
        code,
        reason,
    })
}
