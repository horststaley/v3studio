//! OpenSSH and git over it, with the dispatcher image's own ssh settings, through the proxy to an
//! sshd of this machine, which stands in for a site.

use std::io;
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use loop_proxy::config::{Config, ConfigFile};
use loop_proxy::log::MemoryLog;
use loop_proxy::net::{Net, RealNet};
use loop_proxy::proxy::{Proxy, Session, now};
use loop_proxy::secret::Secret;
use loop_proxy::sites::{Held, Lists};
use loop_proxy::warden::{MemorySites, MemorySpending};

const SSHD: &str = "/usr/sbin/sshd";
const SITE: &str = "git.example.com";

/// Every name is the site's, whose sshd is at `.0`.
struct ToSshd(SocketAddr);

impl Net for ToSshd {
    fn resolve(&self, _: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        Ok(vec![SocketAddr::new("140.82.112.3".parse().unwrap(), port)])
    }
    fn dial(&self, addr: SocketAddr) -> io::Result<TcpStream> {
        assert_eq!(addr.port(), 22);
        TcpStream::connect(self.0)
    }
    fn tls(&self) -> Arc<rustls::ClientConfig> {
        RealNet.tls()
    }
    fn own(&self) -> io::Result<Vec<IpAddr>> {
        Ok(Vec::new())
    }
    fn networks(&self) -> io::Result<Vec<(IpAddr, IpAddr)>> {
        Ok(Vec::new())
    }
}

struct Site {
    dir: PathBuf,
    sshd: Child,
    sites: Arc<MemorySites>,
}

