//! A conversation with one of the server's helpers, kept as the server keeps it: messages of parts,
//! which a running answer is written into as it comes.

use super::model::{list, text};
use serde_json::{Value, json};

#[derive(Default)]
pub struct Chat {
    pub messages: Vec<Value>,
    /// Parts that are written now, by the name the stream calls them.
    writing: Vec<(String, usize)>,
    pub error: Option<String>,
}

impl Chat {
    pub fn new(messages: Vec<Value>) -> Self {
        Self { messages, ..Default::default() }
    }
    pub fn ask(&mut self, id: String, words: &str) {
        self.error = None;
        self.messages.push(json!({"id": id, "role": "user", "parts": [{"type": "text", "text": words}]}));
    }
    /// The last thing that was asked, to ask it again.
    pub fn asked(&self) -> Option<String> {
        let m = self.messages.iter().rev().find(|m| m["role"] == "user")?;
        list(m, "parts").iter().find(|p| p["type"] == "text").map(|p| text(p, "text").to_string())
    }

    fn parts(&mut self) -> &mut Vec<Value> {
        if self.messages.last().is_none_or(|m| m["role"] != "assistant") {
            self.messages.push(json!({"id": format!("answer-{}", self.messages.len()), "role": "assistant", "parts": []}));
        }
        let m = self.messages.last_mut().expect("just made");
        if !m["parts"].is_array() {
            m["parts"] = json!([]);
        }
        m["parts"].as_array_mut().expect("just made")
    }
    fn call(&mut self, id: &str, name: &str) -> &mut Value {
        let parts = self.parts();
        let n = parts.iter().position(|p| p["toolCallId"] == id).unwrap_or_else(|| {
            parts.push(json!({"type": format!("tool-{name}"), "toolCallId": id, "state": "input-streaming"}));
            parts.len() - 1
        });
        &mut parts[n]
    }

    /// Take one part of the stream. Gives whether it changed anything that is drawn.
    pub fn take(&mut self, part: &Value) -> bool {
        let id = text(part, "id");
        match text(part, "type") {
            // A running answer that is joined comes from its beginning again.
            "start" => {
                let name = text(part, "messageId");
                self.writing.clear();
                if !name.is_empty() {
                    match self.messages.iter_mut().find(|m| m["id"] == name) {
                        Some(m) => m["parts"] = json!([]),
                        None => self.messages.push(json!({"id": name, "role": "assistant", "parts": []})),
                    }
                }
            }
            kind @ ("text-start" | "reasoning-start") => {
                let parts = self.parts();
                parts.push(json!({"type": kind.trim_end_matches("-start"), "text": "", "state": "streaming"}));
                let n = parts.len() - 1;
                self.writing.push((id.into(), n));
            }
            "text-delta" | "reasoning-delta" => {
                let Some(n) = self.writing.iter().rev().find(|w| w.0 == id).map(|w| w.1) else { return false };
                let more = text(part, "delta").to_string();
                if let Some(Value::String(t)) = self.parts().get_mut(n).and_then(|p| p.get_mut("text")) {
                    t.push_str(&more)
                }
            }
            "text-end" | "reasoning-end" => {
                let Some(n) = self.writing.iter().rev().find(|w| w.0 == id).map(|w| w.1) else { return false };
                if let Some(p) = self.parts().get_mut(n) {
                    p["state"] = json!("done")
                }
            }
            "tool-input-start" => {
                self.call(text(part, "toolCallId"), text(part, "toolName"));
            }
            kind @ ("tool-input-available" | "tool-input-error") => {
                let call = self.call(text(part, "toolCallId"), text(part, "toolName"));
                (call["state"], call["input"]) = (json!("input-available"), part["input"].clone());
                if kind == "tool-input-error" {
                    (call["state"], call["errorText"]) = (json!("output-error"), part["errorText"].clone());
                }
            }
            "tool-output-available" => {
                let call = self.call(text(part, "toolCallId"), "");
                (call["state"], call["output"]) = (json!("output-available"), part["output"].clone());
            }
            "tool-output-error" | "tool-output-denied" => {
                let call = self.call(text(part, "toolCallId"), "");
                (call["state"], call["errorText"]) = (json!("output-error"), part["errorText"].clone());
            }
            "error" => self.error = Some(text(part, "errorText").to_string()),
            _ => return false,
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_is_written_as_it_comes() {
        let mut c = Chat::new(Vec::new());
        c.ask("u".into(), "hi");
        for p in [
            json!({"type": "start", "messageId": "m"}),
            json!({"type": "start-step"}),
            json!({"type": "reasoning-start", "id": "0"}),
            json!({"type": "reasoning-delta", "id": "0", "delta": "hm"}),
            json!({"type": "reasoning-end", "id": "0"}),
            json!({"type": "tool-input-start", "toolCallId": "t", "toolName": "get_workflow"}),
            json!({"type": "tool-input-available", "toolCallId": "t", "toolName": "get_workflow", "input": {"a": 1}}),
            json!({"type": "tool-output-available", "toolCallId": "t", "output": {"b": 2}}),
            json!({"type": "text-start", "id": "0"}),
            json!({"type": "text-delta", "id": "0", "delta": "Do"}),
            json!({"type": "text-delta", "id": "0", "delta": "ne"}),
        ] {
            c.take(&p);
        }
        assert_eq!(c.messages[1]["parts"], json!([{"type": "reasoning", "text": "hm", "state": "done"}, {"type": "tool-get_workflow", "toolCallId": "t", "state": "output-available", "input": {"a": 1}, "output": {"b": 2}}, {"type": "text", "text": "Done", "state": "streaming"}]));
        assert_eq!(c.asked().as_deref(), Some("hi"));
        // Joined again, it is not said twice.
        c.take(&json!({"type": "start", "messageId": "m"}));
        assert_eq!((c.messages.len(), c.messages[1]["parts"].clone()), (2, json!([])));
        assert!(!c.take(&json!({"type": "text-delta", "id": "9", "delta": "x"})));
        c.take(&json!({"type": "error", "errorText": "no"}));
        assert_eq!(c.error.as_deref(), Some("no"));
    }
}
