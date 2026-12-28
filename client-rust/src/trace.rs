//! What a thread asked its model for: what every call cost, where its prompt went, and where the time
//! went between them. The bill, a chart of every call, and three views under it.

use crate::theme::px;
use crate::{
    chips::press,
    coming,
    fold::{Item, Kind, Role},
    i,
    pages::{fetch, waiting},
    store::store,
    theme::{Colors, MONO, colors, oklch},
    ui::{self, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

/// The parts of a prompt, in the order they are sent, and what each is called.
const PARTS: [(&str, &str); 6] = [("system", "System prompt"), ("tools", "Tool definitions"), ("mcp", "MCP definitions"), ("user", "Your messages"), ("assistant", "Assistant replies"), ("results", "Tool results")];
/// A pause shorter than this is only the loop turning over.
const PAUSE: i64 = 1_000;
const SHOWN: usize = 8;

/// The five colours of a chart, as shadcn's own palette has them.
fn chart(n: usize, c: &Colors) -> Hsla {
    let light = [(0.646, 0.222, 41.116), (0.6, 0.118, 184.704), (0.398, 0.07, 227.392), (0.828, 0.189, 84.429), (0.769, 0.188, 70.08)];
    let dark = [(0.488, 0.243, 264.376), (0.696, 0.17, 162.48), (0.769, 0.188, 70.08), (0.627, 0.265, 303.9), (0.645, 0.246, 16.439)];
    match (if c.dark { dark } else { light }).get(n) {
        Some((l, chroma, hue)) => oklch(*l, *chroma, *hue),
        None => c.primary,
    }
}

fn n(v: &Value) -> i64 {
    v.as_i64().or_else(|| v.as_f64().map(|f| f.round() as i64)).unwrap_or(0)
}

/// What one call was billed for, or many together.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
struct Bill {
    fresh: i64,
    read: i64,
    write: i64,
    out: i64,
    thought: i64,
}

impl Bill {
    fn of(call: &Value) -> Self {
        let b = &call["billed"];
        Self { fresh: n(&b["inputTokens"]), read: n(&b["cachedReadTokens"]), write: n(&b["cachedWriteTokens"]), out: n(&b["outputTokens"]), thought: n(&b["thoughtTokens"]) }
    }
    fn sum<'a>(calls: impl IntoIterator<Item = &'a Value>) -> Self {
        calls.into_iter().map(Self::of).fold(Self::default(), |a, b| Self { fresh: a.fresh + b.fresh, read: a.read + b.read, write: a.write + b.write, out: a.out + b.out, thought: a.thought + b.thought })
    }
    fn prompt(&self) -> i64 {
        self.fresh + self.read + self.write
    }
}

/// How much of a prompt came out of the cache, where the provider says.
fn cached(call: &Value) -> Option<i64> {
    let b = &call["billed"];
    if b["cachedReadTokens"].is_null() {
        return None;
    }
    let bill = Bill::of(call);
    (bill.prompt() > 0).then(|| (bill.read as f64 * 100. / bill.prompt() as f64).round() as i64)
}

fn cached_all(calls: &[Value]) -> Option<i64> {
    let bill = Bill::sum(calls);
    (calls.iter().any(|x| cached(x).is_some()) && bill.prompt() > 0).then(|| (bill.read as f64 * 100. / bill.prompt() as f64).round() as i64)
}

fn cache_tone(part: i64, c: &Colors) -> Hsla {
    if part >= 50 { c.success } else if part >= 20 { c.warning } else { c.destructive }
}

/// Whose conversation a call belongs to: this thread's own, or a subagent's.
fn lane(call: &Value) -> &str {
    call["childId"].as_str().unwrap_or("")
}

fn aside(call: &Value) -> bool {
    matches!(call["who"].as_str(), Some("title" | "compaction"))
}

fn id_of(call: &Value) -> &str {
    call["callId"].as_str().unwrap_or_default()
}

/// The calls whose cache fell away from the one before them in the same conversation.
fn drops(calls: &[Value]) -> HashMap<String, i64> {
    let (mut out, mut last) = (HashMap::new(), HashMap::new());
    for call in calls.iter().filter(|x| !aside(x)) {
        let Some(now) = cached(call) else { continue };
        if let Some(was) = last.insert(lane(call).to_string(), now)
            && was - now >= 30
            && Bill::of(call).prompt() >= 1_000
        {
            out.insert(id_of(call).to_string(), was);
        }
    }
    out
}

/// The silence before a call, and what the thread says filled it.
#[derive(Debug, PartialEq)]
struct Gap {
    ms: i64,
    why: Vec<(String, i64)>,
}

/// What of a stretch is not taken yet. Taking it takes it.
fn claim(window: (i64, i64), taken: &mut Vec<(i64, i64)>, span: (i64, i64)) -> i64 {
    let (from, to) = (span.0.max(window.0), span.1.min(window.1));
    if to <= from {
        return 0;
    }
    let mut free = vec![(from, to)];
    for t in taken.iter() {
        free = free.into_iter().flat_map(|f| [(f.0, f.1.min(t.0)), (f.0.max(t.1), f.1)]).filter(|f| f.1 > f.0).collect();
    }
    let held = free.iter().map(|f| f.1 - f.0).sum();
    taken.extend(free);
    held
}

fn gaps(calls: &[Value], items: &[Item]) -> HashMap<String, Gap> {
    let mut out = HashMap::new();
    let mut last: HashMap<&str, &Value> = HashMap::new();
    for call in calls.iter().filter(|x| !aside(x)) {
        let own = lane(call);
        let Some(prev) = last.insert(own, call) else { continue };
        let Some(ms) = prev["ms"].as_i64() else { continue };
        let window = (n(&prev["at"]) + ms, n(&call["at"]));
        if window.1 <= window.0 {
            continue;
        }
        let owner = (!own.is_empty()).then(|| format!("subagent:{own}"));
        let (mut taken, mut why): (Vec<_>, BTreeMap<String, i64>) = Default::default();
        let mut add = |what: String, ms: i64| if ms > 0 { *why.entry(what).or_default() += ms };
        for item in items.iter().filter(|i| i.parent_id == owner) {
            let (Some(tool), Some(from), Some(to)) = (item.tool(), item.at, item.ended_at) else { continue };
            let held = claim(window, &mut taken, (from, to));
            let waited = held.min(tool.waited_ms);
            add(format!("Waited for your answer on {}", tool.title), waited);
            add(format!("Ran {}", tool_name(tool.name.as_deref().unwrap_or(&tool.title))), held - waited);
        }
        for other in calls {
            let Some(ms) = other["ms"].as_i64() else { continue };
            let span = (n(&other["at"]), n(&other["at"]) + ms);
            if other["who"] == "compaction" && lane(other) == own {
                add("Compacted the context".into(), claim(window, &mut taken, span));
            } else if own.is_empty() && !lane(other).is_empty() {
                add("Subagents at work".into(), claim(window, &mut taken, span));
            }
        }
        if own.is_empty() {
            let said = items.iter().filter(|i| i.parent_id.is_none() && matches!(&i.kind, Kind::Text { role: Role::User, .. })).filter_map(|i| i.at).filter(|at| *at > window.0 && *at <= window.1).max();
            if let Some(at) = said {
                add("Waiting for you".into(), claim(window, &mut taken, (window.0, at)));
            }
        }
        let ms = window.1 - window.0;
        let told: i64 = why.values().sum();
        let mut why: Vec<(String, i64)> = why.into_iter().collect();
        if ms - told >= PAUSE {
            why.push(("No cause recorded".into(), ms - told));
        }
        why.sort_by_key(|(_, ms)| -ms);
        out.insert(id_of(call).to_string(), Gap { ms, why });
    }
    out
}

/// An MCP tool's server and its own name.
fn mcp(name: &str) -> Option<(&str, &str)> {
    if let Some((server, tool)) = name.strip_prefix("mcp.").and_then(|r| r.split_once('.')) {
        return Some((server, tool));
    }
    let rest = name.strip_prefix("mcp__")?;
    rest.split_once("__").or_else(|| rest.split_once(' ')).or(Some((rest, "")))
}

fn tool_name(name: &str) -> String {
    match mcp(name) {
        Some((server, tool)) => format!("{} \u{b7} {}", crate::tools::capital(&crate::tools::words(server)), crate::tools::words(if tool.is_empty() { "guidance" } else { tool })),
        None => name.to_string(),
    }
}

/// The names and sizes a prefix is made of, scaled to what was billed for it.
fn anchored(items: &Value, part: &Value) -> Vec<(String, i64)> {
    let list: Vec<(String, i64)> = items.as_array().into_iter().flatten().map(|i| (i["name"].as_str().unwrap_or_default().to_string(), n(&i["tokens"]))).collect();
    let whole: i64 = list.iter().map(|i| i.1).sum();
    if part.is_null() || whole <= 0 {
        return Vec::new();
    }
    let mut out: Vec<_> = list.into_iter().map(|(name, size)| (name, (size as f64 / whole as f64 * n(part) as f64).round() as i64)).collect();
    out.sort_by_key(|(_, size)| -size);
    out
}

/// The prefix a call was sent with: its own, or the last one said before it.
fn prefix(calls: &[Value], at: usize) -> Option<&Value> {
    calls[..=at].iter().rev().map(|x| &x["items"]).find(|i| i.is_object())
}

#[derive(Default, Clone, Debug, PartialEq)]
struct ToolUse {
    called: usize,
    args: i64,
    results: i64,
    schema: i64,
}

impl ToolUse {
    fn weight(&self) -> i64 {
        self.args + self.results + self.schema
    }
}

/// Every tool the thread carried or called, by server; the built-in ones have none.
fn tools(calls: &[Value]) -> Vec<(Option<String>, Vec<(String, ToolUse)>)> {
    let mut all: BTreeMap<String, ToolUse> = BTreeMap::new();
    for name in calls.iter().flat_map(|x| x["called"].as_array().into_iter().flatten()).filter_map(Value::as_str) {
        all.entry(name.into()).or_default().called += 1;
    }
    // A history is sent again with every call, so only the newest one is counted.
    for used in calls.iter().rev().find_map(|x| x["toolUse"].as_array()).into_iter().flatten() {
        let tool = all.entry(used["name"].as_str().unwrap_or_default().into()).or_default();
        (tool.args, tool.results) = (n(&used["args"]), n(&used["results"]));
    }
    if let Some(at) = calls.iter().rposition(|x| x["prompt"].is_object())
        && let Some(items) = prefix(calls, at)
    {
        for part in ["tools", "mcp"] {
            for (name, size) in anchored(&items[part], &calls[at]["prompt"][part]) {
                all.entry(name).or_default().schema = size;
            }
        }
    }
    let mut groups: BTreeMap<Option<String>, Vec<(String, ToolUse)>> = BTreeMap::new();
    for (name, used) in all {
        groups.entry(mcp(&name).map(|(s, _)| s.to_string())).or_default().push((name, used));
    }
    let mut groups: Vec<_> = groups.into_iter().collect();
    let weigh = |list: &[(String, ToolUse)]| list.iter().map(|t| t.1.weight()).sum::<i64>();
    groups.iter_mut().for_each(|(_, list)| list.sort_by_key(|(_, t)| (-t.weight(), -(t.called as i64))));
    groups.sort_by_key(|(_, list)| -weigh(list));
    groups
}

fn about(size: i64) -> String {
    format!("~{}", ui::tokens(size))
}

fn share(part: i64, whole: i64) -> String {
    if whole > 0 { format!("{:.0}%", part as f64 * 100. / whole as f64) } else { String::new() }
}

fn fine(ms: i64) -> String {
    if ms >= 10_000 { format!("{:.1}s", ms as f64 / 1_000.) } else { format!("{ms}ms") }
}

fn money(usd: f64) -> String {
    if usd < 1. { format!("${usd:.4}") } else { format!("${usd:.2}") }
}

// ---- how it is drawn ----

/// Its parts side by side, each in its own colour. What nobody could see is paler than all of them.
fn bar(parts: &[(i64, Hsla)], unseen: i64, tall: f32, c: &Colors) -> Div {
    let whole = (parts.iter().map(|p| p.0).sum::<i64>() + unseen).max(1) as f32;
    row().w_full().h(px(tall)).gap(px(1.)).rounded_full().overflow_hidden().bg(c.lift).children(parts.iter().filter(|p| p.0 > 0).map(|(size, tone)| div().h_full().w(relative(*size as f32 / whole)).bg(*tone)))
}

fn legend(rows: Vec<(&'static str, Option<i64>, Hsla)>, whole: i64, say: fn(i64) -> String, c: &Colors) -> Div {
    div().grid().grid_cols(2).gap_x(px(18.)).gap_y(px(5.)).text_size(px(12.)).children(rows.into_iter().map(|(name, size, tone)| {
        row()
            .gap(px(7.))
            .min_w_0()
            .child(div().flex_shrink_0().size(px(8.)).rounded(px(3.)).bg(if size.is_some() { tone } else { c.lift }))
            .child(div().flex_1().min_w_0().truncate().text_color(c.muted_fg).child(name))
            .child(match size { Some(size) => div().font_weight(FontWeight::MEDIUM).child(say(size)), None => div().text_color(c.muted_fg).child("not seen") })
            .when_some(size, |d, size| d.child(div().w(px(30.)).text_right().text_color(c.muted_fg).child(share(size, whole))))
    }))
}

/// Figures read across, in one quiet band.
fn facts(list: Vec<(&'static str, String)>, c: &Colors) -> Div {
    row().w_full().rounded(px(10.)).bg(c.well).py(px(7.)).children(list.into_iter().enumerate().map(|(n, (label, value))| {
        col().flex_1().min_w_0().px(px(10.)).when(n > 0, |d| d.border_l_1().border_color(c.rim)).child(div().truncate().text_size(px(11.)).text_color(c.muted_fg).child(label)).child(div().truncate().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(value))
    }))
}

fn block(title: impl Into<SharedString>, hint: &'static str, end: Option<AnyElement>, c: &Colors, body: impl IntoElement) -> Div {
    ui::card(c).w_full().p(px(14.)).gap(px(12.)).child(
        row().items_start().gap(px(8.)).child(col().flex_1().min_w_0().child(div().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(title.into())).when(!hint.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(hint)))).children(end),
    ).child(body)
}

/// Named sizes, the largest first, each with a bar against the largest.
fn ranks(rows: Vec<(String, i64)>, tone: Hsla, most: usize, say: fn(i64) -> String, c: &Colors) -> Div {
    let top = rows.first().map_or(1, |r| r.1).max(1) as f32;
    let more = rows.len().saturating_sub(most);
    col().w_full().gap(px(6.)).text_size(px(12.)).children(rows.into_iter().take(most).map(|(name, size)| {
        row().w_full().gap(px(8.)).child(div().flex_1().min_w_0().truncate().child(name)).child(div().flex_shrink_0().w(px(72.)).h(px(5.)).rounded_full().bg(c.lift).child(div().h_full().w(relative((size as f32 / top).clamp(0.02, 1.))).rounded_full().bg(tone.opacity(0.75)))).child(div().flex_shrink_0().w(px(52.)).text_right().child(say(size)))
    })).when(more > 0, |d| d.child(div().text_color(c.muted_fg).child(format!("and {more} more"))))
}

/// A ring that fills, for a share of a whole.
fn ring(part: i64, size: f32, tone: Hsla, c: &Colors) -> impl IntoElement {
    let track = c.lift;
    canvas(|_, _, _| {}, move |bounds, _, window, _| {
        let (centre, radius) = (bounds.center(), f32::from(bounds.size.width) / 2. - 2.5);
        let mut arc = |to: f32, tone: Hsla| {
            let mut path = PathBuilder::stroke(px(3.5));
            for n in 0..=(64. * to).ceil() as usize {
                let a = (n as f32 / 64.).min(to) * std::f32::consts::TAU - std::f32::consts::FRAC_PI_2;
                let at = point(centre.x + gpui_kit::px(radius * a.cos()), centre.y + gpui_kit::px(radius * a.sin()));
                if n == 0 { path.move_to(at) } else { path.line_to(at) }
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, tone);
            }
        };
        arc(1., track);
        arc((part as f32 / 100.).clamp(0.01, 1.), tone);
    })
    .size(px(size))
}

#[derive(Clone, Copy, PartialEq)]
enum View {
    Timeline,
    Prompt,
    Tools,
}

pub struct Trace {
    id: String,
    /// The panel beside a thread, or a page of its own.
    beside: bool,
    view: View,
    open: Option<String>,
    /// Turns opened or folded against how they come.
    turned: HashMap<String, bool>,
    servers: HashSet<String>,
    shown: usize,
    used: bool,
    scroll: ScrollHandle,
}

impl Trace {
    pub fn new(id: String, beside: bool, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        if let Some(live) = store(cx).read(cx).open_thread(&id).cloned() {
            let mut had = 0;
            cx.observe(&live, move |_, live, cx| {
                // Only a new call is news here, not every word of the answer.
                let now = live.read(cx).data.calls.len();
                if std::mem::replace(&mut had, now) != now {
                    cx.notify();
                }
            })
            .detach();
        }
        Self { id, beside, view: View::Timeline, open: None, turned: HashMap::new(), servers: HashSet::new(), shown: SHOWN, used: false, scroll: ScrollHandle::new() }
    }

    /// What the server kept, with what has come since on top.
    fn calls(&self, cx: &App) -> (Vec<Value>, Vec<Item>, Vec<String>) {
        let live = store(cx).read(cx).open_thread(&self.id).cloned();
        let (own, items, turns) = live.map(|l| { let d = &l.read(cx).data; (d.calls.clone(), d.items.clone(), d.turns.iter().map(|t| t.turn_id.clone()).collect()) }).unwrap_or_default();
        (own, items, turns)
    }

    fn chart(&self, calls: &[Value], fell: &HashMap<String, i64>, c: &Colors, cx: &Context<Self>) -> Div {
        let top = calls.iter().map(|x| Bill::of(x).prompt()).max().unwrap_or(1).max(1) as f32;
        let tones = [chart(1, c), chart(2, c), chart(0, c)];
        let mut turn = calls.first().map(|x| x["turnId"].clone());
        let columns: Vec<AnyElement> = calls.iter().enumerate().map(|(at, call)| {
            let bill = Bill::of(call);
            let id = id_of(call).to_string();
            let fresh = turn.as_ref() != Some(&call["turnId"]);
            turn = Some(call["turnId"].clone());
            let dim = self.open.as_ref().is_some_and(|o| *o != id);
            let was = fell.get(&id).copied();
            let says = format!("Step {} \u{b7} {} prompt{} \u{b7} {} out{}", n(&call["step"]), ui::tokens(bill.prompt()), cached(call).map_or(String::new(), |p| format!(" \u{b7} {p}% cached")), ui::tokens(bill.out), was.map_or(String::new(), |w| format!("\nCache fell from {w}%")));
            let whole = bill.prompt().max(1) as f32;
            col()
                .id(("column", at))
                .flex_1()
                .min_w(px(5.))
                .max_w(px(20.))
                .h_full()
                .justify_end()
                .when(fresh, |d| d.ml(px(6.)))
                .cursor_pointer()
                .tooltip(ui::tip_of(says))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.view = View::Timeline;
                    this.open = Some(id.clone());
                    cx.notify();
                }))
                .when(was.is_some(), |d| d.child(div().mx_auto().mb(px(3.)).size(px(5.)).rounded_full().bg(c.destructive)))
                .child(
                    div().flex().flex_col_reverse().w_full().h(relative((bill.prompt() as f32 / top).clamp(0.02, 1.) * 0.92)).rounded_t(px(3.)).overflow_hidden().when(dim, |d| d.opacity(0.4)).hover(|s| s.opacity(1.))
                        .children([bill.read, bill.write, bill.fresh].into_iter().zip(tones).filter(|(size, _)| *size > 0).map(|(size, tone)| div().flex_shrink_0().w_full().h(relative(size as f32 / whole)).bg(tone))),
                )
                .into_any_element()
        }).collect();
        let named = |label: &'static str, tone: Hsla| row().gap(px(5.)).child(div().size(px(8.)).rounded(px(3.)).bg(tone)).child(label);
        // One stop of the Tab key, with the arrows going from call to call.
        let ids: Vec<String> = calls.iter().map(|call| id_of(call).to_string()).collect();
        let (on, count, this) = (self.open.as_ref().and_then(|open| ids.iter().position(|id| id == open)), ids.len(), cx.entity().downgrade());
        let columns_box = press::choices(row().id("chart").role(gpui_kit::Role::Group).aria_label("Calls. The arrows go from one to the next"), on, count, c, move |to, _, cx| {
            let _ = this.update(cx, |this, cx| {
                this.view = View::Timeline;
                this.open = ids.get(to).cloned();
                cx.notify();
            });
        });
        col().gap(px(8.)).child(columns_box.items_end().h(px(96.)).w_full().gap(px(1.)).overflow_x_scroll().children(columns)).child(
            row().flex_wrap().gap(px(12.)).text_size(px(11.)).text_color(c.muted_fg).child(named("Cache read", tones[0])).child(named("Cache write", tones[1])).child(named("Uncached", tones[2])).when(!fell.is_empty(), |d| d.child(row().gap(px(5.)).text_color(c.destructive).child(div().size(px(5.)).rounded_full().bg(c.destructive)).child(ui::plural(fell.len(), "cache drop")))).child(div().flex_1()).child(format!("peak {}", ui::tokens(top as i64))),
        )
    }

    /// The tools one answer asked for.
    fn asked(call: &Value, most: usize, c: &Colors) -> Div {
        let mut counts: Vec<(&str, usize)> = Vec::new();
        for name in call["called"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            match counts.iter_mut().find(|x| x.0 == name) { Some(x) => x.1 += 1, None => counts.push((name, 1)) }
        }
        let more = counts.len().saturating_sub(most);
        row().min_w_0().gap(px(4.)).overflow_hidden().children(counts.into_iter().take(most).map(|(name, times)| {
            let tone = if mcp(name).is_some() { c.kind_harness } else { c.foreground };
            div().min_w_0().truncate().px(px(6.)).rounded(px(6.)).bg(tone.opacity(0.08)).text_color(tone).font_family(MONO).text_size(px(11.)).line_height(px(17.)).child(if times > 1 { format!("{} \u{d7}{times}", tool_name(name)) } else { tool_name(name) })
        })).when(more > 0, |d| d.child(div().text_size(px(11.)).text_color(c.muted_fg).child(format!("+{more}"))))
    }

    /// One call, open: its times, its bill, and what its prompt was made of.
    fn detail(&self, calls: &[Value], at: usize, gap: Option<&Gap>, c: &Colors) -> Div {
        let call = &calls[at];
        let bill = Bill::of(call);
        let words = |text: &str| div().text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(text.to_string());
        let mut times = Vec::new();
        let decode = call["timing"]["decodeMs"].as_i64();
        if let Some(ms) = call["timing"]["ttftMs"].as_i64() { times.push(("First token", fine(ms))) }
        if let Some(ms) = decode { times.push(("Writing", fine(ms))) }
        if let Some(ms) = call["ms"].as_i64() { times.push(("Request", fine(ms))) }
        if let Some(ms) = decode.filter(|ms| *ms > 0 && bill.out > 0) { times.push(("Speed", format!("{:.0} tok/s", bill.out as f64 * 1_000. / ms as f64))) }
        if let Some(usd) = call["costUsd"].as_f64() { times.push(("Cost", money(usd))) }
        let prompt = &call["prompt"];
        let missing: Vec<&str> = call["missing"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        col()
            .px(px(12.))
            .py(px(12.))
            .gap(px(14.))
            .when(!times.is_empty(), |d| d.child(facts(times, c)))
            .child(Self::bill(&bill, c))
            .when_some(gap.filter(|g| g.ms >= PAUSE), |d, g| d.child(col().gap(px(7.)).child(words(&format!("{} since the previous response", ui::elapsed(g.ms)))).child(ranks(g.why.clone(), chart(3, c), 6, ui::elapsed, c))))
            .map(|d| if prompt.is_object() { d.child(col().gap(px(8.)).child(words("Where the prompt went")).child(Self::parts(prompt, bill.prompt(), 8., c))) } else { d.child(div().text_size(px(12.)).text_color(c.muted_fg).child("No prompt split for this call, the bill only.")) })
            .when(!missing.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(format!("Not visible here: {}.", missing.join(", ")))))
            .when(call["called"].as_array().is_some_and(|l| !l.is_empty()), |d| d.child(col().gap(px(6.)).child(words("Asked to run")).child(Self::asked(call, 12, c).flex_wrap())))
            .when_some(prefix(calls, at).filter(|_| prompt.is_object()), |d, items| {
                d.children([("system", "System prompt", 0), ("tools", "Tool definitions", 1), ("mcp", "MCP definitions", 2)].into_iter().filter_map(|(part, name, tone)| {
                    let rows = anchored(&items[part], &prompt[part]);
                    (!rows.is_empty()).then(|| col().gap(px(6.)).child(words(name)).child(ranks(rows, chart(tone, c), 5, about, c)))
                }))
            })
    }

    fn parts(prompt: &Value, whole: i64, tall: f32, c: &Colors) -> Div {
        let list: Vec<(&'static str, Option<i64>, Hsla)> = PARTS.iter().enumerate().map(|(at, (part, name))| (*name, (!prompt[*part].is_null()).then(|| n(&prompt[*part])), chart(at, c))).collect();
        let unseen = n(&prompt["unknown"]);
        let drawn: Vec<(i64, Hsla)> = list.iter().map(|(_, size, tone)| (size.unwrap_or(0), *tone)).collect();
        col().gap(px(10.)).child(bar(&drawn, unseen, tall, c)).child(legend(list.into_iter().chain((unseen > 0).then_some(("Not seen", Some(unseen), c.lift))).collect(), whole, about, c))
    }

    fn bill(bill: &Bill, c: &Colors) -> Div {
        let sent = vec![("Cache read", Some(bill.read), chart(1, c)), ("Cache write", Some(bill.write), chart(2, c)), ("Uncached", Some(bill.fresh), chart(0, c))];
        let said = vec![("Thinking", Some(bill.thought), c.kind_think), ("Answer and calls", Some(bill.out - bill.thought.min(bill.out)), c.foreground)];
        let side = |title: &'static str, whole: i64, list: Vec<(&'static str, Option<i64>, Hsla)>| {
            let drawn: Vec<(i64, Hsla)> = list.iter().map(|(_, size, tone)| (size.unwrap_or(0), *tone)).collect();
            col().flex_1().min_w_0().gap(px(7.)).child(row().text_size(px(12.)).child(div().flex_1().text_color(c.muted_fg).child(title)).child(div().font_weight(FontWeight::MEDIUM).child(ui::tokens(whole)))).child(bar(&drawn, 0, 6., c)).children(
                list.into_iter().filter(|(_, size, _)| size.is_some_and(|s| s > 0)).map(|(name, size, tone)| row().gap(px(6.)).text_size(px(12.)).child(div().flex_shrink_0().size(px(7.)).rounded(px(2.)).bg(tone)).child(div().flex_1().min_w_0().truncate().text_color(c.muted_fg).child(name)).child(ui::tokens(size.unwrap_or(0)))),
            )
        };
        div().flex().w_full().gap(px(18.)).child(side("Input", bill.prompt(), sent)).child(side("Output", bill.out, said))
    }

    fn turn(&self, name: String, which: &str, own: &[usize], calls: &[Value], gaps: &HashMap<String, Gap>, fell: &HashMap<String, i64>, names: &HashMap<String, String>, usual: bool, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let list: Vec<&Value> = own.iter().map(|at| &calls[*at]).collect();
        let bill = Bill::sum(list.iter().copied());
        let start = list.first().map_or(0, |x| n(&x["at"]));
        let span = list.iter().map(|x| n(&x["at"]) + n(&x["ms"])).max().unwrap_or(start) - start;
        let holds = self.open.as_ref().is_some_and(|o| list.iter().any(|x| id_of(x) == o));
        let open = holds || self.turned.get(which).copied().unwrap_or(usual);
        let (turn, calls_n) = (which.to_string(), list.len());
        let share = (bill.prompt() > 0 && list.iter().any(|x| cached(x).is_some())).then(|| (bill.read as f64 * 100. / bill.prompt() as f64).round() as i64);
        let spin = crate::motion::follow((ElementId::Name(format!("turn-{which}").into()), "turn"), if open { 1. } else { 0. }, crate::motion::QUICK, window, cx);
        let head = press::stop(row().id(SharedString::from(format!("turn-{which}"))), c)
            .role(gpui_kit::Role::Button)
            .aria_expanded(open)
            .px(px(12.))
            .py(px(9.))
            .gap(px(8.))
            .cursor_pointer()
            .hover(|s| s.bg(c.hover))
            .child(icon(i!("chevron-right"), 14., c.muted_fg).with_transformation(Transformation::rotate(percentage(0.25 * spin.clamp(0., 1.)))))
            .child(col().flex_1().min_w_0().child(div().truncate().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(name)).child(div().truncate().text_size(px(11.5)).text_color(c.muted_fg).child(format!("{}{} \u{b7} {} out", ui::plural(calls_n, "call"), if span > 0 { format!(" \u{b7} {}", ui::elapsed(span)) } else { String::new() }, ui::tokens(bill.out)))))
            .child(col().flex_shrink_0().items_end().child(div().text_size(px(12.5)).font_weight(FontWeight::MEDIUM).child(ui::tokens(bill.prompt() + bill.out))).children(share.map(|p| div().text_size(px(11.)).text_color(cache_tone(p, c)).child(format!("{p}% cached")))))
            .on_click(cx.listener(move |this, _, _, cx| {
                if holds {
                    this.open = None;
                }
                this.turned.insert(turn.clone(), !open);
                cx.notify();
            }));
        let mut lanes: Vec<(&str, Vec<usize>)> = vec![("", Vec::new())];
        for at in own {
            let of = lane(&calls[*at]);
            match lanes.iter_mut().find(|l| l.0 == of) { Some(l) => l.1.push(*at), None => lanes.push((of, vec![*at])) }
        }
        lanes.retain(|l| !l.1.is_empty());
        let many = lanes.len() > 1;
        let rows: Vec<AnyElement> = if open {
            lanes.into_iter().enumerate().map(|(nth, (of, own))| {
                let lines: Vec<press::Entry> = own.iter().map(|at| self.call(calls, *at, start, span, gaps.get(id_of(&calls[*at])), fell, c, cx)).collect();
                let title = (many || !of.is_empty()).then(|| {
                    let name = if of.is_empty() { "This thread".to_string() } else { names.get(of).cloned().unwrap_or(format!("Subagent {nth}")) };
                    row().px(px(12.)).pt(px(8.)).pb(px(2.)).gap(px(6.)).text_size(px(11.5)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(if of.is_empty() { div().size(px(6.)).rounded_full().bg(chart(1, c)).into_any_element() } else { icon(i!("bot"), 12., chart(3, c)).into_any_element() }).child(div().min_w_0().truncate().child(name)).child(div().flex_shrink_0().font_weight(FontWeight::NORMAL).child(format!("\u{b7} {}", ui::plural(own.len(), "call"))))
                });
                col().children(title).child(col().when(!of.is_empty(), |d| d.ml(px(12.)).border_l_1().border_color(chart(3, c).opacity(0.4))).child(press::rows(SharedString::from(format!("calls-{which}-{nth}")), lines))).into_any_element()
            }).collect()
        } else {
            Vec::new()
        };
        let body = ui::fold(SharedString::from(format!("turn-body-{which}")), open, window, cx, |_, _| col().pb(px(6.)).children(rows).into_any_element());
        ui::card(c).w_full().child(head).children(body).into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn call(&self, calls: &[Value], at: usize, start: i64, span: i64, gap: Option<&Gap>, fell: &HashMap<String, i64>, c: &Colors, cx: &Context<Self>) -> press::Entry {
        let call = &calls[at];
        let id = id_of(call).to_string();
        let (bill, share, open) = (Bill::of(call), cached(call), self.open.as_ref() == Some(&id));
        let whole = span.max(1) as f32;
        let part = |ms: i64| ms as f32 / whole;
        let (wait, write) = (n(&call["timing"]["ttftMs"]), n(&call["timing"]["decodeMs"]));
        let timed = wait + write > 0;
        let wide = part(if timed { wait + write } else { n(&call["ms"]) }).clamp(0.012, 1.);
        let from = part(n(&call["at"]) - start).clamp(0., 1. - wide);
        let fall = div().relative().w_full().h(px(7.)).rounded_full().bg(c.lift).child(
            row().absolute().top_0().bottom_0().left(relative(from)).w(relative(wide)).rounded_full().overflow_hidden().map(|d| {
                if timed { d.child(div().h_full().w(relative(wait as f32 / (wait + write) as f32)).bg(chart(0, c).opacity(0.45))).child(div().h_full().flex_1().bg(if lane(call).is_empty() { chart(1, c) } else { chart(3, c) })) } else { d.bg(c.muted_fg.opacity(0.4)) }
            }),
        );
        let pause = gap.filter(|g| g.ms >= PAUSE).map(|g| {
            row().px(px(12.)).py(px(3.)).gap(px(7.)).text_size(px(11.)).text_color(c.muted_fg).child(div().w(px(14.)).h(px(1.)).bg(c.border)).child(format!("+{}", ui::elapsed(g.ms))).child(div().min_w_0().truncate().child(g.why.first().map(|w| w.0.clone()).unwrap_or("No cause recorded".into()))).child(div().flex_1().min_w(px(14.)).h(px(1.)).bg(c.border))
        });
        let was = fell.contains_key(&id);
        let who = match call["who"].as_str() { Some(who @ ("title" | "compaction")) => Some(who.to_string()), _ => None };
        let turned = id.clone();
        let detail = open.then(|| ui::enter(SharedString::from(format!("call-open-{id}")), 220, self.detail(calls, at, gap, c).relative()));
        press::row_in(
            id.clone(),
            col()
                .id(SharedString::from(format!("call-{id}")))
                .role(gpui_kit::Role::Button)
                .aria_expanded(open)
                .px(px(12.))
                .py(px(7.))
                .gap(px(6.))
                .cursor_pointer()
                .when(open, |d| d.bg(c.hover))
                .hover(|s| s.bg(c.hover))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.open = if this.open.as_ref() == Some(&turned) { None } else { Some(turned.clone()) };
                    cx.notify();
                }))
                .child(
                    row()
                        .gap(px(8.))
                        .text_size(px(12.))
                        .child(div().flex_shrink_0().w(px(18.)).text_color(c.muted_fg).child(n(&call["step"]).to_string()))
                        .children(who.map(|w| div().px(px(5.)).rounded(px(5.)).bg(c.lift).text_size(px(10.5)).text_color(c.muted_fg).child(w)))
                        .child(div().flex_1().min_w_0().child(if call["called"].as_array().is_some_and(|l| !l.is_empty()) { Self::asked(call, 2, c) } else { div().truncate().font_family(MONO).text_size(px(11.)).text_color(c.muted_fg).child(call["finishReason"].as_str().unwrap_or("answer").to_string()) }))
                        .child(div().flex_shrink_0().child(ui::tokens(bill.prompt())))
                        .child(row().flex_shrink_0().w(px(42.)).justify_end().gap(px(4.)).when(was, |d| d.child(div().size(px(5.)).rounded_full().bg(c.destructive))).map(|d| match share { Some(p) => d.text_color(cache_tone(p, c)).child(format!("{p}%")), None => d.text_color(c.muted_fg).child("\u{2013}") })),
                )
                .child(fall),
            move |line| col().children(pause).child(line).children(detail).into_any_element(),
        )
    }

    fn timeline(&mut self, calls: &[Value], items: &[Item], turns: &[String], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let (gaps, fell) = (gaps(calls, items), drops(calls));
        let names: HashMap<String, String> = items.iter().filter_map(|i| if let Kind::Subagent(s) = &i.kind { Some((s.session_id.clone(), crate::composer::activity::errand(s))) } else { None }).collect();
        let mut by: Vec<(String, Vec<usize>)> = Vec::new();
        for (at, call) in calls.iter().enumerate() {
            let turn = call["turnId"].as_str().unwrap_or_default();
            match by.iter_mut().find(|t| t.0 == turn) { Some(t) => t.1.push(at), None => by.push((turn.into(), vec![at])) }
        }
        let count = by.len();
        let mut seen = 0;
        let mut named: Vec<(String, Vec<usize>, String)> = by.into_iter().map(|(turn, own)| {
            seen += 1;
            let name = if turn.is_empty() { "Outside a turn".to_string() } else { format!("Turn {}", turns.iter().position(|t| *t == turn).map_or(seen, |at| at + 1)) };
            (turn, own, name)
        }).collect();
        named.reverse();
        if let Some(at) = self.open.as_ref().and_then(|o| named.iter().position(|(_, own, _)| own.iter().any(|n| id_of(&calls[*n]) == o))) {
            self.shown = self.shown.max(at + 1);
        }
        let blocks: Vec<AnyElement> = named.into_iter().take(self.shown).enumerate().map(|(nth, (turn, own, name))| self.turn(name, if turn.is_empty() { "none" } else { &turn }, &own, calls, &gaps, &fell, &names, nth < 2, c, window, cx)).collect();
        let named = |label: &'static str, tone: Hsla| row().gap(px(5.)).child(div().w(px(12.)).h(px(6.)).rounded_full().bg(tone)).child(label);
        col()
            .gap(px(8.))
            .children(blocks)
            .when(count > self.shown, |d| {
                d.child(ui::button("older-turns", format!("Show {} older", ui::plural((count - self.shown).min(SHOWN), "turn"))).look(ui::Look::Secondary).on_click(cx.listener(|this, _, _, cx| {
                    this.shown += SHOWN;
                    cx.notify();
                })))
            })
            .child(row().flex_wrap().px(px(4.)).gap(px(12.)).text_size(px(11.)).text_color(c.muted_fg).child(named("waiting for the first token", chart(0, c).opacity(0.45))).child(named("writing", chart(1, c))).child(named("a subagent writing", chart(3, c))))
            .into_any_element()
    }

    fn prompt(&self, calls: &[Value], c: &Colors) -> AnyElement {
        let split: Vec<&Value> = calls.iter().filter(|x| x["prompt"].is_object()).collect();
        let mut sum = serde_json::Map::new();
        for part in PARTS.iter().map(|p| p.0).chain(["unknown"]) {
            let seen: Vec<i64> = split.iter().filter(|x| !x["prompt"][part].is_null()).map(|x| n(&x["prompt"][part])).collect();
            sum.insert(part.into(), if seen.is_empty() { Value::Null } else { seen.iter().sum::<i64>().into() });
        }
        let whole = Bill::sum(split.iter().copied()).prompt();
        let groups = tools(calls);
        let weighed: Vec<(String, i64)> = groups.iter().map(|(server, list)| (server.as_deref().map_or("Built-in tools".into(), |s| crate::tools::capital(&crate::tools::words(s))), list.iter().map(|t| t.1.weight()).sum())).filter(|g: &(String, i64)| g.1 > 0).collect();
        let mut called: Vec<(String, i64)> = groups.iter().flat_map(|g| &g.1).filter(|t| t.1.called > 0).map(|(name, t)| (tool_name(name), t.called as i64)).collect();
        called.sort_by_key(|t| -t.1);
        let times: i64 = called.iter().map(|t| t.1).sum();
        let sections = calls.iter().rposition(|x| x["prompt"].is_object()).and_then(|at| Some(anchored(&prefix(calls, at)?["system"], &calls[at]["prompt"]["system"]))).unwrap_or_default();
        if split.is_empty() && called.is_empty() {
            return ui::empty(i!("gauge"), "No prompt split", "This agent's calls carry their bill and nothing about what was in them.", c).into_any_element();
        }
        col()
            .gap(px(12.))
            .when(!split.is_empty(), |d| d.child(block("Where the prompt went", "Summed over every call, counted here and fitted to the bill", None, c, Self::parts(&Value::Object(sum), whole, 12., c))))
            .when(!weighed.is_empty(), |d| d.child(block("Tools and MCP servers", "Definitions, calls and results in the newest prompt", None, c, ranks(weighed, chart(2, c), 8, about, c))))
            .when(!called.is_empty(), |d| d.child(block("Most called", "", Some(div().text_size(px(12.)).text_color(c.muted_fg).child(ui::plural(times as usize, "call")).into_any_element()), c, ranks(called, c.foreground, 8, |n| format!("\u{d7}{n}"), c))))
            .when(!sections.is_empty(), |d| d.child(block("System prompt", "Its largest sections, in the newest call", None, c, ranks(sections, chart(0, c), 8, about, c))))
            .into_any_element()
    }

    fn tools(&self, calls: &[Value], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let groups = tools(calls);
        let newest = calls.last().map_or(0, |x| Bill::of(x).prompt());
        let sum = |f: fn(&ToolUse) -> i64| groups.iter().flat_map(|g| &g.1).map(|t| f(&t.1)).sum::<i64>();
        let figures = [("MCP servers", groups.iter().filter(|g| g.0.is_some()).count().to_string(), ""), ("Definitions", about(sum(|t| t.schema)), "every call"), ("Calls and results", about(sum(|t| t.args + t.results)), "in the history")];
        let this = cx.entity().downgrade();
        let used = self.used;
        let cards: Vec<AnyElement> = groups
            .into_iter()
            .map(|(server, list)| (server, list.into_iter().filter(|t| !used || t.1.called > 0 || t.1.args + t.1.results > 0).collect::<Vec<_>>()))
            .filter(|g| !g.1.is_empty())
            .enumerate()
            .map(|(nth, (server, list))| {
                let id = server.clone().unwrap_or("built-in".into());
                let open = (nth == 0) != self.servers.contains(&id);
                let weight: i64 = list.iter().map(|t| t.1.weight()).sum();
                let called: usize = list.iter().map(|t| t.1.called).sum();
                let name = server.as_deref().map_or("Built-in tools".to_string(), |s| crate::tools::capital(&crate::tools::words(s)));
                let press = id.clone();
                let head = press::stop(row().id(SharedString::from(format!("server-{id}"))), c)
                    .role(gpui_kit::Role::Button)
                    .aria_expanded(open)
                    .px(px(12.))
                    .py(px(10.))
                    .gap(px(10.))
                    .cursor_pointer()
                    .hover(|s| s.bg(c.hover))
                    .child(icon(if open { i!("chevron-down") } else { i!("chevron-right") }, 14., c.muted_fg))
                    .child(icon(if server.is_some() { i!("plug") } else { i!("wrench") }, 15., c.muted_fg))
                    .child(col().flex_1().min_w_0().child(div().truncate().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(name)).child(div().text_size(px(12.)).text_color(c.muted_fg).child(format!("{}{}", ui::plural(list.len(), "tool"), if called > 0 { format!(" \u{b7} called {called}\u{d7}") } else { String::new() }))))
                    .child(col().flex_shrink_0().items_end().child(div().text_size(px(13.)).child(about(weight))).child(div().text_size(px(11.5)).text_color(c.muted_fg).child(format!("{} of the prompt", share(weight, newest)))))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !this.servers.remove(&press) {
                            this.servers.insert(press.clone());
                        }
                        cx.notify();
                    }));
                let cell = |text: String, quiet: bool| div().flex_shrink_0().w(px(56.)).text_right().when(quiet, |d| d.text_color(c.muted_fg)).child(text);
                let size = |v: i64| if v > 0 { cell(about(v), false) } else { cell("\u{2013}".into(), true) };
                let body = ui::fold(SharedString::from(format!("server-body-{id}")), open, window, cx, |_, _| {
                    col()
                        .px(px(12.))
                        .pb(px(10.))
                        .gap(px(6.))
                        .text_size(px(12.))
                        .child(row().text_size(px(11.)).text_color(c.muted_fg).child(div().flex_1().child("Tool")).child(cell("Called".into(), true)).child(cell("Defined".into(), true)).child(cell("Calls".into(), true)).child(cell("Results".into(), true)))
                        .children(list.into_iter().map(|(name, t)| {
                            let own = mcp(&name).map_or(name.clone(), |(_, tool)| crate::tools::words(tool));
                            row().child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(px(11.5)).child(own)).child(if t.called > 0 { cell(format!("\u{d7}{}", t.called), false) } else { cell("\u{2013}".into(), true) }).child(size(t.schema)).child(size(t.args)).child(size(t.results))
                        }))
                        .into_any_element()
                });
                ui::card(c).w_full().child(head).children(body).into_any_element()
            })
            .collect();
        col()
            .gap(px(10.))
            .child(row().gap(px(8.)).children(figures.into_iter().map(|(label, value, hint)| col().flex_1().min_w_0().px(px(10.)).py(px(8.)).rounded(px(12.)).bg(c.well).child(div().truncate().text_size(px(11.5)).text_color(c.muted_fg).child(label)).child(div().truncate().text_size(px(16.)).font_weight(FontWeight::SEMIBOLD).child(value)).when(!hint.is_empty(), |d| d.child(div().truncate().text_size(px(11.)).text_color(c.muted_fg).child(hint))))))
            .child(row().child(div().flex_1().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child("By server")).child(ui::segmented("tools-used", ["All", "Used"], used as usize, move |n, _, cx| {
                let _ = this.update(cx, |this, cx| {
                    this.used = n == 1;
                    cx.notify();
                });
            })))
            .children(cards)
            .into_any_element()
    }
}

