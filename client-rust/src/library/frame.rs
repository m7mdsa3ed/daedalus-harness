//! What stands round the folder being looked at: the sidebar with every folder there is, the toolbar,
//! the way here along the foot, and the line that attaches.

use super::{
    Carried, Library, attach_words,
    shelf::{self, Record, SORTS, VIEWS, View, above},
    side::{Climb, branches, chevron, climb, every, named, root, rungs, turn, twig, twigs_coming},
    views::folder,
};
use crate::{
    chips::press,
    float::{From, Item, Menu},
    i,
    sheet,
    theme::{Colors, mix, px},
    ui::{self, Button, Dim, Input, Look, button, col, icon, key, row},
};
use gpui_kit::{
    component::{input, slider::Slider},
    prelude::FluentBuilder as _,
    *,
};
use std::{collections::BTreeSet, rc::Rc};

/// Narrower than this the sidebar is left out, whatever was asked for.
pub(super) const SIDEBAR_ROOM: f32 = 720.;
const SIDEBAR: f32 = 204.;

fn shut() -> Button {
    key("sheet-close", i!("x"), "Close (Esc)").on_click(|_, window, cx| sheet::leave(window, cx))
}

impl Library {
    /// Things let go of over a place go into it.
    fn takes(d: Stateful<Div>, into: Option<String>, c: &Colors, cx: &mut Context<Self>) -> Stateful<Div> {
        let (over, lit) = (into.clone(), c.tint.opacity(0.16));
        d.drag_over::<Carried>(move |s, _, _, _| s.bg(lit))
            .drag_over::<ExternalPaths>(move |s, _, _, _| s.bg(lit))
            .on_drop(cx.listener(move |this, carried: &Carried, window, cx| this.dropped(carried, into.clone(), window, cx)))
            .on_drop(cx.listener(move |this, paths: &ExternalPaths, _, cx| this.landed(paths, over.clone(), cx)))
    }

