//! Gives the agents' user the one worktree, by POSIX ACL, as the worktree's owner.
//!
//! A box may already have written to the worktree, so the walk never follows a symlink and never
//! names a path twice: each entry is opened relative to its parent's descriptor with
//! `O_NOFOLLOW`, and its ACL is set through that descriptor.

use std::ffi::{CStr, CString};
use std::io;
use std::os::fd::{AsRawFd, BorrowedFd, FromRawFd, IntoRawFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

const ACCESS: &CStr = c"system.posix_acl_access";
const DEFAULT: &CStr = c"system.posix_acl_default";

const VERSION: u32 = 2;
const USER_OBJ: u16 = 0x01;
const USER: u16 = 0x02;
const GROUP_OBJ: u16 = 0x04;
const GROUP: u16 = 0x08;
const MASK: u16 = 0x10;
const OTHER: u16 = 0x20;
const NO_ID: u32 = u32::MAX;

const R: u16 = 4;
const W: u16 = 2;
const X: u16 = 1;

/// More names than any worktree holds. The walk looks at each at every launch, and a box can make
/// names that cost no file of its quota (hard links), so past this it starts no box.
const MAX_NAMES: u64 = 2_000_000;

/// Deeper than any worktree; a bound so a crafted tree can't exhaust descriptors: the walk holds
/// one open folder for each level.
const MAX_DEPTH: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Entry {
    pub tag: u16,
    pub id: u32,
    pub perm: u16,
}

pub fn decode(bytes: &[u8]) -> Option<Vec<Entry>> {
    let (header, body) = bytes.split_first_chunk::<4>()?;
    let (entries, rest) = body.as_chunks::<8>();
    if u32::from_le_bytes(*header) != VERSION || !rest.is_empty() {
        return None;
    }
    Some(
        entries
            .iter()
            .map(|e| Entry {
                tag: u16::from_le_bytes([e[0], e[1]]),
                perm: u16::from_le_bytes([e[2], e[3]]),
                id: u32::from_le_bytes([e[4], e[5], e[6], e[7]]),
            })
            .collect(),
    )
}

pub fn encode(entries: &[Entry]) -> Vec<u8> {
    let mut sorted = entries.to_vec();
    sorted.sort_by_key(|e| (e.tag, e.id));
    let mut bytes = VERSION.to_le_bytes().to_vec();
    for e in sorted {
        bytes.extend_from_slice(&e.tag.to_le_bytes());
        bytes.extend_from_slice(&e.perm.to_le_bytes());
        bytes.extend_from_slice(&e.id.to_le_bytes());
    }
    bytes
}

/// The ACL a mode alone stands for.
pub fn from_mode(mode: u32) -> Vec<Entry> {
    let bits = |shift: u32| ((mode >> shift) & 7) as u16;
    vec![
        Entry {
            tag: USER_OBJ,
            id: NO_ID,
            perm: bits(6),
        },
        Entry {
            tag: GROUP_OBJ,
            id: NO_ID,
            perm: bits(3),
        },
        Entry {
            tag: OTHER,
            id: NO_ID,
            perm: bits(0),
        },
    ]
}

/// Whether `agent` can search a folder with these entries and mode, as one in no group of it: an
/// entry naming it decides, as the mask lets it, and others' bits don't count then.
fn can_search(entries: &[Entry], mode: u32, agent: u32) -> bool {
    match entries.iter().find(|e| e.tag == USER && e.id == agent) {
        Some(e) => e.perm & mask_of(entries) & X != 0,
        None => mode & 0o001 != 0,
    }
}

/// `entries` with search added for `agent`, and nothing else: an entry naming it keeps only what
/// the old mask let it use, so the wider mask gives it no read or write it didn't have.
fn search_grant(entries: &[Entry], agent: u32) -> Vec<Entry> {
    let kept = entries
        .iter()
        .find(|e| e.tag == USER && e.id == agent)
        .map_or(0, |e| e.perm & mask_of(entries));
    grant(entries, &[(agent, kept | X)])
}

/// What the mask lets group-class entries use; all of it without one.
fn mask_of(entries: &[Entry]) -> u16 {
    entries
        .iter()
        .find(|e| e.tag == MASK)
        .map_or(R | W | X, |e| e.perm)
}

/// The mode `entries` stand for: owner, owning group and others. With a mask, the mode's group bits
/// are the mask, not the owning group's own entry, which this takes, as the mask lets it act.
pub fn base_mode(entries: &[Entry]) -> u32 {
    let perm = |tag| {
        entries
            .iter()
            .find(|e| e.tag == tag)
            .map_or(0, |e| u32::from(e.perm))
    };
    perm(USER_OBJ) << 6 | (perm(GROUP_OBJ) & u32::from(mask_of(entries))) << 3 | perm(OTHER)
}

/// `entries` with each user given exactly its perms, and the mask widened to every
/// group-class entry, as `setfacl -m` does. Every other group-class entry first keeps only what
/// the old mask let it use, so widening the mask gives no one else more than they had.
pub fn grant(entries: &[Entry], users: &[(u32, u16)]) -> Vec<Entry> {
    let old_mask = entries.iter().find(|e| e.tag == MASK).map(|e| e.perm);
    let mut out: Vec<Entry> = entries
        .iter()
        .filter(|e| e.tag != MASK && !(e.tag == USER && users.iter().any(|(id, _)| *id == e.id)))
        .map(|e| match (e.tag, old_mask) {
            (USER | GROUP_OBJ | GROUP, Some(mask)) => Entry {
                perm: e.perm & mask,
                ..*e
            },
            _ => *e,
        })
        .collect();
    for &(id, perm) in users {
        out.push(Entry {
            tag: USER,
            id,
            perm,
        });
    }
    let mask = out
        .iter()
        .filter(|e| matches!(e.tag, USER | GROUP_OBJ | GROUP))
        .fold(0, |m, e| m | e.perm);
    out.push(Entry {
        tag: MASK,
        id: NO_ID,
        perm: mask,
    });
    out.sort_by_key(|e| (e.tag, e.id));
    out
}

/// What the walk did, for the launcher's tests and its log line.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Walked {
    pub changed: u64,
    pub skipped_not_owned: u64,
}

