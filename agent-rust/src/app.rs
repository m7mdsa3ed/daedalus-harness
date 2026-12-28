//! The agent as an ACP client sees it: every method, and the sessions behind
//! them.

use crate::background;
use crate::commands;
use crate::compaction;
use crate::env::AgentEnv;
use crate::error::RpcError;
use crate::goal;
use crate::mcp::{Hooks, Mcp};
use crate::mcp_hooks::SessionHooks;
use crate::messages::without_open_calls;
use crate::rpc::{Answer, Handler, Peer};
use crate::session::{Mode, Session};
use crate::store::{Archived, Store};
use crate::tools::Rt;
use crate::turn::{self, Books};
use crate::updates::Emitter;
use crate::util::{Json, iso, uuid};
use futures::future::LocalBoxFuture;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use tokio_util::sync::CancellationToken;

pub struct Agent {
    pub env: AgentEnv,
    pub store: Rc<Store>,
    pub peer: Rc<Peer>,
    caps: RefCell<Value>,
    sessions: RefCell<HashMap<String, Rc<Session>>>,
}

fn session_id(params: &Value) -> Result<&str, RpcError> {
    params.text("sessionId").ok_or_else(|| RpcError::invalid_params("sessionId is required"))
}

/// The instructions a session request carries: what goes in the persona's
/// place, and what stands in for the core instructions.
///
/// ACP's `systemPrompt` first, AIR's `customInstructions` where it is absent.
/// A mode or a block this runtime cannot apply is an error *instead of* a
/// session, never read as something near it.
fn instructions(params: &Value) -> Result<(Option<String>, Option<String>), RpcError> {
    let fallback = params.at(&["_meta", "jetbrains", "air", "customInstructions"]).and_then(Value::as_str).map(String::from);
    let Some(prompt) = params.at(&["systemPrompt"]) else { return Ok((fallback, None)) };
    let mode = prompt.text("mode").unwrap_or_default();
    if !matches!(mode, "append" | "override") {
        return Err(RpcError::invalid_params(format!("unsupported systemPrompt mode: {mode}")));
    }
    let mut texts = Vec::new();
    for block in prompt.list("content") {
        match block.text("type") {
            Some("text") => texts.push(block.text("text").unwrap_or_default()),
            kind => {
                let kind = kind.unwrap_or("unknown");
                return Err(RpcError::invalid_params(format!("unsupported systemPrompt content block: {kind}")));
            }
        }
    }
    let text = texts.join("\n");
    if mode == "override" {
        return Ok((fallback, Some(text)));
    }
    Ok((Some(text).filter(|t| !t.is_empty()).or(fallback), None))
}

impl Agent {
    pub fn new(env: AgentEnv, store: Rc<Store>, peer: Rc<Peer>) -> Rc<Self> {
        Rc::new(Self { env, store, peer, caps: RefCell::default(), sessions: RefCell::default() })
    }

    /// Whether the client said it can take something. What it did not claim is
    /// withheld: a feature offered to a client that cannot draw it is a hang.
    pub fn claims(&self, path: &[&str]) -> bool {
        self.caps.borrow().at(path).is_some_and(|v| *v != Value::Bool(false))
    }

    fn booleans(&self) -> bool {
        self.claims(&["session", "configOptions", "boolean"])
    }

    fn session(&self, params: &Value) -> Result<Rc<Session>, RpcError> {
        let id = session_id(params)?;
        self.sessions.borrow().get(id).cloned().ok_or_else(|| RpcError::session_not_found(id))
    }

    fn close(&self, id: &str) -> bool {
        let Some(session) = self.sessions.borrow_mut().remove(id) else { return false };
        session.cancel();
        background::close(&session);
        if let Some(mcp) = &*session.mcp.borrow() {
            mcp.close();
        }
        true
    }

    /// End everything. The last thing before the process goes.
    pub fn shutdown(&self) {
        let ids: Vec<String> = self.sessions.borrow().keys().cloned().collect();
        for id in &ids {
            self.close(id);
        }
        self.store.settle();
        background::kill_all();
    }

