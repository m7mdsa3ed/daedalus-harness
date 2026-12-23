//! The files panel: the project's tree, and beside it the files that are open. It holds files, not a
//! file. Where there is no room for the tree beside one, they are two screens and the toolbar goes
//! between them.

use super::{
    editor::FileEditor,
    nav::{self, History, name, within},
    parts::{Room, confirm, copy, nothing, toolbar},
    preview::{Preview, kind, title},
    state::{Drafts, TREE, drafts, look, set_look},
    tree::{Tree, TreeEvent},
};
use crate::{
    float::{Contextual as _, Item},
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
    project: String,
    seat: Seat,
    tree: Entity<Tree>,
    tabs: Vec<String>,
    front: Option<String>,
    history: History,
    preview: Option<Entity<Preview>>,
    /// The files that are open to edit, each with its own way back through what was typed.
    editors: BTreeMap<String, Entity<FileEditor>>,
    /// The tree's row stays lit when the reader has gone back to the tree from it.
    last: Option<String>,
    /// Where a search said to land, once the file is open to edit.
    last_line: Option<(String, usize)>,
    drafts: Entity<Drafts>,
    room: Room,
    strip: ScrollHandle,
}

#[derive(Clone)]
struct Grip;
impl Render for Grip {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        Empty
    }
}

/// Narrower than this there is no room for a tree beside a file worth reading.
const BOTH: f32 = 420.;

impl Files {
    pub fn new(project: String, file: Option<String>, seat: Seat, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let tree = cx.new(|cx| Tree::new(project.clone(), window, cx));
        cx.subscribe_in(&tree, window, |this, _, event: &TreeEvent, window, cx| match event {
            TreeEvent::Open(path, line) => this.open(path.clone(), *line, window, cx),
            TreeEvent::Renamed(from, to) => this.renamed(from, to, window, cx),
            TreeEvent::Gone(path) => this.gone(path, window, cx),
        })
        .detach();
        let drafts = drafts(cx);
        cx.observe(&drafts, |_, _, cx| cx.notify()).detach();
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let mut this = Self { project, seat, tree, tabs: Vec::new(), front: None, history: History::default(), preview: None, editors: BTreeMap::new(), last: None, last_line: None, drafts, room: Room::default(), strip: ScrollHandle::new() };
        let saved: Saved = load_json(&this.place()).unwrap_or_default();
        this.tabs = saved.tabs;
        // A tab of its own is pointed by its address; one beside a thread comes back where it was.
        let front = file.or(saved.file.filter(|_| this.seat != Seat::Page));
        this.point(front, window, cx);
        this
    }

    fn place(&self) -> String {
        match &self.seat {
            Seat::Page => format!("daedalus.ide.open.{}", self.project),
            Seat::Beside(thread) => format!("daedalus.ide.open.{}.{thread}", self.project),
        }
    }

    pub fn project(&self) -> &str {
        &self.project
    }

    /// The files open here that have edits nobody saved.
    pub fn unsaved(&self, cx: &App) -> Vec<String> {
        self.drafts.read(cx).unsaved(&self.project).into_iter().filter(|p| self.tabs.contains(p)).collect()
    }

    pub fn show(&mut self, file: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        if file != self.front {
            self.point(file, window, cx);
        }
    }

    /// Put a file in front, or nothing.
    fn point(&mut self, file: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(path) = &file {
            if !self.tabs.contains(path) {
                self.tabs.push(path.clone());
            }
            self.history.visit(path);
            if let Some(at) = self.tabs.iter().position(|t| t == path) {
                self.strip.scroll_to_item(at);
            }
        }
        if self.front.is_some() && file.is_none() {
            self.last = self.front.clone();
        }
        self.front = file;
        let shown = self.front.clone().filter(|_| !self.front.as_ref().is_some_and(|f| self.editors.contains_key(f)));
        if self.preview.as_ref().map(|p| &p.read(cx).path) != shown.as_ref() {
            let project = self.project.clone();
            self.preview = shown.map(|path| cx.new(|cx| Preview::new(project, path, window, cx)));
        }
        let lit = self.front.clone().or_else(|| self.last.clone()).filter(|p| !nav::outside(p));
        self.tree.update(cx, |t, cx| t.select(lit, cx));
        save_json(&self.place(), &Saved { tabs: self.tabs.clone(), file: self.front.clone() });
        if self.seat == Seat::Page {
            let route = Route::Files(self.project.clone(), self.front.clone());
            window.defer(cx, move |_, cx| crate::dock::restate(route, cx));
        }
        cx.notify();
    }

