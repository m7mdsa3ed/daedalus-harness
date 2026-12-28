//! What the assistant is drawn on: one shape that replaces itself. It grows out of the key that asked for it and is
//! what it hears, what it does, the answer, a question or the conversation, one after the other and never one beside
//! another. Three things stand at the same place in all of them: a round voice button at the left, the words beside
//! it, and the key that ends it at the right. What it is doing is drawn in the button.
//!
//! `plan` says where everything belongs and nothing else decides it; every number of it is on a spring, so any change
//! can turn round half way.

use crate::{
    motion::{self, Clock, Feel, Moving, Outline},
    ui::blend,
};
use gpui_kit::*;
use std::{cell::RefCell, f32::consts::TAU, rc::Rc, time::Duration};

const SHAPE: Feel = Feel(0.36, 0.86);
const COMES: Feel = Feel(0.24, 1.);
/// What was there is gone before the next is read, or both would be.
const GOES: Feel = Feel(0.1, 1.);
const LEVEL: Feel = Feel(0.12, 1.);
/// How the shell takes it away: slowly enough that it is seen to go into its key.
pub const LEAVES: Feel = Feel(0.42, 1.);

const WIDE: f32 = 380.;
/// The border, on both sides.
const RIM: f32 = 2.;
/// How tall a line of its words is.
pub const LINE: f32 = 21.;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Face {
    /// One line: what is heard, or what is being done.
    Line,
    /// The answer.
    Say,
    /// Something waits for a yes.
    Ask,
    /// All that was said.
    Talk,
}

/// Where it stands: over the foot of the page, or in the header. There it is one of the tabs, or on a phone one of
/// the pills, and as tall and as round as those.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Seat {
    Foot,
    Tab,
    Pill,
}

/// The sizes of one line of it, on the screen. All of it is laid out on these.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Fit {
    /// Inside its border.
    pub tall: f32,
    /// How wide the voice button is, and how wide the key at the right.
    pub button: f32,
    pub key: f32,
    /// Where words begin, and what they leave free at the right.
    pub left: f32,
    pub right: f32,
    round: f32,
}

pub fn fit(seat: Seat, scale: f32) -> Fit {
    let (tall, button, key, gap, round) = match seat {
        Seat::Foot => (48., 30., 28., 11., 24.),
        Seat::Tab => (32., 20., 24., 8., 10.),
        Seat::Pill => (36., 24., 26., 9., 18.),
    };
    let tall = tall - RIM;
    let edge = |of: f32| (tall - of) / 2.;
    let k = |n: f32| n * scale;
    Fit { tall: k(tall), button: k(button), key: k(key), left: k(edge(button) + button + gap), right: k(edge(key) + key + 6.), round: k(round) }
}

/// What there is to find a place for. Lengths are the screen's.
pub struct Now {
    pub face: Face,
    pub seat: Seat,
    /// How wide its words are on one line.
    pub words: f32,
    /// More of them are coming, so it widens in steps and not with each of them.
    pub more: bool,
    pub room: (f32, f32),
    /// How far its right edge is from the page's while it is in the header, and how far down the header's middle is.
    pub dock: (f32, f32),
}

/// How tall each face is, as it was last laid out.
#[derive(Clone, Copy, Default, Debug)]
pub struct Tall {
    pub says: f32,
    pub asks: f32,
    pub typed: f32,
    pub talk: f32,
}

/// The one edge that stays where it is, the top or the foot, is what everything in it is placed from, so nothing in
/// it jumps while its height changes.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Plan {
    pub top: bool,
    /// Left, top, width and height. Left is from the page's middle; top is from the page's top in the header and
    /// from its foot elsewhere, which stays still while a keyboard comes up.
    pub at: [f32; 4],
    pub round: f32,
    /// The middle of the voice button, from the left and from the edge that stays, and how wide it is.
    pub button: [f32; 3],
    /// The middle of the key, from the right and from the edge that stays.
    pub key: [f32; 2],
    /// How much of the line, the answer, the question, the conversation and the key is seen.
    pub seen: [f32; 5],
    /// These are where they will be at once: what is in them is laid out for the size it will have, so that no line
    /// breaks differently on the way.
    pub wide: f32,
    pub log: f32,
    page: f32,
}

