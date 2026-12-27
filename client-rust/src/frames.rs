//! How often the window is drawn and what a frame costs, as it happens. It counts on every target and
//! whatever is going on: the screen's own beat is followed without drawing anything for it.
//!
//! Writing the count is a frame too, twice a second. When that is the only one, the app is at rest.

use crate::{
    i,
    prefs,
    theme::{MONO, px},
    ui::icon,
};
use gpui_kit::{prelude::FluentBuilder, *};
use std::time::Duration;
use web_time::Instant;

const EVERY: f32 = 0.5;
const WIDE: f32 = 212.;
const TALL: f32 = 78.;
const LINE: f32 = 16.;
/// The least there is between it and the window's edge.
const AIR: f32 = 4.;

/// Half a second of frames.
#[derive(Clone, Debug, Default, PartialEq)]
struct Count {
    screen: f32,
    app: f32,
    draw: (f32, f32),
    present: (f32, f32),
}

/// The middle one and the longest, in milliseconds.
fn typical(mut times: Vec<f32>) -> (f32, f32) {
    times.sort_by(f32::total_cmp);
    (times.get(times.len() / 2).copied().unwrap_or(0.), times.last().copied().unwrap_or(0.))
}

fn count(beats: u32, seconds: f32, frames: &[(Duration, Duration)]) -> Count {
    let ms = |d: Duration| d.as_secs_f32() * 1000.;
    Count {
        screen: beats as f32 / seconds,
        app: if frames.len() > 1 { frames.len() as f32 / seconds } else { 0. },
        draw: typical(frames.iter().map(|f| ms(f.0)).collect()),
        present: typical(frames.iter().map(|f| ms(f.1)).collect()),
    }
}

/// The nearest place to `at` where all of a box this size is on the page, between what covers its ends.
fn within(at: (f32, f32), size: (f32, f32), view: (f32, f32), covered: (f32, f32)) -> (f32, f32) {
    let keep = |v: f32, from: f32, to: f32| v.min(to).max(from);
    (keep(at.0, AIR, view.0 - size.0 - AIR), keep(at.1, covered.0 + AIR, view.1 - covered.1 - size.1 - AIR))
}

/// What holds it, and how far into the box it took hold.
struct Hold {
    finger: bool,
    grab: Point<Pixels>,
}

#[derive(Default)]
pub struct Frames {
    /// Where it was drawn, and where it is being taken.
    at: Point<Pixels>,
    hold: Option<Hold>,
    running: bool,
    beats: u32,
    since: Option<Instant>,
    last: Option<Count>,
    /// What the phone gives the app, and what its screen is set to: only the Android app knows.
    phone: Option<(f32, f32)>,
}

impl Frames {
    /// A performance test counts the same frames, and this would take them from it.
    fn wanted(cx: &App) -> bool {
        prefs::get(cx).frame_times && !crate::perf::running()
    }

    fn beat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !Self::wanted(cx) {
            window.watch_frames(false);
            *self = Self::default();
            cx.notify();
            return;
        }
        let now = Instant::now();
        let since = *self.since.get_or_insert(now);
        let seconds = (now - since).as_secs_f32();
        if seconds > 0. {
            self.beats += 1;
        }
        if seconds >= EVERY {
            let count = count(self.beats, seconds, &window.take_frames());
            log::debug!("{count:?}");
            self.last = Some(count);
            #[cfg(any(target_family = "wasm", target_os = "android"))]
            {
                self.phone = crate::web::phone();
            }
            (self.beats, self.since) = (0, Some(now));
            cx.notify();
        }
        cx.on_next_frame(window, Self::beat);
    }

    fn take(&mut self, finger: bool, at: Point<Pixels>) {
        self.hold = Some(Hold { finger, grab: at - self.at });
    }

    fn carry(&mut self, finger: bool, at: Point<Pixels>, cx: &mut Context<Self>) {
        if let Some(hold) = self.hold.as_ref().filter(|h| h.finger == finger) {
            self.at = at - hold.grab;
            cx.notify();
        }
    }

    fn drop(&mut self, finger: bool, cx: &mut Context<Self>) {
        if self.hold.take_if(|h| h.finger == finger).is_some() {
            let at = (f32::from(self.at.x), f32::from(self.at.y));
            cx.defer(move |cx| prefs::update(cx, |p| p.frame_place = Some(at)));
        }
    }

    /// A mouse is followed wherever it goes once it has hold. A finger's drag has to be claimed as it
    /// lands, or it scrolls what is underneath.
    fn grip(cx: &Context<Self>) -> impl IntoElement + use<> {
        let this = cx.entity();
        canvas(
            |bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal),
            move |_, hitbox, window, _| {
                let on = this.clone();
                window.on_mouse_event(move |e: &TouchDragEvent, phase, window, cx| {
                    if !phase.bubble() {
                        return;
                    }
                    if e.phase == TouchPhase::Started {
                        if window.default_prevented() || !hitbox.is_hovered(window) {
                            return;
                        }
                        window.prevent_default();
                        on.update(cx, |t, _| t.take(true, e.start_position));
                    } else if on.read(cx).hold.as_ref().is_none_or(|h| !h.finger) {
                        return;
                    }
                    cx.stop_propagation();
                    on.update(cx, |t, cx| match e.phase {
                        TouchPhase::Started | TouchPhase::Moved => t.carry(true, e.position, cx),
                        TouchPhase::Ended | TouchPhase::Cancelled => t.drop(true, cx),
                    });
                });
                let on = this.clone();
                window.on_mouse_event(move |e: &MouseMoveEvent, phase, _, cx| {
                    if phase == DispatchPhase::Capture && on.read(cx).hold.as_ref().is_some_and(|h| !h.finger) {
                        // Let go outside the window, it was never said.
                        on.update(cx, |t, cx| if e.pressed_button.is_some() { t.carry(false, e.position, cx) } else { t.drop(false, cx) });
                    }
                });
                window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                    if phase == DispatchPhase::Capture {
                        this.update(cx, |t, cx| t.drop(false, cx));
                    }
                });
            },
        )
        .absolute()
        .inset_0()
    }
}

