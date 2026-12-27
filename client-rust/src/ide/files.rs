//! The files panel: the project's tree, and beside it the files that are open. It holds files, not a
//! file. Where there is no room for the tree beside one, they are two screens and the toolbar goes
//! between them.
//!
//! Beside a thread it is a workbench too, and what it has more of then is in `workbench`.

use super::{
    download,
    editor::FileEditor,
    nav::{self, History, name, within},
    parts::{Room, confirm, copy, grip, nothing, slid, toolbar},
    preview::{Preview, kind, title},
    state::{Drafts, TREE, drafts, follow_look, hear, look, set_look},
    tree::{Tree, TreeEvent},
    walk::{self, Walk, Walked as _},
    workbench::{Desk, Tab},
};
use crate::{
    cursor::Step,
    float::Item,
    i,
    motion::{self, Feel},
    platform::{load_json, save_json},
    route::Route,
    store::store,
    theme::{Colors, colors, px, scale},
    ui::{Dim, Look, col, icon, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// What a panel is for, which says where it keeps what it had open.
#[derive(Clone, Debug, PartialEq)]
pub enum Seat {
    /// A tab of its own: the address follows the file in front.
    Page,
    /// Beside this thread.
    Beside(String),
}

/// What was open, for the next time this panel is.
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Saved {
    tabs: Vec<String>,
    file: Option<String>,
}

pub struct Files {
    pub(super) project: String,
    /// The checkout it is about, or nothing for the project's own folder.
    pub(super) root: String,
    seat: Seat,
    pub(super) tree: Entity<Tree>,
    pub(super) tabs: Vec<Tab>,
    pub(super) front: Option<Tab>,
    history: History<Tab>,
    /// The other half of a workbench. A page of files has none.
    pub(super) desk: Option<Desk>,
    preview: Option<Entity<Preview>>,
    /// The files that are open to edit, each with its own way back through what was typed.
    pub(super) editors: BTreeMap<String, Entity<FileEditor>>,
    /// The tree's row stays lit when the reader has gone back to the tree from it.
    last: Option<String>,
    /// Where a search said to land, once the file is open to edit.
    pub(super) last_line: Option<(String, usize)>,
    drafts: Entity<Drafts>,
    pub(super) room: Room,
    strip: ScrollHandle,
    /// The tab the arrows are on.
    pub(super) walk: Walk<Tab>,
    saving: Option<Task<()>>,
}

/// Drawn from what it drew before until it says that it changed.
pub(super) fn held<V: Render>(view: &Entity<V>) -> AnyElement {
    view.clone().cached(StyleRefinement::default().size_full()).into_any_element()
}

#[derive(Clone)]
struct Grip;
impl Render for Grip {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        Empty
    }
}

/// Narrower than this there is no room for a tree beside a file worth reading.
pub(super) const BOTH: f32 = 420.;

impl Files {
    /// A page of a project's files. It is pointed by its address.
    pub fn new(project: String, file: Option<String>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut this = Self::empty(project, String::new(), Seat::Page, window, cx);
        let saved: Saved = load_json(&this.place()).unwrap_or_default();
        this.tabs = saved.tabs.into_iter().map(Tab::File).collect();
        this.point(file.map(Tab::File), window, cx);
        this
    }

    pub(super) fn empty(project: String, root: String, seat: Seat, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let tree = cx.new(|cx| Tree::new(project.clone(), root.clone(), window, cx));
        cx.subscribe_in(&tree, window, |this, _, event: &TreeEvent, window, cx| match event {
            TreeEvent::Open(path, line) => this.open(path.clone(), *line, window, cx),
            TreeEvent::Keep(path) => this.stay(&Tab::File(path.clone()), cx),
            TreeEvent::Renamed(from, to) => this.renamed(from, to, window, cx),
            TreeEvent::Gone(path) => this.gone(path, window, cx),
        })
        .detach();
        let drafts = drafts(cx);
        cx.observe(&drafts, |this, _, cx| {
            // What is being written in is no longer only looked at.
            if let Some(tab) = this.desk.as_ref().and_then(|d| d.peeked.clone()).filter(|t| this.dirty(t, cx)) {
                this.stay(&tab, cx);
            }
            cx.notify();
        })
        .detach();
        hear(format!("/api/projects/{project}/files/"), cx, |this: &mut Self, path, cx| {
            // The menu of files is drawn by somebody else, and waits for the same answer.
            if this.desk.as_ref().is_some_and(|d| d.finding) {
                cx.refresh_windows();
            }
            // The project's name may be another. What a search found is the tree's to draw.
            if path.is_none() {
                cx.notify();
            }
        });
        follow_look(cx);
        Self { project, root, seat, tree, tabs: Vec::new(), front: None, history: History::default(), desk: None, preview: None, editors: BTreeMap::new(), last: None, last_line: None, drafts, room: Room::default(), strip: ScrollHandle::new(), walk: Walk::new(cx), saving: None }
    }

    pub(super) fn place(&self) -> String {
        match &self.seat {
            Seat::Page => format!("daedalus.ide.open.{}", self.project),
            Seat::Beside(thread) => format!("daedalus.ide.desk.{}.{thread}", self.project),
        }
    }

    pub fn project(&self) -> &str {
        &self.project
    }

    /// The files open here that have edits nobody saved.
    pub fn unsaved(&self, cx: &App) -> Vec<String> {
        self.drafts.read(cx).unsaved(&self.project).into_iter().filter(|p| self.tabs.iter().any(|t| t.file() == Some(p))).collect()
    }

    pub fn show(&mut self, file: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        let tab = file.map(Tab::File);
        if tab != self.front {
            self.point(tab, window, cx);
        }
    }

    /// Put a tab in front, or nothing.
    pub(super) fn point(&mut self, tab: Option<Tab>, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(tab) = &tab {
            let at = self.tabs.iter().position(|t| t.same(tab)).unwrap_or(self.tabs.len());
            if at < self.tabs.len() { self.tabs[at] = tab.clone() } else { self.tabs.push(tab.clone()) }
            self.history.visit(tab);
            self.strip.scroll_to_item(at);
        }
        if let Some(front) = self.front.as_ref().filter(|_| tab.is_none()) {
            self.last = Some(front.path());
        }
        self.front = tab;
        self.write_in(window, cx);
        let shown = self.front.as_ref().and_then(Tab::file).filter(|f| !self.editors.contains_key(*f)).cloned();
        if self.preview.as_ref().map(|p| &p.read(cx).path) != shown.as_ref() {
            let (project, root) = (self.project.clone(), self.root.clone());
            self.preview = shown.map(|path| cx.new(|cx| Preview::new(project, &root, path, window, cx)));
        }
        let lit = self.front.as_ref().map(Tab::path).or_else(|| self.last.clone()).filter(|p| !nav::outside(p) && (self.root.is_empty() || within(p, &self.root)));
        self.tree.update(cx, |t, cx| t.select(lit, cx));
        self.keep();
        self.follow(cx);
        if self.seat == Seat::Page {
            let route = Route::Files(self.project.clone(), self.front.as_ref().and_then(Tab::file).cloned());
            window.defer(cx, move |_, cx| crate::dock::restate(route, cx));
        }
        cx.notify();
    }

    /// The same once an edge that is being dragged has come to rest.
    pub(super) fn keep_soon(&mut self, cx: &mut Context<Self>) {
        self.saving = Some(cx.spawn(async move |this, cx| {
            crate::platform::sleep(300, cx).await;
            let _ = this.update(cx, |this, _| this.keep());
        }));
    }

    /// Remember what is open.
    pub(super) fn keep(&self) {
        match &self.desk {
            Some(desk) => save_json(&self.place(), &desk.saved(self)),
            None => save_json(&self.place(), &Saved { tabs: self.tabs.iter().filter_map(Tab::file).cloned().collect(), file: self.front.as_ref().and_then(Tab::file).cloned() }),
        }
    }

    pub fn open(&mut self, path: String, line: Option<usize>, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(desk) = &mut self.desk {
            // A line is one of the text, not of what is drawn from it.
            if line.is_some() {
                desk.drawn.remove(&path);
            }
            let held = self.editors.get(&path).cloned();
            self.last_line = line.filter(|_| held.is_none()).map(|line| (path.clone(), line));
            self.peek(Tab::File(path), window, cx);
            if let (Some(line), Some(editor)) = (line, held) {
                editor.update(cx, |e, cx| e.go(line, window, cx));
            }
            return;
        }
        self.point(Some(Tab::File(path.clone())), window, cx);
        // A line is something to land on in an editor; the preview has nowhere to put a caret.
        if let (Some(line), Some(editor)) = (line, self.editors.get(&path)) {
            editor.update(cx, |e, cx| e.go(line, window, cx));
        } else if let Some(line) = line {
            self.last_line = Some((path, line));
        }
    }

    fn step(&mut self, forward: bool, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(tab) = self.history.step(forward) {
            self.peek(tab, window, cx);
        }
    }

    fn edit(&mut self, path: String, on: bool, window: &mut Window, cx: &mut Context<Self>) {
        if on {
            let line = self.last_line.take().filter(|(p, _)| *p == path).map(|(_, line)| line);
            let editor = self.editor(&path, line, window, cx);
            self.editors.insert(path.clone(), editor);
        } else {
            self.editors.remove(&path);
        }
        self.point(Some(Tab::File(path)), window, cx);
    }

    pub(super) fn editor(&self, path: &str, line: Option<usize>, window: &mut Window, cx: &mut Context<Self>) -> Entity<FileEditor> {
        let (project, root, at, bare) = (self.project.clone(), self.root.clone(), path.to_string(), self.desk.is_some());
        let editor = cx.new(|cx| {
            let mut editor = FileEditor::new(project, &root, at, line, window, cx);
            editor.bare = bare;
            editor
        });
        if bare {
            // Where the caret is stands in the line at the bottom.
            cx.observe(&editor, |_, _, cx| cx.notify()).detach();
        }
        editor
    }

    pub(super) fn dirty(&self, tab: &Tab, cx: &App) -> bool {
        tab.file().is_some_and(|path| self.drafts.read(cx).dirty(&self.project, path))
    }

    /// Close a tab, asking first when it holds an edit nobody saved.
    pub(super) fn close(&mut self, tab: Tab, window: &mut Window, cx: &mut Context<Self>) {
        if self.dirty(&tab, cx) {
            let this = cx.entity().downgrade();
            let title = format!("Close {}?", name(&tab.path()));
            return confirm(title, "It has unsaved changes, and closing it throws them away.", "Discard changes", true, window, cx, move |window, cx| {
                let _ = this.update(cx, |this, cx| {
                    this.forget(&tab.path(), cx);
                    this.shut(&tab, window, cx);
                });
            });
        }
        self.shut(&tab, window, cx);
    }

    /// Those with edits nobody saved stay: a press for many of them is not the answer about each.
    fn close_others(&mut self, tab: Tab, window: &mut Window, cx: &mut Context<Self>) {
        let kept: Vec<Tab> = self.tabs.iter().filter(|t| **t == tab || self.dirty(t, cx)).cloned().collect();
        self.editors.retain(|p, _| kept.iter().any(|t| t.file() == Some(p)));
        self.tabs = kept;
        self.point(Some(tab), window, cx);
    }

    fn forget(&self, path: &str, cx: &mut Context<Self>) {
        self.drafts.update(cx, |d, cx| {
            d.forget(&self.project, path);
            cx.notify();
        });
    }

    fn shut(&mut self, tab: &Tab, window: &mut Window, cx: &mut Context<Self>) {
        self.put_away(tab);
        let mut front = self.front.clone();
        nav::close(&mut self.tabs, &mut front, tab);
        self.point(front, window, cx);
    }

    fn renamed(&mut self, from: &str, to: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.drafts.update(cx, |d, cx| {
            d.rename(&self.project, from, to);
            cx.notify();
        });
        let remap = |tab: &Tab| if let Tab::File(path) = tab { Tab::File(nav::remap(path, from, to)) } else { tab.clone() };
        self.history.remap(remap);
        self.tabs.iter_mut().for_each(|t| *t = remap(t));
        self.last = self.last.take().map(|p| nav::remap(&p, from, to));
        if let Some(desk) = &mut self.desk {
            desk.peeked = desk.peeked.take().map(|t| remap(&t));
            desk.drawn = std::mem::take(&mut desk.drawn).into_iter().map(|p| nav::remap(&p, from, to)).collect();
        }
        let editing: Vec<String> = self.editors.keys().filter(|p| within(p, from)).cloned().collect();
        for path in editing {
            self.editors.remove(&path);
            let at = nav::remap(&path, from, to);
            let editor = self.editor(&at, None, window, cx);
            self.editors.insert(at, editor);
        }
        let front = self.front.take().map(|f| remap(&f));
        self.point(front, window, cx);
    }

    fn gone(&mut self, path: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.forget(path, cx);
        // What was deleted is still a change to look at.
        let gone = |tab: &Tab| tab.file().is_some_and(|p| within(p, path));
        self.history.forget(gone);
        self.editors.retain(|p, _| !within(p, path));
        self.last = self.last.take().filter(|p| !within(p, path));
        let mut front = self.front.clone();
        for tab in self.tabs.clone().iter().filter(|t| gone(t)) {
            nav::close(&mut self.tabs, &mut front, tab);
        }
        self.point(front.filter(|f| !gone(f)), window, cx);
    }

    /// The keys of the row of tabs. Enter brings one to the front, with Ctrl or Cmd it is not only looked at any
    /// longer, and Delete closes it.
    fn tabs_key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let tabs = self.tabs.clone();
        let (len, spot) = (tabs.len(), |n: usize| tabs[n].clone());
        let Some(at) = self.walk.at(window, len, spot, self.front_at()) else { return };
        if walk::held(e) {
            return cx.stop_propagation();
        }
        if e.keystroke.key == "delete" && !e.keystroke.modifiers.modified() {
            self.close(spot(at), window, cx);
        } else {
            match self.walk.step(e, at, len, spot, true, cx) {
                Some(Step::To(to)) => self.strip.scroll_to_item(to),
                Some(Step::Menu) => self.walk.menu(window, cx),
                Some(step @ (Step::Open | Step::OpenNew)) => {
                    if step == Step::OpenNew {
                        self.stay(&tabs[at], cx);
                    }
                    self.point(Some(spot(at)), window, cx)
                }
                _ => return,
            }
        }
        cx.stop_propagation();
        cx.notify();
    }

    fn front_at(&self) -> usize {
        self.front.as_ref().and_then(|front| self.tabs.iter().position(|t| t == front)).unwrap_or(0)
    }

    fn tabs(&self, c: &Colors, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.tabs.is_empty() {
            return None;
        }
        let paths: Vec<String> = self.tabs.iter().map(|t| nav::inside(&t.path(), &self.root).to_string()).collect();
        let labels = nav::labels(&paths);
        let tabs: Vec<AnyElement> = self
            .tabs
            .iter()
            .zip(labels)
            .enumerate()
            .map(|(n, (tab, (label, hint)))| {
                let on = self.front.as_ref() == Some(tab);
                let dirty = self.dirty(tab, cx);
                let (go, shut, path) = (tab.clone(), tab.clone(), paths[n].clone());
                let (kind, hint) = (tab.kind(), hint.or_else(|| tab.kind()));
                let label = if let Some(kind) = &kind { (label.clone(), format!("{label}, {kind} changes")) } else { (label.clone(), label) };
                let (label, spoken) = label;
                let (this, own, alone) = (cx.entity().downgrade(), tab.clone(), self.tabs.len() == 1);
                let take = path.clone();
                let desk = self.desk.is_some();
                let (project, taken) = (self.project.clone(), self.to_take(tab, cx));
                let peeked = self.desk.as_ref().is_some_and(|d| d.peeked.as_ref() == Some(tab));
                let (stay, middle, spot) = (tab.clone(), tab.clone(), tab.clone());
                row()
                    .id(("file-tab", n))
                    .group("file-tab")
                    .role(Role::Tab)
                    .aria_label(spoken.clone())
                    .aria_selected(on)
                    .flex_shrink_0()
                    .h(px(32.))
                    .gap(px(4.))
                    .pl(px(10.))
                    .pr(px(4.))
                    .border_r_1()
                    .border_color(c.border)
                    .cursor_pointer()
                    .text_size(px(12.))
                    .map(|d| if on { d.bg(c.background).font_weight(FontWeight::MEDIUM) } else { d.text_color(c.muted_fg).hover(|s| s.bg(c.hover)) })
                    .tooltip(crate::ui::tip_of(path))
                    .when(kind.is_some(), |d| d.child(icon(i!("git-compare"), 12., c.muted_fg)))
                    .when(desk, |d| d.on_mouse_down(MouseButton::Middle, cx.listener(move |this, _, window, cx| this.close(middle.clone(), window, cx))))
                    .child(row().max_w(px(160.)).min_w_0().gap(px(6.)).when(peeked, |d| d.italic()).child(div().min_w_0().truncate().child(label.clone())).children(hint.map(|h| div().min_w_0().truncate().text_size(px(11.)).text_color(c.muted_fg).child(h))))
                    .child(
                        div()
                            .id("close")
                            .role(Role::Button)
                            .aria_label(format!("Close {spoken}"))
                            .relative()
                            .flex()
                            .items_center()
                            .justify_center()
                            .flex_shrink_0()
                            .size(px(20.))
                            .rounded(px(5.))
                            .hover(|s| s.bg(c.lift))
                            .tooltip(crate::ui::tip_of(if dirty { "Close - has unsaved changes" } else { "Close" }))
                            .when(dirty, |d| d.child(div().absolute().size(px(6.)).rounded_full().bg(c.warning).group_hover("file-tab", |s| s.opacity(0.))))
                            .child(div().when(dirty, |d| d.opacity(0.).group_hover("file-tab", |s| s.opacity(1.))).child(icon(i!("x"), 12., c.muted_fg)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                cx.stop_propagation();
                                this.close(shut.clone(), window, cx)
                            })),
                    )
                    .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                        if e.click_count() == 2 {
                            this.stay(&stay, cx);
                        }
                        this.walk.on = Some(spot.clone());
                        this.point(Some(go.clone()), window, cx)
                    }))
                    .row_with(&self.walk, tab, c, move |menu, _, cx| {
                        let act = |label: &'static str, glyph, f: fn(&mut Self, Tab, &mut Window, &mut Context<Self>)| {
                            let (this, own) = (this.clone(), own.clone());
                            Item::new(label).glyph(glyph).on_click(move |_, window, cx| {
                                let _ = this.update(cx, |this, cx| f(this, own.clone(), window, cx));
                            })
                        };
                        let path = take.clone();
                        menu.width(200.)
                            .item(act("Close", i!("x"), Self::close))
                            .item(act("Close others", i!("list-x"), Self::close_others).disabled(alone))
                            .separator()
                            .item(Item::new("Copy path").glyph(i!("copy")).on_click(move |_, _, cx| copy(path.clone(), "Copied the path", cx)))
                            .when_some(taken.clone().filter(|_| download::offered(cx)), |m, (path, rev)| m.item(download::item("Download", project.clone(), path, rev, false)))
                    })
                    .into_any_element()
            })
            .collect();
        Some(self.walk.hold(div().id("file-tabs"), true).role(Role::TabList).aria_label("Open files").on_key_down(cx.listener(Self::tabs_key)).flex().flex_shrink_0().w_full().overflow_x_scroll().track_scroll(&self.strip).border_b_1().border_color(c.border).bg(c.muted.opacity(0.3)).children(tabs).into_any_element())
    }

    /// Where the bytes of a tab are, when there is a file behind it.
    fn to_take(&self, tab: &Tab, cx: &App) -> Option<(String, Option<String>)> {
        match tab {
            Tab::File(path) => Some((path.clone(), None)),
            Tab::Change(place) => self.has_file(place, cx).then(|| (place.path(), place.rev())),
        }
    }

    pub(super) fn download_key(&self, tab: &Tab, cx: &App) -> Option<AnyElement> {
        let (path, rev) = self.to_take(tab, cx).filter(|_| download::offered(cx))?;
        let project = self.project.clone();
        let says = if self.dirty(tab, cx) { "Download the file as it was last saved" } else if rev.is_some() { "Download this version" } else { "Download" };
        Some(key("download", i!("download"), says).dim(Dim::Xs).on_click(move |_, _, cx| download::get(&project, &path, rev.as_deref(), false, cx)).into_any_element())
    }

    fn main(&self, wide: bool, explorer: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let showing = self.front.is_some();
        let toggle = if wide {
            key("explorer", i!("panel-left"), if explorer { "Hide the files" } else { "Show the files" }).look(if explorer { Look::Secondary } else { Look::Ghost }).on_click(|_, _, cx| set_look(cx, |l| l.explorer = !l.explorer))
        } else {
            key("explorer", i!("panel-left"), "Files").look(if showing { Look::Secondary } else { Look::Ghost }).on_click(cx.listener(|this, _, window, cx| {
                this.point(None, window, cx)
            }))
        };
        // A workbench has its own keys for what stands at the left.
        let bar = toolbar(c)
            .when(self.desk.is_none(), |d| d.child(toggle.dim(Dim::Xs)))
            .child(key("back", i!("arrow-left"), "Back").dim(Dim::Xs).disabled(!self.history.can_back()).on_click(cx.listener(|this, _, window, cx| this.step(false, window, cx))))
            .child(key("forward", i!("arrow-right"), "Forward").dim(Dim::Xs).disabled(!self.history.can_forward()).on_click(cx.listener(|this, _, window, cx| this.step(true, window, cx))));
        let (bar, body, still) = if let Some(Tab::Change(place)) = &self.front {
            let (bar, body) = self.change(place, bar, c, cx);
            (bar, body, true)
        } else if let (Some(Tab::File(path)), true) = (&self.front, self.desk.is_some()) {
            let bar = self.file_bar(path, bar, c, cx);
            let editor = self.editors.get(path).cloned();
            let still = editor.is_some();
            let body = editor.map(|e| held(&e)).or_else(|| self.preview.clone().map(|p| p.into_any_element())).unwrap_or_else(|| div().into_any_element());
            (bar, body, still)
        } else if self.desk.is_some() {
            (bar.child(div().flex_1()), self.welcome(c, cx), true)
        } else if let Some(Tab::File(path)) = &self.front {
            let editor = self.editors.get(path).cloned();
            let editing = editor.is_some();
            let dirty = self.drafts.read(cx).dirty(&self.project, path);
            let (take, turn) = (nav::inside(path, &self.root).to_string(), path.clone());
            let bar = bar
                .child(icon(i!("file"), 14., c.muted_fg))
                .child(title(nav::inside(path, &self.root), c))
                .when(dirty && !editing, |d| d.child(div().min_w_0().truncate().text_size(px(12.)).text_color(c.warning).child("Unsaved edits")))
                .child(key("copy-path", i!("copy"), "Copy path").dim(Dim::Xs).on_click(move |_, _, cx| copy(take.clone(), "Copied", cx)))
                .children(self.download_key(&Tab::File(path.clone()), cx))
                // Outside the project this only reads, so nothing is offered that could only fail.
                .when(!kind(path).bytes() && !nav::outside(path), |d| {
                    d.child(
                        key("edit", i!("pencil"), if editing { "Back to the viewer" } else { "Edit this file" })
                            .dim(Dim::Xs)
                            .look(if editing { Look::Secondary } else { Look::Ghost })
                            .on_click(cx.listener(move |this, _, window, cx| this.edit(turn.clone(), !editing, window, cx))),
                    )
                });
            let body = editor.map(|e| held(&e)).or_else(|| self.preview.clone().map(|p| p.into_any_element())).unwrap_or_else(|| div().into_any_element());
            (bar, body, editing)
        } else {
            let project = store(cx).read(cx).project(&self.project).map(|p| p.name.clone());
            let words = if explorer { "Pick a file in the tree to preview it." } else { "The file tree is hidden. Show it to browse this project." };
            (
                bar.child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(c.muted_fg).child(project.map_or("Files".to_string(), |n| format!("Files \u{2014} {n}")))),
                row().size_full().justify_center().p(px(24.)).child(nothing(Some(i!("file")), words, c)).into_any_element(),
                true,
            )
        };
        col().size_full().min_h_0().min_w_0().children(self.tabs(c, cx)).child(bar).child(div().flex_1().min_h_0().w_full().overflow_hidden().when(!still, |d| d.bg(c.muted.opacity(0.5))).child(body)).into_any_element()
    }
}

