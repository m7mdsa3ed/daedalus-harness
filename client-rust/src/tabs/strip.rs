//! A strip that holds more tabs than it has room for. The wheel moves it along, and so does what is carried to
//! an end of it; the keyboard goes along it from tab to tab; and a tab that is out of sight, past an end of it or
//! behind a folded group, still says that it wants somebody.

use super::tab_menu;
use crate::{
    dock::{Aim, Dock, Pane, Side, Tab},
    float, i,
    motion::{self, Ground},
    panel::{self, Tone},
    tab_groups::{self, Piece},
    theme::{Colors, colors, px},
    ui::{self, Button, Dim, Look, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{cmp::Reverse, rc::Rc};

/// How near an end of its strip a carried tab has to be to move it along, and how many pixels a second that is
/// when it is held at the very end.
const REACH: f32 = 48.;
const PACE: f32 = 1_200.;
/// How much of an end is no place to read a tab while there is more past it: the strip fades there, and what
/// `Dock::edge` draws stands over it.
const EDGE: f32 = 48.;
/// A strip shorter than this has little more in sight than the tab in front, so what stands over its ends is small.
const SHORT: f32 = 400.;
/// How far before its own end a tab has its dot.
const DOT: f32 = 14.;
/// How many tabs a tooltip names.
pub(super) const NAMED: usize = 4;

/// The line round the tab in front, and round what stands over an end of the strip.
fn line(c: &Colors) -> Hsla {
    c.foreground.opacity(if c.dark { 0.13 } else { 0.1 })
}

/// What the tabs past an end of a strip have to say.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Past {
    /// The most pressing of it, and whose it is: the nearest to that end, when several are as pressing.
    pub status: (Tone, SharedString),
    pub piece: Piece,
    pub count: usize,
    says: String,
}

impl Pane {
    /// How much of the strip is out of sight past its left end.
    fn gone(&self) -> Pixels {
        -self.strip.offset().x
    }

    /// Have this much of it out of sight there, as far as there is more of it. False when nothing moved.
    fn go(&self, gone: Pixels) -> bool {
        let was = self.strip.offset();
        let x = -gone.clamp(Pixels::ZERO, self.strip.max_offset().x);
        self.strip.set_offset(point(x, was.y));
        x != was.x
    }

    /// The tab in front is not followed any longer: somebody has taken the strip somewhere else.
    fn let_go(&self) {
        self.shown.set((self.shown.get().0, 0));
    }

    /// Move it by hand. Less than nothing is on towards its right end.
    pub(crate) fn push(&self, by: Pixels) -> bool {
        self.let_go();
        self.go(self.gone() - by)
    }

    /// How fast it goes along under what is held here, in pixels a second. Clear of its ends it stands still, and
    /// so it does at an end with nothing past it.
    pub(crate) fn pull(&self, x: Pixels) -> f32 {
        let (seen, gone) = (self.strip.bounds(), self.gone());
        let near = |deep: Pixels| (deep / px(REACH)).clamp(0., 1.).powi(2) * PACE;
        let (back, on) = (near(seen.left() + px(REACH) - x), near(x + px(REACH) - seen.right()));
        if back > on && gone > Pixels::ZERO {
            back
        } else if on > back && gone < self.strip.max_offset().x {
            -on
        } else {
            0.
        }
    }

    /// Bring something of it into sight, clear of where its ends fade.
    pub(crate) fn reveal(&self, at: usize) {
        let Some(own) = self.strip.bounds_for_item(at) else { return };
        let seen = self.strip.bounds();
        let room = ((seen.size.width - own.size.width) * 0.5).clamp(Pixels::ZERO, px(EDGE));
        self.go(self.gone().max(own.right() - seen.right() + room).min(own.left() - seen.left() - room));
    }

    /// The end past which something of it is out of sight. A tab is once its dot cannot be read, and that is so
    /// near an end already, for as long as the strip goes on past it.
    fn beyond(&self, piece: Piece) -> Option<Side> {
        let dot = self.span(piece)?.1 - px(DOT);
        let (seen, gone) = (self.strip.bounds(), self.gone());
        // Less than a pixel is how it was rounded.
        if dot > seen.right() - px(EDGE) && gone < self.strip.max_offset().x - px(1.) {
            Some(Side::Right)
        } else if dot < seen.left() + px(EDGE) && gone > px(1.) {
            Some(Side::Left)
        } else {
            None
        }
    }

    /// What the keyboard is on, among what the strip was drawn of: where it went last, or whatever stands there
    /// now. Until it has gone anywhere that is the tab in front.
    pub(crate) fn under(&self) -> Option<usize> {
        let Some((piece, was)) = self.on.get() else { return self.shown_at() };
        let pieces = self.pieces.borrow();
        let last = pieces.len().checked_sub(1)?;
        Some(pieces.iter().position(|p| *p == piece).unwrap_or(was.min(last)))
    }
}

impl Dock {
    /// The tabs of a pane in their strip, with what lies behind them and what stands over its ends.
    pub(crate) fn strip_view(&self, pane: &Pane, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let c = colors(cx);
        let id = pane.id;
        let focus = window.use_keyed_state(("strip-focus", id), cx, |_, cx| cx.focus_handle()).read(cx).clone();
        pane.keys.replace(Some(focus.clone()));
        let typing = focus.is_focused(window);
        // A menu that was opened from here gives the keys back, and they are to be where they were.
        if !typing && !float::busy() {
            pane.on.set(None);
        }
        let on = pane.under().and_then(|at| pane.pieces.borrow().get(at).copied());
        pane.lit.set(on.filter(|_| typing && window.last_input_was_keyboard()));
        // Read off the last frame. Tabs come and go and windows change size, so it is read again once this one
        // is laid out, and drawn again if that has changed it.
        let sides = [Side::Left, Side::Right];
        let past = sides.map(|side| self.past(pane, side, cx));
        let edges: Vec<AnyElement> = sides.into_iter().zip(past.clone()).filter_map(|(side, past)| Some(self.edge(pane, side, past?, &c, window, cx))).collect();
        let this = cx.entity();
        let late = canvas(
            move |_, window, cx| {
                let dock = this.read(cx);
                if dock.at(id).is_some_and(|pane| sides.map(|side| dock.past(pane, side, cx)) != past) {
                    window.request_animation_frame();
                }
            },
            |_, _, _, _| {},
        );
        let (pieces, grounds) = self.pieces(pane, window, cx);
        let ground = Ground::new(c.background, 10.).line(line(&c)).shadow(ui::shadow_edge());
        div()
            .relative()
            .min_w_0()
            .children(grounds)
            .child(pane.glider.ground(ground))
            .child(
                row()
                    .id(("strip", id))
                    .role(Role::TabList)
                    .track_focus(&focus.clone().tab_stop(true))
                    .min_w_0()
                    .gap(px(2.))
                    .py(px(3.))
                    .overflow_x_scroll()
                    .track_scroll(&pane.strip)
                    .on_scroll(cx.listener(move |this, e: &ScrollEvent, window, cx| this.wheeled(id, e, window, cx)))
                    // The Tab key brings the keyboard here and a press never does: Delete would close a tab for
                    // somebody who has only picked one.
                    .on_any_mouse_down(|_, window, _| window.prevent_default())
                    .on_key_down(cx.listener(move |this, e: &KeyDownEvent, window, cx| this.keyed(id, &focus, e, window, cx)))
                    .children(pieces),
            )
            .children(edges)
            .child(late.absolute().size_0())
    }

    // ---- moving it along ----

    /// There is nothing above a strip or below it to go to, so a wheel that is turned over one goes along it, and
    /// the page it may lie over stays where it is. A finger that goes down there is still for the page.
    fn wheeled(&mut self, pane: u64, e: &ScrollEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(pane) = self.at(pane).filter(|p| p.strip.max_offset().x > Pixels::ZERO) else { return };
        if e.source != ScrollSource::Pointer || e.modifiers.control || e.modifiers.platform {
            return;
        }
        let by = e.delta.pixel_delta(window.line_height());
        // The strip takes what comes sideways by itself, and what has nothing sideways in it at all. `wheel` always
        // leaves a hair there, so a turn of the wheel is neither.
        let down = if by.x != Pixels::ZERO && by.y.abs() > by.x.abs() { by.y } else { Pixels::ZERO };
        if pane.push(down) {
            cx.notify();
        }
        cx.stop_propagation();
    }

    /// How fast the strip goes along that something is held over, if it does.
    pub(super) fn pull_at(&self, at: Point<Pixels>) -> f32 {
        match self.aim {
            Some(Aim::Slot(pane, ..)) => self.at(pane).map_or(0., |p| p.pull(at.x)),
            _ => 0.,
        }
    }

    /// What is held at an end of a strip that goes on past it brings the rest of it along, for as long as it is held.
    pub(super) fn creep(&mut self, window: &mut Window) {
        let at = window.mouse_position();
        let pull = self.pull_at(at);
        let Some((load, Aim::Slot(pane, ..))) = self.load.zip(self.aim).filter(|_| pull != 0.) else { return self.creeping.stop() };
        let by = px(pull * self.creeping.tick());
        if let Some(pane) = self.at(pane) {
            pane.push(by);
        }
        // Another place is under it now.
        self.aim = self.aim_at(at, load);
        window.request_animation_frame();
    }

    // ---- the keyboard ----

    /// A key, while the strip has them: the arrows go along it, and the rest is about what they are on.
    fn keyed(&mut self, id: u64, focus: &FocusHandle, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let (key, m) = (e.keystroke.key.as_str(), e.keystroke.modifiers);
        let menu = if m.shift { key == "f10" } else { matches!(key, "menu" | "contextmenu") };
        if m.control || m.alt || m.platform || m.shift && !menu {
            return;
        }
        let Some(pane) = self.at(id) else { return };
        let pieces = pane.pieces.borrow().clone();
        let Some((at, piece)) = pane.under().and_then(|at| Some((at, *pieces.get(at)?))) else { return };
        let last = pieces.len() - 1;
        let to = match key {
            "left" => Some(at.checked_sub(1).unwrap_or(last)),
            "right" => Some(if at == last { 0 } else { at + 1 }),
            "home" => Some(0),
            "end" => Some(last),
            _ => None,
        };
        if let Some(to) = to {
            pane.on.set(Some((pieces[to], to)));
            pane.let_go();
            pane.reveal(to);
            cx.notify();
            return cx.stop_propagation();
        }
        // Whatever the key does to it, the keyboard stays at this place in the strip.
        pane.on.set(Some((piece, at)));
        match (key, piece) {
            _ if menu => self.offer(pane, piece, window, cx),
            ("escape", _) => self.enter(id, window, cx),
            // Held down, they would go on to whatever comes next.
            ("enter" | "space" | "delete", _) if e.is_held => {}
            ("enter" | "space", Piece::Chip(group)) => self.edit_group(group, |g| g.folded = !g.folded, cx),
            ("enter" | "space", Piece::Tab(tab)) => {
                if let Some((pane, index)) = self.seat(tab) {
                    self.activate(pane, index, window, cx);
                    // A question on that page would have taken the keys, and the next one is for the strip.
                    focus.focus(window, cx);
                }
            }
            ("delete", Piece::Tab(tab)) => {
                // As with the middle button, a pinned one stays.
                if self.tab(tab).is_some_and(|t| !t.pinned) {
                    self.close(tab, window, cx);
                }
            }
            _ => return,
        }
        cx.stop_propagation();
    }

    /// What a right click on it opens, under it.
    fn offer(&self, pane: &Pane, piece: Piece, window: &mut Window, cx: &mut Context<Self>) {
        let Some((left, right)) = pane.span(piece) else { return };
        let (this, seen) = (self.me.clone(), pane.strip.bounds());
        // Either is drawn from the dock, which has this key in its hands.
        window.defer(cx, move |window, cx| match piece {
            Piece::Tab(id) => {
                let build: float::Build = Rc::new(move |menu, _, cx| tab_menu(menu, &this, id, cx));
                float::menu_at(point(left + px(12.), seen.bottom()), build, window, cx)
            }
            Piece::Chip(id) => tab_groups::open(this, id, Bounds::from_corners(point(left, seen.top() + px(3.)), point(right, seen.bottom() - px(3.))), window, cx),
        });
    }

    // ---- what is out of sight ----

    /// What a piece of a strip has to tell whoever looks elsewhere, the most pressing first. The chip of a folded
    /// group speaks for the tabs behind it.
    pub(super) fn news(&self, pane: &Pane, piece: Piece, cx: &App) -> Vec<(Tone, SharedString)> {
        let tabs: Vec<&Tab> = match piece {
            Piece::Tab(id) => pane.tabs.iter().filter(|t| t.id == id).collect(),
            Piece::Chip(id) if pane.group(id).is_some_and(|g| g.folded) => pane.run(id).collect(),
            Piece::Chip(_) => Vec::new(),
        };
        let mut news: Vec<(Tone, SharedString)> = tabs
            .into_iter()
            .filter_map(|tab| {
                let (tone, says) = self.status(tab, cx)?;
                (tone > Tone::Running).then(|| (tone, format!("{}: {says}", self.name(tab, cx)).into()))
            })
            .collect();
        news.sort_by_key(|(tone, _)| Reverse(*tone));
        news
    }

    /// The tabs past an end of a strip that want somebody. The one in front is not among them: its page is in sight.
    pub(crate) fn past(&self, pane: &Pane, side: Side, cx: &App) -> Option<Past> {
        let front = pane.front().map(|t| Piece::Tab(t.id));
        let pieces = pane.pieces.borrow();
        let out = pieces.iter().copied().filter(|p| Some(*p) != front && pane.beyond(*p) == Some(side));
        let mut found: Vec<(Piece, Vec<(Tone, SharedString)>)> = out.map(|p| (p, self.news(pane, p, cx))).filter(|(_, news)| !news.is_empty()).collect();
        // The nearest first, whichever end it is.
        if side == Side::Left {
            found.reverse();
        }
        let (piece, status) = found.iter().min_by_key(|(_, news)| Reverse(news[0].0)).map(|(piece, news)| (*piece, news[0].clone()))?;
        let mut all: Vec<(Tone, SharedString)> = found.into_iter().flat_map(|(_, news)| news).collect();
        all.sort_by_key(|(tone, _)| Reverse(*tone));
        let more = all.len().checked_sub(NAMED).filter(|n| *n > 0).map(|n| format!("and {n} more"));
        let says: Vec<String> = all.iter().take(NAMED).map(|(_, says)| says.to_string()).chain(more).collect();
        Some(Past { status, piece, count: all.len(), says: says.join("\n") })
    }

    /// What stands over an end of a strip for them: a dot, how many there are, and the way to them. Pressing it
    /// brings the most pressing one into sight.
    fn edge(&self, pane: &Pane, side: Side, past: Past, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let (pane_id, right, piece) = (pane.id, side == Side::Right, past.piece);
        let (tall, air) = if ui::finger(window) { (30., 7.) } else { (22., 6.) };
        let id = pane_id * 2 + u64::from(right);
        let shown = motion::arrive(("strip-past-shown", id), 0., 1., motion::QUICK, window, cx).clamp(0., 1.);
        let roomy = pane.strip.bounds().size.width >= px(SHORT);
        let way = roomy.then(|| icon(if right { i!("chevron-right") } else { i!("chevron-left") }, 12., c.muted_fg));
        let count = (past.count > 1).then(|| div().text_size(px(11.)).line_height(px(14.)).text_color(c.foreground).child(past.count.to_string()));
        let told = row().gap(px(4.)).children(panel::dot(&Some(past.status), c)).children(count);
        let key = Button::new(("strip-past", id))
            .tip(past.says)
            .look(Look::Ghost)
            .dim(Dim::Xs)
            // The arrows bring what is out of sight into it, and this goes once nothing is.
            .skip()
            .h(px(tall))
            .min_w(px(tall))
            .px(px(air))
            .content(row().gap(px(3.)).map(|d| if right { d.child(told).children(way) } else { d.children(way).child(told) }))
            .on_click(cx.listener(move |this, _, _, cx| {
                if let Some(pane) = this.at(pane_id)
                    && let Some(at) = pane.pieces.borrow().iter().position(|p| *p == piece)
                {
                    pane.let_go();
                    pane.reveal(at);
                    cx.notify();
                }
            }));
        let ground = row().rounded_full().bg(c.background).border_1().border_color(line(c)).shadow(ui::shadow_edge()).block_mouse_except_scroll().child(key);
        row().absolute().top_0().bottom_0().map(|d| if right { d.right_0() } else { d.left_0() }).opacity(shown).child(ground).into_any_element()
    }
}
