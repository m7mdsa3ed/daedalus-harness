//! How things move. A spring for what travels, so it can be sent somewhere else halfway, and four
//! things built on it: a highlight that travels between rows, an element that keeps its identity
//! when it is drawn somewhere else, an icon that turns into another, and figures that roll.

use crate::theme::px;
use gpui_kit::*;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    rc::Rc,
    sync::atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use web_time::Instant;
use gpui_kit::prelude::FluentBuilder as _;

static CALM: AtomicBool = AtomicBool::new(false);
/// The reader asked for less movement: everything arrives at once.
pub fn calm() -> bool {
    CALM.load(Ordering::Relaxed)
}
pub fn set_calm(on: bool, cx: &mut App) {
    CALM.store(on, Ordering::Relaxed);
    cx.set_hover_eases(!on);
}

/// A spring's character: about how long it takes in seconds, and how much it resists passing its end.
#[derive(Clone, Copy)]
pub struct Feel(pub f32, pub f32);

/// A control answering a finger.
pub const QUICK: Feel = Feel(0.2, 1.);
/// A highlight's leading edge, and most things that slide.
pub const GLIDE: Feel = Feel(0.3, 0.9);
/// The edge that is pulled along behind it.
pub const TRAIL: Feel = Feel(0.44, 0.92);
/// No movement: something under the hand, or a change that is not one.
pub const AT_ONCE: Feel = Feel(0., 1.);
/// One shape turning into another.
pub const MORPH: Feel = Feel(0.38, 0.8);
/// A panel opening. Whole panels of words are in it, so it stops where it is going.
pub const OPEN: Feel = Feel(0.36, 0.94);
/// A panel on its way out, which nobody waits for.
pub const SHUT: Feel = Feel(0.26, 1.);
/// The page behind a dialog, dimming and coming back.
pub const DIM: Feel = Feel(0.32, 1.);

/// A number on a spring. It keeps its speed when it is sent somewhere else.
#[derive(Clone, Copy, Default, Debug)]
pub struct Moving {
    pub at: f32,
    pub to: f32,
    speed: f32,
}

impl Moving {
    pub fn new(at: f32) -> Self {
        Self { at, to: at, speed: 0. }
    }

    pub fn between(from: f32, to: f32) -> Self {
        Self { at: from, to, speed: 0. }
    }

    pub fn resting(&self) -> bool {
        self.at == self.to && self.speed == 0.
    }

    /// Move it on by this many seconds. `near` is how close to its end counts as there.
    pub fn step(&mut self, seconds: f32, feel: Feel, near: f32) {
        if self.resting() {
            return;
        }
        if calm() || feel.0 <= 0. {
            *self = Self::new(self.to);
            return;
        }
        let (rate, damping) = (std::f32::consts::TAU / feel.0, feel.1);
        let (off, speed) = (self.at - self.to, self.speed);
        let (x, v) = if damping < 1. {
            let turn = rate * (1. - damping * damping).sqrt();
            let fade = (-damping * rate * seconds).exp();
            let b = (speed + damping * rate * off) / turn;
            let (sin, cos) = (turn * seconds).sin_cos();
            (fade * (off * cos + b * sin), fade * ((b * turn - damping * rate * off) * cos - (off * turn + damping * rate * b) * sin))
        } else {
            let fade = (-rate * seconds).exp();
            let b = speed + rate * off;
            (fade * (off + b * seconds), fade * (speed - rate * b * seconds))
        };
        (self.at, self.speed) = (self.to + x, v);
        if x.abs() < near && v.abs() < near * 20. {
            *self = Self::new(self.to);
        }
    }
}

/// How long a movement that never ends stands still between two of its steps. Each step draws the
/// whole of the view it is in, so on a page it takes half of the frames and leaves the rest to what
/// the reader is doing.
const BEAT: u64 = if crate::platform::IS_WEB || cfg!(target_os = "android") { 33 } else { 16 };

/// The same, for what is painted again by itself (`Window::paint_moving`).
pub const EVERY: Duration = Duration::from_millis(BEAT);

/// Draw this view again a beat from now, however many things in it asked.
pub fn pace(window: &Window, cx: &mut App) {
    thread_local! {
        static ASKED: RefCell<std::collections::HashSet<EntityId>> = Default::default();
    }
    let view = window.current_view();
    if ASKED.with_borrow_mut(|a| a.insert(view)) {
        cx.spawn(async move |cx| {
            crate::platform::sleep(BEAT, cx).await;
            ASKED.with_borrow_mut(|a| a.remove(&view));
            cx.update(|cx| cx.notify(view));
        })
        .detach();
    }
}

/// Something that moves for as long as it is there. It is drawn for a part of its round, from 0 to 1,
/// read off the clock: all that go at one speed are in step.
#[derive(IntoElement)]
pub struct Round {
    ms: u128,
    draw: Box<dyn FnOnce(f32) -> AnyElement>,
}

pub fn round<E: IntoElement>(ms: u64, draw: impl FnOnce(f32) -> E + 'static) -> Round {
    Round { ms: ms as u128, draw: Box::new(move |t| draw(t).into_any_element()) }
}

impl RenderOnce for Round {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        if !calm() {
            pace(window, cx);
        }
        let now = web_time::SystemTime::now().duration_since(web_time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
        (self.draw)((now % self.ms) as f32 / self.ms as f32)
    }
}

/// Words the window lights or moves by itself, so nothing is drawn again for it.
pub struct Lit(AnyElement, Option<GlyphRoll>, f32);

/// A light passes through them, over and over.
pub fn lit(words: impl IntoElement) -> Lit {
    Lit(words.into_any_element(), None, 0.38)
}

/// The same for words that have to be read while they are lit: they are hardly dimmer away from the light.
pub fn lit_softly(words: impl IntoElement) -> Lit {
    Lit(words.into_any_element(), None, 0.7)
}

