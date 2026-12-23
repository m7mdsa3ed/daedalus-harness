//! What an expression can be finished with, and a light check of what it names. It knows the names a
//! run has at that point, the live settings, the steps and what they give back (from the last
//! simulation, else what their type says), the state keys that are written, and the functions.
//!
//! Positions are byte offsets into the text, always on a character.

use super::{
    meta,
    model::{Obj, list, nodes, said, text},
    readable::{clip, re},
    structure::strings,
};
use serde_json::{Value, json};
use std::rc::Rc;

#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub label: String,
    pub insert: String,
    pub detail: String,
    pub kind: &'static str,
    pub doc: String,
}

impl Item {
    fn new(label: &str, insert: impl Into<String>, kind: &'static str, detail: impl Into<String>) -> Self {
        Self { label: label.into(), insert: insert.into(), detail: detail.into(), kind, doc: String::new() }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Found {
    pub from: usize,
    pub to: usize,
    pub items: Vec<Item>,
}

pub type Completer = Rc<dyn Fn(&str, usize) -> Option<Found>>;

/// A value that is only described: shown as its description, with nothing under it.
const HINT: &str = "\u{0}hint";

pub fn hint(text: impl Into<String>) -> Value {
    json!({HINT: text.into()})
}
fn hint_of(v: &Value) -> Option<&str> {
    v.get(HINT)?.as_str()
}
fn object(v: &Value) -> Option<&Obj> {
    v.as_object().filter(|_| hint_of(v).is_none())
}
fn hints(entries: impl IntoIterator<Item = (String, String)>) -> Value {
    Value::Object(entries.into_iter().map(|(k, t)| (k, hint(t))).collect())
}

#[derive(Clone, Default)]
pub struct Env {
    /// What each root name holds, as values or hints.
    pub roots: Obj,
    pub docs: Obj,
    pub functions: Vec<Value>,
    pub nodes: Vec<Value>,
    pub settings: Value,
    /// What the Set steps write.
    pub state_paths: Vec<String>,
    /// The steps that may have run before this one. Nothing when that is not known.
    pub upstream: Option<Vec<String>>,
}

/// What everything here is worked out from: the live draft, and what the server says of its language.
#[derive(Clone, Default)]
pub struct Base {
    pub def: Rc<Value>,
    pub settings: Rc<Value>,
    pub meta: Rc<Value>,
    pub simulation: Option<Rc<Value>>,
}

const ROOTS: &[(&str, &str)] = &[
    ("input", "What the instance was started with."),
    ("state", "The instance's memory, written by Set state steps."),
    ("settings", "This workflow's settings JSON."),
    ("subject", "{ type, id } the instance runs for."),
    ("nodes", "Outputs of steps that already ran: nodes.<stepId>."),
    ("last", "Output of the previous step."),
    ("event", "Payload of the last event that woke the instance."),
    ("instance", "{ id, createdAt, workflow, waiting, node } of this instance."),
];

re!(IDENT, r"^[A-Za-z_$][\w$]*$");
re!(SETTINGS_REF, r"^=\s*settings((?:\.[A-Za-z_$][\w$]*)+)\s*$");
re!(INPUT_KEY, r"input\.([A-Za-z_$][\w$]*)");
re!(PLAIN_PATH, r"^=\s*([A-Za-z_$][\w$]*)((?:\.[A-Za-z_$][\w$]*)*)\s*$");
re!(TAIL_PATH, r"[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.?$");
re!(STRINGS, r#""(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'"#);
re!(CALL, r"([A-Za-z_$][\w$]*)\s*\(");
re!(SETTING, r"settings((?:\.[A-Za-z_$][\w$]*)+)");
re!(TEMPLATE, r"(?s)\{\{(.*?)\}\}");

pub fn is_expr(v: &Value) -> bool {
    v.as_str().is_some_and(|s| s.starts_with('=') || s.contains("{{"))
}

/// A value in a box to type in: text bare, the rest as JSON over several lines.
pub fn to_text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_default(),
    }
}

pub fn preview(v: &Value) -> String {
    if let Some(h) = hint_of(v) {
        return h.into();
    }
    match v {
        Value::Array(a) => format!("list ({})", a.len()),
        Value::Object(o) => format!("{{ {}{} }}", o.keys().take(3).cloned().collect::<Vec<_>>().join(", "), if o.len() > 3 { ", \u{2026}" } else { "" }),
        other => clip(&other.to_string(), 48, "\u{2026}"),
    }
}

fn kind_of(v: &Value) -> &'static str {
    match v {
        _ if hint_of(v).is_some() => "field",
        Value::Array(_) => "list",
        Value::Object(_) => "object",
        Value::String(_) => "text",
        Value::Number(_) => "number",
        Value::Bool(_) => "boolean",
        Value::Null => "value",
    }
}

/// Down a path. The error is the place of the first name that is not there.
fn walk<'a>(root: &'a Value, path: &[&str]) -> Result<&'a Value, usize> {
    path.iter().enumerate().try_fold(root, |at, (i, seg)| object(at).and_then(|o| o.get(*seg)).ok_or(i))
}

/// A fixed value, or a plain `=settings.a.b` read from the live settings. The error says why not.
pub fn resolve(v: &Value, settings: &Value) -> Result<String, String> {
    match v {
        Value::Null => return Err("not set".into()),
        Value::String(s) if s.is_empty() => return Err("not set".into()),
        Value::String(s) if is_expr(v) => {
            let Some(m) = SETTINGS_REF.captures(s) else { return Err(format!("{s} is only known at run time")) };
            let path: Vec<&str> = m[1][1..].split('.').collect();
            let value = walk(settings, &path).map_err(|i| format!("settings.{} is not in this workflow's settings", path[..=i].join(".")))?;
            if value.is_string() || value.is_number() { Ok(said(value)) } else { Err(format!("settings.{} is not text", path.join("."))) }
        }
        other => Ok(said(other)),
    }
}

