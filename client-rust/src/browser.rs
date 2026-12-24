//! A window onto the project's browser, which runs on the server and is shared: every panel, device
//! and agent sees the same tabs. This owns only which tab it looks at and the socket it looks through.
//!
//! The page is a stream of pictures one way and what the reader does to them the other.

use crate::theme::px;
use crate::{
    browser_input::{self as input, Clicks, Fit, Frame},
    float::Item,
    i,
    net::{self, WsEvent, WsHandle},
    pages,
    panel::{self, Said, Tone},
    platform::{self, now_ms, sleep},
    prefs,
    store::store,
    theme::{Colors, colors},
    ui::{self, Dim, Input, Look, button, col, icon, key, row},
};
use futures::StreamExt;
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

const RETRY_MS: [u64; 5] = [500, 1000, 2000, 4000, 8000];
/// How long a panel's size has to hold still before the page is laid out again.
const SIZING_MS: u64 = 150;
/// The badge stays this long after an agent's last action, or it would only ever flash.
const LINGER_MS: i64 = 4_000;
/// This many pictures nobody was shown means the panel is behind another.
const UNSEEN: u8 = 3;

enum Link {
    Opening,
    Open,
    Ended { reason: String, retry: bool },
}

struct Tab {
    id: String,
    url: String,
    title: String,
    favicon: String,
    loading: bool,
    by_agent: bool,
}

impl Tab {
    fn name(&self) -> String {
        let title = self.title.trim();
        let host = input::host(&self.url);
        if !title.is_empty() { title.into() } else if !host.is_empty() { host } else { "New tab".into() }
    }
}

/// A question the page is stopped on, and the line its answer is written in.
struct Asked {
    tab: String,
    said: Value,
    answer: Option<Entity<InputState>>,
    focus: FocusHandle,
}

pub struct Browser {
    project: String,
    /// The thread whose panel this is, so its agent's own tab can follow the one in front here.
    session: Option<String>,
    link: Link,
    socket: Option<WsHandle>,
    reader: Option<Task<()>>,
    retry: Option<Task<()>>,
    attempts: usize,
    /// The server sends the next picture only when it hears that one is done with.
    acks: bool,
    viewer: String,
    tabs: Vec<Tab>,
    front: Option<String>,
    /// The tab to come back to, whatever the server puts in front first.
    wanted: Option<String>,
    /// Asked for from outside, and not in front yet.
    pointed: Option<String>,
    settled: bool,
    dialogs: HashMap<String, Value>,
    agents: HashMap<String, Value>,
    viewports: HashMap<String, Value>,
    error: Option<String>,
    motion: Option<Value>,
    picture: Option<(Arc<RenderImage>, Frame)>,
    /// Pictures replaced since the last one was drawn, whose room on the graphics card is given back then.
    spent: Vec<Arc<RenderImage>>,
    decoding: Option<Task<()>>,
    /// The newest picture that came while one was being decoded.
    waiting: Option<Vec<u8>>,
    unseen: u8,
    asleep: bool,
    bounds: Bounds<Pixels>,
    /// How many of the screen's dots one pixel is.
    density: f32,
    sizing: Option<Task<()>>,
    sized: bool,
    focus: FocusHandle,
    address: Entity<InputState>,
    typing: bool,
    /// What the address was last set to.
    shown: String,
    asked: Option<Asked>,
    clicks: Option<Clicks>,
    pressed: Option<(MouseButton, u8)>,
    /// Keys that are down in the page, as they are to be let go of.
    down: BTreeMap<String, Value>,
    held: Modifiers,
    composing: bool,
    /// The reader asked for the keyboard; a tap alone never raises it.
    soft: bool,
    driver: Option<(Value, i64)>,
    strip: ScrollHandle,
}

fn button_name(b: MouseButton) -> (&'static str, u8) {
    match b {
        MouseButton::Left => ("left", 1),
        MouseButton::Right => ("right", 2),
        MouseButton::Middle => ("middle", 4),
        MouseButton::Navigate(NavigationDirection::Back) => ("back", 8),
        MouseButton::Navigate(NavigationDirection::Forward) => ("forward", 16),
    }
}

/// What a close code means to a person, and whether pressing Reconnect has any chance.
fn ending(code: u16) -> Option<(&'static str, bool)> {
    Some(match code {
        4000 => ("The browser was closed.", true),
        4001 => ("The server refused the token.", false),
        4003 => ("This server has no Chrome to run.", false),
        4004 => ("This project no longer exists.", false),
        4029 => ("Too many browsers are running on this server.", true),
        _ => return None,
    })
}

/// Whether the server can run one, asked as soon as somebody wants to know.
pub fn available(cx: &App) -> bool {
    store(cx).read(cx).has("browserPanel") && pages::fetch("/api/browser/status", cx).is_some_and(|s| s["available"] == true)
}

