#![no_main]

use libfuzzer_sys::fuzz_target;
use loop_warden::github::{RepoName, permissions_for, token_request_for};
use loop_warden::http::encode_segment;
use loop_warden::request::{MAX_MODEL, MAX_NAME, MAX_SPEND, Request, parse_request};

fuzz_target!(|line: &[u8]| {
    match parse_request(line) {
        Ok(Request::Credentials(asked)) => {
            for name in [&asked.run, &asked.step] {
                assert!(!name.is_empty() && name.chars().count() <= MAX_NAME);
                assert!(!name.chars().any(char::is_control));
                let encoded = encode_segment(name);
                assert!(
                    encoded.bytes().all(
                        |b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'~' | b'%')
                    )
                );
            }
            let repo = RepoName::parse(&asked.repo).expect("a parsed request's repo parses");
            assert_eq!(repo.full(), asked.repo);
            assert_eq!(repo.full().matches('/').count(), 1);
            for changes_ci in [false, true] {
                // Only a role the warden mints for parses, and only a builder's token writes.
                let permissions = permissions_for(&asked.role, changes_ci)
                    .expect("a parsed request's role mints");
                assert!(
                    asked.role == "builder"
                        || permissions.iter().all(|(_, level)| *level == "read")
                );
                // Only a builder in a chosen project may change CI files.
                assert!(
                    (asked.role == "builder" && changes_ci)
                        || permissions.iter().all(|(name, _)| *name != "workflows")
                );
                // The token request names this one repo, and nothing else.
                let body = token_request_for(&repo, permissions);
                let repos = body["repositories"].as_array().unwrap();
                assert_eq!(repos.len(), 1);
                assert_eq!(repos[0], repo.name.as_str());
                assert_eq!(body.as_object().unwrap().len(), 2);
            }
        }
        Ok(Request::Spend(asked)) => {
            assert!((1..=MAX_SPEND).contains(&asked.usd_micros));
        }
        Ok(Request::Usage(asked)) => {
            assert!(asked.reservation >= 1 && asked.usd_micros <= MAX_SPEND);
            if let Some(model) = &asked.model {
                assert!(!model.is_empty() && model.len() <= MAX_MODEL);
                assert!(
                    model
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
                );
            }
        }
        _ => {}
    }
});
