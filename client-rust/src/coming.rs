//! What stands in for what is still on its way: bars in the shape of what will be there, so that nothing jumps
//! when it comes. A wheel (`ui::spinner`) is for what somebody started and waits on: a key at work, an upload, a
//! shell that opens.

use crate::{
    theme::{Colors, px},
    ui::{col, row, skeleton},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

/// A bar as wide as there is room for.
pub const WIDE: f32 = 4_000.;

/// How large the `n`th of them is between these two: as uneven as words are, and the same on every draw.
fn uneven(n: usize, least: f32, most: f32) -> f32 {
    least + (most - least) * ((n as f32 * 0.618_034 + 0.4) % 1.)
}

/// Lines of words, none of them longer than `most`.
pub fn lines(id: &'static str, count: usize, most: f32, c: &Colors) -> Div {
    col().gap(px(8.)).children((0..count).map(|n| skeleton((id, n), uneven(n, most / 2., most), 12., c)))
}

/// The lines of a list, for whatever holds them: a mark, a name, what stands at the end, and a quiet line under
/// the name where one is tall enough for it.
pub fn rows(id: &'static str, count: usize, tall: Pixels, c: &Colors) -> Vec<AnyElement> {
    (0..count)
        .map(|n| {
            let bar = |k: usize, w: f32, h: f32| skeleton((id, n * 4 + k), w, h, c);
            row()
                .w_full()
                .flex_shrink_0()
                .h(tall)
                .px(px(16.))
                .gap(px(12.))
                .child(div().flex_shrink_0().child(bar(0, 18., 18.)))
                .child(col().flex_1().min_w_0().gap(px(8.)).child(bar(1, uneven(n, 100., 230.), 12.)).when(tall > px(44.), |d| d.child(bar(2, uneven(n + 3, 150., 380.), 10.))))
                .child(div().flex_shrink_0().child(bar(3, 40., 12.)))
                .into_any_element()
        })
        .collect()
}

/// Short lines, each a mark and a name: what a tree, a menu or a list of threads is made of.
pub fn names(id: &'static str, count: usize, tall: Pixels, c: &Colors) -> Vec<AnyElement> {
    (0..count)
        .map(|n| {
            let mark = div().flex_shrink_0().child(skeleton((id, n * 2), 16., 16., c));
            row().w_full().flex_shrink_0().h(tall).px(px(10.)).gap(px(10.)).child(mark).child(skeleton((id, n * 2 + 1), uneven(n, 80., 190.), 12., c)).into_any_element()
        })
        .collect()
}

/// Rows of two lines: a tile, a name, and what is said under it (`thread_row`).
pub fn doubles(id: &'static str, count: usize, tall: Pixels, c: &Colors) -> Vec<AnyElement> {
    (0..count)
        .map(|n| {
            let bar = |k: usize, w: f32, h: f32| skeleton((id, n * 3 + k), w, h, c);
            let words = col().flex_1().min_w_0().gap(px(8.)).child(bar(1, uneven(n, 90., 180.), 12.)).child(bar(2, uneven(n + 3, 70., 140.), 10.));
            row().w_full().flex_shrink_0().h(tall).px(px(8.)).gap(px(10.)).child(div().flex_shrink_0().child(bar(0, 32., 32.))).child(words).into_any_element()
        })
        .collect()
}

/// Things without a mark, each a name over a quiet line.
pub fn pairs(id: &'static str, count: usize, c: &Colors) -> Div {
    col().gap(px(20.)).children((0..count).map(|n| col().gap(px(8.)).child(skeleton((id, n * 2), uneven(n, 120., 240.), 12., c)).child(skeleton((id, n * 2 + 1), uneven(n + 3, 80., 170.), 10., c))))
}

/// How much of something is used, so many times: what it is, the figure, and its bar.
pub fn meters(id: &'static str, count: usize, c: &Colors) -> Div {
    col().w_full().gap(px(16.)).children((0..count).map(|n| {
        let bar = |k: usize, w: f32, h: f32| skeleton((id, n * 3 + k), w, h, c);
        let words = row().gap(px(12.)).child(div().flex_1().min_w_0().child(bar(0, uneven(n, 80., 150.), 12.))).child(div().flex_shrink_0().child(bar(1, 28., 12.)));
        col().gap(px(9.)).child(words).child(bar(2, WIDE, 6.))
    }))
}

/// A conversation: what was said, at the right, then two steps and the answer.
pub fn talk(id: &'static str, c: &Colors) -> Div {
    let turn = |n: usize, said: f32, answer: usize| {
        let bar = |k: usize, w: f32, h: f32| skeleton((id, n * 16 + k), w, h, c);
        let step = |k: usize, w: f32| row().gap(px(10.)).child(div().flex_shrink_0().child(bar(k, 16., 16.))).child(bar(k + 1, w, 12.));
        col()
            .w_full()
            .gap(px(22.))
            .child(row().w_full().justify_end().child(bar(0, said, 42.)))
            .child(col().gap(px(12.)).child(step(1, 210.)).child(step(3, 150.)))
            .child(col().gap(px(10.)).children((0..answer).map(|k| bar(5 + k, if k + 1 == answer { 240. } else { WIDE }, 12.))))
    };
    col().w_full().gap(px(36.)).child(turn(0, 260., 4)).child(turn(1, 340., 3))
}

/// A page of words: two parts of it, each under its name.
pub fn prose(id: &'static str, c: &Colors) -> Div {
    col().w_full().gap(px(28.)).children((0..2usize).map(|part| {
        let bar = |k: usize, w: f32, h: f32| skeleton((id, part * 8 + k), w, h, c);
        col().gap(px(10.)).child(div().pb(px(4.)).child(bar(0, 200. - 50. * part as f32, 18.))).children((1..5).map(|k| bar(k, if k == 4 { 280. } else { WIDE }, 12.)))
    }))
}

/// The bars of a chart, all on one line.
pub fn chart(id: &'static str, count: usize, tall: f32, c: &Colors) -> Div {
    div().flex().items_end().w_full().h(px(tall)).gap(px(4.)).children((0..count).map(|n| div().flex_1().min_w_0().child(skeleton((id, n), WIDE, uneven(n, 0.2, 0.95) * tall, c))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::{self, colors};
    use core::prelude::v1::test;

    #[test]
    fn no_two_bars_beside_each_other_are_alike() {
        let wide: Vec<f32> = (0..24).map(|n| uneven(n, 100., 200.)).collect();
        assert!(wide.iter().all(|w| (100. ..=200.).contains(w)));
        assert!(wide.windows(2).all(|two| (two[0] - two[1]).abs() > 10.), "{wide:?}");
    }

    struct Page {
        drawn: usize,
    }
    impl Render for Page {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            self.drawn += 1;
            let c = colors(cx);
            col()
                .w(px(300.))
                .child(div().debug_selector(|| "rows".into()).child(crate::ui::rows(&c, rows("rows", 3, px(60.), &c))))
                .child(div().debug_selector(|| "prose".into()).child(prose("prose", &c)))
                .child(div().debug_selector(|| "chart".into()).child(chart("chart", 8, 90., &c)))
                .child(div().debug_selector(|| "lines".into()).child(lines("lines", 4, 900., &c)))
                .child(div().debug_selector(|| "names".into()).children(names("names", 3, px(32.), &c)))
                .child(div().debug_selector(|| "pairs".into()).child(pairs("pairs", 3, &c)))
                .child(div().debug_selector(|| "meters".into()).child(meters("meters", 2, &c)))
                .child(div().debug_selector(|| "talk".into()).child(talk("talk", &c)))
        }
    }

    /// They are as tall as what they stand for, no wider than the page, and it is not drawn again to move them.
    #[gpui_kit::test]
    fn they_keep_the_place_of_what_comes_and_leave_the_page_alone(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            theme::apply(None, cx);
        });
        let (page, cx) = cx.add_window_view(|_, _| Page { drawn: 0 });
        cx.run_until_parked();
        let drawn = page.read_with(cx, |page, _| page.drawn);
        for name in ["rows", "names", "pairs", "meters", "talk", "prose", "chart", "lines"] {
            let at = cx.debug_bounds(name).unwrap_or_else(|| panic!("{name} is drawn"));
            assert!(at.size.width <= px(300.) && at.size.height > px(40.), "{name}: {at:?}");
        }
        // Three lines, two rules between them and the edge of the card.
        let tall = cx.debug_bounds("rows").unwrap().size.height;
        assert!((tall - px(180.)).abs() < px(6.), "{tall:?}");
        cx.executor().advance_clock(std::time::Duration::from_secs(2));
        cx.run_until_parked();
        assert_eq!(page.read_with(cx, |page, _| page.drawn), drawn);
    }
}
