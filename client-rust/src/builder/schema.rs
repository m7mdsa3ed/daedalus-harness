//! A value drawn as a form from its JSON schema: a list of its fields with what each holds, and the
//! one that is open to be changed. Without a schema every value says its own kind.

use super::{
    bits::hint,
    chooser::{self, Face},
    code::{Lang, shown},
    completion::{self, Completer, Env, Scope, lint, lint_expression, schema_type},
    designer,
    form::{self, Choice, Style, choose, quiet},
    ink::Ink,
    model::{Obj, text},
    sources::{self, tool},
    state::META,
    values::{Ctx, Put, as_text, expression, figure, flag, flip, json as json_box, leaf, link, square, warnings, whole, words},
};
use crate::{
    chips::press,
    coming, i,
    pages::fetch,
    theme::{MONO, mix, px},
    ui::{self, Button, Dim, Glyph, Look, Switch, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::rc::Rc;

// ---- reading a schema ----

/// The keys that say which of several a value is, and what they hold.
fn consts(s: &Value) -> Vec<(&String, &Value)> {
    s["properties"].as_object().into_iter().flatten().filter_map(|(k, p)| Some((k, p.get("const")?))).collect()
}

fn variants(s: &Value) -> &[Value] {
    s["oneOf"].as_array().map_or(&[], Vec::as_slice)
}

/// Which of several a value is.
pub fn variant(all: &[Value], value: Option<&Value>) -> Option<usize> {
    let v = value.filter(|v| v.is_object())?;
    all.iter().position(|s| {
        let c = consts(s);
        !c.is_empty() && c.iter().all(|(k, x)| v.get(k.as_str()) == Some(*x))
    })
}

/// What a value starts as: what is fixed, what is the default, and every key that is needed.
pub fn first_value(s: &Value) -> Option<Value> {
    if s.is_null() {
        return None;
    }
    if let Some(v) = s.get("const").or_else(|| s.get("default")) {
        return Some(v.clone());
    }
    match text(s, "x-kind") {
        "schema" => return Some(json!({"type": "object", "properties": {}})),
        "toolArgs" => return Some(json!({})),
        _ => {}
    }
    if let Some(one) = variants(s).first() {
        return first_value(one);
    }
    if let Some(one) = s["enum"].get(0) {
        return Some(one.clone());
    }
    Some(match schema_type(s) {
        "object" => {
            let mut out = Obj::new();
            for k in s["required"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                out.insert(k.into(), first_value(&s["properties"][k]).unwrap_or_else(|| json!("")));
            }
            for (k, v) in consts(s) {
                out.insert(k.clone(), v.clone());
            }
            out.into()
        }
        "array" => json!([]),
        "boolean" => json!(false),
        "number" | "integer" => json!(0),
        _ => json!(""),
    })
}

/// Drawn as a group of its own and not as one box.
fn composite(s: &Value) -> bool {
    matches!(text(s, "x-kind"), "schema" | "toolArgs") || !variants(s).is_empty() || matches!(schema_type(s), "object" | "array")
}

pub fn plain(v: &Value) -> String {
    v.as_str().map_or_else(|| v.to_string(), str::to_string)
}

fn type_name(s: &Value) -> &str {
    match text(s, "x-kind") {
        "expression" => return "expression",
        "schema" => return "schema",
        "toolArgs" => return "arguments",
        "template" | "textarea" => return "text",
        _ => {}
    }
    if s["oneOf"].is_array() {
        return "one of";
    }
    match schema_type(s) {
        "enum" => "choice",
        "array" => "list",
        "boolean" => "yes/no",
        "" => "any",
        t => t,
    }
}

/// A value the schema itself suggests: an example, a default, or a skeleton that is filled in.
pub fn example(s: &Value, depth: usize) -> Option<Value> {
    if s.is_null() || depth > 6 {
        return None;
    }
    if let Some(v) = s["examples"].get(0).or_else(|| s.get("default")).or_else(|| s.get("const")).or_else(|| s["enum"].get(0)) {
        return Some(v.clone());
    }
    if let Some(one) = variants(s).first() {
        return example(one, depth + 1);
    }
    match text(s, "x-kind") {
        "expression" => return Some(json!("nodes.step.field")),
        "template" => return Some(json!("Hello {{ input.name }}")),
        _ => {}
    }
    Some(match schema_type(s) {
        "object" => Value::Object(s["properties"].as_object().into_iter().flatten().filter_map(|(k, p)| Some((k.clone(), example(p, depth + 1)?))).collect()),
        "array" => example(&s["items"], depth + 1).map_or(json!([]), |v| json!([v])),
        "boolean" => json!(true),
        "number" | "integer" => json!(1),
        _ => json!(s["title"].as_str().map_or("text".to_string(), |t| format!("<{}>", t.to_lowercase()))),
    })
}

pub fn clipped(s: &str, most: usize) -> String {
    if s.chars().count() > most { format!("{}...", s.chars().take(most - 3).collect::<String>()) } else { s.into() }
}

fn some_of(n: usize, one: &str) -> String {
    ui::plural(n, one)
}

/// What a field holds now, in a few words, and whether that is nothing.
fn holds(s: &Value, v: Option<&Value>) -> (String, bool) {
    let Some(v) = v.filter(|v| **v != "") else {
        return (s.get("default").map_or("not set".into(), |d| format!("default {}", plain(d))), true);
    };
    let words = match v {
        Value::Array(a) => some_of(a.len(), "item"),
        Value::Object(o) => variant(variants(s), Some(v)).and_then(|n| variants(s)[n]["title"].as_str().map(str::to_string)).unwrap_or_else(|| some_of(o.len(), "field")),
        Value::Bool(b) => if *b { "yes" } else { "no" }.into(),
        Value::String(t) if t.starts_with('=') => t.clone(),
        other => clipped(&plain(other), 40),
    };
    (words, false)
}

fn item_title(item: &Value, s: &Value, n: usize) -> String {
    let one = variant(variants(s), Some(item)).map(|n| &variants(s)[n]).unwrap_or(s);
    let kind = one["title"].as_str().or(s["title"].as_str()).unwrap_or("Item");
    if let Some(name) = ["name", "id", "port", "path", "key"].iter().map(|k| text(item, k)).find(|n| !n.is_empty()) {
        return format!("{kind} \u{b7} {name}");
    }
    match item {
        Value::String(s) => s.clone(),
        Value::Number(x) => x.to_string(),
        _ => format!("{kind} {}", n + 1),
    }
}

/// One more of a list. An empty id is given one that is not taken: event1, poll2...
pub fn new_item(s: &Value, there: &[Value]) -> Value {
    let mut v = first_value(s).unwrap_or(Value::Null);
    if v["id"] == "" {
        let base = v["type"].as_str().unwrap_or("item").to_string();
        let n = (1..).find(|n| !there.iter().any(|e| e["id"] == format!("{base}{n}"))).unwrap_or(1);
        v["id"] = json!(format!("{base}{n}"));
    }
    v
}

const ADVANCED: &str = "Advanced";

/// The fields by the section they name, in the order the sections come. What has none is first and
/// the advanced ones are last.
fn sections(props: &Obj) -> Vec<(String, Vec<String>)> {
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    for (k, s) in props.iter().filter(|(_, s)| s.get("const").is_none()) {
        let name = text(s, "x-section");
        match out.iter_mut().find(|g| g.0 == name) {
            Some(g) => g.1.push(k.clone()),
            None => out.push((name.into(), vec![k.clone()])),
        }
    }
    out.sort_by_key(|g| if g.0.is_empty() { 0 } else if g.0 == ADVANCED { 2 } else { 1 });
    out
}

// ---- marks ----

fn named_glyph(name: &str) -> Option<Glyph> {
    Some(match name {
        "ban" => i!("ban"),
        "calendar-clock" => i!("calendar-clock"),
        "calendar-range" => i!("calendar-range"),
        "clock" => i!("clock"),
        "database" => i!("database"),
        "file" => i!("file"),
        "git-branch" => i!("git-branch"),
        "globe" => i!("globe"),
        "key-round" => i!("key-round"),
        "list-ordered" => i!("list-ordered"),
        "message-square" => i!("message-square"),
        "mouse-pointer-click" => i!("mouse-pointer-click"),
        "plug" => i!("plug"),
        "radio-tower" => i!("radio-tower"),
        "refresh-cw" => i!("refresh-cw"),
        "rotate-ccw" => i!("rotate-ccw"),
        "sparkles" => i!("sparkles"),
        "timer" => i!("timer"),
        "webhook" => i!("webhook"),
        "workflow" => i!("workflow"),
        _ => return None,
    })
}

/// A choice's mark, from the words it is said in.
fn worded_glyph(said: &str) -> Glyph {
    let said = said.to_lowercase();
    let of: &[(&[&str], Glyph)] = &[
        (&["webhook", "http", "post", "url", "request"], i!("webhook")),
        (&["schedul", "cron", "cadence", "interval", "every", "time", "delay", "wait"], i!("clock")),
        (&["manual", "hand", "button", "click", "start"], i!("mouse-pointer-click")),
        (&["event", "signal", "emit", "listen"], i!("radio-tower")),
        (&["hmac", "sign", "secret", "key", "token", "auth", "bearer", "password"], i!("key-round")),
        (&["thread", "chat", "message", "session", "agent", "prompt"], i!("message-square")),
        (&["git", "commit", "branch", "repo", "pull"], i!("git-branch")),
        (&["file", "path", "dir", "folder"], i!("file")),
        (&["state", "store", "database", "db", "sql"], i!("database")),
        (&["none", "off", "disable", "never", "skip"], i!("ban")),
        (&["new", "create", "fresh", "add"], i!("sparkles")),
        (&["run", "flow", "step", "workflow"], i!("workflow")),
    ];
    of.iter().find(|(words, _)| words.iter().any(|w| said.contains(w))).map_or(i!("circle-dot"), |x| x.1)
}

fn type_glyph(s: &Value) -> Glyph {
    named_glyph(text(s, "x-icon")).unwrap_or_else(|| match type_name(s) {
        "expression" => i!("code"),
        "schema" => i!("list-tree"),
        "arguments" | "object" => i!("braces"),
        "one of" => i!("shapes"),
        "choice" => i!("square-check-big"),
        "list" => i!("list"),
        "yes/no" => i!("toggle-left"),
        "number" | "integer" => i!("hash"),
        _ => i!("type"),
    })
}

// ---- small parts ----

/// An example to click, which fills the field with it.
pub fn chip(id: impl Into<ElementId>, words: String, ink: &Ink, take: Option<impl Fn(&mut Window, &mut App) + 'static>) -> Stateful<Div> {
    let c = ink.c;
    div()
        .id(id)
        .max_w_full()
        .truncate()
        .px(px(6.))
        .py(px(1.))
        .rounded(px(6.))
        .bg(c.muted)
        .font_family(MONO)
        .text_size(px(10.5))
        .line_height(px(16.))
        .text_color(ink.soft)
        .child(words)
        .when_some(take, |d, take| press::stop(d, &c).role(Role::Button).cursor_pointer().hover(move |s| s.border_color(c.tint).text_color(c.foreground)).tooltip(ui::tip_of("Insert this example")).on_click(move |_, window, cx| take(window, cx)))
}

pub fn bulb(words: impl Into<SharedString>, ink: &Ink) -> Div {
    row().items_start().gap(px(6.)).child(div().pt(px(2.)).child(icon(i!("lightbulb"), 12., ink.c.muted_fg))).child(hint(words, ink).min_w_0().text_size(px(11.)).line_height(px(15.5)))
}

/// What a field is for, how it is filled in, and examples to start from.
fn guide(key: &str, s: &Value, put: Option<Put>, ink: &Ink) -> Option<Div> {
    let examples = s["examples"].as_array().map_or(&[][..], Vec::as_slice);
    let (about, how) = (text(s, "description"), text(s, "x-hint"));
    (!about.is_empty() || !how.is_empty() || !examples.is_empty()).then(|| {
        col().gap(px(4.)).when(!about.is_empty(), |d| d.child(hint(about.to_string(), ink).text_size(px(11.5)).line_height(px(16.)))).when(!how.is_empty(), |d| d.child(bulb(how.to_string(), ink))).when(!examples.is_empty(), |d| {
            d.child(row().flex_wrap().gap(px(4.)).child(hint("e.g.", ink).text_size(px(10.5))).children(examples.iter().take(4).enumerate().map(|(n, ex)| {
                let take = put.clone().map(|put| {
                    let ex = ex.clone();
                    move |window: &mut Window, cx: &mut App| put(Some(ex.clone()), window, cx)
                });
                chip(SharedString::from(format!("{key}-eg{n}")), clipped(&plain(ex), 40), ink, take)
            })))
        })
    })
}

fn heading(title: &str, count: Option<usize>, about: &str, glyph: Option<Glyph>, ink: &Ink) -> Div {
    let c = ink.c;
    col()
        .min_w_0()
        .gap(px(2.))
        .px(px(4.))
        .child(
            row()
                .min_w_0()
                .gap(px(6.))
                .text_size(px(10.5))
                .line_height(px(15.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(ink.soft)
                .children(glyph.map(|g| icon(g, 12., c.muted_fg)))
                .child(div().min_w_0().truncate().child(title.to_uppercase()))
                .children(count.map(|n| div().px(px(4.)).rounded(px(4.)).bg(c.muted).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(n.to_string()))),
        )
        .when(!about.is_empty(), |d| d.child(hint(about.to_string(), ink).text_size(px(11.)).line_height(px(15.))))
}

pub fn adder(id: impl Into<ElementId>, words: impl Into<SharedString>, ink: &Ink) -> Button {
    let line = ink.line_strong;
    button(id, words).glyph(i!("plus")).look(Look::Outline).h(px(32.)).text_size(px(12.)).font_weight(FontWeight::NORMAL).border_dashed().border_color(line)
}

pub struct Card {
    pub value: String,
    pub label: String,
    pub about: String,
    pub badge: &'static str,
    pub glyph: String,
}

/// A few choices side by side, each with what it means. The arrows go from one to the next.
pub fn cards(key: &str, name: &str, all: Vec<Card>, now: &str, take: Rc<dyn Fn(String, &mut Window, &mut App)>, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = ctx.ink;
    let c = ink.c;
    let told = all.iter().any(|x| !x.about.is_empty());
    let across = if told { if ctx.wide > 512. { 2 } else { 1 } } else if ctx.wide > 448. { 3 } else { 2 };
    let focus = window.use_keyed_state(SharedString::from(format!("{key}-focus")), cx, |_, cx| cx.focus_handle().tab_stop(true)).read(cx).clone();
    let held = focus.is_focused(window);
    let (values, at) = (all.iter().map(|x| x.value.clone()).collect::<Vec<_>>(), all.iter().position(|x| x.value == now));
    let walk = take.clone();
    div()
        .id(SharedString::from(key.to_string()))
        .role(Role::RadioGroup)
        .aria_label(SharedString::from(name.to_string()))
        .track_focus(&focus)
        // The one that is chosen says it otherwise.
        .when(at.is_none(), |d| d.rounded(px(9.)).focus_visible(move |s| s.shadow(ui::ring_in(&c))))
        .w_full()
        .min_w_0()
        .grid()
        .grid_cols(across)
        .gap(px(6.))
        .on_key_down(move |e, window, cx| {
            let by = match e.keystroke.key.as_str() {
                "down" | "right" => 1,
                "up" | "left" => values.len() - 1,
                _ => return,
            };
            cx.stop_propagation();
            walk(values[(at.unwrap_or(0) + by) % values.len()].clone(), window, cx)
        })
        .children(all.into_iter().enumerate().map(|(n, x)| {
            let on = x.value == now;
            let glyph = named_glyph(&x.glyph).unwrap_or_else(|| worded_glyph(&format!("{} {}", x.label, x.value)));
            let (take, value, focus) = (take.clone(), x.value.clone(), focus.clone());
            row()
                .id(("card", n))
                .role(Role::RadioButton)
                .aria_selected(on)
                .items_start()
                .min_w_0()
                .gap(px(10.))
                .px(px(10.))
                .py(px(8.))
                .rounded(px(9.))
                .border_1()
                .cursor_pointer()
                .map(|d| if on { d.border_color(c.tint).bg(mix(c.tint, 9., c.card)).shadow(vec![BoxShadow::new(px(0.), px(0.), if held { ink.accent_soft } else { c.tint }).spread_radius(px(if held { 3. } else { 1. }))]) } else { d.border_color(c.border).bg(c.card).hover(move |s| s.border_color(ink.line_strong).bg(c.hover)) })
                .child(row().flex_shrink_0().justify_center().size(px(28.)).rounded(px(7.)).bg(if on { c.tint } else { c.muted }).child(icon(glyph, 14., if on { c.background } else { ink.soft })))
                .child(
                    col()
                        .flex_1()
                        .min_w_0()
                        .gap(px(2.))
                        .child(row().min_w_0().gap(px(6.)).child(div().min_w_0().truncate().text_size(px(12.5)).font_weight(FontWeight::MEDIUM).child(x.label)).when(!x.badge.is_empty(), |d| d.child(div().flex_shrink_0().px(px(4.)).rounded(px(4.)).bg(c.muted).text_size(px(9.5)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(x.badge.to_uppercase()))))
                        .when(!x.about.is_empty(), |d| d.child(hint(x.about, &ink).line_clamp(2).text_size(px(11.)).line_height(px(15.)))),
                )
                .child(row().flex_shrink_0().justify_center().mt(px(2.)).size(px(14.)).rounded_full().border_1().border_color(if on { c.tint } else { ink.line_strong }).when(on, |d| d.bg(c.tint).child(div().size(px(6.)).rounded_full().bg(c.card))))
                .on_click(move |_, window, cx| {
                    window.focus(&focus, cx);
                    take(value.clone(), window, cx)
                })
        }))
        .into_any_element()
}

// ---- one value ----

/// A value to draw, and everything that decides how.
#[derive(Clone)]
pub struct Edit<'a> {
    pub key: String,
    pub schema: &'a Value,
    pub value: Option<&'a Value>,
    pub put: Put,
    pub ctx: Ctx,
    /// It is read as it stands, so nothing in it is an expression.
    pub fixed: bool,
    /// What the values beside it hold: a list of tools depends on the server next to it.
    pub around: Option<&'a Value>,
    /// What each of a list can read, where they are not all the same.
    pub scope: Option<fn(&Value) -> Scope>,
    /// It is never one expression as a whole. Its parts may be.
    pub parts: bool,
    pub says: String,
    /// Drawn without a frame of its own.
    pub bare: bool,
}

impl<'a> Edit<'a> {
    pub fn new(key: impl Into<String>, schema: &'a Value, value: Option<&'a Value>, put: Put, ctx: &Ctx) -> Self {
        Self { key: key.into(), schema, value, put, ctx: ctx.clone(), fixed: false, around: None, scope: None, parts: false, says: String::new(), bare: false }
    }
}

/// A value of an object. Nothing takes the key away.
fn keyed(obj: &Obj, key: &str, put: &Put) -> Put {
    let (obj, key, put) = (obj.clone(), key.to_string(), put.clone());
    Rc::new(move |v, window, cx| {
        let mut next = obj.clone();
        match v {
            Some(v) => {
                next.insert(key.clone(), v);
            }
            None => {
                next.shift_remove(&key);
            }
        }
        put(Some(next.into()), window, cx)
    })
}

pub fn value(mut e: Edit, window: &mut Window, cx: &mut App) -> AnyElement {
    let s = e.schema;
    e.fixed |= s["x-fixed"] == true;
    e.parts |= s["x-literal"] == true;
    if s.get("const").is_some() {
        return Empty.into_any_element();
    }
    let (key, v, put, ctx) = (e.key.clone(), e.value, e.put.clone(), e.ctx.clone());
    match text(s, "x-kind") {
        "expression" => return bare_expression(&key, v, "event.line != null", put, &ctx, window, cx),
        kind @ ("template" | "textarea") => {
            let long = (kind == "textarea").then_some(2);
            let (inner, says) = (put.clone(), e.says.clone());
            return leaf(&key, v, &ctx, e.fixed, true, put, window, cx, |window, cx| words(&key, v, &says, long, &ctx, inner, window, cx)).into_any_element();
        }
        "schema" => {
            let inner = put.clone();
            return whole(&key, v, &ctx, e.fixed, None, put, window, cx, |window, cx| {
                if designer::covers(v, 0) {
                    designer::designer(&key, v, inner, &ctx, window, cx)
                } else {
                    hint("This schema uses keys the form builder does not draw ($ref, anyOf, ...). Edit it in the JSON view; its reference lists every key the builder understands.", &ctx.ink).p(px(12.)).rounded(px(9.)).bg(ctx.ink.c.well).into_any_element()
                }
            });
        }
        "toolArgs" => return arguments(e, window, cx),
        _ => {}
    }
    if !variants(s).is_empty() {
        return one_of(e, window, cx);
    }
    let inner = put.clone();
    let simple = |control: Box<dyn FnOnce(&mut Window, &mut App) -> AnyElement + '_>, window: &mut Window, cx: &mut App| leaf(&key, v, &ctx, e.fixed, false, put.clone(), window, cx, control).into_any_element();
    let default = s.get("default");
    let source = text(s, "x-source");
    if !source.is_empty() {
        let on = e.around.zip(s["x-dependsOn"].as_str()).and_then(|(a, k)| a.get(k));
        return simple(
            Box::new(|window, cx| {
                let found = sources::options(source, on, &ctx, cx);
                chooser::field(format!("{key}-pick"), &as_text(v), found.all, Face { small: true, none: found.none, coming: found.coming, ..Default::default() }, Rc::new(move |v, window, cx| inner(v.map(Value::from), window, cx)), &ctx.ink, window, cx)
            }),
            window,
            cx,
        );
    }
    match schema_type(s) {
        "enum" => simple(Box::new(|window, cx| choice(&key, s, v, inner, &ctx, window, cx)), window, cx),
        "boolean" => {
            let on = v.map_or(default == Some(&json!(true)), |v| *v == true);
            let id = SharedString::from(format!("{key}-switch"));
            simple(Box::new(move |_, _| row().h(px(32.)).child(Switch::new(id).checked(on).on_click(move |on, window, cx| inner(Some(json!(on)), window, cx))).into_any_element()), window, cx)
        }
        "number" | "integer" => simple(Box::new(|window, cx| figure(&key, v, &as_text(default), inner, &ctx.ink, window, cx)), window, cx),
        "string" => {
            let says = default.map(plain).unwrap_or_else(|| e.says.clone());
            simple(Box::new(|window, cx| words(&key, v, &says, None, &ctx, inner, window, cx)), window, cx)
        }
        "object" => whole(&key.clone(), v, &ctx.clone(), e.fixed || e.parts, None, put.clone(), window, cx, move |window, cx| object(e, None, window, cx)),
        "array" => whole(&key.clone(), v, &ctx.clone(), e.fixed || e.parts, None, put.clone(), window, cx, move |window, cx| list(e, window, cx)),
        _ => any(e, window, cx),
    }
}

/// An expression where nothing else can stand, kept without its `=`.
pub fn bare_expression(key: &str, v: Option<&Value>, says: &str, put: Put, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let had = v.and_then(Value::as_str).unwrap_or_default().trim_start_matches('=').to_string();
    let wrong = if had.is_empty() { Vec::new() } else { lint_expression(&ctx.env, &had) };
    let pick = put.clone();
    col()
        .w_full()
        .min_w_0()
        .gap(px(4.))
        .child(row().items_start().min_w_0().gap(px(4.)).child(div().flex_1().min_w_0().child(expression(key, v, says, true, ctx, put, window, cx))).child(link(key, ctx, false, move |path, window, cx| {
            pick(Some(json!(if had.trim().is_empty() { path } else { format!("{had} {path}") })), window, cx)
        })))
        .children(warnings(&wrong, &ctx.ink))
        .into_any_element()
}

fn choice(key: &str, s: &Value, v: Option<&Value>, put: Put, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let all = s["enum"].as_array().map_or(&[][..], Vec::as_slice);
    let known = v.is_none_or(|v| all.contains(v));
    let default = s.get("default").cloned();
    let said = |v: &Value| v.to_string();
    let unset = default.as_ref().map_or("(not set)".to_string(), |d| format!("(default: {})", plain(d)));
    if known && (2..=6).contains(&all.len()) {
        let now = v.or(default.as_ref()).map(said).unwrap_or_default();
        let made = all
            .iter()
            .enumerate()
            .map(|(n, o)| Card { value: said(o), label: plain(o), about: s["x-enumDescriptions"][n].as_str().unwrap_or_default().into(), badge: if default.as_ref() == Some(o) { "default" } else { "" }, glyph: String::new() })
            .collect();
        let take = Rc::new(move |v: String, window: &mut Window, cx: &mut App| {
            let next = serde_json::from_str::<Value>(&v).ok();
            put(next.filter(|v| Some(v) != default.as_ref()), window, cx)
        });
        return cards(&format!("{key}-cards"), s["title"].as_str().unwrap_or("Choice"), made, &now, take, ctx, window, cx);
    }
    let ways = std::iter::once(Choice::new("", unset.clone())).chain(v.filter(|_| !known).map(|v| Choice::new(said(v), plain(v)))).chain(all.iter().map(|o| Choice::new(said(o), plain(o)))).collect();
    choose(format!("{key}-choice"), &v.map(said).unwrap_or_default(), &unset, ways, Style::default().small(), Rc::new(move |v, window, cx| put(serde_json::from_str(&v).ok(), window, cx)), &ctx.ink)
}

// ---- a value of any kind ----

const KINDS: &[(&str, &str)] = &[("text", "Text"), ("number", "Number"), ("boolean", "Yes / no"), ("list", "List"), ("object", "Object"), ("expr", "Expression"), ("null", "null")];

fn kind_of(v: Option<&Value>, fixed: bool) -> Option<&'static str> {
    Some(match v? {
        Value::Null => "null",
        Value::String(s) if s.starts_with('=') && !fixed => "expr",
        Value::String(_) => "text",
        Value::Number(_) => "number",
        Value::Bool(_) => "boolean",
        Value::Array(_) => "list",
        Value::Object(_) => "object",
    })
}

fn any(e: Edit, window: &mut Window, cx: &mut App) -> AnyElement {
    let picked = super::values::kept(format!("{}-kind", e.key), window, cx, |_, _| None::<String>);
    let kind = kind_of(e.value, e.fixed).map(str::to_string).or_else(|| picked.read(cx).clone()).unwrap_or_default();
    let (key, v, put, ctx) = (e.key.clone(), e.value, e.put.clone(), e.ctx.clone());
    let ways = KINDS.iter().filter(|k| k.0 != "expr" || !e.fixed).map(|k| Choice::new(k.0, k.1)).collect();
    let set = put.clone();
    let kinds = choose(
        format!("{key}-kinds"),
        &kind,
        "Choose\u{2026}",
        ways,
        Style::default().small(),
        Rc::new(move |k, window, cx| {
            let first = match k.as_str() {
                "text" => Some(json!("")),
                "number" => Some(json!(0)),
                "boolean" => Some(json!(false)),
                "list" => Some(json!([])),
                "object" => Some(json!({})),
                "null" => Some(Value::Null),
                _ => None,
            };
            picked.update(cx, |p, cx| {
                *p = Some(k);
                cx.notify();
            });
            set(first, window, cx)
        }),
        &ctx.ink,
    );
    let inline = match kind.as_str() {
        "text" => {
            let put = put.clone();
            words(&key, v, "", None, &ctx, Rc::new(move |v, window, cx| put(Some(v.unwrap_or_else(|| json!(""))), window, cx)), window, cx)
        }
        "number" => figure(&key, v, "", put.clone(), &ctx.ink, window, cx),
        "boolean" => {
            let put = put.clone();
            row().h(px(32.)).child(Switch::new(SharedString::from(format!("{key}-switch"))).checked(v == Some(&json!(true))).on_click(move |on, window, cx| put(Some(json!(on)), window, cx))).into_any_element()
        }
        "expr" => expression(&key, v, "nodes.step.field", false, &ctx, put.clone(), window, cx),
        _ => Empty.into_any_element(),
    };
    let wrong = if e.fixed || !matches!(kind.as_str(), "expr" | "text") { Vec::new() } else { v.map(|v| lint(&ctx.env, v)).unwrap_or_default() };
    let (pick, had) = (put, v.and_then(Value::as_str).filter(|_| kind == "text").unwrap_or_default().to_string());
    let fixed = e.fixed;
    let below = match kind.as_str() {
        "list" => {
            let s = json!({"type": "array", "items": {}});
            Some(list(Edit { schema: &s, ..e }, window, cx))
        }
        "object" => {
            let s = json!({"type": "object", "additionalProperties": true});
            Some(object(Edit { schema: &s, ..e }, None, window, cx))
        }
        _ => None,
    };
    col()
        .w_full()
        .min_w_0()
        .gap(px(6.))
        .child(
            row()
                .items_start()
                .min_w_0()
                .gap(px(4.))
                .child(div().flex_shrink_0().w(px(112.)).child(kinds))
                .child(div().flex_1().min_w_0().child(inline))
                .when(!fixed, |d| d.child(link(&key, &ctx, false, move |path, window, cx| pick(Some(json!(if had.is_empty() { format!("={path}") } else { format!("{had}{{{{ {path} }}}}") })), window, cx)))),
        )
        .children(below)
        .children(warnings(&wrong, &ctx.ink))
        .into_any_element()
}

// ---- objects ----

struct Head<'a> {
    title: String,
    about: &'a str,
    glyph: Glyph,
}

fn object(e: Edit, head: Option<Head>, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = e.ctx.ink;
    let c = ink.c;
    let empty = Obj::new();
    let obj = e.value.and_then(Value::as_object).unwrap_or(&empty);
    let props = e.schema["properties"].as_object().unwrap_or(&empty);
    let needed: Vec<&str> = e.schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let extra: Vec<&String> = obj.keys().filter(|k| !props.contains_key(*k)).collect();
    let more = &e.schema["additionalProperties"];
    let free = props.is_empty() || *more == true || more.is_object();
    let unset = |k: &str| obj.get(k).is_none_or(|v| *v == "");
    let lacking: Vec<&str> = needed.iter().copied().filter(|k| unset(k)).collect();
    let groups = sections(props);
    let first = lacking.iter().find(|k| props.get(**k).is_some_and(|s| s.get("const").is_none())).map(|k| k.to_string()).or_else(|| groups.first()?.1.first().cloned());
    let open = super::values::kept(format!("{}-open", e.key), window, cx, |_, _| first);
    let current = open.read(cx).clone().filter(|k| props.contains_key(k));
    // A frame of its own takes some of the room.
    let wide = e.ctx.wide - if e.bare { 0. } else { 18. };
    let beside = wide > 672.;
    let inspector = |k: &str, wide: f32, window: &mut Window, cx: &mut App| {
        let s = &props[k];
        let ctx = Ctx { wide, ..e.ctx.clone() };
        property(k, needed.contains(&k), Edit { key: format!("{}.{k}", e.key), schema: s, value: obj.get(k), put: keyed(obj, k, &e.put), ctx, fixed: e.fixed, around: e.value, scope: None, parts: false, says: String::new(), bare: false }, window, cx)
    };
    let list = |keys: &[String], window: &mut Window, cx: &mut App| {
        let mut rows = Vec::new();
        for (n, k) in keys.iter().enumerate() {
            let s = &props[k];
            let on = current.as_ref() == Some(k);
            let (says, quiet) = holds(s, obj.get(k));
            let missing = needed.contains(&k.as_str()) && unset(k);
            let about = text(s, "description").to_string();
            let line = field_line(
                &format!("{}.{k}-line", e.key),
                Line { glyph: type_glyph(s), name: s["title"].as_str().unwrap_or(k).to_string(), needed: needed.contains(&k.as_str()), about, says: if missing { "required".into() } else { says }, tone: if missing { Some(c.destructive) } else if quiet { None } else { Some(ink.soft) }, mono: !missing && !quiet, on, arrow: !beside },
                &ink,
                {
                    let (open, k) = (open.clone(), k.clone());
                    move |_, cx| {
                        open.update(cx, |o, cx| {
                            *o = (o.as_ref() != Some(&k)).then(|| k.clone());
                            cx.notify();
                        })
                    }
                },
            );
            let body = (on && !beside).then(|| div().min_w_0().border_t_1().border_color(c.border).bg(c.muted.opacity(0.3)).p(px(if wide > 448. { 6. } else { 4. })).child(inspector(k, wide - 14., window, cx)));
            rows.push(col().min_w_0().when(n > 0, |d| d.border_t_1().border_color(c.border)).child(line).children(body));
        }
        col().min_w_0().overflow_hidden().rounded(px(9.)).bg(c.well).children(rows)
    };
    let mut left: Vec<AnyElement> = Vec::new();
    for (name, keys) in &groups {
        if name.is_empty() {
            let head = head.as_ref().map(|h| heading(&h.title, Some(keys.len()), h.about, Some(h.glyph), &ink));
            left.push(col().min_w_0().gap(px(6.)).children(head).child(list(keys, window, cx)).into_any_element());
            continue;
        }
        // What is set in it is never out of sight.
        let start = name != ADVANCED || keys.iter().any(|k| obj.contains_key(k) || needed.contains(&k.as_str()));
        let about = if name == ADVANCED { "Optional settings with sensible defaults." } else { "" };
        left.push(
            form::folded(
                format!("{}-section-{name}", e.key),
                start,
                |open| row().items_start().gap(px(2.)).pt(px(4.)).child(div().pt(px(1.5)).pl(px(4.)).child(form::arrow(open, 12., &ink))).child(heading(name, Some(keys.len()), about, None, &ink)).into_any_element(),
                |window, cx| div().pt(px(6.)).child(list(keys, window, cx)).into_any_element(),
                window,
                cx,
            )
            .into_any_element(),
        );
    }
    if !extra.is_empty() || free {
        left.push(extra_keys(&e, obj, &extra, more, free, wide, window, cx));
    }
    let missing: Vec<String> = lacking.iter().map(|k| props.get(*k).and_then(|s| s["title"].as_str()).unwrap_or(k).to_string()).collect();
    if !missing.is_empty() {
        left.extend(warnings(&[format!("Missing required: {}", missing.join(", "))], &ink).map(|w| w.into_any_element()));
    }
    let left = col().min_w_0().gap(px(8.)).children(left);
    let body = if beside && !groups.is_empty() {
        let side = match &current {
            Some(k) => inspector(k, wide - 256., window, cx),
            None => hint("Select a field to edit it.", &ink).p(px(24.)).text_center().rounded(px(9.)).bg(c.well).into_any_element(),
        };
        row().w_full().items_start().gap(px(8.)).child(left.w(px(240.)).flex_shrink_0()).child(div().flex_1().min_w_0().child(side)).into_any_element()
    } else {
        left.w_full().into_any_element()
    };
    div().w_full().min_w_0().when(!e.bare, |d| d.p(px(8.)).rounded(px(12.)).bg(c.muted.opacity(0.3))).child(body).into_any_element()
}

/// A field of a list of them, shut: its kind, its name, what it is for and what it holds.
pub struct Line {
    pub glyph: Glyph,
    pub name: String,
    pub needed: bool,
    pub about: String,
    pub says: String,
    /// The colour of what it holds. Quiet when there is none.
    pub tone: Option<Hsla>,
    pub mono: bool,
    pub on: bool,
    pub arrow: bool,
}

pub fn field_line(key: &str, l: Line, ink: &Ink, click: impl Fn(&mut Window, &mut App) + 'static) -> Stateful<Div> {
    let c = ink.c;
    let on = l.on;
    let spoken = [l.name.as_str(), l.says.as_str()].into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(", ");
    press::stop(row().id(SharedString::from(key.to_string())), &c)
        .role(Role::Button)
        .aria_label(spoken)
        .relative()
        .w_full()
        .min_w_0()
        .min_h(px(38.))
        .gap(px(9.))
        .px(px(10.))
        .py(px(6.))
        .cursor_pointer()
        .map(|d| if on { d.bg(ink.accent_soft.opacity(ink.accent_soft.a * 0.5)).child(div().absolute().left_0().top(px(6.)).bottom(px(6.)).w(px(2.)).rounded_full().bg(c.tint)) } else { d.hover(move |s| s.bg(c.hover)) })
        .child(icon(l.glyph, 14., if on { c.tint } else { c.muted_fg }))
        .child(
            col()
                .flex_1()
                .min_w_0()
                .child(row().min_w_0().gap(px(4.)).text_size(px(12.5)).line_height(px(17.)).child(div().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(l.name)).when(l.needed, |d| d.child(div().text_color(c.tint).child("*"))))
                .when(!l.about.is_empty(), |d| d.child(hint(l.about, ink).truncate().text_size(px(11.)).line_height(px(15.)))),
        )
        .child(div().flex_shrink_0().max_w(relative(0.42)).min_w_0().truncate().pl(px(8.)).text_right().text_size(px(11.)).text_color(l.tone.unwrap_or(c.muted_fg)).when(l.mono, |d| d.font_family(MONO)).child(l.says))
        .when(l.arrow, |d| d.child(form::arrow(on, 14., ink)))
        .on_click(move |_, window, cx| {
            cx.stop_propagation();
            click(window, cx)
        })
}

/// The field that is open: what it is, how it is filled in, and its control.
fn property(name: &str, needed: bool, mut e: Edit, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = e.ctx.ink;
    let c = ink.c;
    let s = e.schema;
    let title = s["title"].as_str().unwrap_or(name).to_string();
    let many = composite(s);
    let unset = e.value.is_none();
    let resets = !unset && !many && !e.fixed && s.get("default").is_some_and(|d| e.value != Some(d));
    let key = e.key.clone();
    let (reset, away, add) = (e.put.clone(), e.put.clone(), e.put.clone());
    e.bare = many;
    e.ctx = e.ctx.within(26.);
    let said = guide(&key, s, (!many && !e.fixed).then(|| e.put.clone()), &ink);
    let start = first_value(s);
    let body = if many && !needed && unset {
        adder(SharedString::from(format!("{key}-add")), format!("Add {title}"), &ink).w_full().on_click(move |_, window, cx| add(start.clone(), window, cx)).into_any_element()
    } else {
        value(e, window, cx)
    };
    col()
        .w_full()
        .min_w_0()
        .overflow_hidden()
        .rounded(px(9.))
        .bg(c.well)
        .child(
            row()
                .min_w_0()
                .gap(px(8.))
                .px(px(12.))
                .py(px(9.))
                .child(row().flex_shrink_0().justify_center().size(px(28.)).rounded(px(7.)).bg(ink.accent_soft.opacity(ink.accent_soft.a * 0.6)).child(icon(type_glyph(s), 14., c.tint)))
                .child(
                    col()
                        .flex_1()
                        .min_w_0()
                        .child(row().min_w_0().gap(px(4.)).text_size(px(13.)).line_height(px(18.)).child(div().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(title.clone())).when(needed, |d| d.child(div().text_color(c.tint).child("*"))))
                        .child(div().truncate().font_family(MONO).text_size(px(10.5)).line_height(px(15.)).text_color(c.muted_fg).child(format!("{name} - {}", type_name(s)))),
                )
                .when(resets, |d| d.child(quiet(SharedString::from(format!("{key}-reset")), "Reset", &ink, move |_, window, cx| reset(None, window, cx)).text_size(px(11.))))
                .when(many && !needed && !unset, |d| d.child(quiet(SharedString::from(format!("{key}-remove")), "Remove", &ink, move |_, window, cx| away(None, window, cx)).text_size(px(11.)))),
        )
        .child(col().min_w_0().gap(px(8.)).px(px(12.)).py(px(10.)).border_t_1().border_color(c.border).children(said).child(body))
        .into_any_element()
}

/// The keys the schema does not name, each with its name to change and a value of any kind.
#[allow(clippy::too_many_arguments)]
fn extra_keys(e: &Edit, obj: &Obj, keys: &[&String], schema: &Value, free: bool, wide: f32, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = e.ctx.ink;
    let c = ink.c;
    let none = Value::Null;
    let each = if schema.is_object() { schema } else { &none };
    let many = keys.len() > 3;
    let mut out: Vec<AnyElement> = Vec::new();
    for k in keys {
        let v = &obj[k.as_str()];
        let key = format!("{}.{k}", e.key);
        let nested = v.is_object() || v.is_array();
        let shut = flag(&format!("{key}-shut"), many && nested, window, cx);
        if nested && *shut.read(cx) {
            let size = v.as_array().map_or_else(|| some_of(v.as_object().map_or(0, Obj::len), "field"), |a| some_of(a.len(), "item"));
            out.push(
                press::stop(row().id(SharedString::from(format!("{key}-unfold"))), &c)
                    .role(Role::Button)
                    .min_w_0()
                    .h(px(32.))
                    .gap(px(6.))
                    .pl(px(10.))
                    .border_l_2()
                    .border_color(c.border)
                    .text_size(px(12.))
                    .cursor_pointer()
                    .hover(move |s| s.text_color(c.tint))
                    .child(form::arrow(false, 14., &ink))
                    .child(div().flex_shrink_0().font_family(MONO).font_weight(FontWeight::MEDIUM).child(k.to_string()))
                    .child(div().min_w_0().truncate().text_color(c.muted_fg).child(size))
                    .on_click(move |_, _, cx| flip(&shut, false, cx))
                    .into_any_element(),
            );
            continue;
        }
        let rename = {
            let (obj, from, put) = (obj.clone(), k.to_string(), e.put.clone());
            move |to: String, window: &mut Window, cx: &mut App| put(Some(Value::Object(obj.iter().map(|(k, v)| (if *k == from { to.clone() } else { k.clone() }, v.clone())).collect())), window, cx)
        };
        let taken = { let obj = obj.clone(); move |t: &str| obj.contains_key(t) };
        let away = keyed(obj, k, &e.put);
        let put = keyed(obj, k, &e.put);
        let ctx = Ctx { wide: wide - 12., ..e.ctx.clone() };
        let inner = value(
            Edit { key: key.clone(), schema: each, value: Some(v), put: Rc::new(move |v, window, cx| put(Some(v.unwrap_or_else(|| json!(""))), window, cx)), ctx, fixed: e.fixed, around: e.value, scope: None, parts: false, says: String::new(), bare: false },
            window,
            cx,
        );
        out.push(
            col()
                .min_w_0()
                .gap(px(6.))
                .pl(px(10.))
                .border_l_2()
                .border_color(c.border)
                .child(
                    row()
                        .min_w_0()
                        .gap(px(4.))
                        .child(div().flex_1().min_w_0().child(renamed(&format!("{key}-name"), k, taken, rename, &ink, window, cx)))
                        .when(!free, |d| d.child(div().flex_shrink_0().text_size(px(10.)).text_color(c.warning).child("not in schema")))
                        .child(square(SharedString::from(format!("{key}-away")), i!("x"), format!("Remove {k}")).on_click(move |_, window, cx| away(None, window, cx))),
                )
                .child(inner)
                .into_any_element(),
        );
    }
    let add = free.then(|| {
        let (obj, put, first) = (obj.clone(), e.put.clone(), first_value(each).unwrap_or_else(|| json!("")));
        row().child(adder(SharedString::from(format!("{}-more", e.key)), "Add field", &ink).on_click(move |_, window, cx| {
            let name = (1..).map(|n| format!("field{n}")).find(|n| !obj.contains_key(n)).unwrap_or_default();
            let mut next = obj.clone();
            next.insert(name, first.clone());
            put(Some(next.into()), window, cx)
        }))
    });
    col().min_w_0().gap(px(12.)).children(out).children(add).into_any_element()
}

/// A name that is changed in its place. It is taken when the box is left or on Enter, so what goes
/// by it does not move while it is typed.
pub fn renamed(key: &str, name: &str, taken: impl Fn(&str) -> bool + 'static, rename: impl Fn(String, &mut Window, &mut App) + 'static, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let typed = window.use_keyed_state(SharedString::from(format!("{key}-typed")), cx, |_, _| (name.to_string(), name.to_string()));
    if typed.read(cx).1 != name {
        typed.update(cx, |t, _| *t = (name.to_string(), name.to_string()));
    }
    let now = typed.read(cx).0.clone();
    let bad = now != name && (now.is_empty() || taken(&now));
    let hold = typed.clone();
    let boxed = form::line(
        SharedString::from(key.to_string()),
        &now,
        Style::default().mono().small().bad(bad),
        Rc::new(move |t, _, cx| {
            hold.update(cx, |s, cx| {
                s.0 = t;
                cx.notify();
            })
        }),
        ink,
        window,
        cx,
    );
    let old = name.to_string();
    let settle = Rc::new(move |window: &mut Window, cx: &mut App| {
        let now = typed.read(cx).0.clone();
        if now == old {
            return;
        }
        if now.is_empty() || taken(&now) {
            return typed.update(cx, |t, cx| {
                t.0 = t.1.clone();
                cx.notify();
            });
        }
        rename(now, window, cx)
    });
    let enter = settle.clone();
    // The box being left is seen by the pointer going down anywhere else.
    div()
        .on_mouse_down_out(move |_, window, cx| settle(window, cx))
        .capture_action(move |_: &gpui_kit::component::input::Enter, window, cx| {
            cx.stop_propagation();
            enter(window, cx)
        })
        .child(boxed)
        .into_any_element()
}

// ---- lists ----

fn at_index(all: &[Value], n: usize, put: &Put) -> Put {
    let (all, put) = (all.to_vec(), put.clone());
    Rc::new(move |v, window, cx| {
        let mut next = all.clone();
        next[n] = v.unwrap_or(Value::Null);
        put(Some(next.into()), window, cx)
    })
}

fn list(e: Edit, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = e.ctx.ink;
    let c = ink.c;
    let all: &[Value] = e.value.and_then(Value::as_array).map_or(&[], Vec::as_slice);
    let s = &e.schema["items"];
    let any = s.as_object().is_none_or(Obj::is_empty);
    let scalar = !any && !composite(s) && !schema_type(s).is_empty();
    // One that was just added is open.
    let fresh = flag(&format!("{}-fresh", e.key), false, window, cx);
    let mut out: Vec<AnyElement> = Vec::new();
    for (n, item) in all.iter().enumerate() {
        let flat = scalar || any && !item.is_object() && !item.is_array();
        let key = format!("{}.{n}", e.key);
        let ctx = match e.scope {
            Some(of) => {
                let scope = of(item);
                let env = e.ctx.builder.update(cx, |b, cx| b.env(format!("{scope:?}"), |base| base.scope(&scope), cx));
                e.ctx.reading(env)
            }
            None => e.ctx.clone(),
        };
        let inside = Edit { key: key.clone(), schema: s, value: Some(item), put: at_index(all, n, &e.put), ctx: ctx.within(if flat { 0. } else { 22. }), fixed: e.fixed, around: None, scope: None, parts: false, says: String::new(), bare: true };
        let without = {
            let (all, put) = (all.to_vec(), e.put.clone());
            move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
                let mut next = all.clone();
                next.remove(n);
                put(Some(next.into()), window, cx)
            }
        };
        if flat {
            out.push(row().items_start().min_w_0().gap(px(4.)).child(div().flex_1().min_w_0().child(value(inside, window, cx))).child(square(SharedString::from(format!("{key}-away")), i!("x"), "Remove").on_click(without)).into_any_element());
            continue;
        }
        let title = item_title(item, s, n);
        let start = all.len() <= 2 || *fresh.read(cx) && n + 1 == all.len();
        let step = |by: isize| {
            let (all, put) = (all.to_vec(), e.put.clone());
            move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
                cx.stop_propagation();
                put(Some(super::table::moved(&all, n, by).into()), window, cx)
            }
        };
        let small = |id: &str, glyph: Glyph, tip: String| ui::key(SharedString::from(format!("{key}-{id}")), glyph, tip).dim(Dim::Xs).size(px(24.));
        let count = all.len();
        let head = |open: bool| {
            row()
                .min_w_0()
                .h(px(34.))
                .gap(px(2.))
                .px(px(8.))
                .child(form::arrow(open, 14., &ink))
                .child(div().flex_1().min_w_0().pl(px(4.)).truncate().text_size(px(12.)).child(title.clone()))
                .child(small("up", i!("arrow-up"), "Move up".into()).disabled(n == 0).on_click(step(-1)))
                .child(small("down", i!("arrow-down"), "Move down".into()).disabled(n + 1 == count).on_click(step(1)))
                .child(small("remove", i!("x"), format!("Remove {title}")).on_click(move |e, window, cx| {
                    cx.stop_propagation();
                    without(e, window, cx)
                }))
                .into_any_element()
        };
        let body = |window: &mut Window, cx: &mut App| div().p(px(10.)).border_t_1().border_color(c.border).child(value(inside, window, cx)).into_any_element();
        out.push(form::folded(format!("{key}-item"), start, head, body, window, cx).rounded(px(8.)).bg(c.well).into_any_element());
    }
    let adds: Vec<(String, Value)> = match variants(s) {
        [] => vec![(format!("Add {}", s["title"].as_str().unwrap_or("item").to_lowercase()), s.clone())],
        many => many.iter().enumerate().map(|(n, v)| (v["title"].as_str().map_or(format!("Option {}", n + 1), str::to_string), v.clone())).collect(),
    };
    let none = all.is_empty();
    col()
        .w_full()
        .min_w_0()
        .gap(px(6.))
        .when(none, |d| d.child(hint("None yet.", &ink)))
        .children(out)
        .child(row().flex_wrap().gap(px(4.)).children(adds.into_iter().enumerate().map(|(n, (words, s))| {
            let (all, put, fresh) = (all.to_vec(), e.put.clone(), fresh.clone());
            adder(SharedString::from(format!("{}-add{n}", e.key)), words, &ink).on_click(move |_, window, cx| {
                flip(&fresh, true, cx);
                let mut next = all.clone();
                next.push(new_item(&s, &all));
                put(Some(next.into()), window, cx)
            })
        })))
        .into_any_element()
}

