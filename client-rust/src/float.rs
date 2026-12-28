//! Everything that opens over the page: menus, pickers and dialogs. There is one of them at a time.
//!
//! It is one shape. It starts as the control that was pressed, grows into the panel, and shrinks
//! back into the control when it is done. A menu that leads to another menu, or to a dialog, turns
//! into it: the shape moves on from wherever it is.

use crate::{
    i,
    motion::{self, Clock, DIM, Feel, GLIDE, Glider, Ground, Moving, OPEN, Outline, SHUT},
    theme::{Colors, colors, px},
    ui::{self, Glyph, Input, col, icon, row},
};
use gpui_kit::{
    base::FocusTrapElement as _,
    component::input::{self, InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use std::{cell::Cell, rc::Rc};
use crate::instant::Instant;

// The Tab key in a panel. Bound for its own context, which is nearer than the window's: what is not wanted here
// goes on to that one, and the trap keeps it inside.
actions!(floating, [NextLine, PreviousLine]);

type Click = Rc<dyn Fn(&ClickEvent, &mut Window, &mut App)>;
type Draw = Rc<dyn Fn(&mut Window, &mut App) -> AnyElement>;
pub type Build = Rc<dyn Fn(Menu, &mut Window, &mut App) -> Menu>;

/// Which corner of the control the panel keeps to while it grows. It changes sides by itself where
/// there is no room.
#[derive(Clone, Copy, PartialEq)]
pub enum From {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
}

// ---- what a menu says ----

/// What a line does with the menu once it has been taken.
#[derive(Clone, Copy, PartialEq)]
enum After {
    Close,
    /// It stays, so several can be turned in one visit.
    Stay,
    /// Back to the page that led here.
    Back,
}

#[derive(Clone)]
pub struct Item {
    /// What it is known by when a page is found again. Its name, unless names repeat.
    key: SharedString,
    label: SharedString,
    /// What it says about itself, a line each.
    detail: Vec<SharedString>,
    /// Let what it says run over several lines.
    wrap: usize,
    mono: bool,
    /// Words it is also found by, and never shows.
    find: SharedString,
    /// Only there while nothing is typed.
    fleeting: bool,
    /// A dot after the name.
    dot: Option<Hsla>,
    /// Marks before the value.
    trail: Option<Draw>,
    disabled: bool,
    /// Its value is still on the way.
    waiting: bool,
    /// What it is set to, at the end of the line.
    value: SharedString,
    keys: SharedString,
    glyph: Option<Glyph>,
    lead: Option<Draw>,
    checked: Option<bool>,
    switch: Option<bool>,
    danger: bool,
    after: After,
    click: Option<Click>,
}

impl Item {
    pub fn new(label: impl Into<SharedString>) -> Self {
        let label = label.into();
        Self { key: label.clone(), label, detail: Vec::new(), wrap: 1, mono: false, find: "".into(), fleeting: false, dot: None, trail: None, disabled: false, waiting: false, value: "".into(), keys: "".into(), glyph: None, lead: None, checked: None, switch: None, danger: false, after: After::Close, click: None }
    }
    pub fn glyph(mut self, glyph: Glyph) -> Self {
        self.glyph = Some(glyph);
        self
    }
    /// A mark of its own where the glyph goes.
    pub fn lead(mut self, draw: impl Fn(&mut Window, &mut App) -> AnyElement + 'static) -> Self {
        self.lead = Some(Rc::new(draw));
        self
    }
    pub fn detail(mut self, detail: impl Into<SharedString>) -> Self {
        self.detail.extend(Some(detail.into()).filter(|d| !d.is_empty()));
        self
    }
    /// The whole of what it says, over as many lines as that takes.
    pub fn wrapped(self) -> Self {
        self.lines(usize::MAX)
    }
    /// What it says over this many lines at most.
    pub fn lines(mut self, most: usize) -> Self {
        self.wrap = most;
        self
    }
    pub fn mono(mut self) -> Self {
        self.mono = true;
        self
    }
    pub fn find(mut self, words: impl Into<SharedString>) -> Self {
        self.find = words.into();
        self
    }
    /// Said again further down, so what is typed does not find it twice.
    pub fn fleeting(mut self) -> Self {
        self.fleeting = true;
        self
    }
    pub fn known_as(mut self, key: impl Into<SharedString>) -> Self {
        self.key = key.into();
        self
    }
    pub fn dot(mut self, tone: Hsla) -> Self {
        self.dot = Some(tone);
        self
    }
    pub fn trail(mut self, draw: impl Fn(&mut Window, &mut App) -> AnyElement + 'static) -> Self {
        self.trail = Some(Rc::new(draw));
        self
    }
    pub fn disabled(mut self, on: bool) -> Self {
        self.disabled = on;
        self
    }
    pub fn waiting(mut self) -> Self {
        (self.waiting, self.disabled) = (true, true);
        self
    }
    pub fn value(mut self, value: impl Into<SharedString>) -> Self {
        self.value = value.into();
        self
    }
    /// A shortcut, spelled as it is bound. Nothing is said about keys where there are none.
    pub fn keys(mut self, keys: &str) -> Self {
        if !crate::platform::coarse() {
            self.keys = ui::chord(keys).into();
        }
        self
    }
    /// One of several, and whether it is the one.
    pub fn checked(mut self, on: bool) -> Self {
        self.checked = Some(on);
        self
    }
    /// On or off by itself, with a switch.
    pub fn switch(mut self, on: bool) -> Self {
        self.switch = Some(on);
        self.stays()
    }
    /// The menu stays open.
    pub fn stays(mut self) -> Self {
        self.after = After::Stay;
        self
    }
    /// Picking it returns to the page before.
    pub fn returns(mut self) -> Self {
        self.after = After::Back;
        self
    }
    pub fn danger(mut self) -> Self {
        self.danger = true;
        self
    }
    pub fn on_click(mut self, f: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static) -> Self {
        self.click = Some(Rc::new(f));
        self
    }
    fn tall(&self) -> bool {
        !self.detail.is_empty()
    }
    fn found_by(&self, needle: &str) -> bool {
        needle.is_empty() || !self.fleeting && [&self.label, &self.find].into_iter().chain(&self.detail).any(|words| words.to_lowercase().contains(needle))
    }
}

type Pick = Rc<dyn Fn(usize, &mut Window, &mut App)>;

#[derive(Clone)]
enum Entry {
    Label(SharedString),
    Rule,
    /// The start of a group, under a hairline from the one before and with or without a name.
    Section(SharedString),
    /// Words that are not a line to take.
    Note { text: SharedString, glyph: Option<Glyph>, tint: bool },
    Item(Item),
    Page(Item, Build),
    Choice { label: SharedString, glyph: Option<Glyph>, names: Vec<SharedString>, on: Option<usize>, pick: Pick },
    /// Things to do that a mark says better than a word, side by side. Taking one is taking a line.
    Marks(Vec<(Glyph, SharedString, bool)>, Pick),
    /// Something to read, which draws itself.
    Body(Draw),
}

impl Entry {
    fn line(&self) -> Option<&Item> {
        match self {
            Entry::Item(item) | Entry::Page(item, _) => Some(item),
            _ => None,
        }
    }
    /// The line, when it can be landed on.
    fn stop(&self) -> Option<&Item> {
        self.line().filter(|i| !i.disabled)
    }
    /// Whether the arrows come to it while this is typed.
    fn lands(&self, needle: &str) -> bool {
        match self {
            Entry::Choice { names, .. } => needle.is_empty() && !names.is_empty(),
            Entry::Marks(marks, _) => needle.is_empty() && marks.iter().any(|m| m.2),
            _ => self.stop().is_some_and(|i| i.found_by(needle)),
        }
    }
}

/// The choice beside the one that is on, round from one end to the other.
fn beside(on: Option<usize>, count: usize, by: isize) -> usize {
    match on.filter(|n| *n < count) {
        Some(n) => (n as isize + by).rem_euclid(count as isize) as usize,
        None if by < 0 => count.saturating_sub(1),
        None => 0,
    }
}

/// The mark this many away among those that can be taken. By nothing, it is the one the keys are on.
fn mark_from(marks: &[(Glyph, SharedString, bool)], at: usize, by: isize) -> usize {
    let on = |n: usize| marks.get(n).is_some_and(|m| m.2);
    if by == 0 {
        return if on(at) { at } else { marks.iter().position(|m| m.2).unwrap_or(0) };
    }
    let start = mark_from(marks, at, 0);
    (1..=marks.len()).map(|step| beside(Some(start), marks.len(), by * step as isize)).find(|n| on(*n)).unwrap_or(start)
}

impl gpui_kit::prelude::FluentBuilder for Item {}
impl gpui_kit::prelude::FluentBuilder for Menu {}

#[derive(Default)]
pub struct Menu {
    entries: Vec<Entry>,
    width: Option<f32>,
    search: Option<SharedString>,
    panel: bool,
    opened: Option<Rc<dyn Fn(&mut Window, &mut App)>>,
    closed: Option<Rc<dyn Fn(&mut Window, &mut App)>>,
    escaped: Option<Rc<dyn Fn(&mut Window, &mut App)>>,
    answer: Option<Answer>,
}

type Answer = Rc<dyn Fn(Menu, &str, &mut Window, &mut App) -> Menu>;

impl Menu {
    /// More lines, which depend on what is typed in the search box. They are shown as they are: what
    /// they leave out is their own affair.
    pub fn answers(mut self, f: impl Fn(Menu, &str, &mut Window, &mut App) -> Menu + 'static) -> Self {
        self.answer = Some(Rc::new(f));
        self
    }

    fn answered(mut self, typed: &str, window: &mut Window, cx: &mut App) -> Self {
        let Some(answer) = self.answer.take() else { return self };
        let own = self.entries.len();
        let mut menu = answer(self, typed, window, cx);
        for entry in menu.entries.iter_mut().skip(own) {
            if let Entry::Item(item) | Entry::Page(item, _) = entry {
                item.find = typed.to_lowercase().into();
            }
        }
        menu
    }

    /// A panel of settings rather than a list of things to do: grouped, with roomier lines.
    pub fn panel(mut self) -> Self {
        self.panel = true;
        self
    }
    /// Run once, when the menu has opened.
    pub fn on_open(mut self, f: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.opened = Some(Rc::new(f));
        self
    }
    /// Run once, when the menu goes away.
    pub fn on_close(mut self, f: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.closed = Some(Rc::new(f));
        self
    }
    /// Run ahead of that when it is Escape that sends it away: what was being written in it is not wanted.
    pub fn on_escape(mut self, f: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.escaped = Some(Rc::new(f));
        self
    }
    pub fn section(mut self, name: impl Into<SharedString>) -> Self {
        self.entries.push(Entry::Section(name.into()));
        self
    }
    pub fn note(mut self, glyph: Option<Glyph>, text: impl Into<SharedString>) -> Self {
        self.entries.push(Entry::Note { text: text.into(), glyph, tint: false });
        self
    }
    /// A note about what is waiting to happen.
    pub fn pending(mut self, text: impl Into<SharedString>) -> Self {
        self.entries.push(Entry::Note { text: text.into(), glyph: None, tint: true });
        self
    }
    pub fn width(mut self, width: f32) -> Self {
        self.width = Some(width);
        self
    }
    /// A box at the top that narrows the list to what is typed.
    pub fn search(mut self, hint: impl Into<SharedString>) -> Self {
        self.search = Some(hint.into());
        self
    }
    pub fn label(mut self, label: impl Into<SharedString>) -> Self {
        self.entries.push(Entry::Label(label.into()));
        self
    }
    pub fn separator(mut self) -> Self {
        if !matches!(self.entries.last(), None | Some(Entry::Rule)) {
            self.entries.push(Entry::Rule);
        }
        self
    }
    pub fn item(mut self, item: Item) -> Self {
        self.entries.push(Entry::Item(item));
        self
    }
    /// A line that leads to a menu of its own. The panel turns into it.
    pub fn page(mut self, item: Item, build: impl Fn(Menu, &mut Window, &mut App) -> Menu + 'static) -> Self {
        self.entries.push(Entry::Page(item, Rc::new(build)));
        self
    }
    /// A row of marks, each with its name as its tooltip and whether it can be taken.
    pub fn marks(mut self, marks: Vec<(Glyph, SharedString, bool)>, pick: impl Fn(usize, &mut Window, &mut App) + 'static) -> Self {
        self.entries.push(Entry::Marks(marks, Rc::new(pick)));
        self
    }
    /// Something to read among the lines: a list, a dial, a few figures.
    pub fn body(mut self, draw: impl Fn(&mut Window, &mut App) -> AnyElement + 'static) -> Self {
        self.entries.push(Entry::Body(Rc::new(draw)));
        self
    }
    /// The name of a panel, and a fact at the end of its line.
    pub fn title(self, name: impl Into<SharedString>, fact: impl Into<SharedString>) -> Self {
        let (name, fact): (SharedString, SharedString) = (name.into(), fact.into());
        self.body(move |_, cx| {
            let c = colors(cx);
            row().px(px(8.)).pt(px(4.)).pb(px(2.)).gap(px(8.)).child(div().flex_1().min_w_0().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(name.clone())).child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(fact.clone())).into_any_element()
        })
    }
    /// A few short choices side by side, taken without leaving the menu.
    pub fn choice(mut self, glyph: Option<Glyph>, label: impl Into<SharedString>, names: Vec<SharedString>, on: Option<usize>, pick: impl Fn(usize, &mut Window, &mut App) + 'static) -> Self {
        self.entries.push(Entry::Choice { label: label.into(), glyph, names, on, pick: Rc::new(pick) });
        self
    }
}

// ---- what is open ----

#[derive(Clone)]
enum Kind {
    Menu(Build),
    Dialog { width: f32, draw: Draw, submit: Option<Rc<dyn Fn(&mut Window, &mut App)>> },
    /// Something that draws itself and answers its own keys.
    /// `hung` keeps it to the control it came out of, as a menu is.
    View { name: &'static str, width: f32, view: AnyView, hung: bool },
}

/// One page of a menu, and where the reader is on it.
struct Page {
    /// The lines that were followed to get here.
    path: Vec<SharedString>,
    cursor: Option<usize>,
    /// Which mark of a row of them the arrows are on.
    mark: usize,
    query: Option<Entity<InputState>>,
    scroll: ScrollHandle,
    glider: Glider,
    born: Instant,
    /// Its lines follow one another in. Those of a page that was turned to come with the page.
    fresh: bool,
}

impl Page {
    fn new(path: Vec<SharedString>, fresh: bool) -> Self {
        Self { path, cursor: None, mark: 0, query: None, scroll: ScrollHandle::new(), glider: Glider::default(), born: Instant::now(), fresh }
    }
}

struct Open {
    kind: Kind,
    from: Bounds<Pixels>,
    /// Where that control is now, for one that says so. It may move under an open panel: a phone's keyboard goes
    /// away as the panel takes the caret, and the message box comes down after it.
    seat: Option<ui::Seat>,
    corner: From,
    /// The control's own corners, which the panel's come from.
    round: f32,
    outline: Outline,
    radius: Moving,
    veil: Moving,
    /// How far the page behind is dimmed, which only a dialog does. Apart from `veil`, so a menu that
    /// turns into a dialog dims it from nothing.
    dim: Moving,
    ink: Moving,
    /// Which way the page being shown came in from, going to nothing.
    slide: Moving,
    clock: Clock,
    height: Rc<Cell<Option<f32>>>,
    closing: bool,
    /// The edges it hangs by. What is in it is held to them, so it is uncovered and does not slide.
    above: bool,
    right: bool,
    page: Page,
    /// The page that was turned away from, while it goes.
    leaving: Option<Page>,
    typed: (String, Instant),
    back: Option<FocusHandle>,
    /// It has yet to give the keys to something in it.
    seeks: bool,
}

pub struct Floating {
    open: Option<Open>,
    /// The dialogs a menu may be opened from inside, under whatever this draws.
    sheets: Entity<crate::sheet::Sheets>,
    focus: FocusHandle,
}

thread_local! {
    /// The control whose panel is open. Kept apart from the host, which cannot be read while it is
    /// drawing a panel that has controls in it.
    static HELD: Cell<Option<Bounds<Pixels>>> = const { Cell::new(None) };
    static NAMED: Cell<Option<&'static str>> = const { Cell::new(None) };
}

struct Host(Entity<Floating>);
impl Global for Host {}

pub fn init(cx: &mut App) -> Entity<Floating> {
    let sheets = crate::sheet::init(cx);
    cx.bind_keys([KeyBinding::new("tab", NextLine, Some("Floating")), KeyBinding::new("shift-tab", PreviousLine, Some("Floating"))]);
    let host = cx.new(|cx| Floating { open: None, sheets, focus: cx.focus_handle() });
    cx.set_global(Host(host.clone()));
    host
}

fn with(window: &mut Window, cx: &mut App, f: impl FnOnce(&mut Floating, &mut Window, &mut Context<Floating>)) {
    if let Some(host) = cx.try_global::<Host>().map(|h| h.0.clone()) {
        host.update(cx, |host, cx| f(host, window, cx));
    }
}

/// Open a menu out of a control.
pub fn menu(from: Bounds<Pixels>, corner: From, round: f32, build: Build, window: &mut Window, cx: &mut App) {
    with(window, cx, |host, window, cx| host.show(Kind::Menu(build), from, corner, round, window, cx));
}

/// The same out of a control that says where it is, which the menu then stays with.
pub fn menu_on(seat: ui::Seat, corner: From, round: f32, build: Build, window: &mut Window, cx: &mut App) {
    with(window, cx, |host, window, cx| {
        host.show(Kind::Menu(build), seat.get(), corner, round, window, cx);
        if let Some(open) = &mut host.open {
            open.seat = Some(seat);
        }
    });
}

/// Open a menu where the pointer is.
pub fn menu_at(at: Point<Pixels>, build: Build, window: &mut Window, cx: &mut App) {
    menu(Bounds::new(at, size(px(2.), px(2.))), From::TopLeft, 8., build, window, cx);
}

/// Open a menu under something the keyboard is on: a row, or whatever stands at these bounds.
pub fn menu_by_key(bounds: Bounds<Pixels>, build: Build, window: &mut Window, cx: &mut App) {
    // A message may be taller than the window, and its foot out of sight.
    let foot = bounds.bottom().clamp(Pixels::ZERO, crate::platform::room(window).height);
    menu_at(point(bounds.left() + px(12.), foot), build, window, cx);
}

/// The keys that open the menu of what the keyboard is on.
pub fn menu_key(stroke: &Keystroke) -> bool {
    let m = stroke.modifiers;
    let named = if m.shift { stroke.key == "f10" } else { matches!(stroke.key.as_str(), "menu" | "contextmenu") };
    named && !(m.control || m.alt || m.platform)
}

/// A panel in the middle of the window. It grows out of whatever was open, or out of the pointer.
/// `submit` is what Enter does.
pub fn dialog(width: f32, submit: Option<Rc<dyn Fn(&mut Window, &mut App)>>, draw: impl Fn(&mut Window, &mut App) -> AnyElement + 'static, window: &mut Window, cx: &mut App) {
    let from = Bounds::centered_at(window.mouse_position(), size(px(28.), px(28.)));
    let kind = Kind::Dialog { width, draw: Rc::new(draw), submit };
    with(window, cx, |host, window, cx| host.show(kind, from, From::TopLeft, 14., window, cx));
}

/// A panel near the top of the window that looks after itself. Without a control to come out of, it
/// comes out of a small one where its own head will be.
pub fn view(name: &'static str, from: Option<Bounds<Pixels>>, width: f32, view: AnyView, window: &mut Window, cx: &mut App) {
    let size_ = crate::platform::room(window);
    let from = from.unwrap_or_else(|| Bounds::centered_at(point(size_.width / 2., size_.height * 0.12 + px(20.)), size(px(220.), px(34.))));
    with(window, cx, |host, window, cx| host.show(Kind::View { name, width, view, hung: false }, from, From::TopLeft, 10., window, cx));
}

/// A panel that looks after itself, out of a control and kept to it.
pub fn hang(from: Bounds<Pixels>, corner: From, width: f32, view: AnyView, window: &mut Window, cx: &mut App) {
    with(window, cx, |host, window, cx| host.show(Kind::View { name: "", width, view, hung: true }, from, corner, 10., window, cx));
}

/// Write in the search box of the menu that is open.
pub fn type_in(words: String, window: &mut Window, cx: &mut App) {
    with(window, cx, |host, window, cx| {
        if let Some(query) = host.open.as_ref().and_then(|o| o.page.query.clone()) {
            query.update(cx, |q, cx| q.set_value(words, window, cx));
            cx.notify();
        }
    });
}

/// Whether the view of this name is the one that is open.
/// Whether anything of this layer is over the page.
pub fn open() -> bool {
    HELD.get().is_some()
}

pub fn shows(name: &str) -> bool {
    NAMED.get() == Some(name)
}

pub fn close(window: &mut Window, cx: &mut App) {
    with(window, cx, |host, window, cx| host.shut(window, cx));
}

/// What Escape does: back to the page of the menu that led here, or away.
#[cfg(any(target_family = "wasm", target_os = "android"))]
pub fn escape(window: &mut Window, cx: &mut App) {
    with(window, cx, |host, window, cx| host.escape(window, cx));
}

/// Whether anything is open over the page. What the pointer rests on says nothing over one.
pub fn busy() -> bool {
    HELD.get().is_some()
}

/// What to observe to hear of it.
#[cfg(any(target_family = "wasm", target_os = "android"))]
pub fn host(cx: &App) -> Option<Entity<Floating>> {
    cx.try_global::<Host>().map(|h| h.0.clone())
}

/// Whether the panel that is open came out of this control.
pub fn holds(from: Bounds<Pixels>) -> bool {
    // By where it starts: what it says, and so its width, may change while its panel is open.
    HELD.get().is_some_and(|held| held.origin == from.origin)
}

/// A right click opens a menu on it, and so does a finger that is held: GPUI makes the one out of the other.
/// The keys for it (`menu_key`) do the same while it, or something in it, has the keyboard.
pub trait Contextual: InteractiveElement + Sized {
    fn context(self, build: impl Fn(Menu, &mut Window, &mut App) -> Menu + 'static) -> Self;
}

/// `seat` is where the element says it is drawn.
fn contextual<E: InteractiveElement>(el: E, seat: ui::Seat, build: Build) -> E {
    let by_key = build.clone();
    el.on_mouse_down(MouseButton::Right, move |event, window, cx| {
        cx.stop_propagation();
        menu_at(event.position, with_marked(&build, window, cx), window, cx)
    })
    .on_key_down(move |event, window, cx| {
        if menu_key(&event.keystroke) {
            cx.stop_propagation();
            menu_by_key(seat.get(), with_marked(&by_key, window, cx), window, cx)
        }
    })
}

/// Words that are marked are what a right click on them is about, whatever they stand in.
fn with_marked(build: &Build, window: &mut Window, cx: &mut App) -> Build {
    let marked = gpui_kit::base::TextSelection::selected_text(window, cx);
    let build = build.clone();
    Rc::new(move |menu, window, cx| {
        let menu = if marked.trim().is_empty() { menu } else { menu.item(copies("Copy selection", marked.clone())).separator() };
        build(menu, window, cx)
    })
}

/// A row that puts something on the clipboard.
pub fn copies(label: &'static str, text: impl Into<String>) -> Item {
    let text = text.into();
    Item::new(label).glyph(i!("copy")).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(text.clone())))
}

/// Where a place can be opened, for a right click on any way to it.
pub fn opens(menu: Menu, route: crate::route::Route) -> Menu {
    let beside = route.clone();
    let menu = menu.item(Item::new("Open in new tab").glyph(i!("arrow-up-right")).on_click(move |_, window, cx| crate::dock::navigate(route.clone(), true, window, cx)));
    if crate::ui::narrow() {
        return menu;
    }
    menu.item(Item::new("Open to the side").glyph(i!("columns-2")).on_click(move |_, window, cx| crate::dock::beside(beside.clone(), crate::dock::Side::Right, window, cx)))
}

/// What a text box offers. The keys do the same, for whoever has them.
pub fn edits(focus: FocusHandle) -> impl Fn(Menu, &mut Window, &mut App) -> Menu + 'static {
    use gpui_kit::component::input;
    move |menu, _, _| {
        let act = |label: &'static str, glyph: Option<Glyph>, keys: &str, action: fn() -> Box<dyn Action>| {
            let focus = focus.clone();
            let item = Item::new(label).keys(keys).on_click(move |_, window, cx| {
                window.focus(&focus, cx);
                focus.dispatch_action(&*action(), window, cx);
            });
            match glyph { Some(glyph) => item.glyph(glyph), None => item }
        };
        menu.item(act("Cut", Some(i!("scissors")), "secondary-x", || Box::new(input::Cut)))
            .item(act("Copy", Some(i!("copy")), "secondary-c", || Box::new(input::Copy)))
            .item(act("Paste", Some(i!("clipboard-list")), "secondary-v", || Box::new(input::Paste)))
            .separator()
            .item(act("Select all", None, "secondary-a", || Box::new(input::SelectAll)))
    }
}
impl<E: InteractiveElement + ParentElement> Contextual for E {
    fn context(self, build: impl Fn(Menu, &mut Window, &mut App) -> Menu + 'static) -> Self {
        let seat = ui::Seat::default();
        let seen = seat.clone();
        contextual(self, seat, Rc::new(build)).child(canvas(move |bounds, _, _| seen.set(bounds), |_, _, _, _| {}).absolute().inset_0())
    }
}

