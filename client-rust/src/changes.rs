//! What one turn changed, and the way to take it back.

use crate::theme::px;
use crate::{
    coming, i,
    pages::{bar, failed, fetch, patch, waiting},
    store::{Tone, store},
    theme::{Colors, colors},
    ui::{self, Look, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::json;

pub struct Turn {
    thread: String,
    turn: String,
    busy: bool,
}

impl Turn {
    pub fn new(thread: String, turn: String, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { thread, turn, busy: false }
    }

    fn revert(&mut self, force: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.busy = true;
        let path = format!("/api/sessions/{}/turn-changes/{}/revert", self.thread, self.turn);
        let call = store(cx).update(cx, |s, cx| s.call("POST", &path, Some(json!({"force": force})), cx));
        cx.spawn_in(window, async move |this, cx| {
            let result = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                match result {
                    Ok(answer) => {
                        let count = |k: &str| answer[k].as_array().map_or(0, Vec::len);
                        let left = count("conflicts");
                        let detail = if left > 0 { format!("{} changed since, and were left alone", ui::plural(left, "file")) } else { String::new() };
                        store(cx).update(cx, |s, cx| {
                            s.toast(Tone::Success, &format!("{} put back", ui::plural(count("reverted"), "file")), &detail, cx);
                            s.invalidate(&["/api/sessions/", "/api/projects/"], cx);
                        });
                    }
                    // Every file moved on since: putting them back would take the later work with it.
                    Err(error) if error.status == 409 && !force => {
                        let this = cx.entity().downgrade();
                        crate::sidebar::confirm("These files changed since", "Putting them back also loses what was done to them after this turn.", "Put back anyway", window, cx, move |window, cx| {
                            let _ = this.update(cx, |this, cx| this.revert(true, window, cx));
                        });
                    }
                    Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't put the files back", &error, cx)),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

/// Two files and what was done to them, before either is known.
fn shape(c: &Colors) -> Div {
    let file = |id: &'static str, lines: usize| {
        col()
            .rounded(px(12.))
            .bg(c.card)
            .shadow(ui::shadow_edge())
            .overflow_hidden()
            .child(row().h(px(36.)).px(px(12.)).bg(c.well).child(ui::skeleton((id, lines), 190., 12., c)))
            .child(coming::lines(id, lines, 460., c).px(px(12.)).py(px(12.)))
    };
    col().gap(px(14.)).p(px(14.)).child(file("first-coming", 7)).child(file("second-coming", 4))
}

impl Render for Turn {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let path = format!("/api/sessions/{}/changes/patch?scope=turn:{}", self.thread, crate::net::encode(&self.turn));
        let answer = fetch(&path, cx);
        let text = answer.as_ref().and_then(|a| a["patch"].as_str()).unwrap_or_default().to_string();
        let gone = answer.as_ref().and_then(|a| a["unavailable"].as_str()).map(str::to_string);
        // One heading a file: the diff itself leaves its names out.
        let files: Vec<(String, String)> = text
            .split("diff --git ")
            .filter(|p| !p.trim().is_empty())
            .map(|part| (part.lines().next().and_then(|l| l.rsplit_once(" b/")).map_or("file".to_string(), |(_, n)| n.to_string()), format!("diff --git {part}")))
            .collect();
        let body = match (&answer, gone) {
            (None, _) => waiting(&path, shape(&c), &c, cx),
            (_, Some(why)) => ui::empty(i!("git-compare"), "Nothing to compare", why, &c).into_any_element(),
            _ if files.is_empty() => ui::empty(i!("circle-check"), "No files changed", "This turn left the folder as it was.", &c).into_any_element(),
            _ => col()
                .gap(px(14.))
                .p(px(14.))
                .children(files.iter().enumerate().map(|(n, (name, text))| {
                    col().rounded(px(12.)).bg(c.card).shadow(ui::shadow_edge()).overflow_hidden().child(row().h(px(36.)).px(px(12.)).gap(px(8.)).bg(c.well).text_size(px(13.)).child(icon(i!("file"), 14., c.muted_fg)).child(div().truncate().child(name.clone()))).child(patch(("turn-file", n), text, &c))
                }))
                .into_any_element(),
        };
        let can = !files.is_empty();
        let count = match &answer {
            Some(_) => div().text_size(px(13.)).text_color(c.muted_fg).child(ui::plural(files.len(), "file")).into_any_element(),
            None if failed(&path, cx).is_some() => Empty.into_any_element(),
            None => ui::skeleton("count-coming", 48., 12., &c).into_any_element(),
        };
        col()
            .size_full()
            .child(
                bar(&c)
                    .child(div().flex_1().child(count))
                    .when(can, |d| {
                        d.child(button("revert", "Put these files back").look(Look::Outline).glyph(i!("undo-2")).busy(self.busy).on_click(cx.listener(|_, _, window, cx| {
                            let this = cx.entity().downgrade();
                            crate::sidebar::confirm("Undo this turn's changes?", "Its files go back to how they were before it. The conversation stays as it is.", "Put them back", window, cx, move |window, cx| {
                                let _ = this.update(cx, |this, cx| this.revert(false, window, cx));
                            });
                        })))
                    }),
            )
            .child(div().id("turn-files").flex_1().min_h_0().overflow_y_scroll().child(body))
    }
}