fn set_deep(target: &mut Value, path: &[&str], leaf: Value) {
    let [first, rest @ ..] = path else { return };
    if object(target).is_none() {
        *target = json!({});
    }
    if rest.is_empty() {
        if target.get(first).is_none() {
            target[*first] = leaf;
        }
    } else {
        set_deep(&mut target[*first], rest, leaf);
    }
}

fn merged(shape: Value, sample: &Value) -> Value {
    let (Some(a), Some(b)) = (object(&shape), object(sample)) else { return if sample.is_null() { shape } else { sample.clone() } };
    let mut out = a.clone();
    for (k, v) in b {
        let v = out.get(k).cloned().map_or_else(|| v.clone(), |a| merged(a, v));
        out.insert(k.clone(), v);
    }
    out.into()
}

fn fields(docs: &Value) -> impl Iterator<Item = (String, String)> + '_ {
    docs.as_array().into_iter().flatten().map(|f| (text(f, "name").to_string(), text(f, "description").to_string()))
}

fn or_preview(v: &Value) -> String {
    v.as_str().map_or_else(|| preview(v), str::to_string)
}

/// What a step leaves in nodes.<id>, from its settings and what its type says.
fn derived(n: &Value, all: &[Value], meta: &Value) -> Value {
    let c = &n["config"];
    match text(n, "type") {
        "set" if c["ops"].is_array() => return hints(list(c, "ops").iter().filter_map(|o| o["path"].as_str()).map(|p| (p.to_string(), format!("new value of state.{p}")))),
        "compute" if c["value"].is_object() => return hints(c["value"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), or_preview(v)))),
        "agent.run" if c["schema"]["properties"].is_object() => {
            return hints(c["schema"]["properties"].as_object().into_iter().flatten().map(|(k, p)| (k.clone(), p["description"].as_str().map_or_else(|| said(&p["type"]), str::to_string))));
        }
        "wait.event" => {
            if let Some(shape) = event_shape(text(c, "event"), all, &meta["events"]) {
                return shape;
            }
        }
        _ => {}
    }
    let doc = &meta["outputs"][text(n, "type")];
    if doc["fields"].is_array() { hints(fields(&doc["fields"])) } else { doc["dynamic"].as_str().map_or(Value::Null, hint) }
}

/// Whether the name at this place stands alone, and is not the tail of another.
fn alone(s: &str, at: usize) -> bool {
    !s[..at].chars().next_back().is_some_and(|c| c.is_alphanumeric() || matches!(c, '_' | '$' | '.'))
}

/// The keys a definition reads as input.<key>.
pub fn input_keys(def: &Value) -> Vec<String> {
    let mut all = Vec::new();
    nodes(def).iter().for_each(|n| strings(&n["config"], &mut all));
    let mut keys: Vec<String> = all.iter().flat_map(|s| INPUT_KEY.captures_iter(s).filter(|m| m.get(0).is_some_and(|w| alone(s, w.start()))).map(|m| m[1].to_string())).collect();
    keys.sort();
    keys.dedup();
    keys
}

/// What an event brings: what the platform says of it, and what this signal's own steps send.
pub fn event_shape(event: &str, nodes: &[Value], docs: &Value) -> Option<Value> {
    if event.is_empty() {
        return None;
    }
    let mut keys: Vec<(String, String)> = fields(&docs[event]).collect();
    for e in nodes.iter().filter(|e| matches!(text(e, "type"), "emit" | "raise") && e["config"]["event"] == event) {
        keys.extend(e["config"]["payload"].as_object().into_iter().flatten().map(|(k, _)| (k.clone(), format!("payload from {} {}", text(e, "type"), text(e, "id")))));
    }
    if let Some(agent) = event.strip_prefix("agent.").filter(|a| !a.is_empty()) {
        for n in nodes.iter().filter(|n| n["type"] == "agent.reply") {
            let Some(d) = list(&n["config"], "events").iter().find(|d| d["name"] == agent) else { continue };
            keys.extend(d["schema"]["properties"].as_object().into_iter().flatten().map(|(k, p)| (k.clone(), p["description"].as_str().map_or_else(|| format!("from the agent ({})", text(n, "id")), str::to_string))));
            keys.push(("name".into(), "The agent event's name".into()));
            keys.push(("sessionId".into(), "Session the agent answered on".into()));
        }
    }
    (!keys.is_empty()).then(|| hints(keys))
}

fn trigger_shape(t: &Value, nodes: &[Value], docs: &Value) -> Option<Value> {
    let input = &t["input"];
    if let Some(o) = input.as_object() {
        return Some(hints(o.iter().map(|(k, v)| (k.clone(), or_preview(v)))));
    }
    let passes = input.is_null() || input.as_str().is_some_and(|s| s.strip_prefix('=').is_some_and(|s| s.trim() == "event"));
    (t["type"] == "event" && passes).then(|| event_shape(text(t, "event"), nodes, docs)).flatten()
}

fn upstream_of(def: &Value, id: &str) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    let mut queue = vec![id.to_string()];
    while let Some(at) = queue.pop() {
        for from in list(def, "edges").iter().filter(|e| e["target"] == *at).map(|e| text(e, "source").to_string()) {
            if !seen.contains(&from) {
                seen.push(from.clone());
                queue.push(from);
            }
        }
    }
    seen.retain(|s| s != id);
    seen
}

