//! The state of the screen, and what a key or a message from the agent does to
//! it. `view.rs` draws it.

use super::editor::Editor;
use super::menu::{Choice, Filled, Form, Of, Permission, Picker};
use super::theme;
use super::transcript::{Item, Transcript};
use crate::background;
use crate::cli::{Launch, Start, find};
use crate::client::{Client, Event};
use crate::util::{Json, clip};
use crate::{compaction, turn};
use base64::Engine;
use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseEvent, MouseEventKind};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedSender;

type Said = Result<Value, String>;

/// Something that was asked for has come back.
pub enum Msg {
    /// A session is open: its id, and what the agent said of it. This and the
    /// next say which opening they are of, since a session can be left while it
    /// still has something to answer.
    Opened(u64, Result<(String, Value), String>),
    /// A prompt has been answered.
    Ended(u64, Said),
    /// The options as they are now.
    Set(Said),
    Compacted(Said),
    Forked(Said),
    Paused(Said),
    /// Whether a running command went to the background.
    Moved(Said),
    Listed(Said),
    Failed(String),
    Files(Vec<String>),
    Log(String),
}

/// A turn standing still, and why.
pub struct Held {
    pub failed: bool,
    pub message: String,
}

pub struct Retry {
    pub attempt: u64,
    pub of: u64,
    pub until: Instant,
    pub message: String,
}

pub struct Command {
    pub name: String,
    pub about: String,
    /// What to write after it, where it takes anything.
    pub hint: Option<String>,
}

const COMMANDS: [(&str, &str, Option<&str>); 17] = [
    ("help", "What the keys do", None),
    ("new", "Start a new session", None),
    ("resume", "Go back to an earlier session", None),
    ("fork", "Go on from here in a copy of this session", None),
    ("model", "Change the model", Some("[id]")),
    ("effort", "Change how hard it thinks", Some("[level]")),
    ("mode", "Change what runs without asking", None),
    ("settings", "Every setting of this session", None),
    ("compact", "Summarize the conversation to make room", None),
    ("pause", "Hold the turn at its next step, or let it go on", None),
    ("retry", "Try again now, without waiting", None),
    ("background", "Move the running command to the background", None),
    ("jobs", "Commands running in the background", None),
    ("details", "Show or hide everything a tool said", None),
    ("copy", "Copy the last answer", None),
    ("log", "What the agent has logged", None),
    ("quit", "Leave", None),
];

const HELP: &str = "enter          send; into a running turn, it is read at the next step
tab            queue for after the turn; complete a / or @
alt+enter      new line (also shift+enter, ctrl+j)
esc            stop the turn
up / down      what you sent before
@path          name a file; an image is attached
shift+tab      change what runs without asking
ctrl+o         show everything a tool said, and the thinking
ctrl+p         pause the turn at its next step, or go on
pgup / pgdn    scroll, as the wheel does (shift+drag selects)
ctrl+c         clear, stop, and twice to leave
/              commands";

const LOGGED: usize = 200;
/// Files offered for an `@`: a longer list is for typing more of the name.
const SUGGESTED: usize = 20;

pub struct Screen {
    client: Client,
    tx: UnboundedSender<Msg>,
    launch: Launch,
    pub session: Option<String>,
    opening: Start,
    /// Goes up with each session opened.
    visit: u64,
    /// What was said before the session it is of had been named.
    early: Vec<(String, Value)>,
    pub transcript: Transcript,
    pub editor: Editor,
    pub title: Option<String>,
    modes: Value,
    options: Vec<Value>,
    offered: Vec<Command>,
    pub started: Option<Instant>,
    /// Prompts not yet answered: the turn's, and any that joined it.
    waiting: usize,
    pub queue: VecDeque<String>,
    pub held: Option<Held>,
    pub retry: Option<Retry>,
    pub stopping: bool,
    pub plan: Vec<(String, String)>,
    pub used: Option<(u64, u64)>,
    pub goal: Option<Value>,
    pub jobs: Vec<Value>,
    pub asks: VecDeque<Permission>,
    pub forms: VecDeque<Form>,
    pub picker: Option<Picker>,
    /// The marked suggestion, and the text they were waved away for.
    pub suggested: usize,
    dismissed: Option<String>,
    files: Option<Vec<String>>,
    /// Everything opened out.
    pub open: bool,
    /// Lines up from the end.
    pub scroll: usize,
    pub toast: Option<(String, Instant)>,
    log: VecDeque<String>,
    leaving: Option<Instant>,
    pub quit: bool,
    pub suspend: bool,
    pub copy: Option<String>,
    spoken: bool,
}

pub struct Suggestions {
    pub from: usize,
    pub choices: Vec<Choice>,
}

