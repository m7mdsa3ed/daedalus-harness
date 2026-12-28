//! A window onto the project's browser, which runs on the server and is shared: every panel, device
//! and agent sees the same tabs. This owns only which tab it looks at and the socket it looks through.
//!
//! The page is a stream of pictures one way and what the reader does to them the other.
//!
//! Where this computer has a browser for us (`local`), the panel starts with that one instead, and can be
//! turned to the server's. It hears the same commands and says its tabs the same way, so all but the page
//! itself is one for both. The project's agents use it too while the app has it, and the server's when not.

use crate::theme::px;
use crate::{
    browser_input::{self as input, Clicks, Field, Fit, Frame, Glide, Takes},
    coming,
    cursor::Step,
    float::Item,
    i,
    ide::walk::{self, Walk, Walked as _},
    live::LiveHandle,
    local::{self, Claim, Heard, Local},
    net::{self, WsEvent, WsHandle},
    pages,
    panel::{self, Said, Tone},
    platform::{self, now_ms, sleep},
    prefs,
    store::store,
    theme::{Colors, colors},
    ui::{self, Dim, Input, Look, button, col, icon, key, row},
    webview::{self, Pointer},
    wire::ThreadBrowser,
};
use futures::StreamExt;
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    rc::Rc,
    sync::Arc,
};

const RETRY_MS: [u64; 5] = [500, 1000, 2000, 4000, 8000];
/// How long a panel's size has to hold still before the page is laid out again.
const SIZING_MS: u64 = 150;
/// The badge stays this long after an agent's last action, or it would only ever flash.
const LINGER_MS: i64 = 4_000;
/// Pictures that come for this long and are not drawn mean the panel is behind another. A page that is
/// only slow to draw must not count: turning away from the tab lifts the fingers that are on it.
const UNSEEN_MS: i64 = 1_000;

/// How far a finger goes before it is known which way, and how far it may have gone when the page's
/// answer comes for the page to still have it. GPUI makes a scroll of it after 8.
const TURN: f32 = 6.;
const TOO_LATE: f32 = 40.;

/// A finger on the page.
struct Finger {
    id: TouchId,
    /// What the page knows it by.
    number: usize,
    from: Point<Pixels>,
    at: Point<Pixels>,
}

/// Whose the fingers are. They scroll and tap, unless the page is to follow them itself.
#[derive(Clone, Copy, PartialEq)]
enum Grip {
    Ours,
    Asked(u64),
    Takes(Takes),
    Page,
}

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

/// This computer's browser, as a panel has it.
struct Here {
    local: Entity<Local>,
    pages: Rc<RefCell<webview::Pages>>,
    _news: [Subscription; 2],
}

pub struct Browser {
    project: String,
    /// The thread whose panel this is, so its agent's own tab can follow the one in front here.
    session: Option<String>,
    /// It is turned to this computer's browser, not to the server's.
    local: bool,
    /// It has been seen, and is connected or was. One that nobody has looked at yet starts nothing.
    begun: bool,
    /// This computer's. It goes on while the panel is turned away from it.
    engine: Option<Here>,
    /// It counts among the panels that are turned to that one.
    turned: bool,
    /// An app has this project's browser, and the agents are in it. The server's is another one.
    away: bool,
    /// The server can be reached, as far as the app knows.
    there: bool,
    /// The pointer is over a page of it.
    over: bool,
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
    glide: Glide,
    picture: Option<(Arc<RenderImage>, Frame)>,
    /// Pictures replaced since the last one was drawn, whose room on the graphics card is given back then.
    spent: Vec<Arc<RenderImage>>,
    decoding: Option<Task<()>>,
    /// The newest picture that came while one was being decoded.
    waiting: Option<Vec<u8>>,
    /// When the first picture came that has not been drawn.
    unseen: Option<i64>,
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
    /// The server takes fingers as they are.
    touches: bool,
    fingers: Vec<Finger>,
    grip: Grip,
    asks: u64,
    /// Keys that are down in the page, as they are to be let go of.
    down: BTreeMap<String, Value>,
    held: Modifiers,
    /// The server takes what is being composed, and says which field the page's focus is in.
    typed: bool,
    field: Option<Field>,
    /// Counts what is typed: a field the server read before the last of it is out of date.
    seq: u64,
    /// What an input method is still composing, in the field's own places.
    marked: Option<std::ops::Range<usize>>,
    /// The page's field is another one now, or says something else, and the keyboard has not heard.
    told: bool,
    /// The keyboard is up, for the reader's asking or for a field that was tapped.
    soft: bool,
    /// It came up for a field, and goes with it.
    for_field: bool,
    tapped: bool,
    raise: Option<bool>,
    driver: Option<(Value, i64)>,
    strip: ScrollHandle,
    /// The tab the arrows are on.
    walk: Walk<String>,
    /// The letters over the window (`hints`) have the keyboard, which a page of this computer's would keep.
    lent: bool,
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
fn served(cx: &App) -> bool {
    store(cx).read(cx).has("browserPanel") && pages::fetch("/api/browser/status", cx).is_some_and(|s| s["available"] == true)
}

/// Whether there is one to open a panel on.
pub fn available(cx: &App) -> bool {
    webview::here() || served(cx)
}

/// What an empty address says.
fn hint(local: bool, cx: &App) -> String {
    let from = if local { "this computer".into() } else { store(cx).read(cx).server().map_or("the server".to_string(), |s| net::host_of(&s.url)) };
    format!("Search or type a URL \u{b7} browsing from {from}")
}

impl Browser {
    pub fn new(project: String, session: Option<String>, tab: Option<String>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let local = tab.as_ref().map_or_else(|| local::willing(cx), |tab| local::holds(&project, tab, cx));
        let empty = hint(local, cx);
        let address = cx.new(|cx| InputState::new(window, cx).placeholder(empty));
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
        crate::terminal::own_tab_key(cx);
        let focus = cx.focus_handle().tab_stop(true);
        cx.on_focus(&focus, window, |this, _, cx| this.hold(cx)).detach();
        cx.on_blur(&focus, window, |this, window, cx| {
            if let Some(engine) = &this.engine {
                engine.pages.borrow().unfocus(cx);
            }
            this.let_go(window, cx);
            (this.soft, this.for_field, this.marked) = (false, false, None);
        })
        .detach();
        cx.observe_window_bounds(window, |this, _, _| this.engine.iter().for_each(|engine| engine.pages.borrow().moved())).detach();
        // A page of a minimized window would go on drawing.
        cx.observe_window_visibility(window, |this, now, _, cx| {
            if !now.is_visible() {
                this.engine.iter().for_each(|engine| engine.pages.borrow_mut().hide());
            }
            cx.notify();
        })
        .detach();
        cx.observe(&store(cx), |this, store, cx| {
            let there = store.read(cx).statuses.is_some();
            if std::mem::replace(&mut this.there, there) != there && there {
                this.server_is_back(cx);
            }
            cx.notify();
        })
        .detach();
        let there = store(cx).read(cx).statuses.is_some();
        // What it is to show is known once the thread has been read.
        if let Some(thread) = session.as_deref().and_then(|id| store(cx).read(cx).open_thread(id).cloned()) {
            cx.observe(&thread, |this, _, cx| {
                if !this.begun {
                    cx.notify();
                }
            })
            .detach();
        }
        let own = cx.entity_id();
        cx.on_release(move |this, cx| {
            panel::forget(own, cx);
            if let Some(engine) = this.engine.take() {
                engine.pages.borrow().unfocus(cx);
                let turned = this.turned;
                engine.local.update(cx, |local, cx| {
                    if turned {
                        local.turn(false, cx);
                    }
                    local.leave(cx);
                });
            }
            for image in this.spent.drain(..).chain(this.picture.take().map(|p| p.0)) {
                cx.drop_image(image, None);
            }
        })
        .detach();
        Self {
            project,
            session,
            local,
            begun: false,
            engine: None,
            turned: false,
            away: false,
            there,
            over: false,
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
            glide: Glide::default(),
            picture: None,
            spent: Vec::new(),
            decoding: None,
            waiting: None,
            unseen: None,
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
            touches: false,
            fingers: Vec::new(),
            grip: Grip::Ours,
            asks: 0,
            down: BTreeMap::new(),
            held: Modifiers::default(),
            typed: false,
            field: None,
            seq: 0,
            marked: None,
            told: false,
            soft: false,
            for_field: false,
            tapped: false,
            raise: None,
            driver: None,
            strip: ScrollHandle::new(),
            walk: Walk::new(cx),
            lent: false,
        }
    }

