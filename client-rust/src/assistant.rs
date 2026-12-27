//! The assistant: a small conversation that drives the app and the server for you. It is a helper on
//! the server and never a thread, and what it cannot undo waits for a click here.
//!
//! It is an island at the foot of the window, dark over a light page too: a pill while it works, a
//! card with the last turn, or the whole conversation. The web client's is the same one
//! (client/src/components/assistant).

use crate::theme::px;
use crate::{
    builder::{
        chat::Chat,
        ink::Ink,
        said::{self, list, text, tool_of},
    },
    chips::press,
    dock::{self, Current},
    i, keys,
    motion::{self, Feel},
    net,
    openui::Say,
    platform,
    prefs::{self, ThemeChoice},
    route::Route,
    store::{Tone, store},
    theme::{self, Colors, colors, mix, oklch},
    ui::{self, Dim, Look, button, col, icon, key, row},
    voice::{self, Heard, Owner},
};
use futures::StreamExt;
use gpui_kit::{component::input::{self, InputEvent, Textarea, TextareaState}, prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{cell::Cell, collections::VecDeque, f32::consts::TAU, rc::Rc, time::Duration};

/// How much of it there is.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Size {
    /// One line: what it is doing.
    Pill,
    /// The last turn.
    Card,
    /// All that was said.
    Open,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Phase {
    Idle,
    Opening,
    Listening,
    Reading,
    Thinking,
    Working,
    Waiting,
    Done,
    Failed,
}

impl Phase {
    fn says(self) -> &'static str {
        match self {
            Phase::Idle => "Ask the harness",
            Phase::Opening => "Opening the microphone",
            Phase::Listening => "Listening",
            Phase::Reading => "Turning speech into text",
            Phase::Thinking => "Thinking",
            Phase::Working => "Working",
            Phase::Waiting => "Waiting for you",
            Phase::Done => "Done",
            Phase::Failed => "Something went wrong",
        }
    }
}

/// How it was asked for, which says how it listens.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Via {
    /// To write in.
    Words,
    /// A press: it listens until a pause or another press.
    Key,
    /// A chord that is still down: it listens until that comes up.
    Hold,
    /// The phone was moved, perhaps without looking at it.
    #[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
    Motion,
}

/// What it does with the microphone.
enum Ear {
    Off,
    On(Listening),
    /// What was said is being turned into words.
    Reading,
}

struct Listening {
    /// The microphone is open. The browser may be asking for leave first.
    open: bool,
    since: i64,
    /// A pause ends it.
    free: bool,
    pause: voice::Pause,
    /// How loud it was lately, the newest last.
    bars: VecDeque<f32>,
    /// The same, slower, for the light.
    light: f32,
    beats: u32,
}

/// Bars in its meter.
const BARS: usize = 24;
/// A chord that comes up sooner was a tap: it is there to write in.
const TAP: i64 = 350;
/// The browser's own recognition does not say how loud it is, so its pause is one between phrases.
const PHRASE: i64 = 1_800;

/// The island turning from one size into another. It lands exactly, with no swing at the end.
const ISLAND: Feel = Feel(0.31, 1.);
/// How tall the line along its top is, which is all there is of a pill.
const HEAD: f32 = 44.;
/// Between it and the edges of the window.
const GUTTER: f32 = 12.;
const FOOT: f32 = 16.;
/// How long an answer nobody is pointing at stays before it folds into the pill.
const FOLD: Duration = Duration::from_secs(8);

pub struct Assistant {
    session: Option<String>,
    chat: Chat,
    /// What waits for a yes: the call, and what it would do.
    approvals: Vec<(String, String)>,
    /// Pages the last turn turned the tab in front to, to go back from.
    opened: Vec<String>,
    input: Entity<TextareaState>,
    focus: FocusHandle,
    running: bool,
    /// Something was asked since the app started. A conversation read back is not one that just ended.
    asked: bool,
    size: Size,
    /// Whether it was drawn with its box to write in.
    writes: bool,
    near: bool,
    folding: Option<Task<()>>,
    scroll: ScrollHandle,
    /// It stays at the end as more is written, until the reader goes up.
    pinned: bool,
    /// How tall what is in it is, as it was last laid out.
    tall: Rc<Cell<f32>>,
    stream: Option<Task<()>>,
    ear: Ear,
    hearing: Option<Task<()>>,
    /// The chord that asked for it is still down.
    held: bool,
    window: AnyWindowHandle,
    /// How much of it is there, and whether it is wanted. The shell says, because it also takes it away.
    pub shown: Cell<(f32, bool)>,
}

pub enum AssistantEvent {
    Close,
}
impl EventEmitter<AssistantEvent> for Assistant {}

