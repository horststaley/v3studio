//! The proxy's config: which allowlist each project's boxes get, and what each allows.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::Read;
use std::net::IpAddr;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;

use crate::addr;
use crate::secret::{Secret, wipe};

const MAX_CONFIG: u64 = 1024 * 1024;
const MAX_CREDENTIAL: u64 = 8 * 1024;

/// The reserved domain a box names a route by: `http://<route>.loop.internal/…` through the proxy.
pub const ROUTE_DOMAIN: &str = ".loop.internal";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigFile {
    /// The uids that may ask for a box's socket and connect to one: the agents' user.
    pub callers: Vec<u32>,
    pub warden_socket: PathBuf,
    /// Where the control socket and each box's socket are made.
    pub run_dir: PathBuf,
    /// The log of every host each session reaches or is refused.
    pub log: PathBuf,
    /// Each project's allowlist, by its repo (`owner/name`), as the warden's tickets name it.
    pub projects: BTreeMap<String, String>,
    #[serde(default)]
    pub routes: BTreeMap<String, RouteFile>,
    pub allowlists: BTreeMap<String, AllowlistFile>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RouteFile {
    /// `https://host[:port][/path]`, or `http://` to this machine's loopback address.
    pub upstream: String,
    pub credential: Option<CredentialFile>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CredentialFile {
    /// The header the proxy sets, such as `x-api-key` or `authorization`.
    pub header: String,
    /// Put before the file's contents, such as `Bearer `.
    #[serde(default)]
    pub prefix: String,
    /// A file only the proxy's user can read, holding the credential.
    pub file: PathBuf,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AllowlistFile {
    /// Hosts a box may open a tunnel to: `name`, `name:port` (443 if not given), or `*.name` for
    /// any name under it.
    #[serde(default)]
    pub hosts: Vec<String>,
    /// Routes, by name, that the box may use.
    #[serde(default)]
    pub routes: Vec<String>,
    /// V3 Studio's MCP endpoint on this machine, `http://127.0.0.1:PORT/PATH`.
    pub studio_mcp: Option<String>,
}

/// What the proxy runs by: the config checked, and every credential read.
#[derive(Debug)]
pub struct Config {
    pub callers: BTreeSet<u32>,
    pub warden_socket: PathBuf,
    pub run_dir: PathBuf,
    pub log: PathBuf,
    projects: BTreeMap<String, Arc<Allowlist>>,
}

#[derive(Debug)]
pub struct Allowlist {
    pub name: String,
    pub hosts: Vec<HostRule>,
    pub routes: BTreeMap<String, Arc<Route>>,
    pub mcp: Option<Mcp>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostRule {
    Exact(String, u16),
    /// Any name under the domain (not the domain itself), on the port.
    Under(String, u16),
}

#[derive(Debug)]
pub struct Route {
    pub name: String,
    pub upstream: Upstream,
    pub credential: Option<Credential>,
}

#[derive(Debug)]
pub struct Credential {
    /// Lowercase.
    pub header: String,
    /// The prefix and the credential: the header's whole value.
    pub value: Secret,
    /// Where the credential starts in `value`, after the prefix.
    pub start: usize,
}

impl Credential {
    /// The credential alone, without its prefix.
    pub fn secret(&self) -> &[u8] {
        &self.value.expose()[self.start..]
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Upstream {
    pub tls: bool,
    pub host: UpstreamHost,
    pub port: u16,
    /// Empty, or starting with `/` and not ending with one.
    pub base_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpstreamHost {
    /// Resolved at each request, and reached only on public addresses.
    Name(String),
    /// This machine's loopback address, named as such in the config.
    Loopback(IpAddr),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mcp {
    pub ip: IpAddr,
    pub port: u16,
    /// The path a request's must be, or start with followed by `/` or `?`.
    pub path: String,
}

impl Config {
    /// The allowlist of the project whose repo is `repo`, in any case.
    pub fn allowlist(&self, repo: &str) -> Option<Arc<Allowlist>> {
        self.projects.get(&repo.to_ascii_lowercase()).cloned()
    }

    /// Reads the config, a file only the proxy's user may read, and each credential it names.
    pub fn load(path: &Path) -> Result<Config, String> {
        let euid = unsafe { libc::geteuid() };
        let mut text = read_private(path, euid, MAX_CONFIG)?;
        let parsed = serde_json::from_slice::<ConfigFile>(&text).map_err(|e| {
            format!(
                "{} doesn't parse at line {} column {}",
                path.display(),
                e.line(),
                e.column()
            )
        });
        wipe(&mut text);
        Config::build(parsed?, |file| read_private(file, euid, MAX_CREDENTIAL))
    }

    /// Checks `file` and reads each credential with `read`.
    pub fn build(
        file: ConfigFile,
        read: impl Fn(&Path) -> Result<Vec<u8>, String>,
    ) -> Result<Config, String> {
        for (field, path) in [
            ("warden_socket", &file.warden_socket),
            ("run_dir", &file.run_dir),
            ("log", &file.log),
        ] {
            if !path.is_absolute() || path.to_str().is_none() {
                return Err(format!("{field} must be an absolute path"));
            }
        }
        if file.callers.is_empty() || file.callers.contains(&0) {
            return Err("callers must name the agents' uid, and not root's".into());
        }
        let mut routes = BTreeMap::new();
        for (name, route) in file.routes {
            route_name(&name).map_err(|e| format!("routes: {e}"))?;
            let upstream =
                upstream(&route.upstream).map_err(|e| format!("routes.{name}.upstream: {e}"))?;
            let credential = match route.credential {
                None => None,
                Some(c) => Some(
                    credential(c, &read).map_err(|e| format!("routes.{name}.credential: {e}"))?,
                ),
            };
            if credential.is_some()
                && !upstream.tls
                && !matches!(upstream.host, UpstreamHost::Loopback(_))
            {
                return Err(format!("routes.{name}: a credential goes only over https"));
            }
            routes.insert(
                name.clone(),
                Arc::new(Route {
                    name,
                    upstream,
                    credential,
                }),
            );
        }
        let mut allowlists = BTreeMap::new();
        for (name, list) in file.allowlists {
            route_name(&name).map_err(|e| format!("allowlists: {e}"))?;
            let mut hosts = Vec::new();
            for rule in &list.hosts {
                hosts.push(host_rule(rule).map_err(|e| format!("allowlists.{name}.hosts: {e}"))?);
            }
            let mut chosen = BTreeMap::new();
            for route in &list.routes {
                let found = routes
                    .get(route)
                    .ok_or_else(|| format!("allowlists.{name}.routes names no route {route:?}"))?;
                chosen.insert(route.clone(), Arc::clone(found));
            }
            let mcp = match &list.studio_mcp {
                None => None,
                Some(url) => {
                    Some(mcp(url).map_err(|e| format!("allowlists.{name}.studio_mcp: {e}"))?)
                }
            };
            allowlists.insert(
                name.clone(),
                Arc::new(Allowlist {
                    name,
                    hosts,
                    routes: chosen,
                    mcp,
                }),
            );
        }
        let mut projects = BTreeMap::new();
        for (repo, list) in file.projects {
            repo_name(&repo).map_err(|e| format!("projects: {e}"))?;
            let found = allowlists
                .get(&list)
                .ok_or_else(|| format!("projects.{repo} names no allowlist {list:?}"))?;
            if projects
                .insert(repo.to_ascii_lowercase(), Arc::clone(found))
                .is_some()
            {
                return Err(format!("projects names {repo} twice"));
            }
        }
        Ok(Config {
            callers: file.callers.into_iter().collect(),
            warden_socket: file.warden_socket,
            run_dir: file.run_dir,
            log: file.log,
            projects,
        })
    }
}

impl Allowlist {
    /// Whether a tunnel to `host:port` is allowed. `host` is as `addr::host_name` gives it.
    pub fn allows_host(&self, host: &str, port: u16) -> bool {
        self.hosts.iter().any(|rule| match rule {
            HostRule::Exact(name, p) => *p == port && name == host,
            HostRule::Under(domain, p) => {
                *p == port
                    && host.len() > domain.len() + 1
                    && host.ends_with(domain.as_str())
                    && host.as_bytes()[host.len() - domain.len() - 1] == b'.'
            }
        })
    }
}

impl Mcp {
    /// Whether a request for `path` on this endpoint is for the MCP endpoint itself.
    pub fn allows_path(&self, path: &str) -> bool {
        match path.strip_prefix(self.path.as_str()) {
            Some(rest) => rest.is_empty() || rest.starts_with('/') || rest.starts_with('?'),
            None => false,
        }
    }
}

/// Route and allowlist names: lowercase letters, digits and `-`, 1 to 32.
pub fn route_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 32
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        || name.starts_with('-')
        || name.ends_with('-')
    {
        return Err(format!(
            "{name:?} isn't a name of lowercase letters, digits and -, 1 to 32 long"
        ));
    }
    Ok(())
}

fn repo_name(repo: &str) -> Result<(), String> {
    let ok = |part: &str| {
        !part.is_empty()
            && part.len() <= 100
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
            && part != "."
            && part != ".."
    };
    match repo.split_once('/') {
        Some((owner, name)) if ok(owner) && ok(name) => Ok(()),
        _ => Err(format!("{repo:?} isn't owner/name")),
    }
}

fn host_rule(rule: &str) -> Result<HostRule, String> {
    let (under, rest) = match rule.strip_prefix("*.") {
        Some(rest) => (true, rest),
        None => (false, rule),
    };
    let (host, port) = addr::authority(rest, 443).map_err(|e| format!("{rule:?}: {e}"))?;
    if host.ends_with(ROUTE_DOMAIN) || *host == ROUTE_DOMAIN[1..] {
        return Err(format!("{rule:?} is in the routes' own domain"));
    }
    if under && !host.contains('.') {
        return Err(format!("{rule:?} would allow a whole top-level domain"));
    }
    Ok(if under {
        HostRule::Under(host, port)
    } else {
        HostRule::Exact(host, port)
    })
}

fn split_url(url: &str) -> Result<(bool, &str, &str), String> {
    let (tls, rest) = if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else {
        return Err("must start with https:// or http://".into());
    };
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if !path.bytes().all(|b| b.is_ascii_graphic()) || path.contains(['?', '#', '%', '\\']) {
        return Err("its path may hold no query, fragment, escape or space".into());
    }
    if path.split('/').any(|seg| seg == "." || seg == "..") {
        return Err("its path may hold no . or .. segment".into());
    }
    Ok((tls, authority, path.trim_end_matches('/')))
}

/// A loopback address and port as `127.0.0.1:PORT` or `[::1]:PORT`.
fn loopback(authority: &str) -> Option<Result<(IpAddr, u16), String>> {
    let (ip, port) = if let Some(rest) = authority.strip_prefix('[') {
        let (ip, port) = rest.split_once("]:")?;
        (ip, port)
    } else {
        let (ip, port) = authority.rsplit_once(':')?;
        if ip.parse::<IpAddr>().is_err() {
            return None;
        }
        (ip, port)
    };
    let ip: IpAddr = match ip.parse() {
        Ok(ip) => ip,
        Err(_) => return None,
    };
    Some(if !ip.is_loopback() {
        Err("an address must be this machine's loopback; name any other host".into())
    } else {
        match port.parse::<u16>() {
            Ok(p) if p > 0 && port.bytes().all(|b| b.is_ascii_digit()) => Ok((ip, p)),
            _ => Err("a port is a number from 1 to 65535".into()),
        }
    })
}

fn upstream(url: &str) -> Result<Upstream, String> {
    let (tls, authority, path) = split_url(url)?;
    if let Some(found) = loopback(authority) {
        let (ip, port) = found?;
        if tls {
            // A certificate names a host; the proxy checks it against the name it dialled.
            return Err("https:// needs a host name; this machine's loopback takes http://".into());
        }
        return Ok(Upstream {
            tls,
            host: UpstreamHost::Loopback(ip),
            port,
            base_path: path.to_owned(),
        });
    }
    if !tls {
        return Err("http:// is only for this machine's loopback address".into());
    }
    let (host, port) = addr::authority(authority, 443)?;
    Ok(Upstream {
        tls,
        host: UpstreamHost::Name(host),
        port,
        base_path: path.to_owned(),
    })
}

fn mcp(url: &str) -> Result<Mcp, String> {
    let (tls, authority, path) = split_url(url)?;
    if tls {
        return Err("V3 Studio's MCP endpoint is http:// on this machine".into());
    }
    let (ip, port) = loopback(authority).unwrap_or_else(|| {
        Err("V3 Studio's MCP endpoint is this machine's loopback address".into())
    })?;
    if path.is_empty() {
        return Err("name the MCP endpoint's path, not all of V3 Studio".into());
    }
    Ok(Mcp {
        ip,
        port,
        path: path.to_owned(),
    })
}

/// Headers the proxy sets or reads itself, which no credential may name.
const OWN_HEADERS: [&str; 12] = [
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
    "te",
    "trailer",
    "upgrade",
    "keep-alive",
    "proxy-authorization",
    "proxy-connection",
    "accept-encoding",
    "expect",
];

fn credential(
    c: CredentialFile,
    read: &impl Fn(&Path) -> Result<Vec<u8>, String>,
) -> Result<Credential, String> {
    let header = c.header.to_ascii_lowercase();
    if header.is_empty()
        || header.len() > 64
        || !header
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err("header must be a header name of letters, digits and -".into());
    }
    if OWN_HEADERS.contains(&header.as_str()) {
        return Err(format!("the proxy sets {header} itself"));
    }
    if c.prefix.len() > 64 || !c.prefix.bytes().all(|b| (0x20..0x7f).contains(&b)) {
        return Err("prefix must be printable ASCII, 64 at most".into());
    }
    if !c.file.is_absolute() {
        return Err("file must be an absolute path".into());
    }
    let mut bytes = read(&c.file)?;
    let mut end = bytes.len();
    if bytes[..end].ends_with(b"\n") {
        end -= 1;
        if bytes[..end].ends_with(b"\r") {
            end -= 1;
        }
    }
    let ok = (8..=MAX_CREDENTIAL as usize).contains(&end)
        && bytes[..end].iter().all(|b| (0x21..0x7f).contains(b));
    if !ok {
        wipe(&mut bytes);
        return Err(format!(
            "{} must hold one line of 8 or more printable characters, no spaces",
            c.file.display()
        ));
    }
    let mut value = Vec::with_capacity(c.prefix.len() + end);
    value.extend_from_slice(c.prefix.as_bytes());
    value.extend_from_slice(&bytes[..end]);
    wipe(&mut bytes);
    Ok(Credential {
        header,
        value: Secret::new(value),
        start: c.prefix.len(),
    })
}

/// Reads a regular file, not a link, owned by `owner` and closed to everyone else, in a folder
/// owned by `owner` or root that no one else may write. Its errors name the file, never its text.
pub fn read_private(path: &Path, owner: u32, max: u64) -> Result<Vec<u8>, String> {
    let dir = path
        .parent()
        .ok_or_else(|| format!("{} has no folder", path.display()))?;
    let dir_meta = std::fs::metadata(dir)
        .map_err(|e| format!("can't read {}: {}", dir.display(), e.kind()))?;
    if (dir_meta.uid() != owner && dir_meta.uid() != 0) || dir_meta.mode() & 0o022 != 0 {
        return Err(format!(
            "{} must be owned by uid {owner} or root, and writable by no one else",
            dir.display()
        ));
    }
    let mut file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .map_err(|e| format!("can't open {}: {}", path.display(), e.kind()))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("can't read {}: {}", path.display(), e.kind()))?;
    if !meta.is_file() {
        return Err(format!("{} isn't a regular file", path.display()));
    }
    if meta.uid() != owner || meta.mode() & 0o077 != 0 {
        return Err(format!(
            "{} must be owned by uid {owner} with mode 0600 or narrower",
            path.display()
        ));
    }
    if meta.len() > max {
        return Err(format!("{} is over {max} bytes", path.display()));
    }
    let mut bytes = Vec::with_capacity(max as usize + 1);
    (&mut file)
        .take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("can't read {}: {}", path.display(), e.kind()))?;
    if bytes.len() as u64 > max {
        wipe(&mut bytes);
        return Err(format!("{} is over {max} bytes", path.display()));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn example() -> ConfigFile {
        serde_json::from_str(include_str!("../config.example.json")).unwrap()
    }

    fn fake_read(_: &Path) -> Result<Vec<u8>, String> {
        Ok(b"sk-test-0123456789\n".to_vec())
    }

    #[test]
    fn the_example_is_valid() {
        let config = Config::build(example(), fake_read).unwrap();
        let list = config.allowlist("Owner/Repo").unwrap();
        assert!(list.allows_host("github.com", 443));
        assert!(!list.allows_host("github.com", 22));
        assert!(list.allows_host("objects.githubusercontent.com", 443));
        assert!(!list.allows_host("githubusercontent.com", 443));
        assert!(!list.allows_host("evilgithubusercontent.com", 443));
        assert!(!list.allows_host("example.com", 443));
        let route = &list.routes["anthropic"];
        let credential = route.credential.as_ref().unwrap();
        assert_eq!(credential.value.expose(), b"sk-test-0123456789");
        assert!(list.mcp.as_ref().unwrap().allows_path("/mcp"));
        assert!(list.mcp.as_ref().unwrap().allows_path("/mcp?x=1"));
        assert!(!list.mcp.as_ref().unwrap().allows_path("/mcpx"));
        assert!(!list.mcp.as_ref().unwrap().allows_path("/api/auth"));
        assert!(config.allowlist("other/repo").is_none());
        // Nothing of the credential is in the config's Debug.
        assert!(!format!("{config:?}").contains("0123456789"));
    }

    #[test]
    fn refuses_what_would_widen_an_allowlist() {
        let text = include_str!("../config.example.json");
        let bad = [
            (r#""github.com","#, r#""*.com","#),
            (r#""github.com","#, r#""127.0.0.1","#),
            (r#""github.com","#, r#""[::1]:443","#),
            (r#""github.com","#, r#""x.loop.internal","#),
            (
                r#""https://api.anthropic.com""#,
                r#""http://api.anthropic.com""#,
            ),
            (r#""https://api.anthropic.com""#, r#""http://10.0.0.1:80""#),
            (
                r#""https://api.anthropic.com""#,
                r#""https://127.0.0.1:8443""#,
            ),
            (
                r#""https://api.anthropic.com""#,
                r#""https://api.anthropic.com/../x""#,
            ),
            (
                r#""http://127.0.0.1:3773/mcp""#,
                r#""http://127.0.0.1:3773""#,
            ),
            (
                r#""http://127.0.0.1:3773/mcp""#,
                r#""http://studio.example:3773/mcp""#,
            ),
            (r#""header": "x-api-key""#, r#""header": "host""#),
            (r#""header": "x-api-key""#, r#""header": "x-api-key\r\nx""#),
            (r#""routes": ["anthropic""#, r#""routes": ["nope""#),
        ];
        for (from, to) in bad {
            assert!(text.contains(from), "{from}");
            let file: Result<ConfigFile, _> = serde_json::from_str(&text.replacen(from, to, 1));
            if let Ok(file) = file {
                assert!(Config::build(file, fake_read).is_err(), "{to} was taken");
            }
        }
    }

    #[test]
    fn refuses_a_credential_that_could_break_a_header() {
        for bad in [
            &b"short"[..],
            b"has a space in it",
            b"line\r\nx-evil: 1",
            b"\xff\xfe-0123456789",
        ] {
            let result = Config::build(example(), |_| Ok(bad.to_vec()));
            let err = result.unwrap_err();
            assert!(!err.contains("evil") && !err.contains("space in"), "{err}");
        }
    }
}
