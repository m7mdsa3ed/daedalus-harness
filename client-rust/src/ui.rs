//! The primitives every surface is built from. Presentation only: no store, no routes.

use crate::{
    float::{self, From, Menu},
    motion::{self, Feel, GLIDE, Glider, Ground, QUICK, TRAIL},
    theme::{self, Colors, MONO, colors, mix, px},
};
use gpui_kit::{
    base::MotionReveal,
    component::input::{self, InputState},
    prelude::FluentBuilder as _,
    *,
};
use std::time::Duration;

/// An icon's asset path. The macro form is what scripts/icons.mjs looks for.
#[macro_export]
macro_rules! i {
    ($name:literal) => {
        concat!("icons/", $name, ".svg")
    };
}

pub type Glyph = &'static str;

pub fn icon(path: Glyph, size: f32, color: Hsla) -> Svg {
    svg().path(path).size(px(size)).flex_shrink_0().text_color(color)
}

pub fn row() -> Div {
    div().flex().flex_row().items_center()
}

pub fn col() -> Div {
    div().flex().flex_col()
}

// ---- motion ----

pub fn ease_out(t: f32) -> f32 {
    1. - (1. - t).powi(4)
}

/// A number on its way to `target`. `ms` is about how long the reader sees it move.
pub fn glide(id: impl Into<ElementId>, target: f32, ms: u64, window: &mut Window, cx: &mut App) -> f32 {
    motion::follow(id, target, Feel(ms as f32 / 1000., 0.94), window, cx)
}

/// A height that opens and closes. It can be turned round halfway without a jump, and what it
/// hides leaves the tab order.
pub fn fold(id: impl Into<ElementId>, open: bool, window: &mut Window, cx: &mut App, content: impl FnOnce(&mut Window, &mut App) -> AnyElement) -> Option<AnyElement> {
    let id: ElementId = id.into();
    let progress = motion::follow((id.clone(), "fold"), if open { 1. } else { 0. }, Feel(if open { 0.36 } else { 0.28 }, 1.), window, cx);
    if progress <= 0.002 && !open {
        return None;
    }
    let child = content(window, cx);
    Some(folded(id, progress, child))
}

/// Something this far open. For a view that draws what is in it itself, and so cannot be asked to
/// from inside a closure.
pub fn folded(id: impl Into<ElementId>, progress: f32, child: AnyElement) -> AnyElement {
    if progress >= 0.999 {
        return child;
    }
    MotionReveal::new(id, progress, uncovered(progress, child)).into_any_element()
}

/// The words come up behind the edge that uncovers them.
fn uncovered(progress: f32, child: AnyElement) -> AnyElement {
    div().w_full().opacity(((progress - 0.15) / 0.85).clamp(0., 1.)).relative().top(px((progress - 1.) * 10.)).child(child).into_any_element()
}

/// The same for something that is still being written: what is in it keeps its state when the opening
/// is over. `key` has to be the only one of its kind in the window.
pub fn opened(key: impl std::hash::Hash, progress: f32, child: AnyElement) -> AnyElement {
    if progress >= 0.999 {
        return child;
    }
    motion::opening(key, progress, uncovered(progress, child)).into_any_element()
}

/// A box that scrolls what is in it. It moves only the way it is pushed, and only while it has
/// somewhere to go; the rest of a push belongs to the page it stands in.
#[derive(IntoElement)]
pub struct Scroller {
    id: ElementId,
    tall: Option<f32>,
    wraps: bool,
    child: AnyElement,
}

pub fn scroller(id: impl Into<ElementId>, child: impl IntoElement) -> Scroller {
    Scroller { id: id.into(), tall: None, wraps: false, child: child.into_any_element() }
}

impl Scroller {
    /// As tall as this at most.
    pub fn tall(mut self, most: f32) -> Self {
        self.tall = Some(most);
        self
    }
    /// What is in it is as wide as the box, so it only ever scrolls down.
    pub fn wraps(mut self, on: bool) -> Self {
        self.wraps = on;
        self
    }
}

thread_local! {
    /// The scroller the last push went to, and when: one swipe is not shared out at an edge.
    static PUSHED: std::cell::Cell<Option<(u64, web_time::Instant)>> = const { std::cell::Cell::new(None) };
}

impl RenderOnce for Scroller {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        use std::hash::{Hash as _, Hasher as _};
        let handle = window.use_keyed_state((self.id.clone(), "at"), cx, |_, _| ScrollHandle::new()).read(cx).clone();
        let mut hash = std::hash::DefaultHasher::new();
        self.id.hash(&mut hash);
        let own = hash.finish();
        let moves = handle.clone();
        div()
            .relative()
            .w_full()
            .min_w_0()
            .child(
                div()
                    .id(self.id)
                    .flex()
                    // As tall as it is, not as the box: stretched to it, there would be nowhere to scroll.
                    .items_start()
                    .w_full()
                    .overflow_hidden()
                    .track_scroll(&handle)
                    .when(!self.wraps, |d| d.fade_sides())
                    .when_some(self.tall, |d, most| d.max_h(px(most)))
                    .child(div().when(self.wraps, |d| d.w_full().min_w_0()).when(!self.wraps, |d| d.flex_none().min_w_full()).child(self.child)),
            )
            .child(
                canvas(
                    |bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal),
                    move |_, hitbox, window, _| {
                        let view = window.current_view();
                        window.on_mouse_event(move |event: &ScrollEvent, phase, window, cx| {
                            if phase != DispatchPhase::Capture || !hitbox.should_handle_scroll(window) {
                                return;
                            }
                            let push = event.delta.pixel_delta(gpui_kit::px(20.));
                            let across = push.x.abs() > push.y.abs();
                            let (at, end) = (moves.offset(), moves.max_offset());
                            let next = if across { point((at.x + push.x).clamp(-end.x, Pixels::ZERO), at.y) } else { point(at.x, (at.y + push.y).clamp(-end.y, Pixels::ZERO)) };
                            let went = f32::from((next.x - at.x).abs() + (next.y - at.y).abs()) > 0.01;
                            let still = PUSHED.get().is_some_and(|(who, when)| who == own && when.elapsed().as_millis() < 140);
                            if went {
                                moves.set_offset(next);
                                PUSHED.set(Some((own, web_time::Instant::now())));
                                cx.notify(view);
                            }
                            if went || still {
                                cx.stop_propagation();
                            }
                        });
                    },
                )
                .absolute()
                .inset_0(),
            )
    }
}

/// Something that has just come. It rises into place.
pub fn enter<E: IntoElement + Styled + 'static>(id: impl Into<ElementId>, ms: u64, element: E) -> AnimationElement<E> {
    enter_after(id, 0, ms, element)
}

/// The same, `nth` in a run of them: each a beat behind the one before.
pub fn enter_after<E: IntoElement + Styled + 'static>(id: impl Into<ElementId>, nth: usize, ms: u64, element: E) -> AnimationElement<E> {
    let wait = nth.min(12) as u64 * 32;
    let (wait, ms) = if motion::calm() { (0, 1) } else { (wait, ms) };
    let whole = (wait + ms) as f32;
    element.with_animation(id, Animation::new(Duration::from_millis(wait + ms)), move |el, t| {
        let t = ease_out(((t * whole - wait as f32) / ms as f32).clamp(0., 1.));
        el.opacity(t).top(px((1. - t) * 12.))
    })
}

/// A box as tall as what is in it, that takes its time getting there. Its foot stays where it is, so
/// it grows upwards from whatever it stands on.
pub fn springy(id: impl Into<ElementId>, child: Option<AnyElement>, window: &mut Window, cx: &mut App) -> Div {
    let id: ElementId = id.into();
    let known = window.use_keyed_state((id.clone(), "height"), cx, |_, _| std::rc::Rc::new(std::cell::Cell::new(0f32))).read(cx).clone();
    if child.is_none() {
        known.set(0.);
    }
    let height = motion::arrive((id, "at"), 0., known.get(), Feel(0.3, 0.9), window, cx).max(0.);
    let raw = gpui_kit::px;
    div().relative().w_full().h(raw(height)).overflow_hidden().when_some(child, |d, child| {
        d.child(
            div().absolute().bottom_0().left_0().w_full().child(canvas(move |bounds, window, _| {
                let tall = f32::from(bounds.size.height);
                if (known.get() - tall).abs() > 0.4 {
                    known.set(tall);
                    window.request_animation_frame();
                }
            }, |_, _, _, _| {}).absolute().inset_0()).child(child),
        )
    })
}

