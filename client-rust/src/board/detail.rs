//! One task with everything about it: what it says, its steps, its parts, the threads that worked on
//! it, its links, and what has been said and done. Every change is kept as it is made.

use super::{
    Board, card,
    data::{self, Scope},
    editor::{Edited, Editor},
    fields::*,
    model::{self, Check, Task},
    walk::{Act, Walk},
};
use crate::{
    coming,
    float::{self, From, Item},
    i,
    pages::{failed, fetch},
    route::Route,
    sheet,
    store::{Tone, store},
    theme::{Colors, MONO, colors, px},
    transcript::prose,
    ui::{self, Dim, Input, Look, button, col, icon, key, row},
};
use gpui_kit::{
    component::input::{self, InputEvent, InputState, Textarea, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::{collections::HashMap, rc::Rc};

pub struct Detail {
    board: WeakEntity<Board>,
    id: String,
    title: Option<Entity<InputState>>,
    editor: Option<(String, Entity<Editor>)>,
    /// Words that have not been kept yet, and the wait before they are.
    unsaved: Option<String>,
    saving: Option<gpui_kit::Task<()>>,
    adder: card::Adder,
    comment: Entity<TextareaState>,
    editing: Option<(String, Entity<TextareaState>)>,
    link: String,
    history: bool,
    /// The rest of the properties, on a narrow panel, as the reader left them.
    more: Option<bool>,
    customs: HashMap<String, Entity<InputState>>,
    error: Option<String>,
    wide: Rc<std::cell::Cell<f32>>,
    /// How far the page is down, and how tall the facts beside it are: they stay where they are as it moves.
    scroll: ScrollHandle,
    facts: Rc<std::cell::Cell<f32>>,
    /// What the arrows go along: its steps, its parts, the threads on it, its links and what has been said.
    steps: Walk,
    under: Walk,
    ran: Walk,
    tied: Walk,
    said: Walk,
    /// What the name has the keyboard with while it is only read.
    named: FocusHandle,
}

const HINT: &str = "Add a description\u{2026}";

pub fn copy_link(task: &Task, scope: &Scope, cx: &mut App) {
    let path = format!("/board/{}?task={}", scope.board.id, task.id);
    let base = crate::platform::origin().or_else(|| store(cx).read(cx).server().map(|s| s.url.clone())).unwrap_or_default();
    cx.write_to_clipboard(ClipboardItem::new_string(format!("{base}{path}")));
    data::say(Tone::Success, &format!("Copied a link to {}", task.key(&scope.board.key)), cx);
}

/// What goes with a task that is deleted.
pub fn loses(task: &Task, scope: &Scope) -> String {
    let under = scope.children(&task.id);
    if under > 0 { format!("Its checklist, comments and history go with it, and its {under} {} detached. This cannot be undone.", if under == 1 { "child is" } else { "children are" }) } else { "Its checklist, comments and history go with it. This cannot be undone.".into() }
}

/// A step by what it is. One the server has not named yet is known by its place.
fn step_id(n: usize, step: &Check) -> String {
    if step.id.is_empty() { format!("step-{n}") } else { step.id.clone() }
}

/// The steps with one of them ticked, or not any more. Both travel: the server lets the status win over the box.
fn turned(task: &Task, n: usize) -> Vec<Check> {
    let mut steps = task.checklist.clone();
    let ticked = steps[n].state() == "completed";
    (steps[n].done, steps[n].status) = (!ticked, Some(if ticked { "pending" } else { "completed" }.into()));
    steps
}

fn without(task: &Task, n: usize) -> Vec<Check> {
    let mut steps = task.checklist.clone();
    steps.remove(n);
    steps
}

impl Detail {
    pub fn new(board: WeakEntity<Board>, id: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let comment = cx.new(|cx| TextareaState::new(window, cx).auto_grow(2, 10).placeholder("Write a comment\u{2026} markdown works"));
        cx.subscribe_in(&comment, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { secondary: true, .. } => this.post(window, cx),
            InputEvent::Change => cx.notify(),
            _ => {}
        })
        .detach();
        Self { board, id, title: None, editor: None, unsaved: None, saving: None, adder: Default::default(), comment, editing: None, link: "relates".into(), history: false, more: None, customs: HashMap::new(), error: None, wide: Rc::new(std::cell::Cell::new(0.)), scroll: ScrollHandle::new(), facts: Default::default(), steps: Walk::new(cx), under: Walk::new(cx), ran: Walk::new(cx), tied: Walk::new(cx), said: Walk::new(cx), named: cx.focus_handle().tab_stop(true) }
    }

    pub fn turn_to(&mut self, id: String, _: &mut Window, cx: &mut Context<Self>) {
        self.keep_name(cx);
        self.keep_words(cx);
        self.id = id;
        (self.title, self.editor, self.editing, self.more, self.error) = (None, None, None, None, None);
        self.customs.clear();
        self.scroll.set_offset(Default::default());
        self.adder = Default::default();
        cx.notify();
    }

    fn scope(&self, cx: &App) -> Option<Rc<Scope>> {
        let all = data::everything(cx)?;
        let board = all.board_of(&self.id).or_else(|| self.board.upgrade()?.read(cx).id.clone())?;
        Some(all.scope(&board))
    }

    fn task(&self, cx: &App) -> Option<Task> {
        self.scope(cx)?.task(&self.id).cloned()
    }

    fn patch(&mut self, patch: Value, cx: &mut Context<Self>) {
        let call = data::change(&self.id, patch, cx);
        cx.spawn(async move |this, cx| {
            let answer = call.await;
            let _ = this.update(cx, |this, cx| {
                this.error = answer.err().map(|e| format!("Couldn't save the change. {e}"));
                cx.notify();
            });
        })
        .detach();
    }

    fn set<T: Into<Value> + 'static>(&self, key: &'static str, cx: &Context<Self>) -> Done<T> {
        let this = cx.entity().downgrade();
        Rc::new(move |value: T, _, cx| {
            let mut patch = json!({});
            patch[key] = value.into();
            let _ = this.update(cx, |this, cx| this.patch(patch, cx));
        })
    }

    /// Keep the description now, if it has changed.
    fn keep_words(&mut self, cx: &mut Context<Self>) {
        self.saving = None;
        if let Some(text) = self.unsaved.take() {
            let text = text.trim();
            self.patch(json!({"description": if text.is_empty() { Value::Null } else { json!(text) }}), cx);
        }
    }

    pub fn leave(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.keep_name(cx);
        self.keep_words(cx);
        let board = self.board.clone();
        window.defer(cx, move |window, cx| drop(board.update(cx, |b, cx| b.shut_task(window, cx))));
    }

    fn open(&self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let (board, id) = (self.board.clone(), id.to_string());
        window.defer(cx, move |window, cx| drop(board.update(cx, |b, cx| b.open_task(&id, window, cx))));
    }

    /// Keep the name that is being written, if it is one and has changed.
    fn keep_name(&mut self, cx: &mut Context<Self>) {
        let Some(input) = self.title.take() else { return };
        let next = input.read(cx).value().trim().to_string();
        if !next.is_empty() && self.task(cx).is_some_and(|t| t.title != next) {
            self.patch(json!({"title": next}), cx);
        }
        cx.notify();
    }

    fn rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(task) = self.task(cx) else { return };
        let input = cx.new(|cx| InputState::new(window, cx).default_value(task.title.clone()));
        cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. } | InputEvent::Blur) {
                this.keep_name(cx);
            }
            if matches!(event, InputEvent::PressEnter { .. }) {
                window.focus(&this.named, cx);
            }
        })
        .detach();
        let own = input.clone();
        window.defer(cx, move |window, cx| own.update(cx, |i, cx| i.focus(window, cx)));
        self.title = Some(input);
        cx.notify();
    }

    fn post(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let body = self.comment.read(cx).value().trim().to_string();
        if body.is_empty() {
            return;
        }
        self.comment.update(cx, |i, cx| i.set_value("", window, cx));
        data::send("POST", format!("/api/tasks/{}/comments", self.id), Some(json!({"body": body})), "Couldn't post the comment", cx);
    }

    /// Tick a step or take the tick off, or take the step away.
    fn step(&mut self, id: &str, drop: bool, cx: &mut Context<Self>) {
        let Some(task) = self.task(cx) else { return };
        if let Some(n) = task.checklist.iter().enumerate().position(|(n, s)| step_id(n, s) == id) {
            self.patch(json!({"checklist": if drop { without(&task, n) } else { turned(&task, n) }}), cx);
        }
    }

    /// Write in a comment again.
    fn edit(&mut self, id: String, words: String, window: &mut Window, cx: &mut Context<Self>) {
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(2, 16).default_value(words));
        let own = input.clone();
        window.defer(cx, move |window, cx| own.update(cx, |i, cx| i.focus(window, cx)));
        self.editing = Some((id, input));
        cx.notify();
    }

    fn visit(&mut self, thread: String, fresh: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.leave(window, cx);
        window.defer(cx, move |window, cx| crate::dock::navigate(Route::Thread(thread), fresh, window, cx));
    }

    fn remove(&mut self, task: &Task, scope: &Scope, window: &mut Window, cx: &mut Context<Self>) {
        let named = task.key(&scope.board.key);
        let detail = loses(task, scope);
        let (id, board) = (task.id.clone(), self.board.clone());
        confirm(format!("Delete {named}?"), detail, "Delete", window, cx, move |window, cx| {
            let call = data::ask("DELETE", format!("/api/tasks/{id}"), None, cx);
            let (board, named) = (board.clone(), named.clone());
            window.spawn(cx, async move |cx| {
                let answer = call.await;
                let _ = cx.update(|window, cx| match answer {
                    Ok(_) => {
                        data::say(Tone::Success, &format!("{named} deleted"), cx);
                        let _ = board.update(cx, |b, cx| b.shut_task(window, cx));
                    }
                    Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't delete the task", &error, cx)),
                });
            })
            .detach();
        });
    }

    /// A thread that starts with this task in front of it, in the board's own project when it has one.
    fn work(&mut self, task: &Task, scope: &Scope, window: &mut Window, cx: &mut Context<Self>) {
        let text = format!("Work on {}: {}", task.key(&scope.board.key), task.title);
        let (project, id) = (scope.board.project_id.clone(), task.id.clone());
        let draft = store(cx).update(cx, |s, cx| {
            let draft = s.new_draft(project.as_deref().filter(|p| s.project(p).is_some()), cx)?;
            s.edit_session(&draft, |row| row.task_id = Some(id), cx);
            Some(draft)
        });
        let Some(draft) = draft else { return data::say(Tone::Error, "Set up a project first \u{2014} a thread needs somewhere to run", cx) };
        crate::platform::storage_set(&format!("daedalus.draft.{draft}"), Some(&text));
        self.leave(window, cx);
        window.defer(cx, move |window, cx| crate::dock::navigate(Route::Thread(draft), false, window, cx));
    }

    // ---- what it is ----

    fn property(label: impl Into<SharedString>, value: impl IntoElement, c: &Colors) -> Div {
        row().w_full().min_h(px(34.)).gap(px(8.)).text_size(px(13.5)).child(div().w(px(96.)).flex_shrink_0().truncate().text_color(c.muted_fg).child(label.into())).child(div().flex_1().min_w_0().child(value))
    }

    fn custom(&mut self, def: &model::FieldDef, task: &Task, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let value = task.custom.get(&def.id).cloned().unwrap_or_default();
        let id = def.id.clone();
        let this = cx.entity().downgrade();
        let keep: Rc<dyn Fn(Value, &mut App)> = Rc::new(move |value, cx| {
            let mut custom = json!({});
            custom[&id] = value;
            let _ = this.update(cx, |this, cx| this.patch(json!({"custom": custom}), cx));
        });
        let name = SharedString::from(format!("custom-{}", def.id));
        match def.kind.as_str() {
            "checkbox" => {
                let on = value == true;
                row().h(px(32.)).px(px(8.)).child(stop(div().id(name), c).role(Role::CheckBox).aria_label(def.name.clone()).rounded(px(5.)).cursor_pointer().child(tick(on, c)).on_click(move |_, _, cx| keep(json!(!on), cx))).into_any_element()
            }
            "select" => {
                let now = value.as_str().unwrap_or_default().to_string();
                let choices = [(String::new(), "None".to_string())].into_iter().chain(def.options.iter().map(|o| (o.clone(), o.clone()))).collect();
                let face = if now.is_empty() { quiet("None", c) } else { div().min_w_0().truncate().child(now.clone()) };
                press(name, Shape::Select, def.name.clone(), choose(choices, now, Rc::new(move |v, _, cx| keep(if v.is_empty() { Value::Null } else { json!(v) }, cx)))).child(face).into_any_element()
            }
            "date" => {
                let day = value.as_str().and_then(model::read_day);
                press(name, Shape::Value, def.name.clone(), date_menu(day.map(model::noon), Rc::new(move |at, _, cx| keep(at.map_or(Value::Null, |at| json!(model::day_of(at).format("%Y-%m-%d").to_string())), cx)))).child(icon(i!("calendar"), 15., c.muted_fg)).child(day.map_or_else(|| quiet("None", c), |d| div().child(model::plain_day(d)))).into_any_element()
            }
            kind => {
                let (number, key) = (kind == "number", def.id.clone());
                let said = value.as_str().map(str::to_string).unwrap_or_else(|| if value.is_null() { String::new() } else { value.to_string() });
                let input = self.customs.entry(def.id.clone()).or_insert_with(|| {
                    let input = cx.new(|cx| InputState::new(window, cx).placeholder("\u{2014}").default_value(said.clone()));
                    let last = std::cell::RefCell::new(said);
                    cx.subscribe(&input, move |this, input, event: &InputEvent, cx| {
                        let text = input.read(cx).value().trim().to_string();
                        if matches!(event, InputEvent::PressEnter { .. } | InputEvent::Blur) && *last.borrow() != text {
                            *last.borrow_mut() = text.clone();
                            let value = if text.is_empty() { Value::Null } else if number { text.parse::<f64>().map_or(Value::Null, |n| if n.fract() == 0. { json!(n as i64) } else { json!(n) }) } else { json!(text) };
                            this.patch(json!({"custom": json!({&*key: value})}), cx);
                        }
                    })
                    .detach();
                    input
                });
                Input::new(input).into_any_element()
            }
        }
    }

    fn properties(&mut self, task: &Task, scope: &Rc<Scope>, wide: bool, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let today = model::today();
        let value = |id: &'static str, name: &'static str, open: Open| press(id, Shape::Value, name, open);
        let words = |w: String| div().min_w_0().truncate().child(w);
        let calendar = |tone: Hsla| icon(i!("calendar"), 15., tone);
        let late = task.overdue(today);
        let labels = task.labels.clone();
        let first = col()
            .gap(px(2.))
            .child(Self::property("Status", value("d-status", "Status", status_menu(scope, Some(task.status_id.clone()), self.set("statusId", cx))).child(status_pill(scope.status(&task.status_id), false, c)), c))
            .child(Self::property("Priority", value("d-priority", "Priority", priority_menu(Some(task.priority.clone()), self.set("priority", cx))).child(priority_icon(&task.priority, c)).child(crate::tools::capital(&task.priority)), c))
            .child(Self::property("Assignee", value("d-assignee", "Assignee", assignee_menu(scope, task.assignee.clone(), self.set("assignee", cx))).child(avatar(task.assignee.as_deref(), 18., c)).child(task.assignee.clone().map_or_else(|| quiet("Unassigned", c), words)), c))
            .child(Self::property(
                "Labels",
                row()
                    .flex_wrap()
                    .min_h(px(32.))
                    .py(px(4.))
                    .pl(px(if labels.is_empty() { 0. } else { 8. }))
                    .gap(px(4.))
                    .children(labels.iter().map(|l| {
                        let left: Vec<String> = labels.iter().filter(|x| *x != l).cloned().collect();
                        chip(l.clone(), c).pr(px(3.)).gap(px(2.)).child(row().id(SharedString::from(format!("off-{l}"))).justify_center().size(px(15.)).rounded_full().cursor_pointer().hover(|s| s.bg(c.lift)).child(icon(i!("x"), 11., c.muted_fg)).on_click(cx.listener(move |this, _, _, cx| this.patch(json!({"labels": left}), cx))))
                    }))
                    .child(press("d-labels", if labels.is_empty() { Shape::Value } else { Shape::Bare }, "Edit labels", labels_menu(scope, labels.clone(), self.set("labels", cx))).child(if labels.is_empty() { quiet("Add labels", c).into_any_element() } else { icon(i!("plus"), 14., c.muted_fg).into_any_element() })),
                c,
            ))
            .child(Self::property("Due", value("d-due", "Due", date_menu(task.due_at, self.set("dueAt", cx))).child(calendar(if late { c.destructive } else { c.muted_fg })).child(model::due_label(task.due_at, today).map_or_else(|| quiet("None", c), |d| words(d).when(late, |x| x.text_color(c.destructive)))), c));
        let defs = scope.board.custom_fields.clone();
        let held = |v: Option<&Value>| v.is_some_and(|v| !v.is_null() && *v != "" && *v != false);
        let any = task.start_at.is_some() || task.sprint_id.is_some() || task.parent_id.is_some() || task.estimate.is_some() || defs.iter().any(|d| held(task.custom.get(&d.id)));
        let open = wide || self.more.unwrap_or(any);
        let rest = open.then(|| {
            let customs: Vec<AnyElement> = defs.iter().map(|def| Self::property(def.name.clone(), self.custom(def, task, c, window, cx), c).into_any_element()).collect();
            col()
                .gap(px(2.))
                .child(Self::property("Start", value("d-start", "Start", date_menu(task.start_at, self.set("startAt", cx))).child(calendar(c.muted_fg)).child(task.start_at.map_or_else(|| quiet("None", c), |at| words(model::plain_day(model::day_of(at))))), c))
                .child(Self::property("Sprint", value("d-sprint", "Sprint", sprint_menu(scope, Some(task.sprint_id.clone()), self.set("sprintId", cx))).child(words(scope.sprint(task.sprint_id.as_deref()).map_or("Backlog".into(), |s| s.name.clone()))), c))
                .child(Self::property("Parent", value("d-parent", "Parent", parent_menu(scope, task.parent_id.clone(), model::family(&task.id, &scope.tasks), Some("No parent"), self.set("parentId", cx))).map(|p| match scope.parent(task) {
                    Some(own) => p.child(type_icon(&own.kind, c)).child(key_badge(own, &scope.board.key, c).text_color(c.foreground)).child(words(own.title.clone())),
                    None => p.child(quiet("None", c)),
                }), c))
                .child(Self::property("Points", value("d-points", "Points", points_menu(task.estimate, self.set("estimate", cx))).child(task.estimate.map_or_else(|| quiet("Unestimated", c), |n| div().child(n.to_string()))), c))
                .children(customs)
        });
        let count = 4 + defs.len();
        let fact = |label: &'static str, at: i64| row().justify_between().gap(px(8.)).child(label).child(model::moment(at));
        col()
            .w_full()
            .child(first)
            .when(!wide, |d| {
                d.child(stop(row().id("more-properties"), c).h(px(32.)).mt(px(4.)).px(px(8.)).gap(px(6.)).rounded(px(9.)).cursor_pointer().text_size(px(13.)).text_color(c.muted_fg).hover(|s| s.bg(c.lift)).child(icon(if open { i!("chevron-up") } else { i!("chevron-down") }, 15., c.muted_fg)).child(if open { "Fewer properties".to_string() } else { format!("{count} more properties") }).on_click(cx.listener(move |this, _, _, cx| {
                    this.more = Some(!open);
                    cx.notify();
                })))
            })
            .children(rest)
            .child(
                col().mt(px(16.)).pt(px(16.)).gap(px(4.)).border_t_1().border_color(c.border).text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).child(fact("Created", task.created_at)).child(fact("Updated", task.updated_at)).when_some(task.completed_at, |d, at| d.child(fact("Completed", at))),
            )
            .into_any_element()
    }

    // ---- what is under it ----

    fn block(name: impl Into<SharedString>, number: Option<usize>, action: Option<AnyElement>, c: &Colors, body: impl IntoElement) -> Div {
        col().w_full().gap(px(10.)).child(row().w_full().px(px(4.)).gap(px(8.)).child(div().text_size(px(15.)).font_weight(FontWeight::MEDIUM).child(name.into())).when_some(number, |d, n| d.child(count(n.to_string(), c))).child(div().flex_1()).children(action)).child(body)
    }

    fn checklist(&self, task: &Task, c: &Colors, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let (done, total, active) = task.progress();
        let lines: Vec<AnyElement> = task
            .checklist
            .iter()
            .enumerate()
            .map(|(n, step)| {
                let (ticked, now) = (step.state() == "completed", step.state() == "in_progress");
                let (turned, without) = (turned(task, n), without(task, n));
                // One whose todo has just been removed is drawn as the server will keep it: on its own.
                let under = step.parent_id.as_ref().is_some_and(|parent| task.checklist.iter().any(|s| &s.id == parent));
                self.steps.row(&step_id(n, step), row(), c, window)
                    .group("step")
                    .w_full()
                    .min_h(px(32.))
                    .px(px(4.))
                    .when(under, |d| d.pl(px(28.)))
                    .gap(px(8.))
                    .rounded(px(9.))
                    .hover(|s| s.bg(c.hover))
                    .child(div().id(("step", n)).role(Role::CheckBox).aria_label(step.text.clone()).cursor_pointer().child(tick(ticked, c)).on_click(cx.listener(move |this, _, _, cx| this.patch(json!({"checklist": turned}), cx))))
                    .when(now, |d| d.child(ui::beat(("now", n), 6., c.primary)))
                    .child(div().flex_1().min_w_0().text_size(px(13.5)).when(ticked, |d| d.text_color(c.muted_fg).line_through()).when(now, |d| d.font_weight(FontWeight::MEDIUM)).child(step.text.clone()))
                    .child(div().opacity(ui::resting()).group_hover("step", |s| s.opacity(1.)).child(key(("step-off", n), i!("x"), "Remove item").dim(Dim::Xs).skip().on_click(cx.listener(move |this, _, _, cx| this.patch(json!({"checklist": without}), cx)))))
                    .into_any_element()
            })
            .collect();
        let (this, walk) = (cx.entity(), self.steps.clone());
        let list = self.steps.list(task.checklist.iter().enumerate().map(|(n, s)| step_id(n, s)).collect(), col().w_full().gap(px(2.)), Some(&self.scroll), window, move |act, id, window, cx| {
            match act {
                Act::Open | Act::Pick { .. } | Act::Drop => this.update(cx, |d, cx| d.step(id, act == Act::Drop, cx)),
                Act::Menu => {
                    let (this, id, at) = (this.clone(), id.to_string(), walk.place(id));
                    float::menu_by_key(at, Rc::new(move |menu, _, _| {
                        let (turn, drop) = ((this.clone(), id.clone()), (this.clone(), id.clone()));
                        menu.width(200.).item(Item::new("Tick or untick").glyph(i!("check")).on_click(move |_, _, cx| turn.0.update(cx, |d, cx| d.step(&turn.1, false, cx)))).item(Item::new("Remove item").glyph(i!("trash")).danger().on_click(move |_, _, cx| drop.0.update(cx, |d, cx| d.step(&drop.1, true, cx))))
                    }), window, cx)
                }
                _ => return false,
            }
            true
        });
        let any = total > 0 || self.steps.focused(window);
        let said = if active > 0 { format!("{done}/{total} \u{b7} {active} in progress") } else { format!("{done}/{total}") };
        let own = task.checklist.clone();
        let add = card::adder(&self.adder, |d: &mut Self| &mut d.adder, "step", "Add item", "Add a checklist item\u{2026}", c, cx, move |this, text, _, cx| {
            // Read again, so several written quickly all stay.
            let mut steps = this.task(cx).map_or(own.clone(), |t| t.checklist).into_iter().map(|s| json!(s)).collect::<Vec<_>>();
            steps.push(json!({"text": text, "done": false, "status": "pending"}));
            steps.iter_mut().filter(|s| s["id"].as_str().is_some_and(|id| id.is_empty() || id.starts_with("pending-"))).for_each(|s| drop(s.as_object_mut().map(|s| s.remove("id"))));
            this.patch(json!({"checklist": steps}), cx)
        });
        Self::block("Checklist", None, (total > 0).then(|| count(said, c).into_any_element()), c, col().w_full().gap(px(2.)).when(total > 0, |d| d.child(div().px(px(4.)).pb(px(6.)).child(bar(done as f32 / total as f32, 6., c)))).when(any, |d| d.child(list.children(lines))).child(add)).into_any_element()
    }

    fn parts(&self, task: &Task, scope: &Rc<Scope>, wide: f32, c: &Colors, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let mut parts: Vec<&Task> = scope.tasks.iter().filter(|t| t.parent_id.as_ref() == Some(&task.id)).collect();
        parts.sort_by_key(|t| t.number);
        let epic = task.kind == "epic";
        let lines: Vec<AnyElement> = parts
            .iter()
            .map(|t| {
                let (id, own) = (t.id.clone(), t.id.clone());
                let status = scope.status(&t.status_id);
                let move_ = press(SharedString::from(format!("part-status-{id}")), Shape::Bare, "Status", status_menu(scope, Some(t.status_id.clone()), Rc::new(move |s, _, cx| data::patch(&own, json!({"statusId": s}), cx)))).skip().child(status_pill(status, true, c));
                let line = card::line(t, card::Line { scope, status: Some(status), wide, today: model::today(), picked: false, lead: None, trail: Some(move_.into_any_element()) }, c);
                self.under
                    .row(&id, line, c, window)
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.under.stand(&id);
                        this.open(&id, window, cx)
                    }))
                    .into_any_element()
            })
            .collect();
        let (label, hint) = if epic { ("Add child issue", "Add a child issue\u{2026}") } else { ("Add sub-issue", "Add a sub-issue\u{2026}") };
        let (parent, sprint, home) = (task.id.clone(), task.sprint_id.clone(), scope.clone());
        let add = card::adder(&self.adder, |d: &mut Self| &mut d.adder, "part", label, hint, c, cx, move |_, title, _, cx| {
            let call = data::create(&home, json!({"title": title, "parentId": parent, "sprintId": sprint}), cx);
            cx.spawn(async move |_, cx| if let Err(error) = call.await { cx.update(|cx| store(cx).update(cx, |s, cx| s.failed("Couldn't create the task", &error, cx))) }).detach();
        });
        let any = !lines.is_empty() || self.under.focused(window);
        let (this, walk) = (cx.entity(), self.under.clone());
        let list = self.under.list(parts.iter().map(|t| t.id.clone()).collect(), card::rows(lines, c), Some(&self.scroll), window, move |act, id, window, cx| {
            match act {
                Act::Open | Act::OpenNew | Act::Pick { .. } => this.update(cx, |d, cx| d.open(id, window, cx)),
                Act::Menu => {
                    if let Some(board) = this.read(cx).board.upgrade() {
                        Board::open_menu(board, id.into(), walk.place(id), false, window, cx);
                    }
                }
                _ => return false,
            }
            true
        });
        Self::block(if epic { "Child issues" } else { "Sub-issues" }, Some(parts.len()), None, c, col().w_full().gap(px(8.)).when(any, |d| d.child(list)).child(add)).into_any_element()
    }

    fn threads(&self, task: &Task, c: &Colors, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let shared = store(cx);
        let s = shared.read(cx);
        let mut own: Vec<_> = s.sessions.iter().filter(|t| t.task_id.as_ref() == Some(&task.id) && t.is_listed() && t.deleted_at.is_none()).map(|t| (t.id.clone(), t.title.clone(), t.created_at, s.agent(&t.agent_id).map(|a| a.icon.clone()).unwrap_or_default())).collect();
        own.sort_by_key(|t| std::cmp::Reverse(t.2));
        let body = if own.is_empty() {
            card::nothing_yet(i!("bot"), "No agent has worked on this yet \u{2014} \u{201c}Work on this\u{201d} starts a thread.", c)
        } else {
            let this = cx.entity();
            let list = self.ran.list(own.iter().map(|t| t.0.clone()).collect(), Self::links_box(c), Some(&self.scroll), window, move |act, id, window, cx| {
                let opens = matches!(act, Act::Open | Act::OpenNew | Act::Pick { .. });
                if opens {
                    this.update(cx, |d, cx| d.visit(id.into(), act == Act::OpenNew, window, cx));
                }
                opens
            });
            list.children(own.iter().map(|(id, title, at, mark)| {
                let id = id.clone();
                self.ran.row(&id, row().id(SharedString::from(format!("thread-{id}"))), c, window).w_full().min_h(px(34.)).px(px(8.)).gap(px(8.)).rounded(px(9.)).cursor_pointer().text_size(px(13.5)).hover(|s| s.bg(c.lift)).child(ui::agent_mark(mark, 16., c.foreground)).child(div().flex_1().min_w_0().truncate().child(title.clone())).child(quiet(model::moment(*at), c).flex_shrink_0().text_size(px(12.))).on_click(cx.listener(move |this, event: &ClickEvent, window, cx| {
                    let fresh = event.modifiers().secondary(cx);
                    this.visit(id.clone(), fresh, window, cx);
                }))
            }))
        };
        Self::block("Threads", Some(own.len()), None, c, body).into_any_element()
    }

    fn links_box(c: &Colors) -> Div {
        col().w_full().p(px(8.)).gap(px(2.)).rounded(px(16.)).bg(c.well)
    }

    fn links(&self, task: &Task, scope: &Rc<Scope>, links: &[Value], c: &Colors, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        // Each link with the task at its other end, where that is on this board.
        let mut ends: Vec<(String, Option<String>)> = Vec::new();
        let lines: Vec<AnyElement> = links
            .iter()
            .filter_map(|l| {
                let id = l["id"].as_str()?.to_string();
                let out = l["fromId"] == *task.id;
                let other = scope.task(l[if out { "toId" } else { "fromId" }].as_str()?);
                let (_, outward, inward) = model::LINKS.iter().find(|k| l["kind"] == *k.0)?;
                let gone = id.clone();
                ends.push((id.clone(), other.map(|t| t.id.clone())));
                Some(
                    self.tied.row(&id, row(), c, window)
                        .group("link")
                        .w_full()
                        .min_h(px(34.))
                        .px(px(8.))
                        .gap(px(8.))
                        .rounded(px(9.))
                        .text_size(px(13.5))
                        .hover(|s| s.bg(c.hover))
                        .child(quiet(if out { *outward } else { *inward }, c).w(px(88.)).flex_shrink_0().truncate().text_size(px(12.)))
                        .map(|d| match other {
                            Some(t) => {
                                let id = t.id.clone();
                                d.child(type_icon(&t.kind, c)).child(key_badge(t, &scope.board.key, c)).child(div().id(SharedString::from(format!("linked-{id}"))).flex_1().min_w_0().truncate().cursor_pointer().when(t.done(), |d| d.text_color(c.muted_fg).line_through()).hover(|s| s.underline()).child(t.title.clone()).on_click(cx.listener(move |this, _, window, cx| this.open(&id, window, cx)))).child(status_pill(scope.status(&t.status_id), true, c))
                            }
                            None => d.child(quiet("A task on another board", c).flex_1()),
                        })
                        .child(div().opacity(ui::resting()).group_hover("link", |s| s.opacity(1.)).child(key(SharedString::from(format!("unlink-{id}")), i!("x"), "Remove link").dim(Dim::Xs).skip().on_click(move |_, _, cx| data::send("DELETE", format!("/api/links/{gone}"), None, "Couldn't remove the link", cx))))
                        .into_any_element(),
                )
            })
            .collect();
        let kinds: Vec<(String, String)> = model::LINKS.iter().map(|(id, out, _)| (id.to_string(), out.to_string())).collect();
        let now = kinds.iter().find(|k| k.0 == self.link).map_or(String::new(), |k| k.1.clone());
        let this = cx.entity().downgrade();
        let kind = press("link-kind", Shape::Select, "Link kind", choose(kinds, self.link.clone(), Rc::new(move |k, _, cx| drop(this.update(cx, |d, cx| {
            d.link = k;
            cx.notify();
        }))))).child(now);
        let (id, link) = (task.id.clone(), self.link.clone());
        let to = press("link-to", Shape::Bare, "Link a task", parent_menu(scope, None, [task.id.clone()].into(), None, Rc::new(move |to, _, cx| {
            if let Some(to) = to {
                data::send("POST", format!("/api/tasks/{id}/links"), Some(json!({"toId": to, "kind": link})), "Couldn't link the task", cx);
            }
        })))
        .child(icon(i!("plus"), 15., c.muted_fg))
        .child(quiet("Link a task", c));
        let number = lines.len();
        let any = number > 0 || self.tied.focused(window);
        let (this, walk) = (cx.entity(), self.tied.clone());
        let unlink = |id: &str, cx: &mut App| data::send("DELETE", format!("/api/links/{id}"), None, "Couldn't remove the link", cx);
        let list = self.tied.list(ends.iter().map(|e| e.0.clone()).collect(), col().w_full().gap(px(2.)), Some(&self.scroll), window, move |act, id, window, cx| {
            let end = ends.iter().find(|e| e.0 == id).and_then(|e| e.1.clone());
            match act {
                Act::Open | Act::OpenNew | Act::Pick { .. } => {
                    if let Some(end) = end {
                        this.update(cx, |d, cx| d.open(&end, window, cx));
                    }
                }
                Act::Drop => unlink(id, cx),
                Act::Menu => {
                    let (this, id, at) = (this.clone(), id.to_string(), walk.place(id));
                    float::menu_by_key(at, Rc::new(move |menu, _, _| {
                        let (this, end, id) = (this.clone(), end.clone(), id.clone());
                        menu.width(200.).when_some(end, |m, end| m.item(Item::new("Open").glyph(i!("square-check")).on_click(move |_, window, cx| this.update(cx, |d, cx| d.open(&end, window, cx))))).item(Item::new("Remove link").glyph(i!("trash")).danger().on_click(move |_, _, cx| unlink(&id, cx)))
                    }), window, cx)
                }
                _ => return false,
            }
            true
        });
        Self::block("Links", Some(number), None, c, Self::links_box(c).when(any, |d| d.child(list.children(lines))).child(row().px(px(4.)).py(px(4.)).gap(px(8.)).child(div().w(px(136.)).child(kind)).child(to))).into_any_element()
    }

    fn comments(&self, comments: &[Value], c: &Colors, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let mut words_of: Vec<(String, String)> = Vec::new();
        let said: Vec<AnyElement> = comments
            .iter()
            .filter_map(|n| {
                let id = n["id"].as_str()?.to_string();
                let (who, body) = (n["author"].as_str().unwrap_or("You").to_string(), n["body"].as_str().unwrap_or_default().to_string());
                let editing = self.editing.as_ref().filter(|(own, _)| *own == id).map(|(_, input)| input.clone());
                let (edit, gone, words) = (id.clone(), id.clone(), body.clone());
                words_of.push((id.clone(), body.clone()));
                Some(
                    self.said.row(&id, col(), c, window)
                        .group("said")
                        .w_full()
                        .p(px(12.))
                        .gap(px(8.))
                        .rounded(px(16.))
                        .bg(c.well)
                        .child(
                            row()
                                .w_full()
                                .gap(px(8.))
                                .text_size(px(12.))
                                .text_color(c.muted_fg)
                                .child(avatar(Some(&who), 18., c))
                                .child(div().min_w_0().truncate().font_weight(FontWeight::MEDIUM).text_color(c.foreground).child(who))
                                .child(div().flex_shrink_0().child(model::moment(n["createdAt"].as_i64().unwrap_or(0))))
                                .when(n["updatedAt"] != n["createdAt"], |d| d.child("(edited)"))
                                .child(div().flex_1())
                                .child(
                                    row()
                                        .opacity(ui::resting())
                                        .group_hover("said", |s| s.opacity(1.))
                                        .child(key(SharedString::from(format!("edit-{id}")), i!("pencil"), "Edit comment").dim(Dim::Xs).skip().on_click(cx.listener(move |this, _, window, cx| {
                                            this.said.stand(&edit);
                                            this.edit(edit.clone(), words.clone(), window, cx)
                                        })))
                                        .child(key(SharedString::from(format!("gone-{id}")), i!("trash"), "Delete comment").dim(Dim::Xs).skip().on_click(move |_, _, cx| data::send("DELETE", format!("/api/comments/{gone}"), None, "Couldn't delete the comment", cx))),
                                ),
                        )
                        .child(match editing {
                            Some(input) => {
                                let own = input.clone();
                                col()
                                    .gap(px(8.))
                                    .child(Textarea::new(&input))
                                    .child(row().justify_end().gap(px(8.)).child(button("edit-cancel", "Cancel").look(Look::Outline).on_click(cx.listener(|this, _, window, cx| {
                                        this.editing = None;
                                        this.said.take_focus(window, cx);
                                        cx.notify();
                                    }))).child(button("edit-save", "Save").look(Look::Primary).on_click(cx.listener(move |this, _, window, cx| {
                                        let body = own.read(cx).value().trim().to_string();
                                        if !body.is_empty() {
                                            data::send("PATCH", format!("/api/comments/{id}"), Some(json!({"body": body})), "Couldn't save the comment", cx);
                                            this.editing = None;
                                            this.said.take_focus(window, cx);
                                            cx.notify();
                                        }
                                    }))))
                                    .into_any_element()
                            }
                            None => prose(SharedString::from(format!("comment-{}", n["id"].as_str().unwrap_or_default())), body, false, cx).text_size(px(13.5)).line_height(px(21.)).into_any_element(),
                        })
                        .into_any_element(),
                )
            })
            .collect();
        let empty = self.comment.read(cx).value().trim().is_empty();
        let any = !said.is_empty() || self.said.focused(window);
        let (this, walk) = (cx.entity(), self.said.clone());
        let unsay = |id: &str, cx: &mut App| data::send("DELETE", format!("/api/comments/{id}"), None, "Couldn't delete the comment", cx);
        let list = self.said.list(words_of.iter().map(|w| w.0.clone()).collect(), col().w_full().gap(px(12.)), Some(&self.scroll), window, move |act, id, window, cx| {
            let words = words_of.iter().find(|w| w.0 == id).map(|w| w.1.clone()).unwrap_or_default();
            match act {
                Act::Open | Act::Pick { .. } => this.update(cx, |d, cx| d.edit(id.into(), words, window, cx)),
                Act::Drop => unsay(id, cx),
                Act::Menu => {
                    let (this, id, at) = (this.clone(), id.to_string(), walk.place(id));
                    float::menu_by_key(at, Rc::new(move |menu, _, _| {
                        let (this, edit, gone, text) = (this.clone(), id.clone(), id.clone(), words.clone());
                        menu.width(200.).item(Item::new("Edit comment").glyph(i!("pencil")).on_click(move |_, window, cx| this.update(cx, |d, cx| d.edit(edit.clone(), text.clone(), window, cx)))).item(float::copies("Copy", words.clone())).separator().item(Item::new("Delete comment").glyph(i!("trash")).danger().on_click(move |_, _, cx| unsay(&gone, cx)))
                    }), window, cx)
                }
                _ => return false,
            }
            true
        });
        col()
            .w_full()
            .gap(px(12.))
            .when(any, |d| d.child(list.children(said)))
            .child(Textarea::new(&self.comment))
            .child(row().justify_end().gap(px(8.)).when(!ui::narrow(), |d| d.child(row().gap(px(5.)).text_size(px(12.)).text_color(c.muted_fg).child(ui::kbd(ui::chord("secondary-enter"), c)).child("to post"))).child(button("post", "Comment").look(Look::Primary).disabled(empty).on_click(cx.listener(|this, _, window, cx| this.post(window, cx)))))
            .into_any_element()
    }

    fn activity(&self, rows: &[Value], loading: bool, scope: &Scope, c: &Colors) -> AnyElement {
        if rows.is_empty() {
            return if loading { coming::lines("history-coming", 4, 380., c).into_any_element() } else { card::nothing("No history recorded.", None, None, c).into_any_element() };
        }
        col()
            .w_full()
            .gap(px(8.))
            .text_size(px(12.))
            .line_height(px(17.))
            .text_color(c.muted_fg)
            .children(rows.iter().map(|entry| {
                let did = model::describe(entry, &scope.statuses, &scope.sprints, &scope.tasks, &scope.board.key);
                row().items_start().w_full().gap(px(12.)).child(row().items_start().flex_1().min_w_0().gap(px(4.)).when_some(entry["actor"].as_str(), |d, who| d.child(div().flex_shrink_0().max_w(px(220.)).truncate().font_weight(FontWeight::MEDIUM).text_color(c.foreground).child(who.to_string()))).child(div().min_w_0().child(did))).child(div().flex_shrink_0().child(model::moment(entry["at"].as_i64().unwrap_or(0))))
            }))
            .into_any_element()
    }

    fn head(&self, task: &Task, scope: &Rc<Scope>, wide: f32, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let named = task.key(&scope.board.key);
        let crumb = |id: &'static str| stop(row().id(id), c).min_w_0().h(px(24.)).px(px(5.)).gap(px(4.)).rounded(px(7.)).cursor_pointer().text_size(px(12.)).hover(|s| s.bg(c.lift));
        let (copy, copy_scope) = (task.clone(), scope.clone());
        let (own, own_scope, archived) = (task.clone(), scope.clone(), task.archived);
        let this = cx.entity();
        row()
            .w_full()
            .h(px(28.))
            .gap(px(8.))
            .child(
                row()
                    .min_w_0()
                    .gap(px(2.))
                    .when_some(scope.parent(task), |d, parent| {
                        let id = parent.id.clone();
                        d.child(crumb("crumb").text_color(c.muted_fg).child(key_badge(parent, &scope.board.key, c)).when(wide >= card::SMALL, |d| d.child(div().max_w(px(192.)).truncate().child(parent.title.clone()))).on_click(cx.listener(move |this, _, window, cx| this.open(&id, window, cx)))).child(icon(i!("chevron-right"), 12., c.muted_fg))
                    })
                    .child(crumb("copy-key").flex_shrink_0().font_family(MONO).tooltip(ui::tip_of("Copy link")).child(named).child(icon(i!("copy"), 12., c.muted_fg)).on_click(move |_, _, cx| copy_link(&copy, &copy_scope, cx))),
            )
            .child(press("d-type", Shape::Bare, "Type", type_menu(task.kind.clone(), self.set("type", cx))).child(type_icon(&task.kind, c)).child(crate::tools::capital(&task.kind)))
            .child(div().flex_1())
            .child(key("d-archive", if archived { i!("archive-restore") } else { i!("archive") }, if archived { "Restore" } else { "Archive" }).on_click(cx.listener(move |this, _, _, cx| this.patch(json!({"archived": !archived}), cx))))
            .child(key("d-options", i!("ellipsis"), "Task options").menu_from(From::TopRight, move |menu, _, _| {
                let (task, scope, this) = (own.clone(), own_scope.clone(), this.clone());
                let (task_, scope_) = (own.clone(), own_scope.clone());
                menu.width(200.).item(Item::new("Copy link").glyph(i!("link-2")).on_click(move |_, _, cx| copy_link(&task_, &scope_, cx))).separator().item(Item::new("Delete\u{2026}").glyph(i!("trash")).danger().on_click(move |_, window, cx| this.update(cx, |d, cx| d.remove(&task, &scope, window, cx))))
            }))
            .into_any_element()
    }
}

