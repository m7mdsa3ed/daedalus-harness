//! The checklist a thread is working through, and where it is kept: on its card on the board when it
//! has one there, else in the conversation. The same reading as the web client's
//! (components/composer/todo-indicator.tsx), for the box and for the details.

use crate::{
    fold::{Item, Kind, Thread},
    i,
    pages::fetch,
    theme::{Colors, px},
    tools,
    ui::{self, col, icon, row},
    wire::Session,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq)]
pub struct Todo {
    pub text: String,
    pub status: String,
    pub high: bool,
}

impl Todo {
    pub fn done(&self) -> bool {
        self.status == "completed"
    }
    pub fn now(&self) -> bool {
        self.status == "in_progress"
    }
}

/// The board's card a plan is on.
#[derive(Clone, Debug, PartialEq)]
pub struct Card {
    pub id: String,
    pub key: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Checklist {
    pub todos: Vec<Todo>,
    pub card: Option<Card>,
    pub notes: Option<String>,
}

impl Checklist {
    pub fn done(&self) -> usize {
        self.todos.iter().filter(|t| t.done()).count()
    }
    pub fn part(&self) -> f32 {
        self.done() as f32 / self.todos.len().max(1) as f32
    }
    /// The step it is on, or the next one.
    pub fn current(&self) -> Option<&Todo> {
        self.todos.iter().find(|t| t.now()).or_else(|| self.todos.iter().find(|t| !t.done()))
    }
    pub fn title(&self) -> String {
        self.card.as_ref().map_or_else(|| "Checklist".into(), |c| format!("Plan \u{b7} {}", c.key))
    }
}

/// Every list spells its lines its own way: `content`, `text` or `step`.
fn read(list: &[Value]) -> Vec<Todo> {
    list.iter()
        .filter_map(|v| {
            let text = v["content"].as_str().or(v["text"].as_str()).or(v["step"].as_str()).filter(|t| !t.is_empty())?;
            Some(Todo { text: text.into(), status: v["status"].as_str().unwrap_or("pending").into(), high: v["priority"] == "high" })
        })
        .collect()
}

/// What the plan server answered, which is the whole plan as the board has it.
fn answered(tool: &tools::ToolRef) -> Option<Vec<Todo>> {
    let answer: Value = serde_json::from_str(tools::output(tool).trim()).ok()?;
    let list = answer["plan"]["todos"].as_array().or(answer["todos"].as_array())?;
    Some(read(list)).filter(|l| !l.is_empty())
}

/// The list the conversation itself holds. A subagent's is its own, and never the thread's.
pub fn said(items: &[Item]) -> Option<Vec<Todo>> {
    let own = || items.iter().rev().filter(|i| i.parent_id.is_none());
    for tool in own().filter_map(Item::tool) {
        let plan = tools::mcp(tool).is_some_and(|(server, name, _)| server == "plan" && matches!(name.as_str(), "plan_get" | "plan_set" | "plan_step" | "plan_note"));
        if plan && let Some(list) = answered(tool) {
            return Some(list);
        }
        if let Some(list) = crate::views::todos(tool) {
            return Some(read(list)).filter(|l| !l.is_empty());
        }
    }
    own().find_map(|i| match &i.kind {
        Kind::Plan { entries, .. } if !entries.is_empty() => Some(read(entries)),
        _ => None,
    })
    .filter(|l| !l.is_empty())
}

/// The plan as the board answered it, when it is on a card and has something to do.
fn board(plan: &Value) -> Option<Checklist> {
    let card = Card { id: plan["task"]["id"].as_str()?.into(), key: plan["task"]["key"].as_str().unwrap_or("it").into() };
    let todos = read(plan["todos"].as_array()?);
    let notes = plan["markdown"].as_str().map(str::trim).filter(|m| !m.is_empty()).map(str::to_string);
    (!todos.is_empty()).then_some(Checklist { todos, card: Some(card), notes })
}

pub fn of(s: &Session, thread: &Thread, cx: &App) -> Option<Checklist> {
    let kept = (!s.draft).then(|| fetch(&format!("/api/sessions/{}/plan", s.id), cx)).flatten();
    kept.and_then(|p| board(&p)).or_else(|| Some(Checklist { todos: said(&thread.items)?, card: None, notes: None }))
}

/// The way to the card: the plan names it, and the card names the board it is on.
pub fn way(card: &Card, cx: &App) -> Option<crate::route::Route> {
    let task = fetch(&format!("/api/tasks/{}", card.id), cx)?;
    Some(crate::route::Route::Board(Some(format!("{}?task={}", task["task"]["boardId"].as_str()?, card.id))))
}

/// The whole list, each line in full.
pub fn whole(list: &Checklist, c: &Colors) -> Div {
    let entries: Vec<Value> = list.todos.iter().map(|t| json!({"content": t.text, "status": t.status})).collect();
    crate::transcript::todo_list(&entries, c).text_size(px(13.)).line_height(px(19.))
}

/// One line a step, for a side column: the one it is on set apart.
pub fn line(n: usize, todo: &Todo, c: &Colors) -> AnyElement {
    let (glyph, tone) = if todo.done() { (i!("circle-check"), c.success) } else if todo.now() { (i!("circle-dot"), c.tint) } else { (i!("circle"), c.muted_fg) };
    let rtl = gpui_kit::reads_rtl(&todo.text);
    row()
        .id(("todo", n))
        .when(rtl, |d| d.flex_row_reverse())
        .min_h(px(26.))
        .mx(px(-6.))
        .px(px(6.))
        .gap(px(8.))
        .rounded(px(8.))
        .text_size(px(12.5))
        .line_height(px(18.))
        .when(todo.now(), |d| d.bg(c.lift))
        .child(icon(glyph, 14., tone))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .when(rtl, |d| d.text_right())
                .map(|d| if todo.done() { d.text_color(c.muted_fg).line_through() } else if todo.now() { d.font_weight(FontWeight::MEDIUM) } else { d.text_color(c.foreground.opacity(0.8)) })
                .child(todo.text.clone()),
        )
        .when(todo.high && !todo.done(), |d| d.child(div().flex_shrink_0().size(px(6.)).rounded_full().bg(c.destructive)))
        .tooltip(ui::tip_of(todo.text.clone()))
        .into_any_element()
}

