//! Speaking with the assistant live. The server holds the model's socket and runs what it asks for
//! (server/src/helpers/assistant-live.ts, which lists what goes over this one); here are the microphone, the voice,
//! and what of both is seen.

use super::{Assistant, Ear, pages, spoken};
use crate::{
    builder::chat::Chat,
    dock::Current,
    net::{self, WsEvent, WsHandle},
    platform,
    route::Route,
    store::{Tone, store},
    voice::{self, Ears, Line},
};
use futures::StreamExt;
use gpui_kit::*;
use serde_json::{Value, json};

/// So long after the last word it is thinking, and not still being told.
const HUSH: i64 = 700;

pub struct Live {
    pub ws: WsHandle,
    line: Line,
    pub ready: bool,
    pub muted: bool,
    /// The answer that is being played, by the server's name for it.
    item: String,
    /// An answer has begun and is not over.
    pub turn: bool,
    pub speaking: bool,
    pub thinking: bool,
    /// When somebody was last heard.
    quiet: i64,
    /// How much of the answer was said: which piece of it, and how many bytes of that.
    pub said: (usize, usize),
    /// The answer was cut off, so the rest of it is not said.
    stopped: bool,
    /// What was said before this is another conversation's.
    pub from: usize,
    _work: Vec<Task<()>>,
}

/// Put what the person said in front of the answer to it, which may have begun already.
fn heard(chat: &mut Chat, id: &str, words: &str, before: &str) {
    if let Some(m) = chat.messages.iter_mut().find(|m| m["id"] == id) {
        m["parts"][0]["text"] = json!(words);
    } else if !words.is_empty() {
        let at = chat.messages.iter().position(|m| m["id"] == before).unwrap_or(chat.messages.len());
        chat.messages.insert(at, json!({"id": id, "role": "user", "parts": [{"type": "text", "text": words}]}));
    }
}

impl Assistant {
    /// What the person is looking at, for the assistant to know what "this" is.
    pub(super) fn looking(cx: &App) -> Value {
        let at = cx.try_global::<Current>().and_then(|d| d.0.read(cx).route().cloned());
        json!({
            "path": at.as_ref().map(Route::path),
            "title": at.as_ref().map(|r| r.label(store(cx).read(cx)).0),
            "sessionId": if let Some(Route::Thread(id)) = &at { Some(id) } else { None },
        })
    }

    /// The microphone is open: talk.
    pub(super) fn call(&mut self, line: Line, mut ears: Ears, window: &mut Window, cx: &mut Context<Self>) {
        let Some(server) = store(cx).read(cx).server().cloned() else { return self.hush(cx) };
        let (ws, mut events) = net::connect(server.socket_url("/assistant-live", &[]));
        let socket = cx.spawn_in(window, async move |this, cx| {
            while let Some(event) = events.next().await {
                if !this.update_in(cx, |this, window, cx| this.on_socket(event, window, cx)).unwrap_or(false) {
                    return;
                }
            }
        });
        let microphone = cx.spawn_in(window, async move |this, cx| {
            while let Some(piece) = ears.next().await {
                let going = this.update_in(cx, |this, window, cx| {
                    let Ear::Live(l) = &this.ear else { return false };
                    match piece {
                        Ok(sound) => l.ws.send_bytes(sound),
                        Err(why) => {
                            this.deaf(&why, window, cx);
                            false
                        }
                    }
                });
                if !going.unwrap_or(false) {
                    return;
                }
            }
        });
        let look = cx.spawn(async move |this, cx| {
            while this.update(cx, |this, cx| this.beat(cx)).unwrap_or(false) {
                platform::sleep(33, cx).await;
            }
        });
        self.chat.error = None;
        self.ear = Ear::Live(Live {
            ws,
            line,
            ready: false,
            muted: false,
            item: String::new(),
            turn: false,
            speaking: false,
            thinking: false,
            quiet: 0,
            said: (0, 0),
            stopped: false,
            from: self.chat.messages.len(),
            _work: vec![socket, microphone, look],
        });
        cx.notify();
    }

    /// Gives whether there is more to come.
    fn on_socket(&mut self, event: WsEvent, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let session = self.session.clone();
        let Ear::Live(l) = &mut self.ear else { return false };
        let event: Value = match event {
            WsEvent::Open => {
                l.ws.send(json!({"type": "start", "sessionId": session, "data": Self::looking(cx)}).to_string());
                return true;
            }
            WsEvent::Binary(sound) => {
                l.line.play(&sound);
                return true;
            }
            WsEvent::Text(text) => serde_json::from_str(&text).unwrap_or_default(),
            WsEvent::Closed { reason, .. } => {
                self.hung_up(if reason.is_empty() { "The connection to the assistant dropped." } else { &reason }, false, window, cx);
                return false;
            }
        };
        let text = |key: &str| event[key].as_str().unwrap_or_default().to_string();
        match event["type"].as_str().unwrap_or_default() {
            "ready" => {
                let rate = |key: &str, usual: u32| event[key].as_u64().map_or(usual, |n| n as u32);
                l.line.start(rate("inputRate", 16_000), rate("outputRate", 24_000));
                (l.ready, l.quiet) = (true, platform::now_ms());
                self.session = Some(text("sessionId"));
                voice::buzz(&[12]);
            }
            "audio" => {
                l.item = text("itemId");
                (l.said, l.stopped) = ((0, 0), false);
                l.line.next();
            }
            "interrupted" => self.cut_off(false),
            "said" => {
                // Words that still come are somebody speaking, however quiet the microphone finds them.
                l.quiet = platform::now_ms();
                heard(&mut self.chat, &text("id"), &text("text"), &text("before"));
                self.asked = true;
            }
            "chunk" => {
                let chunk = &event["chunk"];
                if chunk["type"] == "start" {
                    (l.turn, self.asked) = (true, true);
                    self.opened.clear();
                }
                let session = self.session.clone().unwrap_or_default();
                self.take(&session, chunk, cx);
            }
            "turn-end" => l.turn = false,
            "error" => {
                self.hung_up(&text("message"), event["quiet"] == true, window, cx);
                return false;
            }
            _ => return true,
        }
        self.follow();
        cx.notify();
        true
    }