    async fn open(self: &Rc<Self>, id: &str, cwd: &str, params: &Value) -> Result<Rc<Session>, RpcError> {
        // Before anything is torn down: a request refused leaves things as they were.
        let (persona, core) = instructions(params)?;
        self.close(id);
        let session = Rc::new(Session::new(id, cwd, &self.env));
        if persona.is_some() {
            session.persona.replace(persona);
        }
        session.prompt_override.replace(core);
        let hooks: Rc<dyn Hooks> = Rc::new(SessionHooks { agent: self.clone(), session: Rc::downgrade(&session) });
        let mcp = Mcp::connect(params.list("mcpServers"), &hooks, &session.returned).await;
        session.mcp.replace(Some(Rc::new(mcp)));
        self.refresh_commands(&session);
        self.sessions.borrow_mut().insert(id.into(), session.clone());
        Ok(session)
    }

    /// The workspace's commands first, so one of them shadows a server's prompt
    /// of the same name.
    pub fn refresh_commands(&self, session: &Session) {
        let mut all = commands::scan_commands(&session.cwd);
        all.extend(session.mcp.borrow().iter().flat_map(|m| m.prompts()));
        session.commands.replace(all);
    }

    /// Said after the answer under way: a client cannot file news about a
    /// session it has not been told the id of.
    pub fn announce_commands(&self, session: &Rc<Session>) {
        let (peer, session) = (self.peer.clone(), session.clone());
        tokio::task::spawn_local(async move {
            let commands = commands::available(&session.commands.borrow());
            peer.notify("session/update", json!({
                "sessionId": session.id,
                "update": { "sessionUpdate": "available_commands_update", "availableCommands": commands },
            }));
        });
    }

    fn initialize(&self, params: &Value) -> Value {
        self.caps.replace(params["clientCapabilities"].clone());
        let air = json!({ "version": 1, "capabilities": ["customInstructions"] });
        let mut own = air.clone();
        own["goal"] = goal::capability();
        json!({
            "protocolVersion": 1,
            "agentInfo": { "name": "daedalus-agent", "version": crate::VERSION },
            "agentCapabilities": {
                "loadSession": true,
                /* A claim about what this loop can carry, not about the model
                   behind it. */
                "promptCapabilities": { "image": true, "audio": true, "embeddedContext": true },
                "mcpCapabilities": { "http": true, "sse": true },
                "sessionCapabilities": {
                    "list": {}, "fork": {}, "close": {}, "delete": {}, "resume": {},
                    "systemPrompt": { "mode": { "override": {} } },
                    "archive": {},
                },
                "_meta": {
                    turn::PAUSE_CAPABILITY: true,
                    compaction::CAPABILITY: true,
                    turn::RETRY_NOW_CAPABILITY: true,
                    background::KILL_CAPABILITY: true,
                    background::MOVE_CAPABILITY: true,
                    goal::IN_PROMPT_CAPABILITY: true,
                    "jetbrains": { "air": air },
                },
            },
            // Where the adapters of other runtimes put the goal, and so where it is read.
            "_meta": { "jetbrains": { "air": own } },
        })
    }

    async fn create(self: &Rc<Self>, params: &Value) -> Answer {
        let cwd = params.text("cwd").ok_or_else(|| RpcError::invalid_params("cwd is required"))?;
        let id = uuid();
        let session = self.open(&id, cwd, params).await?;
        self.store.create(&id, cwd);
        self.announce_commands(&session);
        Ok(json!({
            "sessionId": id, "modes": session.mode_state(), "configOptions": session.config_options(self.booleans()),
        }))
    }

    /// Bring a session back, telling its whole story again or, for a client
    /// that already has it, not.
    async fn restore(self: &Rc<Self>, params: &Value, replay: bool) -> Answer {
        let id = session_id(params)?;
        let history = self.store.read(id).ok_or_else(|| RpcError::session_not_found(id))?;
        let cwd = params.text("cwd").filter(|c| !c.is_empty()).unwrap_or(&history.cwd);
        let session = self.open(id, cwd, params).await?;
        session.messages.replace(without_open_calls(history.messages));
        session.last_tokens.set(history.last_tokens);
        session.title.replace(self.store.title(id));
        if let Some(mode) = history.mode.as_deref().and_then(Mode::parse) {
            session.mode.set(mode);
        }
        if replay {
            for update in history.updates {
                self.peer.notify("session/update", update);
            }
        }
        /* State, not history, so it is said again rather than replayed, and
           before the answer: after it, a client would read a clear and then the
           goal. */
        if history.goal.is_some() {
            self.peer.notify("session/update", json!({ "sessionId": id, "update": goal::update(history.goal.as_ref()) }));
        }
        session.goal.replace(history.goal);
        self.announce_commands(&session);
        Ok(json!({ "modes": session.mode_state(), "configOptions": session.config_options(self.booleans()) }))
    }

