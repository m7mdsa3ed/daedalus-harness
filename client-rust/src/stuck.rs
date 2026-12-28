//! What was asked, held at the top of the page while its answer is read. A message that scrolls up stops
//! there instead of leaving, on one line, and the next one pushes it out.

use crate::{
    fold::{Item, Kind, Role},
    i, motion, prefs,
    theme::{colors, mix, px},
    thread::ThreadView,
    transcript::{self, Row},
    ui::{self, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

/// How far it stands from the top of the page, and from the message that comes up to it.
pub const AIR: f32 = 8.;
/// A message of one line, as tall as the transcript draws it, so one takes the place of the other unseen.
const LINE: f32 = 24.4;
pub const TALL: f32 = LINE + 20.;
/// What a message's row has under its words: the line with its keys and time, and the room to the next row.
const UNDER: f32 = 40.;
/// How far below it the page is out of focus.
const TAIL: f32 = 18.;

/// Whether somebody sent it. Work that reports back comes as a message too, but nobody said it.
fn asked(item: &Item) -> bool {
    matches!(&item.kind, Kind::Text { role: Role::User, text, .. } if item.parent_id.is_none() && crate::tools::notice(text).is_none())
}

/// What a message says, on one line, or what was sent with it if it says nothing.
fn words(item: &Item) -> String {
    let Kind::Text { text, attachments, .. } = &item.kind else { return String::new() };
    let said = crate::chips::said(text);
    let typed = crate::chips::sent::unquote(&said.sent.text, &said.sent.parked);
    let words = typed.split_whitespace().filter(|w| !matches!(*w, ">" | "-" | "*")).collect::<Vec<_>>().join(" ").replace('`', "").replace("**", "");
    let words = if words.is_empty() { attachments.iter().map(|a| a.name.as_str()).collect::<Vec<_>>().join(", ") } else { words };
    // One line is shown of it, however wide the page is.
    words.chars().take(300).collect()
}

/// Which message has gone up past `line`, where the foot of the one that stays is, and how far the next
/// one has pushed it out. Each is its row and, where that is measured, its top and bottom; `first` is the
/// first row in sight, and `step` how far there is to push.
fn passed(messages: &[(usize, Option<(f32, f32)>)], first: usize, line: f32, air: f32, step: f32) -> Option<(usize, f32)> {
    let gone = |(row, at): &(usize, Option<(f32, f32)>)| *row < first || at.is_some_and(|(_, foot)| foot <= line);
    let at = messages.iter().rposition(gone)?;
    let pushed = messages.get(at + 1).and_then(|(_, at)| *at).map_or(0., |(top, _)| ((line + air - top) / step).clamp(0., 1.));
    Some((messages[at].0, pushed))
}

impl ThreadView {
    pub fn stuck(&self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        // The box that searches the thread has the same place.
        if !prefs::get(cx).stick_message || self.finding() {
            return None;
        }
        let items = &self.live.read(cx).data.items;
        let messages: Vec<_> = self
            .rows
            .iter()
            .enumerate()
            .filter(|(_, key)| matches!(&key.row, Row::Item(n) if items.get(*n).is_some_and(asked)))
            .map(|(row, _)| (row, self.list.bounds_for_item(row).map(|b| (f32::from(b.top()), f32::from(b.bottom() - px(UNDER))))))
            .collect();
        let foot = f32::from(self.list.viewport_bounds().top() + self.cover + px(AIR + TALL));
        let held = passed(&messages, self.list.logical_scroll_top().item_ix, foot, f32::from(px(AIR)), f32::from(px(AIR + TALL)));
        let held = held.and_then(|(row, pushed)| match self.rows[row].row {
            Row::Item(n) => Some((items[n].clone(), pushed)),
            _ => None,
        });

        // The page comes back into focus for the next message, which is read as it goes by. It does so with
        // the scrolling and not after it: the message itself is under there when this one leaves its place.
        let resting = held.as_ref().map_or(0., |(_, pushed)| (1. - pushed / 0.4).max(0.));
        let veil = motion::follow("stuck-veil", resting, if resting < 1. { motion::AT_ONCE } else { motion::QUICK }, window, cx).clamp(0., 1.);
        let c = colors(cx);
        let behind = (veil > 0.01).then(|| {
            let tall = AIR + TALL + TAIL;
            let whole = self.cover + px(tall);
            let ground = c.background.opacity(if prefs::get(cx).blur { 0.86 } else { 0.97 } * veil);
            div().absolute().top_0().left_0().right_0().h(whole)
                .child(ui::frost(28. * veil, -f32::from(whole) / crate::theme::scale()).absolute().inset_0())
                .child(div().absolute().inset_0().bg(linear_gradient(180., linear_color_stop(ground, 0.6), linear_color_stop(c.background.opacity(0.), 1.))))
        });
        let said = held.filter(|(_, pushed)| *pushed < 0.95).map(|(item, pushed)| self.stuck_message(&item, pushed, cx));
        (behind.is_some() || said.is_some()).then(|| div().absolute().top_0().left_0().right_0().children(behind).children(said).into_any_element())
    }

    /// The message itself, in the clothes it has in the transcript.
    fn stuck_message(&self, item: &Item, pushed: f32, cx: &mut Context<Self>) -> Div {
        let c = colors(cx);
        let Kind::Text { text, .. } = &item.kind else { return div() };
        let (id, line) = (item.id.clone(), words(item));
        let page = self.place.get().size.width;
        let column = page.min(crate::theme::chat_width());
        // Clear of the key for the panels, which a phone has elsewhere.
        let beside = (page - column) / 2. + px(16.);
        let clears = if ui::narrow() { Pixels::ZERO } else { (px(52.) - beside).max(Pixels::ZERO) };
        // About how many letters its line has room for.
        let room = ((column - px(32.)) * 0.8 - px(28.)) / px(6.9);
        let long = text.trim().lines().count() > 1 || line.chars().count() as f32 > room;
        let open = long && pushed == 0. && self.stuck_open.as_ref() == Some(&id);
        let rtl = gpui_kit::reads_rtl(&line);
        let ground = mix(c.background, if c.dark { 84. } else { 90. }, c.tint);
        let warm = mix(c.background, if c.dark { 78. } else { 85. }, c.tint);
        let name = |part: &str| SharedString::from(format!("stuck-{id}-{part}"));
        let body = if open {
            ui::scroller(name("all"), transcript::written(name("words"), text, &self.id, cx)).wraps(true).tall(280.).into_any_element()
        } else if long || text.trim().is_empty() {
            div().truncate().text_size(px(15.)).line_height(px(LINE)).when(rtl, |d| d.text_right()).child(line).into_any_element()
        } else {
            transcript::written(name("words"), text, &self.id, cx).selectable(false).into_any_element()
        };
        let flip = id.clone();
        let more = long.then(|| {
            div().flex_shrink_0().mt(px(1.)).child(key("stuck-more", if open { i!("chevron-up") } else { i!("chevron-down") }, if open { "Show less" } else { "Show all of it" }).dim(ui::Dim::Xs).on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                this.stuck_open = (!open).then(|| flip.clone());
                cx.notify();
            })))
        });
        let bubble = row()
            .id("stuck")
            .items_start()
            .gap(px(6.))
            .max_w(relative(0.8))
            .min_h(px(TALL))
            .pl(px(14.))
            .pr(px(if long { 8. } else { 14. }))
            .py(px(10.))
            .rounded(px(18.))
            .rounded_br(px(6.))
            .bg(ground)
            .when(open, |d| d.shadow(ui::shadow_float(&c)))
            // The conversation still scrolls under it.
            .block_mouse_except_scroll()
            .when(!open, |d| d.cursor_pointer().hover(move |s| s.bg(warm)).map(|d| crate::steps::reach(d, &c)).on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                // It makes way for the message itself, and so do the keys that were on it.
                if matches!(e, ClickEvent::Keyboard(_)) {
                    this.stand_on(&id, window, cx);
                }
                this.go_to_turn(&id, cx)
            })))
            .child(div().min_w_0().when(open, |d| d.flex_1()).child(body))
            .children(more);
        div()
            .absolute()
            .left_0()
            .right_0()
            .top(self.cover + px(AIR - (AIR + TALL) * pushed))
            .opacity(1. - pushed)
            .child(transcript::column(div().flex().w_full().justify_end().pr(clears).child(bubble)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_message_stays_until_the_next_one_pushes_it_out() {
        // Three messages. What is above the first row in sight is not measured. The one that stays has its
        // foot at 100, and 50 to go.
        let at = |first, second: Option<(f32, f32)>, third| passed(&[(0, None), (4, second), (9, third)], first, 100., 10., 50.);
        assert_eq!(at(5, None, None), Some((4, 0.)));
        assert_eq!(at(12, None, None), Some((9, 0.)));
        // A line that has come to the place takes it. A long message is read to its end first.
        assert_eq!(at(4, Some((60., 100.)), None), Some((4, 0.)));
        assert_eq!(at(4, Some((20., 180.)), None), Some((0, 1.)));
        // The next one touches it, is half way, and is there.
        assert_eq!(at(5, None, Some((110., 150.))), Some((4, 0.)));
        assert_eq!(at(5, None, Some((85., 125.))), Some((4, 0.5)));
        assert_eq!(at(5, None, Some((61., 101.))).map(|(row, pushed)| (row, pushed > 0.95)), Some((4, true)));
        // The page is at its top.
        assert_eq!(passed(&[(0, Some((146., 200.)))], 0, 100., 10., 50.), None);
        assert_eq!(passed(&[], 0, 100., 10., 50.), None);
    }

    #[test]
    fn only_what_somebody_said_is_a_message() {
        let said = |text: &str| {
            let kind = Kind::Text { role: Role::User, text: text.into(), turn_id: None, local: false, sending: false, attachments: Vec::new(), config: false, change: Default::default() };
            let item = Item::new("m", kind);
            asked(&item).then(|| words(&item))
        };
        assert_eq!(said("> a passage\n\nFix  the `bug`").as_deref(), Some("a passage Fix the bug"));
        assert_eq!(said("<task-notification><status>completed</status><summary>Done</summary></task-notification>"), None);
    }
}