/// How full something is, as a bar that fills.
pub fn meter(id: impl Into<ElementId>, part: f32, tone: Hsla, c: &Colors, window: &mut Window, cx: &mut App) -> Div {
    let at = motion::arrive(id, 0., part.clamp(0., 1.), Feel(0.7, 1.), window, cx).clamp(0., 1.);
    div().w_full().h(px(6.)).rounded_full().bg(c.lift).child(div().h_full().w(relative(at)).min_w(px(6.)).rounded_full().bg(tone))
}

/// `STAY` is for one that carries something over from the last, which is all the movement it needs.
pub const STAY: f32 = 2.;

/// A page that has just been turned to. It comes from the side it was on.
pub fn arrive<E: IntoElement + Styled + 'static>(id: impl Into<ElementId>, way: f32, element: E) -> AnimationElement<E> {
    let ms = if motion::calm() || way == STAY { 1 } else { 320 };
    element.with_animation(id, Animation::new(Duration::from_millis(ms)), move |el, t| {
        let t = ease_out(t);
        let gone = px((1. - t) * if way == 0. { 10. } else { 26. });
        // Quicker to show than to stop, so nothing is read through.
        if way == STAY {
            return el;
        }
        let el = el.opacity((t * 1.4).min(1.));
        if way == 0. { el.top(gone) } else { el.left(gone * way) }
    })
}

pub fn spinner(size: f32, color: Hsla) -> impl IntoElement {
    icon(i!("loader-circle"), size, color).when(!motion::calm(), |i| i.with_timed_transformation(TimedTransformation::rotation(Duration::from_millis(850), Transformation::default()).with_max_fps(60.)))
}

/// Words that are being worked on: a light that passes through them. It is read off the clock, so
/// every label on the page is lit from the same moment however long ago each was drawn.
pub fn shimmer(id: impl Into<ElementId>, text: impl Into<SharedString>, color: Hsla) -> impl IntoElement {
    div().id(id).truncate().text_color(color).child(motion::lit(StyledText::new(text)))
}

/// A dot that is alive: a ring leaves it, over and over.
pub fn beat(id: impl Into<ElementId>, size: f32, color: Hsla) -> impl IntoElement {
    div()
        .id(id)
        .relative()
        .flex_shrink_0()
        .size(px(size))
        .child(div().absolute().inset_0().rounded_full().bg(color))
        .when(!motion::calm(), |d| d.child(motion::pulse(size, size, size * 2.6, 0.5, 1_700, color)))
}

/// What says a round mark is at work: a still ring about it, and a soft light that leaves it and
/// fades. Nothing turns, so the mark in the middle can be read. Calm motion keeps the ring.
/// It goes under the mark's own disc, and `grown` is how much of its size the mark has.
pub fn at_work(size: f32, grown: f32, color: Hsla) -> Div {
    let inset = size * (1. - grown) / 2.;
    div()
        .absolute()
        .inset_0()
        .when(!motion::calm(), |d| {
            d.child(motion::pulse(size, size * grown, size * (grown + 0.52), 0.32, 2_200, color))
        })
        .child(div().absolute().inset(px(inset)).rounded_full().border(px(1.5)).border_color(color.opacity(0.6)))
}

/// What is behind it, out of focus: sharp at its top and more and more blurred down to `fade`, or
/// sharp at its bottom and more and more blurred up to it where `fade` is below nothing. Said
/// in the one way GPUI has a word for, which our renderer reads (`vendor/gpui_renderer_wgpu`).
pub fn frost(radius: f32, fade: f32) -> impl IntoElement + Styled {
    canvas(|_, _, _| {}, move |bounds, _, window, cx| {
        if !crate::prefs::get(cx).blur {
            return;
        }
        window.paint_inset_shadows(bounds, Corners::default(), &[BoxShadow::new(px(0.), px(fade), black()).blur_radius(px(-radius)).inset()]);
    })
}

/// The page behind something that has taken it over, going out of focus as `veil` comes down.
pub fn haze(veil: f32) -> impl IntoElement {
    div().absolute().inset_0().when(veil > 0.05, |d| d.child(frost(14. * veil.min(1.), 1.).absolute().inset_0()))
}

/// A box to pick something by.
pub fn tick(id: impl Into<ElementId>, on: bool, c: &Colors) -> Stateful<Div> {
    div()
        .id(id)
        .flex()
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .size(px(16.))
        .rounded(px(4.))
        .border_1()
        .border_color(if on { c.primary } else { c.input })
        .cursor_pointer()
        .when(on, |d| d.bg(c.primary).child(icon(i!("check"), 12., c.primary_fg)))
}

/// What the pointer carries in a drag. It is drawn on its own, outside the window's tree, so it
/// inherits nothing: with no font named it asks for the system's, and a browser has none to give.
pub fn carried(c: &Colors) -> Div {
    row().font(theme::face()).line_height(px(20.)).text_color(c.foreground).bg(c.popover).shadow(shadow_float(c))
}

/// A dialog's first line: a mark for what it is about, and its name.
pub fn heading(glyph: Glyph, tone: Hsla, title: impl Into<SharedString>, c: &Colors) -> Div {
    row()
        .gap(px(10.))
        .child(row().justify_center().flex_shrink_0().size(px(32.)).rounded(px(10.)).bg(tone.opacity(0.12)).child(icon(glyph, 16., tone)))
        .child(div().flex_1().min_w_0().text_size(px(16.)).line_height(px(22.)).font_weight(FontWeight::SEMIBOLD).text_color(c.foreground).child(title.into()))
}

// ---- controls ----

#[derive(Clone, Copy, PartialEq)]
pub enum Look {
    Primary,
    Secondary,
    Outline,
    Ghost,
    Danger,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Dim {
    /// 24px, the composer's keys.
    Xs,
    /// 28px.
    Sm,
    /// 32px.
    Md,
}

type Click = Box<dyn Fn(&ClickEvent, &mut Window, &mut App)>;

#[derive(IntoElement)]
pub struct Button {
    id: ElementId,
    label: Option<SharedString>,
    glyph: Option<Glyph>,
    trailing: Option<Glyph>,
    look: Look,
    dim: Dim,
    tint: Option<Hsla>,
    tip: Option<SharedString>,
    disabled: bool,
    busy: bool,
    alive: bool,
    click: Option<Click>,
    menu: Option<(From, float::Build)>,
    content: Option<AnyElement>,
    style: StyleRefinement,
    interactivity: Interactivity,
}

pub fn button(id: impl Into<ElementId>, label: impl Into<SharedString>) -> Button {
    Button::new(id).label(label)
}

/// A square key with a mark on it. What it does is its tooltip and its name.
pub fn key(id: impl Into<ElementId>, glyph: Glyph, tip: impl Into<SharedString>) -> Button {
    Button::new(id).glyph(glyph).tip(tip).look(Look::Ghost)
}

impl Button {
    pub fn new(id: impl Into<ElementId>) -> Self {
        let id = id.into();
        let mut interactivity = Interactivity::default();
        interactivity.element_id = Some(id.clone());
        Self {
            id,
            label: None,
            glyph: None,
            trailing: None,
            look: Look::Secondary,
            dim: Dim::Sm,
            tint: None,
            tip: None,
            disabled: false,
            busy: false,
            alive: false,
            click: None,
            menu: None,
            content: None,
            style: StyleRefinement::default(),
            interactivity,
        }
    }
    pub fn label(mut self, label: impl Into<SharedString>) -> Self {
        self.label = Some(label.into());
        self
    }
    pub fn glyph(mut self, glyph: Glyph) -> Self {
        self.glyph = Some(glyph);
        self
    }
    pub fn trailing(mut self, glyph: Glyph) -> Self {
        self.trailing = Some(glyph);
        self
    }
    /// A face of its own instead of a mark and a label.
    pub fn content(mut self, content: impl IntoElement) -> Self {
        self.content = Some(content.into_any_element());
        self
    }
    pub fn look(mut self, look: Look) -> Self {
        self.look = look;
        self
    }
    pub fn dim(mut self, dim: Dim) -> Self {
        self.dim = dim;
        self
    }
    pub fn tint(mut self, tint: Hsla) -> Self {
        self.tint = Some(tint);
        self
    }
    pub fn tip(mut self, tip: impl Into<SharedString>) -> Self {
        self.tip = Some(tip.into());
        self
    }
    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }
    /// Its mark plays its gesture when the pointer comes.
    pub fn alive(mut self) -> Self {
        self.alive = true;
        self
    }
    pub fn busy(mut self, busy: bool) -> Self {
        self.busy = busy;
        self
    }
    pub fn on_click(mut self, f: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static) -> Self {
        self.click = Some(Box::new(f));
        self
    }
    /// Pressing it turns it into this menu.
    pub fn menu(self, build: impl Fn(Menu, &mut Window, &mut App) -> Menu + 'static) -> Self {
        self.menu_from(From::TopLeft, build)
    }
    pub fn menu_from(mut self, corner: From, build: impl Fn(Menu, &mut Window, &mut App) -> Menu + 'static) -> Self {
        self.menu = Some((corner, std::rc::Rc::new(build)));
        self
    }
}