    pub(super) fn sidebar(&mut self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let (folders, reading) = every(cx);
        // Where the reader is opens itself, once: shutting it by hand must stick.
        if self.shown_in_tree != self.way.here && !folders.is_empty() {
            self.shown_in_tree = self.way.here.clone();
            self.open.extend(self.way.here.as_ref().map(|id| above(&folders, id)).unwrap_or_default());
        }
        let here = if self.searching() { None } else { Some(self.way.here.clone()) };
        let all = branches(&folders, &self.open, &BTreeSet::new());
        let rungs = rungs(&all);
        // The one the keys are on, which need not be the one that is open.
        let place = |this: &Self| this.tree_at.clone().unwrap_or_else(|| this.way.here.clone());
        let keyed = (self.tree_focus.is_focused(window) && window.last_input_was_keyboard()).then(|| rungs.iter().map(|r| &r.id).find(|id| **id == place(&*self)).cloned().flatten());
        let lit = |id: Option<&String>, d: Stateful<Div>| d.when(keyed.as_ref().is_some_and(|at| at.as_ref() == id), |d| d.shadow(ui::ring_in(c)));
        let mut lines = vec![Self::takes(lit(None, root(here == Some(None), c)), None, c, cx).on_click(cx.listener(|this, _, window, cx| this.go(None, None, window, cx))).into_any_element()];
        for branch in all {
            let (id, turned, kids) = (branch.folder.id.clone(), branch.folder.id.clone(), branch.kids);
            let chevron = chevron(&branch, c, window, cx).on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                turn(&mut this.open, &turned);
                cx.notify();
            }));
            let line = twig(SharedString::from(format!("twig-{id}")), branch.depth, here == Some(Some(id.clone())), c).child(chevron).children(named(&branch, c));
            lines.push(
                Self::takes(lit(Some(&id), line), Some(id.clone()), c, cx)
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
        lines.extend(reading.then(|| twigs_coming(c)));
        col()
            .flex_shrink_0()
            .w(px(SIDEBAR))
            .h_full()
            // The sheet's corners, less its border: what is in it is not cut to them.
            .rounded_l(px(21.))
            .bg(c.chrome)
            .border_r_1()
            .border_color(c.border)
            .child(row().flex_shrink_0().h(px(52.)).px(px(18.)).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child("Locations"))
            .child(
                div()
                    .id("folders")
                    .role(Role::Tree)
                    .aria_label("Locations")
                    .track_focus(&self.tree_focus)
                    // A press here is about a folder, and the keys go to what is in it.
                    .on_any_mouse_down(|_, window, _| window.prevent_default())
                    .on_key_down(cx.listener(move |this, e: &KeyDownEvent, window, cx| {
                        let at = rungs.iter().position(|r| r.id == place(this)).unwrap_or(0);
                        match climb(&e.keystroke, at, &rungs, cx) {
                            Some(Climb::To(n)) => {
                                this.tree_at = Some(rungs[n].id.clone());
                                this.tree_scroll.scroll_to_item(n);
                            }
                            Some(Climb::Turn(id)) => turn(&mut this.open, &id),
                            Some(Climb::Take) => this.go(rungs[at].id.clone(), None, window, cx),
                            None => return,
                        }
                        cx.stop_propagation();
                        cx.notify();
                    }))
                    .flex()
                    .flex_col()
                    .gap(px(1.))
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .overflow_y_scroll()
                    .track_scroll(&self.tree_scroll)
                    .px(px(8.))
                    .pb(px(8.))
                    .children(lines),
            )
            .into_any_element()
    }

    fn view_menu(this: &WeakEntity<Self>, menu: Menu, cx: &App) -> Menu {
        let Some(held) = this.upgrade() else { return menu };
        let look = held.read(cx).look.clone();
        let turn = |label: &'static str, on: bool, f: Rc<dyn Fn(&mut shelf::Look)>| {
            let this = this.clone();
            Item::new(label).checked(on).stays().on_click(move |_, _, cx| {
                let _ = this.update(cx, |this, cx| this.set_look(cx, |l| f(l)));
            })
        };
        let menu = SORTS.into_iter().fold(menu.width(204.).label("Sort by"), |menu, (sort, label)| menu.item(turn(label, look.sort == sort, Rc::new(move |l| l.sort = sort))));
        menu.separator().item(turn("Descending", look.desc, Rc::new(|l| l.desc = !l.desc)))
    }

    fn search(&self, narrow: bool, c: &Colors, cx: &mut Context<Self>) -> Div {
        let typed = !self.query.read(cx).value().is_empty();
        row()
            .h(px(if narrow { 34. } else { 28. }))
            .px(px(10.))
            .gap(px(6.))
            .rounded_full()
            .bg(c.well)
            .border_1()
            .border_color(c.rim)
            .map(|d| if narrow { d.w_full() } else { d.w(px(184.)).flex_shrink_0() })
            .child(icon(i!("search"), 14., c.muted_fg))
            .child(div().flex_1().min_w_0().text_size(px(13.)).child(Input::new(&self.query).appearance(false)))
            .when(typed, |d| d.child(key("clear-search", i!("x"), "Clear search").dim(Dim::Xs).size(px(18.)).on_click(cx.listener(|this, _, window, cx| this.clear_search(window, cx)))))
            // With words in it Escape is the box's, and without any it is the sheet's.
            .capture_action(cx.listener(|this, _: &input::Escape, window, cx| {
                if !this.query.read(cx).value().is_empty() {
                    cx.stop_propagation();
                    this.clear_search(window, cx);
                }
            }))
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
                if e.keystroke.key == "down" {
                    cx.stop_propagation();
                    window.focus(&this.focus, cx);
                }
            }))
    }

    /// `reading` is while the folder has still to come, and its name with it.
    pub(super) fn toolbar(&mut self, name: &str, reading: bool, room: f32, sidebar: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let (away, narrow, view) = (self.searching(), ui::narrow(), self.view());
        let title = if away { "Searching \u{201c}Library\u{201d}".to_string() } else { name.to_string() };
        let (sorts, uploads, acts) = (cx.entity().downgrade(), cx.entity().downgrade(), cx.entity().downgrade());
        let there: Vec<_> = VIEWS.into_iter().filter(|v| !narrow || matches!(v.0, View::Icons | View::List)).collect();
        let (each, turned) = (there.iter().map(|v| v.0).collect::<Vec<_>>(), cx.entity().downgrade());
        let views = row().id("views").role(Role::RadioGroup).aria_label("View").flex_shrink_0().p(px(2.)).gap(px(1.)).rounded_full().bg(c.lift);
        let views = press::choices(views, each.iter().position(|v| *v == view), each.len(), c, move |n, _, cx| {
            let _ = turned.update(cx, |this, cx| this.set_look(cx, |l| l.view = each[n]));
        });
        let views = views.children(there.into_iter().map(|(which, id, glyph, tip)| {
            let on = view == which;
            row()
                .id(id)
                .role(Role::RadioButton)
                .aria_label(tip)
                .aria_selected(on)
                .justify_center()
                .w(px(if narrow { 34. } else { 30. }))
                .h(px(if narrow { 30. } else { 24. }))
                .rounded_full()
                .cursor_pointer()
                .when(on, |d| d.bg(if c.dark { mix(c.popover, 86., c.foreground) } else { white() }).shadow(ui::shadow_edge()))
                .tooltip(ui::tip_of(tip))
                .child(icon(glyph, 15., if on { c.foreground } else { c.muted_fg }))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.set_look(cx, |l| l.view = which);
                    window.focus(&this.focus, cx);
                    if let Some(at) = this.place(this.at.as_deref()) {
                        this.reveal(at);
                    }
                }))
        }));
        let upload = key("upload", i!("upload"), "Upload").disabled(away).menu_from(From::TopRight, move |menu, _, _| {
            let item = |label: &'static str, glyph, folder: bool| {
                let this = uploads.clone();
                Item::new(label).glyph(glyph).on_click(move |_, _, cx| {
                    let _ = this.update(cx, |this, cx| this.pick_files(folder, cx));
                })
            };
            menu.width(180.).item(item("Files\u{2026}", i!("upload"), false)).item(item("A folder\u{2026}", i!("folder-up"), true))
        });
        let tools = row()
            .flex_shrink_0()
            .gap(px(2.))
            .child(key("new-folder", i!("folder-plus"), "New folder").disabled(away).on_click(cx.listener(|this, _, window, cx| this.new_folder(window, cx))))
            .child(upload)
            .child(key("sort", i!("arrow-up-down"), "Sort by").menu_from(From::TopRight, move |menu, _, cx| Self::view_menu(&sorts, menu, cx)))
            .child(key("acts", i!("ellipsis"), "Actions").menu_from(From::TopRight, move |menu, _, cx| Self::menu(&acts, menu, cx)));
        let unnamed = reading && !away && self.way.here.is_some();
        let words = div().flex_1().min_w_0().truncate().px(px(4.)).text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).map(|d| if unnamed { d.child(ui::skeleton("title-coming", 120., 14., c)) } else { d.child(title) });
        let bar = row().flex_shrink_0().w_full().h(px(52.)).gap(px(4.)).border_color(c.border);
        if narrow {
            let lead = if self.way.here.is_some() && !away { Some(key("up", i!("chevron-left"), "Up a folder").on_click(cx.listener(|this, _, window, cx| this.up(window, cx)))) } else { None };
            return col()
                .flex_shrink_0()
                .w_full()
                .px(px(12.))
                .pb(px(10.))
                .gap(px(4.))
                .border_b_1()
                .border_color(c.border)
                .child(bar.children(lead).child(words).child(tools).child(shut()))
                .child(row().w_full().gap(px(8.)).child(div().flex_1().min_w_0().child(self.search(true, c, cx))).child(views))
                .into_any_element();
        }
        bar.border_b_1()
            .px(px(12.))
            .when(room >= SIDEBAR_ROOM, |d| d.child(key("sidebar", i!("panel-left"), if sidebar { "Hide the sidebar" } else { "Show the sidebar" }).on_click(cx.listener(|this, _, _, cx| this.set_look(cx, |l| l.sidebar = !l.sidebar)))))
            .child(key("back", i!("chevron-left"), "Back (Alt+Left)").disabled(self.way.back.is_empty()).on_click(cx.listener(|this, _, window, cx| this.walk(false, window, cx))))
            .child(key("forward", i!("chevron-right"), "Forward (Alt+Right)").disabled(self.way.on.is_empty()).on_click(cx.listener(|this, _, window, cx| this.walk(true, window, cx))))
            .child(words)
            .child(views)
            .child(div().w(px(6.)))
            .child(tools)
            .child(div().w(px(6.)))
            .child(self.search(false, c, cx))
            .child(shut())
            .into_any_element()
    }

    /// The way here from the top, with what is selected at its end.
    fn path(&mut self, steps: Vec<(Option<String>, String)>, picked: &[Record], c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let mut parts: Vec<AnyElement> = Vec::new();
        for (n, (id, name)) in steps.into_iter().enumerate() {
            if n > 0 {
                parts.push(icon(i!("chevron-right"), 11., c.muted_fg).into_any_element());
            }
            let mark = if id.is_none() { icon(i!("library"), 13., c.muted_fg).into_any_element() } else { folder(14., c).into_any_element() };
            let step = press::stop(row().id(("step", n)), c).role(Role::Link).aria_label(name.clone()).min_w_0().gap(px(5.)).px(px(4.)).rounded(px(4.)).cursor_pointer().hover(|s| s.text_color(c.foreground)).child(mark).child(div().truncate().child(name));
            parts.push(Self::takes(step, id.clone(), c, cx).on_click(cx.listener(move |this, _, window, cx| this.go(id.clone(), None, window, cx))).into_any_element());
        }
        if let [one] = picked {
            let face = self.face(one, 14., false, c, cx);
            parts.push(icon(i!("chevron-right"), 11., c.muted_fg).into_any_element());
            parts.push(row().min_w_0().gap(px(5.)).px(px(4.)).child(face).child(div().truncate().child(one.name.clone())).into_any_element());
        }
        row().flex_shrink_0().w_full().h(px(26.)).px(px(12.)).gap(px(2.)).overflow_hidden().border_t_1().border_color(c.border).text_size(px(11.5)).text_color(c.muted_fg).children(parts).into_any_element()
    }

    pub(super) fn foot(&mut self, steps: Vec<(Option<String>, String)>, picked: &[Record], reading: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let (narrow, files) = (ui::narrow(), picked.iter().filter(|r| !r.folder).count());
        let size: i64 = picked.iter().filter(|r| !r.folder).map(|r| r.size).sum();
        let mut words = if picked.is_empty() { ui::plural(self.items.len(), "item") } else { format!("{} of {} selected", picked.len(), self.items.len()) };
        if size > 0 {
            words += &format!(", {}", shelf::bytes(size));
        }
        let path = (!narrow && !self.searching()).then(|| self.path(steps, picked, c, cx));
        let clip = self.clip.as_ref().map(|clip| format!("{} {}", ui::plural(clip.items.len(), "item"), if clip.cut { "cut" } else { "copied" }));
        let line = row()
            .flex_shrink_0()
            .w_full()
            .h(px(48.))
            .px(px(14.))
            .gap(px(10.))
            .border_t_1()
            .border_color(c.border)
            .text_size(px(12.))
            .text_color(c.muted_fg)
            .map(|d| if reading { d.child(ui::skeleton("count-coming", 48., 11., c)) } else { d.child(div().min_w_0().truncate().child(words)) })
            .children(self.uploading.map(|(done, total)| row().flex_shrink_0().gap(px(6.)).text_color(c.foreground).child(ui::spinner(12., c.muted_fg)).child(format!("Uploading {} of {total}\u{2026}", (done + 1).min(total)))))
            .children(clip.map(|said| {
                row()
                    .flex_shrink_0()
                    .gap(px(4.))
                    .when(!narrow, |d| d.child(said))
                    .when(!self.searching(), |d| d.child(button("paste-here", "Paste").look(Look::Outline).dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| this.paste(this.way.here.clone(), cx)))))
                    .child(key("clear-clip", i!("x"), "Forget it").dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| {
                        this.clip = None;
                        cx.notify();
                    })))
            }))
            .child(div().flex_1())
            .when(!narrow && self.view() == View::Icons, |d| d.child(div().flex_shrink_0().w(px(96.)).mr(px(8.)).child(Slider::new(&self.slider))))
            .when(!narrow, |d| d.child(button("cancel", "Cancel").look(Look::Outline).dim(Dim::Sm).on_click(|_, window, cx| sheet::leave(window, cx))))
            .child(button("attach", attach_words(files)).look(Look::Primary).dim(Dim::Sm).disabled(files == 0).on_click(cx.listener(|this, _, window, cx| this.attach(this.chosen(), window, cx))));
        col().flex_shrink_0().w_full().children(path).child(line).into_any_element()
    }
}