/// Lets `agent` search each folder above `worktree` that `owner` owns and it can't search,
/// and read, write and enter everything in it that `owner` owns; new files there take the same,
/// and keep `owner`'s.
pub fn share_worktree(worktree: &Path, owner: u32, agent: u32) -> Result<Walked, String> {
    let mut walked = Walked::default();
    for ancestor in worktree.ancestors().skip(1) {
        let meta = std::fs::symlink_metadata(ancestor)
            .map_err(|e| format!("can't read {}: {e}", ancestor.display()))?;
        if meta.uid() != owner {
            continue;
        }
        let fd = open_dir(None, &cstring(ancestor)?)
            .map_err(|e| format!("can't open {}: {e}", ancestor.display()))?;
        let st = stat(&fd).map_err(|e| format!("can't read {}: {e}", ancestor.display()))?;
        if st.st_uid != owner {
            continue;
        }
        let now = get_at(&fd, None, ACCESS).map_err(|e| format!("{}: {e}", ancestor.display()))?;
        let entries = now.clone().unwrap_or_else(|| from_mode(st.st_mode));
        if can_search(&entries, st.st_mode, agent) {
            continue;
        }
        let wanted = search_grant(&entries, agent);
        if set_at(&fd, None, ACCESS, now.as_deref(), &wanted)
            .map_err(|e| format!("can't let {agent} through {}: {e}", ancestor.display()))?
        {
            walked.changed += 1;
        }
    }
    let root = open_dir(None, &cstring(worktree)?)
        .map_err(|e| format!("can't open {}: {e}", worktree.display()))?;
    let device = stat(&root)
        .map_err(|e| format!("can't read {}: {e}", worktree.display()))?
        .st_dev;
    let mut walk = Walk {
        owner,
        agent,
        device,
        umask: umask(),
        walked,
        names: 0,
        max_names: MAX_NAMES,
    };
    walk.dir(root, 0)
        .map_err(|e| format!("can't share {}: {e}", worktree.display()))?;
    Ok(walk.walked)
}

struct Walk {
    owner: u32,
    agent: u32,
    device: libc::dev_t,
    /// The owner's umask, which a folder's default ACL would otherwise override for new files.
    umask: u32,
    walked: Walked,
    names: u64,
    max_names: u64,
}

