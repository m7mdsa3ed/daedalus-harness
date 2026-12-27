//! A task as a card and as a line, the sections lines are gathered in, and the box that adds one.

use super::{
    data::Scope,
    fields::*,
    model::{Day, Status, Task},
};
use crate::{
    i,
    theme::{Colors, px},
    ui::{self, Dim, Glyph, Input, Look, button, col, icon, row},
};
use gpui_kit::{
    component::input::{self, InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use std::{cell::RefCell, collections::HashMap, rc::Rc};

/// Where the workspace changes shape, in its own width and not the window's.
pub const SMALL: f32 = 640.;
pub const MIDDLE: f32 = 768.;
pub const LARGE: f32 = 1024.;

/// The one inset everything in the workspace keeps to.
pub fn inset(wide: f32) -> Pixels {
    px(if wide < SMALL { 12. } else if wide < LARGE { 16. } else { 24. })
}

/// A card's face. `lead` is the box that picks it, where there is one.
pub fn face(task: &Task, scope: &Scope, today: Day, lead: Option<AnyElement>, c: &Colors) -> Div {
    let board = &scope.board.key;
    let (done, total, _) = task.progress();
    let under = scope.children(&task.id);
    let small = |glyph: Glyph, words: String| row().flex_shrink_0().gap(px(4.)).child(icon(glyph, 12., c.muted_fg)).child(words);
    let foot = task.due_at.is_some() || total > 0 || under > 0 || task.estimate.is_some() || task.assignee.is_some();
    col()
        .w_full()
        .gap(px(8.))
        .p(px(12.))
        .child(row().w_full().gap(px(8.)).children(lead).child(key_badge(task, board, c)).child(type_icon(&task.kind, c)).child(div().flex_1()).child(priority_icon(&task.priority, c)))
        .when_some(scope.parent(task), |d, parent| {
            d.child(row().w_full().min_w_0().gap(px(4.)).text_size(px(12.)).text_color(c.muted_fg).child(icon(i!("corner-down-right"), 12., c.muted_fg)).child(key_badge(parent, board, c)).child(div().flex_1().min_w_0().truncate().child(parent.title.clone())))
        })
        .child(div().w_full().text_size(px(14.)).line_height(px(19.)).font_weight(FontWeight::MEDIUM).line_clamp(3).text_ellipsis().when(task.done(), |d| d.text_color(c.muted_fg).line_through()).child(task.title.clone()))
        .when(!task.labels.is_empty(), |d| {
            let more = task.labels.len().saturating_sub(2);
            d.child(row().flex_wrap().gap(px(4.)).children(task.labels.iter().take(2).map(|l| chip(l.clone(), c))).when(more > 0, |d| d.child(quiet(format!("+{more}"), c).text_size(px(12.)))))
        })
        .when(foot, |d| {
            d.child(
                row()
                    .w_full()
                    .flex_wrap()
                    .gap_x(px(12.))
                    .gap_y(px(4.))
                    .text_size(px(12.))
                    .text_color(c.muted_fg)
                    .children(due_chip(task, today, c))
                    .when(total > 0, |d| d.child(small(i!("list-checks"), format!("{done}/{total}"))))
                    .when(under > 0, |d| d.child(small(i!("list-tree"), under.to_string())))
                    .when_some(task.estimate, |d, n| d.child(format!("{n} pts")))
                    .when_some(task.assignee.as_deref(), |d, name| d.child(div().flex_1()).child(avatar(Some(name), 24., c))),
            )
        })
}

/// The frame a card's face lies in. `here` is a card the keyboard is on.
pub fn frame(picked: bool, here: bool, c: &Colors) -> Div {
    let mut edge = if picked { vec![BoxShadow::new(px(0.), px(0.), c.primary).spread_radius(px(1.))] } else { ui::shadow_edge() };
    if here {
        edge.extend(ui::ring(c));
    }
    div().w_full().rounded(px(12.)).bg(c.card).shadow(edge)
}

/// What a line says besides its title.
pub struct Line<'a> {
    pub scope: &'a Scope,
    /// The column, where the list is not already gathered by it.
    pub status: Option<Option<&'a Status>>,
    pub wide: f32,
    pub today: Day,
    pub picked: bool,
    pub lead: Option<AnyElement>,
    pub trail: Option<AnyElement>,
}

/// A task as a line. It says more the wider it is, and what a narrow one leaves out goes under the title.
pub fn line(task: &Task, l: Line, c: &Colors) -> Stateful<Div> {
    let board = &l.scope.board.key;
    let (done, total, _) = task.progress();
    let (small, middle, large) = (l.wide >= SMALL, l.wide >= MIDDLE, l.wide >= LARGE);
    let under = [Some(task.key(board)), l.status.flatten().map(|s| s.name.clone()), super::model::due_label(task.due_at, l.today)].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ");
    row()
        .id(SharedString::from(format!("line-{}", task.id)))
        .group("line")
        .w_full()
        .min_h(px(44.))
        .px(px(12.))
        .gap(px(12.))
        .cursor_pointer()
        .text_size(px(13.5))
        .when(l.picked, |d| d.bg(c.lift))
        .when(task.archived, |d| d.opacity(0.6))
        .hover(|s| s.bg(c.hover))
        .child(row().flex_shrink_0().gap(px(8.)).children(l.lead).child(type_icon(&task.kind, c)).when(small, |d| d.child(div().w(px(64.)).truncate().child(key_badge(task, board, c)))))
        .child(
            col()
                .flex_1()
                .min_w_0()
                .py(px(5.))
                .child(div().w_full().truncate().font_weight(FontWeight::MEDIUM).when(task.done(), |d| d.text_color(c.muted_fg).line_through()).child(task.title.clone()))
                .when(!small, |d| d.child(div().w_full().truncate().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(under))),
        )
        .child(
            row()
                .flex_shrink_0()
                .gap(px(12.))
                .when(large && !task.labels.is_empty(), |d| d.child(row().gap(px(4.)).children(task.labels.iter().take(2).map(|t| chip(t.clone(), c).max_w(px(120.))))))
                .when(middle && total > 0, |d| d.child(progress(done, total, c)))
                .when_some(l.status.filter(|_| middle), |d, status| d.child(status_pill(status, false, c)))
                .child(priority_icon(&task.priority, c))
                .when(small, |d| d.child(row().w(px(112.)).justify_end().children(due_chip(task, l.today, c))))
                .when_some(task.estimate.filter(|_| large), |d, n| d.child(count(n.to_string(), c)))
                .child(avatar(task.assignee.as_deref(), 24., c))
                .children(l.trail),
        )
}

/// A card of lines, a rule between each.
pub fn rows(lines: Vec<AnyElement>, c: &Colors) -> Div {
    let border = c.border;
    col().w_full().rounded(px(16.)).bg(c.well).overflow_hidden().children(lines.into_iter().enumerate().map(move |(n, l)| div().w_full().when(n > 0, |d| d.border_t_1().border_color(border)).child(l)))
}

/// Nothing here yet: a dashed box, which is what an absence looks like.
pub fn nothing(words: impl Into<SharedString>, glyph: Option<Glyph>, action: Option<AnyElement>, c: &Colors) -> Div {
    let large = glyph.is_some();
    dashed(c)
        .gap(px(if large { 12. } else { 8. }))
        .p(px(if large { 48. } else { 16. }))
        .when_some(glyph, |d, g| d.child(row().justify_center().size(px(40.)).rounded(px(12.)).bg(c.lift).child(icon(g, 18., c.foreground))))
        .child(div().text_center().text_size(px(13.5)).text_color(c.muted_fg).child(words.into()))
        .children(action)
}

/// The small box, with a mark over its words.
pub fn nothing_yet(glyph: Glyph, words: impl Into<SharedString>, c: &Colors) -> Div {
    dashed(c).gap(px(8.)).p(px(16.)).child(icon(glyph, 16., c.muted_fg)).child(div().text_center().text_size(px(13.5)).text_color(c.muted_fg).child(words.into()))
}

fn dashed(c: &Colors) -> Div {
    col().w_full().items_center().rounded(px(16.)).bg(c.well)
}

// ---- adding one ----

type Added<V> = Rc<dyn Fn(&mut V, String, &mut Window, &mut Context<V>)>;

/// The one box that is open for a new thing, and where. Enter adds and leaves it open for the next.
#[derive(Default)]
pub struct Adder {
    open: Option<(String, Entity<InputState>)>,
    /// What each key that opens it has the keyboard with, so it can be given back.
    keys: RefCell<HashMap<String, FocusHandle>>,
}

impl Adder {
    fn key(&self, place: &str, cx: &App) -> FocusHandle {
        self.keys.borrow_mut().entry(place.into()).or_insert_with(|| cx.focus_handle().tab_stop(true)).clone()
    }
}

pub fn open_adder<V: 'static>(this: &mut V, get: fn(&mut V) -> &mut Adder, place: &str, hint: &'static str, done: Added<V>, window: &mut Window, cx: &mut Context<V>) {
    let input = cx.new(|cx| InputState::new(window, cx).placeholder(hint));
    cx.subscribe_in(&input, window, move |this, input, event: &InputEvent, window, cx| match event {
        InputEvent::PressEnter { .. } => add_typed(this, input, &done, window, cx),
        InputEvent::Blur if input.read(cx).value().trim().is_empty() => {
            // Another may have been opened in its place, and that one stays.
            let held = get(this);
            if held.open.as_ref().is_some_and(|(_, own)| own == input) {
                held.open = None;
            }
            cx.notify();
        }
        _ => cx.notify(),
    })
    .detach();
    get(this).open = Some((place.into(), input.clone()));
    let own = input.clone();
    window.defer(cx, move |window, cx| own.update(cx, |i, cx| i.focus(window, cx)));
    cx.notify();
}

