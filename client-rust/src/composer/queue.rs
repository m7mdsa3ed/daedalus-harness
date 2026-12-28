//! What waits over the box: messages for when the turn ends, steers inside their undo window, and
//! steers already on the wire, which are shown only until the turn takes them.

use super::*;
use crate::{
    chips::press,
    cursor::{self, Step},
    float::{self, Menu},
    motion::{self, Face},
    tools,
};
use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
};

#[derive(Default)]
pub(super) struct Queue {
    /// Rows picked for "Send selected". A pick is a gesture on this device.
    picked: HashSet<String>,
    /// "Open all" and "Fold all": the answer, and the setting it was given under.
    all: Option<(bool, bool)>,
    /// A row's own chevron, and the list's answer it was clicked against.
    mine: HashMap<String, (bool, bool)>,
    /// What a row is waiting to hear about.
    busy: HashMap<String, &'static str>,
    sending: bool,
    /// The order it was dragged into, and the one it was dragged from: any other word from the
    /// server is what is drawn.
    order: Option<(Vec<String>, Vec<String>)>,
    carrying: bool,
    /// The cards as they were last drawn.
    cards: Vec<Card>,
    /// How long a steer's undo window was when it opened, in milliseconds.
    grace: HashMap<String, i64>,
    ticking: Option<Task<()>>,
    scroll: ScrollHandle,
    /// The card the head stands for while the list is hidden: the last one that went in.
    tucked: Option<String>,
    /// The list as one stop of the Tab key, the card the arrows have come to and which of them that was, and the
    /// cards in the order they are drawn in.
    focus: Option<FocusHandle>,
    at: Option<String>,
    nth: usize,
    drawn: Vec<String>,
    /// Where that card is, for its menu.
    seat: ui::Seat,
}

/// What can be done about a message that waits.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Deed {
    Steer,
    Send,
    Edit,
    Remove,
    Pick,
    Up,
    Down,
    Fold,
}

/// The keys of a card that are not every list's (`cursor::step`). A letter is none of them.
fn deed(key: &Keystroke) -> Option<Deed> {
    let m = &key.modifiers;
    match (key.key.as_str(), m.modified(), m.shift && m.number_of_modifiers() == 1) {
        ("up", _, true) => Some(Deed::Up),
        ("down", _, true) => Some(Deed::Down),
        ("space", false, _) => Some(Deed::Pick),
        ("f2", false, _) => Some(Deed::Edit),
        ("delete" | "backspace", false, _) => Some(Deed::Remove),
        _ => None,
    }
}

/// A message on its way, under one name from the moment it waits until it is said. A steer that goes
/// out is taken off the queue and comes back under another id, with a moment in between when it is
/// in neither list; the reader is watching one card.
#[derive(Clone)]
struct Card {
    key: String,
    item: QueuedMessage,
    /// When the server stopped naming it, while it is still drawn.
    gone: Option<i64>,
}

/// How long a steer nobody names any more is waited for.
const LOST: i64 = 2_000;

/// How tall the list gets: five messages and half of the next, which says there is more.
const LIST: f32 = 212.;
/// How tall a message on one line is.
const LINE: f32 = 36.;

/// The cards of `now`, given the ones that were drawn, and the ones that are gone. `leaving` says a
/// row was asked to go, `said` that a message is in the conversation.
fn carry(was: Vec<Card>, now: &[QueuedMessage], at: i64, steered: impl Fn(&str) -> bool, leaving: impl Fn(&str) -> bool, said: impl Fn(&QueuedMessage) -> bool) -> (Vec<Card>, Vec<Card>) {
    let mut old = was;
    let mut take = |fits: &dyn Fn(&Card) -> bool| old.iter().position(fits).map(|n| old.remove(n).key);
    let mut cards: Vec<Card> = Vec::new();
    let mut unknown: Vec<usize> = Vec::new();
    for item in now {
        let key = take(&|c| c.item.id == item.id);
        if key.is_none() {
            unknown.push(cards.len());
        }
        cards.push(Card { key: key.unwrap_or_else(|| item.id.clone()), item: item.clone(), gone: None });
    }
    for n in unknown.into_iter().filter(|n| now[*n].steer) {
        if let Some(key) = take(&|c| motion::same_words(&c.item.text, &now[n].text)) {
            cards[n].key = key;
        }
    }
    let (kept, gone): (Vec<_>, Vec<_>) = old
        .into_iter()
        .map(|mut c| {
            let since = *c.gone.get_or_insert(at);
            let went_out = c.item.steer || steered(&c.item.id) || c.item.steer_at.is_some_and(|due| due - since <= 1_000);
            (went_out && at - since < LOST && !leaving(&c.item.id) && !said(&c.item), c)
        })
        .partition(|(stays, _)| *stays);
    let kept = kept.into_iter().map(|(_, mut c)| {
        c.item.steer = true;
        c
    });
    (kept.chain(cards).collect(), gone.into_iter().map(|(_, c)| c).collect())
}

#[derive(Clone)]
struct Carried {
    id: String,
    words: SharedString,
}

impl Render for Carried {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        ui::carried(&c).max_w(px(360.)).gap(px(8.)).px(px(12.)).py(px(8.)).rounded(px(16.)).text_size(px(13.5)).child(icon(i!("grip-vertical"), 12., c.muted_fg)).child(div().truncate().child(self.words.clone()))
    }
}

/// "2 messages, 1 setting".
fn tally(messages: usize, settings: usize) -> String {
    let said = [(messages, "message"), (settings, "setting")];
    said.iter().filter(|(n, _)| *n > 0).map(|(n, one)| ui::plural(*n, one)).collect::<Vec<_>>().join(", ")
}

/// What rides with a message, for a row too short to show it.
fn riding(files: &[AttachmentRef]) -> String {
    let images = files.iter().filter(|f| f.mime_type.starts_with("image/")).count();
    let said = [(images, "image"), (files.len() - images, "file")];
    said.iter().filter(|(n, _)| *n > 0).map(|(n, one)| ui::plural(*n, one)).collect::<Vec<_>>().join(" and ")
}

/// What a run that reports back says of itself.
fn told(n: &tools::Notice) -> String {
    if n.summary.is_empty() { "Background task finished".into() } else { n.summary.clone() }
}

/// A message on one line.
fn gist(item: &QueuedMessage) -> SharedString {
    match tools::notice(&item.text) {
        Some(n) => told(&n).into(),
        None if item.text.trim().is_empty() => riding(&item.attachments).into(),
        None => tools::first_line(&crate::chips::sent::typed(&item.text)).into(),
    }
}

