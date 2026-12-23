//! What a card is and how big it is, worked out before anything is drawn: the layout, the lines and
//! the minimap all read these numbers. Everything is in flow units, one of which is a pixel at 100%.

use super::{
    model::{self, down, interrupt_card, list, node, nodes, spot, text, trigger_card, trigger_target},
    readable::{self, label, plain, re},
};
use crate::{i, ui::Glyph};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    rc::Rc,
};

pub type Pt = (f32, f32);

pub const NODE_W: f32 = 232.;
pub const HEAD_PAD: f32 = 10.;
pub const PILL_H: f32 = 18.;
pub const PILL_GAP: f32 = 6.;
pub const TITLE_LINE: f32 = 17.;
pub const SUMMARY_LINE: f32 = 14.;
pub const SUMMARY_GAP: f32 = 2.;
/// A summary or a description longer than this ends in a "See more" line.
pub const MAX_LINES: usize = 3;
/// Where the handles at the sides sit: the middle of the title's first line.
pub const ANCHOR_Y: f32 = HEAD_PAD + PILL_H + PILL_GAP + TITLE_LINE / 2.;
pub const HEADER_H: f32 = HEAD_PAD * 2. + PILL_H + PILL_GAP + TITLE_LINE + SUMMARY_GAP + SUMMARY_LINE;
pub const DESC_LINE: f32 = 15.;
pub const DESC_PAD: f32 = 8.;
pub const FACTS_H: f32 = 26.;
pub const RULE_ROW: f32 = 16.;
pub const RULES_PAD: f32 = 5.;
pub const RULES_MAX: usize = 8;
pub const TEXT_W: f32 = NODE_W - 26.;
pub const BORDER: f32 = 1.;
pub const HANDLE: f32 = 9.;
pub const TRIGGER_H: f32 = HEADER_H + 2.;
pub const EVENT_W: f32 = 288.;
pub const EVENT_TEXT_W: f32 = EVENT_W - 26.;
pub const EVENT_STEP_TEXT_W: f32 = EVENT_W - 49.;
const EVENT_LINE: f32 = 14.;
pub const EVENT_STEPS_PAD: f32 = 8.;

// ---- how wide words are ----

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Face {
    Desc,
    Prose,
    Title,
    Mono,
}

impl Face {
    /// Size, weight and whether it is the fixed-width one.
    pub fn font(self) -> (f32, f32, bool) {
        match self {
            Face::Desc => (11.5, 400., false),
            Face::Prose => (10.5, 400., false),
            Face::Title => (13., 600., false),
            Face::Mono => (10.5, 400., true),
        }
    }
}

type Measure = Rc<dyn Fn(&str, Face) -> f32>;

thread_local! {
    static MEASURE: RefCell<Option<Measure>> = const { RefCell::new(None) };
    static LINES: RefCell<HashMap<(Face, u32, String), usize>> = Default::default();
}

/// Measure with the window's own fonts from here on. Without it a width is an estimate.
pub fn measure_with(f: impl Fn(&str, Face) -> f32 + 'static) {
    if MEASURE.with_borrow(Option::is_none) {
        MEASURE.set(Some(Rc::new(f)));
        LINES.with_borrow_mut(HashMap::clear);
    }
}

fn width(s: &str, face: Face) -> f32 {
    if let Some(measure) = MEASURE.with_borrow(Clone::clone) {
        return measure(s, face);
    }
    let (px, _, mono) = face.font();
    s.encode_utf16().count() as f32 * px * if mono { 0.62 } else { 0.55 }
}

/// How many lines a text takes at a width, word by word; a word longer than a line breaks anywhere.
pub fn lines(source: &str, face: Face, room: f32) -> usize {
    let s = source.split_whitespace().collect::<Vec<_>>().join(" ");
    if s.is_empty() {
        return 0;
    }
    let key = (face, room.to_bits(), s);
    if let Some(n) = LINES.with_borrow(|l| l.get(&key).copied()) {
        return n;
    }
    let (mut n, mut used, space) = (1usize, 0f32, width(" ", face));
    for word in key.2.split(' ') {
        let w = width(word, face);
        let next = if used > 0. { used + space + w } else { w };
        if next <= room {
            used = next;
            continue;
        }
        if used > 0. {
            n += 1;
            used = w.min(room);
        }
        if w > room {
            n += (w / room).ceil() as usize - 1;
            used = w % room;
        }
    }
    LINES.with_borrow_mut(|l| {
        if l.len() > 4_000 {
            l.clear();
        }
        l.insert(key, n)
    });
    n
}

/// The lines themselves, broken where `lines` counts them. Past `most` the last one says so and the
/// second answer is true.
pub fn broken(source: &str, face: Face, room: f32, most: usize) -> (Vec<String>, bool) {
    let mut out: Vec<String> = Vec::new();
    let mut line = String::new();
    let (mut used, space) = (0f32, width(" ", face));
    for word in source.split_whitespace() {
        let w = width(word, face);
        if used > 0. && used + space + w <= room {
            line = line + " " + word;
            used += space + w;
            continue;
        }
        if used > 0. {
            out.push(std::mem::take(&mut line));
            used = 0.;
        }
        if w <= room {
            (line, used) = (word.into(), w);
            continue;
        }
        for ch in word.chars() {
            let w = width(ch.encode_utf8(&mut [0; 4]), face);
            if used + w > room {
                out.push(std::mem::take(&mut line));
                used = 0.;
            }
            line.push(ch);
            used += w;
        }
    }
    if !line.is_empty() {
        out.push(line);
    }
    if out.len() <= most {
        return (out, false);
    }
    out.truncate(most);
    if let Some(last) = out.last_mut() {
        last.push('\u{2026}');
        while width(last, face) > room && last.chars().count() > 1 {
            last.pop();
            last.pop();
            last.push('\u{2026}');
        }
    }
    (out, true)
}

