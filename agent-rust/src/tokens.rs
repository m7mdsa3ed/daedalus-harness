//! Counting tokens here, where the provider only bills them.
//!
//! `o200k_base` is exact for OpenAI's models and an estimate for anyone else's;
//! every count is only ever used as a share of what was billed.

use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};

const CACHED: usize = 8192;

thread_local! {
    /* The history is counted again on every step and hardly changes. */
    static COUNTS: RefCell<HashMap<(u64, usize), u64>> = RefCell::default();
}

pub fn count(text: &str) -> u64 {
    if text.is_empty() {
        return 0;
    }
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    let key = (hasher.finish(), text.len());
    COUNTS.with(|counts| {
        if let Some(n) = counts.borrow().get(&key) {
            return *n;
        }
        let n = tiktoken_rs::o200k_base_singleton().encode_ordinary(text).len() as u64;
        let mut counts = counts.borrow_mut();
        if counts.len() >= CACHED {
            counts.clear();
        }
        counts.insert(key, n);
        n
    })
}

/// A chat message: its role, its words and the framing around them.
pub fn count_message(role: &str, text: &str) -> u64 {
    count(role) + count(text) + 3
}

/// A tool block the way OpenAI shows one to its models: as TypeScript.
pub fn count_tools<'a>(tools: impl Iterator<Item = (&'a str, Option<&'a str>, &'a Value)>) -> u64 {
    let mut lines = vec!["namespace functions {".to_string(), String::new()];
    let mut any = false;
    for (name, description, schema) in tools {
        any = true;
        if let Some(description) = description.filter(|d| !d.is_empty()) {
            lines.push(format!("// {description}"));
        }
        let empty = schema.get("properties").and_then(Value::as_object).is_none_or(|p| p.is_empty());
        if empty {
            lines.push(format!("type {name} = () => any;"));
        } else {
            lines.push(format!("type {name} = (_: {{"));
            lines.push(properties(schema, 0));
            lines.push("}) => any;".into());
        }
        lines.push(String::new());
    }
    if !any {
        return 0;
    }
    lines.push("} // namespace functions".into());
    count(&lines.join("\n")) + 9
}

fn properties(schema: &Value, indent: usize) -> String {
    let required = |name: &str| {
        schema.get("required").and_then(Value::as_array).is_some_and(|r| r.iter().any(|n| n.as_str() == Some(name)))
    };
    let pad = " ".repeat(indent);
    let mut lines = Vec::new();
    for (name, param) in schema.get("properties").and_then(Value::as_object).into_iter().flatten() {
        if let Some(description) = param.get("description").and_then(Value::as_str).filter(|_| indent < 2) {
            lines.push(format!("{pad}// {description}"));
        }
        let optional = if required(name) { "" } else { "?" };
        lines.push(format!("{pad}{name}{optional}: {},", type_of(param, indent)));
    }
    lines.join("\n")
}

fn type_of(param: &Value, indent: usize) -> String {
    let choices = param
        .get("enum")
        .and_then(Value::as_array)
        .map(|values| values.iter().map(Value::to_string).collect::<Vec<_>>().join(" | "));
    match param.get("type").and_then(Value::as_str) {
        Some("string") => choices.unwrap_or("string".into()),
        Some("integer" | "number") => choices.unwrap_or("number".into()),
        Some(plain @ ("boolean" | "null")) => plain.into(),
        Some("array") => match param.get("items") {
            Some(items) => format!("{}[]", type_of(items, indent)),
            None => "any[]".into(),
        },
        Some("object") => format!("{{\n{}\n{}}}", properties(param, indent + 2), " ".repeat(indent)),
        _ => "any".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn counts_are_o200k() {
        assert_eq!(count("hello world"), 2);
        assert_eq!(count_message("user", "hello world"), 6);
        let schema = json!({ "type": "object", "properties": { "a": { "type": "string", "enum": ["x", "y"] } } });
        assert!(count_tools([("f", Some("does"), &schema)].into_iter()) > 20);
        assert_eq!(count_tools([].into_iter()), 0);
    }
}
