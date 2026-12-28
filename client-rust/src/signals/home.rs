//! The front of Signals: seven tabs over the signals, their runs, what they have planned, what they
//! ask, every event, the shared resources, and what they have posted.

use super::{
    act,
    ask::{Asks, age},
    dialogs,
    kit::{self, Act, Action, Head, Line, Section, Stat, Tab, Table, Tone, Width, ending, fixed, spare, wide},
    notice_route, read_notice,
    rows::{self as list, Row},
    run_of, settings_of, signal,
    words::{live, run_status, signal_status, stamp, text, until, wait_label},
};
use crate::{
    coming,
    dock::{self, go},
    float::{self, Contextual as _, Item},
    i,
    pages::fetch,
    platform::now_ms,
    store::store,
    theme::{Colors, colors, px},
    ui::{self, Dim, Input, Look, Switch, button, col, icon, key, row},
};
use gpui_kit::{component::input::{InputEvent, InputState}, prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{collections::HashMap, rc::Rc};

pub const TABS: [(&str, &str); 7] = [("signals", "Signals"), ("runs", "Runs"), ("scheduled", "Scheduled"), ("asks", "Asks"), ("events", "Event log"), ("resources", "Resources"), ("inbox", "Inbox")];
const RUNS: [(&str, &str); 3] = [("Live", "/api/signals/runs?status=running,waiting&limit=200"), ("Failed", "/api/signals/runs?status=failed&limit=200"), ("All", "/api/signals/runs?limit=200")];
const LIST: &str = "/api/signals";
const JOBS: &str = "/api/signals/jobs/pending";
const OPEN_ASKS: &str = "/api/signals/asks?status=open";
const RESOURCES: &str = "/api/signals/resources";
const INBOX: &str = "/api/notifications?source=signal";

pub struct Home {
    tab: usize,
    filter: Entity<InputState>,
    runs: usize,
    name: Entity<InputState>,
    applied: String,
    unmatched: bool,
    level: usize,
    capacity: HashMap<String, Entity<InputState>>,
    asks: Asks,
    width: Width,
}

fn rows<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map_or(&[], Vec::as_slice)
}

fn runs_in(s: &Value, states: &[&str]) -> i64 {
    states.iter().filter_map(|k| s["runs"][*k].as_i64()).sum()
}

impl Home {
    pub fn new(tab: usize, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let filter = cx.new(|cx| InputState::new(window, cx).placeholder("Filter by name or slug"));
        let name = cx.new(|cx| InputState::new(window, cx).placeholder("name, e.g. thread.*"));
        cx.subscribe(&filter, |_, _, e: &InputEvent, cx| if matches!(e, InputEvent::Change) { cx.notify() }).detach();
        cx.subscribe(&name, |this, input, e: &InputEvent, cx| {
            if matches!(e, InputEvent::PressEnter { .. }) {
                this.applied = input.read(cx).value().trim().to_string();
                cx.notify();
            }
        })
        .detach();
        Self { tab, filter, runs: 0, name, applied: String::new(), unmatched: false, level: 0, capacity: HashMap::new(), asks: Asks::default(), width: Width::default() }
    }