impl Element for Lit {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }
    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        (self.0.request_layout(window, cx), ())
    }
    fn prepaint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, _: Bounds<Pixels>, _: &mut (), window: &mut Window, cx: &mut App) {
        self.0.prepaint(window, cx);
    }
    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), _: &mut (), window: &mut Window, cx: &mut App) {
        if calm() {
            return self.0.paint(window, cx);
        }
        if let Some(roll) = self.1 {
            return window.with_glyph_motion(GlyphMotion::Roll(roll), |window| self.0.paint(window, cx));
        }
        let light = GlyphLight { left: bounds.left(), width: bounds.size.width, reach: px(56.), period: Duration::from_millis(1_800), dim: self.2, interval: Duration::from_millis(BEAT) };
        window.with_glyph_motion(GlyphMotion::Light(light), |window| self.0.paint(window, cx));
    }
}

/// A round light that grows from one size to another and fades, over and over, in the middle of a box
/// of this size. The window moves it, as it does `lit`.
pub fn pulse(of: f32, from: f32, to: f32, seen: f32, ms: u64, color: Hsla) -> Svg {
    const DISC: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="12"/></svg>"#;
    let at = |part: f32, seen: f32| Transformation::scale(size(part, part)).with_alpha(seen);
    let moves = TimedTransformation::new(Duration::from_millis(ms)).from(at(from / to, seen)).to(at(1., 0.)).with_easing(Easing::EaseOutQuart).with_max_fps(1_000. / BEAT as f32);
    svg().data(DISC).absolute().top(px((of - to) / 2.)).left(px((of - to) / 2.)).size(px(to)).text_color(color).with_timed_transformation(moves)
}

/// Time since the last frame of a movement. A pause between two movements is not part of either.
#[derive(Clone, Copy, Default)]
pub struct Clock(Option<Instant>);

impl Clock {
    pub fn tick(&mut self) -> f32 {
        let now = Instant::now();
        let passed = self.0.replace(now).map_or(0., |then| now.duration_since(then).as_secs_f32());
        // A frame that took too long is one the eye did not see either: go on from where it was.
        passed.min(0.1)
    }
    pub fn stop(&mut self) {
        self.0 = None;
    }
}

fn hashed(key: impl Hash) -> u64 {
    let mut h = DefaultHasher::new();
    key.hash(&mut h);
    h.finish()
}

fn edges(b: Bounds<Pixels>) -> [f32; 4] {
    [f32::from(b.left()), f32::from(b.top()), f32::from(b.right()), f32::from(b.bottom())]
}

fn boxed(e: [f32; 4]) -> Bounds<Pixels> {
    let px = gpui_kit::px;
    Bounds::from_corners(point(px(e[0]), px(e[1])), point(px(e[2].max(e[0])), px(e[3].max(e[1]))))
}

// ---- the outline of a panel ----

/// Where a panel is while it opens, turns into another and goes. Each edge has a spring of its own:
/// with place and size on two, the edge a panel hangs by would shake while the others move.
#[derive(Clone, Copy)]
pub struct Outline([Moving; 4]);

impl Outline {
    pub fn new(at: Bounds<Pixels>) -> Self {
        Self(edges(at).map(Moving::new))
    }

    /// Move on towards this left, top, width and height.
    pub fn go(&mut self, [x, y, w, h]: [f32; 4], seconds: f32, feel: Feel) {
        for (edge, to) in self.0.iter_mut().zip([x, y, x + w, y + h]) {
            edge.to = to;
            edge.step(seconds, feel, 0.1);
        }
    }

    /// Left, top, width and height.
    pub fn at(&self) -> [f32; 4] {
        let [left, top, right, bottom] = self.0.map(|m| m.at);
        [left, top, (right - left).max(2.), (bottom - top).max(2.)]
    }

    pub fn resting(&self) -> bool {
        self.0.iter().all(Moving::resting)
    }
}

/// The left, top, width and height of a box.
pub fn frame_of(b: Bounds<Pixels>) -> [f32; 4] {
    [f32::from(b.left()), f32::from(b.top()), f32::from(b.size.width), f32::from(b.size.height)]
}

/// The nearest place that is a whole pixel of the screen, where words are sharp.
pub fn whole(at: [f32; 4], window: &Window) -> [f32; 4] {
    let scale = window.scale_factor();
    at.map(|v| (v * scale).round() / scale)
}

// ---- the travelling highlight ----

/// What a highlight is made of.
#[derive(Clone)]
pub struct Ground {
    pub fill: Hsla,
    pub line: Hsla,
    pub radius: f32,
    pub shadow: Vec<BoxShadow>,
}

impl Ground {
    pub fn new(fill: Hsla, radius: f32) -> Self {
        Self { fill, line: transparent_black(), radius, shadow: Vec::new() }
    }
    pub fn line(mut self, line: Hsla) -> Self {
        self.line = line;
        self
    }
    pub fn shadow(mut self, shadow: Vec<BoxShadow>) -> Self {
        self.shadow = shadow;
        self
    }
}

#[derive(Default)]
struct Track {
    /// Who said they were on while this frame was laid out.
    heard: Option<(u64, Bounds<Pixels>)>,
    on: Option<u64>,
    place: [f32; 4],
    /// How far each edge still is from where it belongs, so a list that scrolls under it never
    /// leaves it behind.
    lag: [Moving; 4],
    seen: Moving,
    clock: Clock,
}

/// One highlight shared by a run of rows. The row that is on wears `mark`; `ground` is painted
/// under all of them and goes to it, its front edge first.
#[derive(Clone, Default)]
pub struct Glider(Rc<RefCell<Track>>);

impl Glider {
    pub fn mark<K: Hash>(&self, key: K) -> impl IntoElement + use<K> {
        let (track, key) = (self.0.clone(), hashed(key));
        // A row half out of sight has half a highlight.
        canvas(move |bounds, window, _| track.borrow_mut().heard = Some((key, bounds.intersect(&window.content_mask().bounds))), |_, _, _, _| {}).absolute().inset_0()
    }

