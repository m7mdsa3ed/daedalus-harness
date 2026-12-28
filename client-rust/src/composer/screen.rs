//! The screen on a message: a picture of it, or a recording that is watched before it is attached. What records
//! is `recorder`: a browser on the web and on Windows, and Android itself on a phone. The picture is the
//! browser's, and on Windows the system's own tool takes it. A phone has keys for it, and Linux and macOS have neither yet.

use super::Composer;
use crate::float::Menu;
use gpui_kit::*;

#[cfg(any(windows, target_family = "wasm", target_os = "android"))]
pub use page::{Recording, rows};

/// What the server takes of one file, less the piece that is still on its way when it is full.
#[cfg_attr(not(any(windows, target_family = "wasm", target_os = "android")), allow(dead_code))]
const MOST: u32 = 75 * 1024 * 1024 - 256 * 1024;
/// How sharp a recording can be, by what a second of it may take.
#[cfg_attr(not(any(windows, target_family = "wasm", target_os = "android")), allow(dead_code))]
const SHARPNESS: [(&str, u32); 3] = [("Compact", 600_000), ("Balanced", 1_500_000), ("Sharp", 4_000_000)];
#[cfg_attr(not(any(windows, target_family = "wasm", target_os = "android")), allow(dead_code))]
const RATES: [u32; 3] = [5, 15, 30];

/// How many minutes of a recording fit in one file. Its sound comes on top, so it is no more than that.
#[cfg_attr(not(any(windows, target_family = "wasm", target_os = "android")), allow(dead_code))]
fn minutes(bits: u32) -> u32 {
    ((MOST as f32 * 8. / bits.max(1) as f32) / 60.).round() as u32
}

#[cfg_attr(not(any(windows, target_family = "wasm", target_os = "android")), allow(dead_code))]
fn named(mime: &str, stamp: &str) -> String {
    format!("screen-recording-{stamp}.{}", if mime == "video/mp4" { "mp4" } else { "webm" })
}

#[cfg(not(any(windows, target_family = "wasm", target_os = "android")))]
pub fn rows(menu: Menu, _: &Entity<Composer>, _: &App) -> Menu {
    menu
}

#[cfg(not(any(windows, target_family = "wasm", target_os = "android")))]
impl Composer {
    pub(super) fn capturing(&mut self, _: &mut Window, _: &mut Context<Self>) -> Option<AnyElement> {
        None
    }
}

#[cfg(any(windows, target_family = "wasm", target_os = "android"))]
mod page {
    use super::*;
    use crate::{
        composer::activity::clock,
        float::{self, Item},
        i, platform,
        prefs::{self, Prefs},
        recorder::{self, Clip, Running, Take},
        store::{Tone, store},
        theme::{colors, px},
        ui::{self, Dim, Look, button, col, icon, key, row},
    };
    use gpui_kit::{
        component::slider::{Slider, SliderEvent, SliderState},
        prelude::FluentBuilder as _,
    };
    use std::rc::Rc;

    const NAME: &str = "screen-recording";

    /// A recording that runs, and since when. There is one for the whole app, so every thread's box can end it.
    pub struct Recording(Running, i64);

    impl Global for Recording {}

    fn shoots(menu: Menu, of: &Entity<Composer>, why: &'static str) -> Menu {
        let of = of.clone();
        menu.item(Item::new("Take a screenshot").glyph(i!("scan")).detail(why).disabled(!why.is_empty()).on_click(move |_, _, cx| of.update(cx, |this, cx| this.shoot(cx))))
    }

