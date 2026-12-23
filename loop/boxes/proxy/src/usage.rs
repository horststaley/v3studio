//! What a model route's request costs: which paths a route serves, and the usage read from each
//! answer as it passes, priced by the route's table.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::Value;

/// Most one request may be charged, in millionths of a US dollar, as the warden takes it.
pub const MAX_CHARGE: u64 = 1_000_000_000_000;
/// Most of an answer's JSON body, or of one event of a stream, the proxy reads for its usage.
/// An answer past it has no usage read, and is charged its reservation.
pub const MAX_READ: usize = 8 * 1024 * 1024;
/// Longest model name a price table may hold, as the warden takes it.
pub const MAX_MODEL: usize = 64;

/// The model API a route speaks, which says where an answer's usage is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Api {
    /// Anthropic's Messages API.
    Anthropic,
    /// OpenAI's Responses and Chat Completions APIs.
    OpenAi,
}

/// What a request on a model route is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathKind {
    /// A model's answer, which the provider bills.
    Metered,
    /// Counting tokens or listing models, which it doesn't.
    Free,
}

/// What `method` on `path` is on a route that speaks `api`; `None` for anything else, which a
/// model route refuses, as its cost can't be read (a batch, a file, a background job).
pub fn path_kind(api: Api, method: &str, path: &str) -> Option<PathKind> {
    let path = path.split('?').next().unwrap_or_default();
    let model = |rest: Option<&str>| rest.is_some_and(|id| !id.is_empty() && !id.contains('/'));
    match (api, method, path) {
        (Api::Anthropic, "POST", "/v1/messages") => Some(PathKind::Metered),
        (Api::Anthropic, "POST", "/v1/messages/count_tokens") => Some(PathKind::Free),
        (Api::OpenAi, "POST", "/v1/responses" | "/v1/chat/completions") => Some(PathKind::Metered),
        (Api::OpenAi, "POST", "/v1/responses/input_tokens") => Some(PathKind::Free),
        (_, "GET", "/v1/models") => Some(PathKind::Free),
        (_, "GET", _) if model(path.strip_prefix("/v1/models/")) => Some(PathKind::Free),
        _ => None,
    }
}

/// A model's prices, in millionths of a US dollar per million tokens; a web search's per
/// search. A kind of use with no price makes an answer unpriced.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Price {
    pub input: u64,
    pub output: u64,
    /// Anthropic's 5-minute cache writes.
    pub cache_write: Option<u64>,
    /// Anthropic's 1-hour cache writes.
    pub cache_write_1h: Option<u64>,
    /// Cached input read.
    pub cache_read: Option<u64>,
    pub web_search: Option<u64>,
    /// The most input, cached and written input with it, these prices hold for: past it a
    /// model bills its long-context rates, and the answer is unpriced.
    pub max_input_tokens: Option<u64>,
}

/// A model route's metering: its API, what each request reserves, and its prices.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Metering {
    pub api: Api,
    /// The most one request may cost: reserved before it's sent, and charged in full when its
    /// answer's usage can't be read whole or priced.
    pub reserve_usd_micros: u64,
    /// By model name: an answer's model is priced by its own name, or a name it adds only a
    /// snapshot's date to.
    pub prices: BTreeMap<String, Price>,
}

impl Metering {
    /// Why the metering can't be taken, if it can't.
    pub fn check(&self) -> Result<(), String> {
        if self.reserve_usd_micros == 0 || self.reserve_usd_micros > MAX_CHARGE {
            return Err(format!("reserve_usd_micros must be from 1 to {MAX_CHARGE}"));
        }
        let mut reported = BTreeMap::new();
        for name in self.prices.keys() {
            if !model_name(name) {
                return Err(format!(
                    "prices: {name:?} isn't 1 to {MAX_MODEL} letters, digits, '.', '_', ':', '-' or '/'"
                ));
            }
            if let Some(other) = reported.insert(warden_name(name), name) {
                return Err(format!(
                    "prices: {other:?} and {name:?} are one name to the warden, which reads '/' as ':'"
                ));
            }
        }
        Ok(())
    }

    /// The price of `model`, and the table's name for it: the name itself, or one the model
    /// adds only a date to (`-20250101` or `-2025-01-01`, a provider's snapshot of it). A model
    /// whose name merely starts with a table's name is another model, maybe a dearer one, so
    /// that name prices nothing.
    fn price(&self, model: &str) -> Option<(&str, &Price)> {
        self.prices
            .iter()
            .filter(|(name, _)| {
                model
                    .strip_prefix(name.as_str())
                    .is_some_and(|rest| rest.is_empty() || snapshot_date(rest))
            })
            .max_by_key(|(name, _)| name.len())
            .map(|(name, price)| (name.as_str(), price))
    }
}

/// A snapshot's date after a model's name: `-` and a day of the calendar, as `YYYYMMDD` or
/// `YYYY-MM-DD`.
fn snapshot_date(rest: &str) -> bool {
    // A date is ASCII, and what isn't can't be cut into its parts by bytes.
    if !rest.is_ascii() {
        return false;
    }
    let number = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| s.parse::<u32>().ok())
            .flatten()
    };
    let (year, month, day) = match rest.strip_prefix('-') {
        Some(date) if date.len() == 8 => (&date[..4], &date[4..6], &date[6..]),
        Some(date)
            if date.len() == 10 && date.as_bytes()[4] == b'-' && date.as_bytes()[7] == b'-' =>
        {
            (&date[..4], &date[5..7], &date[8..])
        }
        _ => return false,
    };
    let (Some(year), Some(month), Some(day)) = (number(year), number(month), number(day)) else {
        return false;
    };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    year > 0 && (1..=days).contains(&day)
}

/// A price table's model name as the warden takes one, which holds no `/`: each written `:`,
/// so `accounts/fireworks/models/NAME` is `accounts:fireworks:models:NAME`.
pub fn warden_name(name: &str) -> String {
    name.replace('/', ":")
}

/// A price table's model name: Fireworks' hold `/` (`accounts/fireworks/models/NAME`).
fn model_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_MODEL
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-/".contains(&b))
}

/// The tokens and searches an answer says it used.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Tokens {
    /// Input neither written to nor read from a cache.
    pub input: u64,
    pub output: u64,
    pub cache_write: u64,
    pub cache_write_1h: u64,
    pub cache_read: u64,
    pub web_search: u64,
    /// A part of the use the table can't price: a tool the provider bills by the call, or
    /// tokens it bills at rates of their own.
    pub unpriced: Option<Why>,
}

impl Tokens {
    /// Keeps the larger of each count: a stream's counts only grow.
    fn widen(&mut self, other: &Tokens) {
        self.input = self.input.max(other.input);
        self.output = self.output.max(other.output);
        self.cache_write = self.cache_write.max(other.cache_write);
        self.cache_write_1h = self.cache_write_1h.max(other.cache_write_1h);
        self.cache_read = self.cache_read.max(other.cache_read);
        self.web_search = self.web_search.max(other.web_search);
        if let Some(why) = &other.unpriced {
            self.unprice(why.clone());
        }
    }

    /// Marks a part of the use unpriced, keeping the first reason.
    fn unprice(&mut self, why: Why) {
        self.unpriced.get_or_insert(why);
    }

    /// What these cost at `price`, rounded up, and why not all of it is priced, if it isn't.
    pub fn cost(&self, price: &Price) -> (u64, Option<Why>) {
        let mut unpriced = self.unpriced.clone();
        let mut per_million: u128 = 0;
        let mut add = |count: u64, price: Option<u64>, scale: u128| match price {
            // Saturating: a sum that large is far past the most one request may be charged.
            Some(p) => {
                per_million = per_million
                    .saturating_add((u128::from(count) * u128::from(p)).saturating_mul(scale));
            }
            None if count > 0 => {
                unpriced.get_or_insert(Why::Unpriced("a kind of use its price has no rate for"));
            }
            None => {}
        };
        add(self.input, Some(price.input), 1);
        add(self.output, Some(price.output), 1);
        add(self.cache_write, price.cache_write, 1);
        add(self.cache_write_1h, price.cache_write_1h, 1);
        add(self.cache_read, price.cache_read, 1);
        add(self.web_search, price.web_search, 1_000_000);
        if let Some(max) = price.max_input_tokens {
            let input = self
                .input
                .saturating_add(self.cache_read)
                .saturating_add(self.cache_write)
                .saturating_add(self.cache_write_1h);
            if input > max {
                unpriced.get_or_insert(Why::Unpriced("input past the most its price holds for"));
            }
        }
        let micros = per_million.div_ceil(1_000_000);
        (micros.min(u128::from(MAX_CHARGE)) as u64, unpriced)
    }
}

/// Why a request is charged its reservation, as the log says it: the proxy's own words, and
/// at most a key of the answer's, never a value or any other of its text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Why {
    /// Some of the answer couldn't be read.
    Unread(&'static str),
    /// The usage the answer ends with wasn't read.
    NotWhole,
    /// Some of the use can't be priced by the table.
    Unpriced(&'static str),
    /// A field at this key isn't the standard, which is billed at rates of its own.
    Rate(&'static str),
    /// A field of a kind not known yet, in the object named: its key, if plain.
    Field(&'static str, Option<String>),
}

impl Why {
    fn field(object: &'static str, key: &str) -> Why {
        let plain = !key.is_empty()
            && key.len() <= 64
            && key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
        Why::Field(object, plain.then(|| key.to_owned()))
    }
}

impl std::fmt::Display for Why {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Why::Unread(what) => write!(f, "unread: {what}"),
            Why::NotWhole => f.write_str("the usage it ends with wasn't read"),
            Why::Unpriced(what) => write!(f, "unpriced: {what}"),
            Why::Rate(key) => write!(f, "unpriced: {key} isn't the standard"),
            Why::Field(object, Some(key)) => {
                write!(f, "unpriced: {object} has {key}, a field not known yet")
            }
            Why::Field(object, None) => {
                write!(
                    f,
                    "unpriced: {object} has a field not known yet, by a key not shown"
                )
            }
        }
    }
}

/// How a request's charge was read, as the warden records it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Basis {
    /// The answer's usage, priced.
    Usage,
    /// Nothing the provider bills: the request never reached it, it refused it, or the path is
    /// free.
    Unbilled,
    /// The reservation, or the usage read so far if more: the answer's usage couldn't be read
    /// whole, or priced.
    Reserved,
}

impl Basis {
    pub fn name(self) -> &'static str {
        match self {
            Basis::Usage => "usage",
            Basis::Unbilled => "unbilled",
            Basis::Reserved => "reserved",
        }
    }
}