    /// The first child of the box the rows are in, which has to be `relative`.
    pub fn ground(&self, look: Ground) -> impl IntoElement + use<> {
        let track = self.0.clone();
        // Painting starts once every row has been placed, so this is always the current frame's word.
        canvas(|_, _, _| {}, move |_, _, window, _| {
            let mut t = track.borrow_mut();
            let t = &mut *t;
            let seconds = t.clock.tick();
            match t.heard.take() {
                Some((key, bounds)) => {
                    let place = edges(bounds);
                    if t.on != Some(key) {
                        // Far away or never seen, it fades in where it is. Otherwise it travels.
                        if t.on.is_some() || t.seen.at > 0.3 {
                            for n in 0..4 {
                                t.lag[n].at += t.place[n] - place[n];
                            }
                        } else {
                            t.lag = Default::default();
                        }
                        t.on = Some(key);
                    }
                    t.place = place;
                    t.seen.to = 1.;
                }
                None => {
                    t.on = None;
                    t.seen.to = 0.;
                }
            }
            for n in 0..4 {
                // Going left or up the near edge leads, going right or down the far one does.
                let leads = if n < 2 { t.lag[n].at > 0. } else { t.lag[n].at < 0. };
                t.lag[n].step(seconds, if leads { GLIDE } else { TRAIL }, 0.2);
            }
            t.seen.step(seconds, QUICK, 0.01);
            if t.lag.iter().all(Moving::resting) && t.seen.resting() {
                t.clock.stop();
            } else {
                window.request_animation_frame();
            }
            if t.seen.at < 0.01 {
                return;
            }
            let bounds = boxed(std::array::from_fn(|n| t.place[n] + t.lag[n].at));
            let radii = Corners::all(px(look.radius));
            let seen = t.seen.at.clamp(0., 1.);
            if !look.shadow.is_empty() {
                let shadow: Vec<BoxShadow> = look.shadow.iter().cloned().map(|mut s| {
                    s.color = s.color.opacity(seen);
                    s
                }).collect();
                window.paint_drop_shadows(bounds, radii, &shadow);
            }
            window.paint_quad(quad(bounds, radii, look.fill.opacity(seen), gpui_kit::px(1.), look.line.opacity(seen), BorderStyle::Solid));
        })
        .absolute()
        .inset_0()
    }
}

// ---- shared elements ----

thread_local! {
    static SEATS: RefCell<HashMap<u64, Seat>> = Default::default();
    static FRAME: Cell<u64> = const { Cell::new(1) };
}

/// The window is being drawn again. Said once by the shell, before anything in it.
pub fn next_frame() {
    FRAME.set(FRAME.get() + 1);
}

struct Seat {
    slot: u64,
    frame: u64,
    /// The seat it had before, and when it was last in it: something drawn in two places at once is
    /// in both of them, not moving between them.
    before: (u64, u64),
    at: Point<Pixels>,
    x: Moving,
    y: Moving,
    when: Instant,
    clock: Clock,
}

/// Something that is the same thing wherever it is drawn. Drawn in another `slot`, it comes from
/// where it was. Scrolling is not moving: the slot has not changed.
pub struct Shared {
    key: u64,
    slot: u64,
    /// Only counts as the same thing this soon after it was last seen.
    within: Option<f32>,
    aloft: bool,
    child: Option<AnyElement>,
}

pub fn shared(key: impl Hash, slot: impl Hash, child: impl IntoElement) -> Shared {
    Shared { key: hashed(key), slot: hashed(slot), within: None, aloft: false, child: Some(child.into_any_element()) }
}

impl Shared {
    pub fn within(mut self, seconds: f32) -> Self {
        self.within = Some(seconds);
        self
    }

    /// While it moves it is over everything, for one that leaves the box it scrolls in for another.
    pub fn aloft(mut self) -> Self {
        self.aloft = true;
        self
    }

    /// How far from its place it is drawn.
    fn offset(&self, at: Point<Pixels>, window: &Window) -> Point<Pixels> {
        let frame = FRAME.get();
        SEATS.with_borrow_mut(|seats| {
            if seats.len() > 2_000 {
                seats.retain(|_, s| s.when.elapsed().as_secs() < 60);
            }
            let Some(seat) = seats.get_mut(&self.key) else {
                seats.insert(self.key, Seat { slot: self.slot, frame, before: (0, 0), at, x: Moving::default(), y: Moving::default(), when: Instant::now(), clock: Clock::default() });
                return Point::default();
            };
            if seat.slot != self.slot {
                let own = if seat.before.0 == self.slot { seat.before.1 } else { 0 };
                let twice = seat.frame == frame || (own != 0 && own + 1 >= seat.frame);
                let late = self.within.is_some_and(|s| seat.when.elapsed().as_secs_f32() > s);
                // Across the whole window it would be a streak, not a move.
                let far = f32::from((seat.at.y - at.y).abs()) > 700.;
                if twice || late || far {
                    seat.x = Moving::default();
                    seat.y = Moving::default();
                } else {
                    let gone = seat.at - at;
                    seat.x.at += f32::from(gone.x);
                    seat.y.at += f32::from(gone.y);
                }
                seat.before = (seat.slot, seat.frame);
                seat.slot = self.slot;
            }
            let seconds = seat.clock.tick();
            seat.x.step(seconds, MORPH, 0.3);
            seat.y.step(seconds, MORPH, 0.3);
            if seat.x.resting() && seat.y.resting() {
                seat.clock.stop();
            } else {
                window.request_animation_frame();
            }
            (seat.at, seat.frame, seat.when) = (at, frame, Instant::now());
            point(gpui_kit::px(seat.x.at), gpui_kit::px(seat.y.at))
        })
    }
}

impl Element for Shared {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }
    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        (self.child.as_mut().map(|c| c.request_layout(window, cx)).unwrap_or_else(|| window.request_layout(Style::default(), None, cx)), ())
    }
    fn prepaint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), window: &mut Window, cx: &mut App) {
        let offset = self.offset(bounds.origin, window);
        if self.aloft && f32::from(offset.x.abs().max(offset.y.abs())) > 2. {
            // Handed on to be drawn last, where no container clips it.
            if let Some(child) = self.child.take() {
                let at = window.element_offset() + offset;
                window.defer_draw(child, at, 1, None);
            }
            return;
        }
        if let Some(child) = &mut self.child {
            window.with_element_offset(offset, |window| child.prepaint(window, cx));
        }
    }
    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, _: Bounds<Pixels>, _: &mut (), _: &mut (), window: &mut Window, cx: &mut App) {
        if let Some(child) = &mut self.child {
            child.paint(window, cx);
        }
    }
}

