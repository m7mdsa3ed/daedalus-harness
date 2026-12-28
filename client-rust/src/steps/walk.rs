//! The keyboard in a conversation. One cursor goes along what was said and done, into the steps that are open, and
//! has one focus handle for all of it, worn by whatever it is on. The page is a list that only draws what is in
//! sight, so while that row is not drawn the page itself wears the handle: a cursor that was scrolled away still
//! answers. Where it is, is known by an id, so it stays through whatever comes in.

use super::*;
use crate::{
    cursor,
    transcript::{Row, runs_on},
};
use std::{cell::Cell, collections::HashMap, rc::Rc};

/// How far steps that hold steps are followed.
const DEEP: usize = 6;

pub struct Walk {
    pub keys: FocusHandle,
    /// The row, or the step in one, that it is on.
    pub at: Option<String>,
    /// Where that was last drawn.
    seat: Rc<Cell<Option<Bounds<Pixels>>>>,
    /// For how many frames it is still waited for, to be brought into sight.
    chase: u8,
    /// Which of the steps that open are open, as they were last drawn.
    pub folds: HashMap<String, bool>,
}

/// One place it can be.
#[derive(Clone, Debug, PartialEq)]
struct Stop {
    id: String,
    row: usize,
    depth: usize,
}

impl Walk {
    pub fn new(cx: &App) -> Self {
        Self { keys: cx.focus_handle().tab_stop(true), at: None, seat: Rc::default(), chase: 0, folds: HashMap::new() }
    }

    fn on(&self, id: &str) -> bool {
        self.at.as_deref() == Some(id)
    }

    /// Whether the keyboard is on this, or on something in it.
    pub fn held(&self, id: &str, window: &Window, cx: &App) -> bool {
        self.on(id) && self.keys.contains_focused(window, cx)
    }

    fn seat<E: InteractiveElement + ParentElement>(&self, el: E) -> E {
        let seen = self.seat.clone();
        el.track_focus(&self.keys).child(canvas(move |bounds, _, _| seen.set(Some(bounds)), |_, _, _, _| {}).absolute().inset_0())
    }

    /// Something that was said, as a place for the cursor. Words go to the edge of their column, so the ring
    /// stands a little off them.
    pub fn seated<E: InteractiveElement + ParentElement>(&self, el: E, id: &str, window: &Window, c: &Colors) -> E {
        if !self.on(id) {
            return el;
        }
        let ringed = self.keys.is_focused(window) && window.last_input_was_keyboard();
        let ring = ringed.then(|| div().absolute().inset(px(-6.)).rounded(px(14.)).shadow(ui::ring_in(c)));
        self.seat(el).children(ring)
    }
}

/// Something small to press that the Tab key comes to. Enter and Space press it, which GPUI sees to; a press by
/// hand leaves the caret where it is.
pub fn reach(el: Stateful<Div>, c: &Colors) -> Stateful<Div> {
    let ring = ui::ring_in(c);
    el.tab_index(0).focus_visible(move |s| s.shadow(ring)).on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
}

/// For what goes away when it is pressed: pressed by a key, it leaves the keyboard to what stands before it.
pub fn gives_way(e: &ClickEvent, window: &mut Window, cx: &mut App) {
    if matches!(e, ClickEvent::Keyboard(_)) {
        window.focus_prev(cx);
    }
}

/// The line of a step as a place for the cursor, and where it `folds` a stop of the Tab key too.
pub fn stop(el: Stateful<Div>, thread: &ThreadView, id: &str, folds: bool, c: &Colors, cx: &Context<ThreadView>) -> Stateful<Div> {
    let here = thread.walk.on(id);
    if !folds && !here {
        return el;
    }
    let (own, ring) = (id.to_string(), ui::ring_in(c));
    let el = if here { thread.walk.seat(el) } else { el.tab_index(0) };
    el.focus_visible(move |s| s.shadow(ring))
        // Pressing it is not a reason to take the caret out of the box.
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .on_key_down(cx.listener(move |this, e: &KeyDownEvent, window, cx| this.walk_from(&own, e, window, cx)))
}

/// Whether the cursor stops at an item. What only says that something changed is passed by.
fn stands(item: &Item) -> bool {
    match &item.kind {
        Kind::Text { role: Role::User, .. } => true,
        Kind::Text { role: Role::Agent | Role::Thought, text, .. } => !text.trim().is_empty(),
        // Work that reports back has a card.
        Kind::Text { role: Role::Notice, text, .. } => tools::notice(text).is_some(),
        _ => true,
    }
}

