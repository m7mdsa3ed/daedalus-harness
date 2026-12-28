//! The panels that open beside a conversation. A thread's tab is a dock of its own: the transcript, and
//! whatever is about this thread moved, split and resized around it. Nothing crosses into the dock
//! outside or out of it.
//!
//! It opens as the transcript alone, edge to edge. What stands beside it is drawn as the page is
//! (Settings, Appearance, Page): on Flush they meet at a line, and on Card they are cards on one
//! ground with air between them. Each wears its panels as a capsule of signs of which the front
//! one says its name. What can be opened is one key in the corner that unfolds into all of them. On a
//! phone there is no beside, so every panel is in the capsule with the transcript's own.
//! None of this is how the web client looks, and it is not meant to be.

use crate::{
    browser::Browser,
    float::{Contextual as _, From, Item, Menu},
    i,
    ide::{Goal, Ide},
    keys,
    live::LiveHandle,
    local,
    motion,
    panel,
    platform::{self, load_json, save_json},
    prefs, refresh,
    splits::{self, Node, Side, side_at},
    store::store,
    terminal::{Spec, Terminal, TerminalEvent},
    theme::{Colors, colors, px},
    thread::ThreadView,
    ui::{self, Dim, Glyph, Look, col, icon, key, row},
    wire::ThreadBrowser,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde::{Deserialize, Serialize};
use std::{cell::Cell, rc::Rc};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", tag = "kind", content = "at", from = "Written")]
pub enum Kind {
    Transcript,
    /// The thread's files and its source control, and what it was asked to show. It keeps for itself
    /// what it has open.
    Ide(Option<Goal>),
    Details,
    Trace,
    /// A view of the project's browser, and the tab it looks at.
    Browser(Option<String>),
    /// A shell, once it has one.
    Terminal(Option<String>),
    /// What one turn changed.
    Turn(String),
}

/// A kind as it is found on this device. The files and the changes were a panel each once.
#[derive(Deserialize)]
#[serde(rename_all = "lowercase", tag = "kind", content = "at")]
enum Written {
    Transcript,
    Changes,
    Files(Option<String>),
    Ide(Option<Goal>),
    Details,
    Trace,
    Browser(Option<String>),
    Terminal(Option<String>),
    Turn(String),
}

impl std::convert::From<Written> for Kind {
    fn from(kind: Written) -> Self {
        match kind {
            Written::Transcript => Kind::Transcript,
            Written::Changes => Kind::Ide(Some(Goal::Changes)),
            // Which file it was is known to the panel too, and it knows whose checkout to look in.
            Written::Files(_) => Kind::Ide(Some(Goal::Files)),
            Written::Ide(goal) => Kind::Ide(goal),
            Written::Details => Kind::Details,
            Written::Trace => Kind::Trace,
            Written::Browser(tab) => Kind::Browser(tab),
            Written::Terminal(shell) => Kind::Terminal(shell),
            Written::Turn(turn) => Kind::Turn(turn),
        }
    }
}

/// Where each kind lives until it is moved.
#[derive(Clone, Copy, PartialEq)]
enum Slot {
    /// A column down the right edge.
    Side,
    /// Next to the transcript.
    Beside,
    /// Under it, and shared with nothing else.
    Below,
}

impl Kind {
    fn slot(&self) -> Slot {
        match self {
            Kind::Terminal(_) => Slot::Below,
            Kind::Ide(_) | Kind::Browser(_) => Slot::Beside,
            _ => Slot::Side,
        }
    }

    fn glyph(&self) -> Glyph {
        match self {
            Kind::Transcript => i!("daedalus"),
            Kind::Ide(_) => i!("code"),
            Kind::Turn(_) => i!("git-compare"),
            Kind::Details => i!("info"),
            Kind::Trace => i!("activity"),
            Kind::Browser(_) => i!("globe"),
            Kind::Terminal(_) => i!("square-terminal"),
        }
    }

    fn title(&self) -> String {
        match self {
            Kind::Transcript => "Thread",
            Kind::Ide(_) => "IDE",
            Kind::Details => "Details",
            Kind::Trace => "Trace",
            Kind::Browser(_) => "Browser",
            Kind::Terminal(_) => "Terminal",
            Kind::Turn(_) => "Turn changes",
        }
        .into()
    }

    /// Whether a finger can pull it down to have it read again. The transcript sees to that itself, and in a
    /// shell or a browser a finger moves what is in them.
    fn pulls(&self) -> bool {
        matches!(self, Kind::Ide(_) | Kind::Details | Kind::Trace | Kind::Turn(_))
    }

    /// One panel each, except for shells and views of the browser.
    fn same(&self, other: &Self) -> bool {
        std::mem::discriminant(self) == std::mem::discriminant(other)
    }
}

/// The one table from a kind to its page. Another page for a kind is one line here.
fn page(kind: &Kind, thread: &Entity<ThreadView>, session: &str, project: &str, window: &mut Window, cx: &mut App) -> AnyView {
    match kind.clone() {
        Kind::Transcript => thread.clone().into(),
        Kind::Details => cx.new(|cx| Reading::new(thread.clone(), cx)).into(),
        Kind::Ide(goal) => cx.new(|cx| Ide::beside(session, goal, window, cx)).into(),
        Kind::Trace => cx.new(|cx| crate::trace::Trace::new(session.into(), true, cx)).into(),
        Kind::Turn(turn) => cx.new(|cx| crate::changes::Turn::new(session.into(), turn, cx)).into(),
        Kind::Browser(tab) => cx.new(|cx| Browser::new(project.into(), Some(session.into()), tab, window, cx)).into(),
        Kind::Terminal(shell) => {
            let cwd = store(cx).read(cx).session(session).and_then(|s| s.worktree.as_ref().map(|w| w.path.clone())).filter(|p| !p.is_empty());
            cx.new(|cx| Terminal::new(Spec { project: project.into(), shell, session: Some(session.into()), cwd, ..Default::default() }, window, cx)).into()
        }
    }
}

/// What stands beside a conversation, drawn by the thread itself.
struct Reading(Entity<ThreadView>);

impl Reading {
    fn new(thread: Entity<ThreadView>, cx: &mut Context<Self>) -> Self {
        let live = thread.read(cx).live.clone();
        cx.observe(&live, |_, _, cx| cx.notify()).detach();
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self(thread)
    }
}

impl Render for Reading {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.0.update(cx, |thread, cx| thread.details(window, cx))
    }
}

struct Panel {
    id: u64,
    kind: Kind,
    view: AnyView,
}

struct Pane {
    id: u64,
    panels: Vec<Panel>,
    active: usize,
    bounds: Rc<Cell<Bounds<Pixels>>>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum Saved {
    Pane { panels: Vec<Kind>, active: usize },
    Split { row: bool, ratio: f32, a: Box<Saved>, b: Box<Saved> },
}

const KEY: &str = "daedalus.thread-docks";
/// The same where there is room for one pane only. It is kept apart, so that a window made narrow for a while does
/// not cost a thread its splits.
const NARROW: &str = "daedalus.thread-docks.narrow";
/// When each thread's agent began in the browser it was last shown in on this device.
const SHOWN: &str = "daedalus.browser-shown";
/// The thread arranged longest ago goes when there are more than this.
const KEEP: usize = 100;

/// Each thread's by itself: one that cannot be read is not the end of the others.
fn arranged(key: &str) -> Vec<(String, Saved)> {
    load_json::<Vec<(String, serde_json::Value)>>(key).unwrap_or_default().into_iter().filter_map(|(id, saved)| Some((id, serde_json::from_value(saved).ok()?))).collect()
}

/// Whether this beginning of an agent's in a browser has not been shown on this device yet. It has been from now
/// on: a panel the reader closes after that stays closed, also when the thread is opened again.
fn unshown(session: &str, since: i64) -> bool {
    let mut all = load_json::<Vec<(String, i64)>>(SHOWN).unwrap_or_default();
    if all.iter().any(|(id, at)| id == session && *at == since) {
        return false;
    }
    all.retain(|(id, _)| id != session);
    all.push((session.into(), since));
    let extra = all.len().saturating_sub(KEEP);
    all.drain(..extra);
    save_json(SHOWN, &all);
    true
}

impl Saved {
    fn panes<'a>(&'a self, out: &mut Vec<(&'a [Kind], usize)>) {
        match self {
            Saved::Pane { panels, active } => out.push((panels, *active)),
            Saved::Split { a, b, .. } => {
                a.panes(out);
                b.panes(out);
            }
        }
    }

    /// With one workbench at most. A thread that had its files and its changes open has them in one
    /// panel now: where one of them was in front, else where the first was.
    fn joined(self) -> Self {
        let mut panes = Vec::new();
        self.panes(&mut panes);
        let ides: Vec<(usize, bool)> = panes.iter().flat_map(|(kinds, active)| kinds.iter().enumerate().map(move |(n, k)| (k, n == *active))).enumerate().filter(|(_, (k, _))| matches!(k, Kind::Ide(_))).map(|(n, (_, front))| (n, front)).collect();
        let Some(kept) = ides.iter().find(|(_, front)| *front).or(ides.first()).map(|(n, _)| *n) else { return self };
        let mut at = 0;
        self.keeping(kept, &mut at).unwrap_or(Saved::Pane { panels: Vec::new(), active: 0 })
    }

