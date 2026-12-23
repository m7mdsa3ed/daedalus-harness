//! What the box wears while a turn runs. Every one of them only decorates: the transcript and the Stop
//! key say the same in words. The choices are the web client's (components/composer/run-effect.tsx);
//! held, or under calm motion, each is one still moment of itself.

use crate::{
    motion,
    openui::palette,
    prefs::Effect,
    theme::{Colors, colors, px},
};
use gpui_kit::*;
use std::f32::consts::{PI, TAU};

/// A moment well into all of them, for one that is held.
const STILL: f32 = 7.3;

#[derive(IntoElement)]
pub struct Run {
    effect: Effect,
    held: bool,
    /// How round the box is that it is on, or nothing for the foot of the page.
    round: Option<f32>,
}

/// On a box, which has to be `relative`. It goes under what the box holds.
pub fn on_box(effect: Effect, held: bool, round: f32) -> Run {
    Run { effect, held, round: Some(round) }
}

/// Along the foot of the page.
pub fn on_page(effect: Effect, held: bool) -> Run {
    Run { effect, held, round: None }
}

impl RenderOnce for Run {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let still = self.held || motion::calm();
        if !still {
            motion::pace(window, cx);
        }
        let c = colors(cx);
        // Read off the clock, and short of a day so it keeps its fractions.
        let now = web_time::SystemTime::now().duration_since(web_time::UNIX_EPOCH).map_or(0, |d| d.as_millis() % 86_400_000);
        let at = if still { STILL } else { now as f32 / 1_000. };
        let Self { effect, round, held } = self;
        let seen = if held { 0.45 } else { 1. };
        canvas(|_, _, _| {}, move |bounds, _, window, _| draw(effect, bounds, round, at, seen, &c, window)).absolute().inset_0()
    }
}

/// Two spreads from 0 to 1 that never fall into step, the same on every draw.
fn spread(n: usize) -> (f32, f32) {
    ((n as f32 * 0.618_034) % 1., (n as f32 * 0.754_878 + 0.2) % 1.)
}

/// There and back, between 0 and 1.
fn sway(at: f32, seconds: f32) -> f32 {
    0.5 - 0.5 * (at / seconds * PI).cos()
}

fn puff(middle: Point<Pixels>, wide: Pixels, high: Pixels, color: Hsla, window: &mut Window) {
    // The softness is the shadow's: a small core, and the rest of it blur.
    let core = Bounds::centered_at(middle, size(wide * 0.55, high * 0.32));
    window.paint_drop_shadows(core, Corners::all(core.size.height / 2.), &[BoxShadow::new(gpui_kit::px(0.), gpui_kit::px(0.), color).blur_radius(high * 0.4)]);
}

fn smoke(b: Bounds<Pixels>, middle: Pixels, high: Pixels, puffs: usize, hues: bool, at: f32, seen: f32, c: &Colors, window: &mut Window) {
    for n in 0..puffs {
        let (r, q) = spread(n + 1);
        let breath = 0.3 + 0.6 * sway(at + r * 11., 3.5 + 3. * q);
        let x = b.left() + b.size.width * (((n as f32 + 0.5) / puffs as f32) + (q - 0.5) * 0.18).clamp(0.12, 0.88);
        let tone = if hues { palette(n, c) } else { c.tint };
        puff(point(x, middle), b.size.width * (0.3 + 0.25 * r), high, tone.opacity(if c.dark { 0.3 } else { 0.24 } * breath * seen), window);
    }
}

