//! The look at one file, with what is known of it, in the place of everything else; the tree of folders;
//! and the dialog that asks where something should go.

use super::{
    FILES, Library,
    shelf::{self, Folder, Record, above},
    stage::Stage,
    views::folder,
};
use crate::{
    coming,
    cursor::{self, Step},
    disk, float, i,
    ide::parts::{keys, sheet},
    pages::{failed, fetch},
    theme::{Colors, colors, px},
    ui::{self, Dim, Look, button, col, icon, key, row, time},
};
use gpui_kit::{component::input, prelude::FluentBuilder as _, *};
use std::collections::{BTreeSet, HashSet};

// ---- the tree of folders ----

pub(super) struct Branch<'a> {
    pub folder: &'a Folder,
    pub depth: usize,
    pub kids: bool,
    open: bool,
    /// Something in what is being moved, which cannot go inside itself.
    off: bool,
}

pub(super) fn branches<'a>(folders: &'a [Folder], open: &HashSet<String>, off: &BTreeSet<String>) -> Vec<Branch<'a>> {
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

/// Every folder there is, and whether the server has still to say.
pub(super) fn every(cx: &App) -> (Vec<Folder>, bool) {
    let path = format!("{FILES}/folders");
    let answer = fetch(&path, cx);
    let reading = answer.is_none() && failed(&path, cx).is_none();
    (answer.map(|a| shelf::folders(&a)).unwrap_or_default(), reading)
}

fn high() -> Pixels {
    px(if ui::narrow() { 40. } else { 27. })
}

/// The folders right under the top, before they are known.
pub(super) fn twigs_coming(c: &Colors) -> AnyElement {
    div().w_full().pl(px(30.)).children(coming::names("twig-coming", 4, high(), c)).into_any_element()
}

pub(super) fn twig(id: impl Into<ElementId>, depth: usize, on: bool, c: &Colors) -> Stateful<Div> {
    row()
        .id(id)
        .role(Role::TreeItem)
        .aria_selected(on)
        .w_full()
        .flex_shrink_0()
        .h(high())
        .pl(px(depth as f32 * 14.))
        .pr(px(8.))
        .gap(px(6.))
        .rounded(px(6.))
        .text_size(px(13.))
        .cursor_pointer()
        .hover(|s| s.bg(c.hover))
        .when(on, |d| d.bg(c.foreground.opacity(0.1)))
}

pub(super) fn root(on: bool, c: &Colors) -> Stateful<Div> {
    twig("root", 0, on, c).child(div().size(px(20.)).flex_shrink_0()).child(icon(i!("library"), 16., c.tint)).child(div().flex_1().truncate().child("Library"))
}

pub(super) fn chevron(branch: &Branch, c: &Colors, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let turned = crate::motion::follow(SharedString::from(format!("branch-{}", branch.folder.id)), if branch.open { 0.25 } else { 0. }, crate::motion::QUICK, window, cx);
    row().id("turn").justify_center().flex_shrink_0().size(px(20.)).when(branch.kids, |d| d.child(icon(i!("chevron-right"), 14., c.muted_fg).with_transformation(Transformation::rotate(percentage(turned)))))
}

pub(super) fn named(branch: &Branch, c: &Colors) -> [AnyElement; 2] {
    [folder(16., c).into_any_element(), div().flex_1().min_w_0().truncate().child(branch.folder.name.clone()).into_any_element()]
}

pub(super) fn turn(open: &mut HashSet<String>, id: &str) {
    if !open.remove(id) {
        open.insert(id.into());
    }
}

/// One of the folders as the keys go over them. The first is the top, which is always open.
#[derive(Clone)]
pub(super) struct Rung {
    pub id: Option<String>,
    depth: usize,
    kids: bool,
    open: bool,
}

pub(super) fn rungs(all: &[Branch]) -> Vec<Rung> {
    let top = Rung { id: None, depth: 0, kids: false, open: true };
    std::iter::once(top).chain(all.iter().map(|b| Rung { id: Some(b.folder.id.clone()), depth: b.depth, kids: b.kids, open: b.open })).collect()
}

/// What a key does among the folders.
#[derive(Debug, PartialEq)]
pub(super) enum Climb {
    /// The keys go to this one.
    To(usize),
    /// It opens, or shuts.
    Turn(String),
    Take,
}

