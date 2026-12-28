//! What is wrong with the draft, and how the builder is used, under the Checks key.

use super::{
    bits::{mono, spoken},
    form,
    ink::Ink,
    model::{nodes, trigger_card},
    state::Builder,
};
use crate::{
    chips::press,
    float::{self, From},
    i,
    theme::{colors, px},
    ui::{self, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;

pub fn open(builder: &Entity<Builder>, from: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
    let builder = builder.clone();
    let view = super::bits::drawn(move |_, cx| panel(&builder, cx), cx);
    float::hang(from, From::TopRight, 384., view, window, cx);
}

/// What is wrong, the errors first. One about a card goes to it.
pub fn issues(all: &[Value], ink: &Ink, pick: impl Fn(String, &mut Window, &mut App) + Clone + 'static) -> press::Rows {
    let c = ink.c;
    let mut sorted: Vec<&Value> = all.iter().collect();
    sorted.sort_by_key(|i| i["level"] != "error");
    press::rows("issues", sorted.into_iter().enumerate().map(|(n, i)| {
        let bad = i["level"] == "error";
        let card = i["nodeId"].as_str().map(str::to_string).or_else(|| i["triggerId"].as_str().map(trigger_card));
        let pick = pick.clone();
        let line = row()
            .id(("issue", n))
            .items_start()
            .gap(px(8.))
            .px(px(8.))
            .py(px(6.))
            .rounded(px(8.))
            .child(div().pt(px(2.)).child(icon(if bad { i!("circle-alert") } else { i!("triangle-alert") }, 14., if bad { c.destructive } else { c.warning })))
            .child(div().min_w_0().text_size(px(13.)).line_height(px(19.)).text_color(ink.soft).child(i["message"].as_str().unwrap_or_default().to_string()));
        match card {
            Some(card) => press::row(n.to_string(), line.cursor_pointer().hover(move |s| s.bg(c.hover)).on_click(move |_, window, cx| pick(card.clone(), window, cx))),
            None => press::still(line),
        }
    })).gap(px(2.))
}

fn panel(builder: &Entity<Builder>, cx: &mut App) -> AnyElement {
    let ink = Ink::new(&colors(cx));
    let c = ink.c;
    let b = builder.read(cx);
    let all = b.issues.clone();
    let count = nodes(b.def()).len();
    let to = builder.clone();
    let key = |k: &str| ui::chord(&format!("secondary-{k}"));
    let tips = [
        "**Triggers** come first: they start runs. Add one from the same picker, and drag from its card to the step runs start at.".to_string(),
        format!("**Add a step**: double-click or right-click the canvas, press `{}`, or drag from a port onto empty canvas. `{}` / `{}` copy and paste a step.", key("k"), key("c"), key("v")),
        "**Several at once**: hold Shift and drag a box around them, or Shift-click each. They move, copy and delete together.".into(),
        "**Connect**: drag from a port on a step's outgoing edge to another step. One link per port.".into(),
        "**Expressions**: switch a field to `expr` to compute it from state, settings or an earlier step.".into(),
        format!("**Save** `{}` keeps the draft; **Publish** makes it the version new runs use.", key("s")),
    ];
    div()
        .id("checks-panel")
        .max_h(px(512.))
        .overflow_y_scroll()
        .child(form::section("Checks", "", None, &ink).child(if all.is_empty() {
            row().gap(px(8.)).text_size(px(13.5)).text_color(c.success).child(div().size(px(6.)).rounded_full().bg(c.success)).child("Ready to publish").into_any_element()
        } else {
            issues(&all, &ink, move |card, window, cx| {
                float::close(window, cx);
                to.update(cx, |b, cx| {
                    b.select(Some(card.clone()), cx);
                    b.show_cards(vec![card], cx)
                })
            })
            .into_any_element()
        }))
        .child(
            form::section("Getting around", "", None, &ink)
                .border_t_1()
                .border_color(c.border)
                .children(tips.iter().map(|t| div().text_size(px(13.)).line_height(px(20.)).text_color(ink.soft).child(spoken(t, &ink))))
                .child(mono(format!("{count} steps")).text_color(c.muted_fg)),
        )
        .into_any_element()
}