    fn signals(&self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if let Some(trouble) = kit::unread("Couldn't read the signals", LIST, cx) {
            return trouble;
        }
        let answer = fetch(LIST, cx);
        let all = answer.as_ref().map(|v| rows(v, "signals"));
        if all.is_some_and(<[Value]>::is_empty) {
            let new = button("first", "New signal").look(Look::Primary).glyph(i!("plus")).on_click(|_, window, cx| super::create::open(window, cx)).into_any_element();
            return kit::nothing(Some(i!("radio-tower")), "No signals yet. Start from a template \u{2014} PR review, bug triage, inbox reply \u{2014} or a blank canvas.", Some(new), c);
        }
        let sum = |f: &dyn Fn(&Value) -> i64| all.map(|a| a.iter().map(f).sum::<i64>());
        let failed = sum(&|s| runs_in(s, &["failed"]));
        let figures = kit::stats(
            vec![
                Stat { label: "Signals", value: all.map(|a| a.len().to_string()), hint: all.map_or(String::new(), |a| format!("{} active", a.iter().filter(|s| s["status"] == "active").count())), warn: false },
                Stat { label: "Live runs", value: sum(&|s| runs_in(s, &["running", "waiting"])).map(|n| n.to_string()), hint: "running or waiting".into(), warn: false },
                Stat { label: "Failed runs", value: failed.map(|n| n.to_string()), hint: "kept for review".into(), warn: failed.is_some_and(|n| n > 0) },
            ],
            self.width.narrow(),
            c,
        );
        let typed = self.filter.read(cx).value().trim().to_string();
        let needle = typed.to_lowercase();
        let total = all.map_or(0, <[Value]>::len);
        let shared = store(cx);
        let lines = all.map(|all| {
            all.iter()
                .filter(|s| needle.is_empty() || text(&s["name"]).to_lowercase().contains(&needle) || text(&s["slug"]).contains(&needle))
                .map(|s| {
                    let (id, name, state) = (text(&s["id"]), text(&s["name"]), text(&s["status"]));
                    let project = s["projectId"].as_str().and_then(|p| shared.read(cx).project(p).map(|p| p.name.clone()));
                    let (label, tone, meaning) = signal_status(&state);
                    let version = s["activeVersion"].as_i64();
                    let figure = |n: i64| div().text_size(px(14.)).child(n.to_string()).into_any_element();
                    let at = s["updatedAt"].as_i64().unwrap_or(0);
                    let on = matches!(state.as_str(), "active" | "dry_run");
                    let drop = s.clone();
                    let turn = {
                        let id = id.clone();
                        move |on: bool, cx: &mut App| act("POST", format!("/api/signals/{}/status", crate::net::encode(&id)), Some(json!({"status": if on { "active" } else { "paused" }})), None, "Couldn't change its state", cx)
                    };
                    // The switch is not a stop of the Tab key, so the menu of the row has it too.
                    let by_menu = version.map(|_| {
                        let turn = turn.clone();
                        Action { label: if on { "Turn off" } else { "Turn on" }, glyph: if on { i!("pause") } else { i!("play") }, danger: false, run: Rc::new(move |_, _, cx| turn(!on, cx)) }
                    });
                    let to = |route: crate::route::Route| -> Act { Rc::new(move |e, window, cx| go(route.clone(), e, window, cx)) };
                    Line {
                        id: id.clone(),
                        cells: vec![
                            kit::titled(name, s["description"].as_str().filter(|d| !d.is_empty()).map_or_else(|| text(&s["slug"]), str::to_string), false, c),
                            row().min_w_0().gap(px(6.)).children(project.is_some().then(|| ui::project_face(s["projectId"].as_str().unwrap_or_default(), 16., cx))).child(div().min_w_0().truncate().child(project.unwrap_or("Project missing".into()))).into_any_element(),
                            figure(runs_in(s, &["running", "waiting"])),
                            figure(s["runs"].as_object().into_iter().flat_map(|r| r.values()).filter_map(Value::as_i64).sum()),
                            kit::small(ui::time::age(at), c).id(SharedString::from(format!("age-{id}"))).tooltip(ui::tip_of(stamp(at))).into_any_element(),
                            row().id(SharedString::from(format!("state-{id}"))).tooltip(ui::tip_of(meaning)).gap(px(8.)).child(kit::status(label, tone, true, c)).children(version.map(|v| kit::small(format!("v{v}"), c))).into_any_element(),
                            Switch::new(SharedString::from(format!("on-{id}"))).checked(on).skip().disabled(version.is_none()).on_click(move |on, _, cx| turn(*on, cx)).into_any_element(),
                        ],
                        open: Some(signal(&id)),
                        actions: [
                            Some(Action { label: "Open builder", glyph: i!("radio-tower"), danger: false, run: to(signal(&id)) }),
                            Some(Action { label: "Settings", glyph: i!("settings-2"), danger: false, run: to(settings_of(&id)) }),
                            by_menu,
                            Some(Action { label: "Delete", glyph: i!("trash"), danger: true, run: Rc::new(move |_, window, cx| dialogs::delete(&drop, false, window, cx)) }),
                        ]
                        .into_iter()
                        .flatten()
                        .collect(),
                    }
                })
                .collect::<Vec<_>>()
        });
        let found = lines.as_ref().map_or(0, Vec::len);
        let clear = self.filter.clone();
        let search = row()
            .gap(px(12.))
            .child(
                row().flex_1().max_w(px(384.)).h(px(36.)).px(px(12.)).gap(px(8.)).rounded(px(10.)).bg(c.well).child(icon(i!("search"), 15., c.muted_fg)).child(div().flex_1().min_w_0().child(Input::new(&self.filter).appearance(false).cleanable(true))),
            )
            .child(div().flex_1())
            .when(!needle.is_empty(), |d| d.child(kit::small(format!("{found} of {total}"), c).flex_shrink_0()));
        let table = Table {
            id: "signals-list",
            columns: &[wide("Signal"), spare(fixed("Project", 176.)), ending("Live runs", 96.), ending("Total runs", 96.), ending("Updated", 84.), ending("Status", 144.), ending("On", 64.)],
            lines,
            empty: if needle.is_empty() { "No results.".into() } else { format!("Nothing matches \u{201c}{typed}\u{201d}.") },
            top: Some(search.into_any_element()),
            clear: (!needle.is_empty()).then(|| -> Act { Rc::new(move |_, window, cx| clear.update(cx, |i, cx| i.set_value("", window, cx))) }),
        };
        col().w_full().child(figures).child(kit::table(table, &self.width, c, window, cx)).into_any_element()
    }

