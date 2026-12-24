//! Tabs in splits. A tab is an isolated outlet with a history of its own, as a browser's is: it
//! shows whatever it is pointed at, and two may show the same place. How it is drawn is in
//! `tabs.rs`; this is what the tabs are and where they go.

use crate::{
    float::{self, Item},
    i, keys,
    motion::Glider,
    platform,
    prefs::{self, Opening},
    route::Route,
    splits::{self, Node},
    store::{Activity, Tone, store},
    terminal::{Spec, Terminal, TerminalEvent},
    theme::{Colors, px},
    thread::ThreadView,
    ide::Goal,
    thread_dock::{Kind, ThreadDock},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde::{Deserialize, Serialize};
use std::{cell::{Cell, RefCell}, collections::HashMap, rc::Rc};

pub use crate::splits::Side;

/// How far back a tab remembers, and how many closed ones can be had again.
const DEPTH: usize = 50;
const REOPEN: usize = 10;

pub(crate) struct Tab {
    pub id: u64,
    pub route: Route,
    pub pinned: bool,
    pub back: Vec<Route>,
    pub forward: Vec<Route>,
    pub view: Option<AnyView>,
    /// The conversation, when that is what it shows.
    thread: Option<Entity<ThreadView>>,
    /// Counts the pages it has shown, so each of them makes its own entrance.
    pub turn: u64,
}

impl Tab {
    fn new(id: u64, route: Route, pinned: bool) -> Self {
        Self { id, route, pinned, back: Vec::new(), forward: Vec::new(), view: None, thread: None, turn: 0 }
    }
    /// A shell and a browser are not places: nothing is opened over them and they have no history.
    pub fn travels(&self) -> bool {
        travels(&self.route)
    }
    /// The one tab pages are read in, until a pin keeps it.
    fn browses(&self) -> bool {
        !self.pinned && self.travels() && !matches!(self.route, Route::Thread(_))
    }
}

fn travels(route: &Route) -> bool {
    !matches!(route, Route::Terminal(_) | Route::Shell(..) | Route::Browser(_))
}

pub(crate) struct Pane {
    pub id: u64,
    pub tabs: Vec<Tab>,
    pub active: usize,
    pub strip: ScrollHandle,
    /// The tab last scrolled to, and for how many frames it is still followed.
    pub shown: Cell<(Option<u64>, u32)>,
    pub glider: Glider,
    /// The side the page in front was on before it came: -1 left, 1 right, 0 neither.
    pub way: f32,
}

impl Pane {
    fn new(id: u64, tabs: Vec<Tab>, active: usize) -> Self {
        Self { id, tabs, active, strip: ScrollHandle::new(), shown: Default::default(), glider: Glider::default(), way: 0. }
    }
    fn pins(&self) -> usize {
        self.tabs.iter().filter(|t| t.pinned).count()
    }
    pub fn front(&self) -> Option<&Tab> {
        self.tabs.get(self.active)
    }
}

/// The strip along the bottom, under every column at once. It folds to its tabs.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub(crate) struct Bottom {
    #[serde(skip)]
    pub pane: u64,
    pub height: f32,
    pub open: bool,
}

/// A pane over the others: left, top, width, height, from the dock's own corner.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub(crate) struct Afloat {
    #[serde(skip)]
    pub pane: u64,
    pub at: [f32; 4],
}

#[derive(Clone, Serialize, Deserialize)]
struct SavedTab {
    path: String,
    #[serde(default)]
    pinned: bool,
}
/// The panes as they stand, so a reload opens on the same arrangement.
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum SavedNode {
    Pane { tabs: Vec<SavedTab>, active: usize },
    Split { row: bool, ratio: f32, a: Box<SavedNode>, b: Box<SavedNode> },
}
#[derive(Clone, Serialize, Deserialize)]
struct Saved {
    layout: SavedNode,
    /// The pane in front, counted left to right.
    focused: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bottom: Option<(Bottom, SavedNode)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    floats: Vec<(Afloat, SavedNode)>,
}

/// A closed tab: what it showed, where it had been, and where it stood.
struct Shut {
    route: Route,
    back: Vec<Route>,
    forward: Vec<Route>,
    pane: u64,
    index: usize,
}

/// How things stood before one pane was given the whole screen.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Full {
    /// The window has got there, so its leaving is news.
    pub seen: bool,
    /// The pane was not filling the dock already.
    pub filled: bool,
    pub sidebar: bool,
}

/// A finger's way from the top of a phone's page: down for the list of every tab, across for the tab beside.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Pull {
    /// The list was open when it began.
    pub open: bool,
    /// How far it has gone, across and down.
    pub gone: (f32, f32),
    /// It has turned out to be up or down, or across, so it is ours.
    pub ours: bool,
    /// It goes across.
    pub across: bool,
    /// It went across and was let go of. What still glides on from it is for no page.
    pub spent: bool,
    /// How fast it goes down, in pixels a millisecond, and when that was last seen.
    pub speed: f32,
    pub when: web_time::Instant,
}

impl Pull {
    /// What has to be gone before it is read as anything.
    const LOCK: f32 = 10.;
    /// What takes the list from shut to open.
    const WHOLE: f32 = 220.;
    /// How far across is another tab.
    const TURN: f32 = 48.;

    pub fn new(open: bool) -> Self {
        Self { open, gone: (0., 0.), ours: false, across: false, spent: false, speed: 0., when: web_time::Instant::now() }
    }

    /// One more piece of the way. False once it is somebody else's: away from the list, or across it while it is open.
    pub fn go(&mut self, x: f32, y: f32) -> bool {
        self.gone = (self.gone.0 + x, self.gone.1 + y);
        let past = self.when.elapsed().as_secs_f32() * 1_000.;
        if past >= 8. {
            self.speed = y / past;
            self.when = web_time::Instant::now();
        }
        let (across, down) = (self.gone.0.abs(), self.gone.1);
        if !self.ours && across.max(down.abs()) >= Self::LOCK {
            self.across = across > down.abs();
            let away = (down > 0.) == self.open;
            if (self.across && self.open) || (!self.across && away) {
                return false;
            }
            self.ours = true;
        }
        true
    }

    /// How far open the list is under the finger.
    pub fn at(&self) -> f32 {
        if self.across {
            return 0.;
        }
        let past = (self.gone.1.abs() - Self::LOCK).max(0.) / Self::WHOLE;
        (if self.open { 1. - past } else { past }).clamp(0., 1.)
    }

    /// Let go of here, which way is the tab it leads to? To the left is the next one.
    pub fn turns(&self) -> Option<isize> {
        (self.across && self.gone.0.abs() >= Self::TURN).then(|| if self.gone.0 < 0. { 1 } else { -1 })
    }

    /// Let go of here, does it end up open? A flick says so whatever the distance.
    pub fn opens(&self) -> bool {
        if self.speed.abs() > 0.5 { self.speed > 0. } else { self.at() > if self.open { 0.65 } else { 0.35 } }
    }
}

/// Where a tab let go of now would go.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Aim {
    /// Beside a pane, or into it.
    Pane(u64, Option<Side>),
    /// Between two tabs of its strip.
    Slot(u64, usize),
}

#[derive(Clone, Copy, PartialEq)]
pub enum Preset {
    Focus,
    Columns,
    Columns3,
    Rows,
    Grid,
}

