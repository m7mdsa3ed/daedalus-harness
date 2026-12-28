//! The checklist a thread is working through, and where it is kept: on its card on the board when it
//! has one there, else in the conversation. The same reading as the web client's
//! (components/composer/todo-indicator.tsx), for the box and for the details. How it is drawn is here too.

use crate::{
    fold::{Item, Kind, Thread},
    i, motion,
    pages::fetch,
    theme::{Colors, colors, px},
    tools,
    ui::{self, col, icon, row},
    wire::Session,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
pub struct Todo {
    pub text: String,
    pub status: String,
    pub high: bool,
    /// A sub-step, drawn under the todo before it.
    pub sub: bool,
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
    /// The steps in the finished fold, or the ones in the open list. A todo and its sub-steps go together:
    /// into the fold once every one of them is done.
    fn under_fold(&self, done: bool) -> Vec<(usize, &Todo)> {
        let all: Vec<_> = self.todos.iter().enumerate().collect();
        all.chunk_by(|_, next| next.1.sub).filter(|family| family.iter().all(|(_, t)| t.done()) == done).flatten().copied().collect()
    }
    /// How many the fold holds.
    pub fn folded(&self) -> usize {
        self.under_fold(true).len()
    }
    pub fn part(&self) -> f32 {
        self.done() as f32 / self.todos.len().max(1) as f32
    }
    pub fn finished(&self) -> bool {
        self.todos.iter().all(Todo::done)
    }
    pub fn tone(&self, c: &Colors) -> Hsla {
        if self.finished() { c.success } else { c.primary }
    }
    fn done_label(&self) -> String {
        match self.folded() {
            1 if self.finished() => "1 step done".into(),
            n if self.finished() => format!("All {n} steps done"),
            n => format!("{n} done"),
        }
    }
    /// The step it is on, or the next one.
    pub fn current(&self) -> Option<&Todo> {
        let first = |want: fn(&Todo) -> bool| self.todos.iter().find(|t| want(t));
        first(|t| t.now() && t.sub).or_else(|| first(Todo::now)).or_else(|| first(|t| !t.done()))
    }
    pub fn title(&self) -> String {
        self.card.as_ref().map_or_else(|| "Checklist".into(), |c| format!("Plan \u{b7} {}", c.key))
    }
}

/// The plan server answers sub-steps under their todo (`steps`). A list is drawn flat, those marked.
fn flat(list: &[Value]) -> Vec<Value> {
    list.iter()
        .flat_map(|v| {
            let mut top = v.clone();
            let steps = top.as_object_mut().and_then(|o| o.remove("steps"));
            let under = steps.as_ref().and_then(Value::as_array).into_iter().flatten().filter(|s| s.is_object()).map(|s| {
                let mut s = s.clone();
                s["sub"] = true.into();
                s
            });
            std::iter::once(top).chain(under).collect::<Vec<_>>()
        })
        .collect()
}

/// Every list spells its lines its own way: `content`, `text` or `step`.
fn read(list: &[Value]) -> Vec<Todo> {
    flat(list)
        .iter()
        .filter_map(|v| {
            let text = v["content"].as_str().or(v["text"].as_str()).or(v["step"].as_str()).filter(|t| !t.is_empty())?;
            Some(Todo { text: text.into(), status: v["status"].as_str().unwrap_or("pending").into(), high: v["priority"] == "high", sub: v["sub"] == true })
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
    on_board(s, cx).or_else(|| Some(Checklist { todos: said(&thread.items)?, card: None, notes: None }))
}

/// The list on its card alone, which costs no look through the conversation.
pub fn on_board(s: &Session, cx: &App) -> Option<Checklist> {
    let kept = (!s.draft).then(|| fetch(&format!("/api/sessions/{}/plan", s.id), cx)).flatten();
    kept.and_then(|p| board(&p))
}

/// The way to the card: the plan names it, and the card names the board it is on.
pub fn way(card: &Card, cx: &App) -> Option<crate::route::Route> {
    let task = fetch(&format!("/api/tasks/{}", card.id), cx)?;
    Some(crate::route::Route::Board(Some(format!("{}?task={}", task["task"]["boardId"].as_str()?, card.id))))
}

/// A list reads from one side: its marks stand in one column.
fn reads_rtl(todos: &[Todo]) -> bool {
    gpui_kit::reads_rtl(&todos.iter().map(|t| t.text.as_str()).collect::<Vec<_>>().join(" "))
}

/// Where a step stands: a filled disc for done, a ring with a dot for the one it is on, an empty ring for the rest.
fn mark(todo: &Todo, c: &Colors) -> Div {
    let disc = row().justify_center().flex_shrink_0().size(px(16.)).rounded_full();
    if todo.done() {
        disc.bg(c.success.opacity(0.16)).child(icon(i!("check"), 10., c.success))
    } else if todo.now() {
        disc.border(px(1.5)).border_color(c.tint).child(div().size(px(6.)).rounded_full().bg(c.tint))
    } else {
        disc.border(px(1.5)).border_color(c.muted_fg.opacity(0.45))
    }
}

/// A step. `whole` has all of its words; without it they are cut to one line, for a side column.
fn line(n: usize, todo: &Todo, rtl: bool, whole: bool, c: &Colors) -> AnyElement {
    let (size, tall) = if whole { (13., 19.) } else { (12.5, 18.) };
    let line = row()
        .when(rtl, |d| d.flex_row_reverse())
        .items_start()
        .w_full()
        .px(px(6.))
        .when(todo.sub, |d| if rtl { d.pr(px(32.)) } else { d.pl(px(32.)) })
        .py(px(4.))
        .gap(px(10.))
        .rounded(px(8.))
        .text_size(px(size))
        .line_height(px(tall))
        .when(todo.now(), |d| d.bg(c.lift))
        .child(row().flex_shrink_0().h(px(tall)).child(mark(todo, c)))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .when(!whole, |d| d.truncate())
                .when(rtl, |d| d.text_right())
                .map(|d| if todo.done() { d.text_color(c.muted_fg) } else if todo.now() { d.font_weight(FontWeight::MEDIUM) } else { d.text_color(c.foreground.opacity(0.8)) })
                .child(todo.text.clone()),
        )
        .when(todo.high && !todo.done(), |d| d.child(row().flex_shrink_0().h(px(tall)).child(div().size(px(6.)).rounded_full().bg(c.destructive))));
    if whole { line.into_any_element() } else { line.id(("todo", n)).tooltip(ui::tip_of(todo.text.clone())).into_any_element() }
}

/// The steps that are done, or the ones that are left.
pub fn lines(list: &Checklist, done: bool, whole: bool, c: &Colors) -> Div {
    let rtl = reads_rtl(&list.todos);
    col().w_full().children(list.under_fold(done).into_iter().map(|(n, t)| line(n, t, rtl, whole, c)))
}

/// A list as a call or a plan gave it, in its own order.
pub fn given(entries: &[Value], c: &Colors) -> Div {
    let todos = read(entries);
    let rtl = reads_rtl(&todos);
    col().w_full().children(todos.iter().enumerate().map(|(n, t)| line(n, t, rtl, true, c)))
}

/// The list a call keeps or was answered with. What the plan server answered is what the board holds.
fn entries(item: &Item) -> Option<Vec<Value>> {
    match &item.kind {
        Kind::Plan { entries, .. } => Some(entries.clone()).filter(|l| !l.is_empty()),
        Kind::Tool(tool) if tools::plan_call(tool).is_some() => tools::plan_todos(tool).or_else(|| crate::views::todos(tool).cloned()),
        Kind::Tool(tool) => crate::views::todos(tool).cloned(),
        _ => None,
    }
}

/// The list as it was before this row wrote it. A subagent's follows only its own.
pub fn before(items: &[Item], id: &str) -> Vec<Value> {
    let Some(at) = items.iter().position(|i| i.id == id) else { return Vec::new() };
    items[..at].iter().rev().filter(|i| i.parent_id == items[at].parent_id).find_map(entries).unwrap_or_default()
}

/// What stays the same of a step while its words and its state change.
fn key_of(entry: &Value) -> Option<&str> {
    ["id", "content", "text", "step"].iter().find_map(|k| entry[*k].as_str())
}

/// Only the steps that are new or have moved on, a sub-step still under its todo. An agent writes the
/// whole list to tick one box.
fn moved(entries: &[Value], before: &[Value]) -> Vec<Value> {
    let fresh = |e: &Value| !before.iter().any(|b| key_of(b) == key_of(e) && b["status"] == e["status"]);
    let sub = |e: &Value| e["sub"] == true;
    let kept = |(n, e): &(usize, &Value)| fresh(e) || !sub(e) && entries[n + 1..].iter().take_while(|s| sub(s)).any(&fresh);
    entries.iter().enumerate().filter(kept).map(|(_, e)| e.clone()).collect()
}

/// A list as it was written: what changed since the one before it, and all of it on request.
pub fn written(id: &str, entries: &[Value], before: &[Value], window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let (entries, before) = (&flat(entries), &flat(before));
    if before.is_empty() {
        return given(entries, &c).into_any_element();
    }
    let all = window.use_keyed_state(SharedString::from(format!("{id}-all-todos")), cx, |_, _| false);
    let on = *all.read(cx);
    let changes = moved(entries, before);
    let list = if on {
        given(entries, &c)
    } else if changes.is_empty() {
        div().px(px(6.)).py(px(4.)).text_size(px(13.)).text_color(c.muted_fg).child("No changes to the list")
    } else {
        given(&changes, &c)
    };
    let label = if on { "Show changes only".to_string() } else { format!("Show full list ({})", entries.len()) };
    col()
        .w_full()
        .gap(px(4.))
        .child(list)
        .child(row().child(ui::button(SharedString::from(format!("{id}-flip-todos")), label).glyph(if on { i!("chevron-up") } else { i!("list") }).look(ui::Look::Ghost).dim(ui::Dim::Xs).on_click(move |_, _, cx| all.update(cx, |all, cx| {
            *all = !*all;
            cx.notify();
        }))))
        .into_any_element()
}

/// The body of a call that keeps a list.
pub fn call(id: &str, tool: &tools::ToolRef, before: &[Value], window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let plan = tools::plan_call(tool);
    let refused = plan.is_some() && tools::plan_refused(tool);
    let entries = plan.as_ref().and_then(|_| tools::plan_todos(tool)).or_else(|| crate::views::todos(tool).cloned()).unwrap_or_default();
    // The other tools of the plan server show where the plan stands, not what they moved.
    let whole = plan.is_some_and(|(name, _)| name != "plan_set");
    col()
        .w_full()
        .gap(px(4.))
        .when(refused, |d| d.child(div().px(px(6.)).text_size(px(13.)).text_color(c.muted_fg).child("Not written: the plan had changed since it was read. This is the plan as it stands.")))
        .child(written(id, &entries, if whole { &[] } else { before }, window, cx))
        .into_any_element()
}

/// A line that opens on more, its mark in the column of the steps' own.
fn flap(id: &'static str, mark: impl IntoElement, label: impl Into<SharedString>, open: bool, c: &Colors, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let turned = motion::follow((ElementId::from(id), "turn"), if open { 1. } else { 0. }, motion::Feel(0.32, 0.92), window, cx).clamp(0., 1.);
    row()
        .id(id)
        .role(Role::Button)
        .aria_expanded(open)
        .w_full()
        .px(px(6.))
        .py(px(4.))
        .gap(px(10.))
        .rounded(px(8.))
        .cursor_pointer()
        .hover(|s| s.bg(c.hover))
        .text_size(px(12.5))
        .line_height(px(18.))
        .text_color(c.muted_fg)
        .child(row().justify_center().flex_shrink_0().size(px(16.)).child(mark))
        .child(div().flex_1().min_w_0().truncate().child(label.into()))
        .child(icon(i!("chevron-right"), 13., c.muted_fg).with_transformation(Transformation::rotate(percentage(turned * 0.25))))
        .map(|d| crate::steps::reach(d, c))
}

/// The line the finished steps are folded behind.
pub fn done_flap(id: &'static str, list: &Checklist, open: bool, c: &Colors, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let all = list.finished();
    let mark = icon(i!("check-check"), 14., if all { c.success } else { c.muted_fg });
    flap(id, mark, list.done_label(), open, c, window, cx).when(all, |d| d.text_color(c.foreground).font_weight(FontWeight::MEDIUM))
}

/// The line the plan's prose is folded behind.
pub fn notes_flap(id: &'static str, open: bool, c: &Colors, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    flap(id, icon(i!("file-text"), 14., c.muted_fg), "Plan notes", open, c, window, cx)
}

/// The plan's prose, in a box that scrolls by itself.
pub fn notes(id: &'static str, text: String, cx: &App) -> AnyElement {
    let prose = crate::transcript::brief(SharedString::from(format!("{id}-prose")), text, cx);
    div().w_full().pt(px(4.)).child(div().rounded(px(10.)).bg(colors(cx).lift).overflow_hidden().child(ui::scroller(id, div().p(px(10.)).child(prose)).tall(220.).wraps(true))).into_any_element()
}

/// All of it, for the panel its mark in the box opens: how far it is, the steps that are left in full,
/// and the finished ones and the notes behind a line each.
pub fn panel(list: &Checklist, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let bar = ui::meter("todo-bar", list.part(), list.tone(&c), &c, window, cx);
    let flips = |state: &Entity<bool>| {
        let state = state.clone();
        move |_: &ClickEvent, _: &mut Window, cx: &mut App| {
            state.update(cx, |on, cx| {
                *on = !*on;
                cx.notify();
            })
        }
    };
    let over = (list.folded() > 0).then(|| {
        let state = window.use_keyed_state("todo-done-open", cx, |_, _| false);
        let open = *state.read(cx);
        let key = done_flap("todo-done", list, open, &c, window, cx).on_click(flips(&state));
        let body = ui::fold("todo-done-fold", open, window, cx, |_, _| lines(list, true, true, &c).into_any_element());
        col().w_full().child(key).children(body)
    });
    let told = list.notes.clone().map(|text| {
        let state = window.use_keyed_state("todo-notes-open", cx, |_, _| false);
        let open = *state.read(cx);
        let key = notes_flap("todo-notes", open, &c, window, cx).on_click(flips(&state));
        let body = ui::fold("todo-notes-fold", open, window, cx, |_, cx| notes("todo-notes-text", text, cx));
        col().w_full().child(key).children(body)
    });
    col()
        .px(px(8.))
        .py(px(4.))
        .gap(px(8.))
        .child(bar)
        .child(col().mx(px(-6.)).when(!list.finished(), |d| d.child(lines(list, false, true, &c))).children(over).children(told))
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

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

    #[test]
    fn a_list_written_again_is_what_it_changed() {
        let was = [json!({"content": "a", "status": "in_progress"}), json!({"content": "b", "status": "pending"})];
        let now = [json!({"content": "a", "status": "completed"}), json!({"content": "b", "status": "pending"}), json!({"content": "c", "status": "pending"})];
        assert_eq!(moved(&now, &was), [now[0].clone(), now[2].clone()]);
        assert!(moved(&was, &was).is_empty());
        // A sub-step that moved brings its todo, which did not.
        let plan = |state: &str| flat(&[json!({"id": "1", "status": "pending", "steps": [{"id": "2", "status": state}, {"id": "3", "status": "pending"}]})]);
        assert_eq!(moved(&plan("completed"), &plan("pending")), plan("completed")[..2]);
    }

    #[test]
    fn sub_steps_follow_their_todo_and_fold_with_it() {
        let todos = read(&[
            json!({"text": "a", "status": "in_progress", "steps": [{"text": "a1", "status": "completed"}, {"text": "a2", "status": "in_progress"}]}),
            json!({"text": "b", "status": "completed", "steps": [{"text": "b1", "status": "completed"}]}),
        ]);
        let list = Checklist { todos, card: None, notes: None };
        let texts = |done| list.under_fold(done).iter().map(|(_, t)| t.text.as_str()).collect::<Vec<_>>();
        assert_eq!((texts(false), texts(true)), (vec!["a", "a1", "a2"], vec!["b", "b1"]));
        assert_eq!((list.done(), list.folded(), list.current().unwrap().text.as_str()), (3, 2, "a2"));
    }

    #[test]
    fn the_finished_steps_say_whether_they_are_all_of_them() {
        let says = |states: &[&str]| {
            let todos = states.iter().map(|s| Todo { text: "a".into(), status: s.to_string(), high: false, sub: false }).collect();
            Checklist { todos, card: None, notes: None }.done_label()
        };
        assert_eq!(says(&["completed", "in_progress", "pending"]), "1 done");
        assert_eq!(says(&["completed"]), "1 step done");
        assert_eq!(says(&["completed", "completed"]), "All 2 steps done");
    }
}
