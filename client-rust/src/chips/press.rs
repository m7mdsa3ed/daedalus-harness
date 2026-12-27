//! The keys of what can be pressed and is no `ui::Button`: one thing by itself, a few choices that stand side by
//! side, and the rows of a list.

use crate::{
    cursor::{self, Step},
    theme::{Colors, colors},
    ui,
};
use gpui_kit::*;
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    rc::Rc,
};

fn own(e: &KeyDownEvent) -> bool {
    matches!(e.keystroke.key.as_str(), "enter" | "space") && !e.keystroke.modifiers.modified()
}

thread_local! {
    /// The press that goes on landed on one of these.
    static PRESSED: Cell<bool> = const { Cell::new(false) };
}

fn untaken(_: &MouseDownEvent, window: &mut Window, _: &mut App) {
    PRESSED.set(true);
    window.prevent_default();
}

/// For a page with keys of its own: a press on one of these brings the keyboard to the page, as a press beside them
/// does, and not to what was pressed.
pub fn home<E: InteractiveElement>(el: E, focus: &FocusHandle) -> E {
    let focus = focus.clone();
    el.capture_any_mouse_down(|_, _, _| PRESSED.set(false)).on_any_mouse_down(move |_, window, cx| {
        if PRESSED.take() {
            window.focus(&focus, cx)
        }
    })
}

/// A press leaves the caret where it was, and a key held since before the keyboard came here presses nothing.
fn quiet(el: Stateful<Div>) -> Stateful<Div> {
    el.on_any_mouse_down(untaken).capture_key_down(|e, _, cx| if own(e) && e.is_held { cx.stop_propagation() })
}

/// The Tab key comes to it, and a ring inside its edges says so. Enter and Space are its own, and not also of the box
/// it stands in. Not for something that is written in.
pub fn stop(el: Stateful<Div>, c: &Colors) -> Stateful<Div> {
    let ring = ui::ring_in(c);
    // GPUI has made its note of the key by the time this hears of it, and clicks when it comes up.
    quiet(el).focusable().tab_stop(true).focus_visible(move |s| s.shadow(ring)).on_key_down(|e, _, cx| if own(e) { cx.stop_propagation() })
}

/// A few choices as one stop of the Tab key. The arrows go from one to the next, and round.
pub fn choices(el: Stateful<Div>, on: Option<usize>, count: usize, c: &Colors, pick: impl Fn(usize, &mut Window, &mut App) + 'static) -> Stateful<Div> {
    let ring = ui::ring_in(c);
    el.focusable().tab_stop(true).focus_visible(move |s| s.shadow(ring)).on_any_mouse_down(untaken).on_key_down(move |e, window, cx| {
        if e.keystroke.modifiers.modified() {
            return;
        }
        if let Some(to) = led(&e.keystroke.key, on, count) {
            cx.stop_propagation();
            pick(to, window, cx)
        }
    })
}

fn led(key: &str, on: Option<usize>, count: usize) -> Option<usize> {
    let last = count.checked_sub(1)?;
    Some(match key {
        "right" | "down" => on.map_or(0, |n| if n >= last { 0 } else { n + 1 }),
        "left" | "up" => on.map_or(last, |n| n.min(count).checked_sub(1).unwrap_or(last)),
        "home" => 0,
        "end" => last,
        _ => return None,
    })
}

/// A name to know by whether the keyboard is in something (`entered`).
pub fn named(name: impl Into<SharedString>) -> KeyContext {
    let mut context = KeyContext::default();
    context.add(name);
    context
}

/// Whether the keyboard has come into what carries this name. What only a pointer brings out is there then too.
pub fn entered(name: &str, window: &Window) -> bool {
    window.last_input_was_keyboard() && window.context_stack().iter().any(|c| c.contains(name))
}

// ---- a list ----

type Wrap = Box<dyn FnOnce(Stateful<Div>) -> AnyElement>;

/// Something in a list: a row that is pressed, by what it is, or what only stands between them.
pub enum Entry {
    Row(SharedString, Stateful<Div>, Option<Wrap>),
    Still(AnyElement),
}

pub fn row(key: impl Into<SharedString>, el: Stateful<Div>) -> Entry {
    Entry::Row(key.into(), el, None)
}

/// A row that stands in something else, with what it opened under it.
pub fn row_in(key: impl Into<SharedString>, el: Stateful<Div>, wrap: impl FnOnce(Stateful<Div>) -> AnyElement + 'static) -> Entry {
    Entry::Row(key.into(), el, Some(Box::new(wrap)))
}

pub fn still(el: impl IntoElement) -> Entry {
    Entry::Still(el.into_any_element())
}

