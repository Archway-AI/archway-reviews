use crate::{Stars, safe_key};
use serde::de::{Error, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::fmt;

pub struct Row {
    pub key: String,
    pub stars: Option<Stars>,
}

#[derive(Deserialize)]
#[serde(field_identifier, rename_all = "lowercase")]
enum Field {
    Scope,
    Id,
    Stars,
}

#[derive(Deserialize)]
struct Text<'a>(#[serde(borrow)] Cow<'a, str>);

fn counts(values: [f64; 5]) -> Option<Stars> {
    for n in values {
        if !(0.0..=9_007_199_254_740_991.0).contains(&n) || n.fract() != 0.0 {
            return None;
        }
    }
    Some(values.map(|n| n as i64))
}

struct Object;

impl<'de> Visitor<'de> for Object {
    type Value = Row;

    fn expecting(&self, out: &mut fmt::Formatter) -> fmt::Result {
        out.write_str("a rating or inventory object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Row, A::Error> {
        // Keep the last value per field, like JSON.parse. Borrow the slices from the
        // bounded file so even a rejected row needs no generic JSON object tree.
        let (mut scope, mut id, mut stars) = (None, None, None);
        while let Some(field) = map.next_key::<Field>()? {
            let value = Some(map.next_value::<&RawValue>()?.get());
            match field {
                Field::Scope => scope = value,
                Field::Id => id = value,
                Field::Stars => stars = value,
            }
        }
        let invalid = || A::Error::custom("invalid subject");
        let Text(scope) =
            serde_json::from_str(scope.ok_or_else(invalid)?).map_err(|_| invalid())?;
        let Text(id) = serde_json::from_str(id.ok_or_else(invalid)?).map_err(|_| invalid())?;
        if !matches!(scope.as_ref(), "product" | "store" | "group") || !safe_key(&id) {
            return Err(invalid());
        }
        let stars = match stars {
            Some(raw) => Some(
                counts(serde_json::from_str(raw).map_err(|_| invalid())?).ok_or_else(invalid)?,
            ),
            None => None,
        };
        let mut key = String::with_capacity(scope.len() + 1 + id.len());
        key.push_str(&scope);
        key.push('/');
        key.push_str(&id);
        Ok(Row { key, stars })
    }
}

impl<'de> Deserialize<'de> for Row {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_map(Object)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rejects_incomplete_and_unsafe_buckets() {
        for bad in [
            json!([]),
            json!([0, 1, 2, 3]),
            json!([0, 1, 2, 3, 4, 5]),
            json!([0, 1, 2, 3, 1.5]),
            json!([0, 1, 2, 3, -1]),
            json!([0, 1, 2, 3, "4"]),
            json!([0, 1, 2, 3, 9_007_199_254_740_992_i64]),
        ] {
            let row = json!({"scope":"product","id":"42","stars":bad});
            assert!(serde_json::from_str::<Row>(&row.to_string()).is_err());
        }
        let row = r#"{"scope":"store","id":"site","stars":[0.0,1.0,2,3,9007199254740991]}"#;
        assert_eq!(
            serde_json::from_str::<Row>(row).unwrap().stars,
            Some([0, 1, 2, 3, 9_007_199_254_740_991])
        );
    }

    #[test]
    fn validates_catalog_identifiers_and_exact_fields() {
        for id in [
            "".to_owned(),
            "x".repeat(129),
            "a\nb".to_owned(),
            "a,b".to_owned(),
        ] {
            let row = json!({"scope":"product","id":id});
            assert!(serde_json::from_str::<Row>(&row.to_string()).is_err());
        }
        for malformed in [
            r#"{"scope":"other","id":"42"}"#,
            r#"{"scope":"store","id":"site","extra":0}"#,
            r#"["group","42"]"#,
        ] {
            assert!(serde_json::from_str::<Row>(malformed).is_err());
        }
        let row = r#"{"scope":"group","id":"gid://example/1.x_-"}"#;
        assert_eq!(
            serde_json::from_str::<Row>(row).unwrap().key,
            "group/gid://example/1.x_-"
        );
    }
}
