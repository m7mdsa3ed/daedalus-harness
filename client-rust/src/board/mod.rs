//! The task board: every way of reading a board's tasks, and the frame they are read in. How a board
//! is read is the reader's, so the layout, the filters and the sort are kept on this device.

mod calendar;
mod card;
mod data;
mod detail;
mod dialogs;
mod editor;
pub mod fields;
mod fill;
mod kanban;
mod lists;
pub mod model;
mod newtask;
mod table;
mod timeline;
mod walk;

use crate::{
    float::{self, From, Item, Menu},
    i,
    motion::{Glider, Ground},
    pages::waiting,
    platform::{storage_get, storage_set},
    route::Route,
    sheet,
    store::{Tone, store},
    theme::{Colors, MONO, colors, px},
    ui::{self, Dim, Glyph, Input, Look, button, col, icon, key, row},
};
use chrono::Datelike as _;
use data::Scope;
use fields::*;
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use model::{Day, SavedView, Task, ViewState};
use walk::{Act, Walk};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeSet, HashMap},
    rc::Rc,
};

const MODES: [(&str, &str, Glyph); 6] = [
    ("board", "Board", i!("square-kanban")),
    ("list", "List", i!("list")),
    ("table", "Table", i!("table-2")),
    ("calendar", "Calendar", i!("calendar-days")),
    ("timeline", "Timeline", i!("chart-gantt")),
    ("sprints", "Sprints", i!("rocket")),
];

fn mode_glyph(id: &str) -> Glyph {
    MODES.iter().find(|m| m.0 == id).map_or(i!("square-kanban"), |m| m.2)
}

const LAST: &str = "ui.tasks.board";
fn kept(what: &str, board: &str) -> String {
    format!("ui.tasks.{what}.{board}")
}

/// What every view is given: the board, the tasks the filters let through, and how much room there is.
struct Page {
    scope: Rc<Scope>,
    shown: Vec<Task>,
    c: Colors,
    wide: f32,
    today: Day,
}

const RAIL: f32 = 240.;

/// What the heading of a part of the page starts with among the rows of a view.
const FOLD: &str = "fold|";

/// What a task is among the rows of a view. The same one may stand in several parts of the page.
fn row_id(place: &str, task: &str) -> String {
    format!("{place}|{task}")
}

fn task_of(row: &str) -> &str {
    row.rsplit_once('|').map_or(row, |(_, task)| task)
}

impl Page {
    /// How wide a card of lines is here: a line shows what its own card has room for.
    fn inner(&self) -> f32 {
        self.wide - if self.wide >= card::LARGE { RAIL + 48. } else if self.wide >= card::SMALL { 32. } else { 24. }
    }
}

pub struct Board {
    /// The board on show, once it is known which.
    id: Option<String>,
    /// The board whose reading has been taken up from this device.
    adopted: Option<String>,
    task: Option<String>,
    detail: Option<(u64, Entity<detail::Detail>)>,
    mode: String,
    view: ViewState,
    saved: Option<String>,
    query: Entity<InputState>,
    adder: card::Adder,
    picked: BTreeSet<String>,
    last_pick: Option<String>,
    folds: HashMap<String, bool>,
    lanes: kanban::Lanes,
    month: (i32, u32),
    across: ScrollHandle,
    chart: ScrollHandle,
    charted: Option<(String, Day)>,
    glider: Glider,
    wide: Rc<Cell<f32>>,
    focus: FocusHandle,
    /// The tasks of the view that is open, and what is in the rail, as the arrows go along them.
    walk: Walk,
    side: Walk,
    /// The rows of the view as they were last drawn, and where they stand side by side, what each column holds.
    rows: RefCell<Vec<String>>,
    cells: RefCell<Vec<Vec<String>>>,
    /// Which parts of the page are open.
    opens: RefCell<HashMap<String, bool>>,
    /// How far the view is down, and the rail.
    down: ScrollHandle,
    aside: ScrollHandle,
    /// The tabs of the layouts, where Escape leads out of a view.
    modes: FocusHandle,
    stood: String,
    /// A board that was asked for and is not in the list yet: one just made.
    due: Option<String>,
}

/// An address's two halves: the board, and the task that is open on it.
fn halves(address: Option<String>) -> (Option<String>, Option<String>) {
    match address {
        Some(a) => match a.split_once("?task=") {
            Some((board, task)) => (Some(board.into()), Some(task.into())),
            None => (Some(a), None),
        },
        None => (None, None),
    }
}

impl Board {
    pub fn new(address: Option<String>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Search tasks\u{2026}"));
        cx.subscribe(&query, |this, input, event: &InputEvent, cx| {
            let words = input.read(cx).value().to_string();
            if matches!(event, InputEvent::Change) && words != this.view.filters.query {
                this.view.filters.query = words;
                this.keep(cx);
            }
        })
        .detach();
        let today = model::today();
        let (id, task) = halves(address);
        Self {
            due: id.clone(),
            id, task, query,
            adopted: None,
            detail: None,
            mode: "board".into(),
            view: ViewState::default(),
            saved: None,
            adder: Default::default(),
            picked: BTreeSet::new(),
            last_pick: None,
            folds: HashMap::new(),
            lanes: Default::default(),
            month: (today.year(), today.month()),
            across: ScrollHandle::new(),
            chart: ScrollHandle::new(),
            charted: None,
            glider: Glider::default(),
            wide: Rc::new(Cell::new(0.)),
            focus: cx.focus_handle(),
            walk: Walk::new(cx),
            side: Walk::new(cx),
            rows: Default::default(),
            cells: Default::default(),
            opens: Default::default(),
            down: ScrollHandle::new(),
            aside: ScrollHandle::new(),
            modes: cx.focus_handle().tab_stop(true),
            stood: String::new(),
        }
    }

    /// The address says another board, or another task on it.
    pub fn show(&mut self, address: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        self.stood = address.clone().unwrap_or_default();
        let (id, task) = halves(address);
        if id.is_some() {
            (self.id, self.due) = (id.clone(), id);
        }
        self.shut_task(window, cx);
        self.task = task;
        cx.notify();
    }

    /// Know which board this is and how it is read, and keep the address saying so.
    fn settle(&mut self, all: &data::Everything, window: &mut Window, cx: &mut Context<Self>) {
        // A task opens the board it is on.
        if let Some(own) = self.task.as_ref().and_then(|t| all.board_of(t)) {
            self.id = Some(own);
        }
        let known = |id: &Option<String>| id.as_ref().filter(|id| all.boards.iter().any(|b| b.id == **id)).cloned();
        let due = known(&self.due);
        if due.is_some() {
            self.due = None;
        }
        let Some(id) = due.or_else(|| known(&self.id)).or_else(|| known(&storage_get(LAST))).or_else(|| all.boards.first().map(|b| b.id.clone())) else { return };
        self.id = Some(id.clone());
        if self.adopted.as_ref() != Some(&id) {
            storage_set(LAST, Some(&id));
            self.adopted = Some(id.clone());
            let held: Value = crate::platform::load_json(&kept("view", &id)).unwrap_or_default();
            self.mode = storage_get(&kept("mode", &id)).filter(|m| MODES.iter().any(|(own, _, _)| own == m)).unwrap_or("board".into());
            self.saved = storage_get(&kept("saved", &id));
            self.view = ViewState::read(held["kind"].as_str().unwrap_or("board"), &held);
            self.picked.clear();
            self.adder = Default::default();
            self.lanes = Default::default();
            self.down = ScrollHandle::new();
            self.write_query(window, cx);
            // One that was being written when the page went away is still there to finish.
            if newtask::kept(&id, cx).is_some() {
                let scope = all.scope(&id);
                window.defer(cx, move |window, cx| newtask::open(&scope, json!({}), window, cx));
            }
        }
        if let (Some(task), None) = (self.task.clone(), &self.detail) {
            let this = cx.entity();
            window.defer(cx, move |window, cx| this.update(cx, |this, cx| this.open_task(&task, window, cx)));
        }
        let address = self.task.as_ref().map_or(id.clone(), |t| format!("{id}?task={t}"));
        if self.stood != address {
            self.stood = address.clone();
            let own = cx.entity_id();
            window.defer(cx, move |window, cx| crate::dock::stand(own, Route::Board(Some(address)), window, cx));
        }
    }

