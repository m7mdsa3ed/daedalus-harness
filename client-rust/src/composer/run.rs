//! What the box wears while a turn runs. Every one of them only decorates: the transcript and the Stop
//! key say the same in words. The first six are the web client's (components/composer/run-effect.tsx);
//! held, or under calm motion, each is one still moment of itself.

use crate::{
    motion,
    openui::palette,
    prefs::{ComposerLook, Effect, Hues, Layout, Pace, Rule, Strength},
    theme::{Colors, colors, px},
    ui::blend,
};
use gpui_kit::*;
use std::{f32::consts::{PI, TAU}, time::Duration};

/// A moment well into all of them, for one that is held.
const STILL: f32 = 7.3;

#[derive(IntoElement)]
pub struct Run {
    effect: Effect,
    pace: Pace,
    strength: Strength,
    hues: Hues,
    held: bool,
    /// How round the box is that it is on, or nothing for the page.
    round: Option<f32>,
    /// All of the page, and not only its foot.
    whole: bool,
    /// Words on the page itself have no outline to go round, only this.
    rule: Option<Rule>,
}

/// On a box, which has to be `relative`. It goes under what the box holds.
pub fn on_box(look: &ComposerLook, held: bool, round: f32) -> Run {
    let rule = (look.layout() == Layout::Page).then_some(look.page.rule);
    Run { round: Some(round), whole: false, rule, ..on_page(look, held) }
}

/// Along the foot of the page, or over all of it where the look `fills` it.
pub fn on_page(look: &ComposerLook, held: bool) -> Run {
    Run { effect: look.effect, pace: look.pace, strength: look.strength, hues: look.hues, held, round: None, whole: look.fills(), rule: None }
}

impl RenderOnce for Run {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let still = self.held || motion::calm();
        let speed = match self.pace { Pace::Slow => 0.55, Pace::Normal => 1., Pace::Fast => 1.7 };
        let strong = match self.strength { Strength::Soft => 0.55, Strength::Normal => 1., Strength::Strong => 1.6 };
        let brush = Brush {
            round: self.round.map(|r| f32::from(px(r))),
            whole: self.whole,
            at: STILL,
            seen: strong * if self.held { 0.45 } else { 1. },
            hues: self.hues,
            c: colors(cx),
        };
        // What is as large as the page is slow and soft: half of the steps look the same, for half of the work.
        let every = if self.whole { motion::EVERY.max(Duration::from_millis(33)) } else { motion::EVERY };
        let effect = self.effect;
        let rule = self.rule.filter(|_| matches!(effect, Effect::Orbit | Effect::Comet | Effect::Halo | Effect::Gemini));
        canvas(|_, _, _| {}, move |bounds, _, window, cx| {
            let paint = move |brush: &Brush, window: &mut Window| match rule {
                None => draw(effect, bounds, brush, window),
                Some(rule) => {
                    let out = px(20.);
                    let part = if rule == Rule::Side {
                        Bounds::new(point(bounds.left() - out, bounds.top()), size(out + px(4.), bounds.size.height))
                    } else {
                        Bounds::new(point(bounds.left(), bounds.top() - out), size(bounds.size.width, out + px(4.)))
                    };
                    window.with_content_mask(Some(ContentMask { bounds: part }), |window| draw(effect, bounds, brush, window))
                }
            };
            if still {
                return paint(&brush, window);
            }
            window.paint_moving(every, move |window| {
                // Read off the clock, and short of an hour so that it keeps its fractions.
                let now = web_time::SystemTime::now().duration_since(web_time::UNIX_EPOCH).map_or(0., |d| d.as_secs_f64());
                paint(&Brush { at: (now * speed % 3_600.) as f32, ..brush }, window)
            }, cx);
        }).absolute().inset_0()
    }
}

/// What every effect is drawn with.
#[derive(Clone, Copy)]
struct Brush {
    round: Option<f32>,
    whole: bool,
    at: f32,
    seen: f32,
    hues: Hues,
    c: Colors,
}

