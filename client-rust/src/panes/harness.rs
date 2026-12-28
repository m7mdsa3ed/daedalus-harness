//! A call on the harness's own two tools, drawn as what it was on: a slip under the folded line, and
//! open, the record it wrote or read, the rows it found, or what it removed.

use super::{LINE, TALL, code_pane, failure, json, name, part, web::{smart, waiting}, worded};
use crate::openui::data;
use crate::{
    i,
    steps::reach,
    theme::{Colors, MONO, colors, px},
    tools::{self, ToolRef, harness::{self, Act, Harness}},
    ui::{self, Glyph, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Map, Value};

/// How many rows are drawn; the rest are in the raw data.
const MOST: usize = 50;
/// How many readings a folded line has room for under it.
const SLIP: usize = 4;

/// The sign of what an operation is on. What it does to it is the verb of the title.
pub fn glyph(call: &Harness) -> Glyph {
    if call.help {
        return i!("boxes");
    }
    match call.noun() {
        "agents" => i!("bot"),
        "profiles" => i!("key-round"),
        "models" => i!("cpu"),
        "projects" | "project" => i!("folder"),
        "spaces" => i!("layers"),
        "library" => i!("library"),
        "mcp" => i!("plug"),
        "rules" => i!("scroll-text"),
        "themes" => i!("palette"),
        "knowledge" => i!("book-open"),
        "boards" => i!("square-kanban"),
        "board" => i!("columns-3"),
        "statuses" => i!("circle-dot"),
        "sprints" => i!("timer"),
        "views" => i!("panels-top-left"),
        "tasks" => i!("square-check-big"),
        "comments" => i!("message-square"),
        "links" => i!("link-2"),
        "signals" => i!("workflow"),
        "threads" => i!("messages-square"),
        "sql" => i!("database"),
        "search" => i!("search"),
        "websearch" => i!("globe"),
        "perf" | "quota" => i!("gauge"),
        _ => i!("wrench"),
    }
}

fn quiet(text: impl Into<SharedString>, c: &Colors) -> Div {
    div().w_full().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(text.into())
}

/// One reading: its name and its value, with an arrow between where it was changed to that.
fn chip(key: &str, value: String, changed: bool, c: &Colors) -> Div {
    let label = harness::label(key);
    row()
        .flex_shrink_0()
        .max_w(px(240.))
        .h(px(20.))
        .gap(px(4.))
        .px(px(8.))
        .rounded_full()
        .bg(c.lift)
        .text_size(px(12.))
        .child(div().flex_shrink_0().text_color(c.muted_fg).child(if changed { format!("{label} \u{2192}") } else { label }))
        .child(div().min_w_0().truncate().child(value))
}

/// Under the folded line: the names of what was found, what was written, or how the one thing read stands.
pub fn peek(tool: &ToolRef, rtl: bool, c: &Colors) -> Option<AnyElement> {
    let call = harness::harness(tool)?;
    let act = call.act();
    if tool.failed() || call.help || act == Some(Act::Delete) {
        return None;
    }
    let answer = harness::read_answer(tool);
    let line = || row().when(rtl, |d| d.flex_row_reverse()).flex_wrap().gap(px(4.));
    let more = |n: usize| div().text_size(px(12.)).text_color(c.muted_fg).child(format!("+{n}"));
    if let Some((names, rest)) = answer.as_deref().and_then(harness::rows).and_then(|list| harness::names(&list)) {
        let chips = names.into_iter().map(|n| ui::badge(n, c.lift, c.foreground).max_w(px(176.)));
        return Some(line().children(chips).when(rest > 0, |d| d.child(more(rest))).into_any_element());
    }
    let (facts, texts) = match act {
        Some(Act::List) => return None,
        Some(Act::Get) => (harness::telling(answer.as_deref()?.as_object()?), Vec::new()),
        _ => harness::split(&call.given()),
    };
    // A query is its own line already.
    let preview = texts.into_iter().find(|(key, _)| key != "sql").map(|(_, text)| tools::clip(&text.split_whitespace().collect::<Vec<_>>().join(" "), 240));
    if facts.is_empty() && preview.is_none() {
        return None;
    }
    let rest = facts.len().saturating_sub(SLIP);
    let chips = facts.into_iter().take(SLIP).map(|(key, value)| chip(&key, value, act == Some(Act::Update), c));
    let slip = col().w_full().min_w_0().gap(px(4.)).border_color(c.kind_harness.opacity(0.5));
    let slip = if rtl { slip.border_r_2().pr(px(10.)) } else { slip.border_l_2().pl(px(10.)) };
    Some(
        slip.children(preview.map(|words| quiet(words, c).line_clamp(2).text_ellipsis()))
            .child(line().children(chips).when(rest > 0, |d| d.child(more(rest))))
            .into_any_element(),
    )
}

/// A record's fields one under another, those this call changed first and marked, and its long texts after.
fn sheet(id: &str, record: &Map<String, Value>, changed: &[String], c: &Colors, window: &mut Window, cx: &mut App) -> Vec<AnyElement> {
    let (mut facts, texts) = harness::split(record);
    facts.sort_by_key(|(key, _)| !changed.contains(key));
    let lines: Vec<Div> = facts
        .into_iter()
        .map(|(key, value)| {
            let new = changed.contains(&key);
            div()
                .flex()
                .items_start()
                .w_full()
                .gap(px(12.))
                .text_size(px(12.))
                .line_height(px(LINE))
                .child(div().w(px(104.)).max_w(relative(0.4)).flex_shrink_0().text_color(c.muted_fg).child(harness::label(&key)))
                .child(div().flex_1().min_w_0().child(value))
                .when(new, |d| d.child(ui::badge("changed", c.kind_harness.opacity(0.12), c.kind_harness)))
        })
        .collect();
    let mut out: Vec<AnyElement> = Vec::new();
    if !lines.is_empty() {
        out.push(col().w_full().gap(px(2.)).children(lines).into_any_element());
    }
    for (key, text) in texts {
        let part_id = format!("{id}-{key}");
        let marked = if changed.contains(&key) { " (changed)" } else { "" };
        let label = format!("{}{marked}", tools::capital(&harness::label(&key)));
        out.extend(smart(&part_id, &text, window, cx).map(|body| part(label, c.muted_fg, body).into_any_element()));
    }
    out
}

fn framed(tone: Hsla) -> Div {
    col().w_full().min_w_0().gap(px(10.)).p(px(12.)).rounded(px(12.)).border_1().border_color(tone.opacity(0.2)).bg(tone.opacity(0.04))
}

/// The one thing a call wrote or read.
fn card(id: &str, call: &Harness, record: &Map<String, Value>, changed: &[String], c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let said = |key: &str| record.get(key).and_then(tools::text_of);
    let operation = call.operation.clone().unwrap_or_default();
    let title = said("name").or_else(|| said("title")).or_else(|| said("key")).unwrap_or_else(|| harness::operation_label(&operation));
    let under = match said("key").filter(|key| *key != title) {
        Some(key) => format!("{key} \u{b7} {operation}"),
        None => operation,
    };
    let head = row()
        .w_full()
        .min_w_0()
        .gap(px(10.))
        .child(row().flex_shrink_0().size(px(28.)).justify_center().rounded(px(8.)).bg(c.kind_harness.opacity(0.1)).child(icon(glyph(call), 14., c.kind_harness)))
        .child(col().flex_1().min_w_0().child(worded(div()).w_full().font_weight(FontWeight::MEDIUM).child(title)).child(div().w_full().truncate().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(under)));
    framed(c.kind_harness).child(head).children(sheet(id, record, changed, c, window, cx)).into_any_element()
}

/// One row of a list: its name and how it stands, and all of its fields when pressed.
fn entry(id: SharedString, n: usize, record: &Map<String, Value>, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let open = window.use_keyed_state(name(&id, "open"), cx, |_, _| false);
    let all = *open.read(cx);
    let said = |key: &str| record.get(key).and_then(tools::text_of);
    let title = ["name", "title", "key", "label", "id"].iter().find_map(|k| said(k)).unwrap_or_else(|| format!("Row {}", n + 1));
    let key = said("key").filter(|key| *key != title);
    let stands = ["status", "state", "kind", "type"].iter().filter_map(|k| said(k)).take(2);
    let badges: Vec<Div> = stands.map(|v| ui::badge(v, c.lift, c.muted_fg).max_w(px(120.))).collect();
    let about = ["description", "content", "path", "cwd", "model"].iter().find_map(|k| said(k)).map(|t| tools::first_line(&t));
    let head = col()
        .id(name(&id, "head"))
        .role(Role::Button)
        .aria_label(title.clone())
        .aria_expanded(all)
        .w_full()
        .min_w_0()
        .gap(px(2.))
        .px(px(12.))
        .py(px(8.))
        .cursor_pointer()
        .hover(|s| s.bg(c.hover))
        .child(
            row()
                .w_full()
                .min_w_0()
                .gap(px(8.))
                .children(key.map(|k| div().flex_shrink_0().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(k)))
                .child(worded(div()).flex_1().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(title))
                .children(badges),
        )
        .children(about.filter(|_| !all).map(|t| quiet(t, c).truncate()))
        .map(|d| reach(d, c))
        .on_click(move |_, _, cx| open.update(cx, |open, cx| {
            *open = !*open;
            cx.notify();
        }));
    col()
        .w_full()
        .min_w_0()
        .when(n > 0, |d| d.border_t_1().border_color(c.border))
        .child(head)
        .when(all, |d| d.child(col().w_full().gap(px(8.)).px(px(12.)).pb(px(8.)).children(sheet(&id, record, &[], c, window, cx))))
        .into_any_element()
}

fn entries(id: &str, records: &[&Map<String, Value>], value: &Value, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let hidden = records.len().saturating_sub(MOST);
    let lines: Vec<AnyElement> = records.iter().take(MOST).enumerate().map(|(n, r)| entry(name(id, &format!("row-{n}")), n, r, c, window, cx)).collect();
    col()
        .w_full()
        .gap(px(8.))
        .child(div().w_full().rounded(px(9.)).bg(c.muted).overflow_hidden().child(ui::scroller(name(id, "rows"), col().w_full().children(lines)).tall(TALL).wraps(true)))
        .when(hidden > 0, |d| d.child(quiet(format!("+ {hidden} more"), c)))
        .child(json::raw(id, value, window, cx))
        .into_any_element()
}

/// A list as the few columns that say the most. Each is as wide as its longest cell, up to a point, and
/// shares in what is left over; what has no room is reached sideways.
fn table(id: &str, table: harness::Table, value: &Value, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let hidden = table.total - table.rows.len();
    let last = table.rows.len().saturating_sub(1);
    let wide: Vec<f32> = table
        .columns
        .iter()
        .enumerate()
        .map(|(n, title)| {
            let longest = table.rows.iter().map(|r| &r[n]).chain([title]).map(|t| t.chars().count()).max().unwrap_or(0);
            (longest as f32 * json::LETTER + 24.).min(256.)
        })
        .collect();
    let least: f32 = wide.iter().sum();
    let cell = |n: usize, text: String, tone: Hsla| div().flex_basis(px(wide[n])).flex_grow(wide[n]).flex_shrink_0().min_w_0().px(px(12.)).truncate().text_color(tone).child(text);
    let head = div().flex().items_center().w_full().h(px(32.)).border_b_1().border_color(c.border).font_weight(FontWeight::MEDIUM).children(table.columns.into_iter().enumerate().map(|(n, t)| cell(n, t, c.muted_fg)));
    let rows: Vec<Div> = table
        .rows
        .into_iter()
        .enumerate()
        .map(|(at, cells)| {
            let cells = cells.into_iter().enumerate().map(|(n, t)| {
                let tone = if n == 0 && !t.is_empty() { c.foreground } else { c.muted_fg };
                cell(n, if t.is_empty() { "\u{2014}".into() } else { t }, tone).when(n > 0, |d| d.font_family(MONO))
            });
            div().flex().w_full().py(px(6.)).when(at < last, |d| d.border_b_1().border_color(c.border)).children(cells)
        })
        .collect();
    let grid = col().w_full().min_w(px(least)).text_size(px(12.)).line_height(px(LINE)).child(head).children(rows);
    col()
        .w_full()
        .gap(px(8.))
        .child(div().id(name(id, "table")).w_full().rounded(px(9.)).bg(c.muted).overflow_x_scroll().restrict_scroll_to_axis().child(grid))
        .when(hidden > 0, |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(format!("+ {hidden} more"))))
        .child(json::raw(id, value, window, cx))
        .into_any_element()
}

