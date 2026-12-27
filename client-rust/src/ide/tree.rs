//! What a project's folder holds. A folder is read when it is opened and again when the server says
//! something in it moved. It writes too, and says what it did to a path; what that means for the
//! files that are open is the panel's to decide.

use super::{
    download,
    nav::{above, bad_name, folder, inside, join, name, within},
    parts::{self, confirm, note, nothing, toolbar},
    state::{Drafts, Watch, drafts, follow_look, hear, look, set_look, watch_in},
    walk::{self, Walk, Walked as _},
};
use crate::{
    cursor::Step,
    float::{self, Item},
    i,
    motion::{Glider, Ground},
    net::encode,
    pages::{failed, fetch},
    store::store,
    theme::{Colors, MONO, colors, px},
    ui::{Dim, Input, Look, col, icon, key, row, skeleton},
};
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::{collections::{BTreeMap, BTreeSet}, rc::Rc, time::Duration};

pub enum TreeEvent {
    /// A file, and the line to land on when a search found one.
    Open(String, Option<usize>),
    /// It was pressed twice, or made here: it is to stay open.
    Keep(String),
    /// A file or a folder.
    Renamed(String, String),
    Gone(String),
}
impl EventEmitter<TreeEvent> for Tree {}

/// A name being typed.
struct Naming {
    input: Entity<InputState>,
    /// The folder it goes in, or the path that is being renamed.
    at: String,
    folder: bool,
    rename: bool,
    _heard: Subscription,
}

