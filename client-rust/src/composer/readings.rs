//! What is true of the thread right now, as marks in the box's own row: where it works, the goal, the
//! checklist, who is out, what the last turn changed, what of the plan is spent and how full the
//! window is. Each opens on the whole of it. They are the web client's (components/composer/*-indicator.tsx).

use super::activity::{agent, agents_out, errand, spell};
use super::*;
use crate::{
    float::{Build, Menu},
    pages::fetch,
    todos,
    ui::Button,
};
use std::rc::Rc;

type Mark = Rc<dyn Fn(&App) -> AnyElement>;

/// One of them: its mark, what it says beside it, and what it opens on.
pub(super) struct Reading {
    id: &'static str,
    /// What it is called where it is a line in a list.
    name: String,
    mark: Mark,
    says: String,
    tip: String,
    build: Build,
}

/// How far along something is, as an arc.
pub fn dial(part: f32, box_size: f32, thick: f32, tone: Hsla) -> Div {
    div()
        .relative()
        .flex_shrink_0()
        .size(px(box_size))
        .child(crate::motion::ring(1., box_size, thick, tone.opacity(0.18)).absolute().inset_0())
        .child(crate::motion::ring(part, box_size, thick, tone).absolute().inset_0())
}

fn glyph_mark(glyph: Glyph, tone: impl Fn(&Colors) -> Hsla + 'static) -> Mark {
    Rc::new(move |cx| icon(glyph, 14., tone(&colors(cx))).into_any_element())
}

fn counts(added: i64, removed: i64, c: &Colors) -> Div {
    row().flex_shrink_0().gap(px(4.)).font_family(crate::theme::MONO).text_size(px(11.5)).child(div().text_color(c.success).child(format!("+{added}"))).child(div().text_color(c.destructive).child(format!("-{removed}")))
}

/// Words in a reading's panel, on the column its lines stand on.
fn told(text: impl Into<SharedString>, c: &Colors) -> Div {
    div().px(px(8.)).py(px(2.)).text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).child(text.into())
}

fn tile(label: &'static str, value: String, hint: String, c: &Colors) -> Div {
    col()
        .flex_1()
        .min_w_0()
        .px(px(9.))
        .py(px(7.))
        .rounded(px(10.))
        .bg(c.lift)
        .child(div().truncate().text_size(px(11.5)).line_height(px(15.)).text_color(c.muted_fg).child(label))
        .child(div().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(value))
        .when(!hint.is_empty(), |d| d.child(div().truncate().text_size(px(11.)).line_height(px(14.)).text_color(c.muted_fg).child(hint)))
}

fn fact(label: impl Into<SharedString>, value: impl Into<SharedString>, c: &Colors) -> Div {
    row().px(px(8.)).min_h(px(22.)).gap(px(10.)).text_size(px(12.5)).child(div().flex_1().min_w_0().truncate().text_color(c.muted_fg).child(label.into())).child(div().flex_shrink_0().font_weight(FontWeight::MEDIUM).child(value.into()))
}

/// The checkouts of a project, and the one this thread works in.
fn checkouts(s: &Session, cx: &App) -> (Vec<Value>, Option<usize>) {
    if s.project_id.is_empty() {
        return Default::default();
    }
    let all = fetch(&format!("/api/projects/{}/git/repos", s.project_id), cx).and_then(|v| v.as_array().cloned().or_else(|| v["repos"].as_array().cloned())).unwrap_or_default();
    let path = s.worktree.as_ref().map_or("", |w| w.path.as_str());
    let own = all.iter().position(|r| r["path"] == *path).or_else(|| (s.worktree.is_none() && !all.is_empty()).then_some(0));
    (all, own)
}

/// How worried to be about a share of a plan.
fn spent_tone(part: f32, c: &Colors) -> Hsla {
    if part >= 0.9 { c.destructive } else if part >= 0.7 { c.warning } else { c.muted_fg }
}

impl Reading {
    /// About how wide it is with its words.
    pub(super) fn wide(&self) -> f32 {
        (self.says.chars().count() as f32 * 6.6).min(160.) + 28.
    }
}

