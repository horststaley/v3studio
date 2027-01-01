//! The use of a login: what the owner's Yes gives out, for what, and until when. The numbers are those
//! of the README's "The use of a login".

use loop_vault::code::Key;
use loop_vault::uses::{Uses, shown};

use super::*;

pub const NOW: u64 = 1_798_559_161;
const DAY: u64 = 24 * 60 * 60;
const USE: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

/// The use that `yes` is for, as V3 Studio's server asks for it.
fn use_of(run: &str) -> Value {
    json!({ "op": "use", "use": USE, "run": run, "login": 1, "site": "garden.example",
            "thread": "t-1", "target": { "tab": "tab-1" } })
}

fn key_use(run: &str) -> Value {
    with(use_of(run), &json!({ "target": orders() }))
}

fn orders() -> Value {
    json!({ "server": "orders", "header": "X-Api-Key", "scope": "all" })
}

/// The warden's answer about a Yes that a phone signed at `signed_at`.
fn yes(lasts: &str, signed_at: u64) -> Value {
    json!({ "decision": "allow", "reasons": ["…"], "policy_version": "9f2c", "seq": 16,
            "login": {
                "use": { "login": 1, "name": "Garden shop", "user_name": "sam",
                         "site": "garden.example", "reason": "To read the open orders.",
                         "thread": "t-1", "thread_title": "Sort the open orders",
                         "project": "Garden tools", "target": { "tab": "tab-1" } },
                "lasts": lasts, "signed_at": signed_at } })
}

fn yes_to(change: &Value) -> Value {
    let mut yes = yes("once", NOW);
    let what = yes["login"]["use"].take();
    yes["login"]["use"] = with(what, change);
    yes
}

/// `value` with the members of `change` in the place of its own.
fn with(mut value: Value, change: &Value) -> Value {
    for (key, new) in change.as_object().unwrap() {
        value[key] = new.clone();
    }
    value
}

fn asked_use(run: &str) -> Event {
    Event::Asked(format!(
        "{{\"op\":\"use\",\"use\":\"{USE}\",\"run\":\"{run}\"}}\n"
    ))
}

fn asked_yes(run: &str) -> Event {
    Event::Asked(format!("{{\"op\":\"login\",\"run\":\"{run}\"}}\n"))
}

fn use_refused(code: &str) -> Event {
    Event::Logged(format!("use refused: {code}"))
}

fn code_at(now: u64) -> String {
    Key::read(SETUP_KEY).unwrap().code(now)
}

fn gives(until: u64, now: u64) -> Value {
    json!({ "ok": true, "user_name": "sam", "password": PASSWORD, "code": code_at(now),
            "until": until })
}

impl Machine {
    /// `new`, whose warden has read `yes` in every run.
    fn told(yes: &Value) -> Self {
        let machine = Machine::new();
        machine.says(yes);
        machine
    }

    fn says(&self, yes: &Value) {
        *self.fake.yes.lock().unwrap() = Some(yes.to_string().into());
    }

    fn at(&self, now: u64) {
        *self.fake.now.lock().unwrap() = now;
    }

    fn uses(&self) -> Result<Option<Vec<u8>>, Code> {
        self.fake.uses.lock().unwrap().clone()
    }

    fn yeses(&self) -> Vec<Value> {
        let list = self.ask(&json!({ "op": "list" }));
        list["yeses"].as_array().unwrap().clone()
    }

    /// `refused`, with the Yeses unchanged too.
    fn not_used(&self, request: &Value, code: &str) -> Vec<Event> {
        let before = self.uses();
        let events = self.refused(request, code);
        assert_eq!(self.uses(), before, "{request}");
        assert_eq!(events.last(), Some(&use_refused(code)), "{request}");
        events
    }
}