    /// The conversation ended, and not because it was put away.
    fn hung_up(&mut self, why: &str, quiet: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.hush(cx);
        if quiet {
            store(cx).update(cx, |s, cx| s.toast(Tone::Info, "The assistant stopped listening", "Nobody spoke for a while.", cx));
        } else {
            self.chat.error = Some(why.to_string());
            voice::buzz(&[300]);
        }
        window.focus(&self.focus, cx);
        self.linger(cx);
        cx.notify();
    }

    /// Stop what is being said. The server is told how much of it was heard, and, where it did not say so itself,
    /// that there is to be no more of it.
    pub(super) fn cut_off(&mut self, tell: bool) {
        let Ear::Live(l) = &mut self.ear else { return };
        if tell {
            l.ws.send(json!({"type": "stop"}).to_string());
        }
        if let Some(ms) = l.line.cut() {
            l.ws.send(json!({"type": "heard", "itemId": l.item, "ms": ms}).to_string());
        }
        (l.speaking, l.stopped) = (false, true);
    }

    pub(super) fn mute(&mut self, cx: &mut Context<Self>) {
        if let Ear::Live(l) = &mut self.ear {
            l.muted = !l.muted;
            l.line.mute(l.muted);
        }
        cx.notify();
    }

    /// Something typed into a conversation that is spoken.
    pub(super) fn slip(&mut self, words: &str, cx: &mut Context<Self>) {
        let Ear::Live(l) = &mut self.ear else { return };
        l.ws.send(json!({"type": "text", "text": words}).to_string());
        self.chat.ask(platform::new_id(), words);
        self.asked = true;
        self.follow();
        cx.notify();
    }

    /// One look at who is speaking and how loud. Only what changes something that is written is drawn for.
    fn beat(&mut self, cx: &mut Context<Self>) -> bool {
        let last = self.chat.messages.last();
        let waits = last.is_some_and(|m| m["role"] == "user");
        let words = last.filter(|m| m["role"] == "assistant").and_then(spoken).unwrap_or_default().to_string();
        let count = self.chat.messages.len();
        let Ear::Live(l) = &mut self.ear else { return false };
        let now = platform::now_ms();
        let was = (l.speaking, l.thinking, l.said);
        let ear = if l.muted { 0. } else { l.line.ear() };
        l.speaking = l.line.left() > 0.;
        if l.speaking || ear > voice::Pause::FLOOR {
            l.quiet = now;
        }
        l.thinking = l.ready && !l.speaking && (waits && count > l.from || l.turn) && now - l.quiet > HUSH;
        let parts = pages::of(&words);
        l.said = if l.speaking { l.said.max(pages::until(&parts, l.line.part(), l.line.heard())) } else if l.turn || l.stopped { l.said } else { (parts.len() - 1, parts.last().map_or(0, |p| p.len())) };
        self.pulse.borrow_mut().loud = if l.speaking { l.line.mouth() } else { ear };
        let (now, fell) = ((l.speaking, l.thinking, l.said), was.0 && !l.speaking);
        if fell {
            self.linger(cx);
        }
        if was != now {
            cx.notify();
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn what_was_said_stands_in_front_of_its_answer() {
        let mut chat = Chat::default();
        let ids = |c: &Chat| c.messages.iter().map(|m| m["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        heard(&mut chat, "u1", "", "a1");
        assert!(chat.messages.is_empty(), "nothing was said yet");
        chat.take(&json!({"type": "start", "messageId": "a1"}));
        chat.take(&json!({"type": "text-start", "id": "t"}));
        heard(&mut chat, "u1", "Open", "a1");
        heard(&mut chat, "u1", "Open the board", "a1");
        // What is still being written goes on where it was.
        chat.take(&json!({"type": "text-delta", "id": "t", "delta": "Right away"}));
        heard(&mut chat, "u2", "Thanks", "a2");
        assert_eq!(ids(&chat), ["u1", "a1", "u2"]);
        assert_eq!(chat.messages[0]["parts"][0]["text"], "Open the board");
        assert_eq!(chat.messages[1]["parts"][0]["text"], "Right away");
    }
}