impl Render for Frames {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let on = Self::wanted(cx);
        if on && !self.running {
            self.running = true;
            window.watch_frames(true);
            cx.on_next_frame(window, Self::beat);
        }
        let n = self.last.clone().unwrap_or_default();
        let line = |name: &'static str, value: String, most: String| {
            div().flex().child(div().w(px(56.)).opacity(0.65).child(name)).child(div().w(px(64.)).text_right().child(value)).child(div().w(px(72.)).text_right().opacity(0.65).child(most))
        };
        let took = |name, (usual, most): (f32, f32)| line(name, format!("{usual:.1} ms"), format!("max {most:.1}"));
        let phone = self.phone;
        let tall = if phone.is_some() { TALL + LINE } else { TALL };
        let covered = crate::platform::covered(window);
        let view = window.viewport_size();
        let view = (f32::from(view.width), f32::from(view.height));
        let size = (f32::from(px(WIDE)), f32::from(px(tall)));
        let asked = match self.hold {
            Some(_) => (f32::from(self.at.x), f32::from(self.at.y)),
            None => prefs::get(cx).frame_place.unwrap_or(((view.0 - size.0) / 2., covered.0 + f32::from(px(52.)))),
        };
        let (x, y) = within(asked, size, view, covered);
        self.at = point(gpui_kit::px(x), gpui_kit::px(y));
        let at = self.at;
        div().when(on, |d| {
            d.child(
                deferred(
                    div().absolute().left(at.x).top(at.y).child(
                        div()
                            .id("frames")
                            .relative()
                            .occlude()
                            .cursor_grab()
                            .on_mouse_down(MouseButton::Left, cx.listener(|t, e: &MouseDownEvent, window, cx| {
                                window.prevent_default();
                                cx.stop_propagation();
                                t.take(false, e.position);
                            }))
                            .w(px(WIDE))
                            .h(px(tall))
                            .px(px(10.))
                            .py(px(7.))
                            .rounded(px(10.))
                            .bg(black().opacity(0.8))
                            .text_color(white())
                            .font_family(MONO)
                            .text_size(px(11.))
                            .line_height(px(LINE))
                            .child(line("Screen", format!("{:.0} Hz", n.screen), String::new()))
                            .child(line("App", if n.app > 0. { format!("{:.0} fps", n.app) } else { "at rest".into() }, String::new()))
                            .when_some(phone, |d, (app, screen)| d.child(line("Phone", format!("{app:.0} Hz"), format!("mode {screen:.0}"))))
                            .child(took("Draw", n.draw))
                            .child(took("Present", n.present))
                            .child(Self::grip(cx))
                            // Over the grip and apart from it, or a tap here would be the start of a drag.
                            .child(
                                div()
                                    .id("frames-close")
                                    .role(Role::Button)
                                    .aria_label("Close frame times")
                                    .absolute()
                                    .top_0()
                                    .right_0()
                                    .size(px(34.))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .occlude()
                                    .cursor_pointer()
                                    .opacity(0.65)
                                    .hover(|s| s.opacity(1.))
                                    .on_mouse_down(MouseButton::Left, |_, window, cx| {
                                        window.prevent_default();
                                        cx.stop_propagation();
                                    })
                                    .on_click(|_, _, cx| prefs::update(cx, |p| p.frame_times = false))
                                    .child(icon(i!("x"), 14., white())),
                            ),
                    ),
                )
                .with_priority(1_000),
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn frame(draw: u64, present: u64) -> (Duration, Duration) {
        (Duration::from_millis(draw), Duration::from_millis(present))
    }

    #[test]
    fn half_a_second_is_told_as_a_rate() {
        let frames: Vec<_> = (0..29).map(|_| frame(6, 1)).chain([frame(20, 3)]).collect();
        let got = count(60, 0.5, &frames);
        assert_eq!((got.screen, got.app), (120., 60.));
        assert!((got.draw.0 - 6.).abs() < 0.01 && (got.draw.1 - 20.).abs() < 0.01 && (got.present.1 - 3.).abs() < 0.01, "{got:?}");
    }

    #[test]
    fn it_cannot_be_put_where_it_is_out_of_reach() {
        let put = |at| within(at, (212., 78.), (400., 800.), (30., 300.));
        assert_eq!(put((100., 200.)), (100., 200.));
        assert_eq!(put((-90., -90.)), (4., 34.));
        assert_eq!(put((900., 900.)), (184., 418.));
        // Too small a window for it still shows its corner, where it is taken hold of.
        assert_eq!(within((50., 50.), (212., 78.), (100., 60.), (0., 0.)), (4., 4.));
    }

    #[test]
    fn the_counts_own_frame_is_not_the_apps() {
        assert_eq!(count(30, 0.5, &[frame(5, 1)]).app, 0.);
        assert_eq!(count(30, 0.5, &[]).draw, (0., 0.));
    }
}