pub(super) fn climb(key: &Keystroke, at: usize, all: &[Rung], cx: &App) -> Option<Climb> {
    let here = all.get(at)?;
    let turned = || here.id.clone().map(Climb::Turn);
    match cursor::step(key, Some(at), all.len(), cx)? {
        Step::To(n) => Some(Climb::To(n)),
        Step::Open => Some(Climb::Take),
        Step::In if here.kids && !here.open => turned(),
        Step::In => all.get(at + 1).filter(|next| next.depth > here.depth).map(|_| Climb::To(at + 1)),
        Step::Out if here.kids && here.open => turned(),
        Step::Out => all[..at].iter().rposition(|r| r.depth < here.depth).map(Climb::To),
        _ => None,
    }
}

impl Library {
    pub(super) fn send_to(&mut self, copy: bool, window: &mut Window, cx: &mut Context<Self>) {
        let items = self.picked();
        if items.is_empty() {
            return;
        }
        let (library, here) = (cx.entity().downgrade(), self.way.here.clone());
        let view = cx.new(|cx| {
            cx.observe(&crate::store::store(cx), |_, _, cx| cx.notify()).detach();
            Place { library, copy, items, open: HashSet::new(), shown: false, into: here, focus: cx.focus_handle().tab_stop(true), scroll: ScrollHandle::new() }
        });
        let focus = view.read(cx).focus.clone();
        window.defer(cx, move |window, cx| {
            float::view("library-place", None, 460., view.into(), window, cx);
            // The folders are what it is about.
            window.defer(cx, move |window, cx| window.focus(&focus, cx));
        });
    }

    pub(super) fn facts_of(&self, record: &Record, c: &Colors, cx: &mut Context<Self>) -> Div {
        let mut rows = vec![("Size", record.weight())];
        if record.path.is_some() {
            rows.push(("Where", record.where_it_is()));
        }
        rows.extend([("Modified", time::full(record.updated)), ("Created", time::full(record.created))]);
        col()
            .p(px(16.))
            .text_size(px(12.))
            .line_height(px(17.))
            .child(div().text_size(px(15.)).line_height(px(21.)).font_weight(FontWeight::SEMIBOLD).child(record.name.clone()))
            .child(div().text_color(c.muted_fg).child(record.kind()))
            .child(div().mt(px(14.)).pb(px(4.)).font_weight(FontWeight::SEMIBOLD).child("Information"))
            .children(rows.into_iter().map(|(label, value)| row().w_full().gap(px(10.)).py(px(5.)).border_t_1().border_color(c.border).child(div().flex_shrink_0().text_color(c.muted_fg).child(label)).child(div().flex_1().min_w_0().truncate().text_right().child(value))))
            .child(
                row()
                    .flex_wrap()
                    .mt(px(12.))
                    .gap(px(8.))
                    .child(button("rename-it", "Rename").glyph(i!("pencil")).look(Look::Outline).dim(Dim::Sm).on_click(cx.listener(|this, _, window, cx| {
                        this.widen(false, window, cx);
                        this.rename_picked(window, cx)
                    })))
                    .child(button("delete-it", "Delete").glyph(i!("trash")).look(Look::Danger).dim(Dim::Sm).on_click(cx.listener(|this, _, window, cx| this.remove(this.picked(), window, cx)))),
            )
    }

    // ---- the look at one file ----

    fn step(&mut self, by: isize, cx: &mut Context<Self>) {
        let files: Vec<Record> = self.items.iter().filter(|r| !r.folder).cloned().collect();
        let Some(now) = self.stage.as_ref().and_then(|s| files.iter().position(|r| r.id == s.read(cx).record.id)) else { return };
        if let Some(next) = now.checked_add_signed(by).and_then(|n| files.get(n)) {
            self.only(&next.id, cx);
            let place = self.place(Some(&next.id)).unwrap_or(0);
            self.reveal(place);
            self.strip.scroll_to_item(now.saturating_add_signed(by));
        }
    }

