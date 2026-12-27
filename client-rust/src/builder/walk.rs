//! A walk: the draft run with whoever tests it, one question at a time. The server stops at every
//! step it enters and at everything a step asks of the outside, and each answer plays the run again
//! from its start with all the answers so far. So taking one back is only leaving it out.

use super::{
    bits::hint,
    form::{self, Style, pill, section, small},
    ink::Ink,
    keep::{Keep, Words},
    model::{list, node, text, truthy},
    moment::{iso, local},
    path::{Refusal, checks, path_list, pretty, scenario_field},
    question::{Ask, Question},
    scenario::{read_setup, tidy_setup},
    simulate::{INPUT, find, read_input, scenarios},
    simulation::when,
    start,
    state::Builder,
    suggest::{answer_line, kind_label},
};
use crate::{
    chips::press,
    i, net,
    platform::now_ms,
    store::{Tone, store},
    theme::{MONO, colors, px},
    ui::{self, Look, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::rc::Rc;

const KEEPING: Words = Words {
    title: "Save as scenario",
    about: "Keeps every answer of this walk (what each step read or gave back, what each effect answered, how each wait ended) so the walk replays as a scenario.",
    check: "Check how it ends: status, outcome and the steps it ran",
    button: "Save scenario",
    glyph: i!("save"),
    what: "walk",
    same: "Running it takes the same path as this walk.",
    other: "Running it takes another path than this walk: open it to see where.",
    strong: true,
};

pub struct Walk {
    builder: Entity<Builder>,
    input: String,
    setup: Value,
    brief: String,
    /// The saved scenario it starts like.
    like: Option<String>,
    /// How it started. It stays so for as long as the walk goes on.
    start: Option<Value>,
    result: Option<Rc<Value>>,
    answers: Vec<Value>,
    running: bool,
    drafting: bool,
    refusal: Option<Refusal>,
    question: Option<(String, Entity<Question>)>,
    keep: Option<Entity<Keep>>,
    scroll: ScrollHandle,
}

/// What a saved walk starts with, without the checks of the scenario it started like.
fn own_setup(setup: &Value) -> Value {
    let mut out = setup.clone();
    if let Some(o) = out.as_object_mut() {
        o.shift_remove("expect");
    }
    if truthy(&out) && out.as_object().is_some_and(|o| !o.is_empty()) { out } else { Value::Null }
}

/// Which question it is, to know when it is another.
fn name_of(q: &Value) -> String {
    format!("{}:{}:{}:{}:{}", q["index"], text(q, "kind"), text(q, "signal"), text(q, "nodeId"), q["visit"])
}

impl Walk {
    pub fn new(builder: &Entity<Builder>, cx: &mut Context<Self>) -> Self {
        cx.observe(builder, |_, _, cx| cx.notify()).detach();
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { builder: builder.clone(), input: INPUT.into(), setup: json!({}), brief: String::new(), like: None, start: None, result: None, answers: Vec::new(), running: false, drafting: false, refusal: None, question: None, keep: None, scroll: ScrollHandle::new() }
    }

    fn say(&self, tone: Tone, title: &str, detail: &str, cx: &mut Context<Self>) {
        self.builder.update(cx, |b, cx| b.say(tone, title, detail, cx));
    }
    fn liked(&self, cx: &App) -> Option<Value> {
        let id = self.like.as_deref()?;
        scenarios(&self.builder, cx)?.into_iter().find(|s| s["id"] == id)
    }

    fn start_of(&self, cx: &App) -> Result<Value, String> {
        let mut from = match self.liked(cx) {
            Some(s) => json!({"input": s["input"], "setup": s["setup"], "overrides": s["overrides"]}),
            None => json!({"input": read_input(&self.input)?, "setup": tidy_setup(&self.setup), "overrides": {}}),
        };
        // Every replay and the walk that is saved run on one clock, so "now" is only read once.
        if !from["setup"]["startAt"].is_string() {
            if !from["setup"].is_object() {
                from["setup"] = json!({});
            }
            from["setup"]["startAt"] = json!(iso(now_ms()));
        }
        Ok(from)
    }

    fn begin(&mut self, cx: &mut Context<Self>) {
        match self.start_of(cx) {
            Ok(from) => self.replay(from, Vec::new(), false, true, cx),
            Err(why) => self.say(Tone::Error, &why, "", cx),
        }
    }

    fn replay(&mut self, from: Value, answers: Vec<Value>, skip: bool, first: bool, cx: &mut Context<Self>) {
        let b = self.builder.read(cx);
        let mut drive = json!({"answers": answers, "steps": true});
        if skip {
            drive["skipSteps"] = json!(true);
        }
        let body = json!({"definition": **b.def(), "settings": **b.settings(), "scenario": from, "drive": drive});
        let path = format!("{}/simulate", b.path());
        let Some(server) = store(cx).read(cx).server().cloned() else { return };
        (self.running, self.refusal) = (true, None);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = net::api_or_why(&server, "POST", &path, Some(body)).await;
            let _ = this.update(cx, |t, cx| {
                t.running = false;
                cx.notify();
                let v = match result {
                    Ok(v) => v,
                    Err((e, why)) => {
                        t.refusal = Some(Refusal::of(e, &why));
                        return;
                    }
                };
                if v["question"]["diverged"] == true {
                    let n = v["question"]["index"].as_u64().unwrap_or(0) + 1;
                    t.say(Tone::Info, &format!("The draft changed: answers from #{n} on no longer fit and were dropped."), "", cx);
                }
                if let Some(why) = v["notStarted"].as_str() {
                    t.say(Tone::Error, why, "", cx);
                }
                t.answers = list(&v, "answers").to_vec();
                // The canvas lights the way so far. Confirming steps belongs to a scenario's run.
                t.builder.update(cx, |b, cx| {
                    b.inspected = None;
                    b.review.stepwise = false;
                    b.review.load(v.clone());
                    b.reviewed(cx);
                    if let Some(at) = v["question"]["nodeId"].as_str().filter(|_| v["question"]["signal"] == "simulated") {
                        b.show_cards(vec![at.to_string()], cx)
                    }
                });
                t.result = Some(Rc::new(v));
                if first {
                    t.start = Some(from);
                    t.keep = None;
                }
                t.scroll.set_offset(point(px(0.), px(0.)));
            });
        })
        .detach();
    }

    fn answer(&mut self, a: Value, skip: bool, cx: &mut Context<Self>) {
        if let Some(start) = self.start.clone().filter(|_| !self.running) {
            let mut all = self.answers.clone();
            all.push(a);
            self.replay(start, all, skip, false, cx)
        }
    }
    fn undo(&mut self, n: usize, cx: &mut Context<Self>) {
        if let Some(start) = self.start.clone() {
            let kept = self.answers[..n.min(self.answers.len())].to_vec();
            self.replay(start, kept, false, false, cx)
        }
    }

    fn afresh(&mut self, cx: &mut Context<Self>) {
        (self.start, self.result, self.refusal, self.question, self.keep) = (None, None, None, None, None);
        self.answers.clear();
        self.builder.update(cx, |b, cx| {
            b.review.clear();
            b.reviewed(cx)
        });
        cx.notify();
    }

    /// Ask the server's model for the start, or for the answer to a question.
    fn suggest(&self, target: &str, more: Value, cx: &mut App) -> Task<Result<Value, String>> {
        let setup = self.liked(cx).map_or(self.setup.clone(), |s| read_setup(&s["setup"]));
        let b = self.builder.read(cx);
        let mut body = json!({"definition": **b.def(), "settings": **b.settings(), "target": target});
        if !self.brief.trim().is_empty() {
            body["brief"] = json!(self.brief.trim());
        }
        for (k, v) in [("entry", &setup["entry"]), ("event", &setup["startEvent"]["name"])] {
            if truthy(v) {
                body[k] = v.clone();
            }
        }
        for (k, v) in more.as_object().into_iter().flatten() {
            body[k] = v.clone();
        }
        let call = self.builder.update(cx, |b, cx| b.call("POST", "/simulate/suggest", Some(body), cx));
        cx.spawn(async move |_| call.await.map_err(|e| e.to_string()))
    }

    fn draft_start(&mut self, cx: &mut Context<Self>) {
        let by_event = self.setup["startEvent"].is_object();
        self.drafting = true;
        cx.notify();
        let call = self.suggest(if by_event { "event" } else { "input" }, json!({}), cx);
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |t, cx| {
                t.drafting = false;
                cx.notify();
                match result {
                    Ok(v) if v["error"].is_string() => t.say(Tone::Error, text(&v, "error"), "", cx),
                    Ok(v) => {
                        let value = if v["value"].is_null() { json!({}) } else { v["value"].clone() };
                        if by_event && t.setup["startEvent"].is_object() {
                            t.setup["startEvent"]["payload"] = value;
                        } else {
                            t.input = pretty(&value);
                        }
                        if !text(&v, "reason").is_empty() {
                            t.say(Tone::Success, text(&v, "reason"), "", cx);
                        }
                    }
                    Err(why) => t.say(Tone::Error, "Couldn't draft it", &why, cx),
                }
            });
        })
        .detach();
    }

    /// The question it stands at, with what was typed into it for as long as it is the same one.
    fn asked(&mut self, all: &[Value], cx: &mut Context<Self>) -> Option<Entity<Question>> {
        let q = self.result.as_ref()?["question"].clone();
        if !q.is_object() || self.start.is_none() {
            self.question = None;
            return None;
        }
        let name = name_of(&q);
        if self.question.as_ref().is_none_or(|(n, _)| *n != name) {
            let (a, b) = (cx.weak_entity(), cx.weak_entity());
            let steps: Vec<Value> = self.result.as_ref().map(|r| list(r, "steps")).unwrap_or_default().iter().rev().take(500).rev().map(|s| {
                let mut out = json!({"nodeId": s["nodeId"], "nodeType": s["nodeType"], "signal": if s["signal"].is_null() { &s["workflow"] } else { &s["signal"] }, "kind": s["kind"]});
                for k in ["port", "output", "error"] {
                    if let Some(v) = s.get(k) {
                        out[k] = v.clone();
                    }
                }
                out
            }).collect();
            let more = json!({"question": q, "steps": steps});
            let ask = Ask {
                answer: Rc::new(move |v, skip, cx| {
                    let _ = a.update(cx, |t, cx| t.answer(v, skip, cx));
                }),
                suggest: Rc::new(move |cx| match b.upgrade() {
                    Some(t) => {
                        let more = more.clone();
                        t.update(cx, |t, cx| t.suggest("answer", more, cx))
                    }
                    None => Task::ready(Err("The walk is over".into())),
                }),
            };
            let (answers, like) = (self.answers.clone(), self.like.clone());
            let builder = self.builder.clone();
            let made = cx.new(|cx| Question::new(&builder, q, all, &answers, like.as_deref(), ask, cx));
            self.question = Some((name, made));
        }
        let (_, made) = self.question.as_ref()?;
        let running = self.running;
        made.update(cx, |q, _| q.running = running);
        Some(made.clone())
    }

    fn keeping(&mut self, ended: bool, cx: &mut Context<Self>) -> Entity<Keep> {
        let this = cx.weak_entity();
        let builder = self.builder.clone();
        let keep = self.keep.get_or_insert_with(|| {
            let name = format!("Walk {}", local(now_ms()).format("%Y-%m-%d %H:%M"));
            cx.new(|_| {
                Keep::new(&builder, &KEEPING, name, Rc::new(move |said, cx| {
                    let Some(t) = this.upgrade() else { return Task::ready(Err("The walk is over".into())) };
                    t.update(cx, |t, cx| {
                        let start = t.start.clone().unwrap_or_default();
                        let mut walk = json!({"name": said["name"], "input": start["input"], "setup": own_setup(&start["setup"]), "overrides": if start["overrides"].is_object() { start["overrides"].clone() } else { json!({}) }});
                        if let Some(d) = said.get("description") {
                            walk["description"] = d.clone();
                        }
                        let b = t.builder.read(cx);
                        let body = json!({"definition": **b.def(), "settings": **b.settings(), "walk": walk, "answers": t.answers, "expect": said["expect"]});
                        let call = t.builder.update(cx, |b, cx| b.call("POST", "/simulate/save-walk", Some(body), cx));
                        cx.spawn(async move |_, _| call.await.map_err(|e| e.to_string()))
                    })
                }))
            })
        });
        let any = !self.answers.is_empty();
        keep.update(cx, |k, _| {
            k.ready = any;
            k.open_end = (!ended).then(|| "The walk has not ended: the rest of the saved run takes the default answers, with no checks.".into());
        });
        keep.clone()
    }

    fn history(&self, ink: &Ink, window: &Window, cx: &mut Context<Self>) -> Div {
        let c = ink.c;
        let def = self.builder.read(cx).def().clone();
        let running = self.running;
        let rows: Vec<AnyElement> = self.answers.iter().enumerate().map(|(n, a)| {
            let sub = a["signal"].as_str().filter(|s| *s != "simulated").map(str::to_string);
            let id = text(a, "nodeId");
            let name = sub.is_none().then(|| node(&def, id).and_then(|n| n["name"].as_str())).flatten().unwrap_or(id).to_string();
            let (line, kind, bad) = (answer_line(a), text(a, "kind"), truthy(&a["error"]));
            let group = SharedString::from(format!("answer-{n}"));
            let soft = |s: String| div().flex_shrink_0().text_color(c.muted_fg).child(s);
            row()
                .id(("answer", n))
                .group(group.clone())
                .flex_shrink_0()
                .min_w_0()
                .gap(px(8.))
                .h(px(24.))
                .text_size(px(12.))
                .when(kind == "step" && !bad && line == "runs", |d| d.opacity(0.6))
                .child(div().w(px(24.)).flex_shrink_0().text_right().font_family(MONO).text_size(px(11.)).text_color(c.muted_fg).child((n + 1).to_string()))
                .child(if kind == "step" { icon(i!("fast-forward"), 14., c.muted_fg) } else { icon(i!("flask-conical"), 14., c.tint) })
                .child(
                    row()
                        .flex_1()
                        .min_w_0()
                        .gap(px(4.))
                        .child(div().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(name))
                        .children(sub.map(|s| soft(format!("\u{b7} {s}"))))
                        .when(kind != "step", |d| d.child(soft(format!("\u{b7} {}", kind_label(kind)))))
                        .child(div().min_w_0().flex_1().truncate().text_color(if bad { c.destructive } else { c.muted_fg }).child(line)),
                )
                .key_context(press::named(group.clone()))
                .child(div().when(!press::entered(&group, window), |d| d.opacity(0.).group_hover(group, |s| s.opacity(1.))).child(small(("undo-to", n), i!("undo-2"), "Undo to here").disabled(running).on_click(cx.listener(move |t, _, _, cx| t.undo(n, cx)))))
                .when_some(a["at"].as_str().map(|_| when(&a["at"])), |d, at| d.tooltip(ui::tip_of(at)))
                .into_any_element()
        }).collect();
        section(format!("Answers \u{b7} {}", self.answers.len()), "Undo goes back to that question: the walk replays from the start with the answers before it.", None, ink).child(div().id("answers").max_h(px(288.)).overflow_y_scroll().child(col().gap(px(1.)).children(rows)))
    }
}

