//! What goes on beside the turn. The commands left running in the background stand on the box's top edge,
//! everyone it sent out, back or not, is a list among its readings, and a workflow that outlives its turn stands
//! over the box as the card it is in the thread (`workflow::card`).

use super::*;
use crate::fold::{Item, Kind, Subagent, Thread};

/// The reader asked to be taken to a step of the thread.
pub struct Jump(pub String);
impl EventEmitter<Jump> for Composer {}

pub fn agent(item: &Item) -> Option<&Subagent> {
    if let Kind::Subagent(s) = &item.kind { Some(s) } else { None }
}

/// What an agent was sent to do, in one line.
pub fn errand(s: &Subagent) -> String {
    let step = s.workflow.as_ref().and_then(|w| w["title"].as_str().or(w["step"].as_str()).map(str::to_string));
    let task = crate::tools::first_line(&s.task);
    step.unwrap_or(if task.trim().is_empty() { s.name.clone() } else { task })
}

/// How long it has been at it, or how long it was.
pub fn spell(s: &Subagent) -> Option<i64> {
    s.duration_ms.or_else(|| s.running_since.filter(|_| s.state == "running").map(|at| platform::now_ms() - at))
}

/// The agents at work that no workflow owns: those have a line of their own.
pub fn agents_out(d: &Thread) -> Vec<&Item> {
    d.items.iter().filter(|i| agent(i).is_some_and(|s| s.state == "running" && s.workflow.is_none())).collect()
}

/// One workflow of this thread and the steps it has so far.
pub struct Run<'a> {
    pub id: String,
    pub name: String,
    pub steps: Vec<(&'a Item, &'a Subagent)>,
}

impl Run<'_> {
    pub fn running(&self) -> bool {
        self.steps.iter().any(|(_, s)| s.state == "running")
    }
}

pub fn runs(d: &Thread) -> Vec<Run<'_>> {
    let mut out: Vec<Run> = Vec::new();
    for item in &d.items {
        let Some(s) = agent(item) else { continue };
        let Some(w) = &s.workflow else { continue };
        let id = w["runId"].as_str().or(s.run_id.as_deref()).unwrap_or_default();
        match out.iter_mut().find(|r| r.id == id) {
            Some(run) => run.steps.push((item, s)),
            None => out.push(Run { id: id.into(), name: w["name"].as_str().unwrap_or("Workflow").into(), steps: vec![(item, s)] }),
        }
    }
    out
}

/// A workflow or an agent this thread sent out, at work or long back.
pub struct Sent {
    /// What to jump to: the row of a run, or the agent's own.
    pub to: String,
    pub flow: bool,
    pub name: String,
    /// "running", "paused", or how it ended.
    pub state: String,
    /// How many steps are done, and how many there are. Only a run says.
    pub steps: Option<(usize, usize)>,
    pub at: Option<i64>,
    pub took: Option<i64>,
}

impl Sent {
    pub fn out(&self) -> bool {
        matches!(self.state.as_str(), "running" | "paused")
    }

    /// What it is and how it stands, in one line.
    pub fn says(&self) -> String {
        let steps = self.steps.map(|(done, all)| format!("{done}/{all} steps"));
        let stands = match self.state.as_str() {
            "running" => "Running",
            "paused" => "Paused",
            "completed" => "Done",
            "failed" => "Failed",
            "cancelled" => "Cancelled",
            "budget_exceeded" => "Budget hit",
            _ => "Disconnected",
        };
        [Some(if self.flow { "Workflow" } else { "Agent" }.to_string()), Some(stands.into()), steps].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ")
    }
}

/// Where the server lists the runs of a thread.
pub fn runs_path(thread: &str) -> String {
    format!("/api/sessions/{}/workflows?limit=100", crate::net::encode(thread))
}

