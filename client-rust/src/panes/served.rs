//! A call a server answered: the harness's own two tools, and every other server's. A port of
//! client/src/components/tool-views/harness.tsx and mcp.tsx.

use super::{failure, json, name, part, web::{smart, waiting}};
use crate::{
    i,
    theme::{Colors, MONO, colors, px},
    tools::{self, ToolRef, harness},
    ui::{self, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;

fn trail(glyph: ui::Glyph, server: String, what: String, c: &Colors) -> Div {
    row()
        .flex_wrap()
        .w_full()
        .gap_x(px(8.))
        .gap_y(px(4.))
        .text_size(px(14.))
        .line_height(px(20.))
        .child(icon(glyph, 14., c.muted_fg))
        .child(div().font_family(MONO).child(server))
        .when(!what.is_empty(), |d| d.child(icon(i!("chevron-right"), 14., c.muted_fg)).child(div().min_w_0().text_color(c.muted_fg).child(what)))
}

/// A list as the few columns that say the most.
fn table(id: &str, table: harness::Table, value: &Value, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let hidden = table.total - table.rows.len();
    let line = |cells: Vec<AnyElement>, first: bool| div().flex().gap(px(12.)).px(px(12.)).py(px(6.)).when(!first, |d| d.border_t_1().border_color(c.border)).children(cells);
    let cell = |n: usize, text: String, tone: Hsla| div().flex_1().min_w_0().truncate().when(n > 0, |d| d.font_family(MONO)).text_color(tone).child(text).into_any_element();
    let head = line(table.columns.into_iter().map(|t| cell(0, t, c.muted_fg)).collect(), true);
    let rows: Vec<Div> = table.rows.into_iter().map(|r| line(r.into_iter().enumerate().map(|(n, t)| cell(n, if t.is_empty() { "\u{2014}".into() } else { t }, if n == 0 { c.foreground } else { c.muted_fg })).collect(), false)).collect();
    col()
        .w_full()
        .gap(px(6.))
        .child(col().w_full().rounded(px(9.)).bg(c.muted).overflow_hidden().text_size(px(12.)).line_height(px(18.)).child(head).children(rows))
        .when(hidden > 0, |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(format!("+ {hidden} more"))))
        .child(json::raw(id, value, window, cx))
        .into_any_element()
}

/// The operations there are, or what one of them takes.
fn catalog(value: &Value, c: &Colors) -> Option<AnyElement> {
    let mono = |text: String, tone: Hsla| div().font_family(MONO).text_size(px(12.)).text_color(tone).child(text);
    let said = |v: &Value, key: &str| v[key].as_str().unwrap_or_default().to_string();
    let quiet = |text: String| div().min_w_0().text_size(px(14.)).text_color(c.muted_fg).child(text);
    if let Some(list) = value["operations"].as_array() {
        let lines = list.iter().filter(|o| o.is_object()).map(|o| {
            let args = o["args"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(", ");
            row().flex_wrap().gap_x(px(8.)).child(mono(said(o, "name"), c.foreground)).when(o["method"].is_string(), |d| d.child(ui::badge(said(o, "method"), c.lift, c.muted_fg))).child(quiet(said(o, "description"))).when(!args.is_empty(), |d| d.child(mono(format!("({args})"), c.muted_fg)))
        });
        return Some(col().w_full().gap(px(4.)).children(lines).into_any_element());
    }
    if !value["name"].is_string() || !value["method"].is_string() {
        return None;
    }
    let params = |label: &str, key: &str| value[key].as_object().filter(|o| !o.is_empty()).map(|o| mono(format!("{label}: {}", o.keys().cloned().collect::<Vec<_>>().join(", ")), c.muted_fg));
    Some(
        col()
            .w_full()
            .gap(px(6.))
            .child(row().flex_wrap().gap(px(8.)).child(div().text_size(px(14.)).child(value["title"].as_str().unwrap_or_default().to_string())).child(mono(format!("{} {}", said(value, "method"), said(value, "path")), c.muted_fg)))
            .child(quiet(said(value, "description")))
            .children(params("Path", "pathParams"))
            .children(params("Query", "queryParams"))
            .children(value["body"].as_str().filter(|b| !b.is_empty() && *b != "none").map(|b| quiet(b.into())))
            .into_any_element(),
    )
}

pub fn ours(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> AnyElement {
    let Some(call) = harness::harness(tool) else { return Empty.into_any_element() };
    let c = colors(cx);
    let answer = tools::reply(tool);
    let data = harness::data(&answer.text);
    let what = match (&call.operation, call.help) {
        (Some(operation), true) => format!("fields for {operation}"),
        (None, true) => call.search.as_ref().map_or_else(|| "the operations".into(), |s| format!("\u{201c}{s}\u{201d}")),
        (Some(operation), false) => harness::operation_label(operation),
        (None, false) => "an operation".into(),
    };
    let head = trail(i!("boxes"), "Harness".into(), what, &c)
        .children(call.effect().map(|effect| {
            let tone = match effect { "read" => c.muted_fg, "destroy" => c.destructive, _ => c.primary };
            ui::badge(effect, tone.opacity(0.12), tone)
        }))
        .children(call.operation.clone().filter(|_| !call.help).map(|o| div().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(o)));
    let given = call.args.as_object().filter(|o| !o.is_empty()).map(|o| {
        part("Fields", c.muted_fg, col().w_full().gap(px(4.)).child(json::fields(harness::fields(o), &c)).child(json::raw(&format!("{id}-args"), &call.args, window, cx)))
    });
    let count = data.as_ref().and_then(Value::as_array).map_or(String::new(), |l| format!(" \u{b7} {}", l.len()));
    let body = if answer.failed {
        (!answer.text.trim().is_empty()).then(|| part("Error", c.destructive, failure(name(id, "error"), answer.text.clone(), &c)))
    } else if let Some(value) = &data {
        let drawn = match value {
            Value::Array(list) if list.is_empty() => div().text_size(px(14.)).text_color(c.muted_fg).child("Nothing returned.").into_any_element(),
            Value::Array(list) => match harness::table(list) {
                Some(found) => table(id, found, value, &c, window, cx),
                None => json::tree(id, value, 1, window, cx),
            },
            Value::Object(o) => match catalog(value, &c) {
                Some(drawn) => drawn,
                None => col().w_full().gap(px(4.)).child(json::fields(harness::fields(o), &c)).child(json::raw(id, value, window, cx)).into_any_element(),
            },
            _ => json::tree(id, value, 1, window, cx),
        };
        Some(part(format!("Result{count}"), c.muted_fg, drawn))
    } else {
        smart(id, &answer.text, window, cx).map(|drawn| part("Result", c.muted_fg, drawn))
    };
    let blank = answer.text.trim().is_empty() && tool.active();
    col().w_full().gap(px(8.)).child(head).children(given).children(body).when(blank, |d| d.child(waiting(id, &c))).into_any_element()
}

/// The names a list came back with, under the folded line.
pub fn names(tool: &ToolRef, rtl: bool, c: &Colors) -> Option<AnyElement> {
    let (names, more) = harness::names(&harness::data(&tools::reply(tool).text)?)?;
    let chips = names.into_iter().map(|n| ui::badge(n, c.lift, c.muted_fg));
    Some(row().when(rtl, |d| d.flex_row_reverse()).flex_wrap().gap(px(4.)).children(chips).when(more > 0, |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(format!("+{more}")))).into_any_element())
}

/// A call into any other server: which it was, what it was given, and what it said.
pub fn theirs(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> AnyElement {
    let Some((server, _, args)) = tools::mcp(tool) else { return Empty.into_any_element() };
    let c = colors(cx);
    let answer = tools::reply(tool);
    let given = (!args.is_null() && args.as_object().is_none_or(|o| !o.is_empty())).then(|| part("Arguments", c.muted_fg, json::input(&format!("{id}-in"), &args, window, cx)));
    let blank = answer.text.trim().is_empty();
    let label = if tool.active() { "Result so far" } else { "Result" };
    let body = if answer.failed {
        (!blank).then(|| part("Error", c.destructive, failure(name(id, "error"), answer.text.clone(), &c)))
    } else if let Some(value) = harness::data(&answer.text) {
        Some(part(label, c.muted_fg, json::tree(id, &value, 1, window, cx)))
    } else if !blank {
        smart(id, &answer.text, window, cx).map(|drawn| part(label, c.muted_fg, drawn))
    } else {
        (!answer.structured.is_null()).then(|| part(label, c.muted_fg, json::tree(id, &answer.structured, 1, window, cx)))
    };
    let waits = body.is_none() && tool.active();
    col().w_full().gap(px(8.)).child(trail(i!("plug-zap"), tools::words(&server), tools::heading(tool).title, &c)).children(given).children(body).when(waits, |d| d.child(waiting(id, &c))).into_any_element()
}
