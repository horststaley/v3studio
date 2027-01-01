//! The store's file: how a book is written, encrypted and put in place, made new and put back.

use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use age::armor::{ArmoredReader, ArmoredWriter, Format};
use age::pq::{Identity, Recipient};
use age::secrecy::{ExposeSecret, SecretString};

use crate::book::{Book, Login};
use crate::json::Json;
use crate::request::Fields;

/// What came of writing the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Saved {
    Saved,
    /// The old file is still there, or still none.
    NotSaved,
    /// The new file is in place, but the disk didn't confirm it: a power cut might bring back the old.
    Unsure,
}

/// The steps of a replacement, in order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Create,
    Write,
    Sync,
    Place,
    SyncFolder,
}

/// What a test does before each step: fail it, or stop there.
type Before<'a> = &'a mut dyn FnMut(Step) -> io::Result<()>;

/// Puts `bytes` at `path`, over what is there. Whenever it is cut short, by a kill or a power cut, the
/// file there is the whole old one or the whole new one.
pub fn replace(path: &Path, bytes: &[u8]) -> Saved {
    replace_after(path, bytes, &mut |_| Ok(()))
}

fn replace_after(path: &Path, bytes: &[u8], before: Before) -> Saved {
    put(
        path,
        ".new",
        bytes,
        |second| fs::rename(second, path),
        before,
    )
}

/// Writes `bytes` to a second file, named `path` and then `suffix`, which `place` puts at `path`.
fn put(
    path: &Path,
    suffix: &str,
    bytes: &[u8],
    place: impl Fn(&Path) -> io::Result<()>,
    before: Before,
) -> Saved {
    let mut second = OsString::from(path);
    second.push(suffix);
    let second = PathBuf::from(second);
    let mut put = || {
        let folder = match path.parent() {
            Some(folder) if !folder.as_os_str().is_empty() => folder,
            _ => Path::new("."),
        };
        // Opened now, so that only its sync can fail once the file is in place.
        let folder = File::open(folder)?;
        // One left by a kill. It is made anew, so nothing is written through a link.
        let _ = fs::remove_file(&second);
        before(Step::Create)?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&second)?;
        before(Step::Write)?;
        file.write_all(bytes)?;
        before(Step::Sync)?;
        file.sync_all()?;
        before(Step::Place)?;
        place(&second)?;
        Ok::<_, io::Error>(folder)
    };
    let Ok(folder) = put() else {
        let _ = fs::remove_file(&second);
        return Saved::NotSaved;
    };
    match before(Step::SyncFolder).and_then(|()| folder.sync_all()) {
        Ok(()) => Saved::Saved,
        Err(_) => Saved::Unsure,
    }
}

/// The book as its file's text, before encryption.
pub fn encode(book: &Book) -> Vec<u8> {
    serde_json::to_vec(book).expect("a book is plain JSON")
}

/// The book that `text` holds; none if it isn't all of one that keeps the store's rules.
pub fn decode(text: &[u8]) -> Option<Book> {
    let mut members = Json::read(text)?.object()?;
    let book = Book {
        version: members.take("version")?.count()?,
        recovery: members.take("recovery")?.text()?,
        next_id: members.take("next_id")?.count()?,
        logins: members
            .take("logins")?
            .list()?
            .into_iter()
            .map(decode_login)
            .collect::<Option<_>>()?,
    };
    members.done()?;
    book.recovery.parse::<Recipient>().ok()?;
    book.is_sound().then_some(book)
}

fn decode_login(json: Json) -> Option<Login> {
    let mut members = json.object()?;
    let login = Login {
        id: members.take("id")?.count()?,
        fields: Fields::take(&mut members)?,
    };
    members.done()?;
    Some(login)
}

/// The book as its file: age's text form, for the server's key and the recovery key it names.
pub fn seal(book: &Book, server: &Recipient) -> Option<Vec<u8>> {
    let recovery: Recipient = book.recovery.parse().ok()?;
    let both: [&dyn age::Recipient; 2] = [server, &recovery];
    let mut file = Vec::new();
    let armor = ArmoredWriter::wrap_output(&mut file, Format::AsciiArmor).ok()?;
    let mut writer = age::Encryptor::with_recipients(both.into_iter())
        .ok()?
        .wrap_output(armor)
        .ok()?;
    writer.write_all(&encode(book)).ok()?;
    writer.finish().ok()?.finish().ok()?;
    Some(file)
}