// ---- a height that opens ----

thread_local! {
    static TALL: RefCell<HashMap<u64, (Pixels, Instant)>> = Default::default();
}

/// As much of its child's height as `progress` says. It has no id, so the ids of what is in it are the
/// same with and without it.
pub struct Opening {
    key: u64,
    progress: f32,
    loose: bool,
    child: AnyElement,
}

pub fn opening(key: impl Hash, progress: f32, child: impl IntoElement) -> Opening {
    Opening { key: hashed(key), progress: progress.clamp(0., 1.), loose: false, child: child.into_any_element() }
}

impl Opening {
    /// All of its child is seen from the start, past the room it has yet: for something that comes from
    /// outside of it.
    pub fn loose(mut self) -> Self {
        self.loose = true;
        self
    }
}

/// How tall the thing under this key was last, now that it has another height.
fn remember(key: u64, tall: Pixels) -> Option<Pixels> {
    TALL.with_borrow_mut(|t| {
        if t.len() > 500 {
            t.retain(|_, t| t.1.elapsed().as_secs() < 60);
        }
        t.insert(key, (tall, Instant::now())).map(|(was, _)| was)
    })
}

/// The room that what `opening` or `measured` drew under this key would have, without it: for something
/// that has gone elsewhere already.
pub fn room(key: impl Hash, progress: f32) -> Div {
    let tall = TALL.with_borrow(|t| t.get(&hashed(key)).map_or(Pixels::ZERO, |t| t.0));
    div().w_full().flex_shrink_0().h(tall * progress.clamp(0., 1.))
}

/// Something at its whole height, which is kept in mind for when it closes: `opening` has nothing to go by
/// in its first frame if the same thing was not opened by it.
pub struct Measured {
    key: u64,
    child: AnyElement,
}

pub fn measured(key: impl Hash, child: impl IntoElement) -> Measured {
    Measured { key: hashed(key), child: child.into_any_element() }
}

impl Element for Measured {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }
    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        (self.child.request_layout(window, cx), ())
    }
    fn prepaint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), window: &mut Window, cx: &mut App) {
        remember(self.key, bounds.size.height);
        self.child.prepaint(window, cx);
    }
    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, _: Bounds<Pixels>, _: &mut (), _: &mut (), window: &mut Window, cx: &mut App) {
        self.child.paint(window, cx);
    }
}

impl Element for Opening {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }
    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        let tall = TALL.with_borrow(|t| t.get(&self.key).map_or(Pixels::ZERO, |t| t.0));
        let mut style = Style::default();
        style.size.width = relative(1.).into();
        style.size.height = (tall * self.progress).into();
        style.flex_shrink = 0.;
        (window.request_layout(style, None, cx), ())
    }
    fn prepaint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), window: &mut Window, cx: &mut App) {
        let tall = self.child.layout_as_root(size(AvailableSpace::Definite(bounds.size.width), AvailableSpace::MinContent), window, cx).height;
        if remember(self.key, tall) != Some(tall) {
            window.request_animation_frame();
        }
        if self.loose {
            self.child.prepaint_at(bounds.origin, window, cx);
        } else if self.progress > 0. {
            window.with_content_mask(Some(ContentMask { bounds }), |window| self.child.prepaint_at(bounds.origin, window, cx));
        }
    }
    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), _: &mut (), window: &mut Window, cx: &mut App) {
        if self.loose {
            self.child.paint(window, cx);
        } else if self.progress > 0. {
            window.with_content_mask(Some(ContentMask { bounds }), |window| self.child.paint(window, cx));
        }
    }
}

// ---- words that are uncovered ----

/// As much of its child as `part` says, from the side it is read from. It has its whole place all along.
pub struct Wiped {
    part: f32,
    rtl: bool,
    child: AnyElement,
}

pub fn wiped(part: f32, rtl: bool, child: impl IntoElement) -> Wiped {
    Wiped { part: part.clamp(0., 1.), rtl, child: child.into_any_element() }
}

impl Element for Wiped {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }
    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        (self.child.request_layout(window, cx), ())
    }
    fn prepaint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, _: Bounds<Pixels>, _: &mut (), window: &mut Window, cx: &mut App) {
        self.child.prepaint(window, cx);
    }
    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), _: &mut (), window: &mut Window, cx: &mut App) {
        let wide = bounds.size.width * self.part;
        let left = if self.rtl { bounds.right() - wide } else { bounds.left() };
        let seen = Bounds::new(point(left, bounds.top()), size(wide, bounds.size.height));
        window.with_content_mask(Some(ContentMask { bounds: seen }), |window| self.child.paint(window, cx));
    }
}

// ---- one box handed to another ----

/// What a box looks like while it is nowhere: its ground is the flight's, its words are drawn here.
type Copy = Rc<dyn Fn(&mut Window, &mut App) -> AnyElement>;

#[derive(Clone)]
pub struct Face {
    pub radius: f32,
    pub fill: Hsla,
    draw: Copy,
}

impl Face {
    pub fn new(radius: f32, fill: Hsla, draw: impl Fn(&mut Window, &mut App) -> AnyElement + 'static) -> Self {
        Self { radius, fill, draw: Rc::new(draw) }
    }
}

struct Leaving {
    words: String,
    /// The one place it is meant for, or whoever shows the same words next.
    to: Option<u64>,
    from: Bounds<Pixels>,
    face: Face,
    when: Instant,
}

struct Flight {
    from: Bounds<Pixels>,
    face: Face,
    gone: f32,
    last: Instant,
    since: Instant,
}