/// One line of the tree. All of them are the same height.
#[derive(Clone, Debug, PartialEq)]
enum Line {
    Entry { path: String, name: String, folder: bool, depth: usize },
    Naming { depth: usize },
    Coming { depth: usize, nth: usize },
    Note { depth: usize, words: &'static str },
}

/// Which part of it is drawn. A workbench has the search on a page of its own.
#[derive(Clone, Copy, PartialEq)]
pub enum Shape {
    Whole,
    Explorer,
    Search,
}

/// Everything the lines are made from.
#[derive(PartialEq)]
struct Basis {
    open: BTreeSet<String>,
    /// Where a name is being typed, and whether it is the name of what is there.
    naming: Option<(String, bool)>,
    hidden: bool,
    ignored: bool,
    heard: usize,
}

pub struct Tree {
    shape: Shape,
    /// How often a folder was said to be another.
    heard: usize,
    /// The lines as they were last laid out, and from what.
    laid: Option<(Basis, Rc<Vec<Line>>)>,
    /// What git says of the files that changed, where somebody keeps it told.
    pub marks: Rc<BTreeMap<String, &'static str>>,
    project: String,
    /// The folder it is a tree of: a thread's checkout, or nothing for the project.
    root: String,
    pub selected: Option<String>,
    open: BTreeSet<String>,
    query: Entity<InputState>,
    /// What is looked for, once the typing has paused.
    needle: String,
    pausing: Option<Task<()>>,
    in_files: bool,
    naming: Option<Naming>,
    /// The line the arrows are on, by its path.
    walk: Walk<String>,
    /// The same for what a search found: a path, and the line in it.
    hits: Walk<(String, usize)>,
    hits_scroll: ScrollHandle,
    scroll: UniformListScrollHandle,
    /// A path to bring into sight once its row is there.
    reveal: Option<String>,
    glider: Glider,
    drafts: Entity<Drafts>,
    _watch: Entity<Watch>,
}

/// Where a level starts: the chevron's place and a gap, from the edge.
fn indent(depth: usize) -> f32 {
    depth as f32 * 24. + 4.
}

impl Tree {
    pub fn new(project: String, root: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        hear(format!("/api/projects/{project}/"), cx, |this, path, cx| {
            let own = |what: &str| path.is_none_or(|p| p.split('/').nth(4).is_some_and(|part| part.starts_with(what)));
            this.heard += own("tree") as usize;
            if own("tree") || own("files") {
                cx.notify();
            }
        });
        follow_look(cx);
        let drafts = drafts(cx);
        cx.observe(&drafts, |_, _, cx| cx.notify()).detach();
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Find a file"));
        cx.subscribe(&query, |this, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                this.pausing = Some(cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(Duration::from_millis(200)).await;
                    let _ = this.update(cx, |this, cx| this.settle(cx));
                }));
                cx.notify();
            }
        })
        .detach();
        let watch = watch_in(&project, &root, cx);
        Self {
            shape: Shape::Whole,
            marks: Rc::default(),
            heard: 0,
            laid: None,
            project,
            root,
            selected: None,
            open: BTreeSet::new(),
            query,
            needle: String::new(),
            pausing: None,
            in_files: false,
            naming: None,
            walk: Walk::new(cx),
            hits: Walk::new(cx),
            hits_scroll: ScrollHandle::new(),
            scroll: UniformListScrollHandle::new(),
            reveal: None,
            glider: Glider::default(),
            drafts,
            _watch: watch,
        }
    }

    /// Only this part of it.
    pub fn only(&mut self, shape: Shape, window: &mut Window, cx: &mut Context<Self>) {
        (self.shape, self.in_files) = (shape, shape == Shape::Search);
        if shape == Shape::Search {
            self.query.update(cx, |q, cx| q.set_placeholder("Search in files", window, cx));
        }
        cx.notify();
    }

    /// The caret in the search box.
    pub fn ask(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.query.update(cx, |q, cx| q.focus(window, cx));
    }

    /// The keyboard goes to the lines.
    pub fn take_focus(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.walk.focus.focus(window, cx);
    }

    fn settle(&mut self, cx: &mut Context<Self>) {
        self.hits.forget();
        self.needle = self.query.read(cx).value().trim().to_string();
        cx.notify();
    }

    fn clear(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.query.update(cx, |q, cx| q.set_value("", window, cx));
        self.pausing = None;
        self.settle(cx);
    }

    /// The file on show. Its folders open with it, once: one shut by hand stays shut.
    pub fn select(&mut self, path: Option<String>, cx: &mut Context<Self>) {
        if self.selected == path {
            return;
        }
        if let Some(path) = &path {
            self.open.extend(above(path));
            self.reveal = Some(path.clone());
        }
        self.selected = path;
        cx.notify();
    }

    fn route(&self, what: &str) -> String {
        format!("/api/projects/{}/{what}", self.project)
    }

    fn listing(&self, dir: &str, cx: &mut App) -> String {
        let look = look(cx);
        self.route(&format!("tree?path={}{}{}", encode(dir), if look.hidden { "&hidden=1" } else { "" }, if look.ignored { "&ignored=1" } else { "" }))
    }

    /// The lines, laid out again only when something they are made from is another.
    fn laid(&mut self, cx: &mut App) -> Rc<Vec<Line>> {
        let look = look(cx);
        let from = Basis { open: self.open.clone(), naming: self.naming.as_ref().map(|n| (n.at.clone(), n.rename)), hidden: look.hidden, ignored: look.ignored, heard: self.heard };
        if let Some((_, lines)) = self.laid.as_ref().filter(|(held, _)| *held == from) {
            return lines.clone();
        }
        let mut lines = Vec::new();
        self.lines(&self.root, 0, &mut lines, cx);
        let lines = Rc::new(lines);
        self.laid = Some((from, lines.clone()));
        lines
    }

    /// The open folders laid out as one run of lines.
    fn lines(&self, dir: &str, depth: usize, out: &mut Vec<Line>, cx: &mut App) {
        let naming = self.naming.as_ref().filter(|n| !n.rename && n.at == dir);
        if naming.is_some() {
            out.push(Line::Naming { depth });
        }
        let route = self.listing(dir, cx);
        let Some(found) = fetch(&route, cx) else {
            match failed(&route, cx) {
                Some(_) => out.push(Line::Note { depth, words: "This folder could not be read." }),
                None => out.extend((0..3).map(|nth| Line::Coming { depth, nth })),
            }
            return;
        };
        let entries = found["entries"].as_array().map_or(&[][..], Vec::as_slice);
        if entries.is_empty() && naming.is_none() {
            out.push(Line::Note { depth, words: "This folder is empty." });
        }
        for entry in entries {
            let path = entry["path"].as_str().unwrap_or_default().to_string();
            let folder = entry["type"] == "dir";
            if self.naming.as_ref().is_some_and(|n| n.rename && n.at == path) {
                out.push(Line::Naming { depth });
            } else {
                out.push(Line::Entry { name: entry["name"].as_str().unwrap_or(&path).into(), path: path.clone(), folder, depth });
            }
            if folder && self.open.contains(&path) {
                self.lines(&path, depth + 1, out, cx);
            }
        }
        if found["truncated"] == true {
            out.push(Line::Note { depth, words: "This folder holds more than is listed." });
        }
    }

    fn turn(&mut self, path: &str, cx: &mut Context<Self>) {
        if !self.open.remove(path) {
            self.open.insert(path.into());
        }
        cx.notify();
    }

    /// The tree reads itself again and so does whatever else looks at the project's files.
    fn refresh(&self, cx: &mut App) {
        let stale = [self.route("tree"), self.route("files/"), self.route("git/status")];
        store(cx).update(cx, |s, cx| s.invalidate(&stale.each_ref().map(String::as_str), cx));
    }

    fn name_it(&mut self, at: String, folder: bool, rename: bool, window: &mut Window, cx: &mut Context<Self>) {
        if !rename && !at.is_empty() {
            self.open.extend(above(&at));
            self.open.insert(at.clone());
        }
        let old = if rename { name(&at).to_string() } else { String::new() };
        // The name without its ending, which is the part that changes.
        let stem = old.rfind('.').filter(|n| *n > 0).unwrap_or(old.len());
        let input = cx.new(|cx| InputState::new(window, cx).default_value(old));
        input.update(cx, |i, cx| {
            i.focus(window, cx);
            i.set_selections(vec![(0..stem, false)], cx);
        });
        let heard = cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } => this.named(window, cx),
            // A half-typed name is not a thing to keep.
            InputEvent::Blur => {
                this.naming = None;
                cx.notify();
            }
            _ => {}
        });
        self.naming = Some(Naming { input, at, folder, rename, _heard: heard });
        cx.notify();
    }

    fn named(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(naming) = self.naming.take() else { return };
        window.focus(&self.walk.focus, cx);
        cx.notify();
        let typed = naming.input.read(cx).value().trim().to_string();
        if typed.is_empty() {
            return;
        }
        if bad_name(&typed) {
            return store(cx).update(cx, |s, cx| s.toast(crate::store::Tone::Error, "That name is not allowed", "A name cannot contain a backslash, start with /, or contain . or .. segments.", cx));
        }
        let (method, body, to) = if naming.rename {
            let to = join(folder(&naming.at), &typed);
            if to == naming.at {
                return;
            }
            ("PATCH", json!({"from": naming.at, "to": to}), to)
        } else {
            let to = join(&naming.at, &typed);
            ("POST", json!({"path": to, "type": if naming.folder { "dir" } else { "file" }}), to)
        };
        let route = self.route("files");
        let call = store(cx).update(cx, |s, cx| s.call(method, &route, Some(body), cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Err(error) => store(cx).update(cx, |s, cx| s.failed(if naming.rename { "Couldn't rename it" } else { "Couldn't create it" }, &error, cx)),
                    Ok(_) if naming.rename => {
                        this.open = std::mem::take(&mut this.open).into_iter().map(|dir| super::nav::remap(&dir, &naming.at, &to)).collect();
                        cx.emit(TreeEvent::Renamed(naming.at.clone(), to));
                    }
                    Ok(_) if naming.folder => {}
                    Ok(_) => {
                        cx.emit(TreeEvent::Open(to.clone(), None));
                        cx.emit(TreeEvent::Keep(to));
                    }
                }
                this.refresh(cx);
            });
        })
        .detach();
    }

    fn remove(&mut self, path: String, folder: bool, window: &mut Window, cx: &mut Context<Self>) {
        let unsaved = self.drafts.read(cx).unsaved(&self.project).iter().filter(|p| within(p, &path)).count();
        let detail = format!(
            "{}{}This cannot be undone.",
            if folder { "The folder and everything in it are deleted from disk. " } else { "The file is deleted from disk. " },
            match unsaved {
                0 => String::new(),
                1 => "Its unsaved edit will be lost. ".into(),
                n => format!("{n} unsaved edits will be lost. "),
            }
        );
        let this = cx.entity().downgrade();
        let title = format!("Delete {}?", name(&path));
        confirm(title, detail, "Delete", true, window, cx, move |_, cx| {
            let path = path.clone();
            let _ = this.update(cx, |this, cx| {
                let route = this.route("files");
                let call = store(cx).update(cx, |s, cx| s.call("DELETE", &route, Some(json!({"path": path})), cx));
                cx.spawn(async move |this, cx| {
                    let result = call.await;
                    let _ = this.update(cx, |this, cx| {
                        match result {
                            Ok(_) => cx.emit(TreeEvent::Gone(path)),
                            Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't delete it", &error, cx)),
                        }
                        this.refresh(cx);
                    });
                })
                .detach();
            });
        });
    }

    /// The arrows walk the lines as they walk a tree: right and left fold out and in.
    fn keys(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let m = event.keystroke.modifiers;
        if self.naming.is_some() || m.control || m.alt || m.platform || !self.needle.is_empty() {
            return;
        }
        let lines = self.laid(cx);
        let rows: Vec<(usize, &str, bool, usize)> = lines.iter().enumerate().filter_map(|(n, l)| if let Line::Entry { path, folder, depth, .. } = l { Some((n, path.as_str(), *folder, *depth)) } else { None }).collect();
        let at = self.walk.on.as_ref().and_then(|c| rows.iter().position(|r| r.1 == c));
        let here = at.map(|n| rows[n]);
        if float::menu_key(&event.keystroke) {
            cx.stop_propagation();
            return self.walk.menu(window, cx);
        }
        if walk::held(event) {
            return cx.stop_propagation();
        }
        let to = match event.keystroke.key.as_str() {
            "down" => Some(at.map_or(0, |n| n + 1)),
            "up" => Some(at.map_or(0, |n| n.saturating_sub(1))),
            "pagedown" => Some(at.map_or(0, |n| n + 10)),
            "pageup" => Some(at.map_or(0, |n| n.saturating_sub(10))),
            "home" => Some(0),
            "end" => rows.len().checked_sub(1),
            "right" => match here {
                Some((_, path, true, _)) if !self.open.contains(path) => {
                    let path = path.to_string();
                    self.turn(&path, cx);
                    None
                }
                Some((_, _, true, _)) => at.map(|n| n + 1),
                _ => None,
            },
            "left" => match here {
                Some((_, path, true, _)) if self.open.contains(path) => {
                    let path = path.to_string();
                    self.turn(&path, cx);
                    None
                }
                Some((_, _, _, depth)) => rows[..at.unwrap_or(0)].iter().rposition(|r| r.3 < depth),
                None => None,
            },
            "enter" | "space" => {
                if let Some((_, path, folder, _)) = here {
                    let path = path.to_string();
                    if folder { self.turn(&path, cx) } else { cx.emit(TreeEvent::Open(path, None)) }
                }
                None
            }
            "f2" => {
                if let Some((_, path, folder, _)) = here {
                    let path = path.to_string();
                    self.name_it(path, folder, true, window, cx);
                }
                None
            }
            "delete" => {
                if let Some((_, path, folder, _)) = here {
                    let path = path.to_string();
                    self.remove(path, folder, window, cx);
                }
                None
            }
            _ => return,
        };
        cx.stop_propagation();
        if let Some((n, path, ..)) = to.and_then(|n| rows.get(n.min(rows.len().saturating_sub(1)))) {
            self.scroll.scroll_to_item(*n, ScrollStrategy::Nearest);
            self.walk.on = Some(path.to_string());
            cx.notify();
        }
    }

    fn mark(folder: bool, open: bool, c: &Colors) -> Svg {
        if folder { icon(if open { i!("folder-open") } else { i!("folder") }, 16., c.tint) } else { icon(i!("file"), 16., c.muted_fg) }
    }

    fn line(&self, line: &Line, focused: bool, unsaved: &[String], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let high = px(if crate::ui::narrow() { 36. } else { 28. });
        let base = |depth: usize| row().w_full().h(high).pl(px(indent(depth))).pr(px(8.)).gap(px(4.)).rounded(px(8.)).text_size(px(14.));
        match line {
            Line::Coming { depth, nth } => base(*depth).child(skeleton(("coming", *nth), 150. - *nth as f32 * 26., 14., c)).into_any_element(),
            Line::Note { depth, words } => base(*depth).text_size(px(12.)).text_color(c.muted_fg).child(*words).into_any_element(),
            Line::Naming { depth } => {
                let Some(naming) = &self.naming else { return div().h(high).into_any_element() };
                base(*depth)
                    .bg(c.muted)
                    // The key that ends the naming is not also a key of the tree's.
                    .on_key_down(|e: &KeyDownEvent, _, cx| if e.keystroke.key == "enter" { cx.stop_propagation() })
                    .child(div().size(px(20.)).flex_shrink_0())
                    .child(Self::mark(naming.folder, false, c))
                    .child(div().flex_1().min_w_0().h(px(24.)).flex().items_center().px(px(4.)).rounded(px(5.)).border_1().border_color(c.tint).bg(c.background).child(Input::new(&naming.input).appearance(false)))
                    .into_any_element()
            }
            Line::Entry { path, name, folder, depth } => {
                let (open, on) = (*folder && self.open.contains(path), self.selected.as_ref() == Some(path));
                let dirty = unsaved.iter().any(|p| if *folder { within(p, path) } else { p == path });
                let mark = if *folder { self.marks.range(format!("{path}/")..).next().filter(|(p, _)| within(p, path)).map(|_| "") } else { self.marks.get(path).copied() };
                let tone = mark.map(|m| if m.is_empty() { c.warning } else { parts::mark_tone(m, c) });
                let turned = crate::motion::follow(SharedString::from(format!("chev-{path}")), if open { 0.25 } else { 0. }, crate::motion::QUICK, window, cx);
                let this = cx.entity().downgrade();
                let (at, is_folder, tip) = (path.clone(), *folder, inside(path, &self.root).to_string());
                let (click, project) = (path.clone(), self.project.clone());
                base(*depth)
                    .id(SharedString::from(format!("entry-{path}")))
                    .role(Role::TreeItem)
                    .aria_label(name.clone())
                    .aria_selected(on)
                    .when(*folder, |d| d.aria_expanded(open))
                    .relative()
                    .cursor_pointer()
                    .when(on, |d| d.font_weight(FontWeight::MEDIUM).child(self.glider.mark(path)))
                    .when(!on, |d| d.hover(|s| s.bg(c.hover)))
                    .when(focused && self.walk.on.as_ref() == Some(path), |d| d.shadow(vec![BoxShadow { inset: true, ..BoxShadow::new(px(0.), px(0.), c.tint.opacity(0.5)).spread_radius(px(2.)) }]))
                    .child(row().justify_center().flex_shrink_0().size(px(20.)).when(*folder, |d| d.child(icon(i!("chevron-right"), 14., c.muted_fg).with_transformation(Transformation::rotate(percentage(turned))))))
                    .child(Self::mark(*folder, open, c))
                    .child(div().flex_1().min_w_0().truncate().when_some(tone, |d, t| d.text_color(t)).child(name.clone()))
                    .children(mark.filter(|m| !m.is_empty()).map(|m| div().flex_shrink_0().font_family(MONO).text_size(px(11.)).text_color(parts::mark_tone(m, c)).child(if m == "?" { "U" } else if m == "U" { "!" } else { m })))
                    .when(dirty, |d| d.child(div().id("dirty").flex_shrink_0().size(px(6.)).rounded_full().bg(c.warning).tooltip(crate::ui::tip_of("Unsaved edits"))))
                    .when(!dirty && name.len() > 26, |d| d.tooltip(crate::ui::tip_of(tip)))
                    .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                        window.focus(&this.walk.focus, cx);
                        this.walk.on = Some(click.clone());
                        if is_folder { this.turn(&click, cx) } else if e.click_count() == 2 { cx.emit(TreeEvent::Keep(click.clone())) } else { cx.emit(TreeEvent::Open(click.clone(), None)) }
                    }))
                    .row_with(&self.walk, path, c, move |menu, _, cx| {
                        // In the folder that was pointed at, or beside the file that was.
                        let dir = if is_folder { at.clone() } else { self::folder(&at).to_string() };
                        let act = |label: &'static str, glyph, f: fn(&mut Self, String, bool, &mut Window, &mut Context<Self>), path: String, folder: bool| {
                            let this = this.clone();
                            Item::new(label).glyph(glyph).on_click(move |_, window, cx| {
                                let _ = this.update(cx, |this, cx| f(this, path.clone(), folder, window, cx));
                            })
                        };
                        menu.width(200.)
                            .item(act("New file", i!("file-plus"), |t, at, _, w, cx| t.name_it(at, false, false, w, cx), dir.clone(), false))
                            .item(act("New folder", i!("folder-plus"), |t, at, _, w, cx| t.name_it(at, true, false, w, cx), dir, false))
                            .when(download::offered(cx), |m| m.separator().item(download::item(if is_folder { "Download as a zip" } else { "Download" }, project.clone(), at.clone(), None, is_folder)))
                            .separator()
                            .item(act("Rename", i!("pencil"), |t, at, folder, w, cx| t.name_it(at, folder, true, w, cx), at.clone(), is_folder))
                            .item(act("Delete", i!("trash"), Self::remove, at.clone(), is_folder).danger())
                    })
                    .into_any_element()
            }
        }
    }

    /// Where what is looked for is asked.
    fn search(&self) -> String {
        let under = if self.root.is_empty() { String::new() } else { format!("&under={}", encode(&self.root)) };
        self.route(&format!("files/{}={}&limit={}{under}", if self.in_files { "grep?q" } else { "search?q" }, encode(&self.needle), if self.in_files { 100 } else { 60 }))
    }

    /// The hits that are listed: none before there is a word to look for, and none of a server that cannot.
    fn hit_list(&self, cx: &App) -> Vec<Value> {
        if self.needle.is_empty() || (self.in_files && self.needle.chars().count() < 2) || (!self.root.is_empty() && !store(cx).read(cx).has("folderScope")) {
            return Vec::new();
        }
        let answer = fetch(&self.search(), cx);
        answer.as_ref().and_then(|a| a[if self.in_files { "matches" } else { "entries" }].as_array()).cloned().unwrap_or_default()
    }

    fn take_hit(&mut self, hit: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let (path, line) = hit_of(hit);
        if self.in_files {
            return cx.emit(TreeEvent::Open(path, Some(line)));
        }
        if hit["type"] != "dir" {
            return cx.emit(TreeEvent::Open(path, None));
        }
        // Where a folder is, is what the tree answers.
        self.clear(window, cx);
        self.open.extend(above(&path));
        self.open.insert(path.clone());
        self.reveal = Some(path.clone());
        self.walk.on = Some(path);
    }

    fn hits_key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let list = self.hit_list(cx);
        let (len, spot) = (list.len(), |n: usize| hit_of(&list[n]));
        let Some(at) = self.hits.at(window, len, spot, 0) else { return };
        if walk::held(e) {
            return cx.stop_propagation();
        }
        match self.hits.step(e, at, len, spot, false, cx) {
            Some(Step::To(_)) => {}
            Some(Step::Open) => {
                self.take_hit(&list[at], window, cx);
                // The tree is there again, and the list the keyboard was in is not.
                if self.needle.is_empty() {
                    self.take_focus(window, cx);
                }
            }
            // Back to what was typed, to look for something else.
            Some(Step::Leave) => self.ask(window, cx),
            _ => return,
        }
        cx.stop_propagation();
        cx.notify();
    }

    /// What a search found: names, or the lines that hold the words.
    fn found(&self, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let body = col().w_full().p(px(4.));
        if self.in_files && self.needle.chars().count() < 2 {
            return body.child(note("Type at least two characters.", 4., c)).into_any_element();
        }
        // A server that cannot search one folder would answer for another copy of these files.
        if !self.root.is_empty() && !store(cx).read(cx).has("folderScope") {
            return body.child(note("This server is too old to search a thread's own checkout.", 4., c)).into_any_element();
        }
        let route = self.search();
        let Some(answer) = fetch(&route, cx) else {
            return body.child(if failed(&route, cx).is_some() { note("The project could not be searched.", 4., c) } else { parts::rows_coming("finding", 3, 4., c) }).into_any_element();
        };
        let list = answer[if self.in_files { "matches" } else { "entries" }].as_array().map_or(&[][..], Vec::as_slice);
        if list.is_empty() {
            let words = if self.in_files { format!("No file contains \u{201c}{}\u{201d}.", self.needle) } else { format!("Nothing here is named like \u{201c}{}\u{201d}.", self.needle) };
            return body.child(nothing(None, words, c)).into_any_element();
        }
        let line = |n: usize| div().id(("found", n)).role(Role::ListItem).w_full().px(px(8.)).rounded(px(8.)).cursor_pointer().hover(|s| s.bg(c.hover));
        let rows: Vec<AnyElement> = list
            .iter()
            .enumerate()
            .map(|(n, hit)| {
                let spot = hit_of(hit);
                let (path, own) = (spot.0.clone(), hit.clone());
                let taken = cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.hits.on = Some(hit_of(&own));
                    this.take_hit(&own, window, cx)
                });
                let (short, dir) = (name(&path).to_string(), folder(inside(&path, &self.root)).to_string());
                if self.in_files {
                    let at = hit["line"].as_u64().unwrap_or(1) as usize;
                    let text = hit["text"].as_str().unwrap_or_default().trim().to_string();
                    return line(n)
                        .py(px(4.))
                        .child(
                            row()
                                .gap(px(6.))
                                .text_size(px(12.))
                                .child(div().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(short))
                                .child(div().flex_shrink_0().text_color(c.muted_fg).child(format!(":{at}")))
                                .child(div().flex_1().min_w_0().truncate().text_right().text_size(px(11.)).text_color(c.muted_fg).child(dir)),
                        )
                        .child(div().w_full().truncate().font_family(MONO).text_size(px(11.)).text_color(c.muted_fg).child(text))
                        .on_click(taken)
                        .children(self.hits.sight(&spot, &self.hits_scroll))
                        .row_of(&self.hits, &spot, c)
                        .into_any_element();
                }
                let is_folder = hit["type"] == "dir";
                line(n)
                    .flex()
                    .items_center()
                    .h(px(if crate::ui::narrow() { 36. } else { 28. }))
                    .gap(px(4.))
                    .text_size(px(14.))
                    .child(Self::mark(is_folder, false, c))
                    .child(div().flex_1().min_w_0().truncate().child(short))
                    .child(div().max_w(relative(0.45)).flex_shrink_0().truncate().text_size(px(12.)).text_color(c.muted_fg).child(if dir.is_empty() { "project root".to_string() } else { dir }))
                    .on_click(taken)
                    .children(self.hits.sight(&spot, &self.hits_scroll))
                    .row_of(&self.hits, &spot, c)
                    .into_any_element()
            })
            .collect();
        body.children(rows).when(self.in_files && answer["truncated"] == true, |d| d.child(note("More lines match than are listed.", 8., c))).into_any_element()
    }
}

