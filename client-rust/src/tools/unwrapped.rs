//! Calls a runtime sends in a shape of its own, put in the one the readers here know. Done where a call
//! comes in, so that nothing after it learns a second shape.

use super::{Tool, declared_name, words};
use crate::fold::text;
use serde_json::{Value, json};

/// Antigravity's names for what its own tools are given, and the ones read here.
const GIVEN: [(&str, &str); 7] =
    [("CommandLine", "command"), ("toolSummary", "description"), ("Path", "path"), ("Content", "content"), ("Target", "old_string"), ("Replacement", "new_string"), ("StartLine", "offset")];
/// What it tells its own loop, which is no word about the call.
const INNER: [&str; 4] = ["WaitMsBeforeAsync", "NotificationTimeoutSeconds", "ByteOffset", "ImageOptions"];

pub fn unwrap(tool: &mut Tool) {
    if !unwrap_mcp(tool) && !unwrap_steps(tool) {
        unwrap_own(tool);
    }
}

/// Antigravity sends every MCP call as one tool, called a command, with the server, the tool and what it is
/// given inside. An update says all of it again.
fn unwrap_mcp(tool: &mut Tool) -> bool {
    let (Some(server), Some(name)) = (text(&tool.raw_input["ServerName"]), text(&tool.raw_input["ToolName"])) else { return false };
    let full = format!("mcp__{server}__{name}").to_lowercase();
    if tool.name.as_deref() != Some("call_mcp_tool") && tool.name.as_ref() != Some(&full) {
        return false;
    }
    tool.name = Some(full);
    tool.title = format!("{} \u{b7} {}", words(&server), words(&name));
    tool.kind = Some("other".into());
    tool.raw_input = tool.raw_input["Arguments"].take();
    true
}

/// Antigravity's list of what it is going to do, which is the checklist every runtime keeps.
fn unwrap_steps(tool: &mut Tool) -> bool {
    const LIST: &str = "write_todos";
    if !matches!(tool.name.as_deref(), Some("update_steps" | LIST)) {
        return false;
    }
    let Some(steps) = tool.raw_input["steps"].as_array() else { return false };
    let status = |s: &Value| match s["status"].as_str() {
        Some("done") => "completed".to_string(),
        said => said.unwrap_or("pending").into(),
    };
    let todos: Vec<Value> = steps.iter().map(|s| json!({"text": s["title"], "status": status(s)})).collect();
    tool.name = Some(LIST.into());
    tool.title = "Update the steps".into();
    tool.raw_input = json!({"todos": todos});
    true
}

fn unwrap_own(tool: &mut Tool) {
    let verb = match tool.name.as_deref() {
        Some("run_command") => None,
        Some("read_file") => Some("Read"),
        Some("write_file") => Some("Write"),
        Some("edit_file") => Some("Edit"),
        _ => return,
    };
    let Value::Object(input) = &mut tool.raw_input else { return };
    // Others have tools of these names too, with the arguments as they are read here.
    if !input.contains_key(if verb.is_some() { "Path" } else { "CommandLine" }) {
        return;
    }
    for (theirs, ours) in GIVEN {
        if let Some(value) = input.remove(theirs) {
            input.insert(ours.into(), value);
        }
    }
    input.retain(|key, _| !INNER.contains(&key.as_str()));
    // Its title is "File" and a path from the folder it runs in, which can climb out of it.
    if let (Some(verb), Some(path)) = (verb, input.get("path").and_then(text)) {
        tool.title = format!("{verb} {path}");
    }
}