impl Render for Files {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        self.settle(cx);
        let page = self.halves(&c, window, cx);
        if self.desk.is_some() { self.bench(page, &c, window, cx) } else { page }
    }
}

impl Files {
    /// What stands at the left, and the file beside it.
    fn halves(&mut self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let look = look(cx);
        // Not measured yet: a phone's window is the best guess there is.
        let room = if self.room.width() == 0. { f32::from(window.viewport_size().width) / scale() } else { self.room.width() };
        let wide = room >= BOTH;
        let page = div().relative().size_full().flex().overflow_hidden().child(self.room.measure(cx));
        let (tabs, front) = (&self.tabs, self.front_at());
        if let Some(at) = self.walk.look(window, tabs.len(), |n| tabs[n].clone(), front) {
            self.strip.scroll_to_item(at);
        }
        if !wide {
            let body = if self.front.is_none() { self.column(cx) } else { self.main(false, look.explorer, c, cx) };
            let foot = self.foot(c, cx);
            return page.child(col().size_full().child(div().flex_1().min_h_0().w_full().child(body)).children(foot)).into_any_element();
        }
        let most = (room - 240.).max(*TREE.start());
        let width = look.width.clamp(*TREE.start(), TREE.end().min(most));
        let open = motion::follow(("explorer", cx.entity_id()), if look.explorer { 1. } else { 0. }, Feel(0.28, 1.), window, cx).clamp(0., 1.);
        let column = (open > 0.002).then(|| self.column(cx));
        let foot = self.foot(c, cx);
        page.on_drag_move(cx.listener(move |_, event: &DragMoveEvent<Grip>, _, cx| {
            let at = f32::from(event.event.position.x - event.bounds.left()) / scale();
            // Dragged shut is hidden, so the key in the toolbar agrees with it.
            set_look(cx, |l| {
                l.explorer = at > *TREE.start() / 2.;
                if l.explorer {
                    l.width = at.round().clamp(*TREE.start(), *TREE.end());
                }
            });
        }))
        .when_some(column, |d, column| {
            // It slides out as it was, not squeezed.
            d.child(div().relative().flex_shrink_0().h_full().overflow_hidden().w(px(width * open)).child(div().absolute().right_0().top_0().bottom_0().w(px(width)).child(column)))
        })
        .child(
            div()
                .id("files-grip")
                .group("files-grip")
                .relative()
                .flex_shrink_0()
                .h_full()
                .w(gpui_kit::px(1.))
                .when(look.explorer, |d| d.bg(c.border))
                .child(
                    div()
                        .id("files-hold")
                        .absolute()
                        .top_0()
                        .bottom_0()
                        .left(px(-4.))
                        .w(px(9.))
                        .cursor_col_resize()
                        .child(div().absolute().top_0().bottom_0().left(px(3.)).w(px(2.)).bg(c.tint).opacity(0.).group_hover("files-grip", |s| s.opacity(0.6)))
                        // Beside a column that is hidden there is no line to move.
                        .when(look.explorer, |d| {
                            grip(d, c).on_key_down(move |e, _, cx| {
                                let Some(by) = slid(&e.keystroke, true) else { return };
                                cx.stop_propagation();
                                set_look(cx, |l| l.width = (width + by * 16.).clamp(*TREE.start(), *TREE.end()));
                            })
                        })
                        .on_drag(Grip, |_, _, _, cx| cx.new(|_| Grip)),
                ),
        )
        .child(col().flex_1().min_w_0().h_full().child(div().flex_1().min_h_0().w_full().child(self.main(true, look.explorer, c, cx))).children(foot)).into_any_element()
    }
}
