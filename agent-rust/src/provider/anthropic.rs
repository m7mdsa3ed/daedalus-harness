//! `/messages`, as Anthropic and the gateways in front of it speak it.

use super::{Part, Request, media_type, output_text, unsupported};
use crate::env::Effort;
use crate::error::Failure;
use crate::messages::{kind, parts, role};
use crate::metering::Usage;
use crate::util::Json;
use serde_json::{Map, Value, json};
use std::collections::VecDeque;

/// What a model takes, by its id. `agent/` reads the same table out of the AI
/// SDK (`getModelCapabilities`), so a new model family is added in both.
struct Model {
    max_output: u64,
    structured: bool,
    /// Thinks as much as it judges, rather than to a budget.
    adaptive: bool,
    /// Refuses `temperature`.
    fixed_sampling: bool,
    xhigh: bool,
    /// Thinking cannot be turned off.
    always_thinks: bool,
    /// Takes `between_tools`, the least thinking there is.
    between_tools: bool,
    /// One of Anthropic's own, whose thinking comes signed and can be sent back.
    known: bool,
}

const MODERN: Model = Model {
    max_output: 128_000,
    structured: true,
    adaptive: true,
    fixed_sampling: true,
    xhigh: true,
    always_thinks: false,
    between_tools: false,
    known: true,
};
const OLD: Model = Model {
    max_output: 4_096,
    structured: false,
    adaptive: false,
    fixed_sampling: false,
    xhigh: false,
    ..MODERN
};

fn model(id: &str) -> Model {
    let is = |name: &str| id.contains(name);
    let family = |name: &str| is(&format!("{name}-")) || is(&format!("{name}@"));
    if is("claude-sonnet-5-5") {
        Model { always_thinks: true, between_tools: true, ..MODERN }
    } else if is("claude-opus-5-5") || is("claude-fable-5") {
        Model { always_thinks: true, ..MODERN }
    } else if ["haiku-5-5", "opus-5", "opus-4-8", "opus-4-7", "sonnet-5"].iter().any(|name| is(&format!("claude-{name}"))) {
        MODERN
    } else if is("claude-sonnet-4-6") || is("claude-opus-4-6") {
        Model { fixed_sampling: false, xhigh: false, ..MODERN }
    } else if is("claude-sonnet-4-5") || is("claude-opus-4-5") || is("claude-haiku-4-5") {
        Model { max_output: 64_000, structured: true, ..OLD }
    } else if is("claude-opus-4-1") {
        Model { max_output: 32_000, structured: true, ..OLD }
    } else if family("claude-sonnet-4") {
        Model { max_output: 64_000, ..OLD }
    } else if family("claude-opus-4") {
        Model { max_output: 32_000, ..OLD }
    } else if is("claude-3-haiku") {
        OLD
    } else if is("claude-instant") || is("claude-v2") || is("claude-2") || is("claude-3") {
        Model { known: false, ..OLD }
    } else if is("claude-") {
        // Newer than this table.
        Model { known: false, ..MODERN }
    } else {
        Model { known: false, ..OLD }
    }
}

/// The `thinking` and `effort` a request asks for.
fn thinking(request: &Request, model: &Model) -> (Option<Value>, Option<&'static str>) {
    let Some(effort) = request.effort else {
        /* A model that thinks on its own sends the thought with its text left
           out unless asked for a summary, and an empty thought was drawn. */
        let summarized = request.thread.is_some() && model.adaptive;
        return (summarized.then(|| json!({ "type": "adaptive", "display": "summarized" })), None);
    };
    if effort == Effort::None {
        return match () {
            _ if model.between_tools => (Some(json!({ "type": "between_tools" })), None),
            _ if model.always_thinks => (None, Some("low")),
            _ => (Some(json!({ "type": "disabled" })), None),
        };
    }
    if model.adaptive {
        let level = match effort {
            Effort::Minimal | Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
            Effort::Xhigh if model.xhigh => "xhigh",
            _ => "max",
        };
        return (Some(json!({ "type": "adaptive", "display": "summarized" })), Some(level));
    }
    let share = match effort {
        Effort::Minimal => 0.02,
        Effort::Low => 0.1,
        Effort::Medium => 0.3,
        Effort::High => 0.6,
        Effort::Xhigh => 0.9,
        _ => 0.95,
    };
    let budget = ((model.max_output as f64 * share).round() as u64).clamp(1024, model.max_output);
    (Some(json!({ "type": "enabled", "budget_tokens": budget })), None)
}

