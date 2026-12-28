//! The step loop: ask the model, run what it asked for, ask again.
//!
//! One loop serves the turn and every subagent. What differs between them, what
//! happens at a step boundary and who is told, is the `Driver`'s.

use crate::compaction::window_for;
use crate::error::Failure;
use crate::provider::{self, Call, Part, Request};
use crate::tools::{self, CallCtx, DISPLAY_LIMIT, Rt, SEARCH_TOOL, ToolSet, repair, tool_search};
use crate::updates::{chunk, text_content};
use crate::util::{chars, head, iso, now_ms, num, uuid};
use futures::future::LocalBoxFuture;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::time::Instant;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

pub trait Driver {
    /// The step boundary: wait if held, and answer with messages to join.
    fn boundary(&self) -> LocalBoxFuture<'_, Result<Vec<Value>, Failure>>;
    /// End the loop after this step, though the model would go on.
    fn stop(&self) -> bool;
    /// The model answered: before its tools run, so a turn cancelled during one
    /// still reports what it spent.
    fn called(&self, call: &Call, request: &Request);
    /// A step finished whole.
    fn stepped(&self, _messages: &[Value]) {}
    /// What was waited for since the last request.
    fn waits(&self) -> Map<String, Value> {
        Map::new()
    }
}

pub struct Run<'a> {
    pub rt: &'a Rt,
    pub tools: &'a ToolSet,
    /// Everything but the messages and the tools, which change by the step.
    pub request: Request,
    pub messages: Vec<Value>,
    pub abort: CancellationToken,
    pub driver: &'a dyn Driver,
    /// The client draws subagents as sessions of their own.
    pub announces: bool,
}

#[derive(Default)]
pub struct Outcome {
    pub finish: String,
    pub aborted: bool,
    pub error: Option<Failure>,
    /// All the prose, for a subagent's report.
    pub text: String,
    /// The steps that finished. What a failed step had said is not among them.
    pub generated: Vec<Value>,
}

/// Prose and thought as they stream, each block journaled once and whole.
struct Prose<'a> {
    rt: &'a Rt,
    kind: &'static str,
    buffer: String,
    message: String,
}

impl Prose<'_> {
    fn open(&mut self, kind: &'static str) {
        self.close();
        self.kind = kind;
        self.message = uuid();
    }
    fn say(&mut self, text: &str) {
        self.buffer.push_str(text);
        self.rt.emit.transient(chunk(self.kind, text, &self.message));
    }
    /// Journal what there is and leave the block standing: some gateways open a
    /// call in the middle of a message that goes on after it.
    fn save(&mut self) {
        if !self.buffer.is_empty() {
            self.rt.emit.record(chunk(self.kind, &self.buffer, &self.message));
            self.buffer.clear();
        }
    }
    fn close(&mut self) {
        self.save();
    }
}

/// The parts of the answer, as the history will hold them.
#[derive(Default)]
struct Content {
    parts: Vec<Value>,
    text: Option<usize>,
    thought: Option<usize>,
}

impl Content {
    fn open(&mut self, kind: &str, meta: Option<Value>) -> Option<usize> {
        let mut part = json!({ "type": kind, "text": "" });
        if let Some(meta) = meta {
            part["providerOptions"] = meta;
        }
        self.parts.push(part);
        Some(self.parts.len() - 1)
    }
    fn append(&mut self, at: Option<usize>, delta: &str) {
        if let Some(Value::String(text)) = at.and_then(|i| self.parts[i].get_mut("text")) {
            text.push_str(delta);
        }
    }
    fn finish(self) -> Vec<Value> {
        let said = |p: &Value| p["type"] == "tool-call" || p["text"] != "" || p.get("providerOptions").is_some();
        self.parts.into_iter().filter(said).collect()
    }
}

/// Which of a request's waits, first words and writing its first call came
/// after. Said once, on that call.
struct Lead {
    step: String,
    started: Instant,
    first: Option<Instant>,
    waits: Option<Map<String, Value>>,
}