// ---- one of several kinds ----

fn one_of(e: Edit, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = e.ctx.ink;
    let all = variants(e.schema);
    let at = variant(all, e.value);
    let name = |n: usize| all[n]["title"].as_str().map_or(format!("Option {}", n + 1), str::to_string);
    let take: Rc<dyn Fn(String, &mut Window, &mut App)> = {
        let (all, held, put) = (all.to_vec(), e.value.cloned(), e.put.clone());
        Rc::new(move |n, window, cx| {
            let Some(s) = n.parse::<usize>().ok().and_then(|n| all.get(n)) else { return };
            let mut next = first_value(s);
            // It keeps what the new kind has too: its id, its input...
            if let (Some(Value::Object(next)), Some(Value::Object(held))) = (&mut next, &held) {
                for (k, v) in held.iter().filter(|(k, _)| s["properties"].get(k.as_str()).is_some_and(|p| p.get("const").is_none())) {
                    next.insert(k.clone(), v.clone());
                }
            }
            put(next, window, cx)
        })
    };
    let now = at.map(|n| n.to_string()).unwrap_or_default();
    let carded = (2..=8).contains(&all.len());
    let head = (!carded).then(|| choose(format!("{}-kind", e.key), &now, "Choose a kind\u{2026}", (0..all.len()).map(|n| Choice::new(n.to_string(), name(n))).collect(), Style::default().small(), take.clone(), &ink));
    let title = e.schema["title"].as_str().unwrap_or("Kind").to_string();
    let (key, ctx, put, v) = (e.key.clone(), e.ctx.clone(), e.put.clone(), e.value);
    whole(&key, v, &ctx, e.fixed || e.parts, head, put, window, cx, |window, cx| {
        let picks = carded.then(|| {
            let made = (0..all.len()).map(|n| Card { value: n.to_string(), label: name(n), about: text(&all[n], "description").into(), badge: "", glyph: text(&all[n], "x-icon").into() }).collect();
            col().gap(px(8.)).child(heading(&title, None, &format!("Pick one of {}; the fields below follow it.", all.len()), Some(i!("shapes")), &ink)).child(cards(&format!("{}-variants", e.key), &title, made, &now, take, &e.ctx, window, cx))
        });
        let body = match at {
            Some(n) => {
                let s = &all[n];
                let about = if carded { "Select a field to edit it." } else { text(s, "description") };
                let inner = Edit { key: format!("{}/{n}", e.key), schema: s, scope: None, ..e };
                Some(if schema_type(s) == "object" {
                    object(inner, Some(Head { title: format!("{} settings", s["title"].as_str().unwrap_or("Selected")), about, glyph: named_glyph(text(s, "x-icon")).unwrap_or(i!("sliders-horizontal")) }), window, cx)
                } else {
                    value(inner, window, cx)
                })
            }
            None if v.is_some() => Some(hint("This value matches none of the kinds; pick one or edit it in JSON view.", &ink).text_size(px(11.)).into_any_element()),
            None => None,
        };
        col().w_full().min_w_0().gap(px(12.)).children(picks).children(body).into_any_element()
    })
}