impl Composer {
    /// Where the work lands: the checkout, and every other one the project has.
    pub(super) fn branch(&self, s: &Session, cx: &App) -> Option<Reading> {
        let (all, own) = checkouts(s, cx);
        let named = |r: &Value| r["branch"].as_str().unwrap_or("detached").to_string();
        let says = own.map(|n| named(&all[n])).or_else(|| s.worktree.as_ref().map(|w| w.branch.clone()));
        let says = if all.is_empty() { None } else { says.or(Some("detached".into())) }?;
        let (s, id) = (s.clone(), self.id.clone());
        let tip = if all.len() > 1 { format!("{} repositories", all.len()) } else { format!("On {says}") };
        let build: Build = Rc::new(move |menu, _, cx| {
            let (all, own) = checkouts(&s, cx);
            let (stale, id) = (format!("/api/projects/{}/git/repos", s.project_id), id.clone());
            let count = all.len();
            let menu = menu
                .on_open(move |_, cx| store(cx).update(cx, |s, cx| s.invalidate(&[&stale], cx)))
                .title(if count > 1 { "Branches" } else { "Branch" }, if count > 1 { count.to_string() } else { String::new() })
                .body(move |_, cx| {
                    let c = colors(cx);
                    col()
                        .px(px(2.))
                        .children(all.iter().enumerate().map(|(n, r)| {
                            let mine = own == Some(n);
                            let of = |k: &str| r["changes"][k].as_i64().unwrap_or(0);
                            let tree = !r["worktree"].is_null() && r["worktree"] != false;
                            row()
                                .id(("checkout", n))
                                .min_h(px(28.))
                                .px(px(6.))
                                .gap(px(8.))
                                .rounded(px(8.))
                                .text_size(px(12.5))
                                .when(mine && count > 1, |d| d.bg(c.lift))
                                .child(icon(if tree { i!("folder-tree") } else { i!("git-branch") }, 14., if mine { c.foreground } else { c.muted_fg }))
                                .child(div().flex_1().min_w_0().truncate().font_family(crate::theme::MONO).when(mine, |d| d.font_weight(FontWeight::MEDIUM)).child(r["branch"].as_str().unwrap_or("detached").to_string()))
                                .when(of("files") > 0, |d| d.child(counts(of("additions"), of("deletions"), &c)))
                                .when(count > 1, |d| d.child(div().max_w(px(110.)).truncate().text_color(c.muted_fg).child(r["name"].as_str().unwrap_or_default().to_string())))
                        }))
                        .into_any_element()
                });
            menu.item(Item::new("Open Source Control").glyph(i!("panel-right")).on_click(move |_, window, cx| dock::beside(Route::Changes(id.clone()), dock::Side::Right, window, cx)))
        });
        Some(Reading { id: "branch", name: "Branch".into(), mark: glyph_mark(i!("git-branch"), |c| c.muted_fg), says, tip, build })
    }

    fn goal(&self, cx: &App) -> Option<Reading> {
        let data = &self.live.read(cx).data;
        let status = data.goal.as_ref()?.status.clone();
        let says = match status.as_str() {
            "active" => "Active",
            "paused" => "Paused",
            "blocked" => "Blocked",
            "limited" => "Out of budget",
            "complete" => "Reached",
            _ => "Set",
        };
        let live = self.live.clone();
        let build: Build = Rc::new(move |menu, _, cx| {
            let data = &live.read(cx).data;
            let Some(goal) = data.goal.clone() else { return menu.note(None, "The goal is gone.") };
            let offers = |what: &str| data.goal_actions.iter().any(|a| a == what);
            let verb = |what: &'static str, label: &'static str, glyph: Glyph| {
                let live = live.clone();
                Item::new(label).glyph(glyph).on_click(move |_, _, cx| live.update(cx, |live, cx| live.act("goal", json!({"action": what}), "Couldn't change the goal", cx)))
            };
            let (pause, resume, clear) = (goal.status == "active" && offers("pause"), !matches!(goal.status.as_str(), "active" | "complete") && offers("resume"), offers("clear"));
            let rounds = goal.iterations.filter(|n| *n > 0).map(|n| ui::plural(n as usize, "round")).unwrap_or_default();
            menu.title(format!("Goal \u{b7} {says}"), rounds)
                .body(move |_, cx| {
                    let rtl = gpui_kit::reads_rtl(&goal.objective);
                    div().id("goal-words").px(px(8.)).py(px(4.)).max_h(px(200.)).overflow_y_scroll().when(rtl, |d| d.text_right()).text_size(px(13.5)).line_height(px(20.)).text_color(colors(cx).foreground).child(goal.objective.clone()).into_any_element()
                })
                .when(pause, |m| m.item(verb("pause", "Pause the goal", i!("pause"))))
                .when(resume, |m| m.item(verb("resume", "Take the goal up again", i!("play"))))
                .when(clear, |m| m.item(verb("clear", "Drop the goal", i!("x"))))
        });
        let tone = move |c: &Colors| match status.as_str() { "active" => c.tint, "blocked" | "limited" => c.warning, "complete" => c.success, _ => c.muted_fg };
        Some(Reading { id: "goal", name: "Goal".into(), mark: glyph_mark(i!("target"), tone), says: says.into(), tip: format!("Goal: {}", says.to_lowercase()), build })
    }