impl Styled for Button {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}
impl InteractiveElement for Button {
    fn interactivity(&mut self) -> &mut Interactivity {
        &mut self.interactivity
    }
}

impl RenderOnce for Button {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = colors(cx);
        let (rest, fg, over) = match self.look {
            Look::Primary => (c.primary, c.primary_fg, mix(c.primary, 86., c.background)),
            Look::Secondary => (c.lift, c.foreground, c.foreground.opacity(0.12)),
            Look::Outline => (c.well, c.foreground, c.lift),
            Look::Ghost => (c.foreground.opacity(0.), c.muted_fg, c.foreground.opacity(0.08)),
            Look::Danger => (c.destructive.opacity(0.1), c.destructive, c.destructive.opacity(0.2)),
        };
        let fg = self.tint.unwrap_or(fg);
        let (h, pad, text, mark, round) = match self.dim {
            Dim::Xs => (24., 9., 12., 14., 12.),
            Dim::Sm => (28., 11., 13., 15., 14.),
            Dim::Md => (32., 13., 14., 16., 16.),
        };
        let square = self.label.is_none() && self.content.is_none();
        // One mark is the whole face, whichever side it was asked for on.
        let glyph = self.glyph.or(self.trailing.filter(|_| square));
        let trailing = self.trailing.filter(|_| !square);
        let live = !self.disabled && !self.busy;
        let hot = window.use_keyed_state((self.id.clone(), "hot"), cx, |_, _| false);
        let place = self.menu.as_ref().map(|_| window.use_keyed_state((self.id.clone(), "place"), cx, |_, _| std::rc::Rc::new(std::cell::Cell::new(Bounds::<Pixels>::default()))).read(cx).clone());
        let held = place.as_ref().is_some_and(|p| float::holds(p.get()));
        let lit = live && (*hot.read(cx) || held);
        let warm = motion::follow((self.id.clone(), "warm"), if lit { 1. } else { 0. }, QUICK, window, cx).clamp(0., 1.);
        let bg = blend(rest, over, warm);
        // A quiet key's mark wakes up with it.
        let fg = if self.look == Look::Ghost && self.tint.is_none() { blend(fg, c.foreground, warm) } else { fg };
        let marked = glyph.filter(|_| !self.busy).map(|g| {
            let id = (self.id.clone(), "mark");
            if self.alive { crate::alive::icon(id, g, mark, fg, lit, window, cx) } else { motion::turning(id, g, mark, fg, window, cx).into_any_element() }
        });
        let name = self.label.clone().or_else(|| self.tip.clone());
        // A finger has no pointer to rest, and what it pressed is under it anyway.
        let tip = self.tip.clone().filter(|_| !held && !narrow());
        let mut el = div().id(self.id);
        // Carries the element's base style with it, so the layout is said after.
        *el.interactivity() = self.interactivity;
        let mut el = el
            .relative()
            .role(Role::Button)
            .when_some(name, |d, name| d.aria_label(name))
            .flex()
            .flex_row()
            .items_center()
            .justify_center()
            .flex_shrink_0()
            .gap(px(6.))
            .h(px(h))
            .when(square, |d| d.w(px(h)))
            .when(!square, |d| d.px(px(pad)))
            .rounded(px(round))
            .bg(bg)
            .text_color(fg)
            .text_size(px(text))
            .font_weight(FontWeight::MEDIUM)
            .when(self.look == Look::Outline, |d| d.border_1().border_color(c.rim))
            .when(live, |d| {
                d.cursor_pointer().active(|s| s.opacity(0.75)).on_hover(move |on, _, cx| {
                    hot.update(cx, |hot, cx| {
                        *hot = *on;
                        cx.notify();
                    })
                })
            })
            .when(self.disabled, |d| d.opacity(0.45))
            .when(self.busy, |d| d.child(spinner(mark, fg)))
            .children(marked)
            .children(self.content)
            .when_some(self.label, |d, l| d.child(div().truncate().child(l)))
            .when_some(trailing, |d, g| d.child(icon(g, mark - 1., fg)))
            .when_some(tip, |d, text| d.tooltip(tip_of(text)))
            .when_some(self.click.filter(|_| live), |d, f| {
                d.on_click(move |event, window, cx| {
                    cx.stop_propagation();
                    f(event, window, cx)
                })
            })
            .when_some(self.menu.zip(place).filter(|_| live), |d, ((corner, build), place)| {
                let seen = place.clone();
                d.child(canvas(move |bounds, _, _| seen.set(bounds), |_, _, _, _| {}).absolute().inset_0()).on_click(move |_, window, cx| {
                    cx.stop_propagation();
                    float::menu(place.get(), corner, round, build.clone(), window, cx)
                })
            });
        el.style().refine(&self.style);
        el
    }
}

/// Part of the way from one colour to another, for a control that is changing. In the page's own
/// numbers, so it costs nothing to do on every frame.
pub fn blend(a: Hsla, b: Hsla, t: f32) -> Hsla {
    if t <= 0.001 {
        return a;
    }
    if t >= 0.999 {
        return b;
    }
    // Nothing has no hue of its own to come from.
    let a = if a.a < 0.001 { b.opacity(0.) } else { a };
    let b = if b.a < 0.001 { a.opacity(0.) } else { b };
    let (x, y) = (Rgba::from(a), Rgba::from(b));
    let at = |p: f32, q: f32| p + (q - p) * t;
    Rgba { r: at(x.r, y.r), g: at(x.g, y.g), b: at(x.b, y.b), a: at(x.a, y.a) }.into()
}

struct Tip(SharedString);
impl Render for Tip {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let bg = if c.dark { mix(c.popover, 88., c.foreground) } else { c.foreground };
        let fg = if c.dark { c.foreground } else { c.background };
        let ms = if motion::calm() { 1 } else { 150 };
        // Above everything but what it is about. It is small, so it comes a small way.
        div().pt(px(6.)).pl(px(2.)).child(
            div().relative().max_w(px(300.)).px(px(9.)).py(px(5.)).rounded(px(9.)).bg(bg).text_color(fg).font(theme::face()).text_size(px(12.)).line_height(px(16.)).shadow(shadow_float(&c)).child(self.0.clone())
                .with_animation("tip", Animation::new(Duration::from_millis(ms)), |el, t| {
                    let t = ease_out(t);
                    el.opacity(t).top(px((1. - t) * 4.))
                }),
        )
    }
}

/// What `.tooltip` takes to say these words.
pub fn tip_of(text: impl Into<SharedString>) -> impl Fn(&mut Window, &mut App) -> AnyView + 'static {
    let text = text.into();
    move |_, cx| cx.new(|_| Tip(text.clone())).into()
}

type Choose = std::rc::Rc<dyn Fn(usize, &mut Window, &mut App)>;

/// A few choices in a track, the thumb travelling to the one that is on.
#[derive(IntoElement)]
pub struct Segmented {
    id: ElementId,
    labels: Vec<SharedString>,
    on: usize,
    choose: Choose,
    fill: bool,
    /// The setting it belongs to. It then takes the keyboard, and all the room its line has left.
    name: Option<SharedString>,
}

pub fn segmented(id: impl Into<ElementId>, labels: impl IntoIterator<Item = impl Into<SharedString>>, on: usize, choose: impl Fn(usize, &mut Window, &mut App) + 'static) -> Segmented {
    Segmented { id: id.into(), labels: labels.into_iter().map(Into::into).collect(), on, choose: std::rc::Rc::new(choose), fill: false, name: None }
}

impl Segmented {
    /// As wide as it is given, its choices sharing it equally.
    pub fn fill(mut self) -> Self {
        self.fill = true;
        self
    }
}

