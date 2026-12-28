//! A page pulled down to be read again. It goes down with the finger and leaves a gap over it, and in
//! the gap stands the mark, drawn as far round as the pull has come. Let go of past the line, the page
//! stays a little open until what it shows has been asked for again. Nothing is loaded anew and no agent
//! starts. The distances are the web client's (client/src/hooks/use-pull-to-refresh.ts).
//!
//! A mouse has no such pull. For it there is `key`, which asks for the same and for every open conversation.
//!
//! One finger pulls a page that is at its top. Whatever scrolls under it hears it first, and a pull is
//! what none of that had a use for. Two fingers pull a conversation from wherever it is scrolled to,
//! since the top of a long one is out of reach.

use crate::{
    i, keys,
    live::LiveHandle,
    motion::{self, Clock, Feel, Moving},
    net::ApiError,
    store::store,
    theme::{colors, px},
    ui, voice, wheel,
};
use futures::future::{Either, join_all, select};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{
    cell::{Cell, RefCell},
    f32::consts::{FRAC_PI_2, TAU},
    pin::pin,
    rc::Rc,
    time::Duration,
};
use crate::instant::Instant;

/// What a finger goes before the page comes along, and how much of its way the page makes at first. It
/// is held back more the further it is pulled.
const SLOP: f32 = 8.;
const GIVE: f32 = 0.55;
/// The gap at which letting go refreshes, and the one that stays open meanwhile.
const LINE: f32 = 88.;
const REST: f32 = 60.;
const SETTLE: Feel = Feel(0.35, 1.);
/// An answer that was there at once is still seen to have been asked for, and one that never comes is not
/// waited for.
const LEAST: Duration = Duration::from_millis(500);
const MOST: Duration = Duration::from_secs(20);
/// How large the mark is, and how far over the page it stands.
const MARK: f32 = 24.;
const FOOT: f32 = 12.;

/// How far a page comes for a finger that has gone this far, in a window this tall.
fn band(gone: f32, tall: f32) -> f32 {
    (1. - 1. / ((gone - SLOP).max(0.) * GIVE / tall + 1.)) * tall
}

/// Whose the way of a finger is.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Hold {
    /// Somebody else's, until the next one lands.
    #[default]
    Not,
    /// It has landed and gone nowhere yet.
    Fresh,
    /// It has gone somewhere, and what it is on hears of that first.
    Asked,
    Ours,
    /// It was let go of. What glides on from it is for no page.
    Spent,
}

#[derive(Default)]
struct Pull {
    hold: Hold,
    fingers: usize,
    /// How far down the finger has gone, and how far the page was when it took hold.
    gone: f32,
    from: f32,
    /// How much of what the page shows was under the strip over it. It goes that much further, or the
    /// strip would hide as much of the gap.
    hidden: f32,
    /// Let go of now, it refreshes.
    armed: bool,
    /// How far the page is from its place.
    at: Moving,
    clock: Clock,
    /// What was asked for is not here yet.
    reading: bool,
    /// When it was asked for. The mark goes round from then until the page is back.
    since: Option<Instant>,
}

impl Pull {
    fn take(&mut self, fingers: usize, hidden: f32) {
        (self.hold, self.fingers, self.hidden) = (Hold::Ours, fingers, hidden);
        (self.gone, self.from, self.armed, self.since) = (0., self.at.at, false, None);
    }

    /// One more piece of the finger's way. Answers whether that brought it past the line.
    fn go(&mut self, down: f32, tall: f32) -> bool {
        self.gone += down;
        let gap = band(self.gone, tall);
        self.at = Moving::new(self.from + gap + self.hidden * (gap / LINE).min(1.));
        let past = self.part() >= 1.;
        !std::mem::replace(&mut self.armed, past) && past
    }

    /// How much of the way to the line it has come.
    fn part(&self) -> f32 {
        (self.at.at / (LINE + self.hidden)).min(1.)
    }

    /// The gap that is seen between the strip and the page.
    fn gap(&self) -> f32 {
        (self.at.at - self.hidden).max(0.)
    }