// ---- a tool's arguments ----

fn arguments(e: Edit, window: &mut Window, cx: &mut App) -> AnyElement {
    let null = Value::Null;
    let around = e.around.unwrap_or(&null);
    let t = tool(around.get("server"), around.get("tool"), &e.ctx.env.settings, cx);
    let (words, schema) = tool_words(&t, &e.ctx.ink);
    let head = schema.is_some().then(|| hint(format!("From {}'s input schema", t.name), &e.ctx.ink).text_size(px(11.)).into_any_element());
    let schema = schema.unwrap_or_else(|| json!({"type": "object", "additionalProperties": true}));
    let (key, ctx, put, v) = (e.key.clone(), e.ctx.clone(), e.put.clone(), e.value);
    let body = whole(&key, v, &ctx, e.fixed, head, put, window, cx, |window, cx| object(Edit { schema: &schema, ..e }, None, window, cx));
    col().w_full().min_w_0().gap(px(6.)).children(words).child(body).into_any_element()
}

/// What a tool says of itself or what is wrong with it, and the schema of what it takes.
pub fn tool_words(t: &sources::Tool, ink: &Ink) -> (Vec<Div>, Option<Value>) {
    let mut out = Vec::new();
    let schema = t.info.as_ref().map(|i| i["inputSchema"].clone()).filter(Value::is_object);
    if let Some(about) = t.info.as_ref().and_then(|i| i["description"].as_str()) {
        out.push(div().line_clamp(3).text_size(px(11.5)).line_height(px(16.)).text_color(ink.soft).child(about.to_string()));
    }
    if t.loading {
        out.push(coming::lines("schema-coming", 2, 260., &ink.c));
    } else if let Some(problem) = t.problem.as_ref().filter(|_| schema.is_none()) {
        out.push(hint(format!("{problem} Add the arguments by hand."), ink).text_size(px(11.)));
    }
    (out, schema)
}