    /// How far the checklist has got, and all of it.
    fn checklist(&self, s: &Session, cx: &App) -> Option<Reading> {
        let list = todos::of(s, &self.live.read(cx).data, cx)?;
        let (done, whole, part) = (list.done(), list.todos.len(), list.part());
        let now = list.current().map(|t| format!(" \u{b7} {}", t.text)).unwrap_or_default();
        let (live, s) = (self.live.clone(), s.clone());
        let build: Build = Rc::new(move |menu, _, cx| {
            let Some(list) = todos::of(&s, &live.read(cx).data, cx) else { return menu.note(None, "The list is gone.") };
            let way = list.card.as_ref().and_then(|card| todos::way(card, cx));
            menu.title(list.title(), format!("{}/{}", list.done(), list.todos.len()))
                .width(400.)
                .body(move |_, cx| {
                    let c = colors(cx);
                    let notes = list.notes.clone().map(|text| {
                        div().id("todo-notes").max_h(px(128.)).overflow_y_scroll().mb(px(8.)).p(px(9.)).rounded(px(10.)).bg(c.lift).child(crate::transcript::prose("todo-notes-prose", text, false, cx).text_size(px(12.5)).line_height(px(18.)))
                    });
                    col().px(px(8.)).py(px(4.)).children(notes).child(todos::whole(&list, &c)).into_any_element()
                })
                .when_some(way, |m, to| m.separator().item(Item::new("Open on board").glyph(i!("square-kanban")).on_click(move |e, window, cx| dock::go(to.clone(), e, window, cx))))
        });
        Some(Reading { id: "todos", name: list.title(), mark: Rc::new(move |cx| dial(part, 14., 2., colors(cx).muted_fg).into_any_element()), says: format!("{done}/{whole}"), tip: format!("{done} of {whole} done{now}"), build })
    }

    /// How many agents are out, and who they are.
    fn agents(&self, cx: &Context<Self>) -> Option<Reading> {
        let count = agents_out(&self.live.read(cx).data).len();
        if count == 0 {
            return None;
        }
        let (live, this) = (self.live.clone(), cx.entity().downgrade());
        let build: Build = Rc::new(move |menu, _, cx| {
            let out = agents_out(&live.read(cx).data);
            let menu = menu.title(ui::plural(out.len(), "agent") + " running", "");
            out.into_iter().filter_map(|i| Some((i.id.clone(), agent(i)?))).fold(menu, |menu, (id, s)| {
                let this = this.clone();
                menu.item(Item::new(errand(s)).known_as(id.clone()).glyph(i!("bot")).when_some(spell(s), |i, ms| i.value(super::activity::clock(ms))).on_click(move |_, _, cx| {
                    let _ = this.update(cx, |_, cx| cx.emit(super::activity::Jump(id.clone())));
                }))
            })
        });
        let label = ui::plural(count, "agent");
        Some(Reading { id: "agents-out", name: "Agents".into(), mark: glyph_mark(i!("network"), |c| c.muted_fg), says: label.clone(), tip: format!("{label} running"), build })
    }

