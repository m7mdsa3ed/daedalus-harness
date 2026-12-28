//! HTTP and WebSocket, one shape on both targets. Futures here are polled on GPUI's foreground
//! executor; on desktop the IO itself runs on a small tokio runtime of its own.

use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Server {
    pub id: String,
    pub name: String,
    pub url: String,
    pub token: String,
}

impl Server {
    pub fn socket_url(&self, path: &str, params: &[(&str, &str)]) -> String {
        let base = self.url.replacen("http", "ws", 1);
        let mut url = format!("{base}{path}?token={}", encode(&self.token));
        for (key, value) in params {
            url.push_str(&format!("&{key}={}", encode(value)));
        }
        url
    }
}

pub fn host_of(url: &str) -> String {
    url.split("://").last().unwrap_or(url).split('/').next().unwrap_or(url).to_string()
}

/// The other way. What is not an escape stays as it is.
pub fn unescaped(text: &str) -> String {
    let bytes = text.as_bytes();
    let (mut out, mut at) = (Vec::with_capacity(bytes.len()), 0);
    while at < bytes.len() {
        let hex = (bytes[at] == b'%').then(|| text.get(at + 1..at + 3)).flatten().and_then(|h| u8::from_str_radix(h, 16).ok());
        out.push(hex.unwrap_or(bytes[at]));
        at += if hex.is_some() { 3 } else { 1 };
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[derive(Clone, Debug)]
pub struct ApiError {
    /// 0 when no answer came back at all.
    pub status: u16,
    pub message: String,
}

impl ApiError {
    pub fn local(message: impl Into<String>) -> Self {
        Self { status: 0, message: message.into() }
    }

    pub fn title(&self) -> &'static str {
        match self.status {
            0 => "Couldn't reach the server",
            401 | 403 => "The server rejected this token",
            404 => "The server doesn't have that any more",
            400 => "The server rejected the request",
            s if s >= 500 => "The server hit an error",
            _ => "The request failed",
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.message.is_empty() { f.write_str(self.title()) } else { f.write_str(&self.message) }
    }
}

pub enum Body {
    None,
    Json(Value),
    /// A file, and the id this device minted for it.
    Upload { id: String, name: String, mime: String, bytes: Vec<u8> },
}

/// Upload one attachment and answer its ref.
/// POST and read the answer as it is written: server-sent events, each a JSON part.
pub fn stream(server: Server, path: String, body: Value) -> UnboundedReceiver<Result<Value, ApiError>> {
    streamed(server, path, body, take_events)
}

/// The same for what is being written already: a GET that joins it, and ends at once when there is nothing.
pub fn stream_joined(server: Server, path: String) -> UnboundedReceiver<Result<Value, ApiError>> {
    streamed(server, path, Value::Null, take_events)
}

/// The same for a route that answers one JSON value a line.
pub fn stream_lines(server: Server, path: String, body: Value) -> UnboundedReceiver<Result<Value, ApiError>> {
    streamed(server, path, body, take_lines)
}

/// A GET that never ends, one JSON value a line. Letting go of the receiver ends it.
pub fn follow(server: Server, path: String) -> UnboundedReceiver<Result<Value, ApiError>> {
    use futures::StreamExt;
    let (tx, rx) = unbounded();
    let work = async move {
        let fail = |status: u16| ApiError { status, message: String::new() };
        let sent = client().get(format!("{}{path}", server.url)).bearer_auth(&server.token).send().await;
        let response = match sent {
            Ok(r) if r.status().is_success() => r,
            other => {
                let _ = tx.unbounded_send(Err(fail(other.map_or(0, |r| r.status().as_u16()))));
                return;
            }
        };
        let mut chunks = response.bytes_stream();
        let mut held: Vec<u8> = Vec::new();
        while let Some(Ok(chunk)) = chunks.next().await {
            held.extend_from_slice(&chunk);
            // A heartbeat is an empty line, so this is also where an abandoned one is noticed.
            if tx.is_closed() || take_lines(&mut held).into_iter().any(|part| tx.unbounded_send(Ok(part)).is_err()) {
                return;
            }
        }
    };
    #[cfg(not(target_family = "wasm"))]
    native::runtime().spawn(work);
    #[cfg(target_family = "wasm")]
    wasm_bindgen_futures::spawn_local(work);
    rx
}

/// A file as it is.
pub async fn raw(server: &Server, path: &str) -> Result<Vec<u8>, ApiError> {
    let (status, bytes) = request(server, "GET", path, Body::None).await?;
    if (200..300).contains(&status) { Ok(bytes) } else { Err(ApiError { status, message: error_text(&String::from_utf8_lossy(&bytes)) }) }
}

fn take_lines(held: &mut Vec<u8>) -> Vec<Value> {
    let mut out = Vec::new();
    while let Some(end) = held.iter().position(|b| *b == b'\n') {
        let line: Vec<u8> = held.drain(..=end).collect();
        out.extend(serde_json::from_slice(&line).ok());
    }
    out
}

fn streamed(server: Server, path: String, body: Value, take: fn(&mut Vec<u8>) -> Vec<Value>) -> UnboundedReceiver<Result<Value, ApiError>> {
    use futures::StreamExt;
    let (tx, rx) = unbounded();
    let work = async move {
        let fail = |status: u16, message: String| ApiError { status, message };
        let url = format!("{}{path}", server.url);
        let asked = if body.is_null() { client().get(url) } else { client().post(url).header("content-type", "application/json").body(body.to_string()) };
        let sent = asked.bearer_auth(&server.token).send().await;
        let response = match sent {
            Ok(response) => response,
            Err(_) => {
                let _ = tx.unbounded_send(Err(fail(0, String::new())));
                return;
            }
        };
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            let text = response.text().await.unwrap_or_default();
            let _ = tx.unbounded_send(Err(fail(status, error_text(&text))));
            return;
        }
        let mut chunks = response.bytes_stream();
        let mut held: Vec<u8> = Vec::new();
        while let Some(Ok(chunk)) = chunks.next().await {
            held.extend_from_slice(&chunk);
            for part in take(&mut held) {
                if tx.unbounded_send(Ok(part)).is_err() {
                    return;
                }
            }
        }
    };
    #[cfg(not(target_family = "wasm"))]
    native::runtime().spawn(work);
    #[cfg(target_family = "wasm")]
    wasm_bindgen_futures::spawn_local(work);
    rx
}

/// The whole events at the front of what has arrived. A half-written one stays for the next chunk.
fn take_events(held: &mut Vec<u8>) -> Vec<Value> {
    let mut out = Vec::new();
    while let Some(end) = held.windows(2).position(|w| w == b"\n\n") {
        let event: Vec<u8> = held.drain(..end + 2).collect();
        let text = String::from_utf8_lossy(&event);
        let data: String = text.lines().filter_map(|l| l.strip_prefix("data:")).map(str::trim_start).collect();
        out.extend(serde_json::from_str(&data).ok());
    }
    out
}

/// Add a file to a route that keeps files.
pub async fn upload_to(server: &Server, path: &str, name: String, mime: String, bytes: Vec<u8>) -> Result<Value, ApiError> {
    let (status, answer) = request(server, "POST", path, Body::Upload { id: String::new(), name, mime, bytes }).await?;
    let text = String::from_utf8_lossy(&answer);
    if (200..300).contains(&status) { Ok(serde_json::from_str(&text).unwrap_or_default()) } else { Err(ApiError { status, message: error_text(&text) }) }
}

pub async fn upload(server: &Server, id: String, name: String, mime: String, bytes: Vec<u8>) -> Result<Value, ApiError> {
    let (status, answer) = request(server, "POST", "/api/attachments", Body::Upload { id, name, mime, bytes }).await?;
    let text = String::from_utf8_lossy(&answer);
    if !(200..300).contains(&status) {
        return Err(ApiError { status, message: error_text(&text) });
    }
    serde_json::from_str(&text).map_err(|e| ApiError { status, message: e.to_string() })
}

pub async fn api(server: &Server, method: &str, path: &str, body: Option<Value>) -> Result<Value, ApiError> {
    let body = body.map_or(Body::None, Body::Json);
    let (status, bytes) = request(server, method, path, body).await?;
    let text = String::from_utf8_lossy(&bytes);
    if !(200..300).contains(&status) {
        return Err(ApiError { status, message: error_text(&text) });
    }
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&text)
        .map_err(|e| ApiError { status, message: format!("The server's response was not JSON ({e})") })
}