pub fn body(request: &Request) -> Result<(Value, Vec<&'static str>), Failure> {
    let model = model(&request.model);
    let mut betas = Vec::new();
    let (thinking, effort) = thinking(request, &model);
    let budget = thinking.as_ref().and_then(|t| t.number("budget_tokens")).unwrap_or(0.0) as u64;
    let mut max = request.max_output.unwrap_or(model.max_output) + budget;
    if model.known {
        max = max.min(model.max_output);
    }
    let mut body = Map::new();
    let mut set = |key: &str, value: Value| {
        body.insert(key.into(), value);
    };
    set("model", request.model.as_str().into());
    set("max_tokens", max.into());
    let thinks = thinking.as_ref().is_some_and(|t| t.text("type") != Some("disabled"));
    if let Some(temperature) = request.temperature.filter(|_| !model.fixed_sampling && !thinks) {
        set("temperature", temperature.clamp(0.0, 1.0).into());
    }
    if !request.stop.is_empty() {
        set("stop_sequences", request.stop.clone().into());
    }
    if let Some(thinking) = thinking {
        set("thinking", thinking);
    }
    if let Some(effort) = effort {
        set("output_config", json!({ "effort": effort }));
    }
    if let Some(system) = &request.system {
        set("system", json!([{ "type": "text", "text": system }]));
    }
    /* Only a model that signs its thinking can be sent it back; another's,
       through a gateway speaking this wire, would be refused or ignored. */
    set("messages", messages(&request.messages, request.thread.is_none() || model.known, &mut betas)?.into());
    if !request.tools.is_empty() {
        let tools: Vec<Value> = request
            .tools
            .iter()
            .map(|t| {
                let mut tool = json!({ "name": t.name });
                if let Some(description) = &t.description {
                    tool["description"] = description.as_str().into();
                }
                tool["input_schema"] = t.schema.clone();
                tool["eager_input_streaming"] = true.into();
                tool
            })
            .collect();
        set("tools", tools.into());
        set("tool_choice", json!({ "type": "auto" }));
        if model.structured {
            betas.push("structured-outputs-2025-11-13");
        }
    }
    set("stream", true.into());
    Ok((body.into(), betas))
}

/// Messages in the two roles this wire has: a tool's answers are the user's,
/// and neighbours of one role are one message.
fn messages(history: &[Value], replay: bool, betas: &mut Vec<&'static str>) -> Result<Vec<Value>, Failure> {
    let mut out: Vec<(&str, Vec<Value>)> = Vec::new();
    for message in history {
        let side = if role(message) == "assistant" { "assistant" } else { "user" };
        let mut content = Vec::new();
        if let Some(text) = message.text("content") {
            content.push(json!({ "type": "text", "text": text }));
        }
        for part in parts(message) {
            match kind(part) {
                "text" if part.text("text") == Some("") => {}
                "text" => content.push(json!({ "type": "text", "text": part["text"] })),
                "file" => content.push(file(part, betas)?),
                "reasoning" if replay => {
                    let meta = part.at(&["providerOptions", "anthropic"]).unwrap_or(&Value::Null);
                    if let Some(signature) = meta.text("signature") {
                        content.push(json!({ "type": "thinking", "thinking": part["text"], "signature": signature }));
                    } else if let Some(data) = meta.text("redactedData") {
                        content.push(json!({ "type": "redacted_thinking", "data": data }));
                    }
                }
                "tool-call" => {
                    let input = &part["input"];
                    let input = if input.is_object() { input.clone() } else { json!({ "rawInvalidInput": input }) };
                    content.push(json!({
                        "type": "tool_use", "id": part["toolCallId"], "name": part["toolName"], "input": input,
                    }));
                }
                "tool-result" => {
                    let output = &part["output"];
                    let mut result = json!({
                        "type": "tool_result", "tool_use_id": part["toolCallId"], "content": output_text(output),
                    });
                    if matches!(output.text("type"), Some("error-text" | "error-json")) {
                        result["is_error"] = true.into();
                    }
                    content.push(result);
                }
                _ => {}
            }
        }
        match out.last_mut() {
            Some((last, held)) if *last == side => held.extend(content),
            _ => out.push((side, content)),
        }
    }
    // The API refuses an answer it is to continue that ends in a space.
    if let Some(("assistant", content)) = out.last_mut()
        && let Some(last) = content.last_mut().filter(|p| kind(p) == "text")
    {
        last["text"] = last.text("text").unwrap_or_default().trim().into();
    }
    out.retain(|(_, content)| !content.is_empty());
    Ok(out.into_iter().map(|(role, content)| json!({ "role": role, "content": content })).collect())
}

