//! Every tab of a strip as a list. With a pointer it is a panel out of the strip's own arrow, looked through
//! by typing, where a tab is its mark on a tile, its name, and under it in words how it is doing and what it is.
//! A phone has no strip, and there it is the page that comes down over the one in front, each tab on one line
//! as the sidebar draws a thread.

use super::{Tray, number, under_bar};
use crate::{
    cursor::{self, Step},
    dock::{Dock, Pane, Tab},
    float::{self, From},
    i, keys,
    motion::{self, Glider, Ground},
    panel::Tone,
    platform, prefs,
    route::Route,
    store::{Activity, store},
    tab_groups,
    theme::{Colors, colors, fit, header_h, px},
    ui::{self, Button, Dim, Look, button, col, icon, key, row},
    wire::Session,
};
use gpui_kit::{
    component::input::{self, InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use std::{cell::Cell, rc::Rc};

/// How wide the panel is.
const WIDE: f32 = 420.;
/// The head of a phone's page, which a finger pulls back up by.
pub(super) const HEAD: f32 = 56.;
/// How many threads without a tab are named after the tabs.
const RECENT: usize = 6;
/// What a mark stands on. A line without one keeps the room, so every name starts in one column.
const TILE: f32 = 32.;
/// How deep an end of a list fades that has more past it.
const FADE: f32 = 30.;

/// What the list is made of, from the top.
#[derive(Clone, Debug, PartialEq)]
enum Line {
    /// The head of a group, over its tabs.
    Group(u64),
    /// A tab, the group it lies in, and whether it is the last of that which is shown.
    Tab { id: u64, group: Option<u64>, last: bool },
    /// What the lines after it are.
    Name(&'static str),
    /// A thread that has no tab.
    Thread(String),
}

impl Line {
    /// Whether it can be gone to, and is not only a name over others.
    fn leads(&self) -> bool {
        matches!(self, Line::Tab { .. } | Line::Thread(_))
    }

    /// What it is known by, wherever in the list it stands.
    fn key(&self) -> String {
        match self {
            Line::Group(id) => format!("group-{id}"),
            Line::Tab { id, .. } => format!("tab-{id}"),
            Line::Name(name) => name.to_string(),
            Line::Thread(id) => format!("thread-{id}"),
        }
    }
}

/// Whether every word that was typed is said on a line.
fn found(typed: &str, said: &str) -> bool {
    let said = said.to_lowercase();
    typed.to_lowercase().split_whitespace().all(|word| said.contains(word))
}

/// The tabs that are shown, each run of a group under its head, and then the threads under their name.
fn laid(tabs: &[(u64, Option<u64>)], name: &'static str, threads: Vec<String>) -> Vec<Line> {
    let mut lines = Vec::new();
    for (n, (id, group)) in tabs.iter().enumerate() {
        let beside = |at: Option<usize>| at.and_then(|at| tabs.get(at)).and_then(|t| t.1);
        if let Some(own) = group.filter(|own| beside(n.checked_sub(1)) != Some(*own)) {
            lines.push(Line::Group(own));
        }
        lines.push(Line::Tab { id: *id, group: *group, last: group.is_some() && beside(Some(n + 1)) != *group });
    }
    if !threads.is_empty() {
        lines.push(Line::Name(name));
        lines.extend(threads.into_iter().map(Line::Thread));
    }
    lines
}

/// The list for what was typed, or all of it. A tab is found by anything its line says, so `failed` and a
/// project's name both narrow it.
fn lines(dock: &Dock, pane: &Pane, typed: &str, cx: &App) -> Vec<Line> {
    let shows = |tab: &&Tab| {
        typed.is_empty() || {
            let face = dock.face(tab, "", cx);
            let state = face.status.map(|s| s.1).unwrap_or_default();
            let group = tab.group.map(|g| dock.called(g, cx)).unwrap_or_default();
            found(typed, &format!("{} {} {state} {group}", face.title, face.detail))
        }
    };
    let tabs: Vec<(u64, Option<u64>)> = pane.tabs.iter().filter(shows).map(|t| (t.id, t.group)).collect();
    let shared = store(cx);
    let s = shared.read(cx);
    let open = |id: &str| dock.panes.iter().flat_map(|p| &p.tabs).any(|t| matches!(&t.route, Route::Thread(own) if own == id));
    let fits = |t: &Session| typed.is_empty() || found(typed, &format!("{} {}", t.title, s.project(&t.project_id).map_or("", |p| p.name.as_str())));
    let mut threads: Vec<&Session> = s.sessions.iter().filter(|t| t.is_listed() && t.deleted_at.is_none() && t.hidden_at.is_none() && t.closed_at.is_none() && !open(&t.id) && fits(t)).collect();
    threads.sort_by_key(|t| std::cmp::Reverse(t.activity_at()));
    // What is typed is looked for in all of them, however long ago they were at work.
    laid(&tabs, if typed.is_empty() { "Recent threads" } else { "Threads" }, threads.into_iter().take(RECENT).map(|t| t.id.clone()).collect())
}

/// Go where a line leads. The list is let go of first, so what comes to the front can take the caret.
fn go(dock: &WeakEntity<Dock>, pane: u64, line: Line, window: &mut Window, cx: &mut App) {
    let dock = dock.clone();
    window.defer(cx, move |window, cx| {
        float::close(window, cx);
        let _ = dock.update(cx, |d, cx| {
            d.overview = false;
            match line {
                Line::Tab { id, .. } => {
                    if let Some((pane, index)) = d.seat(id) {
                        d.activate(pane, index, window, cx);
                    }
                }
                Line::Thread(id) => {
                    d.front_pane(pane, window, cx);
                    d.open(Route::Thread(id), window, cx);
                }
                Line::Group(_) | Line::Name(_) => {}
            }
        });
    });
}

/// Whether there is more than one tab to close at once. The pinned ones stay.
fn closes(pane: &Pane) -> bool {
    pane.tabs.len() > 1 && pane.tabs.iter().any(|t| !t.pinned)
}

fn close_all(dock: &mut Dock, pane: u64, window: &mut Window, cx: &mut Context<Dock>) {
    let ids = dock.at(pane).map(|p| p.tabs.iter().map(|t| t.id).collect()).unwrap_or_default();
    dock.close_each(ids, true, window, cx);
}

/// Laid over a list that goes on past an end of it: it fades into the ground there, and is not cut off flat.
fn more(at: &ScrollHandle, ground: Hsla) -> impl IntoElement + use<> {
    let at = at.clone();
    // Read as it is painted: where the list is has been settled by then.
    let fade = canvas(|_, _, _| {}, move |bounds, _, window, _| {
        let gone = -at.offset().y;
        for (past, foot) in [(gone, false), (at.max_offset().y - gone, true)] {
            let deep = past.clamp(Pixels::ZERO, px(FADE));
            if deep > Pixels::ZERO {
                let top = if foot { bounds.bottom() - deep } else { bounds.top() };
                let edge = Bounds::new(point(bounds.left(), top), size(bounds.size.width, deep));
                window.paint_quad(fill(edge, linear_gradient(if foot { 180. } else { 0. }, linear_color_stop(ground.opacity(0.), 0.), linear_color_stop(ground, 1.))));
            }
        }
    });
    fade.absolute().inset_0()
}

/// What a line on a phone says.
struct Slip {
    id: ElementId,
    mark: AnyElement,
    title: SharedString,
    /// Read out in place of the title alone, which leaves out what only a colour says.
    spoken: String,
    /// Which page of several by one name it is.
    detail: String,
    state: Option<Tone>,
    front: bool,
    /// Its agent is not running and there is nothing in it to read.
    rests: bool,
    copy: usize,
    age: String,
    end: Option<AnyElement>,
}

/// What a line on a phone is written in.
fn ink(state: Option<Tone>, rests: bool, c: &Colors) -> Hsla {
    match state {
        Some(Tone::Attention) => c.warning,
        Some(Tone::Warn) => c.destructive,
        None if rests => c.foreground.opacity(0.62),
        _ => c.foreground,
    }
}

/// A line on a phone. It is the row of a thread in the sidebar (`Sidebar::thread`), so a change to one is made
/// in the other.
fn slip(it: Slip, c: &Colors) -> Stateful<Div> {
    let tone = ink(it.state, it.rests, c);
    let (id, wash) = (it.id, c.hover);
    let name = if it.state == Some(Tone::Running) {
        ui::shimmer((id.clone(), "name"), it.title, tone).into_any_element()
    } else {
        div().truncate().text_color(tone).when(it.front || it.state == Some(Tone::Unread), |d| d.font_weight(FontWeight::MEDIUM)).child(it.title).into_any_element()
    };
    let sign = match it.state {
        Some(Tone::Unread) => Some(div().flex_shrink_0().size(px(6.)).rounded_full().bg(c.tint).into_any_element()),
        Some(Tone::Background) => Some(div().flex_shrink_0().p(px(3.)).child(ui::behind(8., c.tint)).into_any_element()),
        _ => None,
    };
    let quiet = |text: String| div().text_size(px(12.)).text_color(c.muted_fg).child(text);
    row()
        .id(id)
        .role(Role::ListBoxOption)
        .aria_label(it.spoken)
        .aria_selected(it.front)
        .relative()
        .flex_shrink_0()
        .w_full()
        .h(fit(32., 36.))
        .px(px(10.))
        .gap(px(9.))
        .rounded(px(10.))
        .text_size(fit(13.5, 14.))
        .cursor_pointer()
        .map(|d| match it.state {
            _ if it.front => d.bg(c.foreground.opacity(if c.dark { 0.1 } else { 0.07 })),
            Some(Tone::Attention) => d.bg(c.warning.opacity(0.1)),
            Some(Tone::Warn) => d.bg(c.destructive.opacity(0.08)),
            _ => d.hover(move |s| s.bg(wash)),
        })
        .child(it.mark)
        .child(div().flex_1().min_w_0().child(name))
        .when(it.copy > 1, |d| d.child(number(it.copy, c)))
        .when(!it.detail.is_empty(), |d| d.child(quiet(it.detail).max_w(relative(0.4)).truncate()))
        .children(sign)
        .when(!it.age.is_empty(), |d| d.child(quiet(it.age).flex_shrink_0()))
        .children(it.end)
}

/// What a line is drawn from.
struct Pen<'a> {
    dock: &'a Dock,
    pane: &'a Pane,
    c: Colors,
    cx: &'a App,
}

impl Pen<'_> {
    /// All of it, and the ground under each group, which goes behind. `on` is the line the cursor is on, among
    /// those that lead somewhere. Under a `seat` a line that changes places goes there. `finish` says what a
    /// line does.
    fn draw(&self, lines: &[Line], on: Option<usize>, seat: Option<EntityId>, mut finish: impl FnMut(usize, &Line, Stateful<Div>) -> Stateful<Div>) -> (Vec<AnyElement>, Vec<AnyElement>) {
        let (mut drawn, mut grounds, mut n) = (Vec::with_capacity(lines.len()), Vec::new(), 0);
        let mut tray = Tray::default();
        for (slot, line) in lines.iter().enumerate() {
            let own = match line {
                Line::Group(id) => {
                    let tone = tab_groups::tone(self.pane.group(*id).and_then(|g| g.hue), &self.c);
                    tray = Tray::default();
                    grounds.push(tray.ground(tone));
                    self.head(*id, tone).when(slot > 0, |d| d.mt(px(4.))).child(tray.mark()).into_any_element()
                }
                Line::Name(name) => row().flex_shrink_0().h(px(34.)).items_end().px(px(if ui::narrow() { 10. } else { 9. })).pb(px(5.)).text_size(px(12.)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).text_color(self.c.muted_fg).child(*name).into_any_element(),
                Line::Tab { .. } | Line::Thread(_) => {
                    let here = on == Some(n);
                    let body = match line {
                        Line::Tab { id, group, last } => self.pane.tabs.iter().find(|t| t.id == *id).map(|t| self.tab(t, *group, here).when(group.is_some(), |d| d.child(tray.mark())).when(*last, |d| d.mb(px(4.)))),
                        Line::Thread(id) => self.thread(id),
                        _ => None,
                    };
                    n += 1;
                    body.map_or_else(|| Empty.into_any_element(), |body| finish(n - 1, line, body).into_any_element())
                }
            };
            drawn.push(match seat {
                Some(seat) => motion::shared((seat, line.key()), slot, own).into_any_element(),
                None => own,
            });
        }
        (drawn, grounds)
    }

    /// The name of a group, over the tabs that lie on its colour.
    fn head(&self, id: u64, tone: Hsla) -> Div {
        let slim = ui::narrow();
        row()
            .relative()
            .flex_shrink_0()
            .w_full()
            .h(px(30.))
            .px(px(if slim { 10. } else { 9. }))
            .gap(px(if slim { 9. } else { 12. }))
            .text_size(px(12.5))
            .font_weight(FontWeight::MEDIUM)
            .child(row().flex_shrink_0().w(px(if slim { self.column() } else { TILE })).justify_center().child(div().size(px(8.)).rounded_full().bg(tone)))
            .child(div().min_w_0().truncate().child(self.dock.called(id, self.cx)))
            .child(number(self.pane.run(id).count(), &self.c))
    }

    /// How wide the marks of a phone's lines are. With projects beside the agents, a line without one keeps the room.
    fn column(&self) -> f32 {
        if prefs::get(self.cx).sidebar_projects { 28. } else { 16. }
    }

    /// A tab on a phone.
    fn slip(&self, tab: &Tab, group: Option<u64>) -> Stateful<Div> {
        let (c, cx, id) = (&self.c, self.cx, tab.id);
        let p = prefs::get(cx);
        let over = group.map(|g| self.dock.called(g, cx)).unwrap_or_default();
        let face = self.dock.face(tab, &over, cx);
        let front = self.pane.front().is_some_and(|t| t.id == id);
        let shared = store(cx);
        let thread = if let Route::Thread(id) = &tab.route { shared.read(cx).session(id) } else { None };
        let state = face.status.as_ref().map(|s| s.0);
        let rests = !front && thread.is_some_and(|t| t.exited);
        let tone = ink(state, rests, c);
        let mark = if p.sidebar_projects { self.dock.pair(tab, tone, cx) } else { self.dock.mark(tab, tone, cx) };
        let words = [&*face.title, face.status.as_ref().map_or("", |s| &*s.1), &*face.detail, if front { "in front" } else { "" }];
        let spoken = words.into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(", ");
        let dock = self.dock.me.clone();
        // As tall as the line, and out to its edge: a finger has all of the corner.
        let end = if tab.pinned {
            key(("line-pin", id), i!("pin"), format!("Unpin {}", face.title)).on_click(move |_, _, cx| {
                let _ = dock.update(cx, |d, cx| d.pin(id, cx));
            })
        } else {
            key(("line-close", id), i!("x"), format!("Close {}", face.title)).on_click(move |_, window, cx| {
                let _ = dock.update(cx, |d, cx| d.close(id, window, cx));
            })
        };
        let end = end.skip().w(px(36.)).h(fit(32., 36.)).mr(px(-10.)).into_any_element();
        slip(
            Slip {
                id: ("tab-line", id).into(),
                mark: row().flex_shrink_0().w(px(self.column())).child(mark).into_any_element(),
                title: face.title,
                spoken,
                // A thread is known by its name, as in the sidebar.
                detail: if matches!(tab.route, Route::Thread(_)) { String::new() } else { face.detail },
                state,
                front,
                rests,
                copy: face.copy,
                age: if p.sidebar_ages { face.age } else { String::new() },
                end: Some(end),
            },
            c,
        )
    }

    /// A tab. `here` is whether the cursor is on it, which brings out the key that closes it.
    fn tab(&self, tab: &Tab, group: Option<u64>, here: bool) -> Stateful<Div> {
        if ui::narrow() {
            return self.slip(tab, group);
        }
        let (c, cx, id) = (&self.c, self.cx, tab.id);
        let over = group.map(|g| self.dock.called(g, cx)).unwrap_or_default();
        let face = self.dock.face(tab, &over, cx);
        let front = self.pane.front().is_some_and(|t| t.id == id);
        let shared = store(cx);
        let s = shared.read(cx);
        let unread = matches!(face.status, Some((Tone::Unread, _)));
        // One that is at work keeps its name as it is: lit as it is on a tab, it reads as switched off in a list.
        let (state, loud): (Option<(Tone, Hsla, SharedString)>, bool) = match &face.status {
            Some((kind @ (Tone::Running | Tone::Background | Tone::Unread), word)) => (Some((*kind, c.tint, word.clone())), false),
            Some((kind @ Tone::Attention, word)) => (Some((*kind, c.warning, word.clone())), true),
            Some((kind @ Tone::Warn, word)) => (Some((*kind, c.destructive, word.clone())), true),
            None => (None, false),
        };
        let words = [&*face.title, state.as_ref().map_or("", |s| &*s.2), &*face.detail, if front { "in front" } else { "" }];
        let spoken = words.into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(", ");
        // The tile has the colour of what wants somebody, so it is seen down the side of a long list.
        let tone = state.as_ref().filter(|_| loud).map(|s| s.1);
        let mark = self.dock.mark(tab, tone.unwrap_or(if front { c.foreground } else { c.muted_fg }), cx);
        let tile = row().flex_shrink_0().justify_center().size(px(TILE)).rounded(px(10.)).bg(tone.map_or(c.lift, |t| t.opacity(0.14))).child(mark);
        // A project's mark stands beside its name, and neither is said again under a group that goes by it.
        let home = self.dock.project_of(&tab.route, cx).filter(|id| !matches!(tab.route, Route::Project(_)) && s.project(id).is_some_and(|p| p.name != *over));
        let name = div()
            .flex_1()
            .min_w_0()
            .text_size(px(14.))
            .line_height(px(19.))
            .when(front || unread, |d| d.font_weight(FontWeight::MEDIUM))
            .truncate()
            .child(face.title.clone());
        let tall = px(16.);
        let says = row()
            .h(tall)
            .gap(px(8.))
            .text_size(px(12.))
            .line_height(tall)
            .text_color(c.muted_fg)
            .children(state.map(|(kind, tone, word)| {
                let dot = match kind {
                    Tone::Running => ui::beat(("tab-beat", id), 6., tone).into_any_element(),
                    Tone::Background => ui::behind(7., tone).into_any_element(),
                    _ => div().flex_shrink_0().size(px(6.)).rounded_full().bg(tone).into_any_element(),
                };
                row().flex_shrink_0().gap(px(6.)).font_weight(FontWeight::MEDIUM).text_color(tone).child(dot).child(word)
            }))
            .child(row().flex_1().min_w_0().gap(px(5.)).children(home.map(|id| ui::project_face(&id, 13., cx))).child(div().min_w_0().truncate().child(face.detail.clone())));
        let (unpin, shut, middle) = (self.dock.me.clone(), self.dock.me.clone(), self.dock.me.clone());
        let end = if tab.pinned {
            key(("line-pin", id), i!("pin"), format!("Unpin {}", face.title))
                .on_click(move |_, _, cx| {
                    let _ = unpin.update(cx, |d, cx| d.pin(id, cx));
                })
                .into_any_element()
        } else if here || platform::coarse() {
            key(("line-close", id), i!("x"), format!("Close {}", face.title))
                .skip()
                .on_click(move |_, window, cx| {
                    let _ = shut.update(cx, |d, cx| d.close(id, window, cx));
                })
                .into_any_element()
        } else {
            div().text_size(px(12.)).text_color(c.muted_fg).child(face.age.clone()).into_any_element()
        };
        row()
            .id(("tab-line", id))
            .role(Role::ListBoxOption)
            .aria_label(spoken)
            .aria_selected(front)
            .relative()
            .flex_shrink_0()
            .w_full()
            .px(px(8.))
            .py(fit(7., 9.))
            .gap(px(12.))
            .rounded(px(10.))
            .border_1()
            .border_color(if front { c.foreground.opacity(if c.dark { 0.13 } else { 0.1 }) } else { transparent_black() })
            .cursor_pointer()
            // As in the strip, the one in front is a shape and the rest lie on the ground.
            .when(front, |d| d.bg(c.well))
            .when(!tab.pinned, |d| {
                d.on_mouse_down(MouseButton::Middle, move |_, window, cx| {
                    let _ = middle.update(cx, |d, cx| d.close(id, window, cx));
                })
            })
            .child(tile)
            .child(col().flex_1().min_w_0().gap(px(1.)).child(row().items_start().gap(px(6.)).child(name).when(face.copy > 1, |d| d.child(number(face.copy, c)))).child(says))
            .child(row().flex_shrink_0().justify_end().w(px(40.)).child(end))
    }

    /// A thread without a tab, on one line, as the New tab page has it.
    fn thread(&self, id: &str) -> Option<Stateful<Div>> {
        let (c, cx) = (&self.c, self.cx);
        let shared = store(cx);
        let s = shared.read(cx);
        let t = s.session(id)?;
        let project = s.project(&t.project_id).map_or(String::new(), |p| p.name.clone());
        let title: SharedString = if t.title.is_empty() { "Untitled thread".into() } else { t.title.clone().into() };
        if ui::narrow() {
            let (state, said) = match s.activity(t, cx) {
                Activity::Waiting => (Some(Tone::Attention), "needs you"),
                Activity::Failed => (Some(Tone::Warn), "failed"),
                Activity::Running | Activity::Opening => (Some(Tone::Running), "running"),
                Activity::Background => (Some(Tone::Background), "working in the background"),
                Activity::Idle if s.unread(t, cx) => (Some(Tone::Unread), "unread"),
                Activity::Idle => (None, ""),
            };
            let p = prefs::get(cx);
            let face = (p.sidebar_projects && !project.is_empty()).then(|| div().ml(px(-4.)).child(ui::project_face(&t.project_id, 16., cx)));
            let mark = ui::agent_mark(s.agent(&t.agent_id).map_or("", |a| a.icon.as_str()), 16., ink(state, t.exited, c));
            return Some(slip(
                Slip {
                    id: SharedString::from(format!("thread-line-{id}")).into(),
                    mark: row().flex_shrink_0().w(px(self.column())).child(mark).children(face).into_any_element(),
                    spoken: [&*title, &*project, said].into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(", "),
                    title,
                    detail: String::new(),
                    state,
                    front: false,
                    rests: t.exited,
                    copy: 0,
                    age: if p.sidebar_ages { ui::time::age(t.activity_at()) } else { String::new() },
                    end: None,
                },
                c,
            ));
        }
        let (said, end) = match s.activity(t, cx) {
            Activity::Waiting => ("needs you", ui::state("Needs you", c.warning).into_any_element()),
            Activity::Failed => ("failed", ui::state("Failed", c.destructive).into_any_element()),
            Activity::Running | Activity::Opening => ("running", ui::beat(SharedString::from(format!("thread-beat-{id}")), 7., c.tint).into_any_element()),
            Activity::Background => ("working in the background", ui::behind(8., c.tint).into_any_element()),
            Activity::Idle => ("", div().text_size(px(12.)).text_color(c.muted_fg).child(ui::time::age(t.activity_at())).into_any_element()),
        };
        let spoken = [&*title, &*project, said].into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(", ");
        Some(
            row()
                .id(SharedString::from(format!("thread-line-{id}")))
                .role(Role::ListBoxOption)
                .aria_label(spoken)
                .relative()
                .flex_shrink_0()
                .w_full()
                .h(px(38.))
                .px(px(9.))
                .gap(px(12.))
                .rounded(px(10.))
                .cursor_pointer()
                .child(row().flex_shrink_0().w(px(TILE)).justify_center().child(ui::project_face(&t.project_id, 18., cx)))
                .child(div().flex_1().min_w_0().truncate().text_size(px(14.)).child(title))
                .when(!project.is_empty(), |d| d.child(div().flex_shrink_0().max_w(px(130.)).truncate().text_size(px(12.)).text_color(c.muted_fg).child(project)))
                .child(row().flex_shrink_0().min_w(px(32.)).justify_end().child(end)),
        )
    }
}

// ---- out of the strip ----

/// The arrow at the end of a strip, which turns into the list.
pub(super) fn arrow(dock: WeakEntity<Dock>, pane: u64, count: usize, window: &mut Window, cx: &mut App) -> Div {
    let from = window.use_keyed_state(("tab-list-at", pane), cx, |_, _| Rc::new(Cell::new(Bounds::<Pixels>::default()))).read(cx).clone();
    let (seen, held) = (from.clone(), float::holds(from.get()));
    div()
        .relative()
        .flex_shrink_0()
        .child(canvas(move |bounds, _, _| seen.set(bounds), |_, _, _, _| {}).absolute().inset_0())
        .child(key(("tab-list", pane), i!("chevron-down"), format!("Switch tabs ({count})")).stop().held(held).on_click(move |_, window, cx| {
            let view = cx.new(|cx| List::new(dock.clone(), pane, window, cx));
            let input = view.read(cx).input.clone();
            float::hang(from.get(), From::TopLeft, WIDE, view.into(), window, cx);
            // A finger would be given a keyboard over half of the list it asked for.
            if !platform::coarse() {
                window.defer(cx, move |window, cx| input.update(cx, |i, cx| i.focus(window, cx)));
            }
        }))
}

struct List {
    dock: WeakEntity<Dock>,
    pane: u64,
    input: Entity<InputState>,
    /// The line the arrows and the pointer are on, among those that lead somewhere.
    on: usize,
    scroll: ScrollHandle,
    glider: Glider,
}

impl List {
    fn new(dock: WeakEntity<Dock>, pane: u64, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("Find a tab or a thread"));
        cx.subscribe(&input, |this, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                this.on = 0;
                this.scroll.scroll_to_item(0);
                cx.notify();
            }
        })
        .detach();
        let mut this = Self { dock, pane, input, on: 0, scroll: ScrollHandle::new(), glider: Glider::default() };
        if let Some(own) = this.dock.upgrade() {
            // The dock hears of every thread and every panel, and this hears of the dock.
            cx.observe(&own, |_, _, cx| cx.notify()).detach();
            // It opens on the tab in front, so the arrows start from there.
            let front = own.read(cx).at(pane).and_then(Pane::front).map(|t| t.id);
            let all = this.lines(cx);
            this.on = all.iter().filter(|l| l.leads()).position(|l| matches!(l, Line::Tab { id, .. } if Some(*id) == front)).unwrap_or(0);
            this.reveal(&all, true);
        }
        this
    }

    fn typed(&self, cx: &App) -> String {
        self.input.read(cx).value().trim().to_string()
    }

    fn lines(&self, cx: &App) -> Vec<Line> {
        let Some(own) = self.dock.upgrade() else { return Vec::new() };
        let dock = own.read(cx);
        dock.at(self.pane).map_or_else(Vec::new, |pane| lines(dock, pane, &self.typed(cx), cx))
    }

    /// Bring the line the cursor is on into sight, and with it the one past it on the way it went.
    fn reveal(&self, all: &[Line], down: bool) {
        let at = all.iter().enumerate().filter(|(_, l)| l.leads()).nth(self.on).map_or(0, |(at, _)| at);
        self.scroll.scroll_to_item(if down { (at + 1).min(all.len().saturating_sub(1)) } else { at.saturating_sub(1) });
    }

    fn walk(&mut self, by: isize, cx: &mut Context<Self>) {
        let all = self.lines(cx);
        let count = all.iter().filter(|l| l.leads()).count();
        if count > 0 {
            let was = self.on.min(count - 1);
            self.on = (was as isize + by).rem_euclid(count as isize) as usize;
            self.reveal(&all, self.on > was);
            cx.notify();
        }
    }

    /// The line the cursor is on. The last one may have been closed under it.
    fn under(&self, cx: &App) -> Option<Line> {
        let mut stops: Vec<Line> = self.lines(cx).into_iter().filter(Line::leads).collect();
        let at = self.on.min(stops.len().checked_sub(1)?);
        Some(stops.swap_remove(at))
    }

    /// The keys that close a tab close the one the cursor is on.
    fn shut(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(Line::Tab { id, .. }) = self.under(cx) {
            let dock = self.dock.clone();
            window.defer(cx, move |window, cx| {
                let _ = dock.update(cx, |d, cx| d.close(id, window, cx));
            });
        }
    }
}

