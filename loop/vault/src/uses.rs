//! The owner's Yeses to the use of a login: how long each holds, and what it covers. The README's
//! "The use of a login" lists the rules. They are in a file of their own beside the store's, which
//! holds no password, key or code.

use std::collections::BTreeSet;

use serde::Serialize;

use crate::book::Login;
use crate::json::{Json, Object};
use crate::request::Code;

pub const VERSION: u64 = 1;
/// How long a Yes to one use holds, for a sign-in that goes on over more than one page.
pub const ONCE: u64 = 5 * 60;
/// How long a Yes for a whole thread holds at most.
pub const THREAD: u64 = 24 * 60 * 60;
/// How long a Yes is kept after it was taken, so that its run can't give another. The warden takes a
/// signature for an hour, from a phone whose clock is at most 5 minutes ahead.
const KEPT: u64 = 2 * 60 * 60;
const MAX_HOLDS: usize = 1000;
/// Longest name a card shows, in characters.
const SHOWN: usize = 100;

/// Where a login goes: a tab of the server's browser, or a header in an MCP server's settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Target {
    Tab {
        tab: String,
    },
    Server {
        server: String,
        header: String,
        scope: String,
    },
}

/// What V3 Studio's server asks a login's values for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Use {
    pub run: String,
    pub login: u64,
    pub site: String,
    pub thread: String,
    pub target: Target,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Lasts {
    Once,
    Thread,
}

/// A Yes as the warden reads it: what the owner's card showed, and when a phone signed it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Yes {
    pub login: u64,
    /// The login's name and user name as the card showed them.
    pub name: String,
    pub user_name: String,
    pub site: String,
    pub thread: String,
    pub thread_title: String,
    pub project: String,
    pub target: Target,
    pub lasts: Lasts,
    pub signed_at: u64,
}

/// A Yes the store has taken, and its end, which only ever moves nearer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Hold {
    pub run: String,
    #[serde(flatten)]
    pub yes: Yes,
    pub taken: u64,
    pub until: u64,
}

/// The last use of a login that is still in the store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LastUse {
    pub login: u64,
    pub at: u64,
    pub thread_title: String,
    pub project: String,
}

/// All the store keeps about uses, as its file holds it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Uses {
    pub version: u64,
    /// When the owner last ended every Yes. One signed until then counts no more.
    pub ended: u64,
    pub holds: Vec<Hold>,
    pub last: Vec<LastUse>,
}

impl Yes {
    /// The end of this Yes, taken at `taken`.
    fn end(&self, taken: u64) -> u64 {
        match self.lasts {
            Lasts::Once => taken.saturating_add(ONCE),
            Lasts::Thread => taken.min(self.signed_at).saturating_add(THREAD),
        }
    }
}

impl Hold {
    /// Not live either when the clock says it is before the Yes was taken.
    pub fn is_live(&self, now: u64) -> bool {
        self.taken <= now && now < self.until
    }

    fn finish(&mut self) {
        self.until = self.taken;
    }

    /// Whether this Yes, live or not, is for `what`.
    pub fn covers(&self, what: &Use) -> bool {
        let yes = &self.yes;
        self.run == what.run
            && yes.login == what.login
            && yes.site == what.site
            && yes.thread == what.thread
            && match yes.lasts {
                Lasts::Once => yes.target == what.target,
                Lasts::Thread => is_tab(&yes.target) && is_tab(&what.target),
            }
    }

    /// Whether `login` is still the one the owner's card showed, for the site it showed.
    pub fn is_for(&self, login: &Login) -> bool {
        let yes = &self.yes;
        let fields = &login.fields;
        yes.login == login.id
            && yes.name == shown(&fields.name)
            && yes.user_name == shown_user_name(&fields.user_name)
            && fields.sites.contains(&yes.site)
    }
}

fn is_tab(target: &Target) -> bool {
    matches!(target, Target::Tab { .. })
}

