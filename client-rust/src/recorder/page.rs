//! The recorder of the web app and the Android app: this page's own browser.

use gpui_kit::*;
use std::rc::Rc;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen::prelude::wasm_bindgen(module = "/src/recorder/screen.js")]
extern "C" {
    fn clip_open(blob: &web_sys::Blob) -> u32;
    fn clip_place(id: u32, x: f32, y: f32, w: f32, h: f32, shown: bool);
    fn clip_close(id: u32);
    fn clip_long(id: u32) -> js_sys::Promise;
    fn clip_keep(id: u32, from: f32, to: f32);
    fn clip_seek(id: u32, at: f32);
    fn clip_mute(id: u32, on: bool);
    fn clip_pause(id: u32);
    fn clip_can() -> bool;
    fn clip_part() -> f32;
    fn clip_cancel();
    fn clip_edit(blob: &web_sys::Blob, from: f32, to: f32, mute: bool, bits: u32) -> js_sys::Promise;
    fn screen_can() -> bool;
    fn screen_phone() -> bool;
    fn screen_shot() -> js_sys::Promise;
    fn screen_record(bits: u32, fps: u32, audio: bool, most: u32) -> js_sys::Promise;
    fn screen_halt();
    fn screen_size() -> f64;
    fn screen_taken() -> js_sys::Promise;
}

fn refused(error: wasm_bindgen::JsValue) -> String {
    error.dyn_ref::<js_sys::Error>().map_or("The browser did not say why.".into(), |e| String::from(e.message()))
}

/// Whether this page can be shown the screen.
pub fn can_share() -> bool {
    screen_can()
}

/// Whether the Android app records, which has the microphone for a sound and picks its own frames.
pub fn by_phone() -> bool {
    screen_phone()
}

/// A picture of what the reader picks, as a PNG. Nothing when they pick nothing.
pub fn shot() -> impl Future<Output = Result<Option<Vec<u8>>, String>> {
    let shot = JsFuture::from(screen_shot());
    async move { shot.await.map(|made| made.dyn_ref::<js_sys::Uint8Array>().map(|b| b.to_vec())).map_err(refused) }
}

/// Start to record what the reader picks. Nothing when they pick nothing. It is asked for at once, because a
/// browser allows it for a press alone.
pub fn record(bits: u32, fps: u32, audio: bool, most: u32, _: &mut Window, _: &mut App) -> impl Future<Output = Result<Option<Running>, String>> + use<> {
    let began = JsFuture::from(screen_record(bits, fps, audio, most));
    async move { began.await.map(|on| on.is_truthy().then_some(Running)).map_err(refused) }
}

/// A recording that goes on.
#[derive(Clone)]
pub struct Running;

impl Running {
    /// End it. Whoever waits for what was `taken` has it then.
    pub fn halt(&self) {
        screen_halt();
    }

    pub fn size(&self) -> u64 {
        screen_size() as u64
    }

    /// What was recorded, once it has ended however it did, and whether that was because it was full.
    pub async fn taken(self) -> Result<(Option<Take>, bool), String> {
        let pair = js_sys::Array::from(&JsFuture::from(screen_taken()).await.map_err(refused)?);
        Ok((pair.get(0).dyn_into().ok().map(Take), pair.get(1).is_truthy()))
    }
}

/// A recording. The browser keeps it, and it is copied out only to be sent.
#[derive(Clone)]
pub struct Take(web_sys::Blob);

impl Take {
    pub fn size(&self) -> u64 {
        self.0.size() as u64
    }

    pub fn mime(&self) -> String {
        self.0.type_()
    }

    pub async fn bytes(&self) -> Result<Vec<u8>, String> {
        JsFuture::from(self.0.array_buffer()).await.map(|b| js_sys::Uint8Array::new(&b).to_vec()).map_err(refused)
    }
}

/// Whether this browser can cut a recording.
pub fn can_edit() -> bool {
    clip_can()
}

/// Make a recording again from a part of it. Nothing when that was cancelled.
pub fn edit(take: &Take, (from, to): (f32, f32), mute: bool, bits: u32) -> impl Future<Output = Result<Option<Take>, String>> + use<> {
    let made = JsFuture::from(clip_edit(&take.0, from, to, mute, bits));
    async move { made.await.map(|made| made.dyn_into().ok().map(Take)).map_err(refused) }
}

/// How far that has come, from 0 to 1.
pub fn edited_part() -> f32 {
    clip_part()
}

pub fn edit_cancel() {
    clip_cancel();
}

/// A recording with the keys to play it, which the browser lays over the canvas. It goes when it is let go of.
pub struct Clip(u32);

impl Clip {
    pub fn open(take: &Take) -> Rc<Self> {
        Rc::new(Self(clip_open(&take.0)))
    }

    /// How many seconds it is, and it plays from then on. Nothing when that cannot be found out.
    pub fn long(&self) -> impl Future<Output = Option<f32>> + use<> {
        let long = JsFuture::from(clip_long(self.0));
        async move { long.await.ok()?.as_f64().map(|n| n as f32) }
    }

    /// The part that is played.
    pub fn keep(&self, from: f32, to: f32) {
        clip_keep(self.0, from, to);
    }

    pub fn seek(&self, at: f32) {
        clip_seek(self.0, at);
    }

    pub fn mute(&self, on: bool) {
        clip_mute(self.0, on);
    }

    pub fn pause(&self) {
        clip_pause(self.0);
    }

    /// It stands where this is drawn, while `shown` says so.
    pub fn draw(self: &Rc<Self>, shown: fn() -> bool) -> impl IntoElement + use<> {
        let clip = self.clone();
        canvas(
            move |at, _, _| {
                let n = |p: Pixels| f32::from(p);
                clip_place(clip.0, n(at.origin.x), n(at.origin.y), n(at.size.width), n(at.size.height), shown());
            },
            |_, _, _, _| {},
        )
        .size_full()
    }
}

impl Drop for Clip {
    fn drop(&mut self) {
        clip_close(self.0);
    }
}
