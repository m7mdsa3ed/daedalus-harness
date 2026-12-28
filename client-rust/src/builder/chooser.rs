//! A list to choose from that is looked through by typing, and where what was typed can be the answer.

use super::{bits::hint, ink::Ink, sources::Again};
use crate::{
    coming,
    float::{self, From},
    i,
    motion::{Glider, Ground},
    store::store,
    theme::{MONO, colors, px},
    ui::{self, Button, Look, col, icon, row},
};
use gpui_kit::{
    component::input::{self, InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use std::{cell::Cell, rc::Rc};

pub type Mark = Rc<dyn Fn(&mut Window, &mut App) -> AnyElement>;
pub type Pick = Rc<dyn Fn(Option<String>, &mut Window, &mut App)>;

#[derive(Clone, Default)]
pub struct Opt {
    pub value: String,
    pub label: String,
    pub detail: String,
    pub group: String,
    /// Another way the same choice may be stored: a row's id beside its name.
    pub alias: String,
    /// It has a name to be said by, and is not one of the choices any more.
    pub unlisted: bool,
    pub mark: Option<Mark>,
    pub mono: bool,
}

impl Opt {
    pub fn new(value: impl Into<String>, label: impl Into<String>, detail: impl Into<String>) -> Self {
        Self { value: value.into(), label: label.into(), detail: detail.into(), ..Default::default() }
    }
    pub fn group(mut self, name: impl Into<String>) -> Self {
        self.group = name.into();
        self
    }
    pub fn alias(mut self, id: impl Into<String>) -> Self {
        self.alias = id.into();
        self
    }
    pub fn mark(mut self, draw: impl Fn(&mut Window, &mut App) -> AnyElement + 'static) -> Self {
        self.mark = Some(Rc::new(draw));
        self
    }
    fn found_by(&self, words: &str) -> bool {
        let all = format!("{} {} {}", self.label, self.value, self.detail).to_lowercase();
        words.split_whitespace().all(|w| all.contains(w))
    }
}

/// The options that match, nearest first: by name, then by anything they say.
pub fn found<'a>(all: &'a [Opt], typed: &str) -> Vec<&'a Opt> {
    let needle = typed.trim().to_lowercase();
    let mut out: Vec<&Opt> = all.iter().filter(|o| !o.unlisted && (needle.is_empty() || o.found_by(&needle))).collect();
    if !needle.is_empty() {
        out.sort_by_key(|o| if o.label.to_lowercase().starts_with(&needle) { 0 } else if o.label.to_lowercase().contains(&needle) { 1 } else { 2 });
    }
    out
}

pub struct Chooser {
    all: Vec<Opt>,
    chosen: String,
    /// What was typed may be taken as it is.
    free: bool,
    none: String,
    /// More of them are on their way.
    coming: Option<Again>,
    input: Entity<InputState>,
    on: usize,
    scroll: ScrollHandle,
    glider: Glider,
    pick: Pick,
    _heard: [Subscription; 2],
}

pub struct Ask {
    pub all: Vec<Opt>,
    pub chosen: String,
    pub free: bool,
    pub none: String,
    /// Looks again, where some of them had not arrived.
    pub coming: Option<Again>,
    pub width: f32,
}

pub fn open(from: Bounds<Pixels>, ask: Ask, pick: Pick, window: &mut Window, cx: &mut App) {
    let width = ask.width;
    let view = cx.new(|cx| Chooser::new(ask, pick, window, cx));
    let input = view.read(cx).input.clone();
    float::hang(from, From::TopLeft, width, view.into(), window, cx);
    window.defer(cx, move |window, cx| input.update(cx, |i, cx| i.focus(window, cx)));
}

