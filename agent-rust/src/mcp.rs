//! The MCP servers a session was given: their tools, prompts and resources,
//! and what they may ask of us.
//!
//! A server that will not start is reported to the model in its prompt and is
//! never fatal: an agent that cannot reach one server still answers.

use crate::background;
use crate::commands::Command;
use crate::error::{Failure, RpcError};
use crate::provider::{ToolSpec, deepest, sse};
use crate::rpc::{Answer, Dialect, Handler, Peer};
use crate::tools::{CallCtx, Tool};
use crate::util::{Json, num};
use futures::StreamExt;
use futures::future::{LocalBoxFuture, join_all};
use indexmap::IndexMap;
use serde_json::{Map, Value, json};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::future::Future;
use std::process::Stdio;
use std::rc::Rc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

const CONNECT: Duration = Duration::from_secs(15);
/// A tool may run for minutes; a server that never answers may not hold a turn
/// open for ever. Each progress report starts it again.
const CALL: Duration = Duration::from_secs(600);
const PROTOCOL: &str = "2025-11-25";

/// An image or a sound a tool answered with. A tool message carries text only,
/// so it waits here and joins the next step as the user's.
pub struct Media {
    pub tool: String,
    pub data: String,
    pub media_type: String,
}

/// What a server may ask for. What is not offered is a capability not
/// declared, so nothing is asked that cannot be answered.
pub trait Hooks {
    /// The elicitation modes the client can take.
    fn elicitation(&self) -> Option<Value>;
    fn elicit(&self, server: &str, params: Value) -> LocalBoxFuture<'static, Answer>;
    fn sample(&self, server: &str, params: Value, cancel: CancellationToken) -> LocalBoxFuture<'static, Answer>;
    fn roots(&self) -> Value;
    fn prompts_changed(&self);
}

#[derive(Default)]
pub struct Mcp {
    servers: Vec<Rc<Server>>,
    pub failures: Vec<String>,
    pub media: Rc<RefCell<Vec<Media>>>,
}

struct Server {
    name: String,
    peer: Rc<Peer>,
    has_resources: Cell<bool>,
    instructions: RefCell<Option<String>>,
    tools: RefCell<Vec<Tool>>,
    prompts: RefCell<Vec<Command>>,
    /// Who hears a running call's progress, by its token.
    progress: RefCell<HashMap<u64, mpsc::UnboundedSender<String>>>,
    tokens: Cell<u64>,
    media: Rc<RefCell<Vec<Media>>>,
    hooks: Rc<dyn Hooks>,
}

/// The name a tool is offered to the model under. A provider refuses the whole
/// request over one name it does not like, and a server's name is prose.
pub fn tool_key(server: &str, tool: &str) -> String {
    let mut out = String::new();
    for c in format!("mcp__{server}__{tool}").chars() {
        let kept = c.is_ascii_alphanumeric() || matches!(c, '_' | '-');
        if kept {
            out.push(c);
        } else if !out.ends_with('\u{0}') {
            out.push('\u{0}');
        }
    }
    out.replace('\u{0}', "_")
}

impl Mcp {
    /// Connect to them all at once, since the first message waits for it, and
    /// keep them in the order given, so the tool list does not depend on who
    /// answered first.
    pub async fn connect(servers: &[Value], hooks: &Rc<dyn Hooks>) -> Self {
        let mut mcp = Self::default();
        let media = mcp.media.clone();
        let connecting = servers.iter().map(|spec| {
            let name = spec.text("name").unwrap_or("server").to_string();
            let (hooks, media) = (hooks.clone(), media.clone());
            async move { Server::connect(&name, spec, hooks, media).await.map_err(|err| format!("{name}: {err}")) }
        });
        for connected in join_all(connecting).await {
            match connected {
                Ok(server) => mcp.servers.push(server),
                Err(why) => mcp.failures.push(why),
            }
        }
        mcp
    }

