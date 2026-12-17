//! The project's objects' ACLs, on a real filesystem.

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
    objects: PathBuf,
    secret: PathBuf,
}

fn tree(name: &str) -> Tree {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("acl-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let objects = root.join("home/repo/.git/objects");
    for dir in ["ab", "pack", "info"] {
        fs::create_dir_all(objects.join(dir)).unwrap();
    }
    for (file, text) in [
        ("ab/cdef", "blob"),
        ("pack/pack-1.pack", "PACK"),
        ("info/packs", "P"),
    ] {
        fs::write(objects.join(file), text).unwrap();
        fs::set_permissions(objects.join(file), fs::Permissions::from_mode(0o444)).unwrap();
    }
    // The owner's home and the folders down to the objects, closed to others.
    for dir in ["home", "home/repo", "home/repo/.git"] {
        fs::set_permissions(root.join(dir), fs::Permissions::from_mode(0o700)).unwrap();
    }
    // Outside the objects, and linked to from inside them.
    let secret = root.join("home/secret");
    fs::write(&secret, "s").unwrap();
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o600)).unwrap();
    fs::create_dir(root.join("home/private")).unwrap();
    fs::set_permissions(root.join("home/private"), fs::Permissions::from_mode(0o700)).unwrap();
    symlink(&secret, objects.join("ab/link-to-secret")).unwrap();
    symlink(root.join("home/private"), objects.join("link-to-dir")).unwrap();
    // The repository's own settings, beside the objects: never shared.
    fs::write(root.join("home/repo/.git/config"), "[core]\n").unwrap();
    Tree {
        root,
        objects,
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
fn shares_the_objects_to_read_and_nothing_a_link_leads_to() {
    let _watch = watch(TEST_LIMIT, None);
    let t = tree("share");
    if !supported(&t) {
        return;
    }
    // SAFETY: getuid can't fail.
    let me = unsafe { libc::getuid() };
    // Any other uid is as good for the entries: the tree is ours, so we may name it.
    let agent = me;
    // Write on an object from before, which the walk takes away.
    let granted = Command::new("setfacl")
        .args(["-m", &format!("u:{agent}:rw")])
        .arg(t.objects.join("ab/cdef"))
        .status()
        .unwrap();
    assert!(granted.success());
    let walked = acl::share_objects(&t.objects, me, agent).unwrap();
    assert!(walked.changed >= 7, "{walked:?}");

    for file in ["ab/cdef", "pack/pack-1.pack", "info/packs"] {
        assert_eq!(
            user_perm(&t.objects.join(file), "system.posix_acl_access", agent),
            Some(4),
            "{file}"
        );
    }
    for dir in ["", "ab", "pack", "info"] {
        let dir = t.objects.join(dir);
        assert_eq!(user_perm(&dir, "system.posix_acl_access", agent), Some(5));
        assert_eq!(user_perm(&dir, "system.posix_acl_default", agent), Some(5));
    }
    // Search alone on the folders above them that were closed to others.
    for dir in ["home", "home/repo", "home/repo/.git"] {
        assert_eq!(
            user_perm(&t.root.join(dir), "system.posix_acl_access", agent),
            Some(1),
            "{dir}"
        );
    }
    // Nothing beside the objects, and nothing reached through a link.
    assert_eq!(
        read(
            &t.root.join("home/repo/.git/config"),
            "system.posix_acl_access"
        ),
        None
    );
    assert_eq!(read(&t.secret, "system.posix_acl_access"), None);
    assert_eq!(
        read(&t.root.join("home/private"), "system.posix_acl_access"),
        None
    );
    assert_eq!(fs::metadata(&t.secret).unwrap().mode() & 0o777, 0o600);

    // A second launch finds nothing to change.
    let again = acl::share_objects(&t.objects, me, agent).unwrap();
    assert_eq!(again.changed, 0, "{again:?}");
    fs::remove_dir_all(&t.root).unwrap();
}

/// The proof with a real other user: in CI, where `sudo -n` works, `nobody` stands for loop-agent.
#[test]
fn the_agent_reads_the_objects_and_changes_nothing() {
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
    acl::share_objects(&t.objects, me, nobody).unwrap();
    // An object the owner's git writes after the walk, in a folder it makes then.
    fs::create_dir(t.objects.join("cd")).unwrap();
    fs::write(t.objects.join("cd/0123"), "new").unwrap();
    // And a loose object and a pack real git writes there under a closed umask: the default ACL,
    // not the umask, sets what the agent may read.
    let real = t.root.join("real");
    let git = |script: &str| {
        let out = Command::new("sh")
            .args(["-c", &format!("umask 077 && {script}")])
            .env("GIT_DIR", real.join(".git"))
            .env("GIT_OBJECT_DIRECTORY", &t.objects)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(out.status.success(), "{script}: {out:?}");
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    };
    let status = Command::new("git")
        .args(["init", "--quiet"])
        .arg(&real)
        .status()
        .unwrap();
    assert!(status.success());
    let loose = git("echo loose | git hash-object -w --stdin");
    let pack = git(&format!(
        "echo {loose} | git pack-objects --quiet {}/pack/pack",
        t.objects.display()
    ));
    let as_nobody = |script: &str| {
        Command::new("sudo")
            .args(["-n", "-u", "nobody", "sh", "-c", script])
            .current_dir("/")
            .status()
            .unwrap()
            .success()
    };
    let objects = t.objects.display();
    assert!(as_nobody(&format!("cat {objects}/ab/cdef")));
    assert!(as_nobody(&format!("ls {objects}/pack")));
    assert!(as_nobody(&format!("cat {objects}/cd/0123")));
    assert!(as_nobody(&format!(
        "cat {objects}/{}/{}",
        &loose[..2],
        &loose[2..]
    )));
    assert!(as_nobody(&format!(
        "cat {objects}/pack/pack-{pack}.pack {objects}/pack/pack-{pack}.idx"
    )));
    for refused in [
        format!("echo x >> {objects}/ab/cdef"),
        format!("echo x > {objects}/ab/new"),
        format!("mkdir {objects}/ef"),
        format!("rm -f {objects}/pack/pack-1.pack"),
        format!(
            "echo x >> {}",
            t.root.join("home/repo/.git/config").display()
        ),
        format!("cat {}", t.secret.display()),
        format!("cat {objects}/ab/link-to-secret"),
        format!("ls {}", t.root.join("home/private").display()),
    ] {
        assert!(!as_nobody(&refused), "{refused}");
    }
    fs::remove_dir_all(&t.root).unwrap();
}