    fn runs(&self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let path = RUNS[self.runs].1;
        let now = now_ms();
        let picks = row().gap(px(4.)).children(RUNS.iter().enumerate().map(|(n, (label, _))| {
            button(*label, *label).look(if n == self.runs { Look::Secondary } else { Look::Ghost }).tint(c.foreground).on_click(cx.listener(move |this, _, _, cx| {
                this.runs = n;
                cx.notify();
            }))
        }));
        let body = if let Some(trouble) = kit::unread("Couldn't read the runs", path, cx) {
            trouble
        } else {
            let answer = fetch(path, cx);
            let all = answer.as_ref().map(|v| rows(v, "runs"));
            if all.is_some_and(<[Value]>::is_empty) {
                kit::nothing(None, if self.runs < 2 { "No runs in this state." } else { "No runs yet." }, None, c)
            } else {
                let lines = all.map(|all| {
                    all.iter()
                        .map(|r| {
                            let (id, state) = (text(&r["id"]), text(&r["status"]));
                            let (label, tone) = run_status(&state);
                            let says = [text(&r["signalName"]), text(&r["currentNode"]), wait_label(r, now)].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
                            let stop = id.clone();
                            Line {
                                cells: vec![
                                    kit::titled(format!("{}:{}", text(&r["subjectType"]), text(&r["subjectId"])), says, false, c),
                                    row().gap(px(6.)).child(kit::status(label, tone, true, c)).when(r["dryRun"] == true, |d| d.child(kit::status("dry", Tone::Info, false, c))).into_any_element(),
                                    kit::small(age(&r["updatedAt"]), c).into_any_element(),
                                ],
                                open: Some(run_of(&text(&r["signalId"]), &id)),
                                actions: if live(&state) { vec![Action { label: "Cancel run", glyph: i!("x"), danger: true, run: Rc::new(move |_, _, cx| act("POST", format!("/api/signals/runs/{}/cancel", crate::net::encode(&stop)), Some(json!({})), None, "Couldn't cancel the run", cx)) }] } else { Vec::new() },
                                id,
                            }
                        })
                        .collect()
                });
                kit::table(Table { id: "runs-list", columns: &[wide("Run"), fixed("Status", 160.), ending("Updated", 84.)], lines, empty: String::new(), top: None, clear: None }, &self.width, c, window, cx)
            }
        };
        kit::section(Section { action: Some(row().w_full().justify_end().child(picks).into_any_element()), ..Default::default() }, c, body)
    }

    fn scheduled(&self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if let Some(trouble) = kit::unread("Couldn't read the schedule", JOBS, cx) {
            return trouble;
        }
        let answer = fetch(JOBS, cx);
        let all = answer.as_ref().map(|v| rows(v, "jobs"));
        let now = now_ms();
        let body = if all.is_some_and(<[Value]>::is_empty) {
            kit::nothing(None, "Nothing scheduled.", None, c)
        } else {
            let lines = all.map(|all| {
                all.iter()
                    .map(|j| {
                        let (id, at) = (text(&j["id"]), j["at"].as_i64().unwrap_or(0));
                        Line {
                            cells: vec![
                                kit::titled(text(&j["action"]), format!("{} \u{b7} {}:{}", j["signalName"].as_str().or(j["slug"].as_str()).unwrap_or_default(), text(&j["subjectType"]), text(&j["subjectId"])), false, c),
                                kit::small(text(&j["source"]), c).into_any_element(),
                                div().id(SharedString::from(format!("due-{id}"))).tooltip(ui::tip_of(stamp(at))).child(until(at, now)).into_any_element(),
                            ],
                            open: Some(run_of(&text(&j["signalId"]), &text(&j["instanceId"]))),
                            actions: Vec::new(),
                            id,
                        }
                    })
                    .collect()
            });
            kit::table(Table { id: "jobs-list", columns: &[wide("Job"), spare(fixed("From", 80.)), ending("Due", 96.)], lines, empty: String::new(), top: None, clear: None }, &self.width, c, window, cx)
        };
        kit::section(Section { hint: "Jobs live runs have planned, soonest first. A job is delivered to its run as schedule.due.", ..Default::default() }, c, body)
    }

