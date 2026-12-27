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
use crate::links::Links;
use crate::secret::{Secret, wipe};
use crate::usage::{Api, Metering};

const MAX_CONFIG: u64 = 1024 * 1024;
const MAX_CREDENTIAL: u64 = 8 * 1024;

/// The reserved domain a box names a route by: `http://<route>.loop.internal/…` through the proxy.
pub const ROUTE_DOMAIN: &str = ".loop.internal";
/// The domain of a route's local names, which never names a host on the network.
pub const LOCAL_DOMAIN: &str = ".localhost";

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
    /// Public addresses that lead to this machine or its network and are on no interface of its
    /// own, such as its router's: no dispatcher's tunnel goes to one.
    #[serde(default)]
    pub own_addresses: Vec<IpAddr>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RouteFile {
    /// `https://host[:port][/path]`, or `http://` to this machine's loopback address.
    pub upstream: String,
    pub credential: Option<CredentialFile>,
    /// The proxy adds the box's session's GitHub token, which the warden minted for its step's
    /// role and renews, as on GitHub's routes. The box holds no token.
    #[serde(default)]
    pub session_credential: bool,
    /// In this route's answers, every URL of a route the box's allowlist names is rewritten to
    /// that route's: for an index that names its download host, as crates.io's does.
    #[serde(default)]
    pub rewrite_urls: bool,
    /// Names under `.localhost` the box may name this route by too, for a tool that picks its
    /// host's name itself: gh speaks plain http to a GitHub named `github.localhost`, and to its
    /// API as `api.github.localhost`.
    #[serde(default)]
    pub local_names: Vec<String>,
    /// A model API's route: each request reserves spending with the warden first, and its
    /// answer's usage is charged in place of the reservation.
    pub usage: Option<Metering>,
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
    pub own_addresses: Vec<IpAddr>,
    projects: BTreeMap<String, Arc<Allowlist>>,
}

#[derive(Debug)]
pub struct Allowlist {
    pub routes: BTreeMap<String, Arc<Route>>,
    pub mcp: Option<Mcp>,
}

#[derive(Debug)]
pub struct Route {
    pub name: String,
    pub upstream: Upstream,
    pub credential: Option<Credential>,
    pub session_credential: bool,
    pub rewrite_urls: bool,
    pub local_names: Vec<String>,
    pub usage: Option<Metering>,
}

impl Route {
    /// The URL the box reaches this route at: its first local name's, or `<route>.loop.internal`.
    pub fn url(&self) -> String {
        match self.local_names.first() {
            Some(name) => format!("http://{name}"),
            None => format!("http://{}{ROUTE_DOMAIN}", self.name),
        }
    }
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
        let mut local_names = BTreeSet::new();
        for (name, route) in file.routes {
            route_name(&name).map_err(|e| format!("routes: {e}"))?;
            for local in &route.local_names {
                let ok = addr::host_name(local).is_ok_and(|h| h == *local)
                    && local.len() > LOCAL_DOMAIN.len()
                    && local.ends_with(LOCAL_DOMAIN);
                if !ok {
                    return Err(format!(
                        "routes.{name}.local_names: {local:?} isn't a lowercase name under {LOCAL_DOMAIN}"
                    ));
                }
                if !local_names.insert(local.clone()) {
                    return Err(format!("routes.{name}.local_names names {local} twice"));
                }
            }
            let upstream =
                upstream(&route.upstream).map_err(|e| format!("routes.{name}.upstream: {e}"))?;
            if !upstream.base_path.is_empty() && under(&upstream, &["anthropic.com", "openai.com"])
            {
                return Err(format!(
                    "routes.{name}.upstream: Anthropic's and OpenAI's APIs are at their host's \
                     root, so a route to one names no path"
                ));
            }
            let credential = match route.credential {
                None => None,
                Some(c) => Some(
                    credential(c, &read).map_err(|e| format!("routes.{name}.credential: {e}"))?,
                ),
            };
            if credential.is_some() && route.session_credential {
                return Err(format!(
                    "routes.{name}: a route adds its own credential or the session's, not both"
                ));
            }
            if route.session_credential && !takes_session_credential(&upstream) {
                return Err(format!(
                    "routes.{name}: only a route to GitHub (github.com, api.github.com or a \
                     GHE.com host, over https) or to this machine gets the session's \
                     credential, its GitHub token"
                ));
            }
            if (credential.is_some() || route.session_credential)
                && !upstream.tls
                && !matches!(upstream.host, UpstreamHost::Loopback(_))
            {
                return Err(format!("routes.{name}: a credential goes only over https"));
            }
            if let Some(usage) = &route.usage {
                usage
                    .check()
                    .map_err(|e| format!("routes.{name}.usage: {e}"))?;
                if credential.is_none() || route.rewrite_urls {
                    return Err(format!(
                        "routes.{name}: a model API's route adds its own credential and rewrites \
                         nothing"
                    ));
                }
                model_path_prefix(&upstream, usage.api)
                    .map_err(|e| format!("routes.{name}.upstream: {e}"))?;
            } else if credential.is_some() && model_api(&upstream) {
                return Err(format!(
                    "routes.{name}: a route that adds its credential to a model API needs usage, \
                     so its spending is reserved and counted"
                ));
            }
            routes.insert(
                name.clone(),
                Arc::new(Route {
                    name,
                    upstream,
                    credential,
                    session_credential: route.session_credential,
                    rewrite_urls: route.rewrite_urls,
                    local_names: route.local_names,
                    usage: route.usage,
                }),
            );
        }
        let mut allowlists = BTreeMap::new();
        for (name, list) in file.allowlists {
            route_name(&name).map_err(|e| format!("allowlists: {e}"))?;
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
                name,
                Arc::new(Allowlist {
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
            own_addresses: file.own_addresses,
            projects,
        })
    }
}

