#![no_main]

use libfuzzer_sys::fuzz_target;
use loop_warden::request::{MAX_DEPTH, MAX_LINE, nesting_depth, parse_request};

fuzz_target!(|line: &[u8]| {
    let parsed = parse_request(line);
    if parsed.is_ok() {
        assert!(line.len() <= MAX_LINE);
        assert!(std::str::from_utf8(line).is_ok());
        assert!(nesting_depth(line) <= MAX_DEPTH);
    }
});
