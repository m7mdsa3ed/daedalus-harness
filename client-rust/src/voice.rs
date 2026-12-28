//! The microphone. One of us has it at a time: a voice note in a message box, or the assistant. What is
//! said comes back as words, from the server's voice model where there is one, else from the browser.

use crate::{
    i,
    net::{self, Server},
    store::store,
    ui::Glyph,
};
use futures::channel::mpsc::{UnboundedReceiver, unbounded};
use gpui_kit::App;
use std::{cell::Cell, rc::Rc};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Owner {
    Note,
    Assistant,
}

impl Owner {
    fn name(self) -> &'static str {
        match self {
            Owner::Note => "voice note",
            Owner::Assistant => "assistant",
        }
    }
}

thread_local! {
    static HOLDER: Cell<Option<Owner>> = const { Cell::new(None) };
}

pub fn holder() -> Option<Owner> {
    HOLDER.get()
}

/// Take the microphone, or hear who has it. Nobody ends what another is saying.
pub fn claim(me: Owner) -> Result<(), String> {
    match HOLDER.get().filter(|h| *h != me) {
        Some(other) => Err(format!("The microphone is in use by the {}", other.name())),
        None => {
            HOLDER.set(Some(me));
            Ok(())
        }
    }
}

pub fn release(me: Owner) {
    if HOLDER.get() == Some(me) {
        HOLDER.set(None);
    }
}

pub struct Clip {
    pub bytes: Vec<u8>,
    pub mime: String,
}

/// What was said: a recording for the server to read, or the browser's own words.
#[cfg_attr(not(any(windows, target_family = "wasm", target_os = "android")), allow(dead_code))]
#[derive(Clone)]
pub enum Heard {
    Audio(Rc<Clip>),
    Words(String),
}

/// Whether the server has a model to turn a recording into words. It is asked where that is not known yet.
pub fn model(cx: &mut App) -> impl Future<Output = bool> + use<> {
    picked("/api/transcription", true, cx)
}

/// Whether the server has a model that can be spoken with, and this device a way to.
pub fn live(cx: &mut App) -> impl Future<Output = bool> + use<> {
    let able = talks() && store(cx).read(cx).has("assistantLive");
    picked("/api/assistant-live", able, cx)
}

/// Whether a side job has a model.
fn picked(lane: &'static str, able: bool, cx: &mut App) -> impl Future<Output = bool> + use<> {
    let known = if able { crate::pages::fetch(lane, cx).map(|v| v["default"].is_object()) } else { Some(false) };
    let lookup = known.is_none().then(|| store(cx).update(cx, |s, cx| s.call("GET", lane, None, cx)));
    async move {
        match lookup {
            Some(call) => call.await.is_ok_and(|v| v["default"].is_object()),
            None => known.unwrap_or(false),
        }
    }
}

pub async fn transcribe(server: &Server, clip: &Clip) -> Result<String, String> {
    let answer = net::upload_to(server, "/api/transcribe", "voice-note".into(), clip.mime.clone(), clip.bytes.clone()).await;
    answer.map(|v| v["text"].as_str().unwrap_or_default().trim().to_string()).map_err(|e| e.to_string())
}

/// What the assistant's key wears, and what it is called: pressing it starts to listen where it can.
pub fn mark() -> (Glyph, &'static str) {
    if can() { (i!("audio-lines"), "Talk to the assistant") } else { (i!("sparkles"), "Assistant") }
}

/// A pause after something was said ends it.
#[derive(Default)]
pub struct Pause {
    heard: bool,
    quiet: Option<i64>,
}

impl Pause {
    pub const FLOOR: f32 = 0.06;
    const LONG: i64 = 1_200;

    pub fn over(&mut self, level: f32, now: i64) -> bool {
        if level > Self::FLOOR {
            (self.heard, self.quiet) = (true, None);
            return false;
        }
        self.heard && now - *self.quiet.get_or_insert(now) >= Self::LONG
    }
}

// ---- a conversation ----

/// What the microphone hears, piece by piece, as 16-bit samples of one channel, or why there is no more of it.
pub type Ears = UnboundedReceiver<Result<Vec<u8>, String>>;

