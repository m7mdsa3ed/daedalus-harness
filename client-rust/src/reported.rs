//! Work that outlived the call that sent it out, reporting back. Its head is a dark band with the work itself
//! drawn on it: every step of a workflow, or every call an agent made, where it stood in time. Under that is
//! what it came back with, as plain words on the page. From here one gets to its thread or to its card.

use crate::{
    dock, fold::{Item, Thread, subagent_item_id}, i, prefs,
    route::Route,
    store::store,
    theme::{Colors, MONO, colors, mix, px},
    thread::ThreadView,
    tools::{self, Notice},
    transcript::prose,
    ui::{self, Dim, Look, button, col, row, time},
    workflow::{self, Kids, Standing},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;

/// How many steps or fields there are before the rest waits to be asked for.
const FEW: usize = 6;
/// How tall an answer is until all of it is asked for.
const PEEK: f32 = 132.;
/// How many things done at once are drawn over each other, and how many marks there are at most.
const LANES: usize = 4;
const MARKS: usize = 160;

/// An answer that is data, as what it holds by name. The steps of a run have lines of their own.
fn fields(result: &str) -> Option<Vec<(String, String)>> {
    let Ok(Value::Object(all)) = serde_json::from_str::<Value>(result.trim()) else { return None };
    let says = |v: &Value| match v {
        Value::String(s) => s.trim().to_string(),
        Value::Null => "\u{2014}".into(),
        Value::Array(all) if all.iter().all(|v| !v.is_object() && !v.is_array()) => all.iter().map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_string)).collect::<Vec<_>>().join(", "),
        other => other.to_string(),
    };
    Some(all.iter().filter(|(name, _)| *name != "steps").map(|(name, v)| (tools::capital(&tools::words(name)), says(v))).collect())
}

/// One thing that was done, on the clock of the work it was part of.
#[derive(Clone, Debug, PartialEq)]
struct Mark {
    name: String,
    from: i64,
    to: i64,
    failed: bool,
}

/// Every call made under an item, those of its own workers with them.
fn made(d: &Thread, kids: &Kids, id: &str, out: &mut Vec<Mark>) {
    for item in kids.get(id).into_iter().flatten().filter_map(|n| d.items.get(*n)) {
        if let Some((tool, from)) = item.tool().zip(item.started_at) {
            out.push(Mark { name: tools::heading(tool).title, from, to: item.ended_at.unwrap_or(from).max(from), failed: tool.failed() });
        }
        made(d, kids, &item.id, out);
    }
}

/// The line each mark is drawn on: the first one that is free when it begins.
fn lanes(marks: &[Mark]) -> Vec<usize> {
    let mut free: Vec<i64> = Vec::new();
    marks
        .iter()
        .map(|mark| {
            let at = free.iter().position(|end| *end <= mark.from).unwrap_or(free.len());
            if at == free.len() { free.push(mark.to) } else { free[at] = mark.to }
            at.min(LANES - 1)
        })
        .collect()
}

/// The work as it went, from its start to its end.
fn drawn(id: &str, marks: &[Mark], on: Hsla, wrong: Hsla) -> Option<Div> {
    let from = marks.iter().map(|m| m.from).min()?;
    let whole = (marks.iter().map(|m| m.to).max()? - from).max(1) as f32;
    let lanes = lanes(marks);
    const TALL: f32 = 7.;
    const APART: f32 = 4.;
    let rows = lanes.iter().max().map_or(1, |n| n + 1);
    let lines = (0..rows).map(|n| div().absolute().left_0().right_0().top(px(n as f32 * (TALL + APART) + TALL / 2. - 0.5)).h(px(1.)).bg(on.opacity(0.16)));
    let bars = marks.iter().zip(&lanes).enumerate().map(|(n, (mark, lane))| {
        let (at, long) = ((mark.from - from) as f32 / whole, (mark.to - mark.from) as f32 / whole);
        let took = Some(mark.to - mark.from).filter(|ms| *ms >= 1_000).map(ui::elapsed);
        div()
            .id(SharedString::from(format!("{id}-mark-{n}")))
            .absolute()
            .top(px(*lane as f32 * (TALL + APART)))
            .left(relative(at.min(0.995)))
            .w(relative(long))
            .min_w(px(2.))
            .h(px(TALL))
            // Two that follow each other at once are still two.
            .border_r_1()
            .border_color(transparent_black())
            .child(div().size_full().bg(if mark.failed { wrong } else { on }))
            .tooltip(ui::tip_of([Some(mark.name.clone()), took].into_iter().flatten().collect::<Vec<_>>().join(", ")))
    });
    Some(div().relative().w_full().h(px(rows as f32 * (TALL + APART) - APART)).children(lines).children(bars))
}