    fn write_query(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (query, words) = (self.query.clone(), self.view.filters.query.clone());
        window.defer(cx, move |window, cx| query.update(cx, |q, cx| if q.value() != words { q.set_value(words, window, cx) }));
    }

    fn page(&self, cx: &App) -> Option<Page> {
        let scope = data::everything(cx)?.scope(self.id.as_ref()?);
        let (today, f) = (model::today(), &self.view.filters);
        let mut shown: Vec<Task> = scope.tasks.iter().filter(|t| f.lets(t, today) && model::found(t, &f.query, &t.key(&scope.board.key))).cloned().collect();
        model::sort(&mut shown, &self.view.sort_by, &self.view.sort_dir);
        Some(Page { scope, shown, c: colors(cx), wide: self.wide.get(), today })
    }

    fn keep(&mut self, cx: &mut Context<Self>) {
        if let Some(id) = &self.id {
            crate::platform::save_json(&kept("view", id), &self.view);
        }
        cx.notify();
    }

    fn set_mode(&mut self, mode: &str, cx: &mut Context<Self>) {
        if let Some(id) = &self.id {
            storage_set(&kept("mode", id), Some(mode));
        }
        if self.mode != mode {
            self.picked.clear();
            self.adder = Default::default();
            self.down = ScrollHandle::new();
        }
        self.mode = mode.into();
        // Sprints is not a way a view can be saved in, so the last one that is stays.
        if mode != "sprints" {
            self.view.kind = mode.into();
        }
        self.keep(cx);
    }

    fn pick_view(&mut self, view: Option<&SavedView>, window: &mut Window, cx: &mut Context<Self>) {
        self.saved = view.map(|v| v.id.clone());
        if let Some(id) = &self.id {
            storage_set(&kept("saved", id), self.saved.as_deref());
        }
        if let Some(view) = view {
            self.view = ViewState::read(&view.kind, &view.config);
            self.write_query(window, cx);
            self.set_mode(&view.kind, cx);
        }
        cx.notify();
    }

    fn add(&mut self, body: Value, _: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.page(cx) else { return };
        let call = data::create(&page.scope, body, cx);
        cx.spawn(async move |_, cx| {
            if let Err(error) = call.await {
                cx.update(|cx| store(cx).update(cx, |s, cx| s.failed("Couldn't create the task", &error, cx)));
            }
        })
        .detach();
    }

    // ---- picking several ----

    /// Pick one, or everything between it and the last with `range`.
    fn pick(&mut self, id: &str, range: bool, cx: &mut Context<Self>) {
        let shown: Vec<String> = self.page(cx).map(|p| p.shown.into_iter().map(|t| t.id).collect()).unwrap_or_default();
        let at = |id: &String| shown.iter().position(|s| s == id);
        if let (true, Some(a), Some(b)) = (range, self.last_pick.as_ref().and_then(at), at(&id.to_string())) {
            self.picked.extend(shown[a.min(b)..=a.max(b)].iter().cloned());
        } else {
            if !self.picked.remove(id) {
                self.picked.insert(id.into());
            }
            self.last_pick = Some(id.into());
        }
        cx.notify();
    }

    fn pick_all(&mut self, on: bool, cx: &mut Context<Self>) {
        self.picked = self.page(cx).filter(|_| on).map(|p| p.shown.into_iter().map(|t| t.id).collect()).unwrap_or_default();
        cx.notify();
    }

    /// The box that picks a task. It comes out under the pointer, and a press on it is only that.
    fn tick(&self, task: &Task, group: &'static str, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let (id, on) = (task.id.clone(), self.picked.contains(&task.id));
        div()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(
                row()
                    .id(SharedString::from(format!("tick-{group}-{id}")))
                    .role(Role::CheckBox)
                    .aria_label(format!("Select {}", task.title))
                    .justify_center()
                    .size(px(22.))
                    .cursor_pointer()
                    .opacity(if on { 1. } else { ui::resting() })
                    .group_hover(group, |s| s.opacity(1.))
                    .child(tick(on, c))
                    .on_click(cx.listener(move |this, event: &ClickEvent, _, cx| {
                        cx.stop_propagation();
                        this.pick(&id, event.modifiers().shift, cx)
                    })),
            )
            .into_any_element()
    }

    /// What a view leaves free at its end, so the bar over it hides nothing.
    fn foot(&self) -> Pixels {
        px(if self.picked.is_empty() { 12. } else { 80. })
    }

    // ---- the keys ----

    /// Make an element the list of the rows that are in it: one stop of the Tab key, and the arrows go along them.
    fn listed<E: InteractiveElement>(&self, el: E, scroll: Option<&ScrollHandle>, window: &Window, cx: &mut Context<Self>) -> E {
        let rows = self.rows.borrow();
        self.walk.settle(&rows, window);
        if let Some(scroll) = scroll
            && let Some(seat) = self.walk.sought(window)
        {
            walk::bring(scroll, seat, self.foot());
        }
        el.track_focus(&self.walk.focus(!rows.is_empty())).on_key_down(cx.listener(Self::key))
    }

    fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let (stroke, m) = (&event.keystroke, event.keystroke.modifiers);
        if !self.walk.focused(window) {
            return;
        }
        let all = stroke.key == "a" && m.secondary(cx) && m.number_of_modifiers() == 1;
        if all {
            self.pick_all(true, cx);
        }
        if all || self.mode == "board" && self.lane_key(stroke, cx) || self.monthly() && self.month_key(stroke, cx) {
            return cx.stop_propagation();
        }
        let mut rows = self.rows.borrow().clone();
        if self.mode == "board" {
            // Up and down are along one column.
            let at = self.walk.at();
            rows = self.cells.borrow().iter().find(|own| own.contains(&at)).cloned().unwrap_or(rows);
        }
        let walk = self.walk.clone();
        if let Some((act, row)) = walk.heard(event, &rows, window, cx)
            && self.act(act, &row, window, cx)
        {
            cx.stop_propagation();
        }
    }

    /// Do what a key asks of a row. False leaves the key to whoever is round the view.
    fn act(&mut self, act: Act, row: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        match act {
            // A card in the hand and what is picked are let go of first, which is the whole board's to do.
            Act::Leave if self.carrying() || !self.picked.is_empty() => return false,
            Act::Leave => {
                window.focus(&self.modes, cx);
                return true;
            }
            Act::Out | Act::In => return self.sideways(act == Act::In, row, cx),
            _ => {}
        }
        if let Some(part) = row.strip_prefix(FOLD) {
            if !matches!(act, Act::Open | Act::Pick { .. }) {
                return false;
            }
            let open = self.opens.borrow().get(part).copied().unwrap_or(true);
            self.folds.insert(part.into(), !open);
            cx.notify();
            return true;
        }
        if self.monthly() && row.starts_with("day|") || row.starts_with("more|") {
            return matches!(act, Act::Open | Act::Pick { .. }) && self.open_day(row, window, cx);
        }
        let id = task_of(row).to_string();
        match act {
            Act::Open => self.open_task(&id, window, cx),
            Act::OpenNew => {
                if let Some(board) = &self.id {
                    crate::dock::navigate(Route::Board(Some(format!("{board}?task={id}"))), true, window, cx);
                }
            }
            Act::Menu => {
                let (this, at) = (cx.entity(), self.walk.place(row));
                Self::open_menu(this, id, at, true, window, cx);
            }
            Act::Pick { range } => self.pick(&id, range, cx),
            _ => return false,
        }
        true
    }

    /// Left and right: over to the next column, out of a part of the page or into it, or along what goes by sideways.
    fn sideways(&mut self, on: bool, row: &str, cx: &mut Context<Self>) -> bool {
        let by = if on { 1 } else { -1 };
        if self.mode == "board" {
            let to = model::across(&self.cells.borrow(), row, by);
            if let Some(to) = to {
                self.walk.go(&to);
            }
        } else if let Some(part) = row.strip_prefix(FOLD) {
            if self.opens.borrow().get(part).copied().unwrap_or(true) == on {
                if on {
                    self.walk.along(&self.rows.borrow(), 1);
                }
            } else {
                self.folds.insert(part.into(), on);
            }
        } else if let Some(head) = heading(&self.rows.borrow(), row).filter(|_| !on) {
            self.walk.go(head);
        } else {
            let (scroll, far) = match self.mode.as_str() {
                "table" => (&self.across, 148.),
                "timeline" => (&self.chart, 196.),
                _ => return false,
            };
            let at = scroll.offset();
            scroll.set_offset(point((at.x - px(far) * by as f32).clamp(-scroll.max_offset().x, Pixels::ZERO), at.y));
        }
        cx.notify();
        true
    }

    /// Open the menu of a task under its row. `on_board` is one that stands in a view, where it can be picked and moved.
    fn open_menu(this: Entity<Self>, id: String, at: Bounds<Pixels>, on_board: bool, window: &mut Window, cx: &mut App) {
        // What is in it is read from the board, which is busy with the key.
        window.defer(cx, move |window, cx| float::menu_by_key(at, Rc::new(move |menu, _, cx| Self::task_menu(&this, &id, at, on_board, menu, cx)), window, cx));
    }

    /// Everything that can be done to a task where it stands.
    fn task_menu(this: &Entity<Self>, id: &str, at: Bounds<Pixels>, on_board: bool, menu: Menu, cx: &mut App) -> Menu {
        let b = this.read(cx);
        let (picked, lanes) = (b.picked.contains(id), on_board && b.mode == "board");
        let Some(scope) = data::everything(cx).and_then(|all| Some(all.scope(&all.board_of(id)?))) else { return menu };
        let Some(task) = scope.task(id).cloned() else { return menu };
        let today = model::today();
        // What a line opens stands where the menu did.
        let seat = Bounds::new(point(at.left() + px(12.), at.bottom()), size(px(2.), px(2.)));
        let set = |name: &'static str, glyph: Glyph, says: String, open: Open| Item::new(name).glyph(glyph).value(says).on_click(move |_, window, cx| open(seat, window, cx));
        let opens = |name: &'static str, glyph: Glyph, to: &str| {
            let (this, to) = (this.clone(), to.to_string());
            Item::new(name).glyph(glyph).on_click(move |_, window, cx| this.update(cx, |b, cx| b.open_task(&to, window, cx)))
        };
        let capital = crate::tools::capital;
        let day = |at: Option<i64>| model::due_label(at, today).unwrap_or("None".into());
        let mut menu = menu.width(280.).item(opens("Open", i!("square-check"), id));
        if let Some(parent) = &task.parent_id {
            menu = menu.item(opens("Open its parent", i!("corner-down-right"), parent));
        }
        if on_board {
            let (this, own) = (this.clone(), id.to_string());
            menu = menu.item(Item::new(if picked { "Deselect" } else { "Select" }).glyph(i!("list-checks")).on_click(move |_, _, cx| this.update(cx, |b, cx| b.pick(&own, false, cx))));
        }
        menu = menu
            .separator()
            .item(set("Status", i!("circle-dot"), scope.status(&task.status_id).map_or(String::new(), |s| s.name.clone()), status_menu(&scope, Some(task.status_id.clone()), keeps(id, "statusId"))))
            .item(set("Priority", i!("flag"), capital(&task.priority), priority_menu(Some(task.priority.clone()), keeps(id, "priority"))))
            .item(set("Type", i!("box"), capital(&task.kind), type_menu(task.kind.clone(), keeps(id, "type"))))
            .item(set("Assignee", i!("circle-user"), task.assignee.clone().unwrap_or("Unassigned".into()), assignee_menu(&scope, task.assignee.clone(), keeps(id, "assignee"))))
            .item(set("Labels", i!("tag"), task.labels.join(", "), labels_menu(&scope, task.labels.clone(), keeps(id, "labels"))))
            .item(set("Sprint", i!("rocket"), scope.sprint(task.sprint_id.as_deref()).map_or("Backlog".into(), |s| s.name.clone()), sprint_menu(&scope, Some(task.sprint_id.clone()), keeps(id, "sprintId"))))
            .item(set("Parent", i!("list-tree"), scope.parent(&task).map_or("None".into(), |p| p.key(&scope.board.key)), parent_menu(&scope, task.parent_id.clone(), model::family(id, &scope.tasks), Some("No parent"), keeps(id, "parentId"))))
            .item(set("Points", i!("signal"), task.estimate.map_or("None".into(), |n| n.to_string()), points_menu(task.estimate, keeps(id, "estimate"))))
            .item(set("Start", i!("calendar"), day(task.start_at), date_menu(task.start_at, keeps(id, "startAt"))))
            .item(set("Due", i!("calendar-clock"), day(task.due_at), date_menu(task.due_at, keeps(id, "dueAt"))));
        if lanes {
            menu = Self::carries(this, id, menu, cx);
        }
        let (put, gone, named) = (id.to_string(), id.to_string(), task.key(&scope.board.key));
        let (link, home, archived, loses) = (task.clone(), scope.clone(), task.archived, detail::loses(&task, &scope));
        menu.separator()
            .item(Item::new("Copy link").glyph(i!("link-2")).on_click(move |_, _, cx| detail::copy_link(&link, &home, cx)))
            .item(Item::new(if archived { "Restore" } else { "Archive" }).glyph(if archived { i!("archive-restore") } else { i!("archive") }).on_click(move |_, _, cx| data::patch(&put, json!({"archived": !archived}), cx)))
            .item(Item::new("Delete\u{2026}").glyph(i!("trash")).danger().on_click(move |_, window, cx| {
                let id = gone.clone();
                confirm(format!("Delete {named}?"), loses.clone(), "Delete", window, cx, move |_, cx| data::send("DELETE", format!("/api/tasks/{id}"), None, "Couldn't delete the task", cx))
            }))
    }

    // ---- the open task ----

    fn open_task(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.task = Some(id.into());
        cx.notify();
        if let Some((_, detail)) = &self.detail {
            let (detail, id) = (detail.clone(), id.to_string());
            return window.defer(cx, move |window, cx| detail.update(cx, |d, cx| d.turn_to(id, window, cx)));
        }
        let (board, id) = (cx.entity().downgrade(), id.to_string());
        let detail = cx.new(|cx| detail::Detail::new(board, id, window, cx));
        let own = detail.downgrade();
        let sheet = sheet::open(896., detail.clone().into(), move |window, cx| drop(own.update(cx, |d, cx| d.leave(window, cx))), window, cx);
        self.detail = Some((sheet, detail));
    }

    fn shut_task(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.task = None;
        if let Some((sheet, _)) = self.detail.take() {
            sheet::close(sheet, window, cx);
        }
        cx.notify();
    }

    // ---- the frame ----

    fn face(&self, board: &model::BoardRow, c: &Colors, cx: &App) -> AnyElement {
        let shared = store(cx);
        match board.project_id.as_ref().and_then(|id| shared.read(cx).project(id)) {
            Some(project) => ui::project_face(&project.id, 16., cx),
            None => row().justify_center().flex_shrink_0().size(px(16.)).child(dot(board.color.as_deref(), 10., c)).into_any_element(),
        }
    }

    fn rail(&self, all: &data::Everything, page: &Page, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let c = &page.c;
        let heading = |words: &'static str| div().px(px(12.)).pb(px(4.)).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(words);
        // What each place is to the arrows is the id it is drawn with.
        let place = |id: SharedString, on: bool| self.side.row(&id.clone(), row().id(id), c, window).w_full().min_h(px(34.)).px(px(12.)).gap(px(8.)).rounded(px(10.)).cursor_pointer().text_size(px(13.5)).when(on, |d| d.bg(c.lift).font_weight(FontWeight::MEDIUM)).hover(|s| s.bg(c.lift));
        let active = page.scope.sprints.iter().find(|s| s.state == "active");
        let ids = all.boards.iter().map(|b| format!("rail-{}", b.id)).chain(["rail-new".into(), "rail-sprint".into()]).chain(page.scope.views.iter().map(|v| format!("rail-view-{}", v.id))).collect();
        let (this, views) = (cx.entity(), page.scope.views.clone());
        self.side
            .list(ids, col().id("board-rail"), Some(&self.aside), window, move |act, id, window, cx| {
                let fresh = act == Act::OpenNew;
                if !(fresh || matches!(act, Act::Open | Act::Pick { .. })) {
                    return false;
                }
                if id == "rail-new" {
                    dialogs::board(None, window, cx);
                } else if id == "rail-sprint" {
                    this.update(cx, |b, cx| b.set_mode("sprints", cx));
                } else if let Some(view) = id.strip_prefix("rail-view-").and_then(|id| views.iter().find(|v| v.id == id)) {
                    this.update(cx, |b, cx| b.pick_view(Some(view), window, cx));
                } else if let Some(board) = id.strip_prefix("rail-") {
                    crate::dock::navigate(Route::Board(Some(board.into())), fresh, window, cx);
                }
                true
            })
            .w(px(RAIL))
            .h_full()
            .flex_shrink_0()
            .p(px(8.))
            .pt(px(12.))
            .gap(px(24.))
            .border_r_1()
            .border_color(c.border)
            .overflow_y_scroll()
            .track_scroll(&self.aside)
            .child(
                col()
                    .gap(px(2.))
                    .child(heading("Boards"))
                    .children(all.boards.iter().map(|b| {
                        let id = b.id.clone();
                        place(format!("rail-{id}").into(), b.id == page.scope.board.id)
                            .child(self.face(b, c, cx))
                            .child(div().flex_1().min_w_0().truncate().child(b.name.clone()))
                            .child(div().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(b.key.clone()))
                            .child(count(all.counts.get(&b.id).copied().unwrap_or(0).to_string(), c))
                            .on_click(move |event, window, cx| crate::dock::go(Route::Board(Some(id.clone())), event, window, cx))
                    }))
                    .child(place("rail-new".into(), false).text_color(c.muted_fg).child(icon(i!("plus"), 16., c.muted_fg)).child("New board").on_click(|_, window, cx| dialogs::board(None, window, cx))),
            )
            .child(col().gap(px(2.)).child(heading("Sprint")).child(
                place("rail-sprint".into(), false).flex_col().items_start().py(px(7.)).gap(px(6.)).on_click(cx.listener(|this, _, _, cx| this.set_mode("sprints", cx))).map(|d| match active {
                    Some(s) => {
                        let p = model::sprint_progress(&page.scope.tasks, &s.id, &page.scope.statuses);
                        d.child(row().w_full().gap(px(8.)).child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(s.name.clone())).child(quiet(format!("{}/{}", p.done, p.total), c).text_size(px(12.))))
                            .child(bar(p.percent() as f32 / 100., 6., c).w_full())
                            .when_some(s.end_at, |d, at| d.child(quiet(format!("Ends {}", ui::time::day(at)), c).text_size(px(12.))))
                    }
                    None => d.child(quiet("No active sprint \u{2014} plan one", c).text_size(px(12.))),
                }),
            ))
            .when(!page.scope.views.is_empty(), |d| {
                d.child(col().gap(px(2.)).child(heading("Views")).children(page.scope.views.iter().map(|v| {
                    let own = v.clone();
                    place(format!("rail-view-{}", v.id).into(), self.saved.as_ref() == Some(&v.id)).child(icon(mode_glyph(&v.kind), 16., c.muted_fg)).child(div().flex_1().min_w_0().truncate().child(v.name.clone())).on_click(cx.listener(move |this, _, window, cx| this.pick_view(Some(&own), window, cx)))
                })))
            })
            .into_any_element()
    }

    fn header(&self, all: &Rc<data::Everything>, page: &Page, cx: &mut Context<Self>) -> AnyElement {
        let c = page.c;
        let small = page.wide < card::SMALL;
        let shared = store(cx);
        let project = page.scope.board.project_id.as_ref().and_then(|id| shared.read(cx).project(id)).map(|p| (p.id.clone(), p.name.clone()));
        let switch = {
            let (this, all) = (cx.entity(), all.clone());
            ui::Button::new("board-switch")
                .look(Look::Ghost)
                .tint(c.foreground)
                .max_w(px((page.wide * 0.6).min(384.)))
                .content(row().min_w_0().gap(px(6.)).child(self.face(&page.scope.board, &c, cx)).child(div().min_w_0().truncate().text_size(px(16.)).child(page.scope.board.name.clone())).child(icon(i!("chevron-down"), 14., c.muted_fg)))
                .menu(move |menu, _, cx| {
                    let b = this.read(cx);
                    let now = b.id.clone();
                    let menu = all.boards.iter().fold(menu.width(272.), |menu, own| {
                        let (id, face, board) = (own.id.clone(), this.clone(), own.clone());
                        menu.item(Item::new(own.name.clone()).known_as(own.id.clone()).lead(move |_, cx| face.read(cx).face(&board, &colors(cx), cx)).value(format!("{}  {}", own.key, all.counts.get(&own.id).copied().unwrap_or(0))).when(now.as_ref() == Some(&own.id), |i| i.checked(true)).on_click(move |event, window, cx| crate::dock::go(Route::Board(Some(id.clone())), event, window, cx)))
                    });
                    let views = now.map(|id| all.scope(&id).views.clone()).unwrap_or_default();
                    let menu = views.into_iter().fold(menu.separator(), |menu, v| {
                        let (this, on) = (this.clone(), b.saved.as_ref() == Some(&v.id));
                        menu.item(Item::new(v.name.clone()).known_as(v.id.clone()).glyph(mode_glyph(&v.kind)).when(on, |i| i.checked(true)).on_click(move |_, window, cx| this.update(cx, |b, cx| b.pick_view(Some(&v), window, cx))))
                    });
                    menu.separator().item(Item::new("New board\u{2026}").glyph(i!("plus")).on_click(|_, window, cx| dialogs::board(None, window, cx)))
                })
        };
        let options = {
            let (scope, alone, this) = (page.scope.clone(), all.boards.len() <= 1, cx.entity().downgrade());
            key("board-options", i!("ellipsis"), "Board options").menu_from(From::TopRight, move |menu, _, _| {
                let on = |item: Item, f: fn(&Rc<Scope>, &mut Window, &mut App)| {
                    let scope = scope.clone();
                    item.on_click(move |_, window, cx| f(&scope, window, cx))
                };
                let (scope_, this) = (scope.clone(), this.clone());
                menu.when(small, |m| m.item(on(Item::new("Board settings\u{2026}").glyph(i!("settings-2")), |s, window, cx| dialogs::board(Some(s), window, cx))))
                    .item(on(Item::new("New board\u{2026}").glyph(i!("plus")), |_, window, cx| dialogs::board(None, window, cx)))
                    .item(on(Item::new("Add column\u{2026}").glyph(i!("folder-kanban")), |s, window, cx| dialogs::column(s, None, window, cx)))
                    .item(on(Item::new("New sprint\u{2026}").glyph(i!("rocket")), |s, window, cx| dialogs::sprint(s, None, window, cx)))
                    .separator()
                    .item(Item::new("Delete board\u{2026}").glyph(i!("trash")).danger().disabled(alone).on_click(move |_, window, cx| {
                        let this = this.clone();
                        dialogs::drop_board(&scope_, move |_, cx| drop(this.update(cx, |b, cx| {
                            b.id = None;
                            cx.notify();
                        })), window, cx)
                    }))
            })
        };
        let (make, set) = (page.scope.clone(), page.scope.clone());
        let new = if small { key("new-task", i!("plus"), "New task") } else { button("new-task", "New task").glyph(i!("plus")) };
        row()
            .w_full()
            .h(px(48.))
            .flex_shrink_0()
            .px(card::inset(page.wide))
            .gap(px(8.))
            .child(switch)
            .when_some(project.filter(|_| !small), |d, (id, name)| d.child(row().flex_shrink_0().gap(px(4.)).text_size(px(12.)).text_color(c.muted_fg).child(ui::project_face(&id, 16., cx)).child(name)))
            .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(c.muted_fg).when_some(page.scope.board.description.clone().filter(|_| page.wide >= card::LARGE), |d, about| d.child(about)))
            .child(
                row()
                    .flex_shrink_0()
                    .gap(px(4.))
                    .child(new.look(Look::Primary).on_click(move |_, window, cx| newtask::open(&make, json!({}), window, cx)))
                    .when(!small, |d| d.child(key("board-settings", i!("settings-2"), "Board settings").on_click(move |_, window, cx| dialogs::board(Some(&set), window, cx))))
                    .child(options),
            )
            .into_any_element()
    }

    fn tabs(&self, page: &Page, cx: &mut Context<Self>) -> AnyElement {
        let c = page.c;
        let small = page.wide < card::SMALL;
        // The box it scrolls in would cut off a ring round it.
        let (this, ring) = (cx.entity(), ui::ring_in(&c));
        div()
            .w_full()
            .flex_shrink_0()
            .border_b_1()
            .border_color(c.border)
            .child(
                div().id("board-modes").w_full().overflow_x_scroll().restrict_scroll_to_axis().px(card::inset(page.wide)).child(
                    choices(row().id("mode-tabs"), MODES.iter().position(|m| m.0 == self.mode), MODES.len(), &c, move |n, _, cx| this.update(cx, |b, cx| b.set_mode(MODES[n].0, cx))).track_focus(&self.modes).focus_visible(move |s| s.shadow(ring)).role(Role::TabList).relative().gap(px(4.)).child(self.glider.ground(Ground::new(c.foreground, 1.))).children(MODES.map(|(id, label, glyph)| {
                        let on = self.mode == id;
                        let tone = if on { c.foreground } else { c.muted_fg };
                        row()
                            .id(id)
                            .role(Role::Tab)
                            .aria_label(label)
                            .aria_selected(on)
                            .relative()
                            .flex_shrink_0()
                            .h(px(36.))
                            .px(px(10.))
                            .gap(px(6.))
                            .rounded(px(8.))
                            .cursor_pointer()
                            .text_size(px(13.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(tone)
                            .hover(|s| s.text_color(c.foreground))
                            .when(on, |d| d.child(div().absolute().left_0().right_0().bottom_0().h(px(2.)).child(self.glider.mark(id))))
                            .child(icon(glyph, 16., tone))
                            .child(label)
                            .when(on && small, |d| d.child(count(page.shown.len().to_string(), &c)))
                            .on_click(cx.listener(move |this, _, _, cx| this.set_mode(id, cx)))
                    })),
                ),
            )
            .into_any_element()
    }

    /// What each filter offers: the name it is kept under, what it is called, what it says when it is off, and its choices.
    fn offers(scope: &Scope) -> Vec<(&'static str, &'static str, &'static str, Vec<(String, String)>)> {
        let same = |list: &[String]| list.iter().map(|n| (n.clone(), n.clone())).collect::<Vec<_>>();
        let plain = |list: &[&str]| list.iter().map(|n| (n.to_string(), crate::tools::capital(n))).collect::<Vec<_>>();
        let first = |id: &str, name: &str, rest: Vec<(String, String)>| [(id.to_string(), name.to_string())].into_iter().chain(rest).collect::<Vec<_>>();
        vec![
            ("statusIds", "Status", "Any status", scope.statuses.iter().map(|s| (s.id.clone(), s.name.clone())).collect()),
            ("priorities", "Priority", "Any priority", plain(&model::PRIORITIES)),
            ("types", "Type", "Any type", plain(&model::TYPES)),
            ("assignees", "Assignee", "Anyone", first("", "Unassigned", same(&scope.names))),
            ("labels", "Label", "Any label", same(&scope.labels)),
            ("sprintIds", "Sprint", "Any sprint", first("backlog", "Backlog", scope.sprints.iter().filter(|s| s.state != "closed").map(|s| (s.id.clone(), s.name.clone())).collect())),
            ("parentIds", "Parent", "Any parent", first("none", "Top level only", scope.parents().iter().map(|t| (t.id.clone(), format!("{} {}", t.key(&scope.board.key), t.title))).collect())),
        ]
    }

    fn filter_menu(this: &Entity<Self>, menu: Menu, cx: &mut App) -> Menu {
        let Some(page) = this.read(cx).page(cx) else { return menu };
        let f = this.read(cx).view.filters.clone();
        let turn = |act: Rc<dyn Fn(&mut model::Filters)>| {
            let this = this.clone();
            move |_: &ClickEvent, _: &mut Window, cx: &mut App| {
                this.update(cx, |b, cx| {
                    act(&mut b.view.filters);
                    b.keep(cx)
                })
            }
        };
        let mut menu = menu.width(300.).label("Filters");
        for (facet, name, any, choices) in Self::offers(&page.scope) {
            let held = f.facet(facet);
            let says = match held.as_slice() {
                [] => any.to_string(),
                [one] => choices.iter().find(|(id, _)| id == one).map_or("1 selected".into(), |(_, n)| n.clone()),
                many => format!("{} selected", many.len()),
            };
            let own = this.clone();
            let glyph = match facet {
                "statusIds" => i!("circle-dot"),
                "priorities" => i!("flag"),
                "types" => i!("box"),
                "assignees" => i!("circle-user"),
                "labels" => i!("tag"),
                "sprintIds" => i!("calendar-range"),
                _ => i!("list-tree"),
            };
            menu = menu.page(Item::new(name).glyph(glyph).value(says), move |menu, _, cx| {
                let held = own.read(cx).view.filters.facet(facet).clone();
                let menu = if choices.len() > 8 { menu.search(if facet == "parentIds" { "Search epics\u{2026}" } else { "Search\u{2026}" }) } else { menu };
                let menu = if choices.is_empty() { menu.note(None, "Nothing to choose from yet.") } else { menu };
                choices.iter().fold(menu, |menu, (id, label)| {
                    let (this, id_) = (own.clone(), id.clone());
                    menu.item(Item::new(label.clone()).known_as(format!("{facet}-{id}")).checked(held.contains(id)).stays().on_click(move |_, _, cx| {
                        this.update(cx, |b, cx| {
                            b.view.filters.turn(facet, &id_);
                            b.keep(cx)
                        })
                    }))
                })
            });
        }
        let (own, due) = (this.clone(), f.due.clone());
        menu = menu.page(Item::new("Due").glyph(i!("calendar-clock")).value(model::called(&model::DUES, &f.due)), move |menu, _, _| {
            model::DUES.iter().fold(menu, |menu, (id, name)| {
                let this = own.clone();
                menu.item(Item::new(*name).checked(due == *id).returns().on_click(move |_, _, cx| {
                    this.update(cx, |b, cx| {
                        b.view.filters.due = id.to_string();
                        b.keep(cx)
                    })
                }))
            })
        });
        let own = this.clone();
        let menu = menu.choice(Some(i!("archive")), "Archived", model::ARCHIVED.map(|(_, n)| n.into()).to_vec(), model::ARCHIVED.iter().position(|(id, _)| *id == f.archived), move |n, _, cx| {
            own.update(cx, |b, cx| {
                b.view.filters.archived = model::ARCHIVED[n].0.into();
                b.keep(cx)
            })
        });
        if f.count() == 0 { menu } else { menu.separator().item(Item::new("Clear all").glyph(i!("x")).stays().on_click(turn(Rc::new(|f| *f = f.cleared())))) }
    }

    fn display_menu(this: &Entity<Self>, menu: Menu, cx: &mut App) -> Menu {
        let b = this.read(cx);
        let (mode, view) = (b.mode.clone(), b.view.clone());
        let page = |menu: Menu, glyph: Glyph, name: &'static str, table: &'static [(&'static str, &'static str)], now: String, set: fn(&mut ViewState, &str)| {
            let own = this.clone();
            menu.page(Item::new(name).glyph(glyph).value(model::called(table, &now)), move |menu, _, _| {
                table.iter().fold(menu, |menu, (id, label)| {
                    let this = own.clone();
                    menu.item(Item::new(*label).checked(now == *id).returns().on_click(move |_, _, cx| {
                        this.update(cx, |b, cx| {
                            set(&mut b.view, id);
                            b.keep(cx)
                        })
                    }))
                })
            })
        };
        let mut menu = menu.width(280.);
        if mode == "list" {
            menu = page(menu, i!("layers"), "Group", &model::GROUPS, view.group_by.clone(), |v, id| v.group_by = id.into());
        }
        menu = page(menu, i!("arrow-up-down"), "Sort", &model::SORTS, view.sort_by.clone(), |v, id| v.sort_by = id.into());
        let own = this.clone();
        menu = menu.choice(Some(i!("sort-ascending")), "Direction", vec!["Asc".into(), "Desc".into()], Some((view.sort_dir == "desc") as usize), move |n, _, cx| {
            own.update(cx, |b, cx| {
                b.view.sort_dir = if n == 0 { "asc" } else { "desc" }.into();
                b.keep(cx)
            })
        });
        if mode != "table" {
            return menu;
        }
        let menu = model::COLUMNS.iter().fold(menu.separator().label("Columns"), |menu, (id, name)| {
            let this = this.clone();
            menu.item(Item::new(*name).checked(view.columns.iter().any(|c| c == id)).stays().on_click(move |_, _, cx| {
                this.update(cx, |b, cx| {
                    b.view.turn_column(id);
                    b.keep(cx)
                })
            }))
        });
        if b.wide.get() < card::SMALL { menu.note(None, "Listed under each row at this width.") } else { menu }
    }

    fn views_menu(this: &Entity<Self>, menu: Menu, cx: &mut App) -> Menu {
        let b = this.read(cx);
        let Some(page) = b.page(cx) else { return menu };
        let saved = b.saved.clone();
        let views = page.scope.views.clone();
        let mut menu = menu.width(256.).label("Saved views");
        if views.is_empty() {
            menu = menu.note(None, "None yet. Set up filters, then save.");
        }
        for v in &views {
            let (this, own) = (this.clone(), v.clone());
            menu = menu.item(Item::new(v.name.clone()).known_as(v.id.clone()).glyph(mode_glyph(&v.kind)).checked(saved.as_ref() == Some(&v.id)).on_click(move |_, window, cx| this.update(cx, |b, cx| b.pick_view(Some(&own), window, cx))));
        }
        let save = |existing: Option<SavedView>| {
            let (this, scope) = (this.clone(), page.scope.clone());
            move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
                let state = this.read(cx).view.clone();
                let state = ViewState { kind: if this.read(cx).mode == "sprints" { "list".into() } else { this.read(cx).mode.clone() }, ..state };
                let this = this.downgrade();
                dialogs::save_view(&scope, state, existing.clone(), move |id, _, cx| drop(this.update(cx, |b, cx| {
                    if let Some(board) = &b.id {
                        storage_set(&kept("saved", board), Some(&id));
                    }
                    b.saved = Some(id);
                    cx.notify();
                })), window, cx)
            }
        };
        menu = menu.separator().item(Item::new("Save view\u{2026}").glyph(i!("plus")).on_click(save(None)));
        let Some(active) = views.into_iter().find(|v| Some(&v.id) == saved.as_ref()) else { return menu };
        let (leave, gone, name) = (this.clone(), this.clone(), active.name.clone());
        menu.item(Item::new(format!("Update \u{201c}{name}\u{201d}\u{2026}")).glyph(i!("save")).on_click(save(Some(active.clone()))))
            .item(Item::new("Leave view").glyph(i!("log-out")).on_click(move |_, window, cx| leave.update(cx, |b, cx| b.pick_view(None, window, cx))))
            .separator()
            .item(Item::new(format!("Delete \u{201c}{name}\u{201d}\u{2026}")).glyph(i!("trash")).danger().on_click(move |_, window, cx| {
                let (this, id) = (gone.clone(), active.id.clone());
                confirm(format!("Delete \u{201c}{}\u{201d}?", active.name), "The saved view goes for everyone. Tasks are not touched.", "Delete", window, cx, move |window, cx| {
                    data::send("DELETE", format!("/api/views/{id}"), None, "Couldn't delete the view", cx);
                    this.update(cx, |b, cx| if b.saved.as_ref() == Some(&id) { b.pick_view(None, window, cx) });
                })
            }))
    }

    fn toolbar(&self, page: &Page, cx: &mut Context<Self>) -> AnyElement {
        let c = page.c;
        let small = page.wide < card::SMALL;
        let live = page.scope.tasks.iter().filter(|t| !t.archived).count();
        let on = self.view.filters.count();
        let this = cx.entity();
        let tool = |id: &'static str, glyph: Glyph, label: String, bare: bool, build: fn(&Entity<Self>, Menu, &mut App) -> Menu| {
            let this = this.clone();
            let b = if bare { key(id, glyph, label) } else { button(id, label).glyph(glyph) };
            b.look(Look::Outline).dim(Dim::Md).tint(c.foreground).menu(move |menu, _, cx| build(&this, menu, cx))
        };
        let name = self.saved.as_ref().and_then(|id| page.scope.views.iter().find(|v| v.id == *id)).map_or("Views".to_string(), |v| v.name.clone());
        let said = if page.shown.len() == live { ui::plural(live, "task") } else { format!("{} of {live}", page.shown.len()) };
        row()
            .w_full()
            .flex_shrink_0()
            .flex_wrap()
            .gap(px(8.))
            .px(card::inset(page.wide))
            .py(px(12.))
            .child(
                div()
                    .relative()
                    .map(|d| if small { d.w_full() } else { d.w(px((page.wide * 0.34).clamp(200., 384.))) })
                    .child(Input::new(&self.query).cleanable(true).pl(px(34.)))
                    .child(div().absolute().left(px(11.)).top_0().bottom_0().flex().items_center().child(icon(i!("search"), 15., c.muted_fg))),
            )
            .child(div().relative().child(tool("filters", i!("sliders-horizontal"), if on > 0 && !small { format!("Filters  {on}") } else { "Filters".into() }, small, Self::filter_menu)).when(on > 0 && small, |d| d.child(div().absolute().top(px(-6.)).right(px(-6.)).child(count(on.to_string(), &c).bg(c.primary).text_color(c.primary_fg)))))
            .when(matches!(self.mode.as_str(), "list" | "table" | "sprints"), |d| d.child(tool("display", i!("settings-2"), "Display".into(), small, Self::display_menu)))
            .child(tool("views", i!("bookmark"), name, false, Self::views_menu).max_w(px(192.)))
            .child(div().flex_1())
            .when(!small, |d| d.child(quiet(said, &c).text_size(px(13.5))))
            .into_any_element()
    }

    /// Every filter that is on, each with a way to let go of it.
    fn pills(&self, page: &Page, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (c, f) = (page.c, &self.view.filters);
        if f.count() == 0 {
            return None;
        }
        let pill = |id: String, words: String, mark: Option<AnyElement>, off: Rc<dyn Fn(&mut model::Filters)>, cx: &mut Context<Self>| {
            row()
                .h(px(28.))
                .pl(px(9.))
                .pr(px(3.))
                .gap(px(6.))
                .rounded_full().bg(c.lift)
                .text_size(px(12.))
                .font_weight(FontWeight::MEDIUM)
                .children(mark)
                .child(div().max_w(px(160.)).truncate().child(words.clone()))
                .child(key(SharedString::from(format!("pill-{id}")), i!("x"), format!("Remove filter {words}")).dim(Dim::Xs).size(px(22.)).rounded_full().on_click(cx.listener(move |this, _, _, cx| {
                    off(&mut this.view.filters);
                    this.keep(cx)
                })))
                .into_any_element()
        };
        let mut out = Vec::new();
        for (facet, _, _, choices) in Self::offers(&page.scope) {
            for held in f.facet(facet) {
                let Some((_, name)) = choices.iter().find(|(id, _)| id == held) else { continue };
                let mark = match facet {
                    "statusIds" => Some(dot(page.scope.status(held).and_then(|s| s.color.as_deref()), 8., &c).into_any_element()),
                    "priorities" => Some(priority_icon(held, &c).into_any_element()),
                    "types" => Some(type_icon(held, &c).into_any_element()),
                    "assignees" => Some(avatar(Some(held.as_str()).filter(|n| !n.is_empty()), 16., &c).into_any_element()),
                    _ => None,
                };
                let words = match facet {
                    "sprintIds" => format!("Sprint: {name}"),
                    "parentIds" if held != "none" => format!("Parent: {name}"),
                    _ => name.clone(),
                };
                let own = held.clone();
                out.push(pill(format!("{facet}-{held}"), words, mark, Rc::new(move |f| f.turn(facet, &own)), cx));
            }
        }
        if f.due != "any" {
            out.push(pill("due".into(), format!("Due: {}", model::called(&model::DUES, &f.due)), None, Rc::new(|f| f.due = "any".into()), cx));
        }
        if f.archived != "hide" {
            out.push(pill("archived".into(), if f.archived == "only" { "Archived only" } else { "Including archived" }.into(), None, Rc::new(|f| f.archived = "hide".into()), cx));
        }
        Some(
            row()
                .w_full()
                .flex_shrink_0()
                .flex_wrap()
                .gap(px(8.))
                .px(card::inset(page.wide))
                .pb(px(12.))
                .children(out)
                .child(button("clear-pills", "Clear all").look(Look::Ghost).on_click(cx.listener(|this, _, _, cx| {
                    this.view.filters = this.view.filters.cleared();
                    this.keep(cx)
                })))
                .into_any_element(),
        )
    }

    /// What can be done to everything picked at once, over the foot of the view.
    fn bulk(&self, page: &Page, cx: &mut Context<Self>) -> Option<AnyElement> {
        let c = page.c;
        let picked: Vec<&Task> = page.scope.tasks.iter().filter(|t| self.picked.contains(&t.id)).collect();
        picked.first()?;
        let ids: Vec<String> = picked.iter().map(|t| t.id.clone()).collect();
        let small = page.wide < card::SMALL;
        // A picker shows what they all share, and nothing where they disagree.
        fn shared<T: PartialEq + Clone>(picked: &[&Task], of: impl Fn(&Task) -> T) -> Option<T> {
            let first = of(picked.first()?);
            picked.iter().all(|t| of(t) == first).then_some(first)
        }
        fn set<T: Into<Value> + 'static>(ids: &[String], key: &'static str) -> Done<T> {
            let ids = ids.to_vec();
            Rc::new(move |value: T, _, cx| {
                let mut patch = json!({});
                patch[key] = value.into();
                data::bulk(ids.clone(), patch, cx)
            })
        }
        let (status, priority) = (shared(&picked, |t| t.status_id.clone()), shared(&picked, |t| t.priority.clone()));
        let (who, sprint) = (shared(&picked, |t| t.assignee.clone()), shared(&picked, |t| t.sprint_id.clone()));
        let tool = |id: &'static str, label: &'static str, mark: AnyElement, open: Open| press(id, Shape::Bare, label, open).child(mark).when(!small, |p| p.child(label));
        let archive = |on: bool| {
            let ids = ids.clone();
            move |_: &ClickEvent, _: &mut Window, cx: &mut App| data::bulk(ids.clone(), json!({"archived": on}), cx)
        };
        let (put_away, bring_back, this, gone) = (archive(true), archive(false), cx.entity(), ids.clone());
        let (put_away, bring_back) = (Rc::new(put_away), Rc::new(bring_back));
        let more = key("bulk-more", i!("ellipsis"), "More actions").menu_from(From::BottomLeft, move |menu, _, _| {
            let (put_away, bring_back, this, gone) = (put_away.clone(), bring_back.clone(), this.clone(), gone.clone());
            menu.width(184.).item(Item::new("Archive").glyph(i!("archive")).on_click(move |e, w, cx| put_away(e, w, cx))).item(Item::new("Restore").glyph(i!("archive-restore")).on_click(move |e, w, cx| bring_back(e, w, cx))).separator().item(Item::new("Delete\u{2026}").glyph(i!("trash")).danger().on_click(move |_, window, cx| {
                let (this, ids) = (this.clone(), gone.clone());
                confirm(format!("Delete {}?", ui::plural(ids.len(), "task")), "This cannot be undone.", "Delete", window, cx, move |_, cx| {
                    let calls: Vec<_> = ids.iter().map(|id| data::ask("DELETE", format!("/api/tasks/{id}"), None, cx)).collect();
                    let this = this.clone();
                    cx.spawn(async move |cx| {
                        let failed = futures::future::join_all(calls).await.into_iter().find_map(Result::err);
                        cx.update(|cx| match failed {
                            Some(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't delete the selection", &error, cx)),
                            None => {
                                data::say(Tone::Success, "Deleted", cx);
                                this.update(cx, |b, cx| {
                                    b.picked.clear();
                                    cx.notify();
                                })
                            }
                        });
                    })
                    .detach();
                })
            }))
        });
        Some(
            row()
                .absolute()
                .left_0()
                .right_0()
                .bottom(px(12.))
                .justify_center()
                .child(ui::enter(
                    "bulk",
                    320,
                    row()
                        .relative()
                        .occlude()
                        .p(px(6.))
                        .gap(px(4.))
                        .rounded(px(16.))
                        .border_1()
                        .border_color(c.rim)
                        .bg(c.popover)
                        .shadow(ui::shadow_float(&c))
                        .child(row().px(px(6.)).gap(px(6.)).text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(count(picked.len().to_string(), &c)).when(!small, |d| d.child("selected")))
                        .child(tool("bulk-status", "Status", status_pill(status.as_ref().and_then(|s| page.scope.status(s)), true, &c), status_menu(&page.scope, status, set(&ids, "statusId"))))
                        .child(tool("bulk-priority", "Priority", priority.as_ref().map_or_else(|| icon(i!("signal"), 14., c.muted_fg), |p| priority_icon(p, &c)).into_any_element(), priority_menu(priority.clone(), set(&ids, "priority"))))
                        .child(tool("bulk-assignee", "Assignee", avatar(who.clone().flatten().as_deref(), 18., &c).into_any_element(), assignee_menu(&page.scope, who.flatten(), set(&ids, "assignee"))))
                        .child(tool("bulk-sprint", "Sprint", icon(i!("rocket"), 14., c.muted_fg).into_any_element(), sprint_menu(&page.scope, sprint, set(&ids, "sprintId"))))
                        .child(more)
                        .child(key("bulk-clear", i!("x"), "Clear selection").on_click(cx.listener(|this, _, _, cx| this.pick_all(false, cx)))),
                ))
                .into_any_element(),
        )
    }

    /// Not even the boards are known: the rail, the head, the tabs and the keys, over tasks that are not either.
    fn blank(&self, c: &Colors) -> AnyElement {
        let wide = self.wide.get();
        let bar = |n: usize, w: f32, h: f32| ui::skeleton(("board-coming", n), w, h, c);
        let line = || row().w_full().flex_shrink_0().px(card::inset(wide));
        let rail = (wide >= card::LARGE).then(|| {
            let place = |n: usize| row().h(px(34.)).px(px(12.)).gap(px(8.)).child(bar(n * 2, 16., 16.)).child(bar(n * 2 + 1, 76. + 14. * (n % 3) as f32, 12.));
            col().w(px(RAIL)).h_full().flex_shrink_0().p(px(8.)).pt(px(12.)).gap(px(2.)).border_r_1().border_color(c.border).child(div().px(px(12.)).pb(px(6.)).child(bar(0, 44., 11.))).children((1..5).map(place))
        });
        let page = col()
            .flex_1()
            .min_w_0()
            .h_full()
            .child(line().h(px(48.)).child(div().flex_1().child(bar(10, 168., 18.))).child(div().flex_shrink_0().child(bar(11, 92., 28.))))
            .child(line().h(px(37.)).gap(px(26.)).border_b_1().border_color(c.border).children((12..17).map(|n| bar(n, 54., 12.))))
            .child(line().py(px(12.)).gap(px(8.)).child(bar(17, 240., 32.)).child(bar(18, 84., 32.)))
            .child(div().w_full().flex_1().min_h_0().child(self.skeleton(wide, c)));
        div().flex().size_full().children(rail).child(page).into_any_element()
    }

    /// The boards are known and their tasks are not. Columns with nothing in them would say there are none.
    fn skeleton(&self, wide: f32, c: &Colors) -> AnyElement {
        let bone = |id: (&'static str, usize), h: f32| div().w_full().rounded(px(12.)).overflow_hidden().child(ui::skeleton(id, 2_000., h, c));
        if self.mode == "board" {
            return div().flex().size_full().overflow_hidden().gap(px(12.)).px(card::inset(wide)).children((0..4).map(|n| col().w(px(288.)).flex_shrink_0().p(px(8.)).gap(px(8.)).rounded(px(16.)).bg(c.well).child(bone(("bone-head", n), 16.)).children((0..if n == 0 { 3 } else { 2 }).map(|k| bone(("bone-card", n * 4 + k), 80.))))).into_any_element();
        }
        div().w_full().px(card::inset(wide)).pt(px(8.)).child(card::rows((0..8).map(|n| div().p(px(13.)).child(bone(("bone-line", n), 14.)).into_any_element()).collect(), c)).into_any_element()
    }
}

