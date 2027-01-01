//! Whole requests, with a stand-in for the file, the warden and the log.

use std::io::{ErrorKind, Read, Write};
use std::os::unix::net::UnixStream;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use age::pq::Identity;
use age::secrecy::ExposeSecret;
use loop_vault::book::{Book, Login};
use loop_vault::request::{Code, Fields, Secret};
use loop_vault::server::serve;
use loop_vault::store::{self, Saved};
use loop_vault::vault::{Outside, Vault};
use serde_json::{Value, json};

#[path = "vault/uses.rs"]
mod uses;

const CHANGE: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ALLOW: &str = r#"{"ok":true,"decision":"allow","session":"phone-1"}"#;
const PASSWORD: &str = "tulip-Bucket-90210";
const SETUP_KEY: &str = "GEZDGNBVGY3TQOJQ";

/// What a request did, in order.
#[derive(Debug, Clone, PartialEq)]
enum Event {
    Asked(String),
    Saved,
    SavedUses,
    Logged(String),
}

struct Fake {
    file: Mutex<Option<Vec<u8>>>,
    answer: Mutex<Option<Vec<u8>>>,
    /// The warden's answer about the owner's Yes in a run.
    yes: Mutex<Option<Vec<u8>>>,
    saved: Mutex<Saved>,
    uses: Mutex<Result<Option<Vec<u8>>, Code>>,
    now: Mutex<u64>,
    events: Mutex<Vec<Event>>,
}

struct Handle(Arc<Fake>);

impl Outside for Handle {
    fn read(&self) -> Option<Vec<u8>> {
        self.0.file.lock().unwrap().clone()
    }

    fn ask_warden(&self, line: &str) -> Option<Vec<u8>> {
        self.push(Event::Asked(line.to_owned()));
        let asks_yes = line.starts_with(r#"{"op":"login""#);
        let answer = if asks_yes {
            &self.0.yes
        } else {
            &self.0.answer
        };
        answer.lock().unwrap().clone()
    }

    fn save(&self, file: &[u8]) -> Saved {
        self.push(Event::Saved);
        let saved = *self.0.saved.lock().unwrap();
        if saved != Saved::NotSaved {
            *self.0.file.lock().unwrap() = Some(file.to_vec());
        }
        saved
    }

    fn read_uses(&self) -> Result<Option<Vec<u8>>, Code> {
        self.0.uses.lock().unwrap().clone()
    }

    fn save_uses(&self, file: &[u8]) -> Saved {
        self.push(Event::SavedUses);
        let saved = *self.0.saved.lock().unwrap();
        if saved != Saved::NotSaved {
            *self.0.uses.lock().unwrap() = Ok(Some(file.to_vec()));
        }
        saved
    }

    fn now(&self) -> u64 {
        *self.0.now.lock().unwrap()
    }

    fn log(&self, line: &str) {
        self.push(Event::Logged(line.to_owned()));
    }
}

impl Handle {
    fn push(&self, event: Event) {
        self.0.events.lock().unwrap().push(event);
    }
}

struct Machine {
    key: Identity,
    recovery: Identity,
    fake: Arc<Fake>,
    vault: Vault<Handle>,
}

fn fields(name: &str) -> Fields {
    Fields {
        name: name.to_owned(),
        sites: vec!["garden.example".to_owned()],
        user_name: "sam".to_owned(),
        password: Secret::new(PASSWORD.to_owned()),
        setup_key: Some(Secret::new(SETUP_KEY.to_owned())),
    }
}

impl Machine {
    /// A store with the logins 1 "Garden shop" and 3 "Library", whose warden allows all.
    fn new() -> Self {
        let (key, recovery) = (Identity::generate(), Identity::generate());
        let fake = Arc::new(Fake {
            file: Mutex::new(None),
            answer: Mutex::new(Some(ALLOW.into())),
            yes: Mutex::new(None),
            saved: Mutex::new(Saved::Saved),
            uses: Mutex::new(Ok(None)),
            now: Mutex::new(uses::NOW),
            events: Mutex::default(),
        });
        let vault = Vault::new(again(&key), Handle(Arc::clone(&fake)));
        let machine = Machine {
            key,
            recovery,
            fake,
            vault,
        };
        let mut book = Book::empty(machine.recovery.to_public().to_string());
        book.next_id = 4;
        book.logins = [(1, "Garden shop"), (3, "Library")]
            .map(|(id, name)| Login {
                id,
                fields: fields(name),
            })
            .into();
        machine.put(&book);
        machine
    }