impl Browser {
    pub fn new(project: String, session: Option<String>, tab: Option<String>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let host = store(cx).read(cx).server().map_or("the server".to_string(), |s| net::host_of(&s.url));
        let address = cx.new(|cx| InputState::new(window, cx).placeholder(format!("Search or type a URL \u{b7} browsing from {host}")));
        cx.subscribe_in(&address, window, |this, line, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } => {
                let typed = line.read(cx).value().to_string();
                this.go(&typed, window, cx);
            }
            InputEvent::Focus => {
                this.typing = true;
                // After the press that brought the caret has put it somewhere.
                cx.on_next_frame(window, |this, window, cx| this.address.update(cx, |a, cx| a.select_all(window, cx)));
            }
            InputEvent::Blur => {
                this.typing = false;
                this.shown.clear();
                cx.notify();
            }
            _ => {}
        })
        .detach();
        let focus = cx.focus_handle();
        cx.on_blur(&focus, window, |this, window, cx| {
            this.let_go(window, cx);
            this.soft = false;
        })
        .detach();
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let own = cx.entity_id();
        cx.on_release(move |this, cx| {
            panel::forget(own, cx);
            for image in this.spent.drain(..).chain(this.picture.take().map(|p| p.0)) {
                cx.drop_image(image, None);
            }
        })
        .detach();
        let mut this = Self {
            project,
            session,
            link: Link::Opening,
            socket: None,
            reader: None,
            retry: None,
            attempts: 0,
            acks: false,
            viewer: String::new(),
            tabs: Vec::new(),
            front: None,
            wanted: tab,
            pointed: None,
            settled: false,
            dialogs: HashMap::new(),
            agents: HashMap::new(),
            viewports: HashMap::new(),
            error: None,
            motion: None,
            picture: None,
            spent: Vec::new(),
            decoding: None,
            waiting: None,
            unseen: 0,
            asleep: false,
            bounds: Bounds::default(),
            density: 1.,
            sizing: None,
            sized: false,
            focus,
            address,
            typing: false,
            shown: String::new(),
            asked: None,
            clicks: None,
            pressed: None,
            down: BTreeMap::new(),
            held: Modifiers::default(),
            composing: false,
            soft: false,
            driver: None,
            strip: ScrollHandle::new(),
        };
        this.connect(cx);
        this
    }

    /// The tab a reload should come back to.
    pub fn tab(&self) -> Option<&str> {
        self.wanted.as_deref()
    }

    /// Show this tab, without moving it for anybody else.
    pub fn look_at(&mut self, tab: String, cx: &mut Context<Self>) {
        self.wanted = Some(tab.clone());
        if self.front.as_ref() != Some(&tab) {
            self.pointed = Some(tab);
            self.follow_pointer();
        }
        cx.notify();
    }

    fn follow_pointer(&mut self) {
        let Some(tab) = self.pointed.clone().filter(|_| matches!(self.link, Link::Open)) else { return };
        if self.tabs.iter().any(|t| t.id == tab) {
            self.say(json!({"type": "watch", "tabId": tab}));
        } else if !self.tabs.is_empty() {
            self.pointed = None;
        }
    }

    // ---- the socket ----

    fn connect(&mut self, cx: &mut Context<Self>) {
        self.retry = None;
        self.socket = None;
        (self.acks, self.settled, self.waiting, self.motion) = (false, false, None, None);
        let url = store(cx).read(cx).server().map(|s| {
            let mut params = vec![("projectId", self.project.as_str())];
            params.extend(self.session.as_deref().map(|id| ("sessionId", id)));
            s.socket_url("/browser", &params)
        });
        let Some(url) = url else {
            self.link = Link::Ended { reason: "Connect to a server to use its browser.".into(), retry: false };
            return;
        };
        self.link = Link::Opening;
        let (socket, mut events) = net::connect(url);
        self.socket = Some(socket);
        self.reader = Some(cx.spawn(async move |this, cx| {
            while let Some(event) = events.next().await {
                let ended = matches!(event, WsEvent::Closed { .. });
                if this.update(cx, |this, cx| this.on_event(event, cx)).is_err() || ended {
                    return;
                }
            }
        }));
        cx.notify();
    }

    fn on_event(&mut self, event: WsEvent, cx: &mut Context<Self>) {
        match event {
            WsEvent::Open => self.attempts = 0,
            WsEvent::Binary(bytes) => self.on_picture(bytes, cx),
            WsEvent::Text(text) => {
                if let Ok(message) = serde_json::from_str::<Value>(&text) {
                    self.on_message(message, cx);
                    cx.notify();
                }
            }
            WsEvent::Closed { code, reason } => {
                self.socket = None;
                let said = |known: &str| if reason.is_empty() { known.to_string() } else { reason.clone() };
                if let Some((known, retry)) = code.and_then(ending) {
                    self.link = Link::Ended { reason: said(known), retry };
                } else if let Some(wait) = RETRY_MS.get(self.attempts) {
                    self.attempts += 1;
                    self.link = Link::Opening;
                    self.retry = Some(cx.spawn(async move |this, cx| {
                        sleep(*wait, cx).await;
                        let _ = this.update(cx, |this, cx| this.connect(cx));
                    }));
                } else {
                    self.link = Link::Ended { reason: said("Lost the connection to the browser."), retry: true };
                }
                cx.notify();
            }
        }
    }

    fn on_message(&mut self, m: Value, cx: &mut Context<Self>) {
        let tab = m["tabId"].as_str().unwrap_or_default().to_string();
        fn put(held: &mut HashMap<String, Value>, tab: String, value: &Value) {
            if value.is_null() { held.remove(&tab) } else { held.insert(tab, value.clone()) };
        }
        match m["type"].as_str().unwrap_or_default() {
            "hello" => {
                if m["version"] != input::PROTOCOL {
                    self.socket = None;
                    self.link = Link::Ended { reason: format!("The server speaks browser protocol {}; this app speaks {}.", m["version"], input::PROTOCOL), retry: false };
                    return;
                }
                self.acks = m["frameAcks"] == true;
                self.viewer = m["viewerId"].as_str().unwrap_or_default().into();
                self.link = Link::Open;
                // A new socket is a new viewer, and is told everything again.
                self.dialogs.clear();
                self.agents.clear();
                self.viewports.clear();
                self.error = None;
            }
            "tabs" => {
                let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
                self.tabs = m["tabs"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|t| Tab { id: text(&t["id"]), url: text(&t["url"]), title: text(&t["title"]), favicon: text(&t["favicon"]), loading: t["loading"] == true, by_agent: t["openedBy"]["kind"] == "agent" })
                    .collect();
                let open = |id: &String| self.tabs.iter().any(|t| t.id == *id);
                self.dialogs.retain(|id, _| open(id));
                self.agents.retain(|id, _| open(id));
                self.viewports.retain(|id, _| open(id));
                self.follow_pointer();
            }
            "front" => self.on_front(m["tabId"].as_str().map(str::to_string), cx),
            "dialog" => put(&mut self.dialogs, tab, &m["dialog"]),
            "agent" => put(&mut self.agents, tab, &m["activity"]),
            "viewport" => {
                self.viewports.insert(tab, m);
            }
            "error" => self.error = m["message"].as_str().map(str::to_string),
            _ => {}
        }
    }

    fn on_front(&mut self, front: Option<String>, cx: &mut Context<Self>) {
        // Behind another panel there is nothing in front by this one's own asking.
        if self.asleep && front.is_none() {
            return;
        }
        if front != self.front {
            self.spent.extend(self.picture.take().map(|p| p.0));
            self.front = front.clone();
        }
        if !self.settled && !self.tabs.is_empty() {
            self.settled = true;
            if let Some(id) = self.wanted.clone().filter(|w| Some(w) != front.as_ref() && self.tabs.iter().any(|t| t.id == *w)) {
                self.say(json!({"type": "watch", "tabId": id}));
                return;
            }
        }
        if self.pointed == front {
            self.pointed = None;
        }
        if front.is_some() {
            if self.pointed.is_none() {
                self.wanted = front;
            }
            self.size_page(false, cx);
        }
    }

    /// Straight onto the socket, after any movement that came before it.
    fn say(&mut self, command: Value) {
        let motion = self.motion.take();
        if let Some(socket) = self.socket.as_ref().filter(|_| matches!(self.link, Link::Open)) {
            motion.into_iter().chain([command]).for_each(|c| {
                socket.send(c.to_string());
            });
        }
    }

    /// Movement waits for the next frame and is merged with what follows it, so a trackpad's burst is
    /// one command and the page stops when the hand does.
    fn send(&mut self, command: Value, window: &mut Window, cx: &mut Context<Self>) {
        if !input::is_motion(&command) {
            return self.say(command);
        }
        let Some(last) = self.motion.take() else {
            self.motion = Some(command);
            cx.on_next_frame(window, |this, _, _| {
                if let Some(motion) = this.motion.take() {
                    this.say(motion);
                }
            });
            return;
        };
        match input::merge(&last, &command) {
            Some(both) => self.motion = Some(both),
            None => {
                self.say(last);
                self.motion = Some(command);
            }
        }
    }

    fn done_with_one(&self) {
        if let Some(socket) = self.socket.as_ref().filter(|_| self.acks) {
            socket.send(json!({"type": "frameAck"}).to_string());
        }
    }

    // ---- pictures ----

    fn on_picture(&mut self, bytes: Vec<u8>, cx: &mut Context<Self>) {
        if self.decoding.is_some() {
            // The one that was waiting is out of date, and done with.
            if self.waiting.replace(bytes).is_some() {
                self.done_with_one();
            }
            return;
        }
        let Some((frame, at)) = input::decode(&bytes).filter(|(f, _)| Some(&f.tab) == self.front.as_ref()) else { return self.done_with_one() };
        let decoded = decode(bytes[at..].to_vec(), cx);
        self.decoding = Some(cx.spawn(async move |this, cx| {
            let image = decoded.await;
            let _ = this.update(cx, |this, cx| {
                this.done_with_one();
                if let Some(image) = image.filter(|_| Some(&frame.tab) == this.front.as_ref()) {
                    this.spent.extend(this.picture.replace((image, frame)).map(|p| p.0));
                    this.unseen = this.unseen.saturating_add(1);
                    if this.unseen == UNSEEN {
                        this.asleep = true;
                        this.say(json!({"type": "watch", "tabId": null}));
                    }
                }
                this.decoding = None;
                if let Some(next) = this.waiting.take() {
                    this.on_picture(next, cx);
                }
                cx.notify();
            });
        }));
    }

    /// The panel is on screen: somebody is shown what comes.
    fn seen(&mut self) {
        self.unseen = 0;
        if std::mem::take(&mut self.asleep)
            && let Some(tab) = self.wanted.clone().or(self.front.clone())
        {
            self.say(json!({"type": "watch", "tabId": tab}));
        }
    }

    fn size(&self) -> (f32, f32) {
        (f32::from(self.bounds.size.width), f32::from(self.bounds.size.height))
    }

    fn placed(&mut self, bounds: Bounds<Pixels>, density: f32, cx: &mut Context<Self>) {
        self.density = density;
        let resized = bounds.size != self.bounds.size;
        self.bounds = bounds;
        if !resized {
            return;
        }
        // Opening a panel is not disagreeing with an agent about the size; resizing one is.
        let force = std::mem::replace(&mut self.sized, true);
        self.sizing = Some(cx.spawn(async move |this, cx| {
            sleep(SIZING_MS, cx).await;
            let _ = this.update(cx, |this, cx| this.size_page(force, cx));
        }));
        cx.notify();
    }

    fn agent_sized(&self) -> bool {
        self.front.as_ref().and_then(|f| self.viewports.get(f)).is_some_and(|v| v["owner"]["kind"] == "agent")
    }

    /// Say which size the page is to be. An agent's own size stands until the reader disagrees.
    fn size_page(&mut self, force: bool, cx: &mut Context<Self>) {
        let (width, height) = self.size();
        if width < 1. || height < 1. || (!force && self.agent_sized()) {
            return;
        }
        let page = input::page_size(prefs::get(cx).page_fit, width, height).or_else(|| force.then(|| input::widescreen(width, height)));
        if let Some((width, height)) = page {
            self.say(json!({"type": "viewport", "width": width, "height": height, "dpr": self.density, "force": force}));
        }
    }

    /// Take the size back from another panel before acting in this one, never from an agent.
    fn claim(&mut self, cx: &mut Context<Self>) {
        let other = self.front.as_ref().and_then(|f| self.viewports.get(f)).is_some_and(|v| v["owner"]["kind"] == "viewer" && v["owner"]["viewerId"] != self.viewer.as_str());
        if other {
            self.size_page(false, cx);
        }
    }

    // ---- pointer ----

    fn to_page(&self, at: Point<Pixels>, held: bool) -> Option<(f32, f32)> {
        let (width, height) = self.size();
        let at = at - self.bounds.origin;
        input::to_page(at.x.into(), at.y.into(), width, height, &self.picture.as_ref()?.1, held)
    }

    /// The tab that can be acted on: in front, and not stopped on a question.
    fn live(&self) -> Option<String> {
        self.front.clone().filter(|f| !self.dialogs.contains_key(f))
    }

    fn on_down(&mut self, e: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.live() else { return };
        self.focus.focus(window, cx);
        self.claim(cx);
        let Some(at) = self.to_page(e.position, false) else { return };
        let (name, bit) = button_name(e.button);
        let click = input::next_click(self.clicks, now_ms(), e.position.x.into(), e.position.y.into(), name);
        self.clicks = Some(click);
        self.pressed = Some((e.button, click.count));
        self.send(input::mouse(&tab, "mousePressed", at, name, bit, click.count, input::modifiers(&e.modifiers)), window, cx);
        cx.notify();
    }

    fn on_move(&mut self, e: &MouseMoveEvent, over: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.live() else { return };
        let held = self.pressed.filter(|_| e.pressed_button.is_some());
        if !over && held.is_none() {
            return;
        }
        let Some(at) = self.to_page(e.position, held.is_some()) else { return };
        let (name, bit) = held.map_or(("none", 0), |(b, _)| button_name(b));
        self.send(input::mouse(&tab, "mouseMoved", at, name, bit, 0, input::modifiers(&e.modifiers)), window, cx);
    }

    fn on_up(&mut self, e: &MouseUpEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some((_, count)) = self.pressed.take_if(|(b, _)| *b == e.button) else { return };
        let (Some(tab), Some(at)) = (self.front.clone(), self.to_page(e.position, true)) else { return };
        self.send(input::mouse(&tab, "mouseReleased", at, button_name(e.button).0, 0, count, input::modifiers(&e.modifiers)), window, cx);
    }

    fn on_wheel(&mut self, e: &ScrollEvent, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(tab), Some(at)) = (self.live(), self.to_page(e.position, false)) else { return };
        let moved = e.delta.pixel_delta(gpui_kit::px(16.));
        // A finger takes the page with it, so its travel is measured in the page's own pixels.
        let scale = if e.source == ScrollSource::Touch {
            let (width, height) = self.size();
            self.picture.as_ref().and_then(|(_, f)| input::letterbox(width, height, f.width, f.height)).map_or(1., |(_, s)| s)
        } else {
            1.
        };
        // GPUI says which way the page goes, a wheel which way the reader does.
        let by = |n: Pixels| -f32::from(n) / scale;
        self.send(input::wheel(&tab, at, (by(moved.x), by(moved.y)), input::modifiers(&e.modifiers)), window, cx);
        cx.stop_propagation();
    }

    /// Held still: a right click where the finger is.
    fn on_long_press(&mut self, e: &LongPressEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.prevent_default();
        let (Some(tab), Some(at)) = (self.live(), self.to_page(e.start_position, false)) else { return };
        if e.phase == TouchPhase::Started {
            self.say(input::mouse(&tab, "mousePressed", at, "right", 2, 1, 0));
            self.say(input::mouse(&tab, "mouseReleased", at, "right", 0, 1, 0));
        }
        cx.stop_propagation();
    }

    // ---- keys ----

    fn on_key_down(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.live().filter(|_| !self.composing) else { return };
        let stroke = &e.keystroke;
        if input::is_paste(stroke) {
            // A browser page hands over the clipboard itself, if the press is left to it.
            if !platform::IS_WEB {
                if let Some(text) = cx.read_from_clipboard().and_then(|c| c.text()) {
                    self.say(json!({"type": "text", "tabId": tab, "text": text}));
                }
                cx.stop_propagation();
            }
            return;
        }
        if stroke.key == "escape" && stroke.modifiers.shift {
            // The way out of the page for somebody without a pointer.
            window.blur(cx);
            return cx.stop_propagation();
        }
        let Some(command) = input::key(&tab, stroke, true, e.is_held) else { return };
        self.claim(cx);
        if let Some(up) = input::key(&tab, stroke, false, false) {
            self.down.insert(stroke.key.clone(), up);
        }
        self.send(command, window, cx);
        cx.stop_propagation();
    }

    fn on_key_up(&mut self, e: &KeyUpEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(mut up) = self.down.remove(&e.keystroke.key) else { return };
        up["modifiers"] = json!(input::modifiers(&e.keystroke.modifiers));
        self.send(up, window, cx);
        cx.stop_propagation();
    }

    /// Shift, Ctrl, Alt and Cmd are keys of their own to a page.
    fn on_modifiers(&mut self, e: &ModifiersChangedEvent, window: &mut Window, cx: &mut Context<Self>) {
        let (was, now) = (std::mem::replace(&mut self.held, e.modifiers), e.modifiers);
        let Some(tab) = self.live() else { return };
        for (name, before, after) in [("shift", was.shift, now.shift), ("control", was.control, now.control), ("alt", was.alt, now.alt), ("platform", was.platform, now.platform)] {
            if before == after {
                continue;
            }
            let stroke = Keystroke { key: name.into(), modifiers: now, key_char: None };
            if after && let Some(up) = input::key(&tab, &stroke, false, false) {
                self.down.insert(name.into(), up);
            } else if !after && self.down.remove(name).is_none() {
                continue;
            }
            if let Some(command) = input::key(&tab, &stroke, after, false) {
                self.send(command, window, cx);
            }
        }
    }

    /// A key whose release the page would never hear is let go of for it.
    fn let_go(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.held = Modifiers::default();
        for (_, mut up) in std::mem::take(&mut self.down) {
            up["modifiers"] = json!(0);
            self.send(up, window, cx);
        }
        cx.notify();
    }

    // ---- going places ----

    fn go(&mut self, typed: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(url) = input::address(typed) else { return };
        match self.front.clone() {
            Some(tab) => self.say(json!({"type": "navigate", "tabId": tab, "action": "url", "url": url})),
            None => self.say(json!({"type": "tab", "action": "new", "url": url})),
        }
        self.focus.focus(window, cx);
    }

    fn history(&mut self, action: &'static str) {
        if let Some(tab) = self.front.clone() {
            self.say(json!({"type": "navigate", "tabId": tab, "action": action}));
        }
    }

    fn answer(&mut self, accept: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(asked) = self.asked.take() else { return };
        let mut command = json!({"type": "dialog", "tabId": asked.tab, "accept": accept});
        if let Some(line) = asked.answer.filter(|_| accept) {
            command["promptText"] = json!(line.read(cx).value().to_string());
        }
        self.dialogs.remove(&asked.tab);
        self.say(command);
        self.focus.focus(window, cx);
        cx.notify();
    }

    /// Who is driving: the action under way, or the last one while its thread still works.
    fn driving(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Option<(Value, bool)> {
        let now = now_ms();
        if let Some(live) = self.front.as_ref().and_then(|f| self.agents.get(f)) {
            self.driver = Some((live.clone(), now));
            return Some((live.clone(), true));
        }
        let (last, at) = self.driver.as_mut()?;
        let id = last["sessionId"].as_str().unwrap_or_default();
        let shared = store(cx);
        let working = shared.read(cx).open_thread(id).is_some_and(|t| {
            let d = &t.read(cx).data;
            d.turn_active || d.paused
        });
        if working {
            *at = now;
        } else if now - *at > LINGER_MS {
            self.driver = None;
            return None;
        }
        let last = last.clone();
        cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(std::time::Duration::from_millis(1_000)).await;
            let _ = this.update(cx, |_, cx| cx.notify());
        })
        .detach();
        (last["tabId"].as_str() == self.front.as_deref()).then_some((last, false))
    }
}