impl Lead {
    fn meta(&self) -> Value {
        json!({ "daedalus": { "stepId": self.step } })
    }
    fn first_call(&mut self) -> Value {
        let mut meta = self.meta();
        if let Some(mut lead) = self.waits.take() {
            let first = self.first.unwrap_or_else(Instant::now);
            lead.insert("ttftMs".into(), num(((first - self.started).as_secs_f64() * 1000.0).round()));
            lead.insert("writeMs".into(), num((first.elapsed().as_secs_f64() * 1000.0).round()));
            meta["daedalus"]["lead"] = lead.into();
        }
        meta
    }
}

pub async fn run(mut run: Run<'_>) -> Outcome {
    let mut outcome = Outcome { finish: "stop".into(), ..Outcome::default() };
    let mut repair = repair::Repair::default();
    loop {
        match run.driver.boundary().await {
            Ok(joined) => run.messages.extend(joined),
            Err(err) => return ended(outcome, err),
        }
        repair.next_step();
        match step(&mut run, &mut outcome, &mut repair).await {
            Ok(true) if !run.driver.stop() => {}
            Ok(_) => return outcome,
            Err(err) => return ended(outcome, err),
        }
    }
}

fn ended(mut outcome: Outcome, err: Failure) -> Outcome {
    outcome.aborted = err.aborted;
    outcome.error = (!err.aborted).then_some(err);
    outcome
}

