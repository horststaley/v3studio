//! A credential the proxy adds to requests: it never prints, and is wiped when dropped.

use std::collections::HashSet;
use std::fmt;

/// A header value the proxy adds for a route. `Debug` shows only that it's there, and it has no
/// `Display`, so it can't reach a log line or an error by `format!`.
pub struct Secret(Vec<u8>);

impl Secret {
    pub fn new(bytes: Vec<u8>) -> Secret {
        Secret(bytes)
    }

    pub fn expose(&self) -> &[u8] {
        &self.0
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(redacted)")
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

/// Overwrites `bytes` with zeros in a way the compiler keeps.
pub fn wipe(bytes: &mut [u8]) {
    for b in bytes.iter_mut() {
        // SAFETY: `b` is a valid, aligned, exclusive reference.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

/// How many bytes of a secret in a row count as quoting it: a stream that holds any run this
/// long of the secret is cut, so quoting it in pieces doesn't get it through either.
pub const RUN: usize = 16;

/// Finds any `RUN` bytes of a secret in a row (or all of a shorter one) in a stream read piece
/// by piece, even across two pieces. It keeps the last `RUN - 1` bytes it saw, which are the
/// stream's, not the secret's.
pub struct Scanner {
    runs: HashSet<Vec<u8>>,
    width: usize,
    tail: Vec<u8>,
}

impl Scanner {
    pub fn new(secret: &[u8]) -> Scanner {
        let width = secret.len().min(RUN);
        let runs = if width == 0 {
            HashSet::new()
        } else {
            secret.windows(width).map(<[u8]>::to_vec).collect()
        };
        Scanner {
            runs,
            width,
            tail: Vec::with_capacity(RUN),
        }
    }

    /// How many of a stream's last bytes could still begin a run of the secret that the next
    /// piece completes.
    pub fn holds_back(&self) -> usize {
        self.width.saturating_sub(1)
    }

    /// Whether the stream so far, ending with `piece`, holds a run of the secret.
    pub fn found(&mut self, piece: &[u8]) -> bool {
        let w = self.width;
        if w == 0 {
            return false;
        }
        let mut seam = Vec::with_capacity(self.tail.len() + piece.len().min(w - 1));
        seam.extend_from_slice(&self.tail);
        seam.extend_from_slice(&piece[..piece.len().min(w - 1)]);
        let hit = seam.windows(w).any(|run| self.runs.contains(run))
            || piece.windows(w).any(|run| self.runs.contains(run));
        wipe(&mut seam);
        let keep = w - 1;
        if piece.len() >= keep {
            wipe(&mut self.tail);
            self.tail.clear();
            self.tail.extend_from_slice(&piece[piece.len() - keep..]);
        } else {
            self.tail.extend_from_slice(piece);
            let extra = self.tail.len().saturating_sub(keep);
            self.tail.drain(..extra);
        }
        hit
    }
}

impl Drop for Scanner {
    fn drop(&mut self) {
        wipe(&mut self.tail);
        for run in std::mem::take(&mut self.runs) {
            let mut run = run;
            wipe(&mut run);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prints_as_redacted() {
        let s = Secret::new(b"sk-ant-live-key".to_vec());
        assert_eq!(format!("{s:?}"), "Secret(redacted)");
    }

    #[test]
    fn finds_a_secret_split_anywhere() {
        let secret = b"sk-ant-0123456789";
        let stream = [b"lorem ipsum ".as_slice(), secret, b" dolor"].concat();
        for a in 0..stream.len() {
            for b in a..stream.len() {
                let mut scan = Scanner::new(secret);
                let hit =
                    scan.found(&stream[..a]) | scan.found(&stream[a..b]) | scan.found(&stream[b..]);
                assert!(hit, "split at {a} and {b}");
            }
        }
        // One byte at a time.
        let mut scan = Scanner::new(secret);
        assert!(stream.iter().any(|b| scan.found(std::slice::from_ref(b))));
    }

    #[test]
    fn finds_a_run_of_the_secret_quoted_in_pieces() {
        let secret = b"sk-ant-api03-0123456789abcdefghij";
        let mut scan = Scanner::new(secret);
        assert!(!scan.found(b"sk-ant-api03-01"));
        let mut scan = Scanner::new(secret);
        assert!(scan.found(b"key ends 3456789abcdefghij"));
        // A run split by other bytes isn't one.
        let mut scan = Scanner::new(secret);
        assert!(!scan.found(b"sk-ant-api03-01\r\n23456789abcdef"));
    }
}