/// What the app in front of the reader can be asked to do.
/// Its name, what a step that runs it is called, what it does, and what it takes.
const PAGE_TOOLS: &[(&str, &str, &str, &str)] = &[
    ("app_state", "Looking at the screen", "What is on screen: the page in front, every tab, the theme.", "{}"),
    ("app_open", "Opening a page", "Open a path in the tab in front, or in a new one.", r#"{"path":{"type":"string"},"newTab":{"type":"boolean"}}"#),
    ("app_shortcut", "Running a shortcut", "Run one of the app's shortcuts by id. app_shortcuts lists them.", r#"{"id":{"type":"string"}}"#),
    ("app_shortcuts", "Reading the shortcuts", "Every shortcut's id, name and keys.", "{}"),
    ("theme_mode", "Switching light and dark", "Light, dark, or the system's.", r#"{"mode":{"type":"string","enum":["light","dark","system"]}}"#),
    ("theme_wear", "Changing the theme", "Put on a colour theme by id. theme_list lists them.", r#"{"id":{"type":"string"}}"#),
    ("theme_list", "Reading the themes", "The colour themes there are.", "{}"),
    ("text_size", "Changing the text size", "The app's text size in percent, 80 to 140.", r#"{"percent":{"type":"integer"}}"#),
    ("composer_write", "Writing in the message box", "Put words in the open thread's message box, unsent.", r#"{"text":{"type":"string"}}"#),
];

fn help(request: &Value) -> Value {
    let describe = |(name, _, about, props): &(&str, &str, &str, &str), whole: bool| {
        let mut v = json!({"name": name, "description": about});
        if whole {
            v["inputSchema"] = json!({"type": "object", "properties": serde_json::from_str::<Value>(props).unwrap_or_default()});
        }
        v
    };
    if let Some(name) = request["tool"].as_str() {
        return PAGE_TOOLS.iter().find(|t| t.0 == name).map_or(json!({"error": "no such tool"}), |t| describe(t, true));
    }
    let needle = request["search"].as_str().unwrap_or("").to_lowercase();
    let tools: Vec<Value> = PAGE_TOOLS.iter().filter(|t| format!("{} {}", t.0, t.2).to_lowercase().contains(&needle)).map(|t| describe(t, false)).collect();
    json!({"tools": tools})
}

/// Run one page tool. An error goes back to the model in words it can act on.
fn run(request: &Value, window: &mut Window, cx: &mut App) -> Result<Value, String> {
    if request["kind"] == "help" {
        return Ok(help(request));
    }
    let args = &request["args"];
    let text = |key: &str| args[key].as_str().map(str::to_string).ok_or_else(|| format!("{key} is required"));
    match request["tool"].as_str().unwrap_or_default() {
        "app_state" => {
            let dock = cx.try_global::<Current>().map(|d| d.0.clone()).ok_or("no page is open")?;
            let (front, tabs) = dock.read(cx).describe(cx);
            let p = prefs::get(cx);
            Ok(json!({"front": front, "tabs": tabs, "theme": p.color_theme, "dark": colors(cx).dark, "textSize": p.text_size}))
        }
        "app_open" => {
            let path = text("path")?;
            let route = Route::parse(&path);
            if matches!(route, Route::Missing(_)) {
                return Err(format!("{path} is not a page of this app"));
            }
            dock::navigate(route, args["newTab"] == true, window, cx);
            Ok(json!({"opened": path}))
        }
        "app_shortcuts" => Ok(keys::ACTIONS.iter().map(|s| json!({"id": s.id, "name": s.label, "keys": keys::chord_of(s, cx)})).collect()),
        "app_shortcut" => {
            let id = text("id")?;
            let shortcut = keys::ACTIONS.iter().find(|s| s.id == id).filter(|s| !matches!(s.id, "quit" | "assistant")).ok_or("no such shortcut")?;
            window.dispatch_action((shortcut.make)(), cx);
            Ok(json!({"ran": shortcut.label}))
        }
        "theme_mode" => {
            let mode = match text("mode")?.as_str() {
                "light" => ThemeChoice::Light,
                "dark" => ThemeChoice::Dark,
                "system" => ThemeChoice::System,
                _ => return Err("mode is light, dark or system".into()),
            };
            prefs::update(cx, |p| p.theme = mode);
            Ok(json!({"ok": true}))
        }
        "theme_list" => Ok(std::iter::once(json!({"id": "default", "name": "Default"})).chain(theme::BUILTIN.iter().map(|t| json!({"id": t["id"], "name": t["name"], "note": t["note"]}))).collect()),
        "theme_wear" => {
            let id = text("id")?;
            if id != "default" && !theme::BUILTIN.iter().any(|t| t["id"] == *id) {
                return Err("no such theme".into());
            }
            prefs::update(cx, |p| p.color_theme = id);
            Ok(json!({"ok": true}))
        }
        "text_size" => {
            let percent = args["percent"].as_u64().ok_or("percent is required")?;
            prefs::update(cx, |p| p.text_size = percent.clamp(80, 140) as u32);
            Ok(json!({"ok": true}))
        }
        "composer_write" => {
            let words = text("text")?;
            let thread = cx.try_global::<Current>().and_then(|d| d.0.read(cx).thread()).ok_or("no thread is open")?;
            let composer = thread.read(cx).composer.clone();
            composer.update(cx, |c, cx| c.set_text(&words, window, cx));
            Ok(json!({"ok": true}))
        }
        other => Err(format!("{other} is not one of the app's tools")),
    }
}

impl Assistant {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(1, 5).submit_on_enter(true).placeholder("Ask, or tell me what to do"));
        cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { shift: false, .. } => this.send(window, cx),
            InputEvent::Change => cx.notify(),
            _ => {}
        })
        .detach();
        let mut this = Self {
            session: None,
            chat: Chat::default(),
            approvals: Vec::new(),
            opened: Vec::new(),
            input,
            focus: cx.focus_handle(),
            running: false,
            asked: false,
            size: Size::Card,
            writes: true,
            near: false,
            folding: None,
            scroll: ScrollHandle::new(),
            pinned: true,
            tall: Default::default(),
            stream: None,
            ear: Ear::Off,
            hearing: None,
            held: false,
            window: window.window_handle(),
            shown: Cell::new((0., true)),
        };
        this.restore(cx);
        this
    }

    /// It was asked for: to listen, or to end what it hears and send that, or to be written in.
    pub fn summoned(&mut self, via: Via, window: &mut Window, cx: &mut Context<Self>) {
        // A chord that is held down says itself again.
        if self.held {
            return;
        }
        let ending = matches!(self.ear, Ear::On(_));
        if via == Via::Hold {
            self.held = true;
            let up = voice::let_go();
            cx.spawn_in(window, async move |this, cx| {
                let down = up.await;
                let _ = this.update_in(cx, |this, window, cx| {
                    this.held = false;
                    if ending || !matches!(this.ear, Ear::On(_)) {
                        return;
                    }
                    if down < TAP {
                        this.hush(cx);
                        this.write(window, cx);
                    } else {
                        this.finish(window, cx);
                    }
                });
            })
            .detach();
        }
        if ending {
            return self.finish(window, cx);
        }
        let free = via != Via::Hold && prefs::get(cx).assistant_pauses;
        if via == Via::Words || !self.listen(free, window, cx) {
            return self.write(window, cx);
        }
        if via == Via::Motion {
            voice::chirp();
        }
    }

    /// There is a box to write in, and it is being written in.
    fn write(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.size == Size::Pill {
            self.size = Size::Card;
        }
        self.writes = true;
        self.input.update(cx, |i, cx| i.focus(window, cx));
        self.linger(cx);
        cx.notify();
    }

    // ---- what it hears ----

    fn listen(&mut self, free: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !matches!(self.ear, Ear::Off) {
            return true;
        }
        if let Err(why) = voice::claim(Owner::Assistant) {
            store(cx).update(cx, |s, cx| s.toast(Tone::Info, &why, "", cx));
            return false;
        }
        const LANE: &str = "/api/transcription";
        let known = crate::pages::fetch(LANE, cx).map(|v| v["default"].is_object());
        let lookup = known.is_none().then(|| store(cx).update(cx, |s, cx| s.call("GET", LANE, None, cx)));
        self.ear = Ear::On(Listening { open: false, since: platform::now_ms(), free, pause: Default::default(), bars: VecDeque::from([0.; BARS]), light: 0.3, beats: 0 });
        self.folding = None;
        if self.size != Size::Open {
            self.size = Size::Pill;
        }
        // The keys reach it, and a phone's keyboard stays away.
        window.focus(&self.focus, cx);
        self.hearing = Some(cx.spawn_in(window, async move |this, cx| {
            let model = match lookup {
                Some(call) => call.await.is_ok_and(|v| v["default"].is_object()),
                None => known.unwrap_or(false),
            };
            if let Err(why) = voice::listen(model).await {
                let _ = this.update_in(cx, |this, window, cx| this.deaf(&why, window, cx));
                return;
            }
            voice::buzz(&[12]);
            let _ = this.update(cx, |this, cx| {
                if let Ear::On(l) = &mut this.ear {
                    (l.open, l.since) = (true, platform::now_ms());
                }
                cx.notify();
            });
            while this.update_in(cx, |this, window, cx| this.hears(window, cx)).unwrap_or(false) {
                platform::sleep(33, cx).await;
            }
        }));
        cx.notify();
        true
    }

    /// One look at how loud it is. Gives whether it goes on listening.
    fn hears(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Ear::On(l) = &mut self.ear else { return false };
        let level = voice::level();
        l.beats += 1;
        l.bars.pop_front();
        l.bars.push_back(level.unwrap_or(0.));
        l.light += (0.35 + level.unwrap_or(0.25) * 0.9 - l.light) * 0.28;
        let paused = match level {
            Some(level) => l.pause.over(level, platform::now_ms()),
            None => voice::silent().is_some_and(|ms| ms >= PHRASE),
        };
        if voice::over() || l.free && paused {
            self.finish(window, cx);
            return false;
        }
        cx.notify();
        true
    }

    /// That was all of it: turn it into words and send them.
    fn finish(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match &self.ear {
            Ear::On(l) if l.open => {}
            // It could not be heard yet, so there is nothing to read.
            Ear::On(_) => {
                self.hush(cx);
                return self.write(window, cx);
            }
            _ => return,
        }
        self.ear = Ear::Reading;
        self.hearing = Some(cx.spawn_in(window, async move |this, cx| {
            let heard = voice::heard().await;
            voice::release(Owner::Assistant);
            let _ = this.update_in(cx, |this, window, cx| match heard {
                Ok(heard) => this.read(heard, window, cx),
                Err(why) => this.deaf(&why, window, cx),
            });
        }));
        cx.notify();
    }

    fn read(&mut self, heard: Heard, window: &mut Window, cx: &mut Context<Self>) {
        let clip = match heard {
            Heard::Words(words) => return self.told(words, window, cx),
            Heard::Audio(clip) => clip,
        };
        let Some(server) = store(cx).read(cx).server().cloned() else { return self.hush(cx) };
        self.ear = Ear::Reading;
        self.hearing = Some(cx.spawn_in(window, async move |this, cx| {
            let words = voice::transcribe(&server, &clip).await;
            let _ = this.update_in(cx, |this, window, cx| match words {
                Ok(words) => this.told(words, window, cx),
                Err(why) => {
                    this.ear = Ear::Off;
                    this.write(window, cx);
                    // What was said is kept until it is read or let go of.
                    let again = cx.weak_entity();
                    crate::toast::hold(Tone::Error, "Couldn't turn that into text", why, "Retry", move |window, cx| {
                        let _ = again.update(cx, |this, cx| {
                            if matches!(this.ear, Ear::Off) {
                                this.read(Heard::Audio(clip.clone()), window, cx);
                            }
                        });
                    }, cx);
                }
            });
        }));
        cx.notify();
    }

    fn told(&mut self, words: String, window: &mut Window, cx: &mut Context<Self>) {
        self.ear = Ear::Off;
        let words = words.trim().to_string();
        if words.is_empty() {
            store(cx).update(cx, |s, cx| s.toast(Tone::Info, "Nothing was heard", "", cx));
            self.write(window, cx);
        } else if self.running {
            store(cx).update(cx, |s, cx| s.toast(Tone::Info, "Still working on the last request", "What you said is in the box.", cx));
            self.input.update(cx, |i, cx| i.set_value(words, window, cx));
            self.write(window, cx);
        } else {
            self.say(words, cx);
        }
    }

    /// The microphone did not do what it was asked.
    fn deaf(&mut self, why: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.hush(cx);
        store(cx).update(cx, |s, cx| s.toast(Tone::Error, "Couldn't listen", why, cx));
        self.write(window, cx);
    }

    /// Stop listening, and forget what was said.
    fn hush(&mut self, cx: &mut Context<Self>) {
        self.hearing = None;
        if !matches!(self.ear, Ear::Off) {
            self.ear = Ear::Off;
            voice::hush();
            voice::release(Owner::Assistant);
        }
        cx.notify();
    }

    /// The last conversation, as it was left.
    fn restore(&mut self, cx: &mut Context<Self>) {
        let list_of = store(cx).update(cx, |s, cx| s.call("GET", "/api/helpers/assistant/sessions?scope=app", None, cx));
        cx.spawn(async move |this, cx| {
            let Some(id) = list_of.await.ok().and_then(|v| v["sessions"][0]["id"].as_str().map(str::to_string)) else { return };
            let read = cx.update(|cx| store(cx).update(cx, |s, cx| s.call("GET", &format!("/api/helper-sessions/{id}"), None, cx)));
            let Ok(answer) = read.await else { return };
            let _ = this.update(cx, |this, cx| {
                if !this.chat.messages.is_empty() {
                    return;
                }
                this.session = Some(id);
                this.chat = Chat::new(list(&answer, "messages").to_vec());
                this.scroll.scroll_to_bottom();
                cx.notify();
            });
        })
        .detach();
    }

    fn fresh(&mut self, cx: &mut Context<Self>) {
        self.stop(cx);
        self.session = None;
        self.chat = Chat::default();
        self.opened.clear();
        self.asked = false;
        self.resize(Size::Card, cx);
    }

    fn stop(&mut self, cx: &mut Context<Self>) {
        if !self.running {
            return;
        }
        if let Some(id) = &self.session {
            let path = format!("/api/helper-sessions/{id}/cancel");
            store(cx).update(cx, |s, cx| s.write("POST", &path, Some(json!({})), &[], "Couldn't stop it", cx));
        }
        self.stream = None;
        self.over(None, cx);
    }

    /// The turn has ended, and this is why when it did not end well.
    fn over(&mut self, why: Option<String>, cx: &mut Context<Self>) {
        self.running = false;
        self.approvals.clear();
        if why.is_some() {
            self.chat.error = why;
        }
        voice::buzz(if self.chat.error.is_some() { &[300] } else { &[15] });
        if self.size == Size::Pill && matches!(self.ear, Ear::Off) {
            self.size = Size::Card;
        }
        self.follow();
        self.linger(cx);
        cx.notify();
    }

    fn close(&mut self, cx: &mut Context<Self>) {
        self.hush(cx);
        self.stop(cx);
        cx.emit(AssistantEvent::Close);
    }

    fn resize(&mut self, size: Size, cx: &mut Context<Self>) {
        self.size = size;
        self.pinned = true;
        self.scroll.scroll_to_bottom();
        self.linger(cx);
        cx.notify();
    }

    /// An answer folds away once it has been there a while, unless it is pointed at or being answered.
    fn linger(&mut self, cx: &mut Context<Self>) {
        self.folding = None;
        if self.phase() != Phase::Done || self.size != Size::Card || self.near {
            return;
        }
        self.folding = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(FOLD).await;
            let _ = this.update(cx, |this, cx| {
                if this.input.read(cx).value().trim().is_empty() {
                    this.size = Size::Pill;
                    cx.notify();
                }
            });
        }));
    }

    fn follow(&self) {
        if self.pinned {
            self.scroll.scroll_to_bottom();
        }
    }

    fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let words = self.input.read(cx).value().trim().to_string();
        if words.is_empty() || self.running {
            return;
        }
        self.input.update(cx, |i, cx| i.set_value("", window, cx));
        self.say(words, cx);
    }

    fn say(&mut self, words: String, cx: &mut Context<Self>) {
        let shared = store(cx);
        let Some(server) = shared.read(cx).server().cloned().filter(|_| !self.running) else { return };
        let message = platform::new_id();
        self.chat.ask(message.clone(), &words);
        (self.running, self.asked) = (true, true);
        self.opened.clear();
        self.resize(if self.size == Size::Open { Size::Open } else { Size::Pill }, cx);
        let looking = cx.try_global::<Current>().and_then(|d| d.0.read(cx).route().cloned());
        let data = json!({
            "path": looking.as_ref().map(Route::path),
            "title": looking.as_ref().map(|r| r.label(shared.read(cx)).0),
            "sessionId": if let Some(Route::Thread(id)) = &looking { Some(id) } else { None },
        });
        let session = self.session.clone();
        self.stream = Some(cx.spawn(async move |this, cx| {
            let id = match session {
                Some(id) => id,
                None => match net::api(&server, "POST", "/api/helpers/assistant/sessions", Some(json!({"scope": "app"}))).await {
                    Ok(made) => text(&made["session"], "id").to_string(),
                    Err(error) => {
                        let _ = this.update(cx, |this, cx| this.over(Some(error.to_string()), cx));
                        return;
                    }
                },
            };
            let _ = this.update(cx, |this, _| this.session = Some(id.clone()));
            let body = json!({"message": {"id": message, "role": "user", "parts": [{"type": "text", "text": words}]}, "data": data});
            let mut parts = net::stream(server, format!("/api/helper-sessions/{id}/messages"), body);
            while let Some(part) = parts.next().await {
                let going = this.update(cx, |this, cx| match part {
                    Ok(part) => {
                        this.take(&id, &part, cx);
                        true
                    }
                    Err(error) => {
                        this.over(Some(error.to_string()), cx);
                        false
                    }
                });
                if !going.unwrap_or(false) {
                    return;
                }
            }
            let _ = this.update(cx, |this, cx| this.over(None, cx));
        }));
    }

    fn take(&mut self, session: &str, part: &Value, cx: &mut Context<Self>) {
        match text(part, "type") {
            "data-approval" => {
                let (call, title) = (text(&part["data"], "toolCallId").to_string(), part["data"]["title"].as_str().unwrap_or("Go ahead?").to_string());
                self.approvals.retain(|(id, _)| *id != call);
                if part["data"]["state"] == "pending" {
                    self.approvals.push((call, title));
                    voice::buzz(&[20, 60, 20]);
                }
            }
            "data-client-call" if part["data"]["state"] == "pending" => {
                let (call, request) = (part["data"]["toolCallId"].clone(), part["data"]["request"].clone());
                let path = format!("/api/helper-sessions/{session}/tool-result");
                let (window, this) = (self.window, cx.weak_entity());
                // Out of this update first: what it asks for may be a change to the very page this is on.
                cx.defer(move |cx| {
                    let answer = window.update(cx, |_, window, cx| run(&request, window, cx)).unwrap_or_else(|e| Err(e.to_string()));
                    if answer.is_ok() && request["kind"] != "help" && request["tool"] == "app_open" && request["args"]["newTab"] != true {
                        let page = text(&request["args"], "path").to_string();
                        let _ = this.update(cx, |this, _| this.opened.push(page));
                    }
                    let body = match answer {
                        Ok(result) => json!({"toolCallId": call, "result": result}),
                        Err(error) => json!({"toolCallId": call, "error": error}),
                    };
                    store(cx).update(cx, |s, cx| s.write("POST", &path, Some(body), &[], "Couldn't answer the assistant", cx));
                });
            }
            _ if !self.chat.take(part) => return,
            _ => {}
        }
        self.follow();
        cx.notify();
    }

    fn approve(&mut self, call: &str, yes: bool, cx: &mut Context<Self>) {
        self.approvals.retain(|(id, _)| id != call);
        if let Some(session) = &self.session {
            let path = format!("/api/helper-sessions/{session}/approve");
            let body = json!({"toolCallId": call, "approve": yes});
            store(cx).update(cx, |s, cx| s.write("POST", &path, Some(body), &[], "Couldn't answer that", cx));
        }
        cx.notify();
    }

    /// Back from the last page it opened.
    fn undo(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.opened.pop();
        if let Some(dock) = cx.try_global::<Current>().map(|d| d.0.clone()) {
            dock.update(cx, |d, cx| d.walk(false, window, cx));
        }
        cx.notify();
    }

    // ---- what the last turn came to ----

    /// The parts of the answer that is there, or being written.
    fn answer(&self) -> Option<&[Value]> {
        self.chat.messages.last().filter(|m| m["role"] == "assistant").map(|m| list(m, "parts"))
    }

    fn phase(&self) -> Phase {
        let answer = self.answer();
        match self.ear {
            Ear::On(Listening { open: false, .. }) => return Phase::Opening,
            Ear::On(_) => return Phase::Listening,
            Ear::Reading => return Phase::Reading,
            Ear::Off => {}
        }
        if !self.approvals.is_empty() {
            Phase::Waiting
        } else if self.running {
            match answer {
                Some(parts) if steps(parts, true).iter().any(|s| s.state == State::Running) || words_of(parts).is_empty() => Phase::Working,
                _ => Phase::Thinking,
            }
        } else if self.chat.error.is_some() {
            Phase::Failed
        } else if self.asked && answer.is_some() {
            Phase::Done
        } else {
            Phase::Idle
        }
    }

    /// Beside the phase: the step that runs, or what was asked, or how the answer starts.
    fn about(&self, steps: &[Step]) -> String {
        let asked = || self.chat.asked().filter(|w| !w.is_empty());
        let said = match steps.iter().rev().find(|s| s.state == State::Running) {
            Some(step) => step.label.clone(),
            None if self.running => asked().unwrap_or_else(|| "Thinking".into()),
            None => self.answer().map(words_of).filter(|w| !w.is_empty()).or_else(asked).unwrap_or_else(|| "Say or type what to do".into()),
        };
        // It is one line, however long what it starts is.
        said.lines().next().unwrap_or_default().chars().take(200).collect()
    }

    // ---- how it is drawn ----

    fn head(&self, phase: Phase, size: Size, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let steps = self.answer().map(|parts| steps(parts, self.running)).unwrap_or_default();
        let about = self.about(&steps);
        let pill = size == Size::Pill;
        let ear = if let Ear::On(l) = &self.ear { Some(l) } else { None };
        let swell = 1. + ear.filter(|_| !motion::calm()).and_then(|l| l.bars.back()).map_or(0., |v| v * 0.45);
        row()
            .flex_shrink_0()
            .h(px(HEAD))
            .pl(px(8.))
            .pr(px(6.))
            .gap(px(8.))
            .child(
                press::stop(row().id("island-face"), c)
                    .role(Role::Button)
                    .aria_label(if pill { "Show the last turn" } else { "Fold to a pill" })
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .px(px(4.))
                    .gap(px(8.))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| this.resize(if pill { Size::Card } else { Size::Pill }, cx)))
                    .child(orb(phase, self.running, swell, c))
                    .child(div().flex_shrink_0().text_size(px(13.)).font_weight(FontWeight::SEMIBOLD).child(phase.says()))
                    .map(|d| match ear {
                        Some(l) if l.open => d.child(div().flex_shrink_0().text_size(px(13.)).text_color(c.muted_fg).child(format!("{}s", (platform::now_ms() - l.since).max(0) / 1_000))).child(meter(l, c)),
                        _ if matches!(phase, Phase::Opening | Phase::Reading) => d.child(div().flex_1()),
                        _ => d.child(div().flex_1().min_w_0().overflow_hidden().text_size(px(12.)).text_color(c.muted_fg).child(motion::saying("island-about", about, 18., window, cx))),
                    })
                    .when(pill && !steps.is_empty(), |d| d.child(row().flex_shrink_0().gap(px(4.)).children(steps[steps.len().saturating_sub(4)..].iter().map(|s| step_mark(s.state, c))))),
            )
            .when(voice::can(), |d| {
                let (glyph, tip, look) = if ear.is_some() { (i!("square"), "Stop and send", Look::Danger) } else { (i!("mic"), "Speak", Look::Secondary) };
                d.child(key("speak-assistant", glyph, tip).look(look).busy(phase == Phase::Reading).on_click(cx.listener(|this, _, window, cx| this.summoned(Via::Key, window, cx))))
            })
            .when(self.running, |d| d.child(key("stop-assistant", i!("circle-stop"), "Stop the turn").on_click(cx.listener(|this, _, _, cx| this.stop(cx)))))
            .child(key("close-assistant", i!("x"), "Close the assistant").on_click(cx.listener(|this, _, _, cx| this.close(cx))))
    }

    /// What was said: the last turn, or all of it. `most` is how tall it may be, in pixels of the screen.
    fn said(&self, size: Size, most: f32, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let messages = &self.chat.messages;
        if messages.is_empty() && self.chat.error.is_none() {
            return div().px(px(16.)).pt(px(4.)).pb(px(8.)).text_size(px(14.)).line_height(px(20.)).text_color(c.muted_fg).child("\"Create a task for the login bug\", \"open the board\", \"split this to the right\".").into_any_element();
        }
        let ink = Ink::new(c);
        let whole = size == Size::Open;
        let from = if whole { 0 } else { messages.iter().rposition(|m| m["role"] == "user").unwrap_or(0) };
        let this = cx.entity();
        let say: Say = Rc::new(move |words, window, cx| {
            this.update(cx, |this, cx| {
                this.input.update(cx, |i, cx| {
                    i.set_value(words, window, cx);
                    i.focus(window, cx);
                });
            });
        });
        let mut rows: Vec<AnyElement> = Vec::new();
        for (n, m) in messages.iter().enumerate().skip(from) {
            rows.extend(said::message(m, self.running && n + 1 == messages.len(), &ink, &say, |_, _| None, window, cx));
        }
        if self.running && self.approvals.is_empty() {
            rows.push(div().text_size(px(13.)).child(ui::shimmer("island-working", "Working", c.muted_fg)).into_any_element());
        }
        if let Some(why) = self.chat.error.clone() {
            let again = self.chat.asked().filter(|_| !self.running);
            rows.push(
                ui::notice(i!("circle-x"), c.destructive, "The assistant stopped", why, c)
                    .children(again.map(|words| button("ask-again", "Retry").look(Look::Outline).on_click(cx.listener(move |this, _, _, cx| this.say(words.clone(), cx)))))
                    .child(key("forget-error", i!("x"), "Dismiss").dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| {
                        this.chat.error = None;
                        cx.notify();
                    })))
                    .into_any_element(),
            );
        }
        let tall = gpui_kit::px(most);
        div()
            .relative()
            .flex_shrink_0()
            .child(
                div()
                    .id("island-said")
                    .w_full()
                    .map(|d| if whole { d.h(tall) } else { d.max_h(tall) })
                    .overflow_y_scroll()
                    .track_scroll(&self.scroll)
                    // Read once the turn of the wheel has been taken.
                    .on_scroll(cx.listener(|_, _, window, cx| {
                        let this = cx.weak_entity();
                        window.on_next_frame(move |_, cx| {
                            let _ = this.update(cx, |this, cx| {
                                let at_end = this.scroll.max_offset().y + this.scroll.offset().y < px(40.);
                                if at_end != this.pinned {
                                    this.pinned = at_end;
                                    cx.notify();
                                }
                            });
                        })
                    }))
                    .child(col().gap(px(12.)).px(px(16.)).pt(px(4.)).pb(px(12.)).children(rows)),
            )
            .when(whole && !self.pinned, |d| {
                d.child(row().absolute().bottom(px(8.)).left_0().right_0().justify_center().child(key("island-end", i!("arrow-down"), "To the end").look(Look::Outline).bg(c.card).rounded_full().on_click(cx.listener(|this, _, _, cx| {
                    this.pinned = true;
                    this.scroll.scroll_to_bottom();
                    cx.notify();
                }))))
            })
            .into_any_element()
    }

    fn asking(&self, c: &Colors, cx: &mut Context<Self>) -> Option<Div> {
        let (id, title) = self.approvals.first()?;
        let (yes, no) = (id.clone(), id.clone());
        Some(
            div().flex_shrink_0().px(px(12.)).pb(px(8.)).child(
                col()
                    .gap(px(12.))
                    .p(px(12.))
                    .rounded(px(10.))
                    .border_1()
                    .border_color(c.warning.opacity(0.4))
                    .bg(c.warning.opacity(0.1))
                    .child(
                        row().items_start().gap(px(8.)).child(div().pt(px(2.)).child(icon(i!("shield-alert"), 16., c.warning))).child(
                            col().min_w_0().gap(px(2.)).text_size(px(14.)).line_height(px(20.)).child(div().font_weight(FontWeight::MEDIUM).child("This can't be undone")).child(div().text_color(c.muted_fg).child(title.clone())),
                        ),
                    )
                    .child(
                        row()
                            .justify_end()
                            .gap(px(8.))
                            .child(button(SharedString::from(format!("no-{id}")), "Deny").look(Look::Outline).on_click(cx.listener(move |this, _, _, cx| this.approve(&no, false, cx))))
                            .child(button(SharedString::from(format!("yes-{id}")), "Approve").look(Look::Primary).on_click(cx.listener(move |this, _, _, cx| this.approve(&yes, true, cx)))),
                    ),
            ),
        )
    }

    fn foot(&self, phase: Phase, size: Size, c: &Colors, cx: &mut Context<Self>) -> Div {
        let any = !self.input.read(cx).value().trim().is_empty();
        let said = !self.chat.messages.is_empty();
        let whole = size == Size::Open;
        row()
            .items_end()
            .flex_shrink_0()
            .gap(px(6.))
            .px(px(10.))
            .py(px(8.))
            .border_t_1()
            .border_color(c.border)
            .child(
                row()
                    .items_end()
                    .flex_1()
                    .min_w_0()
                    .min_h(px(36.))
                    .pl(px(6.))
                    .pr(px(5.))
                    .py(px(4.))
                    .gap(px(4.))
                    .rounded(px(18.))
                    .bg(c.muted.opacity(0.7))
                    .child(div().flex_1().min_w_0().child(Textarea::new(&self.input).appearance(false).bordered(false)))
                    .when(any && !self.running, |d| d.child(key("send-assistant", i!("arrow-up"), "Send").look(Look::Primary).on_click(cx.listener(|this, _, window, cx| this.send(window, cx))))),
            )
            .when_some(self.opened.last().filter(|_| phase == Phase::Done), |d, page| d.child(key("undo-assistant", i!("corner-up-left"), format!("Undo opening {page}")).mb(px(4.)).on_click(cx.listener(|this, _, window, cx| this.undo(window, cx)))))
            .when(whole && said, |d| d.child(button("clear-assistant", "Clear").look(Look::Ghost).tip("Start a new conversation").disabled(self.running).mb(px(4.)).on_click(cx.listener(|this, _, _, cx| this.fresh(cx)))))
            .child(
                key("size-assistant", if whole { i!("minimize-2") } else { i!("maximize-2") }, if whole { "Show only the last turn" } else { "Show the whole conversation" })
                    .disabled(!said)
                    .mb(px(4.))
                    .on_click(cx.listener(move |this, _, _, cx| this.resize(if whole { Size::Card } else { Size::Open }, cx))),
            )
    }

    fn draw(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let raw = gpui_kit::px;
        let scale = theme::scale();
        let phase = self.phase();
        // What it asks cannot be asked in a pill.
        let size = if !self.approvals.is_empty() && self.size == Size::Pill { Size::Card } else { self.size };
        let writes = size != Size::Pill;
        if self.writes != writes {
            self.writes = writes;
            // The keys go on reaching it when its box goes, and go back to the box when that is there.
            if self.focus.contains_focused(window, cx) {
                cx.defer_in(window, move |this, window, cx| {
                    let to = if writes { this.input.focus_handle(cx) } else { this.focus.clone() };
                    window.focus(&to, cx);
                });
            }
        }

        let (shown, wanted) = self.shown.get();
        let view = window.viewport_size();
        let (above, under) = platform::covered(window);
        let high = (f32::from(view.height) - above - under - 2. * FOOT * scale).max(HEAD * scale);
        let full = (scale * match size { Size::Pill => 440., Size::Card => 580., Size::Open => 760. }).min(f32::from(view.width) - 2. * GUTTER * scale);
        let most = match size {
            Size::Open => (high * 0.68).min(720. * scale),
            _ => (high * 0.42).min(420. * scale),
        };
        // It comes as large as it will be; only what happens to it after that is seen to happen.
        let feel = if wanted && shown < 0.6 { motion::AT_ONCE } else { ISLAND };
        let wide = motion::follow("island-wide", full, feel, window, cx);
        // The line round it is outside of what is in it.
        let to = if writes { (self.tall.get() + 2.).max(HEAD * scale) } else { HEAD * scale };
        let tall = motion::follow("island-tall", to.min(high), feel, window, cx);
        let ink = motion::follow("island-body", if writes { 1. } else { 0. }, motion::QUICK, window, cx).clamp(0., 1.);

        // It comes up from the edge. It goes into its orb, in the corner it starts from, and then out.
        let (left, seen, rise) = if wanted { (1., shown, (1. - shown) * 16. * scale) } else { (motion::smooth((shown - 0.3) / 0.7), motion::smooth(shown / 0.3), 0.) };
        let orb = HEAD * scale;
        let (w, h) = (orb + (wide - orb).max(0.) * left, orb + (tall - orb).max(0.) * left);

        let head = self.head(phase, size, &c, window, cx);
        let body = (ink > 0.01).then(|| {
            // On its way out it is still what it was.
            let said = self.said(size, most, &c, window, cx);
            col().w_full().opacity(ink).child(said).children(self.asking(&c, cx)).child(self.foot(phase, size, &c, cx))
        });
        let known = self.tall.clone();
        let measure = canvas(
            move |bounds, window, _| {
                let now = f32::from(bounds.size.height);
                if (known.get() - now).abs() > 0.4 {
                    known.set(now);
                    window.request_animation_frame();
                }
            },
            |_, _, _, _| {},
        );
        let line = if !self.approvals.is_empty() { c.warning.opacity(0.6) } else { white().opacity(0.13) };
        div()
            .absolute()
            .inset_0()
            .child(glow(seen, self.running, if let Ear::On(l) = &self.ear { l.open.then_some(l.light) } else { None }, window, cx))
            .child(
                div()
                    .id("island")
                    .absolute()
                    .left(raw((f32::from(view.width) - wide) / 2.))
                    .bottom(raw(FOOT * scale + tall - h - rise))
                    .w(raw(w))
                    .h(raw(h))
                    .overflow_hidden()
                    .rounded(px(HEAD / 2.))
                    .border_1()
                    .border_color(line)
                    .bg(oklch(0.17, 0., 0.).opacity(0.94))
                    .shadow(vec![BoxShadow::new(px(0.), px(14.), black().opacity(0.42)).blur_radius(px(40.))])
                    .text_color(c.foreground)
                    .opacity(seen)
                    .occlude()
                    .track_focus(&self.focus)
                    .on_hover(cx.listener(|this, near: &bool, _, cx| {
                        this.near = *near;
                        this.linger(cx);
                    }))
                    .capture_action(cx.listener(|this, _: &input::Escape, _, cx| {
                        cx.stop_propagation();
                        this.back(cx);
                    }))
                    .capture_action(cx.listener(|this, _: &input::MoveUp, window, cx| {
                        // In an empty box, what was asked last.
                        if let Some(words) = this.chat.asked().filter(|_| this.input.read(cx).value().is_empty()) {
                            cx.stop_propagation();
                            this.input.update(cx, |i, cx| i.set_value(words, window, cx));
                        }
                    }))
                    .on_key_down(cx.listener(|this, e: &KeyDownEvent, _, cx| {
                        if e.keystroke.key == "escape" {
                            cx.stop_propagation();
                            this.back(cx);
                        }
                    }))
                    .child(col().absolute().top_0().left_0().w(raw(full - 2.)).child(measure.absolute().inset_0()).child(head).children(body)),
            )
            .into_any_element()
    }

    /// Escape: from the whole conversation to the last turn, and from there away.
    pub(crate) fn back(&mut self, cx: &mut Context<Self>) {
        if self.size == Size::Open { self.resize(Size::Card, cx) } else { self.close(cx) }
    }
}

