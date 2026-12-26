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

    /// Whether `text` holds any 8 bytes in a row of the secret's scanned part (see `scanned`),
    /// or all of a secret shorter than that.
    pub fn appears_in(&self, text: &[u8]) -> bool {
        self.matcher().found_in(text)
    }

    /// `Bearer ` and the secret, for an `Authorization` header: the warden's copy is a secret
    /// too, wiped when dropped, and sized so it never grows and leaves one behind.
    pub fn bearer(&self) -> Secret {
        let mut header = Vec::with_capacity(b"Bearer ".len() + self.0.len());
        header.extend_from_slice(b"Bearer ");
        header.extend_from_slice(&self.0);
        Secret(header)
    }

    /// The part of the secret a text must quote 8 bytes of to quote it: a JWT's signature, as
    /// its header is fixed, its claims are readable and guessable, GitHub's prefix names only
    /// the App, and none of them gives anyone the token; or all of anything else.
    fn scanned(&self) -> &[u8] {
        jwt_signature(&self.0).unwrap_or(&self.0)
    }

    /// A matcher for many texts: it sorts the scanned part's 8-byte windows once.
    pub fn matcher(&self) -> Matcher<'_> {
        let mut parts: Vec<[u8; PART]> = self
            .scanned()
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

/// The fewest base64url characters a JWT's signature has for the JWT to be scanned by its
/// signature: an HS256 one has 43, an RS256 one 342. Below it, the whole secret is scanned.
const MIN_SIGNATURE: usize = 32;

/// The signature of `secret` if it is a compact JWT, `<header>.<claims>.<signature>`, alone or
/// after GitHub's `ghs_<app>_`: three parts split by `.`, a JWE's five not among them, each
/// base64url, the header starting `eyJ` (a JSON object), and the signature at least
/// `MIN_SIGNATURE` long. Anything else, another prefix among it, is None.
fn jwt_signature(secret: &[u8]) -> Option<&[u8]> {
    let mut parts = secret.split(|b| *b == b'.');
    let (Some(first), Some(claims), Some(signature), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return None;
    };
    let header = match first.strip_prefix(b"ghs_") {
        None => first,
        Some(app) => {
            let digits = app.iter().take_while(|b| b.is_ascii_digit()).count();
            app[digits..].strip_prefix(b"_").filter(|_| digits > 0)?
        }
    };
    let base64url = |part: &[u8]| {
        !part.is_empty()
            && part
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
    };
    (header.starts_with(b"eyJ")
        && base64url(header)
        && base64url(claims)
        && base64url(signature)
        && signature.len() >= MIN_SIGNATURE)
        .then_some(signature)
}