/// Where an expression that belongs to no step runs. Each place sees different names.
#[derive(Clone, Debug, PartialEq)]
pub enum Scope {
    Event(String),
    Schedule,
    Poll,
    Webhook,
    Interrupt(String),
}

impl Base {
    /// The names a run sees from inside: input, state, settings, nodes, event...
    fn run(&self, nodes: &[Value]) -> Env {
        let (meta, def) = (&*self.meta, &*self.def);
        let mut docs: Obj = list(meta, "roots").iter().map(|r| (text(r, "name").to_string(), r["description"].clone())).collect();
        if docs.is_empty() {
            docs = ROOTS.iter().map(|(k, v)| (k.to_string(), json!(v))).collect();
        }
        let steps = self.simulation.as_ref().map_or(&[][..], |s| list(s, "steps"));
        let sample = |id: &str| steps.iter().rev().find(|s| s["nodeId"] == id && s["kind"] != "error" && s.get("output").is_some()).map_or(&Value::Null, |s| &s["output"]);
        let shapes: Obj = nodes.iter().map(|n| (text(n, "id").to_string(), merged(derived(n, nodes, meta), sample(text(n, "id"))))).collect();
        let mut state_paths: Vec<String> = Vec::new();
        let mut state = json!({});
        for n in nodes.iter().filter(|n| n["type"] == "set") {
            for op in list(&n["config"], "ops") {
                let path = text(op, "path");
                if path.is_empty() {
                    continue;
                }
                if !state_paths.iter().any(|p| p == path) {
                    state_paths.push(path.into());
                }
                set_deep(&mut state, &path.split('.').collect::<Vec<_>>(), hint(format!("{} by {}", op["op"].as_str().unwrap_or("set"), n["name"].as_str().unwrap_or(text(n, "id")))));
            }
        }
        let doc = |name: &str| hint(docs.get(name).and_then(Value::as_str).unwrap_or_default());
        let keys = input_keys(def);
        let mut input = if keys.is_empty() { Value::Null } else { hints(keys.into_iter().map(|k| (k.clone(), format!("read as input.{k}")))) };
        for shape in list(def, "triggers").iter().filter_map(|t| trigger_shape(t, nodes, &meta["events"])) {
            input = if object(&input).is_some() { merged(input, &shape) } else { shape };
        }
        let mut event = json!({});
        let of = |key: &str| list(def, key).iter().map(|v| text(v, "event").to_string()).collect::<Vec<_>>();
        let starts = list(def, "triggers").iter().filter(|t| t["type"] == "event").map(|t| text(t, "event").to_string());
        let waits = nodes.iter().filter(|n| n["type"] == "wait.event").map(|n| text(&n["config"], "event").to_string());
        for shape in starts.chain(waits).chain(of("interrupts")).chain(of("on")).filter_map(|name| event_shape(&name, nodes, &meta["events"])) {
            for (k, v) in shape.as_object().into_iter().flatten() {
                event[k] = v.clone();
            }
        }
        let told = |pairs: &[(&str, &str)]| hints(pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        let held = self.simulation.as_ref().map_or(&Value::Null, |s| &s["instance"]["state"]);
        let mut roots = Obj::new();
        for (name, value) in [
            ("input", if input.is_null() { doc("input") } else { input }),
            ("state", merged(state, held)),
            ("settings", (*self.settings).clone()),
            ("subject", told(&[("type", "Subject type, e.g. lead"), ("id", "Subject id")])),
            ("nodes", shapes.into()),
            ("last", doc("last")),
            ("event", if object(&event).is_none_or(Obj::is_empty) { doc("event") } else { event }),
            ("instance", told(&[("id", "Instance id"), ("createdAt", "ISO start time"), ("workflow", "Workflow slug"), ("waiting", "What it is parked on, or null"), ("node", "Current step id")])),
        ] {
            roots.insert(name.into(), value);
        }
        Env { roots, docs, functions: list(meta, "functions").to_vec(), nodes: nodes.to_vec(), settings: (*self.settings).clone(), state_paths, upstream: None }
    }

    /// For one field of one step, with the names that field alone sees.
    pub fn field(&self, n: &Value, nodes: &[Value], key: &str) -> Env {
        let mut env = self.run(nodes);
        for l in list(&self.meta["locals"], &format!("{}.{key}", text(n, "type"))) {
            let name = text(l, "name");
            env.docs.insert(name.into(), l["description"].clone());
            let mut sample = hint(text(l, "description"));
            // One of the list the step goes over, when that is a plain path to one that is known.
            if name == "item"
                && let Some(m) = PLAIN_PATH.captures(text(&n["config"], "items"))
                && let Some(root) = env.roots.get(&m[1])
                && let Ok(Value::Array(items)) = walk(root, &m[2].split('.').skip(1).collect::<Vec<_>>())
                && let Some(first) = items.first()
            {
                sample = first.clone();
            }
            env.roots.insert(name.into(), sample);
        }
        for (name, says) in env.docs.clone() {
            env.roots.entry(name).or_insert_with(|| hint(says.as_str().unwrap_or_default()));
        }
        env.upstream = Some(upstream_of(&self.def, text(n, "id")));
        env
    }

    /// For a trigger, an interrupt and other values of the signal itself.
    pub fn scope(&self, scope: &Scope) -> Env {
        let nodes = nodes(&self.def);
        let mut env = self.run(nodes);
        let payload = |e: &str| event_shape(e, nodes, &self.meta["events"]).unwrap_or_else(|| hint("The event's payload"));
        let settings = ("settings", (*self.settings).clone());
        let mut only = |pairs: Vec<(&str, Value)>, docs: &[(&str, &str)]| {
            env.roots = pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
            docs.iter().for_each(|(k, v)| {
                env.docs.insert(k.to_string(), json!(v));
            });
            env.upstream = Some(Vec::new());
        };
        match scope {
            Scope::Event(e) => only(vec![("event", payload(e)), settings], &[]),
            Scope::Schedule => only(vec![settings], &[]),
            Scope::Poll => only(
                vec![settings, ("result", hint("The poll tool's parsed result")), ("item", hint("One entry of the items list"))],
                &[("result", "The poll tool's parsed result (in Items)."), ("item", "One entry of the items list (in Subject and Input).")],
            ),
            Scope::Webhook => only(
                vec![settings, ("body", hint("The request's JSON body")), ("headers", hint("Request headers (lower-case names)"))],
                &[("body", "The webhook request's JSON body (checked against Payload schema)."), ("headers", "The webhook request's headers, lower-case names.")],
            ),
            Scope::Interrupt(e) => {
                env.roots.insert("event".into(), payload(e));
            }
        }
        env
    }
}

// ---- values to point at ----

#[derive(Clone, Debug, PartialEq)]
pub struct Reference {
    pub path: String,
    pub group: String,
    pub detail: String,
}

fn join_path(base: &str, seg: &str) -> String {
    if IDENT.is_match(seg) { format!("{base}.{seg}") } else { format!("{base}[\"{}\"]", seg.replace('"', "\\\"")) }
}

/// Every value an expression here can point at.
pub fn references(env: &Env) -> Vec<Reference> {
    const LIMIT: usize = 500;
    fn visit(out: &mut Vec<Reference>, path: String, v: &Value, group: &str, depth: usize) {
        if out.len() >= LIMIT {
            return;
        }
        out.push(Reference { path: path.clone(), group: group.into(), detail: preview(v) });
        for (k, c) in object(v).filter(|_| depth < 4).into_iter().flatten() {
            visit(out, join_path(&path, k), c, group, depth + 1);
        }
    }
    let mut out = Vec::new();
    for (root, value) in &env.roots {
        if root == "nodes" && object(value).is_some() {
            let ids: Vec<String> = match &env.upstream {
                Some(up) => env.nodes.iter().map(|n| text(n, "id")).filter(|id| up.iter().any(|u| u == id)).map(str::to_string).collect(),
                None => value.as_object().into_iter().flatten().map(|(k, _)| k.clone()).collect(),
            };
            for id in ids {
                let label = env.nodes.iter().find(|n| n["id"] == *id).map_or(id.clone(), |n| format!("{} ({})", n["name"].as_str().unwrap_or(&id), text(n, "type")));
                let v = value.get(&id).filter(|v| !v.is_null()).cloned().unwrap_or_else(|| hint(&label));
                visit(&mut out, join_path("nodes", &id), &v, &format!("Step: {label}"), 1);
            }
            continue;
        }
        let group = match root.as_str() {
            "state" => "State",
            "input" => "Input",
            "settings" => "Settings",
            "event" => "Event",
            "subject" => "Subject",
            "last" => "Previous step",
            "instance" => "Instance",
            other => other,
        };
        visit(&mut out, root.clone(), value, group, 0);
    }
    out
}

// ---- finishing an expression ----

fn ranked(items: Vec<Item>, partial: &str) -> Vec<Item> {
    let p = partial.to_lowercase();
    let (starts, rest): (Vec<_>, Vec<_>) = items.into_iter().partition(|i| i.label.to_lowercase().starts_with(&p));
    starts.into_iter().chain(rest.into_iter().filter(|i| !p.is_empty() && i.label.to_lowercase().contains(&p))).take(60).collect()
}

fn inside_string(before: &str) -> bool {
    let mut quote = None;
    let mut it = before.chars();
    while let Some(ch) = it.next() {
        match quote {
            Some(_) if ch == '\\' => {
                it.next();
            }
            Some(q) if ch == q => quote = None,
            None if matches!(ch, '"' | '\'') => quote = Some(ch),
            _ => {}
        }
    }
    quote.is_some()
}

/// Finish `expr` at `caret`. What is found is placed `offset` further on.
pub fn expression(env: &Env, expr: &str, caret: usize, offset: usize) -> Option<Found> {
    let before = expr.get(..caret)?;
    if inside_string(before) {
        return None;
    }
    let m = TAIL_PATH.find(before)?;
    if before[..m.start()].chars().next_back().is_some_and(|c| matches!(c, '.' | ')' | ']') || c.is_ascii_digit()) {
        return None;
    }
    let mut parts: Vec<&str> = m.as_str().split('.').collect();
    let partial = parts.pop().unwrap_or_default();
    let tail = expr[caret..].find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '$'))).unwrap_or(expr.len() - caret);
    let mut from = caret - partial.len();
    let key = |k: &str| if IDENT.is_match(k) { k.to_string() } else { format!("[\"{}\"]", k.replace('"', "\\\"")) };
    let items: Vec<Item> = match parts.as_slice() {
        [] if partial.is_empty() => return None,
        [] => {
            let roots = env.roots.keys().map(|name| Item::new(name, name, "root", env.docs.get(name).map(said).unwrap_or_default()));
            let functions = env.functions.iter().map(|f| Item { doc: text(f, "description").into(), ..Item::new(text(f, "name"), format!("{}(", text(f, "name")), "function", text(f, "signature")) });
            roots.chain(functions).collect()
        }
        ["nodes"] => {
            let known = env.roots.get("nodes");
            env.nodes.iter().map(|n| Item { doc: known.and_then(|k| k.get(text(n, "id"))).filter(|v| !v.is_null()).map(preview).unwrap_or_default(), ..Item::new(text(n, "id"), key(text(n, "id")), "step", format!("{} \u{b7} {}", n["name"].as_str().unwrap_or(text(n, "id")), text(n, "type"))) }).collect()
        }
        [root, rest @ ..] => object(walk(env.roots.get(*root)?, rest).ok()?)?.iter().map(|(k, v)| Item::new(k, key(k), kind_of(v), preview(v))).collect(),
    };
    let mut items = ranked(items, partial);
    if items.is_empty() || matches!(items.as_slice(), [one] if one.insert == partial) {
        return None;
    }
    // A key in brackets takes the point's place, so the others bring it back.
    if !parts.is_empty() && items.iter().any(|i| i.insert.starts_with('[')) {
        from -= 1;
        items.iter_mut().filter(|i| !i.insert.starts_with('[')).for_each(|i| i.insert.insert(0, '.'));
    }
    Some(Found { from: offset + from, to: offset + caret + tail, items })
}

