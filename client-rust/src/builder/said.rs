//! What was said with one of the server's helpers, drawn as a thread is: what was asked, thinking and
//! tool steps that fold, and the answer with what it offers next.

use super::{form, ink::Ink};
use crate::{
    fold, i,
    openui::{self, Say},
    prefs,
    theme::{colors, mix, px},
    transcript::prose,
    ui::{self, col, icon, row},
    views,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};

pub(crate) use super::{
    changes::tool_of,
    model::{list, text},
};

fn call(p: &Value, live: bool, inside: bool, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = ink.c;
    let name = tool_of(p).unwrap_or_default();
    let state = text(p, "state");
    let (done, failed) = (state == "output-available", matches!(state, "output-error" | "output-denied") || !live && state != "output-available");
    let id = format!("call-{}", text(p, "toolCallId"));
    let tool = fold::Tool {
        title: crate::tools::capital(&name.replace('_', " ")),
        name: Some(name.into()),
        status: if done { "completed" } else if failed { "failed" } else { "in_progress" }.into(),
        raw_input: p["input"].clone(),
        raw_output: if done { p["output"].clone() } else { Value::Null },
        content: p["errorText"].as_str().map(|e| json!({"type": "content", "content": {"type": "text", "text": e}})).into_iter().collect(),
        ..Default::default()
    };
    let title = tool.title.clone();
    let detail = ["type", "query", "topic", "name", "reason"].iter().find_map(|k| p["input"][*k].as_str()).map(crate::tools::first_line);
    let item = fold::Item { id: id.clone(), parent_id: None, at: None, started_at: None, ended_at: None, kind: fold::Kind::Tool(crate::fold::Held::new(tool)), rev: 0 };
    let opens = done || failed;
    let beat = SharedString::from(format!("{id}-runs"));
    let head = |open: bool| {
        row()
            .min_w_0()
            .h(px(32.))
            .px(px(10.))
            .gap(px(8.))
            .text_size(px(13.))
            .text_color(if failed { c.destructive } else { c.muted_fg })
            .child(if !done && !failed { row().flex_shrink_0().size(px(14.)).justify_center().child(ui::beat(beat.clone(), 7., c.tint)).into_any_element() } else { icon(if failed { i!("circle-alert") } else { i!("wrench") }, 14., if failed { c.destructive } else { c.muted_fg }).into_any_element() })
            .child(div().flex_shrink_0().text_color(if failed { c.destructive } else { ink.soft }).child(title))
            .children(detail.map(|d| div().min_w_0().truncate().text_size(px(12.)).child(d)))
            .child(div().flex_1())
            .when(opens, |d| d.child(form::arrow(open, 13., ink)))
            .into_any_element()
    };
    let body = form::folded(id, false, head, move |window, cx| div().px(px(10.)).pb(px(10.)).pt(px(4.)).child(views::detail(&item, views::View::Plain, &Default::default(), window, cx)).into_any_element(), window, cx);
    if inside { body.into_any_element() } else { body.rounded(px(10.)).bg(c.well).into_any_element() }
}

/// Calls that came one after another: one line for all of them, or each its own.
fn calls(run: &mut Vec<&Value>, live: bool, ink: &Ink, out: &mut Vec<AnyElement>, window: &mut Window, cx: &mut App) {
    let c = ink.c;
    let calls = std::mem::take(run);
    if calls.len() < 2 || !prefs::get(cx).group_tools {
        out.extend(calls.into_iter().map(|p| call(p, live, false, ink, window, cx)));
        return;
    }
    let going = live && calls.iter().any(|p| text(p, "state").starts_with("input-"));
    let count = calls.len();
    let rows: Vec<AnyElement> = calls.iter().map(|p| call(p, live, true, ink, window, cx)).collect();
    let first = text(calls[0], "toolCallId").to_string();
    let head = |open: bool| {
        let words = format!("{} {}", if going { "Using" } else { "Used" }, ui::plural(count, "tool"));
        let said = if going { ui::shimmer(SharedString::from(format!("using-{first}")), words, c.muted_fg).into_any_element() } else { div().child(words).into_any_element() };
        row().h(px(32.)).px(px(10.)).gap(px(8.)).text_size(px(13.)).text_color(ink.soft).child(icon(i!("wrench"), 14., c.muted_fg)).child(said).child(div().flex_1()).child(form::arrow(open, 13., ink)).into_any_element()
    };
    out.push(form::folded(format!("calls-{first}"), false, head, |_, _| col().border_t_1().border_color(c.border).children(rows).into_any_element(), window, cx).rounded(px(10.)).bg(c.well).into_any_element());
}

/// One message. `own` is asked about each part first: a part that is the caller's gives what to draw
/// for it, which may be nothing.
pub(crate) fn message(m: &Value, live: bool, ink: &Ink, say: &Say, mut own: impl FnMut(usize, &Value) -> Option<Option<AnyElement>>, window: &mut Window, cx: &mut App) -> Vec<AnyElement> {
    let c = ink.c;
    let id = text(m, "id");
    let parts = list(m, "parts");
    if m["role"] == "user" {
        let words = parts.iter().filter(|p| p["type"] == "text").map(|p| text(p, "text")).collect::<Vec<_>>().join("\n");
        return vec![row().w_full().justify_end().child(div().max_w(relative(0.86)).px(px(12.)).py(px(8.)).rounded(px(15.)).bg(mix(c.background, if c.dark { 84. } else { 90. }, c.tint)).text_size(px(14.)).line_height(px(21.)).child(words)).into_any_element()];
    }
    let mut out: Vec<AnyElement> = Vec::new();
    let mut run: Vec<&Value> = Vec::new();
    let last = parts.len().saturating_sub(1);
    for (k, p) in parts.iter().enumerate() {
        if let Some(card) = own(k, p) {
            if let Some(card) = card {
                calls(&mut run, live, ink, &mut out, window, cx);
                out.push(card);
            }
            continue;
        }
        let words = text(p, "text");
        let name = format!("{id}-{k}");
        match (tool_of(p), text(p, "type")) {
            (Some(_), _) => run.push(p),
            (_, "text") if !words.trim().is_empty() => {
                calls(&mut run, live, ink, &mut out, window, cx);
                out.push(div().w_full().text_size(px(14.)).line_height(px(22.)).child(openui::answer(&name, words, live && k == last, Some(say.clone()), &(Vec::new(), std::rc::Rc::new(|_, _, _, _| {})), window, cx)).into_any_element());
                if !live {
                    out.extend(crate::suggest::helper(&name, words, say.clone(), window, cx));
                }
            }
            (_, "reasoning") if !words.trim().is_empty() => {
                calls(&mut run, live, ink, &mut out, window, cx);
                let now = live && k == last;
                let head = |open: bool| {
                    let said = if now { ui::shimmer(SharedString::from(format!("{name}-now")), "Thinking", c.muted_fg).into_any_element() } else { div().child("Thinking").into_any_element() };
                    row().h(px(26.)).gap(px(8.)).text_size(px(13.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(icon(i!("brain"), 14., c.muted_fg)).child(said).child(form::arrow(open, 13., ink)).into_any_element()
                };
                let (key, body) = (SharedString::from(format!("{name}-thought")), words.trim().to_string());
                let open = prefs::get(cx).show_thinking && now;
                out.push(form::folded(name.clone(), open, head, move |_, cx| prose(key, body, now, cx).text_size(px(13.5)).line_height(px(21.)).text_color(colors(cx).muted_fg).into_any_element(), window, cx).into_any_element());
            }
            _ => {}
        }
    }
    calls(&mut run, live, ink, &mut out, window, cx);
    out
}
