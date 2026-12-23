//! Small pieces every part of the builder is made of.

use super::ink::Ink;
use crate::{
    float::{self, From},
    theme::{MONO, colors, px},
    ui::{Glyph, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;
use std::rc::Rc;

/// Something drawn by a closure, for what takes a view.
pub struct Drawn(Rc<dyn Fn(&mut Window, &mut App) -> AnyElement>);

impl Render for Drawn {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        (self.0.clone())(window, cx)
    }
}

pub fn drawn(draw: impl Fn(&mut Window, &mut App) -> AnyElement + 'static, cx: &mut App) -> AnyView {
    // What it shows may still be on its way when it opens.
    cx.new(|cx| {
        cx.observe(&crate::store::store(cx), |_, _, cx| cx.notify()).detach();
        Drawn(Rc::new(draw))
    })
    .into()
}

/// Something to read, opened where the pointer is.
pub fn popover(at: Point<Pixels>, width: f32, draw: impl Fn(&mut Window, &mut App) -> AnyElement + 'static, window: &mut Window, cx: &mut App) {
    let view = drawn(draw, cx);
    float::hang(Bounds::new(at, size(gpui_kit::px(2.), gpui_kit::px(2.))), From::TopLeft, width, view, window, cx);
}

/// A step's mark on a square of its own colour.
pub fn tile(glyph: Glyph, side: f32, tone: Hsla) -> Div {
    row().justify_center().flex_shrink_0().size(px(side)).rounded(px(7.)).bg(tone.opacity(0.14)).child(icon(glyph, side * 0.58, tone))
}

/// The name of a small part of a panel.
pub fn eyebrow(words: impl Into<SharedString>, ink: &Ink) -> Div {
    div().text_size(px(11.)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).text_color(ink.c.muted_fg).child(words.into())
}

pub fn mono(words: impl Into<SharedString>) -> Div {
    div().font_family(MONO).text_size(px(11.)).line_height(px(16.)).child(words.into())
}

/// Quiet words under or beside something.
pub fn hint(words: impl Into<SharedString>, ink: &Ink) -> Div {
    div().text_size(px(12.)).line_height(px(17.)).text_color(ink.c.muted_fg).child(words.into())
}

/// A line in which `code` and **what matters** stand out.
pub fn spoken(line: &str, ink: &Ink) -> StyledText {
    let mut said = String::new();
    let mut runs = Vec::new();
    let mut rest = line;
    while let Some(at) = rest.find(['`', '*']) {
        let mark = if rest[at..].starts_with("**") { "**" } else if rest[at..].starts_with('`') { "`" } else { "" };
        let end = Some(&rest[at + mark.len()..]).filter(|_| !mark.is_empty()).and_then(|r| r.find(mark));
        let Some(end) = end else {
            said.push_str(&rest[..=at]);
            rest = &rest[at + 1..];
            continue;
        };
        said.push_str(&rest[..at]);
        let inner = &rest[at + mark.len()..at + mark.len() + end];
        let from = said.len();
        said.push_str(inner);
        let code = mark == "`";
        runs.push((from..said.len(), code));
        rest = &rest[at + mark.len() * 2 + end..];
    }
    said.push_str(rest);
    let (soft, strong) = (ink.soft, ink.c.foreground);
    StyledText::new(said).with_highlights(runs.into_iter().map(|(r, code)| (r, HighlightStyle { color: Some(if code { soft } else { strong }), background_color: code.then_some(ink.c.muted), font_weight: (!code).then_some(FontWeight::MEDIUM), ..Default::default() })).collect::<Vec<_>>())
}

/// A JSON text's value, when it is one of several parts. One cut short still gives the text it starts with.
pub fn unwrapped(s: &str) -> Option<Value> {
    let t = s.trim();
    if !t.starts_with(['[', '{']) {
        return None;
    }
    if let Ok(v) = serde_json::from_str::<Value>(t) {
        return Some(v);
    }
    let rest = t.strip_prefix('{')?.trim_start().strip_prefix('"')?;
    let (key, rest) = rest.split_once('"')?;
    let body = rest.trim_start().strip_prefix(':')?.trim_start().strip_prefix('"')?;
    let mut said = String::new();
    let mut escaped = false;
    for ch in body.chars() {
        if ch == '"' && !escaped {
            break;
        }
        escaped = ch == '\\' && !escaped;
        said.push(ch);
    }
    let said = said.strip_suffix('\\').filter(|_| escaped).unwrap_or(&said);
    let said: String = serde_json::from_str(&format!("\"{said}\"")).ok()?;
    (key.chars().all(|c| c.is_alphanumeric() || c == '_')).then(|| serde_json::json!({key: said + " ..."}))
}

/// A value as a reader sees it: names over their values, and text as text.
pub fn value(id: &str, v: &Value, depth: usize, cx: &App) -> AnyElement {
    let c = colors(cx);
    let code = |s: String| div().font_family(MONO).text_size(px(11.5)).line_height(px(17.)).child(s).into_any_element();
    match v {
        Value::String(s) => match unwrapped(s).filter(|_| depth < 4) {
            Some(inner) => value(id, &inner, depth + 1, cx),
            None => div().w_full().text_size(px(12.)).line_height(px(18.)).child(crate::transcript::prose(SharedString::from(id.to_string()), s.clone(), false, cx)).into_any_element(),
        },
        Value::Array(a) if a.is_empty() => code("[]".into()),
        Value::Array(a) => col().gap(px(4.)).children(a.iter().enumerate().map(|(n, v)| value(&format!("{id}.{n}"), v, depth + 1, cx))).into_any_element(),
        Value::Object(o) if o.is_empty() => code("{}".into()),
        Value::Object(o) => named(id, o.iter().map(|(k, v)| (k.clone(), v.clone())), depth, cx).when(depth > 0, |d| d.border_l_1().border_color(c.border).pl(px(8.))).into_any_element(),
        other => code(other.to_string()),
    }
}

/// Names over their values.
pub fn named(id: &str, rows: impl Iterator<Item = (String, Value)>, depth: usize, cx: &App) -> Div {
    let c = colors(cx);
    col().w_full().gap(px(8.)).children(rows.map(|(k, v)| {
        col().gap(px(2.)).min_w_0().child(div().font_family(MONO).text_size(px(10.)).line_height(px(14.)).text_color(c.muted_fg).child(k.to_uppercase())).child(value(&format!("{id}.{k}"), &v, depth + 1, cx))
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    #[test]
    fn json_in_a_text_is_read_as_what_it_is() {
        assert_eq!(unwrapped(" {\"a\": 1}"), Some(json!({"a": 1})));
        assert_eq!(unwrapped("{\"text\": \"half a \\\"thing\\\" that was c"), Some(json!({"text": "half a \"thing\" that was c ..."})));
        assert_eq!(unwrapped("plain"), None);
    }
}
