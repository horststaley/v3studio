//! The sudoers line, read by sudo's own parser: it allows the one command and nothing else.

mod common;

use std::path::Path;
use std::process::Command;

use common::{TEST_LIMIT, skip, watch};
use loop_box::launch::PASSED_ENV;
use serde_json::{Value, json};

const FILE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/loop-box.sudoers");
const COMMAND: &str = "/usr/local/libexec/loop-box/loop-box";

/// The file as sudo reads it, or none where sudo's tools are missing.
fn parsed() -> Option<Value> {
    let out = match Command::new("cvtsudoers")
        .args(["-f", "json", FILE])
        .output()
    {
        Ok(out) => out,
        Err(e) => {
            skip(&format!("cvtsudoers isn't here: {e}"));
            return None;
        }
    };
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    Some(serde_json::from_slice(&out.stdout).unwrap())
}

#[test]
fn allows_loop_callers_the_launcher_as_loop_agent_and_nothing_else() {
    let _watch = watch(TEST_LIMIT, None);
    let Some(parsed) = parsed() else {
        return;
    };
    // One rule: one group, one target user, no target group, one command, no password, and
    // neither mail nor input or output logs, whatever the rest of sudoers sets.
    assert_eq!(
        parsed["User_Specs"],
        json!([{
            "User_List": [{ "usergroup": "loop-callers" }],
            "Host_List": [{ "hostname": "ALL" }],
            "Cmnd_Specs": [{
                "runasusers": [{ "username": "loop-agent" }],
                "Options": [
                    { "authenticate": false },
                    { "send_mail": false },
                    { "setenv": false },
                    { "log_input": false },
                    { "log_output": false }
                ],
                "Commands": [{ "command": COMMAND }]
            }]
        }])
    );
    // Nothing else in the file: no aliases a rule could grow through, and defaults for that
    // command alone.
    let keys: Vec<&String> = parsed.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["Defaults", "User_Specs"]);
    assert_eq!(
        parsed["Defaults"],
        json!([{
            "Binding": [{ "command": COMMAND }],
            "Options": [
                { "env_reset": true },
                { "operation": "list_assign", "env_keep": PASSED_ENV },
                { "use_pty": false },
                { "log_allowed": false },
                { "log_denied": false },
                { "mail_no_user": false }
            ]
        }])
    );
}

#[test]
fn the_command_is_where_the_setup_installs_it() {
    let _watch = watch(TEST_LIMIT, None);
    let setup =
        std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("setup.sh")).unwrap();
    assert!(setup.contains("LIBEXEC=/usr/local/libexec/loop-box\n"));
    assert!(setup.contains(r#""$LIBEXEC/loop-box""#));
    assert!(setup.contains("AGENT=loop-agent\n") && setup.contains("CALLERS=loop-callers\n"));
}

#[test]
fn visudo_takes_it() {
    let _watch = watch(TEST_LIMIT, None);
    let out = match Command::new("visudo")
        .args(["--check", "--file", FILE])
        .output()
    {
        Ok(out) => out,
        Err(e) => {
            skip(&format!("visudo isn't here: {e}"));
            return;
        }
    };
    // visudo also warns that the checked-out file isn't root's 0440; the syntax is what counts.
    let said = String::from_utf8_lossy(&out.stdout);
    assert!(
        said.contains("parsed OK"),
        "{said}{}",
        String::from_utf8_lossy(&out.stderr)
    );
}
