//! A mouse wheel turned into movement. A notch asks for a hundred pixels at once; here it is caught
//! before anything scrolls and handed on a few pixels a frame, from rest and back to it. A trackpad
//! and a finger already move that way, so theirs goes on as it came, all but the finger's first step
//! (`from_there`).
//!
//! And a push goes one way. GPUI gives a box that scrolls only down whatever came sideways, and the
//! other way round, so a table pushed sideways took its page along. What is handed on from here keeps
//! to the axis the hand began on, with a `HAIR` on the other: enough that nothing reads it as missing,
//! and too little to move anything.
//!
//! And a push stays with what it began on (`Gesture`): a box that the page brings under the pointer
//! while it is being scrolled does not take the rest of it.

use crate::motion::{self, Clock, Feel, Moving};
use gpui_kit::*;
use std::cell::RefCell;
use crate::instant::Instant;

/// How a push goes out. It gathers speed before it loses it: fastest at once, its first frame was the
/// largest, and every notch of a slow wheel was a jerk.
const PUSH: Feel = Feel(0.24, 1.);
/// The most a frame counts for that comes after a quicker one.
const BEAT: f32 = 1. / 60.;
/// How close to its end a push counts as there.
const NEAR: f32 = 0.3;
/// What a notch of three lines is worth in a browser.
const LINE: f32 = 100. / 3.;
/// A push no trackpad opens with.
const NOTCH: f32 = 50.;
/// Not nothing, and not movement.
const HAIR: f32 = 1e-12;
/// How long nothing comes, in seconds, before the next push is a new one. No wheel says when it is let go of.
const REST: f32 = 0.5;
/// How far a pointer goes between two pushes before the second is meant for where it is now.
const STRAY: f32 = 10.;

/// One scroll of the hand, from its first push to its rest, and which boxes may have it.
#[derive(Default)]
struct Gesture {
    /// When the last push came, and where.
    last: Option<(Instant, Point<Pixels>)>,
    /// What was under the pointer before the page moved.
    boxes: Vec<u64>,
    /// The page has moved, so whatever is under the pointer from here on was brought there.
    page: bool,
    /// A box has taken the push that is being handed on.
    taken: bool,
}

impl Gesture {
    /// A push as it came from the hand.
    fn pushed(&mut self, event: &ScrollEvent, now: Instant) {
        // A finger says when it lands, and may rest and wander until it leaves.
        let anew = event.touch_phase == TouchPhase::Started
            || event.source == ScrollSource::Pointer
                && self.last.is_none_or(|(when, at)| {
                    let gone = event.position - at;
                    now.duration_since(when).as_secs_f32() > REST || f32::from(gone.x.abs().max(gone.y.abs())) > STRAY
                });
        if anew {
            *self = Self::default();
        }
        self.last = Some((now, event.position));
    }

    fn allows(&mut self, own: u64) -> bool {
        if self.boxes.contains(&own) {
            return true;
        }
        if !self.page {
            self.boxes.push(own);
        }
        !self.page
    }

    /// A push has been handed on. What no box took went to the page.
    fn sent(&mut self, by: Point<Pixels>, now: Instant) {
        self.page |= !self.taken && by.y.abs() > by.x.abs();
        if let Some((when, _)) = &mut self.last {
            *when = now;
        }
    }
}

#[derive(Default)]
struct Wheel {
    /// What is left of a push, across and down. Each goes from there to 0.
    going: [Moving; 2],
    /// Not yet a whole device pixel.
    owed: Point<f32>,
    at: Point<Pixels>,
    modifiers: Modifiers,
    clock: Clock,
    /// How long the last frame took.
    took: f32,
    running: bool,
    sending: bool,
    /// The last push that was already fine: what follows it is the same hand.
    fine: Option<Instant>,
    axis: OngoingScroll,
    /// The push being handed on, before it was kept to one axis.
    whole: Option<Point<Pixels>>,
    gesture: Gesture,
}

thread_local! {
    static WHEEL: RefCell<Wheel> = Default::default();
}