/// What a request is charged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Charge {
    pub usd_micros: u64,
    pub basis: Basis,
    /// The price table's name for the answer's model, never the answer's own text.
    pub model: Option<String>,
    /// Why it's charged its reservation, when it is.
    pub why: Option<Why>,
}

/// Reads one answer's usage as it passes to the box.
pub struct Reader<'a> {
    metering: &'a Metering,
    kind: PathKind,
    /// Writing the request to the host began.
    sent: bool,
    status: Option<u16>,
    stream: bool,
    /// A JSON body, or a stream's line so far.
    buf: Vec<u8>,
    /// A stream's event's data so far.
    data: Vec<u8>,
    /// Some of the answer couldn't be read: past a bound, or a count that isn't one.
    unread: bool,
    /// Why it couldn't, first.
    why: Option<Why>,
    model: Option<String>,
    tokens: Tokens,
    /// Each attempt the provider made, by its model, when the answer lists them: the most
    /// any object of the answer listed for each.
    attempts: Vec<(Option<String>, Tokens)>,
    /// The usage an answer ends with was read.
    whole: bool,
    /// The box got the answer's body to its end.
    ended: bool,
    /// The body ends when the host closes, so its end can't tell a whole body from a cut one.
    closes: bool,
    /// Some of the answer names usage, read or not.
    named: bool,
    /// An Anthropic stream's `message_delta` was read: its `message_stop` ends it.
    delta: bool,
}

impl<'a> Reader<'a> {
    pub fn new(metering: &'a Metering, kind: PathKind) -> Reader<'a> {
        Reader {
            metering,
            kind,
            sent: false,
            status: None,
            stream: false,
            buf: Vec::new(),
            data: Vec::new(),
            unread: false,
            why: None,
            model: None,
            tokens: Tokens::default(),
            attempts: Vec::new(),
            whole: false,
            ended: false,
            closes: false,
            named: false,
            delta: false,
        }
    }

    /// Writing the request to the host began: from here, the provider may get all of it, and
    /// bill it.
    pub fn sent(&mut self) {
        self.sent = true;
    }

    /// The answer's status, and whether its body is a stream of events.
    pub fn answer(&mut self, status: u16, stream: bool) {
        self.status = Some(status);
        self.stream = stream;
    }

    /// The answer's body has no length and isn't chunked: it ends when the host closes.
    pub fn ends_at_close(&mut self) {
        self.closes = true;
    }

    /// The next piece of the answer's body, as the box gets it.
    pub fn push(&mut self, piece: &[u8]) {
        if self.kind == PathKind::Free || self.unread {
            return;
        }
        if !self.stream {
            if self.buf.len() + piece.len() > MAX_READ {
                self.give_up(Why::Unread("past the most the proxy reads"));
            } else {
                self.buf.extend_from_slice(piece);
            }
            return;
        }
        let mut rest = piece;
        while let Some(end) = rest.iter().position(|b| *b == b'\n') {
            if !self.take(&rest[..end]) {
                return;
            }
            self.line();
            rest = &rest[end + 1..];
        }
        self.take(rest);
    }

    /// The body ended, `delivered` when the box got all of it. What the host sent is read
    /// however the copy ended: JSON cut short isn't JSON, so a body or a last event that
    /// parses is all the host sent of it, even when its last piece failed to reach the box.
    pub fn finish(&mut self, delivered: bool) {
        if self.kind == PathKind::Free || self.unread {
            return;
        }
        self.ended = delivered;
        if self.stream {
            // A stream that ends without its last blank line still ends its last event.
            self.line();
            self.event();
        } else {
            let body = std::mem::take(&mut self.buf);
            self.parse(&body);
        }
    }

    /// Adds `bytes` to the stream's line, unless that passes the bound.
    fn take(&mut self, bytes: &[u8]) -> bool {
        if self.buf.len() + bytes.len() > MAX_READ {
            self.give_up(Why::Unread("past the most the proxy reads"));
            return false;
        }
        self.buf.extend_from_slice(bytes);
        true
    }

    fn give_up(&mut self, why: Why) {
        self.why.get_or_insert(why);
        self.unread = true;
        self.whole = false;
        self.buf = Vec::new();
        self.data = Vec::new();
    }

    /// A whole line of a stream: a field of its event, or the blank line that ends it.
    fn line(&mut self) {
        let mut line = std::mem::take(&mut self.buf);
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        if line.is_empty() {
            self.event();
            return;
        }
        if let Some(value) = line.strip_prefix(b"data:") {
            let value = value.strip_prefix(b" ").unwrap_or(value);
            if self.data.len() + value.len() + 1 > MAX_READ {
                self.give_up(Why::Unread("past the most the proxy reads"));
                return;
            }
            if !self.data.is_empty() {
                self.data.push(b'\n');
            }
            self.data.extend_from_slice(value);
        }
    }

    /// A whole event: its data read for usage, if it names any.
    fn event(&mut self) {
        let data = std::mem::take(&mut self.data);
        if !data.is_empty() {
            self.parse(&data);
        }
    }

    /// A body or an event's data: what names no usage bills nothing, and what names it, or
    /// holds an escape that might, but isn't JSON can't be read.
    fn parse(&mut self, json: &[u8]) {
        let anthropic_stream = self.stream && self.metering.api == Api::Anthropic;
        // An Anthropic stream is read whole at the `message_stop` after the delta its usage
        // ends with: cut between them, it may have more to bill than the delta said.
        if anthropic_stream && crate::http::find(json, b"\"message_stop\"").is_some() {
            let stop = serde_json::from_slice::<Value>(json)
                .is_ok_and(|v| v.get("type").and_then(Value::as_str) == Some("message_stop"));
            self.whole |= stop && self.delta && !self.unread;
        }
        // JSON may spell a key with escapes: what has any is read to see if it names usage. Each
        // of an Anthropic stream's deltas is read, as each must carry its usage.
        // Each of OpenAI's is read for its model and tier, which any part of a stream may name.
        let plain = crate::http::find(json, b"\"usage\"").is_some();
        let delta = anthropic_stream && crate::http::find(json, b"\"message_delta\"").is_some();
        let openai = self.metering.api == Api::OpenAi;
        let named_part = openai
            && (crate::http::find(json, b"\"model\"").is_some()
                || crate::http::find(json, b"\"service_tier\"").is_some());
        if !plain && !delta && !named_part && crate::http::find(json, b"\\u").is_none() {
            return;
        }
        match serde_json::from_slice::<Value>(json) {
            // A key given twice is read as its last, which may say less than the first.
            Ok(_) if serde_json::from_slice::<Unique>(json).is_err() => {
                self.named = true;
                self.give_up(Why::Unread("a key given twice"));
            }
            Ok(value) => {
                let named = names_usage(&value);
                let delta = anthropic_stream
                    && value.get("type").and_then(Value::as_str) == Some("message_delta");
                if !named && !delta && !openai {
                    return;
                }
                self.named |= named;
                self.read(&value);
                self.delta |= delta && !self.unread;
            }
            // What can't be parsed can't be shown not to name usage.
            Err(_) => {
                self.named = true;
                self.give_up(Why::Unread("what may name usage isn't JSON"));
            }
        }
    }

    /// One JSON object of the answer: a whole body, or an event's data.
    fn read(&mut self, value: &Value) {
        let read = match self.metering.api {
            Api::Anthropic => anthropic(value),
            Api::OpenAi => openai(value),
        };
        // Usage on an object the reader doesn't know may be billed: it can't be read.
        let Some(read) = read else {
            if value.get("usage").is_some_and(|u| !u.is_null()) {
                self.give_up(Why::Unread("usage on an object the proxy doesn't know"));
            }
            return;
        };
        match read {
            Ok(found) => {
                // One answer is one model's: an answer naming two can't be priced by either.
                if let Some(model) = found.model {
                    if self.model.as_ref().is_some_and(|seen| *seen != model) {
                        return self.give_up(Why::Unread("it names two models"));
                    }
                    self.model = Some(model);
                }
                self.tokens.widen(&found.tokens);
                // Each event of a stream may list the attempts so far: widen them one by one,
                // and an attempt two events name different models for can't be priced.
                for (at, (model, tokens)) in found.attempts.into_iter().enumerate() {
                    match self.attempts.get_mut(at) {
                        None => self.attempts.push((model, tokens)),
                        Some((seen, _)) if *seen != model => {
                            return self.give_up(Why::Unread("an attempt named for two models"));
                        }
                        Some((_, seen)) => seen.widen(&tokens),
                    }
                }
                self.whole |= found.last;
            }
            Err(Unreadable) => self.give_up(Why::Unread(
                "a count that isn't a whole number, or usage of a shape the proxy doesn't read",
            )),
        }
    }

    /// What the request is charged: its usage, priced, when it was read whole and the table
    /// prices all of it; nothing when the provider bills nothing; otherwise its reservation, or
    /// the usage read so far if that comes to more.
    pub fn charge(&self) -> Charge {
        let reserve = self.metering.reserve_usd_micros;
        let unbilled = Charge {
            usd_micros: 0,
            basis: Basis::Unbilled,
            model: None,
            why: None,
        };
        if self.kind == PathKind::Free || !self.sent {
            return unbilled;
        }
        let priced = self.model.as_deref().and_then(|m| self.metering.price(m));
        let (mut cost, mut unpriced) = match priced {
            Some((_, price)) => self.tokens.cost(price),
            None => (0, Some(Why::Unpriced("the table prices no model it names"))),
        };
        // Every attempt is billed at its own model's prices, and the answer's own usage covers
        // the last alone: the larger of the two counts.
        if !self.attempts.is_empty() {
            let mut attempts = 0u64;
            for (model, tokens) in &self.attempts {
                match model.as_deref().and_then(|m| self.metering.price(m)) {
                    Some((_, price)) => {
                        let (each, why) = tokens.cost(price);
                        attempts = attempts.saturating_add(each);
                        unpriced = unpriced.or(why);
                    }
                    None => {
                        unpriced = unpriced.or(Some(Why::Unpriced(
                            "the table prices no model an attempt names",
                        )));
                    }
                }
            }
            cost = cost.max(attempts.min(MAX_CHARGE));
        }
        let model = priced.map(|(name, _)| name.to_owned());
        let read = self.whole && !self.unread;
        if read && unpriced.is_none() {
            return Charge {
                usd_micros: cost,
                basis: Basis::Usage,
                model,
                why: None,
            };
        }
        // An error answer bills nothing, once all of it was read and none of it names usage: a
        // body that ends at the host's close may have been cut, so it can't be shown whole.
        let refused = self.status.is_some_and(|s| !(200..300).contains(&s));
        if refused && self.ended && !self.closes && !self.unread && !self.named {
            return unbilled;
        }
        let why = match read {
            true => unpriced,
            false => Some(self.why.clone().unwrap_or(Why::NotWhole)),
        };
        Charge {
            usd_micros: cost.max(reserve),
            basis: Basis::Reserved,
            model,
            why,
        }
    }
}

/// A usage count that isn't a whole number, which the answer can't be charged by.
struct Unreadable;

/// What one JSON object of an answer says.
struct Found {
    model: Option<String>,
    tokens: Tokens,
    attempts: Vec<(Option<String>, Tokens)>,
    /// It's the usage the answer ends with.
    last: bool,
}

/// A count at `key` of `object`: none is 0, and anything but a whole number is unreadable.
fn count(object: &Value, key: &str) -> Result<u64, Unreadable> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(0),
        Some(n) => n.as_u64().ok_or(Unreadable),
    }
}