impl Chooser {
    fn new(ask: Ask, pick: Pick, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(if ask.free { "Find one, or type a value" } else { "Find one" }));
        let typed = cx.subscribe(&input, |this, _, e: &InputEvent, cx| {
            if matches!(e, InputEvent::Change) {
                this.on = 0;
                cx.notify();
            }
        });
        let came = cx.observe(&store(cx), |this, _, cx| this.look(cx));
        let on = found(&ask.all, "").iter().position(|o| o.value == ask.chosen).unwrap_or(0);
        let scroll = ScrollHandle::new();
        scroll.scroll_to_item(on);
        Self { all: ask.all, chosen: ask.chosen, free: ask.free, none: ask.none, coming: ask.coming, input, on, scroll, glider: Glider::default(), pick, _heard: [typed, came] }
    }
    /// What had not arrived when it opened may be here now. The line the keys were on stays under them.
    fn look(&mut self, cx: &mut Context<Self>) {
        let Some(again) = self.coming.clone() else { return };
        let (free, had) = self.lines(cx);
        let on = if had.is_empty() { Some(self.chosen.clone()) } else { self.on.checked_sub(free.is_some() as usize).and_then(|n| had.get(n)).map(|o| o.value.clone()) };
        let found = again(cx);
        (self.all, self.none) = (found.all, found.none);
        if found.coming.is_none() {
            self.coming = None;
        }
        let (free, have) = self.lines(cx);
        self.on = on.and_then(|on| have.iter().position(|o| o.value == on)).map_or(0, |n| n + free.is_some() as usize);
        cx.notify();
    }
    /// The lines there are now: what was typed, when it is none of them, and the ones it finds.
    fn lines(&self, cx: &App) -> (Option<String>, Vec<Opt>) {
        let typed = self.input.read(cx).value().trim().to_string();
        let free = (self.free && !typed.is_empty() && !self.all.iter().any(|o| o.value == typed)).then_some(typed.clone());
        (free, found(&self.all, &typed).into_iter().cloned().collect())
    }
    fn take(&mut self, n: usize, window: &mut Window, cx: &mut Context<Self>) {
        let (free, all) = self.lines(cx);
        let off = free.is_some() as usize;
        let value = match free.filter(|_| n == 0) {
            Some(typed) => Some(typed),
            None => match all.get(n - off.min(n)) {
                Some(o) => Some(o.value.clone()),
                None => return,
            },
        };
        // Choosing the chosen one again takes it back.
        let value = value.filter(|v| !self.free || *v != self.chosen);
        let pick = self.pick.clone();
        window.defer(cx, move |window, cx| {
            float::close(window, cx);
            pick(value, window, cx)
        });
    }
    fn walk(&mut self, by: isize, cx: &mut Context<Self>) {
        let (free, all) = self.lines(cx);
        let count = all.len() + free.is_some() as usize;
        if count > 0 {
            self.on = (self.on as isize + by).rem_euclid(count as isize) as usize;
            self.scroll.scroll_to_item(self.on);
            cx.notify();
        }
    }
}

