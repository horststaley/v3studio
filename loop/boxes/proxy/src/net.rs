//! Streams in and out: a box's connection, and the proxy's own to the hosts it allows.

use std::cell::Cell;
use std::io::{self, Read, Write};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpStream, ToSocketAddrs};
use std::os::unix::net::UnixStream;
use std::sync::{Arc, OnceLock, mpsc};
use std::time::{Duration, Instant};

use rustls::pki_types::ServerName;

use crate::addr;

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// A two-way stream that can be read and written from two threads at once.
pub trait Conn: Read + Write + Send {
    fn clone_conn(&self) -> io::Result<Box<dyn Conn>>;
    fn set_timeouts(&self, read: Option<Duration>, write: Option<Duration>) -> io::Result<()>;
    fn shutdown(&self, how: Shutdown);
}

impl Conn for TcpStream {
    fn clone_conn(&self) -> io::Result<Box<dyn Conn>> {
        Ok(Box::new(self.try_clone()?))
    }
    fn set_timeouts(&self, read: Option<Duration>, write: Option<Duration>) -> io::Result<()> {
        self.set_read_timeout(read)?;
        self.set_write_timeout(write)
    }
    fn shutdown(&self, how: Shutdown) {
        let _ = TcpStream::shutdown(self, how);
    }
}

impl Conn for UnixStream {
    fn clone_conn(&self) -> io::Result<Box<dyn Conn>> {
        Ok(Box::new(self.try_clone()?))
    }
    fn set_timeouts(&self, read: Option<Duration>, write: Option<Duration>) -> io::Result<()> {
        self.set_read_timeout(read)?;
        self.set_write_timeout(write)
    }
    fn shutdown(&self, how: Shutdown) {
        let _ = UnixStream::shutdown(self, how);
    }
}

/// Where the proxy's own connections go: names resolved, addresses dialled.
pub trait Net: Send + Sync {
    fn resolve(&self, host: &str, port: u16) -> io::Result<Vec<SocketAddr>>;
    fn dial(&self, addr: SocketAddr) -> io::Result<TcpStream>;
    fn tls(&self) -> Arc<rustls::ClientConfig>;
    /// This machine's own addresses, public ones among them, which no allowed name may lead to.
    fn own(&self) -> io::Result<Vec<IpAddr>> {
        own_addresses()
    }
    /// Each address on this machine's interfaces, with its netmask.
    fn networks(&self) -> io::Result<Vec<(IpAddr, IpAddr)>> {
        own_networks()
    }
}

/// Every address on this machine's interfaces, as they are now.
pub fn own_addresses() -> io::Result<Vec<IpAddr>> {
    Ok(own_networks()?.into_iter().map(|(ip, _)| ip).collect())
}

/// An interface's address, or its netmask, which has the address's form.
///
/// # Safety
/// `at` is null or points at a sockaddr of `family`.
unsafe fn ip_of(family: i32, at: *const libc::sockaddr) -> Option<IpAddr> {
    if at.is_null() {
        return None;
    }
    match family {
        libc::AF_INET => {
            // SAFETY: an AF_INET address is a sockaddr_in.
            let a = unsafe { &*at.cast::<libc::sockaddr_in>() };
            Some(IpAddr::from(u32::from_be(a.sin_addr.s_addr).to_be_bytes()))
        }
        libc::AF_INET6 => {
            // SAFETY: an AF_INET6 address is a sockaddr_in6.
            let a = unsafe { &*at.cast::<libc::sockaddr_in6>() };
            Some(IpAddr::from(a.sin6_addr.s6_addr))
        }
        _ => None,
    }
}

