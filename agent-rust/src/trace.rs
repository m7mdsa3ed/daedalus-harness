//! One record per model call: what was billed, and where the prompt went.
//!
//! A provider bills a prompt as one number. The split is counted here from the
//! request as it was sent, and anchored to the bill: the total is the truth,
//! the local counts are its proportions.

use crate::messages::{kind, parts, role};
use crate::metering::generation;
use crate::provider::{Call, Request, ToolSpec};
use crate::tokens::{count, count_message, count_tools};
use crate::util::{Json, num, uuid};
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};

/// One block of the system prompt, by the name a reader sees.
#[derive(Clone)]
pub struct Section {
    pub name: String,
    pub text: String,
}

/// Share `total` out in proportion to `counts`, exactly. With nothing counted,
/// nobody gets a windfall: the last figure is what is left unaccounted for.
fn anchor<const N: usize>(total: u64, counts: [u64; N]) -> ([u64; N], u64) {
    let counted: u64 = counts.iter().sum();
    let mut left = total;
    let mut out = [0; N];
    if counted == 0 {
        return (out, left);
    }
    let factor = total as f64 / counted as f64;
    for (i, n) in counts.iter().enumerate() {
        out[i] = if i == N - 1 { left } else { ((*n as f64 * factor).round() as u64).min(left) };
        left -= out[i];
    }
    (out, left)
}

fn result_text(output: &Value) -> String {
    match output.get("value") {
        Some(Value::String(text)) => text.clone(),
        Some(value) => value.to_string(),
        None => output.to_string(),
    }
}

/* Media is not counted: what it costs is the provider's own formula, and it
   lands in the proportions of the rest. */
fn message_text(message: &Value) -> String {
    if let Some(text) = message.text("content") {
        return text.into();
    }
    parts(message)
        .iter()
        .map(|part| match kind(part) {
            "text" | "reasoning" => part.text("text").unwrap_or_default().into(),
            "tool-call" => call_text(part),
            "tool-result" => result_text(&part["output"]),
            _ => String::new(),
        })
        .collect()
}

fn call_text(part: &Value) -> String {
    format!("{}{}", part.text("toolName").unwrap_or_default(), part["input"])
}

fn block(tools: &[&ToolSpec]) -> u64 {
    count_tools(tools.iter().map(|t| (t.name.as_str(), t.description.as_deref(), &t.schema)))
}

fn tool_items(tools: &[&ToolSpec]) -> Value {
    let mut items: Vec<(&str, u64)> = tools.iter().map(|t| (t.name.as_str(), block(&[t]))).collect();
    items.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
    items.into_iter().map(|(name, tokens)| json!({ "name": name, "tokens": tokens })).collect()
}

/// A section's `##` headings are rows of their own: which topic is the long
/// one is the question the panel is opened with.
fn system_items(sections: &[Section]) -> Value {
    let mut items = Vec::new();
    for Section { name, text } in sections {
        let mut starts: Vec<usize> = text.match_indices("\n## ").map(|(at, _)| at + 1).collect();
        starts.insert(0, 0);
        starts.push(text.len() + 1);
        for pair in starts.windows(2) {
            let chunk = text.get(pair[0]..pair[1] - 1).unwrap_or_default();
            let heading = chunk.strip_prefix("## ").and_then(|c| c.lines().next()).map(str::trim).unwrap_or_default();
            let tokens = count(chunk);
            if tokens > 0 {
                let name = if heading.is_empty() { name.clone() } else { format!("{name} › {heading}") };
                items.push(json!({ "name": name, "tokens": tokens }));
            }
        }
    }
    items.into()
}

/// Numbers a turn's calls, and remembers which prefix it has already said.
#[derive(Default)]
pub struct Tracer {
    steps: RefCell<HashMap<String, u32>>,
    said: RefCell<HashMap<String, u64>>,
    attempts: RefCell<HashMap<String, String>>,
}

fn lane(who: &str, child: Option<&str>) -> String {
    format!("{who}:{}", child.unwrap_or_default())
}

impl Tracer {
    /// A new attempt: ids name the attempt and the step within the turn. Kept
    /// for each of those asking, since a child runs in the middle of its parent.
    pub fn begin(&self, who: &str, child: Option<&str>) {
        self.attempts.borrow_mut().insert(lane(who, child), format!("call-{}", uuid().replace('-', "")));
    }

    /// The `_daedalus/model_call` update for a call that has answered.
    pub fn record(&self, call: &Call, request: &Request, who: &str, child: Option<&str>, sections: &[Section]) -> Value {
        let key = lane(who, child);
        if !self.attempts.borrow().contains_key(&key) {
            self.begin(who, child);
        }
        let step = {
            let mut steps = self.steps.borrow_mut();
            let step = steps.entry(key.clone()).or_default();
            *step += 1;
            *step
        };
        let mut out = json!({
            "callId": format!("{}:{step}", self.attempts.borrow()[&key]),
            "at": call.at,
            "ms": num(call.response_ms.round()),
            "who": who,
        });
        if let Some(child) = child {
            out["childId"] = child.into();
        }
        out["step"] = step.into();
        out["model"] = call.model.as_str().into();
        out["finishReason"] = call.finish.as_str().into();
        out["source"] = "acp".into();
        out["billed"] = call.usage.to_acp();
        if let Some(first) = call.first_output_ms {
            let mut timing = json!({ "ttftMs": num(first.round()) });
            if let Some(g) = generation(call) {
                timing["decodeMs"] = num(g.decode_ms);
                if Some(g.tokens) != call.usage.output {
                    timing["decodeTokens"] = g.tokens.into();
                }
            }
            out["timing"] = timing;
        }
        out["output"] = output(call);
        let calls: Vec<&Value> = call.content.iter().filter(|p| kind(p) == "tool-call").collect();
        if !calls.is_empty() {
            out["called"] = calls.iter().map(|c| c["toolName"].clone()).collect();
            out["toolCallIds"] = calls.iter().map(|c| c["toolCallId"].clone()).collect();
        }
        self.divide(&mut out, call, request, key, sections);
        json!({ "sessionUpdate": "_daedalus/model_call", "call": out })
    }

