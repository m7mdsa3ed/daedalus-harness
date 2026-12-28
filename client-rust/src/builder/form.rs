//! What the panels are filled in with. A control is told what it holds each time it is drawn and
//! says what was typed; the box it is typed in is kept under the control's own name.

use super::{bits::hint, ink::Ink};
use crate::{
    chips::press,
    float::{Item, Menu},
    i,
    theme::{MONO, px},
    ui::{self, Button, Dim, Look, blend, col, icon, row},
};
use gpui_kit::{
    component::input::{self, InputEvent, InputState, Textarea, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use std::{cell::RefCell, rc::Rc};

pub type Said = Rc<dyn Fn(String, &mut Window, &mut App)>;

type Heard = Rc<RefCell<Said>>;

pub struct Line {
    pub input: Entity<InputState>,
    last: String,
    heard: Heard,
    _sub: Subscription,
}

pub struct Page {
    pub input: Entity<TextareaState>,
    last: String,
    heard: Heard,
    _sub: Subscription,
}

/// Options of a line or a page of text.
#[derive(Clone, Default)]
pub struct Style {
    pub hint: SharedString,
    pub mono: bool,
    pub small: bool,
    pub bad: bool,
    pub locked: bool,
    pub secret: bool,
    /// Lines a page starts with, and at most has.
    pub rows: (usize, usize),
}

impl Style {
    pub fn hint(words: impl Into<SharedString>) -> Self {
        Self { hint: words.into(), rows: (2, 12), ..Default::default() }
    }
    pub fn mono(mut self) -> Self {
        self.mono = true;
        self
    }
    pub fn small(mut self) -> Self {
        self.small = true;
        self
    }
    pub fn bad(mut self, on: bool) -> Self {
        self.bad = on;
        self
    }
    pub fn locked(mut self, on: bool) -> Self {
        self.locked = on;
        self
    }
    pub fn rows(mut self, least: usize, most: usize) -> Self {
        self.rows = (least, most);
        self
    }
}

/// The frame of a box that is written in.
pub fn frame(focused: bool, look: &Style, ink: &Ink) -> Div {
    let c = &ink.c;
    let line = if look.bad { c.destructive.opacity(0.7) } else if focused { c.tint } else { ink.field_line };
    div()
        .w_full()
        .min_w_0()
        .rounded(px(8.))
        .border_1()
        .border_color(line)
        .bg(if look.locked { blend(ink.field, c.muted, 0.6) } else { ink.field })
        .when(focused, |d| d.shadow(vec![BoxShadow::new(px(0.), px(0.), ink.accent_soft).spread_radius(px(3.))]))
}

fn size_of(look: &Style) -> f32 {
    match (look.mono, look.small) {
        (true, _) => 12.,
        (_, true) => 12.5,
        _ => 13.,
    }
}

/// The box of one line, kept under its key and told what it holds.
fn line_box(key: &SharedString, value: &str, look: &Style, said: Said, window: &mut Window, cx: &mut App) -> Entity<InputState> {
    let (first, words, secret) = (value.to_string(), look.hint.clone(), look.secret);
    let state = window.use_keyed_state(key.clone(), cx, |window, cx| {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(words).masked(secret).default_value(first.clone()));
        let heard: Heard = Rc::new(RefCell::new(Rc::new(|_, _, _| {})));
        let sub = cx.subscribe_in(&input, window, |this: &mut Line, input, e: &InputEvent, window, cx| {
            if matches!(e, InputEvent::Change) {
                let now = input.read(cx).value().to_string();
                if now != this.last {
                    this.last = now.clone();
                    let said = this.heard.borrow().clone();
                    window.defer(cx, move |window, cx| said(now, window, cx));
                }
            }
        });
        Line { input, last: first, heard, _sub: sub }
    });
    let (input, stale) = {
        let s = state.read(cx);
        *s.heard.borrow_mut() = said;
        (s.input.clone(), s.last != value)
    };
    if stale {
        state.update(cx, |s, _| s.last = value.to_string());
        input.update(cx, |i, cx| i.set_value(value.to_string(), window, cx));
    }
    input
}

/// Put the caret in a line that has just been drawn.
pub fn focus_line(key: impl Into<SharedString>, window: &mut Window, cx: &mut App) {
    let blank = line_box(&key.into(), "", &Style::default(), Rc::new(|_, _, _| {}), window, cx);
    window.defer(cx, move |window, cx| blank.update(cx, |i, cx| i.focus(window, cx)));
}

/// The same for several lines.
fn page_box(key: &SharedString, value: &str, look: &Style, said: Said, window: &mut Window, cx: &mut App) -> Entity<TextareaState> {
    let (first, words, rows) = (value.to_string(), look.hint.clone(), look.rows);
    let state = window.use_keyed_state(key.clone(), cx, |window, cx| {
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(rows.0.max(1), rows.1.max(rows.0).max(1)).placeholder(words).default_value(first.clone()));
        let heard: Heard = Rc::new(RefCell::new(Rc::new(|_, _, _| {})));
        let sub = cx.subscribe_in(&input, window, |this: &mut Page, input, e: &InputEvent, window, cx| {
            if matches!(e, InputEvent::Change) {
                let now = input.read(cx).value().to_string();
                if now != this.last {
                    this.last = now.clone();
                    let said = this.heard.borrow().clone();
                    window.defer(cx, move |window, cx| said(now, window, cx));
                }
            }
        });
        Page { input, last: first, heard, _sub: sub }
    });
    let (input, stale) = {
        let s = state.read(cx);
        *s.heard.borrow_mut() = said;
        (s.input.clone(), s.last != value)
    };
    if stale {
        state.update(cx, |s, _| s.last = value.to_string());
        input.update(cx, |i, cx| i.set_value(value.to_string(), window, cx));
    }
    input
}

