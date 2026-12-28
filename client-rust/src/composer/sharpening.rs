//! What the box wears while the enhancer rewrites the draft: an accent edge that breathes, a band
//! of light that crosses the words, and a short flash where the rewritten words land. All of it is
//! decoration — the enhancer key, the transcript and the toast say the same in words — and under
//! calm motion each part settles on one still moment of itself.

use crate::{
    motion,
    theme::{px, Colors},
};
use gpui_kit::*;
use std::f32::consts::PI;

/// A moment well into a band's pass, for a frame held still.
const STILL: f32 = 1.2;
/// How long one pass of the light across the words takes, in seconds.
const PASS: f32 = 2.4;

/// One soft band of `tone` at `middle`, `half` wide either side, clipped to `bounds`, its light
/// shaped by `glow` from 0 to 1.
fn band(bounds: Bounds<Pixels>, middle: Pixels, half: Pixels, tone: Hsla, glow: f32, window: &mut Window) {
    let (top, high) = (bounds.top(), bounds.size.height);
    for (from, a, z) in [(middle - half, 0., 1.), (middle, 1., 0.)] {
        let (left, right) = (from.max(bounds.left()), (from + half).min(bounds.right()));
        if right <= left {
            continue;
        }
        let stop = |x: Pixels| tone.opacity((0.30 * (a + (z - a) * ((x - from) / half).clamp(0., 1.)) * glow).clamp(0., 1.));
        window.paint_quad(fill(Bounds::new(point(left, top), size(right - left, high)), linear_gradient(90., linear_color_stop(stop(left), 0.), linear_color_stop(stop(right), 1.))));
    }
}

/// The box's edge while the enhancer works: the accent, breathed in and out, with a soft wash just
/// inside it so it reads as a glow rather than a stroke. Drawn over the box it belongs to, which
/// has to be `relative`.
#[derive(IntoElement, Clone, Copy)]
pub struct Edge {
    /// How far the enhancer has taken the box over, from 0 to 1.
    pub seen: f32,
    pub tone: Hsla,
    pub dark: bool,
    /// The box's own corner radius, so the glow follows the shape it is on.
    pub round: f32,
}

impl Edge {
    pub fn new(seen: f32, round: f32, c: &Colors) -> Self {
        Self { seen: seen.clamp(0., 1.), tone: c.tint, dark: c.dark, round }
    }
}

impl RenderOnce for Edge {
    fn render(self, _: &mut Window, _: &mut App) -> impl IntoElement {
        let still = motion::calm();
        let (tone, dark, seen, round) = (self.tone, self.dark, self.seen, self.round);
        canvas(|_, _, _| {}, move |bounds, _, window, cx| {
            if bounds.size.width <= px(1.) || bounds.size.height <= px(1.) || seen <= 0.001 {
                return;
            }
            let paint = move |beat: f32, window: &mut Window| {
                let level = 0.55 + 0.45 * beat;
                // No box is rounder than half its shortest side.
                let r = px(round).min(bounds.size.width / 2.).min(bounds.size.height / 2.);
                let edge = tone.opacity((0.55 * level * seen).min(1.));
                let wash = tone.opacity((if dark { 0.10 } else { 0.06 } * level * seen).min(1.));
                window.paint_quad(quad(bounds, r, Hsla::transparent_black(), px(1.6), edge, BorderStyle::default()));
                window.paint_inset_shadows(bounds, Corners::all(r), &[BoxShadow::new(px(0.), px(0.), wash).blur_radius(px(8.)).spread_radius(px(2.)).inset()]);
            };
            if still {
                return paint(0.7, window);
            }
            window.paint_moving(motion::EVERY, move |window| {
                let now = web_time::SystemTime::now().duration_since(web_time::UNIX_EPOCH).map_or(0., |d| d.as_secs_f64());
                paint((now * 0.55).rem_euclid(1.) as f32, window);
            }, cx);
        })
        .absolute()
        .inset_0()
    }
}