fn own_networks() -> io::Result<Vec<(IpAddr, IpAddr)>> {
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills `list`, freed below.
    if unsafe { libc::getifaddrs(&mut list) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mut found = Vec::new();
    let mut at = list;
    while !at.is_null() {
        // SAFETY: `at` is a node of the list getifaddrs made, not yet freed.
        let node = unsafe { &*at };
        if !node.ifa_addr.is_null() {
            // SAFETY: ifa_addr points at a sockaddr whose family says which kind it is, and
            // ifa_netmask, unless null, at one of the same kind.
            let (ip, mask) = unsafe {
                let family = i32::from((*node.ifa_addr).sa_family);
                (
                    ip_of(family, node.ifa_addr),
                    ip_of(family, node.ifa_netmask),
                )
            };
            if let Some(ip) = ip {
                // One with no netmask is a network of its own address alone.
                let alone = match ip {
                    IpAddr::V4(_) => IpAddr::from([0xff; 4]),
                    IpAddr::V6(_) => IpAddr::from([0xff; 16]),
                };
                found.push((ip, mask.unwrap_or(alone)));
            }
        }
        at = node.ifa_next;
    }
    // SAFETY: `list` came from getifaddrs and is freed once.
    unsafe { libc::freeifaddrs(list) };
    Ok(found)
}

/// The machine's resolver and network, and Mozilla's roots.
pub struct RealNet;

impl Net for RealNet {
    fn resolve(&self, host: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        Ok((host, port).to_socket_addrs()?.collect())
    }
    fn dial(&self, addr: SocketAddr) -> io::Result<TcpStream> {
        TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)
    }
    fn tls(&self) -> Arc<rustls::ClientConfig> {
        static CONFIG: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
        Arc::clone(CONFIG.get_or_init(|| {
            let roots =
                rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            Arc::new(tls_config(roots))
        }))
    }
}

/// TLS 1.2 or 1.3 on `ring`, verifying the server against `roots`.
pub fn tls_config(roots: rustls::RootCertStore) -> rustls::ClientConfig {
    // `ring` rather than aws-lc-rs, as the warden: no second crypto library in C.
    #[allow(deprecated)]
    let provider = rustls::crypto::ring::default_provider();
    rustls::ClientConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .expect("ring supports TLS 1.2 and 1.3")
        .with_root_certificates(roots)
        .with_no_client_auth()
}

#[derive(Debug, PartialEq, Eq)]
pub enum DialError {
    /// The name isn't a host name, or resolved to an address off the public internet.
    NotPublic,
    /// The name resolved to no address.
    NoAddress,
    Failed,
}

/// Resolves `host`, but only if every address it resolves to is public and none is this
/// machine's own: a name that leads anywhere else, even beside public addresses, is refused, so
/// DNS can't point an allowed name at this machine, the local network or a metadata service.
/// Nothing is connected to: `connect` does that, with the addresses checked here.
pub fn resolve_public(net: &dyn Net, host: &str, port: u16) -> Result<Vec<SocketAddr>, DialError> {
    if addr::host_name(host).is_err() {
        return Err(DialError::NotPublic);
    }
    let addrs = net.resolve(host, port).map_err(|_| DialError::NoAddress)?;
    if addrs.is_empty() {
        return Err(DialError::NoAddress);
    }
    if addrs.iter().any(|a| !addr::is_public(a.ip())) {
        return Err(DialError::NotPublic);
    }
    // Its loopback addresses aren't public anyway; its public ones are refused here. A machine
    // whose own addresses can't be read reaches nothing.
    let own = net.own().map_err(|_| DialError::Failed)?;
    if addrs.iter().any(|a| own.contains(&a.ip().to_canonical())) {
        return Err(DialError::NotPublic);
    }
    Ok(addrs)
}

/// `resolve_public` on a thread of its own, given up on once `ended` says so, checked every
/// `slice`, so a name slow to resolve holds a request no longer than its session lasts. None if
/// it was given up on: the lookup finishes on its own, and its answer goes unread.
pub fn resolve_public_until(
    net: &Arc<dyn Net>,
    host: &str,
    port: u16,
    slice: Duration,
    ended: &dyn Fn() -> bool,
) -> Option<Result<Vec<SocketAddr>, DialError>> {
    let (answer, answered) = mpsc::sync_channel(1);
    let looking = Arc::clone(net);
    let name = host.to_owned();
    let spawned = std::thread::Builder::new()
        .name("resolve".into())
        .spawn(move || {
            let _ = answer.send(resolve_public(looking.as_ref(), &name, port));
        });
    if spawned.is_err() {
        return Some(Err(DialError::Failed));
    }
    loop {
        match answered.recv_timeout(slice) {
            Ok(found) => return Some(found),
            Err(mpsc::RecvTimeoutError::Timeout) if !ended() => {}
            Err(mpsc::RecvTimeoutError::Timeout) => return None,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Some(Err(DialError::Failed)),
        }
    }
}

