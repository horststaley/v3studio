//! JSON as strictly as the store needs it: one value, no key twice in an object, and numbers only as
//! far as an id goes.

use std::fmt;

use serde::de::{Deserialize, Deserializer, Error, MapAccess, SeqAccess, Visitor};

pub enum Json {
    Null,
    /// A whole number from 0 to `u64::MAX`, written in digits alone.
    Count(u64),
    Text(String),
    List(Vec<Json>),
    Object(Object),
    /// `true`, `false` or another number, none of which anything here takes.
    Other,
}

/// An object's members, each to be taken once.
pub struct Object(Vec<(String, Json)>);

impl Json {
    pub fn read(text: &[u8]) -> Option<Json> {
        serde_json::from_slice(text).ok()
    }

    /// How deep its lists and objects go; 0 for neither.
    pub fn depth(&self) -> usize {
        match self {
            Json::List(items) => 1 + items.iter().map(Json::depth).max().unwrap_or(0),
            Json::Object(members) => {
                1 + members.0.iter().map(|(_, v)| v.depth()).max().unwrap_or(0)
            }
            _ => 0,
        }
    }

    pub fn object(self) -> Option<Object> {
        match self {
            Json::Object(members) => Some(members),
            _ => None,
        }
    }

    pub fn text(self) -> Option<String> {
        match self {
            Json::Text(text) => Some(text),
            _ => None,
        }
    }

    pub fn count(self) -> Option<u64> {
        match self {
            Json::Count(count) => Some(count),
            _ => None,
        }
    }

    pub fn list(self) -> Option<Vec<Json>> {
        match self {
            Json::List(items) => Some(items),
            _ => None,
        }
    }

    pub fn texts(self) -> Option<Vec<String>> {
        self.list()?.into_iter().map(Json::text).collect()
    }
}

impl Object {
    /// Takes the member `key` out, if it is there.
    pub fn take(&mut self, key: &str) -> Option<Json> {
        let at = self.0.iter().position(|(name, _)| name == key)?;
        Some(self.0.swap_remove(at).1)
    }

    /// None if a member is left that nothing took: one that nothing here knows.
    pub fn done(self) -> Option<()> {
        self.0.is_empty().then_some(())
    }
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        from.deserialize_any(Any)
    }
}

struct Any;

impl<'de> Visitor<'de> for Any {
    type Value = Json;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("JSON with no key twice in an object")
    }

    fn visit_unit<E>(self) -> Result<Json, E> {
        Ok(Json::Null)
    }

    fn visit_bool<E>(self, _: bool) -> Result<Json, E> {
        Ok(Json::Other)
    }

    fn visit_u64<E>(self, count: u64) -> Result<Json, E> {
        Ok(Json::Count(count))
    }

    fn visit_i64<E>(self, _: i64) -> Result<Json, E> {
        Ok(Json::Other)
    }

    fn visit_f64<E>(self, _: f64) -> Result<Json, E> {
        Ok(Json::Other)
    }

    fn visit_str<E>(self, text: &str) -> Result<Json, E> {
        Ok(Json::Text(text.to_owned()))
    }

    fn visit_string<E>(self, text: String) -> Result<Json, E> {
        Ok(Json::Text(text))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut from: A) -> Result<Json, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = from.next_element()? {
            items.push(item);
        }
        Ok(Json::List(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut from: A) -> Result<Json, A::Error> {
        let mut members: Vec<(String, Json)> = Vec::new();
        while let Some(key) = from.next_key::<String>()? {
            if members.iter().any(|(name, _)| *name == key) {
                // Without the key: these words could reach a log.
                return Err(A::Error::custom("a key twice"));
            }
            members.push((key, from.next_value()?));
        }
        Ok(Json::Object(Object(members)))
    }
}
