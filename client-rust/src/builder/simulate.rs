//! Running the draft on a made-up clock: a scenario is set up, run in one go, and gone over step by
//! step where each happens on the canvas. The other way is a walk, which asks as it goes.

use super::{
    bits::hint,
    code::{Boxed, Lang, code, listed},
    form::{self, Style, pill, section, small},
    ink::Ink,
    keep::trouble,
    model::{list, nodes, text},
    path::{Refusal, path_list, path_row, pretty, scenario_field, unfold},
    scenario::{read_scripts, read_setup, simulate_body, tidy_scripts, tidy_setup},
    simulation::{branch_reason, outcome, state_changes, time_jump, wait_line, when},
    sources::server_row,
    start,
    state::{Builder, Mode, own_step},
    walk::Walk,
};
use crate::{
    chips::press,
    coming,
    float::{Contextual as _, Item},
    i, net,
    pages::{failed, fetch},
    store::{Tone, store},
    theme::{MONO, colors, px},
    ui::{self, Button, Dim, Look, Switch, button, col, icon, row},
};
use gpui_kit::{component::input, prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::rc::Rc;

/// The input a run starts with until another is written.
pub const INPUT: &str = "{\n  \"id\": 1\n}";

/// A stored value in its box: nothing for null and for an empty object.
fn in_box(v: &Value) -> String {
    if v.is_null() || v.as_object().is_some_and(|o| o.is_empty()) { String::new() } else { pretty(v) }
}

pub fn read_input(typed: &str) -> Result<Value, String> {
    if typed.trim().is_empty() { Ok(json!({})) } else { serde_json::from_str(typed).map_err(|_| "Input is not valid JSON".into()) }
}

pub fn scenarios(builder: &Entity<Builder>, cx: &App) -> Option<Vec<Value>> {
    fetch(&kept_at(builder, cx), cx).map(|v| list(&v, "simulations").to_vec())
}

fn kept_at(builder: &Entity<Builder>, cx: &App) -> String {
    format!("{}/simulations", builder.read(cx).path())
}

/// A tool's server by its name.
pub fn server_name(id: &str, cx: &App) -> String {
    server_row(id, cx).map_or(id.to_string(), |s| text(&s, "name").to_string())
}

#[derive(Clone, Copy, PartialEq)]
enum Making {
    Name,
    Brief,
}

pub struct Simulate {
    builder: Entity<Builder>,
    walk: Option<Entity<Walk>>,
    input: String,
    setup: Value,
    scripts: Value,
    scenario: Option<String>,
    making: Option<Making>,
    typed: String,
    /// The box for it was just asked for, so the caret goes there.
    asked: bool,
    busy: bool,
    running: bool,
    refusal: Option<Refusal>,
    note: String,
    /// The box for what should have happened was asked for.
    noting: bool,
    scroll: ScrollHandle,
    focus: FocusHandle,
}

/// What a key is called, on the button it stands for. The arrows are drawn: the letters have none.
#[derive(Clone, Copy)]
enum Key {
    Letter(&'static str),
    Mark(ui::Glyph),
}

impl Key {
    fn drawn(self, tone: Hsla) -> AnyElement {
        match self {
            Key::Letter(k) => div().font_family(MONO).text_size(px(10.)).child(k).into_any_element(),
            Key::Mark(g) => icon(g, 11., tone).into_any_element(),
        }
    }
}

impl Simulate {
    pub fn new(builder: &Entity<Builder>, cx: &mut Context<Self>) -> Self {
        cx.observe(builder, |_, _, cx| cx.notify()).detach();
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { builder: builder.clone(), walk: None, input: INPUT.into(), setup: json!({}), scripts: json!({}), scenario: None, making: None, typed: String::new(), asked: false, busy: false, running: false, refusal: None, note: String::new(), noting: false, scroll: ScrollHandle::new(), focus: cx.focus_handle() }
    }

    fn say(&self, tone: Tone, title: &str, detail: &str, cx: &mut Context<Self>) {
        self.builder.update(cx, |b, cx| b.say(tone, title, detail, cx));
    }

    fn load(&mut self, s: Option<&Value>, cx: &mut Context<Self>) {
        self.scenario = s.map(|s| text(s, "id").to_string());
        if let Some(s) = s {
            (self.input, self.setup, self.scripts) = (in_box(&s["input"]), read_setup(&s["setup"]), read_scripts(&s["overrides"]));
        }
        cx.notify();
    }

    /// What is on screen as a scenario keeps it.
    fn kept(&self, scripted: bool) -> Result<Value, String> {
        let mut out = json!({"input": read_input(&self.input)?, "overrides": tidy_scripts(&self.scripts)});
        if scripted {
            out["setup"] = tidy_setup(&self.setup).unwrap_or_default();
        }
        Ok(out)
    }

    fn write(&mut self, method: &'static str, rest: String, body: Option<Value>, cx: &mut Context<Self>, done: impl FnOnce(&mut Self, Value, &mut Context<Self>) + 'static) {
        self.busy = true;
        cx.notify();
        let call = self.builder.update(cx, |b, cx| b.call(method, &rest, body, cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |t, cx| {
                t.busy = false;
                cx.notify();
                match result {
                    Ok(v) => {
                        let path = format!("{}/simulations", t.builder.read(cx).path());
                        store(cx).update(cx, |s, cx| s.invalidate(&[&path], cx));
                        done(t, v, cx)
                    }
                    Err(e) => t.say(Tone::Error, "Couldn't save the scenario", &e.to_string(), cx),
                }
            });
        })
        .detach();
    }

    fn make(&mut self, cx: &mut Context<Self>) {
        let typed = self.typed.trim().to_string();
        let scripted = store(cx).read(cx).has("signalStepScripts");
        match self.making {
            Some(Making::Brief) => {
                let b = self.builder.read(cx);
                let mut body = json!({"definition": **b.def(), "settings": **b.settings()});
                if !typed.is_empty() {
                    body["brief"] = json!(typed);
                }
                self.write("POST", "/simulations/generate".into(), Some(body), cx, |t, v, cx| {
                    t.load(Some(&v["simulation"]), cx);
                    t.say(Tone::Success, &format!("Drafted \"{}\"", text(&v["simulation"], "name")), "", cx);
                    (t.making, t.typed) = (None, String::new());
                });
            }
            Some(Making::Name) if !typed.is_empty() => match self.kept(scripted) {
                Ok(mut body) => {
                    body["name"] = json!(typed);
                    self.write("POST", "/simulations".into(), Some(body), cx, |t, v, cx| {
                        t.scenario = v["simulation"]["id"].as_str().map(str::to_string);
                        (t.making, t.typed) = (None, String::new());
                        cx.notify();
                    });
                }
                Err(why) => self.say(Tone::Error, &why, "", cx),
            },
            _ => {}
        }
    }

    /// `came` is whether the list is here yet, or why it will not be.
    fn library(&mut self, all: &[Value], came: Result<bool, String>, scripted: bool, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let now = all.iter().find(|s| Some(text(s, "id")) == self.scenario.as_deref()).cloned();
        let busy = self.busy;
        let mut out = section("Scenarios", "Saved ways to run this signal: a start, an input and each step's input and output. Pick one to load it, then Run.", None, ink);
        if let Err(why) = came {
            out = out.child(trouble(why, ink));
        } else if came == Ok(false) {
            out = out.child(ui::skeleton("scenario-coming", coming::WIDE, 32., &ink.c));
        } else if all.is_empty() {
            out = out.child(hint("No scenarios yet. Save the editors as one, or draft one with AI.", ink));
        } else {
            let this = cx.entity();
            let pick = scenario_field("scenario", all, self.scenario.as_deref(), "None: set the run up below", false, ink, Rc::new(move |s, _, cx| this.update(cx, |t, cx| t.load(s.as_ref(), cx))));
            out = out.child(row().min_w_0().gap(px(4.)).child(div().flex_1().min_w_0().child(pick)).children(now.as_ref().map(|s| {
                let id = text(s, "id").to_string();
                small("scenario-away", i!("trash"), format!("Delete \"{}\"", text(s, "name"))).disabled(busy).on_click(cx.listener(move |t, _, _, cx| {
                    let rest = format!("/simulations/{}", net::encode(&id));
                    t.scenario = None;
                    t.write("DELETE", rest, None, cx, |_, _, _| {});
                }))
            })));
        }
        if let Some(about) = now.as_ref().map(|s| text(s, "description")).filter(|d| !d.is_empty()) {
            out = out.child(hint(about.to_string(), ink).text_size(px(11.)).text_color(ink.soft));
        }
        if let Some(making) = self.making {
            let ai = making == Making::Brief;
            let this = cx.entity();
            let name = if ai { "scenario-brief" } else { "scenario-name" };
            let boxed = form::line(name, &self.typed, Style::hint(if ai { "What should it test? (optional)" } else { "Scenario name" }).small(), Rc::new(move |s, _, cx| this.update(cx, |t, cx| {
                t.typed = s;
                cx.notify();
            })), ink, window, cx);
            if std::mem::take(&mut self.asked) {
                form::focus_line(name, window, cx);
            }
            let ready = ai || !self.typed.trim().is_empty();
            return out.child(
                row()
                    .gap(px(6.))
                    .capture_action(cx.listener(|t, _: &input::Enter, _, cx| {
                        cx.stop_propagation();
                        t.make(cx)
                    }))
                    .child(div().flex_1().min_w_0().child(boxed))
                    .child(button("make", if ai { "Draft" } else { "Save" }).glyph(if ai { i!("sparkles") } else { i!("save") }).look(Look::Primary).busy(busy).disabled(!ready).on_click(cx.listener(|t, _, _, cx| t.make(cx))))
                    .child(small("make-no", i!("x"), "Cancel").disabled(busy).on_click(cx.listener(|t, _, _, cx| {
                        t.making = None;
                        cx.notify();
                    }))),
            );
        }
        let ask = |making: Making| {
            cx.listener(move |t: &mut Self, _: &ClickEvent, _: &mut Window, cx: &mut Context<Self>| {
                (t.making, t.typed, t.asked) = (Some(making), String::new(), true);
                cx.notify();
            })
        };
        let key = |id: &'static str, words: String, glyph| button(id, words).glyph(glyph).look(Look::Outline).h(px(28.)).text_size(px(12.)).disabled(busy);
        let (a, b) = (ask(Making::Name), ask(Making::Brief));
        out.child(
            row()
                .flex_wrap()
                .gap(px(6.))
                .children(now.map(|s| {
                    let (id, name) = (text(&s, "id").to_string(), text(&s, "name").to_string());
                    key("save-over", format!("Save to \"{name}\""), i!("save")).max_w_full().on_click(cx.listener(move |t, _, _, cx| match t.kept(scripted) {
                        Ok(body) => {
                            let name = name.clone();
                            t.write("PATCH", format!("/simulations/{}", net::encode(&id)), Some(body), cx, move |t, _, cx| t.say(Tone::Success, &format!("Saved \"{name}\""), "", cx))
                        }
                        Err(why) => t.say(Tone::Error, &why, "", cx),
                    }))
                }))
                .child(key("save-new", "Save as new".into(), i!("save")).on_click(a))
                .child(key("draft-ai", "Draft with AI".into(), i!("sparkles")).on_click(b)),
        )
    }

    fn run(&mut self, all: &[Value], scripted: bool, cx: &mut Context<Self>) {
        let input = match read_input(&self.input) {
            Ok(v) => v,
            Err(why) => return self.say(Tone::Error, &why, "", cx),
        };
        let keeps = store(cx).read(cx).has("signalSimulationRuns");
        let b = self.builder.read(cx);
        let none = json!({});
        let mut body = simulate_body(b.def(), b.settings(), &input, if scripted { &self.setup } else { &none }, &self.scripts);
        if keeps {
            body["save"] = all.iter().find(|s| Some(text(s, "id")) == self.scenario.as_deref()).map_or(json!({}), |s| json!({"scenarioId": s["id"], "scenarioName": s["name"]}));
        }
        let path = format!("{}/simulate", b.path());
        let Some(server) = store(cx).read(cx).server().cloned() else { return };
        (self.running, self.refusal) = (true, None);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = net::api_or_why(&server, "POST", &path, Some(body)).await;
            let _ = this.update(cx, |t, cx| {
                t.running = false;
                cx.notify();
                match result {
                    Ok(v) => {
                        t.builder.update(cx, |b, cx| {
                            b.inspected = None;
                            b.noting = false;
                            b.review.load(v);
                            b.reviewed(cx)
                        });
                        t.scroll.set_offset(point(px(0.), px(0.)));
                        if keeps {
                            let runs = path.replace("/simulate", "/simulation-runs");
                            store(cx).update(cx, |s, cx| s.invalidate(&[&runs], cx));
                        }
                    }
                    Err((e, why)) => t.refusal = Some(Refusal::of(e, &why)),
                }
            });
        })
        .detach();
    }

    // ---- the step that is gone over ----

    fn review(&mut self, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Option<Div> {
        let c = ink.c;
        let b = self.builder.read(cx);
        let step = b.review.current()?.clone();
        let result = b.review.result.clone()?;
        let steps = list(&result, "steps");
        let (at, count) = (b.review.cursor, steps.len());
        let def = b.def().clone();
        let name_of = |id: &str| nodes(&def).iter().find(|n| n["id"] == id).and_then(|n| n["name"].as_str()).unwrap_or(id).to_string();
        let here = own_step(&step) && nodes(&def).iter().any(|n| n["id"] == step["nodeId"]);
        let tone = match text(&step, "kind") {
            "error" => c.destructive,
            "wait" => c.warning,
            "end" => c.success,
            _ => ink.cat("flow"),
        };
        let line = |glyph, words: AnyElement| row().items_start().gap(px(6.)).text_size(px(12.)).line_height(px(18.)).text_color(ink.soft).child(div().pt(px(2.)).child(icon(glyph, 14., c.muted_fg))).child(div().min_w_0().child(words));
        let part = (at as f32 / count.max(1) as f32).clamp(0., 1.);
        let head = col()
            .gap(px(8.))
            .child(
                row()
                    .gap(px(8.))
                    .child(div().text_size(px(13.)).font_weight(FontWeight::SEMIBOLD).child("Confirm step"))
                    .child(div().px(px(6.)).rounded(px(4.)).bg(c.muted).font_family(MONO).text_size(px(10.5)).line_height(px(17.)).text_color(ink.soft).child(format!("{}/{count}", at + 1)))
                    .child(div().flex_1())
                    .child(small("stop-review", i!("x"), "Stop reviewing").on_click(cx.listener(|t, _, _, cx| t.builder.update(cx, |b, cx| {
                        b.review.stepwise = false;
                        b.reviewed(cx)
                    })))),
            )
            .child(ui::meter("review-progress", part, c.tint, &c, window, cx))
            .child(col().child(div().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(step["nodeName"].as_str().unwrap_or(text(&step, "nodeId")).to_string())).child(hint(when(&step["at"]), ink).text_size(px(11.))));
        let mut out = col().gap(px(12.)).p(px(16.)).child(head);
        if !here {
            let of = step["signal"].as_str().unwrap_or(text(&step, "workflow"));
            out = out.child(div().px(px(8.)).py(px(6.)).rounded(px(7.)).bg(c.muted).text_size(px(12.)).line_height(px(17.)).text_color(ink.soft).child(format!("In subflow {of}, so it has no step on this canvas.")));
        }
        if let Some(jump) = time_jump(steps, at) {
            out = out.child(row().gap(px(6.)).text_size(px(11.)).text_color(c.muted_fg).child(icon(i!("clock"), 12., c.muted_fg)).child(jump));
        }
        out = out.child(
            row()
                .min_w_0()
                .gap(px(8.))
                .child(row().flex_shrink_0().gap(px(4.)).px(px(8.)).h(px(22.)).rounded_full().bg(tone.opacity(0.13)).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(tone).child(icon(if step["kind"] == "done" { i!("arrow-right") } else { i!("circle-dot") }, 12., tone)).child(outcome(&step)))
                .when_some(step["next"].as_str(), |d, next| d.child(row().min_w_0().gap(px(4.)).text_size(px(12.)).text_color(ink.soft).child("then").child(div().min_w_0().truncate().text_color(c.foreground).font_weight(FontWeight::MEDIUM).child(name_of(next))))),
        );
        if let Some(why) = branch_reason(&step, &def) {
            out = out.child(line(i!("git-branch"), div().font_family(MONO).text_size(px(11.)).child(why).into_any_element()));
        }
        if let Some(waits) = wait_line(&step["wait"]).filter(|_| step["kind"] == "wait") {
            out = out.child(line(i!("clock"), div().child(format!("Waits {waits}")).into_any_element()));
        }
        if !text(&step, "error").is_empty() {
            out = out.child(div().px(px(8.)).py(px(6.)).rounded(px(7.)).bg(c.destructive.opacity(0.1)).text_size(px(12.)).line_height(px(17.)).text_color(c.destructive).child(text(&step, "error").to_string()));
        }
        for m in list(&step, "messages") {
            out = out.child(line(i!("send"), div().child(format!("Sent: {}", text(m, "text"))).into_any_element()));
        }
        for m in list(&step, "turns") {
            out = out.child(line(i!("message-square"), div().line_clamp(4).child(format!("Asked an agent: {}", text(m, "prompt"))).into_any_element()));
        }
        for (n, t) in list(&step, "toolCalls").iter().enumerate() {
            let what = t["args"]["mutation"].as_str().or(t["args"]["query"].as_str()).unwrap_or(text(t, "tool"));
            out = out.child(unfold(&format!("call-{at}-{n}"), format!("{what} \u{b7} {}", text(t, "tool")), &t["args"], false, false, ink, window, cx));
        }
        let changes = state_changes(steps, at);
        if !changes.is_empty() {
            let brief = |v: &Option<Value>| v.as_ref().map(|v| super::schema::clipped(&v.to_string(), 48));
            let more = changes.len().saturating_sub(8);
            out = out.child(
                col().gap(px(4.)).child(div().text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(ink.soft).child("State changed")).child(
                    col()
                        .gap(px(2.))
                        .p(px(6.))
                        .rounded(px(7.))
                        .bg(c.muted)
                        .font_family(MONO)
                        .text_size(px(11.))
                        .line_height(px(17.))
                        .children(changes.iter().take(8).map(|(k, before, after)| {
                            row()
                                .min_w_0()
                                .gap(px(8.))
                                .child(div().flex_shrink_0().text_color(ink.code(super::ink::Code::Key)).child(k.clone()))
                                .children(brief(before).map(|b| div().min_w_0().truncate().text_color(c.muted_fg).line_through().child(b)))
                                .when(before.is_some() && after.is_some(), |d| d.child(div().text_color(c.muted_fg).child("\u{203a}")))
                                .children(brief(after).map(|a| div().min_w_0().truncate().child(a)))
                        }))
                        .when(more > 0, |d| d.child(div().text_color(c.muted_fg).child(format!("and {more} more")))),
                ),
            );
        }
        if step["scripted"] == true {
            out = out.child(div().text_size(px(11.)).text_color(c.tint).child("Answered or set by the scenario, not dummy data."));
        }
        for (k, label) in [("input", "Input"), ("output", "Output")] {
            if !step[k].is_null() {
                out = out.child(unfold(&format!("{k}-{at}"), label, &step[k], false, false, ink, window, cx));
            }
        }
        Some(out)
    }

    fn decide(&mut self, ok: bool, cx: &mut Context<Self>) {
        let note = std::mem::take(&mut self.note);
        self.builder.update(cx, |b, cx| {
            if !ok && !b.noting {
                b.noting = true;
                return cx.notify();
            }
            b.noting = false;
            b.review.decide(ok, super::model::filled(note.trim()).and_then(|v| v.as_str().map(str::to_string)).filter(|_| !ok));
            b.reviewed(cx)
        });
        cx.notify();
    }

    /// The two answers, which stay in reach while the step runs on above them.
    fn verdicts(&mut self, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let c = ink.c;
        let b = self.builder.read(cx);
        let (at, count, noting) = (b.review.cursor, b.review.steps().len(), b.noting);
        let asked = noting && !std::mem::replace(&mut self.noting, noting);
        self.noting = noting;
        let note = noting.then(|| {
            let this = cx.entity();
            let el = form::line("verdict-note", &self.note, Style::hint("What should have happened? Enter to save").small().bad(true), Rc::new(move |s, _, cx| this.update(cx, |t, cx| {
                t.note = s;
                cx.notify();
            })), ink, window, cx);
            if asked {
                form::focus_line("verdict-note", window, cx);
            }
            div()
                .capture_action(cx.listener(|t, _: &input::Enter, window, cx| {
                    cx.stop_propagation();
                    // The box goes, and the keys go on.
                    window.focus(&t.focus, cx);
                    t.decide(false, cx)
                }))
                .capture_action(cx.listener(|t, _: &input::Escape, window, cx| {
                    cx.stop_propagation();
                    window.focus(&t.focus, cx);
                    t.builder.update(cx, |b, cx| {
                        b.noting = false;
                        cx.notify();
                    })
                }))
                .child(el)
        });
        let wide = |id: &'static str, words: &'static str, glyph, key: Key, look: Look| {
            let tone = if matches!(look, Look::Primary) { c.primary_fg } else { c.foreground };
            Button::new(id).look(look).content(row().w_full().gap(px(6.)).child(icon(glyph, 14., tone)).child(div().flex_1().text_left().child(words)).child(div().opacity(0.6).child(key.drawn(tone)))).flex_1().h(px(36.)).px(px(12.))
        };
        let step = |f: fn(&mut super::simulation::Review)| {
            cx.listener(move |t: &mut Self, _: &ClickEvent, _: &mut Window, cx: &mut Context<Self>| {
                t.builder.update(cx, |b, cx| {
                    f(&mut b.review);
                    b.noting = false;
                    b.reviewed(cx)
                })
            })
        };
        let foot = |id: &'static str, words: &'static str, glyph, key: Option<Key>| {
            Button::new(id).look(Look::Ghost).dim(Dim::Xs).content(row().gap(px(4.)).text_size(px(11.)).text_color(c.muted_fg).child(icon(glyph, 12., c.muted_fg)).child(words).when_some(key, |d, key| d.child(row().h(px(16.)).px(px(4.)).rounded(px(3.)).bg(c.muted).child(key.drawn(c.muted_fg)))))
        };
        col()
            .flex_shrink_0()
            .gap(px(8.))
            .px(px(16.))
            .py(px(12.))
            .border_t_1()
            .border_color(c.border)
            .bg(c.card)
            .children(note)
            .child(row().gap(px(6.)).child(wide("right", "Looks right", i!("check"), Key::Mark(i!("corner-down-left")), Look::Primary).on_click(cx.listener(|t, _, _, cx| t.decide(true, cx)))).child(wide("wrong", if noting { "Save" } else { "Wrong" }, i!("x"), Key::Letter("N"), Look::Outline).when(noting, |b| b.border_color(c.destructive).tint(c.destructive)).on_click(cx.listener(|t, _, _, cx| t.decide(false, cx)))))
            .child(
                row()
                    .flex_wrap()
                    .gap(px(2.))
                    .child(foot("review-back", "Back", i!("chevron-left"), Some(Key::Mark(i!("arrow-left")))).disabled(at == 0).on_click(step(super::simulation::Review::back)))
                    .child(foot("review-skip", "Skip to next decision", i!("fast-forward"), Some(Key::Letter("S"))).tip("Confirm plain steps and stop at the next call, write, branch, wait, error or breakpoint").on_click(step(super::simulation::Review::skip)))
                    .child(div().flex_1())
                    .child(foot("review-rest", "All right", i!("chevrons-right"), None).tip(format!("Confirm all {} remaining steps", count - at.min(count))).on_click(step(super::simulation::Review::confirm_rest))),
            )
    }

    // ---- what came of it ----

    fn outcome(&mut self, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let c = ink.c;
        let mut out = Vec::new();
        let b = self.builder.read(cx);
        let Some(result) = b.review.result.clone() else { return out };
        let steps = list(&result, "steps");
        let (at, stepwise, reviewing) = (b.review.cursor, b.review.stepwise, b.review.current().is_some());
        let (verdicts, stops) = (b.review.verdicts.clone(), b.review.breakpoints.clone());
        let tint = ink.accent_soft;
        if let Some(why) = result["notStarted"].as_str() {
            out.push(section("Not started", "", None, ink).child(div().text_size(px(12.)).text_color(c.destructive).child(why.to_string())).into_any_element());
        }
        let go = |n: usize| {
            cx.listener(move |t: &mut Self, _: &ClickEvent, _: &mut Window, cx: &mut Context<Self>| {
                t.builder.update(cx, |b, cx| {
                    b.review.cursor = n;
                    b.noting = false;
                    b.reviewed(cx)
                });
                t.scroll.set_offset(point(px(0.), px(0.)));
            })
        };
        let wrong: Vec<usize> = { let mut w: Vec<usize> = verdicts.iter().filter(|v| !v.1.ok).map(|v| *v.0).collect(); w.sort_unstable(); w };
        if stepwise && !steps.is_empty() {
            let right = verdicts.len() - wrong.len();
            let tally = row().gap(px(8.)).text_size(px(11.)).child(div().text_color(c.success).child(format!("{right} right"))).child(div().text_color(if wrong.is_empty() { c.muted_fg } else { c.destructive }).child(format!("{} wrong", wrong.len())));
            let rows = steps.iter().enumerate().map(|(n, s)| {
                let stop = stops.contains(text(s, "nodeId"));
                let (card, group) = (text(s, "nodeId").to_string(), SharedString::from(format!("step-{n}")));
                let mark = match verdicts.get(&n) {
                    Some(v) if v.ok => icon(i!("check"), 14., c.success).into_any_element(),
                    Some(_) => icon(i!("x"), 14., c.destructive).into_any_element(),
                    None => div().size(px(14.)).flex_shrink_0().into_any_element(),
                };
                let on = reviewing && n == at;
                let halts = {
                    let (builder, card) = (self.builder.clone(), card.clone());
                    move |cx: &mut App| builder.update(cx, |b, cx| {
                        b.review.toggle_breakpoint(&card);
                        cx.notify();
                    })
                };
                let line = row().id(("reviewed", n)).flex_1().min_w_0().px(px(4.)).py(px(3.)).rounded(px(6.)).when(on, |d| d.bg(tint)).child(path_row(s, steps, Some(mark), ink)).context(move |menu, _, _| {
                    let halts = halts.clone();
                    menu.width(232.).item(Item::new("Stop here when skipping").glyph(i!("square")).checked(stop).on_click(move |_, _, cx| halts(cx)))
                });
                // One that is still to come has only its breakpoint.
                let line = if n <= at { line.cursor_pointer().when(!on, |d| d.hover(move |s| s.bg(c.hover))).on_click(go(n)) } else { line.opacity(0.4) };
                let dot = row().id(("stop", n)).justify_center().size(px(18.)).flex_shrink_0().cursor_pointer().tooltip(ui::tip_of(if stop { "Remove breakpoint" } else { "Stop here when skipping" })).child(div().size(px(10.)).rounded_full().border_1().map(|d| if stop { d.border_color(c.destructive).bg(c.destructive) } else { d.border_color(c.foreground.opacity(0.)).group_hover(group.clone(), move |s| s.border_color(ink.line_strong)) })).on_click(cx.listener(move |t, _, _, cx| {
                    t.builder.update(cx, |b, cx| {
                        b.review.toggle_breakpoint(&card);
                        cx.notify();
                    })
                }));
                press::row_in(n.to_string(), line, move |line| row().group(group).flex_shrink_0().gap(px(2.)).child(dot).child(line).into_any_element())
            });
            let list = press::rows("all-steps", rows).gap(px(1.)).tall(px(288.));
            out.push(section(if reviewing { format!("All {} steps", steps.len()) } else { format!("Reviewed {} steps", steps.len()) }, "Click a step to go back to it. The dot sets a breakpoint: skipping always stops there.", Some(tally.into_any_element()), ink).child(list).into_any_element());
        }
        if stepwise && reviewing {
            return out;
        }
        if stepwise && !steps.is_empty() {
            let body = if wrong.is_empty() {
                row().gap(px(6.)).text_size(px(12.)).text_color(c.success).child(icon(i!("check"), 14., c.success)).child(format!("All {} steps look right.", steps.len()))
            } else {
                col().gap(px(6.)).children(wrong.iter().filter_map(|n| Some((*n, steps.get(*n)?))).map(|(n, s)| {
                    let note = verdicts.get(&n).and_then(|v| v.note.clone());
                    press::stop(col().id(("wrong", n)), &c)
                        .role(Role::Button)
                        .px(px(8.))
                        .py(px(6.))
                        .rounded(px(7.))
                        .border_1()
                        .border_color(c.destructive.opacity(0.35))
                        .text_size(px(12.))
                        .line_height(px(17.))
                        .cursor_pointer()
                        .hover(move |s| s.bg(c.hover))
                        .child(row().gap(px(6.)).child(format!("{}. {}", n + 1, s["nodeName"].as_str().unwrap_or(text(s, "nodeId")))).child(div().text_color(c.muted_fg).child(outcome(s))))
                        .children(note.map(|n| div().text_color(ink.soft).child(n)))
                        .on_click(go(n))
                }))
            };
            out.push(section("Review", "", None, ink).child(body).into_any_element());
        }
        let instance = &result["instance"];
        let status = instance["status"].as_str().unwrap_or("-");
        out.push(
            section("Result", "", None, ink)
                .child(row().gap(px(8.)).child(pill(status.replace('_', " "), status, ink)).child(hint(format!("ended {}", when(&result["endedAt"])), ink)))
                .children(instance["error"].as_str().map(|e| div().text_size(px(12.)).text_color(c.destructive).child(e.to_string())))
                .child(listed("result", &pretty(&instance["context"]["result"]), 420., ink))
                .into_any_element(),
        );
        if !stepwise && !steps.is_empty() {
            let to = self.builder.clone();
            out.push(section(format!("Path \u{b7} {} steps", steps.len()), "Every step the run took, in order, with the time whenever the clock moved. A dot marks a step the scenario answered. Click one to find it on the canvas.", None, ink).child(path_list("path", steps, 384., ink, move |card, cx| find(&to, card, cx))).into_any_element());
        }
        let calls = list(&result, "toolCalls");
        let mut rows = Vec::new();
        for (n, t) in calls.iter().take(60).enumerate() {
            let name = format!("{}  {}.{}", when(&t["at"]), server_name(text(t, "server"), cx), text(t, "tool"));
            rows.push(unfold(&format!("tool-call-{n}"), name, &t["args"], false, false, ink, window, cx));
        }
        out.push(section(format!("Tool calls \u{b7} {}", calls.len()), "", None, ink).child(col().gap(px(6.)).children(rows)).into_any_element());
        out
    }
}

