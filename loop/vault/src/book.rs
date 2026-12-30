//! The logins, and what a change does to them.

use std::collections::BTreeSet;

use serde::Serialize;

use crate::request::{Change, Code, Edit, Fields};

pub const VERSION: u64 = 1;
const MAX_LOGINS: usize = 500;

/// All the store keeps, as its file holds it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Book {
    pub version: u64,
    /// The recovery key's public half. The file is encrypted for it, beside the server's key.
    pub recovery: String,
    /// The next login's id. It only rises, so no id is used twice.
    pub next_id: u64,
    pub logins: Vec<Login>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Login {
    pub id: u64,
    #[serde(flatten)]
    pub fields: Fields,
}

/// What a list shows of a login.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Shown<'a> {
    pub id: u64,
    pub name: &'a str,
    pub sites: &'a [String],
    pub user_name: &'a str,
    pub has_code: bool,
}

/// The login a change was made to, with the name it has now, or had.
#[derive(Debug, PartialEq, Eq)]
pub struct Changed {
    pub id: u64,
    pub name: String,
}

impl Book {
    pub fn empty(recovery: String) -> Self {
        Book {
            version: VERSION,
            recovery,
            next_id: 1,
            logins: Vec::new(),
        }
    }

    pub fn list(&self) -> Vec<Shown<'_>> {
        fn shown(login: &Login) -> Shown<'_> {
            let Login { id, fields } = login;
            Shown {
                id: *id,
                name: &fields.name,
                sites: &fields.sites,
                user_name: &fields.user_name,
                has_code: fields.setup_key.is_some(),
            }
        }
        self.logins.iter().map(shown).collect()
    }

    pub fn login(&self, id: u64) -> Option<&Login> {
        self.logins.iter().find(|login| login.id == id)
    }

    /// Makes a change whose fields are checked, or leaves the book as it is and says why.
    pub fn apply(&mut self, change: Change) -> Result<Changed, Code> {
        match change {
            Change::Add(fields) => self.add(fields),
            Change::Edit { id, fields } => self.edit(id, fields),
            Change::Delete { id } => self.delete(id),
        }
    }

    pub fn add(&mut self, fields: Fields) -> Result<Changed, Code> {
        if self.logins.len() >= MAX_LOGINS {
            return Err(Code::Full);
        }
        let id = self.next_id;
        self.next_id = id.checked_add(1).ok_or(Code::Full)?;
        let name = fields.name.clone();
        self.logins.push(Login { id, fields });
        Ok(Changed { id, name })
    }

    pub fn edit(&mut self, id: u64, edit: Edit) -> Result<Changed, Code> {
        let at = self.find(id)?;
        let fields = &mut self.logins[at].fields;
        if let Some(name) = edit.name {
            fields.name = name;
        }
        if let Some(sites) = edit.sites {
            fields.sites = sites;
        }
        if let Some(user_name) = edit.user_name {
            fields.user_name = user_name;
        }
        if let Some(password) = edit.password {
            fields.password = password;
        }
        if let Some(setup_key) = edit.setup_key {
            fields.setup_key = setup_key;
        }
        let name = fields.name.clone();
        Ok(Changed { id, name })
    }

    pub fn delete(&mut self, id: u64) -> Result<Changed, Code> {
        let at = self.find(id)?;
        let name = self.logins.remove(at).fields.name;
        Ok(Changed { id, name })
    }

    fn find(&self, id: u64) -> Result<usize, Code> {
        self.logins
            .iter()
            .position(|login| login.id == id)
            .ok_or(Code::NotFound)
    }

    /// Whether it keeps every rule of the store's own. One that doesn't was not written by it.
    pub fn is_sound(&self) -> bool {
        let mut ids = BTreeSet::new();
        self.version == VERSION
            && self.next_id >= 1
            && self.logins.len() <= MAX_LOGINS
            && self.logins.iter().all(|login| {
                (1..self.next_id).contains(&login.id)
                    && ids.insert(login.id)
                    && login.fields.check().is_ok()
            })
    }
}
