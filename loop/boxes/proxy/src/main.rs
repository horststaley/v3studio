//! `loop-proxy --config FILE`: serves the control socket and each box's socket until stopped.
//! `loop-proxy --check FILE`: says whether FILE is a config it would start with, and ends.

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use loop_proxy::config::Config;
use loop_proxy::control::Server;
use loop_proxy::log::HostLog;
use loop_proxy::net::RealNet;
use loop_proxy::proxy::Proxy;
use loop_proxy::warden::SocketWarden;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("loop-proxy: {e}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let mut args = std::env::args_os().skip(1);
    let (check, config) = match (args.next(), args.next(), args.next()) {
        (Some(flag), Some(path), None) if flag == "--config" => (false, PathBuf::from(path)),
        (Some(flag), Some(path), None) if flag == "--check" => (true, PathBuf::from(path)),
        _ => return Err("usage: loop-proxy --config FILE, or --check FILE".into()),
    };
    if unsafe { libc::geteuid() } == 0 {
        return Err("run as the proxy's own user, not root".into());
    }
    let config = Config::load(&config)?;
    if check {
        return Ok(());
    }
    let log: Arc<HostLog> = Arc::new(HostLog::open(&config.log)?);
    // The warden's socket path lives as long as the process: the config is never dropped.
    let socket: &'static std::path::Path =
        Box::leak(config.warden_socket.clone().into_boxed_path());
    let proxy = Proxy {
        net: Arc::new(RealNet),
        log: log.clone(),
        spending: Arc::new(SocketWarden { socket }),
        sites: Arc::new(SocketWarden { socket }),
        own_addresses: config.own_addresses.clone(),
    };
    let server = Arc::new(Server::new(
        config,
        proxy,
        Box::new(SocketWarden { socket }),
        log,
    ));
    server.run()
}