impl Render for Assistant {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        theme::exchange(cx);
        let island = self.draw(window, cx);
        theme::exchange(cx);
        theme::dark(island)
    }
}

// ---- the steps of a turn, in words ----

#[derive(Clone, Copy, PartialEq, Debug)]
enum State {
    Running,
    Done,
    Failed,
    Declined,
}

struct Step {
    label: String,
    state: State,
}

/// Every call of an answer. One that never came back has failed once the turn is over.
fn steps(parts: &[Value], live: bool) -> Vec<Step> {
    let read = |p: &Value| {
        let state = match text(p, "state") {
            "output-available" if p["output"]["declined"] == true => State::Declined,
            "output-available" => State::Done,
            "output-error" | "output-denied" => State::Failed,
            _ if live => State::Running,
            _ => State::Failed,
        };
        Some(Step { label: step_label(tool_of(p)?, &p["input"]), state })
    };
    parts.iter().filter_map(read).collect()
}

fn words_of(parts: &[Value]) -> String {
    parts.iter().filter(|p| p["type"] == "text").map(|p| text(p, "text")).collect::<String>().trim().to_string()
}

/// The server's operations are a subject and a verb (`tasks_create`), said here as they happen.
fn operation(name: &str) -> String {
    const VERBS: &[(&str, &str)] = &[
        ("list", "Listing"),
        ("get", "Reading"),
        ("read", "Reading"),
        ("create", "Creating"),
        ("update", "Updating"),
        ("delete", "Deleting"),
        ("remove", "Removing"),
        ("add", "Adding"),
        ("start", "Starting"),
        ("complete", "Completing"),
        ("reorder", "Reordering"),
        ("comment", "Commenting on"),
        ("link", "Linking"),
        ("publish", "Publishing"),
        ("cancel", "Cancelling"),
        ("search", "Searching"),
        ("status", "Checking"),
        ("config", "Configuring"),
        ("duplicate", "Duplicating"),
        ("install", "Installing"),
        ("query", "Querying"),
        ("schema", "Reading"),
        ("answer", "Answering"),
    ];
    let words: Vec<&str> = name.split('_').filter(|w| !w.is_empty()).collect();
    let Some((last, before)) = words.split_last() else { return "Running an operation".into() };
    let Some((_, verb)) = VERBS.iter().find(|v| v.0 == *last) else { return format!("Running {}", words.join(" ")) };
    if before.is_empty() {
        return format!("{verb} the harness");
    }
    let subject: Vec<&str> = before.iter().map(|w| if *w == "mcp" { "MCP" } else { *w }).collect();
    format!("{verb} {}", subject.join(" "))
}

