//! What a chart says where it is pointed at: the column under the pointer, the nearest point of a scatter,
//! the cell of a heatmap or the spoke of a radar, with its values in full.

use super::{list, palette, text};
use crate::{
    lang::{num, words},
    motion::{Glider, Ground},
    theme::{Colors, px},
    ui::{self, col, row},
    usage::count,
};
use gpui_kit::{prelude::FluentBuilder as _, px as raw, *};
use serde_json::Value;
use std::{cell::Cell, rc::Rc};

/// How near a point the pointer has to be, how far the card stands off, and how wide one column of it gets.
const REACH: f32 = 16.;
const OFF: f32 = 8.;
const WIDE: f32 = 260.;
/// Series that do not fit under each other stand side by side, in no more columns than this.
const ACROSS: usize = 4;

#[derive(Clone, Debug, PartialEq)]
struct Line {
    tone: Option<Hsla>,
    name: String,
    value: String,
}

#[derive(Clone, Debug, PartialEq)]
struct Reading {
    label: String,
    lines: Vec<Line>,
}

/// Lies over the plot of a chart, and is as large as it. `points` are where the points of a scatter, the
/// cells of a heatmap or the ends of a radar's spokes are, as shares of the plot. The others have columns.
pub fn layer(v: &Value, path: &str, points: &[(f32, f32)], c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let held = window.use_keyed_state(SharedString::from(format!("{path}-reading")), cx, |_, _| None::<usize>);
    let columns = list(v, "labels").len();
    let kind = text(v, "kind");
    let scatter = kind == "scatter";
    let there = |n: usize| !scatter || value(v, 0, n).and(value(v, 1, n)).is_some();
    let spots: Option<Vec<Option<(f32, f32)>>> = matches!(kind.as_str(), "scatter" | "heatmap" | "radar").then(|| points.iter().enumerate().map(|(n, at)| there(n).then_some(*at)).collect());
    // Only between the points of a scatter there is ground that means nothing.
    let reach: f32 = if scatter { px(REACH).into() } else { f32::INFINITY };
    // The card stands beside a cell, not on it.
    let half = if kind == "heatmap" { 0.5 / list(v, "series").len().max(1) as f32 } else { 0. };
    let said = (*held.read(cx)).and_then(|n| Some((n, read(v, n, c)?)));
    // Where it stands across, and how far down when it belongs to a point.
    let stand = said.as_ref().map(|(n, _)| match &spots {
        Some(spots) => spots.get(*n).copied().flatten().map_or((0., 0., None), |(x, y)| (x - half, x + half, Some(y))),
        None => (*n as f32 / columns as f32, (*n + 1) as f32 / columns as f32, None),
    });
    let glider = window.use_keyed_state(SharedString::from(format!("{path}-glide")), cx, |_, _| Glider::default()).read(cx).clone();
    let on = said.as_ref().map(|(n, _)| *n);
    let mark = stand.zip(on).filter(|(s, _)| s.2.is_none()).map(|((from, to, _), n)| div().debug_selector(|| "chart-column".into()).absolute().top_0().bottom_0().left(relative(from)).w(relative(to - from)).child(glider.mark(n)));
    let card = said.zip(stand).map(|((_, said), stand)| said.beside(stand, *c));

    let place = Rc::new(Cell::new(Bounds::<Pixels>::default()));
    let seat = place.clone();
    let find = Rc::new(move |at: Point<Pixels>| {
        let b = place.get();
        let (at, room) = ((f32::from(at.x - b.left()), f32::from(at.y - b.top())), (f32::from(b.size.width), f32::from(b.size.height)));
        match &spots {
            Some(spots) => nearest(spots, at, room, reach),
            None => column(at.0, room.0, columns),
        }
    });
    let (moved, tapped, left, away) = (held.clone(), held.clone(), held.clone(), held);
    let under = find.clone();
    div()
        .id(SharedString::from(format!("{path}-hover")))
        .absolute()
        .inset_0()
        .child(canvas(move |b, _, _| seat.set(b), |_, _, _, _| {}).absolute().inset_0())
        .on_mouse_move(move |e, _, cx| show(&moved, under(e.position), cx))
        // What a finger opened stays until the next tap: the page may move under it meanwhile.
        .on_hover(move |on, window, cx| {
            if !*on && !window.last_input_was_touch() {
                show(&left, None, cx);
            }
        })
        // A finger presses only when it is let go of without having scrolled, so this is a tap. A click
        // listener would do as well, but redraws the whole window for every press.
        .on_mouse_down(MouseButton::Left, move |e, window, cx| {
            if window.last_input_was_touch() {
                let to = find(e.position);
                let again = *tapped.read(cx) == to;
                show(&tapped, to.filter(|_| !again), cx);
            }
        })
        .on_mouse_down_out(move |_, _, cx| show(&away, None, cx))
        .child(glider.ground(Ground::new(c.foreground.opacity(0.07), 4.)))
        .children(mark)
        .children(card)
        .into_any_element()
}