impl Allowlist {
    /// The route a box names by `host`: `<route>.loop.internal`, or one of a route's local names.
    pub fn route_for(&self, host: &str) -> Option<&Arc<Route>> {
        match host.strip_suffix(ROUTE_DOMAIN) {
            Some(name) => self.routes.get(name),
            None => self
                .routes
                .values()
                .find(|route| route.local_names.iter().any(|n| n == host)),
        }
    }

    /// Each route's upstream URL and the route's own, to rewrite one to the other in answers.
    pub fn links(&self) -> Links {
        Links::new(self.routes.values().flat_map(|route| {
            let to = route.url().into_bytes();
            route
                .upstream
                .urls()
                .into_iter()
                .map(move |from| (from.into_bytes(), to.clone()))
        }))
    }
}

/// Whether a route to `upstream` may get the session's GitHub token, which the warden minted:
/// only GitHub itself, over https, or a stand-in for it on this machine's loopback, as a route's
/// own credential may go.
fn takes_session_credential(upstream: &Upstream) -> bool {
    let host = match &upstream.host {
        UpstreamHost::Loopback(_) => return true,
        UpstreamHost::Name(host) => host,
    };
    let ghe = host
        .strip_suffix(".ghe.com")
        .map(|name| name.strip_prefix("api.").unwrap_or(name))
        .is_some_and(|name| !name.is_empty() && !name.contains('.'));
    upstream.tls && (host == "github.com" || host == "api.github.com" || ghe)
}

/// Whether `upstream` is a model provider's, whose requests cost money: a host of Anthropic's,
/// OpenAI's or Fireworks'.
fn model_api(upstream: &Upstream) -> bool {
    under(upstream, &["anthropic.com", "openai.com", "fireworks.ai"])
}

/// Whether `upstream` names one of `domains`, or a host under one.
fn under(upstream: &Upstream, domains: &[&str]) -> bool {
    let UpstreamHost::Name(host) = &upstream.host else {
        return false;
    };
    domains
        .iter()
        .any(|domain| host == domain || host.ends_with(&format!(".{domain}")))
}

/// Why a model route's upstream can't have the path it names, if it can't: only an Anthropic
/// API served under a fixed prefix of plain segments (Fireworks' `/inference`) has one.
fn model_path_prefix(upstream: &Upstream, api: Api) -> Result<(), String> {
    if upstream.base_path.is_empty() {
        return Ok(());
    }
    if api != Api::Anthropic {
        return Err(
            "a model API's route names its host alone, with no path, but for an Anthropic \
             API served under a prefix"
                .into(),
        );
    }
    let plain = upstream.base_path[1..].split('/').all(|seg| {
        !seg.is_empty()
            && seg != "."
            && seg != ".."
            && seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    });
    if !plain {
        return Err(
            "a model API's path prefix is segments of letters, digits, '.', '_' and '-'".into(),
        );
    }
    Ok(())
}

