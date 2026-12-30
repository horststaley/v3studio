//! One request, from its line to its reply.

use std::sync::{Mutex, PoisonError};

use age::pq::Identity;
use serde::Serialize;

use crate::book::{Book, Changed, Shown};
use crate::request::{Change, Code, Request, read_request, read_warden_answer, warden_question};
use crate::store::{self, Saved};

/// What a request may reach.
pub trait Outside {
    /// The store's file, whole; none if it can't be read.
    fn read(&self) -> Option<Vec<u8>>;
    /// Sends the warden a line and gives back the one it answers with, its newline taken off; none if
    /// no whole line came in time.
    fn ask_warden(&self, line: &str) -> Option<Vec<u8>>;
    fn save(&self, file: &[u8]) -> Saved;
    fn log(&self, line: &str);
}

pub struct Vault<O> {
    key: Identity,
    outside: O,
    /// Held by a change from its read of the file to its log line, so changes go one at a time.
    turn: Mutex<()>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Reply<'a> {
    List {
        ok: bool,
        logins: Vec<Shown<'a>>,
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

impl<O: Outside> Vault<O> {
    pub fn new(key: Identity, outside: O) -> Self {
        Vault {
            key,
            outside,
            turn: Mutex::new(()),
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
        };
        reply.unwrap_or_else(refusal)
    }

    fn list(&self) -> Result<Vec<u8>, Code> {
        let (_, book) = self.read()?;
        Ok(line(&Reply::List {
            ok: true,
            logins: book.list(),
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