/// The same inside `{{ }}` in text.
pub fn template(env: &Env, source: &str, caret: usize, offset: usize) -> Option<Found> {
    let before = source.get(..caret)?;
    let open = before.rfind("{{")?;
    if before.rfind("}}").is_some_and(|close| close > open) {
        return None;
    }
    expression(env, &source[open + 2..], caret - open - 2, offset + open + 2)
}

// ---- JSON ----

#[derive(Debug, PartialEq)]
enum Spot {
    Key { path: Vec<String>, start: usize, end: usize, present: Vec<String> },
    Value { path: Vec<String>, key: Option<String>, start: usize, end: usize },
}

/// The string the caret is in, and whether it is a key or a value.
fn locate(source: &str, caret: usize) -> Option<Spot> {
    struct Frame {
        list: bool,
        own: String,
        key: Option<String>,
        wants_key: bool,
        keys: Vec<String>,
    }
    let b = source.as_bytes();
    let mut stack: Vec<Frame> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'"' {
            let start = i;
            let mut j = i + 1;
            while j < b.len() && b[j] != b'"' {
                j += if b[j] == b'\\' { 2 } else { 1 };
            }
            let end = j.min(b.len());
            let is_key = stack.last().is_some_and(|f| !f.list && f.wants_key);
            if caret > start && caret <= j {
                let path = stack.iter().skip(1).map(|f| f.own.clone()).collect();
                let top = stack.last();
                return Some(if is_key {
                    Spot::Key { path, start: start + 1, end, present: top.map(|f| f.keys.clone()).unwrap_or_default() }
                } else {
                    Spot::Value { path, key: top.filter(|f| !f.list).and_then(|f| f.key.clone()), start: start + 1, end }
                });
            }
            if let Some(top) = stack.last_mut().filter(|_| is_key) {
                let raw = source.get(start + 1..end).unwrap_or_default().to_string();
                top.key = Some(raw.clone());
                top.keys.push(raw);
            }
            i = j + 1;
            continue;
        }
        if i >= caret {
            break;
        }
        match b[i] {
            open @ (b'{' | b'[') => {
                let own = stack.last().map_or(String::new(), |t| if t.list { "[]".into() } else { t.key.clone().unwrap_or_default() });
                stack.push(Frame { list: open == b'[', own, key: None, wants_key: open == b'{', keys: Vec::new() });
            }
            b'}' | b']' => {
                stack.pop();
            }
            b',' => stack.iter_mut().last().into_iter().for_each(|t| t.wants_key = !t.list),
            b':' => stack.iter_mut().last().into_iter().for_each(|t| t.wants_key = false),
            _ => {}
        }
        i += 1;
    }
    None
}