    /// The finger is off it, or has something else in mind. Answers whether it is to be read again.
    fn let_go(&mut self, meant: bool) -> bool {
        let reads = std::mem::take(&mut self.armed) && meant;
        self.hold = Hold::Spent;
        self.at.to = if reads { self.hidden + REST } else { 0. };
        self.since = reads.then(Instant::now);
        reads
    }

    /// What was asked for is here.
    fn landed(&mut self) {
        self.reading = false;
        self.at.to = 0.;
    }

    /// One frame of the page's way to where it belongs. Answers whether it is there.
    fn step(&mut self) -> bool {
        if !self.at.resting() {
            let seconds = self.clock.tick();
            self.at.step(seconds, SETTLE, 0.5);
        }
        if !self.at.resting() {
            return false;
        }
        self.clock.stop();
        if self.at.at == 0. {
            self.since = None;
        }
        true
    }
}

#[derive(IntoElement)]
pub struct Pulled {
    id: ElementId,
    under: Pixels,
    thread: Option<LiveHandle>,
    long: Option<ListState>,
    child: AnyElement,
}

/// A page that fills its box and can be pulled down in it.
pub fn pulled(id: impl Into<ElementId>, child: impl IntoElement) -> Pulled {
    Pulled { id: id.into(), under: Pixels::ZERO, thread: None, long: None, child: child.into_any_element() }
}

impl Pulled {
    /// This much of its top is under a strip. The gap opens below that, and a finger that lands there is
    /// the strip's.
    pub fn under(mut self, by: Pixels) -> Self {
        self.under = by;
        self
    }

    /// It is about this thread, which is read again with the rest.
    pub fn thread(mut self, thread: LiveHandle) -> Self {
        self.thread = Some(thread);
        self
    }

    /// It is a long list, which two fingers pull from anywhere, and for its thread alone.
    pub fn long(mut self, list: ListState) -> Self {
        self.long = Some(list);
        self
    }
}

impl RenderOnce for Pulled {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let Self { id, under, thread, long, child } = self;
        let state = window.use_keyed_state((id.clone(), "pull"), cx, |_, _| Rc::new(RefCell::new(Pull::default()))).read(cx).clone();
        let mut pull = state.borrow_mut();
        if !pull.step() {
            window.request_animation_frame();
        }
        let raw = gpui_kit::px;
        let at = pull.at.at;
        // The mark is uncovered by the gap, and stays where it is when the page goes on.
        let gap = (pull.gap() > 0.).then(|| {
            let c = colors(cx);
            let lit = motion::follow((id.clone(), "lit"), if pull.armed || pull.since.is_some() { 1. } else { 0. }, motion::QUICK, window, cx);
            div()
                .id((id, "gap"))
                .when(pull.reading, |d| d.role(Role::Status).aria_label(if pull.fingers == 2 { "Refreshing this thread" } else { "Refreshing" }))
                .absolute()
                .top(under)
                .left_0()
                .right_0()
                .h(raw(pull.gap().min(REST)))
                .overflow_hidden()
                .child(mark(pull.part(), pull.since, ui::blend(c.muted_fg, c.tint, lit)).absolute().bottom(px(FOOT)).left(relative(0.5)).ml(px(-MARK / 2.)))
        });
        drop(pull);
        let listens = canvas(
            |bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal),
            move |_, hitbox, window, _| {
                let ears = Ears { pull: state, view: window.current_view(), hitbox, under, thread, long };
                window.on_mouse_event(move |e: &ScrollEvent, phase, window, cx| ears.hear(e, phase, window, cx));
            },
        );
        let [top, ..] = motion::whole([at, 0., 0., 0.], window);
        div()
            .relative()
            .size_full()
            .when(at > 0., |d| d.overflow_hidden())
            // Ahead of the page, so it hears what is its own first and everything else last.
            .child(listens.absolute().inset_0())
            .child(div().relative().size_full().top(raw(top)).child(child))
            .children(gap)
    }
}

thread_local! {
    /// The others are hearing that a finger is not theirs after all.
    static TELLING: Cell<bool> = const { Cell::new(false) };
}

