//! A JSON schema drawn as the form it describes: its fields in order, the settings of the one that
//! is picked, and the form as whoever fills it in will see it.

use super::{
    bits::hint,
    form::{self, Choice, Style, choose},
    ink::Ink,
    model::{Obj, put as set, text},
    schema::{plain, renamed},
    values::{Ctx, Put, flag, flip, number_of},
};
use crate::{
    chips::press,
    float::{Contextual as _, Item},
    i,
    theme::{MONO, colors, px},
    ui::{self, Dim, Glyph, Switch, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::rc::Rc;

/// What somebody means by a field, and its mark.
const KINDS: &[(&str, &str, &str, Glyph)] = &[
    ("text", "Text", "A short line", i!("text-align-start")),
    ("longtext", "Long text", "A paragraph", i!("text-align-start")),
    ("choice", "Choice", "One of a list", i!("square-check-big")),
    ("number", "Number", "Any number", i!("hash")),
    ("integer", "Whole number", "Counts, scores", i!("hash")),
    ("boolean", "Yes / no", "A switch", i!("toggle-left")),
    ("date", "Date", "A calendar day", i!("calendar")),
    ("list", "List", "Several values", i!("list")),
    ("group", "Group", "Fields inside a field", i!("braces")),
    ("groups", "List of groups", "Rows of fields", i!("list-tree")),
];

fn made(kind: &str) -> Value {
    match kind {
        "longtext" => json!({"type": "string", "maxLength": 2000}),
        "choice" => json!({"type": "string", "enum": ["option_a", "option_b"]}),
        "number" => json!({"type": "number"}),
        "integer" => json!({"type": "integer"}),
        "boolean" => json!({"type": "boolean"}),
        "date" => json!({"type": "string", "format": "date"}),
        "list" => json!({"type": "array", "items": {"type": "string"}}),
        "group" => json!({"type": "object", "properties": {}}),
        "groups" => json!({"type": "array", "items": {"type": "object", "properties": {}}}),
        _ => json!({"type": "string"}),
    }
}

fn kind_of(s: &Value) -> &'static str {
    match s["type"].as_str().unwrap_or("string") {
        "string" if s["enum"].as_array().is_some_and(|e| !e.is_empty()) => "choice",
        "string" if matches!(text(s, "format"), "date" | "date-time") => "date",
        "string" if s["maxLength"].as_f64().unwrap_or(0.) > 280. => "longtext",
        "number" => "number",
        "integer" => "integer",
        "boolean" => "boolean",
        "object" => "group",
        "array" => if s["items"]["type"] == "object" { "groups" } else { "list" },
        _ => "text",
    }
}

fn face(kind: &str) -> &'static (&'static str, &'static str, &'static str, Glyph) {
    KINDS.iter().find(|k| k.0 == kind).unwrap_or(&KINDS[0])
}

const KNOWN: &[&str] = &["type", "title", "description", "properties", "required", "items", "enum", "default", "examples", "format", "pattern", "minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems", "x-hint", "additionalProperties"];

/// Whether everything in a schema can be drawn here. One that says more is left to its JSON.
pub fn covers(s: Option<&Value>, depth: usize) -> bool {
    let Some(s) = s else { return true };
    let Some(o) = s.as_object().filter(|_| depth <= 5) else { return false };
    o.keys().all(|k| KNOWN.contains(&k.as_str())) && o.get("properties").and_then(Value::as_object).is_none_or(|p| p.values().all(|p| covers(Some(p), depth + 1))) && o.get("items").is_none_or(|i| covers(Some(i), depth + 1))
}

/// Without the keys that hold nothing.
fn clean(mut s: Value) -> Value {
    if let Some(o) = s.as_object_mut() {
        o.retain(|k, v| !v.is_null() && *v != "" && (k == "enum" || v.as_array().is_none_or(|a| !a.is_empty())));
    }
    s
}

/// A name as what comes later reads it.
pub fn snake(s: &str) -> String {
    let mut out = String::new();
    for c in s.trim().to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    out.trim_matches('_').chars().take(48).collect()
}

/// A group of fields, and every change that can be made to it.
#[derive(Clone)]
struct Fields {
    schema: Value,
    put: Put,
}