/// Draws again only when it is another column.
fn show(held: &Entity<Option<usize>>, to: Option<usize>, cx: &mut App) {
    if *held.read(cx) != to {
        held.update(cx, |at, cx| {
            *at = to;
            cx.notify();
        });
    }
}

impl Reading {
    /// The card, once it is known how large it is and how large the plot is.
    fn beside(self, (from, to, down): (f32, f32, Option<f32>), c: Colors) -> impl IntoElement {
        canvas(
            move |b, window, cx| {
                let (w, h) = (f32::from(b.size.width), f32::from(b.size.height));
                let most = self.lines.len().min(ACROSS);
                let mut across = 1;
                let (mut card, took) = loop {
                    let wide = if across == 1 { px(WIDE).min(b.size.width) } else { b.size.width };
                    let mut card = self.card(across, wide, &c);
                    let took = card.layout_as_root(size(AvailableSpace::Definite(wide), AvailableSpace::MaxContent), window, cx);
                    if took.height <= b.size.height || across >= most {
                        break (card, took);
                    }
                    across += 1;
                };
                let off = f32::from(px(OFF));
                let x = side(from * w - off, to * w + off, took.width.into(), w);
                let y = down.map_or(0., |y| within(y * h, took.height.into(), h));
                card.prepaint_at(b.origin + point(raw(x.round()), raw(y.round())), window, cx);
                card
            },
            |_, mut card: AnyElement, window, cx| card.paint(window, cx),
        )
        .absolute()
        .inset_0()
    }

    fn card(&self, across: usize, wide: Pixels, c: &Colors) -> AnyElement {
        let marked = self.lines.iter().any(|l| l.tone.is_some());
        let line = |l: &Line| {
            row()
                .gap(px(6.))
                .when(marked, |d| d.child(div().flex_shrink_0().size(px(8.)).rounded(px(2.)).when_some(l.tone, |d, tone| d.bg(tone))))
                .when(!l.name.is_empty(), |d| d.child(div().min_w_0().truncate().text_color(c.muted_fg).child(l.name.clone())))
                .child(div().flex_shrink_0().ml_auto().pl(px(6.)).font_weight(FontWeight::MEDIUM).child(l.value.clone()))
        };
        col()
            .debug_selector(|| "chart-card".into())
            .max_w(wide)
            .gap(px(4.))
            .px(px(10.))
            .py(px(8.))
            .rounded(px(10.))
            .bg(c.popover)
            .shadow(ui::shadow_float(c))
            .text_size(px(12.))
            .line_height(px(17.))
            .text_color(c.foreground)
            .when(!self.label.is_empty(), |d| d.child(div().line_clamp(2).font_weight(FontWeight::MEDIUM).child(self.label.clone())))
            .when(!self.lines.is_empty(), |d| d.child(row().items_start().gap(px(14.)).children(self.lines.chunks(self.lines.len().div_ceil(across)).map(|part| col().flex_grow_1().min_w_0().gap(px(2.)).children(part.iter().map(line))))))
            .into_any_element()
    }
}

/// What a series says at a label, when it says anything.
fn value(v: &Value, series: usize, n: usize) -> Option<f64> {
    num(&v["series"][series]["values"][n]).filter(|n| n.is_finite())
}