/// The steps that are left, for a side column.
pub fn open(list: &Checklist, c: &Colors) -> AnyElement {
    let lines: Vec<AnyElement> = list.todos.iter().enumerate().filter(|(_, t)| !t.done()).map(|(n, t)| line(n, t, c)).collect();
    col().w_full().children(lines).into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn thread(updates: &[Value]) -> Thread {
        let mut t = Thread::default();
        for update in updates {
            t.event(&json!({"ev": "update", "seq": 0, "at": 1, "update": update}), 1, false);
        }
        t
    }
    fn words(t: &Thread) -> String {
        said(&t.items).unwrap_or_default().iter().map(|t| format!("{}:{}", t.text, &t.status[..1])).collect::<Vec<_>>().join(" ")
    }
    fn call(id: &str, name: &str, input: Value, output: &str) -> Value {
        json!({"sessionUpdate": "tool_call", "toolCallId": id, "name": name, "title": name, "status": "completed", "rawInput": input, "rawOutput": output})
    }

    #[test]
    fn the_newest_answer_of_the_plan_server_is_the_list() {
        let plan = |done: &str| json!({"plan": {"todos": [{"id": "1", "text": "a", "status": done}, {"id": "2", "text": "b", "status": "pending"}]}}).to_string();
        let set = call("x", "mcp__plan__plan_set", json!({"todos": [{"text": "a", "status": "in_progress"}, {"text": "b"}]}), &plan("in_progress"));
        let step = call("y", "mcp__plan__plan_step", json!({"index": 1, "status": "completed"}), &plan("completed"));
        assert_eq!(words(&thread(&[set.clone(), step])), "a:c b:p");
        // A list of the runtime's own that came after it is newer.
        let own = call("z", "TodoWrite", json!({"todos": [{"content": "c", "status": "pending"}]}), "");
        assert_eq!(words(&thread(&[set, own])), "c:p");
    }

    #[test]
    fn a_plan_the_agent_sent_is_read_and_a_subagents_is_not() {
        let plan = json!({"sessionUpdate": "plan", "entries": [{"content": "a", "status": "completed"}, {"content": "b", "status": "in_progress"}]});
        let mut childs = call("k", "TodoWrite", json!({"todos": [{"content": "mine", "status": "pending"}]}), "");
        childs["_meta"] = json!({"claudeCode": {"parentToolUseId": "p"}});
        let t = thread(&[plan, call("p", "Task", json!({"prompt": "x"}), ""), childs]);
        assert_eq!(words(&t), "a:c b:i");
        assert_eq!(said(&thread(&[]).items), None);
    }

    #[test]
    fn a_plan_with_no_card_or_no_steps_is_not_the_boards() {
        let plan = |task: Value, todos: Value| board(&json!({"task": task, "todos": todos, "markdown": " Why \n"}));
        let steps = json!([{"text": "a", "status": "completed"}, {"text": "b", "status": "pending"}]);
        assert!(plan(Value::Null, steps.clone()).is_none() && plan(json!({"id": "t", "key": "WEB-1"}), json!([])).is_none());
        let list = plan(json!({"id": "t", "key": "WEB-1"}), steps).unwrap();
        assert_eq!((list.title().as_str(), list.done(), list.current().unwrap().text.as_str(), list.notes.as_deref()), ("Plan \u{b7} WEB-1", 1, "b", Some("Why")));
    }
}
