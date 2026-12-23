//! Icons that answer the pointer: a bell rings, a server's lights blink, a board's columns grow. Each
//! is played once when what it stands on lights up, part by part, and ends as the icon it was.
//!
//! `bell+0` is the first shape of `bell` on its own; scripts/icons.mjs cuts it out. Places are on the
//! icon's own grid, 24 by 24.

use crate::{
    i,
    motion::{Clock, calm},
    theme::px,
    ui::{self, Glyph},
};
use gpui_kit::*;
use std::{
    cell::RefCell,
    f32::consts::{PI, TAU},
    rc::Rc,
};

/// How long one gesture lasts, in seconds.
const LASTS: f32 = 0.75;

#[derive(Clone, Copy)]
enum Act {
    Still,
    /// Round by this many turns, which have to leave the shape looking as it did.
    Spin(f32),
    /// To and fro by this many degrees, less each time.
    Swing(f32),
    /// Away by this much and back.
    Slide(f32, f32),
    /// To this part of its width and height and back.
    Stretch(f32, f32),
    /// Nearly out, and on again.
    Blink,
}
use Act::*;

struct Part {
    glyph: Glyph,
    /// The point that stays where it is.
    pin: (f32, f32),
    act: Act,
    /// When in the gesture it starts and ends, from 0 to 1.
    from: f32,
    to: f32,
}

const MIDDLE: (f32, f32) = (12., 12.);

const fn part(glyph: Glyph, pin: (f32, f32), act: Act, from: f32, to: f32) -> Part {
    Part { glyph, pin, act, from, to }
}
const fn whole(glyph: Glyph, pin: (f32, f32), act: Act) -> Part {
    part(glyph, pin, act, 0., 1.)
}
const fn still(glyph: Glyph) -> Part {
    whole(glyph, MIDDLE, Still)
}

