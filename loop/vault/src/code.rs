//! 2-factor codes (RFC 6238), and the setup keys sites give for them: base32 text, or the
//! `otpauth://totp/` link behind a QR code.

use totp_rs::{Algorithm, Builder};

/// Many sites give keys of 10 bytes, fewer than the RFC asks for.
const MIN_SECRET: usize = 10;
const LINK: &str = "otpauth://totp/";

/// A setup key as read: always one that `code` can make codes from.
pub struct Key {
    algorithm: Algorithm,
    digits: u8,
    period: u64,
    secret: Vec<u8>,
}

impl Key {
    /// Reads a setup key as a site shows it or a person pastes it.
    pub fn read(text: &str) -> Option<Key> {
        let text = text.trim_matches(' ');
        match text.split_at_checked(LINK.len()) {
            Some((start, rest)) if start.eq_ignore_ascii_case(LINK) => Key::read_link(rest),
            _ => Some(Key {
                algorithm: Algorithm::SHA1,
                digits: 6,
                period: 30,
                secret: base32(text)?,
            }),
        }
    }

    /// Reads what follows `otpauth://totp/`: a label, which says nothing here, and parameters.
    fn read_link(rest: &str) -> Option<Key> {
        let (mut secret, mut algorithm, mut digits, mut period) = (None, None, None, None);
        let (_, parameters) = rest.split_once('?')?;
        for part in parameters.split('&') {
            let (name, value) = match part.split_once('=') {
                Some((name, value)) => (name, Some(value)),
                None => (part, None),
            };
            let slot = match name {
                "secret" => &mut secret,
                "algorithm" => &mut algorithm,
                "digits" => &mut digits,
                "period" => &mut period,
                _ => continue,
            };
            let value = percent_decoded(value?)?;
            if value.is_empty() || slot.replace(value).is_some() {
                return None;
            }
        }
        Some(Key {
            algorithm: match algorithm.map(|name| name.to_ascii_uppercase()).as_deref() {
                None | Some("SHA1") => Algorithm::SHA1,
                Some("SHA256") => Algorithm::SHA256,
                Some("SHA512") => Algorithm::SHA512,
                Some(_) => return None,
            },
            digits: match digits.as_deref() {
                None | Some("6") => 6,
                Some("7") => 7,
                Some("8") => 8,
                Some(_) => return None,
            },
            period: match period {
                None => 30,
                Some(text) => number_from_1(&text, 300)?,
            },
            secret: base32(&secret?)?,
        })
    }

    /// The code at `time`, in seconds since 1970, with its leading zeros.
    pub fn code(&self, time: u64) -> String {
        Builder::new()
            .with_algorithm(self.algorithm)
            .with_digits(self.digits)
            .with_step_duration(self.period)
            .with_secret(self.secret.clone())
            // `build` refuses the 10-byte keys that many sites give.
            .build_noncompliant()
            .generate(time)
            .to_string()
    }
}

/// A number from 1 to `most` in digits alone, with no leading zero.
pub fn number_from_1(text: &str, most: u64) -> Option<u64> {
    if text.starts_with('0') || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok().filter(|n| (1..=most).contains(n))
}

/// The bytes of a base32 key of any case, with the spaces, `-` and `=` people paste. Bits left over
/// at its end are dropped.
fn base32(text: &str) -> Option<Vec<u8>> {
    let packed = text.replace([' ', '-'], "");
    let (mut bytes, mut bits, mut held) = (Vec::new(), 0u32, 0);
    for letter in packed.trim_end_matches('=').bytes() {
        let value = match letter {
            b'a'..=b'z' => letter - b'a',
            b'A'..=b'Z' => letter - b'A',
            b'2'..=b'7' => letter - b'2' + 26,
            _ => return None,
        };
        bits = (bits << 5) | u32::from(value);
        held += 5;
        if held >= 8 {
            held -= 8;
            bytes.push((bits >> held) as u8);
            bits &= (1 << held) - 1;
        }
    }
    (bytes.len() >= MIN_SECRET).then_some(bytes)
}

