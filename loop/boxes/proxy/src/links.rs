//! Upstreams' URLs in an answer, rewritten to the routes that reach them, so the box's next
//! request goes to a route: a redirect's `Location`, and a registry index that names its
//! download host.

/// Each route's upstream URL and the route's own, longest upstream first.
pub struct Links {
    pairs: Vec<Pair>,
    longest: usize,
    /// The bytes an upstream's URL can start with, in either case.
    starts: [bool; 256],
}

struct Pair {
    from: Vec<u8>,
    to: Vec<u8>,
    /// Where `from`'s scheme and host end, and its path, if any, starts.
    host_end: usize,
}

impl Pair {
    fn has_path(&self) -> bool {
        self.host_end < self.from.len()
    }

    /// Whether `text` starts with `from`: its scheme and host in either case, its path exactly.
    fn starts(&self, text: &[u8]) -> bool {
        let (from, h) = (&self.from, self.host_end);
        text.len() >= from.len()
            && text[..h].eq_ignore_ascii_case(&from[..h])
            && text[h..from.len()] == from[h..]
    }

    /// Whether `next`, the byte after `from` in a URL (`None` at its end), ends what `from`
    /// names: after a path only a `/` does, as the route's own URL has no path to stand for it.
    fn ends(&self, next: Option<u8>, in_text: bool, last: bool) -> bool {
        match next {
            Some(b) if self.has_path() => b == b'/',
            Some(b) if in_text => ends_url(b),
            Some(b) => b"/?#".contains(&b),
            None => !self.has_path() && last,
        }
    }
}

impl Links {
    /// `pairs`: an upstream's URL (`https://host[:port][/path]`, no `/` at its end) and the
    /// route's (`http://<route>.loop.internal`).
    pub fn new(pairs: impl IntoIterator<Item = (Vec<u8>, Vec<u8>)>) -> Links {
        let mut pairs: Vec<_> = pairs
            .into_iter()
            .filter(|(from, _)| !from.is_empty())
            .map(|(from, to)| {
                let after_scheme = from
                    .windows(3)
                    .position(|w| w == b"://")
                    .map_or(0, |i| i + 3);
                let host_end = from[after_scheme..]
                    .iter()
                    .position(|b| *b == b'/')
                    .map_or(from.len(), |i| after_scheme + i);
                Pair { from, to, host_end }
            })
            .collect();
        pairs.sort_by(|a, b| {
            b.from
                .len()
                .cmp(&a.from.len())
                .then_with(|| a.from.cmp(&b.from))
        });
        let longest = pairs.first().map_or(0, |p| p.from.len());
        let mut starts = [false; 256];
        for p in &pairs {
            starts[usize::from(p.from[0].to_ascii_lowercase())] = true;
            starts[usize::from(p.from[0].to_ascii_uppercase())] = true;
        }
        Links {
            pairs,
            longest,
            starts,
        }
    }

    /// A whole URL, such as a `Location`, rewritten if it is under an upstream's. One with no
    /// scheme (`//host/...`) came from an https host, so it is read as https.
    pub fn url(&self, url: &[u8]) -> Option<Vec<u8>> {
        let with_scheme;
        let url = match url.strip_prefix(b"//") {
            Some(rest) if !rest.starts_with(b"/") => {
                with_scheme = [&b"https:"[..], url].concat();
                &with_scheme[..]
            }
            _ => url,
        };
        let p = self
            .pairs
            .iter()
            .find(|p| p.starts(url) && p.ends(url.get(p.from.len()).copied(), false, true))?;
        let mut out = p.to.clone();
        out.extend_from_slice(&url[p.from.len()..]);
        Some(out)
    }

    /// The pair whose upstream URL `text` starts with, followed by a boundary; `None` for the
    /// byte after it means `text` ends there, which is a boundary only when `last`.
    fn matching(&self, text: &[u8], last: bool) -> Option<&Pair> {
        self.pairs
            .iter()
            .find(|p| p.starts(text) && p.ends(text.get(p.from.len()).copied(), true, last))
    }

