//! Structs read from a JSON object alone. Serde's derive also takes one from a list of its fields in
//! order, where nothing says which value is which.

use std::fmt;
use std::marker::PhantomData;

use serde::Deserialize;
use serde::de::value::MapAccessDeserializer;
use serde::de::{Deserializer, MapAccess, Visitor};

/// A `T` that was a JSON object.
pub struct Object<T>(pub T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Fields<T>(PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for Fields<T> {
            type Value = Object<T>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<A: MapAccess<'de>>(self, fields: A) -> Result<Object<T>, A::Error> {
                T::deserialize(MapAccessDeserializer::new(fields)).map(Object)
            }
        }
        d.deserialize_map(Fields(PhantomData))
    }
}

/// A field that is an object.
pub fn object<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<T, D::Error> {
    Object::deserialize(d).map(|Object(one)| one)
}

/// A field that is a list of objects.
pub fn objects<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Vec<T>, D::Error> {
    let all = Vec::<Object<T>>::deserialize(d)?;
    Ok(all.into_iter().map(|Object(one)| one).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, PartialEq, Deserialize)]
    struct Pair {
        a: String,
        b: String,
    }

    #[derive(Debug, PartialEq, Deserialize)]
    struct Holds {
        #[serde(deserialize_with = "object")]
        one: Pair,
        #[serde(deserialize_with = "objects")]
        all: Vec<Pair>,
    }

    #[test]
    fn a_struct_is_read_from_an_object_and_never_from_a_list() {
        const PAIR: &str = r#"{"b": "2", "a": "1"}"#;
        // Serde alone takes the list.
        assert!(serde_json::from_str::<Pair>(r#"["1", "2"]"#).is_ok());
        let pair = |text: &str| serde_json::from_str::<Object<Pair>>(text).map(|one| one.0);
        let (a, b) = ("1".to_owned(), "2".to_owned());
        assert_eq!(pair(PAIR).unwrap(), Pair { a, b });
        for not in [
            r#"["1", "2"]"#,
            r#"{"a": "1", "a": "1", "b": "2"}"#,
            r#"{"a": "1"}"#,
            "null",
            r#""1""#,
        ] {
            assert!(pair(not).is_err(), "{not}");
        }
        let holds = |one: &str, all: &str| {
            serde_json::from_str::<Object<Holds>>(&format!(r#"{{"one": {one}, "all": {all}}}"#))
        };
        assert_eq!(holds(PAIR, &format!("[{PAIR}]")).unwrap().0.all.len(), 1);
        assert!(holds(PAIR, "[]").is_ok());
        assert!(holds(r#"["1", "2"]"#, "[]").is_err());
        assert!(holds(PAIR, &format!(r#"[{PAIR}, ["1", "2"]]"#)).is_err());
        assert!(holds(PAIR, PAIR).is_err());
    }
}
