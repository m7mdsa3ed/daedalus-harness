//! Work handed to another agent: what it was asked and what it said back, with a report that is data drawn
//! by what each part of it is for. A port of client/src/components/tool-views/subagent.tsx and report.tsx,
//! and of the reader in client/src/lib/tools/report.ts.

use super::{failure, json, name, part, web::{smart, waiting}};
use crate::{
    i,
    theme::{Colors, MONO, colors, px},
    tools::{self, ToolRef},
    transcript::prose,
    ui::{self, Dim, Look, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Map, Value};

/// What was asked, its first lines until the rest is wanted. It does not scroll: what holds it does.
pub fn asked(id: &str, label: &'static str, text: &str, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let long = text.lines().count() > 4 || text.chars().count() > 360;
    let open = window.use_keyed_state(name(id, "asked-open"), cx, |_, _| false);
    let whole = *open.read(cx) || !long;
    let words = prose(name(id, "asked"), text.to_string(), false, cx).text_size(px(13.)).line_height(px(20.));
    let pane = col().w_full().rounded(px(9.)).bg(c.muted).px(px(12.)).py(px(8.)).child(div().w_full().when(!whole, |d| d.max_h(px(96.)).overflow_hidden()).child(words)).when(long, |d| {
        d.child(row().mt(px(4.)).child(ui::button(name(id, "asked-more"), if whole { "Show less" } else { "Show full brief" }).look(Look::Ghost).dim(Dim::Xs).ml(px(-8.)).on_click(move |_, _, cx| open.update(cx, |open, cx| {
            *open = !*open;
            cx.notify();
        }))))
    });
    part(label, c.muted_fg, pane).into_any_element()
}

/// Who it went to and what it was asked.
pub fn brief(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let call = tools::launch(tool)?;
    let c = colors(cx);
    let took = call.seconds.map(|s| ui::elapsed((s * 1000.) as i64));
    let facts: Vec<String> = [call.agent.filter(|_| !call.ask), call.model, call.activity, call.state, took].into_iter().flatten().collect();
    let line = (!facts.is_empty() || call.session.is_some()).then(|| {
        row().w_full().min_w_0().gap(px(4.)).text_size(px(12.)).line_height(px(20.)).text_color(c.muted_fg).child(icon(i!("bot"), 12., c.muted_fg)).child(div().flex_1().min_w_0().truncate().child(facts.join(" \u{b7} "))).children(call.session.map(|s| div().max_w(relative(0.4)).truncate().font_family(MONO).child(s)))
    });
    let asked = call.prompt.map(|text| asked(id, "Brief", &text, window, cx));
    (line.is_some() || asked.is_some()).then(|| col().w_full().gap(px(8.)).children(line).children(asked).into_any_element())
}

pub fn told(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let call = tools::launch(tool)?;
    let c = colors(cx);
    let failed = tool.failed() || matches!(call.state.as_deref(), Some("error" | "failed"));
    if call.report.trim().is_empty() {
        return tool.active().then(|| waiting(id, &c).into_any_element());
    }
    let label = if failed { "Error" } else if tool.active() { "Report so far" } else { "Report" };
    Some(part(label, if failed { c.destructive } else { c.muted_fg }, report(id, &call.report, failed, window, cx)).into_any_element())
}

pub fn message(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> AnyElement {
    let Some(call) = tools::message(tool) else { return Empty.into_any_element() };
    let c = colors(cx);
    let failed = tool.failed() || call.lost;
    let words = call.words.map(|text| asked(id, "Message", &text, window, cx));
    let answer = match (call.resumed.filter(|_| !failed), call.reply) {
        (Some(who), _) => Some(div().text_size(px(12.)).line_height(px(18.)).text_color(c.muted_fg).child(format!("Resumed agent {}. Its work continues as a subagent of this thread.", tools::agent_label(&who))).into_any_element()),
        (None, Some(text)) if failed => Some(part("Not delivered", c.destructive, failure(name(id, "error"), text, &c)).into_any_element()),
        (None, Some(text)) => smart(id, &text, window, cx).map(|drawn| part("Reply", c.muted_fg, drawn).into_any_element()),
        (None, None) => tool.active().then(|| waiting(id, &c).into_any_element()),
    };
    col().w_full().gap(px(8.)).children(words).children(answer).into_any_element()
}

// ---- a report that is data ----

/// The first of these an entry has is what it is called.
const TITLES: &[&str] = &["title", "question", "problem", "summary", "issue", "name", "key", "command", "cmd", "task_id"];
const STATES: &[&str] = &["severity", "priority", "verdict", "outcome", "confidence", "effort", "layer", "status", "result", "plan", "state"];

#[derive(Clone, Copy, Debug, PartialEq)]
enum Mood {
    Bad,
    Warn,
    Good,
    Plain,
}

fn mood(word: &str) -> Mood {
    match word.to_lowercase().as_str() {
        "critical" | "blocker" | "high" | "major" | "error" | "failed" | "fail" | "incorrect" | "wrong" | "refused" | "permission_denied" | "no" => Mood::Bad,
        "medium" | "moderate" | "partial" | "unverifiable" | "unclear" | "warning" | "skipped" => Mood::Warn,
        "pass" | "passed" | "ok" | "confirmed" | "correct" | "answered" | "done" | "fixed" | "yes" => Mood::Good,
        _ => Mood::Plain,
    }
}

#[derive(Debug, Default, PartialEq)]
struct Shape<'a> {
    title: Option<&'a str>,
    states: Vec<(String, Mood)>,
    place: Option<String>,
    facts: Vec<(String, String)>,
    texts: Vec<(String, &'a str)>,
    groups: Vec<(String, &'a Value)>,
}

fn label(key: &str) -> String {
    let mut spaced = String::new();
    for ch in key.chars() {
        if ch.is_uppercase() && spaced.ends_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit()) {
            spaced.push(' ');
        }
        spaced.push(if matches!(ch, '_' | '-') { ' ' } else { ch });
    }
    tools::capital(spaced.trim())
}

/// The report as data, bare or in a fence.
fn data(text: &str) -> Option<Value> {
    let text = text.trim();
    let inner = text.strip_prefix("```").and_then(|t| t.strip_suffix("```")).map_or(text, |t| t.trim_start_matches("json")).trim();
    inner.starts_with(['{', '[']).then(|| serde_json::from_str(inner).ok()).flatten()
}

fn shape(value: &Map<String, Value>, entry: bool) -> Shape<'_> {
    let said = |key: &str| value.get(key).and_then(Value::as_str).filter(|s| !s.is_empty());
    let titled = TITLES.iter().copied().find(|k| entry && said(k).is_some());
    let mut out = Shape { title: titled.and_then(said), ..Default::default() };
    let file = said("file").or_else(|| said("path"));
    let line = value.get("line").filter(|l| l.is_number() || l.is_string()).map(|l| l.as_str().map_or_else(|| l.to_string(), str::to_string));
    out.place = file.map(|f| line.map_or_else(|| f.to_string(), |l| format!("{f}:{l}"))).or_else(|| said("page").map(str::to_string));
    let placed: &[&str] = if file.is_some() { &["file", "path", "line"] } else if out.place.is_some() { &["page"] } else { &[] };
    for (key, raw) in value.iter().filter(|(k, _)| Some(k.as_str()) != titled && !placed.contains(&k.as_str())) {
        let name = label(key);
        match raw {
            Value::Bool(yes) => out.states.push((format!("{name}: {}", if *yes { "yes" } else { "no" }), if *yes { Mood::Good } else { Mood::Bad })),
            Value::String(s) if STATES.contains(&key.as_str()) && s.chars().count() <= 24 => out.states.push((s.clone(), mood(s))),
            Value::String(s) if s.chars().count() > 60 || s.contains('\n') => out.texts.push((name, s)),
            Value::String(s) => out.facts.push((name, s.clone())),
            Value::Null => out.facts.push((name, "None".into())),
            Value::Number(n) => out.facts.push((name, n.to_string())),
            _ => out.groups.push((name, raw)),
        }
    }
    out
}

/// Whether a list is rows of short things, so that it reads across.
fn columns(list: &[Value]) -> Option<Vec<&str>> {
    let mut keys: Vec<&str> = Vec::new();
    for entry in list {
        for (key, value) in entry.as_object()? {
            if value.is_array() || value.is_object() || value.as_str().is_some_and(|s| s.len() > 200) {
                return None;
            }
            if !keys.contains(&key.as_str()) {
                keys.push(key);
            }
        }
    }
    (!keys.is_empty() && keys.len() <= 6).then_some(keys)
}

fn plain(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn boxed(c: &Colors) -> Div {
    div().w_full().rounded(px(9.)).border_1().border_color(c.border).px(px(12.)).py(px(8.))
}

fn group(id: &str, value: &Value, depth: usize, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    // Boxes in boxes in boxes are a maze.
    if depth > 3 {
        return json::tree(id, value, 0, window, cx);
    }
    match value {
        Value::Object(o) if depth == 0 => object(id, o, depth, false, window, cx),
        Value::Object(o) => boxed(&c).child(object(id, o, depth, false, window, cx)).into_any_element(),
        Value::Array(list) if list.is_empty() => div().text_size(px(12.)).text_color(c.muted_fg).child("None").into_any_element(),
        Value::Array(list) if list.iter().all(|v| !v.is_object() && !v.is_array()) => col()
            .w_full()
            .gap(px(4.))
            .children(list.iter().map(|v| div().flex().items_start().gap(px(8.)).child(row().h(px(20.)).w(px(12.)).flex_shrink_0().justify_center().child(div().size(px(6.)).rounded_full().bg(c.muted_fg.opacity(0.5)))).child(div().flex_1().min_w_0().child(plain(v)))))
            .into_any_element(),
        Value::Array(list) => match columns(list) {
            Some(keys) => {
                let line = |cells: Vec<String>, tone: Hsla, first: bool| div().flex().items_start().gap(px(12.)).px(px(12.)).py(px(6.)).text_color(tone).when(!first, |d| d.border_t_1().border_color(c.border)).children(cells.into_iter().map(|t| div().flex_1().min_w_0().child(t)));
                let head = line(keys.iter().map(|k| k.to_string()).collect(), c.muted_fg, true);
                col().w_full().rounded(px(9.)).bg(c.muted).overflow_hidden().text_size(px(12.)).line_height(px(18.)).child(head).children(list.iter().map(|r| line(keys.iter().map(|k| plain(&r[*k])).collect(), c.foreground, false))).into_any_element()
            }
            None => {
                let all = window.use_keyed_state(name(id, "all"), cx, |_, _| false);
                let shown = if *all.read(cx) { list.len() } else { list.len().min(20) };
                let entries: Vec<AnyElement> = list[..shown].iter().enumerate().map(|(n, v)| {
                    let own = format!("{id}/{n}");
                    let inner = match v { Value::Object(o) => object(&own, o, depth + 1, true, window, cx), other => group(&own, other, depth + 1, window, cx) };
                    boxed(&c).child(inner).into_any_element()
                }).collect();
                let rest = list.len() - shown;
                col()
                    .w_full()
                    .gap(px(8.))
                    .children(entries)
                    .when(rest > 0, |d| d.child(row().child(ui::button(name(id, "more"), format!("Show {rest} more")).look(Look::Ghost).dim(Dim::Xs).on_click(move |_, _, cx| all.update(cx, |all, cx| {
                        *all = true;
                        cx.notify();
                    })))))
                    .into_any_element()
            }
        },
        other => div().child(plain(other)).into_any_element(),
    }
}

fn object(id: &str, value: &Map<String, Value>, depth: usize, entry: bool, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let shape = shape(value, entry);
    let states = shape.states.into_iter().map(|(text, mood)| {
        let tone = match mood { Mood::Bad => c.destructive, Mood::Warn => c.warning, Mood::Good => c.success, Mood::Plain => c.muted_fg };
        ui::badge(text, tone.opacity(0.1), tone)
    });
    let head = (shape.title.is_some() || states.len() > 0).then(|| row().flex_wrap().items_start().gap(px(6.)).children(shape.title.map(|t| div().flex_1().min_w(px(180.)).font_weight(FontWeight::MEDIUM).child(t.to_string()))).children(states));
    let texts: Vec<Div> = shape.texts.into_iter().enumerate().map(|(n, (label, text))| part(label, c.muted_fg, prose(name(id, &format!("text-{n}")), text.to_string(), false, cx).text_size(px(14.)).line_height(px(22.)))).collect();
    let groups: Vec<Div> = shape.groups.into_iter().enumerate().map(|(n, (label, held))| {
        let label = held.as_array().map_or(label.clone(), |l| format!("{label} \u{b7} {}", l.len()));
        part(label, c.muted_fg, group(&format!("{id}/g{n}"), held, depth + 1, window, cx))
    }).collect();
    col()
        .w_full()
        .min_w_0()
        .gap(px(8.))
        .children(head)
        .children(shape.place.map(|p| div().w_full().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(p)))
        .when(!shape.facts.is_empty(), |d| d.child(col().w_full().gap(px(4.)).children(shape.facts.into_iter().map(|(k, v)| div().flex().items_start().gap(px(12.)).child(div().w(relative(0.28)).max_w(px(160.)).flex_shrink_0().text_color(c.muted_fg).child(k)).child(div().flex_1().min_w_0().font_family(MONO).child(v))))))
        .children(texts)
        .children(groups)
        .into_any_element()
}

/// What an agent said back.
pub fn report(id: &str, text: &str, failed: bool, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    if failed {
        return failure(name(id, "report-error"), text.to_string(), &c).into_any_element();
    }
    let Some(value) = data(text) else { return smart(id, text, window, cx).unwrap_or_else(|| Empty.into_any_element()) };
    let raw = window.use_keyed_state(name(id, "report-raw"), cx, |_, _| false);
    let on = *raw.read(cx);
    let body = if on { json::tree(id, &value, 2, window, cx) } else { group(&format!("{id}-report"), &value, 0, window, cx) };
    col()
        .w_full()
        .gap(px(6.))
        .text_size(px(14.))
        .line_height(px(20.))
        .child(row().child(ui::button(name(id, "report-flip"), if on { "Show formatted" } else { "Show raw JSON" }).look(Look::Ghost).dim(Dim::Xs).ml(px(-8.)).on_click(move |_, _, cx| raw.update(cx, |raw, cx| {
            *raw = !*raw;
            cx.notify();
        }))))
        .child(body)
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    #[test]
    fn each_part_of_a_report_has_its_place() {
        let value = json!({"title": "Leak", "severity": "high", "fixed": true, "file": "a.rs", "line": 4, "count": 2, "detail": "x".repeat(80), "steps": [1]});
        let shape = shape(value.as_object().unwrap(), true);
        assert_eq!((shape.title, shape.place.as_deref()), (Some("Leak"), Some("a.rs:4")));
        assert!(shape.states.contains(&("high".into(), Mood::Bad)) && shape.states.contains(&("Fixed: yes".into(), Mood::Good)));
        assert_eq!((shape.facts, shape.texts.len(), shape.groups.len()), (vec![("Count".into(), "2".into())], 1, 1));
    }

    #[test]
    fn a_report_is_data_with_or_without_a_fence() {
        assert_eq!(data("```json\n{\"a\": 1}\n```"), Some(json!({"a": 1})));
        assert_eq!(data("Done."), None);
        assert_eq!(columns(json!([{"a": 1}, {"b": "x"}]).as_array().unwrap()), Some(vec!["a", "b"]));
        assert_eq!(columns(json!([{"a": [1]}]).as_array().unwrap()), None);
    }
}
