//! Just enough HTTP/1.1: a request or response head, and a request body by its framing.

use std::io::{self, Read, Write};

/// The most a head may take, request or response.
pub const MAX_HEAD: usize = 64 * 1024;
const MAX_HEADERS: usize = 128;
const MAX_CHUNK_LINE: usize = 4096;

/// A stream read through a buffer of its own, so what came after a head isn't lost.
pub struct Input<R> {
    pub inner: R,
    buf: Vec<u8>,
    pos: usize,
}

impl<R: Read> Input<R> {
    pub fn new(inner: R) -> Input<R> {
        Input {
            inner,
            buf: Vec::with_capacity(8192),
            pos: 0,
        }
    }

    /// What has been read from the stream but not yet taken.
    pub fn buffered(&self) -> &[u8] {
        &self.buf[self.pos..]
    }

    fn fill(&mut self) -> io::Result<usize> {
        if self.pos == self.buf.len() {
            self.buf.clear();
            self.pos = 0;
        }
        let start = self.buf.len();
        self.buf.resize(start + 8192, 0);
        let n = loop {
            match self.inner.read(&mut self.buf[start..]) {
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                other => break other,
            }
        };
        self.buf.truncate(start + *n.as_ref().unwrap_or(&0));
        n
    }

    /// Reads up to and including the blank line that ends a head, `MAX_HEAD` at most.
    pub fn read_head(&mut self) -> Result<Vec<u8>, HeadError> {
        loop {
            if let Some(end) = find(self.buffered(), b"\r\n\r\n") {
                let head = self.buffered()[..end + 4].to_vec();
                self.pos += end + 4;
                return Ok(head);
            }
            if self.buffered().len() > MAX_HEAD {
                return Err(HeadError::TooLong);
            }
            match self.fill() {
                Ok(0) => {
                    return Err(if self.buffered().is_empty() {
                        HeadError::Closed
                    } else {
                        HeadError::Malformed
                    });
                }
                Ok(_) => {}
                Err(e) => return Err(HeadError::Io(e)),
            }
        }
    }

    /// One line ending in CRLF, without it, `max` bytes at most.
    fn read_line(&mut self, max: usize) -> io::Result<Vec<u8>> {
        loop {
            if let Some(end) = find(self.buffered(), b"\r\n") {
                let line = self.buffered()[..end].to_vec();
                self.pos += end + 2;
                return Ok(line);
            }
            if self.buffered().len() > max {
                return Err(invalid("a chunk line is too long"));
            }
            if self.fill()? == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
        }
    }

    /// Copies exactly `n` bytes to `to`.
    fn copy_exact(&mut self, mut n: u64, to: &mut impl Write) -> io::Result<()> {
        while n > 0 {
            if self.buffered().is_empty() && self.fill()? == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            let take = self
                .buffered()
                .len()
                .min(usize::try_from(n).unwrap_or(usize::MAX));
            to.write_all(&self.buffered()[..take])?;
            self.pos += take;
            n -= take as u64;
        }
        Ok(())
    }

    /// Copies everything left, what's buffered first, until the stream ends.
    pub fn copy_rest(&mut self, mut each: impl FnMut(&[u8]) -> io::Result<()>) -> io::Result<()> {
        loop {
            if !self.buffered().is_empty() {
                let piece = self.buffered().to_vec();
                self.pos = self.buf.len();
                each(&piece)?;
            }
            if self.fill()? == 0 {
                return Ok(());
            }
        }
    }
}

#[derive(Debug)]
pub enum HeadError {
    Closed,
    TooLong,
    Malformed,
    Io(io::Error),
}

pub fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

fn invalid(what: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, what)
}

/// A parsed request head. Header names are lowercase.
#[derive(Debug, Clone)]
pub struct Request {
    pub method: String,
    pub target: String,
    pub headers: Vec<(String, Vec<u8>)>,
}