    fn put(&self, book: &Book) {
        let file = store::seal(book, &self.key.to_public()).unwrap();
        *self.fake.file.lock().unwrap() = Some(file);
    }

    fn book(&self) -> Book {
        let file = self.fake.file.lock().unwrap().clone().unwrap();
        let book = store::open(&file, &self.key).unwrap();
        assert_eq!(store::open(&file, &self.recovery), Some(book.clone()));
        book
    }

    fn ask(&self, request: &Value) -> Value {
        self.ask_line(request.to_string().as_bytes())
    }

    fn ask_line(&self, line: &[u8]) -> Value {
        let mut reply = self.vault.answer(line);
        assert_eq!(reply.pop(), Some(b'\n'));
        assert!(!reply.contains(&b'\n'));
        serde_json::from_slice(&reply).unwrap()
    }

    fn events(&self) -> Vec<Event> {
        std::mem::take(&mut self.fake.events.lock().unwrap())
    }

    /// Asks, expects this refusal and an unchanged store, and gives back what happened.
    fn refused(&self, request: &Value, code: &str) -> Vec<Event> {
        let before = self.fake.file.lock().unwrap().clone();
        self.events();
        let reply = self.ask(request);
        assert_eq!(reply["ok"], false, "{request}");
        assert_eq!(reply["code"], code, "{request}");
        assert_eq!(*self.fake.file.lock().unwrap(), before);
        self.events()
    }
}

/// The same key once more: the type can't be cloned.
fn again(key: &Identity) -> Identity {
    key.to_string().expose_secret().parse().unwrap()
}

fn add(login: Value) -> Value {
    json!({ "op": "add", "change": CHANGE, "login": login })
}

fn change(id: u64, login: Value) -> Value {
    json!({ "op": "change", "change": CHANGE, "id": id, "login": login })
}

fn delete(id: u64) -> Value {
    json!({ "op": "delete", "change": CHANGE, "id": id })
}

fn login() -> Value {
    json!({ "name": "Bank", "sites": ["bank.example", "pay.example:8443"], "user_name": "sam",
            "password": "another-Secret" })
}

fn login_with(key: &str, value: Value) -> Value {
    let mut login = login();
    login[key] = value;
    login
}

fn asked() -> Event {
    Event::Asked(format!("{{\"op\":\"confirm\",\"change\":\"{CHANGE}\"}}\n"))
}

#[test]
fn a_list_shows_no_value() {
    let machine = Machine::new();
    let shown = |id: u64, name: &str| {
        json!({ "id": id, "name": name, "sites": ["garden.example"], "user_name": "sam",
                "has_code": true })
    };
    assert_eq!(
        machine.ask(&json!({ "op": "list" })),
        json!({ "ok": true, "logins": [shown(1, "Garden shop"), shown(3, "Library")], "yeses": [] })
    );
    assert_eq!(machine.events(), []);
}

#[test]
fn the_file_is_given_out_encrypted_as_it_is() {
    let machine = Machine::new();
    let reply = machine.ask(&json!({ "op": "file" }));
    let file = machine.fake.file.lock().unwrap().clone().unwrap();
    assert_eq!(reply["file"].as_str().unwrap().as_bytes(), file);
    assert!(file.starts_with(b"-----BEGIN AGE ENCRYPTED FILE-----"));
    assert_eq!(machine.events(), []);
}

#[test]
fn an_add_a_change_and_a_delete_do_what_they_say() {
    let machine = Machine::new();
    let before = machine.book();
    assert_eq!(machine.ask(&add(login())), json!({ "ok": true, "id": 4 }));
    let logged = Event::Logged("add login 4 \"Bank\", asked for by session \"phone-1\"".into());
    assert_eq!(machine.events(), [asked(), Event::Saved, logged]);
    let added = machine.book();
    assert_eq!(added.next_id, 5);
    assert_eq!(added.recovery, before.recovery);
    assert_eq!(added.logins[..2], before.logins);
    assert_eq!(added.logins[2].fields.password.expose(), "another-Secret");
    assert_eq!(added.logins[2].fields.setup_key, None);

    // What a change leaves out stays.
    let renamed = change(1, json!({ "name": "Rose shop" }));
    assert_eq!(machine.ask(&renamed), json!({ "ok": true }));
    let logged = "change login 1 \"Rose shop\", asked for by session \"phone-1\"";
    assert_eq!(machine.events()[2], Event::Logged(logged.into()));
    assert_eq!(machine.book().logins[0].fields, fields("Rose shop"));
    assert_eq!(machine.book().logins[1..], added.logins[1..]);
    machine.ask(&change(1, json!({ "password": "new", "setup_key": null })));
    let changed = &machine.book().logins[0].fields;
    assert_eq!(
        (changed.password.expose(), &changed.setup_key),
        ("new", &None)
    );

    assert_eq!(machine.ask(&delete(4)), json!({ "ok": true }));
    machine.ask(&add(login()));
    let ids: Vec<u64> = machine.book().logins.iter().map(|login| login.id).collect();
    assert_eq!(ids, [1, 3, 5], "an id is used once");
}

#[test]
fn only_a_clear_yes_of_the_warden_counts() {
    let machine = Machine::new();
    let long = format!(r#"{{"decision":"allow","session":"{}"}}"#, "s".repeat(257));
    let padded = format!("{ALLOW}{}", " ".repeat(64 * 1024));
    for (answer, code) in [
        (
            Some(r#"{"ok":true,"decision":"deny","reason":"no"}"#),
            "unconfirmed",
        ),
        (Some(r#"{"decision":"deny","session":7}"#), "unconfirmed"),
        (None, "unchecked"),
        (Some(""), "unchecked"),
        (Some("[]"), "unchecked"),
        (Some(r#"{"decision":"allow"}"#), "unchecked"),
        (Some(r#"{"decision":"allow","session":null}"#), "unchecked"),
        (Some(r#"{"decision":"allow","session":""}"#), "unchecked"),
        (Some(r#"{"decision":"allow","session":"a b"}"#), "unchecked"),
        (Some(r#"{"decision":"allow","session":"a\n"}"#), "unchecked"),
        (
            Some(r#"{"decision":"Allow","session":"phone"}"#),
            "unchecked",
        ),
        (Some(r#"{"decision":true,"session":"phone"}"#), "unchecked"),
        (Some(r#"{"ok":false,"reason":"deny"}"#), "unchecked"),
        (
            Some(r#"{"decision":"deny","decision":"allow","session":"phone"}"#),
            "unchecked",
        ),
        (
            Some(r#"{"decision":"allow","session":"phone"} {}"#),
            "unchecked",
        ),
        (Some(&long), "unchecked"),
        (Some(&padded), "unchecked"),
    ] {
        *machine.fake.answer.lock().unwrap() = answer.map(Into::into);
        for (request, op) in [
            (add(login()), "add"),
            (change(1, json!({})), "change"),
            (delete(1), "delete"),
        ] {
            let logged = Event::Logged(format!("{op} refused: {code}"));
            assert_eq!(
                machine.refused(&request, code),
                [asked(), logged],
                "{answer:?}"
            );
        }
    }
}

#[test]
fn a_change_that_cannot_be_made_never_reaches_the_warden() {
    let machine = Machine::new();
    let refused = |request: &Value, code: &str| {
        let op = request["op"].as_str().unwrap();
        let logged = Event::Logged(format!("{op} refused: {code}"));
        assert_eq!(machine.refused(request, code), [logged]);
    };
    refused(&change(2, json!({})), "not_found");
    refused(&delete(4), "not_found");

    let mut book = machine.book();
    book.next_id = u64::MAX;
    machine.put(&book);
    refused(&add(login()), "full");
    assert_eq!(machine.ask(&delete(1))["ok"], true);

    let logins = (1..=500).map(|id| Login {
        id,
        fields: fields("x"),
    });
    book.logins = logins.collect();
    book.next_id = 501;
    machine.put(&book);
    refused(&add(login()), "full");
    assert_eq!(machine.ask(&change(500, json!({})))["ok"], true);
}

#[test]
fn each_field_keeps_its_rule() {
    let machine = Machine::new();
    let bad = [
        (
            "name",
            "invalid_name",
            vec![json!(""), json!("a\u{85}b"), json!("é".repeat(101))],
        ),
        (
            "sites",
            "invalid_sites",
            vec![
                json!([]),
                json!(vec!["a.example"; 11]),
                json!(["a.example", ""]),
                json!(["A.example"]),
                json!(["https://a.example"]),
                json!(["a.example/x"]),
                json!(["*.example"]),
                json!(["a..example"]),
                json!(["a.example."]),
                json!(["-a.example"]),
                json!(["a-.example"]),
                json!(["a.example:"]),
                json!(["a.example:0"]),
                json!(["a.example:080"]),
                json!(["a.example:65536"]),
                json!(["a.example:80:80"]),
                json!(["a".repeat(64)]),
                json!([vec!["a".repeat(50); 5].join(".")]),
            ],
        ),
        (
            "user_name",
            "invalid_user_name",
            vec![json!("a\tb"), json!("é".repeat(257))],
        ),
        (
            "password",
            "invalid_password",
            vec![json!(""), json!("a\nb"), json!("é".repeat(2049))],
        ),
        (
            "setup_key",
            "invalid_setup_key",
            vec![
                json!(""),
                json!("GEZD"),
                json!(format!("{SETUP_KEY}\n")),
                json!(format!("{SETUP_KEY}{}", " ".repeat(1024))),
            ],
        ),
    ];
    for (field, code, values) in &bad {
        for value in values {
            machine.refused(&add(login_with(field, value.clone())), code);
            machine.refused(&change(1, json!({ *field: value })), code);
        }
    }
    // The first bad field names the refusal, whatever else is wrong.
    let mut request = login();
    for (field, code, values) in bad.iter().rev() {
        request[*field] = values[0].clone();
        machine.refused(&add(request.clone()), code);
    }
    machine.refused(&change(99, json!({ "name": "" })), "invalid_name");

    for (field, value) in [
        ("name", json!("é".repeat(100))),
        ("name", json!(" ")),
        ("sites", json!(vec!["localhost"; 10])),
        ("sites", json!(["xn--a.example:65535"])),
        (
            "sites",
            json!([format!("{}:1", vec!["a".repeat(63); 3].join("."))]),
        ),
        ("user_name", json!("")),
        ("password", json!("é".repeat(2048))),
        ("setup_key", Value::Null),
        (
            "setup_key",
            json!(format!("otpauth://totp/x?secret={SETUP_KEY}")),
        ),
    ] {
        let reply = machine.ask(&add(login_with(field, value.clone())));
        assert_eq!(reply["ok"], true, "{field}: {value}");
    }
}

#[test]
fn a_line_of_another_shape_is_no_request() {
    let machine = Machine::new();
    let deep = |levels: usize| format!("{}{}", "[".repeat(levels), "]".repeat(levels));
    let with = |text: &str, other: &str| add(login()).to_string().replace(text, other);
    let mut lines = vec![
        String::new(),
        "list".to_owned(),
        "[]".to_owned(),
        "{}".to_owned(),
        r#"{"op":"show","id":1}"#.to_owned(),
        r#"{"op":"get","id":1}"#.to_owned(),
        r#"{"op":"code","id":1}"#.to_owned(),
        r#"{"op":"list","id":1}"#.to_owned(),
        r#"{"op":"list","op":"list"}"#.to_owned(),
        r#"{"op":"list"} {"op":"list"}"#.to_owned(),
        "\u{feff}{\"op\":\"list\"}".to_owned(),
        format!(r#"{{"op":"list"}}{}"#, " ".repeat(64 * 1024)),
        format!(r#"{{"op":"list","x":{}}}"#, deep(2000)),
        with(CHANGE, &CHANGE.to_uppercase()),
        with(CHANGE, &CHANGE[1..]),
        with("\"sam\"", "null"),
        with("\"sam\"", "7"),
        with("\"user_name\"", "\"username\""),
        with("\"Bank\"", "\"Bank\",\"name\":\"Bank\""),
        with("\"Bank\"", "\"Bank\",\"id\":4"),
        json!({ "op": "add", "change": CHANGE }).to_string(),
        json!({ "op": "change", "change": CHANGE, "id": 1 }).to_string(),
        change(1, json!({ "name": null })).to_string(),
        change(1, json!({ "sites": "garden.example" })).to_string(),
    ];
    for id in ["\"1\"", "-1", "1.0", "1e0", "01", "18446744073709551616"] {
        lines.push(format!(
            r#"{{"op":"delete","change":"{CHANGE}","id":{id}}}"#
        ));
    }
    for line in lines {
        let reply = machine.ask_line(line.as_bytes());
        assert_eq!(reply["code"], "bad_request", "{line:.200}");
    }
    assert_eq!(
        machine.ask_line(b"{\"op\":\"list\xff\"}")["code"],
        "bad_request"
    );
    assert_eq!(machine.events(), [], "no one hears of it");
}

#[test]
fn a_file_the_store_did_not_write_is_left_alone() {
    let machine = Machine::new();
    let good = machine.book();
    let sealed = store::seal(&good, &machine.key.to_public()).unwrap();
    let mut files = vec![None, Some(Vec::new()), Some(b"not a store".to_vec())];
    files.push(Some(sealed[..sealed.len() / 2].to_vec()));
    files.push(Some([&sealed[..], b"more"].concat()));
    // Encrypted for another server's key.
    files.push(store::seal(&good, &Identity::generate().to_public()));
    let wrong: [fn(&mut Book); 7] = [
        |book| book.version = 2,
        |book| book.next_id = 0,
        |book| book.next_id = 3,
        |book| book.logins[0].id = 0,
        |book| book.logins[0].id = 3,
        |book| book.logins[0].fields.name.clear(),
        |book| book.logins[1].fields.setup_key = Some(Secret::new("no key".into())),
    ];
    for break_it in wrong {
        let mut book = good.clone();
        break_it(&mut book);
        files.push(store::seal(&book, &machine.key.to_public()));
    }
    for file in files {
        *machine.fake.file.lock().unwrap() = file;
        for op in ["list", "file"] {
            assert_eq!(machine.refused(&json!({ "op": op }), "damaged"), []);
        }
        for request in [add(login()), change(1, json!({})), delete(99)] {
            let logged = format!("{} refused: damaged", request["op"].as_str().unwrap());
            assert_eq!(
                machine.refused(&request, "damaged"),
                [Event::Logged(logged)]
            );
        }
    }
}

#[test]
fn the_file_holds_a_book_and_nothing_else() {
    let machine = Machine::new();
    let book = machine.book();
    let text = String::from_utf8(store::encode(&book)).unwrap();
    assert_eq!(store::decode(text.as_bytes()), Some(book));
    for (part, other) in [
        ("\"version\":1", "\"version\":1,\"version\":1"),
        ("\"version\":1", "\"version\":1,\"more\":1"),
        ("\"version\":1", "\"version\":1.0"),
        ("\"id\":1", "\"id\":1,\"code\":\"\""),
        ("\"id\":1", "\"id\":1,\"id\":1"),
        ("\"recovery\":\"age1", "\"recovery\":\"age2"),
        ("\"next_id\":4,", ""),
        ("\"user_name\":\"sam\",", ""),
    ] {
        let changed = text.replacen(part, other, 1);
        assert_ne!(changed, text, "{part}");
        assert_eq!(store::decode(changed.as_bytes()), None, "{other}");
    }
    assert_eq!(store::decode(format!("{text} {{}}").as_bytes()), None);
}

#[test]
fn a_write_that_fails_says_what_is_in_place() {
    let machine = Machine::new();
    *machine.fake.saved.lock().unwrap() = Saved::NotSaved;
    let logged = Event::Logged("add refused: not_saved".into());
    let events = machine.refused(&add(login()), "not_saved");
    assert_eq!(events, [asked(), Event::Saved, logged]);

    *machine.fake.saved.lock().unwrap() = Saved::Unsure;
    assert_eq!(machine.ask(&delete(1))["code"], "unsure");
    let logged = "delete login 1 \"Garden shop\", asked for by session \"phone-1\", unsure";
    assert_eq!(machine.events()[2..], [Event::Logged(logged.into())]);
    assert_eq!(machine.book().logins.len(), 1);
}

#[test]
fn no_value_is_in_a_log_line_or_another_reply() {
    let machine = Machine::new();
    let secret = "tulip";
    let login = json!({ "name": "Bank\u{2028}\"x\"", "sites": ["bank.example"], "user_name": "sam",
                        "password": secret, "setup_key": SETUP_KEY });
    let mut requests = vec![json!({ "op": "list" }), add(login.clone()), delete(99)];
    requests.push(change(1, login.clone()));
    requests.push(add(login_with("name", json!(""))));
    requests.push(json!({ "op": "show", "login": login }));
    let mut said = String::new();
    for answer in [ALLOW, r#"{"decision":"deny"}"#, "tulip"] {
        *machine.fake.answer.lock().unwrap() = Some(answer.into());
        for saved in [Saved::Saved, Saved::Unsure, Saved::NotSaved] {
            *machine.fake.saved.lock().unwrap() = saved;
            for request in &requests {
                said += &machine.ask(request).to_string();
            }
        }
    }
    for event in machine.events() {
        if let Event::Logged(line) = event {
            assert!(!line.contains(['\n', '\u{2028}']), "{line}");
            assert!(
                !line.contains("sam") && !line.contains("bank.example"),
                "{line}"
            );
            said += &line;
        }
    }
    let code = loop_vault::code::Key::read(SETUP_KEY).unwrap();
    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_secs();
    for value in [secret, SETUP_KEY, PASSWORD, &code.code(now)] {
        assert!(!said.contains(value), "{value}");
    }
    assert_eq!(format!("{:?}", Secret::new(PASSWORD.into())), "Secret");
}

#[test]
fn changes_made_at_once_all_count() {
    let machine = Machine::new();
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| (0..5).for_each(|_| drop(machine.ask(&add(login())))));
        }
    });
    let ids: Vec<u64> = machine.book().logins.iter().map(|login| login.id).collect();
    assert_eq!(ids, [vec![1, 3], (4..44).collect()].concat());
}

/// Socket pairs stand in for the listener's connections, so this runs where a sandbox forbids sockets.
#[test]
fn while_sixteen_connections_are_open_the_next_waits_for_its_answer() {
    let (connect, incoming) = mpsc::channel();
    let vault = Machine::new().vault;
    let served = std::thread::spawn(move || serve(incoming.into_iter(), vault));
    let open = || {
        let (ours, theirs) = UnixStream::pair().unwrap();
        connect.send(Ok(theirs)).unwrap();
        ours
    };
    let mut idle: Vec<_> = (0..16).map(|_| open()).collect();
    let mut next = open();
    next.write_all(b"{\"op\":\"list\"}\n").unwrap();
    next.set_read_timeout(Some(Duration::from_millis(300)))
        .unwrap();
    let waits = next.read(&mut [0]).unwrap_err();
    assert_eq!(waits.kind(), ErrorKind::WouldBlock);

    idle.pop();
    next.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut reply = String::new();
    next.read_to_string(&mut reply).unwrap();
    assert!(reply.starts_with(r#"{"ok":true,"logins":["#), "{reply}");

    drop((idle, connect));
    served.join().unwrap();
}