    fn divide(&self, out: &mut Value, call: &Call, request: &Request, key: String, sections: &[Section]) {
        let (mcp, own): (Vec<&ToolSpec>, Vec<&ToolSpec>) =
            request.tools.iter().partition(|t| t.name.starts_with("mcp__"));
        let whole = block(&request.tools.iter().collect::<Vec<_>>());
        let mcp_tokens = block(&mcp).min(whole);
        let system = request.system.as_deref().unwrap_or_default();
        let system_tokens = if system.is_empty() { 0 } else { count_message("system", system) };
        let (mut user, mut assistant, mut results) = (0, 0, 0);
        let mut by_tool: IndexMap<&str, [u64; 3]> = IndexMap::new();
        for message in &request.messages {
            let tokens = count_message(role(message), &message_text(message));
            match role(message) {
                "assistant" => assistant += tokens,
                "tool" => results += tokens,
                _ => user += tokens,
            }
            for part in parts(message) {
                let Some(name) = part.text("toolName") else { continue };
                let entry = by_tool.entry(name).or_default();
                match kind(part) {
                    "tool-call" => {
                        entry[0] += 1;
                        entry[1] += count(&call_text(part));
                    }
                    "tool-result" => entry[2] += count(&result_text(&part["output"])),
                    _ => {}
                }
            }
        }
        let counts = [system_tokens, whole - mcp_tokens, mcp_tokens, user, assistant, results];
        let ([a, b, c, d, e, f], unknown) = anchor(call.usage.input.unwrap_or(0), counts);
        out["prompt"] = json!({
            "system": a, "tools": b, "mcp": c, "user": d, "assistant": e, "results": f, "unknown": unknown,
        });
        let scale = |n: u64, part: u64, counted: u64| {
            if counted == 0 { 0 } else { (n as f64 * part as f64 / counted as f64).round() as u64 }
        };
        let mut uses: Vec<(&str, u64, u64, u64)> = by_tool
            .into_iter()
            .map(|(name, [calls, args, got])| (name, calls, scale(args, e, assistant), scale(got, f, results)))
            .collect();
        uses.sort_by_key(|(_, _, args, got)| std::cmp::Reverse(args + got));
        if !uses.is_empty() {
            out["toolUse"] = uses
                .into_iter()
                .map(|(name, calls, args, got)| json!({ "name": name, "calls": calls, "args": args, "results": got }))
                .collect();
        }
        /* What the prefix is made of rides the first call, and any after it
           changed: between steps it is the same bytes. */
        let mut hasher = DefaultHasher::new();
        system.hash(&mut hasher);
        request.tools.iter().for_each(|t| t.name.hash(&mut hasher));
        let shape = hasher.finish();
        if self.said.borrow_mut().insert(key, shape) != Some(shape) {
            let named = [Section { name: "System prompt".into(), text: system.into() }];
            out["items"] = json!({
                "system": system_items(if sections.is_empty() { &named } else { sections }),
                "tools": tool_items(&own),
                "mcp": tool_items(&mcp),
            });
        }
    }
}

/// What the answer was: thinking as billed, prose and calls sharing the rest.
fn output(call: &Call) -> Value {
    let (mut text, mut thought, mut calls) = (0, 0, 0);
    for part in &call.content {
        match kind(part) {
            "text" => text += count(part.text("text").unwrap_or_default()),
            "reasoning" => thought += count(part.text("text").unwrap_or_default()),
            "tool-call" => calls += count(&call_text(part)),
            _ => {}
        }
    }
    let reasoning = call.usage.reasoning.unwrap_or(thought);
    if let Some(output) = call.usage.output {
        ([text, calls], _) = anchor(output.saturating_sub(reasoning), [text, calls]);
    }
    json!({ "text": text, "reasoning": reasoning, "toolCalls": calls })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_parts_add_up_to_the_bill() {
        assert_eq!(anchor(100, [1, 1, 1]), ([33, 33, 34], 0));
        assert_eq!(anchor(7, [0, 0]), ([0, 0], 7));
        let request = Request {
            system: Some("intro\n## One\nx\n## Two\ny".into()),
            messages: vec![json!({ "role": "user", "content": "hello" })],
            ..Request::default()
        };
        let mut call = Call::start(&request);
        call.usage.input = Some(1000);
        let tracer = Tracer::default();
        let sections = [Section { name: "Core".into(), text: request.system.clone().unwrap() }];
        let first = tracer.record(&call, &request, "turn", None, &sections);
        let prompt = first["call"]["prompt"].as_object().unwrap();
        assert_eq!(prompt.values().filter_map(Value::as_u64).sum::<u64>(), 1000);
        let names: Vec<_> = first["call"]["items"]["system"].as_array().unwrap().iter().map(|i| i["name"].clone()).collect();
        assert_eq!(names, ["Core", "Core › One", "Core › Two"]);
        let second = tracer.record(&call, &request, "turn", None, &sections);
        assert_eq!(second["call"]["step"], 2);
        assert_eq!(second["call"].get("items"), None);
    }
}
