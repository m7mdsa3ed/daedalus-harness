//! A list on the board: the Tab key comes to it once, and from there the arrows go along its rows. Which row it is on
//! is kept by what the row is, and where that was for when the row goes away.

use crate::{
    cursor::{self, Step},
    theme::Colors,
    ui,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
};

/// What a key asks of the row the cursor is on.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Act {
    Open,
    OpenNew,
    Menu,
    /// Space, and with Shift everything from the last one that was picked.
    Pick { range: bool },
    Drop,
    Out,
    In,
    Leave,
}

#[derive(Debug, PartialEq)]
enum Read {
    Go(usize),
    Do(Act),
}

/// What a key means in a list of `len` rows with the cursor `at` one of them.
fn read(key: &Keystroke, at: Option<usize>, len: usize, cx: &App) -> Option<Read> {
    let m = &key.modifiers;
    if at.is_some() && key.key == "space" && !(m.control || m.alt || m.platform) {
        return Some(Read::Do(Act::Pick { range: m.shift }));
    }
    if at.is_some() && key.key == "delete" && !m.modified() {
        return Some(Read::Do(Act::Drop));
    }
    Some(Read::Do(match cursor::step(key, at, len, cx)? {
        Step::To(n) => return Some(Read::Go(n)),
        Step::Open => Act::Open,
        Step::OpenNew => Act::OpenNew,
        Step::Menu => Act::Menu,
        Step::Out => Act::Out,
        Step::In => Act::In,
        Step::Leave => Act::Leave,
    }))
}

/// The row the cursor goes to when the one it was on, the `at`th, is no longer among them.
fn heir(ids: &[String], gone: &str, at: usize) -> Option<usize> {
    let task = |id: &str| id.rsplit_once('|').map(|(_, task)| task.to_string());
    let same = task(gone).and_then(|own| ids.iter().position(|id| task(id).as_ref() == Some(&own)));
    same.or(ids.len().checked_sub(1).map(|last| at.min(last)))
}

/// How far what lies in `from..to` has to move to be seen in `low..high`. Its start comes first where it is taller.
fn nudge(from: f32, to: f32, low: f32, high: f32) -> f32 {
    if from < low {
        low - from
    } else if to > high {
        (high - to).max(low - from)
    } else {
        0.
    }
}

/// Scroll as little as it takes for a row to be seen, with `foot` of the box taken up by something over it.
pub fn bring(scroll: &ScrollHandle, seat: Bounds<Pixels>, foot: Pixels) {
    let (room, at, most) = (scroll.bounds(), scroll.offset(), scroll.max_offset());
    if room.size.width <= Pixels::ZERO || room.size.height <= Pixels::ZERO {
        return;
    }
    let way = |from: Pixels, to: Pixels, low: Pixels, high: Pixels| gpui_kit::px(nudge(from.into(), to.into(), low.into(), high.into()));
    let edge = crate::theme::px(8.);
    let x = at.x + way(seat.left(), seat.right(), room.left(), room.right());
    let y = at.y + way(seat.top(), seat.bottom(), room.top() + edge, room.bottom() - foot.max(edge));
    let next = point(x.clamp(-most.x, Pixels::ZERO), y.clamp(-most.y, Pixels::ZERO));
    if next != at {
        scroll.set_offset(next);
    }
}

#[derive(Clone)]
pub struct Walk(Rc<Inner>);

struct Inner {
    focus: FocusHandle,
    at: RefCell<(String, usize)>,
    /// Where each row was last drawn.
    seats: RefCell<HashMap<String, Bounds<Pixels>>>,
    /// For how many more frames the row it went to is looked for.
    sought: Cell<u8>,
    /// The keys had it when it was last drawn.
    held: Cell<bool>,
    view: Cell<Option<EntityId>>,
}

impl Walk {
    pub fn new(cx: &App) -> Self {
        Self(Rc::new(Inner { focus: cx.focus_handle(), at: Default::default(), seats: Default::default(), sought: Cell::new(0), held: Cell::new(false), view: Cell::new(None) }))
    }

    /// What the list has the keyboard with. It is a stop of the Tab key while there is something in it.
    pub fn focus(&self, any: bool) -> FocusHandle {
        self.0.focus.clone().tab_stop(any)
    }

    /// The list itself has the keyboard, and not something in it.
    pub fn focused(&self, window: &Window) -> bool {
        self.0.focus.is_focused(window)
    }

    pub fn take_focus(&self, window: &mut Window, cx: &mut App) {
        window.focus(&self.0.focus, cx);
    }

    /// The row it is on, whether or not the list has the keyboard.
    pub fn at(&self) -> String {
        self.0.at.borrow().0.clone()
    }

    /// Be on this row, which the pointer has just used.
    pub fn stand(&self, id: &str) {
        self.0.at.borrow_mut().0 = id.into();
    }

    /// Go to this row and bring it into sight.
    pub fn go(&self, id: &str) {
        self.stand(id);
        self.0.sought.set(2);
    }

    /// Go some rows on, or stop at the end.
    pub fn along(&self, ids: &[String], by: isize) {
        let at = self.0.at.borrow().1;
        if let Some(id) = ids.get(at.saturating_add_signed(by).min(ids.len().saturating_sub(1))) {
            self.go(id);
        }
    }

    /// Whether the cursor is to be seen on this row now.
    pub fn here(&self, id: &str, window: &Window) -> bool {
        self.focused(window) && window.last_input_was_keyboard() && self.0.at.borrow().0 == id
    }

    pub fn place(&self, id: &str) -> Bounds<Pixels> {
        self.0.seats.borrow().get(id).copied().unwrap_or_default()
    }

