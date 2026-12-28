//! The changes a board itself needs, each asked for on its own: naming a thing and deciding where a
//! column's tasks go are different questions.

use super::{
    MODES,
    data::{self, Scope},
    fields::*,
    model::{self, FieldDef, SavedView, Sprint, Status, ViewState},
};
use crate::{
    i, sheet,
    store::{Tone, store},
    theme::{Colors, MONO, colors, px},
    ui::{self, Dim, Input, Look, button, col, icon, key, row},
};
use gpui_kit::{
    component::input::{InputEvent, InputState, Textarea, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::{collections::HashMap, rc::Rc};

fn field(label: impl Into<SharedString>, hint: impl Into<SharedString>, c: &Colors, control: impl IntoElement) -> Div {
    let hint: SharedString = hint.into();
    col().w_full().min_w_0().gap(px(7.)).child(div().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(label.into())).child(control).when(!hint.is_empty(), |d| d.child(div().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(hint)))
}

fn named(id: &str) -> String {
    crate::tools::capital(id)
}

type Hued = Rc<dyn Fn(Option<String>, &mut Window, &mut App)>;

/// The whole palette, and none of it. `turn` is what an arrow does, which is not always to choose.
fn swatches(value: Option<&str>, c: &Colors, done: Hued, turn: Hued) -> Stateful<Div> {
    let on = value.map_or(Some(0), |v| model::COLORS.iter().position(|name| *name == v).map(|n| n + 1));
    let none = value.is_none();
    let ring = |on: bool| if on { c.primary } else { transparent_black() };
    let nothing = done.clone();
    choices(row().id("swatches"), on, model::COLORS.len() + 1, c, move |n, window, cx| turn(n.checked_sub(1).map(|n| model::COLORS[n].into()), window, cx))
        .flex_wrap()
        .gap(px(4.))
        .child(row().id("no-colour").justify_center().size(px(32.)).rounded_full().border_1().border_color(ring(none)).bg(c.lift).cursor_pointer().text_size(px(12.)).text_color(c.muted_fg).child("\u{2014}").tooltip(ui::tip_of("No colour")).on_click(move |_, window, cx| nothing(None, window, cx)))
        .children(model::COLORS.map(|name| {
            let done = done.clone();
            row().id(name).justify_center().size(px(32.)).rounded_full().border_1().border_color(ring(value == Some(name))).cursor_pointer().hover(|s| s.bg(c.lift)).child(dot(Some(name), 14., c)).tooltip(ui::tip_of(named(name))).on_click(move |_, window, cx| done(Some(name.into()), window, cx))
        }))
}

fn categories(id: impl Into<ElementId>, on: &str, done: impl Fn(&'static str, &mut Window, &mut App) + 'static) -> ui::Segmented {
    ui::segmented(id, model::CATEGORIES.map(|(_, name)| name), model::CATEGORIES.iter().position(|(own, _)| *own == on).unwrap_or(0), move |n, window, cx| done(model::CATEGORIES[n].0, window, cx)).fill()
}

// ---- the small ones ----

type Heard = Rc<dyn Fn(String, &mut Window, &mut App)>;

enum Kind {
    Column(Option<Status>),
    DropColumn(Status),
    Sprint(Option<Sprint>),
    Complete(Sprint),
    View { state: Box<ViewState>, existing: Option<SavedView> },
    DropBoard,
}

/// One question and its answer. It stays open with what was written when the server refuses it.
struct Form {
    kind: Kind,
    board: String,
    name: Entity<InputState>,
    limit: Entity<InputState>,
    goal: Entity<TextareaState>,
    color: Option<String>,
    category: &'static str,
    days: [Option<i64>; 2],
    /// Where tasks go, or the layout a view is saved in.
    choice: String,
    fresh: bool,
    busy: bool,
    error: Option<String>,
    sheet: u64,
    heard: Heard,
    /// What the key that does it has the keyboard with: where there is nothing to write, it opens on that.
    go: FocusHandle,
}

fn ask(kind: Kind, scope: &Scope, heard: Heard, window: &mut Window, cx: &mut App) {
    let (name, hint) = match &kind {
        Kind::Column(s) => (s.as_ref().map(|s| s.name.clone()), "e.g. In review"),
        Kind::Sprint(s) => (s.as_ref().map(|s| s.name.clone()), "Sprint 1"),
        Kind::View { existing, .. } => (existing.as_ref().map(|v| v.name.clone()), "e.g. My open bugs"),
        _ => (None, ""),
    };
    let choice = match &kind {
        Kind::DropColumn(s) => scope.statuses.iter().find(|o| o.id != s.id).map(|s| s.id.clone()).unwrap_or_default(),
        Kind::View { state, .. } => state.kind.clone(),
        _ => "next".into(),
    };
    let (color, category, limit) = match &kind {
        Kind::Column(Some(s)) => (s.color.clone(), model::CATEGORIES.iter().find(|(id, _)| *id == s.category).map_or("in_progress", |k| k.0), s.wip_limit.map_or(String::new(), |n| n.to_string())),
        _ => (None, "in_progress", String::new()),
    };
    let (goal, days) = match &kind {
        Kind::Sprint(Some(s)) => (s.goal.clone().unwrap_or_default(), [s.start_at, s.end_at]),
        _ => (String::new(), [None, None]),
    };
    let writes = matches!(kind, Kind::Column(_) | Kind::Sprint(_) | Kind::View { .. });
    let fresh = matches!(&kind, Kind::View { existing: None, .. });
    let view = cx.new(|cx| {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let name = cx.new(|cx| InputState::new(window, cx).placeholder(hint).default_value(name.unwrap_or_default()));
        let limit = cx.new(|cx| InputState::new(window, cx).placeholder("Optional").default_value(limit));
        for input in [&name, &limit] {
            cx.subscribe_in(input, window, |this: &mut Form, _, event: &InputEvent, window, cx| if let InputEvent::PressEnter { .. } = event { this.submit(window, cx) } else { cx.notify() }).detach();
        }
        let goal = cx.new(|cx| TextareaState::new(window, cx).auto_grow(2, 6).placeholder("What done looks like").default_value(goal));
        Form { kind, board: scope.board.id.clone(), name, limit, goal, color, category, days, choice, fresh, busy: false, error: None, sheet: 0, heard, go: cx.focus_handle() }
    });
    let own = view.downgrade();
    let id = sheet::open(448., view.clone().into(), move |window, cx| if let Some(form) = own.upgrade() { sheet::close(form.read(cx).sheet, window, cx) }, window, cx);
    view.update(cx, |f, cx| {
        f.sheet = id;
        if writes {
            let name = f.name.clone();
            window.defer(cx, move |window, cx| name.update(cx, |i, cx| i.focus(window, cx)));
        } else if !ui::finger(window) {
            let go = f.go.clone();
            window.defer(cx, move |window, cx| window.focus(&go, cx));
        }
    });
}

fn unheard() -> Heard {
    Rc::new(|_, _, _| {})
}

/// Add a column, or change one.
pub fn column(scope: &Rc<Scope>, status: Option<Status>, window: &mut Window, cx: &mut App) {
    ask(Kind::Column(status), scope, unheard(), window, cx)
}
pub fn drop_column(scope: &Rc<Scope>, status: Status, window: &mut Window, cx: &mut App) {
    ask(Kind::DropColumn(status), scope, unheard(), window, cx)
}
pub fn sprint(scope: &Rc<Scope>, sprint: Option<Sprint>, window: &mut Window, cx: &mut App) {
    ask(Kind::Sprint(sprint), scope, unheard(), window, cx)
}
pub fn complete_sprint(scope: &Rc<Scope>, sprint: Sprint, window: &mut Window, cx: &mut App) {
    ask(Kind::Complete(sprint), scope, unheard(), window, cx)
}
pub fn save_view(scope: &Rc<Scope>, state: ViewState, existing: Option<SavedView>, saved: impl Fn(String, &mut Window, &mut App) + 'static, window: &mut Window, cx: &mut App) {
    ask(Kind::View { state: Box::new(state), existing }, scope, Rc::new(saved), window, cx)
}
pub fn drop_board(scope: &Rc<Scope>, gone: impl Fn(&mut Window, &mut App) + 'static, window: &mut Window, cx: &mut App) {
    ask(Kind::DropBoard, scope, Rc::new(move |_, window, cx| gone(window, cx)), window, cx)
}

impl Form {
    fn written(&self, cx: &App) -> String {
        self.name.read(cx).value().trim().to_string()
    }
    fn needs_name(&self) -> bool {
        matches!(self.kind, Kind::Column(_) | Kind::Sprint(_) | Kind::View { .. })
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let name = self.written(cx);
        if self.busy || (self.needs_name() && name.is_empty()) {
            return;
        }
        let board = &self.board;
        let (method, path, body) = match &self.kind {
            Kind::Column(status) => {
                let limit = self.limit.read(cx).value().trim().parse::<i64>().ok().filter(|n| *n > 0);
                let body = json!({"name": name, "color": self.color, "category": self.category, "wipLimit": limit});
                match status {
                    Some(s) => ("PATCH", format!("/api/statuses/{}", s.id), Some(body)),
                    None => ("POST", format!("/api/boards/{board}/statuses"), Some(body)),
                }
            }
            Kind::DropColumn(s) => ("DELETE", format!("/api/statuses/{}{}", s.id, if self.choice.is_empty() { String::new() } else { format!("?moveTo={}", crate::net::encode(&self.choice)) }), None),
            Kind::Sprint(sprint) => {
                let goal = self.goal.read(cx).value().trim().to_string();
                let body = json!({"name": name, "goal": if goal.is_empty() { Value::Null } else { json!(goal) }, "startAt": self.days[0], "endAt": self.days[1]});
                match sprint {
                    Some(s) => ("PATCH", format!("/api/sprints/{}", s.id), Some(body)),
                    None => ("POST", format!("/api/boards/{board}/sprints"), Some(body)),
                }
            }
            Kind::Complete(s) => ("POST", format!("/api/sprints/{}/complete", s.id), Some(json!({"moveTo": self.choice}))),
            Kind::View { state, existing } => {
                let body = json!({"name": name, "kind": self.choice, "config": state.config()});
                match existing.as_ref().filter(|_| !self.fresh) {
                    Some(v) => ("PATCH", format!("/api/views/{}", v.id), Some(body)),
                    None => ("POST", format!("/api/boards/{board}/views"), Some(body)),
                }
            }
            Kind::DropBoard => ("DELETE", format!("/api/boards/{board}"), None),
        };
        (self.busy, self.error) = (true, None);
        let call = data::ask(method, path, body, cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                match answer {
                    Ok(row) => {
                        match &this.kind {
                            Kind::View { .. } => data::say(Tone::Success, &format!("View \u{201c}{name}\u{201d} saved"), cx),
                            Kind::Complete(_) => {
                                let moved = row["moved"].as_i64().unwrap_or(0);
                                data::say(Tone::Success, &if moved > 0 { format!("Sprint completed \u{b7} {moved} moved to {}", row["next"]["name"].as_str().unwrap_or("the backlog")) } else { "Sprint completed".into() }, cx)
                            }
                            _ => {}
                        }
                        let (id, heard, made) = (this.sheet, this.heard.clone(), row["id"].as_str().unwrap_or_default().to_string());
                        window.defer(cx, move |window, cx| {
                            sheet::close(id, window, cx);
                            heard(made, window, cx)
                        });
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

impl Render for Form {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let Some(scope) = data::everything(cx).map(|e| e.scope(&self.board)) else { return div() };
        let this = cx.entity().downgrade();
        let turn = |f: Rc<dyn Fn(&mut Self, String)>| -> Done<String> {
            let this = this.clone();
            Rc::new(move |v, _, cx| drop(this.update(cx, |form, cx| {
                f(form, v);
                cx.notify();
            })))
        };
        let body = col().w_full().px(px(if ui::narrow() { 16. } else { 24. })).py(px(18.)).gap(px(16.)).text_size(px(13.5)).line_height(px(20.));
        let tell = |words: String| quiet(words, &c);
        let name = |hint: &'static str| field("Name", hint, &c, Input::new(&self.name));
        let (title, detail, body, verb, danger, trouble) = match &self.kind {
            Kind::Column(status) => {
                let (color, own) = (this.clone(), this.clone());
                (
                    if status.is_some() { "Edit column" } else { "New column" }.to_string(),
                    if status.is_some() { "A Done column completes the tasks that enter it." } else { "A column is a status a task can be in. It is added at the end." },
                    body.child(name(""))
                        .child(field("Category", "", &c, categories("category", self.category, move |v, _, cx| drop(own.update(cx, |f, cx| {
                            f.category = v;
                            cx.notify();
                        })))))
                        .child(field("WIP limit", "Shown on the column, never enforced.", &c, div().w(px(120.)).child(Input::new(&self.limit))))
                        .child(field("Colour", "", &c, {
                            let wear: Hued = Rc::new(move |v, _, cx| drop(color.update(cx, |f, cx| {
                                f.color = v;
                                cx.notify();
                            })));
                            swatches(self.color.as_deref(), &c, wear.clone(), wear)
                        })),
                    if status.is_some() { "Save" } else { "Add column" },
                    false,
                    if status.is_some() { "Couldn't save the column" } else { "Couldn't add the column" },
                )
            }
            Kind::DropColumn(status) => {
                let n = scope.tasks.iter().filter(|t| t.status_id == status.id).count();
                let others: Vec<(String, String)> = scope.statuses.iter().filter(|s| s.id != status.id).map(|s| (s.id.clone(), s.name.clone())).collect();
                let now = others.iter().find(|o| o.0 == self.choice).map_or("Choose a column".into(), |o| o.1.clone());
                let says = if n == 0 { "The column is empty, so nothing moves.".into() } else { format!("{} will move to another column \u{2014} nothing is deleted.", ui::plural(n, "task")) };
                (format!("Delete \u{201c}{}\u{201d}?", status.name), "", body.child(tell(says)).when(n > 0 && !others.is_empty(), |d| d.child(field("Move its tasks to", "", &c, press("move-to", Shape::Select, "Move its tasks to", choose(others, self.choice.clone(), turn(Rc::new(|f, v| f.choice = v)))).child(now)))), "Delete column", true, "Couldn't delete the column")
            }
            Kind::Sprint(sprint) => {
                let day = |n: usize, id: &'static str, label: &'static str| {
                    let this = this.clone();
                    field(label, "", &c, press(id, Shape::Select, label, date_menu(self.days[n], Rc::new(move |at, _, cx| drop(this.update(cx, |f, cx| {
                        f.days[n] = at;
                        cx.notify();
                    }))))).child(icon(i!("calendar"), 14., c.muted_fg)).child(self.days[n].map_or_else(|| quiet("Pick a day", &c), |at| div().child(model::plain_day(model::day_of(at))))))
                };
                (if sprint.is_some() { "Edit sprint" } else { "New sprint" }.into(), "A dated window of work. Start it when the team commits; complete it to roll open work forward.", body.child(name("")).child(field("Goal", "", &c, Textarea::new(&self.goal))).child(div().flex().w_full().gap(px(16.)).child(day(0, "sprint-start", "Start")).child(day(1, "sprint-end", "End"))), if sprint.is_some() { "Save" } else { "Create sprint" }, false, if sprint.is_some() { "Couldn't save the sprint" } else { "Couldn't create the sprint" })
            }
            Kind::Complete(sprint) => {
                let own: Vec<_> = scope.tasks.iter().filter(|t| t.sprint_id.as_ref() == Some(&sprint.id) && !t.archived).collect();
                let done = own.iter().filter(|t| scope.status(&t.status_id).is_some_and(|s| s.category == "done")).count();
                let open = own.len() - done;
                let verb = |n: usize| if n == 1 { "task is" } else { "tasks are" };
                let says = format!("{done} {} done and stay on the record. {}", verb(done), if open > 0 { format!("{open} {} still open \u{2014} choose where they go.", verb(open)) } else { "Nothing is left open.".into() });
                let ways = [("next", "Move to the next sprint (created if there is none)"), ("backlog", "Return to the backlog")].map(|(id, words)| {
                    let on = self.choice == id;
                    row().id(id).role(Role::RadioButton).items_start().gap(px(10.)).cursor_pointer().child(row().justify_center().mt(px(2.)).flex_shrink_0().size(px(16.)).rounded_full().border_1().border_color(if on { c.primary } else { c.foreground.opacity(0.22) }).when(on, |d| d.child(div().size(px(8.)).rounded_full().bg(c.primary)))).child(words).on_click(cx.listener(move |f, _, _, cx| {
                        f.choice = id.into();
                        cx.notify();
                    }))
                });
                (format!("Complete \u{201c}{}\u{201d}?", sprint.name), "", body.child(tell(says)).when(open > 0, |d| {
                    let (on, this) = ((self.choice == "backlog") as usize, this.clone());
                    d.child(choices(col().id("ways"), Some(on), 2, &c, move |n, _, cx| drop(this.update(cx, |f, cx| {
                        f.choice = ["next", "backlog"][n].into();
                        cx.notify();
                    }))).gap(px(12.)).children(ways))
                }), "Complete sprint", false, "Couldn't complete the sprint")
            }
            Kind::View { existing, .. } => {
                let tiles = MODES.iter().filter(|m| m.0 != "sprints").map(|(id, label, glyph)| {
                    let on = self.choice == *id;
                    let tone = if on { c.foreground } else { c.muted_fg };
                    col().id(*id).role(Role::RadioButton).items_center().justify_center().flex_1().min_w(px(96.)).h(px(72.)).gap(px(6.)).rounded(px(13.)).border_1().border_color(if on { c.primary.opacity(0.5) } else { c.border }).when(on, |d| d.bg(c.primary.opacity(0.07))).cursor_pointer().hover(|s| s.bg(c.hover)).text_color(tone).font_weight(FontWeight::MEDIUM).child(icon(glyph, 20., tone)).child(*label).on_click(cx.listener(move |f, _, _, cx| {
                        f.choice = id.to_string();
                        cx.notify();
                    }))
                });
                let fresh = self.fresh;
                let kinds: Vec<&'static str> = MODES.iter().map(|m| m.0).filter(|id| *id != "sprints").collect();
                let (on, len, own) = (kinds.iter().position(|id| *id == self.choice), kinds.len(), this.clone());
                let tiles = choices(row().id("tiles"), on, len, &c, move |n, _, cx| drop(own.update(cx, |f, cx| {
                    f.choice = kinds[n].into();
                    cx.notify();
                }))).flex_wrap().gap(px(8.)).children(tiles);
                (
                    if existing.is_some() && !fresh { "Update view" } else { "Save view" }.into(),
                    "The current layout, filters, grouping and sort, under a name in the Views menu.",
                    body.child(name("")).child(field("Layout", "", &c, tiles)).when_some(existing.as_ref(), |d, v| {
                        d.child(stop(row().id("as-new"), &c).role(Role::CheckBox).rounded(px(8.)).gap(px(8.)).cursor_pointer().child(tick(fresh, &c)).child(format!("Save as a new view instead of updating \u{201c}{}\u{201d}", v.name)).on_click(cx.listener(move |f, _, _, cx| {
                            f.fresh = !fresh;
                            cx.notify();
                        })))
                    }),
                    "Save",
                    false,
                    "Couldn't save the view",
                )
            }
            Kind::DropBoard => {
                let n = scope.tasks.len();
                let says = if n == 0 { "The board is empty. Its columns, sprints and views are deleted with it.".into() } else { format!("Its columns, sprints, views and all {} on it are deleted. This cannot be undone.", ui::plural(n, "task")) };
                (format!("Delete \u{201c}{}\u{201d}?", scope.board.name), "", body.child(tell(says)), "Delete board", true, "Couldn't delete the board")
            }
        };
        let body = body.when_some(self.error.clone(), |d, e| d.child(ui::notice(i!("circle-alert"), c.destructive, trouble, e, &c)));
        let id = self.sheet;
        let short = self.needs_name() && self.written(cx).is_empty();
        let foot = row().gap(px(8.)).child(button("form-cancel", "Cancel").look(Look::Outline).dim(Dim::Md).on_click(move |_, window, cx| sheet::close(id, window, cx))).child(button("form-go", verb).track_focus(&self.go.clone().tab_stop(!short && !self.busy)).look(if danger { Look::Danger } else { Look::Primary }).dim(Dim::Md).busy(self.busy).disabled(short).on_click(cx.listener(|this, _, window, cx| this.submit(window, cx))));
        sheet::frame("form-body", false, sheet::title(title, detail, &c), body, Some(foot.into_any_element()), &c, window)
    }
}

// ---- a board ----

struct FieldRow {
    def: FieldDef,
    name: Entity<InputState>,
    options: Entity<InputState>,
}

/// A board's name, key and colour, and beside them its shape: its columns, which are kept as they are
/// changed, and its own fields, which are kept with it.
struct BoardForm {
    id: Option<String>,
    name: Entity<InputState>,
    key: Entity<InputState>,
    /// The key as it was last written here. Another one is the reader's own.
    guessed: Option<String>,
    color: Option<String>,
    about: Entity<TextareaState>,
    project: String,
    fields: Vec<FieldRow>,
    columns: HashMap<String, (Entity<InputState>, Entity<InputState>)>,
    fresh: Entity<InputState>,
    busy: bool,
    error: Option<String>,
    sheet: u64,
}

pub fn board(scope: Option<&Rc<Scope>>, window: &mut Window, cx: &mut App) {
    let row = scope.map(|s| s.board.clone()).unwrap_or_default();
    let id = scope.map(|s| s.board.id.clone());
    let view = cx.new(|cx| {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let mut line = |hint: &'static str, value: String, cx: &mut Context<BoardForm>| cx.new(|cx| InputState::new(window, cx).placeholder(hint).default_value(value));
        let (name, key, fresh) = (line("e.g. Web platform", row.name.clone(), cx), line("WEB", row.key.clone(), cx), line("New column name\u{2026}", String::new(), cx));
        cx.subscribe_in(&name, window, |this: &mut BoardForm, input, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } => this.save(window, cx),
            InputEvent::Change if this.guessed.is_some() => {
                let guess = model::guess_key(&input.read(cx).value());
                this.guessed = Some(guess.clone());
                this.key.update(cx, |k, cx| k.set_value(guess, window, cx));
                cx.notify();
            }
            _ => cx.notify(),
        })
        .detach();
        cx.subscribe_in(&key, window, |this: &mut BoardForm, input, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } => this.save(window, cx),
            InputEvent::Change => {
                let said = input.read(cx).value().to_string();
                let plain: String = said.to_uppercase().chars().filter(char::is_ascii_alphanumeric).take(6).collect();
                if this.guessed.as_ref().is_some_and(|g| *g != plain) {
                    this.guessed = None;
                }
                // A word that is being composed is the keyboard's; the change that ends it asks again.
                if plain != said && !input.read(cx).is_composing() {
                    input.update(cx, |k, cx| k.set_value(plain, window, cx));
                }
                cx.notify();
            }
            _ => {}
        })
        .detach();
        cx.subscribe_in(&fresh, window, |this: &mut BoardForm, _, event: &InputEvent, window, cx| if let InputEvent::PressEnter { .. } = event { this.add_column(window, cx) } else { cx.notify() }).detach();
        let about = cx.new(|cx| TextareaState::new(window, cx).auto_grow(2, 6).placeholder("What this board is for").default_value(row.description.clone().unwrap_or_default()));
        let fields = row.custom_fields.iter().map(|f| BoardForm::field_row(f.clone(), window, cx)).collect();
        BoardForm { guessed: id.is_none().then(String::new), id, name, key, color: row.color.clone(), about, project: row.project_id.clone().unwrap_or_default(), fields, columns: HashMap::new(), fresh, busy: false, error: None, sheet: 0 }
    });
    let own = view.downgrade();
    let id = sheet::open(672., view.clone().into(), move |window, cx| if let Some(form) = own.upgrade() { sheet::close(form.read(cx).sheet, window, cx) }, window, cx);
    view.update(cx, |f, cx| {
        f.sheet = id;
        let name = f.name.clone();
        window.defer(cx, move |window, cx| name.update(cx, |i, cx| i.focus(window, cx)));
    });
}

impl BoardForm {
    fn field_row(def: FieldDef, window: &mut Window, cx: &mut Context<Self>) -> FieldRow {
        let name = cx.new(|cx| InputState::new(window, cx).placeholder("Field name").default_value(def.name.clone()));
        let options = cx.new(|cx| InputState::new(window, cx).placeholder("Options, comma-separated").default_value(def.options.join(", ")));
        cx.subscribe(&name, |_, _, _: &InputEvent, cx| cx.notify()).detach();
        FieldRow { def, name, options }
    }

    fn scope(&self, cx: &App) -> Option<Rc<Scope>> {
        Some(data::everything(cx)?.scope(self.id.as_ref()?))
    }

    fn add_column(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let name = self.fresh.read(cx).value().trim().to_string();
        if let (Some(id), false) = (&self.id, name.is_empty()) {
            data::send("POST", format!("/api/boards/{id}/statuses"), Some(json!({"name": name, "category": "in_progress"})), "Couldn't add the column", cx);
            self.fresh.update(cx, |i, cx| i.set_value("", window, cx));
        }
    }

    fn unnamed(&self, cx: &App) -> bool {
        self.name.read(cx).value().trim().is_empty() || self.fields.iter().any(|f| f.name.read(cx).value().trim().is_empty())
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy || self.unnamed(cx) {
            return;
        }
        let or_null = |text: String| if text.is_empty() { Value::Null } else { json!(text) };
        let mut body = json!({"name": self.name.read(cx).value().trim(), "color": self.color, "description": or_null(self.about.read(cx).value().trim().to_string()), "projectId": or_null(self.project.clone())});
        let key = self.key.read(cx).value().trim().to_string();
        if !key.is_empty() {
            body["key"] = json!(key);
        }
        let (method, path) = match &self.id {
            Some(id) => {
                body["customFields"] = self
                    .fields
                    .iter()
                    .map(|f| {
                        let mut row = json!({"id": f.def.id, "name": f.name.read(cx).value().trim(), "type": f.def.kind});
                        if f.def.kind == "select" {
                            row["options"] = f.options.read(cx).value().split(',').map(str::trim).filter(|o| !o.is_empty()).map(|o| json!(o)).collect();
                        }
                        row
                    })
                    .collect();
                ("PATCH", format!("/api/boards/{id}"))
            }
            None => ("POST", "/api/boards".into()),
        };
        (self.busy, self.error) = (true, None);
        let fresh = self.id.is_none();
        let call = data::ask(method, path, Some(body), cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                match answer {
                    Ok(row) => {
                        let (id, made) = (this.sheet, row["id"].as_str().filter(|_| fresh).map(str::to_string));
                        window.defer(cx, move |window, cx| {
                            sheet::close(id, window, cx);
                            if let Some(made) = made {
                                crate::dock::navigate(crate::route::Route::Board(Some(made)), false, window, cx);
                            }
                        });
                    }
                    Err(error) => this.error = Some(error.to_string()),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn columns(&mut self, scope: &Rc<Scope>, wide: bool, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let last = scope.statuses.len() - 1;
        let mut lines: Vec<AnyElement> = Vec::new();
        for (n, s) in scope.statuses.iter().enumerate() {
            let (name, limit) = self
                .columns
                .entry(s.id.clone())
                .or_insert_with(|| {
                    let name = cx.new(|cx| InputState::new(window, cx).placeholder("Column name").default_value(s.name.clone()));
                    let limit = cx.new(|cx| InputState::new(window, cx).placeholder("WIP").default_value(s.wip_limit.map_or(String::new(), |n| n.to_string())));
                    let own = s.id.clone();
                    let keep = move |this: &Self, patch: fn(&Status, &str) -> Option<Value>, words: &str, cx: &mut Context<Self>| {
                        let status = this.scope(cx).and_then(|s| s.status(&own).cloned());
                        if let Some(patch) = status.and_then(|s| patch(&s, words)) {
                            data::send("PATCH", format!("/api/statuses/{own}"), Some(patch), "Couldn't update the column", cx);
                        }
                    };
                    let keep_name = keep.clone();
                    cx.subscribe(&name, move |this, input, event: &InputEvent, cx| {
                        if matches!(event, InputEvent::Blur | InputEvent::PressEnter { .. }) {
                            let words = input.read(cx).value().trim().to_string();
                            keep_name(this, |s, w| (!w.is_empty() && *w != s.name).then(|| json!({"name": w})), &words, cx);
                        }
                    })
                    .detach();
                    cx.subscribe(&limit, move |this, input, event: &InputEvent, cx| {
                        if matches!(event, InputEvent::Blur | InputEvent::PressEnter { .. }) {
                            let words = input.read(cx).value().trim().to_string();
                            keep(this, |s, w| {
                                let limit = w.parse::<i64>().ok().filter(|n| *n > 0);
                                (limit != s.wip_limit).then(|| json!({"wipLimit": limit}))
                            }, &words, cx);
                        }
                    })
                    .detach();
                    (name, limit)
                })
                .clone();
            let patch = |key: &'static str| {
                let id = s.id.clone();
                move |value: Value, cx: &mut App| {
                    let mut patch = json!({});
                    patch[key] = value;
                    data::send("PATCH", format!("/api/statuses/{id}"), Some(patch), "Couldn't update the column", cx)
                }
            };
            let (category, color) = (patch("category"), patch("color"));
            let kind = categories(SharedString::from(format!("kind-{}", s.id)), &s.category, move |v, _, cx| category(json!(v), cx));
            let held = s.color.clone();
            let swatch = press(SharedString::from(format!("colour-{}", s.id)), Shape::Bare, "Colour", {
                let color = Rc::new(color);
                Rc::new(move |at, window, cx| {
                    let (held, color) = (held.clone(), color.clone());
                    let view = cx.new(|cx| Palette::new(held, Rc::new(move |v, _, cx| color(json!(v), cx)), window, cx));
                    crate::float::hang(at, crate::float::From::TopLeft, 210., view.into(), window, cx)
                })
            })
            .child(dot(s.color.as_deref(), 14., c));
            let (up, down, gone) = (s.id.clone(), s.id.clone(), s.clone());
            let (a, b, d) = (scope.clone(), scope.clone(), scope.clone());
            let keys = row()
                .flex_shrink_0()
                .child(key(SharedString::from(format!("up-{}", s.id)), i!("chevron-up"), "Move up").disabled(n == 0).on_click(move |_, _, cx| data::shift_column(&a, &up, -1, cx)))
                .child(key(SharedString::from(format!("down-{}", s.id)), i!("chevron-down"), "Move down").disabled(n == last).on_click(move |_, _, cx| data::shift_column(&b, &down, 1, cx)))
                .child(key(SharedString::from(format!("gone-{}", s.id)), i!("trash"), "Delete column").disabled(last == 0).on_click(move |_, window, cx| drop_column(&d, gone.clone(), window, cx)));
            let small = div().w(px(72.)).flex_shrink_0().child(Input::new(&limit));
            lines.push(if wide {
                row().w_full().p(px(4.)).gap(px(8.)).child(div().flex_1().min_w_0().child(Input::new(&name))).child(div().w(px(250.)).flex_shrink_0().child(kind)).child(small).child(swatch).child(keys).into_any_element()
            } else {
                col().w_full().p(px(4.)).gap(px(6.)).child(row().gap(px(8.)).child(div().flex_1().min_w_0().child(Input::new(&name))).child(keys)).child(row().gap(px(8.)).child(div().flex_1().min_w_0().child(kind)).child(small).child(swatch)).into_any_element()
            });
        }
        let blank = self.fresh.read(cx).value().trim().is_empty();
        lines.push(row().w_full().p(px(4.)).gap(px(8.)).child(div().flex_1().min_w_0().child(Input::new(&self.fresh))).child(button("add-column-row", "Add").look(Look::Outline).dim(Dim::Md).glyph(i!("plus")).disabled(blank).on_click(cx.listener(|this, _, window, cx| this.add_column(window, cx)))).into_any_element());
        group("Columns", scope.statuses.len(), "Column changes save as you make them. A task entering a Done column is completed; a WIP limit is shown, never enforced.", lines, c)
    }

    fn own_fields(&self, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let mut lines: Vec<AnyElement> = self
            .fields
            .iter()
            .enumerate()
            .map(|(n, f)| {
                let this = cx.entity().downgrade();
                let kinds = model::FIELD_TYPES.iter().map(|(id, name)| (id.to_string(), name.to_string())).collect();
                let kind = press(("field-kind", n), Shape::Select, "Field type", choose(kinds, f.def.kind.clone(), Rc::new(move |v, _, cx| drop(this.update(cx, |b, cx| {
                    b.fields[n].def.kind = v;
                    cx.notify();
                }))))).child(model::called(&model::FIELD_TYPES, &f.def.kind));
                let gone = key(("field-gone", n), i!("trash"), "Remove field").on_click(cx.listener(move |this, _, _, cx| {
                    this.fields.remove(n);
                    cx.notify();
                }));
                col().w_full().p(px(4.)).gap(px(6.)).child(row().gap(px(8.)).child(div().flex_1().min_w_0().child(Input::new(&f.name))).child(gone)).child(row().gap(px(8.)).child(div().w(px(128.)).flex_shrink_0().child(kind)).child(div().flex_1().min_w_0().when(f.def.kind == "select", |d| d.child(Input::new(&f.options))))).into_any_element()
            })
            .collect();
        lines.push(row().p(px(4.)).child(button("add-field", "Add field").look(Look::Outline).glyph(i!("plus")).on_click(cx.listener(|this, _, window, cx| {
            let def = FieldDef { id: crate::platform::new_id(), kind: "text".into(), ..Default::default() };
            this.fields.push(Self::field_row(def, window, cx));
            cx.notify();
        }))).into_any_element());
        group("Fields", self.fields.len(), "Extra properties every task on this board can carry. Saved with the board.", lines, c)
    }
}

/// The colours, out of one swatch.
struct Palette {
    held: Option<String>,
    done: Hued,
    focus: FocusHandle,
}

impl Palette {
    fn new(held: Option<String>, done: Hued, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle().tab_stop(true);
        let own = focus.clone();
        window.defer(cx, move |window, cx| window.focus(&own, cx));
        Self { held, done, focus }
    }
}

impl Render for Palette {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let (done, this) = (self.done.clone(), cx.entity());
        let done: Hued = Rc::new(move |v, window, cx| {
            crate::float::close(window, cx);
            done(v, window, cx)
        });
        // An arrow only shows it. Enter wears it, as a press does.
        let turn: Hued = Rc::new(move |v, _, cx| this.update(cx, |p, cx| {
            p.held = v;
            cx.notify();
        }));
        let (held, take) = (self.held.clone(), done.clone());
        div().w_full().p(px(8.)).child(swatches(self.held.as_deref(), &c, done, turn).track_focus(&self.focus).on_key_down(move |event, window, cx| {
            if presses(event) {
                cx.stop_propagation();
                if !event.is_held {
                    take(held.clone(), window, cx);
                }
            }
        }))
    }
}

fn group(name: &'static str, number: usize, hint: &'static str, lines: Vec<AnyElement>, c: &Colors) -> AnyElement {
    col()
        .w_full()
        .gap(px(10.))
        .child(col().px(px(4.)).gap(px(3.)).child(row().gap(px(8.)).child(div().text_size(px(15.)).font_weight(FontWeight::MEDIUM).child(name)).child(count(number.to_string(), c))).child(div().text_size(px(13.)).line_height(px(19.)).text_color(c.muted_fg).child(hint)))
        .child(col().w_full().p(px(8.)).gap(px(2.)).rounded(px(16.)).bg(c.well).children(lines))
        .into_any_element()
}

impl Render for BoardForm {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let edit = self.id.is_some();
        let small = ui::narrow();
        let scope = self.scope(cx);
        let shared = store(cx);
        let projects: Vec<(String, String)> = [(String::new(), "No project".to_string())].into_iter().chain(shared.read(cx).projects.iter().map(|p| (p.id.clone(), p.name.clone()))).collect();
        let project = projects.iter().find(|p| p.0 == self.project).map_or("No project".into(), |p| p.1.clone());
        let said = self.key.read(cx).value().to_string();
        let said = if said.is_empty() { "KEY".into() } else { said };
        let (this, color) = (cx.entity().downgrade(), cx.entity().downgrade());
        let pick = press("board-project", Shape::Select, "Project", choose(projects, self.project.clone(), Rc::new(move |v, _, cx| drop(this.update(cx, |b, cx| {
            b.project = v;
            cx.notify();
        }))))).child(project);
        let columns = scope.map(|s| self.columns(&s, !small, &c, window, cx));
        let fields = edit.then(|| self.own_fields(&c, cx));
        let body = col()
            .w_full()
            .px(px(if small { 16. } else { 24. }))
            .py(px(18.))
            .gap(px(28.))
            .child(
                col()
                    .w_full()
                    .gap(px(16.))
                    .when(edit, |d| d.child(div().px(px(4.)).text_size(px(15.)).font_weight(FontWeight::MEDIUM).child("Details")))
                    .child(div().flex().w_full().gap(px(16.)).when(small, |d| d.flex_col()).child(field("Name", "", &c, Input::new(&self.name))).child(field("Key", format!("Tasks are {said}-1, {said}-2\u{2026} Changing the key renames them all."), &c, Input::new(&self.key).font_family(MONO))))
                    .child(field("Colour", "", &c, {
                        let wear: Hued = Rc::new(move |v, _, cx| drop(color.update(cx, |b, cx| {
                            b.color = v;
                            cx.notify();
                        })));
                        swatches(self.color.as_deref(), &c, wear.clone(), wear)
                    }))
                    .child(field("Description", "", &c, Textarea::new(&self.about)))
                    .child(field("Project", "", &c, pick)),
            )
            .children(columns)
            .children(fields)
            .when_some(self.error.clone(), |d, e| d.child(ui::notice(i!("circle-alert"), c.destructive, if edit { "Couldn't save the board" } else { "Couldn't create the board" }, e, &c)));
        let id = self.sheet;
        let foot = row().gap(px(8.)).child(button("board-cancel", "Cancel").look(Look::Outline).dim(Dim::Md).on_click(move |_, window, cx| sheet::close(id, window, cx))).child(button("board-save", if edit { "Save" } else { "Create board" }).look(Look::Primary).dim(Dim::Md).busy(self.busy).disabled(self.unnamed(cx)).on_click(cx.listener(|this, _, window, cx| this.save(window, cx))));
        let title = if edit { sheet::title("Board settings", "Name, key, columns and custom fields.", &c) } else { sheet::title("New board", "A board is its own workspace, with its own key, columns, sprints and views.", &c) };
        sheet::frame("board-body", false, title, body, Some(foot.into_any_element()), &c, window)
    }
}