    fn keeping(self, kept: usize, at: &mut usize) -> Option<Self> {
        match self {
            Saved::Pane { panels, active } => {
                let first = *at;
                *at += panels.len();
                let stays: Vec<bool> = panels.iter().enumerate().map(|(n, k)| first + n == kept || !matches!(k, Kind::Ide(_))).collect();
                let active = stays.iter().take(active).filter(|s| **s).count();
                let panels: Vec<Kind> = panels.into_iter().zip(stays).filter(|(_, s)| *s).map(|(k, _)| k).collect();
                (!panels.is_empty()).then(|| Saved::Pane { active: active.min(panels.len() - 1), panels })
            }
            Saved::Split { row, ratio, a, b } => match (a.keeping(kept, at), b.keeping(kept, at)) {
                (Some(a), Some(b)) => Some(Saved::Split { row, ratio, a: Box::new(a), b: Box::new(b) }),
                (a, b) => a.or(b),
            },
        }
    }
}

#[derive(Clone)]
struct Carried {
    dock: EntityId,
    panel: u64,
    title: SharedString,
}
impl Render for Carried {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        ui::carried(&c).w(px(180.)).h(px(30.)).px(px(12.)).rounded(px(9.)).text_size(px(12.)).child(div().min_w_0().truncate().child(self.title.clone()))
    }
}

#[derive(Clone)]
struct Edge(EntityId, Vec<bool>);
impl Render for Edge {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        Empty
    }
}

pub struct ThreadDock {
    session: String,
    pub thread: Entity<ThreadView>,
    root: Node,
    panes: Vec<Pane>,
    focused: u64,
    /// The pane that fills the thread, while one does.
    filled: Option<u64>,
    next: u64,
    /// Where what is being dragged would go: a pane, and a side of it or its middle.
    mark: Option<(u64, Option<Side>)>,
    /// The reader's own switch for the details, as it last stood. Turning it is what counts.
    switch: (bool, bool),
    stacked: bool,
    /// The last time the server looked for a browser on this device, and where the agent was in one when this
    /// was last looked at.
    asked: Option<i64>,
    browser: Option<ThreadBrowser>,
    saving: Option<Task<()>>,
    /// How it was left, until the thread is known: its panels are about a project, and right after a
    /// reload nobody can say which.
    waiting: Option<Saved>,
    /// The panel that is on its way out, whose card is closing on it.
    leaving: Option<u64>,
    /// The panel that went from in front of others, drawn over them until it is out of sight.
    gone: Option<Gone>,
    /// The pointer is on the key in the corner.
    reached: bool,
    gliders: std::collections::HashMap<u64, motion::Glider>,
    keys: std::collections::HashMap<u64, Keys>,
}

/// Where the keyboard can be in a pane.
#[derive(Clone)]
struct Keys {
    /// On its capsule, which is one stop of the Tab key. The sign in front wears it.
    sign: FocusHandle,
    /// On what stands at the other end of that line.
    acts: FocusHandle,
    /// Nowhere yet, right before the first thing of what it shows.
    before: FocusHandle,
    /// The same right after the last.
    after: FocusHandle,
}

/// A panel that is closed already and is still seen going.
struct Gone {
    /// The pane it is drawn over, which is another one when its own went with it.
    pane: u64,
    moved: bool,
    panel: u64,
    view: AnyView,
    pulls: bool,
}

impl ThreadDock {
    pub fn new(session: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let thread = cx.new(|cx| ThreadView::new(session.clone(), window, cx));
        Self::over(session, thread, window, cx)
    }

    /// The panels round a page that is already at hand.
    pub(crate) fn over(session: String, thread: Entity<ThreadView>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let p = prefs::get(cx);
        let mut this = Self {
            session,
            thread: thread.clone(),
            root: Node::Pane(0),
            panes: Vec::new(),
            focused: 0,
            filled: None,
            next: 0,
            mark: None,
            switch: (p.details, p.details_sheet),
            stacked: false,
            asked: None,
            browser: None,
            saving: None,
            waiting: None,
            leaving: None,
            gone: None,
            reached: false,
            gliders: Default::default(),
            keys: Default::default(),
        };
        let kept = |key: &str| arranged(key).into_iter().find(|(id, _)| *id == this.session).map(|(_, s)| s);
        let saved = Self::tight(window).then(|| kept(NARROW)).flatten().or_else(|| kept(KEY));
        let untouched = saved.is_none();
        if this.project(cx).is_empty() {
            this.waiting = saved;
            this.restore(None, window, cx);
        } else {
            this.restore(saved, window, cx);
        }
        // For a reader who asked for it beside every thread. One they closed it in has been arranged.
        if untouched && this.switch.0 && platform::width(window) >= 720. {
            this.put(Kind::Details, window, cx);
        }
        this.focused = this.home().unwrap_or(0);
        this.settle(window, cx);
        panel::listen(cx);
        cx.observe_in(&store(cx), window, |this, _, window, cx| {
            if this.waiting.is_some() && !this.project(cx).is_empty() {
                let saved = this.waiting.take();
                this.restore(saved, window, cx);
            }
            let live = this.thread.read(cx).live.clone();
            this.heed(&live, window, cx);
            cx.notify();
        })
        .detach();
        let live = thread.read(cx).live.clone();
        cx.observe_in(&live, window, |this, live, window, cx| this.heed(&live, window, cx)).detach();
        this
    }

    /// Whether a thread has room for one pane only.
    fn tight(window: &Window) -> bool {
        // A page's first frame has no width yet, and folding is not undone.
        ui::narrow() && platform::width(window) < 720.
    }

    /// The agent is in a browser: bring it to the reader the first time, and keep a panel that is with it with it.
    fn heed(&mut self, live: &LiveHandle, window: &mut Window, cx: &mut Context<Self>) {
        let (asked, browser) = {
            let data = &live.read(cx).data;
            (data.browser_asked, data.browser.clone())
        };
        let auto = prefs::get(cx).browser_auto_open && store(cx).read(cx).has("browserMcp");
        let project = self.project(cx);
        // The row of the thread may arrive after what is said of it.
        if project.is_empty() {
            return;
        }
        if asked.is_some() && asked != self.asked {
            self.asked = asked;
            // The server waits a moment for this, and takes its own browser if nothing comes.
            if local::willing(cx)
                && let Ok(held) = local::open(&project, window, cx)
            {
                held.update(cx, |held, cx| held.ask(cx));
                if auto {
                    self.bring(Kind::Browser(None), window, cx);
                }
            }
        }
        if browser == self.browser {
            return;
        }
        let was = std::mem::replace(&mut self.browser, browser.clone());
        let Some(now) = browser else { return };
        // In an app on another computer there is nothing of it to be seen here.
        if now.on == "desktop" && !local::holds(&project, &now.tab_id, cx) {
            return;
        }
        if auto && unshown(&self.session, now.since) {
            return self.bring(Kind::Browser(Some(now.tab_id)), window, cx);
        }
        let open = self.panes.iter().flat_map(|p| &p.panels).filter_map(|p| p.view.clone().downcast::<Browser>().ok()).next();
        if let Some(panel) = open {
            panel.update(cx, |panel, cx| panel.follow(was.as_ref(), &now, window, cx));
        }
    }

    /// Open a panel the reader did not ask for. On a phone it would be over what is being read, so there it only
    /// comes up beside the conversation in the bar.
    fn bring(&mut self, kind: Kind, window: &mut Window, cx: &mut Context<Self>) {
        self.fold_for(window, cx);
        if !self.stacked {
            return self.open(kind, true, window, cx);
        }
        let held = self.find(|p| p.kind.same(&kind)).and_then(|(pane, at)| Some(self.pane(pane)?.panels[at].view.clone()));
        match (held, &kind) {
            (Some(view), Kind::Browser(Some(tab))) => {
                if let Ok(browser) = view.downcast::<Browser>() {
                    browser.update(cx, |b, cx| b.look_at(tab.clone(), window, cx));
                }
            }
            (Some(_), _) => {}
            (None, _) => {
                let panel = self.panel(kind, window, cx);
                let home = self.home();
                if let Some(pane) = home.and_then(|id| self.pane_mut(id)) {
                    pane.panels.push(panel);
                }
            }
        }
        self.settle(window, cx);
    }

    /// Lay it out as it was left. The transcript is always somewhere in it.
    fn restore(&mut self, saved: Option<Saved>, window: &mut Window, cx: &mut Context<Self>) {
        self.panes.clear();
        if let Some(saved) = saved {
            self.root = self.unpack(saved.joined(), window, cx);
        }
        if self.home().is_none() {
            let id = self.mint();
            let panel = self.panel(Kind::Transcript, window, cx);
            self.panes.push(Pane { id, panels: vec![panel], active: 0, bounds: Default::default() });
            self.root = if self.panes.len() == 1 { Node::Pane(id) } else { splits::beside(std::mem::replace(&mut self.root, Node::Pane(id)), id, Side::Left, 0.6) };
        }
        // A phone puts it all in one pane again as it draws.
        (self.focused, self.filled, self.stacked) = (self.home().unwrap_or(0), None, false);
        // Where one thing is seen at a time, that is the conversation.
        if Self::tight(window) && let Some((home, at)) = self.find(|p| p.kind == Kind::Transcript) && let Some(pane) = self.pane_mut(home) {
            pane.active = at;
        }
    }

    fn mint(&mut self) -> u64 {
        self.next += 1;
        self.next
    }

    fn project(&self, cx: &App) -> String {
        store(cx).read(cx).session(&self.session).map(|s| s.project_id.clone()).unwrap_or_default()
    }

    fn panel(&mut self, kind: Kind, window: &mut Window, cx: &mut Context<Self>) -> Panel {
        let id = self.mint();
        let project = self.project(cx);
        let view = page(&kind, &self.thread, &self.session, &project, window, cx);
        if let Ok(shell) = view.clone().downcast::<Terminal>() {
            cx.subscribe_in(&shell, window, move |this, _, event: &TerminalEvent, window, cx| match event {
                TerminalEvent::Made(shell) => {
                    if let Some(p) = this.panes.iter_mut().flat_map(|p| &mut p.panels).find(|p| p.id == id) {
                        p.kind = Kind::Terminal(Some(shell.clone()));
                    }
                    this.save(cx);
                }
                TerminalEvent::Finished => this.drop_panel(id, window, cx),
            })
            .detach();
        }
        Panel { id, kind, view }
    }