/// How far the page has to go for this to be read between `from` and `to`. Of what is taller than that, a good
/// part in sight is enough.
fn nudge(top: f32, bottom: f32, from: f32, to: f32) -> f32 {
    let room = to - from;
    if bottom - top > room {
        let half = from + room / 2.;
        return if top > from { top - from } else if bottom < half { bottom - half } else { 0. };
    }
    if top < from { top - from } else if bottom > to { bottom - to } else { 0. }
}

/// The last of these that starts in sight, or else that is seen at all, or else the last.
fn last_seen(rows: &[Option<(f32, f32)>], from: f32, to: f32) -> Option<usize> {
    let starts = rows.iter().rposition(|r| r.is_some_and(|(top, _)| top >= from && top < to));
    let seen = || rows.iter().rposition(|r| r.is_some_and(|(top, foot)| foot > from && top < to));
    starts.or_else(seen).or_else(|| rows.len().checked_sub(1))
}

impl ThreadView {
    /// Everywhere the cursor can be, from the top of the conversation down.
    fn stops(&self, cx: &App) -> Vec<Stop> {
        let items = &self.live.read(cx).data.items;
        let mut out = Vec::new();
        for (row, key) in self.rows.iter().enumerate() {
            match &key.row {
                Row::Item(n) => self.stops_at(*n, row, 0, items, &mut out),
                Row::Group(g) => self.stops_in(g, row, 0, items, cx, &mut out),
                Row::Flow(_) => out.push(Stop { id: key.id.clone(), row, depth: 0 }),
                _ => {}
            }
        }
        out
    }

    fn stops_at(&self, n: usize, row: usize, depth: usize, items: &[Item], out: &mut Vec<Stop>) {
        let Some(item) = items.get(n).filter(|i| stands(i)) else { return };
        out.push(Stop { id: item.id.clone(), row, depth });
        if depth < DEEP && self.walk.folds.get(&item.id) == Some(&true) {
            for kid in self.kids.get(&item.id).into_iter().flatten() {
                self.stops_at(*kid, row, depth + 1, items, out);
            }
        }
    }

    fn stops_in(&self, g: &Group, row: usize, depth: usize, items: &[Item], cx: &App, out: &mut Vec<Stop>) {
        out.push(Stop { id: g.id.clone(), row, depth });
        if self.walk.folds.get(&g.id) != Some(&true) {
            return;
        }
        // Of a long one only the newest are drawn until the others are asked for.
        let from = if self.is_open(&format!("{}-whole", g.id), false) { 0 } else { g.parts.len().saturating_sub(design(cx).most()) };
        for part in &g.parts[from..] {
            match part {
                Part::Step(n) => self.stops_at(*n, row, depth + 1, items, out),
                Part::Group(g) => self.stops_in(g, row, depth + 1, items, cx, out),
            }
        }
    }

    /// Which of them it is on: the step itself, or the row that has gathered it since.
    fn standing(&self, stops: &[Stop], cx: &App) -> Option<usize> {
        let id = self.walk.at.as_deref()?;
        stops.iter().position(|s| s.id == id).or_else(|| {
            let row = self.row_of(id, cx)?;
            stops.iter().position(|s| s.row == row)
        })
    }

    /// What it was on may have been gathered into another row, or folded away under it.
    pub fn mend_walk(&mut self, cx: &App) {
        if self.walk.at.is_none() {
            return;
        }
        let stops = self.stops(cx);
        let at = self.standing(&stops, cx).or(stops.len().checked_sub(1));
        self.walk.at = at.map(|n| stops[n].id.clone());
    }

    /// The keyboard goes to the steps: to the last thing in sight. With nothing to stand on it stays where it is.
    pub fn focus_steps(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let rows: Vec<Stop> = self.stops(cx).into_iter().filter(|s| s.depth == 0).collect();
        let (from, to) = self.clear();
        let places: Vec<_> = rows.iter().map(|s| self.list.bounds_for_item(s.row).map(|b| (f32::from(b.top()), f32::from(b.bottom())))).collect();
        if let Some(stop) = last_seen(&places, from, to).map(|n| rows[n].clone()) {
            self.aim(stop, window, cx);
        }
    }

    /// The keyboard goes to this one, wherever the page is on its way to.
    pub fn stand_on(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.walk.at = Some(id.into());
        window.focus(&self.walk.keys, cx);
        cx.notify();
    }

