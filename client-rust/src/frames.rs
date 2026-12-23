//! How often the window is drawn and what a frame costs, as it happens. It counts on every target and
//! whatever is going on: the screen's own beat is followed without drawing anything for it.
//!
//! Writing the count is a frame too, twice a second. When that is the only one, the app is at rest.

use crate::{
    prefs,
    theme::{MONO, px},
};
use gpui_kit::{prelude::FluentBuilder, *};
use std::time::Duration;
use web_time::Instant;

const EVERY: f32 = 0.5;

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

#[derive(Default)]
pub struct Frames {
    running: bool,
    beats: u32,
    since: Option<Instant>,
    last: Option<Count>,
}

impl Frames {
    fn beat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !prefs::get(cx).frame_times {
            window.watch_frames(false);
            *self = Self::default();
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
            (self.beats, self.since) = (0, Some(now));
            cx.notify();
        }
        cx.on_next_frame(window, Self::beat);
    }
}

impl Render for Frames {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let on = prefs::get(cx).frame_times;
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
        let (above, _) = crate::platform::covered(window);
        // Over everything, and in nobody's way: it takes no pointer.
        div().when(on, |d| {
            d.child(
                deferred(
                    div().absolute().top(gpui_kit::px(above) + px(52.)).left_0().w_full().flex().justify_center().child(
                        div()
                            .px(px(10.))
                            .py(px(7.))
                            .rounded(px(10.))
                            .bg(black().opacity(0.8))
                            .text_color(white())
                            .font_family(MONO)
                            .text_size(px(11.))
                            .line_height(px(16.))
                            .child(line("Screen", format!("{:.0} Hz", n.screen), String::new()))
                            .child(line("App", if n.app > 0. { format!("{:.0} fps", n.app) } else { "at rest".into() }, String::new()))
                            .child(took("Draw", n.draw))
                            .child(took("Present", n.present)),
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
    fn the_counts_own_frame_is_not_the_apps() {
        assert_eq!(count(30, 0.5, &[frame(5, 1)]).app, 0.);
        assert_eq!(count(30, 0.5, &[]).draw, (0., 0.));
    }
}
