//! JSON-RPC both ways over a pair of message channels.
//!
//! One peer serves ACP and MCP alike: each is JSON-RPC with requests in both
//! directions, and they differ only in how a request is called off.

use crate::error::RpcError;
use futures::future::LocalBoxFuture;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

pub type Answer = Result<Value, RpcError>;

pub trait Handler {
    /// `cancel` fires when the other side calls the request off, or goes away.
    fn request(self: Rc<Self>, method: String, params: Value, cancel: CancellationToken) -> LocalBoxFuture<'static, Answer>;
    fn notification(self: Rc<Self>, method: String, params: Value);
}

#[derive(Clone, Copy, PartialEq)]
pub enum Dialect {
    Acp,
    Mcp,
}

pub struct Peer {
    out: mpsc::UnboundedSender<Value>,
    dialect: Dialect,
    pending: RefCell<HashMap<u64, oneshot::Sender<Answer>>>,
    serving: RefCell<HashMap<String, CancellationToken>>,
    seq: Cell<u64>,
    pub closed: CancellationToken,
}

impl Peer {
    pub fn new(out: mpsc::UnboundedSender<Value>, dialect: Dialect) -> Rc<Self> {
        Rc::new(Self {
            out,
            dialect,
            pending: RefCell::default(),
            serving: RefCell::default(),
            seq: Cell::new(0),
            closed: CancellationToken::new(),
        })
    }

    /// False when nobody is there to be told.
    pub fn notify(&self, method: &str, params: Value) -> bool {
        !self.closed.is_cancelled()
            && self.out.send(json!({ "jsonrpc": "2.0", "method": method, "params": params })).is_ok()
    }

    pub async fn request(self: &Rc<Self>, method: &str, params: Value) -> Answer {
        self.start(method, params).answer().await
    }

    /// Send a request, and hold what waits for it. Dropped before the answer,
    /// it calls the request off.
    pub fn start(self: &Rc<Self>, method: &str, params: Value) -> Pending {
        let id = self.seq.get() + 1;
        self.seq.set(id);
        let (tx, rx) = oneshot::channel();
        if !self.closed.is_cancelled() {
            self.pending.borrow_mut().insert(id, tx);
            let _ = self.out.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        }
        Pending { peer: self.clone(), id, rx: Some(rx) }
    }

    /// Read until the other side goes away. Requests are answered as they
    /// finish; the first poll of each happens before the next message is read,
    /// so a cancel never overtakes the prompt it is for.
    pub async fn serve(self: Rc<Self>, mut incoming: mpsc::UnboundedReceiver<Value>, handler: Rc<dyn Handler>) {
        loop {
            let message = tokio::select! {
                biased;
                message = incoming.recv() => message,
                _ = self.closed.cancelled() => None,
            };
            let Some(message) = message else { break };
            self.receive(message, &handler);
            tokio::task::yield_now().await;
        }
        self.close();
    }

    pub fn close(&self) {
        self.closed.cancel();
        for (_, cancel) in self.serving.borrow_mut().drain() {
            cancel.cancel();
        }
        for (_, waiting) in self.pending.borrow_mut().drain() {
            let _ = waiting.send(Err(RpcError::closed()));
        }
    }

    fn receive(self: &Rc<Self>, message: Value, handler: &Rc<dyn Handler>) {
        let id = message.get("id").filter(|id| !id.is_null()).cloned();
        let method = message.get("method").and_then(Value::as_str).map(String::from);
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        match (method, id) {
            (Some(method), Some(id)) => {
                let cancel = CancellationToken::new();
                let key = id.to_string();
                self.serving.borrow_mut().insert(key.clone(), cancel.clone());
                let answer = handler.clone().request(method, params, cancel);
                let peer = self.clone();
                tokio::task::spawn_local(async move {
                    let reply = match answer.await {
                        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                        Err(error) => json!({ "jsonrpc": "2.0", "id": id, "error": error.to_json() }),
                    };
                    peer.serving.borrow_mut().remove(&key);
                    let _ = peer.out.send(reply);
                });
            }
            (Some(method), None) => {
                let (name, key) = self.cancellation();
                if method == name {
                    if let Some(cancel) = params.get(key).and_then(|id| self.serving.borrow().get(&id.to_string()).cloned()) {
                        cancel.cancel();
                    }
                } else {
                    handler.clone().notification(method, params);
                }
            }
            (None, Some(id)) => {
                let Some(waiting) = id.as_u64().and_then(|id| self.pending.borrow_mut().remove(&id)) else { return };
                let _ = waiting.send(match message.get("error") {
                    Some(error) => Err(RpcError::from_json(error)),
                    None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                });
            }
            (None, None) => {}
        }
    }

    fn cancellation(&self) -> (&'static str, &'static str) {
        match self.dialect {
            Dialect::Acp => ("$/cancel_request", "requestId"),
            Dialect::Mcp => ("notifications/cancelled", "requestId"),
        }
    }
}

pub struct Pending {
    peer: Rc<Peer>,
    pub id: u64,
    rx: Option<oneshot::Receiver<Answer>>,
}

impl Pending {
    pub async fn answer(mut self) -> Answer {
        self.wait().await
    }

    /// The answer, without giving up the right to call the request off.
    pub async fn wait(&mut self) -> Answer {
        let Some(rx) = self.rx.as_mut() else { return Err(RpcError::closed()) };
        let answer = rx.await.unwrap_or_else(|_| Err(RpcError::closed()));
        self.rx = None;
        answer
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        if self.rx.is_some() && self.peer.pending.borrow_mut().remove(&self.id).is_some() {
            let (method, key) = self.peer.cancellation();
            self.peer.notify(method, json!({ key: self.id }));
        }
    }
}