/// The note that says what the box is doing, in the row with the other readings: a spark and
/// words lit from the same clock as every other busy label on the page.
pub fn note(c: &Colors) -> impl IntoElement {
    div()
        .id("sharpening-note")
        .flex_shrink_0()
        .flex()
        .items_center()
        .gap(px(5.))
        .px(px(5.))
        .text_size(px(12.))
        .text_color(c.muted_fg)
        .child(crate::ui::icon(crate::i!("sparkles"), 12., c.tint))
        .child(crate::ui::shimmer("sharpening-words", "Enhancing\u{2026}", c.muted_fg))
}

/// A band of light that crosses the words once, over and over, while the enhancer works. Soft
/// enough that the words are read through it, and gone between passes.
#[derive(IntoElement, Clone, Copy)]
pub struct Sweep {
    pub seen: f32,
    pub tone: Hsla,
}

impl Sweep {
    pub fn new(seen: f32, c: &Colors) -> Self {
        Self { seen: seen.clamp(0., 1.), tone: c.tint }
    }
}

impl RenderOnce for Sweep {
    fn render(self, _: &mut Window, _: &mut App) -> impl IntoElement {
        let still = motion::calm();
        let (tone, seen) = (self.tone, self.seen);
        canvas(|_, _, _| {}, move |bounds, _, window, cx| {
            if bounds.size.width <= px(1.) || bounds.size.height <= px(1.) || seen <= 0.001 {
                return;
            }
            let paint = move |at: f32, window: &mut Window| {
                let travel = at.rem_euclid(PASS) / PASS;
                let middle = bounds.left() + bounds.size.width * (motion::smooth(travel) * 1.2 - 0.1);
                let half = (bounds.size.width * 0.18).max(px(48.));
                band(bounds, middle, half, tone, (travel * PI).sin().max(0.).sqrt() * seen, window);
            };
            if still {
                return paint(STILL, window);
            }
            window.paint_moving(motion::EVERY, move |window| {
                let now = web_time::SystemTime::now().duration_since(web_time::UNIX_EPOCH).map_or(0., |d| d.as_secs_f64());
                paint((now * 0.6) as f32 % 3_600., window);
            }, cx);
        })
        .absolute()
        .inset_0()
    }
}

/// One pass of a light across the box on the frame the rewritten words land. `now` is what it was
/// last asked for — `None` until one ever has — and it is asked on every draw so the change is
/// waiting to be seen when it comes. Held still or under calm motion there is none: the words
/// simply change.
pub fn landed(id: impl Into<ElementId>, now: Option<u64>, c: &Colors, window: &mut Window, cx: &mut App) -> Option<Div> {
    let t = motion::since((id.into(), "landed"), &now, motion::Feel(0.62, 1.), window, cx);
    if t >= 0.995 || now.is_none() || motion::calm() {
        return None;
    }
    let tone = c.tint;
    let seen = (1. - t * t).max(0.);
    Some(
        div().absolute().inset_0().child(canvas(|_, _, _| {}, move |bounds, _, window, _| {
            let middle = bounds.left() + bounds.size.width * (t * 1.5 - 0.25);
            band(bounds, middle, (bounds.size.width * 0.3).max(px(64.)), tone, seen, window);
        })),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{prefs::ThemeChoice, theme::colors};
    use core::prelude::v1::test;

    struct Worn;
    impl Render for Worn {
        fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let c = colors(cx);
            let head = div().relative().w(px(520.)).h(px(90.)).child(Edge::new(1., 20., &c)).child(div().absolute().inset(px(8.)).child(Sweep::new(1., &c)));
            // The same draw with nothing landing yet, then with a pass that has only just started.
            let flash = landed("sharpening-landed", Some(1), &c, window, cx);
            div().size_full().child(head).children(flash)
        }
    }

    #[gpui_kit::test]
    fn the_enhancer_s_reply_can_be_drawn_on_any_box(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
        });
        // A light ground and a dark one, moving and held still.
        for (theme, calm) in [(ThemeChoice::Light, false), (ThemeChoice::Dark, false), (ThemeChoice::Light, true)] {
            cx.update(|cx| {
                crate::prefs::pretend(crate::prefs::Prefs { theme, ..Default::default() }, cx);
                crate::theme::apply(None, cx);
                motion::set_calm(calm, cx);
            });
            cx.add_window_view(|_, _| Worn).1.run_until_parked();
        }
        cx.update(|cx| motion::set_calm(false, cx));
    }
}