    fn unpack(&mut self, saved: Saved, window: &mut Window, cx: &mut Context<Self>) -> Node {
        match saved {
            Saved::Pane { panels, active } => {
                let id = self.mint();
                let panels: Vec<Panel> = panels.into_iter().map(|k| self.panel(k, window, cx)).collect();
                let active = active.min(panels.len().saturating_sub(1));
                self.panes.push(Pane { id, panels, active, bounds: Default::default() });
                Node::Pane(id)
            }
            Saved::Split { row, ratio, a, b } => {
                let a = Box::new(self.unpack(*a, window, cx));
                Node::Split { row, ratio: ratio.clamp(0.1, 0.9), a, b: Box::new(self.unpack(*b, window, cx)) }
            }
        }
    }

    fn pack(&self, node: &Node, cx: &App) -> Saved {
        match node {
            Node::Pane(id) => {
                let pane = self.panes.iter().find(|p| p.id == *id);
                let kind = |p: &Panel| match &p.kind {
                    Kind::Browser(_) => Kind::Browser(p.view.clone().downcast::<Browser>().ok().and_then(|b| b.read(cx).tab().map(str::to_string))),
                    // What it was asked for once is not asked for again.
                    Kind::Ide(_) => Kind::Ide(None),
                    kind => kind.clone(),
                };
                Saved::Pane { panels: pane.iter().flat_map(|p| &p.panels).map(kind).collect(), active: pane.map_or(0, |p| p.active) }
            }
            Node::Split { row, ratio, a, b } => Saved::Split { row: *row, ratio: *ratio, a: Box::new(self.pack(a, cx)), b: Box::new(self.pack(b, cx)) },
        }
    }

    /// How a thread is laid out is the reader's, so it is kept on this device. A draft is thrown away.
    fn save(&mut self, cx: &mut Context<Self>) {
        self.saving = Some(cx.spawn(async move |this, cx| {
            platform::sleep(400, cx).await;
            let _ = this.update(cx, |this, cx| {
                if this.waiting.is_some() || store(cx).read(cx).session(&this.session).is_none_or(|s| s.draft) {
                    return;
                }
                let key = if this.stacked { NARROW } else { KEY };
                let mut all = arranged(key);
                all.retain(|(id, _)| *id != this.session);
                all.push((this.session.clone(), this.pack(&this.root, cx)));
                let extra = all.len().saturating_sub(KEEP);
                all.drain(..extra);
                save_json(key, &all);
            });
        }));
    }

    fn settle(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.save(cx);
        cx.notify();
    }

    fn pane(&self, id: u64) -> Option<&Pane> {
        self.panes.iter().find(|p| p.id == id)
    }
    fn pane_mut(&mut self, id: u64) -> Option<&mut Pane> {
        self.panes.iter_mut().find(|p| p.id == id)
    }
    /// The pane the transcript is in.
    fn home(&self) -> Option<u64> {
        self.panes.iter().find(|p| p.panels.iter().any(|p| p.kind == Kind::Transcript)).map(|p| p.id)
    }

    fn find(&self, want: impl Fn(&Panel) -> bool) -> Option<(u64, usize)> {
        self.panes.iter().find_map(|p| Some((p.id, p.panels.iter().position(&want)?)))
    }

    fn show(&mut self, pane: u64, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.focused = pane;
        if self.filled.is_some_and(|f| f != pane) {
            self.filled = None;
        }
        if let Some(pane) = self.pane_mut(pane) {
            pane.active = index;
        }
        // Called back before it had gone.
        let front = self.pane(pane).and_then(|p| p.panels.get(index)).map(|p| p.id);
        self.leaving.take_if(|l| Some(*l) == front);
        self.settle(window, cx);
    }

    /// Show the one there is, or open one. A shell and a view of the browser can be asked for afresh.
    pub fn open(&mut self, kind: Kind, reuse: bool, window: &mut Window, cx: &mut Context<Self>) {
        let own = matches!(&kind, Kind::Terminal(_) | Kind::Browser(_));
        let held = if own && !reuse { None } else { self.find(|p| p.kind.same(&kind) && (!matches!(kind, Kind::Turn(_)) || p.kind == kind)) };
        let Some((pane, index)) = held else {
            self.put(kind, window, cx);
            return self.settle(window, cx);
        };
        let view = self.pane(pane).map(|p| p.panels[index].view.clone());
        match (&kind, view) {
            (Kind::Browser(Some(tab)), Some(view)) => {
                if let Ok(browser) = view.downcast::<Browser>() {
                    browser.update(cx, |b, cx| b.look_at(tab.clone(), window, cx));
                }
            }
            (Kind::Ide(Some(goal)), Some(view)) => {
                if let Ok(ide) = view.downcast::<Ide>() {
                    ide.update(cx, |ide, cx| ide.aim(goal.clone(), window, cx));
                }
            }
            _ => {}
        }
        self.show(pane, index, window, cx);
    }

    /// Whether a page of this kind is open here, for a link inside it that stays inside it.
    pub fn holds(&self, kind: &Kind) -> bool {
        self.find(|p| p.kind.same(kind)).is_some()
    }

    /// A shell somebody else started, or one that is to run something.
    pub fn open_shell(&mut self, spec: Spec, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.session.clone();
        let mut spec = Spec { session: Some(session.clone()), ..spec };
        if spec.shell.is_none() && spec.cwd.is_none() {
            spec.cwd = store(cx).read(cx).session(&session).and_then(|s| s.worktree.as_ref().map(|w| w.path.clone())).filter(|p| !p.is_empty());
        }
        let id = self.mint();
        let kind = Kind::Terminal(spec.shell.clone());
        let shell = cx.new(|cx| Terminal::new(spec, window, cx));
        cx.subscribe_in(&shell, window, move |this, _, event: &TerminalEvent, window, cx| match event {
            TerminalEvent::Made(shell) => {
                if let Some(p) = this.panes.iter_mut().flat_map(|p| &mut p.panels).find(|p| p.id == id) {
                    p.kind = Kind::Terminal(Some(shell.clone()));
                }
                this.save(cx);
            }
            TerminalEvent::Finished => this.drop_panel(id, window, cx),
        })
        .detach();
        self.place(Panel { id, kind, view: shell.into() }, window, cx);
        self.settle(window, cx);
    }

    fn put(&mut self, kind: Kind, window: &mut Window, cx: &mut Context<Self>) {
        let panel = self.panel(kind, window, cx);
        self.place(panel, window, cx);
    }

    /// Each kind goes to its own place, not to wherever the focus is. Once a place has a pane its kinds
    /// join it, and if that pane is moved the place has moved with it.
    fn place(&mut self, panel: Panel, window: &mut Window, cx: &mut Context<Self>) {
        // A pane that fills the thread hides the rest, and would hide this.
        self.filled = None;
        let Some(home) = self.home() else { return };
        let slot = panel.kind.slot();
        let wide = matches!(panel.kind, Kind::Ide(_));
        let beside: Vec<&Pane> = self.panes.iter().filter(|p| p.id != home).collect();
        let has = |p: &&&Pane, want: &dyn Fn(Slot) -> bool| p.panels.iter().any(|p| want(p.kind.slot()));
        let host = if self.stacked {
            Some(home)
        } else {
            let own = beside.iter().find(|p| has(p, &|s| s == slot));
            let shared = || beside.iter().filter(|p| slot != Slot::Below && has(p, &|s| s != Slot::Below)).max_by_key(|p| p.id == self.focused);
            own.or_else(shared).map(|p| p.id)
        };
        if let Some(host) = host {
            self.focused = host;
            if let Some(pane) = self.pane_mut(host) {
                pane.panels.push(panel);
                pane.active = pane.panels.len() - 1;
            }
            if wide && !self.stacked {
                self.widen(host);
            }
            return;
        }
        // The room there is, which nobody has measured before the first frame.
        let p = prefs::get(cx);
        let page = size(gpui_kit::px(platform::width(window)), window.viewport_size().height);
        let whole = size(page.width - gpui_kit::px(crate::project_rail::width(cx) + if p.sidebar_open { p.sidebar_width } else { 0. }), page.height - crate::tabs::strip_h(cx));
        let measured = self.pane(home).map(|p| p.bounds.get().size).filter(|s| s.width > gpui_kit::px(1.));
        let all = self.panes.iter().map(|p| p.bounds.get()).filter(|b| b.size.width > gpui_kit::px(1.)).reduce(|a, b| a.union(&b)).map_or(whole, |b| b.size);
        let room = measured.unwrap_or(whole);
        let part = |want: f32, of: Pixels| (1. - f32::from(px(want)) / f32::from(of).max(1.)).clamp(0.2, 0.85);
        let id = self.mint();
        match slot {
            Slot::Side => {
                self.root = splits::beside(std::mem::replace(&mut self.root, Node::Pane(id)), id, Side::Right, part(340., all.width));
            }
            Slot::Beside => {
                splits::split(&mut self.root, home, id, Side::Right, if wide { 0.3 } else { part(520., room.width).min(0.55) });
            }
            Slot::Below => {
                splits::split(&mut self.root, home, id, Side::Bottom, part(260., room.height));
            }
        }
        self.panes.push(Pane { id, panels: vec![panel], active: 0, bounds: Default::default() });
        self.focused = id;
    }

    /// Files and their changes want most of the thread's width.
    fn widen(&mut self, pane: u64) {
        let Some(path) = splits::path_to(&self.root, pane) else { return };
        if let Some(n) = (0..path.len()).find(|n| matches!(splits::at(&self.root, &path[..*n]), Node::Split { row: true, .. })) {
            splits::set_ratio(&mut self.root, &path[..n], if path[n] { 0.3 } else { 0.7 });
        }
    }