impl Brush {
    /// The colour of its `n`th part, for an effect that is many colours by itself.
    fn hue(&self, n: usize) -> Hsla {
        if self.hues == Hues::Accent { self.c.tint } else { palette(n, &self.c) }
    }
    /// The same, for one that is the accent's.
    fn own(&self, n: usize) -> Hsla {
        if self.hues == Hues::Many { palette(n, &self.c) } else { self.c.tint }
    }
    /// A place round the wheel of colours, between two of them.
    fn wheel(&self, turned: f32) -> Hsla {
        let turned = turned.rem_euclid(1.) * 5.;
        blend(self.hue(turned as usize % 5), self.hue((turned as usize + 1) % 5), turned.fract())
    }
    /// The same round Gemini's colours: blue, violet, rose and back.
    fn gem(&self, turned: f32) -> Hsla {
        const GEM: [u32; 4] = [0x4285f4, 0x9b72cb, 0xd96570, 0x9b72cb];
        if self.hues != Hues::Own {
            return self.wheel(turned);
        }
        let turned = turned.rem_euclid(1.) * 4.;
        let tone = |n: usize| Hsla::from(rgb(GEM[n % 4]));
        blend(tone(turned as usize), tone(turned as usize + 1), turned.fract())
    }
}

/// Going about, between -1 and 1, and never the same way twice. Near by in `at` is near by in what it says.
fn wander(at: f32, seed: f32) -> f32 {
    ((at + seed).sin() + 0.6 * (at * 1.618 + seed * 2.7).sin() + 0.4 * (at * 0.447 + seed * 5.1).sin()) / 2.
}

/// How far something is through its life, and which life that is, so that it can be another one each time.
fn life(at: f32, seconds: f32, first: f32) -> (f32, usize) {
    let lives = at / seconds + first;
    (lives.fract(), lives as usize)
}

/// Two spreads from 0 to 1 that never fall into step, the same on every draw.
fn spread(n: usize) -> (f32, f32) {
    ((n as f32 * 0.618_034) % 1., (n as f32 * 0.754_878 + 0.2) % 1.)
}

/// There and back, between 0 and 1.
fn sway(at: f32, seconds: f32) -> f32 {
    0.5 - 0.5 * (at / seconds * PI).cos()
}

/// Pixels of the screen, for numbers that have been scaled already.
fn raw(n: f32) -> Pixels {
    gpui_kit::px(n)
}

/// As many as fit a width, one for each `every`.
fn many(wide: Pixels, every: f32, least: usize, most: usize) -> usize {
    ((wide / px(every)) as usize).clamp(least, most)
}

fn puff(middle: Point<Pixels>, wide: Pixels, high: Pixels, color: Hsla, window: &mut Window) {
    // The softness is the shadow's: a small core, and the rest of it blur.
    glow(Bounds::centered_at(middle, size(wide * 0.55, high * 0.32)), high * 0.4, color, window);
}

fn glow(core: Bounds<Pixels>, blur: Pixels, color: Hsla, window: &mut Window) {
    window.paint_drop_shadows(core, Corners::all(core.size.width.min(core.size.height) / 2.), &[BoxShadow::new(raw(0.), raw(0.), color).blur_radius(blur)]);
}

/// A point of light: a hard middle in a soft ground.
fn spark(middle: Point<Pixels>, wide: Pixels, color: Hsla, window: &mut Window) {
    puff(middle, wide * 5., wide * 5., color.opacity(0.4), window);
    window.paint_quad(fill(Bounds::centered_at(middle, size(wide, wide)), color).corner_radii(wide / 2.));
}

/// A star of four points with hollow sides.
fn sparkle(middle: Point<Pixels>, high: Pixels, turn: f32, color: Hsla, window: &mut Window) {
    let spot = |eighth: usize, far: Pixels| {
        let a = turn + eighth as f32 * PI / 4.;
        middle + point(far * a.sin(), far * a.cos())
    };
    let mut star = PathBuilder::fill();
    star.move_to(spot(0, high / 2.));
    (0..4).for_each(|n| star.curve_to(spot(n * 2 + 2, high / 2.), spot(n * 2 + 1, high * 0.07)));
    star.close();
    if let Ok(path) = star.build() {
        window.paint_path(path, color);
    }
}

