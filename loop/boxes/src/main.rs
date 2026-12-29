use std::ffi::OsString;
use std::path::Path;
use std::process::ExitCode;

use loop_box::config::Config;
use loop_box::launch;

const USAGE: &str = "usage:
  loop-box-PROVIDER ARGS...   start a session of PROVIDER (a link to this binary, named so)
  loop-box clean RUN          remove every box of RUN
  loop-box stale              list boxes made over a day ago, one JSON line each
  loop-box check FILE         say whether FILE, which you own, is a config the launcher takes

As the agents' user, through sudo only:
  loop-box inner run PROVIDER RUN STEP ROLE WORKTREE COMMIT BRANCH -- ARGS...
  loop-box inner clean RUN
  loop-box inner stale";

/// The box failed, not the session's program: podman's own code for the same.
const FAILED: u8 = 125;

fn main() -> ExitCode {
    let mut args: Vec<OsString> = std::env::args_os().collect();
    let called = args.first().map(Path::new).and_then(Path::file_name);
    let provider = called
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix("loop-box-"))
        .map(str::to_string);
    let rest = if args.is_empty() {
        Vec::new()
    } else {
        args.split_off(1)
    };
    if provider.is_none()
        && let [check, file] = rest.as_slice()
        && check == "check"
    {
        // SAFETY: geteuid has no preconditions.
        let me = unsafe { libc::geteuid() };
        return report(Config::load(Path::new(file), me).map(|_| Vec::new()));
    }
    let (config, exe) = match Config::load_beside_binary() {
        Ok(loaded) => loaded,
        Err(e) => return fail(&e),
    };
    if let Some(provider) = provider {
        return fail(&launch::outer(&config, &exe, &provider, rest));
    }
    let words: Vec<&str> = rest.iter().map(|a| a.to_str().unwrap_or("")).collect();
    match words.as_slice() {
        ["clean", run] => fail(&launch::outer_admin(
            &config,
            &exe,
            &["clean".into(), run.to_string()],
        )),
        ["stale"] => fail(&launch::outer_admin(&config, &exe, &["stale".into()])),
        ["inner", "run", ..] => fail(&launch::inner_run(&config, &rest[2..])),
        ["inner", "clean", run] => report(launch::inner_clean(&config, run).map(|done| vec![done])),
        ["inner", "stale"] => report(launch::inner_stale(&config)),
        _ => {
            eprintln!("{USAGE}");
            ExitCode::from(2)
        }
    }
}

fn report(result: Result<Vec<String>, String>) -> ExitCode {
    match result {
        Ok(lines) => {
            for line in lines {
                println!("{line}");
            }
            ExitCode::SUCCESS
        }
        Err(e) => fail(&e),
    }
}

fn fail(why: &str) -> ExitCode {
    eprintln!("loop-box: {why}");
    ExitCode::from(FAILED)
}