    pub fn open(&mut self, path: String, line: Option<usize>, window: &mut Window, cx: &mut Context<Self>) {
        self.point(Some(path.clone()), window, cx);
        // A line is something to land on in an editor; the preview has nowhere to put a caret.
        if let (Some(line), Some(editor)) = (line, self.editors.get(&path)) {
            editor.update(cx, |e, cx| e.go(line, window, cx));
        } else if let Some(line) = line {
            self.last_line = Some((path, line));
        }
    }

    fn step(&mut self, forward: bool, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(path) = self.history.step(forward) {
            self.point(Some(path), window, cx);
        }
    }

    fn edit(&mut self, path: String, on: bool, window: &mut Window, cx: &mut Context<Self>) {
        if on {
            let line = self.last_line.take().filter(|(p, _)| *p == path).map(|(_, line)| line);
            let (project, at) = (self.project.clone(), path.clone());
            let editor = cx.new(|cx| FileEditor::new(project, at, line, window, cx));
            self.editors.insert(path.clone(), editor);
        } else {
            self.editors.remove(&path);
        }
        self.point(Some(path), window, cx);
    }

    /// Close a tab, asking first when it holds an edit nobody saved.
    fn close(&mut self, path: String, window: &mut Window, cx: &mut Context<Self>) {
        if self.drafts.read(cx).dirty(&self.project, &path) {
            let this = cx.entity().downgrade();
            let title = format!("Close {}?", name(&path));
            return confirm(title, "It has unsaved changes, and closing it throws them away.", "Discard changes", true, window, cx, move |window, cx| {
                let _ = this.update(cx, |this, cx| {
                    this.forget(&path, cx);
                    this.shut(&path, window, cx);
                });
            });
        }
        self.shut(&path, window, cx);
    }

    /// Those with edits nobody saved stay: a press for many of them is not the answer about each.
    fn close_others(&mut self, path: String, window: &mut Window, cx: &mut Context<Self>) {
        let kept: Vec<String> = self.tabs.iter().filter(|t| **t == path || self.drafts.read(cx).dirty(&self.project, t)).cloned().collect();
        self.editors.retain(|p, _| kept.contains(p));
        self.tabs = kept;
        self.point(Some(path), window, cx);
    }

    fn forget(&self, path: &str, cx: &mut Context<Self>) {
        self.drafts.update(cx, |d, cx| {
            d.forget(&self.project, path);
            cx.notify();
        });
    }

    fn shut(&mut self, path: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.editors.remove(path);
        let mut front = self.front.clone();
        nav::close(&mut self.tabs, &mut front, path);
        self.point(front, window, cx);
    }

    fn renamed(&mut self, from: &str, to: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.drafts.update(cx, |d, cx| {
            d.rename(&self.project, from, to);
            cx.notify();
        });
        self.history.remap(from, to);
        self.tabs.iter_mut().for_each(|t| *t = nav::remap(t, from, to));
        self.last = self.last.take().map(|p| nav::remap(&p, from, to));
        let editing: Vec<String> = self.editors.keys().filter(|p| within(p, from)).cloned().collect();
        for path in editing {
            self.editors.remove(&path);
            let (project, at) = (self.project.clone(), nav::remap(&path, from, to));
            let editor = cx.new(|cx| FileEditor::new(project, at.clone(), None, window, cx));
            self.editors.insert(at, editor);
        }
        let front = self.front.take().map(|f| nav::remap(&f, from, to));
        self.point(front, window, cx);
    }

    fn gone(&mut self, path: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.forget(path, cx);
        self.history.forget(|p| within(p, path));
        self.editors.retain(|p, _| !within(p, path));
        self.last = self.last.take().filter(|p| !within(p, path));
        let mut front = self.front.clone();
        for tab in self.tabs.clone().iter().filter(|t| within(t, path)) {
            nav::close(&mut self.tabs, &mut front, tab);
        }
        self.point(front.filter(|f| !within(f, path)), window, cx);
    }

