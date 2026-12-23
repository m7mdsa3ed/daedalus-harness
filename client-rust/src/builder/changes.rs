//! What the assistant proposes, read: the calls of one turn put together, and each sentence about a
//! change taken apart into what is done, to what, and how.

use super::model::{list, text};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

pub const PROPOSAL: &str = "propose_changes";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Does {
    Add,
    Update,
    Remove,
    Connect,
    Disconnect,
    Set,
}
pub const ALL: [Does; 6] = [Does::Add, Does::Update, Does::Remove, Does::Connect, Does::Disconnect, Does::Set];

#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    pub does: Does,
    pub to: String,
    pub how: String,
}

fn unquoted(s: &str) -> String {
    s.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(s).to_string()
}

/// One line of the server's, by its shape. A line of no shape it knows is drawn whole.
pub fn read(line: &str) -> Change {
    type Say = fn(&[&str]) -> (Does, String, String);
    static SHAPES: LazyLock<Vec<(Regex, Say)>> = LazyLock::new(|| {
        let of = |p: &str, say: Say| (Regex::new(p).expect("a shape"), say);
        vec![
            of(r#"^Add (".*?") \((.+)\)$"#, |m| (Does::Add, unquoted(m[1]), m[2].into())),
            of(r#"^Update (".*?")(?::\s*(.+))?$"#, |m| (Does::Update, unquoted(m[1]), m[2].into())),
            of(r"^Remove handler on (.+)$", |m| (Does::Remove, format!("Handler on {}", m[1]), String::new())),
            of(r#"^Remove (".*?")(?: and (.+))?$"#, |m| (Does::Remove, unquoted(m[1]), m[2].into())),
            of(r"^Connect (.+?) -> (.+?)(?: \(was -> (.+)\))?$", |m| (Does::Connect, format!("{} \u{203a} {}", m[1], m[2]), if m[3].is_empty() { String::new() } else { format!("was \u{203a} {}", m[3]) })),
            of(r"^Disconnect (.+?) -> (.+)$", |m| (Does::Disconnect, format!("{} \u{203a} {}", m[1], m[2]), String::new())),
            of(r"^(Add|Replace) handler on (.+?): (.+)$", |m| (if m[1] == "Add" { Does::Add } else { Does::Update }, format!("Handler on {}", m[2]), m[3].into())),
            of(r"^Set (triggers|interrupts): (.+)$", |m| (Does::Set, crate::tools::capital(m[1]), m[2].into())),
            of(r"^On failure: (.+)$", |m| (Does::Set, "On failure".into(), m[1].into())),
            of(r"^Options: (.+)$", |m| (Does::Set, "Options".into(), m[1].into())),
            of(r"^Replace settings \((.*)\)$", |m| (Does::Set, "Settings".into(), format!("replace ({})", m[1]))),
            of(r"^Settings: (.+)$", |m| (Does::Set, "Settings".into(), m[1].into())),
        ]
    });
    let line = line.trim();
    for (shape, say) in SHAPES.iter() {
        if let Some(m) = shape.captures(line) {
            let parts: Vec<&str> = m.iter().map(|p| p.map_or("", |p| p.as_str())).collect();
            let (does, to, how) = say(&parts);
            return Change { does, to, how };
        }
    }
    Change { does: Does::Update, to: line.into(), how: String::new() }
}

/// The name a part of a message calls a tool by, when it is a call.
pub fn tool_of(part: &Value) -> Option<&str> {
    let kind = text(part, "type");
    if kind == "dynamic-tool" { part["toolName"].as_str() } else { kind.strip_prefix("tool-") }
}

pub struct Part {
    pub summary: String,
    pub ops: Vec<Value>,
    /// What the server made of it, once it did.
    pub output: Option<Value>,
}

/// What one turn proposes. Each call builds on the one before it, so together they are one change.
pub struct Group {
    /// Its first call, which stays the first while more come in.
    pub key: String,
    pub parts: Vec<Part>,
    pub refused: Vec<String>,
    /// Nothing more is coming, and every call was answered.
    pub settled: bool,
}

impl Group {
    pub fn ops(&self) -> Vec<Value> {
        self.parts.iter().flat_map(|p| p.ops.iter().cloned()).collect()
    }
    pub fn touched(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for id in self.parts.iter().filter_map(|p| p.output.as_ref()).flat_map(|o| list(o, "touched")).filter_map(Value::as_str) {
            if !out.iter().any(|o| o == id) {
                out.push(id.into())
            }
        }
        out
    }
}

/// Every turn's proposals, by the call they are drawn under, which is the last.
pub fn groups(messages: &[Value], busy: bool) -> Vec<(String, Group)> {
    let mut turns: Vec<Vec<&Value>> = vec![Vec::new()];
    for m in messages {
        if m["role"] == "user" {
            turns.push(Vec::new())
        }
        let turn = turns.last_mut().expect("one is always there");
        turn.extend(list(m, "parts").iter().filter(|p| tool_of(p) == Some(PROPOSAL)));
    }
    let last = turns.len() - 1;
    turns
        .into_iter()
        .enumerate()
        .filter(|(_, calls)| !calls.is_empty())
        .map(|(n, calls)| {
            let open = busy && n == last;
            let (mut parts, mut refused) = (Vec::new(), Vec::new());
            for call in &calls {
                match text(call, "state") {
                    // A call that a turn ended on was never answered.
                    "output-error" | "output-denied" => refused.push(call["errorText"].as_str().unwrap_or("The proposal did not apply").to_string()),
                    state if state != "output-available" && !open => refused.push("The proposal did not apply".into()),
                    state => parts.push(Part {
                        summary: call["input"]["summary"].as_str().unwrap_or("Proposed changes").to_string(),
                        ops: list(&call["input"], "ops").to_vec(),
                        output: (state == "output-available").then(|| call["output"].clone()).filter(Value::is_object),
                    }),
                }
            }
            let settled = !open && parts.iter().all(|p| p.output.is_some());
            (text(calls[calls.len() - 1], "toolCallId").to_string(), Group { key: text(calls[0], "toolCallId").into(), parts, refused, settled })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_line_is_what_is_done_to_what_and_how() {
        let says = |line: &str| {
            let c = read(line);
            (c.does, c.to, c.how)
        };
        let is = |does, to: &str, how: &str| (does, to.to_string(), how.to_string());
        assert_eq!(says("Add \"Wait\" (flow.wait)"), is(Does::Add, "Wait", "flow.wait"));
        assert_eq!(says("Update \"Ask\": config.model, retry"), is(Does::Update, "Ask", "config.model, retry"));
        assert_eq!(says("Update \"Ask\""), is(Does::Update, "Ask", ""));
        assert_eq!(says("Remove \"Old\" and 2 links"), is(Does::Remove, "Old", "2 links"));
        assert_eq!(says("Remove handler on call.done"), is(Does::Remove, "Handler on call.done", ""));
        assert_eq!(says("Connect a.no -> b (was -> c)"), is(Does::Connect, "a.no \u{203a} b", "was \u{203a} c"));
        assert_eq!(says("Disconnect a.out -> b"), is(Does::Disconnect, "a.out \u{203a} b", ""));
        assert_eq!(says("Replace handler on x.y: note"), is(Does::Update, "Handler on x.y", "note"));
        assert_eq!(says("Set triggers: manual"), is(Does::Set, "Triggers", "manual"));
        assert_eq!(says("Replace settings (a, b)"), is(Does::Set, "Settings", "replace (a, b)"));
        assert_eq!(says("Something else"), is(Does::Update, "Something else", ""));
    }

    #[test]
    fn the_calls_of_a_turn_are_one_change() {
        let call = |id: &str, state: &str| json!({"type": "tool-propose_changes", "toolCallId": id, "state": state, "errorText": "no", "input": {"summary": id, "ops": [{"op": id}]}, "output": {"touched": [id, "x"]}});
        let all = [json!({"role": "user", "parts": []}), json!({"role": "assistant", "parts": [call("a", "output-available"), {"type": "text", "text": "t"}, call("b", "output-error"), call("c", "output-available")]}), json!({"role": "user", "parts": []}), json!({"role": "assistant", "parts": [call("d", "input-available")]})];
        let said = groups(&all, true);
        assert_eq!((said.len(), said[0].0.as_str(), said[0].1.key.as_str()), (2, "c", "a"));
        assert_eq!((said[0].1.ops().len(), said[0].1.touched(), said[0].1.refused.clone(), said[0].1.settled), (2, vec!["a".to_string(), "x".into(), "c".into()], vec!["no".to_string()], true));
        assert!(!said[1].1.settled, "it may still build on this one");
        assert_eq!(groups(&all, false)[1].1.refused.len(), 1, "a call nobody answered did not apply");
    }
}
