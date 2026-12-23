//! What an MCP server may ask of its client, answered for one session, and only
//! while a turn runs: a request with no turn behind it has nobody in front of
//! it and nothing to spend.

use crate::app::Agent;
use crate::error::{Failure, RpcError};
use crate::mcp::{Hooks, blocks_text, tool_key};
use crate::messages::{role, text_of, user};
use crate::permissions::{self, Ask, Group};
use crate::provider::{self, Request};
use crate::rpc::Answer;
use crate::session::Session;
use crate::updates::{Emitter, text_content};
use crate::util::{Json, clip, uuid};
use futures::future::LocalBoxFuture;
use serde_json::{Value, json};
use std::path::Path;
use std::rc::{Rc, Weak};
use tokio_util::sync::CancellationToken;

pub struct SessionHooks {
    pub agent: Rc<Agent>,
    /// Weak, because the session holds the servers that hold this.
    pub session: Weak<Session>,
}

impl SessionHooks {
    fn running(&self) -> Option<Rc<Session>> {
        self.session.upgrade().filter(|s| s.turn_active.get())
    }
}

impl Hooks for SessionHooks {
    fn elicitation(&self) -> Option<Value> {
        self.agent.claims(&["elicitation", "form"]).then(|| {
            if self.agent.claims(&["elicitation", "url"]) { json!({ "form": {}, "url": {} }) } else { json!({ "form": {} }) }
        })
    }

    /// Passed on as ACP's own, the door `ask_user` uses.
    fn elicit(&self, server: &str, params: Value) -> LocalBoxFuture<'static, Answer> {
        let Some(session) = self.running() else { return Box::pin(async { Ok(json!({ "action": "decline" })) }) };
        let message = format!("{server}: {}", params.text("message").unwrap_or_default());
        let request = if params.text("mode") == Some("url") {
            json!({
                "sessionId": session.id, "mode": "url", "message": message,
                "url": params["url"], "elicitationId": params["elicitationId"],
            })
        } else {
            json!({ "sessionId": session.id, "mode": "form", "message": message, "requestedSchema": params["requestedSchema"] })
        };
        let peer = self.agent.peer.clone();
        Box::pin(async move {
            let answer = peer.request("elicitation/create", request).await?;
            Ok(match (answer.text("action"), answer.at(&["content"])) {
                (Some("accept"), Some(content)) => json!({ "action": "accept", "content": content }),
                (Some(action @ ("accept" | "decline")), _) => json!({ "action": action }),
                _ => json!({ "action": "cancel" }),
            })
        })
    }

    fn sample(&self, server: &str, params: Value, cancel: CancellationToken) -> LocalBoxFuture<'static, Answer> {
        let Some(session) = self.running() else {
            return Box::pin(async { Err(RpcError { code: -32603, message: "no turn is running to sample in".into(), data: None }) });
        };
        let (agent, server) = (self.agent.clone(), server.to_string());
        Box::pin(async move {
            sample(&agent, &session, &server, &params, cancel)
                .await
                .map_err(|err| RpcError { code: -32603, message: err.message, data: None })
        })
    }

    fn roots(&self) -> Value {
        let Some(session) = self.session.upgrade() else { return json!([]) };
        let uri = url::Url::from_file_path(&session.cwd).map(String::from).unwrap_or_default();
        let name = Path::new(&session.cwd).file_name().unwrap_or_default().to_string_lossy();
        json!([{ "uri": uri, "name": name }])
    }

    fn prompts_changed(&self) {
        if let Some(session) = self.session.upgrade() {
            self.agent.refresh_commands(&session);
            self.agent.announce_commands(&session);
        }
    }
}

/// Run a server's request on the session's model, behind a permission like any
/// other call: it spends the user's credentials. It is drawn as one too.
async fn sample(agent: &Rc<Agent>, session: &Rc<Session>, server: &str, params: &Value, cancel: CancellationToken) -> Result<Value, Failure> {
    let messages: Vec<Value> = params
        .list("messages")
        .iter()
        .map(|m| {
            let blocks = m.list("content");
            let (text, media) = blocks_text(if blocks.is_empty() { std::slice::from_ref(&m["content"]) } else { blocks });
            if role(m) == "assistant" {
                return json!({ "role": "assistant", "content": text });
            }
            if media.is_empty() {
                return user(text);
            }
            let mut content = vec![json!({ "type": "text", "text": text })];
            content.extend(media.iter().map(|(data, kind)| json!({ "type": "file", "mediaType": kind, "data": data })));
            user(content)
        })
        .collect();
    let first = messages.iter().find(|m| role(m) == "user").map(text_of).unwrap_or_default();
    let preview = clip(&first.split_whitespace().collect::<Vec<_>>().join(" "), 79);
    let title = if preview.is_empty() { format!("{server} asks the model") } else { format!("{server} asks the model: {preview}") };
    let emit = Emitter::new(&agent.peer, &agent.store, &session.id);
    let (id, tool) = (uuid(), tool_key(server, "sampling"));
    let mut input = json!({ "maxTokens": params["maxTokens"], "messages": params["messages"] });
    if let Some(system) = params.text("systemPrompt") {
        input["systemPrompt"] = system.into();
    }
    // Announced before the ask, under its id: the card finds its row by it.
    emit.update(json!({
        "sessionUpdate": "tool_call", "toolCallId": id, "title": title, "name": tool,
        "kind": "think", "status": "pending", "rawInput": input,
    }));
    let work = async {
        let ask = Ask { call: &id, tool: &tool, title, kind: "think", input };
        permissions::check(&agent.peer, session, Group::Mcp, ask).await?;
        emit.update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "status": "in_progress" }));
        let request = Request {
            model: session.model(),
            system: params.text("systemPrompt").map(Into::into),
            messages,
            max_output: params.number("maxTokens").map(|n| n as u64),
            temperature: params.number("temperature"),
            stop: params.list("stopSequences").iter().filter_map(Value::as_str).map(Into::into).collect(),
            ..Request::default()
        };
        let abort = session.abort_token();
        tokio::select! {
            done = provider::complete(&agent.env, &request, &abort, |_| {}, |_| {}) => done,
            () = cancel.cancelled() => Err(Failure::aborted()),
        }
    };
    match work.await {
        Ok((text, finish)) => {
            emit.update(json!({
                "sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed",
                "content": text_content(&text), "rawOutput": { "output": text },
            }));
            let stop = if finish == "length" { "maxTokens" } else { "endTurn" };
            Ok(json!({ "role": "assistant", "model": session.model(), "stopReason": stop, "content": { "type": "text", "text": text } }))
        }
        Err(err) => {
            emit.update(json!({
                "sessionUpdate": "tool_call_update", "toolCallId": id, "status": "failed", "content": text_content(&err.message),
            }));
            Err(err)
        }
    }
}