fn draw(effect: Effect, b: Bounds<Pixels>, round: Option<f32>, at: f32, seen: f32, c: &Colors, window: &mut Window) {
    let radius = px(round.unwrap_or(0.));
    let clip = |window: &mut Window, f: &mut dyn FnMut(&mut Window)| window.with_content_mask(Some(ContentMask { bounds: b, ..Default::default() }), |window| f(window));
    match effect {
        Effect::None => {}
        Effect::Smoke => match round {
            Some(_) => smoke(b, b.top(), px(64.), 3, false, at, seen, c, window),
            None => smoke(b, b.bottom(), px(96.), 5, true, at, seen, c, window),
        },
        Effect::Orbit => {
            // Pieces that touch, each a little further round the wheel of colours: long ones down the
            // sides, and small ones round the corners.
            let (w, h, r) = (f32::from(b.size.width), f32::from(b.size.height), f32::from(radius));
            let whole = 2. * (w - 2. * r + h - 2. * r) + TAU * r;
            let thick = f32::from(px(1.6));
            let mut far = 0.;
            while far < whole {
                let (from, to) = (along(far, w, h, r), along(far + 8., w, h, r));
                let turned = (far / whole - at / 4.).rem_euclid(1.) * 5.;
                let tone = crate::ui::blend(palette(turned as usize % 5, c), palette((turned as usize + 1) % 5, c), turned.fract()).opacity(0.85 * seen);
                let straight = from.0 == to.0 || from.1 == to.1;
                let (left, top) = (if straight { from.0.min(to.0) } else { from.0 }, if straight { from.1.min(to.1) } else { from.1 });
                let (wide, high) = if straight { ((from.0 - to.0).abs(), (from.1 - to.1).abs()) } else { (0., 0.) };
                let piece = Bounds::new(b.origin + point(gpui_kit::px(left - thick / 2.), gpui_kit::px(top - thick / 2.)), size(gpui_kit::px(wide + thick), gpui_kit::px(high + thick)));
                window.paint_quad(fill(piece, tone).corner_radii(gpui_kit::px(thick / 2.)));
                far += if straight { 8. } else { 0.7 };
            }
        }
        Effect::Aurora => clip(window, &mut |window| {
            let drift = sway(at, 9.) - 0.5;
            let page = round.is_none();
            for (n, (x, y, wide)) in [(0.2, 0.5, 0.45), (0.55, 0.4, 0.4), (0.82, 0.6, 0.45)].into_iter().enumerate() {
                let middle = point(b.left() + b.size.width * (x + drift * 0.24), b.top() + b.size.height * if page { 1.05 } else { y + drift * 0.1 * (n as f32 - 1.) });
                puff(middle, b.size.width * wide, b.size.height * 1.2, palette(n * 2, c).opacity(if page { 0.4 } else { 0.34 } * seen), window);
            }
        }),
        Effect::Spectrum => {
            let inside = b.size.width - radius * 2.;
            for n in 0..28 {
                let (r, q) = spread(n);
                let place = n as f32 / 27.;
                let tall = px(11. + 24. * (0.35 + 0.65 * (place * PI).sin())) * (0.12 + 0.88 * sway(at + q * 2., 0.55 + r * 0.9));
                let bar = Bounds::new(point(b.left() + radius + (inside - px(3.)) * place, b.bottom() - tall), size(px(3.), tall));
                let tone = palette((place * 4.99) as usize, c);
                window.paint_quad(fill(bar, linear_gradient(0., linear_color_stop(tone.opacity(0.6 * seen), 0.), linear_color_stop(tone.opacity(0.05 * seen), 1.))).corner_radii(Corners { top_left: px(1.5), top_right: px(1.5), ..Default::default() }));
            }
        }
        Effect::Embers => clip(window, &mut |window| {
            for n in 0..14 {
                let (r, q) = spread(n);
                let climb = ((at + q * 5.) / (2.4 + r * 2.6)).fract();
                let glow = if climb < 0.12 { climb / 0.12 } else { 1. - ((climb - 0.12) / 0.88).powi(2) } * 0.95;
                let wide = px(3. + 4. * r);
                let x = b.left() + b.size.width * (0.02 + 0.94 * q) + px(14.) * (sway(at + r * 2., 1.2 + q * 1.4) - 0.5);
                let middle = point(x, b.bottom() + wide - (b.size.height + wide * 2.) * climb);
                let tone = palette(n % 5, c).opacity(glow * seen * 0.8);
                window.paint_quad(fill(Bounds::centered_at(middle, size(wide, wide)), tone).corner_radii(wide / 2.));
            }
        }),
        Effect::Sonar => clip(window, &mut |window| {
            let key = point(b.right() - px(20.), b.bottom() - px(20.));
            for n in 0..3 {
                let t = (at / 3.6 + n as f32 / 3.).fract();
                let wide = px(640.) * crate::ui::ease_out(t);
                let ring = Bounds::centered_at(key, size(wide, wide));
                window.paint_quad(quad(ring, wide / 2., Hsla::transparent_black(), px(1. + 5. * t), c.tint.opacity(0.32 * (1. - t) * seen), BorderStyle::default()));
            }
        }),
    }
}

/// A point `far` along the edge of a box with round corners, from where its top edge begins.
fn along(far: f32, w: f32, h: f32, r: f32) -> (f32, f32) {
    let bend = PI / 2. * r;
    let mut left = far;
    // Each side, the corner after it, and the middle that corner turns about.
    let sides = [
        (w - 2. * r, (r, 0.), (1., 0.), (w - r, r), -PI / 2.),
        (h - 2. * r, (w, r), (0., 1.), (w - r, h - r), 0.),
        (w - 2. * r, (w - r, h), (-1., 0.), (r, h - r), PI / 2.),
        (h - 2. * r, (0., h - r), (0., -1.), (r, r), PI),
    ];
    for (long, from, way, middle, turn) in sides {
        if left <= long {
            return (from.0 + way.0 * left, from.1 + way.1 * left);
        }
        left -= long;
        if left <= bend {
            let a = turn + if bend > 0. { left / bend * TAU / 4. } else { 0. };
            return (middle.0 + r * a.cos(), middle.1 + r * a.sin());
        }
        left -= bend;
    }
    (r, 0.)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn the_way_round_a_box_keeps_to_its_edge_and_comes_back() {
        let (w, h, r) = (300., 90., 20.);
        let whole = 2. * (w - 2. * r + h - 2. * r) + TAU * r;
        let points: Vec<(f32, f32)> = (0..=600).map(|n| along(whole * n as f32 / 600., w, h, r)).collect();
        let step = whole / 600.;
        assert!(points.windows(2).all(|p| (p[1].0 - p[0].0).hypot(p[1].1 - p[0].1) <= step * 1.02));
        assert!(points.iter().all(|(x, y)| *x > -0.01 && *x < w + 0.01 && *y > -0.01 && *y < h + 0.01));
        assert!((points[0].0 - points[600].0).abs() < 0.5 && (points[0].1 - points[600].1).abs() < 0.5);
    }
}