    pub fn tools(&self) -> IndexMap<String, Tool> {
        let all = self.servers.iter().flat_map(|s| s.tools.borrow().clone());
        all.map(|tool| (tool.spec.name.clone(), tool)).collect()
    }

    pub fn prompts(&self) -> Vec<Command> {
        self.servers.iter().flat_map(|s| s.prompts.borrow().clone()).collect()
    }

    /// What each server says about how it wants to be used.
    pub fn instructions(&self) -> Vec<(String, String)> {
        self.servers.iter().filter_map(|s| Some((s.name.clone(), s.instructions.borrow().clone()?))).collect()
    }

    pub fn close(&self) {
        for server in &self.servers {
            server.peer.close();
        }
    }
}

async fn within<T>(limit: Duration, what: &str, work: impl Future<Output = Result<T, RpcError>>) -> Result<T, Failure> {
    match tokio::time::timeout(limit, work).await {
        Ok(Ok(done)) => Ok(done),
        Ok(Err(err)) => Err(Failure::new(format!("MCP error {}: {}", err.code, err.message))),
        Err(_) => Err(Failure::new(format!("timed out trying to {what}"))),
    }
}

impl Server {
    async fn connect(name: &str, spec: &Value, hooks: Rc<dyn Hooks>, media: Rc<RefCell<Vec<Media>>>) -> Result<Rc<Self>, Failure> {
        let (out, outgoing) = mpsc::unbounded_channel();
        let (inward, incoming) = mpsc::unbounded_channel();
        let peer = Peer::new(out, Dialect::Mcp);
        transport(spec, outgoing, inward, peer.closed.clone())?;
        let server = Rc::new(Self {
            name: name.into(),
            peer: peer.clone(),
            has_resources: Cell::new(false),
            instructions: RefCell::default(),
            tools: RefCell::default(),
            prompts: RefCell::default(),
            progress: RefCell::default(),
            tokens: Cell::new(0),
            media,
            hooks,
        });
        tokio::task::spawn_local(peer.serve(incoming, server.clone()));
        match server.handshake().await {
            Ok(()) => Ok(server),
            Err(err) => {
                server.peer.close();
                Err(err)
            }
        }
    }

    async fn handshake(self: &Rc<Self>) -> Result<(), Failure> {
        let mut capabilities = json!({ "sampling": {}, "roots": {} });
        if let Some(modes) = self.hooks.elicitation() {
            capabilities["elicitation"] = modes;
        }
        let hello = json!({
            "protocolVersion": PROTOCOL,
            "capabilities": capabilities,
            "clientInfo": { "name": "daedalus-agent", "version": crate::VERSION },
        });
        let connecting = format!("connect to MCP server {}", self.name);
        let answer = within(CONNECT, &connecting, self.peer.request("initialize", hello)).await?;
        self.peer.notify("notifications/initialized", json!({}));
        let caps = &answer["capabilities"];
        self.has_resources.set(caps.at(&["resources"]).is_some());
        // Asking for a half it does not serve is an error, not an empty list.
        let (tools, prompts) = tokio::join!(
            async {
                if caps.at(&["tools"]).is_some() {
                    return self.list_tools().await;
                }
                self.set_tools(&[]);
                Ok(())
            },
            async { if caps.at(&["prompts"]).is_some() { self.list_prompts().await } else { Ok(()) } },
        );
        tools.and(prompts)?;
        self.instructions.replace(answer.text("instructions").map(str::trim).filter(|t| !t.is_empty()).map(Into::into));
        if caps.at(&["logging"]).is_some() {
            // At `debug` a server would fill the log with noise.
            let peer = self.peer.clone();
            tokio::task::spawn_local(async move { peer.request("logging/setLevel", json!({ "level": "warning" })).await });
        }
        Ok(())
    }

