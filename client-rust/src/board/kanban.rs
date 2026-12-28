//! The board as columns, and cards carried between them and within them.
//!
//! While a card is carried it keeps a faded place in the column, where it would land. Every other
//! card is measured where it lies and not where it is drawn, so the place does not flicker while
//! they make room for it.

use super::{Board, Page, card, data, dialogs, fields::*, model::{self, Status, Task}, walk};
use crate::{
    float::{Item, Menu},
    i,
    motion::{self, Feel},
    theme::{colors, px},
    ui::{self, col, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    rc::Rc,
};
use crate::instant::Instant;

/// The keys that take a card along. Alt with an arrow goes back and forward in a tab, and between tabs in a browser.
static CARRY: [(&str, &str, isize, isize); 4] = [("up", "Move up", 0, -1), ("down", "Move down", 0, 1), ("left", "Move to the column before", -1, 0), ("right", "Move to the next column", 1, 0)];

type Places = Rc<RefCell<HashMap<String, Bounds<Pixels>>>>;

/// A card in the hand.
struct Held {
    id: String,
    /// Where on the card it was taken.
    grip: Point<Pixels>,
    wide: Pixels,
    to: (String, usize),
    /// A finger's, which the platform does not carry for us.
    touch: bool,
}

/// A card that has been let go, on its way from the hand to its place.
struct Landing {
    id: String,
    off: Point<Pixels>,
    turn: u64,
}

#[derive(Default)]
pub struct Lanes {
    held: Option<Held>,
    landing: Option<Landing>,
    turns: u64,
    /// The order a drop left, kept on screen until the server's own list says the same.
    dropped: Option<BTreeMap<String, Vec<String>>>,
    cards: Places,
    lanes: Places,
    scrolls: HashMap<String, ScrollHandle>,
    across: ScrollHandle,
    /// A finger is on the way across, and where the columns last were and since when.
    panned: bool,
    stood: Option<(f32, Instant)>,
    root: Rc<std::cell::Cell<Bounds<Pixels>>>,
}

#[derive(Clone)]
struct Carry {
    task: Task,
    scope: Rc<data::Scope>,
    wide: Pixels,
}

impl Render for Carry {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        ui::carried(&c).w(self.wide).rounded(px(12.)).cursor_grabbing().child(card::face(&self.task, &self.scope, model::today(), None, &c))
    }
}

impl Board {
    /// Each column's cards as they are drawn, before the one in the hand is moved.
    fn columns(&self, page: &Page) -> Vec<(String, Vec<String>)> {
        let mut out: Vec<(String, Vec<String>)> = page
            .scope
            .statuses
            .iter()
            .map(|s| {
                let mut own: Vec<&Task> = page.shown.iter().filter(|t| t.status_id == s.id).collect();
                own.sort_by_key(|t| t.order);
                (s.id.clone(), own.into_iter().map(|t| t.id.clone()).collect())
            })
            .collect();
        if let Some(dropped) = &self.lanes.dropped {
            let placed: Vec<&String> = dropped.values().flatten().collect();
            for (status, ids) in &mut out {
                let rest: Vec<String> = ids.iter().filter(|id| !placed.contains(id)).cloned().collect();
                if let Some(order) = dropped.get(status) {
                    *ids = order.iter().filter(|id| page.shown.iter().any(|t| t.id == **id)).cloned().chain(rest).collect();
                } else {
                    *ids = rest;
                }
            }
        }
        out
    }

    fn take(&mut self, id: &str, grip: Point<Pixels>, touch: bool, cx: &mut Context<Self>) {
        let wide = self.lanes.cards.borrow().get(id).map_or(px(264.), |b| b.size.width);
        self.lanes.landing = None;
        self.lanes.held = Some(Held { id: id.into(), grip, wide, to: (String::new(), 0), touch });
        cx.notify();
    }