impl Render for Board {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let scale = crate::theme::scale();
        if self.wide.get() == 0. {
            self.wide.set(f32::from(window.viewport_size().width) / scale);
        }
        let known = self.wide.clone();
        let measure = canvas(move |bounds, window, _| {
            let wide = f32::from(bounds.size.width) / scale;
            if (known.get() - wide).abs() > 0.5 && wide > 1. {
                known.set(wide);
                window.request_animation_frame();
            }
        }, |_, _, _, _| {});
        let base = div().relative().flex().size_full().track_focus(&self.focus).child(measure.absolute().inset_0()).on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
            if event.keystroke.key != "escape" {
                return;
            }
            // A card in the hand goes back first, and what is picked stays picked.
            if this.let_fall(window, cx) {
                cx.stop_propagation();
            } else if !this.picked.is_empty() {
                cx.stop_propagation();
                this.picked.clear();
                cx.notify();
            }
        }));
        let Some(all) = data::everything(cx) else { return base.child(div().size_full().child(waiting("/api/boards", self.blank(&c), &c, cx))) };
        self.settle(&all, window, cx);
        if all.boards.is_empty() {
            return base.items_center().justify_center().p(px(32.)).child(card::nothing("No boards yet.", Some(i!("square-kanban")), Some(button("first-board", "New board").look(Look::Primary).glyph(i!("plus")).on_click(|_, window, cx| dialogs::board(None, window, cx)).into_any_element()), &c));
        }
        let Some(page) = self.page(cx) else { return base };
        let live = page.scope.tasks.iter().any(|t| !t.archived);
        let f = &self.view.filters;
        let empty = if matches!(self.mode.as_str(), "board" | "sprints") {
            None
        } else if !live && f.count() == 0 && f.query.is_empty() {
            let scope = page.scope.clone();
            Some(card::nothing("No tasks yet.", Some(i!("square-kanban")), Some(button("first-task", "New task").look(Look::Primary).glyph(i!("plus")).on_click(move |_, window, cx| newtask::open(&scope, json!({}), window, cx)).into_any_element()), &c))
        } else if page.shown.is_empty() {
            let clear = (f.count() > 0).then(|| button("clear-filters", "Clear filters").look(Look::Outline).on_click(cx.listener(|this, _, _, cx| {
                this.view.filters = this.view.filters.cleared();
                this.keep(cx)
            })).into_any_element());
            Some(card::nothing("No tasks match these filters.", None, clear, &c))
        } else {
            None
        };
        // The list the keyboard was in has nothing left to draw.
        if empty.is_some() && self.walk.focused(window) {
            let modes = self.modes.clone();
            window.defer(cx, move |window, cx| window.focus(&modes, cx));
        }
        self.rows.borrow_mut().clear();
        self.opens.borrow_mut().clear();
        let body = if !all.tasks_came() {
            waiting("/api/tasks", self.skeleton(page.wide, &c), &c, cx)
        } else if let Some(empty) = empty {
            div().w_full().px(card::inset(page.wide)).pt(px(8.)).child(empty).into_any_element()
        } else {
            match self.mode.as_str() {
                "list" => self.list(&page, window, cx),
                "table" => self.table(&page, window, cx),
                "calendar" => self.calendar(&page, window, cx),
                "timeline" => self.timeline(&page, window, cx),
                "sprints" => self.sprints(&page, window, cx),
                _ => self.kanban(&page, window, cx),
            }
        };
        let rail = (page.wide >= card::LARGE).then(|| self.rail(&all, &page, window, cx));
        let (header, tabs, toolbar, pills, bulk) = (self.header(&all, &page, cx), self.tabs(&page, cx), self.toolbar(&page, cx), self.pills(&page, cx), self.bulk(&page, cx));
        base.children(rail).child(col().flex_1().min_w_0().h_full().child(header).child(tabs).child(toolbar).children(pills).child(div().relative().w_full().flex_1().min_h_0().child(body).children(bulk)))
    }
}

