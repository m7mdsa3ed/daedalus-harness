//! The two questions the builder asks in the middle of the window: what a version changes, and
//! whether a signal should really go.

use super::{
    bits::hint,
    ink::Ink,
    model::{list, text},
    state::Builder,
};
use crate::{
    chips::press,
    dock, float, i,
    route::Route,
    store::{Tone, store},
    theme::{colors, px},
    ui::{self, Dim, Glyph, Look, button, col, icon, row},
};
use gpui_kit::{component::input::{Textarea, TextareaState}, prelude::FluentBuilder as _, *};
use serde_json::{Value, json};

fn sheet(glyph: Glyph, tone: Hsla, title: String, c: &crate::theme::Colors) -> Div {
    col().gap(px(12.)).child(ui::heading(glyph, tone, title, c))
}

/// A framed box of several lines, as `ui::Input` frames one.
pub fn paper(state: &Entity<TextareaState>, ink: &Ink) -> Div {
    div().w_full().rounded(px(10.)).border_1().border_color(ink.field_line).bg(ink.field).px(px(4.)).py(px(2.)).child(Textarea::new(state).appearance(false).text_size(px(13.)))
}

/// Ask before something that is not taken back.
pub fn confirm(title: &str, about: &str, yes: &'static str, danger: bool, go: impl Fn(&mut Window, &mut App) + 'static, window: &mut Window, cx: &mut App) {
    let (title, about, go) = (title.to_string(), about.to_string(), std::rc::Rc::new(go));
    let draw = move |_: &mut Window, cx: &mut App| {
        let c = colors(cx);
        let go = go.clone();
        let (glyph, tone) = if danger { (i!("triangle-alert"), c.destructive) } else { (i!("circle-question-mark"), c.tint) };
        sheet(glyph, tone, title.clone(), &c)
            .child(div().text_size(px(13.5)).line_height(px(20.)).text_color(c.muted_fg).child(about.clone()))
            .child(row().justify_end().gap(px(8.)).child(button("confirm-no", "Cancel").look(Look::Ghost).dim(Dim::Md).on_click(|_, window, cx| float::close(window, cx))).child(button("confirm-yes", yes).look(if danger { Look::Danger } else { Look::Primary }).dim(Dim::Md).on_click(move |_, window, cx| {
                float::close(window, cx);
                go(window, cx)
            })))
            .into_any_element()
    };
    float::dialog(440., None, draw, window, cx);
}

pub struct Publish {
    builder: Entity<Builder>,
    note: Entity<TextareaState>,
    migrate: bool,
    writing: bool,
}

impl Publish {
    pub fn open(builder: &Entity<Builder>, window: &mut Window, cx: &mut App) {
        let kept = builder.read(cx).signal()["protected"] == true;
        let note = cx.new(|cx| TextareaState::new(window, cx).auto_grow(4, 10).placeholder("What's new in this version?"));
        let view = cx.new(|cx| {
            cx.observe(builder, |_, _, cx| cx.notify()).detach();
            Self { builder: builder.clone(), note: note.clone(), migrate: kept, writing: false }
        });
        float::dialog(512., None, move |_, _| view.clone().into_any_element(), window, cx);
        window.defer(cx, move |window, cx| note.update(cx, |n, cx| n.focus(window, cx)));
    }

    fn write(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.writing = true;
        cx.notify();
        let draft = (**self.builder.read(cx).def()).clone();
        let call = self.builder.update(cx, |b, cx| b.call("POST", "/version-note", Some(json!({"draft": draft})), cx));
        cx.spawn_in(window, async move |this, cx| {
            let result = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.writing = false;
                match result {
                    Ok(v) => this.note.update(cx, |n, cx| n.set_value(text(&v, "note").to_string(), window, cx)),
                    Err(e) => store(cx).update(cx, |s, cx| s.failed("Couldn't write the note", &e, cx)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn publish(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let note = self.note.read(cx).value().trim().to_string();
        let migrate = self.migrate;
        let going = self.builder.update(cx, |b, cx| b.publish(note, migrate, cx));
        cx.spawn_in(window, async move |_, cx| {
            // What was written stays when it is refused.
            if going.await {
                let _ = cx.update(|window, cx| float::close(window, cx));
            }
        })
        .detach();
    }
}

impl Render for Publish {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let b = self.builder.read(cx);
        let (next, busy) = (b.versions().first().and_then(|v| v["version"].as_u64()).unwrap_or(0) + 1, b.publishing);
        let on = self.migrate;
        sheet(i!("rocket"), ink.c.tint, format!("Publish version {next}"), &ink.c)
            .child(hint("Describe what changed in this version. The settings are published with it.", &ink))
            .child(paper(&self.note, &ink))
            .child(row().child(button("write-note", "Write with AI").look(Look::Outline).glyph(i!("sparkles")).busy(self.writing).disabled(busy).on_click(cx.listener(|this, _, window, cx| this.write(window, cx)))))
            .child(
                press::stop(row().id("migrate"), &ink.c)
                    .role(Role::CheckBox)
                    .aria_toggled(if on { Toggled::True } else { Toggled::False })
                    .items_start()
                    .gap(px(8.))
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.migrate = !this.migrate;
                        cx.notify();
                    }))
                    .child(tick(on, &ink).mt(px(2.)))
                    .child(col().min_w_0().child(div().text_size(px(13.5)).child("Move running instances to this version")).child(hint("Each moves at its next step, if the step it is on still exists. Otherwise it finishes on its current version.", &ink))),
            )
            .child(
                row()
                    .justify_end()
                    .gap(px(8.))
                    .child(button("not-now", "Cancel").look(Look::Ghost).dim(Dim::Md).disabled(busy).on_click(|_, window, cx| float::close(window, cx)))
                    .child(button("publish-now", "Publish").look(Look::Primary).dim(Dim::Md).glyph(i!("rocket")).busy(busy).disabled(self.writing).on_click(cx.listener(|this, _, window, cx| this.publish(window, cx)))),
            )
    }
}

/// A small box with a tick in it.
pub fn tick(on: bool, ink: &Ink) -> Div {
    row().justify_center().flex_shrink_0().size(px(16.)).rounded(px(4.5)).border_1().border_color(if on { ink.c.primary } else { ink.line_strong }).bg(if on { ink.c.primary } else { ink.field }).when(on, |d| d.child(icon(i!("check"), 12., ink.c.primary_fg)))
}

pub struct Delete {
    builder: Entity<Builder>,
    /// Why it was refused, when something still runs or uses it.
    held: Option<(String, Value)>,
    busy: bool,
}

impl Delete {
    pub fn open(builder: &Entity<Builder>, window: &mut Window, cx: &mut App) {
        let view = cx.new(|_| Self { builder: builder.clone(), held: None, busy: false });
        float::dialog(480., None, move |_, _| view.clone().into_any_element(), window, cx);
    }

