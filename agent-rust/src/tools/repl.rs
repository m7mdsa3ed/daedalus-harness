//! Code mode: one tool call that makes many.
//!
//! The model writes the body of an async JavaScript function, and every other
//! tool is a function inside it. A call crosses back to that tool's own code,
//! so the permission each carries is asked per call: the script holds nothing
//! the model did not already have one call at a time.
//!
//! It runs in an embedded engine that has no files, no network, no processes
//! and no environment, because it was never given any: the tool functions are
//! the only way out. (`agent/` gets there with a locked-down Node child, which
//! needs Node and Linux namespaces; this needs neither.)

use super::{CallCtx, Exec, Rt, SEARCH_TOOL, Tool, ToolSet, definition, kind, locations, schema, title};
use crate::error::Failure;
use crate::tools::DISPLAY_LIMIT;
use crate::updates::text_content;
use crate::util::{Json, chars, head};
use indexmap::IndexMap;
use rquickjs::{CatchResultExt, Context, Function, Runtime};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

pub const REPL_TOOL: &str = "repl";
/// Not callable from a script: a question has nobody placed to answer it there,
/// a subagent is a loop of its own, and a search only changes what the *model*
/// is sent.
const NOT_INSIDE: [&str; 6] = ["ask_user", "task", "list_agents", "send_message", SEARCH_TOOL, REPL_TOOL];

const LIMIT: Duration = Duration::from_secs(600);
const MEMORY: usize = 512 * 1024 * 1024;

/// The engine is built in, so anywhere this runs, scripts do.
pub fn available() -> bool {
    true
}

/// Sets the tools up as functions, and keeps the way out to itself.
const PRELUDE: &str = r#"
((send, names, code) => {
  const pending = new Map();
  let seq = 0;
  const call = (name, input) => new Promise((ok, fail) => {
    const id = ++seq;
    pending.set(id, { ok, fail });
    send(JSON.stringify({ t: "call", id, name, input: input === undefined ? {} : input }));
  });
  const fmt = (v) => { if (typeof v === "string") return v; try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
  const logs = [];
  const log = (...a) => { logs.push(a.map(fmt).join(" ")); };
  const tools = {};
  for (const n of names) { tools[n] = (input) => call(n, input); globalThis[n] = tools[n]; }
  globalThis.tools = tools;
  globalThis.console = { log, info: log, warn: log, error: log, debug: log };
  const failed = (e) => {
    const said = e && e.name ? e.name + ": " + e.message : String(e);
    // Where in the script, less the engine's own frames around it.
    const frames = String((e && e.stack) || "").split("\n");
    const at = frames.filter((f) => f.includes("<input>") && !f.includes("<eval>")).map((f) => "\n" + f.replace("<input>", "repl.js"));
    send(JSON.stringify({ t: "done", error: said + at.join(""), logs }));
  };
  const finished = (value) => {
    let text;
    try { text = JSON.stringify({ t: "done", value: value === undefined ? null : value, logs }); }
    catch { text = JSON.stringify({ t: "done", error: "The script's return value could not be sent back (not JSON-serialisable).", logs }); }
    send(text);
  };
  let running;
  try { running = (0, eval)("(async () => {\n" + code + "\n})()"); } catch (e) { failed(e); }
  if (running) running.then(finished, failed);
  return (id, ok, text) => {
    const p = pending.get(id);
    pending.delete(id);
    if (p) ok ? p.ok(JSON.parse(text)) : p.fail(new Error(JSON.parse(text)));
  };
})
"#;

pub fn repl(rt: &Rt, set: &ToolSet) -> Tool {
    let inner: IndexMap<String, Tool> = set
        .tools
        .iter()
        .filter(|(name, tool)| !NOT_INSIDE.contains(&name.as_str()) && tool.exec.is_some())
        .map(|(name, tool)| (name.clone(), tool.clone()))
        .collect();
    /* MCP tools are callable and not listed: the search tool's catalogue names
       them, and a description that grew with every link would cost the cache. */
    let listed: Vec<&str> = inner.keys().map(String::as_str).filter(|n| !n.starts_with("mcp__")).collect();
    let mut names = listed.join(", ");
    if listed.len() < inner.len() {
        names += &format!(", and any MCP tool by its full name (mcp__server__tool; load its schema with {SEARCH_TOOL} first)");
    }
    let mut spec = definition(REPL_TOOL);
    spec.description = spec.description.map(|d| d.replace("{{names}}", &names));
    let (rt, inner) = (rt.clone(), Rc::new(inner));
    Tool::new(spec, move |input, ctx| {
        let (rt, inner) = (rt.clone(), inner.clone());
        async move {
            let code = input.text("code").unwrap_or_default().to_string();
            Ok(run(&rt, &inner, code, &ctx).await.into())
        }
    })
}

/// Which tools the script called, said on the repl's own row, so a client need
/// not find the inner rows to count them.
struct Tally<'a> {
    rt: &'a Rt,
    id: &'a str,
    calls: RefCell<IndexMap<String, u32>>,
}