impl RenderOnce for Segmented {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = colors(cx);
        let glider = window.use_keyed_state((self.id.clone(), "thumb"), cx, |_, _| Glider::default()).read(cx).clone();
        let fill = self.fill;
        let set = self.name.is_some();
        // On a phone a setting's choices are for a finger.
        let tall = if set && narrow() { px(34.) } else { theme::fit(24., 26.) };
        let thumb = Ground::new(if c.dark { mix(c.popover, 86., c.foreground) } else { gpui_kit::white() }, if set && narrow() { 17. } else { 13. }).shadow(shadow_edge());
        let focus = set.then(|| window.use_keyed_state((self.id.clone(), "focus"), cx, |_, cx| cx.focus_handle()).read(cx).clone());
        let (on, last, by_key) = (self.on, self.labels.len().saturating_sub(1), self.choose.clone());
        row()
            .id(self.id)
            .role(Role::RadioGroup)
            .relative()
            .flex_shrink_0()
            .when(fill || set, |d| d.w_full())
            .when_some(self.name, |d, name| d.aria_label(name))
            .when_some(focus, |d, focus| {
                d.track_focus(&focus.tab_stop(true)).focus_visible(move |s| s.shadow(ring(&c))).on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default()).on_key_down(move |event, window, cx| {
                    let to = match event.keystroke.key.as_str() {
                        "left" | "up" => on.min(last + 1).checked_sub(1).unwrap_or(last),
                        "right" | "down" => if on >= last { 0 } else { on + 1 },
                        "home" => 0,
                        "end" => last,
                        _ => return,
                    };
                    cx.stop_propagation();
                    by_key(to, window, cx)
                })
            })
            .p(px(3.))
            .rounded_full()
            .bg(c.lift)
            .child(glider.ground(thumb))
            .children(self.labels.into_iter().enumerate().map(|(n, label)| {
                let choose = self.choose.clone();
                let on = n == self.on;
                row()
                    .id(n)
                    .role(Role::RadioButton)
                    .aria_label(label.clone())
                    .aria_selected(on)
                    .relative()
                    .justify_center()
                    .when(fill, |d| d.flex_1())
                    .when(set, |d| d.flex_grow_1().min_w_0())
                    .h(tall)
                    .px(px(if fill { 4. } else if set && narrow() { 6. } else { 10. }))
                    .cursor_pointer()
                    .text_size(px(12.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(if on { c.foreground } else { c.muted_fg })
                    .hover(move |s| s.text_color(c.foreground))
                    .when(on, |d| d.child(glider.mark(n)))
                    .child(div().truncate().child(label))
                    .on_click(move |_, window, cx| {
                        cx.stop_propagation();
                        choose(n, window, cx)
                    })
            }))
    }
}

/// The face of a switch. Its thumb stretches towards the side it is going to.
pub fn knob(id: impl Into<ElementId>, on: bool, window: &mut Window, cx: &mut App) -> Div {
    let c = colors(cx);
    let id: ElementId = id.into();
    let to = if on { 1. } else { 0. };
    let left = motion::follow((id.clone(), "left"), to, if on { TRAIL } else { GLIDE }, window, cx);
    let right = motion::follow((id, "right"), to, if on { GLIDE } else { TRAIL }, window, cx);
    let t = ((left + right) / 2.).clamp(0., 1.);
    let (from, till) = (2. + left * 13., 17. + right * 13.);
    div().relative().flex_shrink_0().w(px(32.)).h(px(19.)).rounded_full().bg(blend(c.foreground.opacity(0.16), c.tint, t)).child(
        div().absolute().top(px(2.)).left(px(from)).w(px((till - from).max(11.))).h(px(15.)).rounded_full().bg(if c.dark { blend(c.foreground, c.primary_fg, t) } else { gpui_kit::white() }).shadow(shadow_edge()),
    )
}

type Turn = std::rc::Rc<dyn Fn(&bool, &mut Window, &mut App)>;

#[derive(IntoElement)]
pub struct Switch {
    id: ElementId,
    on: bool,
    disabled: bool,
    name: Option<SharedString>,
    turn: Option<Turn>,
}

impl Switch {
    pub fn new(id: impl Into<ElementId>) -> Self {
        Self { id: id.into(), on: false, disabled: false, name: None, turn: None }
    }
    pub fn checked(mut self, on: bool) -> Self {
        self.on = on;
        self
    }
    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }
    pub fn on_click(mut self, f: impl Fn(&bool, &mut Window, &mut App) + 'static) -> Self {
        self.turn = Some(std::rc::Rc::new(f));
        self
    }
}

impl RenderOnce for Switch {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let on = self.on;
        let focus = window.use_keyed_state((self.id.clone(), "focus"), cx, |_, cx| cx.focus_handle()).read(cx).clone();
        let ring = ring(&colors(cx));
        let face = knob((self.id.clone(), "knob"), on, window, cx);
        let turn = self.turn.filter(|_| !self.disabled);
        let (by_key, by_hand) = (turn.clone(), turn);
        div()
            .id(self.id)
            .role(Role::Switch)
            .aria_toggled(if on { Toggled::True } else { Toggled::False })
            .when_some(self.name, |d, name| d.aria_label(name))
            .rounded_full()
            .when(self.disabled, |d| d.opacity(0.45))
            .when(!self.disabled, |d| d.cursor_pointer().track_focus(&focus.tab_stop(true)).focus_visible(move |s| s.shadow(ring)))
            .child(face)
            .when_some(by_key, |d, turn| {
                d.on_key_down(move |event, window, cx| {
                    if matches!(event.keystroke.key.as_str(), "space" | "enter") {
                        cx.stop_propagation();
                        turn(&!on, window, cx)
                    }
                })
            })
            .when_some(by_hand, |d, turn| {
                d.on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default()).on_click(move |event, window, cx| {
                    // The keys above have already answered for a press that came from them.
                    if matches!(event, ClickEvent::Keyboard(_)) {
                        return;
                    }
                    cx.stop_propagation();
                    turn(&!on, window, cx)
                })
            })
    }
}

/// A line to write in. The frame is this app's; the writing is Kit's.
#[derive(IntoElement)]
pub struct Input {
    state: Entity<InputState>,
    framed: bool,
    cleanable: bool,
    masked: bool,
    style: StyleRefinement,
}

impl Input {
    pub fn new(state: &Entity<InputState>) -> Self {
        Self { state: state.clone(), framed: true, cleanable: false, masked: false, style: StyleRefinement::default() }
    }
    pub fn appearance(mut self, framed: bool) -> Self {
        self.framed = framed;
        self
    }
    pub fn cleanable(mut self, on: bool) -> Self {
        self.cleanable = on;
        self
    }
    pub fn mask_toggle(mut self) -> Self {
        self.masked = true;
        self
    }
}

impl Styled for Input {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}

impl RenderOnce for Input {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let focus = self.state.focus_handle(cx);
        edited(focus, self.drawn(window, cx))
    }
}

/// A text box with this app's own menu on it, instead of the one that comes with it.
pub fn edited(focus: FocusHandle, field: impl IntoElement) -> Div {
    let build: float::Build = std::rc::Rc::new(float::edits(focus));
    div().w_full().min_w_0().capture_any_mouse_down(move |event, window, cx| {
        if event.button == MouseButton::Right {
            cx.stop_propagation();
            float::menu_at(event.position, build.clone(), window, cx);
        }
    }).child(field)
}

impl Input {
    fn drawn(self, window: &mut Window, cx: &mut App) -> AnyElement {
        let mut line = input::Input::new(&self.state).appearance(false).cleanable(self.cleanable).when(self.masked, |i| i.mask_toggle());
        line.style().refine(&self.style);
        if !self.framed {
            // Whatever it stands in has made the room already.
            return line.px_0().into_any_element();
        }
        let c = colors(cx);
        let focused = self.state.focus_handle(cx).is_focused(window);
        let t = motion::follow(("field", self.state.entity_id()), if focused { 1. } else { 0. }, QUICK, window, cx).clamp(0., 1.);
        div()
            .w_full()
            .rounded(px(16.))
            .border_1()
            .border_color(blend(c.rim, c.ring, t))
            .bg(c.well)
            .when(t > 0.01, |d| d.shadow(vec![BoxShadow::new(px(0.), px(0.), c.ring.opacity(0.3 * t)).spread_radius(px(3. * t))]))
            .child(line)
            .into_any_element()
    }
}

pub fn image_of(kind: &str, bytes: Vec<u8>) -> Option<std::sync::Arc<Image>> {
    let kind = kind.split(';').next().unwrap_or_default().trim();
    // By what it is before what it is said to be: icons are served as anything.
    let format = match bytes.get(..4)? {
        [0x89, b'P', b'N', b'G'] => ImageFormat::Png,
        [0xff, 0xd8, 0xff, _] => ImageFormat::Jpeg,
        [b'G', b'I', b'F', b'8'] => ImageFormat::Gif,
        [b'R', b'I', b'F', b'F'] => ImageFormat::Webp,
        [0, 0, 1, 0] => ImageFormat::Ico,
        _ if bytes.windows(4).take(2_000).any(|w| w == b"<svg") => ImageFormat::Svg,
        _ => ImageFormat::from_mime_type(kind)?,
    };
    Some(std::sync::Arc::new(Image::from_bytes(format, bytes)))
}