/// A route's answer whatever it is, for a caller to whom a refusal says something too.
pub async fn answer(server: &Server, method: &str, path: &str, body: Option<Value>) -> Result<(u16, Value), ApiError> {
    let (status, bytes) = request(server, method, path, body.map_or(Body::None, Body::Json)).await?;
    Ok((status, serde_json::from_slice(&bytes).unwrap_or_default()))
}

/// The same, keeping what a refusal says besides its words.
pub async fn api_or_why(server: &Server, method: &str, path: &str, body: Option<Value>) -> Result<Value, (ApiError, Value)> {
    let (status, said) = answer(server, method, path, body).await.map_err(|e| (e, Value::Null))?;
    if (200..300).contains(&status) { Ok(said) } else { Err((ApiError { status, message: error_text(&said.to_string()) }, said)) }
}

/// Routes answer `{ error }`, where the error is a sentence or a list of schema issues.
fn error_text(text: &str) -> String {
    let Ok(body) = serde_json::from_str::<Value>(text) else { return text.trim().chars().take(400).collect() };
    match &body["error"] {
        Value::String(s) => s.clone(),
        Value::Array(issues) => issues
            .iter()
            .filter_map(|i| {
                let path: Vec<String> = i["path"].as_array()?.iter().map(|p| p.to_string().replace('"', "")).collect();
                Some(format!("{}: {}", path.join("."), i["message"].as_str()?))
            })
            .collect::<Vec<_>>()
            .join("; "),
        Value::Null => text.trim().chars().take(400).collect(),
        other => other["message"].as_str().map_or_else(|| other.to_string(), str::to_string),
    }
}