    fn thread(&self, cx: &App) -> Option<LiveHandle> {
        store(cx).read(cx).open_thread(self.session.as_deref()?).cloned()
    }

    /// The first time it is on screen. A panel that came up behind another costs the server nothing before that.
    fn begin(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.begun {
            return;
        }
        if let Some(thread) = self.thread(cx) {
            let live = thread.read(cx);
            let coming = matches!(live.phase, crate::live::Phase::Idle) || live.phase.opening();
            if coming && live.session(cx).is_some_and(|s| !s.draft) {
                return;
            }
            // Its agent is in the server's already, and that is what somebody who opens this wants to see.
            if self.local && self.engine.is_none() && let Some(at) = live.data.browser.as_ref().filter(|b| b.on == "server") {
                (self.local, self.wanted) = (false, Some(at.tab_id.clone()));
            }
        }
        self.begun = true;
        cx.defer_in(window, |this, window, cx| this.go_on(window, cx));
    }

    fn go_on(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let empty = hint(self.local, cx);
        self.address.update(cx, |a, cx| a.set_placeholder(empty, window, cx));
        if self.local { self.start(window, cx) } else { self.connect(cx) }
    }

    /// What was given up on is tried again when there is something to be had.
    fn server_is_back(&mut self, cx: &mut Context<Self>) {
        let waits = match &self.link {
            Link::Opening => true,
            Link::Ended { retry, .. } => *retry,
            Link::Open => false,
        };
        if self.begun && !self.local && self.socket.is_none() && waits {
            self.attempts = 0;
            self.connect(cx);
        }
    }

    /// The tab a reload should come back to. This computer's are gone by then.
    pub fn tab(&self) -> Option<&str> {
        self.wanted.as_deref().filter(|_| !self.local)
    }

    /// The agent of this thread went to another tab. The panel goes along if it was with it, and stays where the
    /// reader has gone somewhere else.
    pub fn follow(&mut self, from: Option<&ThreadBrowser>, to: &ThreadBrowser, window: &mut Window, cx: &mut Context<Self>) {
        if from.is_some_and(|from| self.front.as_ref() == Some(&from.tab_id)) {
            self.look_at(to.tab_id.clone(), window, cx);
        }
    }