#[derive(Default)]
struct Field {
    leaving: Vec<Leaving>,
    flights: HashMap<u64, Flight>,
    /// Where each box that can leave stands, and when it was last there.
    places: HashMap<u64, (Bounds<Pixels>, Face, Instant)>,
}

thread_local! {
    static FIELD: RefCell<Field> = Default::default();
}

/// How long a box that left waits for the one it becomes. After that the new one just appears.
const WAIT: f32 = 1.6;
const FLIGHT: f32 = 0.52;

/// Whether two texts are one message. What is sent can carry more than the box showed.
pub fn same_words(a: &str, b: &str) -> bool {
    let squash = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    let (a, b) = (squash(a), squash(b));
    a == b || (!a.is_empty() && !b.is_empty() && (a.starts_with(&b) || b.starts_with(&a)))
}

/// The box under `key` is about to go. Whatever shows the same words next comes from where it stands;
/// with `to`, only that one does.
pub fn takeoff(key: impl Hash, words: &str, to: Option<u64>) {
    let key = hashed(key);
    if calm() {
        return;
    }
    FIELD.with_borrow_mut(|f| {
        f.leaving.retain(|l| l.when.elapsed().as_secs_f32() < WAIT);
        if let Some((from, face, when)) = f.places.get(&key).cloned() && when.elapsed().as_secs_f32() < WAIT {
            f.leaving.push(Leaving { words: words.into(), to, from, face, when: Instant::now() });
        }
    });
}

/// The name a landing is known by, for `takeoff`.
pub fn place(key: impl Hash) -> u64 {
    hashed(key)
}

/// What is seen of the box a flight ends in while it is still on its way.
#[derive(Clone, Copy, PartialEq)]
enum Way {
    /// Its face. The box itself is not drawn until it is there.
    Face,
    /// The box itself, with everything in it.
    Whole,
    /// It is in its place all along, and what lands in it goes out there.
    Stays,
}

/// A box that can become another: `child` in its place, and how it is drawn on the way.
pub struct Landing {
    key: u64,
    words: String,
    face: Face,
    child: Option<AnyElement>,
    way: Way,
    away: bool,
}

pub fn landing(key: impl Hash, words: impl Into<String>, face: Face, child: impl IntoElement) -> Landing {
    Landing { key: hashed(key), words: words.into(), face, child: Some(child.into_any_element()), way: Way::Face, away: false }
}

/// A box laid out in one place and drawn in another.
struct Moved {
    child: AnyElement,
    at: Point<Pixels>,
}

impl Element for Moved {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }
    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        (window.request_layout(Style::default(), None, cx), ())
    }
    fn prepaint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, _: Bounds<Pixels>, _: &mut (), window: &mut Window, cx: &mut App) {
        window.with_absolute_element_offset(self.at, |window| self.child.prepaint(window, cx));
    }
    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, _: Bounds<Pixels>, _: &mut (), _: &mut (), window: &mut Window, cx: &mut App) {
        self.child.paint(window, cx);
    }
}

/// How far along a flight is, as the spring the web client flies on.
fn flown(t: f32) -> f32 {
    const ZETA: f32 = 0.82;
    const OMEGA: f32 = 17.;
    if t >= 1. {
        return 1.;
    }
    let x = t.max(0.) * FLIGHT;
    let turn = OMEGA * (1. - ZETA * ZETA).sqrt();
    1. - (-ZETA * OMEGA * x).exp() * ((turn * x).cos() + (ZETA * OMEGA / turn) * (turn * x).sin())
}

pub fn smooth(x: f32) -> f32 {
    let x = x.clamp(0., 1.);
    x * x * (3. - 2. * x)
}

impl Landing {
    /// It flies as itself, so nothing in it is missing on the way and nothing turns up at the end.
    pub fn whole(mut self) -> Self {
        self.way = Way::Whole;
        self
    }

    /// It is where other boxes go in, and stays what it is meanwhile.
    pub fn stays(mut self) -> Self {
        self.way = Way::Stays;
        self
    }

    /// The box in the air and how much of what it becomes is seen, or nothing when there is none.
    fn ghost(&mut self, to: Bounds<Pixels>, window: &mut Window, cx: &mut App) -> Option<(AnyElement, Bounds<Pixels>, f32)> {
        let (from, face, t) = FIELD.with_borrow_mut(|f| {
            if f.places.len() > 500 {
                f.places.retain(|_, p| p.2.elapsed().as_secs() < 60);
            }
            let known = f.places.insert(self.key, (to, self.face.clone(), Instant::now())).is_some();
            f.leaving.retain(|l| l.when.elapsed().as_secs_f32() < WAIT);
            let mine = f.leaving.iter().rposition(|l| match l.to {
                Some(to) => to == self.key,
                // One that was here already is not what the words became.
                None => !known && same_words(&l.words, &self.words),
            });
            if let Some(n) = mine {
                let l = f.leaving.remove(n);
                f.flights.insert(self.key, Flight { from: l.from, face: l.face, gone: 0., last: Instant::now(), since: Instant::now() });
            }
            let flight = f.flights.get_mut(&self.key)?;
            // A late frame stretches the flight while the box is still on its way, and only then: the
            // rest is it settling, and a slow device should not wait for that.
            let passed = flight.last.elapsed().as_secs_f32();
            flight.last = Instant::now();
            flight.gone += if flight.gone < FLIGHT / 2. { passed.min(0.034) } else { passed };
            let t = flight.gone / FLIGHT;
            let answer = (flight.from, flight.face.clone(), t);
            // It is drawn over everything, so what opens over the page ends it.
            if t >= 1. || flight.since.elapsed().as_secs_f32() > FLIGHT * 4. || crate::float::open() {
                f.flights.remove(&self.key);
                return None;
            }
            Some(answer)
        })?;
        window.request_animation_frame();
        let p = flown(t);
        let mix = |a: Pixels, b: Pixels| a + (b - a) * p;
        let box_ = Bounds::new(point(mix(from.left(), to.left()), mix(from.top(), to.top())), size(mix(from.size.width, to.size.width).max(gpui_kit::px(1.)), mix(from.size.height, to.size.height).max(gpui_kit::px(1.))));
        let lift = (std::f32::consts::PI * p.clamp(0., 1.)).sin();
        let pane = |of: Bounds<Pixels>, seen: f32, face: &Face, window: &mut Window, cx: &mut App| div().absolute().top_0().left_0().w(of.size.width).h(of.size.height).overflow_hidden().opacity(seen).child((face.draw)(window, cx));
        let leaving = pane(from, 1. - smooth(t / 0.5), &face, window, cx);
        let seen = smooth(t / 0.7);
        let arriving = (self.way == Way::Face).then(|| pane(to, seen, &self.face, window, cx));
        let short = f32::from(box_.size.width.min(box_.size.height)) / 2. / crate::theme::scale();
        let mut ghost = div()
            .id(("ghost", self.key))
            .relative()
            .w(box_.size.width)
            .h(box_.size.height)
            .overflow_hidden()
            .rounded(px((face.radius + (self.face.radius - face.radius) * p).clamp(0., short)))
            .bg(crate::ui::blend(face.fill, self.face.fill, p.clamp(0., 1.)))
            .shadow(vec![BoxShadow::new(px(0.), px(8. * lift), black().opacity(0.16 * lift)).blur_radius(px(24. * lift))])
            .when(self.way == Way::Stays, |d| d.opacity(1. - smooth((t - 0.3) / 0.6)))
            .child(leaving)
            .children(arriving)
            .into_any_element();
        ghost.layout_as_root(box_.size.map(AvailableSpace::Definite), window, cx);
        Some((ghost, box_, seen))
    }
}