pub fn presets() -> [(Preset, &'static str, crate::ui::Glyph); 5] {
    [
        (Preset::Focus, "Focus", i!("square")),
        (Preset::Columns, "Two columns", i!("columns-2")),
        (Preset::Columns3, "Three columns", i!("columns-3")),
        (Preset::Rows, "Two rows", i!("rows-2")),
        (Preset::Grid, "Grid", i!("layout-grid")),
    ]
}

const KEY: &str = "daedalus.tabs";
const LAYOUTS: &str = "daedalus.layouts";

/// Each space keeps its own tabs.
fn key_of(space: &str) -> String {
    if space.is_empty() { KEY.into() } else { format!("{KEY}.{space}") }
}

fn kept() -> Vec<(String, Saved)> {
    platform::load_json(LAYOUTS).unwrap_or_default()
}

/// The names of the arrangements the reader has kept.
pub fn layouts() -> Vec<String> {
    kept().into_iter().map(|(name, _)| name).collect()
}

pub struct Dock {
    /// What the window was last named.
    titled: String,
    pub(crate) root: Node,
    pub(crate) panes: Vec<Pane>,
    pub(crate) focused: u64,
    next: u64,
    pub(crate) bounds: Bounds<Pixels>,
    /// Closed tabs, newest last, for reopening.
    closed: Vec<Shut>,
    pub(crate) bottom: Option<Bottom>,
    pub(crate) floats: Vec<Afloat>,
    /// The pane that has the whole dock, while one does.
    pub(crate) filled: Option<u64>,
    /// The whole screen as well, and what is ours to put back after it.
    pub(crate) full: Option<Full>,
    pub(crate) aim: Option<Aim>,
    /// A pinned tab that was asked to show something else, and how often one has been.
    pub(crate) flash: (u64, u64),
    space: String,
    /// The list of every tab, on a phone.
    pub(crate) overview: bool,
    /// A finger is pulling that list down out of the strip, or back up into it.
    pub(crate) pull: Option<Pull>,
    /// Where every pane was last drawn, for a tab that is carried over them.
    pub(crate) rects: Rc<RefCell<HashMap<u64, Bounds<Pixels>>>>,
    /// Whether the strips are hidden.
    pub(crate) bare: Cell<bool>,
    /// How tall a strip is, with the air around it.
    pub(crate) head: Cell<Pixels>,
    /// The floating pane being moved: where the pointer took hold, and where the pane was then.
    pub(crate) grab: Option<(u64, Point<Pixels>, [f32; 4])>,
    pub(crate) me: WeakEntity<Dock>,
    pub(crate) focus: FocusHandle,
    /// For how many frames nobody has had the keys.
    pub(crate) lost: u8,
}

pub enum DockEvent {
    ToggleSidebar,
    /// Out of the control that asked for it.
    Palette(Bounds<Pixels>),
}
impl EventEmitter<DockEvent> for Dock {}

impl Dock {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut dock = Self {
            titled: String::new(),
            root: Node::Pane(0),
            panes: vec![Pane::new(0, Vec::new(), 0)],
            focused: 0,
            next: 1,
            bounds: Bounds::default(),
            closed: Vec::new(),
            bottom: None,
            floats: Vec::new(),
            filled: None,
            full: None,
            aim: None,
            flash: (0, 0),
            space: prefs::get(cx).space.clone(),
            overview: false,
            pull: None,
            rects: Default::default(),
            bare: Cell::new(false),
            head: Cell::new(crate::theme::header_h()),
            grab: None,
            me: cx.entity().downgrade(),
            focus: cx.focus_handle(),
            lost: 0,
        };
        if let Some(saved) = platform::load_json::<Saved>(&key_of(&dock.space)).filter(|_| !platform::popped()) {
            dock.restore(saved);
            // A phone shows one pane, so a desktop's splits come back as one run of tabs.
            if platform::width(window) < 720. {
                dock.stack();
            }
        }
        let asked = Route::parse(&platform::initial_path());
        if asked != Route::NewTab {
            let find = |ours: &dyn Fn(&Tab) -> bool| dock.panes.iter().find_map(|p| p.tabs.iter().position(ours).map(|at| (p.id, at)));
            // Every board is one place, so an address on another of them moves the tab that is there.
            let board = |t: &Tab| matches!(asked, Route::Board(_)) && !t.pinned && t.route.same_place(&asked);
            match find(&|t| t.route == asked).or_else(|| find(&board)) {
                Some((pane, at)) => {
                    dock.focused = pane;
                    let pane = dock.pane_mut();
                    pane.active = at;
                    pane.tabs[at].route = asked;
                }
                None => {
                    dock.push(asked, false);
                }
            }
        }
        if dock.pane().tabs.is_empty() {
            dock.push(Route::NewTab, false);
        }
        cx.observe_in(&store(cx), window, |this, _, window, cx| {
            this.entitle(window, cx);
            cx.notify();
        })
        .detach();
        crate::panel::listen(cx);
        // How long ago a thread moved is on its tab, and the clock goes on when nothing else does.
        cx.spawn(async move |this, cx| {
            loop {
                platform::sleep(60_000, cx).await;
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    break;
                }
            }
        })
        .detach();
        dock.hear(window, cx);
        dock.settle(window, cx);
        dock
    }

    /// The keys that are only the dock's. They are heard wherever the caret is.
    fn hear(&self, window: &mut Window, cx: &mut Context<Self>) {
        type Do = fn(&mut Dock, &mut Window, &mut Context<Dock>);
        let (this, handle) = (cx.entity().downgrade(), window.window_handle());
        macro_rules! hear {
            ($($action:ident => $f:expr),* $(,)?) => { $({
                let this = this.clone();
                let f: Do = $f;
                App::on_action(cx, move |_: &keys::$action, cx: &mut App| {
                    let this = this.clone();
                    // The window is in the middle of handing the key round.
                    cx.defer(move |cx| {
                        let _ = handle.update(cx, |_, window, cx| this.update(cx, |dock, cx| f(dock, window, cx)));
                    });
                });
            })* };
        }
        hear!(
            OpenBrowser => |d, window, cx| d.open_browser(window, cx),
            FillDock => |d, window, cx| d.toggle_fill(None, window, cx),
            FullScreen => |d, window, cx| d.toggle_full(None, window, cx),
            PushLeft => |d, _, cx| d.shove(Side::Left, cx),
            PushRight => |d, _, cx| d.shove(Side::Right, cx),
            PushUp => |d, _, cx| d.shove(Side::Top, cx),
            PushDown => |d, _, cx| d.shove(Side::Bottom, cx),
            MoveTabLeft => |d, window, cx| d.shift(None, -1, window, cx),
            MoveTabRight => |d, window, cx| d.shift(None, 1, window, cx),
            SendLeft => |d, window, cx| d.send(Side::Left, window, cx),
            SendRight => |d, window, cx| d.send(Side::Right, window, cx),
            SendUp => |d, window, cx| d.send(Side::Top, window, cx),
            SendDown => |d, window, cx| d.send(Side::Bottom, window, cx),
            EvenPanes => |d, _, cx| d.even(cx),
            ToggleBottom => |d, _, cx| d.toggle_bottom(cx),
        );
    }

    /// Whoever had the keys may have gone with a tab that closed or moved, and then no shortcut is
    /// heard at all until something is pressed. The dock takes them.
    pub(crate) fn catch_keys(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // Whoever has only just asked for them is not in what was last drawn either, so it takes more
        // than one frame to tell.
        if float::busy() || window.is_action_available(&keys::NewTab, cx) {
            self.lost = 0;
        } else if self.lost < 4 {
            self.lost += 1;
            cx.on_next_frame(window, |this, window, cx| this.catch_keys(window, cx));
        } else {
            self.lost = 0;
            self.focus.focus(window, cx);
        }
    }

    fn mint(&mut self) -> u64 {
        self.next += 1;
        self.next
    }

    /// At the end of the strip in front.
    fn push(&mut self, route: Route, pinned: bool) -> u64 {
        let id = self.mint();
        let pane = self.pane_mut();
        pane.tabs.push(Tab::new(id, route, pinned));
        pane.active = pane.tabs.len() - 1;
        id
    }

    pub(crate) fn pane(&self) -> &Pane {
        self.panes.iter().find(|p| p.id == self.focused).unwrap_or(&self.panes[0])
    }
    fn pane_mut(&mut self) -> &mut Pane {
        let id = self.focused;
        let at = self.panes.iter().position(|p| p.id == id).unwrap_or(0);
        &mut self.panes[at]
    }
    pub(crate) fn at(&self, pane: u64) -> Option<&Pane> {
        self.panes.iter().find(|p| p.id == pane)
    }
    pub(crate) fn seat(&self, tab: u64) -> Option<(u64, usize)> {
        self.panes.iter().find_map(|p| Some((p.id, p.tabs.iter().position(|t| t.id == tab)?)))
    }
    pub(crate) fn tab(&self, id: u64) -> Option<&Tab> {
        self.panes.iter().flat_map(|p| &p.tabs).find(|t| t.id == id)
    }
    fn tab_mut(&mut self, id: u64) -> Option<&mut Tab> {
        self.panes.iter_mut().flat_map(|p| &mut p.tabs).find(|t| t.id == id)
    }
    /// The tab in front, by its id.
    fn front_id(&self) -> Option<u64> {
        self.pane().front().map(|t| t.id)
    }

    /// The panes in the splits, left to right.
    pub(crate) fn order(&self) -> Vec<u64> {
        let mut order = Vec::new();
        splits::order(&self.root, &mut order);
        order
    }
    /// Whether a pane is in the splits, rather than under them or over them.
    pub(crate) fn docked(&self, pane: u64) -> bool {
        splits::path_to(&self.root, pane).is_some()
    }
    /// A pane of the splits: the one in front if it is one.
    fn home(&self) -> u64 {
        if self.docked(self.focused) { self.focused } else { self.order()[0] }
    }

    pub fn route(&self) -> Option<&Route> {
        self.pane().front().map(|t| &t.route)
    }

    /// The window is named after the page in front, which may learn its own name later than it opens.
    fn entitle(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let title = self.pane().front().map_or("New tab".into(), |t| self.name(t, cx).to_string());
        if title != self.titled {
            window.set_window_title(&format!("{title} - Daedalus"));
            self.titled = title;
        }
    }

    /// The front tab changed: its page exists, its thread is the one being read, the address says so.
    fn settle(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let wanting: Vec<(u64, Route)> = self.panes.iter().filter_map(Pane::front).filter(|t| t.view.is_none()).map(|t| (t.id, t.route.clone())).collect();
        for (id, route) in wanting {
            let view = crate::pages::view(&route, window, cx);
            self.hold(id, view, window, cx);
        }
        let route = self.route().cloned().unwrap_or(Route::NewTab);
        platform::set_path(&route.path());
        self.entitle(window, cx);
        let thread = if let Route::Thread(id) = &route { Some(id.clone()) } else { None };
        store(cx).update(cx, |store, cx| match thread {
            Some(id) => store.mark_seen(&id, cx),
            None => store.looking_at = None,
        });
        self.save();
        cx.notify();
    }

    /// The page in front now stands for this path. It has moved itself, so nothing is rebuilt and
    /// Back does not stop here.
    fn restate(&mut self, route: Route, cx: &mut Context<Self>) {
        let pane = self.pane_mut();
        let at = pane.active;
        let Some(tab) = pane.tabs.get_mut(at).filter(|t| t.route.same_place(&route) && t.route != route) else { return };
        platform::set_path(&route.path());
        tab.route = route;
        self.save();
        cx.notify();
    }

    /// The same, said by a page that may not be the one in front.
    fn stand(&mut self, page: EntityId, route: Route, window: &mut Window, cx: &mut Context<Self>) {
        let tab = self.panes.iter_mut().flat_map(|p| &mut p.tabs).find(|t| t.view.as_ref().is_some_and(|v| v.entity_id() == page));
        if let Some(tab) = tab.filter(|t| t.route != route) {
            tab.route = route;
            self.settle(window, cx);
        }
    }

    /// Give a tab its page.
    fn hold(&mut self, id: u64, view: AnyView, window: &mut Window, cx: &mut Context<Self>) {
        let thread = view.clone().downcast::<ThreadDock>().ok().map(|d| d.read(cx).thread.clone());
        if let Ok(shell) = view.clone().downcast::<Terminal>() {
            cx.subscribe_in(&shell, window, move |this, _, event: &TerminalEvent, window, cx| match event {
                TerminalEvent::Made(shell) => {
                    if let Some(tab) = this.tab_mut(id)
                        && let Route::Terminal(project) | Route::Shell(project, _) = &tab.route
                    {
                        tab.route = Route::Shell(project.clone(), shell.clone());
                        this.settle(window, cx);
                    }
                }
                TerminalEvent::Finished => this.shut(id, window, cx),
            })
            .detach();
        }
        if let Some(tab) = self.tab_mut(id) {
            (tab.view, tab.thread) = (Some(view), thread);
            tab.turn += 1;
        }
    }

    // ---- keeping ----

    pub(crate) fn save(&self) {
        if !platform::popped() {
            platform::save_json(&key_of(&self.space), &self.packed());
        }
    }

    fn packed(&self) -> Saved {
        Saved {
            layout: self.pack(&self.root),
            focused: self.order().iter().position(|id| *id == self.focused).unwrap_or(0),
            bottom: self.bottom.map(|b| (b, self.pack(&Node::Pane(b.pane)))),
            floats: self.floats.iter().map(|f| (*f, self.pack(&Node::Pane(f.pane)))).collect(),
        }
    }

    fn pack(&self, node: &Node) -> SavedNode {
        match node {
            Node::Pane(id) => {
                let pane = self.at(*id);
                SavedNode::Pane {
                    tabs: pane.iter().flat_map(|p| &p.tabs).map(|t| SavedTab { path: t.route.path(), pinned: t.pinned }).collect(),
                    active: pane.map_or(0, |p| p.active),
                }
            }
            Node::Split { row, ratio, a, b } => SavedNode::Split { row: *row, ratio: *ratio, a: Box::new(self.pack(a)), b: Box::new(self.pack(b)) },
        }
    }

    fn unpack(&mut self, node: SavedNode) -> Node {
        match node {
            SavedNode::Pane { tabs, active } => {
                let id = self.mint();
                let tabs: Vec<Tab> = tabs.into_iter().map(|t| Tab::new(self.mint(), Route::parse(&t.path), t.pinned)).collect();
                let active = active.min(tabs.len().saturating_sub(1));
                self.panes.push(Pane::new(id, tabs, active));
                Node::Pane(id)
            }
            SavedNode::Split { row, ratio, a, b } => {
                let a = Box::new(self.unpack(*a));
                Node::Split { row, ratio: ratio.clamp(0.12, 0.88), a, b: Box::new(self.unpack(*b)) }
            }
        }
    }

    /// Put a kept arrangement in the place of this one.
    fn restore(&mut self, saved: Saved) {
        self.panes.clear();
        self.floats.clear();
        (self.bottom, self.filled) = (None, None);
        self.root = self.unpack(saved.layout);
        self.focused = self.panes.get(saved.focused).or(self.panes.first()).map_or(0, |p| p.id);
        if let Some((bottom, node)) = saved.bottom
            && let Node::Pane(pane) = self.unpack(node)
        {
            self.bottom = Some(Bottom { pane, ..bottom });
        }
        for (float, node) in saved.floats {
            if let Node::Pane(pane) = self.unpack(node) {
                self.floats.push(Afloat { pane, ..float });
            }
        }
        self.prune();
    }

    /// Another arrangement whole: the threads only the old one showed are let go of.
    fn swap(&mut self, saved: Option<Saved>, window: &mut Window, cx: &mut Context<Self>) {
        let old: Vec<Route> = self.panes.iter().flat_map(|p| &p.tabs).map(|t| t.route.clone()).collect();
        self.restore(saved.unwrap_or(Saved { layout: SavedNode::Pane { tabs: Vec::new(), active: 0 }, focused: 0, bottom: None, floats: Vec::new() }));
        if crate::ui::narrow() {
            self.stack();
        }
        old.iter().for_each(|route| self.release(route, cx));
        self.settle(window, cx);
    }

    /// Whether the reader is in another space than the one these tabs are.
    pub(crate) fn elsewhere(&self, cx: &App) -> bool {
        prefs::get(cx).space != self.space && !platform::popped()
    }

    pub(crate) fn follow_space(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.elsewhere(cx) {
            self.save();
            self.space = prefs::get(cx).space.clone();
            self.swap(platform::load_json(&key_of(&self.space)), window, cx);
        }
    }

    pub fn keep_layout(&self, name: &str) {
        let mut all = kept();
        all.retain(|(n, _)| n != name);
        all.push((name.into(), self.packed()));
        platform::save_json(LAYOUTS, &all);
    }

    pub fn use_layout(&mut self, name: &str, window: &mut Window, cx: &mut Context<Self>) {
        if let Some((_, saved)) = kept().into_iter().find(|(n, _)| n == name) {
            self.swap(Some(saved), window, cx);
        }
    }

    /// What is on screen, for somebody who cannot see it.
    pub fn describe(&self, cx: &App) -> (String, serde_json::Value) {
        let front = self.route().map(Route::path).unwrap_or_default();
        let tabs = self.panes.iter().flat_map(|p| &p.tabs).map(|t| serde_json::json!({"path": t.route.path(), "title": self.name(t, cx).to_string(), "pinned": t.pinned})).collect();
        (front, tabs)
    }

    /// The page in front.
    pub fn front(&self) -> Option<AnyView> {
        self.pane().front()?.view.clone()
    }

    /// The thread in front, when what is in front is one.
    pub fn thread(&self) -> Option<Entity<ThreadView>> {
        self.pane().front()?.thread.clone()
    }

    /// The panels of the thread in front.
    pub(crate) fn inner(&self) -> Option<Entity<ThreadDock>> {
        self.front()?.downcast().ok()
    }

    /// The project a place is about.
    pub(crate) fn project_of(&self, route: &Route, cx: &App) -> Option<String> {
        match route {
            Route::Thread(id) | Route::Changes(id) | Route::Calls(id) | Route::Turn(id, _) => store(cx).read(cx).session(id).map(|s| s.project_id.clone()),
            Route::Project(id) | Route::Files(id, _) | Route::Terminal(id) | Route::Shell(id, _) | Route::Browser(id) => Some(id.clone()),
            _ => None,
        }
    }
    pub(crate) fn some_project(&self, route: Option<&Route>, cx: &App) -> Option<String> {
        route.and_then(|r| self.project_of(r, cx)).or_else(|| store(cx).read(cx).projects.first().map(|p| p.id.clone()))
    }

    // ---- going somewhere ----

    pub fn jump(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let pane = self.pane();
        if index == usize::MAX || index < pane.tabs.len() {
            self.activate(pane.id, index.min(pane.tabs.len().saturating_sub(1)), window, cx);
        }
    }

    /// The shell of the thread in front, or of the project of the page in front.
    pub fn open_terminal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(inner) = self.inner() {
            return inner.update(cx, |d, cx| d.open(Kind::Terminal(None), true, window, cx));
        }
        let Some(project) = self.some_project(self.route(), cx) else { return };
        let shell = |t: &Tab| matches!(&t.route, Route::Terminal(p) | Route::Shell(p, _) if *p == project);
        let held = self.panes.iter().find_map(|p| Some((p.id, p.tabs.iter().position(shell)?)));
        match held {
            Some((pane, index)) => self.activate(pane, index, window, cx),
            None => self.open(Route::Terminal(project), window, cx),
        }
    }

    fn open_browser(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !crate::browser::available(cx) {
            return;
        }
        if let Some(inner) = self.inner() {
            return inner.update(cx, |d, cx| d.open(Kind::Browser(None), true, window, cx));
        }
        let Some(route) = self.some_project(self.route(), cx).map(Route::Browser) else { return };
        match self.showing(&route, None) {
            Some((pane, index)) => self.activate(pane, index, window, cx),
            None => self.open(route, window, cx),
        }
    }

    /// Somewhere the thread in front has a panel for goes into that thread. `beside` is for what was
    /// asked to stand next to it; a link to a file only goes where its panel already is.
    fn within(&mut self, route: &Route, beside: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let (Some(Route::Thread(id)), Some(inner)) = (self.route().cloned(), self.inner()) else { return false };
        let project = self.project_of(&Route::Thread(id.clone()), cx).unwrap_or_default();
        let (kind, reuse) = match route {
            Route::Changes(of) if *of == id => (Kind::Ide(Some(Goal::Changes)), true),
            Route::Calls(of) if *of == id => (Kind::Trace, true),
            Route::Turn(of, turn) if *of == id => (Kind::Turn(turn.clone()), true),
            Route::Files(of, file) if *of == project && (beside || (file.is_some() && inner.read(cx).holds(&Kind::Ide(None)))) => (Kind::Ide(Some(file.clone().map_or(Goal::Files, Goal::File))), true),
            Route::Terminal(of) if beside && *of == project => (Kind::Terminal(None), false),
            Route::Browser(of) if beside && *of == project => (Kind::Browser(None), true),
            _ => return false,
        };
        inner.update(cx, |d, cx| d.open(kind, reuse, window, cx));
        true
    }

    /// A tab already on this place: one in the strip in front, then in the splits, then anywhere. A
    /// pinned page stays where it is pointed, so it only counts when it is pointed exactly there.
    fn showing(&self, route: &Route, but: Option<u64>) -> Option<(u64, usize)> {
        let own = |p: &Pane| p.tabs.iter().position(|t| Some(t.id) != but && t.route.same_place(route) && (!t.pinned || t.route == *route)).map(|at| (p.id, at));
        own(self.pane()).or_else(|| self.panes.iter().filter(|p| self.docked(p.id)).find_map(own)).or_else(|| self.panes.iter().find_map(own))
    }

    /// The address bar.
    pub fn navigate(&mut self, route: Route, window: &mut Window, cx: &mut Context<Self>) {
        self.land(route, false, window, cx);
    }

    /// `ask` is for a place somebody picked: a thread that no tab shows may be asked about.
    fn land(&mut self, route: Route, ask: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.within(&route, false, window, cx) {
            return;
        }
        let Some(front) = self.pane().front() else { return self.open(route, window, cx) };
        if front.route == route {
            return self.settle(window, cx);
        }
        let (id, pinned, moves, browses) = (front.id, front.pinned, front.travels(), front.browses());
        // The New tab page is spent by what it opens.
        let fresh = front.route == Route::NewTab && !pinned;
        let thread = matches!(route, Route::Thread(_));
        let mode = prefs::get(cx).opening;
        // The tab in front may stand for the place already, and then no other does.
        let here = front.route.same_place(&route) && !pinned;
        if mode != Opening::Replace
            && !here
            && let Some((pane, index)) = self.showing(&route, Some(id))
        {
            let there = self.at(pane).map(|p| (p.tabs[index].id, p.tabs[index].route.clone()));
            if let Some((tab, was)) = there.filter(|(_, was)| *was != route) {
                self.point(tab, route.clone(), Some(was), window, cx);
            }
            self.activate(pane, index, window, cx);
            if fresh {
                self.take(id);
                self.prune();
                self.settle(window, cx);
            } else if thread && ask && prefs::get(cx).switch_hint {
                self.hint(id, route, cx);
            }
            return;
        }
        if !travels(&route) {
            return self.open(route, window, cx);
        }
        if !thread {
            // One tab for reading pages in, so settings, then the schedule, then a project cost one.
            let other = |p: &Pane| p.tabs.iter().position(Tab::browses).map(|at| (p.id, at));
            let reuse = if browses { self.seat(id) } else { other(self.pane()).or_else(|| self.panes.iter().filter(|p| self.docked(p.id)).find_map(other)) };
            let Some((pane, index)) = reuse else { return self.open(route, window, cx) };
            if let Some(tab) = self.at(pane).map(|p| p.tabs[index].id) {
                self.replace(tab, route, window, cx);
            }
            return self.activate(pane, index, window, cx);
        }
        if moves && pinned {
            if mode != Opening::NewTab {
                self.flash = (id, self.flash.1 + 1);
            }
        } else if moves && mode == Opening::Ask && ask && !fresh {
            return self.ask(id, route, window, cx);
        } else if moves && (mode != Opening::NewTab || fresh) {
            return self.replace(id, route, window, cx);
        }
        self.open(route, window, cx);
    }

    /// Point a tab somewhere else, with where it was on its way back.
    fn point(&mut self, id: u64, route: Route, back: Option<Route>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.tab_mut(id) else { return };
        let old = std::mem::replace(&mut tab.route, route);
        tab.back.extend(back);
        let extra = tab.back.len().saturating_sub(DEPTH);
        tab.back.drain(..extra);
        tab.forward.clear();
        self.turn_to(id, old, 0., window, cx);
    }

    /// The page of a tab whose route has just changed, kept when it stands for both places.
    fn turn_to(&mut self, id: u64, old: Route, way: f32, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.tab_mut(id) else { return };
        let kept = tab.view.clone().filter(|_| tab.route.same_place(&old));
        match kept {
            Some(view) => {
                let route = tab.route.clone();
                crate::pages::repoint(&view, &route, window, cx);
            }
            None => {
                // The message box goes from the one page to the other, so the page itself does not move.
                let way = if old == Route::NewTab && matches!(tab.route, Route::Thread(_)) { crate::ui::STAY } else { way };
                (tab.view, tab.thread) = (None, None);
                if let Some(pane) = self.panes.iter_mut().find(|p| p.tabs.iter().any(|t| t.id == id)) {
                    pane.way = way;
                }
            }
        }
        self.release(&old, cx);
        self.settle(window, cx);
    }

    /// Replacing something that was busy, or half written, is said, with the way back.
    fn replace(&mut self, id: u64, route: Route, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.tab(id) else { return };
        let (old, risk, name) = (tab.route.clone(), self.risk(tab, cx), self.name(tab, cx));
        let back = Some(old).filter(|r| *r != Route::NewTab);
        self.point(id, route, back.clone(), window, cx);
        let (Some(risk), Some(back)) = (risk, back) else { return };
        let this = cx.entity().downgrade();
        let detail = match risk {
            Risk::Busy => "It is still running. Back in this tab returns to it.",
            Risk::Draft => "Your draft is kept. Back in this tab returns to it.",
        };
        let undo = move |window: &mut Window, cx: &mut App| {
            let _ = this.update(cx, |d, cx| {
                if d.tab(id).is_some_and(|t| t.back.last() == Some(&back)) {
                    d.travel(id, false, window, cx);
                }
            });
        };
        crate::toast::offer(Tone::Info, format!("Replaced \u{201c}{name}\u{201d}"), detail, "Undo", undo, cx);
    }

    fn risk(&self, tab: &Tab, cx: &App) -> Option<Risk> {
        let Route::Thread(id) = &tab.route else { return None };
        let shared = store(cx);
        let s = shared.read(cx);
        let session = s.session(id)?;
        if matches!(s.activity(session, cx), Activity::Running | Activity::Waiting) {
            return Some(Risk::Busy);
        }
        (session.draft && tab.thread.as_ref().is_some_and(|t| !t.read(cx).composer.read(cx).is_empty(cx))).then_some(Risk::Draft)
    }

    /// A thread somebody clicked was open already, so its tab came forward. Which one is not said:
    /// they have just picked it, and it is in front of them.
    fn hint(&mut self, from: u64, route: Route, cx: &mut Context<Self>) {
        let title = "Already open in a tab";
        if self.tab(from).is_none_or(|t| !t.travels() || t.pinned) {
            return crate::toast::passing(title, None, cx);
        }
        let this = cx.entity().downgrade();
        let here = move |window: &mut Window, cx: &mut App| {
            let _ = this.update(cx, |d, cx| {
                if let Some((pane, index)) = d.seat(from) {
                    d.activate(pane, index, window, cx);
                    d.replace(from, route.clone(), window, cx);
                }
            });
        };
        crate::toast::passing(title, Some(("Open here too".into(), Rc::new(here))), cx);
    }

    /// This tab, or a new one? Asked where the pointer is, for the tab that is in front now.
    fn ask(&mut self, id: u64, route: Route, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.tab(id) else { return };
        let (current, risk) = (self.name(tab, cx), self.risk(tab, cx));
        let title = route.label(store(cx).read(cx)).0;
        let after = match risk {
            Some(Risk::Busy) => " \u{2014} still running",
            Some(Risk::Draft) => " \u{2014} draft kept",
            None => "",
        };
        let here = format!("Replaces \u{201c}{current}\u{201d}{after}");
        let keeps = format!("Keeps \u{201c}{current}\u{201d} as it is");
        let remember = Rc::new(Cell::new(false));
        let this = cx.entity().downgrade();
        let chosen = remember.clone();
        let answer = move |same: bool, window: &mut Window, cx: &mut App| {
            if chosen.get() {
                prefs::update(cx, |p| p.opening = if same { Opening::Switch } else { Opening::NewTab });
                let said = if same { "Threads will open in the tab you are on" } else { "Threads will open in a new tab" };
                crate::toast::offer(Tone::Success, said, "Change it in Settings, under Appearance.", "Settings", |window, cx| navigate(Route::Settings("appearance".into()), false, window, cx), cx);
            }
            let (this, route) = (this.clone(), route.clone());
            window.defer(cx, move |window, cx| {
                let _ = this.update(cx, |d, cx| {
                    // Somebody who moved on while it was asked gets a tab of its own.
                    if same && d.front_id() == Some(id) { d.replace(id, route, window, cx) } else { d.open(route, window, cx) }
                });
            });
        };
        let build: float::Build = Rc::new(move |menu, _, _| {
            let (a, b, on, turn) = (answer.clone(), answer.clone(), remember.get(), remember.clone());
            menu.width(300.)
                .label(format!("Open \u{201c}{title}\u{201d} in"))
                .item(Item::new("This tab").glyph(i!("arrow-right-left")).detail(here.clone()).keys("1").on_click(move |_, window, cx| a(true, window, cx)))
                .item(Item::new("New tab").glyph(i!("square-plus")).detail(keeps.clone()).keys("2").on_click(move |_, window, cx| b(false, window, cx)))
                .separator()
                .item(Item::new("Remember my choice").glyph(i!("bookmark")).checked(on).stays().on_click(move |_, window, _| {
                    turn.set(!turn.get());
                    window.refresh();
                }))
        });
        let at = window.mouse_position();
        // After whatever was pressed has put itself away: the palette, or a phone's drawer.
        window.defer(cx, move |window, cx| float::menu_at(at, build, window, cx));
    }

    /// A new tab, always.
    pub fn open(&mut self, route: Route, window: &mut Window, cx: &mut Context<Self>) {
        self.push(route, false);
        self.settle(window, cx);
    }

    /// In a pane of its own, next to the one in front. A window with room for one gets a tab.
    pub fn open_beside(&mut self, route: Route, side: Side, window: &mut Window, cx: &mut Context<Self>) {
        if self.within(&route, true, window, cx) {
            return;
        }
        if !crate::ui::narrow() {
            let home = self.home();
            self.focused = self.part(home, side);
        }
        self.open(route, window, cx);
    }

    /// A new tab in the strip of another, right after it or in a pane beside it.
    pub(crate) fn open_with(&mut self, id: u64, route: Route, side: Option<Side>, window: &mut Window, cx: &mut Context<Self>) {
        let Some((pane, index)) = self.seat(id) else { return };
        let new = self.mint();
        let (pane, at) = match side.filter(|_| self.docked(pane) && !crate::ui::narrow()) {
            Some(side) => (self.part(pane, side), 0),
            None => (pane, index + 1),
        };
        self.put(Tab::new(new, route, false), pane, at);
        self.settle(window, cx);
    }

    /// A new empty pane on a side of one, and an even share for everything in its row.
    fn part(&mut self, target: u64, side: Side) -> u64 {
        let pane = self.mint();
        self.panes.push(Pane::new(pane, Vec::new(), 0));
        self.filled = None;
        splits::split(&mut self.root, target, pane, side, 0.5);
        splits::even_around(&mut self.root, pane);
        self.refind();
        pane
    }

    /// Every strip has more or less room now, so each finds its own tab again.
    fn refind(&self) {
        self.panes.iter().for_each(|p| p.shown.set((None, 0)));
    }

    pub fn walk(&mut self, forward: bool, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(id) = self.front_id() {
            self.travel(id, forward, window, cx);
        }
    }

    pub(crate) fn travel(&mut self, id: u64, forward: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some((pane, index)) = self.seat(id) else { return };
        let Some(tab) = self.tab_mut(id) else { return };
        let Some(next) = (if forward { tab.forward.pop() } else { tab.back.pop() }) else { return };
        let old = std::mem::replace(&mut tab.route, next);
        if forward { tab.back.push(old.clone()) } else { tab.forward.push(old.clone()) }
        self.turn_to(id, old, if forward { 1. } else { -1. }, window, cx);
        if self.front_id() != Some(id) {
            self.activate(pane, index, window, cx);
        }
    }

    fn release(&self, route: &Route, cx: &mut Context<Self>) {
        let Route::Thread(id) = route else { return };
        let shown = self.panes.iter().flat_map(|p| &p.tabs).any(|t| &t.route == route);
        if !shown {
            let id = id.clone();
            store(cx).update(cx, |store, cx| store.release(&id, cx));
        }
    }

    // ---- closing ----

    pub fn close(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        self.close_each(vec![id], false, window, cx);
    }

    /// One after another, so a shell that is still running can be asked about and say no to the rest.
    /// Closing several goes round the pinned ones, which is what a pin is for.
    pub(crate) fn close_each(&mut self, ids: Vec<u64>, spare: bool, window: &mut Window, cx: &mut Context<Self>) {
        let mut ids = ids.into_iter();
        while let Some(id) = ids.next() {
            let Some(tab) = self.tab(id).filter(|t| !(spare && t.pinned)) else { continue };
            let Some(view) = tab.view.clone().filter(|v| busy(v, cx)) else {
                self.shut(id, window, cx);
                continue;
            };
            let (this, rest) = (cx.entity().downgrade(), ids.collect::<Vec<_>>());
            return before_closing(&view, window, cx, move |window, cx| {
                let rest = rest.clone();
                let _ = this.update(cx, |d, cx| {
                    d.shut(id, window, cx);
                    d.close_each(rest, spare, window, cx);
                });
            });
        }
    }

    fn shut(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let Some((pane, index)) = self.seat(id) else { return };
        let Some(tab) = self.take(id) else { return };
        if tab.route != Route::NewTab {
            self.closed.push(Shut { route: tab.route.clone(), back: tab.back, forward: tab.forward, pane, index });
            let extra = self.closed.len().saturating_sub(REOPEN);
            self.closed.drain(..extra);
        }
        self.release(&tab.route, cx);
        self.prune();
        self.settle(window, cx);
    }

    /// Lift a tab out of its strip. The one before it is left in front.
    fn take(&mut self, id: u64) -> Option<Tab> {
        let pane = self.panes.iter_mut().find(|p| p.tabs.iter().any(|t| t.id == id))?;
        let at = pane.tabs.iter().position(|t| t.id == id)?;
        let tab = pane.tabs.remove(at);
        if at < pane.active || pane.active >= pane.tabs.len() {
            pane.active = pane.active.saturating_sub(1);
        }
        Some(tab)
    }

    /// An empty pane goes, unless it is the last of the splits, which lands on the New tab page.
    fn prune(&mut self) {
        let empty: Vec<u64> = self.panes.iter().filter(|p| p.tabs.is_empty()).map(|p| p.id).collect();
        for id in empty {
            if matches!(self.root, Node::Pane(own) if own == id) {
                let tab = self.mint();
                if let Some(pane) = self.panes.iter_mut().find(|p| p.id == id) {
                    pane.tabs.push(Tab::new(tab, Route::NewTab, false));
                    pane.active = 0;
                }
                continue;
            }
            splits::remove(&mut self.root, id);
            self.bottom.take_if(|b| b.pane == id);
            self.floats.retain(|f| f.pane != id);
            self.panes.retain(|p| p.id != id);
            self.filled.take_if(|f| *f == id);
            if self.focused == id {
                self.focused = self.order()[0];
            }
            self.refind();
        }
    }

    pub fn close_active(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(id) = self.front_id() {
            self.close(id, window, cx);
        }
    }

    /// Where it stood, when that strip is still there, with where it had been.
    pub fn reopen(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(shut) = self.closed.pop() else { return };
        let id = self.mint();
        let tab = Tab { back: shut.back, forward: shut.forward, ..Tab::new(id, shut.route, false) };
        let (pane, at) = if self.at(shut.pane).is_some() { (shut.pane, shut.index) } else { (self.focused, usize::MAX) };
        self.put(tab, pane, at);
        self.settle(window, cx);
    }

    // ---- moving round ----

    pub fn step(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let pane = self.pane_mut();
        let len = pane.tabs.len() as isize;
        pane.active = (pane.active as isize + by).rem_euclid(len.max(1)) as usize;
        pane.way = by.signum() as f32;
        self.settle(window, cx);
    }

    /// The tab next to this one, whichever is in front.
    pub(crate) fn step_from(&mut self, id: u64, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let Some((pane, index)) = self.seat(id) else { return };
        let len = self.at(pane).map_or(1, |p| p.tabs.len()) as isize;
        self.activate(pane, (index as isize + by).rem_euclid(len) as usize, window, cx);
    }

    pub fn step_pane(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let order = self.order();
        let at = order.iter().position(|id| *id == self.focused).unwrap_or(0) as isize;
        self.focused = order[(at + by).rem_euclid(order.len() as isize) as usize];
        self.filled.take_if(|f| *f != self.focused);
        self.settle(window, cx);
    }

    /// A press anywhere in a pane puts it in front.
    pub(crate) fn front_pane(&mut self, pane: u64, window: &mut Window, cx: &mut Context<Self>) {
        self.focused = pane;
        self.settle(window, cx);
    }

    pub(crate) fn activate(&mut self, pane: u64, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.focused = pane;
        // A pane that has the dock to itself hides the rest, and would hide this.
        if self.docked(pane) {
            self.filled.take_if(|f| *f != pane);
        }
        if let Some(bottom) = self.bottom.as_mut().filter(|b| b.pane == pane) {
            bottom.open = true;
        }
        let pane = self.pane_mut();
        if pane.active != index {
            pane.way = if index > pane.active { 1. } else { -1. };
        }
        pane.active = index;
        self.settle(window, cx);
    }

    /// Pinned tabs keep their order at the front of the strip.
    pub(crate) fn pin(&mut self, id: u64, cx: &mut Context<Self>) {
        if let Some(pane) = self.panes.iter_mut().find(|p| p.tabs.iter().any(|t| t.id == id)) {
            let front = pane.front().map(|t| t.id);
            if let Some(at) = pane.tabs.iter().position(|t| t.id == id) {
                let mut tab = pane.tabs.remove(at);
                tab.pinned = !tab.pinned;
                let to = pane.pins();
                pane.tabs.insert(to, tab);
            }
            pane.active = pane.tabs.iter().position(|t| Some(t.id) == front).unwrap_or(0);
        }
        self.save();
        cx.notify();
    }

    /// Into a strip at a place in it. A tab never crosses the line between the pinned ones and the rest.
    fn put(&mut self, tab: Tab, pane: u64, at: usize) {
        if let Some(pane) = self.panes.iter_mut().find(|p| p.id == pane) {
            let pins = pane.pins();
            let at = if tab.pinned { at.min(pins) } else { at.clamp(pins, pane.tabs.len()) };
            pane.tabs.insert(at, tab);
            pane.active = at;
        }
        self.focused = pane;
        self.filled.take_if(|f| *f != pane);
        self.refind();
    }

    pub(crate) fn drop_at(&mut self, id: u64, aim: Aim, window: &mut Window, cx: &mut Context<Self>) {
        self.aim = None;
        let Some((from, index)) = self.seat(id) else { return };
        let (Aim::Pane(over, _) | Aim::Slot(over, _)) = aim;
        if over == from && self.at(over).is_some_and(|p| p.tabs.len() == 1) {
            return cx.notify();
        }
        let (pane, at) = match aim {
            Aim::Pane(pane, Some(side)) if self.docked(pane) => (self.part(pane, side), 0),
            Aim::Pane(pane, _) => (pane, usize::MAX),
            // It leaves a gap behind it, so everything past it is one nearer.
            Aim::Slot(pane, at) => (pane, if pane == from && index < at { at - 1 } else { at }),
        };
        if let Some(tab) = self.take(id) {
            self.put(tab, pane, at);
        }
        self.prune();
        self.settle(window, cx);
    }

    /// Move the front tab to a pane of its own on that side. One alone has nothing to leave behind.
    pub fn split_front(&mut self, side: Side, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(id) = self.front_id() {
            self.split_tab(id, side, window, cx);
        }
    }

    pub(crate) fn split_tab(&mut self, id: u64, side: Side, window: &mut Window, cx: &mut Context<Self>) {
        let Some((pane, _)) = self.seat(id) else { return };
        if !crate::ui::narrow() && self.docked(pane) {
            self.drop_at(id, Aim::Pane(pane, Some(side)), window, cx);
        }
    }

    /// One place along its strip.
    pub(crate) fn shift(&mut self, id: Option<u64>, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let Some((pane, index)) = id.or(self.front_id()).and_then(|id| self.seat(id)) else { return };
        let Some(own) = self.panes.iter_mut().find(|p| p.id == pane) else { return };
        let Some(next) = index.checked_add_signed(by).filter(|n| own.tabs.get(*n).is_some_and(|t| t.pinned == own.tabs[index].pinned)) else { return };
        own.tabs.swap(index, next);
        own.active = next;
        self.focused = pane;
        self.settle(window, cx);
    }

    /// To the pane on that side, or to a new one where there is none.
    fn send(&mut self, side: Side, window: &mut Window, cx: &mut Context<Self>) {
        let Some(id) = self.front_id().filter(|_| !crate::ui::narrow() && self.filled.is_none() && self.docked(self.focused)) else { return };
        match splits::neighbour(&self.root, self.focused, side) {
            // The pane it leaves may have had only this in it, which is still a move.
            Some(pane) => self.drop_at(id, Aim::Pane(pane, None), window, cx),
            None => self.split_tab(id, side, window, cx),
        }
    }

    fn shove(&mut self, side: Side, cx: &mut Context<Self>) {
        if self.filled.is_none() && splits::nudge(&mut self.root, self.focused, side, 0.03) {
            self.save();
            cx.notify();
        }
    }

    pub(crate) fn even(&mut self, cx: &mut Context<Self>) {
        splits::even_around(&mut self.root, self.focused);
        self.save();
        cx.notify();
    }

    /// Whether a pane could have the dock to itself.
    pub(crate) fn fills(&self, pane: u64) -> bool {
        self.docked(pane) && !matches!(self.root, Node::Pane(_))
    }

    pub(crate) fn toggle_fill(&mut self, id: Option<u64>, window: &mut Window, cx: &mut Context<Self>) {
        let Some((pane, index)) = id.or(self.front_id()).and_then(|id| self.seat(id)) else { return };
        if self.filled.take().is_none() && self.fills(pane) {
            self.filled = Some(pane);
        }
        self.activate(pane, index, window, cx);
    }

    /// The pane, the window and the sidebar out of the way, and all three back.
    pub(crate) fn toggle_full(&mut self, id: Option<u64>, window: &mut Window, cx: &mut Context<Self>) {
        if self.full.is_some() {
            self.leave_full(cx);
            if window.is_fullscreen() {
                window.toggle_fullscreen();
            }
            return;
        }
        let Some((pane, index)) = id.or(self.front_id()).and_then(|id| self.seat(id)) else { return };
        self.activate(pane, index, window, cx);
        let ours = self.filled.is_none() && self.fills(pane);
        if ours {
            self.filled = Some(pane);
        }
        self.full = Some(Full { seen: false, filled: ours, sidebar: prefs::get(cx).sidebar_open });
        prefs::update(cx, |p| p.sidebar_open = false);
        if !window.is_fullscreen() {
            platform::fill_screen(window);
        }
        cx.notify();
    }

    pub(crate) fn leave_full(&mut self, cx: &mut Context<Self>) {
        let Some(full) = self.full.take() else { return };
        if full.filled {
            self.filled = None;
        }
        prefs::update(cx, |p| p.sidebar_open = full.sidebar);
        cx.notify();
    }

    /// Every tab in one strip, those under and over the splits too. The tab in front stays in front.
    pub(crate) fn stack(&mut self) {
        let home = self.home();
        let front = self.front_id();
        let mut order = self.order();
        order.extend(self.bottom.take().map(|b| b.pane));
        order.extend(self.floats.drain(..).map(|f| f.pane));
        let mut tabs = Vec::new();
        for id in order {
            if let Some(pane) = self.panes.iter_mut().find(|p| p.id == id) {
                tabs.append(&mut pane.tabs);
            }
        }
        // A stable sort: the pinned ones come first and nothing else changes places.
        tabs.sort_by_key(|t: &Tab| !t.pinned);
        self.panes.retain(|p| p.id == home);
        if let Some(pane) = self.panes.first_mut() {
            pane.active = tabs.iter().position(|t| Some(t.id) == front).unwrap_or(0);
            pane.tabs = tabs;
        }
        self.refind();
        (self.root, self.focused, self.filled) = (Node::Pane(home), home, None);
    }

    /// Rearrange what is open: one strip, then its tabs dealt round the panes.
    pub fn arrange(&mut self, preset: Preset, window: &mut Window, cx: &mut Context<Self>) {
        self.stack();
        let home = self.focused;
        let front = self.front_id();
        let want = match preset {
            Preset::Focus => 1,
            Preset::Columns | Preset::Rows => 2,
            Preset::Columns3 => 3,
            Preset::Grid => 4,
        };
        let count = if crate::ui::narrow() { 1 } else { self.pane().tabs.len().min(want) };
        if count > 1 {
            let mut panes = vec![home, self.part(home, if preset == Preset::Rows { Side::Bottom } else { Side::Right })];
            if count > 2 {
                let next = if preset == Preset::Grid { self.part(home, Side::Bottom) } else { self.part(panes[1], Side::Right) };
                panes.push(next);
            }
            if count > 3 {
                panes.push(self.part(panes[1], Side::Bottom));
            }
            let tabs = std::mem::take(&mut self.pane_mut().tabs);
            for (n, tab) in tabs.into_iter().enumerate() {
                if let Some(pane) = self.panes.iter_mut().find(|p| p.id == panes[n % count]) {
                    if Some(tab.id) == front {
                        (pane.active, self.focused) = (pane.tabs.len(), pane.id);
                    }
                    pane.tabs.push(tab);
                }
            }
            for pane in &mut self.panes {
                pane.active = pane.active.min(pane.tabs.len().saturating_sub(1));
            }
        }
        self.settle(window, cx);
    }

    // ---- under and over the splits ----

    pub(crate) fn to_bottom(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        if crate::ui::narrow() {
            return;
        }
        let pane = match &mut self.bottom {
            Some(bottom) => {
                bottom.open = true;
                bottom.pane
            }
            None => {
                let pane = self.mint();
                self.panes.push(Pane::new(pane, Vec::new(), 0));
                self.bottom = Some(Bottom { pane, height: 260., open: true });
                pane
            }
        };
        self.lift(id, pane, window, cx);
    }

    pub(crate) fn to_main(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let home = self.home();
        self.lift(id, home, window, cx);
    }

    fn lift(&mut self, id: u64, pane: u64, window: &mut Window, cx: &mut Context<Self>) {
        if self.seat(id).is_some_and(|(from, _)| from != pane)
            && let Some(tab) = self.take(id)
        {
            self.put(tab, pane, usize::MAX);
            self.prune();
            self.settle(window, cx);
        }
    }

    pub(crate) fn toggle_bottom(&mut self, cx: &mut Context<Self>) {
        if let Some(bottom) = &mut self.bottom {
            bottom.open = !bottom.open;
            self.save();
            cx.notify();
        }
    }

    pub(crate) fn afloat(&self, pane: u64) -> bool {
        self.floats.iter().any(|f| f.pane == pane)
    }

    pub(crate) fn toggle_float(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let Some((from, _)) = self.seat(id) else { return };
        if self.afloat(from) {
            return self.to_main(id, window, cx);
        }
        if crate::ui::narrow() {
            return;
        }
        let pane = self.mint();
        self.panes.push(Pane::new(pane, Vec::new(), 0));
        let step = 28. * (self.floats.len() % 6) as f32;
        let (w, h) = (f32::from(self.bounds.size.width), f32::from(self.bounds.size.height));
        let (wide, tall) = ((w * 0.55).clamp(320., 760.), (h * 0.6).clamp(240., 620.));
        self.floats.push(Afloat { pane, at: [((w - wide) / 2. + step).max(8.), ((h - tall) / 2. + step).max(8.), wide, tall] });
        self.lift(id, pane, window, cx);
    }

    /// The whole app on this place, in a window of its own.
    pub(crate) fn pop_out(&mut self, id: u64, cx: &mut Context<Self>) {
        let Some(path) = self.tab(id).map(|t| t.route.path()) else { return };
        if !platform::open_window(&path) {
            store(cx).update(cx, |s, cx| s.toast(Tone::Error, "The browser blocked the new window", "", cx));
        }
    }

    /// A shell that was started for something: in the thread in front when it is about the same
    /// project, else in a tab of its own.
    fn shell(&mut self, spec: Spec, window: &mut Window, cx: &mut Context<Self>) {
        let own = self.route().and_then(|r| self.project_of(r, cx)).is_some_and(|p| p == spec.project);
        if let Some(inner) = self.inner().filter(|_| own) {
            return inner.update(cx, |d, cx| d.open_shell(spec, window, cx));
        }
        let route = match &spec.shell {
            Some(shell) => Route::Shell(spec.project.clone(), shell.clone()),
            None => Route::Terminal(spec.project.clone()),
        };
        let id = self.push(route, false);
        let view = cx.new(|cx| Terminal::new(spec, window, cx));
        self.hold(id, view.into(), window, cx);
        self.settle(window, cx);
    }
}