    /// Show this tab, of whichever browser it is, without moving the server's for anybody else.
    pub fn look_at(&mut self, tab: String, window: &mut Window, cx: &mut Context<Self>) {
        let here = local::holds(&self.project, &tab, cx);
        self.turn_to(here, window, cx);
        if here {
            self.say(json!({"type": "tab", "action": "select", "tabId": tab}));
            return cx.notify();
        }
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

    // ---- this computer's browser ----

    /// The reader's pick of the two, which the next panel starts with as well.
    fn pick(&mut self, local: bool, window: &mut Window, cx: &mut Context<Self>) {
        prefs::update(cx, |p| p.page_here = local);
        self.turn_to(local, window, cx);
        // The agents go where the reader has said, and not only this panel.
        if !local && let Some(held) = local::find(&self.project, cx) {
            held.update(cx, |held, cx| held.release(cx));
        }
    }

    /// Whether this panel is one of those that are turned to this computer's.
    fn lean(&mut self, on: bool, cx: &mut Context<Self>) {
        if self.turned != on && let Some(engine) = &self.engine {
            self.turned = on;
            engine.local.update(cx, |local, cx| local.turn(on, cx));
        }
    }

    fn turn_to(&mut self, local: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.local == local {
            return;
        }
        if let Some(engine) = &self.engine {
            engine.pages.borrow().unfocus(cx);
        }
        self.local = local;
        self.away = false;
        (self.socket, self.reader, self.retry, self.decoding, self.motion) = (None, None, None, None, None);
        (self.wanted, self.pointed, self.front, self.error) = (None, None, None, None);
        (self.attempts, self.sized) = (0, false);
        self.tabs.clear();
        for image in self.spent.drain(..).chain(self.picture.take().map(|p| p.0)) {
            let _ = window.drop_image(image);
        }
        self.lean(false, cx);
        if self.begun {
            self.go_on(window, cx);
        }
    }

    /// Start it, or go on with it if it runs already.
    fn start(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.engine.is_none() {
            self.link = Link::Opening;
            match local::open(&self.project, window, cx) {
                Ok(local) => {
                    let news = [cx.subscribe_in(&local, window, |this, _, heard: &Heard, window, cx| this.on_heard(heard, window, cx)), cx.observe(&local, |_, _, cx| cx.notify())];
                    let pages = local.update(cx, |local, _| {
                        local.join();
                        local.pages.clone()
                    });
                    self.engine = Some(Here { local, pages, _news: news });
                }
                Err(reason) => {
                    self.link = Link::Ended { reason, retry: true };
                    return cx.notify();
                }
            }
        }
        self.lean(true, cx);
        self.hear_tabs(cx);
        cx.notify();
    }

    /// Whether another panel shows this computer's pages, and this one cannot.
    fn elsewhere(&self, cx: &Context<Self>) -> bool {
        self.local && self.engine.as_ref().is_some_and(|engine| engine.local.read(cx).elsewhere(cx.entity_id()))
    }

    fn on_heard(&mut self, heard: &Heard, window: &mut Window, cx: &mut Context<Self>) {
        // What was pressed in a page is for the panel it is in.
        let own = self.local && !self.elsewhere(cx);
        match heard {
            Heard::Tabs => return self.hear_tabs(cx),
            Heard::Ended(reason) => {
                (self.engine, self.turned) = (None, false);
                if self.local {
                    self.tabs.clear();
                    self.front = None;
                    self.link = Link::Ended { reason: reason.clone(), retry: true };
                }
            }
            Heard::Trouble(said) if own => self.error = Some(said.clone()),
            Heard::Focused if own && !self.focus.is_focused(window) => self.focus.focus(window, cx),
            // What it does may be done to this panel, which is not to be in use then.
            Heard::Pressed(stroke) if own => {
                let stroke = stroke.clone();
                window.defer(cx, move |window, cx| {
                    if stroke.key == "escape" {
                        window.focus_prev(cx);
                    } else {
                        window.dispatch_keystroke(stroke, cx);
                    }
                })
            }
            Heard::Trouble(_) | Heard::Focused | Heard::Pressed(_) => return,
        }
        cx.notify();
    }

    fn hear_tabs(&mut self, cx: &mut Context<Self>) {
        let Some(engine) = self.engine.as_ref().filter(|engine| self.local && engine.local.read(cx).ready()) else { return };
        let said = engine.pages.borrow().said();
        self.agents = engine.local.read(cx).agents.clone();
        self.link = Link::Open;
        said.into_iter().for_each(|message| self.on_message(message, cx));
        cx.notify();
    }

    /// Give the keyboard to the page, all but the app's own shortcuts.
    fn hold(&self, cx: &App) {
        if let Some(engine) = self.engine.as_ref().filter(|_| self.local) {
            engine.pages.borrow().focus(crate::keys::over_page(cx), cx);
        }
    }

    /// Hand on to the page what the pointer did.
    fn hand(&mut self, what: Pointer, at: Point<Pixels>, held: &Modifiers) {
        if let Some(engine) = &self.engine {
            engine.pages.borrow_mut().point(what, at, held);
        }
    }

    /// Put the page under its place in the panel. The answer is the hole to cut and how the pointer looks over
    /// it, or nothing while there is no page to see.
    fn stand(&mut self, at: Bounds<Pixels>, ground: Hsla, window: &mut Window, cx: &mut Context<Self>) -> Option<(usize, CursorStyle)> {
        let own = cx.entity_id();
        let engine = self.engine.as_ref()?;
        if !engine.local.update(cx, |local, _| local.takes(own)) {
            return None;
        }
        let (hole, other) = engine.pages.borrow_mut().place(at, window.scale_factor(), ground);
        let (looks, held) = (engine.pages.borrow().looks(), engine.pages.borrow().held());
        let lent = crate::hints::showing(cx);
        let turned = std::mem::replace(&mut self.lent, lent) != lent;
        // The keyboard is the page's that is in sight, but for the letters over the window, which are typed too.
        if (other || turned) && self.focus.is_focused(window) {
            if lent { self.engine.iter().for_each(|engine| engine.pages.borrow().unfocus(cx)) } else { self.hold(cx) }
        }
        // A drag goes on out there, so the pointer is only gone when it is over.
        if !held && !window.is_window_hovered() && std::mem::take(&mut self.over) {
            self.hand(Pointer::Leave, window.mouse_position(), &Modifiers::default());
        }
        Some((hole?, looks))
    }

    // ---- the socket ----

    fn connect(&mut self, cx: &mut Context<Self>) {
        self.retry = None;
        self.socket = None;
        (self.acks, self.settled, self.waiting, self.motion) = (false, false, None, None);
        (self.typed, self.touches, self.seq) = (false, false, 0);
        self.leave_fingers();
        self.leave_field();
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
                self.typed = m["typing"] == true;
                self.touches = m["touch"] == true;
                self.away = false;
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
            "field" => self.on_field(&tab, &m),
            "grip" => {
                if self.grip == Grip::Asked(m["ask"].as_u64().unwrap_or_default()) {
                    self.grip = Takes::read(&m["takes"]).map_or(Grip::Ours, Grip::Takes);
                }
            }
            "desktop" => self.away = m["held"] == true,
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
            self.glide = Glide::default();
            self.leave_field();
            self.leave_fingers();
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
    fn say(&mut self, mut command: Value) {
        if self.local {
            return self.engine.iter().for_each(|engine| engine.pages.borrow_mut().hear(&command));
        }
        if self.typed && input::is_typing(&command) {
            self.seq += 1;
            command["seq"] = json!(self.seq);
        }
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
                    this.glide.seen(&frame, now_ms());
                    this.spent.extend(this.picture.replace((image, frame)).map(|p| p.0));
                    let now = now_ms();
                    if now - *this.unseen.get_or_insert(now) >= UNSEEN_MS && !this.asleep {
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
        self.unseen = None;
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

    /// The tab of the server's that can be acted on: in front, and not stopped on a question.
    fn live(&self) -> Option<String> {
        self.front.clone().filter(|f| !self.local && !self.dialogs.contains_key(f))
    }

    fn on_down(&mut self, e: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.local {
            self.focus.focus(window, cx);
            self.hold(cx);
            return self.hand(Pointer::Press(e.button, e.click_count), e.position, &e.modifiers);
        }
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
        if self.local {
            // A drag belongs to where it began.
            let down = e.pressed_button.is_some();
            let over = if down { self.engine.as_ref().is_some_and(|engine| engine.pages.borrow().held()) } else { over };
            let left = std::mem::replace(&mut self.over, over) && !over;
            if over || left {
                self.hand(if left { Pointer::Leave } else { Pointer::Move(down) }, e.position, &e.modifiers);
            }
            return;
        }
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
        if self.local {
            self.hand(Pointer::Lift(e.button), e.position, &e.modifiers);
            // To be placed again, which tells the page if the pointer was let go of out of the window.
            return cx.notify();
        }
        let Some((_, count)) = self.pressed.take_if(|(b, _)| *b == e.button) else { return };
        let (Some(tab), Some(at)) = (self.front.clone(), self.to_page(e.position, true)) else { return };
        self.tapped = true;
        self.send(input::mouse(&tab, "mouseReleased", at, button_name(e.button).0, 0, count, input::modifiers(&e.modifiers)), window, cx);
    }

    fn on_wheel(&mut self, e: &ScrollEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.local {
            self.hand(Pointer::Wheel(e.delta), e.position, &e.modifiers);
            return cx.stop_propagation();
        }
        if self.grip == Grip::Page {
            return cx.stop_propagation();
        }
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
        let by = (by(moved.x), by(moved.y));
        // With Ctrl or Cmd a wheel makes the page larger.
        if let Some((_, frame)) = self.picture.as_ref().filter(|_| !e.modifiers.control && !e.modifiers.platform) {
            self.glide.wheel(by, frame, now_ms());
            cx.notify();
        }
        self.send(input::wheel(&tab, at, by, input::modifiers(&e.modifiers)), window, cx);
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

    // ---- fingers ----

    /// The server lifts them itself, for a panel that goes and for one that turns to another tab.
    fn leave_fingers(&mut self) {
        self.fingers.clear();
        self.grip = Grip::Ours;
    }

    fn to_view(&self, at: Point<Pixels>) -> Option<(f32, f32)> {
        let (width, height) = self.size();
        let at = at - self.bounds.origin;
        input::to_view(at.x.into(), at.y.into(), width, height, &self.picture.as_ref()?.1)
    }

    fn say_fingers(&mut self, event: &str, place: impl Fn(&Finger) -> Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.front.clone() else { return };
        let fingers: Vec<_> = self.fingers.iter().filter_map(|f| Some((f.number, self.to_view(place(f))?))).collect();
        self.send(input::touch(&tab, event, fingers), window, cx);
    }

    /// From here on the page follows the fingers itself, from where they landed.
    fn hand_over(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.grip = Grip::Page;
        self.glide = Glide::default();
        self.focus.focus(window, cx);
        self.claim(cx);
        self.say_fingers("start", |f| f.from, window, cx);
        self.say_fingers("move", |f| f.at, window, cx);
    }

    /// A finger, before GPUI makes a tap or a scroll of it. Two are the page's: it is made larger with
    /// them. One is where the page says so, and otherwise stays a scroll, which goes twice as smoothly.
    fn on_touch(&mut self, e: &TouchEvent, over: bool, window: &mut Window, cx: &mut Context<Self>) {
        match e.phase {
            TouchPhase::Started => {
                let Some(tab) = self.live().filter(|_| over && self.touches && !window.default_prevented()) else { return };
                let number = (0..).find(|n| self.fingers.iter().all(|f| f.number != *n)).unwrap_or_default();
                self.fingers.push(Finger { id: e.id, number, from: e.position, at: e.position });
                if self.grip == Grip::Page {
                    self.say_fingers("start", |f| f.at, window, cx);
                } else if self.fingers.len() > 1 {
                    // The first may have scrolled a way by now, and is where it is.
                    self.fingers.iter_mut().for_each(|f| f.from = f.at);
                    self.hand_over(window, cx);
                } else if let Some((x, y)) = self.to_view(e.position) {
                    self.asks += 1;
                    self.grip = Grip::Asked(self.asks);
                    self.say(json!({"type": "grip", "tabId": tab, "x": x, "y": y, "ask": self.asks}));
                }
            }
            TouchPhase::Moved => {
                let Some(finger) = self.fingers.iter_mut().find(|f| f.id == e.id) else { return };
                finger.at = e.position;
                let gone = finger.at - finger.from;
                let far = gone.magnitude() as f32;
                match self.grip {
                    Grip::Page => self.say_fingers("move", |f| f.at, window, cx),
                    Grip::Takes(_) | Grip::Asked(_) if far > TOO_LATE => self.grip = Grip::Ours,
                    Grip::Takes(takes) if far >= TURN => {
                        if takes.has((gone.x.into(), gone.y.into())) { self.hand_over(window, cx) } else { self.grip = Grip::Ours }
                    }
                    _ => {}
                }
            }
            TouchPhase::Ended | TouchPhase::Cancelled => {
                let Some(at) = self.fingers.iter().position(|f| f.id == e.id) else { return };
                self.fingers.remove(at);
                if self.grip == Grip::Page {
                    window.prevent_default();
                    let last = self.fingers.is_empty();
                    self.tapped |= last;
                    let event = if !last { "move" } else if e.phase == TouchPhase::Ended { "end" } else { "cancel" };
                    self.say_fingers(event, |f| f.at, window, cx);
                }
                if self.fingers.is_empty() {
                    self.grip = Grip::Ours;
                }
            }
        }
        if self.grip == Grip::Page {
            window.prevent_default();
        }
    }

    // ---- the page's field ----

    fn leave_field(&mut self) {
        self.told |= self.field.take().is_some();
        self.marked = None;
        self.tapped = false;
        if std::mem::take(&mut self.for_field) {
            self.soft = false;
            self.raise = Some(false);
        }
    }

    /// The server says what the page's focus is in, after something this panel did.
    fn on_field(&mut self, tab: &str, m: &Value) {
        if self.front.as_deref() != Some(tab) || m["seq"] != self.seq || self.marked.is_some() {
            return;
        }
        let field = Field::read(&m["field"]);
        self.told |= field != self.field;
        self.field = field;
        if !std::mem::take(&mut self.tapped) || !platform::coarse() {
            return;
        }
        let takes = !m["field"].is_null();
        if takes && !self.soft {
            (self.soft, self.for_field, self.raise) = (true, true, Some(true));
        } else if !takes && std::mem::take(&mut self.for_field) {
            (self.soft, self.raise) = (false, Some(false));
        }
    }

    /// What a keyboard on the screen has to hear, once the panel that draws it is done.
    fn tell_keyboard(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (told, raise) = (std::mem::take(&mut self.told), self.raise.take());
        if !told && raise.is_none() {
            return;
        }
        cx.on_next_frame(window, move |this, window, _| {
            if !this.focus.is_focused(window) {
                return;
            }
            match raise {
                Some(true) => window.request_virtual_keyboard(),
                Some(false) => window.dismiss_virtual_keyboard(),
                None => {}
            }
            window.notify_text_input_changed(&this.focus);
        });
    }

    /// Text that is done, where the caret is or in place of what was being composed.
    fn insert(&mut self, tab: &str, text: &str) {
        let marked = self.marked.take();
        if let Some(field) = &mut self.field {
            let at = marked.unwrap_or(field.at.clone());
            field.write(at, text);
        }
        self.say(json!({"type": "text", "tabId": tab, "text": text}));
    }

    fn backspace(&mut self, tab: &str) {
        if let Some(field) = &mut self.field {
            field.write(field.back(), "");
        }
        let stroke = Keystroke { key: "backspace".into(), ..Default::default() };
        [true, false].into_iter().filter_map(|down| input::key(tab, &stroke, down, false)).for_each(|command| self.say(command));
    }

    // ---- keys ----

    fn on_key_down(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let (stroke, own) = (&e.keystroke, self.focus.is_focused(window));
        // What lies over the page, and a page that is not there, are gone through as anything else is.
        if stroke.key == "tab" && (!own || self.live().is_none()) && !(stroke.modifiers.control || stroke.modifiers.alt || stroke.modifiers.platform) {
            if stroke.modifiers.shift { window.focus_prev(cx) } else { window.focus_next(cx) }
            return cx.stop_propagation();
        }
        if own && stroke.key == "escape" && stroke.modifiers.shift {
            // The way out of the page for somebody without a pointer, to the controls over it.
            window.focus_prev(cx);
            return cx.stop_propagation();
        }
        let Some(tab) = self.live().filter(|_| own && self.marked.is_none()) else { return };
        if input::is_paste(stroke) {
            // A browser page hands over the clipboard itself, if the press is left to it.
            if !platform::IS_WEB {
                if let Some(text) = cx.read_from_clipboard().and_then(|c| c.text()) {
                    self.insert(&tab, &text);
                }
                cx.stop_propagation();
            }
            return;
        }
        let Some(command) = input::key(&tab, stroke, true, e.is_held) else { return };
        self.claim(cx);
        if let Some(up) = input::key(&tab, stroke, false, false) {
            self.down.insert(stroke.key.clone(), up);
        }
        if let Some(field) = &mut self.field {
            match command["text"].as_str() {
                Some(text) if text != "\r" => field.write(field.at.clone(), text),
                None if stroke.key == "backspace" && !stroke.modifiers.modified() => field.write(field.back(), ""),
                _ => {}
            }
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

    fn new_tab(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.say(json!({"type": "tab", "action": "new"}));
        // It opens on nothing, so an address is what comes next.
        if self.local {
            self.address.update(cx, |a, cx| {
                a.set_value(String::new(), window, cx);
                a.focus(window, cx);
            });
        }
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
/// It is told of the field in the page, as far as the server has said what is in it. Of anything else
/// nothing is known, a password too, and then there is always one character here to rub out.
impl EntityInputHandler for Browser {
    fn text_for_range(&mut self, range: std::ops::Range<usize>, adjusted: &mut Option<std::ops::Range<usize>>, _: &mut Window, _: &mut Context<Self>) -> Option<String> {
        if let Some(field) = &self.field {
            let (text, held) = field.part(range);
            *adjusted = Some(held);
            return Some(text);
        }
        let (from, to) = (range.start.min(1), range.end.min(1));
        *adjusted = Some(from..to);
        Some(" "[from..to].into())
    }
    fn selected_text_range(&mut self, _: bool, _: &mut Window, _: &mut Context<Self>) -> Option<UTF16Selection> {
        Some(UTF16Selection { range: self.field.as_ref().map_or(1..1, |f| f.at.clone()), reversed: false })
    }
    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<std::ops::Range<usize>> {
        self.marked.clone()
    }
    fn unmark_text(&mut self, _: &mut Window, _: &mut Context<Self>) {
        // What was being composed stays as it is.
        let Some(marked) = self.marked.clone() else { return };
        match (self.live(), self.field.as_ref().map(|f| f.part(marked).0)) {
            (Some(tab), Some(text)) => self.insert(&tab, &text),
            _ => self.marked = None,
        }
    }
    fn replace_text_in_range(&mut self, range: Option<std::ops::Range<usize>>, text: &str, _: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.live() else { return self.marked = None };
        self.claim(cx);
        cx.notify();
        let Some(field) = &mut self.field else {
            self.marked = None;
            if !text.is_empty() {
                self.insert(&tab, text);
            } else if range.is_some_and(|r| !r.is_empty()) {
                self.backspace(&tab);
            }
            return;
        };
        let here = self.marked.clone().unwrap_or(field.at.clone());
        let over = range.unwrap_or(here.clone());
        if over == here && !text.is_empty() {
            return self.insert(&tab, text);
        }
        if self.marked.take_if(|m| *m == over).is_some() {
            field.write(over, "");
            return self.say(input::compose(&tab, "", None));
        }
        if text.is_empty() {
            if over.is_empty() {
                return;
            }
            // One sign back is the key, which a page may be listening for.
            if over == field.back() {
                return self.backspace(&tab);
            }
        }
        field.write(over.clone(), text);
        self.say(input::replace(&tab, text, &over));
    }
    fn replace_and_mark_text_in_range(&mut self, range: Option<std::ops::Range<usize>>, text: &str, _: Option<std::ops::Range<usize>>, _: &mut Window, cx: &mut Context<Self>) {
        let (Some(tab), Some(field)) = (self.live(), &mut self.field) else {
            // Said when it is done.
            self.marked = (!text.is_empty()).then_some(1..1);
            return;
        };
        let here = self.marked.clone().unwrap_or(field.at.clone());
        let over = range.unwrap_or(here.clone());
        let from = field.part(over.clone()).1.start;
        field.write(over.clone(), text);
        self.marked = (!text.is_empty()).then(|| from..from + text.encode_utf16().count());
        self.say(input::compose(&tab, text, (over != here).then_some(&over)));
        cx.notify();
    }
    fn bounds_for_range(&mut self, _: std::ops::Range<usize>, bounds: Bounds<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        Some(Bounds::new(bounds.origin, size(gpui_kit::px(1.), gpui_kit::px(16.))))
    }
    fn character_index_for_point(&mut self, _: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        None
    }
    fn text_input_configuration(&mut self, _: &mut Window, _: &mut Context<Self>) -> TextInputConfiguration {
        let Some(field) = &self.field else { return TextInputConfiguration::default() };
        TextInputConfiguration {
            autocorrect: true,
            suggestions: true,
            autocapitalize: if field.multiline { Autocapitalize::Sentences } else { Autocapitalize::None },
            ..Default::default()
        }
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
    (Fit::Fill, i!("maximize-2"), "Fill the panel", "The page takes the panel's whole box and reflows to it, whatever shape the split is."),
    (Fit::Ratio, i!("frame"), "Fit to 16:9", "The page keeps a browser window's shape, with bars where the panel is a different one."),
    (Fit::Free, i!("scaling"), "Keep the page's size", "Declare no size at all: the page stays at the size it already has, scaled into the panel."),
];

/// The two browsers, and whether each is this computer's.
const SIDES: [(bool, ui::Glyph, &str, &str); 2] = [
    (true, i!("monitor"), "This computer", "Pages run in this app and use this computer's network and the logins kept here for this project. Its agents use them too while the app is open."),
    (false, i!("server"), "The server", "The project's shared browser, on every device. Agents use it at once, and go on in it when no app is open."),
];

impl Browser {
    fn select_tab(&mut self, id: String, cx: &mut Context<Self>) {
        self.wanted = Some(id.clone());
        self.pointed = None;
        self.say(json!({"type": "tab", "action": "select", "tabId": id}));
        cx.notify();
    }

    fn close_tab(&mut self, id: String, cx: &mut Context<Self>) {
        self.say(json!({"type": "tab", "action": "close", "tabId": id}));
        cx.notify();
    }

    /// The keys of the row of tabs: the arrows go along it, Enter brings one to the front and Delete closes it.
    fn tabs_key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let ids: Vec<String> = self.tabs.iter().map(|t| t.id.clone()).collect();
        let (len, spot) = (ids.len(), |n: usize| ids[n].clone());
        let Some(at) = self.walk.at(window, len, spot, self.front_at()) else { return };
        if walk::held(e) {
            return cx.stop_propagation();
        }
        if e.keystroke.key == "delete" && !e.keystroke.modifiers.modified() {
            self.close_tab(spot(at), cx);
        } else {
            match self.walk.step(e, at, len, spot, true, cx) {
                Some(Step::To(to)) => self.strip.scroll_to_item(to),
                Some(Step::Open) => self.select_tab(spot(at), cx),
                _ => return,
            }
        }
        cx.stop_propagation();
        cx.notify();
    }

    fn front_at(&self) -> usize {
        self.tabs.iter().position(|t| Some(&t.id) == self.front.as_ref()).unwrap_or(0)
    }

    fn tab_strip(&mut self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let open = matches!(self.link, Link::Open);
        let (own, front) = (&self.tabs, self.front_at());
        if let Some(at) = self.walk.look(window, own.len(), |n| own[n].id.clone(), front) {
            self.strip.scroll_to_item(at);
        }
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
                    .child(key(("page-tab-close", n), i!("x"), "Close tab").skip().dim(Dim::Xs).size(px(20.)).on_click(cx.listener(move |this, _, _, cx| this.close_tab(close.clone(), cx))))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.walk.on = Some(pick.clone());
                        this.select_tab(pick.clone(), cx)
                    }))
                    .row_of(&self.walk, &t.id, c)
                    .into_any_element()
            })
            .collect();
        row().w_full().h(px(32.)).flex_shrink_0().border_b_1().border_color(c.border).child(
            self.walk.hold(row().id("page-tabs"), !self.tabs.is_empty()).role(Role::TabList).aria_label("Tabs of the browser").on_key_down(cx.listener(Self::tabs_key)).h_full().min_w_0().overflow_x_scroll().track_scroll(&self.strip).children(tabs).child(
                row().flex_shrink_0().h_full().px(px(4.)).child(key("page-tab-new", i!("plus"), "New tab").dim(Dim::Xs).disabled(!open).on_click(cx.listener(|this, _, window, cx| this.new_tab(window, cx)))),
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
        let (soft, local, either) = (self.soft, self.local, this.clone());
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
            // A page here is as big as the panel, like in any browser.
            .when(!local, |d| {
                d.child(key("page-fit", now.1, format!("Page fit: {}", now.2)).dim(Dim::Xs).tint(c.foreground).disabled(none).menu_from(crate::float::From::TopRight, move |menu, _, _| {
                    FITS.iter().fold(menu.panel().width(280.).section("Page fit"), |menu, (value, glyph, label, hint)| {
                        let (this, value) = (this.clone(), *value);
                        menu.item(Item::new(*label).glyph(glyph).detail(*hint).wrapped().checked(value == fit).on_click(move |_, _, cx| {
                            prefs::update(cx, |p| p.page_fit = value);
                            // Another shape is the reader sizing this panel.
                            let _ = this.update(cx, |this, cx| this.size_page(true, cx));
                        }))
                    })
                }))
            })
            .when(webview::here() && served(cx), |d| {
                let now = if local { &SIDES[0] } else { &SIDES[1] };
                d.child(key("page-side", now.1, format!("Browsing from {}", now.2.to_lowercase())).dim(Dim::Xs).tint(c.foreground).menu_from(crate::float::From::TopRight, move |menu, _, _| {
                    SIDES.iter().fold(menu.panel().width(280.).section("Browse from"), |menu, (side, glyph, label, hint)| {
                        let (this, side) = (either.clone(), *side);
                        menu.item(Item::new(*label).glyph(glyph).detail(*hint).wrapped().checked(side == local).on_click(move |_, window, cx| {
                            let _ = this.update(cx, |this, cx| this.pick(side, window, cx));
                        }))
                    })
                }))
            })
            .when(platform::coarse(), |d| {
                d.child(key("page-keyboard", i!("keyboard"), "Type into the page").dim(Dim::Xs).tint(if soft { c.tint } else { c.muted_fg }).on_click(cx.listener(|this, _, window, cx| {
                    let on = !this.soft;
                    this.focus.focus(window, cx);
                    (this.soft, this.for_field) = (on, false);
                    if on { window.request_virtual_keyboard() } else { window.dismiss_virtual_keyboard() }
                    cx.notify();
                })))
            })
    }

    /// The picture, with bars where the panel has another shape, as far along as the reader has scrolled.
    fn draw(&mut self, bounds: Bounds<Pixels>, ground: Hsla, window: &mut Window, cx: &mut Context<Self>) {
        self.seen();
        window.paint_quad(fill(bounds, ground));
        for old in self.spent.drain(..) {
            let _ = window.drop_image(old);
        }
        if let Some((image, frame)) = self.picture.clone()
            && let Some((at, scale)) = input::letterbox(bounds.size.width.into(), bounds.size.height.into(), frame.width, frame.height)
        {
            let px = gpui_kit::px;
            let place = Bounds::new(bounds.origin + point(px(at.x), px(at.y)), size(px(at.width), px(at.height)));
            let ahead = self.glide.ahead(&frame, now_ms());
            let moved = Bounds::new(place.origin - point(px(ahead.0 * scale), px(ahead.1 * scale)), place.size);
            let _ = window.paint_image(place, moved, Corners::default(), image, 0, false);
            if ahead != (0., 0.) {
                // It goes back by itself where the page has come to its end.
                cx.on_next_frame(window, |_, _, cx| cx.notify());
            }
        }
    }

    /// The page, and everything the reader does to it.
    fn surface(&self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        // Held for as long as this is drawn. The pages go out of sight with it.
        if let Some(engine) = self.engine.as_ref().filter(|_| self.local) {
            let who = cx.entity_id().as_u64();
            let pages = engine.pages.clone();
            let key = SharedString::from(format!("page-watched-{}-{who}", pages.borrow().serial()));
            window.use_keyed_state(key, cx, move |_, _| pages.borrow().watched(who));
        }
        let (this, own) = (cx.entity(), cx.entity());
        let (focus, local) = (self.focus.clone(), self.local);
        let ground = if local { c.background } else { c.muted.opacity(0.4) };
        canvas(
            move |bounds, window, cx| {
                this.update(cx, |this, cx| this.placed(bounds, window.scale_factor(), cx));
                window.insert_hitbox(bounds, HitboxBehavior::Normal)
            },
            move |bounds, hitbox, window, cx| {
                if local {
                    let Some((hole, looks)) = own.update(cx, |this, cx| this.stand(bounds, ground, window, cx)) else { return };
                    window.paint_native_hole(hole as u64, &hitbox);
                    window.set_cursor_style(looks, &hitbox);
                } else {
                    own.update(cx, |this, cx| this.draw(bounds, ground, window, cx));
                    window.handle_input(&focus, ElementInputHandler::new(bounds, own.clone()), cx);
                }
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
                if !local {
                    let (view, over) = (own.clone(), hitbox.clone());
                    window.on_mouse_event(move |e: &TouchEvent, phase, window, cx| {
                        if phase == DispatchPhase::Bubble {
                            view.update(cx, |this, cx| this.on_touch(e, over.is_hovered(window), window, cx));
                        }
                    });
                }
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
                                // Come to with the Tab key, a key of the question's is pressed for what it says.
                                "enter" if this.asked.as_ref().is_some_and(|a| a.focus.is_focused(window) || a.answer.as_ref().is_some_and(|line| line.read(cx).focus_handle(cx).is_focused(window))) => {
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

impl Browser {
    /// Which browser the agents are in, where that is not the one in the panel.
    fn whose(&self, c: &Colors, cx: &mut Context<Self>) -> Option<AnyElement> {
        let held = local::find(&self.project, cx);
        let mut keys: Vec<AnyElement> = Vec::new();
        let small = |id: &'static str, label: &'static str| button(id, label).look(Look::Ghost).dim(Dim::Xs);
        let words = if self.local {
            match held.as_ref().map(|held| held.read(cx).claim.clone())? {
                Claim::Waiting => {
                    keys.push(small("page-look-there", "Show it").on_click(cx.listener(|this, _, window, cx| this.turn_to(false, window, cx))).into_any_element());
                    keys.push(small("page-take", "Take now").tip("The agent goes on here in the middle of its turn, with other tabs and logins").on_click(cx.listener(|this, _, _, cx| this.take(cx))).into_any_element());
                    "An agent is busy in the server's browser. It comes here when its turn ends."
                }
                Claim::Taken => {
                    keys.push(small("page-take", "Take back").on_click(cx.listener(|this, _, _, cx| this.take(cx))).into_any_element());
                    "Another app has this project's agents."
                }
                Claim::No | Claim::Asking | Claim::Held => return None,
            }
        } else if self.away {
            if held.is_some_and(|held| held.read(cx).claim == Claim::Held) {
                keys.push(small("page-look-here", "Show it").on_click(cx.listener(|this, _, window, cx| this.turn_to(true, window, cx))).into_any_element());
                "Agents use this computer's browser. This is the server's."
            } else {
                "Agents use the browser of an app on another computer. This is the server's."
            }
        } else {
            return None;
        };
        Some(row().w_full().flex_shrink_0().flex_wrap().gap(px(6.)).px(px(10.)).py(px(4.)).border_b_1().border_color(c.border).bg(c.well).text_size(px(12.)).text_color(c.muted_fg).child(icon(i!("bot"), 14., c.muted_fg)).child(div().flex_1().min_w_0().child(words)).children(keys).into_any_element())
    }

    fn take(&mut self, cx: &mut Context<Self>) {
        if let Some(held) = local::find(&self.project, cx) {
            held.update(cx, |held, cx| held.take(cx));
        }
    }
}

/// A box in the middle of a panel that has nothing else to show.
fn alone(glyph: ui::Glyph, title: &str, detail: String, action: Option<AnyElement>, c: &Colors) -> Div {
    div().size_full().flex().items_center().justify_center().p(px(12.)).child(col().items_center().gap(px(10.)).child(ui::empty(glyph, title.to_string(), detail, c).py_0()).children(action))
}

/// The panel before the server has said whether it has a browser: a tab, the bar under it, and the page.
fn shape(c: &Colors) -> Div {
    let bar = |n: usize, w: f32, h: f32| ui::skeleton(("page-coming", n), w, h, c);
    col()
        .size_full()
        .child(row().w_full().h(px(32.)).flex_shrink_0().px(px(10.)).border_b_1().border_color(c.border).child(bar(0, 132., 12.)))
        .child(row().w_full().h(px(34.)).flex_shrink_0().px(px(12.)).gap(px(12.)).border_b_1().border_color(c.border).children((1..4).map(|n| bar(n, 14., 14.))).child(div().flex_1().min_w_0().child(bar(4, coming::WIDE, 22.))))
        .child(div().flex_1().min_h_0().overflow_hidden().p(px(24.)).child(coming::prose("words-coming", c)))
}

/// What there is to say when the server has no browser to look at. Nothing when it has one.
fn unserved(c: &Colors, cx: &mut Context<Browser>) -> Option<AnyElement> {
    let here = webview::here().then(|| button("page-here", "Browse from this computer").look(Look::Outline).glyph(i!("monitor")).on_click(cx.listener(|this, _, window, cx| this.pick(true, window, cx))).into_any_element());
    if !store(cx).read(cx).has("browserPanel") {
        return Some(alone(i!("globe"), "This server has no browser panel", "It was saved by a build whose server runs one. Update the server to use it here.".into(), here, c).into_any_element());
    }
    match pages::fetch("/api/browser/status", cx) {
        None => Some(match pages::failed("/api/browser/status", cx) {
            Some(error) => div().p(px(12.)).child(ui::notice(i!("circle-alert"), c.destructive, "Couldn't ask the server about its browser", error, c)).into_any_element(),
            None => shape(c).into_any_element(),
        }),
        Some(status) if status["available"] != true => Some(alone(i!("globe"), "No browser on this server", status["reason"].as_str().unwrap_or_default().into(), here, c).into_any_element()),
        _ => None,
    }
}

impl Render for Browser {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        self.tell_keyboard(window, cx);
        self.begin(window, cx);
        let base = col().size_full().bg(c.background);
        if !self.local
            && let Some(said) = unserved(&c, cx)
        {
            return base.child(said);
        }
        let front = self.tabs.iter().find(|t| Some(&t.id) == self.front.as_ref());
        let loading = front.is_some_and(|t| t.loading);
        let blank = self.local && front.is_some_and(|t| t.title.is_empty() && matches!(t.url.as_str(), "" | "about:blank"));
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
        let driver = self.driving(window, cx).filter(|_| self.local || self.picture.is_some());
        let ring = driver.as_ref().filter(|d| d.1 && d.0["rect"].is_object()).and_then(|(d, _)| {
            let n = |k: &str| d["rect"][k].as_f64().unwrap_or(0.) as f32;
            let (width, height) = self.size();
            let there = input::Rect { x: n("x"), y: n("y"), width: n("width"), height: n("height") };
            // A page of this computer's is as large as the panel, and nothing is between the two.
            if self.local { Some(there) } else { input::to_panel(there, width, height, &self.picture.as_ref()?.1) }
        });
        let question = self.question(&c, window, cx);
        let raw = gpui_kit::px;
        let focused = self.focus.is_focused(window);
        let project = store(cx).read(cx).project(&self.project).map_or("this project".to_string(), |p| p.name.clone());
        let ended = match &self.link {
            Link::Ended { reason, retry } => Some((reason.clone(), *retry)),
            _ => None,
        };
        let strip = self.tab_strip(&c, window, cx);
        let toolbar = self.toolbar(&c, window, cx);
        let surface = self.surface(&c, window, cx);
        let (whose, elsewhere) = (self.whose(&c, cx), self.elsewhere(cx));
        let (doing, over, again) = if self.local { ("starting\u{2026}", "The browser is not running", "Start it again") } else { ("connecting\u{2026}", "The browser is not connected", "Reconnect") };
        base.child(strip).child(toolbar).children(whose).child(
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
                // Behind the page, which covers it once there is one.
                .when(blank && !elsewhere, |d| d.child(div().absolute().inset_0().child(alone(i!("globe"), "New tab", "Type an address or a search in the bar above.".into(), None, &c))))
                .child(surface)
                .when(elsewhere, |d| {
                    d.child(div().absolute().inset_0().child(alone(
                        i!("globe"),
                        "Shown in another panel",
                        "The project has one browser on this computer, and a page of it can be in one place only.".into(),
                        Some(button("page-here-too", "Show it here").look(Look::Outline).on_click(cx.listener(|this, _, _, cx| {
                            let own = cx.entity_id();
                            this.engine.iter().for_each(|engine| engine.local.update(cx, |local, cx| local.show_in(own, cx)));
                        })).into_any_element()),
                        &c,
                    )))
                })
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
                        Some(button("page-first", "New tab").look(Look::Outline).glyph(i!("plus")).on_click(cx.listener(|this, _, window, cx| this.new_tab(window, cx))).into_any_element()),
                        &c,
                    )))
                })
                .when(matches!(self.link, Link::Opening), |d| {
                    d.child(row().absolute().top(px(8.)).right(px(8.)).gap(px(6.)).px(px(8.)).py(px(4.)).rounded(px(7.)).bg(c.background.opacity(0.9)).shadow(ui::shadow_edge()).text_size(px(12.)).child(ui::spinner(14., c.tint)).child(ui::shimmer("page-connecting", doing, c.tint)))
                })
                .when_some(ended, |d, (reason, retry)| {
                    let again = retry.then(|| {
                        button("page-again", again)
                            .look(Look::Outline)
                            .glyph(i!("rotate-cw"))
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.attempts = 0;
                                if this.local { this.start(window, cx) } else { this.connect(cx) }
                            }))
                            .into_any_element()
                    });
                    d.child(div().absolute().inset_0().occlude().bg(c.background.opacity(0.8)).child(alone(i!("wifi-off"), over, reason, again, &c)))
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
