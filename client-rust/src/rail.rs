//! The turns of a conversation as marks down its edge: a table of contents that is also a ruler. The
//! pointer on a mark grows it into the first words of what was asked, a click goes there. A finger
//! has it on the other side, slides along it and is shown each turn as it passes.

use crate::{
    fold::{Item, Kind, Role},
    motion::{self, MORPH},
    platform, prefs,
    theme::{colors, px},
    thread::ThreadView,
    ui::{self, col, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{cell::Cell, rc::Rc};

/// How far a mark stands from the edge, and how long the one under the pointer grows. Together they
/// stay inside the margin the text leaves, so no mark is ever drawn over a word.
const EDGE: f32 = 4.;
const LEAN: f32 = 11.;

#[derive(Default)]
pub struct Rail {
    ticks: Rc<Vec<Tick>>,
    /// How many items the marks were read from.
    read: usize,
    over: Option<usize>,
    /// The one under a finger that is held on it.
    held: Option<usize>,
    place: Rc<Cell<Bounds<Pixels>>>,
}

struct Tick {
    id: String,
    words: SharedString,
    long: f32,
}

/// What was asked, without the passages it quotes and what a send adds to it.
fn first_words(text: &str) -> String {
    if let Some(told) = crate::tools::notice(text) {
        return told.summary;
    }
    let line = text.lines().map(|l| l.strip_prefix('>').map_or(l, |l| l.strip_prefix(' ').unwrap_or(l)).trim()).find(|l| !l.is_empty() && !l.starts_with('<')).unwrap_or("");
    line.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(90).collect()
}

fn asked(item: &Item) -> Option<&str> {
    match &item.kind {
        Kind::Text { role: Role::User, text, .. } if item.parent_id.is_none() => Some(text),
        _ => None,
    }
}

impl ThreadView {
    fn read_rail(&mut self, cx: &App) {
        let items = &self.live.read(cx).data.items;
        if self.rail_.read == items.len() {
            return;
        }
        self.rail_.read = items.len();
        self.rail_.ticks = Rc::new(items.iter().filter_map(|i| {
            let text = asked(i)?;
            let words = first_words(text);
            Some(Tick { id: i.id.clone(), words: if words.is_empty() { "no text".into() } else { words.into() }, long: 3. + (text.chars().count() as f32 / 90.).round().min(4.) })
        }).collect());
    }

    /// What the agent said to it, as far as a glance goes.
    fn answered(&self, id: &str, cx: &App) -> String {
        let items = &self.live.read(cx).data.items;
        let Some(at) = items.iter().position(|i| i.id == id) else { return String::new() };
        items[at + 1..].iter().take_while(|i| asked(i).is_none()).filter_map(|i| match &i.kind {
            Kind::Text { role: Role::Agent, text, .. } if i.parent_id.is_none() => Some(text.trim()),
            _ => None,
        }).collect::<Vec<_>>().join(" ").split_whitespace().take(40).collect::<Vec<_>>().join(" ")
    }

    fn tick_at(&self, y: Pixels) -> Option<usize> {
        let (b, count) = (self.rail_.place.get(), self.rail_.ticks.len());
        if count == 0 || b.size.height <= gpui_kit::px(0.) {
            return None;
        }
        let pitch = pitch(count, b.size.height);
        let from = b.top() + (b.size.height - pitch * count as f32) / 2.;
        Some((((y - from) / pitch).floor().max(0.) as usize).min(count - 1))
    }

    pub fn turn_rail(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !prefs::get(cx).turn_rail {
            return None;
        }
        self.read_rail(cx);
        let ticks = self.rail_.ticks.clone();
        // One mark is a dot. Two is the first thread somebody could be lost in.
        if ticks.len() < 2 {
            return None;
        }
        let c = colors(cx);
        let finger = ui::narrow();
        let view = self.place.get().size.height;
        let tall = (view * 0.7).min(px(448.));
        // Text that is beside it can still be picked from its first letter on.
        let gutter = ((self.place.get().size.width - crate::theme::chat_width()) / 2. + px(16.)).clamp(px(16.), px(24.));
        let on = self.rail_.held.or(self.rail_.over).filter(|n| *n < ticks.len());
        let seen = motion::follow("rail-seen", if on.is_some() { 1. } else { 0.6 }, motion::QUICK, window, cx);
        // The marks near the pointer lean out towards it.
        let reach = motion::follow("rail-reach", if on.is_some() { 1. } else { 0. }, MORPH, window, cx).max(0.);
        let at = motion::follow("rail-at", on.unwrap_or(0) as f32, if self.rail_.over.is_some() || self.rail_.held.is_some() { motion::GLIDE } else { motion::AT_ONCE }, window, cx);
        let (place, count) = (self.rail_.place.clone(), ticks.len());
        let longs: Vec<f32> = ticks.iter().map(|t| t.long).collect();
        let (quiet, loud) = (c.muted_fg.opacity(0.45 * seen / 0.6), c.foreground);
        let strip = canvas(
            move |bounds, _, _| place.set(bounds),
            move |bounds, _, window, _| {
                let pitch = pitch(count, bounds.size.height);
                let from = bounds.top() + (bounds.size.height - pitch * count as f32) / 2.;
                for (n, long) in longs.iter().enumerate() {
                    let near = (1. - (n as f32 - at).abs() / 4.).max(0.) * reach;
                    let long = px(long + (LEAN - long) * near * near);
                    let y = from + pitch * (n as f32 + 0.5);
                    let x = if finger { bounds.right() - px(EDGE) - long } else { bounds.left() + px(EDGE) };
                    let tone = if on == Some(n) { loud } else { ui::blend(quiet, loud, near * 0.6) };
                    let thick = px(2.).min(pitch * 0.7);
                    window.paint_quad(fill(Bounds::new(point(x, y - thick / 2.), size(long, thick)), tone).corner_radii(thick / 2.));
                }
            },
        )
        .size_full();
        let band = div()
            .id("turn-rail")
            .absolute()
            .top((view - tall) / 2.)
            .h(tall)
            .map(|d| if finger { d.right_0().w(px(24.)) } else { d.left_0().w(gutter) })
            .cursor_pointer()
            .child(strip)
            .on_mouse_move(cx.listener(move |this, e: &MouseMoveEvent, _, cx| {
                let n = this.tick_at(e.position.y);
                let was = (this.rail_.over, this.rail_.held);
                if finger { if this.rail_.held.is_some() { this.rail_.held = n } } else { this.rail_.over = n }
                if was != (this.rail_.over, this.rail_.held) {
                    cx.notify();
                }
            }))
            .on_hover(cx.listener(|this, on: &bool, _, cx| {
                if !on && this.rail_.over.take().is_some() {
                    cx.notify();
                }
            }))
            .on_mouse_down(MouseButton::Left, cx.listener(move |this, e: &MouseDownEvent, window, cx| {
                window.prevent_default();
                cx.stop_propagation();
                if finger {
                    this.rail_.held = this.tick_at(e.position.y);
                    cx.notify();
                }
            }))
            .on_mouse_up(MouseButton::Left, cx.listener(|this, e: &MouseUpEvent, _, cx| {
                this.rail_.held = None;
                if let Some(id) = this.tick_at(e.position.y).and_then(|n| this.rail_.ticks.get(n)).map(|t| t.id.clone()) {
                    this.go_to_turn(&id, cx);
                }
            }))
            .on_mouse_up_out(MouseButton::Left, cx.listener(|this, e: &MouseUpEvent, _, cx| {
                // A finger wanders off the strip while it slides, and lets go wherever it is.
                if this.rail_.held.take().is_some() && let Some(id) = this.tick_at(e.position.y).and_then(|n| this.rail_.ticks.get(n)).map(|t| t.id.clone()) {
                    this.go_to_turn(&id, cx);
                }
            }));
        let pitch_ = pitch(count, tall);
        let y = (view - tall) / 2. + (tall - pitch_ * count as f32) / 2. + pitch_ * (at + 0.5);
        let said = on.map(|n| (n, &ticks[n]));
        let room = (f32::from(self.place.get().size.width) / crate::theme::scale() - 48.).clamp(96., 352.);
        let words = said.map(|(n, t)| {
            let rtl = gpui_kit::reads_rtl(&t.words);
            if finger {
                let reply = self.answered(&t.id, cx);
                let part = |text: String| { let rtl = gpui_kit::reads_rtl(&text); div().w_full().when(rtl, |d| d.text_right()).line_clamp(3).child(text) };
                col().absolute().right(px(40.)).top(y - px(60.)).w(px(256.)).max_w(px(room - 20.)).gap(px(4.)).p(px(12.)).rounded(px(16.)).bg(c.popover).shadow(ui::shadow_float(&c)).text_size(px(14.)).line_height(px(20.))
                    .child(div().text_size(px(12.)).text_color(c.muted_fg).font_weight(FontWeight::MEDIUM).child(format!("Turn {} of {count}", n + 1)))
                    .child(part(t.words.to_string()).font_weight(FontWeight::MEDIUM))
                    .when(!reply.is_empty(), |d| d.child(part(reply).text_color(c.muted_fg)))
                    .into_any_element()
            } else {
                // It grows out of its mark, so it starts as wide as one.
                let natural = (t.words.chars().count() as f32 * 7. + 50.).min(room);
                let wide = LEAN + 2. + (motion::follow("rail-wide", natural, MORPH, window, cx) - LEAN - 2.) * reach.min(1.);
                div().absolute().left(px(EDGE - 1.)).top(y - px(13.)).h(px(26.)).w(px(wide)).rounded(px(13.)).overflow_hidden().bg(c.popover).shadow(ui::shadow_float(&c)).opacity(reach.min(1.))
                    .child(row().h(px(26.)).w(px(natural)).px(px(10.)).gap(px(8.)).when(rtl, |d| d.flex_row_reverse()).text_size(px(12.5)).font_weight(FontWeight::MEDIUM).child(div().flex_shrink_0().text_color(c.muted_fg).child((n + 1).to_string())).child(div().min_w_0().truncate().child(t.words.clone())))
                    .into_any_element()
            }
        });
        Some(div().absolute().inset_0().child(band).children(words).into_any_element())
    }

    /// Glide to what was asked, and ring it once it is there.
    pub fn go_to_turn(&mut self, id: &str, cx: &mut Context<Self>) {
        self.seeking = Some((Default::default(), id.to_string(), platform::now_ms()));
        cx.notify();
    }

    /// One frame of the way to a turn.
    pub fn seek_turn(&mut self, window: &mut Window) {
        let Some((clock, id, since)) = &mut self.seeking else { return };
        let Some(row) = self.rows.iter().position(|r| r.id == *id) else {
            self.seeking = None;
            return;
        };
        let view = self.list.viewport_bounds();
        let lead = view.size.height * 0.6;
        let arrive = |this: &mut Option<(String, i64)>, id: &str| *this = Some((id.to_string(), platform::now_ms()));
        self.list.set_follow_mode(FollowMode::Normal);
        let goal = view.top() + px(56.) + self.cover;
        match self.list.bounds_for_item(row).map(|b| b.top() - goal) {
            Some(off) if off.abs() <= lead * 2. => {
                let step = if motion::calm() { off } else { off * (1. - (-clock.tick().max(0.008) / 0.09).exp()) };
                let done = off.abs() < gpui_kit::px(1.) || platform::now_ms() - *since > 1_600;
                // At the end of what there is, nothing moves any more.
                let left = self.list.max_offset_for_scrollbar().y + self.list.scroll_px_offset_for_scrollbar().y;
                if done || off > gpui_kit::px(0.) && left < gpui_kit::px(1.) {
                    let id = id.clone();
                    arrive(&mut self.rung, &id);
                    self.seeking = None;
                } else {
                    self.list.scroll_by(if step.abs() < gpui_kit::px(0.5) { off } else { step });
                }
            }
            // Far away: stand a little over half a view short of it, on the side it was come from.
            off => {
                let above = off.map_or(row < self.list.logical_scroll_top().item_ix, |o| o < gpui_kit::px(0.));
                clock.stop();
                self.list.scroll_to(ListOffset { item_ix: row, offset_in_item: if above { lead } else { -lead } });
            }
        }
        window.request_animation_frame();
    }

    /// The ring round a turn that was gone to, while it spreads.
    pub fn ringing(&self, id: &str, window: &Window, cx: &App) -> Vec<BoxShadow> {
        let Some(t) = self.rung.as_ref().filter(|(rung, _)| rung == id).map(|(_, at)| (platform::now_ms() - at) as f32 / 720.).filter(|t| *t < 1.) else { return Vec::new() };
        window.request_animation_frame();
        let t = ui::ease_out(t);
        vec![BoxShadow::new(px(0.), px(0.), colors(cx).ring.opacity(0.6 * (1. - t))).spread_radius(px(9. * t))]
    }
}

/// How far one mark is from the next: closer together when they would not all fit.
fn pitch(count: usize, tall: Pixels) -> Pixels {
    px(if ui::narrow() { 6. } else { 4. }).min(tall / count.max(1) as f32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_turn_is_known_by_what_was_asked() {
        assert_eq!(first_words("> a passage\n\nWhat  is\tthis?"), "a passage");
        assert_eq!(first_words("<task>\n\n  Fix the   bug"), "Fix the bug");
        assert_eq!(first_words(""), "");
    }
}