    async fn list(&self, method: &str, key: &str, limit: Duration) -> Result<Vec<Value>, Failure> {
        let mut all = Vec::new();
        let mut params = json!({});
        for _ in 0..50 {
            let what = format!("{} of {}", method.replace('/', " "), self.name);
            let mut page = within(limit, &what, self.peer.request(method, params.clone())).await?;
            all.extend(page[key].as_array_mut().map(std::mem::take).unwrap_or_default());
            match page.text("nextCursor").filter(|c| !c.is_empty()) {
                Some(cursor) => params = json!({ "cursor": cursor }),
                None => break,
            }
        }
        Ok(all)
    }

    async fn list_tools(self: &Rc<Self>) -> Result<(), Failure> {
        let listed = self.list("tools/list", "tools", CONNECT).await?;
        self.set_tools(&listed);
        Ok(())
    }

    async fn list_prompts(self: &Rc<Self>) -> Result<(), Failure> {
        let listed = self.list("prompts/list", "prompts", CONNECT).await?;
        self.prompts.replace(listed.into_iter().map(|p| self.prompt(p)).collect());
        Ok(())
    }

    fn set_tools(self: &Rc<Self>, listed: &[Value]) {
        let mut tools: Vec<Tool> = listed.iter().map(|t| self.tool(t)).collect();
        if self.has_resources.get() {
            for tool in self.resource_tools() {
                // A server's own tool of the name is the more specific thing.
                if !tools.iter().any(|t| t.spec.name == tool.spec.name) {
                    tools.push(tool);
                }
            }
        }
        self.tools.replace(tools);
    }

