//! Host names and the addresses they may lead to.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Why a host that is an IP address, in any spelling, is refused.
pub const AN_ADDRESS: &str = "an IP address isn't a host name";

/// A host name as the allowlist compares it: lowercase letters, digits, `-` and `.`, in labels of
/// 1 to 63, 253 at most, with no trailing dot. An IP address is never a host name here.
pub fn host_name(text: &str) -> Result<String, &'static str> {
    let host = text.to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 {
        return Err("a host name is 1 to 253 characters");
    }
    if !host
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.')
    {
        return Err("a host name holds only letters, digits, - and .");
    }
    for label in host.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err("each part of a host name is 1 to 63 characters");
        }
        if label.starts_with('-') || label.ends_with('-') {
            return Err("no part of a host name starts or ends with -");
        }
    }
    // All digits and dots would be read as an IPv4 address by a resolver, in any of its forms.
    if host.bytes().all(|b| b.is_ascii_digit() || b == b'.') || host.parse::<IpAddr>().is_ok() {
        return Err(AN_ADDRESS);
    }
    // `0x7f.1` and the like are IPv4 to inet_aton; the last label of a real name isn't a number.
    let last = host.rsplit('.').next().unwrap_or_default();
    let hex = last
        .strip_prefix("0x")
        .is_some_and(|rest| rest.bytes().all(|b| b.is_ascii_hexdigit()));
    if hex || last.bytes().all(|b| b.is_ascii_digit()) {
        return Err(AN_ADDRESS);
    }
    Ok(host)
}

/// `host:port` as a request names it: the host as `host_name` takes it, and a port from 1 to
/// 65535. A bracketed IPv6 address is refused like any other address.
pub fn authority(text: &str, default_port: u16) -> Result<(String, u16), &'static str> {
    if text.starts_with('[') {
        return Err(AN_ADDRESS);
    }
    let (host, port) = match text.rsplit_once(':') {
        Some((host, port)) => {
            if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
                return Err("a port is a number from 1 to 65535");
            }
            let port: u16 = port
                .parse()
                .map_err(|_| "a port is a number from 1 to 65535")?;
            if port == 0 {
                return Err("a port is a number from 1 to 65535");
            }
            (host, port)
        }
        None => (text, default_port),
    };
    let host = host.strip_suffix('.').unwrap_or(host);
    Ok((host_name(host)?, port))
}

/// Whether `ip` is an address on the public internet: not loopback, a private or shared
/// network, a link-local or cloud metadata address, multicast, or reserved, and not an IPv6 form
/// that carries one of those (IPv4-mapped, -compatible, -translated, NAT64's well-known
/// prefixes, 6to4) or that tunnels (Teredo, ISATAP). A NAT64 prefix of the network's own, in
/// global space, can't be told from a public address: the proxy's host must route none.
/// This machine's own public addresses are refused apart, by `net::resolve_public`.
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0 // "this network"
        || a == 10
        || a == 127
        || (a == 100 && (64..128).contains(&b)) // shared address space, Tailscale's among it
        || (a == 169 && b == 254) // link-local, cloud metadata
        || (a == 172 && (16..32).contains(&b))
        || (a == 192 && b == 0 && c == 0) // IETF protocol assignments
        || (a == 192 && b == 0 && c == 2) // documentation
        || (a == 192 && b == 88 && c == 99) // 6to4 relays
        || (a == 192 && b == 168)
        || (a == 198 && (18..20).contains(&b)) // benchmarking
        || (a == 198 && b == 51 && c == 100) // documentation
        || (a == 203 && b == 0 && c == 113) // documentation
        || a >= 224) // multicast, reserved, broadcast
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_v4(v4);
    }
    // Global unicast (2000::/3) alone. Everything else is unspecified, loopback, an IPv4 form
    // (compatible, translated, NAT64's prefixes), discard, unique local (fd00:ec2::254 among
    // it), link- or site-local, multicast, or not yet assigned.
    if (s[0] & 0xe000) != 0x2000 {
        return false;
    }
    // ISATAP: an interface identifier of 0:5efe (or 200:5efe) and an IPv4 address the host's
    // tunnel reaches, wherever the prefix.
    if s[4] & 0xfdff == 0 && s[5] == 0x5efe {
        return false;
    }
    !(s[0] == 0x2002 // 6to4: an IPv4 address inside
        || (s[0] == 0x2001 && s[1] < 0x200) // IETF protocol assignments, Teredo among them
        || (s[0] == 0x2001 && s[1] == 0xdb8) // documentation
        || (s[0] == 0x3fff && s[1] < 0x1000)) // documentation
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_only_plain_host_names() {
        assert_eq!(host_name("GitHub.com").unwrap(), "github.com");
        for bad in [
            "",
            "127.0.0.1",
            "2130706433",
            "0x7f.1",
            "a..b",
            "-a.b",
            "a_b.c",
            "a b",
            "::1",
            "github.com.",
            "ex\u{0430}mple.com",
        ] {
            assert!(host_name(bad).is_err(), "{bad:?} was taken");
        }
        assert_eq!(
            authority("api.github.com:443", 80).unwrap(),
            ("api.github.com".into(), 443)
        );
        assert_eq!(
            authority("github.com.", 443).unwrap(),
            ("github.com".into(), 443)
        );
        for bad in [
            "[::1]:443",
            "a.b:0",
            "a.b:65536",
            "a.b:",
            "a.b:+1",
            "1.2.3.4:443",
        ] {
            assert!(authority(bad, 443).is_err(), "{bad:?} was taken");
        }
    }

    #[test]
    fn refuses_every_address_off_the_public_internet() {
        for bad in [
            "0.0.0.0",
            "127.0.0.1",
            "10.1.2.3",
            "100.78.1.2",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "::127.0.0.1",
            "64:ff9b::a9fe:a9fe",
            "64:ff9b:1::1",
            "fd00:ec2::254",
            "fe80::1",
            "ff02::1",
            "2002:7f00:1::",
            "2001:0:4136:e378::1",
            "2001:db8::1",
            "4000::1",
            "::ffff:0:127.0.0.1",
            "100::1",
            "fec0::1",
            "2600::5efe:a00:5",
            "2600::200:5efe:c0a8:101",
        ] {
            assert!(!is_public(bad.parse().unwrap()), "{bad} counted as public");
        }
        for good in [
            "140.82.112.3",
            "8.8.8.8",
            "2606:4700::1111",
            "2a00:1450:4001::200e",
        ] {
            assert!(is_public(good.parse().unwrap()), "{good} refused");
        }
    }
}