/// A count the protocol always gives at `key`: missing, it's unreadable.
fn required(object: &Value, key: &str) -> Result<u64, Unreadable> {
    object.get(key).and_then(Value::as_u64).ok_or(Unreadable)
}

/// The model an object names: none when it names none, and one that isn't a name can't be read.
fn model_of(object: &Value) -> Result<Option<String>, Unreadable> {
    match object.get("model") {
        None => Ok(None),
        Some(Value::String(model)) => Ok(Some(model.clone())),
        Some(_) => Err(Unreadable),
    }
}

/// Anthropic's Messages API: a message's `usage`, whole or as a stream's `message_start` (the
/// input's) and `message_delta` (the output's, counted so far; the `message_stop` after it ends
/// the stream).
fn anthropic(value: &Value) -> Option<Result<Found, Unreadable>> {
    // What each always counts: a message both, its stream's start the input, and its delta
    // the output.
    let (message, usage, last, input, output): (_, _, _, Count, Count) =
        match value.get("type")?.as_str()? {
            "message" => (value, value.get("usage")?, true, required, required),
            "message_start" => {
                let message = value.get("message")?;
                (message, message.get("usage")?, false, required, count)
            }
            // A delta always carries the usage so far: one without can't be counted.
            "message_delta" => match value.get("usage").filter(|u| !u.is_null()) {
                Some(usage) => (value, usage, false, count, required),
                None => return Some(Err(Unreadable)),
            },
            _ => return None,
        };
    let found = anthropic_usage(usage, input, output).and_then(|tokens| {
        Ok(Found {
            model: model_of(message)?,
            tokens,
            attempts: anthropic_attempts(usage)?,
            last,
        })
    });
    Some(found)
}

/// A fallback's `usage.iterations`: each attempt, the model that ran it and its usage, which is
/// what's billed.
fn anthropic_attempts(usage: &Value) -> Result<Vec<(Option<String>, Tokens)>, Unreadable> {
    let attempts = match usage.get("iterations") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(attempts)) => attempts,
        Some(_) => return Err(Unreadable),
    };
    attempts
        .iter()
        .map(|attempt| {
            let usage = attempt.get("usage").unwrap_or(attempt);
            let tokens = anthropic_usage(usage, required, required)?;
            Ok((model_of(attempt)?, tokens))
        })
        .collect()
}

/// The first part a usage details object counts but those named `priced`: a count that isn't
/// one can't be read.
fn other_parts<'a>(
    details: Option<&'a Value>,
    priced: &[&str],
) -> Result<Option<&'a str>, Unreadable> {
    let Some(details) = details.filter(|d| !d.is_null()) else {
        return Ok(None);
    };
    let details = details.as_object().ok_or(Unreadable)?;
    let mut other = None;
    for (part, n) in details {
        if n.is_null() {
            continue;
        }
        let n = n.as_u64().ok_or(Unreadable)?;
        if n > 0 && !priced.contains(&part.as_str()) {
            other = other.or(Some(part.as_str()));
        }
    }
    Ok(other)
}

/// Whether `value` is missing, null, or one of `allowed`.
fn is_one_of(value: Option<&Value>, allowed: &[&str]) -> bool {
    match value {
        None | Some(Value::Null) => true,
        Some(value) => value.as_str().is_some_and(|v| allowed.contains(&v)),
    }
}

/// Whether a usage details object counts any part past `total`. A count that isn't one can't
/// be read.
fn part_past(details: Option<&Value>, total: u64) -> Result<bool, Unreadable> {
    let Some(details) = details.filter(|d| !d.is_null()) else {
        return Ok(false);
    };
    let mut past = false;
    for n in details.as_object().ok_or(Unreadable)?.values() {
        if !n.is_null() {
            past |= n.as_u64().ok_or(Unreadable)? > total;
        }
    }
    Ok(past)
}

/// The first field a usage object has, beside those named `known` (read on their own), of a
/// kind not known yet, which may be billed at rates of its own: a count but 0, or a field of
/// any other shape but null. A number that isn't a count can't be read.
fn other_fields<'a>(usage: &'a Value, known: &[&str]) -> Result<Option<&'a str>, Unreadable> {
    let mut other = None;
    for (key, value) in usage.as_object().into_iter().flatten() {
        if known.contains(&key.as_str()) {
            continue;
        }
        let new = match value {
            Value::Null => false,
            Value::Number(n) => n.as_u64().ok_or(Unreadable)? > 0,
            _ => true,
        };
        if new {
            other = other.or(Some(key.as_str()));
        }
    }
    Ok(other)
}

/// JSON whose objects name each key once: what parses as this has no key a later one hides.
struct Unique;

impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: serde::Deserializer<'de>>(json: D) -> Result<Self, D::Error> {
        json.deserialize_any(Unique)
    }
}

impl<'de> serde::de::Visitor<'de> for Unique {
    type Value = Unique;

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("JSON")
    }
    fn visit_bool<E>(self, _: bool) -> Result<Unique, E> {
        Ok(Unique)
    }
    fn visit_i64<E>(self, _: i64) -> Result<Unique, E> {
        Ok(Unique)
    }
    fn visit_u64<E>(self, _: u64) -> Result<Unique, E> {
        Ok(Unique)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Unique, E> {
        Ok(Unique)
    }
    fn visit_str<E>(self, _: &str) -> Result<Unique, E> {
        Ok(Unique)
    }
    fn visit_unit<E>(self) -> Result<Unique, E> {
        Ok(Unique)
    }
    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut items: A) -> Result<Unique, A::Error> {
        while items.next_element::<Unique>()?.is_some() {}
        Ok(Unique)
    }
    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut object: A) -> Result<Unique, A::Error> {
        let mut keys = std::collections::HashSet::new();
        while let Some(key) = object.next_key::<String>()? {
            if !keys.insert(key) {
                return Err(serde::de::Error::custom("a key given twice"));
            }
            object.next_value::<Unique>()?;
        }
        Ok(Unique)
    }
}

/// Whether any object in `value` has a `usage` key.
fn names_usage(value: &Value) -> bool {
    match value {
        Value::Object(object) => object
            .iter()
            .any(|(key, value)| key == "usage" || names_usage(value)),
        Value::Array(items) => items.iter().any(names_usage),
        _ => false,
    }
}

type Count = fn(&Value, &str) -> Result<u64, Unreadable>;

fn anthropic_usage(usage: &Value, input: Count, output: Count) -> Result<Tokens, Unreadable> {
    if !usage.is_object() {
        return Err(Unreadable);
    }
    let mut tokens = Tokens {
        input: input(usage, "input_tokens")?,
        output: output(usage, "output_tokens")?,
        cache_read: count(usage, "cache_read_input_tokens")?,
        ..Tokens::default()
    };
    // A field beside these, of a kind not known yet, may be billed at rates of its own. An
    // attempt may name its own kind and model beside its counts.
    let known = [
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
        "cache_creation",
        "server_tool_use",
        "output_tokens_details",
        "service_tier",
        "speed",
        "inference_geo",
        "iterations",
        "type",
        "model",
    ];
    if let Some(key) = other_fields(usage, &known)? {
        tokens.unprice(Why::field("usage", key));
    }
    // A tier but the standard one, fast mode and inference kept to one region are billed at
    // rates of their own, which the table doesn't hold.
    for (key, standard) in [
        ("service_tier", "standard"),
        ("speed", "standard"),
        ("inference_geo", "global"),
    ] {
        if !is_one_of(usage.get(key), &[standard]) {
            tokens.unprice(Why::Rate(key));
        }
    }
    // Thinking is a part of the output, billed as it: a part past it, of a kind not known yet,
    // or that isn't a count can't be priced, and the usage beside it still counts.
    let details = usage.get("output_tokens_details");
    match (
        other_parts(details, &["thinking_tokens"]),
        part_past(details, tokens.output),
    ) {
        (Err(Unreadable), _) | (_, Err(Unreadable)) => tokens.unprice(Why::Unpriced(
            "output_tokens_details holds what isn't a count",
        )),
        (Ok(Some(part)), _) => tokens.unprice(Why::field("output_tokens_details", part)),
        (_, Ok(true)) => tokens.unprice(Why::Unpriced(
            "output_tokens_details counts past output_tokens",
        )),
        (Ok(None), Ok(false)) => {}
    }
    let written = count(usage, "cache_creation_input_tokens")?;
    match usage.get("cache_creation").filter(|c| !c.is_null()) {
        Some(split) => {
            let kinds = ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"];
            if let Some(part) = other_parts(Some(split), &kinds)? {
                tokens.unprice(Why::field("cache_creation", part));
            }
            tokens.cache_write = count(split, "ephemeral_5m_input_tokens")?;
            tokens.cache_write_1h = count(split, "ephemeral_1h_input_tokens")?;
            // Writes the split doesn't name are charged as the dearer kind.
            let named = tokens.cache_write.saturating_add(tokens.cache_write_1h);
            tokens.cache_write_1h = tokens
                .cache_write_1h
                .saturating_add(written.saturating_sub(named));
        }
        None => tokens.cache_write = written,
    }
    if let Some(tools) = usage.get("server_tool_use").filter(|t| !t.is_null()) {
        let Some(tools) = tools.as_object() else {
            return Err(Unreadable);
        };
        for (name, n) in tools {
            let n = match n {
                Value::Null => 0,
                n => n.as_u64().ok_or(Unreadable)?,
            };
            match name.as_str() {
                "web_search_requests" => tokens.web_search = n,
                // Fetched pages are billed as the tokens they add.
                "web_fetch_requests" => {}
                _ if n > 0 => tokens.unprice(Why::field("server_tool_use", name)),
                _ => {}
            }
        }
    }
    Ok(tokens)
}

