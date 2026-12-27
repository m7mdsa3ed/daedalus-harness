//! One run: what it waits for, what each step of it did, the threads it used, what it has planned,
//! what it holds, and the log it wrote.

use super::{
    act,
    ask::{Asks, age},
    home,
    kit::{self, Head, Section, Tone, Width},
    rows::{self, Row},
    signal,
    steps,
    trace,
    visits::{self, Message, Visit, Went},
    words::{lasted, live, minutes, run_status, seconds, stamp, text, until, wait_sentence},
};
use crate::{
    coming,
    dock::go,
    float::{self, Contextual as _, Item},
    i,
    pages::fetch,
    platform::now_ms,
    route::Route,
    store::store,
    theme::{Colors, MONO, colors, px},
    ui::{self, Dim, Look, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{collections::HashSet, rc::Rc};

pub const KINDS: &str = "/api/signals/node-types";

pub struct Run {
    signal: String,
    path: String,
    /// What has been folded open.
    open: HashSet<String>,
    goto: Option<String>,
    asks: Asks,
    width: Width,
}

fn words(id: String, said: &str, cx: &App) -> AnyElement {
    crate::transcript::prose(SharedString::from(id), said.to_string(), false, cx).text_size(px(14.)).line_height(px(22.)).into_any_element()
}

/// A notice as it was sent, whole. `meant` is one read off the step that would have sent it.
fn notice(id: String, n: &Value, step: Option<String>, meant: bool, c: &Colors, cx: &App) -> AnyElement {
    let level = n["level"].as_str().unwrap_or("info").to_string();
    let tone = match level.as_str() {
        "error" => Some(c.destructive),
        "warn" => Some(c.warning),
        _ => None,
    };
    let at = n["createdAt"].as_i64().unwrap_or(0);
    let says = [Some(if meant { "Notification" } else { "Sent to the inbox" }.to_string()), Some(level), step, (!meant).then(|| minutes(at))].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ");
    let (body, data, fg) = (text(&n["body"]), &n["data"], c.foreground);
    let held = data.as_object().is_some_and(|d| !d.is_empty()) || data.as_array().is_some_and(|d| !d.is_empty());
    col()
        .w_full()
        .min_w_0()
        .px(px(16.))
        .py(px(12.))
        .rounded(px(12.))
        .bg(tone.map_or(c.well, |t| t.opacity(0.08)))
        .child(
            row()
                .items_start()
                .gap(px(12.))
                .child(super::home::notice_mark(n, false, c))
                .child(
                    col()
                        .flex_1()
                        .min_w_0()
                        .child(div().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(n["title"].as_str().filter(|t| !t.is_empty()).unwrap_or("Notification").to_string()))
                        .child(kit::small(says, c).id(SharedString::from(format!("{id}-at"))).when(!meant, |d| d.tooltip(ui::tip_of(stamp(at))))),
                )
                .when(!meant, |d| d.child(rows::stop(kit::small("Inbox", c).id(SharedString::from(format!("{id}-inbox"))), c).role(Role::Link).flex_shrink_0().cursor_pointer().hover(move |s| s.text_color(fg)).on_click(|e, window, cx| go(Route::Inbox, e, window, cx)))),
        )
        .when(!body.is_empty(), |d| d.child(div().mt(px(8.)).child(words(format!("{id}-body"), &body, cx))))
        .when(held, |d| d.child(kit::inset(c).mt(px(12.)).p(px(12.)).child(trace::value(&format!("{id}-data"), data, c, cx))))
        .into_any_element()
}

/// A report as figures over its long texts over whatever is nested.
fn report(id: &str, report: &serde_json::Map<String, Value>, narrow: bool, c: &Colors, cx: &App) -> AnyElement {
    let (facts, texts, rest) = visits::parts(report);
    let mut first = true;
    let mut band = |d: Div| {
        let d = if first { d } else { d.border_t_1().border_color(c.border) };
        first = false;
        d
    };
    let mut out = col().w_full().min_w_0().mt(px(8.)).overflow_hidden().rounded(px(12.)).bg(c.well);
    if !facts.is_empty() {
        let across = if narrow { 2 } else { 3 };
        let count = facts.len();
        let cells = facts.into_iter().enumerate().map(|(n, (key, v))| {
            let tone = match &v {
                Value::Bool(true) => c.warning,
                Value::String(s) => match s.to_lowercase().as_str() {
                    "ok" | "success" | "completed" | "pass" => c.success,
                    "error" | "failed" | "fail" => c.destructive,
                    "warn" | "warning" => c.warning,
                    _ => c.foreground,
                },
                _ => c.foreground,
            };
            let said = match &v {
                Value::Bool(b) => if *b { "Yes" } else { "No" }.to_string(),
                Value::String(s) => s.clone(),
                other => trace::number(other),
            };
            col()
                .min_w_0()
                .px(px(12.))
                .py(px(8.))
                .border_color(c.border)
                .when((n + 1) % across != 0 && n + 1 < count, |d| d.border_r_1())
                .when(n >= across, |d| d.border_t_1())
                .child(kit::eyebrow(visits::label(&key), c))
                .child(div().mt(px(2.)).truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::SEMIBOLD).text_color(tone).child(said))
                .into_any_element()
        }).collect();
        out = out.child(band(kit::tiles(across, 0., cells)));
    }
    for (key, said) in texts {
        out = out.child(band(col().w_full().px(px(16.)).py(px(12.))).child(kit::eyebrow(visits::label(&key), c).mb(px(4.))).child(words(format!("{id}-{key}"), &said, cx)));
    }
    if !rest.is_empty() {
        out = out.child(band(div().w_full().px(px(16.)).py(px(12.))).child(trace::value(&format!("{id}-rest"), &Value::Object(rest), c, cx)));
    }
    out.into_any_element()
}

struct Step<'a> {
    visit: &'a Visit,
    name: String,
    kind: String,
    info: Option<&'a Value>,
    before: Option<&'a Visit>,
    notices: &'a [Value],
    thread: Option<String>,
    last: bool,
}

