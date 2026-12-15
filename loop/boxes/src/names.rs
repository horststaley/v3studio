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

pub fn provider(value: &str) -> Result<(), String> {
    let ok = !value.is_empty()
        && value.len() <= 32
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if !ok {
        return Err(format!("{value:?} isn't a provider's name"));
    }
    Ok(())
}

pub fn network(value: &str) -> Result<(), String> {
    let ok = !value.is_empty()
        && value.len() <= 64
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b));
    // Podman's own network modes would put the box on the host's network, or none.
    let reserved = ["host", "none", "bridge", "private", "slirp4netns", "pasta"];
    if !ok || reserved.contains(&value) {
        return Err("must name a podman network the setup made".into());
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

/// An image pinned by digest, `registry/path@sha256:<64 hex>`, with no tag.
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
    fn networks_can_t_be_podman_s_own_modes() {
        assert!(network("loop-box").is_ok());
        for bad in [
            "host",
            "none",
            "pasta",
            "slirp4netns",
            "container:x",
            "ns:/x",
            "-x",
            "",
        ] {
            assert!(network(bad).is_err(), "{bad}");
        }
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
}
