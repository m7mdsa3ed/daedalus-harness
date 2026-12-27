//! What every view draws a task with, and the pickers that change it. One place for what a priority
//! looks like and how a status is chosen.

use super::{
    data::{self, Scope},
    model::{self, Day, Status, Task},
};
use crate::{
    float::{self, From, Item, Menu},
    i,
    theme::{Colors, MONO, colors, oklch, px},
    ui::{self, Dim, Glyph, Input, Look, button, col, icon, key, row},
};
use chrono::{Datelike as _, Months};
use gpui_kit::{
    component::input::{self, InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::rc::Rc;

pub type Open = Rc<dyn Fn(Bounds<Pixels>, &mut Window, &mut App)>;
pub type Done<T> = Rc<dyn Fn(T, &mut Window, &mut App)>;

// ---- what things look like ----

/// The palette a column or a board can wear: its dot, and the words on its tint.
fn hues(name: &str) -> Option<[(f32, f32, f32); 3]> {
    Some(match name {
        "slate" => [(0.704, 0.04, 256.8), (0.372, 0.044, 257.3), (0.869, 0.022, 252.9)],
        "blue" => [(0.623, 0.214, 259.8), (0.488, 0.243, 264.4), (0.809, 0.105, 251.8)],
        "violet" => [(0.606, 0.25, 292.7), (0.491, 0.27, 292.6), (0.811, 0.111, 293.6)],
        "emerald" => [(0.696, 0.17, 162.5), (0.508, 0.118, 165.6), (0.845, 0.143, 165.)],
        "amber" => [(0.769, 0.188, 70.1), (0.555, 0.163, 49.), (0.879, 0.169, 91.6)],
        "rose" => [(0.645, 0.246, 16.4), (0.514, 0.222, 16.9), (0.81, 0.117, 11.6)],
        "cyan" => [(0.715, 0.143, 215.2), (0.52, 0.105, 223.1), (0.865, 0.127, 207.1)],
        "orange" => [(0.705, 0.213, 47.6), (0.553, 0.195, 38.4), (0.837, 0.128, 66.3)],
        _ => return None,
    })
}

pub fn dot_color(name: Option<&str>, c: &Colors) -> Hsla {
    name.and_then(hues).map_or(c.muted_fg.opacity(0.4), |[(l, ch, h), ..]| oklch(l, ch, h))
}

/// The ground and the words of something in a column's colour.
pub fn tint(name: Option<&str>, c: &Colors) -> (Hsla, Hsla) {
    name.and_then(hues).map_or((c.lift, c.muted_fg), |[(l, ch, h), light, dark]| {
        let words = if c.dark { dark } else { light };
        (oklch(l, ch, h).opacity(0.14), oklch(words.0, words.1, words.2))
    })
}

pub fn dot(color: Option<&str>, size: f32, c: &Colors) -> Div {
    div().flex_shrink_0().size(px(size)).rounded_full().bg(dot_color(color, c))
}

pub fn type_glyph(kind: &str) -> Glyph {
    match kind {
        "bug" => i!("bug"),
        "story" => i!("book-open"),
        "epic" => i!("layers"),
        _ => i!("square-check"),
    }
}

pub fn type_icon(kind: &str, c: &Colors) -> Svg {
    icon(type_glyph(kind), 14., match kind {
        "bug" => c.destructive,
        "story" => c.success,
        "epic" => c.warning,
        _ => c.primary,
    })
}

pub fn priority_icon(priority: &str, c: &Colors) -> Svg {
    let (glyph, tone) = match priority {
        "urgent" => (i!("chevrons-up"), c.destructive),
        "high" => (i!("arrow-up"), c.warning),
        "low" => (i!("arrow-down"), c.primary),
        "lowest" => (i!("chevrons-down"), c.muted_fg.opacity(0.6)),
        _ => (i!("minus"), c.foreground.opacity(0.7)),
    };
    icon(glyph, 14., tone)
}

pub fn status_pill(status: Option<&Status>, compact: bool, c: &Colors) -> AnyElement {
    let Some(status) = status else { return div().text_size(px(12.)).text_color(c.muted_fg).child("\u{2014}").into_any_element() };
    let (ground, words) = tint(status.color.as_deref(), c);
    let glyph = match status.category.as_str() {
        "todo" => i!("circle-dashed"),
        "done" => i!("circle-check"),
        _ => i!("circle-dot"),
    };
    row().h(px(20.)).max_w_full().px(px(7.)).gap(px(4.)).rounded_full().bg(ground).text_color(words).text_size(px(12.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(icon(glyph, 12., words)).when(!compact, |d| d.child(div().min_w_0().truncate().child(status.name.clone()))).into_any_element()
}

pub fn key_badge(task: &Task, board: &str, c: &Colors) -> Div {
    div().flex_shrink_0().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(task.key(board))
}

/// Who has it: their initials in a quiet disc.
pub fn avatar(name: Option<&str>, size: f32, c: &Colors) -> Div {
    row().justify_center().flex_shrink_0().size(px(size)).rounded_full().bg(c.muted).text_color(c.muted_fg).text_size(px(if size < 20. { 8.5 } else { 10.5 })).line_height(px(size)).font_weight(FontWeight::MEDIUM).child(name.map_or("?".into(), model::initials))
}

pub fn chip(words: impl Into<SharedString>, c: &Colors) -> Div {
    row().h(px(20.)).max_w_full().px(px(8.)).rounded_full().bg(c.lift).text_size(px(12.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(div().min_w_0().truncate().child(words.into()))
}

pub fn count(words: impl Into<SharedString>, c: &Colors) -> Div {
    chip(words, c).flex_shrink_0().min_w(px(20.)).justify_center().px(px(7.))
}

pub fn due_chip(task: &Task, today: Day, c: &Colors) -> Option<Div> {
    let words = model::due_label(task.due_at, today)?;
    let late = task.overdue(today);
    let tone = if late { c.destructive } else { c.muted_fg };
    Some(row().flex_shrink_0().gap(px(4.)).text_size(px(12.)).text_color(tone).when(late, |d| d.font_weight(FontWeight::MEDIUM)).when(task.done(), |d| d.line_through().opacity(0.7)).child(icon(i!("calendar"), 12., tone)).child(words))
}

/// How much of something is done, small enough for a line.
pub fn progress(done: usize, total: usize, c: &Colors) -> Div {
    row().flex_shrink_0().gap(px(6.)).text_size(px(12.)).text_color(c.muted_fg).child(bar(done as f32 / total.max(1) as f32, 4., c).w(px(40.))).child(format!("{done}/{total}"))
}

pub fn bar(part: f32, tall: f32, c: &Colors) -> Div {
    div().h(px(tall)).rounded_full().bg(c.lift).overflow_hidden().child(div().h_full().w(relative(part.clamp(0., 1.))).rounded_full().bg(c.primary))
}

/// A box with a tick in it. What pressing it does is its owner's.
pub fn tick(on: bool, c: &Colors) -> Div {
    row().justify_center().flex_shrink_0().size(px(16.)).rounded(px(5.)).border_1().border_color(if on { c.primary } else { c.foreground.opacity(0.22) }).when(on, |d| d.bg(c.primary).child(icon(i!("check"), 11., c.primary_fg)))
}

pub fn quiet(words: impl Into<SharedString>, c: &Colors) -> Div {
    div().text_color(c.muted_fg).child(words.into())
}

// ---- what the keyboard comes to ----

/// Enter and Space by themselves, which press what has the keyboard.
pub fn presses(event: &KeyDownEvent) -> bool {
    matches!(event.keystroke.key.as_str(), "enter" | "space") && !event.keystroke.modifiers.modified()
}

/// The Tab key comes to it and a ring inside its edges says so. The two keys that press it are its own, and not also
/// of the box it stands in.
pub fn stop(el: Stateful<Div>, c: &Colors) -> Stateful<Div> {
    let ring = ui::ring_in(c);
    el.focusable()
        .tab_stop(true)
        .focus_visible(move |s| s.shadow(ring))
        // Held down since before the keys came here, it was meant for something else.
        .capture_key_down(|e, _, cx| if presses(e) && e.is_held { cx.stop_propagation() })
        .on_key_down(|e, _, cx| if presses(e) { cx.stop_propagation() })
}

/// Where a key leads among a few choices, round from one end to the other.
fn turned(key: &str, on: Option<usize>, len: usize) -> Option<usize> {
    let last = len.checked_sub(1)?;
    Some(match key {
        "left" | "up" => on.and_then(|n| n.checked_sub(1)).unwrap_or(last),
        "right" | "down" => on.map_or(0, |n| if n >= last { 0 } else { n + 1 }),
        "home" => 0,
        "end" => last,
        _ => return None,
    })
}

/// A few choices of which one holds: one stop of the Tab key, and the arrows turn it.
pub fn choices(el: Stateful<Div>, on: Option<usize>, len: usize, c: &Colors, turn: impl Fn(usize, &mut Window, &mut App) + 'static) -> Stateful<Div> {
    let ring = ui::ring(c);
    el.role(Role::RadioGroup).rounded(px(13.)).focusable().tab_stop(true).focus_visible(move |s| s.shadow(ring)).on_key_down(move |event, window, cx| {
        if event.keystroke.modifiers.modified() {
            return;
        }
        if let Some(to) = turned(&event.keystroke.key, on, len) {
            cx.stop_propagation();
            turn(to, window, cx)
        }
    })
}

/// Keep what was chosen for one thing about a task.
pub fn keeps<T: Into<Value> + 'static>(id: &str, key: &'static str) -> Done<T> {
    let id = id.to_string();
    Rc::new(move |value: T, _, cx| {
        let mut patch = json!({});
        patch[key] = value.into();
        data::patch(&id, patch, cx)
    })
}

// ---- a control that opens something ----

#[derive(Clone, Copy, PartialEq)]
pub enum Shape {
    /// As wide as what is in it, with nothing round it until the pointer is there.
    Bare,
    /// The same with an outline.
    Boxed,
    /// The width it is given, in a list of properties.
    Value,
    /// A field to choose in.
    Select,
}

/// Shows a value, and opens what changes it.
#[derive(IntoElement)]
pub struct Press {
    id: ElementId,
    shape: Shape,
    face: Vec<AnyElement>,
    name: SharedString,
    open: Open,
    stop: bool,
}

pub fn press(id: impl Into<ElementId>, shape: Shape, name: impl Into<SharedString>, open: Open) -> Press {
    Press { id: id.into(), shape, face: Vec::new(), name: name.into(), open, stop: true }
}

impl Press {
    /// The Tab key passes it by: it stands in a row whose menu has the same.
    pub fn skip(mut self) -> Self {
        self.stop = false;
        self
    }
}

impl ParentElement for Press {
    fn extend(&mut self, elements: impl IntoIterator<Item = AnyElement>) {
        self.face.extend(elements);
    }
}

impl RenderOnce for Press {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let c = colors(cx);
        let place = window.use_keyed_state((self.id.clone(), "place"), cx, |_, _| Rc::new(std::cell::Cell::new(Bounds::<Pixels>::default()))).read(cx).clone();
        let (seen, open, shape) = (place.clone(), self.open, self.shape);
        let held = float::holds(place.get());
        row()
            .id(self.id)
            .role(Role::Button)
            .aria_label(self.name)
            .relative()
            .min_w_0()
            .max_w_full()
            .min_h(px(if matches!(shape, Shape::Bare | Shape::Boxed) { 28. } else { 32. }))
            .px(px(match shape { Shape::Bare => 6., Shape::Select => 12., _ => 8. }))
            .gap(px(6.))
            .rounded(px(if shape == Shape::Select { 10. } else { 8. }))
            .text_size(px(13.5))
            .cursor_pointer()
            .when(matches!(shape, Shape::Value | Shape::Select), |d| d.w_full())
            .when(shape == Shape::Boxed, |d| d.bg(c.well))
            .when(shape == Shape::Select, |d| d.bg(c.well))
            .when(held, |d| d.bg(c.lift))
            .hover(|s| s.bg(c.lift))
            .when(self.stop, |d| stop(d, &c))
            .child(canvas(move |bounds, _, _| seen.set(bounds), |_, _, _, _| {}).absolute().inset_0())
            .children(self.face)
            .when(shape == Shape::Select, |d| d.child(div().flex_1()).child(icon(i!("chevrons-up-down"), 14., c.muted_fg)))
            .on_click(move |_, window, cx| {
                cx.stop_propagation();
                open(place.get(), window, cx)
            })
    }
}

fn menu(build: impl Fn(Menu, &mut Window, &mut App) -> Menu + 'static) -> Open {
    let build: float::Build = Rc::new(build);
    Rc::new(move |at, window, cx| float::menu(at, From::TopLeft, 8., build.clone(), window, cx))
}

fn pick<T: Clone + 'static>(item: Item, value: T, done: &Done<T>) -> Item {
    let done = done.clone();
    item.on_click(move |_, window, cx| done(value.clone(), window, cx))
}

/// A few named choices.
pub fn choose(choices: Vec<(String, String)>, value: String, done: Done<String>) -> Open {
    menu(move |m, _, _| choices.iter().fold(m.width(220.), |m, (id, name)| m.item(pick(Item::new(name.clone()).known_as(id.clone()).checked(*id == value), id.clone(), &done))))
}

pub fn status_menu(scope: &Rc<Scope>, value: Option<String>, done: Done<String>) -> Open {
    let scope = scope.clone();
    menu(move |m, _, _| {
        scope.statuses.iter().fold(m.width(224.), |m, s| {
            let color = s.color.clone();
            m.item(pick(Item::new(s.name.clone()).known_as(s.id.clone()).checked(value.as_ref() == Some(&s.id)).lead(move |_, cx| row().justify_center().size(px(16.)).child(dot(color.as_deref(), 8., &colors(cx))).into_any_element()), s.id.clone(), &done))
        })
    })
}

pub fn priority_menu(value: Option<String>, done: Done<String>) -> Open {
    menu(move |m, _, _| {
        model::PRIORITIES.iter().fold(m.width(176.), |m, p| m.item(pick(Item::new(crate::tools::capital(p)).checked(value.as_deref() == Some(p)).lead(move |_, cx| priority_icon(p, &colors(cx)).into_any_element()), p.to_string(), &done)))
    })
}

pub fn type_menu(value: String, done: Done<String>) -> Open {
    menu(move |m, _, _| {
        model::TYPES.iter().fold(m.width(176.), |m, t| m.item(pick(Item::new(crate::tools::capital(t)).checked(value == *t).lead(move |_, cx| type_icon(t, &colors(cx)).into_any_element()), t.to_string(), &done)))
    })
}

/// `value` is nothing for several tasks that disagree.
pub fn sprint_menu(scope: &Rc<Scope>, value: Option<Option<String>>, done: Done<Option<String>>) -> Open {
    let scope = scope.clone();
    menu(move |m, _, _| {
        let open: Vec<_> = scope.sprints.iter().filter(|s| s.state != "closed").collect();
        let m = m.width(224.).item(pick(Item::new("Backlog").known_as("").glyph(i!("inbox")).checked(value == Some(None)), None, &done));
        let m = open.iter().fold(m, |m, s| m.item(pick(Item::new(s.name.clone()).known_as(s.id.clone()).glyph(i!("calendar-range")).checked(value.as_ref() == Some(&Some(s.id.clone()))).when(s.state == "active", |i| i.value("Active")), Some(s.id.clone()), &done)));
        if open.is_empty() { m.note(None, "No open sprints \u{2014} create one in Sprints.") } else { m }
    })
}

/// Epics first, then the rest of the board, looked for by key or title. `not` is what may not be chosen.
pub fn parent_menu(scope: &Rc<Scope>, value: Option<String>, not: std::collections::HashSet<String>, none: Option<&'static str>, done: Done<Option<String>>) -> Open {
    let scope = scope.clone();
    menu(move |m, _, _| {
        let mut rows: Vec<&Task> = scope.tasks.iter().filter(|t| !t.archived && !not.contains(&t.id)).collect();
        rows.sort_by_key(|t| (t.kind != "epic", t.number.unwrap_or(0)));
        let m = m.width(320.).search("Search by key or title\u{2026}");
        let m = match none {
            Some(words) => m.item(pick(Item::new(words).known_as("").glyph(i!("circle-dashed")).checked(value.is_none()), None, &done)),
            None => m,
        };
        rows.into_iter().fold(m, |m, t| {
            let kind = t.kind.clone();
            m.item(pick(Item::new(format!("{} {}", t.key(&scope.board.key), t.title)).known_as(t.id.clone()).checked(value.as_ref() == Some(&t.id)).lead(move |_, cx| type_icon(&kind, &colors(cx)).into_any_element()), Some(t.id.clone()), &done))
        })
    })
}

// ---- pickers with a box to write in ----

fn hang<V: Render>(width: f32, make: impl Fn(&mut Window, &mut Context<V>) -> V + 'static) -> Open {
    Rc::new(move |at, window, cx| {
        let view = cx.new(|cx| make(window, cx));
        float::hang(at, crate::float::From::TopLeft, width, view.into(), window, cx)
    })
}

/// The line of a picker that is not one of the menu's.
fn line(id: impl Into<ElementId>, c: &Colors) -> Stateful<Div> {
    row().id(id).w_full().min_h(px(32.)).flex_shrink_0().px(px(10.)).gap(px(8.)).rounded(px(9.)).cursor_pointer().text_size(px(13.5)).hover(|s| s.bg(c.lift))
}

/// The caret goes to the box once the panel that took it has opened.
fn caret<V: 'static>(input: &Entity<InputState>, window: &mut Window, cx: &mut Context<V>) {
    let input = input.clone();
    window.defer(cx, move |window, cx| input.update(cx, |i, cx| i.focus(window, cx)));
}

fn escapes(d: Div) -> Div {
    d.capture_action(|_: &input::Escape, window: &mut Window, cx: &mut App| {
        cx.stop_propagation();
        float::close(window, cx);
    })
}

/// Names the board already uses, and a way to write a new one: who has a task, or its labels.
struct Names {
    input: Entity<InputState>,
    known: Vec<String>,
    held: Vec<String>,
    many: bool,
    done: Done<Vec<String>>,
    /// The line the arrows are on, by what it is. The caret stays in the box.
    at: Option<String>,
    scroll: ScrollHandle,
}

impl Names {
    fn new(known: Vec<String>, held: Vec<String>, many: bool, done: Done<Vec<String>>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(if many { "Find or add a label\u{2026}" } else { "Type a name\u{2026}" }));
        cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } => {
                let text = this.typed(cx);
                if let Some(at) = this.at.clone().filter(|at| this.rows(cx).contains(at)) {
                    this.press(&at, window, cx);
                } else if !this.many {
                    this.only(text, window, cx);
                } else if !text.is_empty() && !this.has(&text) {
                    this.turn(text, window, cx);
                }
            }
            InputEvent::Change => {
                this.at = None;
                cx.notify()
            }
            _ => cx.notify(),
        })
        .detach();
        caret(&input, window, cx);
        let mut known = known;
        known.extend(held.iter().filter(|h| !known.contains(h)).cloned().collect::<Vec<_>>());
        known.sort_by(|a, b| model::by_name(a, b));
        Self { input, known, held, many, done, at: None, scroll: ScrollHandle::new() }
    }
    /// The lines under the box, in the order they are drawn.
    fn rows(&self, cx: &App) -> Vec<String> {
        let typed = self.typed(cx);
        let needle = typed.to_lowercase();
        let fresh = (!typed.is_empty() && !self.has(&typed)).then(|| "fresh".to_string());
        let nobody = (!self.many && !self.held.is_empty()).then(|| "nobody".to_string());
        fresh.into_iter().chain(self.known.iter().filter(|k| k.to_lowercase().contains(&needle)).map(|k| format!("name-{k}"))).chain(nobody).collect()
    }
    /// Go along the lines. Up from the first of them is back in the box.
    fn walk(&mut self, by: isize, cx: &mut Context<Self>) {
        let rows = self.rows(cx);
        let now = self.at.as_ref().and_then(|at| rows.iter().position(|r| r == at));
        let next = match now {
            None => (by > 0 && !rows.is_empty()).then_some(0),
            Some(n) => n.checked_add_signed(by).map(|n| n.min(rows.len() - 1)),
        };
        self.at = next.map(|n| rows[n].clone());
        if let Some(n) = next {
            self.scroll.scroll_to_item(n);
        }
        cx.notify();
    }
    fn press(&mut self, row: &str, window: &mut Window, cx: &mut Context<Self>) {
        let name = match row {
            "fresh" => self.typed(cx),
            "nobody" => String::new(),
            name => name.strip_prefix("name-").unwrap_or(name).to_string(),
        };
        if self.many { self.turn(name, window, cx) } else { self.only(name, window, cx) }
    }
    fn typed(&self, cx: &App) -> String {
        self.input.read(cx).value().trim().to_string()
    }
    fn has(&self, name: &str) -> bool {
        self.known.iter().any(|k| k.to_lowercase() == name.to_lowercase())
    }
    fn only(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let (done, held) = (self.done.clone(), if name.is_empty() { Vec::new() } else { vec![name] });
        window.defer(cx, move |window, cx| {
            float::close(window, cx);
            done(held, window, cx)
        });
    }
    fn turn(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        match self.held.iter().position(|h| *h == name) {
            Some(at) => drop(self.held.remove(at)),
            None => self.held.push(name.clone()),
        }
        if !self.known.contains(&name) {
            self.known.push(name);
            self.input.update(cx, |i, cx| i.set_value("", window, cx));
        }
        let (done, held) = (self.done.clone(), self.held.clone());
        window.defer(cx, move |window, cx| done(held, window, cx));
        cx.notify();
    }
}

