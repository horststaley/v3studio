//! What each name and path that reaches `podman run` or `sudo` may hold.

use std::path::Path;

/// As the warden takes a run or a step: 1 to 256 characters, none a control character.
pub const MAX_NAME: usize = 256;

pub fn run_or_step(field: &str, value: &str) -> Result<(), String> {
    if value.is_empty() || value.chars().count() > MAX_NAME {
        return Err(format!("{field} must be 1 to {MAX_NAME} characters"));
    }
    if value.chars().any(char::is_control) {
        return Err(format!("{field} has a control character"));
    }
    Ok(())
}

/// The longest thread id the box takes. V3 Studio's are any text; its own run to about 100 bytes.
pub const MAX_THREAD_ID: usize = 1024;

/// A V3 Studio thread id, as it reaches the box's environment: by name, never in an argument, so
/// any text but a control character will do (`%`, `!` and `'` come from `encodeURIComponent`).
pub fn thread_id(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > MAX_THREAD_ID || value.chars().any(char::is_control) {
        return Err("T3CODE_THREAD_ID isn't a thread id".into());
    }
    Ok(())
}

/// A secret from the warden: printable ASCII, so it can't break the environment it rides in.
pub fn secret(field: &str, value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 4096 || !value.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(format!("{field} isn't a token the warden hands out"));
    }
    Ok(())
}

pub fn user_name(value: &str) -> Result<(), String> {
    let ok = !value.is_empty()
        && value.len() <= 32
        && value.as_bytes()[0].is_ascii_lowercase()
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_');
    if !ok || value == "root" {
        return Err("must be a user's name, not root".into());
    }
    Ok(())
}

/// The providers whose workflow-step sessions V3 Studio starts as processes of their own, with
/// the step in their environment. Another provider's step could share an ordinary thread's
/// process, which runs unboxed, so the launcher serves none.
pub const PROVIDERS: [&str; 2] = ["claude", "codex"];

pub fn provider(value: &str) -> Result<(), String> {
    if !PROVIDERS.contains(&value) {
        return Err(format!(
            "{value:?} isn't a provider the launcher can box (only {})",
            PROVIDERS.join(" and ")
        ));
    }
    Ok(())
}

pub fn absolute_path(path: &Path) -> Result<(), String> {
    let text = path.to_str().ok_or("must be UTF-8")?;
    if !text.starts_with('/') || text.chars().any(char::is_control) {
        return Err("must be an absolute path".into());
    }
    Ok(())
}

/// A path that goes into one of podman's options, whose parsers split on `,`, `:` and `=`.
pub fn box_path(text: &str) -> Result<(), String> {
    let ok = text.starts_with('/')
        && text.len() <= 4096
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/._+@-".contains(&b))
        && !text
            .split('/')
            .any(|part| part == "." || part == ".." || part.starts_with('-'));
    if !ok || text.len() > 1 && text.ends_with('/') {
        return Err(format!(
            "{text:?} must be an absolute path of letters, digits and / . _ + @ -"
        ));
    }
    Ok(())
}

/// A workflow step's role, as V3 Studio names it.
pub fn role(value: &str) -> Result<(), String> {
    if !crate::config::ROLES.contains(&value) {
        return Err(format!(
            "{value:?} isn't a role: {}",
            crate::config::ROLES.join(", ")
        ));
    }
    Ok(())
}

pub fn repo(value: &str) -> Result<(), String> {
    let mut parts = value.split('/');
    let (Some(owner), Some(name), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err("must be owner/name".into());
    };
    let part = |p: &str| {
        !p.is_empty()
            && p.len() <= 100
            && p != "."
            && p != ".."
            && p.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    };
    if !part(owner) || !part(name) {
        return Err("must be owner/name".into());
    }
    Ok(())
}

/// A commit's id, as git names it: 40 hex digits, or 64 in a SHA-256 repository.
pub fn commit(value: &str) -> Result<(), String> {
    let ok = matches!(value.len(), 40 | 64)
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if !ok {
        return Err(format!("{value:?} isn't a commit's id"));
    }
    Ok(())
}

/// A branch's name without `refs/heads/`, as `git check-ref-format --branch` takes it: no
/// ASCII control character, space or `~ ^ : ? * [ \`, no `..` or `@{`, no empty component or one
/// starting with `.` or ending in `.lock`, no `.` at the end, and not `HEAD` or a leading `-`.
/// Stricter than git only in refusing a `.` at the end of any component, and over 255 bytes.
/// It goes to git and sudo as an argument of its own and to the box by name, never into a shell.
pub fn branch(value: &str) -> Result<(), String> {
    let ok = !value.is_empty()
        && value.len() <= 255
        && value != "HEAD"
        && !value.starts_with('-')
        && !value
            .chars()
            .any(|c| c < ' ' || c == '\u{7f}' || " ~^:?*[\\".contains(c))
        && !value.contains("..")
        && !value.contains("@{")
        && value.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && !part.ends_with('.')
                && !part.ends_with(".lock")
        });
    if !ok {
        return Err(format!("{value:?} isn't a branch's name git takes"));
    }
    Ok(())
}