/// A call in the reader's words: what it runs, not the tool that runs it.
fn step_label(name: &str, input: &Value) -> String {
    let tool = input["tool"].as_str();
    match (name, tool) {
        ("harness_help", _) => match text(input, "search") {
            "" => "Looking up operations".into(),
            what => format!("Looking up \"{what}\""),
        },
        ("harness_run", tool) => operation(tool.unwrap_or_default()),
        ("page_help", _) => "Looking at what the app can do".into(),
        ("page_run", None) => "Using the app".into(),
        ("page_run", Some(tool)) => PAGE_TOOLS.iter().find(|t| t.0 == tool).map_or_else(|| format!("Running {}", tool.replace('_', " ")), |t| t.1.into()),
        _ => format!("Running {name}"),
    }
}

fn step_mark(state: State, c: &Colors) -> Div {
    let (ground, tone, glyph) = match state {
        State::Running => return row().flex_shrink_0().size(px(16.)).justify_center().rounded_full().bg(c.muted).child(ui::spinner(10., c.muted_fg)),
        State::Done => (c.success, c.success, i!("check")),
        State::Failed => (c.destructive, c.destructive, i!("x")),
        State::Declined => (c.warning, c.warning, i!("ban")),
    };
    row().flex_shrink_0().size(px(16.)).justify_center().rounded_full().bg(ground.opacity(0.2)).child(icon(glyph, 10., tone))
}