    fn make<F>(&self, tool: &str, description: String, schema: Value, run: impl Fn(Value, CallCtx) -> F + 'static) -> Tool
    where
        F: Future<Output = Result<Value, Failure>> + 'static,
    {
        let spec = ToolSpec { name: tool_key(&self.name, tool), description: Some(description), schema };
        Tool { checked: false, ..Tool::new(spec, run) }
    }

    fn tool(self: &Rc<Self>, listed: &Value) -> Tool {
        let name = listed.text("name").unwrap_or_default().to_string();
        let description = listed.text("description").map_or_else(|| format!("{name} (MCP tool from {})", self.name), Into::into);
        let schema = listed.at(&["inputSchema"]).cloned().unwrap_or_else(|| json!({ "type": "object" }));
        let (server, key) = (self.clone(), tool_key(&self.name, &name));
        self.make(&name.clone(), description, schema, move |input, ctx| {
            let (server, name, key) = (server.clone(), name.clone(), key.clone());
            async move {
                let result = server.call(&name, input, &ctx).await?;
                server.answer(&result, &key)
            }
        })
    }

    async fn call(&self, tool: &str, input: Value, ctx: &CallCtx) -> Result<Value, Failure> {
        let token = self.tokens.get() + 1;
        self.tokens.set(token);
        let (tx, mut reports) = mpsc::unbounded_channel();
        self.progress.borrow_mut().insert(token, tx);
        let arguments = if input.is_null() { json!({}) } else { input };
        let params = json!({ "name": tool, "arguments": arguments, "_meta": { "progressToken": token } });
        let mut pending = self.peer.start("tools/call", params);
        let answer = loop {
            tokio::select! {
                biased;
                answer = pending.wait() => break answer.map_err(|err| Failure::new(format!("MCP error {}: {}", err.code, err.message))),
                Some(text) = reports.recv() => {
                    if let Some(say) = &ctx.progress {
                        say(text);
                    }
                }
                () = ctx.abort.cancelled() => break Err(Failure::aborted()),
                () = tokio::time::sleep(CALL) => break Err(Failure::new("MCP error -32001: Request timed out")),
            }
        };
        self.progress.borrow_mut().remove(&token);
        answer
    }

    /// A tool's answer as the model reads it. A server with an output schema
    /// says the same thing twice, and the typed one is taken.
    fn answer(&self, result: &Value, tool: &str) -> Result<Value, Failure> {
        let (text, media) = blocks_text(result.list("content"));
        let out = match result.at(&["structuredContent"]) {
            Some(structured) => structured.clone(),
            None if text.is_empty() => "(empty result)".into(),
            None => text.into(),
        };
        if result.flag("isError") == Some(true) {
            return Err(Failure::new(out.as_str().map_or_else(|| out.to_string(), Into::into)));
        }
        let named = media.into_iter().map(|(data, media_type)| Media { tool: tool.into(), data, media_type });
        self.media.borrow_mut().extend(named);
        Ok(out)
    }

    fn prompt(self: &Rc<Self>, listed: Value) -> Command {
        let name = listed.text("name").unwrap_or_default().to_string();
        let server = self.clone();
        Command {
            description: listed.text("description").map_or_else(|| format!("{name} (MCP prompt from {})", self.name), Into::into),
            body: format!("(the {name} prompt from {})", self.name),
            name: format!("{}:{name}", self.name),
            fetch: Some(Rc::new(move |line| {
                let (server, name) = (server.clone(), name.clone());
                let arguments = prompt_args(listed.list("arguments"), &line);
                Box::pin(async move {
                    let what = format!("get prompt {name} from {}", server.name);
                    let params = json!({ "name": name, "arguments": arguments });
                    let got = within(CALL, &what, server.peer.request("prompts/get", params)).await?;
                    let said: Vec<String> =
                        got.list("messages").iter().map(|m| blocks_text(std::slice::from_ref(&m["content"])).0).collect();
                    let text = said.join("\n\n").trim().to_string();
                    Ok(if text.is_empty() { format!("(the {name} prompt from {} is empty)", server.name) } else { text })
                })
            })),
        }
    }

    /// Three tools and not one per resource: a server can hold thousands.
    fn resource_tools(self: &Rc<Self>) -> [Tool; 3] {
        let none = || json!({ "type": "object", "properties": {} });
        let name = &self.name;
        let listing = |method: &'static str, key: &'static str, uri: &'static str, empty: String| {
            let server = self.clone();
            move |_: Value, _: CallCtx| {
                let (server, empty) = (server.clone(), empty.clone());
                async move {
                    let listed = server.list(method, key, CALL).await?;
                    let lines: Vec<String> = listed
                        .iter()
                        .map(|r| {
                            let parts = [r.text(uri), r.text("name"), r.text("description")];
                            parts.into_iter().flatten().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" — ")
                        })
                        .collect();
                    Ok(if lines.is_empty() { empty } else { lines.join("\n") }.into())
                }
            }
        };
        let (server, key) = (self.clone(), tool_key(name, "read_resource"));
        let read = move |input: Value, _: CallCtx| {
            let (server, key) = (server.clone(), key.clone());
            async move {
                let uri = input.text("uri").filter(|u| !u.is_empty()).ok_or_else(|| Failure::new("uri is required"))?;
                let what = format!("read resource {uri} from {}", server.name);
                let got = within(CALL, &what, server.peer.request("resources/read", json!({ "uri": uri }))).await?;
                server.answer(&json!({ "content": got["contents"] }), &key)
            }
        };
        [
            self.make(
                "list_resources",
                format!("List the resources available from the {name} MCP server, as uri, name and description."),
                none(),
                listing("resources/list", "resources", "uri", format!("{name} exposes no fixed resources (see list_resource_templates).")),
            ),
            self.make(
                "list_resource_templates",
                format!("List the resource URI templates of the {name} MCP server (RFC 6570, e.g. file:///{{path}}). Fill one in and pass it to read_resource."),
                none(),
                listing("resources/templates/list", "resourceTemplates", "uriTemplate", format!("{name} has no resource templates.")),
            ),
            self.make(
                "read_resource",
                format!("Read one resource from the {name} MCP server by its uri — one from list_resources, or a filled-in list_resource_templates template."),
                json!({ "type": "object", "properties": { "uri": { "type": "string", "description": "The resource uri" } }, "required": ["uri"] }),
                read,
            ),
        ]
    }
}

