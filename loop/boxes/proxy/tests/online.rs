//! The box's own tools, with the image's config for each, through the proxy to the real GitHub,
//! npm and crates.io: git clones and fetches, npm installs and cargo fetches over the routes alone, and an
//! https request through the proxy is refused. It reaches the internet, so it runs only where
//! LOOP_PROXY_ONLINE or LOOP_BOX_CI is set (Fork CI's Loop Box job sets LOOP_BOX_CI), and skips
//! otherwise.

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::Arc;
use std::time::Duration;

use loop_proxy::config::{Config, ConfigFile};
use loop_proxy::log::MemoryLog;
use loop_proxy::net::RealNet;
use loop_proxy::proxy::{Proxy, Session, now};
use loop_proxy::secret::Secret;
use loop_proxy::warden::{MemorySites, MemorySpending};

const IMAGE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../image");
const BRIEFS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../workflows/lib/briefs.ts");

fn online() -> bool {
    if std::env::var_os("LOOP_PROXY_ONLINE").is_some() || std::env::var_os("LOOP_BOX_CI").is_some()
    {
        return true;
    }
    eprintln!(
        "skipped: set LOOP_PROXY_ONLINE to reach GitHub, npm and crates.io through the proxy"
    );
    false
}

/// The proxy, as the example config has it, serving connections on a loopback port that stands
/// for the box's socket, for a session that lasts the test.
fn serve() -> (String, Arc<MemoryLog>) {
    let file: ConfigFile = serde_json::from_str(include_str!("../config.example.json")).unwrap();
    let config = Config::build(file, |_: &Path| Ok(b"no-model-credential-here".to_vec())).unwrap();
    let log = Arc::new(MemoryLog::default());
    let proxy = Arc::new(Proxy {
        net: Arc::new(RealNet),
        log: log.clone(),
        spending: Arc::new(MemorySpending::default()),
        sites: Arc::new(MemorySites::default()),
        own_addresses: Vec::new(),
    });
    // The online routes take no GitHub token: git reaches public repos with none, and a token
    // that isn't GitHub's is refused there, so the session's is empty.
    let session = Arc::new(Session::new(
        "run-online".into(),
        "build".into(),
        "owner/repo".into(),
        config.allowlist("owner/repo").unwrap(),
        now() + 1800,
        now() + 1800,
        Secret::new(Vec::new()),
    ));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { return };
            let (proxy, session) = (Arc::clone(&proxy), Arc::clone(&session));
            std::thread::spawn(move || proxy.serve(Box::new(stream), &session));
        }
    });
    (url, log)
}

fn folder(name: &str) -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("online-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// `program` with the box's proxy settings and none of this machine's own.
fn tool(program: impl AsRef<std::ffi::OsStr>, proxy: &str, home: &Path) -> Command {
    let mut command = Command::new(program);
    for name in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "CARGO_HTTP_PROXY",
        "CARGO_REGISTRIES_CRATES_IO_PROTOCOL",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
    ] {
        command.env_remove(name);
    }
    command
        .env("HTTPS_PROXY", proxy)
        .env("HTTP_PROXY", proxy)
        .env("https_proxy", proxy)
        .env("http_proxy", proxy)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", Path::new(IMAGE).join("gitconfig"))
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("NPM_CONFIG_GLOBALCONFIG", Path::new(IMAGE).join("npmrc"))
        .env("NPM_CONFIG_USERCONFIG", home.join("npmrc"))
        .env("npm_config_cache", home.join("npm-cache"))
        .env("npm_config_update_notifier", "false")
        .env("CARGO_HOME", home.join("cargo"));
    command
}

