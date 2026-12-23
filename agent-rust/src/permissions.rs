//! Asking before a tool does something.

use crate::error::{Failure, RpcError};
use crate::rpc::Peer;
use crate::session::{Mode, Session};
use crate::util::Json;
use serde_json::{Value, json};
use std::rc::Rc;

#[derive(Clone, Copy, PartialEq)]
pub enum Group {
    Edit,
    Execute,
    Mcp,
}

pub struct Ask<'a> {
    pub call: &'a str,
    pub tool: &'a str,
    pub title: String,
    pub kind: &'a str,
    pub input: Value,
}

pub const REJECTED: &str = "PermissionRejected";

fn rejected(title: &str) -> Failure {
    Failure::named(REJECTED, format!("The user rejected permission to run: {title}"))
}

fn options() -> Value {
    json!([
        { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
        { "optionId": "allow_always", "name": "Always allow", "kind": "allow_always" },
        { "optionId": "reject", "name": "Reject", "kind": "reject_once" },
        { "optionId": "reject_always", "name": "Always reject", "kind": "reject_always" },
    ])
}

/// Ask the client, unless the mode or a standing answer already says. "Always"
/// holds per tool for the life of the session.
pub async fn check(peer: &Rc<Peer>, session: &Session, group: Group, ask: Ask<'_>) -> Result<(), Failure> {
    if waved_through(session, group) || session.always_allow.borrow().contains(ask.tool) {
        return Ok(());
    }
    if session.always_reject.borrow().contains(ask.tool) {
        return Err(rejected(&ask.title));
    }
    let answer = request(peer, session, &ask, options()).await?;
    match answer.as_str() {
        "allow" => return Ok(()),
        "allow_always" => {
            session.always_allow.borrow_mut().insert(ask.tool.into());
            return Ok(());
        }
        "reject_always" => {
            session.always_reject.borrow_mut().insert(ask.tool.into());
        }
        _ => {}
    }
    Err(rejected(&ask.title))
}

fn waved_through(session: &Session, group: Group) -> bool {
    match session.mode.get() {
        Mode::Bypass => true,
        Mode::AcceptEdits => group == Group::Edit,
        _ => false,
    }
}

/* Raced against the turn's abort: once a turn is being torn down the client's
   answer may never come. */
async fn request(peer: &Rc<Peer>, session: &Session, ask: &Ask<'_>, options: Value) -> Result<String, Failure> {
    let abort = session.abort_token();
    if abort.is_cancelled() {
        return Err(rejected(&ask.title));
    }
    let params = json!({
        "sessionId": session.id,
        "toolCall": {
            "toolCallId": ask.call, "title": ask.title, "kind": ask.kind, "status": "pending", "rawInput": ask.input,
        },
        "options": options,
    });
    let answer: Result<Value, RpcError> = tokio::select! {
        answer = peer.request("session/request_permission", params) => answer,
        _ = abort.cancelled() => return Err(rejected(&ask.title)),
    };
    let answer = answer?;
    let outcome = &answer["outcome"];
    if outcome.text("outcome") == Some("cancelled") {
        session.cancel();
        return Err(rejected(&ask.title));
    }
    Ok(outcome.text("optionId").unwrap_or_default().into())
}