    /// Asked for by the reader, so a shell that is still running is asked about first.
    fn close(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let view = self.panes.iter().flat_map(|p| &p.panels).find(|p| p.id == id).map(|p| p.view.clone());
        let Some(view) = view else { return };
        let this = cx.entity().downgrade();
        crate::dock::before_closing(&view, window, cx, move |window, cx| {
            let _ = this.update(cx, |this, cx| this.drop_panel(id, window, cx));
        });
    }

    fn drop_panel(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let last = self.panes.len() > 1 && self.panes.iter().any(|p| p.panels.len() == 1 && p.panels[0].id == id);
        if last && !self.stacked && self.filled.is_none() && !motion::calm() && self.leaving != Some(id) {
            // The last one in its card closes the card, and is gone when that has.
            if let Some(old) = self.leaving.replace(id) {
                self.take(old);
                self.prune();
            }
            cx.spawn_in(window, async move |this, cx| {
                platform::sleep(ui::LEAVE, cx).await;
                let _ = this.update_in(cx, |this, window, cx| {
                    if this.leaving == Some(id) {
                        this.drop_panel(id, window, cx);
                    }
                });
            })
            .detach();
            return cx.notify();
        }
        let closed = self.leaving.take_if(|l| *l == id).is_some();
        let front = self.panes.iter().find(|p| p.panels.get(p.active).is_some_and(|p| p.id == id)).map(|p| p.id);
        let seen = front.filter(|p| !closed && self.filled.is_none_or(|f| f == *p));
        let Some(panel) = self.take(id) else { return };
        self.prune();
        if let Some(own) = seen {
            let moved = self.pane(own).is_none();
            if let Some(pane) = if moved { self.home() } else { Some(own) } {
                self.fade(Gone { pane, moved, panel: id, pulls: panel.kind.pulls(), view: panel.view }, cx);
            }
        }
        self.settle(window, cx);
    }

