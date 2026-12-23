//! The tools with little behind them: the todo list, the question, the goal and
//! the in-process subagents.

use super::{Rt, Tool, definition};
use crate::env::ModelRole;
use crate::error::Failure;
use crate::goal::Goal;
use crate::subagent::{self, Brief};
use crate::util::{Json, now_ms, uuid};
use serde_json::{Map, Value, json};

pub fn write_todos(rt: &Rt) -> Tool {
    let emit = rt.emit.clone();
    Tool::new(definition("write_todos"), move |input, _| {
        let entries: Vec<Value> = input
            .list("todos")
            .iter()
            .map(|t| json!({ "content": t["content"], "status": t["status"], "priority": t.text("priority").unwrap_or("medium") }))
            .collect();
        emit.update(json!({ "sessionUpdate": "plan", "entries": entries }));
        async { Ok("Todo list updated.".into()) }
    })
}

/// A question rides ACP's elicitation: options become a titled choice, none a
/// line of text. A decline is a real answer, and the turn goes on.
pub fn ask_user(rt: &Rt) -> Tool {
    let rt = rt.clone();
    Tool::new(definition("ask_user"), move |input, ctx| {
        let rt = rt.clone();
        async move {
            let questions = input.list("questions");
            let asked = |q: &Value| q.text("question").unwrap_or_default().to_string();
            let mut properties = Map::new();
            for (i, q) in questions.iter().enumerate() {
                let mut field = json!({ "type": "string", "title": asked(q) });
                let options = q.list("options");
                if !options.is_empty() {
                    field["oneOf"] = options
                        .iter()
                        .map(|o| {
                            let mut choice = json!({ "const": o["label"], "title": o["label"] });
                            if let Some(description) = o.text("description").filter(|d| !d.is_empty()) {
                                choice["description"] = description.into();
                            }
                            choice
                        })
                        .collect();
                }
                properties.insert(format!("q{}", i + 1), field);
            }
            let message = if let [only] = questions { asked(only) } else { "The agent has questions".into() };
            let params = json!({
                "sessionId": rt.session.id, "mode": "form", "message": message,
                "requestedSchema": { "type": "object", "properties": properties },
            });
            let answer = tokio::select! {
                answer = rt.agent.peer.request("elicitation/create", params) => answer?,
                () = ctx.abort.cancelled() => return Err(Failure::aborted()),
            };
            match answer.text("action") {
                Some("decline") => return Ok("The user skipped the question.".into()),
                Some("accept") => {}
                _ => return Err(Failure::new("The user cancelled the question.")),
            }
            let answers: Vec<String> = questions
                .iter()
                .enumerate()
                .map(|(i, q)| {
                    let said = match answer["content"].get(format!("q{}", i + 1)) {
                        None | Some(Value::Null) => "(no answer)".into(),
                        Some(Value::String(text)) => text.clone(),
                        Some(other) => other.to_string(),
                    };
                    format!("{}\n→ {said}", asked(q))
                })
                .collect();
            Ok(answers.join("\n\n").into())
        }
    })
}

pub fn get_goal(rt: &Rt) -> Tool {
    let session = rt.session.clone();
    Tool::new(definition("get_goal"), move |_, _| {
        let said = Goal::describe(session.goal.borrow().as_ref());
        async { Ok(said.into()) }
    })
}

pub fn update_goal(rt: &Rt) -> Tool {
    let rt = rt.clone();
    Tool::new(definition("update_goal"), move |input, _| {
        let status = input.text("status").unwrap_or_default().to_string();
        let mut goal = rt.session.goal.borrow_mut();
        // One the user paused or cleared while this step ran is theirs now.
        let said = match goal.as_mut().filter(|g| g.active()) {
            None => "No active goal to update.".into(),
            Some(goal) => {
                goal.status = status.clone();
                goal.last_reason = input.text("reason").map(str::trim).filter(|r| !r.is_empty()).map(Into::into);
                goal.updated_at = now_ms();
                rt.emit.goal(Some(goal));
                format!("Goal marked {status}.")
            }
        };
        async { Ok(said.into()) }
    })
}

/// `task`, naming the profile's roles so the words cannot drift from what a
/// `role` resolves to.
pub fn task(rt: &Rt) -> Tool {
    let mut spec = definition("task");
    let roles = &rt.agent.env.model_roles;
    if !roles.is_empty() {
        let list: Vec<String> = roles
            .iter()
            .map(|ModelRole { id, label, description, .. }| match description.as_str() {
                "" => format!("`{id}` ({label})"),
                words => format!("`{id}` ({label} — {words})"),
            })
            .collect();
        let clause = format!(" Run it on a named role instead of the session model: {}. Pass an exact `model` to override the role; with neither it runs on the session model.", list.join(", "));
        spec.description = spec.description.map(|d| d + &clause);
    }
    let rt = rt.clone();
    Tool::new(spec, move |input, ctx| {
        let rt = rt.clone();
        async move {
            let text = |key: &str| input.text(key).filter(|v| !v.is_empty());
            let (mut model, mut role) = (text("model").map(String::from), None);
            if let (None, Some(wanted)) = (&model, text("role")) {
                let roles = &rt.agent.env.model_roles;
                let found = roles.iter().find(|r| r.id == wanted);
                let found = found.or_else(|| roles.iter().find(|r| r.label.to_lowercase() == wanted.to_lowercase()));
                // An answer the model can act on, not a failure.
                let Some(found) = found else {
                    let known: Vec<&str> = roles.iter().map(|r| r.id.as_str()).collect();
                    let known = if known.is_empty() { "(none)".into() } else { known.join(", ") };
                    return Ok(format!("Unknown role '{wanted}'. Known roles: {known}.").into());
                };
                model = Some(found.model.clone()).filter(|m| !m.is_empty());
                role = Some(found.id.clone());
            }
            let brief = Brief {
                name: text("description").unwrap_or("task").into(),
                prompt: text("prompt").unwrap_or_default().into(),
                call: ctx.id.clone(),
                existing: None,
                model,
                role,
            };
            subagent::run(&rt, brief).await.map(Value::String)
        }
    })
}

pub fn list_agents(rt: &Rt) -> Tool {
    let rt = rt.clone();
    Tool::new(definition("list_agents"), move |_, _| {
        let children: Vec<Value> = rt
            .agent
            .store
            .subagents(&rt.session.id)
            .into_iter()
            .map(|e| json!({ "id": e.id, "name": e.name, "task": e.task, "status": e.status }))
            .collect();
        async { Ok(children.into()) }
    })
}

pub fn send_message(rt: &Rt) -> Tool {
    let rt = rt.clone();
    Tool::new(definition("send_message"), move |input, _| {
        let rt = rt.clone();
        async move {
            let agent = input.text("agent").unwrap_or_default().to_string();
            let brief = Brief {
                name: agent.clone(),
                prompt: input.text("message").unwrap_or_default().into(),
                call: format!("message-{}", uuid()),
                existing: Some(agent),
                model: None,
                role: None,
            };
            subagent::run(&rt, brief).await.map(Value::String)
        }
    })
}