/// Everyone this thread ever sent out, the newest first. `known` is the server's list of its runs: only that
/// knows of one that rests between two steps, or that was stopped after its last.
pub fn sent(d: &Thread, known: Option<&serde_json::Value>) -> Vec<Sent> {
    let began = |i: &Item| i.started_at.or(i.at);
    let mut out: Vec<Sent> = Vec::new();
    let mut flows = runs(d);
    for item in d.items.iter().rev() {
        match &item.kind {
            Kind::Subagent(s) if s.workflow.is_none() => out.push(Sent { to: item.id.clone(), flow: false, name: errand(s), state: s.state.clone(), steps: None, at: began(item), took: spell(s) }),
            // A run stands where its first step does.
            Kind::Subagent(_) => {
                let Some(n) = flows.iter().position(|r| r.steps[0].0.id == item.id) else { continue };
                let run = flows.remove(n);
                let is = |state: &str| run.steps.iter().any(|(_, s)| s.state == state);
                let told = known.and_then(|k| k["runs"].as_array()?.iter().find(|r| r["id"] == *run.id)?["status"].as_str());
                let state = told.unwrap_or_else(|| {
                    if run.running() && (d.turn_active || d.background) { "running" } else if is("failed") { "failed" } else if is("cancelled") { "cancelled" } else if is("running") { "disconnected" } else { "completed" }
                });
                let all = run.steps.iter().filter_map(|(_, s)| s.workflow.as_ref()?["total"].as_u64()).max().unwrap_or(0) as usize;
                let done = run.steps.iter().filter(|(_, s)| s.state == "completed").count();
                let at = began(item);
                out.push(Sent { to: format!("flow-{}", run.id), flow: true, name: run.name, state: state.into(), steps: Some((done, all.max(run.steps.len()))), at, took: at.map(|at| platform::now_ms() - at) });
            }
            Kind::AsyncTask { name, state, .. } => {
                let at = began(item);
                out.push(Sent { to: item.id.clone(), flow: true, name: name.clone(), state: state.clone(), steps: None, at, took: at.map(|at| platform::now_ms() - at) });
            }
            _ => {}
        }
    }
    out
}

/// What is running while no turn is.
pub fn behind(d: &Thread) -> (ui::Glyph, String) {
    let (shells, flows, agents) = (d.shells.len(), runs(d).iter().filter(|r| r.running()).count(), agents_out(d).len());
    let tasks = d.items.iter().filter(|i| matches!(&i.kind, Kind::AsyncTask { state, .. } if state == "running")).count();
    let goal = d.goal.as_ref().is_some_and(|g| g.status == "active");
    let said: Vec<String> = [(flows + tasks, "workflow"), (agents, "agent"), (shells, "command")].iter().filter(|(n, _)| *n > 0).map(|(n, one)| ui::plural(*n, one)).collect();
    let glyph = if flows + tasks > 0 { i!("workflow") } else if agents > 0 { i!("users") } else if shells > 0 { i!("square-terminal") } else if goal { i!("target") } else { i!("activity") };
    let says = match said.as_slice() {
        [] if goal => "Working towards the goal".into(),
        [] => "Working in the background".into(),
        said => format!("{} running in the background", said.join(", ")),
    };
    (glyph, says)
}

/// How long something has gone on, in whole seconds.
pub fn clock(ms: i64) -> String {
    let s = (ms / 1000).max(0);
    if s < 60 { format!("{s}s") } else { ui::elapsed(s * 1000) }
}

impl Composer {
    fn dock_open(&self, id: &str) -> bool {
        self.docks.contains(id)
    }

