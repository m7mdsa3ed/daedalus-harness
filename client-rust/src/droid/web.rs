//! What `src/web.rs` does in a browser, under the same names so a call site is one for both, and what only a phone is asked for.

pub use super::files::{Pasting, decode_within, download, pasting, pick_files, pick_from, take_photo};
pub use super::notices::{phone_answer, phone_ask_covers_screen, phone_ask_fills_screen, phone_ask_notices, phone_covers_screen, phone_fills_screen, phone_live, phone_look, phone_notices, phone_opened, phone_take, phone_try_notice, phone_update, phone_updates, phone_want_notices, push_token};
pub use super::panels::Frame;
pub use super::sound::{buzz, can, chirp, cue, heard, hush, let_go, level, listen, motion_ask, motion_can, motion_on, motions, over, silent};

use super::bridge;
use futures::channel::mpsc::UnboundedReceiver;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

pub(super) static HIDDEN: AtomicBool = AtomicBool::new(false);
static KEYBOARD: AtomicU32 = AtomicU32::new(0);

/// Whether the app has been left.
pub fn page_hidden() -> bool {
    HIDDEN.load(Ordering::Relaxed)
}

/// Each time the app is left or come back to, and each time Java says `news`: a notification was tapped, or the
/// reader may have changed whether there are any.
pub fn phone_news() -> UnboundedReceiver<()> {
    bridge::listen(&["news", "visible"], |_| ())
}

/// Each press of Back. Every one is answered with `back_stay` or `back_leave`.
pub fn backs() -> UnboundedReceiver<()> {
    bridge::listen(&["back"], |_| ())
}

pub fn back_stay() {}

/// Put behind rather than finished, as Android does from an app's first page.
pub fn back_leave() {
    bridge::call("MainActivity", "leave", "", &[]);
}

/// How much of the window's foot the keyboard covers now, wherever it is on its way.
pub fn keyboard() -> Option<f32> {
    Some(f32::from_bits(KEYBOARD.load(Ordering::Relaxed)))
}

/// Each time it has moved, and whether it has gone for good.
pub fn keyboard_moves() -> UnboundedReceiver<bool> {
    bridge::listen(&["keyboard"], |said| {
        let (height, closed) = said.text.split_once(',').unwrap_or_default();
        KEYBOARD.store(height.parse::<f32>().unwrap_or_default().to_bits(), Ordering::Relaxed);
        closed == "true"
    })
}

/// The colour under the phone's bars, whose marks have to be read on it.
pub fn ground(color: gpui_kit::Hsla) {
    let color = gpui_kit::Rgba::from(color);
    bridge::call("MainActivity", "bars", "", &[color.r, color.g, color.b].map(|v| (v * 255.).round() as u8));
}

/// Takes the splash away once the app's first frame is on the screen. Said each time the shell draws.
pub fn drawn(window: &gpui_kit::Window) {
    static SAID: AtomicBool = AtomicBool::new(false);
    if window.viewport_size().width <= gpui_kit::px(0.) || SAID.swap(true, Ordering::Relaxed) {
        return;
    }
    // This frame may be shown at the end of the next one's turn, so it is the one after that which is sure.
    window.on_next_frame(|window, _| {
        window.on_next_frame(|_, _| {
            bridge::call("MainActivity", "drawn", "", &[]);
        })
    });
}

/// How often Android lets the app draw, and what the screen is set to. It counts only while somebody asks.
pub fn phone() -> Option<(f32, f32)> {
    let said = bridge::call("MainActivity", "rates", "", &[])?;
    let (app, screen) = said.split_once(',')?;
    Some((app.parse().ok()?, screen.parse().ok()?))
}