/// Pick a card and bring it into view.
pub fn find(builder: &Entity<Builder>, card: String, cx: &mut App) {
    builder.update(cx, |b, cx| {
        b.show_cards(vec![card.clone()], cx);
        b.select(Some(card), cx)
    })
}

/// The keys of the review, for whoever is not writing. Gives whether it was one of them.
pub fn review_key(builder: &Entity<Builder>, k: &str, cx: &mut App) -> bool {
    builder.update(cx, |b, cx| {
        if b.review.current().is_none() || b.mode != Mode::Scenarios {
            return false;
        }
        match k {
            "enter" | "y" => b.review.decide(true, None),
            "n" | "x" => {
                b.noting = true;
                cx.notify();
                return true;
            }
            "s" => b.review.skip(),
            "left" if b.review.cursor > 0 => b.review.back(),
            _ => return false,
        }
        b.noting = false;
        b.reviewed(cx);
        true
    })
}

impl Render for Simulate {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        let (walks, library, scripted, keeps) = {
            let shared = store(cx);
            let s = shared.read(cx);
            (s.has("signalSimulationWalk"), s.has("signalSimulations"), s.has("signalStepScripts"), s.has("signalSimulationRuns"))
        };
        let mode = if walks { self.builder.read(cx).mode } else { Mode::Scenarios };
        let to = self.builder.clone();
        let modes = walks.then(|| div().flex_shrink_0().px(px(16.)).pt(px(16.)).child(ui::segmented("simulate-mode", ["Walk step by step", "Scenarios"], (mode == Mode::Scenarios) as usize, move |n, _, cx| to.update(cx, |b, cx| b.set_mode(if n == 0 { Mode::Walk } else { Mode::Scenarios }, cx))).fill()));
        if mode == Mode::Walk {
            let walk = match &self.walk {
                Some(w) => w.clone(),
                None => self.walk.insert(cx.new(|cx| Walk::new(&self.builder, cx))).clone(),
            };
            return col().size_full().children(modes).child(div().flex_1().min_h_0().child(walk)).into_any_element();
        }
        let saved = library.then(|| scenarios(&self.builder, cx)).unwrap_or(Some(Vec::new()));
        let all = saved.clone().unwrap_or_default();
        // One asked for from elsewhere is opened once the list has it.
        if let Some(asked) = self.builder.read(cx).scenario.clone()
            && let Some(s) = all.iter().find(|s| s["id"] == *asked)
        {
            self.load(Some(s), cx);
            self.builder.update(cx, |b, _| b.scenario = None);
        }
        let review = self.review(&ink, window, cx);
        let foot = review.is_some().then(|| self.verdicts(&ink, window, cx));
        let rule = || div().h(px(1.)).flex_shrink_0().bg(c.border);
        let mut parts: Vec<AnyElement> = Vec::new();
        parts.extend(review.map(|r| r.into_any_element()));
        if library {
            let refused = if saved.is_none() { failed(&kept_at(&self.builder, cx), cx) } else { None };
            parts.push(self.library(&all, refused.map_or(Ok(saved.is_some()), Err), scripted, &ink, window, cx).into_any_element());
        }
        let this = cx.entity();
        let input = {
            let this = this.clone();
            code("simulate-input", &self.input, Boxed::new(Lang::Json, INPUT).rows(3, 11).numbered(), Rc::new(move |s, _, cx| this.update(cx, |t, cx| {
                t.input = s;
                cx.notify();
            })), &ink, window, cx)
        };
        let (def, types) = {
            let b = self.builder.read(cx);
            (b.def().clone(), b.types.clone())
        };
        if scripted {
            let this = this.clone();
            parts.push(start::setup("simulate-start", &self.setup, &def, Rc::new(move |v, _, cx| this.update(cx, |t, cx| {
                t.setup = v;
                cx.notify();
            })), input, &ink, window, cx).into_any_element());
        } else {
            parts.push(section("Input", "What the run starts with (input.*).", None, &ink).child(input).into_any_element());
        }
        let to = self.builder.clone();
        parts.push(start::scripts("simulate-scripts", &def, &types, &self.scripts, scripted, Rc::new(move |v, _, cx| this.update(cx, |t, cx| {
            t.scripts = v;
            cx.notify();
        })), move |card, cx| find(&to, card, cx), &ink, window, cx).into_any_element());
        let (stepwise, again) = { let r = &self.builder.read(cx).review; (r.stepwise, r.result.is_some()) };
        let about = format!("Runs the current draft on a fake clock. Nothing real is called: every tool, HTTP, AI and agent step answers what the steps above say, or dummy data.{}", if keeps { " Each run is kept under Runs, flagged as a simulation." } else { "" });
        let rows = all.clone();
        parts.push(
            section("Simulate", about, None, &ink)
                .child(
                    row()
                        .items_start()
                        .gap(px(8.))
                        .child(Switch::new("stepwise").checked(stepwise).on_click(cx.listener(|t, on: &bool, _, cx| {
                            let on = *on;
                            t.builder.update(cx, |b, cx| {
                                b.review.stepwise = on;
                                b.reviewed(cx)
                            })
                        })))
                        .child(col().min_w_0().child(div().text_size(px(12.)).line_height(px(18.)).font_weight(FontWeight::MEDIUM).child("Confirm every step")).child(hint("The panel shows each step and the canvas zooms to it. Press Enter if it looks right, N if not, S to skip to the next decision.", &ink))),
                )
                .child(row().child(button("run-simulation", if again { "Run again" } else { "Run" }).glyph(i!("bug-play")).look(Look::Primary).busy(self.running).on_click(cx.listener(move |t, _, _, cx| t.run(&rows, scripted, cx)))))
                .into_any_element(),
        );
        if let Some(r) = self.refusal.clone() {
            let to = self.builder.clone();
            parts.push(r.draw(&ink, cx.listener(|t, _, _, cx| {
                t.refusal = None;
                cx.notify();
            }), move |card, _, cx| find(&to, card, cx)).into_any_element());
        }
        parts.extend(self.outcome(&ink, window, cx));
        let mut body = col();
        for (n, p) in parts.into_iter().enumerate() {
            body = body.when(n > 0, |d| d.child(rule())).child(p);
        }
        col().size_full().track_focus(&self.focus).children(modes).child(div().id("simulate").flex_1().min_h_0().overflow_y_scroll().track_scroll(&self.scroll).child(body)).children(foot).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn an_empty_input_is_an_empty_object() {
        assert_eq!((read_input("  "), read_input("[1]"), read_input("{")), (Ok(json!({})), Ok(json!([1])), Err("Input is not valid JSON".to_string())));
        assert_eq!((in_box(&json!({})), in_box(&Value::Null), in_box(&json!([]))), (String::new(), String::new(), "[]".into()));
    }
}
