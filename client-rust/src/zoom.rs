//! A picture looked at closely: made larger and smaller, moved about, and put back to where all of it is seen.
//! The Library has it on its page, and a conversation opens it over itself (`open`).

use crate::{
    float, i, platform,
    theme::{Colors, colors, px, scale},
    ui::{self, Dim, Look, button, col, icon, key, row, segmented},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

const LEAST: f32 = 0.05;
const MOST: f32 = 16.;
/// What one press of a key makes of it.
const STEP: f32 = 1.25;
/// How far an arrow moves it.
const PAN: f32 = 60.;
/// How far a finger goes before it moves the picture. GPUI makes a scroll of it a little later, which goes one way only.
const SLOP: f32 = 5.;

struct Finger {
    id: TouchId,
    from: Point<Pixels>,
    at: Point<Pixels>,
}

pub struct Zoom {
    image: ImageSource,
    /// How big the picture is by itself.
    whole: Option<(f32, f32)>,
    /// A size the reader chose. Without one a picture fits.
    zoom: Option<f32>,
    /// Where its middle is, from the middle of the room.
    pan: Point<f32>,
    ground: usize,
    place: ui::Seat,
    drag: Option<Point<Pixels>>,
    /// A press was here, so the next one can be the second of a double click.
    pressed: bool,
    fingers: Vec<Finger>,
    /// The fingers have the picture, and no tap or scroll is made of them.
    moving: bool,
    /// Its keys are under it, and it goes up to the edges.
    foot: bool,
}

/// How big a picture is, once it has been decoded. Whoever draws it is drawn again then.
pub fn measured(image: &ImageSource, window: &mut Window, cx: &mut App) -> Option<(f32, f32)> {
    let drawn = match image {
        ImageSource::Render(drawn) => drawn.clone(),
        ImageSource::Image(image) => image.clone().use_render_image(window, cx)?,
        _ => return None,
    };
    let size = drawn.size(0);
    Some((size.width.0.max(1) as f32, size.height.0.max(1) as f32))
}

/// How big a picture is drawn when nobody chose: never more than itself, with this much air round it.
fn fitting(whole: (f32, f32), room: Size<f32>, air: f32) -> f32 {
    if room.width <= 0. { 1. } else { ((room.width - air) / whole.0).min((room.height - air) / whole.1).clamp(LEAST, 1.) }
}

/// Where the middle goes when the picture is made `by` times as large and what is at `at` stays there.
fn around(at: Point<f32>, pan: Point<f32>, by: f32) -> Point<f32> {
    point(at.x - (at.x - pan.x) * by, at.y - (at.y - pan.y) * by)
}

/// One larger than the room fills it, and one smaller stays in it.
fn held(pan: Point<f32>, drawn: (f32, f32), room: Size<f32>) -> Point<f32> {
    let most = |drawn: f32, room: f32| ((drawn - room) / 2.).abs();
    let (x, y) = (most(drawn.0, room.width), most(drawn.1, room.height));
    point(pan.x.clamp(-x, x), pan.y.clamp(-y, y))
}

/// The row of keys over what is looked at, or under it.
pub fn bar(c: &Colors) -> Div {
    row().w_full().flex_shrink_0().flex_wrap().min_h(px(36.)).px(px(8.)).py(px(4.)).gap(px(4.)).border_color(c.border).text_size(px(13.)).text_color(c.muted_fg)
}

impl Zoom {
    pub fn new(image: ImageSource) -> Self {
        Self { image, whole: None, zoom: None, pan: point(0., 0.), ground: 0, place: Default::default(), drag: None, pressed: false, fingers: Vec::new(), moving: false, foot: false }
    }

    /// The same picture in more detail, which stays as large on the screen as it was.
    fn show(&mut self, image: ImageSource, window: &mut Window, cx: &mut Context<Self>) {
        let was = self.whole;
        self.whole = measured(&image, window, cx);
        self.image = image;
        if let (Some(zoom), Some(was), Some(now)) = (self.zoom, was, self.whole) {
            self.zoom = Some((zoom * was.0 / now.0).clamp(LEAST, MOST));
        }
    }

    fn room(&self) -> Size<f32> {
        let room = self.place.get().size;
        size(f32::from(room.width) / scale(), f32::from(room.height) / scale())
    }

    fn fits(&self) -> f32 {
        self.whole.map_or(1., |whole| fitting(whole, self.room(), if self.foot { 0. } else { 32. }))
    }

    fn scale(&self) -> f32 {
        self.zoom.unwrap_or_else(|| self.fits())
    }

    fn from_middle(&self, at: Point<Pixels>) -> Point<f32> {
        let middle = self.place.get().center();
        point(f32::from(at.x - middle.x) / scale(), f32::from(at.y - middle.y) / scale())
    }

    fn put(&mut self, pan: Point<f32>) {
        let ((w, h), k) = (self.whole.unwrap_or_default(), self.scale());
        self.pan = held(pan, (w * k, h * k), self.room());
    }

    /// Nothing is a size that fits.
    fn zoom_to(&mut self, to: Option<f32>, at: Point<f32>, cx: &mut Context<Self>) {
        let was = self.scale();
        self.zoom = to.map(|z| z.clamp(LEAST, MOST));
        self.put(if self.zoom.is_some() { around(at, self.pan, self.scale() / was) } else { point(0., 0.) });
        cx.notify();
    }

    fn zoom_by(&mut self, by: f32, at: Point<f32>, cx: &mut Context<Self>) {
        self.zoom_to(Some(self.scale() * by), at, cx);
    }

    fn move_by(&mut self, by: Point<f32>, cx: &mut Context<Self>) {
        self.put(point(self.pan.x + by.x, self.pan.y + by.y));
        cx.notify();
    }

    /// The keys of a picture. The answer is whether it was one of them.
    pub fn pressed(&mut self, typed: &str, cx: &mut Context<Self>) -> bool {
        if self.whole.is_none() {
            return false;
        }
        let middle = point(0., 0.);
        match typed {
            "+" | "=" => self.zoom_by(STEP, middle, cx),
            "-" | "_" => self.zoom_by(1. / STEP, middle, cx),
            "0" => self.zoom_to(None, middle, cx),
            "1" => self.zoom_to(Some(1.), middle, cx),
            _ => return false,
        }
        true
    }

    /// The arrows, which bring what is that way into view.
    fn walked(&mut self, key: &str, cx: &mut Context<Self>) -> bool {
        let by = match key {
            "left" => point(PAN, 0.),
            "right" => point(-PAN, 0.),
            "up" => point(0., PAN),
            "down" => point(0., -PAN),
            _ => return false,
        };
        self.move_by(by, cx);
        true
    }

    fn turned(&mut self, e: &ScrollEvent, cx: &mut Context<Self>) {
        let by = f32::from(crate::wheel::whole(e).y);
        // A pinch on a trackpad arrives as a wheel with Ctrl held, in much smaller steps than a wheel makes.
        let pinch = e.modifiers.control && by.abs() < 40.;
        self.zoom_by(2f32.powf(by * if pinch { 0.02 } else { 0.002 }).clamp(0.25, 4.), self.from_middle(e.position), cx);
    }

    fn taken(&mut self, e: &MouseDownEvent, cx: &mut Context<Self>) {
        // The second press of the double click that opened this lands here too.
        if e.click_count == 2 && std::mem::take(&mut self.pressed) {
            let close = if self.fits() < 0.99 { 1. } else { 2. };
            self.zoom_to(self.zoom.is_none().then_some(close), self.from_middle(e.position), cx);
        } else {
            self.pressed = e.click_count == 1;
        }
        self.drag = Some(e.position);
        cx.notify();
    }

    fn dragged(&mut self, e: &MouseMoveEvent, cx: &mut Context<Self>) {
        let Some(last) = self.drag else { return };
        if e.pressed_button != Some(MouseButton::Left) {
            return self.let_go(cx);
        }
        self.drag = Some(e.position);
        self.move_by(point(f32::from(e.position.x - last.x) / scale(), f32::from(e.position.y - last.y) / scale()), cx);
    }

    fn let_go(&mut self, cx: &mut Context<Self>) {
        if self.drag.take().is_some() {
            cx.notify();
        }
    }

    /// Where the fingers are, and how far apart two of them.
    fn grip(&self) -> Option<(Point<Pixels>, f32)> {
        let one = self.fingers.first()?.at;
        Some(match self.fingers.get(1) {
            Some(Finger { at: two, .. }) => (point((one.x + two.x) * 0.5, (one.y + two.y) * 0.5), (one - *two).magnitude() as f32),
            None => (one, 0.),
        })
    }

    /// A finger, before GPUI makes a tap or a scroll of it. One moves the picture, once it has gone a little way, and
    /// two make it larger and smaller. One that stays where it is remains a tap.
    fn touched(&mut self, e: &TouchEvent, over: bool, window: &mut Window, cx: &mut Context<Self>) {
        match e.phase {
            TouchPhase::Started => {
                if !over || window.default_prevented() {
                    return;
                }
                self.fingers.push(Finger { id: e.id, from: e.position, at: e.position });
                self.moving |= self.fingers.len() > 1;
                if !self.moving {
                    return;
                }
            }
            TouchPhase::Moved => {
                let was = self.grip();
                let Some(finger) = self.fingers.iter_mut().find(|f| f.id == e.id) else { return };
                finger.at = e.position;
                let gone = (finger.at - finger.from).magnitude() as f32;
                self.moving |= gone > SLOP;
                if !self.moving {
                    return;
                }
                if let (Some((from, near)), Some((to, far))) = (was, self.grip()) {
                    if near > 1. && far > 1. {
                        self.zoom_by(far / near, self.from_middle(from), cx);
                    }
                    self.move_by(point(f32::from(to.x - from.x) / scale(), f32::from(to.y - from.y) / scale()), cx);
                }
            }
            TouchPhase::Ended | TouchPhase::Cancelled => {
                let Some(at) = self.fingers.iter().position(|f| f.id == e.id) else { return };
                self.fingers.remove(at);
                let had = self.moving;
                self.moving &= !self.fingers.is_empty();
                if !had {
                    return;
                }
            }
        }
        window.prevent_default();
    }

    fn keys(&self, c: &Colors, cx: &mut Context<Self>) -> Div {
        let this = cx.entity().downgrade();
        let dim = if ui::narrow() { Dim::Md } else { Dim::Sm };
        bar(c)
            .child(key("smaller", i!("minus"), "Zoom out (\u{2212})").dim(dim).on_click(cx.listener(|this, _, _, cx| this.zoom_by(1. / STEP, point(0., 0.), cx))))
            .child(button("actual", format!("{:.0}%", self.scale() * 100.)).look(Look::Ghost).dim(dim).w(px(56.)).tip("Actual size (1)").on_click(cx.listener(|this, _, _, cx| this.zoom_to(Some(1.), point(0., 0.), cx))))
            .child(key("larger", i!("plus"), "Zoom in (+)").dim(dim).on_click(cx.listener(|this, _, _, cx| this.zoom_by(STEP, point(0., 0.), cx))))
            .child(key("fit", i!("shrink"), "Fit to the window (0)").dim(dim).look(if self.zoom.is_none() { Look::Secondary } else { Look::Ghost }).on_click(cx.listener(|this, _, _, cx| this.zoom_to(None, point(0., 0.), cx))))
            .child(div().mx(px(4.)).h(px(16.)).w(gpui_kit::px(1.)).bg(c.border))
            .child(segmented("ground", ["Grid", "Light", "Dark"], self.ground, move |n, _, cx| {
                let _ = this.update(cx, |this, cx| {
                    this.ground = n;
                    cx.notify();
                });
            }))
            .child(div().flex_1())
            .children(self.whole.map(|(w, h)| format!("{w} \u{d7} {h} px")))
    }

    /// What follows a hand wherever it goes once it has the picture.
    fn hands(&self, cx: &Context<Self>) -> impl IntoElement + use<> {
        let (this, place) = (cx.entity(), self.place.clone());
        let seen = this.clone();
        canvas(
            move |bounds, window, cx| {
                if place.replace(bounds).size != bounds.size {
                    window.defer(cx, move |_, cx| seen.update(cx, |_, cx| cx.notify()));
                }
                window.insert_hitbox(bounds, HitboxBehavior::Normal)
            },
            move |_, hitbox, window, _| {
                let on = this.clone();
                window.on_mouse_event(move |e: &TouchEvent, phase, window, cx| {
                    if phase == DispatchPhase::Bubble {
                        on.update(cx, |t, cx| t.touched(e, hitbox.is_hovered(window), window, cx));
                    }
                });
                let on = this.clone();
                window.on_mouse_event(move |e: &MouseMoveEvent, phase, _, cx| {
                    if phase == DispatchPhase::Capture {
                        on.update(cx, |t, cx| t.dragged(e, cx));
                    }
                });
                window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                    if phase == DispatchPhase::Capture {
                        this.update(cx, |t, cx| t.let_go(cx));
                    }
                });
            },
        )
        .absolute()
        .inset_0()
    }

    fn surface(&self, c: &Colors, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let ((w, h), k, room) = (self.whole.unwrap_or_default(), self.scale(), self.room());
        div()
            .id("picture")
            .debug_selector(|| "zoom-surface".into())
            .relative()
            .flex_1()
            .min_h_0()
            .w_full()
            .overflow_hidden()
            .cursor(if self.drag.is_some() { CursorStyle::ClosedHand } else { CursorStyle::OpenHand })
            .map(|d| match self.ground {
                0 => d.child(div().absolute().inset_0().bg(checkerboard(c.muted, 8. * scale()))),
                1 => d.bg(white()),
                _ => d.bg(rgb(0x0a0a0a)),
            })
            .child(img(self.image.clone()).id("looked-at").absolute().left(px((room.width - w * k) / 2. + self.pan.x)).top(px((room.height - h * k) / 2. + self.pan.y)).w(px(w * k)).h(px(h * k)).object_fit(ObjectFit::Fill))
            .child(self.hands(cx))
            .on_scroll(cx.listener(|this, e: &ScrollEvent, _, cx| {
                cx.stop_propagation();
                this.turned(e, cx);
            }))
            .on_pinch(cx.listener(|this, e: &PinchEvent, _, cx| {
                cx.stop_propagation();
                this.zoom_by(1. + e.delta, this.from_middle(e.position), cx);
            }))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, e: &MouseDownEvent, _, cx| this.taken(e, cx)))
    }
}

