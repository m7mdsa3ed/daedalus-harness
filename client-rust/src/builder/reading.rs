//! The panels that read the draft back: its outline, its state key by key, and its versions.

use super::{
    bits::{eyebrow, hint, mono},
    form::{self, Style, small},
    ink::Ink,
    model::{self, text},
    outline::{self, Line, Placed},
    state::Builder,
    structure::Use,
};
use crate::{
    chips::press,
    i,
    store::Tone,
    theme::{MONO, colors, px},
    ui::{self, Look, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::rc::Rc;

// ---- the outline ----

pub struct Outline {
    builder: Entity<Builder>,
    notes: bool,
    /// How far it is scrolled.
    along: ScrollHandle,
}

impl Outline {
    pub fn new(builder: &Entity<Builder>, cx: &mut Context<Self>) -> Self {
        cx.observe(builder, |_, _, cx| cx.notify()).detach();
        Self { builder: builder.clone(), notes: true, along: ScrollHandle::new() }
    }

    fn line(&self, n: usize, p: &Placed, picked: Option<&str>, ink: &Ink, cx: &mut Context<Self>) -> press::Entry {
        let c = ink.c;
        let base = div().pl(px(p.depth as f32 * 14.));
        let to = |card: String| {
            cx.listener(move |t: &mut Self, _: &ClickEvent, _: &mut Window, cx: &mut Context<Self>| {
                t.builder.update(cx, |b, cx| {
                    b.select(Some(card.clone()), cx);
                    b.show_cards(vec![card.clone()], cx)
                })
            })
        };
        let line = |id: &'static str| row().id((id, n)).items_start().gap(px(8.)).px(px(6.)).py(px(4.)).rounded(px(6.));
        match &p.line {
            Line::Start { kind, id, title, text } => {
                // A trigger has a card to go to; the rest are changed under Events.
                let goes = *kind == "trigger";
                let words = col().min_w_0().gap(px(2.)).child(eyebrow(title.clone(), ink).text_size(px(9.5))).child(div().text_size(px(12.5)).line_height(px(18.)).child(if text.is_empty() { id.clone() } else { text.clone() }));
                let (base, line) = (base.pt(px(8.)), line("start").child(words));
                if goes { press::row_in(model::trigger_card(id), line.cursor_pointer().hover(move |s| s.bg(c.hover)).on_click(to(model::trigger_card(id))), move |line| base.child(line).into_any_element()) } else { press::still(base.child(line)) }
            }
            Line::Step { id, number, title, text, kind, notes } => {
                let on = picked == Some(id);
                press::row_in(
                    id.clone(),
                    line("step")
                        .cursor_pointer()
                        .map(|d| if on { d.bg(ink.accent_soft) } else { d.hover(move |s| s.bg(c.hover)) })
                        .child(div().flex_shrink_0().w(px(20.)).text_right().font_family(MONO).text_size(px(11.)).line_height(px(18.)).text_color(c.muted_fg).child(number.to_string()))
                        .child(
                            col()
                                .min_w_0()
                                .gap(px(2.))
                                .child(div().text_size(px(12.5)).line_height(px(17.)).font_weight(FontWeight::MEDIUM).child(title.clone()))
                                .child(if text.is_empty() { div().text_size(px(11.)).text_color(c.muted_fg).child(kind.clone()) } else { div().text_size(px(12.)).line_height(px(17.)).text_color(ink.soft).child(text.clone()) })
                                .when(self.notes && !notes.is_empty(), |d| d.child(div().text_size(px(11.5)).line_height(px(17.)).text_color(c.muted_fg).child(notes.clone()))),
                        )
                        .on_click(to(id.clone())),
                    move |line| base.child(line).into_any_element(),
                )
            }
            Line::Branch { label, error, .. } => press::still(base.child(row().gap(px(6.)).px(px(6.)).pt(px(4.)).text_size(px(11.5)).child(icon(i!("corner-down-right"), 12., c.muted_fg)).child(div().px(px(4.)).rounded(px(4.)).font_weight(FontWeight::MEDIUM).map(|d| if *error { d.bg(c.destructive.opacity(0.12)).text_color(c.destructive) } else { d.bg(c.muted).text_color(ink.soft) }).child(label.clone())))),
            Line::Jump { id, number, title, back } => press::row_in(
                format!("jump-{n}"),
                line("jump")
                    .items_center()
                    .gap(px(6.))
                    .py(px(2.))
                    .text_size(px(11.5))
                    .text_color(c.muted_fg)
                    .cursor_pointer()
                    .hover(move |s| s.bg(c.hover).text_color(c.foreground))
                    .child(icon(if *back { i!("corner-left-up") } else { i!("move-right") }, 12., c.muted_fg))
                    .child(div().min_w_0().child(format!("{} {number} {title}", if *back { "back to" } else { "continues at" })))
                    .on_click(to(id.clone())),
                move |line| base.child(line).into_any_element(),
                ),
            Line::Stop { ports, .. } => press::still(base.child(div().px(px(6.)).py(px(2.)).text_size(px(11.5)).text_color(c.muted_fg).child(outline::stop_text(ports)))),
        }
    }
}

impl Render for Outline {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        let (def, types, picked) = {
            let b = self.builder.read(cx);
            (b.def().clone(), b.types.clone(), b.selected.clone())
        };
        let focused = self.builder.update(cx, |b, _| b.focused_section());
        let lines = outline::build(&def, &types);
        let steps = |l: &[Placed]| l.iter().filter(|p| matches!(p.line, Line::Step { .. })).count();
        let count = steps(&lines);
        let said = outline::as_text(&lines);
        let keys = row()
            .gap(px(2.))
            .child(small("notes", i!("sticky-note"), if self.notes { "Hide the notes" } else { "Show each step's note" }).when(self.notes, |b| b.tint(c.foreground)).on_click(cx.listener(|t, _, _, cx| {
                t.notes = !t.notes;
                cx.notify();
            })))
            .child(small("copy-outline", i!("copy"), "Copy as text").on_click(cx.listener(move |t, _, _, cx| {
                cx.write_to_clipboard(ClipboardItem::new_string(said.clone()));
                t.builder.update(cx, |b, cx| b.say(Tone::Success, "Outline copied", "", cx));
            })));
        let body = form::section(format!("Outline \u{b7} {}", ui::plural(count, "step")), "The flow read top to bottom: what starts it, each step in order, every branch under the step that makes it. Click a line to find it on the canvas.", Some(keys.into_any_element()), &ink);
        let body = if lines.is_empty() {
            body.child(hint("Nothing to read yet: add a trigger and a step.", &ink))
        } else if let Some(groups) = outline::groups(&lines, &def) {
            let mut n = 0;
            let mut parts = Vec::new();
            for (nth, g) in groups.iter().enumerate() {
                let section = g.section.clone();
                let tone = section.as_ref().map_or(c.muted_fg, |s| ink.paint(&s.paint));
                let on = section.as_ref().is_some_and(|s| focused.as_deref() == Some(&s.id));
                let head = row()
                    .min_h(px(28.))
                    .px(px(8.))
                    .gap(px(6.))
                    .rounded(px(7.))
                    .border_1()
                    .border_color(c.border)
                    .bg(crate::theme::mix(tone, 8., c.card))
                    .text_size(px(11.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(ink.soft)
                    .when(section.is_some(), |d| d.child(div().size(px(8.)).rounded_full().bg(tone)))
                    .child(div().min_w_0().truncate().child(g.title.clone()))
                    .when(g.counted, |d| d.child(mono(steps(&g.lines).to_string()).font_weight(FontWeight::NORMAL).text_color(c.muted_fg)))
                    .child(div().flex_1())
                    .when_some(section, |d, s| {
                        d.child(ui::button(SharedString::from(format!("focus-{}", s.id)), if on { "Show all" } else { "Focus" }).look(Look::Ghost).glyph(i!("focus")).h(px(20.)).text_size(px(10.5)).when(on, |b| b.bg(ink.accent_soft).tint(c.foreground)).on_click(cx.listener(move |t, _, _, cx| t.builder.update(cx, |b, cx| b.focus_section((!on).then(|| s.id.clone()), cx)))))
                    });
                let mut rows = Vec::new();
                for l in &g.lines {
                    n += 1;
                    rows.push(self.line(n, l, picked.as_deref(), &ink, cx));
                }
                parts.push(col().gap(px(4.)).child(head).child(press::rows(("outline-part", nth), rows).gap(px(4.)).along(&self.along)));
            }
            body.children(parts)
        } else {
            let rows: Vec<press::Entry> = lines.iter().enumerate().map(|(n, l)| self.line(n, l, picked.as_deref(), &ink, cx)).collect();
            body.child(press::rows("outline-lines", rows).gap(px(2.)).along(&self.along))
        };
        div().id("outline").size_full().overflow_y_scroll().track_scroll(&self.along).child(body)
    }
}

// ---- the state ----

pub struct States {
    builder: Entity<Builder>,
    query: String,
    along: ScrollHandle,
}

impl States {
    pub fn new(builder: &Entity<Builder>, cx: &mut Context<Self>) -> Self {
        cx.observe(builder, |_, _, cx| cx.notify()).detach();
        Self { builder: builder.clone(), query: String::new(), along: ScrollHandle::new() }
    }

    fn uses(&self, title: &'static str, none: &'static str, all: &[Use], ink: &Ink, cx: &mut Context<Self>) -> Div {
        let c = ink.c;
        col().gap(px(2.)).child(eyebrow(title, ink).text_size(px(10.))).when(all.is_empty(), |d| d.child(div().text_size(px(11.)).italic().text_color(c.muted_fg).child(none))).child(press::rows(title, all.iter().enumerate().map(|(n, u)| {
            let (step, card) = (u.step.clone(), u.card.clone());
            let own = SharedString::from(n.to_string());
            let line = row()
                .id((title, n))
                .gap(px(6.))
                .px(px(4.))
                .py(px(2.))
                .rounded(px(5.))
                .text_size(px(11.5))
                .text_color(ink.soft)
                .child(div().min_w_0().truncate().child(u.name.clone()))
                .children(u.place.clone().map(|p| div().min_w_0().truncate().text_size(px(10.)).text_color(c.muted_fg).child(p)));
            match card {
                Some(card) => press::row(own, line.cursor_pointer().hover(move |s| s.bg(c.hover).text_color(c.foreground)).on_click(cx.listener(move |t, _, _, cx| {
                        t.builder.update(cx, |b, cx| {
                            if let Some(step) = &step {
                                b.select(Some(step.clone()), cx);
                            }
                            b.show_cards(vec![card.clone()], cx)
                        })
                    }))),
                None => press::still(line),
            }
        })).gap(px(2.)).along(&self.along))
    }
}

impl Render for States {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        let (usage, active) = self.builder.update(cx, |b, _| (b.usage(), b.active_key()));
        let needle = self.query.trim().to_lowercase();
        let found = |k: &&super::structure::StateKey| needle.is_empty() || k.key.to_lowercase().contains(&needle) || k.writes.iter().chain(&k.reads).any(|u| u.name.to_lowercase().contains(&needle));
        let mut shared = usage.shared.clone();
        shared.dedup();
        shared.retain(|s| !s.is_empty());
        let about = format!("{} this signal keeps in a run's state. Pick one to see its steps on the canvas.{}", ui::plural(usage.keys.len(), "key"), if shared.is_empty() { String::new() } else { format!(" It shares its state with {}: those can write any key.", shared.join(", ")) });
        let this = cx.entity();
        let filter = form::line("state-filter", &self.query, Style::hint("Filter: a key or a step").small(), Rc::new(move |s, _, cx| this.update(cx, |t, cx| {
            t.query = s;
            cx.notify();
        })), &ink, window, cx);
        let rows: Vec<press::Entry> = usage
            .keys
            .iter()
            .filter(found)
            .map(|k| {
                let on = active.as_deref() == Some(&k.key);
                let key = k.key.clone();
                let count = |n: usize, one: &str, none: &str| if n == 0 { none.to_string() } else { ui::plural(n, one) };
                let body = on.then(|| col().gap(px(10.)).py(px(10.)).pr(px(12.)).pl(px(36.)).bg(c.muted.opacity(0.3)).child(self.uses("Written by", "No step here writes it.", &k.writes, &ink, cx)).child(self.uses("Read by", "No step here reads it.", &k.reads, &ink, cx)));
                press::row_in(
                        k.key.clone(),
                        row()
                            .id(SharedString::from(format!("key-{key}")))
                            .relative()
                            .px(px(12.))
                            .py(px(7.))
                            .gap(px(8.))
                            .cursor_pointer()
                            .map(|d| if on { d.bg(ink.accent_soft.opacity(ink.accent_soft.a * 0.55)).child(div().absolute().left_0().top(px(6.)).bottom(px(6.)).w(px(2.)).rounded_full().bg(c.primary)) } else { d.hover(move |s| s.bg(c.hover)) })
                            .child(form::arrow(on, 14., &ink))
                            .child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(px(12.)).child(k.key.clone()))
                            .child(div().id(SharedString::from(format!("writes-{key}"))).flex_shrink_0().text_size(px(10.5)).text_color(if k.writes.is_empty() { c.warning } else { ink.soft }).when(k.writes.is_empty(), |d| d.tooltip(ui::tip_of("No step of this signal writes it: it comes from the input, a signal it shares state with, or nowhere."))).child(count(k.writes.len(), "write", "not written here")))
                            .child(div().flex_shrink_0().w(px(56.)).text_right().text_size(px(10.5)).text_color(c.muted_fg).child(count(k.reads.len(), "read", "not read")))
                            .on_click(cx.listener(move |t, _, _, cx| t.builder.update(cx, |b, cx| b.focus_key((!on).then(|| key.clone()), cx)))),
                        move |line| col().border_b_1().border_color(c.border).child(line).children(body).into_any_element(),
                    )
            })
            .collect();
        let none = rows.is_empty();
        col()
            .size_full()
            .child(col().flex_shrink_0().gap(px(8.)).p(px(12.)).border_b_1().border_color(c.border).child(filter).child(hint(about, &ink).text_size(px(11.)).line_height(px(15.))))
            .child(div().id("state-keys").flex_1().min_h_0().overflow_y_scroll().track_scroll(&self.along).child(press::rows("state-rows", rows).along(&self.along)).when(none, |d| d.child(div().p(px(16.)).child(hint(if usage.keys.is_empty() { "No step writes or reads state yet." } else { "Nothing matches the filter." }, &ink)))))
    }
}

// ---- the versions ----

pub struct Versions {
    builder: Entity<Builder>,
}

impl Versions {
    pub fn new(builder: &Entity<Builder>, cx: &mut Context<Self>) -> Self {
        cx.observe(builder, |_, _, cx| cx.notify()).detach();
        Self { builder: builder.clone() }
    }
}

impl Render for Versions {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        let b = self.builder.read(cx);
        let (all, active) = (b.versions().to_vec(), b.signal()["activeVersionId"].clone());
        let rows: Vec<AnyElement> = all
            .iter()
            .enumerate()
            .map(|(n, v)| {
                let live = v["id"] == active;
                let own = v.clone();
                let note = text(v, "note").to_string();
                div()
                    .relative()
                    .py(px(8.))
                    .child(div().absolute().left(px(-22.)).top(px(14.)).size(px(11.)).rounded_full().border_2().border_color(c.card).bg(if live { c.primary } else { ink.line_strong }))
                    .child(row().gap(px(8.)).child(div().text_size(px(14.)).font_weight(FontWeight::SEMIBOLD).child(format!("v{}", v["version"]))).when(live, |d| d.child(form::pill("live", "active", &ink))).child(div().flex_1()).child(button(("restore", n), "Restore to draft").look(Look::Outline).glyph(i!("rotate-ccw")).text_size(px(12.)).on_click(cx.listener(move |t, _, _, cx| t.builder.update(cx, |b, cx| b.restore(&own, cx))))))
                    .child(hint(ui::time::stamp(v["createdAt"].as_i64().unwrap_or(0)), &ink))
                    .when(!note.is_empty(), |d| d.child(div().text_size(px(12.)).line_height(px(17.)).text_color(ink.soft).child(note)))
                    .into_any_element()
            })
            .collect();
        let none = rows.is_empty();
        div().id("versions").size_full().overflow_y_scroll().child(
            form::section("Versions", "Publishing freezes the draft as a version. Running instances keep the version they started on.", None, &ink).when(none, |d| d.child(hint("Not published yet.", &ink))).when(!none, |d| d.child(col().ml(px(6.)).pl(px(16.)).border_l_1().border_color(c.border).children(rows))),
        )
    }
}
