//! A picture attached to a message, cropped or turned before it is sent. The key on its chip opens this over
//! the page. The server cannot change a picture it holds, so what is made here is uploaded in its place.

use super::Composer;
use crate::{
    float, i, net,
    store::{Tone, store},
    theme::{Colors, colors, px},
    ui::{self, Dim, Look, button, col, icon, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use image::DynamicImage;
use std::{borrow::Cow, io::Cursor, sync::Arc, time::Duration};

/// The longest side a page or a phone works on: a photograph of a phone at full size takes more memory than a tab has.
#[cfg(any(target_family = "wasm", target_os = "android"))]
const MOST: u32 = 4_096;
/// The longest side of what is drawn. What is saved is cut from the picture itself.
const SEEN: u32 = 1_600;
/// The smallest a crop can be made, in the picture's own pixels.
const LEAST: u32 = 16;
/// The room round the picture for the handles on its edges.
const EDGE: f32 = 16.;

/// Whether this can edit a file of this kind. One that moves would lose all but its first picture, and a
/// drawing has no pixels.
pub fn edits(mime: &str) -> bool {
    matches!(mime, "image/png" | "image/jpeg" | "image/webp")
}

/// What is held of the crop: a side across, a side down (-1 for the first, 1 for the last), or all of it.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Grip(i8, i8);

impl Grip {
    const ALL: Self = Self(0, 0);

    fn cursor(self, held: bool) -> CursorStyle {
        match self {
            Self(0, 0) if held => CursorStyle::ClosedHand,
            Self(0, 0) => CursorStyle::OpenHand,
            Self(_, 0) => CursorStyle::ResizeLeftRight,
            Self(0, _) => CursorStyle::ResizeUpDown,
            Self(x, y) if x == y => CursorStyle::ResizeUpLeftDownRight,
            _ => CursorStyle::ResizeUpRightDownLeft,
        }
    }
}

/// The part that is kept, in pixels of the picture the way it is turned.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Crop {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

/// One direction of a drag: where the part starts and how long it is afterwards.
fn slide(at: u32, len: u32, side: i8, moves: bool, by: i64, whole: u32) -> (u32, u32) {
    let (start, long, whole) = (at as i64, len as i64, whole as i64);
    let least = (LEAST as i64).min(long);
    let (start, long) = match side {
        -1 => {
            let to = (start + by).clamp(0, start + long - least);
            (to, start + long - to)
        }
        1 => (start, (long + by).clamp(least, whole - start)),
        _ if moves => ((start + by).clamp(0, whole - long), long),
        _ => (start, long),
    };
    (start as u32, long as u32)
}

impl Crop {
    fn whole((w, h): (u32, u32)) -> Self {
        Self { x: 0, y: 0, w, h }
    }

    fn dragged(self, grip: Grip, by: (i64, i64), whole: (u32, u32)) -> Self {
        let moves = grip == Grip::ALL;
        let (x, w) = slide(self.x, self.w, grip.0, moves, by.0, whole.0);
        let (y, h) = slide(self.y, self.h, grip.1, moves, by.1, whole.1);
        Self { x, y, w, h }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Turn {
    Left,
    Right,
    Flip,
}

impl Turn {
    fn of(self, image: &DynamicImage) -> DynamicImage {
        match self {
            Self::Left => image.rotate270(),
            Self::Right => image.rotate90(),
            Self::Flip => image.fliph(),
        }
    }

    /// The same part of the picture once it is turned.
    fn crop(self, c: Crop, (w, h): (u32, u32)) -> Crop {
        match self {
            Self::Left => Crop { x: c.y, y: w - c.x - c.w, w: c.h, h: c.w },
            Self::Right => Crop { x: h - c.y - c.h, y: c.x, w: c.h, h: c.w },
            Self::Flip => Crop { x: w - c.x - c.w, ..c },
        }
    }
}

/// How a picture stands: quarters to the right, and then whether it is mirrored.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Way {
    quarters: u8,
    mirrored: bool,
}

impl Way {
    fn then(self, turn: Turn) -> Self {
        // Seen in the mirror, a turn to the right is one to the left.
        let right = if self.mirrored { 3 } else { 1 };
        match turn {
            Turn::Right => Self { quarters: (self.quarters + right) % 4, ..self },
            Turn::Left => Self { quarters: (self.quarters + 4 - right) % 4, ..self },
            Turn::Flip => Self { mirrored: !self.mirrored, ..self },
        }
    }
}

/// The part of a picture that is kept, the way it was turned.
fn cut(image: &DynamicImage, way: Way, c: Crop) -> DynamicImage {
    let mut image = match way.quarters {
        1 => Cow::Owned(image.rotate90()),
        2 => Cow::Owned(image.rotate180()),
        3 => Cow::Owned(image.rotate270()),
        _ => Cow::Borrowed(image),
    };
    if way.mirrored {
        image = Cow::Owned(image.fliph());
    }
    image.crop_imm(c.x, c.y, c.w, c.h)
}

/// A photograph stays a JPEG. Everything else is a PNG, which loses nothing.
fn encoded(image: &DynamicImage, jpeg: bool) -> image::ImageResult<Vec<u8>> {
    let mut out = Cursor::new(Vec::new());
    if jpeg {
        DynamicImage::ImageRgb8(image.to_rgb8()).write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 92))?;
    } else {
        image.write_to(&mut out, image::ImageFormat::Png)?;
    }
    Ok(out.into_inner())
}

/// A BMP's pixels as a PNG, or nothing if it cannot be read.
pub(super) fn from_bmp(bytes: &[u8]) -> Option<Vec<u8>> {
    encoded(&image::load_from_memory_with_format(bytes, image::ImageFormat::Bmp).ok()?, false).ok()
}

/// What the file is called and what kind it is, now that it may be another.
pub(super) fn named(name: &str, jpeg: bool) -> (String, &'static str) {
    if jpeg {
        return (name.into(), "image/jpeg");
    }
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    (if name.to_lowercase().ends_with(".png") { name.into() } else { format!("{stem}.png") }, "image/png")
}

/// A picture's pixels, standing the way its camera says it was held.
#[cfg(not(any(target_family = "wasm", target_os = "android")))]
async fn pixels(bytes: Vec<u8>, executor: &BackgroundExecutor) -> Option<DynamicImage> {
    use image::ImageDecoder as _;
    executor
        .spawn(async move {
            let mut decoder = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?.into_decoder().ok()?;
            let stands = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
            let mut image = DynamicImage::from_decoder(decoder).ok()?;
            image.apply_orientation(stands);
            Some(image)
        })
        .await
}

/// The same, no bigger than `MOST`: by the browser, or on a phone by `droid`.
#[cfg(any(target_family = "wasm", target_os = "android"))]
async fn pixels(bytes: Vec<u8>, _: &BackgroundExecutor) -> Option<DynamicImage> {
    let (width, height, pixels) = crate::web::decode_within(&bytes, MOST).await?;
    image::RgbaImage::from_raw(width, height, pixels).map(DynamicImage::ImageRgba8)
}

/// Where a picture is drawn in the room there is.
fn fit(room: Bounds<Pixels>, (w, h): (u32, u32)) -> Bounds<Pixels> {
    let (w, h) = (w as f32, h as f32);
    let part = ((f32::from(room.size.width) - EDGE * 2.) / w).min((f32::from(room.size.height) - EDGE * 2.) / h).max(0.001);
    Bounds::centered_at(room.center(), size(gpui_kit::px(w * part), gpui_kit::px(h * part)))
}

/// Where the crop is drawn on it.
fn framed(seen: Bounds<Pixels>, c: Crop, whole: (u32, u32)) -> Bounds<Pixels> {
    let part = f32::from(seen.size.width) / whole.0 as f32;
    let long = |n: u32| gpui_kit::px(n as f32 * part);
    Bounds::new(point(seen.left() + long(c.x), seen.top() + long(c.y)), size(long(c.w), long(c.h)))
}

/// What is under the pointer. An edge is taken from a little outside it, and from inside no further than
/// leaves something to move the whole by.
fn grip_at(frame: Bounds<Pixels>, at: Point<Pixels>, near: f32) -> Option<Grip> {
    let side = |at: Pixels, start: Pixels, end: Pixels| {
        let (from, long) = (f32::from(at - start), f32::from(end - start));
        let inner = near.min(long / 3.);
        if from < -near || from > long + near {
            None
        } else if from < inner {
            Some(-1)
        } else if from > long - inner {
            Some(1)
        } else {
            Some(0)
        }
    };
    Some(Grip(side(at.x, frame.left(), frame.right())?, side(at.y, frame.top(), frame.bottom())?))
}

#[derive(Clone, Copy)]
struct Hold {
    grip: Grip,
    finger: bool,
    from: Point<Pixels>,
    was: Crop,
}

struct Open {
    full: Arc<DynamicImage>,
    jpeg: bool,
    /// The small copy, turned, and the same as it is drawn.
    small: DynamicImage,
    view: Arc<RenderImage>,
    way: Way,
    /// How big the picture is the way it is turned.
    whole: (u32, u32),
    crop: Crop,
    hold: Option<Hold>,
    over: Option<Grip>,
    busy: bool,
}

impl Open {
    fn changed(&self) -> bool {
        self.way != Way::default() || self.crop != Crop::whole(self.whole)
    }
}

enum State {
    Reading,
    Failed(&'static str),
    Open(Box<Open>),
}

struct Editor {
    /// The file on the message that this is about.
    id: String,
    name: String,
    of: WeakEntity<Composer>,
    state: State,
    place: ui::Seat,
    focus: FocusHandle,
}

/// Open it on a file of the message. `view` is the picture, if this device has it already.
pub fn open(id: String, name: String, view: Option<Arc<Image>>, of: WeakEntity<Composer>, window: &mut Window, cx: &mut App) {
    let editor = cx.new(|cx| {
        Editor::read(id.clone(), view, window, cx);
        cx.on_release(|this: &mut Editor, cx| {
            if let State::Open(open) = &this.state {
                cx.drop_image(open.view.clone(), None);
            }
        })
        .detach();
        Editor { id, name, of, state: State::Reading, place: Default::default(), focus: cx.focus_handle() }
    });
    float::view("picture", None, 860., editor.into(), window, cx);
}

impl Editor {
    fn read(id: String, view: Option<Arc<Image>>, window: &mut Window, cx: &mut Context<Self>) {
        let server = store(cx).read(cx).server().cloned();
        let executor = cx.background_executor().clone();
        cx.spawn_in(window, async move |this, cx| {
            let bytes = match (view, server) {
                (Some(view), _) => Some(view.bytes().to_vec()),
                (None, Some(server)) => net::attachment(&server, &id).await.map(|(_, bytes)| bytes),
                (None, None) => None,
            };
            let state = match bytes {
                None => State::Failed("The server did not send this picture."),
                Some(bytes) if bytes.starts_with(b"RIFF") && bytes.windows(4).take(64).any(|w| w == b"ANIM") => State::Failed("A picture that moves can't be edited."),
                Some(bytes) => Self::opened(bytes, &executor).await.map_or(State::Failed("This picture can't be read."), |open| State::Open(Box::new(open))),
            };
            let _ = this.update_in(cx, |this, window, cx| {
                this.state = state;
                if matches!(this.state, State::Open(_)) && !ui::finger(window) {
                    window.focus(&this.focus, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    async fn opened(bytes: Vec<u8>, executor: &BackgroundExecutor) -> Option<Open> {
        let jpeg = bytes.starts_with(&[0xff, 0xd8, 0xff]);
        let full = pixels(bytes, executor).await?;
        let (full, small) = executor
            .spawn(async move {
                let small = if full.width().max(full.height()) > SEEN { full.thumbnail(SEEN, SEEN) } else { full.clone() };
                (full, small)
            })
            .await;
        let (view, whole) = (crate::browser::drawable(small.to_rgba8())?, (full.width(), full.height()));
        Some(Open { full: Arc::new(full), jpeg, small, view, way: Way::default(), whole, crop: Crop::whole(whole), hold: None, over: None, busy: false })
    }

    /// The picture, while it can be changed.
    fn idle(&mut self) -> Option<&mut Open> {
        match &mut self.state {
            State::Open(open) if !open.busy => Some(open),
            _ => None,
        }
    }

    fn turn(&mut self, turn: Turn, window: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.idle() else { return };
        let small = turn.of(&open.small);
        let Some(view) = crate::browser::drawable(small.to_rgba8()) else { return };
        let _ = window.drop_image(std::mem::replace(&mut open.view, view));
        open.small = small;
        open.crop = turn.crop(open.crop, open.whole);
        open.way = open.way.then(turn);
        if turn != Turn::Flip {
            open.whole = (open.whole.1, open.whole.0);
        }
        (open.hold, open.over) = (None, None);
        cx.notify();
    }

    fn reset(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.idle() else { return };
        let way = open.way;
        if way.mirrored {
            self.turn(Turn::Flip, window, cx);
        }
        for _ in 0..way.quarters {
            self.turn(Turn::Left, window, cx);
        }
        if let Some(open) = self.idle() {
            open.crop = Crop::whole(open.whole);
        }
        cx.notify();
    }

    fn take(&mut self, finger: bool, at: Point<Pixels>, cx: &mut Context<Self>) -> bool {
        let room = self.place.get();
        let Some(open) = self.idle() else { return false };
        let near = if finger { 24. } else { 10. };
        open.hold = grip_at(framed(fit(room, open.whole), open.crop, open.whole), at, near).map(|grip| Hold { grip, finger, from: at, was: open.crop });
        cx.notify();
        open.hold.is_some()
    }

    fn holds(&self, finger: bool) -> bool {
        matches!(&self.state, State::Open(open) if open.hold.is_some_and(|h| h.finger == finger))
    }

    fn carry(&mut self, at: Point<Pixels>, cx: &mut Context<Self>) {
        let room = self.place.get();
        let Some(open) = self.idle() else { return };
        let Some(hold) = open.hold else { return };
        let part = open.whole.0 as f32 / f32::from(fit(room, open.whole).size.width);
        let by = |d: Pixels| (f32::from(d) * part).round() as i64;
        // From where it was taken hold of, so nothing is lost to rounding on the way.
        open.crop = hold.was.dragged(hold.grip, (by(at.x - hold.from.x), by(at.y - hold.from.y)), open.whole);
        cx.notify();
    }

    fn let_go(&mut self, finger: bool, cx: &mut Context<Self>) {
        if self.holds(finger)
            && let State::Open(open) = &mut self.state
        {
            open.hold = None;
            cx.notify();
        }
    }

    fn hover(&mut self, at: Option<Point<Pixels>>, cx: &mut Context<Self>) {
        let room = self.place.get();
        let Some(open) = self.idle() else { return };
        let over = at.and_then(|at| grip_at(framed(fit(room, open.whole), open.crop, open.whole), at, 10.));
        if open.over != over {
            open.over = over;
            cx.notify();
        }
    }

    /// The arrows move the crop, and with Shift its last corner.
    fn pressed(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let m = e.keystroke.modifiers;
        if m.control || m.alt || m.platform {
            return;
        }
        let (x, y) = match e.keystroke.key.as_str() {
            "left" => (-1, 0),
            "right" => (1, 0),
            "up" => (0, -1),
            "down" => (0, 1),
            "enter" => {
                cx.stop_propagation();
                return self.save(window, cx);
            }
            _ => return,
        };
        cx.stop_propagation();
        let Some(open) = self.idle() else { return };
        let step = (open.whole.0.max(open.whole.1) as i64 / 100).max(1);
        open.crop = open.crop.dragged(if m.shift { Grip(1, 1) } else { Grip::ALL }, (x * step, y * step), open.whole);
        cx.notify();
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.idle().filter(|o| o.changed()) else { return };
        open.busy = true;
        open.hold = None;
        let (full, way, crop, jpeg) = (open.full.clone(), open.way, open.crop, open.jpeg);
        let executor = cx.background_executor().clone();
        cx.spawn_in(window, async move |this, cx| {
            // In a page this is the thread that draws, and the key has to be seen at work first.
            executor.timer(Duration::from_millis(40)).await;
            let made = executor.spawn(async move { encoded(&cut(&full, way, crop), jpeg) }).await;
            let _ = this.update_in(cx, |this, window, cx| match made {
                Ok(bytes) => {
                    let (name, mime) = named(&this.name, jpeg);
                    let _ = this.of.update(cx, |composer, cx| composer.replace(&this.id, name, mime.into(), bytes, cx));
                    window.defer(cx, float::close);
                }
                Err(error) => {
                    if let State::Open(open) = &mut this.state {
                        open.busy = false;
                    }
                    store(cx).update(cx, |s, cx| s.toast(Tone::Error, "Couldn't save the picture", &error.to_string(), cx));
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    /// The picture with the crop over it. A mouse is followed wherever it goes once it has hold; a finger's
    /// drag is claimed as it lands, or it would scroll.
    fn surface(&self, open: &Open, cx: &Context<Self>) -> impl IntoElement + use<> {
        let (this, place, view) = (cx.entity(), self.place.clone(), open.view.clone());
        let (whole, crop) = (open.whole, open.crop);
        let looks = open.hold.map(|h| h.grip.cursor(true)).or(open.over.map(|g| g.cursor(false)));
        canvas(
            move |bounds, window, _| {
                place.set(bounds);
                window.insert_hitbox(bounds, HitboxBehavior::Normal)
            },
            move |bounds, hitbox, window, _| {
                let seen = fit(bounds, whole);
                let _ = window.paint_image(seen, seen, Corners::default(), view, 0, false);
                paint_frame(seen, framed(seen, crop, whole), window);
                if let Some(looks) = looks {
                    window.set_cursor_style(looks, &hitbox);
                }
                let (on, over) = (this.clone(), hitbox.clone());
                window.on_mouse_event(move |e: &TouchDragEvent, phase, window, cx| {
                    if !phase.bubble() {
                        return;
                    }
                    if e.phase == TouchPhase::Started {
                        if window.default_prevented() || !over.is_hovered(window) || !on.update(cx, |t, cx| t.take(true, e.start_position, cx)) {
                            return;
                        }
                        window.prevent_default();
                    } else if !on.read(cx).holds(true) {
                        return;
                    }
                    cx.stop_propagation();
                    on.update(cx, |t, cx| match e.phase {
                        TouchPhase::Started | TouchPhase::Moved => t.carry(e.position, cx),
                        TouchPhase::Ended | TouchPhase::Cancelled => t.let_go(true, cx),
                    });
                });
                let on = this.clone();
                window.on_mouse_event(move |e: &MouseMoveEvent, phase, window, cx| {
                    if phase != DispatchPhase::Capture {
                        return;
                    }
                    let hovered = hitbox.is_hovered(window);
                    on.update(cx, |t, cx| {
                        if !t.holds(false) {
                            t.hover(hovered.then_some(e.position), cx);
                        } else if e.pressed_button.is_some() {
                            t.carry(e.position, cx);
                        } else {
                            // Let go outside the window, it was never said.
                            t.let_go(false, cx);
                        }
                    });
                });
                window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                    if phase == DispatchPhase::Capture {
                        this.update(cx, |t, cx| t.let_go(false, cx));
                    }
                });
            },
        )
        .absolute()
        .inset_0()
    }

    fn tools(&self, c: &Colors, cx: &mut Context<Self>) -> Div {
        let (still, changed, busy) = match &self.state {
            State::Open(open) => (open.busy, open.changed(), open.busy),
            _ => (true, false, false),
        };
        let turn = |id: &'static str, glyph: ui::Glyph, tip: &'static str, turn: Turn, cx: &mut Context<Self>| key(id, glyph, tip).disabled(still).on_click(cx.listener(move |this, _, window, cx| this.turn(turn, window, cx)));
        row()
            .flex_wrap()
            .px(px(12.))
            .py(px(8.))
            .gap(px(6.))
            .border_t_1()
            .border_color(c.border)
            .child(turn("picture-left", i!("rotate-ccw"), "Rotate left", Turn::Left, cx))
            .child(turn("picture-right", i!("rotate-cw"), "Rotate right", Turn::Right, cx))
            .child(turn("picture-flip", i!("flip-horizontal-2"), "Flip", Turn::Flip, cx))
            .child(button("picture-reset", "Reset").look(Look::Ghost).dim(Dim::Md).disabled(still || !changed).on_click(cx.listener(|this, _, window, cx| this.reset(window, cx))))
            .child(div().flex_1())
            .child(button("picture-cancel", "Cancel").look(Look::Outline).dim(Dim::Md).on_click(|_, window, cx| float::close(window, cx)))
            .child(button("picture-save", "Apply").look(Look::Primary).dim(Dim::Md).disabled(!changed).busy(busy).on_click(cx.listener(|this, _, window, cx| this.save(window, cx))))
    }
}

/// The dark over what is cut away, the line round what is kept, and its handles.
fn paint_frame(seen: Bounds<Pixels>, frame: Bounds<Pixels>, window: &mut Window) {
    let dark = black().opacity(0.55);
    let bands = [
        Bounds::from_corners(seen.origin, point(seen.right(), frame.top())),
        Bounds::from_corners(point(seen.left(), frame.bottom()), point(seen.right(), seen.bottom())),
        Bounds::from_corners(point(seen.left(), frame.top()), point(frame.left(), frame.bottom())),
        Bounds::from_corners(point(frame.right(), frame.top()), point(seen.right(), frame.bottom())),
    ];
    for band in bands {
        if band.size.width > Pixels::ZERO && band.size.height > Pixels::ZERO {
            window.paint_quad(fill(band, dark));
        }
    }
    window.paint_quad(outline(frame, white(), BorderStyle::Solid));
    for (x, y) in [(0., 0.), (0.5, 0.), (1., 0.), (0., 0.5), (1., 0.5), (0., 1.), (0.5, 1.), (1., 1.)] {
        let at = point(frame.left() + frame.size.width * x, frame.top() + frame.size.height * y);
        let dot = |long: f32| Bounds::centered_at(at, size(px(long), px(long)));
        // White alone is lost on a white picture.
        window.paint_quad(fill(dot(11.), black().opacity(0.5)).corner_radii(px(5.5)));
        window.paint_quad(fill(dot(9.), white()).corner_radii(px(4.5)));
    }
}

impl Render for Editor {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let tall = (f32::from(crate::platform::room(window).height) * 0.56).min(560. * crate::theme::scale());
        let (said, body) = match &self.state {
            State::Reading => (None, ui::spinner(20., c.muted_fg).into_any_element()),
            State::Failed(why) => (None, div().px(px(24.)).text_size(px(14.)).text_color(c.muted_fg).child(*why).into_any_element()),
            State::Open(open) => (Some(format!("{} \u{d7} {} px", open.crop.w, open.crop.h)), self.surface(open, cx).into_any_element()),
        };
        let ring = ui::ring_in(&c);
        col()
            .id("picture-editor")
            .role(Role::Dialog)
            .aria_label("Edit picture")
            .w_full()
            .child(
                row()
                    .h(px(50.))
                    .px(px(14.))
                    .gap(px(10.))
                    .border_b_1()
                    .border_color(c.border)
                    .child(icon(i!("crop"), 16., c.tint))
                    .child(div().flex_1().min_w_0().truncate().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(self.name.clone()))
                    .children(said.map(|said| div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(said)))
                    .child(key("picture-close", i!("x"), "Close").on_click(|_, window, cx| float::close(window, cx))),
            )
            .child(
                div()
                    .id("picture-stage")
                    .relative()
                    .flex()
                    .items_center()
                    .justify_center()
                    .w_full()
                    .h(gpui_kit::px(tall))
                    .overflow_hidden()
                    .bg(c.well)
                    .when(matches!(self.state, State::Open(_)), |d| {
                        d.aria_label("Crop: arrows move it, with Shift they size it")
                            .track_focus(&self.focus.clone().tab_stop(true))
                            .focus_visible(move |s| s.shadow(ring))
                            .on_key_down(cx.listener(Self::pressed))
                            .on_mouse_down(MouseButton::Left, cx.listener(|this, e: &MouseDownEvent, _, cx| {
                                this.take(false, e.position, cx);
                            }))
                    })
                    .child(body),
            )
            .child(self.tools(&c, cx))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    /// Every pixel is one of its own, so a part that is off by one is another picture.
    fn sample() -> DynamicImage {
        DynamicImage::ImageRgba8(image::RgbaImage::from_fn(7, 5, |x, y| image::Rgba([x as u8, y as u8, 9, 255])))
    }

    #[test]
    fn a_crop_stays_in_the_picture_and_is_never_lost() {
        let (whole, c) = ((200, 100), Crop { x: 50, y: 20, w: 100, h: 50 });
        assert_eq!(c.dragged(Grip::ALL, (500, -500), whole), Crop { x: 100, y: 0, w: 100, h: 50 });
        assert_eq!(c.dragged(Grip(-1, 0), (-500, 30), whole), Crop { x: 0, y: 20, w: 150, h: 50 });
        assert_eq!(c.dragged(Grip(-1, -1), (500, 500), whole), Crop { x: 134, y: 54, w: 16, h: 16 });
        assert_eq!(c.dragged(Grip(1, 1), (500, 500), whole), Crop { x: 50, y: 20, w: 150, h: 80 });
        // A picture smaller than the smallest crop is left as big as it is.
        assert_eq!(Crop::whole((8, 8)).dragged(Grip(1, 1), (-5, -5), (8, 8)), Crop::whole((8, 8)));
    }

    #[test]
    fn what_was_framed_stays_framed_however_it_is_turned() {
        let image = sample();
        for turns in [vec![Turn::Right], vec![Turn::Left], vec![Turn::Flip], vec![Turn::Flip, Turn::Right], vec![Turn::Right, Turn::Flip, Turn::Left, Turn::Left], vec![Turn::Right; 4]] {
            let (mut way, mut whole, mut crop) = (Way::default(), (7, 5), Crop { x: 1, y: 2, w: 4, h: 2 });
            let mut expected = cut(&image, way, crop);
            for turn in &turns {
                crop = turn.crop(crop, whole);
                way = way.then(*turn);
                if *turn != Turn::Flip {
                    whole = (whole.1, whole.0);
                }
                expected = turn.of(&expected);
            }
            assert_eq!(cut(&image, way, crop), expected, "{turns:?}");
        }
    }

    #[test]
    fn an_edge_is_taken_from_near_it_and_the_rest_moves_it_all() {
        let at = |x: f32, y: f32| point(gpui_kit::px(x), gpui_kit::px(y));
        let frame = Bounds::from_corners(at(100., 100.), at(300., 200.));
        assert_eq!(grip_at(frame, at(95., 104.), 10.), Some(Grip(-1, -1)));
        assert_eq!(grip_at(frame, at(200., 205.), 10.), Some(Grip(0, 1)));
        assert_eq!(grip_at(frame, at(200., 150.), 10.), Some(Grip::ALL));
        assert_eq!(grip_at(frame, at(80., 150.), 10.), None);
        // One that is small can still be moved.
        assert_eq!(grip_at(Bounds::from_corners(at(0., 0.), at(12., 12.)), at(6., 6.), 24.), Some(Grip::ALL));
    }

    #[test]
    fn a_photograph_stays_one_and_the_rest_are_png() {
        assert_eq!(named("IMG_1.JPG", true), ("IMG_1.JPG".into(), "image/jpeg"));
        assert_eq!(named("shot.PNG", false), ("shot.PNG".into(), "image/png"));
        assert_eq!(named("a.b.webp", false), ("a.b.png".into(), "image/png"));
        assert!(encoded(&sample(), true).unwrap().starts_with(&[0xff, 0xd8, 0xff]));
        let png = encoded(&sample(), false).unwrap();
        assert_eq!(image::load_from_memory(&png).unwrap(), sample());
    }
}
