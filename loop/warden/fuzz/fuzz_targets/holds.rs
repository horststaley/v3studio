#![no_main]

//! Hold and release requests, V3 Studio's answer times, and the holds a run of records leaves in
//! force, against a model: a hold stays until an allowed release names it on its own PR.

use std::collections::BTreeMap;

use libfuzzer_sys::fuzz_target;
use loop_warden::audit::{Record, Verdict};
use loop_warden::holds::{HoldChange, Holds, answered_at};
use loop_warden::request::{Request, parse_request};

const PRS: [&str; 2] = ["o/r#7", "o/r#8"];
const OPS: [&str; 4] = ["hold", "release", "gate", "check"];

fuzz_target!(|data: &[u8]| {
    match parse_request(data) {
        Ok(Request::Hold(hold)) => assert!(
            (hold.run.is_some() && hold.question.is_some())
                != (hold.pr.is_some() && hold.reason.is_some())
        ),
        Ok(Request::Release(release)) => assert!(
            (release.run.is_some() && release.question.is_some())
                != (release.pr.is_some() && release.hold.is_some())
        ),
        _ => {}
    }
    if let Ok(text) = std::str::from_utf8(data)
        && answered_at(text).is_some()
    {
        assert!(text.ends_with('Z') && text.len() >= 20);
    }

    // Each 4 bytes: an op, whether it was allowed, a PR, and the hold a release names.
    let mut holds = Holds::default();
    let mut model: BTreeMap<u64, &str> = BTreeMap::new();
    for (i, chunk) in data.as_chunks::<4>().0.iter().enumerate() {
        let seq = i as u64 + 1;
        let op = OPS[usize::from(chunk[0]) % OPS.len()];
        let allowed = chunk[1] % 4 != 0;
        let pr = PRS[usize::from(chunk[2]) % PRS.len()];
        let releases = (chunk[3] % 2 == 1).then(|| u64::from(chunk[3] / 2) % (seq + 1));
        let mut record = Record::new(seq, None, op);
        record.seq = seq;
        record.decision = if allowed {
            Verdict::Allow
        } else {
            Verdict::Deny
        };
        record.hold = Some(HoldChange {
            pr: pr.to_owned(),
            releases,
        });
        holds.apply(&record);
        match (op, allowed, releases) {
            ("hold", true, None) => {
                model.insert(seq, pr);
            }
            ("release", true, Some(hold)) if model.get(&hold) == Some(&pr) => {
                model.remove(&hold);
            }
            _ => {}
        }
        for pr in PRS {
            let live: Vec<u64> = holds.on(pr).iter().map(|hold| hold.hold).collect();
            let expected: Vec<u64> = model
                .iter()
                .filter(|(_, on)| **on == pr)
                .map(|(hold, _)| *hold)
                .collect();
            assert_eq!(live, expected);
        }
    }
});
