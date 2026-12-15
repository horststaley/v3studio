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
        const PART: usize = 8;
        if self.0.len() < PART {
            return !self.0.is_empty() && text.windows(self.0.len()).any(|w| w == self.0);
        }
        self.0
            .windows(PART)
            .any(|part| text.windows(PART).any(|w| w == part))
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        for byte in self.0.iter_mut() {
            // SAFETY: `byte` is a valid, aligned, exclusive reference into the vector.
            unsafe { std::ptr::write_volatile(byte, 0) };
        }
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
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
    fn compares_by_value() {
        let a = Secret::from_string("abc".into());
        assert_eq!(a, Secret::from_string("abc".into()));
        assert_ne!(a, Secret::from_string("abd".into()));
        assert_ne!(a, Secret::from_string("ab".into()));
    }
}
