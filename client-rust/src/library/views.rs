//! The folder being looked at, four ways: as icons, as a list, as columns that lead from folder to
//! folder, and as a gallery with one file large over the others. Only what is in sight is drawn.

use super::{Carried, Library, Peek, shelf::{Record, Sort, View}};
use crate::{
    chips::press,
    coming,
    float::Contextual as _,
    i,
    ide::parts::trouble,
    theme::{Colors, MONO, colors, mix, px},
    ui::{self, Dim, Input, Look, button, col, icon, row, time},
};
use gpui_kit::{component::input, prelude::FluentBuilder as _, *};
use std::{ops::Range, rc::Rc};

const COLUMN: f32 = 232.;

/// How many icons stand side by side.
pub(super) fn icons_across(room: f32, size: f32) -> usize {
    ((room - 24.) / (size + 36.)).floor().max(1.) as usize
}

/// Where an arrow leads among things standing in rows of this many.
pub(super) fn beside(at: Option<usize>, count: usize, across: usize, key: &str) -> Option<usize> {
    let last = count.checked_sub(1)?;
    let Some(n) = at else { return matches!(key, "up" | "down" | "left" | "right" | "home" | "end" | "pageup" | "pagedown").then_some(if key == "end" { last } else { 0 }) };
    let up = |by: usize| if n >= by * across { n - by * across } else { n % across };
    let to = match key {
        "down" => n + across,
        "up" => up(1),
        "right" => n + 1,
        "left" => n.saturating_sub(1),
        "home" => 0,
        "end" => last,
        "pagedown" => n + across * 5,
        "pageup" => up(5),
        _ => return None,
    };
    Some(to.min(last))
}

fn tone(record: &Record, c: &Colors) -> Hsla {
    match record.mime.split('/').next().unwrap_or_default() {
        "image" => c.kind_fetch,
        "video" => c.kind_move,
        "audio" => c.kind_think,
        _ if record.mime == "application/pdf" => c.kind_delete,
        _ if record.is_text() => c.kind_read,
        _ => c.muted_fg,
    }
}

/// A folder, as wide as it is asked to be, in the theme's own colour.
pub(super) fn folder(wide: f32, c: &Colors) -> Div {
    let high = wide * 0.78;
    let round = px((wide * 0.08).max(1.5));
    let (back, top, foot) = (mix(c.tint, 62., c.background), mix(c.tint, 34., c.background), mix(c.tint, 46., c.background));
    div()
        .relative()
        .flex_shrink_0()
        .w(px(wide))
        .h(px(high))
        .child(div().absolute().top_0().left_0().w(px(wide * 0.44)).h(px(high * 0.4)).rounded(round).bg(back))
        .child(div().absolute().top(px(high * 0.1)).left_0().right_0().h(px(high * 0.4)).rounded(round).bg(back))
        .child(div().absolute().top(px(high * 0.2)).left_0().right_0().bottom_0().rounded(round).bg(linear_gradient(180., linear_color_stop(top, 0.), linear_color_stop(foot, 1.))))
}

impl Library {
    /// The view that is drawn: what was asked for, where there is room for it and it means something.
    pub(super) fn view(&self) -> View {
        match self.look.view {
            View::Columns if self.searching() => View::List,
            View::Columns | View::Gallery if ui::narrow() => View::Icons,
            view => view,
        }
    }

    fn room(&self) -> f32 {
        if self.list_room.width() == 0. { 900. } else { self.list_room.width() }
    }

    /// An icon's size. A phone has room for three across.
    fn icon_size(&self) -> f32 {
        if ui::narrow() { self.look.size.min(76.) } else { self.look.size }
    }

    pub(super) fn across(&self) -> usize {
        if self.view() == View::Icons { icons_across(self.room(), self.icon_size()) } else { 1 }
    }