impl Walk {
    fn dir(&mut self, fd: OwnedFd, depth: usize) -> io::Result<()> {
        if depth > MAX_DEPTH {
            return Err(io::Error::other("the worktree is nested too deep"));
        }
        let st = stat(&fd)?;
        if st.st_dev != self.device {
            return Ok(());
        }
        if st.st_uid == self.owner {
            self.share(&fd, None, &st, true, false)?;
        } else {
            self.walked.skipped_not_owned += 1;
        }
        // One name at a time: a folder of millions of names costs time, not memory.
        let mut names = Dir::new(fd)?;
        while let Some((name, kind)) = names.next()? {
            self.names += 1;
            if self.names > self.max_names {
                return Err(io::Error::other(format!(
                    "the worktree holds more than {} names",
                    self.max_names
                )));
            }
            // The worktree's `.git` names the owner's repository: the agent may read it, and
            // loses any write it had; the box sees it read-only.
            if depth == 0 && name.as_bytes() == b".git" {
                self.other(names.fd(), &name, true)?;
                continue;
            }
            self.entry(names.fd(), &name, kind, depth)?;
        }
        Ok(())
    }

    /// One name in a folder, by the kind the folder reports. A filesystem that reports none
    /// (`DT_UNKNOWN`) has each name opened as a folder, then as a file; a link is neither.
    fn entry(
        &mut self,
        parent: BorrowedFd<'_>,
        name: &CStr,
        kind: u8,
        depth: usize,
    ) -> io::Result<()> {
        match kind {
            libc::DT_DIR | libc::DT_UNKNOWN => match open_dir(Some(parent), name) {
                Ok(child) => self.dir(child, depth + 1),
                // Not a folder after all (or no longer one): look at it as a file.
                Err(e) if is_not_dir(&e) => self.other(parent, name, false),
                // A folder a box made and closed to the owner keeps only what the box gave it.
                Err(e) if gone(&e) || e.raw_os_error() == Some(libc::EACCES) => {
                    self.walked.skipped_not_owned += 1;
                    Ok(())
                }
                Err(e) => Err(e),
            },
            libc::DT_REG => self.other(parent, name, false),
            _ => Ok(()),
        }
    }

    /// A regular file, opened as a path so nothing is read and a FIFO can't block. With
    /// `O_NOFOLLOW`, a link opens as itself, and is left alone. A file with another name too
    /// (a hard link, as from pnpm's store) may be outside the worktree, so the agent only reads it.
    fn other(&mut self, parent: BorrowedFd<'_>, name: &CStr, read_only: bool) -> io::Result<()> {
        let fd = match openat(
            Some(parent),
            name,
            libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        ) {
            Ok(fd) => fd,
            Err(e) if gone(&e) => return Ok(()),
            Err(e) => return Err(e),
        };
        let st = stat(&fd)?;
        if st.st_mode & libc::S_IFMT != libc::S_IFREG || st.st_dev != self.device {
            return Ok(());
        }
        if st.st_uid != self.owner {
            self.walked.skipped_not_owned += 1;
            return Ok(());
        }
        let path = proc_path(&fd);
        self.share(&fd, Some(&path), &st, false, read_only || st.st_nlink > 1)
    }

    fn share(
        &mut self,
        fd: &OwnedFd,
        path: Option<&CStr>,
        st: &libc::stat,
        is_dir: bool,
        read_only: bool,
    ) -> io::Result<()> {
        let executable = is_dir || st.st_mode & 0o111 != 0;
        let perm = R | if read_only { 0 } else { W } | if executable { X } else { 0 };
        let now = get_at(fd, path, ACCESS)?;
        let access = now.clone().unwrap_or_else(|| from_mode(st.st_mode));
        let wanted = grant(&access, &[(self.agent, perm)]);
        let mut changed = set_at(fd, path, ACCESS, now.as_deref(), &wanted)?;
        if is_dir {
            let now = get_at(fd, None, DEFAULT)?;
            // A default ACL replaces the umask of whoever creates a file in the folder, so a new
            // one starts from what the folder gives its owner, group and others (from its ACL
            // as it was, whose mode's group bits would be the mask) less the owner's umask.
            let entries = now
                .clone()
                .unwrap_or_else(|| from_mode(base_mode(&access) & !self.umask));
            let all = R | W | X;
            let wanted = grant(&entries, &[(self.agent, all), (self.owner, all)]);
            changed |= set_at(fd, None, DEFAULT, now.as_deref(), &wanted)?;
        }
        if changed {
            self.walked.changed += 1;
        }
        Ok(())
    }
}