    fn questions(&mut self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if let Some(trouble) = kit::unread("Couldn't read the asks", OPEN_ASKS, cx) {
            return trouble;
        }
        let narrow = self.width.narrow();
        let cards: Vec<AnyElement> = match fetch(OPEN_ASKS, cx) {
            None => (0..2).map(|n| coming_ask(n, c)).collect(),
            Some(answer) => rows(&answer, "asks").iter().map(|a| self.asks.card(a, narrow, window, c, cx)).collect(),
        };
        if cards.is_empty() {
            return kit::nothing(Some(i!("check")), "Nothing is waiting on you.", None, c);
        }
        kit::section(Section { hint: "Approvals and forms a run is waiting on. Answering continues the run on that outcome.", ..Default::default() }, c, col().gap(px(12.)).children(cards))
    }

    fn events(&self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let mut asked = Vec::new();
        if !self.applied.is_empty() {
            asked.push(format!("name={}", crate::net::encode(&self.applied)));
        }
        if self.unmatched {
            asked.push("unmatched=1".into());
        }
        let path = format!("/api/signals/events/log?{}", asked.join("&"));
        let filters = row()
            .gap(px(8.))
            .child(div().w(px(192.)).child(Input::new(&self.name)))
            .child(Switch::new("unmatched").checked(self.unmatched).on_click(cx.listener(|this, on: &bool, _, cx| {
                this.unmatched = *on;
                cx.notify();
            })))
            .child(kit::small("Unmatched", c));
        let body = if let Some(trouble) = kit::unread("Couldn't read the event log", &path, cx) {
            trouble
        } else {
            let answer = fetch(&path, cx);
            let all = answer.as_ref().map(|v| rows(v, "events"));
            if all.is_some_and(<[Value]>::is_empty) {
                kit::nothing(None, "No events yet.", None, c)
            } else {
                let lines = all.map(|all| {
                    all.iter()
                        .map(|e| {
                            let ids = |key: &str| rows(e, key).iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>();
                            let (started, woken) = (ids("started"), ids("delivered"));
                            let subject = e["subjectType"].as_str().map(|t| format!("{t}:{}", text(&e["subjectId"])));
                            let says = [subject, e["origin"].as_str().map(str::to_string), e["error"].as_str().map(str::to_string)].into_iter().flatten().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
                            let run = started.first().or(woken.first()).cloned().or(e["instanceId"].as_str().map(str::to_string));
                            // A run that has been deleted since leads nowhere.
                            let route = run.and_then(|id| Some(run_of(answer.as_ref()?["runs"][&id]["signalId"].as_str()?, &id)));
                            let reached = [(started.len(), "started"), (woken.len(), "woken")].into_iter().filter(|(n, _)| *n > 0).map(|(n, w)| format!("{n} {w}")).collect::<Vec<_>>().join(" ");
                            Line {
                                id: e["id"].to_string(),
                                cells: vec![
                                    kit::titled(text(&e["name"]), says, true, c),
                                    if reached.is_empty() { kit::small("nothing", c).into_any_element() } else { div().text_size(px(12.)).child(reached).into_any_element() },
                                    kit::small(age(&e["at"]), c).into_any_element(),
                                ],
                                open: route,
                                actions: Vec::new(),
                            }
                        })
                        .collect()
                });
                kit::table(Table { id: "events-list", columns: &[wide("Event"), fixed("Reached", 128.), ending("When", 72.)], lines, empty: String::new(), top: None, clear: None }, &self.width, c, window, cx)
            }
        };
        kit::section(Section { hint: "Every event raised \u{2014} by the harness, a signal, the API or a webhook \u{2014} and what it reached.", action: Some(filters.into_any_element()), ..Default::default() }, c, body)
    }