/// The bill, the chart and the turns, before a call is known.
fn shape(c: &Colors) -> Div {
    let bar = |n: usize, w: f32, h: f32| ui::skeleton(("bill-coming", n), w, h, c);
    let sum = row().items_start().gap(px(12.)).child(col().flex_1().min_w_0().gap(px(9.)).child(bar(0, 150., 24.)).child(bar(1, 104., 11.))).child(div().flex_shrink_0().child(bar(2, 48., 48.)));
    let figures = row().w_full().rounded(px(10.)).bg(c.well).py(px(10.)).children((0..4usize).map(|n| col().flex_1().min_w_0().px(px(10.)).gap(px(8.)).child(bar(3 + n * 2, 42., 9.)).child(bar(4 + n * 2, 58., 12.))));
    col()
        .w_full()
        .gap(px(12.))
        .child(block("This thread", "", None, c, col().gap(px(12.)).child(sum).child(figures).child(bar(11, coming::WIDE, 10.))))
        .child(block("Every call", "The prompt each one sent, by cache. Click one to open it.", None, c, coming::chart("call-coming", 28, 96., c)))
        .child(ui::rows(c, coming::rows("turn-coming", 4, px(42.), c)))
}

impl Render for Trace {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let path = format!("/api/sessions/{}/calls?limit=200", self.id);
        let kept = fetch(&path, cx);
        let (own, items, turns) = self.calls(cx);
        let mut calls: Vec<Value> = kept.as_ref().and_then(|v| v["calls"].as_array().cloned()).unwrap_or_default();
        let known: HashSet<String> = calls.iter().map(|x| id_of(x).to_string()).collect();
        calls.extend(own.into_iter().filter(|x| !known.contains(id_of(x))));
        calls.sort_by_key(|x| n(&x["at"]));
        let title = store(cx).read(cx).session(&self.id).map_or("This thread".to_string(), |s| s.title.clone());
        let body = if calls.is_empty() {
            match kept {
                None => waiting(&path, shape(&c), &c, cx),
                Some(_) => ui::empty(i!("gauge"), "No model calls yet", "Each request to the model shows up here with what it cost.", &c).into_any_element(),
            }
        } else {
            let bill = Bill::sum(&calls);
            let share = cached_all(&calls);
            let spent: i64 = calls.iter().map(|x| n(&x["ms"])).sum();
            let cost: f64 = calls.iter().filter_map(|x| x["costUsd"].as_f64()).sum();
            let turned = calls.iter().filter_map(|x| x["turnId"].as_str()).collect::<HashSet<_>>().len();
            let door = calls.last().and_then(|x| x["source"].as_str()).unwrap_or_default().to_string();
            let mut figures = vec![("Prompt", ui::tokens(bill.prompt())), ("Output", ui::tokens(bill.out))];
            if spent > 0 { figures.push(("Model time", ui::elapsed(spent))) }
            if cost > 0. { figures.push(("Cost", money(cost))) }
            let hero = row().gap(px(12.)).child(
                col().flex_1().min_w_0()
                    .child(row().items_end().gap(px(6.)).child(div().text_size(px(25.)).line_height(px(32.)).font_weight(FontWeight::SEMIBOLD).child(ui::tokens(bill.prompt() + bill.out))).child(div().pb(px(4.)).text_size(px(12.)).text_color(c.muted_fg).child("tokens billed")))
                    .child(div().text_size(px(12.)).text_color(c.muted_fg).child(format!("{}{}", ui::plural(calls.len(), "call"), if turned > 0 { format!(" \u{b7} {}", ui::plural(turned, "turn")) } else { String::new() }))),
            ).children(share.map(|p| {
                let tone = cache_tone(p, &c);
                col().flex_shrink_0().items_center().gap(px(2.)).child(div().relative().size(px(48.)).child(ring(p, 48., tone, &c)).child(row().absolute().inset_0().justify_center().text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).text_color(tone).child(format!("{p}%")))).child(div().text_size(px(10.5)).text_color(c.muted_fg).child("cached"))
            }));
            let fell = drops(&calls);
            let count = tools(&calls).iter().map(|g| g.1.len()).sum::<usize>();
            let views: Vec<(View, &'static str)> = [(View::Timeline, "Timeline"), (View::Prompt, "Prompt")].into_iter().chain((count > 0).then_some((View::Tools, "Tools"))).collect();
            let on = views.iter().position(|v| v.0 == self.view).unwrap_or(0);
            let this = cx.entity().downgrade();
            let order: Vec<View> = views.iter().map(|v| v.0).collect();
            let picker = ui::segmented("trace-view", views.iter().map(|v| v.1), on, move |n, _, cx| {
                let _ = this.update(cx, |this, cx| {
                    this.view = order[n];
                    cx.notify();
                });
            }).fill();
            let chart = self.chart(&calls, &fell, &c, cx);
            let view = match self.view {
                View::Timeline => self.timeline(&calls, &items, &turns, &c, window, cx),
                View::Prompt => self.prompt(&calls, &c),
                View::Tools => self.tools(&calls, &c, window, cx),
            };
            let via = (!door.is_empty()).then(|| row().gap(px(4.)).text_size(px(12.)).text_color(c.muted_fg).child(icon(i!("cpu"), 13., c.muted_fg)).child(format!("via {door}")).into_any_element());
            col()
                .w_full()
                .gap(px(12.))
                .child(block("This thread", "", via, &c, col().gap(px(12.)).child(hero).child(facts(figures, &c)).child(Self::bill(&bill, &c))))
                .child(block("Every call", "The prompt each one sent, by cache. Click one to open it.", None, &c, chart))
                .child(picker)
                .child(view)
                .into_any_element()
        };
        if !self.beside {
            return ui::page("calls", i!("gauge"), "Model calls", title, &c, body).into_any_element();
        }
        div().id("trace").size_full().overflow_y_scroll().track_scroll(&self.scroll).p(px(12.)).pb(px(24.)).child(body).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    fn call(id: &str, at: i64, ms: i64, fresh: i64, read: i64) -> Value {
        json!({"callId": id, "at": at, "ms": ms, "who": "turn", "turnId": "t", "billed": {"inputTokens": fresh, "cachedReadTokens": read, "outputTokens": 10}})
    }

