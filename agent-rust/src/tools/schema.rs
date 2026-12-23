//! Holding a call's input to its tool's schema.
//!
//! Only our own tools' schemas come here, so this reads what those use. What it
//! says is shaped like the report the TypeScript runtime gives (zod's), since a
//! model corrects itself from it.

use crate::util::{Json, num};
use serde_json::{Map, Value, json};

/// The input with what the schema does not name taken out, or every reason it
/// does not fit.
pub fn check(schema: &Value, input: &Value) -> Result<Value, String> {
    let mut issues = Vec::new();
    let out = walk(schema, Some(input), &mut Vec::new(), &mut issues);
    if issues.is_empty() {
        return Ok(out);
    }
    Err(serde_json::to_string_pretty(&issues).unwrap_or_default())
}

fn name_of(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

fn walk(schema: &Value, value: Option<&Value>, path: &mut Vec<Value>, issues: &mut Vec<Value>) -> Value {
    let wanted = schema.text("type").unwrap_or_default();
    if let Some(choices) = schema.get("enum").and_then(Value::as_array) {
        if !value.is_some_and(|v| choices.contains(v)) {
            let list: Vec<String> = choices.iter().map(Value::to_string).collect();
            issues.push(json!({
                "code": "invalid_value", "values": choices, "path": path,
                "message": format!("Invalid option: expected one of {}", list.join("|")),
            }));
        }
        return value.cloned().unwrap_or_default();
    }
    let (fits, called) = match wanted {
        "object" => (value.is_some_and(Value::is_object), "object"),
        "array" => (value.is_some_and(Value::is_array), "array"),
        "string" => (value.is_some_and(Value::is_string), "string"),
        "boolean" => (value.is_some_and(Value::is_boolean), "boolean"),
        "number" => (value.is_some_and(Value::is_number), "number"),
        "integer" if value.is_some_and(Value::is_number) => {
            (value.and_then(Value::as_f64).is_some_and(|n| n.fract() == 0.0), "int")
        }
        "integer" => (false, "number"),
        _ => return value.cloned().unwrap_or_default(),
    };
    let Some(value) = value.filter(|_| fits) else {
        issues.push(json!({
            "expected": called, "code": "invalid_type", "path": path,
            "message": format!("Invalid input: expected {called}, received {}", name_of(value)),
        }));
        return Value::Null;
    };
    match value {
        Value::Object(given) => {
            let required = schema.list("required");
            let mut out = Map::new();
            for (key, inner) in schema.get("properties").and_then(Value::as_object).into_iter().flatten() {
                let found = given.get(key);
                if found.is_none() && !required.iter().any(|r| r.as_str() == Some(key)) {
                    continue;
                }
                path.push(key.as_str().into());
                out.insert(key.clone(), walk(inner, found, path, issues));
                path.pop();
            }
            out.into()
        }
        Value::Array(items) => {
            size("array", items.len() as f64, schema, ("minItems", "maxItems"), path, issues);
            let inner = schema.get("items").unwrap_or(&Value::Null);
            let mut out = Vec::new();
            for (i, item) in items.iter().enumerate() {
                path.push(i.into());
                out.push(walk(inner, Some(item), path, issues));
                path.pop();
            }
            out.into()
        }
        Value::Number(n) => {
            let n = n.as_f64().unwrap_or(0.0);
            size("number", n, schema, ("minimum", "maximum"), path, issues);
            if wanted == "integer" { num(n) } else { value.clone() }
        }
        Value::String(text) => {
            size("string", text.chars().count() as f64, schema, ("minLength", "maxLength"), path, issues);
            value.clone()
        }
        _ => value.clone(),
    }
}

fn size(what: &str, n: f64, schema: &Value, keys: (&str, &str), path: &[Value], issues: &mut Vec<Value>) {
    let mut report = |code: &str, key: &str, limit: f64, word: &str, sign: &str| {
        let unit = match what {
            "array" => " items",
            "string" => " characters",
            _ => "",
        };
        let verb = if unit.is_empty() { "be" } else { "have" };
        issues.push(json!({
            "origin": what, "code": code, key: num(limit), "inclusive": true, "path": path,
            "message": format!("Too {word}: expected {what} to {verb} {sign}{}{unit}", num(limit)),
        }));
    };
    if let Some(min) = schema.number(keys.0).filter(|min| n < *min) {
        report("too_small", "minimum", min, "small", ">=");
    }
    if let Some(max) = schema.number(keys.1).filter(|max| n > *max) {
        report("too_big", "maximum", max, "big", "<=");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::definition;

    #[test]
    fn input_is_stripped_or_refused_with_every_reason() {
        let read = definition("read_file").schema;
        assert_eq!(check(&read, &json!({ "path": "a", "extra": 1, "limit": 2.0 })), Ok(json!({ "path": "a", "limit": 2 })));
        let said = check(&read, &json!({ "limit": 0, "offset": "x" })).unwrap_err();
        for words in ["expected string, received undefined", "expected number, received string", "Too small"] {
            assert!(said.contains(words), "{words} not in {said}");
        }
        let todos = definition("write_todos").schema;
        assert!(check(&todos, &json!({ "todos": [] })).unwrap_err().contains("expected array to have >=1 items"));
        let bad = json!({ "todos": [{ "content": "x", "status": "later" }] });
        assert!(check(&todos, &bad).unwrap_err().contains("Invalid option"));
    }
}