/// A file the harness keeps for a message.
pub async fn attachment(server: &Server, id: &str) -> Option<(String, Vec<u8>)> {
    let (status, bytes) = request(server, "GET", &format!("/api/attachments/{}", encode(id)), Body::None).await.ok()?;
    (200..300).contains(&status).then_some((String::new(), bytes))
}

/// A picture from wherever it is kept, and what kind it says it is. The server's token stays home.
pub async fn picture(url: String) -> Option<(String, Vec<u8>)> {
    // A test asks nobody: even a refusal comes back on a thread its scheduler does not allow.
    if cfg!(test) {
        return None;
    }
    let work = async move {
        let request = client().get(url);
        // A browser would add the page's own cookies and say which page asks.
        #[cfg(target_family = "wasm")]
        let request = request.fetch_credentials_omit().fetch_referrer_policy("no-referrer");
        let response = request.send().await.ok().filter(|r| r.status().is_success())?;
        let kind = response.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
        let bytes = response.bytes().await.ok()?;
        (bytes.len() < 2_000_000).then(|| (kind, bytes.to_vec()))
    };
    #[cfg(not(target_family = "wasm"))]
    return native::runtime().spawn(work).await.ok().flatten();
    #[cfg(target_family = "wasm")]
    work.await
}

/// A file from outside the harness, no longer than it is said to be. One that stops arriving is given up.
#[cfg(windows)]
pub async fn download(url: String, most: usize) -> Result<Vec<u8>, String> {
    use futures::StreamExt;
    const QUIET: std::time::Duration = std::time::Duration::from_secs(30);
    let work = async move {
        let late = |_| "The update address stopped answering.".to_string();
        let response = tokio::time::timeout(QUIET, client().get(url).send()).await.map_err(late)?.map_err(|_| "The update address can't be reached.".to_string())?;
        if !response.status().is_success() {
            return Err(format!("The update address answered {}.", response.status().as_u16()));
        }
        let mut chunks = response.bytes_stream();
        let mut held = Vec::new();
        while let Some(chunk) = tokio::time::timeout(QUIET, chunks.next()).await.map_err(late)? {
            held.extend_from_slice(&chunk.map_err(|_| "The download broke off.".to_string())?);
            if held.len() > most {
                return Err("The update address sent more than it should.".into());
            }
        }
        Ok(held)
    };
    native::runtime().spawn(work).await.map_err(|e| e.to_string())?
}