/// The book in a file that `key` opens, the server's or the recovery key; none if any of that fails.
pub fn open(file: &[u8], key: &Identity) -> Option<Book> {
    let mut text = Vec::new();
    age::Decryptor::new(ArmoredReader::new(file))
        .ok()?
        .decrypt(std::iter::once(key as &dyn age::Identity))
        .ok()?
        .read_to_end(&mut text)
        .ok()?;
    decode(&text)
}

/// Makes an empty store at `path`, where nothing may be yet. Gives back its recovery key, which is
/// kept nowhere, whenever the store is in place: also when that is `Saved::Unsure`.
pub fn make(path: &Path, server: &Recipient) -> Result<(SecretString, Saved), String> {
    make_after(path, server, &mut |_| Ok(()))
}

fn make_after(
    path: &Path,
    server: &Recipient,
    before: Before,
) -> Result<(SecretString, Saved), String> {
    nothing_at(path)?;
    let recovery = Identity::generate();
    let book = Book::empty(recovery.to_public().to_string());
    let file = seal(&book, server).ok_or("the store couldn't be encrypted")?;
    // Another make may run at once. The end of the new key gives the second file a name of its own,
    // and a link, unlike a rename, never takes the place of a file that is there.
    let suffix = format!(".new-{}", &book.recovery[book.recovery.len() - 20..]);
    let link = |second: &Path| {
        fs::hard_link(second, path)?;
        let _ = fs::remove_file(second);
        Ok(())
    };
    match put(path, &suffix, &file, link, before) {
        Saved::NotSaved => {
            nothing_at(path)?;
            Err(format!("{} couldn't be written", path.display()))
        }
        saved => Ok((recovery.to_string(), saved)),
    }
}

fn nothing_at(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{}: {e}", path.display())),
        Ok(_) => Err(format!("{} is there already", path.display())),
    }
}

/// Puts `backup`, a copy of a store's file, at `path`, for this server's key and the recovery key it
/// had. Nothing is touched unless `recovery` is that key and the copy is whole.
pub fn restore(
    path: &Path,
    server: &Recipient,
    recovery: &SecretString,
    backup: &[u8],
) -> Result<Saved, String> {
    let key: Identity = recovery
        .expose_secret()
        .parse()
        .map_err(|_| "that is no recovery key")?;
    let book = open(backup, &key)
        .filter(|book| book.recovery == key.to_public().to_string())
        .ok_or("this key doesn't open the file, or the file isn't whole")?;
    let file = seal(&book, server).ok_or("the store couldn't be encrypted")?;
    match replace(path, &file) {
        Saved::NotSaved => Err(format!("{} couldn't be written", path.display())),
        saved => Ok(saved),
    }
}

#[cfg(test)]
mod tests {
    use std::panic::{AssertUnwindSafe, catch_unwind, panic_any};

    use super::*;

    const STEPS: [Step; 5] = [
        Step::Create,
        Step::Write,
        Step::Sync,
        Step::Place,
        Step::SyncFolder,
    ];