/// Rows as one stop of the Tab key, the arrows going from one to the next (`cursor::step`). The one the keyboard is
/// on has the focus itself, so Enter, Space and the menu key are answered by what the row has anyway: its `on_click`
/// and its `.context(...)`. A key inside a row says `.skip()`.
#[derive(IntoElement)]
pub struct Rows {
    id: ElementId,
    gap: Pixels,
    entries: Vec<Entry>,
    along: Option<ScrollHandle>,
    tall: Option<Pixels>,
}

pub fn rows(id: impl Into<ElementId>, entries: impl IntoIterator<Item = Entry>) -> Rows {
    Rows { id: id.into(), gap: Pixels::ZERO, entries: entries.into_iter().collect(), along: None, tall: None }
}

impl Rows {
    pub fn gap(mut self, gap: Pixels) -> Self {
        self.gap = gap;
        self
    }
    /// The box it scrolls in.
    pub fn along(mut self, scroll: &ScrollHandle) -> Self {
        self.along = Some(scroll.clone());
        self
    }
    /// It scrolls by itself from this height on.
    pub fn tall(mut self, most: Pixels) -> Self {
        self.tall = Some(most);
        self
    }
}

#[derive(Default)]
struct Held {
    seats: HashMap<SharedString, (FocusHandle, ui::Seat)>,
    order: Vec<SharedString>,
    /// The row the keyboard was on last, where the Tab key comes back to.
    at: Option<SharedString>,
    scroll: ScrollHandle,
}

#[derive(Clone, Default)]
struct Kept(Rc<RefCell<Held>>);

impl Kept {
    /// The rows there are now. Gives the box they scroll in and the one the Tab key comes to.
    fn renew(&self, order: Vec<SharedString>, window: &mut Window, cx: &mut App) -> (ScrollHandle, Option<SharedString>) {
        let mut held = self.0.borrow_mut();
        let there: HashSet<SharedString> = order.iter().cloned().collect();
        let lost = held.order.iter().position(|k| !there.contains(k) && held.seats.get(k).is_some_and(|(focus, _)| focus.is_focused(window)));
        for key in &order {
            if !held.seats.contains_key(key) {
                held.seats.insert(key.clone(), (cx.focus_handle(), ui::Seat::default()));
            }
        }
        // The row under the keyboard went. The one in its place has it now.
        if let Some(next) = lost.and_then(|n| order.get(n).or(order.last())) {
            let to = held.seats[next].0.clone();
            held.at = Some(next.clone());
            window.defer(cx, move |window, cx| window.focus(&to, cx));
        }
        held.seats.retain(|key, _| there.contains(key));
        let stop = held.at.clone().filter(|at| there.contains(at)).or_else(|| order.first().cloned());
        held.order = order;
        (held.scroll.clone(), stop)
    }

    fn go(&self, to: usize, along: &ScrollHandle, window: &mut Window, cx: &mut App) {
        let (focus, seat) = {
            let mut held = self.0.borrow_mut();
            let Some(key) = held.order.get(to).cloned() else { return };
            let Some(found) = held.seats.get(&key).cloned() else { return };
            held.at = Some(key);
            found
        };
        window.focus(&focus, cx);
        reveal(along, seat.get());
    }
}

/// Scroll no further than it takes to have this in sight.
pub fn reveal(along: &ScrollHandle, what: Bounds<Pixels>) {
    let room = along.bounds();
    if room.size.height <= Pixels::ZERO {
        return;
    }
    let by = shift((f32::from(what.top()), f32::from(what.bottom())), (f32::from(room.top()), f32::from(room.bottom())));
    if by != 0. {
        let at = along.offset();
        along.set_offset(point(at.x, (at.y + gpui_kit::px(by)).min(Pixels::ZERO)));
    }
}

fn shift(what: (f32, f32), room: (f32, f32)) -> f32 {
    if what.0 < room.0 {
        room.0 - what.0
    } else if what.1 > room.1 {
        // Of one taller than the room it is the top that is read first.
        (room.1 - what.1).max(room.0 - what.0)
    } else {
        0.
    }
}