/// This process's umask, from procfs (reading it with umask(2) would change it meanwhile). If it
/// can't be read, the strictest one: new files then open to no one but the owner and the agents.
fn umask() -> u32 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|status| {
            status
                .lines()
                .find_map(|line| line.strip_prefix("Umask:"))
                .and_then(|mask| u32::from_str_radix(mask.trim(), 8).ok())
        })
        .unwrap_or(0o077)
}

fn gone(e: &io::Error) -> bool {
    e.raw_os_error() == Some(libc::ENOENT)
}

fn is_not_dir(e: &io::Error) -> bool {
    matches!(e.raw_os_error(), Some(libc::ENOTDIR) | Some(libc::ELOOP))
}

fn cstring(path: &Path) -> Result<CString, String> {
    CString::new(path.as_os_str().as_encoded_bytes())
        .map_err(|_| format!("{} holds a NUL", path.display()))
}

fn proc_path(fd: &OwnedFd) -> CString {
    CString::new(format!("/proc/self/fd/{}", fd.as_raw_fd())).expect("no NUL in a number")
}

fn openat(dir: Option<BorrowedFd<'_>>, name: &CStr, flags: libc::c_int) -> io::Result<OwnedFd> {
    let at = dir.map_or(libc::AT_FDCWD, |d| d.as_raw_fd());
    // SAFETY: `name` is a NUL-terminated string that outlives the call.
    let fd = unsafe { libc::openat(at, name.as_ptr(), flags) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `fd` was just opened and is owned by nothing else.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn open_dir(dir: Option<BorrowedFd<'_>>, name: &CStr) -> io::Result<OwnedFd> {
    openat(
        dir,
        name,
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
    )
}

fn stat(fd: &OwnedFd) -> io::Result<libc::stat> {
    // SAFETY: an all-zero `stat` is a valid value for fstat to fill.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: `fd` is open, and `st` is a valid place to write.
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut st) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(st)
}

/// A folder being read one name at a time. It owns its descriptor, which its names open against.
struct Dir(*mut libc::DIR);

impl Dir {
    fn new(fd: OwnedFd) -> io::Result<Dir> {
        let raw = fd.into_raw_fd();
        // SAFETY: `raw` is an open folder descriptor that no one else owns; fdopendir takes it.
        let dir = unsafe { libc::fdopendir(raw) };
        if dir.is_null() {
            let e = io::Error::last_os_error();
            // SAFETY: fdopendir failed, so `raw` is still ours to close.
            unsafe { libc::close(raw) };
            return Err(e);
        }
        Ok(Dir(dir))
    }

    fn fd(&self) -> BorrowedFd<'_> {
        // SAFETY: the folder's descriptor stays open until `self` is dropped.
        unsafe { BorrowedFd::borrow_raw(libc::dirfd(self.0)) }
    }

    /// The next name but `.` and `..`, with its kind as the folder reports it.
    fn next(&mut self) -> io::Result<Option<(CString, u8)>> {
        loop {
            // SAFETY: errno is thread-local; readdir reports errors only through it.
            unsafe { *libc::__errno_location() = 0 };
            // SAFETY: `self.0` is open until drop.
            let entry = unsafe { libc::readdir(self.0) };
            if entry.is_null() {
                let errno = io::Error::last_os_error();
                return if errno.raw_os_error() == Some(0) {
                    Ok(None)
                } else {
                    Err(errno)
                };
            }
            // SAFETY: readdir's entry is valid until the next readdir on this folder.
            let (name, kind) = unsafe {
                let entry = &*entry;
                (
                    CStr::from_ptr(entry.d_name.as_ptr()).to_owned(),
                    entry.d_type,
                )
            };
            let bytes = name.as_bytes();
            if bytes != b"." && bytes != b".." {
                return Ok(Some((name, kind)));
            }
        }
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        // SAFETY: `self.0` came from fdopendir and is closed once, here.
        unsafe { libc::closedir(self.0) };
    }
}