impl Drop for Site {
    fn drop(&mut self) {
        let _ = self.sshd.kill();
        let _ = self.sshd.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn open_over_ssh(sites: &[&str]) -> Lists {
    Lists {
        all: true,
        ssh: Some(sites.iter().map(|s| (*s).to_owned()).collect()),
        ..Lists::default()
    }
}

fn done(command: &mut Command) -> Output {
    let out = command.stdin(Stdio::null()).output().unwrap();
    assert!(out.status.success(), "{command:?}: {}", said(&out));
    out
}

fn said(out: &Output) -> String {
    let text = [&out.stdout[..], &out.stderr[..]].concat();
    String::from_utf8_lossy(&text).into_owned()
}

fn keygen(file: &Path) {
    done(
        Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-C", "", "-f"])
            .arg(file),
    );
}

impl Site {
    /// The site, and the image's ssh files with the box's home and relay where this test has them.
    fn new(name: &str) -> Option<Site> {
        if !Path::new(SSHD).exists() {
            let why = "no sshd here";
            assert!(std::env::var_os("LOOP_BOX_CI").is_none(), "{why}");
            eprintln!("skipped: {why}");
            return None;
        }
        let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join(format!("ssh-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("home/.ssh/sites")).unwrap();
        keygen(&dir.join("host"));
        keygen(&dir.join("home/.ssh/sites").join(SITE));
        std::fs::copy(
            dir.join("home/.ssh/sites").join(format!("{SITE}.pub")),
            dir.join("accepted"),
        )
        .unwrap();

        let free = TcpListener::bind("127.0.0.1:0").unwrap();
        let sshd_at = free.local_addr().unwrap();
        drop(free);
        let at = dir.display();
        std::fs::write(
            dir.join("sshd_config"),
            format!(
                "ListenAddress {sshd_at}\nHostKey {at}/host\nAuthorizedKeysFile {at}/accepted\n\
                 PidFile none\nUsePAM no\nStrictModes no\n"
            ),
        )
        .unwrap();
        let sshd = Command::new(SSHD)
            .args(["-D", "-e", "-f"])
            .arg(dir.join("sshd_config"))
            .stderr(std::fs::File::create(dir.join("sshd.log")).unwrap())
            .spawn()
            .unwrap();
        let by = Instant::now() + Duration::from_secs(20);
        while TcpStream::connect(sshd_at).is_err() {
            assert!(Instant::now() < by, "sshd never listens");
            thread::sleep(Duration::from_millis(50));
        }

        let relay = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = relay.local_addr().unwrap().port().to_string();
        let image = Path::new(env!("CARGO_MANIFEST_DIR")).join("../image/dispatcher");
        std::os::unix::fs::symlink("/usr/bin/ssh", dir.join("ssh")).unwrap();
        for (file, to) in [
            ("ssh", "box-ssh"),
            ("ssh-connect", "ssh-connect"),
            ("ssh-host-key", "ssh-host-key"),
            ("ssh_config", "ssh_config"),
        ] {
            let text = std::fs::read_to_string(image.join(file))
                .unwrap()
                .replace("3128", &port)
                .replace("/home/box", &format!("{at}/home"))
                .replace("/etc/ssh/ssh_config", &format!("{at}/ssh_config"))
                .replace("/usr/local/libexec/loop-box", &at.to_string());
            std::fs::write(dir.join(to), text).unwrap();
            let mode = std::fs::Permissions::from_mode(0o755);
            std::fs::set_permissions(dir.join(to), mode).unwrap();
        }

        let file = serde_json::from_str::<ConfigFile>(include_str!("../config.example.json"));
        let config = Config::build(file.unwrap(), |_| Ok(b"a-credential-of-a-route".to_vec()));
        let sites = Arc::new(MemorySites::default());
        *sites.lists.lock().unwrap() = Some(open_over_ssh(&[SITE]));
        let proxy = Arc::new(Proxy {
            net: Arc::new(ToSshd(sshd_at)),
            log: Arc::new(MemoryLog::default()),
            spending: Arc::new(MemorySpending::default()),
            sites: sites.clone(),
            own_addresses: Vec::new(),
        });
        let mut session = Session::new(
            "run-1".into(),
            "wake".into(),
            "owner/repo".into(),
            config.unwrap().allowlist("owner/repo").unwrap(),
            now() + 3600,
            u64::MAX,
            Secret::new(Vec::new()),
        );
        session.sites = Some(Held::default());
        let session = Arc::new(session);
        thread::spawn(move || {
            for conn in relay.incoming() {
                let (proxy, session) = (Arc::clone(&proxy), Arc::clone(&session));
                thread::spawn(move || proxy.serve(Box::new(conn.unwrap()), &session));
            }
        });
        Some(Site { dir, sshd, sites })
    }

    fn ssh(&self, site: &str, run: &str) -> Command {
        let mut ssh = Command::new(self.dir.join("box-ssh"));
        ssh.args([site, run]);
        ssh.stdin(Stdio::null());
        ssh
    }

    /// The line `~/.ssh/fingerprints` takes for the key in `file`.
    fn fingerprint(&self, file: &str) -> String {
        let out = done(
            Command::new("ssh-keygen")
                .arg("-lf")
                .arg(self.dir.join(file)),
        );
        let text = String::from_utf8(out.stdout).unwrap();
        format!("{SITE} {}\n", text.split(' ').nth(1).unwrap())
    }

    fn write_home(&self, file: &str, text: &str) {
        std::fs::write(self.dir.join("home/.ssh").join(file), text).unwrap();
    }
}

#[test]
fn ssh_and_git_push_work_with_no_set_up_once_the_site_s_key_is_known() {
    let Some(site) = Site::new("push") else {
        return;
    };
    site.write_home("fingerprints", &site.fingerprint("host.pub"));
    let out = done(&mut site.ssh(SITE, "echo from the site"));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "from the site\n");

    let (ours, theirs) = (site.dir.join("ours"), site.dir.join("theirs.git"));
    let git = |args: &[&str]| {
        let mut git = Command::new("git");
        git.arg("-C").arg(&ours).args(args);
        git.env("GIT_SSH_COMMAND", site.dir.join("box-ssh"))
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null");
        for who in ["AUTHOR", "COMMITTER"] {
            git.env(format!("GIT_{who}_NAME"), "box");
            git.env(format!("GIT_{who}_EMAIL"), "box@loop.invalid");
        }
        String::from_utf8(done(&mut git).stdout).unwrap()
    };
    done(
        Command::new("git")
            .args(["init", "-q", "--bare"])
            .arg(&theirs),
    );
    done(Command::new("git").args(["init", "-q"]).arg(&ours));
    // A repository's own idea of ssh isn't taken.
    git(&["config", "core.sshCommand", "false"]);
    git(&["commit", "-q", "--allow-empty", "-m", "a release"]);
    let to = format!("ssh://{SITE}{}", theirs.display());
    git(&["push", "-q", &to, "HEAD:refs/heads/main"]);
    let pushed = git(&["ls-remote", &to, "refs/heads/main"]);
    assert_eq!(
        pushed,
        format!("{}\trefs/heads/main\n", git(&["rev-parse", "HEAD"]).trim())
    );
    assert!(!site.dir.join("home/.ssh/known_hosts").exists());
}

#[test]
fn a_host_key_that_is_unknown_or_another_stops_ssh_and_is_never_taken() {
    let Some(site) = Site::new("key") else { return };
    let refused = |says: &str| {
        let out = site.ssh(SITE, "echo in").output().unwrap();
        assert_eq!(out.status.code(), Some(255), "{}", said(&out));
        assert!(said(&out).contains(says), "{says}: {}", said(&out));
        assert!(said(&out).contains("Host key verification failed"));
        assert!(!said(&out).contains("in\n"), "{}", said(&out));
    };
    refused("No ED25519 host key is known for git.example.com");
    keygen(&site.dir.join("another"));
    site.write_home("fingerprints", &site.fingerprint("another.pub"));
    refused("git.example.com shows a key that isn't one of those in");
    let whole = std::fs::read_to_string(site.dir.join("another.pub")).unwrap();
    site.write_home("known_hosts", &format!("{SITE} {whole}"));
    refused("REMOTE HOST IDENTIFICATION HAS CHANGED");
    // Its whole key does as well as its fingerprint.
    std::fs::remove_file(site.dir.join("home/.ssh/fingerprints")).unwrap();
    let whole = std::fs::read_to_string(site.dir.join("host.pub")).unwrap();
    site.write_home("known_hosts", &format!("{SITE} {whole}"));
    done(&mut site.ssh(SITE, "true"));
}

#[test]
fn a_site_that_isn_t_open_says_why_and_one_taken_back_is_cut_off() {
    let Some(site) = Site::new("closed") else {
        return;
    };
    let out = site.ssh("other.example.com", "true").output().unwrap();
    assert_eq!(out.status.code(), Some(255));
    assert!(
        said(&out).contains(
            "ssh-connect: other.example.com: the owner hasn't allowed other.example.com over SSH: \
             unless they said no to it, ask with t3_dispatch, action `site`, with `ssh` true"
        ),
        "{}",
        said(&out)
    );

    site.write_home("fingerprints", &site.fingerprint("host.pub"));
    let started = site.dir.join("started");
    let script = format!("touch {}; sleep 60", started.display());
    let mut going = site.ssh(SITE, &script);
    let mut going = going
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let by = Instant::now() + Duration::from_secs(20);
    while !started.exists() {
        assert!(Instant::now() < by, "ssh never gets there");
        thread::sleep(Duration::from_millis(50));
    }
    *site.sites.lists.lock().unwrap() = Some(open_over_ssh(&[]));
    let from = Instant::now();
    assert_eq!(going.wait().unwrap().code(), Some(255));
    assert!(
        from.elapsed() < Duration::from_secs(15),
        "{:?}",
        from.elapsed()
    );
}

#[test]
fn an_older_proxy_s_refusal_reads_as_a_server_that_needs_an_update() {
    let Some(site) = Site::new("older") else {
        return;
    };
    let old = TcpListener::bind("127.0.0.1:0").unwrap();
    let script = std::fs::read_to_string(site.dir.join("ssh-connect")).unwrap();
    let relay = script.lines().find(|l| l.starts_with("RELAY = ")).unwrap();
    let port = old.local_addr().unwrap().port();
    let script = script.replace(relay, &format!("RELAY = (\"127.0.0.1\", {port})"));
    std::fs::write(site.dir.join("ssh-connect"), script).unwrap();
    thread::spawn(move || {
        use io::{Read, Write};
        let (mut conn, _) = old.accept().unwrap();
        let _ = conn.read(&mut [0; 1024]);
        conn.write_all(
            b"HTTP/1.1 403 only port 443 (https) is open, not 22\r\nconnection: close\r\n\r\n",
        )
        .unwrap();
    });
    let out = site.ssh(SITE, "true").output().unwrap();
    assert!(
        said(&out).contains("this server can't open sites over SSH yet: it needs an update"),
        "{}",
        said(&out)
    );
}