fn shown(lines: usize) -> f32 {
    if lines > MAX_LINES { MAX_LINES as f32 + 1. } else { lines as f32 }
}

fn block(lines: usize) -> f32 {
    if lines == 0 { 0. } else { shown(lines) * DESC_LINE + DESC_PAD }
}

pub fn head_height(title: &str, summary: &str, room: f32, prose: bool) -> f32 {
    let t = lines(title, Face::Title, room).max(1) as f32;
    let s = shown(lines(summary, if prose { Face::Prose } else { Face::Mono }, room));
    HEAD_PAD * 2. + PILL_H + PILL_GAP + t * TITLE_LINE + if s > 0. { SUMMARY_GAP + s * SUMMARY_LINE } else { 0. }
}

// ---- steps ----

pub fn name_of(n: &Value, info: Option<&Value>) -> String {
    let own = text(n, "name");
    if own.is_empty() { kind_of(n, info) } else { own.into() }
}

/// What kind of step it is, as the picker calls it.
pub fn kind_of(n: &Value, info: Option<&Value>) -> String {
    info.and_then(|i| i["label"].as_str()).unwrap_or(text(n, "type")).into()
}

re!(FIELD, r"\{\{\s*([\w.]+)\s*\}\}");

/// The type's own template filled from the settings: what is shown when no sentence can be made.
pub fn raw_summary(n: &Value, info: Option<&Value>) -> Option<String> {
    fn read(v: &Value, path: &[&str]) -> Value {
        match (path, v) {
            ([], _) => v.clone(),
            (_, Value::Array(items)) => items.iter().map(|i| read(i, path)).collect(),
            ([first, rest @ ..], _) => read(&v[*first], rest),
        }
    }
    fn show(v: &Value) -> String {
        match v {
            Value::Array(items) => items.iter().map(show).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", "),
            other => plain(other),
        }
    }
    let template = info?["ui"]["summary"].as_str().filter(|s| !s.is_empty())?;
    let mut any = false;
    let said = FIELD.replace_all(template, |m: &regex::Captures| {
        let value = read(&n["config"], &m[1].split('.').collect::<Vec<_>>());
        let part = if value.is_string() { label(info, &m[1], &value) } else { show(&value) };
        any |= !part.is_empty();
        part
    });
    any.then(|| said.trim().to_string())
}

pub fn summary(n: &Value, info: Option<&Value>) -> Option<String> {
    readable::step(n, info).or_else(|| raw_summary(n, info))
}

#[derive(Clone, Debug, PartialEq)]
pub struct Port {
    pub id: String,
    pub label: Option<String>,
    pub error: bool,
}

impl Port {
    fn new(id: &str, label: Option<&str>) -> Self {
        Self { id: id.into(), label: label.map(str::to_string), error: id == "error" }
    }
    fn of(v: &Value) -> Self {
        Self { error: v["kind"] == "error" || v["id"] == "error", ..Self::new(text(v, "id"), v["label"].as_str()) }
    }
    pub fn name(&self) -> String {
        self.label.as_ref().unwrap_or(&self.id).replace('_', " ")
    }
}

/// The ways out of a step: its type's, or worked out from its settings by the type's rule.
pub fn ports(n: &Value, info: Option<&Value>) -> Vec<Port> {
    let Some(info) = info else { return vec![Port::new("out", None)] };
    let mut out = if info["ports"] == "dynamic" { dynamic(&n["config"], &info["ui"]["ports"]) } else { list(info, "ports").iter().map(Port::of).collect() };
    if n["onError"] == "continue" && !out.iter().any(|p| p.id == "error") {
        out.push(Port::new("error", Some("error")));
    }
    out
}

fn dynamic(config: &Value, rule: &Value) -> Vec<Port> {
    if !rule.is_object() {
        return vec![Port::new("out", None)];
    }
    let mut out: Vec<Port> = Vec::new();
    for item in list(config, text(rule, "from")) {
        let port = match item {
            Value::String(s) => Port::new(s, Some(s)),
            o => {
                let id = text(o, rule["idKey"].as_str().unwrap_or("id"));
                let label = rule["labelKey"].as_str().and_then(|k| o[k].as_str()).unwrap_or(id);
                Port::new(id, Some(label))
            }
        };
        // Several rows may lead to one port, which is drawn once.
        if !port.id.is_empty() && !out.iter().any(|p| p.id == port.id) {
            out.push(port);
        }
    }
    let held = rule["fallbackUnless"].as_str().is_some_and(|k| config[k].as_object().is_some_and(|o| !o.is_empty()) || config[k].as_array().is_some_and(|o| !o.is_empty()));
    if out.is_empty() && !held {
        let by = &rule["fallbackBy"];
        let chosen = by["values"].get(plain(&config[text(by, "key")]));
        out = chosen.or(rule.get("fallback")).and_then(Value::as_array).into_iter().flatten().map(Port::of).collect();
    }
    for p in list(rule, "append").iter().map(Port::of) {
        if !out.iter().any(|q| q.id == p.id) {
            out.push(p);
        }
    }
    out
}

