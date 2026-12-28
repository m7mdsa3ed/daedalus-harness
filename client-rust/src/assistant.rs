//! The assistant: a small conversation that drives the app and the server for you. It is a helper on
//! the server and never a thread, and what it cannot undo waits for a click here.
//!
//! It is spoken with live where the server has a model for that (`call`). Elsewhere it records, has that turned
//! into words and answers in text. Both are one shape that replaces itself (`surface`): a pill, then what is heard,
//! what is being done (`line`), the answer or a question, and the pill again.

mod call;
mod line;
mod pages;
mod surface;

use crate::theme::px;
use crate::{
    builder::{
        chat::Chat,
        ink::Ink,
        said::{self, list, text, tool_of},
    },
    dock::{self, Current},
    caption, i, keys, motion, net,
    openui::Say,
    platform,
    prefs::{self, ThemeChoice},
    route::Route,
    store::{Tone, store},
    theme::{self, Colors, colors},
    ui::{self, Button, Dim, Glyph, Look, button, col, key, row},
    voice::{self, Heard, Owner},
};
use call::Live;
use line::{By, Line, Want};
use futures::StreamExt;
use gpui_kit::{component::input::{self, InputEvent, Textarea, TextareaState}, prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{cell::{Cell, RefCell}, collections::HashMap, rc::Rc, time::Duration};
pub use surface::LEAVES;
use surface::{Face, Fit, Flight, Heart, Inks, LINE, Mood, Now, Seat, Tall};

#[derive(Clone, Copy, PartialEq, Debug)]
enum Phase {
    Idle,
    Opening,
    Listening,
    Reading,
    Thinking,
    Working,
    Speaking,
    Waiting,
    Done,
    Failed,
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
    /// It is being opened. The browser may be asking for leave first.
    Opening,
    On(Listening),
    /// What was said is being turned into words.
    Reading,
    /// It is spoken with, for as long as this is.
    Live(Live),
}

struct Listening {
    /// A pause ends it.
    free: bool,
    pause: voice::Pause,
}

/// A chord that comes up sooner was a tap: it is there to write in.
const TAP: i64 = 350;
/// The browser's own recognition does not say how loud it is, so its pause is one between phrases.
const PHRASE: i64 = 1_800;
/// How long an answer nobody is pointing at stays: one that was heard, and one that has to be read.
const SAID: Duration = Duration::from_millis(3_500);
const READ: Duration = Duration::from_secs(8);
/// A key that has only just turned into another takes no press: it was meant for what it was.
const FRESH: i64 = 500;
/// The row at the far end of the conversation.
const TOP: f32 = 40.;

thread_local! {
    /// Where the keys that open it stand, and which of them was used last.
    static DOORS: RefCell<HashMap<&'static str, Bounds<Pixels>>> = Default::default();
    static USED: Cell<&'static str> = const { Cell::new("key") };
}

/// A key that opens it. It grows out of the one that was used, and goes back into that.
pub fn door(name: &'static str, key: impl IntoElement) -> Div {
    let seat = canvas(move |bounds, _, _| DOORS.with_borrow_mut(|d| _ = d.insert(name, bounds)), |_, _, _, _| {});
    div().relative().capture_any_mouse_down(move |_, _, _| USED.set(name)).child(seat.absolute().inset_0()).child(key)
}

/// What it says: the answer, or what went wrong.
#[derive(Clone, PartialEq)]
struct Said {
    /// While this stays, they are the same words and only grow.
    name: String,
    words: String,
    failed: bool,
    /// More of them are coming.
    more: bool,
}

/// Whose turn it is to be on it, and what it says then.
struct Shown {
    face: Face,
    mood: Mood,
}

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
    /// The whole conversation is there, with a box to write in.
    open: bool,
    /// It is in the header: it did something, and what it did is on the page.
    docked: bool,
    near: bool,
    /// The pointer is on the voice button.
    over: bool,
    leaving: Option<Task<()>>,
    /// The answer that was there long enough, or was stopped.
    left: String,
    cut: String,
    line: Line,
    /// Looks again once a step has been seen to be done.
    look: Option<Task<()>>,
    said: Option<Said>,
    /// The question that is there, and since when.
    asks: Option<(String, String)>,
    since: i64,
    scroll: ScrollHandle,
    /// It stays at the end as more is written, until the reader goes up.
    pinned: bool,
    tall: Rc<Cell<Tall>>,
    /// How tall the conversation was drawn last, for its way out.
    high: f32,
    flight: Flight,
    /// It has come out of its key.
    out: bool,
    pulse: Heart,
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
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(1, 5).submit_on_enter(true).placeholder(""));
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
            open: false,
            docked: false,
            near: false,
            over: false,
            leaving: None,
            left: String::new(),
            cut: String::new(),
            line: Line::default(),
            look: None,
            said: None,
            asks: None,
            since: 0,
            scroll: ScrollHandle::new(),
            pinned: true,
            tall: Default::default(),
            high: 0.,
            flight: Flight::default(),
            out: false,
            pulse: Default::default(),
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

    /// It was asked for: to listen, or to end what it hears and send that, or to be written in. Asked for again
    /// while it is spoken with, it goes.
    pub fn summoned(&mut self, via: Via, window: &mut Window, cx: &mut Context<Self>) {
        // A chord that is held down says itself again.
        if self.held {
            return;
        }
        let on = matches!(self.ear, Ear::Opening | Ear::On(_) | Ear::Live(_));
        if !self.out {
            // Over a thread it would stand on the box that is written in.
            self.docked = cx.try_global::<Current>().is_some_and(|d| d.0.read(cx).thread().is_some());
        }
        if via == Via::Hold {
            self.held = true;
            let up = voice::let_go();
            cx.spawn_in(window, async move |this, cx| {
                let down = up.await;
                let _ = this.update_in(cx, |this, window, cx| {
                    this.held = false;
                    if on || matches!(this.ear, Ear::Off | Ear::Reading) {
                        return;
                    }
                    if down < TAP {
                        this.hush(cx);
                        this.write(window, cx);
                    } else if matches!(this.ear, Ear::On(_)) {
                        this.finish(window, cx);
                    }
                });
            })
            .detach();
        }
        if on {
            return if matches!(self.ear, Ear::Live(_)) { self.close(cx) } else { self.finish(window, cx) };
        }
        let free = via != Via::Hold && prefs::get(cx).assistant_pauses;
        if via == Via::Words || !self.listen(free, window, cx) {
            return self.write(window, cx);
        }
        if via == Via::Motion {
            voice::chirp();
        }
    }

    /// The conversation is there, and is being written in.
    fn write(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.unfold(true, window, cx);
        self.input.update(cx, |i, cx| i.focus(window, cx));
    }

    /// The conversation, or what it is doing.
    fn unfold(&mut self, open: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.open = open;
        if !open {
            // The keys go on reaching it.
            window.focus(&self.focus, cx);
        }
        self.pinned = true;
        self.scroll.scroll_to_bottom();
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
        let (live, model) = (voice::live(cx), voice::model(cx));
        self.ear = Ear::Opening;
        (self.leaving, self.open) = (None, false);
        // The keys reach it, and a phone's keyboard stays away.
        window.focus(&self.focus, cx);
        self.hearing = Some(cx.spawn_in(window, async move |this, cx| {
            if live.await {
                let opened = voice::Line::open().await;
                let _ = this.update_in(cx, |this, window, cx| match opened {
                    Ok(_) if this.running => this.deaf("It is still working on the last request.", window, cx),
                    Ok((line, ears)) => this.call(line, ears, window, cx),
                    Err(why) => this.deaf(&why, window, cx),
                });
                return;
            }
            if let Err(why) = voice::listen(model.await).await {
                let _ = this.update_in(cx, |this, window, cx| this.deaf(&why, window, cx));
                return;
            }
            voice::buzz(&[12]);
            let _ = this.update(cx, |this, cx| {
                this.ear = Ear::On(Listening { free, pause: Default::default() });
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
        // With no level to read the marks only breathe, which is not a claim about the voice.
        self.pulse.borrow_mut().loud = level.unwrap_or(0.1);
        let paused = match level {
            Some(level) => l.pause.over(level, platform::now_ms()),
            None => voice::silent().is_some_and(|ms| ms >= PHRASE),
        };
        if voice::over() || l.free && paused {
            self.finish(window, cx);
            return false;
        }
        true
    }

    /// That was all of it: turn it into words and send them.
    fn finish(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match &self.ear {
            Ear::On(_) => {}
            // It could not be heard yet, so there is nothing to read.
            Ear::Opening => {
                self.hush(cx);
                return self.write(window, cx);
            }
            _ => return,
        }
        self.ear = Ear::Reading;
        self.pulse.borrow_mut().loud = 0.;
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

    /// Stop listening, and forget what was said. One that is spoken with ends here: its socket and its sound go
    /// with it, and the server keeps the words.
    fn hush(&mut self, cx: &mut Context<Self>) {
        self.hearing = None;
        self.pulse.borrow_mut().loud = 0.;
        if !matches!(self.ear, Ear::Off) {
            if let Ear::Live(_) = std::mem::replace(&mut self.ear, Ear::Off) {
                self.approvals.clear();
            } else {
                voice::hush();
            }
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
                if !this.chat.messages.is_empty() || this.session.is_some() {
                    return;
                }
                this.session = Some(id);
                this.chat = Chat::new(list(&answer, "messages").to_vec());
                if let Ear::Live(l) = &mut this.ear {
                    l.from = this.chat.messages.len();
                }
                this.scroll.scroll_to_bottom();
                cx.notify();
            });
        })
        .detach();
    }

    /// A new conversation. One that is spoken is over with the old one.
    fn fresh(&mut self, cx: &mut Context<Self>) {
        self.stop(cx);
        self.hush(cx);
        self.session = None;
        self.chat = Chat::default();
        self.opened.clear();
        self.asked = false;
        cx.notify();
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
        // An answer that is more than a sentence or two is read in the conversation.
        let long = self.chat.error.is_none() && self.answer().is_some_and(|parts| !brief(&words_of(parts)));
        if matches!(self.ear, Ear::Off) && long {
            self.open = true;
        }
        self.follow();
        self.linger(cx);
        cx.notify();
    }

    fn close(&mut self, cx: &mut Context<Self>) {
        self.hush(cx);
        self.stop(cx);
        // It is not said again the next time.
        if let Some(said) = self.saying().filter(|s| !s.failed) {
            self.left = said.name;
        }
        (self.leaving, self.open) = (None, false);
        cx.emit(AssistantEvent::Close);
    }

    /// An answer goes once it has been there a while, unless it is pointed at.
    fn linger(&mut self, cx: &mut Context<Self>) {
        self.leaving = None;
        let live = matches!(self.ear, Ear::Live(_));
        let speaks = matches!(&self.ear, Ear::Live(l) if l.speaking);
        let Some(name) = self.saying().filter(|s| !s.failed).map(|s| s.name) else { return };
        if self.near || self.open || self.running || speaks {
            return;
        }
        self.leaving = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(if live { SAID } else { READ }).await;
            let _ = this.update(cx, |this, cx| {
                this.left = name;
                cx.notify();
            });
        }));
    }

    /// It did something. That is on the page, so it goes out of the way of it.
    fn aside(&mut self, turned: bool, cx: &mut Context<Self>) {
        // A conversation that is being read only gives way when the page itself was turned.
        if self.open && !turned {
            return;
        }
        (self.docked, self.open) = (true, false);
        cx.notify();
    }

    /// Stop whatever it is doing.
    fn halt(&mut self, cx: &mut Context<Self>) {
        if let Some(said) = self.saying() {
            self.cut = said.name;
        }
        match self.ear {
            Ear::Live(_) => self.cut_off(true),
            Ear::Reading => self.hush(cx),
            _ => self.stop(cx),
        }
        self.linger(cx);
        cx.notify();
    }

    fn follow(&self) {
        if self.pinned {
            self.scroll.scroll_to_bottom();
        }
    }

    fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let words = self.input.read(cx).value().trim().to_string();
        let ready = match &self.ear {
            Ear::Live(l) => l.ready,
            _ => !self.running,
        };
        if words.is_empty() || !ready {
            return;
        }
        self.input.update(cx, |i, cx| i.set_value("", window, cx));
        if matches!(self.ear, Ear::Live(_)) { self.slip(&words, cx) } else { self.say(words, cx) }
    }

    fn say(&mut self, words: String, cx: &mut Context<Self>) {
        let Some(server) = store(cx).read(cx).server().cloned().filter(|_| !self.running) else { return };
        let message = platform::new_id();
        self.chat.ask(message.clone(), &words);
        (self.running, self.asked) = (true, true);
        self.opened.clear();
        self.pinned = true;
        self.scroll.scroll_to_bottom();
        (self.leaving, self.left) = (None, String::new());
        let data = Self::looking(cx);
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
                let session = session.to_string();
                let (window, this) = (self.window, cx.weak_entity());
                // Out of this update first: what it asks for may be a change to the very page this is on.
                cx.defer(move |cx| {
                    let answer = window.update(cx, |_, window, cx| run(&request, window, cx)).unwrap_or_else(|e| Err(e.to_string()));
                    let turned = answer.is_ok() && request["kind"] != "help" && turns(text(&request, "tool"));
                    let page = (answer.is_ok() && request["kind"] != "help" && request["tool"] == "app_open" && request["args"]["newTab"] != true).then(|| text(&request["args"], "path").to_string());
                    let body = match answer {
                        Ok(result) => json!({"toolCallId": call, "result": result}),
                        Err(error) => json!({"toolCallId": call, "error": error}),
                    };
                    let _ = this.update(cx, |this, cx| {
                        this.opened.extend(page);
                        if turned {
                            this.aside(true, cx);
                        }
                        this.reply(&session, "tool-result", body, cx);
                    });
                });
            }
            _ if !self.chat.take(part) => return,
            "tool-output-available" => {
                if let Some(did) = self.answer().and_then(|parts| done(parts, text(part, "toolCallId"))) {
                    let turned = did == "threads_create";
                    self.aside(turned, cx);
                }
            }
            _ => {}
        }
        self.follow();
        cx.notify();
    }

    /// What a call that waits came to, by the way the call came.
    fn reply(&self, session: &str, way: &'static str, mut body: Value, cx: &mut Context<Self>) {
        if let Ear::Live(l) = &self.ear {
            body["type"] = json!(way);
            l.ws.send(body.to_string());
            return;
        }
        let path = format!("/api/helper-sessions/{session}/{way}");
        store(cx).update(cx, |s, cx| s.write("POST", &path, Some(body), &[], "Couldn't answer the assistant", cx));
    }

    fn approve(&mut self, call: &str, yes: bool, cx: &mut Context<Self>) {
        self.approvals.retain(|(id, _)| id != call);
        if let Some(session) = self.session.clone() {
            self.reply(&session, "approve", json!({"toolCallId": call, "approve": yes}), cx);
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

    /// Something is being answered now.
    fn busy(&self) -> bool {
        self.running || matches!(&self.ear, Ear::Live(l) if l.turn)
    }

    fn step(&self) -> Option<(line::Which, String)> {
        let last = self.chat.messages.last().filter(|_| self.busy())?;
        let (at, step) = steps(self.answer()?, true).into_iter().enumerate().rev().find(|(_, s)| s.state == State::Running)?;
        Some(((text(last, "id").to_string(), at), step.label))
    }

    /// The last step of this answer that is done, and what it is called now that it is.
    fn finished(&self) -> Option<(line::Which, String)> {
        let last = self.chat.messages.last()?;
        let id = text(last, "id");
        if !self.busy() && self.line.step.as_ref().is_none_or(|step| step.0 != id) {
            return None;
        }
        let (at, step) = steps(self.answer()?, true).into_iter().enumerate().rev().find(|(_, s)| s.state == State::Done)?;
        Some(((id.to_string(), at), line::past(&step.label, step.found)))
    }

    fn phase(&self) -> Phase {
        match &self.ear {
            Ear::Opening => return Phase::Opening,
            Ear::On(_) => return Phase::Listening,
            Ear::Reading => return Phase::Reading,
            Ear::Live(l) if !l.ready => return Phase::Opening,
            _ if !self.approvals.is_empty() => return Phase::Waiting,
            Ear::Live(l) => {
                return match l {
                    l if l.speaking => Phase::Speaking,
                    _ if self.step().is_some() => Phase::Working,
                    l if l.thinking => Phase::Thinking,
                    _ => Phase::Listening,
                };
            }
            Ear::Off => {}
        }
        if self.running {
            match self.answer() {
                Some(parts) if self.step().is_some() || words_of(parts).is_empty() => Phase::Working,
                _ => Phase::Thinking,
            }
        } else if self.chat.error.is_some() {
            Phase::Failed
        } else if self.asked && self.answer().is_some() {
            Phase::Done
        } else {
            Phase::Idle
        }
    }

    /// The answer that is there to be read: as much of it as was said, where it is spoken.
    fn saying(&self) -> Option<Said> {
        if let Some(why) = self.chat.error.as_ref().filter(|_| !self.busy()) {
            return Some(Said { name: "error".into(), words: why.chars().take(220).collect(), failed: true, more: false });
        }
        let from = if let Ear::Live(l) = &self.ear { l.from } else { 0 };
        let last = self.chat.messages.get(from..)?.last().filter(|m| m["role"] == "assistant")?;
        let words = spoken(last).filter(|w| !w.is_empty())?;
        let part = list(last, "parts").iter().filter(|p| p["type"] == "text").count();
        let name = format!("{}-{part}", text(last, "id"));
        let said = |name, words: &str, more| Some(Said { name, words: words.into(), failed: false, more });
        let kept = |name: &String| self.left != *name;
        match &self.ear {
            Ear::Live(l) => {
                let parts = pages::of(words);
                let (page, end) = l.said;
                let words = parts.get(page).map(|p| p.get(..end).unwrap_or(p)).filter(|w| !w.is_empty())?;
                // The next piece of a long answer takes the place of this one.
                said(format!("{name}-{page}"), words, l.speaking).filter(|s| kept(&s.name))
            }
            Ear::Off if self.running || self.asked => {
                let parts = pages::of(words);
                let whole = brief(words) || parts.len() == 1;
                let first = format!("{} \u{2026}", parts[0]);
                said(name, if whole { words } else { &first }, self.running).filter(|s| kept(&s.name))
            }
            _ => None,
        }
    }

    /// What its line is to say, if it is a line's turn.
    fn wants(&self, phase: Phase) -> Option<Want> {
        let want = |words: &str, by| Some(Want { words: words.into(), by, step: None });
        // It always says something, unless an answer stands there.
        let rest = |words: &str, by| if self.saying().is_some() { None } else { want(words, by) };
        match phase {
            Phase::Opening => want("Connecting", By::Think),
            Phase::Reading => want("Turning speech into text", By::Think),
            // It is being written, and read as it is.
            Phase::Thinking if self.running => rest("Thinking", By::Think),
            Phase::Thinking => want("Thinking", By::Think),
            Phase::Working => match self.step() {
                Some((step, words)) => Some(Want { words, by: By::Work, step: Some(step) }),
                None => want("Thinking", By::Think),
            },
            Phase::Speaking => rest("Thinking", By::Think),
            Phase::Listening => {
                let Ear::Live(l) = &self.ear else { return want("Listening", By::Quiet) };
                let heard = self.chat.messages.get(l.from..).and_then(<[Value]>::last).filter(|m| m["role"] == "user").map(|m| words_of(list(m, "parts")));
                match heard {
                    Some(words) => want(&crate::wire::one_line(&words), By::Heard),
                    None => rest(if l.muted { "Muted" } else { "Listening" }, By::Quiet),
                }
            }
            Phase::Idle | Phase::Done => rest(if voice::can() { "Press to talk" } else { "Write a message" }, By::Quiet),
            Phase::Waiting | Phase::Failed => None,
        }
    }

    /// Whose turn it is.
    fn settle(&mut self, cx: &mut Context<Self>) -> Shown {
        let (phase, now) = (self.phase(), platform::now_ms());
        let front = self.approvals.first();
        if front.map(|a| &a.0) != self.asks.as_ref().filter(|_| front.is_some()).map(|a| &a.0) {
            // It stays what it was while it goes.
            self.since = now;
            self.asks = front.cloned();
        }
        let asks = front.is_some();
        let done = self.finished();
        let want = self.wants(phase);
        let wait = self.line.next(want, done, asks || phase == Phase::Failed, now);
        self.look = wait.map(|ms| {
            cx.spawn(async move |this, cx| {
                platform::sleep(ms.clamp(16, 2_000) as u64, cx).await;
                let _ = this.update(cx, |_, cx| cx.notify());
            })
        });
        let said = self.saying();
        // On its way out it still says what it said.
        self.said = said.or(self.said.take());
        let face = match () {
            _ if asks => Face::Ask,
            _ if self.open => Face::Talk,
            _ if self.line.on => Face::Line,
            _ => Face::Say,
        };
        let mood = match (phase, self.line.by) {
            _ if asks || phase == Phase::Failed && !self.open => Mood::Ask,
            (_, By::Think) if self.line.on => Mood::Think,
            (_, By::Work) if self.line.on => Mood::Work,
            (_, By::Did) if self.line.on => Mood::Done,
            (Phase::Listening | Phase::Speaking, _) => Mood::Level,
            _ if self.running => Mood::Work,
            _ => Mood::Rest,
        };
        Shown { face, mood }
    }

    // ---- how it is drawn ----

    /// Says how tall the box it is put in turned out, for the next plan.
    fn measure(&self, set: fn(&mut Tall) -> &mut f32) -> impl IntoElement + use<> {
        let tall = self.tall.clone();
        canvas(
            move |bounds, window, _| {
                let mut all = tall.get();
                let (now, was) = (f32::from(bounds.size.height), set(&mut all));
                if (*was - now).abs() > 0.4 {
                    *was = now;
                    tall.set(all);
                    window.request_animation_frame();
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0()
    }

    /// All that was said, in a box this tall.
    fn told_so_far(&self, high: f32, top: bool, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let messages = &self.chat.messages;
        let ink = Ink::new(c);
        let this = cx.entity();
        let say: Say = Rc::new(move |words, window, cx| {
            this.update(cx, |this, cx| {
                this.input.update(cx, |i, cx| i.set_value(words, window, cx));
                this.write(window, cx);
            });
        });
        let mut rows: Vec<AnyElement> = Vec::new();
        for (n, m) in messages.iter().enumerate() {
            let live = self.busy() && n + 1 == messages.len();
            // What it did is said as it was while it did it.
            let did = |_: usize, part: &Value| {
                let step = steps(std::slice::from_ref(part), live).pop()?;
                let (mark, tone, words) = match step.state {
                    State::Running => (i!("loader-circle"), c.muted_fg, step.label),
                    State::Done => (i!("check"), c.success, line::past(&step.label, step.found)),
                    State::Failed => (i!("x"), c.destructive, step.label),
                    State::Declined => (i!("x"), c.muted_fg, format!("{}, which you declined", step.label)),
                };
                Some(Some(row().gap(px(7.)).text_size(px(13.)).line_height(px(18.)).text_color(c.muted_fg).child(ui::icon(mark, 13., tone)).child(div().min_w_0().truncate().child(words)).into_any_element()))
            };
            rows.extend(said::message(m, live, &ink, &say, did, window, cx));
        }
        if let Some(why) = self.chat.error.clone() {
            rows.push(
                ui::notice(i!("circle-x"), c.destructive, "The assistant stopped", why, c)
                    .children(self.again(cx))
                    .child(key("forget-error", i!("x"), "Dismiss").dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| {
                        this.chat.error = None;
                        cx.notify();
                    })))
                    .into_any_element(),
            );
        }
        let head = row()
            .flex_shrink_0()
            .h(px(TOP))
            .pl(px(14.))
            .pr(px(6.))
            .gap(px(2.))
            .child(div().flex_1().min_w_0().truncate().text_size(px(13.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child("Assistant"))
            .children(self.back_key(cx))
            .child(key("clear-assistant", i!("square-pen"), "Start a new conversation").disabled(self.running).on_click(cx.listener(|this, _, _, cx| this.fresh(cx))))
            .child(key("fold-assistant", if top { i!("chevron-up") } else { i!("chevron-down") }, "Fold the conversation").on_click(cx.listener(|this, _, window, cx| this.unfold(false, window, cx))));
        // The row stands at the end that is away from the box.
        col().when(top, |d| d.flex_col_reverse()).h(gpui_kit::px(high)).child(head).child(
            div()
                .relative()
                .flex_1()
                .min_h_0()
                .child(
                    div()
                        .id("island-said")
                        .size_full()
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
                        .child(col().relative().gap(px(10.)).px(px(14.)).py(px(8.)).text_size(px(14.)).line_height(px(LINE)).child(self.measure(|t| &mut t.talk)).children(rows)),
                )
                .when(!self.pinned, |d| {
                    d.child(row().absolute().bottom(px(8.)).left_0().right_0().justify_center().child(key("island-end", i!("arrow-down"), "To the end").look(Look::Outline).bg(c.card).rounded_full().on_click(cx.listener(|this, _, _, cx| {
                        this.pinned = true;
                        this.scroll.scroll_to_bottom();
                        cx.notify();
                    }))))
                }),
        )
    }

    /// Ask the same again, where that failed.
    fn again(&self, cx: &mut Context<Self>) -> Option<Button> {
        let words = self.chat.asked().filter(|w| !self.running && self.chat.error.is_some() && !w.is_empty())?;
        Some(button("ask-again", "Retry").look(Look::Outline).on_click(cx.listener(move |this, _, _, cx| {
            this.chat.error = None;
            this.say(words.clone(), cx);
        })))
    }

    /// Back from the page it opened, while that is what it did last.
    fn back_key(&self, cx: &mut Context<Self>) -> Option<Button> {
        let page = self.opened.last().filter(|_| !self.busy())?;
        Some(button("undo-assistant", "Undo").look(Look::Outline).glyph(i!("corner-up-left")).tip(format!("Undo opening {page}")).on_click(cx.listener(|this, _, window, cx| this.undo(window, cx))))
    }

    /// The words of a question. Its keys stand under them.
    fn asking(&self, title: &str, f: &Fit, c: &Colors, cx: &mut Context<Self>) -> Div {
        let (head, detail) = line::question(title);
        let (yes, no) = line::choices(title);
        col()
            .relative()
            .pt(gpui_kit::px((f.tall - f32::from(px(LINE))) / 2.))
            .pb(px(10.))
            .pl(gpui_kit::px(f.left))
            .pr(px(10.))
            .child(self.measure(|t| &mut t.asks))
            .child(div().pr(px(8.)).text_size(px(14.)).line_height(px(LINE)).font_weight(FontWeight::MEDIUM).line_clamp(4).child(head))
            .child(div().pr(px(8.)).pt(px(1.)).text_size(px(13.)).line_height(px(18.)).text_color(c.muted_fg).child(detail))
            .child(
                row()
                    .pt(px(12.))
                    .gap(px(6.))
                    .justify_end()
                    .child(button("answer-no", no).look(Look::Secondary).dim(Dim::Md).on_click(cx.listener(|this, _, _, cx| this.answered(false, cx))))
                    .child(button("answer-yes", yes).look(Look::Danger).dim(Dim::Md).on_click(cx.listener(|this, _, _, cx| this.answered(true, cx)))),
            )
    }

    fn answered(&mut self, yes: bool, cx: &mut Context<Self>) {
        let Some((call, _)) = self.approvals.first().cloned() else { return };
        // A press on its way to what was here must not say yes.
        if !yes || platform::now_ms() - self.since >= FRESH {
            self.approve(&call, yes, cx);
        }
    }

    /// It is doing something that can be stopped.
    fn works(&self) -> bool {
        self.running || matches!(self.ear, Ear::Reading) || matches!(&self.ear, Ear::Live(l) if l.speaking || l.thinking || self.step().is_some())
    }

    /// What a press on the voice button does: its mark, its name, and that.
    fn first(&self, cx: &App) -> (Glyph, &'static str, fn(&mut Self, &mut Window, &mut Context<Self>)) {
        let written = self.open && !self.input.read(cx).value().trim().is_empty();
        match &self.ear {
            Ear::Live(l) if written && l.ready => (i!("arrow-up"), "Send", |this, window, cx| this.send(window, cx)),
            _ if self.works() => (i!("square"), "Stop", |this, _, cx| this.halt(cx)),
            _ if written => (i!("arrow-up"), "Send", |this, window, cx| this.send(window, cx)),
            Ear::Live(l) if l.muted => (i!("mic-off"), "Unmute", |this, _, cx| this.mute(cx)),
            Ear::Live(_) => (i!("mic"), "Mute", |this, _, cx| this.mute(cx)),
            Ear::On(_) | Ear::Opening => (i!("arrow-up"), "Stop and send", |this, window, cx| this.finish(window, cx)),
            _ if voice::can() => (i!("mic"), "Speak", |this, window, cx| this.summoned(Via::Key, window, cx)),
            _ => (i!("keyboard"), "Type", |this, window, cx| this.write(window, cx)),
        }
    }

    /// Its line, in a box that is as tall as the shape: what the last one and this one share stays or slides, and only
    /// the rest is changed. `room` is how wide it can be.
    fn lined(&self, room: f32, high: f32, t: f32, c: &Colors, window: &mut Window) -> Div {
        let raw = gpui_kit::px;
        let l = &self.line;
        let tone = if l.by == By::Heard { c.foreground } else { c.muted_fg };
        let size = 14.;
        let long = wide(&l.words, size, window);
        let base = div().relative().h(raw(high)).line_height(raw(high)).text_size(px(size)).text_color(tone).whitespace_nowrap().overflow_hidden();
        // What was said last is what is read, so a line that is too long shows its end.
        let left = (room - long).min(0.);
        let base = |line: AnyElement| {
            base.child(div().absolute().top_0().left(raw(left)).h_full().child(line)).when(left < 0., |d| d.child(div().absolute().left_0().top_0().bottom_0().w(px(22.)).bg(linear_gradient(90., linear_color_stop(c.popover, 0.), linear_color_stop(c.popover.opacity(0.), 1.)))))
        };
        if t >= 1. || l.by == By::Heard && line::rtl(&l.words) {
            // While it is at something a light goes over the words, as it does everywhere else in the app.
            let busy = matches!(l.by, By::Think | By::Work) && !motion::calm();
            return base(if busy { ui::shimmer("island-busy", l.words.clone(), tone).into_any_element() } else { div().child(l.words.clone()).into_any_element() });
        }
        let (start, end) = line::kept(&l.old, &l.words);
        let cut = |words: &str| [words[..start].to_string(), words[start..words.len() - end].to_string(), words[words.len() - end..].to_string()];
        let ([same, came, tail], [_, went, _]) = (cut(&l.words), cut(&l.old));
        let at = wide(&same, size, window);
        let (from, to) = (at + wide(&went, size, window), at + wide(&came, size, window));
        let piece = |left: f32, words: String| div().absolute().left(raw(left)).top_0().child(words);
        let grows = start == l.old.len() || l.by == By::Heard;
        let part = t.clamp(0., 1.);
        // One is gone before the other is there, or neither could be read.
        let comes = if grows { part } else { ((part - 0.35) / 0.65).max(0.) };
        let line = div()
            .child(piece(0., same))
            .child(piece(at, went).top(px(-6. * part)).opacity((1. - 2.8 * part).max(0.)))
            .child(piece(at, came).top(px(if grows { 0. } else { 6. * (1. - comes) })).opacity(comes))
            .child(piece(from + (to - from) * t, tail));
        base(line.into_any_element())
    }

    /// The answer.
    fn spoken_out(&self, said: &Said, f: &Fit, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let tone = if said.failed || self.cut == said.name { c.muted_fg } else { c.foreground };
        let fresh = motion::since("island-word", &(said.name.clone(), said.words.len()), motion::GLIDE, window, cx).clamp(0., 1.);
        // The word that was said last comes up. The rest is there.
        let last = said.words.trim_end().rfind(char::is_whitespace).map_or(0, |n| n + 1);
        let words = StyledText::new(said.words.clone()).with_highlights([(last..said.words.len(), HighlightStyle::from(tone.opacity(if said.more { fresh } else { 1. })))]);
        let (again, back) = (self.again(cx), self.back_key(cx).filter(|_| !said.more));
        let more = (again.is_some() || back.is_some()).then(|| row().pt(px(8.)).pb(px(2.)).gap(px(6.)).children(back).children(again));
        col()
            .relative()
            .py(gpui_kit::px((f.tall - f32::from(px(LINE))) / 2.))
            .pl(gpui_kit::px(f.left))
            .pr(gpui_kit::px(f.right))
            .text_size(px(14.))
            .line_height(px(LINE))
            .text_color(tone)
            .child(self.measure(|t| &mut t.says))
            .child(div().id("island-words").cursor_pointer().on_click(cx.listener(|this, _, window, cx| this.unfold(true, window, cx))).child(words))
            .children(more)
    }

    /// All that was said, and the box to write in, which is where its line was.
    fn talk(&self, line: Div, top: bool, f: &Fit, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let raw = gpui_kit::px;
        let empty = self.input.read(cx).value().is_empty();
        // The box brings room of its own round its words, ten beside them and eight over and under.
        let gap = raw((f.tall - f32::from(px(LINE))) / 2. - 8.);
        let hint = if self.line.on && self.line.by != By::Quiet { line } else { div().h(raw(f.tall)).line_height(raw(f.tall)).text_size(px(14.)).text_color(c.muted_fg).child("Write a message") };
        let bar = row()
            .relative()
            .flex_shrink_0()
            .min_h(raw(f.tall))
            .pl(raw(f.left))
            .pr(raw(f.right))
            .py(gap.max(raw(0.)))
            .text_size(px(14.))
            .line_height(px(LINE))
            .text_color(c.foreground)
            .child(self.measure(|t| &mut t.typed))
            .when(empty, |d| d.child(div().absolute().left(raw(f.left)).right(raw(f.right)).top_0().child(hint)))
            .child(div().flex_1().min_w_0().mx(raw(-10.)).child(Textarea::new(&self.input).appearance(false).bordered(false)));
        let log = (self.high > 1.).then(|| {
            let edge = div().absolute().left_0().right_0().h(raw(1.)).bg(c.lift);
            self.told_so_far(self.high, top, c, window, cx).relative().child(if top { edge.top_0() } else { edge.bottom_0() })
        });
        col().when(top, |d| d.flex_col_reverse()).children(log).child(bar)
    }

    fn draw(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let raw = gpui_kit::px;
        let scale = theme::scale();
        let k = |n: f32| n * scale;
        let (shown, wanted) = self.shown.get();
        let view = window.viewport_size();
        let (above, under) = platform::covered(window);
        let room = (f32::from(view.width), (f32::from(view.height) - above - under).max(k(120.)));
        let Shown { face, mood } = self.settle(cx);
        let seat = match () {
            _ if !self.docked => Seat::Foot,
            _ if ui::narrow() => Seat::Pill,
            _ => Seat::Tab,
        };
        let f = surface::fit(seat, scale);

        // In the header it stands where its key does, or, where that is among the tabs, at the end they leave free.
        let key_of = |name: &str| DOORS.with_borrow(|d| d.get(name).copied());
        let aside = if ui::narrow() { key_of("key").map_or(k(12.), |b| room.0 - f32::from(b.right())) } else { k(8.) + f32::from(caption::room(window)) };
        let dock = (aside.max(k(8.)), f32::from(crate::tabs::air(cx)) + f32::from(theme::header_h()) / 2.);
        let (words, more) = match face {
            Face::Say => self.said.as_ref().map_or((0., false), |s| (wide(&s.words, 14., window), s.more)),
            Face::Ask => (self.asks.as_ref().map_or(0., |a| wide(&line::question(&a.1).0, 14., window)), false),
            _ => (wide(&self.line.words, 14., window), self.line.by == By::Heard),
        };
        let mut tall = self.tall.get();
        // With nothing said yet there is only the box.
        tall.talk = if self.chat.messages.is_empty() && self.chat.error.is_none() { 0. } else { tall.talk + k(TOP) };
        let to = surface::plan(&Now { face, seat, words, more, room, dock }, &tall, scale);
        let door = USED.with(Cell::get);
        let door = key_of(door).or_else(|| key_of("key")).map(|b| [f32::from(b.left()) - room.0 / 2., f32::from(b.top()) - above, b.size.width.into(), b.size.height.into()]);
        let home = surface::home(&to, door, scale);
        let from = (wanted && !self.out).then_some(&home);
        self.out = wanted || self.out && shown > 0.05;
        let p = self.flight.go(if wanted { &to } else { &home }, from, window);
        let [x, y, w, h] = p.at;
        let seen = (shown / 0.35).clamp(0., 1.);

        // The button goes on by itself. Once nothing about it changes it is only a picture.
        let muted = !self.works() && matches!(&self.ear, Ear::Live(l) if l.muted);
        let moves = {
            let mut pulse = self.pulse.borrow_mut();
            pulse.feel(mood, muted);
            !pulse.resting() && (mood == Mood::Level || !motion::calm())
        };
        if moves && matches!(mood, Mood::Rest | Mood::Done | Mood::Ask) {
            motion::pace(window, cx);
        }

        let top = p.top;
        let sheet = || from_edge(div().absolute().left_0().w(raw(p.wide)), top, 0.);
        if to.log > 0. || face == Face::Talk {
            self.high = to.log;
        }
        let [lines, says, asks, talks, ends] = p.seen;
        let t = motion::since("island-line", &self.line.turn, motion::GLIDE, window, cx);
        let across = (w - 2. - f.left - f.right).max(0.);
        let line = (lines > 0.01).then(|| {
            // It is as wide as the shape is by now, so that nothing of it stands under a key.
            let open = cx.listener(|this, _: &ClickEvent, window, cx| this.unfold(true, window, cx));
            from_edge(div().absolute().left(raw(f.left)).right(raw(f.right)), top, 0.).opacity(lines).child(div().id("island-line").cursor_pointer().on_click(open).child(self.lined(across, f.tall, t, &c, window)))
        });
        let said = self.said.clone().filter(|_| says > 0.01).map(|said| {
            // Never under the key while it is still on its way to being as wide as they are.
            let clip = from_edge(div().absolute().left_0().w(raw((w - 2. - f.right).max(0.))), top, 0.).h_full().overflow_hidden();
            clip.opacity(says).child(sheet().child(self.spoken_out(&said, &f, &c, window, cx)))
        });
        let asked = self.asks.clone().filter(|_| asks > 0.01).map(|(_, title)| sheet().opacity(asks).child(self.asking(&title, &f, &c, cx)));
        let talk = (talks > 0.01).then(|| {
            let line = self.lined(across, f.tall, t, &c, window);
            sheet().opacity(talks).child(self.talk(line, top, &f, &c, window, cx))
        });

        // The voice button. Pointed at, it shows what a press does; out of use, it always does.
        let (glyph, name, act) = self.first(cx);
        let waits = face == Face::Ask;
        let idle = matches!(self.ear, Ear::Off) && !self.running && face != Face::Say;
        let tells = !waits && (muted || idle || self.over && !window.last_input_was_touch() || matches!(name, "Send"));
        let told = motion::follow("island-tells", if tells { 1. } else { 0. }, motion::QUICK, window, cx).clamp(0., 1.);
        let ink = if muted { c.muted_fg } else { c.primary_fg };
        let [bx, by, side] = p.button;
        let mark = motion::turning("island-does", glyph, 15. * side / k(30.), ink, window, cx);
        let press = (!waits).then(|| {
            let over = cx.listener(|this, over: &bool, _, cx| {
                this.over = *over;
                cx.notify();
            });
            from_edge(div().absolute().left(raw(bx - side / 2.)).size(raw(side)), top, by - side / 2.).child(div().id("voice-over").size_full().on_hover(over).child(
                Button::new("voice-assistant")
                    .tip(name)
                    .look(Look::Ghost)
                    .content(row().size_full().justify_center().opacity(told).child(mark))
                    .size_full()
                    .px_0()
                    .rounded_full()
                    .bg(c.primary.opacity(0.))
                    .on_click(cx.listener(move |this, _, window, cx| act(this, window, cx))),
            ))
        });
        let end = (ends > 0.01).then(|| {
            let tip = if matches!(self.ear, Ear::Off) { "Close the assistant" } else { "End" };
            from_edge(div().absolute().right(raw(p.key[0] - f.key / 2.)).size(raw(f.key)).opacity(ends), top, p.key[1] - f.key / 2.)
                .child(key("end-assistant", i!("x"), tip).size_full().rounded_full().on_click(cx.listener(|this, _, _, cx| this.close(cx))))
        });
        let inks = Inks { ground: c.primary, ink: c.primary_fg, off: c.lift, asks: c.destructive, good: c.success, on: white() };
        // In the header it lies on the page like a tab. What hangs down from there floats over it.
        let flat = top && h < f.tall + k(12.);
        let shape = div()
            .id("island")
            .role(Role::Group)
            .aria_label("Assistant")
            .absolute()
            .left(raw(room.0 / 2. + x))
            .map(|d| if top { d.top(raw(y)) } else { d.bottom(raw(-(y + h))) })
            .w(raw(w))
            .h(raw(h))
            .overflow_hidden()
            .rounded(raw(p.round.min(w / 2.).min(h / 2.)))
            .border_1()
            .border_color(c.rim)
            .bg(c.popover)
            .shadow(if flat { ui::shadow_card(&c) } else { ui::shadow_float(&c) })
            .text_color(c.foreground)
            .opacity(seen)
            .occlude()
            .track_focus(&self.focus)
            .on_hover(cx.listener(|this, near: &bool, window, cx| {
                // A finger that pressed something is not pointing at it any more.
                this.near = *near && !window.last_input_was_touch();
                this.linger(cx);
            }))
            .capture_action(cx.listener(|this, _: &input::Escape, window, cx| {
                cx.stop_propagation();
                this.back(window, cx);
            }))
            .capture_action(cx.listener(|this, _: &input::MoveUp, window, cx| {
                // In an empty box, what was asked last.
                if let Some(words) = this.chat.asked().filter(|_| this.input.read(cx).value().is_empty()) {
                    cx.stop_propagation();
                    this.input.update(cx, |i, cx| i.set_value(words, window, cx));
                }
            }))
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
                if e.keystroke.key == "escape" {
                    cx.stop_propagation();
                    this.back(window, cx);
                }
            }))
            .children(line)
            .children(said)
            .children(asked)
            .children(talk)
            .child(surface::button(self.pulse.clone(), &p, inks, 1. - told, moves))
            .children(press)
            .children(end);
        div().absolute().inset_0().child(shape).into_any_element()
    }

    /// Escape, and a phone's way back: out of the conversation, then no to a question, then what it is doing, and
    /// from there away.
    pub(crate) fn back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some((call, _)) = self.approvals.first().cloned() {
            self.approve(&call, false, cx);
        } else if self.open && voice::can() {
            self.unfold(false, window, cx);
        } else if self.works() {
            self.halt(cx);
        } else {
            self.close(cx);
        }
    }
}

