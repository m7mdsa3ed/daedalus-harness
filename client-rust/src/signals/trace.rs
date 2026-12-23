//! A step's data as a reader sees it. Text that is itself JSON is unwrapped, an object is its keys
//! over their values, and words are markdown. One line of it for a row that is folded.

use crate::{
    theme::{Colors, px},
    ui::col,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};

/// Text that holds an object or a list. A preview cut at its cap is half a document: its first text
/// field is read off the front, so it still says something.
pub fn unwrap_json(s: &str) -> Option<Value> {
    let t = s.trim();
    if !t.starts_with(['[', '{']) {
        return None;
    }
    if let Ok(v) = serde_json::from_str::<Value>(t) {
        return Some(v);
    }
    let rest = t.strip_prefix('{')?.trim_start().strip_prefix('"')?;
    let (key, rest) = rest.split_once('"')?;
    if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    let body = rest.trim_start().strip_prefix(':')?.trim_start().strip_prefix('"')?;
    let (mut end, mut escaped) = (0, false);
    for (n, ch) in body.char_indices() {
        if escaped {
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
            continue;
        } else if ch == '"' {
            break;
        }
        end = n + ch.len_utf8();
    }
    let said: String = serde_json::from_str(&format!("\"{}\"", &body[..end])).ok()?;
    Some(json!({key: format!("{said} ...")}))
}

pub fn number(v: &Value) -> String {
    match v.as_f64() {
        Some(n) if v.is_f64() && n.fract() == 0. && n.abs() < 1e15 => format!("{}", n as i64),
        _ => v.to_string(),
    }
}

/// Without its markdown marks, on one line.
fn plain(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(ch) = rest.chars().next() {
        if let Some(after) = rest.strip_prefix("```") {
            rest = after.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || c == '_');
            continue;
        }
        if !matches!(ch, '*' | '_' | '#' | '>' | '`') {
            out.push(ch);
        }
        rest = &rest[ch.len_utf8()..];
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn blank(v: &Value) -> bool {
    v.is_null() || v.as_str() == Some("")
}

/// `key: value` pairs in one line. Never raw JSON.
pub fn line(v: &Value) -> String {
    said(v, 0, 0)
}

fn said(v: &Value, depth: usize, unwraps: usize) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => match (unwraps < 4).then(|| unwrap_json(s)).flatten() {
            Some(inner) => said(&inner, depth, unwraps + 1),
            None => plain(s),
        },
        Value::Array(items) if depth > 1 => format!("{} items", items.len()),
        Value::Array(items) => items.iter().map(|v| said(v, depth + 1, 0)).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", "),
        Value::Object(map) => {
            let held: Vec<_> = map.iter().filter(|(_, v)| !blank(v)).collect();
            if depth > 2 { format!("{{{}}}", held.len()) } else { held.iter().map(|(k, v)| format!("{k}: {}", said(v, depth + 1, 0))).collect::<Vec<_>>().join(" \u{b7} ") }
        }
        other => number(other),
    }
}

pub fn brief(v: &Value) -> String {
    let line = line(v);
    if line.chars().count() > 240 { line.chars().take(239).chain(Some('\u{2026}')).collect() } else { line }
}

/// Whether there is anything to open.
pub fn has_detail(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Object(m) => !m.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// The whole of it.
pub fn value(id: &str, v: &Value, c: &Colors, cx: &App) -> AnyElement {
    draw(id, v, 0, c, cx)
}

fn draw(id: &str, v: &Value, depth: usize, c: &Colors, cx: &App) -> AnyElement {
    let plain = |s: String, tone: Hsla| div().text_size(px(12.)).line_height(px(18.)).text_color(tone).child(s).into_any_element();
    match v {
        Value::String(s) => match (depth < 4).then(|| unwrap_json(s)).flatten() {
            Some(inner) => draw(id, &inner, depth + 1, c, cx),
            None => crate::transcript::prose(SharedString::from(id.to_string()), s.clone(), false, cx).text_size(px(12.)).line_height(px(19.)).into_any_element(),
        },
        Value::Array(items) if items.is_empty() => plain("[]".into(), c.muted_fg),
        Value::Object(map) if map.is_empty() => plain("{}".into(), c.muted_fg),
        Value::Array(items) => col().w_full().gap(px(4.)).children(items.iter().enumerate().map(|(n, v)| draw(&format!("{id}.{n}"), v, depth + 1, c, cx))).into_any_element(),
        Value::Object(map) => {
            let last = map.len() - 1;
            col()
                .w_full()
                .min_w_0()
                .gap(px(2.))
                // Depth is a line down the side, so it never costs the words their width.
                .when(depth > 0, |d| d.border_l_1().border_color(c.border).pl(px(8.)))
                .children(map.iter().enumerate().map(|(n, (key, v))| {
                    col()
                        .w_full()
                        .min_w_0()
                        .gap(px(2.))
                        .when(n < last, |d| d.mb(px(8.)))
                        .child(div().text_size(px(10.)).line_height(px(14.)).text_color(c.muted_fg).child(key.to_uppercase()))
                        .child(draw(&format!("{id}.{key}"), v, depth + 1, c, cx))
                }))
                .into_any_element()
        }
        Value::Null => plain("null".into(), c.foreground),
        other => plain(number(other), c.foreground),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_line_of_it_is_pairs_and_never_json() {
        let v = json!({"text": "Looked at **it**.\n\n```json\n{}\n```", "n": 14.0, "empty": "", "none": null, "owner": {"name": "Rana", "deep": {"a": {"b": 1}}}, "labels": ["bug", "docs"]});
        assert_eq!(line(&v), "text: Looked at it. {} \u{b7} n: 14 \u{b7} owner: name: Rana \u{b7} deep: a: {1} \u{b7} labels: bug, docs");
    }

    #[test]
    fn text_that_is_json_is_read_as_what_it_holds() {
        assert_eq!(line(&json!("{\"preview\": \"[1,2]\"}")), "preview: 1, 2");
        assert_eq!(unwrap_json("plain"), None);
        assert_eq!(unwrap_json("{not json"), None);
    }

    #[test]
    fn a_document_cut_short_still_gives_its_first_text() {
        assert_eq!(unwrap_json(r#"{"text": "Half a \"sentence\" and the"#), Some(json!({"text": "Half a \"sentence\" and the ..."})));
        // Cut in the middle of an escape.
        assert_eq!(unwrap_json("{\"text\": \"one\\"), Some(json!({"text": "one ..."})));
    }

    #[test]
    fn a_long_line_is_cut() {
        assert_eq!(brief(&json!("x".repeat(500))).chars().count(), 240);
    }
}