/// What hears the fingers on a page.
struct Ears {
    pull: Rc<RefCell<Pull>>,
    view: EntityId,
    hitbox: Hitbox,
    under: Pixels,
    thread: Option<LiveHandle>,
    long: Option<ListState>,
}

impl Ears {
    fn hear(&self, e: &ScrollEvent, phase: DispatchPhase, window: &mut Window, cx: &mut App) {
        if e.source != ScrollSource::Touch || TELLING.get() {
            return;
        }
        let way = wheel::whole(e);
        let down = f32::from(way.y);
        let mut pull = self.pull.borrow_mut();
        if phase == DispatchPhase::Bubble {
            if pull.hold == Hold::Asked {
                pull.hold = Hold::Not;
                if window.fingers() == 1 && !window.passed_scrolled() && self.may(&pull, e, down, window) {
                    self.take(&mut pull, 1, 0., e, window, cx);
                }
            }
            return;
        }
        if e.touch_phase == TouchPhase::Started {
            // A finger whose end was never heard leaves no page halfway.
            if pull.hold == Hold::Ours {
                pull.let_go(false);
                cx.notify(self.view);
            }
            pull.hold = Hold::Fresh;
        }
        let hold = pull.hold;
        match hold {
            Hold::Not => {}
            // Somebody took what came before this, and has the rest too.
            Hold::Asked => pull.hold = Hold::Not,
            Hold::Fresh if way == Point::default() => {}
            Hold::Fresh => match self.long.as_ref().filter(|_| window.fingers() == 2 && self.may(&pull, e, down, window)) {
                Some(list) => {
                    let scrolled = -list.scroll_px_offset_for_scrollbar().y;
                    self.take(&mut pull, 2, f32::from(scrolled.clamp(Pixels::ZERO, self.under)), e, window, cx);
                }
                None => pull.hold = Hold::Asked,
            },
            Hold::Spent => cx.stop_propagation(),
            Hold::Ours => {
                let (fingers, moved) = (window.fingers(), e.touch_phase == TouchPhase::Moved);
                if moved && fingers == pull.fingers {
                    if pull.gone + down >= 0. {
                        return self.go(&mut pull, down, window, cx);
                    }
                    // Back up past where it began, and from there on it scrolls.
                    pull.let_go(false);
                    pull.hold = Hold::Not;
                    return cx.notify(self.view);
                }
                // One of two that is lifted has let go. One more than there were is no pull any longer.
                let meant = if moved { fingers < pull.fingers } else { e.touch_phase == TouchPhase::Ended };
                let (reads, alone) = (pull.let_go(meant), pull.fingers == 2);
                drop(pull);
                cx.stop_propagation();
                cx.notify(self.view);
                if reads {
                    self.read(alone, cx);
                }
            }
        }
    }

    /// Whether a finger that goes this way from here can pull the page.
    fn may(&self, pull: &Pull, e: &ScrollEvent, down: f32, window: &Window) -> bool {
        down > 0. && !pull.reading && self.hitbox.should_handle_scroll(window) && e.position.y >= self.hitbox.top() + self.under
    }

    fn take(&self, pull: &mut Pull, fingers: usize, hidden: f32, e: &ScrollEvent, window: &mut Window, cx: &mut App) {
        pull.take(fingers, hidden);
        self.go(pull, f32::from(wheel::whole(e).y), window, cx);
        // Whoever has heard that a finger landed waits to hear that it is gone.
        let gone = ScrollEvent { delta: ScrollDelta::Pixels(Point::default()), touch_phase: TouchPhase::Cancelled, ..e.clone() };
        window.defer(cx, move |window, cx| {
            TELLING.set(true);
            window.dispatch_event(PlatformInput::Scroll(gone), cx);
            TELLING.set(false);
        });
    }

    fn go(&self, pull: &mut Pull, down: f32, window: &Window, cx: &mut App) {
        if pull.go(down, window.viewport_size().height.into()) {
            voice::buzz(&[10]);
        }
        cx.stop_propagation();
        cx.notify(self.view);
    }