    fn resources(&mut self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if let Some(trouble) = kit::unread("Couldn't read the resources", RESOURCES, cx) {
            return trouble;
        }
        let answer = fetch(RESOURCES, cx);
        let all = answer.as_ref().map(|v| rows(v, "resources"));
        let save = |name: &str, body: Value, cx: &mut App| act("PUT", format!("/api/signals/resources/{}", crate::net::encode(name)), Some(body), None, "Couldn't change the resource", cx);
        let body = if all.is_some_and(<[Value]>::is_empty) {
            kit::nothing(None, "No resources yet; the first Agent turn creates signal:threads.", None, c)
        } else {
            let mut lines = None;
            if let Some(all) = all {
                let mut out = Vec::new();
                for r in all {
                    let (name, capacity) = (text(&r["name"]), r["capacity"].as_i64().unwrap_or(0));
                    let input = match self.capacity.get(&name) {
                        Some(input) => input.clone(),
                        None => {
                            let input = cx.new(|cx| InputState::new(window, cx).default_value(capacity.to_string()));
                            let own = name.clone();
                            // Leaving the box is what saves it.
                            cx.subscribe(&input, move |_, input, e: &InputEvent, cx| {
                                if !matches!(e, InputEvent::Blur | InputEvent::PressEnter { .. }) {
                                    return;
                                }
                                let held = fetch(RESOURCES, cx).and_then(|v| rows(&v, "resources").iter().find(|r| r["name"] == *own)?["capacity"].as_i64());
                                if let Some(n) = input.read(cx).value().trim().parse::<i64>().ok().filter(|n| *n >= 0 && Some(*n) != held) {
                                    save(&own, json!({"capacity": n}), cx);
                                }
                            })
                            .detach();
                            self.capacity.insert(name.clone(), input.clone());
                            input
                        }
                    };
                    let own = name.clone();
                    let figure = |s: String| div().child(s).into_any_element();
                    out.push(Line {
                        id: name.clone(),
                        cells: vec![
                            kit::titled(name.clone(), text(&r["description"]), true, c),
                            figure(format!("{}/{capacity}", rows(r, "holders").len())),
                            figure(r["queued"].as_i64().unwrap_or(0).to_string()),
                            div().w(px(64.)).child(Input::new(&input)).into_any_element(),
                            Switch::new(SharedString::from(format!("resource-{name}"))).checked(r["paused"] != true).on_click(move |on, _, cx| save(&own, json!({"capacity": capacity, "paused": !on}), cx)).into_any_element(),
                        ],
                        open: None,
                        actions: Vec::new(),
                    });
                }
                lines = Some(out);
            }
            kit::table(Table { id: "resources-list", columns: &[wide("Resource"), ending("In use", 96.), ending("Queued", 80.), ending("Capacity", 96.), ending("On", 64.)], lines, empty: String::new(), top: None, clear: None }, &self.width, c, window, cx)
        };
        kit::section(Section { hint: "Shared capacity runs queue on. signal:threads caps live agent threads across every signal.", ..Default::default() }, c, body)
    }