fn schema_at<'a>(schema: &'a Value, path: &[String]) -> &'a Value {
    path.iter().fold(schema, |at, seg| if seg == "[]" { &at["items"] } else { &at["properties"][seg.as_str()] })
}

/// A schema's one type, "enum" for a choice, and nothing where any value will do.
pub fn schema_type(s: &Value) -> &str {
    if s["enum"].is_array() {
        return "enum";
    }
    match &s["type"] {
        Value::Array(a) => {
            let mut real = a.iter().filter_map(Value::as_str).filter(|t| *t != "null");
            match (real.next(), real.next()) {
                (Some(one), None) => one,
                _ => "",
            }
        }
        Value::String(t) => t,
        _ if s["properties"].is_object() => "object",
        _ => "",
    }
}

/// For a box of JSON: expressions and templates in its strings, and the schema's keys and choices.
pub fn json_completer(env: Rc<Env>, schema: Value) -> Completer {
    Rc::new(move |source, caret| {
        if let Some(at) = source.find(|c: char| !c.is_whitespace()).filter(|at| source[*at..].starts_with('=')) {
            return expression(&env, &source[at + 1..], caret.checked_sub(at + 1)?, at + 1);
        }
        match locate(source, caret)? {
            Spot::Key { path, start, end, present } => {
                let s = schema_at(&schema, &path);
                let partial = source.get(start..caret)?;
                let needed = |k: &str| list(s, "required").iter().any(|r| r == k);
                let detail = |p: &Value| {
                    let default = p.get("default").map(|d| format!("default {d}")).unwrap_or_default();
                    [text(p, "title"), schema_type(p), &default, text(p, "description")].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ")
                };
                let items = s["properties"].as_object()?.iter().filter(|(k, _)| *k == partial || !present.contains(k)).map(|(k, p)| Item::new(k, k, if needed(k) { "required" } else { "key" }, detail(p))).collect();
                let items = ranked(items, partial);
                (!items.is_empty()).then_some(Found { from: start, to: end, items })
            }
            Spot::Value { path, key, start, end } => {
                let content = source.get(start..caret)?;
                if content.starts_with('=') {
                    return expression(&env, source.get(start + 1..end)?, caret - start - 1, start + 1);
                }
                if let Some(found) = template(&env, source.get(start..end)?, caret - start, start) {
                    return Some(found);
                }
                let parent = schema_at(&schema, &path);
                let prop = key.as_ref().map_or(parent, |k| &parent["properties"][k.as_str()]);
                let mut items: Vec<Item> = list(prop, "enum").iter().filter_map(Value::as_str).map(|e| Item::new(e, e, "enum", "")).collect();
                if prop["x-source"] == "statePaths" {
                    items.extend(env.state_paths.iter().map(|p| Item::new(p, p, "key", "assigned by a Set state step")));
                }
                let items = ranked(items, content);
                (!items.is_empty()).then_some(Found { from: start, to: end, items })
            }
        }
    })
}

