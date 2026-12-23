//! The folder being looked at: as lines with columns, or as tiles. Only what is in sight is drawn.

use super::{Carried, Library, Nothing, Rule, shelf::{COLUMN, Column, Record, Sort, Widths}};
use crate::{
    float::Contextual as _,
    i,
    ide::parts::{nothing, rows_coming, trouble},
    theme::{Colors, colors, px, scale},
    ui::{Input, col, icon, row, time},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::ops::Range;

/// Between two tiles, and round them.
const GAP: f32 = 8.;

fn high() -> f32 {
    if crate::ui::narrow() { 44. } else { 32. }
}

/// How many tiles stand side by side.
pub(super) fn tiles(room: f32, size: f32) -> usize {
    (((room - GAP) / (size + GAP)).floor() as usize).max(1)
}

impl Library {
    pub(super) fn across(&self) -> usize {
        tiles(self.list_room.width(), self.look.grid_size)
    }

    /// What every line and tile answers to, whichever it is.
    fn item(&self, n: usize, record: &Record, focused: bool, c: &Colors, cx: &mut Context<Self>) -> Stateful<Div> {
        let on = self.selected.contains(&record.id);
        let lit = c.primary.opacity(if on { 0.15 } else { 0.1 });
        let ids: Vec<String> = if on { self.items.iter().filter(|r| self.selected.contains(&r.id)).map(|r| r.id.clone()).collect() } else { vec![record.id.clone()] };
        let carried = Carried(ids, record.name.clone());
        let naming = self.naming.as_ref().is_some_and(|n| n.id == record.id);
        let this = cx.entity().downgrade();
        let (pointed, taken, into, over) = (record.id.clone(), record.id.clone(), record.id.clone(), record.id.clone());
        div()
            .id(SharedString::from(record.id.clone()))
            .role(Role::ListBoxOption)
            .aria_label(record.name.clone())
            .aria_selected(on)
            .relative()
            .when(on, |d| d.bg(c.primary.opacity(0.1)))
            .hover(|s| s.bg(if on { lit } else { c.hover }))
            .when(focused && self.at.as_ref() == Some(&record.id), |d| d.shadow(vec![BoxShadow { inset: true, ..BoxShadow::new(px(0.), px(0.), c.tint.opacity(0.5)).spread_radius(px(2.)) }]))
            .when(self.clip.as_ref().is_some_and(|clip| clip.cut && clip.items.iter().any(|r| r.id == record.id)), |d| d.opacity(0.5))
            .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                cx.stop_propagation();
                if this.naming.is_none() {
                    this.press(n, e, window, cx);
                }
            }))
            .context(move |menu, _, cx| Self::menu(&this, menu, cx))
            .on_mouse_down(MouseButton::Right, cx.listener(move |this, _, _, cx| this.point_at(&pointed, cx)))
            .when(!naming && !crate::ui::narrow(), |d| {
                let this = cx.entity().downgrade();
                d.on_drag(carried, move |carried, _, _, cx| {
                    // What is dragged is what is selected, once it has moved.
                    let (this, id, alone) = (this.clone(), taken.clone(), carried.0.len() == 1);
                    cx.defer(move |cx| {
                        let _ = this.update(cx, |this, cx| if alone { this.only(&id, cx) });
                    });
                    cx.new(|_| carried.clone())
                })
            })
            .when(record.folder, |d| {
                let lit = c.primary.opacity(0.1);
                let line = c.primary;
                d.drag_over::<Carried>(move |s, _, _, _| s.bg(lit).border_1().border_color(line))
                    .drag_over::<ExternalPaths>(move |s, _, _, _| s.bg(lit).border_1().border_color(line))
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

    /// The name, or the box it is being changed in.
    fn name(&self, record: &Record, c: &Colors, cx: &mut Context<Self>) -> Option<AnyElement> {
        let naming = self.naming.as_ref().filter(|n| n.id == record.id)?;
        Some(
            div()
                .id("naming")
                .flex_1()
                .min_w_0()
                .h(px(24.))
                .flex()
                .items_center()
                .px(px(6.))
                .rounded(px(5.))
                .border_1()
                .border_color(c.tint)
                .bg(c.background)
                .on_click(|_, _, cx| cx.stop_propagation())
                .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
                    // What ends the naming is not also a key of the listing's.
                    if matches!(e.keystroke.key.as_str(), "enter" | "escape") {
                        cx.stop_propagation();
                    }
                    if e.keystroke.key == "escape" {
                        this.named(false, window, cx);
                    }
                }))
                .child(Input::new(&naming.input).appearance(false))
                .into_any_element(),
        )
    }

    pub(super) fn face(&mut self, record: &Record, side: f32, crop: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        if let Some(image) = self.thumb(record, cx) {
            return img(image).size_full().object_fit(if crop { ObjectFit::Cover } else { ObjectFit::Contain }).into_any_element();
        }
        icon(record.glyph(), side / 2., if record.folder { c.tint } else { c.muted_fg }).into_any_element()
    }

    fn cell(&self, record: &Record, column: Column, width: f32, c: &Colors) -> AnyElement {
        let words = match column {
            Column::Location => record.where_it_is(),
            Column::Modified => time::full(record.updated),
            Column::Kind => record.kind(),
            Column::Size => record.weight(),
        };
        div().flex_shrink_0().w(px(width)).truncate().text_color(c.muted_fg).when(column == Column::Size, |d| d.text_right()).child(words).into_any_element()
    }

    fn lines(&mut self, range: Range<usize>, columns: &[(Column, f32)], focused: bool, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let c = colors(cx);
        let items = self.items.clone();
        let thumbs = self.look.list_thumbs;
        range
            .filter_map(|n| items.get(n).map(|r| (n, r)))
            .map(|(n, record)| {
                let mark = if thumbs && !record.folder {
                    row().justify_center().flex_shrink_0().size(px(24.)).rounded(px(4.)).overflow_hidden().bg(c.muted).child(self.face(record, 30., true, &c, cx)).into_any_element()
                } else {
                    // With pictures on, a folder takes a picture's room so the names line up.
                    row().justify_center().flex_shrink_0().size(px(if thumbs { 24. } else { 16. })).child(icon(record.glyph(), 16., if record.folder { c.tint } else { c.muted_fg })).into_any_element()
                };
                let name = self.name(record, &c, cx).unwrap_or_else(|| div().min_w_0().truncate().child(record.name.clone()).into_any_element());
                let cells: Vec<AnyElement> = columns.iter().map(|(column, width)| self.cell(record, *column, *width, &c)).collect();
                // The line stands in a slot a little taller, which is the gap between two of them.
                div()
                    .w_full()
                    .h(px(high() + 1.))
                    .px(px(6.))
                    .child(self.item(n, record, focused, &c, cx).flex().items_center().w_full().h(px(high())).px(px(8.)).gap(px(12.)).rounded(px(8.)).text_size(px(13.5)).child(row().flex_1().min_w(px(128.)).gap(px(8.)).child(mark).child(name)).children(cells))
                    .into_any_element()
            })
            .collect()
    }

    fn grid(&mut self, rows: Range<usize>, across: usize, tile: f32, tall: f32, focused: bool, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let c = colors(cx);
        let items = self.items.clone();
        let (labels, crop, roomy) = (self.look.grid_labels, self.look.crop_thumbs, self.look.grid_size >= 104.);
        let pad = if roomy { 8. } else { 4. };
        rows.map(|r| {
            let tiles: Vec<AnyElement> = items
                .iter()
                .enumerate()
                .skip(r * across)
                .take(across)
                .map(|(n, record)| {
                    let side = tile - pad * 2.;
                    let face = self.face(record, side, crop, &c, cx);
                    let naming = self.name(record, &c, cx);
                    let named = naming.is_some();
                    self.item(n, record, focused, &c, cx)
                        .flex()
                        .flex_col()
                        .items_center()
                        .flex_shrink_0()
                        .w(px(tile))
                        .h(px(tall))
                        .p(px(pad))
                        .gap(px(8.))
                        .rounded(px(if roomy { 16. } else { 12. }))
                        .overflow_hidden()
                        .child(row().justify_center().flex_shrink_0().size(px(side)).rounded(px(10.)).overflow_hidden().bg(c.muted).child(face))
                        .when_some(naming, |d, input| d.child(row().w_full().h(px(24.)).flex_shrink_0().child(input)))
                        .when(labels && !named, |d| d.child(div().w_full().flex_shrink_0().text_center().text_size(px(13.5)).line_height(px(19.)).line_clamp(2).child(record.name.clone())))
                        .when(labels && roomy, |d| d.child(div().mt(px(-4.)).flex_shrink_0().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(record.weight())))
                        .into_any_element()
                })
                .collect();
            div().w_full().h(px(tall + GAP)).px(px(GAP)).flex().gap(px(GAP)).children(tiles).into_any_element()
        })
        .collect()
    }

    fn head(&self, columns: &[(Column, f32)], c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let (now, desc) = (self.look.sort, self.look.desc);
        let title = |label: &'static str, sort: Option<Sort>, right: bool, cx: &mut Context<Self>| {
            row()
                .id(label)
                .w_full()
                .min_w_0()
                .gap(px(4.))
                .when(right, |d| d.justify_end())
                .when(sort.is_some(), |d| d.cursor_pointer().hover(|s| s.text_color(c.foreground)))
                .child(div().truncate().child(label))
                .when(sort == Some(now), |d| d.child(icon(if desc { i!("arrow-down") } else { i!("arrow-up") }, 12., c.muted_fg)))
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(sort) = sort {
                        this.set_look(cx, |l| (l.sort, l.desc) = (sort, l.sort == sort && !l.desc))
                    }
                }))
        };
        row()
            .flex_shrink_0()
            .w_full()
            .h(px(30.))
            .px(px(14.))
            .gap(px(12.))
            .border_b_1()
            .border_color(c.border)
            .text_size(px(12.))
            .font_weight(FontWeight::MEDIUM)
            .text_color(c.muted_fg)
            .on_drag_move(cx.listener(|this, e: &DragMoveEvent<Rule>, _, cx| {
                let (column, Some((from, wide))) = (e.drag(cx).0, this.grip) else { return };
                // The edge is the column's first, so to the left is wider.
                let to = wide - (f32::from(e.event.position.x) - from) / scale();
                this.set_look(cx, |l| *l.column_widths.of(column) = to.clamp(*COLUMN.start(), *COLUMN.end()));
            }))
            .child(div().flex_1().min_w(px(128.)).child(title("Name", Some(Sort::Name), false, cx)))
            .children(columns.iter().map(|(column, width)| {
                let (column, width) = (*column, *width);
                div()
                    .relative()
                    .flex_shrink_0()
                    .w(px(width))
                    .child(
                        div()
                            .id(("rule", column as usize))
                            .group("rule")
                            .absolute()
                            .top(px(-7.))
                            .bottom(px(-7.))
                            .left(px(-10.))
                            .w(px(8.))
                            .cursor_col_resize()
                            .tooltip(crate::ui::tip_of("Drag to resize"))
                            .child(div().absolute().top(px(4.)).bottom(px(4.)).left(px(4.)).w(gpui_kit::px(1.)).bg(c.border).group_hover("rule", |s| s.bg(c.primary)))
                            .on_mouse_down(MouseButton::Left, cx.listener(move |this, e: &MouseDownEvent, _, _| this.grip = Some((f32::from(e.position.x), width))))
                            .on_click(cx.listener(move |this, e: &ClickEvent, _, cx| {
                                if e.click_count() == 2 {
                                    this.set_look(cx, |l| *l.column_widths.of(column) = *Widths::default().of(column));
                                }
                            }))
                            .on_drag(Rule(column), |_, _, _, cx| cx.new(|_| Nothing)),
                    )
                    .child(title(column.label(), column.sort(), column == Column::Size, cx))
            }))
            .into_any_element()
    }

    pub(super) fn listing(&mut self, here: bool, error: Option<String>, folder: &str, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let focused = self.focus.is_focused(window);
        let room = self.list_room.width();
        let count = self.items.len();
        let body = if let Some(error) = error {
            div().p(px(12.)).child(trouble("copy-listing-error", error, c)).into_any_element()
        } else if !here {
            rows_coming("listing-coming", 4, 14., c).into_any_element()
        } else if count == 0 {
            let (glyph, words) = if self.searching() {
                (i!("search"), format!("Nothing in the library is named like \u{201c}{}\u{201d}.", self.needle))
            } else {
                // A page is told no more of a dropped file than its name.
                (i!("upload"), if crate::platform::IS_WEB { "This folder is empty. Use Upload to put something here." } else { "This folder is empty. Drop files or folders here, or use Upload." }.into())
            };
            div().p(px(12.)).child(nothing(Some(glyph), words, c)).into_any_element()
        } else if self.look.grid() {
            let across = self.across();
            let tile = ((room - GAP * (across + 1) as f32) / across as f32).max(40.);
            let roomy = self.look.grid_size >= 104.;
            let side = tile - if roomy { 16. } else { 8. };
            // One height for every row: two lines of name where any name here needs them.
            let long = self.items.iter().any(|r| r.name.chars().count() as f32 * 7.2 > side);
            let words = if self.look.grid_labels { 8. + if long { 38. } else { 19. } + if roomy { 20. } else { 0. } } else { 0. };
            let tall = tile + words;
            uniform_list("tiles", count.div_ceil(across), cx.processor(move |this, range, _, cx| this.grid(range, across, tile, tall, focused, cx))).size_full().pt(px(GAP)).track_scroll(&self.scroll).into_any_element()
        } else {
            let mut widths = self.look.column_widths.clone();
            let columns: Vec<(Column, f32)> = [Column::Location, Column::Modified, Column::Kind, Column::Size]
                .into_iter()
                .filter(|column| if *column == Column::Location { self.searching() } else { self.look.columns.has(*column) })
                .filter(|column| room == 0. || room >= column.least())
                .map(|column| (column, *widths.of(column)))
                .collect();
            let head = self.head(&columns, c, cx);
            col()
                .size_full()
                .child(head)
                .child(div().flex_1().min_h_0().w_full().child(uniform_list("lines", count, cx.processor(move |this, range, _, cx| this.lines(range, &columns, focused, cx))).size_full().py(px(6.)).track_scroll(&self.scroll)))
                .into_any_element()
        };
        let this = cx.entity().downgrade();
        let lit = c.primary.opacity(0.05);
        let away = self.searching();
        div()
            .id("listing")
            .role(Role::ListBox)
            .aria_label(if away { "Search results".to_string() } else { format!("Contents of {folder}") })
            .group("listing")
            .relative()
            .size_full()
            .track_focus(&self.focus)
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| this.keys(e, window, cx)))
            .on_click(cx.listener(|this, _, window, cx| {
                window.focus(&this.focus, cx);
                this.selected.clear();
                cx.notify();
            }))
            .context(move |menu, _, cx| Self::menu(&this, menu, cx))
            .on_mouse_down(MouseButton::Right, cx.listener(|this, _, _, cx| {
                this.selected.clear();
                cx.notify();
            }))
            .when(!away, |d| {
                d.drag_over::<Carried>(move |s, _, _, _| s.bg(lit))
                    .drag_over::<ExternalPaths>(move |s, _, _, _| s.bg(lit))
                    .on_drop(cx.listener(|this, carried: &Carried, window, cx| this.dropped(carried, this.way.here.clone(), window, cx)))
                    .on_drop(cx.listener(|this, paths: &ExternalPaths, _, cx| this.landed(paths, this.way.here.clone(), cx)))
            })
            .child(body)
            .when(!away, |d| {
                d.child(
                    row()
                        .invisible()
                        .group_drag_over::<ExternalPaths>("listing", |s| s.visible())
                        .absolute()
                        .inset(px(8.))
                        .justify_center()
                        .rounded(px(10.))
                        .border_2()
                        .border_dashed()
                        .border_color(c.primary)
                        .bg(c.background.opacity(0.8))
                        .text_size(px(13.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(c.primary)
                        .child(format!("Drop into {folder}")),
                )
            })
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn as_many_tiles_as_fit_and_never_none() {
        assert_eq!(tiles(8. + 128. * 3., 120.), 3);
        assert_eq!(tiles(8. + 128. * 3. - 1., 120.), 2);
        assert_eq!(tiles(0., 120.), 1);
    }
}
