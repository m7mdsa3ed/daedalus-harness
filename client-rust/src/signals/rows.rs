//! A list on a page as the keyboard has it: the Tab key stops at it once, and the arrows go from row to row
//! (`cursor::step`). Every row has a focus handle of its own, and only the one the cursor is on is a stop. So a row
//! gets what GPUI does for whatever has the keyboard: its ring, Enter as a press, and the menu of its `.context(...)`.

use crate::{
    cursor::{self, Step},
    dock,
    route::Route,
    theme::{Colors, colors, px},
    ui,
};
use gpui_kit::*;
use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
};

type Do = Rc<dyn Fn(&mut Window, &mut App)>;
type Frame = Box<dyn FnOnce(Vec<AnyElement>) -> Div>;

enum Face {
    Stop(Box<Stateful<Div>>),
    /// The cursor passes it by.
    Still(AnyElement),
}

pub struct Row {
    id: SharedString,
    face: Face,
    within: Option<Box<dyn FnOnce(AnyElement) -> AnyElement>>,
    does: Does,
}

/// What the keys do to a row besides what a press does.
#[derive(Clone, Default)]
struct Does {
    opens: Option<Do>,
    fresh: Option<Do>,
    folds: Option<(bool, Do)>,
}

/// A row the cursor comes to. Its id is its own in the list and stays when rows move.
pub fn row(id: impl Into<SharedString>, el: Stateful<Div>) -> Row {
    Row { id: id.into(), face: Face::Stop(Box::new(el)), within: None, does: Does::default() }
}

/// A line of the list that nothing can be done with, or that only holds controls.
pub fn still(el: impl IntoElement) -> Row {
    Row { id: SharedString::default(), face: Face::Still(el.into_any_element()), within: None, does: Does::default() }
}

impl Row {
    /// Enter, where pressing the row itself with a pointer does nothing.
    pub fn opens(mut self, f: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.does.opens = Some(Rc::new(f));
        self
    }
    /// The keys for a new tab.
    pub fn fresh(mut self, f: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.does.fresh = Some(Rc::new(f));
        self
    }
    /// The same, for a row that leads somewhere.
    pub fn to(self, route: Route) -> Self {
        self.fresh(move |window, cx| dock::pick(route.clone(), true, window, cx))
    }
    /// Right unfolds it and Left folds it. `turn` does whichever is not so yet.
    pub fn folds(mut self, open: bool, turn: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.does.folds = Some((open, Rc::new(turn)));
        self
    }
    /// What it stands in, when that is more than the part that is pressed.
    pub fn within(mut self, f: impl FnOnce(AnyElement) -> AnyElement + 'static) -> Self {
        self.within = Some(Box::new(f));
        self
    }
}

/// How the rows lie, and so where the arrows lead.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Way {
    Down,
    /// Side by side, on as many lines as they need.
    Across,
    Grid(usize),
}

#[derive(IntoElement)]
pub struct Rows {
    id: ElementId,
    rows: Vec<Row>,
    frame: Frame,
    way: Way,
    round: bool,
    from: Option<SharedString>,
}

/// `frame` puts the rows in whatever they stand in.
pub fn list(id: impl Into<ElementId>, rows: Vec<Row>, frame: impl FnOnce(Vec<AnyElement>) -> Div + 'static) -> Rows {
    Rows { id: id.into(), rows, frame: Box::new(frame), way: Way::Down, round: false, from: None }
}

impl Rows {
    pub fn across(mut self) -> Self {
        self.way = Way::Across;
        self
    }
    pub fn grid(mut self, cols: usize) -> Self {
        self.way = Way::Grid(cols);
        self
    }
    /// The ring goes round a row and not inside its edges, for those that stand apart.
    pub fn round(mut self) -> Self {
        self.round = true;
        self
    }
    /// Where the cursor starts. If a key is what brought the list, it takes the keyboard as it comes: whatever had
    /// it is gone. A row that is not in it is as good as the first.
    pub fn from(mut self, id: Option<impl Into<SharedString>>) -> Self {
        self.from = id.map(Into::into);
        self
    }
}

#[derive(Default)]
struct Kept {
    hands: HashMap<SharedString, FocusHandle>,
    at: Option<SharedString>,
    /// Where that was, for when the row is gone.
    nth: usize,
    /// It is to take the keyboard.
    claims: bool,
}

/// Which row the cursor is on: the one it was on, or the one that has come to its place.
fn seat(ids: &[SharedString], at: Option<&SharedString>, nth: usize) -> usize {
    at.and_then(|at| ids.iter().position(|id| id == at)).unwrap_or(nth.min(ids.len().saturating_sub(1)))
}