impl Render for List {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let typed = !self.typed(cx).is_empty();
        let all = self.lines(cx);
        let own = self.dock.upgrade();
        let Some((dock, pane)) = own.as_ref().map(|d| d.read(cx)).and_then(|d| Some((d, d.at(self.pane)?))) else {
            // The strip went with the last tab that was closed in it.
            window.defer(cx, float::close);
            return Empty.into_any_element();
        };
        let stops = all.iter().filter(|l| l.leads()).count();
        let on = self.on.min(stops.saturating_sub(1));
        let (from, strip, count) = (self.dock.clone(), self.pane, pane.tabs.len());
        // What is typed is answered at once. A tab that closes lets the rest move up.
        let seat = (!typed).then(|| cx.entity_id());
        let (rows, grounds) = Pen { dock, pane, c, cx }.draw(&all, Some(on), seat, |at, line, body| {
            let (from, to) = (from.clone(), line.clone());
            body.when(at == on, |d| d.aria_active_descendant().child(self.glider.mark(line.key())))
                .on_mouse_move(cx.listener(move |this, _: &MouseMoveEvent, _, cx| {
                    if this.on != at {
                        this.on = at;
                        cx.notify();
                    }
                }))
                .on_click(move |_, window, cx| go(&from, strip, to.clone(), window, cx))
        });
        let tall = (f32::from(platform::room(window).height) * 0.62).min(540. * crate::theme::scale());
        let (every, fresh) = (self.dock.clone(), self.dock.clone());
        let chord = keys::spoken("new-tab", cx);
        col()
            .id("tabs")
            .role(Role::Dialog)
            .aria_label(format!("Tabs, {count} open"))
            .w_full()
            .capture_action(cx.listener(|this, _: &input::MoveUp, _, cx| {
                this.walk(-1, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, _: &input::MoveDown, _, cx| {
                this.walk(1, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, _: &input::Enter, window, cx| {
                if let Some(line) = this.under(cx) {
                    go(&this.dock, this.pane, line, window, cx);
                }
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|_, _: &input::Escape, window, cx| {
                window.defer(cx, float::close);
                cx.stop_propagation();
            }))
            .on_action(cx.listener(|this, _: &keys::CloseTab, window, cx| this.shut(window, cx)))
            .child(
                row()
                    .h(px(48.))
                    .px(px(16.))
                    .gap(px(10.))
                    .border_b_1()
                    .border_color(c.border)
                    .child(icon(i!("search"), 16., c.muted_fg))
                    .child(div().flex_1().min_w_0().text_size(px(14.)).child(ui::Input::new(&self.input).appearance(false)))
                    .child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(ui::plural(count, "tab"))),
            )
            .child(
                div().relative().overflow_hidden().children(grounds).child(self.glider.ground(Ground::new(c.lift, 10.))).child(
                    div()
                        .id("tab-lines")
                        .role(Role::ListBox)
                        .aria_label("Open tabs")
                        .track_scroll(&self.scroll)
                        .flex()
                        .flex_col()
                        .gap(px(2.))
                        .p(px(6.))
                        .max_h(gpui_kit::px(tall))
                        .overflow_y_scroll()
                        .children(rows)
                        .when(stops == 0, |d| d.child(div().px(px(10.)).py(px(16.)).text_size(px(13.)).text_color(c.muted_fg).child("Nothing by that name"))),
                )
                .child(more(&self.scroll, c.popover)),
            )
            .child(
                row()
                    .h(px(46.))
                    .px(px(8.))
                    .border_t_1()
                    .border_color(c.border)
                    .bg(c.well)
                    .rounded_b(px(15.))
                    // On the far side from the keys that close one: the foot comes up as they are pressed.
                    .when(closes(pane), |d| {
                        d.child(button("list-close-all", "Close all").look(Look::Ghost).on_click(move |_, window, cx| {
                            float::close(window, cx);
                            let _ = every.update(cx, |d, cx| close_all(d, strip, window, cx));
                        }))
                    })
                    .child(div().flex_1())
                    .child(
                        Button::new("list-new")
                            .tip("New tab in this strip")
                            .look(Look::Ghost)
                            .tint(c.foreground)
                            .glyph(i!("plus"))
                            .content(row().gap(px(8.)).child("New tab").when(!chord.is_empty() && !platform::coarse(), |d| d.child(ui::kbd(ui::chord(&chord), &c))))
                            .on_click(move |_, window, cx| {
                                float::close(window, cx);
                                let _ = fresh.update(cx, |d, cx| {
                                    d.front_pane(strip, window, cx);
                                    d.open(Route::NewTab, window, cx);
                                });
                            }),
                    ),
            )
            .into_any_element()
    }
}

// ---- over a phone's page ----

/// The page is left with Escape as well, wherever the caret is: what has it lies under the page.
pub(super) fn escapes(root: Stateful<Div>, cx: &Context<Dock>) -> Stateful<Div> {
    let leave = |this: &mut Dock, cx: &mut Context<Dock>| {
        this.overview = false;
        cx.stop_propagation();
        cx.notify();
    };
    root.capture_action(cx.listener(move |this, _: &input::Escape, _, cx| leave(this, cx))).capture_key_down(cx.listener(move |this, e: &KeyDownEvent, _, cx| {
        if e.keystroke.key == "escape" {
            leave(this, cx);
        }
    }))
}

impl Dock {
    /// Every tab, over the whole of a phone's screen. It comes down from the top of it, and what is for the
    /// thumb stands at its foot.
    pub(super) fn curtain(&self, open: f32, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let full = self.bounds.size.height;
        let bar = under_bar(window);
        let head = header_h() + bar;
        let (dock, pane) = (self, self.pane());
        let (strip, count, closes) = (pane.id, pane.tabs.len(), closes(pane));
        let all = lines(dock, pane, "", cx);
        // It opens on the tab in front, however far down that is, with the one after it in sight.
        let front = all.iter().position(|l| matches!(l, Line::Tab { id, .. } if pane.front().is_some_and(|t| t.id == *id))).map_or(0, |at| (at + 1).min(all.len() - 1));
        let held = window.use_keyed_state("overview-at", cx, |_, _| {
            let at = ScrollHandle::new();
            at.scroll_to_item(front);
            at
        });
        let (seat, at) = (held.entity_id(), held.read(cx).clone());
        // What has the keyboard here, and the line the arrows are on, by what it is.
        let kept = window.use_keyed_state("overview-keys", cx, |window, cx| {
            let keys = cx.focus_handle();
            // Asked for with a key, it is gone through with them.
            if window.last_input_was_keyboard() {
                let keys = keys.clone();
                window.defer(cx, move |window, cx| keys.focus(window, cx));
            }
            (keys, None::<String>)
        });
        let (keys, on) = kept.read(cx).clone();
        let stops: Vec<(usize, Line)> = all.iter().cloned().enumerate().filter(|(_, l)| l.leads()).collect();
        let own = pane.front().map(|t| t.id);
        let on = stops.iter().position(|(_, l)| on.as_ref().is_some_and(|on| l.key() == *on)).or_else(|| stops.iter().position(|(_, l)| matches!(l, Line::Tab { id, .. } if Some(*id) == own)));
        let lit = on.filter(|_| keys.is_focused(window) && window.last_input_was_keyboard());
        let walked = {
            let at = at.clone();
            cx.listener(move |this, e: &KeyDownEvent, window, cx| {
                let line = on.and_then(|on| stops.get(on)).map(|(_, l)| l.clone());
                match (cursor::step(&e.keystroke, on, stops.len(), cx), line) {
                    (Some(Step::To(to)), _) => {
                        at.scroll_to_item(stops[to].0);
                        let key = stops[to].1.key();
                        kept.update(cx, |kept, _| kept.1 = Some(key));
                        cx.notify();
                    }
                    (Some(Step::Open | Step::OpenNew), Some(line)) if !e.is_held => go(&this.me, strip, line, window, cx),
                    // As with the middle button, a pinned one stays.
                    (None, Some(Line::Tab { id, .. })) if e.keystroke.key == "delete" && !e.is_held && this.tab(id).is_some_and(|t| !t.pinned) => this.close(id, window, cx),
                    _ => return,
                }
                cx.stop_propagation();
            })
        };
        let (rows, grounds) = Pen { dock, pane, c: *c, cx }.draw(&all, None, Some(seat), |n, line, body| {
            let (from, to) = (dock.me.clone(), line.clone());
            body.when(lit == Some(n), |d| d.aria_active_descendant().shadow(ui::ring_in(c))).active(|s| s.opacity(0.75)).on_click(move |_, window, cx| go(&from, strip, to.clone(), window, cx))
        });
        div()
            .id("tab-overview")
            .role(Role::Dialog)
            .aria_label(format!("Tabs, {count} open"))
            .absolute()
            .top_0()
            .left_0()
            .right_0()
            .h(head + (full - head) * open)
            .overflow_hidden()
            .occlude()
            .bg(c.chrome)
            .opacity((open * 4.).min(1.))
            .shadow(ui::shadow_float(c))
            .child(
                col()
                    .absolute()
                    .top_0()
                    .left_0()
                    .right_0()
                    .h(full)
                    .pt(bar)
                    .opacity(((open - 0.2) / 0.8).clamp(0., 1.))
                    .child(
                        row()
                            .flex_shrink_0()
                            .h(px(HEAD))
                            .pl(px(18.))
                            .pr(px(8.))
                            .gap(px(7.))
                            .text_size(px(20.))
                            .child(div().font_weight(FontWeight::SEMIBOLD).child("Tabs"))
                            .child(div().text_color(c.muted_fg).child(count.to_string()))
                            .child(div().flex_1())
                            .when(closes, |d| {
                                d.child(button("overview-close-all", "Close all").look(Look::Ghost).dim(Dim::Md).h(px(40.)).rounded_full().on_click(cx.listener(move |this, _, window, cx| {
                                    close_all(this, strip, window, cx);
                                    this.overview = false;
                                    cx.notify();
                                })))
                            }),
                    )
                    .child(
                        div().relative().flex_1().min_h_0().overflow_hidden().children(grounds).child(
                            div()
                                .id("overview-rows")
                                .role(Role::ListBox)
                                .aria_label("Open tabs")
                                .track_focus(&keys.tab_stop(true))
                                .on_key_down(walked)
                                .track_scroll(&at)
                                .flex()
                                .flex_col()
                                .size_full()
                                .gap(fit(1., 2.))
                                .px(px(8.))
                                .pt(px(2.))
                                .pb(px(16.))
                                .overflow_y_scroll()
                                .children(rows),
                        )
                        .child(more(&at, c.chrome)),
                    )
                    .child(
                        row()
                            .flex_shrink_0()
                            .px(px(16.))
                            .pt(px(10.))
                            .pb(px(12.))
                            .gap(px(10.))
                            .border_t_1()
                            .border_color(c.border)
                            .child(button("overview-new", "New tab").look(Look::Outline).dim(Dim::Md).glyph(i!("plus")).flex_1().h(px(44.)).rounded_full().on_click(cx.listener(|this, _, window, cx| {
                                this.overview = false;
                                this.open(Route::NewTab, window, cx);
                            })))
                            .child(button("overview-done", "Done").look(Look::Primary).dim(Dim::Md).h(px(44.)).px(px(24.)).rounded_full().on_click(cx.listener(|this, _, _, cx| {
                                this.overview = false;
                                cx.notify();
                            }))),
                    ),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn tab(id: u64, group: Option<u64>, last: bool) -> Line {
        Line::Tab { id, group, last }
    }

    #[test]
    fn a_group_is_named_once_over_what_is_shown_of_it() {
        let lines = laid(&[(1, None), (2, Some(7)), (3, Some(7)), (4, Some(8)), (5, None)], "Recent threads", vec!["a".into()]);
        assert_eq!(lines, [tab(1, None, false), Line::Group(7), tab(2, Some(7), false), tab(3, Some(7), true), Line::Group(8), tab(4, Some(8), true), tab(5, None, false), Line::Name("Recent threads"), Line::Thread("a".into())]);
        // One that is all there is of its group is the first of it and the last, and no threads have no name.
        assert_eq!(laid(&[(3, Some(7))], "Threads", Vec::new()), [Line::Group(7), tab(3, Some(7), true)]);
        assert!(laid(&[], "Threads", Vec::new()).is_empty());
    }

    #[test]
    fn a_line_is_found_by_its_words_in_any_order() {
        let said = "Fix the login Storefront \u{b7} claude-opus Waiting on you";
        assert!(found("", said) && found("login fix", said) && found("  WAITING store", said));
        assert!(!found("login failed", said));
    }
}