/// One plain way out, which has no name worth drawing.
pub fn single(ports: &[Port]) -> bool {
    matches!(ports, [p] if p.id == "out")
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum FactTone {
    Write,
    Warn,
    Muted,
}

/// What a step touches and how it fails.
pub fn facts(n: &Value, info: Option<&Value>) -> Vec<(String, FactTone)> {
    let mut out = Vec::new();
    let effects = info.map_or("", |i| text(i, "effects"));
    if effects == "write" || n["config"]["sideEffect"] == true {
        out.push(("writes".into(), FactTone::Write));
    } else if effects == "read" {
        out.push(("reads".into(), FactTone::Muted));
    }
    if n["retry"]["max"].as_f64().is_some_and(|m| m > 0.) {
        out.push((format!("retry x{}", n["retry"]["max"]), FactTone::Muted));
    }
    if n["onError"] == "continue" {
        out.push(("continues on error".into(), FactTone::Warn));
    }
    if n["config"]["timeoutMinutes"].is_number() {
        out.push((format!("{}m timeout", n["config"]["timeoutMinutes"]), FactTone::Muted));
    }
    out
}

/// The rows a decision draws on its card, name and port, and how many more there are.
pub fn rule_rows(n: &Value) -> (Vec<(String, String)>, usize) {
    if n["type"] != "decision" {
        return Default::default();
    }
    let cells = |when: &Value| {
        let cell = |v: &Value| match v {
            Value::Array(a) => a.iter().map(model::said).collect::<Vec<_>>().join("/"),
            Value::Null => "null".into(),
            other => plain(other),
        };
        let any = |v: &Value| v.as_str().is_some_and(|s| matches!(s.trim(), "" | "*" | "-"));
        when.as_object().into_iter().flatten().filter(|(_, v)| !any(v)).map(|(k, v)| format!("{k} {}", cell(v))).collect::<Vec<_>>().join(", ")
    };
    let mut rows: Vec<(String, String)> = list(&n["config"], "rules")
        .iter()
        .filter(|r| r.is_object())
        .enumerate()
        .map(|(i, r)| {
            let own = text(r, "label").trim();
            let name = if own.is_empty() { Some(cells(&r["when"])).filter(|c| !c.is_empty()).unwrap_or_else(|| format!("Row {}", i + 1)) } else { own.into() };
            (name, text(r, "port").to_string())
        })
        .collect();
    let more = if rows.len() > RULES_MAX { rows.len() + 1 - RULES_MAX } else { 0 };
    rows.truncate(if more > 0 { RULES_MAX - 1 } else { RULES_MAX });
    (rows, more)
}

pub fn rules_height(n: &Value) -> f32 {
    let (rows, more) = rule_rows(n);
    let count = rows.len() + (more > 0) as usize;
    if count == 0 { 0. } else { 1. + RULES_PAD * 2. + count as f32 * RULE_ROW }
}

pub fn step_head(n: &Value, info: Option<&Value>) -> f32 {
    let said = summary(n, info).unwrap_or_else(|| kind_of(n, info));
    head_height(&name_of(n, info), &said, TEXT_W, readable::step(n, info).is_some())
}

/// Everything between a card's header and its ways out.
pub fn body_height(n: &Value, info: Option<&Value>) -> f32 {
    if n["type"] == "note" {
        return 0.;
    }
    block(lines(text(n, "notes"), Face::Desc, TEXT_W)) + rules_height(n) + if facts(n, info).is_empty() { 0. } else { FACTS_H }
}

pub fn node_height(n: &Value, info: Option<&Value>, down: bool) -> f32 {
    if n["type"] == "note" {
        return 72.;
    }
    let ports = ports(n, info);
    let top = step_head(n, info) + body_height(n, info) + 2.;
    if single(&ports) || ports.is_empty() { top } else { top + strip_height(ports.len(), down) }
}

// ---- the strip of branches at a card's foot ----

const STRIP_X: f32 = 6.;
const STRIP_Y: f32 = 4.;
const STRIP_GAP: f32 = 4.;
const BRANCH_H: f32 = 20.;
const BRANCH_ROW: f32 = 19.;
/// How far a branch's handle is outside the card.
const HANDLE_OUT: f32 = 5.;

pub fn strip_height(count: usize, down: bool) -> f32 {
    STRIP_Y * 2. + if down { BRANCH_H } else { count as f32 * BRANCH_ROW }
}

/// Each branch's place in the strip: left, top, width, height.
pub fn slots(count: usize, down: bool) -> Vec<[f32; 4]> {
    let inner = NODE_W - BORDER * 2. - STRIP_X * 2.;
    let n = count as f32;
    let wide = (inner - STRIP_GAP * (n - 1.)) / n;
    (0..count).map(|i| i as f32).map(|i| if down { [STRIP_X + (wide + STRIP_GAP) * i, STRIP_Y, wide, BRANCH_H] } else { [STRIP_X, STRIP_Y + BRANCH_ROW * i, inner, BRANCH_ROW] }).collect()
}

/// Where lines meet a card, from its top left: the way in, and each way out.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Anchors {
    pub input: Pt,
    pub outputs: Vec<(String, Pt)>,
}

impl Anchors {
    pub fn out(&self, port: &str) -> Option<Pt> {
        self.outputs.iter().find(|(id, _)| id == port).map(|(_, p)| *p)
    }
}

pub fn anchors(n: &Value, info: Option<&Value>, down: bool) -> Anchors {
    let ports = ports(n, info);
    let height = node_height(n, info, down);
    let r = HANDLE / 2.;
    let out = |x: f32, y: f32| vec![("out".to_string(), (x, y))];
    let outputs = if single(&ports) {
        if down { out(NODE_W / 2., height - BORDER + r) } else { out(NODE_W - BORDER + r, BORDER + ANCHOR_Y) }
    } else {
        let strip = step_head(n, info) + body_height(n, info);
        ports
            .iter()
            .zip(slots(ports.len(), down))
            .map(|(p, [x, y, w, h])| (p.id.clone(), if down { (BORDER + x + w / 2., height - BORDER + HANDLE_OUT + r) } else { (NODE_W - BORDER + HANDLE_OUT + r, BORDER + strip + y + h / 2.) }))
            .collect()
    };
    Anchors { input: if down { (NODE_W / 2., BORDER - r) } else { (BORDER - r, BORDER + ANCHOR_Y) }, outputs }
}