impl Render for Detail {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let path = format!("/api/tasks/{}", self.id);
        let full = fetch(&path, cx);
        let scope = self.scope(cx);
        let task = scope.as_ref().and_then(|s| s.task(&self.id)).cloned();
        let (Some(task), Some(scope)) = (task, scope) else {
            let body = match failed(&path, cx) {
                Some(error) => div().p(px(20.)).child(ui::notice(i!("circle-alert"), c.destructive, "Couldn't load this task", error, &c)).into_any_element(),
                None => col().p(px(24.)).gap(px(16.)).child(ui::skeleton("bone-title", 420., 26., &c)).child(ui::skeleton("bone-words", 520., 160., &c)).child(ui::skeleton("bone-line", 360., 14., &c)).into_any_element(),
            };
            return sheet::frame("task-body", true, sheet::title("Task", "", &c), body, None, &c, window);
        };
        // The words a task came with. Later ones are this editor's own, coming back.
        if self.editor.as_ref().is_none_or(|(id, _)| *id != self.id) {
            let editor = cx.new(|cx| Editor::new(format!("words-{}", task.id), task.description.as_deref().unwrap_or_default(), HINT, Some(task.title.clone()), window, cx));
            cx.subscribe(&editor, |this, _, Edited(text), cx| {
                this.unsaved = Some(text.clone());
                this.saving = Some(cx.spawn(async move |this, cx| {
                    crate::platform::sleep(700, cx).await;
                    let _ = this.update(cx, |this, cx| {
                        // Not from inside its own wait, which this would end.
                        if let Some(wait) = this.saving.take() {
                            wait.detach();
                        }
                        this.keep_words(cx)
                    });
                }));
            })
            .detach();
            self.editor = Some((self.id.clone(), editor));
        }
        let scale = crate::theme::scale();
        let wide = if self.wide.get() > 0. { self.wide.get() } else { (f32::from(window.viewport_size().width) / scale - 32.).min(896.) };
        let beside = wide >= card::MIDDLE;
        let side = px(if wide < card::SMALL { 20. } else { 24. });
        let rows = |name: &str| -> Vec<Value> { full.as_ref().and_then(|f| f[name].as_array().cloned()).unwrap_or_default() };
        let (comments, activity, links) = (rows("comments"), rows("activity"), rows("links"));
        let known = self.wide.clone();
        let measure = canvas(move |bounds, window, _| {
            let wide = f32::from(bounds.size.width) / scale;
            if (known.get() - wide).abs() > 0.5 {
                known.set(wide);
                window.request_animation_frame();
            }
        }, |_, _, _, _| {});
        let title = match &self.title {
            Some(input) => div().mx(px(-8.)).px(px(8.)).py(px(3.)).rounded(px(10.)).bg(c.well).capture_action(cx.listener(|this, _: &input::Escape, window, cx| {
                cx.stop_propagation();
                this.title = None;
                window.focus(&this.named, cx);
                cx.notify();
            })).child(Input::new(input).appearance(false).text_size(px(20.)).font_weight(FontWeight::MEDIUM)).into_any_element(),
            None => stop(div().id("rename").track_focus(&self.named), &c).role(Role::Button).aria_label(format!("Rename {}", task.title)).mx(px(-8.)).px(px(8.)).py(px(4.)).rounded(px(10.)).cursor_text().text_size(px(20.)).line_height(px(27.)).font_weight(FontWeight::MEDIUM).when(task.done(), |d| d.text_color(c.muted_fg).line_through()).hover(|s| s.bg(c.lift)).child(task.title.clone()).on_click(cx.listener(|this, _, window, cx| this.rename(window, cx))).into_any_element(),
        };
        let top = col()
            .w_full()
            .px(side)
            .pt(px(18.))
            .child(title)
            .when_some(task.completed_at, |d, at| d.child(row().mt(px(4.)).gap(px(4.)).text_size(px(12.)).text_color(c.muted_fg).child(icon(i!("check"), 12., c.success)).child(format!("Completed {}", model::moment(at)))))
            .when(task.archived, |d| d.child(div().mt(px(4.)).text_size(px(12.)).text_color(c.muted_fg).child("Archived \u{2014} hidden from every view unless the filter includes it.")));
        let properties = self.properties(&task, &scope, beside, &c, window, cx);
        let editor = self.editor.as_ref().map(|(_, e)| e.clone());
        let tab = |id: &'static str, name: &'static str, n: usize, on: bool, history: bool, cx: &mut Context<Self>| {
            stop(row().id(id), &c).role(Role::Tab).aria_label(name).aria_selected(on).rounded(px(8.)).relative().h(px(34.)).px(px(8.)).gap(px(6.)).cursor_pointer().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).text_color(if on { c.foreground } else { c.muted_fg }).hover(|s| s.text_color(c.foreground)).child(name).when(n > 0, |d| d.child(count(n.to_string(), &c))).when(on, |d| d.child(div().absolute().left(px(4.)).right(px(4.)).bottom_0().h(px(2.)).rounded_full().bg(c.foreground))).on_click(cx.listener(move |this, _, _, cx| {
                this.history = history;
                cx.notify();
            }))
        };
        let inner = if beside { wide - 272. } else { wide } - 48.;
        let body = col()
            .w_full()
            .px(side)
            .pt(px(20.))
            .pb(px(24.))
            .gap(px(28.))
            .child(Self::block("Description", None, None, &c, div().w_full().children(editor)))
            .child(self.checklist(&task, &c, window, cx))
            .child(self.parts(&task, &scope, inner, &c, window, cx))
            .child(self.threads(&task, &c, window, cx))
            .child(self.links(&task, &scope, &links, &c, window, cx))
            .child(
                col()
                    .w_full()
                    .gap(px(12.))
                    .child(row().w_full().gap(px(8.)).border_b_1().border_color(c.border).child(tab("tab-comments", "Comments", comments.len(), !self.history, false, cx)).child(tab("tab-activity", "Activity", activity.len(), self.history, true, cx)))
                    .child(if self.history { self.activity(&activity, full.is_none(), &scope, &c) } else { self.comments(&comments, &c, window, cx) }),
            )
            .when_some(self.error.clone(), |d, error| d.child(ui::notice(i!("circle-alert"), c.destructive, "That wasn't saved", error, &c)));
        let facts = self.facts.clone();
        let tall = canvas(move |bounds, _, _| facts.set(f32::from(bounds.size.height)), |_, _, _, _| {});
        let whole = f32::from(self.scroll.max_offset().y + self.scroll.bounds().size.height);
        // A hard turn of the wheel goes past the end until the next frame.
        let down = (-f32::from(self.scroll.offset().y)).min(f32::from(self.scroll.max_offset().y));
        let kept = down.min(whole - self.facts.get()).max(0.);
        let page = if beside {
            div()
                .flex()
                .w_full()
                .child(col().flex_1().min_w_0().child(top).child(body))
                .child(div().w(px(272.)).flex_shrink_0().border_l_1().border_color(c.border).bg(c.well.opacity(0.5 * c.well.a)).child(div().relative().top(gpui_kit::px(kept)).w_full().px(px(16.)).py(px(18.)).child(tall.absolute().inset_0()).child(properties)))
        } else {
            col().w_full().child(top).child(div().w_full().px(side).py(px(14.)).child(properties)).child(body)
        };
        let (own, own_scope) = (task.clone(), scope.clone());
        let foot = row()
            .gap(px(8.))
            .child(button("work", "Work on this").look(Look::Outline).dim(Dim::Md).glyph(i!("bot")).on_click(cx.listener(move |this, _, window, cx| this.work(&own, &own_scope, window, cx))))
            .child(button("done", "Done").look(Look::Primary).dim(Dim::Md).on_click(cx.listener(|this, _, window, cx| {
                this.title = None;
                this.leave(window, cx)
            })));
        let head = self.head(&task, &scope, wide, &c, cx);
        sheet::framed("task-body", true, Some(&self.scroll), head, div().relative().w_full().child(measure.absolute().inset_0()).child(page), Some(foot.into_any_element()), &c, window)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_step_is_ticked_with_both_its_box_and_its_status() {
        let step = |id: &str, status: &str| Check { id: id.into(), status: Some(status.into()), ..Default::default() };
        let task = Task { checklist: vec![step("a", "in_progress"), step("", "completed")], ..Default::default() };
        let (on, off) = (turned(&task, 0), turned(&task, 1));
        assert_eq!((on[0].done, on[0].state(), off[1].done, off[1].state()), (true, "completed", false, "pending"));
        assert_eq!(without(&task, 0), [step("", "completed")]);
        assert_eq!((step_id(0, &task.checklist[0]), step_id(1, &task.checklist[1])), ("a".into(), "step-1".into()));
    }
}
