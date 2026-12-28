//! What is true of the thread right now, as marks in the box's own row: where it works, the goal, the
//! checklist, who was sent out, what the last turn changed, what of the plan is spent and how full the
//! window is. Each opens on the whole of it. They are the web client's (components/composer/*-indicator.tsx).

use super::activity::{Sent, agent, clock, runs, runs_path, sent};
use super::*;
use crate::{
    coming,
    float::{Build, Menu},
    pages::{failed, fetch},
    plan::{self, Spent},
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

fn named(id: &str, says: String) -> String {
    match id {
        "plan-usage" if says.ends_with('%') => format!("Plan {says}"),
        "context" => format!("Context {says}"),
        _ => says,
    }
}

impl Reading {
    /// About how wide it is with its words.
    pub(super) fn wide(&self) -> f32 {
        (self.says.chars().count() as f32 * 6.6).min(160.) + 29.
    }

    /// With what its share is a share of, since two percentages side by side look the same.
    pub(super) fn named(mut self) -> Self {
        self.says = named(self.id, self.says);
        self
    }
}

impl Composer {
    /// Where the work lands: the checkout, and every other one the project has. Until the first message is
    /// sent (`picks`) the switch beside it says whether that is a worktree; from then on this does, though
    /// its branch has no name before the server has made it.
    pub(super) fn branch(&self, s: &Session, picks: bool, cx: &App) -> Option<Reading> {
        let (all, own) = checkouts(s, cx);
        let making = !picks && s.isolate && s.worktree.is_none();
        let named = |r: &Value| r["branch"].as_str().unwrap_or("detached").to_string();
        let says = if making { Some("Worktree".to_string()) } else { own.map(|n| named(&all[n])).or_else(|| s.worktree.as_ref().map(|w| w.branch.clone())) };
        let says = if all.is_empty() { None } else { says.or(Some("detached".into())) }?;
        let (s, id) = (s.clone(), self.id.clone());
        let tip = if making { "In a worktree of its own".to_string() } else if all.len() > 1 { format!("{} repositories", all.len()) } else { format!("On {says}") };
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
        let glyph = if making { i!("folder-tree") } else { i!("git-branch") };
        Some(Reading { id: "branch", name: "Branch".into(), mark: glyph_mark(glyph, |c| c.muted_fg), says, tip, build })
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
                .body(move |window, cx| todos::panel(&list, window, cx))
                .when_some(way, |m, to| m.separator().item(Item::new("Open on board").glyph(i!("square-kanban")).on_click(move |e, window, cx| dock::go(to.clone(), e, window, cx))))
        });
        Some(Reading { id: "todos", name: list.title(), mark: Rc::new(move |cx| dial(part, 14., 2., colors(cx).muted_fg).into_any_element()), says: format!("{done}/{whole}"), tip: format!("{done} of {whole} done{now}"), build })
    }

    /// Every workflow and agent this thread sent out: how many are at work, or how many there were. It stays
    /// once they are back, as the way to what they did.
    fn sent_out(&self, cx: &Context<Self>) -> Option<Reading> {
        // Only a thread with runs of the harness's own has anything to ask the server.
        let read = |live: &LiveHandle, path: &str, cx: &App| {
            let ours = !runs(&live.read(cx).data).is_empty();
            let known = if ours { fetch(path, cx) } else { None };
            sent(&live.read(cx).data, known.as_deref())
        };
        let path = runs_path(&self.id);
        let all = read(&self.live, &path, cx);
        if all.is_empty() {
            return None;
        }
        let (out, flows) = (all.iter().filter(|s| s.out()).count(), all.iter().filter(|s| s.flow).count());
        let whole = match (flows, all.len() - flows) {
            (0, agents) => ui::plural(agents, "agent"),
            (flows, 0) => ui::plural(flows, "workflow"),
            (flows, agents) => format!("{}, {}", ui::plural(flows, "workflow"), ui::plural(agents, "agent")),
        };
        let says = if out > 0 { format!("{out} running") } else if flows > 0 && flows < all.len() { ui::plural(all.len(), "run") } else { whole.clone() };
        let tip = if out > 0 { format!("{whole}, {out} running") } else { whole.clone() };
        let (live, this) = (self.live.clone(), cx.entity().downgrade());
        let build: Build = Rc::new(move |menu, _, cx| {
            let all = read(&live, &path, cx);
            let menu = menu.title("Workflows and agents", all.len().to_string()).width(360.).when(all.len() > 8, |m| m.search("Find a workflow or an agent"));
            let (out, back): (Vec<Sent>, Vec<Sent>) = all.into_iter().partition(Sent::out);
            [("Running", out), ("Earlier", back)].into_iter().filter(|(_, some)| !some.is_empty()).fold(menu, |menu, (name, some)| {
                some.into_iter().fold(menu.section(name), |menu, s| {
                    let (this, id, state) = (this.clone(), s.to.clone(), s.state.clone());
                    let when = if s.out() { s.took.map(clock) } else { s.at.map(ui::time::age) };
                    menu.item(Item::new(s.name.clone()).known_as(s.to.clone()).lead(move |_, cx| Self::standing(&id, &state, &colors(cx))).detail(s.says()).when_some(when, |i, w| i.value(w)).on_click(move |_, _, cx| {
                        let _ = this.update(cx, |_, cx| cx.emit(super::activity::Jump(s.to.clone())));
                    }))
                })
            })
        });
        Some(Reading { id: "sent-out", name: "Workflows and agents".into(), mark: glyph_mark(i!("network"), move |c| if out > 0 { c.tint } else { c.muted_fg }), says, tip, build })
    }

    /// What the last turn that wrote anything did to the files.
    fn changes(&self, s: &Session, cx: &App) -> Option<Reading> {
        let sum = |files: &[Value], k: &str| files.iter().filter_map(|f| f[k].as_i64()).sum::<i64>();
        let (count, added, removed) = changed(s, &self.live.read(cx).data, cx, |files| (files.len(), sum(files, "additions"), sum(files, "deletions")));
        if count == 0 {
            return None;
        }
        let label = ui::plural(count, "file");
        let tip = format!("{label} changed: +{added} -{removed}");
        let (live, id, s) = (self.live.clone(), self.id.clone(), s.clone());
        let build: Build = Rc::new(move |menu, _, cx| {
            let files = changed(&s, &live.read(cx).data, cx, <[Value]>::to_vec);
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

    /// What the thread spends of a plan, and whose it is. Only a profile that names one has one.
    fn plan_usage(&self, s: &Session, cx: &App) -> Option<Reading> {
        let path = plan::path(s, cx)?;
        let read = Spent::of(s, cx);
        let part = read.as_ref().and_then(|r| r.said()).map(|a| a.peak());
        let s = s.clone();
        let build: Build = Rc::new(move |menu, _, cx| {
            let menu = menu.width(340.);
            let Some(spent) = Spent::of(&s, cx) else {
                let refused = failed(&path, cx).is_some();
                return menu.title("Plan usage", "").body(move |_, cx| {
                    let c = colors(cx);
                    if refused { told("Couldn't read the plan's usage.", &c).into_any_element() } else { coming::meters("share-coming", 2, &c).px(px(8.)).py(px(4.)).into_any_element() }
                });
            };
            let spent = Rc::new(spent);
            let (name, others) = (if spent.plan.gateway { spent.plan.name.clone() } else { String::new() }, spent.others());
            let own = spent.clone();
            let menu = menu.title("Plan usage", name).body(move |window, cx| plan::own("plan-own", &own, window, cx).px(px(8.)).py(px(4.)).into_any_element());
            let menu = if others.is_empty() { menu } else { menu.section(if spent.own.is_empty() { "Accounts" } else { "Not used by this model" }) };
            others
                .into_iter()
                .fold(menu, |menu, group| {
                    let a = &spent.plan.accounts[group[0]];
                    let (n, (detail, says)) = (group[0], plan::sum(&spent.at(&group)));
                    let (face, all) = (spent.clone(), spent.clone());
                    let line = Item::new(a.provider.clone()).known_as(format!("plan-{}", a.key)).detail(detail).lead(move |_, cx| face.plan.face(&face.plan.accounts[n], 18., cx)).value(says);
                    menu.page(line, move |menu, _, _| {
                        let (all, group) = (all.clone(), group.clone());
                        menu.width(340.).body(move |window, cx| {
                            let c = colors(cx);
                            plan::group("plan-other", &all.plan, &all.at(&group), &c, window, cx).px(px(8.)).py(px(4.)).into_any_element()
                        })
                    })
                })
                .separator()
                .item(Item::new("Open Usage").glyph(i!("gauge")).on_click(|e, window, cx| dock::go(plan::usage_page(), e, window, cx)))
        });
        let says = part.map_or("Plan".into(), |p| format!("{:.0}%", p * 100.));
        let tip = read.map_or("Plan usage".into(), |r| r.tip());
        Some(Reading { id: "plan-usage", name: "Plan usage".into(), mark: glyph_mark(i!("gauge"), move |c| part.filter(|p| *p >= 0.75).map_or(c.muted_fg, |p| plan::tone(p, c))), says, tip, build })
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
            // What is not held of it counts as well.
            let total = d.usage.clone().unwrap_or_default();
            let in_tools = d.part.as_ref().map_or(0, |p| p.tool_duration_ms) + d.turn_facts.values().filter_map(|f| f.tool_duration_ms).sum::<i64>();
            let more = if d.part.is_some() { "+" } else { "" };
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
                                .when(!sent.is_empty(), |d| d.child(fact(if more.is_empty() { ui::plural(sent.len(), "subagent") } else { format!("{}{more} subagents", sent.len()) }, format!("{}{more}", ui::tokens(sent.iter().sum())), &c))),
                        )
                        .into_any_element()
                })
                .separator()
                .when(compacts, |m| m.item(Item::new("Compact the conversation").glyph(i!("layers")).on_click(move |_, _, cx| squeeze.update(cx, |live, cx| live.act("compact", json!({}), "Couldn't compact the conversation", cx)))))
                .item(Item::new("Open Details panel").glyph(i!("panel-right")).on_click(|_, _, cx| prefs::update(cx, |p| p.turn_details(true))))
                .when(calls, |m| m.item(Item::new("Open Trace panel").glyph(i!("activity")).on_click(move |_, window, cx| dock::beside(Route::Calls(trace.clone()), dock::Side::Right, window, cx))))
        });
        Some(Reading { id: "context", name: "Context window".into(), mark: Rc::new(move |cx| {
            let c = colors(cx);
            dial(part, 14., 2., if part >= 0.85 { c.warning } else { c.muted_fg }).into_any_element()
        }), says: says.clone(), tip: format!("Context window: {says} used"), build })
    }

    /// Everything but the window, which stands by itself where there is no room for the others.
    pub(super) fn readings(&self, s: &Session, cx: &Context<Self>) -> (Vec<Reading>, Option<Reading>) {
        let all = [self.goal(cx), self.checklist(s, cx), self.sent_out(cx), self.changes(s, cx), self.plan_usage(s, cx)];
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
            .content(row().min_w_0().gap(px(5.)).text_size(px(12.)).text_color(c.muted_fg).child(mark(cx)).when(words, |d| d.child(div().min_w_0().max_w(px(160.)).truncate().child(says))))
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
fn changed<R>(s: &Session, d: &fold::Thread, cx: &App, read: impl FnOnce(&[Value]) -> R) -> R {
    let files = |id: &str| d.turn_facts.get(id)?.changes.as_ref()?["files"].as_array().filter(|f| !f.is_empty());
    if let Some(files) = turns(d).into_iter().find_map(files) {
        return read(files);
    }
    let known = if s.draft { None } else { fetch(&format!("/api/sessions/{}/changes/files", s.id), cx) };
    read(known.as_ref().and_then(|v| v["files"].as_array()).map_or(&[], Vec::as_slice))
}

/// The turns there are, newest first. The ones of this visit are only in the conversation.
fn turns(d: &fold::Thread) -> Vec<&str> {
    let said = d.items.iter().rev().filter_map(|i| if let fold::Kind::Text { role: fold::Role::User, turn_id, .. } = &i.kind { turn_id.as_deref() } else { None });
    said.chain(d.turns.iter().rev().map(|t| t.turn_id.as_str())).collect()
}

#[cfg(test)]
mod tests {
    use super::named;
    use core::prelude::v1::test;

    #[test]
    fn a_share_says_what_it_is_a_share_of() {
        assert_eq!(named("plan-usage", "99%".into()), "Plan 99%");
        assert_eq!(named("plan-usage", "Plan".into()), "Plan");
        assert_eq!(named("context", "33%".into()), "Context 33%");
        assert_eq!(named("changed", "3 files".into()), "3 files");
    }

    /// A thread that was sent off to a worktree says so while the server makes it, not the branch it leaves.
    #[gpui_kit::test]
    fn a_worktree_is_said_before_its_branch_has_a_name(cx: &mut gpui_kit::TestAppContext) {
        use crate::wire::{Session, Worktree};
        let mut sent = Session { id: "cut".into(), project_id: "p".into(), draft: true, isolate: true, ..Default::default() };
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            let shared = crate::store::init(cx);
            shared.update(cx, |s, cx| {
                s.sessions.push(sent.clone());
                s.pretend("/api/projects/p/git/repos", serde_json::json!([{"path": "", "branch": "main"}]), cx);
            });
        });
        let (view, cx) = cx.add_window_view(|window, cx| crate::thread::ThreadView::new("cut".into(), window, cx));
        let says = |s: &Session, picks: bool| view.read_with(cx, |view, cx| view.composer.read(cx).branch(s, picks, cx).map(|r| r.says));
        assert_eq!(says(&sent, true).as_deref(), Some("main"), "the switch beside it says the rest");
        assert_eq!(says(&sent, false).as_deref(), Some("Worktree"));
        sent.worktree = Some(Worktree { path: ".daedalus/worktrees/cut".into(), branch: "daedalus/cut".into(), exists: Some(true) });
        assert_eq!(says(&sent, false).as_deref(), Some("daedalus/cut"));
    }
}