/// The heading a row stands under, where it stands under one.
fn heading<'a>(rows: &'a [String], row: &str) -> Option<&'a String> {
    rows[..rows.iter().position(|r| r == row)?].iter().rfind(|r| r.starts_with(FOLD))
}

/// A task as something outside the board names it.
pub struct Known {
    pub key: String,
    /// What its board is called.
    pub board: String,
    pub task: Task,
    pub status: Option<model::Status>,
}

impl Known {
    pub fn glyph(&self) -> Glyph {
        fields::type_glyph(&self.task.kind)
    }
}

/// The task with this key, once the boards have come.
pub fn known(key: &str, cx: &App) -> Option<Known> {
    data::everything(cx)?.named().find(|(k, ..)| k == key).map(|(key, board, task, status)| Known { key, board: board.name.clone(), task: task.clone(), status: status.cloned() })
}

/// How many tasks are neither done nor archived, on every board.
pub fn open_tasks(cx: &App) -> usize {
    data::everything(cx).map_or(0, |e| e.tasks.iter().filter(|t| !t.archived && !t.done()).count())
}

/// The live tasks that a few letters could mean.
pub fn matching(needle: &str, most: usize, cx: &App) -> Vec<Known> {
    let Some(all) = data::everything(cx) else { return Vec::new() };
    let needle = needle.to_lowercase();
    all.named()
        .filter(|(key, _, task, _)| !task.archived && format!("{key} {}", task.title).to_lowercase().contains(&needle))
        .take(most)
        .map(|(key, board, task, status)| Known { key, board: board.name.clone(), task: task.clone(), status: status.cloned() })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn an_address_names_a_board_and_maybe_a_task() {
        assert_eq!(halves(Some("b?task=t".into())), (Some("b".into()), Some("t".into())));
        assert_eq!(halves(Some("b".into())), (Some("b".into()), None));
        assert_eq!(halves(None), (None, None));
    }

    #[test]
    fn a_row_is_under_the_nearest_heading_above_it() {
        let rows = ["fold|a", "a|1", "fold|b", "b|1"].map(String::from);
        assert_eq!((heading(&rows, "b|1").map(String::as_str), heading(&rows, "a|1").map(String::as_str)), (Some("fold|b"), Some("fold|a")));
        assert_eq!((heading(&rows, "fold|a"), heading(&rows, "gone")), (None, None));
        assert_eq!((task_of("group-label-a|b|1"), task_of("1")), ("1", "1"));
    }

    #[gpui_kit::test]
    fn the_arrows_go_among_the_cards_and_take_one_along(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::init(cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
            store(cx).update(cx, |s, cx| {
                let column = |n: i64, id: &str| json!({"id": id, "boardId": "b", "name": id, "order": n});
                let task = |n: i64, id: &str, column: &str| json!({"id": id, "boardId": "b", "title": id, "statusId": column, "type": "task", "priority": "medium", "order": n});
                s.pretend("/api/boards", json!({"boards": [{"id": "b", "name": "Board", "key": "B"}], "statuses": [column(0, "todo"), column(1, "empty"), column(2, "done")], "sprints": [], "views": []}), cx);
                s.pretend("/api/tasks", json!([task(0, "t1", "todo"), task(1, "t2", "todo"), task(2, "t3", "todo"), task(3, "t4", "done")]), cx);
            });
        });
        let mut made = None;
        let (_, cx) = cx.add_window_view(|window, cx| {
            let board = cx.new(|cx| Board::new(Some("b".into()), window, cx));
            made = Some(board.clone());
            gpui_kit::base::Root::new(board, window, cx)
        });
        let board = made.unwrap();
        cx.run_until_parked();
        cx.update(|window, cx| board.read(cx).walk.clone().take_focus(window, cx));
        let press = |cx: &mut gpui_kit::VisualTestContext, keys: &str| {
            cx.simulate_keystrokes(keys);
            cx.run_until_parked();
            board.read_with(cx, |b, _| (task_of(&b.walk.at()).to_string(), b.picked.len()))
        };
        let at = |id: &str, picked: usize| (id.to_string(), picked);
        assert_eq!(press(cx, "down"), at("t2", 0));
        // Past the column that has nothing in it, and back to the same height.
        assert_eq!((press(cx, "right"), press(cx, "left")), (at("t4", 0), at("t1", 0)));
        assert_eq!((press(cx, "space"), press(cx, "end")), (at("t1", 1), at("t3", 1)));
        assert_eq!(press(cx, "escape"), at("t3", 0));
        // The card takes the cursor with it.
        let carry = if cx.update(|_, cx| cx.platform_info().is_mac()) { "cmd-shift-" } else { "ctrl-shift-" };
        assert_eq!(press(cx, &format!("{carry}up {carry}right")), at("t3", 0));
        let stands = board.read_with(cx, |b, _| b.cells.borrow().iter().map(|own| own.iter().map(|r| task_of(r).to_string()).collect::<Vec<_>>().join(" ")).collect::<Vec<_>>());
        assert_eq!(stands, ["t1 t2", "t3", "t4"]);
        press(cx, "escape");
        assert!(cx.update(|window, cx| board.read(cx).modes.is_focused(window)));
    }

    #[test]
    fn every_layout_a_view_can_be_saved_in_has_a_tab() {
        assert!(model::KINDS.iter().all(|k| MODES.iter().any(|m| m.0 == *k)));
    }
}
