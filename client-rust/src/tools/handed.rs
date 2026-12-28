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

/// What a call of the harness's own agent tools is for, which its row says in place of the tool's name.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Errand {
    pub title: String,
    pub detail: Option<String>,
    /// "Workflow", "Subagent" or "Ask", for one that sends somebody out.
    pub kind: Option<&'static str>,
    /// How many steps each phase of a workflow has, as far as it says so before it runs.
    pub shape: Vec<usize>,
}

/// The words a script gives for a key of its own, in the order they stand in.
fn literals(source: &str, found: &Regex) -> Vec<String> {
    found.captures_iter(source).filter_map(|c| c.get(1).or(c.get(2)).or(c.get(3))).map(|m| m.as_str().to_string()).collect()
}

fn given(key: &str) -> Regex {
    Regex::new(&format!(r#"\b{key}\s*:\s*(?:'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`)"#)).expect("a pattern")
}

/// Whether a call of the harness's own sends somebody out.
pub fn sends_out(tool: &Tool) -> bool {
    is_ours(tool)
}

pub fn errand(tool: &Tool) -> Option<Errand> {
    let (server, name) = parse_mcp(&identity(tool)?)?;
    if server != "agents" {
        return None;
    }
    let input = &tool.raw_input;
    let plain = |title: &str| Some(Errand { title: title.into(), ..Default::default() });
    match name.as_str() {
        "agent" | "ask_agent" => {}
        "agent_status" => return plain("Check on a run"),
        "agent_message" => return Some(Errand { title: "Follow up with an agent".into(), detail: any(input, &["prompt", "message"]).map(|t| super::first_line(&t)), ..Default::default() }),
        "agent_control" => return plain(match input["action"].as_str() { Some("cancel") => "Stop a run", Some("pause") => "Pause a run", Some("resume") => "Resume a run", Some("signal") => "Signal a run", _ => "Control a run" }),
        "agent_list" => return plain("List the agents to ask"),
        "list_workflows" => return plain("List saved workflows"),
        "save_workflow" => return plain("Save a workflow"),
        "delete_workflow" => return plain("Delete a saved workflow"),
        _ => return None,
    }
    let said = |names: Vec<String>, steps: usize| {
        let steps = (steps > 0).then(|| crate::ui::plural(steps, "step"));
        let names = (!names.is_empty()).then(|| names.join(" \u{2192} "));
        Some([names, steps].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ")).filter(|s| !s.is_empty())
    };
    let own = text(&input["description"]);
    let flow = |title: Option<String>, detail: Option<String>, shape: Vec<usize>| Some(Errand { title: title.unwrap_or_else(|| "Workflow".into()), detail, kind: Some("Workflow"), shape });
    if let Some(phases) = input["phases"].as_array() {
        let shape: Vec<usize> = phases.iter().map(|p| p["steps"].as_array().map_or(0, Vec::len)).collect();
        return flow(own, said(phases.iter().filter_map(|p| text(&p["name"])).map(|n| super::capital(&super::words(&n))).collect(), shape.iter().sum()), shape);
    }
    if let Some(steps) = input["steps"].as_array() {
        return flow(own, said(Vec::new(), steps.len()), vec![steps.len()]);
    }
    if let Some(script) = input["script"].as_str() {
        // Only what it says of itself at its head: the rest is known once it runs.
        let head = script.find("phase(").or_else(|| script.find("await ")).map_or(script, |at| &script[..at]);
        static NAME: LazyLock<Regex> = LazyLock::new(|| given("name"));
        static TITLE: LazyLock<Regex> = LazyLock::new(|| given("title"));
        let phases = literals(head, &TITLE);
        return flow(literals(head, &NAME).into_iter().next().map(|n| super::one_line(&n)), said(phases.clone(), 0), vec![1; phases.len()]);
    }
    if let Some(saved) = text(&input["name"]) {
        return flow(Some(saved), Some("Saved workflow".into()), Vec::new());
    }
    let prompt = text(&input["prompt"]).map(|p| super::first_line(&p));
    let asked = any(input, &["agent", "profile"]);
    Some(Errand { title: own.clone().or_else(|| prompt.clone()).unwrap_or_else(|| "Subagent".into()), detail: asked.clone().or_else(|| prompt.filter(|_| own.is_some())), kind: Some(if asked.is_some() { "Ask" } else { "Subagent" }), shape: Vec::new() })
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
    // Gmail and Google Chat have a tool of that name too, and theirs goes to a person.
    if !matches!(bare(tool).as_str(), "sendmessage" | "send_message") || super::google::google(tool).is_some() {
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
        assert!(message(&call("send_message", json!({"to": "a"}), Value::Null)).is_some());
        assert!(message(&call("mcp__gmail__send_message", json!({"to": ["a@b.c"]}), Value::Null)).is_none());
    }

    #[test]
    fn a_launch_says_what_it_sent_out() {
        let of = |input: Value| errand(&call("mcp__agents__agent", input, Value::Null)).unwrap();
        let script = of(json!({"script": "export const meta = { name: 'release', description: 'x', phases: [{ title: 'Plan' }, { title: 'Finish' }] }\nphase('Plan')\nawait agent('x', { title: 'Not a phase' })"}));
        assert_eq!((script.title.as_str(), script.detail.as_deref(), script.kind, script.shape), ("release", Some("Plan \u{2192} Finish"), Some("Workflow"), vec![1, 1]));
        let phased = of(json!({"description": "Check it", "phases": [{"name": "gather", "steps": [{}, {}]}, {"name": "join", "steps": [{}]}]}));
        assert_eq!((phased.title.as_str(), phased.detail.as_deref(), phased.shape), ("Check it", Some("Gather \u{2192} Join \u{b7} 3 steps"), vec![2, 1]));
        let one = of(json!({"description": "Audit", "prompt": "Read the routes\nall of them"}));
        assert_eq!((one.title.as_str(), one.kind), ("Audit", Some("Subagent")));
        assert_eq!(of(json!({"prompt": "Look", "agent": "Codex"})).kind, Some("Ask"));
        assert_eq!(errand(&call("mcp__agents__agent_control", json!({"action": "cancel"}), Value::Null)).unwrap().title, "Stop a run");
        assert_eq!(errand(&call("mcp__plan__plan_get", json!({}), Value::Null)), None);
    }

    #[test]
    fn a_message_says_whether_it_landed() {
        let lost = message(&call("sendmessage", json!({"to": "x", "message": "hi"}), json!("{\"success\": false, \"message\": \"No agent\"}"))).unwrap();
        assert_eq!((lost.lost, lost.reply.as_deref()), (true, Some("No agent")));
        assert_eq!([agent_label("afdd4441aa22bb33cc"), agent_label("reviewer")], ["afdd444", "reviewer"]);
    }
}