pub fn plan(now: &Now, tall: &Tall, scale: f32) -> Plan {
    let k = |n: f32| n * scale;
    let f = fit(now.seat, scale);
    let top = now.seat != Seat::Foot;
    let one = f.tall + RIM;
    let most = k(WIDE).min(now.room.0 - k(24.)).max(k(160.));
    let mut need = now.words + f.left + f.right + RIM + k(2.);
    if now.more {
        need = ((need + k(16.)) / k(40.)).ceil() * k(40.);
    }
    // One of a phone's pills leaves the others where they can be pressed. A card may cover them for as long as it is there.
    let line = if now.seat == Seat::Pill { most.min(now.room.0 - now.dock.0 - k(12.)).max(k(150.)) } else { most };
    let fits = need.clamp(k(150.).min(line), line);
    let mut log = 0.;
    let (w, h) = match now.face {
        Face::Line => (fits, one),
        Face::Say => (fits, (tall.says + RIM).max(one)),
        Face::Ask => (need.max(k(300.)).min(most), (tall.asks + RIM).max(one)),
        Face::Talk => {
            log = tall.talk.min(k(340.)).min(now.room.1 * 0.5);
            (most, log + tall.typed.max(f.tall) + RIM)
        }
    };
    let middle = f.tall / 2.;
    let left = if top { (now.room.0 - now.dock.0 - w).max(k(12.)) } else { (now.room.0 - w) / 2. };
    let mut seen = [0., 0., 0., 0., if now.face == Face::Ask { 0. } else { 1. }];
    if let Some(n) = [Face::Line, Face::Say, Face::Ask, Face::Talk].iter().position(|f| *f == now.face) {
        seen[n] = 1.;
    }
    // The button and the key stand beside the first line of what is read. In the conversation that is the box.
    let down = if !top && matches!(now.face, Face::Say | Face::Ask) { h - RIM - middle } else { middle };
    Plan {
        top,
        at: [left - now.room.0 / 2., if top { now.dock.1 - one / 2. } else { -h - k(16.) }, w, h],
        round: if h > one + 1. { k(if top { 16. } else { 22. }) } else { f.round },
        button: [middle, down, f.button],
        key: [middle, down],
        seen,
        wide: w - RIM,
        log,
        page: now.room.1,
    }
}

/// The same while it is no more than the key it comes out of. `key` is its left from the page's middle, its top from
/// the page's top, its width and its height.
pub fn home(plan: &Plan, key: Option<[f32; 4]>, scale: f32) -> Plan {
    let side = 28. * scale;
    let mut at = key.unwrap_or([-side / 2., plan.page - side - 16. * scale, side, side]);
    if !plan.top {
        at[1] -= plan.page;
    }
    let side = at[2].min(at[3]);
    Plan { at, round: side / 2., button: [(at[2] - RIM) / 2., (at[3] - RIM) / 2., side * 0.7], key: [plan.key[0], (at[3] - RIM) / 2.], seen: [0.; 5], ..*plan }
}

const COUNT: usize = 11;
/// How far down things are, which is said from the edge that stays.
const DOWN: [usize; 2] = [2, 5];
/// From here on they are how much of something is seen.
const FADES: usize = 6;

impl Plan {
    fn numbers(&self) -> [f32; COUNT] {
        let ([x, y, side], [aside, down], [a, b, c, d, e]) = (self.button, self.key, self.seen);
        [self.round, x, y, side, aside, down, a, b, c, d, e]
    }

    fn with(&self, at: [f32; 4], n: [f32; COUNT]) -> Self {
        let part = |k: usize| n[FADES + k].clamp(0., 1.);
        Self { at, round: n[0].max(0.), button: [n[1], n[2], n[3].max(1.)], key: [n[4], n[5]], seen: [part(0), part(1), part(2), part(3), part(4)], ..*self }
    }
}