/// How far a wheel was turned, or nothing when it was not one.
fn notch(delta: &ScrollDelta, since_fine: Option<f32>) -> Option<Point<f32>> {
    if let ScrollDelta::Lines(l) = delta {
        return Some(point(l.x * LINE, l.y * LINE));
    }
    // The page's backend knows whole pages too, which come as their pixels.
    let p = delta.pixel_delta(px(LINE));
    let (x, y) = (f32::from(p.x), f32::from(p.y));
    let straight = x == 0. || y == 0.;
    (straight && x.abs().max(y.abs()) >= NOTCH && since_fine.is_none_or(|s| s > 0.2)).then(|| point(x, y))
}

/// A push along one axis, and a hair along the other.
fn one_way(by: Point<Pixels>) -> Point<Pixels> {
    let fill = |v: Pixels| if v == Pixels::ZERO { px(HAIR) } else { v };
    if by == Point::default() { by } else { point(fill(by.x), fill(by.y)) }
}

/// The push as the hand made it, its first step whole too: for what is moved both ways at once, and
/// for a gesture that counts how far the hand went.
pub fn whole(event: &ScrollEvent) -> Point<Pixels> {
    WHEEL.with_borrow(|w| w.whole).unwrap_or_else(|| event.delta.pixel_delta(px(LINE)))
}

/// Whether a box may take a push up or down: not one that the page brought under the pointer.
pub fn allows(own: u64) -> bool {
    WHEEL.with_borrow_mut(|w| w.gesture.allows(own))
}

/// A box has taken the push, so the page does not get it.
pub fn taken() {
    WHEEL.with_borrow_mut(|w| w.gesture.taken = true);
}

/// Hands a push on to what is under it.
fn send(event: ScrollEvent, whole: Point<Pixels>, window: &mut Window, cx: &mut App) {
    WHEEL.with_borrow_mut(|w| (w.sending, w.whole, w.gesture.taken) = (true, Some(whole), false));
    window.dispatch_event(PlatformInput::Scroll(event), cx);
    WHEEL.with_borrow_mut(|w| {
        (w.sending, w.whole) = (false, None);
        w.gesture.sent(whole, Instant::now());
    });
}

/// One more push on top of what is left of the last. Turned back, it goes back at once.
fn push(going: &mut Moving, by: f32) {
    if going.at * by > 0. {
        *going = Moving::default();
    }
    going.at -= by;
}

/// How much of the time a frame took counts. The first after a rest is often a slow one, and is not to
/// use up the way. Where they all are, a push keeps to the clock, or it would go in slow motion.
fn counted(took: f32, before: f32) -> f32 {
    took.clamp(0.004, before.max(BEAT))
}

/// How much of a push goes out in this many seconds.
fn part(going: &mut Moving, seconds: f32) -> f32 {
    let from = going.at;
    going.step(seconds, PUSH, NEAR);
    going.at - from
}

/// A finger is not read as a push until it has gone a little way, and then all of that comes at once:
/// the page stood still, and leapt. It starts from where the finger was read as one instead.
fn from_there(by: Point<Pixels>) -> Point<Pixels> {
    let slop = f32::from(GestureTuning::default().touch_slop);
    let rest = |v: Pixels| px(f32::from(v).signum() * (f32::from(v).abs() - slop).max(0.));
    point(rest(by.x), rest(by.y))
}