    pub(super) fn fill_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.full = !self.full;
        if window.is_fullscreen() != self.full {
            window.toggle_fullscreen();
        }
        window.focus(&self.stage_focus, cx);
        cx.notify();
    }

    /// Quick Look: one file in the place of everything else, with the others along its foot.
    pub(super) fn panel(&mut self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(stage) = self.stage.clone() else { return div().into_any_element() };
        let record = stage.read(cx).record.clone();
        let files: Vec<Record> = self.items.iter().filter(|r| !r.folder).cloned().collect();
        let (at, last, full, narrow) = (files.iter().position(|r| r.id == record.id).unwrap_or(0), files.len().saturating_sub(1), self.full, ui::narrow());
        let (tab, save) = (record.clone(), record.clone());
        let mut says = format!("{} \u{b7} {}", record.kind(), record.weight());
        if last > 0 {
            says += &format!(" \u{b7} {} of {}", at + 1, files.len());
        }
        let bar = row()
            .flex_shrink_0()
            .w_full()
            .px(px(if narrow { 10. } else { 16. }))
            .py(px(10.))
            .gap(px(4.))
            .border_b_1()
            .border_color(c.border)
            .child(key("shut", i!("x"), "Close Quick Look (Space)").dim(Dim::Md).on_click(cx.listener(|this, _, window, cx| {
                this.step_out(window, cx);
            })))
            .child(col().flex_1().min_w_0().px(px(6.)).child(div().truncate().text_size(px(15.)).line_height(px(21.)).font_weight(FontWeight::SEMIBOLD).child(record.name.clone())).child(div().truncate().text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).child(says)))
            .when(!narrow, |d| {
                d.child(key("open-out", i!("external-link"), if crate::platform::IS_WEB { "Open in a new tab" } else { "Open in its own program" }).dim(Dim::Md).on_click(cx.listener(move |this, _, _, cx| {
                    let (name, mime) = (tab.name.clone(), tab.mime.clone());
                    this.fetched(&tab, "Couldn't open that file", cx, move |bytes, cx| disk::show(&name, &mime, &bytes, cx))
                })))
                .child(key("fill", if full { i!("minimize") } else { i!("maximize") }, if full { "Exit full screen (Esc)" } else { "Full screen" }).dim(Dim::Md).on_click(cx.listener(|this, _, window, cx| this.fill_window(window, cx))))
            })
            .child(key("save-it", i!("download"), "Download").dim(Dim::Md).on_click(cx.listener(move |this, _, _, cx| this.download(std::slice::from_ref(&save), cx))))
            .child(key("facts", i!("info"), if self.facts { "Hide details" } else { "Details" }).dim(Dim::Md).look(if self.facts { Look::Secondary } else { Look::Ghost }).on_click(cx.listener(|this, _, _, cx| {
                this.facts = !this.facts;
                cx.notify();
            })))
            .when(!full, |d| d.child(button("attach", "Attach").glyph(i!("paperclip")).look(Look::Primary).dim(Dim::Md).ml(px(6.)).on_click(cx.listener(|this, _, window, cx| this.attach(this.chosen(), window, cx)))));
        let arrow = |id: &'static str, glyph, by: isize, cx: &mut Context<Self>| button(id, "").content(icon(glyph, 20., c.foreground)).look(Look::Secondary).size(px(40.)).skip().on_click(cx.listener(move |this, _, _, cx| this.step(by, cx)));
        let hover = |d: Div| d.absolute().top_0().bottom_0().flex().items_center().opacity(0.).group_hover("stage", |s| s.opacity(1.));
        let ring = ui::ring_in(c);
        let strip = (last > 0).then(|| self.strip_of(&files, at, c, cx));
        let facts = self.facts.then(|| {
            let side = div().id("known").flex_shrink_0().overflow_y_scroll().border_color(c.border).child(self.facts_of(&record, c, cx));
            if narrow { side.w_full().max_h(px(230.)).border_t_1() } else { side.w(px(264.)).h_full().border_l_1() }
        });
        let shown = div()
            .group("stage")
            .relative()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .child(stage)
            .when(!narrow && at > 0, |d| d.child(hover(div()).left(px(14.)).child(arrow("stage-before", i!("chevron-left"), -1, cx))))
            .when(!narrow && at < last, |d| d.child(hover(div()).right(px(14.)).child(arrow("stage-after", i!("chevron-right"), 1, cx))));
        col()
            .id("stage")
            .size_full()
            .min_h_0()
            .track_focus(&self.stage_focus)
            .focus_visible(move |s| s.shadow(ring))
            // The words of a file stand in a box of their own, which would hand Escape to the sheet.
            .capture_action(cx.listener(|this, _: &input::Escape, window, cx| {
                if this.step_out(window, cx) {
                    cx.stop_propagation();
                }
            }))
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
                let m = e.keystroke.modifiers;
                if m.control || m.platform || m.alt || this.naming.is_some() {
                    return;
                }
                let typed = e.keystroke.key_char.clone().unwrap_or_default();
                match e.keystroke.key.as_str() {
                    "left" => this.step(-1, cx),
                    "right" => this.step(1, cx),
                    "escape" | "space" => {
                        this.step_out(window, cx);
                    }
                    "enter" if !this.full => this.attach(this.chosen(), window, cx),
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
            .child(div().flex().when(narrow, |d| d.flex_col()).flex_1().min_h_0().w_full().child(shown).children(facts))
            .children(strip)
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
    focus: FocusHandle,
    scroll: ScrollHandle,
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
        let (folders, reading) = every(cx);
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
        let all = branches(&folders, &self.open, &off);
        let rungs = rungs(&all);
        for branch in all {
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
        lines.extend(reading.then(|| twigs_coming(&c)));
        // A folder that was here before it was picked up cannot be where it goes.
        let blocked = self.into.as_ref().is_some_and(|id| off.contains(id) || above(&folders, id).iter().any(|a| off.contains(a)));
        let ring = ui::ring_in(&c);
        col()
            .p(px(20.))
            .gap(px(12.))
            .child(sheet(i!("folder-input"), c.tint, format!("{verb} {what}"), &c).gap(px(8.)).child(div().text_size(px(13.5)).line_height(px(20.)).text_color(c.muted_fg).child(format!("Choose the folder to {} into.", verb.to_lowercase()))))
            .child(
                div()
                    .id("places")
                    .role(Role::Tree)
                    .aria_label("Folders")
                    .track_focus(&self.focus)
                    .focus_visible(move |s| s.shadow(ring))
                    .on_any_mouse_down(|_, window, _| window.prevent_default())
                    .on_key_down(cx.listener(move |this, e: &KeyDownEvent, window, cx| {
                        let at = rungs.iter().position(|r| r.id == this.into).unwrap_or(0);
                        match climb(&e.keystroke, at, &rungs, cx) {
                            Some(Climb::To(n)) => {
                                this.into = rungs[n].id.clone();
                                this.scroll.scroll_to_item(n);
                            }
                            Some(Climb::Turn(id)) => turn(&mut this.open, &id),
                            Some(Climb::Take) if !blocked => this.send(window, cx),
                            Some(Climb::Take) => {}
                            None => return,
                        }
                        cx.stop_propagation();
                        cx.notify();
                    }))
                    .flex()
                    .flex_col()
                    .gap(px(1.))
                    .max_h(px(360.))
                    .overflow_y_scroll()
                    .track_scroll(&self.scroll)
                    .rounded(px(12.))
                    .bg(c.well)
                    .p(px(6.))
                    .children(lines),
            )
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

    #[gpui_kit::test]
    fn the_keys_go_into_a_folder_and_out_to_what_holds_it(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            let rung = |id: Option<&str>, depth, kids, open| Rung { id: id.map(String::from), depth, kids, open };
            // The library, a folder that is open with one in it, and one that is shut.
            let all = [rung(None, 0, false, true), rung(Some("a"), 1, true, true), rung(Some("b"), 2, false, false), rung(Some("c"), 1, true, false)];
            let press = |key: &'static str, at| climb(&Keystroke::parse(key).unwrap(), at, &all, cx);
            assert_eq!([press("down", 1), press("right", 0), press("right", 1), press("left", 2)], [Some(Climb::To(2)), Some(Climb::To(1)), Some(Climb::To(2)), Some(Climb::To(1))]);
            assert_eq!([press("left", 1), press("right", 3), press("left", 3)], [Some(Climb::Turn("a".into())), Some(Climb::Turn("c".into())), Some(Climb::To(0))]);
            assert_eq!([press("enter", 2), press("right", 2), press("left", 0), press("escape", 1), press("x", 1)], [Some(Climb::Take), None, None, None, None]);
        });
    }
}
