//! The other half: an ACP client of an agent in this process. The command line
//! and the terminal UI speak the protocol a harness does, so there is one way
//! in and nothing they can do that a harness cannot.

use crate::env::AgentEnv;
use crate::error::RpcError;
use crate::rpc::{Answer, Dialect, Handler, Peer};
use crate::serve::{self, Local};
use crate::util::Json;
use futures::future::LocalBoxFuture;
use serde_json::{Value, json};
use std::rc::Rc;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

/// What the agent said, or wants.
pub enum Event {
    Update { session: String, update: Value },
    /// The runtime's own notifications: a hold, a retry, the background jobs.
    Note { method: String, params: Value },
    Ask(Question),
    Form(Question),
}

/// A request waiting on a person. Dropped, it answers as cancelled.
pub struct Question {
    pub params: Value,
    reply: oneshot::Sender<Value>,
}

impl Question {
    pub fn new(params: Value) -> (Self, oneshot::Receiver<Value>) {
        let (reply, answer) = oneshot::channel();
        (Self { params, reply }, answer)
    }
    pub fn answer(self, value: Value) {
        let _ = self.reply.send(value);
    }
    /// The agent no longer waits: the turn was stopped.
    pub fn gone(&self) -> bool {
        self.reply.is_closed()
    }
}

struct Inbox(mpsc::UnboundedSender<Event>);

impl Handler for Inbox {
    fn request(self: Rc<Self>, method: String, params: Value, cancel: CancellationToken) -> LocalBoxFuture<'static, Answer> {
        let (question, answer) = Question::new(params);
        let (event, dismissed) = match method.as_str() {
            "session/request_permission" => (Event::Ask(question), json!({ "outcome": { "outcome": "cancelled" } })),
            "elicitation/create" => (Event::Form(question), json!({ "action": "cancel" })),
            _ => return Box::pin(async move { Err(RpcError::method_not_found(&method)) }),
        };
        let _ = self.0.send(event);
        Box::pin(async move {
            tokio::select! {
                answer = answer => Ok(answer.unwrap_or(dismissed)),
                () = cancel.cancelled() => Ok(dismissed),
            }
        })
    }

    fn notification(self: Rc<Self>, method: String, mut params: Value) {
        let session = params.text("sessionId").unwrap_or_default().to_string();
        let _ = self.0.send(match params.get_mut("update").map(Value::take) {
            Some(update) => Event::Update { session, update },
            None => Event::Note { method, params },
        });
    }
}

pub struct Client {
    peer: Rc<Peer>,
    local: Local,
    /// What the agent answered `initialize` with.
    pub offers: Value,
}

impl Client {
    /// Start an agent and shake hands with it.
    pub async fn open(
        env: AgentEnv, capabilities: Value, log: impl Fn(&str) + Send + 'static,
    ) -> Result<(Self, mpsc::UnboundedReceiver<Event>), String> {
        let (local, to_agent, from_agent) = serve::local(env, log).map_err(|err| err.to_string())?;
        let peer = Peer::new(to_agent, Dialect::Acp);
        let (inbox, events) = mpsc::unbounded_channel();
        tokio::task::spawn_local(peer.clone().serve(from_agent, Rc::new(Inbox(inbox))));
        let offers = peer.request("initialize", json!({ "protocolVersion": 1, "clientCapabilities": capabilities })).await;
        match offers {
            Ok(offers) => Ok((Self { peer, local, offers }, events)),
            // An agent that never got going says why itself.
            Err(err) => Err(local.close().err().map_or_else(|| err.words(), |why| why.to_string())),
        }
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        self.peer.request(method, params).await.map_err(|err| err.words())
    }

    /// The peer, for a request that outlives the borrow.
    pub fn peer(&self) -> Rc<Peer> {
        self.peer.clone()
    }

    pub fn notify(&self, method: &str, params: Value) {
        self.peer.notify(method, params);
    }

    pub fn close(self) {
        self.peer.close();
        let _ = self.local.close();
    }
}
