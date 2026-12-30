//! The phones whose signature makes the owner's Yes count: a file beside the config that only
//! `loop-warden phone` writes, run by root. A phone is added by the code it shows, which the warden
//! works out from the key itself, so V3 Studio, which passes the keys on, can't have another one added.

use std::ffi::CStr;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::read_private;
use crate::object::{Object, objects};

const FILE: &str = "phones.json";
/// Far more than an owner has, and few enough that the file stays within what `read_private` reads.
const MOST: usize = 100;
/// How much of a phone's name is kept.
const NAME: usize = 60;
const POINT: usize = 65;
const SIGNS: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE: usize = 20;

/// Lower-case hex as bytes; None for anything else.
pub fn unhex(text: &str) -> Option<Vec<u8>> {
    let half = |sign: u8| match sign {
        b'0'..=b'9' => Some(sign - b'0'),
        b'a'..=b'f' => Some(sign - b'a' + 10),
        _ => None,
    };
    let (pairs, []) = text.as_bytes().as_chunks::<2>() else {
        return None;
    };
    pairs
        .iter()
        .map(|[high, low]| Some(half(*high)? << 4 | half(*low)?))
        .collect()
}

/// A phone's public key: its uncompressed P-256 point.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhoneKey([u8; POINT]);

impl PhoneKey {
    /// From lower-case hex. `ring` finds out whether the point is on the curve, as it uses it.
    pub fn parse(hex: &str) -> Option<Self> {
        let point: [u8; POINT] = unhex(hex)?.try_into().ok()?;
        (point[0] == 4).then_some(PhoneKey(point))
    }

    pub fn point(&self) -> &[u8] {
        &self.0
    }

    /// What the phone shows of its key: the first 100 bits of its digest.
    pub fn code(&self) -> String {
        let mut digest = Sha256::new();
        digest.update(b"v3studio phone key 1\n");
        digest.update(self.0);
        let digest = digest.finalize();
        let bit = |at: usize| digest[at / 8] >> (7 - at % 8) & 1;
        let mut code = String::new();
        for sign in 0..CODE {
            if sign > 0 && sign % 4 == 0 {
                code.push('-');
            }
            let value = (0..5).fold(0, |value, at| value << 1 | bit(sign * 5 + at));
            code.push(char::from(SIGNS[usize::from(value)]));
        }
        code
    }

    /// Whether `typed` is this key's code, whole. Case, spaces and `-` don't matter.
    pub fn has_code(&self, typed: &str) -> bool {
        plain(typed) == plain(&self.code())
    }
}

fn plain(code: &str) -> String {
    code.chars()
        .filter(|sign| !matches!(sign, ' ' | '-'))
        .map(|sign| sign.to_ascii_uppercase())
        .collect()
}

/// A key V3 Studio was given by an app, and what it calls that app.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfferedKey {
    pub public_key: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Phone {
    /// The key, as lower-case hex.
    key: String,
    name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Kept {
    #[serde(deserialize_with = "objects")]
    phones: Vec<Phone>,
}

/// The owner's phones, as the file beside the config at `config` has them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Phones {
    path: PathBuf,
    phones: Vec<(PhoneKey, String)>,
}

