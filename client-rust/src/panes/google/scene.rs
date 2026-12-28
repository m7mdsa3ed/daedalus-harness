//! What stands in for an answer that is on its way: each app at its own work, small. A scene is only where its
//! pieces are at a moment of its round, and the window paints it again by itself, so nothing is drawn for it.

use crate::{motion, platform::now_ms, theme::px, tools::google::Service};
use gpui_kit::*;
use std::f32::consts::PI;

const WIDE: f32 = 44.;
const TALL: f32 = 30.;
/// How long a round takes, in milliseconds.
const ROUND: i64 = 2_200;
/// The moment that says the most, for a reader who wants nothing to move.
const STILL: f32 = 0.42;

#[derive(Clone, Copy, Debug)]
struct Bit {
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    round: f32,
    seen: f32,
}

fn bit(x: f32, y: f32, w: f32, h: f32, round: f32, seen: f32) -> Bit {
    Bit { x, y, w, h, round, seen }
}

/// Up and down again once in the round, beginning at `from`.
fn swell(t: f32, from: f32, long: f32) -> f32 {
    let at = (t - from).rem_euclid(1.);
    if at < long { (at / long * PI).sin() } else { 0. }
}

fn ramp(t: f32, from: f32, to: f32) -> f32 {
    motion::smooth((t - from) / (to - from))
}

fn bits(service: Service, t: f32) -> Vec<Bit> {
    match service {
        // A letter comes up out of its envelope and is off.
        Service::Gmail => {
            let (up, off) = (ramp(t, 0.05, 0.4), ramp(t, 0.55, 0.85));
            let seen = ramp(t, 0., 0.15) * (1. - ramp(t, 0.65, 0.88));
            let (x, y) = (12. + 12. * off, 14. - 12. * up);
            vec![
                bit(x, y, 18., 13., 2., 0.75 * seen),
                bit(x + 3., y + 3., 9., 1.5, 0.75, 0.5 * seen),
                bit(8., 13., 26., 16., 3., 0.24),
                bit(8., 13., 26., 2., 1., 0.6),
            ]
        }
        // The days of a month, looked through one after another.
        Service::Calendar => {
            let days = (0..12).map(|n| bit(4. + (n % 4) as f32 * 9.5, 7. + (n / 4) as f32 * 7.5, 8., 6., 2., 0.18 + 0.72 * swell(t, n as f32 / 12., 0.3)));
            std::iter::once(bit(4., 1., 36.5, 3.5, 1.75, 0.6)).chain(days).collect()
        }
        // Sheets of a stack, dealt past.
        Service::Drive => (0..3)
            .map(|n| {
                let at = (t + n as f32 / 3.).rem_euclid(1.);
                let off = (at - 0.5) * 2.;
                bit(2. + 26. * at, 4. + 3. * off * off, 14., 20., 3., 0.75 * (at * PI).sin())
            })
            .collect(),
        // Lines written down a page.
        Service::Docs => {
            let gone = 1. - ramp(t, 0.88, 1.);
            let lines = (0..5).map(|n| {
                let from = n as f32 * 0.14;
                bit(13., 6. + n as f32 * 4.6, (if n == 4 { 10. } else { 18. }) * ramp(t, from, from + 0.18), 2., 1., 0.8 * gone)
            });
            std::iter::once(bit(9., 1., 26., 28., 3., 0.16)).chain(lines).collect()
        }
        // A wave goes through the cells from their corner.
        Service::Sheets => (0..16)
            .map(|n| {
                let (row, column) = ((n / 4) as f32, (n % 4) as f32);
                bit(3. + column * 9.8, 2. + row * 6.8, 9., 5.5, 1., 0.16 + 0.7 * swell(t, (row + column) / 8., 0.35))
            })
            .collect(),
        // Slides go by, the one in the middle nearest.
        Service::Slides => (0..3)
            .map(|n| {
                let at = (n as f32 / 3. - t).rem_euclid(1.);
                let near = (at * PI).sin();
                let (w, h) = (12. + 8. * near, 9. + 6. * near);
                bit(1. + 30. * at - 4. * near, (TALL - h) / 2., w, h, 2.5, 0.1 + 0.7 * near)
            })
            .collect(),
        // Somebody is writing.
        Service::Chat => {
            let dots = (0..3).map(|n| bit(13.5 + n as f32 * 6.5, 11.5 - 3. * swell(t, n as f32 * 0.12, 0.4), 4., 4., 2., 0.85));
            [bit(6., 3., 32., 19., 9., 0.18), bit(11., 20., 6., 6., 2., 0.18)].into_iter().chain(dots).collect()
        }
        // Boxes ticked from the top.
        Service::Tasks => (0..3)
            .flat_map(|n| {
                let (y, from) = (3. + n as f32 * 9., n as f32 * 0.25);
                let done = ramp(t, from + 0.05, from + 0.18) * (1. - ramp(t, 0.9, 1.));
                [bit(5., y, 6., 6., 2., 0.2 + 0.7 * done), bit(15., y + 2., 24. - n as f32 * 4., 2., 1., 0.45 - 0.2 * done)]
            })
            .collect(),
    }
}

pub(super) fn at_work(service: Service, tone: Hsla) -> impl IntoElement {
    canvas(|_, _, _| {}, move |bounds, _, window, cx| {
        let paint = move |t: f32, window: &mut Window| {
            for b in bits(service, t) {
                let at = Bounds::new(point(bounds.left() + px(b.x), bounds.top() + px(b.y)), size(px(b.w), px(b.h)));
                window.paint_quad(fill(at, tone.opacity(b.seen)).corner_radii(px(b.round)));
            }
        };
        if motion::calm() {
            return paint(STILL, window);
        }
        window.paint_moving(motion::EVERY, move |window| {
            // Nobody can see this one. What moves is only ever painted near where it first was.
            window.paint_quad(fill(bounds, tone.opacity(0.004)));
            paint(now_ms().rem_euclid(ROUND) as f32 / ROUND as f32, window)
        }, cx);
    })
    .flex_shrink_0()
    .w(px(WIDE))
    .h(px(TALL))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    /// What is outside of the box would be cut off, or left behind where the window does not paint again.
    #[test]
    fn every_scene_stays_in_its_box() {
        for service in Service::ALL {
            for n in 0..=100 {
                for b in bits(service, n as f32 / 100.) {
                    assert!(b.x >= 0. && b.y >= 0. && b.x + b.w <= WIDE && b.y + b.h <= TALL && (0. ..=1.).contains(&b.seen), "{} at {n}: {b:?}", service.name());
                }
            }
        }
    }

    #[test]
    fn a_still_scene_shows_something() {
        assert!(Service::ALL.into_iter().all(|s| bits(s, STILL).iter().any(|b| b.seen > 0.4)));
    }
}