    fn fork(&self, params: &Value) -> Answer {
        /* The fork opens no session, so the prompt has nowhere to land, but one
           that cannot be applied is still an error instead of a fork. */
        instructions(params)?;
        let id = session_id(params)?;
        let point = params.at(&["_meta", "jetbrains", "air", "fork", "messageId"]).and_then(Value::as_str);
        if let Some(fork) = self.store.fork(id, point) {
            return Ok(json!({ "sessionId": fork }));
        }
        Err(match point {
            Some(point) if self.store.has(id) => RpcError::invalid_params(format!("no message {point} in session {id} to fork at")),
            _ => RpcError::session_not_found(id),
        })
    }

    fn list(&self, params: &Value) -> Answer {
        let archived = match params.at(&["archived"]).map(|a| a.as_str().unwrap_or_default()) {
            None | Some("exclude") => Archived::Exclude,
            Some("include") => Archived::Include,
            Some("only") => Archived::Only,
            Some(other) => return Err(RpcError::invalid_params(format!("unsupported archived filter: {other}"))),
        };
        let (rows, next) = self.store.list(params.text("cwd"), params.text("cursor"), archived);
        let rows: Vec<Value> = rows
            .iter()
            .map(|e| {
                json!({
                    "sessionId": e["sessionId"], "cwd": e["cwd"], "title": e["title"],
                    "updatedAt": iso(e.number("updatedAt").unwrap_or(0.0) as i64),
                    "archived": e.flag("archived") == Some(true),
                })
            })
            .collect();
        Ok(json!({ "sessions": rows, "nextCursor": next }))
    }

    fn set_mode(&self, params: &Value) -> Answer {
        let session = self.session(params)?;
        let id = params.text("modeId").unwrap_or_default();
        let mode = Mode::parse(id).ok_or_else(|| RpcError::invalid_params(format!("unknown mode: {id}")))?;
        session.mode.set(mode);
        // Written down, so a thread comes back in the mode it was left in.
        self.store.set_mode(&session.id, id);
        self.peer.notify("session/update", json!({
            "sessionId": session.id, "update": { "sessionUpdate": "current_mode_update", "currentModeId": id },
        }));
        Ok(json!({}))
    }

    fn set_option(&self, params: &Value) -> Answer {
        let session = self.session(params)?;
        let (id, value) = (params.text("configId").unwrap_or_default(), &params["value"]);
        if !session.set_config(id, value) {
            let value = value.as_str().map_or_else(|| value.to_string(), String::from);
            return Err(RpcError::invalid_params(format!("invalid config option: {id} = {value}")));
        }
        let options = session.config_options(self.booleans());
        self.peer.notify("session/update", json!({
            "sessionId": session.id, "update": { "sessionUpdate": "config_option_update", "configOptions": options },
        }));
        Ok(json!({ "configOptions": options }))
    }

    /// Summarize on request. Where the loop stands decides how: *running*, the
    /// history is being read, so it is booked for the next boundary and answered
    /// at once; *held* or *idle*, it is done now, and the answer waits for it.
    async fn compact(self: &Rc<Self>, params: &Value, cancel: CancellationToken) -> Answer {
        let session = self.session(params)?;
        if session.turn_active.get() && !session.held() {
            session.compact_requested.set(true);
            return Ok(json!({ "compacted": false, "deferred": true, "turnActive": true }));
        }
        let under_way = session.compacting.borrow().clone();
        if let Some(done) = under_way {
            done.cancelled().await;
        }
        let done = CancellationToken::new();
        session.compacting.replace(Some(done.clone()));
        let abort = session.abort_token().child_token();
        let rt = Rt {
            agent: self.clone(),
            emit: Emitter::new(&self.peer, &self.store, &session.id),
            session: session.clone(),
            books: Rc::new(Books::default()),
            subagent: false,
        };
        let result = tokio::select! {
            result = compaction::compact(&rt, &abort, false) => result,
            () = cancel.cancelled() => {
                Err(crate::error::Failure::aborted())
            }
        };
        if let Err(err) = &result {
            crate::log!("compaction failed: {}", err.text());
        }
        session.compacting.replace(None);
        done.cancel();
        Ok(json!({ "compacted": result.is_ok(), "deferred": false, "turnActive": session.turn_active.get() }))
    }