    /// Between which heights the page can be read: under what is held at its top, and over the box.
    fn clear(&self) -> (f32, f32) {
        let view = self.list.viewport_bounds();
        let from = view.top() + self.cover + px(crate::stuck::AIR * 2. + crate::stuck::TALL);
        (f32::from(from), f32::from((view.bottom() - self.foot.get() - px(8.)).max(from)))
    }

    fn aim(&mut self, to: Stop, window: &mut Window, cx: &mut Context<Self>) {
        (self.homing, self.seeking, self.paging) = (None, None, None);
        let view = self.list.viewport_bounds();
        let drawn = self.list.bounds_for_item(to.row).is_some_and(|b| b.bottom() > view.top() && b.top() < view.bottom());
        if !drawn {
            self.list.scroll_to(ListOffset { item_ix: to.row, offset_in_item: px(-72.) - self.cover });
        }
        self.walk.seat.set(None);
        self.walk.chase = 4;
        self.stand_on(&to.id, window, cx);
    }

    /// Once it is known where the cursor is drawn, the page goes there, by no more than it has to.
    pub fn chase(&mut self, window: &mut Window) {
        if self.walk.chase == 0 {
            return;
        }
        window.request_animation_frame();
        let Some(seat) = self.walk.seat.get() else {
            self.walk.chase -= 1;
            return;
        };
        self.walk.chase = 0;
        let (from, to) = self.clear();
        let by = nudge(f32::from(seat.top()), f32::from(seat.bottom()), from, to);
        if by.abs() > 0.5 {
            self.list.pause_following_tail();
            self.list.scroll_by(gpui_kit::px(by));
        }
    }

    /// Whether something said is shown in part until it is asked for.
    fn unfurls(&self, id: &str, cx: &App) -> bool {
        self.live.read(cx).data.items.iter().find(|i| i.id == id).is_some_and(|i| matches!(&i.kind, Kind::Text { role: Role::User, text, .. } if runs_on(&crate::chips::said(text).sent.text)))
    }

    /// A key, on its way out through the page.
    pub fn walked(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.walk.keys.is_focused(window) {
            return self.walk_on(e, window, cx);
        }
        // From something in what it is on, back to that.
        if e.keystroke.key == "escape" && !e.keystroke.modifiers.modified() && self.walk.keys.contains_focused(window, cx) {
            cx.stop_propagation();
            window.focus(&self.walk.keys, cx);
        }
    }

    /// A key on a step the Tab key came to: the arrows go on from there.
    fn walk_from(&mut self, id: &str, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        use cursor::Step::{In, Leave, Out, To};
        if !self.walk.keys.is_focused(window) && matches!(cursor::step(&e.keystroke, Some(0), 1, cx), Some(To(_) | In | Out | Leave)) {
            self.walk.at = Some(id.into());
            window.focus(&self.walk.keys, cx);
            self.walk_on(e, window, cx);
        }
    }

