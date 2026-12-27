//! One notice of a signal: what its Notify step sent and nothing else. The run that sent it, with
//! every step and what the step attached for whoever looks into it, is one press away.

use super::{
    kit::{self, Head, Tone, Width},
    read_notice, run_of, signal,
    words::{stamp, text},
};
use crate::{
    coming,
    dock::go,
    i,
    pages::fetch,
    route::Route,
    store::store,
    theme::{colors, px},
    ui::{self, Dim, Look, button, col, icon, row},
};
use gpui_kit::*;
use std::rc::Rc;

/// It reaches further back than the whole inbox, whose newest rows are shared with every thread.
const LIST: &str = "/api/notifications?source=signal";

pub struct Notice {
    id: String,
    width: Width,
    /// The list was read for this page, and not only found as an earlier one left it.
    asked: bool,
    /// It was said to be read from here: a tap on the phone comes past no row that says it.
    marked: bool,
}

impl Notice {
    pub fn new(id: String, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { id, width: Width::default(), asked: false, marked: false }
    }
}

impl Render for Notice {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let narrow = self.width.narrow();
        let back: kit::Act = Rc::new(|e, window, cx| go(Route::Inbox, e, window, cx));
        let notes = fetch(LIST, cx);
        let found = notes.as_ref().and_then(|n| n["items"].as_array()?.iter().find(|n| n["id"] == *self.id).cloned());
        let Some(n) = found else {
            let head = kit::header(Head { title: "Notification".into(), back: Some(back), ..Default::default() }, narrow, &c);
            let settled = store(cx).read(cx).peek(LIST).is_some_and(|q| q.value.is_some() && !q.loading && !q.wants());
            let gone = settled && self.asked;
            if notes.is_none() {
                self.asked = true;
            } else if settled && !self.asked {
                // The list may be from before this one was sent.
                self.asked = true;
                cx.defer(|cx| store(cx).update(cx, |s, cx| s.invalidate(&[LIST], cx)));
            }
            let body = kit::unread("Couldn't read the notification", LIST, cx).unwrap_or_else(|| {
                if gone { kit::nothing(Some(i!("bell")), "This notification is no longer in the inbox.", None, &c) } else { coming::prose("notice-coming", &c).into_any_element() }
            });
            return kit::frame("notice", &self.width, vec![head, body]);
        };
        if n["read"] != true && !self.marked {
            self.marked = true;
            let id = self.id.clone();
            cx.defer(move |cx| read_notice(Some(&id), cx));
        }
        let (r, at) = (&n["ref"], n["createdAt"].as_i64().unwrap_or(0));
        let mut facts = Vec::new();
        match n["level"].as_str() {
            Some("error") => facts.push(kit::status("Error", Tone::Bad, true, &c).into_any_element()),
            Some("warn") => facts.push(kit::status("Warning", Tone::Warn, true, &c).into_any_element()),
            _ => {}
        }
        if r["dryRun"] == true {
            facts.push(kit::status("Dry run", Tone::Info, false, &c).into_any_element());
        }
        facts.push(row().id("notice-signal").gap(px(6.)).child(icon(i!("radio-tower"), 14., c.muted_fg)).child(r["signalName"].as_str().unwrap_or("Signal").to_string()).tooltip(ui::tip_of("Signal")).into_any_element());
        facts.push(div().id("notice-at").tooltip(ui::tip_of(stamp(at))).child(ui::time::age(at)).into_any_element());
        // A notice raised outside a signal has an empty one.
        let source = r["signalId"].as_str().filter(|id| !id.is_empty()).map(|id| match r["runId"].as_str() {
            Some(run) => ("View run", run_of(id, run)),
            None => ("View signal", signal(id)),
        });
        let actions = source
            .into_iter()
            .map(|(label, to)| button("notice-source", label).look(Look::Outline).dim(Dim::Md).glyph(i!("workflow")).on_click(move |e, window, cx| go(to.clone(), e, window, cx)).into_any_element())
            .collect();
        let title = n["title"].as_str().filter(|t| !t.is_empty()).unwrap_or("Notification").to_string();
        let head = kit::header(Head { title: title.into(), back: Some(back), facts, actions, ..Default::default() }, narrow, &c);
        let said = text(&n["body"]);
        let body = if said.trim().is_empty() {
            div().text_size(px(14.)).line_height(px(22.)).text_color(c.muted_fg).child("This notification has no text beyond its title.").into_any_element()
        } else {
            let marks: crate::asides::Marks = (Vec::new(), Rc::new(|_, _, _, _| {}));
            col().w_full().min_w_0().text_size(px(14.)).line_height(px(22.)).child(crate::openui::answer(&format!("notice-{}", self.id), &said, false, None, &marks, window, cx)).into_any_element()
        };
        kit::frame("notice", &self.width, vec![head, body])
    }
}