    /// Draw a panel a little longer than it is there, so that it is seen going.
    fn fade(&mut self, gone: Gone, cx: &mut Context<Self>) {
        if motion::calm() {
            return;
        }
        let id = gone.panel;
        self.gone = Some(gone);
        cx.spawn(async move |this, cx| {
            platform::sleep(ui::LEAVE, cx).await;
            let _ = this.update(cx, |this, cx| {
                if this.gone.take_if(|g| g.panel == id).is_some() {
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn take(&mut self, id: u64) -> Option<Panel> {
        let pane = self.panes.iter_mut().find(|p| p.panels.iter().any(|p| p.id == id))?;
        let at = pane.panels.iter().position(|p| p.id == id)?;
        let panel = pane.panels.remove(at);
        if at < pane.active || pane.active >= pane.panels.len() {
            pane.active = pane.active.saturating_sub(1);
        }
        Some(panel)
    }

    fn prune(&mut self) {
        let empty: Vec<u64> = self.panes.iter().filter(|p| p.panels.is_empty()).map(|p| p.id).collect();
        for id in empty {
            splits::remove(&mut self.root, id);
            self.panes.retain(|p| p.id != id);
            self.filled.take_if(|f| *f == id);
            if self.focused == id {
                self.focused = self.home().unwrap_or(0);
            }
        }
    }

    /// Let go over a pane: into it at a place among its tabs, or on a side of it.
    fn drop_on(&mut self, dragged: u64, pane: u64, side: Option<Side>, before: Option<usize>, window: &mut Window, cx: &mut Context<Self>) {
        self.mark = None;
        let alone = self.pane(pane).is_some_and(|p| p.panels.len() == 1 && p.panels[0].id == dragged);
        if alone {
            return cx.notify();
        }
        let from = self.pane(pane).and_then(|p| p.panels.iter().position(|p| p.id == dragged));
        let Some(panel) = self.take(dragged) else { return };
        match side.filter(|_| !self.stacked) {
            Some(side) => {
                let id = self.mint();
                splits::split(&mut self.root, pane, id, side, 0.5);
                self.panes.push(Pane { id, panels: vec![panel], active: 0, bounds: Default::default() });
                self.focused = id;
            }
            None => {
                if let Some(target) = self.pane_mut(pane) {
                    let end = target.panels.len();
                    let at = before.map_or(end, |b| if from.is_some_and(|f| f < b) { b - 1 } else { b }).min(end);
                    target.panels.insert(at, panel);
                    target.active = at;
                }
                self.focused = pane;
            }
        }
        self.filled = None;
        self.prune();
        self.settle(window, cx);
    }

    pub fn toggle_details(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match self.find(|p| p.kind == Kind::Details) {
            Some((pane, at)) if self.pane(pane).is_some_and(|p| p.active == at) => {
                if let Some(id) = self.pane(pane).map(|p| p.panels[at].id) {
                    self.drop_panel(id, window, cx);
                }
            }
            _ => self.open(Kind::Details, true, window, cx),
        }
    }

    /// From a panel that covers the conversation back to it. False when none does.
    #[cfg(any(target_family = "wasm", target_os = "android"))]
    pub fn back(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some((pane, index)) = self.find(|p| p.kind == Kind::Transcript).filter(|_| self.stacked) else { return false };
        if self.pane(pane).is_some_and(|p| p.active == index) {
            return false;
        }
        let gone = self.pane(pane).and_then(|p| p.panels.get(p.active)).map(|p| Gone { pane, moved: false, panel: p.id, view: p.view.clone(), pulls: p.kind.pulls() });
        if let Some(gone) = gone {
            self.fade(gone, cx);
        }
        self.show(pane, index, window, cx);
        true
    }

    /// Everything into the transcript's pane, for a window with no room for two.
    fn stack(&mut self, cx: &mut Context<Self>) {
        let Some(home) = self.home() else { return };
        let front = self.pane(self.focused).and_then(|p| p.panels.get(p.active)).map(|p| p.id);
        let mut order = Vec::new();
        splits::order(&self.root, &mut order);
        let mut rest: Vec<Panel> = Vec::new();
        for id in order.into_iter().filter(|id| *id != home) {
            if let Some(at) = self.panes.iter().position(|p| p.id == id) {
                rest.extend(self.panes.remove(at).panels);
            }
        }
        if let Some(pane) = self.pane_mut(home) {
            pane.panels.extend(rest);
            pane.active = pane.panels.iter().position(|p| Some(p.id) == front).unwrap_or(pane.active);
        }
        (self.root, self.focused, self.filled) = (Node::Pane(home), home, None);
        cx.notify();
    }

    // ---- the keyboard ----

    fn keys_of(&mut self, pane: u64, cx: &App) -> Keys {
        self.keys.entry(pane).or_insert_with(|| Keys { sign: cx.focus_handle().tab_stop(true), acts: cx.focus_handle(), before: cx.focus_handle(), after: cx.focus_handle() }).clone()
    }

    fn to_message(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.thread.update(cx, |thread, cx| thread.composer.update(cx, |composer, cx| composer.focus(window, cx)));
    }

    /// The keyboard goes to the capsule of this pane. A conversation that stands alone has none, and has it in its
    /// message.
    fn to_sign(&mut self, pane: Option<u64>, window: &mut Window, cx: &mut Context<Self>) {
        let signed = pane.filter(|id| self.pane(*id).is_some_and(|p| p.panels.iter().any(|p| p.kind != Kind::Transcript)));
        match signed {
            Some(pane) => {
                let keys = self.keys_of(pane, cx).sign;
                window.focus(&keys, cx);
            }
            None => self.to_message(window, cx),
        }
    }

    /// The keyboard goes into what a pane shows: a shell and a browser have it whole, anything else on the first
    /// thing in it. With nothing to press in there yet it stays on the sign.
    fn enter(&mut self, pane: u64, window: &mut Window, cx: &mut Context<Self>) {
        let Some((view, home)) = self.pane(pane).and_then(|p| p.panels.get(p.active)).map(|p| (p.view.clone(), p.kind == Kind::Transcript)) else { return };
        self.focused = pane;
        cx.notify();
        if home {
            return self.to_message(window, cx);
        }
        let shell = view.clone().downcast::<Terminal>().ok().map(|t| t.focus_handle(cx));
        if let Some(own) = shell.or_else(|| view.downcast::<Browser>().ok().map(|b| b.focus_handle(cx))) {
            return window.focus(&own, cx);
        }
        let keys = self.keys_of(pane, cx);
        crate::dock::first_between(&keys.before, &keys.after, window, cx);
        if keys.before.is_focused(window) {
            window.focus(&keys.sign, cx);
        }
    }

    /// The files of the thread, or what has changed in them, with the keyboard. Without a goal it is asked which file.
    fn to_files(&mut self, goal: Option<Goal>, window: &mut Window, cx: &mut Context<Self>) {
        self.open(Kind::Ide(goal.clone()), true, window, cx);
        let ide = self.find(|p| matches!(p.kind, Kind::Ide(_))).and_then(|(pane, at)| self.pane(pane)?.panels.get(at)?.view.clone().downcast::<Ide>().ok());
        if let Some(ide) = ide {
            ide.update(cx, |ide, cx| ide.reach(goal, window, cx));
        }
    }

    /// Close a panel by a key. The keyboard goes to what is left of its pane first, or it would go with it.
    fn close_by_key(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let left = self.panes.iter().find(|p| p.panels.iter().any(|p| p.id == id)).filter(|p| p.panels.iter().any(|p| p.id != id && p.kind != Kind::Transcript)).map(|p| p.id);
        self.to_sign(left, window, cx);
        self.close(id, window, cx);
    }

    /// A key on the sign in front: the arrows go along the capsule, and the rest is about the panel.
    fn on_sign(&mut self, pane: u64, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = e.keystroke.key.as_str();
        let Some(p) = self.pane(pane).filter(|p| !p.panels.is_empty() && !e.keystroke.modifiers.modified()) else { return };
        let (at, last) = (p.active, p.panels.len() - 1);
        let (id, closes) = (p.panels[at].id, p.panels[at].kind != Kind::Transcript);
        if let Some(to) = along(key, at, last) {
            self.show(pane, to, window, cx);
            return cx.stop_propagation();
        }
        match key {
            // Held down, they would go on in whatever comes next.
            "enter" | "space" | "down" | "delete" if e.is_held => {}
            "enter" | "space" | "down" => self.enter(pane, window, cx),
            "delete" if closes => self.close_by_key(id, window, cx),
            "escape" => self.to_message(window, cx),
            _ => return,
        }
        cx.stop_propagation();
    }

    /// The keys for a divider, while the keyboard is in a panel beside the conversation. In the conversation they are
    /// those of the window's own panes.
    fn push(&mut self, pane: u64, side: Side, window: &mut Window, cx: &mut Context<Self>) {
        if self.stacked || self.filled.is_some() || self.home() == Some(pane) || !splits::nudge(&mut self.root, pane, side, 0.04) {
            return cx.propagate();
        }
        self.settle(window, cx);
    }

    // ---- drawing ----

    /// One panel in its card's capsule: a sign, and beside it the name of the one in front.
    fn tab(&self, pane: &Pane, index: usize, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let panel = &pane.panels[index];
        let (id, pane_id) = (panel.id, pane.id);
        let said = panel::said(&panel.view, cx);
        let title: SharedString = said.title.clone().unwrap_or_else(|| panel.kind.title().into());
        let front = index == pane.active;
        let lit = front && self.focused == pane_id;
        let tone = if front { c.foreground } else { c.muted_fg };
        let mark = if panel.kind == Kind::Transcript {
            let shared = store(cx);
            let s = shared.read(cx);
            let agent = s.session(&self.session).and_then(|x| s.agent(&x.agent_id)).map(|a| a.icon.clone()).unwrap_or("app".into());
            ui::agent_mark(&agent, 15., tone)
        } else {
            icon(panel.kind.glyph(), 15., if lit { c.primary } else { tone }).into_any_element()
        };
        let closes = panel.kind != Kind::Transcript;
        let running = matches!(said.status, Some((panel::Tone::Running, _)));
        let own = cx.entity_id();
        let drag = Carried { dock: own, panel: id, title: title.clone() };
        let tip = match &said.status {
            Some((_, label)) => format!("{title}\n{label}"),
            None => title.to_string(),
        };
        let name = if running { ui::shimmer(("panel-name", id), title.clone(), tone).into_any_element() } else { div().truncate().child(title.clone()).into_any_element() };
        let glider = self.gliders.get(&pane_id).cloned().unwrap_or_default();
        let mark = motion::shared(("panel-mark", id), pane_id, mark).within(1.);
        let keys = self.keys.get(&pane_id).filter(|_| front).map(|k| k.sign.clone());
        let (this, ring) = (cx.entity().downgrade(), ui::ring_in(c));
        panel::sign(("panel", id).into(), mark, &title, name, front, &glider, c, window, cx)
            .tooltip(ui::tip_of(tip))
            .when_some(keys, |d, keys| {
                d.track_focus(&keys)
                    .focus_visible(move |s| s.shadow(ring))
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_key_down(cx.listener(move |this, e: &KeyDownEvent, window, cx| this.on_sign(pane_id, e, window, cx)))
            })
            .context(move |menu, _, cx| moves(menu, &this, id, cx))
            .on_click(cx.listener(move |this, _, window, cx| this.show(pane_id, index, window, cx)))
            .when(closes, |d| d.on_mouse_down(MouseButton::Middle, cx.listener(move |this, _, window, cx| this.close(id, window, cx))))
            .when(!self.stacked, |d| {
                let tint = c.tint;
                d.on_drag(drag, |drag, _, _, cx| cx.new(|_| drag.clone()))
                    .can_drop(move |any, _, _| any.downcast_ref::<Carried>().is_some_and(|d| d.dock == own))
                    .drag_over::<Carried>(move |s, _, _, _| s.bg(tint.opacity(0.18)))
                    .on_drop(cx.listener(move |this, drag: &Carried, window, cx| this.drop_on(drag.panel, pane_id, None, Some(index), window, cx)))
            })
            .children(panel::dot(&said.status, c).map(|dot| div().pl(px(5.)).child(dot)))
            .into_any_element()
    }

    /// A phone's page has one pane, with every panel in it.
    fn fold_for(&mut self, window: &Window, cx: &mut Context<Self>) {
        let narrow = Self::tight(window);
        if narrow && !self.stacked {
            self.stack(cx);
        }
        self.stacked = narrow;
    }

    /// The panels of a phone's thread, for the bar at the top of the screen. None while the
    /// conversation stands alone, or where the panes have their own.
    pub fn phone_capsule(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Option<(AnyElement, f32)> {
        // The bar is drawn before the page is, so the panes are folded here if they are not yet.
        self.fold_for(window, cx);
        let id = self.panes.first().filter(|_| self.stacked)?.id;
        self.gliders.entry(id).or_default();
        let keys = self.keys_of(id, cx);
        let c = colors(cx);
        let pane = self.pane(id)?;
        if pane.panels.len() == 1 && pane.panels[0].kind == Kind::Transcript {
            return None;
        }
        // It gets out of the way of what is being read, and only the conversation is read under it.
        let tucked = pane.panels.get(pane.active).is_some_and(|p| p.kind == Kind::Transcript) && self.thread.read(cx).tucked.get();
        let there = motion::follow(("switcher", id), if tucked { 0. } else { 1. }, motion::QUICK, window, cx).clamp(0., 1.);
        // Gone, so that nothing unseen is pressed.
        if there < 0.01 {
            return None;
        }
        let pane = self.pane(id)?;
        let tabs: Vec<AnyElement> = (0..pane.panels.len()).map(|n| self.tab(pane, n, &c, window, cx)).collect();
        let glider = self.gliders.get(&id).cloned().unwrap_or_default();
        let shown = pane.panels.get(pane.active).filter(|p| p.kind != Kind::Transcript).map(|p| p.id);
        Some(
            row()
                .min_w_0()
                .gap(px(2.))
                .child(panel::capsule(("panels", id).into(), true, &glider, &c).children(tabs))
                .children(shown.map(|panel| {
                    row().flex_shrink_0().track_focus(&keys.acts).child(key(("panel-close", id), i!("x"), "Close this panel").dim(Dim::Xs).on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                        if matches!(e, ClickEvent::Keyboard(_)) { this.close_by_key(panel, window, cx) } else { this.close(panel, window, cx) }
                    })))
                }))
                .into_any_element(),
        )
        .map(|capsule| (capsule, there))
    }

    /// Whether there is more than one pane to see, as a number that takes its time.
    fn beside(&self, window: &mut Window, cx: &mut Context<Self>) -> f32 {
        let own = cx.entity_id();
        let leaving = self.leaving.is_some() && self.panes.len() == 2;
        let on = !self.stacked && self.panes.len() > 1 && self.filled.is_none() && !leaving;
        motion::follow(SharedString::from(format!("beside-{own}")), if on { 1. } else { 0. }, motion::MORPH, window, cx).clamp(0., 1.)
    }

    /// Whether panes are cards or meet at a line, which is the page's own setting.
    fn carded(&self, window: &mut Window, cx: &mut Context<Self>) -> f32 {
        let (own, on) = (cx.entity_id(), prefs::get(cx).floating);
        motion::follow(SharedString::from(format!("carded-{own}")), if on { 1. } else { 0. }, motion::MORPH, window, cx).clamp(0., 1.)
    }

    /// How far the panes stand apart as cards.
    fn apart(&self, window: &mut Window, cx: &mut Context<Self>) -> f32 {
        self.beside(window, cx) * self.carded(window, cx)
    }

    fn ground(c: &Colors) -> Hsla {
        ui::blend(c.background, c.foreground, if c.dark { 0.035 } else { 0.045 })
    }

    /// What a panel shows. It rises into its card as it comes to the front, unless it is `still`.
    fn face(&self, id: u64, view: AnyView, still: bool, pulls: bool, cx: &App) -> AnyElement {
        let page = div().relative().size_full().child(view.cached(StyleRefinement::default().size_full()));
        let page = if still { page.into_any_element() } else { ui::enter(("panel-in", id), 300, page).into_any_element() };
        if pulls { refresh::pulled(("panel-pull", id), page).thread(self.thread.read(cx).live.clone()).into_any_element() } else { page }
    }

    fn draw(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let apart = self.apart(window, cx);
        self.gliders.entry(id).or_default();
        let keys = self.keys_of(id, cx);
        let acts = keys.acts.contains_focused(window, cx);
        let Some(pane) = self.pane(id) else { return Empty.into_any_element() };
        // The thread is not a tab until there is something to tell it from.
        let bare = pane.panels.len() == 1 && pane.panels[0].kind == Kind::Transcript;
        // A phone has its capsule in the bar at the top of the screen.
        let strip = (!bare && !self.stacked).then(|| {
            let tabs: Vec<AnyElement> = (0..pane.panels.len()).map(|n| self.tab(pane, n, &c, window, cx)).collect();
            let glider = self.gliders.get(&id).cloned().unwrap_or_default();
            let lit = self.focused == id;
            let active = pane.active;
            let shown = pane.panels.get(active).map(|p| (p.id, p.kind != Kind::Transcript));
            let filled = self.filled == Some(id);
            let fills = self.filled.is_some() || self.panes.len() > 1;
            row()
                .w_full()
                .h(px(44.))
                .px(px(8.))
                .gap(px(6.))
                .flex_shrink_0()
                .group("panel-head")
                .child(
                    panel::capsule(("panels", id).into(), lit, &glider, &c)
                        .children(tabs),
                )
                .child(div().flex_1())
                .child(
                    row()
                        .track_focus(&keys.acts)
                        .gap(px(2.))
                        .opacity(if lit || acts { 1. } else { ui::resting() })
                        .group_hover("panel-head", |s| s.opacity(1.))
                        .when(fills, |d| {
                            d.child(key(("panel-fill", id), if filled { i!("minimize-2") } else { i!("maximize-2") }, if filled { "Restore the panels" } else { "Fill the thread" }).dim(Dim::Xs).on_click(cx.listener(move |this, _, window, cx| {
                                this.filled = if this.filled.is_some() { None } else { Some(id) };
                                this.show(id, active, window, cx);
                            })))
                        })
                        .children(shown.filter(|s| s.1).map(|(panel, _)| key(("panel-close", id), i!("x"), "Close this panel").dim(Dim::Xs).on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                            if matches!(e, ClickEvent::Keyboard(_)) { this.close_by_key(panel, window, cx) } else { this.close(panel, window, cx) }
                        })))),
                )
        });
        let front = pane.panels.get(pane.active);
        let view = front.map(|p| p.view.clone());
        let shown = front.map_or(0, |p| p.id);
        let transcript = front.is_some_and(|p| p.kind == Kind::Transcript);
        let pulls = front.is_some_and(|p| p.kind.pulls());
        // The last one in its card fades while the card closes on it.
        let part = if transcript { 1. } else { ui::left(("panel-out", shown), self.leaving == Some(shown), window, cx) };
        let gone = self.gone.as_ref().filter(|g| g.pane == id && g.panel != shown).map(|g| {
            let part = ui::left(("panel-gone", g.panel), true, window, cx);
            // The strip over it went at once, and the conversation is back in the whole of the pane.
            let cover = panel::cover(self.thread.entity_id(), cx);
            let top = match () {
                _ if self.stacked => cover,
                _ if bare => px(44.) + cover,
                _ => Pixels::ZERO,
            };
            let page = div().size_full().bg(c.background).child(self.face(g.panel, g.view.clone(), g.moved, g.pulls, cx));
            div().absolute().left_0().right_0().bottom_0().top(top).occlude().child(ui::leave(part, page))
        });
        let measured = pane.bounds.clone();
        let own = cx.entity_id();
        let mark = self.mark.filter(|(p, _)| *p == id && cx.has_active_drag()).map(|(_, side)| side);
        let body = div()
            .id(("body", id))
            .relative()
            .flex_1()
            .min_h_0()
            .w_full()
            .overflow_hidden()
            .child(div().absolute().size_0().track_focus(&keys.before))
            .when_some(view, |d, v| {
                // The conversation is always just there.
                let page = self.face(shown, v, transcript, pulls, cx);
                d.child(if transcript { page } else { ui::leave(part, page).into_any_element() })
            })
            .child(div().absolute().size_0().track_focus(&keys.after))
            // A phone has them in the menu at the top of the screen.
            .when(transcript && !self.stacked, |d| d.child(div().absolute().top(px(8.) + self.thread.read(cx).cover).right(px(10.)).child(self.launcher(&c, window, cx))))
            .children(gone)
            .on_drag_move(cx.listener(move |this, e: &DragMoveEvent<Carried>, _, cx| {
                if e.drag(cx).dock != own {
                    return;
                }
                let over = e.bounds.contains(&e.event.position).then(|| (id, side_at(e.bounds, e.event.position)));
                let held = this.mark.filter(|(p, _)| *p != id);
                let next = over.or(held);
                if next != this.mark {
                    this.mark = next;
                    cx.notify();
                }
            }))
            .can_drop(move |any, _, _| any.downcast_ref::<Carried>().is_some_and(|d| d.dock == own))
            .on_drop(cx.listener(move |this, drag: &Carried, window, cx| {
                let side = this.mark.filter(|(p, _)| *p == id).and_then(|(_, side)| side);
                this.drop_on(drag.panel, id, side, None, window, cx)
            }))
            .when_some(mark, |d, side| d.child(div().absolute().inset_0().p(px(6.)).child(div().relative().size_full().child(crate::dock::landing(side, &c)))));
        let frame = panel::frame(Self::ground(&c), apart, &c);
        col()
            .debug_selector(|| format!("pane-{id}"))
            .size_full()
            .relative()
            .rounded(px(panel::ROUND * apart))
            .bg(c.background)
            .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| {
                if std::mem::replace(&mut this.focused, id) != id {
                    cx.notify();
                }
            }))
            .on_action(cx.listener(move |this, _: &keys::PushLeft, window, cx| this.push(id, Side::Left, window, cx)))
            .on_action(cx.listener(move |this, _: &keys::PushRight, window, cx| this.push(id, Side::Right, window, cx)))
            .on_action(cx.listener(move |this, _: &keys::PushUp, window, cx| this.push(id, Side::Top, window, cx)))
            .on_action(cx.listener(move |this, _: &keys::PushDown, window, cx| this.push(id, Side::Bottom, window, cx)))
            .child(canvas(move |bounds, _, _| measured.set(bounds), |_, _, _, _| {}).absolute().inset_0())
            .children(strip)
            .child(body)
            .children(frame)
            .into_any_element()
    }

    fn node(&mut self, path: Vec<bool>, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let (across, ratio) = match splits::at(&self.root, &path) {
            Node::Pane(id) => {
                let id = *id;
                return self.draw(id, window, cx);
            }
            Node::Split { row, ratio, .. } => (*row, *ratio),
        };
        let c = colors(cx);
        let feel = if cx.has_active_drag() { motion::AT_ONCE } else { motion::MORPH };
        // A card that is closing gives its room to what it stands beside.
        let goes = |node: &Node| matches!(node, Node::Pane(id) if self.leaving.is_some_and(|l| self.pane(*id).is_some_and(|p| p.panels.len() == 1 && p.panels[0].id == l)));
        let ratio = match splits::at(&self.root, &path) {
            Node::Split { b, .. } if goes(b) => 1.,
            Node::Split { a, .. } if goes(a) => 0.,
            _ => ratio,
        };
        let own = cx.entity_id();
        let ratio = motion::arrive(ElementId::Name(format!("inner-{own}-{path:?}").into()), 1., ratio, feel, window, cx).clamp(0.0, 1.);
        let (beside, carded) = (self.beside(window, cx), self.carded(window, cx));
        let air = beside * (panel::SEAM + (panel::AIR - panel::SEAM) * carded);
        let (mut left, mut right) = (path.clone(), path.clone());
        left.push(false);
        right.push(true);
        let a = self.node(left, window, cx);
        let b = self.node(right, window, cx);
        let (moved, evened) = (path.clone(), path.clone());
        let grip = panel::grip(ElementId::Name(format!("edge-{path:?}").into()), across, air, beside * (1. - carded), &c)
            .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                if e.click_count() == 2 {
                    splits::set_ratio(&mut this.root, &evened, 0.5);
                    this.settle(window, cx);
                }
            }))
            .on_drag(Edge(own, path.clone()), |drag, _, _, cx| cx.new(|_| drag.clone()));
        div()
            .id(ElementId::Name(format!("split-{path:?}").into()))
            .size_full()
            .flex()
            .map(|d| if across { d.flex_row() } else { d.flex_col() })
            .on_drag_move(cx.listener(move |this, e: &DragMoveEvent<Edge>, _, cx| {
                if e.drag(cx).0 != own || e.drag(cx).1 != moved {
                    return;
                }
                let (at, b) = (e.event.position, e.bounds);
                let ratio = if across { (at.x - b.left()) / b.size.width } else { (at.y - b.top()) / b.size.height };
                splits::set_ratio(&mut this.root, &moved, ratio.clamp(0.1, 0.9));
                this.save(cx);
                cx.notify();
            }))
            .child(div().min_w_0().min_h_0().flex_shrink_1().map(|d| if across { d.w(relative(ratio)).h_full() } else { d.h(relative(ratio)).w_full() }).child(a))
            .child(grip)
            .child(div().relative().flex_1().min_w_0().min_h_0().overflow_hidden().child(b))
            .into_any_element()
    }

    /// The key in the corner. The pointer on it unfolds everything that can stand beside the
    /// conversation, and what is open already is lit.
    fn launcher(&self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let own = cx.entity_id();
        let (trace, browser) = (store(cx).read(cx).has("modelCalls"), crate::browser::available(cx));
        let kinds: Vec<(Kind, &'static str)> = [
            Some((Kind::Ide(None), "IDE")),
            Some((Kind::Details, "Details")),
            trace.then_some((Kind::Trace, "Trace")),
            browser.then_some((Kind::Browser(None), "Browser")),
            Some((Kind::Terminal(None), "Terminal")),
        ]
        .into_iter()
        .flatten()
        .collect();
        let grown = motion::follow(SharedString::from(format!("launcher-{own}")), if self.reached { 1. } else { 0. }, motion::MORPH, window, cx).clamp(0., 1.1);
        let count = kinds.len();
        let keys: Vec<AnyElement> = kinds
            .into_iter()
            .enumerate()
            .map(|(n, (kind, name))| {
                let held = self.find(|p| p.kind.same(&kind));
                let on = held.is_some();
                // The nearest to the key comes out first.
                let late = (count - 1 - n) as f32 * 0.07;
                let seen = ((grown - late) / (1. - late).max(0.1)).clamp(0., 1.);
                let glyph = kind.glyph();
                div()
                    .opacity(seen)
                    // Out of sight until the pointer comes. The key beside them has them all in its menu.
                    .child(key(SharedString::from(format!("launch-{name}")), glyph, if on { format!("Close {name}") } else { format!("Open {name}") }).dim(Dim::Sm).tint(if on { c.primary } else { c.muted_fg }).when(on, |k| k.bg(c.primary.opacity(0.12))).skip().on_click(cx.listener(move |this, _, window, cx| {
                        match this.find(|p| p.kind.same(&kind)) {
                            Some((pane, at)) if this.pane(pane).is_some_and(|p| p.active == at) => {
                                if let Some(id) = this.pane(pane).map(|p| p.panels[at].id) {
                                    this.close(id, window, cx);
                                }
                            }
                            _ => this.open(kind.clone(), true, window, cx),
                        }
                    })))
                    .into_any_element()
            })
            .collect();
        let wide = count as f32 * 30. * grown;
        row()
            .id("launcher")
            .occlude()
            .h(px(34.))
            .p(px(2.))
            .rounded(px(17.))
            .bg(c.card.opacity(0.92 + 0.08 * grown.min(1.)))
            .shadow(if grown > 0.3 { ui::shadow_card(c) } else { Vec::new() })
            .on_hover(cx.listener(|this, on: &bool, _, cx| {
                this.reached = *on;
                cx.notify();
            }))
            .child(div().overflow_hidden().w(px(wide)).h(px(30.)).flex().justify_end().child(row().flex_shrink_0().children(keys)))
            .child(self.menu(cx))
            .into_any_element()
    }

    /// The one door to the thread's panels, since the transcript wears no strip.
    fn menu(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let this = cx.entity().downgrade();
        key("open-panel", i!("panel-right"), "Panels of this thread").look(Look::Ghost).menu_from(From::TopRight, move |menu, _, cx| panels(menu, &this, cx))
    }
}