pub fn expression_completer(env: Rc<Env>) -> Completer {
    Rc::new(move |s, caret| expression(&env, s, caret, 0))
}
pub fn template_completer(env: Rc<Env>) -> Completer {
    Rc::new(move |s, caret| template(&env, s, caret, 0))
}

// ---- checking ----

/// Functions and settings an expression names that are not there.
pub fn lint_expression(env: &Env, expr: &str) -> Vec<String> {
    let code = STRINGS.replace_all(expr, |m: &regex::Captures| " ".repeat(m[0].len()));
    let mut out = Vec::new();
    if !env.functions.is_empty() {
        let unknown = CALL.captures_iter(&code).filter(|m| alone(&code, m.get(0).map_or(0, |w| w.start())) && !env.functions.iter().any(|f| f["name"] == m[1]));
        out.extend(unknown.map(|m| format!("Unknown function {}()", &m[1])));
    }
    for m in SETTING.captures_iter(&code).filter(|m| alone(&code, m.get(0).map_or(0, |w| w.start()))) {
        let path: Vec<&str> = m[1][1..].split('.').collect();
        if let Err(i) = walk(&env.settings, &path) {
            out.push(format!("settings.{} is not in this workflow's settings", path[..=i].join(".")));
        }
    }
    out
}

/// The same for every expression in a value.
pub fn lint(env: &Env, value: &Value) -> Vec<String> {
    let mut all = Vec::new();
    strings(value, &mut all);
    let mut out: Vec<String> = Vec::new();
    for s in all {
        let found = match s.strip_prefix('=') {
            Some(expr) => lint_expression(env, expr),
            None => TEMPLATE.captures_iter(s).flat_map(|m| lint_expression(env, &m[1])).collect(),
        };
        for w in found {
            if !out.contains(&w) {
                out.push(w);
            }
        }
    }
    out
}

/// What is wrong with a schema meant for structured output.
pub fn schema_problems(v: &Value) -> Vec<String> {
    const TYPES: [&str; 7] = ["object", "array", "string", "number", "integer", "boolean", "null"];
    fn check(s: &Value, place: &str, out: &mut Vec<String>) {
        let t = s.get("type");
        let fine = |t: &Value| t.as_str().is_some_and(|t| TYPES.contains(&t));
        if t.is_some_and(|t| !(fine(t) || t.as_array().is_some_and(|a| a.iter().all(fine)))) {
            out.push(format!("{place}: unknown type {}", s["type"]));
        }
        if t.is_none() && ["enum", "properties", "anyOf", "oneOf"].iter().all(|k| s.get(*k).is_none()) {
            out.push(format!("{place}: missing \"type\""));
        }
        match s.get("properties") {
            Some(Value::Object(props)) => {
                for (k, p) in props {
                    if p.is_object() { check(p, &format!("{place}.{k}"), out) } else { out.push(format!("{place}.{k}: must be a schema object")) }
                }
            }
            Some(_) => out.push(format!("{place}: \"properties\" must be an object")),
            None => {}
        }
        match s.get("required") {
            Some(Value::Array(names)) => out.extend(names.iter().map(said).filter(|r| s["properties"].get(r).is_none()).map(|r| format!("{place}: required \"{r}\" is not in properties"))),
            Some(_) => out.push(format!("{place}: \"required\" must be a list")),
            None => {}
        }
        if s["type"] == "array" {
            match s.get("items") {
                Some(items) if items.is_object() => check(items, &format!("{place}[]"), out),
                Some(_) => out.push(format!("{place}: \"items\" must be a schema object")),
                None => {}
            }
        }
    }
    if v.is_null() || is_expr(v) {
        return Vec::new();
    }
    if !v.is_object() {
        return vec!["The schema must be a JSON object.".into()];
    }
    let mut out = Vec::new();
    check(v, "schema", &mut out);
    if v.get("type").is_some_and(|t| t != "object") {
        out.push("Structured output expects the root \"type\": \"object\".".into());
    }
    out
}