/// Reads an ACL from `fd`, or from `path` (an `O_PATH` descriptor's `/proc` name) when given.
fn get_at(fd: &OwnedFd, path: Option<&CStr>, name: &CStr) -> io::Result<Option<Vec<Entry>>> {
    // On the stack: the walk reads one or two ACLs for every name in the worktree.
    let mut buf = [0u8; 4 + 8 * 1024];
    // SAFETY: `buf` is valid for its length; `name` and `path` are NUL-terminated.
    let len = unsafe {
        match path {
            Some(p) => libc::getxattr(
                p.as_ptr(),
                name.as_ptr(),
                buf.as_mut_ptr().cast(),
                buf.len(),
            ),
            None => libc::fgetxattr(
                fd.as_raw_fd(),
                name.as_ptr(),
                buf.as_mut_ptr().cast(),
                buf.len(),
            ),
        }
    };
    if len < 0 {
        let e = io::Error::last_os_error();
        return match e.raw_os_error() {
            Some(libc::ENODATA) => Ok(None),
            Some(libc::EOPNOTSUPP) => Err(io::Error::other("the filesystem has no ACLs")),
            _ => Err(e),
        };
    }
    decode(&buf[..len as usize])
        .map(Some)
        .ok_or_else(|| io::Error::other("an ACL doesn't parse"))
}