/// Lines into one card arrive side by side instead of on top of each other.
pub fn input_offsets(count: usize, down: bool) -> Vec<f32> {
    if count <= 1 {
        return vec![0.];
    }
    let (gap, spread) = if down { (12., 96.) } else { (4., 22.) };
    let last = (count - 1) as f32;
    let step = f32::min(gap * 2., 2. * spread / last);
    (0..count).map(|i| (i as f32 - last / 2.) * step).collect()
}

const FEEDBACK_INSET: f32 = 16.;

/// Left to right, a line that goes back comes in through the top of the card.
pub fn feedback_offsets(count: usize) -> Vec<f32> {
    let step = f32::min(14., (NODE_W - 2. * FEEDBACK_INSET) / count.saturating_sub(1).max(1) as f32);
    (0..count).map(|i| FEEDBACK_INSET + i as f32 * step).collect()
}

/// Whether a line laid out to end here still ends on the card whose way in is `handle`.
pub fn input_fits(handle: Pt, end: Pt, down: bool) -> bool {
    const NEAR: f32 = 2.;
    let (x, y) = (end.0 - handle.0, end.1 - handle.1);
    if down {
        return y.abs() < NEAR && x.abs() <= 96. + NEAR;
    }
    if x.abs() < NEAR && y.abs() <= 22. + NEAR {
        return true;
    }
    let left = handle.0 - BORDER + HANDLE / 2.;
    let top = handle.1 - BORDER - ANCHOR_Y;
    (end.1 - top).abs() < NEAR && end.0 >= left + FEEDBACK_INSET - NEAR && end.0 <= left + NODE_W - FEEDBACK_INSET + NEAR
}

// ---- triggers ----

pub struct TriggerKind {
    pub kind: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    pub glyph: Glyph,
    pub why: &'static str,
    pub uses: &'static [&'static str],
    pub scenario: &'static str,
    /// An example of its settings, as JSON.
    pub example: &'static str,
}

pub const TRIGGER_KINDS: &[TriggerKind] = &[
    TriggerKind {
        kind: "event",
        label: "Event",
        description: "When an event arrives: a call, another workflow's Emit, POST /workflows/events.",
        glyph: i!("zap"),
        why: "Reacts the moment something happens instead of checking on a timer. The subject decides which run the event belongs to.",
        uses: &["Answer inbound calls (call.inbound, sync on)", "Call back a missed call (call.missed)", "Start when another workflow emits an event"],
        scenario: "One run per caller for missed calls; a second missed call while a run is active is ignored.",
        example: r#"{"event":"call.missed","subject":{"type":"phone","id":"=event.number"},"onExisting":"skip"}"#,
    },
    TriggerKind {
        kind: "schedule",
        label: "Schedule",
        description: "On a cron schedule, or every N minutes (optionally only inside a window).",
        glyph: i!("clock"),
        why: "Runs housekeeping on a clock: reports, clean-ups, checks that do not belong to one lead.",
        uses: &["A daily summary at 19:00 (cron 0 19 * * *)", "Hourly checks during office hours"],
        scenario: "Every hour, only Sunday to Thursday between 09:00 and 17:00 Cairo time.",
        example: r#"{"everyMinutes":60,"window":{"start":"09:00","end":"17:00","days":[7,1,2,3,4],"tz":"Africa/Cairo"}}"#,
    },
    TriggerKind {
        kind: "webhook",
        label: "Webhook",
        description: "When another system POSTs to /api/hooks/:workflow/:trigger, signed with a shared secret.",
        glyph: i!("webhook"),
        why: "Lets an outside system (a payment provider, a form, a CRM) start or wake a run with one HTTP call, without a platform login. Each trigger has its own secret.",
        uses: &["Start a run when a form is submitted", "Wake an order's run when the payment provider confirms it (onExisting: signal)"],
        scenario: "One run per order; a second call for the same order raises webhook.<id> on its run. Put a 16+ character secret in settings.orderHookSecret.",
        example: r#"{"secretSetting":"orderHookSecret","payloadSchema":{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]},"subject":{"type":"order","id":"=body.id"},"onExisting":"signal"}"#,
    },
    TriggerKind {
        kind: "poll",
        label: "Poll",
        description: "Every N minutes, call an MCP tool and start one run per subject it lists.",
        glyph: i!("refresh-cw"),
        why: "Keeps one run per record in a list from another system (the CRM). New records start runs; with signalMissing, records that leave the list can stop theirs.",
        uses: &["One run per lead assigned to the AI", "Pick up new leads every 5 minutes", "Stop when a lead is reassigned to a person"],
        scenario: "Every 5 minutes, one run per lead the CRM query returns; leads that leave the list get subject.missing.",
        example: r#"{"everyMinutes":5,"source":{"server":"mawared","tool":"run-query","args":{"query":"assigned-leads"}},"items":"result.rows","subject":{"type":"lead","id":"=str(item.id)"},"signalMissing":true}"#,
    },
    TriggerKind {
        kind: "manual",
        label: "Manual",
        description: "Started from the builder or POST /workflows/:id/start.",
        glyph: i!("mouse-pointer-click"),
        why: "Starts runs by hand or from your own code: for testing, one-off jobs, or when another system decides when to start.",
        uses: &["Try the workflow from the builder", "Start it from a script via the API"],
        scenario: "Starts from the Start button or POST /workflows/:id/start; inputSchema refuses a start without a leadId.",
        example: r#"{"inputSchema":{"type":"object","properties":{"leadId":{"type":"string"}},"required":["leadId"]}}"#,
    },
];

pub fn trigger_kind(t: &Value) -> Option<&'static TriggerKind> {
    TRIGGER_KINDS.iter().find(|k| t["type"] == k.kind)
}