// ---- its light ----

/// How loud it was, as bars that move along.
fn meter(l: &Listening, c: &Colors) -> Div {
    // With no level to read they only breathe, which is not a claim about the voice.
    let breath = |n: usize| 0.2 + 0.15 * (l.beats as f32 / 4.5 + n as f32 / 2.).sin();
    let known = voice::level().is_some();
    let tall = move |n: usize, v: f32| if motion::calm() { 0.3 } else if known { v.max(0.08) } else { breath(n) };
    row().flex_1().min_w_0().overflow_hidden().justify_center().h(px(24.)).gap(px(3.)).children(l.bars.iter().enumerate().map(|(n, v)| div().flex_shrink_0().w(px(3.)).h(px(24. * tall(n, *v))).rounded_full().bg(c.primary)))
}

/// How far the edge of a rounded square is from its middle, looking this way (from the top, clockwise).
fn edge(angle: f32, half: f32, round: f32) -> f32 {
    let (x, y) = (angle.sin().abs(), angle.cos().abs());
    let core = half - round;
    let flat = half / x.max(y);
    if flat * x.min(y) <= core {
        return flat;
    }
    let along = core * (x + y);
    along + (along * along - 2. * core * core + round * round).max(0.).sqrt()
}

/// Violet into blue into teal, once round.
fn hue(at: f32) -> Hsla {
    let stops = [oklch(0.61, 0.25, 293.), oklch(0.71, 0.17, 255.), oklch(0.78, 0.14, 185.)];
    let at = at.rem_euclid(1.) * 3.;
    let n = (at as usize).min(2);
    mix(stops[(n + 1) % 3], at.fract() * 100., stops[n])
}

