//! The tools a turn is offered, and how a call of each is drawn.

pub mod bash;
pub mod files;
pub mod repair;
pub mod repl;
pub mod schema;
pub mod search;
pub mod small;
pub mod tool_search;

use crate::app::Agent;
use crate::env::Subagents;
use crate::error::Failure;
use crate::permissions::{self, Ask, Group};
use crate::provider::ToolSpec;
use crate::session::{Mode, Session};
use crate::turn::Books;
use crate::updates::{Emitter, text_content};
use crate::util::{Json, chars, clip, head};
use futures::future::LocalBoxFuture;
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::rc::Rc;
use std::sync::OnceLock;
use tokio_util::sync::CancellationToken;

pub use tool_search::SEARCH_TOOL;

/// The harness's one hand-off tool, as the MCP client names it.
pub const HARNESS_AGENT_TOOL: &str = "mcp__agents__agent";
/// The harness's plan tools stand in for `write_todos`: one plan, on the board.
pub const HARNESS_PLAN_PREFIX: &str = "mcp__plan__";
pub const HARNESS_PLAN_TOOL: &str = "mcp__plan__plan_set";

/// What a tool may hand the *model*. What the transcript draws is a smaller
/// cut of it, and a cut of what is drawn is no limit on what is sent.
const OUTPUT_LIMIT: usize = 200_000;
/// What a row of the transcript draws.
pub const DISPLAY_LIMIT: usize = 30_000;

/// One call, as the tool that runs it sees it.
#[derive(Clone)]
pub struct CallCtx {
    pub id: String,
    pub abort: CancellationToken,
    /// Says how far a long call has got, on its row.
    pub progress: Option<Rc<dyn Fn(String)>>,
}

pub type Exec = Rc<dyn Fn(Value, CallCtx) -> LocalBoxFuture<'static, Result<Value, Failure>>>;

#[derive(Clone)]
pub struct Tool {
    pub spec: ToolSpec,
    /// `None` in a request that must run nothing.
    pub exec: Option<Exec>,
    /// Ours, so its input is held to its schema. An MCP server checks its own.
    pub checked: bool,
    pub deferred: bool,
}

impl Tool {
    pub fn new<F>(spec: ToolSpec, exec: impl Fn(Value, CallCtx) -> F + 'static) -> Self
    where
        F: Future<Output = Result<Value, Failure>> + 'static,
    {
        Self { spec, exec: Some(Rc::new(move |input, ctx| Box::pin(exec(input, ctx)))), checked: true, deferred: false }
    }
}

/// A turn's tools, in the order the model is told of them.
#[derive(Default)]
pub struct ToolSet {
    pub tools: IndexMap<String, Tool>,
    /// Deferred tools a search has loaded, callable from the next step on.
    pub loaded: RefCell<HashSet<String>>,
}

impl ToolSet {
    fn add(&mut self, tool: Tool) {
        self.tools.insert(tool.spec.name.clone(), tool);
    }
    pub fn has(&self, name: &str) -> bool {
        self.tools.contains_key(name)
    }
    fn active(&self) -> impl Iterator<Item = &Tool> {
        self.tools.values().filter(|t| !t.deferred || self.loaded.borrow().contains(&t.spec.name))
    }
    /// What the next request carries.
    pub fn specs(&self) -> Vec<ToolSpec> {
        self.active().map(|t| t.spec.clone()).collect()
    }
    /// The names a call of the next step may use.
    pub fn callable(&self) -> Vec<String> {
        self.active().map(|t| t.spec.name.clone()).collect()
    }
    /// The names the system prompt gives. Not the loaded ones: a load would
    /// rewrite the prompt, and everything after the list would go uncached.
    pub fn base(&self) -> Vec<String> {
        self.tools.values().filter(|t| !t.spec.name.starts_with("mcp__") || is_plan(&t.spec.name)).map(|t| t.spec.name.clone()).collect()
    }
    /// The same schemas with nothing behind them.
    pub fn inert(mut self) -> Self {
        self.tools.values_mut().for_each(|t| t.exec = None);
        self
    }
    /// The tool this turn hands work to another worker with.
    pub fn delegate(&self) -> Option<&'static str> {
        ["task", HARNESS_AGENT_TOOL].into_iter().find(|name| self.has(name))
    }
}

pub fn is_plan(name: &str) -> bool {
    name.starts_with(HARNESS_PLAN_PREFIX)
}

/// Everything a tool works with.
#[derive(Clone)]
pub struct Rt {
    pub agent: Rc<Agent>,
    pub session: Rc<Session>,
    pub emit: Emitter,
    /// The turn's accounts, which a subagent's calls are entered in too.
    pub books: Rc<Books>,
    /// This is a subagent's own loop.
    pub subagent: bool,
}

