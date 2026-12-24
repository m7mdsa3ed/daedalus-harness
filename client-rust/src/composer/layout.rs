//! How the box is put together. Every layout holds the same parts, and none of them leaves one out: what
//! adds to the message, where it works, the settings, the readings, the turn's keys and Send.

use super::*;
use crate::prefs::{ComposerLook, Detail, Frame, Layout, Rule, Sign};
use std::{cell::Cell, rc::Rc};

/// What a desk's column has room for, and what the words must have beside it.
const DESK: f32 = 600.;

/// The numbers a layout decides before anything is drawn.
#[derive(Clone, Copy)]
pub(super) struct Shape {
    pub layout: Layout,
    pub frame: Frame,
    pub round: f32,
    /// The fewest lines the words have.
    pub least: usize,
    /// What stands beside the words, off their width.
    pub taken: f32,
    /// How wide the column of a desk is.
    pub column: f32,
    /// Letters, and the line they stand on.
    pub letters: (f32, f32),
    pub mono: bool,
}

impl Shape {
    pub(super) fn of(look: &ComposerLook, wide: f32) -> Self {
        // Without the room for two columns a desk is a card.
        let layout = match look.layout() {
            Layout::Desk if wide < DESK => Layout::Card,
            layout => layout,
        };
        let frame = look.frame();
        let desk = layout == Layout::Desk;
        let round = match (layout, frame.corner) {
            (Layout::Page, _) => 0.,
            (Layout::Terminal, Corner::Square) => 3.,
            (Layout::Terminal, Corner::Theme) => 10.,
            (Layout::Terminal, Corner::Round) => 18.,
            (_, Corner::Square) => 6.,
            (_, Corner::Theme) => 20.,
            (_, Corner::Round) => 24.,
        };
        let least = match frame.density {
            Density::Compact if desk => 3,
            Density::Roomy if desk => 6,
            _ if desk => 4,
            Density::Roomy => 2,
            _ => 1,
        };
        let column = if look.desk.side_wide { 264. } else { 212. };
        let taken = match layout {
            Layout::Desk => column,
            Layout::Line => 150.,
            Layout::Terminal => 120.,
            _ => 0.,
        };
        let mono = layout == Layout::Terminal && look.terminal.mono;
        let letters = if layout == Layout::Page && look.page.large { (18., 28.) } else if mono { (13.5, 22.) } else { (15., 22.) };
        Self { layout, frame, round, least, taken, column, letters, mono }
    }
    pub(super) fn is(&self, layout: Layout) -> bool {
        self.layout == layout
    }
}

/// Everything there is to place.
pub(super) struct Parts {
    /// The frame the words stand in, with what it wears, and nothing in it yet.
    pub card: Div,
    pub written: Div,
    pub add: AnyElement,
    pub enhance: AnyElement,
    pub place: Option<AnyElement>,
    pub branch: Option<ui::Button>,
    /// In place or in a worktree, for a draft whose scope is not said over the box.
    pub isolate: Option<ui::Button>,
    pub settings: AnyElement,
    /// What is true of the thread, and whether anything is.
    pub readings: (Div, bool),
    /// What can be done to the turn and to the box, and whether anything can.
    pub keys: (Div, bool),
    pub send: ui::Button,
    pub verb: &'static str,
    pub verbed: bool,
    /// How wide the box is, and where the width of the middle of its row is kept.
    pub wide: f32,
    pub slot: Rc<Cell<f32>>,
    /// Something is being written, is running, or is pointed at.
    pub wanted: bool,
    /// How far the caret has lit it.
    pub lit: f32,
    /// A strip stands on its top edge, or its bottom one.
    pub joined: (bool, bool),
}

/// Keeps how wide what it is in has turned out.
pub(super) fn seen(cell: Rc<Cell<f32>>) -> impl IntoElement {
    canvas(
        move |bounds, window, _| {
            let wide = f32::from(bounds.size.width) / crate::theme::scale();
            if (cell.replace(wide) - wide).abs() > 1. {
                window.request_animation_frame();
            }
        },
        |_, _, _, _| {},
    )
    .absolute()
    .inset_0()
}

/// Room round the words, by how close things are to be: at the sides, over, under, and between.
fn pads(density: Density) -> (f32, f32, f32, f32) {
    match density {
        Density::Compact => (7., 5., 5., 2.),
        Density::Default => (8., 8., 8., 5.),
        Density::Roomy => (15., 13., 10., 8.),
    }
}

fn quiet(d: Div, c: &Colors) -> Div {
    d.gap(px(4.)).text_size(px(12.)).text_color(c.muted_fg)
}

