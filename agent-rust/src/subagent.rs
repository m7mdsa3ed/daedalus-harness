//! A subagent: a step loop inside a tool call, in the same process and
//! directory, with the parent's permissions.
//!
//! Its conversation is kept in the parent's log step by step, so one that
//! failed or was stopped picks up from its last whole step.

use crate::engine::{self, Driver, Run};
use crate::error::Failure;
use crate::messages::{one_result_per_call, settled, user};
use crate::metering::Meter;
use crate::provider::{Call, Request};
use crate::store::SubagentEntry;
use crate::tools::Rt;
use crate::trace::Section;
use crate::turn::{MAX_RETRIES, prefix, retriable, retry_delay};
use crate::updates::user_chunk;
use crate::util::{chars, clip, head, uuid};
use futures::future::LocalBoxFuture;
use serde_json::{Value, json};
use std::cell::RefCell;
use tokio_util::sync::CancellationToken;

const REPORT_LIMIT: usize = 32_000;

pub struct Brief {
    pub name: String,
    pub prompt: String,
    /// The tool call that asked.
    pub call: String,
    /// A saved child to go on with, by id or name.
    pub existing: Option<String>,
    pub model: Option<String>,
    pub role: Option<String>,
}

struct Child<'a> {
    rt: &'a Rt,
    id: &'a str,
    abort: &'a CancellationToken,
    /// This attempt's own bill, for the child's card.
    meter: Meter,
    sections: Vec<Section>,
    /// What this attempt has kept so far.
    kept: RefCell<Vec<Value>>,
}

impl Driver for Child<'_> {
    /// Held with its parent: a root that waits while its children spend is
    /// not paused.
    fn boundary(&self) -> LocalBoxFuture<'_, Result<Vec<Value>, Failure>> {
        Box::pin(async { self.rt.session.gate(self.abort).await.map(|()| Vec::new()) })
    }
    fn stop(&self) -> bool {
        false
    }
    fn called(&self, call: &Call, request: &Request) {
        let books = &self.rt.books;
        self.meter.record(call);
        // A subagent's spend is the turn's.
        books.meter.record(call);
        self.rt.emit.update(books.tracer.record(call, request, "subagent", Some(self.id), &self.sections));
    }
    fn stepped(&self, messages: &[Value]) {
        let messages = one_result_per_call(messages.to_vec());
        if settled(&messages) == messages.len() {
            self.rt.agent.store.append_subagent_messages(&self.rt.session.id, self.id, &messages);
            self.kept.borrow_mut().extend(messages);
        }
    }
}

