//! The canvas: the cards and the lines between them, to look over, move about, join up and pick.
//!
//! Nothing here scales by itself, so every size is said in flow units and drawn times the zoom.
//! One pair of handlers answers for the whole surface and works out what is under the pointer; only
//! the small controls on a card take their own presses.

use super::{
    bits,
    ink::Ink,
    meta::{self, FactTone, Face, NODE_W, Pt},
    model,
    picker,
    readable::{self, Trace},
    scene::{Card, Kind, Scene, Words},
    state::{Builder, CATALOG, Cue, Job},
    wires::{self, Activity, Wire},
};
use crate::{
    dock,
    float::{self, Item, Menu},
    flow::{READ, Rect, brought, towards},
    i, motion,
    pages::fetch,
    route::Route,
    theme::{self, FONT, MONO, colors, mix},
    ui::{self, col, icon, row, tip_of},
};
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    px as raw, *,
};
use serde_json::Value;
use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
    rc::Rc,
};
use crate::instant::Instant;

const LEAST: f32 = 0.05;
const MOST: f32 = 1.75;
/// Cards stop on this grid.
const GRID: f32 = 8.;
/// How far a key moves the view.
const PAN: f32 = 90.;
/// How near a way in a line has to be let go of to be joined to it.
const JOIN: f32 = 36.;
/// How long a run's light takes over one link.
const HOP: u128 = 550;
/// Under this no letter could be read, so none is drawn.
pub(crate) const LEGIBLE: f32 = 0.18;
/// Under this the names of the sections grow to be read from afar.
const LANDMARK: f32 = 0.6;
const MAP: (f32, f32) = (168., 108.);

/// How the flow is looked at: where its zero is on the canvas, and how large it is drawn.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Eye {
    pub x: f32,
    pub y: f32,
    pub zoom: f32,
}

impl Eye {
    pub fn flow(&self, p: Pt) -> Pt {
        ((p.0 - self.x) / self.zoom, (p.1 - self.y) / self.zoom)
    }
    pub fn screen(&self, p: Pt) -> Pt {
        (p.0 * self.zoom + self.x, p.1 * self.zoom + self.y)
    }
    /// The same place under the pointer, larger or smaller.
    pub fn zoomed(&self, at: Pt, zoom: f32) -> Self {
        let zoom = zoom.clamp(LEAST, MOST);
        let p = self.flow(at);
        Self { x: at.0 - p.0 * zoom, y: at.1 - p.1 * zoom, zoom }
    }
    /// All of a part of the flow in view, with air around it.
    pub fn fitting([left, top, right, bottom]: [f32; 4], (w, h): Pt, pad: f32, most: f32) -> Self {
        let (wide, tall) = ((right - left).max(1.), (bottom - top).max(1.));
        let zoom = (w / (wide * (1. + pad))).min(h / (tall * (1. + pad))).clamp(LEAST, most);
        Self { x: w / 2. - (left + right) / 2. * zoom, y: h / 2. - (top + bottom) / 2. * zoom, zoom }
    }
    pub(crate) fn towards(&self, to: &Self, t: f32) -> Self {
        let at = |a: f32, b: f32| a + (b - a) * t;
        Self { x: at(self.x, to.x), y: at(self.y, to.y), zoom: at(self.zoom, to.zoom) }
    }
}

fn snapped((x, y): Pt) -> Pt {
    ((x / GRID).round() * GRID, (y / GRID).round() * GRID)
}

/// How fast the view runs along while something is dragged near its edge.
fn drift(at: f32, whole: f32) -> f32 {
    const NEAR: f32 = 40.;
    let part = |d: f32| (d.clamp(1., NEAR)) / NEAR * 15.;
    if at < NEAR { part(NEAR - at) } else if at > whole - NEAR { -part(at - (whole - NEAR)) } else { 0. }
}

struct Going {
    from: Eye,
    to: Eye,
    start: Instant,
    ms: f32,
}

enum Drag {
    /// The view itself, from where the pointer was last.
    Pan { at: Pt, moved: bool },
    Cards { from: Pt, starts: Vec<(String, Pt)>, moved: bool },
    /// A new line out of a card, or back out of the way into one.
    Link { card: String, port: String, back: bool, start: Pt, to: Pt, onto: Option<(String, String)>, moved: bool },
    /// A box around the cards to pick.
    Around { from: Pt, to: Pt },
    Map { at: Pt },
}

#[derive(Clone, PartialEq, Debug)]
enum Over {
    Card(String),
    Out(String, String),
    In(String),
    Wire(String),
}

struct Note {
    edge: String,
    input: Entity<InputState>,
    _heard: Subscription,
}

/// The flow as it was before the last change that moved something, while it is still on its way.
struct Shift {
    from: Rc<Scene>,
    start: Instant,
}

/// How long a change takes to settle, in seconds.
const SHIFT: f32 = 0.42;

type Made = (Rc<Value>, model::Types, Option<Rc<Activity>>, Option<Rc<Value>>, Rc<Scene>);

pub struct Canvas {
    builder: Entity<Builder>,
    pub focus: FocusHandle,
    pub eye: Eye,
    place: Rc<Cell<Bounds<Pixels>>>,
    fitted: bool,
    going: Option<Going>,
    drag: Option<Drag>,
    over: Option<Over>,
    /// The line that was picked, while no card is.
    edge: Option<String>,
    note: Option<Note>,
    made: Option<Made>,
    /// The cards come in one after another when a signal is opened.
    opened: Option<Instant>,
    reading: HashMap<String, usize>,
    pub map: bool,
    shift: Option<Shift>,
    /// The card the arrows have come to, which need not be picked.
    at: Option<String>,
    /// What was picked when that was last looked at.
    chosen: Option<String>,
    /// Whether a frame before the key that is being read showed where the arrows are.
    keyed: bool,
}

/// Everything a drawing of the cards needs besides the cards.
struct Pen<'a> {
    ink: Ink,
    z: f32,
    builder: &'a Entity<Builder>,
    this: &'a Entity<Canvas>,
}

impl Pen<'_> {
    fn p(&self, n: f32) -> Pixels {
        raw(n * self.z)
    }
    fn face(&self, d: Div, face: Face) -> Div {
        let (size, weight, mono) = face.font();
        d.font_family(if mono { MONO } else { FONT }).text_size(self.p(size)).font_weight(FontWeight(weight))
    }
    /// Lines as they were broken when the card was measured.
    fn lines(&self, words: &Words, face: Face, line: f32, color: Hsla) -> Div {
        self.face(col(), face).text_color(color).children(words.lines.iter().map(|l| div().h(self.p(line)).line_height(self.p(line)).whitespace_nowrap().overflow_hidden().child(l.clone())))
    }
    fn more(&self, id: String, title: &str, whole: &str, mono: bool, line: f32) -> Stateful<Div> {
        let (title, whole) = (title.to_string(), whole.to_string());
        div()
            .id(SharedString::from(id))
            .h(self.p(line))
            .line_height(self.p(line))
            .text_size(self.p(11.5))
            .font_family(FONT)
            .font_weight(FontWeight::MEDIUM)
            .text_color(self.ink.c.primary)
            .cursor_pointer()
            .hover(|s| s.underline())
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child("See more")
            .on_click(move |e, window, cx| {
                cx.stop_propagation();
                let (title, whole) = (title.clone(), whole.clone());
                bits::popover(e.position(), 320., move |_, _| {
                    div().id("see-more").max_h(theme::px(320.)).overflow_y_scroll().p(theme::px(14.)).child(col().gap(theme::px(4.)).child(div().text_size(theme::px(12.5)).font_weight(FontWeight::SEMIBOLD).child(title.clone())).child(div().text_size(theme::px(12.)).line_height(theme::px(19.)).when(mono, |d| d.font_family(MONO)).child(whole.clone()))).into_any_element()
                }, window, cx)
            })
    }
    /// Where a line starts or ends. `warm` is how far it has answered the pointer.
    fn handle(&self, at: Pt, warm: f32, taking: bool) -> Div {
        let warm = if taking { 1. } else { warm };
        let grown = if taking { 1.5 } else { 1. + 0.35 * warm };
        let side = meta::HANDLE * grown;
        div()
            .absolute()
            .left(self.p(at.0 - side / 2.))
            .top(self.p(at.1 - side / 2.))
            .size(self.p(side))
            .rounded_full()
            .border(raw(self.z.max(0.6) * 1.5))
            .border_color(ui::blend(self.ink.line_strong, self.ink.c.primary, warm))
            .bg(ui::blend(self.ink.c.card, self.ink.c.primary, warm))
            .when(taking, |d| d.shadow(vec![BoxShadow::new(raw(0.), raw(0.), self.ink.accent_soft).spread_radius(self.p(4.))]))
    }
}

impl Canvas {
    pub fn new(builder: Entity<Builder>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        measure_here(window);
        cx.observe(&builder, |this, b, cx| {
            if let Some(card) = &b.read(cx).selected {
                this.edge = None;
                // The arrows go on from what was picked last, wherever that was done.
                if this.chosen.as_ref() != Some(card) {
                    this.at = Some(card.clone());
                }
            }
            this.chosen = b.read(cx).selected.clone();
            cx.notify()
        })
        .detach();
        cx.subscribe(&builder, |this, _, cue, cx| match cue {
            Cue::Fit { cards, pad, ms } => this.fit(cards.as_deref(), *pad, *ms, cx),
            Cue::Look(card) => this.look(card, cx),
            _ => {}
        })
        .detach();
        Self { builder, focus: cx.focus_handle().tab_stop(true), eye: Eye { x: 0., y: 0., zoom: 1. }, place: Default::default(), fitted: false, going: None, drag: None, over: None, edge: None, note: None, made: None, opened: Some(Instant::now()), reading: HashMap::new(), map: true, shift: None, at: None, chosen: None, keyed: false }
    }

    fn scene(&mut self, cx: &mut Context<Self>) -> Rc<Scene> {
        let catalog = fetch(CATALOG, cx);
        let b = self.builder.read(cx);
        let (def, types, activity) = (b.def().clone(), b.types.clone(), b.activity().cloned());
        let same = |a: &Option<Rc<Activity>>| match (a, &activity) {
            (Some(a), Some(b)) => Rc::ptr_eq(a, b),
            (None, None) => true,
            _ => false,
        };
        if let Some((d, t, a, c, scene)) = &self.made
            && Rc::ptr_eq(d, &def)
            && t.same(&types)
            && same(a)
            && c.as_ref().map(Rc::as_ptr) == catalog.as_ref().map(Rc::as_ptr)
        {
            return scene.clone();
        }
        let slug = model::text(b.signal(), "slug").to_string();
        let scene = Rc::new(Scene::new(&def, &types, activity.as_deref(), catalog.as_deref().unwrap_or(&Value::Null), &slug));
        let old = self.made.replace((def, types, activity, catalog, scene.clone())).map(|m| m.4);
        // Tidied, added to or taken from, the cards go to where they belong now. What is being dragged
        // is there already.
        if let Some(from) = old.filter(|_| self.fitted && self.drag.is_none() && !motion::calm())
            && (from.cards.len() != scene.cards.len() || scene.cards.iter().any(|c| from.card(&c.id).is_none_or(|was| (was.rect[0] - c.rect[0]).abs() + (was.rect[1] - c.rect[1]).abs() > 1.)))
        {
            self.shift = Some(Shift { from, start: Instant::now() });
        }
        scene
    }

    /// How far along the last change is.
    fn settled(&self) -> f32 {
        self.shift.as_ref().map_or(1., |s| ui::ease_out((s.start.elapsed().as_secs_f32() / SHIFT).clamp(0., 1.)))
    }

    /// Where a card is drawn: on its way, while it is.
    fn stands(&self, card: &Card) -> [f32; 4] {
        let [x, y, w, h] = card.rect;
        let Some(was) = self.shift.as_ref().and_then(|s| s.from.card(&card.id)) else { return card.rect };
        let t = self.settled();
        [was.rect[0] + (x - was.rect[0]) * t, was.rect[1] + (y - was.rect[1]) * t, w, h]
    }

    // ---- the view ----