impl Run {
    pub fn new(signal: String, run: String, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let path = format!("/api/signals/runs/{}", crate::net::encode(&run));
        // Its lengths of time go on while nothing is said about it.
        let own = path.clone();
        cx.spawn(async move |this, cx| {
            loop {
                crate::platform::sleep(5_000, cx).await;
                let going = this.update(cx, |_, cx| {
                    let going = store(cx).read(cx).peek(&own).and_then(|q| q.value.clone()).is_some_and(|v| live(&text(&v["run"]["status"])));
                    if going {
                        cx.notify();
                    }
                });
                if going.is_err() {
                    return;
                }
            }
        })
        .detach();
        Self { signal, path, open: HashSet::new(), goto: None, asks: Asks::default(), width: Width::default() }
    }

    fn turn(&self, slot: &str, says: String, c: &Colors, cx: &Context<Self>) -> Stateful<Div> {
        let key = slot.to_string();
        kit::opener(SharedString::from(slot.to_string()), self.open.contains(slot), says, c, cx.listener(move |this, _, _, cx| this.unfold(&key, cx)))
    }

    fn step(&self, s: Step, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let v = s.visit;
        let id = format!("step-{}", v.key);
        let message = visits::message(&v.config);
        // The same output as the step before it is that step's, handed on.
        let handed = s.before.is_some_and(|b| !b.output.is_null() && b.output == v.output);
        let own = if handed { &Value::Null } else { &v.output };
        let said = visits::reply(own);
        let (prose, found) = visits::answer(own);
        let raw = trace::has_detail(own) && said.is_none() && found.is_none() && s.info.is_none_or(|i| i["category"] != "flow") && s.notices.is_empty() && message.is_none();
        let (ground, ink) = match v.went {
            Went::Done => (c.success, gpui_kit::white()),
            Went::Wrong => (c.destructive, gpui_kit::white()),
            Went::Running => (c.primary, c.primary_fg),
        };
        let mark = row().relative().flex_shrink_0().justify_center().size(px(28.)).rounded_full().bg(ground).child(icon(if s.info.is_some() { steps::glyph(s.info) } else { i!("circle-dot") }, 14., ink));
        let mark = if v.went == Went::Running && !crate::motion::calm() {
            crate::motion::round(2_000, |t| mark.opacity(0.5 + 0.5 * (t * std::f32::consts::PI).sin())).into_any_element()
        } else {
            mark.into_any_element()
        };
        let took = match (v.ended, v.went) {
            (Some(end), _) => format!("\u{b7} {}", lasted(end - v.started)),
            (None, Went::Running) => "\u{b7} running".into(),
            _ => String::new(),
        };
        let port = v.port.clone().filter(|p| p != "out" && !p.is_empty());
        let head = row()
            .min_w_0()
            .flex_wrap()
            .gap_x(px(8.))
            .gap_y(px(2.))
            .child(div().min_w_0().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(s.name.clone()))
            .when_some(message.as_ref().filter(|m| m.title != s.name), |d, m| d.child(kit::small(format!("\"{}\"", m.title), c).min_w_0().truncate()))
            .when(!s.kind.is_empty(), |d| d.child(div().text_size(px(11.)).text_color(c.muted_fg).child(s.info.and_then(|i| i["label"].as_str()).unwrap_or(&s.kind).to_string())))
            .child(div().flex_1())
            .child(
                row()
                    .flex_shrink_0()
                    .gap(px(8.))
                    .children(port.map(|p| div().px(px(6.)).py(px(2.)).rounded(px(6.)).bg(c.muted).font_family(MONO).text_size(px(11.)).line_height(px(14.)).child(p)))
                    .child(kit::small(seconds(v.started), c).id(SharedString::from(format!("{id}-at"))).tooltip(ui::tip_of(stamp(v.started))))
                    .child(kit::small(took, c)),
            );
        let slot = format!("{id}-prose");
        let answer = (!prose.is_empty()).then(|| {
            if found.is_none() {
                return col().w_full().mt(px(8.)).px(px(16.)).py(px(12.)).rounded(px(12.)).bg(c.well).child(words(slot, &prose, cx));
            }
            // Beside a report, what led to it is folded.
            let open = self.open.contains(&slot);
            col().w_full().mt(px(6.)).child(div().flex().child(self.turn(&slot, "How it got there".into(), c, cx))).when(open, |d| d.child(kit::inset(c).mt(px(6.)).px(px(16.)).py(px(12.)).child(words(format!("{slot}-body"), &prose, cx))))
        });
        let raw = raw.then(|| {
            let slot = format!("{id}-output");
            let open = self.open.contains(&slot);
            col().w_full().min_w_0().mt(px(6.)).child(div().flex().min_w_0().child(self.turn(&slot, if open { "Output".into() } else { trace::brief(own) }, c, cx))).when(open, |d| d.child(kit::inset(c).mt(px(6.)).p(px(12.)).child(trace::value(&format!("{slot}-body"), own, c, cx))))
        });
        let fg = c.foreground;
        let thread = s.thread.map(|t| {
            let route = Route::Thread(t);
            div().flex().mt(px(8.)).child(rows::stop(row().id(SharedString::from(format!("{id}-thread"))), c).role(Role::Button).gap(px(6.)).cursor_pointer().text_size(px(12.)).text_color(c.muted_fg).hover(move |s| s.text_color(fg)).child(icon(i!("messages-square"), 14., c.muted_fg)).child("Open the thread").on_click(move |e, window, cx| go(route.clone(), e, window, cx)))
        });
        let mut sent: Vec<AnyElement> = s.notices.iter().map(|n| div().mt(px(8.)).child(notice(format!("notice-{}", text(&n["id"])), n, None, false, c, cx)).into_any_element()).collect();
        if let Some(Message { title, body, level, data }) = message.filter(|_| s.notices.is_empty()) {
            sent.push(div().mt(px(8.)).child(notice(format!("{id}-message"), &json!({"title": title, "body": body, "level": level, "data": data}), None, true, c, cx)).into_any_element());
        }
        row()
            .relative()
            .items_start()
            .w_full()
            .gap(px(12.))
            // The line from this step to the next.
            .when(!s.last, |d| d.child(div().absolute().top(px(34.)).bottom_0().left(px(13.5)).w(px(1.)).bg(c.border)))
            .child(div().pt(px(2.)).child(mark))
            .child(
                col()
                    .flex_1()
                    .min_w_0()
                    .pb(px(if s.last { 4. } else { 24. }))
                    .child(head)
                    .children(v.error.clone().map(|e| div().mt(px(8.)).px(px(12.)).py(px(8.)).rounded(px(9.)).bg(c.destructive.opacity(0.1)).text_size(px(12.)).line_height(px(17.)).text_color(c.destructive).child(e)))
                    .children(found.as_ref().map(|r| report(&format!("{id}-report"), r, self.width.narrow(), c, cx)))
                    .children(answer)
                    .children(thread)
                    .children(sent)
                    .children(raw),
            )
            .into_any_element()
    }