    /// Each folder is scrolled by itself, and stays where it was left.
    fn scroll_of(&mut self, folder: Option<&str>) -> UniformListScrollHandle {
        self.scrolls.entry(folder.map(String::from)).or_insert_with(UniformListScrollHandle::new).clone()
    }

    fn scroll_here(&mut self) -> UniformListScrollHandle {
        let place = if self.searching() { Some(super::FOUND.to_string()) } else { self.way.here.clone() };
        self.scroll_of(place.as_deref())
    }

    /// Scroll no further than it takes to have this one in sight.
    pub(super) fn reveal(&mut self, n: usize) {
        if self.view() == View::Gallery {
            return self.strip.scroll_to_item(n);
        }
        let across = self.across();
        self.scroll_here().scroll_to_item(n / across, ScrollStrategy::Nearest);
    }

    /// What a thing answers to, however it is drawn.
    fn item(&self, record: &Record, c: &Colors, cx: &mut Context<Self>) -> Stateful<Div> {
        let on = self.selected.contains(&record.id);
        let ids: Vec<String> = if on { self.picked().into_iter().map(|r| r.id).collect() } else { vec![record.id.clone()] };
        let carried = Carried(ids, record.name.clone());
        let naming = self.naming.as_ref().is_some_and(|n| n.id == record.id);
        let this = cx.entity().downgrade();
        let (pressed, pointed, taken) = (record.clone(), record.clone(), record.id.clone());
        let (into, over) = (record.id.clone(), record.id.clone());
        let here = self.at.as_ref() == Some(&record.id);
        let seat = self.seat.clone();
        div()
            .id(SharedString::from(record.id.clone()))
            .role(Role::ListBoxOption)
            .aria_label(record.name.clone())
            .aria_selected(on)
            .when(here, |d| d.child(canvas(move |bounds, _, _| seat.set(bounds), |_, _, _, _| {}).absolute().inset_0()))
            // What is selected is seen by its ground.
            .when(here && !on && self.keyed, |d| d.shadow(ui::ring_in(c)))
            .when(self.clip.as_ref().is_some_and(|clip| clip.cut && clip.items.iter().any(|r| r.id == record.id)), |d| d.opacity(0.45))
            .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                cx.stop_propagation();
                if this.naming.is_none() {
                    this.bring(&pressed, window, cx);
                    this.press(&pressed, e, window, cx);
                }
            }))
            .context(move |menu, _, cx| Self::menu(&this, menu, cx))
            .on_mouse_down(MouseButton::Right, cx.listener(move |this, _, window, cx| {
                this.bring(&pointed, window, cx);
                this.point_at(&pointed.id, cx)
            }))
            .when(!naming && !ui::narrow(), |d| {
                let this = cx.entity().downgrade();
                d.on_drag(carried, move |carried, _, _, cx| {
                    // What is dragged is what is selected, once it has moved.
                    let (this, id, alone) = (this.clone(), taken.clone(), carried.0.len() == 1);
                    cx.defer(move |cx| {
                        let _ = this.update(cx, |this, cx| if alone && this.place(Some(&id)).is_some() { this.only(&id, cx) });
                    });
                    cx.new(|_| carried.clone())
                })
            })
            .when(record.folder, |d| {
                let lit = c.tint.opacity(0.16);
                d.drag_over::<Carried>(move |s, _, _, _| s.bg(lit))
                    .drag_over::<ExternalPaths>(move |s, _, _, _| s.bg(lit))
                    .on_drop(cx.listener(move |this, carried: &Carried, window, cx| {
                        cx.stop_propagation();
                        this.dropped(carried, Some(into.clone()), window, cx)
                    }))
                    .on_drop(cx.listener(move |this, paths: &ExternalPaths, _, cx| {
                        cx.stop_propagation();
                        this.landed(paths, Some(over.clone()), cx)
                    }))
            })
    }

    /// The box a name is being changed in.
    fn name_box(&self, record: &Record, c: &Colors, cx: &mut Context<Self>) -> Option<AnyElement> {
        let naming = self.naming.as_ref().filter(|n| n.id == record.id)?;
        Some(
            row()
                .id("naming")
                .w_full()
                .h(px(22.))
                .px(px(4.))
                .rounded(px(4.))
                .border_1()
                .border_color(c.tint)
                .bg(c.background)
                .text_color(c.foreground)
                .on_click(|_, _, cx| cx.stop_propagation())
                // What ends the naming is not also a key of the folder's, or of the sheet's.
                .capture_action(cx.listener(|this, _: &input::Escape, window, cx| {
                    cx.stop_propagation();
                    this.named(false, window, cx);
                }))
                .on_key_down(|e: &KeyDownEvent, _, cx| {
                    if e.keystroke.key == "enter" {
                        cx.stop_propagation();
                    }
                })
                .child(Input::new(&naming.input).appearance(false))
                .into_any_element(),
        )
    }

    /// A folder, a picture, or a sheet of paper with what is written on it. A file is read for its
    /// face only when that is asked for and there is room to see it.
    pub(super) fn face(&mut self, record: &Record, side: f32, read: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let stand = row().justify_center().flex_shrink_0().size(px(side));
        if record.folder {
            return stand.child(folder(side * 0.94, c)).into_any_element();
        }
        let ink = tone(record, c);
        if side < 30. {
            return stand.child(icon(record.glyph(), side, ink)).into_any_element();
        }
        let peek = if read { self.peek(record, cx) } else { None };
        if let Some(Peek::Picture(image)) = peek {
            return stand.child(img(image).size_full().rounded(px(3.)).object_fit(ObjectFit::Contain)).into_any_element();
        }
        let page = col()
            .w(px(side * 0.76))
            .h(px(side * 0.96))
            .flex_shrink_0()
            .overflow_hidden()
            .rounded(px((side * 0.05).max(2.)))
            .border_1()
            .border_color(c.border)
            .bg(c.card)
            .shadow(ui::shadow_card(c));
        let page = match peek {
            Some(Peek::Words(words)) if side >= 60. => {
                let text = (side * 0.052).clamp(4., 11.);
                page.p(px(side * 0.07)).font_family(MONO).text_size(px(text)).line_height(px(text * 1.45)).text_color(c.foreground.opacity(0.75)).child(words)
            }
            _ => {
                let ending = record.ending();
                page.items_center()
                    .justify_center()
                    .gap(px(side * 0.06))
                    .child(icon(record.glyph(), side * 0.36, ink))
                    .when(side >= 60. && !ending.is_empty() && ending.len() < 6, |d| d.child(div().text_size(px((side * 0.11).min(18.))).line_height(px((side * 0.14).min(22.))).font_weight(FontWeight::SEMIBOLD).text_color(c.muted_fg).child(ending.to_uppercase())))
            }
        };
        stand.child(page).into_any_element()
    }

    /// What lies under something chosen and what is written on it. It fades when the keys are elsewhere.
    fn chosen_ink(focused: bool, c: &Colors) -> (Hsla, Hsla) {
        if focused { (c.primary, c.primary_fg) } else { (c.foreground.opacity(0.13), c.foreground) }
    }

    // ---- icons ----

    fn icon_rows(&mut self, rows: Range<usize>, across: usize, focused: bool, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let c = colors(cx);
        let items = self.items.clone();
        let size = self.icon_size();
        let (fill, ink) = Self::chosen_ink(focused, &c);
        rows.map(|r| {
            let cells: Vec<AnyElement> = (r * across..(r + 1) * across)
                .map(|n| {
                    // Every row has as many places, so the last one stands under the others.
                    let cell = div().flex_1().min_w_0().h_full().flex().justify_center();
                    let Some(record) = items.get(n) else { return cell.into_any_element() };
                    let on = self.selected.contains(&record.id);
                    let face = self.face(record, size, true, &c, cx);
                    let name = self.name_box(record, &c, cx).unwrap_or_else(|| {
                        div().max_w_full().px(px(5.)).rounded(px(4.)).line_clamp(2).text_ellipsis().text_center().when(on, |d| d.bg(fill).text_color(ink)).child(record.name.clone()).into_any_element()
                    });
                    let says = if record.path.is_some() { Some(record.where_it_is()) } else { record.folder.then(|| record.weight()) };
                    let item = self
                        .item(record, &c, cx)
                        .flex()
                        .flex_col()
                        .items_center()
                        .w(px(size + 32.))
                        .max_w_full()
                        .h_full()
                        .rounded(px(8.))
                        .text_size(px(12.5))
                        .line_height(px(17.))
                        .child(div().p(px(6.)).rounded(px(8.)).when(on, |d| d.bg(c.foreground.opacity(0.09))).child(face))
                        .child(row().mt(px(3.)).w_full().justify_center().child(name))
                        .children(says.map(|says| div().w_full().truncate().text_center().text_size(px(11.)).line_height(px(15.)).text_color(c.muted_fg).child(says)));
                    cell.child(item).into_any_element()
                })
                .collect();
            div().w_full().h(px(Self::icon_row(size))).px(px(12.)).flex().children(cells).into_any_element()
        })
        .collect()
    }

    fn icon_row(size: f32) -> f32 {
        size + 12. + 3. + 34. + 15. + 10.
    }

    // ---- a list ----

    /// The columns after the name that there is room for: what they say, how wide they are, and the order they give.
    fn told(&self) -> Vec<(&'static str, f32, Option<Sort>)> {
        let room = self.room();
        let mut told = Vec::new();
        if self.searching() {
            told.push(("Where", 170., None));
        }
        if room >= 520. {
            told.push(("Date modified", 172., Some(Sort::UpdatedAt)));
        }
        told.push(("Size", 80., Some(Sort::Size)));
        if room >= 660. {
            told.push(("Kind", 122., Some(Sort::Kind)));
        }
        told
    }

    fn list_head(&self, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let (now, desc) = (self.look.sort, self.look.desc);
        let title = |label: &'static str, sort: Option<Sort>, cx: &mut Context<Self>| {
            let on = sort == Some(now);
            row()
                .id(label)
                .h_full()
                .gap(px(4.))
                .when(label == "Size", |d| d.justify_end())
                .when(on, |d| d.font_weight(FontWeight::SEMIBOLD).text_color(c.foreground))
                .when(sort.is_some(), |d| {
                    // A press still brings the keys to the folder.
                    press::stop(d.role(Role::Button).aria_label(format!("Sort by {}", label.to_lowercase())).rounded(px(4.)).cursor_pointer().hover(|s| s.text_color(c.foreground)), c).on_any_mouse_down(cx.listener(|this, _, window, cx| window.focus(&this.focus, cx)))
                })
                .child(div().truncate().child(label))
                .when(on, |d| d.child(icon(if desc { i!("chevron-down") } else { i!("chevron-up") }, 12., c.muted_fg)))
                .on_click(cx.listener(move |this, _, _, cx| {
                    cx.stop_propagation();
                    if let Some(sort) = sort {
                        this.set_look(cx, |l| (l.sort, l.desc) = (sort, l.sort == sort && !l.desc))
                    }
                }))
        };
        row()
            .flex_shrink_0()
            .w_full()
            .h(px(28.))
            .px(px(18.))
            .gap(px(14.))
            .border_b_1()
            .border_color(c.border)
            .text_size(px(11.5))
            .text_color(c.muted_fg)
            .child(title("Name", Some(Sort::Name), cx).flex_1().min_w_0())
            .children(self.told().into_iter().map(|(label, wide, sort)| title(label, sort, cx).flex_shrink_0().w(px(wide))))
            .into_any_element()
    }

    fn list_lines(&mut self, range: Range<usize>, focused: bool, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let c = colors(cx);
        let (items, told) = (self.items.clone(), self.told());
        let high = if ui::narrow() { 44. } else { 26. };
        let (fill, ink) = Self::chosen_ink(focused, &c);
        range
            .filter_map(|n| items.get(n).map(|r| (n, r)))
            .map(|(n, record)| {
                let on = self.selected.contains(&record.id);
                let face = self.face(record, 17., false, &c, cx);
                let name = self.name_box(record, &c, cx).unwrap_or_else(|| div().min_w_0().truncate().child(record.name.clone()).into_any_element());
                let cells = told.iter().map(|(label, wide, _)| {
                    let words = match *label {
                        "Where" => record.where_it_is(),
                        "Date modified" => time::full(record.updated),
                        "Kind" => record.kind(),
                        _ => record.weight(),
                    };
                    div().flex_shrink_0().w(px(*wide)).truncate().when(*label == "Size", |d| d.text_right()).text_color(if on { ink } else { c.muted_fg }).child(words)
                });
                let line = self
                    .item(record, &c, cx)
                    .flex()
                    .items_center()
                    .w_full()
                    .h_full()
                    .px(px(10.))
                    .gap(px(14.))
                    .rounded(px(6.))
                    .text_size(px(13.))
                    .when(n % 2 == 1, |d| d.bg(c.foreground.opacity(0.035)))
                    .when(on, |d| d.bg(fill).text_color(ink))
                    // A coloured mark is lost on the ground of what is chosen.
                    .child(row().flex_1().min_w_0().gap(px(7.)).child(if on && !record.folder { icon(record.glyph(), 17., ink).into_any_element() } else { face }).child(name))
                    .children(cells);
                div().w_full().h(px(high)).px(px(8.)).child(line).into_any_element()
            })
            .collect()
    }

    // ---- columns ----

    fn column_line(&mut self, record: &Record, trail: bool, focused: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let on = self.selected.contains(&record.id);
        let (fill, ink) = Self::chosen_ink(focused && on, c);
        let lit = on || trail;
        let face = if lit && !record.folder { icon(record.glyph(), 17., ink).into_any_element() } else { self.face(record, 17., false, c, cx) };
        let name = self.name_box(record, c, cx).unwrap_or_else(|| div().flex_1().min_w_0().truncate().child(record.name.clone()).into_any_element());
        let line = self
            .item(record, c, cx)
            .flex()
            .items_center()
            .w_full()
            .h_full()
            .px(px(7.))
            .gap(px(7.))
            .rounded(px(6.))
            .text_size(px(13.))
            .when(lit, |d| d.bg(fill).text_color(ink))
            .child(face)
            .child(name)
            .when(record.folder, |d| d.child(icon(i!("chevron-right"), 12., if lit { ink } else { c.muted_fg })));
        div().w_full().h(px(26.)).px(px(6.)).child(line).into_any_element()
    }

    fn column(&mut self, n: usize, folder: Option<String>, trail: Option<String>, focused: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let scroll = self.scroll_of(folder.as_deref());
        let list = self.listing(folder.as_deref(), cx).map(Rc::new);
        let (into, over) = (folder.clone(), folder);
        let body = match list {
            None => div().size_full().overflow_hidden().py(px(6.)).children(coming::names("line-coming", 8, px(26.), c)).into_any_element(),
            Some(list) => uniform_list(
                "lines",
                list.len(),
                cx.processor(move |this, range: Range<usize>, _, cx| {
                    let c = colors(cx);
                    range.filter_map(|n| list.get(n)).map(|r| this.column_line(r, trail.as_ref() == Some(&r.id), focused, &c, cx)).collect::<Vec<_>>()
                }),
            )
            .size_full()
            .py(px(6.))
            .track_scroll(&scroll)
            .into_any_element(),
        };
        div()
            .id(("column", n))
            .flex_shrink_0()
            .w(px(COLUMN))
            .h_full()
            .border_r_1()
            .border_color(c.border)
            .on_drop(cx.listener(move |this, carried: &Carried, window, cx| {
                cx.stop_propagation();
                this.dropped(carried, into.clone(), window, cx)
            }))
            .on_drop(cx.listener(move |this, paths: &ExternalPaths, _, cx| {
                cx.stop_propagation();
                this.landed(paths, over.clone(), cx)
            }))
            .child(body)
            .into_any_element()
    }

    fn columns(&mut self, focused: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let way: Vec<Option<String>> = self.steps(cx).into_iter().map(|s| s.0).collect();
        let picked = self.picked();
        let mut drawn: Vec<AnyElement> = way.iter().enumerate().map(|(n, folder)| self.column(n, folder.clone(), way.get(n + 1).cloned().flatten(), focused, c, cx)).collect();
        if let [one] = picked.as_slice() {
            drawn.push(if one.folder {
                self.column(way.len(), Some(one.id.clone()), None, false, c, cx)
            } else {
                let face = self.face(one, 210., true, c, cx);
                div().id("preview").flex_1().min_w(px(270.)).h_full().overflow_y_scroll().child(col().w_full().items_center().pt(px(24.)).child(face)).child(self.facts_of(one, c, cx)).into_any_element()
            });
        }
        // The last one is where the reader is, so a new one is brought into sight.
        if std::mem::replace(&mut self.columns_drawn, drawn.len()) != drawn.len() {
            self.columns_at.scroll_to_item(drawn.len() - 1);
        }
        div().id("columns").flex().size_full().overflow_x_scroll().track_scroll(&self.columns_at).children(drawn).into_any_element()
    }

    // ---- a gallery ----

    /// The files along the foot of one that is large. Those far from it are not read.
    pub(super) fn strip_of(&mut self, files: &[Record], at: usize, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let faces: Vec<AnyElement> = files
            .iter()
            .enumerate()
            .map(|(n, record)| {
                let face = self.face(record, 48., n.abs_diff(at) <= 14, c, cx);
                self.item(record, c, cx).flex_shrink_0().p(px(4.)).rounded(px(8.)).border_2().border_color(if n == at { c.tint } else { transparent_black() }).tooltip(ui::tip_of(record.name.clone())).child(face).into_any_element()
            })
            .collect();
        div().id("strip").flex().flex_shrink_0().w_full().gap(px(2.)).px(px(10.)).py(px(8.)).overflow_x_scroll().track_scroll(&self.strip).border_t_1().border_color(c.border).children(faces).into_any_element()
    }

    fn gallery(&mut self, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let (items, picked) = (self.items.clone(), self.picked());
        let at = self.place(picked.first().map(|r| r.id.as_str())).unwrap_or(0);
        let large = match (&self.stage, picked.first()) {
            (Some(stage), _) => stage.clone().into_any_element(),
            (None, Some(first)) => col()
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(14.))
                .child(self.face(first, 220., true, c, cx))
                .child(div().text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).child(if picked.len() == 1 { first.name.clone() } else { format!("{} items", picked.len()) }))
                .into_any_element(),
            _ => div().into_any_element(),
        };
        let facts = picked.first().filter(|_| picked.len() == 1 && self.room() >= 640.).map(|one| {
            div().id("known").flex_shrink_0().w(px(236.)).h_full().overflow_y_scroll().border_l_1().border_color(c.border).child(self.facts_of(one, c, cx))
        });
        let strip = self.strip_of(&items, at, c, cx);
        col().size_full().child(div().flex().flex_1().min_h_0().w_full().child(div().flex_1().min_w_0().h_full().child(large)).children(facts)).child(strip).into_any_element()
    }

    // ---- whichever it is ----

    /// A folder that is not known yet, in the view it will be drawn in. Columns have lines of their own.
    fn shape(&self, view: View, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let bar = |n: usize, w: f32, h: f32| ui::skeleton(("file-coming", n), w, h, c);
        match view {
            View::Icons => {
                let (across, size) = (self.across(), self.icon_size());
                let cell = |n: usize| {
                    let face = row().justify_center().size(px(size + 12.)).child(bar(n * 2, size * 0.76, size * 0.8));
                    div().flex_1().min_w_0().flex().justify_center().child(col().items_center().gap(px(6.)).child(face).child(bar(n * 2 + 1, 48. + ((n * 29) % 40) as f32, 11.)))
                };
                let line = |r: usize| div().flex().flex_shrink_0().w_full().h(px(Self::icon_row(size))).px(px(12.)).children((r * across..(r + 1) * across).map(&cell));
                col().size_full().overflow_hidden().py(px(14.)).children((0..2).map(line)).into_any_element()
            }
            View::Gallery => {
                let strip = row().flex_shrink_0().w_full().overflow_hidden().gap(px(14.)).px(px(16.)).py(px(14.)).border_t_1().border_color(c.border).children((1..12).map(|n| div().flex_shrink_0().child(bar(n, 48., 48.))));
                col().size_full().child(row().flex_1().min_h_0().w_full().justify_center().p(px(24.)).child(bar(0, 320., 220.))).child(strip).into_any_element()
            }
            _ => {
                let told = self.told();
                let line = |n: usize| {
                    let name = row().flex_1().min_w_0().gap(px(7.)).child(div().flex_shrink_0().child(bar(n * 8, 17., 17.))).child(bar(n * 8 + 1, 90. + ((n * 53) % 120) as f32, 11.));
                    let cells = told.iter().enumerate().map(|(k, (label, wide, _))| div().flex().flex_shrink_0().w(px(*wide)).when(*label == "Size", |d| d.justify_end()).child(bar(n * 8 + 2 + k, wide * 0.6, 10.)));
                    row().flex_shrink_0().w_full().h(px(if ui::narrow() { 44. } else { 26. })).px(px(18.)).gap(px(14.)).child(name).children(cells)
                };
                col().size_full().child(self.list_head(c, cx)).child(col().flex_1().min_h_0().w_full().overflow_hidden().py(px(4.)).children((0..8).map(line))).into_any_element()
            }
        }
    }

    fn nothing_here(&self, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let page = col().size_full().items_center().justify_center().gap(px(6.)).p(px(24.)).text_center();
        if self.searching() {
            return page.child(div().text_size(px(17.)).font_weight(FontWeight::SEMIBOLD).text_color(c.muted_fg).child("No matches")).child(div().text_size(px(13.)).text_color(c.muted_fg).child(format!("Nothing is named like \u{201c}{}\u{201d}.", self.needle))).into_any_element();
        }
        // A page is told no more of a dropped file than its name.
        let words = if crate::platform::IS_WEB || cfg!(target_os = "android") { "Upload files to keep them here, ready to attach." } else { "Drop files or folders here, or upload them." };
        page.child(div().mb(px(8.)).child(folder(84., c)))
            .child(div().text_size(px(17.)).line_height(px(24.)).font_weight(FontWeight::SEMIBOLD).child(if self.way.here.is_none() { "Your library is empty" } else { "This folder is empty" }))
            .child(div().text_size(px(13.)).text_color(c.muted_fg).child(words))
            .child(button("first-files", "Upload files\u{2026}").look(Look::Outline).dim(Dim::Sm).mt(px(10.)).on_click(cx.listener(|this, _, _, cx| this.pick_files(false, cx))))
            .into_any_element()
    }

    pub(super) fn contents(&mut self, here: bool, error: Option<String>, name: &str, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let focused = self.focus.is_focused(window);
        self.keyed = focused && window.last_input_was_keyboard();
        let ring = ui::ring_in(&c);
        let view = self.view();
        let count = self.items.len();
        let body = if let Some(error) = error {
            div().p(px(24.)).child(trouble("copy-library-error", error, &c)).into_any_element()
        } else if view == View::Columns && !(here && count == 0 && self.way.here.is_none()) {
            self.columns(focused, &c, cx)
        } else if !here {
            self.shape(view, &c, cx)
        } else if count == 0 {
            self.nothing_here(&c, cx)
        } else if view == View::Gallery {
            self.gallery(&c, cx)
        } else if view == View::Icons {
            let (across, scroll) = (self.across(), self.scroll_here());
            uniform_list("icons", count.div_ceil(across), cx.processor(move |this, range, _, cx| this.icon_rows(range, across, focused, cx))).size_full().py(px(14.)).track_scroll(&scroll).into_any_element()
        } else {
            let (head, scroll) = (self.list_head(&c, cx), self.scroll_here());
            let lines = uniform_list("lines", count, cx.processor(move |this, range, _, cx| this.list_lines(range, focused, cx))).size_full().py(px(4.)).track_scroll(&scroll);
            col().size_full().child(head).child(div().flex_1().min_h_0().w_full().child(lines)).into_any_element()
        };
        let this = cx.entity().downgrade();
        let away = self.searching();
        div()
            .id("contents")
            .role(Role::ListBox)
            .aria_label(if away { "Search results".to_string() } else { format!("Contents of {name}") })
            .group("contents")
            .relative()
            .size_full()
            .track_focus(&self.focus)
            // With the keys on nothing in it yet, they are on the folder.
            .when(self.at.is_none(), |d| d.focus_visible(move |s| s.shadow(ring)))
            // The words of a file in the gallery stand in a box of their own, which would hand Escape to the sheet.
            .capture_action(cx.listener(|this, _: &input::Escape, window, cx| {
                if this.naming.is_none() && !this.focus.is_focused(window) {
                    cx.stop_propagation();
                    window.focus(&this.focus, cx);
                }
            }))
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
                if this.focus.is_focused(window) {
                    this.keys(e, window, cx)
                }
            }))
            .on_click(cx.listener(|this, e: &ClickEvent, window, cx| {
                // Enter and Space have been answered by `keys`.
                if this.view() != View::Gallery && !matches!(e, ClickEvent::Keyboard(_)) {
                    window.focus(&this.focus, cx);
                    this.selected.clear();
                    cx.notify();
                }
            }))
            .context(move |menu, _, cx| Self::menu(&this, menu, cx))
            .on_mouse_down(MouseButton::Right, cx.listener(|this, _, _, cx| {
                this.selected.clear();
                cx.notify();
            }))
            .when(!away, |d| {
                d.on_drop(cx.listener(|this, carried: &Carried, window, cx| this.dropped(carried, this.way.here.clone(), window, cx)))
                    .on_drop(cx.listener(|this, paths: &ExternalPaths, _, cx| this.landed(paths, this.way.here.clone(), cx)))
            })
            .child(body)
            .when(!away, |d| d.child(div().invisible().group_drag_over::<ExternalPaths>("contents", |s| s.visible()).absolute().inset(px(2.)).rounded(px(8.)).border_2().border_color(c.tint)))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn as_many_icons_as_fit_and_never_none() {
        assert_eq!(icons_across(24. + 124. * 3., 88.), 3);
        assert_eq!(icons_across(24. + 124. * 3. - 1., 88.), 2);
        assert_eq!(icons_across(0., 88.), 1);
    }

    #[test]
    fn an_arrow_keeps_to_its_column_and_stops_at_the_ends() {
        let go = |at, key| beside(Some(at), 11, 4, key);
        assert_eq!([go(1, "down"), go(5, "up"), go(1, "up"), go(9, "down")], [Some(5), Some(1), Some(1), Some(10)]);
        assert_eq!([go(0, "left"), go(10, "right"), go(9, "pageup"), go(3, "end")], [Some(0), Some(10), Some(1), Some(10)]);
        assert_eq!((beside(None, 11, 4, "down"), beside(None, 11, 4, "x"), beside(None, 0, 4, "down")), (Some(0), None, None));
    }
}