impl Render for Assistant {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.draw(window, cx)
    }
}

/// How wide these words are on one line, on the screen.
fn wide(words: &str, size: f32, window: &Window) -> f32 {
    let words: SharedString = words.replace('\n', " ").into();
    if words.is_empty() {
        return 0.;
    }
    let run = TextRun { len: words.len(), font: theme::face(), color: black(), background_color: None, underline: None, strikethrough: None };
    f32::from(window.text_system().shape_line(words, px(size), &[run], None).width()).ceil() + 1.
}

/// Placed from the edge that stays where it is.
fn from_edge(d: Div, top: bool, far: f32) -> Div {
    if top { d.top(gpui_kit::px(far)) } else { d.bottom(gpui_kit::px(far)) }
}

/// Whether an operation of the server only looks something up. Any other has done something.
fn looks(name: &str) -> bool {
    const LOOKS: &[&str] = &["list", "get", "read", "search", "status", "schema", "query", "types", "runs", "asks", "simulations", "simulate", "activity", "usage", "catalog", "help", "registry", "stats", "devices", "result"];
    !["_create", "_update", "_delete"].iter().any(|does| name.ends_with(does)) && name.split('_').any(|word| LOOKS.contains(&word))
}

/// Whether one of the page tools changes what is on the page.
fn turns(tool: &str) -> bool {
    !matches!(tool, "app_state" | "app_shortcuts" | "theme_list")
}