    /// Ask for what the page shows, or for its thread alone, and close the gap once that is here. It goes on
    /// when the reader has gone to another page meanwhile.
    fn read(&self, alone: bool, cx: &mut App) {
        self.pull.borrow_mut().reading = true;
        let all = (!alone).then(|| store(cx).update(cx, |s, cx| s.refresh_all(cx)));
        let own = self.thread.as_ref().map(|thread| thread.update(cx, |thread, cx| thread.refresh(cx)));
        let (pull, view) = (Rc::downgrade(&self.pull), self.view);
        wait(all.into_iter().chain(own).collect(), cx, move |cx| {
            if let Some(pull) = pull.upgrade() {
                pull.borrow_mut().landed();
                cx.notify(view);
            }
        });
    }
}

/// Call `done` once all of it has been answered, and say so if some of it was refused. One that fails does
/// not take the others with it.
fn wait(asked: Vec<Task<Result<(), ApiError>>>, cx: &mut App, done: impl FnOnce(&mut App) + 'static) {
    cx.spawn(async move |cx| {
        let (least, most) = (cx.background_executor().timer(LEAST), cx.background_executor().timer(MOST));
        let answer = match select(pin!(join_all(asked)), most).await {
            Either::Left((answers, _)) => answers.into_iter().collect::<Result<(), _>>(),
            Either::Right(_) => Err(ApiError::local("The server has not answered.")),
        };
        least.await;
        cx.update(|cx| {
            done(cx);
            if let Err(error) = answer {
                store(cx).update(cx, |s, cx| s.failed("Couldn't refresh", &error, cx));
            }
        });
    })
    .detach();
}

/// Ask for everything on screen again, and for what was said in every open conversation, whichever tab it is
/// in. Asked for again while it is on its way, it does nothing.
pub fn all(cx: &mut App) {
    let shared = store(cx);
    if shared.read(cx).refreshing {
        return;
    }
    let (list, threads) = shared.update(cx, |s, cx| {
        s.refreshing = true;
        cx.notify();
        (s.refresh_all(cx), s.open_threads())
    });
    // Each looks itself up in the store, so not while that is being changed.
    let own: Vec<_> = threads.into_iter().map(|thread| thread.update(cx, |thread, cx| thread.refresh(cx))).collect();
    wait(std::iter::once(list).chain(own).collect(), cx, |cx| {
        store(cx).update(cx, |s, cx| {
            s.refreshing = false;
            cx.notify();
        });
    });
}

/// The key for `all`, wherever one stands. It goes round until the answers are here.
pub fn key(id: &'static str, cx: &App) -> ui::Button {
    let busy = store(cx).read(cx).refreshing;
    let chord = keys::spoken("refresh", cx);
    let tip = match (busy, chord.is_empty()) {
        (true, _) => "Refreshing threads and messages".to_string(),
        (_, true) => "Refresh threads and messages".to_string(),
        _ => format!("Refresh threads and messages ({})", ui::chord(&chord)),
    };
    ui::key(id, i!("refresh-cw"), tip).busy(busy).on_click(|_, _, cx| all(cx))
}

/// One ring of the logo, on its own grid of 64 by 64: half as wide as `half`, with corners as round as
/// `round`, and open by twice `gap`. It starts at one side of the opening and goes round to the other.
#[derive(Clone, Copy)]
struct Ring {
    half: f32,
    round: f32,
    gap: f32,
    /// By how many quarters the opening is turned from the top.
    turned: f32,
}

const RINGS: [Ring; 2] = [Ring { half: 24., round: 10., gap: 6., turned: 0. }, Ring { half: 13., round: 6., gap: 4., turned: 2. }];
/// How thick its strokes are, and how tall the one in the middle is.
const STROKE: f32 = 5.;
const CORE: f32 = 7.;
/// How long one round takes while the page is read, and how far the inner ring is behind.
const ROUND: f32 = 2.2;
const LATE: f32 = 0.14 / ROUND;

