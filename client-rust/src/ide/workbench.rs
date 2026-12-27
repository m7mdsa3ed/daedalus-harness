//! What the files panel has more of beside a thread, where it is the thread's whole workbench, laid out
//! as VS Code is: a bar of signs at the edge for the files, the search and the source control, which
//! take turns in the column beside it; the open files and changes as tabs over an editor; the history
//! and the branches in a panel under that; and a line at the bottom for the branch and the caret.
//!
//! A file is opened to be written in. One press only looks at it: its tab is in italics and the next
//! one looked at takes its place, until it is pressed twice or written in.
//!
//! All of it is about the thread's own checkout. The source control in it is the same one that fills
//! a page of its own; here it is drawn in parts, and says what was picked.

use super::{
    compare::Compare,
    files::{BOTH, Files, Seat, held},
    nav::{folder, inside, moved, name, outside},
    panes::Pane,
    parts::{copy, grip, slid, stop, toolbar},
    preview::{Kind, kind, title},
    scm::{Place, Scm, ScmEvent},
    state::{look, set_look},
    tree::{Shape, Tree, TreeEvent},
};
use crate::{
    float::{self, Item, Menu},
    i,
    keys,
    net::encode,
    pages::{failed, fetch},
    platform::load_json,
    store::store,
    theme::{Colors, MONO, colors, px, scale},
    ui::{self, Dim, Glyph, Look, button, col, icon, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde::{Deserialize, Serialize};
use std::{collections::{BTreeSet, HashMap}, rc::Rc};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tab {
    File(String),
    Change(Place),
}

impl Tab {
    pub fn file(&self) -> Option<&String> {
        if let Tab::File(path) = self { Some(path) } else { None }
    }
    pub fn path(&self) -> String {
        match self {
            Tab::File(path) => path.clone(),
            Tab::Change(place) => place.path(),
        }
    }
    /// One tab for a file's change, whether or not it is staged by now.
    pub fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Tab::Change(a), Tab::Change(b)) => a.same(b),
            _ => self == other,
        }
    }
    /// Which change it is, in a word.
    pub fn kind(&self) -> Option<String> {
        match self {
            Tab::File(_) => None,
            Tab::Change(Place::Working { .. }) => Some("diff".into()),
            Tab::Change(Place::Commit { hash, .. }) => Some(hash.chars().take(7).collect()),
        }
    }
}

/// What stands in the column at the left.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Half {
    Files,
    Search,
    Changes,
}

/// What a workbench is asked to show.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Goal {
    File(String),
    Files,
    Changes,
}

/// How it was left. `root` is the checkout the paths were in: a thread is given its own with its first
/// message, and what was open goes there with it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Saved {
    root: String,
    tabs: Vec<Tab>,
    front: Option<Tab>,
    /// The tab that is only being looked at.
    peeked: Option<Tab>,
    side: Half,
    drawer: Option<Pane>,
    tall: f32,
}

impl Default for Saved {
    fn default() -> Self {
        Self { root: String::new(), tabs: Vec::new(), front: None, peeked: None, side: Half::Files, drawer: None, tall: 220. }
    }
}

/// How the files panel was left before it was a workbench.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Before {
    tabs: Vec<String>,
    file: Option<String>,
}

impl Saved {
    fn read(place: &str, before: &str) -> Self {
        load_json(place).unwrap_or_else(|| load_json::<Before>(before).map(Self::from).unwrap_or_default())
    }

    /// The same files, in this checkout. A change that is not committed is one of the checkout it was
    /// made in, and stays behind.
    fn moved_to(mut self, root: &str) -> Self {
        if self.root != root {
            let from = std::mem::replace(&mut self.root, root.into());
            let go = |tab: Tab| match tab {
                Tab::File(path) => Some(Tab::File(moved(&path, &from, root))),
                Tab::Change(_) => None,
            };
            self.tabs = self.tabs.into_iter().filter_map(go).collect();
            self.front = self.front.and_then(go);
            self.peeked = self.peeked.and_then(go);
        }
        self
    }
}

impl From<Before> for Saved {
    fn from(before: Before) -> Self {
        Self { tabs: before.tabs.into_iter().map(Tab::File).collect(), front: before.file.map(Tab::File), ..Self::default() }
    }
}

/// Which part of the source control is drawn.
#[derive(Clone, Debug, PartialEq)]
enum Show {
    Column,
    Drawer(Pane),
    Diff(Option<Place>),
}

/// One part of the source control as a view of its own, so that it is drawn when what it shows
/// changed, and not when something beside it did.
struct Part {
    scm: Entity<Scm>,
    show: Show,
}

impl Part {
    fn new(scm: &Entity<Scm>, show: Show, cx: &mut App) -> Entity<Self> {
        cx.new(|cx| {
            cx.observe(scm, |_, _, cx| cx.notify()).detach();
            Self { scm: scm.clone(), show }
        })
    }

    fn drawn(part: &Entity<Self>, show: Show, cx: &mut App) -> AnyElement {
        if part.read(cx).show == show {
            return held(part);
        }
        // Said while the page is drawn, which is too late for what was drawn before to be given up.
        part.update(cx, |part, _| part.show = show);
        part.clone().into_any_element()
    }
}

