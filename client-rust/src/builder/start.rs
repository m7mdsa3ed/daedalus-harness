//! The two halves of a scenario as forms: how the run starts, and what each step is handed and
//! gives back.

use super::{
    bits::{eyebrow, hint},
    form::{self, Choice, Style, choose, section, small},
    ink::Ink,
    meta,
    model::{Types, list, nodes, number, put as set, text, truthy},
    moment::{iso, moment, of_iso},
    scenario::{Answer, answer_kind, event_triggers, foreign_keys, replace_ports, replaced, script_summary, tidy_script},
    schema::adder,
    values::{Put, data, flag, flip, number_of},
};
use crate::{
    chips::press,
    i,
    platform::now_ms,
    theme::{MONO, px},
    ui::{self, Look, Switch, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::rc::Rc;

pub type Set = Rc<dyn Fn(Value, &mut Window, &mut App)>;

/// A control under a quiet name.
pub fn part(name: impl Into<SharedString>, control: impl IntoElement, about: impl Into<SharedString>, ink: &Ink) -> Div {
    let about: SharedString = about.into();
    col().min_w_0().gap(px(4.)).child(eyebrow(name, ink)).child(control).when(!about.is_empty(), |d| d.child(hint(about, ink).text_size(px(11.)).line_height(px(16.))))
}

/// Minutes of the simulated clock.
#[allow(clippy::too_many_arguments)]
fn wait(key: &str, name: &str, v: Option<&Value>, says: &str, put: impl Fn(Option<Value>, &mut Window, &mut App) + 'static, ink: &Ink, window: &mut Window, cx: &mut App) -> Div {
    let boxed = form::line(key.to_string(), &v.and_then(Value::as_f64).map(|n| number(n).to_string()).unwrap_or_default(), Style::hint(says.to_string()).small(), Rc::new(move |t, window, cx| {
        let n = number_of(&t).filter(|n| n.as_f64().is_some_and(|n| n >= 0.));
        if n.is_some() || t.trim().is_empty() {
            put(n, window, cx)
        }
    }), ink, window, cx);
    row().gap(px(6.)).child(hint(name.to_string(), ink).text_size(px(11.))).child(div().w(px(60.)).child(boxed)).child(hint("min", ink).text_size(px(11.)))
}

/// How the run starts: its clock, whom it is for, and what sets it off.
#[allow(clippy::too_many_arguments)]
pub fn setup(key: &str, now: &Value, def: &Value, put: Set, input: AnyElement, ink: &Ink, window: &mut Window, cx: &mut App) -> Div {
    let patch = |k: &'static str| {
        let (now, put) = (now.clone(), put.clone());
        move |v: Option<Value>, window: &mut Window, cx: &mut App| {
            let mut next = now.clone();
            set(&mut next, k, v);
            put(next, window, cx)
        }
    };
    let id = |what: &str| SharedString::from(format!("{key}-{what}"));
    let clock = match now["startAt"].as_str().and_then(of_iso) {
        Some(ms) => {
            let (pick, away) = (patch("startAt"), patch("startAt"));
            let control = row().gap(px(6.)).child(div().flex_1().min_w_0().child(moment(&id("clock"), ms, ink, move |ms, window, cx| pick(Some(json!(iso(ms))), window, cx)))).child(small(id("clock-off"), i!("x"), "Start now instead").on_click(move |_, window, cx| away(None, window, cx)));
            part("Clock starts at", control, format!("{} \u{b7} shown in your time zone", text(now, "startAt")), ink)
        }
        None => {
            let set_it = patch("startAt");
            part("Clock starts at", row().child(button(id("clock-on"), "Set a time").look(Look::Outline).h(px(28.)).on_click(move |_, window, cx| set_it(Some(json!(iso(now_ms() / 60_000 * 60_000))), window, cx))), "Now, each time you press Run. Set a time to make a run with hours or a cadence repeatable.", ink)
        }
    };
    let subject = |k: &'static str, says: &'static str, window: &mut Window, cx: &mut App| {
        let (held, write) = (now["subject"].clone(), patch("subject"));
        form::line(id(k), &held[k].as_str().map(str::to_string).unwrap_or_else(|| super::model::said(&held[k])), Style::hint(says).small(), Rc::new(move |t, window, cx| {
            let mut next = json!({"type": super::model::said(&held["type"]), "id": super::model::said(&held["id"])});
            next[k] = json!(t);
            let any = truthy(&next["type"]) || truthy(&next["id"]);
            write(any.then_some(next), window, cx)
        }), ink, window, cx)
    };
    let (kind, who) = (subject("type", "test", window, cx), subject("id", "1", window, cx));
    let events = event_triggers(def);
    let by_event = now.get("startEvent").is_some_and(Value::is_object);
    let started = {
        let (write, held, first) = (patch("startEvent"), now["startEvent"].clone(), events.first().cloned().unwrap_or_default());
        choose(id("by"), if by_event { "event" } else { "input" }, "", vec![Choice::new("input", "An input (a manual start, or what a trigger would pass)"), Choice::new("event", "An event, through this draft's event triggers")], Style::default().small(), Rc::new(move |v, window, cx| {
            write((v == "event").then(|| json!({"name": held["name"].as_str().unwrap_or(&first), "payload": if held["payload"].is_null() { json!({}) } else { held["payload"].clone() }})), window, cx)
        }), ink)
    };
    let what = if by_event {
        let held = now["startEvent"].clone();
        let (a, write_a, b, write_b) = (held.clone(), patch("startEvent"), held.clone(), patch("startEvent"));
        let name = form::line(id("event"), text(&held, "name"), Style::hint("lead.assigned").small().mono(), Rc::new(move |t, window, cx| {
            let mut next = a.clone();
            next["name"] = json!(t);
            write_a(Some(next), window, cx)
        }), ink, window, cx);
        let payload = data(&id("payload"), held.get("payload"), "{\n  \"id\": 1\n}", 3, Rc::new(move |v, window, cx| {
            let mut next = b.clone();
            set(&mut next, "payload", v);
            write_b(Some(next), window, cx)
        }), ink, window, cx);
        let about = if events.is_empty() { "This draft has no event trigger, so no event will start a run.".to_string() } else { format!("This draft starts on: {}", events.join(", ")) };
        vec![part("Event name", name, about, ink), part("Event payload (event.*)", payload, "The trigger's own condition, subject and input are applied to it, as in production.", ink)]
    } else {
        vec![part("Input (input.*)", input, "", ink)]
    };
    let more = truthy(&now["state"]) || !list(now, "events").is_empty() || truthy(&now["maxDays"]) || truthy(&now["entry"]);
    let open = flag(&id("more"), more, window, cx);
    if more && !*open.read(cx) {
        // A scenario that has some of it was loaded.
        let seen = flag(&id("more-seen"), false, window, cx);
        if !*seen.read(cx) {
            open.update(cx, |o, _| *o = true);
            seen.update(cx, |s, _| *s = true);
        }
    }
    let on = *open.read(cx);
    let head = press::stop(row().id(id("more-head")), &ink.c).role(Role::Button).aria_expanded(on).gap(px(4.)).text_size(px(12.)).text_color(ink.c.muted_fg).cursor_pointer().hover({ let c = ink.c; move |s| s.text_color(c.foreground) }).child(form::arrow(on, 12., ink)).child("Starting state, events on the way, limits").on_click(move |_, _, cx| flip(&open, !on, cx));
    let body = ui::fold(id("more-body"), on, window, cx, |window, cx| {
        let (a, b, c, d) = (patch("state"), patch("events"), patch("entry"), patch("maxDays"));
        let state = data(&id("state"), now.get("state"), "{\n  \"tz\": \"Africa/Cairo\"\n}", 3, Rc::new(move |v, window, cx| a(v.filter(Value::is_object), window, cx)), ink, window, cx);
        let on_way = data(&id("events"), now.get("events"), "[]", 2, Rc::new(move |v, window, cx| b(v.filter(Value::is_array), window, cx)), ink, window, cx);
        let ways = std::iter::once(Choice::new("", "The draft's first step")).chain(nodes(def).iter().filter(|n| n["type"] != "note").map(|n| Choice::new(text(n, "id"), meta::name_of(n, None)))).collect();
        let entry = choose(id("entry"), text(now, "entry"), "The draft's first step", ways, Style::default().small(), Rc::new(move |v, window, cx| c(super::model::filled(&v), window, cx)), ink);
        let days = form::line(id("days"), &now["maxDays"].as_f64().map(|n| number(n).to_string()).unwrap_or_default(), Style::hint("30").small(), Rc::new(move |t, window, cx| {
            let n = number_of(&t).and_then(|n| n.as_f64()).map(|n| number(n.clamp(1., 120.)));
            if n.is_some() || t.trim().is_empty() {
                d(n, window, cx)
            }
        }), ink, window, cx);
        col()
            .gap(px(12.))
            .pt(px(8.))
            .child(part("Starting state (state.*)", state, "What the run remembers before its first step: for a part of a larger flow tried on its own. Not used when an event starts the run.", ink))
            .child(part("Events on the way", on_way, "Raised at their time while the run is under way: [{ \"at\": \"2026-12-01T13:00:00+02:00\", \"event\": { \"name\": \"...\", \"subject\": { \"type\": \"...\", \"id\": \"...\" }, \"payload\": {} } }]", ink))
            .child(row().items_start().gap(px(8.)).child(part("Start at step", entry, "", ink).flex_1()).child(part("Stop after (days)", days, "", ink).flex_1()))
            .into_any_element()
    });
    section("Start", "When the simulated clock starts, who the run is for, and what starts it. Calling hours, cadences and timeouts are all read off this clock.", None, ink)
        .child(clock)
        .child(part("Subject", row().gap(px(6.)).child(div().flex_1().min_w_0().child(kind)).child(div().min_w_0().flex_1().child(who)), "What the run is for: subject.type and subject.id. An event sent during the run reaches it by this subject.", ink))
        .child(part("Started by", started, "", ink))
        .children(what)
        .child(col().child(head).children(body))
}

// ---- what each step is handed and gives back ----

fn at(all: &[Value], n: usize, v: Option<Value>) -> Value {
    let mut next = all.to_vec();
    match v {
        Some(v) => next[n] = v,
        None => {
            next.remove(n);
        }
    }
    next.into()
}

#[allow(clippy::too_many_arguments)]
fn visit(key: &str, n: usize, v: &Value, step: &Value, info: Option<&Value>, put: Rc<dyn Fn(Option<Value>, &mut Window, &mut App)>, ink: &Ink, window: &mut Window, cx: &mut App) -> Div {
    let v = if v.is_object() { v.clone() } else { json!({}) };
    let ports = replace_ports(meta::ports(step, info));
    let whole = replaced(&v);
    let first = v["port"].as_str().unwrap_or(&ports[0]).to_string();
    let away = put.clone();
    let write = |k: &'static str| {
        let (v, put) = (v.clone(), put.clone());
        move |x: Option<Value>, window: &mut Window, cx: &mut App| {
            let mut next = v.clone();
            set(&mut next, k, x);
            put(Some(next), window, cx)
        }
    };
    let reads = write("input");
    let input = data(&format!("{key}-in"), v.get("input"), "{\n  \"state\": { \"attempts\": 4 },\n  \"last\": { }\n}", 3, Rc::new(move |x, window, cx| reads(x.filter(Value::is_object), window, cx)), ink, window, cx);
    let turn = {
        let (v, put, port) = (v.clone(), put.clone(), first.clone());
        move |on: &bool, window: &mut Window, cx: &mut App| {
            let mut next = v.clone();
            if *on {
                next["port"] = json!(port);
                next["output"] = v["output"].clone();
            } else {
                ["port", "output", "afterMinutes"].iter().for_each(|k| set(&mut next, k, None));
            }
            put(Some(next), window, cx)
        }
    };
    let mut out = col()
        .gap(px(8.))
        .p(px(8.))
        .rounded(px(8.))
        .bg(ink.c.well)
        .child(row().child(div().flex_1().text_size(px(12.)).font_weight(FontWeight::MEDIUM).child(format!("Visit {}", n + 1))).child(small(SharedString::from(format!("{key}-away")), i!("trash"), format!("Remove visit {}", n + 1)).on_click(move |_, window, cx| away(None, window, cx))))
        .child(part("Input: what it reads", input, "state is merged over the run's; last and event replace the previous step's output and the event. Leave empty to read what the run holds.", ink))
        .child(row().items_start().gap(px(8.)).child(Switch::new(SharedString::from(format!("{key}-replace"))).checked(whole).on_click(turn)).child(col().min_w_0().child(div().text_size(px(12.)).line_height(px(17.)).font_weight(FontWeight::MEDIUM).child("Set its output instead of running it")).child(hint("The step does not run on this visit: it leaves on the port you pick with the output you give.", ink))));
    if whole {
        let (port, after, gives, held) = (write("port"), write("afterMinutes"), put.clone(), v.clone());
        let leaves = choose(format!("{key}-port"), &first, "", ports.iter().map(|p| Choice::new(p.clone(), p.replace('_', " "))).collect(), Style::default().small(), Rc::new(move |p, window, cx| port(Some(json!(p)), window, cx)), ink);
        let takes = wait(&format!("{key}-takes"), "takes", v.get("afterMinutes"), "1", after, ink, window, cx);
        let output = data(&format!("{key}-out"), v.get("output").filter(|o| !o.is_null()), "{ }", 2, Rc::new(move |x, window, cx| {
            let mut next = held.clone();
            next["port"] = json!(first);
            next["output"] = x.unwrap_or(Value::Null);
            gives(Some(next), window, cx)
        }), ink, window, cx);
        out = out.child(row().items_end().gap(px(8.)).child(part("Leaves on", leaves, "", ink).flex_1()).child(takes)).child(part("Output: what the next step sees as last", output, "", ink));
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn script(key: &str, step: &Value, info: Option<&Value>, s: &Value, answers: Option<Answer>, put: Set, ink: &Ink, window: &mut Window, cx: &mut App) -> Div {
    let (results, visits) = (list(s, "results").to_vec(), list(s, "visits").to_vec());
    let write = |k: &'static str| {
        let (s, put) = (s.clone(), put.clone());
        move |v: Option<Value>, window: &mut Window, cx: &mut App| {
            let mut next = if s.is_object() { s.clone() } else { json!({}) };
            set(&mut next, k, v);
            put(next, window, cx)
        }
    };
    let mut out = col().gap(px(12.)).pt(px(4.)).pb(px(8.)).pl(px(24.));
    if let Some(a) = answers {
        let small_name = a.label.to_lowercase();
        let mut rows = Vec::new();
        for (n, r) in results.iter().enumerate() {
            let (all, put, gone, away) = (results.clone(), write("results"), results.clone(), write("results"));
            let boxed = data(&format!("{key}-r{n}"), Some(r), "", 1, Rc::new(move |v, window, cx| put(Some(at(&all, n, Some(v.unwrap_or(Value::Null)))), window, cx)), ink, window, cx);
            rows.push(row().items_start().gap(px(6.)).child(div().w(px(18.)).pt(px(6.)).flex_shrink_0().text_right().font_family(MONO).text_size(px(11.)).text_color(ink.c.muted_fg).child((n + 1).to_string())).child(div().flex_1().min_w_0().child(boxed)).child(small(SharedString::from(format!("{key}-r{n}-away")), i!("trash"), format!("Remove {small_name} {}", n + 1)).on_click(move |_, window, cx| away(Some(at(&gone, n, None)), window, cx))));
        }
        let (all, more) = (results.clone(), write("results"));
        let words = if results.is_empty() { format!("Set the {small_name}") } else if a.waits { "Then another".into() } else { "Then a different one".into() };
        let add = adder(SharedString::from(format!("{key}-more")), words, ink).h(px(28.)).on_click(move |_, window, cx| {
            let mut next = all.clone();
            next.push(serde_json::from_str(a.example).unwrap_or_default());
            more(Some(next.into()), window, cx)
        });
        let after = (a.waits || a.label == "Job result").then(|| wait(&format!("{key}-after"), "arrives after", s.get("afterMinutes"), "1", write("afterMinutes"), ink, window, cx));
        let fails = (!a.waits).then(|| {
            let put = write("error");
            form::line(format!("{key}-error"), text(s, "error"), Style::hint("Or fail the step with this error").small(), Rc::new(move |t, window, cx| put(super::model::filled(&t), window, cx)), ink, window, cx)
        });
        out = out.child(col().gap(px(6.)).child(eyebrow(format!("Output: {small_name}"), ink)).child(hint(a.hint, ink).text_size(px(11.)).line_height(px(16.))).children(rows).child(row().flex_wrap().gap(px(12.)).child(add).children(after)).children(fails));
    }
    let mut rows = Vec::new();
    for (n, v) in visits.iter().enumerate() {
        let (all, put) = (visits.clone(), write("visits"));
        rows.push(visit(&format!("{key}-v{n}"), n, v, step, info, Rc::new(move |v, window, cx| put(Some(at(&all, n, v)), window, cx)), ink, window, cx));
    }
    let (all, more) = (visits.clone(), write("visits"));
    out.child(
        col()
            .gap(px(6.))
            .child(eyebrow(if answers.is_some() { "Input, or a set output, per visit" } else { "Input and output, per visit" }, ink))
            .when(visits.is_empty(), |d| d.child(hint(format!("Each time the run reaches this step is a visit. Script one to set what it reads{}.", if answers.is_some() { "" } else { ", or the port and output it leaves with" }), ink).text_size(px(11.)).line_height(px(16.))))
            .children(rows)
            .child(row().child(adder(SharedString::from(format!("{key}-visit")), format!("Script visit {}", visits.len() + 1), ink).h(px(28.)).on_click(move |_, window, cx| {
                let mut next = all.clone();
                next.push(json!({}));
                more(Some(next.into()), window, cx)
            }))),
    )
}

/// Every step with what the scenario says of it. A server that reads only results takes the whole as JSON.
#[allow(clippy::too_many_arguments)]
pub fn scripts(key: &str, def: &Value, types: &Types, now: &Value, forms: bool, put: Set, pick: impl Fn(String, &mut App) + Clone + 'static, ink: &Ink, window: &mut Window, cx: &mut App) -> Div {
    let c = ink.c;
    let raw = flag(&format!("{key}-raw"), false, window, cx);
    let as_json = *raw.read(cx) || !forms;
    let open = super::values::kept(format!("{key}-step"), window, cx, |_, _| None::<String>);
    let current = open.read(cx).clone();
    let others = foreign_keys(now, def);
    let steps: Vec<&Value> = nodes(def).iter().filter(|n| n["type"] != "note").collect();
    let count = steps.iter().filter(|n| tidy_script(&now[text(n, "id")]).is_some()).count() + others.len();
    let title = if count > 0 { format!("Steps \u{b7} {count} scripted") } else { "Steps".into() };
    let about = if forms { "The input and output of each step in this run. A step you leave alone runs as it is and answers every outside call with dummy data." } else { "By step id: { results: [...] } returns those in order (the last repeats); { error } fails the step." };
    let toggle = forms.then(|| {
        let on = *raw.read(cx);
        small(SharedString::from(format!("{key}-as")), if on { i!("list") } else { i!("braces") }, if on { "Edit as a list of steps" } else { "Edit as JSON" }).on_click(move |_, _, cx| flip(&raw, !on, cx)).into_any_element()
    });
    let out = section(title, about, toggle, ink);
    let objects = |put: Put| -> Put { Rc::new(move |v, window, cx| put(Some(v.filter(Value::is_object).unwrap_or_else(|| json!({}))), window, cx)) };
    if as_json {
        let put: Put = { let put = put.clone(); Rc::new(move |v, window, cx| put(v.unwrap_or_default(), window, cx)) };
        return out.child(data(&format!("{key}-all"), Some(now).filter(|n| n.as_object().is_some_and(|o| !o.is_empty())), "{\n  \"<stepId>\": { \"results\": [{ \"ok\": true }] }\n}", 5, objects(put), ink, window, cx));
    }
    let mut rows = Vec::new();
    for n in steps {
        let id = text(n, "id").to_string();
        let info = types.of(n);
        let answers = answer_kind(n, info);
        let said = script_summary(&now[&id], answers).join(" \u{b7} ");
        let on = current.as_ref() == Some(&id);
        let (open, this, pick) = (open.clone(), id.clone(), pick.clone());
        let line = press::stop(row().id(SharedString::from(format!("{key}-{id}"))), &c)
            .role(Role::Button)
            .aria_expanded(on)
            .min_w_0()
            .gap(px(6.))
            .px(px(6.))
            .py(px(4.))
            .rounded(px(6.))
            .cursor_pointer()
            .map(|d| if on { d.bg(c.muted) } else { d.hover(move |s| s.bg(c.hover)) })
            .child(form::arrow(on, 12., ink))
            .child(icon(meta::glyph(info), 14., c.muted_fg))
            .child(col().flex_1().min_w_0().child(div().truncate().text_size(px(12.5)).line_height(px(18.)).child(meta::name_of(n, info))).when(!said.is_empty(), |d| d.child(div().truncate().text_size(px(11.)).line_height(px(15.)).text_color(c.tint).child(said))))
            .child(hint(answers.map_or_else(|| info.map_or(text(n, "type"), |i| text(i, "label")).to_string(), |a| a.label.to_lowercase()), ink).flex_shrink_0().text_size(px(11.)))
            .on_click(move |_, _, cx| {
                open.update(cx, |o, cx| {
                    *o = (!on).then(|| this.clone());
                    cx.notify();
                });
                if !on {
                    pick(this.clone(), cx)
                }
            });
        let body = on.then(|| {
            let (all, put, id) = (now.clone(), put.clone(), id.clone());
            script(&format!("{key}-{id}-s"), n, info, &now[&id].clone(), answers, Rc::new(move |s, window, cx| {
                let mut next = if all.is_object() { all.clone() } else { json!({}) };
                next[&id] = s;
                put(next, window, cx)
            }), ink, window, cx)
        });
        rows.push(col().min_w_0().child(line).children(body));
    }
    let theirs: Value = Value::Object(others.iter().map(|k| (k.clone(), now[k].clone())).collect());
    let (all, put_) = (now.clone(), put);
    let foreign = data(&format!("{key}-others"), Some(&theirs).filter(|_| !others.is_empty()), "{\n  \"other-signal/step\": { \"results\": [{ \"ok\": true }] }\n}", 3, Rc::new(move |v, window, cx| {
        let mut next: super::model::Obj = all.as_object().into_iter().flatten().filter(|(k, _)| !others.contains(k)).map(|(k, v)| (k.clone(), v.clone())).collect();
        next.extend(v.and_then(|v| v.as_object().cloned()).unwrap_or_default());
        put_(next.into(), window, cx)
    }), ink, window, cx);
    out.child(col().gap(px(1.)).children(rows)).child(part("Steps of the signals this one runs", foreign, "Keyed slug/step, in the same shape: { \"results\": [...] } or { \"visits\": [...] }.", ink))
}