fn file(part: &Value, betas: &mut Vec<&'static str>) -> Result<Value, Failure> {
    let media = media_type(part);
    let data = part.text("data").unwrap_or_default();
    let source = if data.starts_with("http://") || data.starts_with("https://") {
        json!({ "type": "url", "url": data })
    } else {
        json!({ "type": "base64", "media_type": media, "data": data })
    };
    if media.starts_with("image") {
        Ok(json!({ "type": "image", "source": source }))
    } else if media == "application/pdf" {
        if !betas.contains(&"pdfs-2024-09-25") {
            betas.push("pdfs-2024-09-25");
        }
        Ok(json!({ "type": "document", "source": source }))
    } else {
        Err(unsupported(&format!("media type: {media}")))
    }
}

/// Reads `/messages` events into parts.
#[derive(Default)]
pub struct Reader {
    block: Option<Block>,
    usage: Map<String, Value>,
    finish: Option<String>,
    output: bool,
    failed: bool,
    over: bool,
}

enum Block {
    Text,
    Thinking,
    Call { id: String, name: String, input: String },
}

impl Reader {
    pub fn read(&mut self, event: &Value, out: &mut VecDeque<Part>) {
        match event.text("type").unwrap_or_default() {
            "message_start" => {
                let message = &event["message"];
                self.count(&message["usage"]);
                if let Some(reason) = message.text("stop_reason") {
                    self.finish = Some(finish(reason));
                }
                if let Some(model) = message.text("model") {
                    out.push_back(Part::Model(model.into()));
                }
            }
            "content_block_start" => self.open(&event["content_block"], out),
            "content_block_delta" => self.delta(&event["delta"], out),
            "content_block_stop" => match self.block.take() {
                Some(Block::Text) => out.push_back(Part::TextEnd),
                Some(Block::Thinking) => out.push_back(Part::ThinkingEnd),
                Some(Block::Call { id, name, input }) => {
                    self.output = true;
                    let input = if input.is_empty() { "{}".into() } else { input };
                    out.push_back(Part::Call { id, name, input, meta: None });
                }
                None => {}
            },
            "message_delta" => {
                self.count(&event["usage"]);
                self.finish = Some(finish(event["delta"].text("stop_reason").unwrap_or_default()));
            }
            "message_stop" => {
                self.over = true;
                let reason = self.finish.take().unwrap_or_else(|| "other".into());
                out.push_back(Part::Finish { reason, usage: Usage::from_anthropic(&self.usage) });
            }
            "error" => {
                self.failed = true;
                out.push_back(Part::Error(self.stream_failure(&event["error"])));
            }
            _ => {}
        }
    }

    /* The API answers 200 and then says it is overloaded. An error before any
       output is the request refused, and is retried like one. */
    fn stream_failure(&self, error: &Value) -> Failure {
        let message = error.text("message").unwrap_or("the model provider returned an error");
        let status = match error.text("type").unwrap_or_default() {
            "overloaded_error" => 529,
            "rate_limit_error" => 429,
            "request_too_large" => 413,
            "authentication_error" => 401,
            "permission_error" => 403,
            "not_found_error" => 404,
            "billing_error" | "invalid_request_error" => 400,
            _ => 500,
        };
        if self.usage.is_empty() && !self.output {
            return Failure::api(message, status, Default::default());
        }
        Failure { status: Some(status), ..Failure::named("AI_StreamProviderError", message) }
    }

    fn open(&mut self, block: &Value, out: &mut VecDeque<Part>) {
        self.block = match block.text("type").unwrap_or_default() {
            "text" => {
                out.push_back(Part::TextStart);
                Some(Block::Text)
            }
            "thinking" => {
                out.push_back(Part::ThinkingStart(None));
                Some(Block::Thinking)
            }
            "redacted_thinking" => {
                out.push_back(Part::ThinkingStart(Some(json!({ "anthropic": { "redactedData": block["data"] } }))));
                Some(Block::Thinking)
            }
            "tool_use" => {
                let text = |key: &str| block.text(key).unwrap_or_default().to_string();
                out.push_back(Part::CallStart { id: text("id"), name: text("name") });
                let given = block.get("input").and_then(Value::as_object).filter(|i| !i.is_empty());
                let input = given.map(|i| Value::Object(i.clone()).to_string()).unwrap_or_default();
                Some(Block::Call { id: text("id"), name: text("name"), input })
            }
            _ => None,
        };
    }