/// One line to write in.
pub fn line(key: impl Into<SharedString>, value: &str, look: Style, said: Said, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let key: SharedString = key.into();
    let input = line_box(&key, value, &look, said, window, cx);
    let focused = input.focus_handle(cx).is_focused(window);
    frame(focused, &look, ink)
        .id(key)
        .child(input::Input::new(&input).appearance(false).disabled(look.locked).when(look.secret, |i| i.mask_toggle()).h(px(if look.small { 30. } else { 34. })).text_size(px(size_of(&look))).when(look.mono, |i| i.font_family(MONO)))
        .into_any_element()
}

/// Several lines, as many as there are.
pub fn page(key: impl Into<SharedString>, value: &str, look: Style, said: Said, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let key: SharedString = key.into();
    let input = page_box(&key, value, &look, said, window, cx);
    let focused = input.focus_handle(cx).is_focused(window);
    frame(focused, &look, ink).id(key).py(px(3.)).child(Textarea::new(&input).appearance(false).disabled(look.locked).text_size(px(size_of(&look))).when(look.mono, |i| i.font_family(MONO))).into_any_element()
}

/// Words that are changed in their place. They look like the words they are until the caret is in them.
#[allow(clippy::too_many_arguments)]
pub fn plain(key: impl Into<SharedString>, value: &str, says: String, title: bool, said: Said, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let key: SharedString = key.into();
    let c = ink.c;
    let look = Style::hint(says).rows(1, 8);
    let (field, focused) = if title {
        let input = line_box(&key, value, &look, said, window, cx);
        let focused = input.focus_handle(cx).is_focused(window);
        (input::Input::new(&input).appearance(false).h(px(26.)).px(px(0.)).text_size(px(16.)).font_weight(FontWeight::SEMIBOLD).into_any_element(), focused)
    } else {
        let input = page_box(&key, value, &look, said, window, cx);
        let focused = input.focus_handle(cx).is_focused(window);
        (Textarea::new(&input).appearance(false).p(px(0.)).text_size(px(13.)).line_height(px(18.)).into_any_element(), focused)
    };
    // The frame stands out into the margin, so the words stay in line with the rest.
    div()
        .id(key)
        .mx(px(-6.))
        .px(px(6.))
        .py(px(if title { 0. } else { 3. }))
        .rounded(px(7.))
        .border_1()
        .border_color(if focused { c.tint } else { c.foreground.opacity(0.) })
        .map(|d| if focused { d.bg(ink.field) } else { d.hover(move |s| s.border_color(ink.field_line)) })
        .child(field)
        .into_any_element()
}

/// One of several, said as a button that opens the list.
#[derive(Clone)]
pub struct Choice {
    pub value: String,
    pub label: SharedString,
    pub detail: SharedString,
    /// A dot of its own colour before it.
    pub tone: Option<Hsla>,
}

impl Choice {
    pub fn new(value: impl Into<String>, label: impl Into<SharedString>) -> Self {
        Self { value: value.into(), label: label.into(), detail: "".into(), tone: None }
    }
    pub fn tone(mut self, tone: Hsla) -> Self {
        self.tone = Some(tone);
        self
    }
    pub fn detail(mut self, words: impl Into<SharedString>) -> Self {
        self.detail = words.into();
        self
    }
}