/// `text` with each `%XX` as the ASCII sign it stands for; none if one is broken or stands for another
/// sign, or the text has one.
fn percent_decoded(text: &str) -> Option<String> {
    let mut decoded = String::new();
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        let byte = if byte == b'%' {
            let mut digit = || char::from(rest.next()?).to_digit(16);
            u8::try_from(digit()? * 16 + digit()?).ok()?
        } else {
            byte
        };
        if !byte.is_ascii() {
            return None;
        }
        decoded.push(char::from(byte));
    }
    Some(decoded)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code(text: &str, time: u64) -> String {
        Key::read(text).expect("a key").code(time)
    }

    /// Base32 of RFC 6238's seeds: 20, 32 and 64 bytes of `1234567890…`.
    const SEEDS: [(&str, &str); 3] = [
        ("SHA1", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"),
        (
            "SHA256",
            "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA====",
        ),
        (
            "SHA512",
            "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA=",
        ),
    ];

    #[test]
    fn codes_are_the_rfcs_examples() {
        // RFC 6238, Appendix B.
        let examples = [
            (59, ["94287082", "46119246", "90693936"]),
            (1111111109, ["07081804", "68084774", "25091201"]),
            (1111111111, ["14050471", "67062674", "99943326"]),
            (1234567890, ["89005924", "91819424", "93441116"]),
            (2000000000, ["69279037", "90698825", "38618901"]),
            (20000000000, ["65353130", "77737706", "47863826"]),
        ];
        for (time, codes) in examples {
            for ((algorithm, seed), expected) in SEEDS.iter().zip(codes) {
                let link = format!("otpauth://totp/x?secret={seed}&algorithm={algorithm}&digits=8");
                assert_eq!(code(&link, time), expected, "{algorithm} at {time}");
            }
        }
        // The same key as plain text: six digits of the same number.
        assert_eq!(code(SEEDS[0].1, 59), "287082");
        // Also at the end of time.
        assert_eq!(code(SEEDS[0].1, u64::MAX).len(), 6);
    }

    #[test]
    fn a_pasted_key_reads_the_same_however_it_is_written() {
        let plain = code("GEZDGNBVGY3TQOJQ", 59);
        for text in [
            "gezdgnbvgy3tqojq",
            "GEZD GNBV GY3T QOJQ",
            "gezd-gnbv-gy3t-qojq",
            "  GEZDGNBVGY3TQOJQ====  ",
            // 5 bits more than 10 bytes, which are dropped.
            "GEZDGNBVGY3TQOJQA",
            "otpauth://totp/Shop:sam?secret=GEZDGNBVGY3TQOJQ&issuer=Shop",
            "OTPAUTH://TOTP/?&issuer&secret=gezd%20gnbv-gy3t%71ojq%3d&x=%&digits=6&period=30&algorithm=sha1&",
        ] {
            assert_eq!(code(text, 59), plain, "{text}");
        }
        assert_eq!(
            code("otpauth://totp/x?secret=GEZDGNBVGY3TQOJQ&period=60", 119),
            code("GEZDGNBVGY3TQOJQ", 59)
        );
    }

    #[test]
    fn what_no_site_gives_is_no_key() {
        for text in [
            "",
            " ",
            "====",
            "GEZDGNBVGY3TQOJ", // 9 bytes
            "GEZDGNBVGY3TQOJ1",
            "GEZD=GNBVGY3TQOJQ",
            "GEZDGNBVGY3TQOJQ\t",
            "GEZDGNBVGY3TQOJQé",
            "otpauth://hotp/x?secret=GEZDGNBVGY3TQOJQ&counter=1",
            "otpauth://totp?secret=GEZDGNBVGY3TQOJQ",
            "otpauth://totp/x",
            "otpauth://totp/x?issuer=Shop",
            "otpauth://totp/x?SECRET=GEZDGNBVGY3TQOJQ",
            "https://totp/x?secret=GEZDGNBVGY3TQOJQ",
        ] {
            assert!(Key::read(text).is_none(), "{text}");
        }
        for parameters in [
            "secret=GEZDGNBVGY3TQOJQ",
            "secret",
            "digits=",
            "digits",
            "digits=5",
            "digits=9",
            "digits=06",
            "digits=6&digits=6",
            "period=0",
            "period=301",
            "period=030",
            "period=+30",
            "period=30s",
            "algorithm=MD5",
            "algorithm=SHA-1",
            "algorithm=%",
            "algorithm=%5",
            "algorithm=%zz",
            "algorithm=%+1",
            "algorithm=SHA1%C3%A9",
        ] {
            let link = format!("otpauth://totp/x?secret=GEZDGNBVGY3TQOJQ&{parameters}");
            assert!(Key::read(&link).is_none(), "{link}");
        }
        assert!(Key::read("otpauth://totp/x?secret=GEZD+GNBVGY3TQOJQ").is_none());
    }
}
