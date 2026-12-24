//! The harness's plan server: a thread's plan, kept on a card of the board. Every one of its tools
//! answers the whole plan. A port of client/src/lib/tools/plan-board.ts.

use super::{Tool, clip, mcp, reply};
use crate::fold::text;
use serde_json::Value;

/// The tool's name and its arguments.
pub fn plan_call(tool: &Tool) -> Option<(String, Value)> {
    let (server, name, args) = mcp(tool)?;
    (server == "plan" && matches!(name.as_str(), "plan_get" | "plan_set" | "plan_step" | "plan_note")).then_some((name, args))
}

fn answer(tool: &Tool) -> Value {
    serde_json::from_str(reply(tool).text.trim()).unwrap_or_default()
}

/// The plan as the board held it when the call was answered.
pub fn plan_todos(tool: &Tool) -> Option<Vec<Value>> {
    let answer = answer(tool);
    let list = answer["plan"]["todos"].as_array().or(answer["todos"].as_array())?;
    Some(list.iter().filter(|t| text(&t["text"]).is_some()).cloned().collect::<Vec<_>>()).filter(|l| !l.is_empty())
}

/// Somebody else had changed the plan, so nothing was written.
pub fn plan_refused(tool: &Tool) -> bool {
    answer(tool)["applied"] == false
}

pub fn plan_heading(tool: &Tool) -> Option<(String, Option<String>)> {
    let (name, args) = plan_call(tool)?;
    let first = |key: &str| text(&args[key]).and_then(|t| t.lines().next().map(|l| clip(l, 120)));
    Some(match name.as_str() {
        "plan_get" => ("Read the plan".into(), None),
        "plan_set" => ("Write the plan".into(), args["todos"].as_array().filter(|l| !l.is_empty()).map(|l| crate::ui::plural(l.len(), "todo"))),
        "plan_note" => ("Comment on the plan".into(), first("body")),
        _ => {
            let word = match args["status"].as_str() {
                Some("pending") => "Reopen",
                Some("in_progress") => "Start",
                Some("completed") => "Finish",
                _ => "Update",
            };
            let (id, nth) = (text(&args["id"]), args["index"].as_u64());
            let todos = plan_todos(tool).unwrap_or_default();
            let todo = match (&id, nth) {
                (Some(id), _) => todos.iter().find(|t| t["id"] == **id),
                (None, Some(n)) => (n as usize).checked_sub(1).and_then(|n| todos.get(n)),
                _ => None,
            };
            let target = todo.and_then(|t| text(&t["text"])).map(|t| clip(&t, 60)).or_else(|| nth.map(|n| format!("todo {n}"))).unwrap_or_else(|| "a todo".into());
            (format!("{word} {target}"), first("note"))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    #[test]
    fn a_step_is_named_by_the_plan_it_answered() {
        let mut tool = Tool { name: Some("mcp__plan__plan_step".into()), raw_input: json!({"index": 2, "status": "completed", "note": "ok"}), ..Default::default() };
        assert_eq!(plan_heading(&tool), Some(("Finish todo 2".into(), Some("ok".into()))));
        tool.raw_output = json!(json!({"applied": false, "plan": {"todos": [{"id": "a", "text": "One"}, {"id": "b", "text": "Two"}]}}).to_string());
        assert_eq!(plan_heading(&tool).unwrap().0, "Finish Two");
        assert!(plan_refused(&tool));
        tool.raw_input = json!({"id": "a", "status": "in_progress"});
        assert_eq!(plan_heading(&tool).unwrap().0, "Start One");
    }
}