async fn send(server: Server, method: String, path: String, body: Body) -> Result<(u16, Vec<u8>), ApiError> {
    let fail = |e: reqwest::Error| {
        use std::error::Error;
        let mut text = e.to_string();
        let mut source = e.source();
        while let Some(inner) = source {
            text = inner.to_string();
            source = inner.source();
        }
        // A browser says only that the fetch failed, and puts a stack trace in the words.
        let message = if cfg!(target_family = "wasm") { String::new() } else { text };
        ApiError { status: 0, message }
    };
    let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| ApiError::local(e.to_string()))?;
    let mut request = client().request(method, format!("{}{path}", server.url)).bearer_auth(&server.token);
    request = match body {
        Body::None => request,
        Body::Json(value) => request.header("content-type", "application/json").body(value.to_string()),
        Body::Upload { id, name, mime, bytes } => {
            request.header("content-type", mime).header("x-attachment-id", id).header("x-filename", encode(&name)).body(bytes)
        }
    };
    let response = request.send().await.map_err(fail)?;
    let status = response.status().as_u16();
    let bytes = response.bytes().await.map_err(fail)?;
    Ok((status, bytes.to_vec()))
}

pub enum WsEvent {
    Open,
    Text(String),
    Binary(Vec<u8>),
    Closed { code: Option<u16>, reason: String },
}

enum WsCommand {
    Text(String),
    Binary(Vec<u8>),
    Close,
}

/// Dropping the handle closes the socket.
pub struct WsHandle {
    tx: UnboundedSender<WsCommand>,
}

impl WsHandle {
    pub fn send(&self, text: String) -> bool {
        self.tx.unbounded_send(WsCommand::Text(text)).is_ok()
    }

    pub fn send_bytes(&self, bytes: Vec<u8>) -> bool {
        self.tx.unbounded_send(WsCommand::Binary(bytes)).is_ok()
    }

    /// The next keep-alive. It goes nowhere if the socket is replaced first.
    pub fn send_later(&self, ms: u64, cx: &gpui_kit::AsyncApp) -> gpui_kit::Task<()> {
        let tx = self.tx.clone();
        cx.spawn(async move |cx| {
            crate::platform::sleep(ms, cx).await;
            let _ = tx.unbounded_send(WsCommand::Text("ping".into()));
        })
    }
}

impl Drop for WsHandle {
    fn drop(&mut self) {
        let _ = self.tx.unbounded_send(WsCommand::Close);
    }
}

pub fn connect(url: String) -> (WsHandle, UnboundedReceiver<WsEvent>) {
    let (command_tx, command_rx) = unbounded();
    let (event_tx, event_rx) = unbounded();
    run_socket(url, command_rx, event_tx);
    (WsHandle { tx: command_tx }, event_rx)
}

#[cfg(not(target_family = "wasm"))]
mod native {
    use super::*;
    use futures::{SinkExt, StreamExt};
    use std::sync::OnceLock;
    use tokio_tungstenite::tungstenite::Message;