    fn walk_on(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        use cursor::Step::{In, Leave, Open, Out, To};
        let stops = self.stops(cx);
        let at = self.standing(&stops, cx);
        let Some(step) = cursor::step(&e.keystroke, at, stops.len(), cx) else { return };
        let on = at.map(|n| (n, stops[n].clone()));
        let folded = on.as_ref().and_then(|(_, s)| self.walk.folds.get(&s.id).copied().or_else(|| self.unfurls(&s.id, cx).then(|| self.is_open(&s.id, false))));
        match (step, on) {
            (To(n), _) => self.aim(stops[n].clone(), window, cx),
            (Leave, _) => self.composer.update(cx, |composer, cx| composer.focus(window, cx)),
            // A step is pressed by GPUI itself, when the key comes up.
            (Open, Some((_, own))) if self.unfurls(&own.id, cx) => {
                if !e.is_held {
                    self.toggle(&own.id, folded == Some(false), cx);
                }
            }
            (In, Some((_, own))) if folded == Some(false) => self.toggle(&own.id, true, cx),
            (In, Some((n, own))) => {
                if let Some(first) = stops.get(n + 1).filter(|s| s.depth > own.depth) {
                    self.aim(first.clone(), window, cx);
                }
            }
            (Out, Some((_, own))) if folded == Some(true) => self.toggle(&own.id, false, cx),
            (Out, Some((n, own))) => {
                if let Some(over) = stops[..n].iter().rfind(|s| s.depth < own.depth) {
                    self.aim(over.clone(), window, cx);
                }
            }
            _ => return,
        }
        cx.stop_propagation();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn the_page_goes_no_further_than_it_has_to() {
        // What is in sight stays where it is, and what is not comes just inside.
        assert_eq!(nudge(200., 230., 100., 500.), 0.);
        assert_eq!(nudge(60., 90., 100., 500.), -40.);
        assert_eq!(nudge(490., 530., 100., 500.), 30.);
        // More than fits: read from its top, unless most of the page is it already.
        assert_eq!(nudge(300., 1_300., 100., 500.), 200.);
        assert_eq!(nudge(-400., 450., 100., 500.), 0.);
        assert_eq!(nudge(-900., 200., 100., 500.), -100.);
    }

    #[test]
    fn it_comes_in_at_the_last_thing_that_starts_in_sight() {
        let rows = [None, Some((-50., 120.)), Some((130., 200.)), Some((210., 900.)), Some((900., 950.))];
        assert_eq!(last_seen(&rows, 100., 500.), Some(3));
        // A long answer covers the page: that is what is read.
        assert_eq!(last_seen(&[None, Some((-900., 700.)), Some((700., 720.))], 100., 500.), Some(1));
        assert_eq!((last_seen(&[None, None], 100., 500.), last_seen(&[], 100., 500.)), (Some(1), None));
    }

    /// Three things: a call, what was said about it, and a call that goes on.
    #[gpui_kit::test]
    fn the_arrows_go_along_a_conversation(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs { steps: prefs::Steps::Cards, group_tools: false, group_similar: false, group_notes: false, ..Default::default() }, cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("walked".into(), window, cx));
        let call = |id: &str, status: &str| serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": format!("Step {id}"), "kind": "execute", "status": status});
        let tell = |cx: &mut gpui_kit::VisualTestContext, updates: Vec<serde_json::Value>| {
            view.update(cx, |view, cx| {
                view.live.update(cx, |live, cx| {
                    for update in updates {
                        live.data.event(&serde_json::json!({"ev": "update", "seq": 0, "at": 1, "update": update}), 1, false);
                    }
                    cx.notify();
                })
            });
            for _ in 0..3 {
                cx.run_until_parked();
                cx.update(|window, _| window.refresh());
            }
            cx.run_until_parked();
        };
        tell(cx, vec![call("a", "completed"), serde_json::json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Now the other."}}), call("c", "in_progress")]);
        let ids = view.read_with(cx, |view, cx| view.stops(cx).into_iter().filter(|s| s.depth == 0).map(|s| s.id).collect::<Vec<_>>());
        assert_eq!(ids.len(), 3);
        let at = |cx: &mut gpui_kit::VisualTestContext| view.read_with(cx, |view, _| view.walk.at.clone());
        let has = |cx: &mut gpui_kit::VisualTestContext| {
            let keys = view.read_with(cx, |view, _| view.walk.keys.clone());
            cx.update(|window, _| keys.is_focused(window))
        };

        view.update_in(cx, |view, window, cx| view.focus_steps(window, cx));
        cx.run_until_parked();
        assert!(has(cx) && at(cx).as_ref() == ids.last());
        cx.simulate_keystrokes("up");
        assert_eq!(at(cx).as_ref(), Some(&ids[1]));
        cx.simulate_keystrokes("home");
        assert_eq!(at(cx).as_ref(), Some(&ids[0]));
        cx.simulate_keystrokes("end");
        assert_eq!(at(cx).as_ref(), Some(&ids[2]));

        // Right opens a step and left folds it, whichever way it stood.
        let open = |cx: &mut gpui_kit::VisualTestContext| view.read_with(cx, |view, _| view.walk.folds.get("c").copied());
        cx.simulate_keystrokes("left");
        assert_eq!(open(cx), Some(false));
        cx.simulate_keystrokes("right");
        assert_eq!(open(cx), Some(true));

        // More comes in, and it is where it was.
        tell(cx, vec![call("c", "completed"), serde_json::json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Done."}})]);
        assert!(has(cx) && at(cx).as_ref() == Some(&ids[2]));

        cx.simulate_keystrokes("escape");
        let own = view.read_with(cx, |view, cx| view.composer.read(cx).input.focus_handle(cx));
        assert!(cx.update(|window, _| own.is_focused(window)));
    }
}