impl Screen {
    pub fn new(client: Client, tx: UnboundedSender<Msg>, launch: Launch) -> Self {
        let start = launch.start.clone();
        let mut screen = Self {
            client,
            tx,
            launch,
            session: None,
            opening: Start::New,
            visit: 0,
            early: Vec::new(),
            transcript: Transcript::default(),
            editor: Editor::default(),
            title: None,
            modes: Value::Null,
            options: Vec::new(),
            offered: Vec::new(),
            started: None,
            waiting: 0,
            queue: VecDeque::new(),
            held: None,
            retry: None,
            stopping: false,
            plan: Vec::new(),
            used: None,
            goal: None,
            jobs: Vec::new(),
            asks: VecDeque::new(),
            forms: VecDeque::new(),
            picker: None,
            suggested: 0,
            dismissed: None,
            files: None,
            open: false,
            scroll: 0,
            toast: None,
            log: VecDeque::new(),
            leaving: None,
            quit: false,
            suspend: false,
            copy: None,
            spoken: false,
        };
        screen.open_session(start);
        screen
    }

    /// Hang up. Answers the session to come back to, where there is one.
    pub fn close(self) -> Option<String> {
        self.client.close();
        self.session.filter(|_| self.spoken)
    }

    pub fn cwd(&self) -> &str {
        &self.launch.cwd
    }
    pub fn provider(&self) -> &str {
        &self.launch.provider.name
    }
    pub fn busy(&self) -> bool {
        self.waiting > 0
    }
    /// Whether the screen changes with nothing happening: a spinner, a clock.
    pub fn moving(&self) -> bool {
        self.busy() || self.session.is_none() || self.toast.is_some() || self.retry.is_some()
    }

    pub fn mode(&self) -> (&str, &str) {
        let id = self.modes.text("currentModeId").unwrap_or("default");
        let named = self.modes.list("availableModes").iter().find(|m| m.text("id") == Some(id));
        (id, named.and_then(|m| m.text("name")).unwrap_or(id))
    }

    /// An option's value and the name it goes by.
    pub fn option(&self, id: &str) -> Option<(&str, &str)> {
        let option = self.options.iter().find(|o| o.text("id") == Some(id))?;
        let value = option.text("currentValue")?;
        let named = option.list("options").iter().find(|o| o.text("value") == Some(value));
        Some((value, named.and_then(|o| o.text("name")).unwrap_or(value)))
    }

    /* What is asked of the agent. Each runs beside the screen, and comes back
       as a message. */

    fn ask(&self, method: &'static str, params: Value, then: impl FnOnce(Said) -> Msg + 'static) {
        let (peer, tx) = (self.client.peer(), self.tx.clone());
        tokio::task::spawn_local(async move {
            let said = peer.request(method, params).await.map_err(|err| err.words());
            let _ = tx.send(then(said));
        });
    }

    /// Ask about this session, where what comes back matters only if it fails.
    fn tell(&self, method: &'static str, more: Value) {
        if let Some(params) = self.about(more) {
            self.ask(method, params, |said| Msg::Failed(said.err().unwrap_or_default()));
        }
    }

    fn about(&self, more: Value) -> Option<Value> {
        let mut params = json!({ "sessionId": self.session.as_ref()? });
        params.as_object_mut()?.extend(more.as_object()?.clone());
        Some(params)
    }

