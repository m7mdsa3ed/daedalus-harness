//! What is picked on the canvas, to be changed: a step with its settings by section, or a trigger.

use super::{
    bits::{hint, mono, spoken, tile},
    code::{Boxed, Lang, code, listed},
    completion::Scope,
    fields::{Place, Step, drawn_fields, drop_stale, field, plain_field},
    form::{self, Choice, Style, choose, small},
    ink::Ink,
    meta::{self, trigger_kind},
    model::{self, list, put as set, text},
    schema::{Both, Edit, Line, both, clipped, scoped},
    state::{Builder, META},
    values::{Ctx, number_of},
};
use crate::{
    chips::press,
    i,
    pages::fetch,
    platform::{storage_get, storage_set},
    store::Tone,
    theme::{MONO, colors, px},
    ui::{self, Glyph, Look, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{cell::Cell, rc::Rc};

/// What is wrong with it, in one box.
fn troubles(all: &[String], ink: &Ink) -> Option<Div> {
    let tone = ink.c.destructive;
    (!all.is_empty()).then(|| col().gap(px(4.)).p(px(10.)).rounded(px(9.)).bg(tone.opacity(0.07)).text_size(px(12.)).line_height(px(17.)).text_color(tone).children(all.iter().map(|m| div().child(m.clone()))))
}

fn section_glyph(name: &str) -> Glyph {
    match name {
        "Required" => i!("asterisk"),
        "Settings" => i!("sliders-horizontal"),
        "Agent" => i!("bot"),
        "Request" => i!("globe"),
        "Advanced" => i!("settings"),
        "Keep in state" => i!("database"),
        "Errors & retries" => i!("shield-alert"),
        _ => i!("layers"),
    }
}

fn section_about(name: &str) -> &'static str {
    match name {
        "Required" => "Fill these in before the step can run.",
        "Settings" => "How the step behaves.",
        "Agent" => "Which agent, profile and model answer the turn.",
        "Advanced" => "Optional settings with sensible defaults.",
        "Keep in state" => "What the step writes to the run's state when it completes.",
        "Errors & retries" => "What happens when the step fails.",
        _ => "",
    }
}

fn section(name: &str, count: usize, ink: &Ink) -> Div {
    let c = ink.c;
    let about = section_about(name);
    col().w_full().min_w_0().gap(px(10.)).px(px(12.)).pt(px(14.)).pb(px(16.)).border_t_1().border_color(c.border).child(
        row()
            .items_start()
            .gap(px(10.))
            .px(px(4.))
            .child(row().flex_shrink_0().justify_center().size(px(28.)).rounded(px(7.)).bg(ink.accent_soft.opacity(ink.accent_soft.a * 0.6)).child(icon(section_glyph(name), 14., c.tint)))
            .child(col().flex_1().min_w_0().gap(px(2.)).child(div().text_size(px(13.)).line_height(px(17.)).font_weight(FontWeight::SEMIBOLD).child(name.to_string())).when(!about.is_empty(), |d| d.child(hint(about, ink).text_size(px(11.)).line_height(px(15.)))))
            .when(count > 0, |d| d.child(div().mt(px(2.)).px(px(6.)).rounded(px(4.)).bg(c.muted).font_family(MONO).text_size(px(10.)).line_height(px(16.)).text_color(c.muted_fg).child(count.to_string()))),
    )
}

fn field_glyph(f: &Value) -> Glyph {
    match (text(f, "editor"), text(f, "kind")) {
        ("jsonSchema", _) => i!("list-tree"),
        ("decisionTable", _) => i!("table"),
        ("agentPair", _) | (_, "select") => i!("square-check-big"),
        _ if f["source"].is_string() => i!("square-check-big"),
        (_, "textarea") => i!("text-align-start"),
        (_, "number") => i!("hash"),
        (_, "boolean") => i!("toggle-left"),
        (_, "expression" | "code") => i!("code"),
        (_, "json") => i!("braces"),
        (_, "list") => i!("list"),
        _ => i!("type"),
    }
}

/// What a field holds, in a few words, and whether that is nothing.
fn holds(f: &Value, v: Option<&Value>) -> (String, bool) {
    let words = match v.or(f.get("default")) {
        None | Some(Value::Null) => return ("not set".into(), true),
        Some(Value::String(s)) if s.is_empty() => return ("not set".into(), true),
        Some(Value::Bool(b)) => if *b { "on" } else { "off" }.into(),
        Some(v @ Value::String(s)) => match list(f, "options").iter().find(|o| f["kind"] == "select" && o["value"] == *v) {
            Some(o) => text(o, "label").into(),
            None => clipped(&s.split_whitespace().collect::<Vec<_>>().join(" "), 40),
        },
        Some(Value::Object(o)) if f["editor"] == "jsonSchema" => ui::plural(o.get("properties").and_then(Value::as_object).map_or(0, model::Obj::len), "field"),
        Some(Value::Array(a)) => ui::plural(a.len(), "item"),
        Some(Value::Object(o)) => ui::plural(o.len(), "key"),
        Some(v) => v.to_string(),
    };
    (words, false)
}

const GUIDE: &str = "wf_step_guide_open";

/// Why a kind of step is there, what it is good for, and a worked example of it.
struct Guide {
    why: String,
    uses: Vec<String>,
    scenario: String,
    config: Value,
}

impl Guide {
    fn of(info: Option<&Value>) -> Option<Self> {
        let g = info?.get("guide").filter(|g| g.is_object())?;
        Some(Self { why: text(g, "why").into(), uses: list(g, "useCases").iter().filter_map(Value::as_str).map(str::to_string).collect(), scenario: text(&g["example"], "scenario").into(), config: g["example"]["config"].clone() })
    }
    fn draw(self, key: &str, apply: impl Fn(Value, &mut App) + 'static, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
        let c = ink.c;
        let state = window.use_keyed_state(SharedString::from("step-guide-open"), cx, |_, _| storage_get(GUIDE).as_deref() != Some("0"));
        let open = *state.read(cx);
        let head = press::stop(row().id(SharedString::from(format!("{key}-guide"))), &c).role(Role::Button).aria_expanded(open).w_full().gap(px(8.)).px(px(12.)).py(px(8.)).cursor_pointer().child(form::arrow(open, 14., ink)).child(div().text_size(px(11.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child("How to use")).on_click(move |_, _, cx| {
            storage_set(GUIDE, Some(if open { "0" } else { "1" }));
            super::values::flip(&state, !open, cx)
        });
        let has = self.config.as_object().is_some_and(|o| !o.is_empty());
        let body = move |_: &mut Window, _: &mut App| {
            let said = serde_json::to_string_pretty(&self.config).unwrap_or_default();
            let config = self.config;
            let strong = |s: &'static str| div().font_weight(FontWeight::MEDIUM).text_color(c.foreground).child(s);
            col()
                .gap(px(12.))
                .px(px(12.))
                .pb(px(12.))
                .text_size(px(12.))
                .line_height(px(19.))
                .text_color(ink.soft)
                .child(self.why)
                .child(col().gap(px(4.)).child(strong("Use it to")).children(self.uses.into_iter().map(|u| row().items_start().gap(px(8.)).pl(px(4.)).child(div().pt(px(8.)).child(div().size(px(3.)).rounded_full().bg(c.muted_fg))).child(div().min_w_0().child(u)))))
                .child(
                    col()
                        .gap(px(6.))
                        .child(row().gap(px(8.)).child(strong("Example").flex_1()).when(has, |d| {
                            d.child(button(SharedString::from(format!("{key}-use-example")), "Use this example").look(Look::Outline).h(px(24.)).px(px(8.)).text_size(px(11.)).tip(format!("Replaces this card's settings with the example. Undo with {}.", ui::chord("secondary-z"))).on_click(move |_, _, cx| apply(config.clone(), cx)))
                        }))
                        .child(div().text_color(c.muted_fg).child(self.scenario))
                        .when(has, |d| d.child(listed(format!("{key}-example"), &said, 420., ink))),
                )
                .into_any_element()
        };
        div().rounded(px(9.)).bg(c.muted.opacity(0.6)).child(head).children(ui::fold(SharedString::from("step-guide-body"), open, window, cx, body)).into_any_element()
    }
}

/// The panel of the card that is picked.
pub struct Inspector {
    builder: Entity<Builder>,
    /// The field that is open, by step. One at a time.
    open: Option<(String, Option<String>)>,
    wide: Rc<Cell<f32>>,
    scroll: ScrollHandle,
    starting: bool,
    subject: String,
    input: String,
    values: std::collections::HashMap<String, String>,
    of: Option<String>,
}

impl Inspector {
    pub fn new(builder: &Entity<Builder>, cx: &mut Context<Self>) -> Self {
        cx.observe(builder, |_, _, cx| cx.notify()).detach();
        cx.observe(&crate::store::store(cx), |_, _, cx| cx.notify()).detach();
        Self { builder: builder.clone(), open: None, wide: Rc::new(Cell::new(400.)), scroll: ScrollHandle::new(), starting: false, subject: "manual".into(), input: "{}".into(), values: Default::default(), of: None }
    }

    fn issues(&self, key: &str, id: &str, cx: &App) -> Vec<String> {
        self.builder.read(cx).issues.iter().filter(|i| i[key] == *id).map(|i| text(i, "message").to_string()).collect()
    }

    fn tools(&self, id: &str, what: &'static str, ink: &Ink, cx: &mut Context<Self>) -> Div {
        let _ = ink;
        let (a, b) = (id.to_string(), id.to_string());
        row()
            .gap(px(2.))
            .child(small("twin", i!("copy"), format!("Duplicate {what}")).on_click(cx.listener(move |t, _, _, cx| t.builder.update(cx, |x, cx| x.duplicate(&[a.clone()], cx)))))
            .child(small("away", i!("trash"), format!("Delete {what}")).on_click(cx.listener(move |t, _, _, cx| t.builder.update(cx, |x, cx| x.remove(vec![b.clone()], cx)))))
    }

    // ---- a step ----

    fn step(&mut self, node: Value, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = ink.c;
        let id = text(&node, "id").to_string();
        let step = Step { builder: self.builder.clone(), place: Place::Canvas(id.clone()) };
        drop_stale(&step, window, cx);
        let info = self.builder.read(cx).types.of(&node).cloned();
        let info = info.as_ref();
        let config = node["config"].clone();
        let fields = drawn_fields(info.map_or(&[], |i| list(i, "fields")), &config);
        let unset = |f: &Value| config.get(text(f, "key")).is_none_or(|v| *v == "");
        if self.open.as_ref().is_none_or(|o| o.0 != id) {
            // The first that is needed and still empty is where to begin.
            self.open = Some((id.clone(), fields.iter().find(|f| f["required"] == true && unset(f)).map(|f| text(f, "key").to_string())));
        }
        let open = self.open.as_ref().and_then(|o| o.1.clone());
        let ports = meta::ports(&node, info);
        let sections = self.builder.update(cx, |b, _| b.sections());
        let label = info.map_or(text(&node, "type"), |i| text(i, "label")).to_string();
        let tone = ink.cat(info.map_or("flow", |i| text(i, "category")));
        let (named, noted) = (step.clone(), step.clone());
        let name = form::plain(format!("name-{id}"), text(&node, "name"), label, true, Rc::new(move |t, _, cx| named.edit(|n| set(n, "name", model::filled(&t)), cx)), ink, window, cx);
        let notes = form::plain(format!("notes-{id}"), text(&node, "notes"), "Add a description: what this step does and why. Shown on its card.".into(), false, Rc::new(move |t, _, cx| noted.edit(|n| set(n, "notes", model::filled(&t)), cx)), ink, window, cx);
        let copied = id.clone();
        let mut head = col().gap(px(12.)).p(px(16.)).child(
            row()
                .items_start()
                .gap(px(12.))
                .child(tile(meta::glyph(info), 36., tone))
                .child(
                    col().flex_1().min_w_0().child(name).child(
                        row().min_w_0().gap(px(6.)).font_family(MONO).text_size(px(11.)).text_color(c.muted_fg).child(div().min_w_0().truncate().child(text(&node, "type").to_string())).child("\u{b7}").child(
                            press::stop(div().id("step-id"), &c).role(Role::Button).rounded(px(4.)).min_w_0().truncate().cursor_pointer().hover(move |s| s.text_color(c.foreground)).tooltip(ui::tip_of(format!("Copy id (used as nodes.{id} in expressions)"))).child(id.clone()).on_click(cx.listener(move |t, _, _, cx| {
                                cx.write_to_clipboard(ClipboardItem::new_string(copied.clone()));
                                t.builder.update(cx, |b, cx| b.say(Tone::Success, "Step id copied", "", cx))
                            })),
                        ),
                    ),
                )
                .child(self.tools(&id, "step", ink, cx)),
        );
        head = head.child(notes).children(info.map(|i| hint(text(i, "description").to_string(), ink).line_height(px(19.))));
        if let Some(guide) = Guide::of(info) {
            let to = step.clone();
            head = head.child(guide.draw(&format!("g-{id}"), move |config, cx| to.edit(|n| n["config"] = config, cx), ink, window, cx));
        }
        if ports.len() > 1 {
            head = head.child(row().flex_wrap().gap(px(4.)).children(ports.iter().map(|p| mono(p.id.clone()).px(px(6.)).rounded(px(4.)).bg(c.lift).text_size(px(10.)).text_color(ink.soft))));
        }
        if !sections.is_empty() {
            let now = sections.iter().find(|s| node["section"] == s.id).map(|s| s.id.clone()).unwrap_or_default();
            let ways = std::iter::once(Choice::new("", "No section")).chain(sections.iter().map(|s| Choice::new(s.id.clone(), s.title.clone()).tone(ink.paint(&s.paint)))).collect();
            let to = step.clone();
            head = head.child(row().gap(px(12.)).child(div().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child("Section")).child(div().flex_1().min_w_0().child(choose("step-section", &now, "No section", ways, Style::default().small(), Rc::new(move |v, _, cx| to.edit(|n| set(n, "section", model::filled(&v)), cx)), ink))));
        }
        head = head.children(troubles(&self.issues("nodeId", &id, cx), ink));

        let wide = self.wide.get() - 50.;
        let mut out = vec![head.into_any_element()];
        let group = |f: &Value| f["section"].as_str().map_or(if f["required"] == true { "Required" } else { "Settings" }.to_string(), str::to_string);
        let mut names: Vec<String> = Vec::new();
        for f in &fields {
            if !names.contains(&group(f)) {
                names.push(group(f));
            }
        }
        names.sort_by_key(|n| match n.as_str() {
            "Required" => 0,
            "Settings" => 1,
            "Advanced" => 3,
            _ => 2,
        });
        for name in names {
            let own: Vec<&Value> = fields.iter().filter(|f| group(f) == name).collect();
            let mut rows = Vec::new();
            for (n, f) in own.iter().enumerate() {
                let k = text(f, "key").to_string();
                let on = open.as_ref() == Some(&k);
                let (says, quiet) = holds(f, config.get(&k));
                let lacking = f["required"] == true && unset(f);
                let line = super::schema::field_line(
                    &format!("field-{id}-{k}"),
                    Line { glyph: field_glyph(f), name: text(f, "label").into(), needed: f["required"] == true, about: text(f, "help").into(), says: if lacking { "required".into() } else { says }, tone: if lacking { Some(c.destructive) } else if quiet { None } else { Some(ink.soft) }, mono: !lacking && !quiet, on, arrow: true },
                    ink,
                    {
                        let (this, id, k) = (cx.entity(), id.clone(), k.clone());
                        move |_, cx| {
                            this.update(cx, |t, cx| {
                                t.open = Some((id.clone(), (!on).then(|| k.clone())));
                                cx.notify();
                            })
                        }
                    },
                );
                let body = on.then(|| div().min_w_0().p(px(12.)).border_t_1().border_color(c.border).bg(c.muted.opacity(0.3)).child(field(f, &step, wide, window, cx)));
                rows.push(col().min_w_0().when(n > 0, |d| d.border_t_1().border_color(c.border)).child(line).children(body));
            }
            out.push(section(&name, own.len(), ink).child(col().min_w_0().overflow_hidden().rounded(px(9.)).bg(c.well).children(rows)).into_any_element());
        }
        if node["type"] != "note" {
            out.push(self.keeps(&step, &node, ink, window, cx));
        }
        out.push(self.errors(&step, &node, &ports, ink, window, cx));
        col().w_full().min_w_0().children(out).into_any_element()
    }

    /// What the step writes to the state when it is done. The Set step's own field, on another list.
    fn keeps(&self, step: &Step, node: &Value, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
        let borrowed = self.builder.read(cx).types.get("set").and_then(|t| list(t, "fields").iter().find(|f| f["editor"] == "stateOps").cloned());
        let mut f = borrowed.unwrap_or_else(|| json!({"kind": "json", "editor": "stateOps"}));
        for k in ["required", "section", "help"] {
            set(&mut f, k, None);
        }
        (f["key"], f["label"]) = (json!("ops"), json!("State writes"));
        let as_set = json!({"id": node["id"], "type": node["type"], "config": {"ops": node["assign"]}});
        let env = step.env("ops", cx);
        let to = step.clone();
        let body = plain_field(
            &f,
            &format!("assign-{}", text(node, "id")),
            &as_set,
            node.get("assign"),
            env,
            Rc::new(move |v, _, cx| to.edit(|n| set(n, "assign", v.filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))), cx)),
            &self.builder,
            self.wide.get() - 32.,
            window,
            cx,
        );
        section("Keep in state", list(node, "assign").len(), ink)
            .child(div().px(px(4.)).child(body))
            .child(div().px(px(4.)).text_size(px(12.)).line_height(px(17.)).text_color(ink.c.muted_fg).child(spoken("Applied when the step completes, before its link is followed; not when it fails or waits. In a value, `last` and `output` are this step's output and `port` is the exit it took.", ink)))
            .into_any_element()
    }

    fn errors(&self, step: &Step, node: &Value, ports: &[meta::Port], ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
        let c = ink.c;
        let id = text(node, "id");
        let on = node["onError"].as_str().unwrap_or("fail").to_string();
        let ways = [
            ("fail", "Fail the run", "The run stops with the error."),
            ("continue", "Follow the error port", "The step gets an error exit: link it to what should happen instead."),
            ("ignore", "Report it and go on", "The run goes on by the step's first exit as if it had completed; its output is { error, failed: true }."),
        ];
        let set_on = {
            let to = step.clone();
            move |v: &'static str, cx: &mut App| {
                to.edit(
                    |n| {
                        set(n, "onError", (v != "fail").then(|| json!(v)));
                        if v == "fail" {
                            set(n, "errorInfo", None);
                        }
                    },
                    cx,
                )
            }
        };
        let (each, by_key) = (ways.map(|w| w.0), set_on.clone());
        let group = press::choices(col().id("on-error"), each.iter().position(|v| on == *v), each.len(), &c, move |n, _, cx| by_key(each[n], cx)).role(Role::RadioGroup).aria_label("On error").rounded(px(6.)).gap(px(8.));
        let ways = ways.map(|(v, label, about)| {
            let (set_on, picked) = (set_on.clone(), on == v);
            row()
                .id(v)
                .role(Role::RadioButton)
                .items_start()
                .gap(px(10.))
                .cursor_pointer()
                .child(radio(picked, ink).mt(px(2.)))
                .child(col().min_w_0().gap(px(1.)).child(div().text_size(px(13.)).line_height(px(18.)).child(label)).child(hint(about, ink)))
                .on_click(move |_, _, cx| set_on(v, cx))
        });
        let stuck = on == "ignore" && ports.iter().all(|p| p.error || p.id == "error");
        let mut body = section("Errors & retries", 0, ink).child(col().px(px(4.)).gap(px(8.)).child(div().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child("On error")).child(group.children(ways)).when(stuck, |d| d.child(div().text_size(px(12.)).text_color(c.destructive).child("This step has no exit to go on by: publishing will refuse it."))));
        if on != "fail" {
            let ctx = Ctx { builder: self.builder.clone(), env: step.env("", cx), ink: *ink, own: Some(id.to_string()), wide: self.wide.get() - 32. };
            let free = json!({"type": "object", "additionalProperties": true});
            let to = step.clone();
            let edit = Edit { says: "{ \"problem\": \"Update the record by hand\" }".into(), ..Edit::new(format!("info-{id}"), &free, node.get("errorInfo"), Rc::new(move |v, _, cx| to.edit(|n| set(n, "errorInfo", v.filter(|v| !v.is_null() && v.as_object().is_none_or(|o| !o.is_empty()))), cx)), &ctx) };
            let form = both(Both { edit, from: String::new(), complete: None, rows: 3 }, window, cx);
            body = body.child(
                col()
                    .px(px(4.))
                    .gap(px(6.))
                    .child(div().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child("Report with"))
                    .child(div().text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).child(spoken("Handed to this signal's `step.error` handler (Events) as `event.info`: say what a person must do. Values can read the step's data and `error`.", ink)))
                    .child(form),
            );
        }
        let whole = |v: &Value| v.as_f64().map(|n| model::number(n).to_string()).unwrap_or_default();
        let retry = node["retry"].clone();
        let (a, b, held) = (step.clone(), step.clone(), retry.clone());
        let max = form::line(format!("retry-{id}"), &whole(&retry["max"]), Style::hint("0"), Rc::new(move |t, _, cx| {
            let n = number_of(&t).filter(|n| n.as_f64() != Some(0.));
            let delay = held["delaySeconds"].as_f64().unwrap_or(60.);
            a.edit(|s| set(s, "retry", n.map(|n| json!({"max": n, "delaySeconds": model::number(delay)}))), cx)
        }), ink, window, cx);
        let none = !retry.is_object();
        let every = form::line(format!("every-{id}"), &whole(&retry["delaySeconds"]), Style::hint("60").locked(none), Rc::new(move |t, _, cx| {
            let n = number_of(&t).filter(|n| n.as_f64() != Some(0.)).unwrap_or_else(|| json!(60));
            b.edit(|s| if s["retry"].is_object() { s["retry"]["delaySeconds"] = n }, cx)
        }), ink, window, cx);
        body.child(row().px(px(4.)).items_start().gap(px(12.)).child(form::labelled("Retries", max).flex_1()).child(form::labelled("Every (seconds)", every).flex_1()))
            .child(hint("Retries suit transient failures (a CRM timeout). Writes still happen once: each visit has its own idempotency key.", ink).px(px(4.)))
            .into_any_element()
    }

    // ---- a trigger ----

    fn trigger(&mut self, t: Value, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = ink.c;
        let id = text(&t, "id").to_string();
        let kind = trigger_kind(&t);
        let b = self.builder.read(cx);
        let def = b.def().clone();
        let live = b.published();
        let state = b.detail.as_ref().and_then(|d| list(d, "triggerState").iter().find(|s| s["triggerId"] == *id).cloned()).unwrap_or_default();
        let put: Rc<dyn Fn(Value, &mut App)> = {
            let (builder, id) = (self.builder.clone(), id.clone());
            Rc::new(move |next, cx| builder.update(cx, |b, cx| b.update_trigger(&id, next, cx)))
        };
        let noted = { let (put, t) = (put.clone(), t.clone()); Rc::new(move |s: String, _: &mut Window, cx: &mut App| put(model::with(t.clone(), "notes", model::filled(&s)), cx)) };
        let notes = form::plain(format!("notes-{id}"), text(&t, "notes"), format!("Add a description: what starts this run and why. Shown on its card (empty: \"{}\").", kind.map_or("", |k| k.description)), false, noted, ink, window, cx);
        let starts = match model::trigger_target(&def, &t) {
            Some((to, said)) => {
                let name = model::node(&def, &to).and_then(|n| n["name"].as_str()).filter(|n| !n.is_empty()).unwrap_or(&to).to_string();
                format!("Starts runs at **{name}**{}", if said { "." } else { ", the step nothing links into. Drag from the card to a step to pick another." })
            }
            None if !text(&t, "entry").is_empty() => format!("Starts at `{}`, which is not in this workflow.", text(&t, "entry")),
            None => "Not linked to a step yet: drag from the card's handle to the step runs start at.".into(),
        };
        let mut head = col()
            .gap(px(12.))
            .p(px(16.))
            .child(
                row()
                    .items_start()
                    .gap(px(12.))
                    .child(tile(kind.map_or(i!("zap"), |k| k.glyph), 36., ink.cat("trigger")).rounded_full())
                    .child(col().flex_1().min_w_0().child(div().truncate().text_size(px(16.)).line_height(px(22.)).font_weight(FontWeight::SEMIBOLD).child(format!("{} trigger", meta::trigger_label(&t)))).child(mono(id.clone()).truncate().text_color(c.muted_fg)))
                    .child(self.tools(&model::trigger_card(&id), "trigger", ink, cx)),
            )
            .child(notes)
            .child(div().text_size(px(12.)).line_height(px(19.)).text_color(c.muted_fg).child(spoken(&starts, ink)));
        if let Some(k) = kind {
            let guide = Guide { why: k.why.into(), uses: k.uses.iter().map(|s| s.to_string()).collect(), scenario: k.scenario.into(), config: serde_json::from_str(k.example).unwrap_or_default() };
            let (put, old) = (put.clone(), t.clone());
            head = head.child(guide.draw(
                &format!("g-{id}"),
                move |config, cx| {
                    // It keeps what it is and where it is.
                    let mut next = json!({"id": old["id"], "type": old["type"]});
                    for (k, v) in config.as_object().into_iter().flatten() {
                        next[k] = v.clone();
                    }
                    for k in ["entry", "position", "route"] {
                        if let Some(v) = old.get(k) {
                            next[k] = v.clone();
                        }
                    }
                    put(next, cx)
                },
                ink,
                window,
                cx,
            ));
        }
        head = head.children(troubles(&self.issues("triggerId", &id, cx), ink));
        if t["type"] == "manual" {
            head = head.child(self.start(&t, live, ink, window, cx));
        }
        if matches!(text(&t, "type"), "schedule" | "poll") {
            let failed = text(&state, "lastError").to_string();
            let last = state["lastRunAt"].as_i64().map_or("never".to_string(), ui::time::stamp);
            let run = id.clone();
            head = head.child(
                row()
                    .gap(px(8.))
                    .px(px(12.))
                    .py(px(8.))
                    .rounded(px(8.))
                    .bg(c.well)
                    .child(hint(format!("Last run {last}"), ink).flex_shrink_0())
                    .child(div().id("last-error").flex_1().min_w_0().truncate().text_size(px(12.)).text_color(c.destructive).when(!failed.is_empty(), |d| d.tooltip(ui::tip_of(failed.clone())).child(failed.clone())))
                    .child(button("run-now", "Run now").glyph(i!("play")).look(Look::Outline).h(px(28.)).tip(if live { "Run the published trigger now" } else { "Publish first" }).disabled(!live).on_click(cx.listener(move |t, _, _, cx| t.builder.update(cx, |b, cx| b.run_trigger(&run, cx))))),
            );
        }
        // Where its card stands is not one of its settings, and goes back on with every change.
        let mut raw = t.clone();
        for k in ["position", "route"] {
            set(&mut raw, k, None);
        }
        // One from before there were other kinds of source is a server's.
        if raw["type"] == "poll" && raw["source"].is_object() && raw["source"].get("kind").is_none() {
            let mut source = json!({"kind": "mcp"});
            for (k, v) in raw["source"].as_object().into_iter().flatten() {
                source[k] = v.clone();
            }
            raw["source"] = source;
        }
        let schema = fetch(META, cx).map(|m| m["schemas"]["triggers"]["items"].clone()).unwrap_or_default();
        let env = scoped(&self.builder, trigger_scope(&t), cx);
        let ctx = Ctx { builder: self.builder.clone(), env, ink: *ink, own: None, wide: self.wide.get() - 32. };
        let old = t.clone();
        let edit = Edit {
            parts: true,
            ..Edit::new(format!("t-{id}"), &schema, Some(&raw), Rc::new(move |v, _, cx| {
                let Some(mut next) = v.filter(Value::is_object) else { return };
                set(&mut next, "position", old.get("position").cloned());
                // Another step to start at makes the old line's way there wrong.
                let route = old.get("route").filter(|_| next.get("entry") == old.get("entry")).cloned();
                set(&mut next, "route", route);
                put(next, cx)
            }), &ctx)
        };
        let form = both(Both { edit, from: String::new(), complete: None, rows: 8 }, window, cx);
        col().w_full().min_w_0().child(head).child(div().p(px(16.)).border_t_1().border_color(c.border).child(form)).into_any_element()
    }

    /// Start a run by hand, with what the trigger asks for.
    fn start(&mut self, t: &Value, live: bool, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = ink.c;
        let asked: Vec<String> = t["inputSchema"]["properties"].as_object().map(|p| p.keys().cloned().collect()).unwrap_or_default();
        let about = if t["inputSchema"].is_object() { "Start a run by hand with the values its Input schema asks for." } else { "Start a run by hand. Give it a subject to run for; anything goes." };
        let this = cx.entity();
        let subject = {
            let this = this.clone();
            form::line("start-subject", &self.subject, Style::hint("manual").small(), Rc::new(move |s, _, cx| this.update(cx, |t, cx| {
                t.subject = s;
                cx.notify();
            })), ink, window, cx)
        };
        let label = |s: &str, mono: bool| hint(s.to_string(), ink).text_size(px(11.)).when(mono, |d| d.font_family(MONO));
        let mut body = col().gap(px(8.)).px(px(12.)).py(px(8.)).rounded(px(8.)).bg(c.well).child(hint(about, ink)).child(col().gap(px(4.)).child(label("Subject", false)).child(subject));
        for k in &asked {
            let (this, key) = (this.clone(), k.clone());
            let boxed = form::line(format!("start-{k}"), self.values.get(k).map_or("", String::as_str), Style::default().small(), Rc::new(move |s, _, cx| this.update(cx, |t, cx| {
                t.values.insert(key.clone(), s);
                cx.notify();
            })), ink, window, cx);
            body = body.child(col().gap(px(4.)).child(label(k, true)).child(boxed));
        }
        if asked.is_empty() {
            let this = this.clone();
            let boxed = code("start-input", &self.input, Boxed::new(Lang::Json, "{}").rows(3, 12).numbered(), Rc::new(move |s, _, cx| this.update(cx, |t, cx| {
                t.input = s;
                cx.notify();
            })), ink, window, cx);
            body = body.child(col().gap(px(4.)).child(label("Input (JSON, optional)", false)).child(boxed));
        }
        body.child(row().gap(px(8.)).child(button("start-now", "Start now").glyph(i!("play")).look(Look::Primary).h(px(28.)).busy(self.starting).disabled(!live).on_click(cx.listener(move |t, _, _, cx| t.start_now(&asked, cx)))).when(!live, |d| d.child(hint("Publish the signal first.", ink).text_size(px(11.)))))
            .into_any_element()
    }

    fn start_now(&mut self, asked: &[String], cx: &mut Context<Self>) {
        let input = if asked.is_empty() {
            match serde_json::from_str::<Value>(if self.input.trim().is_empty() { "{}" } else { &self.input }) {
                Ok(v) => v,
                Err(e) => return self.builder.update(cx, |b, cx| b.say(Tone::Error, "The input is not JSON", &e.to_string(), cx)),
            }
        } else {
            asked.iter().filter_map(|k| Some((k.clone(), json!(self.values.get(k).filter(|v| !v.is_empty())?)))).collect::<model::Obj>().into()
        };
        let who = Some(self.subject.trim()).filter(|s| !s.is_empty()).unwrap_or("manual").to_string();
        self.starting = true;
        cx.notify();
        let call = self.builder.update(cx, |b, cx| b.call("POST", "/start", Some(json!({"subject": {"type": "manual", "id": who}, "input": input})), cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |t, cx| {
                t.starting = false;
                cx.notify();
                t.builder.update(cx, |b, cx| match result {
                    Ok(_) => {
                        b.say(Tone::Success, &format!("Started a run for {who}"), "", cx);
                        Builder::stale(cx);
                    }
                    Err(e) => b.say(Tone::Error, "Couldn't start it", &e.to_string(), cx),
                });
            });
        })
        .detach();
    }
}