/// One request and the tools it asked for. True when the model is owed another.
async fn step(run: &mut Run<'_>, outcome: &mut Outcome, repair: &mut repair::Repair) -> Result<bool, Failure> {
    let rt = run.rt;
    let request = Request { messages: run.messages.clone(), tools: run.tools.specs(), ..run.request.clone() };
    let mut lead = Lead { step: uuid(), started: Instant::now(), first: None, waits: Some(run.driver.waits()) };
    let mut call = Call::start(&request);
    let mut stream = tokio::select! {
        stream = provider::open(&rt.agent.env, &request) => stream?,
        () = run.abort.cancelled() => return Err(Failure::aborted()),
    };
    let mut prose = Prose { rt, kind: "agent_message_chunk", buffer: String::new(), message: uuid() };
    let mut content = Content::default();
    let mut asked: Vec<(String, repair::Parsed)> = Vec::new();
    let callable = run.tools.callable();
    let read: Vec<_> = rt.session.read_files.borrow().keys().cloned().collect();
    let hidden = |tool: &str| run.announces && tools::announces_itself(tool);

    let failed = loop {
        let part = tokio::select! {
            part = stream.next() => part,
            () = run.abort.cancelled() => {
                prose.close();
                return Err(Failure::aborted());
            }
        };
        let Some(part) = part else { break None };
        call.saw(&part);
        match part {
            Part::TextStart => {
                lead.first.get_or_insert_with(Instant::now);
                prose.open("agent_message_chunk");
                content.text = content.open("text", None);
            }
            Part::Text(delta) => {
                prose.say(&delta);
                outcome.text.push_str(&delta);
                content.append(content.text, &delta);
            }
            Part::ThinkingStart(meta) => {
                lead.first.get_or_insert_with(Instant::now);
                prose.open("agent_thought_chunk");
                content.thought = content.open("reasoning", meta);
            }
            Part::Thinking(delta) => {
                prose.say(&delta);
                content.append(content.thought, &delta);
            }
            Part::ThinkingMeta(meta) => {
                if let Some(at) = content.thought {
                    content.parts[at]["providerOptions"] = meta;
                }
            }
            Part::TextEnd | Part::ThinkingEnd => prose.close(),
            Part::CallStart { id, name } => {
                lead.first.get_or_insert_with(Instant::now);
                prose.save();
                if !hidden(&name) {
                    rt.emit.update(json!({
                        "sessionUpdate": "tool_call", "toolCallId": id, "title": tools::title(&name, &json!({})),
                        "name": name, "kind": tools::kind(&name), "status": "pending", "_meta": lead.first_call(),
                    }));
                }
            }
            Part::Call { id, name, input, meta } => {
                let tool = |name: &str| {
                    let tool = run.tools.tools.get(name).filter(|t| !t.deferred || callable.contains(&t.spec.name))?;
                    Some((tool.spec.schema.clone(), tool.checked))
                };
                let parsed = repair::parse(repair, &name, &input, &callable, tool, &run.messages, &read);
                // Arguments that are not an object are shown as they came, and
                // not sent back: a provider refuses a history holding them.
                let kept = if parsed.input.is_object() { parsed.input.clone() } else { json!({}) };
                let mut part = json!({ "type": "tool-call", "toolCallId": id, "toolName": parsed.name, "input": kept });
                if let Some(meta) = meta {
                    part["providerOptions"] = meta;
                }
                content.parts.push(part);
                if !hidden(&parsed.name) {
                    let input = if parsed.input.is_null() { json!({}) } else { parsed.input.clone() };
                    rt.emit.update(json!({
                        "sessionUpdate": "tool_call_update", "toolCallId": id, "title": tools::title(&parsed.name, &input),
                        "status": "in_progress", "rawInput": input, "locations": tools::locations(&parsed.name, &input),
                        "_meta": lead.meta(),
                    }));
                }
                asked.push((id, parsed));
            }
            Part::Error(err) => break Some(err),
            Part::CallInput | Part::Model(_) | Part::Finish { .. } => {}
        }
    };
    prose.close();
    if let Some(err) = failed {
        return Err(err);
    }
    call.content = content.finish();
    run.driver.called(&call, &request);
    outcome.finish = call.finish.clone();

    let answers = answer(run, &asked, &call.finish, &lead).await?;
    if !call.usage.is_empty() {
        say_usage(rt, &call, &run.request.model);
    }
    let owed = !asked.is_empty() && answers.len() == asked.len() && call.finish != "interrupted";
    let mut messages = Vec::new();
    if !call.content.is_empty() {
        messages.push(json!({ "role": "assistant", "content": call.content }));
    }
    if !answers.is_empty() {
        messages.push(json!({ "role": "tool", "content": answers }));
    }
    run.driver.stepped(&messages);
    run.messages.extend(messages.iter().cloned());
    outcome.generated.extend(messages);
    Ok(owed)
}

/// Run the calls side by side, and answer them in the order they were asked.
async fn answer(run: &Run<'_>, asked: &[(String, repair::Parsed)], finish: &str, lead: &Lead) -> Result<Vec<Value>, Failure> {
    let rt = run.rt;
    let mut answers: HashMap<usize, Value> = HashMap::new();
    let (tx, mut results) = mpsc::unbounded_channel();
    // One call asked for twice under one id is one call.
    let mut seen = HashSet::new();
    for (i, (id, parsed)) in asked.iter().enumerate() {
        if let Some(why) = &parsed.error {
            let err = Failure::named("", why.as_str());
            say_failure(run, id, parsed, &err, lead);
            answers.insert(i, json!({ "type": "error-text", "value": why }));
            continue;
        }
        // An answer that was cut off may have cut its arguments off too.
        let tool = run.tools.tools.get(&parsed.name).and_then(|t| t.exec.clone());
        let Some(exec) = tool.filter(|_| matches!(finish, "stop" | "tool-calls") && seen.insert(id)) else { continue };
        let running = exec(parsed.input.clone(), CallCtx { id: id.clone(), abort: run.abort.clone(), progress: None });
        let tx = tx.clone();
        /* A task of its own, so a cancelled turn leaves it to clean up after
           itself (a command has a process group to end). */
        tokio::task::spawn_local(async move {
            let _ = tx.send((i, running.await));
        });
    }
    drop(tx);
    loop {
        let next = tokio::select! {
            next = results.recv() => next,
            () = run.abort.cancelled() => return Err(Failure::aborted()),
        };
        let Some((i, result)) = next else { break };
        let (id, parsed) = &asked[i];
        answers.insert(i, match result {
            Ok(output) if parsed.name == SEARCH_TOOL => {
                run.tools.loaded.borrow_mut().extend(tool_search::found(&output).map(String::from));
                say_result(rt, id, &output);
                tool_search::model_output(&output)
            }
            Ok(output) => {
                if !(run.announces && tools::announces_itself(&parsed.name)) {
                    say_result(rt, id, &output);
                }
                json!({ "type": if output.is_string() { "text" } else { "json" }, "value": output })
            }
            Err(err) => {
                say_failure(run, id, parsed, &err, lead);
                json!({ "type": "error-text", "value": err.for_model() })
            }
        });
    }
    if run.abort.is_cancelled() {
        return Err(Failure::aborted());
    }
    Ok(asked
        .iter()
        .enumerate()
        .filter_map(|(i, (id, parsed))| {
            let output = answers.remove(&i)?;
            Some(json!({ "type": "tool-result", "toolCallId": id, "toolName": parsed.name, "output": output }))
        })
        .collect())
}