    fn open_session(&mut self, start: Start) {
        if let Some(id) = self.session.take() {
            self.ask("session/close", json!({ "sessionId": id }), |_| Msg::Failed(String::new()));
        }
        self.transcript.clear();
        self.early.clear();
        self.queue.clear();
        self.asks.clear();
        self.forms.clear();
        self.plan.clear();
        self.jobs.clear();
        (self.title, self.used, self.goal, self.held, self.retry) = (None, None, None, None, None);
        (self.waiting, self.started, self.scroll, self.stopping, self.spoken) = (0, None, 0, false, false);
        self.opening = start.clone();
        self.visit += 1;
        let visit = self.visit;
        let (peer, tx, cwd) = (self.client.peer(), self.tx.clone(), self.launch.cwd.clone());
        tokio::task::spawn_local(async move {
            let request = |method: &'static str, params: Value| {
                let peer = peer.clone();
                async move { peer.request(method, params).await.map_err(|err| err.words()) }
            };
            let opened = async {
                match find(&request, &start, &cwd).await? {
                    Some(id) => {
                        let said = request("session/load", json!({ "sessionId": id, "cwd": cwd, "mcpServers": [] })).await?;
                        Ok((id, said))
                    }
                    None => {
                        let said = request("session/new", json!({ "cwd": cwd, "mcpServers": [] })).await?;
                        Ok((said.text("sessionId").unwrap_or_default().to_string(), said))
                    }
                }
            };
            let _ = tx.send(Msg::Opened(visit, opened.await));
        });
    }

    fn say(&mut self, text: impl Into<String>) {
        self.toast = Some((text.into(), Instant::now()));
    }

    /// Send what was written, as a prompt of its own or into the turn that runs.
    fn send(&mut self, text: &str) {
        if self.session.is_none() {
            self.queue.push_back(text.into());
            return;
        }
        self.transcript.push(Item::User(text.into()));
        self.prompt(text);
    }

    fn prompt(&mut self, text: &str) {
        let mut parts = vec![json!({ "type": "text", "text": text })];
        parts.extend(self.images(text));
        let Some(params) = self.about(json!({ "prompt": parts })) else { return };
        self.waiting += 1;
        self.spoken = true;
        self.scroll = 0;
        self.started.get_or_insert_with(Instant::now);
        let visit = self.visit;
        self.ask("session/prompt", params, move |said| Msg::Ended(visit, said));
    }

    /// The pictures a message names with an `@`.
    fn images(&mut self, text: &str) -> Vec<Value> {
        const MOST: u64 = 10 * 1024 * 1024;
        let mut out = Vec::new();
        for path in text.split_whitespace().filter_map(|word| word.strip_prefix('@')) {
            let kind = match path.rsplit('.').next().unwrap_or_default().to_lowercase().as_str() {
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "gif" => "image/gif",
                "webp" => "image/webp",
                _ => continue,
            };
            let at = std::path::Path::new(&self.launch.cwd).join(path);
            match std::fs::metadata(&at).and_then(|m| if m.len() > MOST { Err(std::io::Error::other("too large to attach")) } else { std::fs::read(&at) }) {
                Ok(bytes) => {
                    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
                    out.push(json!({ "type": "image", "mimeType": kind, "data": data }));
                }
                Err(err) => self.transcript.note(theme::WARN, format!("{path}: {err}")),
            }
        }
        out
    }

    fn stop(&mut self) {
        if let Some(params) = self.about(json!({})) {
            self.stopping = true;
            self.client.notify("session/cancel", params);
        }
    }

    /// Hold the turn, or let a held one go.
    fn toggle_pause(&mut self) {
        if !self.busy() {
            return self.say("Nothing is running");
        }
        let method = if self.held.take().is_some() { turn::RESUME_METHOD } else { turn::PAUSE_METHOD };
        if let Some(params) = self.about(json!({})) {
            self.ask(method, params, Msg::Paused);
        }
    }

    fn set_mode(&mut self, id: &str) {
        self.modes["currentModeId"] = id.into();
        self.tell("session/set_mode", json!({ "modeId": id }));
    }

    fn set_option(&mut self, id: &str, value: Value) {
        if let Some(params) = self.about(json!({ "configId": id, "value": value })) {
            self.ask("session/set_config_option", params, Msg::Set);
        }
    }

    /* What the agent says. */

    pub fn event(&mut self, event: Event) {
        match event {
            Event::Update { session, update } => {
                if self.session.is_none() {
                    self.early.push((session, update));
                } else {
                    self.update(&session, &update);
                }
            }
            Event::Note { method, params } => {
                if self.session.is_some() && params.text("sessionId") == self.session.as_deref() {
                    self.note(&method, &params);
                }
            }
            Event::Ask(question) => {
                if let Some(call) = question.params["toolCall"].text("toolCallId") {
                    self.transcript.preview(call, &self.launch.cwd);
                }
                self.asks.push_back(Permission::new(question));
            }
            Event::Form(question) => self.forms.push_back(Form::new(question)),
        }
    }

    fn update(&mut self, session: &str, update: &Value) {
        if self.session.as_deref() != Some(session) {
            // A child's, or the last of a session that has been left.
            if self.transcript.children.contains_key(session) {
                self.transcript.fold(session, update);
            }
            return;
        }
        match update.text("sessionUpdate").unwrap_or_default() {
            "plan" => {
                let entry = |e: &Value| {
                    let field = |key: &str| super::text::clean(e.text(key).unwrap_or_default());
                    (field("content"), field("status"))
                };
                self.plan = update.list("entries").iter().map(entry).collect();
            }
            "usage_update" => {
                let figure = |key: &str| update[key].as_u64();
                self.used = figure("used").zip(figure("size"));
            }
            "current_mode_update" => self.modes["currentModeId"] = update["currentModeId"].clone(),
            "config_option_update" => self.options = update.list("configOptions").to_vec(),
            "available_commands_update" => {
                let command = |c: &Value| Command {
                    name: c.text("name").unwrap_or_default().into(),
                    about: c.text("description").unwrap_or_default().into(),
                    hint: c["input"].text("hint").map(String::from),
                };
                self.offered = update.list("availableCommands").iter().map(command).collect();
            }
            "session_info_update" => {
                if let Some(title) = update.text("title") {
                    self.title = Some(super::text::clean(title));
                }
                if let Some(air) = update.at(&["_meta", "jetbrains", "air"])
                    && let Some(goal) = air.get("goal")
                {
                    self.goal = Some(goal.clone()).filter(|goal| !goal.is_null());
                }
            }
            _ => self.transcript.fold(session, update),
        }
    }

    fn note(&mut self, method: &str, params: &Value) {
        match method {
            turn::PAUSED => {
                let failed = params.text("reason") == Some("error");
                self.held = (params.flag("paused") == Some(true)).then(|| Held {
                    failed,
                    message: super::text::clean(params.text("message").unwrap_or_default()),
                });
                if let Some(detail) = params.text("detail").filter(|_| failed) {
                    self.transcript.note(theme::BAD, clip(&super::text::clean(detail), 2_000));
                }
            }
            turn::RETRY => {
                self.retry = params["attempt"].as_u64().map(|attempt| Retry {
                    attempt,
                    of: params["of"].as_u64().unwrap_or(attempt),
                    until: Instant::now() + Duration::from_millis(params["delayMs"].as_u64().unwrap_or(0)),
                    message: super::text::clean(params.text("message").unwrap_or("the request failed")),
                });
            }
            background::NOTIFICATION => {
                self.jobs = params.list("jobs").to_vec();
                let jobs = self.job_choices();
                if let Some(picker) = self.picker.as_mut().filter(|p| p.of == Of::Jobs) {
                    picker.refresh(jobs);
                }
                // One ended with no turn to hear of it, so it is given one.
                if let Some(notice) = params.text("notice") {
                    if let Some(summary) = background::read_notice(notice) {
                        self.transcript.note(theme::INFO, summary);
                    }
                    self.prompt(notice);
                }
            }
            _ => {}
        }
    }

    pub fn message(&mut self, msg: Msg) {
        match msg {
            Msg::Opened(visit, _) | Msg::Ended(visit, _) if visit != self.visit => {}
            Msg::Opened(_, Ok((id, said))) => self.opened(id, &said),
            Msg::Opened(_, Err(why)) => {
                // What was asked for is not there; a new one is still a start.
                if !matches!(self.opening, Start::New) {
                    self.open_session(Start::New);
                }
                self.transcript.note(theme::BAD, why);
            }
            Msg::Ended(_, said) => self.ended(said),
            Msg::Set(Ok(said)) => self.options = said.list("configOptions").to_vec(),
            Msg::Compacted(Ok(said)) => {
                if said.flag("deferred") == Some(true) {
                    self.say("It will be compacted at the next step");
                }
            }
            Msg::Forked(Ok(said)) => {
                if let Some(id) = said.text("sessionId") {
                    self.open_session(Start::Resume(id.into()));
                    self.say("This is the copy");
                }
            }
            Msg::Moved(Ok(said)) if said["moved"] == true => {}
            Msg::Moved(Ok(_)) => self.say("No command is running"),
            Msg::Paused(Ok(said)) => {
                let paused = said.flag("paused") == Some(true);
                self.held = paused.then(|| Held { failed: false, message: String::new() });
            }
            Msg::Listed(Ok(said)) => self.list_sessions(&said),
            Msg::Set(Err(why)) | Msg::Compacted(Err(why)) | Msg::Forked(Err(why)) | Msg::Paused(Err(why)) | Msg::Moved(Err(why)) | Msg::Listed(Err(why)) => {
                self.transcript.note(theme::BAD, why);
            }
            Msg::Failed(why) if why.is_empty() => {}
            Msg::Failed(why) => self.transcript.note(theme::BAD, why),
            Msg::Files(files) => self.files = Some(files),
            Msg::Log(line) => {
                if self.log.len() == LOGGED {
                    self.log.pop_front();
                }
                self.log.push_back(line);
            }
        }
    }

    fn opened(&mut self, id: String, said: &Value) {
        self.session = Some(id);
        self.modes = said["modes"].clone();
        self.options = said.list("configOptions").to_vec();
        self.transcript.replaying = true;
        for (session, update) in std::mem::take(&mut self.early) {
            self.update(&session, &update);
        }
        self.transcript.stop();
        self.transcript.replaying = false;
        self.spoken = !self.transcript.is_empty();
        let sent: Vec<String> = self.transcript.sent().map(String::from).collect();
        sent.iter().for_each(|text| self.editor.remember(text));
        if let Some(mode) = self.launch.mode.take() {
            self.set_mode(&mode);
        }
        self.next();
    }

    fn ended(&mut self, said: Said) {
        self.waiting = self.waiting.saturating_sub(1);
        // A message that joined the turn is answered with it, in its words.
        if self.waiting > 0 {
            return;
        }
        self.transcript.stop();
        (self.held, self.retry, self.started) = (None, None, None);
        let stopped = std::mem::take(&mut self.stopping);
        self.asks.retain(|ask| !ask.question.gone());
        self.forms.retain(|form| !form.question.gone());
        match said.as_ref().map(|said| said.text("stopReason").unwrap_or_default()) {
            Err(why) => self.transcript.note(theme::BAD, super::text::clean(why)),
            Ok("cancelled") => self.transcript.note(theme::MUTED, "Stopped"),
            Ok("max_tokens") => self.transcript.note(theme::WARN, "The model reached its output limit before it had finished"),
            Ok("refusal") => self.transcript.note(theme::WARN, "The model refused to answer"),
            Ok(_) => {}
        }
        /* What was queued was meant for after a turn that worked. After one that
           was stopped or failed it goes back to whoever wrote it. */
        if (stopped || said.is_err()) && !self.queue.is_empty() {
            let mut back: Vec<String> = self.queue.drain(..).collect();
            back.extend((!self.editor.is_empty()).then(|| self.editor.text().to_string()));
            self.editor.set(back.join("\n"));
            return;
        }
        self.next();
    }

    fn next(&mut self) {
        if let Some(text) = self.queue.pop_front() {
            self.send(&text);
        }
    }

    /// Questions nobody waits for any more go with whoever asked them.
    pub fn sweep(&mut self) {
        self.asks.retain(|ask| !ask.question.gone());
        self.forms.retain(|form| !form.question.gone());
        if self.toast.as_ref().is_some_and(|(_, at)| at.elapsed() > Duration::from_secs(3)) {
            self.toast = None;
        }
    }

    /* Keys. */

    pub fn paste(&mut self, text: &str) {
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        match self.forms.front_mut() {
            Some(form) if self.asks.is_empty() => form.paste(&text),
            _ if self.asks.is_empty() && self.picker.is_none() => self.editor.insert(&text),
            _ => {}
        }
    }

    pub fn mouse(&mut self, mouse: MouseEvent) {
        match mouse.kind {
            MouseEventKind::ScrollUp => self.scroll += 3,
            MouseEventKind::ScrollDown => self.scroll = self.scroll.saturating_sub(3),
            _ => {}
        }
    }

    pub fn key(&mut self, key: KeyEvent, page: usize) {
        if key.kind == KeyEventKind::Release {
            return;
        }
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Char('c') if ctrl => self.interrupt(),
            KeyCode::Char('z') if ctrl => self.suspend = true,
            KeyCode::Char('o') if ctrl => self.open = !self.open,
            KeyCode::PageUp if self.picker.is_none() => self.scroll += page,
            KeyCode::PageDown if self.picker.is_none() => self.scroll = self.scroll.saturating_sub(page),
            _ if !self.asks.is_empty() => self.answer(key),
            _ if !self.forms.is_empty() => self.fill(key),
            _ if self.picker.is_some() => self.pick(key),
            _ => self.compose(key),
        }
    }

    /// The nearest thing there is to be called off; twice, with nothing left,
    /// it is the program.
    fn interrupt(&mut self) {
        if self.picker.take().is_some() {
            return;
        }
        if !self.editor.is_empty() && self.asks.is_empty() && self.forms.is_empty() {
            self.editor.take();
        } else if self.busy() && !self.stopping {
            self.stop();
        } else if self.leaving.is_some_and(|at| at.elapsed() < Duration::from_secs(2)) {
            self.quit = true;
        } else {
            self.leaving = Some(Instant::now());
            self.say("ctrl+c again to leave");
        }
    }

    fn answer(&mut self, key: KeyEvent) {
        let Some(option) = self.asks.front_mut().and_then(|ask| ask.key(key)) else { return };
        if let Some(ask) = self.asks.pop_front() {
            ask.question.answer(json!({ "outcome": { "outcome": "selected", "optionId": option } }));
        }
    }

    fn fill(&mut self, key: KeyEvent) {
        let Some(filled) = self.forms.front_mut().and_then(|form| form.key(key)) else { return };
        if let Some(form) = self.forms.pop_front() {
            form.question.answer(match filled {
                Filled::Accept(content) => json!({ "action": "accept", "content": content }),
                Filled::Decline => json!({ "action": "decline" }),
            });
        }
    }

    fn pick(&mut self, key: KeyEvent) {
        let Some(picker) = &mut self.picker else { return };
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let chosen = picker.chosen().cloned();
        match (key.code, chosen) {
            (KeyCode::Esc, _) => self.picker = None,
            (KeyCode::Char('d'), Some(chosen)) if ctrl && picker.of == Of::Sessions => {
                if picker.sure.as_ref() == Some(&chosen.id) {
                    picker.remove(&chosen.id);
                    picker.sure = None;
                    self.ask("session/delete", json!({ "sessionId": chosen.id }), |said| Msg::Failed(said.err().unwrap_or_default()));
                } else {
                    picker.sure = Some(chosen.id);
                }
            }
            (KeyCode::Char('x'), Some(chosen)) if ctrl && picker.of == Of::Sessions => {
                picker.remove(&chosen.id);
                self.ask("session/archive", json!({ "sessionId": chosen.id }), |said| Msg::Failed(said.err().unwrap_or_default()));
            }
            (KeyCode::Enter, Some(chosen)) => {
                let of = picker.of.clone();
                self.picker = None;
                self.picked(&of, &chosen);
            }
            _ => {
                picker.key(key);
            }
        }
    }

    fn picked(&mut self, of: &Of, chosen: &Choice) {
        match of {
            Of::Modes => self.set_mode(&chosen.id),
            Of::Values(option) => self.set_option(option, chosen.id.clone().into()),
            Of::Options => match self.options.iter().find(|o| o.text("id") == Some(&chosen.id)).map(|o| o["currentValue"].clone()) {
                Some(Value::Bool(on)) => self.set_option(&chosen.id, (!on).into()),
                _ => self.list_values(&chosen.id),
            },
            Of::Sessions if self.session.as_deref() == Some(&chosen.id) => {}
            Of::Sessions => self.open_session(Start::Resume(chosen.id.clone())),
            Of::Jobs => self.tell(background::KILL_METHOD, json!({ "jobId": chosen.id })),
        }
    }

    fn compose(&mut self, key: KeyEvent) {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let newline = key.modifiers.intersects(KeyModifiers::ALT | KeyModifiers::SHIFT);
        if let Some(found) = self.suggestions() {
            let last = found.choices.len() - 1;
            let at = self.suggested.min(last);
            match key.code {
                KeyCode::Up => return self.suggested = at.checked_sub(1).unwrap_or(last),
                KeyCode::Down => return self.suggested = if at == last { 0 } else { at + 1 },
                KeyCode::Esc => return self.dismissed = Some(self.editor.text().into()),
                KeyCode::Tab => return self.complete(&found, at),
                KeyCode::Enter if !newline => {
                    let choice = &found.choices[at];
                    // A command that takes nothing is run; the rest are written.
                    if !choice.on || self.editor.text() == choice.id {
                        self.editor.set(choice.id.clone());
                        return self.submit(false);
                    }
                    return self.complete(&found, at);
                }
                _ => {}
            }
        }
        match key.code {
            KeyCode::Enter if newline => self.editor.insert("\n"),
            KeyCode::Enter if self.editor.text().ends_with('\\') => {
                let text = self.editor.text().trim_end_matches('\\').to_string();
                self.editor.set(text + "\n");
            }
            KeyCode::Enter if self.editor.text().trim().is_empty() => self.go_on(),
            KeyCode::Enter => self.submit(false),
            KeyCode::Tab => self.submit(true),
            KeyCode::BackTab => self.next_mode(),
            KeyCode::Esc if self.busy() => self.stop(),
            KeyCode::Esc => self.scroll = 0,
            KeyCode::Char('d') if ctrl && self.editor.is_empty() => self.quit = true,
            KeyCode::Char('p') if ctrl => self.toggle_pause(),
            KeyCode::Up if self.editor.is_empty() && !self.queue.is_empty() => {
                let last = self.queue.pop_back().unwrap_or_default();
                self.editor.set(last);
            }
            _ => {
                self.editor.key(key);
                self.suggested = 0;
            }
        }
    }

    /// Enter with nothing written lets go of whatever is standing still.
    fn go_on(&mut self) {
        if self.held.is_some() {
            self.toggle_pause();
        } else if self.retry.is_some() {
            self.tell(turn::RETRY_NOW_METHOD, json!({}));
        }
    }

    fn next_mode(&mut self) {
        let modes = self.modes.list("availableModes");
        let at = modes.iter().position(|m| m.text("id") == Some(self.mode().0)).unwrap_or(0);
        if let Some(id) = modes.get((at + 1) % modes.len().max(1)).and_then(|m| m.text("id")).map(String::from) {
            self.set_mode(&id);
        }
    }

    fn submit(&mut self, later: bool) {
        let text = self.editor.text().trim().to_string();
        if text.is_empty() {
            return;
        }
        self.suggested = 0;
        // Not remembered: going back up through what was said, a `/` opens its list.
        if self.command(&text) {
            return self.editor.set("");
        }
        self.editor.take();
        if later && self.busy() { self.queue.push_back(text) } else { self.send(&text) }
    }

    /* Commands. */

    pub fn commands(&self) -> impl Iterator<Item = (&str, &str, Option<&str>)> {
        let offered = self.offered.iter().map(|c| (c.name.as_str(), c.about.as_str(), c.hint.as_deref()));
        COMMANDS.into_iter().chain(offered.filter(|(name, ..)| !COMMANDS.iter().any(|(own, ..)| own == name)))
    }

    /// Run one of the screen's own. The agent's are prompts like any other.
    fn command(&mut self, text: &str) -> bool {
        let Some(line) = text.strip_prefix('/') else { return false };
        let (name, rest) = line.split_once(char::is_whitespace).map_or((line, ""), |(name, rest)| (name, rest.trim()));
        match name {
            "help" => self.transcript.note(theme::MUTED, HELP),
            "new" | "clear" => self.open_session(Start::New),
            "resume" | "sessions" => {
                self.ask("session/list", json!({ "cwd": self.launch.cwd }), Msg::Listed);
            }
            "fork" if self.busy() => self.say("Not while a turn is running"),
            "fork" => {
                if let Some(params) = self.about(json!({ "cwd": self.launch.cwd, "mcpServers": [] })) {
                    self.ask("session/fork", params, Msg::Forked);
                }
            }
            "model" | "effort" if rest.is_empty() => self.list_values(name),
            "model" | "effort" => self.set_option(name, rest.into()),
            "mode" => {
                let mode = |m: &Value| Choice {
                    id: m.text("id").unwrap_or_default().into(),
                    label: m.text("name").unwrap_or_default().into(),
                    detail: m.text("description").unwrap_or_default().into(),
                    on: m.text("id") == self.modes.text("currentModeId"),
                };
                let modes = self.modes.list("availableModes").iter().map(mode).collect();
                self.picker = Some(Picker::new(Of::Modes, "What runs without asking", "enter: use it · esc: leave it", modes));
            }
            "settings" | "config" => self.list_options(),
            "compact" => {
                if let Some(params) = self.about(json!({})) {
                    self.ask(compaction::METHOD, params, Msg::Compacted);
                }
            }
            "pause" => self.toggle_pause(),
            "retry" if self.retry.is_none() && self.held.is_none() => self.say("Nothing is waiting"),
            "retry" => self.go_on(),
            "background" => {
                if let Some(params) = self.about(json!({})) {
                    self.ask(background::MOVE_METHOD, params, Msg::Moved);
                }
            }
            "jobs" => self.list_jobs(),
            "details" => self.open = !self.open,
            "copy" => match self.transcript.last_answer().map(String::from) {
                Some(answer) => {
                    self.copy = Some(answer);
                    self.say("Copied");
                }
                None => self.say("Nothing to copy yet"),
            },
            "log" => {
                let log = self.log.iter().map(String::as_str).collect::<Vec<_>>().join("\n");
                self.transcript.note(theme::MUTED, if log.is_empty() { "Nothing has been logged".into() } else { super::text::clean(&log) });
            }
            "quit" | "exit" => self.quit = true,
            _ => return false,
        }
        self.scroll = 0;
        true
    }

    fn list_values(&mut self, id: &str) {
        let Some(option) = self.options.iter().find(|o| o.text("id") == Some(id)) else {
            return self.say("There is no such setting here");
        };
        let choice = |o: &Value| Choice {
            id: o.text("value").unwrap_or_default().into(),
            label: o.text("name").unwrap_or_default().into(),
            detail: o.text("description").unwrap_or_default().into(),
            on: o.get("value") == option.get("currentValue"),
        };
        let choices = option.list("options").iter().map(choice).collect();
        self.picker = Some(Picker::new(
            Of::Values(id.into()), option.text("name").unwrap_or(id), "type to narrow · enter: use it · esc: leave it", choices,
        ));
    }

    fn list_options(&mut self) {
        let choice = |o: &Value| {
            let id = o.text("id").unwrap_or_default();
            let now = match &o["currentValue"] {
                Value::Bool(on) => if *on { "on" } else { "off" }.to_string(),
                _ => self.option(id).map(|(_, name)| name.to_string()).unwrap_or_default(),
            };
            let about = o.text("description").map(|d| format!(" - {d}")).unwrap_or_default();
            Choice { id: id.into(), label: o.text("name").unwrap_or(id).into(), detail: format!("{now}{about}"), on: false }
        };
        let choices = self.options.iter().map(choice).collect();
        self.picker = Some(Picker::new(Of::Options, "Settings", "enter: change it · esc: leave", choices));
    }

    fn job_choices(&self) -> Vec<Choice> {
        let choice = |job: &Value| Choice {
            id: job.text("id").unwrap_or_default().into(),
            label: job.text("description").or(job.text("command")).unwrap_or_default().into(),
            detail: job.text("tail").and_then(|t| t.lines().last()).unwrap_or_default().into(),
            on: false,
        };
        self.jobs.iter().map(choice).collect()
    }

    fn list_jobs(&mut self) {
        let choices = self.job_choices();
        self.picker = Some(Picker::new(Of::Jobs, "Running in the background", "enter: stop it · esc: leave it", choices));
    }

    fn list_sessions(&mut self, said: &Value) {
        let choice = |s: &Value| Choice {
            id: s.text("sessionId").unwrap_or_default().into(),
            label: s.text("title").filter(|t| !t.is_empty()).unwrap_or("Untitled").into(),
            detail: s.text("updatedAt").map(ago).unwrap_or_default(),
            on: s.text("sessionId") == self.session.as_deref(),
        };
        let choices = said.list("sessions").iter().map(choice).collect();
        self.picker = Some(Picker::new(
            Of::Sessions, "Sessions in this directory", "enter: open · ctrl+x: archive · ctrl+d: delete · esc: leave", choices,
        ));
    }

    /* Suggestions, under a `/` that starts the line and an `@` that starts a word. */

    pub fn suggestions(&mut self) -> Option<Suggestions> {
        if self.dismissed.as_deref() == Some(self.editor.text()) || !self.asks.is_empty() {
            return None;
        }
        let (from, word) = self.editor.word();
        let choices: Vec<Choice> = if let Some(typed) = word.strip_prefix('/').filter(|_| from == 0) {
            let typed = typed.to_lowercase();
            let mut found: Vec<_> = self.commands().filter(|(name, ..)| name.to_lowercase().contains(&typed)).collect();
            found.sort_by_key(|(name, ..)| (*name != typed, !name.to_lowercase().starts_with(&typed)));
            let choice = |(name, about, hint): (&str, &str, Option<&str>)| Choice {
                id: format!("/{name}"),
                label: format!("/{name}{}", hint.map(|h| format!(" {h}")).unwrap_or_default()),
                detail: about.into(),
                // Takes something more, which has to be written first. Ours do not insist.
                on: hint.is_some() && !COMMANDS.iter().any(|(own, ..)| *own == name),
            };
            found.into_iter().map(choice).collect()
        } else {
            let typed = word.strip_prefix('@')?.to_lowercase();
            let Some(files) = &self.files else {
                self.find_files();
                return None;
            };
            let name = |path: &str| path.rsplit('/').next().unwrap_or(path).to_lowercase();
            let mut found: Vec<&String> = files.iter().filter(|f| f.to_lowercase().contains(&typed)).collect();
            found.sort_by_key(|f| (!name(f).starts_with(&typed), !name(f).contains(&typed), f.len()));
            let choice = |f: &String| Choice { id: format!("@{f} "), label: f.clone(), on: true, ..Choice::default() };
            found.into_iter().take(SUGGESTED).map(choice).collect()
        };
        (!choices.is_empty()).then_some(Suggestions { from, choices })
    }

    fn complete(&mut self, found: &Suggestions, at: usize) {
        let choice = &found.choices[at];
        let gap = if choice.id.starts_with('/') && choice.label != choice.id { " " } else { "" };
        self.editor.replace(found.from, &format!("{}{gap}", choice.id));
        self.suggested = 0;
    }

    fn find_files(&mut self) {
        // Said to be known while they are looked for, so it is done once.
        self.files = Some(Vec::new());
        let (tx, cwd) = (self.tx.clone(), self.launch.cwd.clone());
        tokio::task::spawn_blocking(move || {
            let _ = tx.send(Msg::Files(files_in(&cwd)));
        });
    }
}

