//! The warden's config: who may ask for credentials, the GitHub App, V3 Studio, each project's
//! daily floor, and the gate's confirmed sessions, reviewers and repos. Only the owner writes it;
//! the warden never does.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::CString;
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::credentials::Credentials;
use crate::github::{HttpGitHub, RepoName};
use crate::http::Base;
use crate::phones::{OfferedKey, Phones, server_name};
use crate::secret::Secret;
use crate::studio::HttpStudio;
use crate::warden::Outside;

/// The commit status the gate posts. A repo's required checks never include it, or the gate
/// would wait on itself.
pub const GATE_CONTEXT: &str = "loop/gate";

/// Largest config, key or token file the warden reads.
const MAX_FILE: u64 = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// The uids that may ask for credentials or spend: the box launcher's.
    pub callers: BTreeSet<u32>,
    /// The uids that may ask whose a proxy ticket is: the egress proxy's.
    #[serde(default)]
    pub proxies: BTreeSet<u32>,
    pub github: GitHubConfig,
    pub studio: StudioConfig,
    /// The most each V3 Studio project may spend in a UTC day, in millionths of a US dollar,
    /// by project id. A project not named here may spend nothing.
    #[serde(default)]
    pub daily_floors: BTreeMap<String, u64>,
    /// The V3 Studio projects, by id, whose builders' tokens also get `workflows: write`, so
    /// their pushes may change CI files. Each must have a daily floor. Empty unless given.
    #[serde(default)]
    pub builders_change_ci: BTreeSet<String>,
    /// The gate's settings. Without them, gate and permit requests are refused.
    #[serde(default)]
    pub gate: Option<GateConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GateConfig {
    /// The V3 Studio sessions of the owner's own apps. The only answers the warden acts on are
    /// those V3 Studio recorded from one of these. The warden never adds to it.
    pub confirmed_sessions: BTreeSet<String>,
    /// The fewest reviewers a run may merge with. Every reviewer the run had must approve,
    /// however many; this is the owner's floor under that. A list of names counts as its number.
    #[serde(deserialize_with = "reviewer_count")]
    pub reviewers: usize,
    /// The repos the gate serves, by `owner/repo`.
    pub repos: BTreeMap<String, RepoConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RepoConfig {
    /// Checks that must pass on the head, beside those the base branch's rules require.
    #[serde(default)]
    pub required_checks: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GitHubConfig {
    /// The REST API's base URL: `https://api.github.com`, or a GitHub Enterprise server's.
    #[serde(default = "default_api")]
    pub api: String,
    /// The App's client ID (or its numeric App ID), which its JWTs are issued as.
    pub client_id: String,
    /// The App's installation id on each account whose repos it may mint tokens for.
    pub installations: BTreeMap<String, u64>,
    /// The App's private key, PEM, in a file only the warden's user can read.
    pub private_key: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StudioConfig {
    /// V3 Studio's base URL.
    pub url: String,
    /// A V3 Studio access token with only `orchestration:read`, in a file only the warden's
    /// user can read.
    pub token: PathBuf,
}

/// A number, or the list of names this setting was before runs named their own reviewers.
fn reviewer_count<'de, D: serde::Deserializer<'de>>(from: D) -> Result<usize, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Reviewers {
        Count(usize),
        Names(BTreeSet<String>),
    }
    Ok(match Reviewers::deserialize(from)? {
        Reviewers::Count(count) => count,
        Reviewers::Names(names) => names.len(),
    })
}

fn default_api() -> String {
    "https://api.github.com".into()
}

impl GitHubConfig {
    /// The host GitHub's repos are on, read from `api` so the two can't disagree: a repo V3
    /// Studio places on any other host, even with the same owner and name, gets nothing.
    pub fn host(&self) -> Result<String, String> {
        let refused = || {
            Err(
                "github.api must be https://api.github.com, https://api.NAME.ghe.com or a \
                 GitHub Enterprise Server's https://HOST/api/v3"
                    .to_owned(),
            )
        };
        let api = Base::parse(&self.api).map_err(|why| format!("github.api: {why}"))?;
        let host = api.host();
        let web = match api.path() {
            "" if host == "api.github.com" => "github.com",
            "" => match host.strip_prefix("api.") {
                Some(web) if web.ends_with(".ghe.com") && web.len() > ".ghe.com".len() => web,
                _ => return refused(),
            },
            // GitHub's own hosts aren't a server's: their API has no such path.
            "/api/v3"
                if !(host == "github.com"
                    || host.ends_with(".github.com")
                    || host.ends_with(".ghe.com")) =>
            {
                host.as_str()
            }
            _ => return refused(),
        };
        // V3 Studio names a remote's host without a port, as a name or an IPv4 address.
        if web.is_empty()
            || web.len() > 253
            || !web
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        {
            return refused();
        }
        Ok(web.to_owned())
    }
}

impl Config {
    /// Reads and checks the config at `path`, a file only the warden's user can read.
    pub fn load(path: &Path) -> Result<Self, String> {
        let text = read_private(path)?;
        // Named by place, not by serde's words, which quote the value: a secret pasted where a
        // number belongs would go to the journal.
        let config: Config = serde_json::from_slice(text.expose()).map_err(|e| {
            format!(
                "{}: not a config the warden reads, at line {} column {}",
                path.display(),
                e.line(),
                e.column()
            )
        })?;
        config
            .check()
            .map_err(|why| format!("{}: {why}", path.display()))?;
        Ok(config)
    }

    /// The credentials service this config describes: it reads the App's key and the V3 Studio
    /// token, each from a file only the warden's user can read.
    pub fn credentials(&self) -> Result<Credentials, String> {
        let github_host = self.github.host()?;
        let studio = self.studio()?.for_github_host(&github_host);
        Ok(Credentials::new(
            Box::new(self.app()?),
            Box::new(studio),
            self.callers.clone(),
            self.daily_floors.clone(),
        )
        .with_proxies(self.proxies.clone())
        .with_builders_changing_ci(self.builders_change_ci.clone()))
    }

    /// What the gate reads and writes, through the same App and V3 Studio token, if the config
    /// sets the gate up.
    /// `path` is this config's own, which the owner's phones are kept beside.
    pub fn outside(&self, path: &Path) -> Result<Option<Outside>, String> {
        let Some(gate) = &self.gate else {
            return Ok(None);
        };
        Ok(Some(Outside {
            config: gate.clone(),
            github: Box::new(self.app()?),
            studio: Box::new(self.studio()?),
            phones: {
                let path = path.to_owned();
                Box::new(move || Ok((server_name()?, Phones::load(&path)?.keys())))
            },
        }))
    }

    pub(crate) fn app(&self) -> Result<HttpGitHub, String> {
        let key = read_private(&self.github.private_key)?;
        HttpGitHub::new(
            Base::parse(&self.github.api).map_err(|why| format!("github.api: {why}"))?,
            self.github.client_id.clone(),
            self.github.installations.clone(),
            &key,
        )
        .map_err(|why| format!("{}: {why}", self.github.private_key.display()))
    }

    /// The phones' keys V3 Studio was given.
    pub fn phone_keys(&self) -> Result<Vec<OfferedKey>, String> {
        self.studio()?.phone_keys()
    }

    pub(crate) fn studio(&self) -> Result<HttpStudio, String> {
        Ok(HttpStudio::new(
            Base::parse(&self.studio.url).map_err(|why| format!("studio.url: {why}"))?,
            read_token(&self.studio.token)?,
        ))
    }

    pub fn check(&self) -> Result<(), String> {
        if self.callers.is_empty() {
            return Err("callers names no uid".into());
        }
        if self.proxies.contains(&0) || !self.proxies.is_disjoint(&self.callers) {
            return Err("proxies must name the proxy's own uid, not root's or a caller's".into());
        }
        self.github.host()?;
        Base::parse(&self.studio.url).map_err(|why| format!("studio.url: {why}"))?;
        let id = &self.github.client_id;
        if id.is_empty() || id.len() > 100 || !id.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("github.client_id must be 1 to 100 printable characters".into());
        }
        if self.github.installations.is_empty() {
            return Err("github.installations names no account".into());
        }
        for owner in self.github.installations.keys() {
            // Not quoted, like every value here: a secret pasted as a key would go to the journal.
            RepoName::parse(&format!("{owner}/x"))
                .map_err(|_| "github.installations: a key isn't a GitHub account".to_owned())?;
        }
        for (name, path) in [
            ("github.private_key", &self.github.private_key),
            ("studio.token", &self.studio.token),
        ] {
            if !path.is_absolute() {
                return Err(format!("{name} must be an absolute path"));
            }
        }
        if self.daily_floors.values().any(|floor| *floor == 0) {
            return Err(
                "daily_floors: a project's floor is 0; leave it out to let it spend nothing".into(),
            );
        }
        // Not quoted either: a project the floors don't name is a mistake, maybe a pasted secret.
        if !self
            .builders_change_ci
            .iter()
            .all(|project| self.daily_floors.contains_key(project))
        {
            return Err(
                "builders_change_ci: a project isn't one daily_floors names, so the warden \
                 doesn't know it"
                    .into(),
            );
        }
        if let Some(gate) = &self.gate {
            self.check_gate(gate)?;
        }
        Ok(())
    }

    /// No value is quoted, as above: a secret pasted where a name belongs would go to the journal.
    fn check_gate(&self, gate: &GateConfig) -> Result<(), String> {
        if gate
            .confirmed_sessions
            .iter()
            .any(|session| session.is_empty() || session.chars().any(char::is_whitespace))
        {
            return Err("gate.confirmed_sessions: a session is blank or has spaces".into());
        }
        if gate.reviewers == 0 {
            return Err("gate.reviewers must be at least 1".into());
        }
        for (repo, settings) in &gate.repos {
            let name = RepoName::parse(repo)
                .map_err(|_| "gate.repos: a key isn't owner/repo".to_owned())?;
            // GitHub's names ignore case and Cedar's ids don't: one spelling, so a request in
            // another case is a repo the gate doesn't serve, and a policy has one name to match.
            if *repo != repo.to_ascii_lowercase() {
                return Err("gate.repos: a key isn't in lower case".into());
            }
            let installed = self
                .github
                .installations
                .keys()
                .any(|owner| owner.eq_ignore_ascii_case(&name.owner));
            if !installed {
                return Err("gate.repos: a repo's owner has no App installation in \
                            github.installations"
                    .into());
            }
            for check in &settings.required_checks {
                if check.trim().is_empty() {
                    return Err("gate.repos: a repo's required check is blank".into());
                }
                if check == GATE_CONTEXT {
                    return Err(format!(
                        "gate.repos: a repo requires {GATE_CONTEXT}, which can't require itself"
                    ));
                }
            }
        }
        Ok(())
    }
}

/// Reads a file only this user may read: a regular file, not a link, owned by this user, with
/// no group or other bits, and at most 64 KiB, in a folder that isn't a link, owned by this user,
/// that no one else may write. The folder is opened and checked, and the file opened within it,
/// so neither can be swapped for another between check and read. Errors name the file, never
/// its contents.
pub fn read_private(path: &Path) -> Result<Secret, String> {
    let at = |why: &dyn std::fmt::Display| format!("{}: {why}", path.display());
    let name = path.file_name().ok_or_else(|| at(&"names no file"))?;
    let dir_path = match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir,
        _ => Path::new("."),
    };
    let in_dir = |why: &dyn std::fmt::Display| format!("{}: {why}", dir_path.display());
    let dir = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir_path)
        .map_err(|e| in_dir(&e))?;
    let meta = dir.metadata().map_err(|e| in_dir(&e))?;
    owned_and_private(&meta, 0o022).map_err(|why| in_dir(&why))?;
    let name = CString::new(name.as_bytes()).map_err(|e| at(&e))?;
    // SAFETY: `dir` is an open folder and `name` a NUL-terminated name; the result is checked.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(at(&std::io::Error::last_os_error()));
    }
    // SAFETY: `fd` was just opened here and nothing else owns it.
    let mut file = unsafe { File::from_raw_fd(fd) };
    let meta = file.metadata().map_err(|e| at(&e))?;
    if !meta.is_file() {
        return Err(at(&"not a regular file"));
    }
    owned_and_private(&meta, 0o077).map_err(|why| at(&why))?;
    if meta.len() > MAX_FILE {
        return Err(at(&format!("longer than {MAX_FILE} bytes")));
    }
    // Room for the most a read may take, so the buffer never grows and leaves a copy behind
    // (the file may have grown since `metadata`), and held as a secret before a failed read can
    // drop it, so what was read is wiped either way.
    let mut bytes = Vec::with_capacity(MAX_FILE as usize + 1);
    let read = (&mut file).take(MAX_FILE + 1).read_to_end(&mut bytes);
    let bytes = Secret::new(bytes);
    read.map_err(|e| at(&e))?;
    if bytes.expose().len() as u64 > MAX_FILE {
        return Err(at(&format!("longer than {MAX_FILE} bytes")));
    }
    Ok(bytes)
}