impl Render for Names {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let typed = self.typed(cx);
        let needle = typed.to_lowercase();
        let shown: Vec<String> = self.known.iter().filter(|k| k.to_lowercase().contains(&needle)).cloned().collect();
        let fresh = !typed.is_empty() && !self.has(&typed);
        let none = shown.is_empty() && !fresh;
        let many = self.many;
        let (at, ring) = (self.at.clone(), ui::ring_in(&c));
        let lit = move |d: Stateful<Div>, row: &str| d.when(at.as_deref() == Some(row), |d| d.bg(c.lift).shadow(ring.clone()));
        let keys = escapes(col().w_full().p(px(6.)).gap(px(4.)))
            .capture_action(cx.listener(|this, _: &input::MoveDown, _, cx| {
                cx.stop_propagation();
                this.walk(1, cx)
            }))
            .capture_action(cx.listener(|this, _: &input::MoveUp, _, cx| {
                cx.stop_propagation();
                this.walk(-1, cx)
            }));
        keys.child(Input::new(&self.input)).child(
            col()
                .id("names")
                .max_h(px(224.))
                .overflow_y_scroll()
                .track_scroll(&self.scroll)
                .when(fresh, |d| {
                    let (words, name) = (if many { format!("Add \u{201c}{typed}\u{201d}") } else { format!("Assign to \u{201c}{typed}\u{201d}") }, typed.clone());
                    d.child(lit(line("fresh", &c), "fresh").child(icon(i!("plus"), 14., c.muted_fg)).child(div().min_w_0().truncate().child(words)).on_click(cx.listener(move |this, _, window, cx| if this.many { this.turn(name.clone(), window, cx) } else { this.only(name.clone(), window, cx) })))
                })
                .children(shown.into_iter().map(|name| {
                    let on = self.held.contains(&name);
                    let own = name.clone();
                    let row = format!("name-{name}");
                    lit(line(SharedString::from(row.clone()), &c), &row)
                        .map(|d| if many { d.child(tick(on, &c)).child(chip(name, &c)) } else { d.child(avatar(Some(&name), 18., &c)).child(div().flex_1().min_w_0().truncate().child(name)).when(on, |d| d.child(icon(i!("check"), 14., c.primary))) })
                        .on_click(cx.listener(move |this, _, window, cx| if this.many { this.turn(own.clone(), window, cx) } else { this.only(own.clone(), window, cx) }))
                }))
                .when(!many && !self.held.is_empty(), |d| d.child(lit(line("nobody", &c), "nobody").text_color(c.muted_fg).child(icon(i!("x"), 14., c.muted_fg)).child("Unassign").on_click(cx.listener(|this, _, window, cx| this.only(String::new(), window, cx)))))
                .when(many && none, |d| d.child(div().px(px(10.)).py(px(8.)).text_size(px(12.)).text_color(c.muted_fg).child("No labels yet."))),
        )
    }
}

