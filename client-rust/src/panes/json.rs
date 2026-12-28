//! Data as a tree that folds, and a record as its fields. A port of JsonView and FieldList in
//! client/src/components/tool-parts.tsx.

use super::{LINE, TALL, name};
use crate::{
    i, motion,
    steps::{gives_way, reach},
    theme::{Colors, MONO, colors, px},
    tools,
    ui::{self, Dim, col, icon, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;

/// How many of a node's children are drawn before the rest is asked for.
const MOST: usize = 300;
/// How wide a letter of code is at the size values are read in.
pub const LETTER: f32 = 12. * 0.6;

fn atom(value: &Value) -> String {
    match value {
        Value::Array(_) => "[\u{2026}]".into(),
        Value::Object(_) => "{\u{2026}}".into(),
        other => other.to_string(),
    }
}

/// What a folded node holds, on its own line.
fn summary(value: &Value) -> String {
    let (all, count): (Vec<String>, usize) = match value {
        Value::Array(list) => (list.iter().take(4).map(atom).collect(), list.len()),
        Value::Object(map) => (map.iter().take(4).map(|(k, v)| format!("{k}: {}", atom(v))).collect(), map.len()),
        other => (vec![atom(other)], 1),
    };
    tools::clip(&format!("{}{}", all.join(", "), if count > 4 { ", \u{2026}" } else { "" }), 72)
}

struct Place<'a> {
    id: String,
    key: Option<&'a str>,
    nth: Option<usize>,
    depth: usize,
    last: bool,
}

fn node(at: Place, value: &Value, preview: usize, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let quiet = c.muted_fg;
    let mark = |text: &'static str| div().flex_shrink_0().text_color(quiet).child(text);
    let label = |d: Div| {
        d.children(at.nth.map(|n| div().flex_shrink_0().text_color(quiet).child(n.to_string()))).children(at.key.map(|k| div().flex_shrink_0().text_color(c.kind_fetch).child(format!("{k}:"))))
    };
    let (open_mark, end_mark) = if value.is_array() { ("[", "]") } else { ("{", "}") };
    let count = value.as_array().map(Vec::len).or(value.as_object().map(|o| o.len())).unwrap_or(0);
    if count == 0 {
        let tone = match value {
            Value::String(_) => c.success,
            Value::Number(_) => c.kind_edit,
            Value::Bool(_) => c.kind_think,
            _ => quiet,
        };
        return label(div().flex().items_start().gap(px(4.)).child(div().w(px(12.)).flex_shrink_0())).child(div().flex_1().min_w_0().text_color(tone).child(format!("{value}{}", if at.last { "" } else { "," }))).into_any_element();
    }
    let open = window.use_keyed_state(name(&at.id, "open"), cx, |_, _| at.depth < preview);
    let all = window.use_keyed_state(name(&at.id, "whole"), cx, |_, _| false);
    let (is_open, shown) = (*open.read(cx), if *all.read(cx) { count } else { count.min(MOST) });
    let line = label(row().w_full().min_w_0().gap(px(4.)).child(icon(if is_open { i!("chevron-down") } else { i!("chevron-right") }, 12., quiet)))
        .child(mark(open_mark))
        .when(!is_open, |d| d.child(div().min_w_0().truncate().text_color(quiet).child(summary(value))).child(mark(end_mark)));
    let line = reach(div().id(name(&at.id, "line")).w_full().rounded(px(6.)).cursor_pointer().hover(|s| s.bg(c.hover)).child(line), c).on_click(move |_, _, cx| open.update(cx, |open, cx| {
        *open = !*open;
        cx.notify();
    }));
    if !is_open {
        return line.into_any_element();
    }
    let mut under: Vec<AnyElement> = Vec::new();
    let mut child = |n: usize, key: Option<&str>, value: &Value| {
        let place = Place { id: format!("{}/{n}", at.id), key, nth: key.is_none().then_some(n), depth: at.depth + 1, last: n + 1 == count };
        under.push(node(place, value, preview, c, window, cx));
    };
    match value {
        Value::Array(list) => list.iter().take(shown).enumerate().for_each(|(n, v)| child(n, None, v)),
        Value::Object(map) => map.iter().take(shown).enumerate().for_each(|(n, (k, v))| child(n, Some(k), v)),
        _ => {}
    }
    let more = (count > shown).then(|| reach(div().id(name(&at.id, "more")).rounded(px(6.)).cursor_pointer().text_color(quiet).child(format!("{} more \u{2026}", count - shown)), c).on_click(move |e, window, cx| {
        gives_way(e, window, cx);
        all.update(cx, |all, cx| {
            *all = true;
            cx.notify();
        })
    }));
    col()
        .w_full()
        .child(line)
        .child(col().ml(px(6.)).pl(px(8.)).border_l_1().border_color(c.border).children(under).children(more))
        .child(div().pl(px(16.)).child(mark(end_mark)))
        .into_any_element()
}

/// The tree in its box, with `end` left free after its lines. `most` is how tall it may be before it scrolls.
pub fn plain(id: &str, value: &Value, preview: usize, end: f32, most: Option<f32>, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let root = node(Place { id: format!("{id}-tree"), key: None, nth: None, depth: 0, last: true }, value, preview, &c, window, cx);
    div()
        .w_full()
        .rounded(px(9.))
        .bg(c.muted)
        .overflow_hidden()
        .child(ui::scroller(name(id, "tree"), div().pl(px(12.)).pr(px(end)).py(px(8.)).font_family(MONO).text_size(px(12.)).line_height(px(20.)).child(root)).when_some(most, |s, most| s.tall(most)).wraps(true))
        .into_any_element()
}

/// `preview` is how many levels stand open by themselves.
pub fn tree(id: &str, value: &Value, preview: usize, window: &mut Window, cx: &mut App) -> AnyElement {
    let copied = value.clone();
    div()
        .relative()
        .w_full()
        .child(plain(id, value, preview, 36., Some(TALL), window, cx))
        .child(div().absolute().top(px(4.)).right(px(4.)).child(key(name(id, "copy-tree"), i!("copy"), "Copy").dim(Dim::Xs).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(tools::pretty(&copied))))))
        .into_any_element()
}

