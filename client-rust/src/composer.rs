//! The box the reader writes in: text, files, the queue above it, and the settings under it.

use crate::theme::px;
use crate::{
    chips::{self, Chip, sent::{self, Parked, Sent}},
    dock,
    float::{From, Item},
    fold,
    i,
    live::LiveHandle,
    net,
    platform::{self, new_id, now_ms},
    prefs::{self, Align, Corner, Density, Elevation, Layout, SendLabel},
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
use mentions::{came, content};
use picks::Suggestion;
use serde_json::{Value, json};

pub mod activity;
mod mentions;
mod layout;
mod picks;
mod picture;
mod queue;
mod readings;
pub mod run;
mod screen;
pub mod sharpening;

/// How long the server may take to say what fits a word before the list says that it is being filled.
const SLOW: u64 = 180;

struct File {
    row: AttachmentRef,
    /// None while it uploads.
    done: Option<Result<(), String>>,
    /// What it looks like, if it is a picture.
    view: Option<std::sync::Arc<Image>>,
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

/// How long the first Escape waits for the second.
const STOP_ARMED_MS: u64 = 2_000;

/// Escape was pressed once while a turn runs, and pressed again it stops the turn.
struct StopArmed {
    /// The key came up since. One that is held repeats, and that is not a second press.
    released: bool,
    _lapse: Task<()>,
}

pub struct Composer {
    id: String,
    live: LiveHandle,
    pub input: Entity<TextareaState>,
    files: Vec<File>,
    trigger: Option<Trigger>,
    found: Vec<Suggestion>,
    selected: usize,
    /// Where the list is scrolled to, and the kinds at its foot.
    picks: ScrollHandle,
    kinds: ScrollHandle,
    /// The last search did not come back.
    failed: bool,
    dismissed: Option<Trigger>,
    search: Option<Task<()>>,
    /// What fits the word is slow to come, so the list says that it is being filled.
    finding: bool,
    slow: Option<Task<()>>,
    /// Walking back through what was sent: how far, and what was being written.
    history: Option<(usize, String)>,
    warmed: bool,
    sending: bool,
    /// A rewrite of the draft is on its way.
    sharpening: bool,
    /// When the last rewrite landed in the box, for the flash that marks where it did. `None` until one has.
    landed: Option<u64>,
    voice: Voice,
    /// How a completion model would finish the sentence, and the question that is out for it.
    ending: Option<String>,
    asking: Option<Task<()>>,
    stop_armed: Option<StopArmed>,
    glider: crate::motion::Glider,
    config: crate::config::Config,
    /// Whether the caret is in the box, for a paste that has to be answered at once.
    typing: std::rc::Rc<std::cell::Cell<bool>>,
    #[cfg(any(target_family = "wasm", target_os = "android"))]
    _pasting: crate::web::Pasting,
    /// How wide the box is, which decides what the settings line has room to say.
    room: std::rc::Rc<std::cell::Cell<f32>>,
    /// The same for the part of its row that says where the thread works and who answers.
    slot: std::rc::Rc<std::cell::Cell<f32>>,
    /// How wide the project and its branch are in that row, which makes room for them as they change.
    lead: std::rc::Rc<std::cell::Cell<f32>>,
    /// It has been a draft's, so its thread starts here and they are seen changing.
    began: bool,
    /// How tall it is, for the thread's page, which draws it from what it drew before.
    pub tall: std::rc::Rc<std::cell::Cell<Pixels>>,
    /// Its place is as tall as it was the last time, so it stands on the foot of that.
    pub stands: std::cell::Cell<bool>,
    /// The box is opened, for a long message.
    opened: bool,
    /// What waits is being taken now.
    applying: Option<Task<()>>,
    /// Redraws the seconds left before the server takes it by itself.
    counting: Option<Task<()>>,
    queue: queue::Queue,
    /// The docks on its top edge that are open.
    docks: std::collections::HashSet<String>,
    /// The pointer is on it, so what it only shows when it is wanted stays.
    near: bool,
    /// The bodies whose tokens stand in the text.
    parked: std::sync::Arc<Sent>,
    /// The text before the last change, which is how a paste is told from typing.
    last: String,
    /// A paste is being put back in the box, so it is not parked again.
    unfolding: bool,
}

/// The prompts that were sent from anywhere, newest first.
const SENT: &str = "/api/composer-history?limit=100";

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

/// Forget what was being written for a thread that is gone.
pub fn drop_draft(id: &str) {
    platform::storage_set(&draft_key(id), None);
}

fn draft_key(id: &str) -> String {
    format!("daedalus.draft.{id}")
}

fn parked_key(id: &str) -> String {
    format!("daedalus.draft-parked.{id}")
}

impl Composer {
    pub fn new(id: String, live: LiveHandle, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut parked = Sent { parked: platform::load_json(&parked_key(&id)).unwrap_or_default(), ..Default::default() };
        // A passage to ask about is left here as a quote.
        let saved = sent::fold_into(&platform::storage_get(&draft_key(&id)).unwrap_or_default(), &mut parked.parked);
        if !parked.parked.is_empty() {
            platform::save_json(&parked_key(&id), &parked.parked);
        }
        let sends = prefs::get(cx).enter_sends;
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(1, 9).submit_on_enter(sends).placeholder("Message the agent..."));
        input.update(cx, |input, cx| input.set_value(content(&saved, &parked, None, &[], true), window, cx));
        // Words brought back are there to go on with, so the caret stands after them.
        input.update(cx, |input, cx| input.set_selected_range(saved.len()..saved.len(), cx));
        cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::Change => this.changed(window, cx),
            InputEvent::PressEnter { secondary, shift } => {
                if *secondary || (!shift && prefs::get(cx).enter_sends) {
                    this.send(*secondary, window, cx);
                }
            }
            InputEvent::Focus | InputEvent::Blur => {
                if matches!(event, InputEvent::Blur) {
                    // The field drops its ghost on blur; the composer's own copy goes with it.
                    this.ending = None;
                }
                this.typing.set(matches!(event, InputEvent::Focus));
                cx.notify();
            }
        })
        .detach();
        let mut seen = None;
        cx.observe(&live, move |this, live, cx| {
            let live = live.read(cx);
            let d = &live.data;
            if !d.turn_active {
                this.stop_armed = None;
            }
            // Words that are being written say nothing here, and they come many times a second.
            let now = Some((d.told, d.items.len(), d.turn_active, d.paused, d.queue.len(), d.staged.is_some(), d.permissions.len() + d.elicitations.len(), live.phase.clone(), live.loaded));
            if now != seen {
                seen = now;
                cx.notify();
            }
        })
        .detach();
        cx.observe(&store(cx), |this, _, cx| {
            // These are read off routes, and the list was made before one of them had answered.
            if this.finding && this.trigger.as_ref().is_some_and(|t| t.sign == '!') {
                this.complete(cx);
            }
            cx.notify()
        })
        .detach();
        input.update(cx, |input, cx| input.focus(window, cx));
        let config = crate::config::Config::new(id.clone(), live.clone());
        let typing = std::rc::Rc::new(std::cell::Cell::new(false));
        #[cfg(any(target_family = "wasm", target_os = "android"))]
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
        let (parked, last) = (std::sync::Arc::new(parked), saved);
        Self { parked, last, unfolding: false, typing, #[cfg(any(target_family = "wasm", target_os = "android"))] _pasting, config, room: std::rc::Rc::new(std::cell::Cell::new(f32::MAX)), slot: std::rc::Rc::new(std::cell::Cell::new(400.)), lead: Default::default(), began: false, tall: Default::default(), stands: Default::default(), opened: false, applying: None, counting: None, queue: Default::default(), docks: Default::default(), near: false, id, live, input, files: Vec::new(), trigger: None, found: Vec::new(), selected: 0, picks: ScrollHandle::new(), kinds: ScrollHandle::new(), failed: false, dismissed: None, search: None, finding: false, slow: None, history: None, warmed: false, sending: false, sharpening: false, landed: None, voice: Voice::Off, ending: None, asking: None, stop_armed: None, glider: Default::default() }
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

    /// Whether a message written here is on its way.
    pub fn sending(&self) -> bool {
        self.sending
    }

    /// Write this in the box. A message that was sent comes back as it was typed.
    pub fn set_text(&mut self, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        let mut parked = self.parked.parked.clone();
        let text = sent::fold_into(&sent::fold_context(text), &mut parked);
        parked.retain(|p| text.contains(&p.token()));
        self.park(parked);
        self.put(text.clone(), text.len(), true, window, cx);
        self.input.update(cx, |input, cx| input.focus(window, cx));
        self.remember(cx);
    }

    fn put(&mut self, text: String, caret: usize, whole: bool, window: &mut Window, cx: &mut Context<Self>) {
        let content = content(&text, &self.parked, (!whole).then_some(caret), &[], whole);
        self.last = text;
        self.input.update(cx, |input, cx| {
            input.set_value(content, window, cx);
            input.set_selected_range(caret..caret, cx);
        });
    }

    fn park(&mut self, parked: Vec<Parked>) {
        if self.parked.parked != parked {
            if parked.is_empty() { platform::storage_set(&parked_key(&self.id), None) } else { platform::save_json(&parked_key(&self.id), &parked) }
            self.parked = std::sync::Arc::new(Sent { parked, ..Default::default() });
        }
    }

    /// Put something else where a chip stands.
    fn swap(&mut self, at: std::ops::Range<usize>, text: String, window: &mut Window, cx: &mut Context<Self>) {
        self.input.update(cx, |input, cx| {
            input.set_selected_range(at, cx);
            input.replace(text, window, cx);
            input.focus(window, cx);
        });
    }

    /// The chips of the text as it is now. A long paste becomes one first; then there is another change.
    fn chip(&mut self, text: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let new = came(&self.last, text);
        self.last = text.to_string();
        let unfolding = std::mem::take(&mut self.unfolding);
        // What is still being composed was not pasted.
        if !unfolding && !self.input.read(cx).is_composing() && sent::is_long(&text[new.clone()]) {
            let mut parked = self.parked.parked.clone();
            let body = text[new.clone()].replace("\r\n", "\n");
            let token = sent::park(&mut parked, false, None, &body);
            self.park(parked);
            self.swap(new, format!("{token} "), window, cx);
            return false;
        }
        let whole = new.len() > 1;
        self.input.update(cx, |input, cx| {
            let had: Vec<_> = input.tokens().iter().map(|t| t.range()).collect();
            // Refused while a character is being composed; the change that ends it asks again.
            if let Err(error) = input.set_tokens(content(text, &self.parked, Some(input.cursor()), &had, whole), cx) {
                log::debug!("the chips stay as they were: {error}");
            }
        });
        true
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
        // A performance test's sample has no session, and asks no model.
        let ready = !crate::perf::running() && self.trigger.is_none() && text.trim().chars().count() > 3 && self.input.read(cx).cursor() == text.len();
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
                    let shown = line.clone();
                    this.ending = Some(line.clone());
                    // Drawn in place at the caret, as ghost text: never part of the message.
                    this.input.update(cx, move |input, cx| input.set_inline_completion(Some(shown.into()), cx));
                    cx.notify();
                }
            });
        }));
    }

    /// Take the ghost into the message, as an ordinary edit. Tab accepts it.
    fn finish(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(ending) = self.ending.take() else { return false };
        // A ghost the field already dropped (the caret moved, the box blurred) is no longer offered.
        if !self.input.read(cx).has_inline_completion() {
            return false;
        }
        self.input.update(cx, |input, cx| input.clear_inline_completion(cx));
        let text = self.text(cx);
        self.set_text(&format!("{text}{ending}"), window, cx);
        cx.notify();
        true
    }

    /// Drop the ghost, leaving the words as they were.
    fn drop_ending(&mut self, cx: &mut Context<Self>) {
        self.ending = None;
        self.input.update(cx, |input, cx| input.clear_inline_completion(cx));
    }

    fn changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.text(cx);
        if !self.chip(&text, window, cx) {
            return;
        }
        self.remember(cx);
        self.warm(cx);
        let cursor = self.input.read(cx).cursor();
        // Any edit retires the ghost it was drawn for: foretell asks again for the new text.
        if self.ending.take().is_some() {
            self.input.update(cx, |input, cx| input.clear_inline_completion(cx));
        }
        // A chip is finished: there is nothing left to complete in it.
        let done = self.input.read(cx).tokens().iter().any(|t| t.range().end == cursor);
        let trigger = |text: &str, cursor: usize| trigger(text, cursor).filter(|_| !done);
        let next = trigger(&text, cursor).filter(|t| self.dismissed.as_ref().is_none_or(|d| (d.sign, d.start) != (t.sign, t.start)));
        if trigger(&text, cursor).is_none() {
            self.dismissed = None;
        }
        if next != self.trigger {
            self.trigger = next;
            self.selected = 0;
            self.picks.scroll_to_item(0);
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
        (self.search, self.slow, self.failed) = (None, None, false);
        let Some(trigger) = self.trigger.clone() else {
            self.finding = false;
            self.found.clear();
            return;
        };
        let needle = trigger.needle.to_lowercase();
        // What was said of the last word is not said of one that has only begun.
        if trigger.sign == '/' || needle.is_empty() {
            self.finding = false;
        }
        if trigger.sign == '/' {
            let commands = &self.live.read(cx).data.commands;
            let mut found: Vec<Suggestion> = commands
                .iter()
                .filter(|c| c.name.to_lowercase().contains(&needle))
                .map(|c| Suggestion::new("Commands", i!("slash"), c.name.clone(), c.description.clone(), format!("/{} ", c.name)))
                .collect();
            found.sort_by_key(|s| !s.label.to_lowercase().starts_with(&needle));
            found.truncate(40);
            self.found = found;
            return;
        }
        let Some(project) = self.session(cx).map(|s| s.project_id) else { return };
        if trigger.sign == '!' {
            (self.found, self.finding) = self.lines(&project, &trigger.needle, cx);
            return;
        }
        self.mention(project, trigger.needle, cx);
    }

    /// Lines this project runs: the commands saved for it, what was run before, what its manifests declare. And
    /// whether some of that is still being read.
    fn lines(&self, project: &str, typed: &str, cx: &App) -> (Vec<Suggestion>, bool) {
        let needle = typed.to_lowercase();
        let at = |what: &str| format!("/api/projects/{project}/{what}");
        let ask = |what: &str| crate::pages::fetch(&at(what), cx).and_then(|v| v.as_array().cloned()).unwrap_or_default();
        let mut seen: Vec<String> = Vec::new();
        let mut whole = false;
        let mut group = |what: &str, section: &'static str, glyph: Glyph, most: usize| {
            let mut rows: Vec<Suggestion> = Vec::new();
            for row in ask(what) {
                let Some(line) = row["command"].as_str().or(row["line"].as_str()).or(row.as_str()) else { continue };
                let label = row["name"].as_str().unwrap_or(line);
                let hit = label.to_lowercase().contains(&needle) || line.to_lowercase().contains(&needle);
                whole |= line == typed;
                if hit && !seen.iter().any(|s| s == line) {
                    rows.push(Suggestion::new(section, glyph, label, if label == line { "" } else { line }, format!("!{line}")));
                }
            }
            rows.sort_by_key(|s| !s.label.to_lowercase().starts_with(&needle));
            rows.truncate(most);
            // One there was no room for can still be among those that were run.
            seen.extend(rows.iter().map(|s| s.insert[1..].to_string()));
            rows
        };
        // One that has a name is listed under it, so what was run before is read last.
        let saved = group("helpers", "Saved commands", i!("play"), 12);
        let scripts = group("scripts", "Project scripts", i!("file-code"), 20);
        let recent = group("shell-history", "Recent", i!("clock"), 8);
        // It is written out already, and Enter is to run it.
        if whole {
            return (Vec::new(), false);
        }
        let reading = ["helpers", "scripts", "shell-history"].iter().any(|what| crate::pages::fetch(&at(what), cx).is_none() && crate::pages::failed(&at(what), cx).is_none());
        (saved.into_iter().chain(recent).chain(scripts).collect(), reading)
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

    /// Have the list say that it is being filled once the answer is slow to come. Said at once, a word that fits
    /// nothing would open it for a blink at every letter. Until then it keeps what the last word found, and then
    /// what of that fits this one.
    fn expect(&mut self, own: String, word: String, cx: &mut Context<Self>) {
        self.slow = Some(cx.spawn(async move |this, cx| {
            platform::sleep(SLOW, cx).await;
            let _ = this.update(cx, |this, cx| {
                this.found.retain(|s| s.fits(&own, &word));
                this.selected = this.selected.min(this.found.len().saturating_sub(1));
                this.finding = true;
                cx.notify();
            });
        }));
    }

    /// The answer is here, or none is asked for.
    fn answered(&mut self) {
        (self.slow, self.finding) = (None, false);
    }

    fn accept(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(trigger), Some(found)) = (self.trigger.take(), self.found.get(index).cloned()) else { return };
        self.found.clear();
        let text = self.text(cx);
        let end = trigger.start + 1 + trigger.needle.len();
        let next = format!("{}{}{}", &text[..trigger.start], found.insert, text.get(end..).unwrap_or(""));
        let at = trigger.start + found.insert.len();
        self.put(next, at, false, window, cx);
        // One that is left open goes on being completed.
        self.changed(window, cx);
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
        // They are kept as they were typed, and the thread has them as they went out.
        let own: Vec<String> = sent.iter().map(|s| sent::typed(s)).collect();
        let elsewhere = crate::pages::fetch(SENT, cx);
        for entry in elsewhere.iter().flat_map(|v| v["items"].as_array().cloned().unwrap_or_default()) {
            if let Some(text) = entry["text"].as_str().filter(|t| !sent.iter().chain(&own).any(|s| s == t)) {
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
        let outgoing = sent::expand(&text, &self.parked.parked).trim().to_string();
        // What it mentions is read before the box clears, so a failed reading leaves the words where they are.
        let harness = self.session(cx).is_some_and(|s| Self::works_tasks(&s));
        let named = chips::scan(&text);
        let tasks = harness && named.iter().any(|(_, c)| matches!(c, Chip::Task(_)));
        let kinds = store(cx).read(cx).has("mentionKinds") && named.iter().any(|(_, c)| c.is_expanded());
        if !tasks && !kinds {
            return self.dispatch(other, text, outgoing, window, cx);
        }
        self.sending = true;
        let project = self.session(cx).map(|s| s.project_id).unwrap_or_default();
        let shared = store(cx);
        let ask = |path: &str, body: Value, cx: &mut Context<Self>| shared.update(cx, |s, cx| s.call("POST", path, Some(body), cx));
        let tasks = tasks.then(|| ask("/api/tasks/mention-context", json!({"text": outgoing}), cx));
        let kinds = kinds.then(|| ask("/api/mentions/context", json!({"text": outgoing, "projectId": project, "sessionId": self.id}), cx));
        cx.spawn_in(window, async move |this, cx| {
            let mut whole = outgoing;
            let mut failed = None;
            for (call, title) in [(tasks, "Couldn't read the mentioned task"), (kinds, "Couldn't read the mentioned items")] {
                let Some(call) = call else { continue };
                match call.await {
                    Ok(answer) => whole.push_str(answer["text"].as_str().unwrap_or_default()),
                    Err(error) => failed = failed.or(Some((title, error))),
                }
            }
            let _ = this.update_in(cx, |this, window, cx| {
                this.sending = false;
                match failed {
                    Some((title, error)) => store(cx).update(cx, |s, cx| s.failed(title, &error, cx)),
                    None => this.dispatch(other, text, whole, window, cx),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// Send it. `typed` is what stood in the box and `text` what goes to the agent.
    fn dispatch(&mut self, other: bool, typed: String, text: String, window: &mut Window, cx: &mut Context<Self>) {
        let kept = sent::unquote(&typed, &self.parked.parked).trim().to_string();
        let files: Vec<AttachmentRef> = self.files.drain(..).map(|f| f.row).collect();
        // The other key does the other thing: queue where Send steers, steer where it queues.
        let steer = prefs::get(cx).busy_steers != other;
        crate::motion::takeoff(("words", &self.id), &text, None);
        // What was written while it was being read is another message.
        if self.text(cx).trim() == typed {
            self.set_text("", window, cx);
        }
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
                    let call = store(cx).update(cx, |s, cx| s.call("POST", "/api/composer-history", Some(json!({"text": kept, "sessionId": this.id, "threadTitle": title})), cx));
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
        self.stop_armed = None;
        cx.notify();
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
        if self.listing(cx) {
            self.dismissed = self.trigger.take();
            self.answered();
            self.found.clear();
            cx.notify();
        } else if self.input.read(cx).has_inline_completion() {
            // The field's own ghost is what was on screen: once it dropped it (a caret move, a blur),
            // Escape is nobody's and goes on to mean what it always meant.
            self.drop_ending(cx);
            cx.notify();
        } else if self.live.read(cx).data.turn_active {
            self.ending = None;
            match &self.stop_armed {
                Some(armed) if armed.released => self.stop(window, cx),
                Some(_) => {}
                None => self.arm_stop(cx),
            }
        }
    }

    fn arm_stop(&mut self, cx: &mut Context<Self>) {
        let _lapse = cx.spawn(async move |this, cx| {
            platform::sleep(STOP_ARMED_MS, cx).await;
            let _ = this.update(cx, |this, cx| {
                this.stop_armed = None;
                cx.notify();
            });
        });
        self.stop_armed = Some(StopArmed { released: false, _lapse });
        cx.notify();
    }

    pub fn attach(&mut self, name: String, mime: String, bytes: Vec<u8>, cx: &mut Context<Self>) {
        // Windows copies a picture as a BMP, which no model reads.
        let (name, mime, bytes) = match (mime == "image/bmp").then(|| picture::from_bmp(&bytes)).flatten() {
            Some(png) => (picture::named(&name, false).0, "image/png".to_string(), png),
            None => (name, mime, bytes),
        };
        if let Some(file) = self.upload(name, mime, bytes, cx) {
            self.files.push(file);
            cx.notify();
        }
    }

    /// What was made of a picture takes its place among the files.
    fn replace(&mut self, id: &str, name: String, mime: String, bytes: Vec<u8>, cx: &mut Context<Self>) {
        let Some(at) = self.files.iter().position(|f| f.row.id == id) else { return };
        if let Some(file) = self.upload(name, mime, bytes, cx) {
            self.files[at] = file;
            cx.notify();
        }
    }

    /// A file on its way to the server. It hears how that went once it is among the others.
    fn upload(&self, name: String, mime: String, bytes: Vec<u8>, cx: &mut Context<Self>) -> Option<File> {
        let server = store(cx).read(cx).server().cloned()?;
        let row = AttachmentRef { id: new_id(), name: name.clone(), mime_type: mime.clone(), size: bytes.len() as u64 };
        let id = row.id.clone();
        let view = mime.starts_with("image/").then(|| ui::image_of(&mime, bytes.clone())).flatten();
        self.arrives(id.clone(), async move { net::upload(&server, id, name, mime, bytes).await }, cx);
        Some(File { row, done: None, view })
    }

    fn paste(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // A phone's files come by way of `pasting`.
        #[cfg(target_os = "android")]
        if crate::droid::files::paste() {
            return cx.stop_propagation();
        }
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

    #[cfg(not(any(target_family = "wasm", target_os = "android")))]
    pub fn pick_files(&mut self, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: true, prompt: Some("Attach".into()) });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = picked.await {
                let _ = this.update(cx, |this, cx| this.take_paths(&paths, cx));
            }
        })
        .detach();
    }

    #[cfg(not(any(target_family = "wasm", target_os = "android")))]
    fn take_photo(&mut self, _: &mut Context<Self>) {}

    #[cfg(any(target_family = "wasm", target_os = "android"))]
    fn take_photo(&mut self, cx: &mut Context<Self>) {
        let taken = crate::web::take_photo();
        cx.spawn(async move |this, cx| {
            for (name, mime, bytes) in taken.await {
                let _ = this.update(cx, |this, cx| this.attach(name, mime, bytes, cx));
            }
        })
        .detach();
    }

    #[cfg(any(target_family = "wasm", target_os = "android"))]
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

    /// The model, the effort and the mode as one line, which turns into the panel that sets them.
    fn config(&self, room: f32, drafted: f32, pilled: bool, ground: Hsla, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let (face, whole) = self.config.face(room - if pilled { 2. * PILL } else { 12. }, drafted, ground, window, cx).unwrap_or_else(|| (Empty.into_any_element(), String::new()));
        let config = self.config.clone();
        ui::Button::new("config").look(Look::Ghost).dim(Dim::Xs).tip(whole).w_auto().max_w_full().px(px(if pilled { PILL } else { 6. })).text_size(px(12.)).content(face).menu_from(From::BottomLeft, move |menu, _, cx| config.menu(menu, cx))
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
            let history = this.clone();
            menu.width(270.)
                .item(act("Attach files", i!("paperclip"), |this, _, cx| this.pick_files(cx)).keys("secondary-u"))
                .item(act("From library\u{2026}", i!("folder-open"), |this, window, cx| this.browse_library(window, cx)))
                .when(platform::coarse(), |m| m.item(act("Take a photo", i!("camera"), |this, _, cx| this.take_photo(cx))))
                .map(|m| screen::rows(m, &this, cx))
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
        let (next, caret) = self.input.update(cx, |input, _| {
            let (text, at) = (input.value().to_string(), input.cursor());
            let before = &text[..at];
            let open = if before.is_empty() || before.ends_with('\n') { "```\n" } else { "\n```\n" };
            let next = format!("{before}{open}\n```\n{}", &text[at..]);
            let caret = at + open.len();
            (next, caret)
        });
        self.put(next, caret, false, window, cx);
        self.input.update(cx, |input, cx| input.focus(window, cx));
        self.changed(window, cx);
    }

    fn browse_library(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let this = cx.entity().downgrade();
        // Once the menu has given the focus back, which is where the sheet returns it.
        window.defer(cx, move |window, cx| {
            crate::library::open(
                move |files, _, cx| {
                    let _ = this.update(cx, |this, cx| files.into_iter().for_each(|file| this.attach_kept(file, cx)));
                },
                window,
                cx,
            )
        });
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
        let written = self.text(cx);
        let text = sent::unquote(&written, &self.parked.parked);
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
                            if this.text(cx) == written {
                                this.set_text(better, window, cx);
                                // The flash that says the words landed, once the new ones are in.
                                this.landed = Some(this.landed.map_or(1, |n| n + 1));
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
    fn talk(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        use crate::voice;
        let Some(server) = store(cx).read(cx).server().cloned() else { return };
        let model = (!matches!(self.voice, Voice::On(_))).then(|| voice::model(cx));
        if let Err(why) = voice::claim(voice::Owner::Note) {
            return store(cx).update(cx, |s, cx| s.toast(Tone::Info, &why, "", cx));
        }
        self.voice = if model.is_some() { Voice::On(crate::platform::now_ms()) } else { Voice::Reading };
        cx.spawn_in(window, async move |this, cx| {
            let words = if let Some(model) = model {
                let model = model.await;
                // Ended before it began.
                if !this.update(cx, |this, _| matches!(this.voice, Voice::On(_))).unwrap_or(false) {
                    return;
                }
                voice::listen(model).await.map(|_| None)
            } else {
                match voice::heard().await {
                    Ok(voice::Heard::Words(words)) => Ok(Some(words)),
                    Ok(voice::Heard::Audio(clip)) => voice::transcribe(&server, &clip).await.map(Some),
                    Err(error) => Err(error),
                }
            };
            if !matches!(words, Ok(None)) {
                voice::release(voice::Owner::Note);
            }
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
            loop {
                match this.update(cx, |this, cx| {
                    cx.notify();
                    matches!(this.voice, Voice::On(_))
                }) {
                    Ok(true) => crate::platform::sleep(500, cx).await,
                    Ok(false) => break,
                    // The box went while it was listening, so nobody is left to end it.
                    Err(_) => {
                        voice::hush();
                        voice::release(voice::Owner::Note);
                        break;
                    }
                }
            }
        })
        .detach();
        cx.notify();
    }

    fn voice_key(&self, c: &Colors, cx: &Context<Self>) -> Option<AnyElement> {
        // A key that does nothing is worse than none.
        crate::voice::can().then(|| match self.voice {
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
        self.changed(window, cx);
    }

    /// Where the thread works. Until its first message is sent that can be chosen (`picks`); after that it
    /// is only said.
    /// It looks the same both ways but for the arrow, so nothing moves when it stops being a choice.
    fn place(&self, s: &Session, picks: bool, words: bool, pilled: bool, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let shared = store(cx);
        let store = shared.read(cx);
        let known = store.project(&s.project_id).map(|p| (p.name.clone(), p.cwd.clone()));
        let face = ui::project_face(&s.project_id, 14., cx);
        if !picks {
            let Some((name, cwd)) = known else { return Empty.into_any_element() };
            return row()
                .id("where")
                .flex_shrink_0()
                .h(px(24.))
                .px(px(if pilled { PILL } else { 4. }))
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
            .px(px(if pilled { PILL } else { 4. }))
            .text_size(px(12.))
            .tip(format!("Work in: {project}"))
            .content(row().gap(px(5.)).text_color(c.muted_fg).child(face).when(words, |d| d.child(div().max_w(px(118.)).truncate().child(project))).child(icon(i!("chevron-down"), 12., c.muted_fg)))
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

    /// Where it works on one side and what is true of it on the other, on the Strip layout's strip.
    /// `drafted` is how much of the draft is left.
    fn scope(&self, s: &Session, picks: bool, drafted: f32, words: bool, align: Align, cx: &mut Context<Self>) -> Div {
        let (others, window_) = self.readings(s, cx);
        let branch = self.branch(s, picks, cx).map(|r| Self::reading(r, true, cx).flex_shrink_1().min_w_0());
        let place = self.place(s, picks, true, false, cx);
        let gap = || div().flex_1();
        row()
            .w_full()
            .min_w_0()
            .gap(px(2.))
            .when(self.sharpening, |d| d.child(sharpening::note(&colors(cx))))
            .when(align == Align::End, |d| d.child(gap()))
            .child(place)
            .children(branch)
            // Of a strip it is all that goes, so there it fades by itself, and what follows it closes up.
            .when(drafted > 0., |d| d.child(self.isolate(s, true, cx).when(!picks, |b| b.overflow_hidden().max_w(px(96. * drafted)).opacity(drafted))))
            .when(align == Align::Split, |d| d.child(gap()))
            .children(others.into_iter().chain(window_).map(|r| Self::reading(r, words, cx)))
            .when(align == Align::Start, |d| d.child(gap()))
    }

    /// Without its words the mark says it by its colour, and the tip in full.
    fn isolate(&self, s: &Session, words: bool, cx: &App) -> ui::Button {
        let own = self.id.clone();
        let (says, tip) = if s.isolate { ("Worktree", "Runs in its own git worktree. Press to work in place") } else { ("In place", "Works in the project's folder. Press to use its own git worktree") };
        key("isolate", i!("folder-tree"), tip).dim(Dim::Xs).when(words, |b| b.label(says)).when(s.isolate, |b| b.tint(colors(cx).tint)).on_click(move |_, _, cx| {
            crate::store::store(cx).update(cx, |store, cx| store.edit_session(&own, |s| s.isolate = !s.isolate, cx))
        })
    }

    /// How long the message is, once that is worth knowing.
    fn length(&self, cx: &App) -> Option<(String, String)> {
        // With what the chips stand for.
        let text = sent::expand(&self.text(cx), &self.parked.parked);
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
/// The room at each end of a pill on the settings line. Its ground is only seen under the pointer.
const PILL: f32 = 8.;

#[cfg(test)]
thread_local! {
    /// How many times a box has been drawn.
    static DRAWN: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

impl Render for Composer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        #[cfg(test)]
        DRAWN.set(DRAWN.get() + 1);
        let c = colors(cx);
        let Some(s) = self.session(cx) else { return div().into_any_element() };
        let p = prefs::get(cx);
        let (look, sends, steers) = (p.composer.clone(), p.enter_sends, p.busy_steers);
        let live = self.live.read(cx);
        let (running, paused, failed, can_pause) = (live.data.turn_active, live.data.paused, live.data.paused_by_error, live.data.can_pause);
        let hint = if paused { "Send to continue the turn..." } else if running { "Queue a message..." } else { "Message the agent..." };
        let (opened, wide) = (self.opened, self.room.get());
        let shape = layout::Shape::of(&look, wide);
        self.input.update(cx, |input, cx| {
            input.set_placeholder(hint, window, cx);
            input.set_submit_on_enter(sends, cx);
            input.set_auto_grow(shape.least, if opened { ROWS.1 } else { ROWS.0 }, cx);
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
        let suggestions = self.suggestions(window, cx);
        let shells = self.shells(window, cx);
        let capture = self.capturing(window, cx);
        let waiting = self.waiting(cx);
        let strip = (queue.is_some() || shells.is_some() || capture.is_some() || waiting.is_some() || suggestions.is_some()).then(|| {
            // It floats over the box it belongs to, and is as tall as what it has to say.
            let panel = (waiting.is_some() || suggestions.is_some())
                .then(|| col().rounded(px(16.)).border_1().border_color(c.rim).bg(c.popover).overflow_hidden().shadow(shadow_card(&c)).children(waiting).children(suggestions));
            // What is queued stands on the page itself: each message is a card already.
            col().gap(px(8.)).pb(px(8.)).pt(px(24.)).children(queue).children(shells).children(capture).children(panel).into_any_element()
        });
        let strip = ui::springy("strip", strip, window, cx);
        let lit = crate::motion::follow("composer-lit", if focused { 1. } else { 0. }, crate::motion::QUICK, window, cx).clamp(0., 1.);
        let files: Vec<AnyElement> = self
            .files
            .iter()
            .enumerate()
            .map(|(n, f)| {
                let failed = matches!(f.done, Some(Err(_)));
                let thumb = f.view.clone().map(|image| img(image).size_full().rounded(px(7.)).object_fit(ObjectFit::Cover).into_any_element());
                ui::file_chip(("file", n), f.row.name.clone(), thumb, &c)
                    // Its keys stand at the end, closer to the edge than words do.
                    .pr(px(4.))
                    .when(failed, |d| d.text_color(c.destructive))
                    .when(f.done.is_none(), |d| d.child(ui::spinner(12., c.muted_fg)))
                    .when_some(f.done.as_ref().and_then(|r| r.as_ref().err()).cloned(), |d, e| d.child(e))
                    .when(picture::edits(&f.row.mime_type) && (f.view.is_some() && f.done.is_some() || matches!(f.done, Some(Ok(())))), |d| {
                        let (id, name, view) = (f.row.id.clone(), f.row.name.clone(), f.view.clone());
                        d.child(key(("file-edit", n), i!("crop"), "Crop or rotate").dim(Dim::Xs).size(px(18.)).on_click(cx.listener(move |_, _, window, cx| {
                            let (id, name, view, this) = (id.clone(), name.clone(), view.clone(), cx.entity().downgrade());
                            window.defer(cx, move |window, cx| picture::open(id, name, view, this, window, cx));
                        })))
                    })
                    .child(key(("file-x", n), i!("x"), "Remove").dim(Dim::Xs).size(px(18.)).on_click(cx.listener(move |this, _, _, cx| {
                        this.files.remove(n);
                        cx.notify();
                    })))
                    .into_any_element()
            })
            .collect();
        // Room for words beside the marks, and for the verb on Send.
        let (worded, verbed) = (wide >= 608., match shape.frame.send_label { SendLabel::Always => true, SendLabel::Never => false, SendLabel::Auto => wide >= 544. });
        let (round, desk, stripped) = (shape.round, shape.is(Layout::Desk), shape.is(Layout::Strip));
        // Once its message is sent it is a thread, though the server has not answered yet. What only a
        // draft has leaves then, while the box goes to the foot of the page. The rest is the same in both.
        let unsent = s.draft && !running;
        self.began |= s.draft;
        let drafted = crate::motion::arrive("drafted", if s.draft { 1. } else { 0. }, if unsent { 1. } else { 0. }, crate::motion::GLIDE, window, cx).clamp(0., 1.);
        // The strip stands on the box, or under it. Every other layout says the same in the box's own row.
        let band = stripped.then(|| self.scope(&s, unsent, drafted, worded && look.strip_labels, look.strip_align, cx));
        let (joined, below) = (stripped && look.strip_joined, stripped && look.strip_below);
        let band = band.map(|band| {
            let corner = px(round);
            band.min_h(px(34.)).px(px(8.)).py(px(4.)).bg(c.shelf).border_1().border_color(c.rim).map(|d| match (joined, below) {
                (false, _) => d.rounded(corner),
                (true, false) => d.rounded_t(corner).border_b_0(),
                (true, true) => d.rounded_b(corner).border_t_0(),
            })
        });
        let (others, ring) = if stripped { (Vec::new(), None) } else { self.readings(&s, cx) };
        // On a line of its own a share has room to say what it is a share of.
        let named = |r: readings::Reading, from: f32| if shape.is(Layout::Line) && wide >= from { r.named() } else { r };
        let others: Vec<_> = others.into_iter().map(|r| named(r, 700.)).collect();
        let ring = ring.map(|r| named(r, 780.));
        // A desk has a line for each of them.
        let slot = if desk { shape.column - 20. } else { self.slot.get() };
        // What the slot cannot hold beside the settings goes to the list of readings instead.
        let branch = if stripped { None } else { self.branch(&s, unsent, cx) };
        let pills = shape.pills();
        let reading = |r: readings::Reading, words: bool, cx: &App| Self::reading(r, words, cx).when(pills, |b| b.px(px(PILL)));
        // A draft is asked where it works, so that is there at any width; on a phone by its mark, as a thread's is.
        let named = desk || slot >= if unsent { 360. } else { 420. };
        let place = (!stripped && (desk || unsent || slot >= 230.)).then(|| self.place(&s, unsent, named, pills, cx));
        let isolate = (!stripped && drafted > 0.).then(|| (self.isolate(&s, desk || slot >= 540., cx), drafted));
        let mut said = 0.;
        // A pill has more room at its ends, and stands further from the next.
        let apart = |ends: f32| if pills { 2. * (PILL - ends) + 4. } else { 0. };
        if place.is_some() && !desk {
            said += if named { store(cx).read(cx).project(&s.project_id).map_or(0., |p| (p.name.chars().count() as f32 * 6.6).min(118.)) + 32. } else { 26. };
            said += if unsent { 17. } else { 0. } + apart(4.);
        }
        if isolate.is_some() && !desk {
            said += drafted * (if slot >= 540. { 86. } else { 26. } + if pills { 4. } else { 0. });
        }
        let (branch, mut folded) = if desk || slot >= if unsent { 440. } else { 300. } { (branch, Vec::new()) } else { (None, branch.into_iter().collect::<Vec<_>>()) };
        if let Some(b) = branch.as_ref().filter(|_| !desk) {
            said += b.wide() + 6. + apart(5.);
        }
        if said > 0. && !pills {
            // The line between where it works and the settings.
            said += 13.;
        }
        let branch = branch.map(|b| reading(b, true, cx));
        let shown: Vec<ui::Button> = if worded || desk { others.into_iter().map(|r| reading(r, !desk || look.desk.names, cx)).collect() } else { folded.extend(others); Vec::new() };
        let more = (!folded.is_empty()).then(|| Self::folded_readings(folded));
        let ground = match shape.layout {
            // It lies on the page itself.
            _ if pills => c.background,
            Layout::Terminal | Layout::Desk => c.shelf,
            _ => c.composer,
        };
        let settings = self.config(slot - said, drafted, pills, ground, window, cx).into_any_element();
        let length = self.length(cx).filter(|_| worded);
        let stacked = shape.is(Layout::Line) && {
            let voice = match self.voice { Voice::On(_) => 64., _ if crate::voice::can() => 28., _ => 0. };
            let turn = if running { 28. } else { 0. } + if can_pause && (running || paused) { 28. } else { 0. };
            self.opened || !self.files.is_empty() || !layout::beside(&self.text(cx), &shape, wide, voice + turn, verbed, window)
        };
        let over = self.opened || lines_in(&self.text(cx), wide - shape.taken) > ROWS.0;
        let (room, held) = (self.room.clone(), self.slot.clone());
        let add = self.add_menu(full, cx).into_any_element();
        let enhance = key("enhance", i!("sparkles"), "Sharpen this prompt")
            .dim(Dim::Xs)
            .busy(self.sharpening)
            .when(self.sharpening, |b| b.tint(c.tint).tip("Enhancing the prompt\u{2026}"))
            .alive()
            .disabled(self.is_empty(cx) && !self.sharpening)
            .on_click(cx.listener(|this, _, window, cx| this.enhance(window, cx)))
            .into_any_element();
        let verb = if paused { "Continue" } else if running && steers { "Steer" } else if running { "Queue" } else { "Send" };
        let told = !shown.is_empty() || more.is_some() || ring.is_some() || length.is_some() || self.sharpening;
        let readings = row()
            .flex_shrink_0()
            .gap(px(4.))
            .when(self.sharpening, |d| d.child(sharpening::note(&c)))
            .children(shown)
            .children(more)
            .children(ring.map(|r| reading(r, true, cx)))
            .children(length.map(|(says, tip)| div().id("length").px(px(if pills { PILL } else { 4. })).child(says).tooltip(ui::tip_of(tip))));
        let voice = self.voice_key(&c, cx);
        let acts = over || voice.is_some() || running || can_pause && paused;
        let keys = row()
            .flex_shrink_0()
            .gap(px(4.))
            .when(over, |d| {
                d.child(key("open-box", if opened { i!("minimize-2") } else { i!("maximize-2") }, if opened { "Collapse the box" } else { "Expand the box" }).dim(Dim::Xs).when(opened, |b| b.tint(c.tint)).on_click(cx.listener(|this, _, _, cx| {
                    this.opened = !this.opened;
                    cx.notify();
                })))
            })
            .children(voice)
            .when(can_pause && (running || paused), |d| {
                d.child(key("pause", if paused { i!("play") } else { i!("pause") }, if failed { "Continue. Change the model first if the same one will fail again" } else if paused { "Resume" } else { "Pause at the next step" }).dim(Dim::Xs).when(paused, |b| b.tint(c.tint)).on_click(cx.listener(move |this, _, _, cx| {
                    if paused { this.act("resume", json!({}), "Couldn't continue the turn", cx) } else { this.act("pause", json!({}), "Couldn't pause the turn", cx) }
                })))
            })
            .when(running, |d| d.child(key("stop", i!("square"), "Stop").dim(Dim::Xs).when(self.stop_armed.is_some(), |b| b.look(Look::Danger).label("Esc again to stop")).on_click(cx.listener(|this, _, window, cx| this.stop(window, cx)))));
        // It is there before anything is written, so it never moves under the finger that aims at it.
        let send = ui::Button::new("send")
                    // It takes its colour once there is something to send.
                    .look(if full || self.sending { Look::Primary } else { Look::Secondary })
                    .trailing(i!("arrow-up"))
                    .tip(if paused { "Continue the turn with this".into() } else if running { format!("{verb}. {} does the other", ui::chord("secondary-enter")) } else { format!("Send ({})", ui::chord(if sends { "enter" } else { "secondary-enter" })) })
                    .busy(self.sending)
                    .disabled(!full)
                    .on_click(cx.listener(|this, _, window, cx| this.send(false, window, cx)));
        let shade = match shape.frame.elevation {
            Elevation::Flat => Vec::new(),
            Elevation::Raised => shadow_card(&c).into_iter().chain([BoxShadow::new(px(0.), px(18.), black().opacity(0.14 * lit)).blur_radius(px(40.)).spread_radius(px(-18.))]).collect(),
            Elevation::Lifted => shadow_card(&c).into_iter().chain([BoxShadow::new(px(0.), px(24.), black().opacity(0.34)).blur_radius(px(48.)).spread_radius(px(-22.))]).collect(),
        };
        let edge = if shape.frame.accent { c.primary.opacity(0.55) } else { c.ring.opacity(0.34) };
        // The enhancer's own reply on the box: an accent edge that breathes, and a wash just inside it.
        let glow = crate::motion::follow("sharpening-glow", if self.sharpening { 1. } else { 0. }, crate::motion::GLIDE, window, cx).clamp(0., 1.);
        // A Page layout has no box to draw an edge on, so only its words wear the sweep.
        let sharpened_edge = (glow > 0.001 && !shape.is(Layout::Page)).then(|| sharpening::Edge::new(glow, round, &c));
        let worn = ((running || can_pause && paused) && look.on_box()).then(|| run::on_box(&look, paused, round));
        let card = col()
            .relative()
            .w_full()
            .min_w_0()
            .rounded(px(round))
            // Its edge is the one every card has. Written in, it only says so quietly, and stands higher.
            .when(!shape.is(Layout::Page), |d| d.bg(c.composer.opacity(0.82)).border_1().border_color(ui::blend(c.rim, edge, lit)).shadow(shade))
            .drag_over::<ExternalPaths>(move |s, _, _, _| s.border_color(c.tint).bg(c.tint.opacity(0.08)))
            .on_drop(cx.listener(|this, paths: &ExternalPaths, _, cx| this.take_paths(paths.paths(), cx)))
            .children(worn)
            .children(sharpened_edge);
        let (letters, line) = shape.letters;
        let written = col()
            .min_w_0()
            .debug_selector(|| "composer-words".into())
            .when(!files.is_empty(), |d| d.child(row().flex_wrap().gap(px(4.)).px(px(4.)).pt(px(2.)).children(files)))
            .child({
                // What is written here becomes the message, and what is taken back comes home here.
                let said = self.text(cx);
                let (wide, high) = (crate::theme::composer_width(), px(220.));
                let face = crate::motion::Face::new(round, c.composer, move |_, _| div().max_w(wide).max_h(high).px(px(16.)).pt(px(6.)).text_size(px(letters)).line_height(px(line)).child(said.clone()).into_any_element());
                let field = div()
                    // The words start where the marks under them do.
                    .mx(px(-4.))
                    // On one line with the keys they stand in the middle, as those do.
                    .pt(px(if shape.is(Layout::Line) { 0. } else { 2. }))
                    .text_size(px(letters))
                    .line_height(px(line))
                    .capture_action(cx.listener(|this, _: &input::MoveUp, window, cx| {
                        if this.suggesting() {
                            this.step(-1, cx);
                            cx.stop_propagation();
                        } else if this.walk(true, window, cx) {
                            cx.stop_propagation();
                        }
                    }))
                    .capture_action(cx.listener(|this, _: &input::MoveDown, window, cx| {
                        if this.suggesting() {
                            this.step(1, cx);
                            cx.stop_propagation();
                        } else if this.walk(false, window, cx) {
                            cx.stop_propagation();
                        }
                    }))
                    // It ends here: a browser that is told nobody took the key sends a second one, and by
                    // then the list is closed and the message would leave.
                    .capture_action(cx.listener(|this, enter: &input::Enter, window, cx| {
                        if this.suggesting() && !enter.shift {
                            this.accept(this.selected, window, cx);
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
                    // Said outright: what stands before the box in the order of the Tab key may be anything.
                    .capture_action(cx.listener(|this, _: &input::OutdentInline, window, cx| {
                        if crate::asks::focus_first(&this.live, window, cx) {
                            cx.stop_propagation();
                        }
                    }))
                    .capture_action(cx.listener(|this, _: &input::Escape, window, cx| {
                        this.escape(window, cx);
                        cx.stop_propagation();
                    }))
                    .capture_key_up(cx.listener(|this, e: &KeyUpEvent, _, _| {
                        if e.keystroke.key == "escape"
                            && let Some(armed) = &mut this.stop_armed
                        {
                            armed.released = true;
                        }
                    }))
                    .capture_action(cx.listener(|this, _: &input::Paste, window, cx| this.paste(window, cx)))
                    .child(ui::edited(self.input.focus_handle(cx), self.field(&s, letters, cx).text_size(px(letters)).when(shape.mono, |f| f.font_family(crate::theme::MONO))));
                // What the enhancer has on it: a band of light across the words while the rewrite is
                // out, and a short flash where the better ones land.
                let swept = (glow > 0.001).then(|| sharpening::Sweep::new(glow, &c));
                let landed = sharpening::landed("composer-landed", self.landed, &c, window, cx);
                div()
                    .relative()
                    .min_w_0()
                    .child(crate::motion::landing(("words", &self.id), "", face, field))
                    .children(swept)
                    .children(landed)
            });
        let parts = layout::Parts {
            card,
            written,
            add,
            enhance,
            place,
            branch,
            lead: self.began.then(|| self.lead.clone()),
            isolate,
            settings,
            readings: (readings, told),
            keys: (keys, acts),
            send: send.debug_selector(|| "composer-send".into()),
            verb,
            verbed,
            wide,
            slot: held,
            stacked,
            wanted: focused || full || running || paused || self.near || crate::float::open() || chips::press::entered("Composer", window),
            writing: !self.is_empty(cx),
            lit,
            joined: (joined && !below, joined && below),
        };
        let body = layout::arrange(shape, &look, parts, &c, window, cx);
        let apart = stripped && !look.strip_joined;
        let (over_box, under_box) = if below { (None, band) } else { (band, None) };
        let whole = col()
            .id("composer")
            .key_context(chips::press::named("Composer"))
            .debug_selector(|| "composer".into())
            .relative()
            .w_full()
            // A press on its own room goes to the box, and never to the thread drawn under it. Scroll still does.
            .block_mouse_except_scroll()
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| {
                if !window.default_prevented() {
                    this.focus(window, cx);
                }
            }))
            .on_hover(cx.listener(|this, on: &bool, _, cx| {
                this.near = *on;
                cx.notify();
            }))
            .child(layout::seen(room))
            .child(strip)
            .children(over_box.map(|b| b.when(apart, |d| d.mb(px(8.)))))
            .child(body)
            .children(under_box.map(|b| b.when(apart, |d| d.mt(px(8.)))))
            .child({
                let tall = self.tall.clone();
                canvas(move |bounds, window, _| {
                    if tall.replace(bounds.size.height) != bounds.size.height {
                        window.request_animation_frame();
                    }
                }, |_, _, _, _| {}).absolute().inset_0()
            });
        if self.stands.get() { div().relative().size_full().child(whole.absolute().bottom_0().left_0()).into_any_element() } else { whole.into_any_element() }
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

    /// The key that picks from the list is used up by it, or a browser sends another that sends the message.
    #[gpui_kit::test]
    fn enter_on_a_suggestion_only_picks_it(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            let shared = crate::store::init(cx);
            shared.update(cx, |s, _| s.sessions.push(Session { id: "picks".into(), ..Default::default() }));
        });
        let (view, cx) = cx.add_window_view(|window, cx| crate::thread::ThreadView::new("picks".into(), window, cx));
        cx.run_until_parked();
        let composer = view.read_with(cx, |view, _| view.composer.clone());
        composer.update_in(cx, |this, window, cx| {
            this.set_text("read @ma", window, cx);
            this.trigger = trigger("read @ma", 8);
            this.found = vec![Suggestion::new("Files", i!("file-text"), "main.rs", "src", "@src/main.rs ")];
            cx.notify();
        });
        cx.run_until_parked();
        let press = KeyDownEvent { keystroke: Keystroke::parse("enter").unwrap(), is_held: false, prefer_character_input: false };
        let passed_on = cx.update(|window, cx| window.dispatch_event(PlatformInput::KeyDown(press), cx).propagate);
        cx.run_until_parked();
        assert!(!passed_on);
        composer.read_with(cx, |this, cx| {
            assert_eq!(this.text(cx), "read @src/main.rs ");
            assert!(!this.sending && !this.suggesting());
        });
    }

    /// A page that scrolls is drawn in every frame, and the box at its foot is not. What it tells its field
    /// while it is drawn must not have it drawn once more.
    #[gpui_kit::test]
    fn a_page_that_moves_leaves_the_box_as_it_was_drawn(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            let shared = crate::store::init(cx);
            shared.update(cx, |s, _| s.sessions.push(Session { id: "still".into(), ..Default::default() }));
        });
        let (view, cx) = cx.add_window_view(|window, cx| crate::thread::ThreadView::new("still".into(), window, cx));
        let page = |frames: usize, cx: &mut gpui_kit::VisualTestContext| {
            let before = DRAWN.get();
            for _ in 0..frames {
                view.update(cx, |_, cx| cx.notify());
                cx.run_until_parked();
            }
            DRAWN.get() - before
        };
        assert!(DRAWN.get() > 0);
        // Its height is known once it has been drawn.
        page(5, cx);
        assert_eq!(page(10, cx), 0);
        // Told something new, it is drawn once for that.
        let before = DRAWN.get();
        view.update(cx, |view, cx| view.composer.update(cx, |_, cx| cx.notify()));
        cx.run_until_parked();
        page(10, cx);
        assert_eq!(DRAWN.get() - before, 1);
    }

    /// Whatever stands between them, Shift+Tab goes from the message to the question that waits, and is nothing special without one.
    #[gpui_kit::test]
    fn shift_tab_goes_to_the_question_that_waits(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            let shared = crate::store::init(cx);
            shared.update(cx, |s, _| s.sessions.push(Session { id: "waits".into(), ..Default::default() }));
        });
        let (view, cx) = cx.add_window_view(|window, cx| crate::thread::ThreadView::new("waits".into(), window, cx));
        cx.run_until_parked();
        let own = view.read_with(cx, |view, cx| view.composer.read(cx).input.focus_handle(cx));
        cx.simulate_keystrokes("shift-tab");
        assert!(cx.update(|window, _| own.is_focused(window)), "nothing waits, and this window has no order of its own");
        view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                live.data.permissions = ["a", "b"].map(|id| crate::fold::Ask { request_id: id.into(), request: json!({"toolCall": {"title": "Run it"}, "options": [{"optionId": "once", "name": "Allow", "kind": "allow_once"}]}), from: None }).into();
                cx.notify();
            });
        });
        cx.run_until_parked();
        assert!(cx.update(|window, _| own.is_focused(window)), "it waits to be asked for");
        cx.simulate_keystrokes("shift-tab");
        let first = view.read_with(cx, |view, cx| view.asks[0].read(cx).focus.clone());
        assert!(cx.update(|window, _| first.is_focused(window)));
    }

    /// A press on the box's own room goes to the box rather than to what is drawn under it, and puts the caret in it.
    #[gpui_kit::test]
    fn pressing_the_boxes_empty_room_focuses_it(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            let shared = crate::store::init(cx);
            shared.update(cx, |s, _| s.sessions.push(Session { id: "room".into(), ..Default::default() }));
        });
        let (view, cx) = cx.add_window_view(|window, cx| crate::thread::ThreadView::new("room".into(), window, cx));
        cx.run_until_parked();
        let own = view.read_with(cx, |view, cx| view.composer.read(cx).input.focus_handle(cx));
        cx.update(|window, cx| window.blur(cx));
        let whole = cx.debug_bounds("composer").expect("the box is drawn");
        // Its corner is padding, with no control in it.
        cx.simulate_click(point(whole.left() + px(2.), whole.top() + px(2.)), Modifiers::default());
        assert!(cx.update(|window, _| own.is_focused(window)), "a press on the box's room left the caret outside it");
    }

    /// A new tab's box is the thread's: sending its first message changes nothing about its shape.
    #[gpui_kit::test]
    fn a_draft_has_the_box_its_thread_has(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        for (n, layout) in [Layout::Card, Layout::Strip, Layout::Line, Layout::Page, Layout::Terminal, Layout::Dock, Layout::Desk].into_iter().enumerate() {
            let [draft, thread] = [true, false].map(|draft| {
                let id = format!("same-{n}-{draft}");
                cx.update(|cx| {
                    prefs::pretend(prefs::Prefs { composer: prefs::ComposerLook { layout: Some(layout), ..Default::default() }, ..Default::default() }, cx);
                    store(cx).update(cx, |s, _| s.sessions.push(Session { id: id.clone(), draft, ..Default::default() }));
                });
                let (view, cx) = cx.add_window_view(|window, cx| crate::thread::ThreadView::new(id, window, cx));
                for _ in 0..4 {
                    view.update(cx, |view, cx| view.composer.update(cx, |_, cx| cx.notify()));
                    cx.run_until_parked();
                }
                let (whole, words) = (cx.debug_bounds("composer").unwrap(), cx.debug_bounds("composer-words").unwrap());
                (whole.size.height, words.top() - whole.top())
            });
            // A desk gives each thing a line, and a draft has one more: in place or in a worktree.
            let thread = if layout == Layout::Desk { (thread.0 + gpui_kit::px(29.), thread.1) } else { thread };
            assert_eq!(draft, thread, "{layout:?}");
        }
    }
}