impl Tally<'_> {
    fn update(&self) -> Value {
        let calls: serde_json::Map<String, Value> =
            self.calls.borrow().iter().map(|(name, n)| (name.clone(), (*n).into())).collect();
        json!({
            "sessionUpdate": "tool_call_update", "toolCallId": self.id,
            "_meta": { "daedalus": { "repl": { "calls": calls } } },
        })
    }
    fn count(&self, name: &str) {
        *self.calls.borrow_mut().entry(name.into()).or_default() += 1;
        self.rt.emit.transient(self.update());
    }
}

async fn run(rt: &Rt, inner: &Rc<IndexMap<String, Tool>>, code: String, ctx: &CallCtx) -> String {
    let (to_us, mut from_script) = mpsc::unbounded_channel::<String>();
    let (to_script, answers) = std::sync::mpsc::channel::<(u32, bool, String)>();
    let stop = Arc::new(AtomicBool::new(false));
    let names: Vec<String> = inner.keys().cloned().collect();
    let thread = {
        let stop = stop.clone();
        std::thread::Builder::new()
            .name("repl".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || engine(code, names, to_us, &answers, &stop))
    };
    if let Err(err) = thread {
        return format!("Could not start the script sandbox: {err}");
    }
    let tally = Tally { rt, id: &ctx.id, calls: RefCell::default() };
    let mut seq = 0;
    let deadline = tokio::time::sleep(LIMIT);
    tokio::pin!(deadline);
    let said = loop {
        let message = tokio::select! {
            biased;
            () = ctx.abort.cancelled() => break "[script cancelled]".into(),
            () = &mut deadline => break format!("[script killed after {}s]", LIMIT.as_secs()),
            message = from_script.recv() => message,
        };
        let Some(message) = message else { break "[the script stopped before it finished]".into() };
        let message: Value = serde_json::from_str(&message).unwrap_or_default();
        if message.text("t") == Some("done") {
            break result_text(&message);
        }
        seq += 1;
        let name = message.text("name").unwrap_or_default().to_string();
        if inner.contains_key(&name) {
            tally.count(&name);
        }
        let ctx = CallCtx { id: format!("{}:{seq}", ctx.id), abort: ctx.abort.clone(), progress: None };
        let (rt, inner, to_script) = (rt.clone(), inner.clone(), to_script.clone());
        tokio::task::spawn_local(async move {
            let id = message.number("id").unwrap_or(0.0) as u32;
            let answer = match call(&rt, &inner, &name, message["input"].clone(), ctx).await {
                Ok(value) => (id, true, value.to_string()),
                Err(why) => (id, false, Value::String(why).to_string()),
            };
            let _ = to_script.send(answer);
        });
    };
    stop.store(true, Ordering::Relaxed);
    if seq > 0 {
        rt.emit.update(tally.update());
    }
    said
}