pub fn trigger_label(t: &Value) -> String {
    trigger_kind(t).map_or(text(t, "type"), |k| k.label).into()
}

/// The trigger's own notes, else what its kind does.
pub fn trigger_description(t: &Value) -> String {
    let own = text(t, "notes").trim();
    if own.is_empty() { trigger_kind(t).map_or("", |k| k.description).into() } else { own.into() }
}

/// What fires it, in short.
pub fn trigger_summary(t: &Value) -> String {
    let every = t["everyMinutes"].as_f64().filter(|n| *n > 0.).map_or("no interval set".to_string(), |n| format!("every {n} min"));
    match text(t, "type") {
        "manual" => "builder or API".into(),
        "event" => Some(text(t, "event")).filter(|e| !e.is_empty()).unwrap_or("no event set").into(),
        "schedule" => {
            let (cron, tz, w) = (text(t, "cron"), text(t, "tz"), &t["window"]);
            if !cron.is_empty() {
                return format!("cron {cron}{}", if tz.is_empty() { String::new() } else { format!(" \u{b7} {tz}") });
            }
            match (w["start"].as_str(), w["end"].as_str()) {
                (Some(a), Some(b)) => format!("{every} \u{b7} {a}-{b}"),
                _ => every,
            }
        }
        "webhook" => format!("POST /api/hooks/.../{}", text(t, "id")),
        "poll" => {
            let what = readable::poll_source(t);
            if what.is_empty() { every } else { format!("{what} \u{b7} {every}") }
        }
        _ => String::new(),
    }
}

pub fn trigger_height(t: &Value) -> f32 {
    let said = readable::trigger(t);
    let prose = said.is_some();
    head_height(&trigger_label(t), &said.unwrap_or_else(|| trigger_summary(t)), TEXT_W, prose) + block(lines(&trigger_description(t), Face::Desc, TEXT_W)) + 2.
}

pub fn trigger_anchor(t: &Value, down: bool) -> Pt {
    let r = HANDLE / 2.;
    if down { (NODE_W / 2., trigger_height(t) - BORDER + r) } else { (NODE_W - BORDER + r, BORDER + ANCHOR_Y) }
}

/// Where each trigger's card is: where it was put, else before the step it starts at.
pub fn trigger_places(def: &Value) -> Vec<(String, Pt)> {
    let down = down(def);
    let mut stacked: HashMap<String, usize> = HashMap::new();
    let mut loose = 0;
    list(def, "triggers")
        .iter()
        .map(|t| {
            let id = text(t, "id").to_string();
            if let Some(p) = spot(t) {
                return (id, p);
            }
            let tall = trigger_height(t);
            let target = trigger_target(def, t).map(|(id, _)| id);
            let Some((to, (x, y))) = target.and_then(|to| Some((to.clone(), node(def, &to).and_then(spot)?))) else {
                loose += 1;
                return (id, (-NODE_W - 96., (loose - 1) as f32 * (tall + 16.)));
            };
            let nth = stacked.entry(to).or_default();
            let i = *nth as f32;
            *nth += 1;
            (id, if down { (x + i * (NODE_W + 24.), y - tall - 72.) } else { (x - NODE_W - 96., y + i * (tall + 16.)) })
        })
        .collect()
}

// ---- interrupts and handlers ----

pub fn foot_height(how: &str) -> f32 {
    ((how.chars().count() as f32 / 50.).ceil() * 14. + 13.).max(48.)
}

pub fn when_height(when: &str) -> f32 {
    if when.is_empty() {
        return 0.;
    }
    let said = readable::expr(when);
    let face = if said.is_some() { Face::Desc } else { Face::Mono };
    (lines(said.as_deref().unwrap_or(when), face, EVENT_TEXT_W - 46.) as f32 * EVENT_LINE + 8.).max(22.)
}

pub fn event_step_height(name: &str, summary: &str) -> f32 {
    let n = lines(name, Face::Desc, EVENT_STEP_TEXT_W).max(1) + lines(summary, Face::Mono, EVENT_STEP_TEXT_W);
    (n as f32 * EVENT_LINE + 8.).max(24.)
}

pub fn step_summary(s: &Value, info: Option<&Value>) -> String {
    summary(s, info).unwrap_or_else(|| kind_of(s, info))
}

pub fn event_or_none(v: &Value) -> &str {
    Some(text(v, "event")).filter(|e| !e.is_empty()).unwrap_or("no event")
}

pub fn handler_title(h: &Value) -> String {
    let event = text(h, "event");
    match event.strip_prefix("agent.").filter(|a| !a.is_empty()) {
        _ if event.is_empty() => "Handler without an event".into(),
        Some(agent) => format!("Agent reports: {}", agent.replace('_', " ")),
        None => format!("On {event}"),
    }
}

pub fn handler_how(h: &Value) -> String {
    format!("Runs these steps at once when the event reaches a run{}, beside the flow: the run stays on its step.", if text(h, "when").is_empty() { "" } else { " and the condition holds" })
}

pub fn handler_summary(h: &Value) -> String {
    let steps: Vec<&str> = list(h, "steps").iter().map(|s| s["name"].as_str().unwrap_or(text(s, "type"))).collect();
    let steps = if steps.is_empty() { "no steps".into() } else { steps.join(" \u{203a} ") };
    if text(h, "when").is_empty() { steps } else { format!("when {} \u{b7} {steps}", text(h, "when")) }
}