    fn event(&self, e: &Value, name: Option<String>, c: &Colors, cx: &Context<Self>) -> Row {
        let slot = format!("event-{}", e["id"]);
        let (data, at) = (&e["data"], e["at"].as_i64().unwrap_or(0));
        let detail = trace::has_detail(data);
        let open = detail && self.open.contains(&slot);
        let (key, fold, fg) = (slot.clone(), slot.clone(), c.foreground);
        let line = row()
            .id(SharedString::from(slot.clone()))
            .when(detail, |d| d.role(Role::Button).aria_expanded(open))
            .w_full()
            .min_w_0()
            .gap(px(12.))
            .text_size(px(12.))
            .line_height(px(16.))
            .child(icon(if open { i!("chevron-down") } else { i!("chevron-right") }, 12., if detail { c.muted_fg } else { c.muted_fg.opacity(0.) }))
            .child(div().id(SharedString::from(format!("{slot}-at"))).w(px(76.)).flex_shrink_0().text_color(c.muted_fg).tooltip(ui::tip_of(stamp(at))).child(seconds(at)))
            .child(div().w(px(112.)).flex_shrink_0().truncate().font_family(MONO).child(text(&e["type"])))
            .children(name.map(|n| div().flex_shrink_0().max_w(px(220.)).truncate().child(n)))
            .child(div().flex_1().min_w_0().truncate().text_color(c.muted_fg).when(!open, |d| d.child(trace::brief(data))))
            .when(detail, |d| {
                d.cursor_pointer().hover(move |s| s.text_color(fg)).on_click(cx.listener(move |this, _, _, cx| this.unfold(&key, cx)))
            });
        let under = open.then(|| div().pl(px(20.)).pt(px(6.)).child(kit::inset(c).p(px(12.)).child(trace::value(&format!("{slot}-data"), data, c, cx))));
        let this = cx.entity().downgrade();
        let line = if detail {
            rows::row(slot, line).folds(open, move |_, cx| {
                let _ = this.update(cx, |this, cx| this.unfold(&fold, cx));
            })
        } else {
            rows::still(line)
        };
        line.within(move |line| col().w_full().min_w_0().py(px(8.)).child(line).children(under).into_any_element())
    }

