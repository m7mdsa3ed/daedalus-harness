//! What stands beside the folder being looked at: the tree of folders, what is known of the
//! selection, and the look at one file. And the dialog that asks where something should go.

use super::{
    Carried, FILES, Library,
    shelf::{self, Folder, Record, above},
    stage::Stage,
};
use crate::{
    disk, float, i,
    ide::parts::{keys, sheet, toolbar},
    pages::fetch,
    theme::{Colors, colors, px},
    ui::{self, Dim, Look, button, col, fold, icon, key, row, time},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::collections::{BTreeSet, HashSet};

// ---- the tree of folders ----

struct Branch<'a> {
    folder: &'a Folder,
    depth: usize,
    kids: bool,
    open: bool,
    /// Something in what is being moved, which cannot go inside itself.
    off: bool,
}

fn branches<'a>(folders: &'a [Folder], open: &HashSet<String>, off: &BTreeSet<String>) -> Vec<Branch<'a>> {
    fn grow<'a>(under: Option<&str>, depth: usize, shut: bool, folders: &'a [Folder], open: &HashSet<String>, off: &BTreeSet<String>, out: &mut Vec<Branch<'a>>) {
        for folder in folders.iter().filter(|f| f.parent.as_deref() == under) {
            let kids = folders.iter().any(|f| f.parent.as_ref() == Some(&folder.id));
            let (is_open, off_now) = (open.contains(&folder.id), shut || off.contains(&folder.id));
            out.push(Branch { folder, depth, kids, open: is_open, off: off_now });
            if is_open && depth < 100 {
                grow(Some(&folder.id), depth + 1, off_now, folders, open, off, out);
            }
        }
    }
    let mut out = Vec::new();
    grow(None, 1, false, folders, open, off, &mut out);
    out
}

fn twig(id: impl Into<ElementId>, depth: usize, on: bool, c: &Colors) -> Stateful<Div> {
    row()
        .id(id)
        .role(Role::TreeItem)
        .aria_selected(on)
        .w_full()
        .h(px(if ui::narrow() { 40. } else { 28. }))
        .pl(px(depth as f32 * 24. + 4.))
        .pr(px(8.))
        .gap(px(4.))
        .rounded(px(6.))
        .text_size(px(13.5))
        .cursor_pointer()
        .hover(|s| s.bg(c.hover))
        .when(on, |d| d.bg(c.muted).font_weight(FontWeight::MEDIUM))
}

fn root(on: bool, c: &Colors) -> Stateful<Div> {
    twig("root", 0, on, c).child(div().size(px(20.)).flex_shrink_0()).child(icon(i!("library"), 16., c.muted_fg)).child(div().flex_1().truncate().child("Library"))
}

fn chevron(branch: &Branch, c: &Colors, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let turned = crate::motion::follow(SharedString::from(format!("branch-{}", branch.folder.id)), if branch.open { 0.25 } else { 0. }, crate::motion::QUICK, window, cx);
    row().id("turn").justify_center().flex_shrink_0().size(px(20.)).when(branch.kids, |d| d.child(icon(i!("chevron-right"), 14., c.muted_fg).with_transformation(Transformation::rotate(percentage(turned)))))
}

fn named(branch: &Branch, c: &Colors) -> [AnyElement; 2] {
    let glyph = if branch.open && branch.kids { i!("folder-open") } else { i!("folder") };
    [icon(glyph, 16., c.tint).into_any_element(), div().flex_1().min_w_0().truncate().child(branch.folder.name.clone()).into_any_element()]
}

fn turn(open: &mut HashSet<String>, id: &str) {
    if !open.remove(id) {
        open.insert(id.into());
    }
}