impl Render for Part {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let body = self.scm.update(cx, |scm, cx| match &self.show {
            Show::Column => scm.column(&c, window, cx).into_any_element(),
            Show::Drawer(pane) => scm.drawer(*pane, &c, window, cx),
            Show::Diff(Some(place)) => scm.diff_at(place, &c, window, cx),
            Show::Diff(None) => Empty.into_any_element(),
        });
        div().size_full().child(body)
    }
}

pub struct Desk {
    scm: Entity<Scm>,
    left: Entity<Part>,
    under: Entity<Part>,
    diff: Entity<Part>,
    search: Entity<Tree>,
    side: Half,
    drawer: Option<Pane>,
    tall: f32,
    pub(super) peeked: Option<Tab>,
    /// The files that are shown as what they make and not as they are written.
    pub(super) drawn: BTreeSet<String>,
    /// The changes that are open as whole files, side by side.
    whole: HashMap<Place, Entity<Compare>>,
    /// The menu of files is open.
    pub(super) finding: bool,
    focus: FocusHandle,
}

impl Desk {
    pub(super) fn saved(&self, files: &Files) -> Saved {
        Saved { root: files.root.clone(), tabs: files.tabs.clone(), front: files.front.clone(), peeked: self.peeked.clone(), side: self.side, drawer: self.drawer, tall: self.tall }
    }
}

/// Whether there is something to draw from this text.
fn drawable(path: &str) -> bool {
    matches!(kind(path), Kind::Markdown | Kind::Html | Kind::Csv)
}

/// What was typed to find a file, and the line after a colon.
fn aimed(typed: &str) -> (&str, Option<usize>) {
    let typed = typed.trim();
    typed.rsplit_once(':').and_then(|(words, line)| Some((words, Some(line.parse().ok()?)))).unwrap_or((typed.trim_end_matches(':'), None))
}

/// The line over the drawer, in the hand.
#[derive(Clone)]
struct Lift;
impl Render for Lift {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        Empty
    }
}

/// What a key does, and the keys that do the same now.
fn said(label: &str, id: &str, cx: &App) -> String {
    let keys = keys::spoken(id, cx);
    if keys.is_empty() { label.into() } else { format!("{label}\n{}", ui::chord(&keys)) }
}

const TALL: std::ops::RangeInclusive<f32> = 120. ..=640.;

impl Files {
    /// Beside a thread, about the checkout it works in.
    pub fn beside(thread: &str, project: String, checkout: Option<String>, goal: Option<Goal>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let root = checkout.clone().unwrap_or_default();
        let mut this = Self::empty(project.clone(), root.clone(), Seat::Beside(thread.into()), window, cx);
        let saved = Saved::read(&this.place(), &format!("daedalus.ide.open.{project}.{thread}")).moved_to(&root);
        this.tree.update(cx, |t, cx| t.only(Shape::Explorer, window, cx));
        let search = cx.new(|cx| {
            let mut tree = Tree::new(project.clone(), root, window, cx);
            tree.only(Shape::Search, window, cx);
            tree
        });
        cx.subscribe_in(&search, window, |this, _, event: &TreeEvent, window, cx| {
            if let TreeEvent::Open(path, line) = event {
                this.open(path.clone(), *line, window, cx);
            }
        })
        .detach();
        let scm = cx.new(|cx| Scm::for_desk(project, checkout, window, cx));
        cx.observe(&scm, |_, _, cx| cx.notify()).detach();
        cx.subscribe_in(&scm, window, |this, scm, event: &ScmEvent, window, cx| match event {
            ScmEvent::Open(place) => {
                if let Some(desk) = &mut this.desk {
                    desk.whole.remove(place);
                }
                this.peek(Tab::Change(place.clone()), window, cx);
            }
            ScmEvent::Whole(place) => {
                let whole = scm.update(cx, |s, cx| s.whole(place, cx));
                if let Some((desk, whole)) = this.desk.as_mut().zip(whole) {
                    desk.whole.insert(place.clone(), whole);
                }
                this.peek(Tab::Change(place.clone()), window, cx);
            }
            ScmEvent::Commit => {
                if let Some(desk) = &mut this.desk {
                    // Found from its branch, it is the history that shows where it is.
                    desk.drawer = desk.drawer.map(|_| Pane::History);
                }
                this.reveal(Half::Changes, window, cx);
            }
        })
        .detach();
        this.tabs = saved.tabs;
        this.desk = Some(Desk {
            left: Part::new(&scm, Show::Column, cx),
            under: Part::new(&scm, Show::Drawer(Pane::History), cx),
            diff: Part::new(&scm, Show::Diff(None), cx),
            scm,
            search,
            side: saved.side,
            drawer: saved.drawer.filter(|p| matches!(p, Pane::History | Pane::Locations)),
            tall: saved.tall.clamp(*TALL.start(), *TALL.end()),
            peeked: saved.peeked,
            drawn: BTreeSet::new(),
            whole: HashMap::new(),
            finding: false,
            focus: cx.focus_handle(),
        });
        this.point(saved.front, window, cx);
        if let Some(goal) = goal {
            this.aim(goal, window, cx);
        }
        this
    }