struct Flying {
    edges: Outline,
    rest: [Moving; COUNT],
    top: bool,
}

/// Where everything is now, on its way to where it belongs.
#[derive(Default)]
pub struct Flight {
    clock: Clock,
    now: Option<Flying>,
}

fn outline([x, y, w, h]: [f32; 4]) -> Outline {
    Outline::new(Bounds::new(point(px(x), px(y)), size(px(w), px(h))))
}

impl Flight {
    /// Go on towards `to`, or start out from `from`.
    pub fn go(&mut self, to: &Plan, from: Option<&Plan>, window: &mut Window) -> Plan {
        let (now, resting) = self.step(to, from);
        if !resting {
            window.request_animation_frame();
        }
        now
    }

    fn step(&mut self, to: &Plan, from: Option<&Plan>) -> (Plan, bool) {
        let seconds = self.clock.tick();
        if from.is_some() || self.now.is_none() {
            let from = from.unwrap_or(to);
            self.now = Some(Flying { edges: outline(from.at), rest: from.numbers().map(Moving::new), top: from.top });
        }
        let now = self.now.as_mut().expect("just made");
        if now.top != to.top {
            // It is where it was, said from its other edge and the page's.
            now.top = to.top;
            let [x, y, w, h] = now.edges.at();
            now.edges = outline([x, if to.top { y + to.page } else { y - to.page }, w, h]);
            for n in DOWN {
                now.rest[n] = Moving::new(h - RIM - now.rest[n].at);
            }
        }
        now.edges.go(to.at, seconds, SHAPE);
        for (n, (number, goal)) in now.rest.iter_mut().zip(to.numbers()).enumerate() {
            number.to = goal;
            let feel = match n {
                FADES.. if goal > 0. => COMES,
                FADES.. => GOES,
                _ => SHAPE,
            };
            number.step(seconds, feel, if n >= FADES { 0.004 } else { 0.1 });
        }
        let resting = now.edges.resting() && now.rest.iter().all(Moving::resting);
        if resting {
            self.clock.stop();
        }
        (to.with(now.edges.at(), now.rest.map(|m| m.at)), resting)
    }
}

// ---- the voice button ----

/// What is drawn in it: three bars, whose numbers move from one of these to the next.
#[derive(Clone, Copy, PartialEq, Debug, Default)]
pub enum Mood {
    #[default]
    Rest,
    /// As loud as whoever speaks, with a halo.
    Level,
    Think,
    /// With an arc that goes round it.
    Work,
    /// A check: the first is its short stroke, the other two lie on each other as the long one.
    Done,
    /// An exclamation mark: two of them are its stroke and the third is its dot.
    Ask,
}

/// Across and down from the middle, how tall, and how far turned.
const TICK: [[f32; 4]; 3] = [[-3.1, 1.6, 6.4, -45.], [1.5, -0.1, 11.2, 45.], [1.5, -0.1, 11.2, 45.]];
const MARK: [[f32; 4]; 3] = [[0., -2., 8.5, 0.], [0., -2., 8.5, 0.], [0., 5.6, 2.6, 0.]];

pub struct Pulse {
    clock: Clock,
    mood: Mood,
    marks: [[Moving; 4]; 3],
    /// How much of it is a question, a success, out of use and at work.
    looks: [Moving; 4],
    /// How loud it is, from 0 to 1. Whoever listens says.
    pub loud: f32,
    level: f32,
    time: f32,
}

impl Default for Pulse {
    fn default() -> Self {
        Self { clock: Clock::default(), mood: Mood::Rest, marks: [[-5., 0., 6., 0.], [0., 0., 11., 0.], [5., 0., 6., 0.]].map(|m| m.map(Moving::new)), looks: [0.; 4].map(Moving::new), loud: 0., level: 0., time: 0. }
    }
}