    fn unfold(&mut self, slot: &str, cx: &mut Context<Self>) {
        if !self.open.remove(slot) {
            self.open.insert(slot.to_string());
        }
        cx.notify();
    }

    fn goto(&self, steps: &[Value], c: &Colors, cx: &Context<Self>) -> AnyElement {
        let choices: Vec<(String, String, String)> = steps.iter().map(|n| { let id = text(&n["id"]); (id.clone(), n["name"].as_str().map_or(id, str::to_string), text(&n["type"])) }).collect();
        let named = self.goto.as_ref().map(|g| choices.iter().find(|(id, ..)| id == g).map_or(g.clone(), |(_, n, _)| n.clone()));
        let this = cx.entity().downgrade();
        let on = self.goto.clone();
        let pick = kit::select("goto", named.clone().unwrap_or("Pick a step".into()), named.is_some(), c).w(px(256.)).menu(move |menu, _, _| {
            let menu = if choices.len() > 9 { menu.search("Find a step") } else { menu };
            choices.iter().fold(menu.width(300.), |menu, (id, name, kind)| {
                let (this, id_) = (this.clone(), id.clone());
                menu.item(Item::new(name.clone()).known_as(id.clone()).value(kind.clone()).checked(on.as_ref() == Some(id)).on_click(move |_, _, cx| {
                    let _ = this.update(cx, |this, cx| {
                        this.goto = Some(id_.clone());
                        cx.notify();
                    });
                }))
            })
        });
        let (to, path) = (self.goto.clone(), format!("{}/goto", self.path));
        kit::section(
            Section { label: "Go to a step", hint: "Jump the run to another step of its version. It leaves the step it is on.", ..Default::default() },
            c,
            row().flex_wrap().gap(px(8.)).child(pick).child(button("goto-go", "Go").look(Look::Outline).dim(Dim::Md).glyph(i!("skip-forward")).disabled(to.is_none()).on_click(move |_, _, cx| {
                let Some(to) = to.clone() else { return };
                act("POST", path.clone(), Some(json!({"node": to})), format!("Moved to {to}"), "Couldn't move the run", cx)
            })),
        )
    }
}