    /// What the last turn that wrote anything did to the files.
    fn changes(&self, s: &Session, cx: &App) -> Option<Reading> {
        let files = changed(s, &self.live.read(cx).data, cx);
        if files.is_empty() {
            return None;
        }
        let sum = |files: &[Value], k: &str| files.iter().filter_map(|f| f[k].as_i64()).sum::<i64>();
        let label = ui::plural(files.len(), "file");
        let tip = format!("{label} changed: +{} -{}", sum(&files, "additions"), sum(&files, "deletions"));
        let (live, id, s) = (self.live.clone(), self.id.clone(), s.clone());
        let build: Build = Rc::new(move |menu, _, cx| {
            let files = changed(&s, &live.read(cx).data, cx);
            let (added, removed, id) = (sum(&files, "additions"), sum(&files, "deletions"), id.clone());
            menu.title(ui::plural(files.len(), "file"), format!("+{added} -{removed}"))
                .width(360.)
                .body(move |_, cx| {
                    let c = colors(cx);
                    col()
                        .child(told("What the last turn that wrote anything did to the worktree. It is git's count, so a shell command that edited a file is in it.", &c))
                        .children(files.iter().take(60).map(|f| {
                            let (letter, tone) = match f["status"].as_str() { Some("added") => ("A", c.success), Some("deleted") => ("D", c.destructive), Some("renamed") => ("R", c.primary), _ => ("M", c.warning) };
                            let of = |k: &str| f[k].as_i64().unwrap_or(0);
                            row()
                                .px(px(8.))
                                .min_h(px(24.))
                                .gap(px(8.))
                                .font_family(crate::theme::MONO)
                                .text_size(px(12.))
                                .child(div().w(px(12.)).flex_shrink_0().font_weight(FontWeight::SEMIBOLD).text_color(tone).child(letter))
                                .child(div().flex_1().min_w_0().truncate().child(crate::tools::short_path(f["path"].as_str().unwrap_or_default(), 40)))
                                .child(if f["binary"] == true { div().text_color(c.muted_fg).child("binary") } else { counts(of("additions"), of("deletions"), &c) })
                        }))
                        .into_any_element()
                })
                .separator()
                .item(Item::new("Open Source Control").glyph(i!("panel-right")).on_click(move |_, window, cx| dock::beside(Route::Changes(id.clone()), dock::Side::Right, window, cx)))
        });
        Some(Reading { id: "changed", name: "Changes".into(), mark: glyph_mark(i!("file-diff"), |c| c.muted_fg), says: label, tip, build })
    }

    /// What the thread spends of a plan. Only a profile that names one has one.
    fn plan_usage(&self, s: &Session, cx: &App) -> Option<Reading> {
        store(cx).read(cx).profile(&s.profile_id).filter(|p| p.usage["kind"].as_str().is_some_and(|k| k != "none"))?;
        let path = format!("/api/quota/profile/{}", s.profile_id);
        let shares = |q: &Value| -> Vec<(String, f32, Option<String>)> {
            q["windows"].as_array().into_iter().flatten().map(|w| {
                let part = w["usedPercent"].as_f64().or(w["percent"].as_f64()).unwrap_or(0.) as f32 / 100.;
                let resets = w["resetsAt"].as_i64().map(|at| format!("Resets {}", ui::time::stamp(at))).or(w["resetsLabel"].as_str().map(str::to_string));
                (w["label"].as_str().or(w["name"].as_str()).unwrap_or("Limit").to_string(), part.clamp(0., 1.), resets)
            }).collect()
        };
        let worst = fetch(&path, cx).and_then(|q| shares(&q).into_iter().map(|w| w.1).reduce(f32::max));
        let build: Build = Rc::new(move |menu, _, cx| {
            let q = fetch(&path, cx);
            let all = q.as_ref().map(|q| shares(q)).unwrap_or_default();
            menu.title("Plan", q.as_ref().and_then(|q| q["planName"].as_str().map(str::to_string)).unwrap_or_default()).body(move |window, cx| {
                let c = colors(cx);
                if all.is_empty() {
                    return told(if q.is_none() { "Reading plan usage..." } else { "No reading yet." }, &c).into_any_element();
                }
                col().px(px(8.)).py(px(4.)).gap(px(12.)).children(all.iter().enumerate().map(|(n, (label, part, resets))| {
                    let tone = spent_tone(*part, &c);
                    col().gap(px(5.)).child(row().text_size(px(13.)).child(div().flex_1().child(label.clone())).child(div().font_weight(FontWeight::MEDIUM).text_color(if *part >= 0.7 { tone } else { c.foreground }).child(format!("{:.0}%", part * 100.)))).child(ui::meter(("plan-share", n), *part, if *part >= 0.7 { tone } else { c.tint }, &c, window, cx)).children(resets.clone().map(|r| div().text_size(px(12.)).text_color(c.muted_fg).child(r)))
                })).into_any_element()
            })
        });
        let says = worst.map_or("Plan".into(), |p| format!("{:.0}%", p * 100.));
        let tip = worst.map_or("Plan usage".into(), |p| format!("{:.0}% of the plan is used", p * 100.));
        Some(Reading { id: "plan-usage", name: "Plan usage".into(), mark: glyph_mark(i!("gauge"), move |c| spent_tone(worst.unwrap_or(0.), c)), says, tip, build })
    }