impl Handler for Server {
    fn request(self: Rc<Self>, method: String, params: Value, cancel: CancellationToken) -> LocalBoxFuture<'static, Answer> {
        match method.as_str() {
            "ping" => Box::pin(async { Ok(json!({})) }),
            "roots/list" => {
                let roots = self.hooks.roots();
                Box::pin(async move { Ok(json!({ "roots": roots })) })
            }
            "elicitation/create" if self.hooks.elicitation().is_some() => self.hooks.elicit(&self.name, params),
            "sampling/createMessage" => self.hooks.sample(&self.name, params, cancel),
            _ => Box::pin(async move { Err(RpcError::method_not_found(&method)) }),
        }
    }

    fn notification(self: Rc<Self>, method: String, params: Value) {
        match method.as_str() {
            "notifications/progress" => {
                let token = params.number("progressToken").unwrap_or(0.0) as u64;
                let at = |key: &str| params.number(key).map(|n| num(n).to_string());
                let done = at("progress").unwrap_or_default();
                let of = at("total").map_or(done.clone(), |total| format!("{done}/{total}"));
                let said = params.text("message").filter(|m| !m.is_empty());
                let text = said.map_or_else(|| format!("Progress: {of}"), |message| format!("{message} ({of})"));
                if let Some(listener) = self.progress.borrow().get(&token) {
                    let _ = listener.send(text);
                }
            }
            "notifications/tools/list_changed" => {
                tokio::task::spawn_local(async move { self.list_tools().await });
            }
            "notifications/prompts/list_changed" => {
                tokio::task::spawn_local(async move {
                    if self.list_prompts().await.is_ok() {
                        self.hooks.prompts_changed();
                    }
                });
            }
            // The log is where it is useful: the harness splices it into errors.
            "notifications/message" => {
                let said = params["data"].as_str().map_or_else(|| params["data"].to_string(), Into::into);
                crate::log!("[mcp {}] {}: {said}", self.name, params.text("level").unwrap_or("info"));
            }
            _ => {}
        }
    }
}

/// A command's one line as a prompt's named arguments: `key=value` words, and
/// what is left over goes to the first argument nobody gave.
fn prompt_args(declared: &[Value], line: &str) -> Map<String, Value> {
    let names: Vec<&str> = declared.iter().filter_map(|d| d.text("name")).collect();
    let mut args = Map::new();
    let mut rest = Vec::new();
    for word in line.split_whitespace() {
        match word.split_once('=').filter(|(key, _)| names.contains(key)) {
            Some((key, value)) => {
                args.insert(key.into(), value.into());
            }
            None => rest.push(word),
        }
    }
    let open = |d: &&Value| d.text("name").is_some_and(|n| !args.contains_key(n));
    let first = declared.iter().find(|d| d.flag("required") == Some(true) && open(d)).or_else(|| declared.iter().find(open));
    if let (Some(name), false) = (first.and_then(|d| d.text("name")), rest.is_empty()) {
        args.insert(name.into(), rest.join(" ").into());
    }
    args
}

