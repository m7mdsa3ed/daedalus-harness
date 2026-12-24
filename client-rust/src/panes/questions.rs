//! What was asked, with the answer marked among the options. A port of QuestionsDetail in
//! client/src/components/tool-views/structured.tsx. One still waiting is a form, in asks.rs.

use super::{failure, name};
use crate::theme::px;
use crate::{
    i,
    theme::colors,
    tools::{self, ToolRef},
    transcript::prose,
    ui::{col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

const LINE: f32 = 20.;
/// The options and the answer hang from the question's first letter.
const INDENT: f32 = 20.;

pub fn draw(id: &str, tool: &ToolRef, cx: &App) -> AnyElement {
    let c = colors(cx);
    let asked = tools::questions(tool);
    let answered = asked.iter().any(|q| !q.answer.is_empty() || q.notes.is_some());
    let output = tools::output(tool);
    let words = |part: String, text: &str, tone: Hsla| prose(name(id, &part), text.to_string(), false, cx).text_size(px(14.)).line_height(px(LINE)).text_color(tone);
    let cell = |inside: AnyElement| row().h(px(LINE)).w(px(12.)).flex_shrink_0().justify_center().child(inside);
    let check = || icon(i!("check"), 12., c.tint).into_any_element();
    let blocks = asked.iter().enumerate().map(|(n, q)| {
        let options = q.options.iter().enumerate().map(|(o, (label, about))| {
            let chosen = q.answer.contains(label);
            row()
                .w_full()
                .items_start()
                .gap(px(8.))
                .p(px(8.))
                .rounded(px(9.))
                .bg(if chosen { c.tint.opacity(0.1) } else { c.muted })
                .child(cell(if chosen { check() } else { div().size(px(6.)).rounded_full().bg(c.muted_fg.opacity(0.4)).into_any_element() }))
                .child(
                    col()
                        .flex_1()
                        .min_w_0()
                        .child(words(format!("q{n}-o{o}"), label, c.foreground).font_weight(FontWeight::MEDIUM))
                        .when_some(about.as_ref(), |d, about| d.child(words(format!("q{n}-d{o}"), about, c.muted_fg))),
                )
        });
        // What was typed has no option to be marked on.
        let typed = q.answer.iter().filter(|a| !q.options.iter().any(|(label, _)| label == *a)).enumerate().map(|(t, a)| {
            row().w_full().items_start().gap(px(8.)).px(px(8.)).child(cell(check())).child(div().flex_1().min_w_0().child(words(format!("q{n}-t{t}"), a, c.foreground)))
        });
        col()
            .w_full()
            .gap(px(4.))
            .child(
                row()
                    .w_full()
                    .items_start()
                    .gap(px(4.))
                    .child(row().h(px(LINE)).w(px(16.)).flex_shrink_0().child(icon(i!("message-circle-question-mark"), 12., c.muted_fg)))
                    .child(div().flex_1().min_w_0().child(words(format!("q{n}"), &q.question, c.foreground)))
                    .when(q.multi, |d| d.child(crate::ui::badge("multi-select", c.lift, c.muted_fg))),
            )
            .child(
                col()
                    .pl(px(INDENT))
                    .gap(px(4.))
                    .children(options)
                    .children(typed)
                    .when_some(q.notes.as_ref(), |d, note| d.child(words(format!("q{n}-note"), note, c.muted_fg).px(px(8.)))),
            )
    });
    col()
        .w_full()
        .gap(px(12.))
        .children(blocks)
        // Skipped, or answered in a way nothing here can read: said as it came.
        .when(!answered && !output.trim().is_empty(), |d| {
            d.child(if tool.failed() { failure(name(id, "error"), output, &c).into_any_element() } else { div().pl(px(INDENT)).child(words("said".into(), &output, c.muted_fg)).into_any_element() })
        })
        .into_any_element()
}