/// An image pinned by digest, `registry/path@sha256:<64 hex>`, with no tag.
/// A workspace's name. With no `/` in it, it's never a project's repo.
pub fn workspace(value: &str) -> Result<(), String> {
    let ok = (1..=40).contains(&value.len())
        && !value.starts_with('-')
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if !ok {
        return Err("must be 1 to 40 small letters, digits and -".into());
    }
    Ok(())
}

pub fn image(value: &str) -> Result<(), String> {
    let refuse = || Err("must be an image pinned by digest, name@sha256:<64 hex>".into());
    let Some((name, digest)) = value.split_once("@sha256:") else {
        return refuse();
    };
    let name_ok = !name.is_empty()
        && name.len() <= 255
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"./_-".contains(&b));
    let digest_ok = digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if !name_ok || !digest_ok {
        return refuse();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_and_steps_follow_the_warden() {
        assert!(run_or_step("run", "run-41").is_ok());
        assert!(run_or_step("step", "review/2/glm").is_ok());
        assert!(run_or_step("step", "a step").is_ok());
        assert!(run_or_step("run", "").is_err());
        assert!(run_or_step("run", "a\nb").is_err());
        assert!(run_or_step("run", &"r".repeat(MAX_NAME)).is_ok());
        assert!(run_or_step("run", &"r".repeat(MAX_NAME + 1)).is_err());
    }

    #[test]
    fn box_paths_hold_nothing_podman_splits_on() {
        assert!(box_path("/home/vt/.t3/worktrees/t3code-lite/gen-86").is_ok());
        for bad in [
            "relative", "/a,b", "/a:b", "/a=b", "/a b", "/a/../b", "/a/./b", "/a/", "/a/-v",
            "/a\nb",
        ] {
            assert!(box_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn images_must_be_pinned() {
        let digest = "a".repeat(64);
        assert!(image(&format!("mirror.gcr.io/library/alpine@sha256:{digest}")).is_ok());
        assert!(image("alpine:3.21").is_err());
        assert!(image(&format!("alpine:3.21@sha256:{digest}")).is_err());
        assert!(image(&format!("alpine@sha256:{}", "A".repeat(64))).is_err());
        assert!(image(&format!("-x@sha256:{digest}")).is_err());
    }

    #[test]
    fn thread_ids_and_secrets_are_plain() {
        assert!(thread_id("thread:3f2c-1").is_ok());
        assert!(
            thread_id("node:delegated-task:command%3Amcp%3Af3c8%3Adelegate-task%3Ar1-(it's)!")
                .is_ok()
        );
        assert!(thread_id("").is_err());
        assert!(thread_id("a\nb").is_err());
        assert!(thread_id(&"a".repeat(MAX_THREAD_ID + 1)).is_err());
        assert!(secret("token", "ghs_abc").is_ok());
        assert!(secret("token", "a b").is_err());
        assert!(secret("token", "").is_err());
        assert!(user_name("loop-agent").is_ok());
        assert!(user_name("root").is_err());
        assert!(user_name("-x").is_err());
    }

    #[test]
    fn commits_and_branches_are_git_s_own() {
        assert!(commit(&"0a".repeat(20)).is_ok());
        assert!(commit(&"f".repeat(64)).is_ok());
        for bad in [
            "",
            "HEAD",
            &"0".repeat(39),
            &"0".repeat(41),
            &"A".repeat(40),
            &format!("{}g", "0".repeat(39)),
        ] {
            assert!(commit(bad).is_err(), "{bad}");
        }
        for good in [
            "main",
            "loop/gen-100-0a1b2c",
            "horststaley/gen-100-box-checkouts",
            "v1.2_x",
            "feature/review@1",
            "a,b=c+d",
            "fix/ünïcode",
            "@",
            "a\u{85}b",
        ] {
            assert!(branch(good).is_ok(), "{good}");
        }
        for bad in [
            "",
            "HEAD",
            "-x",
            "/a",
            "a/",
            "a//b",
            "a..b",
            ".a",
            "a/.b",
            "a.",
            "a.lock",
            "a.lock/b",
            "a b",
            "a:b",
            "a\\b",
            "a\nb",
            "a\tb",
            "a\u{7f}",
            "a@{1}",
            "a~1",
            "a^",
            "a*",
            "a?",
            "a[b",
            &"b".repeat(256),
        ] {
            assert!(branch(bad).is_err(), "{bad:?}");
        }
    }
}