    /// The line at the head of a dock. It opens what is under it.
    #[allow(clippy::too_many_arguments)]
    fn dock_line(&self, id: String, glyph: ui::Glyph, name: String, says: String, open: bool, c: &Colors, cx: &mut Context<Self>) -> Stateful<Div> {
        let own = id.clone();
        chips::press::stop(row().id(SharedString::from(format!("dock-{id}"))), c)
            .role(Role::Button)
            .aria_label(name.clone())
            .aria_expanded(open)
            .min_h(px(38.))
            .pl(px(12.))
            .pr(px(6.))
            .gap(px(8.))
            .cursor_pointer()
            .hover(|s| s.bg(c.hover))
            .text_size(px(13.))
            .child(icon(glyph, 15., c.muted_fg))
            .child(div().flex_shrink_0().max_w(relative(0.5)).font_weight(FontWeight::MEDIUM).child(ui::shimmer(SharedString::from(format!("dock-name-{id}")), name, c.foreground)))
            .child(div().flex_1().min_w_0().truncate().text_size(px(12.5)).text_color(c.muted_fg).child(says))
            .on_click(cx.listener(move |this, _, _, cx| {
                if !this.docks.remove(&own) {
                    this.docks.insert(own.clone());
                }
                cx.notify();
            }))
    }

    fn figure(text: String, c: &Colors) -> Div {
        div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(text)
    }

    /// One thing in an open dock: what it is, how it is, and the way to it.
    fn dock_row(id: String, mark: AnyElement, name: String, says: Option<String>, figure: Option<String>, goes: Option<String>, c: &Colors, cx: &mut Context<Self>) -> Stateful<Div> {
        row()
            .id(SharedString::from(format!("dock-row-{id}")))
            .min_h(px(36.))
            .mx(px(6.))
            .px(px(8.))
            .py(px(4.))
            .gap(px(9.))
            .rounded(px(10.))
            .text_size(px(13.))
            .child(row().justify_center().flex_shrink_0().size(px(16.)).child(mark))
            .child(col().flex_1().min_w_0().child(div().truncate().child(name)).children(says.filter(|s| !s.is_empty()).map(|s| div().truncate().font_family(crate::theme::MONO).text_size(px(11.5)).line_height(px(16.)).text_color(c.muted_fg).child(s))))
            .children(figure.map(|f| Self::figure(f, c)))
            .when_some(goes, |d, to| chips::press::stop(d, c).role(Role::Link).cursor_pointer().hover(|s| s.bg(c.hover)).on_click(cx.listener(move |_, _, _, cx| cx.emit(Jump(to.clone())))))
    }

    /// How a step or an agent is, as a mark.
    pub fn standing(id: &str, state: &str, c: &Colors) -> AnyElement {
        match state {
            "running" => ui::beat(SharedString::from(format!("runs-{id}")), 7., c.tint).into_any_element(),
            "completed" => icon(i!("check"), 13., c.success).into_any_element(),
            "failed" => icon(i!("x"), 13., c.destructive).into_any_element(),
            _ => div().id(SharedString::from(format!("stood-{id}"))).size(px(7.)).rounded_full().bg(c.muted_fg.opacity(0.6)).into_any_element(),
        }
    }