/// Rows in a card with room at their sides, a rule between each.
fn group(id: &'static str, lines: Vec<Row>, c: &Colors) -> AnyElement {
    let (last, c) = (lines.len().saturating_sub(1), *c);
    rows::list(id, lines, move |lines| kit::card(&c).px(px(16.)).children(lines.into_iter().enumerate().map(move |(n, r)| div().w_full().when(n < last, |d| d.border_b_1().border_color(c.border)).child(r)))).into_any_element()
}

/// The figures and the steps of a run that has not been read.
fn shape(narrow: bool, c: &Colors) -> AnyElement {
    let figure = |label: &'static str| {
        col().min_w_0().px(px(12.)).py(px(10.)).rounded(px(12.)).bg(c.well).child(kit::eyebrow(label, c)).child(row().mt(px(2.)).h(px(24.)).child(ui::skeleton(label, 54., 14., c))).into_any_element()
    };
    let figures = ["Duration", "Steps", "Notified", "Errors"].map(figure);
    col().child(kit::tiles(if narrow { 2 } else { 4 }, 8., figures.into()).mb(px(32.))).child(kit::card(c).children(coming::rows("step-coming", 6, px(56.), c))).into_any_element()
}

impl Render for Run {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let narrow = self.width.narrow();
        let home_ = signal(&self.signal);
        let back: kit::Act = { let to = home_.clone(); Rc::new(move |e, window, cx| go(to.clone(), e, window, cx)) };
        let trouble = kit::unread("Couldn't read the run", &self.path, cx);
        let answer = fetch(&self.path, cx).filter(|_| trouble.is_none());
        let Some(answer) = answer else {
            let head = kit::header(Head { title: "Run".into(), back: Some(back), ..Default::default() }, narrow, &c);
            let body = trouble.unwrap_or_else(|| shape(narrow, &c));
            return kit::frame("run", &self.width, vec![head, body]);
        };
        let now = now_ms();
        let r = &answer["run"];
        let list = |key: &str| answer[key].as_array().map_or(&[][..], Vec::as_slice);
        let (timeline, notices, jobs, threads, asks) = (list("timeline"), list("notifications"), list("jobs"), list("threads"), list("asks"));
        let state = text(&r["status"]);
        let going = live(&state);
        let nodes = answer["definition"]["nodes"].as_array();
        let node = |id: &str| nodes.and_then(|n| n.iter().find(|n| n["id"] == *id));
        let name = |id: &str| node(id).and_then(|n| n["name"].as_str()).map(str::to_string);
        let kinds = fetch(KINDS, cx);
        let ran = visits::visits(timeline);
        let (own, stray) = visits::placed(&ran, notices);
        let at = |key: &str| r[key].as_i64().unwrap_or(0);
        let whole = r["completedAt"].as_i64().unwrap_or(if going { now } else { at("updatedAt") }) - at("createdAt");
        // It is named after the last thing it told somebody.
        let headline = notices.last().and_then(|n| n["title"].as_str()).filter(|t| !t.is_empty()).map(str::to_string).or_else(|| ran.iter().rev().find_map(|v| visits::message(&v.config)).map(|m| m.title));
        let subject = format!("{}:{}", text(&r["subjectType"]), text(&r["subjectId"]));
        let (label, tone) = run_status(&state);
        let fg = c.foreground;
        let mut facts = vec![kit::status(label, tone, true, &c).into_any_element()];
        if r["context"]["dryRun"] == true {
            facts.push(kit::status("dry run", Tone::Info, false, &c).into_any_element());
        }
        let to = home_.clone();
        facts.push(rows::stop(row().id("run-signal"), &c).role(Role::Link).gap(px(6.)).cursor_pointer().hover(move |s| s.text_color(fg)).child(icon(i!("radio-tower"), 14., c.muted_fg)).child(text(&r["signalSlug"])).tooltip(ui::tip_of("Signal")).on_click(move |e, window, cx| go(to.clone(), e, window, cx)).into_any_element());
        let fact = |id: &'static str, says: String, tip: String| div().id(id).tooltip(ui::tip_of(tip)).child(says).into_any_element();
        if headline.is_some() {
            facts.push(fact("run-subject", subject.clone(), "Subject".into()));
        }
        if let Some(v) = answer["version"].as_i64() {
            facts.push(fact("run-version", format!("v{v}"), "Published version".into()));
        }
        facts.push(fact("run-started", format!("started {} ago", age(&r["createdAt"])), stamp(at("createdAt"))));
        let held: Vec<String> = list("held").iter().map(text).collect();
        if !held.is_empty() {
            facts.push(fact("run-held", format!("holds {}", held.join(", ")), "Resources this run holds".into()));
        }
        let mut actions = Vec::new();
        if going {
            if state == "waiting" && matches!(r["wait"]["kind"].as_str(), Some("timer" | "event")) {
                let path = format!("{}/wake", self.path);
                actions.push(button("wake", "Wake now").look(Look::Outline).dim(Dim::Md).glyph(i!("alarm-clock")).on_click(move |_, _, cx| act("POST", path.clone(), Some(json!({})), "Woken".to_string(), "Couldn't wake the run", cx)).into_any_element());
            }
            let path = format!("{}/cancel", self.path);
            actions.push(button("cancel", "Cancel").look(Look::Outline).dim(Dim::Md).glyph(i!("x")).on_click(move |_, window, cx| {
                let path = path.clone();
                crate::sidebar::confirm("Cancel this run?", "Its open asks are cancelled and its jobs dropped.", "Cancel run", window, cx, move |_, cx| act("POST", path.clone(), Some(json!({"reason": "cancelled by user"})), "Cancelled".to_string(), "Couldn't cancel the run", cx));
            }).into_any_element());
        }
        let lead = r["error"].as_str().map(str::to_string).unwrap_or_else(|| if state == "waiting" { wait_sentence(&r["wait"], now) } else { String::new() });
        let mut out = vec![kit::header(Head { glyph: Some(i!("radio-tower")), title: headline.unwrap_or(subject).into(), lead: lead.into(), back: Some(back), facts, actions, open: false }, narrow, &c)];
        if let Some(steps) = nodes.filter(|_| going) {
            out.push(self.goto(steps, &c, cx));
        }
        let open: Vec<AnyElement> = asks.iter().filter(|a| a["status"] == "open").map(|a| self.asks.card(a, narrow, window, &c, cx)).collect();
        if !open.is_empty() {
            out.push(kit::section(Section { label: "Waiting on you", ..Default::default() }, &c, col().gap(px(12.)).children(open)));
        }
        let figure = |label: &'static str, value: String| {
            col().min_w_0().px(px(12.)).py(px(10.)).rounded(px(12.)).bg(c.well).child(kit::eyebrow(label, &c)).child(div().mt(px(2.)).truncate().text_size(px(16.)).line_height(px(24.)).font_weight(FontWeight::SEMIBOLD).child(value)).into_any_element()
        };
        let wrong = ran.iter().filter(|v| v.went == Went::Wrong).count();
        out.push(kit::tiles(if narrow { 2 } else { 4 }, 8., vec![figure("Duration", lasted(whole)), figure("Steps", ran.len().to_string()), figure("Notified", notices.len().to_string()), figure("Errors", wrong.to_string())]).mb(px(32.)).into_any_element());
        if !stray.is_empty() {
            let cards = stray.iter().map(|n| notice(format!("notice-{}", text(&n["id"])), n, n["ref"]["nodeId"].as_str().and_then(name), false, &c, cx));
            out.push(kit::section(Section { label: "Notifications", count: Some(stray.len()), ..Default::default() }, &c, col().gap(px(12.)).children(cards)));
        }
        let steps: Vec<AnyElement> = ran.iter().enumerate().map(|(n, v)| {
            let kind = node(&v.node).map(|n| text(&n["type"])).unwrap_or_default();
            self.step(Step {
                visit: v,
                name: name(&v.node).unwrap_or(v.node.clone()),
                info: steps::info(kinds.as_deref(), &kind),
                kind,
                before: n.checked_sub(1).map(|n| &ran[n]),
                notices: &own[n],
                thread: threads.iter().find(|t| t["nodeId"] == *v.node).and_then(|t| t["sessionId"].as_str()).map(str::to_string),
                last: n + 1 == ran.len(),
            }, &c, cx)
        }).collect();
        let nobody = steps.is_empty();
        out.push(kit::section(
            Section { label: "Steps", count: Some(ran.len()), hint: "What each step did, in order. A turn shows its reply; a notify step shows what it sent.", ..Default::default() },
            &c,
            col().w_full().children(steps).when(nobody, |d| d.text_size(px(14.)).text_color(c.muted_fg).child("No step has run yet.")),
        ));
        if !threads.is_empty() {
            let lines = threads.iter().enumerate().map(|(n, t)| {
                let id = text(&t["sessionId"]);
                let title = store(cx).read(cx).session(&id).map_or_else(|| id.chars().take(8).collect(), |s| s.title.clone());
                let doing = if t["turnId"].is_string() { "turn running".into() } else if t["settledAt"].is_i64() { format!("settled {} ago", age(&t["settledAt"])) } else { "idle".to_string() };
                let step = text(&t["nodeId"]);
                let route = Route::Thread(id.clone());
                let (menu, to) = (route.clone(), route.clone());
                let el = row().id(("run-thread", n)).role(Role::Link).aria_label(title.clone()).w_full().py(px(8.)).gap(px(12.)).cursor_pointer().hover(|s| s.bg(c.hover)).child(icon(i!("messages-square"), 16., c.muted_fg)).child(col().flex_1().min_w_0().child(div().truncate().text_size(px(14.)).line_height(px(20.)).child(title)).child(kit::small(format!("{} \u{b7} {} \u{b7} {doing}", name(&step).unwrap_or(step.clone()), text(&t["mode"])), &c))).on_click(move |e, window, cx| go(route.clone(), e, window, cx)).context(move |m, _, _| float::opens(m, menu.clone()));
                rows::row(format!("{n}-{id}"), el).to(to)
            }).collect();
            out.push(kit::section(Section { label: "Threads", count: Some(threads.len()), ..Default::default() }, &c, group("run-threads", lines, &c)));
        }
        if !jobs.is_empty() {
            let lines = jobs.iter().map(|j| {
                let (id, waits) = (text(&j["id"]), j["status"] == "pending");
                let when = if waits { until(j["at"].as_i64().unwrap_or(0), now) } else { text(&j["status"]) };
                let path = format!("{}/jobs/{}", self.path, crate::net::encode(&id));
                rows::still(row().w_full().py(px(8.)).gap(px(12.)).child(col().flex_1().min_w_0().child(div().text_size(px(14.)).line_height(px(20.)).child(text(&j["action"]))).child(kit::small(format!("{when} \u{b7} {}", text(&j["source"])), &c))).when(waits, |d| d.child(button(SharedString::from(format!("job-{id}")), "Cancel").look(Look::Ghost).tint(c.foreground).on_click(move |_, _, cx| act("DELETE", path.clone(), None, "Job cancelled".to_string(), "Couldn't cancel the job", cx)))))
            }).collect();
            out.push(kit::section(Section { label: "Scheduled", count: Some(jobs.iter().filter(|j| j["status"] == "pending").count()), ..Default::default() }, &c, group("run-jobs", lines, &c)));
        }
        if trace::has_detail(&r["state"]) {
            out.push(kit::section(Section { label: "State", ..Default::default() }, &c, kit::inset(&c).p(px(12.)).child(trace::value("run-state", &r["state"], &c, cx))));
        }
        let unfolded = self.open.contains("log");
        let log = self.turn("log", format!("Event log \u{b7} {}", timeline.len()), &c, cx).text_size(px(14.)).line_height(px(20.)).gap(px(6.));
        out.push(col().w_full().child(div().flex().child(log)).when(unfolded, |d| {
            let lines: Vec<Row> = timeline.iter().rev().map(|e| self.event(e, e["nodeId"].as_str().filter(|n| !n.is_empty()).map(|n| name(n).unwrap_or(n.into())), &c, cx)).collect();
            d.child(div().mt(px(8.)).child(group("run-log", lines, &c)))
        }).into_any_element());
        out.push(div().flex().mt(px(24.)).child(button("all-runs", "All runs").look(Look::Ghost).tint(c.foreground).on_click(|e, window, cx| go(home("runs"), e, window, cx))).into_any_element());
        kit::frame("run", &self.width, out)
    }
}
