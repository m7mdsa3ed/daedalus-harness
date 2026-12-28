//! The server's boards and tasks as rows, and every change that can be asked for. A change is drawn
//! before it is answered, and the answer is what stays.

use super::model::{self, BoardRow, SavedView, Sprint, Status, Task};
use crate::{
    net::ApiError,
    pages::fetch,
    store::{Tone, store},
};
use gpui_kit::{App, Task as Job};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, HashMap, HashSet},
    rc::Rc,
};

const STALE: [&str; 2] = ["/api/tasks", "/api/boards"];

/// One board with everything on it, in the order it is drawn.
#[derive(Default)]
pub struct Scope {
    pub board: BoardRow,
    pub statuses: Vec<Status>,
    pub sprints: Vec<Sprint>,
    pub views: Vec<SavedView>,
    /// Every task on it, archived ones too.
    pub tasks: Vec<Task>,
    pub names: Vec<String>,
    pub labels: Vec<String>,
    children: HashMap<String, usize>,
}

impl Scope {
    pub fn task(&self, id: &str) -> Option<&Task> {
        self.tasks.iter().find(|t| t.id == id)
    }
    pub fn status(&self, id: &str) -> Option<&Status> {
        self.statuses.iter().find(|s| s.id == id)
    }
    pub fn sprint(&self, id: Option<&str>) -> Option<&Sprint> {
        self.sprints.iter().find(|s| Some(s.id.as_str()) == id)
    }
    pub fn parent(&self, task: &Task) -> Option<&Task> {
        self.task(task.parent_id.as_deref()?)
    }
    pub fn children(&self, id: &str) -> usize {
        self.children.get(id).copied().unwrap_or(0)
    }
    pub fn first(&self) -> String {
        self.statuses.first().map(|s| s.id.clone()).unwrap_or_default()
    }
    /// Epics, and whatever else has something under it.
    pub fn parents(&self) -> Vec<&Task> {
        self.tasks.iter().filter(|t| t.kind == "epic" || self.children(&t.id) > 0).collect()
    }
}

/// Both answers read once, however many times they are drawn.
pub struct Everything {
    boards_from: Rc<Value>,
    tasks_from: Option<Rc<Value>>,
    pub boards: Vec<BoardRow>,
    /// How many live tasks each board has.
    pub counts: HashMap<String, usize>,
    statuses: Vec<Status>,
    sprints: Vec<Sprint>,
    views: Vec<SavedView>,
    pub(super) tasks: Vec<Task>,
    scopes: RefCell<HashMap<String, Rc<Scope>>>,
}

impl Everything {
    pub fn tasks_came(&self) -> bool {
        self.tasks_from.is_some()
    }
    /// Every task by the key it is mentioned with.
    pub fn named(&self) -> impl Iterator<Item = (String, &BoardRow, &Task, Option<&Status>)> {
        self.tasks.iter().filter_map(|t| {
            let board = self.boards.iter().find(|b| b.id == t.board_id)?;
            Some((t.key(&board.key), board, t, self.statuses.iter().find(|s| s.id == t.status_id)))
        })
    }
    pub fn board_of(&self, task: &str) -> Option<String> {
        self.tasks.iter().find(|t| t.id == task).map(|t| t.board_id.clone())
    }
    pub fn scope(&self, id: &str) -> Rc<Scope> {
        if let Some(scope) = self.scopes.borrow().get(id) {
            return scope.clone();
        }
        let tasks: Vec<Task> = self.tasks.iter().filter(|t| t.board_id == id).cloned().collect();
        let (names, labels) = model::facets(&tasks);
        let mut children = HashMap::new();
        tasks.iter().filter_map(|t| t.parent_id.clone()).for_each(|p| *children.entry(p).or_insert(0) += 1);
        let mut scope = Scope {
            board: self.boards.iter().find(|b| b.id == id).cloned().unwrap_or_default(),
            statuses: self.statuses.iter().filter(|s| s.board_id == id).cloned().collect(),
            sprints: self.sprints.iter().filter(|s| s.board_id == id).cloned().collect(),
            views: self.views.iter().filter(|v| v.board_id == id).cloned().collect(),
            tasks, names, labels, children,
        };
        scope.statuses.sort_by_key(|s| s.order);
        scope.sprints.sort_by_key(|s| s.order);
        scope.views.sort_by_key(|v| v.order);
        let scope = Rc::new(scope);
        self.scopes.borrow_mut().insert(id.into(), scope.clone());
        scope
    }
}

