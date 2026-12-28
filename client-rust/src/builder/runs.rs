//! The runs of the signal, with the simulations that were kept among them: one is picked to be
//! traced on the canvas and read here from what it started with to the last thing it did.

use super::{
    bits::{hint, mono},
    code::{Lang, shown},
    form::{self, Style, pill, section, small},
    ink::Ink,
    keep::{Keep, Words, trouble},
    model::{list, node, text, truthy},
    moment::{iso, local, moment},
    path::{pretty, unfold},
    readable::duration,
    start::part,
    state::Builder,
};
use crate::{
    chips::press,
    coming,
    float::{Contextual as _, Item},
    i,
    net::encode,
    pages::{failed, fetch},
    platform::now_ms,
    store::{Tone, store},
    theme::{MONO, colors, px},
    ui::{self, Look, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{rc::Rc, time::Duration};

const KEEPING: Words = Words {
    title: "Create a simulation from this run",
    about: "Saves this run as a scenario: its tools, requests, classifications and agent replies give back what they really gave (nothing is called), its waits get what they got, and the other steps run.",
    check: "Check that it ends the same way: status, outcome and the steps it ran",
    button: "Create simulation",
    glyph: i!("flask-conical"),
    what: "run",
    same: "On the version this run ran, it takes the same path.",
    other: "On the version this run ran, it takes another path: open it to see where.",
    strong: false,
};

/// Its last one is the simulations, which not every server keeps.
const FILTERS: [(&str, &str); 5] = [("Live", "running,waiting"), ("Failed", "failed"), ("Done", "completed"), ("All", ""), ("Sims", "simulation")];
const SIMS: usize = 4;
const LOOK_AGAIN: Duration = Duration::from_secs(5);

pub fn live(status: &str) -> bool {
    matches!(status, "running" | "waiting")
}

/// The hour, and the day before it when that is not today.
fn moment_of(ms: i64) -> String {
    if ms == 0 {
        return "\u{2014}".into();
    }
    let (at, now) = (local(ms), local(now_ms()));
    at.format(if at.date_naive() == now.date_naive() { "%I:%M %p" } else { "%b %-d, %I:%M %p" }).to_string()
}
fn whole(ms: i64) -> String {
    local(ms).format("%-m/%-d/%Y, %-I:%M:%S %p").to_string()
}
fn at(v: &Value, key: &str) -> i64 {
    v[key].as_i64().unwrap_or(0)
}

/// How long the step that ended with an event had been going.
fn took(events: &[Value], n: usize) -> Option<i64> {
    let e = &events[n];
    if !e["nodeId"].is_string() || !matches!(text(e, "type"), "node.done" | "node.error" | "node.end") {
        return None;
    }
    let before = events[..n].iter().rev().find(|s| s["nodeId"] == e["nodeId"] && matches!(text(s, "type"), "node.start" | "node.done" | "node.error"))?;
    (before["type"] == "node.start").then(|| at(e, "at") - at(before, "at"))
}

/// What a job on the schedule is about to be, while it is written.
#[derive(Clone)]
struct Adding {
    at: i64,
    action: String,
    key: String,
    reason: String,
}

pub struct Runs {
    builder: Entity<Builder>,
    filter: usize,
    subject: String,
    /// The run that is read, with what keeping it as a scenario takes.
    keep: Option<(String, Entity<Keep>)>,
    adding: Option<Adding>,
    /// A job that is given another time.
    moving: Option<(String, i64)>,
    busy: bool,
    /// The run that was on screen, to start the next from its top.
    seen: Option<String>,
    scroll: ScrollHandle,
    _again: Task<()>,
}

impl Runs {
    pub fn new(builder: &Entity<Builder>, cx: &mut Context<Self>) -> Self {
        cx.observe(builder, |_, _, cx| cx.notify()).detach();
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let again = cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(LOOK_AGAIN).await;
                // One that is read is looked at again by the builder, for the canvas.
                let Ok(path) = this.read_with(cx, |t: &Self, cx| t.builder.read(cx).inspected.is_none().then(|| t.path(cx))) else { return };
                if let Some(path) = path {
                    cx.update(|cx| store(cx).update(cx, |s, cx| s.invalidate(&[&path], cx)));
                }
            }
        });
        Self { builder: builder.clone(), filter: 0, subject: String::new(), keep: None, adding: None, moving: None, busy: false, seen: None, scroll: ScrollHandle::new(), _again: again }
    }

    fn path(&self, cx: &App) -> String {
        let mut path = format!("/api/signals/runs?signalId={}", encode(&self.builder.read(cx).id));
        for (k, v) in [("status", FILTERS[self.filter].1), ("subject", self.subject.trim())] {
            if !v.is_empty() {
                path += &format!("&{k}={}", encode(v));
            }
        }
        path
    }

    /// Change something about a run, and read all there is of it again.
    fn act(&mut self, method: &'static str, path: String, body: Option<Value>, trouble: &'static str, cx: &mut Context<Self>, done: impl FnOnce(&mut Self, &mut Context<Self>) + 'static) {
        self.busy = true;
        cx.notify();
        let call = store(cx).update(cx, |s, cx| s.call(method, &path, body, cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |t, cx| {
                t.busy = false;
                cx.notify();
                match result {
                    Ok(_) => {
                        Builder::stale(cx);
                        done(t, cx)
                    }
                    Err(e) => t.builder.update(cx, |b, cx| b.say(Tone::Error, trouble, &e.to_string(), cx)),
                }
            });
        })
        .detach();
    }

    /// There is no way to move a job: it is taken off, and put back at its other time.
    fn reschedule(&mut self, run: &str, job: &Value, to: i64, cx: &mut Context<Self>) {
        let base = format!("/api/signals/runs/{}/jobs", encode(run));
        let away = format!("{base}/{}", encode(text(job, "id")));
        let mut body = json!({"at": iso(to)});
        for k in ["action", "data", "key", "cancelOn"] {
            if let Some(v) = job.get(k) {
                body[k] = v.clone();
            }
        }
        self.act("DELETE", away, None, "Couldn't move it", cx, move |t, cx| {
            t.act("POST", base, Some(body), "Couldn't put it back", cx, |t, cx| {
                t.moving = None;
                cx.notify();
            })
        });
    }

    fn entry(id: impl Into<ElementId>, ink: &Ink) -> Stateful<Div> {
        let c = ink.c;
        col().id(id).flex_shrink_0().min_w_0().gap(px(2.)).px(px(10.)).py(px(8.)).rounded(px(8.)).cursor_pointer().hover(move |s| s.bg(c.hover))
    }

    fn run_row(&self, n: usize, r: &Value, ink: &Ink, cx: &mut Context<Self>) -> press::Entry {
        let c = ink.c;
        let (id, status, made) = (text(r, "id").to_string(), text(r, "status"), at(r, "createdAt"));
        let now = live(status);
        let spent = if now { format!("{} so far", duration(now_ms() - made)) } else { duration(at(r, "updatedAt") - made) };
        let mut wait = String::new();
        if truthy(&r["waitKind"]) {
            wait += &format!(" \u{b7} {}", text(r, "waitKind"));
        }
        if truthy(&r["nextRunAt"]) {
            wait += &format!(" \u{b7} next {}", moment_of(at(r, "nextRunAt")));
        }
        let line = Self::entry(("run", n), ink)
            .child(row().min_w_0().gap(px(8.)).child(div().flex_1().min_w_0().truncate().text_size(px(13.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(format!("{} {}", text(r, "subjectType"), text(r, "subjectId")))).child(pill(status.to_string(), status, ink)))
            .child(
                row()
                    .gap(px(6.))
                    .text_size(px(12.))
                    .line_height(px(17.))
                    .text_color(c.muted_fg)
                    .child(icon(i!("clock"), 12., c.muted_fg))
                    .child(div().id(("made", n)).tooltip(ui::tip_of(whole(made))).child(moment_of(made)))
                    .child("\u{b7}")
                    .child(div().id(("spent", n)).tooltip(ui::tip_of(if now { "Running for" } else { "Took" })).child(spent)),
            )
            .child(row().min_w_0().text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).child(mono(r["currentNode"].as_str().unwrap_or("\u{2014}").to_string()).min_w_0().truncate()).child(div().flex_shrink_0().child(wait)))
            .children(r["error"].as_str().map(|e| div().truncate().text_size(px(12.)).line_height(px(17.)).text_color(c.destructive).child(e.to_string())));
        press::row(id.clone(), line.on_click(cx.listener(move |t, _, _, cx| t.builder.update(cx, |b, cx| b.inspect(Some(id.clone()), cx)))))
    }

    fn simulation_row(&self, n: usize, s: &Value, ink: &Ink, cx: &mut Context<Self>) -> press::Entry {
        let c = ink.c;
        let title = Some(text(s, "scenarioName")).filter(|t| !t.is_empty()).unwrap_or("Ad-hoc run").to_string();
        let (id, status, tone) = (text(s, "id").to_string(), text(s, "status").to_string(), ink.cat("flow"));
        let away = format!("{}/simulation-runs/{}", self.builder.read(cx).path(), encode(&id));
        let group = SharedString::from(format!("sim-{n}"));
        let (this, busy, by_key) = (cx.entity().downgrade(), self.busy, away.clone());
        let gone = away.clone();
        let line = Self::entry(("sim", n), ink)
            .on_key_down(cx.listener(move |t, e: &KeyDownEvent, _, cx| {
                if matches!(e.keystroke.key.as_str(), "delete" | "backspace") && !e.keystroke.modifiers.modified() && !t.busy {
                    cx.stop_propagation();
                    t.act("DELETE", by_key.clone(), None, "Couldn't delete it", cx, |_, _| {})
                }
            }))
            .context(move |menu, _, _| {
                let (this, gone) = (this.clone(), gone.clone());
                menu.width(208.).item(Item::new("Delete simulation").glyph(i!("trash")).keys("delete").danger().disabled(busy).on_click(move |_, _, cx| {
                    let _ = this.update(cx, |t, cx| t.act("DELETE", gone.clone(), None, "Couldn't delete it", cx, |_, _| {}));
                }))
            })
            .group(group.clone())
            .child(
                row()
                    .min_w_0()
                    .gap(px(8.))
                    .child(div().min_w_0().truncate().text_size(px(13.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(title.clone()))
                    .child(row().flex_shrink_0().h(px(20.)).px(px(6.)).gap(px(4.)).rounded_full().bg(tone.opacity(0.12)).text_size(px(10.5)).font_weight(FontWeight::MEDIUM).text_color(tone).child(icon(i!("flask-conical"), 12., tone)).child("Simulation"))
                    .child(div().flex_1())
                    .child(div().when(!ui::narrow(), |d| d.opacity(0.).group_hover(group, |s| s.opacity(1.))).child(small(("sim-away", n), i!("trash"), format!("Delete simulation {title}")).skip().disabled(self.busy).on_click(cx.listener(move |t, _, _, cx| {
                        cx.stop_propagation();
                        t.act("DELETE", away.clone(), None, "Couldn't delete it", cx, |_, _| {})
                    })))),
            )
            .child(row().gap(px(6.)).text_size(px(12.)).text_color(c.muted_fg).child(icon(i!("clock"), 12., c.muted_fg)).child(div().id(("sim-at", n)).tooltip(ui::tip_of(whole(at(s, "createdAt")))).child(moment_of(at(s, "createdAt")))).child("\u{b7}").child(ui::plural(at(s, "stepCount") as usize, "step")).child(div().flex_1()).child(pill(status.replace('_', " "), &status, ink)))
            .children(s["error"].as_str().map(|e| div().truncate().text_size(px(12.)).line_height(px(17.)).text_color(c.destructive).child(e.to_string())));
        press::row(format!("sim-{id}"), line.on_click(cx.listener(move |t, _, _, cx| t.builder.update(cx, |b, cx| b.open_simulation(&id, cx)))))
    }

    fn all(&mut self, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let keeps = store(cx).read(cx).has("signalSimulationRuns");
        let sims_only = self.filter == SIMS;
        let path = self.path(cx);
        let runs = (!sims_only).then(|| fetch(&path, cx));
        let kept = format!("{}/simulation-runs", self.builder.read(cx).path());
        let sims = (keeps && (sims_only || self.filter == 3)).then(|| fetch(&kept, cx));
        let asked = [(&runs, &path), (&sims, &kept)];
        let unread: Vec<&String> = asked.iter().filter(|(a, _)| matches!(a, Some(None))).map(|(_, path)| *path).collect();
        let loading = unread.iter().any(|path| failed(path, cx).is_none());
        let mut refused: Vec<String> = asked.iter().filter(|(a, _)| a.is_some()).filter_map(|(_, path)| failed(path, cx)).collect();
        refused.dedup();
        let needle = self.subject.trim().to_lowercase();
        let mut rows: Vec<(i64, bool, Value)> = Vec::new();
        for (a, sim) in [(&runs, false), (&sims, true)] {
            let Some(Some(v)) = a else { continue };
            rows.extend(list(v, "runs").iter().filter(|r| !sim || needle.is_empty() || text(r, "scenarioName").to_lowercase().contains(&needle)).map(|r| (at(r, if sim { "createdAt" } else { "updatedAt" }), sim, r.clone())));
        }
        rows.sort_by_key(|r| std::cmp::Reverse(r.0));
        let none = rows.is_empty() && unread.is_empty();
        let drawn: Vec<press::Entry> = rows.iter().enumerate().map(|(n, (_, sim, r))| if *sim { self.simulation_row(n, r, ink, cx) } else { self.run_row(n, r, ink, cx) }).collect();
        let (a, b) = (cx.entity(), cx.entity());
        let names = FILTERS.iter().take(if keeps { 5 } else { 4 }).map(|f| f.0);
        let tabs = ui::segmented("run-status", names, self.filter, move |n, _, cx| a.update(cx, |t, cx| {
            t.filter = n;
            cx.notify();
        }))
        .fill();
        let says = if sims_only { "Filter by scenario name" } else if keeps { "Filter by subject id or scenario" } else { "Filter by subject id" };
        // The words in an empty box are set once, so each kind has a box of its own.
        let boxed = form::line(format!("run-subject-{}", sims_only as u8), &self.subject, Style::hint(says).small(), Rc::new(move |s, _, cx| b.update(cx, |t, cx| {
            t.subject = s;
            cx.notify();
        })), ink, window, cx);
        section("Runs", if keeps { "Instances of the published versions, and the simulations you ran, flagged. Select one to trace it on the canvas." } else { "Instances of the published versions. Select one to trace it on the canvas." }, None, ink)
            .child(tabs)
            .child(boxed)
            .children(refused.into_iter().map(|e| trouble(e, ink)))
            .child(col().mx(px(-6.)).child(press::rows("run-rows", drawn).gap(px(2.)).along(&self.scroll)))
            .when(loading, |d| d.child(coming::pairs("run-coming", 5, &ink.c).py(px(6.))))
            .when(none, |d| d.child(div().w_full().text_center().py(px(20.)).child(hint(if sims_only { "No simulations yet. Run one from the Simulate panel and it is kept here." } else { "No runs here." }, ink).text_size(px(13.)))))
    }

    // ---- one run ----

    fn job(&self, n: usize, run: &str, j: &Value, going: bool, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = ink.c;
        let id = text(j, "id").to_string();
        let status = text(j, "status");
        let tone = match status {
            "pending" => "waiting",
            "done" => "completed",
            other => other,
        };
        let away = format!("/api/signals/runs/{}/jobs/{}", encode(run), encode(&id));
        let moving = self.moving.as_ref().filter(|m| m.0 == id).map(|m| m.1);
        let controls = (status == "pending" && going).then(|| match moving {
            Some(to) => {
                let this = cx.entity();
                let mine = id.clone();
                let (run, job) = (run.to_string(), j.clone());
                row()
                    .gap(px(8.))
                    .child(div().flex_1().min_w_0().child(moment(&format!("move-{id}"), to, ink, move |ms, _, cx| this.update(cx, |t, cx| {
                        t.moving = Some((mine.clone(), ms));
                        cx.notify();
                    }))))
                    .child(button(("move-save", n), "Save").look(Look::Primary).h(px(28.)).busy(self.busy).on_click(cx.listener(move |t, _, _, cx| t.reschedule(&run, &job, to, cx))))
                    .child(form::quiet(("move-shut", n), "Close", ink, cx.listener(|t, _, _, cx| {
                        t.moving = None;
                        cx.notify();
                    })))
            }
            None => {
                let (id, now) = (id.clone(), at(j, "at"));
                row()
                    .gap(px(12.))
                    .child(form::quiet(("move", n), "Reschedule", ink, cx.listener(move |t, _, _, cx| {
                        t.moving = Some((id.clone(), now));
                        cx.notify();
                    })))
                    .child(form::quiet(("job-away", n), "Cancel", ink, cx.listener(move |t, _, _, cx| t.act("DELETE", away.clone(), None, "Couldn't cancel it", cx, |_, _| {}))))
            }
        });
        col()
            .gap(px(4.))
            .py(px(6.))
            .border_b_1()
            .border_dashed()
            .border_color(c.border)
            .text_size(px(12.))
            .line_height(px(17.))
            .child(row().min_w_0().gap(px(8.)).child(mono(moment_of(at(j, "at"))).flex_shrink_0().text_color(c.muted_fg)).child(div().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(text(j, "action").to_string())).child(div().flex_shrink_0().text_color(c.muted_fg).child(text(j, "source").to_string())).child(div().flex_1()).child(pill(status.to_string(), tone, ink)))
            .children(j["data"]["reason"].as_str().filter(|r| !r.is_empty()).map(|r| div().text_color(ink.soft).child(r.to_string())))
            .children(j["error"].as_str().map(|e| div().text_color(if status == "failed" { c.destructive } else { c.muted_fg }).child(e.to_string())))
            .children(j["key"].as_str().filter(|k| !k.is_empty()).map(|k| mono(format!("key {k}")).text_color(c.muted_fg)))
            .children(controls)
            .when(!j["data"].is_null(), |d| d.child(unfold(&format!("job-{id}"), "Data", &j["data"], false, true, ink, window, cx)))
            .into_any_element()
    }

    fn add_form(&self, run: &str, a: &Adding, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let this = cx.entity();
        let set = |change: fn(&mut Adding, String)| -> form::Said {
            let this = this.clone();
            Rc::new(move |s, _, cx| this.update(cx, |t, cx| {
                if let Some(a) = &mut t.adding {
                    change(a, s)
                }
                cx.notify();
            }))
        };
        let action = form::line("job-action", &a.action, Style::hint("follow_up").small(), set(|a, s| a.action = s), ink, window, cx);
        let key = form::line("job-key", &a.key, Style::default().small(), set(|a, s| a.key = s), ink, window, cx);
        let reason = form::line("job-reason", &a.reason, Style::default().small(), set(|a, s| a.reason = s), ink, window, cx);
        let to = this.clone();
        let when = moment("job-at", a.at, ink, move |ms, _, cx| to.update(cx, |t, cx| {
            if let Some(a) = &mut t.adding {
                a.at = ms
            }
            cx.notify();
        }));
        let (path, a) = (format!("/api/signals/runs/{}/jobs", encode(run)), a.clone());
        col()
            .gap(px(8.))
            .p(px(8.))
            .rounded(px(8.))
            .bg(ink.c.well)
            .child(part("At", when, "", ink))
            .child(part("Action", action, "", ink))
            .child(part("Key (optional, replaces the pending job with the same key)", key, "", ink))
            .child(part("Reason", reason, "", ink))
            .child(
                row()
                    .gap(px(12.))
                    .child(button("job-add", "Add job").look(Look::Primary).busy(self.busy).disabled(a.action.trim().is_empty()).on_click(cx.listener(move |t, _, _, cx| {
                        let said = |s: &str| if s.trim().is_empty() { Value::Null } else { json!(s.trim()) };
                        let data = if a.reason.trim().is_empty() { Value::Null } else { json!({"reason": a.reason.trim()}) };
                        let body = json!({"at": iso(a.at), "action": a.action.trim(), "key": said(&a.key), "data": data});
                        t.act("POST", path.clone(), Some(body), "Couldn't add it", cx, |t, cx| {
                            t.adding = None;
                            cx.notify();
                        })
                    })))
                    .child(form::quiet("job-shut", "Close", ink, cx.listener(|t, _, _, cx| {
                        t.adding = None;
                        cx.notify();
                    }))),
            )
    }

    fn schedule(&mut self, run: &str, going: bool, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let path = format!("/api/signals/runs/{}/jobs", encode(run));
        let answer = fetch(&path, cx);
        let refused = failed(&path, cx).filter(|_| answer.is_none());
        let loading = answer.is_none() && refused.is_none();
        let jobs = answer.as_ref().map(|v| list(v, "jobs").to_vec()).unwrap_or_default();
        let (mut pending, mut past): (Vec<Value>, Vec<Value>) = jobs.into_iter().partition(|j| j["status"] == "pending");
        pending.sort_by_key(|j| at(j, "at"));
        past.sort_by_key(|j| -at(j, "at"));
        let add = (going && self.adding.is_none()).then(|| {
            form::quiet("add-job", "+ Add job", ink, cx.listener(|t, _, _, cx| {
                t.adding = Some(Adding { at: now_ms() / 60_000 * 60_000 + 3_600_000, action: "follow_up".into(), key: String::new(), reason: String::new() });
                cx.notify();
            }))
            .into_any_element()
        });
        let form = self.adding.clone().map(|a| self.add_form(run, &a, ink, window, cx));
        let rows: Vec<AnyElement> = pending.iter().enumerate().map(|(n, j)| self.job(n, run, j, going, ink, window, cx)).collect();
        let older = (!past.is_empty()).then(|| {
            let count = pending.len();
            let rows: Vec<AnyElement> = past.iter().enumerate().map(|(n, j)| self.job(count + n, run, j, going, ink, window, cx)).collect();
            let head = |open: bool| row().gap(px(4.)).text_size(px(12.)).text_color(ink.soft).child(form::arrow(open, 12., ink)).child(format!("Past jobs \u{b7} {}", past.len())).into_any_element();
            form::folded(format!("past-{run}"), false, head, |_, _| col().pt(px(4.)).children(rows).into_any_element(), window, cx)
        });
        section(if answer.is_some() { format!("Schedule \u{b7} {} pending", pending.len()) } else { "Schedule".into() }, "Timed jobs the run will act on. Jobs you add here are marked source user.", add, ink)
            .children(form)
            .children(refused.map(|e| trouble(e, ink)))
            .when(loading, |d| d.child(coming::lines("job-coming", 3, 300., &ink.c)))
            .when(answer.is_some() && pending.is_empty(), |d| d.child(hint("Nothing pending.", ink)))
            .when(!rows.is_empty(), |d| d.child(col().children(rows)))
            .children(older)
    }

    fn timeline(&self, run: &Value, events: &[Value], ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let c = ink.c;
        let def = self.builder.read(cx).def().clone();
        let began = at(run, "createdAt");
        let rows: Vec<AnyElement> = events.iter().enumerate().map(|(n, e)| {
            let (kind, when) = (text(e, "type").to_string(), at(e, "at"));
            let bad = kind.contains("error") || kind == "failed";
            let step = e["nodeId"].as_str().map(|id| node(&def, id).and_then(|n| n["name"].as_str()).filter(|n| !n.is_empty()).unwrap_or(id).to_string());
            let spent = took(events, n).map(duration);
            let key = format!("event-{}", e["id"]);
            let data = e["data"].clone();
            let head = |open: Option<bool>| {
                row()
                    .min_w_0()
                    .gap(px(8.))
                    .py(px(5.))
                    .text_size(px(12.))
                    .line_height(px(17.))
                    .child(div().id(SharedString::from(format!("{key}-at"))).w(px(72.)).flex_shrink_0().font_family(MONO).text_size(px(10.5)).text_color(c.muted_fg).tooltip(ui::tip_of(format!("+{} from the start", duration(when - began)))).child(local(when).format("%I:%M:%S %p").to_string()))
                    .child(row().flex_1().min_w_0().gap(px(5.)).child(div().flex_shrink_0().font_weight(FontWeight::MEDIUM).when(bad, |d| d.text_color(c.destructive)).child(kind.clone())).children(step.clone().map(|s| div().min_w_0().truncate().text_color(c.muted_fg).child(s))))
                    .children(spent.clone().map(|s| div().flex_shrink_0().px(px(4.)).rounded(px(4.)).bg(c.muted).font_family(MONO).text_size(px(10.)).text_color(c.muted_fg).child(s)))
                    .children(open.map(|o| form::arrow(o, 12., ink)))
                    .into_any_element()
            };
            let line = if data.is_null() {
                div().child(head(None))
            } else {
                form::folded(key.clone(), false, |open| head(Some(open)), |_, _| col().gap(px(4.)).pb(px(6.)).child(hint(whole(when), ink).text_size(px(11.))).child(shown(format!("{key}-data"), &pretty(&data), Lang::Json, 360., ink)).into_any_element(), window, cx)
            };
            line.border_b_1().border_dashed().border_color(c.border).into_any_element()
        }).collect();
        section(format!("Timeline \u{b7} {}", events.len()), "Open an event for its full data. Outputs over 4 KB are cut in the timeline; Step outputs holds each step's latest output in full.", None, ink).child(col().children(rows))
    }

    fn keeping(&mut self, id: &str, run: &Value, cx: &mut Context<Self>) -> Entity<Keep> {
        if self.keep.as_ref().is_none_or(|(k, _)| k != id) {
            let name = format!("Run {} {} ({})", text(run, "subjectType"), text(run, "subjectId"), local(at(run, "createdAt")).format("%Y-%m-%d %H:%M"));
            let path = format!("/api/signals/runs/{}/scenario", encode(id));
            let builder = self.builder.clone();
            let made = cx.new(|_| {
                Keep::new(&builder, &KEEPING, name, Rc::new(move |said, cx| {
                    let call = store(cx).update(cx, |s, cx| s.call("POST", &path, Some(said), cx));
                    cx.spawn(async move |_| call.await.map_err(|e| e.to_string()))
                }))
            });
            self.keep = Some((id.to_string(), made));
        }
        let keep = self.keep.as_ref().expect("just made").1.clone();
        let status = text(run, "status");
        let open_end = (!matches!(status, "completed" | "failed")).then(|| format!("Only a completed or failed run says how it ends; this one is {status}, so it is compared as far as it got."));
        keep.update(cx, |k, _| k.open_end = open_end);
        keep
    }

    fn one(&mut self, id: &str, detail: &Value, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let c = ink.c;
        let run = &detail["run"];
        let status = text(run, "status").to_string();
        let going = live(&status);
        let (made, moved) = (at(run, "createdAt"), at(run, "updatedAt"));
        let back = form::quiet("all-runs", "\u{2039} All runs", ink, cx.listener(|t, _, _, cx| t.builder.update(cx, |b, cx| b.inspect(None, cx)))).into_any_element();
        let mut facts: Vec<(&str, AnyElement)> = vec![
            ("Started", div().child(whole(made)).into_any_element()),
            (if going { "Last activity" } else { "Ended" }, div().child(whole(moved)).into_any_element()),
            (if going { "Running for" } else { "Took" }, div().child(duration(if going { now_ms() } else { moved } - made)).into_any_element()),
            ("At", mono(run["currentNode"].as_str().unwrap_or("\u{2014}").to_string()).into_any_element()),
        ];
        if truthy(&run["waitKind"]) {
            let mut words = text(run, "waitKind").to_string();
            if truthy(&run["resource"]) {
                words += &format!(" \u{b7} {}", text(run, "resource"));
            }
            if truthy(&run["nextRunAt"]) {
                words += &format!(" \u{b7} {}", moment_of(at(run, "nextRunAt")));
            }
            facts.push(("Waiting", div().child(words).into_any_element()));
        }
        let held = list(detail, "held").iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ");
        if !held.is_empty() {
            facts.push(("Holding", mono(held).into_any_element()));
        }
        if let Some(e) = run["error"].as_str() {
            facts.push(("Error", div().text_color(c.destructive).child(e.to_string()).into_any_element()));
        }
        let act = |what: &str| format!("/api/signals/runs/{}/{what}", encode(id));
        let (wake, cancel) = (act("wake"), act("cancel"));
        let mut out = vec![
            section("Run", "", Some(back), ink)
                .child(row().min_w_0().gap(px(8.)).child(div().min_w_0().truncate().text_size(px(14.)).font_weight(FontWeight::SEMIBOLD).child(format!("{} {}", text(run, "subjectType"), text(run, "subjectId")))).child(pill(status.clone(), &status, ink)))
                .child(col().gap(px(4.)).text_size(px(12.)).line_height(px(17.)).children(facts.into_iter().map(|(k, v)| row().items_start().gap(px(12.)).child(div().w(px(80.)).flex_shrink_0().text_color(c.muted_fg).child(k.to_string())).child(div().min_w_0().child(v)))))
                .child(
                    row()
                        .gap(px(8.))
                        .child(button("wake-run", "Wake now").glyph(i!("timer-reset")).look(Look::Outline).disabled(status != "waiting" || self.busy).on_click(cx.listener(move |t, _, _, cx| t.act("POST", wake.clone(), Some(json!({})), "Couldn't wake it", cx, |_, _| {}))))
                        .child(button("cancel-run", "Cancel").glyph(i!("square")).look(Look::Outline).disabled(!going || self.busy).on_click(cx.listener(move |t, _, _, cx| t.act("POST", cancel.clone(), Some(json!({})), "Couldn't cancel it", cx, |_, _| {})))),
                )
                .into_any_element(),
        ];
        if store(cx).read(cx).has("signalScenarioFromRun") {
            out.push(self.keeping(id, run, cx).into_any_element());
        }
        out.push(self.schedule(id, going, ink, window, cx).into_any_element());
        let has = &run["context"];
        let mut folds = vec![("Input".to_string(), &has["input"], true)];
        if !has["event"].is_null() {
            folds.push(("Event (last received)".into(), &has["event"], false));
        }
        folds.push(("State".into(), &run["state"], true));
        folds.push((format!("Step outputs \u{b7} {}", has["outputs"].as_object().map_or(0, |o| o.len())), &has["outputs"], false));
        if truthy(&run["wait"]) {
            folds.push(("Wait".into(), &run["wait"], false));
        }
        for (k, name, open) in [("result", "Result", true), ("response", "Response", false)] {
            if let Some(v) = has.get(k) {
                folds.push((name.into(), v, open));
            }
        }
        let folds: Vec<AnyElement> = folds.into_iter().enumerate().map(|(n, (name, v, open))| unfold(&format!("payload-{id}-{n}"), name, v, open, true, ink, window, cx)).collect();
        out.push(section("Payload", "What the run started with and everything it produced, in full.", None, ink).child(col().gap(px(8.)).children(folds)).into_any_element());
        out.push(self.timeline(run, list(detail, "timeline"), ink, window, cx).into_any_element());
        out
    }
}

impl Render for Runs {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let inspected = self.builder.read(cx).inspected.clone();
        if inspected != self.seen {
            self.seen = inspected.clone();
            (self.adding, self.moving) = (None, None);
            self.scroll.set_offset(point(px(0.), px(0.)));
        }
        let path = inspected.as_ref().map(|id| format!("/api/signals/runs/{id}"));
        let detail = path.as_deref().and_then(|p| fetch(p, cx)).filter(|d| d["run"].is_object());
        let parts = match (&inspected, detail) {
            (Some(id), Some(d)) => self.one(id, &d, &ink, window, cx),
            // The list stands while the run is read, and when it is not there any more.
            _ => {
                let gone = path.and_then(|p| failed(&p, cx)).map(|why| div().p(px(16.)).child(trouble(why, &ink)).into_any_element());
                gone.into_iter().chain([self.all(&ink, window, cx).into_any_element()]).collect()
            }
        };
        let mut body = col();
        for (n, p) in parts.into_iter().enumerate() {
            body = body.when(n > 0, |d| d.child(div().h(px(1.)).flex_shrink_0().bg(ink.c.border))).child(p);
        }
        div().id("runs").size_full().overflow_y_scroll().track_scroll(&self.scroll).child(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_step_took_from_its_own_last_start() {
        let e = |id: &str, kind: &str, at: i64| json!({"nodeId": id, "type": kind, "at": at});
        let all = [e("a", "node.start", 10), e("b", "node.start", 20), e("a", "node.done", 35), e("a", "node.done", 50), e("b", "node.error", 60)];
        assert_eq!((0..5).map(|n| took(&all, n)).collect::<Vec<_>>(), [None, None, Some(25), None, Some(40)]);
        assert_eq!(moment_of(0), "\u{2014}");
    }
}