/// The words of a list of content blocks, and the media among them as
/// `(data, type)`. A read's contents come bare, and an embedded resource wraps
/// the same thing.
pub fn blocks_text(blocks: &[Value]) -> (String, Vec<(String, String)>) {
    let mut words: Vec<String> = Vec::new();
    let mut media = Vec::new();
    for block in blocks.iter().filter(|b| b.is_object()) {
        let kind = block.text("type").unwrap_or_default();
        let inner = block.at(&["resource"]).filter(|_| kind == "resource").unwrap_or(block);
        let mut binary = |data: &str, media_type: String, uri: &str| {
            let kb = (data.len() as f64 * 3.0 / 4.0 / 1024.0).round();
            let at = if uri.is_empty() { String::new() } else { format!(", {uri}") };
            let label = format!("{media_type}, {kb} KB{at}");
            if media_type.starts_with("image/") || media_type.starts_with("audio/") {
                media.push((data.to_string(), media_type));
                words.push(format!("[{label} — attached for you to see]"));
            } else {
                words.push(format!("[binary {label} — not readable as text]"));
            }
        };
        if let Some(text) = inner.text("text") {
            words.push(text.into());
        } else if let Some(blob) = inner.text("blob") {
            binary(blob, inner.text("mimeType").unwrap_or("application/octet-stream").into(), inner.text("uri").unwrap_or_default());
        } else if let (Some(data), "image" | "audio") = (block.text("data"), kind) {
            binary(data, block.text("mimeType").map_or_else(|| format!("{kind}/*"), Into::into), "");
        } else if let (Some(uri), "resource_link") = (block.text("uri"), kind) {
            let name = block.text("name").filter(|n| !n.is_empty()).map(|n| format!(" ({n})")).unwrap_or_default();
            let about = block.text("description").filter(|d| !d.is_empty()).map(|d| format!(" — {d}")).unwrap_or_default();
            words.push(format!("[resource: {uri}{name}{about}]"));
        } else {
            words.push(block.to_string());
        }
    }
    (words.join("\n"), media)
}

/* ---- transports ---- */

type Out = mpsc::UnboundedReceiver<Value>;
type In = mpsc::UnboundedSender<Value>;

/// Put a server behind a pair of message channels. `closed` ends it.
fn transport(spec: &Value, out: Out, inward: In, closed: CancellationToken) -> Result<(), Failure> {
    match spec.text("type") {
        Some(kind @ ("http" | "sse")) => {
            let url = url::Url::parse(spec.text("url").unwrap_or_default()).map_err(|err| Failure::new(format!("Invalid URL: {err}")))?;
            let mut headers = reqwest::header::HeaderMap::new();
            for h in spec.list("headers") {
                let name = reqwest::header::HeaderName::from_bytes(h.text("name").unwrap_or_default().as_bytes());
                let value = reqwest::header::HeaderValue::from_str(h.text("value").unwrap_or_default());
                if let (Ok(name), Ok(value)) = (name, value) {
                    headers.insert(name, value);
                }
            }
            let client = reqwest::Client::builder()
                .connect_timeout(CONNECT)
                .default_headers(headers)
                .build()
                .map_err(|err| Failure::new(deepest(&err)))?;
            let remote = Rc::new(Remote { client, url, inward, closed, session: RefCell::default(), protocol: RefCell::default() });
            if kind == "sse" {
                tokio::task::spawn_local(remote.events(out));
            } else {
                tokio::task::spawn_local(remote.streamable(out));
            }
            Ok(())
        }
        None | Some("stdio") if spec.text("command").is_some() => stdio(spec, out, inward, closed),
        kind => Err(Failure::new(format!("unsupported MCP transport: {}", kind.unwrap_or("unknown")))),
    }
}

fn stdio(spec: &Value, mut out: Out, inward: In, closed: CancellationToken) -> Result<(), Failure> {
    let command = spec.text("command").unwrap_or_default();
    let env = spec.list("env").iter().filter_map(|v| Some((v.text("name")?, v.text("value")?)));
    let mut child = tokio::process::Command::new(command)
        .args(spec.list("args").iter().filter_map(Value::as_str))
        .envs(env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|err| Failure::new(format!("spawn {command}: {err}")))?;
    let pid = child.id().map(|p| p as i32);
    pid.into_iter().for_each(background::track);
    let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        return Err(Failure::new("the server has no pipes"));
    };
    let ended = closed.clone();
    tokio::task::spawn_local(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            // A server that prints prose to stdout is ignored, not refused.
            if let Ok(message) = serde_json::from_str(&line) {
                let _ = inward.send(message);
            }
        }
        ended.cancel();
    });
    tokio::task::spawn_local(async move {
        loop {
            let message = tokio::select! {
                message = out.recv() => message,
                () = closed.cancelled() => None,
            };
            let Some(message) = message else { break };
            if stdin.write_all(format!("{message}\n").as_bytes()).await.is_err() {
                closed.cancel();
            }
        }
        // Its input closing is how a server is asked to leave.
        drop(stdin);
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        background::kill_group(pid);
        let _ = child.wait().await;
        pid.into_iter().for_each(background::untrack);
    });
    Ok(())
}