impl Upstream {
    /// Its host, with the port unless it's the scheme's own: the Host header the proxy sends.
    pub fn authority(&self) -> String {
        match (&self.host, self.tls, self.port) {
            (UpstreamHost::Name(n), true, 443) | (UpstreamHost::Name(n), false, 80) => n.clone(),
            (UpstreamHost::Name(n), _, port) => format!("{n}:{port}"),
            (UpstreamHost::Loopback(IpAddr::V4(ip)), _, port) => format!("{ip}:{port}"),
            (UpstreamHost::Loopback(IpAddr::V6(ip)), _, port) => format!("[{ip}]:{port}"),
        }
    }

    /// The URL its answers name it by.
    pub fn url(&self) -> String {
        let scheme = if self.tls { "https" } else { "http" };
        format!("{scheme}://{}{}", self.authority(), self.base_path)
    }

    /// Every URL its answers can name it by: on the scheme's own port, with that port written out
    /// and without.
    pub fn urls(&self) -> Vec<String> {
        let mut urls = vec![self.url()];
        let (scheme, own_port) = if self.tls {
            ("https", 443)
        } else {
            ("http", 80)
        };
        if self.port == own_port {
            let host = match &self.host {
                UpstreamHost::Name(n) => n.clone(),
                UpstreamHost::Loopback(IpAddr::V4(ip)) => ip.to_string(),
                UpstreamHost::Loopback(IpAddr::V6(ip)) => format!("[{ip}]"),
            };
            for url in [
                format!("{scheme}://{host}{}", self.base_path),
                format!("{scheme}://{host}:{}{}", self.port, self.base_path),
            ] {
                if !urls.contains(&url) {
                    urls.push(url);
                }
            }
        }
        urls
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
    // The box's own names for routes, never a host on the network.
    if host == "localhost"
        || host.ends_with(LOCAL_DOMAIN)
        || host.ends_with(ROUTE_DOMAIN)
        || host == ROUTE_DOMAIN[1..]
    {
        return Err(format!("{host} names no host on the network"));
    }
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

    #[test]
    fn gives_the_session_credential_to_github_alone() {
        let to = |url: &str| upstream(url).map(|u| takes_session_credential(&u));
        for url in [
            "https://github.com",
            "https://api.github.com",
            "https://octo.ghe.com",
            "https://api.octo.ghe.com",
        ] {
            assert_eq!(to(url), Ok(true), "{url}");
        }
        for url in [
            "https://registry.npmjs.org",
            "https://github.com.evil.example",
            "https://evilgithub.com",
            "https://x.y.ghe.com",
            "http://github.com",
        ] {
            assert_ne!(to(url), Ok(true), "{url}");
        }
        assert_eq!(to("http://127.0.0.1:8080"), Ok(true));
    }

    fn example() -> ConfigFile {
        serde_json::from_str(include_str!("../config.example.json")).unwrap()
    }

    fn fake_read(_: &Path) -> Result<Vec<u8>, String> {
        Ok(b"sk-test-0123456789\n".to_vec())
    }

    #[test]
    fn own_addresses_are_addresses_alone() {
        let with = |list: &str| {
            let text = include_str!("../config.example.json").replace(
                r#""own_addresses": []"#,
                &format!(r#""own_addresses": {list}"#),
            );
            serde_json::from_str::<ConfigFile>(&text).map(|f| f.own_addresses.len())
        };
        assert_eq!(with(r#"["93.184.216.34", "2606:4700::1"]"#).unwrap(), 2);
        for bad in ["example.com", "93.184.216.0/24", "93.184.216.34:443", ""] {
            assert!(with(&format!(r#"["{bad}"]"#)).is_err(), "{bad}");
        }
        assert!(with("[1]").is_err() && with("null").is_err());
        let absent = include_str!("../config.example.json").replace(r#""own_addresses": [],"#, "");
        assert!(
            serde_json::from_str::<ConfigFile>(&absent)
                .unwrap()
                .own_addresses
                .is_empty()
        );
    }

    #[test]
    fn the_example_is_valid() {
        let config = Config::build(example(), fake_read).unwrap();
        let list = config.allowlist("Owner/Repo").unwrap();
        let github = &list.routes["github"];
        assert!(github.session_credential && github.credential.is_none());
        assert_eq!(github.url(), "http://github.localhost");
        assert_eq!(list.routes["npm"].url(), "http://npm.loop.internal");
        for (host, route) in [
            ("github.loop.internal", Some("github")),
            ("github.localhost", Some("github")),
            ("api.github.localhost", Some("github-api")),
            ("npm.loop.internal", Some("npm")),
            ("nope.loop.internal", None),
            ("other.localhost", None),
            ("github.com", None),
        ] {
            assert_eq!(
                list.route_for(host).map(|r| r.name.as_str()),
                route,
                "{host}"
            );
        }
        assert!(list.routes["crates-index"].rewrite_urls);
        assert!(!list.routes["npm"].rewrite_urls && !list.routes["npm"].session_credential);
        assert_eq!(
            list.links()
                .url(b"https://static.crates.io/crates/a/1.0.0/download"),
            Some(b"http://crates.loop.internal/crates/a/1.0.0/download".to_vec())
        );
        // An answer may write out the scheme's own port.
        assert_eq!(
            list.links().url(b"https://github.com:443/o/r.git"),
            Some(b"http://github.localhost/o/r.git".to_vec())
        );
        assert_eq!(list.links().url(b"https://github.com:8443/o/r.git"), None);
        let route = &list.routes["anthropic"];
        assert_eq!(
            route.usage.as_ref().unwrap().api,
            crate::usage::Api::Anthropic
        );
        assert!(list.routes["openai"].usage.is_some() && list.routes["npm"].usage.is_none());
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
            // Tunnels are gone: an allowlist names routes alone.
            (
                r#""routes": ["anthropic""#,
                r#""hosts": ["github.com"], "routes": ["anthropic""#,
            ),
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
            // A box's own credential goes over https alone, and never beside the route's own.
            (r#""https://github.com""#, r#""http://github.com""#),
            (
                r#""upstream": "https://api.anthropic.com","#,
                r#""upstream": "https://api.anthropic.com", "session_credential": true,"#,
            ),
            // The box's credential is its GitHub token: it goes to GitHub alone.
            (
                r#""upstream": "https://registry.npmjs.org""#,
                r#""upstream": "https://registry.npmjs.org", "session_credential": true"#,
            ),
            (
                r#""https://api.github.com""#,
                r#""https://api.github.com.evil.example""#,
            ),
            (r#""https://api.github.com""#, r#""https://github.example""#),
            (r#""https://api.github.com""#, r#""https://x.y.ghe.com""#),
            (r#""https://api.github.com""#, r#""https://ghe.com""#),
            // A local name is under .localhost alone, and names one route.
            (r#"["github.localhost"]"#, r#"["github.com"]"#),
            (r#"["github.localhost"]"#, r#"["localhost"]"#),
            (r#"["github.localhost"]"#, r#"["GitHub.localhost"]"#),
            (r#"["github.localhost"]"#, r#"["x.loop.internal"]"#),
            (r#"["github.localhost"]"#, r#"["api.github.localhost"]"#),
            // Names, never a pattern of them.
            (r#"["github.localhost"]"#, r#"["*.localhost"]"#),
            (r#"["github.localhost"]"#, r#"["*.github.localhost"]"#),
            // A route's host is a real one, never a name of the box's own.
            (r#""https://github.com""#, r#""https://github.localhost""#),
            (r#""https://github.com""#, r#""https://localhost""#),
            (r#""https://github.com""#, r#""https://npm.loop.internal""#),
            // A model API's route reserves and counts its spending, on the API's own paths.
            (
                r#""https://api.anthropic.com""#,
                r#""https://api.anthropic.com/v1""#,
            ),
            (
                r#""upstream": "https://api.anthropic.com","#,
                r#""upstream": "https://api.anthropic.com", "rewrite_urls": true,"#,
            ),
            (
                r#""reserve_usd_micros": 2000000"#,
                r#""reserve_usd_micros": 0"#,
            ),
            (r#""example-model": {"#, r#""example model": {"#),
            (r#""api": "anthropic""#, r#""api": "other""#),
            (
                r#""upstream": "https://registry.npmjs.org""#,
                r#""upstream": "https://registry.npmjs.org", "usage": {"api": "openai", "reserve_usd_micros": 1, "prices": {}}"#,
            ),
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
    fn a_route_that_adds_its_key_to_a_model_api_must_count_its_spending() {
        let build = |route: &str, upstream: &str, usage: bool| {
            let mut file: serde_json::Value =
                serde_json::from_str(include_str!("../config.example.json")).unwrap();
            file["routes"][route]["upstream"] = upstream.into();
            if !usage {
                file["routes"][route]
                    .as_object_mut()
                    .unwrap()
                    .remove("usage");
            }
            Config::build(serde_json::from_value(file).unwrap(), fake_read)
        };
        for (route, upstream) in [
            ("anthropic", "https://api.anthropic.com"),
            ("openai", "https://api.openai.com"),
            ("openai", "https://eu.api.openai.com"),
            ("anthropic", "https://anthropic.com"),
        ] {
            assert!(build(route, upstream, true).is_ok(), "{upstream}");
            let refused = build(route, upstream, false).unwrap_err();
            assert!(refused.contains("needs usage"), "{upstream}: {refused}");
        }
        // Another host, or a stand-in on this machine, may go unmetered.
        assert!(build("anthropic", "https://api.example.com", false).is_ok());
        assert!(build("anthropic", "http://127.0.0.1:8080", false).is_ok());
        assert!(build("anthropic", "https://notanthropic.com", false).is_ok());
    }

    /// The example with the Fireworks example's route added to its routes and its allowlist, as
    /// the README says to.
    fn with_fireworks() -> serde_json::Value {
        let mut file: serde_json::Value =
            serde_json::from_str(include_str!("../config.example.json")).unwrap();
        let more: serde_json::Value =
            serde_json::from_str(include_str!("../config.fireworks.example.json")).unwrap();
        for (name, route) in more["routes"].as_object().unwrap() {
            file["routes"][name] = route.clone();
            let routes = file["allowlists"]["example"]["routes"]
                .as_array_mut()
                .unwrap();
            routes.push(name.clone().into());
        }
        file
    }

    #[test]
    fn an_anthropic_api_on_another_host_may_sit_under_a_path_prefix() {
        let build = |edit: &dyn Fn(&mut serde_json::Value)| {
            let mut file = with_fireworks();
            edit(&mut file["routes"]["fireworks"]);
            Config::build(serde_json::from_value(file).unwrap(), fake_read)
        };
        let upstream_is =
            |url: &'static str| move |r: &mut serde_json::Value| r["upstream"] = url.into();
        let config = build(&|_| {}).unwrap();
        let list = config.allowlist("owner/repo").unwrap();
        let route = &list.routes["fireworks"];
        assert_eq!(route.upstream.base_path, "/inference");
        assert_eq!(route.url(), "http://fireworks.loop.internal");
        assert_eq!(route.credential.as_ref().unwrap().header, "authorization");
        // An answer naming a URL under the prefix names the route; one outside it, nothing.
        assert_eq!(
            list.links()
                .url(b"https://api.fireworks.ai/inference/v1/models"),
            Some(b"http://fireworks.loop.internal/v1/models".to_vec())
        );
        assert_eq!(
            list.links().url(b"https://api.fireworks.ai/v1/models"),
            None
        );
        for url in [
            "https://api.fireworks.ai/inference/",
            "https://us.api.fireworks.ai/inference",
            "https://api.example.com/a/b-c/v_2.0",
            "http://127.0.0.1:8080/inference",
            "https://api.fireworks.ai",
        ] {
            assert!(build(&upstream_is(url)).is_ok(), "{url}");
        }
        for url in [
            // Anthropic's and OpenAI's own APIs are at their hosts' roots.
            "https://api.anthropic.com/inference",
            "https://anthropic.com/v1",
            "https://eu.api.openai.com/inference",
            // A prefix is plain segments.
            "https://api.fireworks.ai/in~ference",
            "https://api.fireworks.ai/a;b",
            "https://api.fireworks.ai/a//b",
            "https://api.fireworks.ai/a/./b",
            "https://api.fireworks.ai/a/%2e%2e",
            "https://api.fireworks.ai/inference?x=1",
        ] {
            let refused = build(&upstream_is(url));
            assert!(refused.is_err(), "{url} was taken");
        }
        // An OpenAI API's route names its host alone.
        let openai = build(&|r| r["usage"]["api"] = "openai".into()).unwrap_err();
        assert!(openai.contains("no path"), "{openai}");
        assert!(
            build(&|r| {
                r["usage"]["api"] = "openai".into();
                r["upstream"] = "https://api.fireworks.ai".into();
            })
            .is_ok()
        );
        // With a prefix, a model route still adds its own credential, is metered and rewrites
        // nothing; and Fireworks is a model API, whose key goes only on a metered route.
        let unmetered = build(&|r| {
            r.as_object_mut().unwrap().remove("usage");
        })
        .unwrap_err();
        assert!(unmetered.contains("needs usage"), "{unmetered}");
        let keyless = build(&|r| {
            r.as_object_mut().unwrap().remove("credential");
        })
        .unwrap_err();
        assert!(keyless.contains("adds its own credential"), "{keyless}");
        assert!(build(&|r| r["rewrite_urls"] = true.into()).is_err());
        assert!(
            build(&|r| {
                r.as_object_mut().unwrap().remove("usage");
                r["upstream"] = "https://us.api.fireworks.ai/inference".into();
            })
            .unwrap_err()
            .contains("needs usage")
        );
        // A price table names Fireworks' models by their whole names, 64 bytes at most.
        let priced = |name: &str| {
            let name = name.to_owned();
            build(&move |r| {
                r["usage"]["prices"] =
                    serde_json::json!({ name.clone(): {"input": 1, "output": 1} });
            })
        };
        assert!(priced("accounts/fireworks/models/deepseek-v4p1-flash-1214").is_ok());
        assert!(priced(&format!("accounts/fireworks/models/{}", "x".repeat(38))).is_ok());
        assert!(priced(&format!("accounts/fireworks/models/{}", "x".repeat(39))).is_err());
        assert!(priced("accounts/fireworks/models/a b").is_err());
        // Two names the warden would read as one.
        let both = build(&|r| {
            r["usage"]["prices"] =
                serde_json::json!({"a/b": {"input": 1, "output": 1}, "a:b": {"input": 2, "output": 2}});
        })
        .unwrap_err();
        assert!(both.contains("one name to the warden"), "{both}");
    }

    #[test]
    fn a_route_to_anthropic_or_openai_names_no_path() {
        let build = |route: &str, upstream: &str, usage: bool| {
            let mut file: serde_json::Value =
                serde_json::from_str(include_str!("../config.example.json")).unwrap();
            file["routes"][route]["upstream"] = upstream.into();
            if !usage {
                let route = file["routes"][route].as_object_mut().unwrap();
                route.remove("usage");
                route.remove("credential");
            }
            Config::build(serde_json::from_value(file).unwrap(), fake_read)
        };
        for usage in [true, false] {
            for (route, upstream) in [
                ("anthropic", "https://api.anthropic.com/v1"),
                ("anthropic", "https://anthropic.com/inference"),
                ("openai", "https://api.openai.com/v1"),
                ("openai", "https://eu.api.openai.com/x"),
            ] {
                let refused = build(route, upstream, usage).unwrap_err();
                assert!(refused.contains("names no path"), "{upstream}: {refused}");
            }
        }
        // Another host, unmetered, keeps its path as before.
        assert!(build("anthropic", "https://api.example.com/v1", false).is_ok());
        assert!(build("anthropic", "https://notanthropic.com/v1", false).is_ok());
    }

    #[test]
    fn names_an_upstream_by_its_url_and_host_header() {
        let up = |host: UpstreamHost, tls, port, base: &str| Upstream {
            tls,
            host,
            port,
            base_path: base.into(),
        };
        let name = || UpstreamHost::Name("api.example.com".into());
        assert_eq!(up(name(), true, 443, "").authority(), "api.example.com");
        assert_eq!(
            up(name(), true, 8443, "").authority(),
            "api.example.com:8443"
        );
        assert_eq!(
            up(name(), true, 8443, "/v1").url(),
            "https://api.example.com:8443/v1"
        );
        assert_eq!(
            up(name(), true, 443, "/v1").urls(),
            [
                "https://api.example.com/v1",
                "https://api.example.com:443/v1"
            ]
        );
        assert_eq!(
            up(name(), true, 8443, "").urls(),
            ["https://api.example.com:8443"]
        );
        let loopback = |ip: &str| UpstreamHost::Loopback(ip.parse().unwrap());
        assert_eq!(
            up(loopback("127.0.0.1"), false, 8080, "").urls(),
            ["http://127.0.0.1:8080"]
        );
        assert_eq!(
            up(loopback("127.0.0.1"), false, 80, "/v1").urls(),
            ["http://127.0.0.1:80/v1", "http://127.0.0.1/v1"]
        );
        assert_eq!(
            up(loopback("::1"), false, 80, "").urls(),
            ["http://[::1]:80", "http://[::1]"]
        );
        assert_eq!(
            up(name(), false, 80, "").urls(),
            ["http://api.example.com", "http://api.example.com:80"]
        );
        assert_eq!(
            up(loopback("::1"), false, 8080, "").authority(),
            "[::1]:8080"
        );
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