/// Sets `wanted` unless it's already there; says whether it changed anything.
fn set_at(
    fd: &OwnedFd,
    path: Option<&CStr>,
    name: &CStr,
    now: Option<&[Entry]>,
    wanted: &[Entry],
) -> io::Result<bool> {
    let bytes = encode(wanted);
    if now.is_some_and(|now| encode(now) == bytes) {
        return Ok(false);
    }
    // SAFETY: `bytes` is valid for its length; `name` and `path` are NUL-terminated.
    let result = unsafe {
        match path {
            Some(p) => libc::setxattr(
                p.as_ptr(),
                name.as_ptr(),
                bytes.as_ptr().cast(),
                bytes.len(),
                0,
            ),
            None => libc::fsetxattr(
                fd.as_raw_fd(),
                name.as_ptr(),
                bytes.as_ptr().cast(),
                bytes.len(),
                0,
            ),
        }
    };
    if result != 0 {
        let e = io::Error::last_os_error();
        return Err(match e.raw_os_error() {
            Some(libc::EOPNOTSUPP) => io::Error::other("the filesystem has no ACLs"),
            _ => e,
        });
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::AsFd;

    #[test]
    fn a_link_on_a_filesystem_that_reports_no_kinds_is_left_alone() {
        use std::os::unix::fs::{MetadataExt, symlink};
        let root =
            std::env::temp_dir().join(format!("loop-box-acl-unknown-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (outside, wt) = (root.join("outside"), root.join("wt"));
        std::fs::create_dir_all(outside.join("dir")).unwrap();
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(outside.join("file"), "host").unwrap();
        std::fs::write(wt.join("plain"), "mine").unwrap();
        symlink(outside.join("file"), wt.join("file-link")).unwrap();
        symlink(outside.join("dir"), wt.join("dir-link")).unwrap();
        symlink(root.join("nowhere"), wt.join("dangling")).unwrap();

        let meta = std::fs::metadata(&wt).unwrap();
        let mut walk = Walk {
            owner: meta.uid(),
            // Its own uid: a sandbox may map no other one for an ACL to name.
            agent: meta.uid(),
            device: meta.dev() as libc::dev_t,
            umask: 0o022,
            walked: Walked::default(),
            names: 0,
            max_names: MAX_NAMES,
        };
        let fd = open_dir(None, &cstring(&wt).unwrap()).unwrap();
        for name in [c"file-link", c"dir-link", c"dangling"] {
            walk.entry(fd.as_fd(), name, libc::DT_UNKNOWN, 0).unwrap();
        }
        assert_eq!(walk.walked.changed, 0, "a link's target was shared");
        // The same path does reach a file.
        walk.entry(fd.as_fd(), c"plain", libc::DT_UNKNOWN, 0)
            .unwrap();
        assert_eq!(walk.walked.changed, 1);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_new_default_acl_keeps_the_owners_umask() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let root = std::env::temp_dir().join(format!("loop-box-acl-umask-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let default_of = |umask: u32| {
            let dir = root.join(format!("{umask:o}"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
            let meta = std::fs::metadata(&dir).unwrap();
            let mut walk = Walk {
                owner: meta.uid(),
                agent: meta.uid(),
                device: meta.dev() as libc::dev_t,
                umask,
                walked: Walked::default(),
                names: 0,
                max_names: MAX_NAMES,
            };
            walk.dir(open_dir(None, &cstring(&dir).unwrap()).unwrap(), 0)
                .unwrap();
            let fd = open_dir(None, &cstring(&dir).unwrap()).unwrap();
            let entries = get_at(&fd, None, DEFAULT).unwrap().unwrap();
            let perm = |tag| entries.iter().find(|e| e.tag == tag).unwrap().perm;
            (perm(USER_OBJ), perm(GROUP_OBJ), perm(OTHER))
        };
        assert_eq!(default_of(0o077), (7, 0, 0));
        assert_eq!(default_of(0o022), (7, 5, 5));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_new_default_acl_takes_the_owning_group_from_the_acl_not_the_mask() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let dir = std::env::temp_dir().join(format!("loop-box-acl-base-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o770)).unwrap();
        let meta = std::fs::metadata(&dir).unwrap();
        let fd = open_dir(None, &cstring(&dir).unwrap()).unwrap();
        // group::---, a named user, mask::rwx: the mode reads 0770, but the group has nothing.
        let access = vec![
            Entry {
                tag: USER_OBJ,
                id: NO_ID,
                perm: 7,
            },
            Entry {
                tag: USER,
                id: meta.uid(),
                perm: 7,
            },
            Entry {
                tag: GROUP_OBJ,
                id: NO_ID,
                perm: 0,
            },
            Entry {
                tag: MASK,
                id: NO_ID,
                perm: 7,
            },
            Entry {
                tag: OTHER,
                id: NO_ID,
                perm: 0,
            },
        ];
        set_at(&fd, None, ACCESS, None, &access).unwrap();
        assert_eq!(base_mode(&access), 0o700);
        let mut walk = Walk {
            owner: meta.uid(),
            agent: meta.uid(),
            device: meta.dev() as libc::dev_t,
            umask: 0o022,
            walked: Walked::default(),
            names: 0,
            max_names: MAX_NAMES,
        };
        walk.dir(open_dir(None, &cstring(&dir).unwrap()).unwrap(), 0)
            .unwrap();
        let entries = get_at(&fd, None, DEFAULT).unwrap().unwrap();
        let group = entries.iter().find(|e| e.tag == GROUP_OBJ).unwrap().perm;
        assert_eq!(group, 0, "{entries:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_entry_naming_the_agent_decides_whether_it_can_search() {
        let agent = 4242;
        let with = |perm, mask| {
            vec![
                Entry {
                    tag: USER_OBJ,
                    id: NO_ID,
                    perm: 7,
                },
                Entry {
                    tag: USER,
                    id: agent,
                    perm,
                },
                Entry {
                    tag: GROUP_OBJ,
                    id: NO_ID,
                    perm: 5,
                },
                Entry {
                    tag: MASK,
                    id: NO_ID,
                    perm: mask,
                },
                Entry {
                    tag: OTHER,
                    id: NO_ID,
                    perm: 5,
                },
            ]
        };
        // Others may search; the agent is named with nothing, or its x is masked out.
        assert!(!can_search(&with(0, 7), 0o755, agent));
        assert!(!can_search(&with(X, R), 0o745, agent));
        assert!(can_search(&with(X, X), 0o715, agent));
        // Not named: others' bits decide.
        assert!(can_search(&from_mode(0o751), 0o751, agent));
        assert!(!can_search(&from_mode(0o750), 0o750, agent));
    }

    #[test]
    fn search_on_a_folder_above_adds_search_alone() {
        let agent = 4242;
        // The agent is named rw, masked to r: search must not unmask its w.
        let entries = vec![
            Entry {
                tag: USER_OBJ,
                id: NO_ID,
                perm: 7,
            },
            Entry {
                tag: USER,
                id: agent,
                perm: R | W,
            },
            Entry {
                tag: GROUP_OBJ,
                id: NO_ID,
                perm: 0,
            },
            Entry {
                tag: MASK,
                id: NO_ID,
                perm: R,
            },
            Entry {
                tag: OTHER,
                id: NO_ID,
                perm: 0,
            },
        ];
        let wanted = search_grant(&entries, agent);
        let effective = |tag, id| {
            let perm = wanted
                .iter()
                .find(|e| e.tag == tag && e.id == id)
                .map_or(0, |e| e.perm);
            perm & mask_of(&wanted)
        };
        assert_eq!(effective(USER, agent), R | X);
        assert_eq!(effective(GROUP_OBJ, NO_ID), 0);
        // Not named: search only.
        let wanted = search_grant(&from_mode(0o700), agent);
        assert_eq!(
            wanted
                .iter()
                .find(|e| e.tag == USER && e.id == agent)
                .map(|e| e.perm),
            Some(X)
        );
    }

    #[test]
    fn reads_its_own_umask() {
        let read = umask();
        // Set to what was read, so the mask other tests create files under doesn't change if the
        // read was right. SAFETY: umask(2) only swaps this process's mask; it is put back at once.
        let was = unsafe { libc::umask(read as libc::mode_t) };
        unsafe { libc::umask(was) };
        assert_eq!(read, was as u32);
    }

    #[test]
    fn a_worktree_of_too_many_names_starts_no_box() {
        use std::os::unix::fs::MetadataExt;
        let wt = std::env::temp_dir().join(format!("loop-box-acl-names-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&wt);
        std::fs::create_dir_all(wt.join("sub")).unwrap();
        std::fs::write(wt.join("one"), "").unwrap();
        // Hard links cost names but no file of the quota.
        for i in 0..3 {
            std::fs::hard_link(wt.join("one"), wt.join(format!("sub/link-{i}"))).unwrap();
        }
        let meta = std::fs::metadata(&wt).unwrap();
        let walk = |max_names| {
            let mut walk = Walk {
                owner: meta.uid(),
                agent: meta.uid(),
                device: meta.dev() as libc::dev_t,
                umask: 0o022,
                walked: Walked::default(),
                names: 0,
                max_names,
            };
            walk.dir(open_dir(None, &cstring(&wt).unwrap()).unwrap(), 0)
        };
        assert!(walk(5).is_ok());
        let e = walk(4).unwrap_err();
        assert!(e.to_string().contains("more than 4 names"), "{e}");
        std::fs::remove_dir_all(&wt).unwrap();
    }

    #[test]
    fn round_trips_the_kernel_s_format() {
        let acl = grant(&from_mode(0o750), &[(1002, R | W | X)]);
        assert_eq!(decode(&encode(&acl)).unwrap(), acl);
        assert!(decode(&[1, 0, 0, 0]).is_none());
        assert!(decode(&[2, 0, 0, 0, 1]).is_none());
    }

    #[test]
    fn grant_sets_the_user_and_widens_the_mask() {
        let acl = grant(&from_mode(0o640), &[(1002, R | W)]);
        assert_eq!(
            acl,
            vec![
                Entry {
                    tag: USER_OBJ,
                    id: NO_ID,
                    perm: R | W
                },
                Entry {
                    tag: USER,
                    id: 1002,
                    perm: R | W
                },
                Entry {
                    tag: GROUP_OBJ,
                    id: NO_ID,
                    perm: R
                },
                Entry {
                    tag: MASK,
                    id: NO_ID,
                    perm: R | W
                },
                Entry {
                    tag: OTHER,
                    id: NO_ID,
                    perm: 0
                },
            ]
        );
        // Granting again replaces the entry rather than adding a second one.
        let again = grant(&acl, &[(1002, R | W | X)]);
        assert_eq!(again.iter().filter(|e| e.tag == USER).count(), 1);
        assert_eq!(
            again.iter().find(|e| e.tag == MASK).unwrap().perm,
            R | W | X
        );
    }

    #[test]
    fn grant_keeps_other_users_entries() {
        let acl = grant(&from_mode(0o700), &[(7, R)]);
        let acl = grant(&acl, &[(8, R | W)]);
        assert!(acl.contains(&Entry {
            tag: USER,
            id: 7,
            perm: R
        }));
        assert!(acl.contains(&Entry {
            tag: USER,
            id: 8,
            perm: R | W
        }));
    }

    #[test]
    fn grant_gives_no_one_else_what_the_old_mask_withheld() {
        // User 7 and the file's group are stored with rw, but the mask lets them only read.
        let mut acl = grant(&from_mode(0o660), &[(7, R | W)]);
        for e in &mut acl {
            if e.tag == MASK {
                e.perm = R;
            }
        }
        let acl = grant(&acl, &[(1002, R | W)]);
        for (tag, id) in [(USER, 7), (GROUP_OBJ, NO_ID)] {
            let e = acl.iter().find(|e| e.tag == tag && e.id == id).unwrap();
            let mask = acl.iter().find(|e| e.tag == MASK).unwrap().perm;
            assert_eq!(e.perm & mask, R, "{tag} {id} may now do more than read");
        }
        assert!(acl.contains(&Entry {
            tag: USER,
            id: 1002,
            perm: R | W
        }));
    }
}
