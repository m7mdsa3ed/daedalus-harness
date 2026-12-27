//! What was asked and what was answered: each question over its answer, and under them the options
//! that were passed over. One still waiting is a form, in asks.rs.

use super::{LINE, failure, name, worded};
use crate::theme::px;
use crate::{
    i,
    theme::colors,
    tools::{self, ToolRef},
    transcript::prose,
    ui::{col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

pub fn draw(id: &str, tool: &ToolRef, cx: &App) -> AnyElement {
    let c = colors(cx);
    let asked = tools::questions(tool);
    let answered = asked.iter().any(|q| !q.answer.is_empty() || q.notes.is_some());
    let output = tools::output(tool);
    let words = |part: String, text: &str, tone: Hsla| worded(prose(name(id, &part), text.to_string(), false, cx)).text_color(tone);
    let blocks = asked.iter().enumerate().map(|(n, q)| {
        let answers = q.answer.iter().enumerate().map(|(a, answer)| {
            // What was typed is no option, and has nothing said under it.
            let about = q.options.iter().find(|(label, _)| label == answer).and_then(|(_, about)| about.as_ref());
            row()
                .w_full()
                .items_start()
                .gap(px(8.))
                .child(row().h(px(LINE)).flex_shrink_0().child(icon(i!("check"), 14., c.tint)))
                .child(
                    col()
                        .flex_1()
                        .min_w_0()
                        .child(words(format!("q{n}-a{a}"), answer, c.foreground).font_weight(FontWeight::MEDIUM))
                        .when_some(about, |d, about| d.child(words(format!("q{n}-d{a}"), about, c.muted_fg))),
                )
        });
        let passed: Vec<&str> = q.options.iter().map(|(label, _)| label.as_str()).filter(|label| !q.answer.iter().any(|a| a == label)).collect();
        let lead = if q.answer.is_empty() { "Options" } else { "Not chosen" };
        col()
            .w_full()
            .gap(px(4.))
            .when(n > 0, |d| d.pt(px(12.)).border_t_1().border_color(c.border))
            .child(words(format!("q{n}"), &q.question, c.muted_fg))
            .children(answers)
            .when(q.answer.is_empty() && !tool.active(), |d| d.child(worded(div()).text_color(c.muted_fg).font_weight(FontWeight::MEDIUM).child("No answer")))
            .when_some(q.notes.as_ref(), |d, note| d.child(words(format!("q{n}-note"), note, c.foreground)))
            .when(!passed.is_empty(), |d| d.child(div().text_size(px(12.)).line_height(px(18.)).text_color(c.muted_fg).child(format!("{lead}: {}", passed.join(" \u{b7} ")))))
    });
    col()
        .w_full()
        .gap(px(12.))
        .children(blocks)
        // Skipped, or answered in a way nothing here can read: said as it came.
        .when(!answered && !output.trim().is_empty(), |d| {
            d.child(if tool.failed() { failure(name(id, "error"), output, &c).into_any_element() } else { words("said".into(), &output, c.muted_fg).into_any_element() })
        })
        .into_any_element()
}