impl Render for Walk {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        let all = scenarios(&self.builder, cx).unwrap_or_default();
        let started = self.start.is_some();
        let like = self.liked(cx);
        let busy = self.running || self.drafting;
        let this = cx.entity();
        let mut parts: Vec<AnyElement> = Vec::new();

        let again = started.then(|| button("new-walk", "New walk").glyph(i!("rotate-ccw")).look(Look::Ghost).h(px(24.)).px(px(6.)).text_size(px(12.)).disabled(self.running).on_click(cx.listener(|t, _, _, cx| t.afresh(cx))).into_any_element());
        let mut head = section("Walk", "Runs the draft on a fake clock and stops at every step: run it as it is, change what it reads, or give its output back. Tools, HTTP requests, AI steps, agent replies and waits ask what comes back: answer them yourself, or run them for real.", again, &ink);
        if !all.is_empty() {
            let to = this.clone();
            let field = scenario_field("walk-like", &all, self.like.as_deref(), "No: set the start below", started, &ink, Rc::new(move |s, _, cx| to.update(cx, |t, cx| {
                t.like = s.map(|s| text(&s, "id").to_string());
                cx.notify();
            })));
            head = head.child(start::part("Start like a saved scenario", field, "", &ink));
        }
        if let Some(s) = &like {
            head = head.child(hint(format!("Starts as {} does: its input, its start and the visits it sets. Its answers come first among the suggestions at each question.", text(s, "name")), &ink));
        } else if started {
            head = head.child(hint("Started with the input and start set before the walk. New walk to change them.", &ink));
        }
        let to = this.clone();
        let brief = form::page("walk-brief", &self.brief, Style::hint("e.g. The customer replies on the second follow-up and asks for a demo").small().rows(2, 6), Rc::new(move |s, _, cx| to.update(cx, |t, cx| {
            t.brief = s;
            cx.notify();
        })), &ink, window, cx);
        parts.push(head.child(start::part("Describe the case for AI (optional)", brief, "", &ink)).into_any_element());