pub fn assignee_menu(scope: &Rc<Scope>, value: Option<String>, done: Done<Option<String>>) -> Open {
    let known = scope.names.clone();
    let done: Done<Vec<String>> = Rc::new(move |held, window, cx| done(held.into_iter().next(), window, cx));
    hang(236., move |window, cx| Names::new(known.clone(), value.clone().into_iter().collect(), false, done.clone(), window, cx))
}

pub fn labels_menu(scope: &Rc<Scope>, value: Vec<String>, done: Done<Vec<String>>) -> Open {
    let known = scope.labels.clone();
    hang(236., move |window, cx| Names::new(known.clone(), value.clone(), true, done.clone(), window, cx))
}

/// A month to pick a day from.
struct Days {
    year: i32,
    month: u32,
    on: Option<Day>,
    done: Done<Option<i64>>,
    focus: FocusHandle,
    /// The day the keyboard is on, always one of the month on show.
    at: Day,
}

impl Days {
    fn shift(&mut self, by: i32, cx: &mut Context<Self>) {
        (self.year, self.month) = step_month(self.year, self.month, by);
        let span = Months::new(by.unsigned_abs());
        self.at = if by < 0 { self.at.checked_sub_months(span) } else { self.at.checked_add_months(span) }.unwrap_or(self.at);
        cx.notify();
    }
    fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if !self.focus.is_focused(window) || event.keystroke.modifiers.modified() {
            return;
        }
        if presses(event) || event.keystroke.key == "delete" && self.on.is_some() {
            cx.stop_propagation();
            // Held down since it opened this, it is not meant for the day.
            if !event.is_held {
                self.take(presses(event).then_some(self.at), window, cx);
            }
        } else if let Some(day) = model::day_by(self.at, &event.keystroke.key) {
            cx.stop_propagation();
            (self.at, self.year, self.month) = (day, day.year(), day.month());
            cx.notify();
        }
    }
    fn take(&self, day: Option<Day>, window: &mut Window, cx: &mut Context<Self>) {
        let done = self.done.clone();
        window.defer(cx, move |window, cx| {
            float::close(window, cx);
            done(day.map(model::noon), window, cx)
        });
    }
}