impl Contextual for ui::Button {
    fn context(self, build: impl Fn(Menu, &mut Window, &mut App) -> Menu + 'static) -> Self {
        let seat = ui::Seat::default();
        contextual(self.seated(seat.clone()), seat, Rc::new(build))
    }
}

const PAD: f32 = 6.;
const EDGE: f32 = 8.;
const GAP: f32 = 8.;

/// How high a menu of this height stands, and whether that is up from its control. `from` is the control's top and
/// height, and `seen` the part of the window nothing lies over: a phone's status bar is above it, its keyboard below.
/// A panel stands clear of its control, any other menu starts over it.
fn level(from: (f32, f32), height: f32, seen: (f32, f32), panel: bool, down: bool) -> (f32, bool) {
    let (below, over) = if panel { (from.0 + from.1 + GAP, from.0 - GAP - height) } else { (from.0, from.0 + from.1 - height) };
    let least = seen.0 + EDGE;
    // Only the end it grows towards is asked: a control may itself stand closer to the bar than a menu does.
    let y = if down { if below + height <= seen.1 - EDGE { below } else { over } } else if over >= least { over } else { below };
    (y.clamp(least, (seen.1 - height - EDGE).max(least)), y == over && y != below)
}

impl Floating {
    fn show(&mut self, kind: Kind, from: Bounds<Pixels>, corner: From, round: f32, window: &mut Window, cx: &mut Context<Self>) {
        self.farewell(window, cx);
        // The keys over words a finger has picked would lie over this.
        gpui_kit::base::TextSelection::close_edit_menu(window, cx);
        let last = self.open.take();
        // Whoever had the caret before any of this gets it back after all of it.
        // One on its way out has given it back already, and it may have gone on from there.
        let now = window.focused(cx).filter(|f| !self.focus.contains(f, window));
        let back = last.as_ref().filter(|o| !o.closing).and_then(|o| o.back.clone()).or(now);
        // A finger has no use for the keys, and a caret would bring its keyboard over the dialog.
        let seeks = !matches!(kind, Kind::Menu(_)) && !ui::finger(window);
        let mut open = Open {
            seeks,
            kind,
            from,
            seat: None,
            corner,
            round,
            outline: Outline::new(from),
            radius: Moving::new(round),
            veil: Moving::between(0., 1.),
            dim: Moving::default(),
            ink: Moving::between(0., 1.),
            slide: Moving::default(),
            clock: Clock::default(),
            height: Rc::new(Cell::new(None)),
            closing: false,
            above: false,
            right: false,
            page: Page::new(Vec::new(), true),
            leaving: None,
            typed: (String::new(), Instant::now()),
            back,
        };
        if let Some(last) = last {
            (open.outline, open.radius, open.veil, open.dim) = (last.outline, last.radius, last.veil, last.dim);
            open.veil.to = 1.;
            // A dialog a menu asked for goes back to where that menu came from.
            if matches!(open.kind, Kind::Dialog { .. }) {
                (open.from, open.round, open.seat) = (last.from, last.round, last.seat);
            }
        }
        HELD.set(Some(open.from));
        NAMED.set(if let Kind::View { name, .. } = &open.kind { Some(*name) } else { None });
        self.open = Some(open);
        window.focus(&self.focus, cx);
        self.turn_page(window, cx);
        if let Some(opened) = self.page(window, cx).and_then(|(menu, _)| menu.opened) {
            window.defer(cx, move |window, cx| opened(window, cx));
        }
        cx.notify();
    }