impl RenderOnce for Rows {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = colors(cx);
        let kept = window.use_keyed_state((self.id.clone(), "rows"), cx, |_, _| Kept::default()).read(cx).clone();
        let order: Vec<SharedString> = self.entries.iter().filter_map(|e| if let Entry::Row(key, ..) = e { Some(key.clone()) } else { None }).collect();
        let count = order.len();
        let (scroll, stop) = kept.renew(order, window, cx);
        let along = self.along.unwrap_or_else(|| scroll.clone());
        let mut nth = 0;
        let mut drawn: Vec<AnyElement> = Vec::with_capacity(self.entries.len());
        for entry in self.entries {
            let (key, el, wrap) = match entry {
                Entry::Still(el) => {
                    drawn.push(el);
                    continue;
                }
                Entry::Row(key, el, wrap) => (key, el, wrap),
            };
            let n = nth;
            nth += 1;
            let (focus, seat) = kept.0.borrow().seats[&key].clone();
            let focus = focus.tab_stop(stop.as_ref() == Some(&key));
            let ring = ui::ring_in(&c);
            let (kept, along, here) = (kept.clone(), along.clone(), focus.clone());
            let el = quiet(el)
                .track_focus(&focus)
                .focus_visible(move |s| s.shadow(ring))
                .child(canvas(move |bounds, _, _| seat.set(bounds), |_, _, _, _| {}).absolute().inset_0())
                .on_key_down(move |e, window, cx| {
                    // Not for a key that was pressed in something the row holds.
                    if !here.is_focused(window) {
                        return;
                    }
                    if own(e) {
                        return cx.stop_propagation();
                    }
                    if let Some(Step::To(to)) = cursor::step(&e.keystroke, Some(n), count, cx) {
                        cx.stop_propagation();
                        kept.go(to, &along, window, cx);
                    }
                });
            drawn.push(match wrap {
                Some(wrap) => wrap(el),
                None => el.into_any_element(),
            });
        }
        let list = ui::col().w_full().min_w_0().gap(self.gap).children(drawn);
        match self.tall {
            Some(most) => div().id(self.id).w_full().max_h(most).overflow_y_scroll().track_scroll(&scroll).child(list).into_any_element(),
            None => list.into_any_element(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn choices_go_round_and_start_at_the_end_the_key_goes_away_from() {
        assert_eq!([led("right", Some(2), 3), led("left", Some(0), 3), led("down", Some(0), 3)], [Some(0), Some(2), Some(1)]);
        assert_eq!([led("right", None, 3), led("left", None, 3), led("end", Some(0), 3)], [Some(0), Some(2), Some(2)]);
        assert_eq!([led("right", None, 0), led("a", Some(0), 3)], [None, None]);
    }

    #[test]
    fn a_row_is_brought_into_sight_and_no_further() {
        let room = (100., 200.);
        assert_eq!([shift((120., 140.), room), shift((80., 100.), room), shift((190., 220.), room)], [0., 20., -20.]);
        assert_eq!(shift((150., 400.), room), -50., "its top is not pushed out");
    }

    type Pressed = Rc<RefCell<Vec<&'static str>>>;

    struct Page {
        names: Vec<&'static str>,
        pressed: Pressed,
    }

    impl Render for Page {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let c = colors(cx);
            let press = |name: &'static str| {
                let pressed = self.pressed.clone();
                move |_: &ClickEvent, _: &mut Window, _: &mut App| pressed.borrow_mut().push(name)
            };
            let entries: Vec<Entry> = self.names.iter().map(|name| row(*name, div().id(*name).w(px(80.)).h(px(20.)).on_click(press(*name)))).collect();
            // Whatever is round it hears of no key that was meant for one of them.
            let outer = self.pressed.clone();
            div()
                .on_key_down(move |e, _, _| if own(e) { outer.borrow_mut().push("outer") })
                .child(rows("list", entries))
                .child(stop(div().id("after").w(px(80.)).h(px(20.)).on_click(press("after")), &c))
        }
    }

    fn press(cx: &mut VisualTestContext, keys: &'static str) {
        for key in keys.split(' ') {
            cx.simulate_keystrokes(key);
            cx.simulate_event(KeyUpEvent { keystroke: Keystroke::parse(key).unwrap() });
            cx.run_until_parked();
        }
    }

    #[gpui_kit::test]
    fn a_list_is_one_stop_and_a_row_that_goes_hands_the_keyboard_on(cx: &mut TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
        });
        let pressed = Pressed::default();
        let own = pressed.clone();
        let (page, cx) = cx.add_window_view(move |_, _| Page { names: vec!["a", "b", "c"], pressed: own });
        cx.run_until_parked();
        cx.update(|window, cx| {
            window.blur(cx);
            window.focus_next(cx);
        });
        cx.run_until_parked();
        press(cx, "enter down down down space up enter");
        assert_eq!(pressed.take(), ["a", "c", "b"]);
        page.update(cx, |page, cx| {
            page.names = vec!["a", "c"];
            cx.notify();
        });
        cx.run_until_parked();
        press(cx, "enter");
        cx.update(|window, cx| window.focus_next(cx));
        cx.run_until_parked();
        press(cx, "enter");
        assert_eq!(pressed.take(), ["c", "after"]);
    }
}