impl Library {
    pub(super) fn tree(&mut self, folders: &[Folder], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        // Where the reader is opens itself, once: shutting it by hand must stick.
        if self.shown_in_tree != self.way.here && !folders.is_empty() {
            self.shown_in_tree = self.way.here.clone();
            self.open.extend(self.way.here.as_ref().map(|id| above(folders, id)).unwrap_or_default());
        }
        let here = if self.searching() { None } else { Some(self.way.here.as_deref()) };
        let lit = c.primary.opacity(0.1);
        let takes = |d: Stateful<Div>, into: Option<String>, cx: &mut Context<Self>| {
            let over = into.clone();
            d.drag_over::<Carried>(move |s, _, _, _| s.bg(lit))
                .drag_over::<ExternalPaths>(move |s, _, _, _| s.bg(lit))
                .on_drop(cx.listener(move |this, carried: &Carried, window, cx| this.dropped(carried, into.clone(), window, cx)))
                .on_drop(cx.listener(move |this, paths: &ExternalPaths, _, cx| this.landed(paths, over.clone(), cx)))
        };
        let mut out = vec![takes(root(here == Some(None), c), None, cx).on_click(cx.listener(|this, _, window, cx| this.go(None, None, window, cx))).into_any_element()];
        for branch in branches(folders, &self.open, &BTreeSet::new()) {
            let (id, turned, kids) = (branch.folder.id.clone(), branch.folder.id.clone(), branch.kids);
            let chevron = chevron(&branch, c, window, cx).on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                turn(&mut this.open, &turned);
                cx.notify();
            }));
            let line = twig(SharedString::from(format!("twig-{id}")), branch.depth, here == Some(Some(&id)), c).child(chevron).children(named(&branch, c));
            out.push(
                takes(line, Some(id.clone()), cx)
                    .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                        if e.click_count() == 2 && kids {
                            turn(&mut this.open, &id);
                            return cx.notify();
                        }
                        this.go(Some(id.clone()), None, window, cx)
                    }))
                    .into_any_element(),
            );
        }
        col().id("branches").w_full().gap(px(1.)).role(Role::Tree).children(out).into_any_element()
    }

    pub(super) fn send_to(&mut self, copy: bool, window: &mut Window, cx: &mut Context<Self>) {
        let items = self.picked();
        if items.is_empty() {
            return;
        }
        let (library, here) = (cx.entity().downgrade(), self.way.here.clone());
        let view = cx.new(|cx| {
            cx.observe(&crate::store::store(cx), |_, _, cx| cx.notify()).detach();
            Place { library, copy, items, open: HashSet::new(), shown: false, into: here }
        });
        window.defer(cx, move |window, cx| float::view("library-place", None, 460., view.into(), window, cx));
    }

    // ---- what is known of what is selected ----

    fn acts(&self, picked: &[Record], cx: &mut Context<Self>) -> Option<AnyElement> {
        let one = if let [one] = picked { Some(one.clone()) } else { None };
        let small = |id: &'static str, label: &'static str, glyph| button(id, label).glyph(glyph).look(Look::Outline).dim(Dim::Sm);
        (!picked.is_empty()).then(|| {
            row()
                .flex_wrap()
                .gap(px(8.))
                .when_some(one.clone().filter(|r| r.folder), |d, r| d.child(small("open-it", "Open", i!("folder-open")).on_click(cx.listener(move |this, _, window, cx| this.go(Some(r.id.clone()), None, window, cx)))))
                .when(one.is_none() && picked.iter().any(|r| !r.folder), |d| {
                    d.child(small("download-them", "Download", i!("download")).on_click(cx.listener(|this, _, _, cx| {
                        let picked = this.picked();
                        this.download(&picked, cx)
                    })))
                })
                .when(one.is_some(), |d| d.child(small("rename-it", "Rename", i!("pencil")).on_click(cx.listener(|this, _, window, cx| {
                    this.wide = false;
                    this.rename_picked(window, cx)
                }))))
                .child(button("delete-them", "Delete").glyph(i!("trash")).look(Look::Danger).dim(Dim::Sm).on_click(cx.listener(|this, _, window, cx| this.remove(this.picked(), window, cx))))
                .into_any_element()
        })
    }

    fn facts(rows: Vec<(&'static str, String)>, c: &Colors) -> Div {
        col().gap(px(6.)).text_size(px(13.5)).line_height(px(19.)).children(rows.into_iter().map(|(label, value)| row().gap(px(12.)).child(div().flex_shrink_0().text_color(c.muted_fg).child(label)).child(div().flex_1().min_w_0().truncate().text_right().child(value))))
    }

    fn facts_of(record: &Record, c: &Colors) -> Div {
        let mut rows = vec![("Kind", record.kind()), (if record.folder { "Contains" } else { "Size" }, record.weight())];
        if record.path.is_some() {
            rows.push(("Where", record.where_it_is()));
        }
        rows.extend([("Modified", time::full(record.updated)), ("Created", time::full(record.created))]);
        Self::facts(rows, c)
    }

    pub(super) fn details(&mut self, picked: &[Record], folder: &str, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let acts = self.acts(picked, cx);
        let page = div().id("details").size_full().overflow_y_scroll();
        let Some(first) = picked.first() else {
            return page
                .child(
                    col()
                        .items_center()
                        .gap(px(8.))
                        .p(px(24.))
                        .text_center()
                        .text_size(px(13.5))
                        .text_color(c.muted_fg)
                        .child(icon(i!("folder"), 40., c.tint.opacity(0.7)))
                        .child(div().font_weight(FontWeight::MEDIUM).text_color(c.foreground).child(folder.to_string()))
                        .child(format!("{} \u{b7} select a file to preview it here", ui::plural(self.items.len(), "item"))),
                )
                .into_any_element();
        };
        let body = col().gap(px(12.)).p(px(12.));
        if picked.len() == 1 {
            return page
                .child(
                    body.child(row().justify_center().w_full().h(px(200.)).rounded(px(12.)).bg(c.muted).child(icon(i!("folder"), 48., c.tint.opacity(0.7))))
                        .child(div().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(first.name.clone()))
                        .child(Self::facts_of(first, c))
                        .children(acts),
                )
                .into_any_element();
        }
        let files: Vec<&Record> = picked.iter().filter(|r| !r.folder).collect();
        let faces: Vec<AnyElement> = picked.iter().take(9).map(|r| row().justify_center().size(px(96.)).rounded(px(10.)).overflow_hidden().bg(c.muted).child(self.face(r, 96., true, c, cx)).into_any_element()).collect();
        page.child(
            body.child(row().flex_wrap().gap(px(6.)).children(faces))
                .child(div().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(format!("{} items selected", picked.len())))
                .child(Self::facts(vec![("Folders", (picked.len() - files.len()).to_string()), ("Files", files.len().to_string()), ("Total size", shelf::bytes(files.iter().map(|r| r.size).sum()))], c))
                .children(acts),
        )
        .into_any_element()
    }

    // ---- the look at one file ----

    fn step(&mut self, by: isize, cx: &mut Context<Self>) {
        let files: Vec<Record> = self.items.iter().filter(|r| !r.folder).cloned().collect();
        let Some(now) = self.stage.as_ref().and_then(|s| files.iter().position(|r| r.id == s.read(cx).record.id)) else { return };
        if let Some(next) = now.checked_add_signed(by).and_then(|n| files.get(n)) {
            self.only(&next.id, cx);
            let place = self.place(Some(&next.id)).unwrap_or(0);
            self.scroll.scroll_to_item(place / if self.look.grid() { self.across() } else { 1 }, ScrollStrategy::Nearest);
            self.strip.scroll_to_item(now.saturating_add_signed(by));
        }
    }

    fn fill_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.full = !self.full;
        if window.is_fullscreen() != self.full {
            window.toggle_fullscreen();
        }
        window.focus(&self.stage_focus, cx);
        cx.notify();
    }

    /// The file selected, beside the listing or in its place, with what can be done about it.
    pub(super) fn panel(&mut self, wide: bool, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(stage) = self.stage.clone() else { return div().into_any_element() };
        let record = stage.read(cx).record.clone();
        let files: Vec<Record> = self.items.iter().filter(|r| !r.folder).cloned().collect();
        let (at, last, full) = (files.iter().position(|r| r.id == record.id).unwrap_or(0), files.len().saturating_sub(1), self.full);
        let (tab, save) = (record.clone(), record.clone());
        let bar = toolbar(c)
            .child(div().flex_1().min_w_0().truncate().px(px(4.)).text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(record.name.clone()))
            .when(files.len() > 1, |d| {
                d.child(div().px(px(4.)).text_size(px(13.)).text_color(c.muted_fg).child(format!("{}/{}", at + 1, files.len())))
                    .child(key("file-before", i!("chevron-left"), "Previous file (Left)").disabled(at == 0).on_click(cx.listener(|this, _, _, cx| this.step(-1, cx))))
                    .child(key("file-after", i!("chevron-right"), "Next file (Right)").disabled(at >= last).on_click(cx.listener(|this, _, _, cx| this.step(1, cx))))
            })
            .child(key("open-out", i!("external-link"), if crate::platform::IS_WEB { "Open in a new tab" } else { "Open in its own program" }).on_click(cx.listener(move |this, _, _, cx| {
                let (name, mime) = (tab.name.clone(), tab.mime.clone());
                this.fetched(&tab, "Couldn't open that file", cx, move |bytes, cx| disk::show(&name, &mime, &bytes, cx))
            })))
            .child(key("save-it", i!("download"), "Download").on_click(cx.listener(move |this, _, _, cx| this.download(std::slice::from_ref(&save), cx))))
            .child(div().mx(px(2.)).h(px(16.)).w(gpui_kit::px(1.)).bg(c.border))
            .when(!full, |d| d.child(key("widen", if wide { i!("panel-right") } else { i!("columns-2") }, if wide { "Back to the side panel (Esc)" } else { "Full width (Space)" }).look(if wide { Look::Secondary } else { Look::Ghost }).on_click(cx.listener(move |this, _, window, cx| this.widen(!wide, window, cx)))))
            .child(key("fill", if full { i!("minimize") } else { i!("maximize") }, if full { "Exit full screen (Esc)" } else { "Full screen" }).look(if full { Look::Secondary } else { Look::Ghost }).on_click(cx.listener(|this, _, window, cx| this.fill_window(window, cx))))
            .when(wide && !full, |d| d.child(key("shut", i!("x"), "Close the preview (Esc)").on_click(cx.listener(|this, _, window, cx| this.widen(false, window, cx)))));
        let arrow = |id: &'static str, glyph, by: isize, cx: &mut Context<Self>| button(id, "").content(icon(glyph, 20., c.foreground)).look(Look::Secondary).size(px(40.)).on_click(cx.listener(move |this, _, _, cx| this.step(by, cx)));
        let hover = |d: Div| d.absolute().top_0().bottom_0().flex().items_center().opacity(0.).group_hover("stage", |s| s.opacity(1.));
        let strip = (wide && files.len() > 1).then(|| {
            let faces: Vec<AnyElement> = files
                .iter()
                .enumerate()
                .map(|(n, r)| {
                    let (on, id) = (n == at, r.id.clone());
                    row()
                        .id(("strip", n))
                        .justify_center()
                        .flex_shrink_0()
                        .size(px(56.))
                        .overflow_hidden()
                        .rounded(px(10.))
                        .border_2()
                        .border_color(if on { c.primary } else { transparent_black() })
                        .bg(c.muted)
                        .cursor_pointer()
                        .when(!on, |d| d.opacity(0.7).hover(|s| s.opacity(1.)))
                        .tooltip(ui::tip_of(r.name.clone()))
                        .child(self.face(r, 56., true, c, cx))
                        .on_click(cx.listener(move |this, _, _, cx| this.only(&id, cx)))
                        .into_any_element()
                })
                .collect();
            div().id("strip").flex().flex_shrink_0().w_full().gap(px(6.)).p(px(8.)).overflow_x_scroll().track_scroll(&self.strip).border_t_1().border_color(c.border).children(faces)
        });
        let facts = (!full).then(|| {
            let open = self.facts.unwrap_or(!wide);
            let acts = self.acts(std::slice::from_ref(&record), cx);
            let turned = crate::motion::follow("facts-turn", if open { 0.25 } else { 0. }, crate::motion::QUICK, window, cx);
            let inside = col().gap(px(12.)).px(px(12.)).pb(px(12.)).child(Self::facts_of(&record, c)).children(acts);
            col()
                .flex_shrink_0()
                .w_full()
                .border_t_1()
                .border_color(c.border)
                .child(
                    row()
                        .id("facts")
                        .gap(px(6.))
                        .px(px(12.))
                        .py(px(8.))
                        .text_size(px(13.5))
                        .text_color(c.muted_fg)
                        .cursor_pointer()
                        .hover(|s| s.text_color(c.foreground))
                        .child(icon(i!("chevron-right"), 14., c.muted_fg).with_transformation(Transformation::rotate(percentage(turned))))
                        .child(format!("{} \u{b7} {}", record.kind(), shelf::bytes(record.size)))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.facts = Some(!open);
                            cx.notify();
                        })),
                )
                .children(fold("facts-fold", open, window, cx, move |_, _| inside.into_any_element()))
        });
        col()
            .id("stage")
            .size_full()
            .min_h_0()
            .bg(c.background)
            .track_focus(&self.stage_focus)
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
                let m = e.keystroke.modifiers;
                if m.control || m.platform || m.alt || this.naming.is_some() {
                    return;
                }
                let typed = e.keystroke.key_char.clone().unwrap_or_default();
                match e.keystroke.key.as_str() {
                    "left" => this.step(-1, cx),
                    "right" => this.step(1, cx),
                    "escape" if this.full => this.fill_window(window, cx),
                    "escape" if this.wide => this.widen(false, window, cx),
                    _ => {
                        let taken = this.stage.clone().is_some_and(|s: Entity<Stage>| s.update(cx, |s, cx| s.pressed(&typed, cx)));
                        if !taken {
                            return;
                        }
                    }
                }
                cx.stop_propagation();
            }))
            .child(bar)
            .child(
                div()
                    .group("stage")
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .child(stage)
                    .when(wide && at > 0, |d| d.child(hover(div()).left(px(12.)).child(arrow("stage-before", i!("chevron-left"), -1, cx))))
                    .when(wide && at < last, |d| d.child(hover(div()).right(px(12.)).child(arrow("stage-after", i!("chevron-right"), 1, cx)))),
            )
            .children(strip)
            .children(facts)
            .into_any_element()
    }
}