impl Phones {
    /// No file is no phone. One that can't be read, isn't the warden's alone or isn't whole is an error.
    pub fn load(config: &Path) -> Result<Self, String> {
        let path = config.with_file_name(FILE);
        let kept = match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Kept::default(),
            _ => {
                let Object(kept) = serde_json::from_slice(read_private(&path)?.expose())
                    .map_err(|_| format!("{}: not a list of phones", path.display()))?;
                kept
            }
        };
        let phones = kept
            .phones
            .into_iter()
            .map(|phone| Some((PhoneKey::parse(&phone.key)?, phone.name)))
            .collect::<Option<_>>()
            .ok_or_else(|| format!("{}: a phone's key isn't one", path.display()))?;
        Ok(Phones { path, phones })
    }

    pub fn keys(&self) -> Vec<PhoneKey> {
        self.phones.iter().map(|(key, _)| key.clone()).collect()
    }

    /// A line for each phone: its code and its name.
    pub fn lines(&self) -> Vec<String> {
        self.phones
            .iter()
            .map(|(key, name)| format!("{}  {name}", key.code()))
            .collect()
    }

    /// Adds the one offered key that has `code`, and says which it is. The others are never named, so
    /// nobody takes a code from here rather than from the phone.
    pub fn add(&mut self, code: &str, offered: &[OfferedKey]) -> Result<String, String> {
        let (key, name) = offered
            .iter()
            .filter_map(|one| Some((PhoneKey::parse(&one.public_key)?, one.name.as_str())))
            .find(|(key, _)| key.has_code(code))
            .ok_or(
                "V3 Studio has no phone's key with that code, so nothing was added. Compare it with the code on the phone, in Settings, Sharing & access, and keep the app open and connected to this server",
            )?;
        let line = format!("{}  {}", key.code(), shown(name));
        if self.phones.iter().any(|(kept, _)| *kept == key) {
            return Ok(format!("Already added: {line}"));
        }
        if self.phones.len() == MOST {
            return Err(format!("{MOST} phones are added already; remove one first"));
        }
        self.phones.push((key, shown(name)));
        self.save()?;
        Ok(format!("Added: {line}"))
    }

    /// Takes the phone that has `code` off, and says which it was.
    pub fn remove(&mut self, code: &str) -> Result<String, String> {
        let at = self
            .phones
            .iter()
            .position(|(key, _)| key.has_code(code))
            .ok_or("no phone here has that code, so nothing was removed")?;
        let (key, name) = self.phones.remove(at);
        self.save()?;
        Ok(format!("Removed: {}  {name}", key.code()))
    }

    /// Whole or not at all: a new file, on the disk before it takes the old one's place.
    fn save(&self) -> Result<(), String> {
        let kept = Kept {
            phones: self
                .phones
                .iter()
                .map(|(key, name)| Phone {
                    key: key.0.iter().map(|byte| format!("{byte:02x}")).collect(),
                    name: name.clone(),
                })
                .collect(),
        };
        let text = serde_json::to_string_pretty(&kept).map_err(|e| e.to_string())?;
        let new = self.path.with_file_name(format!("{FILE}.new"));
        let write = || -> std::io::Result<()> {
            match fs::remove_file(&new) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&new)?;
            file.write_all(format!("{text}\n").as_bytes())?;
            file.sync_all()?;
            fs::rename(&new, &self.path)?;
            let dir = match self.path.parent() {
                Some(dir) if !dir.as_os_str().is_empty() => dir,
                _ => Path::new("."),
            };
            fs::File::open(dir)?.sync_all()
        };
        write().map_err(|e| format!("{}: {e}", self.path.display()))
    }
}

/// A name as V3 Studio gives it, which could be anything: letters, digits and plain signs of it.
fn shown(name: &str) -> String {
    name.chars()
        .take(NAME)
        .map(|sign| {
            if sign.is_alphanumeric() || sign.is_ascii_graphic() || sign == ' ' {
                sign
            } else {
                '?'
            }
        })
        .collect()
}