impl Fields {
    fn props(&self) -> Obj {
        self.schema["properties"].as_object().cloned().unwrap_or_default()
    }
    fn needed(&self) -> Vec<String> {
        self.schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
    }
    fn with(&self, fields: Vec<(String, Value)>, mut needed: Vec<String>) -> Value {
        needed.retain(|r| fields.iter().any(|f| f.0 == *r));
        let mut next = self.schema.clone();
        if !next.is_object() {
            next = json!({});
        }
        next["type"] = json!("object");
        next["properties"] = Value::Object(fields.into_iter().collect());
        next["required"] = json!(needed);
        clean(next)
    }
    fn list(&self) -> Vec<(String, Value)> {
        self.props().into_iter().collect()
    }
    fn added(&self, kind: &str) -> (String, Value) {
        let (label, there) = (face(kind).1, self.props());
        let base = snake(label);
        let name = std::iter::once(base.clone()).chain((2..).map(|n| format!("{base}_{n}"))).find(|n| !there.contains_key(n)).unwrap_or_default();
        let mut field = made(kind);
        field["title"] = json!(label);
        let mut all = self.list();
        all.push((name.clone(), field));
        (name, self.with(all, self.needed()))
    }
    fn moved(&self, name: &str, to: usize) -> Option<Value> {
        let mut all = self.list();
        let from = all.iter().position(|f| f.0 == name).filter(|from| *from != to && to < all.len())?;
        let one = all.remove(from);
        all.insert(to, one);
        Some(self.with(all, self.needed()))
    }
    fn updated(&self, name: &str, field: Value) -> Value {
        self.with(self.list().into_iter().map(|(k, v)| if k == name { (k, clean(field.clone())) } else { (k, v) }).collect(), self.needed())
    }
    fn renamed(&self, from: &str, to: &str) -> Option<(String, Value)> {
        let to = snake(to);
        if to.is_empty() || to == from || self.props().contains_key(&to) {
            return None;
        }
        let swap = |k: String| if k == from { to.clone() } else { k };
        let next = self.with(self.list().into_iter().map(|(k, v)| (swap(k), v)).collect(), self.needed().into_iter().map(swap).collect());
        Some((to.clone(), next))
    }
    fn without(&self, name: &str) -> Value {
        self.with(self.list().into_iter().filter(|f| f.0 != name).collect(), self.needed())
    }
    fn need(&self, name: &str, on: bool) -> Value {
        let mut needed = self.needed();
        needed.retain(|r| r != name);
        if on {
            needed.push(name.into());
        }
        self.with(self.list(), needed)
    }
}

/// What is open in a form being made.
#[derive(Clone, Default)]
struct Open {
    /// The groups that were gone into, outermost first.
    path: Vec<String>,
    picked: Option<String>,
    /// Nothing was picked yet, so the first field is.
    fresh: bool,
    adding: bool,
}

#[derive(Clone)]
struct Carried(String, String);
impl Render for Carried {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        ui::carried(&colors(cx)).h(px(30.)).px(px(12.)).rounded(px(9.)).text_size(px(12.5)).child(self.1.clone())
    }
}

pub fn designer(key: &str, value: Option<&Value>, put: Put, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = ctx.ink;
    let c = ink.c;
    let root = value.filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({"type": "object", "properties": {}}));
    let preview = flag(&format!("{key}-preview"), false, window, cx);
    let seen = *preview.read(cx);
    let count = root["properties"].as_object().map_or(0, Obj::len);
    let head = row().gap(px(8.)).px(px(4.)).child(div().flex_1().text_size(px(11.5)).font_weight(FontWeight::MEDIUM).text_color(ink.soft).child(ui::plural(count, "field"))).child(ui::segmented(SharedString::from(format!("{key}-face")), ["Build", "Preview"], seen as usize, move |n, _, cx| flip(&preview, n == 1, cx)));
    let body = if seen {
        col().gap(px(12.)).p(px(12.)).rounded(px(9.)).bg(c.well).children(previews(key, &root, &ink)).into_any_element()
    } else {
        build(key, root, put, &ctx.within(18.), window, cx)
    };
    col().w_full().min_w_0().gap(px(8.)).p(px(8.)).rounded(px(12.)).bg(c.muted.opacity(0.3)).child(head).child(body).into_any_element()
}