// ---- a form and the JSON of the same value ----

/// The two ways to change one value.
pub struct Both<'a> {
    pub edit: Edit<'a>,
    /// What the form is made from, in words.
    pub from: String,
    pub complete: Option<Completer>,
    pub rows: usize,
}

pub fn both(b: Both, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = b.edit.ctx.ink;
    let c = ink.c;
    let key = b.edit.key.clone();
    let raw = flag(&format!("{key}-raw"), false, window, cx);
    let in_json = *raw.read(cx);
    let s = b.edit.schema;
    let top = row()
        .min_h(px(28.))
        .gap(px(8.))
        .child(div().flex_1().min_w_0().text_size(px(11.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(b.from.clone()))
        .child(ui::segmented(SharedString::from(format!("{key}-view")), ["Form", "JSON"], in_json as usize, move |n, _, cx| flip(&raw, n == 1, cx)));
    let mut out: Vec<AnyElement> = Vec::new();
    if in_json {
        // The JSON of a schema is explained by what the form builder writes.
        let forms = (text(s, "x-kind") == "schema").then(|| fetch(META, cx).map(|m| m["schemas"]["formSchema"].clone())).flatten().filter(Value::is_object);
        let about = forms.as_ref().or(Some(s).filter(|s| s.is_object()));
        let put = b.edit.put.clone();
        out.extend(about.map(|s| reference(&key, s, put.clone(), &ink, window, cx)));
        let says = if !b.edit.says.is_empty() { b.edit.says.clone() } else { about.and_then(|s| example(s, 0)).map(|v| v.to_string()).unwrap_or_default() };
        let complete = b.complete.unwrap_or_else(|| completion::json_completer(b.edit.ctx.env.clone(), s.clone()));
        out.push(json_box(&key, b.edit.value, &says, b.rows, Some(complete), put, &ink, window, cx).into_any_element());
        if !b.edit.fixed {
            out.extend(b.edit.value.and_then(|v| warnings(&lint(&b.edit.ctx.env, v), &ink)).map(|w| w.into_any_element()));
        }
    } else {
        if b.from.is_empty() {
            let mut head = s.clone();
            if let Some(o) = head.as_object_mut() {
                o.shift_remove("examples");
            }
            out.extend(guide(&key, &head, None, &ink).map(|g| g.into_any_element()));
        }
        out.push(value(Edit { bare: true, ..b.edit }, window, cx));
    }
    col().w_full().min_w_0().gap(px(8.)).child(top).children(out).into_any_element()
}

/// What each key of the JSON is, and a whole example to start from.
fn reference(key: &str, s: &Value, put: Put, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = ink.c;
    let empty = Obj::new();
    let props = s["properties"].as_object().unwrap_or(&empty);
    let head = |open: bool| {
        row().px(px(10.)).py(px(6.)).gap(px(6.)).text_size(px(11.)).font_weight(FontWeight::MEDIUM).text_color(ink.soft).child(form::arrow(open, 12., ink)).child(div().flex_1().child("Fields and example")).when(!props.is_empty(), |d| d.child(div().font_weight(FontWeight::NORMAL).text_color(c.muted_fg).child(some_of(props.len(), "field")))).into_any_element()
    };
    let needed = |k: &str| s["required"].as_array().is_some_and(|r| r.iter().any(|x| x == k));
    let body = |_: &mut Window, _: &mut App| {
        let ex = example(s, 0);
        let said = ex.as_ref().map(|v| serde_json::to_string_pretty(v).unwrap_or_default());
        col()
            .gap(px(8.))
            .p(px(10.))
            .border_t_1()
            .border_color(c.border)
            .when(!text(s, "description").is_empty(), |d| d.child(hint(text(s, "description").to_string(), ink).text_size(px(11.5)).text_color(ink.soft)))
            .children(props.iter().map(|(k, p)| {
                let about = Some(text(p, "description")).filter(|d| !d.is_empty()).unwrap_or(text(p, "x-hint")).to_string();
                col()
                    .gap(px(2.))
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(6.))
                            .text_size(px(11.))
                            .child(div().font_family(MONO).font_weight(FontWeight::MEDIUM).text_color(ink.code(super::ink::Code::Key)).child(k.clone()))
                            .children(p["title"].as_str().map(|t| div().text_color(ink.soft).child(t.to_string())))
                            .when(needed(k), |d| d.child(div().text_size(px(10.)).text_color(c.tint).child("required")))
                            .child(div().font_family(MONO).text_size(px(10.)).text_color(c.muted_fg).child(type_name(p).to_string()))
                            .children(p.get("default").map(|v| div().font_family(MONO).text_size(px(10.)).text_color(c.muted_fg).child(format!("= {}", plain(v))))),
                    )
                    .when(!about.is_empty(), |d| d.child(hint(about, ink).text_size(px(11.)).line_height(px(15.))))
            }))
            .when_some(ex.zip(said), |d, (ex, said)| {
                let copy = said.clone();
                d.child(
                    col()
                        .gap(px(4.))
                        .child(
                            row()
                                .gap(px(10.))
                                .child(hint("Example", ink).flex_1().text_size(px(10.5)).font_weight(FontWeight::MEDIUM))
                                .child(quiet(SharedString::from(format!("{key}-copy")), "Copy", ink, move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))).text_size(px(10.5)))
                                .child(quiet(SharedString::from(format!("{key}-use")), "Use example", ink, move |_, window, cx| put(Some(ex.clone()), window, cx)).text_size(px(10.5)).text_color(c.tint)),
                        )
                        .child(shown(format!("{key}-example"), &said, Lang::Json, 192., ink)),
                )
            })
            .into_any_element()
    };
    form::folded(format!("{key}-reference"), false, head, body, window, cx).rounded(px(9.)).bg(c.muted.opacity(0.5)).into_any_element()
}