    pub fn runtime() -> &'static tokio::runtime::Runtime {
        static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
        RUNTIME.get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("daedalus-net")
                .enable_all()
                .build()
                .expect("the network runtime could not start")
        })
    }

    pub fn client() -> &'static reqwest::Client {
        static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
        #[cfg(not(target_os = "android"))]
        return CLIENT.get_or_init(reqwest::Client::new);
        #[cfg(target_os = "android")]
        CLIENT.get_or_init(|| reqwest::Client::builder().tls_backend_preconfigured(crate::droid::tls()).build().expect("the HTTP client could not be made"))
    }

    pub async fn request(server: &Server, method: &str, path: &str, body: Body) -> Result<(u16, Vec<u8>), ApiError> {
        let (tx, rx) = futures::channel::oneshot::channel();
        let future = send(server.clone(), method.to_string(), path.to_string(), body);
        runtime().spawn(async move {
            let _ = tx.send(future.await);
        });
        rx.await.unwrap_or_else(|_| Err(ApiError::local("the request was dropped")))
    }

    pub fn run_socket(url: String, mut commands: UnboundedReceiver<WsCommand>, events: UnboundedSender<WsEvent>) {
        runtime().spawn(async move {
            let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
                .max_message_size(None)
                .max_frame_size(None);
            let stream = match tokio_tungstenite::connect_async_with_config(url, Some(config), true).await {
                Ok((stream, _)) => stream,
                Err(error) => {
                    let _ = events.unbounded_send(WsEvent::Closed { code: None, reason: error.to_string() });
                    return;
                }
            };
            let _ = events.unbounded_send(WsEvent::Open);
            let (mut write, mut read) = stream.split();
            let (mut code, mut reason) = (None, String::new());
            loop {
                tokio::select! {
                    command = commands.next() => match command {
                        Some(WsCommand::Text(text)) => {
                            if let Err(error) = write.send(Message::text(text)).await {
                                reason = error.to_string();
                                break;
                            }
                        }
                        Some(WsCommand::Binary(bytes)) => {
                            if let Err(error) = write.send(Message::binary(bytes)).await {
                                reason = error.to_string();
                                break;
                            }
                        }
                        Some(WsCommand::Close) | None => {
                            let _ = write.close().await;
                            break;
                        }
                    },
                    message = read.next() => match message {
                        Some(Ok(Message::Text(text))) => {
                            if events.unbounded_send(WsEvent::Text(text.to_string())).is_err() {
                                break;
                            }
                        }
                        Some(Ok(Message::Binary(bytes))) => {
                            if events.unbounded_send(WsEvent::Binary(bytes.to_vec())).is_err() {
                                break;
                            }
                        }
                        Some(Ok(Message::Close(frame))) => {
                            if let Some(frame) = frame {
                                code = Some(frame.code.into());
                                reason = frame.reason.to_string();
                            }
                            break;
                        }
                        Some(Ok(_)) => {}
                        Some(Err(error)) => {
                            reason = error.to_string();
                            break;
                        }
                        None => break,
                    },
                }
            }
            let _ = events.unbounded_send(WsEvent::Closed { code, reason });
        });
    }
}
#[cfg(not(target_family = "wasm"))]
use native::{client, run_socket};
#[cfg(not(target_family = "wasm"))]
pub use native::request;

#[cfg(target_family = "wasm")]
mod web {
    use super::*;
    use futures::StreamExt;
    use wasm_bindgen::{JsCast, closure::Closure};

    pub fn client() -> reqwest::Client {
        reqwest::Client::new()
    }

    pub async fn request(server: &Server, method: &str, path: &str, body: Body) -> Result<(u16, Vec<u8>), ApiError> {
        send(server.clone(), method.to_string(), path.to_string(), body).await
    }

