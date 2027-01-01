//! Whether one of the owner's confirmed sessions asked for a change to the logins, for `loop-vault`.
//! The README's "A change to the logins" lists the rules this keeps.

use std::collections::BTreeSet;

use serde::Deserialize;

use crate::runs::Runs;

/// `loop-vault`'s question about the change numbered `change`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfirmRequest {
    pub change: String,
}

/// The number of a change, or of a use of a login, as V3 Studio makes them: 64 lowercase hex digits.
pub fn is_change(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// V3 Studio's answer to `GET /api/logins/changes/:change`: the session that asked for the change.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ChangeRead {
    pub change: String,
    pub session: String,
}

/// The confirmed session that asked for `change`, or why it doesn't count.
pub fn confirmed_session(
    studio: &dyn Runs,
    change: &str,
    confirmed: &BTreeSet<String>,
) -> Result<String, String> {
    let read = studio
        .login_change(change)
        .map_err(|why| format!("asking V3 Studio for the change: {why}"))?
        .ok_or("V3 Studio has no such change under way")?;
    if read.change != change {
        return Err("V3 Studio answered for another change".into());
    }
    if !confirmed.contains(&read.session) {
        return Err("the session that asked for the change isn't a confirmed one".into());
    }
    Ok(read.session)
}