pub fn choose(key: impl Into<SharedString>, value: &str, hint: &str, choices: Vec<Choice>, look: Style, said: Said, ink: &Ink) -> AnyElement {
    let c = ink.c;
    let on = choices.iter().find(|x| x.value == value);
    let named = on.map(|x| x.label.clone()).or((!value.is_empty()).then(|| value.to_string().into()));
    let empty = named.is_none();
    let now = value.to_string();
    let dot = |tone: Hsla| div().flex_shrink_0().size(px(8.)).rounded_full().bg(tone);
    let face = row().w_full().gap(px(6.)).children(on.and_then(|x| x.tone).map(dot)).child(div().flex_1().min_w_0().truncate().text_left().text_size(px(size_of(&look))).font_weight(FontWeight::NORMAL).when(look.mono, |d| d.font_family(MONO)).text_color(if empty { c.muted_fg } else { c.foreground }).child(named.unwrap_or(hint.to_string().into()))).child(icon(i!("chevrons-up-down"), 13., c.muted_fg));
    Button::new(key.into())
        .look(Look::Outline)
        .content(face)
        .w_full()
        .h(px(if look.small { 32. } else { 36. }))
        .px(px(12.))
        .rounded(px(8.))
        .bg(ink.field)
        .border_color(if look.bad { c.destructive.opacity(0.7) } else { ink.field_line })
        .disabled(look.locked)
        .menu(move |menu: Menu, _, _| {
            let menu = if choices.len() > 9 { menu.search("Find one") } else { menu };
            choices.iter().fold(menu.width(300.), |menu, x| {
                let (said, value) = (said.clone(), x.value.clone());
                let item = Item::new(x.label.clone()).known_as(x.value.clone()).find(x.value.clone()).detail(x.detail.clone()).checked(x.value == now).on_click(move |_, window, cx| said(value.clone(), window, cx));
                menu.item(match x.tone {
                    Some(tone) => item.lead(move |_, _| row().size(px(16.)).justify_center().child(dot(tone)).into_any_element()),
                    None => item,
                })
            })
        })
        .into_any_element()
}

/// The parts of a panel: a name, what it is about, and what is in it.
pub fn section(title: impl Into<SharedString>, about: impl Into<SharedString>, action: Option<AnyElement>, ink: &Ink) -> Div {
    let about: SharedString = about.into();
    col().w_full().min_w_0().p(px(16.)).gap(px(12.)).child(
        col()
            .gap(px(4.))
            .child(row().min_h(px(24.)).gap(px(8.)).child(div().text_size(px(13.)).line_height(px(20.)).font_weight(FontWeight::SEMIBOLD).child(title.into())).child(div().flex_1()).children(action))
            .when(!about.is_empty(), |d| d.child(hint(about, ink).line_height(px(18.)))),
    )
}

/// A control under its name, with what it is for under it.
pub fn labelled(name: impl Into<SharedString>, control: impl IntoElement) -> Div {
    col().min_w_0().gap(px(6.)).child(div().text_size(px(13.)).line_height(px(18.)).font_weight(FontWeight::MEDIUM).child(name.into())).child(control)
}

/// Quiet words that do something.
pub fn quiet(id: impl Into<ElementId>, words: impl Into<SharedString>, ink: &Ink, click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static) -> Stateful<Div> {
    let c = ink.c;
    press::stop(div().id(id), &c).role(Role::Button).rounded(px(4.)).flex_shrink_0().text_size(px(12.)).line_height(px(18.)).text_color(c.muted_fg).cursor_pointer().hover(move |s| s.text_color(c.foreground)).child(words.into()).on_click(move |e, window, cx| {
        cx.stop_propagation();
        click(e, window, cx)
    })
}

/// How something stands, as a dot and a word.
pub fn pill(words: impl Into<SharedString>, status: &str, ink: &Ink) -> Div {
    let c = &ink.c;
    let tone = match status {
        "active" | "completed" | "done" | "answered" => c.success,
        "dry_run" => ink.cat("flow"),
        "paused" | "draining" => c.warning,
        "failed" => c.destructive,
        "running" | "waiting" | "pending" => c.foreground,
        _ => ink.soft,
    };
    row().flex_shrink_0().h(px(20.)).px(px(8.)).gap(px(5.)).rounded_full().bg(tone.opacity(0.12)).text_size(px(11.)).font_weight(FontWeight::MEDIUM).text_color(tone).child(div().size(px(6.)).rounded_full().bg(tone)).child(words.into())
}

/// Something that opens and shuts under a line of words.
pub fn folded(key: impl Into<SharedString>, start: bool, head: impl FnOnce(bool) -> AnyElement, body: impl FnOnce(&mut Window, &mut App) -> AnyElement, window: &mut Window, cx: &mut App) -> Div {
    let key: SharedString = key.into();
    let state = super::values::kept(format!("{key}-open"), window, cx, |_, _| start);
    let open = *state.read(cx);
    let turn = state.clone();
    let c = crate::theme::colors(cx);
    col()
        .w_full()
        .min_w_0()
        .child(press::stop(div().id(key.clone()), &c).role(Role::Button).aria_expanded(open).rounded(px(6.)).w_full().cursor_pointer().child(head(open)).on_click(move |_, _, cx| {
            cx.stop_propagation();
            turn.update(cx, |open, cx| {
                *open = !*open;
                cx.notify();
            })
        }))
        .children(ui::fold(SharedString::from(format!("{key}-body")), open, window, cx, body))
}

/// The arrow of something folded.
pub fn arrow(open: bool, size: f32, ink: &Ink) -> Svg {
    icon(if open { i!("chevron-down") } else { i!("chevron-right") }, size, ink.c.muted_fg)
}

/// A small square key of a panel.
pub fn small(id: impl Into<ElementId>, glyph: ui::Glyph, tip: impl Into<SharedString>) -> Button {
    ui::key(id, glyph, tip).dim(Dim::Xs)
}