/// A JPEG as something GPUI can draw, made away from the thread that draws.
#[cfg(target_family = "wasm")]
fn decode(bytes: Vec<u8>, cx: &App) -> Task<Option<Arc<RenderImage>>> {
    cx.spawn(async move |_| {
        let (width, height, pixels) = crate::web::decode(bytes).await?;
        drawable(image::RgbaImage::from_raw(width, height, pixels)?)
    })
}
#[cfg(not(target_family = "wasm"))]
fn decode(bytes: Vec<u8>, cx: &App) -> Task<Option<Arc<RenderImage>>> {
    cx.background_executor().spawn(async move { drawable(image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg).ok()?.into_rgba8()) })
}

pub fn drawable(mut pixels: image::RgbaImage) -> Option<Arc<RenderImage>> {
    pixels.chunks_exact_mut(4).for_each(|p| p.swap(0, 2));
    Some(Arc::new(RenderImage::new(vec![image::Frame::new(pixels)])))
}

/// Text that comes without a key that could be named: an input method, a soft keyboard, a paste.
/// The page is told of it and nothing is kept, so there is always one character here to rub out.
impl EntityInputHandler for Browser {
    fn text_for_range(&mut self, range: std::ops::Range<usize>, adjusted: &mut Option<std::ops::Range<usize>>, _: &mut Window, _: &mut Context<Self>) -> Option<String> {
        let (from, to) = (range.start.min(1), range.end.min(1));
        *adjusted = Some(from..to);
        Some(" "[from..to].into())
    }
    fn selected_text_range(&mut self, _: bool, _: &mut Window, _: &mut Context<Self>) -> Option<UTF16Selection> {
        Some(UTF16Selection { range: 1..1, reversed: false })
    }
    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<std::ops::Range<usize>> {
        self.composing.then_some(1..1)
    }
    fn unmark_text(&mut self, _: &mut Window, _: &mut Context<Self>) {
        self.composing = false;
    }
    fn replace_text_in_range(&mut self, range: Option<std::ops::Range<usize>>, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.composing = false;
        let Some(tab) = self.live() else { return };
        if !text.is_empty() {
            return self.say(json!({"type": "text", "tabId": tab, "text": text}));
        }
        if range.is_some_and(|r| !r.is_empty()) {
            let stroke = Keystroke { key: "backspace".into(), ..Default::default() };
            for down in [true, false] {
                if let Some(command) = input::key(&tab, &stroke, down, false) {
                    self.send(command, window, cx);
                }
            }
        }
    }
    fn replace_and_mark_text_in_range(&mut self, _: Option<std::ops::Range<usize>>, text: &str, _: Option<std::ops::Range<usize>>, _: &mut Window, _: &mut Context<Self>) {
        self.composing = !text.is_empty();
    }
    fn bounds_for_range(&mut self, _: std::ops::Range<usize>, bounds: Bounds<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        Some(Bounds::new(bounds.origin, size(gpui_kit::px(1.), gpui_kit::px(16.))))
    }
    fn character_index_for_point(&mut self, _: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        None
    }
    fn accepts_text_input(&self, _: &mut Window, _: &mut Context<Self>) -> bool {
        self.soft || !platform::coarse()
    }
}