impl Render for Chooser {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        let (free, all) = self.lines(cx);
        let off = free.is_some() as usize;
        let mut lines: Vec<AnyElement> = Vec::new();
        let glider = self.glider.clone();
        let line = |n: usize, on: bool, cx: &mut Context<Self>| {
            row()
                .id(("choice", n))
                .relative()
                .role(Role::MenuItemRadio)
                .w_full()
                .flex_shrink_0()
                .gap(px(10.))
                .px(px(10.))
                .py(px(6.))
                .rounded(px(9.))
                .cursor_pointer()
                .when(on, |d| d.child(glider.mark(n)))
                .on_mouse_move(cx.listener(move |t, _, _, cx| {
                    if t.on != n {
                        t.on = n;
                        cx.notify();
                    }
                }))
                .on_click(cx.listener(move |t, _, window, cx| t.take(n, window, cx)))
        };
        if let Some(typed) = &free {
            lines.push(line(0, self.on == 0, cx).child(icon(i!("corner-down-left"), 14., c.muted_fg)).child(col().min_w_0().child(div().truncate().font_family(MONO).text_size(px(12.)).child(typed.clone())).child(hint("Use as typed", &ink).text_size(px(11.)))).into_any_element());
        }
        let mut group = String::new();
        for (n, o) in all.iter().enumerate() {
            let head = (!o.group.is_empty() && o.group != group).then(|| {
                group = o.group.clone();
                div().px(px(10.)).pt(px(6.)).pb(px(2.)).text_size(px(11.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(o.group.clone())
            });
            let mark = o.mark.clone().map(|m| m(window, cx));
            let chosen = o.value == self.chosen;
            // The heading is part of its first line, so a line keeps its number.
            lines.push(
                col()
                    .flex_shrink_0()
                    .children(head)
                    .child(
                        line(n + off, self.on == n + off, cx)
                            .children(mark)
                            .child(
                                col()
                                    .flex_1()
                                    .min_w_0()
                                    .child(div().text_size(px(if o.mono { 12. } else { 13. })).line_height(px(18.)).when(o.mono, |d| d.font_family(MONO)).child(o.label.clone()))
                                    .when(!o.detail.is_empty(), |d| d.child(div().line_clamp(3).text_size(px(11.5)).line_height(px(16.)).text_color(c.muted_fg).child(o.detail.clone()))),
                            )
                            .when(chosen, |d| d.child(icon(i!("check"), 15., c.tint))),
                    )
                    .into_any_element(),
            );
        }
        let none = all.is_empty();
        if self.coming.is_some() {
            lines.extend(coming::names("choice-coming", if none { 5 } else { 2 }, px(34.), &c));
        }
        let none = none && self.coming.is_none();
        col()
            .capture_action(cx.listener(|t, _: &input::MoveUp, _, cx| {
                t.walk(-1, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|t, _: &input::MoveDown, _, cx| {
                t.walk(1, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|t, _: &input::Enter, window, cx| {
                let on = t.on;
                t.take(on, window, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|_, _: &input::Escape, window, cx| {
                window.defer(cx, float::close);
                cx.stop_propagation();
            }))
            .child(row().h(px(38.)).mx(px(6.)).px(px(10.)).gap(px(8.)).border_b_1().border_color(c.border).child(icon(i!("search"), 15., c.muted_fg)).child(div().flex_1().child(ui::Input::new(&self.input).appearance(false))))
            .child(
                div().relative().child(self.glider.ground(Ground::new(c.lift, 9.))).child(div().id("choices").flex().flex_col().p(px(6.)).max_h(px(340.)).overflow_y_scroll().track_scroll(&self.scroll).children(lines).when(none, |d| {
                    let words = if !self.none.is_empty() { self.none.clone() } else if self.all.iter().any(|o| !o.unlisted) { if self.free { "No matches. Use what you typed above.".into() } else { "No matches.".into() } } else { "Nothing to choose from yet. Type a value to use it as-is.".into() };
                    d.child(div().px(px(10.)).py(px(8.)).child(hint(words, &ink)))
                })),
            )
    }
}

/// How a field that is chosen looks when it is shut.
#[derive(Clone, Default)]
pub struct Face {
    pub hint: String,
    pub small: bool,
    pub locked: bool,
    pub none: String,
    pub coming: Option<Again>,
}

/// The field itself: what is chosen, said by name.
pub fn field(key: impl Into<SharedString>, value: &str, all: Vec<Opt>, face: Face, pick: Pick, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = ink.c;
    let key: SharedString = key.into();
    let now = all.iter().find(|o| o.value == value).or_else(|| all.iter().find(|o| !value.is_empty() && o.alias == value)).cloned();
    let mark = now.as_ref().and_then(|o| o.mark.clone()).map(|m| m(window, cx));
    let scripted = value.starts_with('=') || value.contains("{{");
    let words = now.as_ref().map(|o| o.label.clone()).or((!value.is_empty()).then(|| value.to_string()));
    let empty = words.is_none();
    // What is stored is an id where it has a name, and the name is on its way.
    let naming = now.is_none() && !empty && !scripted && face.coming.is_some();
    let about = now.as_ref().map(|o| o.detail.clone()).filter(|d| !d.is_empty());
    let chosen = now.map_or(value.to_string(), |o| o.value);
    let content = row()
        .w_full()
        .gap(px(8.))
        .children(mark)
        .when(naming, |d| d.child(div().flex_1().min_w_0().child(ui::skeleton("name-coming", 120., 12., &c))))
        .when(!naming, |d| d.child(div().when(about.is_none(), |d| d.flex_1()).min_w_0().truncate().text_left().font_weight(FontWeight::NORMAL).when(scripted, |d| d.font_family(MONO)).text_size(px(if scripted { 12. } else { 13. })).text_color(if empty { c.muted_fg } else { c.foreground }).child(words.unwrap_or(if face.hint.is_empty() { "Choose\u{2026}".into() } else { face.hint.clone() }))))
        // What is said about it takes what its name leaves.
        .children(about.map(|a| div().flex_1().flex_basis(px(0.)).min_w_0().truncate().text_right().font_weight(FontWeight::NORMAL).text_size(px(12.)).text_color(c.muted_fg).child(a)))
        .child(icon(i!("chevrons-up-down"), 13., c.muted_fg));
    let button = Button::new(key).look(Look::Outline).content(content).w_full().h(px(if face.small { 32. } else { 36. })).px(px(12.)).rounded(px(8.)).bg(ink.field).border_color(ink.field_line).disabled(face.locked);
    let place: Rc<Cell<Bounds<Pixels>>> = Default::default();
    let from = place.clone();
    let (none, coming) = (face.none.clone(), face.coming.clone());
    div()
        .relative()
        .w_full()
        .min_w_0()
        .child(canvas(move |b, _, _| place.set(b), |_, _, _, _| {}).absolute().inset_0())
        .child(button.on_click(move |_, window, cx| open(from.get(), Ask { all: all.clone(), chosen: chosen.clone(), free: true, none: none.clone(), coming: coming.clone(), width: 340. }, pick.clone(), window, cx)))
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::{super::sources::Found, *};
    use core::prelude::v1::test;

    #[test]
    fn a_name_that_starts_so_comes_before_one_that_only_mentions_it() {
        let all = [Opt::new("1", "Read a file", "disk"), Opt::new("2", "Disk usage", ""), Opt { unlisted: true, ..Opt::new("3", "Disk old", "") }];
        assert_eq!(found(&all, "disk").iter().map(|o| o.value.as_str()).collect::<Vec<_>>(), ["2", "1"]);
        assert_eq!(found(&all, "").len(), 2, "one that is not offered is only for saying its name");
        assert_eq!(found(&all, "file read").len(), 1);
    }

    /// The keys stay on the line they were on when more of them are put before it.
    #[gpui_kit::test]
    fn an_open_list_takes_in_what_comes(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let named = |names: &[&str]| -> Vec<Opt> { names.iter().map(|n| Opt::new(*n, *n, "")).collect() };
        let whole = named(&["new", "a", "b"]);
        let again: Again = Rc::new(move |_| Found { all: whole.clone(), ..Default::default() });
        let ask = Ask { all: named(&["a", "b"]), chosen: "b".into(), free: true, none: String::new(), coming: Some(again), width: 340. };
        cx.add_empty_window().update(|window, cx| {
            let list = cx.new(|cx| Chooser::new(ask, Rc::new(|_, _, _| {}), window, cx));
            list.update(cx, |list, cx| {
                assert_eq!(list.on, 1);
                list.look(cx);
                assert_eq!((list.all.len(), list.on), (3, 2));
                assert!(list.coming.is_none(), "all of them are here");
            });
        });
    }
}
