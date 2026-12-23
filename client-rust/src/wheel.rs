//! A mouse wheel turned into movement. A notch asks for a hundred pixels at once; here it is caught
//! before anything scrolls and handed on a few pixels a frame. A trackpad and a finger already move
//! that way, so theirs goes on as it came.
//!
//! And a push goes one way. GPUI gives a box that scrolls only down whatever came sideways, and the
//! other way round, so a table pushed sideways took its page along. What is handed on from here keeps
//! to the axis the hand began on, with a `HAIR` on the other: enough that nothing reads it as missing,
//! and too little to move anything.

use crate::motion::{self, Clock};
use gpui_kit::*;
use std::cell::RefCell;
use web_time::Instant;

/// How long a push takes to lose two thirds of itself.
const EASE: f32 = 0.075;
/// What a notch of three lines is worth in a browser.
const LINE: f32 = 100. / 3.;
/// A push no trackpad opens with.
const NOTCH: f32 = 50.;
/// Not nothing, and not movement.
const HAIR: f32 = 1e-12;

#[derive(Default)]
struct Wheel {
    left: Point<f32>,
    /// Not yet a whole device pixel.
    owed: Point<f32>,
    at: Point<Pixels>,
    modifiers: Modifiers,
    clock: Clock,
    running: bool,
    sending: bool,
    /// The last push that was already fine: what follows it is the same hand.
    fine: Option<Instant>,
    axis: OngoingScroll,
    /// The push being handed on, before it was kept to one axis.
    whole: Option<Point<Pixels>>,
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

/// The push as the hand made it, for what is moved both ways at once.
pub fn whole(event: &ScrollEvent) -> Point<Pixels> {
    WHEEL.with_borrow(|w| w.whole).unwrap_or_else(|| event.delta.pixel_delta(px(LINE)))
}

/// Hands a push on to what is under it.
fn send(event: ScrollEvent, whole: Point<Pixels>, window: &mut Window, cx: &mut App) {
    WHEEL.with_borrow_mut(|w| (w.sending, w.whole) = (true, Some(whole)));
    window.dispatch_event(PlatformInput::Scroll(event), cx);
    WHEEL.with_borrow_mut(|w| (w.sending, w.whole) = (false, None));
}

/// How much of what is left goes out in a frame this long.
fn part(left: f32, seconds: f32) -> f32 {
    if left.abs() < 0.6 { left } else { left * (1. - (-seconds / EASE).exp()) }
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
                // A turn with a key held is a zoom, and wants its notches.
                if w.sending || event.modifiers.control || event.modifiers.platform || event.modifiers.alt {
                    return false;
                }
                let whole = event.delta.pixel_delta(px(LINE));
                let notched = (event.source == ScrollSource::Pointer && !motion::calm()).then(|| notch(&event.delta, w.fine.map(|at| at.elapsed().as_secs_f32()))).flatten();
                let Some(by) = notched else {
                    if event.source == ScrollSource::Pointer {
                        w.fine = Some(Instant::now());
                        w.left = Default::default();
                    }
                    let mut kept = whole;
                    w.axis.filter(&mut kept, event.touch_phase);
                    // The phases say when a finger lands and leaves, and carry nothing.
                    if kept != Point::default() {
                        on = Some((ScrollEvent { delta: ScrollDelta::Pixels(one_way(kept)), ..event.clone() }, whole));
                    }
                    return false;
                };
                // Turned back, it goes back at once.
                let join = |left: f32, by: f32| if left * by < 0. { by } else { left + by };
                w.left = point(join(w.left.x, by.x), join(w.left.y, by.y));
                // A wheel turned down after it was turned sideways goes down.
                if by.y.abs() > by.x.abs() { w.left.x = 0. } else { w.left.y = 0. }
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
            w.left = Default::default();
        }
        let seconds = w.clock.tick().clamp(0.004, 0.05);
        let step = point(part(w.left.x, seconds), part(w.left.y, seconds));
        w.left = point(w.left.x - step.x, w.left.y - step.y);
        w.owed = point(w.owed.x + step.x, w.owed.y + step.y);
        if w.left == Point::default() && w.owed.x.abs().max(w.owed.y.abs()) * grain < 1. {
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
    fn a_push_arrives_whole() {
        let (mut left, mut gone, mut frames) = (100_f32, 0., 0);
        while left != 0. {
            let step = part(left, 1. / 60.);
            left -= step;
            gone += step;
            frames += 1;
        }
        assert!((gone - 100.).abs() < 0.01 && (15..60).contains(&frames), "{gone} in {frames}");
    }
}