fn walk(way: Way, key: &str, step: Step, at: usize, len: usize) -> Option<usize> {
    match (step, way) {
        (Step::Out, Way::Across | Way::Grid(_)) => Some(at.saturating_sub(1)),
        (Step::In, Way::Across | Way::Grid(_)) => Some((at + 1).min(len - 1)),
        (Step::To(_), Way::Grid(cols)) if key == "up" => Some(at.checked_sub(cols).unwrap_or(at)),
        (Step::To(_), Way::Grid(cols)) if key == "down" => Some(if at + cols < len { at + cols } else { at }),
        (Step::To(to), _) => Some(to),
        _ => None,
    }
}

impl Kept {
    /// A handle for each row, and the one that is to have the keyboard when what had it has gone.
    fn mend(&mut self, ids: &[SharedString], window: &Window, cx: &App) -> (Vec<FocusHandle>, Option<FocusHandle>) {
        let has = |hand: &FocusHandle| hand.contains_focused(window, cx);
        // The cursor goes with the keyboard, however that came to a row.
        if let Some(on) = ids.iter().find(|id| self.hands.get(*id).is_some_and(has)) {
            self.at = Some(on.clone());
        }
        let known: HashSet<&SharedString> = ids.iter().collect();
        let left = self.at.as_ref().filter(|at| !known.contains(at)).and_then(|at| self.hands.get(at)).is_some_and(has);
        self.nth = seat(ids, self.at.as_ref(), self.nth);
        if let Some(id) = ids.get(self.nth) {
            self.at = Some(id.clone());
        }
        self.hands.retain(|id, _| known.contains(id));
        let nth = self.nth;
        let hands: Vec<FocusHandle> = ids.iter().enumerate().map(|(n, id)| self.hands.entry(id.clone()).or_insert_with(|| cx.focus_handle()).clone().tab_stop(n == nth)).collect();
        let next = hands.get(nth).filter(|_| left || self.claims).cloned();
        self.claims &= next.is_none();
        (hands, next)
    }
}

impl RenderOnce for Rows {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = colors(cx);
        let Self { id, rows, frame, way, round, from } = self;
        let ids: Vec<SharedString> = rows.iter().filter(|r| matches!(r.face, Face::Stop(_))).map(|r| r.id.clone()).collect();
        let kept = window.use_keyed_state((id, "cursor"), cx, |window, _| Kept { claims: from.is_some() && window.last_input_was_keyboard(), at: from, ..Default::default() });
        let (hands, next) = kept.update(cx, |kept, cx| kept.mend(&ids, window, cx));
        if let Some(next) = next {
            window.defer(cx, move |window, cx| next.focus(window, cx));
        }
        let ring = if round { ui::ring(&c) } else { ui::ring_in(&c) };
        let mut stops: Vec<(SharedString, FocusHandle, Does)> = Vec::with_capacity(ids.len());
        let mut hands = ids.into_iter().zip(hands);
        let drawn = rows
            .into_iter()
            .map(|row| {
                let el = match row.face {
                    Face::Still(el) => el,
                    Face::Stop(el) => {
                        let Some((id, hand)) = hands.next() else { return el.into_any_element() };
                        let ring = ring.clone();
                        let el = el
                            .track_focus(&hand)
                            .focus_visible(move |s| s.shadow(ring))
                            // Held down since before the keys came here, it was meant for something else.
                            .capture_key_down(|e, _, cx| {
                                if e.is_held && matches!(e.keystroke.key.as_str(), "enter" | "space") {
                                    cx.stop_propagation()
                                }
                            });
                        stops.push((id, hand, row.does));
                        el.into_any_element()
                    }
                };
                match row.within {
                    Some(within) => within(el),
                    None => el,
                }
            })
            .collect();
        frame(drawn).on_key_down(move |e, window, cx| {
            // What stands in a row has these keys for itself while it has the keyboard.
            let Some(at) = stops.iter().position(|(_, hand, _)| hand.is_focused(window)) else { return };
            let Some(step) = cursor::step(&e.keystroke, Some(at), stops.len(), cx) else { return };
            let does = &stops[at].2;
            if let Some(to) = walk(way, &e.keystroke.key, step, at, stops.len()) {
                let (id, hand, _) = &stops[to];
                kept.update(cx, |kept, _| kept.at = Some(id.clone()));
                hand.focus(window, cx);
            } else {
                // A press, the menu and the way out are the row's own and the page's.
                let act = match step {
                    Step::Open => does.opens.as_ref(),
                    Step::OpenNew => does.fresh.as_ref(),
                    Step::In => does.folds.as_ref().filter(|f| !f.0).map(|f| &f.1),
                    Step::Out => does.folds.as_ref().filter(|f| f.0).map(|f| &f.1),
                    _ => None,
                };
                let Some(act) = act.filter(|_| !e.is_held) else { return };
                act(window, cx);
            }
            cx.stop_propagation();
        })
    }
}

