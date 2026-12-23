//! Where a turn's news goes: to the client, to the session's log, or both.

use crate::goal::{self, Goal};
use crate::rpc::Peer;
use crate::store::Store;
use crate::util::uuid;
use serde_json::{Value, json};
use std::rc::Rc;

/// Sends `session/update`s and writes the same params into the session's log,
/// which is what `session/load` streams back.
#[derive(Clone)]
pub struct Emitter {
    pub peer: Rc<Peer>,
    pub store: Rc<Store>,
    pub session: String,
    /// A subagent's emitter addresses its updates to the child.
    pub child: Option<String>,
    /// False for a subagent whose client never asked to see one: its updates
    /// are only journaled.
    live: bool,
}

impl Emitter {
    pub fn new(peer: &Rc<Peer>, store: &Rc<Store>, session: &str) -> Self {
        Self { peer: peer.clone(), store: store.clone(), session: session.into(), child: None, live: true }
    }

    pub fn for_child(&self, child: &str, live: bool) -> Self {
        Self { child: Some(child.into()), live, ..self.clone() }
    }

    fn params(&self, update: Value) -> Value {
        json!({ "sessionId": self.child.as_ref().unwrap_or(&self.session), "update": update })
    }

    /// Said and journaled.
    pub fn update(&self, update: Value) {
        let params = self.params(update);
        self.store.append_update(&self.session, &params);
        if self.live {
            self.peer.notify("session/update", params);
        }
    }

    /// Journaled only: the client drew it itself, and a load has to say it.
    pub fn record(&self, update: Value) {
        self.store.append_update(&self.session, &self.params(update));
    }

    /// Said only: progress a reload has no use for.
    pub fn transient(&self, update: Value) {
        if self.live {
            self.peer.notify("session/update", self.params(update));
        }
    }

    /// The goal, whole. Persisted as state rather than journaled as an update:
    /// a load says the goal as it stands, not every change it went through.
    pub fn goal(&self, goal: Option<&Goal>) {
        self.store.set_goal(&self.session, goal);
        self.transient(goal::update(goal));
    }
}

/// A chunk of prose or thought, or of the user's own words.
pub fn chunk(kind: &str, text: &str, message_id: &str) -> Value {
    json!({ "sessionUpdate": kind, "content": { "type": "text", "text": text }, "messageId": message_id })
}

pub fn user_chunk(text: &str) -> Value {
    chunk("user_message_chunk", text, &uuid())
}

pub fn text_content(text: &str) -> Value {
    json!([{ "type": "content", "content": { "type": "text", "text": text } }])
}
