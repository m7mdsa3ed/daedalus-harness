//! `/chat/completions`, as OpenAI, routers and local servers speak it.

use super::{Part, Request, media_type, output_text, unsupported};
use crate::env::AgentEnv;
use crate::error::Failure;
use crate::messages::{kind, parts, role};
use crate::metering::Usage;
use crate::util::{Json, uuid};
use serde_json::{Map, Value, json};
use std::collections::{HashSet, VecDeque};

/// Under which key a part keeps what this provider gave it.
const META: &str = "daedalus";

pub fn body(env: &AgentEnv, request: &Request) -> Result<Value, Failure> {
    let mut body = Map::new();
    let mut set = |key: &str, value: Value| {
        body.insert(key.into(), value);
    };
    set("model", request.model.as_str().into());
    if let Some(max) = request.max_output {
        set("max_tokens", max.into());
    }
    if let Some(temperature) = request.temperature {
        set("temperature", temperature.into());
    }
    if !request.stop.is_empty() {
        set("stop", request.stop.clone().into());
    }
    /* A prefix cache lives on the machine that built it; this is the hint that
       keeps a thread's steps together. Off for an upstream that refuses a
       field it does not know. */
    if let Some(thread) = request.thread.as_ref().filter(|_| env.prompt_cache_key) {
        set("prompt_cache_key", thread.as_str().into());
    }
    if let Some(effort) = request.effort {
        set("reasoning_effort", effort.id().into());
    }
    set("messages", messages(request)?.into());
    if !request.tools.is_empty() {
        let tools: Vec<Value> = request
            .tools
            .iter()
            .map(|t| {
                let mut function = json!({ "name": t.name });
                if let Some(description) = &t.description {
                    function["description"] = description.as_str().into();
                }
                function["parameters"] = t.schema.clone();
                json!({ "type": "function", "function": function })
            })
            .collect();
        set("tools", tools.into());
        set("tool_choice", "auto".into());
    }
    set("stream", true.into());
    set("stream_options", json!({ "include_usage": true }));
    Ok(body.into())
}

fn messages(request: &Request) -> Result<Vec<Value>, Failure> {
    let mut out = Vec::new();
    if let Some(system) = &request.system {
        out.push(json!({ "role": "system", "content": system }));
    }
    for message in &request.messages {
        match role(message) {
            "user" => out.push(user(message)?),
            "assistant" => out.push(assistant(message)),
            "tool" => out.extend(parts(message).iter().filter(|p| kind(p) == "tool-result").map(|p| {
                json!({ "role": "tool", "tool_call_id": p["toolCallId"], "content": output_text(&p["output"]) })
            })),
            _ => out.push(json!({ "role": role(message), "content": message["content"] })),
        }
    }
    Ok(out)
}

fn user(message: &Value) -> Result<Value, Failure> {
    if message["content"].is_string() {
        return Ok(json!({ "role": "user", "content": message["content"] }));
    }
    let shown: Vec<&Value> = parts(message).iter().filter(|p| kind(p) != "text" || p.text("text") != Some("")).collect();
    if let [only] = shown[..]
        && kind(only) == "text"
    {
        return Ok(json!({ "role": "user", "content": only["text"] }));
    }
    let content = shown.into_iter().map(content_part).collect::<Result<Vec<_>, _>>()?;
    Ok(json!({ "role": "user", "content": content }))
}

fn content_part(part: &Value) -> Result<Value, Failure> {
    if kind(part) == "text" {
        return Ok(json!({ "type": "text", "text": part["text"] }));
    }
    let data = part.text("data").unwrap_or_default();
    let media = media_type(part);
    let link = if data.starts_with("http://") || data.starts_with("https://") {
        data.to_string()
    } else {
        format!("data:{media};base64,{data}")
    };
    match media.split('/').next().unwrap_or_default() {
        "image" => Ok(json!({ "type": "image_url", "image_url": { "url": link } })),
        "video" => Ok(json!({ "type": "video_url", "video_url": { "url": link } })),
        "audio" => {
            let format = match media.as_str() {
                "audio/wav" => "wav",
                "audio/mp3" | "audio/mpeg" => "mp3",
                _ => return Err(unsupported(&format!("audio media type {media}"))),
            };
            Ok(json!({ "type": "input_audio", "input_audio": { "data": data, "format": format } }))
        }
        _ if media == "application/pdf" => Ok(json!({
            "type": "file",
            "file": { "filename": part.text("filename").unwrap_or("document.pdf"), "file_data": link },
        })),
        _ => Err(unsupported(&format!("file part media type {media}"))),
    }
}

