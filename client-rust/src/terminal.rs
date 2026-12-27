//! One shell on the server, in a project's folder. The shell is the server's: closing the panel leaves
//! it running, and ending it is asked for by name.

use crate::{
    float::{self, Item},
    i,
    net::{self, WsEvent, WsHandle},
    panel::{self, Said, Tone},
    platform,
    store::{self, store},
    terminal_keys::{self as keys, CAPS, Held, Kind, LARGEST, LEADING, Own, SMALLEST},
    terminal_text::{self as text, Act, Place, Span},
    theme::{Colors, MONO, colors, px},
    ui::{self, Dim, Input, Look, button, col, icon, key, row},
};
use futures::StreamExt;
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::num::NonZero;
use vt100::{CursorStyle as Caret, MouseProtocolMode};

const SCROLLBACK: usize = 5_000;
const BLINK_MS: u64 = 600;
/// A search follows what a program goes on saying, but not at every word of it.
const SEEK_MS: u64 = 300;

/// What a terminal is opened as.
#[derive(Clone, Debug, Default)]
pub struct Spec {
    pub project: String,
    /// A shell the server already runs. Without one, a new shell is started.
    pub shell: Option<String>,
    /// The thread it belongs to, and that thread's own folder.
    pub session: Option<String>,
    pub cwd: Option<String>,
    /// Typed into it as soon as it is up.
    pub line: Option<String>,
    /// It is an errand: done well, it closes itself.
    pub errand: bool,
}

pub enum TerminalEvent {
    /// The shell it shows is this one now.
    Made(String),
    /// There is nothing left to keep the panel for.
    Finished,
}
impl EventEmitter<TerminalEvent> for Terminal {}

/// Open a terminal beside the page, on a shell the server has just started.
pub fn show(project: &str, shell: &str, window: &mut Window, cx: &mut App) {
    // Logging an agent in is read to its end; a project's own command is an errand.
    let errand = project != "setup";
    crate::dock::shell(Spec { project: project.into(), shell: Some(shell.into()), errand, ..Default::default() }, window, cx)
}

/// Open a terminal beside the page and run a line in a new shell of it.
pub fn run(project: &str, line: &str, window: &mut Window, cx: &mut App) {
    crate::dock::shell(Spec { project: project.into(), line: Some(line.into()), ..Default::default() }, window, cx)
}

/// What the program says that is not on the screen.
#[derive(Default)]
struct Ears {
    title: Option<String>,
    bell: bool,
    /// Lines forgotten off the top, so a place goes on naming the same line.
    dropped: usize,
}

impl vt100::Callbacks for Ears {
    fn audible_bell(&mut self, _: &mut vt100::Screen) {
        self.bell = true;
    }
    fn set_window_title(&mut self, _: &mut vt100::Screen, title: &[u8]) {
        self.title = Some(String::from_utf8_lossy(title).trim().to_string()).filter(|t| !t.is_empty());
    }
    fn on_scroll(&mut self, _: vt100::capture::RowContents<'_>, alternate: bool) {
        self.dropped += !alternate as usize;
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Connecting,
    Ready,
    Exited,
    Failed,
}

struct Finder {
    line: Entity<InputState>,
    hits: Vec<Span>,
    at: usize,
    booked: bool,
}

pub struct Terminal {
    spec: Spec,
    phase: Phase,
    detail: Option<String>,
    /// Started just now for this page, so nobody has answered what it asked before the socket opened.
    fresh: bool,
    /// The name it was started under, for one that is a saved command.
    given: Option<String>,
    bell: bool,
    screen: vt100::Parser<Ears>,
    socket: Option<WsHandle>,
    reader: Option<Task<()>>,
    size: (u16, u16),
    /// What the server was last told.
    told: (u16, u16),
    bounds: Bounds<Pixels>,
    focus: FocusHandle,
    held: Held,
    picked: Option<Span>,
    /// Where a press began, while it is held.
    picking: Option<Place>,
    /// The button a program was told is down.
    reported: Option<u8>,
    pointed: Option<Place>,
    link: Option<(String, Span)>,
    /// Lines a trackpad has gone and the screen has not.
    owed: f32,
    finder: Option<Finder>,
    lit: bool,
    composing: bool,
}

fn cells(n: u16) -> NonZero<u16> {
    NonZero::new(n).unwrap_or(NonZero::<u16>::MIN)
}

fn color(value: vt100::Color, fallback: Hsla, dark: bool) -> Hsla {
    let basic: [u32; 16] = if dark {
        [0x2e3436, 0xcc0000, 0x4e9a06, 0xc4a000, 0x3465a4, 0x75507b, 0x06989a, 0xd3d7cf, 0x555753, 0xef2929, 0x8ae234, 0xfce94f, 0x729fcf, 0xad7fa8, 0x34e2e2, 0xeeeeec]
    } else {
        [0x333333, 0xcd3131, 0x00bc00, 0x949800, 0x0451a5, 0xbc05bc, 0x0598bc, 0x555555, 0x666666, 0xf14c4c, 0x23d18b, 0xf5f543, 0x3b8eea, 0xd670d6, 0x29b8db, 0xa5a5a5]
    };
    match value {
        vt100::Color::Default => fallback,
        vt100::Color::Rgb(r, g, b) => rgb((r as u32) << 16 | (g as u32) << 8 | b as u32).into(),
        vt100::Color::Idx(n @ 0..16) => rgb(basic[n as usize]).into(),
        vt100::Color::Idx(n @ 16..232) => {
            let level = |v: u8| if v == 0 { 0u32 } else { 55 + 40 * v as u32 };
            let n = n - 16;
            rgb(level(n / 36) << 16 | level(n / 6 % 6) << 8 | level(n % 6)).into()
        }
        vt100::Color::Idx(n) => {
            let grey = 8 + 10 * (n as u32 - 232);
            rgb(grey << 16 | grey << 8 | grey).into()
        }
    }
}

/// Some characters that look the same, side by side.
#[derive(Clone, PartialEq)]
struct Run {
    row: u16,
    col: u16,
    text: String,
    color: Hsla,
    bold: bool,
    italic: bool,
    underline: bool,
    /// Only plain letters are all as wide as their column. Anything else is placed by itself.
    plain: bool,
}

/// Everything on the screen, ready to be painted.
#[derive(Default)]
struct Drawn {
    grounds: Vec<(u16, u16, u16, Hsla)>,
    runs: Vec<Run>,
    cursor: Option<(u16, u16, Caret)>,
}

/// The Tab key goes from one control to the next, but a shell and a page have a use for it themselves. Both are left
/// with F6 or Shift+Escape.
pub(crate) fn own_tab_key(cx: &mut App) {
    struct Said;
    impl Global for Said {}
    if !cx.has_global::<Said>() {
        cx.set_global(Said);
        cx.bind_keys(["Shell", "Page"].into_iter().flat_map(|own| ["tab", "shift-tab"].map(|chord| KeyBinding::new(chord, NoAction, Some(own)))));
    }
}

/// A key that goes back through what was said, by how many screens.
fn pages(stroke: &Keystroke) -> Option<i64> {
    let m = &stroke.modifiers;
    match stroke.key.as_str() {
        _ if !m.shift || m.number_of_modifiers() != 1 => None,
        "pageup" => Some(1),
        "pagedown" => Some(-1),
        _ => None,
    }
}

impl Terminal {
    pub fn new(spec: Spec, window: &mut Window, cx: &mut Context<Self>) -> Self {
        own_tab_key(cx);
        let focus = cx.focus_handle().tab_stop(true);
        focus.focus(window, cx);
        cx.on_focus(&focus, window, |this, _, cx| {
            this.lit = true;
            cx.notify();
        })
        .detach();
        cx.on_blur(&focus, window, |_, _, cx| cx.notify()).detach();
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let own = cx.entity_id();
        cx.on_release(move |_, cx| panel::forget(own, cx)).detach();
        cx.spawn_in(window, async move |this, cx| {
            loop {
                platform::sleep(BLINK_MS, cx).await;
                let alive = this.update_in(cx, |this, window, cx| {
                    let still = crate::motion::calm() || !this.focus.is_focused(window);
                    if !still || !this.lit {
                        this.lit = still || !this.lit;
                        cx.notify();
                    }
                });
                if alive.is_err() {
                    return;
                }
            }
        })
        .detach();
        let mut this = Self {
            spec,
            phase: Phase::Connecting,
            detail: None,
            fresh: false,
            given: None,
            bell: false,
            screen: blank((24, 80)),
            socket: None,
            reader: None,
            size: (24, 80),
            told: (0, 0),
            bounds: Bounds::default(),
            focus,
            held: Held::default(),
            picked: None,
            picking: None,
            reported: None,
            pointed: None,
            link: None,
            owed: 0.,
            finder: None,
            lit: true,
            composing: false,
        };
        match this.spec.shell.clone() {
            Some(_) => this.attach(cx),
            None => this.start(cx),
        }
        this
    }

