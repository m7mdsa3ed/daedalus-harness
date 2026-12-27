//! A list that the arrows go along (`cursor`): what has its keyboard, the row the cursor is on, and where that row
//! was last drawn, which its menu opens under. The Tab key comes to the list once.

use crate::{
    cursor::{self, Step},
    float::{self, Build, Contextual as _, Menu},
    theme::{Colors, px},
    ui,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

type Seen<K> = Rc<RefCell<Option<(K, Bounds<Pixels>, Build)>>>;

/// `K` is what a row is, never its number: rows move.
pub struct Walk<K> {
    pub focus: FocusHandle,
    pub on: Option<K>,
    /// Where that stood, and what stood after and before it. One of them has the cursor when the row is gone.
    at: usize,
    beside: Vec<K>,
    /// The keyboard is in the list, so the row says that the cursor is on it.
    lit: bool,
    /// The cursor has just gone somewhere, which may be out of sight.
    gone: Rc<Cell<bool>>,
    seen: Seen<K>,
}

impl<K: Clone + PartialEq + 'static> Walk<K> {
    pub fn new(cx: &mut App) -> Self {
        Self { focus: cx.focus_handle(), on: None, at: 0, beside: Vec::new(), lit: false, gone: Rc::default(), seen: Rc::default() }
    }

    /// Another list stands here now, and it is come into anew.
    pub fn forget(&mut self) {
        (self.on, self.at) = (None, 0);
        self.beside.clear();
    }

    /// The box of the list. `any` says whether there is something in it to come to.
    pub fn hold(&self, el: Stateful<Div>, any: bool) -> Stateful<Div> {
        el.track_focus(&self.focus.clone().tab_stop(any))
    }

    /// Said each time the list is drawn. It is come into at `first`. The answer is the row to bring into sight, when
    /// the keyboard has only just come.
    pub fn look(&mut self, window: &Window, len: usize, key: impl Fn(usize) -> K, first: usize) -> Option<usize> {
        let was = std::mem::replace(&mut self.lit, self.focus.is_focused(window) && window.last_input_was_keyboard());
        if !self.lit {
            return None;
        }
        let at = self.settle(len, key, first).filter(|_| !was)?;
        self.gone.set(true);
        Some(at)
    }

    /// The row the cursor is on, for a key that is the list's: nothing when that went to something in it.
    pub fn at(&mut self, window: &Window, len: usize, key: impl Fn(usize) -> K, first: usize) -> Option<usize> {
        if self.focus.is_focused(window) { self.settle(len, key, first) } else { None }
    }

    fn settle(&mut self, len: usize, key: impl Fn(usize) -> K, first: usize) -> Option<usize> {
        let last = len.checked_sub(1)?;
        let find = |k: &K| if self.at <= last && key(self.at) == *k { Some(self.at) } else { (0..len).find(|n| key(*n) == *k) };
        let at = match &self.on {
            None => first,
            Some(on) => find(on).or_else(|| self.beside.iter().find_map(find)).unwrap_or(self.at),
        };
        let at = at.min(last);
        self.place(at, len, key);
        Some(at)
    }

    /// Take the cursor there.
    pub fn to(&mut self, at: usize, len: usize, key: impl Fn(usize) -> K) {
        self.place(at, len, key);
        self.gone.set(true);
    }

    fn place(&mut self, at: usize, len: usize, key: impl Fn(usize) -> K) {
        (self.at, self.on) = (at, Some(key(at)));
        self.beside = [Some(at + 1).filter(|n| *n < len), at.checked_sub(1)].into_iter().flatten().map(key).collect();
    }

    /// What a key means with the cursor `at` this row. Where it is to go somewhere, it has. Left and right are the
    /// arrows of a list that goes `across`.
    pub fn step(&mut self, e: &KeyDownEvent, at: usize, len: usize, key: impl Fn(usize) -> K, across: bool, cx: &App) -> Option<Step> {
        let step = match cursor::step(&e.keystroke, Some(at), len, cx)? {
            Step::Out if across => Step::To(at.saturating_sub(1)),
            Step::In if across => Step::To((at + 1).min(len.saturating_sub(1))),
            step => step,
        };
        if let Step::To(to) = step {
            self.to(to, len, key);
        }
        Some(step)
    }

    /// Whether the cursor is seen on this row, which then has everything a pointer would bring out.
    pub fn here(&self, key: &K) -> bool {
        self.lit && self.on.as_ref() == Some(key)
    }

    /// Open the menu of the row the cursor is on. Later, because what a menu says may be asked of whoever hears the key.
    pub fn menu(&self, window: &mut Window, cx: &mut App) {
        let seen = self.seen.borrow().clone();
        if let Some((_, bounds, build)) = seen.filter(|(key, ..)| self.on.as_ref() == Some(key)) {
            window.defer(cx, move |window, cx| float::menu_by_key(bounds, build, window, cx));
        }
    }

    /// Lay this in a row of a list that draws all of them. It brings the row into sight when the cursor comes.
    pub fn sight(&self, key: &K, scroll: &ScrollHandle) -> Option<impl IntoElement + use<K>> {
        self.here(key).then(|| {
            let (gone, scroll) = (self.gone.clone(), scroll.clone());
            canvas(
                move |bounds, window, _| {
                    let view = scroll.bounds();
                    if !gone.take() || view.size.height == Pixels::ZERO {
                        return;
                    }
                    let by = if bounds.top() < view.top() { view.top() - bounds.top() } else { (view.bottom() - bounds.bottom()).min(Pixels::ZERO) };
                    if by != Pixels::ZERO {
                        let at = scroll.offset();
                        scroll.set_offset(point(at.x, at.y + by));
                        window.request_animation_frame();
                    }
                },
                |_, _, _, _| {},
            )
            .absolute()
            .inset_0()
        })
    }
}

