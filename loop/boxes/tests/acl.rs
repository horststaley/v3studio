//! The worktree's ACLs, on a real filesystem.

mod common;

use std::ffi::CString;
use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::Command;

use common::{TEST_LIMIT, skip, watch};
use loop_box::acl::{self, Entry};

const USER: u16 = 0x02;

fn read(path: &Path, name: &str) -> Option<Vec<Entry>> {
    let path = CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
    let name = CString::new(name).unwrap();
    let mut buf = vec![0u8; 4096];
    // SAFETY: valid NUL-terminated strings, and `buf` for its length.
    let len = unsafe {
        libc::lgetxattr(
            path.as_ptr(),
            name.as_ptr(),
            buf.as_mut_ptr().cast(),
            buf.len(),
        )
    };
    if len < 0 {
        return None;
    }
    buf.truncate(len as usize);
    acl::decode(&buf)
}

fn user_perm(path: &Path, name: &str, uid: u32) -> Option<u16> {
    read(path, name)?
        .into_iter()
        .find(|e| e.tag == USER && e.id == uid)
        .map(|e| e.perm)
}

struct Tree {
    root: PathBuf,
    worktree: PathBuf,
    secret: PathBuf,
}

fn tree(name: &str) -> Tree {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("acl-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let worktree = root.join("home/worktrees/proj/wt");
    fs::create_dir_all(worktree.join("src/deep/er")).unwrap();
    fs::write(worktree.join("README"), "r").unwrap();
    fs::write(worktree.join(".git"), "gitdir: /repo/.git/worktrees/wt").unwrap();
    fs::write(worktree.join("src/deep/er/main.rs"), "m").unwrap();
    fs::write(worktree.join("run.sh"), "#!/bin/sh").unwrap();
    fs::set_permissions(worktree.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    // The owner's home and the folders down to the worktrees, closed to others.
    for dir in ["home", "home/worktrees", "home/worktrees/proj"] {
        fs::set_permissions(root.join(dir), fs::Permissions::from_mode(0o700)).unwrap();
    }
    // Outside the worktree, and linked to from inside it.
    let secret = root.join("home/secret");
    fs::write(&secret, "s").unwrap();
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o600)).unwrap();
    fs::create_dir(root.join("home/private")).unwrap();
    fs::set_permissions(root.join("home/private"), fs::Permissions::from_mode(0o700)).unwrap();
    symlink(&secret, worktree.join("link-to-secret")).unwrap();
    // A file with a second name outside the worktree, as pnpm's store links its packages.
    let store = root.join("home/store-file");
    fs::write(&store, "pkg").unwrap();
    fs::hard_link(&store, worktree.join("linked-from-store")).unwrap();
    symlink(root.join("home/private"), worktree.join("src/link-to-dir")).unwrap();
    Tree {
        root,
        worktree,
        secret,
    }
}

fn supported(tree: &Tree) -> bool {
    let probe = tree.root.join("probe");
    fs::write(&probe, "").unwrap();
    let ok = Command::new("setfacl")
        .args(["-m", &format!("u:{}:r", unsafe { libc::getuid() })])
        .arg(&probe)
        .status()
        .is_ok_and(|s| s.success());
    // `skip` says whether the test is skipped (or fails, in CI); supported is its opposite.
    ok || !skip("this filesystem, or setfacl, has no ACLs here")
}