    /// Follow the hand: which column it is over and between which cards, and bring what is out of
    /// sight into it when it waits at an edge.
    fn follow_hand(&mut self, columns: &[(String, Vec<String>)], window: &mut Window) {
        let hand = window.mouse_position();
        let Some(held) = &mut self.lanes.held else { return };
        let lanes = self.lanes.lanes.borrow();
        // Between two columns it is over the nearer one.
        let away = |b: &Bounds<Pixels>| f32::from((b.left() - hand.x).max(hand.x - b.right()).max(gpui_kit::px(0.)));
        let over = columns.iter().filter_map(|(id, ids)| Some((id, ids, lanes.get(id)?))).min_by(|a, b| away(a.2).total_cmp(&away(b.2)));
        let Some((status, ids, _)) = over else { return };
        let cards = self.lanes.cards.borrow();
        let lying: Vec<(String, f32, f32)> = ids.iter().filter_map(|id| cards.get(id).map(|b| (id.clone(), f32::from(b.top()), f32::from(b.size.height)))).collect();
        let own = cards.get(&held.id);
        let drawn = (f32::from(hand.y - held.grip.y), own.map_or(80., |b| f32::from(b.size.height)));
        let place = own.filter(|_| held.to.0 == *status).map(|b| f32::from(b.top()));
        held.to = (status.clone(), model::slot(&lying, &held.id, drawn, place));
        let push = |near: f32, far: f32| {
            let pull = |d: f32| ((44. - d) / 44.).clamp(0., 1.) * 12.;
            pull(near) - pull(far)
        };
        let nudge = |scroll: &ScrollHandle, x: f32, y: f32| {
            let (at, most) = (scroll.offset(), scroll.max_offset());
            let next = point((at.x + gpui_kit::px(x)).clamp(-most.x, gpui_kit::px(0.)), (at.y + gpui_kit::px(y)).clamp(-most.y, gpui_kit::px(0.)));
            if next != at {
                scroll.set_offset(next);
            }
        };
        if let Some(scroll) = self.lanes.scrolls.get(status) {
            let list = scroll.bounds();
            nudge(scroll, 0., push(f32::from(hand.y - list.top()), f32::from(list.bottom() - hand.y)));
        }
        let whole = self.lanes.across.bounds();
        nudge(&self.lanes.across, push(f32::from(hand.x - whole.left()), f32::from(whole.right() - hand.x)), 0.);
        window.request_animation_frame();
    }

    /// A narrow panel is read a column at a time: once a swipe has come to rest, the nearest one comes
    /// the rest of the way.
    fn snap(&mut self, wide: f32, window: &mut Window) {
        if wide >= card::SMALL || self.lanes.panned || self.lanes.held.is_some() {
            return self.lanes.stood = None;
        }
        let across = &self.lanes.across;
        let (at, most) = (f32::from(across.offset().x), f32::from(across.max_offset().x));
        let to = model::snapped(at, f32::from(lane_width(wide) + px(12.)), most);
        if (to - at).abs() < 0.5 {
            return self.lanes.stood = None;
        }
        let since = match self.lanes.stood {
            Some((x, since)) if (x - at).abs() < 0.5 => since,
            _ => Instant::now(),
        };
        let next = if since.elapsed().as_millis() < 140 { at } else if (to - at).abs() < 1. { to } else { at + (to - at) * 0.22 };
        across.set_offset(point(gpui_kit::px(next), across.offset().y));
        self.lanes.stood = Some((next, since));
        window.request_animation_frame();
    }

    fn let_go(&mut self, keep: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(held) = self.lanes.held.take() else { return };
        cx.notify();
        let Some(page) = self.page(cx).filter(|_| keep && !held.to.0.is_empty()) else { return };
        if let Some(place) = self.lanes.cards.borrow().get(&held.id) {
            self.lanes.turns += 1;
            self.lanes.landing = Some(Landing { id: held.id.clone(), off: window.mouse_position() - held.grip - place.origin, turn: self.lanes.turns });
        }
        self.put(&page, &held.id, &held.to.0, held.to.1, cx);
    }

    fn put(&mut self, page: &Page, id: &str, to: &str, at: usize, cx: &mut Context<Self>) {
        let change = model::moved(&self.columns(page), id, to, at);
        if change.is_empty() {
            return;
        }
        // Another drop may still be on its way, so this one is laid over it.
        self.lanes.dropped.get_or_insert_default().extend(change.clone());
        data::reorder(&page.scope, &change, cx);
    }