    pub fn run_socket(url: String, mut commands: UnboundedReceiver<WsCommand>, events: UnboundedSender<WsEvent>) {
        let socket = match web_sys::WebSocket::new(&url) {
            Ok(socket) => socket,
            Err(_) => {
                let _ = events.unbounded_send(WsEvent::Closed { code: None, reason: "couldn't open a socket".into() });
                return;
            }
        };
        socket.set_binary_type(web_sys::BinaryType::Arraybuffer);
        let tx = events.clone();
        let on_open = Closure::<dyn FnMut()>::new(move || {
            let _ = tx.unbounded_send(WsEvent::Open);
        });
        let tx = events.clone();
        let on_message = Closure::<dyn FnMut(web_sys::MessageEvent)>::new(move |event: web_sys::MessageEvent| {
            let data = event.data();
            if let Some(text) = data.as_string() {
                let _ = tx.unbounded_send(WsEvent::Text(text));
            } else if let Ok(buffer) = data.dyn_into::<js_sys::ArrayBuffer>() {
                let _ = tx.unbounded_send(WsEvent::Binary(js_sys::Uint8Array::new(&buffer).to_vec()));
            }
        });
        let (done_tx, done_rx) = futures::channel::oneshot::channel::<()>();
        let mut done_tx = Some(done_tx);
        let on_close = Closure::<dyn FnMut(web_sys::CloseEvent)>::new(move |event: web_sys::CloseEvent| {
            let _ = events.unbounded_send(WsEvent::Closed { code: Some(event.code()), reason: event.reason() });
            if let Some(done) = done_tx.take() {
                let _ = done.send(());
            }
        });
        socket.set_onopen(Some(on_open.as_ref().unchecked_ref()));
        socket.set_onmessage(Some(on_message.as_ref().unchecked_ref()));
        socket.set_onclose(Some(on_close.as_ref().unchecked_ref()));
        wasm_bindgen_futures::spawn_local(async move {
            let mut done = done_rx;
            loop {
                match futures::future::select(commands.next(), &mut done).await {
                    futures::future::Either::Left((Some(WsCommand::Text(text)), _)) => {
                        let _ = socket.send_with_str(&text);
                    }
                    futures::future::Either::Left((Some(WsCommand::Binary(bytes)), _)) => {
                        let _ = socket.send_with_u8_array(&bytes);
                    }
                    futures::future::Either::Left((_, _)) => {
                        let _ = socket.close();
                        break;
                    }
                    futures::future::Either::Right(_) => break,
                }
            }
            socket.set_onopen(None);
            socket.set_onmessage(None);
            socket.set_onclose(None);
            drop((on_open, on_message, on_close));
        });
    }
}
#[cfg(target_family = "wasm")]
use web::{client, run_socket};
#[cfg(target_family = "wasm")]
pub use web::request;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_are_taken_whole_and_a_half_one_waits() {
        let mut held = b"data: {\"a\":1}\n\ndata: [DONE]\n\ndata: {\"b\"".to_vec();
        assert_eq!(take_events(&mut held), [serde_json::json!({"a": 1})]);
        held.extend_from_slice(b":2}\n\n");
        assert_eq!(take_events(&mut held), [serde_json::json!({"b": 2})]);
        assert!(held.is_empty());
    }

    #[test]
    fn socket_urls_carry_the_scheme_and_escape_the_token() {
        let server = Server { id: "a".into(), name: "a".into(), url: "https://h:1".into(), token: "a+b".into() };
        assert_eq!(server.socket_url("/ws", &[("cursor", "4")]), "wss://h:1/ws?token=a%2Bb&cursor=4");
    }

    #[test]
    fn schema_issues_read_as_a_sentence() {
        let text = r#"{"error":[{"path":["models",0,"label"],"message":"expected string"}]}"#;
        assert_eq!(error_text(text), "models.0.label: expected string");
    }
}