/// A picture as something to draw, no longer than `most` on its longer side. In a page the browser
/// decodes it, away from the thread that draws.
async fn drawn(kind: &str, bytes: Vec<u8>, most: u32) -> Option<ImageSource> {
    #[cfg(target_family = "wasm")]
    {
        // One that moves or has no size of its own is left to GPUI.
        let still = bytes.starts_with(&[0x89, b'P', b'N', b'G']) || bytes.starts_with(&[0xff, 0xd8, 0xff]) || (bytes.starts_with(b"RIFF") && !bytes.windows(4).take(64).any(|w| w == b"ANIM"));
        if still && let Some((width, height, pixels)) = crate::web::decode_within(&bytes, most).await {
            return image::RgbaImage::from_raw(width, height, pixels).and_then(crate::browser::drawable).map(ImageSource::Render);
        }
    }
    let _ = most;
    image_of(kind, bytes).map(ImageSource::Image)
}

/// A file the harness keeps, as a picture: nothing while it is fetched, then the picture or the
/// word that it cannot be had. `most` is how many of the screen's pixels it is ever drawn over.
pub fn kept_image(id: &str, most: u32, cx: &App) -> Option<Option<ImageSource>> {
    type Kept = std::collections::HashMap<(String, u32), Option<Option<ImageSource>>>;
    thread_local! {
        static KEPT: std::cell::RefCell<Kept> = Default::default();
    }
    let key = (id.to_string(), most);
    if let Some(held) = KEPT.with_borrow(|h| h.get(&key).cloned()) {
        return held;
    }
    let server = crate::store::store(cx).read(cx).server().cloned()?;
    KEPT.with_borrow_mut(|h| h.insert(key.clone(), None));
    cx.spawn(async move |cx| {
        let image = match crate::net::attachment(&server, &key.0).await {
            Some((kind, bytes)) => drawn(&kind, bytes, most).await,
            None => None,
        };
        KEPT.with_borrow_mut(|h| h.insert(key, Some(image)));
        cx.update(|cx| cx.refresh_windows());
    })
    .detach();
    None
}

/// A picture in the conversation, and one that is looked at by itself.
pub const INLINE: u32 = 1_024;
pub const WHOLE: u32 = 2_600;

/// The same, filling a square.
pub fn attached(id: &str, size: f32, cx: &App) -> AnyElement {
    let c = colors(cx);
    match kept_image(id, INLINE, cx) {
        Some(Some(image)) => img(image).size(px(size)).object_fit(ObjectFit::Cover).into_any_element(),
        other => div().size(px(size)).flex().items_center().justify_center().bg(c.muted).child(icon(if other.is_some() { i!("image-off") } else { i!("image") }, 16., c.muted_fg)).into_any_element(),
    }
}

pub fn bytes(n: u64) -> String {
    match n {
        0..1_024 => format!("{n} B"),
        1_024..1_048_576 => format!("{:.0} KB", n as f64 / 1_024.),
        _ => format!("{:.1} MB", n as f64 / 1_048_576.),
    }
}

/// A round picture from an address, or what stands in for it while it is fetched and if it cannot be.
/// `disc` puts white under it: a provider's logo is usually plain black.
pub fn picture(url: &str, size: f32, disc: bool, cx: &App, instead: impl FnOnce() -> AnyElement) -> AnyElement {
    thread_local! {
        static HELD: std::cell::RefCell<std::collections::HashMap<String, Option<std::sync::Arc<Image>>>> = Default::default();
    }
    fn inline(url: &str) -> Option<std::sync::Arc<Image>> {
        use base64::Engine as _;
        let (head, body) = url.strip_prefix("data:")?.split_once(',')?;
        let bytes = if head.ends_with("base64") { base64::engine::general_purpose::STANDARD.decode(body.trim()).ok()? } else { crate::net::unescaped(body).into_bytes() };
        image_of(head, bytes)
    }
    let url = url.trim();
    if url.is_empty() {
        return instead();
    }
    let held = HELD.with(|h| h.borrow().get(url).cloned());
    let image = held.unwrap_or_else(|| {
        let image = inline(url);
        HELD.with(|h| h.borrow_mut().insert(url.into(), image.clone()));
        if url.starts_with("http") {
            let url = url.to_string();
            cx.spawn(async move |cx| {
                let direct = crate::net::picture(url.clone()).await.and_then(|(kind, bytes)| image_of(&kind, bytes));
                let image = match direct {
                    Some(image) => image,
                    // A page may not read a picture from a site that does not allow it. The server may.
                    None => {
                        let path = format!("/api/image?url={}", crate::net::encode(&url));
                        let asked = cx.update(|cx| crate::store::store(cx).update(cx, |s, cx| s.call("GET", &path, None, cx)));
                        let Some(image) = asked.await.ok().and_then(|v| inline(v["image"].as_str()?)) else { return };
                        image
                    }
                };
                HELD.with(|h| h.borrow_mut().insert(url, Some(image)));
                cx.update(|cx| cx.refresh_windows());
            })
            .detach();
        }
        image
    });
    let Some(image) = image else { return instead() };
    let c = colors(cx);
    div()
        .flex_shrink_0()
        .size(px(size))
        .rounded_full()
        .overflow_hidden()
        .bg(if disc { hsla(0., 0., 1., 1.) } else { c.muted })
        .child(img(image).size_full().rounded_full().object_fit(ObjectFit::Contain))
        .into_any_element()
}

/// An agent's own mark. The row carries it as an image, or as "app" for the harness's.
pub fn agent_mark(icon_data: &str, size: f32, color: Hsla) -> AnyElement {
    use base64::Engine as _;
    thread_local! {
        static MARKS: std::cell::RefCell<std::collections::HashMap<u64, Option<std::sync::Arc<Image>>>> = Default::default();
    }
    if icon_data == "app" {
        return icon(i!("daedalus"), size, color).into_any_element();
    }
    let key = {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut h = DefaultHasher::new();
        icon_data.hash(&mut h);
        h.finish()
    };
    let image = MARKS.with(|marks| {
        marks
            .borrow_mut()
            .entry(key)
            .or_insert_with(|| {
                let (head, body) = icon_data.strip_prefix("data:")?.split_once(";base64,")?;
                let format = ImageFormat::from_mime_type(head)?;
                Some(std::sync::Arc::new(Image::from_bytes(format, base64::engine::general_purpose::STANDARD.decode(body).ok()?)))
            })
            .clone()
    });
    match image {
        Some(image) => div().flex_shrink_0().size(px(size)).rounded(px(size * 0.24)).overflow_hidden().child(img(image).size_full()).into_any_element(),
        None => icon(i!("bot"), size, color).into_any_element(),
    }
}

pub fn badge(text: impl Into<SharedString>, bg: Hsla, fg: Hsla) -> Div {
    row()
        .justify_center()
        .flex_shrink_0()
        .h(px(20.))
        .min_w(px(20.))
        .px(px(8.))
        .rounded_full()
        .bg(bg)
        .text_color(fg)
        .text_size(px(12.))
        .font_weight(FontWeight::MEDIUM)
        .child(text.into())
}

pub fn chip(text: impl Into<SharedString>, c: &Colors) -> Div {
    row().gap(px(4.)).h(px(20.)).px(px(6.)).rounded(px(6.)).bg(c.lift).text_color(c.muted_fg).font_family(MONO).text_size(px(12.)).child(text.into())
}

pub fn kbd(text: impl Into<SharedString>, c: &Colors) -> Div {
    row()
        .justify_center()
        .h(px(18.))
        .min_w(px(18.))
        .px(px(4.))
        .rounded(px(5.))
        .bg(c.lift)
        .text_color(c.muted_fg)
        .text_size(px(11.))
        .font_weight(FontWeight::MEDIUM)
        .child(text.into())
}

/// A browser page finds out at run time what a desktop build knows when it is compiled.
pub static ON_MAC: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// `cmd-shift-k` as this machine writes it.
pub fn chord(keys: &str) -> String {
    let mac = ON_MAC.load(std::sync::atomic::Ordering::Relaxed);
    // The last key may be the dash itself.
    let (keys, dash) = match keys.strip_suffix("--") {
        Some(rest) => (rest, true),
        None => (keys, false),
    };
    keys.split('-')
        .chain(dash.then_some("\u{2013}"))
        .map(|part| match part {
            "secondary" | "cmd" if mac => "\u{2318}".to_string(),
            "secondary" | "cmd" | "ctrl" => "Ctrl".into(),
            "shift" => if mac { "\u{21e7}".into() } else { "Shift".into() },
            "alt" => if mac { "\u{2325}".into() } else { "Alt".into() },
            // The app's face has no arrow for it.
            "enter" => "Enter".into(),
            "delete" => "Del".into(),
            "space" => "Space".into(),
            "escape" => "Esc".into(),
            "left" => "\u{2190}".into(),
            "right" => "\u{2192}".into(),
            "up" => "\u{2191}".into(),
            "down" => "\u{2193}".into(),
            other => other.to_uppercase(),
        })
        .collect::<Vec<_>>()
        .join(if mac { "" } else { " " })
}

