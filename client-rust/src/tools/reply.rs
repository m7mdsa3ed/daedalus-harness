//! What an MCP server answered, out of the envelope it came in, and the parts of any answer that are
//! not words. A port of mcpAnswer in client/src/lib/tools/mcp.ts.

use super::{Tool, answer, output, stringify};
use serde_json::Value;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Reply {
    pub text: String,
    /// The half meant for a program, when the server sent one.
    pub structured: Value,
    /// The server said it failed, which is not the call failing.
    pub failed: bool,
}

fn words_of(blocks: &[Value]) -> String {
    let one = |b: &Value| {
        let said = b.as_str().or(b["text"].as_str()).or(b["content"]["text"].as_str());
        let named = || b["resource"]["uri"].as_str().or(b["uri"].as_str());
        said.or_else(named).filter(|t| !t.trim().is_empty()).map(str::to_string)
    };
    blocks.iter().filter_map(one).collect::<Vec<_>>().join("\n\n")
}

fn read(value: &Value) -> Reply {
    let structured = ["structuredContent", "structured_content"].iter().map(|k| &value[*k]).find(|v| !v.is_null()).cloned().unwrap_or_default();
    let error = &value["error"];
    let failed = value["isError"] == true || value["is_error"] == true || !error.is_null();
    let inner = &value["result"];
    if inner.is_string() || inner.is_array() || inner.is_object() {
        let held = read(inner);
        return Reply { text: held.text, structured: if held.structured.is_null() { structured } else { held.structured }, failed: failed || held.failed };
    }
    let text = match value.as_array().or(value["content"].as_array()) {
        Some(blocks) => words_of(blocks),
        None if !error.is_null() => stringify(error),
        None => stringify(value),
    };
    Reply { text, structured, failed }
}

pub fn reply(tool: &Tool) -> Reply {
    said(tool, output)
}

/// The same with all of its words: what is read as data cannot be cut.
pub fn whole_reply(tool: &Tool) -> Reply {
    said(tool, answer)
}

fn said(tool: &Tool, words: fn(&Tool) -> String) -> Reply {
    let mut reply = read(&tool.raw_output);
    if reply.text.trim().is_empty() {
        reply.text = words(tool);
    }
    reply.failed |= tool.failed();
    reply
}

fn is_media(block: &Value) -> bool {
    matches!(block["type"].as_str(), Some("image" | "audio" | "resource" | "resource_link"))
}

/// The pictures, sounds and files in an answer: where the adapter put them, else in the envelope.
pub fn media(tool: &Tool) -> Vec<&Value> {
    let shown: Vec<&Value> = tool.content.iter().map(|b| &b["content"]).filter(|b| is_media(b)).collect();
    if !shown.is_empty() {
        return shown;
    }
    let raw = &tool.raw_output;
    [raw, &raw["content"], &raw["result"], &raw["result"]["content"]].into_iter().find_map(Value::as_array).into_iter().flatten().filter(|b| is_media(b)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    fn of(raw_output: Value) -> Tool {
        Tool { raw_output, ..Default::default() }
    }

    #[test]
    fn an_answer_is_read_out_of_its_envelope() {
        let blocks = json!({"content": [{"type": "text", "text": "a"}, {"type": "image", "data": "AAAA", "mimeType": "image/png"}, {"type": "text", "text": "b"}], "structuredContent": {"n": 1}});
        for raw in [blocks.clone(), json!({"result": blocks, "error": null})] {
            let tool = of(raw);
            assert_eq!(reply(&tool), Reply { text: "a\n\nb".into(), structured: json!({"n": 1}), failed: false });
            assert_eq!(media(&tool).len(), 1);
        }
        assert!(reply(&of(json!({"content": [{"type": "text", "text": "no"}], "isError": true}))).failed);
        assert_eq!(reply(&of(json!({"result": null, "error": "gone"}))), Reply { text: "gone".into(), structured: Value::Null, failed: true });
    }
}