fn ran(what: &str, out: std::io::Result<Output>) -> Output {
    let out = out.unwrap_or_else(|e| panic!("{what} didn't start: {e}"));
    assert!(
        out.status.success(),
        "{what} failed:\n{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    out
}

#[test]
fn git_npm_and_cargo_reach_their_hosts_through_the_routes_alone() {
    if !online() {
        return;
    }
    let (proxy, log) = serve();
    let home = folder("home");

    // git: a clone of a public repository, through GitHub's route.
    let clone = home.join("clone");
    ran(
        "git clone",
        tool("git", &proxy, &home)
            .args(["clone", "--quiet", "--depth=1"])
            .arg("https://github.com/octocat/Hello-World.git")
            .arg(&clone)
            .output(),
    );
    assert!(clone.join("README").exists());

    // git again: a file at a named commit, where it reads otherwise than at the branch's tip, by
    // the commands the agents' briefs give (`BOX_RULES`).
    let briefs = std::fs::read_to_string(BRIEFS).unwrap();
    let other = home.join("other");
    std::fs::create_dir_all(&other).unwrap();
    let mut shown = Vec::new();
    for given in [
        "git init -q",
        "git fetch -q --depth 1 https://github.com/OWNER/NAME COMMIT",
        "git show FETCH_HEAD:PATH",
    ] {
        assert!(briefs.contains(&format!("`{given}`")), "{given}: {BRIEFS}");
        let line = given
            .replace("OWNER/NAME", "octocat/Hello-World")
            .replace("COMMIT", "553c2077f0edc3d5dc5d17262f6aa498e69d6f8e")
            .replace("PATH", "README");
        let mut words = line.split(' ');
        shown = ran(
            &line,
            tool(words.next().unwrap(), &proxy, &home)
                .current_dir(&other)
                .args(words)
                .output(),
        )
        .stdout;
    }
    // The tip's ends with a newline.
    assert_eq!(String::from_utf8_lossy(&shown), "Hello World!");

    // npm: an install, the package's document and its tarball both through npm's route.
    let app = home.join("app");
    std::fs::create_dir_all(&app).unwrap();
    std::fs::write(
        app.join("package.json"),
        "{\"name\":\"app\",\"private\":true}\n",
    )
    .unwrap();
    ran(
        "npm install",
        tool("npm", &proxy, &home)
            .current_dir(&app)
            .args(["install", "--no-audit", "--no-fund", "is-number@7.0.0"])
            .output(),
    );
    assert!(app.join("node_modules/is-number/package.json").exists());

    // cargo: a fetch, the index through its route, which names the download route in its config.
    let krate = home.join("crate");
    std::fs::create_dir_all(krate.join("src")).unwrap();
    std::fs::create_dir_all(krate.join(".cargo")).unwrap();
    std::fs::copy(
        Path::new(IMAGE).join("cargo-config.toml"),
        krate.join(".cargo/config.toml"),
    )
    .unwrap();
    std::fs::write(krate.join("src/lib.rs"), "").unwrap();
    std::fs::write(
        krate.join("Cargo.toml"),
        "[package]\nname = \"c\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[dependencies]\nitoa = \"=1.0.11\"\n",
    )
    .unwrap();
    let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    ran(
        "cargo fetch",
        tool(cargo, &proxy, &home)
            .current_dir(&krate)
            .arg("fetch")
            .output(),
    );

    // An https request through the proxy is refused before it reaches anything.
    let out = tool("curl", &proxy, &home)
        .args(["-sS", "--max-time", "20", "https://example.com/"])
        .output()
        .expect("curl runs");
    assert!(!out.status.success());

    std::thread::sleep(Duration::from_millis(200));
    let lines = log.lines.lock().unwrap().clone();
    let allowed = |route: &str| {
        lines.iter().any(|l| {
            l.contains(&format!(r#""route":"{route}""#)) && l.contains(r#""decision":"allow""#)
        })
    };
    for route in ["github", "npm", "crates-index", "crates"] {
        assert!(allowed(route), "nothing went by {route}: {lines:#?}");
    }
    for line in &lines {
        let refused = line.contains(r#""decision":"deny""#);
        assert!(
            !refused || line.contains(r#""kind":"connect","host":"example.com""#),
            "{line}"
        );
    }
    assert!(lines.iter().any(|l| l.contains(r#""kind":"connect""#)));
    let _ = std::fs::remove_dir_all(&home);
}