/// Laid over the window, under nothing: it only listens.
pub fn listen() -> impl IntoElement {
    canvas(|_, _, _| {}, |_, _, window, _| {
        window.on_mouse_event(|event: &ScrollEvent, phase, window, cx| {
            if phase != DispatchPhase::Capture {
                return;
            }
            let mut on = None;
            let taken = WHEEL.with_borrow_mut(|w| {
                if w.sending {
                    return false;
                }
                w.gesture.pushed(event, Instant::now());
                // A turn with a key held is a zoom, and wants its notches.
                if event.modifiers.control || event.modifiers.platform || event.modifiers.alt {
                    return false;
                }
                let whole = event.delta.pixel_delta(px(LINE));
                let notched = (event.source == ScrollSource::Pointer && !motion::calm()).then(|| notch(&event.delta, w.fine.map(|at| at.elapsed().as_secs_f32()))).flatten();
                let Some(by) = notched else {
                    if event.source == ScrollSource::Pointer {
                        w.fine = Some(Instant::now());
                        w.going = Default::default();
                    }
                    let mut kept = whole;
                    w.axis.filter(&mut kept, event.touch_phase);
                    // The phases say when a finger lands and leaves, and carry nothing.
                    if kept != Point::default() {
                        if event.source == ScrollSource::Touch && event.touch_phase == TouchPhase::Started {
                            kept = from_there(kept);
                        }
                        on = Some((ScrollEvent { delta: ScrollDelta::Pixels(one_way(kept)), ..event.clone() }, whole));
                    }
                    return false;
                };
                let [across, down] = &mut w.going;
                push(across, by.x);
                push(down, by.y);
                // A wheel turned down after it was turned sideways goes down.
                let other = if by.y.abs() > by.x.abs() { across } else { down };
                *other = Moving::default();
                (w.at, w.modifiers) = (event.position, event.modifiers);
                true
            });
            // Not from in here: the listeners are out while one of them runs.
            if let Some((event, whole)) = on {
                cx.stop_propagation();
                window.defer(cx, move |window, cx| send(event, whole, window, cx));
            }
            if taken {
                cx.stop_propagation();
                if !WHEEL.with_borrow_mut(|w| std::mem::replace(&mut w.running, true)) {
                    WHEEL.with_borrow_mut(|w| {
                        w.clock.stop();
                        w.clock.tick();
                        w.took = 0.;
                    });
                    window.on_next_frame(turn);
                }
            }
        });
    })
    .absolute()
    .size_0()
}

