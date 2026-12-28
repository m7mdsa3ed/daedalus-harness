//! Notifications and the app's own updates, which are Java's: `Notices.java` and `Updates.java`. The names and types
//! are `src/web.rs`'s.

use super::bridge;
use futures::{StreamExt, channel::mpsc::UnboundedReceiver};
use std::sync::atomic::{AtomicU64, Ordering};

/// How the update stands, as the JSON of `update::Said`.
pub fn phone_update() -> Option<String> {
    bridge::call("Updates", "state", "", &[])
}

pub fn phone_look() {
    bridge::call("Updates", "look", "", &[]);
}

pub fn phone_take() {
    bridge::call("Updates", "take", "", &[]);
}

/// Each time that has changed.
pub fn phone_updates() -> UnboundedReceiver<String> {
    bridge::listen(&["update"], |said| said.text.clone())
}

/// Whether the app may show notifications: "on", "ask" or "off".
pub fn phone_notices() -> Option<String> {
    bridge::call("Notices", "state", "", &[])
}

/// Has Android ask the reader, or opens its settings when it no longer would.
pub fn phone_ask_notices() {
    bridge::call("Notices", "ask", "", &[]);
}

pub fn phone_want_notices(kinds: &str) {
    bridge::call("Notices", "want", kinds, &[]);
}

pub fn phone_try_notice(title: &str, body: &str) {
    bridge::call("Notices", "tryOut", title, body.as_bytes());
}

/// Where the notification that was tapped leads. It is said once.
pub fn phone_opened() -> Option<String> {
    bridge::call("Notices", "opened", "", &[])
}

/// Whether Android lets an urgent one fill the screen (`Urgent.java`).
pub fn phone_fills_screen() -> Option<bool> {
    bridge::call("Notices", "fills", "", &[]).map(|said| said == "1")
}

/// Opens Android's setting for that.
pub fn phone_ask_fills_screen() {
    bridge::call("Notices", "askFills", "", &[]);
}

/// Whether it may also come up while the phone is in use.
pub fn phone_covers_screen() -> Option<bool> {
    bridge::call("Notices", "covers", "", &[]).map(|said| said == "1")
}

pub fn phone_ask_covers_screen() {
    bridge::call("Notices", "askCovers", "", &[]);
}

/// What the reader said to a request on the full screen, as `Notices.answer` writes it. It is said once.
pub fn phone_answer() -> Option<String> {
    bridge::call("Notices", "answered", "", &[])
}

/// Whether this draws the live card a server sends (`Notices.bar`).
pub fn phone_live() -> bool {
    true
}

/// This phone's address at the Firebase project a server named.
pub async fn push_token(config: String) -> Result<String, String> {
    static ASKED: AtomicU64 = AtomicU64::new(0);
    let id = ASKED.fetch_add(1, Ordering::Relaxed).to_string();
    // Before it is asked for: nothing is kept for one who was not listening.
    let mut answers = bridge::listen(&["token", "noToken"], |said| (said.text.clone(), said.kind == "token", String::from_utf8_lossy(&said.bytes).into_owned()));
    let none = || "Firebase did not answer.".to_string();
    bridge::call("Notices", "token", &id, config.as_bytes()).ok_or_else(none)?;
    while let Some((asked, given, said)) = answers.next().await {
        if asked == id {
            return if given { Ok(said) } else { Err(said) };
        }
    }
    Err(none())
}