#[test]
fn a_yes_gives_the_values_of_its_login_for_its_use() {
    let machine = Machine::told(&yes("once", NOW));
    assert_eq!(machine.ask(&use_of("r1")), gives(NOW + 300, NOW));
    let logged = "use login 1 \"Garden shop\" on \"garden.example\", for the thread \
                  \"Sort the open orders\" (\"t-1\") of \"Garden tools\", on the Yes of run r1";
    assert_eq!(
        machine.events(),
        [
            asked_use("r1"),
            asked_yes("r1"),
            Event::SavedUses,
            Event::Logged(logged.into())
        ]
    );
    let list = machine.ask(&json!({ "op": "list" }));
    assert_eq!(
        list["logins"][0]["last_use"],
        json!({ "at": NOW, "thread_title": "Sort the open orders", "project": "Garden tools" })
    );
    assert_eq!(list["logins"][1].get("last_use"), None);
    let held = json!({ "run": "r1", "login": 1, "site": "garden.example", "thread": "t-1",
        "thread_title": "Sort the open orders", "project": "Garden tools", "tab": "tab-1",
        "until": NOW + 300 });
    assert_eq!(list["yeses"], json!([held]));

    // A login without a user name or a setup key.
    let mut book = machine.book();
    book.logins[0].fields.user_name.clear();
    book.logins[0].fields.setup_key = None;
    machine.put(&book);
    machine.says(&yes_to(&json!({ "user_name": "" })));
    assert_eq!(
        machine.ask(&use_of("r2")),
        json!({ "ok": true, "user_name": "", "password": PASSWORD, "until": NOW + 300 })
    );
}

