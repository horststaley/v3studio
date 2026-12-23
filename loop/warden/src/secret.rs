//! A credential held in memory: it never prints, and is wiped when dropped.

use serde::{Serialize, Serializer};

/// A token, ticket or key. `Debug` shows only that it's there; it has no `Display`, so it can't
/// reach a log line or an error by `format!`. It serializes as itself, for the one reply that
/// carries it to the caller who asked.
pub struct Secret(Vec<u8>);

impl Secret {
    pub fn new(bytes: Vec<u8>) -> Self {
        Secret(bytes)
    }

    pub fn from_string(text: String) -> Self {
        Secret(text.into_bytes())
    }

    pub fn expose(&self) -> &[u8] {
        &self.0
    }

    /// The secret as text, or None if it isn't UTF-8.
    pub fn expose_str(&self) -> Option<&str> {
        std::str::from_utf8(&self.0).ok()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Whether `text` holds the secret or any 8 bytes of it in a row.
    pub fn appears_in(&self, text: &[u8]) -> bool {
        self.matcher().found_in(text)
    }

    /// Whether `text` holds the whole secret in a row. An empty secret is in nothing.
    pub fn is_within(&self, text: &[u8]) -> bool {
        !self.0.is_empty() && text.windows(self.0.len()).any(|w| w == self.0.as_slice())
    }

    /// `Bearer ` and the secret, for an `Authorization` header: the warden's copy is a secret
    /// too, wiped when dropped, and sized so it never grows and leaves one behind.
    pub fn bearer(&self) -> Secret {
        let mut header = Vec::with_capacity(b"Bearer ".len() + self.0.len());
        header.extend_from_slice(b"Bearer ");
        header.extend_from_slice(&self.0);
        Secret(header)
    }

    /// A matcher for many texts: it sorts the secret's 8-byte windows once.
    pub fn matcher(&self) -> Matcher<'_> {
        let mut parts: Vec<[u8; PART]> = self
            .0
            .windows(PART)
            .map(|part| part.try_into().expect("a window is PART bytes"))
            .collect();
        // Not deduplicated: that would leave windows past the new length, unwiped. The search
        // works the same with repeats.
        parts.sort_unstable();
        Matcher {
            secret: &self.0,
            parts,
        }
    }
}

const PART: usize = 8;

/// Finds any 8 bytes of a secret in a row, or a secret shorter than that whole. Sorted, so a
/// 256 KiB text against a 4 KiB secret costs a binary search per byte; wiped when dropped,
/// since it holds the secret.
pub struct Matcher<'a> {
    secret: &'a [u8],
    parts: Vec<[u8; PART]>,
}

impl Matcher<'_> {
    pub fn found_in(&self, text: &[u8]) -> bool {
        if self.secret.len() < PART {
            return !self.secret.is_empty()
                && text.windows(self.secret.len()).any(|w| w == self.secret);
        }
        text.windows(PART).any(|w| {
            self.parts
                .binary_search_by(|part| part.as_slice().cmp(w))
                .is_ok()
        })
    }
}

impl Drop for Matcher<'_> {
    fn drop(&mut self) {
        wipe(self.parts.as_flattened_mut());
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

/// Zeroes `bytes` in a way the compiler won't leave out, for a secret's working copy.
pub fn wipe(bytes: &mut [u8]) {
    for byte in bytes.iter_mut() {
        // SAFETY: `byte` is a valid, aligned, exclusive reference into the slice.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(redacted)")
    }
}

impl PartialEq for Secret {
    /// In constant time, so a comparison doesn't say how much of a guess was right.
    fn eq(&self, other: &Self) -> bool {
        self.0.len() == other.0.len()
            && self
                .0
                .iter()
                .zip(&other.0)
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0
    }
}

impl Eq for Secret {}

impl Clone for Secret {
    fn clone(&self) -> Self {
        Secret(self.0.clone())
    }
}

impl Serialize for Secret {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.expose_str() {
            Some(text) => serializer.serialize_str(text),
            None => Err(serde::ser::Error::custom("a secret that isn't UTF-8")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_prints_itself() {
        let secret = Secret::from_string("ghs_abc".into());
        assert_eq!(format!("{secret:?}"), "Secret(redacted)");
        assert_eq!(serde_json::to_string(&secret).unwrap(), "\"ghs_abc\"");
    }

    #[test]
    fn finds_any_eight_bytes_of_itself() {
        let secret = Secret::new(b"ghs_0123456789abcdefXYZ".to_vec());
        assert!(secret.appears_in(b"..ghs_0123456789abcdefXYZ.."));
        assert!(secret.appears_in(b"xx9abcdefX"));
        assert!(secret.appears_in(b"cdefXYZ ghs_0123"));
        assert!(!secret.appears_in(b"cdefXYZ ghs_012"));
        assert!(!secret.appears_in(b""));
        // Repeated blocks: every window is kept (and wiped), and any is found.
        let repeated = Secret::new(b"abcdefghabcdefghabcdefgh".to_vec());
        assert!(repeated.appears_in(b"..cdefghab.."));
        assert!(!repeated.appears_in(b"..cdefghxx.."));
        let short = Secret::new(b"abc".to_vec());
        assert!(short.appears_in(b"xabcx"));
        assert!(!short.appears_in(b"xabx"));
        assert!(!Secret::new(Vec::new()).appears_in(b"anything"));
        // Long against long stays quick: 4 KiB against 256 KiB.
        let long = Secret::new((0..4096u32).map(|i| (i * 7 % 251) as u8).collect());
        let started = std::time::Instant::now();
        assert!(!long.appears_in(&vec![b'z'; 256 * 1024]));
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    #[test]
    fn is_within_a_text_only_whole() {
        let secret = Secret::new(b"eyJhbGci.payload.signature".to_vec());
        assert!(secret.is_within(b"eyJhbGci.payload.signature"));
        assert!(secret.is_within(b"ghs_1_eyJhbGci.payload.signature.."));
        // A shared header, or all of it but one byte, isn't the secret.
        assert!(!secret.is_within(b"ghs_1_eyJhbGci.other.sig"));
        assert!(!secret.is_within(b"eyJhbGci.payload.signatur"));
        assert!(!secret.is_within(b"yJhbGci.payload.signature"));
        assert!(!secret.is_within(b""));
        assert!(!Secret::new(Vec::new()).is_within(b"anything"));
        assert!(!Secret::new(Vec::new()).is_within(b""));
    }

    #[test]
    fn makes_a_header_that_is_a_secret_too() {
        let header = Secret::new(b"ghs_0123456789abcdef".to_vec()).bearer();
        assert_eq!(header.expose_str(), Some("Bearer ghs_0123456789abcdef"));
        // Sized exactly, so building it left no outgrown copy behind.
        assert_eq!(header.0.capacity(), header.0.len());
        assert_eq!(format!("{header:?}"), "Secret(redacted)");
    }

    #[test]
    fn compares_by_value() {
        let a = Secret::from_string("abc".into());
        assert_eq!(a, Secret::from_string("abc".into()));
        assert_ne!(a, Secret::from_string("abd".into()));
        assert_ne!(a, Secret::from_string("ab".into()));
    }
}