    pub fn bounds(&self) -> Bounds<Pixels> {
        self.place.get()
    }
    fn size(&self) -> Pt {
        let s = self.place.get().size;
        (f32::from(s.width), f32::from(s.height))
    }
    /// A place in the window as one on the canvas.
    fn here(&self, p: Point<Pixels>) -> Pt {
        let o = self.place.get().origin;
        (f32::from(p.x - o.x), f32::from(p.y - o.y))
    }
    pub fn go(&mut self, to: Eye, ms: u64, cx: &mut Context<Self>) {
        if ms == 0 || motion::calm() {
            (self.eye, self.going) = (to, None);
        } else {
            self.going = Some(Going { from: self.eye, to, start: Instant::now(), ms: ms as f32 });
        }
        cx.notify();
    }
    pub fn fit(&mut self, cards: Option<&[String]>, pad: f32, ms: u64, cx: &mut Context<Self>) {
        if self.size().0 < 2. {
            self.fitted = false;
            return;
        }
        let scene = self.scene(cx);
        let around = cards.map_or(Some(scene.around), |ids| scene.around(ids)).filter(|a| a[2] > a[0]);
        let to = around.map_or(Eye { x: self.size().0 / 2., y: self.size().1 / 2., zoom: 1. }, |a| Eye::fitting(a, self.size(), pad, 1.));
        self.go(to, ms, cx);
    }
    pub fn zoom_by(&mut self, by: f32, cx: &mut Context<Self>) {
        let from = self.going.as_ref().map_or(self.eye, |g| g.to);
        let (w, h) = self.size();
        self.go(from.zoomed((w / 2., h / 2.), from.zoom * by), 160, cx);
    }
    fn look(&mut self, card: &str, cx: &mut Context<Self>) {
        let scene = self.scene(cx);
        let Some([x, y, w, h]) = scene.rects.get(card).copied() else { return };
        let zoom = self.eye.zoom.clamp(1., 1.3);
        let (wide, tall) = self.size();
        self.go(Eye { x: wide / 2. - (x + w / 2.) * zoom, y: tall / 2. - (y + h / 2.) * zoom, zoom }, 280, cx);
    }

    // ---- the pointer ----

    fn hit(&mut self, p: Pt, cx: &mut Context<Self>) -> Option<Over> {
        let scene = self.scene(cx);
        let reach = 8f32.max(6. / self.eye.zoom).min(14.);
        if let Some((c, port)) = scene.way_out(p, reach) {
            return Some(Over::Out(c.id.clone(), port.into()));
        }
        if let Some((c, _)) = scene.way_in(p, reach) {
            return Some(Over::In(c.id.clone()));
        }
        if let Some(c) = scene.at(p) {
            return Some(Over::Card(c.id.clone()));
        }
        scene.wire_at(p, 10.).map(|w| Over::Wire(w.id.clone()))
    }