/// This server's name, as a phone shows and signs it: the kernel's own host name. Asked for with a
/// system call, as the service has no `/proc/sys` (`ProcSubset=pid`).
pub fn server_name() -> Result<String, String> {
    let mut name = [0u8; 256];
    // SAFETY: `name` is writable for the length given, less the zero that stays at its end.
    if unsafe { libc::gethostname(name.as_mut_ptr().cast(), name.len() - 1) } != 0 {
        let why = std::io::Error::last_os_error();
        return Err(format!("this server's host name: {why}"));
    }
    CStr::from_bytes_until_nul(&name)
        .ok()
        .and_then(|name| name.to_str().ok())
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "this server's host name isn't text".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signed::tests::{phone, shared};
    use std::os::unix::fs::PermissionsExt;

    fn config(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("loop-warden-phones-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        dir.join("config.json")
    }

    fn offered(which: &str, name: &str) -> OfferedKey {
        OfferedKey {
            public_key: shared()[which]["key"].as_str().unwrap().into(),
            name: name.into(),
        }
    }

    fn code(which: &str) -> String {
        shared()[which]["code"].as_str().unwrap().into()
    }

    #[test]
    fn the_server_s_name_is_the_kernel_s_host_name() {
        // Here, unlike in the service, the kernel shows it as a file too.
        let kernel = fs::read_to_string("/proc/sys/kernel/hostname").unwrap();
        assert_eq!(server_name(), Ok(kernel.trim_end().to_owned()));
    }

    #[test]
    fn a_key_s_code_is_the_one_the_phone_shows() {
        for which in ["phone", "other_phone"] {
            let (key, code) = (phone(which), code(which));
            assert_eq!(key.code(), code);
            assert!(key.has_code(&code.to_lowercase().replace('-', " ")));
            let mut near = code.clone();
            near.pop();
            for typed in [
                "",
                "-",
                &code[..4],
                &near,
                &format!("{near}*"),
                &format!("{code}0"),
                &format!("{code}\n"),
            ] {
                assert!(!key.has_code(typed), "{typed:?}");
            }
        }
        assert!(!phone("phone").has_code(&code("other_phone")));
    }

    #[test]
    fn a_key_is_65_bytes_in_lower_case_hex() {
        let hex = offered("phone", "").public_key;
        assert!(PhoneKey::parse(&hex).is_some());
        for not in [
            String::new(),
            hex.to_uppercase(),
            hex[2..].to_owned(),
            format!("{hex}00"),
            format!("{hex}0"),
            format!("02{}", &hex[2..]),
            format!("{}é", &hex[..128]),
        ] {
            assert!(PhoneKey::parse(&not).is_none(), "{not}");
        }
        assert_eq!(unhex("00ff1a"), Some(vec![0, 255, 26]));
        assert_eq!(unhex("+1"), None);
    }

    #[test]
    fn only_the_key_with_the_code_is_added_and_only_it_removed() {
        let config = config("add");
        let mut phones = Phones::load(&config).unwrap();
        assert!(phones.keys().is_empty());
        let not_a_key = OfferedKey {
            public_key: "04".into(),
            name: "Broken".into(),
        };
        let all = [
            not_a_key,
            offered("other_phone", "Tablet"),
            offered("phone", "Pixel\u{1b}[2J\u{202e}\n9"),
        ];
        let refused = phones.add(&code("phone"), &all[..2]).unwrap_err();
        assert!(!refused.contains(&code("other_phone")), "{refused}");
        assert!(phones.add("", &all).is_err());
        assert!(!config.with_file_name(FILE).exists());

        let line = format!("{}  Pixel?[2J??9", code("phone"));
        assert_eq!(
            phones.add(&code("phone"), &all),
            Ok(format!("Added: {line}"))
        );
        let read = Phones::load(&config).unwrap();
        assert_eq!(read, phones);
        assert_eq!(
            (read.keys(), read.lines()),
            (vec![phone("phone")], vec![line])
        );
        assert!(
            phones
                .add(&code("phone"), &all)
                .unwrap()
                .starts_with("Already")
        );
        phones.add(&code("other_phone"), &all).unwrap();

        assert!(phones.remove("2HQ0").is_err());
        phones.remove(&code("phone").to_lowercase()).unwrap();
        assert!(phones.remove(&code("phone")).is_err());
        let left = Phones::load(&config).unwrap();
        assert_eq!(left.keys(), [phone("other_phone")]);
    }

    #[test]
    fn a_file_that_isn_t_the_warden_s_alone_or_whole_is_an_error_not_no_phones() {
        let config = config("file");
        let path = config.with_file_name(FILE);
        let write = |text: &str, mode: u32| {
            fs::write(&path, text).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        };
        write(r#"{"phones":[]}"#, 0o600);
        assert!(Phones::load(&config).is_ok());
        let key = offered("phone", "").public_key;
        write(
            &format!(r#"{{"phones":[{{"key":"{key}","name":"x"}}]}}"#),
            0o600,
        );
        assert_eq!(Phones::load(&config).unwrap().keys(), [phone("phone")]);
        write(r#"{"phones":[]}"#, 0o640);
        assert!(Phones::load(&config).is_err());
        for text in [
            "",
            "{}",
            r#"{"phones":[],"more":1}"#,
            r#"{"phones":[],"phones":[]}"#,
            "[[]]",
            &format!(r#"{{"phones":[["{key}","x"]]}}"#),
            r#"{"phones":[{"key":"04","name":"x"}]}"#,
        ] {
            write(text, 0o600);
            assert!(Phones::load(&config).is_err(), "{text}");
        }
        fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink("/nowhere", &path).unwrap();
        assert!(Phones::load(&config).is_err());
    }
}