/// Where an arrow leads along a capsule, round from one end to the other.
fn along(key: &str, at: usize, last: usize) -> Option<usize> {
    Some(match key {
        "left" => at.checked_sub(1).unwrap_or(last),
        "right" => if at >= last { 0 } else { at + 1 },
        "home" => 0,
        "end" => last,
        _ => return None,
    })
}

/// A line that does something to a panel. Taken by a key, it leaves the keyboard on the panel's sign, wherever that
/// stands then.
fn does(this: &WeakEntity<ThreadDock>, id: u64, label: impl Into<SharedString>, glyph: Glyph, f: impl Fn(&mut ThreadDock, &mut Window, &mut Context<ThreadDock>) + 'static) -> Item {
    let this = this.clone();
    Item::new(label).glyph(glyph).on_click(move |_, window, cx| {
        let typed = window.last_input_was_keyboard();
        let _ = this.update(cx, |this, cx| f(this, window, cx));
        if typed {
            let this = this.clone();
            // The menu gives the keyboard back to where the panel stood.
            window.defer(cx, move |window, cx| {
                let _ = this.update(cx, |this, cx| {
                    let pane = this.find(|p| p.id == id).map(|(pane, _)| pane);
                    this.to_sign(pane, window, cx);
                });
            });
        }
    })
}

