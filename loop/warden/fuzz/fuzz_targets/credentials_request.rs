#![no_main]

use libfuzzer_sys::fuzz_target;
use loop_warden::github::{RepoName, token_request};
use loop_warden::http::encode_segment;
use loop_warden::request::{MAX_NAME, MAX_SPEND, Request, parse_request};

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
            // The token request names this one repo, and nothing else.
            let body = token_request(&repo);
            let repos = body["repositories"].as_array().unwrap();
            assert_eq!(repos.len(), 1);
            assert_eq!(repos[0], repo.name.as_str());
            assert_eq!(body.as_object().unwrap().len(), 2);
        }
        Ok(Request::Spend(asked)) => {
            assert!((1..=MAX_SPEND).contains(&asked.usd_micros));
        }
        _ => {}
    }
});