/// What would be lost sight of if a tab showed something else.
#[derive(Clone, Copy, PartialEq)]
enum Risk {
    Busy,
    Draft,
}

/// Where a click on a place goes: here, or a new tab with the platform's modifier held.
pub fn go(route: Route, event: &ClickEvent, window: &mut Window, cx: &mut App) {
    pick(route, event.modifiers().secondary(cx), window, cx);
}

/// The dock is asked once whoever asked is done: it may be inside the page that is asking.
pub fn soon(window: &mut Window, cx: &mut App, f: impl FnOnce(&mut Dock, &mut Window, &mut Context<Dock>) + 'static) {
    window.defer(cx, move |window, cx| {
        if let Some(dock) = cx.try_global::<Current>().map(|c| c.0.clone()) {
            dock.update(cx, |dock, cx| f(dock, window, cx));
        }
    });
}

/// Somebody chose this place from a list, so it may be asked where to put it.
pub fn pick(route: Route, fresh: bool, window: &mut Window, cx: &mut App) {
    soon(window, cx, move |dock, window, cx| if fresh { dock.open(route, window, cx) } else { dock.land(route, true, window, cx) });
}

pub fn navigate(route: Route, fresh: bool, window: &mut Window, cx: &mut App) {
    soon(window, cx, move |dock, window, cx| if fresh { dock.open(route, window, cx) } else { dock.navigate(route, window, cx) });
}