fn build(key: &str, root: Value, put: Put, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = ctx.ink;
    let c = ink.c;
    let open = super::values::kept(format!("{key}-designer"), window, cx, |_, _| Open { fresh: true, ..Default::default() });
    let mut now = open.read(cx).clone();
    // Down to the group that is open, each one writing itself back into the one around it.
    let mut f = Fields { schema: root, put };
    let mut crumbs = vec!["Form".to_string()];
    let mut depth = 0;
    for name in &now.path {
        let Some(field) = f.schema["properties"].get(name).cloned() else { break };
        let listed = field["type"] == "array";
        crumbs.push(field["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(name).to_string());
        let (outer, name, around) = (f.clone(), name.clone(), field.clone());
        let up: Put = Rc::new(move |v, window, cx| {
            let Some(mut group) = v else { return };
            let next = if listed {
                let mut next = around.clone();
                next["items"] = group;
                next
            } else {
                for k in ["title", "description"] {
                    set(&mut group, k, around.get(k).cloned());
                }
                group
            };
            (outer.put)(Some(outer.updated(&name, next)), window, cx)
        });
        f = Fields { schema: if listed { field["items"].clone() } else { field }, put: up };
        depth += 1;
    }
    now.path.truncate(depth);
    let (props, needed) = (f.props(), f.needed());
    let current = now.picked.clone().filter(|p| props.contains_key(p)).or_else(|| props.keys().next().filter(|_| now.fresh).cloned());
    let change = {
        let (open, now) = (open.clone(), now.clone());
        Rc::new(move |cx: &mut App, f: &dyn Fn(&mut Open)| {
            let mut next = now.clone();
            f(&mut next);
            open.update(cx, |o, cx| {
                *o = next;
                cx.notify();
            })
        })
    };
    let beside = ctx.wide > 672.;
    let trail = (depth > 0).then(|| {
        let change = change.clone();
        let last = crumbs.len() - 1;
        row()
            .min_w_0()
            .gap(px(4.))
            .text_size(px(11.))
            .text_color(c.muted_fg)
            .child(button(SharedString::from(format!("{key}-back")), "Back").glyph(i!("chevron-left")).look(ui::Look::Outline).h(px(24.)).px(px(6.)).text_size(px(11.)).on_click(move |_, _, cx| {
                change(cx, &|o| {
                    let left = o.path.pop();
                    (o.picked, o.adding) = (left, false);
                })
            }))
            .child(div().min_w_0().truncate().child(crumbs[..last].join(" / ") + " / "))
            .child(div().text_color(c.foreground).font_weight(FontWeight::MEDIUM).child(crumbs[last].clone()))
    });
    let where_ = format!("{key}/{}", now.path.join("/"));
    let settings = |name: &str, wide: f32, window: &mut Window, cx: &mut App| {
        let change = change.clone();
        let goes: Rc<dyn Fn(Option<String>, Option<String>, &mut App)> = Rc::new(move |into, picked, cx| {
            change(cx, &|o| match &into {
                Some(g) => (o.path.push(g.clone()), o.picked = None, o.fresh = true).2,
                None => (o.picked, o.fresh) = (picked.clone(), false),
            })
        });
        inspector(&format!("{where_}/{name}"), name, &f, needed.iter().any(|n| n == name), goes, &Ctx { wide, ..ctx.clone() }, window, cx)
    };
    let mut rows = Vec::new();
    let count = props.len();
    for (n, (name, field)) in props.iter().enumerate() {
        let on = current.as_ref() == Some(name);
        let title = field["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(name).to_string();
        let id = SharedString::from(format!("{where_}/{name}-row"));
        let step = |to: usize| {
            let (f, name) = (f.clone(), name.clone());
            move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
                cx.stop_propagation();
                if let Some(next) = f.moved(&name, to) {
                    (f.put)(Some(next), window, cx)
                }
            }
        };
        let small = |what: &str, glyph: Glyph, tip: String| ui::key(SharedString::from(format!("{where_}/{name}-{what}")), glyph, tip).skip().dim(Dim::Xs).size(px(24.));
        let (drop, pick, picked, place) = (f.clone(), change.clone(), name.clone(), where_.clone());
        let (above, below) = (step(n.saturating_sub(1)), step(n + 1));
        let line = press::stop(row().id(id.clone()), &c)
            .role(Role::Button)
            .aria_label(title.clone())
            // What the two keys that come with the pointer do.
            .on_key_down(move |e, window, cx| {
                let m = e.keystroke.modifiers;
                if !m.shift || m.number_of_modifiers() != 1 {
                    return;
                }
                match e.keystroke.key.as_str() {
                    "up" if n > 0 => above(&ClickEvent::default(), window, cx),
                    "down" if n + 1 < count => below(&ClickEvent::default(), window, cx),
                    _ => {}
                }
            })
            .context({
                let (above, below) = (Rc::new(step(n.saturating_sub(1))), Rc::new(step(n + 1)));
                move |menu, _, _| {
                    let (above, below) = (above.clone(), below.clone());
                    menu.width(184.)
                        .item(Item::new("Move up").glyph(i!("arrow-up")).keys("shift-up").disabled(n == 0).on_click(move |e, window, cx| above(e, window, cx)))
                        .item(Item::new("Move down").glyph(i!("arrow-down")).keys("shift-down").disabled(n + 1 == count).on_click(move |e, window, cx| below(e, window, cx)))
                }
            })
            .group(id.clone())
            .relative()
            .h(px(36.))
            .min_w_0()
            .gap(px(6.))
            .pl(px(6.))
            .pr(px(4.))
            .cursor_pointer()
            .map(|d| if on { d.bg(ink.accent_soft.opacity(ink.accent_soft.a * 0.5)).child(div().absolute().left_0().top(px(6.)).bottom(px(6.)).w(px(2.)).rounded_full().bg(c.tint)) } else { d.hover(move |s| s.bg(c.hover)) })
            .child(icon(i!("grip-vertical"), 14., c.muted_fg.opacity(0.5)))
            .child(icon(face(kind_of(field)).3, 14., if on { c.tint } else { c.muted_fg }))
            .child(div().min_w_0().truncate().text_size(px(12.5)).font_weight(FontWeight::MEDIUM).child(title.clone()))
            .when(needed.contains(name), |d| d.child(div().text_color(c.tint).child("*")))
            .child(div().flex_1().min_w_0().truncate().pl(px(8.)).text_right().font_family(MONO).text_size(px(10.5)).text_color(c.muted_fg).child(name.clone()))
            .child(
                row()
                    .flex_shrink_0()
                    .when(!on && !ui::narrow(), |d| d.opacity(0.).group_hover(id, |s| s.opacity(1.)))
                    .child(small("up", i!("arrow-up"), format!("Move {name} up")).disabled(n == 0).on_click(step(n.saturating_sub(1))))
                    .child(small("down", i!("arrow-down"), format!("Move {name} down")).disabled(n + 1 == count).on_click(step(n + 1))),
            )
            .on_drag(Carried(format!("{where_}/{name}"), title), |d, _, _, cx| cx.new(|_| d.clone()))
            .drag_over::<Carried>(move |s, _, _, _| s.bg(c.tint.opacity(0.14)))
            .on_drop(move |d: &Carried, window, cx| {
                let next = d.0.strip_prefix(&format!("{place}/")).and_then(|name| drop.moved(name, n));
                if let Some(next) = next {
                    (drop.put)(Some(next), window, cx)
                }
            })
            .on_click(move |_, _, cx| pick(cx, &|o| (o.picked, o.fresh) = ((!on).then(|| picked.clone()), false)));
        let inside = (on && !beside).then(|| div().p(px(6.)).border_t_1().border_color(c.border).bg(c.muted.opacity(0.3)).child(settings(name, ctx.wide - 14., window, cx)));
        rows.push(col().min_w_0().when(n > 0, |d| d.border_t_1().border_color(c.border)).child(line).children(inside));
    }
    let list = if rows.is_empty() {
        col().items_center().gap(px(4.)).px(px(12.)).py(px(24.)).text_center().rounded(px(9.)).bg(c.well).child(icon(i!("list"), 16., c.muted_fg)).child(div().text_size(px(12.5)).font_weight(FontWeight::MEDIUM).child("No fields yet")).child(hint("Add the first value this form collects.", &ink).text_size(px(11.5)))
    } else {
        col().overflow_hidden().rounded(px(9.)).bg(c.well).children(rows)
    };
    let add = if now.adding {
        let across = if beside { 2 } else if ctx.wide > 448. { 3 } else { 2 };
        let cancel = change.clone();
        col()
            .p(px(4.))
            .rounded(px(9.))
            .bg(c.well)
            .child(div().grid().grid_cols(across).gap(px(2.)).children(KINDS.iter().map(|(kind, label, says, glyph)| {
                let (f, change) = (f.clone(), change.clone());
                press::stop(row().id(SharedString::from(format!("{where_}-new-{kind}"))), &c)
                    .role(Role::Button)
                    .min_w_0()
                    .gap(px(8.))
                    .px(px(8.))
                    .py(px(6.))
                    .rounded(px(7.))
                    .cursor_pointer()
                    .hover(move |s| s.bg(c.hover))
                    .child(row().flex_shrink_0().justify_center().size(px(24.)).rounded(px(6.)).bg(c.muted).child(icon(glyph, 14., ink.soft)))
                    .child(col().min_w_0().child(div().truncate().text_size(px(12.)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).child(*label)).child(hint(*says, &ink).truncate().text_size(px(10.5)).line_height(px(14.))))
                    .on_click(move |_, window, cx| {
                        let (name, next) = f.added(kind);
                        change(cx, &|o| (o.picked, o.adding, o.fresh) = (Some(name.clone()), false, false));
                        (f.put)(Some(next), window, cx)
                    })
            })))
            .child(div().py(px(4.)).text_center().child(form::quiet(SharedString::from(format!("{where_}-no")), "Cancel", &ink, move |_, _, cx| cancel(cx, &|o| o.adding = false)).text_size(px(11.))))
            .into_any_element()
    } else {
        let change = change.clone();
        super::schema::adder(SharedString::from(format!("{where_}-add")), "Add field", &ink).w_full().on_click(move |_, _, cx| change(cx, &|o| o.adding = true)).into_any_element()
    };
    let left = col().min_w_0().gap(px(6.)).child(list).child(add);
    let body = if beside {
        let side = match &current {
            Some(name) => settings(name, ctx.wide - 248., window, cx),
            None => hint("Select a field to edit it.", &ink).p(px(24.)).text_center().rounded(px(9.)).bg(c.well).into_any_element(),
        };
        row().w_full().items_start().gap(px(8.)).child(left.w(px(240.)).flex_shrink_0()).child(div().flex_1().min_w_0().child(side)).into_any_element()
    } else {
        left.w_full().into_any_element()
    };
    col().w_full().min_w_0().gap(px(8.)).children(trail).child(body).into_any_element()
}

// ---- the field that is picked ----

fn part(title: &str, ink: &Ink) -> Div {
    div().text_size(px(10.5)).line_height(px(15.)).font_weight(FontWeight::SEMIBOLD).text_color(ink.c.muted_fg).child(title.to_uppercase())
}

fn said(label: &str, about: &str, control: AnyElement, ink: &Ink) -> Div {
    col()
        .flex_1()
        .min_w_0()
        .gap(px(4.))
        .child(div().text_size(px(11.5)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).text_color(ink.soft).child(label.to_string()))
        .child(control)
        .when(!about.is_empty(), |d| d.child(hint(about.to_string(), ink).text_size(px(10.5)).line_height(px(14.5))))
}

type Goes = Rc<dyn Fn(Option<String>, Option<String>, &mut App)>;

#[allow(clippy::too_many_arguments)]
fn inspector(key: &str, name: &str, f: &Fields, needed: bool, goes: Goes, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = ctx.ink;
    let c = ink.c;
    let field = f.schema["properties"][name].clone();
    let kind = kind_of(&field);
    let two = ctx.wide > 448.;
    // One key of the field, set or taken away.
    let write: Rc<dyn Fn(&'static str, Option<Value>, &mut Window, &mut App)> = {
        let (f, name, field) = (f.clone(), name.to_string(), field.clone());
        Rc::new(move |k, v, window, cx| {
            let mut next = field.clone();
            set(&mut next, k, v);
            (f.put)(Some(f.updated(&name, next)), window, cx)
        })
    };
    let boxed = |k: &'static str, says: &str, mono: bool, window: &mut Window, cx: &mut App| {
        let write = write.clone();
        let style = if mono { Style::hint(says.to_string()).small().mono() } else { Style::hint(says.to_string()).small() };
        form::line(format!("{key}-{k}"), &field.get(k).map(plain).unwrap_or_default(), style, Rc::new(move |t, window, cx| write(k, (!t.is_empty()).then(|| json!(t)), window, cx)), &ink, window, cx)
    };
    let figure = |k: &'static str, window: &mut Window, cx: &mut App| {
        let write = write.clone();
        super::values::figure(&format!("{key}-{k}"), field.get(k), "", Rc::new(move |v, window, cx| write(k, v, window, cx)), &ink, window, cx)
    };
    let pairs = |all: Vec<Div>| {
        let mut out = Vec::new();
        let mut all = all.into_iter();
        while let Some(a) = all.next() {
            out.push(if two { row().items_start().gap(px(8.)).child(a).child(all.next().unwrap_or_else(|| div().flex_1())) } else { row().child(a) });
        }
        col().gap(px(8.)).children(out)
    };
    let title = field["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(name).to_string();
    let (need, away, gone) = (f.clone(), f.clone(), goes.clone());
    let (needs, goner) = (name.to_string(), name.to_string());
    let head = row()
        .gap(px(8.))
        .px(px(12.))
        .py(px(10.))
        .child(row().flex_shrink_0().justify_center().size(px(28.)).rounded(px(7.)).bg(ink.accent_soft.opacity(ink.accent_soft.a * 0.6)).child(icon(face(kind).3, 14., c.tint)))
        .child(col().flex_1().min_w_0().child(div().truncate().text_size(px(13.)).line_height(px(18.)).font_weight(FontWeight::SEMIBOLD).child(title)).child(div().truncate().font_family(MONO).text_size(px(10.5)).line_height(px(15.)).text_color(c.muted_fg).child(name.to_string())))
        .child(row().flex_shrink_0().gap(px(6.)).text_size(px(11.5)).text_color(ink.soft).child("Required").child(Switch::new(SharedString::from(format!("{key}-needed"))).checked(needed).on_click(move |on, window, cx| (need.put)(Some(need.need(&needs, *on)), window, cx))))
        .child(form::small(SharedString::from(format!("{key}-remove")), i!("trash"), format!("Remove {name}")).on_click(move |_, window, cx| {
            gone(None, None, cx);
            (away.put)(Some(away.without(&goner)), window, cx)
        }));
    let (namer, moved) = (f.clone(), goes.clone());
    let old = name.to_string();
    let there = f.props();
    let own = old.clone();
    let name_box = renamed(
        &format!("{key}-name"),
        name,
        move |t| {
            let t = snake(t);
            t.is_empty() || t != own && there.contains_key(&t)
        },
        move |to, window, cx| {
            if let Some((to, next)) = namer.renamed(&old, &to) {
                moved(None, Some(to), cx);
                (namer.put)(Some(next), window, cx)
            }
        },
        &ink,
        window,
        cx,
    );
    let retype = {
        let (f, name, field) = (f.clone(), name.to_string(), field.clone());
        Rc::new(move |kind: String, window: &mut Window, cx: &mut App| {
            let mut next = made(&kind);
            for k in ["title", "description", "x-hint"] {
                set(&mut next, k, field.get(k).cloned());
            }
            (f.put)(Some(f.updated(&name, next)), window, cx)
        })
    };
    let section = || col().gap(px(10.)).px(px(12.)).py(px(12.)).border_t_1().border_color(c.border);
    let label = boxed("title", "Customer email", false, window, cx);
    let types = choose(format!("{key}-kind"), kind, "", KINDS.iter().map(|k| Choice::new(k.0, k.1)).collect(), Style::default().small(), retype, &ink);
    let mut out = vec![
        head.into_any_element(),
        section()
            .child(part("Basics", &ink))
            .child(pairs(vec![said("Label", "Shown above the input.", label, &ink), said("Name", "What later steps read. snake_case.", name_box, &ink), said("Type", "Changing it resets the rules.", types, &ink)]))
            .into_any_element(),
    ];
    if kind == "choice" {
        let write = write.clone();
        out.push(section().child(part("Choices", &ink)).child(choices(key, field["enum"].as_array().map_or(&[], Vec::as_slice), Rc::new(move |v, window, cx| write("enum", Some(v.into()), window, cx)), &ink, window, cx)).into_any_element());
    }
    if matches!(kind, "group" | "groups") {
        let inside = if kind == "groups" { &field["items"]["properties"] } else { &field["properties"] };
        let count = inside.as_object().map_or(0, Obj::len);
        let into = name.to_string();
        out.push(
            section()
                .child(part(if kind == "group" { "Fields in this group" } else { "Fields in each row" }, &ink))
                .child(
                    press::stop(row().id(SharedString::from(format!("{key}-into"))), &c)
                        .role(Role::Button)
                        .h(px(36.))
                        .px(px(10.))
                        .justify_between()
                        .rounded(px(8.))
                        .bg(c.muted.opacity(0.4))
                        .cursor_pointer()
                        .hover(move |s| s.border_color(c.tint))
                        .child(div().text_size(px(12.)).child(if count == 0 { "No fields yet".to_string() } else { ui::plural(count, "field") }))
                        .child(row().gap(px(2.)).text_size(px(11.5)).font_weight(FontWeight::MEDIUM).text_color(c.tint).child("Edit fields").child(icon(i!("chevron-right"), 14., c.tint)))
                        .on_click(move |_, _, cx| goes(Some(into.clone()), None, cx)),
                )
                .into_any_element(),
        );
    }
    if kind == "list" {
        let write = write.clone();
        let ways = [("string", "Text"), ("number", "Number"), ("integer", "Whole number"), ("boolean", "Yes / no")].map(|w| Choice::new(w.0, w.1)).to_vec();
        let of = choose(format!("{key}-item"), field["items"]["type"].as_str().unwrap_or("string"), "", ways, Style::default().small(), Rc::new(move |t, window, cx| write("items", Some(json!({"type": t})), window, cx)), &ink);
        out.push(section().child(part("Each item", &ink)).child(said("Item type", "", of, &ink)).into_any_element());
    }
    let has = |all: &[&str]| all.iter().any(|k| field.get(*k).is_some_and(|v| *v != "" && v.as_array().is_none_or(|a| !a.is_empty())));
    let folds = |title: &'static str| move |open: bool| row().gap(px(4.)).px(px(12.)).py(px(9.)).border_t_1().border_color(c.border).child(form::arrow(open, 12., &ink)).child(part(title, &ink)).into_any_element();
    if !matches!(kind, "boolean" | "group" | "choice" | "date") {
        let start = has(&["minLength", "maxLength", "format", "pattern", "minimum", "maximum", "minItems"]);
        let body = |window: &mut Window, cx: &mut App| {
            let rows = match kind {
                "number" | "integer" => vec![said("Minimum", "", figure("minimum", window, cx), &ink), said("Maximum", "", figure("maximum", window, cx), &ink)],
                "list" | "groups" => vec![said("At least", "Fewest items.", figure("minItems", window, cx), &ink)],
                _ => {
                    let write = write.clone();
                    let ways = [("none", "Any text"), ("email", "Email"), ("uri", "Link"), ("date-time", "Date and time"), ("time", "Time"), ("uuid", "UUID")].map(|w| Choice::new(w.0, w.1)).to_vec();
                    let format = choose(format!("{key}-format"), field["format"].as_str().unwrap_or("none"), "", ways, Style::default().small(), Rc::new(move |t, window, cx| write("format", (t != "none").then(|| json!(t)), window, cx)), &ink);
                    vec![
                        said("Min length", "", figure("minLength", window, cx), &ink),
                        said("Max length", "", figure("maxLength", window, cx), &ink),
                        said("Format", "Picks the input: email, link, time...", format, &ink),
                        said("Pattern", "A regular expression to match.", boxed("pattern", "^[A-Z]{3}-\\d+$", true, window, cx), &ink),
                    ]
                }
            };
            div().px(px(12.)).pb(px(12.)).child(pairs(rows)).into_any_element()
        };
        out.push(form::folded(format!("{key}-rules"), start, folds("Rules"), body, window, cx).into_any_element());
    }
    let help = |window: &mut Window, cx: &mut App| {
        let (a, b, c_) = (write.clone(), write.clone(), write.clone());
        let about = form::page(format!("{key}-description"), text(&field, "description"), Style::hint("What to enter and why").rows(2, 6), Rc::new(move |t, window, cx| a("description", (!t.is_empty()).then(|| json!(t)), window, cx)), &ink, window, cx);
        let how = boxed("x-hint", "Use the address on the invoice", false, window, cx);
        let plainly = !matches!(kind, "group" | "groups");
        let numeric = matches!(kind, "number" | "integer");
        let rest = plainly.then(|| {
            let default = form::line(
                format!("{key}-default"),
                &field.get("default").map(plain).unwrap_or_default(),
                Style::default().small(),
                Rc::new(move |t, window, cx| {
                    let v = if t.is_empty() { None } else if numeric { number_of(&t) } else if kind == "boolean" { Some(json!(t == "true")) } else { Some(json!(t)) };
                    // Half a number is not one yet, and "tr" is not no.
                    if v.is_some() && (kind != "boolean" || t == "true" || t == "false") || t.is_empty() {
                        b("default", v, window, cx)
                    }
                }),
                &ink,
                window,
                cx,
            );
            let examples = examples(key, &field, numeric, Rc::new(move |v, window, cx| c_("examples", v, window, cx)), &ink, window, cx);
            pairs(vec![said("Default", "Used when left empty.", default, &ink), said("Examples", "Comma separated; shown as chips.", examples, &ink)])
        });
        col().gap(px(10.)).px(px(12.)).pb(px(12.)).child(said("Description", "Shown under the label. A model filling the form reads it as the instruction.", about, &ink)).child(said("Hint", "A how-to line with a bulb.", how, &ink)).children(rest).into_any_element()
    };
    out.push(form::folded(format!("{key}-help"), has(&["description", "x-hint", "default", "examples"]), folds("Help and defaults"), help, window, cx).into_any_element());
    col().w_full().min_w_0().overflow_hidden().rounded(px(9.)).bg(c.well).children(out).into_any_element()
}

/// The examples as one line. What is typed stays as it is, so a comma can be followed by the next.
fn examples(key: &str, field: &Value, numeric: bool, put: Put, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let read = move |t: &str| -> Vec<Value> { t.split(',').map(str::trim).filter(|p| !p.is_empty()).map(|p| if numeric { number_of(p).unwrap_or_else(|| json!(p)) } else { json!(p) }).collect() };
    let held = field["examples"].as_array().cloned().unwrap_or_default();
    let typed = window.use_keyed_state(SharedString::from(format!("{key}-examples-typed")), cx, |_, _| String::new());
    if read(typed.read(cx)) != held {
        typed.update(cx, |t, _| *t = held.iter().map(plain).collect::<Vec<_>>().join(", "));
    }
    let now = typed.read(cx).clone();
    form::line(
        format!("{key}-examples"),
        &now,
        Style::default().small(),
        Rc::new(move |t, window, cx| {
            let all = read(&t);
            typed.update(cx, |s, _| *s = t);
            put((!all.is_empty()).then(|| all.into()), window, cx)
        }),
        ink,
        window,
        cx,
    )
}

/// The values a choice can take, and one more on Enter.
fn choices(key: &str, all: &[Value], put: Rc<dyn Fn(Vec<Value>, &mut Window, &mut App)>, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = ink.c;
    let typed = window.use_keyed_state(SharedString::from(format!("{key}-choice-typed")), cx, |_, _| String::new());
    let now = typed.read(cx).clone();
    let (hold, held, add) = (typed.clone(), all.to_vec(), put.clone());
    let boxed = form::line(format!("{key}-choice"), &now, Style::hint("Add a choice, Enter").small().mono(), Rc::new(move |t, _, cx| hold.update(cx, |s, _| *s = t)), ink, window, cx);
    let none = all.is_empty();
    col()
        .gap(px(6.))
        .child(row().flex_wrap().gap(px(4.)).children(all.iter().enumerate().map(|(n, v)| {
            let (all, put) = (all.to_vec(), put.clone());
            row()
                .gap(px(4.))
                .pl(px(8.))
                .pr(px(2.))
                .py(px(1.))
                .rounded(px(6.))
                .bg(c.muted)
                .font_family(MONO)
                .text_size(px(11.5))
                .child(plain(v))
                .child(ui::key(SharedString::from(format!("{key}-choice{n}")), i!("x"), format!("Remove {}", plain(v))).dim(Dim::Xs).size(px(18.)).on_click(move |_, window, cx| {
                    let mut next = all.clone();
                    next.remove(n);
                    put(next, window, cx)
                }))
        })))
        .when(none, |d| d.child(hint("No choices yet.", ink).text_size(px(11.))))
        .child(div().capture_action(move |_: &gpui_kit::component::input::Enter, window, cx| {
            cx.stop_propagation();
            let v = json!(typed.read(cx).trim());
            if v != "" && !held.contains(&v) {
                typed.update(cx, |t, cx| {
                    t.clear();
                    cx.notify();
                });
                add(held.iter().cloned().chain([v]).collect(), window, cx)
            }
        }).child(boxed))
        .child(hint("The exact value later steps match on, so a Switch can branch on it.", ink).text_size(px(10.5)))
        .into_any_element()
}

// ---- the form as it will be ----

fn previews(key: &str, s: &Value, ink: &Ink) -> Vec<AnyElement> {
    let c = ink.c;
    let props = s["properties"].as_object().cloned().unwrap_or_default();
    if props.is_empty() {
        return vec![hint("No fields.", ink).text_size(px(11.)).into_any_element()];
    }
    let blank = |words: String, tall: f32| div().w_full().min_h(px(tall)).px(px(10.)).py(px(6.)).rounded(px(8.)).border_1().border_color(ink.field_line).bg(ink.field).opacity(0.7).text_size(px(12.5)).text_color(c.muted_fg).child(words).into_any_element();
    props
        .iter()
        .map(|(name, f)| {
            let needed = s["required"].as_array().is_some_and(|r| r.iter().any(|x| x == name));
            let ex = f["examples"].get(0).map(plain);
            let key = format!("{key}~{name}");
            let control = match kind_of(f) {
                "boolean" => Switch::new(SharedString::from(key)).checked(f["default"] == true).disabled(true).into_any_element(),
                "choice" => row()
                    .flex_wrap()
                    .gap(px(4.))
                    .children(f["enum"].as_array().into_iter().flatten().map(|v| {
                        let on = f.get("default") == Some(v);
                        div().px(px(8.)).py(px(2.)).rounded(px(6.)).border_1().text_size(px(11.5)).border_color(if on { c.tint } else { c.border }).text_color(if on { c.tint } else { ink.soft }).child(plain(v))
                    }))
                    .into_any_element(),
                "longtext" => blank(ex.unwrap_or_default(), 52.),
                kind @ ("group" | "groups") => col().gap(px(8.)).p(px(8.)).rounded(px(8.)).bg(c.well).children(previews(&key, if kind == "groups" { &f["items"] } else { f }, ink)).into_any_element(),
                "list" => blank(ex.map_or("One per line".into(), |e| format!("{e}, ...")), 32.),
                _ => blank(ex.unwrap_or_else(|| if f["format"] == "date" { "YYYY-MM-DD".into() } else { String::new() }), 32.),
            };
            col()
                .gap(px(4.))
                .child(row().gap(px(4.)).text_size(px(12.)).font_weight(FontWeight::MEDIUM).child(f["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(name).to_string()).when(needed, |d| d.child(div().text_color(c.tint).child("*"))))
                .when(!text(f, "description").is_empty(), |d| d.child(hint(text(f, "description").to_string(), ink).text_size(px(11.))))
                .child(control)
                .into_any_element()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn fields() -> Fields {
        Fields { schema: json!({"type": "object", "properties": {"a": {"type": "string"}, "b": {"type": "integer"}}, "required": ["a"], "description": "kept"}), put: Rc::new(|_, _, _| {}) }
    }

    #[test]
    fn a_field_is_added_moved_renamed_and_taken_away() {
        let f = fields();
        let (name, next) = f.added("longtext");
        assert_eq!((name.as_str(), &next["properties"]["long_text"]), ("long_text", &json!({"type": "string", "maxLength": 2000, "title": "Long text"})));
        let again = Fields { schema: next, ..f.clone() };
        assert_eq!(again.added("longtext").0, "long_text_2");
        let keys = |v: &Value| v["properties"].as_object().unwrap().keys().cloned().collect::<Vec<_>>().join(" ");
        assert_eq!(keys(&f.moved("a", 1).unwrap()), "b a");
        assert!(f.moved("a", 2).is_none() && f.moved("a", 0).is_none());
        let (to, next) = f.renamed("a", "Full Name!").unwrap();
        assert_eq!((to.as_str(), keys(&next).as_str(), &next["required"], &next["description"]), ("full_name", "full_name b", &json!(["full_name"]), &json!("kept")));
        assert!(f.renamed("a", "b").is_none());
        assert!(f.without("a").get("required").is_none(), "nothing is needed any more");
        assert_eq!(f.need("b", true)["required"], json!(["a", "b"]));
        assert_eq!(f.updated("b", json!({"type": "integer", "title": "", "minimum": 0}))["properties"]["b"], json!({"type": "integer", "minimum": 0}));
    }

    #[test]
    fn kinds_are_read_back_and_the_rest_is_left_alone() {
        for (kind, ..) in KINDS {
            assert_eq!(kind_of(&made(kind)), *kind);
            assert!(covers(Some(&made(kind)), 0));
        }
        assert!(covers(None, 0) && !covers(Some(&json!("=settings.x")), 0));
        assert!(!covers(Some(&json!({"properties": {"a": {"anyOf": []}}})), 0));
    }
}