fn read(v: &Value, n: usize, c: &Colors) -> Option<Reading> {
    let (kind, series) = (text(v, "kind"), list(v, "series"));
    let lines: Vec<Line> = match kind.as_str() {
        "scatter" => {
            let at = [value(v, 0, n)?, value(v, 1, n)?];
            series.iter().zip(at).map(|(s, n)| Line { tone: None, name: text(s, "name"), value: exact(n) }).collect()
        }
        "heatmap" => {
            let across = series.len().max(1);
            let (down, at) = (n / across, n % across);
            let said = value(v, at, down)?;
            return Some(Reading { label: words(&v["labels"][down]), lines: vec![Line { tone: None, name: text(&series[at], "name"), value: exact(said) }] });
        }
        _ if n >= list(v, "labels").len() => return None,
        "waterfall" => {
            let step = value(v, 0, n).map(|step| Line { tone: Some(if step < 0. { c.destructive } else { c.success }), name: "Change".into(), value: format!("{}{}", if step > 0. { "+" } else { "" }, exact(step)) });
            step.into_iter().chain([Line { tone: None, name: "Running total".into(), value: exact(total(v, n)) }]).collect()
        }
        _ => {
            let name = |s: &Value| if series.len() > 1 { text(s, "name") } else { String::new() };
            series.iter().enumerate().filter_map(|(at, s)| Some(Line { tone: Some(palette(at, c)), name: name(s), value: exact(value(v, at, n)?) })).collect()
        }
    };
    Some(Reading { label: words(&v["labels"][n]), lines })
}

/// Where a waterfall stands after this step.
fn total(v: &Value, n: usize) -> f64 {
    let (mut at, mut most) = (0f64, 0f64);
    for step in (0..=n).filter_map(|n| value(v, 0, n)) {
        at += step;
        most = most.max(at.abs()).max(step.abs());
    }
    if most == 0. {
        return 0.;
    }
    // Adding leaves crumbs in the last digits of the largest number: 0.1 + 0.2 - 0.3 is not quite nothing.
    let unit = 10f64.powi(13 - most.log10().floor() as i32);
    (at * unit).round() / unit
}

/// The whole number, its thousands set apart. An axis shortens them, this does not.
pub fn exact(n: f64) -> String {
    let size = n.abs();
    if size == 0. {
        return "0".into();
    }
    if !(1e-9..1e18).contains(&size) {
        return format!("{n:e}");
    }
    // Fifteen digits are what a number is sure of.
    let places = (14 - size.log10().floor() as i32).max(0) as usize;
    let said = format!("{size:.places$}");
    let (whole, part) = said.split_once('.').unwrap_or((said.as_str(), ""));
    let part = part.trim_end_matches('0');
    format!("{}{}{}{part}", if n < 0. { "-" } else { "" }, count(whole.parse().unwrap_or_default()), if part.is_empty() { "" } else { "." })
}

/// Labels share the width equally.
fn column(x: f32, wide: f32, count: usize) -> Option<usize> {
    (count > 0 && wide > 0. && (0. ..=wide).contains(&x)).then(|| ((x / wide * count as f32) as usize).min(count - 1))
}

fn nearest(spots: &[Option<(f32, f32)>], (x, y): (f32, f32), (w, h): (f32, f32), reach: f32) -> Option<usize> {
    let far = spots.iter().enumerate().filter_map(|(n, s)| s.map(|(sx, sy)| (n, (sx * w - x).hypot(sy * h - y))));
    far.filter(|(_, far)| *far <= reach).min_by(|a, b| a.1.total_cmp(&b.1)).map(|(n, _)| n)
}

/// The left edge of a card for what lies between these two: after it, else before it, else over the roomier side.
fn side(from: f32, to: f32, wide: f32, room: f32) -> f32 {
    let last = (room - wide).max(0.);
    if to <= last {
        to
    } else if from >= wide {
        from - wide
    } else if from > room - to {
        0.
    } else {
        last
    }
}