const GESTURES: &[(Glyph, &[Part])] = &[
    // The places above the threads.
    (i!("message-square-plus"), &[still(i!("message-square-plus+0")), whole(i!("message-square-plus+1-2"), (12., 11.), Spin(0.25))]),
    (i!("square-kanban"), &[
        still(i!("square-kanban+0")),
        part(i!("square-kanban+1"), (8., 7.), Stretch(1., 0.3), 0., 0.6),
        part(i!("square-kanban+2"), (12., 7.), Stretch(1., 2.), 0.2, 0.8),
        part(i!("square-kanban+3"), (16., 7.), Stretch(1., 0.4), 0.4, 1.),
    ]),
    (i!("radio-tower"), &[still(i!("radio-tower+2-5-6")), part(i!("radio-tower+1-3"), MIDDLE, Blink, 0., 0.6), part(i!("radio-tower+0-4"), MIDDLE, Blink, 0.3, 1.)]),
    (i!("network"), &[
        still(i!("network+3-4")),
        part(i!("network+2"), (12., 5.), Stretch(1.3, 1.3), 0., 0.5),
        part(i!("network+1"), (5., 19.), Stretch(1.3, 1.3), 0.3, 0.8),
        part(i!("network+0"), (19., 19.), Stretch(1.3, 1.3), 0.5, 1.),
    ]),
    (i!("bell"), &[whole(i!("bell+1"), (12., 2.), Swing(16.)), part(i!("bell+0"), (12., 2.), Swing(26.), 0.08, 1.)]),
    // The groups of the settings.
    (i!("user"), &[still(i!("user+0")), whole(i!("user+1"), (12., 7.), Slide(0., -2.))]),
    (i!("briefcase"), &[still(i!("briefcase+1")), whole(i!("briefcase+0"), (12., 20.), Stretch(1., 1.12))]),
    (i!("wrench"), &[whole(i!("wrench"), (6., 18.), Swing(16.))]),
    (i!("cpu"), &[
        still(i!("cpu+12")),
        part(i!("cpu+13"), MIDDLE, Stretch(0.6, 0.6), 0., 0.7),
        part(i!("cpu+0-1-2-3-4-5-6-7-8-9-10-11"), MIDDLE, Blink, 0.3, 1.),
    ]),
    (i!("hard-drive"), &[still(i!("hard-drive+1-2")), part(i!("hard-drive+3"), MIDDLE, Blink, 0., 0.6), part(i!("hard-drive+0"), MIDDLE, Blink, 0.4, 1.)]),
    // Personal.
    (i!("settings"), &[whole(i!("settings"), MIDDLE, Spin(0.5))]),
    (i!("settings-2"), &[whole(i!("settings-2+1-3"), MIDDLE, Slide(2.5, 0.)), whole(i!("settings-2+0-2"), MIDDLE, Slide(-2.5, 0.))]),
    (i!("palette"), &[
        still(i!("palette+0")),
        part(i!("palette+3"), (6.5, 12.5), Stretch(2.6, 2.6), 0., 0.5),
        part(i!("palette+4"), (8.5, 7.5), Stretch(2.6, 2.6), 0.15, 0.65),
        part(i!("palette+1"), (13.5, 6.5), Stretch(2.6, 2.6), 0.3, 0.8),
        part(i!("palette+2"), (17.5, 10.5), Stretch(2.6, 2.6), 0.45, 0.95),
    ]),
    (i!("keyboard"), &[
        still(i!("keyboard+8")),
        part(i!("keyboard+5-7"), MIDDLE, Blink, 0., 0.4),
        part(i!("keyboard+0-3"), MIDDLE, Blink, 0.2, 0.6),
        part(i!("keyboard+1-2-4"), MIDDLE, Blink, 0.4, 0.8),
        part(i!("keyboard+6"), MIDDLE, Blink, 0.6, 1.),
    ]),
    // Workspace.
    (i!("folder"), &[whole(i!("folder"), (12., 20.), Swing(9.))]),
    (i!("layout-grid"), &[
        part(i!("layout-grid+0"), (6.5, 6.5), Stretch(0.5, 0.5), 0., 0.55),
        part(i!("layout-grid+1"), (17.5, 6.5), Stretch(0.5, 0.5), 0.15, 0.7),
        part(i!("layout-grid+2"), (17.5, 17.5), Stretch(0.5, 0.5), 0.3, 0.85),
        part(i!("layout-grid+3"), (6.5, 17.5), Stretch(0.5, 0.5), 0.45, 1.),
    ]),
    (i!("boxes"), &[
        part(i!("boxes+8-9-10-11"), MIDDLE, Slide(0., -2.), 0., 0.8),
        part(i!("boxes+0-1-2-3"), MIDDLE, Slide(-1.5, 1.), 0.1, 0.9),
        part(i!("boxes+4-5-6-7"), MIDDLE, Slide(1.5, 1.), 0.2, 1.),
    ]),
    (i!("folder-open"), &[whole(i!("folder-open"), (12., 20.), Swing(9.))]),
    (i!("book-open"), &[still(i!("book-open+0")), whole(i!("book-open+1"), (12., 21.), Stretch(0.7, 1.))]),
    (i!("scale"), &[
        still(i!("scale+0-4")),
        whole(i!("scale+2"), (12., 5.), Swing(8.)),
        whole(i!("scale+1"), (19., 7.), Swing(-14.)),
        whole(i!("scale+3"), (5., 7.), Swing(-14.)),
    ]),
    (i!("tag"), &[whole(i!("tag"), (7.5, 7.5), Swing(16.))]),
    // Tools.
    (i!("plug"), &[still(i!("plug+0")), whole(i!("plug+1-2-3"), MIDDLE, Slide(0., 2.5))]),
    (i!("graduation-cap"), &[whole(i!("graduation-cap+0-1"), MIDDLE, Slide(0., -2.5)), still(i!("graduation-cap+2"))]),
    (i!("slash"), &[whole(i!("slash"), MIDDLE, Spin(0.5))]),
    (i!("drama"), &[whole(i!("drama+1-2-4-5"), (16., 9.), Swing(12.)), part(i!("drama+0-3-6-7"), (9., 15.), Swing(-12.), 0.1, 1.)]),
    (i!("globe"), &[still(i!("globe+0-2")), whole(i!("globe+1"), MIDDLE, Stretch(0.1, 1.))]),
    // AI and models.
    (i!("key-round"), &[whole(i!("key-round"), (16.5, 7.5), Swing(20.))]),
    (i!("bot"), &[still(i!("bot+1-2-3")), whole(i!("bot+0"), (12., 8.), Swing(18.)), part(i!("bot+4-5"), (12., 14.), Stretch(1., 0.1), 0.2, 0.6)]),
    (i!("layers"), &[whole(i!("layers+0"), MIDDLE, Slide(0., -2.)), still(i!("layers+1")), whole(i!("layers+2"), MIDDLE, Slide(0., 2.))]),
    (i!("sparkles"), &[
        whole(i!("sparkles+0"), MIDDLE, Spin(0.25)),
        part(i!("sparkles+1-2"), (20., 4.), Stretch(0.1, 0.1), 0.1, 0.7),
        part(i!("sparkles+3"), (4., 20.), Stretch(0.1, 0.1), 0.35, 1.),
    ]),
    (i!("gauge"), &[still(i!("gauge+1")), whole(i!("gauge+0"), (12., 14.), Swing(-60.))]),
    // Server.
    (i!("server"), &[still(i!("server+0-1")), part(i!("server+2"), MIDDLE, Blink, 0., 0.6), part(i!("server+3"), MIDDLE, Blink, 0.4, 1.)]),
    (i!("database"), &[still(i!("database+1")), part(i!("database+0"), MIDDLE, Slide(0., -2.), 0., 0.7), part(i!("database+2"), MIDDLE, Slide(0., 3.), 0.3, 1.)]),
    (i!("archive"), &[whole(i!("archive+0"), MIDDLE, Slide(0., -2.)), still(i!("archive+1")), part(i!("archive+2"), MIDDLE, Slide(0., 2.), 0.2, 1.)]),
    (i!("info"), &[still(i!("info+0")), whole(i!("info+1-2"), (12., 16.), Stretch(1., 1.3))]),
    (i!("arrow-left"), &[whole(i!("arrow-left"), MIDDLE, Slide(-3.5, 0.))]),
];