    pub fn rows(menu: Menu, of: &Entity<Composer>, cx: &App) -> Menu {
        let (shares, phone) = (recorder::can_share(), recorder::by_phone());
        // A phone's browser has no such thing, and nothing the reader does would bring it.
        if !shares && !phone && (cfg!(windows) || platform::coarse()) {
            return if cfg!(windows) { shoots(menu, of, "") } else { menu };
        }
        let why = if shares || phone { "" } else { "Only on a page that came over https" };
        // A phone has keys of its own for a picture of its screen.
        let menu = if phone { menu } else { shoots(menu, of, why) };
        if let Some(Recording(running, _)) = cx.try_global::<Recording>() {
            let running = running.clone();
            return menu.item(Item::new("Stop recording the screen").glyph(i!("square")).on_click(move |_, _, _| running.halt()));
        }
        let (records, can) = (of.clone(), why.is_empty());
        let p = prefs::get(cx);
        let sharp = SHARPNESS.iter().find(|s| s.1 == p.screen_bits).map_or("Compact", |s| s.0);
        menu.item(Item::new("Record the screen").glyph(i!("screen-share")).detail(why).disabled(!can).on_click(move |_, window, cx| records.update(cx, |this, cx| this.record(window, cx)))).when(can, |m| {
            m.page(Item::new("Recording settings").glyph(i!("sliders-horizontal")).value(sharp), move |menu, _, cx| {
                let p = prefs::get(cx);
                let set = |edit: fn(&mut Prefs, usize)| move |n: usize, _: &mut Window, cx: &mut App| prefs::update(cx, |p| edit(p, n));
                let menu = menu.width(300.).choice(None, "Quality", SHARPNESS.iter().map(|s| s.0.into()).collect(), SHARPNESS.iter().position(|s| s.1 == p.screen_bits), set(|p, n| p.screen_bits = SHARPNESS[n].1));
                let menu = if phone {
                    // Android draws its own frames, and lets one app hear another only where that one allows it.
                    menu.item(Item::new("Record the microphone").switch(p.screen_mic).on_click(|_, _, cx| prefs::update(cx, |p| p.screen_mic = !p.screen_mic)))
                } else {
                    menu.choice(None, "Frames a second", RATES.iter().map(|r| r.to_string().into()).collect(), RATES.iter().position(|r| *r == p.screen_fps), set(|p, n| p.screen_fps = RATES[n]))
                        .item(Item::new("Record sound").detail("Of what is shared, where that is offered").switch(p.screen_audio).on_click(|_, _, cx| prefs::update(cx, |p| p.screen_audio = !p.screen_audio)))
                };
                menu.note(None, format!("Up to about {} minutes fit in one file.", minutes(p.screen_bits)))
            })
        })
    }

    impl Composer {
        #[cfg(any(target_family = "wasm", target_os = "android"))]
        fn shoot(&mut self, cx: &mut Context<Self>) {
            // Asked for at once: the browser allows it for a press alone.
            let shot = recorder::shot();
            cx.spawn(async move |this, cx| {
                let shot = shot.await;
                let _ = this.update(cx, |this, cx| match shot {
                    Ok(Some(bytes)) => this.attach(format!("screenshot-{}.png", ui::time::file_stamp()), "image/png".into(), bytes, cx),
                    Ok(None) => {}
                    Err(error) => store(cx).update(cx, |s, cx| s.toast(Tone::Error, "Couldn't take the screenshot", &error, cx)),
                });
            })
            .detach();
        }

        /// The system's own tool leaves the picture on the clipboard, and says nothing when it is put away without one.
        #[cfg(windows)]
        fn shoot(&mut self, cx: &mut Context<Self>) {
            fn picture(cx: &App) -> Option<Image> {
                cx.read_from_clipboard()?.entries().iter().find_map(|entry| match entry {
                    ClipboardEntry::Image(image) => Some(image.clone()),
                    _ => None,
                })
            }
            let was = picture(cx).map(|image| image.id);
            cx.open_url("ms-screenclip:");
            cx.spawn(async move |this, cx| {
                for _ in 0..120 {
                    platform::sleep(500, cx).await;
                    let done = this.update(cx, |this, cx| {
                        let Some(image) = picture(cx).filter(|image| Some(image.id) != was) else { return false };
                        let name = format!("screenshot-{}.{}", ui::time::file_stamp(), image.format.extension());
                        this.attach(name, image.format.mime_type().into(), image.bytes, cx);
                        true
                    });
                    if done.unwrap_or(true) {
                        return;
                    }
                }
            })
            .detach();
        }

