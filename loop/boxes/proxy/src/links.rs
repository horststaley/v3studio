//! Upstreams' URLs in an answer, rewritten to the routes that reach them, so the box's next
//! request goes to a route: a redirect's `Location`, and a registry index that names its
//! download host.

/// Each route's upstream URL and the route's own, longest upstream first.
pub struct Links {
    pairs: Vec<(Vec<u8>, Vec<u8>)>,
    longest: usize,
    /// The bytes an upstream's URL can start with.
    starts: [bool; 256],
}

impl Links {
    /// `pairs`: an upstream's URL (`https://host[:port][/path]`, no `/` at its end) and the
    /// route's (`http://<route>.loop.internal`).
    pub fn new(pairs: impl IntoIterator<Item = (Vec<u8>, Vec<u8>)>) -> Links {
        let mut pairs: Vec<_> = pairs
            .into_iter()
            .filter(|(from, _)| !from.is_empty())
            .collect();
        pairs.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.0.cmp(&b.0)));
        let longest = pairs.first().map_or(0, |(from, _)| from.len());
        let mut starts = [false; 256];
        for (from, _) in &pairs {
            starts[usize::from(from[0])] = true;
        }
        Links {
            pairs,
            longest,
            starts,
        }
    }

    /// A whole URL, such as a `Location`, rewritten if it is under an upstream's.
    pub fn url(&self, url: &[u8]) -> Option<Vec<u8>> {
        let (from, to) = self.pairs.iter().find(|(from, _)| {
            url.starts_with(from) && url.get(from.len()).is_none_or(|b| b"/?#".contains(b))
        })?;
        let mut out = to.clone();
        out.extend_from_slice(&url[from.len()..]);
        Some(out)
    }

    /// The pair whose upstream URL `text` starts with, followed by a boundary; `None` for the
    /// byte after it means `text` ends there, which is a boundary only when `last`.
    fn matching(&self, text: &[u8], last: bool) -> Option<&(Vec<u8>, Vec<u8>)> {
        self.pairs.iter().find(|(from, _)| {
            text.starts_with(from)
                && match text.get(from.len()) {
                    Some(b) => ends_url(*b),
                    None => last,
                }
        })
    }

    pub fn rewriter(&self) -> Rewriter<'_> {
        Rewriter {
            links: self,
            pending: Vec::new(),
        }
    }
}

/// A byte that can end a URL in text: a URL's own byte after an upstream's URL means a longer
/// host, port or path segment, which isn't the upstream's.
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
            if let Some((from, to)) = found {
                out.extend_from_slice(to);
                at += from.len();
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
            r#"{"dl":"http://crates.loop.internal","api":"https://example.org","x":"http://static.loop.internal/other/a","y":"https://index.example.org.evil.test/","z":"https://index.example.org:8443/","b":"http://static.loop.internal/cratesfoo"}"#
        );
        // At the very end, the URL ends there.
        assert_eq!(
            whole(b"see https://index.example.org"),
            b"see http://index.loop.internal"
        );
        assert_eq!(whole(b"\xff\x00https://"), b"\xff\x00https://");
        assert_eq!(whole(b""), b"");
    }

    #[test]
    fn rewrites_the_same_however_the_body_is_split() {
        let text = b"a https://index.example.org/x https://static.example.org/crates\n\
                     https://static.example.org/cratesX https://index.example.orgZ end https://index.example.org";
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
        for other in [
            &b"https://index.example.org.evil.test/"[..],
            b"https://index.example.org:8443/",
            b"https://index.example.org@evil.test/",
            b"http://index.example.org/",
            b"/relative",
            b"x https://index.example.org/",
        ] {
            assert_eq!(l.url(other), None, "{}", String::from_utf8_lossy(other));
        }
        assert_eq!(Links::new([]).url(b"https://index.example.org/"), None);
    }
}
