//! A call a server other than the harness's own answered. A port of client/src/components/tool-views/mcp.tsx.

use super::{failure, json, name, part, web::{smart, waiting}};
use crate::openui::data;
use crate::{
    theme::{Colors, colors, px},
    tools::{self, ToolRef, harness},
    ui::col,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;

/// A call that was given nothing and said nothing.
fn silent(c: &Colors) -> Div {
    div().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child("No output.")
}

/// A call into any other server: what it was given, and what it said. Which it was is on the line over it.
pub fn theirs(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> AnyElement {
    let Some((.., args)) = tools::mcp(tool) else { return Empty.into_any_element() };
    let c = colors(cx);
    let answer = tools::reply(tool);
    let given = (!args.is_null() && args.as_object().is_none_or(|o| !o.is_empty())).then(|| part("Arguments", c.muted_fg, json::input(&format!("{id}-in"), &args, window, cx)));
    let blank = answer.text.trim().is_empty();
    let label = if tool.active() { "Result so far" } else { "Result" };
    let body = if answer.failed {
        (!blank).then(|| part("Error", c.destructive, failure(name(id, "error"), answer.text.clone(), &c)))
    } else if let Some(value) = harness::data(&answer.text) {
        Some(part(label, c.muted_fg, data::card(id, &value, window, cx)))
    } else if !blank {
        smart(id, &answer.text, window, cx).map(|drawn| part(label, c.muted_fg, drawn))
    } else {
        (!answer.structured.is_null()).then(|| part(label, c.muted_fg, data::card(id, &answer.structured, window, cx)))
    };
    let waits = body.is_none() && tool.active();
    let silence = (given.is_none() && body.is_none() && !tool.active()).then(|| silent(&c));
    col().w_full().gap(px(8.)).children(given).children(body).children(silence).when(waits, |d| d.child(waiting(id, &c))).into_any_element()
}