    pub fn rewriter(&self) -> Rewriter<'_> {
        Rewriter {
            links: self,
            pending: Vec::new(),
        }
    }
}

/// A byte that can end a URL's host in text: a URL's own byte after an upstream's host means a
/// longer host or a port, which isn't the upstream's.
fn ends_url(b: u8) -> bool {
    b"/?#\"'<>,;)]}\\ \t\r\n".contains(&b)
}

/// Rewrites a body that arrives in pieces, as `Links` would rewrite it whole.
pub struct Rewriter<'a> {
    links: &'a Links,
    /// What came in but isn't decided yet: it may start an upstream's URL.
    pending: Vec<u8>,
}

impl Rewriter<'_> {
    /// Takes the next piece and appends to `out` what is decided.
    pub fn push(&mut self, piece: &[u8], out: &mut Vec<u8>) {
        self.pending.extend_from_slice(piece);
        self.run(false, out);
    }

    /// The body has ended: appends the rest to `out`.
    pub fn finish(&mut self, out: &mut Vec<u8>) {
        self.run(true, out);
    }

    fn run(&mut self, last: bool, out: &mut Vec<u8>) {
        let text = &self.pending;
        // Short of the end, a match is decided only with the longest URL and the byte after it
        // in hand.
        let need = self.links.longest + 1;
        let mut at = 0;
        while at < text.len() {
            if !last && text.len() - at < need {
                break;
            }
            let found = if self.links.starts[usize::from(text[at])] {
                self.links.matching(&text[at..], last)
            } else {
                None
            };
            if let Some(p) = found {
                out.extend_from_slice(&p.to);
                at += p.from.len();
            } else {
                out.push(text[at]);
                at += 1;
            }
        }
        self.pending.drain(..at);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn links() -> Links {
        Links::new([
            (
                b"https://static.example.org/crates".to_vec(),
                b"http://crates.loop.internal".to_vec(),
            ),
            (
                b"https://static.example.org".to_vec(),
                b"http://static.loop.internal".to_vec(),
            ),
            (
                b"https://index.example.org".to_vec(),
                b"http://index.loop.internal".to_vec(),
            ),
        ])
    }

    fn whole(text: &[u8]) -> Vec<u8> {
        let links = links();
        let mut r = links.rewriter();
        let mut out = Vec::new();
        r.push(text, &mut out);
        r.finish(&mut out);
        out
    }

    #[test]
    fn rewrites_an_upstream_s_urls_and_nothing_else() {
        let text = br#"{"dl":"https://static.example.org/crates","api":"https://example.org","x":"https://static.example.org/other/a","y":"https://index.example.org.evil.test/","z":"https://index.example.org:8443/","b":"https://static.example.org/cratesfoo"}"#;
        assert_eq!(
            String::from_utf8(whole(text)).unwrap(),
            r#"{"dl":"http://static.loop.internal/crates","api":"https://example.org","x":"http://static.loop.internal/other/a","y":"https://index.example.org.evil.test/","z":"https://index.example.org:8443/","b":"http://static.loop.internal/cratesfoo"}"#
        );
        // At the very end, the URL ends there.
        assert_eq!(
            whole(b"see https://index.example.org"),
            b"see http://index.loop.internal"
        );
        assert_eq!(whole(b"\xff\x00https://"), b"\xff\x00https://");
        // A path goes on only past a `/`: the route has no path of its own to stand for the
        // upstream's, so anything else after it keeps the upstream's URL, here the one with no
        // path.
        assert_eq!(
            whole(b"https://static.example.org/crates;v=1 https://static.example.org/crates/a,b"),
            b"http://static.loop.internal/crates;v=1 http://crates.loop.internal/a,b"
        );
        let only_crates = Links::new([(
            b"https://static.example.org/crates".to_vec(),
            b"http://crates.loop.internal".to_vec(),
        )]);
        let mut out = Vec::new();
        let mut r = only_crates.rewriter();
        r.push(
            br#""https://static.example.org/crates;v=1" "https://static.example.org/crates""#,
            &mut out,
        );
        r.finish(&mut out);
        assert_eq!(
            out,
            br#""https://static.example.org/crates;v=1" "https://static.example.org/crates""#
        );
        // A host and scheme in either case are the upstream's; a path only as it is.
        assert_eq!(
            whole(b"HTTPS://Index.Example.ORG/X https://static.example.org/CRATES/a"),
            b"http://index.loop.internal/X http://static.loop.internal/CRATES/a"
        );
        assert_eq!(whole(b""), b"");
    }

    #[test]
    fn rewrites_the_same_however_the_body_is_split() {
        let text = b"a https://index.example.org/x https://static.example.org/crates\n\
                     https://static.example.org/cratesX https://index.example.orgZ HTTPS://STATIC.example.org/crates/a \
                     https://static.example.org/crates;v end https://index.example.org";
        let want = whole(text);
        let links = links();
        for a in 0..text.len() {
            for b in a..text.len() {
                let mut r = links.rewriter();
                let mut out = Vec::new();
                for piece in [&text[..a], &text[a..b], &text[b..]] {
                    r.push(piece, &mut out);
                    assert!(r.pending.len() <= links.longest, "{a} {b}");
                }
                r.finish(&mut out);
                assert_eq!(out, want, "split at {a} and {b}");
            }
        }
        let mut r = links.rewriter();
        let mut out = Vec::new();
        for b in text {
            r.push(std::slice::from_ref(b), &mut out);
        }
        r.finish(&mut out);
        assert_eq!(out, want);
    }

    #[test]
    fn rewrites_a_whole_url() {
        let l = links();
        assert_eq!(
            l.url(b"https://static.example.org/crates/a/1/download")
                .unwrap(),
            b"http://crates.loop.internal/a/1/download"
        );
        assert_eq!(
            l.url(b"https://index.example.org?x=1").unwrap(),
            b"http://index.loop.internal?x=1"
        );
        assert_eq!(
            l.url(b"https://index.example.org").unwrap(),
            b"http://index.loop.internal"
        );
        assert_eq!(
            l.url(b"HTTPS://STATIC.EXAMPLE.ORG/crates/a/1/download")
                .unwrap(),
            b"http://crates.loop.internal/a/1/download"
        );
        // With no scheme, as an https host meant it.
        assert_eq!(
            l.url(b"//static.example.org/crates/a").unwrap(),
            b"http://crates.loop.internal/a"
        );
        // A path's own URL goes to the route only past a `/`: the route's own URL would name
        // the path with a `/` after it, which may be another.
        assert_eq!(
            l.url(b"https://static.example.org/crates").unwrap(),
            b"http://static.loop.internal/crates"
        );
        let only_v1 = Links::new([(
            b"https://api.example.org/v1".to_vec(),
            b"http://api.loop.internal".to_vec(),
        )]);
        for kept in [
            &b"https://api.example.org/v1"[..],
            b"https://api.example.org/v1?x=1",
            b"https://api.example.org/v1;x",
            b"https://api.example.org/V1/a",
        ] {
            assert_eq!(only_v1.url(kept), None, "{}", String::from_utf8_lossy(kept));
        }
        assert_eq!(
            only_v1.url(b"https://api.example.org/v1/a?x=1").unwrap(),
            b"http://api.loop.internal/a?x=1"
        );
        for other in [
            &b"https://index.example.org.evil.test/"[..],
            b"https://index.example.org:8443/",
            b"https://index.example.org@evil.test/",
            b"http://index.example.org/",
            b"/relative",
            b"x https://index.example.org/",
            b"///index.example.org/",
            b"//index.example.org.evil.test/",
        ] {
            assert_eq!(l.url(other), None, "{}", String::from_utf8_lossy(other));
        }
        assert_eq!(Links::new([]).url(b"https://index.example.org/"), None);
    }
}