    fn delete(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.busy = true;
        cx.notify();
        let force = self.held.is_some();
        let path = format!("{}{}", self.builder.read(cx).path(), if force { "?force=1" } else { "" });
        let Some(server) = store(cx).read(cx).server().cloned() else { return };
        cx.spawn_in(window, async move |this, cx| {
            let result = crate::net::api_or_why(&server, "DELETE", &path, None).await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                cx.notify();
                match result {
                    Ok(v) => {
                        let name = text(this.builder.read(cx).signal(), "name").to_string();
                        let n = v["cancelled"].as_u64().unwrap_or(0) as usize;
                        this.builder.update(cx, |b, cx| {
                            b.gone = true;
                            b.dirty = false;
                            b.say(Tone::Success, &format!("Deleted {name}"), &if n > 0 { format!("Cancelled {}.", ui::plural(n, "live run")) } else { String::new() }, cx);
                            Builder::stale(cx);
                        });
                        float::close(window, cx);
                        window.defer(cx, |window, cx| dock::navigate(Route::Signals(None), false, window, cx));
                    }
                    Err((e, why)) if e.status == 409 => this.held = Some((e.to_string(), if why["details"].is_object() { why["details"].clone() } else { why })),
                    Err((e, _)) => store(cx).update(cx, |s, cx| s.failed("Couldn't delete it", &e, cx)),
                }
            });
        })
        .detach();
    }
}

impl Render for Delete {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        let signal = self.builder.read(cx).signal();
        let (name, slug) = (text(signal, "name"), text(signal, "slug"));
        let words = |s: String| div().text_size(px(13.5)).line_height(px(20.)).text_color(c.muted_fg).child(s);
        let warn = |n: usize, s: String, goes: Option<String>| {
            row()
                .id(("held", n))
                .items_start()
                .gap(px(8.))
                .child(div().pt(px(2.)).child(icon(i!("triangle-alert"), 15., c.warning)))
                .child(div().min_w_0().text_size(px(13.)).line_height(px(19.)).child(s))
                .when_some(goes, |d, id| press::stop(d, &c).role(Role::Link).cursor_pointer().hover(|s| s.underline()).on_click(move |_, window, cx| {
                    float::close(window, cx);
                    let route = Route::Signals(Some(id.clone()));
                    window.defer(cx, move |window, cx| dock::navigate(route, false, window, cx))
                }))
        };
        let body = match &self.held {
            None => col().child(words(format!("This will permanently delete the workflow \"{name}\" ({slug}) with its versions, run history and notifications. This action cannot be undone."))),
            Some((why, d)) => {
                let n = |k: &str| d[k].as_u64().unwrap_or(0) as usize;
                let mut held = Vec::new();
                if n("liveInstances") > 0 {
                    let kids = if n("childInstances") > 0 { format!(" and {} they started", ui::plural(n("childInstances"), "subflow run")) } else { String::new() };
                    held.push(warn(0, format!("{} ({} running, {} waiting){kids} will be cancelled and their resources released.", ui::plural(n("liveInstances"), "live run"), n("running"), n("waiting")), None));
                }
                for (k, r) in list(d, "referencedBy").iter().enumerate() {
                    let called = r.as_str().or(r["name"].as_str()).or(r["slug"].as_str()).unwrap_or_default();
                    let place = list(r, "in").iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" and ");
                    held.push(warn(k + 1, format!("{called} runs it from its {}. That step will fail until you change it.", if place.is_empty() { "definition" } else { &place }), r["id"].as_str().map(str::to_string)));
                }
                col()
                    .gap(px(12.))
                    .child(words(why.clone()))
                    .child(col().gap(px(6.)).p(px(12.)).rounded(px(10.)).bg(c.warning.opacity(0.08)).children(held))
                    .child(words("Deleting also removes its versions, run history, calls log and notifications. This cannot be undone.".into()))
            }
        };
        sheet(i!("trash"), c.destructive, if self.held.is_some() { format!("{name} is still in use") } else { "Delete workflow?".into() }, &c)
            .child(body)
            .child(
                row()
                    .justify_end()
                    .gap(px(8.))
                    .child(button("keep", "Cancel").look(Look::Ghost).dim(Dim::Md).disabled(self.busy).on_click(|_, window, cx| float::close(window, cx)))
                    .child(button("delete-now", if self.held.is_some() { "Delete anyway" } else { "Delete" }).look(Look::Danger).dim(Dim::Md).busy(self.busy).on_click(cx.listener(|this, _, window, cx| this.delete(window, cx)))),
            )
    }
}