    fn delta(&mut self, delta: &Value, out: &mut VecDeque<Part>) {
        let text = |key: &str| delta.text(key).unwrap_or_default();
        match (delta.text("type").unwrap_or_default(), &mut self.block) {
            ("text_delta", _) if !text("text").is_empty() => {
                self.output = true;
                out.push_back(Part::Text(text("text").into()));
            }
            ("thinking_delta", _) if !text("thinking").is_empty() => {
                self.output = true;
                out.push_back(Part::Thinking(text("thinking").into()));
            }
            ("signature_delta", Some(Block::Thinking)) => {
                out.push_back(Part::ThinkingMeta(json!({ "anthropic": { "signature": delta["signature"] } })));
            }
            ("input_json_delta", Some(Block::Call { input, .. })) if !text("partial_json").is_empty() => {
                self.output = true;
                input.push_str(text("partial_json"));
                out.push_back(Part::CallInput);
            }
            _ => {}
        }
    }

    fn count(&mut self, usage: &Value) {
        for (key, value) in usage.as_object().into_iter().flatten().filter(|(_, v)| !v.is_null()) {
            self.usage.insert(key.clone(), value.clone());
        }
    }

    pub fn end(&mut self, out: &mut VecDeque<Part>) {
        if self.over || self.failed {
            return;
        }
        if self.output {
            // Cut off mid-answer: what there is of it stands.
            let usage = Usage::from_anthropic(&self.usage);
            out.push_back(Part::Finish { reason: "interrupted".into(), usage });
        } else {
            out.push_back(Part::Error(Failure::named(
                "AI_NoOutputGeneratedError",
                "No output generated. The model stream ended without a finish chunk.",
            )));
        }
    }
}

fn finish(reason: &str) -> String {
    match reason {
        "pause_turn" | "end_turn" | "stop_sequence" => "stop",
        "refusal" => "content-filter",
        "tool_use" => "tool-calls",
        "max_tokens" | "model_context_window_exceeded" => "length",
        _ => "other",
    }
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(id: &str, effort: Option<Effort>) -> Value {
        body(&Request { model: id.into(), effort, thread: Some("t".into()), ..Request::default() }).unwrap().0
    }

    #[test]
    fn effort_becomes_whatever_the_model_takes() {
        let opus = asked("cc/claude-opus-5-5", Some(Effort::Xhigh));
        assert_eq!(opus["output_config"]["effort"], "xhigh");
        assert_eq!(asked("claude-opus-4-6", Some(Effort::Xhigh))["output_config"]["effort"], "max");
        assert_eq!(asked("claude-opus-5-5", Some(Effort::None)).get("thinking"), None);
        assert_eq!(asked("claude-sonnet-5-5", Some(Effort::None))["thinking"]["type"], "between_tools");
        assert_eq!(asked("claude-haiku-5-5", Some(Effort::None))["thinking"]["type"], "disabled");
        let sonnet = asked("claude-sonnet-4-5", Some(Effort::Medium));
        assert_eq!(sonnet["thinking"]["budget_tokens"], 19_200);
        assert_eq!(sonnet["max_tokens"], 64_000);
        assert_eq!(asked("deepseek", None)["max_tokens"], 4096);
        assert_eq!(asked("deepseek", None).get("thinking"), None);
    }

    #[test]
    fn unsigned_thinking_is_not_sent_back() {
        let history = [json!({ "role": "assistant", "content": [
            { "type": "reasoning", "text": "hm", "providerOptions": { "anthropic": { "signature": "s" } } },
            { "type": "reasoning", "text": "unsigned" },
            { "type": "text", "text": "so " },
        ] })];
        let sent = messages(&history, true, &mut vec![]).unwrap();
        assert_eq!(sent[0]["content"], json!([
            { "type": "thinking", "thinking": "hm", "signature": "s" }, { "type": "text", "text": "so" },
        ]));
        assert_eq!(messages(&history, false, &mut vec![]).unwrap()[0]["content"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn an_overload_said_inside_a_200_is_an_api_failure() {
        let mut out = VecDeque::new();
        let error = json!({ "type": "error", "error": { "type": "overloaded_error", "message": "Overloaded" } });
        Reader::default().read(&error, &mut out);
        assert!(matches!(&out[0], Part::Error(e) if e.retryable && e.status == Some(529)));
    }
}