fn gesture(glyph: Glyph) -> Option<&'static [Part]> {
    GESTURES.iter().find(|(g, _)| *g == glyph).map(|(_, parts)| *parts)
}

/// How a part stands at one moment.
#[derive(Debug, PartialEq)]
struct Pose {
    turn: f32,
    scale: (f32, f32),
    shift: (f32, f32),
    seen: f32,
}

impl Part {
    fn pose(&self, t: f32) -> Pose {
        let t = ((t - self.from) / (self.to - self.from)).clamp(0., 1.);
        let there = if t >= 1. { 0. } else { (t * PI).sin() };
        let mut pose = Pose { turn: 0., scale: (1., 1.), shift: (0., 0.), seen: 1. };
        match self.act {
            Still => {}
            Spin(turns) => pose.turn = t * t * (3. - 2. * t) * turns * TAU,
            Swing(degrees) => pose.turn = degrees.to_radians() * (t * TAU * 1.5).sin() * (1. - t),
            Slide(x, y) => pose.shift = (x * there, y * there),
            Stretch(x, y) => pose.scale = (1. + (x - 1.) * there, 1. + (y - 1.) * there),
            Blink => pose.seen = 1. - 0.85 * there,
        }
        // Everything turns and grows about the middle, so the rest of the way is what keeps the pin in place.
        let (x, y) = (self.pin.0 - 12., self.pin.1 - 12.);
        let (sin, cos) = pose.turn.sin_cos();
        let (wide, tall) = (x * pose.scale.0, y * pose.scale.1);
        pose.shift.0 += x - (wide * cos - tall * sin);
        pose.shift.1 += y - (wide * sin + tall * cos);
        pose
    }

    fn draw(&self, t: f32, box_size: f32, color: Hsla) -> Svg {
        let pose = self.pose(t);
        let grid = box_size / 24.;
        ui::icon(self.glyph, box_size, color.opacity(pose.seen)).absolute().inset_0().with_transformation(
            Transformation::scale(size(pose.scale.0, pose.scale.1)).with_rotation(radians(pose.turn)).with_translation(point(px(pose.shift.0 * grid), px(pose.shift.1 * grid))),
        )
    }
}

struct Play {
    lit: bool,
    at: Option<f32>,
    clock: Clock,
}

/// An icon that plays its gesture each time `lit` comes on. One without a gesture is only drawn.
pub fn icon(id: impl Into<ElementId>, glyph: Glyph, box_size: f32, color: Hsla, lit: bool, window: &mut Window, cx: &mut App) -> AnyElement {
    let plain = || ui::icon(glyph, box_size, color).into_any_element();
    let Some(parts) = gesture(glyph) else { return plain() };
    let state = window.use_keyed_state((id.into(), "alive"), cx, |_, _| Rc::new(RefCell::new(Play { lit, at: None, clock: Clock::default() })));
    let play = state.read(cx).clone();
    let mut play = play.borrow_mut();
    if lit && !play.lit && play.at.is_none() {
        play.at = Some(0.);
    }
    play.lit = lit;
    let Some(at) = play.at.filter(|_| !calm()) else {
        play.at = None;
        return plain();
    };
    let at = at + play.clock.tick() / LASTS;
    if at >= 1. {
        play.at = None;
        play.clock.stop();
        return plain();
    }
    play.at = Some(at);
    window.request_animation_frame();
    div().relative().flex_shrink_0().size(px(box_size)).children(parts.iter().map(|p| p.draw(at, box_size, color))).into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_gesture_starts_and_ends_as_the_icon() {
        for (glyph, parts) in GESTURES {
            for part in *parts {
                for t in [0., 1.] {
                    let pose = part.pose(t);
                    // A half or quarter turn is only given to what looks the same after it.
                    if !(t == 1. && matches!(part.act, Spin(_))) {
                        assert!(pose.turn.abs() < 1e-4, "{glyph} at {t}: {pose:?}");
                        assert!(pose.shift.0.abs() < 1e-3 && pose.shift.1.abs() < 1e-3, "{glyph} at {t}: {pose:?}");
                    }
                    assert!(pose.scale == (1., 1.) && pose.seen == 1., "{glyph} at {t}: {pose:?}");
                }
            }
        }
    }

    /// Every shape of an icon is in one of its parts, or it would lose something while it moves.
    #[test]
    fn the_parts_make_the_whole_icon() {
        let shapes = |glyph: &str| String::from_utf8(crate::assets::Assets::get(glyph).expect(glyph).data.to_vec()).unwrap().split('<').filter(|s| !s.starts_with("svg") && s.trim_end().ends_with("/>")).count();
        for (glyph, parts) in GESTURES {
            assert_eq!(shapes(glyph), parts.iter().map(|p| shapes(p.glyph)).sum::<usize>(), "{glyph}");
        }
    }

    #[test]
    fn everything_in_the_settings_menu_moves() {
        for (title, glyph, list) in crate::settings::groups() {
            assert!(gesture(glyph).is_some(), "{title}");
            for (id, _, _, glyph) in list {
                assert!(gesture(glyph).is_some(), "{id}: {glyph}");
            }
        }
    }
}