impl Rt {
    pub async fn ask(&self, group: Group, ask: Ask<'_>) -> Result<(), Failure> {
        permissions::check(&self.agent.peer, &self.session, group, ask).await
    }

    /// What the row of a finished call shows: its words, and the images it returned.
    pub fn shown(&self, call: &str, text: &str) -> Value {
        let mut content = text_content(text);
        if let Some(parts) = content.as_array_mut() {
            parts.extend(self.session.returned.take_images(call));
        }
        content
    }

    /// Whether the model is sent media of this type. One whose catalog lists what
    /// it takes is sent nothing else; one the catalog is silent on is.
    pub fn takes(&self, media_type: &str) -> bool {
        let accepts = self.agent.env.model_modalities.get(&*self.session.model.borrow());
        accepts.is_none_or(|kinds| kinds.iter().any(|k| media_type.split('/').next() == Some(k)))
    }
}

/// A built-in tool's name, words and schema (`assets/tools.json`).
pub fn definition(name: &str) -> ToolSpec {
    static SPECS: OnceLock<HashMap<String, (String, Value)>> = OnceLock::new();
    let specs = SPECS.get_or_init(|| {
        let raw: Value = serde_json::from_str(include_str!("../../assets/tools.json")).expect("assets/tools.json");
        raw.as_array()
            .into_iter()
            .flatten()
            .map(|t| (t["name"].as_str().unwrap_or_default().into(), (t["description"].as_str().unwrap_or_default().into(), t["schema"].clone())))
            .collect()
    });
    let (description, schema) = specs.get(name).unwrap_or_else(|| panic!("no tool named {name} in assets/tools.json"));
    ToolSpec { name: name.into(), description: Some(description.clone()), schema: schema.clone() }
}

pub fn build(rt: &Rt) -> ToolSet {
    let session = &rt.session;
    let env = &rt.agent.env;
    let plan_only = session.mode.get() == Mode::Plan;
    let mcp = session.mcp.borrow().as_ref().map(|m| m.tools()).unwrap_or_default();
    let mut set = ToolSet::default();
    set.add(files::read_file(rt));
    set.add(search::glob(rt));
    set.add(search::grep(rt));
    /* With the harness's plan server linked, `write_todos` would be a second
       list nobody on the board can see. Plan mode keeps it: the board is a
       write, and nothing there writes. */
    if plan_only || !mcp.contains_key(HARNESS_PLAN_TOOL) {
        set.add(small::write_todos(rt));
    }
    if !plan_only {
        set.add(files::write_file(rt));
        set.add(files::edit_file(rt));
        /* A person may move a running command to the background, except
           where the turn's ending is its answer: a notice that came after would
           reach nobody. */
        let movable = env.background_shell && !rt.subagent && env.subagents != Subagents::Off;
        set.add(bash::bash(rt, movable));
        if movable {
            set.add(bash::bash_output(rt));
            set.add(bash::bash_kill(rt));
        }
        for tool in mcp.into_values() {
            set.add(gated(rt, tool));
        }
    }
    // Not offered to a client that cannot answer.
    if rt.agent.claims(&["elicitation", "form"]) && !rt.subagent {
        set.add(small::ask_user(rt));
    }
    if !rt.subagent && !plan_only && env.subagents == Subagents::Local {
        set.add(small::task(rt));
        set.add(small::list_agents(rt));
        set.add(small::send_message(rt));
    }
    if !rt.subagent && session.goal_active() {
        set.add(small::get_goal(rt));
        set.add(small::update_goal(rt));
    }
    set.tools.values_mut().for_each(clamped);
    /* Last, and over the clamped set, so what a script gets is what a direct
       call would have. One level of looping inside another is enough, so not
       for a subagent; and in plan mode it would open onto nothing. */
    if session.code_mode.get() && !plan_only && !rt.subagent && repl::available() {
        let mut tool = repl::repl(rt, &set);
        clamped(&mut tool);
        set.add(tool);
    }
    tool_search::defer(&mut set, &session.messages.borrow());
    set
}

/// Clamp what a tool answers, whoever wrote it: this is the size of the next
/// request, and no one tool is the place to defend that.
fn clamped(tool: &mut Tool) {
    let Some(inner) = tool.exec.take() else { return };
    tool.exec = Some(Rc::new(move |input, ctx| {
        let running = inner(input, ctx);
        Box::pin(async move { running.await.map(clamp) })
    }));
}