    fn inbox(&self, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let answer = fetch(INBOX, cx);
        if answer.is_none()
            && let Some(trouble) = kit::unread("Couldn't read the signal inbox", INBOX, cx)
        {
            return trouble;
        }
        let known = |n: usize| answer.as_ref().map(|_| n);
        let all = answer.as_ref().map_or(&[][..], |v| rows(v, "items"));
        let unread = |n: &&Value| n["read"] != true;
        let failed = |n: &&Value| n["level"] == "error";
        let new = all.iter().filter(unread).count();
        let shown: Vec<&Value> = match self.level {
            1 => all.iter().filter(unread).collect(),
            2 => all.iter().filter(failed).collect(),
            _ => all.iter().collect(),
        };
        let this = cx.entity().downgrade();
        let bar = kit::tab_bar(
            "inbox-levels",
            vec![Tab { label: "All", count: known(all.len()), dot: false }, Tab { label: "Unread", count: known(new), dot: new > 0 }, Tab { label: "Failed", count: known(all.iter().filter(failed).count()), dot: false }],
            self.level,
            c,
            move |n, _, cx| {
                let _ = this.update(cx, |this, cx| {
                    this.level = n;
                    cx.notify();
                });
            },
        );
        let some_unread = answer.as_ref().is_some_and(|v| v["unread"].as_i64().unwrap_or(0) > 0);
        let head = row().items_start().gap(px(8.)).child(div().flex_1().min_w_0().child(bar)).when(some_unread, |d| d.child(button("read-all", "Mark all read").look(Look::Ghost).glyph(i!("check-check")).on_click(|_, _, cx| read_notice(None, cx))));
        let last = shown.len().saturating_sub(1);
        let list = if answer.is_none() {
            kit::card(c).children(coming::rows("notice-coming", 5, px(68.), c)).into_any_element()
        } else if shown.is_empty() {
            kit::nothing(Some(i!("bell")), if all.is_empty() { "Nothing posted yet. A Notify step or an ask lands here." } else { "Nothing matches this filter." }, None, c)
        } else {
            let c = *c;
            list::list("signal-notices", shown.into_iter().map(|item| notice(item, &c)).collect(), move |lines| kit::card(&c).children(lines.into_iter().enumerate().map(move |(n, line)| div().w_full().when(n < last, |d| d.border_b_1().border_color(c.border)).child(line)))).into_any_element()
        };
        kit::section(Section { hint: "What Notify steps and asks posted. Warnings and errors from live runs are also pushed to your devices; dry runs never are.", ..Default::default() }, c, col().w_full().child(head).child(div().mt(px(-16.)).child(list)))
    }
}

/// A question that is not known yet: who asks, what, and two answers.
fn coming_ask(n: usize, c: &Colors) -> AnyElement {
    let bar = |k: usize, w: f32, h: f32| ui::skeleton(("ask-coming", n * 5 + k), w, h, c);
    kit::inset(c).p(px(16.)).gap(px(10.)).child(bar(0, 220., 14.)).child(bar(1, 130., 10.)).child(bar(2, 420., 12.)).child(row().pt(px(4.)).gap(px(8.)).child(bar(3, 84., 32.)).child(bar(4, 72., 32.))).into_any_element()
}

/// A notice's mark on the ground its level asks for.
pub fn notice_mark(n: &Value, unread: bool, c: &Colors) -> Div {
    let (glyph, tone) = match n["level"].as_str() {
        Some("error") => (i!("circle-x"), Some(c.destructive)),
        Some("warn") => (i!("circle-alert"), Some(c.warning)),
        _ => (i!("radio-tower"), None),
    };
    row()
        .relative()
        .flex_shrink_0()
        .justify_center()
        .size(px(32.))
        .rounded(px(9.))
        .bg(tone.map_or(c.muted, |t| t.opacity(0.1)))
        .child(icon(glyph, 16., tone.unwrap_or(c.foreground)))
        .when(unread, |d| d.child(div().absolute().top(px(-2.)).right(px(-2.)).size(px(8.)).rounded_full().bg(c.primary)))
}