impl Focusable for Browser {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

const FITS: [(Fit, ui::Glyph, &str, &str); 3] = [
    (Fit::Ratio, i!("frame"), "Fit to 16:9", "The page keeps a browser window's shape, with bars where the panel is a different one."),
    (Fit::Fill, i!("maximize-2"), "Fill the panel", "The page takes the panel's whole box and reflows to it, whatever shape the split is."),
    (Fit::Free, i!("scaling"), "Keep the page's size", "Declare no size at all: the page stays at the size it already has, scaled into the panel."),
];

impl Browser {
    fn tab_strip(&self, c: &Colors, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let open = matches!(self.link, Link::Open);
        let tabs: Vec<AnyElement> = self
            .tabs
            .iter()
            .enumerate()
            .map(|(n, t)| {
                let on = Some(&t.id) == self.front.as_ref();
                let driven = self.agents.contains_key(&t.id);
                let mark = if t.loading {
                    ui::spinner(14., c.tint).into_any_element()
                } else if driven || t.by_agent {
                    icon(i!("bot"), 14., if driven { c.tint } else { c.muted_fg }).into_any_element()
                } else {
                    let tone = if on { c.foreground } else { c.muted_fg };
                    ui::picture(&t.favicon, 14., false, cx, || icon(i!("globe"), 14., tone).into_any_element())
                };
                let (pick, close) = (t.id.clone(), t.id.clone());
                let name = t.name();
                row()
                    .id(("page-tab", n))
                    .role(Role::Tab)
                    .aria_label(name.clone())
                    .aria_selected(on)
                    .flex_shrink_0()
                    .h_full()
                    .max_w(px(192.))
                    .gap(px(6.))
                    .pl(px(10.))
                    .pr(px(4.))
                    .border_r_1()
                    .border_color(c.border)
                    .cursor_pointer()
                    .text_size(px(12.))
                    .when(on, |d| d.bg(c.background).font_weight(FontWeight::MEDIUM))
                    .when(!on, |d| d.text_color(c.muted_fg).hover(|s| s.bg(c.hover)))
                    .when(!t.url.is_empty(), |d| d.tooltip(ui::tip_of(t.url.clone())))
                    .child(mark)
                    .child(div().min_w_0().truncate().child(name.clone()))
                    .child(key(("page-tab-close", n), i!("x"), "Close tab").dim(Dim::Xs).size(px(20.)).on_click(cx.listener(move |this, _, _, cx| {
                        this.say(json!({"type": "tab", "action": "close", "tabId": close}));
                        cx.notify();
                    })))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.wanted = Some(pick.clone());
                        this.pointed = None;
                        this.say(json!({"type": "tab", "action": "select", "tabId": pick}));
                        cx.notify();
                    }))
                    .into_any_element()
            })
            .collect();
        row().w_full().h(px(32.)).flex_shrink_0().border_b_1().border_color(c.border).child(
            row().id("page-tabs").role(Role::TabList).h_full().min_w_0().overflow_x_scroll().track_scroll(&self.strip).children(tabs).child(
                row().flex_shrink_0().h_full().px(px(4.)).child(key("page-tab-new", i!("plus"), "New tab").dim(Dim::Xs).disabled(!open).on_click(cx.listener(|this, _, _, _| this.say(json!({"type": "tab", "action": "new"}))))),
            ),
        )
    }

    fn toolbar(&mut self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let front = self.front.clone();
        let tab = self.tabs.iter().find(|t| Some(&t.id) == front.as_ref());
        let loading = tab.is_some_and(|t| t.loading);
        let url = tab.map(|t| t.url.clone()).filter(|u| u != "about:blank").unwrap_or_default();
        if !self.typing && self.shown != url {
            self.shown = url.clone();
            self.address.update(cx, |a, cx| a.set_value(url, window, cx));
        }
        let none = front.is_none();
        let act = |id: &'static str, glyph: ui::Glyph, tip: &'static str, action: &'static str| key(id, glyph, tip).dim(Dim::Xs).tint(c.foreground).disabled(none).on_click(cx.listener(move |this, _, _, _| this.history(action)));
        let viewport = front.as_ref().and_then(|f| self.viewports.get(f)).filter(|v| v["owner"]["kind"] == "agent").map(|v| format!("{}\u{d7}{}", v["width"], v["height"]));
        let fit = prefs::get(cx).page_fit;
        let now = FITS.iter().find(|f| f.0 == fit).unwrap_or(&FITS[0]);
        let this = cx.entity().downgrade();
        let soft = self.soft;
        row()
            .w_full()
            .min_h(px(34.))
            .flex_shrink_0()
            .gap(px(4.))
            .px(px(8.))
            .py(px(4.))
            .border_b_1()
            .border_color(c.border)
            .child(act("page-back", i!("arrow-left"), "Back", "back"))
            .child(act("page-forward", i!("arrow-right"), "Forward", "forward"))
            .child(if loading { act("page-stop", i!("x"), "Stop", "stop") } else { act("page-reload", i!("rotate-cw"), "Reload", "reload") })
            .child(
                row()
                    .id("address")
                    .aria_label("Address")
                    .flex_1()
                    .min_w_0()
                    .h(px(24.))
                    .px(px(8.))
                    .rounded(px(7.))
                    .border_1()
                    .border_color(if self.typing { c.tint } else { c.border })
                    .bg(c.well)
                    .when(!matches!(self.link, Link::Open), |d| d.opacity(0.5))
                    .capture_action(cx.listener(|this, _: &gpui_kit::component::input::Escape, window, cx| {
                        this.focus.focus(window, cx);
                        cx.stop_propagation();
                    }))
                    .child(Input::new(&self.address).appearance(false).text_size(px(12.)).h(px(22.))),
            )
            .when_some(viewport, |d, said| {
                d.child(
                    button("page-size", "")
                        .content(row().gap(px(4.)).child(icon(i!("monitor-smartphone"), 14., c.muted_fg)).child(div().text_color(c.muted_fg).child(said)).child("Reset"))
                        .look(Look::Ghost)
                        .dim(Dim::Xs)
                        .tip("An agent set this page's size. Reset fits it to this panel.")
                        .on_click(cx.listener(|this, _, _, cx| this.size_page(true, cx))),
                )
            })
            .child(key("page-fit", now.1, format!("Page fit: {}", now.2)).dim(Dim::Xs).tint(c.foreground).disabled(none).menu_from(crate::float::From::TopRight, move |menu, _, _| {
                FITS.iter().fold(menu.panel().width(280.).section("Page fit"), |menu, (value, glyph, label, hint)| {
                    let (this, value) = (this.clone(), *value);
                    menu.item(Item::new(*label).glyph(glyph).detail(*hint).wrapped().checked(value == fit).on_click(move |_, _, cx| {
                        prefs::update(cx, |p| p.page_fit = value);
                        // Another shape is the reader sizing this panel.
                        let _ = this.update(cx, |this, cx| this.size_page(true, cx));
                    }))
                })
            }))
            .when(platform::coarse(), |d| {
                d.child(key("page-keyboard", i!("keyboard"), "Type into the page").dim(Dim::Xs).tint(if soft { c.tint } else { c.muted_fg }).on_click(cx.listener(|this, _, window, cx| {
                    let on = !this.soft;
                    this.focus.focus(window, cx);
                    this.soft = on;
                    if on { window.request_virtual_keyboard() } else { window.dismiss_virtual_keyboard() }
                    cx.notify();
                })))
            })
    }

    /// The picture, and everything the reader does to it.
    fn surface(&self, c: &Colors, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let (this, own) = (cx.entity(), cx.entity());
        let focus = self.focus.clone();
        let ground = c.muted.opacity(0.4);
        canvas(
            move |bounds, window, cx| {
                this.update(cx, |this, cx| this.placed(bounds, window.scale_factor(), cx));
                window.insert_hitbox(bounds, HitboxBehavior::Normal)
            },
            move |bounds, hitbox, window, cx| {
                window.paint_quad(fill(bounds, ground));
                let (picture, spent) = own.update(cx, |this, _| {
                    this.seen();
                    (this.picture.clone(), std::mem::take(&mut this.spent))
                });
                for old in spent {
                    let _ = window.drop_image(old);
                }
                if let Some((image, frame)) = picture
                    && let Some((at, _)) = input::letterbox(bounds.size.width.into(), bounds.size.height.into(), frame.width, frame.height)
                {
                    let px = gpui_kit::px;
                    let place = Bounds::new(bounds.origin + point(px(at.x), px(at.y)), size(px(at.width), px(at.height)));
                    let _ = window.paint_image(place, place, Corners::default(), image, 0, false);
                }
                window.handle_input(&focus, ElementInputHandler::new(bounds, own.clone()), cx);
                let (view, over) = (own.clone(), hitbox.clone());
                window.on_mouse_event(move |e: &MouseDownEvent, phase, window, cx| {
                    if phase == DispatchPhase::Bubble && over.is_hovered(window) {
                        view.update(cx, |this, cx| this.on_down(e, window, cx));
                    }
                });
                let (view, over) = (own.clone(), hitbox.clone());
                window.on_mouse_event(move |e: &MouseMoveEvent, phase, window, cx| {
                    if phase == DispatchPhase::Bubble && !cx.has_active_drag() {
                        view.update(cx, |this, cx| this.on_move(e, over.is_hovered(window), window, cx));
                    }
                });
                let view = own.clone();
                window.on_mouse_event(move |e: &MouseUpEvent, phase, window, cx| {
                    // Wherever it is let go, the page hears of it.
                    if phase == DispatchPhase::Capture {
                        view.update(cx, |this, cx| this.on_up(e, window, cx));
                    }
                });
                let (view, over) = (own.clone(), hitbox.clone());
                // Hovering stops counting while a key was the last thing pressed; scrolling does not.
                window.on_mouse_event(move |e: &ScrollEvent, phase, window, cx| {
                    if phase == DispatchPhase::Bubble && over.should_handle_scroll(window) {
                        view.update(cx, |this, cx| this.on_wheel(e, window, cx));
                    }
                });
                let (view, over) = (own.clone(), hitbox);
                window.on_mouse_event(move |e: &LongPressEvent, phase, window, cx| {
                    if phase == DispatchPhase::Bubble && over.is_hovered(window) {
                        view.update(cx, |this, cx| this.on_long_press(e, window, cx));
                    }
                });
            },
        )
        .absolute()
        .size_full()
    }

    /// The badge that names who is driving, with their thread's own pause on it.
    fn badge(&self, driver: &Value, live: bool, c: &Colors, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let id = driver["sessionId"].as_str().unwrap_or_default().to_string();
        let shared = store(cx);
        let s = shared.read(cx);
        let session = s.session(&id);
        let agent = session.and_then(|x| s.agent(&x.agent_id));
        let who = agent.map_or("An agent".to_string(), |a| a.name.clone());
        let thread = s.open_thread(&id).cloned();
        let hold = thread.as_ref().map(|t| {
            let d = &t.read(cx).data;
            (d.can_pause && (d.turn_active || d.paused), d.paused)
        });
        row()
            .absolute()
            .top(px(8.))
            .left(px(8.))
            .max_w(relative(0.96))
            .occlude()
            .gap(px(6.))
            .pl(px(8.))
            .pr(px(4.))
            .py(px(4.))
            .rounded(px(8.))
            .border_1()
            .border_color(c.border)
            .bg(c.background.opacity(0.95))
            .shadow(ui::shadow_edge())
            .text_size(px(12.))
            .child(ui::agent_mark(agent.map_or("", |a| &a.icon), 14., c.foreground))
            .child(div().font_weight(FontWeight::MEDIUM).flex_shrink_0().child(format!("{who} is driving")))
            .when_some(session.map(|x| x.title.clone()).filter(|t| !t.is_empty()), |d, title| d.child(div().min_w_0().truncate().text_color(c.muted_fg).child(format!("\u{b7} {title}"))))
            .when(live, |d| d.child(div().flex_shrink_0().text_color(c.muted_fg).child(driver["action"].as_str().unwrap_or_default().to_string())))
            .when_some(thread.zip(hold.filter(|h| h.0)), |d, (thread, (_, paused))| {
                d.child(
                    button("page-pause", if paused { "Resume" } else { "Pause agent" })
                        .glyph(if paused { i!("play") } else { i!("pause") })
                        .look(Look::Ghost)
                        .dim(Dim::Xs)
                        .tint(if paused { c.tint } else { c.muted_fg })
                        .tip(if paused { "Let the agent go on" } else { "Hold the agent at its next step" })
                        .on_click(move |_, _, cx| {
                            let (verb, failure) = if paused { ("resume", "Couldn't continue the turn") } else { ("pause", "Couldn't pause the turn") };
                            thread.update(cx, |t, cx| t.act(verb, json!({}), failure, cx))
                        }),
                )
            })
    }

    /// The page is stopped until this is answered, so it lies over the page and nothing else.
    fn question(&mut self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let tab = self.front.clone()?;
        let Some(said) = self.dialogs.get(&tab).cloned() else {
            self.asked = None;
            return None;
        };
        if self.asked.as_ref().is_none_or(|a| a.tab != tab || a.said != said) {
            let answer = (said["type"] == "prompt").then(|| {
                let first = said["defaultValue"].as_str().unwrap_or_default().to_string();
                // Put in rather than given, so the caret is after it.
                cx.new(|cx| {
                    let mut line = InputState::new(window, cx);
                    line.set_value(first, window, cx);
                    line
                })
            });
            let focus = cx.focus_handle();
            match &answer {
                Some(line) => line.update(cx, |l, cx| l.focus(window, cx)),
                None => focus.focus(window, cx),
            }
            self.asked = Some(Asked { tab, said: said.clone(), answer, focus });
        }
        let asked = self.asked.as_ref()?;
        let kind = said["type"].as_str().unwrap_or("alert");
        let leaving = kind == "beforeunload";
        let heading = match kind {
            "beforeunload" => "Leave this page?",
            "confirm" => "The page asks you to confirm",
            "prompt" => "The page asks for an answer",
            _ => "The page says",
        };
        let alert = kind == "alert";
        let message = said["message"].as_str().unwrap_or_default().to_string();
        Some(
            div()
                .absolute()
                .inset_0()
                .occlude()
                .flex()
                .items_end()
                .justify_center()
                .bg(c.background.opacity(0.4))
                .p(px(12.))
                .child(
                    ui::enter(
                        "page-asks",
                        220,
                        col()
                            .id("page-question")
                            .role(Role::AlertDialog)
                            .aria_label(heading)
                            .track_focus(&asked.focus)
                            .relative()
                            .w_full()
                            .max_w(px(448.))
                            .p(px(12.))
                            .rounded(px(12.))
                            .border_1()
                            .border_color(c.border)
                            .bg(c.popover)
                            .shadow(ui::shadow_float(c))
                            .capture_key_down(cx.listener(move |this, e: &KeyDownEvent, window, cx| match e.keystroke.key.as_str() {
                                "enter" => {
                                    this.answer(true, window, cx);
                                    cx.stop_propagation();
                                }
                                "escape" if !alert => {
                                    this.answer(false, window, cx);
                                    cx.stop_propagation();
                                }
                                _ => {}
                            }))
                            .child(div().text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(heading))
                            .when(!message.is_empty(), |d| d.child(div().mt(px(4.)).text_size(px(14.)).child(message)))
                            .when_some(asked.answer.clone(), |d, line| d.child(div().mt(px(8.)).child(Input::new(&line))))
                            .child(
                                row()
                                    .mt(px(12.))
                                    .justify_end()
                                    .gap(px(8.))
                                    .when(!alert, |d| d.child(button("page-no", if leaving { "Stay" } else { "Cancel" }).look(Look::Ghost).on_click(cx.listener(|this, _, window, cx| this.answer(false, window, cx)))))
                                    .child(button("page-yes", if leaving { "Leave" } else { "OK" }).look(Look::Primary).on_click(cx.listener(|this, _, window, cx| this.answer(true, window, cx)))),
                            ),
                    ),
                )
                .into_any_element(),
        )
    }
}