#[test]
fn shares_the_worktree_and_nothing_a_link_leads_to() {
    let _watch = watch(TEST_LIMIT, None);
    let t = tree("share");
    if !supported(&t) {
        return;
    }
    // SAFETY: getuid can't fail.
    let me = unsafe { libc::getuid() };
    // Any other uid is as good for the entries: the tree is ours, so we may name it.
    let agent = me;
    // Write on `.git` from before, which the walk takes away.
    let granted = Command::new("setfacl")
        .args(["-m", &format!("u:{agent}:rw")])
        .arg(t.worktree.join(".git"))
        .status()
        .unwrap();
    assert!(granted.success());
    let walked = acl::share_worktree(&t.worktree, me, agent).unwrap();
    assert!(walked.changed >= 7, "{walked:?}");

    for file in ["README", "src/deep/er/main.rs"] {
        assert_eq!(
            user_perm(&t.worktree.join(file), "system.posix_acl_access", agent),
            Some(6)
        );
    }
    assert_eq!(
        user_perm(&t.worktree.join("run.sh"), "system.posix_acl_access", agent),
        Some(7)
    );
    for dir in ["", "src", "src/deep/er"] {
        let dir = t.worktree.join(dir);
        assert_eq!(user_perm(&dir, "system.posix_acl_access", agent), Some(7));
        assert_eq!(user_perm(&dir, "system.posix_acl_default", agent), Some(7));
    }
    // Search alone on the folders above it that were closed to others.
    for dir in ["home", "home/worktrees", "home/worktrees/proj"] {
        assert_eq!(
            user_perm(&t.root.join(dir), "system.posix_acl_access", agent),
            Some(1)
        );
    }
    // Read alone on the worktree's `.git`, and on a file with another name elsewhere.
    for file in [".git", "linked-from-store"] {
        assert_eq!(
            user_perm(&t.worktree.join(file), "system.posix_acl_access", agent),
            Some(4),
            "{file}"
        );
    }
    // Nothing reached through a link.
    assert_eq!(read(&t.secret, "system.posix_acl_access"), None);
    assert_eq!(
        read(&t.root.join("home/private"), "system.posix_acl_access"),
        None
    );
    assert_eq!(fs::metadata(&t.secret).unwrap().mode() & 0o777, 0o600);

    // A second launch finds nothing to change.
    let again = acl::share_worktree(&t.worktree, me, agent).unwrap();
    assert_eq!(again.changed, 0, "{again:?}");
    fs::remove_dir_all(&t.root).unwrap();
}

/// The proof with a real other user: in CI, where `sudo -n` works, `nobody` stands for loop-agent.
#[test]
fn the_agent_writes_the_worktree_and_reads_nothing_else() {
    let _watch = watch(TEST_LIMIT, None);
    let t = tree("nobody");
    if !supported(&t) {
        return;
    }
    let sudo_works = Command::new("sudo")
        .args(["-n", "-u", "nobody", "true"])
        .status()
        .is_ok_and(|s| s.success());
    if !sudo_works && skip("`sudo -n -u nobody` doesn't work here") {
        return;
    }
    let nobody = loop_box::launch::uid_of("nobody").unwrap();
    // SAFETY: getuid can't fail.
    let me = unsafe { libc::getuid() };
    acl::share_worktree(&t.worktree, me, nobody).unwrap();
    let as_nobody = |script: &str| {
        Command::new("sudo")
            .args(["-n", "-u", "nobody", "sh", "-c", script])
            .current_dir("/")
            .status()
            .unwrap()
            .success()
    };
    let wt = t.worktree.display();
    assert!(as_nobody(&format!("echo more >> {wt}/README")));
    assert!(as_nobody(&format!("echo new > {wt}/src/deep/er/new.rs")));
    assert!(as_nobody(&format!(
        "mkdir {wt}/made && echo x > {wt}/made/f"
    )));
    assert!(!as_nobody(&format!("echo gitdir: . > {wt}/.git")));
    assert!(!as_nobody(&format!(
        "echo changed >> {wt}/linked-from-store"
    )));
    assert!(as_nobody(&format!("cat {wt}/linked-from-store")));
    assert!(!as_nobody(&format!("cat {}", t.secret.display())));
    assert!(!as_nobody(&format!("cat {wt}/link-to-secret")));
    assert!(!as_nobody(&format!(
        "ls {}",
        t.root.join("home/private").display()
    )));
    // What the agent made, the owner can still change and remove.
    fs::write(t.worktree.join("made/f"), "owner").unwrap();
    fs::write(t.worktree.join("src/deep/er/new.rs"), "owner").unwrap();
    fs::remove_dir_all(&t.root).unwrap();
}
