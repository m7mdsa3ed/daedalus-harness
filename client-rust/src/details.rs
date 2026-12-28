//! What stands beside a conversation: the goal and the plan it follows, what its agent posted, what it
//! has changed, who it has out, how full it is, what of a plan it spends, and what it has cost. Each is
//! a section that folds and says its figure folded, and one with nothing to say is not there. The
//! sections are the web client's (components/thread-view/thread-details.tsx).

use crate::{
    coming,
    dock::{self, Side},
    float::Contextual as _,
    fold::Kind,
    i,
    motion,
    pages::{failed, fetch},
    plan::{self, Spent},
    route::Route,
    steps::{gives_way, reach},
    store::{Tone, store},
    theme::{Colors, MONO, colors, px},
    thread::ThreadView,
    transcript::prose,
    ui::{self, Dim, Glyph, Look, button, col, icon, key, row, time},
};
use gpui_kit::{component::input::{InputEvent, InputState}, prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// A section: its sign and title, the figure it says even when it is folded, and what is in it.
struct Part {
    id: &'static str,
    glyph: Glyph,
    title: AnyElement,
    figure: Option<AnyElement>,
    open: bool,
    body: AnyElement,
}

fn metric(label: &'static str, value: impl Into<SharedString>, c: &Colors) -> Div {
    row().w_full().min_h(px(24.)).gap(px(10.)).text_size(px(12.5)).line_height(px(18.)).child(div().flex_1().min_w_0().truncate().text_color(c.muted_fg).child(label)).child(div().flex_shrink_0().max_w(relative(0.6)).truncate().font_weight(FontWeight::MEDIUM).child(value.into()))
}

fn count(n: usize, c: &Colors) -> AnyElement {
    div().px(px(6.)).h(px(18.)).line_height(px(18.)).rounded(px(9.)).bg(c.lift).text_size(px(11.5)).child(n.to_string()).into_any_element()
}

fn counts(added: i64, removed: i64, c: &Colors) -> Div {
    row().gap(px(4.)).child(div().text_color(c.success).child(format!("+{added}"))).child(div().text_color(c.destructive).child(format!("-{removed}")))
}

/// The tools a thread's searches brought in, each once.
fn loaded(items: &[crate::fold::Item]) -> BTreeMap<String, String> {
    let mut all = BTreeMap::new();
    let mut take = |v: &Value| {
        for t in v["tools"].as_array().into_iter().flatten() {
            if let Some(name) = t["name"].as_str() {
                all.insert(name.to_string(), t["description"].as_str().unwrap_or_default().to_string());
            }
        }
    };
    for tool in items.iter().filter(|i| i.parent_id.is_none()).filter_map(|i| i.tool()) {
        if !crate::tools::is_tool_search(tool) {
            continue;
        }
        take(&tool.raw_output);
        if let Ok(v) = serde_json::from_str::<Value>(crate::tools::output(tool).trim()) {
            take(&v);
        }
    }
    all
}

/// An entry of the feed and what was said to it, newest first.
fn grouped(items: &[Value]) -> Vec<(Value, Vec<Value>)> {
    fn root<'a>(items: &'a [Value], mut at: &'a Value) -> &'a Value {
        for _ in 0..items.len() {
            let Some(up) = at["replyTo"].as_str().and_then(|id| items.iter().find(|i| i["id"] == *id)) else { break };
            at = up;
        }
        at
    }
    let mut out: Vec<(Value, Vec<Value>)> = Vec::new();
    for item in items {
        let top = root(items, item);
        let n = out.iter().position(|(r, _)| r["id"] == top["id"]).unwrap_or_else(|| {
            out.push((top.clone(), Vec::new()));
            out.len() - 1
        });
        if top["id"] != item["id"] {
            out[n].1.push(item.clone());
        }
    }
    out.reverse();
    out
}

impl ThreadView {
    /// Everyone this thread has sent out, those still at work first.
    fn agents(&mut self, c: &Colors, cx: &mut Context<Self>) -> Option<AnyElement> {
        use crate::composer::{Composer, activity::{agent, errand, spell}};
        let d = &self.live.read(cx).data;
        let mut all: Vec<(&str, &crate::fold::Subagent)> = d.items.iter().filter_map(|i| Some((i.id.as_str(), agent(i)?))).collect();
        if all.is_empty() {
            return None;
        }
        let is = |state: &str, n: usize| match n {
            0 => true,
            1 => state == "running",
            2 => state == "completed",
            _ => !matches!(state, "running" | "completed"),
        };
        let counts = [1, 2, 3].map(|n| all.iter().filter(|(_, s)| is(&s.state, n)).count());
        let whole = all.len();
        // Newest first, under those that are out.
        all.reverse();
        all.sort_by_key(|(_, s)| s.state != "running");
        let kept: Vec<_> = all.into_iter().filter(|(_, s)| is(&s.state, self.agents_shown)).collect();
        let more = kept.len().saturating_sub(8);
        let most = if self.agents_all { usize::MAX } else { 8 };
        let known = store(cx);
        let lines: Vec<AnyElement> = kept
            .into_iter()
            .take(most)
            .map(|(id, s)| {
                let (to, thread) = (id.to_string(), s.session_id.clone());
                let known = known.read(cx).session(&thread).is_some();
                let place = known.then(|| thread.clone());
                let figure = match (s.state.as_str(), s.usage.as_ref()) {
                    ("running", _) | (_, None) => spell(s).map(|ms| ui::elapsed(ms / 1000 * 1000)),
                    (_, Some(u)) => Some(format!("{} tok", ui::tokens(u.total_tokens))),
                };
                let flow = s.workflow.as_ref().and_then(|w| w["name"].as_str().map(str::to_string));
                row()
                    .id(SharedString::from(format!("sent-{id}")))
                    .group("sent")
                    .min_h(px(30.))
                    .mx(px(-6.))
                    .px(px(6.))
                    .gap(px(8.))
                    .rounded(px(8.))
                    .cursor_pointer()
                    .hover(|s| s.bg(c.hover))
                    .text_size(px(13.))
                    .child(row().justify_center().flex_shrink_0().size(px(16.)).child(Composer::standing(id, &s.state, c)))
                    .child(div().flex_1().min_w_0().truncate().child(errand(s)))
                    .children(flow.map(|f| div().max_w(px(90.)).truncate().text_size(px(12.)).text_color(c.muted_fg).child(f)))
                    .children(figure.map(|f| div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(f)))
                    .when(known, |d| {
                        d.child(div().opacity(ui::resting()).group_hover("sent", |s| s.opacity(1.)).child(ui::key(SharedString::from(format!("sent-open-{id}")), i!("arrow-up-right"), "Open its thread").dim(Dim::Xs).skip().on_click(move |e, window, cx| dock::go(Route::Thread(thread.clone()), e, window, cx))))
                    })
                    .when_some(place, |d, thread| d.context(move |menu, _, _| crate::float::opens(menu, Route::Thread(thread.clone()))))
                    .map(|d| reach(d, c))
                    .on_click(cx.listener(move |this, _, _, cx| this.jump(&to, cx)))
                    .into_any_element()
            })
            .collect();
        let this = cx.entity().downgrade();
        let filter = (whole > 3).then(|| {
            let labels = ["All".to_string(), format!("Running {}", counts[0]), format!("Done {}", counts[1]), format!("Failed {}", counts[2])];
            ui::segmented("agents-shown", labels, self.agents_shown, move |n, _, cx| {
                let _ = this.update(cx, |this, cx| {
                    this.agents_shown = n;
                    cx.notify();
                });
            })
            .fill()
        });
        let none = lines.is_empty();
        Some(
            col().w_full().gap(px(8.))
                .children(filter)
                .child(col().gap(px(1.)).children(lines).when(none, |d| d.child(div().text_size(px(13.)).text_color(c.muted_fg).child("None of them."))))
                .when(more > 0 && !self.agents_all, |d| {
                    d.child(row().child(button("agents-all", format!("Show {more} more")).look(Look::Ghost).dim(Dim::Xs).ml(px(-8.)).on_click(cx.listener(|this, e: &ClickEvent, window, cx| {
                        gives_way(e, window, cx);
                        this.agents_all = true;
                        cx.notify();
                    }))))
                })
                .into_any_element(),
        )
    }

    fn entry(&self, e: &Value, replies: &[Value], c: &Colors, cx: &App) -> Div {
        let kind = e["kind"].as_str().unwrap_or_default();
        let label = match kind { "decision" => "Decision", "finding" => "Finding", "milestone" => "Milestone", "blocker" => "Blocked", "answer" => "Answer", _ => "You asked" };
        let text = e["text"].as_str().unwrap_or_default().to_string();
        let asked = kind == "question";
        col()
            .w_full()
            .gap(px(2.))
            .child(row().text_size(px(12.)).text_color(c.muted_fg).child(div().flex_1().font_weight(FontWeight::MEDIUM).when(kind == "blocker", |d| d.text_color(c.warning)).child(label)).child(time::age(e["createdAt"].as_i64().unwrap_or(0))))
            .child(if asked { div().text_size(px(13.5)).line_height(px(20.)).child(text).into_any_element() } else { prose(SharedString::from(format!("posted-{}", e["id"].as_str().unwrap_or_default())), text, false, cx).text_size(px(13.5)).line_height(px(20.)).into_any_element() })
            .when(asked && replies.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child("Waiting for the agent's next step")))
            .when(!replies.is_empty(), |d| d.child(col().mt(px(4.)).pl(px(10.)).gap(px(8.)).border_l_2().border_color(c.border).children(replies.iter().map(|r| self.entry(r, &[], c, cx)))))
    }

    fn ask_agent(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(input) = self.question.clone() else { return };
        let text = input.read(cx).value().trim().to_string();
        if text.is_empty() {
            return;
        }
        let path = format!("/api/sessions/{}/inbox", self.id);
        store(cx).update(cx, |s, cx| {
            let call = s.call("POST", &path, Some(json!({"kind": "question", "text": text})), cx);
            cx.spawn(async move |this, cx| {
                let result = call.await;
                let _ = this.update(cx, |s, cx| {
                    if let Err(error) = &result {
                        s.failed("Couldn't ask the agent", error, cx);
                    }
                    s.invalidate(&[&path], cx);
                });
            })
            .detach();
        });
        input.update(cx, |i, cx| i.set_value("", window, cx));
        cx.notify();
    }

    fn parts(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Vec<Part> {
        let c = colors(cx);
        let mut out: Vec<Part> = Vec::new();
        let words = |t: &'static str| div().truncate().child(t).into_any_element();
        let note = |text: String| div().text_size(px(12.)).line_height(px(18.)).text_color(c.muted_fg).child(text);
        let shared = store(cx);
        let Some(s) = shared.read(cx).session(&self.id).cloned() else { return out };
        let live = self.live.clone();

        // ---- the goal ----
        let (goal, offers) = { let d = &live.read(cx).data; (d.goal.clone(), d.goal_actions.clone()) };
        if let Some(goal) = goal {
            let (says, tone) = match goal.status.as_str() {
                "active" => ("Active", c.primary),
                "paused" => ("Paused", c.warning),
                "complete" => ("Reached", c.success),
                other => (if other.is_empty() { "Set" } else { "Stopped" }, c.muted_fg),
            };
            let does = |what: &str| offers.iter().any(|a| a == what);
            let verb = |what: &'static str, label: &'static str, glyph: Glyph, cx: &mut Context<Self>| {
                button(SharedString::from(format!("goal-does-{what}")), label).look(Look::Ghost).dim(Dim::Xs).glyph(glyph).on_click(cx.listener(move |this, _, _, cx| this.live.update(cx, |l, cx| l.act("goal", json!({"action": what}), "Couldn't change the goal", cx))))
            };
            let keys: Vec<AnyElement> = [
                (goal.status == "active" && does("pause")).then(|| verb("pause", "Pause", i!("pause"), cx).into_any_element()),
                (!matches!(goal.status.as_str(), "active" | "complete") && does("resume")).then(|| verb("resume", "Resume", i!("play"), cx).into_any_element()),
                does("clear").then(|| verb("clear", "Clear", i!("x"), cx).into_any_element()),
            ].into_iter().flatten().collect();
            let rounds = goal.iterations.filter(|n| *n > 0).map(|n| note(ui::plural(n as usize, "round")));
            out.push(Part { id: "goal", glyph: i!("target"), title: words("Goal"), figure: Some(ui::state(says, tone).into_any_element()), open: true, body: col().gap(px(6.)).child(div().text_size(px(13.5)).line_height(px(20.)).child(goal.objective.clone())).children(rounds).when(!keys.is_empty(), |d| d.child(row().ml(px(-8.)).gap(px(2.)).children(keys))).into_any_element() });
        }

        // ---- the plan: the board's when the thread has one, else the transcript's ----
        if let Some(list) = crate::todos::of(&s, &live.read(cx).data, cx) {
            let (done, whole) = (list.done(), list.todos.len());
            let bar = ui::meter("plan-bar", list.part(), list.tone(&c), &c, window, cx);
            let (reads, looks) = (self.is_open("plan-notes", false), self.is_open("plan-done", false));
            let over = (list.folded() > 0).then(|| {
                let key = crate::todos::done_flap("plan-done", &list, looks, &c, window, cx).on_click(cx.listener(move |this, _, _, cx| {
                    this.open.insert("plan-done".into(), !looks);
                    cx.notify();
                }));
                let body = ui::fold("plan-done-fold", looks, window, cx, |_, _| crate::todos::lines(&list, true, false, &c).into_any_element());
                col().w_full().child(key).children(body)
            });
            let notes = list.notes.clone().map(|text| {
                let key = crate::todos::notes_flap("plan-notes", reads, &c, window, cx).on_click(cx.listener(move |this, _, _, cx| {
                    this.open.insert("plan-notes".into(), !reads);
                    cx.notify();
                }));
                let body = ui::fold("plan-notes-fold", reads, window, cx, |_, cx| crate::todos::notes("plan-notes-text", text, cx));
                col().w_full().child(key).children(body)
            });
            let way = list.card.as_ref().and_then(|card| crate::todos::way(card, cx));
            out.push(Part {
                id: "plan",
                glyph: i!("list-todo"),
                title: div().truncate().child(list.title()).into_any_element(),
                figure: Some(motion::rolling("plan-figure", &format!("{done}/{whole}"), 18., window, cx).into_any_element()),
                open: true,
                body: col()
                    .gap(px(8.))
                    .child(bar)
                    .child(col().mx(px(-6.)).when(!list.finished(), |d| d.child(crate::todos::lines(&list, false, false, &c))).children(over).children(notes))
                    .children(way.map(|to| row().child(button("plan-task", "Open on board").look(Look::Ghost).dim(Dim::Xs).ml(px(-8.)).glyph(i!("square-kanban")).on_click(move |e, window, cx| dock::go(to.clone(), e, window, cx)))))
                    .into_any_element(),
            });
        }

        // ---- the inbox ----
        let feed = (!s.draft && s.parent_session_id.is_none() && shared.read(cx).has("threadInbox")).then(|| fetch(&format!("/api/sessions/{}/inbox", s.id), cx)).flatten();
        if let Some(feed) = feed {
            let items: Vec<Value> = feed["items"].as_array().cloned().unwrap_or_default();
            let asks = feed["canAsk"] == true;
            if asks || !items.is_empty() {
                let box_ = asks.then(|| {
                    let input = self.question.clone().unwrap_or_else(|| {
                        let input = cx.new(|cx| InputState::new(window, cx).placeholder("Ask without stopping the work"));
                        cx.subscribe_in(&input, window, |this, _, e: &InputEvent, window, cx| match e {
                            InputEvent::PressEnter { .. } => this.ask_agent(window, cx),
                            _ => cx.notify(),
                        }).detach();
                        self.question = Some(input.clone());
                        input
                    });
                    let none = input.read(cx).value().trim().is_empty();
                    row().gap(px(6.)).child(div().flex_1().child(ui::Input::new(&input))).child(button("ask-agent", "Ask").look(Look::Primary).disabled(none).on_click(cx.listener(|this, _, window, cx| this.ask_agent(window, cx))))
                });
                let groups = grouped(&items);
                let list = col().gap(px(12.)).children(groups.iter().map(|(e, r)| self.entry(e, r, &c, cx)));
                out.push(Part { id: "inbox", glyph: i!("inbox"), title: words("Inbox"), figure: (!items.is_empty()).then(|| count(items.len(), &c)), open: true, body: col().gap(px(10.)).children(box_).child(if groups.is_empty() { note("Nothing posted yet".into()).into_any_element() } else { list.into_any_element() }).into_any_element() });
            }
        }

        // ---- the changes ----
        let files: Vec<Value> = (!s.draft).then(|| fetch(&format!("/api/sessions/{}/changes/files", s.id), cx)).flatten().and_then(|v| v["files"].as_array().cloned()).unwrap_or_default();
        let repos: Vec<Value> = (!s.project_id.is_empty()).then(|| fetch(&format!("/api/projects/{}/git/repos", s.project_id), cx)).flatten().and_then(|v| v.as_array().cloned().or_else(|| v["repos"].as_array().cloned())).unwrap_or_default();
        if !files.is_empty() || !repos.is_empty() {
            let sum = |k: &str| files.iter().filter_map(|f| f[k].as_i64()).sum::<i64>();
            let dirty: i64 = repos.iter().filter_map(|r| r["changes"]["files"].as_i64()).sum();
            let figure = if !files.is_empty() { Some(row().gap(px(6.)).child(count(files.len(), &c)).child(counts(sum("additions"), sum("deletions"), &c)).into_any_element()) } else { (dirty > 0).then(|| count(dirty as usize, &c)) };
            let line = |id: String| reach(row().id(SharedString::from(id)).h(px(26.)).mx(px(-6.)).px(px(6.)).gap(px(8.)).rounded(px(8.)).cursor_pointer().hover(|s| s.bg(c.hover)).text_size(px(12.5)), &c);
            let repo_rows: Vec<AnyElement> = repos.iter().take(8).enumerate().map(|(n, r)| {
                let review = Route::Changes(s.id.clone());
                let text = |k: &str| r[k].as_str().unwrap_or_default().to_string();
                let name = if text("name").is_empty() { text("path").rsplit('/').next().unwrap_or("Repository").to_string() } else { text("name") };
                line(format!("repo-{n}")).child(icon(i!("git-branch"), 13., c.muted_fg)).child(div().flex_1().min_w_0().truncate().child(name)).child(div().max_w(px(130.)).truncate().text_color(c.muted_fg).child(text("branch"))).children(r["changes"]["files"].as_i64().filter(|n| *n > 0).map(|n| count(n as usize, &c))).on_click(move |_, window, cx| dock::beside(review.clone(), Side::Right, window, cx)).into_any_element()
            }).collect();
            let file_rows: Vec<AnyElement> = files.iter().take(40).enumerate().map(|(n, f)| {
                let review = Route::Changes(s.id.clone());
                let of = |k: &str| f[k].as_i64().unwrap_or(0);
                line(format!("changed-{n}")).child(div().flex_1().min_w_0().truncate().child(crate::tools::short_path(f["path"].as_str().unwrap_or_default(), 36))).child(counts(of("additions"), of("deletions"), &c)).on_click(move |_, window, cx| dock::beside(review.clone(), Side::Right, window, cx)).into_any_element()
            }).collect();
            let all = Route::Changes(s.id.clone());
            out.push(Part {
                id: "changes",
                glyph: i!("file-diff"),
                title: words("Changes"),
                figure,
                open: true,
                body: col()
                    .gap(px(6.))
                    .when(!repo_rows.is_empty(), |d| d.child(col().children(repo_rows)))
                    .when(!file_rows.is_empty(), |d| d.child(note("Last turn that wrote anything".into())).child(col().children(file_rows)))
                    .child(row().child(button("open-scm", "Open in the IDE").look(Look::Ghost).dim(Dim::Xs).ml(px(-8.)).glyph(i!("panel-right")).on_click(move |_, window, cx| dock::beside(all.clone(), Side::Right, window, cx))))
                    .into_any_element(),
            });
        }

        // ---- who is out ----
        let states: Vec<bool> = live.read(cx).data.items.iter().filter_map(|i| if let Kind::Subagent(s) = &i.kind { Some(s.state == "running") } else { None }).collect();
        // Not all that is counted here is held, when only the end of a long thread is.
        let more = if live.read(cx).data.part.is_some() { "+" } else { "" };
        if let Some(body) = self.agents(&c, cx) {
            let running = states.iter().filter(|r| **r).count();
            let title = if running > 0 { ui::shimmer("agents-running", format!("{running} running"), c.primary).into_any_element() } else { words("Agents") };
            out.push(Part { id: "agents", glyph: i!("network"), title, figure: Some(div().child(if running > 0 { format!("{running}/{}{more}", states.len()) } else { format!("{}{more}", states.len()) }).into_any_element()), open: running > 0, body });
        }

        // ---- the context ----
        let context = live.read(cx).data.context.clone().or(s.context.clone()).filter(|x| x.size > 0);
        let compacts = { let d = &live.read(cx).data; d.can_compact && !d.turn_active };
        if let Some(x) = context {
            let part = (x.used as f32 / x.size as f32).clamp(0., 1.);
            let tone = if part > 0.9 { c.destructive } else if part > 0.7 { c.warning } else { c.tint };
            let bar = ui::meter("context-bar", part, tone, &c, window, cx);
            let figure = motion::rolling("context-figure", &format!("{:.0}%", part * 100.), 18., window, cx).into_any_element();
            out.push(Part { id: "context", glyph: i!("gauge"), title: words("Context"), figure: Some(figure), open: true, body: col().gap(px(8.)).child(bar).child(row().child(note(format!("{} of {} tokens", ui::tokens(x.used), ui::tokens(x.size))).flex_1()).when(compacts, |d| d.child(button("compact", "Compact").look(Look::Outline).dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| this.live.update(cx, |l, cx| l.act("compact", json!({}), "Couldn't compact the conversation", cx))))))).into_any_element() });
        }

        // ---- the plan it spends: only a profile that names one has one ----
        if let Some(path) = plan::path(&s, cx) {
            match Spent::of(&s, cx) {
                None => {
                    let refused = failed(&path, cx).is_some();
                    let figure = (!refused).then(|| ui::skeleton("plan-coming", 44., 12., &c).into_any_element());
                    let body = if refused { note("Couldn't read the plan's usage.".into()).into_any_element() } else { coming::meters("quota-coming", 2, &c).into_any_element() };
                    out.push(Part { id: "quota", glyph: i!("gauge"), title: words("Plan usage"), figure, open: false, body });
                }
                Some(spent) => {
                    let figure = spent.said().map(|a| div().max_w(px(170.)).truncate().child(format!("{} · {}", a.provider, a.says())).into_any_element());
                    let others = spent.others();
                    let heading = if spent.own.is_empty() { "Accounts" } else { "Not used by this model" };
                    let rest = (!others.is_empty()).then(|| col().gap(px(8.)).child(note(heading.into())).children(others.iter().map(|g| plan::line(&spent.plan, &spent.at(g), &c, cx))));
                    let body = plan::own("quota", &spent, window, cx).children(rest).child(row().child(button("open-usage", "Open Usage").look(Look::Ghost).dim(Dim::Xs).ml(px(-8.)).glyph(i!("gauge")).on_click(|e, window, cx| dock::go(plan::usage_page(), e, window, cx))));
                    out.push(Part { id: "quota", glyph: i!("gauge"), title: words("Plan usage"), figure, open: false, body: body.into_any_element() });
                }
            }
        }

        // ---- the tools its searches brought ----
        let tools = loaded(&live.read(cx).data.items);
        if !tools.is_empty() {
            let n = tools.len();
            let rows: Vec<AnyElement> = tools.into_iter().map(|(name, about)| {
                let (server, tool) = name.strip_prefix("mcp__").and_then(|r| r.split_once("__")).map_or((None, name.clone()), |(s, t)| (Some(crate::tools::capital(&crate::tools::words(s))), crate::tools::words(t)));
                col().gap(px(1.)).child(row().gap(px(8.)).text_size(px(13.)).child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(tool)).children(server.map(|s| div().text_size(px(12.)).text_color(c.muted_fg).child(s)))).when(!about.is_empty(), |d| d.child(note(about).line_clamp(2))).into_any_element()
            }).collect();
            out.push(Part { id: "loaded", glyph: i!("plug-zap"), title: words("Loaded tools"), figure: Some(count(n, &c)), open: false, body: col().gap(px(10.)).children(rows).child(note("Loaded by tool searches in this thread".into())).into_any_element() });
        }

        // ---- the thread itself ----
        let d = &live.read(cx).data;
        let total = d.usage.clone().unwrap_or_default();
        let (mut spent, mut in_tools) = d.part.as_ref().map_or((0, 0), |p| (p.duration_ms, p.tool_duration_ms));
        for facts in d.turn_facts.values() {
            spent += facts.duration_ms.unwrap_or(0);
            in_tools += facts.tool_duration_ms.unwrap_or(0);
        }
        let own: Vec<_> = d.items.iter().filter(|i| i.parent_id.is_none()).collect();
        let requests = d.requests();
        let turns = d.turns.len().max(d.turn_facts.len()).max(requests);
        let failed = own.iter().filter(|i| i.tool().is_some_and(|t| t.failed())).count();
        let done = own.iter().filter(|i| i.tool().is_some_and(|t| !t.failed() && !t.active())).count();
        let errors = own.iter().filter(|i| matches!(&i.kind, Kind::Error { severity, .. } if *severity == "error")).count();
        let sent: i64 = d.items.iter().filter_map(|i| if let Kind::Subagent(s) = &i.kind { s.usage.as_ref().map(|u| u.total_tokens) } else { None }).sum();
        let queued = d.queue.len();
        let dash = |ms: i64| if ms > 0 { ui::elapsed(ms) } else { "\u{2014}".to_string() };
        let (project, profile) = { let st = shared.read(cx); (st.project(&s.project_id).map(|p| (p.name.clone(), p.cwd.clone())), st.profile(&s.profile_id).map(|p| p.name.clone()).unwrap_or(s.profile_id.clone())) };
        let id = s.id.clone();
        let error = s.last_turn_error.clone().filter(|e| !e.is_empty());
        let face = ui::project_face(&s.project_id, 24., cx);
        let body = col()
            .when_some(project.clone(), |d, (name, cwd)| d.child(row().mb(px(8.)).gap(px(8.)).child(face).child(col().min_w_0().child(div().truncate().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(name)).child(div().truncate().font_family(MONO).text_size(px(11.5)).text_color(c.muted_fg).child(cwd)))))
            .child(metric("Profile", profile, &c))
            .child(metric("Turns / requests", format!("{turns} / {requests}"), &c))
            .child(metric("Tools done / failed", format!("{done}{more} / {failed}{more}"), &c))
            .child(metric("Turn / tool time", format!("{} / {}", dash(spent), dash(in_tools)), &c))
            .child(metric("Tokens in / out", format!("{} / {}", ui::tokens(total.input_tokens), ui::tokens(total.output_tokens)), &c))
            .child(metric("Subagent tokens", if sent > 0 { format!("{}{more}", ui::tokens(sent)) } else { "\u{2014}".into() }, &c))
            .when(queued > 0, |d| d.child(metric("Queued messages", queued.to_string(), &c)))
            .when(errors > 0, |d| d.child(metric("Turn errors", format!("{errors}{more}"), &c)))
            .child(metric("Created", time::stamp(s.created_at), &c))
            .child(metric("Last activity", time::stamp(s.activity_at()), &c))
            .when_some(s.worktree.clone(), |d, w| d.child(metric("Worktree", w.branch, &c)))
            .when_some(error, |d, e| d.child(div().mt(px(8.)).child(ui::notice(i!("circle-x"), c.destructive, "The last turn failed", e, &c))))
            .child(row().mt(px(6.)).gap(px(4.)).child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(px(11.5)).text_color(c.muted_fg).child(id.clone())).child(key("copy-thread-id", i!("copy"), "Copy the thread's id").dim(Dim::Xs).on_click(move |_, _, cx| {
                cx.write_to_clipboard(ClipboardItem::new_string(id.clone()));
                store(cx).update(cx, |s, cx| s.toast(Tone::Success, "Copied", "", cx));
            })));
        out.push(Part { id: "thread", glyph: i!("activity"), title: words("Thread"), figure: project.map(|p| div().max_w(px(140.)).truncate().child(p.0).into_any_element()), open: false, body: body.into_any_element() });
        out
    }

    pub fn details(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let shared = store(cx);
        // What waits for the next turn is drawn as it will be, here as in the settings panel.
        let Some(s) = shared.read(cx).session(&self.id).map(|s| crate::config::overlaid(s, self.live.read(cx).data.staged.as_ref())) else { return Empty.into_any_element() };
        let (says, tone) = {
            let live = self.live.read(cx);
            let d = &live.data;
            if d.paused { ("Paused", c.warning) } else if d.turn_active { ("Working", c.primary) } else if d.background { ("In background", c.primary) } else if s.last_turn_error.as_ref().is_some_and(|e| !e.is_empty()) { ("Last turn failed", c.destructive) } else if live.phase == crate::live::Phase::Archived { ("Stopped", c.muted_fg) } else { ("Ready", c.success) }
        };
        let agent = shared.read(cx).agent(&s.agent_id).map(|a| a.name.clone()).unwrap_or(s.agent_id.clone());
        let effort = { let mut ch = s.effort.chars(); ch.next().map(|f| f.to_uppercase().chain(ch).collect::<String>()) };
        let line = [Some(agent), Some(shared.read(cx).model_label(&s)), effort].into_iter().flatten().filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
        let title = if s.title.is_empty() { "New thread".to_string() } else { s.title.clone() };
        let parts: Vec<AnyElement> = self
            .parts(window, cx)
            .into_iter()
            .map(|p| {
                let name = format!("details-{}", p.id);
                let open = self.is_open(&name, p.open);
                let turned = motion::follow(SharedString::from(format!("{name}-turn")), if open { 1. } else { 0. }, motion::Feel(0.32, 0.92), window, cx).clamp(0., 1.);
                let flip = name.clone();
                let body = (open || turned > 0.004).then(|| ui::folded(SharedString::from(format!("{name}-body")), turned, div().w_full().pl(px(34.)).pr(px(12.)).pt(px(2.)).pb(px(14.)).child(p.body).into_any_element()));
                col()
                    .w_full()
                    .child(
                        row()
                            .id(SharedString::from(name))
                            .role(Role::Button)
                            .aria_expanded(open)
                            .group("details-part")
                            .h(px(36.))
                            .mx(px(6.))
                            .px(px(6.))
                            .gap(px(8.))
                            .rounded(px(10.))
                            .cursor_pointer()
                            .hover(|s| s.bg(c.hover))
                            .text_size(px(13.))
                            .child(row().justify_center().size(px(20.)).flex_shrink_0().child(icon(p.glyph, 14., c.muted_fg)))
                            .child(div().flex_1().min_w_0().font_weight(FontWeight::MEDIUM).child(p.title))
                            .children(p.figure.map(|f| row().flex_shrink_0().text_size(px(12.)).line_height(px(18.)).text_color(c.muted_fg).child(f)))
                            .child(icon(i!("chevron-right"), 13., c.muted_fg).with_transformation(Transformation::rotate(percentage(turned * 0.25))))
                            .map(|d| reach(d, &c))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open.insert(flip.clone(), !open);
                                cx.notify();
                            })),
                    )
                    .children(body)
                    .into_any_element()
            })
            .collect();
        col()
            .id("details")
            .size_full()
            .overflow_y_scroll()
            .pb(px(20.))
            .child(
                col()
                    .px(px(14.))
                    .pt(px(6.))
                    .pb(px(12.))
                    .gap(px(3.))
                    .child(row().gap(px(8.)).child(div().flex_1().min_w_0().truncate().text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).child(title)).child(ui::state(says, tone)))
                    .child(div().truncate().text_size(px(12.5)).text_color(c.muted_fg).child(line)),
            )
            .children(parts)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_reply_stands_under_what_it_answers() {
        let e = |id: &str, to: Option<&str>| json!({"id": id, "replyTo": to});
        let all = grouped(&[e("a", None), e("b", None), e("c", Some("a")), e("d", Some("c")), e("x", Some("gone"))]);
        let shape: Vec<(String, usize)> = all.iter().map(|(r, k)| (r["id"].as_str().unwrap().into(), k.len())).collect();
        assert_eq!(shape, [("x".to_string(), 0), ("b".into(), 0), ("a".into(), 2)]);
    }
}