        /// It goes on until its key, the browser's own or the size of a file ends it, and is watched then.
        pub(super) fn record(&mut self, window: &mut Window, cx: &mut Context<Self>) {
            let p = prefs::get(cx);
            let sound = if recorder::by_phone() { p.screen_mic } else { p.screen_audio };
            let asked = recorder::record(p.screen_bits, p.screen_fps, sound, MOST, window, cx);
            cx.spawn_in(window, async move |this, cx| {
                let running = match asked.await {
                    Ok(Some(running)) => running,
                    Ok(None) => return,
                    Err(error) => {
                        let _ = this.update(cx, |_, cx| store(cx).update(cx, |s, cx| s.toast(Tone::Error, "Couldn't record the screen", &error, cx)));
                        return;
                    }
                };
                let began = this.update(cx, |this, cx| {
                    cx.set_global(Recording(running.clone(), platform::now_ms()));
                    this.count(running.clone(), cx);
                    cx.notify();
                });
                if began.is_err() {
                    running.halt();
                }
                let taken = running.taken().await;
                // Also when the box that started it is gone by now.
                let _ = cx.update(|_, cx| {
                    if cx.has_global::<Recording>() {
                        cx.remove_global::<Recording>();
                    }
                    cx.refresh_windows();
                });
                let _ = this.update_in(cx, |_, window, cx| {
                    match taken {
                        Ok((take, full)) => {
                            if full {
                                store(cx).update(cx, |s, cx| s.toast(Tone::Info, "The recording stopped", "It is as large as one file can be.", cx));
                            }
                            match take {
                                Some(take) => review(take, cx.entity().downgrade(), window, cx),
                                None => store(cx).update(cx, |s, cx| s.toast(Tone::Info, "Nothing was recorded", "", cx)),
                            }
                        }
                        Err(error) => store(cx).update(cx, |s, cx| s.toast(Tone::Error, "The recording was lost", &error, cx)),
                    }
                });
            })
            .detach();
        }

        /// The clock beside it counts.
        fn count(&self, running: Running, cx: &mut Context<Self>) {
            cx.spawn(async move |this, cx| {
                loop {
                    platform::sleep(500, cx).await;
                    match this.update(cx, |_, cx| {
                        // Whichever thread's box is looked at.
                        cx.refresh_windows();
                        cx.has_global::<Recording>()
                    }) {
                        Ok(true) => {}
                        Ok(false) => return,
                        // The box went while it ran, so nobody is left to end it.
                        Err(_) => return running.halt(),
                    }
                }
            })
            .detach();
        }