impl Element for Landing {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }
    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        (self.child.as_mut().map(|c| c.request_layout(window, cx)).unwrap_or_else(|| window.request_layout(Style::default(), None, cx)), ())
    }
    fn prepaint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), window: &mut Window, cx: &mut App) {
        if let Some((ghost, at, seen)) = self.ghost(bounds, window, cx) {
            self.away = self.way == Way::Face;
            window.defer_draw(ghost, at.origin, 2, None);
            if let Some(child) = self.child.take_if(|_| self.way == Way::Whole) {
                // No id on the way: what is in it is known by where it stands in the tree.
                let from = window.element_offset() + (at.origin - bounds.origin);
                let mut box_ = div().w(at.size.width).h(at.size.height).overflow_hidden().opacity(seen).child(Moved { child, at: from }).into_any_element();
                box_.layout_as_root(at.size.map(AvailableSpace::Definite), window, cx);
                window.defer_draw(box_, at.origin, 2, None);
            }
        }
        if let Some(child) = &mut self.child {
            child.prepaint(window, cx);
        }
    }
    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, _: Bounds<Pixels>, _: &mut (), _: &mut (), window: &mut Window, cx: &mut App) {
        // It keeps its place while the one in the air is still on its way.
        if let Some(child) = self.child.as_mut().filter(|_| !self.away) {
            child.paint(window, cx);
        }
    }
}

// ---- values that travel while a view is drawn ----

struct Value {
    moving: Moving,
    clock: Clock,
}

/// A number that springs to `target`. The first one asked for is taken as it is.
pub fn follow(id: impl Into<ElementId>, target: f32, feel: Feel, window: &mut Window, cx: &mut App) -> f32 {
    arrive(id, target, target, feel, window, cx)
}

/// The same, for something that starts out at `from` the first time it is drawn.
pub fn arrive(id: impl Into<ElementId>, from: f32, target: f32, feel: Feel, window: &mut Window, cx: &mut App) -> f32 {
    let state = window.use_keyed_state(id.into(), cx, |_, _| Rc::new(RefCell::new(Value { moving: Moving::new(from), clock: Clock::default() })));
    let value = state.read(cx).clone();
    let mut v = value.borrow_mut();
    v.moving.to = target;
    if v.moving.resting() {
        return target;
    }
    let seconds = v.clock.tick();
    // A number between nothing and one needs to come closer than a number of pixels does.
    let near = if target.abs() <= 1. && v.moving.at.abs() <= 2. { 0.002 } else { 0.2 };
    v.moving.step(seconds, feel, near);
    if v.moving.resting() {
        v.clock.stop();
    } else {
        window.request_animation_frame();
    }
    v.moving.at
}

/// What was drawn last under this id, and how far along the change from it is.
fn change<T: Clone + PartialEq + 'static>(id: ElementId, now: &T, feel: Feel, window: &mut Window, cx: &mut App) -> (Option<T>, f32) {
    struct Turn<T> {
        from: Option<T>,
        now: T,
        moving: Moving,
        clock: Clock,
    }
    let state = window.use_keyed_state(id, cx, |_, _| Rc::new(RefCell::new(Turn { from: None, now: now.clone(), moving: Moving::new(1.), clock: Clock::default() })));
    let turn = state.read(cx).clone();
    let mut t = turn.borrow_mut();
    if t.now != *now {
        t.from = Some(std::mem::replace(&mut t.now, now.clone()));
        t.moving = Moving::between(0., 1.);
    }
    if t.moving.resting() {
        t.from = None;
        return (None, 1.);
    }
    let seconds = t.clock.tick();
    t.moving.step(seconds, feel, 0.005);
    if t.moving.resting() {
        t.clock.stop();
    }
    window.request_animation_frame();
    (t.from.clone(), t.moving.at)
}

/// How far along the change to what is there now is, from 0, or 1 when nothing has changed lately.
pub fn since<T: Clone + PartialEq + 'static>(id: impl Into<ElementId>, now: &T, feel: Feel, window: &mut Window, cx: &mut App) -> f32 {
    change((id.into(), "since").into(), now, feel, window, cx).1
}

/// A colour that turns into the next one.
pub fn tinting(id: impl Into<ElementId>, color: Hsla, window: &mut Window, cx: &mut App) -> Hsla {
    let (from, t) = change((id.into(), "tinting").into(), &color, Feel(0.4, 1.), window, cx);
    from.map_or(color, |from| crate::ui::blend(from, color, t.clamp(0., 1.)))
}