/// Whether the window is a phone's width. The shell says so as it draws, before anything in it.
static NARROW: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub fn wraps() -> bool {
    WRAPS.load(std::sync::atomic::Ordering::Relaxed)
}
/// The reader would rather have long lines of code broken than scrolled.
pub fn set_wraps(on: bool) {
    WRAPS.store(on, std::sync::atomic::Ordering::Relaxed);
}
static WRAPS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn narrow() -> bool {
    NARROW.load(std::sync::atomic::Ordering::Relaxed)
}
pub fn set_narrow(on: bool) {
    NARROW.store(on, std::sync::atomic::Ordering::Relaxed);
}

/// How visible a row's keys are before the pointer is on it. A phone has no pointer to bring them out.
pub fn resting() -> f32 {
    if narrow() { 1. } else { 0. }
}

/// A project's own logo, or its initial when it has none or it cannot be had.
pub fn project_mark(name: &str, logo: &str, size: f32, cx: &App) -> AnyElement {
    picture(logo, size, true, cx, || initial(name, size).into_any_element())
}

/// The same, for a project known by its id.
pub fn project_face(id: &str, size: f32, cx: &App) -> AnyElement {
    let shared = crate::store::store(cx);
    let (name, logo) = shared.read(cx).project(id).map(|p| (p.name.clone(), p.logo_url.clone())).unwrap_or_default();
    project_mark(&name, &logo, size, cx)
}

/// A name's first letter on a colour that is the name's own.
pub fn initial(name: &str, size: f32) -> Div {
    let hue = theme::hue_of(name);
    let letter = name.trim().chars().next().map_or("?".to_string(), |c| c.to_uppercase().collect());
    row()
        .justify_center()
        .flex_shrink_0()
        .size(px(size))
        .rounded_full()
        .bg(theme::oklch(0.6, 0.1, hue))
        .text_color(theme::oklch(0.985, 0.01, hue))
        .text_size(px((size * 0.52).max(8.)))
        .line_height(px(size))
        .font_weight(FontWeight::SEMIBOLD)
        .child(letter)
}

fn shade(c: &Colors, a: f32) -> Hsla {
    hsla(0., 0., 0., if c.dark { (a * 2.6).min(0.7) } else { a })
}

/// Lying on the page.
pub fn shadow_card(c: &Colors) -> Vec<BoxShadow> {
    vec![
        BoxShadow::new(px(0.), px(1.), shade(c, 0.05)).blur_radius(px(2.)),
        BoxShadow::new(px(0.), px(8.), shade(c, 0.09)).blur_radius(px(24.)).spread_radius(px(-10.)),
    ]
}

/// Held above it: a close shadow that says where it is, and a wide one that says how high.
pub fn shadow_float(c: &Colors) -> Vec<BoxShadow> {
    vec![
        BoxShadow::new(px(0.), px(1.), shade(c, 0.07)).blur_radius(px(2.)),
        BoxShadow::new(px(0.), px(6.), shade(c, 0.08)).blur_radius(px(14.)).spread_radius(px(-4.)),
        BoxShadow::new(px(0.), px(24.), shade(c, 0.2)).blur_radius(px(52.)).spread_radius(px(-14.)),
    ]
}

/// The edge of something small.
pub fn shadow_edge() -> Vec<BoxShadow> {
    vec![BoxShadow::new(px(0.), px(1.), hsla(0., 0., 0., 0.09)).blur_radius(px(2.))]
}

/// What is round a control the keyboard is on.
pub fn ring(c: &Colors) -> Vec<BoxShadow> {
    vec![BoxShadow::new(px(0.), px(0.), c.tint.opacity(0.3)).spread_radius(px(3.))]
}

pub fn divider(c: &Colors) -> Div {
    div().h(px(1.)).w_full().flex_shrink_0().bg(c.border)
}

// ---- page furniture ----

/// A page's column: its head and its body, scrolling as one.
pub fn page(id: impl Into<ElementId>, glyph: Glyph, title: impl Into<SharedString>, lead: impl Into<SharedString>, c: &Colors, body: impl IntoElement) -> impl IntoElement {
    leaf(id, col().w_full().child(Head::new(title).glyph(glyph).lead(lead).draw(c)).child(body))
}

/// The same column, for a page that draws its own head.
pub fn leaf(id: impl Into<ElementId>, body: impl IntoElement) -> impl IntoElement {
    Leaf { id: id.into(), body: body.into_any_element() }
}

/// The air over a page goes away with it, so what passes its top edge fades into its ground there
/// and is not cut flat under the tabs.
#[derive(IntoElement)]
struct Leaf {
    id: ElementId,
    body: AnyElement,
}

impl RenderOnce for Leaf {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let handle = window.use_keyed_state((self.id.clone(), "at"), cx, |_, _| ScrollHandle::new()).read(cx).clone();
        let (ground, at) = (colors(cx).background, handle.clone());
        let cover = crate::panel::cover(window.current_view(), cx);
        // Read as it is painted: where the page is has been settled by then.
        let fade = canvas(|_, _, _| {}, move |bounds, _, window, _| {
            let deep = (-at.offset().y).clamp(Pixels::ZERO, px(20.));
            // Under a strip of tabs it goes out of focus instead.
            if deep > Pixels::ZERO && cover == Pixels::ZERO {
                let edge = Bounds::new(bounds.origin, size(bounds.size.width, deep));
                window.paint_quad(fill(edge, linear_gradient(180., linear_color_stop(ground, 0.), linear_color_stop(ground.opacity(0.), 1.))));
            }
        });
        div().relative().size_full().child(column(self.id, cover, self.body).track_scroll(&handle)).child(fade.absolute().inset_0())
    }
}

fn column(id: ElementId, cover: Pixels, body: AnyElement) -> Stateful<Div> {
    div().id(id).size_full().overflow_y_scroll().child(div().mx_auto().w_full().max_w(px(1000.)).px(px(if narrow() { 16. } else { 32. })).pt(px(if narrow() { 16. } else { 28. }) + cover).pb(px(64.)).child(body))
}

/// What a page opens with: its mark on a tile, its name, a line about it, and what can be done there.
pub struct Head {
    glyph: Option<Glyph>,
    title: SharedString,
    lead: SharedString,
    back: Option<Button>,
    actions: Vec<AnyElement>,
    /// Tabs come next, and have a rule of their own.
    open: bool,
}

impl Head {
    pub fn new(title: impl Into<SharedString>) -> Self {
        Self { glyph: None, title: title.into(), lead: SharedString::default(), back: None, actions: Vec::new(), open: false }
    }
    pub fn glyph(mut self, glyph: Glyph) -> Self {
        self.glyph = Some(glyph);
        self
    }
    pub fn lead(mut self, lead: impl Into<SharedString>) -> Self {
        self.lead = lead.into();
        self
    }
    pub fn back(mut self, id: impl Into<ElementId>, f: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static) -> Self {
        self.back = Some(button(id, "Back").look(Look::Ghost).dim(Dim::Md).glyph(i!("arrow-left")).on_click(f));
        self
    }
    pub fn actions(mut self, actions: impl IntoIterator<Item = impl IntoElement>) -> Self {
        self.actions.extend(actions.into_iter().map(IntoElement::into_any_element));
        self
    }
    pub fn open(mut self) -> Self {
        self.open = true;
        self
    }
    pub fn draw(self, c: &Colors) -> Div {
        let slim = narrow();
        let tile = self.glyph.filter(|g| !slim && !g.is_empty()).map(|g| row().justify_center().flex_shrink_0().size(px(40.)).rounded(px(12.)).bg(c.lift).child(icon(g, 20., c.foreground)));
        col()
            .w_full()
            .mb(px(if self.open { 18. } else { 32. }))
            .when(!self.open, |d| d.pb(px(24.)).border_b_1().border_color(c.rim))
            .children(self.back.map(|b| row().ml(px(-8.)).mb(px(12.)).child(b)))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_start()
                    .w_full()
                    .gap(px(16.))
                    // The actions go under the words where a panel is too narrow for both, whatever the window is.
                    .child(
                        div()
                            .flex()
                            .items_start()
                            .flex_grow_1()
                            .flex_shrink_1()
                            .flex_basis(px(280.))
                            .min_w_0()
                            .gap(px(16.))
                            .children(tile)
                            .child(
                                col()
                                    .flex_1()
                                    .min_w_0()
                                    .gap(px(5.))
                                    .child(div().text_size(px(22.)).line_height(px(30.)).font_weight(FontWeight::SEMIBOLD).child(self.title))
                                    .when(!self.lead.is_empty(), |d| d.child(div().max_w(px(600.)).text_size(px(14.)).line_height(px(22.)).text_color(c.muted_fg).child(self.lead))),
                            ),
                    )
                    .when(!self.actions.is_empty(), |d| d.child(row().max_w_full().flex_wrap().gap(px(8.)).children(self.actions))),
            )
    }
}