impl Pulse {
    pub fn feel(&mut self, mood: Mood, off: bool) {
        self.mood = mood;
        for (number, on) in self.looks.iter_mut().zip([mood == Mood::Ask, mood == Mood::Done, off, mood == Mood::Work]) {
            number.to = if on { 1. } else { 0. };
        }
        self.aim();
    }

    fn aim(&mut self) {
        let (mood, t, level) = (self.mood, self.time, self.level);
        for (n, mark) in self.marks.iter_mut().enumerate() {
            let part = n as f32;
            let wave = if motion::calm() { 0. } else { (t / 0.15 - part * 0.95).sin().max(0.) };
            let across = (part - 1.) * 5.;
            let to = match mood {
                Mood::Done => TICK[n],
                Mood::Ask => MARK[n],
                Mood::Think => [across, -3. * wave, 2.8, 0.],
                Mood::Work => [across, 0., 4. + 6. * wave, 0.],
                Mood::Rest => [across, 0., [6., 11., 6.][n], 0.],
                Mood::Level => [across, 0., [6., 11., 6.][n] + level * [8., 7., 8.][n] * (0.7 + 0.3 * (t / 0.09 + part * 2.).sin()), 0.],
            };
            for (number, to) in mark.iter_mut().zip(to) {
                number.to = to;
            }
        }
    }

    pub fn beat(&mut self) {
        let seconds = self.clock.tick();
        self.time = (self.time + seconds) % 3_600.;
        let loud = if self.mood == Mood::Level { self.loud } else { 0. };
        self.level += (loud - self.level) * (1. - (-seconds * 16.).exp());
        if self.level < 0.002 {
            self.level = loud.min(self.level);
        }
        self.aim();
        let quick = matches!(self.mood, Mood::Level | Mood::Think | Mood::Work);
        for mark in &mut self.marks {
            mark.iter_mut().for_each(|n| n.step(seconds, if quick { LEVEL } else { SHAPE }, 0.02));
        }
        self.looks.iter_mut().for_each(|n| n.step(seconds, COMES, 0.004));
    }

    /// Nothing about it moves any more.
    pub fn resting(&self) -> bool {
        !matches!(self.mood, Mood::Level | Mood::Think | Mood::Work) && self.level < 0.01 && self.marks.iter().flatten().chain(&self.looks).all(Moving::resting)
    }
}

pub struct Inks {
    /// The button and what is drawn on it.
    pub ground: Hsla,
    pub ink: Hsla,
    /// The button while it is out of use.
    pub off: Hsla,
    pub asks: Hsla,
    pub good: Hsla,
    /// What is drawn on those two.
    pub on: Hsla,
}

pub type Heart = Rc<RefCell<Pulse>>;

