use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use std::{fmt, sync::LazyLock};

pub(crate) static SCHEMAS: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("schema.json")).expect("bundled schema"));
/// Arrays and objects may nest at most 64 levels, the top-level value counting as one, the limit of
/// @rolebook/http's parseStrictJson. The field is the level of the value being read.
struct Strict(usize);
impl Strict {
    fn within<E: de::Error>(&self) -> Result<(), E> {
        if self.0 > 64 {
            return Err(E::custom("JSON nesting exceeds 64"));
        }
        Ok(())
    }
}
impl<'de> DeserializeSeed<'de> for Strict {
    type Value = Value;
    fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<Value, D::Error> {
        d.deserialize_any(self)
    }
}
impl<'de> Visitor<'de> for Strict {
    type Value = Value;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("bounded JSON without duplicate keys")
    }
    fn visit_bool<E: de::Error>(self, v: bool) -> Result<Value, E> {
        Ok(Value::Bool(v))
    }
    fn visit_i64<E: de::Error>(self, v: i64) -> Result<Value, E> {
        Ok(Value::Number(v.into()))
    }
    fn visit_u64<E: de::Error>(self, v: u64) -> Result<Value, E> {
        Ok(Value::Number(v.into()))
    }
    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Value, E> {
        Number::from_f64(v)
            .map(Value::Number)
            .ok_or_else(|| E::custom("nonfinite number"))
    }
    fn visit_str<E: de::Error>(self, v: &str) -> Result<Value, E> {
        Ok(Value::String(v.into()))
    }
    fn visit_string<E: de::Error>(self, v: String) -> Result<Value, E> {
        Ok(Value::String(v))
    }
    fn visit_unit<E: de::Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Value, A::Error> {
        self.within()?;
        let mut values = Vec::new();
        while let Some(v) = a.next_element_seed(Strict(self.0 + 1))? {
            values.push(v)
        }
        Ok(Value::Array(values))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Value, A::Error> {
        self.within()?;
        let mut values = Map::new();
        while let Some(key) = a.next_key::<String>()? {
            if values.contains_key(&key) {
                return Err(de::Error::custom("duplicate key"));
            }
            values.insert(key, a.next_value_seed(Strict(self.0 + 1))?);
        }
        Ok(Value::Object(values))
    }
}
pub(crate) fn parse(raw: &[u8]) -> Result<Value, crate::Error> {
    let mut d = serde_json::Deserializer::from_slice(raw);
    let value = Strict(1)
        .deserialize(&mut d)
        .map_err(|_| crate::Error::Protocol("invalid JSON"))?;
    d.end()
        .map_err(|_| crate::Error::Protocol("trailing JSON"))?;
    Ok(value)
}
pub(crate) fn valid_date(v: &str) -> bool {
    let b = v.as_bytes();
    if b.len() < 20
        || b.get(4) != Some(&b'-')
        || b.get(7) != Some(&b'-')
        || b.get(10) != Some(&b'T')
        || b.get(13) != Some(&b':')
        || b.get(16) != Some(&b':')
    {
        return false;
    }
    for i in [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18] {
        if !b[i].is_ascii_digit() {
            return false;
        }
    }
    if &v[17..19] > "59" {
        return false;
    }
    let mut end = 19;
    if b.get(end) == Some(&b'.') {
        end += 1;
        let start = end;
        while b.get(end).is_some_and(u8::is_ascii_digit) {
            end += 1;
        }
        if !(1..=3).contains(&(end - start)) {
            return false;
        }
    }
    let tz = &b[end..];
    if tz != b"Z"
        && !(tz.len() == 6
            && matches!(tz[0], b'+' | b'-')
            && tz[3] == b':'
            && [1, 2, 4, 5].iter().all(|i| tz[*i].is_ascii_digit()))
    {
        return false;
    }
    chrono::DateTime::parse_from_rfc3339(v).is_ok()
}
const MAX_VALIDATION_DEPTH: usize = 256;