fn say_result(rt: &Rt, id: &str, output: &Value) {
    let text = match output {
        Value::String(text) => text.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_default(),
    };
    let cut = head(&text, DISPLAY_LIMIT);
    let raw = match output {
        Value::Object(_) => output.clone(),
        Value::String(_) => json!({ "output": cut }),
        other => json!({ "output": other }),
    };
    let shown = if chars(&text) > DISPLAY_LIMIT { format!("{cut}\n[output truncated]") } else { text.clone() };
    rt.emit.update(json!({
        "sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed",
        "content": rt.shown(id, &shown), "rawOutput": raw,
    }));
}

fn say_failure(run: &Run<'_>, id: &str, parsed: &repair::Parsed, err: &Failure, lead: &Lead) {
    let rt = run.rt;
    rt.agent.store.append_tool_error(json!({
        "timestamp": iso(now_ms()),
        "toolCallId": id,
        "toolName": parsed.name,
        "cwd": rt.session.cwd,
        "model": run.request.model,
        "input": parsed.input,
        "error": { "name": err.name, "message": err.message },
        "sessionId": rt.emit.child.as_ref().unwrap_or(&rt.emit.session),
    }));
    let content = text_content(&err.text());
    /* A call with no row of its own fails as a whole one: the one thing about
       it worth a row. */
    rt.emit.update(if run.announces && tools::announces_itself(&parsed.name) {
        json!({
            "sessionUpdate": "tool_call", "toolCallId": id, "title": tools::title(&parsed.name, &parsed.input),
            "name": parsed.name, "kind": tools::kind(&parsed.name), "status": "failed", "content": content, "_meta": lead.meta(),
        })
    } else {
        json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "status": "failed", "content": content })
    });
}

/// The step's reading of the context, and its own bill beside it.
fn say_usage(rt: &Rt, call: &Call, model: &str) {
    let used = call.usage.total();
    // A child's steps measure a window of their own.
    if !rt.subagent {
        rt.session.last_tokens.set(used);
    }
    let window = window_for(&rt.agent.env, model);
    let mut meta = Map::new();
    if call.usage.cache_read.is_some() || call.usage.cache_write.is_some() {
        meta.insert("cache".into(), json!({
            "read": call.usage.cache_read, "write": call.usage.cache_write, "prompt": call.usage.input,
        }));
    }
    let mut own = json!({ "step": call.usage.to_acp() });
    if !window.known {
        own["windowEstimated"] = true.into();
    }
    meta.insert("daedalus".into(), own);
    rt.emit.update(json!({ "sessionUpdate": "usage_update", "used": used, "size": window.size, "_meta": meta }));
}
