#![no_main]

//! A permit request line, and Cedar text as a permit question's data would hold it: only
//! exactly one static permit the schema passes is ever prepared.

use std::collections::BTreeMap;

use cedar_policy::{Effect, PolicySet};
use libfuzzer_sys::fuzz_target;
use loop_warden::policy::Policies;
use loop_warden::request::{Request, parse_request};

fuzz_target!(|data: &[u8]| {
    if let Ok(Request::Permit(permit)) = parse_request(data) {
        assert!(!permit.run.is_empty() && !permit.question.is_empty());
    }
    let Ok(text) = std::str::from_utf8(data) else {
        return;
    };
    let policies = Policies::from_files(BTreeMap::new()).unwrap();
    if policies.prepare_permit(text).is_ok() {
        let set: PolicySet = text.parse().unwrap();
        assert_eq!(set.policies().count(), 1);
        assert_eq!(set.templates().count(), 0);
        assert!(set.policies().all(|p| p.effect() == Effect::Permit));
    }
});
