//! Model calls: one request out, a stream of parts back, over either wire.

mod anthropic;
mod images;
mod openai;
pub mod sse;

use crate::env::{AgentEnv, Effort, Protocol};
use crate::error::Failure;
use crate::metering::Usage;
use crate::util::Json;
use base64::Engine as _;
use futures::StreamExt;
use futures::stream::LocalBoxStream;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// A tool as the provider is told of it.
#[derive(Clone)]
pub struct ToolSpec {
    pub name: String,
    pub description: Option<String>,
    pub schema: Value,
}

#[derive(Clone, Default)]
pub struct Request {
    pub model: String,
    pub system: Option<String>,
    pub messages: Vec<Value>,
    pub tools: Vec<ToolSpec>,
    pub effort: Option<Effort>,
    pub max_output: Option<u64>,
    pub temperature: Option<f64>,
    pub stop: Vec<String>,
    /// The thread, on a step of its conversation: what keeps its prefix cache
    /// on one machine. A side call (a title, a sampling) belongs to none.
    pub thread: Option<String>,
}

#[derive(Debug)]
pub enum Part {
    TextStart,
    Text(String),
    TextEnd,
    /// Thinking opens with whatever the provider needs to be sent it back.
    ThinkingStart(Option<Value>),
    Thinking(String),
    /// What signs the thinking so it can be replayed.
    ThinkingMeta(Value),
    ThinkingEnd,
    CallStart { id: String, name: String },
    CallInput,
    Call { id: String, name: String, input: String, meta: Option<Value> },
    Model(String),
    Error(Failure),
    Finish { reason: String, usage: Usage },
}

impl Part {
    /// Whether the model has begun to answer with this.
    pub fn is_output(&self) -> bool {
        matches!(
            self,
            Self::Text(_) | Self::Thinking(_) | Self::CallStart { .. } | Self::CallInput | Self::Call { .. }
        )
    }
}

enum Wire {
    OpenAi(openai::Reader),
    Anthropic(anthropic::Reader),
}

pub struct Stream {
    bytes: LocalBoxStream<'static, reqwest::Result<Vec<u8>>>,
    events: sse::Decoder,
    wire: Wire,
    queue: VecDeque<Part>,
    done: bool,
}