    pub fn aim(&mut self, goal: Goal, window: &mut Window, cx: &mut Context<Self>) {
        match goal {
            Goal::File(path) => self.open(path, None, window, cx),
            Goal::Files => self.reveal(Half::Files, window, cx),
            Goal::Changes => self.reveal(Half::Changes, window, cx),
        }
    }

    /// Too narrow for the column and a file at once: they are two screens.
    fn one_screen(&self) -> bool {
        let room = self.room.width();
        if room == 0. { ui::narrow() } else { room < BOTH }
    }

    /// Bring this to the left.
    fn reveal(&mut self, half: Half, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(desk) = &mut self.desk {
            desk.side = half;
            if half == Half::Search {
                desk.search.update(cx, |t, cx| t.ask(window, cx));
            }
        }
        set_look(cx, |l| l.explorer = true);
        if self.one_screen() {
            return self.point(None, window, cx);
        }
        self.keep();
        cx.notify();
    }

    /// Asked for from outside, by a key.
    pub(super) fn reach(&mut self, goal: Option<Goal>, window: &mut Window, cx: &mut Context<Self>) {
        match goal {
            Some(Goal::Files) => self.go_to(Half::Files, window, cx),
            Some(Goal::Changes) => self.go_to(Half::Changes, window, cx),
            Some(file) => self.aim(file, window, cx),
            None => self.find(window, cx),
        }
    }

    /// The same for a shortcut, which takes the keyboard there.
    fn go_to(&mut self, half: Half, window: &mut Window, cx: &mut Context<Self>) {
        // It asks for a word by itself.
        self.reveal(half, window, cx);
        let Some((scm, focus)) = self.desk.as_ref().map(|d| (d.scm.clone(), d.focus.clone())) else { return };
        match half {
            Half::Files => self.tree.update(cx, |t, cx| t.take_focus(window, cx)),
            Half::Changes if !scm.update(cx, |s, cx| s.take_focus(window, cx)) => focus.focus(window, cx),
            _ => {}
        }
    }

    /// Its sign was pressed: the one that stands there already goes away.
    fn press(&mut self, half: Half, window: &mut Window, cx: &mut Context<Self>) {
        if !self.one_screen() && look(cx).explorer && self.desk.as_ref().is_some_and(|d| d.side == half) {
            set_look(cx, |l| l.explorer = false);
            return cx.notify();
        }
        self.reveal(half, window, cx);
    }

    // ---- the tabs ----

    /// Look at this, in the place of what was last only looked at.
    pub(super) fn peek(&mut self, tab: Tab, window: &mut Window, cx: &mut Context<Self>) {
        let old = self.desk.as_mut().and_then(|d| d.peeked.take());
        let held = self.tabs.iter().any(|t| t.same(&tab));
        let next = if self.desk.is_none() {
            None
        } else if held {
            // It may be staged by now, and is the same tab.
            old.map(|o| if o.same(&tab) { tab.clone() } else { o })
        } else {
            if let Some(old) = old.filter(|o| !self.dirty(o, cx))
                && let Some(at) = self.tabs.iter().position(|t| *t == old)
            {
                self.put_away(&old);
                self.tabs[at] = tab.clone();
            }
            Some(tab.clone())
        };
        if let Some(desk) = &mut self.desk {
            desk.peeked = next;
        }
        self.point(Some(tab), window, cx);
    }

    /// It is no longer only looked at.
    pub(super) fn stay(&mut self, tab: &Tab, cx: &mut Context<Self>) {
        if let Some(desk) = &mut self.desk
            && desk.peeked.take_if(|p| p.same(tab)).is_some()
        {
            self.keep();
            cx.notify();
        }
    }

    /// What is held for a tab goes with it.
    pub(super) fn put_away(&mut self, tab: &Tab) {
        match tab {
            Tab::File(path) => {
                self.editors.remove(path);
                if let Some(desk) = &mut self.desk {
                    desk.drawn.remove(path);
                }
            }
            Tab::Change(place) => {
                if let Some(desk) = &mut self.desk {
                    desk.whole.remove(place);
                }
            }
        }
    }

    /// The text in front is there to be written in, unless it is wanted drawn.
    pub(super) fn write_in(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(desk) = &mut self.desk else { return };
        let tabs = &self.tabs;
        desk.peeked.take_if(|p| !tabs.contains(p));
        let Some(path) = self.front.as_ref().and_then(Tab::file).cloned() else { return };
        if kind(&path).bytes() || outside(&path) || desk.drawn.contains(&path) || self.editors.contains_key(&path) {
            return;
        }
        let line = self.last_line.take().filter(|(p, _)| *p == path).map(|(_, line)| line);
        let editor = self.editor(&path, line, window, cx);
        self.editors.insert(path, editor);
    }