/// An environment for a scope that belongs to no step.
pub fn scoped(builder: &Entity<super::state::Builder>, scope: Scope, cx: &mut App) -> Rc<Env> {
    builder.update(cx, |b, cx| b.env(format!("{scope:?}"), |base| base.scope(&scope), cx))
}

#[cfg(test)]
mod tests {
    use super::{*, completion::to_text};
    use core::prelude::v1::test;

    fn two() -> Value {
        json!({"oneOf": [
            {"title": "Event", "type": "object", "required": ["id", "event"], "properties": {"type": {"const": "event"}, "id": {"type": "string"}, "event": {"type": "string", "title": "Event name"}}},
            {"title": "Poll", "type": "object", "required": ["id"], "properties": {"type": {"const": "poll"}, "id": {"type": "string"}, "every": {"type": "integer", "default": 5}}},
        ]})
    }

    #[test]
    fn a_new_value_has_what_it_needs() {
        let s = two();
        assert_eq!(first_value(&s), Some(json!({"id": "", "event": "", "type": "event"})));
        assert_eq!(new_item(&variants(&s)[1], &[json!({"id": "poll1"})]), json!({"id": "poll2", "type": "poll"}));
        assert_eq!([json!({"enum": ["a"]}), json!({"type": "boolean"}), json!({"type": "array"}), json!({"default": 3}), json!({"x-kind": "toolArgs"})].map(|s| first_value(&s).unwrap()), [json!("a"), json!(false), json!([]), json!(3), json!({})]);
        assert_eq!(first_value(&Value::Null), None);
    }