    async fn answer(self: Rc<Self>, method: &str, params: Value, cancel: CancellationToken) -> Answer {
        let params = &params;
        let held = |session: &Session| json!({ "paused": session.paused.get(), "turnActive": session.turn_active.get() });
        match method {
            "initialize" => Ok(self.initialize(params)),
            "session/new" => self.create(params).await,
            "session/load" => self.restore(params, true).await,
            "session/resume" => self.restore(params, false).await,
            "session/fork" => self.fork(params),
            "session/prompt" => {
                let session = self.session(params)?;
                turn::prompt(&self, &session, params.list("prompt"), cancel).await
            }
            "session/set_mode" => self.set_mode(params),
            "session/set_config_option" => self.set_option(params),
            "session/list" => self.list(params),
            "session/archive" => {
                let id = session_id(params)?;
                // The flag first: a refusal must not have closed anything.
                if !self.store.set_archived(id, true) {
                    return Err(RpcError::session_not_found(id));
                }
                self.close(id);
                Ok(json!({}))
            }
            "session/unarchive" => {
                let id = session_id(params)?;
                if self.store.set_archived(id, false) { Ok(json!({})) } else { Err(RpcError::session_not_found(id)) }
            }
            // Closing what is not open is teardown of nothing, not a failure.
            "session/close" => {
                self.close(session_id(params)?);
                Ok(json!({}))
            }
            "session/delete" => {
                let id = session_id(params)?;
                let live = self.close(id);
                if self.store.delete(id) || live { Ok(json!({})) } else { Err(RpcError::session_not_found(id)) }
            }
            turn::PAUSE_METHOD => {
                let session = self.session(params)?;
                session.pause();
                Ok(held(&session))
            }
            turn::RESUME_METHOD => {
                let session = self.session(params)?;
                session.resume();
                Ok(held(&session))
            }
            turn::RETRY_NOW_METHOD => Ok(json!({ "woken": self.session(params)?.retry_now() })),
            background::KILL_METHOD => {
                session_id(params)?;
                let job = params.text("jobId").filter(|id| !id.is_empty());
                let job = job.ok_or_else(|| RpcError::invalid_params("jobId is required"))?;
                Ok(json!({ "stopped": background::stop(&*self.session(params)?, job) }))
            }
            background::MOVE_METHOD => {
                session_id(params)?;
                let call = match params.get("toolCallId") {
                    None => None,
                    Some(id) => Some(id.as_str().filter(|id| !id.is_empty()).ok_or_else(|| RpcError::invalid_params("toolCallId must be a non-empty string"))?),
                };
                let session = self.session(params)?;
                let emit = Emitter::new(&self.peer, &self.store, &session.id);
                Ok(json!({ "moved": background::move_foreground(&session, &emit, call) }))
            }
            goal::CONTROL_METHOD => {
                let (_, action) = goal::parse_request(params)?;
                let session = self.session(params)?;
                session.act_on_goal(&action);
                Emitter::new(&self.peer, &self.store, &session.id).goal(session.goal.borrow().as_ref());
                Ok(json!({}))
            }
            compaction::METHOD => self.compact(params, cancel).await,
            _ => Err(RpcError::method_not_found(method)),
        }
    }
}

impl Handler for Agent {
    fn request(self: Rc<Self>, method: String, params: Value, cancel: CancellationToken) -> LocalBoxFuture<'static, Answer> {
        Box::pin(async move { self.answer(&method, params, cancel).await })
    }

    fn notification(self: Rc<Self>, method: String, params: Value) {
        if method == "session/cancel"
            && let Ok(session) = self.session(&params)
        {
            session.cancel();
        }
    }
}