/// What this call did on the server, if it did something.
fn done<'a>(parts: &'a [Value], call: &str) -> Option<&'a str> {
    let part = parts.iter().find(|p| p["toolCallId"] == call)?;
    let name = part["input"]["tool"].as_str()?;
    (tool_of(part)? == "harness_run" && part["output"]["declined"] != true && !looks(name)).then_some(name)
}

/// The last thing an answer says. What stands before a step was said before it.
fn spoken(message: &Value) -> Option<&str> {
    list(message, "parts").iter().rev().find(|p| p["type"] == "text").map(|p| text(p, "text").trim())
}

/// An answer that fits in the shape: a sentence or two, and nothing in it that has to be laid out.
fn brief(words: &str) -> bool {
    words.chars().count() <= 220 && !words.contains(['\n', '`', '|', '#', '*', '['])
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
    /// How many it listed.
    found: Option<usize>,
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
        Some(Step { label: step_label(tool_of(p)?, &p["input"]), state, found: p["output"].as_array().map(Vec::len) })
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
    let subject = subject.join(" ");
    // One is made or removed at a time.
    let one = subject.strip_suffix("ies").map(|s| format!("{s}y")).or_else(|| subject.strip_suffix("ses").map(|s| format!("{s}s"))).or_else(|| subject.strip_suffix('s').map(str::to_string));
    match one.filter(|_| matches!(*last, "create" | "update" | "delete" | "remove")) {
        Some(one) => format!("{verb} {} {one}", if one.starts_with(['a', 'e', 'i', 'o', 'M']) { "an" } else { "a" }),
        None => format!("{verb} {subject}"),
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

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
        assert_eq!(of("harness_run", json!({"tool": "tasks_create"})), "Creating a task");
        assert_eq!(of("harness_run", json!({"tool": "statuses_delete"})), "Deleting a status");
        assert_eq!(of("harness_run", json!({"tool": "library_delete"})), "Deleting library");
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
    fn it_steps_aside_for_what_it_did_and_not_for_what_it_read() {
        let part = |id: &str, tool: &str, output: Value| json!({"type": "tool-harness_run", "toolCallId": id, "input": {"tool": tool}, "output": output});
        let parts = [part("a", "threads_create", json!({})), part("b", "threads_list", json!([])), part("c", "tasks_delete", json!({"declined": true})), json!({"type": "tool-harness_help", "toolCallId": "d", "input": {"tool": "tasks_create"}})];
        assert_eq!(["a", "b", "c", "d", "e"].map(|id| done(&parts, id)), [Some("threads_create"), None, None, None, None]);
        assert!(looks("tasks_get_by_key") && looks("threads_read_earlier") && !looks("search_providers_create") && !looks("threads_message"));
        assert!(turns("app_open") && turns("composer_write") && !turns("app_state"));
    }

    #[test]
    fn a_sentence_is_said_in_the_shape_and_the_rest_is_read() {
        assert!(brief("Three tasks are left. I opened the login one."));
        assert!(!brief("Three tasks:\n- one") && !brief("Run `cargo test`") && !brief(&"word ".repeat(60)));
    }

    #[test]
    fn what_is_said_now_is_what_stands_last() {
        let answer = json!({"parts": [{"type": "text", "text": "Let me look."}, {"type": "tool-harness_run"}, {"type": "text", "text": " There are three. "}]});
        assert_eq!(spoken(&answer), Some("There are three."));
        assert_eq!(spoken(&json!({"parts": [{"type": "tool-harness_run"}]})), None);
    }
}