    /// Whether a card is in the hand.
    pub(super) fn carrying(&self) -> bool {
        self.lanes.held.is_some()
    }

    /// Move a card with the keys, one place along its column or into the one beside it. The cursor goes with it.
    pub(super) fn carry(&mut self, id: &str, across: isize, down: isize, cx: &mut Context<Self>) {
        let Some(page) = self.page(cx).filter(|_| !self.carrying()) else { return };
        let Some((to, at)) = model::carried(&self.columns(&page), id, across, down) else { return };
        self.put(&page, id, &to, at, cx);
        self.walk.go(&walk_id(id));
        cx.notify();
    }

    /// What the keys do among the cards that a plain list does not know of. False for a key that is not one of them.
    pub(super) fn lane_key(&mut self, stroke: &Keystroke, cx: &mut Context<Self>) -> bool {
        let m = &stroke.modifiers;
        if !(m.secondary(cx) && m.shift && m.number_of_modifiers() == 2) {
            return false;
        }
        let Some((_, _, across, down)) = CARRY.iter().find(|(key, ..)| *key == stroke.key) else { return false };
        let id = super::task_of(&self.walk.at()).to_string();
        self.carry(&id, *across, *down, cx);
        true
    }

    /// The same moves, in a card's menu.
    pub(super) fn carries(this: &Entity<Self>, id: &str, menu: Menu, cx: &App) -> Menu {
        let b = this.read(cx);
        let Some(page) = b.page(cx) else { return menu };
        let columns = b.columns(&page);
        CARRY.iter().fold(menu.separator(), |menu, (key, name, across, down)| {
            let glyph = match *key { "up" => i!("arrow-up"), "down" => i!("arrow-down"), "left" => i!("chevron-left"), _ => i!("chevron-right") };
            let (this, own) = (this.clone(), id.to_string());
            menu.item(Item::new(*name).glyph(glyph).keys(&format!("secondary-shift-{key}")).disabled(model::carried(&columns, id, *across, *down).is_none()).on_click(move |_, _, cx| this.update(cx, |b, cx| b.carry(&own, *across, *down, cx))))
        })
    }

    /// Put a card back where it came from.
    pub(super) fn let_fall(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.lanes.held.is_none() {
            return false;
        }
        cx.stop_active_drag(window);
        self.let_go(false, window, cx);
        true
    }

    fn card(&self, task: &Task, seat: (&str, usize), page: &Page, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = &page.c;
        let id = task.id.clone();
        let held = self.lanes.held.as_ref().is_some_and(|h| h.id == id);
        let landing = self.lanes.landing.as_ref().filter(|l| l.id == id);
        let picked = self.picked.contains(&id);
        let (open, taken, this) = (id.clone(), id.clone(), cx.entity().downgrade());
        let key = walk_id(&id);
        let here = self.walk.here(&key, window);
        let seat_ = self.walk.seat(&key);
        let tick = self.tick(task, "card", c, cx);
        let carry = Carry { task: task.clone(), scope: page.scope.clone(), wide: self.lanes.cards.borrow().get(&id).map_or(px(264.), |b| b.size.width) };
        let face = card::frame(picked, here, c)
            .id(SharedString::from(format!("card-{id}")))
            .role(Role::Button)
            .aria_label(task.title.clone())
            .group("card")
            .cursor_pointer()
            .when(!picked, |d| d.hover(|s| s.border_color(c.foreground.opacity(0.22))))
            .when(task.done(), |d| d.opacity(0.7))
            .when(task.archived, |d| d.opacity(0.6))
            .when(held, |d| d.opacity(0.4))
            .on_click(cx.listener(move |this, event: &ClickEvent, window, cx| {
                let keys = event.modifiers();
                this.walk.stand(&key);
                if keys.platform || keys.control || keys.shift { this.pick(&open, true, cx) } else { this.open_task(&open, window, cx) }
            }))
            .on_drag(carry, move |carry, grip, window, cx| {
                let _ = this.update(cx, |this, cx| {
                    window.focus(&this.focus, cx);
                    this.take(&taken, grip, false, cx)
                });
                cx.new(|_| carry.clone())
            })
            .child(card::face(task, &page.scope, page.today, Some(tick), c));
        // Measured outside of what moves it, so this is where it belongs and not where it is.
        let (places, own) = (self.lanes.cards.clone(), id.clone());
        let base = div().relative().w_full().flex_shrink_0().child(canvas(move |bounds, _, _| { places.borrow_mut().insert(own, bounds); }, |_, _, _, _| {}).absolute().inset_0()).child(seat_);
        if let Some(l) = landing {
            let t = motion::arrive(("landing", l.turn), 1., 0., Feel(0.3, 0.86), window, cx);
            if t != 0. {
                return base.child(deferred(div().relative().left(l.off.x * t).top(l.off.y * t).child(face)).with_priority(1)).into_any_element();
            }
        }
        if held {
            return base.child(face).into_any_element();
        }
        base.child(motion::shared(("card", &id), seat, face).within(0.5).aloft()).into_any_element()
    }

