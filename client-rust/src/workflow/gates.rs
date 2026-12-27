//! What only a run's own page on the server knows: what it waits for and what it was answered, what it may
//! spend, and what it keeps besides its steps. A port of gate-panel.tsx, budget-meters.tsx and
//! run-state-panel.tsx in client/src/components/workflow.

use super::{Run, Standing, card::Reach, list};
use crate::{
    float,
    fold::text,
    i,
    panes::{code_pane, part},
    platform::now_ms,
    theme::{Colors, MONO, colors, px},
    thread::ThreadView,
    tools,
    ui::{self, Dim, Glyph, Look, button, col, icon, row, time},
};
use gpui_kit::{component::input::InputState, prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{cell::Cell, rc::Rc};

/// How many of the last lines of a log are drawn: each of them is laid out again with the page.
const LINES: usize = 400;

/// How long it is until then, as a clock that runs down.
pub(super) fn remaining(ms: i64) -> String {
    let s = (ms.max(0) + 999) / 1_000;
    let (h, m, s) = (s / 3_600, s % 3_600 / 60, s % 60);
    if h > 0 { format!("{h}:{m:02}:{s:02}") } else { format!("{m}:{s:02}") }
}

/// A time of today, or a day and its time.
fn moment(at: i64) -> String {
    if time::day(at) == time::day(now_ms()) { time::clock(at) } else { time::stamp(at) }
}

pub(super) fn waits(gate: &Value) -> bool {
    gate["status"] == "waiting"
}

pub(super) fn title(gate: &Value) -> String {
    let named = |otherwise: &str| text(&gate["text"]).unwrap_or_else(|| otherwise.into());
    let signal = gate["signal"].as_str().unwrap_or_default();
    match (gate["kind"].as_str().unwrap_or_default(), waits(gate)) {
        ("timer", true) => gate["fireAt"].as_i64().map_or_else(|| named("Timer"), |at| format!("Sleeping until {}", moment(at))),
        ("timer", false) => named("Timer"),
        ("signal", true) => format!("Waiting for signal \u{201c}{signal}\u{201d}"),
        ("signal", false) => format!("Signal \u{201c}{signal}\u{201d}"),
        _ => named("Approval"),
    }
}

/// The mark of a gate, and how the run stands while it waits there.
pub(super) fn face(gate: &Value) -> (Glyph, Standing) {
    match gate["kind"].as_str().unwrap_or_default() {
        "approval" => (i!("shield-question-mark"), Standing::Approval),
        "timer" => (i!("moon"), Standing::Sleeping),
        _ => (i!("bell-ring"), Standing::Signal),
    }
}

/// What became of a gate that waits no more.
pub(super) fn outcome(gate: &Value) -> String {
    match gate["kind"].as_str().unwrap_or_default() {
        _ if gate["status"] == "timed_out" => "timed out".into(),
        "approval" => text(&gate["choice"]).map_or_else(|| "answered".into(), |choice| format!("chose {choice}")),
        "timer" => "fired".into(),
        _ => "received".into(),
    }
}

fn number(value: &Value) -> f64 {
    value.as_f64().unwrap_or(0.)
}

fn dollars(n: f64) -> String {
    if n < 10. { format!("${n:.2}") } else { format!("${n:.1}") }
}

/// What the run may use, one for each that was set: its name, what is used of how much, and the same in words.
fn limits(run: &Run) -> Vec<(&'static str, f64, f64, String)> {
    let Some(page) = run.page() else { return Vec::new() };
    let (most, used) = (&page["budgets"], &page["usage"]);
    let count = |n: f64| ui::tokens(n as i64);
    // The server leaves out the time that a run was held and this cannot, so it is only about.
    let spent = (page["endedAt"].as_i64().unwrap_or_else(now_ms) - page["createdAt"].as_i64().unwrap_or_else(now_ms)).max(0);
    let clock = |s: f64| crate::composer::activity::clock((s * 1_000.) as i64);
    let all: [(&str, &str, f64, &dyn Fn(f64) -> String, &str); 4] = [
        ("Tokens", "tokens", number(&used["tokens"]), &count, ""),
        ("Cost", "costUsd", number(&used["costUsd"]), &dollars, ""),
        ("Agents", "agents", number(&used["agents"]), &|n: f64| (n as i64).to_string(), ""),
        ("Wall time", "wallSec", spent as f64 / 1_000., &clock, "~"),
    ];
    all.into_iter().filter_map(|(name, key, used, says, about)| most[key].as_f64().map(|most| (name, used, most, format!("{about}{} / {}", says(used), says(most))))).collect()
}

/// How near the run is to what it may spend. Once it is over that is only news when it is what ended it.
pub(super) fn budgets(run: &Run, room: f32, c: &Colors, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let hit = run.status() == "budget_exceeded";
    if !run.going && !hit {
        return None;
    }
    // How many agents there are the steps show already, and little of a limit used is no news either.
    let limits: Vec<_> = limits(run).into_iter().filter(|(name, used, most, _)| hit || *name != "Agents" && *used >= most * 0.8).collect();
    if limits.is_empty() {
        return None;
    }
    let across = if room >= 400. && limits.len() > 1 { 2 } else { 1 };
    let meters: Vec<Div> = limits
        .into_iter()
        .map(|(name, used, most, says)| {
            let part = if most > 0. { (used / most) as f32 } else { 0. };
            // All of it may be spent and nothing be wrong: a run of four agents that may start four.
            let tone = if hit && part >= 1. { c.destructive } else if part >= 0.8 { c.warning } else { c.tint };
            let bar = ui::meter(SharedString::from(format!("{}-{name}", run.id)), part, tone, c, window, cx);
            col().w_full().min_w_0().gap(px(4.)).child(row().justify_between().gap(px(8.)).text_size(px(12.)).child(div().font_weight(FontWeight::MEDIUM).child(name)).child(div().text_color(c.muted_fg).child(says))).child(bar)
        })
        .collect();
    Some(div().w_full().grid().grid_cols(across).gap_x(px(16.)).gap_y(px(8.)).children(meters).into_any_element())
}

/// How many things it waited for before that are no cards in a stage: an older server does not say when.
pub(super) fn over(run: &Run) -> Option<usize> {
    run.page().map(|page| list(page, "gates").iter().filter(|g| !waits(g) && g["at"].is_null()).count()).filter(|n| *n > 0)
}

/// What each of those was, and what came of it.
pub(super) fn resolved(run: &Run, c: &Colors) -> AnyElement {
    let gates = run.page().map(|page| list(page, "gates")).unwrap_or_default();
    let line = |g: &Value| row().gap(px(8.)).text_size(px(12.)).line_height(px(20.)).text_color(c.muted_fg).child(div().flex_1().min_w_0().truncate().child(title(g))).child(div().flex_shrink_0().child(outcome(g)));
    col().w_full().rounded(px(9.)).bg(c.muted).px(px(12.)).py(px(8.)).children(gates.iter().filter(|g| !waits(g)).map(line)).into_any_element()
}

/// Whether the run keeps anything besides its steps.
pub(super) fn keeps(run: &Run) -> bool {
    run.page().is_some_and(|page| page["state"].as_object().is_some_and(|s| !s.is_empty()) || !list(page, "artifacts").is_empty())
}

/// How many lines it has logged, when it has.
pub(super) fn said(run: &Run) -> Option<usize> {
    run.page().map(|page| list(page, "logs").len()).filter(|n| *n > 0)
}

/// What its script wrote down, and the files it saved.
pub(super) fn kept(run: &Run, c: &Colors) -> AnyElement {
    let Some(page) = run.page() else { return Empty.into_any_element() };
    let state = page["state"].as_object().filter(|s| !s.is_empty()).map(|_| part("State", c.muted_fg, code_pane(SharedString::from(format!("{}-state", run.id)), tools::pretty(&page["state"]), c)));
    let files = list(page, "artifacts");
    let files = (!files.is_empty()).then(|| {
        let rows = files.iter().enumerate().map(|(n, file)| {
            let name = file["name"].as_str().unwrap_or_default().to_string();
            row()
                .w_full()
                .px(px(12.))
                .py(px(7.))
                .gap(px(8.))
                .when(n > 0, |d| d.border_t_1().border_color(c.border))
                .child(icon(i!("file"), 14., c.muted_fg))
                .child(
                    col()
                        .flex_1()
                        .min_w_0()
                        .child(div().truncate().text_size(px(13.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(name))
                        .child(div().truncate().text_size(px(12.)).line_height(px(18.)).text_color(c.muted_fg).child(file["relPath"].as_str().unwrap_or_default().to_string())),
                )
                .child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(ui::bytes(file["bytes"].as_u64().unwrap_or(0))))
        });
        part("Artifacts", c.muted_fg, col().w_full().rounded(px(9.)).bg(c.muted).overflow_hidden().children(rows))
    });
    col().w_full().gap(px(12.)).children(state).children(files).into_any_element()
}

/// What its script said while it ran, the newest last.
pub(super) fn logs(run: &Run, c: &Colors) -> AnyElement {
    let lines = run.page().map(|page| list(page, "logs")).unwrap_or_default();
    let past = lines.len().saturating_sub(LINES);
    let line = |(n, said): (usize, &Value)| {
        div()
            .flex()
            .items_start()
            .gap(px(8.))
            .child(div().flex_shrink_0().w(px(28.)).text_right().text_color(c.muted_fg.opacity(0.6)).child((past + n + 1).to_string()))
            .child(div().flex_1().min_w_0().child(said.as_str().unwrap_or_default().to_string()))
    };
    let earlier = (past > 0).then(|| div().pl(px(36.)).text_color(c.muted_fg).child(format!("{past} earlier lines are not shown")));
    let all = col().px(px(12.)).py(px(8.)).font_family(MONO).text_size(px(12.)).line_height(px(20.)).children(earlier).children(lines[past..].iter().enumerate().map(line));
    div().w_full().rounded(px(9.)).bg(c.muted).overflow_hidden().child(ui::scroller(SharedString::from(format!("{}-logs", run.id)), all).tall(320.).wraps(true)).into_any_element()
}

/// Send a waiting run what it waits for: the name it is known by, and what it says as JSON.
fn signal(view: WeakEntity<ThreadView>, reach: Reach, button: String, name: &str, window: &mut Window, cx: &mut App) {
    let field = |hint: &'static str, value: &str, window: &mut Window, cx: &mut App| {
        let value = value.to_string();
        cx.new(|cx| InputState::new(window, cx).placeholder(hint).default_value(value))
    };
    let (called, says) = (field("Name", name, window, cx), field("{\"ok\": true}", "", window, cx));
    let wrong = Rc::new(Cell::new(false));
    let submit: Rc<dyn Fn(&mut Window, &mut App)> = {
        let (called, says, wrong) = (called.clone(), says.clone(), wrong.clone());
        Rc::new(move |window, cx| {
            let (name, raw) = (called.read(cx).value().trim().to_string(), says.read(cx).value().trim().to_string());
            let value = if raw.is_empty() { Ok(Value::Null) } else { serde_json::from_str::<Value>(&raw) };
            wrong.set(value.is_err());
            match value {
                Ok(value) if !name.is_empty() => {
                    float::close(window, cx);
                    let _ = view.update(cx, |this, cx| this.run_tell(&reach, "signal", button.clone(), json!({"name": name, "value": value}), "Couldn't send the signal", cx));
                }
                _ => window.refresh(),
            }
        })
    };
    let (send, first) = (submit.clone(), says.clone());
    float::dialog(
        420.,
        Some(submit),
        move |_, cx| {
            let c = colors(cx);
            let send = send.clone();
            let field = |label: &'static str, input: &Entity<InputState>| col().w_full().gap(px(5.)).child(div().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(label)).child(ui::Input::new(input));
            let hint = if wrong.get() { ("That is not valid JSON.", c.destructive) } else { ("JSON. Empty sends null.", c.muted_fg) };
            crate::sidebar::sheet(i!("send"), c.tint, "Send a signal", &c)
                .child(div().text_size(px(13.5)).line_height(px(20.)).text_color(c.muted_fg).child("Wakes the run that waits for this name. The value reaches it as JSON."))
                .child(field("Name", &called))
                .child(field("Value", &says).child(div().text_size(px(12.)).text_color(hint.1).child(hint.0)))
                .child(crate::sidebar::keys("Send", Look::Primary, move |window, cx| send(window, cx)))
                .into_any_element()
        },
        window,
        cx,
    );
    // The name is known already, so the caret is where there is something to write.
    first.update(cx, |input, cx| input.focus(window, cx));
}

impl ThreadView {
    /// One thing the run waits for, with the keys that answer it.
    fn run_gate(&self, run: &Run, gate: &Value, c: &Colors, cx: &mut Context<Self>) -> Div {
        let kind = gate["kind"].as_str().unwrap_or_default();
        let own = gate["key"].as_str().unwrap_or_default().to_string();
        let (glyph, _) = face(gate);
        let sending = self.runs.get(&run.id).and_then(|lens| lens.sending.clone());
        let shut = !run.going || sending.is_some();
        let busy = |button: &str| sending.as_deref() == Some(button);
        let reach = run.reach();
        let mut keys: Vec<AnyElement> = Vec::new();
        if let ("approval", Some(reach)) = (kind, &reach) {
            let mut choices: Vec<String> = list(gate, "options").iter().filter_map(|o| o.as_str().map(str::to_string)).collect();
            if choices.is_empty() {
                choices = vec!["Approve".into(), "Reject".into()];
            }
            for (n, choice) in choices.into_iter().enumerate() {
                let pressed = format!("{own}-{n}");
                let id = SharedString::from(format!("{}-{pressed}", run.id));
                let key = button(id, choice.clone()).look(if n == 0 { Look::Primary } else { Look::Outline }).dim(Dim::Xs).busy(busy(&pressed)).disabled(shut && !busy(&pressed));
                let (reach, own) = (reach.clone(), own.clone());
                keys.push(key.on_click(cx.listener(move |this, _, _, cx| this.run_tell(&reach, "approve", pressed.clone(), json!({"gateKey": own, "choice": choice}), "Couldn't answer the approval", cx))).into_any_element());
            }
        }
        if let ("signal", Some(reach), Some(name)) = (kind, reach, text(&gate["signal"])) {
            let (id, this) = (SharedString::from(format!("{}-{own}-send", run.id)), cx.entity().downgrade());
            let key = button(id, "Send signal").glyph(i!("send")).look(Look::Outline).dim(Dim::Xs).busy(busy(&own)).disabled(shut && !busy(&own));
            keys.push(key.on_click(move |_, window, cx| signal(this.clone(), reach.clone(), own.clone(), &name, window, cx)).into_any_element());
        }
        let left = gate["fireAt"].as_i64().or(gate["expiresAt"].as_i64()).map(|at| row().flex_shrink_0().gap(px(4.)).text_size(px(12.)).line_height(px(20.)).text_color(c.muted_fg).child(icon(i!("hourglass"), 12., c.muted_fg)).child(remaining(at - now_ms())));
        let more = text(&gate["text"]).filter(|_| kind == "timer");
        let words = col().flex_1().min_w_0().child(div().text_size(px(13.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(title(gate))).children(more.map(|text| div().text_size(px(12.)).line_height(px(18.)).text_color(c.muted_fg).child(text)));
        col()
            .w_full()
            .gap(px(8.))
            .px(px(10.))
            .py(px(8.))
            .child(row().items_start().gap(px(8.)).child(div().pt(px(3.)).child(icon(glyph, 14., c.warning))).child(words).children(left))
            .when(!keys.is_empty(), |d| d.child(row().flex_wrap().pl(px(22.)).gap(px(6.)).children(keys)))
    }

    /// The approvals a run waits for, which are the reader's to give wherever it is drawn.
    pub(super) fn run_asks(&self, run: &Run, c: &Colors, cx: &mut Context<Self>) -> Option<Div> {
        let page = run.page().filter(|_| run.going)?;
        let gates: Vec<Div> = list(page, "gates").iter().filter(|g| waits(g) && g["kind"] == "approval").map(|g| self.run_gate(run, g, c, cx).rounded(px(10.)).bg(c.warning.opacity(0.1))).collect();
        (!gates.is_empty()).then(|| col().w_full().gap(px(6.)).children(gates))
    }

    /// All that the run waits for, but for timers that are a card in a stage: nobody can answer those.
    pub(super) fn run_gates(&self, run: &Run, c: &Colors, cx: &mut Context<Self>) -> Option<AnyElement> {
        let gates: Vec<Div> = list(run.page()?, "gates").iter().filter(|g| waits(g) && (g["kind"] != "timer" || g["at"].is_null())).map(|g| self.run_gate(run, g, c, cx)).collect();
        if gates.is_empty() {
            return None;
        }
        let rows = gates.into_iter().enumerate().map(|(n, gate)| div().w_full().when(n > 0, |d| d.border_t_1().border_color(c.border)).child(gate));
        Some(col().w_full().rounded(px(12.)).bg(c.muted).overflow_hidden().children(rows).into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_clock_runs_down_to_nothing() {
        assert_eq!([-5, 0, 1, 65_000, 3_661_000, 45_007_000].map(remaining), ["0:00", "0:00", "0:01", "1:05", "1:01:01", "12:30:07"]);
    }

    #[test]
    fn a_gate_says_what_it_waits_for_and_what_became_of_it() {
        let gate = |kind: &str, status: &str, more: Value| {
            let mut gate = json!({"key": "g", "kind": kind, "status": status});
            gate.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            gate
        };
        let said = |g: &Value| (title(g), outcome(g));
        assert_eq!(said(&gate("approval", "resolved", json!({"text": "Ship it?", "choice": "Yes"}))), ("Ship it?".into(), "chose Yes".into()));
        assert_eq!(said(&gate("approval", "timed_out", json!({}))), ("Approval".into(), "timed out".into()));
        assert_eq!(said(&gate("signal", "resolved", json!({"signal": "deployed"}))), ("Signal \u{201c}deployed\u{201d}".into(), "received".into()));
        assert_eq!(title(&gate("signal", "waiting", json!({"signal": "deployed"}))), "Waiting for signal \u{201c}deployed\u{201d}");
        assert_eq!(said(&gate("timer", "resolved", json!({"text": "Cool down"}))), ("Cool down".into(), "fired".into()));
        assert!(title(&gate("timer", "waiting", json!({"fireAt": now_ms()}))).starts_with("Sleeping until "));
    }

    #[test]
    fn only_a_budget_that_was_set_is_measured() {
        let page = json!({"status": "running", "steps": [], "createdAt": 0, "endedAt": 90_000, "usage": {"tokens": 1_500, "costUsd": 12.34, "agents": 2}, "budgets": {"tokens": 3_000, "costUsd": 20, "wallSec": 600}});
        let run = crate::workflow::tests::bare().with(Some(Rc::new(page)));
        let told: Vec<(&str, String)> = limits(&run).into_iter().map(|(name, _, _, says)| (name, says)).collect();
        assert_eq!(told, [("Tokens", "1.5k / 3.0k".to_string()), ("Cost", "$12.3 / $20.0".to_string()), ("Wall time", "~1m 30s / 10m 0s".to_string())]);
        assert!(limits(&crate::workflow::tests::bare()).is_empty());
    }
}