fn notice(n: &Value, c: &Colors) -> Row {
    let (id, unread) = (text(&n["id"]), n["read"] != true);
    let (r, body) = (&n["ref"], text(&n["body"]));
    let mut from: Vec<(String, Option<Hsla>)> = Vec::new();
    match n["level"].as_str() {
        Some("error") => from.push(("Error".into(), Some(c.destructive))),
        Some("warn") => from.push(("Warning".into(), Some(c.warning))),
        _ => {}
    }
    from.push((r["signalName"].as_str().unwrap_or("Signal").into(), None));
    if r["askId"].is_string() {
        from.push(("Waiting on you".into(), None));
    }
    if r["dryRun"] == true {
        from.push(("Dry run".into(), None));
    }
    let (route, read, tick, mark, new) = (notice_route(n), id.clone(), id.clone(), id.clone(), id.clone());
    let (to, place) = (route.clone(), route.clone());
    let at = n["createdAt"].as_i64().unwrap_or(0);
    let title = n["title"].as_str().filter(|t| !t.is_empty()).unwrap_or("Signal").to_string();
    let el = row()
        .id(SharedString::from(format!("notice-{id}")))
        .role(Role::Link)
        .aria_label(title.clone())
        .group("notice")
        .relative()
        .items_start()
        .gap(px(12.))
        .px(px(20.))
        .py(px(14.))
        .cursor_pointer()
        .hover(|s| s.bg(c.hover))
        .child(notice_mark(n, unread, c).when(!unread, |d| d.opacity(0.7)))
        .child(
            col()
                .flex_1()
                .min_w_0()
                .child(
                    row()
                        .gap(px(12.))
                        .child(div().flex_1().min_w_0().line_clamp(2).text_ellipsis().text_size(px(14.)).line_height(px(20.)).map(|d| if unread { d.font_weight(FontWeight::MEDIUM) } else { d.text_color(c.muted_fg) }).child(title))
                        .child(kit::small(ui::time::age(at), c).id(SharedString::from(format!("at-{id}"))).flex_shrink_0().tooltip(ui::tip_of(stamp(at)))),
                )
                .when(!body.is_empty(), |d| d.child(div().mt(px(2.)).line_clamp(3).text_ellipsis().text_size(px(13.)).line_height(px(20.)).text_color(c.muted_fg).child(body)))
                .child(row().mt(px(4.)).flex_wrap().gap(px(6.)).text_size(px(12.)).line_height(px(20.)).children(from.into_iter().enumerate().flat_map(|(n, (word, tone))| {
                    let dot = (n > 0).then(|| div().size(px(2.)).rounded_full().bg(c.muted_fg.opacity(0.6)).into_any_element());
                    dot.into_iter().chain(Some(div().text_color(tone.unwrap_or(c.muted_fg)).when(tone.is_some() && !unread, |d| d.opacity(0.7)).child(word).into_any_element())).collect::<Vec<_>>()
                }))),
        )
        // Over the age, so a notice that has been read gives up no room to it.
        .when(unread, |d| {
            d.child(div().absolute().top(px(10.)).right(px(16.)).opacity(ui::resting()).group_hover("notice", |s| s.opacity(1.)).child(key(SharedString::from(format!("tick-{id}")), i!("check"), "Mark read").skip().look(Look::Secondary).dim(Dim::Xs).bg(c.muted).on_click(move |_, _, cx| read_notice(Some(&tick), cx))))
        })
        .on_click(move |e, window, cx| {
            if unread {
                read_notice(Some(&read), cx);
            }
            go(route.clone(), e, window, cx);
        })
        .context(move |menu, _, _| {
            let id = mark.clone();
            let menu = if unread { menu.item(Item::new("Mark read").glyph(i!("check")).on_click(move |_, _, cx| read_notice(Some(&id), cx))) } else { menu };
            float::opens(menu, place.clone())
        });
    list::row(id, el).fresh(move |window, cx| {
        if unread {
            read_notice(Some(&new), cx);
        }
        dock::pick(to.clone(), true, window, cx);
    })
}

impl Render for Home {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let narrow = self.width.narrow();
        let open = fetch(OPEN_ASKS, cx).map_or(0, |v| rows(&v, "asks").len());
        let unread = fetch(INBOX, cx).and_then(|v| v["unread"].as_u64()).unwrap_or(0) as usize;
        let head = kit::header(
            Head {
                glyph: Some(i!("radio-tower")),
                title: "Signals".into(),
                lead: "Durable flows per subject \u{2014} a pull request, an issue, a mail thread \u{2014} started by events, webhooks, schedules or polls, that wait as long as the work takes.".into(),
                actions: vec![button("new-signal", "New signal").look(Look::Primary).dim(Dim::Md).glyph(i!("plus")).on_click(|_, window, cx| super::create::open(window, cx)).into_any_element()],
                open: true,
                ..Default::default()
            },
            narrow,
            &c,
        );
        let counted = |n: usize| (n > 0).then_some(n);
        let tabs = TABS.iter().map(|(id, label)| match *id {
            "asks" => Tab { label, count: counted(open), dot: false },
            "inbox" => Tab { label, count: counted(unread), dot: unread > 0 },
            _ => Tab { label, count: None, dot: false },
        });
        let this = cx.entity().downgrade();
        let bar = kit::tab_bar("signals-tabs", tabs.collect(), self.tab, &c, move |n, _, cx| {
            let _ = this.update(cx, |this, cx| {
                this.tab = n;
                cx.notify();
            });
            dock::restate(super::home(TABS[n].0), cx);
        });
        let body = match self.tab {
            1 => self.runs(&c, window, cx),
            2 => self.scheduled(&c, window, cx),
            3 => self.questions(&c, window, cx),
            4 => self.events(&c, window, cx),
            5 => self.resources(&c, window, cx),
            6 => self.inbox(&c, cx),
            _ => self.signals(&c, window, cx),
        };
        kit::frame("signals-home", &self.width, vec![head, bar, body])
    }
}
