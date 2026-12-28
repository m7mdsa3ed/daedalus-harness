//! Journal to transcript. A port of client/src/lib/store/session-update.ts and the thread half of
//! reducer.ts: the server never interprets a `session/update`, so every client folds it, and the two
//! folds have to agree. tests/fold.rs holds this one to snapshots written by the TypeScript one.

mod part;

pub use part::Part;

use crate::wire::*;
#[cfg(test)]
use serde_json::Map;
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    User,
    Agent,
    Thought,
    Notice,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Terminal {
    pub data: String,
    pub exit_code: Option<i64>,
    pub exited: bool,
}

/// Something large that rows are drawn from. A copy costs nothing until one of the two is changed.
#[derive(Clone, Debug, PartialEq)]
pub struct Held<T>(std::sync::Arc<T>);

impl<T> Held<T> {
    pub fn new(value: T) -> Self {
        Self(std::sync::Arc::new(value))
    }
}

impl<T> std::ops::Deref for Held<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}

impl<T: Clone> std::ops::DerefMut for Held<T> {
    fn deref_mut(&mut self) -> &mut T {
        std::sync::Arc::make_mut(&mut self.0)
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Tool {
    pub title: String,
    pub name: Option<String>,
    pub status: String,
    pub kind: Option<String>,
    pub raw_input: Value,
    pub raw_output: Value,
    pub content: Vec<Value>,
    pub locations: Vec<Value>,
    pub meta: Value,
    pub terminal: Option<Terminal>,
    pub waiting_since: Option<i64>,
    pub waited_ms: i64,
}

impl Tool {
    pub fn active(&self) -> bool {
        matches!(self.status.as_str(), "pending" | "in_progress")
    }
    pub fn failed(&self) -> bool {
        self.status == "failed"
    }
    /// Whether the reader may move this command to the background, which the agent says once it runs.
    pub fn can_background(&self) -> bool {
        self.status == "in_progress" && vendor(&self.meta, "daedalus")["canBackground"] == true
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Subagent {
    pub session_id: String,
    pub name: String,
    pub task: String,
    /// "running", or how it ended: completed, failed, cancelled, disconnected.
    pub state: String,
    pub can_cancel: bool,
    pub model: Option<String>,
    pub cwd: Option<String>,
    pub prompt: Option<String>,
    pub run_id: Option<String>,
    pub workflow: Option<Value>,
    pub ask: Option<Value>,
    pub usage: Option<Usage>,
    pub duration_ms: Option<i64>,
    pub running_since: Option<i64>,
}

impl Subagent {
    /// What its line is called: the step of the run it is, or its own name.
    pub fn title(&self) -> String {
        self.workflow.as_ref().and_then(|w| w["title"].as_str().or(w["step"].as_str())).unwrap_or(&self.name).to_string()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Text { role: Role, text: String, turn_id: Option<String>, local: bool, sending: bool, attachments: Vec<AttachmentRef>, config: bool, change: Value },
    Tool(Held<Tool>),
    Subagent(Held<Subagent>),
    Plan { entries: Vec<Value>, markdown: Option<String>, uri: Option<String> },
    Error { title: String, reason: Option<String>, detail: Option<String>, retry_text: Option<String>, severity: &'static str, revision: i64, stopped: bool },
    Compaction { status: String, summary: Vec<Value>, error: Option<String> },
    Autonomy { request: String, title: Option<String>, answer: String, timed_out: bool },
    AsyncTask { task_id: String, name: String, description: String, state: String, summary: Option<String>, tool_call_id: Option<String>, progress: Vec<Value> },
    Shell { command: String, running: bool, output: String, exit_code: Option<i64>, timed_out: bool },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub id: String,
    pub parent_id: Option<String>,
    pub at: Option<i64>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub kind: Kind,
    /// Moves on every change, so a view can cache what it derived from the row.
    pub rev: u32,
    /// It began before the part that is held (`fold/part.rs`).
    pub borrowed: bool,
}

impl Item {
    pub fn new(id: impl Into<String>, kind: Kind) -> Self {
        Self { id: id.into(), parent_id: None, at: None, started_at: None, ended_at: None, kind, rev: 0, borrowed: false }
    }
    pub fn tool(&self) -> Option<&Tool> {
        if let Kind::Tool(tool) = &self.kind { Some(tool) } else { None }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct TurnFacts {
    pub usage: Option<Usage>,
    pub duration_ms: Option<i64>,
    pub tool_duration_ms: Option<i64>,
    pub changes: Option<Value>,
}

#[derive(Clone, Debug)]
pub struct Ask {
    pub request_id: String,
    pub request: Value,
    pub from: Option<Value>,
}

#[derive(Default)]
pub struct Thread {
    pub items: Vec<Item>,
    /// Moves with every event but one that only made the words at the end longer.
    pub told: u64,
    tools: HashMap<String, usize>,
    seq: u64,
    pub turn_active: bool,
    pub open_turn: Option<String>,
    pub paused: bool,
    pub paused_by_error: bool,
    pub paused_error: Option<WireError>,
    pub retry: Option<Retry>,
    pub background: bool,
    pub shells: Vec<BackgroundShell>,
    pub can_pause: bool,
    pub can_compact: bool,
    pub can_retry_now: bool,
    pub can_kill_shell: bool,
    pub can_rewind: bool,
    pub goal: Option<Goal>,
    pub goal_actions: Vec<String>,
    pub permissions: Vec<Ask>,
    pub elicitations: Vec<Ask>,
    pub queue: Vec<QueuedMessage>,
    pub modes: Option<Modes>,
    pub config_options: Vec<ConfigOption>,
    pub commands: Vec<CommandInfo>,
    pub usage: Option<Usage>,
    pub context: Option<Context>,
    pub turns: Vec<TurnTick>,
    pub turn_facts: HashMap<String, TurnFacts>,
    pub staged: Option<Value>,
    pub staged_steer_at: Option<i64>,
    pub ttft_ms: Option<i64>,
    pub calls: Vec<Value>,
    pub archived: bool,
    /// Where this thread's agent is in a browser, or an agent it gave work to.
    pub browser: Option<ThreadBrowser>,
    /// When the server last looked for an app that has a browser for this thread's agent.
    pub browser_asked: Option<i64>,
    /// Moves when a row is added or removed, not when one is edited.
    pub shape: u64,
    /// How much of it is held, when that is not all.
    pub part: Option<Part>,
}

/// What rides beside an `update` event.
#[derive(Default, Clone)]
pub struct Beside {
    pub history: bool,
    pub session_id: Option<String>,
    pub at: Option<i64>,
    pub end_at: Option<i64>,
    pub history_text: Option<String>,
    pub history_attachments: Vec<AttachmentRef>,
}

pub fn text(value: &Value) -> Option<String> {
    value.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

/// A vendor's namespace under `_meta`, spelled once.
pub fn vendor<'a>(meta: &'a Value, name: &str) -> &'a Value {
    match name {
        "air" => &meta["jetbrains"]["air"],
        other => &meta[other],
    }
}

pub fn subagent_item_id(session_id: &str) -> String {
    format!("subagent:{session_id}")
}

fn parent_tool_id(meta: &Value) -> Option<String> {
    text(&vendor(meta, "claudeCode")["parentToolUseId"])
        .or_else(|| text(&vendor(meta, "daedalus")["parentToolUseId"]))
        .or_else(|| text(&meta["opencode/child-session"]["id"]).map(|id| subagent_item_id(&id)))
}

/// A `tool_call_update`'s `_meta` is a delta, so it merges all the way down.
fn merge_meta(into: &mut Value, next: &Value) {
    match (into, next) {
        (_, Value::Null) => {}
        (Value::Object(a), Value::Object(b)) => {
            for (key, value) in b {
                match a.get_mut(key) {
                    Some(held) if held.is_object() && value.is_object() => merge_meta(held, value),
                    _ => {
                        a.insert(key.clone(), value.clone());
                    }
                }
            }
        }
        (slot, next) => *slot = next.clone(),
    }
}

fn apply_terminal(terminal: &mut Option<Terminal>, meta: &Value) {
    let append = |terminal: &mut Option<Terminal>, chunk: &str| terminal.get_or_insert_default().data.push_str(chunk);
    if meta["terminal_output"].is_object() {
        terminal.get_or_insert_default().data = text(&meta["terminal_output"]["data"]).unwrap_or_default();
    }
    if let Some(chunk) = text(&meta["terminal_output_delta"]["data"]) {
        append(terminal, &chunk);
    }
    if let Some(chunk) = text(&meta["mcp_output_delta"]["data"]) {
        if terminal.as_ref().is_some_and(|t| !t.data.is_empty()) {
            append(terminal, "\n");
        }
        append(terminal, &chunk);
    }
    if meta["terminal_exit"].is_object() {
        let held = terminal.get_or_insert_default();
        held.exit_code = meta["terminal_exit"]["exit_code"].as_i64();
        held.exited = true;
    }
}

fn settled(status: &str) -> bool {
    matches!(status, "completed" | "failed")
}

/// `[Request interrupted by user ...]`, which a runtime writes into history as the user's own words.
fn synthetic_user(body: &str) -> Option<&str> {
    let inner = body.strip_prefix('[')?.strip_suffix(']')?;
    (inner.starts_with("Request interrupted by user") && !inner.contains(']')).then_some(inner)
}

impl Thread {
    fn mint(&mut self, kind: &str) -> String {
        self.seq += 1;
        format!("{kind}-{}", self.seq)
    }

    fn push(&mut self, item: Item) {
        if matches!(item.kind, Kind::Tool(_)) {
            self.tools.entry(item.id.clone()).or_insert(self.items.len());
        }
        self.shape += 1;
        self.items.push(item);
    }

    fn retain(&mut self, keep: impl FnMut(&Item) -> bool) {
        let before = self.items.len();
        self.items.retain(keep);
        if self.items.len() != before {
            self.shape += 1;
            self.index();
        }
    }

    /// Where each call stands, after the rows moved.
    fn index(&mut self) {
        self.tools.clear();
        for (i, item) in self.items.iter().enumerate() {
            if matches!(item.kind, Kind::Tool(_)) {
                self.tools.entry(item.id.clone()).or_insert(i);
            }
        }
    }

    fn find(&self, id: &str) -> Option<usize> {
        self.items.iter().rposition(|i| i.id == id)
    }

    /// Replace the row with this id where it stands, or add it at the end.
    fn upsert(&mut self, mut item: Item) {
        match self.find(&item.id) {
            Some(i) => {
                (item.rev, item.borrowed) = (self.items[i].rev + 1, self.items[i].borrowed);
                self.items[i] = item;
            }
            None => self.push(item),
        }
    }

    /// Where the previous step of this owner stopped: a step's own start when nothing stamped one.
    fn floor(&self, owner: &Option<String>) -> Option<i64> {
        // One that is borrowed is from before what is held, and not the step before this one.
        let item = self.items.iter().rev().find(|i| &i.parent_id == owner).filter(|i| !i.borrowed)?;
        item.ended_at.or(item.at).or(item.started_at)
    }

    fn append_text(&mut self, role: Role, chunk: &str, at: Option<i64>, owner: Option<String>, ended_at: Option<i64>) {
        if let Some(item) = self.items.iter_mut().rev().find(|i| i.parent_id == owner) {
            if let Kind::Text { role: held, text, .. } = &mut item.kind {
                if *held == role {
                    text.push_str(chunk);
                    item.ended_at = ended_at.or(item.ended_at);
                    item.rev += 1;
                    return;
                }
            }
        }
        let floor = if role == Role::Thought { self.floor(&owner) } else { None };
        let name = match role {
            Role::User => "user",
            Role::Agent => "agent",
            Role::Thought => "thought",
            Role::Notice => "notice",
        };
        let mut item = Item::new(self.mint(name), text_kind(role, chunk));
        item.started_at = floor.zip(at).filter(|(f, at)| f <= at).map(|(f, _)| f);
        item.at = at;
        item.ended_at = ended_at;
        item.parent_id = owner;
        self.push(item);
    }

    pub fn push_user(&mut self, text: &str, at: i64, turn_id: Option<String>, local: bool, attachments: Vec<AttachmentRef>) {
        let mut item = Item::new(
            self.mint("user"),
            Kind::Text { role: Role::User, text: text.into(), turn_id, local, sending: local, attachments, config: false, change: Value::Null },
        );
        item.at = Some(at);
        self.push(item);
    }

    pub fn notice(&mut self, body: &str, at: i64, config: bool) {
        if let Some(Item { kind: Kind::Text { role: Role::Notice, text, .. }, .. }) = self.items.last() {
            if text == body {
                return;
            }
        }
        let mut item = Item::new(self.mint("notice"), text_kind(Role::Notice, body));
        if let Kind::Text { config: held, .. } = &mut item.kind {
            *held = config;
        }
        item.at = Some(at);
        self.push(item);
    }

    pub fn error(&mut self, title: &str, reason: Option<String>, retry_text: Option<String>, at: i64, settle: bool) {
        if let Some(Item { kind: Kind::Error { title: t, reason: r, retry_text: held, .. }, .. }) = self.items.last_mut() {
            if t == title && *r == reason {
                if held.is_none() {
                    *held = retry_text;
                }
                return;
            }
        }
        let mut item = Item::new(
            self.mint("error"),
            Kind::Error { title: title.into(), reason, detail: None, retry_text, severity: "error", revision: 0, stopped: false },
        );
        item.at = Some(at);
        self.push(item);
        if settle {
            self.settle_tools();
        }
    }

    pub fn dismiss(&mut self, id: &str) {
        self.retain(|i| i.id != id);
    }

    /// The local echo of a message this device sent, before the journal names its turn.
    fn local_user(&mut self) -> Option<&mut Item> {
        self.items.iter_mut().rev().find(|i| {
            matches!(&i.kind, Kind::Text { role: Role::User, turn_id: None, local: true, .. })
        })
    }

    pub fn tag_user_turn(&mut self, turn: &str) -> bool {
        let Some(item) = self.local_user() else { return false };
        if let Kind::Text { turn_id, sending, .. } = &mut item.kind {
            *turn_id = Some(turn.into());
            *sending = false;
        }
        item.rev += 1;
        true
    }

    pub fn drop_local_user(&mut self) {
        let Some(id) = self.local_user().map(|i| i.id.clone()) else { return };
        self.retain(|i| i.id != id);
    }

    /// A turn that ended has nothing left running, whatever its last updates said.
    pub fn settle_tools(&mut self) {
        for item in &mut self.items {
            let changed = match &mut item.kind {
                Kind::Tool(tool) if tool.active() => {
                    tool.status = "failed".into();
                    true
                }
                Kind::Compaction { status, .. } if status == "in_progress" => {
                    *status = "failed".into();
                    true
                }
                Kind::Subagent(s) if s.state == "running" && s.run_id.is_none() && s.workflow.is_none() && s.ask.is_none() => {
                    s.state = "disconnected".into();
                    true
                }
                _ => false,
            };
            if changed {
                item.rev += 1;
            }
        }
    }

    pub fn set_turn_active(&mut self, active: bool) {
        self.turn_active = active;
        if !active {
            self.open_turn = None;
            self.settle_tools();
        }
    }

    fn mark_waiting(&mut self, tool_call_id: Option<&str>, now: i64) {
        let Some(&i) = tool_call_id.and_then(|id| self.tools.get(id)) else { return };
        if let Kind::Tool(tool) = &mut self.items[i].kind {
            tool.waiting_since.get_or_insert(now);
            self.items[i].rev += 1;
        }
    }

    fn mark_answered(&mut self, tool_call_id: Option<&str>, now: i64) {
        let Some(&i) = tool_call_id.and_then(|id| self.tools.get(id)) else { return };
        if let Kind::Tool(tool) = &mut self.items[i].kind {
            if let Some(since) = tool.waiting_since.take() {
                tool.waited_ms += (now - since).max(0);
            }
            self.items[i].rev += 1;
        }
    }

    /// One `ThreadEvent`. `now` stamps what the event does not. Lifecycle events that move the
    /// connection rather than the transcript are the caller's.
    pub fn event(&mut self, event: &Value, now: i64, catching_up: bool) {
        let had = self.items.len();
        self.take(event, now, catching_up);
        let words = matches!(event["update"]["sessionUpdate"].as_str(), Some("agent_message_chunk" | "agent_thought_chunk"));
        self.told += (!words || self.items.len() != had) as u64;
    }

    fn take(&mut self, event: &Value, now: i64, catching_up: bool) {
        match event["ev"].as_str().unwrap_or("") {
            "replay" => {
                for journaled in event["events"].as_array().into_iter().flatten() {
                    self.event(journaled, now, true);
                }
            }
            "update" => {
                let beside = Beside {
                    history: event["historyReplay"].as_bool().unwrap_or(false),
                    session_id: text(&event["sessionId"]),
                    at: event["at"].as_i64(),
                    end_at: event["endAt"].as_i64(),
                    history_text: event["historyText"].as_str().map(str::to_string),
                    history_attachments: read_list(&event["historyAttachments"]),
                };
                self.update(&event["update"], &beside, now);
            }
            "turn_started" => {
                let turn = event["turnId"].as_str().unwrap_or_default().to_string();
                let body = event["text"].as_str().unwrap_or_default();
                // Only a message this device drew itself can be told to it twice. A steer says the running
                // turn's own id again, with words of its own.
                let squash = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
                let known = self.items.iter_mut().rev().find_map(|i| match &mut i.kind {
                    Kind::Text { role: Role::User, turn_id: Some(t), text, local, .. } if *local && *t == turn && squash(text) == squash(body) => Some(local),
                    _ => None,
                }).map(|local| *local = false).is_some();
                if !known && (catching_up || !self.tag_user_turn(&turn)) {
                    self.push_user(body, event["at"].as_i64().unwrap_or(now), Some(turn.clone()), false, read_list(&event["attachments"]));
                }
                // A replay ends in `caught_up`, which says whether a turn is still running.
                self.turn_active |= !catching_up;
                self.open_turn = Some(turn);
            }
            "turn_ended" => self.turn_ended(event, now),
            "session_config" => self.session_config(event),
            "config_notice" => {
                if let Some(body) = event["text"].as_str() {
                    self.notice(body, event["at"].as_i64().unwrap_or(now), true);
                    if let Some(Item { kind: Kind::Text { change, .. }, .. }) = self.items.last_mut() {
                        *change = event["change"].clone();
                    }
                }
            }
            "permission" | "elicitation" => {
                let ask = Ask {
                    request_id: event["requestId"].as_str().unwrap_or_default().into(),
                    request: event["request"].clone(),
                    from: (!event["from"].is_null()).then(|| event["from"].clone()),
                };
                let permission = event["ev"] == "permission";
                if permission {
                    self.mark_waiting(ask.request["toolCall"]["toolCallId"].as_str(), now);
                }
                let list = if permission { &mut self.permissions } else { &mut self.elicitations };
                match list.iter_mut().find(|a| a.request_id == ask.request_id) {
                    Some(held) => *held = ask,
                    None => list.push(ask),
                }
            }
            "request_answered" => {
                let id = event["requestId"].as_str().unwrap_or_default().to_string();
                self.answered(&id, now);
            }
            "queue" => self.queue = read_list(&event["items"]),
            "paused" => self.hold(event),
            "retry" => self.retry = (!event["retry"].is_null()).then(|| read(&event["retry"])),
            "background" => self.background = event["active"].as_bool().unwrap_or(false),
            "shells" => self.shells = read_list(&event["shells"]),
            "goal" => self.goal = (!event["goal"].is_null()).then(|| read(&event["goal"])),
            "staged_config" => {
                self.staged = (!event["config"].is_null()).then(|| event["config"].clone());
                self.staged_steer_at = event["steerAt"].as_i64();
            }
            "browser_tab" => self.browser = event["browser"].is_object().then(|| read(&event["browser"])),
            "browser_activity" => match text(&event["tabId"]) {
                None => self.browser_asked = Some(now),
                // A server that keeps it has said where already. An older one only ever says this.
                Some(tab_id) if self.browser.as_ref().is_none_or(|b| b.tab_id != tab_id) => self.browser = Some(ThreadBrowser { tab_id, on: "server".into(), since: now, ..Default::default() }),
                Some(_) => {}
            },
            "ttft" => self.ttft_ms = event["ms"].as_i64(),
            "turn_changes" => {
                if let Some(turn) = event["turn"]["turnId"].as_str() {
                    self.turn_facts.entry(turn.into()).or_default().changes = Some(event["turn"].clone());
                }
            }
            "caught_up" => {
                self.hold(&event["hold"]);
                self.queue = read_list(&event["queue"]);
                self.retry = (!event["retry"].is_null()).then(|| read(&event["retry"]));
                self.staged = (!event["staged"].is_null()).then(|| event["staged"].clone());
                self.staged_steer_at = event["stagedSteerAt"].as_i64();
                self.background = event["background"].as_bool().unwrap_or(false);
                self.shells = read_list(&event["shells"]);
                self.goal = (!event["goal"].is_null()).then(|| read(&event["goal"]));
                self.goal_actions = read_list(&event["goalActions"]);
                self.browser = event["browser"].is_object().then(|| read(&event["browser"]));
                if event["context"].is_object() {
                    self.context = Some(read(&event["context"]));
                }
                let active = event["promptActive"].as_bool().unwrap_or(false);
                if active {
                    self.turn_active = true;
                } else {
                    self.set_turn_active(false);
                }
            }
            _ => {}
        }
    }

    pub fn answered(&mut self, id: &str, now: i64) {
        let tool = self.permissions.iter().find(|a| a.request_id == id).and_then(|a| text(&a.request["toolCall"]["toolCallId"]));
        self.mark_answered(tool.as_deref(), now);
        self.permissions.retain(|a| a.request_id != id);
        self.elicitations.retain(|a| a.request_id != id);
    }

    fn hold(&mut self, hold: &Value) {
        self.paused = hold["paused"].as_bool().unwrap_or(false);
        self.paused_by_error = self.paused && hold["reason"] == "error";
        self.paused_error = (self.paused && hold["error"].is_object()).then(|| read(&hold["error"]));
    }

    fn turn_ended(&mut self, event: &Value, now: i64) {
        let turn = event["turnId"].as_str().unwrap_or_default();
        let facts = self.turn_facts.entry(turn.into()).or_default();
        facts.duration_ms = event["durationMs"].as_i64();
        facts.tool_duration_ms = event["toolDurationMs"].as_i64();
        if event["usage"].is_object() {
            let usage: Usage = read(&event["usage"]);
            facts.usage = Some(usage.clone());
            match &mut self.usage {
                Some(total) => total.add(&usage),
                None => self.usage = Some(usage),
            }
        }
        self.retry = None;
        let at = event["at"].as_i64().unwrap_or(now);
        self.set_turn_active(false);
        if event["failure"].is_object() {
            self.failure(&event["failure"], Some(at));
        } else if let Some(message) = text(&event["error"]["message"]) {
            // The process ending under a turn is the process's failure, not the model's.
            let stopped = message.contains("The agent process ended") || message.contains("agent failed to start");
            let title = if stopped { "The agent stopped during this turn" } else { "The agent couldn't answer this message" };
            self.error(title, Some(message), text(&event["promptText"]), at, true);
            if let Some(Item { kind: Kind::Error { stopped: held, .. }, .. }) = self.items.last_mut() {
                *held = stopped;
            }
        }
        if event["continued"] == true {
            self.turn_active = true;
        }
    }

    fn session_config(&mut self, event: &Value) {
        if let Some(modes) = event.get("modes") {
            self.modes = (!modes.is_null()).then(|| read(modes));
        }
        if let (Some(modes), Some(id)) = (&mut self.modes, event["modeId"].as_str()) {
            modes.current_mode_id = id.into();
        }
        if event["configOptions"].is_array() {
            self.config_options = read_list(&event["configOptions"]);
        }
        for (key, slot) in [
            ("canPause", &mut self.can_pause),
            ("canCompact", &mut self.can_compact),
            ("canRetryNow", &mut self.can_retry_now),
            ("canKillShell", &mut self.can_kill_shell),
            ("canRewind", &mut self.can_rewind),
        ] {
            if let Some(value) = event[key].as_bool() {
                *slot = value;
            }
        }
        self.goal_actions = read_list(&event["goalActions"]);
    }

    fn failure(&mut self, failure: &Value, at: Option<i64>) {
        let (Some(id), Some(title)) = (failure["id"].as_str(), failure["title"].as_str()) else { return };
        let id = format!("failure:{id}");
        let revision = failure["revision"].as_i64().unwrap_or(0);
        let held = self.find(&id).map(|i| (&self.items[i].kind, self.items[i].at));
        if let Some((Kind::Error { revision: held, .. }, _)) = held {
            if *held >= revision {
                return;
            }
        }
        let first_at = held.and_then(|h| h.1).or(at);
        let retry = failure["actions"].as_array().is_some_and(|a| a.iter().any(|x| x == "retry"));
        let prompt = retry
            .then(|| {
                self.items.iter().rev().find_map(|i| match &i.kind {
                    Kind::Text { role: Role::User, text, .. } if i.parent_id.is_none() && !text.is_empty() => Some(text.clone()),
                    _ => None,
                })
            })
            .flatten();
        let mut item = Item::new(
            id,
            Kind::Error {
                title: title.into(),
                reason: None,
                detail: text(&failure["details"]),
                retry_text: prompt,
                severity: if failure["severity"] == "warning" { "warning" } else { "error" },
                revision,
                stopped: false,
            },
        );
        item.at = first_at;
        self.upsert(item);
    }

    pub fn update(&mut self, update: &Value, beside: &Beside, now: i64) {
        let tag = update["sessionUpdate"].as_str().unwrap_or("");
        let child = beside.session_id.is_some();
        match tag {
            "current_mode_update" if !child => {
                if let (Some(modes), Some(id)) = (&mut self.modes, update["currentModeId"].as_str()) {
                    modes.current_mode_id = id.into();
                }
                return;
            }
            "config_option_update" if !child => {
                self.config_options = read_list(&update["configOptions"]);
                return;
            }
            "available_commands_update" if !child => {
                self.commands = read_list(&update["availableCommands"]);
                return;
            }
            "current_mode_update" | "config_option_update" | "available_commands_update" => return,
            "session_info_update" if child => return,
            "usage_update" => {
                if !child {
                    self.context = Some(read(update));
                }
                return;
            }
            "_daedalus/model_call" => {
                let mut call = update["call"].clone();
                if let (Some(row), Some(id)) = (call.as_object_mut(), &beside.session_id) {
                    row.insert("sessionId".into(), json!(id));
                }
                self.calls.push(call);
                return;
            }
            _ => {}
        }
        self.apply(tag, update, beside, now);
    }

    fn apply(&mut self, tag: &str, update: &Value, beside: &Beside, clock: i64) {
        let now = beside.at.unwrap_or(clock);
        let at = (!beside.history).then_some(now);
        let ended_at = (!beside.history).then(|| beside.end_at.unwrap_or(now));
        let meta = &update["_meta"];
        let session = beside.session_id.as_deref();
        let owner = self.owner(parent_tool_id(meta), session);
        let owned = |id: String| match &owner {
            Some(owner) => format!("{id}@{owner}"),
            None => id,
        };
        match tag {
            "agent_message_chunk" | "agent_thought_chunk" => {
                if let Some(chunk) = update["content"]["text"].as_str() {
                    let role = if tag == "agent_message_chunk" { Role::Agent } else { Role::Thought };
                    self.append_text(role, chunk, at, owner, ended_at);
                }
            }
            "user_message_chunk" => self.user_chunk(update, beside, at, owner),
            "tool_call" => {
                let id = update["toolCallId"].as_str().unwrap_or_default().to_string();
                let status = update["status"].as_str().unwrap_or("pending").to_string();
                let mut tool = Tool {
                    title: update["title"].as_str().unwrap_or_default().into(),
                    name: crate::tools::declared_name(update),
                    kind: text(&update["kind"]),
                    raw_input: update["rawInput"].clone(),
                    raw_output: update["rawOutput"].clone(),
                    content: update["content"].as_array().cloned().unwrap_or_default(),
                    locations: update["locations"].as_array().cloned().unwrap_or_default(),
                    meta: meta.clone(),
                    ..Default::default()
                };
                apply_terminal(&mut tool.terminal, meta);
                crate::tools::unwrap(&mut tool);
                let mut ended = (!beside.history && settled(&status)).then_some(now);
                tool.status = status;
                let found = self.tools.get(&id).copied();
                let mut started = now;
                let mut parent = owner;
                let (mut rev, mut borrowed) = (0, false);
                if let Some(held) = found.map(|i| &self.items[i]) {
                    if let Kind::Tool(prev) = &held.kind {
                        tool.name = tool.name.take().or_else(|| prev.name.clone());
                        tool.waiting_since = prev.waiting_since;
                        tool.waited_ms = prev.waited_ms;
                        // This one may leave out what the first said, and it is by its name that it is known.
                        crate::tools::unwrap(&mut tool);
                    }
                    parent = parent.or_else(|| held.parent_id.clone());
                    started = held.started_at.unwrap_or(now);
                    ended = held.ended_at.or(ended);
                    (rev, borrowed) = (held.rev + 1, held.borrowed);
                } else if let Some(end) = ended {
                    started = self.floor(&parent).filter(|f| *f <= end).unwrap_or(now);
                }
                let item = Item { id, parent_id: parent, at, started_at: Some(started), ended_at: ended, kind: Kind::Tool(Held::new(tool)), rev, borrowed };
                match found {
                    Some(i) => self.items[i] = item,
                    None => self.push(item),
                }
            }
            "tool_call_update" => {
                let Some(&i) = self.tools.get(update["toolCallId"].as_str().unwrap_or_default()) else { return };
                let mut parent = None;
                if let Kind::Tool(tool) = &mut self.items[i].kind {
                    merge_meta(&mut tool.meta, meta);
                    apply_terminal(&mut tool.terminal, meta);
                    if let Some(title) = update["title"].as_str() {
                        tool.title = title.into();
                    }
                    if let Some(status) = update["status"].as_str() {
                        tool.status = status.into();
                    }
                    if let Some(kind) = update["kind"].as_str() {
                        tool.kind = Some(kind.into());
                    }
                    if !update["rawInput"].is_null() {
                        tool.raw_input = update["rawInput"].clone();
                    }
                    if !update["rawOutput"].is_null() {
                        tool.raw_output = update["rawOutput"].clone();
                    }
                    if let Some(content) = update["content"].as_array() {
                        tool.content = content.clone();
                    }
                    if let Some(locations) = update["locations"].as_array() {
                        tool.locations = locations.clone();
                    }
                    crate::tools::unwrap(tool);
                    parent = parent_tool_id(&tool.meta);
                    if !beside.history && settled(&tool.status) {
                        self.items[i].ended_at.get_or_insert(now);
                    }
                }
                let parent = self.owner(parent, session);
                let item = &mut self.items[i];
                item.parent_id = parent.or_else(|| item.parent_id.take());
                item.rev += 1;
            }
            "plan" => {
                let entries = update["entries"].as_array().cloned().unwrap_or_default();
                let mut item = Item::new(owned("plan".into()), Kind::Plan { entries, markdown: None, uri: None });
                item.parent_id = owner;
                self.upsert(item);
            }
            "plan_update" => self.plan_update(update, owned(format!("plan:{}", update["plan"]["planId"].as_str().unwrap_or(""))), owner),
            "plan_removed" => {
                let id = owned(format!("plan:{}", update["planId"].as_str().unwrap_or("")));
                self.retain(|i| i.id != id);
            }
            "compaction_update" => {
                let id = owned(format!("compaction:{}", update["compactionId"].as_str().unwrap_or("")));
                let held = self.find(&id).map(|i| self.items[i].clone());
                let (prev_summary, prev_error) = match held.as_ref().map(|h| &h.kind) {
                    Some(Kind::Compaction { summary, error, .. }) => (summary.clone(), error.clone()),
                    _ => Default::default(),
                };
                let summary = match update.get("summary") {
                    None => prev_summary,
                    Some(s) => s.as_array().cloned().unwrap_or_default(),
                };
                let error = match update.get("error") {
                    None => prev_error,
                    Some(e) => e.as_str().map(str::to_string),
                };
                let status = update["status"].as_str().unwrap_or("in_progress").into();
                let mut item = Item::new(id, Kind::Compaction { status, summary, error });
                item.at = held.as_ref().and_then(|h| h.at).or(at);
                item.parent_id = held.and_then(|h| h.parent_id).or(owner);
                self.upsert(item);
            }
            "compaction_summary_chunk" => {
                let id = owned(format!("compaction:{}", update["compactionId"].as_str().unwrap_or("")));
                if let Some(i) = self.find(&id) {
                    if let Kind::Compaction { summary, .. } = &mut self.items[i].kind {
                        summary.push(update["content"].clone());
                    }
                    self.items[i].rev += 1;
                }
            }
            "subagent_update" | "subagent_spawned" | "subagent_state_update" => self.subagent(tag, update, owner, now, at),
            "async_task_spawned" => {
                if update["taskType"] != "workflow" {
                    return;
                }
                let task_id = update["asyncTaskId"].as_str().unwrap_or_default().to_string();
                let id = format!("async-task:{task_id}");
                let held = self.find(&id).map(|i| self.items[i].clone());
                let (state, summary, call, progress) = match held.as_ref().map(|h| &h.kind) {
                    Some(Kind::AsyncTask { state, summary, tool_call_id, progress, .. }) => {
                        (state.clone(), summary.clone(), tool_call_id.clone(), progress.clone())
                    }
                    _ => ("running".into(), None, None, Vec::new()),
                };
                let mut item = Item::new(
                    id,
                    Kind::AsyncTask {
                        task_id,
                        name: update["name"].as_str().unwrap_or_default().into(),
                        description: update["description"].as_str().unwrap_or_default().into(),
                        state,
                        summary,
                        tool_call_id: text(&update["toolCallId"]).or(call),
                        progress,
                    },
                );
                item.started_at = held.as_ref().and_then(|h| h.started_at).or(Some(now));
                item.at = held.as_ref().and_then(|h| h.at).or(at);
                item.parent_id = owner.or_else(|| held.and_then(|h| h.parent_id));
                self.upsert(item);
            }
            "async_task_progress" | "async_task_state_update" => {
                let id = format!("async-task:{}", update["asyncTaskId"].as_str().unwrap_or_default());
                let Some(i) = self.find(&id) else { return };
                if let Kind::AsyncTask { description, state, summary, tool_call_id, progress, .. } = &mut self.items[i].kind {
                    if let Some(next) = update["description"].as_str() {
                        *description = next.into();
                    }
                    if let Some(next) = update["summary"].as_str() {
                        *summary = Some(next.into());
                    }
                    if let Some(next) = update["state"].as_str() {
                        *state = next.into();
                    }
                    if let Some(next) = update["workflowProgress"].as_array() {
                        *progress = next.clone();
                    }
                    if tool_call_id.is_none() {
                        *tool_call_id = text(&update["toolCallId"]);
                    }
                }
                self.items[i].rev += 1;
            }
            "_daedalus/workflow_state" => {
                for item in &mut self.items {
                    let Kind::Subagent(s) = &mut item.kind else { continue };
                    if let Some(Value::Object(info)) = &mut s.workflow {
                        if info.get("runId") == Some(&update["runId"]) {
                            info.insert("paused".into(), update["paused"].clone());
                            item.rev += 1;
                        }
                    }
                }
            }
            "_daedalus/subagent_usage" => {
                let id = subagent_item_id(update["subagentSessionId"].as_str().unwrap_or_default());
                if let Some(i) = self.find(&id) {
                    if let Kind::Subagent(s) = &mut self.items[i].kind {
                        s.usage.get_or_insert_default().add(&read(&update["usage"]));
                    }
                    self.items[i].rev += 1;
                }
            }
            "_daedalus/autonomy_answer" => {
                let request = update["kind"].as_str().unwrap_or_default().to_string();
                // By a number of its own: a page counts its rows from the start again.
                let id = text(&update["toolCallId"]).unwrap_or_else(|| self.mint(&request));
                let mut item = Item::new(
                    format!("autonomy:{id}"),
                    Kind::Autonomy {
                        request,
                        title: text(&update["title"]),
                        answer: update["answer"]["answer"].as_str().unwrap_or_default().into(),
                        timed_out: update["answer"]["timedOut"].as_bool().unwrap_or(false),
                    },
                );
                item.at = Some(now);
                item.parent_id = owner;
                self.push(item);
            }
            "_daedalus/shell" => {
                let id = format!("shell:{}", update["shellId"].as_str().unwrap_or_default());
                let first = self.find(&id).and_then(|i| self.items[i].at);
                let mut item = Item::new(
                    id,
                    Kind::Shell {
                        command: update["command"].as_str().unwrap_or_default().into(),
                        running: update["status"] == "running",
                        output: update["output"].as_str().unwrap_or_default().into(),
                        exit_code: update["exitCode"].as_i64(),
                        timed_out: update["timedOut"].as_bool().unwrap_or(false),
                    },
                );
                item.at = first.or(Some(now));
                item.parent_id = owner;
                self.upsert(item);
            }
            "session_info_update" => {
                let failure = &vendor(meta, "air")["sessionFailure"];
                if failure.is_object() {
                    self.failure(failure, at);
                }
            }
            "notice" => {
                let title = update["title"].as_str().unwrap_or_default();
                let description = text(&update["description"]);
                let id = format!("acp-notice:{title}\n{}", description.as_deref().unwrap_or(""));
                if self.find(&id).is_some() {
                    return;
                }
                let severity = match update["severity"].as_str() {
                    Some("error") => "error",
                    Some("info") => "info",
                    _ => "warning",
                };
                let mut item = Item::new(
                    id,
                    Kind::Error { title: title.into(), reason: description, detail: None, retry_text: None, severity, revision: 0, stopped: false },
                );
                item.at = at;
                self.push(item);
            }
            _ => {}
        }
    }

    /// Whose row this is: the tool or child it names when that is on screen, else the child
    /// session it came from, else the thread's own.
    fn owner(&self, parent: Option<String>, session: Option<&str>) -> Option<String> {
        match parent {
            Some(id) if session.is_none() || self.find(&id).is_some() => Some(id),
            _ => session.map(subagent_item_id),
        }
    }

    fn user_chunk(&mut self, update: &Value, beside: &Beside, at: Option<i64>, owner: Option<String>) {
        if owner.is_some() {
            return;
        }
        let content = &update["content"];
        if content["type"] == "image" {
            let bytes = content["data"].as_str().map_or(0, |d| d.len() as u64 * 3 / 4);
            let image = AttachmentRef {
                id: format!("history:{}:{bytes}", self.items.len()),
                name: "image".into(),
                mime_type: content["mimeType"].as_str().unwrap_or_default().into(),
                size: bytes,
            };
            return self.history_user("", vec![image], at);
        }
        let Some(chunk) = content["text"].as_str() else { return };
        if !beside.history_attachments.is_empty() {
            let body = beside.history_text.as_deref().unwrap_or(chunk).to_string();
            return self.history_user(&body, beside.history_attachments.clone(), at);
        }
        if chunk.trim_start().starts_with("<task-notification>") {
            let body = chunk.trim();
            let known = self.items.iter().any(|i| matches!(&i.kind, Kind::Text { role: Role::Notice, text, .. } if text == body));
            if !known {
                let mut item = Item::new(self.mint("notice"), text_kind(Role::Notice, body));
                item.at = at;
                self.push(item);
            }
            return;
        }
        if !beside.history {
            return;
        }
        if let Some(said) = synthetic_user(chunk.trim()) {
            let mut item = Item::new(self.mint("notice"), text_kind(Role::Notice, said));
            item.at = at;
            return self.push(item);
        }
        self.append_text(Role::User, chunk, at, None, None);
    }

    fn history_user(&mut self, body: &str, mut files: Vec<AttachmentRef>, at: Option<i64>) {
        if let Some(Item { kind: Kind::Text { role: Role::User, text, attachments, .. }, parent_id: None, rev, .. }) = self.items.last_mut() {
            text.push_str(body);
            attachments.append(&mut files);
            *rev += 1;
            return;
        }
        let mut item = Item::new(self.mint("user"), text_kind(Role::User, body));
        if let Kind::Text { attachments, .. } = &mut item.kind {
            *attachments = files;
        }
        item.at = at;
        self.push(item);
    }

    fn plan_update(&mut self, update: &Value, id: String, owner: Option<String>) {
        let plan = &update["plan"];
        let body = plan["content"].as_str().unwrap_or_default();
        let kind = match plan["type"].as_str() {
            Some("items") => Kind::Plan { entries: plan["entries"].as_array().cloned().unwrap_or_default(), markdown: None, uri: None },
            Some("markdown") => {
                let delta = vendor(&update["_meta"], "air")["contentDelta"].as_str();
                if let (true, Some(delta), Some(i)) = (body.is_empty(), delta, self.find(&id)) {
                    if let Kind::Plan { markdown, .. } = &mut self.items[i].kind {
                        markdown.get_or_insert_default().push_str(delta);
                    }
                    self.items[i].rev += 1;
                    return;
                }
                Kind::Plan { entries: Vec::new(), markdown: Some(body.into()), uri: text(&plan["path"]) }
            }
            Some("file") if plan["uri"].is_string() => Kind::Plan { entries: Vec::new(), markdown: None, uri: text(&plan["uri"]) },
            _ => return,
        };
        let mut item = Item::new(id, kind);
        item.parent_id = owner;
        self.upsert(item);
    }

    /// Three spellings of one patch: the RFD's, and the draft pair old journals still replay.
    fn subagent(&mut self, tag: &str, update: &Value, owner: Option<String>, now: i64, at: Option<i64>) {
        let spawned = tag == "subagent_spawned";
        let current = tag == "subagent_update";
        let session_id = update[if current { "sessionId" } else { "subagentSessionId" }].as_str().unwrap_or_default().to_string();
        let state = match tag {
            "subagent_spawned" => Some("running".to_string()),
            "subagent_state_update" => text(&update["state"]),
            _ => subagent_state(&update["state"]),
        };
        // Absent is "unchanged" and null is "cleared", so the two may not be folded together.
        let patch = |key: &str| -> Option<Option<String>> { update.get(key).map(|v| v.as_str().map(str::to_string)) };
        let (title, task) = match tag {
            "subagent_spawned" => (patch("name"), patch("task")),
            "subagent_update" => (patch("title"), patch("description")),
            _ => (None, None),
        };
        let id = subagent_item_id(&session_id);
        let held = self.find(&id).map(|i| self.items[i].clone());
        if held.is_none() && state.as_deref() != Some("running") && title.clone().flatten().is_none() && task.clone().flatten().is_none() {
            return;
        }
        let prev = held.as_ref().and_then(|h| if let Kind::Subagent(s) = &h.kind { Some((**s).clone()) } else { None });
        let started = held.as_ref().and_then(|h| h.started_at).unwrap_or(now);
        let was_running = prev.as_ref().is_some_and(|p| p.state == "running");
        let known = prev.is_some();
        let mut s = prev.unwrap_or_else(|| Subagent { name: "Subagent".into(), state: "running".into(), ..Default::default() });
        s.session_id = session_id;
        if let Some(title) = title {
            s.name = title.unwrap_or_else(|| "Subagent".into());
        }
        if let Some(task) = task {
            s.task = task.unwrap_or_default();
        }
        if (spawned || current) && update.get("capabilities").is_some() {
            s.can_cancel = update["capabilities"]["cancel"].as_bool().unwrap_or(false);
        }
        if let Some(cwd) = patch("cwd") {
            s.cwd = cwd;
        }
        let ours = vendor(&update["_meta"], "daedalus");
        if ours["workflow"].is_object() {
            s.workflow = Some(ours["workflow"].clone());
        }
        if ours["ask"].is_object() {
            s.ask = Some(ours["ask"].clone());
        }
        s.run_id = text(&ours["runId"]).or(s.run_id);
        s.model = text(&ours["model"]).or(s.model);
        s.prompt = text(&update["prompt"]).or_else(|| text(&ours["prompt"])).or(s.prompt);
        if let Some(state) = state {
            s.state = state;
        }
        let running = s.state == "running";
        if current && update["state"]["state"] == "idle" && update["state"]["usage"].is_object() && (was_running || !known) && !running {
            s.usage.get_or_insert_default().add(&read(&update["state"]["usage"]));
        }
        if was_running && !running {
            s.duration_ms = Some(s.duration_ms.unwrap_or(0) + (now - s.running_since.unwrap_or(started)).max(0));
        }
        if running && !was_running {
            s.running_since = Some(now);
        }
        let mut item = Item::new(id, Kind::Subagent(Held::new(s)));
        item.started_at = Some(started);
        item.at = held.as_ref().and_then(|h| h.at).or(at);
        item.parent_id = owner.or_else(|| held.and_then(|h| h.parent_id));
        self.upsert(item);
    }

    /// The transcript in the shape scripts/fold-snapshot writes from the TypeScript reducer.
    #[cfg(test)]
    pub fn snapshot(&self) -> Value {
        let items = self.items.iter().map(|item| {
            let mut row = Map::new();
            match &item.kind {
                Kind::Text { role, text, turn_id, .. } => {
                    row.insert("kind".into(), json!(format!("{role:?}").to_lowercase()));
                    row.insert("text".into(), json!(text));
                    if let Some(turn) = turn_id {
                        row.insert("turnId".into(), json!(turn));
                    }
                }
                Kind::Tool(tool) => {
                    row.insert("kind".into(), json!("tool"));
                    row.insert("id".into(), json!(item.id));
                    row.insert("title".into(), json!(tool.title));
                    row.insert("name".into(), json!(tool.name));
                    row.insert("status".into(), json!(tool.status));
                    row.insert("toolKind".into(), json!(tool.kind));
                    row.insert("content".into(), json!(tool.content.len()));
                    row.insert("terminal".into(), json!(tool.terminal.as_ref().map(|t| &t.data)));
                    row.insert("meta".into(), tool.meta.clone());
                }
                Kind::Subagent(s) => {
                    row.insert("kind".into(), json!("subagent"));
                    row.insert("id".into(), json!(item.id));
                    row.insert("name".into(), json!(s.name));
                    row.insert("state".into(), json!(s.state));
                    row.insert("durationMs".into(), json!(s.duration_ms));
                }
                Kind::Plan { entries, markdown, .. } => {
                    row.insert("kind".into(), json!("plan"));
                    row.insert("entries".into(), json!(entries.len()));
                    row.insert("markdown".into(), json!(markdown));
                }
                Kind::Error { title, .. } => {
                    row.insert("kind".into(), json!("error"));
                    row.insert("title".into(), json!(title));
                }
                Kind::Compaction { status, summary, .. } => {
                    row.insert("kind".into(), json!("compaction"));
                    row.insert("status".into(), json!(status));
                    row.insert("summary".into(), json!(summary.len()));
                }
                Kind::Autonomy { answer, .. } => {
                    row.insert("kind".into(), json!("autonomy"));
                    row.insert("answer".into(), json!(answer));
                }
                Kind::AsyncTask { state, .. } => {
                    row.insert("kind".into(), json!("async-task"));
                    row.insert("state".into(), json!(state));
                }
                Kind::Shell { command, running, output, .. } => {
                    row.insert("kind".into(), json!("shell"));
                    row.insert("command".into(), json!(command));
                    row.insert("running".into(), json!(running));
                    row.insert("output".into(), json!(output));
                }
            }
            row.insert("parentId".into(), json!(item.parent_id));
            row.insert("startedAt".into(), json!(item.started_at));
            row.insert("endedAt".into(), json!(item.ended_at));
            Value::Object(row)
        });
        Value::Array(items.collect())
    }
}

fn text_kind(role: Role, text: &str) -> Kind {
    Kind::Text { role, text: text.into(), turn_id: None, local: false, sending: false, attachments: Vec::new(), config: false, change: Value::Null }
}

fn subagent_state(state: &Value) -> Option<String> {
    Some(
        match state["state"].as_str()? {
            "running" | "requires_action" => "running",
            "idle" => match state["stopReason"].as_str()? {
                "end_turn" => "completed",
                "cancelled" => "cancelled",
                "error" | "refusal" | "max_tokens" | "max_turn_requests" => "failed",
                _ => return None,
            },
            "_daedalus/disconnected" => "disconnected",
            _ => return None,
        }
        .to_string(),
    )
}

#[cfg(test)]
#[path = "fold_tests.rs"]
mod tests;
