//! A fence of JSON in an answer: its fields laid out to be read, or the source as it is.

use super::{chip, state_tone};
use crate::{
    i,
    panes::{code_pane, highlighted, json},
    theme::{MONO, colors, px},
    tools,
    transcript::prose,
    ui::{self, Dim, col, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;

/// Past this it scrolls inside itself.
const TALL: f32 = 448.;
/// Past this the source is shown without colours, which are slow to work out.
const COLOURED: usize = 20_000;

/// The object or list that a text is, when it is nothing else.
pub fn read(text: &str) -> Option<Value> {
    serde_json::from_str::<Value>(text.trim()).ok().filter(|v| v.is_object() || v.is_array())
}

pub fn card(id: &str, value: &Value, window: &mut Window, cx: &mut App) -> AnyElement {
    card_with(id, value, |window, cx| fields(id, value, window, cx), window, cx)
}

/// The same with a View of the caller's own.
pub fn card_with(id: &str, value: &Value, view: impl FnOnce(&mut Window, &mut App) -> AnyElement, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let name = |part: &str| SharedString::from(format!("{id}-{part}"));
    let state = window.use_keyed_state(name("source"), cx, |_, _| false);
    let source = *state.read(cx);
    let pretty = tools::pretty(value);
    let body = if !source {
        ui::scroller(name("view"), view(window, cx)).tall(TALL).wraps(true).into_any_element()
    } else if pretty.len() > COLOURED {
        div().p(px(8.)).child(code_pane(name("long"), pretty.clone(), &c)).into_any_element()
    } else {
        ui::scroller(name("code"), div().px(px(14.)).py(px(10.)).child(highlighted(name("json"), &pretty, "json", true))).tall(TALL).wraps(true).into_any_element()
    };
    let head = row()
        .w_full()
        .pl(px(14.))
        .pr(px(6.))
        .py(px(4.))
        .gap(px(6.))
        .border_b_1()
        .border_color(c.border)
        .child(div().flex_1().font_family(MONO).text_size(px(11.)).text_color(c.muted_fg).child("json"))
        .child(ui::segmented(name("flip"), ["View", "Source"], source as usize, move |n, _, cx| {
            state.update(cx, |source, cx| {
                *source = n == 1;
                cx.notify();
            })
        }))
        .child(key(name("copy"), i!("copy"), "Copy").dim(Dim::Xs).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(pretty.clone()))));
    col().w_full().rounded(px(12.)).border_1().border_color(c.border).bg(c.well).overflow_hidden().child(head).child(body).into_any_element()
}

/// Each field of an object under its name. A list is its tree.
fn fields(id: &str, value: &Value, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let name = |part: &str| SharedString::from(format!("{id}-{part}"));
    let Some(map) = value.as_object().filter(|map| !map.is_empty()) else {
        return div().p(px(8.)).child(json::plain(&name("tree"), value, 2, 0., None, window, cx)).into_any_element();
    };
    let fields = map.iter().enumerate().map(|(n, (label, value))| {
        let shown = match value {
            Value::String(s) if state_tone(s).is_some() => row().child(chip(s, state_tone(s).unwrap_or_default(), &c)).into_any_element(),
            Value::String(s) => prose(name(&format!("text-{n}")), s.clone(), false, cx).into_any_element(),
            Value::Object(_) | Value::Array(_) => json::plain(&name(&format!("tree-{n}")), value, 2, 0., None, window, cx),
            other => div().font_family(MONO).text_size(px(13.)).child(other.to_string()).into_any_element(),
        };
        col().w_full().px(px(14.)).py(px(10.)).gap(px(4.)).when(n > 0, |d| d.border_t_1().border_color(c.border))
            .child(div().font_family(MONO).text_size(px(11.)).text_color(c.muted_fg).child(label.clone()))
            .child(shown)
    });
    col().w_full().children(fields.collect::<Vec<_>>()).into_any_element()
}