    /// Tell the menu that is open that it is going, once this host is free again.
    fn farewell(&self, window: &mut Window, cx: &mut App) {
        let Some(Kind::Menu(build)) = self.open.as_ref().filter(|o| !o.closing).map(|o| &o.kind) else { return };
        if let Some(closed) = build(Menu::default(), window, cx).closed {
            window.defer(cx, move |window, cx| closed(window, cx));
        }
    }

    fn shut(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.farewell(window, cx);
        let Some(open) = self.open.as_mut().filter(|o| !o.closing) else { return };
        open.closing = true;
        HELD.set(None);
        NAMED.set(None);
        open.ink.to = 0.;
        open.veil.to = 0.;
        let back = open.back.clone();
        let held = self.focus.contains_focused(window, cx);
        if held {
            // Kept by something that is not there any more, the keys would reach nobody: free, Tab starts over.
            match back.filter(|back| back.is_rendered(window)) {
                Some(back) => window.focus(&back, cx),
                None => window.blur(cx),
            }
        }
        cx.notify();
    }

    /// Give the keys to the first field of what has just opened, or else to the key it is about. What is in it
    /// may still be on its way, so it is asked again until the panel `rests`.
    fn seek(&mut self, rests: bool, window: &mut Window, cx: &mut Context<Self>) {
        let own = self.focus.clone();
        let Some(open) = self.open.as_mut().filter(|o| o.seeks && !o.closing) else { return };
        // Whoever opened it, or the reader, has put them somewhere.
        open.seeks = own.is_focused(window) && !lead(&own, window, cx) && !rests;
    }

