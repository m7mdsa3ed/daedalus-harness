//! The turns of a conversation as marks down its edge: a table of contents that is also a ruler. The
//! pointer on a mark grows it into the first words of what was asked, a click goes there. A finger
//! has it on the other side, slides along it and is shown each turn as it passes.

use crate::{
    cursor,
    fold::{Item, Kind, Role},
    motion::{self, MORPH},
    platform, prefs,
    theme::{colors, px},
    thread::ThreadView,
    transcript::Row,
    ui::{self, col, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{cell::Cell, rc::Rc};

/// How far a mark stands from the edge, and how long the one under the pointer grows. Together they
/// stay inside the margin the text leaves, so no mark is ever drawn over a word.
const EDGE: f32 = 4.;
const LEAN: f32 = 11.;

/// How long the way to a turn may take, and when what is too far to travel is left out, in seconds.
const SEEK_MOST: f32 = 1.6;
const SEEK_SKIPS: f32 = 0.24;

/// On its way to a turn.
pub struct Seeking {
    clock: motion::Clock,
    id: String,
    spent: f32,
    skipped: bool,
}

/// Where a turn stands when it is gone to. A message stays there, if they do: any lower, and the one before it
/// would still stand over it.
fn lift(cover: Pixels, cx: &App) -> Pixels {
    cover + if prefs::get(cx).stick_message { px(crate::stuck::AIR + 1.) } else { px(56.) }
}

/// The turn before or after, of those that stand this far from where a turn is read. `on` is the one that is
/// being gone to already, so that pressing again goes one further.
fn turn_from(tops: &[f32], on: Option<usize>, by: isize) -> Option<usize> {
    match (on, by < 0) {
        (Some(n), true) => n.checked_sub(1),
        (Some(n), false) => Some(n + 1).filter(|n| *n < tops.len()),
        (None, true) => tops.iter().rposition(|t| *t < -2.),
        (None, false) => tops.iter().position(|t| *t > 2.),
    }
}

/// How far a page this tall moves in one frame, with `left` to go. It gathers speed, and slows at the end.
fn glide(left: f32, spent: f32, passed: f32, tall: f32) -> f32 {
    let start = (spent / 0.2).min(1.);
    let most = tall * 8. * start * start * (3. - 2. * start) * passed;
    let step = (left.abs() * (1. - (-passed / 0.13).exp())).min(most);
    // Less than a pixel is not seen, and would never arrive.
    step.max(0.5).min(left.abs()).copysign(left)
}

#[derive(Default)]
pub struct Rail {
    ticks: Rc<Vec<Tick>>,
    /// How many items and turns the marks were read from, and where what is held begins.
    read: (usize, usize, i64),
    over: Option<usize>,
    /// The one under a finger that is held on it.
    held: Option<usize>,
    /// The keyboard, and the turn it is on.
    keys: Option<FocusHandle>,
    at: Option<String>,
    place: Rc<Cell<Bounds<Pixels>>>,
}

struct Tick {
    id: String,
    words: SharedString,
    long: f32,
    /// Set for one from before what is held of the thread, with what was answered to it.
    away: Option<(Away, String)>,
}

/// A turn that is not held: where it is in the log, and what it is known by once it is here.
#[derive(Clone, PartialEq)]
pub struct Away {
    seq: i64,
    turn: String,
    words: SharedString,
}

fn spoken(text: &str) -> SharedString {
    let words = first_words(text);
    if words.is_empty() { "no text".into() } else { words.into() }
}

fn length(text: &str) -> f32 {
    3. + (text.chars().count() as f32 / 90.).round().min(4.)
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
        let d = &self.live.read(cx).data;
        let read = (d.items.len(), d.turns.len(), d.begins_at());
        if self.rail_.read == read {
            return;
        }
        self.rail_.read = read;
        let before = d.turns.iter().filter(|t| t.seq < read.2).map(|t| {
            let away = Away { seq: t.seq, turn: t.turn_id.clone(), words: spoken(&t.text) };
            Tick { id: format!("away-{}", t.seq), words: away.words.clone(), long: length(&t.text), away: Some((away, t.reply.clone())) }
        });
        // One that is borrowed is not where it belongs, and its own mark is among those before.
        let here = d.items.iter().filter(|i| !i.borrowed).filter_map(|i| {
            let text = asked(i)?;
            Some(Tick { id: i.id.clone(), words: spoken(text), long: length(text), away: None })
        });
        self.rail_.ticks = Rc::new(before.chain(here).collect());
    }

    /// To the turn of this mark. One that is not held is fetched first, with all that came after it.
    fn go_to_mark(&mut self, n: usize, cx: &mut Context<Self>) {
        let ticks = self.rail_.ticks.clone();
        let Some(tick) = ticks.get(n) else { return };
        let Some((away, _)) = &tick.away else { return self.go_to_turn(&tick.id, cx) };
        self.going_back = Some(away.clone());
        self.live.update(cx, |live, cx| live.load_earlier(Some(away.seq), cx));
        cx.notify();
    }

    /// Go on to the turn that was waited for, once it is here. It is given up when its page did not come.
    pub fn arrive_back(&mut self, cx: &mut Context<Self>) {
        let Some(goal) = &self.going_back else { return };
        let d = &self.live.read(cx).data;
        if d.begins_at() > goal.seq {
            if d.part.as_ref().is_some_and(|p| !p.loading) {
                self.going_back = None;
            }
            return;
        }
        // One that was steered in has the name of the turn it joined, and is told from it by its words.
        let of_turn = |i: &&Item| !i.borrowed && matches!(&i.kind, Kind::Text { role: Role::User, turn_id: Some(turn), .. } if *turn == goal.turn);
        let said = d.items.iter().filter(of_turn).find(|i| asked(i).is_some_and(|text| spoken(text) == goal.words));
        let id = said.or_else(|| d.items.iter().find(of_turn)).map(|i| i.id.clone());
        self.going_back = None;
        if let Some(id) = id {
            self.go_to_turn(&id, cx);
        }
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
        let keys = self.rail_.keys.get_or_insert_with(|| cx.focus_handle().tab_stop(true)).clone();
        let typed = keys.is_focused(window).then(|| self.rail_.at.as_ref().and_then(|id| ticks.iter().position(|t| t.id == *id)).unwrap_or_else(|| self.turn_here(cx)));
        if typed.is_none() {
            // It starts at the turn that is read whenever the keyboard comes back.
            self.rail_.at = None;
        }
        let on = self.rail_.held.or(self.rail_.over).or(typed).filter(|n| *n < ticks.len());
        let ring = ui::ring_in(&c);
        let seen = motion::follow("rail-seen", if on.is_some() { 1. } else { 0.6 }, motion::QUICK, window, cx);
        // The marks near the pointer lean out towards it.
        let reach = motion::follow("rail-reach", if on.is_some() { 1. } else { 0. }, MORPH, window, cx).max(0.);
        let at = motion::follow("rail-at", on.unwrap_or(0) as f32, if on.is_some() { motion::GLIDE } else { motion::AT_ONCE }, window, cx);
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
            .role(gpui_kit::Role::Slider)
            .aria_label("Turns of the conversation")
            .rounded(px(8.))
            .cursor_pointer()
            .track_focus(&keys)
            .focus_visible(move |s| s.shadow(ring))
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| this.rail_key(e, window, cx)))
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
                if let Some(n) = this.tick_at(e.position.y) {
                    this.go_to_mark(n, cx);
                }
            }))
            .on_mouse_up_out(MouseButton::Left, cx.listener(|this, e: &MouseUpEvent, _, cx| {
                // A finger wanders off the strip while it slides, and lets go wherever it is.
                if this.rail_.held.take().is_some() && let Some(n) = this.tick_at(e.position.y) {
                    this.go_to_mark(n, cx);
                }
            }));
        let pitch_ = pitch(count, tall);
        let y = (view - tall) / 2. + (tall - pitch_ * count as f32) / 2. + pitch_ * (at + 0.5);
        let said = on.map(|n| (n, &ticks[n]));
        let room = (f32::from(self.place.get().size.width) / crate::theme::scale() - 48.).clamp(96., 352.);
        let words = said.map(|(n, t)| {
            let coming = t.away.as_ref().is_some_and(|(away, _)| self.going_back.as_ref() == Some(away));
            let words: SharedString = if coming { "Loading this turn...".into() } else { t.words.clone() };
            let rtl = gpui_kit::reads_rtl(&words);
            if finger {
                let reply = t.away.as_ref().map_or_else(|| self.answered(&t.id, cx), |(_, reply)| reply.clone());
                let part = |text: String| { let rtl = gpui_kit::reads_rtl(&text); div().w_full().when(rtl, |d| d.text_right()).line_clamp(3).child(text) };
                col().absolute().right(px(40.)).top(y - px(60.)).w(px(256.)).max_w(px(room - 20.)).gap(px(4.)).p(px(12.)).rounded(px(16.)).bg(c.popover).shadow(ui::shadow_float(&c)).text_size(px(14.)).line_height(px(20.))
                    .child(div().text_size(px(12.)).text_color(c.muted_fg).font_weight(FontWeight::MEDIUM).child(format!("Turn {} of {count}", n + 1)))
                    .child(part(words.to_string()).font_weight(FontWeight::MEDIUM))
                    .when(!reply.is_empty(), |d| d.child(part(reply).text_color(c.muted_fg)))
                    .into_any_element()
            } else {
                // It grows out of its mark, so it starts as wide as one.
                let natural = (words.chars().count() as f32 * 7. + 50.).min(room);
                let wide = LEAN + 2. + (motion::follow("rail-wide", natural, MORPH, window, cx) - LEAN - 2.) * reach.min(1.);
                div().absolute().left(px(EDGE - 1.)).top(y - px(13.)).h(px(26.)).w(px(wide)).rounded(px(13.)).overflow_hidden().bg(c.popover).shadow(ui::shadow_float(&c)).opacity(reach.min(1.))
                    .child(row().h(px(26.)).w(px(natural)).px(px(10.)).gap(px(8.)).when(rtl, |d| d.flex_row_reverse()).text_size(px(12.5)).font_weight(FontWeight::MEDIUM).child(div().flex_shrink_0().text_color(c.muted_fg).child((n + 1).to_string())).child(div().min_w_0().truncate().child(words)))
                    .into_any_element()
            }
        });
        Some(div().absolute().inset_0().child(band).children(words).into_any_element())
    }

    /// The turns, and how far each stands from where one is read. Out of measure is as far as can be.
    fn turns(&self, cx: &App) -> (Vec<String>, Vec<f32>) {
        let items = &self.live.read(cx).data.items;
        let (line, first) = (self.list.viewport_bounds().top() + lift(self.cover, cx), self.list.logical_scroll_top().item_ix);
        self.rows
            .iter()
            .enumerate()
            .filter_map(|(row, key)| {
                let Row::Item(n) = key.row else { return None };
                items.get(n).filter(|i| !i.borrowed && asked(i).is_some())?;
                let top = self.list.bounds_for_item(row).map(|b| f32::from(b.top() - line));
                Some((key.id.clone(), top.unwrap_or(if row < first { f32::MIN } else { f32::MAX })))
            })
            .unzip()
    }

    /// To the message before this one, or the one after it. After the last comes the end.
    pub fn turn_by(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let (ids, tops) = self.turns(cx);
        let on = self.seeking.as_ref().and_then(|way| ids.iter().position(|id| *id == way.id));
        match turn_from(&tops, on, by).filter(|_| by < 0 || self.left() > 2.) {
            Some(n) => {
                // The cursor goes with the page it is on, or its next step would lead back.
                if self.walk.keys.is_focused(window) {
                    self.stand_on(&ids[n], window, cx);
                }
                self.go_to_turn(&ids[n], cx);
            }
            None if by > 0 => self.to_end(cx),
            // Before the first that is held is the last that is not.
            None => {
                self.read_rail(cx);
                if let Some(n) = self.rail_.ticks.iter().rposition(|t| t.away.is_some()) {
                    self.go_to_mark(n, cx);
                }
            }
        }
    }

    /// The keys on the marks: up and down go along them, Enter goes there.
    fn rail_key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let ticks = self.rail_.ticks.clone();
        let at = self.rail_.at.as_ref().and_then(|id| ticks.iter().position(|t| t.id == *id)).unwrap_or_else(|| self.turn_here(cx));
        match cursor::step(&e.keystroke, Some(at), ticks.len(), cx) {
            Some(cursor::Step::To(n)) => self.rail_.at = Some(ticks[n].id.clone()),
            Some(cursor::Step::Open) => self.go_to_mark(at.min(ticks.len() - 1), cx),
            Some(cursor::Step::Leave) => self.composer.update(cx, |composer, cx| composer.focus(window, cx)),
            _ => return,
        }
        cx.stop_propagation();
        cx.notify();
    }

    /// The mark of the turn that is being read.
    fn turn_here(&self, cx: &App) -> usize {
        let (ids, tops) = self.turns(cx);
        let id = tops.iter().rposition(|t| *t <= 2.).and_then(|n| ids.get(n));
        // Over all of them is the turn that what is held begins in the middle of.
        id.and_then(|id| self.rail_.ticks.iter().position(|t| t.id == *id)).or_else(|| self.rail_.ticks.iter().rposition(|t| t.away.is_some())).unwrap_or(0)
    }

    /// Glide to what was asked, and ring it once it is there.
    pub fn go_to_turn(&mut self, id: &str, cx: &mut Context<Self>) {
        (self.homing, self.paging) = (None, None);
        self.seeking = Some(Seeking { clock: Default::default(), id: id.to_string(), spent: 0., skipped: false });
        cx.notify();
    }

    /// One frame of the way to a turn: off gently, past what lies between, and slower into its place.
    pub fn seek_turn(&mut self, window: &mut Window, cx: &App) {
        let Some(way) = &mut self.seeking else { return };
        let Some(row) = self.rows.iter().position(|r| r.id == way.id) else {
            self.seeking = None;
            return;
        };
        let passed = way.clock.tick().max(0.008);
        way.spent += passed;
        let view = self.list.viewport_bounds();
        let tall = f32::from(view.size.height);
        self.list.set_follow_mode(FollowMode::Normal);
        let lift = lift(self.cover, cx);
        let off = |row: usize| self.list.bounds_for_item(row).map(|b| f32::from(b.top() - view.top() - lift));
        let exact = off(row);
        // A row over the first in sight has no measure. The one after it says about how far it is.
        let left = exact.or_else(|| off(row + 1).map(|o| (o - f32::from(px(90.))).min(-2.)));
        let up = left.map_or(row < self.list.logical_scroll_top().item_ix, |o| o < 0.);
        // At either end of what there is, nothing moves any more.
        let gone = -f32::from(self.list.scroll_px_offset_for_scrollbar().y);
        let room = if up { gone } else { f32::from(self.list.max_offset_for_scrollbar().y) - gone };
        let there = exact.is_some_and(|o| o.abs() < 1. || room < 1.);
        if there || motion::calm() || way.spent > SEEK_MOST {
            if !there {
                self.list.scroll_to(ListOffset { item_ix: row, offset_in_item: -lift });
            }
            self.rung = Some((way.id.clone(), platform::now_ms()));
            self.seeking = None;
        } else if !way.skipped && way.spent > SEEK_SKIPS && left.is_none_or(|o| o.abs() > tall * 1.5) {
            // Too far to travel whole. What is left out goes by while nothing can be read, and it goes on
            // the same way at the same speed. Come from below, it stands past the row after it, whose measure it has.
            way.skipped = true;
            let (item_ix, short) = if up { (row + 1, 0.8) } else { (row, -0.8) };
            self.list.scroll_to(ListOffset { item_ix, offset_in_item: gpui_kit::px(tall * short) });
        } else {
            self.list.scroll_by(gpui_kit::px(glide(left.unwrap_or(if up { f32::MIN } else { f32::MAX }), way.spent, passed, tall)));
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
    fn the_way_to_a_turn_starts_gently_and_never_overshoots() {
        for far in [-3_000_f32, -300., 900.] {
            let (mut left, mut spent, mut steps) = (far, 0., Vec::<f32>::new());
            while left.abs() >= 1. && spent < SEEK_MOST {
                spent += 0.016;
                let step = glide(left, spent, 0.016, 700.);
                assert!(step.signum() == left.signum() && step.abs() <= left.abs());
                left -= step;
                steps.push(step.abs());
            }
            assert!(left.abs() < 1., "{far} was not reached: {left}");
            let most = steps.iter().copied().fold(0., f32::max);
            assert!(steps[0] < most * 0.2 && steps[steps.len() - 1] < most * 0.2);
        }
    }

    #[test]
    fn the_keys_go_from_turn_to_turn() {
        // The third is being read: the first two have gone up, and the last is not measured.
        let tops = [f32::MIN, -800., 0., 600., f32::MAX];
        assert_eq!((turn_from(&tops, None, -1), turn_from(&tops, None, 1)), (Some(1), Some(3)));
        // Read half way, the one it belongs to comes first.
        assert_eq!(turn_from(&[-900., -200., 700.], None, -1), Some(1));
        // Pressed again on the way, it goes one further.
        assert_eq!((turn_from(&tops, Some(1), -1), turn_from(&tops, Some(3), 1)), (Some(0), Some(4)));
        assert_eq!((turn_from(&tops, Some(0), -1), turn_from(&tops, Some(4), 1), turn_from(&[], None, 1)), (None, None, None));
    }

    #[test]
    fn a_turn_is_known_by_what_was_asked() {
        assert_eq!(first_words("> a passage\n\nWhat  is\tthis?"), "a passage");
        assert_eq!(first_words("<task>\n\n  Fix the   bug"), "Fix the bug");
        assert_eq!(first_words(""), "");
    }
}