pub fn step_month(year: i32, month: u32, by: i32) -> (i32, u32) {
    let at = year * 12 + month as i32 - 1 + by;
    (at.div_euclid(12), at.rem_euclid(12) as u32 + 1)
}

pub fn month_name(year: i32, month: u32) -> String {
    Day::from_ymd_opt(year, month, 1).map_or(String::new(), |d| d.format("%B %Y").to_string())
}

impl Render for Days {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let today = model::today();
        let lit = self.focus.is_focused(window) && window.last_input_was_keyboard();
        let ring = ui::ring(&c);
        let cell = |d: Div| d.justify_center().size(px(32.)).text_size(px(12.5));
        col()
            .w_full()
            .p(px(10.))
            .gap(px(4.))
            .child(
                row()
                    .child(key("month-back", i!("chevron-left"), "Previous month").on_click(cx.listener(|this, _, _, cx| this.shift(-1, cx))))
                    .child(div().flex_1().text_center().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(month_name(self.year, self.month)))
                    .child(key("month-on", i!("chevron-right"), "Next month").on_click(cx.listener(|this, _, _, cx| this.shift(1, cx)))),
            )
            .child(row().justify_between().children(["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"].map(|d| cell(row()).h(px(22.)).text_color(c.muted_fg).child(d))))
            .child(col().w_full().gap(px(4.)).track_focus(&self.focus.clone().tab_stop(true)).on_key_down(cx.listener(Self::key)).children(model::month_grid(self.year, self.month).chunks(7).enumerate().map(|(n, week)| {
                row().justify_between().children(week.iter().enumerate().map(|(k, day)| {
                    let (day, on) = (*day, self.on == Some(*day));
                    cell(row())
                        .id(n * 7 + k)
                        .rounded(px(9.))
                        .cursor_pointer()
                        .when(day.month() != self.month, |d| d.text_color(c.muted_fg.opacity(0.6)))
                        .when(day == today && !on, |d| d.bg(c.lift))
                        .when(on, |d| d.bg(c.primary).text_color(c.primary_fg).font_weight(FontWeight::MEDIUM))
                        .when(!on, |d| d.hover(|s| s.bg(c.lift)))
                        .when(lit && day == self.at, |d| d.shadow(ring.clone()))
                        .child(day.day().to_string())
                        .on_click(cx.listener(move |this, _, window, cx| this.take(Some(day), window, cx)))
                }))
            })))
            .when(self.on.is_some(), |d| d.child(div().pt(px(4.)).border_t_1().border_color(c.border).child(stop(line("no-date", &c), &c).text_color(c.muted_fg).child(icon(i!("x"), 14., c.muted_fg)).child("Clear date").on_click(cx.listener(|this, _, window, cx| this.take(None, window, cx))))))
    }
}

