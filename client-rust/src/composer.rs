//! The box the reader writes in: text, files, the queue above it, and the settings under it.

use crate::theme::px;
use crate::{
    dock,
    float::{From, Item},
    fold,
    i,
    live::LiveHandle,
    net,
    platform::{self, new_id, now_ms},
    prefs::{self, Align, Corner, Density, Elevation, SendLabel},
    route::Route,
    store::{Tone, store},
    theme::{Colors, colors},
    ui::{self, Dim, Glyph, Look, button, chip, col, icon, key, row, shadow_card},
    wire::{AttachmentRef, QueuedMessage, Session, read},
};
use gpui_kit::{
    component::input::{self, InputEvent, Textarea, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};

pub mod activity;
mod queue;
mod readings;
pub mod run;

struct File {
    row: AttachmentRef,
    /// None while it uploads.
    done: Option<Result<(), String>>,
    /// What it looks like, if it is a picture.
    view: Option<std::sync::Arc<Image>>,
}

#[derive(Clone, PartialEq)]
struct Suggestion {
    glyph: Glyph,
    label: String,
    detail: String,
    insert: String,
}

/// The word being completed: where it starts, and what is typed of it.
#[derive(Clone, Debug, PartialEq)]
struct Trigger {
    sign: char,
    start: usize,
    needle: String,
}

/// `/` opens a message with a command; `@` names a file anywhere a word can start.
fn trigger(text: &str, cursor: usize) -> Option<Trigger> {
    let before = text.get(..cursor)?;
    let start = before.rfind(|c: char| c.is_whitespace()).map_or(0, |at| at + before[at..].chars().next().map_or(1, char::len_utf8));
    let word = &before[start..];
    let sign = word.chars().next()?;
    let fits = match sign {
        '/' => start == 0 && !word[1..].contains('/'),
        '@' => true,
        '!' => start == 0,
        _ => false,
    };
    fits.then(|| Trigger { sign, start, needle: word[1..].to_string() })
}

pub struct Composer {
    id: String,
    live: LiveHandle,
    pub input: Entity<TextareaState>,
    files: Vec<File>,
    trigger: Option<Trigger>,
    found: Vec<Suggestion>,
    selected: usize,
    dismissed: Option<Trigger>,
    search: Option<Task<()>>,
    /// Walking back through what was sent: how far, and what was being written.
    history: Option<(usize, String)>,
    warmed: bool,
    sending: bool,
    /// A rewrite of the draft is on its way.
    sharpening: bool,
    voice: Voice,
    /// How a completion model would finish the sentence, and the question that is out for it.
    ending: Option<String>,
    asking: Option<Task<()>>,
    glider: crate::motion::Glider,
    config: crate::config::Config,
    /// Whether the caret is in the box, for a paste that has to be answered at once.
    typing: std::rc::Rc<std::cell::Cell<bool>>,
    #[cfg(target_family = "wasm")]
    _pasting: crate::web::Pasting,
    /// How wide the box is, which decides what the settings line has room to say.
    room: std::rc::Rc<std::cell::Cell<f32>>,
    /// The same for the part of its row that says where the thread works and who answers.
    slot: std::rc::Rc<std::cell::Cell<f32>>,
    /// The box is opened, for a long message.
    opened: bool,
    /// What waits is being taken now.
    applying: Option<Task<()>>,
    /// Redraws the seconds left before the server takes it by itself.
    counting: Option<Task<()>>,
    queue: queue::Queue,
    /// The docks on its top edge that are open.
    docks: std::collections::HashSet<String>,
}

/// The prompts that were sent from anywhere, newest first.
const SENT: &str = "/api/composer-history?limit=100";

/// A folder of the library, to take a file from.
fn kept_files(menu: crate::float::Menu, folder: Option<String>, to: &Entity<Composer>, cx: &App) -> crate::float::Menu {
    use crate::library::shelf::Record;
    let path = format!("/api/files?parent={}", folder.as_deref().map_or_else(|| "root".into(), net::encode));
    let Some(answer) = crate::pages::fetch(&path, cx) else { return menu.note(None, "Reading the library...") };
    let rows: Vec<Record> = answer.as_array().or(answer["files"].as_array()).or(answer["items"].as_array()).into_iter().flatten().map(Record::read).collect();
    if rows.is_empty() {
        return menu.note(None, if folder.is_none() { "Nothing in the library yet." } else { "This folder is empty." });
    }
    rows.into_iter().fold(menu.search("Find a file"), |menu, r| {
        let to = to.clone();
        if r.folder {
            return menu.page(Item::new(r.name.clone()).known_as(r.id.clone()).glyph(i!("folder")), move |menu, _, cx| kept_files(menu, Some(r.id.clone()), &to, cx));
        }
        menu.item(Item::new(r.name.clone()).known_as(r.id.clone()).glyph(i!("file")).value(ui::bytes(r.size.max(0) as u64)).on_click(move |_, _, cx| to.update(cx, |this, cx| this.attach_kept(r.clone(), cx))))
    })
}

/// What was sent before, to send again or go on from.
fn earlier(menu: crate::float::Menu, to: &Entity<Composer>, cx: &App) -> crate::float::Menu {
    let rows = crate::pages::fetch(SENT, cx).and_then(|v| v["items"].as_array().cloned()).unwrap_or_default();
    let menu = rows.into_iter().enumerate().filter_map(|(n, r)| Some((n, r["text"].as_str()?.to_string(), r["createdAt"].as_i64().or(r["at"].as_i64())))).fold(menu.width(340.).search("Find a prompt"), |menu, (n, text, at)| {
        let to = to.clone();
        menu.item(Item::new(crate::tools::first_line(&text)).known_as(n.to_string()).find(text.clone()).when_some(at, |i, at| i.value(ui::time::age(at))).on_click(move |_, window, cx| to.update(cx, |this, cx| this.set_text(&text, window, cx))))
    });
    menu.separator().item(Item::new("Clear history").glyph(i!("trash")).danger().on_click(|_, window, cx| {
        crate::sidebar::confirm("Clear every earlier prompt?", "They are kept on the server, so they go from every device. The conversations stay as they are.", "Clear", window, cx, |_, cx| {
            store(cx).update(cx, |s, cx| s.write("DELETE", "/api/composer-history", None, &["/api/composer-history"], "Couldn't clear the history", cx))
        })
    }))
}

/// Where a voice note is.
#[derive(Clone, Copy, PartialEq)]
enum Voice {
    Off,
    /// Listening, since when.
    On(i64),
    /// Being turned into words.
    Reading,
}

/// Words for a thread whose box is not open yet: it will have them when it is.
pub fn keep_draft(id: &str, text: &str) {
    platform::storage_set(&draft_key(id), Some(text));
}

fn draft_key(id: &str) -> String {
    format!("daedalus.draft.{id}")
}

impl Composer {
    pub fn new(id: String, live: LiveHandle, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let saved = platform::storage_get(&draft_key(&id)).unwrap_or_default();
        let sends = prefs::get(cx).enter_sends;
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(1, 9).submit_on_enter(sends).placeholder("Message the agent...").default_value(saved.clone()));
        // Words brought back are there to go on with, so the caret stands after them.
        input.update(cx, |input, cx| input.set_selected_range(saved.len()..saved.len(), cx));
        cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::Change => this.changed(cx),
            InputEvent::PressEnter { secondary, shift } => {
                if *secondary || (!shift && prefs::get(cx).enter_sends) {
                    this.send(*secondary, window, cx);
                }
            }
            InputEvent::Focus | InputEvent::Blur => {
                this.typing.set(matches!(event, InputEvent::Focus));
                cx.notify();
            }
        })
        .detach();
        cx.observe(&live, |_, _, cx| cx.notify()).detach();
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        input.update(cx, |input, cx| input.focus(window, cx));
        let config = crate::config::Config::new(id.clone(), live.clone());
        let typing = std::rc::Rc::new(std::cell::Cell::new(false));
        #[cfg(target_family = "wasm")]
        let _pasting = {
            use futures::StreamExt as _;
            let here = typing.clone();
            let (pasting, mut files) = crate::web::pasting(move || here.get());
            cx.spawn(async move |this, cx| {
                while let Some((name, mime, bytes)) = files.next().await {
                    let _ = this.update(cx, |this, cx| match bytes {
                        Some(bytes) => this.attach(pasted_name(&name, &mime), mime, bytes, cx),
                        None => store(cx).update(cx, |s, cx| s.toast(Tone::Error, &format!("Couldn't read {name}"), "A folder can't be attached.", cx)),
                    });
                }
            })
            .detach();
            pasting
        };
        Self { typing, #[cfg(target_family = "wasm")] _pasting, config, room: std::rc::Rc::new(std::cell::Cell::new(f32::MAX)), slot: std::rc::Rc::new(std::cell::Cell::new(400.)), opened: false, applying: None, counting: None, queue: Default::default(), docks: Default::default(), id, live, input, files: Vec::new(), trigger: None, found: Vec::new(), selected: 0, dismissed: None, search: None, history: None, warmed: false, sending: false, sharpening: false, voice: Voice::Off, ending: None, asking: None, glider: Default::default() }
    }

    pub fn focus(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.input.update(cx, |input, cx| input.focus(window, cx));
    }

    pub fn text(&self, cx: &App) -> String {
        self.input.read(cx).value().to_string()
    }

    pub fn is_empty(&self, cx: &App) -> bool {
        self.input.read(cx).value().trim().is_empty()
    }

    pub fn set_text(&mut self, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        let text = text.to_string();
        self.input.update(cx, |input, cx| {
            input.set_value(text.clone(), window, cx);
            input.set_selected_range(text.len()..text.len(), cx);
            input.focus(window, cx);
        });
        self.remember(cx);
    }

    fn remember(&self, cx: &App) {
        let text = self.text(cx);
        platform::storage_set(&draft_key(&self.id), Some(text.as_str()).filter(|t| !t.is_empty()));
    }

    fn session(&self, cx: &App) -> Option<Session> {
        store(cx).read(cx).session(&self.id).cloned()
    }

    /// Ask how the sentence ends, once the typing has stopped for a moment. Only where a
    /// completion model has been set up, and only with the caret at the end of the words.
    fn foretell(&mut self, cx: &mut Context<Self>) {
        self.ending = None;
        self.asking = None;
        let text = self.text(cx);
        let ready = self.trigger.is_none() && text.trim().chars().count() > 3 && self.input.read(cx).cursor() == text.len();
        if !ready || crate::pages::fetch("/api/fim", cx).is_none_or(|a| a["default"].is_null()) {
            return;
        }
        let from = text.char_indices().rev().nth(1_999).map_or(0, |(at, _)| at);
        let prompt = text[from..].to_string();
        self.asking = Some(cx.spawn(async move |this, cx| {
            platform::sleep(350, cx).await;
            let call = cx.update(|cx| store(cx).update(cx, |s, cx| s.call("POST", "/api/fim", Some(json!({"prompt": prompt, "maxTokens": 24})), cx)));
            // A guess nobody asked for: a model that fails here says nothing.
            let Ok(answer) = call.await else { return };
            let _ = this.update(cx, |this, cx| {
                let line = answer["text"].as_str().unwrap_or_default().lines().next().unwrap_or_default().to_string();
                if !line.trim().is_empty() && this.text(cx) == text {
                    this.ending = Some(line);
                    cx.notify();
                }
            });
        }));
    }

    fn finish(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(ending) = self.ending.take() else { return false };
        let text = self.text(cx);
        self.set_text(&format!("{text}{ending}"), window, cx);
        cx.notify();
        true
    }

    fn changed(&mut self, cx: &mut Context<Self>) {
        self.remember(cx);
        self.warm(cx);
        let text = self.text(cx);
        let cursor = self.input.read(cx).cursor();
        let next = trigger(&text, cursor).filter(|t| self.dismissed.as_ref().is_none_or(|d| (d.sign, d.start) != (t.sign, t.start)));
        if trigger(&text, cursor).is_none() {
            self.dismissed = None;
        }
        if next != self.trigger {
            self.trigger = next;
            self.selected = 0;
            self.complete(cx);
        }
        self.foretell(cx);
        cx.notify();
    }

    /// Boot the agent while the first message is being typed. The server keeps it only if the
    /// spawn it would have done is the same one.
    fn warm(&mut self, cx: &mut Context<Self>) {
        let shared = store(cx);
        let Some(s) = self.session(cx).filter(|s| s.draft && !self.warmed && shared.read(cx).has("draftPrewarm")) else { return };
        self.warmed = true;
        let mut body = json!({"id": s.id, "profileId": s.profile_id, "projectId": s.project_id});
        // The route takes a word or no field at all; null is refused.
        for (key, value) in [("agentId", &s.agent_id), ("model", &s.model), ("effort", &s.effort)] {
            if !value.is_empty() {
                body[key] = json!(value);
            }
        }
        // A hint: a refusal costs nothing but the head start.
        let call = shared.update(cx, |store, cx| store.call("POST", "/api/prewarm", Some(body), cx));
        cx.spawn(async move |_, _| {
            if let Err(error) = call.await {
                log::debug!("prewarm was refused: {error}");
            }
        })
        .detach();
    }

    fn complete(&mut self, cx: &mut Context<Self>) {
        self.search = None;
        let Some(trigger) = self.trigger.clone() else {
            self.found.clear();
            return;
        };
        let needle = trigger.needle.to_lowercase();
        if trigger.sign == '/' {
            let commands = &self.live.read(cx).data.commands;
            let mut found: Vec<Suggestion> = commands
                .iter()
                .filter(|c| c.name.to_lowercase().contains(&needle))
                .map(|c| Suggestion { glyph: i!("slash"), label: c.name.clone(), detail: c.description.clone(), insert: format!("/{} ", c.name) })
                .collect();
            found.sort_by_key(|s| !s.label.to_lowercase().starts_with(&needle));
            found.truncate(40);
            self.found = found;
            return;
        }
        let Some(project) = self.session(cx).map(|s| s.project_id) else { return };
        if trigger.sign == '!' {
            self.found = self.lines(&project, &needle, cx);
            return;
        }
        let path = format!("/api/projects/{project}/files/search?q={}&limit=20", net::encode(&trigger.needle));
        let call = store(cx).update(cx, |store, cx| store.call("GET", &path, None, cx));
        self.search = Some(cx.spawn(async move |this, cx| {
            let Ok(answer) = call.await else { return };
            let _ = this.update(cx, |this, cx| {
                this.found = answer["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|e| {
                        let path = e["path"].as_str()?;
                        let dir = e["type"] == "directory" || e["type"] == "dir";
                        Some(Suggestion { glyph: if dir { i!("folder") } else { i!("file-text") }, label: e["name"].as_str().unwrap_or(path).into(), detail: path.into(), insert: format!("@{path} ") })
                    })
                    .collect();
                cx.notify();
            });
        }));
    }

    /// Lines this project runs: the commands saved for it, what its manifests declare, what was run before.
    fn lines(&self, project: &str, needle: &str, cx: &App) -> Vec<Suggestion> {
        let ask = |what: &str| crate::pages::fetch(&format!("/api/projects/{project}/{what}"), cx).and_then(|v| v.as_array().cloned()).unwrap_or_default();
        let mut found: Vec<Suggestion> = Vec::new();
        for (what, glyph) in [("helpers", i!("play")), ("scripts", i!("file-code")), ("shell-history", i!("clock"))] {
            for row in ask(what) {
                let Some(line) = row["command"].as_str().or(row["line"].as_str()).or(row.as_str()) else { continue };
                let label = row["name"].as_str().unwrap_or(line);
                let hit = label.to_lowercase().contains(needle) || line.to_lowercase().contains(needle);
                if hit && !found.iter().any(|f| f.insert[1..] == *line) {
                    found.push(Suggestion { glyph, label: label.into(), detail: if label == line { String::new() } else { line.into() }, insert: format!("!{line}") });
                }
            }
        }
        found.truncate(30);
        found
    }

    /// Run a line in the project's folder. The transcript draws it; a draft gets its output to write about.
    fn shell(&mut self, line: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(s) = self.session(cx) else { return };
        self.set_text("", window, cx);
        let (path, body) = if s.draft { ("/api/shell".to_string(), json!({"command": line, "projectId": s.project_id})) } else { (format!("/api/sessions/{}/shell", s.id), json!({"command": line, "shellId": new_id()})) };
        let call = store(cx).update(cx, |st, cx| st.call("POST", &path, Some(body), cx));
        cx.spawn_in(window, async move |this, cx| {
            let result = call.await;
            let _ = this.update_in(cx, |this, window, cx| match result {
                Ok(answer) if s.draft => {
                    let output = answer["output"].as_str().unwrap_or_default().trim_end();
                    let before = this.text(cx);
                    this.set_text(&format!("{before}\n```\n$ {line}\n{output}\n```\n").trim_start().to_string(), window, cx);
                }
                // With no socket open the row is only in the journal, so it is read from there.
                Ok(_) => this.live.update(cx, |live, cx| if !live.connected() { live.reread(cx) }),
                Err(error) => {
                    if this.is_empty(cx) {
                        this.set_text(&format!("!{line}"), window, cx);
                    }
                    store(cx).update(cx, |s, cx| s.failed("Couldn't run that", &error, cx));
                }
            });
        })
        .detach();
    }

    fn suggesting(&self) -> bool {
        self.trigger.is_some() && !self.found.is_empty()
    }

    fn accept(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(trigger), Some(found)) = (self.trigger.take(), self.found.get(index).cloned()) else { return };
        self.found.clear();
        let text = self.text(cx);
        let end = trigger.start + 1 + trigger.needle.len();
        let next = format!("{}{}{}", &text[..trigger.start], found.insert, text.get(end..).unwrap_or(""));
        let at = trigger.start + found.insert.len();
        self.input.update(cx, |input, cx| {
            input.set_value(next, window, cx);
            input.set_selected_range(at..at, cx);
        });
        self.remember(cx);
        cx.notify();
    }

    fn walk(&mut self, back: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let sent: Vec<String> = self
            .live
            .read(cx)
            .data
            .items
            .iter()
            .rev()
            .filter_map(|i| match &i.kind {
                fold::Kind::Text { role: fold::Role::User, text, .. } if !text.is_empty() => Some(text.clone()),
                _ => None,
            })
            .collect();
        // Past this thread's own, the prompts sent from anywhere.
        let mut sent = sent;
        let elsewhere = crate::pages::fetch(SENT, cx);
        for entry in elsewhere.iter().flat_map(|v| v["items"].as_array().cloned().unwrap_or_default()) {
            if let Some(text) = entry["text"].as_str().filter(|t| !sent.iter().any(|s| s == t)) {
                sent.push(text.to_string());
            }
        }
        let cursor = self.input.read(cx).cursor();
        let next = match (&self.history, back) {
            // Up leaves the text only from its very start, so it still moves between lines.
            (None, true) if cursor == 0 && !sent.is_empty() => Some(0),
            (Some((n, _)), true) => Some((n + 1).min(sent.len().saturating_sub(1))),
            (Some((0, _)), false) => None,
            (Some((n, _)), false) => Some(n - 1),
            _ => return false,
        };
        let written = self.history.take().map_or_else(|| self.text(cx), |(_, w)| w);
        let text = next.and_then(|n| sent.get(n).cloned()).unwrap_or_else(|| written.clone());
        self.set_text(&text, window, cx);
        self.history = next.map(|n| (n, written));
        true
    }

    fn send(&mut self, other: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.suggesting() {
            return self.accept(self.selected, window, cx);
        }
        let text = self.text(cx).trim().to_string();
        let ready = self.files.iter().all(|f| matches!(f.done, Some(Ok(()))));
        if (text.is_empty() && self.files.is_empty()) || !ready || self.sending {
            return;
        }
        if let Some(line) = text.strip_prefix('!').map(str::trim).filter(|l| !l.is_empty() && self.files.is_empty()) {
            return self.shell(line.to_string(), window, cx);
        }
        let files: Vec<AttachmentRef> = self.files.drain(..).map(|f| f.row).collect();
        // The other key does the other thing: queue where Send steers, steer where it queues.
        let steer = prefs::get(cx).busy_steers != other;
        crate::motion::takeoff(("words", &self.id), &text, None);
        self.set_text("", window, cx);
        self.history = None;
        self.opened = false;
        let running = self.live.read(cx).data.turn_active;
        self.sending = self.session(cx).is_some_and(|s| s.draft);
        let id = self.id.clone();
        let sent = store(cx).update(cx, |store, cx| store.send(&id, text.clone(), files.clone(), running && steer, cx));
        cx.spawn_in(window, async move |this, cx| {
            let result = sent.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.sending = false;
                if let Err(error) = result {
                    // The words go back where they were written, unless new ones took the place.
                    if this.is_empty(cx) {
                        this.set_text(&text, window, cx);
                        this.files = files.into_iter().map(|row| File { row, done: Some(Ok(())), view: None }).collect();
                    }
                    store(cx).update(cx, |s, cx| s.failed("Couldn't send the message", &error, cx));
                } else if !text.is_empty() {
                    // Kept with every other prompt, for Up and for "Earlier prompt". A hint: the message has left.
                    let title = this.session(cx).map(|s| s.title).unwrap_or_default();
                    let call = store(cx).update(cx, |s, cx| s.call("POST", "/api/composer-history", Some(json!({"text": text, "sessionId": this.id, "threadTitle": title})), cx));
                    cx.spawn(async move |_, cx| {
                        if let Err(error) = call.await {
                            return log::debug!("the prompt was not kept: {error}");
                        }
                        cx.update(|cx| store(cx).update(cx, |s, cx| s.invalidate(&["/api/composer-history"], cx)));
                    })
                    .detach();
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn stop(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let reclaim = self.is_empty(cx);
        let stopped = self.live.update(cx, |live, cx| live.stop(reclaim, cx));
        cx.spawn_in(window, async move |this, cx| {
            if let Some(text) = stopped.await {
                let _ = this.update_in(cx, |this, window, cx| this.set_text(&text, window, cx));
            }
        })
        .detach();
    }

    fn escape(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.suggesting() {
            self.dismissed = self.trigger.take();
            self.found.clear();
            cx.notify();
        } else if self.ending.take().is_some() {
            cx.notify();
        } else if self.live.read(cx).data.turn_active {
            self.stop(window, cx);
        }
    }

    pub fn attach(&mut self, name: String, mime: String, bytes: Vec<u8>, cx: &mut Context<Self>) {
        let Some(server) = store(cx).read(cx).server().cloned() else { return };
        let row = AttachmentRef { id: new_id(), name: name.clone(), mime_type: mime.clone(), size: bytes.len() as u64 };
        let id = row.id.clone();
        let view = mime.starts_with("image/").then(|| ui::image_of(&mime, bytes.clone())).flatten();
        self.files.push(File { row, done: None, view });
        self.arrives(id.clone(), async move { net::upload(&server, id, name, mime, bytes).await }, cx);
        cx.notify();
    }

    fn paste(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(item) = cx.read_from_clipboard() {
            if self.take(&item, cx) {
                cx.stop_propagation();
            }
            return;
        }
        if !platform::IS_WEB {
            return;
        }
        // From the menu: a browser has to be asked, and it may ask the reader. The key does not come here.
        cx.stop_propagation();
        let read = cx.read_from_clipboard_async();
        cx.spawn_in(window, async move |this, cx| {
            let result = read.await;
            let _ = this.update_in(cx, |this, window, cx| match result {
                Ok(Some(item)) => {
                    if !this.take(&item, cx)
                        && let Some(words) = item.text()
                    {
                        this.input.update(cx, |input, cx| input.replace(words, window, cx));
                    }
                }
                Ok(None) => {}
                Err(_) => store(cx).update(cx, |s, cx| s.toast(Tone::Error, "The browser did not allow reading the clipboard", "", cx)),
            });
        })
        .detach();
    }

    /// Attach the pictures and files that were copied. Whether there were any: if so, the words that came
    /// with them are a picture's caption or a file's path, and not what was meant.
    fn take(&mut self, item: &ClipboardItem, cx: &mut Context<Self>) -> bool {
        let mut took = false;
        for entry in item.entries() {
            match entry {
                ClipboardEntry::Image(image) => {
                    let mime = image.format().mime_type().to_string();
                    self.attach(pasted_name("", &mime), mime, image.bytes().to_vec(), cx);
                }
                ClipboardEntry::ExternalPaths(paths) if !paths.paths().is_empty() => self.take_paths(paths.paths(), cx),
                _ => continue,
            }
            took = true;
        }
        took
    }

    #[cfg(not(target_family = "wasm"))]
    fn take_paths(&mut self, paths: &[std::path::PathBuf], cx: &mut Context<Self>) {
        for path in paths {
            let name = path.file_name().map_or_else(|| "file".into(), |n| n.to_string_lossy().into_owned());
            match std::fs::read(path) {
                Ok(bytes) => self.attach(name.clone(), mime_of(&name).into(), bytes, cx),
                Err(error) => store(cx).update(cx, |s, cx| s.toast(Tone::Error, &format!("Couldn't read {name}"), &error.to_string(), cx)),
            }
        }
    }

    #[cfg(target_family = "wasm")]
    fn take_paths(&mut self, _: &[std::path::PathBuf], _: &mut Context<Self>) {}

    #[cfg(not(target_family = "wasm"))]
    pub fn pick_files(&mut self, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: true, prompt: Some("Attach".into()) });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = picked.await {
                let _ = this.update(cx, |this, cx| this.take_paths(&paths, cx));
            }
        })
        .detach();
    }

    #[cfg(not(target_family = "wasm"))]
    fn take_photo(&mut self, _: &mut Context<Self>) {}

    #[cfg(target_family = "wasm")]
    fn take_photo(&mut self, cx: &mut Context<Self>) {
        let taken = crate::web::take_photo();
        cx.spawn(async move |this, cx| {
            for (name, mime, bytes) in taken.await {
                let _ = this.update(cx, |this, cx| this.attach(name, mime, bytes, cx));
            }
        })
        .detach();
    }

    #[cfg(target_family = "wasm")]
    pub fn pick_files(&mut self, cx: &mut Context<Self>) {
        let picked = crate::web::pick_files();
        cx.spawn(async move |this, cx| {
            for (name, mime, bytes) in picked.await {
                let _ = this.update(cx, |this, cx| this.attach(name, mime, bytes, cx));
            }
        })
        .detach();
    }

    fn act(&self, cmd: &'static str, args: Value, failure: &'static str, cx: &mut Context<Self>) {
        self.live.update(cx, |live, cx| live.act(cmd, args, failure, cx));
    }

    fn suggestions(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.suggesting() {
            return None;
        }
        let c = colors(cx);
        let sign = self.trigger.as_ref().map_or('/', |t| t.sign);
        let rows = self.found.iter().enumerate().map(|(n, s)| {
            row()
                .id(("suggest", n))
                .w_full()
                .gap(px(8.))
                .p(px(8.))
                .relative()
                .flex_shrink_0()
                .cursor_pointer()
                .when(n == self.selected, |d| d.child(self.glider.mark(n)))
                .on_mouse_move(cx.listener(move |this, _: &MouseMoveEvent, _, cx| {
                    if this.selected != n {
                        this.selected = n;
                        cx.notify();
                    }
                }))
                .child(icon(s.glyph, 16., if n == self.selected { c.tint } else { c.muted_fg }))
                .child(
                    col()
                        .flex_1()
                        .min_w_0()
                        .child(div().truncate().font_family(crate::theme::MONO).text_size(px(13.)).child(format!("{}{}", if sign == '/' { "/" } else { "" }, s.label)))
                        .when(!s.detail.is_empty(), |d| d.child(div().truncate().text_size(px(12.)).text_color(c.muted_fg).child(s.detail.clone()))),
                )
                .on_click(cx.listener(move |this, _, window, cx| this.accept(n, window, cx)))
        }).collect::<Vec<_>>();
        Some(div().relative().overflow_hidden().child(self.glider.ground(crate::motion::Ground::new(c.lift, 10.))).child(div().id("suggestions").flex().flex_col().max_h(px(250.)).overflow_y_scroll().p(px(6.)).children(rows)).into_any_element())
    }

    /// The model, the effort and the mode as one line, which turns into the panel that sets them.
    fn config(&self, room: f32, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let (face, whole) = self.config.face(room - 12., window, cx).unwrap_or_else(|| (Empty.into_any_element(), String::new()));
        let config = self.config.clone();
        ui::Button::new("config").look(Look::Ghost).dim(Dim::Xs).tip(whole).w_auto().max_w_full().px(px(6.)).text_size(px(12.)).content(face).menu_from(From::BottomLeft, move |menu, _, cx| config.menu(menu, cx))
    }

    /// The settings waiting for the next turn, and the two things to do about them.
    fn waiting(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let Some(w) = self.config.waiting(cx) else {
            self.counting = None;
            return None;
        };
        let c = colors(cx);
        if w.left.is_some() && self.counting.is_none() {
            // The seconds are said out loud, so they are counted as they go.
            self.counting = Some(cx.spawn(async move |this, cx| {
                loop {
                    platform::sleep(500, cx).await;
                    if this.update(cx, |_, cx| cx.notify()).is_err() {
                        return;
                    }
                }
            }));
        } else if w.left.is_none() {
            self.counting = None;
        }
        let applying = self.applying.is_some();
        let settle = |take: bool| {
            cx.listener(move |this, _, _, cx| {
                let id = this.id.clone();
                let done = store(cx).update(cx, |s, cx| s.settle_staged(&id, take, cx));
                if take {
                    this.applying = Some(cx.spawn(async move |this, cx| {
                        done.await;
                        let _ = this.update(cx, |this, cx| {
                            this.applying = None;
                            cx.notify();
                        });
                    }));
                } else {
                    done.detach();
                }
                cx.notify();
            })
        };
        let tiles = w.changes.iter().enumerate().map(|(n, change)| {
            row()
                .id(("change", n))
                .min_w_0()
                .max_w_full()
                .h(px(26.))
                .px(px(8.))
                .gap(px(6.))
                .rounded(px(10.))
                .border_1()
                .border_color(c.border)
                .bg(c.background)
                .text_size(px(12.))
                .child(icon(change.glyph, 14., c.muted_fg))
                .child(div().min_w_0().truncate().child(change.value.clone()))
                .tooltip(ui::tip_of(format!("{}: {}", change.label, change.value)))
        });
        Some(
            col()
                .id("waiting-settings")
                .p(px(12.))
                .gap(px(8.))
                .text_size(px(12.))
                .line_height(px(16.))
                .text_color(c.muted_fg)
                .child(
                    row()
                        .gap(px(8.))
                        .font_weight(FontWeight::MEDIUM)
                        .child(if applying { ui::spinner(12., c.muted_fg).into_any_element() } else { icon(i!("clock"), 12., c.warning).into_any_element() })
                        .child(if applying { "Applying settings".to_string() } else { w.title() }),
                )
                .child(row().flex_wrap().gap(px(6.)).text_color(c.foreground).children(tiles))
                .child(if applying { "Nothing is lost: the conversation comes back with the agent.".to_string() } else { w.says() })
                .when_some(w.cost, |d, (costly, says)| d.child(row().items_start().gap(px(6.)).child(div().pt(px(2.)).child(icon(if costly { i!("refresh-cw") } else { i!("check") }, 12., c.muted_fg))).child(div().flex_1().min_w_0().child(says))))
                .when(!applying, |d| {
                    d.child(
                        row()
                            .gap(px(8.))
                            .when_some(w.verb(), |d, verb| d.child(button("apply-settings", verb).look(Look::Primary).dim(Dim::Xs).glyph(i!("check")).flex_1().on_click(settle(true))))
                            .child(button("cancel-settings", "Cancel").look(Look::Outline).dim(Dim::Xs).glyph(i!("x")).flex_1().on_click(settle(false))),
                    )
                })
                .into_any_element(),
        )
    }

    /// Every way of adding to the message.
    fn add_menu(&self, full: bool, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let this = cx.entity();
        let live = self.live.read(cx);
        let goal = live.data.goal.is_none() && live.data.goal_actions.iter().any(|a| a == "set");
        let commands = !live.data.commands.is_empty();
        let project = self.session(cx).map(|s| s.project_id).unwrap_or_default();
        key("add", i!("plus"), "Add to the message").dim(Dim::Xs).menu_from(From::BottomLeft, move |menu, _, cx| {
            let act = |label: &'static str, glyph: Glyph, f: fn(&mut Composer, &mut Window, &mut Context<Composer>)| {
                let this = this.clone();
                Item::new(label).glyph(glyph).on_click(move |_, window, cx| this.update(cx, |this, cx| f(this, window, cx)))
            };
            let has = |what: &str| !project.is_empty() && crate::pages::fetch(&format!("/api/projects/{project}/{what}"), cx).is_some_and(|v| v.as_array().is_some_and(|a| !a.is_empty()));
            let lines = has("helpers") || has("scripts");
            let sent = crate::pages::fetch(SENT, cx).is_some_and(|v| v["items"].as_array().is_some_and(|a| !a.is_empty()));
            let (files, history) = (this.clone(), this.clone());
            menu.width(270.)
                .item(act("Attach files", i!("paperclip"), |this, _, cx| this.pick_files(cx)).keys("secondary-u"))
                .page(Item::new("From library").glyph(i!("folder-open")), move |menu, _, cx| kept_files(menu, None, &files, cx))
                .when(platform::coarse(), |m| m.item(act("Take a photo", i!("camera"), |this, _, cx| this.take_photo(cx))))
                .separator()
                .when(!project.is_empty(), |m| m.item(act("Mention a file", i!("at-sign"), |this, window, cx| this.type_sign("@", window, cx)).value("@")))
                .when(commands, |m| m.item(act("Run a command", i!("slash"), |this, window, cx| this.type_sign("/", window, cx)).value("/")))
                .when(lines, |m| m.item(act("Run a project command", i!("square-terminal"), |this, window, cx| this.type_sign("!", window, cx)).value("!")))
                .item(act("Insert code block", i!("code"), |this, window, cx| this.fence(window, cx)))
                .when(sent, |m| m.page(Item::new("Earlier prompt").glyph(i!("history")).keys("up"), move |menu, _, cx| earlier(menu, &history, cx)))
                .when(goal, |m| m.item(act("Set a goal", i!("target"), |this, window, cx| this.set_text("/goal ", window, cx))))
                .when(full, |m| {
                    m.separator().item(act("Clear message", i!("trash"), |this, window, cx| {
                        this.files.clear();
                        this.set_text("", window, cx);
                    }).danger())
                })
        })
    }

    /// Three backticks round the caret.
    fn fence(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.input.update(cx, |input, cx| {
            let (text, at) = (input.value().to_string(), input.cursor());
            let before = &text[..at];
            let open = if before.is_empty() || before.ends_with('\n') { "```\n" } else { "\n```\n" };
            let next = format!("{before}{open}\n```\n{}", &text[at..]);
            let caret = at + open.len();
            input.set_value(next, window, cx);
            input.set_selected_range(caret..caret, cx);
            input.focus(window, cx);
        });
        self.changed(cx);
    }

    /// A file the library has already. The server attaches it, so only its name crosses.
    fn attach_kept(&mut self, record: crate::library::shelf::Record, cx: &mut Context<Self>) {
        let row = AttachmentRef { id: new_id(), name: record.name, mime_type: if record.mime.is_empty() { "application/octet-stream".into() } else { record.mime }, size: record.size.max(0) as u64 };
        let id = row.id.clone();
        self.files.push(File { row, done: None, view: None });
        let call = store(cx).update(cx, |s, cx| s.call("POST", &format!("/api/files/{}/attach", net::encode(&record.id)), Some(json!({"id": id})), cx));
        self.arrives(id, call, cx);
        cx.notify();
    }

    fn arrives(&self, id: String, call: impl Future<Output = Result<Value, net::ApiError>> + 'static, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                if let Some(file) = this.files.iter_mut().find(|f| f.row.id == id) {
                    file.done = Some(match result {
                        Ok(row) => {
                            file.row = read(&row);
                            Ok(())
                        }
                        Err(error) => Err(error.to_string()),
                    });
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn enhance(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.text(cx);
        let Some(s) = self.session(cx) else { return };
        if text.trim().is_empty() || self.sharpening {
            return;
        }
        self.sharpening = true;
        let (path, body) = if s.draft { ("/api/enhance".to_string(), json!({"text": text, "profileId": s.profile_id, "model": s.model})) } else { (format!("/api/sessions/{}/enhance", s.id), json!({"text": text})) };
        let call = store(cx).update(cx, |st, cx| st.call("POST", &path, Some(body), cx));
        cx.spawn_in(window, async move |this, cx| {
            let result = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.sharpening = false;
                match result {
                    Ok(answer) => {
                        if let Some(better) = answer["enhanced"].as_str().filter(|t| !t.trim().is_empty()) {
                            // Only if nobody has typed since.
                            if this.text(cx) == text {
                                this.set_text(better, window, cx);
                            }
                        }
                    }
                    Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't sharpen the prompt", &error, cx)),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// Start a voice note, or end it and put its words after what is written. Never sends.
    #[cfg(target_family = "wasm")]
    fn talk(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let model = crate::pages::fetch("/api/transcription", cx).is_some_and(|v| v["default"].is_object());
        let Some(server) = store(cx).read(cx).server().cloned() else { return };
        let ending = matches!(self.voice, Voice::On(_));
        self.voice = if ending { Voice::Reading } else { Voice::On(crate::platform::now_ms()) };
        cx.spawn_in(window, async move |this, cx| {
            let words = if !ending {
                crate::web::listen(model).await.map(|_| None)
            } else {
                match crate::web::heard().await {
                    Ok(crate::web::Heard::Words(words)) => Ok(Some(words)),
                    Ok(crate::web::Heard::Audio(bytes)) => crate::net::upload_to(&server, "/api/transcribe", "note.webm".into(), "audio/webm".into(), bytes).await.map(|v| Some(v["text"].as_str().unwrap_or_default().to_string())).map_err(|e| e.to_string()),
                    Err(error) => Err(error),
                }
            };
            let _ = this.update_in(cx, |this, window, cx| {
                match words {
                    Ok(None) => return,
                    Ok(Some(words)) => {
                        let before = this.text(cx);
                        let gap = if before.is_empty() || before.ends_with(char::is_whitespace) { "" } else { " " };
                        this.set_text(&format!("{before}{gap}{}", words.trim()), window, cx);
                    }
                    Err(error) => store(cx).update(cx, |s, cx| s.toast(Tone::Error, "The voice note didn't work", &error, cx)),
                }
                this.voice = Voice::Off;
                cx.notify();
            });
        })
        .detach();
        // The clock beside it counts.
        cx.spawn(async move |this, cx| {
            while this.update(cx, |this, cx| {
                cx.notify();
                matches!(this.voice, Voice::On(_))
            })
            .unwrap_or(false)
            {
                crate::platform::sleep(500, cx).await;
            }
        })
        .detach();
        cx.notify();
    }

    fn voice_key(&self, c: &Colors, cx: &Context<Self>) -> Option<AnyElement> {
        // A desktop build has no recorder yet, and a key that does nothing is worse than none.
        #[cfg(not(target_family = "wasm"))]
        {
            let _ = (c, cx, self.voice == Voice::Off, Voice::On(0), Voice::Reading);
            None
        }
        #[cfg(target_family = "wasm")]
        Some(match self.voice {
            Voice::On(since) => button("voice", ui::elapsed((crate::platform::now_ms() - since) / 1000 * 1000)).look(Look::Danger).dim(Dim::Xs).glyph(i!("square")).tip("End the voice note").on_click(cx.listener(|this, _, window, cx| this.talk(window, cx))).into_any_element(),
            _ => key("voice", i!("mic"), "Voice note").dim(Dim::Xs).tint(c.muted_fg).busy(self.voice == Voice::Reading).on_click(cx.listener(|this, _, window, cx| this.talk(window, cx))).into_any_element(),
        })
    }

    fn type_sign(&mut self, sign: &str, window: &mut Window, cx: &mut Context<Self>) {
        let sign = sign.to_string();
        self.input.update(cx, |input, cx| {
            let text = input.value().to_string();
            let spaced = sign == "@" && !text.is_empty() && !text.ends_with(char::is_whitespace);
            input.focus(window, cx);
            if sign != "@" {
                input.set_value(format!("{sign}{text}"), window, cx);
                input.set_selected_range(1..1, cx);
            } else {
                input.insert(if spaced { format!(" {sign}") } else { sign }, window, cx);
            }
        });
        self.changed(cx);
    }

    /// Where the thread works. A draft can still choose; after that it is only said.
    fn place(&self, s: &Session, words: bool, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let shared = store(cx);
        let store = shared.read(cx);
        let known = store.project(&s.project_id).map(|p| (p.name.clone(), p.cwd.clone()));
        let face = ui::project_face(&s.project_id, if s.draft { 16. } else { 14. }, cx);
        if !s.draft {
            let Some((name, cwd)) = known else { return Empty.into_any_element() };
            return row()
                .id("where")
                .flex_shrink_0()
                .h(px(24.))
                .px(px(4.))
                .gap(px(5.))
                .text_size(px(12.))
                .child(face)
                .when(words, |d| d.child(div().max_w(px(118.)).truncate().child(name.clone())))
                .tooltip(ui::tip_of(if cwd.is_empty() { name } else { format!("{name} - {cwd}") }))
                .into_any_element();
        }
        let project = known.map_or_else(|| "Pick a project".into(), |k| k.0);
        let projects: Vec<(String, String, String)> = store.projects.iter().map(|p| (p.id.clone(), p.name.clone(), p.cwd.clone())).collect();
        let (id, current) = (self.id.clone(), s.project_id.clone());
        ui::Button::new("project")
            .look(Look::Ghost)
            .dim(Dim::Xs)
            .w_auto()
            .px(px(6.))
            .text_size(px(12.))
            .content(row().gap(px(7.)).child(face).child(div().text_color(c.foreground).child(project)).child(icon(i!("chevron-down"), 12., c.muted_fg)))
            .menu(move |menu, _, _| {
                let menu = menu.label("Work in");
                projects.iter().fold(if projects.len() > 7 { menu.search("Find a project") } else { menu }, |menu, (pid, name, cwd)| {
                    let (id, pid2, face) = (id.clone(), pid.clone(), pid.clone());
                    menu.item(Item::new(name.clone()).detail(cwd.clone()).lead(move |_, cx| ui::project_face(&face, 24., cx)).checked(*pid == current).on_click(move |_, _, cx| {
                        crate::store::store(cx).update(cx, |store, cx| {
                            let Some(project) = store.project(&pid2).cloned() else { return };
                            let Some(mut draft) = store.session(&id).cloned() else { return };
                            store.scope_draft(&mut draft, &project);
                            platform::storage_set("daedalus.lastProject", Some(&pid2));
                            store.edit_session(&id, |s| *s = draft, cx);
                        })
                    }))
                })
            })
            .into_any_element()
    }

    /// Where it works on one side and what is true of it on the other: over a draft's box, and on the
    /// Strip layout's strip.
    fn scope(&self, s: &Session, words: bool, align: Align, cx: &mut Context<Self>) -> Div {
        let (others, window_) = self.readings(s, cx);
        let (isolate, own) = (s.isolate, self.id.clone());
        let branch = self.branch(s, cx).map(|r| Self::reading(r, true, cx).flex_shrink_1().min_w_0());
        let place = self.place(s, true, cx);
        let gap = || div().flex_1();
        row()
            .w_full()
            .min_w_0()
            .gap(px(2.))
            .when(align == Align::End, |d| d.child(gap()))
            .child(place)
            .children(branch)
            .when(s.draft, |d| {
                d.child(button("isolate", if isolate { "Worktree" } else { "In place" }).look(Look::Ghost).dim(Dim::Xs).glyph(i!("folder-tree")).tip("Run this thread in its own git worktree").on_click(move |_, _, cx| {
                    crate::store::store(cx).update(cx, |store, cx| store.edit_session(&own, |s| s.isolate = !s.isolate, cx))
                }))
            })
            .when(align == Align::Split, |d| d.child(gap()))
            .children(others.into_iter().chain(window_).map(|r| Self::reading(r, words, cx)))
            .when(align == Align::Start, |d| d.child(gap()))
    }

    /// How long the message is, once that is worth knowing.
    fn length(&self, cx: &App) -> Option<(String, String)> {
        let text = self.text(cx);
        let (chars, lines) = (text.chars().count() as i64, text.lines().count());
        let about = ui::tokens((chars + 3) / 4);
        (chars >= 240 || lines >= 3).then(|| (format!("{} \u{b7} ~{about} tok", ui::tokens(chars)), format!("{chars} characters, {lines} lines: roughly {about} tokens")))
    }
}

/// How many lines the words take in a box this wide, near enough to know when they are more than it shows.
fn lines_in(text: &str, room: f32) -> usize {
    let wide = ((room - 24.) / 7.2).max(10.) as usize;
    text.split('\n').map(|l| l.chars().count().div_ceil(wide).max(1)).sum()
}

/// A screenshot has no name, or the one every browser gives it.
fn pasted_name(name: &str, mime: &str) -> String {
    if !name.is_empty() && name != "image.png" {
        return name.into();
    }
    let ending = ImageFormat::from_mime_type(mime).map_or("bin", |f| f.extension());
    format!("pasted-{}.{ending}", now_ms())
}

#[cfg_attr(target_family = "wasm", allow(dead_code))]
fn mime_of(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "html" => "text/html",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "zip" => "application/zip",
        _ if name.contains('.') => "text/plain",
        _ => "application/octet-stream",
    }
}

/// The rows the box grows to by itself, and when it is opened.
const ROWS: (usize, usize) = (7, 20);

impl Render for Composer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let Some(s) = self.session(cx) else { return div().into_any_element() };
        let p = prefs::get(cx);
        let (look, sends, steers) = (p.composer.clone(), p.enter_sends, p.busy_steers);
        let live = self.live.read(cx);
        let (running, paused, failed, can_pause) = (live.data.turn_active, live.data.paused, live.data.paused_by_error, live.data.can_pause);
        let hint = if paused { "Send to continue the turn..." } else if running { "Queue a message..." } else { "Message the agent..." };
        let opened = self.opened;
        self.input.update(cx, |input, cx| {
            input.set_placeholder(hint, window, cx);
            input.set_submit_on_enter(sends, cx);
            input.set_auto_grow(if look.density == Density::Roomy { 2 } else { 1 }, if opened { ROWS.1 } else { ROWS.0 }, cx);
        });
        if s.draft && !s.profile_id.is_empty() {
            self.config.learn(false, cx);
        }
        let focused = self.input.focus_handle(cx).is_focused(window);
        if focused {
            // Known before the first pause in the typing, which is when it is needed.
            crate::pages::fetch("/api/fim", cx);
        }
        let full = !self.is_empty(cx) || !self.files.is_empty();
        let queue = self.waiting_messages(window, cx);
        let suggestions = self.suggestions(cx);
        let docks = self.docks(window, cx);
        let waiting = self.waiting(cx);
        let strip = (queue.is_some() || !docks.is_empty() || waiting.is_some() || suggestions.is_some()).then(|| {
            // It floats over the box it belongs to, and is as tall as what it has to say.
            let panel = (waiting.is_some() || suggestions.is_some())
                .then(|| col().rounded(px(16.)).border_1().border_color(c.rim).bg(c.popover).overflow_hidden().shadow(shadow_card(&c)).children(waiting).children(suggestions));
            // What is queued stands on the page itself: each message is a card already.
            col().gap(px(8.)).pb(px(8.)).pt(px(24.)).children(queue).children(docks).children(panel).into_any_element()
        });
        let strip = ui::springy("strip", strip, window, cx);
        let lit = crate::motion::follow("composer-lit", if focused { 1. } else { 0. }, crate::motion::QUICK, window, cx).clamp(0., 1.);
        let files: Vec<AnyElement> = self
            .files
            .iter()
            .enumerate()
            .map(|(n, f)| {
                let failed = matches!(f.done, Some(Err(_)));
                row()
                    .h(px(if f.view.is_some() { 36. } else { 26. }))
                    .pl(px(if f.view.is_some() { 4. } else { 6. }))
                    .pr(px(4.))
                    .gap(px(6.))
                    .max_w(px(260.))
                    .rounded(px(if f.view.is_some() { 10. } else { 6. }))
                    .bg(c.lift)
                    .text_color(c.muted_fg)
                    .font_family(crate::theme::MONO)
                    .text_size(px(12.))
                    .id(("file", n))
                    .children(f.view.clone().map(|image| div().flex_shrink_0().size(px(28.)).rounded(px(7.)).overflow_hidden().bg(c.well).child(img(image).size_full().rounded(px(7.)).object_fit(ObjectFit::Cover))))
                    .child(div().min_w_0().truncate().child(f.row.name.clone()))
                    .when(failed, |d| d.text_color(c.destructive))
                    .when(f.done.is_none(), |d| d.child(ui::spinner(12., c.muted_fg)))
                    .when_some(f.done.as_ref().and_then(|r| r.as_ref().err()).cloned(), |d, e| d.child(e))
                    .child(key(("file-x", n), i!("x"), "Remove").dim(Dim::Xs).size(px(18.)).on_click(cx.listener(move |this, _, _, cx| {
                        this.files.remove(n);
                        cx.notify();
                    })))
                    .into_any_element()
            })
            .collect();
        let wide = self.room.get();
        // Room for words beside the marks, and for the verb on Send.
        let (worded, verbed) = (wide >= 608., match look.send_label { SendLabel::Always => true, SendLabel::Never => false, SendLabel::Auto => wide >= 544. });
        let round = match look.corner { Corner::Square => 6., Corner::Theme => 20., Corner::Round => 24. };
        // The strip stands on the box, or under it; a draft's is there in either layout.
        let band = (look.strip || s.draft).then(|| self.scope(&s, worded && (look.strip_labels || !look.strip), if look.strip { look.strip_align } else { Align::Split }, cx));
        let (joined, below) = (look.strip && look.strip_joined, look.strip && look.strip_below);
        let band = band.map(|band| {
            if !look.strip {
                return band.px(px(2.)).pb(px(6.));
            }
            let corner = px(round);
            band.min_h(px(34.)).px(px(8.)).py(px(4.)).bg(c.shelf).border_1().border_color(c.rim).map(|d| match (joined, below) {
                (false, _) => d.rounded(corner),
                (true, false) => d.rounded_t(corner).border_b_0(),
                (true, true) => d.rounded_b(corner).border_t_0(),
            })
        });
        let (others, ring) = if band.is_some() { (Vec::new(), None) } else { self.readings(&s, cx) };
        let slot = self.slot.get();
        // What the slot cannot hold beside the settings goes to the list of readings instead.
        let branch = if band.is_some() { None } else { self.branch(&s, cx) };
        let place = (band.is_none() && slot >= 230.).then(|| self.place(&s, slot >= 420., cx));
        let mut said = 0.;
        if place.is_some() {
            said += if slot >= 420. { store(cx).read(cx).project(&s.project_id).map_or(0., |p| (p.name.chars().count() as f32 * 6.6).min(118.)) + 32. } else { 26. };
        }
        let (branch, mut folded) = if slot >= 300. { (branch, Vec::new()) } else { (None, branch.into_iter().collect::<Vec<_>>()) };
        if let Some(b) = &branch {
            said += b.wide() + 6.;
        }
        let branch = branch.map(|b| Self::reading(b, true, cx));
        let shown: Vec<ui::Button> = if worded { others.into_iter().map(|r| Self::reading(r, true, cx)).collect() } else { folded.extend(others); Vec::new() };
        let more = (!folded.is_empty()).then(|| Self::folded_readings(folded));
        let settings = self.config(slot - said, window, cx).into_any_element();
        let length = self.length(cx).filter(|_| worded);
        let over = self.opened || lines_in(&self.text(cx), wide) > ROWS.0;
        let (room, held) = (self.room.clone(), self.slot.clone());
        let seen = |cell: std::rc::Rc<std::cell::Cell<f32>>| {
            canvas(move |bounds, window, _| {
                let wide = f32::from(bounds.size.width) / crate::theme::scale();
                if (cell.replace(wide) - wide).abs() > 1. {
                    window.request_animation_frame();
                }
            }, |_, _, _, _| {}).absolute().inset_0()
        };
        let tools = row()
            .flex_shrink_0()
            .gap(px(4.))
            .child(self.add_menu(full, cx))
            .child(key("enhance", i!("sparkles"), "Sharpen this prompt").dim(Dim::Xs).busy(self.sharpening).disabled(self.is_empty(cx)).on_click(cx.listener(|this, _, window, cx| this.enhance(window, cx))));
        let model = row().relative().flex_1().min_w_0().gap(px(2.)).overflow_hidden().child(seen(held)).children(place).children(branch).child(div().min_w_0().flex_shrink_1().overflow_hidden().child(settings));
        let verb = if paused { "Continue" } else if running && steers { "Steer" } else if running { "Queue" } else { "Send" };
        let send = row()
            .flex_shrink_0()
            .gap(px(4.))
            .children(shown)
            .children(more)
            .children(ring.map(|r| Self::reading(r, true, cx)))
            .children(length.map(|(says, tip)| div().id("length").px(px(4.)).child(says).tooltip(ui::tip_of(tip))))
            .when(over, |d| {
                d.child(key("open-box", if opened { i!("minimize-2") } else { i!("maximize-2") }, if opened { "Collapse the box" } else { "Expand the box" }).dim(Dim::Xs).when(opened, |b| b.tint(c.tint)).on_click(cx.listener(|this, _, _, cx| {
                    this.opened = !this.opened;
                    cx.notify();
                })))
            })
            .children(self.voice_key(&c, cx))
            .when(can_pause && (running || paused), |d| {
                d.child(key("pause", if paused { i!("play") } else { i!("pause") }, if failed { "Continue. Change the model first if the same one will fail again" } else if paused { "Resume" } else { "Pause at the next step" }).dim(Dim::Xs).when(paused, |b| b.tint(c.tint)).on_click(cx.listener(move |this, _, _, cx| {
                    if paused { this.act("resume", json!({}), "Couldn't continue the turn", cx) } else { this.act("pause", json!({}), "Couldn't pause the turn", cx) }
                })))
            })
            .when(running, |d| d.child(key("stop", i!("square"), "Stop").dim(Dim::Xs).on_click(cx.listener(|this, _, window, cx| this.stop(window, cx)))))
            // It is there before anything is written, so it never moves under the finger that aims at it.
            .child(
                ui::Button::new("send")
                    .look(Look::Primary)
                    .dim(Dim::Xs)
                    .trailing(i!("arrow-up"))
                    .when(verbed, |b| b.label(verb))
                    .tip(if paused { "Continue the turn with this".into() } else if running { format!("{verb}. {} does the other", ui::chord("secondary-enter")) } else { format!("Send ({})", ui::chord(if sends { "enter" } else { "secondary-enter" })) })
                    .busy(self.sending)
                    .disabled(!full)
                    .on_click(cx.listener(|this, _, window, cx| this.send(false, window, cx))),
            );
        let controls = row()
            .min_h(px(28.))
            .gap(px(4.))
            .text_size(px(12.))
            .text_color(c.muted_fg)
            .when(look.divider, |d| d.pt(px(6.)).border_t_1().border_color(c.foreground.opacity(0.09)))
            .map(|d| if look.tools_end { d.child(model).child(tools).child(send) } else { d.child(tools).child(model).child(send) });
        let (pad_x, pad_top, pad_bottom, gap) = match look.density { Density::Compact => (7., 5., 5., 2.), Density::Default => (8., 8., 8., 5.), Density::Roomy => (15., 13., 10., 8.) };
        let shade = match look.elevation {
            Elevation::Flat => Vec::new(),
            Elevation::Raised => shadow_card(&c).into_iter().chain([BoxShadow::new(px(0.), px(18.), black().opacity(0.14 * lit)).blur_radius(px(40.)).spread_radius(px(-18.))]).collect(),
            Elevation::Lifted => shadow_card(&c).into_iter().chain([BoxShadow::new(px(0.), px(24.), black().opacity(0.34)).blur_radius(px(48.)).spread_radius(px(-22.))]).collect(),
        };
        let edge = if look.accent { c.primary.opacity(0.55) } else { c.ring.opacity(0.34) };
        let worn = ((running || can_pause && paused) && look.on_box()).then(|| run::on_box(look.effect, paused, round));
        let card = col()
            .relative()
            .child(seen(room))
            .w_full()
            .px(px(pad_x))
            .pt(px(pad_top))
            .pb(px(pad_bottom))
            .gap(px(gap))
            .rounded(px(round))
            .when(joined && !below, |d| d.rounded_t(px(0.)))
            .when(joined && below, |d| d.rounded_b(px(0.)))
            .bg(c.composer.opacity(0.82))
            .border_1()
            // Its edge is the one every card has. Written in, it only says so quietly, and stands higher.
            .border_color(ui::blend(c.rim, edge, lit))
            .shadow(shade)
            .drag_over::<ExternalPaths>(move |s, _, _, _| s.border_color(c.tint).bg(c.tint.opacity(0.08)))
            .on_drop(cx.listener(|this, paths: &ExternalPaths, _, cx| this.take_paths(paths.paths(), cx)))
            .children(worn)
            .when(!files.is_empty(), |d| d.child(row().flex_wrap().gap(px(4.)).px(px(4.)).pt(px(2.)).children(files)))
            .child({
                // What is written here becomes the message, and what is taken back comes home here.
                let said = self.text(cx);
                let (wide, high) = (crate::theme::composer_width(), px(220.));
                let face = crate::motion::Face::new(round, c.composer, move |_, _| div().max_w(wide).max_h(high).px(px(16.)).pt(px(6.)).text_size(px(15.)).line_height(px(22.)).child(said.clone()).into_any_element());
                let field = div()
                    // The words start where the marks under them do.
                    .mx(px(-4.))
                    .pt(px(2.))
                    .text_size(px(15.))
                    .line_height(px(22.))
                    .capture_action(cx.listener(|this, _: &input::MoveUp, window, cx| {
                        if this.suggesting() {
                            this.selected = (this.selected + this.found.len() - 1) % this.found.len();
                            cx.notify();
                            cx.stop_propagation();
                        } else if this.walk(true, window, cx) {
                            cx.stop_propagation();
                        }
                    }))
                    .capture_action(cx.listener(|this, _: &input::MoveDown, window, cx| {
                        if this.suggesting() {
                            this.selected = (this.selected + 1) % this.found.len();
                            cx.notify();
                            cx.stop_propagation();
                        } else if this.walk(false, window, cx) {
                            cx.stop_propagation();
                        }
                    }))
                    .capture_action(cx.listener(|this, _: &input::IndentInline, window, cx| {
                        if this.suggesting() {
                            this.accept(this.selected, window, cx);
                            cx.stop_propagation();
                        } else if this.finish(window, cx) {
                            cx.stop_propagation();
                        }
                    }))
                    .capture_action(cx.listener(|this, _: &input::Escape, window, cx| {
                        this.escape(window, cx);
                        cx.stop_propagation();
                    }))
                    .capture_action(cx.listener(|this, _: &input::Paste, window, cx| this.paste(window, cx)))
                    .child(ui::edited(self.input.focus_handle(cx), Textarea::new(&self.input).appearance(false).bordered(false)));
                crate::motion::landing(("words", &self.id), "", face, field)
            })
            .when_some(self.ending.clone(), |d, ending| {
                d.child(
                    row().id("ending").px(px(16.)).pb(px(2.)).gap(px(8.)).cursor_pointer().text_size(px(13.)).text_color(c.muted_fg).child(div().min_w_0().truncate().child(format!("...{ending}"))).child(crate::ui::badge("Tab", c.muted, c.muted_fg)).on_click(cx.listener(|this, _, window, cx| {
                        this.finish(window, cx);
                    })),
                )
            })
            .child(controls);
        let apart = look.strip && !look.strip_joined;
        let (over_box, under_box) = if below { (None, band) } else { (band, None) };
        col()
            .w_full()
            .child(strip)
            .children(over_box.map(|b| b.when(apart, |d| d.mb(px(8.)))))
            .child(card)
            .children(under_box.map(|b| b.when(apart, |d| d.mt(px(8.)))))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_pasted_picture_gets_a_name_of_its_own() {
        assert_eq!(pasted_name("plan.pdf", "application/pdf"), "plan.pdf");
        assert!(pasted_name("image.png", "image/png").starts_with("pasted-"));
        assert!(pasted_name("", "image/svg+xml").ends_with(".svg"));
        assert!(pasted_name("", "image/jpeg").ends_with(".jpg"));
    }

    #[test]
    fn a_long_message_is_counted_in_the_lines_it_takes() {
        assert_eq!(lines_in("one\ntwo\n", 700.), 3);
        assert_eq!(lines_in(&"x".repeat(200), 744.), 2);
    }

    #[test]
    fn a_command_opens_the_message_and_a_mention_opens_a_word() {
        let at = |text: &str| trigger(text, text.len()).map(|t| (t.sign, t.start, t.needle));
        assert_eq!(at("/com"), Some(('/', 0, "com".into())));
        assert_eq!(at("see /com"), None);
        assert_eq!(at("/usr/bin"), None);
        assert_eq!(at("read @src/ma"), Some(('@', 5, "src/ma".into())));
        assert_eq!(at("a@b"), None);
        assert_eq!(at("done "), None);
        assert_eq!(at("!pn"), Some(('!', 0, "pn".into())));
        assert_eq!(at("wow !pn"), None);
    }
}