    fn page(&self, window: &mut Window, cx: &mut App) -> Option<(Menu, Option<Item>)> {
        let open = self.open.as_ref()?;
        let Kind::Menu(build) = &open.kind else { return None };
        let (menu, head) = resolve(build, &open.page.path, window, cx);
        let typed = self.typed(cx);
        Some((menu.answered(&typed, window, cx), head))
    }

    fn typed(&self, cx: &App) -> String {
        self.open.as_ref().and_then(|o| o.page.query.as_ref()).map(|q| q.read(cx).value().trim().to_string()).unwrap_or_default()
    }

    fn needle(&self, cx: &App) -> String {
        self.open.as_ref().and_then(|o| o.page.query.as_ref()).map(|q| q.read(cx).value().trim().to_lowercase()).unwrap_or_default()
    }

    /// A box among the lines of a menu has the caret, so what is typed is for it.
    fn writing(&self, window: &Window, cx: &App) -> bool {
        let among = self.open.as_ref().is_some_and(|o| matches!(o.kind, Kind::Menu(_)) && o.page.query.is_none());
        among && !self.focus.is_focused(window) && self.focus.contains_focused(window, cx)
    }

    /// The lines that can be landed on, in order.
    fn stops(&self, menu: &Menu, cx: &App) -> Vec<usize> {
        let needle = self.needle(cx);
        menu.entries.iter().enumerate().filter(|(_, e)| e.lands(&needle)).map(|(n, _)| n).collect()
    }