        /// The line over the box while the screen is recorded.
        pub(in crate::composer) fn capturing(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
            let Recording(running, since) = cx.try_global::<Recording>()?;
            let (running, since) = (running.clone(), *since);
            let c = colors(cx);
            let size = running.size();
            let line = row()
                .id("recording")
                .role(Role::Status)
                .aria_label("Recording the screen")
                .min_h(px(38.))
                .pl(px(14.))
                .pr(px(6.))
                .gap(px(10.))
                .text_size(px(13.))
                .child(ui::beat("recording-beat", 8., c.destructive))
                .child(div().flex_shrink_0().font_weight(FontWeight::MEDIUM).child("Recording the screen"))
                .child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(clock(platform::now_ms() - since)))
                .child(div().flex_1())
                .when(!ui::narrow(), |d| d.child(div().id("recording-size").w(px(80.)).tooltip(ui::tip_of(format!("{} of {}", ui::bytes(size), ui::bytes(MOST as u64)))).child(ui::meter("recording-part", size as f32 / MOST as f32, c.destructive, &c, window, cx))))
                .child(button("recording-stop", "Stop").look(Look::Danger).dim(Dim::Xs).glyph(i!("square")).on_click(move |_, _, _| running.halt()));
            Some(col().rounded(px(16.)).bg(c.popover).border_1().border_color(c.rim).overflow_hidden().shadow(ui::shadow_card(&c)).child(line).into_any_element())
        }
    }

    /// A recording before it is attached: watched, cut shorter, or without its sound. Put away, it is gone.
    struct Review {
        take: Take,
        clip: Rc<Clip>,
        /// How long it is, once the browser has found out, and what is kept of it.
        long: f32,
        kept: (f32, f32),
        slider: Option<Entity<SliderState>>,
        mute: bool,
        /// It is being made again.
        editing: bool,
        attaching: bool,
        of: WeakEntity<Composer>,
    }

    fn review(take: Take, of: WeakEntity<Composer>, window: &mut Window, cx: &mut App) {
        let view = cx.new(|cx| {
            cx.on_release(|_: &mut Review, _| recorder::edit_cancel()).detach();
            let clip = Clip::open(&take);
            let mut this = Review { take, clip, long: 0., kept: (0., 0.), slider: None, mute: false, editing: false, attaching: false, of };
            this.measure(cx);
            this
        });
        float::view(NAME, None, 720., view.into(), window, cx);
    }

    impl Review {
        /// A recording does not say how long it is, so the browser is made to look for its end.
        fn measure(&mut self, cx: &mut Context<Self>) {
            (self.slider, self.mute) = (None, false);
            let long = self.clip.long();
            cx.spawn(async move |this, cx| {
                let Some(long) = long.await.filter(|_| recorder::can_edit()) else { return };
                let _ = this.update(cx, |this, cx| {
                    (this.long, this.kept) = (long, (0., long));
                    let slider = cx.new(|_| SliderState::new().min(0.).max(long).step(0.1).default_value(0.0..long));
                    cx.subscribe(&slider, |this, _, event: &SliderEvent, cx| {
                        let SliderEvent::Change(value) = event else { return };
                        let next = (value.start(), value.end());
                        this.clip.keep(next.0, next.1);
                        // The end that is moved is shown, to see where the cut falls.
                        this.clip.seek(if next.0 != this.kept.0 { next.0 } else { next.1 });
                        this.kept = next;
                        cx.notify();
                    })
                    .detach();
                    this.slider = Some(slider);
                    cx.notify();
                });
            })
            .detach();
        }

        fn changed(&self) -> bool {
            self.slider.is_some() && (self.mute || self.kept.0 > 0.05 || self.kept.1 < self.long - 0.05)
        }

        fn edit(&mut self, cx: &mut Context<Self>) {
            self.clip.pause();
            self.editing = true;
            let made = recorder::edit(&self.take, self.kept, self.mute, prefs::get(cx).screen_bits);
            cx.spawn(async move |this, cx| {
                let made = made.await;
                let _ = this.update(cx, |this, cx| {
                    this.editing = false;
                    match made {
                        Ok(Some(take)) => {
                            this.clip = Clip::open(&take);
                            this.take = take;
                            this.measure(cx);
                        }
                        Ok(None) => {}
                        Err(error) => store(cx).update(cx, |s, cx| s.toast(Tone::Error, "Couldn't edit the recording", &error, cx)),
                    }
                    cx.notify();
                });
            })
            .detach();
            cx.spawn(async move |this, cx| {
                let mut on = true;
                while on {
                    platform::sleep(200, cx).await;
                    on = this
                        .update(cx, |this, cx| {
                            cx.notify();
                            this.editing
                        })
                        .unwrap_or(false);
                }
            })
            .detach();
        }

        fn attach(&mut self, window: &mut Window, cx: &mut Context<Self>) {
            self.attaching = true;
            let (take, of) = (self.take.clone(), self.of.clone());
            cx.spawn_in(window, async move |this, cx| {
                let bytes = take.bytes().await;
                let _ = this.update_in(cx, |this, window, cx| match bytes {
                    Ok(bytes) => {
                        let mime = take.mime();
                        let _ = of.update(cx, |composer, cx| composer.attach(named(&mime, &ui::time::file_stamp()), mime, bytes, cx));
                        window.defer(cx, float::close);
                    }
                    Err(error) => {
                        this.attaching = false;
                        store(cx).update(cx, |s, cx| s.toast(Tone::Error, "Couldn't attach the recording", &error, cx));
                        cx.notify();
                    }
                });
            })
            .detach();
            cx.notify();
        }
    }

    impl Render for Review {
        fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let c = colors(cx);
            let tall = (f32::from(platform::room(window).height) * 0.46).min(420. * crate::theme::scale());
            let (busy, changed) = (self.editing || self.attaching, self.changed());
            let at = |seconds: f32| format!("{}:{:02}", seconds as u32 / 60, seconds as u32 % 60);
            let tools = self.slider.clone().map(|slider| {
                col()
                    .gap(px(12.))
                    .px(px(16.))
                    .py(px(12.))
                    .text_size(px(13.))
                    .child(row().child(div().flex_1().child("Trim")).child(div().text_size(px(12.)).text_color(c.muted_fg).child(format!("{} to {}, {} kept", at(self.kept.0), at(self.kept.1), at(self.kept.1 - self.kept.0)))))
                    .child(Slider::new(&slider).disabled(busy).accessibility_label("The part that is kept"))
                    .child(row().child(div().flex_1().child("Without sound")).child(ui::Switch::new("recording-mute").checked(self.mute).disabled(busy).on_click(cx.listener(|this, on: &bool, _, cx| {
                        this.mute = *on;
                        this.clip.mute(*on);
                        cx.notify();
                    }))))
                    .when(self.editing, |d| d.child(ui::meter("recording-edit", recorder::edited_part(), c.tint, &c, window, cx)))
                    .child(
                        row()
                            .gap(px(12.))
                            .child(div().flex_1().min_w_0().text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).child("It is recorded again, so this takes as long as the part you keep."))
                            .child(if self.editing {
                                button("recording-cancel", "Cancel").look(Look::Outline).dim(Dim::Sm).on_click(|_, _, _| recorder::edit_cancel())
                            } else {
                                button("recording-apply", "Apply").look(Look::Secondary).dim(Dim::Sm).disabled(busy || !changed || self.kept.1 - self.kept.0 < 0.2).on_click(cx.listener(|this, _, _, cx| this.edit(cx)))
                            }),
                    )
            });
            col()
                .id(NAME)
                .role(Role::Dialog)
                .aria_label("Screen recording")
                .w_full()
                .child(
                    row()
                        .h(px(50.))
                        .px(px(14.))
                        .gap(px(10.))
                        .child(icon(i!("screen-share"), 16., c.tint))
                        .child(div().flex_1().min_w_0().truncate().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child("Screen recording"))
                        .child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(ui::bytes(self.take.size())))
                        .child(key("recording-close", i!("x"), "Discard").on_click(|_, window, cx| float::close(window, cx))),
                )
                // The browser plays it, over the canvas, and it is gone as soon as this starts to go.
                .child(div().w_full().h(gpui_kit::px(tall)).bg(black()).child(self.clip.draw(|| float::shows(NAME))))
                .children(tools)
                .child(
                    row()
                        .flex_wrap()
                        .justify_end()
                        .gap(px(8.))
                        .px(px(12.))
                        .py(px(10.))
                        .border_t_1()
                        .border_color(c.border)
                        .child(button("recording-discard", "Discard").look(Look::Ghost).dim(Dim::Md).disabled(busy).on_click(|_, window, cx| float::close(window, cx)))
                        .child(button("recording-again", "Record again").look(Look::Outline).dim(Dim::Md).disabled(busy).on_click(cx.listener(|this, _, window, cx| {
                            let _ = this.of.update(cx, |composer, cx| composer.record(window, cx));
                            window.defer(cx, float::close);
                        })))
                        .child(button("recording-attach", if changed { "Apply the edit first" } else { "Attach" }).look(Look::Primary).dim(Dim::Md).disabled(busy || changed).busy(self.attaching).on_click(cx.listener(|this, _, window, cx| this.attach(window, cx)))),
                )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_sharper_recording_is_a_shorter_one() {
        assert_eq!(SHARPNESS.map(|s| minutes(s.1)), [17, 7, 3]);
    }

    #[test]
    fn a_recording_is_named_for_what_the_browser_made() {
        assert_eq!(named("video/webm", "now"), "screen-recording-now.webm");
        assert_eq!(named("video/mp4", "now"), "screen-recording-now.mp4");
    }
}