    fn column(&mut self, status: &Status, n: usize, ids: &[String], page: &Page, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = page.c;
        let id = status.id.clone();
        // A limit is about the column, not about what a filter shows of it.
        let live = || page.scope.tasks.iter().filter(|t| t.status_id == status.id && !t.archived);
        let (count_, points) = (live().count(), model::points(live()));
        let over = status.wip_limit.is_some_and(|n| count_ as i64 > n);
        let target = self.lanes.held.as_ref().is_some_and(|h| h.to.0 == id);
        let cards: Vec<AnyElement> = ids.iter().enumerate().filter_map(|(n, own)| Some((n, page.scope.task(own)?))).map(|(n, t)| self.card(t, (&id, n), page, window, cx)).collect();
        let scroll = self.lanes.scrolls.entry(id.clone()).or_default().clone();
        let (lanes, own) = (self.lanes.lanes.clone(), id.clone());
        let last = page.scope.statuses.len() - 1;
        let place = format!("column-{id}");
        let add = {
            let id = id.clone();
            move |this: &mut Self, title: String, window: &mut Window, cx: &mut Context<Self>| this.add(serde_json::json!({"title": title, "statusId": id}), window, cx)
        };
        let (add_head, place_head) = (add.clone(), place.clone());
        let words = status.wip_limit.map_or(count_.to_string(), |n| format!("{count_}/{n}"));
        let ring = if target { Some(c.primary.opacity(0.4)) } else if over { Some(c.destructive.opacity(0.4)) } else { None };
        let menu = {
            let (scope, status) = (page.scope.clone(), status.clone());
            key(SharedString::from(format!("column-menu-{id}")), i!("ellipsis"), format!("{} column options", status.name)).menu_from(crate::float::From::TopRight, move |menu, _, _| {
                let act = |item: Item, f: fn(&Rc<data::Scope>, &Status, &mut Window, &mut App)| {
                    let (scope, status) = (scope.clone(), status.clone());
                    item.on_click(move |_, window, cx| f(&scope, &status, window, cx))
                };
                menu.item(act(Item::new("Edit column\u{2026}").glyph(i!("pencil")), |scope, status, window, cx| dialogs::column(scope, Some(status.clone()), window, cx)))
                    .item(act(Item::new("Move left").glyph(i!("chevron-left")).disabled(n == 0), |scope, status, _, cx| data::shift_column(scope, &status.id, -1, cx)))
                    .item(act(Item::new("Move right").glyph(i!("chevron-right")).disabled(n == last), |scope, status, _, cx| data::shift_column(scope, &status.id, 1, cx)))
                    .separator()
                    // The last column has nowhere to send its tasks.
                    .item(act(Item::new("Delete column\u{2026}").glyph(i!("trash")).danger().disabled(last == 0), |scope, status, window, cx| dialogs::drop_column(scope, status.clone(), window, cx)))
            })
        };
        col()
            .id(SharedString::from(place.clone()))
            .relative()
            .w(lane_width(page.wide))
            .h_full()
            .flex_shrink_0()
            .p(px(6.))
            .rounded(px(16.))
            .bg(if c.dark { c.chrome } else { c.well })
            .border_2()
            .border_color(ring.unwrap_or(gpui_kit::transparent_black()))
            .child(canvas(move |bounds, _, _| { lanes.borrow_mut().insert(own, bounds); }, |_, _, _, _| {}).absolute().inset_0())
            .child(
                row()
                    .h(px(38.))
                    .flex_shrink_0()
                    .px(px(4.))
                    .gap(px(8.))
                    .child(dot(status.color.as_deref(), 8., &c))
                    .child(div().min_w_0().truncate().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(status.name.clone()))
                    .child(count(words, &c).when(over, |d| d.bg(c.destructive.opacity(0.1)).text_color(c.destructive)))
                    .when(points > 0 && page.wide >= card::SMALL, |d| d.child(quiet(format!("{points} pts"), &c).flex_shrink_0().text_size(px(12.))))
                    .child(div().flex_1())
                    .child(key(SharedString::from(format!("column-add-{id}")), i!("plus"), format!("Add task to {}", status.name)).skip().on_click(cx.listener(move |this, _, window, cx| card::open_adder(this, |b| &mut b.adder, &place_head, "What needs doing?", Rc::new(add_head.clone()), window, cx))))
                    .child(menu),
            )
            // An empty column keeps some height, so there is somewhere to drop.
            .child(div().id(SharedString::from(format!("cards-{id}"))).flex().flex_col().flex_1().min_h(px(96.)).mx(px(-4.)).p(px(4.)).gap(px(8.)).overflow_y_scroll().restrict_scroll_to_axis().track_scroll(&scroll).children(cards))
            .child(div().flex_shrink_0().pt(px(4.)).child(card::adder(&self.adder, |b| &mut b.adder, place, "Add task", "What needs doing?", &c, cx, add)))
            .into_any_element()
    }

