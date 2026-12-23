//! The conversation as a model is sent it, and as the store keeps it.
//!
//! A message is the TypeScript runtime's own JSON (`{role, content}` with typed
//! parts), so a session written by one runtime is read by the other.

use crate::util::Json;
use serde_json::{Value, json};
use std::collections::HashSet;

pub fn user(content: impl Into<Value>) -> Value {
    json!({ "role": "user", "content": content.into() })
}

pub fn role(message: &Value) -> &str {
    message.text("role").unwrap_or_default()
}

/// The parts of a message; none for one that is a plain string.
pub fn parts(message: &Value) -> &[Value] {
    message.list("content")
}

pub fn kind(part: &Value) -> &str {
    part.text("type").unwrap_or_default()
}

/// The words of a message.
pub fn text_of(message: &Value) -> String {
    match message.text("content") {
        Some(text) => text.into(),
        None => parts(message).iter().filter_map(|p| p.text("text")).collect(),
    }
}

/// The messages with one result per tool call, the first one kept.
///
/// A stream that sends its ending twice runs a tool twice, and a provider
/// refuses a history with two results for one call: every later turn of the
/// thread would fail. Scoped to the results answering one assistant message,
/// because some models hand out `call-1` again on every step.
pub fn one_result_per_call(messages: Vec<Value>) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(messages.len());
    for mut message in messages {
        if role(&message) == "assistant" {
            seen.clear();
        }
        if role(&message) == "tool"
            && let Some(content) = message["content"].as_array_mut()
        {
            content.retain(|part| {
                kind(part) != "tool-result" || seen.insert(part.text("toolCallId").unwrap_or_default().to_string())
            });
            if content.is_empty() {
                continue;
            }
        }
        out.push(message);
    }
    out
}

/// How many leading messages leave no tool call unanswered: what survives an
/// attempt that died partway. A call with no result is a history most
/// providers refuse, so nothing past the last settled message may be kept.
pub fn settled(messages: &[Value]) -> usize {
    let mut outstanding = HashSet::new();
    let mut keep = 0;
    for (i, message) in messages.iter().enumerate() {
        for part in parts(message) {
            let Some(id) = part.text("toolCallId") else { continue };
            match kind(part) {
                "tool-call" => {
                    outstanding.insert(id);
                }
                "tool-result" => {
                    outstanding.remove(id);
                }
                _ => {}
            }
        }
        if outstanding.is_empty() {
            keep = i + 1;
        }
    }
    keep
}

/// The messages with any call nobody answered taken out, prose kept. A turn cut
/// off by its output limit can end on a call that was never run, and one such
/// call anywhere in a history has every later request refused.
pub fn without_open_calls(mut messages: Vec<Value>) -> Vec<Value> {
    for i in 0..messages.len() {
        let answered: HashSet<String> = messages[i + 1..]
            .iter()
            .take_while(|m| role(m) == "tool")
            .flat_map(parts)
            .filter_map(|p| p.text("toolCallId").map(String::from))
            .collect();
        if role(&messages[i]) == "assistant"
            && let Some(content) = messages[i]["content"].as_array_mut()
        {
            content.retain(|p| kind(p) != "tool-call" || p.text("toolCallId").is_some_and(|id| answered.contains(id)));
        }
    }
    messages.retain(|m| m.get("content").and_then(Value::as_array).is_none_or(|c| !c.is_empty()));
    messages
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(id: &str) -> Value {
        json!({ "role": "assistant", "content": [{ "type": "text", "text": "x" }, { "type": "tool-call", "toolCallId": id }] })
    }
    fn result(id: &str) -> Value {
        json!({ "role": "tool", "content": [{ "type": "tool-result", "toolCallId": id }] })
    }

    #[test]
    fn a_repeated_result_is_dropped_but_a_reused_id_is_not() {
        let kept = one_result_per_call(vec![call("a"), result("a"), result("a"), call("a"), result("a")]);
        assert_eq!(kept, vec![call("a"), result("a"), call("a"), result("a")]);
    }

    #[test]
    fn only_settled_steps_survive() {
        assert_eq!(settled(&[call("a"), result("a"), call("b")]), 2);
        assert_eq!(settled(&[call("a")]), 0);
        let kept = without_open_calls(vec![call("a"), result("a"), call("b")]);
        assert_eq!(kept.len(), 3);
        assert_eq!(settled(&kept), 3);
        assert_eq!(text_of(&kept[2]), "x");
    }
}