thread_local! {
    static HTTP: reqwest::Client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(300))
        .user_agent(concat!("daedalus-agent/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("an HTTP client");
}

pub fn http() -> reqwest::Client {
    HTTP.with(Clone::clone)
}

pub async fn open(env: &AgentEnv, request: &Request) -> Result<Stream, Failure> {
    let mut request = request.clone();
    images::fit(&mut request.messages).await;
    let request = &request;
    // Some local gateways want the header there and ignore what it says.
    let key = env.api_key.as_deref().unwrap_or("daedalus");
    let (post, wire) = match env.protocol {
        Protocol::OpenAi => {
            let base = env.base_url.as_deref().unwrap_or("https://api.openai.com/v1").trim_end_matches('/');
            let body = openai::body(env, request)?;
            let post = http().post(format!("{base}/chat/completions")).bearer_auth(key).json(&body);
            (post, Wire::OpenAi(openai::Reader::default()))
        }
        Protocol::Anthropic => {
            let base = env.base_url.as_deref().unwrap_or("https://api.anthropic.com/v1").trim_end_matches('/');
            let base = if base == "https://api.anthropic.com" { "https://api.anthropic.com/v1" } else { base };
            let (body, betas) = anthropic::body(request)?;
            let mut post = http()
                .post(format!("{base}/messages"))
                .header("x-api-key", key)
                .header("anthropic-version", "2023-06-01")
                .json(&body);
            if !betas.is_empty() {
                post = post.header("anthropic-beta", betas.join(","));
            }
            (post, Wire::Anthropic(anthropic::Reader::default()))
        }
    };
    let response = post.send().await.map_err(|err| Failure::network(deepest(&err)))?;
    if !response.status().is_success() {
        return Err(refused(response).await);
    }
    Ok(Stream {
        bytes: response.bytes_stream().map(|chunk| chunk.map(|b| b.to_vec())).boxed_local(),
        events: sse::Decoder::default(),
        wire,
        queue: VecDeque::new(),
        done: false,
    })
}

async fn refused(response: reqwest::Response) -> Failure {
    let status = response.status();
    let headers: HashMap<String, String> = response
        .headers()
        .iter()
        .filter_map(|(k, v)| Some((k.as_str().to_string(), v.to_str().ok()?.to_string())))
        .collect();
    let body: Value = response.text().await.ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let said = body.at(&["error", "message"]).or(body.get("message")).or(body.get("error")).and_then(Value::as_str);
    let message = said.unwrap_or(status.canonical_reason().unwrap_or("the provider refused the request"));
    Failure::api(message, status.as_u16(), headers)
}

/// The error under the errors: reqwest's own words say only "error sending
/// request", and what went wrong is the connection it could not make.
pub fn deepest(err: &dyn std::error::Error) -> String {
    let mut err = err;
    while let Some(source) = err.source() {
        err = source;
    }
    err.to_string()
}

impl Stream {
    /// The next part, or `None` once the answer is over.
    pub async fn next(&mut self) -> Option<Part> {
        loop {
            if let Some(part) = self.queue.pop_front() {
                /* The first ending is the ending. Some gateways send it twice,
                   and acting on the second would run every tool again. */
                if matches!(part, Part::Finish { .. }) {
                    self.done = true;
                    self.queue.clear();
                }
                return Some(part);
            }
            if self.done {
                return None;
            }
            match self.bytes.next().await {
                Some(Ok(chunk)) => {
                    for event in self.events.push(&chunk) {
                        self.read(&event.data);
                    }
                }
                Some(Err(err)) => {
                    self.done = true;
                    return Some(Part::Error(Failure {
                        cause: Some(deepest(&err)),
                        retryable: true,
                        ..Failure::named("AI_APICallError", "Failed to process successful response")
                    }));
                }
                None => {
                    self.done = true;
                    if let Some(event) = self.events.finish() {
                        self.read(&event.data);
                    }
                    match &mut self.wire {
                        Wire::OpenAi(reader) => reader.end(&mut self.queue),
                        Wire::Anthropic(reader) => reader.end(&mut self.queue),
                    }
                }
            }
        }
    }

    fn read(&mut self, event: &str) {
        if event == "[DONE]" {
            return;
        }
        match serde_json::from_str::<Value>(event) {
            Ok(value) => match &mut self.wire {
                Wire::OpenAi(reader) => reader.read(&value, &mut self.queue),
                Wire::Anthropic(reader) => reader.read(&value, &mut self.queue),
            },
            Err(err) => self.queue.push_back(Part::Error(Failure::named(
                "AI_JSONParseError",
                format!("JSON parsing failed: Text: {event}.\nError message: {err}"),
            ))),
        }
    }
}

/// A call with no tools to run, read to its end: a title, a summary, a
/// sampling. `on_text` hears the prose as it comes; `timed` is told what the
/// call cost.
pub async fn complete(
    env: &AgentEnv,
    request: &Request,
    abort: &CancellationToken,
    mut on_text: impl FnMut(&str),
    timed: impl FnOnce(&Call),
) -> Result<(String, String), Failure> {
    let mut call = Call::start(request);
    let mut stream = tokio::select! {
        stream = open(env, request) => stream?,
        _ = abort.cancelled() => return Err(Failure::aborted()),
    };
    let mut text = String::new();
    loop {
        let part = tokio::select! {
            part = stream.next() => part,
            _ = abort.cancelled() => return Err(Failure::aborted()),
        };
        let Some(part) = part else { break };
        call.saw(&part);
        match part {
            Part::Text(delta) => {
                on_text(&delta);
                text.push_str(&delta);
            }
            Part::Error(err) => return Err(err),
            _ => {}
        }
    }
    call.content.insert(0, json!({ "type": "text", "text": text }));
    timed(&call);
    Ok((text, call.finish.clone()))
}

/// One provider request as it went: what a meter and a trace are made from.
pub struct Call {
    pub at: i64,
    started: std::time::Instant,
    pub response_ms: f64,
    pub first_output_ms: Option<f64>,
    pub outputs: u32,
    pub model: String,
    pub usage: Usage,
    pub finish: String,
    /// The answer's parts, as the history keeps them.
    pub content: Vec<Value>,
}

impl Call {
    pub fn start(request: &Request) -> Self {
        Self {
            at: crate::util::now_ms(),
            started: std::time::Instant::now(),
            response_ms: 0.0,
            first_output_ms: None,
            outputs: 0,
            model: request.model.clone(),
            usage: Usage::default(),
            finish: "other".into(),
            content: Vec::new(),
        }
    }

    pub fn elapsed_ms(&self) -> f64 {
        self.started.elapsed().as_secs_f64() * 1000.0
    }

    /// Note a part: the clock, the model that answered, the ending.
    pub fn saw(&mut self, part: &Part) {
        if part.is_output() {
            self.outputs += 1;
            if self.first_output_ms.is_none() {
                self.first_output_ms = Some(self.elapsed_ms());
            }
        }
        match part {
            Part::Model(model) => self.model = model.clone(),
            Part::Finish { reason, usage } => {
                self.response_ms = self.elapsed_ms();
                self.finish = reason.clone();
                self.usage = usage.clone();
            }
            _ => {}
        }
    }
}

fn unsupported(what: &str) -> Failure {
    Failure::named("AI_UnsupportedFunctionalityError", format!("'{what}' functionality not supported."))
}

/// A file part's media type made whole: `image` or `image/*` is read off its
/// first bytes.
fn media_type(part: &Value) -> String {
    let given = part.text("mediaType").unwrap_or_default();
    if given.contains('/') && !given.ends_with("/*") {
        return given.into();
    }
    let data = part.text("data").unwrap_or_default();
    let start = base64::engine::general_purpose::STANDARD.decode(data.get(..24).unwrap_or_default()).unwrap_or_default();
    let known: [(&[u8], &str); 7] = [
        (b"\x89PNG", "image/png"),
        (b"\xff\xd8\xff", "image/jpeg"),
        (b"GIF8", "image/gif"),
        (b"RIFF", if given.starts_with("audio") { "audio/wav" } else { "image/webp" }),
        (b"ID3", "audio/mpeg"),
        (b"\xff\xfb", "audio/mpeg"),
        (b"%PDF", "application/pdf"),
    ];
    known.iter().find(|(magic, _)| start.starts_with(magic)).map_or(given, |(_, kind)| kind).into()
}

/// What the model is told a tool answered, as text.
fn output_text(output: &Value) -> String {
    match output.text("type") {
        Some("text" | "error-text") => output.text("value").unwrap_or_default().into(),
        Some("execution-denied") => output.text("reason").unwrap_or("Tool call execution denied.").into(),
        _ => output.get("value").unwrap_or(&Value::Null).to_string(),
    }
}