    #[test]
    fn a_value_is_known_by_what_is_fixed_in_it() {
        let s = two();
        assert_eq!(variant(variants(&s), Some(&json!({"type": "poll"}))), Some(1));
        assert_eq!(variant(variants(&s), Some(&json!({"type": "x"}))), None);
        assert_eq!(item_title(&json!({"type": "poll", "id": "p"}), &s, 0), "Poll \u{b7} p");
        assert_eq!(item_title(&json!({"type": "poll"}), &s, 2), "Poll 3");
        assert_eq!(holds(&s, Some(&json!({"type": "poll"}))), ("Poll".into(), false));
        assert_eq!(holds(&json!({"default": 5}), None), ("default 5".into(), true));
        assert_eq!(holds(&json!({}), Some(&json!([1]))), ("1 item".into(), false));
    }

    #[test]
    fn fields_stand_under_their_sections() {
        let props = json!({"a": {"x-section": "Advanced"}, "b": {"x-section": "Request"}, "c": {}, "t": {"const": 1}, "d": {"x-section": "Request"}});
        let of = |s: &str, k: &[&str]| (s.to_string(), k.iter().map(|k| k.to_string()).collect::<Vec<_>>());
        assert_eq!(sections(props.as_object().unwrap()), [of("", &["c"]), of("Request", &["b", "d"]), of("Advanced", &["a"])]);
    }

    #[test]
    fn an_example_is_made_where_none_is_given() {
        assert_eq!(example(&json!({"type": "object", "properties": {"a": {"type": "string", "title": "Name"}, "b": {"type": "array", "items": {"type": "integer"}}, "c": {"x-kind": "expression"}}}), 0), Some(json!({"a": "<name>", "b": [1], "c": "nodes.step.field"})));
        assert_eq!(to_text(&example(&json!({"examples": ["x", "y"]}), 0).unwrap()), "x");
    }
}
