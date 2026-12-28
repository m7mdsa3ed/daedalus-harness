//! What the panels draw of a run: a step of its path, what was checked at its end, what saving it
//! as a scenario came to, and a value to unfold.

use super::{
    bits::hint,
    chooser::{Ask, Opt, open},
    code::{Lang, listed, shown},
    form,
    ink::Ink,
    model::{list, text},
    simulation::{outcome, time_jump, when},
    state::own_step,
};
use crate::{
    chips::press,
    i,
    theme::{MONO, px},
    ui::{self, Button, Look, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;
use std::{cell::Cell, rc::Rc};

pub fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

/// A value under its name, shut until it is asked for. Long lines are wrapped when `wraps`.
pub fn unfold(key: &str, label: impl Into<SharedString>, v: &Value, start: bool, wraps: bool, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = ink.c;
    let label: SharedString = label.into();
    let head = |open: bool| row().gap(px(5.)).px(px(8.)).h(px(28.)).text_size(px(12.)).text_color(ink.soft).child(form::arrow(open, 13., ink)).child(div().min_w_0().truncate().child(label)).into_any_element();
    let said = v.clone();
    form::folded(key.to_string(), start, head, |_, _| div().px(px(8.)).pb(px(8.)).child(if wraps { shown(format!("{key}-value"), &pretty(&said), Lang::Json, 420., ink) } else { listed(format!("{key}-value"), &pretty(&said), 192., ink) }).into_any_element(), window, cx)
        .rounded(px(8.))
        .bg(c.well)
        .into_any_element()
}

/// One step of a path: when, which, and how it was left. The time is said only when it moved.
pub fn path_row(s: &Value, steps: &[Value], mark: Option<AnyElement>, ink: &Ink) -> Div {
    let c = ink.c;
    let n = s["index"].as_u64().unwrap_or(0) as usize;
    let moved = n == 0 || time_jump(steps, n).is_some();
    let name = s["nodeName"].as_str().unwrap_or(text(s, "nodeId")).to_string();
    let sub = (!own_step(s)).then(|| s["signal"].as_str().unwrap_or(text(s, "workflow")).to_string());
    row()
        .flex_1()
        .min_w_0()
        .items_end()
        .gap(px(8.))
        .child(div().w(px(24.)).flex_shrink_0().text_right().font_family(MONO).text_size(px(11.)).line_height(px(18.)).text_color(c.muted_fg).child((n + 1).to_string()))
        .child(
            col().flex_1().min_w_0().when(moved, |d| d.child(div().truncate().text_size(px(10.5)).line_height(px(14.)).text_color(c.muted_fg).child(when(&s["at"])))).child(
                row()
                    .min_w_0()
                    .gap(px(8.))
                    .text_size(px(12.))
                    .line_height(px(18.))
                    .children(mark)
                    .child(row().flex_1().min_w_0().child(div().min_w_0().truncate().child(name)).children(sub.map(|s| div().flex_shrink_0().text_color(c.muted_fg).child(format!(" \u{b7} {s}")))))
                    .when(s["scripted"] == true, |d| d.child(div().id(("scripted", n)).size(px(6.)).flex_shrink_0().rounded_full().bg(c.tint).tooltip(ui::tip_of("Answered or set by the scenario"))))
                    .child(div().flex_shrink_0().text_color(c.muted_fg).child(outcome(s))),
            ),
        )
}

/// A whole path. A step of this signal goes to its card.
pub fn path_list(id: &'static str, steps: &[Value], most: f32, ink: &Ink, pick: impl Fn(String, &mut App) + Clone + 'static) -> impl IntoElement {
    let c = ink.c;
    press::rows(id, steps.iter().enumerate().map(|(n, s)| {
        let (pick, card) = (pick.clone(), text(s, "nodeId").to_string());
        let line = row().id((id, n)).flex_shrink_0().px(px(4.)).py(px(3.)).rounded(px(6.)).child(path_row(s, steps, None, ink));
        if own_step(s) { press::row(n.to_string(), line.cursor_pointer().hover(move |s| s.bg(c.hover)).on_click(move |_, _, cx| pick(card.clone(), cx))) } else { press::still(line) }
    })).gap(px(1.)).tall(px(most))
}

fn brief(v: Option<&Value>) -> String {
    let s = v.map_or("null".into(), Value::to_string);
    super::schema::clipped(&s, 80)
}

/// What was checked, and for what went wrong, what was expected and what came.
pub fn checks(all: &[Value], ink: &Ink) -> Option<Div> {
    let c = ink.c;
    (!all.is_empty()).then(|| {
        col().gap(px(4.)).children(all.iter().map(|k| {
            let ok = k["ok"] == true;
            row()
                .items_start()
                .gap(px(6.))
                .text_size(px(12.))
                .line_height(px(17.))
                .child(div().pt(px(1.)).child(icon(if ok { i!("check") } else { i!("x") }, 14., if ok { c.success } else { c.destructive })))
                .child(col().min_w_0().text_color(ink.soft).child(text(k, "label").to_string()).when(!ok && (k.get("expected").is_some() || k.get("actual").is_some()), |d| d.child(hint(format!("expected {}, got {}", brief(k.get("expected")), brief(k.get("actual"))), ink))))
        }))
    })
}

/// What saving a walk or a run as a scenario came to: whether it goes the same way again.
pub fn saved_report(saved: &Value, same: &str, other: &str, ink: &Ink, open: impl Fn(String, &mut Window, &mut App) + 'static) -> Div {
    let c = ink.c;
    let ok = saved["reproduces"] == true;
    let all = list(saved, "checks");
    let passed = all.iter().filter(|k| k["ok"] == true).count();
    let id = text(&saved["simulation"], "id").to_string();
    let tally = if all.is_empty() { String::new() } else { format!(" {passed}/{} checks pass.", all.len()) };
    col()
        .gap(px(6.))
        .p(px(8.))
        .rounded(px(8.))
        .border_1()
        .border_color(if ok { c.success.opacity(0.35) } else { c.warning.opacity(0.45) })
        .text_size(px(12.))
        .line_height(px(17.))
        .child(div().font_weight(FontWeight::MEDIUM).child(format!("Saved \"{}\". {}{tally}", text(&saved["simulation"], "name"), if ok { same } else { other })))
        .children(checks(all, ink))
        .children(list(saved, "notes").iter().filter_map(Value::as_str).map(|n| hint(n.to_string(), ink)))
        .child(row().child(button("open-scenario", "Open in Scenarios").look(Look::Outline).h(px(26.)).on_click(move |_, window, cx| open(id.clone(), window, cx))))
}

/// Whether running a scenario checks how the run ends.
fn checked(s: &Value) -> bool {
    s["setup"]["expect"].as_object().is_some_and(|o| !o.is_empty())
}

/// The scenario that is picked, and the list of them all with what each is for.
pub fn scenario_field(key: &str, all: &[Value], now: Option<&str>, none: &'static str, locked: bool, ink: &Ink, pick: Rc<dyn Fn(Option<Value>, &mut Window, &mut App)>) -> AnyElement {
    let c = ink.c;
    let name = |s: &Value| Some(text(s, "name")).filter(|n| !n.is_empty()).unwrap_or("Unnamed").to_string();
    let picked = all.iter().find(|s| Some(text(s, "id")) == now);
    let mut opts = vec![Opt::new("", none, "")];
    for (group, of) in [("Check how the run ends", true), ("Run without checks", false)] {
        opts.extend(all.iter().filter(|s| checked(s) == of).map(|s| Opt::new(text(s, "id"), name(s), text(s, "description")).group(group)));
    }
    let (rows, chosen) = (all.to_vec(), now.unwrap_or_default().to_string());
    let place: Rc<Cell<Bounds<Pixels>>> = Default::default();
    let from = place.clone();
    let face = row().w_full().gap(px(8.)).child(div().flex_1().min_w_0().truncate().text_left().text_size(px(12.5)).font_weight(FontWeight::NORMAL).text_color(if picked.is_some() { c.foreground } else { c.muted_fg }).child(picked.map_or(none.to_string(), name))).child(icon(i!("chevrons-up-down"), 13., c.muted_fg));
    div()
        .relative()
        .w_full()
        .min_w_0()
        .child(canvas(move |b, _, _| place.set(b), |_, _, _, _| {}).absolute().inset_0())
        .child(Button::new(SharedString::from(key.to_string())).look(Look::Outline).content(face).w_full().h(px(32.)).px(px(10.)).rounded(px(8.)).bg(ink.field).border_color(ink.field_line).disabled(locked).on_click(move |_, window, cx| {
            let (rows, pick) = (rows.clone(), pick.clone());
            let ask = Ask { all: opts.clone(), chosen: chosen.clone(), free: false, none: "No scenario matches.".into(), coming: None, width: 440. };
            open(from.get(), ask, Rc::new(move |id, window, cx| pick(id.and_then(|id| rows.iter().find(|s| s["id"] == *id).cloned()), window, cx)), window, cx)
        }))
        .into_any_element()
}

/// Why the server would not run it: its words, and what is wrong with the draft when that is why.
#[derive(Clone)]
pub struct Refusal {
    pub message: String,
    pub issues: Vec<Value>,
}

impl Refusal {
    pub fn of(e: crate::net::ApiError, why: &Value) -> Self {
        let issues = list(why, "details").to_vec();
        Self { message: e.to_string(), issues: if issues.iter().all(|i| i["message"].is_string() && matches!(text(i, "level"), "error" | "warning")) { issues } else { Vec::new() } }
    }
    pub fn draw(&self, ink: &Ink, shut: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static, pick: impl Fn(String, &mut Window, &mut App) + Clone + 'static) -> Div {
        let about = if self.issues.is_empty() { "" } else { "The draft has problems the simulator refuses. Click one to open its step." };
        form::section("Could not run", about, Some(form::small("dismiss", i!("x"), "Dismiss").on_click(shut).into_any_element()), ink).child(div().text_size(px(12.)).text_color(ink.c.destructive).child(self.message.clone())).when(!self.issues.is_empty(), |d| d.child(super::checks::issues(&self.issues, ink, pick)))
    }
}
