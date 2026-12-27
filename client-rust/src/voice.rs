//! The microphone. One of us has it at a time: a voice note in a message box, or the assistant. What is
//! said comes back as words, from the server's voice model where there is one, else from the browser.

use crate::{
    i,
    net::{self, Server},
    ui::Glyph,
};
use std::{cell::Cell, rc::Rc};

#[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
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
#[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
#[derive(Clone)]
pub enum Heard {
    Audio(Rc<Clip>),
    Words(String),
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
    const FLOOR: f32 = 0.06;
    const LONG: i64 = 1_200;

    pub fn over(&mut self, level: f32, now: i64) -> bool {
        if level > Self::FLOOR {
            (self.heard, self.quiet) = (true, None);
            return false;
        }
        self.heard && now - *self.quiet.get_or_insert(now) >= Self::LONG
    }
}

#[cfg(any(target_family = "wasm", target_os = "android"))]
pub use crate::web::{buzz, can, chirp, cue, heard, hush, let_go, level, listen, motion_ask, motion_can, over, silent};

/// A desktop build has no recorder yet.
#[cfg(not(any(target_family = "wasm", target_os = "android")))]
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
    pub fn silent() -> Option<i64> {
        None
    }
    pub fn over() -> bool {
        false
    }
    pub async fn let_go() -> i64 {
        0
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
pub use none::*;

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
    fn only_a_pause_after_words_ends_it() {
        let mut p = Pause::default();
        assert!(!p.over(0., 0) && !p.over(0., 60_000), "nothing was said yet");
        assert!(!p.over(0.3, 61_000) && !p.over(0.01, 61_100) && !p.over(0.01, 62_200));
        assert!(!p.over(0.2, 62_250) && !p.over(0.01, 62_300), "a word in between starts it again");
        assert!(p.over(0.01, 63_500));
    }
}