/// What a call sent out: the kind of it, and the shape of a workflow as a bead for each step, those of a phase
/// close together and a thread from one phase to the next.
pub fn sent_as(kind: &'static str, shape: &[usize], active: bool, c: &Colors) -> Div {
    let ink = if active { c.foreground.opacity(0.7) } else { c.muted_fg };
    let mut beads: Vec<Div> = Vec::new();
    for steps in shape.iter().take(8) {
        if !beads.is_empty() {
            beads.push(div().w(px(8.)).h(px(1.)).bg(ink.opacity(0.4)));
        }
        beads.push(row().gap(px(2.)).children((0..(*steps).clamp(1, 5)).map(|_| div().size(px(5.)).rounded_full().bg(ink))));
    }
    row()
        .flex_shrink_0()
        .h(px(20.))
        .px(px(7.))
        .gap(px(7.))
        .rounded(px(6.))
        .border_1()
        .border_color(c.foreground.opacity(0.12))
        .text_size(px(11.5))
        .line_height(px(16.))
        .text_color(c.muted_fg)
        .child(kind)
        .when(!beads.is_empty(), |d| d.child(row().gap(px(3.)).children(beads)))
}

impl ThreadView {
    pub fn reported(&mut self, item: &Item, n: Notice, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let (name, flow) = n.name();
        let part = |what: &str| SharedString::from(format!("{}-{what}", item.id));
        let failed = matches!(n.status.as_str(), "failed" | "budget_exceeded");
        let word = match n.status.as_str() {
            "failed" => "failed",
            "budget_exceeded" => "ran out of budget",
            "cancelled" | "stopped" => "was stopped",
            _ if !n.failures.is_empty() => "finished with failures",
            _ => "finished",
        };
        // What the thread itself knows of it: the steps of a run, or the one agent and its brief.
        let (steps, mut marks, to, brief, model) = {
            let d = &self.live.read(cx).data;
            let rows: Vec<usize> = d.items.iter().enumerate().filter(|(_, i)| !n.id.is_empty() && workflow::run_id(i) == Some(n.id.as_str())).map(|(at, _)| at).collect();
            let run = workflow::read(d, &self.kids, &rows);
            let own = n.thread.as_deref().map(subagent_item_id);
            let agent = own.as_ref().and_then(|id| d.items.iter().find(|i| i.id == *id)).and_then(crate::composer::activity::agent);
            let mut marks: Vec<Mark> = Vec::new();
            let mut steps: Vec<(String, Standing, Option<String>, Option<i64>)> = Vec::new();
            for step in run.iter().flat_map(|r| r.steps()).filter(|s| s.started) {
                steps.push((step.name.clone(), step.standing, step.result.clone(), step.took()));
                marks.extend(step.span().map(|(from, to)| Mark { name: step.name.clone(), from, to, failed: step.standing == Standing::Failed }));
            }
            if let Some(own) = own.as_ref().filter(|_| rows.is_empty()) {
                made(d, &self.kids, own, &mut marks);
            }
            let to = if rows.is_empty() { own.filter(|_| agent.is_some()) } else { Some(format!("flow-{}", n.id)) };
            (steps, marks, to, agent.map(|s| tools::first_line(&s.task).replace('`', "")).filter(|t| !t.is_empty()), agent.and_then(|s| s.model.clone()))
        };
        marks.sort_by_key(|m| m.from);
        marks.truncate(MARKS);
        let open = self.is_open(&item.id, false);
        let kind = if flow { "Workflow" } else if n.thread.is_some() { "Subagent" } else { "Background task" };
        // Ink on a light page, and a step up from a dark one, where white would shout.
        let (ground, on) = if c.dark { (mix(c.foreground, 13., c.background), c.foreground) } else { (c.foreground, c.background) };
        let quiet = on.opacity(0.62);
        let wrong = if c.dark { c.destructive } else { mix(c.destructive, 72., c.background) };
        let facts = [n.agents.map(|k| ui::plural(k as usize, "agent")), n.calls.map(|k| ui::plural(k as usize, "tool call")), n.tokens.filter(|k| *k > 0).map(|k| format!("{} tokens", ui::tokens(k))), model];
        let facts = facts.into_iter().flatten().collect::<Vec<_>>().join(", ");
        let clock = item.at.filter(|_| prefs::get(cx).show_timestamps).map(time::short_clock);
        let band = col()
            .w_full()
            .min_w_0()
            .px(px(16.))
            .pt(px(13.))
            .pb(px(12.))
            .gap(px(11.))
            .bg(ground)
            .text_color(on)
            .child(
                row()
                    .w_full()
                    .min_w_0()
                    .gap(px(16.))
                    .text_size(px(15.))
                    .line_height(px(20.))
                    .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(name))
                    .children(n.duration_ms.map(|ms| div().flex_shrink_0().child(ui::elapsed(ms)))),
            )
            .children(drawn(&item.id, &marks, on, wrong))
            .child(
                row()
                    .w_full()
                    .min_w_0()
                    .gap(px(12.))
                    .text_size(px(12.))
                    .line_height(px(16.))
                    .text_color(quiet)
                    .child(div().flex_shrink_0().when(failed || !n.failures.is_empty(), |d| d.text_color(wrong)).child(format!("{kind} {word}")))
                    .child(div().flex_1().min_w_0().truncate().child(facts))
                    .children(clock.map(|at| div().flex_shrink_0().child(at))),
            );
        let line = || row().w_full().min_w_0().min_h(px(26.)).gap(px(16.)).text_size(px(13.));
        let lines: Vec<Div> = steps
            .iter()
            .take(if open { usize::MAX } else { FEW })
            .map(|(name, standing, result, took)| {
                line()
                    .child(div().flex_shrink_0().w(relative(0.34)).truncate().when(*standing == Standing::Failed, |d| d.text_color(c.destructive)).child(name.clone()))
                    .child(div().flex_1().min_w_0().truncate().text_color(c.muted_fg).children(result.as_ref().map(|r| tools::clip(r, 200))))
                    .children(took.filter(|ms| *ms >= 1_000).map(|ms| div().flex_shrink_0().text_color(c.muted_fg).child(ui::elapsed(ms))))
            })
            .collect();
        // Every stage of a run usually fails for one reason, so each reason is said once.
        let mut why: Vec<(String, Vec<String>)> = Vec::new();
        for (who, reason) in &n.failures {
            match why.iter_mut().find(|(r, _)| r == reason) {
                Some((_, all)) => all.push(who.clone()),
                None => why.push((reason.clone(), vec![who.clone()])),
            }
        }
        // A run that failed as a whole says why only in its summary.
        let whole = n.summary.split_once(": ").map(|(_, why)| why.to_string()).filter(|_| n.status == "failed" && why.is_empty());
        let why: Vec<Div> = why.into_iter().map(|(reason, who)| format!("{}: {reason}", who.join(", "))).chain(whole).map(|text| div().w_full().text_size(px(13.5)).line_height(px(20.)).text_color(c.destructive).when(gpui_kit::reads_rtl(&text), |d| d.text_right()).child(text)).collect();
        let mut more = steps.len() > FEW;
        let answer = n.result.as_ref().and_then(|text| {
            if let Some(all) = fields(text) {
                more |= all.len() > FEW || all.iter().any(|(_, says)| says.chars().count() > 90);
                let rows: Vec<Div> = all
                    .into_iter()
                    .take(if open { usize::MAX } else { FEW })
                    .map(|(name, says)| line().items_start().py(px(3.)).child(div().flex_shrink_0().w(relative(0.34)).truncate().text_color(c.muted_fg).child(name)).child(div().flex_1().min_w_0().when(!open, |d| d.truncate()).child(says)))
                    .collect();
                return (!rows.is_empty()).then(|| col().w_full().children(rows).into_any_element());
            }
            let long = text.lines().count() > 4 || text.chars().count() > 320;
            more |= long;
            // A command's output keeps its lines; an answer is written to be read.
            let log = text.trim_start().starts_with('[') || (text.lines().count() > 3 && !text.contains("\n\n"));
            let words = if log { div().font_family(MONO).text_size(px(12.)).line_height(px(18.)).child(text.clone()).into_any_element() } else { prose(part("result"), text.clone(), false, cx).text_size(px(14.5)).line_height(px(23.)).into_any_element() };
            Some(if open && long { ui::scroller(part("all"), words).tall(420.).into_any_element() } else { div().w_full().overflow_hidden().when(long, |d| d.max_h(px(PEEK))).child(words).into_any_element() })
        });
        // The answer is what one came for. A hairline is all that sets it off from the steps.
        let parted = !lines.is_empty();
        let answer = answer.map(|words| div().w_full().min_w_0().when(parted, |d| d.pt(px(12.)).border_t_1().border_color(c.border)).child(words));
        let flip = item.id.clone();
        let thread = n.thread.clone().filter(|id| store(cx).read(cx).session(id).is_some());
        let keys: Vec<ui::Button> = [
            more.then(|| button(part("show"), if open { "Show less" } else { "Show all" }).on_click(cx.listener(move |this, _, _, cx| {
                this.open.insert(flip.clone(), !open);
                this.moves(&flip, cx);
                cx.notify();
            }))),
            to.map(|to| button(part("card"), if flow { "Go to steps" } else { "Go to its work" }).on_click(cx.listener(move |this, _, _, cx| this.jump(&to, cx)))),
            thread.map(|id| button(part("open"), "Open thread").glyph(i!("arrow-up-right")).on_click(move |e, window, cx| dock::go(Route::Thread(id.clone()), e, window, cx))),
        ]
        .into_iter()
        .flatten()
        .map(|key| key.look(Look::Ghost).dim(Dim::Xs))
        .collect();
        let keys = (!keys.is_empty()).then(|| row().w_full().flex_wrap().ml(px(-8.)).gap(px(2.)).children(keys));
        let bare = brief.is_none() && why.is_empty() && lines.is_empty() && answer.is_none() && keys.is_none();
        let body = col()
            .w_full()
            .min_w_0()
            .px(px(16.))
            .pt(px(13.))
            .pb(px(8.))
            .gap(px(10.))
            .children(brief.map(|text| div().w_full().truncate().text_size(px(13.)).text_color(c.muted_fg).child(text)))
            .children(why)
            .when(parted, |d| d.child(col().w_full().min_w_0().children(lines)))
            .children(answer)
            .children(keys);
        // What is in a round box is cut off square, so the band is round by itself.
        let band = if bare { band.rounded(px(10.)) } else { band.rounded_t(px(10.)) };
        let card = col().debug_selector(|| format!("reported-{}", item.id)).w_full().min_w_0().rounded(px(10.)).bg(c.well).child(band).when(!bare, |d| d.child(body));
        self.walk.seated(div().relative().w_full().min_w_0().child(card), &item.id, window, &c).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn what_was_done_at_once_is_drawn_on_lines_of_its_own() {
        let mark = |from, to| Mark { name: String::new(), from, to, failed: false };
        assert_eq!(lanes(&[mark(0, 5), mark(5, 20), mark(5, 9), mark(9, 12), mark(21, 22)]), [0, 0, 1, 1, 0]);
        // More than there are lines share the last.
        assert_eq!(lanes(&(0..6).map(|n| mark(n, 100)).collect::<Vec<_>>()), [0, 1, 2, 3, 3, 3]);
        assert!(drawn("x", &[], Hsla::default(), Hsla::default()).is_none());
    }

    #[test]
    fn data_is_read_by_its_names() {
        let all = fields(r#"{"choice": "Run it", "results": ["a done", "b done"], "extra": null, "steps": {"x": "y"}}"#).unwrap();
        let says = |name: &str| all.iter().find(|(n, _)| n == name).map(|(_, s)| s.as_str());
        assert_eq!((says("Choice"), says("Results"), says("Extra"), says("Steps")), (Some("Run it"), Some("a done, b done"), Some("\u{2014}"), None));
        assert_eq!(fields("plain words"), None);
    }
}
