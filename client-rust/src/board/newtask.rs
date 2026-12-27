//! A new task, with what matters asked for up front. What is written is kept on this device until it
//! is made or let go of, so a page that goes away does not take it along.

use super::{
    data::{self, Scope},
    editor::{Edited, Editor},
    fields::*,
    fill, model,
};
use crate::{
    i, sheet,
    store::{Tone, store},
    theme::{MONO, colors, px},
    ui::{self, Dim, Input, Look, button, col, icon, row},
};
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::rc::Rc;

fn place(board: &str, cx: &App) -> String {
    let shared = store(cx);
    format!("ui.tasks.draft.{}.{board}", shared.read(cx).server().map(|s| s.id.clone()).unwrap_or_default())
}

/// Whether what was kept is a task that can be gone on with.
fn sound(draft: &Value) -> bool {
    let or_null = |key: &str, is: fn(&Value) -> bool| draft[key].is_null() || is(&draft[key]);
    draft["title"].is_string()
        && draft["description"].is_string()
        && draft["statusId"].is_string()
        && draft["type"].as_str().is_some_and(|t| model::TYPES.contains(&t))
        && draft["priority"].as_str().is_some_and(|p| model::PRIORITIES.contains(&p))
        && draft["labels"].as_array().is_some_and(|l| l.iter().all(Value::is_string))
        && ["assignee", "parentId", "sprintId"].into_iter().all(|k| or_null(k, Value::is_string))
        && ["estimate", "startAt", "dueAt"].into_iter().all(|k| or_null(k, Value::is_number))
}

/// The one that was being written on this board.
pub fn kept(board: &str, cx: &App) -> Option<Value> {
    crate::platform::load_json::<Value>(&place(board, cx)).filter(sound)
}

fn blank(scope: &Scope, taken: &Value) -> Value {
    let mut draft = json!({"title": "", "description": "", "statusId": scope.first(), "type": "task", "priority": "medium", "labels": [], "assignee": null, "parentId": null, "sprintId": null, "estimate": null, "startAt": null, "dueAt": null});
    for (key, value) in taken.as_object().into_iter().flatten() {
        draft[key] = value.clone();
    }
    draft
}

struct NewTask {
    board: String,
    taken: Value,
    draft: Value,
    title: Entity<InputState>,
    editor: Entity<Editor>,
    more: bool,
    another: bool,
    busy: bool,
    error: Option<String>,
    sheet: u64,
}

pub fn open(scope: &Rc<Scope>, taken: Value, window: &mut Window, cx: &mut App) {
    let draft = kept(&scope.board.id, cx).unwrap_or_else(|| blank(scope, &taken));
    let view = cx.new(|cx| {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let title = cx.new(|cx| InputState::new(window, cx).placeholder("What needs doing?").default_value(draft["title"].as_str().unwrap_or_default().to_string()));
        cx.subscribe_in(&title, window, |this: &mut NewTask, input, event: &InputEvent, window, cx| match event {
            InputEvent::Change => {
                let words = input.read(cx).value().to_string();
                if this.draft["title"] != words {
                    this.patch(json!({"title": words}), cx);
                }
            }
            InputEvent::PressEnter { .. } => this.make(window, cx),
            _ => {}
        })
        .detach();
        let editor = NewTask::editor(&draft, window, cx);
        let more = ["sprintId", "parentId", "startAt", "estimate"].iter().any(|k| !draft[*k].is_null()) || draft["labels"].as_array().is_some_and(|l| !l.is_empty());
        NewTask { board: scope.board.id.clone(), taken, draft, title, editor, more, another: false, busy: false, error: None, sheet: 0 }
    });
    let own = view.downgrade();
    let id = sheet::open(672., view.clone().into(), move |window, cx| drop(own.update(cx, |n, cx| n.leave(window, cx))), window, cx);
    view.update(cx, |n, cx| {
        n.sheet = id;
        n.caret(window, cx)
    });
}