/// A mark that turns into the next one instead of being replaced by it.
pub fn turning(id: impl Into<ElementId>, path: &'static str, box_size: f32, color: Hsla, window: &mut Window, cx: &mut App) -> Div {
    let (from, t) = change((id.into(), "turning").into(), &path, MORPH, window, cx);
    let draw = |path: &'static str, t: f32, turn: f32| {
        let t = t.max(0.);
        svg().absolute().inset_0().path(path).size(px(box_size)).text_color(color.opacity(t.min(1.))).with_transformation(Transformation::scale(size(0.4 + 0.6 * t, 0.4 + 0.6 * t)).with_rotation(radians(turn)))
    };
    let base = div().relative().flex_shrink_0().size(px(box_size));
    match from {
        Some(from) => base.child(draw(from, 1. - t, t * 1.2)).child(draw(path, t, (t - 1.) * 1.2)),
        None => base.child(svg().path(path).size(px(box_size)).text_color(color)),
    }
}

/// Words that make way for the next ones: the old go up and out, the new come from under them.
pub fn saying(id: impl Into<ElementId>, text: impl Into<SharedString>, line: f32, window: &mut Window, cx: &mut App) -> Div {
    let text: SharedString = text.into();
    let (from, t) = change((id.into(), "saying").into(), &text, GLIDE, window, cx);
    let base = div().relative().h(px(line)).line_height(px(line)).whitespace_nowrap();
    match from {
        Some(from) => base
            .child(div().opacity(t.clamp(0., 1.)).relative().top(px((1. - t) * line * 0.6)).child(text))
            .child(div().absolute().left_0().top(px(-t * line * 0.6)).opacity((1. - t * 1.6).clamp(0., 1.)).child(from)),
        None => base.child(text),
    }
}

/// A light that goes once across what it lies on, at the moment `now` changes. The box it is in has
/// to be `relative` and clip.
pub fn sweep<T: Clone + PartialEq + 'static>(id: impl Into<ElementId>, now: &T, color: Hsla, window: &mut Window, cx: &mut App) -> Option<Div> {
    let t = since(id, now, Feel(0.75, 1.), window, cx);
    (t < 0.995).then(|| {
        let half = |from: f32, to: f32| div().h_full().flex_1().bg(linear_gradient(90., linear_color_stop(color.opacity(from), 0.), linear_color_stop(color.opacity(to), 1.)));
        let seen = color.a * (1. - t * t);
        div().absolute().top_0().bottom_0().w(relative(0.7)).left(relative(-0.7 + 1.7 * t)).flex().child(half(0., seen)).child(half(seen, 0.))
    })
}

/// A ring that is drawn as far as `part` of the way round, from the top.
pub fn ring(part: f32, box_size: f32, thick: f32, color: Hsla) -> impl IntoElement + Styled {
    canvas(|_, _, _| {}, move |bounds, _, window, _| {
        let part = part.clamp(0., 1.);
        if part < 0.01 {
            return;
        }
        let r = f32::from(bounds.size.width.min(bounds.size.height)) / 2. - f32::from(px(thick)) / 2.;
        let at = |t: f32| {
            let (sin, cos) = (t * std::f32::consts::TAU).sin_cos();
            bounds.center() + point(gpui_kit::px(r * sin), gpui_kit::px(-r * cos))
        };
        let mut path = PathBuilder::stroke(px(thick));
        path.move_to(at(0.));
        let steps = (48. * part).ceil().max(2.) as usize;
        for n in 1..=steps {
            path.line_to(at(part * n as f32 / steps as f32));
        }
        if let Ok(path) = path.build() {
            window.paint_path(path, color);
        }
    })
    .size(px(box_size))
}