/// The operations there are, or what one of them takes.
fn catalog(id: &str, value: &Value, c: &Colors) -> Option<AnyElement> {
    let mono = |text: String, tone: Hsla| div().font_family(MONO).text_size(px(12.)).text_color(tone).child(text);
    let said = |v: &Value, key: &str| v[key].as_str().unwrap_or_default().to_string();
    let quiet = |text: String| worded(div()).min_w_0().text_color(c.muted_fg).child(text);
    if let Some(list) = value["tools"].as_array() {
        let lines = list.iter().filter(|o| o.is_object()).map(|o| {
            let args = o["args"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(", ");
            row().flex_wrap().gap_x(px(8.)).gap_y(px(4.)).child(mono(said(o, "name"), c.foreground)).when(o["method"].is_string(), |d| d.child(ui::badge(said(o, "method"), c.lift, c.foreground).font_family(MONO))).child(quiet(said(o, "description"))).when(!args.is_empty(), |d| d.child(mono(format!("({args})"), c.muted_fg)))
        });
        return Some(ui::scroller(name(id, "operations"), col().w_full().gap(px(4.)).children(lines)).tall(TALL).wraps(true).into_any_element());
    }
    if !value["name"].is_string() || !value["method"].is_string() {
        return None;
    }
    let params = |label: &str, key: &str| {
        let names = value[key].as_object().filter(|o| !o.is_empty())?.keys().cloned().collect::<Vec<_>>().join(", ");
        Some(div().flex().gap(px(4.)).text_size(px(12.)).line_height(px(16.)).child(div().flex_shrink_0().text_color(c.muted_fg).child(format!("{label}:"))).child(div().min_w_0().font_family(MONO).child(names)))
    };
    let title = tools::text_of(&value["title"]).unwrap_or_else(|| said(value, "name"));
    Some(
        col()
            .w_full()
            .gap(px(8.))
            .child(row().flex_wrap().gap(px(8.)).child(worded(div()).child(title)).child(mono(format!("{} {}", said(value, "method"), said(value, "path")), c.muted_fg)))
            .children(tools::text_of(&value["description"]).map(quiet))
            .children(params("Path", "pathParams"))
            .children(params("Query", "queryParams"))
            .children(tools::text_of(&value["body"]).filter(|b| b != "none").map(quiet))
            .into_any_element(),
    )
}

pub fn draw(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> AnyElement {
    let Some(call) = harness::harness(tool) else { return Empty.into_any_element() };
    let c = colors(cx);
    let answer = tools::whole_reply(tool);
    let data = harness::read_answer(tool);
    let given = call.given();
    let act = call.act();
    let blank = answer.text.trim().is_empty();
    let sql = given.get("sql").and_then(tools::text_of).filter(|_| call.noun() == "sql");
    let query = sql.map(|sql| code_pane(name(id, "sql"), sql, &c).into_any_element());
    let body: Option<AnyElement> = if answer.failed {
        let error = (!blank).then(|| failure(name(id, "error"), answer.text.clone(), &c));
        // What was sent is how it is put right.
        let sent = (!given.is_empty() && query.is_none()).then(|| part("Sent", c.muted_fg, col().w_full().gap(px(8.)).children(sheet(&format!("{id}-sent"), &given, &[], &c, window, cx)).child(json::raw(&format!("{id}-args"), &call.args, window, cx))));
        Some(col().w_full().gap(px(8.)).children(error).children(sent).into_any_element())
    } else if call.help {
        match &data {
            Some(value) => Some(catalog(id, value, &c).unwrap_or_else(|| data::card(id, value, window, cx))),
            None => smart(id, &answer.text, window, cx),
        }
    } else if act == Some(Act::Delete) {
        let what = call.subject(tool).or_else(|| given.get("id").and_then(tools::text_of));
        let state = if tool.active() { "Removing" } else { "Removed" };
        Some(
            framed(c.destructive)
                .child(row().w_full().min_w_0().gap(px(8.)).child(icon(i!("trash"), 14., c.destructive)).child(div().flex_shrink_0().text_size(px(12.)).text_color(c.destructive).child(state)).children(what.map(|w| worded(div()).flex_1().min_w_0().truncate().line_through().child(w))))
                .into_any_element(),
        )
    } else if let Some(value) = &data {
        Some(match (harness::queried(value), harness::rows(value), &**value) {
            (Some(found), ..) => table(id, found, value, &c, window, cx),
            (None, Some(list), _) if list.is_empty() => quiet("Nothing returned.", &c).into_any_element(),
            (None, Some(list), _) => match list.iter().map(Value::as_object).collect::<Option<Vec<_>>>() {
                Some(records) => entries(id, &records, value, &c, window, cx),
                None => data::card(id, value, window, cx),
            },
            (None, None, Value::Object(answered)) => {
                // A write often answers with less than it was given.
                let mut record = if act == Some(Act::Get) { Map::new() } else { given.clone() };
                record.extend(answered.clone());
                let changed: Vec<String> = if act == Some(Act::Update) { given.keys().cloned().collect() } else { Vec::new() };
                col().w_full().gap(px(8.)).child(card(id, &call, &record, &changed, &c, window, cx)).child(json::raw(id, value, window, cx)).into_any_element()
            }
            _ => data::card(id, value, window, cx),
        })
    } else if !blank {
        smart(id, &answer.text, window, cx)
    } else if !given.is_empty() && query.is_none() {
        Some(card(id, &call, &given, &[], &c, window, cx))
    } else {
        None
    };
    let silence = (body.is_none() && query.is_none() && !tool.active()).then(|| quiet("No output.", &c));
    col().w_full().gap(px(8.)).children(query).children(body).children(silence).when(blank && tool.active(), |d| d.child(waiting(id, &c))).into_any_element()
}