/// What is known, or nothing before the boards have come.
pub fn everything(cx: &App) -> Option<Rc<Everything>> {
    thread_local! {
        static LAST: RefCell<Option<Rc<Everything>>> = const { RefCell::new(None) };
    }
    let (boards, tasks) = (fetch("/api/boards", cx)?, fetch("/api/tasks", cx));
    let same = |e: &Rc<Everything>| Rc::ptr_eq(&e.boards_from, &boards) && match (&e.tasks_from, &tasks) {
        (Some(a), Some(b)) => Rc::ptr_eq(a, b),
        (a, b) => a.is_none() && b.is_none(),
    };
    if let Some(held) = LAST.with_borrow(|l| l.clone()).filter(same) {
        return Some(held);
    }
    fn rows<T: serde::de::DeserializeOwned>(value: &Value) -> Vec<T> {
        crate::wire::read_list(value)
    }
    let list: Vec<Task> = tasks.as_ref().map(|t| rows(t)).unwrap_or_default();
    let mut counts = HashMap::new();
    list.iter().filter(|t| !t.archived).for_each(|t| *counts.entry(t.board_id.clone()).or_insert(0) += 1);
    let mut all: Vec<BoardRow> = rows(&boards["boards"]);
    all.sort_by_key(|b| b.order);
    let made = Rc::new(Everything { boards: all, counts, statuses: rows(&boards["statuses"]), sprints: rows(&boards["sprints"]), views: rows(&boards["views"]), tasks: list, scopes: RefCell::default(), boards_from: boards, tasks_from: tasks });
    LAST.set(Some(made.clone()));
    Some(made)
}

// ---- changes ----

thread_local! {
    static FLIGHT: Cell<usize> = const { Cell::new(0) };
}

struct Flight;
impl Flight {
    fn new() -> Self {
        FLIGHT.set(FLIGHT.get() + 1);
        Self
    }
}
impl Drop for Flight {
    fn drop(&mut self) {
        FLIGHT.set(FLIGHT.get().saturating_sub(1));
    }
}

/// Every change has been answered, and the tasks on hand were read after the last of them.
pub fn settled(cx: &App) -> bool {
    FLIGHT.get() == 0 && store(cx).read(cx).peek("/api/tasks").is_some_and(|q| !q.loading && !q.wants())
}

/// Ask for a change and hear what came of it. Of several at once only the last reads the lists
/// again: an earlier answer does not know of the later ones yet.
pub fn ask(method: &'static str, path: String, body: Option<Value>, cx: &mut App) -> Job<Result<Value, ApiError>> {
    let call = store(cx).update(cx, |s, cx| s.call(method, &path, body, cx));
    let flight = Flight::new();
    cx.spawn(async move |cx| {
        let answer = call.await;
        drop(flight);
        cx.update(|cx| {
            if FLIGHT.get() == 0 {
                store(cx).update(cx, |s, cx| s.invalidate(&STALE, cx));
            }
        });
        answer
    })
}

/// The same, for a change nobody waits on: it only says when it was refused.
pub fn send(method: &'static str, path: String, body: Option<Value>, failure: &'static str, cx: &mut App) {
    let call = ask(method, path, body, cx);
    cx.spawn(async move |cx| {
        if let Err(error) = call.await {
            cx.update(|cx| store(cx).update(cx, |s, cx| s.failed(failure, &error, cx)));
        }
    })
    .detach();
}

pub fn say(tone: Tone, words: &str, cx: &mut App) {
    store(cx).update(cx, |s, cx| s.toast(tone, words, "", cx));
}

fn done_columns(cx: &App) -> HashSet<String> {
    everything(cx).map(|e| e.statuses.iter().filter(|s| s.category == "done").map(|s| s.id.clone()).collect()).unwrap_or_default()
}

