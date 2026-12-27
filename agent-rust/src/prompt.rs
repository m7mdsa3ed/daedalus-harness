//! The system prompt, in named blocks.
//!
//! The words are in `assets/core.md` and `assets/core/`; what is decided here is
//! which of them a turn gets.
//! Every passage that names a tool is picked by whether the turn has it: a
//! prompt that names one the loop did not offer is a failed call the model
//! cannot see coming.

use crate::env::AgentEnv;
use crate::instructions;
use crate::session::{Mode, Session};
use crate::tools::repl::REPL_TOOL;
use crate::tools::{HARNESS_AGENT_TOOL, HARNESS_PLAN_TOOL, SEARCH_TOOL};
use crate::trace::Section;
use std::path::Path;

macro_rules! passage {
    ($name:literal) => {
        include_str!(concat!("../assets/core/", $name, ".md"))
    };
}

const SUBAGENT: &str = "You are Daedalus Agent, running as a subagent on a delegated task. Complete the task and end with a concise report of what you did and found — your final message is all the caller sees.";

pub struct Situation<'a> {
    pub tools: &'a [String],
    /// Said apart from `tools`: the harness's hand-off tool is deferred, so it
    /// is never among the names.
    pub delegate: Option<&'a str>,
    pub subagent: bool,
}

fn core(s: &Situation) -> String {
    let has = |name: &str| s.tools.iter().any(|t| t == name);
    let repl = has(REPL_TOOL);
    let bash = has("bash");
    let pick = [
        ("{{planning}}", if has(HARNESS_PLAN_TOOL) { passage!("planning.board") } else { passage!("planning.todos") }),
        ("{{batching}}", if repl { passage!("batching.repl") } else { passage!("batching.direct") }),
        ("{{checks}}", if bash { passage!("checks.bash") } else { passage!("checks.none") }),
        ("{{calling}}", if repl { passage!("calling.repl") } else { passage!("calling.direct") }),
        ("{{shell}}", match (bash, has("bash_output")) {
            (true, true) => passage!("shell.background"),
            (true, false) => passage!("shell.plain"),
            _ => passage!("shell.none"),
        }),
        ("{{delegation}}", match s.delegate {
            Some(HARNESS_AGENT_TOOL) => passage!("delegation.harness"),
            Some(_) => passage!("delegation.task"),
            None => passage!("delegation.none"),
        }),
        ("{{editing}}", if has("edit_file") { passage!("editing.edit") } else { passage!("editing.none") }),
    ];
    pick.iter().fold(include_str!("../assets/core.md").to_string(), |text, (mark, words)| text.replacen(mark, words, 1))
}