    /// Another page of the same panel is on show.
    fn turn_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((menu, _)) = self.page(window, cx) else { return };
        let query = menu.search.clone().map(|hint| {
            let input = cx.new(|cx| InputState::new(window, cx).placeholder(hint));
            cx.subscribe(&input, |this, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change)
                    && let Some(open) = &mut this.open
                {
                    open.page.cursor = None;
                    cx.notify();
                }
            })
            .detach();
            input
        });
        let focus = self.focus.clone();
        let Some(open) = &mut self.open else { return };
        let page = &mut open.page;
        page.query = query.clone();
        // It opens on what is chosen, so the arrows start from there.
        page.cursor = menu.entries.iter().position(|e| e.stop().is_some_and(|i| i.checked == Some(true) && i.after != After::Stay));
        if let Some(at) = page.cursor {
            page.scroll.scroll_to_item(at);
        }
        match query {
            Some(query) => query.update(cx, |q, cx| q.focus(window, cx)),
            None => window.focus(&focus, cx),
        }
    }

    /// Put another page in the place of the one on show, which goes the other way.
    fn turn_to(&mut self, path: Vec<SharedString>, way: f32, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(open) = &mut self.open {
            open.leaving = Some(std::mem::replace(&mut open.page, Page::new(path, false)));
            open.slide = Moving::between(way, 0.);
        }
        self.turn_page(window, cx);
    }

    fn into_page(&mut self, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        let key = self.page(window, cx).and_then(|(menu, _)| menu.entries.get(at)?.stop().map(|i| i.key.clone()));
        let Some(key) = key else { return };
        let Some(mut path) = self.open.as_ref().map(|o| o.page.path.clone()) else { return };
        path.push(key);
        self.turn_to(path, 1., window, cx);
        cx.notify();
    }

    fn out_of_page(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(mut path) = self.open.as_ref().map(|o| o.page.path.clone()) else { return false };
        let Some(key) = path.pop() else { return false };
        self.turn_to(path, -1., window, cx);
        let at = self.page(window, cx).and_then(|(menu, _)| menu.entries.iter().position(|e| e.line().is_some_and(|i| i.key == key)));
        if let Some(open) = &mut self.open {
            open.page.cursor = at;
            if let Some(at) = at {
                open.page.scroll.scroll_to_item(at);
            }
        }
        cx.notify();
        true
    }

    /// Back to the page that led here, or away.
    fn escape(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.out_of_page(window, cx) {
            return;
        }
        if let Some(escaped) = self.page(window, cx).and_then(|(menu, _)| menu.escaped) {
            window.defer(cx, move |window, cx| escaped(window, cx));
        }
        self.shut(window, cx);
    }

    fn walk(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let Some((menu, _)) = self.page(window, cx) else { return };
        let stops = self.stops(&menu, cx);
        let Some(open) = &mut self.open else { return };
        if stops.is_empty() {
            return;
        }
        // Out of a box among the lines and onto them. The one that narrows them has the caret meanwhile.
        let keys = open.page.query.as_ref().map_or_else(|| self.focus.clone(), |query| query.focus_handle(cx));
        window.focus(&keys, cx);
        let now = open.page.cursor.and_then(|c| stops.iter().position(|s| *s == c));
        let last = stops.len() as isize - 1;
        let next = match (now, by) {
            (_, isize::MIN) => 0,
            (_, isize::MAX) => last,
            (None, by) => if by > 0 { 0 } else { last },
            (Some(n), by) => (n as isize + by).rem_euclid(last + 1),
        };
        open.page.cursor = Some(stops[next as usize]);
        open.page.scroll.scroll_to_item(stops[next as usize]);
        cx.notify();
    }

    /// What the Tab key does in a menu: through the controls that something in it draws for itself, and then along
    /// the lines. False where there is no menu, and the key goes from control to control.
    fn tab(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.open.as_ref().is_some_and(|o| matches!(o.kind, Kind::Menu(_))) {
            return false;
        }
        let Some((menu, _)) = self.page(window, cx) else { return false };
        let stops = self.stops(&menu, cx);
        let Some(open) = &self.open else { return false };
        let (cursor, keys) = (open.page.cursor, open.page.query.as_ref().map_or_else(|| self.focus.clone(), |query| query.focus_handle(cx)));
        let from = window.focused(cx);
        let among = from.as_ref().is_some_and(|f| *f != keys && *f != self.focus);
        // Past the last line it comes to the controls again.
        if among || by > 0 && cursor.is_none_or(|c| stops.last() == Some(&c)) {
            if by > 0 { window.focus_next(cx) } else { window.focus_prev(cx) }
            let now = window.focused(cx);
            if now != from && now.is_some_and(|f| f != keys && f != self.focus && self.focus.contains(&f, window)) {
                if let Some(open) = &mut self.open {
                    open.page.cursor = None;
                }
                cx.notify();
                return true;
            }
            window.focus(from.as_ref().unwrap_or(&keys), cx);
        }
        self.walk(by, window, cx);
        true
    }

    /// Left and right on a line of choices or of marks. False where the line has neither.
    fn across(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some((menu, _)) = self.page(window, cx) else { return false };
        let Some(open) = &mut self.open else { return false };
        match open.page.cursor.and_then(|at| menu.entries.get(at)) {
            Some(Entry::Choice { names, on, pick, .. }) if !names.is_empty() => {
                let (pick, to, host) = (pick.clone(), beside(*on, names.len(), by), cx.entity());
                window.defer(cx, move |window, cx| {
                    pick(to, window, cx);
                    host.update(cx, |_, cx| cx.notify());
                });
            }
            Some(Entry::Marks(marks, _)) => {
                open.page.mark = mark_from(marks, open.page.mark, by);
                cx.notify();
            }
            _ => return false,
        }
        true
    }

    /// Do what the line says. The host is let go of first, because what it does may open something.
    fn take(host: &Entity<Self>, at: usize, event: &ClickEvent, window: &mut Window, cx: &mut App) {
        // One on its way out is still drawn, and is no longer there to be pressed.
        let Some((build, path)) = host.read(cx).open.as_ref().filter(|o| !o.closing).and_then(|o| match &o.kind {
            Kind::Menu(build) => Some((build.clone(), o.page.path.clone())),
            _ => None,
        }) else {
            return;
        };
        let typed = host.read(cx).typed(cx);
        let menu = resolve(&build, &path, window, cx).0.answered(&typed, window, cx);
        match menu.entries.get(at) {
            Some(Entry::Page(..)) => host.update(cx, |h, cx| h.into_page(at, window, cx)),
            Some(Entry::Item(item)) if !item.disabled => {
                host.update(cx, |h, cx| match item.after {
                    After::Stay => cx.notify(),
                    After::Back if h.out_of_page(window, cx) => {}
                    _ => h.shut(window, cx),
                });
                if let Some(click) = &item.click {
                    click(event, window, cx);
                }
            }
            Some(Entry::Choice { names, on, pick, .. }) if !names.is_empty() => {
                pick(beside(*on, names.len(), 1), window, cx);
                host.update(cx, |_, cx| cx.notify());
            }
            Some(Entry::Marks(marks, pick)) => {
                let n = mark_from(marks, host.read(cx).open.as_ref().map_or(0, |o| o.page.mark), 0);
                if marks.get(n).is_some_and(|m| m.2) {
                    close(window, cx);
                    pick(n, window, cx);
                }
            }
            _ => {}
        }
    }

    fn enter(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let submit = match self.open.as_ref().map(|o| &o.kind) {
            Some(Kind::Dialog { submit, .. }) => submit.clone(),
            // In a box among the lines it is being done, whatever line the pointer was last on.
            Some(Kind::Menu(_)) if self.writing(window, cx) => return self.shut(window, cx),
            Some(Kind::Menu(_)) => {
                let Some((menu, _)) = self.page(window, cx) else { return };
                // What is typed picks the first it finds.
                let stops = self.stops(&menu, cx);
                let at = self.open.as_ref().and_then(|o| o.page.cursor).filter(|c| stops.contains(c)).or_else(|| (!self.needle(cx).is_empty()).then(|| stops.first().copied()).flatten());
                if let Some(at) = at {
                    let host = cx.entity();
                    window.defer(cx, move |window, cx| Self::take(&host, at, &ClickEvent::default(), window, cx));
                }
                return;
            }
            _ => return,
        };
        if let Some(submit) = submit {
            window.defer(cx, move |window, cx| submit(window, cx));
        }
    }

    fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let menu = matches!(self.open.as_ref().map(|o| &o.kind), Some(Kind::Menu(_)));
        let m = event.keystroke.modifiers;
        if m.control || m.alt || m.platform {
            return;
        }
        match event.keystroke.key.as_str() {
            // A view that has the caret answers this itself. Without it, nothing else would.
            "escape" => self.escape(window, cx),
            // A control in it that has the keys is what they are for. A box to write in says Enter as an action.
            "enter" | "space" if !self.focus.is_focused(window) => return,
            // Held down since before this opened, it would take whatever has just come under it.
            "enter" | "space" if event.is_held => {}
            "enter" => self.enter(window, cx),
            _ if !menu => return,
            // What is typed into a box is for the box.
            key if (self.writing(window, cx) || self.open.as_ref().is_some_and(|o| o.page.query.is_some())) && !matches!(key, "down" | "up") => return,
            "space" => self.enter(window, cx),
            "down" => self.walk(1, window, cx),
            "up" => self.walk(-1, window, cx),
            "home" => self.walk(isize::MIN, window, cx),
            "end" => self.walk(isize::MAX, window, cx),
            "left" => {
                if !self.across(-1, window, cx) {
                    self.out_of_page(window, cx);
                }
            }
            "right" => {
                if !self.across(1, window, cx)
                    && let Some((menu, _)) = self.page(window, cx)
                    && let Some(at) = self.open.as_ref().and_then(|o| o.page.cursor)
                    && matches!(menu.entries.get(at), Some(Entry::Page(..)))
                {
                    self.into_page(at, window, cx);
                }
            }
            letter if letter.chars().count() == 1 => {
                // Typing the start of a line's name goes to it.
                let Some((menu, _)) = self.page(window, cx) else { return };
                let Some(open) = &mut self.open else { return };
                if open.typed.1.elapsed().as_millis() > 700 {
                    open.typed.0.clear();
                }
                // A line may have a key of its own, which takes it at once.
                if let Some(at) = menu.entries.iter().position(|e| e.stop().is_some_and(|i| i.keys == letter)) {
                    open.page.cursor = Some(at);
                    cx.stop_propagation();
                    return self.enter(window, cx);
                }
                open.typed.0 += letter;
                open.typed.1 = Instant::now();
                let start = open.typed.0.to_lowercase();
                if let Some(at) = menu.entries.iter().position(|e| e.stop().is_some_and(|i| i.label.to_lowercase().starts_with(&start))) {
                    open.page.cursor = Some(at);
                    open.page.scroll.scroll_to_item(at);
                    cx.notify();
                }
            }
            _ => return,
        }
        cx.stop_propagation();
    }

    #[allow(clippy::too_many_arguments)]
    fn line(&self, n: usize, item: &Item, more: bool, panel: bool, age: f32, order: usize, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(open) = &self.open else { return Empty.into_any_element() };
        let on = open.page.cursor == Some(n) && !item.disabled;
        let tone = if item.danger { c.destructive } else { c.foreground };
        let quiet = if item.danger { c.destructive } else { c.muted_fg };
        let host = cx.entity();
        // The lines follow one another in, the first few of them: nobody waits for the twentieth.
        let t = if motion::calm() || !open.page.fresh { 1. } else { ui::ease_out(((age - order.min(9) as f32 * 0.016 - 0.02) / 0.28).clamp(0., 1.)) };
        let born = open.page.born;
        let lead = match (&item.lead, item.glyph) {
            (Some(draw), _) => Some(draw(window, cx)),
            (None, Some(glyph)) => Some(icon(glyph, 16., if on { tone } else { quiet }).into_any_element()),
            _ => None,
        };
        let several = item.switch.is_some() || item.after == After::Stay;
        let role = if item.checked.is_none() && item.switch.is_none() { Role::MenuItem } else if several { Role::MenuItemCheckBox } else { Role::MenuItemRadio };
        let ticked = panel.then_some(item.checked).flatten().map(|on| motion::follow(SharedString::from(format!("tick-{}-{n}", open.page.path.join("/"))), if on { 1. } else { 0. }, motion::MORPH, window, cx));
        let trail = item.trail.as_ref().map(|draw| draw(window, cx));
        let (gap, high, name, says) = if panel { (8., if ui::narrow() { 40. } else { 32. }, (14., 20.), (12., 16.)) } else { (10., if item.tall() { 46. } else { 32. }, (13.5, 18.), (12., 16.)) };
        row()
            .id(("line", n))
            .role(role)
            .aria_label(item.label.clone())
            .when_some(item.checked.or(item.switch), |d, on| d.aria_toggled(if on { Toggled::True } else { Toggled::False }))
            .relative()
            .w_full()
            .min_h(px(high))
            .flex_shrink_0()
            .px(px(gap))
            .gap(px(gap))
            .when(panel || item.wrap > 1 || item.detail.len() > 1, |d| d.py(px(6.)))
            .opacity(if item.disabled && !item.waiting { t * 0.5 } else { t })
            .top(px((1. - t) * 6.))
            .when(!item.disabled, |d| d.cursor_pointer())
                    .on_mouse_move(cx.listener(move |this, _: &MouseMoveEvent, _, cx| {
                        if let Some(open) = this.open.as_mut().filter(|o| o.page.cursor != Some(n)) {
                            open.page.cursor = Some(n);
                            cx.notify();
                        }
                    }))
                    .on_click(move |event, window, cx| {
                        cx.stop_propagation();
                        // The second press of a double click lands on whatever has just opened under it.
                        if born.elapsed().as_millis() > 160 {
                            Self::take(&host, n, event, window, cx)
                        }
                    })
            .when(on, |d| d.child(open.page.glider.mark(n)))
            .children(lead)
            .child(
                col()
                    .flex_1()
                    .min_w_0()
                    .child(
                        row()
                            .gap(px(6.))
                            .min_w_0()
                            .child(div().min_w_0().truncate().text_size(px(name.0)).line_height(px(name.1)).text_color(tone).when(item.checked == Some(true) && !panel, |d| d.font_weight(FontWeight::MEDIUM)).child(item.label.clone()))
                            .when_some(item.dot, |d, dot| d.child(div().flex_shrink_0().size(px(6.)).rounded_full().bg(dot))),
                    )
                    .children(item.detail.iter().map(|line| div().map(|d| match item.wrap { 1 => d.truncate(), usize::MAX => d, n => d.line_clamp(n).text_ellipsis() }).when(item.mono, |d| d.font_family(crate::theme::MONO)).text_size(px(says.0)).line_height(px(says.1)).text_color(c.muted_fg).child(line.clone()))),
            )
            .children(trail)
            .when(item.waiting, |d| d.child(ui::skeleton(("waiting", n), 56., 12., c)))
            .when(!item.value.is_empty(), |d| d.child(div().flex_shrink_0().max_w(px(if panel { 136. } else { 150. })).truncate().text_size(px(if panel { 12. } else { 12.5 })).text_color(c.muted_fg).child(item.value.clone())))
            .when(!item.keys.is_empty(), |d| d.child(ui::kbd(item.keys.clone(), c)))
            .when(item.checked == Some(true) && !panel, |d| d.child(icon(i!("check"), 15., c.tint)))
            // It keeps its place when it is off, so the names do not move as it comes and goes.
            .when_some(ticked, |d, t| d.child(row().justify_center().flex_shrink_0().size(px(16.)).opacity(t.clamp(0., 1.)).child(icon(i!("check"), 8. + 8. * t.clamp(0., 1.2), c.foreground))))
            .when_some(item.switch, |d, on| d.child(ui::knob(SharedString::from(format!("knob-{}-{n}", open.page.path.join("/"))), on, window, cx)))
            .when(more, |d| d.child(icon(i!("chevron-right"), if panel { 16. } else { 14. }, c.muted_fg)))
            .into_any_element()
    }

    fn menu(&mut self, c: &Colors, view: f32, window: &mut Window, cx: &mut Context<Self>) -> Option<(f32, bool, AnyElement)> {
        let (menu, head) = self.page(window, cx)?;
        let needle = self.needle(cx);
        let bar = crate::platform::covered(window).0;
        let open = self.open.as_ref()?;
        let age = open.page.born.elapsed().as_secs_f32();
        if age < 0.6 && open.page.fresh && !motion::calm() {
            window.request_animation_frame();
        }
        let (scroll, glider, query) = (open.page.scroll.clone(), open.page.glider.clone(), open.page.query.clone());
        let panel = menu.panel;
        // A settings panel stands clear of the line it came from, which goes on saying what is set.
        let room = if panel {
            let clear = (f32::from(open.from.top()) - bar).max(view - f32::from(open.from.bottom())) - GAP - EDGE;
            clear - crate::theme::scale() * (if head.is_some() { 36. } else { 0. } + if query.is_some() { 42. } else { 0. }) - 2.
        } else { ((view - bar) * 0.62).min(440. * crate::theme::scale()) };
        let danger = open.page.cursor.and_then(|at| menu.entries.get(at)).and_then(Entry::line).is_some_and(|i| i.danger);
        // Every entry keeps its place in the list, so an index means the same thing to the arrows,
        // the pointer and the scroll.
        let mut order = 0;
        let mut found = 0;
        let mut lines: Vec<AnyElement> = Vec::with_capacity(menu.entries.len());
        for (n, entry) in menu.entries.iter().enumerate() {
            let line = match entry {
                Entry::Item(item) | Entry::Page(item, _) if item.found_by(&needle) => {
                    found += 1;
                    self.line(n, item, matches!(entry, Entry::Page(..)), panel, age, order, c, window, cx)
                }
                // A group's name stays while anything of the group is still listed.
                Entry::Section(name) if menu.entries[n + 1..].iter().take_while(|e| !matches!(e, Entry::Section(_))).any(|e| e.line().map_or(needle.is_empty(), |i| i.found_by(&needle))) => {
                    let first = found == 0;
                    div()
                        .flex_shrink_0()
                        .when(!first, |d| d.mt(px(4.)).pt(px(6.)).border_t_1().border_color(c.border))
                        .when(first, |d| d.pt(px(4.)))
                        .when(!name.is_empty(), |d| d.child(div().px(px(8.)).pt(px(4.)).pb(px(4.)).text_size(px(11.)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(name.to_uppercase())))
                        .into_any_element()
                }
                Entry::Note { text, glyph, tint } if needle.is_empty() => row()
                    .items_start()
                    .flex_shrink_0()
                    .gap(px(6.))
                    .px(px(8.))
                    .py(px(6.))
                    .text_size(px(12.))
                    .line_height(px(16.))
                    .text_color(if *tint { c.tint } else { c.muted_fg })
                    .when_some(*glyph, |d, g| d.child(div().pt(px(2.)).child(icon(g, 12., c.muted_fg))))
                    .child(div().flex_1().min_w_0().child(text.clone()))
                    .into_any_element(),
                Entry::Label(label) if needle.is_empty() => div().px(px(10.)).pt(px(if n == 0 { 5. } else { 8. })).pb(px(5.)).text_size(px(11.5)).line_height(px(14.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(label.clone()).into_any_element(),
                Entry::Rule if needle.is_empty() => div().mx(px(10.)).my(px(5.)).h(gpui_kit::px(1.)).bg(c.border).into_any_element(),
                Entry::Choice { label, glyph, names, on, pick } if needle.is_empty() => {
                    let pick = pick.clone();
                    let wide = names.iter().map(|n| n.len()).sum::<usize>() > 14;
                    let title = row().gap(px(10.)).flex_1().when_some(*glyph, |d, g| d.child(icon(g, 16., c.muted_fg))).child(div().text_size(px(13.5)).child(label.clone()));
                    let track = ui::segmented(("choice", n), names.clone(), on.unwrap_or(usize::MAX), move |n, window, cx| pick(n, window, cx)).skip();
                    let base = div().relative().px(px(10.)).py(px(4.)).when(open.page.cursor == Some(n), |d| d.child(glider.mark(n)));
                    if wide { base.child(col().gap(px(6.)).child(title).child(track.fill())).into_any_element() } else { base.child(row().min_h(px(26.)).gap(px(10.)).child(title).child(track)).into_any_element() }
                }
                Entry::Marks(marks, pick) if needle.is_empty() => {
                    let under = (open.page.cursor == Some(n)).then(|| mark_from(marks, open.page.mark, 0));
                    let keys = marks.iter().enumerate().map(|(n, (glyph, name, on))| {
                        let pick = pick.clone();
                        ui::key(("mark", n), glyph, name.clone()).disabled(!on).skip().held(under == Some(n)).on_click(move |_, window, cx| {
                            close(window, cx);
                            pick(n, window, cx)
                        })
                    });
                    row().px(px(4.)).py(px(2.)).gap(px(4.)).children(keys).into_any_element()
                }
                Entry::Body(draw) if needle.is_empty() => div().w_full().flex_shrink_0().child(draw(window, cx)).into_any_element(),
                _ => div().into_any_element(),
            };
            order += 1;
            lines.push(line);
        }
        let width = menu.width.unwrap_or(236.);
        let body = col()
            .w_full()
            .when_some(head, |d, head| {
                if panel {
                    return d.child(
                        row()
                            .px(px(PAD + 2.))
                            .pt(px(PAD + 2.))
                            .gap(px(4.))
                            .child(
                                row()
                                    .id("page-back")
                                    .role(Role::Button)
                                    .aria_label("Back")
                                    .justify_center()
                                    .flex_shrink_0()
                                    .size(px(28.))
                                    .rounded_full()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(c.hover))
                                    .child(icon(i!("chevron-left"), 16., c.muted_fg))
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        cx.stop_propagation();
                                        this.out_of_page(window, cx);
                                    })),
                            )
                            .child(div().flex_1().min_w_0().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(head.label)),
                    );
                }
                d.child(
                    row()
                        .id("page-back")
                        .role(Role::Button)
                        .aria_label("Back")
                        .m(px(PAD))
                        .mb_0()
                        .h(px(30.))
                        .px(px(8.))
                        .gap(px(6.))
                        .rounded(px(10.))
                        .cursor_pointer()
                        .hover(|s| s.bg(c.hover))
                        .child(icon(i!("chevron-left"), 15., c.muted_fg))
                        .child(div().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(head.label))
                        .on_click(cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.out_of_page(window, cx);
                        })),
                )
            })
            .when_some(query, |d, query| {
                if panel {
                    return d.child(row().h(px(36.)).mx(px(PAD)).mt(px(PAD)).px(px(12.)).gap(px(8.)).rounded(px(12.)).bg(c.lift).child(icon(i!("search"), 14., c.muted_fg)).child(div().flex_1().child(Input::new(&query).appearance(false))));
                }
                d.child(row().h(px(38.)).mx(px(PAD)).px(px(10.)).gap(px(8.)).border_b_1().border_color(c.border).child(icon(i!("search"), 15., c.muted_fg)).child(div().flex_1().child(Input::new(&query).appearance(false))))
            })
            .child(
                div()
                    .relative()
                    .overflow_hidden()
                    .child(glider.ground(Ground::new(if danger { c.destructive.opacity(0.1) } else { c.lift }, if panel { 12. } else { 10. })))
                    .child(div().id("lines").role(Role::Menu).flex().flex_col().p(px(PAD)).max_h(gpui_kit::px(room)).overflow_y_scroll().track_scroll(&scroll).children(lines).when(found == 0 && !needle.is_empty() && panel, |d| d.child(div().px(px(8.)).py(px(6.)).text_size(px(12.)).text_color(c.muted_fg).child("No match"))).when(found == 0 && !needle.is_empty() && !panel, |d| {
                        d.child(div().px(px(10.)).py(px(14.)).text_size(px(13.)).text_color(c.muted_fg).child("Nothing by that name"))
                    })),
            );
        Some((width, panel, body.into_any_element()))
    }
}