/// A message as it leaves: its mark, its words and what it was, where they stand on its line.
fn sketch(glyph: Glyph, tone: Hsla, state: Option<&'static str>, words: SharedString, ground: Hsla, c: &Colors) -> Face {
    let ink = c.foreground.opacity(0.85);
    Face::new(10., ground, move |_, _| {
        row()
            .w_full()
            .h(px(LINE))
            .px(px(6.))
            .gap(px(8.))
            .child(row().flex_shrink_0().justify_center().size(px(22.)).rounded_full().bg(tone.opacity(0.14)).child(icon(glyph, 13., tone)))
            .child(div().flex_1().min_w_0().truncate().text_size(px(13.5)).line_height(px(20.)).text_color(ink).child(words.clone()))
            .children(state.map(|state| div().flex_shrink_0().text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(tone).child(state)))
            .into_any_element()
    })
}

fn moved(ids: &[String], id: &str, onto: &str) -> Option<Vec<String>> {
    let (from, to) = (ids.iter().position(|i| i == id)?, ids.iter().position(|i| i == onto)?);
    let mut next = ids.to_vec();
    let taken = next.remove(from);
    next.insert(to, taken);
    (from != to).then_some(next)
}

impl Composer {
    /// Ask for something about one row, and show it as asked until it is answered.
    fn ask(&mut self, id: &str, what: &'static str, cmd: &'static str, args: Value, failure: &'static str, then: impl FnOnce(&mut Self, &mut Window, &mut Context<Self>) + 'static, window: &mut Window, cx: &mut Context<Self>) {
        if self.queue.busy.contains_key(id) {
            return;
        }
        self.queue.busy.insert(id.into(), what);
        cx.notify();
        let reply = self.live.update(cx, |live, cx| live.request(cmd, args, cx));
        let id = id.to_string();
        cx.spawn_in(window, async move |this, cx| {
            let answer = reply.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.queue.busy.remove(&id);
                match answer {
                    Ok(_) => then(this, window, cx),
                    Err(error) => store(cx).update(cx, |s, cx| s.failed(failure, &error, cx)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn send_many(&mut self, ids: Vec<String>, window: &mut Window, cx: &mut Context<Self>) {
        self.queue.sending = true;
        cx.notify();
        let args = if ids.is_empty() { json!({}) } else { json!({"itemIds": ids}) };
        let reply = self.live.update(cx, |live, cx| live.request("queue_send_now", args, cx));
        cx.spawn_in(window, async move |this, cx| {
            let answer = reply.await;
            let _ = this.update_in(cx, |this, _, cx| {
                this.queue.sending = false;
                match answer {
                    Ok(_) => this.queue.picked.clear(),
                    Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't send the queued messages", &error, cx)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Dropped: tell the server, and draw it so until it answers.
    fn settle_order(&mut self, cx: &mut Context<Self>) {
        self.queue.carrying = false;
        let Some((from, ids)) = self.queue.order.clone().filter(|(from, ids)| from != ids) else { return };
        let _ = from;
        let reply = self.live.update(cx, |live, cx| live.request("queue_reorder", json!({"ids": ids}), cx));
        cx.spawn(async move |this, cx| {
            if let Err(error) = reply.await {
                let _ = this.update(cx, |this, cx| {
                    this.queue.order = None;
                    store(cx).update(cx, |s, cx| s.failed("Couldn't reorder the queue", &error, cx));
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /// Whether every message is shown in full, where its own chevron says nothing else.
    fn list_open(&self, cx: &App) -> bool {
        let collapsed = prefs::get(cx).queue_collapsed;
        self.queue.all.filter(|(under, _)| *under == collapsed).map_or(!collapsed, |(_, open)| open)
    }

    fn message_open(&self, name: &str, list: bool) -> bool {
        self.queue.mine.get(name).filter(|(under, _)| *under == list).map_or(list, |(_, open)| *open)
    }

    /// The messages that can be sorted, in the order they are drawn in, and the one the server knows of.
    fn sorted(&self, cx: &App) -> (Vec<String>, Vec<String>) {
        let from: Vec<String> = self.live.read(cx).data.queue.iter().filter(|q| !q.steer && q.steer_at.is_none()).map(|q| q.id.clone()).collect();
        let ids = self.queue.order.as_ref().filter(|(f, _)| *f == from).map_or_else(|| from.clone(), |(_, ids)| ids.clone());
        (from, ids)
    }

    fn can(&self, card: &Card, what: Deed, cx: &App) -> bool {
        let live = self.live.read(cx);
        let item = &card.item;
        let edits = !matches!(live.phase, crate::live::Phase::Failed { .. }) && !item.steer && !self.queue.busy.contains_key(&item.id);
        let sends = edits && !live.data.archived;
        let waits = !item.steer && item.steer_at.is_none();
        match what {
            Deed::Steer => live.data.turn_active && sends,
            Deed::Send => sends && item.steer_at.is_none(),
            Deed::Edit | Deed::Remove => edits,
            Deed::Fold => true,
            Deed::Pick => sends && waits && self.sorted(cx).1.len() > 1,
            Deed::Up | Deed::Down => {
                let ids = self.sorted(cx).1;
                edits && waits && ids.iter().position(|id| *id == item.id).is_some_and(|n| if what == Deed::Up { n > 0 } else { n + 1 < ids.len() })
            }
        }
    }

    /// Do it, whoever asks: a key of the card, its menu or the keyboard.
    fn does(&mut self, name: &str, what: Deed, window: &mut Window, cx: &mut Context<Self>) {
        let Some(card) = self.queue.cards.iter().find(|c| c.key == name).cloned().filter(|c| self.can(c, what, cx)) else { return };
        let id = card.item.id.clone();
        match what {
            Deed::Steer => self.ask(&id, "steer", "queue_steer", json!({"itemId": id}), "Couldn't steer with the queued message", |_, _, _| {}, window, cx),
            Deed::Send => self.ask(&id, "send", "queue_send_now", json!({"itemIds": [id]}), "Couldn't send the queued message", |_, _, _| {}, window, cx),
            Deed::Remove => self.ask(&id, "remove", "queue_remove", json!({"itemId": id}), "Couldn't remove the queued message", |_, _, _| {}, window, cx),
            Deed::Edit => {
                // Out of the queue first: a message in both places is one that gets said twice.
                let (from, text) = (card.key, card.item.text);
                self.ask(&id, "edit", "queue_remove", json!({"itemId": id}), "Couldn't edit the queued message", move |this, window, cx| {
                    motion::takeoff(("queued", &from), &text, Some(motion::place(("words", &this.id))));
                    this.queue.cards.retain(|c| c.key != from);
                    this.set_text(&text, window, cx);
                }, window, cx)
            }
            Deed::Pick => {
                if !self.queue.picked.remove(&id) {
                    self.queue.picked.insert(id);
                }
            }
            Deed::Fold => {
                let list = self.list_open(cx);
                let open = self.message_open(name, list);
                self.queue.mine.insert(name.into(), (list, !open));
            }
            Deed::Up | Deed::Down => {
                let (from, ids) = self.sorted(cx);
                let onto = ids.iter().position(|i| *i == id).and_then(|n| if what == Deed::Up { n.checked_sub(1) } else { Some(n + 1) }).and_then(|n| ids.get(n)).cloned();
                if let Some(next) = onto.and_then(|onto| moved(&ids, &id, &onto)) {
                    self.queue.order = Some((from, next));
                    self.settle_order(cx);
                }
            }
        }
        cx.notify();
    }

    /// The keys of the list, once the Tab key has come to it.
    fn queue_key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if !self.queue.focus.as_ref().is_some_and(|f| f.is_focused(window)) {
            return;
        }
        let at = self.queue.at.as_ref().and_then(|at| self.queue.drawn.iter().position(|key| key == at));
        let on = at.map(|n| self.queue.drawn[n].clone());
        let open = on.as_ref().is_some_and(|on| self.message_open(on, self.list_open(cx)));
        if let Some((what, on)) = deed(&e.keystroke).zip(on.as_ref()) {
            self.does(on, what, window, cx);
            return cx.stop_propagation();
        }
        match (cursor::step(&e.keystroke, at, self.queue.drawn.len(), cx), on) {
            (Some(Step::To(n)), _) => {
                (self.queue.at, self.queue.nth) = (self.queue.drawn.get(n).cloned(), n);
                self.queue.scroll.scroll_to_item(n);
                cx.notify();
            }
            (Some(Step::Open), Some(on)) => self.does(&on, Deed::Fold, window, cx),
            (Some(Step::In), Some(on)) if !open => self.does(&on, Deed::Fold, window, cx),
            (Some(Step::Out), Some(on)) if open => self.does(&on, Deed::Fold, window, cx),
            (Some(Step::OpenNew), Some(on)) => self.does(&on, Deed::Send, window, cx),
            (Some(Step::Menu), Some(on)) => {
                let (this, seat) = (cx.entity(), self.queue.seat.get());
                // It asks what can be done, of the composer that is still at work on this.
                window.defer(cx, move |window, cx| float::menu_by_key(seat, Rc::new(move |menu, _, cx| Self::queue_menu(&this, &on, menu, cx)), window, cx));
            }
            (Some(Step::Leave), _) => self.input.update(cx, |input, cx| input.focus(window, cx)),
            _ => return,
        }
        cx.stop_propagation();
    }

    /// All that can be done about a message, each with the key that does it.
    fn queue_menu(this: &Entity<Self>, name: &str, menu: Menu, cx: &App) -> Menu {
        let held = this.read(cx);
        let Some(card) = held.queue.cards.iter().find(|c| c.key == name) else { return menu };
        let open = held.message_open(name, held.list_open(cx));
        let picked = held.queue.picked.contains(&card.item.id);
        let line = |label: &'static str, glyph: Glyph, keys: &str, what: Deed| {
            let (this, name) = (this.clone(), name.to_string());
            Item::new(label).glyph(glyph).when(!keys.is_empty(), |i| i.keys(keys)).disabled(!held.can(card, what, cx)).on_click(move |_, window, cx| this.update(cx, |this, cx| this.does(&name, what, window, cx)))
        };
        let menu = menu
            .width(232.)
            .item(line("Send now", i!("send-horizontal"), "secondary-enter", Deed::Send))
            .item(line("Steer the running turn", i!("corner-down-right"), "", Deed::Steer))
            .item(line("Edit", i!("pencil"), "f2", Deed::Edit))
            .separator()
            .item(line("Move up", i!("arrow-up"), "shift-up", Deed::Up))
            .item(line("Move down", i!("arrow-down"), "shift-down", Deed::Down))
            .item(line(if picked { "Take out of the selection" } else { "Select to send" }, i!("square-check"), "space", Deed::Pick))
            .item(line(if open { "Show on one line" } else { "Show in full" }, if open { i!("chevrons-down-up") } else { i!("chevrons-up-down") }, "enter", Deed::Fold));
        let can_edit = held.can(card, Deed::Edit, cx);
        let menu = card.item.attachments.iter().fold(menu.separator(), |menu, file| {
            let (this, item, file_id) = (this.clone(), card.item.clone(), file.id.clone());
            menu.item(Item::new(format!("Remove {}", file.name)).known_as(file.id.clone()).glyph(i!("paperclip")).disabled(!can_edit).on_click(move |_, window, cx| this.update(cx, |this, cx| this.drop_file(&item, &file_id, window, cx))))
        });
        menu.item(line("Remove from the queue", i!("trash"), "delete", Deed::Remove).danger())
    }

    fn drop_file(&mut self, item: &QueuedMessage, file: &str, window: &mut Window, cx: &mut Context<Self>) {
        let rest: Vec<&str> = item.attachments.iter().map(|f| f.id.as_str()).filter(|id| *id != file).collect();
        self.ask(&item.id, "remove", "queue_update", json!({"itemId": item.id, "text": item.text, "attachmentIds": rest}), "Couldn't remove the file", |_, _, _| {}, window, cx)
    }

    /// Rows that have gone since the last frame give their words to the message they became.
    fn hand_on(&mut self, now: &[QueuedMessage], hidden: bool, cx: &App) -> Vec<Card> {
        let was = std::mem::take(&mut self.queue.cards);
        let (busy, items) = (&self.queue.busy, &self.live.read(cx).data.items);
        let asked = |id: &str, what: &[&str]| busy.get(id).is_some_and(|b| what.contains(b));
        let said = |q: &QueuedMessage| {
            items.iter().rev().take(80).any(|i| i.at.is_some_and(|at| at >= q.created_at) && matches!(&i.kind, crate::fold::Kind::Text { role: crate::fold::Role::User, text, .. } if motion::same_words(text, &q.text)))
        };
        let (cards, gone) = carry(was, now, now_ms(), |id| asked(id, &["steer"]), |id| asked(id, &["edit", "remove", "send"]), said);
        for Card { key, item, .. } in gone {
            match self.queue.tucked.as_ref().filter(|_| hidden) {
                Some(head) => motion::takeoff(("tucked", head), &item.text, None),
                None => motion::takeoff(("queued", &key), &item.text, None),
            }
            self.queue.mine.remove(&key);
            self.queue.grace.remove(&key);
            self.queue.picked.remove(&item.id);
        }
        self.queue.cards = cards.clone();
        cards
    }

    pub(super) fn waiting_messages(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let c = colors(cx);
        let live = self.live.read(cx);
        let now = live.data.queue.clone();
        let running = live.data.turn_active;
        let closed = matches!(live.phase, crate::live::Phase::Failed { .. });
        let can_send = !closed && !live.data.archived;
        let hidden = prefs::get(cx).queue_hidden;
        let was: HashSet<String> = self.queue.cards.iter().map(|card| card.key.clone()).collect();
        let all = self.hand_on(&now, hidden, cx);
        if all.is_empty() {
            (self.queue.order, self.queue.tucked, self.queue.at) = (None, None, None);
            self.queue.drawn.clear();
            // The last one went from under the keyboard, which is back where the next one is written.
            if self.queue.focus.as_ref().is_some_and(|f| f.is_focused(window)) {
                cx.defer_in(window, |this, window, cx| this.input.update(cx, |input, cx| input.focus(window, cx)));
            }
            return None;
        }
        let newest = all.iter().max_by_key(|card| card.item.created_at).cloned();
        self.queue.tucked = newest.as_ref().map(|card| card.key.clone());
        // A steer inside its undo window is one already, a few seconds early, and is never sorted.
        let (steers, mut queued): (Vec<_>, Vec<_>) = all.into_iter().partition(|q| q.item.steer || q.item.steer_at.is_some());
        let ids: Vec<String> = queued.iter().map(|q| q.item.id.clone()).collect();
        if self.queue.carrying && !cx.has_active_drag() {
            // Let go over nothing: it stays where it was put.
            self.settle_order(cx);
        }
        match &self.queue.order {
            Some((from, to)) if *from == ids => queued.sort_by_key(|q| to.iter().position(|i| *i == q.item.id).unwrap_or(usize::MAX)),
            Some(_) => self.queue.order = None,
            None => {}
        }
        if steers.iter().any(|q| q.item.steer_at.is_some() || q.gone.is_some()) && self.queue.ticking.is_none() {
            self.queue.ticking = Some(cx.spawn(async move |this, cx| {
                platform::sleep(100, cx).await;
                let _ = this.update(cx, |this, cx| {
                    this.queue.ticking = None;
                    cx.notify();
                });
            }));
        }
        let collapsed = prefs::get(cx).queue_collapsed;
        let open_all = self.list_open(cx);
        let count = steers.len() + queued.len();
        let settings = steers.iter().filter(|q| q.item.setting).count();
        let picked: Vec<String> = queued.iter().filter(|q| self.queue.picked.contains(&q.item.id)).map(|q| q.item.id.clone()).collect();
        let many = queued.len() > 1;
        let send_label = if picked.is_empty() { "Send all".to_string() } else { format!("Send {} selected", picked.len()) };
        let send_tip = format!("{} {} together as one", if running { "Stop the running turn and send" } else { "Send" }, if picked.is_empty() { "every queued message" } else { "the selected messages" });
        let glyph_all = if open_all { i!("chevrons-down-up") } else { i!("chevrons-up-down") };
        let front = steers.first().or(queued.first()).cloned();
        let preview = front.filter(|_| hidden).zip(newest).map(|(front, newest)| self.tucked_away(&front, &newest, &c));
        let head = press::stop(row().id("q-head"), &c)
            .role(Role::Button)
            .aria_label(format!("Up next: {}", tally(count - settings, settings)))
            .aria_expanded(!hidden)
            .debug_selector(|| "queue-head".into())
            .min_h(px(38.))
            .pl(px(12.))
            .pr(px(6.))
            .gap(px(8.))
            .cursor_pointer()
            .hover(|s| s.bg(c.hover))
            .text_size(px(13.))
            .child(icon(i!("list-ordered"), 15., c.muted_fg))
            .child(div().flex_shrink_0().font_weight(FontWeight::MEDIUM).child("Up next"))
            .child(row().flex_shrink_0().justify_center().h(px(18.)).min_w(px(18.)).px(px(5.)).rounded_full().bg(c.foreground.opacity(0.07)).text_size(px(11.5)).line_height(px(18.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(motion::rolling("q-count", &count.to_string(), 18., window, cx)))
            .child(div().flex_1().min_w_0().children(preview))
            .when(many, |d| d.child(button("q-send-all", send_label).look(Look::Ghost).dim(Dim::Xs).tint(c.primary).tip(send_tip).busy(self.queue.sending).disabled(!can_send).on_click(cx.listener(move |this, _, window, cx| this.send_many(picked.clone(), window, cx)))))
            .when(count > 1 && !hidden, |d| {
                d.child(key("q-all", glyph_all, if open_all { "Show each message on one line" } else { "Show every message in full" }).dim(Dim::Xs).on_click(cx.listener(move |this, _, _, cx| {
                    this.queue.all = Some((collapsed, !open_all));
                    cx.notify();
                })))
            })
            .child(div().mx(px(5.)).child(icon(if hidden { i!("chevron-up") } else { i!("chevron-down") }, 14., c.muted_fg)))
            .tooltip(ui::tip_of(if hidden { "Show the messages" } else { "Hide the messages" }))
            .on_click(cx.listener(|_, _, _, cx| {
                prefs::update(cx, |p| p.queue_hidden = !p.queue_hidden);
                cx.notify();
            }));
        let next = queued.first().map(|q| q.key.clone());
        let rules = Rules { can_send, can_edit: !closed, running, many, alone: count == 1, open_all };
        let shown = motion::follow("q-shown", if hidden { 0. } else { 1. }, motion::Feel(if hidden { 0.28 } else { 0.36 }, 1.), window, cx).clamp(0., 1.);
        self.queue.drawn = steers.iter().chain(&queued).map(|card| card.key.clone()).collect();
        // The one the keys were on may have gone, and then it is the one in its place.
        if let Some(n) = self.queue.at.as_ref().and_then(|at| self.queue.drawn.iter().position(|key| key == at)) {
            self.queue.nth = n;
        } else {
            self.queue.at = self.queue.drawn.get(self.queue.nth.min(self.queue.drawn.len() - 1)).cloned();
        }
        let focus = self.queue.focus.get_or_insert_with(|| cx.focus_handle().tab_stop(true)).clone();
        let list = (!hidden || shown > 0.002).then(|| {
            // What has just gone in is what the reader is looking for.
            if let Some(n) = steers.iter().chain(&queued).position(|card| !was.contains(&card.key)) {
                self.queue.scroll.scroll_to_item(n);
            }
            let rows: Vec<motion::Shared> = steers.iter().chain(&queued).enumerate().map(|(n, card)| motion::shared(("queued", &card.key), n, self.waiting_message(card, Some(&card.key) == next.as_ref(), &rules, &c, window, cx))).collect();
            let most = px(LIST).min(window.viewport_size().height * 0.34);
            let list = col().id("q-list").role(Role::List).aria_label("Messages that wait").debug_selector(|| "queue-list".into()).when(!hidden, |d| d.track_focus(&focus)).on_any_mouse_down(|_, window, _| window.prevent_default()).on_key_down(cx.listener(Self::queue_key)).gap(px(2.)).max_h(most).overflow_y_scroll().track_scroll(&self.queue.scroll).px(px(6.)).pb(px(6.)).children(rows);
            ui::opened(("q-list", &self.id), shown, list.into_any_element())
        });
        Some(col().debug_selector(|| "queue".into()).rounded(px(16.)).bg(c.popover).border_1().border_color(c.rim).overflow_hidden().shadow(shadow_card(&c)).child(head).children(list).into_any_element())
    }

    /// What the head says while the list is hidden: the message that goes first. The one that has just
    /// been sent goes in here.
    fn tucked_away(&self, front: &Card, newest: &Card, c: &Colors) -> AnyElement {
        let left = front.item.steer_at.filter(|_| !front.item.steer).map(|at| ((at - now_ms()).max(0) + 999) / 1_000);
        let steering = front.item.steer || left.is_some();
        let state = match left {
            _ if front.item.setting => "Setting".to_string(),
            Some(left) => format!("Steering in {left}s"),
            None if steering => "Steering".into(),
            None => "Next".into(),
        };
        let line = row()
            .w_full()
            .min_w_0()
            .gap(px(6.))
            .text_size(px(12.5))
            .text_color(c.muted_fg)
            .child(div().flex_shrink_0().font_weight(FontWeight::MEDIUM).text_color(if steering { c.primary } else { c.foreground.opacity(0.75) }).child(state))
            .child(div().min_w_0().truncate().child(gist(&front.item)));
        let (glyph, tone) = if newest.item.steer || newest.item.steer_at.is_some() { (i!("corner-down-right"), c.primary) } else { (i!("clock"), c.muted_fg) };
        let face = sketch(glyph, tone, None, gist(&newest.item), c.popover, c);
        motion::landing(("tucked", &newest.key), newest.item.text.clone(), face, line).stays().into_any_element()
    }

    fn waiting_message(&mut self, card: &Card, next: bool, rules: &Rules, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Card { key: name, item, .. } = card;
        let id = item.id.clone();
        let named = |part: &str| SharedString::from(format!("q-{part}-{name}"));
        let left = item.steer_at.filter(|_| !item.steer).map(|at| (at - now_ms()).max(0));
        let timed = left.map(|left| (left + 999) / 1_000);
        let steering = item.steer || timed.is_some();
        let open = self.message_open(name, rules.open_all);
        let at = self.queue.at.as_ref() == Some(name);
        let keyed = at && window.last_input_was_keyboard() && self.queue.focus.as_ref().is_some_and(|f| f.is_focused(window));
        let busy = self.queue.busy.get(&id).copied();
        let (can_send, can_edit) = (rules.can_send && !item.steer && busy.is_none(), rules.can_edit && !item.steer && busy.is_none());
        let sorts = rules.can_edit && rules.many && !steering;
        let state: &'static str = match timed {
            _ if item.setting => "Setting",
            Some(_) => "Steering",
            None if item.steer => "Steering",
            None if next => "Next",
            None => "Queued",
        };
        let notice = tools::notice(&item.text);
        let words = gist(item);
        let list = rules.open_all;
        // It is one card from the moment it waits until it is taken: what it is now is drawn into it.
        let stage = if item.steer { 2u8 } else if timed.is_some() { 1 } else { 0 };
        let lit = motion::follow(named("lit"), if steering { 1. } else { 0. }, motion::MORPH, window, cx).clamp(0., 1.);
        let sent = motion::follow(named("sent-at"), if item.steer { 1. } else { 0. }, motion::MORPH, window, cx).clamp(0., 1.);
        let since = motion::since(named("stage"), &stage, motion::Feel(0.55, 1.), window, cx);
        let tone = ui::blend(if next { c.foreground } else { c.muted_fg }, c.primary, lit);
        let glyph = if steering { i!("corner-down-right") } else if item.setting { i!("settings") } else if next { i!("arrow-up") } else { i!("clock") };
        let part = left.map_or(if item.steer { 1. } else { 0. }, |left| {
            let whole = self.queue.grace.entry(name.clone()).or_insert(left.max(1));
            left as f32 / (*whole).max(1) as f32
        });
        // The undo window runs out round the mark. When it has, the ring closes and is off with the message.
        let part = motion::follow(named("ring"), part, if left.is_some() { motion::Feel(0.12, 1.) } else { motion::MORPH }, window, cx);
        // Where there are several, the mark is what one is picked and carried by.
        let picks = rules.many && !steering;
        let picked = picks && self.queue.picked.contains(&id);
        let mark = div()
            .id(named("mark"))
            .debug_selector(|| format!("queue-mark-{name}"))
            .relative()
            .flex_shrink_0()
            .size(px(22.))
            .child(div().absolute().inset_0().rounded_full().bg(if picked { c.primary } else { tone.opacity(0.1 + 0.08 * lit) }))
            .when(since < 0.99, |d| {
                let grown = 16. * since;
                d.child(div().absolute().left(px(-grown / 2.)).top(px(-grown / 2.)).size(px(22. + grown)).rounded_full().border_2().border_color(c.primary.opacity(0.6 * (1. - since))))
            })
            .map(|d| if item.steer && since > 0.6 && !motion::calm() {
                d.child(ui::at_work(22., 1., c.primary))
            } else {
                d.child(motion::ring(part, 22., 2., c.primary).absolute().inset_0())
            })
            .child(row().absolute().inset_0().justify_center().child(motion::turning(named("glyph"), if picked { i!("check") } else { glyph }, 13., if picked { c.primary_fg } else { tone }, window, cx)))
            .when(picks, |d| {
                let id = id.clone();
                d.role(Role::CheckBox)
                    .aria_label("Select to send")
                    .aria_toggled(if picked { Toggled::True } else { Toggled::False })
                    .cursor_pointer()
                    .hover(|s| s.opacity(0.75))
                    .tooltip(ui::tip_of(if sorts { "Click to select, drag to reorder" } else { "Click to select" }))
                    .when(can_send, |d| {
                        d.on_click(cx.listener(move |this, _, _, cx| {
                            if !this.queue.picked.remove(&id) {
                                this.queue.picked.insert(id.clone());
                            }
                            cx.notify();
                        }))
                    })
            })
            .when(sorts, |d| {
                d.on_drag(Carried { id: id.clone(), words: words.clone() }, |what, _, _, cx| {
                    cx.stop_propagation();
                    cx.new(|_| what.clone())
                })
            });
        // The seconds go out as it does; the word before them never changes.
        let count = (steering && !item.setting && sent < 0.96).then(|| row().flex_shrink_0().gap(px(4.)).opacity(1. - sent).child("in").child(motion::rolling(named("left"), &format!("{}s", timed.unwrap_or(0)), 16., window, cx).font_weight(FontWeight::SEMIBOLD)));
        // One that only waits says so with its mark.
        let label = (open || state != "Queued").then(|| row().flex_shrink_0().gap(px(4.)).font_weight(FontWeight::MEDIUM).text_color(tone).child(motion::saying(named("state"), state, 16., window, cx)).children(count));
        let turns = {
            let name = name.clone();
            cx.listener(move |this: &mut Self, _: &ClickEvent, _, cx| {
                this.queue.mine.insert(name.clone(), (list, !open));
                cx.notify();
            })
        };
        let said = div().id(named("fold")).flex_1().min_w_0().cursor_pointer().tooltip(ui::tip_of(if open { "Show this message on one line" } else { "Show this message in full" })).on_click(turns).map(|d| {
            if open {
                d.child(row().gap(px(8.)).children(label).child(div().size(px(2.)).rounded_full().bg(c.muted_fg.opacity(0.4))).child(ui::time::clock(item.created_at)))
            } else {
                d.child(row().gap(px(8.)).child(div().flex_1().min_w_0().truncate().when(gpui_kit::reads_rtl(&words), |d| d.text_right()).text_size(px(13.5)).line_height(px(20.)).text_color(c.foreground.opacity(0.85)).child(words.clone())).children(label))
            }
        });
        let act = |part: &'static str, glyph: Glyph, tip: &'static str, on: bool| key(named(part), glyph, tip).skip().dim(Dim::Xs).tint(c.muted_fg).busy(busy == Some(part)).disabled(!on);
        // A narrow box has no room for them beside the words, so there they come with the whole message.
        let (stand, room) = (open || rules.alone || timed.is_some(), self.room.get() >= 520.);
        // What could be done about it goes as it leaves.
        let keys = (sent < 0.9 && (stand || room)).then(|| {
            let does = |what: Deed| {
                let name = name.clone();
                cx.listener(move |this: &mut Self, _: &ClickEvent, window, cx| this.does(&name, what, window, cx))
            };
            let keys = row()
                .flex_shrink_0()
                .when(rules.running, |d| {
                    d.child(act("steer", i!("corner-down-right"), if timed.is_some() { "Steer now" } else { "Steer: send this into the running turn without stopping it" }, can_send).on_click(does(Deed::Steer)))
                })
                .when(timed.is_none(), |d| {
                    d.child(act("send", i!("send-horizontal"), if rules.running { "Stop the running turn and send this now" } else { "Send this now" }, can_send).tint(c.primary).on_click(does(Deed::Send)))
                })
                .child(act("edit", i!("pencil"), "Edit: take it back to the box. This removes it from the queue", can_edit).on_click(does(Deed::Edit)))
                .child(act("remove", i!("x"), "Remove from the queue", can_edit).on_click(does(Deed::Remove)));
            let keys = if stand || busy.is_some() || keyed { keys } else { keys.opacity(ui::resting()).group_hover(named("group"), |s| s.opacity(1.)) };
            div().flex_shrink_0().opacity(1. - sent).child(keys)
        });
        let body = open.then(|| match &notice {
            Some(notice) => self.waiting_notice(notice, c),
            None => col()
                .gap(px(4.))
                .when(!item.text.trim().is_empty(), |d| d.child(div().min_w_0().pl(px(30.)).pr(px(4.)).child(crate::transcript::written(named("words"), item.text.trim(), &self.id, cx).text_size(px(13.5)).line_height(px(20.)).text_color(c.foreground.opacity(0.85)))))
                .children((!item.attachments.is_empty()).then(|| div().pl(px(26.)).child(self.waiting_files(item, can_edit, c, cx))))
                .into_any_element(),
        });
        let ground = ui::blend(c.popover, crate::theme::mix(c.popover, 91., c.primary), lit);
        let over = ui::blend(crate::theme::mix(c.popover, 96., c.foreground), crate::theme::mix(c.popover, 87., c.primary), lit);
        let face = sketch(glyph, tone, (open || state != "Queued").then_some(state), words.clone(), ground, c);
        let onto = id.clone();
        let card = div()
            .id(named("row"))
            .debug_selector(|| format!("queue-row-{name}"))
            .group(named("group"))
            .relative()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .w_full()
            .px(px(6.))
            .rounded(px(10.))
            .overflow_hidden()
            .bg(ground)
            .hover(move |s| s.bg(over))
            .when(at, |d| {
                let seat = self.queue.seat.clone();
                d.child(canvas(move |bounds, _, _| seat.set(bounds), |_, _, _, _| {}).absolute().inset_0())
            })
            .when(keyed, |d| d.shadow(ui::ring_in(c)))
            .when(busy.is_some() && busy != Some("steer"), |d| d.opacity(0.5))
            .children(motion::sweep(named("sweep"), &stage, c.primary.opacity(0.28), window, cx))
            .child(
                row()
                    .h(px(LINE))
                    .gap(px(8.))
                    .text_size(px(12.))
                    .line_height(px(16.))
                    .text_color(c.muted_fg)
                    .child(mark)
                    .child(said)
                    .when(item.steer && !item.setting, |d| {
                        d.child(div().id(named("sent")).flex_shrink_0().child(icon(i!("triangle-alert"), 14., c.warning)).tooltip(ui::tip_of(
                            "Sent to the agent, so it can't be undone. If the turn stops, it won't be sent again as a separate message: the runtime keeps it as part of the stopped turn.",
                        )))
                    })
                    .children(keys),
            )
            .children(body.map(|body| div().pb(px(8.)).child(body)))
            .when(sorts, |d| {
                d.on_drag_move(cx.listener(move |this, event: &DragMoveEvent<Carried>, _, cx| {
                    if !event.bounds.contains(&event.event.position) {
                        return;
                    }
                    let id = event.drag(cx).id.clone();
                    let (from, ids) = this.sorted(cx);
                    this.queue.carrying = true;
                    if let Some(next) = moved(&ids, &id, &onto) {
                        this.queue.order = Some((from, next));
                        cx.notify();
                    }
                }))
                .on_drop(cx.listener(|this, _: &Carried, _, cx| this.settle_order(cx)))
            });
        motion::landing(("queued", name), item.text.clone(), face, card).whole().into_any_element()
    }

    /// A run reporting back is the harness's own markup, not words anybody typed.
    fn waiting_notice(&self, n: &tools::Notice, c: &Colors) -> AnyElement {
        let failed = !n.failures.is_empty() || n.status == "failed";
        let figures: Vec<String> = [
            n.agents.map(|a| format!("{a} agents")),
            (!n.failures.is_empty()).then(|| format!("{} failed", n.failures.len())),
            n.duration_ms.map(ui::elapsed),
        ]
        .into_iter()
        .flatten()
        .collect();
        div()
            .flex()
            .items_start()
            .gap(px(8.))
            .px(px(4.))
            .child(div().pt(px(3.)).flex_shrink_0().child(icon(if failed { i!("triangle-alert") } else { i!("list-todo") }, 14., if failed { c.destructive } else { c.muted_fg })))
            .child(
                col()
                    .min_w_0()
                    .child(div().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).text_color(if failed { c.destructive } else { c.foreground }).child(told(n)))
                    .when(!figures.is_empty(), |d| d.child(div().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(figures.join(" \u{b7} "))))
                    .children(n.failures.iter().map(|(who, why)| {
                        row().flex_wrap().gap(px(4.)).pt(px(4.)).text_size(px(12.)).line_height(px(16.)).child(div().font_family(crate::theme::MONO).text_color(c.destructive).child(who.clone())).child(div().min_w_0().text_color(c.muted_fg).child(why.clone()))
                    })),
            )
            .into_any_element()
    }

    fn waiting_files(&self, item: &QueuedMessage, removable: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let drop = |file: &AttachmentRef| {
            let (item, id) = (item.clone(), file.id.clone());
            key(SharedString::from(format!("q-file-{}", file.id)), i!("x"), format!("Remove {}", file.name)).skip().dim(Dim::Xs).size(px(20.)).on_click(cx.listener(move |this, _, window, cx| this.drop_file(&item, &id, window, cx)))
        };
        let (images, files): (Vec<_>, Vec<_>) = item.attachments.iter().partition(|f| f.mime_type.starts_with("image/"));
        let images: Vec<AnyElement> = images
            .into_iter()
            .map(|f| {
                let group = SharedString::from(format!("q-image-{}", f.id));
                let off = removable.then(|| drop(f).look(Look::Secondary).rounded_full());
                div()
                    .id(SharedString::from(format!("q-tile-{}", f.id)))
                    .group(group.clone())
                    .relative()
                    .size(px(56.))
                    .rounded(px(12.))
                    .overflow_hidden()
                    .bg(c.muted)
                    .child(ui::attached(&f.id, 56., cx))
                    .tooltip(ui::tip_of(format!("{} \u{b7} {}", f.name, ui::bytes(f.size))))
                    .children(off.map(|off| div().absolute().top(px(4.)).right(px(4.)).opacity(ui::resting()).group_hover(group, |s| s.opacity(1.)).child(off)))
                    .into_any_element()
            })
            .collect();
        let files: Vec<AnyElement> = files
            .into_iter()
            .map(|f| {
                let off = removable.then(|| drop(f));
                chip("", c).child(icon(i!("paperclip"), 12., c.muted_fg)).child(div().max_w(px(128.)).truncate().child(f.name.clone())).child(div().text_color(c.muted_fg).child(ui::bytes(f.size))).children(off).into_any_element()
            })
            .collect();
        col().gap(px(4.)).pb(px(8.)).px(px(4.)).when(!images.is_empty(), |d| d.child(row().flex_wrap().gap(px(4.)).children(images))).when(!files.is_empty(), |d| d.child(row().flex_wrap().gap(px(4.)).children(files))).into_any_element()
    }
}

struct Rules {
    can_send: bool,
    can_edit: bool,
    running: bool,
    many: bool,
    alone: bool,
    open_all: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_row_takes_the_place_it_is_dragged_onto() {
        let ids: Vec<String> = ["a", "b", "c"].map(String::from).to_vec();
        assert_eq!(moved(&ids, "a", "c").unwrap().join(""), "bca");
        assert_eq!(moved(&ids, "c", "a").unwrap().join(""), "cab");
        assert_eq!(moved(&ids, "b", "b"), None);
        assert_eq!(moved(&ids, "x", "b"), None);
    }

    #[test]
    fn a_steer_is_one_card_from_the_queue_to_the_conversation() {
        let row = |id: &str, text: &str, steer: bool, steer_at: Option<i64>| QueuedMessage { id: id.into(), text: text.into(), steer, steer_at, ..Default::default() };
        let no = |_: &str| false;
        let shape = |cards: &[Card]| cards.iter().map(|c| format!("{}={}{}", c.key, c.item.id, if c.item.steer { "!" } else { "" })).collect::<Vec<_>>().join(" ");
        let (cards, _) = carry(vec![], &[row("a", "Use tabs", false, Some(5_000)), row("b", "Then lint", false, None)], 4_900, no, no, |_| false);
        assert_eq!(shape(&cards), "a=a b=b");
        // Off the queue and not held yet: still there, and on its way.
        let (cards, gone) = carry(cards, &[row("b", "Then lint", false, None)], 5_000, no, no, |_| false);
        assert_eq!((shape(&cards).as_str(), gone.len()), ("a=a! b=b", 0));
        // Held, under an id of its own.
        let (cards, gone) = carry(cards, &[row("held", "Use tabs", true, None), row("b", "Then lint", false, None)], 5_200, no, no, |_| false);
        assert_eq!((shape(&cards).as_str(), gone.len()), ("a=held! b=b", 0));
        let (cards, _) = carry(cards, &[row("b", "Then lint", false, None)], 9_000, no, no, |_| false);
        assert_eq!(shape(&cards), "a=held! b=b");
        // Said, it is gone, and nobody waits for one that never is.
        assert_eq!(shape(&carry(cards.clone(), &[], 9_100, no, no, |q| q.text == "Use tabs").1), "a=held! b=b");
        assert_eq!(shape(&carry(cards, &[row("b", "Then lint", false, None)], 11_000, no, no, |_| false).1), "a=held!");
    }

    #[test]
    fn a_message_taken_back_is_gone_at_once() {
        let row = |steer_at| QueuedMessage { id: "a".into(), text: "Use tabs".into(), steer_at, ..Default::default() };
        let (cards, _) = carry(vec![], &[row(Some(5_000))], 1_000, |_| false, |_| false, |_| false);
        assert_eq!(carry(cards.clone(), &[], 1_100, |_| false, |_| false, |_| false).1.len(), 1);
        assert_eq!(carry(cards.clone(), &[], 4_800, |_| false, |id| id == "a", |_| false).1.len(), 1);
        assert_eq!(carry(cards, &[], 1_100, |id| id == "a", |_| false, |_| false).1.len(), 0);
    }

    #[test]
    fn no_letter_does_anything_to_a_message() {
        let press = |key: &'static str| deed(&Keystroke::parse(key).unwrap());
        assert_eq!([press("shift-up"), press("shift-down"), press("space"), press("f2"), press("delete")], [Some(Deed::Up), Some(Deed::Down), Some(Deed::Pick), Some(Deed::Edit), Some(Deed::Remove)]);
        assert!(["up", "down", "enter", "a", "x", "alt-up", "ctrl-shift-up", "shift-delete", "ctrl-space"].map(press).iter().all(Option::is_none));
    }

    /// Nineteen messages take the room of five, and hidden they take the room of one line.
    #[gpui_kit::test]
    fn the_list_stays_small_and_can_be_put_away(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            let shared = crate::store::init(cx);
            shared.update(cx, |s, _| s.sessions.push(crate::wire::Session { id: "many".into(), ..Default::default() }));
        });
        let (view, cx) = cx.add_window_view(|window, cx| crate::thread::ThreadView::new("many".into(), window, cx));
        view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                live.data.turn_active = true;
                live.data.queue = (0..19).map(|n| QueuedMessage { id: format!("m{n}"), text: format!("Message {n}"), created_at: n, ..Default::default() }).collect();
                cx.notify();
            });
        });
        let settle = |cx: &mut gpui_kit::VisualTestContext| {
            for _ in 0..40 {
                std::thread::sleep(std::time::Duration::from_millis(16));
                // No frames come by themselves here, so what moves in the box is asked for.
                view.update(cx, |view, cx| view.composer.update(cx, |_, cx| cx.notify()));
                cx.run_until_parked();
            }
        };
        settle(cx);
        let tall = |cx: &mut gpui_kit::VisualTestContext| cx.debug_bounds("queue").expect("the queue is drawn").size.height;
        assert!(tall(cx) > px(150.) && tall(cx) < px(LIST + 50.), "{:?}", tall(cx));
        let head = cx.debug_bounds("queue-head").expect("its head is drawn");
        cx.simulate_click(point(head.left() + px(40.), head.center().y), Modifiers::default());
        settle(cx);
        assert!(tall(cx) < px(48.), "{:?}", tall(cx));
        assert!(cx.update(|_, cx| prefs::get(cx).queue_hidden));
    }

    #[gpui_kit::test]
    fn the_keys_go_along_the_messages_and_leave_them_for_the_box(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            let shared = crate::store::init(cx);
            shared.update(cx, |s, _| s.sessions.push(crate::wire::Session { id: "keys".into(), ..Default::default() }));
        });
        let (view, cx) = cx.add_window_view(|window, cx| crate::thread::ThreadView::new("keys".into(), window, cx));
        let composer = view.read_with(cx, |view, _| view.composer.clone());
        view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                live.data.turn_active = true;
                live.data.queue = (0..3).map(|n| QueuedMessage { id: format!("m{n}"), text: format!("Message {n}"), created_at: n, ..Default::default() }).collect();
                cx.notify();
            });
        });
        cx.run_until_parked();
        composer.update_in(cx, |this, window, cx| this.queue.focus.clone().expect("the list is drawn").focus(window, cx));
        cx.run_until_parked();
        let at = |cx: &mut gpui_kit::VisualTestContext| composer.read_with(cx, |this, _| this.queue.at.clone());
        assert_eq!(at(cx).as_deref(), Some("m0"));
        cx.simulate_keystrokes("down space down space");
        assert_eq!(at(cx).as_deref(), Some("m2"));
        composer.read_with(cx, |this, _| assert_eq!(this.queue.picked, HashSet::from(["m1", "m2"].map(String::from))));
        // The one it was on went, and it is on the one that is there now.
        view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                live.data.queue.pop();
                cx.notify();
            });
        });
        cx.run_until_parked();
        assert_eq!(at(cx).as_deref(), Some("m1"));
        cx.simulate_keystrokes("escape");
        assert!(cx.update(|window, cx| composer.read(cx).input.focus_handle(cx).is_focused(window)));
    }

    #[test]
    fn the_header_and_a_folded_row_say_what_there_is() {
        assert_eq!(tally(2, 1), "2 messages, 1 setting");
        assert_eq!(tally(1, 0), "1 message");
        let file = |kind: &str| AttachmentRef { mime_type: kind.into(), ..Default::default() };
        assert_eq!(riding(&[file("image/png"), file("image/png"), file("text/plain")]), "2 images and 1 file");
        assert_eq!(riding(&[]), "");
    }
}