/// The voice button, painted over the whole of the shape. `marks` is how much of what is drawn in it is seen, which
/// is none while it shows what a press would do. It paints itself again while it `moves`, and else is a picture.
pub fn button(heart: Heart, plan: &Plan, inks: Inks, marks: f32, moves: bool) -> impl IntoElement + use<> {
    // A finger's screen is a phone's, which has less to spend.
    let every = if crate::platform::coarse() { motion::EVERY } else { Duration::from_millis(16) };
    let ([x, far, side], top) = (plan.button, plan.top);
    let paint = move |bounds: Bounds<Pixels>, pulse: &Pulse, window: &mut Window| {
        let middle = point(bounds.left() + px(x), if top { bounds.top() + px(far) } else { bounds.bottom() - px(far) });
        let [asks, good, off, works] = pulse.looks.map(|m| m.at.clamp(0., 1.));
        let ground = blend(blend(blend(inks.ground, inks.off, off), inks.asks, asks), inks.good, good);
        let ink = blend(inks.ink, inks.on, asks.max(good)).opacity(marks);
        // What is drawn in it is said for a button of thirty.
        let k = |n: f32| n * side / 30.;
        let disc = |across: f32, tone: Hsla| fill(Bounds::centered_at(middle, size(px(across), px(across))), tone).corner_radii(px(across / 2.));
        if pulse.level > 0.01 {
            window.paint_quad(disc(side + k(12.) * pulse.level.min(1.), ground.opacity(0.16)));
        }
        window.paint_quad(disc(side, ground));
        if works > 0.01 {
            let from = if motion::calm() { 0. } else { pulse.time * TAU / 1.1 };
            let at = |part: f32| {
                let (sin, cos) = (from + part * TAU * 0.3).sin_cos();
                middle + point(px(cos * (side / 2. + k(3.2))), px(sin * (side / 2. + k(3.2))))
            };
            let mut path = PathBuilder::stroke(px(k(1.8)));
            path.move_to(at(0.));
            (1..=14).for_each(|n| path.line_to(at(n as f32 / 14.)));
            if let Ok(path) = path.build() {
                window.paint_path(path, ground.opacity(works));
            }
        }
        if marks < 0.01 {
            return;
        }
        let thick = k(2.5);
        for mark in &pulse.marks {
            let [across, down, high, turn] = mark.map(|m| m.at);
            let (high, at) = (k(high).max(thick), middle + point(px(k(across)), px(k(down))));
            let bar = |at: Point<Pixels>, high: f32| fill(Bounds::centered_at(at, size(px(thick), px(high))), ink).corner_radii(px(thick / 2.));
            if turn.abs() < 0.5 {
                window.paint_quad(bar(at, high));
                continue;
            }
            // One that is turned is a line with round ends.
            let (sin, cos) = turn.to_radians().sin_cos();
            let half = (high - thick) / 2.;
            let end = point(px(-sin * half), px(cos * half));
            let mut path = PathBuilder::stroke(px(thick));
            path.move_to(at - end);
            path.line_to(at + end);
            if let Ok(path) = path.build() {
                window.paint_path(path, ink);
            }
            window.paint_quad(bar(at - end, thick));
            window.paint_quad(bar(at + end, thick));
        }
    };
    canvas(
        |_, _, _| {},
        move |bounds, _, window, cx| {
            let draw = move |window: &mut Window| {
                heart.borrow_mut().beat();
                paint(bounds, &heart.borrow(), window)
            };
            if moves { window.paint_moving(every, draw, cx) } else { draw(window) }
        },
    )
    .absolute()
    .inset_0()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn now(face: Face, wide: f32) -> Now {
        Now { face, seat: Seat::Foot, words: 90., more: false, room: (wide, 700.), dock: (12., 20.) }
    }
    const TALL: Tall = Tall { says: 78., asks: 116., typed: 46., talk: 900. };
    const FACES: [Face; 4] = [Face::Line, Face::Say, Face::Ask, Face::Talk];
    const SEATS: [Seat; 3] = [Seat::Foot, Seat::Tab, Seat::Pill];

    #[test]
    fn it_keeps_to_the_page_and_what_is_on_it_to_it() {
        for wide in [320., 336., 420., 1_400.] {
            for (face, seat, words) in FACES.into_iter().flat_map(|f| SEATS.into_iter().flat_map(move |s| [(f, s, 20.), (f, s, 900.)])) {
                let (p, f) = (plan(&Now { seat, words, ..now(face, wide) }, &TALL, 1.), fit(seat, 1.));
                let [x, y, w, h] = p.at;
                assert!(x >= -wide / 2. && x + w <= wide / 2., "{wide} {face:?} {seat:?}: {:?}", p.at);
                assert!(if p.top { y >= 0. && y + h <= 700. } else { y + h <= 0. && y >= -700. }, "{face:?} {seat:?}: {:?}", p.at);
                assert!(f.left >= p.button[0] + f.button / 2. + 6. && f.right >= p.key[0] + f.key / 2., "words stand on a key: {f:?}");
                assert!(p.wide - f.left - f.right >= words.min(60.), "{wide} {face:?} {seat:?} has no room for words");
                assert!(p.button[1] >= f.button / 2. && p.button[1] + f.button / 2. <= h - RIM);
            }
        }
    }

    #[test]
    fn words_begin_at_the_same_place_whatever_it_shows() {
        for seat in SEATS {
            let across = FACES.map(|face| (plan(&Now { seat, ..now(face, 900.) }, &TALL, 1.).button[0], plan(&Now { seat, ..now(face, 900.) }, &TALL, 1.).key[0]));
            assert!(across.windows(2).all(|w| w[0] == w[1]), "{across:?}");
        }
    }

    #[test]
    fn it_is_as_large_as_what_it_shows() {
        let size = |n: Now| {
            let [_, _, w, h] = plan(&n, &TALL, 1.).at;
            (w, h)
        };
        assert_eq!(size(now(Face::Line, 900.)).1, 48.);
        assert_eq!(size(Now { seat: Seat::Tab, ..now(Face::Line, 900.) }).1, 32.);
        // Words that are still coming widen it in steps.
        let widths: Vec<f32> = (0..30).map(|n| size(Now { more: true, words: n as f32 * 10., ..now(Face::Say, 900.) }).0).collect();
        let steps = widths.windows(2).filter(|w| w[0] != w[1]).count();
        assert!(widths.is_sorted() && steps <= 7 && widths[29] == 380., "{widths:?}");
        assert_eq!(size(now(Face::Say, 900.)).1, 80.);
        assert_eq!(size(now(Face::Talk, 900.)), (380., 388.));
        assert_eq!(size(Now { room: (320., 400.), ..now(Face::Talk, 320.) }), (296., 248.));
    }

    #[test]
    fn it_starts_out_as_the_key_and_ends_where_it_was_going() {
        let to = plan(&now(Face::Say, 800.), &TALL, 1.);
        let key = home(&to, Some([300., 6., 36., 36.]), 1.);
        assert_eq!((key.at, key.seen), ([300., -694., 36., 36.], [0.; 5]));
        let mut flight = Flight::default();
        assert_eq!(flight.step(&to, Some(&key)).0.at[1].round(), -694.);
        settle(&mut flight, &to);
        assert_eq!(flight.step(&to, None).0, to);
    }

    fn settle(flight: &mut Flight, to: &Plan) {
        for _ in 0..2_000 {
            if flight.step(to, None).1 {
                return;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        panic!("it never came to rest");
    }

    #[test]
    fn on_its_way_to_the_header_it_starts_from_where_it_is() {
        let foot = plan(&now(Face::Line, 800.), &TALL, 1.);
        let mut flight = Flight::default();
        flight.step(&foot, None);
        let head = plan(&Now { seat: Seat::Tab, ..now(Face::Line, 800.) }, &TALL, 1.);
        let p = flight.step(&head, None).0;
        // The same place, said from the top of the page.
        assert!((p.at[1] - (foot.at[1] + 700.)).abs() < 2., "{:?} after {:?}", p.at, foot.at);
        assert!((p.button[1] - 23.).abs() < 1.);
        settle(&mut flight, &head);
        assert_eq!(flight.step(&head, None).0, head);
    }

    #[test]
    fn a_check_is_drawn_with_the_bars_themselves() {
        let mut p = Pulse::default();
        p.feel(Mood::Rest, false);
        assert!(p.resting());
        p.feel(Mood::Done, false);
        assert!(!p.resting());
        for _ in 0..200 {
            p.marks.iter_mut().flatten().chain(&mut p.looks).for_each(|n| n.step(1. / 60., SHAPE, 0.02));
        }
        assert!(p.resting());
        assert_eq!(p.marks.map(|m| m.map(|n| n.at)), TICK);
        // However loud it is, they stay in the button.
        p.level = 1.;
        p.feel(Mood::Level, false);
        assert!(p.marks.iter().all(|m| m[2].to <= 20. && m[2].to >= 3.) && !p.resting());
    }
}
