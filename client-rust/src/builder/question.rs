//! What a walk stands at: a step about to run, or something it asked of the outside. It says what
//! was asked and takes what comes back, by hand, from a scenario, from the model, or by doing it for
//! real and looking at what came.

use super::{
    bits::{hint, mono},
    code::{Boxed, Lang, code, listed, shown},
    dialogs,
    form::{self, Choice, Style, choose, section, small},
    ink::Ink,
    keep::trouble,
    meta,
    model::{node, number, put, text, truthy},
    path::pretty,
    scenario::{replace_ports, replaced},
    simulate::{find, server_name},
    simulation::when,
    start::part,
    state::Builder,
    suggest::{Suggestion, can_fail, effect_hint, is_timeout, kind_label, live, live_hint, live_warning, presets, saved, waits},
    values::number_of,
};
use crate::{
    i,
    store::Tone,
    theme::{colors, px},
    ui::{self, Look, button, col, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{rc::Rc, time::Duration};

pub type Answer = Rc<dyn Fn(Value, bool, &mut App)>;
pub type Suggest = Rc<dyn Fn(&mut App) -> Task<Result<Value, String>>>;

pub struct Ask {
    /// The answer, and whether to run on to the next thing asked of the outside.
    pub answer: Answer,
    pub suggest: Suggest,
}

#[derive(Clone, Copy, PartialEq)]
enum Does {
    Run,
    Input,
    Pin,
}

const HAND: &str = "__custom";
const FAIL: &str = "__fail";
const LIVE: &str = "__live";
/// How often something done for real is looked at.
const POLL: Duration = Duration::from_millis(1500);

pub struct Question {
    builder: Entity<Builder>,
    q: Value,
    key: String,
    ask: Ask,
    offers: Vec<Suggestion>,
    ports: Vec<String>,
    pub running: bool,
    // A step about to run.
    does: Does,
    input: String,
    port: String,
    output: String,
    minutes: Option<f64>,
    // Either way: what it fails with.
    fail: Option<String>,
    // What comes back, and where it is from.
    source: String,
    back: String,
    drafting: bool,
    reason: String,
    job: Option<Value>,
    _follow: Option<Task<()>>,
}

fn read(t: &str) -> Result<Value, String> {
    serde_json::from_str(t).map_err(|e| e.to_string())
}

/// What a step is to read instead: an object of nothing but the state, the last output and the event.
fn read_step_input(t: &str) -> Result<Value, String> {
    let v = read(t)?;
    let o = v.as_object().ok_or("Must be an object: { state?, last?, event? }")?;
    if let Some(k) = o.keys().find(|k| !matches!(k.as_str(), "state" | "last" | "event")) {
        return Err(format!("Unknown key \"{k}\": only state, last and event"));
    }
    if o.get("state").is_some_and(|s| !s.is_object()) {
        return Err("state must be an object".into());
    }
    Ok(v)
}

impl Question {
    pub fn new(builder: &Entity<Builder>, q: Value, scenarios: &[Value], answers: &[Value], like: Option<&str>, ask: Ask, cx: &mut Context<Self>) -> Self {
        let b = builder.read(cx);
        let step = q["kind"] == "step";
        let mut offers = saved(&q, scenarios, answers, like);
        if !step {
            offers.extend(presets(&q, b.def(), &b.types));
        }
        let own = (q["signal"] == "simulated").then(|| node(b.def(), text(&q, "nodeId"))).flatten();
        let ports = own.map(|n| replace_ports(meta::ports(n, b.types.of(n)))).unwrap_or_default();
        let key = format!("q{}-{}-{}", q["index"], text(&q, "nodeId"), q["visit"]);
        let mut this = Self {
            builder: builder.clone(),
            key,
            ask,
            ports,
            running: false,
            does: Does::Run,
            input: "{\n  \"state\": {}\n}".into(),
            port: String::new(),
            output: "null".into(),
            minutes: None,
            fail: None,
            source: HAND.into(),
            back: "{}".into(),
            drafting: false,
            reason: String::new(),
            job: None,
            _follow: None,
            offers,
            q,
        };
        this.port = this.ports.first().cloned().unwrap_or_default();
        if !step && let Some(first) = this.offers.first().cloned() {
            this.take(&first);
        }
        this
    }

    fn step(&self) -> bool {
        self.q["kind"] == "step"
    }
    fn failure(&self) -> String {
        format!("Simulated failure of {}", self.q["nodeName"].as_str().unwrap_or(text(&self.q, "nodeId")))
    }

    /// Fill the boxes with an offer.
    fn take(&mut self, s: &Suggestion) {
        if self.step() {
            match &s.error {
                Some(e) => (self.does, self.fail) = (Does::Pin, Some(e.clone())),
                None => self.fill(s.value.as_ref().unwrap_or(&Value::Null)),
            }
            return;
        }
        self.source = s.id.clone();
        self.fail = s.error.clone();
        self.back = if s.error.is_some() { String::new() } else { pretty(s.value.as_ref().unwrap_or(&Value::Null)) };
    }
    fn fill(&mut self, v: &Value) {
        if replaced(v) {
            (self.does, self.fail) = (Does::Pin, None);
            if let Some(p) = v["port"].as_str().filter(|p| !p.is_empty()) {
                self.port = p.into();
            }
            self.output = pretty(&v["output"]);
            self.minutes = v["afterMinutes"].as_f64();
        } else if truthy(&v["input"]) {
            (self.does, self.input) = (Does::Input, pretty(&v["input"]));
        } else {
            self.does = Does::Run;
        }
    }

    fn draft(&mut self, cx: &mut Context<Self>) {
        self.drafting = true;
        cx.notify();
        let suggest = self.ask.suggest.clone();
        cx.spawn(async move |this, cx| {
            let call = cx.update(|cx| suggest(cx));
            let result = call.await;
            let _ = this.update(cx, |t, cx| {
                t.drafting = false;
                cx.notify();
                match result {
                    Ok(v) => {
                        let error = v["error"].as_str().map(str::to_string);
                        let id = if error.is_some() { FAIL } else { HAND };
                        let error = error.filter(|_| t.step() || can_fail(text(&t.q, "kind")));
                        let id = if error.is_some() { id } else { HAND };
                        t.take(&Suggestion { id: id.into(), label: String::new(), value: Some(v["value"].clone()), error });
                        t.reason = text(&v, "reason").to_string();
                    }
                    Err(why) => t.builder.update(cx, |b, cx| b.say(Tone::Error, "Couldn't draft it", &why, cx)),
                }
            });
        })
        .detach();
    }

    /// What is wrong with what is typed.
    fn wrong(&self) -> Option<String> {
        if self.fail.is_some() && (!self.step() || self.does == Does::Pin) {
            return None;
        }
        match (self.step(), self.does) {
            (true, Does::Run) => None,
            (true, Does::Input) => read_step_input(&self.input).err(),
            (true, Does::Pin) => read(&self.output).err(),
            _ => read(&self.back).err(),
        }
    }

    fn answer(&self) -> Option<Value> {
        let mut out = json!({"kind": self.q["kind"], "nodeId": self.q["nodeId"]});
        if self.q["signal"] != "simulated" {
            out["signal"] = self.q["signal"].clone();
        }
        let pinned = !self.step() || self.does == Does::Pin;
        if let Some(e) = self.fail.as_ref().filter(|_| pinned) {
            out["error"] = json!(if e.trim().is_empty() { "Simulated failure" } else { e.trim() });
            return Some(out);
        }
        out["value"] = match (self.step(), self.does) {
            (true, Does::Run) => json!({}),
            (true, Does::Input) => json!({"input": read_step_input(&self.input).ok()?}),
            (true, Does::Pin) => {
                let mut v = json!({"output": read(&self.output).ok()?});
                put(&mut v, "port", super::model::filled(&self.port));
                put(&mut v, "afterMinutes", self.minutes.filter(|m| *m > 0.).map(number));
                v
            }
            _ => read(&self.back).ok()?,
        };
        Some(out)
    }

    fn submit(&mut self, skip: bool, cx: &mut Context<Self>) {
        if self.running {
            return;
        }
        if let Some(a) = self.answer() {
            let answer = self.ask.answer.clone();
            // The walk it goes to holds this question.
            cx.defer(move |cx| answer(a, skip, cx));
        }
    }

    // ---- doing it for real ----

    fn really(&mut self, allowed: bool, cx: &mut Context<Self>) {
        let mut body = json!({"kind": self.q["kind"], "request": self.q["request"]});
        if allowed {
            body["allowWrites"] = json!(true);
        }
        let call = self.builder.update(cx, |b, cx| b.call("POST", "/simulate/live", Some(body), cx));
        self._follow = Some(cx.spawn(async move |this, cx| {
            let mut result = call.await;
            loop {
                let going = this.update(cx, |t, cx| {
                    cx.notify();
                    match result {
                        Ok(mut v) => {
                            t.follow(v["job"].take());
                        }
                        Err(e) => {
                            match t.job.as_mut().filter(|j| j["status"] == "running") {
                                Some(j) => (j["status"], j["error"]) = (json!("failed"), json!(e.to_string())),
                                None => t.builder.update(cx, |b, cx| b.say(Tone::Error, "Couldn't run it", &e.to_string(), cx)),
                            }
                        }
                    }
                    t.job.as_ref().filter(|j| j["status"] == "running").map(|j| text(j, "id").to_string())
                });
                let Ok(Some(id)) = going else { return };
                cx.background_executor().timer(POLL).await;
                let Ok(call) = this.update(cx, |t, cx| t.builder.update(cx, |b, cx| b.call("GET", &format!("/simulate/live/{}", crate::net::encode(&id)), None, cx))) else { return };
                result = call.await;
            }
        }));
    }
    fn follow(&mut self, job: Value) {
        if job["status"] == "done" {
            (self.source, self.back, self.fail) = (LIVE.into(), pretty(&job["value"]), None);
        }
        self.job = Some(job);
    }
    fn stop_waiting(&mut self, cx: &mut Context<Self>) {
        let Some(id) = self.job.as_ref().map(|j| text(j, "id").to_string()) else { return };
        let call = self.builder.update(cx, |b, cx| b.call("DELETE", &format!("/simulate/live/{}", crate::net::encode(&id)), None, cx));
        self._follow = Some(cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |t, cx| {
                cx.notify();
                match result {
                    Ok(mut v) => t.follow(v["job"].take()),
                    Err(e) => t.builder.update(cx, |b, cx| b.say(Tone::Error, "Couldn't stop it", &e.to_string(), cx)),
                }
            });
        }));
    }
    fn busy_live(&self) -> bool {
        self.job.as_ref().is_some_and(|j| j["status"] == "running")
    }

    fn for_real(&self, ink: &Ink, cx: &mut Context<Self>) -> Div {
        let c = ink.c;
        let kind = text(&self.q, "kind");
        let job = self.job.as_ref();
        let head = if self.busy_live() {
            let detail = job.and_then(|j| j["detail"].as_str()).unwrap_or("Running for real...").to_string();
            row().gap(px(8.)).child(ui::spinner(14., c.tint)).child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(ink.soft).child(detail)).child(button("stop-waiting", "Stop waiting").glyph(i!("square")).look(Look::Outline).h(px(26.)).text_size(px(12.)).on_click(cx.listener(|t, _, _, cx| t.stop_waiting(cx))))
        } else {
            let warning = live_warning(&self.q, |s| server_name(s, cx));
            let title = format!("Run {} for real?", kind_label(kind).to_lowercase());
            let this = cx.entity();
            row().flex_wrap().gap(px(8.)).child(hint(live_hint(&self.q), ink).flex_1().min_w(px(120.))).child(button("for-real", if job.is_some() { "Run for real again" } else { "Run for real" }).glyph(i!("zap")).look(Look::Outline).h(px(26.)).text_size(px(12.)).disabled(self.running).on_click(move |_, window, cx| match &warning {
                Some(why) => {
                    let this = this.clone();
                    dialogs::confirm(&title, why, "Run for real", false, move |_, cx| this.update(cx, |t, cx| t.really(true, cx)), window, cx)
                }
                None => this.update(cx, |t, cx| t.really(false, cx)),
            }))
        };
        let status = job.map_or("", |j| text(j, "status"));
        let failable = can_fail(kind);
        col()
            .gap(px(6.))
            .p(px(8.))
            .rounded(px(8.))
            .bg(c.card)
            .child(head)
            .children(job.filter(|_| status != "running").and_then(|j| j["detail"].as_str()).map(|d| hint(d.to_string(), ink).text_size(px(11.))))
            .when(status == "failed", |d| {
                let why = job.and_then(|j| j["error"].as_str()).unwrap_or("Failed").to_string();
                let said = why.clone();
                d.child(row().items_start().gap(px(8.)).child(trouble(why, ink).flex_1().min_w_0()).when(failable, |d| d.child(form::quiet("use-failure", "Use as the failure", ink, cx.listener(move |t, _, _, cx| {
                    (t.source, t.back, t.fail) = (FAIL.into(), String::new(), Some(said.clone()));
                    cx.notify();
                })))))
            })
            .when(status == "cancelled", |d| d.child(hint("Stopped waiting. What it started goes on, and nothing is undone.", ink)))
    }

    // ---- the two kinds ----

    fn set(cx: &Context<Self>, change: impl Fn(&mut Self, String) + 'static) -> form::Said {
        let this = cx.entity();
        Rc::new(move |s, _, cx| this.update(cx, |t, cx| {
            change(t, s);
            cx.notify();
        }))
    }

    fn fails_with(&self, name: &'static str, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let said = Self::set(cx, |t, s| t.fail = Some(s));
        part(name, form::page(format!("{}-fail", self.key), self.fail.as_deref().unwrap_or_default(), Style::hint("").small().rows(2, 6), said, ink, window, cx), "", ink)
    }

    fn about_step(&mut self, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let p = self.q["request"].clone();
        let mut out = Vec::new();
        let reads = json!({"config": p["config"], "last": p["last"], "event": p["event"], "state": p["state"]});
        out.push(
            part("What it reads: its settings resolved, the previous output, the event and the state", shown(format!("{}-reads", self.key), &pretty(&reads), Lang::Json, 220., ink), "", ink)
                .children(p["error"].as_str().map(|e| trouble(format!("Its settings do not resolve: {e}"), ink)))
                .when(truthy(&p["scripted"]), |d| d.child(hint("The starting scenario sets this visit; an answer is laid over it key by key:", ink).text_color(ink.soft)).child(listed(format!("{}-scripted", self.key), &pretty(&p["scripted"]), 420., ink)))
                .into_any_element(),
        );
        if !self.offers.is_empty() {
            let offers = self.offers.iter().map(|o| Choice::new(o.id.clone(), o.label.clone())).collect();
            let said = Self::set(cx, |t, id| {
                if let Some(s) = t.offers.iter().find(|o| o.id == id).cloned() {
                    t.take(&s)
                }
            });
            out.push(part("From saved scenarios", choose(format!("{}-offers", self.key), "", &ui::plural(self.offers.len(), "suggestion"), offers, Style::default().small().locked(self.running), said, ink), "", ink).into_any_element());
        }
        let this = cx.entity();
        out.push(
            ui::segmented("step-does", ["Run it", "Change input", "Give back"], self.does as usize, move |n, _, cx| this.update(cx, |t, cx| {
                t.does = [Does::Run, Does::Input, Does::Pin][n];
                cx.notify();
            }))
            .fill()
            .into_any_element(),
        );
        if self.does == Does::Input {
            let bad = read_step_input(&self.input).is_err();
            let boxed = code(format!("{}-input", self.key), &self.input.clone(), Boxed::new(Lang::Json, "").rows(3, 14).bad(bad), Self::set(cx, |t, s| t.input = s), ink, window, cx);
            out.push(part("{ state, last, event }: state is merged key by key, last and event are replaced. The step still runs.", boxed, "", ink).into_any_element());
        }
        if self.does == Does::Pin {
            let leaves = if self.ports.is_empty() {
                form::line(format!("{}-port", self.key), &self.port, Style::hint("port (empty: its first)").small(), Self::set(cx, |t, s| t.port = s), ink, window, cx)
            } else {
                let ways = self.ports.iter().map(|p| Choice::new(p.clone(), p.replace('_', " "))).chain([Choice::new(FAIL, "Fails with an error")]).collect();
                let now = if self.fail.is_some() { FAIL } else { &self.port };
                choose(format!("{}-port", self.key), now, "", ways, Style::default().small(), Self::set(cx, |t, v| if v == FAIL { t.fail = Some(t.failure()) } else { (t.fail, t.port) = (None, v) }), ink)
            };
            out.push(part("Leaves by", leaves, "", ink).into_any_element());
            if self.fail.is_some() {
                out.push(self.fails_with("Error message (on every attempt of this visit: its retries and On error apply)", ink, window, cx).into_any_element());
            } else {
                let bad = read(&self.output).is_err();
                let boxed = code(format!("{}-output", self.key), &self.output.clone(), Boxed::new(Lang::Json, "").rows(3, 14).bad(bad), Self::set(cx, |t, s| t.output = s), ink, window, cx);
                out.push(part("Its output (the step does not run)", boxed, "", ink).into_any_element());
                let minutes = self.minutes.map(|m| number(m).to_string()).unwrap_or_default();
                let boxed = form::line(format!("{}-takes", self.key), &minutes, Style::hint("0").small(), Self::set(cx, |t, s| {
                    if s.trim().is_empty() {
                        t.minutes = None
                    } else if let Some(n) = number_of(&s).and_then(|n| n.as_f64()) {
                        t.minutes = Some(n.max(0.))
                    }
                }), ink, window, cx);
                out.push(row().gap(px(6.)).child(hint("Takes", ink)).child(div().w(px(64.)).child(boxed)).child(hint("simulated min", ink)).into_any_element());
            }
        }
        out
    }

    fn about_effect(&mut self, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let kind = text(&self.q, "kind").to_string();
        let r = self.q["request"].clone();
        let waiting = waits(&kind);
        let mut out = Vec::new();
        if waiting {
            let name = |s: &str| mono(s.to_string()).text_color(ink.c.foreground);
            let keyed = r["key"].as_str().filter(|k| !k.is_empty());
            let until = if truthy(&r["timeoutAt"]) { format!(", at most until {}", when(&r["timeoutAt"])) } else { ", with no timeout".into() };
            out.push(row().flex_wrap().items_end().gap_x(px(4.)).text_size(px(12.)).line_height(px(18.)).text_color(ink.soft).child("Waits for").child(name(r["event"].as_str().unwrap_or("an event"))).when_some(keyed, |d, k| d.child("keyed").child(name(k))).child(div().min_w_0().child(format!("{}. An answer arrives one simulated minute later.", until.trim_start_matches(", ")))).into_any_element());
        } else {
            out.push(part("The request the step made", shown(format!("{}-request", self.key), &pretty(&r), Lang::Json, 260., ink), "", ink).into_any_element());
        }
        if live(&kind) {
            out.push(self.for_real(ink, cx).into_any_element());
        }
        let mut ways: Vec<Choice> = self.offers.iter().map(|o| Choice::new(o.id.clone(), o.label.clone())).collect();
        if self.source == LIVE {
            ways.push(Choice::new(LIVE, "From the real run"));
        }
        ways.push(Choice::new(HAND, "By hand"));
        if can_fail(&kind) {
            ways.push(Choice::new(FAIL, "Fails with an error"));
        }
        let said = Self::set(cx, |t, id| match id.as_str() {
            HAND => {
                if t.fail.take().is_some() {
                    t.back = "{}".into();
                }
                t.source = id;
            }
            FAIL => (t.source, t.back, t.fail) = (id, String::new(), Some(t.failure())),
            LIVE => {}
            _ => {
                if let Some(s) = t.offers.iter().find(|o| o.id == id).cloned() {
                    t.take(&s)
                }
            }
        });
        out.push(part(if waiting { "What happens" } else { "What comes back" }, choose(format!("{}-source", self.key), &self.source, "", ways, Style::default().small(), said, ink), "", ink).into_any_element());
        if self.source == LIVE {
            out.push(hint("From the real run: edit it before going on if you need to.", ink).text_color(ink.soft).into_any_element());
        }
        if self.fail.is_some() {
            out.push(self.fails_with("Error message", ink, window, cx).into_any_element());
        } else {
            let now = read(&self.back);
            let boxed = code(format!("{}-back", self.key), &self.back.clone(), Boxed::new(Lang::Json, "").rows(4, 17).bad(now.is_err()), Self::set(cx, |t, s| {
                t.back = s;
                if t.source != LIVE {
                    t.source = HAND.into();
                }
            }), ink, window, cx);
            let nothing = waiting && now.as_ref().is_ok_and(is_timeout);
            out.push(part(effect_hint(&kind), boxed, if nothing { "Delivers nothing: the wait's own timeout decides." } else { "" }, ink).into_any_element());
        }
        out
    }
}