/// A server over HTTP: streamable, or the older event stream.
struct Remote {
    client: reqwest::Client,
    url: url::Url,
    inward: In,
    closed: CancellationToken,
    session: RefCell<Option<String>>,
    protocol: RefCell<Option<String>>,
}

impl Remote {
    fn dress(&self, mut request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if let Some(session) = &*self.session.borrow() {
            request = request.header("mcp-session-id", session);
        }
        if let Some(protocol) = &*self.protocol.borrow() {
            request = request.header("mcp-protocol-version", protocol);
        }
        request
    }

    async fn streamable(self: Rc<Self>, mut out: Out) {
        loop {
            let message = tokio::select! {
                message = out.recv() => message,
                () = self.closed.cancelled() => None,
            };
            let Some(message) = message else { break };
            let remote = self.clone();
            let handshake = matches!(message.text("method"), Some("initialize" | "notifications/initialized"));
            let sending = async move { remote.post(&remote.url, message).await };
            // The session's id comes with the first answer, so that goes alone.
            if handshake { sending.await } else { drop(tokio::task::spawn_local(sending)) }
        }
        if self.session.borrow().is_some() {
            let _ = tokio::time::timeout(Duration::from_secs(2), self.dress(self.client.delete(self.url.clone())).send()).await;
        }
    }

