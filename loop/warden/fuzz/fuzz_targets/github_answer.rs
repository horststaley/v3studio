#![no_main]

use libfuzzer_sys::fuzz_target;
use loop_warden::github::{MAX_LIFETIME, ROLES, RepoName, check_token_for};

const NOW: u64 = 1_800_000_000;

fuzz_target!(|body: &[u8]| {
    let repo = RepoName::parse("o/r").unwrap();
    for (_, asked) in ROLES {
        match check_token_for(body, &repo, asked, NOW) {
            Ok(minted) => {
                assert!(minted.expires_at > NOW && minted.expires_at <= NOW + MAX_LIFETIME);
                for (name, level) in &minted.permissions {
                    let pair = (name.as_str(), level.as_str());
                    assert!(pair == ("metadata", "read") || asked.contains(&pair));
                }
                // And every permission asked for, at the level asked.
                for (name, level) in *asked {
                    assert_eq!(
                        minted.permissions.get(*name).map(String::as_str),
                        Some(*level)
                    );
                }
            }
            Err((why, token)) => {
                // No error quotes the token GitHub sent.
                if let Some(token) = token {
                    assert!(!why.contains(token.expose_str().unwrap()));
                }
            }
        }
    }
});