/// Its mark: a disc that swells with the voice, colours that go round while it works, and one colour for how that ended.
fn orb(phase: Phase, running: bool, swell: f32, c: &Colors) -> AnyElement {
    let base = || div().flex_shrink_0().size(px(16.));
    match phase {
        Phase::Done => return base().rounded(px(6.)).bg(c.success).into_any_element(),
        Phase::Failed => return base().rounded(px(6.)).bg(c.destructive).into_any_element(),
        Phase::Waiting => return base().rounded_full().bg(c.warning).into_any_element(),
        _ => {}
    }
    let face = move |turned: f32| {
        base().child(
            canvas(
                |_, _, _| {},
                move |bounds, _, window, _| {
                    const PIECES: usize = 24;
                    let (middle, half) = (bounds.center(), f32::from(bounds.size.width) / 2. * swell);
                    let round = if phase == Phase::Listening { half } else { f32::from(px(6.)) };
                    let at = |angle: f32| {
                        let far = edge(angle, half, round);
                        middle + point(gpui_kit::px(angle.sin() * far), gpui_kit::px(-angle.cos() * far))
                    };
                    for n in 0..PIECES {
                        let angle = |part: f32| TAU * (n as f32 + part) / PIECES as f32;
                        let mut piece = PathBuilder::fill();
                        piece.move_to(middle);
                        // Into the next one, which is painted over it, so no line shows between two.
                        for part in [0., 0.5, 1., 1.5] {
                            piece.line_to(at(angle(part)));
                        }
                        piece.close();
                        if let Ok(path) = piece.build() {
                            window.paint_path(path, hue(n as f32 / PIECES as f32 - turned));
                        }
                    }
                },
            )
            .size_full(),
        )
    };
    if running { motion::round(2_400, face).into_any_element() } else { face(0.).into_any_element() }
}