// ---- where something should go ----

/// "Move to" and "Copy to": the tree, to choose from. A folder and what is in it are not offered as
/// places for itself.
struct Place {
    library: WeakEntity<Library>,
    copy: bool,
    items: Vec<Record>,
    open: HashSet<String>,
    shown: bool,
    into: Option<String>,
}

impl Place {
    fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (ids, into, copy, library) = (self.items.iter().map(|r| r.id.clone()).collect(), self.into.clone(), self.copy, self.library.clone());
        window.defer(cx, move |window, cx| {
            float::close(window, cx);
            let _ = library.update(cx, |this, cx| {
                window.focus(&this.focus, cx);
                if copy { this.copy_to(ids, into, "Couldn't copy everything", cx) } else { this.move_to(ids, into, cx) }
            });
        });
    }
}

impl Render for Place {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let folders = fetch(&format!("{FILES}/folders"), cx).map(|a| shelf::folders(&a)).unwrap_or_default();
        if !self.shown && !folders.is_empty() {
            self.shown = true;
            self.open.extend(self.into.as_ref().map(|id| above(&folders, id)).unwrap_or_default());
        }
        let off: BTreeSet<String> = self.items.iter().filter(|r| r.folder).map(|r| r.id.clone()).collect();
        let verb = if self.copy { "Copy" } else { "Move" };
        let what = if let [one] = self.items.as_slice() { format!("\u{201c}{}\u{201d}", one.name) } else { format!("{} items", self.items.len()) };
        let mut lines = vec![root(self.into.is_none(), &c)
            .on_click(cx.listener(|this, _, _, cx| {
                this.into = None;
                cx.notify();
            }))
            .into_any_element()];
        for branch in branches(&folders, &self.open, &off) {
            let (id, turned, shut) = (branch.folder.id.clone(), branch.folder.id.clone(), branch.off);
            let chevron = chevron(&branch, &c, window, cx).on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                turn(&mut this.open, &turned);
                cx.notify();
            }));
            lines.push(
                twig(SharedString::from(format!("place-{id}")), branch.depth, self.into.as_ref() == Some(&id), &c)
                    .when(shut, |d| d.opacity(0.4).cursor_not_allowed())
                    .child(chevron)
                    .children(named(&branch, &c))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !shut {
                            this.into = Some(id.clone());
                            cx.notify();
                        }
                    }))
                    .into_any_element(),
            );
        }
        // A folder that was here before it was picked up cannot be where it goes.
        let blocked = self.into.as_ref().is_some_and(|id| off.contains(id) || above(&folders, id).iter().any(|a| off.contains(a)));
        col()
            .p(px(20.))
            .gap(px(12.))
            .child(sheet(i!("folder-input"), c.tint, format!("{verb} {what}"), &c).gap(px(8.)).child(div().text_size(px(13.5)).line_height(px(20.)).text_color(c.muted_fg).child(format!("Choose the folder to {} into.", verb.to_lowercase()))))
            .child(div().id("places").max_h(px(360.)).overflow_y_scroll().rounded(px(12.)).bg(c.well).p(px(6.)).child(col().gap(px(1.)).children(lines)))
            .child(keys(button("send", format!("{verb} here")).look(Look::Primary).dim(Dim::Md).disabled(blocked).on_click(cx.listener(|this, _, window, cx| this.send(window, cx)))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_folder_is_no_place_for_itself_or_for_what_holds_it() {
        let f = |id: &str, parent: Option<&str>| Folder { id: id.into(), parent: parent.map(Into::into), name: id.into() };
        let folders = [f("a", None), f("b", Some("a")), f("c", Some("b")), f("d", None)];
        let open = HashSet::from(["a".to_string(), "b".to_string()]);
        let seen: Vec<(&str, usize, bool)> = branches(&folders, &open, &BTreeSet::from(["b".to_string()])).iter().map(|b| (b.folder.id.as_str(), b.depth, b.off)).collect();
        assert_eq!(seen, [("a", 1, false), ("b", 2, true), ("c", 3, true), ("d", 1, false)]);
        assert_eq!(branches(&folders, &HashSet::new(), &BTreeSet::new()).len(), 2);
    }
}