    /// Say where a row lies, from inside of it.
    pub fn seat(&self, id: &str) -> AnyElement {
        let (own, id) = (self.0.clone(), id.to_string());
        canvas(move |bounds, _, _| { own.seats.borrow_mut().insert(id, bounds); }, |_, _, _, _| {}).absolute().inset_0().into_any_element()
    }

    /// A row of it, with the ring where the cursor is.
    pub fn row<E: IntoElement + Styled + ParentElement>(&self, id: &str, row: E, c: &Colors, window: &Window) -> E {
        row.relative().child(self.seat(id)).when(self.here(id, window), |d| d.shadow(ui::ring_in(c)))
    }

    /// Take up the rows as they are drawn now. A task that has gone over to another part of the page (`row_id`) takes the
    /// cursor with it, and one that is nowhere any more leaves it on what stands there instead.
    pub fn settle(&self, ids: &[String], window: &Window) {
        let own = &self.0;
        own.view.set(Some(window.current_view()));
        let lit = self.focused(window) && window.last_input_was_keyboard();
        if lit && !own.held.replace(lit) {
            own.sought.set(2);
        }
        own.held.set(lit);
        let mut at = own.at.borrow_mut();
        if let Some(n) = ids.iter().position(|id| *id == at.0) {
            at.1 = n;
        } else if let Some(n) = heir(ids, &at.0, at.1) {
            *at = (ids[n].clone(), n);
            own.sought.set(if lit { 2 } else { 0 });
            // The rows have been made already, without the ring.
            if lit {
                window.request_animation_frame();
            }
        }
    }

    /// Where the row it went to lies, for as long as that is asked for: one that was moved has its place a frame later.
    pub fn sought(&self, window: &Window) -> Option<Bounds<Pixels>> {
        let left = self.0.sought.get().checked_sub(1)?;
        self.0.sought.set(left);
        if left > 0 {
            window.request_animation_frame();
        }
        self.0.seats.borrow().get(&self.0.at.borrow().0).copied()
    }

    /// Hear a key. Going from row to row is done here, and anything else is told with the row it is about.
    pub fn heard(&self, event: &KeyDownEvent, ids: &[String], window: &Window, cx: &mut App) -> Option<(Act, String)> {
        // A control in a row has its own keys, and a box to write in has all of them.
        if !self.focused(window) {
            return None;
        }
        let now = self.at();
        match read(&event.keystroke, ids.iter().position(|id| *id == now), ids.len(), cx)? {
            Read::Go(n) => {
                self.go(&ids[n]);
                if let Some(view) = self.0.view.get() {
                    cx.notify(view);
                }
                cx.stop_propagation();
                None
            }
            // Held down since a menu took it, it was not meant for the row.
            Read::Do(act) if event.is_held && !matches!(act, Act::Out | Act::In) => {
                cx.stop_propagation();
                None
            }
            Read::Do(act) => Some((act, now)),
        }
    }

    /// Make an element this list. `act` says whether it did something with the key.
    pub fn list<E: InteractiveElement>(&self, ids: Vec<String>, el: E, scroll: Option<&ScrollHandle>, window: &Window, act: impl Fn(Act, &str, &mut Window, &mut App) -> bool + 'static) -> E {
        self.settle(&ids, window);
        if let Some(scroll) = scroll
            && let Some(seat) = self.sought(window)
        {
            bring(scroll, seat, Pixels::ZERO);
        }
        let own = self.clone();
        el.track_focus(&self.focus(!ids.is_empty())).on_key_down(move |event, window, cx| {
            if let Some((does, id)) = own.heard(event, &ids, window, cx)
                && act(does, &id, window, cx)
            {
                cx.stop_propagation();
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_row_is_brought_no_further_than_it_has_to_be() {
        assert_eq!([nudge(20., 40., 0., 100.), nudge(-15., 5., 0., 100.), nudge(90., 130., 0., 100.)], [0., 15., -30.]);
        // Taller than the box, its head is what is seen.
        assert_eq!((nudge(20., 300., 0., 100.), nudge(0., 300., 0., 100.)), (-20., 0.));
    }

    #[test]
    fn the_cursor_goes_with_its_task_and_otherwise_stays_where_it_was() {
        let ids = ["fold|a", "a|1", "fold|b", "b|2", "b|3"].map(String::from);
        assert_eq!((heir(&ids, "a|3", 1), heir(&ids, "a|9", 1), heir(&ids, "a|9", 40)), (Some(4), Some(1), Some(4)));
        assert_eq!((heir(&ids, "", 0), heir(&[], "a|1", 0)), (Some(0), None));
    }

    #[gpui_kit::test]
    fn space_picks_and_enter_opens(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            let press = |chord: &'static str, at| read(&Keystroke::parse(chord).unwrap(), at, 3, cx);
            assert_eq!(press("space", Some(0)), Some(Read::Do(Act::Pick { range: false })));
            assert_eq!(press("shift-space", Some(0)), Some(Read::Do(Act::Pick { range: true })));
            assert_eq!((press("enter", Some(0)), press("delete", Some(0))), (Some(Read::Do(Act::Open)), Some(Read::Do(Act::Drop))));
            assert_eq!((press("down", Some(0)), press("up", None)), (Some(Read::Go(1)), Some(Read::Go(2))));
            for (chord, at) in [("space", None), ("delete", None), ("ctrl-space", Some(0)), ("x", Some(0)), ("ctrl-shift-down", Some(0))] {
                assert_eq!(press(chord, at), None, "{chord}");
            }
        });
    }
}
