//! The box's config: `config.json` beside the installed binary, root's like the binary.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::names;

const MAX_CONFIG: u64 = 256 * 1024;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// The agents' user, whose rootless podman runs every box.
    pub agent_user: String,
    /// The one user boxes serve: the owner, who runs V3 Studio. The inner half refuses any other
    /// caller.
    pub owner_uid: u32,
    pub warden_socket: PathBuf,
    /// The egress proxy's control socket. A box's own socket is the one beside it that the proxy
    /// names for the box's ticket.
    pub proxy_socket: PathBuf,
    pub sudo: PathBuf,
    pub podman: PathBuf,
    #[serde(default)]
    pub limits: Limits,
    /// The folder `home.sh` makes the dispatchers' homes in. With none, a dispatcher's home is
    /// empty in each box, as every other role's is.
    #[serde(default)]
    pub homes: Option<PathBuf>,
    pub providers: BTreeMap<String, Provider>,
    pub projects: Vec<Project>,
    /// Images that are loaded here and that no project has yet, by a name to pick them by.
    /// Nothing starts a box from one: `v3studio-project add` copies its images to a project's.
    #[serde(default)]
    pub workspaces: Vec<Workspace>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Limits {
    pub memory_mib: u64,
    pub pids: u32,
    /// After this long the container is stopped, whatever it is doing.
    pub time_limit_secs: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            memory_mib: 16 * 1024,
            pids: 4096,
            time_limit_secs: 4 * 60 * 60,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Provider {
    /// What a session that isn't a workflow step runs, on the host, as the caller.
    pub host_program: PathBuf,
    /// The provider's program inside the project's image.
    pub box_program: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Project {
    /// The folder V3 Studio makes this project's worktrees in. A box's checkout appears at one
    /// of its children's paths, in place of that worktree.
    pub worktrees: PathBuf,
    /// The project's main checkout, whose `.git` every worktree of it shares. A box sees its
    /// objects, read-only, and nothing else of it.
    pub checkout: PathBuf,
    /// The GitHub repo the project pushes to, `owner/name`, which credentials are asked for.
    pub repo: String,
    /// The image for each role a step may have, each pinned by digest. A step whose role has
    /// no image here starts no box.
    pub images: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Workspace {
    pub name: String,
    /// As a project's.
    pub images: BTreeMap<String, String>,
}

/// The roles V3 Studio gives a workflow step, in `T3CODE_WORKFLOW_ROLE`.
pub const ROLES: [&str; 4] = ["builder", "reviewer", "dispatch", "dispatcher"];

impl Project {
    /// The objects a box's checkout borrows.
    pub fn objects(&self) -> PathBuf {
        self.checkout.join(".git/objects")
    }

    /// The home its dispatcher keeps between boxes, under `homes`.
    pub fn home(&self, homes: &Path) -> PathBuf {
        homes.join(&self.repo).join("home")
    }

    /// The image for `role`, or why there is none.
    pub fn image_for(&self, role: &str) -> Result<&str, String> {
        names::role(role)?;
        self.images.get(role).map(String::as_str).ok_or_else(|| {
            format!(
                "the project {} names no image for the role {role:?}, so its steps start no box",
                self.repo
            )
        })
    }
}

impl Config {
    /// Reads `config.json` beside the running binary. It must be a regular file owned by the
    /// binary's owner, in a folder owned by them, neither writable by anyone else.
    pub fn load_beside_binary() -> Result<(Config, PathBuf), String> {
        let exe = std::fs::read_link("/proc/self/exe")
            .map_err(|e| format!("can't find the running binary: {e}"))?;
        let dir = exe
            .parent()
            .ok_or("the running binary has no folder")?
            .to_path_buf();
        let owner = std::fs::metadata(&exe)
            .map_err(|e| format!("can't read {}: {e}", exe.display()))?
            .uid();
        private_to(&dir, owner)?;
        let config = Config::load(&dir.join("config.json"), owner)?;
        Ok((config, exe))
    }

    pub fn load(path: &Path, owner: u32) -> Result<Config, String> {
        let mut file = File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
            .map_err(|e| format!("can't open {}: {e}", path.display()))?;
        let meta = file
            .metadata()
            .map_err(|e| format!("can't read {}: {e}", path.display()))?;
        if !meta.is_file() {
            return Err(format!("{} isn't a regular file", path.display()));
        }
        if meta.uid() != owner || meta.mode() & 0o022 != 0 {
            return Err(format!(
                "{} must be owned by uid {owner} and writable by no one else",
                path.display()
            ));
        }
        if meta.len() > MAX_CONFIG {
            return Err(format!("{} is over {MAX_CONFIG} bytes", path.display()));
        }
        let mut text = String::new();
        file.read_to_string(&mut text)
            .map_err(|e| format!("can't read {}: {e}", path.display()))?;
        let config: Config = serde_json::from_str(&text).map_err(|e| {
            format!(
                "{} doesn't parse at line {} column {}",
                path.display(),
                e.line(),
                e.column()
            )
        })?;
        config.validate()?;
        Ok(config)
    }

    pub fn validate(&self) -> Result<(), String> {
        names::user_name(&self.agent_user).map_err(|e| format!("agent_user: {e}"))?;
        if self.owner_uid == 0 {
            return Err("owner_uid must be the owner's uid, not root's".into());
        }
        // It goes into podman's options, as the folder of the box's socket.
        names::box_path(&self.proxy_socket.to_string_lossy())
            .map_err(|e| format!("proxy_socket: {e}"))?;
        for (field, path) in [
            ("warden_socket", &self.warden_socket),
            ("sudo", &self.sudo),
            ("podman", &self.podman),
        ] {
            names::absolute_path(path).map_err(|e| format!("{field}: {e}"))?;
        }
        if let Some(homes) = &self.homes {
            names::box_path(&homes.to_string_lossy()).map_err(|e| format!("homes: {e}"))?;
        }
        let limits = &self.limits;
        if !(256..=1024 * 1024).contains(&limits.memory_mib) {
            return Err("limits.memory_mib must be from 256 to 1048576".into());
        }
        if !(64..=1_000_000).contains(&limits.pids) {
            return Err("limits.pids must be from 64 to 1000000".into());
        }
        if !(1..=7 * 24 * 60 * 60).contains(&limits.time_limit_secs) {
            return Err("limits.time_limit_secs must be from 1 to 604800".into());
        }
        if self.providers.is_empty() {
            return Err("providers names none".into());
        }
        for (name, provider) in &self.providers {
            names::provider(name).map_err(|e| format!("providers: {e}"))?;
            names::absolute_path(&provider.host_program)
                .map_err(|e| format!("providers.{name}.host_program: {e}"))?;
            names::box_path(&provider.box_program)
                .map_err(|e| format!("providers.{name}.box_program: {e}"))?;
        }
        for (i, project) in self.projects.iter().enumerate() {
            names::box_path(&project.worktrees.to_string_lossy())
                .map_err(|e| format!("projects[{i}].worktrees: {e}"))?;
            names::box_path(&project.checkout.to_string_lossy())
                .map_err(|e| format!("projects[{i}].checkout: {e}"))?;
            names::repo(&project.repo).map_err(|e| format!("projects[{i}].repo: {e}"))?;
            check_images(&project.images).map_err(|e| format!("projects[{i}].images{e}"))?;
        }
        let mut taken = BTreeSet::new();
        for (i, workspace) in self.workspaces.iter().enumerate() {
            names::workspace(&workspace.name).map_err(|e| format!("workspaces[{i}].name: {e}"))?;
            if !taken.insert(&workspace.name) {
                return Err(format!("workspaces[{i}].name: another has it"));
            }
            check_images(&workspace.images).map_err(|e| format!("workspaces[{i}].images{e}"))?;
        }
        Ok(())
    }

    /// The project whose worktrees folder holds `worktree` directly.
    pub fn project_of(&self, worktree: &Path) -> Option<&Project> {
        let parent = worktree.parent()?;
        self.projects.iter().find(|p| p.worktrees == parent)
    }
}

fn check_images(images: &BTreeMap<String, String>) -> Result<(), String> {
    for (role, image) in images {
        names::role(role).map_err(|e| format!(": {e}"))?;
        names::image(image).map_err(|e| format!(".{role}: {e}"))?;
    }
    Ok(())
}

/// The folder must be owned by `owner` and writable by no one else.
fn private_to(dir: &Path, owner: u32) -> Result<(), String> {
    let meta = std::fs::metadata(dir).map_err(|e| format!("can't read {}: {e}", dir.display()))?;
    if meta.uid() != owner || meta.mode() & 0o022 != 0 {
        return Err(format!(
            "{} must be owned by uid {owner} and writable by no one else",
            dir.display()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn example() -> Config {
        serde_json::from_str(include_str!("../config.example.json")).unwrap()
    }

    #[test]
    fn the_example_is_valid_and_takes_the_ticket_s_limits() {
        let config = example();
        config.validate().unwrap();
        assert_eq!(config.limits.memory_mib, 16 * 1024);
        assert_eq!(config.limits.pids, 4096);
    }

    #[test]
    fn refuses_what_could_reach_podman_s_options() {
        let bad = [
            ("@sha256:", ":latest@sha256:"),
            (
                r#""box_program": "/usr/local/bin/claude""#,
                r#""box_program": "claude""#,
            ),
            (
                r#""box_program": "/usr/local/bin/claude""#,
                r#""box_program": "/bin/a,b""#,
            ),
            (r#""repo": "horststaley/v3studio""#, r#""repo": "a/b/c""#),
            (r#""agent_user": "loop-agent""#, r#""agent_user": "root""#),
            (r#""owner_uid": 1000"#, r#""owner_uid": 0"#),
            (r#""sudo": "/usr/bin/sudo""#, r#""sudo": "sudo""#),
            (r#""builder": "#, r#""root": "#),
            (r#""builder": "#, r#""": "#),
            (
                r#""checkout": "/home/OWNER/v3studio""#,
                r#""checkout": "/home/OWNER/v3,studio""#,
            ),
            (
                r#""proxy_socket": "/run/loop-proxy/control.sock""#,
                r#""proxy_socket": "/run/loop-proxy,x/control.sock""#,
            ),
        ];
        for (from, to) in bad {
            let text = include_str!("../config.example.json");
            assert!(text.contains(from), "{from}");
            let config: Result<Config, _> = serde_json::from_str(&text.replacen(from, to, 1));
            if let Ok(config) = config {
                assert!(config.validate().is_err(), "{to} was taken");
            }
        }
    }

    #[test]
    fn a_dispatcher_s_home_is_its_project_s_own() {
        let with = |homes: &str| -> Config {
            let text = include_str!("../config.example.json");
            serde_json::from_str(&text.replacen('{', &format!("{{\"homes\": {homes},"), 1)).unwrap()
        };
        assert_eq!(example().homes, None);
        assert_eq!(with("null").homes, None);
        let mut config = with(r#""/var/lib/loop-homes""#);
        config.validate().unwrap();
        let homes = config.homes.clone().unwrap();
        let project = &mut config.projects[0];
        for (repo, home) in [
            ("a/b", "/var/lib/loop-homes/a/b/home"),
            ("A/b", "/var/lib/loop-homes/A/b/home"),
            ("a.b/c-d.e", "/var/lib/loop-homes/a.b/c-d.e/home"),
        ] {
            project.repo = repo.into();
            assert_eq!(project.home(&homes), Path::new(home));
        }
        for bad in [
            "homes", "/h,x", "/h:x", "/h x", "/h/../x", "/h/-x", "/h/", "",
        ] {
            assert!(
                with(&format!("{bad:?}")).validate().is_err(),
                "{bad:?} was taken"
            );
        }
    }

    #[test]
    fn names_only_providers_the_launcher_can_box() {
        let text = include_str!("../config.example.json");
        for name in ["opencode", "claude-2", "cursor"] {
            let config: Config = serde_json::from_str(&text.replacen(
                r#""codex": {"#,
                &format!(r#""{name}": {{"#),
                1,
            ))
            .unwrap();
            assert!(config.validate().is_err(), "{name} was taken");
        }
    }

    #[test]
    fn a_named_workspace_is_one_a_project_could_have() {
        let with = |workspaces: &str| {
            let text = include_str!("../config.example.json").replacen(
                r#""projects": ["#,
                &format!(r#""workspaces": {workspaces}, "projects": ["#),
                1,
            );
            serde_json::from_str::<Config>(&text)
                .map_err(|e| e.to_string())
                .and_then(|config| config.validate())
        };
        let image = format!("localhost/box@sha256:{}", "2".repeat(64));
        let one =
            |name: &str| format!(r#"{{"name": "{name}", "images": {{"builder": "{image}"}}}}"#);
        assert_eq!(with("[]"), Ok(()));
        assert_eq!(
            with(&format!("[{}, {}]", one("c-gtk"), one("node"))),
            Ok(())
        );
        assert!(with(&format!("[{}, {}]", one("node"), one("node"))).is_err());
        for name in ["", "-a", "C", "a/b", "a b", "a_b", &"a".repeat(41)] {
            assert!(with(&format!("[{}]", one(name))).is_err(), "{name:?}");
        }
        for bad in [
            one("a").replace("sha256:2", "sha256:x"),
            one("a").replace("builder", "root"),
            one("a").replace(r#""images""#, r#""network": "host", "images""#),
        ] {
            assert!(with(&format!("[{bad}]")).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_config_that_names_no_owner_is_refused() {
        let text = include_str!("../config.example.json").replacen(r#""owner_uid": 1000,"#, "", 1);
        assert!(serde_json::from_str::<Config>(&text).is_err());
    }

    #[test]
    fn refuses_unknown_fields() {
        // A box has no network until the egress proxy: no config can give it one.
        for field in [r#""privileged":true"#, r#""network":"host""#] {
            let text =
                include_str!("../config.example.json").replacen('{', &format!("{{{field},"), 1);
            assert!(serde_json::from_str::<Config>(&text).is_err(), "{field}");
        }
    }

    #[test]
    fn a_role_with_no_image_has_none() {
        let config = example();
        let project = &config.projects[0];
        assert!(project.image_for("builder").is_ok());
        assert!(project.image_for("reviewer").is_ok());
        assert!(project.image_for("dispatch").is_err());
        assert!(project.image_for("dispatcher").is_err());
        assert!(project.image_for("root").is_err());
        assert!(project.image_for("").is_err());
    }

    #[test]
    fn finds_the_project_by_the_worktree_s_folder() {
        let config = example();
        let root = &config.projects[0].worktrees;
        assert!(config.project_of(&root.join("gen-86")).is_some());
        assert!(config.project_of(root).is_none());
        assert!(config.project_of(&root.join("a/b")).is_none());
    }
}