pub async fn run(parent: &Rt, brief: Brief) -> Result<String, Failure> {
    let (session, store) = (&parent.session, &parent.agent.store);
    let existing = match &brief.existing {
        None => None,
        Some(wanted) => Some(
            store
                .subagent(&session.id, wanted)
                .ok_or_else(|| Failure::new(format!("No saved subagent named or identified by '{wanted}'.")))?,
        ),
    };
    let entry = SubagentEntry {
        id: existing.as_ref().map_or_else(uuid, |e| e.id.clone()),
        name: existing.as_ref().map_or(brief.name, |e| e.name.clone()),
        task: existing.as_ref().map_or_else(|| brief.prompt.clone(), |e| e.task.clone()),
        status: "running".into(),
        // A follow-up runs where the child was started.
        model: brief.model.or(existing.as_ref().and_then(|e| e.model.clone())).or_else(|| Some(session.model())),
        role: existing.as_ref().and_then(|e| e.role.clone()).or(brief.role),
        messages: Vec::new(),
    };
    if !store.claim_subagent(&session.id, &entry.id) {
        return Err(Failure::new(format!(
            "Subagent '{}' is already running; wait for it to stop before messaging it.", entry.name
        )));
    }
    if existing.is_some() {
        store.set_subagent_status(&session.id, &entry.id, "running");
    } else {
        store.create_subagent(&session.id, &entry);
    }
    let announces = parent.agent.claims(&["subagents"]);
    let say = |mut update: Value| {
        if announces {
            update["sessionUpdate"] = "subagent_update".into();
            update["sessionId"] = entry.id.as_str().into();
            parent.emit.update(update);
        }
    };
    /* The first of these for an unknown child is its announcement, so every
       launch says the whole of it: a client that has forgotten the child still
       gets one. */
    let mut meta = json!({ "parentToolUseId": brief.call, "model": entry.model, "prompt": entry.task });
    if let Some(role) = &entry.role {
        meta["role"] = role.as_str().into();
    }
    say(json!({
        "title": entry.name, "description": clip(&entry.task, 500), "state": { "state": "running" },
        "cwd": session.cwd, "_meta": { "daedalus": meta },
    }));

    let abort = session.abort_token();
    let history = existing.map(|e| e.messages).unwrap_or_default();
    let result = work(parent, &entry, history, &brief.prompt, announces, &abort).await;
    let (status, state) = match &result {
        Ok(_) => ("completed", json!({ "state": "idle", "stopReason": "end_turn" })),
        Err(_) if abort.is_cancelled() => ("stopped", json!({ "state": "idle", "stopReason": "cancelled" })),
        Err(err) => (
            "failed",
            json!({ "state": "idle", "stopReason": "error", "error": { "code": -32603, "message": err.message } }),
        ),
    };
    store.set_subagent_status(&session.id, &entry.id, status);
    say(json!({ "state": state }));
    store.release_subagent(&session.id, &entry.id);
    result
}

async fn work(
    parent: &Rt, entry: &SubagentEntry, mut messages: Vec<Value>, prompt: &str, announces: bool, abort: &CancellationToken,
) -> Result<String, Failure> {
    let (session, store) = (&parent.session, &parent.agent.store);
    let rt = Rt { emit: parent.emit.for_child(&entry.id, announces), subagent: true, ..parent.clone() };
    let first = user(prompt);
    store.append_subagent_messages(&session.id, &entry.id, std::slice::from_ref(&first));
    messages.push(first);
    rt.emit.record(user_chunk(prompt));
    let model = entry.model.clone().unwrap_or_default();
    let mut attempt = 0;
    loop {
        let (tools, sections, system) = prefix(&rt);
        let child = Child { rt: &rt, id: &entry.id, abort, meter: Meter::default(), sections, kept: RefCell::default() };
        rt.books.tracer.begin("subagent", Some(&entry.id));
        let outcome = engine::run(Run {
            rt: &rt,
            tools: &tools,
            request: Request {
                model: model.clone(),
                system: Some(system),
                effort: session.effort.get(),
                max_output: rt.agent.env.max_output_tokens,
                thread: Some(session.id.clone()),
                ..Request::default()
            },
            messages: messages.clone(),
            abort: abort.clone(),
            driver: &child,
            announces,
        })
        .await;
        if let Some(usage) = child.meter.usage().filter(|_| announces) {
            parent.emit.update(json!({
                "sessionUpdate": "_daedalus/subagent_usage", "subagentSessionId": entry.id, "usage": usage,
            }));
        }
        messages.extend(child.kept.take());
        let Some(err) = outcome.error else {
            if outcome.aborted {
                return Err(Failure::new("subagent cancelled"));
            }
            let report = match outcome.text.trim() {
                "" => "(the subagent produced no report)",
                report => report,
            };
            return Ok(if chars(report) > REPORT_LIMIT { format!("{}…", head(report, REPORT_LIMIT)) } else { report.into() });
        };
        if !retriable(&err) || attempt == MAX_RETRIES || abort.is_cancelled() {
            return Err(err);
        }
        attempt += 1;
        let delay = retry_delay(&err, attempt);
        crate::log!("subagent stream retry {attempt}/{MAX_RETRIES} in {}ms", delay.as_millis());
        tokio::select! {
            () = tokio::time::sleep(delay) => {}
            () = abort.cancelled() => return Err(err),
        }
    }
}