impl Uses {
    pub fn empty() -> Self {
        Uses {
            version: VERSION,
            ended: 0,
            holds: Vec::new(),
            last: Vec::new(),
        }
    }

    pub fn hold(&self, run: &str) -> Option<&Hold> {
        self.holds.iter().find(|hold| hold.run == run)
    }

    pub fn live(&self, now: u64) -> impl Iterator<Item = &Hold> {
        self.holds.iter().filter(move |hold| hold.is_live(now))
    }

    pub fn last(&self, login: u64) -> Option<&LastUse> {
        self.last.iter().find(|last| last.login == login)
    }

    /// Takes the Yes of `run`, which can give one only once.
    pub fn take(&mut self, run: &str, yes: Yes, now: u64) -> Result<(), Code> {
        if self.hold(run).is_some() || yes.signed_at <= self.ended {
            return Err(Code::Ended);
        }
        if self.holds.len() >= MAX_HOLDS {
            return Err(Code::Full);
        }
        let hold = Hold {
            run: run.to_owned(),
            taken: now,
            until: yes.end(now),
            yes,
        };
        if !hold.is_live(now) {
            return Err(Code::Ended);
        }
        self.holds.push(hold);
        Ok(())
    }

    /// Uses the Yes of `what`'s run for `login`, if it is live and for just that, and gives back when
    /// it ends. A key goes into an MCP server's settings once, which ends its Yes.
    pub fn spend(&mut self, what: &Use, login: &Login, now: u64) -> Result<u64, Code> {
        let hold = self
            .holds
            .iter_mut()
            .find(|hold| hold.run == what.run)
            .ok_or(Code::NoYes)?;
        if !hold.is_live(now) {
            return Err(Code::Ended);
        }
        if !hold.covers(what) || !hold.is_for(login) {
            return Err(Code::OtherUse);
        }
        let until = hold.until;
        if !is_tab(&what.target) {
            hold.finish();
        }
        let last = LastUse {
            login: login.id,
            at: now,
            thread_title: hold.yes.thread_title.clone(),
            project: hold.yes.project.clone(),
        };
        self.last.retain(|last| last.login != login.id);
        self.last.push(last);
        Ok(until)
    }

    /// Ends every Yes, with those signed until `now` that no use has taken.
    pub fn end_all(&mut self, now: u64) {
        self.ended = self.ended.max(now);
        self.holds.iter_mut().for_each(Hold::finish);
    }

    /// Ends the Yeses given to one thread. False if it had none.
    pub fn end_thread(&mut self, thread: &str) -> bool {
        let mut any = false;
        for hold in &mut self.holds {
            if hold.yes.thread == thread && hold.until != hold.taken {
                hold.finish();
                any = true;
            }
        }
        any
    }

    /// Forgets what counts for nothing any more: a Yes that is over and too old to be given again, and
    /// the last use of a login that is gone.
    pub fn prune(&mut self, logins: &[Login], now: u64) {
        // Not from `signed_at`, which V3 Studio could make as old as it likes.
        self.holds
            .retain(|hold| now < hold.until || now <= hold.taken.saturating_add(KEPT));
        self.last
            .retain(|last| logins.iter().any(|login| login.id == last.login));
    }

    pub fn encode(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("Yeses are plain JSON")
    }

    /// The Yeses that `text` holds; none if it isn't all of what `encode` writes, or an end is later
    /// than its Yes allows.
    pub fn decode(text: &[u8]) -> Option<Uses> {
        let mut members = Json::read(text)?.object()?;
        let list = |members: &mut Object, key| members.take(key)?.list();
        let uses = Uses {
            version: members.take("version")?.count()?,
            ended: members.take("ended")?.count()?,
            holds: list(&mut members, "holds")?
                .into_iter()
                .map(decode_hold)
                .collect::<Option<_>>()?,
            last: list(&mut members, "last")?
                .into_iter()
                .map(decode_last)
                .collect::<Option<_>>()?,
        };
        members.done()?;
        uses.is_sound().then_some(uses)
    }