/// Draw a change to some tasks now, in the list and in the one that is open.
fn foresee(ids: &[String], patch: impl Fn(&str) -> Value, cx: &mut App) {
    let (done, now) = (done_columns(cx), crate::platform::now_ms());
    store(cx).update(cx, |s, cx| {
        let changes: HashMap<String, Value> = ids.iter().map(|id| (id.clone(), patch(id))).collect();
        for (id, change) in &changes {
            s.foresee(&format!("/api/tasks/{id}"), |detail| if detail["task"].is_object() { model::foresee(&mut detail["task"], change, &done, now) }, cx);
        }
        s.foresee("/api/tasks", |rows| {
            for row in rows.as_array_mut().into_iter().flatten() {
                if let Some(change) = row["id"].as_str().and_then(|id| changes.get(id)) {
                    model::foresee(row, change, &done, now);
                }
            }
        }, cx);
    });
}

pub fn change(id: &str, patch: Value, cx: &mut App) -> Job<Result<Value, ApiError>> {
    foresee(&[id.to_string()], |_| patch.clone(), cx);
    ask("PATCH", format!("/api/tasks/{id}"), Some(patch), cx)
}

pub fn patch(id: &str, change_: Value, cx: &mut App) {
    let call = change(id, change_, cx);
    cx.spawn(async move |cx| {
        if let Err(error) = call.await {
            cx.update(|cx| store(cx).update(cx, |s, cx| s.failed("Couldn't save the change", &error, cx)));
        }
    })
    .detach();
}

/// Make a task on a board, in its first column unless the task says another.
pub fn create(scope: &Scope, mut body: Value, cx: &mut App) -> Job<Result<Value, ApiError>> {
    body["boardId"] = json!(scope.board.id);
    if body["statusId"].is_null() {
        body["statusId"] = json!(scope.first());
    }
    ask("POST", "/api/tasks".into(), Some(body), cx)
}

pub fn bulk(ids: Vec<String>, patch: Value, cx: &mut App) {
    foresee(&ids, |_| patch.clone(), cx);
    let call = ask("POST", "/api/tasks/bulk".into(), Some(json!({"ids": ids, "patch": patch})), cx);
    cx.spawn(async move |cx| {
        let answer = call.await;
        cx.update(|cx| match answer {
            Ok(rows) => say(Tone::Success, &format!("{} updated", crate::ui::plural(rows.as_array().map_or(0, Vec::len), "task")), cx),
            Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't update the selection", &error, cx)),
        });
    })
    .detach();
}

/// Commit a move: both ends of it, with what a filter hides kept where it was.
pub fn reorder(scope: &Scope, change: &BTreeMap<String, Vec<String>>, cx: &mut App) {
    if change.is_empty() {
        return;
    }
    let order = model::reorder(&scope.tasks, &scope.statuses, change);
    let changed: Vec<String> = order.iter().filter(|(id, status, n)| scope.task(id).is_some_and(|t| t.status_id != *status || t.order != *n as i64)).map(|(id, _, _)| id.clone()).collect();
    let places: HashMap<&String, Value> = order.iter().map(|(id, status, n)| (id, json!({"statusId": status, "order": n}))).collect();
    foresee(&changed, |id| places.get(&id.to_string()).cloned().unwrap_or_default(), cx);
    let entries: Vec<Value> = order.iter().map(|(id, status, n)| json!({"id": id, "statusId": status, "order": n, "boardId": scope.board.id})).collect();
    send("POST", "/api/tasks/reorder".into(), Some(json!({"board": scope.board.id, "entries": entries})), "Couldn't move the task", cx);
}

/// Move a column one place left or right.
pub fn shift_column(scope: &Scope, id: &str, by: isize, cx: &mut App) {
    let mut ids: Vec<&String> = scope.statuses.iter().map(|s| &s.id).collect();
    let Some(at) = ids.iter().position(|i| *i == id) else { return };
    let Some(to) = at.checked_add_signed(by).filter(|to| *to < ids.len()) else { return };
    ids.swap(at, to);
    send("POST", format!("/api/boards/{}/statuses/reorder", scope.board.id), Some(json!({"ids": ids})), "Couldn't move the column", cx);
}