pub(super) fn arrange(shape: Shape, look: &ComposerLook, p: Parts, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let Parts { card, written, add, enhance, place, branch, isolate, settings, readings: (readings, told), keys: (keys, acts), send, verb, verbed, wide, slot, wanted, lit, joined } = p;
    let Shape { layout, frame, round, column, .. } = shape;
    let (pad_x, pad_top, pad_bottom, gap) = pads(frame.density);
    let written = written.gap(px(gap));
    let ground = c.composer.opacity(0.82);
    let shelf = c.shelf.opacity(0.6);
    // Inside the frame's own line.
    let inner = px((round - 1.).max(0.));
    let say = |b: ui::Button| b.when(verbed, |b| b.label(verb));
    let settings = div().min_w_0().flex_shrink_1().overflow_hidden().child(settings);
    if layout == Layout::Desk {
        let left = look.desk.side_left;
        let line = |d: AnyElement| row().w_full().min_w_0().h(px(28.)).child(d);
        let side = quiet(col(), c)
            .flex_shrink_0()
            .w(px(column))
            .p(px(8.))
            .gap(px(1.))
            .bg(shelf)
            .border_color(c.rim)
            .map(|d| if left { d.border_r_1().rounded_l(inner) } else { d.border_l_1().rounded_r(inner) })
            .children(place.map(line))
            .children(branch.map(|b| line(b.max_w_full().into_any_element())))
            .children(isolate.map(|b| line(b.into_any_element())))
            .child(line(settings.into_any_element()))
            .when(told, |d| d.child(readings.w_full().flex_shrink_1().flex_wrap().gap(px(2.)).pt(px(4.))))
            .child(div().flex_1().min_h(px(8.)))
            .child(row().w_full().gap(px(4.)).pb(px(6.)).child(add).child(enhance).child(div().flex_1()).child(keys))
            .child(send.dim(Dim::Md).label(verb).w_full());
        let words = written.flex_1().px(px(pad_x + 2.)).pt(px(pad_top)).pb(px(pad_bottom));
        return card.child(div().flex().items_stretch().w_full().map(|d| if left { d.child(side).child(words) } else { d.child(words).child(side) })).into_any_element();
    }
    let model = row().relative().flex_1().min_w_0().gap(px(2.)).overflow_hidden().child(seen(slot)).children(place).children(branch).child(settings);
    match layout {
        Layout::Line => {
            let low = |d: AnyElement| row().flex_shrink_0().h(px(32.)).child(d);
            let line = div()
                .flex()
                .items_end()
                .w_full()
                .gap(px(4.))
                .px(px(6.))
                .py(px(match frame.density { Density::Compact => 2., Density::Default => 5., Density::Roomy => 9. }))
                .child(low(add))
                .child(written.flex_1())
                .when(acts, |d| d.child(low(keys.into_any_element())))
                .child(low(say(send).dim(Dim::Sm).into_any_element()));
            let detail = quiet(row(), c).w_full().min_h(px(28.)).px(px(8.)).child(enhance).child(model).child(readings);
            let (card, both) = (card.child(line), col().w_full());
            match look.line.detail {
                Detail::Above => both.gap(px(4.)).child(detail).child(card),
                Detail::Below => both.gap(px(4.)).child(card).child(detail),
                Detail::Typing => both.child(card).children(ui::fold("line-detail", wanted, window, cx, move |_, _| detail.pt(px(4.)).into_any_element())),
            }
            .into_any_element()
        }
        Layout::Terminal => {
            let top = look.terminal.bar_top;
            let bar = quiet(row(), c)
                .w_full()
                .min_h(px(32.))
                .px(px(8.))
                .bg(shelf)
                .border_color(c.rim)
                .map(|d| if top { d.border_b_1().rounded_t(inner) } else { d.border_t_1().rounded_b(inner) })
                .child(add)
                .child(enhance)
                .child(model)
                .child(readings);
            let sign = match look.terminal.sign {
                Sign::Angle => ">",
                Sign::Dollar => "$",
                Sign::Percent => "%",
            };
            let line = div()
                .flex()
                .items_start()
                .w_full()
                .pl(px(pad_x + 4.))
                .pr(px(pad_x))
                .pt(px(pad_top - 3.))
                .pb(px(pad_bottom - 3.))
                .child(row().flex_shrink_0().justify_center().w(px(14.)).h(px(36.)).font_family(crate::theme::MONO).text_size(px(14.)).font_weight(FontWeight::SEMIBOLD).text_color(c.tint).child(sign))
                .child(written.flex_1())
                .child(row().self_end().flex_shrink_0().h(px(36.)).gap(px(4.)).child(keys).child(say(send).dim(Dim::Xs)));
            if top { card.child(bar).child(line) } else { card.child(line).child(bar) }.into_any_element()
        }
        Layout::Dock => {
            // A phone has no room for the gaps.
            let (one, far) = (look.dock.joined || wide < 460., px(if look.dock.apart { 14. } else { 7. }));
            let bend = px(if frame.corner == Corner::Square { 6. } else { 19. });
            let piece = || quiet(row(), c).h(px(38.)).px(px(6.)).rounded(bend).bg(ground).border_1().border_color(c.rim).when(frame.elevation != Elevation::Flat, |d| d.shadow(shadow_card(c)));
            let bar = if one {
                piece().w_full().child(add).child(enhance).child(model).child(readings).child(keys).child(say(send).dim(Dim::Xs))
            } else {
                row()
                    .w_full()
                    .gap(far)
                    .child(piece().flex_shrink_0().child(add).child(enhance))
                    .child(piece().flex_1().min_w_0().child(model))
                    .when(told || acts, |d| d.child(piece().flex_shrink_0().when(told, |d| d.child(readings)).when(acts, |d| d.child(keys))))
                    .child(say(send).dim(Dim::Md).h(px(38.)).when(!verbed, |b| b.w(px(38.))).rounded(bend))
            };
            let card = card.child(written.px(px(pad_x)).pt(px(pad_top)).pb(px(pad_bottom)));
            col().w_full().gap(far).map(|d| if look.dock.over { d.child(bar).child(card) } else { d.child(card).child(bar) }).into_any_element()
        }
        _ => {
            let page = layout == Layout::Page;
            let tools = row().flex_shrink_0().gap(px(4.)).child(add).child(enhance);
            let ends = row().flex_shrink_0().gap(px(4.)).child(readings).child(keys).child(say(send).dim(Dim::Xs));
            let controls = quiet(row(), c)
                .w_full()
                .min_h(px(28.))
                .when(frame.divider && !page, |d| d.pt(px(6.)).border_t_1().border_color(c.foreground.opacity(0.09)))
                .map(|d| if frame.tools_end { d.child(model).child(tools).child(ends) } else { d.child(tools).child(model).child(ends) });
            if !page {
                let (over, under) = joined;
                return card.px(px(pad_x)).pt(px(pad_top)).pb(px(pad_bottom)).gap(px(gap)).when(over, |d| d.rounded_t(px(0.))).when(under, |d| d.rounded_b(px(0.))).child(written).child(controls).into_any_element();
            }
            let ruled = ui::blend(c.border, if frame.accent { c.tint } else { c.foreground.opacity(0.4) }, lit);
            let controls = if look.page.quiet { ui::fold("page-controls", wanted, window, cx, move |_, _| controls.into_any_element()) } else { Some(controls.into_any_element()) };
            card.gap(px(gap))
                .border_color(ruled)
                .map(|d| match look.page.rule {
                    Rule::Top => d.border_t_1().px(px(4.)).pt(px(pad_top)),
                    Rule::Side => d.border_l_2().pl(px(12.)),
                    Rule::None => d.px(px(4.)),
                })
                .child(written)
                .children(controls)
                .into_any_element()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{prefs, thread::ThreadView};
    use core::prelude::v1::test;

    #[test]
    fn a_desk_is_a_card_where_two_columns_do_not_fit() {
        let look = ComposerLook { layout: Some(Layout::Desk), ..Default::default() };
        assert!(Shape::of(&look, 700.).is(Layout::Desk));
        assert!(Shape::of(&look, 420.).is(Layout::Card));
    }

    /// The words are drawn, and what is in the box stays in it, in every layout and at every width.
    #[gpui_kit::test]
    fn every_layout_holds_the_words_and_send(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        for (n, layout) in [Layout::Card, Layout::Strip, Layout::Line, Layout::Page, Layout::Terminal, Layout::Dock, Layout::Desk].into_iter().enumerate() {
            cx.update(|cx| {
                prefs::pretend(prefs::Prefs { composer: ComposerLook { layout: Some(layout), ..Default::default() }, ..Default::default() }, cx);
                crate::store::store(cx).update(cx, |s, _| s.sessions.push(Session { id: format!("layout-{n}"), ..Default::default() }));
            });
            let (_, cx) = cx.add_window_view(|window, cx| ThreadView::new(format!("layout-{n}"), window, cx));
            for wide in [900., 390.] {
                cx.simulate_resize(size(gpui_kit::px(wide), gpui_kit::px(800.)));
                for _ in 0..3 {
                    cx.run_until_parked();
                    cx.update(|window, _| window.refresh());
                }
                cx.run_until_parked();
                let mut at = |name: &'static str| cx.debug_bounds(name).unwrap_or_else(|| panic!("{layout:?} at {wide} has no {name}"));
                let (whole, words, send) = (at("composer"), at("composer-words"), at("composer-send"));
                assert!(send.right() <= whole.right() && send.left() >= whole.left(), "{layout:?} at {wide}: send {send:?} in {whole:?}");
                assert!(words.size.width > gpui_kit::px(180.) && words.right() <= whole.right(), "{layout:?} at {wide}: words {words:?}");
                assert!(!words.intersects(&send), "{layout:?} at {wide}: {words:?} under {send:?}");
            }
        }
    }
}