/// Put the keys on the first field in this box, or else on the key it is about. Says whether there was either.
fn lead(within: &FocusHandle, window: &mut Window, cx: &mut App) -> bool {
    let (mut main, mut grave) = (None, None);
    let mut seen: Vec<FocusHandle> = Vec::new();
    // GPUI hands out the stops of the Tab key one after the other, and only the last of them is told.
    loop {
        window.focus_next(cx);
        let Some(now) = window.focused(cx).filter(|f| f != within && within.contains(f, window) && !seen.contains(f)) else { break };
        let stack = window.context_stack();
        if stack.iter().any(|c| c.contains("Input")) {
            return true;
        }
        let own = |name: &str| stack.last().is_some_and(|c| c.contains(name));
        if own(ui::MAIN) {
            main.get_or_insert(now.clone());
        } else if own(ui::GRAVE) {
            grave.get_or_insert(now.clone());
        }
        seen.push(now);
    }
    let found = main.or(grave);
    window.focus(found.as_ref().unwrap_or(within), cx);
    found.is_some()
}

/// The page a path leads to and the line that led there, built afresh so it says what is true now.
fn resolve(build: &Build, path: &[SharedString], window: &mut Window, cx: &mut App) -> (Menu, Option<Item>) {
    let mut menu = build(Menu::default(), window, cx);
    let mut head = None;
    for step in path {
        let Some((item, build)) = menu.entries.iter().find_map(|e| match e {
            Entry::Page(item, build) if item.key == *step => Some((item.clone(), build.clone())),
            _ => None,
        }) else {
            break;
        };
        let (panel, width) = (menu.panel, menu.width);
        menu = build(Menu { panel, width: width.filter(|_| panel), ..Default::default() }, window, cx);
        head = Some(item);
    }
    (menu, head)
}

impl Render for Floating {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let top = self.top(window, cx);
        div().absolute().inset_0().child(self.sheets.clone()).child(top)
    }
}