    /// Whether closing the panel would leave something running behind it.
    pub fn busy(&self) -> bool {
        matches!(self.phase, Phase::Connecting | Phase::Ready) && self.spec.shell.is_some()
    }

    fn base(&self) -> String {
        format!("/api/projects/{}/terminals", self.spec.project)
    }

    /// A new shell, in this panel.
    fn start(&mut self, cx: &mut Context<Self>) {
        (self.phase, self.detail, self.given) = (Phase::Connecting, None, None);
        let mut body = json!({"cols": self.size.1, "rows": self.size.0});
        for (key, value) in [("cwd", &self.spec.cwd), ("sessionId", &self.spec.session)] {
            if let Some(value) = value {
                body[key] = json!(value);
            }
        }
        let call = store(cx).update(cx, |s, cx| s.call("POST", &self.base(), Some(body), cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Ok(shell) => {
                        let id = shell["id"].as_str().unwrap_or_default().to_string();
                        this.spec.shell = Some(id.clone());
                        this.fresh = true;
                        this.attach(cx);
                        cx.emit(TerminalEvent::Made(id));
                    }
                    Err(error) => {
                        this.phase = Phase::Failed;
                        this.detail = Some(error.to_string());
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// Look through a new socket at the shell this panel shows. It says again what was said before.
    fn attach(&mut self, cx: &mut Context<Self>) {
        let Some(id) = self.spec.shell.clone() else { return self.start(cx) };
        self.screen = blank(self.size);
        (self.phase, self.detail, self.told) = (Phase::Connecting, None, (0, 0));
        (self.picked, self.picking, self.link, self.reported) = (None, None, None, None);
        let url = store(cx).read(cx).server().map(|s| s.socket_url("/terminal", &[("terminalId", &id), ("projectId", &self.spec.project)]));
        let Some(url) = url else {
            (self.phase, self.detail) = (Phase::Failed, Some("Not connected to a server.".into()));
            return;
        };
        let (socket, mut events) = net::connect(url);
        self.socket = Some(socket);
        self.reader = Some(cx.spawn(async move |this, cx| {
            while let Some(event) = events.next().await {
                // Everything already waiting is written in one pass, so a burst costs one frame.
                let mut batch = vec![event];
                while let Ok(more) = events.try_recv() {
                    batch.push(more);
                }
                let ended = batch.iter().any(|e| matches!(e, WsEvent::Closed { .. }));
                let alive = this.update(cx, |this, cx| {
                    batch.into_iter().for_each(|e| this.on_event(e, cx));
                    this.follow(cx);
                    cx.notify();
                });
                if ended || alive.is_err() {
                    return;
                }
            }
        }));
        cx.notify();
    }

    fn on_event(&mut self, event: WsEvent, cx: &mut Context<Self>) {
        match event {
            WsEvent::Open | WsEvent::Binary(_) => {}
            WsEvent::Text(frame) => {
                let Ok(frame) = serde_json::from_str::<Value>(&frame) else { return };
                match frame["t"].as_str().unwrap_or_default() {
                    "ready" => {
                        self.phase = Phase::Ready;
                        self.detail = None;
                        self.given = frame["terminal"]["title"].as_str().map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
                        let held = frame["scrollback"].as_str().unwrap_or_default().to_string();
                        self.screen.process(held.as_bytes());
                        // A bell from before is not one to answer now.
                        self.screen.callbacks_mut().bell = false;
                        if std::mem::take(&mut self.fresh) {
                            self.reply(&held);
                        }
                        self.tell();
                        // Typed ahead: the shell reads it once it is up, as it would a fast typist.
                        if let Some(line) = self.spec.line.take() {
                            self.write(&format!("{line}\r"));
                        }
                    }
                    "data" => {
                        let data = frame["data"].as_str().unwrap_or_default();
                        self.screen.process(data.as_bytes());
                        self.bell |= std::mem::take(&mut self.screen.callbacks_mut().bell);
                        self.reply(data);
                    }
                    "exit" => {
                        let code = frame["exitCode"].as_i64().unwrap_or(0);
                        self.phase = Phase::Exited;
                        self.detail = Some(format!("The shell exited ({code})."));
                        if self.spec.errand && code == 0 {
                            cx.emit(TerminalEvent::Finished);
                        }
                    }
                    "error" => self.detail = frame["message"].as_str().map(str::to_string),
                    _ => {}
                }
            }
            WsEvent::Closed { reason, .. } => {
                self.socket = None;
                if self.phase != Phase::Exited {
                    self.phase = Phase::Failed;
                }
                if !reason.is_empty() {
                    self.detail = Some(reason);
                }
            }
        }
    }

    /// Straight to the shell, saying nothing about the reader.
    fn write(&self, data: &str) {
        if let Some(socket) = self.socket.as_ref().filter(|_| !data.is_empty()) {
            socket.send(json!({"t": "data", "data": data}).to_string());
        }
    }

    fn reply(&self, data: &str) {
        self.write(&text::replies(data, self.screen.screen().cursor_position()));
    }

    /// Something the reader typed: they are here, and looking at the end of it.
    fn send(&mut self, data: &str, cx: &mut Context<Self>) {
        self.screen.screen_mut().set_scrollback(0);
        (self.bell, self.lit) = (false, true);
        self.write(data);
        cx.notify();
    }

    fn tell(&mut self) {
        if self.told != self.size && self.phase == Phase::Ready {
            self.told = self.size;
            if let Some(socket) = &self.socket {
                socket.send(json!({"t": "resize", "cols": self.size.1, "rows": self.size.0}).to_string());
            }
        }
    }

    // ---- the grid ----

    fn cell(cx: &mut App) -> (f32, f32) {
        let font = keys::get(cx).font_size;
        // JetBrains Mono's advance is six tenths of its size.
        (font * 0.6, (font * 1.32).round())
    }

    fn fit(&mut self, bounds: Bounds<Pixels>, cx: &mut Context<Self>) {
        self.bounds = bounds;
        let (w, h) = Self::cell(cx);
        let cols = ((f32::from(bounds.size.width) / w).floor() as i64).clamp(2, 500) as u16;
        let rows = ((f32::from(bounds.size.height) / h).floor() as i64).clamp(2, 200) as u16;
        if self.size != (rows, cols) {
            self.size = (rows, cols);
            self.screen.set_size(cells(rows), cells(cols));
            self.tell();
            cx.notify();
        }
    }

    /// The first line on show, counted from the first there ever was.
    fn top(&self) -> usize {
        let s = self.screen.screen();
        self.screen.callbacks().dropped + s.scrollback_len() - s.scrollback()
    }

    fn cell_at(&self, at: Point<Pixels>, cx: &mut App) -> (u16, u16) {
        let (w, h) = Self::cell(cx);
        let at = at - self.bounds.origin;
        let clamp = |n: f32, most: u16| (n.floor().max(0.) as u16).min(most - 1);
        (clamp(f32::from(at.y) / h, self.size.0), clamp(f32::from(at.x) / w, self.size.1))
    }

    fn place_at(&self, at: Point<Pixels>, cx: &mut App) -> Place {
        let (row, col) = self.cell_at(at, cx);
        Place { line: self.top() + row as usize, col }
    }

    /// Lines around a place, with everything a wrapped one goes on into.
    fn near(&mut self, at: Place) -> Vec<text::Line> {
        self.lines(at.line.saturating_sub(20), at.line + 20)
    }

    fn lines(&mut self, from: usize, to: usize) -> Vec<text::Line> {
        let dropped = self.screen.callbacks().dropped;
        let mut lines = text::read(self.screen.screen_mut(), from.saturating_sub(dropped), to.saturating_sub(dropped));
        lines.iter_mut().for_each(|l| l.at += dropped);
        lines
    }

    fn picked_text(&mut self) -> Option<String> {
        let span = self.picked?;
        let lines = self.lines(span.from.line, span.to.line);
        Some(text::picked(&lines, span, self.size.1)).filter(|t| !t.is_empty())
    }

    fn copy(&mut self, cx: &mut Context<Self>) {
        let words = self.picked_text();
        let (tone, said) = if words.is_some() { (store::Tone::Success, "Copied") } else { (store::Tone::Info, "Nothing is selected") };
        if let Some(words) = words {
            cx.write_to_clipboard(ClipboardItem::new_string(words));
        }
        store(cx).update(cx, |s, cx| s.toast(tone, said, "", cx));
    }

    /// The clipboard, asked for from a menu. A key gets it without asking.
    fn paste(&mut self, cx: &mut Context<Self>) {
        let read = cx.read_from_clipboard_async();
        cx.spawn(async move |this, cx| {
            let result = read.await;
            let _ = this.update(cx, |this, cx| match result {
                Ok(item) => {
                    if let Some(words) = item.and_then(|c| c.text()) {
                        this.put(&words, cx);
                    }
                }
                Err(_) => store(cx).update(cx, |s, cx| s.toast(store::Tone::Error, "The browser did not allow reading the clipboard", "", cx)),
            });
        })
        .detach();
    }

    fn put(&mut self, words: &str, cx: &mut Context<Self>) {
        let words = text::pasted(words, self.screen.screen().bracketed_paste());
        self.send(&words, cx);
    }

    /// Clear the screen and not the record: the line being typed stays, and the server forgets nothing.
    fn clear(&mut self, cx: &mut Context<Self>) {
        let screen = self.screen.screen();
        let (row, col) = screen.cursor_position();
        let line = screen.rows_formatted(0, self.size.1).nth(row as usize).unwrap_or_default();
        self.screen.process(format!("\u{1b}[m\u{1b}[2J\u{1b}[H{line}\u{1b}[1;{}H", col + 1).as_bytes());
        self.screen.screen_mut().clear_scrollback();
        self.picked = None;
        cx.notify();
    }

    fn end(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let this = cx.entity().downgrade();
        crate::sidebar::confirm("End this shell?", "The process and everything running in it are terminated.", "End it", window, cx, move |_, cx| {
            let _ = this.update(cx, |this, cx| {
                let Some(id) = this.spec.shell.clone() else { return cx.emit(TerminalEvent::Finished) };
                let call = store(cx).update(cx, |s, cx| s.call("DELETE", &format!("{}/{id}", this.base()), None, cx));
                cx.spawn(async move |this, cx| {
                    let result = call.await;
                    let _ = this.update(cx, |this, cx| match result {
                        Ok(_) => {
                            this.phase = Phase::Exited;
                            cx.emit(TerminalEvent::Finished);
                        }
                        Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't end the terminal", &error, cx)),
                    });
                })
                .detach();
            });
        });
    }

    // ---- finding ----

    fn find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.finder.is_some() {
            return self.close_finder(window, cx);
        }
        let line = cx.new(|cx| InputState::new(window, cx).placeholder("Find in the scrollback"));
        cx.subscribe(&line, |this, _, event: &InputEvent, cx| match event {
            InputEvent::Change => this.seek(0, cx),
            InputEvent::PressEnter { shift, .. } => this.seek(if *shift { -1 } else { 1 }, cx),
            _ => {}
        })
        .detach();
        line.update(cx, |l, cx| l.focus(window, cx));
        self.finder = Some(Finder { line, hits: Vec::new(), at: 0, booked: false });
        cx.notify();
    }

    fn close_finder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.finder = None;
        self.focus.focus(window, cx);
        cx.notify();
    }

    fn look(&mut self, cx: &App) {
        let Some(words) = self.finder.as_ref().map(|f| f.line.read(cx).value().to_string()) else { return };
        let lines = if words.is_empty() { Vec::new() } else { self.lines(0, usize::MAX - SCROLLBACK) };
        let hits = text::search(&lines, &words);
        if let Some(finder) = &mut self.finder {
            finder.at = finder.at.min(hits.len().saturating_sub(1));
            finder.hits = hits;
        }
    }

    fn seek(&mut self, by: isize, cx: &mut Context<Self>) {
        self.look(cx);
        let Some(finder) = self.finder.as_mut() else { return };
        cx.notify();
        if finder.hits.is_empty() {
            return;
        }
        finder.at = (finder.at as isize + by).rem_euclid(finder.hits.len() as isize) as usize;
        let line = finder.hits[finder.at].from.line;
        let (top, rows) = (self.top(), self.size.0 as usize);
        if line < top || line >= top + rows {
            // In the middle of the screen, with what led to it and what came of it.
            let end = self.screen.callbacks().dropped + self.screen.screen().scrollback_len();
            self.screen.screen_mut().set_scrollback((end + rows / 2).saturating_sub(line));
        }
    }

    /// Look again after more was said.
    fn follow(&mut self, cx: &mut Context<Self>) {
        let Some(finder) = self.finder.as_mut().filter(|f| !f.booked) else { return };
        finder.booked = true;
        cx.spawn(async move |this, cx| {
            platform::sleep(SEEK_MS, cx).await;
            let _ = this.update(cx, |this, cx| {
                if let Some(finder) = &mut this.finder {
                    finder.booked = false;
                    this.look(cx);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    // ---- what the reader does ----

    fn on_key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.composing {
            return;
        }
        let (stroke, m) = (&e.keystroke, &e.keystroke.modifiers);
        let app = m.platform || m.control;
        // A pager has nothing to go back through, and may have a use for these.
        if let Some(by) = pages(stroke).filter(|_| !self.screen.screen().alternate_screen()) {
            let at = self.screen.screen().scrollback() as i64;
            self.screen.screen_mut().set_scrollback((at + by * (self.size.0 as i64 - 1).max(1)).max(0) as usize);
            cx.notify();
            return cx.stop_propagation();
        }
        match stroke.key.as_str() {
            // Out to the controls over it. In here every other key is the shell's.
            "escape" if m.shift && m.number_of_modifiers() == 1 => {
                window.focus_prev(cx);
                return cx.stop_propagation();
            }
            // Copy where something is picked, and the interrupt it always was where nothing is. A copy
            // spends what was picked, or the next one could never be the interrupt.
            "c" if app && (m.platform || m.shift || self.picked.is_some()) => {
                if let Some(words) = self.picked_text() {
                    cx.write_to_clipboard(ClipboardItem::new_string(words));
                    self.picked = None;
                    cx.notify();
                }
                return cx.stop_propagation();
            }
            "v" if app && !m.alt => {
                // A browser page hands over the clipboard itself, if the press is left to it.
                if !platform::IS_WEB {
                    if let Some(words) = cx.read_from_clipboard().and_then(|c| c.text()) {
                        self.put(&words, cx);
                    }
                    cx.stop_propagation();
                }
                return;
            }
            // Ctrl+F alone moves a character on in every shell, so it is not taken.
            "f" if m.platform || (m.control && m.shift) => {
                self.find(window, cx);
                return cx.stop_propagation();
            }
            _ => {}
        }
        if let Some(sent) = text::bytes(stroke, self.screen.screen().application_cursor()) {
            let sent = keys::typed(&sent, std::mem::take(&mut self.held));
            self.picked = None;
            self.send(&sent, cx);
            cx.stop_propagation();
        }
    }

    /// Tell a program that asked about the pointer. Shift keeps it for the reader.
    fn report(&mut self, act: Act, button: u8, at: Point<Pixels>, m: &Modifiers, cx: &mut Context<Self>) -> bool {
        let screen = self.screen.screen();
        let (mode, encoding) = (screen.mouse_protocol_mode(), screen.mouse_protocol_encoding());
        if mode == MouseProtocolMode::None || m.shift {
            return false;
        }
        let at = self.cell_at(at, cx);
        if let Some(sent) = text::mouse(mode, encoding, act, button, at, Held { ctrl: m.control, alt: m.alt, shift: false }) {
            self.write(&sent);
        }
        true
    }

    fn on_down(&mut self, e: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.bell = false;
        self.focus.focus(window, cx);
        let button = match e.button {
            MouseButton::Left => 0,
            MouseButton::Middle => 1,
            MouseButton::Right => 2,
            _ => return,
        };
        if self.report(Act::Press, button, e.position, &e.modifiers, cx) {
            self.reported = Some(button);
            return cx.notify();
        }
        if e.button != MouseButton::Left {
            return;
        }
        let at = self.place_at(e.position, cx);
        self.picking = Some(at);
        self.picked = match e.click_count {
            1 if e.modifiers.shift => self.picked.map(|s| Span::between(if at < s.from { s.to } else { s.from }, at)),
            2 => text::word(&self.near(at), at),
            n if n > 2 => Some(Span { from: Place { col: 0, ..at }, to: Place { col: self.size.1 - 1, ..at } }),
            _ => None,
        };
        cx.notify();
    }

    fn on_move(&mut self, e: &MouseMoveEvent, over: bool, cx: &mut Context<Self>) {
        let at = self.place_at(e.position, cx);
        if !over && self.picking.is_none() && self.reported.is_none() {
            if self.link.take().is_some() {
                cx.notify();
            }
            return;
        }
        if self.pointed.replace(at) == Some(at) {
            return;
        }
        let held = self.reported.filter(|_| e.pressed_button.is_some());
        if self.report(Act::Move { held: held.is_some() }, held.unwrap_or(3), e.position, &e.modifiers, cx) {
            return;
        }
        if let Some(from) = self.picking.filter(|from| e.pressed_button == Some(MouseButton::Left) && *from != at) {
            self.picked = Some(Span::between(from, at));
            cx.notify();
        }
        let link = text::link(&self.near(at), at);
        if link != self.link {
            self.link = link;
            cx.notify();
        }
    }

    fn on_up(&mut self, e: &MouseUpEvent, cx: &mut Context<Self>) {
        if let Some(button) = self.reported.take() {
            self.report(Act::Release, button, e.position, &e.modifiers, cx);
            return;
        }
        let Some(from) = self.picking.take() else { return };
        // A press that picked nothing follows the address under it.
        if self.picked.is_none() && self.place_at(e.position, cx) == from && let Some((url, _)) = text::link(&self.near(from), from) {
            cx.open_url(&url);
        }
    }

    fn on_wheel(&mut self, e: &ScrollEvent, cx: &mut Context<Self>) {
        let (_, high) = Self::cell(cx);
        self.owed += f32::from(e.delta.pixel_delta(gpui_kit::px(high)).y) / high;
        let lines = self.owed.trunc() as i64;
        self.owed -= lines as f32;
        cx.stop_propagation();
        if lines == 0 {
            return;
        }
        let up = lines > 0;
        if self.screen.screen().mouse_protocol_mode() != MouseProtocolMode::None && !e.modifiers.shift {
            for _ in 0..lines.abs() {
                self.report(Act::Press, if up { 64 } else { 65 }, e.position, &e.modifiers, cx);
            }
        } else if self.screen.screen().alternate_screen() {
            // A pager has no scrollback of ours. It moves by its own arrows.
            let arrow = match (self.screen.screen().application_cursor(), up) {
                (true, true) => "\u{1b}OA",
                (true, false) => "\u{1b}OB",
                (false, true) => "\u{1b}[A",
                (false, false) => "\u{1b}[B",
            };
            self.write(&arrow.repeat(lines.unsigned_abs() as usize));
        } else {
            let at = self.screen.screen().scrollback() as i64;
            self.screen.screen_mut().set_scrollback((at + lines).max(0) as usize);
            cx.notify();
        }
    }

    /// A finger has no button to pick with, so holding it still takes the word and moving takes more.
    fn on_long_press(&mut self, e: &LongPressEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.prevent_default();
        let (from, to) = (self.place_at(e.start_position, cx), self.place_at(e.position, cx));
        match e.phase {
            TouchPhase::Started => self.picked = text::word(&self.near(from), from),
            TouchPhase::Moved if from != to => self.picked = Some(Span::between(from, to)),
            _ => {}
        }
        cx.stop_propagation();
        cx.notify();
    }

    fn cap(&mut self, id: &str, kind: Kind, value: &str, window: &mut Window, cx: &mut Context<Self>) {
        match id {
            "ctrl" => self.held.ctrl = !self.held.ctrl,
            "alt" => self.held.alt = !self.held.alt,
            "shift" => self.held.shift = !self.held.shift,
            _ => {
                let sent = keys::resolve(kind, value, std::mem::take(&mut self.held));
                self.send(&sent, cx);
            }
        }
        self.focus.focus(window, cx);
        cx.notify();
    }

    // ---- drawing ----

    fn drawn(&self, focused: bool, c: &Colors) -> Drawn {
        let screen = self.screen.screen();
        let (rows, cols) = self.size;
        let top = self.top();
        let mut out = Drawn::default();
        let here = (!screen.hide_cursor() && screen.scrollback() == 0).then(|| screen.cursor_position());
        let style = screen.cursor_style();
        let block = matches!(style, Caret::Default | Caret::BlinkBlock | Caret::SteadyBlock);
        let steady = matches!(style, Caret::SteadyBlock | Caret::SteadyUnderline | Caret::SteadyVerticalBar);
        let on = !focused || self.lit || steady;
        out.cursor = here.filter(|_| on).map(|(r, col)| (r, col, style));
        // The place in a search is lit strongest, then the rest of it, then what is picked.
        let hits: Vec<(Span, Hsla)> = self.finder.iter().flat_map(|f| f.hits.iter().enumerate().map(|(n, s)| (*s, if n == f.at { rgb(0xc4a000).into() } else { hsla(0.127, 1., 0.42, 0.45) }))).filter(|(s, _)| s.to.line >= top && s.from.line < top + rows as usize).collect();
        for r in 0..rows {
            let line = top + r as usize;
            let picked = self.picked.and_then(|s| s.on(line, cols));
            let linked = self.link.as_ref().and_then(|(_, s)| s.on(line, cols));
            let found: Vec<((u16, u16), Hsla)> = hits.iter().filter_map(|(s, tone)| Some((s.on(line, cols)?, *tone))).collect();
            let inside = |range: &Option<(u16, u16)>, k: u16| range.is_some_and(|(a, b)| a <= k && k < b);
            for k in 0..cols {
                let Some(cell) = screen.cell(r, k) else { break };
                if cell.is_wide_continuation() {
                    continue;
                }
                let wide = if cell.is_wide() { 2 } else { 1 };
                let mut fg = color(cell.fgcolor(), c.foreground, c.dark);
                let mut bg = (cell.bgcolor() != vt100::Color::Default).then(|| color(cell.bgcolor(), c.background, c.dark));
                if cell.inverse() {
                    (fg, bg) = (bg.unwrap_or(c.background), Some(fg));
                }
                if cell.dim() {
                    fg = fg.opacity(0.6);
                }
                if inside(&picked, k) {
                    (fg, bg) = (c.foreground, Some(c.tint.opacity(0.28)));
                }
                if let Some((_, tone)) = found.iter().rev().find(|(range, _)| inside(&Some(*range), k)) {
                    bg = Some(*tone);
                }
                if block && focused && on && here == Some((r, k)) {
                    (fg, bg) = (c.background, Some(c.foreground));
                }
                if let Some(bg) = bg {
                    match out.grounds.last_mut() {
                        Some((row, col, width, tone)) if *row == r && *col + *width == k && *tone == bg => *width += wide,
                        _ => out.grounds.push((r, k, wide, bg)),
                    }
                }
                let words = cell.contents();
                let underline = cell.underline() || inside(&linked, k);
                if (words.is_empty() || words == " ") && !underline {
                    continue;
                }
                let words = if words.is_empty() { " " } else { words };
                let plain = words.is_ascii();
                let next = Run { row: r, col: k, text: words.into(), color: fg, bold: cell.bold(), italic: cell.italic(), underline, plain };
                match out.runs.last_mut() {
                    Some(last) if plain && last.plain && last.row == r && last.col as usize + last.text.len() == k as usize && (last.color, last.bold, last.italic, last.underline) == (fg, next.bold, next.italic, underline) => last.text.push_str(words),
                    _ => out.runs.push(next),
                }
            }
        }
        out
    }

    fn surface(&self, drawn: Drawn, focused: bool, c: &Colors, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let (this, own) = (cx.entity(), cx.entity());
        let focus = self.focus.clone();
        let (w, h) = Self::cell(cx);
        let size_ = gpui_kit::px(keys::get(cx).font_size);
        let ink = c.foreground;
        let linked = self.link.is_some();
        canvas(
            move |bounds, window, cx| {
                this.update(cx, |t, cx| t.fit(bounds, cx));
                window.insert_hitbox(bounds, HitboxBehavior::Normal)
            },
            move |bounds, hitbox, window, cx| {
                let px = gpui_kit::px;
                let place = |row: u16, col: u16| bounds.origin + point(px(col as f32 * w), px(row as f32 * h));
                for (row, col, width, tone) in &drawn.grounds {
                    window.paint_quad(fill(Bounds::new(place(*row, *col), size(px(*width as f32 * w), px(h))), *tone));
                }
                for run in &drawn.runs {
                    let font = Font { weight: if run.bold { FontWeight::BOLD } else { FontWeight::NORMAL }, style: if run.italic { FontStyle::Italic } else { FontStyle::Normal }, features: FontFeatures::disable_ligatures(), ..font(MONO) };
                    let style = TextRun { len: run.text.len(), font, color: run.color, background_color: None, underline: run.underline.then(|| UnderlineStyle { thickness: px(1.), color: Some(run.color), wavy: false }), strikethrough: None };
                    let line = window.text_system().shape_line(run.text.clone().into(), size_, &[style], run.plain.then_some(px(w)));
                    let _ = line.paint(place(run.row, run.col), px(h), TextAlign::Left, None, window, cx);
                }
                if let Some((row, col, style)) = drawn.cursor {
                    let at = place(row, col);
                    let bar = |bounds: Bounds<Pixels>| fill(bounds, ink);
                    match style {
                        _ if !focused => window.paint_quad(outline(Bounds::new(at, size(px(w), px(h))), ink, BorderStyle::Solid)),
                        Caret::BlinkUnderline | Caret::SteadyUnderline => window.paint_quad(bar(Bounds::new(at + point(px(0.), px(h - 2.)), size(px(w), px(2.))))),
                        Caret::BlinkVerticalBar | Caret::SteadyVerticalBar => window.paint_quad(bar(Bounds::new(at, size(px(2.), px(h))))),
                        // A block is its letter's own ground, and is painted with it.
                        _ => {}
                    }
                }
                window.set_cursor_style(if linked { CursorStyle::PointingHand } else { CursorStyle::IBeam }, &hitbox);
                window.handle_input(&focus, ElementInputHandler::new(bounds, own.clone()), cx);
                let (view, over) = (own.clone(), hitbox.clone());
                window.on_mouse_event(move |e: &MouseDownEvent, phase, window, cx| {
                    if phase == DispatchPhase::Bubble && over.is_hovered(window) {
                        view.update(cx, |t, cx| t.on_down(e, window, cx));
                    }
                });
                let (view, over) = (own.clone(), hitbox.clone());
                window.on_mouse_event(move |e: &MouseMoveEvent, phase, window, cx| {
                    if phase == DispatchPhase::Bubble && !cx.has_active_drag() {
                        view.update(cx, |t, cx| t.on_move(e, over.is_hovered(window), cx));
                    }
                });
                let view = own.clone();
                window.on_mouse_event(move |e: &MouseUpEvent, phase, _, cx| {
                    if phase == DispatchPhase::Capture {
                        view.update(cx, |t, cx| t.on_up(e, cx));
                    }
                });
                let (view, over) = (own.clone(), hitbox.clone());
                // Hovering stops counting while a key was the last thing pressed; scrolling does not.
                window.on_mouse_event(move |e: &ScrollEvent, phase, window, cx| {
                    if phase == DispatchPhase::Bubble && over.should_handle_scroll(window) {
                        view.update(cx, |t, cx| t.on_wheel(e, cx));
                    }
                });
                let (view, over) = (own.clone(), hitbox);
                window.on_mouse_event(move |e: &LongPressEvent, phase, window, cx| {
                    if phase == DispatchPhase::Bubble && over.is_hovered(window) {
                        view.update(cx, |t, cx| t.on_long_press(e, window, cx));
                    }
                });
            },
        )
        .size_full()
    }

    fn toolbar(&self, c: &Colors, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let shared = store(cx);
        let s = shared.read(cx);
        let project = s.project(&self.spec.project).map_or("project".to_string(), |p| p.name.clone());
        let host = s.server().map_or("the server".to_string(), |s| net::host_of(&s.url));
        let finding = self.finder.is_some();
        let state = match self.phase {
            Phase::Ready => None,
            Phase::Connecting => Some(row().gap(px(6.)).child(ui::spinner(14., c.tint)).child(ui::shimmer("shell-connecting", "connecting\u{2026}", c.tint))),
            Phase::Exited => Some(row().text_color(c.muted_fg).child("exited")),
            Phase::Failed => Some(row().text_color(c.destructive).child("disconnected")),
        };
        let gone = self.phase == Phase::Exited;
        let this = cx.entity().downgrade();
        strip(c)
            .child(div().flex_1().min_w_0().truncate().text_color(c.muted_fg).child(format!("{project} \u{b7} running on {host}")))
            .children(state.map(|d| d.flex_shrink_0()))
            .child(key("shell-find", i!("search"), format!("Search ({})", ui::chord("ctrl-shift-f"))).dim(Dim::Xs).tint(if finding { c.tint } else { c.foreground }).on_click(cx.listener(|t, _, window, cx| t.find(window, cx))))
            .when(matches!(self.phase, Phase::Exited | Phase::Failed), |d| {
                d.child(key("shell-again", if gone { i!("square-plus") } else { i!("rotate-cw") }, if gone { "Start a new shell" } else { "Reconnect" }).dim(Dim::Xs).tint(c.foreground).on_click(cx.listener(move |t, _, _, cx| if gone { t.start(cx) } else { t.attach(cx) })))
            })
            .child(key("shell-menu", i!("ellipsis"), "Terminal actions").dim(Dim::Xs).tint(c.foreground).menu_from(float::From::TopRight, move |menu, _, cx| {
                let look = keys::get(cx);
                let item = |label: &'static str, glyph: ui::Glyph, act: fn(&mut Terminal, &mut Window, &mut Context<Terminal>)| {
                    let this = this.clone();
                    Item::new(label).glyph(glyph).on_click(move |_, window, cx| {
                        let _ = this.update(cx, |t, cx| act(t, window, cx));
                    })
                };
                let shown = look.shows_keys();
                menu.item(item("Copy selection", i!("copy"), |t, _, cx| t.copy(cx)))
                    .item(item("Paste", i!("clipboard-paste"), |t, _, cx| t.paste(cx)))
                    .item(item("Clear the screen", i!("eraser"), |t, _, cx| t.clear(cx)))
                    .separator()
                    .choice(None, "Type size", vec!["\u{2013}".into(), format!("{:.0}", look.font_size).into(), "+".into()], Some(1), |n, _, cx| {
                        keys::update(cx, |l| l.font_size = (l.font_size + n as f32 - 1.).clamp(SMALLEST, LARGEST))
                    })
                    .item(Item::new(if shown { "Hide the key row" } else { "Show the key row" }).glyph(i!("keyboard")).on_click(move |_, _, cx| {
                        // Said outright either way: pressing it is disagreeing with the guess.
                        keys::update(cx, |l| l.key_row = if shown { keys::Row::Off } else { keys::Row::On })
                    }))
                    .separator()
                    .item(item("Reconnect", i!("rotate-cw"), |t, _, cx| t.attach(cx)))
                    .item(item("Start a new shell", i!("square-plus"), |t, _, cx| t.start(cx)))
                    .item(item("End this shell", i!("trash"), |t, window, cx| t.end(window, cx)).danger())
            }))
    }

    fn find_bar(&self, c: &Colors, cx: &mut Context<Self>) -> Option<impl IntoElement + use<>> {
        let finder = self.finder.as_ref()?;
        let typed = !finder.line.read(cx).value().is_empty();
        let none = typed && finder.hits.is_empty();
        let says = if none { "none".to_string() } else if typed { format!("{}/{}", finder.at + 1, finder.hits.len()) } else { String::new() };
        Some(
            strip(c)
                .capture_action(cx.listener(|t, _: &gpui_kit::component::input::Escape, window, cx| {
                    t.close_finder(window, cx);
                    cx.stop_propagation();
                }))
                .child(row().flex_1().min_w_0().h(px(28.)).px(px(8.)).rounded(px(8.)).border_1().border_color(if none { c.destructive } else { c.border }).bg(c.well).child(Input::new(&finder.line).appearance(false).text_size(px(13.)).h(px(26.))))
                .child(div().flex_shrink_0().text_color(c.muted_fg).child(says))
                .child(key("shell-up", i!("chevron-up"), "Previous match").dim(Dim::Xs).on_click(cx.listener(|t, _, _, cx| t.seek(-1, cx))))
                .child(key("shell-down", i!("chevron-down"), "Next match").dim(Dim::Xs).on_click(cx.listener(|t, _, _, cx| t.seek(1, cx))))
                .child(key("shell-find-close", i!("x"), "Close find (Esc)").dim(Dim::Xs).on_click(cx.listener(|t, _, window, cx| t.close_finder(window, cx)))),
        )
    }

    /// Two rows of small caps and no more unless they are asked for: the terminal is what it is for.
    fn key_row(&self, c: &Colors, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let look = keys::get(cx);
        let dead = self.phase != Phase::Ready;
        let held = self.held;
        let cap = |id: String, face: String, name: String, kind: Kind, value: String, cx: &mut Context<Self>| {
            let on = match id.as_str() {
                "ctrl" => held.ctrl,
                "alt" => held.alt,
                "shift" => held.shift,
                _ => false,
            };
            let tip = if kind == Kind::Modifier { format!("{name}: tap, then tap a key to send {name}+key") } else { format!("Send {name}") };
            button(SharedString::from(format!("cap-{id}")), face)
                .look(Look::Outline)
                .dim(Dim::Xs)
                .h(px(28.))
                .min_w(px(28.))
                .px(px(6.))
                .tip(tip)
                .disabled(dead)
                .when(kind == Kind::Seq, |b| b.font_family(MONO))
                .when(on, |b| b.bg(c.lift).border_color(c.tint))
                .on_click(cx.listener(move |t, _, window, cx| t.cap(&id, kind, &value, window, cx)))
                .into_any_element()
        };
        let own: Vec<AnyElement> = look.keys.iter().map(|k| cap(k.id.clone(), k.label.clone(), k.label.clone(), Kind::Seq, k.send.clone(), cx)).collect();
        let mut built: Vec<AnyElement> = CAPS.iter().map(|(id, face, name, kind, value)| cap(id.to_string(), face.to_string(), name.to_string(), *kind, value.to_string(), cx)).collect();
        let rest = built.split_off(LEADING);
        let rule = || div().mx(px(2.)).w(px(1.)).h(px(28.)).bg(c.border);
        let any = !own.is_empty();
        let open = look.expanded;
        let seat = std::rc::Rc::new(std::cell::Cell::new(Bounds::<Pixels>::default()));
        let seen = seat.clone();
        div()
            .flex()
            .items_start()
            .w_full()
            .flex_shrink_0()
            .gap(px(4.))
            .px(px(8.))
            .py(px(4.))
            .border_t_1()
            .border_color(c.border)
            .child(
                div()
                    .id("caps")
                    .flex()
                    .flex_wrap()
                    .flex_1()
                    .min_w_0()
                    .gap(px(4.))
                    .when(!open, |d| d.max_h(px(60.)).overflow_y_scroll())
                    .children(built)
                    .when(any, |d| d.child(rule()))
                    .children(own)
                    .when(any, |d| d.child(rule()))
                    .children(rest),
            )
            .child(key("caps-open", if open { i!("chevron-down") } else { i!("chevron-up") }, if open { "Collapse the key row" } else { "Show every key" }).on_click(|_, _, cx| keys::update(cx, |l| l.expanded = !l.expanded)))
            .child(div().relative().child(canvas(move |bounds, _, _| seen.set(bounds), |_, _, _, _| {}).absolute().inset_0()).child(key("caps-own", i!("plus"), "Custom keys").on_click(move |_, window, cx| {
                let editor = cx.new(|cx| Editor::new(window, cx));
                float::view("terminal-keys", Some(seat.get()), 340., editor.into(), window, cx);
            })))
    }
}

fn blank((rows, cols): (u16, u16)) -> vt100::Parser<Ears> {
    vt100::Parser::new_with_callbacks(cells(rows), cells(cols), SCROLLBACK, Ears::default())
}

/// The one line of controls over a panel.
fn strip(c: &Colors) -> Div {
    row().w_full().min_h(px(34.)).flex_shrink_0().gap(px(4.)).px(px(8.)).py(px(4.)).border_b_1().border_color(c.border).text_size(px(12.))
}

/// Text that comes without a key that could be named. What is typed is the shell's to show, so nothing
/// is kept but one character for a soft keyboard to rub out.
impl EntityInputHandler for Terminal {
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
    fn paste(&mut self, item: ClipboardItem, _: &mut Window, cx: &mut Context<Self>) {
        if let Some(words) = item.text() {
            self.put(&words, cx);
        }
    }
    fn replace_text_in_range(&mut self, range: Option<std::ops::Range<usize>>, words: &str, _: &mut Window, cx: &mut Context<Self>) {
        self.composing = false;
        if !words.is_empty() {
            let sent = keys::typed(&words.replace('\n', "\r"), std::mem::take(&mut self.held));
            self.send(&sent, cx);
        } else if range.is_some_and(|r| !r.is_empty()) {
            self.send("\u{7f}", cx);
        }
    }
    fn replace_and_mark_text_in_range(&mut self, _: Option<std::ops::Range<usize>>, words: &str, _: Option<std::ops::Range<usize>>, _: &mut Window, _: &mut Context<Self>) {
        self.composing = !words.is_empty();
    }
    fn bounds_for_range(&mut self, _: std::ops::Range<usize>, bounds: Bounds<Pixels>, _: &mut Window, cx: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        let ((w, h), (row, col)) = (Self::cell(cx), self.screen.screen().cursor_position());
        let raw = gpui_kit::px;
        Some(Bounds::new(bounds.origin + point(raw(col as f32 * w), raw(row as f32 * h)), size(raw(w), raw(h))))
    }
    fn character_index_for_point(&mut self, _: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        None
    }
}

impl Focusable for Terminal {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for Terminal {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let focused = self.focus.is_focused(window);
        let shared = store(cx);
        let project = shared.read(cx).project(&self.spec.project).cloned();
        let name = project.as_ref().map(|p| p.name.clone());
        let named = self.screen.callbacks().title.clone().or(self.given.clone());
        let title = match (named, name) {
            (Some(named), name) => format!("{named} \u{2014} {}", name.unwrap_or("shell".into())),
            (None, Some(name)) => format!("{name} \u{2014} shell"),
            (None, None) => "Terminal".into(),
        };
        let why = |other: &str| self.detail.clone().unwrap_or(other.into()).into();
        let status = match self.phase {
            Phase::Exited => Some((Tone::Warn, why("The shell exited"))),
            Phase::Failed => Some((Tone::Warn, why("The shell disconnected"))),
            _ if self.bell => Some((Tone::Attention, "The shell rang the bell".into())),
            _ => None,
        };
        let folder = self.spec.cwd.clone().or(project.map(|p| p.cwd)).unwrap_or_default();
        panel::say(cx.entity_id(), Said { title: Some(title.into()), detail: folder.into(), status }, cx);
        let drawn = self.drawn(focused, &c);
        let toolbar = self.toolbar(&c, cx);
        let finder = self.find_bar(&c, cx);
        let caps = keys::get(cx).shows_keys().then(|| self.key_row(&c, cx));
        col()
            .size_full()
            .bg(c.background)
            .child(toolbar)
            .children(finder)
            .when_some(self.detail.clone(), |d, detail| {
                d.child(div().px(px(8.)).py(px(6.)).child(row().items_start().gap(px(8.)).px(px(10.)).py(px(7.)).rounded(px(10.)).bg(c.warning.opacity(0.1)).text_size(px(13.)).child(div().pt(px(3.)).child(icon(i!("triangle-alert"), 14., c.warning))).child(div().flex_1().min_w_0().child(detail))))
            })
            .child(
                div()
                    .id("screen")
                    .key_context("Shell")
                    .role(Role::Terminal)
                    .aria_label("Terminal")
                    .track_focus(&self.focus)
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .px(px(8.))
                    .py(px(4.))
                    .overflow_hidden()
                    .on_key_down(cx.listener(Self::on_key))
                    .child(self.surface(drawn, focused, &c, cx)),
            )
            .children(caps)
    }
}

// ---- keys of the reader's own ----

/// The list of them, each changed where it stands, and the form that adds one.
struct Editor {
    /// The key being changed, or nothing while one is being added.
    editing: Option<String>,
    label: Entity<InputState>,
    send: Entity<InputState>,
    wrong: bool,
}

impl Editor {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let label = cx.new(|cx| InputState::new(window, cx).placeholder("Label, e.g. Ctrl+S"));
        let send = cx.new(|cx| InputState::new(window, cx).placeholder("Send, e.g. ctrl+s or \\x13"));
        for line in [&label, &send] {
            cx.subscribe_in(line, window, |this, _, event: &InputEvent, window, cx| match event {
                InputEvent::PressEnter { .. } => this.keep(window, cx),
                InputEvent::Change => {
                    this.wrong = false;
                    cx.notify();
                }
                _ => {}
            })
            .detach();
        }
        Self { editing: None, label, send, wrong: false }
    }

    fn fill(&mut self, key: Option<&Own>, window: &mut Window, cx: &mut Context<Self>) {
        self.editing = key.map(|k| k.id.clone());
        let (label, send) = key.map_or_else(Default::default, |k| (k.label.clone(), keys::printable(&k.send)));
        self.label.update(cx, |l, cx| l.set_value(label, window, cx));
        self.send.update(cx, |l, cx| l.set_value(send, window, cx));
        self.wrong = false;
        cx.notify();
    }

    fn keep(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (label, send) = (self.label.read(cx).value().trim().to_string(), self.send.read(cx).value().to_string());
        let Some(sent) = keys::parse(if send.trim().is_empty() { &label } else { &send }) else {
            self.wrong = true;
            return cx.notify();
        };
        let id = self.editing.clone().unwrap_or_else(|| format!("k-{}", platform::new_id()));
        let label = if label.is_empty() { keys::printable(&sent) } else { label };
        keys::update(cx, |l| l.keep(Own { id, label, send: sent }));
        self.fill(None, window, cx);
    }
}

impl Render for Editor {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let own = keys::get(cx).keys;
        let last = own.len().saturating_sub(1);
        let lines: Vec<AnyElement> = own
            .iter()
            .enumerate()
            .map(|(n, k)| {
                let key_of = |name: &'static str, glyph: ui::Glyph, tip: &'static str| key((name, n), glyph, tip).dim(Dim::Xs);
                let (left, right, drop, change) = (k.id.clone(), k.id.clone(), k.id.clone(), k.clone());
                row()
                    .gap(px(4.))
                    .py(px(3.))
                    .pl(px(8.))
                    .pr(px(2.))
                    .rounded(px(10.))
                    .border_1()
                    .border_color(if self.editing.as_ref() == Some(&k.id) { c.tint } else { c.border })
                    .bg(c.well)
                    .child(div().flex_1().min_w_0().truncate().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(k.label.clone()))
                    .child(div().max_w(px(80.)).flex_shrink_0().truncate().px(px(4.)).rounded(px(5.)).bg(c.lift).font_family(MONO).text_size(px(11.)).text_color(c.muted_fg).child(keys::printable(&k.send)))
                    .child(key_of("own-left", i!("chevron-left"), "Move left").disabled(n == 0).on_click(move |_, _, cx| keys::update(cx, |l| l.shift(&left, -1))))
                    .child(key_of("own-right", i!("chevron-right"), "Move right").disabled(n == last).on_click(move |_, _, cx| keys::update(cx, |l| l.shift(&right, 1))))
                    .child(key_of("own-edit", i!("pencil"), "Edit").on_click(cx.listener(move |this, _, window, cx| this.fill(Some(&change), window, cx))))
                    .child(key_of("own-drop", i!("trash"), "Remove").on_click(cx.listener(move |this, _, window, cx| {
                        keys::update(cx, |l| l.keys.retain(|k| k.id != drop));
                        if this.editing.as_ref() == Some(&drop) {
                            this.fill(None, window, cx);
                        }
                    })))
                    .into_any_element()
            })
            .collect();
        let quiet = |words: &'static str| div().text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).child(words);
        let editing = self.editing.is_some();
        let blank = self.label.read(cx).value().trim().is_empty() && self.send.read(cx).value().trim().is_empty();
        col()
            .p(px(14.))
            .gap(px(12.))
            .on_key_down(|e, window, cx| {
                if e.keystroke.key == "escape" {
                    cx.stop_propagation();
                    float::close(window, cx);
                }
            })
            .child(
                col()
                    .gap(px(3.))
                    .child(div().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child("Custom terminal keys"))
                    .child(quiet("Add a key your soft keyboard can't produce. Use a name (\"tab\", \"ctrl+c\", \"f5\") or a raw \"\\x1b\u{2026}\" sequence.")),
            )
            .when(!lines.is_empty(), |d| d.child(col().gap(px(4.)).children(lines)))
            .child(
                col()
                    .gap(px(6.))
                    .child(Input::new(&self.label))
                    .child(Input::new(&self.send))
                    .when(self.wrong, |d| d.child(div().text_size(px(12.)).text_color(c.destructive).child("Enter a key name (e.g. tab, ctrl+c, \\x1b[3~) or a \\x sequence.")))
                    .child(
                        row()
                            .gap(px(6.))
                            .child(button("own-keep", if editing { "Save" } else { "Add key" }).look(Look::Primary).flex_1().disabled(blank).on_click(cx.listener(|this, _, window, cx| this.keep(window, cx))))
                            .when(editing, |d| d.child(key("own-stop", i!("x"), "Cancel").on_click(cx.listener(|this, _, window, cx| this.fill(None, window, cx))))),
                    ),
            )
            .child(quiet("Named keys: esc, tab, enter, up/down/left/right, home, end, backspace, delete, pageup, pagedown, f1\u{2013}f12. Anything else as a \"\\x\" sequence."))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_colour_cube_index_is_its_colour() {
        let black = Hsla::black();
        assert_eq!(color(vt100::Color::Idx(196), black, true), rgb(0xff0000).into());
        assert_eq!(color(vt100::Color::Idx(232), black, true), rgb(0x080808).into());
        assert_eq!(color(vt100::Color::Default, black, true), black);
    }

    #[test]
    fn only_shift_goes_back_through_what_was_said() {
        let by = |chord: &'static str| pages(&Keystroke::parse(chord).unwrap());
        assert_eq!([by("shift-pageup"), by("shift-pagedown"), by("pageup"), by("ctrl-shift-pageup"), by("shift-up")], [Some(1), Some(-1), None, None, None]);
    }

    struct Typed {
        over: FocusHandle,
        shell: FocusHandle,
        context: &'static str,
        heard: std::rc::Rc<std::cell::Cell<usize>>,
    }

    impl Render for Typed {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let heard = self.heard.clone();
            col().child(div().track_focus(&self.over).child("over")).child(div().key_context(self.context).track_focus(&self.shell).on_key_down(move |_, _, _| heard.set(heard.get() + 1)).child("typed into"))
        }
    }

    #[gpui_kit::test]
    fn the_tab_key_comes_to_a_shell_and_is_its_own_there(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            own_tab_key(cx);
            own_tab_key(cx);
        });
        for (context, stays) in [("Shell", true), ("Page", true), ("Elsewhere", false)] {
            let heard = std::rc::Rc::new(std::cell::Cell::new(0));
            let (over, shell) = cx.update(|cx| (cx.focus_handle().tab_stop(true), cx.focus_handle().tab_stop(true)));
            let (first, own, told) = (over.clone(), shell.clone(), heard.clone());
            let (_, cx) = cx.add_window_view(move |window, cx| {
                let typed = cx.new(|_| Typed { over: first, shell: own, context, heard: told });
                gpui_kit::base::Root::new(typed, window, cx)
            });
            cx.update(|window, cx| over.focus(window, cx));
            cx.simulate_keystrokes("tab");
            assert!(cx.update(|window, _| shell.is_focused(window)), "{context}");
            cx.simulate_keystrokes("tab");
            assert_eq!((cx.update(|window, _| shell.is_focused(window)), heard.get() > 0), (stays, stays), "{context}");
        }
    }

    #[test]
    fn a_program_is_heard_for_its_title_its_bell_and_what_it_pushed_away() {
        let mut p = vt100::Parser::new_with_callbacks(cells(2), cells(10), 3, Ears::default());
        p.process(b"\x1b]0;vim notes\x07");
        assert_eq!((p.callbacks().title.as_deref(), p.callbacks().bell), (Some("vim notes"), false));
        p.process(b"\x07");
        assert!(p.callbacks().bell);
        for n in 0..8 {
            p.process(format!("{n}\r\n").as_bytes());
        }
        assert_eq!(p.screen().scrollback_len(), 3);
        assert_eq!(p.callbacks().dropped, 4);
    }
}