/// What a trigger's expressions can read.
fn trigger_scope(t: &Value) -> Scope {
    match text(t, "type") {
        "event" => Scope::Event(text(t, "event").into()),
        "poll" => Scope::Poll,
        "webhook" => Scope::Webhook,
        _ => Scope::Schedule,
    }
}

pub fn radio(on: bool, ink: &Ink) -> Div {
    row().justify_center().flex_shrink_0().size(px(15.)).rounded_full().border_1().border_color(if on { ink.c.primary } else { ink.line_strong }).bg(ink.field).when(on, |d| d.child(div().size(px(7.)).rounded_full().bg(ink.c.primary)))
}

/// Measures the panel, for what goes side by side when there is room.
pub fn measured(wide: &Rc<Cell<f32>>) -> impl IntoElement {
    let wide = wide.clone();
    canvas(
        move |b, window, _| {
            let w = f32::from(b.size.width) / crate::theme::scale();
            if (wide.get() - w).abs() > 0.5 {
                wide.set(w);
                window.request_animation_frame();
            }
        },
        |_, _, _, _| {},
    )
    .absolute()
    .inset_0()
}

impl Render for Inspector {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let b = self.builder.read(cx);
        let (picked, step, trigger) = (b.selected.clone(), b.step().cloned(), b.trigger().cloned());
        if picked != self.of {
            // Another card starts from its top.
            self.scroll.set_offset(point(px(0.), px(0.)));
            self.of = picked;
        }
        let body = match (step, trigger) {
            (Some(n), _) => self.step(n, &ink, window, cx),
            (_, Some(t)) => self.trigger(t, &ink, window, cx),
            _ => hint("Pick a card on the canvas to change it here.", &ink).p(px(16.)).into_any_element(),
        };
        div().id("inspector").relative().size_full().overflow_y_scroll().track_scroll(&self.scroll).child(measured(&self.wide)).child(ui::enter(SharedString::from(format!("inspect-{}", self.of.as_deref().unwrap_or(""))), 260, div().relative().w_full().child(body)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_field_says_what_it_holds() {
        let of = |f: Value, v: Value| holds(&f, Some(&v)).0;
        assert_eq!(of(json!({"kind": "select", "options": [{"value": "a", "label": "All"}]}), json!("a")), "All");
        assert_eq!(of(json!({"editor": "jsonSchema"}), json!({"properties": {"a": {}, "b": {}}})), "2 fields");
        assert_eq!(of(json!({}), json!({"a": 1})), "1 key");
        assert_eq!(of(json!({}), json!(true)), "on");
        assert_eq!(of(json!({}), json!("a\n  b")), "a b");
        assert_eq!(holds(&json!({}), None), ("not set".into(), true));
        assert_eq!(holds(&json!({"kind": "boolean", "default": true}), None), ("on".into(), false));
        assert_eq!(trigger_scope(&json!({"type": "event", "event": "x"})), Scope::Event("x".into()));
    }
}