/// The data itself, folded, for a view that showed only some of it.
pub fn raw(id: &str, value: &Value, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let state = window.use_keyed_state(name(id, "raw-open"), cx, |_, _| false);
    let open = *state.read(cx);
    let turned = motion::follow(name(id, "raw-turn"), if open { 1. } else { 0. }, motion::Feel(0.32, 0.92), window, cx).clamp(0., 1.);
    let line = row()
        .id(name(id, "raw-key"))
        .role(Role::Button)
        .aria_expanded(open)
        .gap(px(4.))
        .rounded(px(6.))
        .cursor_pointer()
        .text_size(px(12.))
        .line_height(px(16.))
        .text_color(c.muted_fg)
        .hover(|s| s.text_color(c.foreground))
        .child(icon(i!("chevron-right"), 12., c.muted_fg).with_transformation(Transformation::rotate(percentage(turned * 0.25))))
        .child("Raw JSON")
        .map(|d| reach(d, &c))
        .on_click(move |_, _, cx| state.update(cx, |open, cx| {
            *open = !*open;
            cx.notify();
        }));
    let body = ui::fold(name(id, "raw-fold"), open, window, cx, |window, cx| div().w_full().pt(px(4.)).child(tree(&format!("{id}-raw"), value, 2, window, cx)).into_any_element());
    col().w_full().child(row().child(line)).children(body).into_any_element()
}

/// A record, its names in a column as wide as the longest of them, at the size the tree has the same data.
pub fn fields(list: Vec<(String, String)>, c: &Colors) -> AnyElement {
    let longest = list.iter().map(|(k, _)| k.chars().count()).max().unwrap_or(0);
    // A little over, so that nothing lost in rounding breaks a name.
    let wide = longest as f32 * LETTER + 2.;
    col()
        .w_full()
        .rounded(px(9.))
        .bg(c.muted)
        .px(px(12.))
        .py(px(8.))
        .gap(px(2.))
        .font_family(MONO)
        .text_size(px(12.))
        .line_height(px(LINE))
        .children(list.into_iter().map(|(k, v)| {
            div().flex().items_start().gap(px(12.)).child(div().w(px(wide)).max_w(relative(0.5)).flex_shrink_0().text_color(c.muted_fg).child(k)).child(div().flex_1().min_w_0().child(v))
        }))
        .into_any_element()
}

/// What a call was given: a line for each thing when they are all short, else the tree.
pub fn input(id: &str, value: &Value, window: &mut Window, cx: &mut App) -> AnyElement {
    let short = |v: &Value| match v {
        Value::Array(_) | Value::Object(_) => None,
        Value::String(s) if s.contains('\n') || s.len() > 400 => None,
        Value::String(s) => Some(s.clone()),
        other => Some(other.to_string()),
    };
    let flat: Option<Vec<(String, String)>> = value.as_object().and_then(|o| o.iter().map(|(k, v)| Some((k.clone(), short(v)?))).collect());
    match flat {
        Some(list) => fields(list, &colors(cx)),
        None => tree(id, value, 2, window, cx),
    }
}