fn turn(window: &mut Window, cx: &mut App) {
    let grain = window.scale_factor();
    let now = window.mouse_position();
    let sent = WHEEL.with_borrow_mut(|w| {
        // The hand has gone somewhere else, and what it left is not for there.
        if f32::from((now.x - w.at.x).abs().max((now.y - w.at.y).abs())) > 40. {
            w.going = Default::default();
        }
        let took = w.clock.tick();
        let seconds = counted(took, std::mem::replace(&mut w.took, took));
        let [x, y] = w.going.each_mut().map(|going| part(going, seconds));
        w.owed = point(w.owed.x + x, w.owed.y + y);
        if w.going.iter().all(Moving::resting) && w.owed.x.abs().max(w.owed.y.abs()) * grain < 1. {
            (w.running, w.owed) = (false, Default::default());
            return None;
        }
        let whole = |v: f32| (v * grain).trunc() / grain;
        let out = point(whole(w.owed.x), whole(w.owed.y));
        w.owed = point(w.owed.x - out.x, w.owed.y - out.y);
        let by = point(px(out.x), px(out.y));
        Some((ScrollEvent { position: now, delta: ScrollDelta::Pixels(one_way(by)), modifiers: w.modifiers, touch_phase: TouchPhase::Moved, source: ScrollSource::Pointer }, by))
    });
    let Some((event, by)) = sent else { return };
    if by != Point::default() {
        send(event, by, window, cx);
    }
    window.on_next_frame(turn);
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_wheel_is_told_from_a_trackpad() {
        let pixels = |x: f32, y: f32| ScrollDelta::Pixels(point(px(x), px(y)));
        assert_eq!(notch(&pixels(0., -100.), None), Some(point(0., -100.)));
        assert_eq!(notch(&pixels(0., -4.), None), None);
        assert_eq!(notch(&pixels(-8., -90.), None), None);
        // A hard flick is large in the middle, but it did not start that way.
        assert_eq!(notch(&pixels(0., -140.), Some(0.02)), None);
        assert_eq!(notch(&ScrollDelta::Lines(point(0., 3.)), Some(0.02)), Some(point(0., 100.)));
    }

    #[test]
    fn a_push_goes_one_way() {
        assert_eq!(one_way(Point::default()), Point::default());
        let along = one_way(point(px(40.), px(0.)));
        assert!(along.x == px(40.) && along.y != px(0.));
        // Too little to move what is there.
        assert_eq!(px(-120.) + along.y, px(-120.));
    }

    #[test]
    fn a_push_stays_with_what_it_began_on() {
        let (start, down) = (Instant::now(), point(px(0.), px(-30.)));
        let at = |ms: u64| start + std::time::Duration::from_millis(ms);
        let push = |y: f32| ScrollEvent { position: point(px(50.), px(y)), delta: ScrollDelta::Pixels(down), ..Default::default() };
        let mut g = Gesture::default();
        // Begun on the page, a box that comes by does not get it.
        g.pushed(&push(100.), at(0));
        g.sent(down, at(0));
        g.pushed(&push(100.), at(300));
        assert!(!g.allows(1));
        // After a rest, or somewhere else, it does.
        g.pushed(&push(100.), at(900));
        assert!(g.allows(1));
        g.sent(down, at(900));
        // Begun on that one, it keeps it when the hand turns back, and the next one is still passed.
        g.pushed(&push(104.), at(1000));
        assert!(g.allows(1) && !g.allows(2));
        g.pushed(&push(150.), at(1100));
        assert!(g.allows(2));
        // A finger keeps to it for as long as it is down.
        let finger = |y: f32, touch_phase| ScrollEvent { source: ScrollSource::Touch, touch_phase, ..push(y) };
        g.pushed(&finger(300., TouchPhase::Started), at(1200));
        g.sent(down, at(1200));
        g.pushed(&finger(100., TouchPhase::Moved), at(4000));
        assert!(!g.allows(1));
        g.pushed(&finger(100., TouchPhase::Started), at(4100));
        assert!(g.allows(1));
    }

    fn pushed(by: f32) -> Moving {
        let mut going = Moving::default();
        push(&mut going, by);
        going
    }

    #[test]
    fn a_push_arrives_whole() {
        let (mut going, mut gone, mut frames) = (pushed(100.), 0., 0);
        while !going.resting() {
            gone += part(&mut going, 1. / 60.);
            frames += 1;
        }
        assert!((gone - 100.).abs() < 0.01 && (12..30).contains(&frames), "{gone} in {frames}");
    }

    #[test]
    fn a_push_starts_from_rest() {
        let mut going = pushed(100.);
        let steps: Vec<f32> = (0..6).map(|_| part(&mut going, 1. / 60.)).collect();
        assert!(steps[0] < steps[1] && steps[1] < steps[2] && steps[5] < steps[2], "{steps:?}");
    }

    #[test]
    fn a_slow_frame_is_no_leap_and_a_slow_screen_is_on_time() {
        let mut going = pushed(100.);
        part(&mut going, counted(0.005, 0.));
        let next = part(&mut going, counted(0.05, 0.005));
        assert!(next < 15., "{next}");
        // With all of them slow it still arrives when it would have.
        let (mut going, mut before, mut passed) = (pushed(100.), 0., 0.);
        while !going.resting() {
            part(&mut going, counted(0.05, before));
            (before, passed) = (0.05, passed + 0.05);
        }
        assert!(passed < 0.5, "{passed}");
    }

    #[test]
    fn a_push_goes_on_from_the_one_before() {
        let mut going = pushed(100.);
        let last = (0..4).map(|_| part(&mut going, 1. / 60.)).last().unwrap();
        push(&mut going, 100.);
        assert!(part(&mut going, 1. / 60.) > last);
        // Turned back, it goes back at once.
        push(&mut going, -100.);
        assert!(part(&mut going, 1. / 60.) < 0.);
    }

    #[test]
    fn a_finger_starts_where_it_was_read_as_a_push() {
        let from = |x: f32, y: f32| from_there(point(px(x), px(y)));
        assert_eq!(from(0., 10.), point(px(0.), px(2.)));
        assert_eq!(from(-11., 0.), point(px(-3.), px(0.)));
        // Gone both ways at once, it may have gone less than that either way.
        assert_eq!(from(0., 6.), Point::default());
    }
}
