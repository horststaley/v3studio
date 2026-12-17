//! The box's own checkout. The launcher reads where the session's worktree starts (its commit and
//! branch) from the owner's repository; inside the box, the relay makes a checkout of that commit
//! in the box's own volume, borrowing the project's objects, which the box sees read-only.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::names;

/// Where a box sees the project's objects, read-only.
pub const BOX_OBJECTS: &str = "/run/loop-box/objects";

const PATH: &str = "/usr/local/bin:/usr/bin:/bin";

/// Where a worktree starts: its repository's common folder, its commit, and its branch, if any.
#[derive(Debug, PartialEq, Eq)]
pub struct Start {
    pub common_dir: PathBuf,
    pub commit: String,
    /// None for a detached HEAD.
    pub branch: Option<String>,
}

/// Reads `worktree`'s start with the owner's git, in the owner's own worktree, which no box
/// mounts. Nothing of the caller's environment reaches git, so no `GIT_DIR` or config of it can
/// point git elsewhere.
pub fn start_of(worktree: &Path) -> Result<Start, String> {
    let out = Command::new("git")
        .env_clear()
        .env("PATH", PATH)
        .arg("-C")
        .arg(worktree)
        .args([
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
            "HEAD",
            "--symbolic-full-name",
            "HEAD",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("can't start git: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "git can't read where {} starts: {}",
            worktree.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let text = String::from_utf8(out.stdout).map_err(|_| "git's answer isn't UTF-8")?;
    parse_start(&text)
}

/// `git rev-parse --path-format=absolute --git-common-dir HEAD --symbolic-full-name HEAD`'s
/// three lines.
pub fn parse_start(text: &str) -> Result<Start, String> {
    let lines: Vec<&str> = text.lines().collect();
    let [common_dir, commit, head] = lines[..] else {
        return Err(format!("git's answer isn't three lines: {text:?}"));
    };
    names::absolute_path(Path::new(common_dir)).map_err(|e| format!("the common folder {e}"))?;
    names::commit(commit)?;
    let branch = match head {
        "HEAD" => None,
        _ => {
            let Some(branch) = head.strip_prefix("refs/heads/") else {
                return Err(format!("{head:?} isn't a branch or a detached HEAD"));
            };
            names::branch(branch)?;
            Some(branch.to_string())
        }
    };
    Ok(Start {
        common_dir: PathBuf::from(common_dir),
        commit: commit.to_string(),
        branch,
    })
}

/// Makes the box's checkout in `dir`, which must be empty: `commit` on `branch` (or a detached
/// HEAD), its objects borrowed from `objects`, and `origin` the project's repo on GitHub, where
/// the box's work goes by push. Runs in the box, as the box's user.
pub fn make(
    dir: &Path,
    objects: &str,
    commit: &str,
    branch: Option<&str>,
    repo: &str,
) -> Result<(), String> {
    names::commit(commit)?;
    if let Some(branch) = branch {
        names::branch(branch)?;
    }
    names::repo(repo)?;
    let mut names =
        std::fs::read_dir(dir).map_err(|e| format!("can't read {}: {e}", dir.display()))?;
    if names.next().is_some() {
        return Err(format!("{} isn't empty", dir.display()));
    }
    // The project's object format, which its commit's length tells: the alternate must match it.
    let format = if commit.len() == 64 { "sha256" } else { "sha1" };
    git(
        dir,
        &["init", "--quiet", &format!("--object-format={format}")],
    )?;
    std::fs::write(
        dir.join(".git/objects/info/alternates"),
        format!("{objects}\n"),
    )
    .map_err(|e| format!("can't name the project's objects: {e}"))?;
    git(
        dir,
        &[
            "remote",
            "add",
            "origin",
            &format!("https://github.com/{repo}.git"),
        ],
    )?;
    match branch {
        Some(branch) => {
            let head = format!("refs/heads/{branch}");
            git(dir, &["update-ref", &head, commit])?;
            git(dir, &["symbolic-ref", "HEAD", &head])?;
            git(
                dir,
                &["config", &format!("branch.{branch}.remote"), "origin"],
            )?;
            git(dir, &["config", &format!("branch.{branch}.merge"), &head])?;
        }
        None => git(dir, &["update-ref", "--no-deref", "HEAD", commit])?,
    }
    git(dir, &["reset", "--hard", "--quiet", commit])
}

fn git(dir: &Path, args: &[&str]) -> Result<(), String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("can't start git: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "git {} failed: {}",
            args.first().unwrap_or(&""),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_branch_or_a_detached_head() {
        let commit = "0a".repeat(20);
        let start = parse_start(&format!(
            "/home/o/repo/.git\n{commit}\nrefs/heads/loop/gen-100\n"
        ))
        .unwrap();
        assert_eq!(start.common_dir, Path::new("/home/o/repo/.git"));
        assert_eq!(start.commit, commit);
        assert_eq!(start.branch.as_deref(), Some("loop/gen-100"));
        let detached = parse_start(&format!("/r/.git\n{commit}\nHEAD\n")).unwrap();
        assert_eq!(detached.branch, None);
    }

    #[test]
    fn refuses_anything_else() {
        let commit = "0a".repeat(20);
        for bad in [
            String::new(),
            format!("/r/.git\n{commit}\n"),
            format!("/r/.git\n{commit}\nrefs/heads/main\nextra\n"),
            format!("relative/.git\n{commit}\nHEAD\n"),
            "/r/.git\nHEAD\nHEAD\n".to_string(),
            format!("/r/.git\n{commit}\nrefs/tags/v1\n"),
            format!("/r/.git\n{commit}\nrefs/heads/-x\n"),
            format!("/r/.git\n{commit}\nrefs/heads/a,b\n"),
            format!("/r/.git\n{commit}\nmain\n"),
        ] {
            assert!(parse_start(&bad).is_err(), "{bad:?}");
        }
    }
}