pub fn handler_height(h: &Value, types: &model::Types) -> f32 {
    let steps = list(h, "steps");
    let rows: f32 = if steps.is_empty() { 24. } else { steps.iter().map(|s| event_step_height(&name_of(s, types.of(s)), &step_summary(s, types.of(s)))).sum() };
    head_height(&handler_title(h), event_or_none(h), EVENT_TEXT_W, false) + when_height(text(h, "when")) + rows + EVENT_STEPS_PAD + foot_height(&handler_how(h)) + 2. * BORDER
}

/// What the step a jump goes to is called, as its card says it.
pub fn goto_name(def: &Value, i: &Value) -> Option<String> {
    node(def, text(i, "goto"))?["name"].as_str().map(str::to_string)
}

fn goto_label(i: &Value, name: Option<&str>) -> String {
    name.or(i["goto"].as_str()).unwrap_or("?").into()
}

pub fn interrupt_title(i: &Value, name: Option<&str>) -> String {
    if i["action"] == "goto" { format!("Jump to {}", goto_label(i, name)) } else { "Cancel the run".into() }
}

pub fn interrupt_how(i: &Value, name: Option<&str>) -> String {
    let when = format!("When the event arrives for the run's subject{}", if text(i, "when").is_empty() { "" } else { " and the condition holds" });
    if i["action"] == "goto" { format!("{when}, the current step stops and the run moves to {}.", goto_label(i, name)) } else { format!("{when}, the current step stops and the run ends.") }
}

pub fn interrupt_height(i: &Value, name: Option<&str>) -> f32 {
    head_height(&interrupt_title(i, name), event_or_none(i), EVENT_TEXT_W, false) + when_height(text(i, "when")) + foot_height(&interrupt_how(i, name)) + 2. * BORDER
}

fn jumps<'a>(def: &'a Value, i: &'a Value) -> Option<&'a Value> {
    (i["action"] == "goto").then(|| node(def, text(i, "goto"))).flatten()
}

/// Where the interrupt and handler cards are. A jump sits above the step it goes to; the rest
/// share a row above everything. `fresh` places them all again; `laid` are places the layout chose.
pub fn floating(def: &Value, types: &model::Types, fresh: bool, laid: &HashMap<String, Pt>) -> HashMap<String, Pt> {
    let placed: Vec<Pt> = nodes(def).iter().filter_map(spot).chain(trigger_places(def).into_iter().map(|(_, p)| p)).collect();
    let least = |f: fn(&Pt) -> f32| if placed.is_empty() { 0. } else { placed.iter().map(f).fold(f32::INFINITY, f32::min) };
    let (left, top) = (least(|p| p.0), least(|p| p.1));
    let (interrupts, handlers) = (list(def, "interrupts"), list(def, "on"));
    let tall = |i: &Value| interrupt_height(i, goto_name(def, i).as_deref());
    let jump_tall = interrupts.iter().filter(|i| jumps(def, i).is_some()).map(tall).fold(0., f32::max);
    let loose_tall = list(def, "triggers").iter().map(trigger_height).chain(interrupts.iter().filter(|i| jumps(def, i).is_none()).map(|i| interrupt_height(i, None))).chain(handlers.iter().map(|h| handler_height(h, types))).fold(TRIGGER_H, f32::max);
    let row = top - if jump_tall > 0. { jump_tall + 72. } else { 0. } - loose_tall - 96.;
    let step = EVENT_W + 24.;
    let mut stacked: HashMap<&str, usize> = HashMap::new();
    let mut loose = 0;
    let mut next = || {
        loose += 1;
        (left + (loose - 1) as f32 * step, row)
    };
    let mut out = HashMap::new();
    for i in interrupts {
        let card = interrupt_card(text(i, "id"));
        let own = laid.get(&card).copied().or_else(|| spot(i).filter(|_| !fresh));
        let at = own.unwrap_or_else(|| match jumps(def, i).and_then(spot) {
            Some((x, y)) => {
                let k = stacked.entry(text(i, "goto")).or_default();
                *k += 1;
                (x + (*k - 1) as f32 * step, y - tall(i) - 72.)
            }
            None => next(),
        });
        out.insert(card, at);
    }
    for h in handlers {
        out.insert(model::handler_card(text(h, "id")), spot(h).filter(|_| !fresh).unwrap_or_else(&mut next));
    }
    out
}

/// Put every interrupt and handler card in its place again, around the steps as they are now.
pub fn settle_floating(def: &mut Value, types: &model::Types, laid: &HashMap<String, Pt>) {
    let places = floating(def, types, true, laid);
    for (key, card) in [("interrupts", interrupt_card as fn(&str) -> String), ("on", model::handler_card)] {
        if !def[key].is_array() {
            continue;
        }
        model::edit_list(def, key, |l| {
            for v in l {
                if let Some(p) = places.get(&card(text(v, "id"))) {
                    model::put(v, "position", Some(model::at(p.0, p.1)));
                }
            }
        });
    }
}

// ---- lines that are not links between steps ----

#[derive(Clone, Debug, PartialEq)]
pub struct Tie {
    pub id: String,
    pub source: String,
    pub target: String,
    pub label: String,
    /// A trigger that names the step it starts at, rather than starting where nothing links.
    pub explicit: bool,
    pub route: Vec<Pt>,
}

pub fn route_of(v: &Value) -> Vec<Pt> {
    list(v, "route").iter().filter_map(|p| Some((p["x"].as_f64()? as f32, p["y"].as_f64()? as f32))).collect()
}

pub fn trigger_ties(def: &Value) -> Vec<Tie> {
    let tie = |t: &Value| {
        let (target, explicit) = trigger_target(def, t)?;
        let id = text(t, "id");
        Some(Tie { id: format!("trigger-edge:{id}"), source: trigger_card(id), target, label: String::new(), explicit, route: route_of(t) })
    };
    list(def, "triggers").iter().filter_map(tie).collect()
}