fn assistant(message: &Value) -> Value {
    if message["content"].is_string() {
        return json!({ "role": "assistant", "content": message["content"] });
    }
    let (mut text, mut thinking, mut calls) = (String::new(), String::new(), Vec::new());
    for part in parts(message) {
        match kind(part) {
            "text" => text.push_str(part.text("text").unwrap_or_default()),
            "reasoning" => thinking.push_str(part.text("text").unwrap_or_default()),
            "tool-call" => {
                let mut call = json!({
                    "id": part["toolCallId"],
                    "type": "function",
                    "function": { "name": part["toolName"], "arguments": part["input"].to_string() },
                });
                // Gemini behind this wire signs its calls, and wants the signature back.
                let signed = part
                    .at(&["providerOptions", META, "thoughtSignature"])
                    .or(part.at(&["providerOptions", "google", "thoughtSignature"]));
                if let Some(signature) = signed {
                    call["extra_content"] = json!({ "google": { "thought_signature": signature } });
                }
                calls.push(call);
            }
            _ => {}
        }
    }
    let content = if text.is_empty() && !calls.is_empty() { Value::Null } else { text.into() };
    let mut out = json!({ "role": "assistant", "content": content });
    if !thinking.is_empty() {
        out["reasoning_content"] = thinking.into();
    }
    if !calls.is_empty() {
        out["tool_calls"] = calls.into();
    }
    out
}

/// Reads `chat.completion.chunk`s into parts.
#[derive(Default)]
pub struct Reader {
    thinking: bool,
    text: bool,
    named: bool,
    finish: Option<String>,
    usage: Usage,
    calls: Calls,
}