/// The project's files: git's list where there is one, without what it ignores.
fn files_in(cwd: &str) -> Vec<String> {
    const MOST: usize = 50_000;
    let git = std::process::Command::new("git").args(["ls-files", "-co", "--exclude-standard"]).current_dir(cwd).output();
    if let Ok(git) = git
        && git.status.success()
    {
        return String::from_utf8_lossy(&git.stdout).lines().take(MOST).map(String::from).collect();
    }
    let root = std::path::Path::new(cwd);
    let (mut out, mut dirs) = (Vec::new(), VecDeque::from([root.to_path_buf()]));
    while let Some(dir) = dirs.pop_front() {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else { continue };
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                continue;
            }
            if kind.is_dir() {
                dirs.push_back(entry.path());
            } else if let Ok(path) = entry.path().strip_prefix(root) {
                out.push(path.display().to_string());
            }
            if out.len() >= MOST / 10 {
                return out;
            }
        }
    }
    out
}

/// How long since an ISO time.
fn ago(time: &str) -> String {
    let Ok(then) = chrono::DateTime::parse_from_rfc3339(time) else { return String::new() };
    let minutes = (chrono::Utc::now().timestamp() - then.timestamp()).max(0) / 60;
    match minutes {
        0 => "just now".into(),
        m if m < 60 => format!("{m}m ago"),
        m if m < 60 * 24 => format!("{}h ago", m / 60),
        m => format!("{}d ago", m / 60 / 24),
    }
}