impl Render for Question {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        let q = self.q.clone();
        let own = q["signal"] == "simulated";
        let id = text(&q, "nodeId").to_string();
        let mut line = if self.step() { q["nodeType"].as_str().unwrap_or("step").to_string() } else { kind_label(text(&q, "kind")).to_string() };
        if !own {
            line += &format!(" \u{b7} in {}", text(&q, "signal"));
        }
        if let Some(n) = q["visit"].as_u64().filter(|n| *n > 1) {
            line += &format!(" \u{b7} visit {n}");
        }
        let body = if self.step() { self.about_step(&ink, window, cx) } else { self.about_effect(&ink, window, cx) };
        let wrong = self.wrong();
        let stuck = self.running || self.busy_live();
        let to = self.builder.clone();
        let card = id.clone();
        let head = row()
            .items_start()
            .min_w_0()
            .gap(px(8.))
            .child(col().flex_1().min_w_0().child(div().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::SEMIBOLD).child(q["nodeName"].as_str().unwrap_or(&id).to_string())).child(row().min_w_0().gap(px(4.)).child(hint(line, &ink).min_w_0().truncate()).child(mono(format!("\u{b7} {id}")).min_w_0().truncate().text_color(c.muted_fg))))
            .when(own, |d| d.child(small("show-question", i!("crosshair"), "Show on the canvas").on_click(move |_, _, cx| find(&to, card.clone(), cx))));
        let at = hint(when(&q["at"]), &ink).text_size(px(11.)).into_any_element();
        section(format!("Question {}", q["index"].as_u64().unwrap_or(0) + 1), "", Some(at), &ink).child(
            col()
                .gap(px(10.))
                .p(px(12.))
                .rounded(px(10.))
                .border_1()
                .border_color(c.tint)
                .bg(ink.accent_soft.opacity(ink.accent_soft.a * 0.5))
                .child(head)
                .children(body)
                .children(wrong.clone().map(|w| trouble(w, &ink)))
                .child(col().gap(px(4.)).child(row().child(button("draft-answer", "Draft with AI").glyph(i!("sparkles")).look(Look::Outline).h(px(26.)).text_size(px(12.)).busy(self.drafting).disabled(stuck || self.drafting).on_click(cx.listener(|t, _, _, cx| t.draft(cx))))).when(!self.reason.is_empty(), |d| d.child(hint(format!("AI: {}", self.reason), &ink).text_color(ink.soft))))
                .child(
                    row()
                        .flex_wrap()
                        .gap(px(8.))
                        .child(button("next", "Next").glyph(i!("play")).look(Look::Primary).busy(self.running).disabled(stuck || wrong.is_some()).on_click(cx.listener(|t, _, _, cx| t.submit(false, cx))))
                        .child(button("next-effect", "To the next effect").glyph(i!("skip-forward")).look(Look::Outline).tip("Answer this, then run the steps as they are until the next tool, request, AI step, reply or wait").disabled(stuck || wrong.is_some()).on_click(cx.listener(|t, _, _, cx| t.submit(true, cx)))),
                ),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn what_a_step_reads_is_only_its_three_parts() {
        assert_eq!(read_step_input("{\"state\": {\"a\": 1}, \"last\": 2}"), Ok(json!({"state": {"a": 1}, "last": 2})));
        assert_eq!(read_step_input("[]"), Err("Must be an object: { state?, last?, event? }".into()));
        assert_eq!(read_step_input("{\"input\": 1}"), Err("Unknown key \"input\": only state, last and event".into()));
        assert_eq!(read_step_input("{\"state\": 1}"), Err("state must be an object".into()));
        assert!(read_step_input("{").is_err());
    }
}