/// The microphone and the voice of a conversation that is spoken. Both are closed with it. What each target does its
/// own way is its `Wire`: `open`, `start`, `play`, `silence`, `mute`, and how loud and how much of it there is.
pub struct Line {
    wire: Wire,
    /// How many milliseconds were given to be played, and how many of them before the answer that is played now.
    given: Cell<f32>,
    before: Cell<f32>,
    /// How many samples a second the voice has.
    rate: Cell<u32>,
}

impl Line {
    pub async fn open() -> Result<(Self, Ears), String> {
        let (tell, ears) = unbounded();
        let wire = Wire::open(tell).await?;
        Ok((Self { wire, given: Cell::new(0.), before: Cell::new(0.), rate: Cell::new(24_000) }, ears))
    }

    /// Hear at so many samples a second, and speak at so many.
    pub fn start(&self, input: u32, output: u32) {
        self.rate.set(output.max(1));
        self.wire.start(input, output);
    }

    /// What comes now is another answer.
    pub fn next(&self) {
        self.before.set(self.given.get());
    }

    pub fn play(&self, sound: &[u8]) {
        self.given.set(self.given.get() + (sound.len() / 2) as f32 * 1_000. / self.rate.get() as f32);
        self.wire.play(sound);
    }

    /// Say no more of it. Gives how many milliseconds of the last answer were heard, if one was being said.
    pub fn cut(&self) -> Option<f32> {
        let heard = (self.left() > 0.).then(|| self.heard());
        self.wire.silence();
        self.given.set(0.);
        self.before.set(0.);
        heard
    }

    /// How many milliseconds of the last answer were played.
    pub fn heard(&self) -> f32 {
        (self.given.get() - self.left() - self.before.get()).max(0.)
    }

    /// How far into the last answer it is, from 0 to 1.
    pub fn part(&self) -> f32 {
        self.heard() / (self.given.get() - self.before.get()).max(1.)
    }

    pub fn mute(&self, on: bool) {
        self.wire.mute(on);
    }
    /// How loud the microphone is, from 0 to 1.
    pub fn ear(&self) -> f32 {
        self.wire.ear()
    }
    /// How loud the voice is.
    pub fn mouth(&self) -> f32 {
        self.wire.mouth()
    }
    /// How many milliseconds are still to be said.
    pub fn left(&self) -> f32 {
        self.wire.left()
    }
}

#[cfg(target_family = "wasm")]
pub use crate::web::{Wire, talks, buzz, can, chirp, cue, heard, hush, let_go, level, listen, motion_ask, motion_can, over, silent};
#[cfg(target_os = "android")]
pub use crate::web::{buzz, can, chirp, cue, heard, hush, let_go, level, listen, motion_ask, motion_can, over, silent};

/// How often a second the sound is measured, which is what voice models hear with.
#[cfg(any(windows, test))]
const RATE: u32 = 16_000;

/// A file of these samples: one channel, 16 bits each.
#[cfg(any(windows, test))]
fn wav(samples: &[u8]) -> Vec<u8> {
    let long = samples.len() as u32;
    let mut file = Vec::with_capacity(44 + samples.len());
    file.extend(b"RIFF");
    file.extend((36 + long).to_le_bytes());
    file.extend(b"WAVEfmt ");
    file.extend(16u32.to_le_bytes());
    file.extend([1u16, 1].map(u16::to_le_bytes).concat());
    file.extend([RATE, RATE * 2].map(u32::to_le_bytes).concat());
    file.extend([2u16, 16].map(u16::to_le_bytes).concat());
    file.extend(b"data");
    file.extend(long.to_le_bytes());
    file.extend(samples);
    file
}

/// How loud these samples are, from 0 to 1, by the measure the web build has.
#[cfg(any(windows, test))]
fn loudness(samples: &[u8]) -> f32 {
    let count = (samples.len() / 2).max(1) as f32;
    let sum: f32 = samples.chunks_exact(2).map(|s| (i16::from_le_bytes([s[0], s[1]]) as f32 / 32_768.).powi(2)).sum();
    ((sum / count).sqrt() * 4.).min(1.)
}

#[cfg(windows)]
mod mic;
#[cfg(windows)]
pub use mic::*;

