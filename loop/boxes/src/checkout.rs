//! The box's own checkout. The launcher reads where the session's worktree starts (its commit and
//! branch) from the owner's repository; inside the box, the relay makes a checkout of that commit
//! in the box's own volume, borrowing the project's objects, which the box sees read-only.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::launch::PATH;
use crate::names;

/// Where a box sees the project's objects, read-only.
pub const BOX_OBJECTS: &str = "/run/loop-box/objects";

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
/// point git elsewhere. A project the box's checkout can't carry whole is refused: a shallow one,
/// whose borrowed objects would end where its history is cut; a partial clone, or one that
/// borrows objects itself, whose objects aren't all in its own `objects`; one with grafts, whose
/// history the box wouldn't see; one with submodules, whose own objects and checkouts the box
/// doesn't get; and one that keeps files in Git LFS, whose contents it doesn't get either.
pub fn start_of(worktree: &Path) -> Result<Start, String> {
    let start = parse_start(&owner_git(
        worktree,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
            "HEAD",
            "--symbolic-full-name",
            "HEAD",
            "--is-shallow-repository",
        ],
    )?)?;
    // A partial clone's missing objects come from its promisor remote on demand, which a box's
    // checkout doesn't know; another repository's objects that the project borrows aren't in the
    // box at all.
    // git marks one by `extensions.partialClone` or by a remote's `promisor` set true;
    // `--get-regexp` exits 1 when nothing matches.
    let extension = owner_git(
        worktree,
        &[
            "config",
            "--default",
            "",
            "--get",
            "extensions.partialClone",
        ],
    )?;
    let promisors = owner_git_or_none(
        worktree,
        &[
            "config",
            "--type=bool",
            "--get-regexp",
            r"^remote\..*\.promisor$",
        ],
    )?;
    if !extension.trim().is_empty() || promisors.lines().any(|l| l.ends_with(" true")) {
        return Err(format!(
            "the repository at {} is a partial clone: a box's checkout needs all its objects",
            start.common_dir.display()
        ));
    }
    let alternates = start.common_dir.join("objects/info/alternates");
    match std::fs::read_to_string(&alternates) {
        Ok(text) if !text.trim().is_empty() => {
            return Err(format!(
                "the repository at {} borrows objects from another (objects/info/alternates): \
                 a box gets only its own",
                start.common_dir.display()
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("can't read {}: {e}", alternates.display())),
    }
    // Grafts change the history the owner's git sees, and the box's checkout has none.
    if !small_file(&start.common_dir.join("info/grafts"))?
        .trim_ascii()
        .is_empty()
    {
        return Err(format!(
            "the repository at {} has grafts (info/grafts): a box's checkout would see another \
             history",
            start.common_dir.display()
        ));
    }
    // Git LFS keeps the contents it checks out in the repository's `lfs` folder, whichever
    // attributes asked for them, the owner's own config's among them; the box gets none of it.
    let lfs_store = start.common_dir.join("lfs");
    match std::fs::symlink_metadata(&lfs_store) {
        Ok(_) => {
            return Err(format!(
                "the repository at {} keeps files in Git LFS (its lfs folder), whose contents a \
                 box's checkout doesn't carry",
                start.common_dir.display()
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("can't read {}: {e}", lfs_store.display())),
    }
    // The repository's own attributes, beside the commit's: the box's checkout has none of them.
    if lfs(&small_file(&start.common_dir.join("info/attributes"))?) {
        return Err(format!(
            "the repository at {} keeps files in Git LFS (info/attributes), whose contents a \
             box's checkout doesn't carry",
            start.common_dir.display()
        ));
    }
    // The commit's own tree, which the box would check out, whatever the worktree holds: a
    // `.gitmodules`, or a submodule's entry (a gitlink) with or without one; and files kept in
    // Git LFS, whose contents a box's checkout doesn't have, so it would hold their pointers.
    let tree = owner_bytes(
        worktree,
        &["ls-tree", "-r", "--full-tree", "-z", &start.commit],
        false,
    )?;
    let mut attributes = Vec::new();
    for entry in tree.split(|&b| b == 0).filter(|e| !e.is_empty()) {
        let Some(tab) = entry.iter().position(|&b| b == b'\t') else {
            return Err("git's tree listing is malformed".into());
        };
        let (meta, path) = (&entry[..tab], &entry[tab + 1..]);
        if meta.starts_with(b"160000 ") || path == b".gitmodules" {
            return Err(format!(
                "{} has submodules, which a box's checkout doesn't carry",
                start.commit
            ));
        }
        if path == b".gitattributes" || path.ends_with(b"/.gitattributes") {
            let oid = meta.rsplit(|&b| b == b' ').next().unwrap_or_default();
            attributes.push(String::from_utf8_lossy(oid).into_owned());
        }
    }
    for oid in attributes {
        // Its size first: a `.gitattributes` is read whole, so a huge one is refused unread.
        let size = owner_git(worktree, &["cat-file", "-s", &oid])?;
        if size
            .trim()
            .parse::<u64>()
            .map_or(true, |n| n > ATTRIBUTES_MAX)
        {
            return Err(format!(
                "{} has a .gitattributes over {ATTRIBUTES_MAX} bytes",
                start.commit
            ));
        }
        let text = owner_bytes(worktree, &["cat-file", "blob", &oid], false)?;
        if lfs(&text) {
            return Err(format!(
                "{} keeps files in Git LFS, whose contents a box's checkout doesn't carry",
                start.commit
            ));
        }
    }
    Ok(start)
}

/// The most of a `.gitattributes` the launcher reads.
const ATTRIBUTES_MAX: u64 = 1 << 20;

/// Whether an attributes file sets `filter=lfs` on any line, comments aside.
fn lfs(attributes: &[u8]) -> bool {
    attributes.split(|&b| b == b'\n').any(|line| {
        let line = line.trim_ascii_start();
        !line.starts_with(b"#")
            && line
                .split(u8::is_ascii_whitespace)
                .any(|token| token == b"filter=lfs")
    })
}

/// A file of the owner's repository, none if it isn't there; one over `ATTRIBUTES_MAX` is refused.
fn small_file(path: &Path) -> Result<Vec<u8>, String> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.len() > ATTRIBUTES_MAX => {
            Err(format!("{} is over {ATTRIBUTES_MAX} bytes", path.display()))
        }
        Ok(_) => std::fs::read(path).map_err(|e| format!("can't read {}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("can't read {}: {e}", path.display())),
    }
}

/// Runs the owner's git in `worktree`, with nothing of the caller's environment and no
/// replacement objects (`refs/replace`), which the box's checkout wouldn't have: it must see the
/// commit the box gets. Its output.
fn owner_git(worktree: &Path, args: &[&str]) -> Result<String, String> {
    String::from_utf8(owner_bytes(worktree, args, false)?)
        .map_err(|_| "git's answer isn't UTF-8".into())
}

/// As `owner_git`, but an exit of 1 with nothing said is an empty answer.
fn owner_git_or_none(worktree: &Path, args: &[&str]) -> Result<String, String> {
    String::from_utf8(owner_bytes(worktree, args, true)?)
        .map_err(|_| "git's answer isn't UTF-8".into())
}

fn owner_bytes(worktree: &Path, args: &[&str], none_ok: bool) -> Result<Vec<u8>, String> {
    let out = Command::new("git")
        .env_clear()
        .env("PATH", PATH)
        .arg("--no-replace-objects")
        .arg("-C")
        .arg(worktree)
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("can't start git: {e}"))?;
    if none_ok && out.status.code() == Some(1) && out.stdout.is_empty() && out.stderr.is_empty() {
        return Ok(Vec::new());
    }
    if !out.status.success() {
        return Err(format!(
            "git can't read where {} starts: {}",
            worktree.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(out.stdout)
}

/// `git rev-parse --path-format=absolute --git-common-dir HEAD --symbolic-full-name HEAD
/// --is-shallow-repository`'s four lines.
pub fn parse_start(text: &str) -> Result<Start, String> {
    let lines: Vec<&str> = text.lines().collect();
    let [common_dir, commit, head, shallow] = lines[..] else {
        return Err(format!("git's answer isn't four lines: {text:?}"));
    };
    if shallow != "false" {
        return Err(format!(
            "the repository at {common_dir} is shallow, or git can't say: a box's checkout \
             needs its whole history"
        ));
    }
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
            "/home/o/repo/.git\n{commit}\nrefs/heads/loop/gen-100\nfalse\n"
        ))
        .unwrap();
        assert_eq!(start.common_dir, Path::new("/home/o/repo/.git"));
        assert_eq!(start.commit, commit);
        assert_eq!(start.branch.as_deref(), Some("loop/gen-100"));
        let detached = parse_start(&format!("/r/.git\n{commit}\nHEAD\nfalse\n")).unwrap();
        assert_eq!(detached.branch, None);
    }

    #[test]
    fn finds_lfs_only_where_an_attribute_sets_it() {
        assert!(lfs(b"*.bin filter=lfs diff=lfs merge=lfs -text\n"));
        assert!(lfs(b"# a comment\n  \"a b.bin\"\tfilter=lfs\r\n"));
        assert!(!lfs(b"# filter=lfs isn't used here\n"));
        assert!(!lfs(b"*.bin filter=lfs-off\n*.txt xfilter=lfs\n"));
        assert!(!lfs(b""));
    }

    #[test]
    fn refuses_anything_else() {
        let commit = "0a".repeat(20);
        for bad in [
            String::new(),
            format!("/r/.git\n{commit}\nHEAD\n"),
            format!("/r/.git\n{commit}\nHEAD\ntrue\n"),
            format!("/r/.git\n{commit}\nHEAD\n--is-shallow-repository\n"),
            format!("/r/.git\n{commit}\nrefs/heads/main\nfalse\nextra\n"),
            format!("relative/.git\n{commit}\nHEAD\nfalse\n"),
            "/r/.git\nHEAD\nHEAD\nfalse\n".to_string(),
            format!("/r/.git\n{commit}\nrefs/tags/v1\nfalse\n"),
            format!("/r/.git\n{commit}\nrefs/heads/-x\nfalse\n"),
            format!("/r/.git\n{commit}\nrefs/heads/a b\nfalse\n"),
            format!("/r/.git\n{commit}\nmain\nfalse\n"),
        ] {
            assert!(parse_start(&bad).is_err(), "{bad:?}");
        }
    }
}