/// Soft colour along the foot of the window, which says it is there. It breathes while a turn runs, and swells
/// with the voice.
fn glow(seen: f32, running: bool, voice: Option<f32>, window: &mut Window, cx: &mut App) -> AnyElement {
    let busy = motion::follow("island-glow", if running { 1. } else { 0. }, Feel(0.6, 1.), window, cx).clamp(0., 1.);
    let spoken = motion::follow("island-voice", voice.unwrap_or(0.), if voice.is_some() { motion::AT_ONCE } else { ISLAND }, window, cx).clamp(0., 1.25);
    let light = move |t: f32| {
        let level = (0.28 + busy * (0.12 + 0.12 * (t * TAU).sin())).max(if motion::calm() { spoken.min(0.45) } else { spoken });
        let seen = seen * (0.35 + level * 0.65);
        canvas(
            |_, _, _| {},
            move |b, _, window, _| {
                for (at, wide, tall, tone, strong) in [(0.18, 0.6, 1.2, oklch(0.7, 0.16, 240.), 0.7), (0.52, 0.55, 1.1, oklch(0.78, 0.14, 185.), 0.6), (0.86, 0.5, 1., oklch(0.82, 0.13, 75.), 0.55)] {
                    let high = b.size.height * (tall * (0.7 + level * 0.6));
                    let middle = point(b.left() + b.size.width * at, b.bottom());
                    // The softness is the shadow's: a small core, and the rest of it blur.
                    let core = Bounds::centered_at(middle, gpui_kit::size(b.size.width * wide, high * 0.3));
                    window.paint_drop_shadows(core, Corners::all(core.size.height / 2.), &[BoxShadow::new(px(0.), px(0.), tone.opacity(strong * seen)).blur_radius(high * 0.45)]);
                }
            },
        )
        .size_full()
    };
    let place = div().absolute().left_0().right_0().bottom_0().h(px(224.));
    if running && !motion::calm() { place.child(motion::round(2_300, light)).into_any_element() } else { place.child(light(0.)).into_any_element() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use std::f32::consts::PI;

    #[test]
    fn every_page_tool_says_what_it_takes() {
        assert_eq!(help(&json!({"kind": "help"}))["tools"].as_array().unwrap().len(), PAGE_TOOLS.len());
        assert_eq!(help(&json!({"search": "theme"}))["tools"].as_array().unwrap().len(), 4);
        for (name, _, _, props) in PAGE_TOOLS {
            assert!(serde_json::from_str::<Value>(props).is_ok(), "{name}");
            assert!(help(&json!({"tool": name}))["inputSchema"]["properties"].is_object());
        }
    }

    #[test]
    fn a_step_is_named_by_what_it_does() {
        let of = |name: &str, input: Value| step_label(name, &input);
        assert_eq!(of("harness_run", json!({"tool": "tasks_create"})), "Creating tasks");
        assert_eq!(of("harness_run", json!({"tool": "mcp_servers_list"})), "Listing MCP servers");
        assert_eq!(of("harness_run", json!({"tool": "status"})), "Checking the harness");
        assert_eq!(of("harness_run", json!({"tool": "agents_probe"})), "Running agents probe");
        assert_eq!(of("harness_help", json!({"search": "board"})), "Looking up \"board\"");
        assert_eq!(of("page_run", json!({"tool": "app_open"})), "Opening a page");
        assert_eq!(of("page_run", json!({"tool": "of_no_kind"})), "Running of no kind");
    }

    #[test]
    fn a_turns_steps_are_read_off_its_parts() {
        let parts = [
            json!({"type": "text", "text": "Right."}),
            json!({"type": "tool-harness_run", "state": "output-available", "input": {"tool": "tasks_list"}, "output": {}}),
            json!({"type": "tool-harness_run", "state": "output-available", "input": {"tool": "tasks_delete"}, "output": {"declined": true}}),
            json!({"type": "tool-page_run", "state": "output-error", "input": {"tool": "app_open"}}),
            json!({"type": "tool-page_help", "state": "input-available", "input": {}}),
        ];
        let states = |live| steps(&parts, live).into_iter().map(|s| s.state).collect::<Vec<_>>();
        assert_eq!(states(true), [State::Done, State::Declined, State::Failed, State::Running]);
        // Nothing runs on in a turn that is over.
        assert_eq!(states(false)[3], State::Failed);
    }

    #[test]
    fn the_orb_keeps_to_its_own_edge() {
        let (half, round) = (8., 6.);
        assert!((edge(0., half, round) - half).abs() < 0.001 && (edge(PI / 2., half, round) - half).abs() < 0.001);
        // In a corner it is the arc, short of the point a square would have there.
        let corner = edge(PI / 4., half, round);
        assert!((corner - (2f32.sqrt() * 2. + 6.)).abs() < 0.001, "{corner}");
        assert!((0..64).all(|n| (edge(TAU * n as f32 / 64., half, half) - half).abs() < 0.001), "a disc is as far everywhere");
    }
}