/// OpenAI's Responses API, a response whole or a stream's `response.completed`,
/// `response.incomplete` or `response.failed`, which end it; or Chat Completions, a completion
/// or the chunk of a stream that carries its usage. The stream's other chunks, and its events
/// that carry the response so far, are read for their model and tier.
fn openai(value: &Value) -> Option<Result<Found, Unreadable>> {
    let kind = value.get("type").and_then(Value::as_str);
    let object = value.get("object").and_then(Value::as_str);
    let response = match (kind, object) {
        (Some(kind), _) if kind.starts_with("response.") => value.get("response")?,
        (_, Some("response" | "chat.completion" | "chat.completion.chunk")) => value,
        _ => return None,
    };
    // A response's usage is its last once it's done: a background one answers queued, and
    // is billed for what it does after.
    let responses = object == Some("response") || kind.is_some_and(|k| k.starts_with("response."));
    let done = matches!(
        response.get("status").and_then(Value::as_str),
        Some("completed" | "incomplete" | "failed")
    );
    let ends = match kind {
        _ if responses && !done => false,
        Some("response.completed" | "response.incomplete" | "response.failed") => true,
        Some(kind) => !kind.starts_with("response."),
        None => true,
    };
    let (mut tokens, last) = match response.get("usage").filter(|u| !u.is_null()) {
        Some(usage) => match openai_usage(response, usage, responses) {
            Ok(tokens) => (tokens, ends),
            Err(e) => return Some(Err(e)),
        },
        None => (Tokens::default(), false),
    };
    // Priority processing is billed at rates of its own, which the table doesn't hold; flex
    // costs less than the table says.
    if !is_one_of(response.get("service_tier"), &["default", "auto", "flex"]) {
        tokens.unprice(Why::Rate("service_tier"));
    }
    Some(Ok(Found {
        model: match model_of(response) {
            Ok(model) => model,
            Err(e) => return Some(Err(e)),
        },
        tokens,
        attempts: Vec::new(),
        last,
    }))
}

