//! Why something failed.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::fmt;

/// A failure of a model call, a tool or a turn. `name` is the class the
/// TypeScript runtime would have thrown: it is what a model reads in front of
/// the message, and what the retry rule looks at.
#[derive(Debug, Clone, Default)]
pub struct Failure {
    pub name: String,
    pub message: String,
    pub status: Option<u16>,
    pub headers: HashMap<String, String>,
    pub retryable: bool,
    /// The turn was cancelled; nothing went wrong.
    pub aborted: bool,
    pub cause: Option<String>,
}

impl Failure {
    pub fn new(message: impl Into<String>) -> Self {
        Self::named("Error", message)
    }
    pub fn named(name: &str, message: impl Into<String>) -> Self {
        Self { name: name.into(), message: message.into(), ..Self::default() }
    }
    pub fn aborted() -> Self {
        Self { aborted: true, ..Self::named("AbortError", "The turn was cancelled.") }
    }
    /// An API failure, retryable where the status says another try may work.
    pub fn api(message: impl Into<String>, status: u16, headers: HashMap<String, String>) -> Self {
        Self {
            status: Some(status),
            headers,
            retryable: matches!(status, 408 | 409 | 429) || status >= 500,
            ..Self::named("AI_APICallError", message)
        }
    }
    pub fn network(message: impl fmt::Display) -> Self {
        Self { retryable: true, ..Self::named("AI_APICallError", format!("Cannot connect to API: {message}")) }
    }
    /// The message with what caused it, where the message does not say.
    pub fn text(&self) -> String {
        match &self.cause {
            Some(cause) if !cause.is_empty() && !self.message.contains(cause.as_str()) => {
                format!("{}\n{cause}", self.message)
            }
            _ => self.message.clone(),
        }
    }
    /// What the model is told: the class, then the message.
    pub fn for_model(&self) -> String {
        format!("{}: {}", self.name, self.message)
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<RpcError> for Failure {
    fn from(err: RpcError) -> Self {
        Self::new(err.words())
    }
}

/// A JSON-RPC error, as ACP and MCP both carry it.
#[derive(Debug, Clone)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl RpcError {
    pub fn invalid_params(why: impl Into<String>) -> Self {
        Self { code: -32602, message: "Invalid params".into(), data: Some(Value::String(why.into())) }
    }
    pub fn session_not_found(id: &str) -> Self {
        Self { code: -32002, message: "Resource not found".into(), data: Some(json!({ "sessionId": id })) }
    }
    pub fn method_not_found(method: &str) -> Self {
        Self {
            code: -32601,
            message: format!("\"Method not found\": {method}"),
            data: Some(json!({ "method": method })),
        }
    }
    pub fn internal(details: impl Into<String>) -> Self {
        Self { code: -32603, message: "Internal error".into(), data: Some(json!({ "details": details.into() })) }
    }
    pub fn closed() -> Self {
        Self { code: -32000, message: "the connection is closed".into(), data: None }
    }
    pub fn to_json(&self) -> Value {
        let mut error = json!({ "code": self.code, "message": self.message });
        if let Some(data) = &self.data {
            error["data"] = data.clone();
        }
        error
    }
    pub fn from_json(error: &Value) -> Self {
        Self {
            code: error["code"].as_i64().unwrap_or(-32603),
            message: error["message"].as_str().unwrap_or("unknown error").into(),
            data: error.get("data").cloned(),
        }
    }
    /// The cause where there is one: "Internal error" alone says nothing.
    pub fn words(&self) -> String {
        match self.data.as_ref() {
            Some(Value::String(why)) => format!("{}: {why}", self.message),
            Some(data) => match data.get("details").and_then(Value::as_str) {
                Some(details) if !details.is_empty() => details.into(),
                _ => self.message.clone(),
            },
            None => self.message.clone(),
        }
    }
}