/// The top edge of a card in the middle of this, moved to where all of it is in the plot.
fn within(mid: f32, tall: f32, room: f32) -> f32 {
    (mid - tall / 2.).clamp(0., (room - tall).max(0.))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    fn values(r: &Reading) -> Vec<(&str, &str)> {
        r.lines.iter().map(|l| (l.name.as_str(), l.value.as_str())).collect()
    }

    #[test]
    fn a_value_is_said_in_full() {
        let said = [0., -0., 7., 999., 1000., 1234567., -45000.5, 0.125, -0.5, 1234.5678].map(exact);
        assert_eq!(said, ["0", "0", "7", "999", "1,000", "1,234,567", "-45,000.5", "0.125", "-0.5", "1,234.5678"]);
        assert_eq!(exact(0.1 + 0.2), "0.3");
        assert_eq!(exact(123_456_789_012_345_680.), "123,456,789,012,345,680");
        assert_eq!([exact(1e-12), exact(2e20)], ["1e-12", "2e20"]);
    }

    #[test]
    fn labels_share_the_width() {
        assert_eq!([0., 99., 100., 399., 400.].map(|x| column(x, 400., 4)), [Some(0), Some(0), Some(1), Some(3), Some(3)]);
        assert_eq!([column(-1., 400., 4), column(401., 400., 4), column(10., 400., 0), column(0., 0., 4)], [None; 4]);
    }

    #[test]
    fn the_nearest_point_within_reach_is_meant() {
        let spots = [Some((0.1, 0.5)), None, Some((0.2, 0.5))];
        let at = |x, y| nearest(&spots, (x, y), (100., 100.), 16.);
        assert_eq!([at(13., 50.), at(17., 50.), at(10., 66.), at(10., 67.)], [Some(0), Some(2), Some(0), None]);
        assert_eq!(nearest(&[None], (0., 0.), (100., 100.), 16.), None);
    }

    #[test]
    fn a_card_turns_round_before_the_edge() {
        assert_eq!(side(92., 208., 120., 400.), 208.);
        assert_eq!(side(292., 408., 120., 400.), 172.);
        // Room on neither side: it stays in the plot, over the side with more of it.
        assert_eq!([side(40., 160., 200., 300.), side(150., 260., 200., 300.)], [100., 0.]);
        assert_eq!(side(40., 60., 500., 300.), 0.);
        assert_eq!([within(10., 40., 200.), within(100., 40., 200.), within(195., 40., 200.), within(50., 300., 200.)], [0., 80., 160., 0.]);
    }

    #[test]
    fn a_missing_value_is_left_out() {
        let c = Colors::light();
        let v = json!({"kind": "line", "labels": ["Jan", "Feb"], "series": [{"name": "In", "values": [1200, null]}, {"name": "Out", "values": [0, "15000"]}, {"name": "Late", "values": [3]}]});
        let first = read(&v, 0, &c).unwrap();
        assert_eq!((first.label.as_str(), values(&first)), ("Jan", vec![("In", "1,200"), ("Out", "0"), ("Late", "3")]));
        let second = read(&v, 1, &c).unwrap();
        assert_eq!(values(&second), [("Out", "15,000")]);
        assert_eq!(second.lines[0].tone, Some(palette(1, &c)), "a series keeps its colour");
        assert_eq!(read(&v, 2, &c), None);
        let one = json!({"kind": "bar", "labels": ["Jan"], "series": [{"name": "In", "values": [5]}]});
        assert_eq!(values(&read(&one, 0, &c).unwrap()), [("", "5")]);
    }

    #[test]
    fn a_waterfall_says_the_step_and_where_it_leads() {
        let c = Colors::light();
        let v = json!({"kind": "waterfall", "labels": ["a", "b", "c", "d"], "series": [{"values": [0.1, 0.2, -0.3, null]}]});
        let at = |n| read(&v, n, &c).unwrap();
        assert_eq!(values(&at(1)), [("Change", "+0.2"), ("Running total", "0.3")]);
        assert_eq!(values(&at(2)), [("Change", "-0.3"), ("Running total", "0")]);
        assert_eq!(at(2).lines[0].tone, Some(c.destructive));
        assert_eq!(values(&at(3)), [("Running total", "0")]);
    }

    #[test]
    fn a_point_says_both_axes() {
        let c = Colors::light();
        let v = json!({"kind": "scatter", "labels": ["A"], "series": [{"name": "Cost", "values": [1500, 2]}, {"name": "Speed", "values": [2.5]}]});
        let first = read(&v, 0, &c).unwrap();
        assert_eq!((first.label.as_str(), values(&first)), ("A", vec![("Cost", "1,500"), ("Speed", "2.5")]));
        assert_eq!(read(&v, 1, &c), None);
    }

    #[test]
    fn a_heatmap_says_one_cell_and_a_radar_one_spoke() {
        let c = Colors::light();
        let series = json!([{"name": "Mon", "values": [12345, null]}, {"name": "Tue", "values": [2, 3.5]}]);
        let heat = json!({"kind": "heatmap", "labels": ["Early", "Late"], "series": series});
        let said = |n: usize| read(&heat, n, &c).map(|r| (r.label.clone(), values(&r).into_iter().map(|(name, value)| format!("{name} {value}")).collect::<Vec<_>>()));
        assert_eq!(said(0), Some(("Early".into(), vec!["Mon 12,345".into()])));
        assert_eq!(said(3), Some(("Late".into(), vec!["Tue 3.5".into()])));
        assert_eq!([said(2), said(4)], [None, None], "a cell without a value says nothing");
        let radar = json!({"kind": "radar", "labels": ["Early", "Late"], "series": series});
        assert_eq!(values(&read(&radar, 0, &c).unwrap()), [("Mon", "12,345"), ("Tue", "2")]);
        // Everywhere on them belongs to something.
        assert_eq!(nearest(&[Some((0.25, 0.5)), Some((0.75, 0.5))], (60., 0.), (100., 100.), f32::INFINITY), Some(1));
    }

    struct Page(Value);

    impl Render for Page {
        fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            div().relative().w(raw(400.)).h(raw(200.)).child(layer(&self.0, "chart", &[], &Colors::light(), window, cx))
        }
    }

    fn page(cx: &mut TestAppContext) -> &mut VisualTestContext {
        cx.update(|cx| gpui_kit::init(cx));
        let v = json!({"kind": "bar", "labels": ["a", "b", "c", "d"], "series": [{"name": "In", "values": [1, 2, 3, 4]}]});
        let (_, cx) = cx.add_window_view(move |_, _| Page(v));
        cx.run_until_parked();
        cx
    }

    fn touch(phase: TouchPhase, x: f32, y: f32, cx: &mut VisualTestContext) {
        cx.simulate_event(TouchEvent { id: TouchId(1), phase, position: point(raw(x), raw(y)), predicted_position: None, force: None });
    }

    /// The left edge of the column that is marked, after a tap here.
    fn tap(x: f32, y: f32, cx: &mut VisualTestContext) -> Option<f32> {
        touch(TouchPhase::Started, x, y, cx);
        touch(TouchPhase::Ended, x, y, cx);
        cx.debug_bounds("chart-column").map(|b| b.left().into())
    }

    #[gpui_kit::test]
    fn a_tap_opens_a_column_and_the_next_one_there_closes_it(cx: &mut TestAppContext) {
        let cx = page(cx);
        assert_eq!(tap(150., 100., cx), Some(100.));
        assert_eq!(tap(160., 40., cx), None);
        assert_eq!(tap(150., 100., cx), Some(100.));
        assert_eq!(tap(350., 100., cx), Some(300.));
        assert_eq!(tap(350., 300., cx), None, "a tap beside the plot closes it");
        touch(TouchPhase::Started, 150., 150., cx);
        touch(TouchPhase::Moved, 150., 50., cx);
        touch(TouchPhase::Ended, 150., 50., cx);
        assert!(cx.debug_bounds("chart-column").is_none(), "a finger that scrolls opens nothing");
    }

    #[gpui_kit::test]
    fn a_pointer_reads_a_column_and_the_card_stays_in_the_plot(cx: &mut TestAppContext) {
        let cx = page(cx);
        for x in [10., 150., 250., 390.] {
            cx.simulate_mouse_move(point(raw(x), raw(100.)), None::<MouseButton>, Modifiers::default());
            let card = cx.debug_bounds("chart-card").expect("a card");
            assert!(card.left() >= raw(0.) && card.right() <= raw(400.) && card.top() >= raw(0.) && card.bottom() <= raw(200.), "{x}: {card:?}");
        }
        cx.simulate_mouse_move(point(raw(390.), raw(400.)), None::<MouseButton>, Modifiers::default());
        assert!(cx.debug_bounds("chart-card").is_none());
    }
}