impl Reader {
    pub fn read(&mut self, chunk: &Value, out: &mut VecDeque<Part>) {
        if let Some(error) = chunk.get("error").filter(|e| !e.is_null()) {
            self.finish = Some("error".into());
            out.push_back(Part::Error(stream_failure(error)));
            return;
        }
        if !self.named
            && let Some(model) = chunk.text("model").filter(|m| !m.is_empty())
        {
            self.named = true;
            out.push_back(Part::Model(model.into()));
        }
        if let Some(usage) = chunk.get("usage").filter(|u| u.is_object()) {
            self.usage = Usage::from_openai(usage);
        }
        let Some(choice) = chunk.list("choices").first() else { return };
        if let Some(reason) = choice.text("finish_reason") {
            self.finish = Some(
                match reason {
                    "stop" => "stop",
                    "length" => "length",
                    "content_filter" => "content-filter",
                    "function_call" | "tool_calls" => "tool-calls",
                    _ => "other",
                }
                .into(),
            );
        }
        let Some(delta) = choice.get("delta").filter(|d| d.is_object()) else { return };
        let thought = delta.get("reasoning_content").filter(|r| !r.is_null()).or(delta.get("reasoning"));
        if let Some(thought) = thought.and_then(Value::as_str) {
            self.think(thought, out);
        }
        match delta.get("content") {
            Some(Value::String(text)) => self.say(text, out),
            Some(Value::Array(blocks)) => {
                for block in blocks {
                    match kind(block) {
                        "text" => self.say(block.text("text").unwrap_or_default(), out),
                        "thinking" => {
                            let thought: String = block.list("thinking").iter().filter_map(|t| t.text("text")).collect();
                            self.think(&thought, out);
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        let calls = delta.list("tool_calls");
        if !calls.is_empty() {
            self.stop_thinking(out);
        }
        for call in calls {
            self.calls.push(call, out);
        }
    }

    fn think(&mut self, text: &str, out: &mut VecDeque<Part>) {
        if text.is_empty() {
            return;
        }
        if std::mem::take(&mut self.text) {
            out.push_back(Part::TextEnd);
        }
        if !std::mem::replace(&mut self.thinking, true) {
            out.push_back(Part::ThinkingStart(None));
        }
        out.push_back(Part::Thinking(text.into()));
    }

    fn stop_thinking(&mut self, out: &mut VecDeque<Part>) {
        if std::mem::take(&mut self.thinking) {
            out.push_back(Part::ThinkingEnd);
        }
    }

    fn say(&mut self, text: &str, out: &mut VecDeque<Part>) {
        if text.is_empty() {
            return;
        }
        self.stop_thinking(out);
        if !std::mem::replace(&mut self.text, true) {
            out.push_back(Part::TextStart);
        }
        out.push_back(Part::Text(text.into()));
    }

    pub fn end(&mut self, out: &mut VecDeque<Part>) {
        self.stop_thinking(out);
        if std::mem::take(&mut self.text) {
            out.push_back(Part::TextEnd);
        }
        self.calls.finish(out);
        let reason = self.finish.take().unwrap_or_else(|| {
            out.push_back(Part::Error(invalid("Response stream ended without a finish reason.")));
            "error".into()
        });
        out.push_back(Part::Finish { reason, usage: std::mem::take(&mut self.usage) });
    }
}

fn invalid(message: &str) -> Failure {
    Failure::named("AI_InvalidResponseDataError", message)
}

fn stream_failure(error: &Value) -> Failure {
    let message = error.text("message").or(error.as_str()).map_or_else(|| error.to_string(), String::from);
    Failure::named("AI_StreamProviderError", message)
}

/// The tool calls of one answer, put together from their deltas.
///
/// Nothing is finished before the stream ends: arguments that parse can still
/// be the head of longer ones.
#[derive(Default)]
struct Calls {
    calls: Vec<Tracked>,
    /// Deltas that came before the call's name did, by index.
    unnamed: Vec<(i64, Value)>,
    used: HashSet<String>,
}

struct Tracked {
    id: String,
    wire_ids: HashSet<String>,
    index: Option<i64>,
    name: String,
    input: String,
    meta: Option<Value>,
}

enum Found {
    Call(usize),
    New,
    Ambiguous,
}

impl Calls {
    fn push(&mut self, delta: &Value, out: &mut VecDeque<Part>) {
        let index = delta.number("index").map(|n| n as i64);
        let known = |i: i64| self.calls.iter().any(|c| c.index == Some(i));
        let Some(index) = index.filter(|i| !known(*i)) else { return self.track(delta, out) };
        let name = delta.at(&["function", "name"]).cloned();
        let args = delta.at(&["function", "arguments"]).and_then(Value::as_str).unwrap_or_default();
        let at = match self.unnamed.iter().position(|(i, _)| *i == index) {
            Some(at) => at,
            None if name.is_some() => return self.track(delta, out),
            None => {
                self.unnamed.push((index, json!({ "index": index, "function": { "arguments": "" } })));
                self.unnamed.len() - 1
            }
        };
        let held = &mut self.unnamed[at].1;
        for key in ["id", "extra_content"] {
            if held.at(&[key]).is_none()
                && let Some(value) = delta.at(&[key])
            {
                held[key] = value.clone();
            }
        }
        let so_far = held.at(&["function", "arguments"]).and_then(Value::as_str).unwrap_or_default();
        held["function"]["arguments"] = format!("{so_far}{args}").into();
        if let Some(name) = name {
            let (_, mut whole) = self.unnamed.remove(at);
            whole["function"]["name"] = name;
            self.track(&whole, out);
        }
    }

    fn track(&mut self, delta: &Value, out: &mut VecDeque<Part>) {
        let word = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(String::from);
        let raw_name = delta.at(&["function", "name"]);
        let name = word(raw_name);
        let id = word(delta.at(&["id"]));
        let index = delta.number("index").map(|n| n as i64);
        let args = delta.at(&["function", "arguments"]).and_then(Value::as_str);
        match self.find(id.as_deref(), index, name.as_deref(), args) {
            Found::Ambiguous => {}
            Found::Call(at) => {
                let call = &mut self.calls[at];
                call.wire_ids.extend(id);
                if let Some(args) = args {
                    call.input.push_str(args);
                    out.push_back(Part::CallInput);
                }
                call.index = call.index.or(index);
            }
            // Some providers repeat a blank name on a continuation nothing matches.
            Found::New if name.is_none() && raw_name.is_some() => {}
            Found::New => {
                let Some(name) = name else {
                    out.push_back(Part::Error(invalid("Expected 'function.name' to be a string.")));
                    return;
                };
                let own = id.clone().filter(|id| !self.used.contains(id)).unwrap_or_else(uuid);
                self.used.insert(own.clone());
                out.push_back(Part::CallStart { id: own.clone(), name: name.clone() });
                let signature = delta.at(&["extra_content", "google", "thought_signature"]);
                self.calls.push(Tracked {
                    id: own,
                    wire_ids: id.into_iter().collect(),
                    index,
                    name,
                    input: args.unwrap_or_default().into(),
                    meta: signature.map(|s| json!({ META: { "thoughtSignature": s } })),
                });
            }
        }
    }

    /* Which call a delta belongs to. An index settles it, except that some
       providers reuse one across parallel calls: a new name there, or a fresh
       `{` after the last arguments closed, is another call. */
    fn find(&self, id: Option<&str>, index: Option<i64>, name: Option<&str>, args: Option<&str>) -> Found {
        let starts = name.is_some() && args.is_some_and(|a| a.trim_start().starts_with(['{', '[']));
        let empty = args.is_none_or(|a| a.trim().is_empty());
        let at_index: Vec<usize> = self.which(|c| index.is_some() && c.index == index);
        let named: Vec<usize> =
            at_index.iter().copied().filter(|i| name.is_none_or(|n| self.calls[*i].name == n)).collect();
        if let Some(id) = id {
            let with_id = self.which(|c| c.wire_ids.contains(id));
            if !with_id.is_empty() {
                if index.is_none() {
                    let same: Vec<usize> =
                        with_id.into_iter().filter(|i| name.is_none_or(|n| self.calls[*i].name == n)).collect();
                    return self.pick(&same, starts);
                }
                let both: Vec<usize> = named.iter().copied().filter(|i| with_id.contains(i)).collect();
                return match self.pick(&both, starts) {
                    Found::New if name.is_some() => Found::New,
                    Found::New if !at_index.is_empty() => Found::Ambiguous,
                    Found::New => self.pick(&with_id, false),
                    found => found,
                };
            }
            if named.is_empty() || starts {
                return Found::New;
            }
            return self.pick(&named, name.is_some() && empty);
        }
        if !at_index.is_empty() {
            return self.pick(&named, starts);
        }
        if name.is_some() {
            return Found::New;
        }
        self.pick(&self.which(|_| true), false)
    }

    fn which(&self, keep: impl Fn(&Tracked) -> bool) -> Vec<usize> {
        self.calls.iter().enumerate().filter(|(_, c)| keep(c)).map(|(i, _)| i).collect()
    }

    fn pick(&self, among: &[usize], starts: bool) -> Found {
        match among {
            [] => Found::New,
            [only] if !starts => Found::Call(*only),
            _ => {
                let open: Vec<usize> = among.iter().copied().filter(|i| !is_whole(&self.calls[*i].input)).collect();
                match open[..] {
                    [only] => Found::Call(only),
                    [] if starts => Found::New,
                    _ => Found::Ambiguous,
                }
            }
        }
    }

    fn finish(&mut self, out: &mut VecDeque<Part>) {
        for (_, held) in std::mem::take(&mut self.unnamed) {
            self.track(&held, out);
        }
        if self.calls.iter().all(|c| c.index.is_some()) {
            self.calls.sort_by_key(|c| c.index);
        }
        for call in self.calls.drain(..) {
            out.push_back(Part::Call { id: call.id, name: call.name, input: call.input, meta: call.meta });
        }
    }
}

/// Whether the text is an object or array that has closed.
fn is_whole(text: &str) -> bool {
    let text = text.trim_start();
    text.starts_with(['{', '['])
        && serde_json::Deserializer::from_str(text).into_iter::<serde::de::IgnoredAny>().next().is_some_and(|v| v.is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(chunks: &[Value]) -> Vec<Part> {
        let mut reader = Reader::default();
        let mut out = VecDeque::new();
        for chunk in chunks {
            reader.read(chunk, &mut out);
        }
        reader.end(&mut out);
        out.into()
    }
    fn calls(deltas: Value) -> Vec<(String, String, String)> {
        let chunks: Vec<Value> = deltas
            .as_array()
            .unwrap()
            .iter()
            .map(|d| json!({ "choices": [{ "delta": { "tool_calls": [d] } }] }))
            .chain([json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] })])
            .collect();
        read(&chunks)
            .into_iter()
            .filter_map(|p| match p {
                Part::Call { id, name, input, .. } => Some((id, name, input)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn arguments_are_joined_by_index() {
        let got = calls(json!([
            { "index": 0, "id": "a", "function": { "name": "x", "arguments": "{\"p\"" } },
            { "index": 1, "id": "b", "function": { "name": "x", "arguments": "" } },
            { "index": 0, "function": { "arguments": ":1}" } },
            { "index": 1, "function": { "arguments": "{}" } },
        ]));
        assert_eq!(got, [("a".into(), "x".into(), "{\"p\":1}".into()), ("b".into(), "x".into(), "{}".into())]);
    }

    #[test]
    fn a_name_may_come_late_and_an_index_may_be_reused_or_missing() {
        let late = calls(json!([
            { "index": 0, "id": "a", "function": { "arguments": "{" } },
            { "index": 0, "function": { "name": "x", "arguments": "}" } },
        ]));
        assert_eq!(late, [("a".into(), "x".into(), "{}".into())]);
        let reused = calls(json!([
            { "index": 0, "id": "a", "function": { "name": "x", "arguments": "{}" } },
            { "index": 0, "id": "b", "function": { "name": "x", "arguments": "{\"q\":2}" } },
        ]));
        assert_eq!(reused.len(), 2);
        let bare = calls(json!([
            { "id": "a", "function": { "name": "x", "arguments": "{\"p\":" } },
            { "function": { "arguments": "3}" } },
        ]));
        assert_eq!(bare, [("a".into(), "x".into(), "{\"p\":3}".into())]);
    }

    #[test]
    fn a_stream_with_no_ending_is_an_invalid_response() {
        let parts = read(&[json!({ "choices": [{ "delta": { "content": "hi" } }] })]);
        assert!(parts.iter().any(|p| matches!(p, Part::Error(e) if e.name == "AI_InvalidResponseDataError")));
    }
}