pub(crate) fn valid(name: &str, value: &Value) -> bool {
    matches(&SCHEMAS[name], value, 0)
}
fn matches(schema: &Value, v: &Value, depth: usize) -> bool {
    if depth > MAX_VALIDATION_DEPTH {
        return false;
    }
    if schema.as_object().is_some_and(|s| s.is_empty()) {
        return true;
    }
    if let Some(r) = schema["$ref"].as_str() {
        return matches(&SCHEMAS[r.rsplit('/').next().unwrap_or("")], v, depth + 1);
    }
    if let Some(branches) = schema["oneOf"].as_array() {
        return branches.iter().filter(|s| matches(s, v, depth + 1)).count() == 1;
    }
    if let Some(c) = schema.get("const")
        && c != v
    {
        return false;
    }
    if let Some(values) = schema["enum"].as_array()
        && !values.contains(v)
    {
        return false;
    }
    match schema["type"].as_str() {
        Some("object") => {
            let Some(obj) = v.as_object() else {
                return false;
            };
            if (obj.len() as u64) < schema["minProperties"].as_u64().unwrap_or(0) {
                return false;
            }
            if schema["required"].as_array().is_some_and(|keys| {
                keys.iter()
                    .any(|key| !obj.contains_key(key.as_str().unwrap_or("")))
            }) {
                return false;
            }
            obj.iter().all(|(key, child)| {
                if let Some(s) = schema["properties"].get(key) {
                    matches(s, child, depth + 1)
                } else {
                    match schema.get("additionalProperties") {
                        Some(Value::Bool(false)) => false,
                        Some(s @ Value::Object(_)) => matches(s, child, depth + 1),
                        _ => true,
                    }
                }
            })
        }
        Some("array") => v.as_array().is_some_and(|a| {
            (a.len() as u64) >= schema["minItems"].as_u64().unwrap_or(0)
                && (a.len() as u64) <= schema["maxItems"].as_u64().unwrap_or(u64::MAX)
                && a.iter().all(|x| matches(&schema["items"], x, depth + 1))
        }),
        Some("string") => v.as_str().is_some_and(|s| {
            let len = s.encode_utf16().count() as u64;
            len >= schema["minLength"].as_u64().unwrap_or(0)
                && len <= schema["maxLength"].as_u64().unwrap_or(u64::MAX)
                && (schema["format"] != "date-time" || valid_date(s))
        }),
        Some("boolean") => v.is_boolean(),
        Some("integer") => v.as_i64().is_some_and(|n| {
            n >= schema["minimum"].as_i64().unwrap_or(i64::MIN)
                && n <= schema["maximum"].as_i64().unwrap_or(i64::MAX)
        }),
        Some("null") => v.is_null(),
        _ => false,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshot_matches_server() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/http/openapi.json");
        if path.exists() {
            let server: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            assert_eq!(*SCHEMAS, server["components"]["schemas"]);
        }
    }
    #[test]
    fn strict_parser_and_contract() {
        for raw in [
            r#"{"allowed":false,"allowed":true,"code":"ALLOWED"}"#,
            r#"{} {}"#,
            r#"{"x":NaN}"#,
            r#""\ud800""#,
        ] {
            assert!(parse(raw.as_bytes()).is_err());
        }
        let deep = format!("{}0{}", "[".repeat(66), "]".repeat(66));
        assert!(parse(deep.as_bytes()).is_err());
        assert!(!valid(
            "AuthorizeResult",
            &serde_json::json!({"allowed":false,"code":"ALLOWED"})
        ));
        assert!(!valid(
            "Ref",
            &serde_json::json!({"type":"user","id":"😀".repeat(65)})
        ));
        assert!(valid_date("2027-01-01T00:00:00.1Z"));
        assert!(!valid_date("2027-01-01T00:00:00.1234Z"));
    }
    // Arrays and objects may nest 64 levels, the top-level value counting as one, as in
    // @rolebook/http's parseStrictJson and the Python SDK, whether or not the innermost one is empty.
    #[test]
    fn nesting_bound_is_64_levels() {
        let shapes: [fn(usize) -> String; 4] = [
            |n| format!("{}{}", "[".repeat(n), "]".repeat(n)),
            |n| format!("{}{{}}{}", r#"{"a":"#.repeat(n - 1), "}".repeat(n - 1)),
            |n| format!("{}0{}", "[".repeat(n), "]".repeat(n)),
            |n| format!("{}0{}", r#"{"a":"#.repeat(n), "}".repeat(n)),
        ];
        for shape in shapes {
            assert!(parse(shape(64).as_bytes()).is_ok());
            assert!(parse(shape(65).as_bytes()).is_err());
        }
    }
}
