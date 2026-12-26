use crate::{Stars, safe_key};
use serde::de::{Error, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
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
        let (mut scope, mut id, mut stars) = (None, None, None);
        let invalid = || A::Error::custom("invalid subject");
        while let Some(field) = map.next_key::<Field>()? {
            match field {
                Field::Scope if scope.is_none() => scope = Some(map.next_value::<Text>()?.0),
                Field::Id if id.is_none() => id = Some(map.next_value::<Text>()?.0),
                Field::Stars if stars.is_none() => {
                    stars = Some(counts(map.next_value()?).ok_or_else(invalid)?);
                }
                _ => return Err(A::Error::custom("duplicate field")),
            }
        }
        let scope = scope.ok_or_else(invalid)?;
        let id = id.ok_or_else(invalid)?;
        if !matches!(scope.as_ref(), "product" | "store" | "group") || !safe_key(&id) {
            return Err(invalid());
        }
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
            r#"{"scope":"group","id":"a","id":"b"}"#,
            r#"{"scope":"store","sc\u006fpe":"product","id":"a"}"#,
            r#"{"scope":"group","id":"a","stars":[1,2,3,4,5],"stars":[5,4,3,2,1]}"#,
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
