//! `loop-vault`: the service, and the three commands its setup.sh runs.

use std::io::{self, Read, Write};
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::{env, fs};

use age::pq::Identity;
use age::secrecy::{ExposeSecret, SecretString};
use loop_vault::server::{Machine, serve};
use loop_vault::store::{self, Saved};
use loop_vault::vault::Vault;

const USAGE: &str = "usage: loop-vault serve --socket PATH --store FILE --warden SOCKET
       loop-vault make --store FILE      make an empty store; print its recovery key, this once
       loop-vault restore --store FILE   read a recovery key's line, then a copy of a store, from
                                         stdin, and put the copy in place
       loop-vault key                    print a new key for a server

All but `key` read the server's key from $CREDENTIALS_DIRECTORY/server-key. See README.md.";

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let done = match args.as_slice() {
        ["key"] => print(&Identity::generate().to_string()),
        ["make", "--store", path] => make(Path::new(path)),
        ["restore", "--store", path] => restore(Path::new(path)),
        [
            "serve",
            "--socket",
            socket,
            "--store",
            store,
            "--warden",
            warden,
        ] => run(Path::new(socket), store.into(), warden.into()),
        _ => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(why) => {
            eprintln!("loop-vault: {why}");
            ExitCode::FAILURE
        }
    }
}

fn server_key() -> Result<Identity, String> {
    let folder = env::var_os("CREDENTIALS_DIRECTORY").ok_or("no $CREDENTIALS_DIRECTORY")?;
    let path = PathBuf::from(folder).join("server-key");
    let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let key = text.trim_end().parse();
    key.map_err(|_| format!("{} holds no key", path.display()))
}

fn print(key: &SecretString) -> Result<(), String> {
    let mut out = io::stdout();
    writeln!(out, "{}", key.expose_secret())
        .and_then(|()| out.flush())
        .map_err(|e| format!("printing the key: {e}"))
}

fn make(path: &Path) -> Result<(), String> {
    let (recovery, saved) = store::make(path, &server_key()?.to_public())?;
    warn(saved);
    print(&recovery).map_err(|why| {
        format!(
            "{why}: no one saw the new store's recovery key. Remove {} and make it again",
            path.display()
        )
    })
}

fn restore(path: &Path) -> Result<(), String> {
    let mut input = Vec::new();
    io::stdin()
        .read_to_end(&mut input)
        .map_err(|e| format!("stdin: {e}"))?;
    let end = input.iter().position(|&byte| byte == b'\n');
    let (recovery, backup) = input.split_at(end.ok_or("no recovery key came first")?);
    let recovery = str::from_utf8(recovery).map_err(|_| "that is no recovery key")?;
    let recovery = SecretString::from(recovery.trim().to_owned());
    warn(store::restore(
        path,
        &server_key()?.to_public(),
        &recovery,
        &backup[1..],
    )?);
    Ok(())
}

fn warn(saved: Saved) {
    if saved == Saved::Unsure {
        eprintln!("loop-vault: unsure: the store is in place, but the disk didn't confirm it");
    }
}

fn run(socket: &Path, store: PathBuf, warden: PathBuf) -> Result<(), String> {
    let vault = Vault::new(
        server_key()?,
        Machine {
            // Beside the store, in the folder that is this service's alone.
            uses: store.with_file_name("uses.json"),
            store,
            warden,
        },
    );
    let at = |e: io::Error| format!("{}: {e}", socket.display());
    // One left by a killed service: systemd runs only one at a time.
    if fs::symlink_metadata(socket).is_ok_and(|meta| meta.file_type().is_socket()) {
        fs::remove_file(socket).map_err(at)?;
    }
    let listener = UnixListener::bind(socket).map_err(at)?;
    // Its folder lets in the store's group alone.
    fs::set_permissions(socket, fs::Permissions::from_mode(0o660)).map_err(at)?;
    serve(&listener, vault);
    Ok(())
}