fn openai_usage(response: &Value, usage: &Value, responses: bool) -> Result<Tokens, Unreadable> {
    if !usage.is_object() {
        return Err(Unreadable);
    }
    // Chat Completions' names or the Responses API's, never both: which to read is unclear.
    let has = |keys: [&str; 4]| keys.iter().any(|k| usage.get(k).is_some());
    let chat = has([
        "prompt_tokens",
        "completion_tokens",
        "prompt_tokens_details",
        "completion_tokens_details",
    ]);
    let responses_names = has([
        "input_tokens",
        "output_tokens",
        "input_tokens_details",
        "output_tokens_details",
    ]);
    if chat && responses_names {
        return Err(Unreadable);
    }
    let (input, output, details, output_details) = if chat {
        (
            required(usage, "prompt_tokens")?,
            required(usage, "completion_tokens")?,
            usage.get("prompt_tokens_details"),
            usage.get("completion_tokens_details"),
        )
    } else {
        (
            required(usage, "input_tokens")?,
            required(usage, "output_tokens")?,
            usage.get("input_tokens_details"),
            usage.get("output_tokens_details"),
        )
    };
    // The details split the totals: a part billed at other rates (audio, cache writes, or one
    // not known yet) can't be priced as text, nor can a count beside the totals. Cached input
    // is priced as a cache read, and text, reasoning and predictions as any other.
    let known = [
        "prompt_tokens",
        "completion_tokens",
        "prompt_tokens_details",
        "completion_tokens_details",
        "input_tokens",
        "output_tokens",
        "input_tokens_details",
        "output_tokens_details",
        "total_tokens",
    ];
    let field = other_fields(usage, &known)?.map(|key| Why::field("usage", key));
    let part = other_parts(details, &["cached_tokens", "text_tokens"])?
        .map(|part| Why::field("input details", part));
    let output_part = other_parts(
        output_details,
        &[
            "text_tokens",
            "reasoning_tokens",
            "accepted_prediction_tokens",
            "rejected_prediction_tokens",
        ],
    )?
    .map(|part| Why::field("output details", part));
    // The details split the totals: a part past its total contradicts it, so neither can be
    // read (cached input past the input among them).
    if part_past(details, input)? || part_past(output_details, output)? {
        return Err(Unreadable);
    }
    let cached = match details.filter(|d| !d.is_null()) {
        Some(details) => count(details, "cached_tokens")?,
        None => 0,
    };
    // A total past the input and output counts more than they do.
    let past_total = (count(usage, "total_tokens")? > input.saturating_add(output))
        .then_some(Why::Unpriced("total_tokens counts past its parts"));
    let mut tokens = Tokens {
        input: input - cached,
        output,
        cache_read: cached,
        unpriced: field.or(part).or(output_part).or(past_total),
        ..Tokens::default()
    };
    // Hosted tools are billed by the call beside their tokens: web search is priced, and any
    // item but those known to be billed as tokens alone (a message, reasoning, or a call the
    // caller runs itself or on its own server) is charged the reservation.
    match response.get("output") {
        // A completion has none; a response always has one.
        None if !responses => {}
        Some(Value::Array(items)) => {
            for item in items {
                match item.get("type").and_then(Value::as_str) {
                    Some("web_search_call") => tokens.web_search += 1,
                    Some(
                        "message"
                        | "reasoning"
                        | "function_call"
                        | "custom_tool_call"
                        | "local_shell_call"
                        | "apply_patch_call"
                        | "computer_call"
                        | "mcp_call"
                        | "mcp_list_tools"
                        | "mcp_approval_request",
                    ) => {}
                    _ => tokens.unprice(Why::Unpriced(
                        "an output item not known to be billed as tokens alone",
                    )),
                }
            }
        }
        // An `output` that isn't a list can't be shown to hold no billed call.
        _ => tokens.unprice(Why::Unpriced("output isn't a list")),
    }
    Ok(tokens)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn metering(api: Api) -> Metering {
        Metering {
            api,
            reserve_usd_micros: 500_000,
            prices: BTreeMap::from([
                (
                    "model-a".to_owned(),
                    Price {
                        input: 3_000_000,
                        output: 15_000_000,
                        cache_write: Some(3_750_000),
                        cache_write_1h: Some(6_000_000),
                        cache_read: Some(300_000),
                        web_search: Some(10_000),
                        max_input_tokens: None,
                    },
                ),
                (
                    "model-a-mini".to_owned(),
                    Price {
                        input: 1_000_000,
                        output: 1_000_000,
                        ..Price::default()
                    },
                ),
            ]),
        }
    }

    fn read(m: &Metering, status: u16, stream: bool, body: &[u8], whole: bool) -> Charge {
        let mut r = Reader::new(m, PathKind::Metered);
        r.sent();
        r.answer(status, stream);
        r.push(body);
        r.finish(whole);
        r.charge()
    }

    #[test]
    fn knows_each_api_s_paths() {
        use PathKind::*;
        let a = Api::Anthropic;
        assert_eq!(path_kind(a, "POST", "/v1/messages"), Some(Metered));
        assert_eq!(
            path_kind(a, "POST", "/v1/messages?beta=true"),
            Some(Metered)
        );
        assert_eq!(
            path_kind(a, "POST", "/v1/messages/count_tokens"),
            Some(Free)
        );
        assert_eq!(path_kind(a, "GET", "/v1/models"), Some(Free));
        assert_eq!(path_kind(a, "GET", "/v1/models/claude-x"), Some(Free));
        for (method, path) in [
            ("POST", "/v1/messages/batches"),
            ("GET", "/v1/messages/batches/x/results"),
            ("POST", "/v1/messages/"),
            ("GET", "/v1/messages"),
            ("POST", "/v1/files"),
            ("POST", "/v1/responses"),
            ("GET", "/v1/models/a/b"),
            ("GET", "/v1/models/"),
            ("POST", "/v1/models"),
            ("POST", "/V1/messages"),
        ] {
            assert_eq!(path_kind(a, method, path), None, "{method} {path}");
        }
        let o = Api::OpenAi;
        assert_eq!(path_kind(o, "POST", "/v1/responses"), Some(Metered));
        assert_eq!(path_kind(o, "POST", "/v1/chat/completions"), Some(Metered));
        assert_eq!(
            path_kind(o, "POST", "/v1/responses/input_tokens"),
            Some(Free)
        );
        for path in [
            "/v1/batches",
            "/v1/responses/r1",
            "/v1/fine_tuning/jobs",
            "/v1/messages",
        ] {
            assert_eq!(path_kind(o, "POST", path), None, "{path}");
        }
        assert_eq!(path_kind(o, "GET", "/v1/responses/r1"), None);
    }

    #[test]
    fn prices_anthropic_s_answer_whole() {
        let m = metering(Api::Anthropic);
        let body = br#"{"type":"message","model":"model-a-20250101","content":[{"type":"text","text":"\"usage\": {\"input_tokens\": 0}"}],
            "usage":{"input_tokens":1000,"output_tokens":200,"cache_read_input_tokens":10000,"cache_creation_input_tokens":3000,
            "cache_creation":{"ephemeral_5m_input_tokens":1000,"ephemeral_1h_input_tokens":2000},"server_tool_use":{"web_search_requests":2}}}"#;
        let charge = read(&m, 200, false, body, true);
        // 1000×3 + 200×15 + 10000×0.3 + 1000×3.75 + 2000×6 per million, and two searches.
        let micros = (1000 * 3_000_000u64
            + 200 * 15_000_000
            + 10_000 * 300_000
            + 1000 * 3_750_000
            + 2000 * 6_000_000)
            .div_ceil(1_000_000)
            + 2 * 10_000;
        assert_eq!(
            charge,
            Charge {
                usd_micros: micros,
                basis: Basis::Usage,
                model: Some("model-a".into()),
                why: None,
            }
        );
        // The longest name prices it, and only its own snapshots: a name that merely starts
        // with one may be a dearer model's.
        let mini = br#"{"type":"message","model":"model-a-mini-20250101","usage":{"input_tokens":1,"output_tokens":1}}"#;
        let charge = read(&m, 200, false, mini, true);
        assert_eq!((charge.usd_micros, charge.basis), (2, Basis::Usage));
        assert_eq!(charge.model.as_deref(), Some("model-a-mini"));
        for model in [
            "model-a-dear",
            "model-a-5",
            "model-a-5-20250101",
            "model-a-2025-1-01",
            "model-a-20250230",
            "model-a-2025-13-01",
            "model-a-00000000",
            "model-a-2025-02-29",
            "model-a-a\u{20ac}\u{20ac}a",
            "model-a-2025\u{20ac}0101",
            "model-ab",
        ] {
            let other = format!(
                r#"{{"type":"message","model":"{model}","usage":{{"input_tokens":1,"output_tokens":1}}}}"#
            );
            let charge = read(&m, 200, false, other.as_bytes(), true);
            assert_eq!(charge.basis, Basis::Reserved, "{model}");
        }
        for model in [
            "model-a",
            "model-a-20250101",
            "model-a-2025-01-01",
            "model-a-20240229",
            "model-a-2025-12-31",
        ] {
            let own = format!(
                r#"{{"type":"message","model":"{model}","usage":{{"input_tokens":1,"output_tokens":1}}}}"#
            );
            let charge = read(&m, 200, false, own.as_bytes(), true);
            assert_eq!(charge.model.as_deref(), Some("model-a"), "{model}");
        }
        // A field of a kind not known yet may be billed at rates of its own, whatever its
        // shape.
        for new in [
            r#""inference_geo":"us""#,
            r#""some_new_split":{"x_tokens":5}"#,
            r#""some_new_mode":"dear""#,
            r#""some_new_flag":true"#,
            r#""speed":"fast""#,
            r#""speed":"some_new_speed""#,
            r#""speed":1"#,
            r#""some_new_tokens":5"#,
            r#""some_new_tokens":0.5"#,
            r#""cache_creation_input_tokens":1,"cache_creation":{"ephemeral_5m_input_tokens":1,"some_new_input_tokens":1}"#,
        ] {
            let body = format!(
                r#"{{"type":"message","model":"model-a","usage":{{"input_tokens":1,"output_tokens":1,"service_tier":"standard",{new}}}}}"#
            );
            assert_eq!(
                read(&m, 200, false, body.as_bytes(), true).basis,
                Basis::Reserved,
                "{new}"
            );
        }
        let priority = br#"{"type":"message","model":"model-a","usage":{"input_tokens":1,"output_tokens":1,"service_tier":"priority"}}"#;
        assert_eq!(read(&m, 200, false, priority, true).basis, Basis::Reserved);
        let standard = br#"{"type":"message","model":"model-a","usage":{"input_tokens":1,"output_tokens":1,
            "cache_read_input_tokens":0,"cache_creation_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0},
            "server_tool_use":{"web_search_requests":0},"service_tier":"standard","speed":"standard","inference_geo":"global"}}"#;
        assert_eq!(read(&m, 200, false, standard, true).basis, Basis::Usage);
        // So is a fallback attempt run fast.
        let fast = br#"{"type":"message","model":"model-a","usage":{"input_tokens":1,"output_tokens":1,
            "iterations":[{"model":"model-a","input_tokens":1,"output_tokens":1,"speed":"fast"}]}}"#;
        assert_eq!(read(&m, 200, false, fast, true).basis, Basis::Reserved);
        // A key spelled with escapes reads as itself.
        let escaped = br#"{"type":"message","model":"model-a-mini-20250101","\u0075sage":{"input_tokens":1,"output_tokens":1}}"#;
        let charge = read(&m, 200, false, escaped, true);
        assert_eq!((charge.usd_micros, charge.basis), (2, Basis::Usage));
    }

    const STREAM: &[u8] = b"event: message_start\r\n\
data: {\"type\":\"message_start\",\"message\":{\"model\":\"model-a-20250101\",\"usage\":{\"input_tokens\":100,\"cache_read_input_tokens\":50,\"output_tokens\":1}}}\r\n\r\n\
event: content_block_delta\n\
data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"\\\"usage\\\":{\\\"output_tokens\\\":0}\\n\\ndata: {}\"}}\n\n\
event: message_delta\n\
data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":300}}\n\n\
event: message_stop\n\
data: {\"type\":\"message_stop\"}\n\n";

    #[test]
    fn reads_anthropic_s_stream_in_any_pieces() {
        let m = metering(Api::Anthropic);
        let expected = (100u64 * 3_000_000 + 50 * 300_000 + 300 * 15_000_000).div_ceil(1_000_000);
        for size in [1, 2, 3, 7, 64, STREAM.len()] {
            let mut r = Reader::new(&m, PathKind::Metered);
            r.sent();
            r.answer(200, true);
            for piece in STREAM.chunks(size) {
                r.push(piece);
            }
            r.finish(true);
            let charge = r.charge();
            assert_eq!(charge.basis, Basis::Usage, "pieces of {size}");
            assert_eq!(charge.usd_micros, expected, "pieces of {size}");
        }
    }

    #[test]
    fn prices_a_stream_whose_delta_splits_out_its_thinking() {
        let m = metering(Api::Anthropic);
        let stream = b"event: message_start\n\
data: {\"type\":\"message_start\",\"message\":{\"model\":\"model-a-20250101\",\"id\":\"msg_01\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[],\"stop_reason\":null,\"stop_sequence\":null,\"usage\":{\"input_tokens\":2,\"cache_creation_input_tokens\":24424,\"cache_read_input_tokens\":0,\"cache_creation\":{\"ephemeral_5m_input_tokens\":24424,\"ephemeral_1h_input_tokens\":0},\"output_tokens\":1,\"service_tier\":\"standard\"}}}\n\n\
event: message_delta\n\
data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",\"stop_sequence\":null},\"usage\":{\"input_tokens\":2,\"cache_creation_input_tokens\":24424,\"cache_read_input_tokens\":0,\"output_tokens\":191,\"output_tokens_details\":{\"thinking_tokens\":14}}}\n\n\
event: message_stop\n\
data: {\"type\":\"message_stop\"}\n\n";
        let charge = read(&m, 200, true, stream, true);
        let micros = (2u64 * 3_000_000 + 24_424 * 3_750_000 + 191 * 15_000_000).div_ceil(1_000_000);
        assert_eq!((charge.usd_micros, charge.basis), (micros, Basis::Usage));
        // Thinking past the output the delta counts can't be priced.
        let past = String::from_utf8_lossy(stream)
            .replace("\"thinking_tokens\":14", "\"thinking_tokens\":192");
        let charge = read(&m, 200, true, past.as_bytes(), true);
        assert_eq!(
            (charge.usd_micros, charge.basis),
            (500_000, Basis::Reserved)
        );
    }

    #[test]
    fn output_tokens_details_split_the_output_strictly() {
        let m = metering(Api::Anthropic);
        let message = |details: &str| {
            format!(
                r#"{{"type":"message","model":"model-a","usage":{{"input_tokens":10,"output_tokens":100,"output_tokens_details":{details}}}}}"#
            )
        };
        let plain = (10u64 * 3_000_000 + 100 * 15_000_000).div_ceil(1_000_000);
        // Thinking is a part of the output, up to all of it, and adds nothing to its cost.
        for details in [
            r#"{"thinking_tokens":14}"#,
            r#"{"thinking_tokens":100}"#,
            r#"{"thinking_tokens":0}"#,
            r#"{"thinking_tokens":null}"#,
            r#"{"some_new_tokens":0}"#,
            "{}",
            "null",
        ] {
            let charge = read(&m, 200, false, message(details).as_bytes(), true);
            assert_eq!(
                (charge.usd_micros, charge.basis, charge.why),
                (plain, Basis::Usage, None),
                "{details}"
            );
        }
        // A part past the output, or of a kind not known yet, can't be priced; a part that
        // isn't a count can't be read.
        for (details, why) in [
            (
                r#"{"thinking_tokens":101}"#,
                Why::Unpriced("output_tokens_details counts past output_tokens"),
            ),
            (
                r#"{"thinking_tokens":1,"some_new_tokens":1}"#,
                Why::Field("output_tokens_details", Some("some_new_tokens".into())),
            ),
            (
                r#"{"some_new_tokens":101}"#,
                Why::Field("output_tokens_details", Some("some_new_tokens".into())),
            ),
        ] {
            let charge = read(&m, 200, false, message(details).as_bytes(), true);
            assert_eq!(
                (charge.usd_micros, charge.basis, charge.why),
                (500_000, Basis::Reserved, Some(why)),
                "{details}"
            );
        }
        for details in [
            r#"{"thinking_tokens":1.5}"#,
            r#"{"thinking_tokens":-1}"#,
            r#"{"thinking_tokens":"14"}"#,
            r#"{"thinking_tokens":{"x":1}}"#,
            r#"{"some_new_tokens":true}"#,
            "[14]",
            "14",
            r#""thinking""#,
        ] {
            let charge = read(&m, 200, false, message(details).as_bytes(), true);
            assert_eq!(
                (charge.usd_micros, charge.basis, charge.why),
                (
                    500_000,
                    Basis::Reserved,
                    Some(Why::Unpriced(
                        "output_tokens_details holds what isn't a count"
                    ))
                ),
                "{details}"
            );
        }
        // What isn't a count still leaves the usage beside it counted, which may come to more
        // than the reservation.
        let dear = br#"{"type":"message","model":"model-a","usage":{"input_tokens":10000000,"output_tokens":100,"output_tokens_details":{"thinking_tokens":1.5}}}"#;
        let charge = read(&m, 200, false, dear, true);
        let micros = (10_000_000u64 * 3_000_000 + 100 * 15_000_000).div_ceil(1_000_000);
        assert_eq!((charge.usd_micros, charge.basis), (micros, Basis::Reserved));
        let stream = b"data: {\"type\":\"message_start\",\"message\":{\"model\":\"model-a\",\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n\
data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":100000,\"output_tokens_details\":{\"thinking_tokens\":\"x\"}}}\n\n\
data: {\"type\":\"message_stop\"}\n\n";
        let charge = read(&m, 200, true, stream, true);
        let micros = (10u64 * 3_000_000 + 100_000 * 15_000_000).div_ceil(1_000_000);
        assert_eq!((charge.usd_micros, charge.basis), (micros, Basis::Reserved));
        // So in each attempt of a fallback.
        let attempt = |details: &str| {
            format!(
                r#"{{"type":"message","model":"model-a","usage":{{"input_tokens":10,"output_tokens":100,
                "iterations":[{{"type":"message","model":"model-a","input_tokens":10,"output_tokens":100,"output_tokens_details":{details}}}]}}}}"#
            )
        };
        let charge = read(
            &m,
            200,
            false,
            attempt(r#"{"thinking_tokens":14}"#).as_bytes(),
            true,
        );
        assert_eq!((charge.usd_micros, charge.basis), (plain, Basis::Usage));
        for details in [
            r#"{"thinking_tokens":101}"#,
            r#"{"some_new_tokens":1}"#,
            r#"{"thinking_tokens":1.5}"#,
            "[]",
        ] {
            let charge = read(&m, 200, false, attempt(details).as_bytes(), true);
            assert_eq!(
                (charge.usd_micros, charge.basis),
                (500_000, Basis::Reserved),
                "{details}"
            );
        }
    }

    #[test]
    fn says_why_an_answer_is_charged_its_reservation_by_keys_alone() {
        let m = metering(Api::Anthropic);
        let usage = |fields: &str| {
            format!(
                r#"{{"type":"message","model":"model-a","usage":{{"input_tokens":1,"output_tokens":1,{fields}}}}}"#
            )
        };
        let long = "k".repeat(65);
        for (fields, expected, said) in [
            (
                r#""some_new_tokens":5"#.to_owned(),
                Why::Field("usage", Some("some_new_tokens".into())),
                "unpriced: usage has some_new_tokens, a field not known yet",
            ),
            (
                r#""a key\nwith words":"secret""#.to_owned(),
                Why::Field("usage", None),
                "unpriced: usage has a field not known yet, by a key not shown",
            ),
            (
                format!(r#""{long}":1"#),
                Why::Field("usage", None),
                "unpriced: usage has a field not known yet, by a key not shown",
            ),
            (
                r#""server_tool_use":{"code_execution_requests":1}"#.to_owned(),
                Why::Field("server_tool_use", Some("code_execution_requests".into())),
                "unpriced: server_tool_use has code_execution_requests, a field not known yet",
            ),
            (
                r#""speed":"secret""#.to_owned(),
                Why::Rate("speed"),
                "unpriced: speed isn't the standard",
            ),
        ] {
            let charge = read(&m, 200, false, usage(&fields).as_bytes(), true);
            assert_eq!(charge.basis, Basis::Reserved, "{fields}");
            let why = charge.why.unwrap();
            assert_eq!(why, expected, "{fields}");
            assert_eq!(why.to_string(), said);
            assert!(!why.to_string().contains("secret"));
        }
        let other =
            br#"{"type":"message","model":"other","usage":{"input_tokens":1,"output_tokens":1}}"#;
        assert_eq!(
            read(&m, 200, false, other, true).why,
            Some(Why::Unpriced("the table prices no model it names"))
        );
        let cut = &STREAM[..STREAM.len() - 30];
        assert_eq!(read(&m, 200, true, cut, true).why, Some(Why::NotWhole));
        assert_eq!(
            read(&m, 200, false, b"{\"usage\":", true).why,
            Some(Why::Unread("what may name usage isn't JSON"))
        );
        assert_eq!(read(&m, 200, true, STREAM, true).why, None);
    }

    #[test]
    fn a_stream_cut_before_its_usage_is_charged_its_reservation_or_more() {
        let m = metering(Api::Anthropic);
        // Cut after its delta but before the `message_stop` that ends it, it may have more to
        // bill: a stop before any delta ends nothing either.
        let stop = b"data: {\"type\":\"message_stop\"}\n\n";
        let delta = STREAM.len() - stop.len() - b"event: message_stop\n".len();
        assert!(
            STREAM[..delta].ends_with(b"\n\n")
                && STREAM[delta..].starts_with(b"event: message_stop")
        );
        assert_eq!(
            read(&m, 200, true, &STREAM[..delta], true).basis,
            Basis::Reserved
        );
        let early = [&stop[..], &STREAM[..delta]].concat();
        assert_eq!(read(&m, 200, true, &early, true).basis, Basis::Reserved);
        let cut = STREAM.len() - 200;
        let charge = read(&m, 200, true, &STREAM[..cut], false);
        assert_eq!(
            (charge.usd_micros, charge.basis),
            (500_000, Basis::Reserved)
        );
        // A reservation set too low doesn't let what was read go uncounted.
        let mut low = metering(Api::Anthropic);
        low.reserve_usd_micros = 1;
        let charge = read(&low, 200, true, &STREAM[..cut], false);
        assert_eq!(charge.basis, Basis::Reserved);
        // 100 input, 50 cached and the 1 output token read so far.
        assert_eq!(charge.usd_micros, 300 + 15 + 15);
    }

    #[test]
    fn an_answer_without_usage_is_charged_its_reservation() {
        let m = metering(Api::Anthropic);
        for (status, stream, body, whole) in [
            (200, false, &br#"{"type":"message","model":"model-a"}"#[..], true),
            (200, false, br#"{"type":"message","model":"model-a","usage":{"input_tokens":1}"#, false),
            (200, false, b"not json", true),
            (200, true, b"event: ping\ndata: {}\n\n", true),
            // An unpriced model, a count that isn't one, a tool the table can't price.
            (200, false, br#"{"type":"message","model":"other","usage":{"input_tokens":1}}"#, true),
            (200, false, br#"{"type":"message","model":"model-a","usage":{"input_tokens":1.5}}"#, true),
            (200, false, br#"{"type":"message","model":"model-a","usage":{"input_tokens":-1}}"#, true),
            (200, false, br#"{"type":"message","model":"model-a","usage":{"input_tokens":1,"output_tokens":1,"server_tool_use":{"code_execution_requests":1}}}"#, true),
            (200, false, br#"{"type":"message","model":"model-a-mini","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":1}}"#, true),
            // A count the protocol always gives, missing.
            (200, false, br#"{"type":"message","model":"model-a","usage":{"input_tokens":1}}"#, true),
            (200, true, b"data: {\"type\":\"message_delta\",\"usage\":{}}\n\n", true),
            (200, false, br#"{"type":"message","model":"model-a","usage":{}}"#, true),
        ] {
            let charge = read(&m, status, stream, body, whole);
            assert_eq!(charge.basis, Basis::Reserved, "{}", String::from_utf8_lossy(body));
            assert!(charge.usd_micros >= 500_000);
        }
        // No answer at all, once the request was sent.
        let mut r = Reader::new(&m, PathKind::Metered);
        r.sent();
        assert_eq!(r.charge().basis, Basis::Reserved);
    }

    #[test]
    fn a_fallback_is_charged_every_attempt_at_its_own_model_s_prices() {
        let m = metering(Api::Anthropic);
        // The declined attempt on model-a, then the fallback on model-a-mini, which the
        // answer's own usage covers alone.
        let body = br#"{"type":"message","model":"model-a-mini-20250101","usage":{"input_tokens":1000,"output_tokens":100,
            "iterations":[{"type":"message","model":"model-a-20250101","usage":{"input_tokens":1000,"output_tokens":200}},
                          {"type":"fallback_message","model":"model-a-mini-20250101","usage":{"input_tokens":1000,"output_tokens":100}}]}}"#;
        let charge = read(&m, 200, false, body, true);
        let declined = (1000u64 * 3_000_000 + 200 * 15_000_000).div_ceil(1_000_000);
        let served = (1000u64 * 1_000_000 + 100 * 1_000_000).div_ceil(1_000_000);
        assert_eq!(
            (charge.usd_micros, charge.basis),
            (declined + served, Basis::Usage)
        );
        // In a stream, the delta that ends it lists them.
        let stream = b"data: {\"type\":\"message_start\",\"message\":{\"model\":\"model-a-mini-20250101\",\"usage\":{\"input_tokens\":1000,\"output_tokens\":1}}}\n\n\
data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":100,\"iterations\":[{\"type\":\"message\",\"model\":\"model-a-20250101\",\"input_tokens\":1000,\"output_tokens\":200},{\"type\":\"fallback_message\",\"model\":\"model-a-mini-20250101\",\"input_tokens\":1000,\"output_tokens\":100}]}}\n\n\
data: {\"type\":\"message_stop\"}\n\n";
        let charge = read(&m, 200, true, stream, true);
        assert_eq!(charge.usd_micros, declined + served);
        // An earlier delta listing the same attempts with less use counts for no less: each
        // attempt takes the most any event said.
        let earlier = b"data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":1,\"iterations\":[{\"model\":\"model-a-20250101\",\"input_tokens\":1000,\"output_tokens\":1},{\"model\":\"model-a-mini-20250101\",\"input_tokens\":1000,\"output_tokens\":1}]}}\n\n";
        let charge = read(&m, 200, true, &[&earlier[..], &stream[..]].concat(), true);
        assert_eq!(
            (charge.usd_micros, charge.basis),
            (declined + served, Basis::Usage)
        );
        // Two events that name different models for one attempt are charged the reservation.
        let other = b"data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":1,\"iterations\":[{\"model\":\"model-a-mini-20250101\",\"input_tokens\":1,\"output_tokens\":1}]}}\n\n";
        let charge = read(&m, 200, true, &[&other[..], &stream[..]].concat(), true);
        assert_eq!(charge.basis, Basis::Reserved);
        // An attempt the table can't price, or can't read, is charged the reservation.
        for body in [
            &br#"{"type":"message","model":"model-a","usage":{"input_tokens":1,"output_tokens":1,"iterations":[{"model":"other","input_tokens":1,"output_tokens":1}]}}"#[..],
            br#"{"type":"message","model":"model-a","usage":{"input_tokens":1,"output_tokens":1,"iterations":[{"input_tokens":1,"output_tokens":1}]}}"#,
            br#"{"type":"message","model":"model-a","usage":{"input_tokens":1,"output_tokens":1,"iterations":[{"model":"model-a","input_tokens":1}]}}"#,
            br#"{"type":"message","model":"model-a","usage":{"input_tokens":1,"output_tokens":1,"iterations":{}}}"#,
        ] {
            assert_eq!(read(&m, 200, false, body, true).basis, Basis::Reserved);
        }
    }

    #[test]
    fn nothing_billed_is_charged_nothing() {
        let m = metering(Api::Anthropic);
        let r = Reader::new(&m, PathKind::Metered);
        assert_eq!(r.charge().basis, Basis::Unbilled);
        let refused = br#"{"type":"error","error":{"type":"overloaded_error","message":"x"}}"#;
        let charge = read(&m, 529, false, refused, true);
        assert_eq!((charge.usd_micros, charge.basis), (0, Basis::Unbilled));
        // An error that carries usage it can't be read by is charged the reservation.
        let malformed = br#"{"type":"message","model":"model-a","usage":{"input_tokens":1000000,"output_tokens":"x"}}"#;
        assert_eq!(read(&m, 400, false, malformed, true).basis, Basis::Reserved);
        // So is one that names usage but isn't JSON, and one the box didn't get all of.
        let cut =
            br#"{"type":"message","model":"model-a","usage":{"input_tokens":1000,"output_tokens":"#;
        assert_eq!(read(&m, 400, false, cut, true).basis, Basis::Reserved);
        assert_eq!(read(&m, 529, false, refused, false).basis, Basis::Reserved);
        let event = b"data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":\n\n";
        assert_eq!(read(&m, 400, true, event, true).basis, Basis::Reserved);
        // So is one that names usage in a shape the proxy doesn't read.
        for shape in [
            &br#"{"type":"error","usage":{"input_tokens":1000000,"output_tokens":1000000}}"#[..],
            br#"{"type":"error","usage":{}}"#,
            br#"{"type":"error","error":{"type":"x","usage":{"input_tokens":5}}}"#,
        ] {
            assert_eq!(read(&m, 400, false, shape, true).basis, Basis::Reserved);
        }
        let event = b"data: {\"type\":\"error\",\"usage\":{\"input_tokens\":5}}\n\n";
        assert_eq!(read(&m, 400, true, event, true).basis, Basis::Reserved);
        // And one that spells the key with escapes, which JSON allows.
        let escaped = br#"{"type":"error","\u0075sage":{"input_tokens":5}}"#;
        assert_eq!(read(&m, 400, false, escaped, true).basis, Basis::Reserved);
        let escaped = b"data: {\"type\":\"error\",\"\\u0075sage\":{}}\n\n";
        assert_eq!(read(&m, 400, true, escaped, true).basis, Basis::Reserved);
        // A later delta with no usage may have counted more than the one before it said.
        let missing = b"data: {\"type\":\"message_start\",\"message\":{\"model\":\"model-a\",\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n\
data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":5}}\n\n\
data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n\
data: {\"type\":\"message_stop\"}\n\n";
        assert_eq!(read(&m, 200, true, missing, true).basis, Basis::Reserved);
        // Nor is usage on an event the reader doesn't know, or a model that isn't a name.
        let stop = b"data: {\"type\":\"message_start\",\"message\":{\"model\":\"model-a\",\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}\n\n\
data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":1}}\n\n\
data: {\"type\":\"message_stop\",\"usage\":{\"output_tokens\":1000000}}\n\n";
        assert_eq!(read(&m, 200, true, stop, true).basis, Basis::Reserved);
        for model in ["123", "null", r#"["model-a"]"#] {
            let odd = format!(
                r#"{{"type":"message","model":{model},"usage":{{"input_tokens":1,"output_tokens":1}}}}"#
            );
            assert_eq!(
                read(&m, 200, false, odd.as_bytes(), true).basis,
                Basis::Reserved,
                "{model}"
            );
        }
        // Spelled with escapes in what isn't JSON, it's still unread usage.
        let cut = br#"{"type":"error","\u0075sage":{"input_tokens":1000000}"#;
        assert_eq!(read(&m, 400, false, cut, true).basis, Basis::Reserved);
        let cut = b"data: {\"type\":\"error\",\"\\u0075sage\":{\"input_tokens\":1}\n\n";
        assert_eq!(read(&m, 400, true, cut, true).basis, Basis::Reserved);
        // One that ends at the host's close may have been cut before its usage.
        let mut r = Reader::new(&m, PathKind::Metered);
        r.sent();
        r.answer(500, false);
        r.ends_at_close();
        r.push(br#"{"type":"error","error":{"type":"api_error""#);
        r.finish(true);
        assert_eq!(r.charge().basis, Basis::Reserved);
        // An escape in what names no usage is nothing to bill.
        let accent =
            br#"{"type":"error","error":{"type":"overloaded_error","message":"caf\u00e9"}}"#;
        assert_eq!(read(&m, 529, false, accent, true).basis, Basis::Unbilled);
        // Nor is one whose words alone say "usage"; but usage with a key given twice reads as
        // its last, which may say less.
        let words =
            br#"{"type":"error","error":{"type":"invalid_request_error","message":"usage"}}"#;
        assert_eq!(read(&m, 400, false, words, true).basis, Basis::Unbilled);
        let twice = br#"{"type":"message","model":"model-a","usage":{"input_tokens":1000000,"input_tokens":0,"output_tokens":1}}"#;
        assert_eq!(read(&m, 200, false, twice, true).basis, Basis::Reserved);
        // An error that isn't JSON and names no usage bills nothing.
        let page = b"<html>bad gateway</html>";
        assert_eq!(read(&m, 502, false, page, true).basis, Basis::Unbilled);
        let mut r = Reader::new(&m, PathKind::Free);
        r.sent();
        r.answer(200, false);
        r.push(br#"{"input_tokens":5000}"#);
        r.finish(true);
        assert_eq!(r.charge().basis, Basis::Unbilled);
    }

    #[test]
    fn an_answer_is_charged_its_usage_though_its_end_missed_the_box() {
        let m = metering(Api::Anthropic);
        let whole = br#"{"type":"message","model":"model-a","usage":{"input_tokens":1000000,"output_tokens":1000000}}"#;
        let stream = b"data: {\"type\":\"message_start\",\"message\":{\"model\":\"model-a\",\"usage\":{\"input_tokens\":1000000,\"output_tokens\":1}}}\n\n\
data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":1000000}}\n\n\
data: {\"type\":\"message_stop\"}";
        let o = metering(Api::OpenAi);
        let responses = b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"object\":\"response\",\"status\":\"completed\",\"model\":\"model-a\",\"output\":[],\"usage\":{\"input_tokens\":1000000,\"output_tokens\":1000000}}}";
        for (m, is_stream, body) in [
            (&m, false, &whole[..]),
            (&m, true, &stream[..]),
            (&o, true, &responses[..]),
        ] {
            let charged = |cut: usize, delivered: bool| {
                let mut r = Reader::new(m, PathKind::Metered);
                r.sent();
                r.answer(200, is_stream);
                r.push(&body[..body.len() - cut]);
                r.finish(delivered);
                r.charge()
            };
            let usage = charged(0, true);
            assert_eq!(usage.basis, Basis::Usage);
            assert!(usage.usd_micros > m.reserve_usd_micros);
            // The host sent all of it, so it bills all of it, whatever reached the box: JSON
            // cut short isn't JSON, so what parses is all there was.
            assert_eq!(charged(0, false), usage);
            // Cut before the host's end, it's charged as more than was read.
            assert_eq!(charged(2, false).basis, Basis::Reserved);
        }
        // An error answer the box didn't get all of isn't shown to name no usage.
        let mut r = Reader::new(&m, PathKind::Metered);
        r.sent();
        r.answer(529, false);
        r.push(br#"{"type":"error","error":{"type":"overloaded_error","message":"x"}}"#);
        r.finish(false);
        assert_eq!(r.charge().basis, Basis::Reserved);
    }

    #[test]
    fn an_answer_past_the_bound_is_charged_its_reservation() {
        let m = metering(Api::Anthropic);
        let mut r = Reader::new(&m, PathKind::Metered);
        r.sent();
        r.answer(200, true);
        r.push(&STREAM[..STREAM.len() - 40]);
        r.push(b"data: ");
        r.push(&vec![b'x'; MAX_READ]);
        r.push(b"\n\n");
        r.push(&STREAM[STREAM.len() - 40..]);
        r.finish(true);
        assert_eq!(r.charge().basis, Basis::Reserved);
        assert!(r.buf.capacity() <= MAX_READ && r.data.capacity() <= MAX_READ);
        let mut big =
            br#"{"type":"message","model":"model-a","usage":{"input_tokens":1},"pad":""#.to_vec();
        big.resize(MAX_READ + 1, b' ');
        assert_eq!(read(&m, 200, false, &big, true).basis, Basis::Reserved);
    }

    #[test]
    fn prices_openai_s_responses_and_chat_completions() {
        let m = metering(Api::OpenAi);
        let expected = (900u64 * 3_000_000 + 100 * 300_000 + 50 * 15_000_000).div_ceil(1_000_000);
        let response = br#"{"object":"response","model":"model-a-2025-01-01","status":"completed","output":[{"type":"message"},{"type":"reasoning"},{"type":"function_call"}],
            "usage":{"input_tokens":1000,"input_tokens_details":{"cached_tokens":100},"output_tokens":50,"output_tokens_details":{"reasoning_tokens":20}}}"#;
        let charge = read(&m, 200, false, response, true);
        assert_eq!((charge.usd_micros, charge.basis), (expected, Basis::Usage));
        let stream = b"event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"model\":\"model-a-2025-01-01\",\"usage\":null}}\n\n\
event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"usage\"}\n\n\
event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"object\":\"response\",\"status\":\"completed\",\"model\":\"model-a-2025-01-01\",\"output\":[{\"type\":\"web_search_call\"}],\"usage\":{\"input_tokens\":1000,\"input_tokens_details\":{\"cached_tokens\":100},\"output_tokens\":50}}}\n\n";
        let charge = read(&m, 200, true, stream, true);
        assert_eq!(
            (charge.usd_micros, charge.basis),
            (expected + 10_000, Basis::Usage)
        );
        let chat = b"data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a\",\"choices\":[],\"usage\":null}\n\n\
data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a\",\"choices\":[],\"usage\":{\"prompt_tokens\":1000,\"completion_tokens\":50,\"prompt_tokens_details\":{\"cached_tokens\":100}}}\n\ndata: [DONE]\n\n";
        let charge = read(&m, 200, true, chat, true);
        assert_eq!((charge.usd_micros, charge.basis), (expected, Basis::Usage));
        // A background response, queued with no usage yet, and a hosted tool the table can't
        // price, are charged the reservation.
        let queued = br#"{"object":"response","model":"model-a","status":"queued","background":true,"usage":null}"#;
        assert_eq!(read(&m, 200, false, queued, true).basis, Basis::Reserved);
        // Nor is a response not done yet, or with no status, though it names usage; nor one
        // with no output.
        for status in [r#""status":"queued","#, r#""status":"in_progress","#, ""] {
            let early = format!(
                r#"{{"object":"response",{status}"background":true,"model":"model-a","output":[],"usage":{{"input_tokens":0,"output_tokens":0}}}}"#
            );
            assert_eq!(
                read(&m, 200, false, early.as_bytes(), true).basis,
                Basis::Reserved,
                "{status}"
            );
        }
        let bare = br#"{"object":"response","status":"completed","model":"model-a","usage":{"input_tokens":1,"output_tokens":1}}"#;
        assert_eq!(read(&m, 200, false, bare, true).basis, Basis::Reserved);
        for item in [
            "code_interpreter_call",
            "shell_call",
            "a_tool_not_known_yet",
        ] {
            let tool = format!(
                r#"{{"object":"response","status":"completed","model":"model-a","output":[{{"type":"message"}},{{"type":"{item}"}}],"usage":{{"input_tokens":1,"output_tokens":1}}}}"#
            );
            assert_eq!(
                read(&m, 200, false, tool.as_bytes(), true).basis,
                Basis::Reserved,
                "{item}"
            );
        }
        let own = br#"{"object":"response","status":"completed","model":"model-a","output":[{"type":"reasoning"},{"type":"function_call"},{"type":"message"}],"usage":{"input_tokens":1,"output_tokens":1}}"#;
        assert_eq!(read(&m, 200, false, own, true).basis, Basis::Usage);
        // Nor can tokens billed at rates of their own, or a part the details name that isn't
        // known yet; reasoning and cached input are priced as ever.
        for details in [
            r#""prompt_tokens_details":{"audio_tokens":1000}"#,
            r#""prompt_tokens_details":{"cache_write_tokens":1000}"#,
            r#""completion_tokens_details":{"audio_tokens":10}"#,
            r#""completion_tokens_details":{"some_new_tokens":1}"#,
            r#""completion_tokens_details":{"reasoning_tokens":"x"}"#,
            r#""prompt_tokens_details":[]"#,
            r#""some_new_billed_count":5"#,
            r#""some_new_count":1.5"#,
        ] {
            let chat = format!(
                r#"{{"object":"chat.completion","model":"model-a","usage":{{"prompt_tokens":1000,"completion_tokens":10,{details}}}}}"#
            );
            assert_eq!(
                read(&m, 200, false, chat.as_bytes(), true).basis,
                Basis::Reserved,
                "{details}"
            );
        }
        let plain = br#"{"object":"chat.completion","model":"model-a","usage":{"prompt_tokens":1000,"completion_tokens":10,"total_tokens":1010,
            "prompt_tokens_details":{"cached_tokens":0,"audio_tokens":0,"text_tokens":1000},
            "completion_tokens_details":{"reasoning_tokens":5,"audio_tokens":0,"text_tokens":10,"accepted_prediction_tokens":1,"rejected_prediction_tokens":1}}}"#;
        assert_eq!(read(&m, 200, false, plain, true).basis, Basis::Usage);
        // Nor can priority processing; the default tier and flex are priced by the table.
        for (tier, basis) in [
            ("priority", Basis::Reserved),
            ("scale", Basis::Reserved),
            ("default", Basis::Usage),
            ("flex", Basis::Usage),
        ] {
            let body = format!(
                r#"{{"object":"response","status":"completed","model":"model-a","service_tier":"{tier}","output":[],"usage":{{"input_tokens":1,"output_tokens":1}}}}"#
            );
            assert_eq!(
                read(&m, 200, false, body.as_bytes(), true).basis,
                basis,
                "{tier}"
            );
        }
        // A stream may name its tier in a chunk before the one with its usage, or in the
        // Responses events before the last.
        let early = b"data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a\",\"service_tier\":\"priority\",\"choices\":[]}\n\n\
data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a\",\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":1}}\n\ndata: [DONE]\n\n";
        assert_eq!(read(&m, 200, true, early, true).basis, Basis::Reserved);
        let events = "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"object\":\"response\",\"status\":\"completed\",\"model\":\"model-a\",\"service_tier\":\"priority\",\"output\":[],\"usage\":null}}\n\n\
event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"object\":\"response\",\"status\":\"completed\",\"model\":\"model-a\",\"output\":[],\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n";
        assert_eq!(
            read(&m, 200, true, events.as_bytes(), true).basis,
            Basis::Reserved
        );
        let plain = events.replace("priority", "default");
        assert_eq!(
            read(&m, 200, true, plain.as_bytes(), true).basis,
            Basis::Usage
        );
        // Nor can usage in both APIs' names, a total past its counts, or a key given twice,
        // which reads as its last.
        for usage in [
            r#""prompt_tokens":1,"completion_tokens":1,"input_tokens":1000000,"output_tokens":1000000"#,
            r#""prompt_tokens":1,"completion_tokens":1,"input_tokens_details":{"audio_tokens":0}"#,
            r#""prompt_tokens":1,"completion_tokens":1,"total_tokens":1000000"#,
            r#""prompt_tokens":1000000,"prompt_tokens":1,"completion_tokens":1"#,
            r#""prompt_tokens":1,"completion_tokens":1,"some_new_details":{"x_tokens":5}"#,
            r#""prompt_tokens":1,"completion_tokens":1,"some_new_mode":"dear""#,
            r#""prompt_tokens":1,"completion_tokens":1,"prompt_tokens_details":{"text_tokens":1000000}"#,
            r#""prompt_tokens":1,"completion_tokens":1,"completion_tokens_details":{"reasoning_tokens":1000000}"#,
            r#""prompt_tokens":1,"completion_tokens":1,"completion_tokens_details":{"text_tokens":2}"#,
        ] {
            let odd =
                format!(r#"{{"object":"chat.completion","model":"model-a","usage":{{{usage}}}}}"#);
            assert_eq!(
                read(&m, 200, false, odd.as_bytes(), true).basis,
                Basis::Reserved,
                "{usage}"
            );
        }
        let twice = b"data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a\",\"model\":\"model-a-mini\",\"choices\":[]}\n\n\
data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a-mini\",\"choices\":[],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1}}\n\n";
        assert_eq!(read(&m, 200, true, twice, true).basis, Basis::Reserved);
        // Nor can an answer that names two models, in any of its parts.
        let two = b"data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a-mini\",\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1}}\n\n\
data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a\",\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1}}\n\n";
        assert_eq!(read(&m, 200, true, two, true).basis, Basis::Reserved);
        let later = b"data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a\",\"choices\":[]}\n\n\
data: {\"object\":\"chat.completion.chunk\",\"model\":123,\"choices\":[],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1}}\n\n";
        assert_eq!(read(&m, 200, true, later, true).basis, Basis::Reserved);
        let first = b"data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a-dear\",\"choices\":[],\"usage\":null}\n\n\
data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a\",\"choices\":[],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1}}\n\ndata: [DONE]\n\n";
        assert_eq!(read(&m, 200, true, first, true).basis, Basis::Reserved);
        // Nor can an `output` that isn't a list.
        for output in [r#"{"type":"web_search_call"}"#, r#""x""#, "null"] {
            let odd = format!(
                r#"{{"object":"response","status":"completed","model":"model-a","output":{output},"usage":{{"input_tokens":1,"output_tokens":1}}}}"#
            );
            assert_eq!(
                read(&m, 200, false, odd.as_bytes(), true).basis,
                Basis::Reserved
            );
        }
        // More cached input than input can't be priced.
        let cached = br#"{"object":"chat.completion","model":"model-a","usage":{"prompt_tokens":100,"completion_tokens":0,"prompt_tokens_details":{"cached_tokens":1000}}}"#;
        assert_eq!(read(&m, 200, false, cached, true).basis, Basis::Reserved);
        let missing = br#"{"object":"response","model":"model-a","usage":{"input_tokens":1}}"#;
        assert_eq!(read(&m, 200, false, missing, true).basis, Basis::Reserved);
        // A stream with no usage chunk.
        let bare = b"data: {\"object\":\"chat.completion.chunk\",\"model\":\"model-a\",\"usage\":null}\n\ndata: [DONE]\n\n";
        assert_eq!(read(&m, 200, true, bare, true).basis, Basis::Reserved);
    }

    #[test]
    fn the_cost_rounds_up_and_never_wraps() {
        let price = Price {
            input: u64::MAX,
            output: u64::MAX,
            cache_write: Some(u64::MAX),
            cache_write_1h: Some(u64::MAX),
            cache_read: Some(u64::MAX),
            web_search: Some(u64::MAX),
            max_input_tokens: None,
        };
        let all = Tokens {
            input: u64::MAX,
            output: u64::MAX,
            cache_write: u64::MAX,
            cache_write_1h: u64::MAX,
            cache_read: u64::MAX,
            web_search: u64::MAX,
            unpriced: None,
        };
        assert_eq!(all.cost(&price), (MAX_CHARGE, None));
        let one = Tokens {
            input: 1,
            ..Tokens::default()
        };
        assert_eq!(
            one.cost(&Price {
                input: 1,
                ..Price::default()
            }),
            (1, None)
        );
        assert_eq!(Tokens::default().cost(&Price::default()), (0, None));
    }

    #[test]
    fn input_past_a_price_s_most_is_unpriced() {
        let mut m = metering(Api::Anthropic);
        m.prices.get_mut("model-a").unwrap().max_input_tokens = Some(1000);
        for (usage, basis) in [
            (r#""input_tokens":1000,"output_tokens":1"#, Basis::Usage),
            (r#""input_tokens":1001,"output_tokens":1"#, Basis::Reserved),
            // Cached and written input count toward it.
            (
                r#""input_tokens":900,"cache_read_input_tokens":101,"output_tokens":1"#,
                Basis::Reserved,
            ),
            (
                r#""input_tokens":900,"cache_creation_input_tokens":101,"output_tokens":1"#,
                Basis::Reserved,
            ),
        ] {
            let body = format!(r#"{{"type":"message","model":"model-a","usage":{{{usage}}}}}"#);
            assert_eq!(
                read(&m, 200, false, body.as_bytes(), true).basis,
                basis,
                "{usage}"
            );
        }
        let mut m = metering(Api::OpenAi);
        m.prices.get_mut("model-a").unwrap().max_input_tokens = Some(1000);
        let cached = br#"{"object":"chat.completion","model":"model-a","usage":{"prompt_tokens":1001,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":900}}}"#;
        assert_eq!(read(&m, 200, false, cached, true).basis, Basis::Reserved);
    }

    #[test]
    fn checks_a_route_s_metering() {
        let mut m = metering(Api::Anthropic);
        assert!(m.check().is_ok());
        m.reserve_usd_micros = 0;
        assert!(m.check().is_err());
        m.reserve_usd_micros = 1;
        m.prices.insert("a model".into(), Price::default());
        assert!(m.check().is_err());
    }
}