    pub(super) fn kanban(&mut self, page: &Page, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = page.c;
        // Taken back by the platform.
        if self.lanes.held.as_ref().is_some_and(|h| !h.touch) && !cx.has_active_drag() {
            self.lanes.held = None;
        }
        if self.lanes.dropped.is_some() && data::settled(cx) {
            self.lanes.dropped = None;
        }
        let lying = self.columns(page);
        self.follow_hand(&lying, window);
        self.snap(page.wide, window);
        let mut drawn = lying.clone();
        if let Some(h) = self.lanes.held.as_ref().filter(|h| !h.to.0.is_empty()) {
            let change = model::moved(&lying, &h.id, &h.to.0, h.to.1);
            drawn.iter_mut().for_each(|(status, ids)| if let Some(next) = change.get(status) { *ids = next.clone() });
        }
        *self.cells.borrow_mut() = drawn.iter().map(|(_, ids)| ids.iter().map(|id| walk_id(id)).collect()).collect();
        *self.rows.borrow_mut() = self.cells.borrow().concat();
        if let Some(seat) = self.walk.sought(window) {
            // Its column is brought to where it can be seen, and then the card in it.
            let at = self.walk.at();
            let own = drawn.iter().find(|(_, ids)| ids.iter().any(|id| *id == super::task_of(&at))).map(|(status, _)| status);
            if let Some(lane) = own.and_then(|own| self.lanes.lanes.borrow().get(own).copied()) {
                walk::bring(&self.lanes.across, lane, Pixels::ZERO);
            }
            if let Some(scroll) = own.and_then(|own| self.lanes.scrolls.get(own)) {
                walk::bring(scroll, seat, Pixels::ZERO);
            }
        }
        let columns: Vec<AnyElement> = page.scope.statuses.iter().enumerate().map(|(n, s)| self.column(s, n, &drawn[n].1, page, window, cx)).collect();
        let finger = self.lanes.held.as_ref().filter(|h| h.touch).and_then(|h| {
            let at = window.mouse_position() - h.grip - self.lanes.root.get().origin;
            let task = page.scope.task(&h.id)?;
            Some(deferred(ui::carried(&c).absolute().left(at.x).top(at.y).w(h.wide).rounded(px(12.)).child(card::face(task, &page.scope, page.today, None, &c))).with_priority(2))
        });
        let (scope, root, this, places) = (page.scope.clone(), self.lanes.root.clone(), cx.entity().downgrade(), self.lanes.cards.clone());
        let foot = self.foot();
        // Filled again as this is laid out, so what is no longer drawn is nowhere.
        self.lanes.cards.borrow_mut().clear();
        self.lanes.lanes.borrow_mut().clear();
        let whole = self.listed(div(), None, window, cx);
        whole
            .relative()
            .size_full()
            .child(
                // A finger holds a card to take it: a swipe is still a scroll.
                canvas(move |bounds, _, _| root.set(bounds), move |bounds, _, window, _| {
                    // Let go of outside the columns, a card still goes where they made room for it.
                    let own = this.clone();
                    window.on_mouse_event(move |_: &MouseUpEvent, phase, window, cx| {
                        if phase == DispatchPhase::Capture && cx.has_active_drag() {
                            let _ = own.update(cx, |this, cx| if this.lanes.held.as_ref().is_some_and(|h| !h.touch) { this.let_go(true, window, cx) });
                        }
                    });
                    window.on_mouse_event(move |event: &LongPressEvent, phase, window, cx| {
                        if phase != DispatchPhase::Bubble {
                            return;
                        }
                        let _ = this.update(cx, |this, cx| match event.phase {
                            TouchPhase::Started if bounds.contains(&event.start_position) => {
                                let at = places.borrow().iter().find(|(_, b)| b.contains(&event.start_position)).map(|(id, b)| (id.clone(), event.start_position - b.origin));
                                if let Some((id, grip)) = at {
                                    window.prevent_default();
                                    this.take(&id, grip, true, cx);
                                }
                            }
                            TouchPhase::Moved if this.lanes.held.is_some() => cx.notify(),
                            TouchPhase::Ended => this.let_go(true, window, cx),
                            TouchPhase::Cancelled => this.let_go(false, window, cx),
                            _ => {}
                        });
                    });
                })
                .absolute()
                .inset_0(),
            )
            .child(
                div()
                    .id("columns")
                    .flex()
                    .items_start()
                    .size_full()
                    .overflow_x_scroll()
                    .restrict_scroll_to_axis()
                    .when(page.wide < card::SMALL, |d| d.on_scroll(cx.listener(|this, event: &ScrollEvent, _, cx| {
                        this.lanes.panned = match event.touch_phase {
                            TouchPhase::Started => true,
                            TouchPhase::Ended | TouchPhase::Cancelled => false,
                            TouchPhase::Moved => this.lanes.panned,
                        };
                        cx.notify();
                    })))
                    .track_scroll(&self.lanes.across)
                    .gap(px(12.))
                    .px(card::inset(page.wide))
                    .pt(px(3.))
                    .pb(foot)
                    .on_drag_move(cx.listener(|_, _: &DragMoveEvent<Carry>, _, cx| cx.notify()))
                    .children(columns)
                    .child(
                        stop(row().id("add-column"), &c)
                            .role(Role::Button)
                            .w(lane_width(page.wide))
                            .h(px(40.))
                            .flex_shrink_0()
                            .px(px(14.))
                            .gap(px(8.))
                            .rounded(px(16.))
                            .border_1()
                            .border_dashed()
                            .border_color(c.foreground.opacity(0.16))
                            .cursor_pointer()
                            .text_size(px(13.5))
                            .text_color(c.muted_fg)
                            .hover(|s| s.bg(c.hover))
                            .child(ui::icon(i!("plus"), 15., c.muted_fg))
                            .child("Add column")
                            .on_click(move |_, window, cx| dialogs::column(&scope, None, window, cx)),
                    ),
            )
            .children(finger)
            .into_any_element()
    }
}

fn walk_id(task: &str) -> String {
    super::row_id("card", task)
}

/// A fixed strip where there is room, and nearly the whole of a narrow panel.
fn lane_width(wide: f32) -> Pixels {
    px((wide - 48.).clamp(200., 288.))
}
