//! The owner's Yes, signed by a key that only their phone has. The README's "Signed answers" has the
//! rules, and `tests/signed-yes.json` holds the phones' code (`packages/client-runtime/src/signedAnswer.ts`)
//! and this one to the same bytes.

use ring::signature::{ECDSA_P256_SHA256_ASN1, UnparsedPublicKey};
use serde_json::Value;

use crate::github::parse_utc;
use crate::phones::{PhoneKey, unhex};
use crate::runs::Step;

/// The kinds of question whose Yes counts only with a signature. Nothing outside this list decides it.
const KINDS: [&str; 2] = ["root", "login"];

/// The one choice of such a question that counts without a signature: it lets nothing happen.
pub const NO: &str = "No";

pub fn needed(kind: &str) -> bool {
    KINDS.contains(&kind)
}

/// How long a Yes counts after the phone signed it, in seconds. What acts on one does so right after it.
const LASTS: u64 = 60 * 60;
/// How far the phone's clock may be ahead of this one, in seconds.
const AHEAD: u64 = 5 * 60;
/// The most choices of a question whose answer is signed. Each is signed with its description, so a
/// question that repeats one choice without end would make far more bytes than it has itself.
const MOST_CHOICES: usize = 10;

/// What the answers to this server are held against.
#[derive(Debug, Clone, Copy)]
pub struct Signers<'a> {
    /// The server's own name: `phones::server_name`.
    pub server: &'a str,
    pub phones: &'a [PhoneKey],
    /// The time at which something acts on the answer, in seconds since 1970: `server::unix_now`.
    pub now: u64,
}

impl Signers<'_> {
    /// For a question whose kind needs no signature. With these, none counts.
    pub const NONE: Signers<'static> = Signers {
        server: "",
        phones: &[],
        now: 0,
    };
}

/// The bytes that sign `choice` at `signed_at` as the answer to `step`, a question of `run`: the
/// format's name, then each text after its length in bytes. None when the question isn't all text, has
/// too many choices, or has no such choice.
pub fn message(
    server: &str,
    run: &str,
    step: &Step,
    choice: &str,
    signed_at: &str,
) -> Option<Vec<u8>> {
    let question = &step.request;
    let mut texts = vec![
        server,
        run,
        &step.name,
        step.asking.as_deref()?,
        choice,
        signed_at,
        question["title"].as_str()?,
        question["data"]["body"].as_str()?,
    ];
    let choices = question["choices"].as_array()?;
    if choices.len() > MOST_CHOICES || !choices.iter().any(|one| one == choice) {
        return None;
    }
    let details = question["choiceDetails"].as_array();
    for one in choices {
        texts.push(one.as_str()?);
        let detail = details.and_then(|all| all.iter().find(|detail| detail["value"] == *one));
        texts.push(
            detail
                .and_then(|detail| detail["description"].as_str())
                .unwrap_or(""),
        );
    }
    let mut bytes = b"v3studio signed yes 1\n".to_vec();
    for text in texts {
        bytes.extend_from_slice(format!("{}:{text}\n", text.len()).as_bytes());
    }
    Some(bytes)
}