    fn is_sound(&self) -> bool {
        let mut runs = BTreeSet::new();
        let mut logins = BTreeSet::new();
        self.version == VERSION
            && self.holds.len() <= MAX_HOLDS
            && self.holds.iter().all(|hold| {
                runs.insert(&hold.run)
                    && (hold.until == hold.taken || hold.until == hold.yes.end(hold.taken))
            })
            && self.last.iter().all(|last| logins.insert(last.login))
    }
}

fn decode_hold(json: Json) -> Option<Hold> {
    let mut members = json.object()?;
    let hold = Hold {
        run: members.take("run")?.text()?,
        yes: Yes {
            lasts: Lasts::take(&mut members)?,
            signed_at: members.take("signed_at")?.count()?,
            ..Yes::take_shown(&mut members)?
        },
        taken: members.take("taken")?.count()?,
        until: members.take("until")?.count()?,
    };
    members.done()?;
    Some(hold)
}

fn decode_last(json: Json) -> Option<LastUse> {
    let mut members = json.object()?;
    let last = LastUse {
        login: members.take("login")?.count()?,
        at: members.take("at")?.count()?,
        thread_title: members.take("thread_title")?.text()?,
        project: members.take("project")?.text()?,
    };
    members.done()?;
    Some(last)
}

impl Lasts {
    pub fn take(from: &mut Object) -> Option<Lasts> {
        match from.take("lasts")?.text()?.as_str() {
            "once" => Some(Lasts::Once),
            "thread" => Some(Lasts::Thread),
            _ => None,
        }
    }
}

impl Target {
    pub fn take(from: &mut Object) -> Option<Target> {
        let mut members = from.take("target")?.object()?;
        let target = match members.take("tab") {
            Some(tab) => Target::Tab { tab: tab.text()? },
            None => Target::Server {
                server: members.take("server")?.text()?,
                header: members.take("header")?.text()?,
                scope: members.take("scope")?.text()?,
            },
        };
        members.done()?;
        Some(target)
    }
}

impl Yes {
    /// What a card showed, without how long the Yes lasts and when it was signed.
    pub fn take_shown(from: &mut Object) -> Option<Yes> {
        Some(Yes {
            login: from.take("login")?.count()?,
            name: from.take("name")?.text()?,
            user_name: from.take("user_name")?.text()?,
            site: from.take("site")?.text()?,
            thread: from.take("thread")?.text()?,
            thread_title: from.take("thread_title")?.text()?,
            project: from.take("project")?.text()?,
            target: Target::take(from)?,
            lasts: Lasts::Once,
            signed_at: 0,
        })
    }
}

fn shown_user_name(text: &str) -> String {
    if text.is_empty() {
        String::new()
    } else {
        shown(text)
    }
}

/// A name as a card shows it: `loginShown` of `loop/workflows/lib/loginCard.ts`, to the letter.
/// `loop/warden/tests/login-cards.json` holds both to it.
pub fn shown(text: &str) -> String {
    let mut shown = String::new();
    let mut signs = text.chars().peekable();
    while let Some(sign) = signs.next() {
        let last = shown.chars().next_back();
        let after_word = last.is_some_and(|last| last.is_ascii_alphanumeric());
        if sign.is_whitespace() || sign.is_control() {
            if last.is_some_and(|last| last != ' ') {
                shown.push(' ');
            }
        } else if sign.is_ascii_alphanumeric()
            || ".#,():+@='&-".contains(sign)
            || (sign == '_' && after_word && signs.peek().is_some_and(char::is_ascii_alphanumeric))
            || (sign == '/' && (after_word || last.is_some_and(|last| "._-".contains(last))))
        {
            shown.push(sign);
        } else {
            shown.push('#');
        }
    }
    shown.truncate(SHOWN);
    shown.truncate(shown.trim_end_matches([' ', '_']).len());
    if shown.is_empty() {
        shown.push('#');
    }
    shown
}