pub fn date_menu(value: Option<i64>, done: Done<Option<i64>>) -> Open {
    hang(254., move |window, cx| {
        let on = value.map(model::day_of);
        let at = on.unwrap_or_else(model::today);
        let focus = cx.focus_handle();
        let own = focus.clone();
        window.defer(cx, move |window, cx| window.focus(&own, cx));
        Days { year: at.year(), month: at.month(), on, done: done.clone(), focus, at }
    })
}

/// How big a task is, written or picked.
struct Points {
    input: Entity<InputState>,
    on: Option<i64>,
    done: Done<Option<i64>>,
}

impl Points {
    fn take(&self, points: Option<i64>, window: &mut Window, cx: &mut Context<Self>) {
        let done = self.done.clone();
        window.defer(cx, move |window, cx| {
            float::close(window, cx);
            done(points, window, cx)
        });
    }
    fn written(&self, cx: &App) -> Option<i64> {
        self.input.read(cx).value().trim().parse::<f64>().ok().map(|n| n.round().max(0.) as i64)
    }
}

impl Render for Points {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        escapes(col().w_full().p(px(8.)).gap(px(8.)))
            .child(row().gap(px(4.)).child(div().flex_1().child(Input::new(&self.input))).child(key("set", i!("check"), "Set").on_click(cx.listener(|this, _, window, cx| this.take(this.written(cx), window, cx)))))
            .child(row().flex_wrap().gap(px(4.)).children([1, 2, 3, 5, 8, 13].map(|n| button(("points", n as usize), n.to_string()).look(if self.on == Some(n) { Look::Secondary } else { Look::Outline }).dim(Dim::Sm).on_click(cx.listener(move |this, _, window, cx| this.take(Some(n), window, cx))))))
    }
}

