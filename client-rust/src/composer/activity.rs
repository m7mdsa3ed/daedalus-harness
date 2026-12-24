//! What goes on beside the turn, on the box's top edge: the workflows that are running and the
//! commands left running in the background. The agents that are out are a count among its readings.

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

pub(super) fn clock(ms: i64) -> String {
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
        row()
            .id(SharedString::from(format!("dock-{id}")))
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
            .when_some(goes, |d, to| d.cursor_pointer().hover(|s| s.bg(c.hover)).on_click(cx.listener(move |_, _, _, cx| cx.emit(Jump(to.clone())))))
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

    /// Everything that goes on besides the turn, one dock each.
    pub(super) fn docks(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let c = colors(cx);
        let live = self.live.clone();
        let mut out = Vec::new();
        struct Flow {
            id: String,
            name: String,
            now: String,
            done: usize,
            steps: Vec<(String, String, String, Option<i64>)>,
        }
        let (flows, shells, can_kill) = {
            let d = &live.read(cx).data;
            let flows: Vec<Flow> = runs(d)
                .into_iter()
                .filter(Run::running)
                .map(|r| Flow {
                    now: r.steps.iter().filter(|(_, s)| s.state == "running").map(|(_, s)| errand(s)).collect::<Vec<_>>().join(", "),
                    done: r.steps.iter().filter(|(_, s)| s.state == "completed").count(),
                    steps: r.steps.iter().map(|(i, s)| (i.id.clone(), errand(s), s.state.clone(), spell(s))).collect(),
                    id: r.id,
                    name: r.name,
                })
                .collect();
            (flows, d.shells.clone(), d.can_kill_shell)
        };
        let panel = |line: Stateful<Div>, more: Option<AnyElement>| col().rounded(px(16.)).bg(c.popover).border_1().border_color(c.rim).overflow_hidden().shadow(shadow_card(&c)).child(line).children(more).into_any_element();
        for flow in flows {
            let id = format!("run-{}", flow.id);
            let open = self.dock_open(&id);
            let path = format!("/api/sessions/{}/workflows/{}", self.id, crate::net::encode(&flow.id));
            // What it waits for is only in the run itself.
            let gates: Vec<serde_json::Value> = crate::pages::fetch(&path, cx).and_then(|v| v["gates"].as_array().cloned()).unwrap_or_default().into_iter().filter(|g| g["status"] == "waiting" && g["kind"] == "approval").collect();
            let stop = path.clone();
            let line = self
                .dock_line(id.clone(), i!("workflow"), flow.name, flow.now, open, &c, cx)
                .child(Self::figure(format!("{} of {}", flow.done, flow.steps.len()), &c))
                .child(key(SharedString::from(format!("{id}-stop")), i!("square"), "Stop the workflow").dim(Dim::Xs).on_click(move |_, window, cx| {
                    let path = format!("{stop}/cancel");
                    crate::sidebar::confirm("Stop this workflow?", "The steps that are running are interrupted, and the ones that have not started never do.", "Stop", window, cx, move |_, cx| {
                        store(cx).update(cx, |s, cx| s.write("POST", &path, Some(json!({})), &["/api/sessions/"], "Couldn't stop the workflow", cx))
                    })
                }))
                .child(icon(if open { i!("chevron-down") } else { i!("chevron-up") }, 14., c.muted_fg));
            let asks: Vec<Div> = gates
                .iter()
                .map(|g| {
                    let options: Vec<String> = g["options"].as_array().into_iter().flatten().filter_map(|o| o.as_str().map(str::to_string)).collect();
                    let gate = g["key"].as_str().unwrap_or_default().to_string();
                    row().mx(px(8.)).mb(px(8.)).px(px(10.)).py(px(8.)).gap(px(8.)).flex_wrap().rounded(px(10.)).bg(c.warning.opacity(0.1)).text_size(px(13.)).child(icon(i!("circle-question-mark"), 14., c.warning)).child(div().flex_1().min_w(px(140.)).child(g["text"].as_str().unwrap_or("A step waits for your word").to_string())).children(options.into_iter().enumerate().map(|(n, choice)| {
                        let (path, gate) = (format!("{path}/approve"), gate.clone());
                        ui::button(SharedString::from(format!("{gate}-{n}")), choice.clone()).look(if n == 0 { Look::Primary } else { Look::Outline }).dim(Dim::Xs).on_click(move |_, _, cx| store(cx).update(cx, |s, cx| s.write("POST", &path, Some(json!({"gateKey": gate, "choice": choice})), &["/api/sessions/"], "Couldn't answer", cx)))
                    }))
                })
                .collect();
            let steps: Vec<_> = if open { flow.steps } else { Vec::new() }.into_iter().map(|(item, name, state, spent)| Self::dock_row(item.clone(), Self::standing(&item, &state, &c), name, None, spent.map(clock), Some(item), &c, cx)).collect();
            let rows = ui::fold(SharedString::from(format!("{id}-steps")), open, window, cx, |_, _| col().pb(px(6.)).children(steps).into_any_element());
            let rows = rows.map(|r| div().id(SharedString::from(format!("{id}-list"))).max_h(px(300.)).overflow_y_scroll().child(r).into_any_element());
            out.push(panel(line, Some(col().children(rows).children(asks).into_any_element())));
        }
        if !shells.is_empty() {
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
            let lines: Vec<_> = shells.iter().map(|s| {
                        let (id, live) = (s.id.clone(), live.clone());
                        Self::dock_row(s.id.clone(), Self::standing(&s.id, "running", &c), one(s), Some(last(s).unwrap_or(s.command.clone())), Some(clock(platform::now_ms() - s.started_at)), s.tool_call_id.clone(), &c, cx).when(can_kill, |d| {
                            d.child(key(SharedString::from(format!("kill-{id}")), i!("square"), "Stop this command").dim(Dim::Xs).on_click(move |_, _, cx| live.update(cx, |live, cx| live.act("kill_shell", json!({"jobId": id}), "Couldn't stop the background command", cx))))
                        })
                    }).collect();
            let rows = ui::fold("shell-rows", open, window, cx, |_, _| col().pb(px(6.)).children(lines).into_any_element());
            let rows = rows.map(|r| div().id("shell-list").max_h(px(300.)).overflow_y_scroll().child(r).into_any_element());
            out.push(panel(line, rows));
        }
        out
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
}
