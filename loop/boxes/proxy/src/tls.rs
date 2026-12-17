//! The server name in a box's TLS ClientHello, read without decrypting anything, so a tunnel
//! carries TLS only for the host its CONNECT named.

/// The most of a ClientHello the proxy reads before giving up on it.
pub const MAX_HELLO: usize = 64 * 1024;

/// What the bytes a box sent first into a tunnel say.
#[derive(Debug, PartialEq, Eq)]
pub enum Hello {
    /// Not yet the whole ClientHello.
    More,
    /// A ClientHello naming this server.
    Name(String),
    /// A ClientHello naming no server.
    NoName,
    /// A ClientHello that hides the server it is for (Encrypted Client Hello, or the ESNI before
    /// it): its outer name says nothing about the server it reaches.
    Hidden,
    /// Not a TLS ClientHello, or a malformed one.
    NotTls,
}

/// Reads the ClientHello at the start of `buf`, joining the handshake records it may span.
pub fn server_name(buf: &[u8]) -> Hello {
    let mut handshake = Vec::new();
    let mut at = 0;
    loop {
        if handshake.len() >= 4 {
            if handshake[0] != 1 {
                return Hello::NotTls;
            }
            let need = 4 + u24(&handshake[1..4]);
            if handshake.len() >= need {
                return client_hello(&handshake[4..need]).unwrap_or(Hello::NotTls);
            }
        }
        let Some(header) = buf.get(at..at + 5) else {
            return Hello::More;
        };
        // A handshake record, TLS 1.0 to 1.3 on the record layer, at most 2^14 bytes.
        let len = usize::from(u16::from_be_bytes([header[3], header[4]]));
        if header[0] != 22 || header[1] != 3 || header[2] > 4 || len == 0 || len > 1 << 14 {
            return Hello::NotTls;
        }
        let Some(fragment) = buf.get(at + 5..at + 5 + len) else {
            return Hello::More;
        };
        handshake.extend_from_slice(fragment);
        at += 5 + len;
    }
}

fn u24(b: &[u8]) -> usize {
    (usize::from(b[0]) << 16) | (usize::from(b[1]) << 8) | usize::from(b[2])
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        if self.0.len() < n {
            return None;
        }
        let (head, rest) = self.0.split_at(n);
        self.0 = rest;
        Some(head)
    }
    fn u8(&mut self) -> Option<usize> {
        self.take(1).map(|b| usize::from(b[0]))
    }
    fn u16(&mut self) -> Option<usize> {
        self.take(2)
            .map(|b| usize::from(u16::from_be_bytes([b[0], b[1]])))
    }
    fn vec8(&mut self) -> Option<&'a [u8]> {
        let n = self.u8()?;
        self.take(n)
    }
    fn vec16(&mut self) -> Option<&'a [u8]> {
        let n = self.u16()?;
        self.take(n)
    }
}

/// The server_name extension (RFC 6066) of a ClientHello's body; none where it is malformed, or
/// names more than one host, or appears twice.
fn client_hello(body: &[u8]) -> Option<Hello> {
    let mut r = Reader(body);
    r.take(2)?; // legacy_version
    r.take(32)?; // random
    r.vec8()?; // legacy_session_id
    r.vec16()?; // cipher_suites
    r.vec8()?; // legacy_compression_methods
    if r.0.is_empty() {
        return Some(Hello::NoName);
    }
    let mut extensions = Reader(r.vec16()?);
    if !r.0.is_empty() {
        return None;
    }
    let mut name = None;
    let mut hidden = false;
    while !extensions.0.is_empty() {
        let kind = extensions.u16()?;
        let data = extensions.vec16()?;
        if kind == ECH || kind == ESNI {
            hidden = true;
        }
        if kind != 0 {
            continue;
        }
        if name.is_some() {
            return None;
        }
        let mut d = Reader(data);
        let mut list = Reader(d.vec16()?);
        if !d.0.is_empty() {
            return None;
        }
        let mut host = None;
        while !list.0.is_empty() {
            let kind = list.u8()?;
            let value = list.vec16()?;
            if kind == 0 {
                if host.is_some() {
                    return None;
                }
                host = Some(value);
            }
        }
        let host = host?;
        if host.is_empty() || !host.iter().all(|b| b.is_ascii_graphic()) {
            return None;
        }
        name = Some(String::from_utf8(host.to_vec()).ok()?);
    }
    if hidden {
        return Some(Hello::Hidden);
    }
    Some(name.map_or(Hello::NoName, Hello::Name))
}

/// The extensions that carry an inner ClientHello or an encrypted server name.
const ECH: usize = 0xfe0d;
const ESNI: usize = 0xffce;

/// A minimal ClientHello in one record, naming `name` if given: for tests.
pub fn hello_for(name: Option<&str>) -> Vec<u8> {
    hello_with(name, &[])
}