pub fn interrupt_ties(def: &Value) -> Vec<Tie> {
    let tie = |i: &Value| {
        let id = text(i, "id");
        jumps(def, i).map(|_| Tie { id: format!("interrupt-edge:{id}"), source: interrupt_card(id), target: text(i, "goto").into(), label: String::new(), explicit: true, route: Vec::new() })
    };
    list(def, "interrupts").iter().filter_map(tie).collect()
}

/// From each handler to the steps it works with: the one that reports or raises its event, those
/// that plan jobs under the same key, those that read what it writes. One line a step, reasons joined.
pub fn handler_ties(def: &Value) -> Vec<Tie> {
    let key_of = |n: &Value| Some(text(&n["config"], "key").to_string()).filter(|k| !k.is_empty() && !k.starts_with('='));
    let mut out = Vec::new();
    for h in list(def, "on") {
        let mut why: Vec<(&str, Vec<String>)> = Vec::new();
        let mut add = |target: &'_ Value, reason: String| {
            let id = text(target, "id");
            let at = why.iter().position(|(t, _)| *t == id).unwrap_or_else(|| {
                // Lives as long as the definition, which outlives this loop.
                why.push((nodes(def).iter().map(|n| text(n, "id")).find(|n| *n == id).unwrap_or_default(), Vec::new()));
                why.len() - 1
            });
            if !why[at].1.contains(&reason) {
                why[at].1.push(reason);
            }
        };
        let event = text(h, "event");
        for n in nodes(def) {
            if let Some(agent) = event.strip_prefix("agent.").filter(|a| !a.is_empty())
                && list(&n["config"], "events").iter().any(|e| e["name"] == agent)
            {
                add(n, "reports it".into());
            }
            if n["type"] == "raise" && n["config"]["event"] == h["event"] {
                add(n, "raises it".into());
            }
        }
        for s in list(h, "steps") {
            if let Some(key) = key_of(s) {
                for n in nodes(def).iter().filter(|n| matches!(text(n, "type"), "schedule.add" | "cadence.plan") && key_of(n).as_ref() == Some(&key)) {
                    add(n, format!("job \"{key}\""));
                }
            }
            for path in list(&s["config"], "ops").iter().filter(|_| s["type"] == "set").filter_map(|o| o["path"].as_str()) {
                let Ok(reads) = regex::Regex::new(&format!(r"\bstate\.{}\b", regex::escape(path))) else { continue };
                for n in nodes(def).iter().filter(|n| reads.is_match(&n["config"].to_string())) {
                    add(n, format!("state.{path}"));
                }
            }
        }
        let id = text(h, "id");
        out.extend(why.into_iter().map(|(target, why)| Tie { id: format!("relation-edge:{id}:{target}"), source: model::handler_card(id), target: target.into(), label: why.join(", "), explicit: true, route: Vec::new() }));
    }
    out
}

/// Whether any two cards touch, or a step has no place yet: a draft that needs putting in order.
pub fn crowded(def: &Value, types: &model::Types) -> bool {
    const GAP: f32 = 12.;
    let down = down(def);
    let mut boxes = Vec::new();
    for n in nodes(def) {
        let Some((x, y)) = spot(n) else { return true };
        boxes.push((x, y, node_height(n, types.of(n), down)));
    }
    let tall: HashMap<&str, f32> = list(def, "triggers").iter().map(|t| (text(t, "id"), trigger_height(t))).collect();
    boxes.extend(trigger_places(def).into_iter().map(|(id, (x, y))| (x, y, tall.get(id.as_str()).copied().unwrap_or(TRIGGER_H))));
    let meets = |a: &(f32, f32, f32), b: &(f32, f32, f32)| a.0 < b.0 + NODE_W + GAP && b.0 < a.0 + NODE_W + GAP && a.1 < b.1 + b.2 + GAP && b.1 < a.1 + a.2 + GAP;
    boxes.iter().enumerate().any(|(i, a)| boxes[i + 1..].iter().any(|b| meets(a, b)))
}

// ---- kinds of step ----

pub const CATEGORIES: &[(&str, &str)] = &[("ai", "AI & calls"), ("integration", "Integrations"), ("flow", "Flow"), ("time", "Time"), ("data", "Data"), ("people", "People")];

/// The mark a step type names for itself, else a clock.
pub fn glyph(info: Option<&Value>) -> Glyph {
    match info.map_or("", |i| text(&i["ui"], "icon")) {
        "bell" => i!("bell"),
        "calculator" => i!("calculator"),
        "calendar-check" => i!("calendar-check"),
        "chart-column" => i!("chart-column"),
        "calendar-clock" => i!("calendar-clock"),
        "calendar-plus" => i!("calendar-plus"),
        "calendar-search" => i!("calendar-search"),
        "calendar-sync" => i!("calendar-sync"),
        "calendar-x" => i!("calendar-x"),
        "circle-stop" => i!("circle-stop"),
        "code" => i!("code"),
        "database" => i!("database"),
        "file-text" => i!("file-text"),
        "filter" => i!("funnel"),
        "git-branch" => i!("git-branch"),
        "git-fork" => i!("git-fork"),
        "globe" => i!("globe"),
        "hash" => i!("hash"),
        "hourglass" => i!("hourglass"),
        "link" => i!("link"),
        "list-checks" => i!("list-checks"),
        "lock" => i!("lock"),
        "lock-open" => i!("lock-open"),
        "mail" => i!("mail"),
        "megaphone" => i!("megaphone"),
        "message-square" => i!("message-square"),
        "message-square-reply" => i!("message-square-reply"),
        "octagon-pause" => i!("octagon-pause"),
        "phone-forwarded" => i!("phone-forwarded"),
        "phone-incoming" => i!("phone-incoming"),
        "phone-outgoing" => i!("phone-outgoing"),
        "plug" => i!("plug"),
        "radio" => i!("radio"),
        "repeat" => i!("repeat"),
        "reply" => i!("reply"),
        "rotate-ccw" => i!("rotate-ccw"),
        "scan-search" => i!("scan-search"),
        "send" => i!("send"),
        "sparkles" => i!("sparkles"),
        "split" => i!("split"),
        "sticky-note" => i!("sticky-note"),
        "table" => i!("table"),
        "timer" => i!("timer"),
        "user-check" => i!("user-check"),
        "user-round-check" => i!("user-round-check"),
        "users" => i!("users"),
        "variable" => i!("variable"),
        "webhook" => i!("webhook"),
        "workflow" => i!("workflow"),
        "zap" => i!("zap"),
        _ => i!("clock"),
    }
}