/// A desktop build that is not for Windows has no recorder yet.
#[cfg(not(any(windows, target_family = "wasm", target_os = "android")))]
mod none {
    pub fn can() -> bool {
        false
    }
    pub async fn listen(_: bool) -> Result<(), String> {
        Err("This app cannot record yet.".into())
    }
    pub async fn heard() -> Result<super::Heard, String> {
        Err("This app cannot record yet.".into())
    }
    pub fn hush() {}
    pub fn level() -> Option<f32> {
        None
    }
    pub fn over() -> bool {
        false
    }
    pub async fn let_go() -> i64 {
        0
    }
}
#[cfg(not(any(windows, target_family = "wasm", target_os = "android")))]
pub use none::*;

/// Linux, macOS and the Android app have no line to speak on yet: there the assistant records, and answers in text.
#[cfg(not(any(windows, target_family = "wasm")))]
mod mute {
    pub fn talks() -> bool {
        false
    }
    /// There is never one.
    pub enum Wire {}
    impl Wire {
        pub async fn open(_: futures::channel::mpsc::UnboundedSender<Result<Vec<u8>, String>>) -> Result<Self, String> {
            Err("This app cannot record yet.".into())
        }
        pub fn start(&self, _: u32, _: u32) {
            match *self {}
        }
        pub fn play(&self, _: &[u8]) {
            match *self {}
        }
        pub fn silence(&self) {
            match *self {}
        }
        pub fn mute(&self, _: bool) {
            match *self {}
        }
        pub fn ear(&self) -> f32 {
            match *self {}
        }
        pub fn mouth(&self) -> f32 {
            match *self {}
        }
        pub fn left(&self) -> f32 {
            match *self {}
        }
    }
}
#[cfg(not(any(windows, target_family = "wasm")))]
pub use mute::*;

/// What only a browser or a phone has.
#[cfg(not(any(target_family = "wasm", target_os = "android")))]
mod still {
    pub fn silent() -> Option<i64> {
        None
    }
    pub fn buzz(_: &[u32]) {}
    pub fn chirp() {}
    pub fn cue(_: &[f32]) {}
    pub fn motion_can() -> bool {
        false
    }
    pub async fn motion_ask() -> bool {
        false
    }
}
#[cfg(not(any(target_family = "wasm", target_os = "android")))]
pub use still::*;

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn one_has_the_microphone_at_a_time() {
        assert!(claim(Owner::Note).is_ok() && claim(Owner::Note).is_ok());
        assert_eq!(claim(Owner::Assistant), Err("The microphone is in use by the voice note".into()));
        release(Owner::Assistant);
        assert_eq!(holder(), Some(Owner::Note));
        release(Owner::Note);
        assert!(claim(Owner::Assistant).is_ok());
        release(Owner::Assistant);
    }

    #[test]
    fn a_recording_is_a_file_that_says_how_long_it_is() {
        let file = wav(&[1, 0, 2, 0]);
        assert_eq!((file.len(), &file[..4], &file[8..16], &file[36..40]), (48, &b"RIFF"[..], &b"WAVEfmt "[..], &b"data"[..]));
        let number = |at: usize| u32::from_le_bytes(file[at..at + 4].try_into().unwrap());
        assert_eq!((number(4), number(16), number(24), number(28), number(40)), (40, 16, 16_000, 32_000, 4));
        assert_eq!(file[20..24], [1, 0, 1, 0], "plain samples, one channel");
        assert_eq!(file[32..36], [2, 0, 16, 0], "two bytes, 16 bits");
    }

    #[test]
    fn silence_is_nothing_and_a_shout_is_all_of_it() {
        let tone = |v: i16| v.to_le_bytes().repeat(480);
        assert_eq!((loudness(&[]), loudness(&tone(0)), loudness(&tone(i16::MIN))), (0., 0., 1.));
        assert!((loudness(&tone(1_638)) - 0.2).abs() < 0.001);
    }

    #[test]
    fn only_a_pause_after_words_ends_it() {
        let mut p = Pause::default();
        assert!(!p.over(0., 0) && !p.over(0., 60_000), "nothing was said yet");
        assert!(!p.over(0.3, 61_000) && !p.over(0.01, 61_100) && !p.over(0.01, 62_200));
        assert!(!p.over(0.2, 62_250) && !p.over(0.01, 62_300), "a word in between starts it again");
        assert!(p.over(0.01, 63_500));
    }
}