impl Ring {
    /// Where one is this part of the way along, from the middle of the mark.
    fn at(&self, part: f32) -> (f32, f32) {
        let (flat, bend) = (self.half - self.round, self.round * FRAC_PI_2);
        let quarter = 2. * flat + bend;
        let gone = self.turned * quarter + self.gap + part * (4. * quarter - 2. * self.gap);
        let (turns, gone) = ((gone / quarter).floor(), gone.rem_euclid(quarter));
        // From the middle of the top to the middle of the right side.
        let place = if gone < flat {
            (gone, -self.half)
        } else if gone < flat + bend {
            let (sin, cos) = ((gone - flat) / self.round).sin_cos();
            (flat + self.round * sin, -flat - self.round * cos)
        } else {
            (self.half, gone - quarter)
        };
        // The other sides are that one, turned.
        (0..turns as usize % 4).fold(place, |(x, y), _| (-y, x))
    }

    fn draw(&self, from: f32, to: f32, within: Bounds<Pixels>, color: Hsla, window: &mut Window) {
        if to - from < 0.01 {
            return;
        }
        let grid = within.size.width / 64.;
        let place = |part: f32| {
            let (x, y) = self.at(part);
            within.center() + point(grid * x, grid * y)
        };
        let mut path = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions { line_width: f32::from(grid) * STROKE, line_cap: LineCap::Round, line_join: LineJoin::Round, ..Default::default() }));
        path.move_to(place(from));
        let steps = ((to - from) * 96.).ceil();
        for n in 1..=steps as usize {
            path.line_to(place(from + (to - from) * n as f32 / steps));
        }
        if let Ok(path) = path.build() {
            window.paint_path(path, color);
        }
    }
}

/// Where the gap in a ring ends and how much of the ring is seen, at this part of a round. It opens, goes
/// once along, and closes.
fn chase(t: f32) -> (f32, f32) {
    (((t - 0.12) / 0.76).clamp(0., 1.), 1. - 0.16 * (t.min(1. - t) / 0.12).min(1.))
}