/// The views of one page, side by side under its head, the line travelling to the one that is open.
pub fn tabs(id: impl Into<ElementId>, items: impl IntoIterator<Item = (Glyph, &'static str)>, on: usize, c: &Colors, window: &mut Window, cx: &mut App, choose: impl Fn(usize, &mut Window, &mut App) + 'static) -> Div {
    let id: ElementId = id.into();
    let glider = window.use_keyed_state((id.clone(), "line"), cx, |_, _| Glider::default()).read(cx).clone();
    let choose = std::rc::Rc::new(choose);
    let c = *c;
    div().w_full().relative().mb(px(28.)).border_b_1().border_color(c.rim).child(glider.ground(Ground::new(c.foreground, 1.))).child(
        row().id(id).role(Role::TabList).w_full().overflow_x_scroll().gap(px(4.)).children(items.into_iter().enumerate().map(|(n, (glyph, label))| {
            let choose = choose.clone();
            let here = n == on;
            let tone = if here { c.foreground } else { c.muted_fg };
            row()
                .id(n)
                .role(Role::Tab)
                .aria_label(label)
                .aria_selected(here)
                .relative()
                .flex_shrink_0()
                .h(px(38.))
                .px(px(12.))
                .gap(px(8.))
                .cursor_pointer()
                .text_size(px(14.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(tone)
                .hover(move |s| s.text_color(c.foreground))
                .child(icon(glyph, 15., tone))
                .child(label)
                .when(here, |d| d.child(div().absolute().left_0().right_0().bottom_0().h(px(2.)).child(glider.mark(n))))
                .on_click(move |_, window, cx| choose(n, window, cx))
        })),
    )
}

/// A few numbers about a page, under its head.
pub fn stats(items: Vec<(&'static str, String)>, c: &Colors) -> Div {
    let wide = !narrow();
    div().flex().flex_wrap().w_full().gap(px(12.)).children(items.into_iter().map(|(label, value)| {
        card(c)
            .map(|d| if wide { d.flex_1() } else { d.flex_grow(1.).flex_basis(relative(0.4)) })
            .min_w_0()
            .px(px(16.))
            .py(px(12.))
            .gap(px(4.))
            .child(div().truncate().text_size(px(14.)).text_color(c.muted_fg).child(label))
            .child(div().text_size(px(22.)).line_height(px(28.)).font_weight(FontWeight::SEMIBOLD).child(value))
    }))
}

/// A word about how something is, with the dot that says it at a glance.
pub fn state(text: impl Into<SharedString>, tone: Hsla) -> Div {
    row().flex_shrink_0().gap(px(6.)).h(px(22.)).px(px(9.)).rounded_full().bg(tone.opacity(0.1)).text_color(tone).text_size(px(12.)).font_weight(FontWeight::MEDIUM).child(div().size(px(6.)).rounded_full().bg(tone)).child(text.into())
}

pub fn section(title: impl Into<SharedString>, _: &Colors) -> Div {
    col().gap(px(12.)).child(
        col()
            .px(px(4.))
            .gap(px(3.))
            .child(div().text_size(px(16.)).line_height(px(22.)).font_weight(FontWeight::MEDIUM).child(title.into())),
    )
}

/// One part of a settings page: what it is about, beside its card where the page has room for both
/// and over it where it has not. The page's own width decides, not the window's.
pub fn block(title: impl Into<SharedString>, hint: impl Into<SharedString>, c: &Colors, body: impl IntoElement) -> Div {
    block_with(title, hint, None, c, body)
}

/// The same, with something to do about the whole of it under its words.
pub fn block_with(title: impl Into<SharedString>, hint: impl Into<SharedString>, action: Option<AnyElement>, c: &Colors, body: impl IntoElement) -> Div {
    let hint: SharedString = hint.into();
    div()
        .flex()
        .flex_wrap()
        .items_start()
        .w_full()
        .gap_x(px(32.))
        .gap_y(px(12.))
        .child(
            col()
                .flex_grow(1.)
                .flex_shrink_1()
                .flex_basis(px(200.))
                .min_w_0()
                .px(px(4.))
                .pt(px(2.))
                .gap(px(4.))
                .child(div().text_size(px(15.)).line_height(px(21.)).font_weight(FontWeight::SEMIBOLD).child(title.into()))
                .when(!hint.is_empty(), |d| d.child(div().max_w(px(520.)).text_size(px(13.)).line_height(px(19.)).text_color(c.muted_fg).child(hint)))
                .children(action.map(|a| row().pt(px(8.)).child(a))),
        )
        .child(div().flex_grow(1_000.).flex_shrink_1().flex_basis(px(520.)).min_w_0().child(body))
}

/// The one frame a page has: a ground of its own and the faintest edge.
pub fn card(c: &Colors) -> Div {
    col().rounded(px(18.)).border_1().border_color(c.rim).bg(c.card).overflow_hidden()
}

/// Rows in one frame, a rule between each.
pub fn rows(c: &Colors, children: Vec<AnyElement>) -> Div {
    let last = children.len().saturating_sub(1);
    let rule = c.rim;
    card(c).children(children.into_iter().enumerate().map(move |(n, child)| div().w_full().when(n < last, |d| d.border_b_1().border_color(rule)).child(child)))
}

/// What stands at the end of a setting.
pub trait Control: IntoElement + Sized {
    /// How wide the words must be left for it to stand beside them. With less it goes under them.
    fn beside(&self) -> f32 {
        200.
    }
    /// What pressing anywhere on the row does.
    fn press(&self) -> Option<(ElementId, bool, Turn)> {
        None
    }
    fn named(self, _: SharedString) -> AnyElement {
        self.into_any_element()
    }
}

impl Control for AnyElement {}
impl Control for Button {}
impl Control for Div {}
impl Control for Empty {}

impl Control for Switch {
    fn press(&self) -> Option<(ElementId, bool, Turn)> {
        self.turn.clone().filter(|_| !self.disabled).map(|turn| (self.id.clone(), self.on, turn))
    }
    fn named(mut self, title: SharedString) -> AnyElement {
        self.name = Some(title);
        self.into_any_element()
    }
}

impl Control for Segmented {
    fn beside(&self) -> f32 {
        300.
    }
    fn named(mut self, title: SharedString) -> AnyElement {
        self.name = Some(title);
        self.into_any_element()
    }
}

/// One setting: what it is, what it does, and its control, which goes under the words before it
/// squeezes them.
pub fn setting(title: impl Into<SharedString>, detail: impl Into<SharedString>, c: &Colors, control: impl Control) -> AnyElement {
    let (title, detail): (SharedString, SharedString) = (title.into(), detail.into());
    let (beside, press, over) = (control.beside(), control.press(), c.hover);
    let line = div()
        .flex()
        .flex_wrap()
        .items_center()
        .w_full()
        .px(px(if narrow() { 12. } else { 16. }))
        .py(theme::fit(10., 14.))
        .gap_x(px(16.))
        .gap_y(px(10.))
        .child(
            col()
                .flex_grow(1_000.)
                .flex_shrink_1()
                .flex_basis(px(beside))
                .min_w_0()
                .gap(px(2.))
                .child(div().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(title.clone()))
                .when(!detail.is_empty(), |d| d.child(div().max_w(px(560.)).text_size(px(13.)).line_height(px(19.)).text_color(c.muted_fg).child(detail))),
        )
        // Beside the words they take what is left over; on a line of its own it has all of it.
        .child(div().flex().justify_end().flex_grow(1.).flex_shrink_1().min_w_0().child(control.named(title)));
    match press {
        Some((id, on, turn)) => line.id((id, "row")).cursor_pointer().hover(move |s| s.bg(over)).on_click(move |_, window, cx| turn(&!on, window, cx)).into_any_element(),
        None => line.into_any_element(),
    }
}

pub fn empty(glyph: Glyph, title: impl Into<SharedString>, detail: impl Into<SharedString>, c: &Colors) -> Div {
    col()
        .w_full()
        .py(px(56.))
        .items_center()
        .gap(px(8.))
        .child(enter("empty-mark", 460, row().relative().justify_center().size(px(48.)).rounded(px(15.)).bg(mix(c.background, 88., c.tint)).child(icon(glyph, 21., c.tint))))
        .child(div().mt(px(4.)).text_size(px(15.)).font_weight(FontWeight::MEDIUM).child(title.into()))
        .child(div().max_w(px(380.)).text_center().text_size(px(13.)).text_color(c.muted_fg).child(detail.into()))
}

pub fn notice(glyph: Glyph, tone: Hsla, title: impl Into<SharedString>, detail: impl Into<SharedString>, c: &Colors) -> Div {
    let detail: SharedString = detail.into();
    row()
        .items_start()
        .w_full()
        .gap(px(10.))
        .px(px(14.))
        .py(px(10.))
        .rounded(px(12.))
        .bg(tone.opacity(0.1))
        .child(div().pt(px(2.)).child(icon(glyph, 16., tone)))
        .child(
            col()
                .flex_1()
                .min_w_0()
                .gap(px(2.))
                .child(div().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(title.into()))
                .when(!detail.is_empty(), |d| d.child(div().text_size(px(13.)).text_color(c.muted_fg).child(detail))),
        )
}

pub fn skeleton(id: impl Into<ElementId>, w: f32, h: f32, c: &Colors) -> impl IntoElement {
    let ground = c.muted;
    div().id(id).w(px(w)).max_w_full().child(motion::round(1_600, move |t| div().w_full().h(px(h)).rounded(px(6.)).bg(ground).opacity(0.5 + 0.5 * (t * std::f32::consts::PI).sin())))
}

pub fn plural(n: usize, one: &str) -> String {
    if n == 1 { format!("1 {one}") } else { format!("{n} {one}s") }
}

pub fn elapsed(ms: i64) -> String {
    let ms = ms.max(0);
    match ms {
        0..1_000 => format!("{ms}ms"),
        1_000..10_000 => format!("{:.1}s", (ms / 100) as f64 / 10.),
        10_000..60_000 => format!("{}s", ms / 1000),
        60_000..3_600_000 => format!("{}m {}s", ms / 60_000, ms % 60_000 / 1000),
        _ => format!("{}h {}m", ms / 3_600_000, ms % 3_600_000 / 60_000),
    }
}

pub fn tokens(n: i64) -> String {
    match n {
        0..1_000 => n.to_string(),
        1_000..100_000 => format!("{:.1}k", n as f64 / 1000.),
        100_000..1_000_000 => format!("{}k", n / 1000),
        1_000_000..1_000_000_000 => format!("{:.1}M", n as f64 / 1e6),
        _ => format!("{:.2}B", n as f64 / 1e9),
    }
}

pub mod time {
    use crate::platform::now_ms;
    use chrono::{DateTime, Datelike, Local, TimeZone};

    fn local(ms: i64) -> DateTime<Local> {
        Local.timestamp_millis_opt(ms).single().unwrap_or_else(Local::now)
    }
    pub fn clock(ms: i64) -> String {
        local(ms).format("%I:%M %p").to_string()
    }
    pub fn short_clock(ms: i64) -> String {
        local(ms).format("%-I:%M").to_string()
    }
    pub fn stamp(ms: i64) -> String {
        local(ms).format("%b %-d, %-I:%M %p").to_string()
    }
    /// A moment in full, to the second.
    pub fn exact(ms: i64) -> String {
        local(ms).format("%-m/%-d/%Y, %-I:%M:%S %p").to_string()
    }
    pub fn full(ms: i64) -> String {
        local(ms).format("%b %-d, %Y, %-I:%M %p").to_string()
    }
    pub fn file_stamp() -> String {
        local(now_ms()).format("%Y-%m-%d-%H%M").to_string()
    }
    pub fn day(ms: i64) -> String {
        local(ms).format("%b %-d").to_string()
    }
    pub fn age(at: i64) -> String {
        let ms = (now_ms() - at).max(0);
        match ms {
            0..60_000 => "now".into(),
            60_000..3_600_000 => format!("{}m", ms / 60_000),
            3_600_000..86_400_000 => format!("{}h", ms / 3_600_000),
            86_400_000..604_800_000 => format!("{}d", ms / 86_400_000),
            _ => local(at).format("%b %-d").to_string(),
        }
    }
    pub fn period(at: i64) -> String {
        let (then, now) = (local(at), local(now_ms()));
        match now.date_naive().signed_duration_since(then.date_naive()).num_days() {
            i64::MIN..=0 => "Today".into(),
            1 => "Yesterday".into(),
            2..7 => "Previous 7 days".into(),
            7..30 => "Previous 30 days".into(),
            _ if then.year() == now.year() => then.format("%B").to_string(),
            _ => then.format("%B %Y").to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    struct Page(f32);
    impl Render for Page {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let c = colors(cx);
            let words = "A sidebar row, the palette or a link opens a new tab, unless a tab already shows that thread, and then it comes forward.";
            let control = |name: &'static str, w: f32| div().w(px(w)).h(px(20.)).flex_shrink_0().debug_selector(move || name.into());
            let choice = segmented("choice", ["Ask", "This tab", "New tab", "Always replace"], 0, |_, _, _| {});
            col()
                .w(px(self.0))
                .child(div().debug_selector(|| "small-row".into()).child(setting("Small", words, &c, control("small", 32.))))
                .child(div().debug_selector(|| "large-row".into()).child(setting("Large", words, &c, control("large", 290.))))
                .child(div().debug_selector(|| "choice-row".into()).child(setting("Choice", words, &c, choice)))
        }
    }

    /// A control is beside its words while they keep a readable width, and under them after that.
    #[gpui_kit::test]
    fn a_control_goes_under_its_words_before_it_squeezes_them(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            theme::apply(None, cx);
        });
        for (width, under) in [(300., true), (430., true), (700., false)] {
            let (_, cx) = cx.add_window_view(|_, _| Page(width));
            cx.run_until_parked();
            let mut at = |name| cx.debug_bounds(name).unwrap_or_else(|| panic!("{name} is drawn"));
            let (row, small) = (at("small-row"), at("small"));
            assert!((row.center().y - small.center().y).abs() < px(1.), "a switch stays beside its words at {width}");
            let (row, large) = (at("large-row"), at("large"));
            assert_eq!(large.top() > row.center().y, under, "a wide control at {width}");
            assert!(large.right() <= row.right(), "inside the card at {width}");
        }
    }

    #[derive(Default)]
    struct Asked {
        turned: Vec<bool>,
        chosen: Vec<usize>,
    }
    impl Render for Asked {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let c = colors(cx);
            let (turn, choose) = (cx.entity(), cx.entity());
            let switch = Switch::new("switch").on_click(move |on, _, cx| turn.update(cx, |t, _| t.turned.push(*on)));
            let choice = segmented("choice", ["One", "Two", "Three"], 0, move |n, _, cx| choose.update(cx, |t, _| t.chosen.push(n)));
            col().w(px(500.)).child(div().debug_selector(|| "row".into()).child(setting("Switch", "Words", &c, switch))).child(setting("Choice", "Words", &c, choice))
        }
    }

    #[gpui_kit::test]
    fn a_setting_answers_a_press_once_and_its_choices_answer_the_arrows(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            theme::apply(None, cx);
        });
        let (page, cx) = cx.add_window_view(|_, _| Asked::default());
        cx.run_until_parked();
        let row = cx.debug_bounds("row").expect("the row is drawn");
        cx.simulate_click(point(row.left() + px(30.), row.center().y), Modifiers::default());
        cx.simulate_click(point(row.right() - px(30.), row.center().y), Modifiers::default());
        page.read_with(cx, |page, _| assert_eq!(page.turned, [true, true], "once for the words, once for the switch"));
        // The switch, then the choices.
        cx.update(|window, cx| {
            window.blur(cx);
            window.focus_next(cx);
            window.focus_next(cx);
        });
        cx.simulate_keystrokes("right left end");
        page.read_with(cx, |page, _| assert_eq!(page.chosen, [1, 2, 2]));
    }

    #[test]
    fn figures_read_as_the_web_client_writes_them() {
        assert_eq!([148, 2_640, 45_000, 174_000].map(elapsed), ["148ms", "2.6s", "45s", "2m 54s"]);
        assert_eq!([12, 3_291, 200_000, 1_250_000].map(tokens), ["12", "3.3k", "200k", "1.2M"]);
    }
}