impl Floating {
    fn top(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let c = colors(cx);
        let view = crate::platform::room(window);
        let (vw, vh) = (f32::from(view.width), f32::from(view.height));
        // The page goes on under a phone's status bar. What opens over it does not.
        let bar = crate::platform::covered(window).0;
        let scale = crate::theme::scale();
        if let Some(open) = &mut self.open
            && let Some(seat) = &open.seat
        {
            // Only its place: what it says, and so its width, may change with what is picked here.
            open.from.origin = seat.get().origin;
        }
        let kind = self.open.as_ref().map(|o| o.kind.clone());
        let own_keys = matches!(kind, Some(Kind::View { .. }));
        let lines = matches!(kind, Some(Kind::Menu(_)));
        // A dialog that Enter does nothing for leaves it to the box that is written in.
        let enters = lines || matches!(kind, Some(Kind::Dialog { submit: Some(_), .. }));
        let mut panel = false;
        let (width, dialog, body) = match kind {
            None => return div(),
            Some(Kind::Menu(_)) => match self.menu(&c, vh, window, cx) {
                Some((width, roomy, body)) => {
                    panel = roomy;
                    (width, false, body)
                }
                None => return div(),
            },
            Some(Kind::Dialog { width, draw, .. }) => (width, true, div().id("dialog").role(Role::Dialog).w_full().max_h(gpui_kit::px(vh - bar - 48.)).overflow_y_scroll().p(px(20.)).child(draw(window, cx)).into_any_element()),
            Some(Kind::View { width, view, hung, .. }) => (width, !hung, div().w_full().max_h(gpui_kit::px(vh - bar - 48.)).child(view).into_any_element()),
        };
        // The page that was turned away from, drawn once more where it stood.
        let gone = match self.open.as_mut().and_then(|o| o.leaving.take().filter(|_| !o.closing && !o.slide.resting() && !motion::calm())) {
            Some(mut page) => {
                if let Some(open) = &mut self.open {
                    std::mem::swap(&mut open.page, &mut page);
                }
                let drawn = self.menu(&c, vh, window, cx);
                if let Some(open) = &mut self.open {
                    std::mem::swap(&mut open.page, &mut page);
                    open.leaving = Some(page);
                }
                drawn.map(|(width, _, body)| ((width * scale).min(vw - EDGE * 2.), body))
            }
            None => None,
        };
        let host = div()
            .id("float")
            .key_context("Floating")
            .on_key_down(cx.listener(Self::key))
            .on_action(cx.listener(|this, _: &NextLine, window, cx| if !this.tab(1, window, cx) { cx.propagate() }))
            .on_action(cx.listener(|this, _: &PreviousLine, window, cx| if !this.tab(-1, window, cx) { cx.propagate() }))
            // A box that is being typed in answers these itself unless it is asked first.
            .when(lines, |d| {
                d.capture_action(cx.listener(|this, _: &input::MoveUp, window, cx| {
                    this.walk(-1, window, cx);
                    cx.stop_propagation();
                }))
                .capture_action(cx.listener(|this, _: &input::MoveDown, window, cx| {
                    this.walk(1, window, cx);
                    cx.stop_propagation();
                }))
            })
            .when(!own_keys, |d| {
                d.capture_action(cx.listener(|this, _: &input::Escape, window, cx| {
                    this.escape(window, cx);
                    cx.stop_propagation();
                }))
            })
            .when(enters, |d| {
                d.capture_action(cx.listener(|this, _: &input::Enter, window, cx| {
                    this.enter(window, cx);
                    cx.stop_propagation();
                }))
            });
        let Some(open) = &mut self.open else { return div() };
        let width = (width * scale).min(vw - EDGE * 2.);
        let seconds = open.clock.tick();
        let from = motion::frame_of(open.from);
        if let Some(height) = open.height.get() {
            let end = if open.closing {
                from
            } else if dialog {
                [(vw - width) / 2., bar + if own_keys { ((vh - bar) * 0.12).min(vh - bar - height - EDGE).max(EDGE) } else { ((vh - bar - height) * 0.42).max(24.) }, width, height]
            } else {
                let room = |at: f32, size: f32, whole: f32| at >= EDGE && at + size <= whole - EDGE;
                let (left, right) = (from[0], from[0] + from[2] - width);
                let x = if matches!(open.corner, From::TopLeft | From::BottomLeft) { if room(left, width, vw) { left } else { right } } else if room(right, width, vw) { right } else { left };
                let down = matches!(open.corner, From::TopLeft | From::TopRight);
                let (y, above) = level((from[1], from[3]), height, (bar, vh), panel, down);
                (open.above, open.right) = (above, x == right && x != left);
                [x.clamp(EDGE, (vw - width - EDGE).max(EDGE)), y, width, height]
            };
            open.outline.go(motion::whole(end, window), seconds, if open.closing { SHUT } else { OPEN });
            open.radius.to = if open.closing { open.round } else if dialog { 20. } else if panel { 18. } else { 16. };
            open.radius.step(seconds, if open.closing { SHUT } else { OPEN }, 0.2);
            open.dim.to = if dialog && !open.closing { 1. } else { 0. };
            open.dim.step(seconds, if open.closing { Feel(0.24, 1.) } else { DIM }, 0.01);
            open.veil.step(seconds, if open.closing { Feel(0.24, 1.) } else { Feel(0.1, 1.) }, 0.01);
            open.ink.step(seconds, if open.closing { Feel(0.12, 1.) } else { Feel(0.3, 1.) }, 0.01);
            open.slide.step(seconds, GLIDE, 0.01);
        }
        let still = open.outline.resting() && [&open.radius, &open.veil, &open.dim, &open.ink, &open.slide].into_iter().all(Moving::resting);
        if !still || open.height.get().is_none() {
            window.request_animation_frame();
        } else {
            open.clock.stop();
        }
        if open.closing && open.veil.at < 0.02 && open.dim.at < 0.02 {
            self.open = None;
            return div();
        }
        if open.seeks && !open.closing {
            // What is in it can be found once it has been drawn.
            let host = cx.entity();
            window.defer(cx, move |window, cx| host.update(cx, |host, cx| host.seek(still, window, cx)));
        }
        let raw = gpui_kit::px;
        let [x, y, w, h] = open.outline.at();
        let (veil, ink, slide, closing) = (open.veil.at.clamp(0., 1.), open.ink.at.clamp(0., 1.), open.slide.at, open.closing);
        let (above, right, dim) = (open.above, open.right, open.dim.at.clamp(0., 1.));
        let turned = (1. - slide.abs()).clamp(0., 1.);
        let known = open.height.clone();
        let (seat, from) = (open.seat.clone().filter(|_| !closing), open.from.origin);
        let measure = canvas(
            move |bounds, window, _| {
                // The page has been laid out by now, and its control may have gone on since this was drawn.
                if let Some(now) = seat.as_ref().map(|seat| seat.get()).filter(|now| now.origin != from) {
                    HELD.set(Some(now));
                    window.request_animation_frame();
                }
                let height = f32::from(bounds.size.height);
                if known.get().is_none_or(|h| (h - height).abs() > 0.4) {
                    known.set(Some(height));
                    window.request_animation_frame();
                }
            },
            |_, _, _, _| {},
        );
        let scrim = dim * if c.dark { 0.5 } else { 0.22 };
        // A dialog opens from its middle, a menu from the corner it hangs by.
        let layer = move |width: f32, shift: f32| {
            div().absolute().w(raw(width - 2.)).map(|d| if above { d.bottom_0() } else { d.top_0() }).map(|d| {
                if dialog {
                    d.left(raw((w - width) / 2.))
                } else if right {
                    d.right(px(-shift))
                } else {
                    d.left(px(shift))
                }
            })
        };
        let gone = gone.map(|(width, body)| {
            // It is out of the way before the one that comes can be read, and is not there to be pressed.
            let way = if slide < 0. { 1. } else { -1. };
            layer(width, way * turned * 28.).id("leaving").opacity(ink * (1. - turned * 2.).clamp(0., 1.)).child(body).child(div().absolute().inset_0().occlude())
        });
        div()
            .absolute()
            .inset_0()
            .when(!closing, |d| {
                d.child(
                    div()
                        .id("float-back")
                        .absolute()
                        .inset_0()
                        .occlude()
                        .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.shut(window, cx)
                        }))
                        .on_mouse_down(MouseButton::Right, cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.shut(window, cx)
                        })),
                )
            })
            .when(scrim > 0., |d| d.child(ui::haze(dim)).child(div().absolute().inset_0().bg(c.scrim.opacity(scrim))))
            .child(
                host
                    .absolute()
                    .left(raw(x))
                    .top(raw(y))
                    .w(raw(w))
                    .h(raw(h))
                    .when(!closing, |d| d.occlude())
                    .rounded(px(open.radius.at.max(0.).min(h.min(w) / 2. + 2.)))
                    .border_1()
                    .border_color(c.rim)
                    .bg(c.popover)
                    .shadow(ui::shadow_float(&c))
                    .opacity(veil)
                    .overflow_hidden()
                    .when(!closing, |d| d.on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation()))
                    .children(gone)
                    .child(
                        layer(width, slide * 28.)
                            .opacity(ink * (turned * 1.4).min(1.))
                            .child(measure.absolute().inset_0())
                            .child(body),
                    )
                    // The Tab key goes round in it for as long as it is open.
                    .focus_trap("float", &self.focus),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn shape(menu: &Menu) -> String {
        menu.entries.iter().map(|e| match e { Entry::Label(_) => 'l', Entry::Rule => '-', Entry::Section(_) => 's', Entry::Note { .. } => 'n', Entry::Item(_) => 'i', Entry::Page(..) => 'p', Entry::Choice { .. } => 'c', Entry::Marks(..) => 'm', Entry::Body(_) => 'b' }).collect()
    }

    #[test]
    fn a_menu_keeps_clear_of_the_status_bar_and_of_the_keyboard() {
        let seen = (40., 800.);
        // Under its control where there is room, and up from it where there is not.
        assert_eq!(level((60., 36.), 300., seen, false, true), (60., false));
        assert_eq!(level((700., 36.), 300., seen, false, true), (436., true));
        assert_eq!(level((700., 36.), 300., seen, true, false), (392., true));
        // As tall as what is over its control, a panel stops below the bar.
        assert_eq!(level((700., 36.), 644., seen, true, false), (48., true));
        // The keys at the top of a phone's page are closer to the bar than a menu may be. It still hangs down from them.
        assert_eq!(level((46., 36.), 300., seen, false, true), (48., false));
        // Taller than all there is: its top is what can be read.
        assert_eq!(level((400., 36.), 900., seen, false, true).0, 48.);
    }

    #[test]
    fn a_rule_stands_between_two_things_and_never_alone() {
        let item = || Item::new("One");
        assert_eq!(shape(&Menu::default().separator().item(item()).separator().separator().item(item())), "i-i");
    }

    #[test]
    fn what_is_typed_finds_a_line_by_its_name_or_what_it_says_about_itself() {
        let item = Item::new("Meridian Large").detail("Workbench");
        assert!(item.found_by("") && item.found_by("large") && item.found_by("bench"));
        assert!(!item.found_by("small"));
    }

    #[test]
    fn the_arrows_only_land_on_what_can_be_taken() {
        let menu = Menu::default().label("Show").item(Item::new("All")).separator().page(Item::new("More"), |m, _, _| m).choice(None, "Sort", vec!["A".into()], None, |_, _, _| {});
        let menu = menu.item(Item::new("Locked").disabled(true));
        let lands: Vec<usize> = menu.entries.iter().enumerate().filter(|(_, e)| e.stop().is_some()).map(|(n, _)| n).collect();
        assert_eq!(lands, [1, 3]);
    }

    #[test]
    fn choices_go_round_and_marks_pass_over_what_cannot_be_taken() {
        assert_eq!((beside(Some(2), 3, 1), beside(Some(0), 3, -1), beside(None, 3, 1), beside(None, 3, -1)), (0, 2, 0, 2));
        let marks = [false, true, false, true].map(|on| (i!("x"), SharedString::default(), on));
        assert_eq!([(0, 0), (1, 1), (3, 1), (1, -1)].map(|(at, by)| mark_from(&marks, at, by)), [1, 3, 1, 3]);
    }

    #[test]
    fn the_menu_key_is_spelled_three_ways() {
        let opens = |keys: &'static str| menu_key(&Keystroke::parse(keys).unwrap());
        assert!(opens("shift-f10") && opens("menu") && opens("contextmenu"));
        assert!(!opens("f10") && !opens("ctrl-shift-f10") && !opens("shift-menu"));
    }

    type Said = Rc<std::cell::RefCell<Vec<String>>>;

    /// A page with one key on it, and what opens over it.
    struct Stage {
        host: Entity<Floating>,
        said: Said,
    }

    impl Render for Stage {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let said = self.said.clone();
            let row = div().w(px(200.)).context(|menu, _, _| menu.item(Item::new("Rename")));
            div().size_full().child(row.child(ui::button("behind", "Behind").on_click(move |_, _, _| said.borrow_mut().push("behind".into())))).child(self.host.clone())
        }
    }

    fn stage(cx: &mut gpui_kit::TestAppContext) -> (Said, &mut gpui_kit::VisualTestContext) {
        let host = cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            init(cx)
        });
        let said = Said::default();
        let own = said.clone();
        let (_, cx) = cx.add_window_view(move |window, cx| {
            let page = cx.new(|_| Stage { host, said: own });
            gpui_kit::base::Root::new(page, window, cx)
        });
        cx.update(|window, _| window.activate_window());
        cx.run_until_parked();
        cx.update(|window, cx| window.focus_next(cx));
        cx.run_until_parked();
        (said, cx)
    }

    /// A page whose key stands as far down as it is told.
    struct Sinking {
        host: Entity<Floating>,
        down: Rc<Cell<f32>>,
    }

    impl Render for Sinking {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let key = ui::button("opens", "Opens").menu(|menu, _, _| menu.item(Item::new("Rename")));
            div().size_full().child(div().h(gpui_kit::px(self.down.get()))).child(row().child(key)).child(self.host.clone())
        }
    }

    #[gpui_kit::test]
    fn a_menu_goes_with_its_control_when_that_moves(cx: &mut gpui_kit::TestAppContext) {
        let host = cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            init(cx)
        });
        let down = Rc::new(Cell::new(40.));
        let (own, told) = (host.clone(), down.clone());
        let (_, cx) = cx.add_window_view(move |window, cx| {
            let page = cx.new(|_| Sinking { host: own, down: told });
            gpui_kit::base::Root::new(page, window, cx)
        });
        cx.update(|window, _| window.activate_window());
        cx.run_until_parked();
        cx.update(|window, cx| window.focus_next(cx));
        cx.run_until_parked();
        press(cx, "enter");
        let top = |cx: &mut gpui_kit::VisualTestContext| host.read_with(cx, |host, _| host.open.as_ref().map(|open| f32::from(open.from.top())));
        assert_eq!(top(cx), Some(40.));
        down.set(300.);
        // One frame moves the key, and the next one the menu.
        for _ in 0..2 {
            cx.update(|window, _| window.refresh());
            cx.run_until_parked();
        }
        assert_eq!(top(cx), Some(300.));
        assert_eq!(HELD.get().map(|held| f32::from(held.top())), Some(300.));
    }

    /// Each key goes down and comes up again, which is when a control is clicked.
    fn press(cx: &mut gpui_kit::VisualTestContext, keys: &'static str) {
        for key in keys.split(' ') {
            cx.simulate_keystrokes(key);
            cx.simulate_event(KeyUpEvent { keystroke: Keystroke::parse(key).unwrap() });
            cx.run_until_parked();
        }
    }

    #[gpui_kit::test]
    fn a_dialog_opens_on_its_key_keeps_the_tab_key_and_gives_the_keyboard_back(cx: &mut gpui_kit::TestAppContext) {
        let (said, cx) = stage(cx);
        let (no, yes, enter) = (said.clone(), said.clone(), said.clone());
        cx.update(|window, cx| {
            let submit: Rc<dyn Fn(&mut Window, &mut App)> = Rc::new(move |_, _| enter.borrow_mut().push("submit".into()));
            dialog(400., Some(submit), move |_, _| {
                let (no, yes) = (no.clone(), yes.clone());
                row().child(ui::button("no", "No").on_click(move |_, _, _| no.borrow_mut().push("no".into()))).child(ui::button("yes", "Yes").look(ui::Look::Primary).on_click(move |_, _, _| yes.borrow_mut().push("yes".into()))).into_any_element()
            }, window, cx)
        });
        cx.run_until_parked();
        // Enter is the key's that has the keyboard, and never the dialog's as well.
        press(cx, "enter tab enter tab enter shift-tab enter");
        assert_eq!(*said.borrow(), ["yes", "no", "yes", "no"]);
        press(cx, "escape enter");
        assert_eq!(said.borrow().last().map(String::as_str), Some("behind"));
        assert_eq!(said.borrow().len(), 5);
    }

    #[gpui_kit::test]
    fn the_tab_key_and_the_arrows_go_along_the_lines_of_a_menu(cx: &mut gpui_kit::TestAppContext) {
        let (said, cx) = stage(cx);
        let own = said.clone();
        let build: Build = Rc::new(move |menu, _, _| {
            let (one, two, sort) = (own.clone(), own.clone(), own.clone());
            menu.item(Item::new("One").on_click(move |_, _, _| one.borrow_mut().push("one".into())))
                .choice(None, "Sort", vec!["A".into(), "B".into()], Some(0), move |n, _, _| sort.borrow_mut().push(format!("sort {n}")))
                .item(Item::new("Two").on_click(move |_, _, _| two.borrow_mut().push("two".into())))
        });
        cx.update(|window, cx| menu_at(point(px(20.), px(20.)), build, window, cx));
        cx.run_until_parked();
        press(cx, "tab down right enter tab shift-tab tab enter");
        assert_eq!(*said.borrow(), ["sort 1", "sort 1", "two"]);
    }

    #[gpui_kit::test]
    fn the_menu_key_opens_the_menu_of_the_row_the_keyboard_is_in(cx: &mut gpui_kit::TestAppContext) {
        let (said, cx) = stage(cx);
        assert!(!busy());
        press(cx, "shift-f10");
        assert!(busy());
        press(cx, "escape");
        assert!(!busy());
        press(cx, "enter");
        assert_eq!(*said.borrow(), ["behind"]);
    }

    struct Held {
        clicks: Rc<Cell<usize>>,
        menu: bool,
    }

    impl Render for Held {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let clicks = self.clicks.clone();
            div().id("held").size_full().on_click(move |_, _, _| clicks.set(clicks.get() + 1)).when(self.menu, |d| d.tooltip(ui::tip_of("Its whole name")).context(|menu, _, _| menu.item(Item::new("Rename"))))
        }
    }

    #[gpui_kit::test]
    fn a_held_finger_opens_the_menu_and_does_not_press_what_it_is_on(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::init(cx);
            crate::theme::apply(None, cx);
            init(cx);
        });
        for menu in [false, true] {
            let clicks = Rc::new(Cell::new(0));
            let (_, cx) = cx.add_window_view(|_, _| Held { clicks: clicks.clone(), menu });
            let at = point(gpui_kit::px(50.), gpui_kit::px(50.));
            let touch = |phase| TouchEvent { id: TouchId(1), phase, position: at, predicted_position: None, force: None };
            cx.simulate_event(touch(TouchPhase::Started));
            cx.executor().advance_clock(std::time::Duration::from_millis(501));
            cx.run_until_parked();
            assert_eq!(busy(), menu);
            cx.simulate_event(touch(TouchPhase::Ended));
            assert_eq!(clicks.get(), usize::from(!menu));
        }
    }

    #[test]
    fn a_switch_keeps_the_menu_open_and_a_choice_of_one_does_not() {
        assert!(Item::new("Ages").switch(true).after == After::Stay);
        assert!(Item::new("Date").checked(true).after == After::Close);
    }
}