/// Owned by this user, with none of the `forbidden` mode bits.
fn owned_and_private(meta: &std::fs::Metadata, forbidden: u32) -> Result<(), String> {
    // SAFETY: geteuid has no preconditions.
    if meta.uid() != unsafe { libc::geteuid() } {
        return Err("not owned by the warden's user".into());
    }
    if meta.mode() & forbidden != 0 {
        return Err(format!(
            "mode {:o} lets others in; it must be {:o} or narrower",
            meta.mode() & 0o7777,
            0o777 & !forbidden
        ));
    }
    Ok(())
}

/// A token file's contents, without a trailing newline: printable ASCII and nothing else.
pub fn read_token(path: &Path) -> Result<Secret, String> {
    let bytes = read_private(path)?;
    let text = bytes.expose();
    let end = text
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map_or(0, |i| i + 1);
    let token = &text[..end];
    // At least 16 characters: a shorter one is a mistake, and its few bytes would turn up in
    // V3 Studio's answers by chance and read as the answer quoting it.
    if !(16..=4096).contains(&token.len()) || !token.iter().all(u8::is_ascii_graphic) {
        return Err(format!(
            "{}: not one token of 16 to 4096 printable characters",
            path.display()
        ));
    }
    Ok(Secret::new(token.to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn temp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("loop-warden-config-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // The files' folder must be the warden's alone to write, as `read_private` checks.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    fn write_private(path: &Path, text: &str) {
        std::fs::write(path, text).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    const GOOD: &str = r#"{
        "callers": [1000],
        "github": {"client_id": "Iv1.abc", "installations": {"o": 7}, "private_key": "/k.pem"},
        "studio": {"url": "http://127.0.0.1:3773", "token": "/t"},
        "daily_floors": {"p": 5000000}
    }"#;

    #[test]
    fn loads_a_private_config() {
        let dir = temp("load");
        let path = dir.join("config.json");
        write_private(&path, GOOD);
        let config = Config::load(&path).unwrap();
        assert_eq!(config.github.api, "https://api.github.com");
        assert_eq!(config.github.host().unwrap(), "github.com");
        assert_eq!(config.daily_floors["p"], 5_000_000);
        // A config without `builders_change_ci` names no project whose builders change CI.
        assert!(config.builders_change_ci.is_empty());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
        assert!(Config::load(&path).unwrap_err().contains("lets others in"));
        // A secret pasted in the wrong place isn't quoted back.
        let pasted = GOOD.replace(r#"{"o": 7}"#, r#"{"o": "ghs_pastedsecret0123456789"}"#);
        assert_ne!(pasted, GOOD);
        write_private(&path, &pasted);
        let why = Config::load(&path).unwrap_err();
        assert!(why.contains("line"), "{why}");
        assert!(!why.contains("pastedsecret"), "{why}");
    }

    #[test]
    fn the_proxy_is_neither_root_nor_a_caller() {
        let good: serde_json::Value = serde_json::from_str(GOOD).unwrap();
        for (proxies, ok) in [
            (serde_json::json!([4321]), true),
            (serde_json::json!([0]), false),
        ] {
            let mut config = good.clone();
            config["proxies"] = proxies;
            let parsed: Config = serde_json::from_value(config).unwrap();
            assert_eq!(parsed.check().is_ok(), ok);
        }
        let mut config = good.clone();
        config["proxies"] = config["callers"].clone();
        let parsed: Config = serde_json::from_value(config).unwrap();
        assert!(parsed.check().is_err());
    }

    #[test]
    fn refuses_a_bad_config() {
        let good: serde_json::Value = serde_json::from_str(GOOD).unwrap();
        let bad = [
            ("/callers", serde_json::json!([])),
            ("/studio/url", serde_json::json!("http://localhost.example")),
            ("/github/client_id", serde_json::json!("")),
            ("/github/client_id", serde_json::json!("has space")),
            ("/github/installations", serde_json::json!({})),
            ("/github/installations", serde_json::json!({"o/x": 1})),
            ("/github/private_key", serde_json::json!("k.pem")),
            ("/studio/url", serde_json::json!("http://studio.example")),
            ("/studio/token", serde_json::json!("t")),
            ("/daily_floors", serde_json::json!({"p": 0})),
            ("/builders_change_ci", serde_json::json!(["q"])),
            ("/builders_change_ci", serde_json::json!(["p", ""])),
        ];
        for (pointer, value) in bad {
            let mut config = good.clone();
            config["builders_change_ci"] = serde_json::json!([]);
            *config.pointer_mut(pointer).unwrap() = value.clone();
            let parsed: Config = serde_json::from_value(config).unwrap();
            assert!(parsed.check().is_err(), "{pointer} = {value}");
        }
        for api in [
            "http://api.github.com",
            "https://github.com",
            "https://api.github.com/api/v3",
            "https://api.github.com.evil.example",
            "https://api.ghe.com",
            "https://acme.ghe.com/api/v3",
            "https://ghe.example/api",
            "https://ghe.example/api/v4",
            "https://[2001:db8::1]/api/v3",
        ] {
            let mut config = good.clone();
            config["github"]["api"] = serde_json::json!(api);
            let parsed: Config = serde_json::from_value(config).unwrap();
            assert!(parsed.check().is_err(), "api = {api}");
        }
        // The host is the API's own: a separate one could name a repo on another server.
        for extra in [
            serde_json::json!({"permissions": {"administration": "write"}}),
            serde_json::json!({"host": "github.com"}),
        ] {
            let mut config = good.clone();
            let (field, value) = extra.as_object().unwrap().iter().next().unwrap();
            config["github"][field] = value.clone();
            assert!(serde_json::from_value::<Config>(config).is_err(), "{field}");
        }
    }

    #[test]
    fn names_projects_whose_builders_change_ci_by_their_floors() {
        let good: serde_json::Value = serde_json::from_str(GOOD).unwrap();
        let mut config = good.clone();
        config["builders_change_ci"] = serde_json::json!(["p"]);
        let parsed: Config = serde_json::from_value(config).unwrap();
        parsed.check().unwrap();
        assert!(parsed.builders_change_ci.contains("p"));
        // A setting that isn't a list of project ids isn't read.
        for value in [
            serde_json::json!("p"),
            serde_json::json!([1]),
            serde_json::json!({"p": true}),
        ] {
            let mut config = good.clone();
            config["builders_change_ci"] = value.clone();
            assert!(serde_json::from_value::<Config>(config).is_err(), "{value}");
        }
        // A project the floors don't name is refused, and not quoted.
        let mut config = good.clone();
        config["builders_change_ci"] = serde_json::json!(["ghs_pasted"]);
        let parsed: Config = serde_json::from_value(config).unwrap();
        let why = parsed.check().unwrap_err();
        assert!(why.contains("builders_change_ci"), "{why}");
        assert!(!why.contains("pasted"), "{why}");
    }

    #[test]
    fn reads_githubs_host_from_its_api() {
        let good: serde_json::Value = serde_json::from_str(GOOD).unwrap();
        for (api, host) in [
            ("https://api.github.com", "github.com"),
            ("https://api.github.com/", "github.com"),
            ("https://API.GitHub.com", "github.com"),
            ("https://api.acme.ghe.com", "acme.ghe.com"),
            ("https://ghe.example/api/v3", "ghe.example"),
            ("https://ghe.example:8443/api/v3/", "ghe.example"),
            ("http://127.0.0.1:4000/api/v3", "127.0.0.1"),
        ] {
            let mut config = good.clone();
            config["github"]["api"] = serde_json::json!(api);
            let parsed: Config = serde_json::from_value(config).unwrap();
            assert_eq!(parsed.github.host().as_deref(), Ok(host), "{api}");
            parsed.check().unwrap();
        }
    }

    #[test]
    fn refuses_hold_labels_which_hold_nothing() {
        let mut config: serde_json::Value = serde_json::from_str(GOOD).unwrap();
        config["gate"] = gate(serde_json::json!({"o/r": {"hold_labels": ["loop/hold"]}}));
        let parsed = serde_json::from_value::<Config>(config);
        assert!(parsed.unwrap_err().to_string().contains("hold_labels"));
    }

    /// A gate section serving `repos`.
    fn gate(repos: serde_json::Value) -> serde_json::Value {
        serde_json::json!({"confirmed_sessions": ["phone"], "reviewers": ["glm"], "repos": repos})
    }

    #[test]
    fn reviewers_is_a_number_or_the_names_it_was() {
        let read = |reviewers: serde_json::Value| {
            let mut config: serde_json::Value = serde_json::from_str(GOOD).unwrap();
            config["gate"] = gate(serde_json::json!({}));
            config["gate"]["reviewers"] = reviewers;
            let parsed: Config = serde_json::from_value(config).map_err(|e| e.to_string())?;
            parsed.check()?;
            Ok::<_, String>(parsed.gate.unwrap().reviewers)
        };
        assert_eq!(read(serde_json::json!(3)), Ok(3));
        assert_eq!(read(serde_json::json!(["glm", "kimi"])), Ok(2));
        // One name twice is one reviewer, as it was.
        assert_eq!(read(serde_json::json!(["glm", "glm"])), Ok(1));
        for bad in [
            serde_json::json!(0),
            serde_json::json!([]),
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!("2"),
            serde_json::json!(null),
        ] {
            assert!(read(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn says_what_is_wrong_without_quoting_it() {
        let good: serde_json::Value = serde_json::from_str(GOOD).unwrap();
        for (pointer, value) in [
            (
                "/github/installations",
                serde_json::json!({"ghs_pasted/secret": 7}),
            ),
            ("/daily_floors", serde_json::json!({"ghs_pasted/secret": 0})),
            // A gate repo with no installation, or a bad required check, names no repo.
            ("/gate", gate(serde_json::json!({"ghs_pasted/secret": {}}))),
            ("/gate", gate(serde_json::json!({"x/ghs_pasted": {}}))),
            (
                "/gate",
                gate(serde_json::json!({"o/ghs_pasted": {"required_checks": [" "]}})),
            ),
            ("/gate", gate(serde_json::json!({"o/GHS_pasted": {}}))),
            (
                "/gate",
                gate(serde_json::json!({"o/ghs_pasted": {"required_checks": ["loop/gate"]}})),
            ),
        ] {
            let mut config = good.clone();
            if pointer == "/gate" {
                config["gate"] = serde_json::Value::Null;
            }
            *config.pointer_mut(pointer).unwrap() = value;
            let parsed: Config = serde_json::from_value(config).unwrap();
            let why = parsed.check().unwrap_err();
            assert!(!why.contains("pasted"), "{why}");
        }
    }

    #[test]
    fn reads_a_token_without_saying_it() {
        let dir = temp("token");
        let path = dir.join("token");
        write_private(&path, "abc.def.0123456789\n");
        assert_eq!(read_token(&path).unwrap().expose(), b"abc.def.0123456789");
        write_private(&path, "abc.def\n");
        assert!(read_token(&path).is_err());
        write_private(&path, "abc def secretpart\n");
        let err = read_token(&path).unwrap_err();
        assert!(!err.contains("secretpart"), "{err}");
        write_private(&path, "");
        assert!(read_token(&path).is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o604)).unwrap();
        assert!(read_private(&path).unwrap_err().contains("lets others in"));
        std::os::unix::fs::symlink(&path, dir.join("link")).unwrap();
        assert!(read_private(&dir.join("link")).is_err());
    }

    #[test]
    fn reads_a_private_file_only_in_a_folder_of_the_wardens() {
        let dir = temp("folder");
        let inner = dir.join("inner");
        std::fs::create_dir(&inner).unwrap();
        std::fs::set_permissions(&inner, std::fs::Permissions::from_mode(0o700)).unwrap();
        write_private(&inner.join("token"), "abc.def.0123456789\n");
        assert!(read_private(&inner.join("token")).is_ok());
        // Not through a linked folder, which could be pointed elsewhere between check and read.
        std::os::unix::fs::symlink(&inner, dir.join("linked")).unwrap();
        assert!(read_private(&dir.join("linked").join("token")).is_err());
        // Not in a folder others may write, where the file could be swapped.
        std::fs::set_permissions(&inner, std::fs::Permissions::from_mode(0o770)).unwrap();
        let why = read_private(&inner.join("token")).unwrap_err();
        assert!(why.contains("lets others in"), "{why}");
        // Nor anything owned by another user: the root folder isn't this user's.
        // SAFETY: geteuid has no preconditions.
        if unsafe { libc::geteuid() } != 0 {
            let root = std::fs::metadata("/").unwrap();
            let why = owned_and_private(&root, 0o022).unwrap_err();
            assert!(why.contains("not owned"), "{why}");
        }
    }
}