/// Finds any 8 bytes in a row of a secret's scanned part, or a secret shorter than that whole.
/// Sorted, so a 256 KiB text against a 4 KiB secret costs a binary search per byte; wiped when
/// dropped, since it holds the secret.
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

    /// `{"alg":"RS256","typ":"JWT"}`, the header every RS256 JWT shares.
    const RS256: &str = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9";

    /// A made-up signature as long as an RS256 one, different for each `seed`.
    fn signature(seed: u32) -> String {
        const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut state = seed.wrapping_mul(2_654_435_761).wrapping_add(1);
        (0..342)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                ALPHABET[(state % 64) as usize] as char
            })
            .collect()
    }

    /// Made-up claims in the shape of GitHub's, for installation `n`.
    fn claims(n: u32) -> String {
        format!("eyJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMzYwMCwiaW5zdCI6{n:06}fQ")
    }

    fn stateless(n: u32) -> String {
        format!("ghs_42_{RS256}.{}.{}", claims(n), signature(n))
    }

    #[test]
    fn a_jwt_is_found_by_its_signature_alone() {
        let token = stateless(1);
        let secret = Secret::from_string(token.clone());
        let sig = signature(1);
        assert!(secret.appears_in(format!("..{token}..").as_bytes()));
        assert!(secret.appears_in(format!("x{}x", &sig[100..108]).as_bytes()));
        assert!(secret.appears_in(&sig.as_bytes()[334..]));
        assert!(!secret.appears_in(format!("x{}x", &sig[100..107]).as_bytes()));
        // What gives no one the token: the header every RS256 JWT shares, its claims and other
        // tokens', GitHub's prefix, and where they meet the signature.
        for shared in [
            RS256.to_owned(),
            format!("ghs_42_{RS256}.{}", claims(1)),
            format!("{RS256}.{}.{}", claims(1), signature(2)),
            stateless(2),
            format!("ghs_42_{RS256}.{}.{}", claims(1), signature(2)),
            format!("{}.{}", claims(1), &sig[..7]),
        ] {
            assert!(!secret.appears_in(shared.as_bytes()), "{shared}");
        }
        // And as JSON's escapes hide the bytes, for the scans that decode an answer first.
        let quoted = serde_json::json!({ "body": stateless(2), "sig": &sig[10..18] });
        assert!(!crate::studio::quotes(&quoted["body"], &secret.matcher()));
        assert!(crate::studio::quotes(&quoted, &secret.matcher()));
        // The App's own JWT, which has no prefix, the same.
        let app = Secret::from_string(format!("{RS256}.{}.{}", claims(3), signature(3)));
        assert!(!app.appears_in(stateless(1).as_bytes()));
        assert!(app.appears_in(&signature(3).as_bytes()[..8]));
    }

    #[test]
    fn a_matcher_is_sized_once() {
        for secret in [stateless(1), classic()] {
            let secret = Secret::from_string(secret);
            let matcher = secret.matcher();
            assert_eq!(matcher.parts.capacity(), matcher.parts.len());
        }
        let matcher = Secret::from_string(stateless(1)).matcher().parts.len();
        assert_eq!(matcher, 342 - (PART - 1));
    }

    #[test]
    fn githubs_prefix_is_no_part_of_what_is_scanned() {
        // Every token of the App has it, so it says nothing of this one.
        let token = format!("ghs_1234567_{RS256}.{}.{}", claims(1), signature(1));
        let secret = Secret::from_string(token);
        assert_eq!(secret.scanned(), signature(1).as_bytes());
        assert!(!secret.appears_in(b"ghs_1234567_"));
        assert!(!secret.appears_in(format!("ghs_1234567_{}", &stateless(2)[7..]).as_bytes()));
        assert!(secret.appears_in(&signature(1).as_bytes()[..8]));
        // Any other prefix might be secret, so a token with one is scanned whole.
        for prefix in [
            "ghp_42_",
            "ghs__",
            "ghs_42",
            "ghs_4x2_",
            " ghs_42_",
            "secret.ghs_42_",
        ] {
            let token = format!("{prefix}{RS256}.{}.{}", claims(1), signature(1));
            assert!(jwt_signature(token.as_bytes()).is_none(), "{token}");
            assert!(Secret::from_string(token).appears_in(RS256.as_bytes()));
        }
    }

    #[test]
    fn what_isnt_a_jwt_is_scanned_whole() {
        let sig = signature(1);
        for token in [
            // A signature too short to stand for the token.
            format!("{RS256}.{}.{}", claims(1), &sig[..MIN_SIGNATURE - 1]),
            // A JWE's five parts.
            format!("{RS256}.{}.{}.{}.{}", claims(1), sig, sig, sig),
            // No JSON header.
            format!("ghs_42_{}.{}.{}", &RS256[3..], claims(1), sig),
            // A part that isn't base64url.
            format!("{RS256}.{}.{}+", claims(1), sig),
            format!("{RS256}=.{}.{}", claims(1), sig),
            format!("{RS256}..{sig}"),
            format!("{RS256}.{}.", claims(1)),
        ] {
            assert!(jwt_signature(token.as_bytes()).is_none(), "{token}");
            assert!(Secret::from_string(token).appears_in(RS256.as_bytes()));
        }
        let shortest = format!("{RS256}.{}.{}", claims(1), &sig[..MIN_SIGNATURE]);
        assert!(!Secret::from_string(shortest).appears_in(RS256.as_bytes()));
        let odd: [&[u8]; 7] = [
            b"",
            b".",
            b"..",
            b"eyJ",
            b"eyJ.eyJ.",
            b"\xffeyJ.a.b",
            b"...",
        ];
        for odd in odd {
            assert!(jwt_signature(odd).is_none());
            let _ = Secret::new(odd.to_vec()).appears_in(b"eyJ.eyJ.");
        }
    }

    /// A made-up token in GitHub's older shape, 40 characters with no JWT in it.
    fn classic() -> String {
        format!("ghs_{}", &signature(9)[..36])
    }

    #[test]
    fn a_classic_token_is_found_as_before() {
        let token = classic();
        let secret = Secret::from_string(token.clone());
        assert_eq!(token.len(), 40);
        assert!(secret.appears_in(format!("..{token}..").as_bytes()));
        assert!(secret.appears_in(format!("..{}..", &token[..8]).as_bytes()));
        assert!(secret.appears_in(format!("..{}..", &token[28..]).as_bytes()));
        assert!(!secret.appears_in(format!("..{}..", &token[..7]).as_bytes()));
        assert!(!secret.appears_in(RS256.as_bytes()));
    }

    /// The rule before JWTs were scanned by their signature: any 8 bytes in a row of the secret.
    fn whole(secret: &[u8], text: &[u8]) -> bool {
        if secret.len() < PART {
            return !secret.is_empty() && text.windows(secret.len()).any(|w| w == secret);
        }
        text.windows(PART)
            .any(|w| secret.windows(PART).any(|s| s == w))
    }

    proptest::proptest! {
        #[test]
        fn a_secret_without_a_jwt_is_found_as_before(
            secret in proptest::collection::vec(proptest::prelude::any::<u8>(), 0..48),
            text in proptest::collection::vec(proptest::prelude::any::<u8>(), 0..96),
            at in 0usize..96,
        ) {
            proptest::prop_assume!(jwt_signature(&secret).is_none());
            let s = Secret::new(secret.clone());
            proptest::prop_assert_eq!(s.appears_in(&text), whole(&secret, &text));
            // With a run of the secret put in the text.
            let mut text = text;
            let at = at.min(text.len());
            let run = &secret[..secret.len().min(PART)];
            text.splice(at..at, run.iter().copied());
            proptest::prop_assert_eq!(s.appears_in(&text), !secret.is_empty());
        }

        #[test]
        fn a_jwt_is_found_by_any_eight_bytes_of_its_signature(
            seed in 0u32..1_000_000,
            other in 0u32..1_000_000,
            from in 0usize..334,
            len in 8usize..40,
        ) {
            proptest::prop_assume!(seed != other);
            let s = Secret::from_string(stateless(seed));
            let sig = signature(seed);
            let fragment = &sig[from..(from + len).min(sig.len())];
            proptest::prop_assert_eq!(s.appears_in(fragment.as_bytes()), fragment.len() >= PART);
            let another = stateless(other);
            proptest::prop_assert_eq!(
                s.appears_in(another.as_bytes()),
                whole(sig.as_bytes(), another.as_bytes())
            );
        }
    }
}