/// Words that lead somewhere, on their own: a stop of the Tab key with a ring round it.
pub fn stop(el: Stateful<Div>, c: &Colors) -> Stateful<Div> {
    let ring = ui::ring(c);
    el.focusable().tab_stop(true).focus_visible(move |s| s.rounded(px(6.)).shadow(ring))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use std::cell::RefCell;

    #[test]
    fn the_arrows_go_the_way_the_rows_lie() {
        assert_eq!(walk(Way::Down, "down", Step::To(1), 0, 5), Some(1));
        // In a list Left and Right are for what folds.
        assert_eq!((walk(Way::Down, "left", Step::Out, 1, 5), walk(Way::Down, "enter", Step::Open, 1, 5)), (None, None));
        assert_eq!((walk(Way::Across, "right", Step::In, 4, 5), walk(Way::Across, "left", Step::Out, 0, 5)), (Some(4), Some(0)));
        let grid = |key, step, at| walk(Way::Grid(2), key, step, at, 5);
        assert_eq!((grid("down", Step::To(1), 0), grid("up", Step::To(2), 3), grid("right", Step::In, 0)), (Some(2), Some(1), Some(1)));
        // There is nothing over the first line or under the last.
        assert_eq!((grid("up", Step::To(0), 1), grid("down", Step::To(4), 3), grid("end", Step::To(4), 0)), (Some(1), Some(3), Some(4)));
    }

    #[test]
    fn the_cursor_keeps_to_its_row_and_then_to_its_place() {
        let ids: Vec<SharedString> = ["a", "b", "c"].map(SharedString::from).to_vec();
        assert_eq!(seat(&ids, Some(&"c".into()), 0), 2);
        assert_eq!(seat(&ids, Some(&"gone".into()), 1), 1);
        assert_eq!(seat(&ids, Some(&"gone".into()), 9), 2);
        assert_eq!((seat(&ids, None, 0), seat(&[], None, 3)), (0, 0));
    }

    struct Page {
        ids: Vec<&'static str>,
        said: Rc<RefCell<Vec<String>>>,
    }
    impl Render for Page {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let rows = self
                .ids
                .iter()
                .map(|id| {
                    let says = |what: &'static str| {
                        let (said, id) = (self.said.clone(), *id);
                        move || said.borrow_mut().push(format!("{what} {id}"))
                    };
                    let (press, fresh, turn) = (says("press"), says("fresh"), says("turn"));
                    row(*id, div().id(*id).h(px(20.)).on_click(move |_, _, _| press())).fresh(move |_, _| fresh()).folds(false, move |_, _| turn())
                })
                .chain([still(div().h(px(20.)))])
                .collect();
            div().size_full().child(list("rows", rows, |rows| div().children(rows)))
        }
    }

    #[gpui_kit::test]
    fn a_list_is_one_stop_and_the_keyboard_stays_when_its_row_goes(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
        });
        let said = Rc::new(RefCell::new(Vec::new()));
        let own = said.clone();
        let (page, cx) = cx.add_window_view(move |_, _| Page { ids: vec!["a", "b", "c"], said: own });
        cx.update(|window, _| window.activate_window());
        cx.run_until_parked();
        let enter = |cx: &mut gpui_kit::VisualTestContext| {
            cx.simulate_keystrokes("enter");
            cx.simulate_event(KeyUpEvent { keystroke: Keystroke::parse("enter").unwrap() });
            said.borrow_mut().drain(..).collect::<Vec<_>>()
        };
        cx.update(|window, cx| window.focus_next(cx));
        cx.run_until_parked();
        assert_eq!(enter(cx), ["press a"]);
        cx.simulate_keystrokes("down");
        cx.run_until_parked();
        // There is no other stop to go to, so it comes round to the row it is on.
        cx.update(|window, cx| window.focus_next(cx));
        cx.run_until_parked();
        assert_eq!(enter(cx), ["press b"]);
        cx.simulate_keystrokes("right");
        assert_eq!(said.borrow_mut().drain(..).collect::<Vec<_>>(), ["turn b"]);
        page.update(cx, |page, cx| {
            page.ids.retain(|id| *id != "b");
            cx.notify();
        });
        cx.run_until_parked();
        assert_eq!(enter(cx), ["press c"]);
    }
}