    fn folder(name: &str) -> PathBuf {
        let folder =
            std::env::temp_dir().join(format!("loop-vault-store-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn a_kill_before_any_step_leaves_the_old_file_or_the_new_one() {
        let path = folder("kill").join("logins.age");
        for old in [None, Some("old")] {
            for (at, killed) in STEPS.into_iter().enumerate() {
                match old {
                    Some(old) => fs::write(&path, old).unwrap(),
                    None => drop(fs::remove_file(&path)),
                }
                let mut seen = Vec::new();
                catch_unwind(AssertUnwindSafe(|| {
                    replace_after(&path, b"new", &mut |step| {
                        seen.push(step);
                        if step == killed {
                            panic_any("killed");
                        }
                        Ok(())
                    })
                }))
                .unwrap_err();
                assert_eq!(seen, STEPS[..=at]);
                let left = fs::read_to_string(&path).ok();
                let expected = if killed == Step::SyncFolder {
                    Some("new")
                } else {
                    old
                };
                assert_eq!(left.as_deref(), expected, "killed before {killed:?}");
                // What the kill left beside it is in no one's way.
                assert_eq!(replace(&path, b"after"), Saved::Saved);
                assert_eq!(fs::read(&path).unwrap(), b"after");
            }
        }
    }

    #[test]
    fn a_failed_step_says_whether_the_change_is_in_place() {
        let folder = folder("fail");
        let path = folder.join("logins.age");
        for failing in STEPS {
            fs::write(&path, "old").unwrap();
            let saved = replace_after(&path, b"new", &mut |step| {
                if step == failing {
                    return Err(io::Error::other("a full disk"));
                }
                Ok(())
            });
            let (expected, left) = match failing {
                Step::SyncFolder => (Saved::Unsure, "new"),
                _ => (Saved::NotSaved, "old"),
            };
            assert_eq!(saved, expected, "{failing:?}");
            assert_eq!(fs::read_to_string(&path).unwrap(), left, "{failing:?}");
            assert_eq!(fs::read_dir(&folder).unwrap().count(), 1, "{failing:?}");
        }
        assert_eq!(
            replace(&folder.join("none/logins.age"), b"new"),
            Saved::NotSaved
        );
    }

    #[test]
    fn of_two_makes_at_once_one_makes_the_store_and_gives_the_key_that_opens_it() {
        let server = Identity::generate();
        for at in &STEPS[..4] {
            let folder = folder("two-makes");
            let path = folder.join("logins.age");
            let mut other = None;
            let late = make_after(&path, &server.to_public(), &mut |step| {
                if step == *at {
                    other = Some(make(&path, &server.to_public()).unwrap());
                }
                Ok(())
            });
            let said = late.map(|_| ()).unwrap_err();
            assert!(said.ends_with("is there already"), "{at:?}: {said}");
            let (recovery, saved) = other.unwrap();
            assert_eq!(saved, Saved::Saved);
            let key = recovery.expose_secret().parse().unwrap();
            let file = fs::read(&path).unwrap();
            assert!(open(&file, &key).is_some(), "{at:?}");
            assert!(open(&file, &server).is_some(), "{at:?}");
            assert_eq!(fs::read_dir(&folder).unwrap().count(), 1, "{at:?}");
        }
    }

    #[test]
    fn a_make_puts_its_own_file_in_place_and_not_the_one_of_another_cut_short() {
        let server = Identity::generate();
        for at in &STEPS[..4] {
            let path = folder("own-name").join("logins.age");
            let (recovery, _) = make_after(&path, &server.to_public(), &mut |step| {
                if step == *at {
                    let other = catch_unwind(AssertUnwindSafe(|| {
                        make_after(&path, &server.to_public(), &mut |step| {
                            if step == Step::Place {
                                panic_any("killed");
                            }
                            Ok(())
                        })
                    }));
                    assert!(other.is_err());
                }
                Ok(())
            })
            .unwrap();
            let key = recovery.expose_secret().parse().unwrap();
            assert!(open(&fs::read(&path).unwrap(), &key).is_some(), "{at:?}");
        }
    }

    #[test]
    fn a_make_that_is_cut_short_or_fails_is_in_no_one_s_way() {
        let server = Identity::generate().to_public();
        for failing in STEPS {
            let folder = folder("make-fails");
            let path = folder.join("logins.age");
            let made = make_after(&path, &server, &mut |step| {
                if step == failing {
                    return Err(io::Error::other("a full disk"));
                }
                Ok(())
            });
            // The key comes back whenever the store is in place.
            let in_place = failing == Step::SyncFolder;
            assert_eq!(made.is_ok(), in_place, "{failing:?}");
            assert!(made.is_err() || made.is_ok_and(|(_, saved)| saved == Saved::Unsure));
            assert_eq!(path.exists(), in_place, "{failing:?}");
            assert_eq!(
                fs::read_dir(&folder).unwrap().count(),
                usize::from(in_place)
            );

            let _ = fs::remove_file(&path);
            catch_unwind(AssertUnwindSafe(|| {
                make_after(&path, &server, &mut |step| {
                    if step == failing {
                        panic_any("killed");
                    }
                    Ok(())
                })
            }))
            .map(|_| ())
            .unwrap_err();
            assert_eq!(path.exists(), in_place, "{failing:?}");
            assert_eq!(make(&path, &server).is_ok(), !in_place, "{failing:?}");
        }
    }

    #[test]
    fn a_link_left_at_the_second_file_is_not_written_through() {
        let folder = folder("link");
        let (path, other) = (folder.join("logins.age"), folder.join("other"));
        fs::write(&other, "another file").unwrap();
        std::os::unix::fs::symlink(&other, folder.join("logins.age.new")).unwrap();
        assert_eq!(replace(&path, b"new"), Saved::Saved);
        assert_eq!(fs::read_to_string(&other).unwrap(), "another file");
        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
        let mode = std::os::unix::fs::MetadataExt::mode(&fs::metadata(&path).unwrap());
        assert_eq!(mode & 0o777, 0o600);
    }
}