impl Render for Zoom {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        if self.whole.is_none() {
            self.whole = measured(&self.image, window, cx);
        }
        // The room may have changed since it was put there.
        self.put(self.pan);
        let (keys, surface) = (self.keys(&c, cx), self.surface(&c, cx));
        let page = col().size_full().min_h_0();
        if self.foot { page.child(surface).child(keys.border_t_1()) } else { page.child(keys.border_b_1()).child(surface) }
    }
}

// ---- over a conversation ----

struct Viewer {
    name: SharedString,
    /// The file the whole of it is kept in, until it is here.
    file: Option<String>,
    zoom: Entity<Zoom>,
    focus: FocusHandle,
}

/// Look at a picture of a conversation over the page. `file` is where the harness keeps the whole of it, for one that
/// is drawn from a smaller copy.
pub fn open(name: SharedString, image: ImageSource, file: Option<String>, window: &mut Window, cx: &mut App) {
    let view = cx.new(|cx| Viewer::new(name, image, file, cx));
    lay(view, window, cx);
}

fn lay(view: Entity<Viewer>, window: &mut Window, cx: &mut App) {
    let focus = view.read(cx).focus.clone();
    let from = Bounds::centered_at(window.mouse_position(), size(px(28.), px(28.)));
    let wide = (f32::from(platform::room(window).width) / scale() * 0.92).min(1_400.);
    // A phone gives it all the width there is.
    float::view("viewer", Some(from), if ui::narrow() { 1_400. } else { wide }, view.into(), window, cx);
    if !ui::finger(window) {
        window.focus(&focus, cx);
    }
}