/// What a sign can be dragged to, as the lines of its menu.
fn moves(menu: Menu, this: &WeakEntity<ThreadDock>, id: u64, cx: &mut App) -> Menu {
    let Some(dock) = this.upgrade() else { return menu };
    let dock = dock.read(cx);
    let Some((own, at)) = dock.find(|p| p.id == id) else { return menu };
    let Some(pane) = dock.pane(own) else { return menu };
    let (count, home) = (pane.panels.len(), pane.panels[at].kind == Kind::Transcript);
    let mut menu = menu;
    if at > 0 {
        menu = menu.item(does(this, id, "Move left", i!("arrow-left"), move |t, window, cx| t.drop_on(id, own, None, Some(at - 1), window, cx)));
    }
    if at + 1 < count {
        menu = menu.item(does(this, id, "Move right", i!("arrow-right"), move |t, window, cx| t.drop_on(id, own, None, Some(at + 2), window, cx)));
    }
    if !dock.stacked {
        // Beside the conversation, or, for that itself, beside what it shares a pane with.
        let beside = if home { Some(own).filter(|_| count > 1) } else { dock.home() };
        if let Some(beside) = beside {
            menu = menu.separator();
            let sides = if home { ["Split to the left", "Split to the right", "Split above", "Split below"] } else { ["Left of the thread", "Right of the thread", "Above the thread", "Below the thread"] };
            let ways = [(Side::Left, i!("panel-left")), (Side::Right, i!("panel-right")), (Side::Top, i!("panel-top")), (Side::Bottom, i!("panel-bottom"))];
            for (label, (side, glyph)) in sides.into_iter().zip(ways) {
                menu = menu.item(does(this, id, label, glyph, move |t, window, cx| t.drop_on(id, beside, Some(side), None, window, cx)));
            }
        }
        for other in dock.panes.iter().filter(|p| p.id != own) {
            let Some(front) = other.panels.get(other.active) else { continue };
            let to = other.id;
            menu = menu.item(does(this, id, format!("Join {}", front.kind.title()), i!("layers"), move |t, window, cx| t.drop_on(id, to, None, None, window, cx)));
        }
        if dock.panes.len() > 1 {
            let filled = dock.filled == Some(own);
            let (label, glyph) = if filled { ("Restore the panels", i!("minimize-2")) } else { ("Fill the thread", i!("maximize-2")) };
            menu = menu.separator().item(does(this, id, label, glyph, move |t, window, cx| {
                t.filled = Some(own).filter(|_| !filled);
                t.show(own, at, window, cx);
            }));
            if !filled {
                menu = menu.item(does(this, id, "Make the panels even", i!("columns-2"), move |t, window, cx| {
                    splits::even_around(&mut t.root, own);
                    t.settle(window, cx);
                }));
            }
        }
    }
    if home {
        return menu;
    }
    let this = this.clone();
    menu.separator().item(Item::new("Close").glyph(i!("x")).on_click(move |_, window, cx| {
        let (this, typed) = (this.clone(), window.last_input_was_keyboard());
        window.defer(cx, move |window, cx| {
            let _ = this.update(cx, |t, cx| if typed { t.close_by_key(id, window, cx) } else { t.close(id, window, cx) });
        });
    }))
}

/// Everything that can stand beside a conversation, as the lines of a menu.
pub(crate) fn panels(menu: crate::float::Menu, this: &WeakEntity<ThreadDock>, cx: &mut App) -> crate::float::Menu {
    let trace = store(cx).read(cx).has("modelCalls");
    let browser = crate::browser::available(cx);
    let item = |label: &'static str, glyph: Glyph, kind: Kind, reuse: bool| {
        let this = this.clone();
        Item::new(label).glyph(glyph).on_click(move |_, window, cx| {
            let _ = this.update(cx, |this, cx| this.open(kind.clone(), reuse, window, cx));
        })
    };
    menu.item(item("IDE", i!("code"), Kind::Ide(None), true))
        .item(item("Details", i!("info"), Kind::Details, true).keys(&keys::spoken("details", cx)))
        .when(trace, |m| m.item(item("Trace", i!("activity"), Kind::Trace, true)))
        .separator()
        .when(browser, |m| m.item(item("Browser", i!("globe"), Kind::Browser(None), true)))
        .item(item("New terminal", i!("square-terminal"), Kind::Terminal(None), false))
}