    fn tabs(&self, c: &Colors, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.tabs.is_empty() {
            return None;
        }
        let drafts = self.drafts.read(cx);
        let labels = nav::labels(&self.tabs);
        let tabs: Vec<AnyElement> = self
            .tabs
            .iter()
            .zip(labels)
            .enumerate()
            .map(|(n, (path, (label, hint)))| {
                let on = self.front.as_ref() == Some(path);
                let dirty = drafts.dirty(&self.project, path);
                let (go, shut) = (path.clone(), path.clone());
                let (this, own, alone) = (cx.entity().downgrade(), path.clone(), self.tabs.len() == 1);
                row()
                    .id(("file-tab", n))
                    .group("file-tab")
                    .role(Role::Tab)
                    .aria_label(label.clone())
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
                    .tooltip(crate::ui::tip_of(path.clone()))
                    .child(row().max_w(px(160.)).min_w_0().gap(px(6.)).child(div().min_w_0().truncate().child(label.clone())).children(hint.map(|h| div().min_w_0().truncate().text_size(px(11.)).text_color(c.muted_fg).child(h))))
                    .child(
                        div()
                            .id("close")
                            .role(Role::Button)
                            .aria_label(format!("Close {label}"))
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
                    .on_click(cx.listener(move |this, _, window, cx| this.open(go.clone(), None, window, cx)))
                    .context(move |menu, _, _| {
                        let act = |label: &'static str, glyph, f: fn(&mut Self, String, &mut Window, &mut Context<Self>)| {
                            let (this, own) = (this.clone(), own.clone());
                            Item::new(label).glyph(glyph).on_click(move |_, window, cx| {
                                let _ = this.update(cx, |this, cx| f(this, own.clone(), window, cx));
                            })
                        };
                        let path = own.clone();
                        menu.width(200.)
                            .item(act("Close", i!("x"), Self::close))
                            .item(act("Close others", i!("list-x"), Self::close_others).disabled(alone))
                            .separator()
                            .item(Item::new("Copy path").glyph(i!("copy")).on_click(move |_, _, cx| copy(path.clone(), "Copied the path", cx)))
                    })
                    .into_any_element()
            })
            .collect();
        Some(div().id("file-tabs").role(Role::TabList).flex().flex_shrink_0().w_full().overflow_x_scroll().track_scroll(&self.strip).border_b_1().border_color(c.border).bg(c.muted.opacity(0.3)).children(tabs).into_any_element())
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
        let bar = toolbar(c)
            .child(toggle.dim(Dim::Xs))
            .child(key("back", i!("arrow-left"), "Back").dim(Dim::Xs).disabled(!self.history.can_back()).on_click(cx.listener(|this, _, window, cx| this.step(false, window, cx))))
            .child(key("forward", i!("arrow-right"), "Forward").dim(Dim::Xs).disabled(!self.history.can_forward()).on_click(cx.listener(|this, _, window, cx| this.step(true, window, cx))));
        let (bar, body, still) = if let Some(path) = &self.front {
            let editor = self.editors.get(path).cloned();
            let editing = editor.is_some();
            let dirty = self.drafts.read(cx).dirty(&self.project, path);
            let (take, turn) = (path.clone(), path.clone());
            let bar = bar
                .child(icon(i!("file"), 14., c.muted_fg))
                .child(title(path, c))
                .when(dirty && !editing, |d| d.child(div().min_w_0().truncate().text_size(px(12.)).text_color(c.warning).child("Unsaved edits")))
                .child(key("copy-path", i!("copy"), "Copy path").dim(Dim::Xs).on_click(move |_, _, cx| copy(take.clone(), "Copied", cx)))
                // Outside the project this only reads, so nothing is offered that could only fail.
                .when(!kind(path).bytes() && !nav::outside(path), |d| {
                    d.child(
                        key("edit", i!("pencil"), if editing { "Back to the viewer" } else { "Edit this file" })
                            .dim(Dim::Xs)
                            .look(if editing { Look::Secondary } else { Look::Ghost })
                            .on_click(cx.listener(move |this, _, window, cx| this.edit(turn.clone(), !editing, window, cx))),
                    )
                });
            let body = editor.map(|e| e.into_any_element()).or_else(|| self.preview.clone().map(|p| p.into_any_element())).unwrap_or_else(|| div().into_any_element());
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
        let look = look(cx);
        // Not measured yet: a phone's window is the best guess there is.
        let room = if self.room.width() == 0. { f32::from(window.viewport_size().width) / scale() } else { self.room.width() };
        let wide = room >= BOTH;
        let page = div().relative().size_full().flex().overflow_hidden().child(self.room.measure(cx));
        if !wide {
            let body = if self.front.is_none() { self.tree.clone().into_any_element() } else { self.main(false, look.explorer, &c, cx) };
            return page.child(div().size_full().child(body));
        }
        let most = (room - 240.).max(*TREE.start());
        let width = look.width.clamp(*TREE.start(), TREE.end().min(most));
        let open = motion::follow(("explorer", cx.entity_id()), if look.explorer { 1. } else { 0. }, Feel(0.28, 1.), window, cx).clamp(0., 1.);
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
        .when(open > 0.002, |d| {
            // It slides out as it was, not squeezed.
            d.child(div().relative().flex_shrink_0().h_full().overflow_hidden().w(px(width * open)).child(div().absolute().right_0().top_0().bottom_0().w(px(width)).child(self.tree.clone())))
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
                        .on_drag(Grip, |_, _, _, cx| cx.new(|_| Grip)),
                ),
        )
        .child(div().flex_1().min_w_0().h_full().child(self.main(true, look.explorer, &c, cx)))
    }
}