/// A box in the middle of a panel that has nothing else to show.
fn alone(glyph: ui::Glyph, title: &str, detail: String, action: Option<AnyElement>, c: &Colors) -> Div {
    div().size_full().flex().items_center().justify_center().p(px(12.)).child(col().items_center().gap(px(10.)).child(ui::empty(glyph, title.to_string(), detail, c).py_0()).children(action))
}

impl Render for Browser {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let base = col().size_full().bg(c.background);
        if !store(cx).read(cx).has("browserPanel") {
            return base.child(alone(i!("globe"), "This server has no browser panel", "It was saved by a build whose server runs one. Update the server to use it here.".into(), None, &c));
        }
        match pages::fetch("/api/browser/status", cx) {
            None => {
                return match pages::failed("/api/browser/status", cx) {
                    Some(error) => base.p(px(12.)).child(ui::notice(i!("circle-alert"), c.destructive, "Couldn't ask the server about its browser", error, &c)),
                    None => base,
                };
            }
            Some(status) if status["available"] != true => {
                return base.child(alone(i!("globe"), "No browser on this server", status["reason"].as_str().unwrap_or_default().into(), None, &c));
            }
            _ => {}
        }
        let front = self.tabs.iter().find(|t| Some(&t.id) == self.front.as_ref());
        let loading = front.is_some_and(|t| t.loading);
        let title = front.map(Tab::name).filter(|n| n != "New tab");
        let asking = self.front.as_ref().is_some_and(|f| self.dialogs.contains_key(f));
        let status = match &self.link {
            Link::Ended { reason, .. } => Some((Tone::Warn, reason.clone().into())),
            _ if asking => Some((Tone::Attention, "The page is asking something".into())),
            _ if loading => Some((Tone::Running, "Loading".into())),
            _ => None,
        };
        let page_name = front.map_or("Browser page".to_string(), |t| format!("Page: {}", t.name()));
        panel::say(cx.entity_id(), Said { title: Some(title.unwrap_or("Browser".into()).into()), detail: "".into(), status }, cx);
        let driver = self.driving(window, cx).filter(|_| self.picture.is_some());
        let ring = driver.as_ref().filter(|d| d.1 && d.0["rect"].is_object()).and_then(|(d, _)| {
            let n = |k: &str| d["rect"][k].as_f64().unwrap_or(0.) as f32;
            let (width, height) = self.size();
            input::to_panel(input::Rect { x: n("x"), y: n("y"), width: n("width"), height: n("height") }, width, height, &self.picture.as_ref()?.1)
        });
        let question = self.question(&c, window, cx);
        let raw = gpui_kit::px;
        let focused = self.focus.is_focused(window);
        let project = store(cx).read(cx).project(&self.project).map_or("this project".to_string(), |p| p.name.clone());
        let ended = match &self.link {
            Link::Ended { reason, retry } => Some((reason.clone(), *retry)),
            _ => None,
        };
        let toolbar = self.toolbar(&c, window, cx);
        base.child(self.tab_strip(&c, cx)).child(toolbar).child(
            div()
                .id("page")
                .key_context("Page")
                .aria_label(page_name)
                .track_focus(&self.focus)
                .relative()
                .flex_1()
                .min_h_0()
                .w_full()
                .overflow_hidden()
                .on_key_down(cx.listener(Self::on_key_down))
                .on_key_up(cx.listener(Self::on_key_up))
                .on_modifiers_changed(cx.listener(Self::on_modifiers))
                .child(self.surface(&c, cx))
                .when(focused, |d| d.child(div().absolute().inset_0().border_1().border_color(c.tint.opacity(0.6))))
                .when(loading, |d| {
                    d.child(div().absolute().top_0().left_0().right_0().h(px(2.)).bg(c.tint.opacity(0.15)).child(crate::motion::round(1_600, move |t| div().h_full().w(relative(0.33)).rounded_full().bg(c.tint).opacity(0.5 + 0.5 * (t * std::f32::consts::PI).sin()))))
                })
                .when_some(ring, |d, r| d.child(div().absolute().left(raw(r.x - 2.)).top(raw(r.y - 2.)).w(raw(r.width + 4.)).h(raw(r.height + 4.)).rounded(px(4.)).border_2().border_color(c.tint)))
                .when_some(driver, |d, (driver, live)| d.child(self.badge(&driver, live, &c, cx)))
                .children(question)
                .when(matches!(self.link, Link::Open) && self.tabs.is_empty(), |d| {
                    d.child(div().absolute().inset_0().child(alone(
                        i!("globe"),
                        "No tabs open",
                        format!("No tabs open in {project}'s browser."),
                        Some(button("page-first", "New tab").look(Look::Outline).glyph(i!("plus")).on_click(cx.listener(|this, _, _, _| this.say(json!({"type": "tab", "action": "new"})))).into_any_element()),
                        &c,
                    )))
                })
                .when(matches!(self.link, Link::Opening), |d| {
                    d.child(row().absolute().top(px(8.)).right(px(8.)).gap(px(6.)).px(px(8.)).py(px(4.)).rounded(px(7.)).bg(c.background.opacity(0.9)).shadow(ui::shadow_edge()).text_size(px(12.)).child(ui::spinner(14., c.tint)).child(ui::shimmer("page-connecting", "connecting\u{2026}", c.tint)))
                })
                .when_some(ended, |d, (reason, retry)| {
                    let again = retry.then(|| {
                        button("page-again", "Reconnect")
                            .look(Look::Outline)
                            .glyph(i!("rotate-cw"))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.attempts = 0;
                                this.connect(cx)
                            }))
                            .into_any_element()
                    });
                    d.child(div().absolute().inset_0().occlude().bg(c.background.opacity(0.8)).child(alone(i!("wifi-off"), "The browser is not connected", reason, again, &c)))
                })
                .when_some(self.error.clone(), |d, error| {
                    d.child(
                        row().absolute().left(px(8.)).right(px(8.)).bottom(px(8.)).occlude().rounded(px(12.)).bg(c.background).child(
                            ui::notice(i!("circle-alert"), c.destructive, error, "", &c).child(key("page-error-close", i!("x"), "Dismiss").dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| {
                                this.error = None;
                                cx.notify();
                            }))),
                        ),
                    )
                }),
        )
    }
}