fn tool_guidance(tools: &[String]) -> String {
    let list: Vec<String> = tools.iter().map(|t| format!("- {t}")).collect();
    let held = if tools.iter().any(|t| t == SEARCH_TOOL) { ", except for the held-back MCP tools search_tools can load" } else { "" };
    format!("## Tools available to you
{}

That list is exhaustive for this turn{held}. A tool that is not on it does not exist here — do not call it, and do not tell the user you will. If something you need is missing, say so and use what you have.

## Calling tools correctly
- Every call carries its own complete JSON arguments object. Never run two calls' arguments together into one, and never leave one of them empty — parallel calls are independent messages, not one message split up.
- Send every required argument, every time. In particular `edit_file` and `write_file` need `path` alongside the strings; the path is the argument that gets dropped when the other arguments are long, so write it first.
- Paths may be absolute or relative to the working directory. Prefer the exact path you saw in an earlier result over one you reconstruct.
- If a call comes back saying its arguments could not be parsed or an argument was missing, that call did not run. Re-issue it once, on its own, with the whole arguments object — do not assume it half-happened and do not change your plan because of it.", list.join("\n"))
}

fn plan_mode(tools: &[String]) -> String {
    let only = if tools.is_empty() { String::new() } else { format!("The only tools you have are: {}.", tools.join(", ")) };
    format!("## Plan mode

You are in PLAN MODE. Every tool that can change anything — writing files, editing them, running shell commands, MCP tools — is not built for this turn: it is absent, not merely discouraged. {only} Calling anything else fails outright and wastes a step, so do not reach for bash to \"just check something\".

Explore with the tools you have, then write the plan:
- Read what you were pointed at, and find the existing patterns and conventions around it with glob, grep and read_file.
- Trace the code paths the change would touch, and name the similar feature you are following.
- Then give a concrete, ordered implementation plan: what changes in which file, in what sequence, and what each step depends on. Call out the trade-offs you chose between and the parts you are unsure about.
- Close with the 3-5 files most critical to the change, one path per line.

Nothing is implemented in plan mode. End by asking the user to approve the plan or tell you what to change.")
}

pub fn sections(session: &Session, env: &AgentEnv, s: &Situation) -> Vec<Section> {
    let mut out = Vec::new();
    let mut add = |name: &str, text: String| out.push(Section { name: name.into(), text });
    /* A client's own prompt stands in for the core instructions, and for
       nothing else. A subagent's brief is this runtime's own, not those. */
    match &*session.prompt_override.borrow() {
        _ if s.subagent => add("Subagent brief", SUBAGENT.into()),
        Some(own) if own.is_empty() => {}
        Some(own) => add("Core instructions", own.clone()),
        None => add("Core instructions", core(s)),
    }
    if !s.tools.is_empty() {
        add("Tool guidance", tool_guidance(s.tools));
    }
    if session.mode.get() == Mode::Plan {
        add("Plan mode", plan_mode(s.tools));
    }
    /* Read every turn: the file an agent was just asked to write down how this
       repository works in is exactly the one that should start applying. */
    if session.project_instructions {
        let blocks = instructions::read(&instructions::find(Path::new(&session.cwd), &session.instructions_home));
        if !blocks.is_empty() {
            add("Workspace instructions", "Standing instructions for this workspace, from the files below. Follow them as though the user had written them here; anything the user says directly in this conversation wins over them.".into());
        }
        for (path, block) in blocks {
            add(&format!("Instructions: {path}"), block);
        }
    }
    if let Some(persona) = session.persona.borrow().as_ref().filter(|p| !p.is_empty()) {
        add("Persona", persona.trim().into());
    }
    /* Read every turn so changes made directly in the workspace's skill
       directory are visible on the next turn without a respawn. */
    if !s.subagent {
        session.refresh_skills();
        let skills = session.skills.borrow();
        if !skills.is_empty() {
            let lines: Vec<String> = skills
                .iter()
                .map(|k| format!("- {}: {} — {}", k.name, if k.description.is_empty() { "(no description)" } else { &k.description }, k.path))
                .collect();
            add("Skills", format!("Skills available in this workspace (read the SKILL.md before relying on one):\n{}", lines.join("\n")));
        }
    }
    if let Some(mcp) = &*session.mcp.borrow() {
        for (server, text) in mcp.instructions() {
            add(&format!("MCP instructions: {server}"), format!("Instructions from the {server} MCP server:\n{text}"));
        }
        if !mcp.failures.is_empty() {
            add("MCP failures", format!("These MCP servers failed to start and their tools are unavailable:\n{}", mcp.failures.join("\n")));
        }
    }
    if let Some(goal) = session.goal.borrow().as_ref().filter(|g| g.active() && !s.subagent) {
        let has = s.tools.iter().any(|t| t == "update_goal");
        add("Goal", goal.instructions(has, env.goal_max_iterations > 0));
    }
    /* Last, because a prompt cache keys on an exact prefix and this is the one
       line that changes from day to day. */
    let platform = if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS };
    let today = chrono::Local::now().format("%a %b %d %Y");
    add("Environment", format!("WorkDir: {} | Platform: {platform} ({}) | Date: {today}", session.cwd, hostname()));
    out
}

pub fn join(sections: &[Section]) -> String {
    sections.iter().map(|s| s.text.as_str()).collect::<Vec<_>>().join("\n\n")
}

fn hostname() -> String {
    let mut buffer = [0u8; 256];
    // SAFETY: the buffer is ours and its length is the one given.
    let ok = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } == 0;
    let end = buffer.iter().position(|b| *b == 0).unwrap_or(0);
    if ok { String::from_utf8_lossy(&buffer[..end]).into_owned() } else { "localhost".into() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_passage_names_only_tools_the_turn_has() {
        let tools: Vec<String> = ["read_file", "glob", "grep", "write_todos"].map(String::from).into();
        let text = core(&Situation { tools: &tools, delegate: None, subagent: false });
        assert!(!text.contains("{{"));
        assert!(text.contains("There is no shell this turn") && text.contains("Nothing writes this turn"));
        let tools: Vec<String> = ["bash", "bash_output", "edit_file", "repl"].map(String::from).into();
        let text = core(&Situation { tools: &tools, delegate: Some("task"), subagent: false });
        assert!(text.contains("Code mode is on") && text.contains("use the task tool instead"));
    }
}