/// The step types, each carrying the names its stored values go by: a field that picks a server or
/// a signal may hold the row's id, and the card says the row's name.
pub fn named_types(list_: &[Value], servers: &[Value], signals: &[Value]) -> model::Types {
    let names = |rows: &[Value]| -> Value { rows.iter().filter_map(|r| Some((r["id"].as_str()?.to_string(), json!(r["name"].as_str()?)))).collect::<model::Obj>().into() };
    let (servers, signals) = (names(servers), names(signals));
    let named = |t: &Value| {
        let labels: model::Obj = list(t, "fields")
            .iter()
            .filter_map(|f| match text(f, "source") {
                "mcpServers" => Some((text(f, "key").to_string(), servers.clone())),
                "signals" => Some((text(f, "key").to_string(), signals.clone())),
                _ => None,
            })
            .collect();
        if labels.is_empty() { t.clone() } else { model::with(t.clone(), "labels", Some(labels.into())) }
    };
    model::Types::new(list_.iter().map(named).collect())
}

// ---- what each status means ----

pub const STATUS: &[(&str, &str, &str)] = &[
    ("draft", "Draft", "Never runs. Publish a version, then activate it or dry run it."),
    ("active", "Active", "Runs for real, with every outside effect"),
    ("dry_run", "Dry run", "Real timing, skips calls and writes"),
    ("draining", "Draining", "Running instances finish; nothing new starts"),
    ("paused", "Paused", "Nothing moves: timers, jobs and messages wait for a resume"),
];

/// The outside effect a step has, by its settings: "tool", "ai", "event"...
pub fn effect<'a>(n: &Value, info: Option<&'a Value>) -> Option<&'a str> {
    let sim = info?.get("simulate").filter(|s| s.is_object())?;
    let fits = |when: &Value| when.as_object().is_some_and(|w| w.iter().all(|(k, v)| n["config"][k] == *v));
    Some(list(sim, "as").iter().find(|a| fits(&a["when"])).map_or(text(sim, "kind"), |a| text(a, "kind")))
}

#[derive(Default, Debug, PartialEq, Clone, Copy)]
pub struct Effects {
    pub calls: usize,
    pub answers: usize,
    pub writes: usize,
    pub reads: usize,
    pub ai: usize,
    pub messages: usize,
}

pub fn effects(def: &Value, types: &model::Types) -> Effects {
    let mut s = Effects::default();
    for n in nodes(def) {
        match effect(n, types.of(n)) {
            None | Some("event" | "person") => {}
            Some("call") => s.calls += 1,
            Some("answer") => s.answers += 1,
            Some("ai" | "classify" | "reply") => s.ai += 1,
            Some("send") => s.messages += 1,
            _ if n["config"]["sideEffect"] == true => s.writes += 1,
            _ => s.reads += 1,
        }
    }
    s
}

/// What going live, or running dry, does with the steps there are.
pub fn status_help(status: &str, s: &Effects) -> String {
    let join = |parts: &[&str], last: &str| match parts {
        [] => String::new(),
        [one] => one.to_string(),
        [rest @ .., end] => format!("{} {last} {end}", rest.join(", ")),
    };
    let some = |parts: &[(usize, &'static str)]| -> Vec<&'static str> { parts.iter().filter(|(n, _)| *n > 0).map(|(_, s)| *s).collect() };
    match status {
        "active" => {
            let parts = some(&[(s.calls, "places calls"), (s.answers, "answers calls"), (s.messages, "messages customers"), (s.writes, "writes data"), (s.reads, "reads data"), (s.ai, "runs AI steps")]);
            if parts.is_empty() { "Runs for real: logic and timers only".into() } else { format!("Runs for real: {}", join(&parts, "and")) }
        }
        "dry_run" => {
            let skipped = some(&[(s.calls, "calls"), (s.messages, "messages"), (s.writes, "writes")]);
            let kept = some(&[(s.answers, "inbound answers"), (s.reads, "reads"), (s.ai, "AI steps")]);
            match (skipped.is_empty(), kept.is_empty()) {
                (true, true) => "Same as active: nothing to skip".into(),
                (true, false) => format!("Same as active: nothing to skip, {} run", join(&kept, "and")),
                (false, true) => format!("Real timing, no {}", join(&skipped, "or")),
                (false, false) => format!("Real timing, no {}; {} still run", join(&skipped, "or"), join(&kept, "and")),
            }
        }
        _ => STATUS.iter().find(|(id, ..)| *id == status).map_or("", |(.., help)| help).into(),
    }
}

/// Every card on the canvas, for what needs to know whether one exists.
pub fn cards(def: &Value) -> HashSet<String> {
    let ids = |key: &str, card: fn(&str) -> String| list(def, key).iter().map(|v| card(text(v, "id"))).collect::<Vec<_>>();
    ids("nodes", |s| s.to_string()).into_iter().chain(ids("triggers", trigger_card)).chain(ids("interrupts", interrupt_card)).chain(ids("on", model::handler_card)).collect()
}