/// Figures that roll to their next value, each in its own column. Read from the right, so the
/// ones stay the ones when a number gets longer. The window rolls them: a clock that counts would
/// draw its page again for a third of every second.
pub fn rolling(id: impl Into<ElementId>, text: &str, line: f32, window: &mut Window, cx: &mut App) -> Div {
    const LASTING: Duration = Duration::from_millis(320);
    let id: ElementId = id.into();
    let count = text.chars().count();
    let now = window.animation_clock(cx);
    div().flex().flex_shrink_0().children(text.chars().enumerate().map(|(n, ch)| {
        let state = window.use_keyed_state((id.clone(), SharedString::from((count - n).to_string())), cx, |_, _| Rc::new(Cell::new((ch, ch, Duration::ZERO))));
        let turn = state.read(cx).clone();
        let (mut from, mut to, mut since) = turn.get();
        if to != ch {
            (from, to, since) = (to, ch, now);
            turn.set((from, to, since));
        }
        let base = div().relative().h(px(line)).line_height(px(line)).overflow_hidden();
        if calm() || from == to || now >= since + LASTING {
            return base.child(ch.to_string());
        }
        let far = px(if matches!((from.to_digit(10), to.to_digit(10)), (Some(a), Some(b)) if b > a) { line } else { -line });
        let roll = |below, seen| Some(GlyphRoll { since, lasting: LASTING, below, seen });
        base.child(Lit(div().child(ch.to_string()).into_any_element(), roll((far, Pixels::ZERO), (0., 1.)), 1.))
            .child(div().absolute().left_0().top_0().child(Lit(div().child(from.to_string()).into_any_element(), roll((Pixels::ZERO, -far), (1., 0.)), 1.)))
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn settle(m: &mut Moving, feel: Feel) -> (usize, f32) {
        let (mut frames, mut furthest) = (0, 0f32);
        while !m.resting() && frames < 1_000 {
            m.step(1. / 60., feel, 0.2);
            furthest = furthest.max(m.at);
            frames += 1;
        }
        (frames, furthest)
    }

    struct Handed(bool);
    impl Render for Handed {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let face = || Face::new(4., gpui_kit::white(), |_, _| div().into_any_element());
            let mark = div().debug_selector(|| "mark".into()).size(gpui_kit::px(10.));
            div().size_full().child(div().h(gpui_kit::px(300.)).when(self.0, |d| d.child(landing("test-to", "the words", face(), div().id("card").size(gpui_kit::px(40.)).child(mark)).whole()))).child(landing("test-from", "", face(), div().size(gpui_kit::px(40.))))
        }
    }

    /// A box that flies whole has everything that is in it from its first frame on.
    #[gpui_kit::test]
    fn a_whole_box_is_all_there_on_its_way(cx: &mut gpui_kit::TestAppContext) {
        let (view, cx) = cx.add_window_view(|_, _| Handed(false));
        cx.run_until_parked();
        takeoff("test-from", "the words", None);
        let mut seen = Vec::new();
        for _ in 0..60 {
            view.update(cx, |view, cx| {
                view.0 = true;
                cx.notify();
            });
            cx.run_until_parked();
            seen.push(f32::from(cx.debug_bounds("mark").expect("the mark is drawn").top()));
            std::thread::sleep(std::time::Duration::from_millis(16));
        }
        assert!(seen[0] > 200., "it starts where it left from: {seen:?}");
        assert!(seen.last().unwrap().abs() < 1., "and ends in its place: {seen:?}");
    }

    /// How light the words are in a box with a hover style, and in one that has it from its group and has no id.
    #[derive(Default)]
    struct Pointed([Rc<Cell<f32>>; 2]);
    impl Render for Pointed {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let side = gpui_kit::px(40.);
            let reads = |n: usize| {
                let light = self.0[n].clone();
                canvas(|_, _, _| {}, move |_, _, window, _| light.set(window.text_style().color.l)).size_full()
            };
            div()
                .size_full()
                .child(div().id("own").size(side).text_color(gpui_kit::black()).hover(|s| s.text_color(gpui_kit::white())).child(reads(0)))
                .child(div().group("box").size(side).child(div().size_full().text_color(gpui_kit::black()).group_hover("box", |s| s.text_color(gpui_kit::white())).child(reads(1))))
        }
    }

    #[gpui_kit::test]
    fn what_is_pointed_at_lights_up_on_its_way_and_goes_out_the_same(cx: &mut gpui_kit::TestAppContext) {
        let lights: [Rc<Cell<f32>>; 2] = Default::default();
        let own = lights.clone();
        let (view, cx) = cx.add_window_view(move |_, _| Pointed(own));
        cx.run_until_parked();
        let to = |x: f32, y: f32, cx: &mut gpui_kit::VisualTestContext| cx.simulate_mouse_move(point(gpui_kit::px(x), gpui_kit::px(y)), None, Modifiers::default());
        let frames = |count: usize, cx: &mut gpui_kit::VisualTestContext| {
            for _ in 0..count {
                cx.executor().advance_clock(Duration::from_millis(16));
                view.update(cx, |_, cx| cx.notify());
                cx.run_until_parked();
            }
        };
        for (n, y) in [(0, 20.), (1, 60.)] {
            assert_eq!(lights[n].get(), 0.);
            for (x, end) in [(20., 1.), (300., 0.)] {
                to(x, y, cx);
                frames(2, cx);
                let part = lights[n].get();
                assert!(part > 0. && part < 1., "box {n} is on its way to {end}: {part}");
                frames(40, cx);
                assert_eq!(lights[n].get(), end, "box {n}");
            }
        }
        // The reader asked for less movement.
        cx.update(|_, cx| cx.set_hover_eases(false));
        to(20., 20., cx);
        frames(1, cx);
        assert_eq!(lights[0].get(), 1.);
    }

    #[test]
    fn a_flight_ends_where_it_was_going() {
        assert_eq!(flown(0.), 0.);
        assert!(flown(0.4) > 0.8 && (flown(0.99) - 1.).abs() < 0.02 && flown(1.) == 1.);
        assert!(same_words("fix  the\nbug", "fix the bug <tasks>") && !same_words("", "fix") && !same_words("fix this", "fix that"));
    }

    #[test]
    fn a_spring_arrives_and_stops() {
        for feel in [QUICK, GLIDE, TRAIL, MORPH] {
            let mut m = Moving { to: 300., ..Moving::new(0.) };
            let (frames, furthest) = settle(&mut m, feel);
            assert_eq!(m.at, 300.);
            assert!(frames < 60, "{frames} frames");
            assert!(furthest < 310., "went to {furthest}");
        }
    }

    #[test]
    fn a_spring_turned_round_goes_on_from_where_it_is() {
        let mut m = Moving { to: 100., ..Moving::new(0.) };
        for _ in 0..5 {
            m.step(1. / 60., GLIDE, 0.2);
        }
        let halfway = m.at;
        assert!(halfway > 10. && halfway < 100.);
        m.to = 0.;
        m.step(1. / 240., GLIDE, 0.2);
        assert!(m.at > halfway, "it was moving away and has not turned yet");
        settle(&mut m, GLIDE);
        assert_eq!(m.at, 0.);
    }

    #[test]
    fn the_edge_a_panel_hangs_by_stands_still() {
        let px = gpui_kit::px;
        // Out of a control at the right, growing left and down.
        let mut o = Outline::new(Bounds::new(point(px(300.), px(20.)), size(px(40.), px(24.))));
        let mut frames = 0;
        while !o.resting() || frames == 0 {
            o.go([100., 20., 240., 400.], 1. / 60., OPEN);
            let [x, y, w, h] = o.at();
            assert!((x + w - 340.).abs() < 0.001 && y == 20., "moved to {} {y}", x + w);
            assert!(h < 402., "went past its end to {h}");
            frames += 1;
            assert!(frames < 60);
        }
        assert_eq!(o.at(), [100., 20., 240., 400.]);
    }

    #[test]
    fn the_size_of_a_frame_does_not_change_the_way() {
        let (mut fine, mut coarse) = (Moving { to: 1., ..Default::default() }, Moving { to: 1., ..Default::default() });
        for _ in 0..8 {
            fine.step(0.01, MORPH, 0.0001);
        }
        coarse.step(0.08, MORPH, 0.0001);
        assert!((fine.at - coarse.at).abs() < 0.001);
    }
}