/// Connects to the first of `addrs`, as `resolve_public` checked them, that answers; four at most,
/// and none once `ended` says so.
pub fn connect(
    net: &dyn Net,
    addrs: &[SocketAddr],
    port: u16,
    ended: &dyn Fn() -> bool,
) -> Result<TcpStream, DialError> {
    for a in addrs.iter().take(4) {
        if ended() {
            break;
        }
        if let Ok(stream) = net.dial(SocketAddr::new(a.ip(), port)) {
            return Ok(stream);
        }
    }
    Err(DialError::Failed)
}

/// Connects to an address of this machine the config names.
pub fn dial_loopback(net: &dyn Net, ip: IpAddr, port: u16) -> Result<TcpStream, DialError> {
    if !ip.is_loopback() {
        return Err(DialError::NotPublic);
    }
    net.dial(SocketAddr::new(ip, port))
        .map_err(|_| DialError::Failed)
}

/// An upstream stream, plain or TLS.
pub enum Upstream {
    Plain(TcpStream),
    Tls(Box<rustls::StreamOwned<rustls::ClientConnection, Sliced>>),
}

/// A connection to a host under TLS whose every read and write, each of rustls's own among them,
/// fails as timed out once the slice its caller last set is over. rustls reads on while a read
/// brings anything, so a host that sends a byte at a time would otherwise keep it reading past
/// any timeout of the socket's, and past the session's end.
pub struct Sliced {
    tcp: TcpStream,
    by: Cell<Option<Instant>>,
}

impl Sliced {
    fn new(tcp: TcpStream) -> Sliced {
        Sliced {
            tcp,
            by: Cell::new(None),
        }
    }

    /// Gives every read and write from now `limit` in all.
    pub fn limit(&self, limit: Duration) {
        self.by.set(Some(Instant::now() + limit));
    }

    /// What's left of the slice, set as the socket's timeouts, or TimedOut if it's over.
    fn left(&self) -> io::Result<()> {
        let Some(by) = self.by.get() else {
            return Ok(());
        };
        let left = by.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "the slice is over"));
        }
        let _ = self.tcp.set_read_timeout(Some(left));
        let _ = self.tcp.set_write_timeout(Some(left));
        Ok(())
    }
}

impl Read for Sliced {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.left()?;
        self.tcp.read(buf)
    }
}

impl Write for Sliced {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.left()?;
        self.tcp.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.tcp.flush()
    }
}

impl Upstream {
    /// Starts TLS and finishes the handshake, calling `each_step` before each step of it, and
    /// again each time a step's wait times out, to set its slice or give up: a step that times
    /// out is taken up where it was. Done here, and not in the first write as rustls
    /// would, so the caller can check the ticket after it and before anything of the request
    /// goes out.
    pub fn tls(
        net: &dyn Net,
        host: &str,
        tcp: TcpStream,
        each_step: impl Fn(&Sliced) -> io::Result<()>,
    ) -> io::Result<Upstream> {
        let mut tcp = Sliced::new(tcp);
        let name = ServerName::try_from(host.to_owned())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "not a server name"))?;
        let mut conn = rustls::ClientConnection::new(net.tls(), name)
            .map_err(|_| io::Error::other("TLS failed"))?;
        while conn.is_handshaking() {
            each_step(&tcp)?;
            match conn.complete_io(&mut tcp) {
                Ok((0, 0)) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(_) => {}
                // rustls keeps what it hasn't sent or read yet, so the step goes on.
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) => {}
                Err(e) => return Err(e),
            }
        }
        Ok(Upstream::Tls(Box::new(rustls::StreamOwned::new(conn, tcp))))
    }

    /// Gives the next read or write `limit`: a plain one by the socket's timeouts, which bound
    /// each read and write, one under TLS by its slice, which bounds all rustls makes of it.
    pub fn limit(&self, limit: Duration) {
        match self {
            Upstream::Plain(s) => {
                let _ = s.set_read_timeout(Some(limit));
                let _ = s.set_write_timeout(Some(limit));
            }
            Upstream::Tls(s) => s.sock.limit(limit),
        }
    }
}

impl Read for Upstream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Upstream::Plain(s) => s.read(buf),
            Upstream::Tls(s) => match s.read(buf) {
                // A server that closes without TLS's close_notify ends the body all the same:
                // the response's own framing, which the box reads, says if it was whole.
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => Ok(0),
                other => other,
            },
        }
    }
}

impl Write for Upstream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Upstream::Plain(s) => s.write(buf),
            Upstream::Tls(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        match self {
            Upstream::Plain(s) => s.flush(),
            Upstream::Tls(s) => s.flush(),
        }
    }
}