impl Viewer {
    fn new(name: SharedString, image: ImageSource, file: Option<String>, cx: &mut Context<Self>) -> Self {
        let zoom = cx.new(|_| Zoom { foot: true, ..Zoom::new(image) });
        Self { name, file, zoom, focus: cx.focus_handle().tab_stop(true) }
    }

    fn pressed(&mut self, e: &KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let m = e.keystroke.modifiers;
        if m.control || m.alt || m.platform {
            return;
        }
        let key = e.keystroke.key.as_str();
        let typed = e.keystroke.key_char.as_deref().unwrap_or(key);
        if self.zoom.update(cx, |zoom, cx| zoom.pressed(typed, cx) || zoom.walked(key, cx)) {
            cx.stop_propagation();
        }
    }
}

impl Render for Viewer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        // What is in the conversation stands in until the whole of it is here.
        if let Some(whole) = self.file.as_ref().and_then(|id| ui::kept_image(id, ui::WHOLE, cx)) {
            self.file = None;
            if let Some(image) = whole {
                self.zoom.update(cx, |zoom, cx| zoom.show(image, window, cx));
            }
        }
        let room = f32::from(platform::room(window).height) - platform::covered(window).0;
        let tall = if ui::narrow() || room < 620. { room - 48. } else { room * 0.82 };
        col()
            .id("viewer")
            .role(Role::Dialog)
            .aria_label(self.name.clone())
            .w_full()
            .h(gpui_kit::px(tall))
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::pressed))
            .child(
                row()
                    .flex_shrink_0()
                    .h(px(50.))
                    .px(px(14.))
                    .gap(px(10.))
                    .border_b_1()
                    .border_color(c.border)
                    .child(icon(i!("image"), 16., c.tint))
                    .child(div().flex_1().min_w_0().truncate().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(self.name.clone()))
                    .child(key("viewer-close", i!("x"), "Close (Esc)").on_click(|_, window, cx| float::close(window, cx))),
            )
            .child(div().flex_1().min_h_0().w_full().child(self.zoom.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_picture_fits_with_a_margin_and_is_never_blown_up() {
        assert_eq!(fitting((1000., 500.), size(532., 532.), 32.), 0.5);
        assert_eq!(fitting((1000., 500.), size(500., 532.), 0.), 0.5);
        assert_eq!(fitting((10., 10.), size(532., 532.), 32.), 1.);
        assert_eq!(fitting((10., 10.), size(0., 0.), 32.), 1.);
        assert_eq!(fitting((100., 100.), size(20., 20.), 32.), LEAST);
    }

    #[test]
    fn what_is_under_the_pointer_stays_there() {
        let (at, pan) = (point(100., -40.), point(20., 10.));
        let now = around(at, pan, 2.);
        assert_eq!(((at.x - now.x) / 2., (at.y - now.y) / 2.), (at.x - pan.x, at.y - pan.y));
        assert_eq!(around(at, pan, 1.), pan);
    }

    #[test]
    fn a_picture_is_never_out_of_sight() {
        assert_eq!(held(point(900., -900.), (600., 300.), size(400., 200.)), point(100., -50.));
        assert_eq!(held(point(900., 0.), (100., 100.), size(400., 200.)), point(150., 0.));
    }

    struct Page {
        host: Entity<float::Floating>,
        shape: (f32, f32),
    }

    impl Render for Page {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let inside = div().debug_selector(|| "framed".into());
            div().size_full().child(row().w(px(300.)).child(ui::frame(self.shape, 384., inside))).child(self.host.clone())
        }
    }

    fn page(shape: (f32, f32), cx: &mut gpui_kit::TestAppContext) -> &mut gpui_kit::VisualTestContext {
        let host = cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            float::init(cx)
        });
        let (_, cx) = cx.add_window_view(move |window, cx| {
            let page = cx.new(|_| Page { host, shape });
            gpui_kit::base::Root::new(page, window, cx)
        });
        cx.update(|window, _| window.activate_window());
        settle(cx);
        cx
    }

    fn settle(cx: &mut gpui_kit::VisualTestContext) {
        for _ in 0..60 {
            std::thread::sleep(std::time::Duration::from_millis(16));
            cx.update(|window, _| window.refresh());
            cx.run_until_parked();
        }
    }

    /// On a phone the frame was as tall as it may be, with the picture in a strip across its middle.
    #[gpui_kit::test]
    fn a_frame_has_the_shape_of_its_picture(cx: &mut gpui_kit::TestAppContext) {
        let cx = page((1_200., 400.), cx);
        let framed = cx.debug_bounds("framed").unwrap().size;
        assert!((f32::from(framed.width) / f32::from(framed.height) - 3.).abs() < 0.05, "{framed:?}");
        assert!((framed.width - px(300.)).abs() < gpui_kit::px(1.), "{framed:?}");
    }

    #[gpui_kit::test]
    fn it_is_made_larger_by_keys_and_fingers_put_back_and_closed(cx: &mut gpui_kit::TestAppContext) {
        let cx = page((100., 100.), cx);
        let image = crate::browser::drawable(image::RgbaImage::new(400, 200)).unwrap();
        let view = cx.update(|window, cx| {
            let view = cx.new(|cx| Viewer::new("Screenshot".into(), image.into(), None, cx));
            lay(view.clone(), window, cx);
            view
        });
        settle(cx);
        let zoom = view.read_with(cx, |view, _| view.zoom.clone());
        let now = |cx: &mut gpui_kit::VisualTestContext| zoom.read_with(cx, |zoom, _| zoom.scale());
        assert_eq!(now(cx), 1.);
        cx.simulate_keystrokes("+");
        assert_eq!(now(cx), STEP);
        cx.simulate_keystrokes("0");
        assert!(zoom.read_with(cx, |zoom, _| zoom.zoom.is_none()));

        let middle = cx.debug_bounds("zoom-surface").unwrap().center();
        let finger = |id: u64, phase, x: f32| TouchEvent { id: TouchId(id), phase, position: point(middle.x + gpui_kit::px(x), middle.y), ..Default::default() };
        cx.simulate_event(finger(1, TouchPhase::Started, -20.));
        cx.simulate_event(finger(2, TouchPhase::Started, 20.));
        cx.simulate_event(finger(1, TouchPhase::Moved, -40.));
        cx.simulate_event(finger(2, TouchPhase::Moved, 40.));
        assert!((now(cx) - 2.).abs() < 0.01, "{}", now(cx));
        cx.simulate_event(finger(1, TouchPhase::Ended, -40.));
        cx.simulate_event(finger(2, TouchPhase::Ended, 40.));

        cx.simulate_keystrokes("escape");
        assert!(!float::shows("viewer"));
    }
}