/// What a hit is: a file or a folder, and the line in it that holds the words.
fn hit_of(hit: &Value) -> (String, usize) {
    (hit["path"].as_str().unwrap_or_default().into(), hit["line"].as_u64().unwrap_or(1) as usize)
}

impl Render for Tree {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let look = look(cx);
        let typed = !self.query.read(cx).value().is_empty();
        let dir = self.selected.as_deref().map_or(self.root.as_str(), folder).to_string();
        let start = |id: &'static str, glyph, label: &'static str, folder: bool, cx: &mut Context<Self>| {
            let dir = dir.clone();
            key(id, glyph, label).dim(Dim::Xs).on_click(cx.listener(move |this, _, window, cx| this.name_it(dir.clone(), folder, false, window, cx)))
        };
        let title = match self.shape {
            Shape::Whole => "Files",
            Shape::Explorer => "Explorer",
            Shape::Search => "Search",
        };
        let head = toolbar(&c)
            .px(px(4.))
            .child(div().flex_1().min_w_0().truncate().px(px(4.)).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(title));
        let head = if self.shape == Shape::Search { head } else { head
            .child(start("new-file", i!("file-plus"), "New file", false, cx))
            .child(start("new-folder", i!("folder-plus"), "New folder", true, cx))
            .child(key("dotfiles", if look.hidden { i!("eye") } else { i!("eye-off") }, if look.hidden { "Hide dotfiles" } else { "Show dotfiles" }).dim(Dim::Xs).on_click(|_, _, cx| set_look(cx, |l| l.hidden = !l.hidden)))
            .child(
                key("ignored", i!("package"), if look.ignored { "Hide ignored files (node_modules, build output)" } else { "Show ignored files (node_modules, build output)" })
                    .dim(Dim::Xs)
                    .when(look.ignored, |b| b.tint(c.tint))
                    .on_click(|_, _, cx| set_look(cx, |l| l.ignored = !l.ignored)),
            ) };
        let box_ = row()
            .h(px(30.))
            .px(px(8.))
            .gap(px(6.))
            .rounded(px(9.))
            .bg(c.well)
            .child(icon(i!("search"), 14., c.muted_fg))
            .child(div().flex_1().min_w_0().text_size(px(12.)).child(Input::new(&self.query).appearance(false)))
            .when(typed, |d| d.child(key("clear", i!("x"), "Clear").dim(Dim::Xs).size(px(20.)).on_click(cx.listener(|this, _, window, cx| this.clear(window, cx)))))
            .when(self.shape == Shape::Whole, |d| d.child(
                key("in-files", i!("text-search"), if self.in_files { "Searching the text of files - switch to names" } else { "Searching names - switch to the text of files" })
                    .dim(Dim::Xs)
                    .size(px(22.))
                    .look(if self.in_files { Look::Secondary } else { Look::Ghost })
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.in_files = !this.in_files;
                        let hint = if this.in_files { "Search in files" } else { "Find a file" };
                        this.query.update(cx, |q, cx| q.set_placeholder(hint, window, cx));
                        cx.notify();
                    })),
            ));
        let body = if self.shape == Shape::Search && self.needle.is_empty() {
            note("Finds a word in the text of every file here.", 12., &c).into_any_element()
        } else if self.needle.is_empty() {
            let lines = self.laid(cx);
            if let Some(path) = &self.reveal
                && let Some(at) = lines.iter().position(|l| matches!(l, Line::Entry { path: p, .. } if p == path))
            {
                self.scroll.scroll_to_item(at, ScrollStrategy::Nearest);
                self.reveal = None;
            }
            if let Some(at) = lines.iter().position(|l| matches!(l, Line::Naming { .. })) {
                self.scroll.scroll_to_item(at, ScrollStrategy::Nearest);
            }
            let unsaved = self.drafts.read(cx).unsaved(&self.project);
            let count = lines.len();
            let focused = self.walk.focus.is_focused(window);
            // Come to with the Tab key, it starts at the file on show.
            if focused && window.last_input_was_keyboard() && self.naming.is_none() {
                let there = |at: &String| lines.iter().any(|l| matches!(l, Line::Entry { path, .. } if path == at));
                if !self.walk.on.as_ref().is_some_and(there) {
                    let first = lines.iter().find_map(|l| if let Line::Entry { path, .. } = l { Some(path.clone()) } else { None });
                    self.walk.on = self.selected.clone().filter(there).or(first);
                }
            }
            div()
                .relative()
                .size_full()
                .overflow_hidden()
                .child(self.glider.ground(Ground::new(c.lift, 8.)))
                .child(
                    uniform_list("tree", count, cx.processor(move |this, range: std::ops::Range<usize>, window, cx| {
                        let c = colors(cx);
                        range.filter_map(|n| lines.get(n)).map(|line| this.line(line, focused, &unsaved, &c, window, cx)).collect::<Vec<_>>()
                    }))
                    .size_full()
                    .p(px(4.))
                    .track_scroll(&self.scroll),
                )
                .into_any_element()
        } else {
            let list = self.hit_list(cx);
            self.hits.look(window, list.len(), |n| hit_of(&list[n]), 0);
            let hold = self.hits.hold(div().id("found").role(Role::List).aria_label("What was found"), !list.is_empty()).on_key_down(cx.listener(Self::hits_key));
            hold.size_full().overflow_y_scroll().track_scroll(&self.hits_scroll).child(self.found(&c, cx)).into_any_element()
        };
        // A search has a list of its own to come to.
        let whole = self.shape != Shape::Search && self.needle.is_empty();
        col().size_full().min_h_0().bg(c.card).child(head).when(self.shape != Shape::Explorer, |d| d.child(div().w_full().p(px(4.)).border_b_1().border_color(c.border).child(box_).on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
            if e.keystroke.key == "escape" && !this.query.read(cx).value().is_empty() {
                cx.stop_propagation();
                this.clear(window, cx);
            }
        })))).child(
            self.walk
                .hold(div().id("tree-body"), whole)
                .flex_1()
                .min_h_0()
                .w_full()
                .role(Role::Tree)
                .aria_label(title)
                .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
                    if e.keystroke.key == "escape" && this.naming.take().is_some() {
                        cx.stop_propagation();
                        window.focus(&this.walk.focus, cx);
                        return cx.notify();
                    }
                    this.keys(e, window, cx);
                }))
                .child(body),
        )
    }
}