    fn press(&mut self, e: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus, cx);
        // Or it would be taken again from what this opens.
        window.prevent_default();
        self.going = None;
        let at = self.here(e.position);
        let p = self.eye.flow(at);
        let scene = self.scene(cx);
        let several = e.modifiers.shift || e.modifiers.secondary(cx);
        match self.hit(p, cx) {
            Some(Over::Out(card, port)) => {
                let start = scene.card(&card).and_then(|c| c.ways_out.iter().find(|(id, _)| *id == port).map(|(_, h)| (c.rect[0] + h.0, c.rect[1] + h.1))).unwrap_or(p);
                self.drag = Some(Drag::Link { card, port, back: false, start, to: p, onto: None, moved: false });
            }
            Some(Over::In(card)) => {
                let start = scene.card(&card).and_then(|c| c.way_in.map(|h| (c.rect[0] + h.0, c.rect[1] + h.1))).unwrap_or(p);
                self.drag = Some(Drag::Link { card, port: String::new(), back: true, start, to: p, onto: None, moved: false });
            }
            Some(Over::Card(card)) => {
                let flows = scene.card(&card).is_some_and(Card::flows);
                if several && flows {
                    self.builder.update(cx, |b, cx| b.toggle(&card, cx));
                    return;
                }
                let b = self.builder.read(cx);
                let mut ids = if b.is_picked(&card) && !b.also.is_empty() { b.picked() } else { vec![card.clone()] };
                // The one under the pointer is the one that stops on the grid.
                ids.sort_by_key(|id| *id != card);
                let starts = ids.into_iter().filter_map(|id| scene.rects.get(&id).map(|r| (id, (r[0], r[1])))).collect();
                self.drag = Some(Drag::Cards { from: p, starts, moved: false });
            }
            Some(Over::Wire(id)) => {
                self.builder.update(cx, |b, cx| b.select(None, cx));
                (self.edge, self.at) = (Some(id), None);
            }
            None if e.click_count == 2 => {
                self.drag = None;
                picker::open(&self.builder, picker::For { at: Some((p.0 - NODE_W / 2., p.1 - 26.)), from: None }, Bounds::new(e.position, size(raw(2.), raw(2.))), window, cx);
            }
            None if several => self.drag = Some(Drag::Around { from: p, to: p }),
            None => self.drag = Some(Drag::Pan { at, moved: false }),
        }
        cx.notify();
    }

    fn moved(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) {
        let at = self.here(position);
        let (eye, p, whole) = (self.eye, self.eye.flow(at), self.size());
        let scene = self.scene(cx);
        let Some(drag) = &mut self.drag else { return };
        match drag {
            Drag::Pan { at: last, moved } => {
                *moved |= (at.0 - last.0).hypot(at.1 - last.1) > 1.;
                if *moved {
                    (self.eye.x, self.eye.y) = (eye.x + at.0 - last.0, eye.y + at.1 - last.1);
                    *last = at;
                }
            }
            Drag::Cards { from, starts, moved } => {
                *moved |= (p.0 - from.0).hypot(p.1 - from.1) * eye.zoom > 2.;
                let Some(lead) = starts.first().map(|s| s.1).filter(|_| *moved) else { return };
                let to = snapped((lead.0 + p.0 - from.0, lead.1 + p.1 - from.1));
                let by = (to.0 - lead.0, to.1 - lead.1);
                let places: Vec<(String, Pt)> = starts.iter().map(|(id, s)| (id.clone(), (s.0 + by.0, s.1 + by.1))).collect();
                self.builder.update(cx, |b, cx| {
                    let next = model::Snapshot { def: Rc::new(model::move_cards(b.def(), &places)), settings: b.settings().clone() };
                    b.set(next, true, cx)
                });
            }
            Drag::Link { card, port: _, back, start, to, onto, moved } => {
                *moved |= (p.0 - start.0).hypot(p.1 - start.1) * eye.zoom > 6.;
                *to = p;
                *onto = if *back { scene.way_out(p, JOIN).map(|(c, port)| (c.id.clone(), port.to_string())) } else { scene.way_in(p, JOIN).map(|(c, _)| (c.id.clone(), String::new())) }.filter(|(c, _)| c != card);
            }
            Drag::Around { to, .. } => *to = p,
            Drag::Map { at: last } => {
                let scale = map_scale(&scene, eye, whole).0;
                (self.eye.x, self.eye.y) = (eye.x - (at.0 - last.0) * scale * eye.zoom, eye.y - (at.1 - last.1) * scale * eye.zoom);
                *last = at;
            }
        }
        cx.notify();
    }

    /// The button came up. What was carried stays where it was last seen.
    fn release(&mut self, position: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let p = self.eye.flow(self.here(position));
        let scene = self.scene(cx);
        cx.notify();
        match self.drag.take() {
            Some(Drag::Pan { moved: false, .. }) => {
                (self.edge, self.at) = (None, None);
                self.builder.update(cx, |b, cx| b.select(None, cx));
            }
            Some(Drag::Cards { moved: true, .. }) => self.builder.update(cx, |b, cx| {
                let now = b.history.present.clone();
                b.set(now, false, cx)
            }),
            Some(Drag::Cards { starts, .. }) => {
                self.edge = None;
                let Some((card, _)) = starts.into_iter().next() else { return };
                self.at = Some(card.clone());
                self.open(card, cx);
            }
            Some(Drag::Link { card, port, back, onto, moved, .. }) => match onto {
                Some((other, _)) if !back => self.builder.update(cx, |b, cx| b.connect(&card, &port, &other, cx)),
                Some((other, port)) => self.builder.update(cx, |b, cx| b.connect(&other, &port, &card, cx)),
                None if moved && !back => {
                    picker::open(&self.builder, picker::For { at: Some((p.0, p.1 - 26.)), from: Some((card, port)) }, Bounds::new(position, size(raw(2.), raw(2.))), window, cx);
                }
                None => {}
            },
            Some(Drag::Around { from, to }) => {
                let (l, r, t, b) = (from.0.min(to.0), from.0.max(to.0), from.1.min(to.1), from.1.max(to.1));
                let inside = scene.cards.iter().filter(|c| c.flows() && c.rect[0] < r && c.rect[0] + c.rect[2] > l && c.rect[1] < b && c.rect[1] + c.rect[3] > t).map(|c| c.id.clone()).collect();
                self.edge = None;
                self.builder.update(cx, |b, cx| b.pick_all(inside, cx));
            }
            _ => {}
        }
    }

    fn hover(&mut self, e: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        if self.drag.is_some() {
            return;
        }
        let p = self.eye.flow(self.here(e.position));
        let over = self.hit(p, cx);
        if over != self.over {
            self.over = over;
            cx.notify();
        }
    }

    fn wheel(&mut self, e: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        cx.stop_propagation();
        self.going = None;
        let by = crate::wheel::whole(e);
        let (dx, dy) = (f32::from(by.x), f32::from(by.y));
        // A finger moves the paper; a wheel comes nearer to it.
        if e.source == ScrollSource::Touch {
            (self.eye.x, self.eye.y) = (self.eye.x + dx, self.eye.y + dy);
        } else {
            // A pinch arrives as a wheel with ctrl held, in much smaller steps.
            let pinch = e.modifiers.control && ui::ON_MAC.load(std::sync::atomic::Ordering::Relaxed);
            let by = 2f32.powf(dy * 0.002 * if pinch { 10. } else { 1. });
            self.eye = self.eye.zoomed(self.here(e.position), self.eye.zoom * by.clamp(0.25, 4.));
        }
        cx.notify();
    }

    // ---- the keys ----

    /// What the canvas does with a key while it has them. Everything else is the page's (`Page::key`).
    fn key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if !self.focus.is_focused(window) {
            return;
        }
        // While steps are gone over, the keys that do that are the page's too.
        if matches!(e.keystroke.key.as_str(), "enter" | "left") && self.builder.read(cx).review.current().is_some() {
            return;
        }
        let m = e.keystroke.modifiers;
        let scene = self.scene(cx);
        let at = self.at.clone().filter(|id| scene.card(id).is_some());
        if float::menu_key(&e.keystroke) {
            cx.stop_propagation();
            return self.menu_here(at, window, cx);
        }
        if m.alt {
            return;
        }
        let held = m.secondary(cx);
        let way = match e.keystroke.key.as_str() {
            "left" => (-1., 0.),
            "right" => (1., 0.),
            "up" => (0., -1.),
            "down" => (0., 1.),
            key @ ("=" | "+" | "-") if !held => {
                cx.stop_propagation();
                return self.zoom_by(if key == "-" { 1. / 1.2 } else { 1.2 }, cx);
            }
            "enter" if !m.modified() => {
                let Some(card) = at else { return };
                cx.stop_propagation();
                return self.open(card, cx);
            }
            "space" if !m.modified() => {
                let Some(card) = at.filter(|id| scene.card(id).is_some_and(Card::flows)) else { return };
                cx.stop_propagation();
                return self.builder.update(cx, |b, cx| b.toggle(&card, cx));
            }
            // Only a card that the last frame showed the cursor on. This key itself makes the ring come out.
            "delete" | "backspace" if !held && self.keyed && self.edge.is_none() && self.builder.read(cx).picked().is_empty() => {
                let Some(card) = at else { return };
                cx.stop_propagation();
                return self.builder.update(cx, |b, cx| b.remove(vec![card], cx));
            }
            _ => return,
        };
        cx.stop_propagation();
        if held {
            // The paper goes the other way, as under a wheel.
            let from = self.going.as_ref().map_or(self.eye, |g| g.to);
            return self.go(Eye { x: from.x - way.0 * PAN, y: from.y - way.1 * PAN, zoom: from.zoom }, 120, cx);
        }
        if m.shift {
            return self.shift_by((way.0 * GRID, way.1 * GRID), at, &scene, cx);
        }
        let rects: Vec<Rect> = scene.cards.iter().map(|c| Rect { x: c.rect[0], y: c.rect[1], w: c.rect[2], h: c.rect[3] }).collect();
        let to = match at.and_then(|at| scene.cards.iter().position(|c| c.id == at)) {
            Some(n) => towards(&rects[n], rects.iter().copied().enumerate().filter(|(k, _)| *k != n), way),
            // It comes in at the start of the flow.
            None => {
                let order = scene.reading();
                (0..scene.cards.len()).min_by_key(|n| order.get(&scene.cards[*n].id).copied().unwrap_or(usize::MAX))
            }
        };
        if let Some(n) = to {
            self.at = Some(scene.cards[n].id.clone());
            let from = self.going.as_ref().map_or(self.eye, |g| g.to);
            let near = if from.zoom < READ { from.zoomed((self.size().0 / 2., self.size().1 / 2.), READ) } else { from };
            self.go(brought(near, &rects[n], self.size(), 0.), 220, cx);
        }
    }

    /// What a press on a card does.
    fn open(&mut self, card: String, cx: &mut Context<Self>) {
        self.edge = None;
        self.builder.update(cx, |b, cx| match model::handler_of(&card).or(model::interrupt_of(&card)) {
            Some(id) => b.open_event(id.to_string(), cx),
            None => b.select(Some(card), cx),
        });
    }

    /// Move what is picked, or the card the arrows are on, by a step of the grid.
    fn shift_by(&mut self, by: Pt, at: Option<String>, scene: &Scene, cx: &mut Context<Self>) {
        let picked = self.builder.read(cx).picked();
        let ids: Vec<String> = if picked.is_empty() || at.as_ref().is_some_and(|at| !picked.contains(at)) { at.into_iter().collect() } else { picked };
        let places: Vec<(String, Pt)> = ids.into_iter().filter_map(|id| scene.rects.get(&id).map(|r| (id, snapped((r[0] + by.0, r[1] + by.1))))).collect();
        if !places.is_empty() {
            self.builder.update(cx, |b, cx| {
                let next = model::Snapshot { def: Rc::new(model::move_cards(b.def(), &places)), settings: b.settings().clone() };
                b.set(next, false, cx)
            });
        }
    }

    /// The menu of the card the arrows are on, or of the canvas.
    fn menu_here(&mut self, at: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        let place = self.place.get();
        let scene = self.scene(cx);
        let Some(card) = at.as_ref().and_then(|at| scene.card(at)) else {
            let middle = self.eye.flow((self.size().0 / 2., self.size().1 / 2.));
            let build = self.ground_menu(middle, Bounds::centered_at(place.center(), size(raw(2.), raw(2.))));
            return float::menu_at(place.center(), build, window, cx);
        };
        if !card.flows() {
            return;
        }
        let seat = self.seat_of(card.rect);
        let build = self.card_menu(card.id.clone(), cx);
        float::menu_by_key(seat, build, window, cx);
    }

    /// Where in the window a box of the flow is.
    fn seat_of(&self, [x, y, w, h]: [f32; 4]) -> Bounds<Pixels> {
        let origin = self.place.get().origin;
        let at = |p: Pt| {
            let p = self.eye.screen(p);
            origin + point(raw(p.0), raw(p.1))
        };
        Bounds::from_corners(at((x, y)), at((x + w, y + h)))
    }

    /// What can be done with a card and with whatever is picked along with it.
    fn card_menu(&mut self, card: String, cx: &mut Context<Self>) -> float::Build {
        let builder = self.builder.clone();
        if !builder.read(cx).is_picked(&card) {
            builder.update(cx, |b, cx| b.select(Some(card.clone()), cx));
        }
        let picked = builder.read(cx).picked();
        let (this, scene) = (cx.entity(), self.scene(cx));
        Rc::new(move |menu, _, cx| {
            let steps = picked.iter().filter(|c| model::trigger_of(c).is_none()).count();
            let act = |f: fn(&mut Builder, &[String], &mut Context<Builder>)| {
                let (b, picked) = (builder.clone(), picked.clone());
                move |_: &ClickEvent, _: &mut Window, cx: &mut App| b.update(cx, |b, cx| f(b, &picked, cx))
            };
            let menu = menu
                .width(208.)
                .item(Item::new("Copy").glyph(i!("copy")).keys("secondary-c").disabled(steps == 0).on_click(act(|b, c, cx| b.copy(c, cx))))
                .item(Item::new("Duplicate").glyph(i!("copy-plus")).on_click(act(|b, c, cx| b.duplicate(c, cx))));
            let menu = match scene.card(&card).filter(|_| picked.len() == 1) {
                Some(own) => joins(menu.separator(), &this, &builder, &scene, own, cx),
                None => menu,
            };
            menu.separator().item(Item::new("Delete").glyph(i!("trash")).keys("delete").danger().on_click(act(|b, c, cx| b.remove(c.to_vec(), cx))))
        })
    }

    /// What can be done where there is no card. `p` is that place on the canvas.
    fn ground_menu(&self, p: Pt, from: Bounds<Pixels>) -> float::Build {
        let builder = self.builder.clone();
        let at = (p.0 - NODE_W / 2., p.1 - 26.);
        Rc::new(move |menu, _, cx| {
            let (add, paste, tidy) = (builder.clone(), builder.clone(), builder.clone());
            menu.width(208.)
                .item(Item::new("Add step").glyph(i!("plus")).value("Dbl-click").on_click(move |_, window, cx| picker::open(&add, picker::For { at: Some(at), from: None }, from, window, cx)))
                .item(Item::new("Paste").glyph(i!("clipboard-paste")).keys("secondary-v").disabled(builder.read(cx).copied.is_none()).on_click(move |_, _, cx| paste.update(cx, |b, cx| b.paste(Some(at), cx))))
                .separator()
                .item(Item::new("Tidy layout").glyph(i!("network")).keys("l").on_click(move |_, _, cx| tidy.update(cx, |b, cx| b.tidy(model::down(b.def()), cx))))
        })
    }

    fn menu(&mut self, e: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus, cx);
        // Or it would be taken again from what this opens.
        window.prevent_default();
        let p = self.eye.flow(self.here(e.position));
        let over = self.scene(cx).at(p).map(|c| (c.id.clone(), c.flows()));
        match over {
            Some((_, false)) => return,
            Some((card, true)) => {
                let build = self.card_menu(card, cx);
                float::menu_at(e.position, build, window, cx);
            }
            None => {
                let build = self.ground_menu(p, Bounds::new(e.position, size(raw(2.), raw(2.))));
                float::menu_at(e.position, build, window, cx);
            }
        }
        // It is answered: a finger that was held for this does not also tap.
        cx.stop_propagation();
    }

    /// Take out what is picked: cards, or the line.
    pub fn remove_picked(&mut self, cx: &mut Context<Self>) {
        let picked = self.builder.read(cx).picked();
        if !picked.is_empty() {
            self.builder.update(cx, |b, cx| b.remove(picked, cx));
        } else if let Some(edge) = self.edge.take() {
            let scene = self.scene(cx);
            if scene.wires.iter().any(|w| w.id == edge && w.removable()) {
                self.builder.update(cx, |b, cx| b.remove_link(&edge, cx));
            }
            cx.notify();
        }
    }
    pub fn let_go(&mut self, cx: &mut Context<Self>) {
        (self.edge, self.note, self.drag) = (None, None, None);
        cx.notify();
    }

    fn describe(&mut self, wire: &Wire, window: &mut Window, cx: &mut Context<Self>) {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("What this link means").default_value(wire.note.clone()));
        input.update(cx, |i, cx| i.focus(window, cx));
        let heard = cx.subscribe_in(&input, window, |this, input, e: &InputEvent, window, cx| {
            if matches!(e, InputEvent::PressEnter { .. } | InputEvent::Blur) {
                if matches!(e, InputEvent::PressEnter { .. }) {
                    window.focus(&this.focus, cx);
                }
                let words = input.read(cx).value().to_string();
                if let Some(note) = this.note.take() {
                    this.builder.update(cx, |b, cx| b.describe_link(&note.edge, &words, cx));
                }
                cx.notify();
            }
        });
        self.note = Some(Note { edge: wire.id.clone(), input, _heard: heard });
        cx.notify();
    }

    /// Run along when something is dragged to the edge.
    fn run_along(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !matches!(self.drag, Some(Drag::Cards { moved: true, .. } | Drag::Link { moved: true, .. } | Drag::Around { .. })) {
            return;
        }
        let pointer = window.mouse_position();
        let (at, whole) = (self.here(pointer), self.size());
        let by = (drift(at.0, whole.0), drift(at.1, whole.1));
        if by != (0., 0.) {
            (self.eye.x, self.eye.y) = (self.eye.x + by.0, self.eye.y + by.1);
            let this = cx.entity();
            window.defer(cx, move |_, cx| this.update(cx, |this, cx| this.moved(pointer, cx)));
            window.request_animation_frame();
        }
    }

    // ---- drawing ----

    fn draw_card(&self, card: &Card, pen: &Pen, look: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
        let (ink, c, z) = (&pen.ink, &pen.ink.c, pen.z);
        let [x, y, w, h] = self.stands(card);
        let (sx, sy) = self.eye.screen((x, y));
        let tone = ink.cat(&card.cat);
        let on = look.picked.contains(&card.id);
        let hovered = self.over.as_ref().is_some_and(|o| *o == Over::Card(card.id.clone()));
        let lifted = matches!(&self.drag, Some(Drag::Cards { starts, moved: true, .. }) if starts.iter().any(|s| s.0 == card.id));
        let warm = motion::follow(SharedString::from(format!("card-{}", card.id)), if hovered && !lifted { 1. } else { 0. }, motion::QUICK, window, cx).clamp(0., 1.);
        let halo = motion::follow(SharedString::from(format!("card-on-{}", card.id)), if on { 1. } else { 0. }, motion::MORPH, window, cx).max(0.);
        let lit = look.spotlight.as_ref().is_none_or(|s| s.contains(&card.id));
        let (from, whole) = self.arriving(&card.id);
        let base = div().absolute().left(raw(sx)).top(raw(sy + (1. - from) * 6. - 2. * z * warm)).w(pen.p(w)).h(pen.p(h)).opacity(from * if lit { 1. } else { 0.2 });
        let _ = whole;
        if card.kind == Kind::Note {
            return base
                .rounded(pen.p(10.))
                .border(raw(z.max(0.5)))
                .border_dashed()
                .border_color(if on { c.primary } else { ink.line_strong })
                .bg(mix(c.warning, 8., c.card))
                .px(pen.p(12.))
                .py(pen.p(9.))
                .when(z > LEGIBLE, |d| d.child(pen.lines(&card.notes, Face::Desc, 15., ink.soft)))
                .into_any_element();
        }
        let state = look.activity.as_ref().map(|a| if a.current.as_deref() == Some(&card.id) { State::Current } else if a.visited.contains(&card.id) { State::Visited } else { State::Idle }).filter(|_| card.kind == Kind::Step);
        let bad = look.trouble.get(&card.id).copied();
        let event = matches!(card.kind, Kind::Interrupt | Kind::Handler);
        let line = if on {
            if c.dark { mix(c.ring, 80., c.foreground) } else { c.primary }
        } else if bad == Some(true) {
            mix(c.destructive, 60., c.border)
        } else {
            match state {
                Some(State::Current) => mix(c.primary, 40., c.border),
                Some(State::Visited) => mix(c.primary, 45., c.border),
                _ => ui::blend(mix(tone, 22., c.border), ink.line_strong, warm),
            }
        };
        let (top, foot) = if c.dark { (14., 5.) } else { (9., 3.) };
        let shade = |y: f32, blur: f32, spread: f32, alpha: f32| BoxShadow::new(raw(0.), pen.p(y), hsla(0., 0., 0., alpha)).blur_radius(pen.p(blur)).spread_radius(pen.p(spread));
        let mut shadow = if lifted || on { vec![shade(10., 24., -10., if c.dark { 0.6 } else { 0.22 })] } else { vec![shade(6. + 8. * warm, 16. + 14. * warm, -10., if c.dark { 0.6 } else { 0.22 + 0.08 * warm })] };
        if halo > 0.01 {
            shadow.push(BoxShadow::new(raw(0.), raw(0.), ink.accent_soft).spread_radius(raw((3. * z).max(1.5) * halo)));
        }
        if state == Some(State::Current) {
            shadow.push(BoxShadow::new(raw(0.), raw(0.), c.primary.opacity(0.4)).blur_radius(pen.p(24.)).spread_radius(pen.p(-4.)));
        }
        let own = |part: &str| format!("{part}-{}", card.id);
        let small = z <= LEGIBLE;
        let mut body = div()
            .absolute()
            .inset_0()
            .rounded(pen.p(14.))
            .bg(linear_gradient(180., linear_color_stop(mix(tone, top, c.card), 0.), linear_color_stop(mix(tone, foot, c.card), 0.7)))
            .border(raw(z.max(0.5)))
            .border_color(line)
            .when(event, |d| d.border_dashed())
            // It would show through a card that is half there.
            .when(state != Some(State::Idle), |d| d.shadow(shadow))
            .when(state == Some(State::Idle), |d| d.opacity(0.55));
        if !small {
            let foot_line = c.border.opacity(c.border.a * 0.8);
            let pill = row()
                .gap(pen.p(5.))
                .flex_shrink_0()
                .h(pen.p(meta::PILL_H))
                .font_family(FONT)
                .text_size(pen.p(10.))
                .font_weight(if on { FontWeight::BOLD } else { FontWeight::SEMIBOLD })
                .text_color(tone)
                .whitespace_nowrap()
                .child(svg().path(card.glyph).size(pen.p(12.)).flex_shrink_0().text_color(tone))
                .child(div().when(on, |d| d.underline().text_decoration_color(tone.opacity(0.6))).child(card.pill.to_uppercase()));
            let aside = row()
                .ml_auto()
                .min_w_0()
                .gap(pen.p(6.))
                .when_some(card.section.clone(), |d, (title, paint)| {
                    let sec = ink.paint(&paint);
                    d.child(div().max_w(pen.p(104.)).h(pen.p(16.)).line_height(pen.p(16.)).px(pen.p(6.)).rounded(pen.p(5.)).truncate().text_size(pen.p(10.)).font_weight(FontWeight::SEMIBOLD).font_family(FONT).text_color(mix(sec, 78., c.foreground)).bg(sec.opacity(0.15)).child(title))
                })
                .children(card.reach.as_ref().map(|r| self.reach(card, r, pen)))
                .when(card.start, |d| {
                    d.child(div().id(SharedString::from(own("start"))).tooltip(tip_of("Start")).child(row().justify_center().size(pen.p(16.)).rounded_full().bg(c.primary).child(svg().path(i!("play")).size(pen.p(9.)).text_color(c.primary_fg))))
                })
                .when(card.fires && look.published, |d| {
                    let (b, id) = (pen.builder.clone(), model::trigger_of(&card.id).unwrap_or_default().to_string());
                    d.child(
                        row()
                            .id(SharedString::from(own("run")))
                            .gap(pen.p(4.))
                            .h(pen.p(20.))
                            .px(pen.p(7.))
                            .rounded(pen.p(6.))
                            .text_size(pen.p(10.5))
                            .font_family(FONT)
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c.primary)
                            .bg(ink.accent_soft)
                            .cursor_pointer()
                            .hover({ let c = *c; move |s| s.bg(c.primary).text_color(c.primary_fg) })
                            .tooltip(tip_of("Run the published trigger now, without waiting for its schedule"))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .child(svg().path(i!("play")).size(pen.p(9.)).text_color(c.primary))
                            .child("Run now")
                            .on_click(move |_, _, cx| b.update(cx, |b, cx| b.run_trigger(&id, cx))),
                    )
                });
            let face = if card.prose { Face::Prose } else { Face::Mono };
            let title = pen.lines(&card.title, Face::Title, meta::TITLE_LINE, c.foreground);
            let head = col()
                .px(pen.p(12.))
                .py(pen.p(meta::HEAD_PAD))
                .child(row().h(pen.p(meta::PILL_H)).mb(pen.p(meta::PILL_GAP)).gap(pen.p(6.)).child(pill).child(aside))
                .child(row().items_end().gap(pen.p(4.)).child(title).when(bad == Some(true), |d| d.child(div().pb(pen.p(1.5)).child(svg().path(i!("circle-alert")).size(pen.p(14.)).text_color(c.destructive)))))
                .when(!card.said.lines.is_empty(), |d| {
                    let raw_words = card.raw.clone().filter(|_| card.prose);
                    let said = pen.lines(&card.said, face, meta::SUMMARY_LINE, c.muted_fg);
                    let whole = card.said.whole.as_ref().map(|w| match &raw_words {
                        Some(r) => format!("{w}\n\n{r}"),
                        None => w.clone(),
                    });
                    d.child(
                        col()
                            .mt(pen.p(meta::SUMMARY_GAP))
                            .child(match raw_words {
                                Some(r) => div().id(SharedString::from(own("said"))).tooltip(tip_of(r)).child(said).into_any_element(),
                                None => said.into_any_element(),
                            })
                            .children(whole.map(|w| pen.more(own("more-said"), &card.name, &w, !card.prose, meta::SUMMARY_LINE))),
                    )
                });
            body = body.child(head);
            if let Some((when, prose, tall)) = &card.when {
                body = body.child(
                    row()
                        .h(pen.p(*tall))
                        .px(pen.p(12.))
                        .gap(pen.p(6.))
                        .bg(mix(tone, 6., c.card))
                        .border_t_1()
                        .border_dashed()
                        .border_color(c.border)
                        .child(div().flex_shrink_0().text_size(pen.p(9.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child("only if"))
                        .child(pen.lines(when, if *prose { Face::Prose } else { Face::Mono }, 14., ink.soft)),
                );
            }
            if card.kind == Kind::Handler {
                body = body.child(
                    col()
                        .px(pen.p(10.))
                        .py(pen.p(meta::EVENT_STEPS_PAD / 2.))
                        .border_t_1()
                        .border_dashed()
                        .border_color(c.border)
                        .when(card.rows.is_empty(), |d| d.child(div().h(pen.p(24.)).text_size(pen.p(11.5)).text_color(c.muted_fg).child("No steps yet")))
                        .children(card.rows.iter().map(|r| {
                            let tone = ink.cat(&r.cat);
                            row()
                                .h(pen.p(r.height))
                                .gap(pen.p(7.))
                                .child(row().justify_center().flex_shrink_0().size(pen.p(20.)).rounded(pen.p(7.)).bg(tone.opacity(0.14)).child(svg().path(r.glyph).size(pen.p(12.)).text_color(tone)))
                                .child(col().min_w_0().child(pen.lines(&r.name, Face::Desc, 14., c.foreground).font_weight(FontWeight::MEDIUM)).child(pen.lines(&r.what, Face::Mono, 14., c.muted_fg)))
                        })),
                );
            }
            if !card.how.lines.is_empty() {
                body = body.child(div().absolute().bottom_0().left_0().right_0().px(pen.p(12.)).py(pen.p(6.)).border_t_1().border_dashed().border_color(c.border).child(pen.lines(&card.how, Face::Prose, 14.2, c.muted_fg)));
            }
            if !card.notes.lines.is_empty() {
                let color = if card.own_notes { ink.soft } else { c.muted_fg };
                body = body.child(
                    col()
                        .px(pen.p(12.))
                        .pb(pen.p(meta::DESC_PAD))
                        .child(pen.lines(&card.notes, Face::Desc, meta::DESC_LINE, color))
                        .children(card.notes.whole.as_ref().map(|w| pen.more(own("more-notes"), &card.name, w, false, meta::DESC_LINE))),
                );
            }
            if !card.rules.0.is_empty() {
                let text = |d: Div| d.text_size(pen.p(10.5)).line_height(pen.p(meta::RULE_ROW)).whitespace_nowrap();
                body = body.child(
                    col()
                        .px(pen.p(12.))
                        .py(pen.p(meta::RULES_PAD))
                        .border_t_1()
                        .border_color(foot_line)
                        .children(card.rules.0.iter().enumerate().map(|(n, (name, port))| {
                            let port = if port.is_empty() { "?".to_string() } else { port.replace('_', " ") };
                            text(row())
                                .h(pen.p(meta::RULE_ROW))
                                .gap(pen.p(6.))
                                .child(div().w(pen.p(14.)).flex_shrink_0().text_right().text_color(c.muted_fg).child((n + 1).to_string()))
                                .child(div().flex_1().min_w_0().truncate().text_color(ink.soft).child(name.clone()))
                                .child(div().max_w(pen.p(92.)).flex_shrink_0().truncate().font_family(MONO).text_color(c.muted_fg).child(format!("\u{203a} {port}")))
                        }))
                        .when(card.rules.1 > 0, |d| d.child(text(div()).h(pen.p(meta::RULE_ROW)).pl(pen.p(20.)).text_color(c.muted_fg).child(format!("+{} more row{}", card.rules.1, if card.rules.1 == 1 { "" } else { "s" })))),
                );
            }
            if !card.facts.is_empty() {
                body = body.child(row().h(pen.p(meta::FACTS_H)).px(pen.p(12.)).gap(pen.p(4.)).overflow_hidden().border_t_1().border_color(foot_line).children(card.facts.iter().map(|(words, tone)| {
                    let (fg, edge) = match tone {
                        FactTone::Write => (c.warning, c.warning.opacity(0.4)),
                        FactTone::Warn => (c.destructive, c.destructive.opacity(0.35)),
                        FactTone::Muted => (c.muted_fg, c.border),
                    };
                    row().flex_shrink_0().h(pen.p(16.)).px(pen.p(6.)).rounded(pen.p(5.)).border_1().border_color(edge).text_size(pen.p(10.)).font_weight(FontWeight::MEDIUM).text_color(fg).child(words.clone())
                })));
            }
            if let Some(from) = card.strip {
                let slots = meta::slots(card.ports.len(), look.down);
                body = body.child(
                    div().absolute().left_0().right_0().top(pen.p(from)).h(pen.p(meta::strip_height(card.ports.len(), look.down))).border_t_1().border_color(foot_line).children(card.ports.iter().zip(slots).map(|(port, [x, y, w, h])| {
                        row()
                            .absolute()
                            .left(pen.p(x))
                            .top(pen.p(y))
                            .w(pen.p(w))
                            .h(pen.p(h))
                            .when(!look.down, |d| d.justify_end())
                            .child(
                                div()
                                    .when(look.down, |d| d.w_full().text_center())
                                    .max_w_full()
                                    .h(pen.p(18.))
                                    .line_height(pen.p(17.))
                                    .px(pen.p(6.))
                                    .rounded(pen.p(6.))
                                    .border_1()
                                    .border_color(if port.error { c.destructive.opacity(0.2) } else { c.border })
                                    .bg(if port.error { mix(c.destructive, 10., c.card) } else { c.card })
                                    .truncate()
                                    .text_size(pen.p(10.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(if port.error { c.destructive } else { ink.soft })
                                    .child(port.name()),
                            )
                    })),
                );
            }
        }
        let taking = |id: &str, port: &str| matches!(&self.drag, Some(Drag::Link { onto: Some((c, p)), .. }) if c == id && p == port);
        let mut whole = base.child(body);
        if z > 0.12 {
            if let Some(at) = card.way_in {
                let on = self.over == Some(Over::In(card.id.clone())) || matches!(&self.drag, Some(Drag::Link { card: from, back: true, .. }) if *from == card.id);
                let warm = motion::follow(SharedString::from(own("way-in")), if on { 1. } else { 0. }, motion::QUICK, window, cx).clamp(0., 1.);
                whole = whole.child(pen.handle(inward(at, look.down, 1.), warm, taking(&card.id, "")));
            }
            for (port, at) in &card.ways_out {
                let on = self.over == Some(Over::Out(card.id.clone(), port.clone())) || matches!(&self.drag, Some(Drag::Link { card: from, port: p, back: false, .. }) if *from == card.id && p == port);
                let warm = motion::follow(SharedString::from(own(&format!("way-out-{port}"))), if on { 1. } else { 0. }, motion::QUICK, window, cx).clamp(0., 1.);
                whole = whole.child(pen.handle(inward(*at, look.down, -1.), warm, taking(&card.id, port)));
            }
        }
        if look.breakpoints.contains(&card.id) {
            whole = whole.child(div().absolute().left(pen.p(-5.)).top(pen.p(-5.)).size(pen.p(10.)).rounded_full().bg(c.destructive).shadow(vec![BoxShadow::new(raw(0.), raw(0.), c.card).spread_radius(pen.p(2.))]));
        }
        if state == Some(State::Current) {
            whole = whole.child(beam((w, h), c.primary, z));
        }
        if !small {
            if let Some(trace) = look.traces.get(&card.id) {
                whole = whole.child(self.trace_chip(card, trace, pen));
            }
            if let Some(job) = look.jobs.get(&card.id) {
                whole = whole.child(self.job_chip(card, job, pen));
            }
        }
        whole.into_any_element()
    }

    /// How far a card has come in since the signal was opened.
    fn arriving(&self, id: &str) -> (f32, bool) {
        if let Some(s) = &self.shift && s.from.card(id).is_none() {
            // It was put here just now.
            let t = self.settled();
            return (t, t >= 1.);
        }
        let Some(opened) = self.opened.filter(|_| !motion::calm()) else { return (1., true) };
        let nth = self.reading.get(id).copied().unwrap_or(0).min(24) as f32;
        let t = ((opened.elapsed().as_secs_f32() * 1000. - nth * 45.) / 460.).clamp(0., 1.);
        (ui::ease_out(t), t >= 1.)
    }

    /// How many signals a step reaches, and which when it is pointed at.
    fn reach(&self, card: &Card, (title, all): &(String, Vec<super::scene::Reach>), pen: &Pen) -> impl IntoElement + use<> {
        let (ink, none) = (pen.ink, all.is_empty());
        let tone = if none { ink.c.muted_fg } else { ink.cat(&card.cat) };
        let (title, all) = (title.clone(), all.clone());
        row()
            .id(SharedString::from(format!("reach-{}", card.id)))
            .gap(pen.p(3.))
            .h(pen.p(18.))
            .px(pen.p(6.))
            .rounded_full()
            .text_size(pen.p(10.5))
            .font_family(FONT)
            .text_color(tone)
            .bg(if none { ink.c.muted } else { tone.opacity(0.14) })
            .child(svg().path(i!("workflow")).size(pen.p(12.)).text_color(tone))
            .child(all.len().to_string())
            .hoverable_tooltip(move |_, cx| {
                let (title, all) = (title.clone(), all.clone());
                bits::drawn(move |_, cx| {
                    let c = colors(cx);
                    let px = theme::px;
                    col()
                        .font_family(FONT)
                        .w(px(288.))
                        .p(px(8.))
                        .gap(px(2.))
                        .rounded(px(12.))
                        .bg(c.popover)
                        .shadow(ui::shadow_float(&c))
                        .text_color(c.foreground)
                        .child(div().px(px(6.)).pb(px(4.)).text_size(px(10.5)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(title.clone()))
                        .when(all.is_empty(), |d| d.child(div().px(px(6.)).pb(px(4.)).text_size(px(12.)).line_height(px(17.)).child("No workflow triggers on, waits for or is interrupted by this event yet. It is still logged.")))
                        .children(all.iter().enumerate().map(|(n, r)| {
                            let goes = r.id.clone().filter(|_| !r.own);
                            row()
                                .id(("reach", n))
                                .gap(px(8.))
                                .px(px(6.))
                                .py(px(4.))
                                .rounded(px(6.))
                                .child(col().flex_1().min_w_0().child(div().truncate().text_size(px(12.)).font_weight(FontWeight::MEDIUM).child(if r.own { format!("{} (this workflow)", r.name) } else { r.name.clone() })).child(div().truncate().font_family(MONO).text_size(px(10.5)).text_color(c.muted_fg).child(r.how.clone())))
                                .when_some(goes, |d, id| {
                                    d.cursor_pointer().hover(move |s| s.bg(c.hover)).child(icon(i!("arrow-up-right"), 14., c.muted_fg)).on_click(move |e, window, cx| {
                                        let (route, fresh) = (Route::Signals(Some(id.clone())), e.modifiers().secondary(cx));
                                        window.defer(cx, move |window, cx| dock::navigate(route, fresh, window, cx))
                                    })
                                })
                        }))
                        .into_any_element()
                }, cx)
            })
    }

    /// What a step did in the run being looked at: over the card, so nothing had to make room for it.
    fn trace_chip(&self, card: &Card, trace: &Trace, pen: &Pen) -> impl IntoElement + use<> {
        let c = pen.ink.c;
        let values = readable::received(trace.config.as_ref());
        let took = trace.started.zip(trace.ended).map(|(a, b)| readable::duration(b - a));
        let at = trace.started.or(trace.ended);
        let glance = values.iter().take(3).map(|(k, v)| format!("{k}={}", readable::short(v, 18))).collect::<Vec<_>>().join(" ");
        let bad = trace.status == "error";
        let waits = matches!(trace.status, "waiting" | "running");
        let (title, trace) = (card.name.clone(), trace.clone());
        row()
            .id(SharedString::from(format!("trace-{}", card.id)))
            .absolute()
            .left(pen.p(8.))
            .right(pen.p(8.))
            .top(pen.p(-25.))
            .h(pen.p(21.))
            .gap(pen.p(5.6))
            .px(pen.p(8.))
            .rounded_full()
            .border_1()
            .when(waits, |d| d.border_dashed())
            .border_color(if bad { mix(c.destructive, 55., c.border) } else { mix(c.primary, 40., c.border) })
            .bg(c.card)
            .text_size(pen.p(10.5))
            .font_family(FONT)
            .text_color(if bad { c.destructive } else { pen.ink.soft })
            .cursor_pointer()
            .hover(move |s| s.border_color(c.primary))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(div().flex_shrink_0().font_family(MONO).child(at.map_or("--:--".into(), ui::time::clock)))
            .when_some(took.clone().or((trace.status == "waiting").then(|| "waiting".into())), |d, s| d.child(div().flex_shrink_0().opacity(0.75).child(s)))
            .when(!glance.is_empty(), |d| d.child(div().min_w_0().truncate().font_family(MONO).child(glance)))
            .on_click(move |e, window, cx| {
                cx.stop_propagation();
                let (title, trace, took) = (title.clone(), trace.clone(), took.clone());
                bits::popover(e.position(), 448., move |_, cx| traced(&title, &trace, took.as_deref(), cx), window, cx)
            })
    }

    fn job_chip(&self, card: &Card, job: &Job, pen: &Pen) -> impl IntoElement + use<> {
        let c = pen.ink.c;
        let tip = format!("{} planned by {}{}", job.action, job.source, if job.count > 1 { format!(", {} more pending", job.count - 1) } else { String::new() });
        row().absolute().left(pen.p(8.)).right(pen.p(8.)).bottom(pen.p(-12.)).justify_center().child(
            row()
                .id(SharedString::from(format!("job-{}", card.id)))
                .max_w_full()
                .gap(pen.p(4.8))
                .px(pen.p(8.))
                .h(pen.p(20.))
                .rounded_full()
                .border_1()
                .border_color(mix(c.primary, 45., c.border))
                .bg(mix(c.primary, 12., c.card))
                .text_size(pen.p(10.5))
                .font_family(FONT)
                .whitespace_nowrap()
                .tooltip(tip_of(tip))
                .child(svg().path(i!("calendar-clock")).size(pen.p(12.)).flex_shrink_0().text_color(c.foreground))
                .child(div().truncate().child(format!("next {} {}", job.action.replace('_', " "), due(job.at))))
                .when(job.source != "workflow" && job.source != "signal", |d| d.child(div().flex_shrink_0().opacity(0.75).child(format!("\u{b7} {}", if job.source == "agent" { "AI" } else { &job.source })))),
        )
    }

    /// How a line is drawn: its colour, how thick, its dashes and how much of it is there. `warm` is how far it
    /// has answered the pointer.
    fn stroke(&self, w: &Wire, look: &Look, ink: &Ink, warm: f32) -> (Hsla, f32, Option<[f32; 2]>, f32) {
        let c = &ink.c;
        let active = look.picked.contains(&w.source) || look.picked.contains(&w.target);
        let chosen = self.edge.as_deref() == Some(&w.id);
        let lit = look.spotlight.as_ref().is_none_or(|s| s.contains(&w.source) && s.contains(&w.target));
        let (mut tone, dash) = match w.kind {
            wires::Kind::Step => (ink.edge, None),
            wires::Kind::Error => (c.destructive.opacity(0.7), Some([5., 4.])),
            wires::Kind::Trigger { implied } => (ink.cat("trigger").opacity(0.75), implied.then_some([4., 4.])),
            wires::Kind::Interrupt => (ink.cat("interrupt").opacity(0.75), Some([6., 4.])),
            wires::Kind::Handler => (if active { ink.cat("handler") } else { ink.cat("handler").opacity(0.6) }, Some([2., 4.])),
        };
        let mut thick = 1.;
        if w.traced && w.kind != wires::Kind::Error {
            (tone, thick) = (c.primary.opacity(0.55), 2.);
        }
        tone = ui::blend(tone, mix(c.primary, 70., ink.edge), warm);
        if chosen || (active && w.kind != wires::Kind::Handler) {
            (tone, thick) = (c.primary, 2.);
        }
        let there = if !lit { 0.1 } else if !look.picked.is_empty() && !active && !chosen { 0.35 } else { 1. };
        (tone, thick, dash, there)
    }

    fn ground(&self, look: &Look, scene: &Rc<Scene>, ink: Ink, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let eye = self.eye;
        let c = ink.c;
        struct Line {
            points: Vec<Pt>,
            tone: Hsla,
            thick: f32,
            dash: Option<[f32; 2]>,
            tip: bool,
            hop: Option<(usize, usize)>,
        }
        // The lines are drawn again once the cards are nearly where they belong.
        let settled = ((self.settled() - 0.55) / 0.45).clamp(0., 1.);
        let come = settled * if self.opened.is_none() || motion::calm() { 1. } else { ((self.opened.map_or(0., |o| o.elapsed().as_secs_f32()) * 1000. - scene.cards.len().min(24) as f32 * 45. - 120.) / 420.).clamp(0., 1.) };
        let (wide, tall) = self.size();
        let mut lines: Vec<(bool, Line)> = scene
            .wires
            .iter()
            .filter(|w| {
                let on = |f: fn(&Pt) -> f32, size: f32, off: f32| {
                    let (a, b) = w.points.iter().map(f).fold((f32::INFINITY, f32::NEG_INFINITY), |m, v| (m.0.min(v), m.1.max(v)));
                    b * eye.zoom + off > -20. && a * eye.zoom + off < size + 20.
                };
                on(|p| p.0, wide, eye.x) && on(|p| p.1, tall, eye.y)
            })
            .map(|w| {
                let over = self.over == Some(Over::Wire(w.id.clone()));
                let warm = motion::follow(SharedString::from(format!("wire-{}", w.id)), if over { 1. } else { 0. }, motion::QUICK, window, cx).clamp(0., 1.);
                let (tone, thick, dash, there) = self.stroke(w, look, &ink, warm);
                (thick > 1., Line { points: w.points.clone(), tone: ui::blend(ink.canvas, tone.opacity(1.), tone.a * there * come), thick, dash, tip: w.kind != wires::Kind::Handler, hop: w.hop.filter(|_| w.traced) })
            })
            .collect();
        // What stands out is drawn over what does not.
        lines.sort_by_key(|(loud, _)| *loud);
        let pending = match &self.drag {
            Some(Drag::Link { card, port, back, start, to, onto, moved: true }) => {
                let down = scene.down;
                let end = onto.as_ref().and_then(|(id, port)| scene.card(id).and_then(|c| if *back { c.ways_out.iter().find(|(p, _)| p == port).map(|x| x.1) } else { c.way_in }.map(|h| (c.rect[0] + h.0, c.rect[1] + h.1)))).unwrap_or(*to);
                let _ = (card, port);
                let (out, into) = if down { (wires::Side::Bottom, wires::Side::Top) } else { (wires::Side::Right, wires::Side::Left) };
                Some((if *back { wires::stepped(end, out, *start, into, 20.) } else { wires::stepped(*start, out, end, into, 20.) }, end))
            }
            _ => None,
        };
        let around = match &self.drag {
            Some(Drag::Around { from, to }) => Some((*from, *to)),
            _ => None,
        };
        let accent = ink.accent_soft;
        let this = cx.entity();
        let place = self.place.clone();
        canvas(
            move |bounds, window, _| {
                if place.get() != bounds {
                    place.set(bounds);
                    window.request_animation_frame();
                }
            },
            move |bounds, _, window, _| {
                // Listened for all the time: a quick click is over before another frame is drawn.
                let on = this.clone();
                window.on_mouse_event(move |e: &MouseMoveEvent, phase, window, cx| {
                    if phase == DispatchPhase::Capture && on.read(cx).drag.is_some() {
                        // The button came up where nothing here could hear it.
                        on.update(cx, |t, cx| if e.pressed_button.is_some() { t.moved(e.position, cx) } else { t.release(e.position, window, cx) });
                    }
                });
                window.on_mouse_event(move |e: &MouseUpEvent, phase, window, cx| {
                    if phase == DispatchPhase::Capture && this.read(cx).drag.is_some() {
                        this.update(cx, |t, cx| {
                            t.moved(e.position, cx);
                            t.release(e.position, window, cx)
                        });
                    }
                });
                let z = eye.zoom;
                let at = |p: Pt| {
                    let p = eye.screen(p);
                    bounds.origin + point(raw(p.0), raw(p.1))
                };
                window.with_content_mask(Some(ContentMask { bounds, ..Default::default() }), |window| {
                    grid(bounds, eye, &ink, window);
                    for (_, l) in &lines {
                        let wide = (l.thick * z).max(0.5);
                        draw_path(&l.points, 10., z, wide, l.dash, l.tone, &at, window);
                        if l.tip {
                            tip(&l.points, l.thick, z, l.tone, &at, window);
                        }
                        let Some((nth, of)) = l.hop.filter(|_| !motion::calm()) else { continue };
                        window.request_animation_frame();
                        let long = wires::long(&l.points);
                        let along = ((now() % (of as u128 * HOP)) as f32 / HOP as f32 - nth as f32) * long;
                        let dash = long * 0.12;
                        if along > -dash && along < long {
                            let part = wires::piece(&l.points, along.max(0.), (along + dash).min(long));
                            draw_path(&part, 10., z, (8. * z).max(3.), None, c.primary.opacity(0.18), &at, window);
                            draw_path(&part, 10., z, (3. * z).max(1.5), None, c.primary, &at, window);
                        }
                    }
                    if let Some((points, end)) = &pending {
                        draw_path(points, 10., z, (2. * z).max(1.), Some([6., 4.]), c.primary, &at, window);
                        let r = raw(4. * z.max(0.6));
                        window.paint_quad(fill(Bounds::centered_at(at(*end), size(r * 2., r * 2.)), c.primary).corner_radii(r));
                    }
                    if let Some((a, b)) = around {
                        let (p, q) = (at((a.0.min(b.0), a.1.min(b.1))), at((a.0.max(b.0), a.1.max(b.1))));
                        let area = Bounds::from_corners(p, q);
                        window.paint_quad(fill(area, accent));
                        window.paint_quad(outline(area, c.primary, BorderStyle::Dashed));
                    }
                });
            },
        )
        .absolute()
        .inset_0()
    }

    /// The words on a line, or the box they are written in.
    fn label(&self, w: &Wire, look: &Look, pen: &Pen) -> Option<AnyElement> {
        let editing = self.note.as_ref().filter(|n| n.edge == w.id);
        if w.label.is_empty() && w.note.is_empty() && editing.is_none() || pen.z <= LEGIBLE {
            return None;
        }
        let (ink, c) = (&pen.ink, pen.ink.c);
        let lit = look.spotlight.as_ref().is_none_or(|s| s.contains(&w.source) && s.contains(&w.target));
        let (x, y) = self.eye.screen(w.words_at);
        let described = !w.note.is_empty() || editing.is_some();
        let (wire, this) = (w.clone(), pen.this.clone());
        let pill = col()
            .id(SharedString::from(format!("words-{}", w.id)))
            .items_center()
            .max_w(pen.p(200.))
            .px(pen.p(9.))
            .py(pen.p(if described { 3. } else { 2. }))
            .rounded(pen.p(7.))
            .border_1()
            .border_color(ink.line_strong)
            .bg(c.card)
            .shadow(ui::shadow_edge())
            .font_family(FONT)
            .text_color(c.foreground)
            .when(!w.label.is_empty(), |d| d.child(div().text_size(pen.p(11.5)).line_height(pen.p(16.)).font_weight(FontWeight::MEDIUM).whitespace_nowrap().child(w.label.clone())))
            .map(|d| match editing {
                Some(n) => d.occlude().child(div().w(pen.p(168.)).child(ui::Input::new(&n.input).appearance(false).text_size(pen.p(11.)))),
                None if !w.note.is_empty() => d.child(div().text_center().text_size(pen.p(10.5)).line_height(pen.p(14.)).text_color(ink.soft).child(w.note.clone())),
                None => d,
            })
            .when(w.notable() && editing.is_none(), |d| {
                d.cursor_text().tooltip(tip_of("Double-click to describe this link")).on_mouse_down(MouseButton::Left, move |e, window, cx| {
                    let covered = this.update(cx, |t, cx| {
                        let p = t.eye.flow(t.here(e.position));
                        t.scene(cx).at(p).is_some()
                    });
                    if !covered {
                        cx.stop_propagation();
                        if e.click_count == 2 {
                            this.update(cx, |t, cx| t.describe(&wire, window, cx));
                        }
                    }
                })
            });
        Some(row().absolute().left(raw(x) - pen.p(150.)).top(raw(y) - pen.p(60.)).w(pen.p(300.)).h(pen.p(120.)).justify_center().opacity(if lit { 1. } else { 0.2 }).child(pill).into_any_element())
    }

    fn map(&self, scene: &Rc<Scene>, ink: Ink, cx: &Context<Self>) -> impl IntoElement + use<> {
        let (eye, size_) = (self.eye, self.size());
        let shown = scene.clone();
        let this = cx.entity();
        let c = ink.c;
        div()
            .id("signal-map")
            .absolute()
            .right(raw(15.))
            .bottom(raw(15.))
            .w(raw(MAP.0))
            .h(raw(MAP.1))
            .rounded(raw(10.))
            .bg(c.card)
            .shadow(ui::shadow_edge())
            .overflow_hidden()
            .occlude()
            .cursor(CursorStyle::OpenHand)
            .on_mouse_down(MouseButton::Left, cx.listener(|this, e: &MouseDownEvent, _, cx| {
                cx.stop_propagation();
                let at = this.here(e.position);
                this.going = None;
                this.drag = Some(Drag::Map { at });
                cx.notify();
            }))
            .on_scroll(move |e, _, cx| {
                cx.stop_propagation();
                this.update(cx, |t, cx| {
                    let d = f32::from(e.delta.pixel_delta(gpui_kit::px(25.)).y);
                    let (w, h) = t.size();
                    t.eye = t.eye.zoomed((w / 2., h / 2.), t.eye.zoom * 2f32.powf(d * 0.002));
                    cx.notify();
                });
            })
            .child(
                canvas(|_, _, _| {}, move |bounds, _, window, _| {
                    let (scale, left, top) = map_scale(&shown, eye, size_);
                    let at = |p: Pt| bounds.origin + point(raw((p.0 - left) / scale), raw((p.1 - top) / scale));
                    for card in &shown.cards {
                        let [x, y, w, h] = card.rect;
                        let tone = ink.cat(&card.cat);
                        window.paint_quad(fill(Bounds::from_corners(at((x, y)), at((x + w, y + h))), tone).corner_radii(raw((6. / scale).min(3.))));
                    }
                    // What is not in view is veiled.
                    let (a, b) = (at(eye.flow((0., 0.))), at(eye.flow(size_)));
                    let veil = ink.c.background.opacity(0.72);
                    let (l, r, t, d) = (a.x.max(bounds.left()), b.x.min(bounds.right()), a.y.max(bounds.top()), b.y.min(bounds.bottom()));
                    for (p, q) in [(bounds.origin, point(bounds.right(), t)), (point(bounds.left(), d), bounds.bottom_right()), (point(bounds.left(), t), point(l, d)), (point(r, t), point(bounds.right(), d))] {
                        if q.x > p.x && q.y > p.y {
                            window.paint_quad(fill(Bounds::from_corners(p, q), veil));
                        }
                    }
                })
                .size_full(),
            )
    }
}

/// What a pointer does to a card by pulling lines out of it and by resting on it, as lines of its menu: where it
/// leads to, the links it has, and what can be read of it.
fn joins(mut menu: Menu, this: &Entity<Canvas>, builder: &Entity<Builder>, scene: &Rc<Scene>, own: &Card, cx: &App) -> Menu {
    let ways: Vec<(String, String)> = own.ways_out.iter().map(|(id, _)| (id.clone(), own.ports.iter().find(|p| p.id == *id).map_or_else(|| id.replace('_', " "), |p| p.name()))).collect();
    let to = |port: String| {
        let (this, builder, scene, card) = (this.clone(), builder.clone(), scene.clone(), own.id.clone());
        move |menu: Menu, _: &mut Window, _: &mut App| targets(menu, &this, &builder, &scene, &card, &port)
    };
    match ways.as_slice() {
        [] => {}
        [(only, _)] => menu = menu.page(Item::new("Connect to").glyph(i!("move-right")), to(only.clone())),
        _ => {
            let ways: Vec<_> = ways.into_iter().map(|(id, name)| (id.clone(), name, Rc::new(to(id)))).collect();
            menu = menu.page(Item::new("Connect").glyph(i!("move-right")), move |menu, _, _| {
                ways.iter().fold(menu.width(232.).label("Which way out"), |menu, (id, name, to)| {
                    let to = to.clone();
                    menu.page(Item::new(name.clone()).known_as(id.clone()).glyph(i!("move-right")), move |menu, window, cx| to(menu, window, cx))
                })
            });
        }
    }
    let links: Vec<(Wire, String)> = scene
        .wires
        .iter()
        .filter(|w| w.removable() && (w.source == own.id || w.target == own.id))
        .map(|w| {
            let (says, other) = if w.source == own.id { ("To", &w.target) } else { ("From", &w.source) };
            let port = Some(&w.label).filter(|l| !l.is_empty()).map(|l| format!(" ({l})")).unwrap_or_default();
            (w.clone(), format!("{says} {}{port}", scene.card(other).map_or(other.as_str(), called)))
        })
        .collect();
    if !links.is_empty() {
        let (this, builder) = (this.clone(), builder.clone());
        menu = menu.page(Item::new("Links").glyph(i!("workflow")).value(links.len().to_string()), move |menu, _, _| {
            links.iter().fold(menu.width(260.), |menu, (wire, says)| {
                let (this, builder, wire) = (this.clone(), builder.clone(), wire.clone());
                menu.page(Item::new(says.clone()).known_as(wire.id.clone()).glyph(i!("move-right")), move |menu, _, _| {
                    let (this, builder, own, id) = (this.clone(), builder.clone(), wire.clone(), wire.id.clone());
                    let describe = Item::new("Describe it").glyph(i!("pencil")).disabled(!wire.notable()).on_click(move |_, window, cx| {
                        let wire = own.clone();
                        // The menu gives the keyboard back as it closes, which would end the writing at once.
                        this.update(cx, |_, cx| cx.defer_in(window, move |t, window, cx| t.describe(&wire, window, cx)))
                    });
                    menu.item(describe).item(Item::new("Remove link").glyph(i!("trash")).danger().on_click(move |_, _, cx| builder.update(cx, |b, cx| b.remove_link(&id, cx))))
                })
            })
        });
    }
    if let Some((title, all)) = own.reach.as_ref().filter(|(_, all)| !all.is_empty()) {
        let all = all.clone();
        menu = menu.page(Item::new(title.clone()).glyph(i!("arrow-up-right")), move |menu, _, _| {
            all.iter().enumerate().fold(menu.width(288.), |menu, (n, r)| {
                let goes = r.id.clone().filter(|_| !r.own);
                menu.item(Item::new(r.name.clone()).known_as(n.to_string()).glyph(i!("workflow")).detail(r.how.clone()).disabled(goes.is_none()).on_click(move |_, window, cx| {
                    if let Some(id) = goes.clone() {
                        window.defer(cx, move |window, cx| dock::navigate(Route::Signals(Some(id)), false, window, cx))
                    }
                }))
            })
        });
    }
    let b = builder.read(cx);
    if own.fires && b.published() {
        let (builder, id) = (builder.clone(), model::trigger_of(&own.id).unwrap_or_default().to_string());
        menu = menu.item(Item::new("Run now").glyph(i!("play")).on_click(move |_, _, cx| builder.update(cx, |b, cx| b.run_trigger(&id, cx))));
    }
    if let Some(trace) = b.traces.get(&own.id).cloned() {
        let (this, title, rect) = (this.clone(), own.name.clone(), own.rect);
        menu = menu.item(Item::new("What it did in the run").glyph(i!("activity")).on_click(move |_, window, cx| {
            let (title, trace) = (title.clone(), trace.clone());
            let took = trace.started.zip(trace.ended).map(|(a, b)| readable::duration(b - a));
            let at = this.read(cx).seat_of(rect).origin;
            bits::popover(at, 448., move |_, cx| traced(&title, &trace, took.as_deref(), cx), window, cx)
        }));
    }
    menu
}

fn called(card: &Card) -> &str {
    if card.name.is_empty() { &card.pill } else { &card.name }
}

/// The cards a way out can lead to, and a new one.
fn targets(menu: Menu, this: &Entity<Canvas>, builder: &Entity<Builder>, scene: &Rc<Scene>, card: &str, port: &str) -> Menu {
    let from = (card.to_string(), port.to_string());
    let rect = scene.card(card).map_or([0.; 4], |c| c.rect);
    // Where the flow goes on from it.
    let at = if scene.down { (rect[0], rect[1] + rect[3] + 64.) } else { (rect[0] + rect[2] + 96., rect[1]) };
    let (canvas, add, own) = (this.clone(), builder.clone(), from.clone());
    let menu = menu.width(280.).search("Find a step").item(Item::new("A new step\u{2026}").glyph(i!("plus")).on_click(move |_, window, cx| {
        let seat = canvas.read(cx).seat_of(rect);
        picker::open(&add, picker::For { at: Some(at), from: Some(own.clone()) }, Bounds::new(seat.origin, size(raw(2.), raw(2.))), window, cx)
    }));
    scene.cards.iter().filter(|c| c.way_in.is_some() && c.id != card).fold(menu.separator(), |menu, to| {
        let (builder, (card, port), id) = (builder.clone(), from.clone(), to.id.clone());
        menu.item(Item::new(called(to).to_string()).known_as(to.id.clone()).glyph(to.glyph).detail(to.pill.clone()).on_click(move |_, _, cx| builder.update(cx, |b, cx| b.connect(&card, &port, &id, cx))))
    })
}

/// The edge of a card of this size as points, for a light that goes round it.
pub(crate) fn rim((w, h): Pt) -> Vec<Pt> {
    let round = 14f32;
    let mut edge: Vec<Pt> = Vec::new();
    for (cx, cy, from) in [(w - round, round, -90f32), (w - round, h - round, 0.), (round, h - round, 90.), (round, round, 180.)] {
        for k in 0..=6 {
            let a = (from + k as f32 * 15.).to_radians();
            edge.push((cx + round * a.cos(), cy + round * a.sin()));
        }
    }
    edge.push(edge[0]);
    edge
}

/// A light that runs round the card the run is on.
fn beam(size: Pt, tone: Hsla, z: f32) -> impl IntoElement {
    let edge = rim(size);
    let whole = wires::long(&edge);
    canvas(|_, _, _| {}, move |bounds, _, window, _| {
        let calm = motion::calm();
        if !calm {
            window.request_animation_frame();
        }
        let head = if calm { 0.4 } else { (now() % 2400) as f32 / 2400. } * whole;
        const PARTS: usize = 14;
        let long = whole * 0.29;
        for k in 0..PARTS {
            let (a, b) = (head - long * (1. - k as f32 / PARTS as f32), head - long * (1. - (k as f32 + 1.2) / PARTS as f32));
            let mut path = PathBuilder::stroke(raw((1.8 * z).max(1.)));
            for n in 0..=3 {
                let p = wires::along(&edge, (a + (b - a) * n as f32 / 3.).rem_euclid(whole));
                let p = bounds.origin + point(raw(p.0 * z), raw(p.1 * z));
                if n == 0 { path.move_to(p) } else { path.line_to(p) }
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, tone.opacity((k as f32 + 1.) / PARTS as f32));
            }
        }
    })
    .absolute()
    .inset_0()
}

/// How many flow units a dot of the map is, and what its corner shows.
fn map_scale(scene: &Scene, eye: Eye, size: Pt) -> (f32, f32, f32) {
    let (a, b) = (eye.flow((0., 0.)), eye.flow(size));
    let all = scene.around;
    let some = all[2] > all[0];
    let r = if some { [all[0].min(a.0), all[1].min(a.1), all[2].max(b.0), all[3].max(b.1)] } else { [a.0, a.1, b.0, b.1] };
    let scale = ((r[2] - r[0]) / MAP.0).max((r[3] - r[1]) / MAP.1).max(0.01);
    let off = 5. * scale;
    let (w, h) = (MAP.0 * scale, MAP.1 * scale);
    let grown = scale * (1. + 10. / MAP.1);
    (grown, r[0] - (w - (r[2] - r[0])) / 2. - off * MAP.0 / MAP.1, r[1] - (h - (r[3] - r[1])) / 2. - off)
}

#[derive(Clone, Copy, PartialEq)]
enum State {
    Current,
    Visited,
    Idle,
}

/// What the cards and lines are drawn by, read once a frame.
struct Look {
    down: bool,
    published: bool,
    picked: HashSet<String>,
    spotlight: Option<HashSet<String>>,
    trouble: HashMap<String, bool>,
    activity: Option<Rc<Activity>>,
    traces: Rc<HashMap<String, Trace>>,
    jobs: Rc<HashMap<String, Job>>,
    breakpoints: HashSet<String>,
}

pub fn now() -> u128 {
    web_time::SystemTime::now().duration_since(web_time::UNIX_EPOCH).map_or(0, |d| d.as_millis())
}

/// Measure words with the fonts they are drawn in.
pub(crate) fn measure_here(window: &Window) {
    let text = window.text_system().clone();
    meta::measure_with(move |words, face| {
        let (size, weight, mono) = face.font();
        let font = Font { weight: FontWeight(weight), ..font(if mono { MONO } else { FONT }) };
        // At a large size, so what is rounded on the way does not add up.
        let run = TextRun { len: words.len(), font, color: Hsla::default(), background_color: None, underline: None, strikethrough: None };
        f32::from(text.layout_line(words, raw(size * 8.), &[run], None).width) / 8.
    });
}

/// "today 16:00", "tomorrow 09:00", "Mon 14:00", "Dec 12 10:00".
pub fn due(at: i64) -> String {
    use chrono::{Local, TimeZone};
    let Some(d) = Local.timestamp_millis_opt(at).single() else { return String::new() };
    let days = (d.date_naive() - Local::now().date_naive()).num_days();
    match days {
        0 => format!("today {}", d.format("%H:%M")),
        1 => format!("tomorrow {}", d.format("%H:%M")),
        2..=6 => d.format("%a %H:%M").to_string(),
        _ => d.format("%b %-d %H:%M").to_string(),
    }
}

/// All a step did in a run.
fn traced(title: &str, t: &Trace, took: Option<&str>, cx: &App) -> AnyElement {
    let c = colors(cx);
    let px = theme::px;
    let head = |words: &str, tone: Hsla| div().pb(px(4.)).text_size(px(10.)).font_weight(FontWeight::MEDIUM).text_color(tone).child(words.to_uppercase());
    let mut about = t.started.map(|a| format!("Started {}", ui::time::stamp(a))).or(t.ended.map(|a| format!("Finished {}", ui::time::stamp(a)))).unwrap_or("Not timed".into());
    if let Some(took) = took {
        about += &format!(" \u{b7} took {took}");
    }
    if let Some(port) = &t.port {
        about += &format!(" \u{b7} left by {port}");
    }
    if t.visits > 1 {
        about += &format!(" \u{b7} visit {}", t.visits);
    }
    let values = readable::received(t.config.as_ref());
    let part = || div().px(px(14.)).py(px(10.)).border_t_1().border_color(c.border);
    col()
        .text_size(px(12.))
        .line_height(px(17.))
        .child(col().px(px(14.)).py(px(10.)).child(div().font_weight(FontWeight::SEMIBOLD).child(title.to_string())).child(div().text_color(c.muted_fg).child(about)))
        .child(
            div().id("trace").max_h(px(420.)).overflow_y_scroll().child(
                col()
                    .child(part().child(head("Received", c.muted_fg)).child(match (&t.config, values.is_empty()) {
                        (None, _) => div().text_color(c.muted_fg).child("This run was recorded before step inputs were kept.").into_any_element(),
                        (_, true) => div().text_color(c.muted_fg).child("No data.").into_any_element(),
                        _ => bits::named("received", values.into_iter(), 0, cx).into_any_element(),
                    }))
                    .map(|d| match &t.error {
                        Some(error) => d.child(part().text_color(c.destructive).child(head("Error", c.destructive)).child(error.clone())),
                        None if !t.output.is_null() => d.child(part().child(head("Output", c.muted_fg)).child(bits::value("output", &t.output, 0, cx))),
                        None => d,
                    }),
            ),
        )
        .into_any_element()
}

/// Dots to line things up by, and a cross every eighth of them.
pub(crate) fn grid(bounds: Bounds<Pixels>, eye: Eye, ink: &Ink, window: &mut Window) {
    let (w, h) = (f32::from(bounds.size.width), f32::from(bounds.size.height));
    let mut each = |gap: f32, draw: &mut dyn FnMut(f32, f32, &mut Window)| {
        let step = gap * eye.zoom;
        let (mut x, first) = (eye.x.rem_euclid(step), eye.y.rem_euclid(step));
        while x < w {
            let mut y = first;
            while y < h {
                draw(x, y, window);
                y += step;
            }
            x += step;
        }
    };
    let mut gap = 20.;
    // Far away they would run together, so fewer are drawn.
    while gap * eye.zoom < 11. {
        gap *= 2.;
    }
    // Whole pixels: a dot thinner than one is not drawn at all where it falls between two.
    let dot = (1.1 * eye.zoom).round().clamp(1., 2.);
    let origin = bounds.origin;
    each(gap, &mut |x, y, window| window.paint_quad(fill(Bounds::new(origin + point(raw((x - dot / 2.).round()), raw((y - dot / 2.).round())), size(raw(dot), raw(dot))), ink.grid).corner_radii(raw(dot / 2.))));
    let arm = 6. * eye.zoom;
    let faint = ink.grid.opacity(ink.grid.a * 0.6);
    let thin = raw(eye.zoom.clamp(0.5, 1.));
    if arm > 1.5 {
        each(160., &mut |x, y, window| {
            window.paint_quad(fill(Bounds::new(origin + point(raw(x - arm / 2.), raw(y)), size(raw(arm), thin)), faint));
            window.paint_quad(fill(Bounds::new(origin + point(raw(x), raw(y - arm / 2.)), size(thin, raw(arm))), faint));
        });
    }
}

/// A line with its corners rounded.
#[allow(clippy::too_many_arguments)]
pub(crate) fn draw_path(points: &[Pt], round: f32, z: f32, wide: f32, dash: Option<[f32; 2]>, tone: Hsla, at: &dyn Fn(Pt) -> Point<Pixels>, window: &mut Window) {
    if points.len() < 2 || tone.a < 0.01 {
        return;
    }
    let mut path = PathBuilder::stroke(raw(wide));
    if let Some(d) = dash {
        path = path.dash_array(&d.map(|n| raw((n * z).max(1.))));
    }
    path.move_to(at(points[0]));
    for p in points.windows(3) {
        let (a, b, c) = (p[0], p[1], p[2]);
        let r = round.min((b.0 - a.0).hypot(b.1 - a.1) / 2.).min((c.0 - b.0).hypot(c.1 - b.1) / 2.);
        let way = |from: Pt, to: Pt| {
            let l = (to.0 - from.0).hypot(to.1 - from.1).max(0.001);
            ((to.0 - from.0) / l, (to.1 - from.1) / l)
        };
        let (i, o) = (way(a, b), way(b, c));
        path.line_to(at((b.0 - i.0 * r, b.1 - i.1 * r)));
        path.curve_to(at((b.0 + o.0 * r, b.1 + o.1 * r)), at(b));
    }
    path.line_to(at(points[points.len() - 1]));
    if let Ok(path) = path.build() {
        window.paint_path(path, tone);
    }
}

/// A line ends where its dot begins, and the dot sits on the edge of the card.
pub(crate) fn inward(at: Pt, down: bool, way: f32) -> Pt {
    let by = meta::HANDLE / 2. * way;
    if down { (at.0, at.1 + by) } else { (at.0 + by, at.1) }
}

/// The head of a line, the way it arrives.
pub(crate) fn tip(points: &[Pt], thick: f32, z: f32, tone: Hsla, at: &dyn Fn(Pt) -> Point<Pixels>, window: &mut Window) {
    let (Some(end), Some(from)) = (points.last(), points.len().checked_sub(2).map(|n| points[n])) else { return };
    let l = (end.0 - from.0).hypot(end.1 - from.1).max(0.001);
    let (dx, dy) = ((end.0 - from.0) / l, (end.1 - from.1) / l);
    let end = *end;
    let (long, half) = if thick > 1. { (8., 5.) } else { (6., 3.8) };
    if z < 0.15 {
        return;
    }
    let mut head = PathBuilder::fill();
    head.move_to(at(end));
    head.line_to(at((end.0 - dx * long - dy * half, end.1 - dy * long + dx * half)));
    head.line_to(at((end.0 - dx * long + dy * half, end.1 - dy * long - dx * half)));
    head.close();
    if let Ok(path) = head.build() {
        window.paint_path(path, tone);
    }
}

impl Focusable for Canvas {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for Canvas {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let ink = Ink::new(&c);
        let scene = self.scene(cx);
        if !self.fitted && self.size().0 > 2. {
            self.fitted = true;
            self.reading = scene.reading();
            self.opened = Some(Instant::now());
            self.fit(None, 0.2, 0, cx);
        }
        if let Some(g) = &self.going {
            let t = (g.start.elapsed().as_secs_f32() * 1000. / g.ms).clamp(0., 1.);
            let eased = if t < 0.5 { 4. * t * t * t } else { 1. - (2. - 2. * t).powi(3) / 2. };
            self.eye = g.from.towards(&g.to, eased);
            if t >= 1. {
                self.going = None;
            } else {
                window.request_animation_frame();
            }
        }
        if let Some(opened) = self.opened {
            if motion::calm() || opened.elapsed().as_millis() > scene.cards.len().min(24) as u128 * 45 + 700 {
                self.opened = None;
            } else {
                window.request_animation_frame();
            }
        }
        if self.shift.as_ref().is_some_and(|s| s.start.elapsed().as_secs_f32() >= SHIFT) {
            self.shift = None;
        }
        if self.shift.is_some() {
            window.request_animation_frame();
        }
        self.run_along(window, cx);
        let (w, h) = self.size();
        let look = self.builder.update(cx, |b, _| {
            b.middle.set(self.eye.flow((w / 2., h / 2.)));
            Look {
                down: scene.down,
                published: b.published(),
                picked: b.picked().into_iter().collect(),
                spotlight: b.spotlight(),
                trouble: b.trouble(),
                activity: b.activity().cloned(),
                traces: b.traces.clone(),
                jobs: b.jobs.clone(),
                breakpoints: if b.review.result.is_some() { b.review.breakpoints.clone() } else { HashSet::new() },
            }
        });
        let focused = self.builder.update(cx, |b, _| b.focused_section());
        let (builder, this) = (self.builder.clone(), cx.entity());
        let pen = Pen { ink, z: self.eye.zoom, builder: &builder, this: &this };
        let z = self.eye.zoom;
        let seen = |[x, y, wide, tall]: [f32; 4]| {
            let (a, b) = (self.eye.screen((x, y)), self.eye.screen((x + wide, y + tall)));
            b.0 > -40. && b.1 > -40. && a.0 < w + 40. && a.1 < h + 40.
        };
        let mut frames: Vec<AnyElement> = Vec::new();
        let (mut titles, mut landmarks): (Vec<AnyElement>, Vec<AnyElement>) = Default::default();
        for (section, frame, count) in &scene.frames {
            let tone = ink.paint(&section.paint);
            let there = if focused.as_ref().is_some_and(|f| *f != section.id) { 0.3 } else { 1. };
            let (x, y) = self.eye.screen((frame[0], frame[1]));
            frames.push(div().absolute().left(raw(x)).top(raw(y)).w(pen.p(frame[2])).h(pen.p(frame[3])).rounded(pen.p(20.)).border(raw((1.5 * z).max(1.))).border_dashed().border_color(tone.opacity(0.38 * (1.5 * z).min(1.))).bg(tone.opacity(0.05)).opacity(there).into_any_element());
            let natural = section.title.chars().count() as f32 * 7. + 52.;
            let scale = if z < LANDMARK { ((frame[2] - 24.) / natural).min(0.75 / z).max(1.) } else { 1. };
            let (tx, ty) = self.eye.screen((frame[0] + 12., frame[1] + 9.));
            let s = |n: f32| raw(n * z * scale);
            let on = focused.as_deref() == Some(&section.id);
            let (b, id) = (builder.clone(), section.id.clone());
            let title = row()
                .id(SharedString::from(format!("section-{}", section.id)))
                .absolute()
                .left(raw(tx))
                .top(raw(ty))
                .h(s(22.))
                .max_w(pen.p(frame[2] - 24.))
                .px(s(8.))
                .gap(s(6.))
                .rounded(s(7.))
                .text_size(s(12.))
                .font_family(FONT)
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(if on { c.card } else { mix(tone, 78., c.foreground) })
                .bg(if on { tone } else { mix(tone, if scale > 1. { 22. } else { 14. }, c.card) })
                .when(scale > 1., |d| d.shadow(ui::shadow_edge()))
                .opacity(there)
                .cursor_pointer()
                .when(!on, |d| d.hover(move |s| s.bg(mix(tone, 26., c.card))))
                .tooltip(tip_of(if section.description.is_empty() { if on { "Show every section".to_string() } else { "Focus this section".into() } } else { section.description.clone() }))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .child(div().min_w_0().truncate().child(section.title.clone()))
                .child(div().font_family(MONO).font_weight(FontWeight::NORMAL).text_size(s(10.)).opacity(0.75).child(count.to_string()))
                .on_click(move |_, _, cx| b.update(cx, |b, cx| b.focus_section((!on).then(|| id.clone()), cx)))
                .into_any_element();
            if scale > 1. { landmarks.push(title) } else { titles.push(title) }
        }
        let settled = self.settled();
        let labels: Vec<AnyElement> = scene.wires.iter().filter(|_| settled > 0.7).filter_map(|w| self.label(w, &look, &pen)).collect();
        // The picked and the dragged are on top.
        let mut order: Vec<&Card> = scene.cards.iter().filter(|c| seen(c.rect)).collect();
        order.sort_by_key(|c| look.picked.contains(&c.id));
        let cards: Vec<AnyElement> = order.into_iter().map(|card| self.draw_card(card, &pen, &look, window, cx)).collect();
        let keyed = self.focus.is_focused(window) && window.last_input_was_keyboard();
        // The first key after the mouse has this drawn before it is read itself, and nobody has seen that yet.
        if !keyed {
            self.keyed = false;
        } else if !self.keyed {
            cx.defer_in(window, |t, _, _| t.keyed = true);
        }
        let here = self.at.as_ref().filter(|_| keyed).and_then(|id| scene.card(id)).map(|card| {
            let [x, y, w, h] = self.stands(card);
            let (x, y) = self.eye.screen((x, y));
            div().absolute().left(raw(x - 5.)).top(raw(y - 5.)).w(raw(w * z + 10.)).h(raw(h * z + 10.)).rounded(raw(14. * z + 5.)).border(raw(2.)).border_color(c.tint)
        });
        // With the arrows on no card yet they are on all of it.
        let ring = here.is_none().then(|| ui::ring_in(&c));
        // What was taken away goes where it stood.
        let gone = self.shift.as_ref().map(|s| s.from.clone());
        let ghosts: Vec<AnyElement> = gone.iter().flat_map(|from| from.cards.iter()).filter(|c| scene.card(&c.id).is_none() && seen(c.rect)).map(|card| div().absolute().inset_0().opacity(1. - settled).child(self.draw_card(card, &pen, &look, window, cx)).into_any_element()).collect();
        let chosen = scene.wires.iter().find(|w| self.edge.as_deref() == Some(&w.id) && w.removable() && look.picked.is_empty());
        let cut = chosen.map(|w| {
            let (x, y) = self.eye.screen(w.middle);
            let id = w.id.clone();
            row()
                .id("cut-link")
                .absolute()
                .left(raw(x - 10.))
                .top(raw(y - 10.))
                .size(raw(20.))
                .justify_center()
                .rounded_full()
                .border_1()
                .border_color(mix(c.destructive, 45., c.border))
                .bg(c.card)
                .shadow(ui::shadow_card(&c))
                .cursor_pointer()
                .role(Role::Button)
                .aria_label("Remove link")
                .hover(move |s| s.bg(mix(c.destructive, 18., c.card)))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .child(svg().path(i!("x")).size(raw(12.)).text_color(c.destructive))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.edge = None;
                    this.builder.update(cx, |b, cx| b.remove_link(&id, cx));
                }))
        });
        let shape = match (&self.drag, &self.over) {
            (Some(Drag::Pan { .. } | Drag::Cards { moved: true, .. }), _) => CursorStyle::ClosedHand,
            (Some(Drag::Link { .. }), _) | (None, Some(Over::Out(..) | Over::In(_))) => CursorStyle::Crosshair,
            (None, Some(Over::Wire(_))) => CursorStyle::PointingHand,
            (None, Some(Over::Card(id))) if model::handler_of(id).or(model::interrupt_of(id)).is_some() => CursorStyle::PointingHand,
            _ => CursorStyle::OpenHand,
        };
        let map = self.map && self.fitted;
        div()
            .id("signal-canvas")
            .key_context("SignalCanvas")
            .track_focus(&self.focus)
            .role(Role::Group)
            .aria_label("Flow. The arrows go from card to card, Enter opens one")
            .when_some(ring, |d, ring| d.focus_visible(move |s| s.shadow(ring)))
            .on_key_down(cx.listener(Self::key))
            .size_full()
            .relative()
            .overflow_hidden()
            .bg(ink.canvas)
            .cursor(shape)
            .on_mouse_down(MouseButton::Left, cx.listener(Self::press))
            .on_mouse_down(MouseButton::Middle, cx.listener(|this, e: &MouseDownEvent, _, cx| {
                let at = this.here(e.position);
                this.drag = Some(Drag::Pan { at, moved: true });
                cx.notify();
            }))
            .on_mouse_down(MouseButton::Right, cx.listener(Self::menu))
            .on_mouse_move(cx.listener(Self::hover))
            .on_scroll(cx.listener(Self::wheel))
            .on_pinch(cx.listener(|this, e: &PinchEvent, _, cx| {
                this.eye = this.eye.zoomed(this.here(e.position), this.eye.zoom * (1. + e.delta));
                cx.notify();
            }))
            .child(div().absolute().inset_0().when(!self.fitted, |d| d.opacity(0.)).children(frames).child(self.ground(&look, &scene, ink, window, cx)).children(titles).children(labels).children(ghosts).children(cards).children(here).children(landmarks).children(cut))
            .when(map, |d| d.child(self.map(&scene, ink, cx)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[gpui_kit::test]
    fn a_card_that_is_let_go_of_is_not_deleted_by_a_key(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| {
            let builder = cx.new(|cx| Builder::new("letting-go".into(), &[], cx));
            Canvas::new(builder, window, cx)
        });
        let builder = view.read_with(cx, |t, _| t.builder.clone());
        builder.update(cx, |b, cx| {
            b.edit(serde_json::json!({"triggers": [], "nodes": [{"id": "one", "type": "if", "name": "One", "config": {}}], "edges": []}), cx);
            b.select(Some("one".into()), cx);
        });
        cx.run_until_parked();
        view.update_in(cx, |t, window, cx| {
            assert_eq!(t.at.as_deref(), Some("one"));
            t.focus.focus(window, cx);
            // A press on empty paper.
            t.drag = Some(Drag::Pan { at: (0., 0.), moved: false });
            t.release(point(raw(5.), raw(5.)), window, cx);
            assert_eq!(t.at, None);
            // Even with the cursor left there, nobody has seen it.
            t.at = Some("one".into());
        });
        cx.run_until_parked();
        let left = |cx: &mut gpui_kit::VisualTestContext| builder.read_with(cx, |b, _| b.def()["nodes"].as_array().map(Vec::len));
        cx.simulate_keystrokes("delete");
        assert_eq!(left(cx), Some(1));
        // That key has shown where the cursor is, until the mouse is used again.
        cx.simulate_mouse_move(point(raw(5.), raw(5.)), None, Modifiers::default());
        cx.simulate_keystrokes("delete");
        assert_eq!(left(cx), Some(1));
        cx.simulate_keystrokes("delete");
        assert_eq!(left(cx), Some(0));
    }

    #[test]
    fn a_place_stays_under_the_pointer_while_it_grows() {
        let eye = Eye { x: 40., y: -20., zoom: 0.5 };
        let p = eye.flow((300., 200.));
        let near = eye.zoomed((300., 200.), 1.2);
        let q = near.screen(p);
        assert!((q.0 - 300.).abs() < 0.01 && (q.1 - 200.).abs() < 0.01 && near.zoom == 1.2);
        assert_eq!(eye.zoomed((0., 0.), 9.).zoom, MOST);
    }

    #[test]
    fn a_fit_shows_all_of_it_and_is_never_larger_than_life() {
        let eye = Eye::fitting([0., 0., 2000., 500.], (1000., 800.), 0.2, 1.);
        let (a, b) = (eye.screen((0., 0.)), eye.screen((2000., 500.)));
        assert!(a.0 > 0. && b.0 < 1000. && a.1 > 0. && b.1 < 800.);
        assert!((a.0 - (1000. - b.0)).abs() < 0.01, "in the middle");
        assert_eq!(Eye::fitting([0., 0., 100., 50.], (1000., 800.), 0.2, 1.).zoom, 1.);
    }

    #[test]
    fn the_view_runs_along_only_at_its_edge() {
        assert_eq!(drift(400., 800.), 0.);
        assert!(drift(5., 800.) > 0. && drift(795., 800.) < 0. && drift(5., 800.) > drift(30., 800.));
        assert_eq!(snapped((13., -3.)), (16., 0.));
    }
}
