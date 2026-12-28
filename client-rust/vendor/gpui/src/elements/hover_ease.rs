//! Not in upstream. What `hover` and `group_hover` ask for comes and goes over a few frames instead of
//! from one to the next: colours, shadows, opacity and underlines. The rest of such a style, a size or a
//! cursor, is there at once.

use crate::{
    Background, BoxShadow, Fill, Hsla, Rgba, Style, StyleRefinement, UnderlineStyle,
    transparent_black,
};
use refineable::Refineable;
use std::time::Duration;

/// How long it takes to get most of the way there, in seconds. It answers the pointer at once, and takes a
/// little longer to go, so a pointer that crosses a list leaves a trail rather than a flicker.
const COMES: f32 = 0.035;
const GOES: f32 = 0.055;

/// How much of one hover style is seen.
#[derive(Clone, Copy, Default)]
pub(crate) struct Eased {
    on: bool,
    at: f32,
    when: Duration,
}

impl Eased {
    pub(crate) fn at_once(on: bool) -> Self {
        Self {
            on,
            at: f32::from(on),
            when: Duration::ZERO,
        }
    }

    pub(crate) fn resting(&self) -> bool {
        self.at == f32::from(self.on)
    }

    /// Move it on to `now`. `hovered` is where it goes from here, or nothing while that is not known.
    fn go(&mut self, hovered: Option<bool>, now: Duration) -> Self {
        if !self.resting() {
            let to = f32::from(self.on);
            let passed = now.saturating_sub(self.when).as_secs_f32();
            let pace = if self.on { COMES } else { GOES };
            self.at = to + (self.at - to) * (-passed / pace).exp();
            if (self.at - to).abs() < 0.01 {
                self.at = to;
            }
        }
        self.when = now;
        if let Some(on) = hovered {
            self.on = on;
        }
        *self
    }

    /// Lay as much of `by` over `style` as is seen of it. `ink` is the colour text has around the element.
    pub(crate) fn refine(
        self,
        style: &mut Style,
        by: &StyleRefinement,
        ink: impl FnOnce() -> Hsla,
    ) {
        if self.resting() {
            if self.on {
                style.refine(by);
            }
            return;
        }
        let t = self.at;
        let from = style.clone();
        let mut to = from.clone();
        to.refine(by);
        if self.on {
            *style = to.clone();
        }
        if by.background.is_some() {
            style.background = mix_fills(from.background.as_ref(), to.background.as_ref(), t);
        }
        if by.border_color.is_some() {
            style.border_color = Some(mix_colors(
                from.border_color.unwrap_or(transparent_black()),
                to.border_color.unwrap_or(transparent_black()),
                t,
            ));
        }
        if by.box_shadow.is_some() {
            style.box_shadow = mix_shadows(&from.box_shadow, &to.box_shadow, t);
        }
        if by.opacity.is_some() {
            let (a, b) = (from.opacity.unwrap_or(1.), to.opacity.unwrap_or(1.));
            style.opacity = Some(a + (b - a) * t);
        }
        if by.text.background_color.is_some() {
            style.text.background_color = Some(mix_colors(
                from.text.background_color.unwrap_or(transparent_black()),
                to.text.background_color.unwrap_or(transparent_black()),
                t,
            ));
        }
        if by.text.color.is_some() || by.text.underline.is_some() {
            let ink = ink();
            let color = mix_colors(
                from.text.color.unwrap_or(ink),
                to.text.color.unwrap_or(ink),
                t,
            );
            if by.text.color.is_some() {
                style.text.color = Some(color);
            }
            if let (None, Some(line)) = (from.text.underline, to.text.underline) {
                style.text.underline = Some(UnderlineStyle {
                    color: Some(line.color.unwrap_or(color).opacity(t)),
                    ..line
                });
            }
        }
    }
}

/// How far the two hover styles of an element have come: its group's and its own.
#[derive(Clone, Copy, Default)]
pub(crate) struct HoverEase([Eased; 2]);

impl HoverEase {
    pub(crate) fn go(&mut self, hovered: [Option<bool>; 2], now: Duration) -> [Eased; 2] {
        let [group, element] = &mut self.0;
        [group.go(hovered[0], now), element.go(hovered[1], now)]
    }
}

/// Whether anything in this style can be there in part. One that only sets a cursor costs no frames.
pub(crate) fn eases(by: &StyleRefinement) -> bool {
    by.background.is_some()
        || by.border_color.is_some()
        || by.box_shadow.is_some()
        || by.opacity.is_some()
        || by.text.color.is_some()
        || by.text.background_color.is_some()
        || by.text.underline.is_some()
}

/// Weighed by how much is seen of each, so what comes out of nothing has its own hue from the start.
fn mix_colors(from: Hsla, to: Hsla, t: f32) -> Hsla {
    let (a, b) = (Rgba::from(from), Rgba::from(to));
    let alpha = a.a + (b.a - a.a) * t;
    if alpha <= 0. {
        return to.opacity(0.);
    }
    let part = |x: f32, y: f32| (x * a.a * (1. - t) + y * b.a * t) / alpha;
    Rgba {
        r: part(a.r, b.r),
        g: part(a.g, b.g),
        b: part(a.b, b.b),
        a: alpha,
    }
    .into()
}

/// A gradient or a pattern can fade, but not turn into another ground: that one changes halfway.
fn mix_fills(from: Option<&Fill>, to: Option<&Fill>, t: f32) -> Option<Fill> {
    let (from, to) = (from.and_then(Fill::color), to.and_then(Fill::color));
    let solid = |ground: Option<Background>| {
        ground.map_or(Some(transparent_black()), |ground| ground.as_solid())
    };
    let mixed = match (solid(from), solid(to)) {
        (Some(a), Some(b)) => Some(mix_colors(a, b, t).into()),
        _ => match (from, to) {
            (None, Some(to)) => Some(to.opacity(t)),
            (Some(from), None) => Some(from.opacity(1. - t)),
            _ => {
                if t < 0.5 {
                    from
                } else {
                    to
                }
            }
        },
    };
    mixed.map(Fill::Color)
}

fn mix_shadows(from: &[BoxShadow], to: &[BoxShadow], t: f32) -> Vec<BoxShadow> {
    let unseen = |shadow: &BoxShadow| BoxShadow {
        color: shadow.color.opacity(0.),
        ..shadow.clone()
    };
    (0..from.len().max(to.len()))
        .filter_map(|n| {
            let (a, b) = match (from.get(n), to.get(n)) {
                (Some(a), Some(b)) if a.inset == b.inset => (a.clone(), b.clone()),
                (_, Some(b)) => (unseen(b), b.clone()),
                (Some(a), None) => (a.clone(), unseen(a)),
                (None, None) => return None,
            };
            Some(BoxShadow {
                color: mix_colors(a.color, b.color, t),
                offset: a.offset + (b.offset - a.offset) * t,
                blur_radius: a.blur_radius + (b.blur_radius - a.blur_radius) * t,
                spread_radius: a.spread_radius + (b.spread_radius - a.spread_radius) * t,
                inset: b.inset,
            })
        })
        .collect()
}