impl Request {
    pub fn parse(head: &[u8]) -> Result<Request, &'static str> {
        let mut headers = [httparse::EMPTY_HEADER; MAX_HEADERS];
        let mut req = httparse::Request::new(&mut headers);
        match req.parse(head) {
            Ok(httparse::Status::Complete(_)) => {}
            _ => return Err("a malformed request"),
        }
        if req.version != Some(1) {
            return Err("only HTTP/1.1");
        }
        let method = req.method.ok_or("a malformed request")?.to_owned();
        let target = req.path.ok_or("a malformed request")?.to_owned();
        let headers = req
            .headers
            .iter()
            .map(|h| (h.name.to_ascii_lowercase(), h.value.to_vec()))
            .collect();
        Ok(Request {
            method,
            target,
            headers,
        })
    }

    pub fn all(&self, name: &str) -> impl Iterator<Item = &[u8]> {
        self.headers
            .iter()
            .filter(move |(n, _)| n == name)
            .map(|(_, v)| v.as_slice())
    }

    pub fn has(&self, name: &str) -> bool {
        self.all(name).next().is_some()
    }
}

/// How a request's body ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Framing {
    None,
    Length(u64),
    Chunked,
}

/// The request's framing, refusing any head two parties could read two ways.
pub fn framing(req: &Request) -> Result<Framing, &'static str> {
    let te: Vec<&[u8]> = req.all("transfer-encoding").collect();
    let cl: Vec<&[u8]> = req.all("content-length").collect();
    match (te.as_slice(), cl.as_slice()) {
        ([], []) => Ok(Framing::None),
        ([], [len]) => {
            let len = std::str::from_utf8(len).map_err(|_| "a malformed Content-Length")?;
            if len.is_empty() || len.len() > 18 || !len.bytes().all(|b| b.is_ascii_digit()) {
                return Err("a malformed Content-Length");
            }
            Ok(Framing::Length(
                len.parse().map_err(|_| "a malformed Content-Length")?,
            ))
        }
        ([te], []) if te.eq_ignore_ascii_case(b"chunked") => Ok(Framing::Chunked),
        _ => Err("a body framed in more than one way, or by an unknown coding"),
    }
}

/// Copies the request body from `from` to `to` as `framing` says, a chunked one re-chunked
/// without extensions or trailers, and nothing after it.
pub fn copy_body<R: Read>(
    framing: Framing,
    from: &mut Input<R>,
    to: &mut impl Write,
) -> io::Result<()> {
    match framing {
        Framing::None => Ok(()),
        Framing::Length(n) => from.copy_exact(n, to),
        Framing::Chunked => loop {
            let line = from.read_line(MAX_CHUNK_LINE)?;
            let size = line.split(|b| *b == b';').next().unwrap_or_default();
            let size = std::str::from_utf8(size)
                .ok()
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty() && s.len() <= 15 && s.bytes().all(|b| b.is_ascii_hexdigit())
                })
                .and_then(|s| u64::from_str_radix(s, 16).ok())
                .ok_or_else(|| invalid("a malformed chunk size"))?;
            if size == 0 {
                // Trailers, dropped, up to the blank line.
                loop {
                    if from.read_line(MAX_CHUNK_LINE)?.is_empty() {
                        break;
                    }
                }
                to.write_all(b"0\r\n\r\n")?;
                return Ok(());
            }
            write!(to, "{size:x}\r\n")?;
            from.copy_exact(size, to)?;
            if !from.read_line(2)?.is_empty() {
                return Err(invalid("a chunk doesn't end where its size says"));
            }
            to.write_all(b"\r\n")?;
        },
    }
}

/// The status of a response head, and the head again with `Connection: close` in place of its
/// own connection headers.
pub fn response_head(head: &[u8]) -> Result<(u16, Vec<u8>), &'static str> {
    let mut headers = [httparse::EMPTY_HEADER; MAX_HEADERS];
    let mut res = httparse::Response::new(&mut headers);
    match res.parse(head) {
        Ok(httparse::Status::Complete(_)) => {}
        _ => return Err("a malformed response"),
    }
    let code = res.code.ok_or("a malformed response")?;
    let mut out = Vec::with_capacity(head.len() + 20);
    write!(out, "HTTP/1.1 {code} {}\r\n", res.reason.unwrap_or("")).expect("a Vec takes writes");
    let dropped = connection_named(res.headers.iter().map(|h| (h.name, h.value)));
    for h in res.headers.iter() {
        let name = h.name.to_ascii_lowercase();
        if HOP_BY_HOP.contains(&name.as_str()) || dropped.contains(&name) {
            continue;
        }
        out.extend_from_slice(h.name.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(h.value);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"connection: close\r\n\r\n");
    Ok((code, out))
}

/// Headers that belong to one connection, never passed on.
pub const HOP_BY_HOP: [&str; 8] = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "upgrade",
];