fn draw(effect: Effect, b: Bounds<Pixels>, brush: &Brush, window: &mut Window) {
    if b.size.width <= raw(1.) || b.size.height <= raw(1.) {
        return;
    }
    let (at, seen, page) = (brush.at, brush.seen, brush.round.is_none());
    let inside = |window: &mut Window, f: &mut dyn FnMut(&mut Window)| window.with_content_mask(Some(ContentMask { bounds: b }), |window| f(window));
    // A box is never rounder than half of its height.
    let (w, h) = (f32::from(b.size.width), f32::from(b.size.height));
    let r = brush.round.unwrap_or(0.).min(w / 2.).min(h / 2.);
    let edge = Edge { b, w, h, r };
    match effect {
        Effect::None => {}
        Effect::Smoke if brush.whole => inside(window, &mut |window| {
            // It climbs from under the page. Each puff is another one every time it comes: where it starts, how large
            // it is, how high it gets and which way it curls. The words are on it, so it is faint, but it has more of
            // a core than a puff: at this size the blur would leave next to nothing of one.
            let gust = wander(at * 0.45, 1.);
            for n in 0..many(b.size.width, 110., 6, 14) {
                let (p, q) = spread(n);
                let (gone, born) = life(at, 7. + 9. * p, q);
                let (from, kind) = spread(n * 5 + born * 13 + 3);
                let across = px((170. + 250. * kind) * (0.7 + 0.7 * gone)).min(b.size.width * 0.9);
                let roll = 0.26 * wander(at * (0.7 + 0.8 * p), kind * TAU);
                let (wide, high) = (across * (1. + roll), across * 0.6 * (1. - roll));
                let x = b.left() + b.size.width * (0.02 + 0.96 * from + gone * (0.12 * gust + 0.2 * wander(at * (0.35 + 0.4 * q), from * TAU)));
                let y = b.bottom() + across * 0.3 - (b.size.height * (0.5 + 0.6 * p) + across * 0.6) * gone.powf(0.7 + 0.6 * kind);
                let seen = (gone * PI).sin() * (0.65 + 0.35 * wander(at * 1.3, q * TAU)) * seen;
                glow(Bounds::centered_at(point(x, y), size(wide * 0.55, high * 0.5)), high * 0.34, brush.wheel(from + at / 40.).opacity(if brush.c.dark { 0.27 } else { 0.21 } * seen), window);
            }
        }),
        Effect::Smoke => {
            // A bank of it that is never still in the same way, and wisps torn off it, each from another place.
            let (middle, high, puffs, lift) = if page { (b.bottom(), px(100.), many(b.size.width, 190., 4, 9), px(48.)) } else { (b.top(), px(62.), many(b.size.width, 190., 3, 6), px(14.)) };
            let tone = |n: usize| if page { brush.hue(n) } else { brush.own(n) };
            let (each, faint) = (b.size.width / puffs as f32, if brush.c.dark { 0.24 } else { 0.17 } * seen);
            for n in 0..puffs {
                let (p, q) = spread(n + 1);
                let place = (n as f32 + 0.5) / puffs as f32;
                // Neighbours swell one after the other, as where wind goes over.
                let swell = 0.5 + 0.5 * wander(place * 5. - at * 1.1, 2.);
                let x = b.left() + b.size.width * (place + 0.12 * wander(at * (0.4 + 0.4 * p), q * TAU)).clamp(0.1, 0.9);
                puff(point(x, middle - lift * 0.35 * swell), each * (1.4 + 0.6 * p), high * (0.75 + 0.45 * swell), tone(n).opacity(faint * (0.25 + 0.65 * swell)), window);
            }
            for n in 0..puffs + 1 {
                let (p, q) = spread(n + 8);
                let (gone, born) = life(at, 2.8 + 3.6 * p, q);
                let (from, kind) = spread(n * 5 + born * 13);
                let x = b.left() + b.size.width * (from + (kind - 0.5) * 0.5 * gone + 0.03 * wander(at * 1.6, q * TAU)).clamp(0.08, 0.92);
                puff(point(x, middle - lift * (0.4 + 0.8 * kind) * gone), each * (0.5 + 0.7 * gone), high * (0.45 + 0.35 * gone), tone(n + born).opacity(faint * 0.8 * (gone * PI).sin()), window);
            }
        }
        Effect::Orbit => {
            // Pieces that touch, each a little further round the wheel. Bright stretches go round with it,
            // and shine a little past the edge.
            let whole = edge.whole();
            for (thick, bright, step) in [(6., 0.13, 9.), (1.7, 0.9, 7.)] {
                edge.walk(0., whole, step, |far| {
                    let lap = far / whole - at / 4.;
                    let swell = 0.4 + 0.6 * (lap * TAU).sin().abs();
                    (f32::from(px(thick)), brush.wheel(lap).opacity((bright * swell * seen).min(1.)))
                }, window);
            }
        }
        Effect::Comet => {
            let whole = edge.whole();
            let long = whole * 0.42;
            let first = (at / 3.4).fract() * whole;
            for (n, from) in [first, first + whole / 2.].into_iter().enumerate() {
                let tone = brush.own(n * 3);
                edge.walk(from - long, from, 6., |far| {
                    let near = 1. - (from - far) / long;
                    (f32::from(px(0.8 + 1.8 * near)), tone.opacity((near.powi(3) * seen).min(1.)))
                }, window);
                spark(edge.point(from), px(3.4), tone.opacity(seen.min(1.)), window);
            }
        }
        Effect::Halo => {
            // Rings that stand outside the box, each fainter than the one before, so nothing lies on the words.
            let breath = 0.35 + 0.65 * sway(at, 2.4);
            let tone = brush.wheel(at / 16.);
            let step = px(1.7);
            for n in 0..10 {
                let out = step * (n + 1) as f32;
                let far = 1. - n as f32 / 10.;
                window.paint_quad(quad(b.dilate(out), raw(r) + out, Hsla::transparent_black(), step, tone.opacity((0.42 * far * far * breath * seen).min(1.)), BorderStyle::default()));
            }
        }
        Effect::Aurora => inside(window, &mut |window| {
            // Two curtains, each a row of folds that lean on one another, so what moves one moves the next a little
            // later. Now and then a part of one flares up and runs along it. They hang from the top of a page, fill
            // a box and stand on the foot. The softness is of the width where there is height for it.
            const FOLDS: usize = 8;
            let (middle, tall, soft, faint) = if brush.whole { (0.28, 0.32, 1., if brush.c.dark { 0.18 } else { 0.16 }) } else if page { (1.05, 0.4, 0.3, 0.26) } else { (0.5, 0.6, 0.45, 0.15) };
            let blur = (b.size.width * 0.065).min(b.size.height * soft);
            for curtain in 0..2 {
                let (p, q) = spread(curtain + 1);
                let first = curtain as f32 * 2.1;
                let (gone, born) = life(at, 4.5 + 3. * p, q);
                let (from, kind) = spread(curtain * 7 + born * 11);
                let flare = from + (kind - 0.5) * 1.1 * gone;
                for n in 0..FOLDS {
                    let along = n as f32 / (FOLDS - 1) as f32;
                    let way = if curtain == 0 { along * 3. - at * 0.5 } else { along * 3.6 + at * 0.37 };
                    let ray = 0.5 + 0.5 * wander(way * 1.7, first);
                    let lit = (gone * PI).sin() * (-((along - flare) / 0.16).powi(2)).exp();
                    let x = along + 0.11 * wander(way, first + 1.);
                    let y = middle + tall * (0.3 * curtain as f32 + 0.35 * wander(way * 0.8, first + 4.));
                    let core = Bounds::centered_at(point(b.left() + b.size.width * x, b.top() + b.size.height * y), size(b.size.width * (0.05 + 0.05 * ray), b.size.height * tall * (0.7 + 0.7 * ray + 0.5 * lit)));
                    glow(core, blur, brush.wheel(0.5 * curtain as f32 + 0.4 * along + at / 28.).opacity((faint * (0.25 + 0.6 * ray + 0.7 * lit) * seen).min(1.)), window);
                }
            }
        }),
        Effect::Gemini => {
            // Light of three colours that keeps to the edge: round a page, round a box, or along the foot.
            let round = edge.whole();
            if brush.whole {
                inside(window, &mut |window| {
                    let across = px(320.).min(b.size.width * 0.7);
                    for n in 0..14 {
                        let (p, q) = spread(n);
                        let lap = n as f32 / 14. + at / 60. + 0.06 * wander(at * (0.3 + 0.3 * q), p * TAU);
                        let spot = edge.point(lap * round);
                        let swell = 0.5 + 0.5 * wander(at * (0.6 + 0.5 * p), q * TAU);
                        let wide = across * (0.7 + 0.6 * swell);
                        // The most of it comes from below, where the box is.
                        let low = 0.4 + 0.6 * ((spot.y - b.top()) / b.size.height);
                        glow(Bounds::centered_at(spot, size(wide * 0.4, wide * 0.4)), wide * 0.3, brush.gem(lap - at / 11.).opacity(if brush.c.dark { 0.5 } else { 0.42 } * low * (0.25 + 0.75 * swell) * seen), window);
                    }
                });
            } else if page {
                inside(window, &mut |window| {
                    for n in 0..7 {
                        let (p, q) = spread(n);
                        let place = (n as f32 / 7. + at / 24. + 0.05 * wander(at * 0.5, p * TAU)).rem_euclid(1.);
                        let swell = 0.5 + 0.5 * wander(at * (0.7 + 0.5 * q), q * TAU);
                        let middle = point(b.left() + b.size.width * (place * 1.2 - 0.1), b.bottom() + px(8. - 26. * swell));
                        puff(middle, b.size.width * (0.3 + 0.2 * p), px(80. + 50. * swell), brush.gem(place * 0.7 - at / 9.).opacity(if brush.c.dark { 0.34 } else { 0.26 } * (place * PI).sin() * (0.35 + 0.65 * swell) * seen), window);
                    }
                });
            } else {
                // Two bright stretches that go opposite ways, the first one hurrying and holding back.
                let head = at / 5. + 0.14 * wander(at * 0.7, 0.);
                let crest = |lap: f32| 0.5 + 0.5 * (lap * TAU).cos();
                for (thick, bright, step) in [(6., 0.1, 9.), (1.6, 0.7, 7.)] {
                    edge.walk(0., round, step, |far| {
                        let lap = far / round;
                        let near = crest(lap - head).powi(3) + 0.5 * crest(lap + head * 0.6 + 0.4).powi(5);
                        (f32::from(px(thick)), brush.gem(lap - at / 13.).opacity((bright * (0.08 + 0.92 * near) * seen).min(1.)))
                    }, window);
                }
            }
            // Its sparkles, each somewhere else every time: at the sides of a page, over the foot, on a box's edge.
            // A narrow page has no sides, and on the words they would only be specks.
            let sparkles = if brush.whole && b.size.width < px(640.) { 0 } else if brush.whole { 6 } else if page { 5 } else { 3 };
            for n in 0..sparkles {
                let (p, q) = spread(n + 2);
                let (gone, born) = life(at, 2.6 + 2.8 * p, q);
                let (x, y) = spread(n * 5 + born * 13);
                let spot = if brush.whole {
                    point(b.left() + b.size.width * if x < 0.5 { 0.02 + 0.24 * x } else { 0.74 + 0.24 * x }, b.top() + b.size.height * (0.08 + 0.8 * y))
                } else if page {
                    point(b.left() + b.size.width * (0.03 + 0.94 * x), b.top() + b.size.height * (0.12 + 0.7 * y))
                } else {
                    edge.point(x * round)
                };
                let shine = (gone * PI).sin();
                sparkle(spot, px(if page { 9. + 9. * y } else { 6. + 5. * y }) * shine, (gone - 0.5) * 0.9, brush.gem(x + at / 13.).opacity((0.6 * shine * seen).min(1.)), window);
            }
        }
        Effect::Spectrum => {
            let long = w - r * 2.;
            let count = many(raw(long), 9., 14, 120);
            let (wide, high) = (px(3.), if page { 58. } else { 32. });
            for n in 0..count {
                let (p, q) = spread(n);
                let place = n as f32 / (count - 1) as f32;
                // Neighbours move together, as they do in music, and a little on their own.
                let swell = 0.5 + 0.5 * (at * 2.3 + place * 11.).sin() * (at * 1.1 - place * 5.).cos();
                let level = (0.62 * swell + 0.38 * sway(at + q * 2., 0.5 + p * 0.8)) * (0.35 + 0.65 * (place * PI).sin());
                let tall = px(3. + high * level);
                let x = b.left() + raw(r) + (raw(long) - wide) * place;
                let tone = brush.wheel(place * 0.8);
                let bar = Bounds::new(point(x, b.bottom() - tall), size(wide, tall));
                window.paint_quad(fill(bar, linear_gradient(0., linear_color_stop(tone.opacity((0.62 * seen).min(1.)), 0.), linear_color_stop(tone.opacity(0.08 * seen), 1.))).corner_radii(Corners { top_left: px(1.5), top_right: px(1.5), ..Default::default() }));
                // The mark a loud moment leaves over it, coming down after.
                let mark = Bounds::new(point(x, b.bottom() - tall - px(2.5 + 6. * sway(at + p * 3., 1.4))), size(wide, px(1.5)));
                window.paint_quad(fill(mark, tone.opacity(0.4 * level * seen)).corner_radii(px(0.75)));
            }
        }
        Effect::Embers => inside(window, &mut |window| {
            for n in 0..many(b.size.width, 40., 9, 40) {
                let (p, q) = spread(n);
                let climb = ((at + q * 5.) / (2.4 + p * 2.6)).fract();
                let glow = if climb < 0.12 { climb / 0.12 } else { 1. - ((climb - 0.12) / 0.88).powi(2) };
                // They cool as they go: smaller, and flickering.
                let flicker = 0.75 + 0.25 * (at * (7. + 5. * p) + q * TAU).sin();
                let wide = px((2.4 + 3. * p) * (1. - 0.55 * climb));
                let x = b.left() + b.size.width * (0.02 + 0.96 * ((n as f32 * 0.618_034 + 0.31) % 1.)) + px(36.) * climb * (sway(at + p * 2., 1.2 + q * 1.4) - 0.5);
                spark(point(x, b.bottom() + wide - (b.size.height + wide * 2.) * climb), wide, brush.hue(n % 5).opacity((glow * flicker * seen * 0.8).min(1.)), window);
            }
        }),
        Effect::Sonar => inside(window, &mut |window| {
            let key = point(b.right() - px(20.), b.bottom() - px(20.));
            for n in 0..4 {
                let t = (at / 4.4 + n as f32 / 4.).fract();
                let wide = b.size.width.min(px(900.)) * 1.5 * crate::ui::ease_out(t * 0.7);
                let tone = brush.own(n * 2);
                let ring = Bounds::centered_at(key, size(wide, wide));
                window.paint_quad(quad(ring, wide / 2., tone.opacity(0.045 * (1. - t) * seen), px(1. + 2.5 * t), tone.opacity((0.42 * (1. - t).powi(2) * seen).min(1.)), BorderStyle::default()));
            }
        }),
        Effect::Tide => {
            // Three swells one behind the other. Each is cut to the box's own corners: a mask only cuts square.
            let floor = |x: f32| {
                let near = x.min(w - x).max(0.);
                if near >= r { h } else { h - r + (r * r - (r - near) * (r - near)).max(0.).sqrt() }
            };
            let (base, high) = if page { (0.26 * h, 9.) } else { ((h * 0.2).min(f32::from(px(26.))), 5.) };
            let steps = many(b.size.width, 9., 12, 150);
            let spot = |x: f32, y: f32| b.origin + point(raw(x), raw(y));
            let across: Vec<f32> = (0..=steps).map(|n| w * n as f32 / steps as f32).collect();
            for n in 0..3 {
                let back = (2 - n) as f32;
                let level = base * (0.7 + 0.45 * back) + f32::from(px(4.)) * sway(at + back * 3., 4.);
                let top = |x: f32| {
                    let turn = x / f32::from(px(100.));
                    let swell = (turn * (1.5 - 0.25 * back) + at * (1.25 - 0.3 * back) + back * 2.1).sin() + 0.45 * (turn * 3.1 - at * 0.9 + back).sin();
                    (h - level - f32::from(px(high)) * swell).min(floor(x))
                };
                let mut water = PathBuilder::fill();
                water.move_to(spot(0., floor(0.)));
                across.iter().for_each(|x| water.line_to(spot(*x, top(*x))));
                across.iter().rev().for_each(|x| water.line_to(spot(*x, floor(*x))));
                water.close();
                let tone = brush.hue(n * 5 % 7);
                if let Ok(path) = water.build() {
                    window.paint_path(path, tone.opacity(0.15 * seen));
                }
                let mut crest = PathBuilder::stroke(px(1.2));
                for (n, x) in across.iter().filter(|x| top(**x) < floor(**x)).enumerate() {
                    if n == 0 { crest.move_to(spot(*x, top(*x))) } else { crest.line_to(spot(*x, top(*x))) }
                }
                if let Ok(path) = crest.build() {
                    window.paint_path(path, tone.opacity((0.3 * seen).min(1.)));
                }
            }
        }
        Effect::Stars => inside(window, &mut |window| {
            let count = many(b.size.width, 34., 9, 36);
            let stars: Vec<Point<Pixels>> = (0..count)
                .map(|n| {
                    let (p, q) = spread(n);
                    let x = (n as f32 + 0.5) / count as f32 + 0.07 * (at / (3. + 3. * p) + q * TAU).sin();
                    let y = 0.5 + 0.42 * (at / (4. + 4. * q) + p * TAU).sin();
                    b.origin + point(raw(x * w), raw(y * h))
                })
                .collect();
            // The nearer two are, the plainer the line between them: in three shades, so in three strokes.
            // On a box they are behind the words, so they are fainter, and short where it is low.
            let (reach, faint) = if page { (f32::from(px(84.)), 1.) } else { (f32::from(px(84.)).min(h * 0.9), 0.55) };
            for (shade, bright) in [0.3, 0.18, 0.08].into_iter().enumerate() {
                let mut lines = PathBuilder::stroke(px(0.9));
                let mut any = false;
                for (n, from) in stars.iter().enumerate() {
                    for to in &stars[n + 1..] {
                        let far = f32::from(from.x - to.x).hypot(f32::from(from.y - to.y)) / reach;
                        if far < 1. && (far * 3.) as usize == shade {
                            lines.move_to(*from);
                            lines.line_to(*to);
                            any = true;
                        }
                    }
                }
                if let Some(path) = any.then(|| lines.build().ok()).flatten() {
                    window.paint_path(path, brush.own(0).opacity((bright * faint * seen).min(1.)));
                }
            }
            for (n, star) in stars.iter().enumerate() {
                let (p, q) = spread(n);
                spark(*star, px(1.8 + 1.6 * p), brush.own(n % 5).opacity(((0.35 + 0.45 * sway(at + q * 5., 1.6 + p)) * seen).min(1.)), window);
            }
        }),
        Effect::Rain => inside(window, &mut |window| {
            for n in 0..many(b.size.width, 15., 16, 90) {
                let (p, q) = spread(n);
                let fall = ((at + q * 7.) / (0.9 + 0.9 * p)).fract();
                let x = b.left() + b.size.width * ((n as f32 * 0.618_034 + 0.13) % 1.);
                let tone = brush.own(n % 5);
                let long = px(9. + 13. * (1. - p));
                if fall < 0.88 {
                    let drop = Bounds::new(point(x, b.top() - long + (b.size.height + long) * (fall / 0.88)), size(px(1.3), long));
                    window.paint_quad(fill(drop, linear_gradient(180., linear_color_stop(tone.opacity(0.), 0.), linear_color_stop(tone.opacity((0.42 * seen).min(1.)), 1.))).corner_radii(px(0.6)));
                } else {
                    // Where it lands it spreads.
                    let t = (fall - 0.88) / 0.12;
                    let splash = Bounds::centered_at(point(x, b.bottom() - px(2.)), size(px(2. + 12. * t), px(1.2)));
                    window.paint_quad(fill(splash, tone.opacity((0.4 * (1. - t) * seen).min(1.))).corner_radii(px(0.6)));
                }
            }
        }),
        Effect::Shimmer => inside(window, &mut |window| {
            // One band of light from side to side, then a moment without it. It has gone by the time it meets a corner.
            let t = (at / 2.9).fract() * 1.25;
            let middle = b.left() + b.size.width * t;
            let half = (b.size.width * 0.22).max(px(40.));
            let glow = (t.min(1.) * PI).sin().max(0.).sqrt() * seen;
            let tone = if brush.hues == Hues::Many { brush.wheel(at / 9.) } else { brush.c.tint };
            let mut band = |top: Pixels, high: Pixels, bright: f32| {
                for (from, a, z) in [(middle - half, 0., 1.), (middle, 1., 0.)] {
                    let (left, right) = (from.max(b.left() + raw(r)), (from + half).min(b.right() - raw(r)));
                    if right <= left {
                        continue;
                    }
                    // What is cut off at an end takes its part of the slope with it.
                    let stop = |x: Pixels| tone.opacity((bright * (a + (z - a) * ((x - from) / half)) * glow).clamp(0., 1.));
                    window.paint_quad(fill(Bounds::new(point(left, top), size(right - left, high)), linear_gradient(90., linear_color_stop(stop(left), 0.), linear_color_stop(stop(right), 1.))));
                }
            };
            band(b.top(), b.size.height, 0.13);
            band(b.bottom() - px(1.6), px(1.6), 0.8);
            if !page {
                band(b.top(), px(1.6), 0.8);
            }
        }),
        Effect::Pulse => {
            // A heart's trace along the top edge, beating away from the words.
            let (long, ground) = (w - r * 2., if page { h - f32::from(px(16.)) } else { 0. });
            let beat = |x: f32| {
                let t = (x / f32::from(px(150.))).fract();
                let bump = |middle: f32, wide: f32, high: f32| high * (-((t - middle) / wide).powi(2)).exp();
                bump(0.3, 0.035, 0.14) + bump(0.43, 0.012, -0.16) + bump(0.465, 0.014, 1.) + bump(0.5, 0.013, -0.26) + bump(0.66, 0.05, 0.24)
            };
            let high = f32::from(px(if page { 40. } else { 15. }));
            let spot = |x: f32| b.origin + point(raw(r + x), raw(ground - high * beat(x)));
            let trail = long * 0.55;
            // It runs past the end until its tail has gone too.
            let front = (at / 3.6).fract() * (long + trail);
            const PIECES: usize = 14;
            for n in 0..PIECES {
                let end = |n: usize| (front - trail * (1. - n as f32 / PIECES as f32)).clamp(0., long.max(0.));
                let (from, to) = (end(n), end(n + 1));
                if to - from < 0.5 {
                    continue;
                }
                let mut line = PathBuilder::stroke(px(1.6));
                line.move_to(spot(from));
                let steps = ((to - from) / 2.).ceil() as usize;
                (1..=steps).for_each(|s| line.line_to(spot(from + (to - from) * s as f32 / steps as f32)));
                if let Ok(path) = line.build() {
                    window.paint_path(path, brush.own(n % 5).opacity((((n + 1) as f32 / PIECES as f32).powf(1.6) * 0.85 * seen).min(1.)));
                }
            }
            if front < long {
                spark(spot(front), px(3.6), brush.own(PIECES % 5).opacity(seen.min(1.)), window);
            }
        }
    }
}