/// As [`hello_for`], with these extensions (type, data) after the server name: for tests.
pub fn hello_with(name: Option<&str>, more: &[(u16, &[u8])]) -> Vec<u8> {
    let mut extensions = Vec::new();
    if let Some(name) = name {
        let entry_len = 3 + name.len();
        extensions.extend_from_slice(&0u16.to_be_bytes());
        extensions.extend_from_slice(&((2 + entry_len) as u16).to_be_bytes());
        extensions.extend_from_slice(&(entry_len as u16).to_be_bytes());
        extensions.push(0);
        extensions.extend_from_slice(&(name.len() as u16).to_be_bytes());
        extensions.extend_from_slice(name.as_bytes());
    }
    for (kind, data) in more {
        extensions.extend_from_slice(&kind.to_be_bytes());
        extensions.extend_from_slice(&(data.len() as u16).to_be_bytes());
        extensions.extend_from_slice(data);
    }
    // supported_versions, so the server_name isn't the only extension.
    extensions.extend_from_slice(&[0, 43, 0, 3, 2, 3, 4]);
    let mut body = vec![3, 3];
    body.extend_from_slice(&[7; 32]);
    body.push(0);
    body.extend_from_slice(&[0, 2, 0x13, 0x01]);
    body.extend_from_slice(&[1, 0]);
    body.extend_from_slice(&(extensions.len() as u16).to_be_bytes());
    body.extend_from_slice(&extensions);
    let mut handshake = vec![1];
    handshake.extend_from_slice(&(body.len() as u32).to_be_bytes()[1..]);
    handshake.extend_from_slice(&body);
    let mut record = vec![22, 3, 1];
    record.extend_from_slice(&(handshake.len() as u16).to_be_bytes());
    record.extend_from_slice(&handshake);
    record
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same ClientHello as `hello`, its handshake cut across two records at `at`.
    fn split(hello: &[u8], at: usize) -> Vec<u8> {
        let handshake = &hello[5..];
        let mut out = Vec::new();
        for part in [&handshake[..at], &handshake[at..]] {
            out.extend_from_slice(&[22, 3, 1]);
            out.extend_from_slice(&(part.len() as u16).to_be_bytes());
            out.extend_from_slice(part);
        }
        out
    }

    #[test]
    fn reads_the_server_name() {
        let hello = hello_for(Some("github.com"));
        assert_eq!(server_name(&hello), Hello::Name("github.com".into()));
        assert_eq!(server_name(&hello_for(None)), Hello::NoName);
        // What follows the ClientHello is the tunnel's, not the hello's.
        let mut more = hello.clone();
        more.extend_from_slice(b"anything");
        assert_eq!(server_name(&more), Hello::Name("github.com".into()));
    }

    #[test]
    fn waits_for_the_whole_hello_across_reads_and_records() {
        let hello = hello_for(Some("github.com"));
        for n in [0, 1, 4, 5, 6, 40, hello.len() - 1] {
            assert_eq!(server_name(&hello[..n]), Hello::More, "{n}");
        }
        for at in [1, 3, 4, 20, hello.len() - 6] {
            let two = split(&hello, at);
            assert_eq!(server_name(&two), Hello::Name("github.com".into()), "{at}");
            assert_eq!(server_name(&two[..two.len() - 1]), Hello::More, "{at}");
        }
    }

    #[test]
    fn refuses_what_isn_t_a_client_hello() {
        assert_eq!(server_name(b"GET / HTTP/1.1\r\n\r\n"), Hello::NotTls);
        assert_eq!(server_name(b"SSH-2.0-OpenSSH_9.6\r\n"), Hello::NotTls);
        let hello = hello_for(Some("github.com"));
        // Another record type; another handshake message; an empty or oversized record.
        let mut alert = hello.clone();
        alert[0] = 21;
        assert_eq!(server_name(&alert), Hello::NotTls);
        let mut server = hello.clone();
        server[5] = 2;
        assert_eq!(server_name(&server), Hello::NotTls);
        assert_eq!(server_name(&[22, 3, 1, 0, 0]), Hello::NotTls);
        assert_eq!(server_name(&[22, 3, 1, 0x40, 1]), Hello::NotTls);
        // A name with a control character, or a length that runs past its extension.
        let bad = hello_for(Some("github.com\n"));
        assert_eq!(server_name(&bad), Hello::NotTls);
        let mut long = hello.clone();
        let at = long.len() - 7 - 10 - 1;
        long[at] += 1;
        assert_eq!(server_name(&long), Hello::NotTls);
    }

    #[test]
    fn refuses_a_hello_that_hides_its_server() {
        // The outer name is the allowed host's; the server it reaches is in the encrypted part.
        for kind in [0xfe0d, 0xffce] {
            let hello = hello_with(Some("github.com"), &[(kind, &[0, 1, 2, 3])]);
            assert_eq!(server_name(&hello), Hello::Hidden, "{kind:#x}");
        }
        let other = hello_with(Some("github.com"), &[(0x0010, &[0, 3, 2, b'h', b'2'])]);
        assert_eq!(server_name(&other), Hello::Name("github.com".into()));
    }

    #[test]
    fn refuses_a_hello_naming_two_servers() {
        let one = hello_for(Some("github.com"));
        // Repeat the server_name extension, fixing up every length that holds it.
        let ext_start = one.len() - 7 - (4 + 2 + 3 + 10);
        let ext = one[ext_start..one.len() - 7].to_vec();
        let mut two = one[..ext_start].to_vec();
        two.extend_from_slice(&ext);
        two.extend_from_slice(&ext);
        two.extend_from_slice(&one[one.len() - 7..]);
        let grow = ext.len();
        let fix16 = |b: &mut Vec<u8>, at: usize| {
            let v = u16::from_be_bytes([b[at], b[at + 1]]) as usize + grow;
            b[at..at + 2].copy_from_slice(&(v as u16).to_be_bytes());
        };
        fix16(&mut two, 3);
        let hs = u24(&two[6..9]) + grow;
        two[6..9].copy_from_slice(&(hs as u32).to_be_bytes()[1..]);
        fix16(&mut two, ext_start - 2);
        assert_eq!(server_name(&two), Hello::NotTls);
    }
}