    #[test]
    fn a_cache_that_falls_is_marked_against_its_own_conversation() {
        let mut child = call("c", 20, 5, 2_000, 0);
        child["childId"] = json!("kid");
        let calls = [call("a", 0, 10, 100, 1_900), child, call("b", 30, 10, 1_900, 100)];
        assert_eq!(drops(&calls), HashMap::from([("b".to_string(), 95)]));
    }

    #[test]
    fn a_pause_is_split_between_what_filled_it() {
        let tool = |id: &str, from: i64, to: i64, waited: i64| {
            let mut item = Item::new(id, Kind::Tool(crate::fold::Held::new(crate::fold::Tool { name: Some("bash".into()), title: "Run it".into(), status: "completed".into(), waited_ms: waited, ..Default::default() })));
            (item.at, item.ended_at) = (Some(from), Some(to));
            item
        };
        let calls = [call("a", 0, 1_000, 1, 1), call("b", 9_000, 1_000, 1, 1)];
        // The two run beside each other for a second, and that second is counted once.
        let gap = &gaps(&calls, &[tool("x", 1_000, 4_000, 1_000), tool("y", 3_000, 5_000, 0)])["b"];
        assert_eq!(gap.ms, 8_000);
        assert_eq!(gap.why, [("No cause recorded".to_string(), 4_000), ("Ran bash".into(), 3_000), ("Waited for your answer on Run it".into(), 1_000)]);
    }

    #[test]
    fn a_tool_is_filed_under_its_server_with_what_it_weighs() {
        let mut last = call("b", 10, 1, 1_000, 0);
        last["called"] = json!(["bash", "mcp__web-search__web_search", "bash"]);
        last["toolUse"] = json!([{"name": "bash", "calls": 2, "args": 20, "results": 300}]);
        last["prompt"] = json!({"system": 100, "tools": 200, "mcp": 100, "user": 50, "assistant": 0, "results": 300, "unknown": 0});
        last["items"] = json!({"system": [], "tools": [{"name": "bash", "tokens": 1}, {"name": "read", "tokens": 1}], "mcp": [{"name": "mcp__web-search__web_search", "tokens": 7}]});
        let groups = tools(&[last]);
        assert_eq!(groups[0].0, None);
        assert_eq!(groups[0].1[0], ("bash".to_string(), ToolUse { called: 2, args: 20, results: 300, schema: 100 }));
        assert_eq!((groups[1].0.as_deref(), groups[1].1[0].1.schema), (Some("web-search"), 100));
        assert_eq!(tool_name("mcp__web-search__web_search"), "Web Search \u{b7} Web Search");
    }
}