#[test]
fn nothing_goes_out_unless_v3_studio_asks_and_the_warden_has_a_yes() {
    let machine = Machine::told(&yes("once", NOW));
    let allowed = r#"{"decision":"allow"}"#;
    for (answer, code) in [
        (Some(r#"{"decision":"deny"}"#), "no_yes"),
        (None, "unchecked"),
        (Some(""), "unchecked"),
        (Some(r#"{"ok":true}"#), "unchecked"),
        (
            Some(r#"{"decision":"deny","decision":"allow"}"#),
            "unchecked",
        ),
    ] {
        *machine.fake.answer.lock().unwrap() = answer.map(Into::into);
        let events = machine.not_used(&use_of("r1"), code);
        assert_eq!(events, [asked_use("r1"), use_refused(code)], "{answer:?}");
    }

    *machine.fake.answer.lock().unwrap() = Some(allowed.into());
    let right = yes("once", NOW);
    let mut without = right.clone();
    without["login"]["use"]
        .as_object_mut()
        .unwrap()
        .remove("thread");
    let answers = [
        (Some(r#"{"decision":"deny"}"#.to_owned()), "no_yes"),
        (
            Some(with(right.clone(), &json!({ "decision": "deny" })).to_string()),
            "no_yes",
        ),
        (None, "unchecked"),
        (Some(allowed.to_owned()), "unchecked"),
        (Some(without.to_string()), "unchecked"),
        (Some(yes("ever", NOW).to_string()), "unchecked"),
        (Some(yes_to(&json!({ "more": 1 })).to_string()), "unchecked"),
        (
            Some(yes_to(&json!({ "login": "1" })).to_string()),
            "unchecked",
        ),
        (
            Some(yes_to(&json!({ "target": { "tab": "tab-1", "server": "orders" } })).to_string()),
            "unchecked",
        ),
        (
            Some(right.to_string().replace(&NOW.to_string(), "null")),
            "unchecked",
        ),
    ];
    for (answer, code) in answers {
        *machine.fake.yes.lock().unwrap() = answer.clone().map(Into::into);
        let events = machine.not_used(&use_of("r1"), code);
        assert_eq!(
            events,
            [asked_use("r1"), asked_yes("r1"), use_refused(code)],
            "{answer:?}"
        );
    }
    assert_eq!(machine.uses(), Ok(None));
}

#[test]
fn a_yes_is_for_its_own_use_alone() {
    let others = [
        json!({ "login": 3 }),
        json!({ "site": "other.example" }),
        json!({ "thread": "t-2" }),
        json!({ "target": orders() }),
    ];
    let other_tab = json!({ "target": { "tab": "tab-2" } });
    for lasts in ["once", "thread"] {
        let machine = Machine::told(&yes(lasts, NOW));
        let refuse_others = || {
            for other in &others {
                machine.not_used(&with(use_of("r1"), other), "other_use");
            }
        };
        refuse_others();
        assert_eq!(machine.ask(&use_of("r1"))["ok"], true);
        refuse_others();
        let elsewhere = with(use_of("r1"), &other_tab);
        if lasts == "once" {
            machine.not_used(&elsewhere, "other_use");
        } else {
            assert_eq!(machine.ask(&elsewhere)["ok"], true);
            assert_eq!(machine.yeses()[0].get("tab"), None);
        }
    }
    let machine = Machine::told(&yes_to(&json!({ "target": orders() })));
    for (member, other) in [
        ("server", "bills"),
        ("header", "Authorization"),
        ("scope", "project"),
    ] {
        let target = with(orders(), &json!({ member: other }));
        let request = with(key_use("r1"), &json!({ "target": target }));
        machine.not_used(&request, "other_use");
    }
    machine.not_used(&use_of("r1"), "other_use");
}

#[test]
fn the_login_must_still_be_the_one_on_the_card() {
    type Change = fn(&mut Fields);
    let changes: [(Change, &str); 4] = [
        (|login| login.name = "Rose shop".into(), "other_use"),
        (|login| login.user_name = "ana".into(), "other_use"),
        (|login| login.user_name.clear(), "other_use"),
        (
            |login| login.sites = vec!["new.example".into()],
            "other_use",
        ),
    ];
    for used_before in [false, true] {
        for (change, code) in changes {
            let machine = Machine::told(&yes("thread", NOW));
            if used_before {
                assert_eq!(machine.ask(&use_of("r1"))["ok"], true);
            }
            let mut book = machine.book();
            change(&mut book.logins[0].fields);
            machine.put(&book);
            machine.not_used(&use_of("r1"), code);
        }
    }
    let machine = Machine::told(&yes("thread", NOW));
    machine.ask(&use_of("r1"));
    let mut book = machine.book();
    // What the card doesn't show may change, and a use gives what is there now.
    book.logins[0].fields.password = Secret::new("new".into());
    book.logins[0].fields.sites.push("more.example".into());
    machine.put(&book);
    assert_eq!(machine.ask(&use_of("r1"))["password"], "new");
    book.logins.remove(0);
    machine.put(&book);
    machine.not_used(&use_of("r1"), "not_found");
}

#[test]
fn a_yes_ends_when_it_was_to_end_whatever_happens_meanwhile() {
    for (lasts, signed_at, until) in [
        ("once", NOW, NOW + 300),
        ("once", NOW - 3000, NOW + 300),
        ("thread", NOW, NOW + DAY),
        ("thread", NOW - 3000, NOW - 3000 + DAY),
        // A phone whose clock is ahead.
        ("thread", NOW + 200, NOW + DAY),
    ] {
        let mut machine = Machine::told(&yes(lasts, signed_at));
        assert_eq!(machine.ask(&use_of("r1")), gives(until, NOW));
        // From here on the warden has nothing more to say about the Yes, and isn't asked.
        *machine.fake.yes.lock().unwrap() = None;
        for (now, holds) in [
            (NOW + 200, true),
            (until - 1, true),
            (NOW - 1, false),
            (until, false),
            (until + DAY, false),
        ] {
            // A restart, as all the service keeps is in its files.
            machine.vault = Vault::new(again(&machine.key), Handle(Arc::clone(&machine.fake)));
            machine.at(now);
            assert_eq!(machine.yeses().len(), usize::from(holds), "{lasts} {now}");
            machine.events();
            if holds {
                assert_eq!(machine.ask(&use_of("r1")), gives(until, now));
                let events = machine.events();
                assert_eq!(events[..2], [asked_use("r1"), Event::SavedUses]);
            } else {
                machine.not_used(&use_of("r1"), "ended");
            }
        }
    }
}

#[test]
fn a_run_gives_one_yes_and_never_again() {
    let machine = Machine::told(&yes("once", NOW));
    machine.ask(&use_of("r1"));
    // Another use rewrites the file, without what has become too old.
    for now in [NOW + 300, NOW + 7200] {
        machine.at(now);
        machine.says(&yes("once", now));
        assert_eq!(machine.ask(&use_of(&format!("r-{now}")))["ok"], true);
        machine.not_used(&use_of("r1"), "ended");
    }
    machine.at(NOW + 7201);
    machine.says(&yes("once", NOW + 7201));
    machine.ask(&use_of("r2"));
    let text = String::from_utf8(machine.uses().unwrap().unwrap()).unwrap();
    assert!(!text.contains(r#""run":"r1""#), "{text}");
    // A Yes that would end before it begins isn't one.
    machine.says(&yes("thread", NOW + 7201 - DAY));
    machine.not_used(&use_of("r3"), "ended");
}

#[test]
fn a_run_gives_no_second_yes_however_old_v3_studio_says_the_answer_is() {
    let old = yes("once", NOW - DAY);
    let machine = Machine::told(&old);
    machine.ask(&use_of("r1"));
    // For as long as the warden takes the signature.
    for now in [NOW + 300, NOW + 3900] {
        machine.at(now);
        assert_eq!(machine.ask(&use_of(&format!("r-{now}")))["ok"], true);
        machine.not_used(&use_of("r1"), "ended");
    }
}

#[test]
fn a_key_goes_into_an_mcp_server_s_settings_once() {
    let machine = Machine::told(&yes_to(&json!({ "target": orders() })));
    assert_eq!(
        machine.ask(&key_use("r1")),
        json!({ "ok": true, "password": PASSWORD, "until": NOW + 300 })
    );
    assert_eq!(machine.yeses(), [] as [Value; 0]);
    machine.not_used(&key_use("r1"), "ended");

    // Also when it is asked for many times at once.
    let given = std::thread::scope(|scope| {
        let asked: Vec<_> = (0..8)
            .map(|_| scope.spawn(|| machine.ask(&key_use("r2"))["ok"] == true))
            .collect();
        asked
            .into_iter()
            .map(|one| one.join().unwrap())
            .filter(|given| *given)
            .count()
    });
    assert_eq!(given, 1);
}

#[test]
fn the_owner_ends_every_yes_and_a_thread_s_end_its_own() {
    let machine = Machine::told(&yes("thread", NOW));
    let end = json!({ "op": "end" });
    let end_thread = |thread: &str| json!({ "op": "end", "thread": thread });
    machine.ask(&use_of("r1"));
    machine.says(&with_thread("t-2"));
    let in_t2 = |run: &str| with(use_of(run), &json!({ "thread": "t-2" }));
    machine.ask(&in_t2("r2"));
    machine.events();

    assert_eq!(machine.ask(&end_thread("t-3")), json!({ "ok": true }));
    assert_eq!(machine.events(), []);
    assert_eq!(machine.ask(&end_thread("t-1")), json!({ "ok": true }));
    let logged = Event::Logged("end every Yes of the thread \"t-1\"".into());
    assert_eq!(machine.events(), [Event::SavedUses, logged]);
    machine.not_used(&use_of("r1"), "ended");
    assert_eq!(machine.ask(&in_t2("r2"))["ok"], true);

    machine.at(NOW + 10);
    machine.events();
    assert_eq!(machine.ask(&end), json!({ "ok": true }));
    let logged = Event::Logged("end every Yes".into());
    assert_eq!(machine.events(), [Event::SavedUses, logged]);
    assert_eq!(machine.yeses(), [] as [Value; 0]);
    machine.not_used(&in_t2("r2"), "ended");
    // One signed until then that no use had taken counts no more; a later one does.
    for (signed_at, code) in [(NOW + 9, "ended"), (NOW + 10, "ended")] {
        machine.says(&yes("once", signed_at));
        machine.not_used(&use_of("r3"), code);
    }
    machine.says(&yes("once", NOW + 11));
    assert_eq!(machine.ask(&use_of("r3"))["ok"], true);
    // The last use stays on the page.
    let list = machine.ask(&json!({ "op": "list" }));
    assert_eq!(list["logins"][0]["last_use"]["at"], NOW + 10);

    for (saved, code) in [(Saved::NotSaved, "not_saved"), (Saved::Unsure, "unsure")] {
        *machine.fake.saved.lock().unwrap() = saved;
        assert_eq!(machine.ask(&end)["code"], code);
    }
}

fn with_thread(thread: &str) -> Value {
    let mut yes = yes("thread", NOW);
    yes["login"]["use"]["thread"] = thread.into();
    yes
}

#[test]
fn a_use_the_disk_does_not_have_gives_nothing() {
    let machine = Machine::told(&yes("once", NOW));
    *machine.fake.saved.lock().unwrap() = Saved::NotSaved;
    let events = machine.not_used(&use_of("r1"), "not_saved");
    assert_eq!(events[2], Event::SavedUses);
    *machine.fake.saved.lock().unwrap() = Saved::Unsure;
    assert_eq!(
        machine.ask(&use_of("r1")),
        json!({ "ok": false, "code": "unsure", "reason": Code::Unsure.words().1 })
    );
    // It is taken all the same: its time runs from then.
    *machine.fake.saved.lock().unwrap() = Saved::Saved;
    machine.at(NOW + 100);
    assert_eq!(machine.ask(&use_of("r1")), gives(NOW + 300, NOW + 100));
}

#[test]
fn a_damaged_file_of_yeses_gives_nothing_until_every_yes_is_ended() {
    let machine = Machine::told(&yes("once", NOW));
    machine.ask(&use_of("r1"));
    let good = String::from_utf8(machine.uses().unwrap().unwrap()).unwrap();
    assert!(Uses::decode(good.as_bytes()).is_some());
    let until = |until: u64| format!("\"until\":{until}");
    let hold = &good[good.find("[{").unwrap() + 1..good.find("}]").unwrap() + 1];
    let last = &good[good.rfind("[{").unwrap() + 1..good.rfind("}]").unwrap() + 1];
    let mut files = vec![Err(Code::Damaged), Ok(Some(Vec::new()))];
    for (part, other) in [
        // An end the Yes doesn't have.
        (until(NOW + 300), until(NOW + 301)),
        (until(NOW + 300), until(NOW + DAY)),
        (until(NOW + 300), until(NOW + 299)),
        ("\"version\":1".into(), "\"version\":2".into()),
        ("\"version\":1".into(), "\"version\":1,\"more\":1".into()),
        ("\"lasts\":\"once\"".into(), "\"lasts\":\"ever\"".into()),
        ("\"run\":\"r1\",".into(), String::new()),
        ("\"ended\":0,".into(), String::new()),
        ("\"ended\":0".into(), "\"ended\":0,\"ended\":0".into()),
        ("\"at\":".into(), "\"more\":1,\"at\":".into()),
        ("\"tab\":".into(), "\"more\":\"\",\"tab\":".into()),
        // Two of one run, and two last uses of one login.
        (hold.into(), format!("{hold},{hold}")),
        (last.into(), format!("{last},{last}")),
    ] {
        let changed = good.replacen(&part, &other, 1);
        assert_ne!(changed, good, "{part}");
        assert_eq!(Uses::decode(changed.as_bytes()), None, "{changed}");
        files.push(Ok(Some(changed.into())));
    }
    for file in files {
        *machine.fake.uses.lock().unwrap() = file;
        machine.not_used(&use_of("r1"), "damaged");
        machine.not_used(&use_of("r2"), "damaged");
        assert_eq!(
            machine.ask(&json!({ "op": "end", "thread": "t-1" }))["code"],
            "damaged"
        );
        let list = machine.ask(&json!({ "op": "list" }));
        assert_eq!(list["logins"].as_array().unwrap().len(), 2);
        assert_eq!(list.get("yeses"), None);
        assert_eq!(machine.ask(&json!({ "op": "end" }))["ok"], true);
        assert_eq!(machine.yeses(), [] as [Value; 0]);
        machine.not_used(&use_of("r1"), "ended");
    }
}

#[test]
fn it_holds_a_thousand_yeses_and_no_more() {
    let machine = Machine::told(&yes("thread", NOW));
    machine.ask(&use_of("r1"));
    let mut uses = Uses::decode(&machine.uses().unwrap().unwrap()).unwrap();
    let hold = uses.holds[0].clone();
    uses.holds.extend((2..=1000).map(|n| {
        let mut hold = hold.clone();
        hold.run = format!("r{n}");
        hold
    }));
    *machine.fake.uses.lock().unwrap() = Ok(Some(uses.encode()));
    machine.not_used(&use_of("more"), "full");
    assert_eq!(machine.ask(&use_of("r1000"))["ok"], true);
    uses.holds.push(hold);
    uses.holds[1000].run = "r1001".into();
    assert_eq!(Uses::decode(&uses.encode()), None);
}

#[test]
fn a_use_or_an_end_of_another_shape_is_no_request() {
    let machine = Machine::told(&yes("once", NOW));
    let mut requests = vec![
        json!({ "op": "end", "thread": null }),
        json!({ "op": "end", "run": "r1" }),
    ];
    for change in [
        json!({ "use": &USE[1..] }),
        json!({ "use": USE.to_uppercase() }),
        json!({ "run": "" }),
        json!({ "run": "r 1" }),
        json!({ "run": "r1\",\"op\":\"" }),
        json!({ "run": "r".repeat(101) }),
        json!({ "login": "1" }),
        json!({ "site": null }),
        json!({ "thread": 1 }),
        json!({ "target": "tab-1" }),
        json!({ "target": {} }),
        json!({ "target": { "tab": "tab-1", "scope": "all" } }),
        json!({ "target": { "server": "orders", "header": "X-Api-Key" } }),
        json!({ "change": USE }),
    ] {
        requests.push(with(use_of("r1"), &change));
    }
    for request in requests {
        let reply = machine.ask(&request);
        assert_eq!(reply["code"], "bad_request", "{request}");
    }
    assert_eq!(machine.events(), []);
}

#[test]
fn a_value_goes_out_in_the_reply_to_a_use_and_nowhere_else() {
    let machine = Machine::told(&yes("thread", NOW));
    assert_eq!(machine.ask(&use_of("r1")), gives(NOW + DAY, NOW));
    machine.not_used(&with(use_of("r1"), &json!({ "login": 3 })), "other_use");
    let mut said = String::from_utf8(machine.uses().unwrap().unwrap()).unwrap();
    for op in ["list", "end", "list"] {
        said += &machine.ask(&json!({ "op": op })).to_string();
    }
    said += &format!("{:?}", machine.events());
    for value in [PASSWORD, SETUP_KEY, &code_at(NOW)] {
        assert!(!said.contains(value), "{value}");
    }
}

#[test]
fn the_card_s_names_are_the_workflow_s_to_the_letter() {
    let cards: Value =
        serde_json::from_str(include_str!("../../../warden/tests/login-cards.json")).unwrap();
    for case in cards["shown"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        assert_eq!(shown(text), case["shown"].as_str().unwrap(), "{text:?}");
    }
    // A login whose name and user name a card can't show as they are.
    let machine = Machine::told(&yes_to(
        &json!({ "name": "Ana#s caf#", "user_name": "ana ruiz" }),
    ));
    let mut book = machine.book();
    book.logins[0].fields.name = "Ana*s café".into();
    book.logins[0].fields.user_name = "ana\u{a0}ruiz".into();
    machine.put(&book);
    assert_eq!(machine.ask(&use_of("r1"))["user_name"], "ana\u{a0}ruiz");
}