impl Render for ThreadDock {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.fold_for(window, cx);
        let p = prefs::get(cx);
        let switch = (p.details, p.details_sheet);
        // The key and the composer's own button turn a switch that is every thread's. This is the one
        // that is being read.
        if std::mem::replace(&mut self.switch, switch) != switch && store(cx).read(cx).looking_at.as_deref() == Some(&self.session) {
            let this = cx.entity().downgrade();
            window.defer(cx, move |window, cx| {
                let _ = this.update(cx, |this, cx| this.toggle_details(window, cx));
            });
        }
        if !cx.has_active_drag() {
            self.mark = None;
        }
        // A conversation on its own goes on under the strip of tabs. Cards and their capsules stand below it.
        let cover = panel::cover(cx.entity_id(), cx);
        let alone = self.filled.or(if self.panes.len() == 1 { self.panes.first().map(|p| p.id) } else { None }).and_then(|id| self.pane(id)).is_some_and(|p| {
            // On a phone the conversation goes on under the bar whatever else is open beside it.
            (self.stacked || p.panels.len() == 1) && p.panels.get(p.active).is_some_and(|p| p.kind == Kind::Transcript)
        });
        let under = if alone { cover } else { Pixels::ZERO };
        panel::set_cover(self.thread.entity_id(), under, cx);
        let body = match self.filled.filter(|f| self.pane(*f).is_some()) {
            Some(pane) => self.draw(pane, window, cx),
            None => self.node(Vec::new(), window, cx),
        };
        let c = colors(cx);
        let apart = self.apart(window, cx);
        div().size_full().p(px(panel::AIR * apart)).pt(px(panel::AIR * apart) + cover - under).bg(ui::blend(c.background, Self::ground(&c), apart))
            // In the workbench itself they are its own.
            .on_action(cx.listener(|this, _: &keys::GoToFile, window, cx| this.to_files(None, window, cx)))
            .on_action(cx.listener(|this, _: &keys::ShowExplorer, window, cx| this.to_files(Some(Goal::Files), window, cx)))
            .on_action(cx.listener(|this, _: &keys::ShowSourceControl, window, cx| this.to_files(Some(Goal::Changes), window, cx)))
            .child(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn an_arrangement_is_written_and_read_back() {
        let saved = Saved::Split {
            row: true,
            ratio: 0.7,
            a: Box::new(Saved::Pane { panels: vec![Kind::Transcript], active: 0 }),
            b: Box::new(Saved::Pane { panels: vec![Kind::Details, Kind::Browser(Some("T1".into())), Kind::Terminal(None), Kind::Turn("x".into())], active: 1 }),
        };
        let text = serde_json::to_string(&saved).unwrap();
        let Saved::Split { b, .. } = serde_json::from_str::<Saved>(&text).unwrap() else { panic!("not a split") };
        let Saved::Pane { panels, active } = *b else { panic!("not a pane") };
        assert_eq!((panels.len(), active, &panels[1]), (4, 1, &Kind::Browser(Some("T1".into()))));
    }

    #[test]
    fn every_kind_has_a_place_and_a_shell_shares_with_nothing() {
        assert!(Kind::Terminal(None).slot() == Slot::Below);
        assert!([Kind::Details, Kind::Trace].iter().all(|k| k.slot() == Slot::Side));
        assert!(Kind::Browser(None).same(&Kind::Browser(Some("a".into()))));
        assert!(Kind::Ide(None).same(&Kind::Ide(Some(Goal::Changes))));
    }

    fn read(saved: serde_json::Value) -> Saved {
        serde_json::from_value::<Saved>(saved).unwrap().joined()
    }

    fn kinds(saved: &Saved) -> Vec<(Vec<Kind>, usize)> {
        let mut out = Vec::new();
        saved.panes(&mut out);
        out.into_iter().map(|(k, active)| (k.to_vec(), active)).collect()
    }

    /// As it was written when the files and the changes were a panel each.
    #[test]
    fn an_older_arrangement_opens_with_one_workbench() {
        use serde_json::json;
        let pane = |kinds: serde_json::Value, active: usize| json!({"panels": kinds, "active": active});
        let split = |a: serde_json::Value, b: serde_json::Value| json!({"row": true, "ratio": 0.6, "a": a, "b": b});
        let (home, changes, files, details) = (json!({"kind": "transcript"}), json!({"kind": "changes"}), json!({"kind": "files", "at": "src/a.rs"}), json!({"kind": "details"}));

        let one = read(split(pane(json!([home]), 0), pane(json!([{"kind": "files", "at": null}]), 0)));
        assert_eq!(kinds(&one)[1], (vec![Kind::Ide(Some(Goal::Files))], 0));

        // Side by side: the first stays, and the pane of the other closes on it.
        let two = read(split(split(pane(json!([home]), 0), pane(json!([files]), 0)), pane(json!([changes]), 0)));
        assert_eq!(kinds(&two), [(vec![Kind::Transcript], 0), (vec![Kind::Ide(Some(Goal::Files))], 0)]);

        // Behind one another: the one in front, and what stood beside them is still there.
        let tabs = read(split(pane(json!([home]), 0), pane(json!([files, details, changes]), 2)));
        assert_eq!(kinds(&tabs)[1], (vec![Kind::Details, Kind::Ide(Some(Goal::Changes))], 1));

        let plain = read(split(pane(json!([home]), 0), pane(json!([details]), 0)));
        assert_eq!(kinds(&plain).len(), 2);
    }

    #[test]
    fn the_arrows_go_round_a_capsule() {
        assert_eq!(["left", "right", "home", "end", "up"].map(|key| along(key, 0, 2)), [Some(2), Some(1), Some(0), Some(2), None]);
        assert_eq!((along("right", 2, 2), along("left", 0, 0)), (Some(0), Some(0)));
    }

    /// What the menu of a sign does is what dragging it did.
    #[gpui_kit::test]
    fn a_panel_is_moved_and_sized_without_a_pointer(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| ThreadDock::new("panel-keys".into(), window, cx));
        view.update_in(cx, |view, window, cx| {
            view.stacked = false;
            view.open(Kind::Details, true, window, cx);
            view.open(Kind::Trace, true, window, cx);
            let (pane, at) = view.find(|p| p.kind == Kind::Trace).unwrap();
            assert_eq!(at, 1);
            let id = view.pane(pane).unwrap().panels[at].id;
            // One place along, and back.
            view.drop_on(id, pane, None, Some(0), window, cx);
            assert_eq!(view.find(|p| p.id == id), Some((pane, 0)));
            view.drop_on(id, pane, None, Some(2), window, cx);
            assert_eq!(view.find(|p| p.id == id), Some((pane, 1)));
            // Under the conversation, in a pane of its own.
            let home = view.home().unwrap();
            view.drop_on(id, home, Some(Side::Bottom), None, window, cx);
            let own = view.find(|p| p.id == id).unwrap().0;
            assert_eq!(splits::neighbour(&view.root, home, Side::Bottom), Some(own));
            // Its divider goes up, and those of the conversation are not its to move.
            let ratio = |view: &ThreadDock| {
                let path = splits::path_to(&view.root, own).unwrap();
                let Node::Split { ratio, .. } = splits::at(&view.root, &path[..path.len() - 1]) else { panic!("it stands alone") };
                *ratio
            };
            let before = ratio(view);
            view.push(own, Side::Top, window, cx);
            assert!(ratio(view) < before);
            let now = ratio(view);
            view.push(home, Side::Top, window, cx);
            assert_eq!(ratio(view), now);
            // Closed, the keyboard is with what is left.
            view.close_by_key(id, window, cx);
            let own = view.thread.read(cx).composer.read(cx).input.focus_handle(cx);
            assert!(own.is_focused(window));
        });
    }

    #[gpui_kit::test]
    fn a_closed_panel_is_seen_going_and_can_be_called_back(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| ThreadDock::new("panel-goes".into(), window, cx));
        view.update_in(cx, |view, window, cx| {
            view.stacked = false;
            let at = |view: &ThreadDock, kind: Kind| view.find(|p| p.kind == kind).map(|(pane, n)| (pane, view.pane(pane).unwrap().panels[n].id));
            view.open(Kind::Details, true, window, cx);
            view.open(Kind::Trace, true, window, cx);
            let (pane, trace) = at(view, Kind::Trace).unwrap();
            view.drop_panel(trace, window, cx);
            assert!(at(view, Kind::Trace).is_none());
            assert_eq!(view.gone.as_ref().map(|g| (g.pane, g.panel, g.moved)), Some((pane, trace, false)));

            // The last one in its card stays until the card has closed.
            let (_, details) = at(view, Kind::Details).unwrap();
            view.drop_panel(details, window, cx);
            assert_eq!(view.leaving, Some(details));
            view.open(Kind::Details, true, window, cx);
            assert_eq!((view.leaving, at(view, Kind::Details).map(|d| d.1)), (None, Some(details)));

            // One that filled the thread takes its pane with it, and goes over the conversation.
            view.filled = at(view, Kind::Details).map(|d| d.0);
            view.drop_panel(details, window, cx);
            assert_eq!(view.gone.as_ref().map(|g| (Some(g.pane), g.panel, g.moved)), Some((view.home(), details, true)));
        });
    }

    /// An agent's panel comes up once on a device, whenever that device first hears of it, and then goes along with
    /// the agent. On a phone the conversation stays in front of it.
    #[gpui_kit::test]
    fn an_agents_browser_is_brought_once(cx: &mut gpui_kit::TestAppContext) {
        use serde_json::json;
        // What was shown is kept on the device, so another run is not to know this one's.
        let id = format!("in-browser-{}", uuid::Uuid::new_v4());
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx).update(cx, |store, _| {
                store.features.insert("browserMcp".into());
                store.sessions.push(crate::wire::Session { id: id.clone(), project_id: "p".into(), draft: true, ..Default::default() });
            });
        });
        let (view, cx) = cx.add_window_view(|window, cx| ThreadDock::new(id.clone(), window, cx));
        let told = |tab: &str, since: i64| json!({"ev": "browser_tab", "browser": {"sessionId": id, "tabId": tab, "on": "server", "since": since}});
        let panel = |view: &ThreadDock| view.find(|p| matches!(p.kind, Kind::Browser(_)));
        view.update_in(cx, |view, window, cx| {
            let live = view.thread.read(cx).live.clone();
            let tell = |event: serde_json::Value, view: &mut ThreadDock, window: &mut Window, cx: &mut Context<ThreadDock>| {
                live.update(cx, |live, _| live.data.event(&event, 1, false));
                view.heed(&live, window, cx);
            };
            view.stacked = false;
            // What a device hears that was not there when the agent began.
            tell(json!({"ev": "caught_up", "cursor": 1, "browser": told("T1", 5)["browser"]}), view, window, cx);
            let (pane, at) = panel(view).expect("it was not brought");
            let id = view.pane(pane).unwrap().panels[at].id;
            view.drop_panel(id, window, cx);
            view.leaving = None;
            view.panes.iter_mut().for_each(|p| p.panels.retain(|p| p.id != id));
            tell(told("T2", 5), view, window, cx);
            assert!(panel(view).is_none(), "one that was closed came back");
            // In another browser it has begun anew.
            tell(told("T1", 9), view, window, cx);
            assert!(panel(view).is_some());
            // Where it is in no browser any more, the panel is the reader's to close.
            tell(json!({"ev": "browser_tab", "browser": null}), view, window, cx);
            assert!(panel(view).is_some());
        });
    }

    /// Flush runs the panes to the edges of the thread, and Card puts air round each.
    #[gpui_kit::test]
    fn panes_are_cards_only_where_the_page_is_one(cx: &mut gpui_kit::TestAppContext) {
        for (floating, edge, between) in [(false, 0., panel::SEAM), (true, panel::AIR, panel::AIR)] {
            cx.update(|cx| {
                gpui_kit::init(cx);
                prefs::pretend(prefs::Prefs { floating, ..Default::default() }, cx);
                crate::theme::apply(None, cx);
                crate::store::init(cx);
            });
            let (view, cx) = cx.add_window_view(|window, cx| ThreadDock::new(format!("panes-{floating}"), window, cx));
            view.update_in(cx, |view, window, cx| {
                if view.panes.len() < 2 {
                    view.open(Kind::Details, true, window, cx);
                }
            });
            for _ in 0..120 {
                crate::instant::pass(16);
                view.update(cx, |_, cx| cx.notify());
                cx.run_until_parked();
            }
            let ids: Vec<u64> = view.update(cx, |view, _| view.panes.iter().map(|p| p.id).collect());
            assert_eq!(ids.len(), 2);
            let mut panes: Vec<_> = ids.iter().map(|id| cx.debug_bounds(format!("pane-{id}").leak()).expect("the pane is not drawn")).collect();
            panes.sort_by(|a, b| a.left().partial_cmp(&b.left()).unwrap());
            assert_eq!((panes[0].left(), panes[0].top()), (px(edge), px(edge)));
            assert_eq!(panes[1].left() - panes[0].right(), px(between));
        }
    }
}