/// One long line of an object or a list laid out a key to a line, so an expression reads like JSON.
pub fn laid_out(src: &str) -> String {
    if src.contains('\n') || src.chars().count() < 60 || !src.trim_start().starts_with(['{', '[']) {
        return src.into();
    }
    let mut out = String::new();
    let (mut depth, mut quote) = (0usize, None);
    let mut it = src.chars().peekable();
    while let Some(c) = it.next() {
        if let Some(q) = quote {
            out.push(c);
            if c == '\\' {
                out.extend(it.next());
            } else if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' | '`' => {
                quote = Some(c);
                out.push(c);
            }
            '{' | '[' | ',' if c != ',' || depth > 0 => {
                depth += (c != ',') as usize;
                out.push(c);
                out.push('\n');
                out.push_str(&"  ".repeat(depth));
                while it.next_if_eq(&' ').is_some() {}
            }
            '}' | ']' => {
                depth = depth.saturating_sub(1);
                out.truncate(out.trim_end().len());
                out.push('\n');
                out.push_str(&"  ".repeat(depth));
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    out
}

/// The keys the waits for an event read from it, as a schema for what is sent.
pub fn payload_schema(n: &Value, all: &[Value]) -> Option<Value> {
    let event = text(&n["config"], "event");
    if event.is_empty() {
        return None;
    }
    let mut words = Vec::new();
    all.iter().for_each(|n| strings(&n["config"], &mut words));
    let mut keys = Obj::new();
    for w in all.iter().filter(|w| w["type"] == "wait.event" && w["config"]["event"] == event) {
        let needle = format!("nodes.{}.", text(w, "id"));
        for s in &words {
            for (at, _) in s.match_indices(&needle) {
                let rest = &s[at + needle.len()..];
                let end = rest.find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '$'))).unwrap_or(rest.len());
                if IDENT.is_match(&rest[..end]) {
                    keys.insert(rest[..end].into(), json!({"description": format!("read by a wait for \"{event}\"")}));
                }
            }
        }
    }
    (!keys.is_empty()).then(|| json!({"type": "object", "properties": keys, "additionalProperties": true}))
}

// ---- which fields apply ----

/// Whether a field applies while the others are set as they are.
pub fn applies(field: &Value, config: &Value) -> bool {
    let w = &field["when"];
    if !w.is_object() {
        return true;
    }
    let v = said(&config[text(w, "key")]);
    let has = |key: &str| w[key].as_array().map(|a| a.iter().any(|x| *x == *v));
    has("in") != Some(false) && has("notIn") != Some(true)
}

/// Without the values of fields that do not apply. Nothing when there are none to drop.
pub fn without_stale(fields: &[Value], config: &Value) -> Option<Value> {
    let stale: Vec<&str> = fields.iter().filter(|f| config.get(text(f, "key")).is_some() && !applies(f, config)).map(|f| text(f, "key")).collect();
    if stale.is_empty() {
        return None;
    }
    let mut next = config.clone();
    stale.into_iter().for_each(|k| super::model::put(&mut next, k, None));
    Some(next)
}

/// A step's name for a list of them, and its kind.
pub fn node_options(all: &[Value], own: Option<&str>) -> Vec<(String, String, String)> {
    all.iter().filter(|n| own.is_none_or(|o| n["id"] != o)).map(|n| (text(n, "id").into(), meta::name_of(n, None), text(n, "type").into())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Base {
        Base {
            def: Rc::new(json!({
                "nodes": [
                    {"id": "load", "type": "tool", "name": "Load it", "config": {"args": {"id": "=input.leadId"}}},
                    {"id": "keep", "type": "set", "config": {"ops": [{"path": "lead.name", "value": "=last.name"}, {"path": "tries", "op": "inc"}]}},
                    {"id": "my-step", "type": "compute", "config": {"value": {"total": "=1 + 1"}}},
                    {"id": "each", "type": "foreach", "config": {"items": "=nodes.load.rows"}},
                    {"id": "w", "type": "wait.event", "config": {"event": "done"}}
                ],
                "edges": [{"source": "load", "target": "keep"}, {"source": "keep", "target": "each"}, {"source": "each", "target": "load"}],
                "triggers": [{"id": "t", "type": "event", "event": "lead.new"}]
            })),
            settings: Rc::new(json!({"crm": {"server": "mawared", "on": true}, "retries": 3})),
            meta: Rc::new(json!({
                "functions": [{"name": "len", "signature": "len(x)", "description": "How many"}, {"name": "lower", "signature": "lower(s)", "description": ""}],
                "locals": {"foreach.input": [{"name": "item", "description": "One of them"}]},
                "outputs": {"tool": {"dynamic": "What the tool returns"}},
                "events": {"lead.new": [{"name": "owner", "description": "Who has it"}]}
            })),
            simulation: Some(Rc::new(json!({"steps": [{"nodeId": "load", "kind": "done", "output": {"rows": [{"id": 7}], "count": 1}}], "instance": {"state": {"tries": 4}}}))),
        }
    }
    fn env() -> Env {
        let b = base();
        b.field(&nodes(&b.def)[1], nodes(&b.def), "ops")
    }
    fn at(env: &Env, marked: &str) -> Option<(usize, usize, Vec<String>)> {
        let caret = marked.find('|').unwrap();
        expression(env, &marked.replace('|', ""), caret, 0).map(|f| (f.from, f.to, f.items.into_iter().map(|i| i.insert).collect()))
    }

    #[test]
    fn a_name_is_finished_from_what_the_run_has_there() {
        let env = env();
        assert_eq!(at(&env, "se|").unwrap().2, ["settings"]);
        assert_eq!(at(&env, "l|").unwrap().2[..3], ["last", "len(", "lower("]);
        assert_eq!(at(&env, "settings.crm.s|erver == 1").unwrap(), (13, 19, vec!["server".into()]), "it takes the rest of the word with it");
        assert_eq!(at(&env, "nodes.load.|").unwrap().2, ["rows", "count"], "from the last simulation");
        assert_eq!(at(&env, "state.|").unwrap().2, ["lead", "tries"]);
        assert_eq!(at(&env, "input.|").unwrap().2, ["leadId", "owner"], "what the steps read, and what the trigger brings");
        let (from, _, items) = at(&env, "nodes.|").unwrap();
        assert_eq!((from, &items[0], &items[2]), (5, &".load".to_string(), &"[\"my-step\"]".to_string()), "a key in brackets takes the point's place");
        for nothing in ["|", "\"se|", "f().x|", "1.2|", "settings.retries.|", "retries.|"] {
            assert_eq!(at(&env, nothing), None, "{nothing}");
        }
    }

    #[test]
    fn templates_and_json_are_finished_too() {
        let env = env();
        let t = "Hi {{ settings.re }} there";
        assert_eq!(template(&env, t, 17, 0).unwrap().items[0].insert, "retries");
        assert_eq!(template(&env, t, 25, 0), None, "past its end is only text");
        let complete = json_completer(Rc::new(env), json!({"type": "object", "required": ["path"], "properties": {"path": {"type": "string", "x-source": "statePaths"}, "op": {"enum": ["set", "inc"]}, "list": {"type": "array", "items": {"properties": {"deep": {"type": "number", "default": 2}}}}}}));
        let at = |marked: &str| complete(&marked.replace('|', ""), marked.find('|').unwrap()).map(|f| f.items.into_iter().map(|i| (i.insert, i.kind)).collect::<Vec<_>>());
        assert_eq!(at("{\"|\"").unwrap(), [("path".into(), "required"), ("op".into(), "key"), ("list".into(), "key")]);
        assert_eq!(at("{\"path\": \"x\", \"|\"}").unwrap().len(), 2, "not what is there already");
        assert_eq!(at("{\"op\": \"i|\"}").unwrap(), [("inc".into(), "enum")]);
        assert_eq!(at("{\"path\": \"tr|\"}").unwrap(), [("tries".into(), "key")]);
        assert_eq!(at("{\"list\": [{\"|\": 1}]}").unwrap(), [("deep".into(), "key")]);
        assert_eq!(at("{\"path\": \"=settings.retr|\"}").unwrap()[0].0, "retries");
        assert_eq!(at("=settings.retr|").unwrap()[0].0, "retries");
        assert_eq!(at("{\"a\": 1|}"), None);
    }

    #[test]
    fn each_place_sees_its_own_names() {
        let b = base();
        let names = |s: Scope| b.scope(&s).roots.keys().cloned().collect::<Vec<_>>().join(" ");
        assert_eq!((names(Scope::Schedule), names(Scope::Poll), names(Scope::Webhook)), ("settings".into(), "settings result item".into(), "settings body headers".into()));
        let env = b.scope(&Scope::Event("lead.new".into()));
        assert_eq!(references(&env).iter().map(|r| r.path.as_str()).collect::<Vec<_>>()[..2], ["event", "event.owner"]);
        let each = b.field(&nodes(&b.def)[3], nodes(&b.def), "input");
        assert_eq!(each.roots["item"], json!({"id": 7}), "one of what it goes over");
        let up = references(&each);
        assert!(up.iter().any(|r| r.path == "nodes.load.count" && r.group == "Step: Load it (tool)") && !up.iter().any(|r| r.path.starts_with("nodes[")), "only steps that ran before it");
    }

    #[test]
    fn what_is_not_there_is_said_once() {
        let env = env();
        assert_eq!(lint(&env, &json!({"a": "=nope(settings.crm.server)", "b": ["{{ settings.gone.x }}", "=settings.gone"], "c": "settings.no"})), ["Unknown function nope()", "settings.gone is not in this workflow's settings"]);
        assert!(lint(&env, &json!("=\"nope(\" + my.settings.gone + len(x)")).is_empty());
        assert_eq!(resolve(&json!("=settings.crm.server"), &env.settings), Ok("mawared".into()));
        assert_eq!(resolve(&json!("=settings.crm.on"), &env.settings), Err("settings.crm.on is not text".into()));
        assert_eq!(resolve(&json!("=state.x"), &env.settings), Err("=state.x is only known at run time".into()));
        assert_eq!(resolve(&json!(""), &env.settings), Err("not set".into()));
    }

    #[test]
    fn schemas_fields_and_long_lines() {
        assert_eq!(schema_problems(&json!({"type": "object", "properties": {"a": {}, "b": {"type": "wat"}}, "required": ["c"]})), ["schema.a: missing \"type\"", "schema.b: unknown type \"wat\"", "schema: required \"c\" is not in properties"]);
        assert!(schema_problems(&json!("=settings.x")).is_empty());
        assert_eq!((schema_type(&json!({"type": ["string", "null"]})), schema_type(&json!({"type": ["string", "number"]}))), ("string", ""));
        let f = json!({"key": "x", "when": {"key": "mode", "in": ["a", ""]}});
        assert!(applies(&f, &json!({})) && applies(&f, &json!({"mode": "a"})) && !applies(&f, &json!({"mode": "b"})));
        assert_eq!(without_stale(&[f.clone()], &json!({"mode": "b", "x": 1})), Some(json!({"mode": "b"})));
        assert_eq!(without_stale(&[f], &json!({"mode": "a", "x": 1})), None);
        assert_eq!(laid_out("{ repo: input.repo, list: [1, 2], text: \"a, b\", number: input.number, x: 1 }"), "{\n  repo: input.repo,\n  list: [\n    1,\n    2\n  ],\n  text: \"a, b\",\n  number: input.number,\n  x: 1\n}");
        assert_eq!(laid_out("{ a: 1 }"), "{ a: 1 }");
        let all = [json!({"id": "e", "type": "emit", "config": {"event": "done"}}), json!({"id": "w", "type": "wait.event", "config": {"event": "done"}}), json!({"id": "x", "config": {"a": "=nodes.w.ok && nodes.w.id"}})];
        assert_eq!(payload_schema(&all[0], &all).unwrap()["properties"].as_object().unwrap().keys().collect::<Vec<_>>(), ["ok", "id"]);
    }
}