/// The logo, drawn this far round, or at work since then. The window moves it by itself while it is, so
/// the page is not drawn again for it.
fn mark(part: f32, since: Option<Instant>, color: Hsla) -> impl IntoElement + Styled {
    let core = |within: Bounds<Pixels>, color: Hsla, window: &mut Window| {
        let grid = within.size.width / 64.;
        window.paint_quad(fill(Bounds::centered_at(within.center(), size(grid * STROKE, grid * CORE)), color).corner_radii(grid * (STROKE / 2.)));
    };
    canvas(|_, _, _| {}, move |within, _, window, cx| {
        let Some(since) = since.filter(|_| !motion::calm()) else {
            let part = if since.is_some() { 1. } else { part };
            RINGS.iter().for_each(|ring| ring.draw(0., part, within, color, window));
            if part >= 1. {
                core(within, color, window);
            }
            return;
        };
        window.paint_moving(motion::EVERY, move |window| {
            let rounds = since.elapsed().as_secs_f32() / ROUND;
            for (n, ring) in RINGS.iter().enumerate() {
                let (from, seen) = chase((rounds - n as f32 * LATE).max(0.).fract());
                ring.draw(from, (from + seen).min(1.), within, color, window);
                ring.draw(0., from + seen - 1., within, color, window);
            }
            core(within, color.opacity(0.625 + 0.375 * (rounds * TAU).cos()), window);
        }, cx);
    })
    .size(px(MARK))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{prefs, store::StoreEvent, theme};
    use core::prelude::v1::test;
    use serde_json::json;

    const TALL: f32 = 800.;

    fn held(fingers: usize, hidden: f32) -> Pull {
        let mut pull = Pull::default();
        pull.take(fingers, hidden);
        pull
    }

    #[test]
    fn a_page_is_held_back_more_the_further_it_goes() {
        assert_eq!([0., SLOP].map(|gone| band(gone, TALL)), [0., 0.]);
        let ways = [40., 120., 240., 480.].map(|gone| band(gone, TALL) / gone);
        assert!(ways[1..].windows(2).all(|w| w[1] < w[0]) && ways[3] > 0.2, "{ways:?}");
        assert!(band(170., TALL) < LINE && band(190., TALL) > LINE);
    }

    #[test]
    fn it_refreshes_only_when_it_is_let_go_of_past_the_line() {
        let mut pull = held(1, 0.);
        assert!(!pull.go(100., TALL) && pull.go(100., TALL), "past the line is said when it gets there");
        assert!(!pull.go(10., TALL), "and once");
        // Taken back.
        assert!(!pull.go(-80., TALL) && !pull.let_go(true));
        assert_eq!((pull.at.to, pull.hold, pull.since), (0., Hold::Spent, None));

        let mut pull = held(1, 0.);
        assert!(pull.go(200., TALL) && pull.let_go(true) && pull.since.is_some());
        assert_eq!(pull.at.to, REST);
        // The phone took the finger away.
        let mut pull = held(1, 0.);
        assert!(pull.go(200., TALL) && !pull.let_go(false));
        assert_eq!(pull.at.to, 0.);
    }

    #[test]
    fn a_strip_over_the_page_hides_none_of_the_gap() {
        let mut pull = held(2, 80.);
        pull.go(60., TALL);
        assert!(pull.at.at > band(60., TALL) && pull.gap() == 0. && pull.part() > 0.);
        while !pull.go(4., TALL) {}
        assert!((LINE..LINE + 4.).contains(&pull.gap()), "{}", pull.gap());
        pull.let_go(true);
        assert_eq!(pull.at.to, REST + 80.);
    }

    #[test]
    fn the_rings_are_those_of_the_logo() {
        let near = |ring: Ring, part: f32, x: f32, y: f32| {
            let at = ring.at(part);
            assert!((at.0 - (x - 32.)).abs() < 0.01 && (at.1 - (y - 32.)).abs() < 0.01, "{part}: {at:?}");
        };
        // The ends and the middles of its paths in assets/icons/daedalus.svg.
        for (part, x, y) in [(0., 38., 8.), (0.5, 32., 56.), (1., 26., 8.)] {
            near(RINGS[0], part, x, y);
        }
        for (part, x, y) in [(0., 28., 45.), (0.5, 32., 19.), (1., 36., 45.)] {
            near(RINGS[1], part, x, y);
        }
        for (t, from, seen) in [(0., 0., 1.), (0.5, 0.5, 0.84), (1., 1., 1.)] {
            let now = chase(t);
            assert!((now.0 - from).abs() < 0.001 && (now.1 - seen).abs() < 0.001, "{t}: {now:?}");
        }
    }

    struct Page {
        list: ListState,
        long: bool,
    }

    impl Render for Page {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let rows = list(self.list.clone(), |_, _, _| div().h(gpui_kit::px(40.)).w_full().into_any_element()).size_full();
            let page = pulled("page", div().debug_selector(|| "page".into()).size_full().child(rows));
            div().size_full().child(if self.long { page.long(self.list.clone()) } else { page })
        }
    }

    /// A page of a hundred rows, scrolled down by this much, and how often a pull has asked for it.
    fn page(scrolled: f32, long: bool, cx: &mut TestAppContext) -> (ListState, Rc<Cell<usize>>, &mut VisualTestContext) {
        let asked = Rc::new(Cell::new(0));
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            theme::apply(None, cx);
            let store = crate::store::init(cx);
            store.update(cx, |s, cx| s.pretend("/api/shown", json!([]), cx));
            let asked = asked.clone();
            cx.subscribe(&store, move |_, event: &StoreEvent, _| asked.set(asked.get() + matches!(event, StoreEvent::Route(_)) as usize)).detach();
        });
        let state = ListState::new(100, ListAlignment::Top, gpui_kit::px(100.));
        let (_, cx) = cx.add_window_view({
            let list = state.clone();
            move |_, _| Page { list, long }
        });
        state.scroll_by(gpui_kit::px(scrolled));
        cx.update(|window, _| window.refresh());
        cx.run_until_parked();
        (state, asked, cx)
    }

    fn touch(finger: u64, phase: TouchPhase, y: f32, cx: &mut VisualTestContext) -> f32 {
        cx.simulate_event(TouchEvent { id: TouchId(finger), phase, position: point(gpui_kit::px(100.), gpui_kit::px(y)), predicted_position: None, force: None });
        cx.debug_bounds("page").map_or(0., |b| b.top().into())
    }

    #[gpui_kit::test]
    fn one_finger_pulls_a_page_that_is_at_its_top(cx: &mut TestAppContext) {
        let (list, asked, cx) = page(0., false, cx);
        touch(1, TouchPhase::Started, 100., cx);
        assert!(touch(1, TouchPhase::Moved, 160., cx) > 0.);
        // Not far enough.
        touch(1, TouchPhase::Ended, 160., cx);
        assert_eq!(asked.get(), 0);

        touch(1, TouchPhase::Started, 100., cx);
        assert!(touch(1, TouchPhase::Moved, 400., cx) > LINE);
        assert_eq!(asked.get(), 0, "it refreshed under the finger");
        touch(1, TouchPhase::Ended, 400., cx);
        assert_eq!(asked.get(), 1);
        assert_eq!(list.logical_scroll_top().offset_in_item, Pixels::ZERO);
    }

    #[gpui_kit::test]
    fn the_key_asks_once_and_is_busy_until_it_is_answered(cx: &mut TestAppContext) {
        let (_, asked, cx) = page(0., false, cx);
        let busy = |cx: &mut VisualTestContext| cx.update(|_, cx| store(cx).read(cx).refreshing);
        assert!(!busy(cx));
        cx.update(|_, cx| {
            all(cx);
            all(cx);
        });
        cx.run_until_parked();
        assert_eq!((asked.get(), busy(cx)), (1, true));
        // It is seen to have been asked for, however soon the answer came.
        cx.executor().advance_clock(LEAST);
        cx.run_until_parked();
        assert!(!busy(cx));
        cx.update(|_, cx| all(cx));
        cx.run_until_parked();
        assert_eq!((asked.get(), busy(cx)), (2, true));
    }

    #[gpui_kit::test]
    fn a_page_that_is_scrolled_down_goes_up_first(cx: &mut TestAppContext) {
        let (list, asked, cx) = page(200., false, cx);
        let was = list.scroll_px_offset_for_scrollbar().y;
        touch(1, TouchPhase::Started, 100., cx);
        assert_eq!(touch(1, TouchPhase::Moved, 150., cx), 0.);
        assert_eq!(list.scroll_px_offset_for_scrollbar().y, was + gpui_kit::px(50.));
        // It has reached the top under a finger that began further down, and that one goes on scrolling.
        assert_eq!([400., 600.].map(|y| touch(1, TouchPhase::Moved, y, cx)), [0., 0.]);
        touch(1, TouchPhase::Ended, 600., cx);
        assert_eq!(asked.get(), 0);
    }

    #[gpui_kit::test]
    fn two_fingers_pull_a_long_page_from_anywhere(cx: &mut TestAppContext) {
        let (list, asked, cx) = page(200., true, cx);
        let was = list.scroll_px_offset_for_scrollbar().y;
        touch(1, TouchPhase::Started, 100., cx);
        touch(2, TouchPhase::Started, 100., cx);
        assert!(touch(1, TouchPhase::Moved, 400., cx) > LINE);
        assert_eq!(list.scroll_px_offset_for_scrollbar().y, was, "it scrolled under them");
        // Lifting one of them lets go. It asks for its thread and nothing else, and this one has none.
        touch(2, TouchPhase::Ended, 100., cx);
        let open = touch(1, TouchPhase::Moved, 401., cx);
        assert!(touch(1, TouchPhase::Moved, 500., cx) <= open);
        assert_eq!(asked.get(), 0);
    }

    #[gpui_kit::test]
    fn a_second_finger_ends_the_pull_of_one(cx: &mut TestAppContext) {
        let (_, asked, cx) = page(0., false, cx);
        touch(1, TouchPhase::Started, 100., cx);
        touch(1, TouchPhase::Moved, 400., cx);
        touch(2, TouchPhase::Started, 100., cx);
        touch(1, TouchPhase::Moved, 410., cx);
        touch(1, TouchPhase::Ended, 410., cx);
        assert_eq!(asked.get(), 0);
    }
}