/// The page in front has moved to another place inside itself: the tab and the address say so, and
/// nothing is drawn again.
pub fn restate(route: Route, cx: &mut App) {
    cx.defer(move |cx| {
        if let Some(dock) = cx.try_global::<Current>().map(|c| c.0.clone()) {
            dock.update(cx, |dock, cx| dock.restate(route, cx));
        }
    });
}

/// The same, said by a page that may not be the one in front.
pub fn stand(page: EntityId, route: Route, window: &mut Window, cx: &mut App) {
    soon(window, cx, move |dock, window, cx| dock.stand(page, route, window, cx));
}

pub fn beside(route: Route, side: Side, window: &mut Window, cx: &mut App) {
    soon(window, cx, move |dock, window, cx| dock.open_beside(route, side, window, cx));
}

pub fn shell(spec: Spec, window: &mut Window, cx: &mut App) {
    soon(window, cx, move |dock, window, cx| dock.shell(spec, window, cx));
}

fn busy(view: &AnyView, cx: &App) -> bool {
    view.clone().downcast::<Terminal>().is_ok_and(|t| t.read(cx).busy()) || crate::ide::unsaved(view, cx)
}

/// Do this once the panel may close. A shell that is still running is asked about, and so are edits
/// nobody saved.
pub fn before_closing(view: &AnyView, window: &mut Window, cx: &mut App, then: impl Fn(&mut Window, &mut App) + 'static) {
    if crate::ide::unsaved(view, cx) {
        crate::ide::ask_before_closing(view, window, cx, then);
    } else if busy(view, cx) {
        crate::sidebar::confirm("Close this terminal?", "The shell keeps running on the server and you can reopen it. Use the trash button instead to end the process.", "Close panel", window, cx, then);
    } else {
        window.defer(cx, move |window, cx| then(window, cx));
    }
}