    /// Open it with the caret in it.
    fn write(&mut self, path: String, line: Option<usize>, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(desk) = &mut self.desk {
            desk.drawn.remove(&path);
        }
        self.open(path.clone(), line, window, cx);
        if let Some(editor) = self.editors.get(&path).cloned() {
            editor.update(cx, |e, cx| e.focus(window, cx));
        }
    }

    /// The lists light what is in front.
    pub(super) fn follow(&self, cx: &mut Context<Self>) {
        let Some(desk) = &self.desk else { return };
        desk.scm.update(cx, |scm, cx| match &self.front {
            Some(Tab::File(path)) => scm.light(path, cx),
            Some(Tab::Change(place)) => scm.follow(Some(place), cx),
            None => scm.follow(None, cx),
        });
    }

    pub(super) fn settle(&self, cx: &mut Context<Self>) {
        let Some(desk) = &self.desk else { return };
        desk.scm.update(cx, |scm, cx| scm.ready(cx));
        let marks = desk.scm.read(cx).marks(cx);
        let was = self.tree.read(cx).marks.clone();
        if !Rc::ptr_eq(&was, &marks) {
            let tree = self.tree.entity_id();
            let other = *was != *marks;
            self.tree.update(cx, |tree, _| tree.marks = marks);
            if other {
                // The page is being drawn, so the tree is told once that is done.
                cx.defer(move |cx| cx.notify(tree));
            }
        }
    }

    pub(super) fn has_file(&self, place: &Place, cx: &App) -> bool {
        self.desk.as_ref().is_some_and(|d| d.scm.read(cx).there(place, cx))
    }

    // ---- finding a file ----

