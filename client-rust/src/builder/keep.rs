//! Keeping a walk or a run as a scenario: its name, what it is for, whether how it ends is checked,
//! and what came of saving it.

use super::{
    bits::hint,
    dialogs::tick,
    form::{self, Style, section},
    ink::Ink,
    model::text,
    path::saved_report,
    start::part,
    state::Builder,
};
use crate::{
    chips::press,
    i,
    store::{Tone, store},
    theme::{colors, px},
    ui::{self, Look, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::rc::Rc;

/// What the two are said with.
pub struct Words {
    pub title: &'static str,
    pub about: &'static str,
    pub check: &'static str,
    pub button: &'static str,
    pub glyph: ui::Glyph,
    /// What it is that replays, or does not.
    pub what: &'static str,
    pub same: &'static str,
    pub other: &'static str,
    pub strong: bool,
}

/// Sends the name, the description and whether to check the end.
pub type Send = Rc<dyn Fn(Value, &mut App) -> Task<Result<Value, String>>>;

pub struct Keep {
    builder: Entity<Builder>,
    words: &'static Words,
    send: Send,
    name: String,
    about: String,
    expect: bool,
    /// Why its end cannot be checked, while it cannot.
    pub open_end: Option<String>,
    pub ready: bool,
    busy: bool,
    saved: Option<Value>,
    failure: Option<String>,
}

impl Keep {
    pub fn new(builder: &Entity<Builder>, words: &'static Words, name: String, send: Send) -> Self {
        Self { builder: builder.clone(), words, send, name, about: String::new(), expect: true, open_end: None, ready: true, busy: false, saved: None, failure: None }
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        let mut said = json!({"name": self.name.trim(), "expect": self.expect && self.open_end.is_none()});
        if !self.about.trim().is_empty() {
            said["description"] = json!(self.about.trim());
        }
        (self.busy, self.failure) = (true, None);
        cx.notify();
        let (send, builder, what) = (self.send.clone(), self.builder.clone(), self.words.what);
        // What it sends is read off the panel this stands in, which may be drawing it now.
        cx.spawn(async move |this, cx| {
            let call = cx.update(|cx| send(said, cx));
            let result = call.await;
            let _ = this.update(cx, |t, cx| {
                t.busy = false;
                cx.notify();
                match result {
                    Ok(v) => {
                        let name = text(&v["simulation"], "name").to_string();
                        let scenarios = format!("{}/simulations", builder.read(cx).path());
                        store(cx).update(cx, |s, cx| {
                            s.invalidate(&[&scenarios], cx);
                            if v["reproduces"] == true { s.toast(Tone::Success, &format!("Saved \"{name}\": it replays this {what}"), "", cx) } else { s.toast(Tone::Info, &format!("Saved \"{name}\", but it does not replay the same path"), "", cx) }
                        });
                        t.saved = Some(v);
                    }
                    // A draft that changed under a walk says what to do in words, so it stands by the button.
                    Err(why) => t.failure = Some(why),
                }
            });
        })
        .detach();
    }
}

impl Render for Keep {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let w = self.words;
        let id = cx.entity_id();
        let (a, b) = (cx.entity(), cx.entity());
        let name = form::line(format!("keep-name-{id}"), &self.name, Style::default().small(), Rc::new(move |s, _, cx| a.update(cx, |t, cx| {
            t.name = s.chars().take(120).collect();
            cx.notify();
        })), &ink, window, cx);
        let about = form::page(format!("keep-about-{id}"), &self.about, Style::hint("").small().rows(2, 6), Rc::new(move |s, _, cx| b.update(cx, |t, cx| {
            t.about = s.chars().take(1000).collect();
            cx.notify();
        })), &ink, window, cx);
        let shut = self.open_end.clone();
        let on = self.expect && shut.is_none();
        let check = row()
            .id("check-end")
            .items_start()
            .gap(px(8.))
            .text_size(px(12.))
            .line_height(px(17.))
            .text_color(ink.soft)
            .child(tick(on, &ink))
            .child(col().min_w_0().child(w.check).children(shut.clone().map(|why| hint(why, &ink))))
            .map(|d| if shut.is_some() { d.opacity(0.6) } else { press::stop(d, &ink.c).role(Role::CheckBox).aria_toggled(if on { Toggled::True } else { Toggled::False }).rounded(px(6.)).cursor_pointer().on_click(cx.listener(|t, _, _, cx| {
                t.expect = !t.expect;
                cx.notify();
            })) });
        let builder = self.builder.clone();
        let report = self.saved.as_ref().map(|v| saved_report(v, w.same, w.other, &ink, move |id, _, cx| builder.update(cx, |b, cx| b.open_scenario(id, cx))));
        section(w.title, w.about, None, &ink)
            .child(part("Name", name, "", &ink))
            .child(part("Description (optional)", about, "", &ink))
            .child(check)
            .child(row().child(button("keep", w.button).glyph(w.glyph).look(if w.strong { Look::Primary } else { Look::Outline }).busy(self.busy).disabled(!self.ready || self.name.trim().is_empty()).on_click(cx.listener(|t, _, _, cx| t.save(cx)))))
            .children(self.failure.clone().map(|why| trouble(why, &ink)))
            .children(report)
    }
}

/// What is in the way, in a line.
pub fn trouble(why: impl Into<SharedString>, ink: &Ink) -> Div {
    let tone = ink.c.destructive;
    row().items_start().gap(px(5.)).text_size(px(12.)).line_height(px(17.)).text_color(tone).child(div().pt(px(2.)).child(icon(i!("circle-alert"), 13., tone))).child(div().min_w_0().child(why.into()))
}