/// The part of a pane that what is being dragged would take: half of it, or all.
pub fn landing(side: Option<Side>, c: &Colors) -> Div {
    let half = relative(0.5);
    div()
        .absolute()
        .map(|d| match side {
            Some(Side::Left) => d.left_0().top_0().bottom_0().w(half),
            Some(Side::Right) => d.right_0().top_0().bottom_0().w(half),
            Some(Side::Top) => d.left_0().right_0().top_0().h(half),
            Some(Side::Bottom) => d.left_0().right_0().bottom_0().h(half),
            None => d.inset_0(),
        })
        .rounded(px(10.))
        .border_2()
        .border_color(c.tint.opacity(0.6))
        .bg(c.tint.opacity(0.1))
}

pub struct Current(pub Entity<Dock>);
impl Global for Current {}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn splits_nest_and_a_closed_pane_gives_its_space_back() {
        let mut root = Node::Pane(0);
        assert!(splits::split(&mut root, 0, 1, Side::Right, 0.5));
        assert!(splits::split(&mut root, 1, 2, Side::Top, 0.5));
        let mut order = Vec::new();
        splits::order(&root, &mut order);
        assert_eq!(order, [0, 2, 1]);
        splits::remove(&mut root, 0);
        splits::remove(&mut root, 1);
        assert!(matches!(root, Node::Pane(2)));
    }

    #[test]
    fn a_pull_down_opens_the_list_and_one_across_turns_to_the_tab_beside() {
        let mut pull = Pull::new(false);
        assert!(pull.go(1., 6.) && !pull.ours && pull.at() == 0.);
        assert!(pull.go(1., 114.) && pull.ours);
        assert!((pull.at() - 0.5).abs() < 0.001);
        pull.speed = 0.;
        assert!(pull.opens());
        pull.speed = -0.9;
        assert!(!pull.opens());
        assert_eq!(pull.turns(), None);
        let mut swipe = Pull::new(false);
        assert!(swipe.go(-20., 6.) && swipe.ours && swipe.at() == 0. && swipe.turns().is_none());
        assert!(swipe.go(-40., 90.) && swipe.at() == 0.);
        assert_eq!(swipe.turns(), Some(1));
        // Taken back, it changes nothing.
        assert!(swipe.go(50., 0.) && swipe.turns().is_none());
        assert!(swipe.go(80., 0.));
        assert_eq!(swipe.turns(), Some(-1));
        assert!(!Pull::new(true).go(20., 6.));
        // Open already, it only goes up.
        assert!(!Pull::new(true).go(0., 20.));
        let mut back = Pull::new(true);
        assert!(back.go(0., -120.) && (back.at() - 0.5).abs() < 0.001);
        back.speed = 0.;
        assert!(!back.opens());
    }

    #[test]
    fn a_layout_saved_before_there_was_a_bottom_panel_still_opens() {
        let old = r#"{"layout":{"row":true,"ratio":0.5,"a":{"tabs":[{"path":"/t/a","pinned":true}],"active":0},"b":{"tabs":[{"path":"/board"}],"active":0}},"focused":1}"#;
        let saved: Saved = serde_json::from_str(old).unwrap();
        assert!(saved.bottom.is_none() && saved.floats.is_empty() && saved.focused == 1);
        let SavedNode::Split { a, .. } = saved.layout else { panic!("not a split") };
        assert!(matches!(*a, SavedNode::Pane { tabs, .. } if tabs[0].pinned));
    }

    fn open(cx: &mut gpui_kit::TestAppContext) -> (Entity<Dock>, &mut gpui_kit::VisualTestContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::init(cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let cx = cx.add_empty_window();
        let dock = cx.update(|window, cx| {
            let dock = cx.new(|cx| Dock::new(window, cx));
            cx.set_global(Current(dock.clone()));
            // Whatever this machine last had open is nobody's business here.
            dock.update(cx, |d, cx| d.swap(None, window, cx));
            dock
        });
        (dock, cx)
    }

    fn paths(dock: &Dock) -> Vec<Vec<String>> {
        dock.order().iter().filter_map(|id| dock.at(*id)).map(|p| p.tabs.iter().map(|t| t.route.path()).collect()).collect()
    }

    #[gpui_kit::test]
    fn pages_share_one_tab_until_it_is_pinned(cx: &mut gpui_kit::TestAppContext) {
        let (dock, cx) = open(cx);
        cx.update(|window, cx| {
            dock.update(cx, |d, cx| {
                d.navigate(Route::Inbox, window, cx);
                d.navigate(Route::Graph, window, cx);
                assert_eq!(paths(d), [["/graph"]]);
                d.walk(false, window, cx);
                assert_eq!(paths(d), [["/notifications"]]);
                // Another tab on settings is no reason to leave the one that is being read.
                d.open(Route::Settings("general".into()), window, cx);
                d.open(Route::Settings("general".into()), window, cx);
                d.navigate(Route::Settings("appearance".into()), window, cx);
                assert_eq!(paths(d), [["/notifications", "/settings/general", "/settings/appearance"]]);
                d.close_active(window, cx);
                d.close_active(window, cx);
                let id = d.front_id().unwrap();
                d.pin(id, cx);
                d.navigate(Route::Graph, window, cx);
                assert_eq!(paths(d), [["/notifications", "/graph"]]);
                // Tidying up goes round the pin, and reopening puts a tab back where it was.
                let all = d.pane().tabs.iter().map(|t| t.id).collect();
                d.close_each(all, true, window, cx);
                assert_eq!(paths(d), [["/notifications"]]);
                d.reopen(window, cx);
                assert_eq!(paths(d), [["/notifications", "/graph"]]);
            })
        });
    }

    #[gpui_kit::test]
    fn a_tab_is_split_sent_dealt_and_stacked(cx: &mut gpui_kit::TestAppContext) {
        let (dock, cx) = open(cx);
        cx.update(|window, cx| {
            dock.update(cx, |d, cx| {
                // One alone stays where it is.
                d.split_front(Side::Right, window, cx);
                assert_eq!(d.order().len(), 1);
                for route in [Route::Inbox, Route::Graph, Route::Settings("general".into())] {
                    d.open(route, window, cx);
                }
                d.split_front(Side::Right, window, cx);
                assert_eq!(paths(d), [vec!["/", "/notifications", "/graph"], vec!["/settings/general"]]);
                d.send(Side::Left, window, cx);
                assert_eq!(paths(d), [["/", "/notifications", "/graph", "/settings/general"]]);
                d.arrange(Preset::Grid, window, cx);
                assert_eq!(d.order().len(), 4);
                assert_eq!(d.route(), Some(&Route::Settings("general".into())));
                let id = d.front_id().unwrap();
                d.to_bottom(id, window, cx);
                assert!(d.order().len() == 3 && d.bottom.is_some());
                d.arrange(Preset::Focus, window, cx);
                assert!(d.order().len() == 1 && d.bottom.is_none() && d.pane().tabs.len() == 4);
                // Dropped between two tabs, counted as they stood before it was lifted.
                let first = d.pane().tabs[0].id;
                let pane = d.focused;
                d.drop_at(first, Aim::Slot(pane, 2), window, cx);
                assert_eq!(d.pane().tabs[1].id, first);
            })
        });
    }
}
