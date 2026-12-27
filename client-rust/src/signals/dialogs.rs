//! Deleting a signal.

use super::{STALE, home, rows, signal, words::text};
use crate::{
    dock, float, i,
    pages::fetch,
    store::{Tone, store},
    theme::{Colors, colors, px},
    ui::{self, Dim, Look, button, col, icon, key, row},
};
use gpui_kit::{
    component::input::Escape,
    *,
};
use serde_json::Value;

fn head(title: String, c: &Colors) -> Div {
    row().items_start().gap(px(8.)).child(ui::heading(i!("trash"), c.destructive, title, c).flex_1().min_w_0()).child(key("close-dialog", i!("x"), "Close").on_click(|_, window, cx| float::close(window, cx)))
}

fn said(s: impl Into<SharedString>, c: &Colors) -> Div {
    div().text_size(px(14.)).line_height(px(20.)).text_color(c.muted_fg).child(s.into())
}

/// A view answers its own keys.
fn shell(body: Div) -> Div {
    div().w_full().p(px(24.)).child(body).capture_action(|_: &Escape, window, cx| {
        cx.stop_propagation();
        window.defer(cx, float::close);
    })
}

/// Why it would not go: the server's sentence, how many live runs, and the signals that run it.
#[derive(Debug, PartialEq)]
struct Blocked {
    says: String,
    live: i64,
    used_by: Vec<(String, String)>,
}

fn blocked(status: u16, answer: &Value) -> Option<Blocked> {
    let d = &answer["details"];
    if status != 409 || !d.is_object() {
        return None;
    }
    let used_by = d["referencedBy"].as_array().into_iter().flatten().filter_map(|r| {
        let slug = r.as_str().or(r["slug"].as_str())?;
        Some((r["id"].as_str().unwrap_or(slug).to_string(), r["name"].as_str().unwrap_or(slug).to_string()))
    });
    Some(Blocked { says: text(&answer["error"]), live: d["liveRuns"].as_i64().or(d["liveInstances"].as_i64()).unwrap_or(0), used_by: used_by.collect() })
}

struct Delete {
    id: String,
    name: String,
    slug: String,
    /// Its own page is on show, so there is nowhere to stay.
    leave: bool,
    blocked: Option<Blocked>,
    busy: bool,
}

pub fn delete(signal: &Value, leave: bool, window: &mut Window, cx: &mut App) {
    let (id, name, slug) = (text(&signal["id"]), text(&signal["name"]), text(&signal["slug"]));
    let view = cx.new(|_| Delete { id, name, slug, leave, blocked: None, busy: false });
    float::view("delete-signal", None, 480., view.into(), window, cx);
}

impl Delete {
    fn go(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(server) = store(cx).read(cx).server().cloned() else { return };
        self.busy = true;
        let path = format!("/api/signals/{}{}", crate::net::encode(&self.id), if self.blocked.is_some() { "?force=1" } else { "" });
        cx.spawn_in(window, async move |this, cx| {
            let result = crate::net::answer(&server, "DELETE", &path, None).await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                let refused = |error: String, cx: &mut Context<Self>| store(cx).update(cx, |s, cx| s.toast(Tone::Error, "Couldn't delete it", &error, cx));
                match result {
                    Err(error) => refused(error.to_string(), cx),
                    Ok((status, answer)) if !(200..300).contains(&status) => match blocked(status, &answer) {
                        Some(why) => this.blocked = Some(why),
                        None => refused(text(&answer["error"]), cx),
                    },
                    Ok((_, answer)) => {
                        let stopped = answer["cancelled"].as_u64().unwrap_or(0) as usize;
                        let detail = if stopped > 0 { format!("Cancelled {}.", ui::plural(stopped, "live run")) } else { String::new() };
                        store(cx).update(cx, |s, cx| {
                            s.toast(Tone::Success, &format!("Deleted {}", this.name), &detail, cx);
                            s.invalidate(STALE, cx);
                        });
                        let leave = this.leave;
                        window.defer(cx, move |window, cx| {
                            float::close(window, cx);
                            if leave {
                                dock::navigate(home("signals"), false, window, cx);
                            }
                        });
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

impl Render for Delete {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let title = if self.blocked.is_some() { format!("{} is still in use", self.name) } else { "Delete workflow?".into() };
        let warn = |body: AnyElement| row().items_start().gap(px(8.)).child(div().pt(px(2.)).child(icon(i!("triangle-alert"), 16., c.warning))).child(div().flex_1().min_w_0().text_size(px(14.)).line_height(px(20.)).child(body));
        let body = match &self.blocked {
            None => {
                let (a, b) = (format!("This will permanently delete the workflow \"{}\" (", self.name), ") with its versions, run history and notifications. This action cannot be undone.");
                let at = a.len()..a.len() + self.slug.len();
                let mono = HighlightStyle { color: Some(c.foreground), ..Default::default() };
                said("", &c).child(StyledText::new(format!("{a}{}{b}", self.slug)).with_highlights([(at, mono)]))
            }
            Some(why) => {
                // The refusal says how many; the list knows which are only waiting.
                let runs = fetch("/api/signals", cx).and_then(|v| v["signals"].as_array()?.iter().find(|s| s["id"] == *self.id).map(|s| s["runs"].clone())).unwrap_or_default();
                let n = |k: &str| runs[k].as_i64().unwrap_or(0);
                let live = (why.live > 0).then(|| warn(format!("{} ({} running, {} waiting) will be cancelled and their resources released.", ui::plural(why.live as usize, "live run"), n("running"), n("waiting")).into_any_element()));
                let used = why.used_by.iter().enumerate().map(|(at, (id, name))| {
                    let route = signal(id);
                    warn(col().child(rows::stop(div().id(("used-by", at)), &c).role(Role::Link).font_weight(FontWeight::MEDIUM).underline().cursor_pointer().child(name.clone()).on_click(move |_, window, cx| {
                        float::close(window, cx);
                        dock::navigate(route.clone(), false, window, cx);
                    })).child("runs it from its definition. That step will fail until you change it.").into_any_element())
                });
                col()
                    .gap(px(12.))
                    .child(said(why.says.clone(), &c))
                    .child(col().gap(px(6.)).px(px(12.)).py(px(8.)).rounded(px(9.)).bg(c.warning.opacity(0.08)).children(live).children(used))
                    .child(said("Deleting also removes its versions, run history, calls log and notifications. This cannot be undone.", &c))
            }
        };
        shell(
            col().gap(px(14.)).child(head(title, &c)).child(body).child(
                row()
                    .justify_end()
                    .gap(px(8.))
                    .child(button("keep-signal", "Cancel").look(Look::Outline).dim(Dim::Md).disabled(self.busy).on_click(|_, window, cx| float::close(window, cx)))
                    .child(button("drop-signal", if self.blocked.is_some() { "Delete anyway" } else { "Delete" }).look(Look::Danger).dim(Dim::Md).busy(self.busy).on_click(cx.listener(|this, _, window, cx| this.go(window, cx)))),
            ),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use core::prelude::v1::test;

    #[test]
    fn a_refusal_that_can_be_forced_is_told_from_one_that_cannot() {
        let answer = json!({"error": "It cannot be deleted yet", "details": {"liveRuns": 2, "referencedBy": ["par-parent"]}});
        assert_eq!(blocked(409, &answer), Some(Blocked { says: "It cannot be deleted yet".into(), live: 2, used_by: vec![("par-parent".into(), "par-parent".into())] }));
        assert_eq!(blocked(404, &answer), None);
        assert_eq!(blocked(409, &json!({"error": "No"})), None);
    }
}