fn add_typed<V: 'static>(this: &mut V, input: &Entity<InputState>, done: &Added<V>, window: &mut Window, cx: &mut Context<V>) {
    let text = input.read(cx).value().trim().to_string();
    if !text.is_empty() {
        input.update(cx, |i, cx| {
            i.set_value("", window, cx);
            i.focus(window, cx)
        });
        done(this, text, window, cx);
    }
}

/// The line that adds something: a quiet key until it is pressed, then a box to write in.
#[allow(clippy::too_many_arguments)]
pub fn adder<V: 'static>(adder: &Adder, get: fn(&mut V) -> &mut Adder, place: impl Into<String>, label: &'static str, hint: &'static str, c: &Colors, cx: &Context<V>, done: impl Fn(&mut V, String, &mut Window, &mut Context<V>) + 'static) -> AnyElement {
    let place: String = place.into();
    let done: Added<V> = Rc::new(done);
    let Some((_, input)) = adder.open.as_ref().filter(|(at, _)| *at == place) else {
        let key = row()
            .id(SharedString::from(format!("add-{place}")))
            .track_focus(&adder.key(&place, cx))
            .role(Role::Button)
            .aria_label(label)
            .w_full()
            .h(px(32.))
            .px(px(10.))
            .gap(px(6.))
            .rounded(px(9.))
            .cursor_pointer()
            .text_size(px(13.5))
            .text_color(c.muted_fg)
            .hover(|s| s.bg(c.lift))
            .child(icon(i!("plus"), 15., c.muted_fg))
            .child(label)
            .on_click(cx.listener(move |this, _, window, cx| {
                cx.stop_propagation();
                open_adder(this, get, &place, hint, done.clone(), window, cx)
            }));
        return stop(key, c).into_any_element();
    };
    let empty = input.read(cx).value().trim().is_empty();
    let own = input.clone();
    let (close, back) = (cx.entity().downgrade(), adder.key(&place, cx));
    div()
        .relative()
        .w_full()
        .capture_action(move |_: &input::Escape, window: &mut Window, cx: &mut App| {
            cx.stop_propagation();
            let _ = close.update(cx, |this, cx| {
                get(this).open = None;
                cx.notify();
            });
            // The key that opened it stands here again.
            window.focus(&back, cx);
        })
        .child(Input::new(input).pr(px(58.)))
        .child(div().absolute().right(px(4.)).top_0().bottom_0().flex().items_center().child(
            // The box would lose the caret to the press, and an empty box that loses it closes.
            div().on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default()).child(button(SharedString::from(format!("go-{place}")), "Add").look(Look::Primary).dim(Dim::Xs).disabled(empty).on_click(cx.listener(move |this, _, window, cx| add_typed(this, &own, &done, window, cx)))),
        ))
        .into_any_element()
}