/// Whether one of the owner's phones signed `choice` as the answer to `step`, a question of `run`, not
/// too long ago, or why that doesn't count.
pub fn check(step: &Step, run: &str, choice: &str, by: Signers<'_>) -> Result<(), String> {
    let name = &step.name;
    let signature = match step.result.get("signature") {
        Some(Value::String(signature)) => unhex(signature)
            .ok_or_else(|| format!("the signature on question {name:?}'s answer isn't one"))?,
        _ => {
            return Err(format!(
                "question {name:?}'s answer isn't signed by the owner's phone"
            ));
        }
    };
    let signed_at = step.result["signedAt"].as_str().unwrap_or("");
    let at = parse_utc(signed_at).ok_or_else(|| {
        format!("question {name:?}'s answer doesn't say when the owner's phone signed it")
    })?;
    if by.now > at + LASTS {
        return Err(format!(
            "the answer to question {name:?} has run out: the owner's phone signed it at {signed_at}, more than an hour ago, so ask again"
        ));
    }
    if at > by.now + AHEAD {
        return Err(format!(
            "the answer to question {name:?} is signed for {signed_at}, more than 5 minutes ahead, so the phone's clock or this server's is wrong"
        ));
    }
    let message = message(by.server, run, step, choice, signed_at)
        .ok_or_else(|| format!("question {name:?} isn't one a phone can sign an answer to"))?;
    if by.phones.is_empty() {
        return Err("no phone is added here, so no signed answer counts".into());
    }
    let signed = by.phones.iter().any(|phone| {
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, phone.point())
            .verify(&message, &signature)
            .is_ok()
    });
    signed.then_some(()).ok_or_else(|| {
        format!("none of the owner's phones signed this answer to exactly question {name:?}")
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use ring::rand::SystemRandom;
    use ring::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};
    use serde_json::json;

    use super::*;
    use crate::runs::StepRead;

    /// A phone made for a test.
    pub(crate) struct Phone(EcdsaKeyPair);

    impl Phone {
        pub(crate) fn new() -> Self {
            let (kind, random) = (&ECDSA_P256_SHA256_ASN1_SIGNING, SystemRandom::new());
            let key = EcdsaKeyPair::generate_pkcs8(kind, &random).unwrap();
            Phone(EcdsaKeyPair::from_pkcs8(kind, key.as_ref(), &random).unwrap())
        }

        pub(crate) fn key(&self) -> PhoneKey {
            PhoneKey::parse(&hex(self.0.public_key().as_ref())).unwrap()
        }

        /// The question as this phone signs its answer at `at`, for `run` on `server`.
        pub(crate) fn signs(
            &self,
            mut read: StepRead,
            server: &str,
            run: &str,
            at: &str,
        ) -> StepRead {
            let choice = read.step.result["choice"].as_str().unwrap();
            let bytes = message(server, run, &read.step, choice, at).unwrap_or_default();
            let signature = self.0.sign(&SystemRandom::new(), &bytes).unwrap();
            read.step.result["signature"] = hex(signature.as_ref()).into();
            read.step.result["signedAt"] = at.into();
            read
        }
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    pub(crate) fn shared() -> Value {
        serde_json::from_str(include_str!("../tests/signed-yes.json")).unwrap()
    }

    pub(crate) fn phone(which: &str) -> PhoneKey {
        PhoneKey::parse(shared()[which]["key"].as_str().unwrap()).unwrap()
    }

    fn text(value: &Value) -> String {
        value.as_str().unwrap().to_owned()
    }

    /// The question of an example, answered as it was signed.
    pub(crate) fn answered(example: &Value) -> Step {
        Step {
            name: text(&example["question"]),
            kind: "ask".into(),
            status: "completed".into(),
            result: json!({
                "choice": example["choice"],
                "asking": example["asking"],
                "answeredBySession": "phone",
                "signature": example["signature"],
                "signedAt": example["signedAt"],
            }),
            request: example["request"].clone(),
            asking: Some(text(&example["asking"])),
        }
    }

    /// When an example was signed.
    pub(crate) fn signed_at(example: &Value) -> u64 {
        parse_utc(example["signedAt"].as_str().unwrap()).unwrap()
    }

    /// `check` of an example once `change` changed its answered question, at the time it was signed,
    /// here `server` and `run`.
    fn checked(
        example: &Value,
        server: &str,
        run: &str,
        phones: &[PhoneKey],
        change: impl Fn(&mut Step),
    ) -> Result<(), String> {
        let mut step = answered(example);
        change(&mut step);
        let choice = text(&step.result["choice"]);
        let now = signed_at(example);
        check(
            &step,
            run,
            &choice,
            Signers {
                server,
                phones,
                now,
            },
        )
    }

    #[test]
    fn takes_what_the_phones_sign_byte_for_byte() {
        let shared = shared();
        let phones = [phone("other_phone"), phone("phone")];
        let examples = shared["examples"].as_array().unwrap();
        assert!(examples.len() >= 2);
        for example in examples {
            let (server, run) = (text(&example["server"]), text(&example["run"]));
            let step = answered(example);
            let lines: Vec<String> = example["bytes"]
                .as_array()
                .unwrap()
                .iter()
                .map(text)
                .collect();
            let bytes = message(
                &server,
                &run,
                &step,
                &text(&example["choice"]),
                &text(&example["signedAt"]),
            )
            .unwrap();
            assert_eq!(String::from_utf8(bytes).unwrap(), lines.join("\n"));
            // By either of two phones.
            checked(example, &server, &run, &phones, |_| {}).unwrap();
            checked(example, &server, &run, &phones[1..], |_| {}).unwrap();
            assert!(checked(example, &server, &run, &phones[..1], |_| {}).is_err());
            assert!(checked(example, &server, &run, &[], |_| {}).is_err());
        }
        let first = &examples[0];
        let (server, run) = (text(&first["server"]), text(&first["run"]));
        let by_other = shared["by_the_other_phone"].clone();
        let other = |step: &mut Step| step.result["signature"] = by_other.clone();
        checked(first, &server, &run, &phones, other).unwrap();
        assert!(checked(first, &server, &run, &phones[1..], other).is_err());
    }

    #[test]
    fn refuses_a_signature_over_anything_else() {
        let shared = shared();
        let example = &shared["examples"][0];
        let phones = [phone("phone")];
        let (server, run) = (text(&example["server"]), text(&example["run"]));
        checked(example, &server, &run, &phones, |_| {}).unwrap();
        assert!(checked(example, "garden-server2", &run, &phones, |_| {}).is_err());
        assert!(checked(example, &server, "run-2", &phones, |_| {}).is_err());

        type Change = fn(&mut Step);
        let changes: [(&str, Change); 24] = [
            ("another question", |step| step.name = "root/2".into()),
            ("another asking", |step| {
                step.asking = Some("asked-2".into())
            }),
            ("no asking", |step| step.asking = None),
            ("another choice", |step| step.result["choice"] = json!("No")),
            ("a choice not offered", |step| {
                step.result["choice"] = json!("Run it!");
            }),
            ("a time one second later", |step| {
                step.result["signedAt"] = json!("2026-12-29T10:00:01Z");
            }),
            ("no time", |step| {
                step.result.as_object_mut().unwrap().remove("signedAt");
            }),
            ("a time that isn't text", |step| {
                step.result["signedAt"] = json!(1_798_538_400);
            }),
            ("the same time, written in another way", |step| {
                step.result["signedAt"] = json!("2026-12-29T10:00:00.000Z");
            }),
            ("the same time, in another zone", |step| {
                step.result["signedAt"] = json!("2026-12-29T11:00:00+01:00");
            }),
            ("another title", |step| {
                step.request["title"] = json!("Run a command as root on garden-server!");
            }),
            ("no title", |step| step.request["title"] = Value::Null),
            ("another body", |step| {
                let body = step.request["data"]["body"].as_str().unwrap();
                step.request["data"]["body"] = json!(body.replace("7:30", "7:31"));
            }),
            ("no body", |step| step.request["data"] = json!({})),
            ("one more choice", |step| {
                step.request["choices"] = json!(["Run it", "No", "Later"]);
            }),
            ("the choices in another order", |step| {
                step.request["choices"] = json!(["No", "Run it"]);
            }),
            ("a choice that isn't text", |step| {
                step.request["choices"] = json!(["Run it", "No", 1]);
            }),
            ("no choices", |step| step.request["choices"] = json!([])),
            ("another description", |step| {
                step.request["choiceDetails"][0]["description"] = json!("Nothing runs.");
            }),
            ("no descriptions", |step| {
                step.request["choiceDetails"] = Value::Null;
            }),
            ("no signature", |step| {
                step.result.as_object_mut().unwrap().remove("signature");
            }),
            ("an empty signature", |step| {
                step.result["signature"] = json!("");
            }),
            ("a signature in capitals", |step| {
                let signature = step.result["signature"].as_str().unwrap();
                step.result["signature"] = json!(signature.to_uppercase());
            }),
            ("half a byte more", |step| {
                let signature = step.result["signature"].as_str().unwrap();
                step.result["signature"] = json!(format!("{signature}0"));
            }),
        ];
        for (what, change) in changes {
            assert!(
                checked(example, &server, &run, &phones, change).is_err(),
                "{what}"
            );
        }
        // The other example's signature, as an old one sent again.
        let old = shared["examples"][1]["signature"].clone();
        assert!(
            checked(example, &server, &run, &phones, |step| {
                step.result["signature"] = old.clone();
            })
            .is_err()
        );
    }

    #[test]
    fn counts_for_an_hour_after_it_was_signed() {
        let shared = shared();
        let phones = [phone("phone")];
        for example in shared["examples"].as_array().unwrap() {
            let step = answered(example);
            let (server, run) = (text(&example["server"]), text(&example["run"]));
            let at = signed_at(example);
            let acted = |now| {
                let signers = Signers {
                    server: &server,
                    phones: &phones,
                    now,
                };
                check(&step, &run, &text(&example["choice"]), signers)
            };
            for now in [at - 300, at - 1, at, at + 1, at + 3600] {
                acted(now).unwrap();
            }
            for now in [at + 3601, at + 86_400, u64::MAX] {
                assert!(acted(now).unwrap_err().contains("has run out"), "{now}");
            }
            for now in [0, at - 86_400, at - 301] {
                assert!(acted(now).unwrap_err().contains("minutes ahead"), "{now}");
            }
        }
    }

    #[test]
    fn a_text_never_passes_for_another_list_of_texts() {
        let mut step = answered(&shared()["examples"][0]);
        step.request = json!({"title": "a", "data": {"body": "b\n1:c"}, "choices": ["Yes"]});
        let one = message("s", "r", &step, "Yes", "t").unwrap();
        step.request = json!({"title": "a\n5:b", "data": {"body": "c"}, "choices": ["Yes"]});
        assert_ne!(message("s", "r", &step, "Yes", "t").unwrap(), one);
        // Lengths are bytes, not letters.
        step.request["title"] = json!("é");
        let bytes = String::from_utf8(message("s", "r", &step, "Yes", "t").unwrap()).unwrap();
        assert!(bytes.contains("\n2:é\n"));
        // The first description a choice has is the one shown.
        step.request["choiceDetails"] = json!([
            {"value": "Yes", "description": "one"}, {"value": "Yes", "description": "two"},
        ]);
        let bytes = message("s", "r", &step, "Yes", "t").unwrap();
        assert!(bytes.ends_with(b"3:Yes\n3:one\n"));
    }

    #[test]
    fn a_question_that_repeats_a_choice_makes_no_endless_bytes() {
        let mut step = answered(&shared()["examples"][0]);
        let mut signed = |repeats: usize| {
            let mut choices = vec!["Yes"];
            choices.resize(1 + repeats, "");
            step.request = json!({
                "title": "a",
                "data": {"body": "b"},
                "choices": choices,
                "choiceDetails": [{"value": "", "description": "long ".repeat(1000)}],
            });
            message("s", "r", &step, "Yes", "t")
        };
        assert!(signed(9).is_some());
        assert_eq!(signed(10), None);
        assert_eq!(signed(20_000), None);
    }
}