    fn find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let this = cx.entity().downgrade();
        // The menu tells this panel that it opened, so it waits until this is done.
        window.defer(cx, move |window, cx| {
            let page = window.viewport_size();
            let from = Bounds::centered_at(point(page.width / 2., page.height * 0.14), size(px(460.), px(34.)));
            float::menu(from, float::From::TopLeft, 10., Rc::new(move |menu, _, _| Self::finder(&this, menu)), window, cx);
        });
    }

    fn finder(this: &WeakEntity<Self>, menu: Menu) -> Menu {
        let turn = |this: WeakEntity<Self>, on: bool| {
            move |_: &mut Window, cx: &mut App| {
                let _ = this.update(cx, |this, _| {
                    if let Some(desk) = &mut this.desk {
                        desk.finding = on;
                    }
                });
            }
        };
        let own = this.clone();
        menu.width(460.).search("Go to file, or file:line").on_open(turn(this.clone(), true)).on_close(turn(this.clone(), false)).answers(move |menu, typed, _, cx| {
            let Ok((project, root, open)) = own.read_with(cx, |t, _| (t.project.clone(), t.root.clone(), t.tabs.iter().filter_map(Tab::file).cloned().collect::<Vec<_>>())) else { return menu };
            let (words, line) = aimed(typed);
            let file = |path: &str| {
                let (own, go) = (own.clone(), path.to_string());
                Item::new(name(path).to_string()).known_as(path.to_string()).detail(folder(inside(path, &root)).to_string()).glyph(i!("file")).on_click(move |_, window, cx| {
                    let _ = own.update(cx, |this, cx| this.write(go.clone(), line, window, cx));
                })
            };
            if words.is_empty() {
                let menu = if open.is_empty() { menu.note(None, "Type part of a name or a path.") } else { menu.section("Open") };
                return open.iter().rev().fold(menu, |menu, path| menu.item(file(path)));
            }
            if !root.is_empty() && !store(cx).read(cx).has("folderScope") {
                return menu.note(None, "This server is too old to search a thread's own checkout.");
            }
            let under = if root.is_empty() { String::new() } else { format!("&under={}", encode(&root)) };
            let route = format!("/api/projects/{project}/files/search?q={}&limit=40{under}", encode(words));
            let Some(found) = fetch(&route, cx) else {
                return if failed(&route, cx).is_some() { menu.note(None, "The files could not be searched.") } else { menu.item(Item::new("Files").waiting()) };
            };
            let paths: Vec<&str> = found["entries"].as_array().into_iter().flatten().filter(|e| e["type"] != "dir").filter_map(|e| e["path"].as_str()).collect();
            if paths.is_empty() { menu.note(None, "No file is named like that.") } else { paths.into_iter().fold(menu, |menu, path| menu.item(file(path))) }
        })
    }

    // ---- drawing ----

    /// The workbench round its two halves.
    pub(super) fn bench(&self, page: AnyElement, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(desk) = &self.desk else { return page };
        col()
            .id("ide")
            .size_full()
            .track_focus(&desk.focus)
            // In here these keys are what they are in an editor.
            .on_action(cx.listener(|this, _: &keys::FilterThreads, window, cx| this.reveal(Half::Search, window, cx)))
            .on_action(cx.listener(|this, _: &keys::ToggleSidebar, window, cx| {
                if this.one_screen() {
                    return this.point(None, window, cx);
                }
                set_look(cx, |l| l.explorer = !l.explorer);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &keys::CloseTab, window, cx| match this.front.clone() {
                Some(tab) => this.close(tab, window, cx),
                None => cx.propagate(),
            }))
            .on_action(cx.listener(|this, _: &keys::GoToFile, window, cx| this.find(window, cx)))
            .on_action(cx.listener(|this, _: &keys::ShowExplorer, window, cx| this.go_to(Half::Files, window, cx)))
            .on_action(cx.listener(|this, _: &keys::ShowSourceControl, window, cx| this.go_to(Half::Changes, window, cx)))
            .child(row().items_stretch().flex_1().min_h_0().w_full().child(self.signs(c, cx)).child(div().flex_1().min_w_0().h_full().child(page)))
            .child(self.status(c, window, cx))
            .into_any_element()
    }

    /// The bar at the edge.
    fn signs(&self, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let Some(desk) = &self.desk else { return div().into_any_element() };
        let shown = if self.one_screen() { self.front.is_none() } else { look(cx).explorer };
        let count = desk.scm.read(cx).counts(cx).total;
        let signs: [(Half, Glyph, &str, &str); 3] = [(Half::Files, i!("folder-tree"), "Explorer", "explorer"), (Half::Search, i!("search"), "Search in files", "filter"), (Half::Changes, i!("git-branch"), "Source Control", "source-control")];
        let signs = signs.map(|(half, glyph, label, id)| {
            let on = shown && desk.side == half;
            let badge = (half == Half::Changes && count > 0).then(|| if count > 99 { "99+".to_string() } else { count.to_string() });
            div()
                .relative()
                .flex()
                .justify_center()
                .w_full()
                .py(px(3.))
                .when(on, |d| d.child(div().absolute().left_0().top(px(5.)).bottom(px(5.)).w(px(2.)).bg(c.primary)))
                .child(key(label, glyph, said(label, id, cx)).dim(Dim::Md).tint(if on { c.foreground } else { c.muted_fg }).on_click(cx.listener(move |this, _, window, cx| this.press(half, window, cx))))
                .children(badge.map(|n| div().absolute().right(px(2.)).bottom(px(1.)).px(px(4.)).rounded_full().bg(c.primary).text_color(c.primary_fg).text_size(px(9.)).line_height(px(13.)).font_weight(FontWeight::MEDIUM).child(n)))
        });
        col()
            .flex_shrink_0()
            .w(px(44.))
            .h_full()
            .py(px(4.))
            .border_r_1()
            .border_color(c.border)
            .bg(c.muted.opacity(0.3))
            .children(signs)
            .child(div().flex_1())
            .child(div().flex().justify_center().w_full().child(key("go-to-file", i!("scan-search"), said("Go to file", "go-to-file", cx)).dim(Dim::Md).on_click(cx.listener(|this, _, window, cx| this.find(window, cx)))))
            .into_any_element()
    }

    /// The line at the bottom: where the branch stands, and where the caret does.
    fn status(&self, c: &Colors, _: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(desk) = &self.desk else { return div().into_any_element() };
        let scm = desk.scm.read(cx);
        let (head, trouble) = (scm.head_line(cx), scm.trouble());
        let file = self.front.as_ref().and_then(Tab::file);
        let caret = file.and_then(|path| self.editors.get(path)).and_then(|e| e.read(cx).caret(cx));
        let small = |b: ui::Button| b.look(Look::Ghost).dim(Dim::Xs).h(px(20.)).text_size(px(11.5));
        let word = |words: String| div().flex_shrink_0().px(px(6.)).child(words);
        let line = row().flex_shrink_0().w_full().h(px(24.)).px(px(4.)).gap(px(2.)).border_t_1().border_color(c.border).bg(c.muted.opacity(0.3)).text_size(px(11.5)).text_color(c.muted_fg);
        let line = match head {
            Some((branch, ahead, behind, standing, unborn)) => {
                let own = desk.scm.downgrade();
                let words = [(behind, '\u{2193}'), (ahead, '\u{2191}')].iter().filter(|(n, _)| *n > 0).map(|(n, a)| format!("{n}{a}")).collect::<Vec<_>>().join(" ");
                line.child(small(button("ide-branch", branch).glyph(i!("git-branch"))).max_w(px(200.)).flex_shrink_1().tip(standing.clone()).menu_from(float::From::BottomLeft, move |menu, _, _| Scm::branch_menu(&own, menu, unborn)))
                    .when(!words.is_empty(), |d| d.child(small(button("ide-sync", words)).tip(standing).on_click(cx.listener(|this, _, window, cx| this.reveal(Half::Changes, window, cx)))))
            }
            None => line,
        };
        line.when_some(trouble, |d, words| d.child(small(button("ide-trouble", "Git refused").glyph(i!("triangle-alert"))).tint(c.destructive).tip(words).on_click(cx.listener(|this, _, window, cx| this.reveal(Half::Changes, window, cx)))))
            .child(div().flex_1())
            .children(caret.map(|(line, column)| word(format!("Ln {line}, Col {column}"))))
            .children(file.map(|path| word(crate::tools::language(path).to_string())))
            .child(key("ide-panel", i!("panel-bottom"), "History and branches").dim(Dim::Xs).h(px(20.)).when(desk.drawer.is_some(), |k| k.tint(c.foreground)).on_click(cx.listener(|this, _, _, cx| {
                let next = if this.desk.as_ref().is_some_and(|d| d.drawer.is_some()) { None } else { Some(Pane::History) };
                this.unfold(next, cx)
            })))
            .into_any_element()
    }

    fn unfold(&mut self, pane: Option<Pane>, cx: &mut Context<Self>) {
        if let Some(desk) = &mut self.desk {
            desk.drawer = pane;
        }
        self.keep();
        cx.notify();
    }

    /// What stands at the left.
    pub(super) fn column(&self, cx: &mut Context<Self>) -> AnyElement {
        match &self.desk {
            Some(desk) if desk.side == Half::Changes => {
                let c = colors(cx);
                div().id("ide-changes").size_full().bg(c.card).child(Part::drawn(&desk.left, Show::Column, cx)).into_any_element()
            }
            Some(desk) if desk.side == Half::Search => held(&desk.search),
            _ => held(&self.tree),
        }
    }

    /// The history or the branches, under the file.
    pub(super) fn foot(&self, c: &Colors, cx: &mut Context<Self>) -> Option<AnyElement> {
        let desk = self.desk.as_ref()?;
        let shown = desk.drawer?;
        let body = Part::drawn(&desk.under, Show::Drawer(shown), cx);
        let names = [(Pane::History, "History"), (Pane::Locations, "Branches")].map(|(pane, name)| {
            let on = pane == shown;
            div()
                .id(name)
                .role(Role::Tab)
                .aria_label(name)
                .aria_selected(on)
                .flex()
                .items_center()
                .h_full()
                .px(px(8.))
                .border_b_1()
                .border_color(if on { c.primary } else { transparent_black() })
                .cursor_pointer()
                .text_color(if on { c.foreground } else { c.muted_fg })
                .hover(|s| s.text_color(c.foreground))
                .child(name)
                .map(|d| stop(d, c))
                .on_click(cx.listener(move |this, _, _, cx| this.unfold(Some(pane), cx)))
        });
        Some(
            col()
                .id("ide-foot")
                .relative()
                .flex_shrink_0()
                .w_full()
                .h(px(desk.tall))
                .max_h(relative(0.7))
                .border_t_1()
                .border_color(c.border)
                .on_drag_move(cx.listener(|this, e: &DragMoveEvent<Lift>, _, cx| {
                    let tall = f32::from(e.bounds.bottom() - e.event.position.y) / scale();
                    if let Some(desk) = &mut this.desk {
                        desk.tall = tall.round().clamp(*TALL.start(), *TALL.end());
                    }
                    this.keep_soon(cx);
                    cx.notify();
                }))
                .child(
                    row()
                        .id("ide-foot-tabs")
                        .role(Role::TabList)
                        .flex_shrink_0()
                        .h(px(30.))
                        .px(px(4.))
                        .text_size(px(12.))
                        .children(names)
                        .child(div().flex_1())
                        .child(key("ide-foot-close", i!("x"), "Close the panel").dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| this.unfold(None, cx)))),
                )
                .child(div().id("ide-drawer").flex_1().min_h_0().w_full().overflow_hidden().child(body))
                .child(
                    div()
                        .id("ide-lift")
                        .group("ide-lift")
                        .absolute()
                        .left_0()
                        .right_0()
                        .top(px(-4.))
                        .h(px(8.))
                        .cursor_row_resize()
                        .child(div().absolute().left_0().right_0().top(px(3.)).h(px(2.)).bg(c.tint).opacity(0.).group_hover("ide-lift", |s| s.opacity(0.6)))
                        .map(|d| grip(d, c))
                        .on_key_down(cx.listener(|this, e: &KeyDownEvent, _, cx| {
                            let Some((by, desk)) = slid(&e.keystroke, false).zip(this.desk.as_mut()) else { return };
                            desk.tall = (desk.tall - by * 24.).clamp(*TALL.start(), *TALL.end());
                            cx.stop_propagation();
                            this.keep_soon(cx);
                            cx.notify();
                        }))
                        .on_drag(Lift, |_, _, _, cx| cx.new(|_| Lift)),
                )
                .into_any_element(),
        )
    }

    /// Nothing is open.
    pub(super) fn welcome(&self, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let line = |label: &'static str, id: &str| {
            let keys = keys::spoken(id, cx);
            stop(row().id(label), c).role(Role::Button).aria_label(label).h(px(28.)).px(px(10.)).gap(px(16.)).rounded(px(8.)).cursor_pointer().hover(|s| s.bg(c.hover)).child(div().flex_1().child(label)).child(div().font_family(MONO).text_size(px(12.)).child(ui::chord(&keys)))
        };
        let (find, search, changes) = (line("Go to file", "go-to-file"), line("Search in files", "filter"), line("Source control", "source-control"));
        row()
            .size_full()
            .justify_center()
            .child(
                col()
                    .w(px(260.))
                    .text_size(px(13.))
                    .text_color(c.muted_fg)
                    .child(find.on_click(cx.listener(|this, _, window, cx| this.find(window, cx))))
                    .child(search.on_click(cx.listener(|this, _, window, cx| this.reveal(Half::Search, window, cx))))
                    .child(changes.on_click(cx.listener(|this, _, window, cx| this.reveal(Half::Changes, window, cx)))),
            )
            .into_any_element()
    }

    /// A file in front: where it is, and what can be done with it.
    pub(super) fn file_bar(&self, path: &str, bar: Div, c: &Colors, cx: &mut Context<Self>) -> Div {
        let spoken = inside(path, &self.root).to_string();
        let drawn = self.desk.as_ref().is_some_and(|d| d.drawn.contains(path));
        let edit = self.editors.get(path).filter(|_| self.dirty(&Tab::File(path.into()), cx)).map(|e| (e.clone(), e.read(cx).saving()));
        let change = self.desk.as_ref().and_then(|d| d.scm.read(cx).change_of(path, cx));
        let (take, turned) = (spoken.clone(), path.to_string());
        bar.child(title(&spoken, c))
            .when_some(edit, |d, (editor, saving)| {
                let back = editor.clone();
                d.child(button("revert", "Revert").look(Look::Ghost).dim(Dim::Xs).tip("Put back the text as it was last saved").disabled(saving).on_click(move |_, window, cx| back.update(cx, |e, cx| e.revert(window, cx))))
                    .child(button("save", "Save").look(Look::Primary).dim(Dim::Xs).tip(ui::chord("secondary-s")).busy(saving).on_click(move |_, _, cx| editor.update(cx, |e, cx| e.save(false, cx))))
            })
            .when_some(change, |d, place| d.child(key("to-change", i!("git-compare"), "See its changes").dim(Dim::Xs).on_click(cx.listener(move |this, _, window, cx| this.peek(Tab::Change(place.clone()), window, cx)))))
            .when(drawable(path) && !outside(path), |d| {
                d.child(key("drawn", if drawn { i!("code") } else { i!("eye") }, if drawn { "Back to the text" } else { "Open the preview" }).dim(Dim::Xs).on_click(cx.listener(move |this, _, window, cx| {
                    if let Some(desk) = &mut this.desk
                        && !desk.drawn.remove(&turned)
                    {
                        desk.drawn.insert(turned.clone());
                        this.editors.remove(&turned);
                    }
                    this.point(Some(Tab::File(turned.clone())), window, cx);
                })))
            })
            .child(key("copy-path", i!("copy"), "Copy path").dim(Dim::Xs).on_click(move |_, _, cx| copy(take.clone(), "Copied", cx)))
            .children(self.download_key(&Tab::File(path.into()), cx))
    }

    /// A change in front: what the bar over it says and offers, and the diff.
    pub(super) fn change(&self, place: &Place, bar: Div, c: &Colors, cx: &mut Context<Self>) -> (Div, AnyElement) {
        let Some(desk) = &self.desk else { return (bar, div().into_any_element()) };
        let path = place.path();
        let spoken = inside(&path, &self.root).to_string();
        let whole = desk.whole.get(place).cloned();
        let there = desk.scm.read(cx).there(place, cx);
        let (on, turned, take, open) = (whole.is_some(), place.clone(), spoken.clone(), path.clone());
        let working = matches!(place, Place::Working { .. });
        let bar = bar
            .child(icon(i!("git-compare"), 14., c.muted_fg))
            .child(title(&spoken, c))
            .child(key("whole", i!("columns-2"), if on { "Back to the changes" } else { "Show the whole file" }).look(if on { Look::Secondary } else { Look::Ghost }).dim(Dim::Xs).on_click(cx.listener(move |this, _, _, cx| {
                let Some(desk) = &mut this.desk else { return };
                if desk.whole.remove(&turned).is_none()
                    && let Some(whole) = desk.scm.update(cx, |scm, cx| scm.whole(&turned, cx))
                {
                    desk.whole.insert(turned.clone(), whole);
                }
                cx.notify();
            })))
            .when(there, |d| {
                d.child(key("edit", if working { i!("pencil") } else { i!("file") }, if working { "Edit this file" } else { "Open the file as it is now" }).dim(Dim::Xs).on_click(cx.listener(move |this, _, window, cx| this.write(open.clone(), None, window, cx))))
            })
            .child(key("copy-path", i!("copy"), "Copy path").dim(Dim::Xs).on_click(move |_, _, cx| copy(take.clone(), "Copied", cx)))
            .children(self.download_key(&Tab::Change(place.clone()), cx));
        // An action that git refused is said where it was asked for, whatever stands at the left.
        let refused = desk.scm.read(cx).trouble().filter(|_| desk.side != Half::Changes);
        let body = match whole {
            Some(whole) => whole.into_any_element(),
            None => Part::drawn(&desk.diff, Show::Diff(Some(place.clone())), cx),
        };
        let body = col()
            .id("ide-diff")
            .size_full()
            .min_h_0()
            .when_some(refused, |d, words| d.child(toolbar(c).child(div().flex_1().child(super::parts::trouble("copy-refused", words, c)))))
            .child(div().flex_1().min_h_0().w_full().child(body))
            .into_any_element();
        (bar, body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    fn change(path: &str, staged: bool) -> Tab {
        Tab::Change(Place::Working { repo: "app".into(), path: path.into(), staged })
    }

    #[test]
    fn a_change_is_one_tab_wherever_git_holds_it() {
        assert!(change("a.rs", true).same(&change("a.rs", false)));
        assert!(!change("a.rs", true).same(&change("b.rs", true)));
        assert!(!change("a.rs", true).same(&Tab::File("app/a.rs".into())));
        assert_eq!(change("a.rs", true).path(), "app/a.rs");
    }

    #[test]
    fn what_the_files_panel_had_open_is_opened_in_the_threads_own_checkout() {
        let before: Before = serde_json::from_value(json!({"tabs": ["src/a.rs", "/etc/hosts"], "file": "src/a.rs"})).unwrap();
        let tree = ".daedalus/worktrees/t1";
        let now = Saved::from(before).moved_to(tree);
        let own = Tab::File(format!("{tree}/src/a.rs"));
        assert_eq!((now.tabs.clone(), now.front.clone()), (vec![own.clone(), Tab::File("/etc/hosts".into())], Some(own)));
        assert_eq!(now.clone().moved_to(tree), now, "it goes there once");
    }

    #[test]
    fn a_file_is_found_by_its_name_and_a_line() {
        assert_eq!(aimed(" src/main.rs:42 "), ("src/main.rs", Some(42)));
        assert_eq!(aimed("main:"), ("main", None));
        assert_eq!(aimed("a:b"), ("a:b", None));
        assert_eq!(aimed(""), ("", None));
    }

    /// The next file looked at takes the place of the last, and one that was kept stays.
    #[gpui_kit::test]
    fn a_file_that_is_only_looked_at_gives_way(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::init(cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (files, cx) = cx.add_window_view(|window, cx| Files::beside("peeking", "project".into(), None, None, window, cx));
        files.update_in(cx, |files, window, cx| {
            let file = |path: &str| Tab::File(path.into());
            files.tabs.clear();
            files.open("a.rs".into(), None, window, cx);
            files.open("b.rs".into(), None, window, cx);
            assert_eq!(files.tabs, [file("b.rs")]);
            assert!(files.editors.contains_key("b.rs") && !files.editors.contains_key("a.rs"), "the text is open to write in");
            files.stay(&file("b.rs"), cx);
            files.open("c.png".into(), None, window, cx);
            assert_eq!(files.tabs, [file("b.rs"), file("c.png")]);
            assert!(!files.editors.contains_key("c.png"));
            files.open("b.rs".into(), None, window, cx);
            files.open("d.rs".into(), None, window, cx);
            assert_eq!(files.tabs, [file("b.rs"), file("d.rs")]);
        });
    }

    #[gpui_kit::test]
    fn the_arrows_go_along_the_open_files_and_a_shortcut_leads_to_a_part(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::init(cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (files, cx) = cx.add_window_view(|window, cx| Files::beside("walking", "project".into(), None, None, window, cx));
        let file = |path: &str| Tab::File(path.into());
        files.update_in(cx, |files, window, cx| {
            files.tabs.clear();
            files.open("a.png".into(), None, window, cx);
            files.stay(&file("a.png"), cx);
            files.open("b.png".into(), None, window, cx);
            files.walk.focus.focus(window, cx);
        });
        cx.run_until_parked();
        cx.simulate_keystrokes("left");
        assert_eq!(files.read_with(cx, |f, _| f.front.clone()), Some(file("b.png")), "it is only gone to");
        cx.simulate_keystrokes("enter");
        assert_eq!(files.read_with(cx, |f, _| f.front.clone()), Some(file("a.png")));
        cx.simulate_keystrokes("delete");
        assert_eq!(files.read_with(cx, |f, _| f.tabs.clone()), [file("b.png")]);
        cx.dispatch_action(keys::ShowSourceControl);
        assert_eq!(files.read_with(cx, |f, _| f.desk.as_ref().map(|d| d.side)), Some(Half::Changes));
        // With nothing there yet that could have the keyboard, it is still in the workbench.
        cx.dispatch_action(keys::ShowExplorer);
        assert_eq!(files.read_with(cx, |f, _| f.desk.as_ref().map(|d| d.side)), Some(Half::Files));
    }

    #[test]
    fn a_workbench_is_written_and_read_back() {
        let file = super::super::scm::CommitFile { path: "b".into(), from: None, status: "M".into() };
        let commit = Tab::Change(Place::Commit { repo: String::new(), hash: "abcdef12".into(), parent: "1".into(), file });
        let saved = Saved { root: "r".into(), tabs: vec![Tab::File("r/a".into()), change("a", true), commit.clone()], front: Some(commit.clone()), peeked: Some(commit), side: Half::Search, drawer: Some(Pane::History), tall: 300. };
        assert_eq!(serde_json::from_str::<Saved>(&serde_json::to_string(&saved).unwrap()).unwrap(), saved);
        assert_eq!(saved.front.unwrap().kind().as_deref(), Some("abcdef1"));
    }
}