/// A row of such a list.
pub trait Walked: Sized {
    fn row_of<K: Clone + PartialEq + 'static>(self, walk: &Walk<K>, key: &K, c: &Colors) -> Self;
    /// The same with a menu, for a right click and for the keys.
    fn row_with<K: Clone + PartialEq + 'static>(self, walk: &Walk<K>, key: &K, c: &Colors, menu: impl Fn(Menu, &mut Window, &mut App) -> Menu + 'static) -> Self;
}

impl Walked for Stateful<Div> {
    fn row_of<K: Clone + PartialEq + 'static>(self, walk: &Walk<K>, key: &K, c: &Colors) -> Self {
        // Over what is in the row, which may have a ground of its own.
        self.relative().when(walk.here(key), |d| d.aria_active_descendant().child(div().absolute().inset_0().rounded(px(6.)).shadow(ui::ring_in(c))))
    }

    fn row_with<K: Clone + PartialEq + 'static>(self, walk: &Walk<K>, key: &K, c: &Colors, menu: impl Fn(Menu, &mut Window, &mut App) -> Menu + 'static) -> Self {
        let build: Build = Rc::new(menu);
        let own = build.clone();
        self.context(move |menu, window, cx| own(menu, window, cx)).row_of(walk, key, c).when(walk.on.as_ref() == Some(key), |d| {
            let (seen, key) = (walk.seen.clone(), key.clone());
            d.child(canvas(
                move |bounds, _, _| {
                    *seen.borrow_mut() = Some((key, bounds, build));
                },
                |_, _, _, _| {},
            )
            .absolute()
            .inset_0())
        })
    }
}

/// A key that is held down goes on moving, and does nothing else twice.
pub fn held(e: &KeyDownEvent) -> bool {
    e.is_held && matches!(e.keystroke.key.as_str(), "enter" | "space" | "delete")
}

/// The row that holds this one, by how deep each of them stands.
pub fn above(at: usize, depth: impl Fn(usize) -> usize) -> Option<usize> {
    let own = depth(at);
    (0..at).rev().find(|n| depth(*n) < own)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[gpui_kit::test]
    fn the_cursor_stays_on_its_row_and_goes_to_the_next_when_that_is_gone(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            let mut walk = Walk::<&str>::new(cx);
            let mut settle = |rows: &[&'static str], first: usize| walk.settle(rows.len(), |n| rows[n], first).map(|at| rows[at]);
            assert_eq!(settle(&[], 0), None);
            assert_eq!(settle(&["a", "b", "c", "d"], 1), Some("b"));
            // Rows came before it.
            assert_eq!(settle(&["x", "y", "a", "b", "c"], 0), Some("b"));
            assert_eq!(settle(&["x", "a", "c"], 0), Some("c"));
            // It was the last one.
            assert_eq!(settle(&["x", "a"], 0), Some("a"));
            assert_eq!(settle(&["z"], 0), Some("z"));
        });
    }

    #[test]
    fn a_row_is_held_by_the_one_over_it_that_stands_further_out() {
        let depths = [0, 1, 2, 2, 1, 0];
        let over = |at| above(at, |n| depths[n]);
        assert_eq!([over(0), over(3), over(4), over(5)], [None, Some(1), Some(0), None]);
    }
}