impl NewTask {
    fn editor(draft: &Value, window: &mut Window, cx: &mut Context<Self>) -> Entity<Editor> {
        let words = draft["description"].as_str().unwrap_or_default().to_string();
        let editor = cx.new(|cx| Editor::new("new-words", &words, "Describe the task\u{2026} **bold**, `code`, links and lists work.", None, window, cx));
        cx.subscribe(&editor, |this, _, Edited(text), cx| this.patch(json!({"description": text}), cx)).detach();
        editor
    }

    fn caret(&self, window: &mut Window, cx: &mut Context<Self>) {
        let title = self.title.clone();
        window.defer(cx, move |window, cx| title.update(cx, |i, cx| i.focus(window, cx)));
    }

    fn patch(&mut self, patch: Value, cx: &mut Context<Self>) {
        for (key, value) in patch.as_object().into_iter().flatten() {
            self.draft[key] = value.clone();
        }
        crate::platform::save_json(&place(&self.board, cx), &self.draft);
        cx.notify();
    }

    fn set<T: Into<Value> + 'static>(&self, key: &'static str, cx: &Context<Self>) -> Done<T> {
        let this = cx.entity().downgrade();
        Rc::new(move |value: T, _, cx| {
            let mut patch = json!({});
            patch[key] = value.into();
            let _ = this.update(cx, |this, cx| this.patch(patch, cx));
        })
    }

    fn leave(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // Nothing worth keeping is not kept, so it does not open itself again.
        let empty = |key: &str| self.draft[key].as_str().is_none_or(|t| t.trim().is_empty());
        if empty("title") && empty("description") {
            crate::platform::storage_set(&place(&self.board, cx), None);
        }
        let id = self.sheet;
        window.defer(cx, move |window, cx| sheet::close(id, window, cx));
    }

    fn renew(&mut self, draft: Value, window: &mut Window, cx: &mut Context<Self>) {
        self.draft = draft;
        self.editor = Self::editor(&self.draft, window, cx);
        let title = self.draft["title"].as_str().unwrap_or_default().to_string();
        self.title.update(cx, |i, cx| i.set_value(title, window, cx));
        self.caret(window, cx);
        cx.notify();
    }

    fn make(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let title = self.draft["title"].as_str().unwrap_or_default().trim().to_string();
        let Some(scope) = data::everything(cx).map(|e| e.scope(&self.board)).filter(|_| !title.is_empty() && !self.busy) else { return };
        let mut body = self.draft.clone();
        body["title"] = json!(title);
        if body["description"].as_str().is_none_or(|d| d.trim().is_empty()) {
            body["description"] = Value::Null;
        }
        (self.busy, self.error) = (true, None);
        let call = data::create(&scope, body, cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                match answer {
                    Ok(task) => {
                        crate::platform::storage_set(&place(&this.board, cx), None);
                        data::say(Tone::Success, &format!("{}-{} created", scope.board.key, task["number"]), cx);
                        if this.another {
                            let mut next = blank(&scope, &this.taken);
                            for key in ["statusId", "type", "sprintId", "parentId"] {
                                next[key] = this.draft[key].clone();
                            }
                            this.renew(next, window, cx);
                        } else {
                            let id = this.sheet;
                            window.defer(cx, move |window, cx| sheet::close(id, window, cx));
                        }
                    }
                    Err(error) => this.error = Some(error.to_string()),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

fn schema(scope: &Scope) -> Value {
    let ids: Vec<&String> = scope.statuses.iter().map(|s| &s.id).collect();
    let names: Vec<Value> = scope.names.iter().map(|n| json!(n)).chain([Value::Null]).collect();
    json!({
        "type": "object",
        "properties": {
            "title": {"type": "string", "description": "Concise task title.", "examples": ["Handle empty API responses"]},
            "description": {"type": "string", "description": "Context, goal, acceptance criteria, and implementation notes in Markdown."},
            "type": {"type": "string", "enum": model::TYPES, "description": "Task category."},
            "priority": {"type": "string", "enum": ["lowest", "low", "medium", "high", "urgent"], "description": "Urgency."},
            "statusId": {"type": "string", "enum": ids, "description": "One of the current board status ids."},
            "labels": {"type": "array", "items": {"type": "string"}, "description": "Short tags describing area or theme."},
            "assignee": {"type": ["string", "null"], "enum": names, "description": "Assignee name, or null."},
            "estimate": {"type": ["integer", "null"], "description": "Story-point estimate, or null."},
        },
        "required": ["title", "description", "type", "priority", "statusId"],
        "additionalProperties": false,
    })
}

impl Render for NewTask {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let Some(scope) = data::everything(cx).map(|e| e.scope(&self.board)) else { return div() };
        let d = self.draft.clone();
        let text = |key: &str| d[key].as_str().map(str::to_string);
        let number = |key: &str| d[key].as_i64();
        let (kind, priority) = (text("type").unwrap_or_default(), text("priority").unwrap_or_default());
        let labels: Vec<String> = d["labels"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
        let parent = text("parentId").and_then(|id| scope.task(&id).cloned());
        let boxed = |id: &'static str, name: &'static str, open: Open| press(id, Shape::Boxed, name, open);
        let words = |w: String| div().max_w(px(180.)).truncate().child(w);
        let calendar = || icon(i!("calendar"), 14., c.muted_fg);
        let mut chips = vec![
            boxed("n-type", "Type", type_menu(kind.clone(), self.set("type", cx))).child(type_icon(&kind, &c)).child(crate::tools::capital(&kind)).into_any_element(),
            boxed("n-status", "Status", status_menu(&scope, text("statusId"), self.set("statusId", cx))).child(status_pill(scope.status(&text("statusId").unwrap_or_default()), false, &c)).into_any_element(),
            boxed("n-priority", "Priority", priority_menu(Some(priority.clone()), self.set("priority", cx))).child(priority_icon(&priority, &c)).child(crate::tools::capital(&priority)).into_any_element(),
            boxed("n-assignee", "Assignee", assignee_menu(&scope, text("assignee"), self.set("assignee", cx))).child(avatar(text("assignee").as_deref(), 18., &c)).child(words(text("assignee").unwrap_or("Assignee".into()))).into_any_element(),
            boxed("n-due", "Due date", date_menu(number("dueAt"), self.set("dueAt", cx))).child(calendar()).child(model::due_label(number("dueAt"), model::today()).unwrap_or("Due date".into())).into_any_element(),
        ];
        if self.more {
            chips.push(boxed("n-labels", "Labels", labels_menu(&scope, labels.clone(), self.set("labels", cx))).child(icon(i!("tag"), 14., c.muted_fg)).map(|p| if labels.is_empty() { p.child("Labels") } else { p.children(labels.iter().map(|l| chip(l.clone(), &c))) }).into_any_element());
            chips.push(boxed("n-sprint", "Sprint", sprint_menu(&scope, Some(text("sprintId")), self.set("sprintId", cx))).child(icon(i!("rocket"), 14., c.muted_fg)).child(words(scope.sprint(text("sprintId").as_deref()).map_or("Backlog".into(), |s| s.name.clone()))).into_any_element());
            chips.push(
                boxed("n-parent", "Parent", parent_menu(&scope, text("parentId"), Default::default(), Some("No parent"), self.set("parentId", cx)))
                    .map(|p| match &parent {
                        Some(t) => p.child(type_icon(&t.kind, &c)).child(t.key(&scope.board.key)),
                        None => p.child(icon(i!("corner-down-right"), 14., c.muted_fg)).child("Parent"),
                    })
                    .into_any_element(),
            );
            chips.push(boxed("n-start", "Start date", date_menu(number("startAt"), self.set("startAt", cx))).child(calendar()).child(number("startAt").map_or("Start date".into(), |at| format!("Starts {}", model::plain_day(model::day_of(at))))).into_any_element());
            chips.push(boxed("n-points", "Points", points_menu(number("estimate"), self.set("estimate", cx))).child(format!("{} points", number("estimate").map_or("\u{2013}".into(), |n| n.to_string()))).into_any_element());
        }
        let more = self.more;
        chips.push(stop(row().id("n-more"), &c).h(px(28.)).px(px(6.)).gap(px(6.)).rounded(px(8.)).cursor_pointer().text_size(px(13.5)).text_color(c.muted_fg).hover(|s| s.bg(c.lift)).child(icon(if more { i!("chevron-up") } else { i!("chevron-down") }, 14., c.muted_fg)).child(if more { "Fewer" } else { "More" }).on_click(cx.listener(move |this, _, _, cx| {
            this.more = !more;
            cx.notify();
        })).into_any_element());
        let form = scope.clone();
        let head = row()
            .w_full()
            .h(px(28.))
            .gap(px(8.))
            .child(div().text_size(px(16.)).font_weight(FontWeight::SEMIBOLD).child("New task"))
            .child(row().h(px(20.)).px(px(8.)).rounded_full().bg(c.lift).font_family(MONO).text_size(px(12.)).child(scope.board.key.clone()))
            .child(div().flex_1())
            .child(button("fill-ai", "Fill with AI").look(Look::Outline).glyph(i!("wand-sparkles")).disabled(fill::helper(cx).is_none()).on_click(cx.listener(move |this, _, window, cx| {
                let (own, schema) = (cx.entity().downgrade(), schema(&form));
                // Only what the form it is given has, or its own answer would be refused.
                let value: Value = this.draft.as_object().into_iter().flatten().filter(|(k, _)| !schema["properties"][*k].is_null()).map(|(k, v)| (k.clone(), v.clone())).collect::<serde_json::Map<_, _>>().into();
                window.defer(cx, move |window, cx| fill::open(schema, value, move |made, window, cx| drop(own.update(cx, |n, cx| {
                    let mut next = n.draft.clone();
                    made.as_object().into_iter().flatten().for_each(|(k, v)| next[k] = v.clone());
                    n.renew(next, window, cx);
                    n.patch(json!({}), cx)
                })), window, cx));
            })));
        let side = px(if ui::narrow() { 16. } else { 24. });
        let body = col()
            .w_full()
            .px(side)
            .py(px(16.))
            .gap(px(14.))
            .child(Input::new(&self.title).appearance(false).text_size(px(20.)).font_weight(FontWeight::MEDIUM))
            .child(row().w_full().flex_wrap().gap(px(8.)).children(chips))
            .child(self.editor.clone())
            .when_some(self.error.clone(), |d, e| d.child(ui::notice(i!("circle-alert"), c.destructive, "Couldn't create the task", e, &c)));
        let blank = d["title"].as_str().is_none_or(|t| t.trim().is_empty());
        let foot = row()
            .w_full()
            .gap(px(8.))
            .child(ui::Switch::new("another").checked(self.another).on_click(cx.listener(|this, on: &bool, _, cx| {
                this.another = *on;
                cx.notify();
            })))
            .child(quiet("Create another", &c).text_size(px(13.5)))
            .child(div().flex_1())
            .child(button("n-cancel", "Cancel").look(Look::Outline).dim(Dim::Md).on_click(cx.listener(|this, _, window, cx| this.leave(window, cx))))
            .child(button("n-create", "Create").look(Look::Primary).dim(Dim::Md).busy(self.busy).disabled(blank).on_click(cx.listener(|this, _, window, cx| this.make(window, cx))));
        sheet::frame("new-body", false, head, body, Some(foot.into_any_element()), &c, window)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_kept_task_is_only_gone_on_with_when_it_is_whole() {
        let mut draft = blank(&Scope::default(), &json!({"labels": ["ui"], "estimate": 3}));
        assert!(sound(&draft));
        draft["type"] = json!("plan");
        assert!(!sound(&draft));
        assert!(!sound(&json!({"title": "x"})));
    }
}