    async fn post(self: &Rc<Self>, url: &url::Url, message: Value) {
        let id = message.get("id").filter(|_| message.get("method").is_some()).cloned();
        let initialized = message.text("method") == Some("notifications/initialized");
        let work = async {
            let request = self.client.post(url.clone()).header("accept", "application/json, text/event-stream").json(&message);
            let response = self.dress(request).send().await.map_err(|err| deepest(&err))?;
            if let Some(session) = response.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
                self.session.replace(Some(session.into()));
            }
            let status = response.status();
            if !status.is_success() {
                let body = response.text().await.unwrap_or_default();
                return Err(format!("Error POSTing to endpoint (HTTP {}): {body}", status.as_u16()));
            }
            let kind = response.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
            if kind.starts_with("text/event-stream") {
                self.read_events(response, |_| {}).await;
            } else if kind.starts_with("application/json") {
                match response.json::<Value>().await.map_err(|err| deepest(&err))? {
                    Value::Array(all) => all.into_iter().for_each(|m| self.receive(m)),
                    one => self.receive(one),
                }
            }
            Ok(())
        };
        let sent = tokio::select! {
            sent = work => sent,
            () = self.closed.cancelled() => return,
        };
        // Said to whoever waits on it: the other side never will.
        if let (Err(why), Some(id)) = (sent, id) {
            let _ = self.inward.send(json!({ "id": id, "error": { "code": -32000, "message": why } }));
        } else if initialized {
            let remote = self.clone();
            tokio::task::spawn_local(async move { remote.listen().await });
        }
    }

    fn receive(&self, message: Value) {
        if let Some(protocol) = message.at(&["result", "protocolVersion"]).and_then(Value::as_str) {
            self.protocol.replace(Some(protocol.into()));
        }
        let _ = self.inward.send(message);
    }

    /// What the server says unasked comes on a stream of its own, which not
    /// every server has.
    async fn listen(&self) {
        let mut wait = Duration::from_secs(1);
        while !self.closed.is_cancelled() {
            let request = self.dress(self.client.get(self.url.clone()).header("accept", "text/event-stream"));
            match request.send().await {
                Ok(response) if response.status().is_success() => {
                    wait = Duration::from_secs(1);
                    tokio::select! {
                        () = self.read_events(response, |_| {}) => {}
                        () = self.closed.cancelled() => return,
                    }
                }
                Ok(_) => return,
                Err(_) if wait > Duration::from_secs(30) => return,
                Err(_) => {}
            }
            tokio::time::sleep(wait).await;
            wait *= 2;
        }
    }

    async fn read_events(&self, response: reqwest::Response, mut endpoint: impl FnMut(&str)) {
        let mut decoder = sse::Decoder::default();
        let mut bytes = response.bytes_stream();
        while let Some(Ok(chunk)) = bytes.next().await {
            for event in decoder.push(&chunk) {
                if event.name == "endpoint" {
                    endpoint(&event.data);
                } else if let Ok(message) = serde_json::from_str(&event.data) {
                    self.receive(message);
                }
            }
        }
    }

    /// The older transport: one stream in, whose first event says where to
    /// post.
    async fn events(self: Rc<Self>, mut out: Out) {
        let request = self.client.get(self.url.clone()).header("accept", "text/event-stream");
        let refused = |why: String, out: &mut Out| {
            // Whoever is waiting to connect is told why.
            if let Some(id) = out.try_recv().ok().and_then(|m| m.get("id").cloned()) {
                let _ = self.inward.send(json!({ "id": id, "error": { "code": -32000, "message": why } }));
            }
        };
        let response = match request.send().await {
            Ok(response) if response.status().is_success() => response,
            Ok(response) => {
                refused(format!("SSE error: Non-200 status code ({})", response.status().as_u16()), &mut out);
                return;
            }
            Err(err) => {
                refused(format!("SSE error: {}", deepest(&err)), &mut out);
                return;
            }
        };
        let (tx, mut endpoints) = mpsc::unbounded_channel();
        let reader = self.clone();
        tokio::task::spawn_local(async move {
            let base = reader.url.clone();
            let found = |at: &str| {
                let _ = tx.send(base.join(at));
            };
            tokio::select! {
                () = reader.read_events(response, found) => {}
                () = reader.closed.cancelled() => {}
            }
            reader.closed.cancel();
        });
        let Some(Ok(endpoint)) = endpoints.recv().await else { return };
        loop {
            let message = tokio::select! {
                message = out.recv() => message,
                () = self.closed.cancelled() => None,
            };
            let Some(message) = message else { return };
            let (remote, endpoint) = (self.clone(), endpoint.clone());
            tokio::task::spawn_local(async move { remote.post(&endpoint, message).await });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_made_one_a_provider_takes() {
        assert_eq!(tool_key("My Server!", "do.it"), "mcp__My_Server___do_it");
        assert_eq!(tool_key("a", "b-c"), "mcp__a__b-c");
    }

    #[test]
    fn a_line_becomes_a_prompts_arguments() {
        let declared = [json!({ "name": "tone" }), json!({ "name": "who", "required": true })];
        assert_eq!(Value::from(prompt_args(&declared, "tone=dry ada lovelace")), json!({ "tone": "dry", "who": "ada lovelace" }));
        assert_eq!(Value::from(prompt_args(&[], "x")), json!({}));
    }

    #[test]
    fn every_block_is_read_as_words() {
        let (text, media) = blocks_text(&[
            json!({ "type": "text", "text": "hi" }),
            json!({ "type": "image", "data": "AAAA", "mimeType": "image/png" }),
            json!({ "type": "resource_link", "uri": "mem://a", "name": "A" }),
            json!({ "type": "resource", "resource": { "uri": "x", "blob": "AA", "mimeType": "application/zip" } }),
            json!({ "type": "odd" }),
        ]);
        assert_eq!(text, "hi\n[image/png, 0 KB — attached for you to see]\n[resource: mem://a (A)]\n[binary application/zip, 0 KB, x — not readable as text]\n{\"type\":\"odd\"}");
        assert_eq!(media, [("AAAA".into(), "image/png".into())]);
    }
}
