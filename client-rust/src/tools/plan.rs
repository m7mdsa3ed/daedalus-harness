//! The harness's plan server: a thread's plan, kept on a card of the board. Every one of its tools
//! answers the whole plan. A port of client/src/lib/tools/plan-board.ts.

use super::{Tool, mcp, reply};
use crate::{fold::text, wire::one_line};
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
    let whole = |key: &str| text(&args[key]).map(|t| t.trim().to_string());
    Some(match name.as_str() {
        "plan_get" => ("Read the plan".into(), None),
        "plan_set" => ("Write the plan".into(), args["todos"].as_array().filter(|l| !l.is_empty()).map(|l| crate::ui::plural(l.len(), "todo"))),
        "plan_note" => ("Comment on the plan".into(), whole("body")),
        _ => {
            let word = match args["status"].as_str() {
                Some("pending") => "Reopen",
                Some("in_progress") => "Start",
                Some("completed") => "Finish",
                _ => "Update",
            };
            let (id, nth, sub) = (text(&args["id"]), args["index"].as_u64(), args["sub"].as_u64());
            let todos = plan_todos(tool).unwrap_or_default();
            let place = |list: Option<&Vec<Value>>, n: u64| list?.get((n as usize).checked_sub(1)?).cloned();
            let todo = match (&id, nth) {
                (Some(id), _) => todos.iter().flat_map(|t| std::iter::once(t).chain(t["steps"].as_array().into_iter().flatten())).find(|t| t["id"] == **id).cloned(),
                (None, Some(n)) => place(Some(&todos), n).and_then(|t| match sub {
                    Some(sub) => place(t["steps"].as_array(), sub),
                    None => Some(t),
                }),
                _ => None,
            };
            let numbered = |n| sub.map_or_else(|| format!("todo {n}"), |sub| format!("todo {n}.{sub}"));
            let target = todo.and_then(|t| text(&t["text"])).map(|t| one_line(&t)).or_else(|| nth.map(numbered)).unwrap_or_else(|| "a todo".into());
            (format!("{word} {target}"), whole("note"))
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
        tool.raw_output = json!(json!({"plan": {"todos": [{"id": "a", "text": "One", "steps": [{"id": "b", "text": "Half"}]}]}}).to_string());
        tool.raw_input = json!({"index": 1, "sub": 1, "status": "completed"});
        assert_eq!(plan_heading(&tool).unwrap().0, "Finish Half");
        tool.raw_input = json!({"id": "b", "status": "pending"});
        assert_eq!(plan_heading(&tool).unwrap().0, "Reopen Half");
    }
}