    /// How full the window is, and what the conversation has cost.
    fn window_used(&self, s: &Session, cx: &App) -> Option<Reading> {
        let of = |live: &LiveHandle, kept: &Option<crate::wire::Context>, cx: &App| live.read(cx).data.context.clone().or(kept.clone()).filter(|x| x.size > 0 && x.used > 0);
        let x = of(&self.live, &s.context, cx)?;
        let part = (x.used as f32 / x.size as f32).clamp(0., 1.);
        let says = format!("{:.0}%", (part * 100.).max(1.));
        let (live, kept, id) = (self.live.clone(), s.context.clone(), self.id.clone());
        let build: Build = Rc::new(move |menu, _, cx| {
            let Some(x) = of(&live, &kept, cx) else { return menu.note(None, "This agent does not report its window.") };
            let part = (x.used as f32 / x.size as f32).clamp(0., 1.);
            let d = &live.read(cx).data;
            let mut total = crate::wire::Usage::default();
            let mut in_tools = 0;
            for facts in d.turn_facts.values() {
                facts.usage.iter().for_each(|u| total.add(u));
                in_tools += facts.tool_duration_ms.unwrap_or(0);
            }
            let last = turns(d).into_iter().find_map(|t| d.turn_facts.get(t)?.usage.as_ref()).map(|u| u.total_tokens);
            let cached = total.cached_read_tokens.filter(|n| *n > 0).map(|n| format!("{:.0}%", n as f32 / (total.input_tokens + n + total.cached_write_tokens.unwrap_or(0)) as f32 * 100.));
            let sent: Vec<i64> = d.items.iter().filter_map(|i| agent(i)?.usage.as_ref().map(|u| u.total_tokens)).collect();
            let first = d.ttft_ms;
            let (compacts, billed) = (d.can_compact && !d.turn_active, total.total_tokens);
            let calls = store(cx).read(cx).has("modelCalls");
            let (squeeze, trace) = (live.clone(), id.clone());
            menu.title("Context window", "")
                .width(330.)
                .body(move |_, cx| {
                    let c = colors(cx);
                    let dash = || "\u{2014}".to_string();
                    col()
                        .px(px(8.))
                        .py(px(4.))
                        .gap(px(12.))
                        .child(
                            row()
                                .gap(px(12.))
                                .child(div().relative().child(dial(part, 56., 3., c.foreground)).child(row().absolute().inset_0().justify_center().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(format!("{:.0}%", part * 100.))))
                                .child(col().min_w_0().child(div().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(format!("{} of {}", ui::tokens(x.used), ui::tokens(x.size)))).child(div().text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).child(format!("{} free", ui::tokens((x.size - x.used).max(0)))))),
                        )
                        .when(part >= 0.85, |d| d.child(ui::notice(i!("triangle-alert"), c.warning, "Context is nearly full", "The agent compacts the history soon to keep the turn going.", &c)))
                        .when(billed > 0, |d| d.child(row().gap(px(6.)).child(tile("Billed", ui::tokens(billed), String::new(), &c)).child(tile("Last turn", last.map_or_else(dash, ui::tokens), String::new(), &c)).child(tile("Cache hit", cached.clone().unwrap_or_else(dash), String::new(), &c))))
                        .child(
                            col()
                                .mx(px(-8.))
                                .when(billed > 0, |d| d.child(fact("Tokens in", ui::tokens(total.input_tokens), &c)).child(fact("Tokens out", ui::tokens(total.output_tokens), &c)))
                                .children(first.map(|ms| fact("First token, last turn", format!("{ms}ms"), &c)))
                                .when(in_tools > 0, |d| d.child(fact("Time in tools", ui::elapsed(in_tools), &c)))
                                .when(!sent.is_empty(), |d| d.child(fact(ui::plural(sent.len(), "subagent"), ui::tokens(sent.iter().sum()), &c))),
                        )
                        .into_any_element()
                })
                .separator()
                .when(compacts, |m| m.item(Item::new("Compact the conversation").glyph(i!("layers")).on_click(move |_, _, cx| squeeze.update(cx, |live, cx| live.act("compact", json!({}), "Couldn't compact the conversation", cx)))))
                .item(Item::new("Open Details panel").glyph(i!("panel-right")).on_click(|_, _, cx| prefs::update(cx, |p| p.turn_details(true))))
                .when(calls, |m| m.item(Item::new("Open Trace panel").glyph(i!("activity")).on_click(move |_, window, cx| dock::beside(Route::Calls(trace.clone()), dock::Side::Right, window, cx))))
        });
        Some(Reading { id: "context", name: "Context window".into(), mark: Rc::new(move |cx| dial(part, 14., 2., colors(cx).muted_fg).into_any_element()), says: says.clone(), tip: format!("Context window: {says} used"), build })
    }

    /// Everything but the window, which stands by itself where there is no room for the others.
    pub(super) fn readings(&self, s: &Session, cx: &Context<Self>) -> (Vec<Reading>, Option<Reading>) {
        let all = [self.goal(cx), self.checklist(s, cx), self.agents(cx), self.changes(s, cx), self.plan_usage(s, cx)];
        (all.into_iter().flatten().collect(), self.window_used(s, cx))
    }

    /// One of them as a key: its mark, and its words where they are wanted.
    pub(super) fn reading(r: Reading, words: bool, cx: &App) -> Button {
        let c = colors(cx);
        let Reading { id, mark, says, tip, build, .. } = r;
        Button::new(id)
            .look(Look::Ghost)
            .dim(Dim::Xs)
            .tip(tip)
            .px(px(5.))
            .content(row().min_w_0().gap(px(4.)).text_size(px(12.)).text_color(c.muted_fg).child(mark(cx)).when(words, |d| d.child(div().min_w_0().max_w(px(160.)).truncate().child(says))))
            .menu_from(From::BottomRight, move |menu, window, cx| build(menu.panel().width(300.), window, cx))
    }

    /// The ones there is no room for, a line each, which turn into what they open on.
    pub(super) fn folded_readings(all: Vec<Reading>) -> Button {
        let all = Rc::new(all);
        key("readings", i!("ellipsis"), "Thread readings").dim(Dim::Xs).menu_from(From::BottomRight, move |menu, _, _| {
            all.iter().fold(menu.panel().width(300.), |menu: Menu, r| {
                let (mark, build) = (r.mark.clone(), r.build.clone());
                menu.page(Item::new(r.name.clone()).known_as(r.id).lead(move |_, cx| mark(cx)).value(r.says.clone()), move |menu, window, cx| build(menu, window, cx))
            })
        })
    }
}

/// The files of the newest turn that changed any. What came while the page was open is said by the
/// turn; before that, the server knows.
fn changed(s: &Session, d: &fold::Thread, cx: &App) -> Vec<Value> {
    let files = |id: &str| d.turn_facts.get(id)?.changes.as_ref()?["files"].as_array().filter(|f| !f.is_empty()).cloned();
    turns(d).into_iter().find_map(files).or_else(|| if s.draft { None } else { fetch(&format!("/api/sessions/{}/changes/files", s.id), cx)?["files"].as_array().cloned() }).unwrap_or_default()
}

/// The turns there are, newest first. The ones of this visit are only in the conversation.
fn turns(d: &fold::Thread) -> Vec<&str> {
    let said = d.items.iter().rev().filter_map(|i| if let fold::Kind::Text { role: fold::Role::User, turn_id, .. } = &i.kind { turn_id.as_deref() } else { None });
    said.chain(d.turns.iter().rev().map(|t| t.turn_id.as_str())).collect()
}