/// The header names a `Connection` header lists, lowercase.
pub fn connection_named<'a>(headers: impl Iterator<Item = (&'a str, &'a [u8])>) -> Vec<String> {
    headers
        .filter(|(n, _)| n.eq_ignore_ascii_case("connection"))
        .flat_map(|(_, v)| {
            String::from_utf8_lossy(v)
                .split(',')
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        })
        .collect()
}

/// A short answer from the proxy itself, closing the connection.
pub fn answer(status: u16, reason: &str, text: &str) -> Vec<u8> {
    format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
        text.len()
    )
    .into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(bytes: &[u8]) -> Input<&[u8]> {
        Input::new(bytes)
    }

    #[test]
    fn reads_a_head_and_keeps_what_follows() {
        let mut i = input(b"GET http://a.loop.internal/x HTTP/1.1\r\nHost: a\r\n\r\nBODY");
        let head = i.read_head().unwrap();
        let req = Request::parse(&head).unwrap();
        assert_eq!(req.method, "GET");
        assert_eq!(req.target, "http://a.loop.internal/x");
        assert_eq!(i.buffered(), b"BODY");
        assert!(matches!(input(b"").read_head(), Err(HeadError::Closed)));
        assert!(matches!(
            input(b"GET / HTTP/1.1\r\n").read_head(),
            Err(HeadError::Malformed)
        ));
        let long = [
            b"GET / HTTP/1.1\r\nx: ".as_slice(),
            &vec![b'a'; MAX_HEAD + 10],
        ]
        .concat();
        assert!(matches!(input(&long).read_head(), Err(HeadError::TooLong)));
    }

    #[test]
    fn refuses_a_body_framed_two_ways() {
        let parse = |h: &str| Request::parse(h.as_bytes()).unwrap();
        let req =
            parse("POST / HTTP/1.1\r\ncontent-length: 5\r\ntransfer-encoding: chunked\r\n\r\n");
        assert!(framing(&req).is_err());
        let req = parse("POST / HTTP/1.1\r\ncontent-length: 5\r\ncontent-length: 5\r\n\r\n");
        assert!(framing(&req).is_err());
        let req = parse("POST / HTTP/1.1\r\ntransfer-encoding: gzip, chunked\r\n\r\n");
        assert!(framing(&req).is_err());
        let req = parse("POST / HTTP/1.1\r\ncontent-length: +5\r\n\r\n");
        assert!(framing(&req).is_err());
        let req = parse("POST / HTTP/1.1\r\nTransfer-Encoding: Chunked\r\n\r\n");
        assert_eq!(framing(&req), Ok(Framing::Chunked));
        let req = parse("POST / HTTP/1.1\r\ncontent-length: 12\r\n\r\n");
        assert_eq!(framing(&req), Ok(Framing::Length(12)));
        assert!(Request::parse(b"GET / HTTP/1.0\r\n\r\n").is_err());
    }

    #[test]
    fn copies_a_body_and_nothing_after_it() {
        let mut out = Vec::new();
        let mut i = input(b"helloGET /smuggled HTTP/1.1\r\n\r\n");
        copy_body(Framing::Length(5), &mut i, &mut out).unwrap();
        assert_eq!(out, b"hello");

        let mut out = Vec::new();
        let mut i = input(b"5;ext=1\r\nhello\r\n1\r\n!\r\n0\r\nx-trailer: 1\r\n\r\nGET /smuggled");
        copy_body(Framing::Chunked, &mut i, &mut out).unwrap();
        assert_eq!(out, b"5\r\nhello\r\n1\r\n!\r\n0\r\n\r\n");

        for bad in [
            &b"5\r\nhelloX\r\n0\r\n\r\n"[..],
            b"zz\r\n",
            b"-1\r\n",
            b"5\r\nhel",
        ] {
            let mut out = Vec::new();
            assert!(copy_body(Framing::Chunked, &mut input(bad), &mut out).is_err());
        }
    }

    #[test]
    fn closes_the_response_s_connection() {
        let (code, head) = response_head(
            b"HTTP/1.1 200 OK\r\nConnection: keep-alive, x-secret-hop\r\nx-secret-hop: 1\r\nKeep-Alive: 5\r\ncontent-length: 2\r\n\r\n",
        )
        .unwrap();
        assert_eq!(code, 200);
        assert_eq!(
            String::from_utf8(head).unwrap(),
            "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n"
        );
    }
}