        if !started {
            let mut set_up = col();
            if like.is_none() {
                let (a, b) = (this.clone(), this.clone());
                let boxed = super::code::Boxed::new(super::code::Lang::Json, INPUT).rows(3, 11).numbered();
                let input = super::code::code("walk-input", &self.input, boxed, Rc::new(move |s, _, cx| a.update(cx, |t, cx| {
                    t.input = s;
                    cx.notify();
                })), &ink, window, cx);
                let def = self.builder.read(cx).def().clone();
                set_up = set_up.child(start::setup("walk-start", &self.setup, &def, Rc::new(move |v, _, cx| b.update(cx, |t, cx| {
                    t.setup = v;
                    cx.notify();
                })), input, &ink, window, cx));
            }
            let what = if self.setup["startEvent"].is_object() { "payload" } else { "input" };
            let keys = row()
                .flex_wrap()
                .gap(px(8.))
                .px(px(16.))
                .pb(px(16.))
                .when(like.is_some(), |d| d.pt(px(16.)))
                .when(like.is_none(), |d| d.child(button("draft-start", format!("Draft {what} with AI")).glyph(i!("sparkles")).look(Look::Outline).busy(self.drafting).disabled(busy).on_click(cx.listener(|t, _, _, cx| t.draft_start(cx)))))
                .child(button("start-walk", "Start walk").glyph(i!("play")).look(Look::Primary).busy(self.running).disabled(busy).on_click(cx.listener(|t, _, _, cx| t.begin(cx))));
            parts.push(set_up.child(keys).into_any_element());
        }
        if let Some(r) = self.refusal.clone() {
            let to = self.builder.clone();
            parts.push(r.draw(&ink, cx.listener(|t, _, _, cx| {
                t.refusal = None;
                cx.notify();
            }), move |card, _, cx| find(&to, card, cx)).into_any_element());
        }
        let question = self.asked(&all, cx);
        let asking = question.is_some();
        parts.extend(question.map(|q| q.into_any_element()));
        if let Some(result) = self.result.clone().filter(|_| started) {
            let run = &result["instance"];
            let status = text(run, "status");
            if !asking && run.is_object() {
                let about = if status == "waiting" { "The run is parked with nothing left to ask: it waits on something no answer moves." } else { "" };
                parts.push(
                    section("Walk ended", about, None, &ink)
                        .child(row().gap(px(8.)).child(pill(status.to_string(), status, &ink)).child(hint(format!("at {}", when(&result["endedAt"])), &ink)))
                        .children(run["error"].as_str().map(|e| div().text_size(px(12.)).text_color(c.destructive).child(e.to_string())))
                        .child(super::code::listed("walk-result", &pretty(&run["context"]["result"]), 420., &ink))
                        .children(checks(list(&result, "checks"), &ink))
                        .into_any_element(),
                );
            }
            if !self.answers.is_empty() {
                parts.push(self.history(&ink, window, cx).into_any_element());
            }
            let ended = !asking && matches!(status, "completed" | "failed");
            parts.push(self.keeping(ended, cx).into_any_element());
            let steps = list(&result, "steps");
            if !steps.is_empty() {
                let to = self.builder.clone();
                parts.push(section(format!("Path \u{b7} {} steps", steps.len()), "The steps that finished so far, with the time whenever the clock moved. A dot marks a step an answer or the scenario set. Click one to find it on the canvas.", None, &ink).child(path_list("walk-path", steps, 320., &ink, move |card, cx| find(&to, card, cx))).into_any_element());
            }
        }
        let mut body = col();
        for (n, p) in parts.into_iter().enumerate() {
            body = body.when(n > 0, |d| d.child(div().h(px(1.)).flex_shrink_0().bg(c.border))).child(p);
        }
        div().id("walk").size_full().overflow_y_scroll().track_scroll(&self.scroll).child(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_saved_walk_leaves_out_the_checks_it_did_not_make() {
        assert_eq!(own_setup(&json!({"startAt": "x", "expect": {"status": "done"}})), json!({"startAt": "x"}));
        assert_eq!((own_setup(&json!({"expect": {}})), own_setup(&Value::Null)), (Value::Null, Value::Null));
        assert_ne!(name_of(&json!({"index": 0, "visit": 1})), name_of(&json!({"index": 0, "visit": 2})));
    }
}