/// The call a permission is about, by what the request alone says of it.
pub fn of_request(call: &Value) -> Tool {
    let mut tool = Tool { title: call["title"].as_str().unwrap_or_default().into(), name: declared_name(call), kind: text(&call["kind"]), raw_input: call["rawInput"].clone(), ..Default::default() };
    unwrap(&mut tool);
    tool
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::{edits, errand, heading, mcp};
    use serde_json::json;

    /// As agy 1.6.4 sends it, in a request and in the updates.
    fn wrapped(server: &str, name: &str, given: Value) -> Value {
        json!({"name": "call_mcp_tool", "kind": "execute", "title": format!("MCP Tool {name}"), "rawInput": {"ServerName": server, "ToolName": name, "Arguments": given}})
    }

    #[test]
    fn a_wrapped_mcp_call_is_the_call_inside_it() {
        let tool = of_request(&wrapped("github", "get_issue", json!({"id": "42"})));
        assert_eq!(mcp(&tool), Some(("github".into(), "get_issue".into(), json!({"id": "42"}))));
        assert_eq!((tool.title.as_str(), tool.kind.as_deref()), ("Github \u{b7} Get Issue", Some("other")));
        let said = heading(&tool);
        assert_eq!((said.server.as_deref(), said.title.as_str(), said.detail.as_deref()), (Some("Github"), "Get Issue", Some("42")));
        assert!(errand(&of_request(&wrapped("agents", "agent", json!({"prompt": "Look at it"})))).is_some());
    }

    #[test]
    fn a_call_said_again_is_unwrapped_again() {
        let mut tool = of_request(&wrapped("plan", "plan_get", json!({})));
        let once = tool.clone();
        (tool.title, tool.kind, tool.raw_input) = ("MCP Tool plan_get".into(), Some("execute".into()), wrapped("plan", "plan_get", json!({}))["rawInput"].clone());
        unwrap(&mut tool);
        assert_eq!(tool, once);
        unwrap(&mut tool);
        assert_eq!(tool, once);
    }

    #[test]
    fn a_command_and_a_change_are_given_as_everyone_gives_them() {
        let run = of_request(&json!({"name": "run_command", "kind": "execute", "title": "ls", "rawInput": {"CommandLine": "ls", "toolSummary": "List it", "IsDaemon": false, "WaitMsBeforeAsync": 10000}}));
        assert_eq!(run.raw_input, json!({"command": "ls", "description": "List it", "IsDaemon": false}));
        let edit = of_request(&json!({"name": "edit_file", "kind": "edit", "title": "File ../../w/a.txt", "rawInput": {"Path": "/w/a.txt", "Target": "one", "Replacement": "two"}}));
        let change = edits(&edit).remove(0);
        assert_eq!((change.path.as_deref(), change.old.as_str(), change.new.as_str()), (Some("/w/a.txt"), "one", "two"));
        let said = heading(&edit);
        assert_eq!((said.title.as_str(), said.file.as_deref()), ("Edit", Some("/w/a.txt")));
    }

    #[test]
    fn its_own_list_of_steps_is_a_checklist() {
        let call = json!({"name": "update_steps", "kind": "other", "title": "Run update_steps", "rawInput": {"steps": [{"title": "Look", "status": "done"}, {"title": "Fix", "status": "in_progress"}, {"title": "Check", "status": "pending"}]}});
        let mut tool = of_request(&call);
        let todos = json!([{"text": "Look", "status": "completed"}, {"text": "Fix", "status": "in_progress"}, {"text": "Check", "status": "pending"}]);
        assert_eq!(crate::views::todos(&tool), todos.as_array());
        assert_eq!(heading(&tool).title, "Update the steps");
        let once = tool.clone();
        (tool.title, tool.raw_input) = ("Run update_steps".into(), call["rawInput"].clone());
        unwrap(&mut tool);
        assert_eq!(tool, once);
    }

    #[test]
    fn what_others_send_is_left_as_it_is() {
        for call in [
            json!({"name": "mcp__crm__call", "kind": "other", "title": "x", "rawInput": {"ServerName": "a", "ToolName": "b"}}),
            json!({"name": "mcp__files__read", "kind": "read", "title": "x", "rawInput": {"Path": "/a"}}),
            json!({"name": "read_file", "kind": "read", "title": "Read a", "rawInput": {"path": "/a"}}),
        ] {
            let tool = of_request(&call);
            assert_eq!((tool.name.as_deref(), tool.title.as_str(), &tool.raw_input), (call["name"].as_str(), call["title"].as_str().unwrap(), &call["rawInput"]));
        }
    }
}
