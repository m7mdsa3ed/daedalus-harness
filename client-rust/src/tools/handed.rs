//! Work handed to another agent, and what is said to one that has it already. A port of
//! client/src/lib/tools/subagents.ts.

use super::{Tool, any, bare, identity, output, parse_mcp, reply};
use crate::fold::{text, vendor};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Launch {
    pub agent: Option<String>,
    pub description: Option<String>,
    pub prompt: Option<String>,
    pub model: Option<String>,
    /// What became of it, where the runtime tells its life instead of its work.
    pub activity: Option<String>,
    pub state: Option<String>,
    pub seconds: Option<f64>,
    pub session: Option<String>,
    pub report: String,
    /// It went to another pair, which its row names.
    pub ask: bool,
}

/// `<task id state>...<task_result>`, which OpenCode puts round a report. It may still be open.
fn wrapped(said: &str) -> Option<(Option<String>, Option<String>, String)> {
    static WRAP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^\s*<(?:task|subagent)\b([^>]*)>(.*?)(?:</(?:task|subagent)>|$)").expect("a pattern"));
    let found = WRAP.captures(said)?;
    let attr = |name: &str| found[1].split_once(&format!("{name}=\"")).and_then(|(_, rest)| rest.split('"').next()).map(str::to_string);
    let body = &found[2];
    let inner = ["task_result", "task_error"].iter().find_map(|tag| body.split_once(&format!("<{tag}>"))?.1.split(&format!("</{tag}>")).next());
    Some((attr("sessionID").or_else(|| attr("id")), attr("state"), inner.unwrap_or(body).trim().to_string()))
}

/// Whether it is the harness's own tool, and not one of a runtime with the same name.
fn is_ours(tool: &Tool) -> bool {
    identity(tool).and_then(|n| parse_mcp(&n)).is_some_and(|(server, name)| server == "agents" && matches!(name.as_str(), "agent" | "ask_agent"))
}

pub fn launch(tool: &Tool) -> Option<Launch> {
    let input = &tool.raw_input;
    let base = Launch { agent: any(input, &["subagent_type", "subagentType", "agent"]), description: text(&input["description"]), prompt: text(&input["prompt"]), model: text(&input["model"]), ..Default::default() };
    let last = |path: &str| path.rsplit('/').find(|p| !p.is_empty()).map(str::to_string);
    let codex = &vendor(&tool.meta, "codex")["subagent"];
    if codex.is_object() {
        return Some(Launch { agent: codex["path"].as_str().and_then(last), activity: text(&codex["activity"]), session: text(&codex["threadId"]), report: output(tool), ..base });
    }
    if let (Some(path), Some(session)) = (input["agentPath"].as_str(), text(&input["agentThreadId"])) {
        return Some(Launch { agent: last(path), activity: text(&input["activityKind"]), session: Some(session), report: output(tool), ..base });
    }
    if is_ours(tool) {
        // One that starts a run makes no child of its own.
        if ["steps", "script", "phases", "name"].iter().any(|k| !input[*k].is_null()) {
            return None;
        }
        let said = reply(tool).text;
        let answer: Value = said.find('{').and_then(|at| serde_json::from_str(&said[at..]).ok()).unwrap_or_default();
        let report = text(&answer["output"]).unwrap_or(if answer.is_object() { String::new() } else { said });
        return Some(Launch { state: text(&answer["status"]), session: text(&answer["threadId"]), report, ask: true, ..base });
    }
    let claude = vendor(&tool.meta, "claudeCode");
    let marked = claude["subagent"] == true || vendor(&tool.meta, "air")["subagent"] == true;
    let named = matches!(bare(tool).as_str(), "task" | "agent" | "subagent" | "dispatch_agent") && identity(tool).is_none_or(|n| parse_mcp(&n).is_none());
    if !marked && !named {
        return None;
    }
    let said = output(tool);
    let blocks: String = tool.content.iter().filter_map(|b| b["content"]["text"].as_str()).collect();
    let held = &tool.raw_output["metadata"];
    let (session, state, report) = wrapped(&said).or_else(|| wrapped(&blocks)).unwrap_or((None, None, said));
    Some(Launch {
        agent: base.agent.clone().or_else(|| text(&claude["toolResponse"]["subagentType"])),
        model: base.model.clone().or_else(|| text(&held["model"]["modelID"])),
        seconds: claude["toolResponse"]["elapsedTimeSeconds"].as_f64(),
        session: session.or_else(|| any(held, &["sessionId", "sessionID"])),
        state: state.or_else(|| text(&held["status"])),
        report,
        ..base
    })
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Message {
    pub to: String,
    pub words: Option<String>,
    pub summary: Option<String>,
    /// Nobody of that name could be reached.
    pub lost: bool,
    /// The agent it woke, which had finished.
    pub resumed: Option<String>,
    pub reply: Option<String>,
}

pub fn message(tool: &Tool) -> Option<Message> {
    if !matches!(bare(tool).as_str(), "sendmessage" | "send_message") {
        return None;
    }
    let input = &tool.raw_input;
    let said = output(tool).trim().to_string();
    let answer: Value = if said.starts_with('{') { serde_json::from_str(&said).unwrap_or_default() } else { Value::Null };
    Some(Message {
        to: any(input, &["to", "agent"]).unwrap_or_default(),
        words: text(&input["message"]),
        summary: text(&input["summary"]),
        lost: answer["success"] == false,
        resumed: text(&answer["resumedAgentId"]),
        reply: if answer.is_object() { text(&answer["message"]) } else { Some(said).filter(|s| !s.is_empty()) },
    })
}

/// An agent's id cut short. A name stays as it is.
pub fn agent_label(to: &str) -> &str {
    if to.len() >= 16 && to.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') { &to[..7] } else { to }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    fn call(name: &str, raw_input: Value, raw_output: Value) -> Tool {
        Tool { name: Some(name.into()), raw_input, raw_output, ..Default::default() }
    }

    #[test]
    fn a_report_is_read_out_of_what_is_round_it() {
        let open = launch(&call("task", json!({"description": "Look", "subagent_type": "explore"}), json!({"output": "<task id=\"s1\" state=\"completed\">x<task_result>Found it.</task_result></task>"}))).unwrap();
        assert_eq!((open.session.as_deref(), open.state.as_deref(), open.report.as_str(), open.agent.as_deref()), (Some("s1"), Some("completed"), "Found it.", Some("explore")));
        let ours = launch(&call("mcp__agents__agent", json!({"prompt": "p"}), json!({"content": [{"type": "text", "text": "{\"threadId\":\"t\",\"status\":\"completed\",\"output\":\"Done.\"}"}]}))).unwrap();
        assert_eq!((ours.ask, ours.session.as_deref(), ours.report.as_str()), (true, Some("t"), "Done."));
        assert!(launch(&call("mcp__agents__agent", json!({"steps": []}), Value::Null)).is_none());
        assert!(launch(&call("mcp__crm__agent", json!({}), Value::Null)).is_none());
    }

    #[test]
    fn a_message_says_whether_it_landed() {
        let lost = message(&call("sendmessage", json!({"to": "x", "message": "hi"}), json!("{\"success\": false, \"message\": \"No agent\"}"))).unwrap();
        assert_eq!((lost.lost, lost.reply.as_deref()), (true, Some("No agent")));
        assert_eq!([agent_label("afdd4441aa22bb33cc"), agent_label("reviewer")], ["afdd444", "reviewer"]);
    }
}