    /// The commands that go on besides the turn, behind one line.
    pub(super) fn shells(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let c = colors(cx);
        let live = self.live.clone();
        let (shells, can_kill) = {
            let d = &live.read(cx).data;
            (d.shells.clone(), d.can_kill_shell)
        };
        if shells.is_empty() {
            return None;
        }
        let open = self.dock_open("shells");
        let one = |s: &crate::wire::BackgroundShell| s.description.clone().filter(|d| !d.is_empty()).unwrap_or(s.command.clone());
        let last = |s: &crate::wire::BackgroundShell| s.tail.as_deref().map(crate::tools::strip_ansi).and_then(|t| t.lines().rev().find(|l| !l.trim().is_empty()).map(|l| l.trim().to_string()));
        let name = if let [only] = shells.as_slice() { one(only) } else { format!("{} background commands", shells.len()) };
        let mut newest: Vec<_> = shells.iter().collect();
        newest.sort_by_key(|s| std::cmp::Reverse(s.started_at));
        let says = newest.iter().find_map(|s| last(s)).unwrap_or_default();
        let since = shells.iter().map(|s| s.started_at).min().unwrap_or_default();
        let line = self
            .dock_line("shells".into(), i!("square-terminal"), name, says, open, &c, cx)
            .child(Self::figure(clock(platform::now_ms() - since), &c))
            .child(div().mx(px(5.)).child(icon(if open { i!("chevron-down") } else { i!("chevron-up") }, 14., c.muted_fg)));
        let lines: Vec<_> = shells
            .iter()
            .map(|s| {
                let (id, live) = (s.id.clone(), live.clone());
                Self::dock_row(s.id.clone(), Self::standing(&s.id, "running", &c), one(s), Some(last(s).unwrap_or(s.command.clone())), Some(clock(platform::now_ms() - s.started_at)), s.tool_call_id.clone(), &c, cx).when(can_kill, |d| {
                    d.child(key(SharedString::from(format!("kill-{id}")), i!("square"), "Stop this command").dim(Dim::Xs).on_click(move |_, _, cx| live.update(cx, |live, cx| live.act("kill_shell", json!({"jobId": id}), "Couldn't stop the background command", cx))))
                })
            })
            .collect();
        let rows = ui::fold("shell-rows", open, window, cx, |_, _| col().pb(px(6.)).children(lines).into_any_element());
        let rows = rows.map(|r| div().id("shell-list").max_h(px(300.)).overflow_y_scroll().child(r));
        Some(col().rounded(px(16.)).bg(c.popover).border_1().border_color(c.rim).overflow_hidden().shadow(shadow_card(&c)).child(line).children(rows).into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn out(id: &str, state: &str, workflow: Option<serde_json::Value>) -> Item {
        let s = Subagent { name: id.into(), task: format!("Do {id}\nin full"), state: state.into(), workflow, ..Default::default() };
        Item::new(id.to_string(), Kind::Subagent(crate::fold::Held::new(s)))
    }

    #[test]
    fn agents_and_workflow_steps_are_told_apart() {
        let step = |id: &str, state: &str| out(id, state, Some(json!({"runId": "r", "name": "Release", "step": id})));
        let mut d = Thread::default();
        d.items = vec![out("a", "running", None), out("b", "completed", None), step("lint", "completed"), step("tests", "running")];
        assert_eq!(agents_out(&d).iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), ["a"]);
        let runs = runs(&d);
        assert_eq!((runs.len(), runs[0].steps.len(), runs[0].running()), (1, 2, true));
        assert_eq!(errand(agent(&d.items[0]).unwrap()), "Do a \u{2026}");
        assert_eq!(errand(agent(&d.items[2]).unwrap()), "lint");
        assert_eq!(behind(&d).1, "1 workflow, 1 agent running in the background");
    }

    #[test]
    fn what_was_sent_out_is_kept_after_it_is_back() {
        let step = |id: &str, run: &str, state: &str| out(id, state, Some(json!({"runId": run, "name": run, "step": id, "total": 3})));
        let mut d = Thread::default();
        d.items = vec![step("lint", "old", "completed"), out("a", "failed", None), step("tests", "new", "completed"), step("docs", "old", "completed")];
        let read = |d: &Thread, known: Option<&serde_json::Value>| sent(d, known).into_iter().map(|s| (s.to.clone(), s.out(), s.says())).collect::<Vec<_>>();
        assert_eq!(
            read(&d, None),
            [
                ("flow-new".to_string(), false, "Workflow \u{b7} Done \u{b7} 1/3 steps".to_string()),
                ("a".into(), false, "Agent \u{b7} Failed".into()),
                ("flow-old".into(), false, "Workflow \u{b7} Done \u{b7} 2/3 steps".into()),
            ]
        );
        // Between two steps nothing in the thread runs, and the server still knows that the run does.
        let known = json!({"runs": [{"id": "new", "status": "running"}, {"id": "old", "status": "cancelled"}]});
        let all = read(&d, Some(&known));
        assert!(all[0].1 && all[2].2.contains("Cancelled"), "{all:?}");
    }
}