fn clamp(output: Value) -> Value {
    let (text, advice) = match &output {
        Value::Null => return output,
        Value::String(text) => (text.clone(), "Narrow the call — a path, a glob, or fewer lines."),
        other => (other.to_string(), "Narrow the call."),
    };
    if text.len() <= OUTPUT_LIMIT || chars(&text) <= OUTPUT_LIMIT {
        return output;
    }
    format!("{}\n[output truncated: {} bytes total. {advice}]", head(&text, OUTPUT_LIMIT), text.len()).into()
}

/// An MCP tool behind the same permission gate as ours. Its progress lands on
/// the call's own row.
fn gated(rt: &Rt, tool: Tool) -> Tool {
    let Some(inner) = tool.exec.clone() else { return tool };
    let (rt, name) = (rt.clone(), tool.spec.name.clone());
    Tool {
        exec: Some(Rc::new(move |input, mut ctx| {
            let (rt, name, inner) = (rt.clone(), name.clone(), inner.clone());
            Box::pin(async move {
                let ask = Ask {
                    call: &ctx.id,
                    tool: &name,
                    title: title(&name, &input),
                    kind: kind(&name),
                    input: if input.is_object() { input.clone() } else { json!({}) },
                };
                rt.ask(Group::Mcp, ask).await?;
                let (emit, id) = (rt.emit.clone(), ctx.id.clone());
                ctx.progress = Some(Rc::new(move |text| {
                    emit.update(json!({
                        "sessionUpdate": "tool_call_update", "toolCallId": id, "content": text_content(&text),
                    }));
                }));
                inner(input, ctx).await
            })
        })),
        ..tool
    }
}

/// The ACP kind, which picks the layout family a client draws a call with.
pub fn kind(tool: &str) -> &'static str {
    match tool {
        "read_file" => "read",
        "write_file" | "edit_file" => "edit",
        "bash" => "execute",
        "glob" | "grep" | SEARCH_TOOL => "search",
        "write_todos" | "get_goal" | "update_goal" => "think",
        _ if tool.starts_with("mcp__") => {
            let leaf = tool.rsplit("__").next().unwrap_or(tool);
            if ["fetch", "http", "url"].iter().any(|w| leaf.contains(w)) {
                "fetch"
            } else if leaf.contains("search") {
                "search"
            } else {
                "other"
            }
        }
        _ => "other",
    }
}

/// The line a call is drawn with.
pub fn title(tool: &str, input: &Value) -> String {
    let said = |key: &str, or: &str| match input.get(key) {
        None | Some(Value::Null) => or.to_string(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    };
    match tool {
        "read_file" => format!("Read {}", said("path", "file")),
        "write_file" => format!("Write {}", said("path", "file")),
        "edit_file" => format!("Edit {}", said("path", "file")),
        "bash" => {
            let (words, command) = (said("description", ""), said("command", ""));
            if !words.trim().is_empty() {
                words.trim().into()
            } else if command.is_empty() {
                "Run command".into()
            } else {
                clip(&command, 80)
            }
        }
        "bash_output" => format!("Read background job {}", said("job_id", "")).trim().into(),
        "bash_kill" => format!("Stop background job {}", said("job_id", "")).trim().into(),
        "glob" => format!("Find files matching {}", said("pattern", "pattern")),
        "grep" => format!("Search for {}", said("pattern", "pattern")),
        "ask_user" => "Ask the user".into(),
        "write_todos" => "Update the todo list".into(),
        "task" => format!("Subagent: {}", said("description", "task")),
        SEARCH_TOOL => format!("Search tools: {}", said("query", "")),
        "list_agents" => "List subagents".into(),
        "send_message" => format!("Message subagent: {}", said("agent", "agent")),
        repl::REPL_TOOL => {
            let words = said("description", "");
            if words.trim().is_empty() { "Run code".into() } else { words.trim().into() }
        }
        "get_goal" => "Check the goal".into(),
        "update_goal" if input.text("status") == Some("blocked") => "Mark the goal blocked".into(),
        "update_goal" => "Mark the goal complete".into(),
        _ if tool.starts_with("mcp__") => tool.into(),
        _ => "MCP tool".into(),
    }
}

pub fn locations(tool: &str, input: &Value) -> Value {
    match (tool, input.text("path")) {
        ("read_file" | "write_file" | "edit_file", Some(path)) => json!([{ "path": path }]),
        _ => json!([]),
    }
}

/// Whether the client draws this call's work as a session of its own, so a row
/// for the call would be the same subagent said twice.
pub fn announces_itself(tool: &str) -> bool {
    tool == "task"
}
