//! One thread's connection. The transcript is read over HTTP; a socket opens for a turn that is
//! running or for a message going out, and never because a thread was looked at. A dropped socket
//! reattaches by itself and never respawns: only a send or the button puts a process back.

use crate::{
    fold::{Kind, Role, Thread},
    net::{self, ApiError, Server, WsEvent, WsHandle},
    platform::{now_ms, sleep},
    store::{News, Store, StoreEvent},
    wire::*,
};
use futures::{StreamExt, channel::oneshot};
use gpui_kit::{AsyncApp, Context, Entity, Task, WeakEntity};
use serde_json::{Value, json};
use std::collections::HashMap;

const PING_MS: u64 = 30_000;
const SILENCE_MS: i64 = 75_000;
const RETRY_BASE_MS: u64 = 500;
const RETRY_MAX_MS: u64 = 8_000;
const RETRIES: u32 = 5;
/// When this many events came since the copy of this device, the newest part of the thread is less to read.
const FAR: i64 = 1_500;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recover {
    Revive,
    Reconnect,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Phase {
    Idle,
    Starting,
    Reviving,
    Applying,
    Loading,
    /// The journal is read and no socket is open. The ordinary state of a thread nobody runs.
    Read,
    /// Read, with no agent process behind it.
    Archived,
    Attaching,
    Live,
    Reconnecting { attempt: u32, next_at: i64, reason: String },
    Parked { reason: String },
    Failed { title: String, reason: String, recover: Recover },
}

impl Phase {
    pub fn opening(&self) -> bool {
        matches!(self, Phase::Starting | Phase::Reviving | Phase::Applying | Phase::Loading | Phase::Attaching)
    }
}

/// What a close code says. The four that mean the thread is gone or taken over are said once.
pub fn failure_for(code: Option<u16>, reason: &str) -> Option<Phase> {
    let saved = "Your conversation is saved. Revive the agent to pick up where you left off.";
    let (title, reason, recover) = match code {
        Some(4002) => (
            "This connection was taken over",
            "Another device or tab opened this thread, so this one was disconnected. Reconnect to use it here again.".to_string(),
            Recover::Reconnect,
        ),
        Some(4000 | 4004) => ("This thread's agent isn't running", saved.to_string(), Recover::Revive),
        Some(4001) => (
            "The agent stopped unexpectedly",
            if reason.is_empty() { saved.to_string() } else { format!("{saved}\n\n{reason}") },
            Recover::Revive,
        ),
        _ => return None,
    };
    Some(Phase::Failed { title: title.into(), reason, recover })
}

pub fn retry_delay(attempt: u32, jitter: f64) -> u64 {
    let backoff = (RETRY_BASE_MS << attempt.saturating_sub(1).min(10)).min(RETRY_MAX_MS);
    backoff + (jitter * backoff as f64 * 0.5) as u64
}

type Reply = Result<Value, ApiError>;

pub struct LiveThread {
    pub id: String,
    pub data: Thread,
    pub phase: Phase,
    pub loaded: bool,
    store: WeakEntity<Store>,
    server: Server,
    cursor: i64,
    /// The agent's own name for this conversation. Another one means its log was cut or started
    /// again, and what follows our cursor does not follow what we hold.
    acp: Option<String>,
    /// The last thing in the log we hold. A log can be emptied and written again under one name, so
    /// a read asks for this again and what comes with it is only new if it is still there.
    last: Option<Value>,
    /// How far the copy on this device goes, and whether it has been looked at.
    kept: Option<i64>,
    /// A replay that replaces the transcript is folded here and committed once, at `caught_up`.
    staging: Option<Thread>,
    catching_up: bool,
    deaf: bool,
    /// Only looked over: none of what is read is kept on this device, and nobody is
    /// told of it from here, or counted as somebody who watches it.
    glancing: bool,
    /// What is being replayed is not the end of what we hold, and is thrown away.
    cut: bool,
    /// Work began in it while it was being read, and the answer may be from before that.
    begun: bool,
    /// The page before what is held, on its way, and how far back somebody wants to go.
    page: Option<Task<()>>,
    back_to: Option<i64>,
    ws: Option<WsHandle>,
    socket: Option<Task<()>>,
    pings: Option<Task<()>>,
    ladder: Option<Task<()>>,
    opening: Option<Task<()>>,
    attempt: u32,
    last_seen: i64,
    next_id: u64,
    inflight: HashMap<u64, oneshot::Sender<Reply>>,
    caught_up: Vec<oneshot::Sender<Result<(), ApiError>>>,
}

impl LiveThread {
    pub fn new(id: String, server: Server, store: WeakEntity<Store>) -> Self {
        Self {
            id,
            data: Thread::default(),
            phase: Phase::Idle,
            loaded: false,
            store,
            server,
            cursor: 0,
            acp: None,
            last: None,
            kept: None,
            staging: None,
            catching_up: false,
            deaf: false,
            glancing: false,
            cut: false,
            begun: false,
            page: None,
            back_to: None,
            ws: None,
            socket: None,
            pings: None,
            ladder: None,
            opening: None,
            attempt: 0,
            last_seen: 0,
            next_id: 1,
            inflight: HashMap::new(),
            caught_up: Vec::new(),
        }
    }

    /// One with no server behind it.
    pub fn alone(id: String, store: WeakEntity<Store>) -> Self {
        Self::new(id, Server { id: String::new(), name: String::new(), url: String::new(), token: String::new() }, store)
    }

    /// One that is looked over among others and not opened.
    pub fn glance(id: String, server: Server, store: WeakEntity<Store>) -> Self {
        Self { glancing: true, ..Self::new(id, server, store) }
    }

    pub fn set_phase(&mut self, phase: Phase, cx: &mut Context<Self>) {
        if self.phase != phase {
            self.phase = phase;
            cx.notify();
        }
    }

    pub fn session(&self, cx: &gpui_kit::App) -> Option<Session> {
        self.store.upgrade()?.read(cx).session(&self.id).cloned()
    }

    fn row(&self, cx: &mut Context<Self>, edit: impl FnOnce(&mut Session) + 'static) {
        let id = self.id.clone();
        // Deferred: the store may be the caller.
        let store = self.store.clone();
        cx.defer(move |cx| {
            let _ = store.update(cx, |store, cx| store.edit_session(&id, edit, cx));
        });
    }

    /// Show the thread: read it, and follow it only if a turn is running.
    pub fn open(&mut self, cx: &mut Context<Self>) {
        // One that is alone has nobody to ask.
        if self.server.url.is_empty() || self.opening.is_some() || self.ws.is_some() || self.session(cx).is_none_or(|s| s.draft) {
            return;
        }
        if !matches!(self.phase, Phase::Idle) {
            return;
        }
        self.opening = Some(cx.spawn(async move |this, cx| {
            recall(&this, cx).await;
            let _ = this.update(cx, |this, cx| this.skip_ahead(cx));
            let result = read(&this, cx).await;
            let _ = this.update(cx, |this, cx| {
                this.opening = None;
                match result {
                    Ok(true) => this.attach(cx),
                    Ok(false) => {}
                    Err(error) => this.fail(&error, Recover::Reconnect, cx),
                }
            });
        }));
    }

    /// What is held stays on screen, and makes way for the newest part when more came since than that is.
    fn skip_ahead(&mut self, cx: &mut Context<Self>) {
        if self.ws.is_none() && self.session(cx).is_some_and(|s| s.cursor - self.cursor > FAR) {
            (self.cursor, self.last) = (0, None);
        }
    }

    /// Bring in what is before the part that is held: the page before it, or all of it back to `through`.
    pub fn load_earlier(&mut self, through: Option<i64>, cx: &mut Context<Self>) {
        if let Some(seq) = through {
            self.back_to = Some(self.back_to.map_or(seq, |held| held.min(seq)));
        }
        if self.page.is_some() || self.staging.is_some() {
            return;
        }
        let Some(part) = &mut self.data.part else {
            self.back_to = None;
            return;
        };
        (part.loading, part.error) = (true, None);
        let before = part.from;
        let through = self.back_to.map_or(String::new(), |seq| format!("&through={seq}"));
        let (server, path) = (self.server.clone(), format!("/api/sessions/{}/earlier?before={before}{through}", self.id));
        self.page = Some(cx.spawn(async move |this, cx| {
            let answer = net::api(&server, "GET", &path, None).await;
            let _ = this.update(cx, |this, cx| this.take_earlier(before, answer, cx));
        }));
        cx.notify();
    }

    fn take_earlier(&mut self, before: i64, answer: Result<Value, ApiError>, cx: &mut Context<Self>) {
        self.page = None;
        // The thread may have been read again meanwhile, and then this is the page before something else.
        let Some(part) = self.data.part.as_mut().filter(|p| p.from == before) else {
            self.back_to = None;
            return;
        };
        match answer {
            Ok(page) => {
                self.data.join(&page, now_ms());
                let from = self.data.begins_at();
                self.back_to = self.back_to.filter(|seq| *seq < from);
                if self.back_to.is_some() {
                    self.load_earlier(None, cx);
                }
            }
            Err(error) => {
                (part.loading, part.error) = (false, Some(error.to_string()));
                self.back_to = None;
            }
        }
        cx.notify();
    }

    fn fail(&mut self, error: &ApiError, recover: Recover, cx: &mut Context<Self>) {
        self.set_phase(Phase::Failed { title: error.title().into(), reason: error.to_string(), recover }, cx);
    }

    /// Open the socket at the cursor. Its events are this thread's until it is replaced.
    fn attach(&mut self, cx: &mut Context<Self>) {
        self.close_socket();
        if !self.phase.opening() {
            self.set_phase(Phase::Attaching, cx);
        }
        let cursor = self.cursor.to_string();
        // A cursor of ours is answered with what came after it, and anything else with the newest part.
        let mut says = vec![("sessionId", self.id.as_str()), ("cursor", cursor.as_str()), ("batch", "1"), ("window", "1")];
        if !self.glancing && crate::local::willing(cx) {
            says.push(("browserHost", "1"));
        }
        let url = self.server.socket_url("/ws", &says);
        let (handle, mut events) = net::connect(url);
        self.ws = Some(handle);
        self.last_seen = now_ms();
        self.socket = Some(cx.spawn(async move |this, cx| {
            while let Some(event) = events.next().await {
                // Everything already waiting folds in one pass, so a burst costs one frame.
                let mut batch = vec![event];
                while let Ok(more) = events.try_recv() {
                    batch.push(more);
                }
                let done = this.update(cx, |this, cx| batch.into_iter().any(|event| this.on_socket(event, cx)));
                if done.unwrap_or(true) {
                    break;
                }
            }
        }));
        self.watch(cx);
    }

    /// The server pings at the frame level, which a page never sees. This is the direction it can.
    fn watch(&mut self, cx: &mut Context<Self>) {
        self.pings = Some(cx.spawn(async move |this, cx| {
            loop {
                sleep(PING_MS, cx).await;
                let alive = this.update(cx, |this, cx| {
                    if this.ws.is_none() {
                        return false;
                    }
                    if now_ms() - this.last_seen > SILENCE_MS {
                        this.dropped(None, "The connection went silent.", cx);
                        return false;
                    }
                    // Its answer is only that it came: any frame moves `last_seen`.
                    drop(this.command("ping", json!({})));
                    true
                });
                if !alive.unwrap_or(false) {
                    break;
                }
            }
        }));
    }

    /// The server only sends a notification about a thread that nobody is there to see.
    pub fn out_of_sight(&self, hidden: bool) {
        if let Some(ws) = &self.ws {
            ws.send(json!({"cmd": "background", "background": hidden}).to_string());
        }
    }

    fn close_socket(&mut self) {
        self.ws = None;
        self.socket = None;
        for (_, reply) in self.inflight.drain() {
            let _ = reply.send(Err(ApiError::local("the connection to the thread closed")));
        }
        self.catching_up = false;
        self.staging = None;
    }

    /// Answers whether the socket is finished.
    fn on_socket(&mut self, event: WsEvent, cx: &mut Context<Self>) -> bool {
        match event {
            WsEvent::Open | WsEvent::Binary(_) => false,
            WsEvent::Text(text) => {
                self.last_seen = now_ms();
                match serde_json::from_str::<Value>(&text) {
                    Ok(event) => self.on_event(&event, cx),
                    Err(error) => log::warn!("a frame was not JSON: {error}"),
                }
                self.ws.is_none()
            }
            WsEvent::Closed { code, reason } => {
                self.dropped(code, &reason, cx);
                true
            }
        }
    }

    fn dropped(&mut self, code: Option<u16>, reason: &str, cx: &mut Context<Self>) {
        self.close_socket();
        let error = ApiError::local(if reason.is_empty() { "The connection to this thread dropped." } else { reason });
        for waiter in self.caught_up.drain(..) {
            let _ = waiter.send(Err(error.clone()));
        }
        match failure_for(code, reason) {
            Some(phase) => self.set_phase(phase, cx),
            None => self.schedule(error.message, cx),
        }
        cx.notify();
    }

    fn schedule(&mut self, reason: String, cx: &mut Context<Self>) {
        self.attempt += 1;
        if self.attempt > RETRIES {
            return self.set_phase(Phase::Parked { reason }, cx);
        }
        let jitter = (now_ms() % 1000) as f64 / 1000.0;
        let delay = retry_delay(self.attempt, jitter);
        self.set_phase(Phase::Reconnecting { attempt: self.attempt, next_at: now_ms() + delay as i64, reason }, cx);
        self.ladder = Some(cx.spawn(async move |this, cx| {
            sleep(delay, cx).await;
            let _ = reattach(&this, cx).await;
        }));
    }

    /// The button on a dropped or parked thread.
    pub fn reconnect(&mut self, cx: &mut Context<Self>) {
        drop(self.ask_again(cx));
    }

    fn ask_again(&mut self, cx: &mut Context<Self>) -> oneshot::Receiver<Result<(), ApiError>> {
        let (done, landed) = oneshot::channel();
        self.attempt = 0;
        self.ladder = Some(cx.spawn(async move |this, cx| {
            let _ = done.send(reattach(&this, cx).await);
        }));
        landed
    }

    /// Read the thread again as it is: what came since is added, a turn that runs is followed on a new
    /// socket, and an agent that is gone stays gone. Answers when that is here.
    pub fn refresh(&mut self, cx: &mut Context<Self>) -> Task<Result<(), ApiError>> {
        // One on its way was only just asked for, and a socket takes along what is asked on it.
        if self.phase.opening() || self.opening.is_some() || self.awaited() || self.server.url.is_empty() || self.session(cx).is_none_or(|s| s.draft) {
            return Task::ready(Ok(()));
        }
        let landed = if self.ws.is_some() {
            let (done, landed) = oneshot::channel();
            self.caught_up.push(done);
            self.attach(cx);
            landed
        } else {
            self.ask_again(cx)
        };
        cx.spawn(async move |_, _| landed.await.unwrap_or(Ok(())))
    }

    /// Whether somebody waits for an answer on the socket. Nobody does for a ping's, and on a connection
    /// that is dead without a word one never comes.
    fn awaited(&self) -> bool {
        self.inflight.values().any(|reply| !reply.is_canceled())
    }

    /// Back within reach: what was parked asks again without being told to.
    pub fn server_is_back(&mut self, cx: &mut Context<Self>) {
        if matches!(self.phase, Phase::Parked { .. } | Phase::Reconnecting { .. }) {
            self.reconnect(cx);
        }
    }

    /// Something goes on in it that began elsewhere: on another device, or by a signal. One that was only
    /// read has no socket to hear of that, so it is read again and followed.
    pub fn began_elsewhere(&mut self, cx: &mut Context<Self>) {
        match self.phase {
            // A message of this device's own brings its socket with it.
            Phase::Read | Phase::Archived if !self.data.turn_active => {
                self.set_phase(Phase::Loading, cx);
                self.reconnect(cx);
            }
            Phase::Loading => self.begun = true,
            _ => {}
        }
    }

    pub fn revive(&mut self, cx: &mut Context<Self>) {
        let ready = self.ready(cx);
        cx.spawn(async move |this, cx| {
            if let Err(error) = ready.await {
                let _ = this.update(cx, |this, cx| this.fail(&error, Recover::Revive, cx));
            }
        })
        .detach();
    }

    fn on_event(&mut self, event: &Value, cx: &mut Context<Self>) {
        let now = now_ms();
        self.advance(event);
        match event["ev"].as_str().unwrap_or("") {
            "attached" => {
                self.catching_up = true;
                let resumed = event["resumed"].as_bool().unwrap_or(event["from"].as_i64().unwrap_or(0) > 0);
                let acp = event["acpSessionId"].as_str().map(str::to_string);
                if resumed && self.acp.is_some() && acp != self.acp {
                    // Answered from the start by whoever asked; until then this is not our log.
                    self.cut = true;
                }
                self.acp = acp;
                self.cursor = event["from"].as_i64().unwrap_or(0);
                if !resumed || self.cut {
                    self.staging = Some(Thread::default());
                }
                let archived = event["archived"].as_bool().unwrap_or(false);
                let target = self.staging.as_mut().unwrap_or(&mut self.data);
                target.archived = archived;
                target.begin(event, now);
                if event["historyLost"].is_object() {
                    target.notice("The agent could not restore this conversation, so it starts without the earlier context.", now, false);
                }
            }
            "caught_up" if self.cut => {
                self.cut = false;
                self.staging = None;
                self.catching_up = false;
                (self.cursor, self.last) = (0, None);
                if self.ws.is_some() {
                    self.attach(cx);
                }
            }
            "caught_up" => {
                self.cursor = self.cursor.max(event["cursor"].as_i64().unwrap_or(0));
                if let Some(mut next) = self.staging.take() {
                    carry(&self.data, &mut next);
                    self.data = next;
                }
                self.catching_up = false;
                self.data.event(event, now, false);
                self.loaded = true;
                if self.ws.is_some() {
                    self.attempt = 0;
                    if self.glancing || crate::push::hidden() {
                        self.out_of_sight(true);
                    }
                    self.set_phase(Phase::Live, cx);
                    for waiter in self.caught_up.drain(..) {
                        let _ = waiter.send(Ok(()));
                    }
                }
                cx.notify();
            }
            "reply" => {
                let Some(reply) = event["id"].as_u64().and_then(|id| self.inflight.remove(&id)) else { return };
                let error = &event["error"];
                let _ = reply.send(if error.is_object() {
                    Err(ApiError { status: 400, message: error["message"].as_str().unwrap_or("The agent refused this").into() })
                } else {
                    Ok(event["result"].clone())
                });
            }
            "restart" => self.restart(event, cx),
            _ if self.deaf => {}
            "session_title" => {
                if let Some(title) = event["title"].as_str().map(str::to_string) {
                    self.row(cx, move |s| s.title = title);
                }
            }
            "spawn_config" => {
                let event = event.clone();
                self.row(cx, move |s| crate::store::spawned(s, &event));
            }
            ev => {
                let live = !self.catching_up;
                let was = self.data.turn_active;
                self.staging.as_mut().unwrap_or(&mut self.data).event(event, now, self.catching_up);
                if live && ev == "turn_ended" {
                    let error = event["error"]["message"].as_str().map(str::to_string);
                    self.row(cx, move |s| {
                        s.last_turn_error = error;
                        s.last_activity_at = Some(now);
                    });
                    if was {
                        self.finished(event, cx);
                    }
                } else if live && matches!(ev, "permission" | "elicitation") {
                    let ask = crate::store::Asked::read(event);
                    self.tell(News::Needs, &ask.detail.clone(), Some(ask), cx);
                } else if ev == "request_answered" {
                    self.settled(event["requestId"].as_str().unwrap_or_default(), cx);
                } else if live && ev == "background_suggestion" {
                    self.offer_background(event, cx);
                }
                if self.staging.is_none() {
                    cx.notify();
                }
            }
        }
    }

    fn finished(&self, event: &Value, cx: &mut Context<Self>) {
        let failed = event["error"].is_object();
        self.tell(if failed { News::Failed } else { News::Done }, event["error"]["message"].as_str().unwrap_or(""), None, cx);
    }

    /// A notification that asked about this has nothing to ask any longer.
    fn settled(&self, request: &str, cx: &mut Context<Self>) {
        let done = StoreEvent::Settled { session: self.id.clone(), request: request.into() };
        let store = self.store.clone();
        cx.defer(move |cx| {
            let _ = store.update(cx, |_, cx| cx.emit(done));
        });
    }

    fn tell(&self, news: News, detail: &str, ask: Option<crate::store::Asked>, cx: &mut Context<Self>) {
        if self.glancing {
            return;
        }
        let (id, detail) = (self.id.clone(), detail.to_string());
        let store = self.store.clone();
        cx.defer(move |cx| {
            let _ = store.update(cx, |store, cx| store.announce(&id, news, &detail, ask, cx));
        });
    }

    /// The server thinks a command the turn waits for can go on in the background. The reader decides.
    fn offer_background(&self, event: &Value, cx: &mut Context<Self>) {
        let Some(call) = event["toolCallId"].as_str().filter(|_| !self.glancing) else { return };
        let label = event["label"].as_str().unwrap_or_default();
        let offer = StoreEvent::Movable { live: cx.entity(), session: self.id.clone(), call: call.into(), label: label.into() };
        let store = self.store.clone();
        cx.defer(move |cx| {
            let _ = store.update(cx, |_, cx| cx.emit(offer));
        });
    }

    fn advance(&mut self, event: &Value) {
        let mut newest = None;
        for e in std::iter::once(event).chain(event["events"].as_array().into_iter().flatten()) {
            if let Some(seq) = e["seq"].as_i64() {
                self.cursor = self.cursor.max(seq + 1);
                newest = Some(e);
            }
        }
        if let Some(e) = newest {
            self.last = Some(e.clone());
        }
    }

    /// The process is being replaced. A log that was kept needs nothing; one that was cleared is
    /// about to be restated, so the old socket's events are dropped and the thread read again.
    fn restart(&mut self, event: &Value, cx: &mut Context<Self>) {
        let kept = event["kept"].as_bool().unwrap_or(false);
        match event["state"].as_str().unwrap_or("") {
            "started" => {
                self.deaf = !kept;
                self.set_phase(Phase::Applying, cx);
            }
            "ready" => {
                let reread = self.deaf || !kept;
                self.deaf = false;
                if reread {
                    (self.cursor, self.last) = (0, None);
                    self.attach(cx);
                } else {
                    self.set_phase(Phase::Live, cx);
                }
            }
            _ => {
                self.deaf = false;
                let reason = event["error"]["message"].as_str().unwrap_or("The agent did not come back up.").to_string();
                self.set_phase(Phase::Failed { title: "Couldn't restart the agent".into(), reason, recover: Recover::Revive }, cx);
            }
        }
    }

    fn command(&mut self, cmd: &str, args: Value) -> oneshot::Receiver<Reply> {
        let (tx, rx) = oneshot::channel();
        let id = self.next_id;
        self.next_id += 1;
        let mut body = args;
        body["id"] = json!(id);
        body["cmd"] = json!(cmd);
        match &self.ws {
            Some(ws) if ws.send(body.to_string()) => {
                self.inflight.insert(id, tx);
            }
            _ => {
                let _ = tx.send(Err(ApiError::local("This thread has no live connection to its agent. Revive it and send again.")));
            }
        }
        rx
    }

    pub fn request(&mut self, cmd: &str, args: Value, cx: &mut Context<Self>) -> Task<Reply> {
        let reply = self.command(cmd, args);
        cx.spawn(async move |_, _| reply.await.unwrap_or_else(|_| Err(ApiError::local("the connection to the thread closed"))))
    }

    /// Fire a command whose only outcome is an event, and say so in the transcript if it is refused.
    pub fn act(&mut self, cmd: &str, args: Value, failure: &'static str, cx: &mut Context<Self>) {
        let reply = self.request(cmd, args, cx);
        cx.spawn(async move |this, cx| {
            if let Err(error) = reply.await {
                let _ = this.update(cx, |this, cx| {
                    this.data.error(failure, Some(error.to_string()), None, now_ms(), false);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /// Move the command of this call to the background. Only the reader does that: the agent waits for whatever it runs.
    pub fn to_background(&mut self, call: &str, cx: &mut Context<Self>) {
        self.act("background_command", json!({ "toolCallId": call }), "Couldn't move the command to the background", cx);
    }

    /// The one door to a live socket.
    pub fn ready(&mut self, cx: &mut Context<Self>) -> Task<Result<(), ApiError>> {
        if self.ws.is_some() && self.phase == Phase::Live {
            return Task::ready(Ok(()));
        }
        self.ladder = None;
        self.attempt = 0;
        cx.spawn(async move |this, cx| {
            let gone = || ApiError::local("this thread was closed");
            let (exited, attaching) = this
                .update(cx, |this, cx| {
                    let row = this.session(cx);
                    let exited = row.as_ref().is_some_and(|s| s.exited) || this.data.archived || matches!(this.phase, Phase::Archived | Phase::Failed { recover: Recover::Revive, .. });
                    (exited, this.ws.is_some())
                })
                .map_err(|_| gone())?;
            if exited {
                let (server, id, body) = this
                    .update(cx, |this, cx| {
                        this.close_socket();
                        this.set_phase(Phase::Reviving, cx);
                        let s = this.session(cx).unwrap_or_default();
                        let or_none = |v: String| (!v.is_empty()).then_some(v);
                        (this.server.clone(), this.id.clone(), json!({"profileId": s.profile_id, "model": or_none(s.model), "effort": or_none(s.effort)}))
                    })
                    .map_err(|_| gone())?;
                net::api(&server, "POST", &format!("/api/sessions/{id}/respawn"), Some(body)).await?;
                let _ = this.update(cx, |this, cx| {
                    (this.cursor, this.last) = (0, None);
                    this.data.archived = false;
                    this.row(cx, |s| s.exited = false);
                });
            }
            let (tx, rx) = oneshot::channel();
            this.update(cx, |this, cx| {
                this.caught_up.push(tx);
                if exited || !attaching {
                    this.attach(cx);
                }
            })
            .map_err(|_| gone())?;
            rx.await.unwrap_or_else(|_| Err(ApiError::local("the connection to the thread closed")))
        })
    }

    pub fn send(&mut self, text: String, attachments: Vec<AttachmentRef>, steer: bool, steer_delay: u64, cx: &mut Context<Self>) -> Task<Result<(), ApiError>> {
        let running = self.data.turn_active;
        let ids: Vec<String> = attachments.iter().map(|a| a.id.clone()).collect();
        if !running {
            self.data.push_user(&text, now_ms(), None, true, attachments.clone());
            self.data.turn_active = true;
            let title = Session::title_from(&text);
            self.row(cx, move |s| {
                if s.title == "New thread" && !title.is_empty() {
                    s.title = title;
                }
                s.last_activity_at = Some(now_ms());
                s.last_turn_error = None;
            });
            cx.notify();
        }
        let ready = self.ready(cx);
        cx.spawn(async move |this, cx| {
            let undo = |this: &mut Self, cx: &mut Context<Self>| {
                if !running {
                    this.data.drop_local_user();
                    this.data.turn_active = false;
                }
                cx.notify();
            };
            if let Err(error) = ready.await {
                let _ = this.update(cx, |this, cx| {
                    undo(this, cx);
                    if this.phase.opening() {
                        this.fail(&error, Recover::Revive, cx);
                    }
                });
                return Err(error);
            }
            let reply = this.update(cx, |this, cx| {
                if running && !steer {
                    this.request("queue_add", json!({"text": text, "attachmentIds": ids}), cx)
                } else {
                    let mut args = json!({"text": text, "attachmentIds": ids});
                    // Waking the thread replayed a log in which nothing was running, and the
                    // sender is never told its own turn started. So it is said again here.
                    this.data.turn_active = true;
                    cx.notify();
                    if running {
                        args["steer"] = json!(true);
                        args["steerDelayMs"] = json!(steer_delay);
                    }
                    this.request("prompt", args, cx)
                }
            });
            let reply = reply.map_err(|_| ApiError::local("this thread was closed"))?.await;
            this.update(cx, |this, cx| match reply {
                Ok(reply) => {
                    if !running {
                        if !reply["queued"].is_null() || reply["deferred"] == true {
                            this.data.drop_local_user();
                        } else if let Some(turn) = reply["turnId"].as_str() {
                            this.data.tag_user_turn(turn);
                        }
                    } else if let Some(turn) = reply["turnId"].as_str().filter(|_| steer && reply["queued"].is_null() && reply["deferred"] != true) {
                        // The turn it was meant for had ended, so it opened one. Everybody else is told.
                        this.data.push_user(&text, now_ms(), Some(turn.into()), false, attachments);
                    }
                    cx.notify();
                    Ok(())
                }
                Err(error) => {
                    undo(this, cx);
                    Err(error)
                }
            })
            .unwrap_or(Ok(()))
        })
    }

    /// A draft's first message was accepted: the row exists, so follow it from the start.
    pub fn created(&mut self, cx: &mut Context<Self>) {
        (self.cursor, self.last) = (0, None);
        self.attach(cx);
    }

    /// Stop the turn. `reclaim` takes the newest undelivered message back into the composer.
    pub fn stop(&mut self, reclaim: bool, cx: &mut Context<Self>) -> Task<Option<String>> {
        let reply = self.request("cancel", json!({"reclaim": reclaim}), cx);
        cx.spawn(async move |this, cx| {
            let answer = reply.await;
            let _ = this.update(cx, |this, cx| {
                match &answer {
                    Ok(_) => this.data.notice("Request interrupted by user", now_ms(), false),
                    Err(error) => this.data.error("Couldn't stop the turn", Some(error.to_string()), None, now_ms(), false),
                }
                cx.notify();
            });
            answer.ok()?["reclaimed"]["text"].as_str().map(str::to_string)
        })
    }

    pub fn answer(&mut self, permission: bool, request_id: &str, response: Value, cx: &mut Context<Self>) {
        let cmd = if permission { "answer_permission" } else { "answer_elicitation" };
        let body = json!({"cmd": cmd, "requestId": request_id, "response": response});
        if self.ws.as_ref().is_some_and(|ws| ws.send(body.to_string())) {
            self.data.answered(request_id, now_ms());
            self.settled(request_id, cx);
            cx.notify();
            return;
        }
        // Read over HTTP and never followed: the inbox's route is the same door.
        let (server, id) = (self.server.clone(), format!("/api/sessions/{}/pending/{request_id}", self.id));
        let request_id = request_id.to_string();
        cx.spawn(async move |this, cx| {
            let result = net::api(&server, "POST", &id, Some(json!({"optionId": response["outcome"]["optionId"]}))).await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Ok(_) => this.data.answered(&request_id, now_ms()),
                    Err(error) => this.data.error("Couldn't send your answer", Some(error.to_string()), None, now_ms(), false),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// The log was cut under us (a rewind), so what is on screen is read again from its start.
    pub fn connected(&self) -> bool {
        self.ws.is_some()
    }

    pub fn reread(&mut self, cx: &mut Context<Self>) {
        (self.cursor, self.last) = (0, None);
        if self.ws.is_some() {
            return self.attach(cx);
        }
        self.reconnect(cx);
    }

    /// Nobody is looking, and somebody may again: what was read stays, what was only true while it
    /// was followed goes.
    pub fn rest(&mut self) {
        self.close();
        if self.data.turn_active {
            // The end of a turn being written is merged with what comes after it, so it never comes back as it was.
            self.last = None;
        }
        self.data.permissions.clear();
        self.data.elicitations.clear();
        self.data.queue.clear();
        self.data.turn_active = false;
        self.data.background = false;
        (self.data.browser, self.data.browser_asked) = (None, None);
        for waiter in self.caught_up.drain(..) {
            let _ = waiter.send(Err(ApiError::local("this thread was closed")));
        }
    }

    pub fn close(&mut self) {
        self.close_socket();
        self.ladder = None;
        self.opening = None;
        (self.page, self.back_to) = (None, None);
        if let Some(part) = &mut self.data.part {
            part.loading = false;
        }
        self.phase = Phase::Idle;
    }
}

/// Keep what this device said and the journal does not hold yet.
fn carry(old: &Thread, next: &mut Thread) {
    for item in &old.items {
        let Kind::Text { role: Role::User, text, turn_id: None, local: true, attachments, .. } = &item.kind else { continue };
        let landed = next.items.iter().rev().take(40).any(|i| matches!(&i.kind, Kind::Text { role: Role::User, text: t, turn_id: Some(_), .. } if t == text));
        if !landed {
            next.push_user(text, item.at.unwrap_or_else(now_ms), None, true, attachments.clone());
        }
    }
}

/// Show what this device already read of the thread, before anything is asked for.
async fn recall(this: &WeakEntity<LiveThread>, cx: &mut AsyncApp) {
    let Ok(Some((server, id))) = this.update(cx, |this, _| (!this.glancing && this.kept.is_none() && this.cursor == 0).then(|| (this.server.id.clone(), this.id.clone()))) else { return };
    let answers = crate::cache::load(&server, &id).await;
    let _ = this.update(cx, |this, cx| {
        // A message may have gone out while the disk was being read.
        if this.cursor != 0 || this.ws.is_some() {
            return;
        }
        if let Some((mut data, cursor, acp, last)) = remembered(&answers) {
            carry(&this.data, &mut data);
            (this.data, this.cursor, this.kept, this.acp, this.last, this.loaded) = (data, cursor, Some(cursor), acp, last, true);
            cx.notify();
        }
    });
}

/// The conversation these answers add up to, and where it ends. Nothing, if they do not follow on.
fn remembered(answers: &[String]) -> Option<(Thread, i64, Option<String>, Option<Value>)> {
    let mut data = Thread::default();
    let (mut cursor, mut acp, mut last) = (0, None, None);
    let now = now_ms();
    for (n, answer) in answers.iter().enumerate() {
        let doc: Value = serde_json::from_str(answer).ok()?;
        let attached = &doc["attached"];
        // The first may begin anywhere: it is the newest part there was. Each of the others goes on from the last.
        let from = attached["from"].as_i64()?;
        if from != cursor && (n > 0 || attached["resumed"] == true) {
            return None;
        }
        if n == 0 {
            data.begin(attached, now);
        }
        for frame in doc["frames"].as_array()? {
            data.event(frame, now, true);
            last = newest(frame).or(last);
        }
        acp = attached["acpSessionId"].as_str().map(str::to_string);
        cursor = attached["to"].as_i64()?;
    }
    data.turn_active = false;
    (cursor > 0).then_some((data, cursor, acp, last))
}

fn newest(frame: &Value) -> Option<Value> {
    let inner = frame["events"].as_array().and_then(|e| e.last()).unwrap_or(frame);
    inner["seq"].is_i64().then(|| inner.clone())
}

/// Whether this is the event we hold, or the end of it: words streamed in a turn that never closed
/// are joined as they are read, from wherever the reading starts.
fn is_last(held: &Value, got: &Value) -> bool {
    if held == got {
        return true;
    }
    let (Some(all), Some(end)) = (held["update"]["content"]["text"].as_str(), got["update"]["content"]["text"].as_str()) else { return false };
    let same = |key: &str| held["update"][key] == got["update"][key];
    !end.is_empty() && held["seq"] == got["seq"] && same("sessionUpdate") && same("messageId") && all.ends_with(end)
}

/// Whether this answer goes on from what we hold. What we had already is taken off its front.
fn follows(doc: &mut Value, cursor: i64, last: Option<&Value>, acp: Option<&str>) -> bool {
    if doc["attached"]["resumed"] != true {
        return true;
    }
    let Some(last) = last else { return acp.is_none() || acp == doc["attached"]["acpSessionId"].as_str() };
    let Some(first) = doc["frames"].get_mut(0) else { return false };
    let same = match first["events"].as_array_mut() {
        Some(events) if events.first().is_some_and(|got| is_last(last, got)) => {
            events.remove(0);
            true
        }
        Some(_) => false,
        None => is_last(last, first) && doc["frames"].as_array_mut().map(|f| f.remove(0)).is_some(),
    };
    doc["attached"]["from"] = json!(cursor);
    same
}

/// Fold the journal over HTTP. Answers whether something is running and so worth following.
async fn read(this: &WeakEntity<LiveThread>, cx: &mut AsyncApp) -> Result<bool, ApiError> {
    let gone = |_| ApiError::local("this thread was closed");
    let ask = |this: &mut LiveThread, cx: &mut Context<LiveThread>| {
        // One at rest is only looked at again, and is what it was until the answer says otherwise.
        if !matches!(this.phase, Phase::Read | Phase::Archived) {
            this.set_phase(Phase::Loading, cx);
        }
        this.begun = false;
        let from = this.last.as_ref().and_then(|l| l["seq"].as_i64()).filter(|_| this.cursor > 0).unwrap_or(this.cursor);
        (this.server.clone(), format!("/api/sessions/{}/replay?cursor={from}&window=1", this.id), this.cursor, this.last.clone(), this.acp.clone())
    };
    let (server, path, cursor, last, acp) = this.update(cx, ask).map_err(gone)?;
    let mut doc = net::api(&server, "GET", &path, None).await?;
    if !follows(&mut doc, cursor, last.as_ref(), acp.as_deref()) {
        let (server, path, ..) = this
            .update(cx, |this, cx| {
                (this.cursor, this.last, this.acp) = (0, None, None);
                ask(this, cx)
            })
            .map_err(gone)?;
        doc = net::api(&server, "GET", &path, None).await?;
    }
    keep(this, &doc, cx);
    this.update(cx, |this, cx| {
        this.on_event(&doc["attached"], cx);
        for frame in doc["frames"].as_array().into_iter().flatten() {
            this.on_event(frame, cx);
        }
        this.on_event(&doc["caughtUp"], cx);
        let begun = std::mem::take(&mut this.begun);
        let follow = this.data.turn_active || this.data.background || begun;
        if !follow {
            let phase = if this.data.archived { Phase::Archived } else { Phase::Read };
            this.set_phase(phase, cx);
        }
        follow && (begun || !this.data.archived)
    })
    .map_err(gone)
}

/// Put an answer with the ones this device holds. A turn still being written is left out: its
/// events are stored again, merged, once it has ended.
fn keep(this: &WeakEntity<LiveThread>, doc: &Value, cx: &mut AsyncApp) {
    if this.update(cx, |this, _| this.glancing).unwrap_or(true) {
        return;
    }
    let (from, to) = (doc["attached"]["from"].as_i64().unwrap_or(0), doc["attached"]["to"].as_i64().unwrap_or(0));
    if doc["caughtUp"]["promptActive"] == true || to <= from {
        return;
    }
    let first = doc["attached"]["resumed"] != true;
    let line = json!({"attached": doc["attached"], "frames": doc["frames"]}).to_string();
    let _ = this.update(cx, |this, cx| {
        if !first && this.kept != Some(from) {
            return;
        }
        let (server, id) = (this.server.id.clone(), this.id.clone());
        cx.spawn(async move |this, cx| {
            let done = crate::cache::keep(&server, &id, line, first).await;
            let _ = this.update(cx, |this, _| this.kept = done.then_some(to));
        })
        .detach();
    });
}

/// Ask for the thread as it is: a live process gets its socket, a retired one is read.
async fn reattach(this: &WeakEntity<LiveThread>, cx: &mut AsyncApp) -> Result<(), ApiError> {
    let result = read(this, cx).await;
    let _ = this.update(cx, |this, cx| match &result {
        Ok(true) => this.attach(cx),
        Ok(false) => this.attempt = 0,
        Err(error) => this.schedule(error.to_string(), cx),
    });
    result.map(drop)
}

pub type LiveHandle = Entity<LiveThread>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_read_from_its_end_is_still_the_one_we_hold() {
        let run = |text: &str, id: &str| json!({"ev": "update", "seq": 9, "at": text.len(), "update": {"sessionUpdate": "agent_message_chunk", "messageId": id, "content": {"type": "text", "text": text}}});
        assert!(is_last(&run("one and more", "a"), &run("and more", "a")));
        assert!(!is_last(&run("one and more", "a"), &run("and less", "a")) && !is_last(&run("one and more", "a"), &run("and more", "b")));
        let mut doc = json!({"attached": {"resumed": true, "from": 9, "to": 12}, "frames": [{"ev": "replay", "events": [run("and more", "a"), {"seq": 11}]}]});
        assert!(follows(&mut doc, 10, Some(&run("one and more", "a")), None));
        assert_eq!(doc["frames"][0]["events"], json!([{"seq": 11}]));
    }

    /// The part it asks for can start in the middle of a turn, and what is still true in it comes before it.
    #[gpui_kit::test]
    fn a_glance_takes_what_was_said_before_its_part(cx: &mut gpui_kit::TestAppContext) {
        use gpui_kit::AppContext as _;
        let server = Server { id: String::new(), name: String::new(), url: String::new(), token: String::new() };
        let live = cx.new(|_| LiveThread::glance("a".into(), server, WeakEntity::new_invalid()));
        live.update(cx, |live, cx| {
            live.on_event(&json!({"ev": "attached", "from": 40, "to": 42, "resumed": false, "window": {"head": [{"ev": "turn_started", "seq": 3, "turnId": "t", "text": "Fix it", "at": 7}]}}), cx);
            live.on_event(&json!({"ev": "replay", "events": [{"ev": "update", "seq": 41, "at": 9, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "On it"}}}]}), cx);
            live.on_event(&json!({"ev": "caught_up", "cursor": 42, "promptActive": true}), cx);
            assert_eq!((live.data.items.len(), live.cursor, live.data.turn_active), (2, 42, true));
        });
    }

    /// A page is put above what is held only where it was asked for, and says so when it does not come.
    #[gpui_kit::test]
    fn a_page_goes_only_where_it_belongs(cx: &mut gpui_kit::TestAppContext) {
        use gpui_kit::AppContext as _;
        let live = cx.new(|_| LiveThread::alone("a".into(), WeakEntity::new_invalid()));
        let turn = |seq: i64| json!({"ev": "turn_started", "seq": seq, "turnId": format!("t{seq}"), "text": "Go", "at": seq});
        let page = |from: i64, seq: i64| json!({"from": from, "head": [], "frames": [{"ev": "replay", "events": [turn(seq)]}]});
        live.update(cx, |live, cx| {
            live.on_event(&json!({"ev": "attached", "from": 40, "to": 41, "resumed": false, "window": {"head": []}}), cx);
            live.on_event(&json!({"ev": "replay", "events": [turn(40)]}), cx);
            live.on_event(&json!({"ev": "caught_up", "cursor": 41}), cx);
            assert_eq!((live.data.begins_at(), live.data.items.len()), (40, 1));
            live.take_earlier(30, Ok(page(20, 29)), cx);
            assert_eq!((live.data.begins_at(), live.data.items.len()), (40, 1), "it is the page before something else");
            live.take_earlier(40, Err(ApiError::local("away")), cx);
            assert_eq!(live.data.part.as_ref().and_then(|p| p.error.as_deref()), Some("away"));
            live.take_earlier(40, Ok(page(20, 20)), cx);
            assert_eq!((live.data.begins_at(), live.data.items.len(), live.cursor), (20, 2, 41));
            live.take_earlier(20, Ok(page(0, 0)), cx);
            assert_eq!((live.data.part.is_none(), live.data.items.len()), (true, 3));
        });
    }

    /// One that is followed, or brings its own socket, is left alone.
    #[gpui_kit::test]
    fn work_that_began_elsewhere_wakes_only_a_thread_at_rest(cx: &mut gpui_kit::TestAppContext) {
        use gpui_kit::AppContext as _;
        let live = cx.new(|_| LiveThread::alone("a".into(), WeakEntity::new_invalid()));
        live.update(cx, |live, cx| {
            for (phase, sending, woken) in [(Phase::Read, false, true), (Phase::Archived, false, true), (Phase::Read, true, false), (Phase::Live, false, false)] {
                (live.phase, live.data.turn_active) = (phase.clone(), sending);
                live.began_elsewhere(cx);
                assert_eq!((live.phase == Phase::Loading, live.ladder.is_some(), live.begun), (woken, woken, false), "{phase:?}, sending: {sending}");
                live.close();
            }
            // Being read already: it is not asked for twice, and is followed whatever the answer says.
            live.phase = Phase::Loading;
            live.began_elsewhere(cx);
            assert!(live.begun && live.ladder.is_none());
        });
    }

    #[test]
    fn a_ping_without_an_answer_is_waited_for_by_nobody() {
        let mut live = LiveThread::alone("a".into(), WeakEntity::new_invalid());
        live.inflight.insert(1, oneshot::channel().0);
        assert!(!live.awaited());
        let (reply, asker) = oneshot::channel();
        live.inflight.insert(2, reply);
        assert!(live.awaited());
        drop(asker);
        assert!(!live.awaited());
    }

    #[test]
    fn only_a_gone_thread_is_a_verdict() {
        for code in [4000, 4001, 4002, 4004] {
            assert!(failure_for(Some(code), "").is_some(), "{code}");
        }
        assert!(failure_for(Some(1006), "").is_none());
        assert!(failure_for(None, "").is_none());
    }

    #[test]
    fn the_ladder_backs_off_to_a_ceiling() {
        assert_eq!([1, 2, 3, 4, 5, 9].map(|n| retry_delay(n, 0.0)), [500, 1000, 2000, 4000, 8000, 8000]);
        assert_eq!(retry_delay(1, 1.0), 750);
    }

    #[test]
    fn what_was_read_before_is_read_back_only_when_it_follows_on() {
        let answer = |from: i64, to: i64, text: &str| {
            let update = json!({"ev": "update", "seq": from, "at": 1, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}});
            json!({"attached": {"from": from, "to": to, "acpSessionId": "a"}, "frames": [{"ev": "replay", "events": [update]}]}).to_string()
        };
        let (data, cursor, acp, last) = remembered(&[answer(0, 4, "one "), answer(4, 9, "two")]).unwrap();
        assert_eq!((data.items.len(), cursor, acp.as_deref()), (1, 9, Some("a")));
        assert_eq!(last.unwrap()["seq"], 4);
        assert!(remembered(&[answer(0, 4, "one"), answer(5, 9, "two")]).is_none());
        assert!(remembered(&["not json".into()]).is_none() && remembered(&[]).is_none());
        // The newest part is kept as it was sent, and what comes later goes on from it.
        let part = json!({"attached": {"from": 40, "to": 44, "resumed": false, "window": {"head": []}}, "frames": []}).to_string();
        let (data, cursor, ..) = remembered(&[part.clone(), answer(44, 49, "more")]).unwrap();
        assert_eq!((data.begins_at(), data.items.len(), cursor), (40, 1, 49));
        assert!(remembered(&[part, answer(45, 49, "more")]).is_none());
    }

    #[test]
    fn an_answer_goes_on_from_ours_only_when_our_last_event_is_still_there() {
        let event = |seq: i64, turn: &str| json!({"ev": "turn_ended", "seq": seq, "turnId": turn});
        let answer = |first: Value| json!({"attached": {"from": 4, "to": 9, "resumed": true, "acpSessionId": "a"}, "frames": [{"ev": "replay", "events": [first, event(8, "t2")]}]});
        let held = event(4, "t1");
        let mut same = answer(event(4, "t1"));
        assert!(follows(&mut same, 5, Some(&held), Some("a")));
        assert_eq!((same["attached"]["from"].as_i64(), same["frames"][0]["events"].as_array().unwrap().len()), (Some(5), 1));
        assert!(!follows(&mut answer(event(4, "other")), 5, Some(&held), Some("a")));
        assert!(!follows(&mut answer(event(4, "t1")), 5, None, Some("b")));
        assert!(follows(&mut json!({"attached": {"from": 0, "resumed": false}, "frames": []}), 5, Some(&held), Some("b")));
    }

    #[test]
    fn an_unlanded_message_survives_a_rebuild_and_a_landed_one_is_not_doubled() {
        let mut old = Thread::default();
        old.push_user("first", 1, None, true, Vec::new());
        old.push_user("second", 2, None, true, Vec::new());
        let mut next = Thread::default();
        next.push_user("first", 1, Some("t1".into()), false, Vec::new());
        carry(&old, &mut next);
        assert_eq!(next.items.len(), 2);
    }
}
