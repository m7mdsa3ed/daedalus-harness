//! The microphone, the app's own sounds, the vibrator and how the phone is moved. The Java half is `Sound.java`.
//! The names and types are `src/web.rs`'s. There is no speech recognition of the phone's own, as there was none in
//! the WebView: what is said is recorded, for the server's voice model.

use super::bridge;
use crate::{
    gesture::Sample,
    voice::{Clip, Heard},
};
use futures::{StreamExt as _, channel::mpsc::UnboundedReceiver};
use std::sync::{
    OnceLock,
    atomic::{AtomicUsize, Ordering},
};

/// Counts the notes that were ended, so that one ended while Android was still asking is not begun.
static ENDED: AtomicUsize = AtomicUsize::new(0);

fn java(method: &str, text: &str) -> Option<String> {
    bridge::call("Sound", method, text, &[])
}

fn is(method: &str) -> bool {
    java(method, "").as_deref() == Some("1")
}

/// Whether this phone can listen at all.
pub fn can() -> bool {
    static CAN: OnceLock<bool> = OnceLock::new();
    *CAN.get_or_init(|| is("can"))
}

/// Start to listen: a recording for the server.
pub async fn listen(record: bool) -> Result<(), String> {
    hush();
    if !record {
        return Err("This browser has no speech recognition. Pick a voice model in Settings, AI helpers.".into());
    }
    let mine = ENDED.load(Ordering::Relaxed);
    if !is("granted") {
        let mut answer = bridge::listen(&["microphone"], |said| said.text == "1");
        java("ask", "");
        if !answer.next().await.unwrap_or(false) {
            return Err("Microphone access was refused.".into());
        }
    }
    if ENDED.load(Ordering::Relaxed) != mine {
        return Ok(());
    }
    match java("record", "").as_deref() {
        Some("") => Ok(()),
        why => Err(why.unwrap_or("The microphone would not start.").into()),
    }
}

/// End it, and what was said.
pub async fn heard() -> Result<Heard, String> {
    ENDED.fetch_add(1, Ordering::Relaxed);
    let nothing = Heard::Words(String::new());
    let Some(at) = java("stop", "") else { return Ok(nothing) };
    let bytes = std::fs::read(&at);
    let _ = std::fs::remove_file(&at);
    let bytes = bytes.map_err(|error| format!("The recording could not be read: {error}"))?;
    if bytes.is_empty() {
        return Ok(nothing);
    }
    let mime = if at.ends_with(".ogg") { "audio/ogg" } else { "audio/mp4" };
    Ok(Heard::Audio(std::rc::Rc::new(Clip { bytes, mime: mime.into() })))
}

/// End it, and forget what was said.
pub fn hush() {
    ENDED.fetch_add(1, Ordering::Relaxed);
    java("drop", "");
}

/// How loud it is now, from 0 to 1.
pub fn level() -> Option<f32> {
    java("level", "")?.parse().ok()
}

/// How long ago the phone's own recognition last heard a phrase. There is none.
pub fn silent() -> Option<i64> {
    None
}

/// It ended by itself: the recorder failed, or the recording is as long as it may be.
pub fn over() -> bool {
    is("over")
}

/// Once a key that is down now comes up, or the app is left: how long it was down. It is listened for from the
/// call on, not from when the answer is first waited for.
pub fn let_go() -> impl Future<Output = i64> {
    let mut up = bridge::listen(&["letgo"], |said| said.text.parse().unwrap_or_default());
    java("hold", "");
    async move { up.next().await.unwrap_or_default() }
}

pub fn buzz(pattern: &[u32]) {
    if !pattern.is_empty() {
        java("buzz", &pattern.iter().map(u32::to_string).collect::<Vec<_>>().join(","));
    }
}

/// Each note by when it starts in seconds, its pitch, and how long it takes to die away: up in 10 ms and down again,
/// both exponentially, as the web's are.
fn play(notes: impl Iterator<Item = (f32, f32, f32)>) {
    const RATE: f32 = 48_000.;
    const LOUD: f32 = 0.12;
    const QUIET: f32 = 0.0001;
    const RISE: f32 = 0.01;
    let mut samples: Vec<f32> = Vec::new();
    for (start, pitch, fall) in notes {
        let from = (start * RATE) as usize;
        let length = ((fall + 0.01) * RATE) as usize;
        samples.resize(samples.len().max(from + length), 0.);
        for (n, sample) in samples[from..from + length].iter_mut().enumerate() {
            let t = n as f32 / RATE;
            let gain = if t < RISE { QUIET * (LOUD / QUIET).powf(t / RISE) } else { LOUD * (QUIET / LOUD).powf(((t - RISE) / (fall - RISE)).min(1.)) };
            *sample += gain * (std::f32::consts::TAU * pitch * t).sin();
        }
    }
    let bytes: Vec<u8> = samples.iter().flat_map(|v| ((v.clamp(-1., 1.) * f32::from(i16::MAX)) as i16).to_le_bytes()).collect();
    if !bytes.is_empty() {
        bridge::call("Sound", "play", "", &bytes);
    }
}

/// A few short tones, one after another, each by its pitch.
pub fn cue(notes: &[f32]) {
    play(notes.iter().enumerate().map(|(n, &pitch)| (n as f32 * 0.12, pitch, 0.18)));
}

/// A short tone, for somebody who is not looking.
pub fn chirp() {
    play(std::iter::once((0., 880., 0.06)));
}

/// How the phone is moved, while that is wanted and the app is in front.
pub fn motions() -> UnboundedReceiver<Sample> {
    bridge::listen(&["motion"], |said| {
        let mut read = said.text.split(',').map(|v| v.parse::<f64>().unwrap_or_default());
        let mut next = || read.next().unwrap_or_default();
        Sample { t: next(), push: [next() as f32, next() as f32, next() as f32], turn: next() as f32 }
    })
}

pub fn motion_on(yes: bool) {
    java("want", if yes { "1" } else { "0" });
}

pub fn motion_can() -> bool {
    static CAN: OnceLock<bool> = OnceLock::new();
    *CAN.get_or_init(|| is("sensors"))
}

/// Android asks nobody's leave to read it.
pub async fn motion_ask() -> bool {
    true
}