/// The script's own thread: run it, then feed it answers until it is done.
fn engine(
    code: String, names: Vec<String>, out: mpsc::UnboundedSender<String>,
    answers: &std::sync::mpsc::Receiver<(u32, bool, String)>, stop: &Arc<AtomicBool>,
) {
    let fail = |why: String| {
        let _ = out.send(json!({ "t": "done", "error": why }).to_string());
    };
    let (Ok(runtime), started) = (Runtime::new(), Instant::now()) else { return fail("no engine".into()) };
    runtime.set_memory_limit(MEMORY);
    runtime.set_max_stack_size(4 * 1024 * 1024);
    let halted = stop.clone();
    runtime.set_interrupt_handler(Some(Box::new(move || halted.load(Ordering::Relaxed) || started.elapsed() > LIMIT)));
    let Ok(context) = Context::full(&runtime) else { return fail("no engine".into()) };
    // What is owed: calls sent and not answered. At none, the script is stuck.
    let owed = Arc::new(std::sync::atomic::AtomicI64::new(0));
    let done = Arc::new(AtomicBool::new(false));
    let settle = context.with(|ctx| {
        let (out, owed, done) = (out.clone(), owed.clone(), done.clone());
        let send = Function::new(ctx.clone(), move |text: String| {
            if text.starts_with(r#"{"t":"done""#) {
                done.store(true, Ordering::Relaxed);
            } else {
                owed.fetch_add(1, Ordering::Relaxed);
            }
            let _ = out.send(text);
        });
        let started: rquickjs::Result<rquickjs::Persistent<Function<'static>>> = (|| {
            let prelude: Function = ctx.eval(PRELUDE)?;
            let settle: Function = prelude.call((send?, names, code))?;
            Ok(rquickjs::Persistent::save(&ctx, settle))
        })();
        started.catch(&ctx).map_err(|err| err.to_string())
    });
    let settle = match settle {
        Ok(settle) => settle,
        Err(why) => return fail(why),
    };
    loop {
        // It stops at a job that throws, with the rest still queued.
        while runtime.is_job_pending() && !stop.load(Ordering::Relaxed) {
            let _ = context.with(|ctx| ctx.drain_jobs());
        }
        if done.load(Ordering::Relaxed) || stop.load(Ordering::Relaxed) {
            break;
        }
        if owed.load(Ordering::Relaxed) == 0 {
            fail("The script is waiting for something that will never happen: no tool call is running.".into());
            break;
        }
        let Ok((id, ok, text)) = answers.recv_timeout(Duration::from_millis(200)) else { continue };
        owed.fetch_sub(1, Ordering::Relaxed);
        context.with(|ctx| {
            if let Ok(settle) = settle.clone().restore(&ctx) {
                let _ = settle.call::<_, ()>((id, ok, text)).catch(&ctx);
            }
        });
    }
    context.with(|ctx| drop(settle.restore(&ctx)));
}

/// One call from the script, drawn as a direct one is: a row of its own, whose
/// id is also what the tool streams its own content against.
async fn call(rt: &Rt, inner: &IndexMap<String, Tool>, name: &str, input: Value, ctx: CallCtx) -> Result<Value, String> {
    let Some((tool, exec)) = inner.get(name).and_then(|t| Some((t, t.exec.clone()?))) else {
        let known: Vec<&str> = inner.keys().map(String::as_str).collect();
        return Err(format!("No tool named {name}. Available: {}", known.join(", ")));
    };
    let raw = if input.is_object() { input.clone() } else { json!({}) };
    let id = ctx.id.clone();
    rt.emit.update(json!({
        "sessionUpdate": "tool_call", "toolCallId": id, "title": title(name, &raw), "name": name, "kind": kind(name),
        "status": "in_progress", "rawInput": raw, "locations": locations(name, &raw),
    }));
    let answer = checked(tool, &exec, name, input, ctx).await;
    let (status, text) = match &answer {
        Ok(value) => ("completed", display(value)),
        Err(why) => ("failed", why.clone()),
    };
    rt.emit.update(json!({
        "sessionUpdate": "tool_call_update", "toolCallId": id, "status": status, "content": text_content(&text),
    }));
    answer
}

async fn checked(tool: &Tool, exec: &Exec, name: &str, input: Value, ctx: CallCtx) -> Result<Value, String> {
    let input = if tool.checked {
        schema::check(&tool.spec.schema, &input).map_err(|why| format!("Invalid input for {name}: {why}"))?
    } else {
        input
    };
    let value = exec(input, ctx).await.map_err(|err: Failure| err.message)?;
    Ok(script_value(name, value))
}

/* An MCP tool answers text, which is right for a model reading it and wrong
   for a script computing on it. An answer that is a JSON object or list is
   handed over parsed; prose stays prose. */
fn script_value(name: &str, value: Value) -> Value {
    match &value {
        Value::String(text) if name.starts_with("mcp__") && text.trim_start().starts_with(['{', '[']) => {
            serde_json::from_str(text).unwrap_or(value)
        }
        _ => value,
    }
}

fn display(value: &Value) -> String {
    let text = match value {
        Value::String(text) => text.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_default(),
    };
    if chars(&text) > DISPLAY_LIMIT { format!("{}\n[output truncated]", head(&text, DISPLAY_LIMIT)) } else { text }
}

/// The client reads these forms apart again (`client/src/lib/tools/code.ts`).
fn result_text(done: &Value) -> String {
    let logs: Vec<&str> = done.list("logs").iter().filter_map(Value::as_str).collect();
    let logs = if logs.is_empty() { String::new() } else { format!("\n\nconsole:\n{}", logs.join("\n")) };
    if let Some(error) = done.text("error") {
        return format!("The script threw:\n{error}{logs}");
    }
    let value = match &done["value"] {
        Value::String(text) => text.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_default(),
    };
    format!("{value}{logs}")
}