pub fn points_menu(value: Option<i64>, done: Done<Option<i64>>) -> Open {
    hang(190., move |window, cx| {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("Points").default_value(value.map_or(String::new(), |n| n.to_string())));
        cx.subscribe_in(&input, window, |this: &mut Points, _, event: &InputEvent, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) {
                this.take(this.written(cx), window, cx);
            }
        })
        .detach();
        caret(&input, window, cx);
        Points { input, on: value, done: done.clone() }
    })
}

/// What a dialog asks before it does something that cannot be taken back.
pub fn confirm(title: impl Into<SharedString>, detail: impl Into<SharedString>, verb: &'static str, window: &mut Window, cx: &mut App, done: impl Fn(&mut Window, &mut App) + 'static) {
    let (title, detail): (SharedString, SharedString) = (title.into(), detail.into());
    let act: Rc<dyn Fn(&mut Window, &mut App)> = Rc::new(move |window, cx| {
        float::close(window, cx);
        done(window, cx)
    });
    let enter = act.clone();
    float::dialog(420., Some(enter), move |_, cx| {
        let (c, act) = (colors(cx), act.clone());
        col()
            .gap(px(14.))
            .child(crate::ui::heading(i!("triangle-alert"), c.destructive, title.clone(), &c))
            .child(div().text_size(px(13.5)).line_height(px(20.)).text_color(c.muted_fg).child(detail.clone()))
            .child(row().justify_end().gap(px(8.)).child(button("cancel", "Cancel").look(Look::Outline).dim(Dim::Md).on_click(|_, window, cx| float::close(window, cx))).child(button("confirm", verb).look(Look::Danger).dim(Dim::Md).on_click(move |_, window, cx| act(window, cx))))
            .into_any_element()
    }, window, cx);
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_month_steps_over_the_end_of_a_year() {
        assert_eq!((step_month(2026, 12, 1), step_month(2026, 1, -1), step_month(2026, 5, 14)), ((2027, 1), (2025, 12), (2027, 7)));
    }

    #[test]
    fn a_choice_is_turned_round_from_either_end() {
        assert_eq!((turned("left", Some(0), 3), turned("right", Some(2), 3), turned("down", Some(0), 3)), (Some(2), Some(0), Some(1)));
        assert_eq!((turned("right", None, 3), turned("left", None, 3), turned("end", Some(0), 3)), (Some(0), Some(2), Some(2)));
        assert_eq!((turned("a", Some(0), 3), turned("right", None, 0)), (None, None));
    }

    #[test]
    fn every_colour_the_server_has_is_one_here() {
        assert!(model::COLORS.iter().all(|c| hues(c).is_some()) && hues("plaid").is_none());
    }
}