/// The way round a box.
struct Edge {
    b: Bounds<Pixels>,
    w: f32,
    h: f32,
    r: f32,
}

impl Edge {
    fn whole(&self) -> f32 {
        2. * (self.w - 2. * self.r + self.h - 2. * self.r) + TAU * self.r
    }
    fn point(&self, far: f32) -> Point<Pixels> {
        let (x, y) = along(far.rem_euclid(self.whole()), self.w, self.h, self.r);
        self.b.origin + point(raw(x), raw(y))
    }
    /// Pieces that touch, from one place on it to another: long ones down the sides, small ones round
    /// the corners. Each is as thick and as bright as `look` says.
    fn walk(&self, from: f32, to: f32, step: f32, look: impl Fn(f32) -> (f32, Hsla), window: &mut Window) {
        let mut far = from;
        while far < to {
            let (thick, tone) = look(far);
            let (a, z) = (self.point(far), self.point((far + step).min(to)));
            let straight = a.x == z.x || a.y == z.y;
            let (origin, wide, high) = if straight { (point(a.x.min(z.x), a.y.min(z.y)), (a.x - z.x).abs(), (a.y - z.y).abs()) } else { (a, raw(0.), raw(0.)) };
            let half = raw(thick / 2.);
            window.paint_quad(fill(Bounds::new(point(origin.x - half, origin.y - half), size(wide + half * 2., high + half * 2.)), tone).corner_radii(half));
            far += if straight { step } else { thick * 0.45 };
        }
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
    use crate::prefs::{Reach, Scope};
    use core::prelude::v1::test;

    struct Worn(ComposerLook);
    impl Render for Worn {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            // A box, one that is rounder than it is tall, the foot of a page, and a page.
            div()
                .size_full()
                .child(div().relative().w(raw(600.)).h(raw(110.)).child(on_box(&self.0, false, 20.)))
                .child(div().relative().w(raw(320.)).h(raw(36.)).child(on_box(&self.0, true, 24.)))
                .child(div().relative().w_full().h(raw(96.)).child(on_page(&ComposerLook { reach: Reach::Foot, ..self.0.clone() }, false)))
                .child(div().absolute().inset_0().child(on_page(&self.0, false)))
        }
    }

    #[gpui_kit::test]
    fn every_effect_can_be_drawn_on_any_box(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            crate::theme::apply(Option::None, cx);
        });
        use Effect::*;
        for effect in [Smoke, Orbit, Aurora, Gemini, Spectrum, Embers, Sonar, Comet, Halo, Tide, Stars, Rain, Shimmer, Pulse, None] {
            for (pace, strength, hues) in [(Pace::Normal, Strength::Normal, Hues::Own), (Pace::Fast, Strength::Strong, Hues::Many), (Pace::Slow, Strength::Soft, Hues::Accent)] {
                for layout in [Layout::Card, Layout::Page] {
                    let look = ComposerLook { effect, pace, strength, hues, layout: Some(layout), scope: Scope::Both, reach: Reach::Whole, ..Default::default() };
                    cx.add_window_view(|_, _| Worn(look)).1.run_until_parked();
                }
            }
        }
    }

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
