//! What waits over the box: messages for when the turn ends, steers inside their undo window, and
//! steers already on the wire, which are shown only until the turn takes them.

use super::*;
use crate::{
    motion::{self, Face},
    tools,
};
use std::collections::{HashMap, HashSet};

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

    /// Rows that have gone since the last frame give their words to the message they became.
    fn hand_on(&mut self, now: &[QueuedMessage], cx: &App) -> Vec<Card> {
        let was = std::mem::take(&mut self.queue.cards);
        let (busy, items) = (&self.queue.busy, &self.live.read(cx).data.items);
        let asked = |id: &str, what: &[&str]| busy.get(id).is_some_and(|b| what.contains(b));
        let said = |q: &QueuedMessage| {
            items.iter().rev().take(80).any(|i| i.at.is_some_and(|at| at >= q.created_at) && matches!(&i.kind, crate::fold::Kind::Text { role: crate::fold::Role::User, text, .. } if motion::same_words(text, &q.text)))
        };
        let (cards, gone) = carry(was, now, now_ms(), |id| asked(id, &["steer"]), |id| asked(id, &["edit", "remove", "send"]), said);
        for Card { key, item, .. } in gone {
            motion::takeoff(("queued", &key), &item.text, None);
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
        let all = self.hand_on(&now, cx);
        if all.is_empty() {
            self.queue.order = None;
            return None;
        }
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
        let open_all = self.queue.all.filter(|(under, _)| *under == collapsed).map_or(!collapsed, |(_, open)| open);
        let count = steers.len() + queued.len();
        let settings = steers.iter().filter(|q| q.item.setting).count();
        let picked: Vec<String> = queued.iter().filter(|q| self.queue.picked.contains(&q.item.id)).map(|q| q.item.id.clone()).collect();
        let many = queued.len() > 1;
        let send_label = if picked.is_empty() { "Send all".to_string() } else { format!("Send {} selected", picked.len()) };
        let send_tip = format!("{} {} together as one", if running { "Stop the running turn and send" } else { "Send" }, if picked.is_empty() { "every queued message" } else { "the selected messages" });
        let head = row()
            .min_h(px(24.))
            .px(px(12.))
            .gap(px(8.))
            .text_size(px(12.))
            .line_height(px(16.))
            .text_color(c.muted_fg)
            .child(div().flex_1().font_weight(FontWeight::MEDIUM).child("Up next"))
            .when(count > 1, |d| {
                d.child(key("q-all", if open_all { i!("chevrons-down-up") } else { i!("chevrons-up-down") }, if open_all { "Fold every queued message" } else { "Open every queued message" }).dim(Dim::Xs).on_click(cx.listener(move |this, _, _, cx| {
                    this.queue.all = Some((collapsed, !open_all));
                    cx.notify();
                })))
            })
            .when(many, |d| d.child(button("q-send-all", send_label).look(Look::Ghost).dim(Dim::Xs).tint(c.primary).tip(send_tip).busy(self.queue.sending).disabled(!can_send).on_click(cx.listener(move |this, _, window, cx| this.send_many(picked.clone(), window, cx)))))
            .child(tally(count - settings, settings));
        let next = queued.first().map(|q| q.key.clone());
        let rules = Rules { can_send, can_edit: !closed, running, many, open_all };
        let rows: Vec<motion::Shared> = steers.iter().chain(&queued).enumerate().map(|(n, card)| motion::shared(("queued", &card.key), n, self.waiting_message(card, Some(&card.key) == next.as_ref(), &rules, &c, window, cx))).collect();
        Some(col().gap(px(8.)).child(head).child(col().id("q-list").gap(px(4.)).max_h(px(320.)).overflow_y_scroll().pt(px(2.)).children(rows)).into_any_element())
    }

    fn waiting_message(&mut self, card: &Card, next: bool, rules: &Rules, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Card { key: name, item, .. } = card;
        let id = item.id.clone();
        let named = |part: &str| SharedString::from(format!("q-{part}-{name}"));
        let left = item.steer_at.filter(|_| !item.steer).map(|at| (at - now_ms()).max(0));
        let timed = left.map(|left| (left + 999) / 1_000);
        let steering = item.steer || timed.is_some();
        let open = self.queue.mine.get(name).filter(|(list, _)| *list == rules.open_all).map_or(rules.open_all, |(_, open)| *open);
        let busy = self.queue.busy.get(&id).copied();
        let (can_send, can_edit) = (rules.can_send && !item.steer && busy.is_none(), rules.can_edit && !item.steer && busy.is_none());
        let sorts = rules.can_edit && rules.many && !steering;
        let state: String = match timed {
            Some(_) => "Steering".into(),
            None if item.setting => "Setting".into(),
            None if item.steer => "Steering".into(),
            None if next => "Next".into(),
            None => "Queued".into(),
        };
        let notice = tools::notice(&item.text);
        let words: SharedString = if item.text.trim().is_empty() { riding(&item.attachments).into() } else { tools::first_line(&item.text).into() };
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
        let mark = div()
            .relative()
            .flex_shrink_0()
            .size(px(22.))
            .child(div().absolute().inset_0().rounded_full().bg(tone.opacity(0.1 + 0.08 * lit)))
            .when(since < 0.99, |d| {
                let grown = 16. * since;
                d.child(div().absolute().left(px(-grown / 2.)).top(px(-grown / 2.)).size(px(22. + grown)).rounded_full().border_2().border_color(c.primary.opacity(0.6 * (1. - since))))
            })
            .map(|d| if item.steer && since > 0.6 && !motion::calm() {
                d.child(ui::at_work(22., 1., c.primary))
            } else {
                d.child(motion::ring(part, 22., 2., c.primary).absolute().inset_0())
            })
            .child(row().absolute().inset_0().justify_center().child(motion::turning(named("glyph"), glyph, 13., tone, window, cx)));
        // The seconds go out as it does; the word before them never changes.
        let count = (steering && !item.setting && sent < 0.96).then(|| row().flex_shrink_0().gap(px(4.)).opacity(1. - sent).child("in").child(motion::rolling(named("left"), &format!("{}s", timed.unwrap_or(0)), 16., window, cx).font_weight(FontWeight::SEMIBOLD)));
        let turn = motion::follow(named("turn"), if open { 0.25 } else { 0. }, motion::QUICK, window, cx);
        let state_row = row()
            .min_w_0()
            .gap(px(8.))
            .child(mark)
            .when(sorts, |d| {
                let what = Carried { id: id.clone(), words: words.clone() };
                d.child(
                    div().id(named("grip")).flex_shrink_0().cursor_grab().child(icon(i!("grip-vertical"), 12., c.muted_fg)).tooltip(ui::tip_of("Drag to reorder")).on_drag(what, |what, _, _, cx| {
                        cx.stop_propagation();
                        cx.new(|_| what.clone())
                    }),
                )
            })
            .when(rules.many && !steering, |d| {
                let (on, id) = (self.queue.picked.contains(&id), id.clone());
                d.child(ui::tick(named("pick"), on, c).when(!can_send, |d| d.opacity(0.5)).tooltip(ui::tip_of("Select to send")).when(can_send, |d| {
                    d.on_click(cx.listener(move |this, _, _, cx| {
                        if !this.queue.picked.remove(&id) {
                            this.queue.picked.insert(id.clone());
                        }
                        cx.notify();
                    }))
                }))
            })
            .child(row().min_w_0().gap(px(4.)).font_weight(FontWeight::MEDIUM).text_color(tone).child(motion::saying(named("state"), SharedString::from(state), 16., window, cx)).children(count))
            .when(item.steer && !item.setting, |d| {
                d.child(div().id(named("sent")).flex_shrink_0().child(icon(i!("triangle-alert"), 14., c.warning)).tooltip(ui::tip_of(
                    "Sent to the agent, so it can't be undone. If the turn stops, it won't be sent again as a separate message: the runtime keeps it as part of the stopped turn.",
                )))
            })
            .child(div().flex_shrink_0().size(px(2.)).rounded_full().bg(c.muted_fg.opacity(0.4)))
            .child(div().flex_shrink_0().child(ui::time::clock(item.created_at)))
            .child({
                let name = name.clone();
                div()
                    .id(named("fold"))
                    .flex()
                    .flex_shrink_0()
                    .items_center()
                    .justify_center()
                    .size(px(20.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .hover(|s| s.bg(c.background.opacity(0.6)))
                    .child(svg().path(i!("chevron-right")).size(px(14.)).text_color(c.muted_fg).with_transformation(Transformation::rotate(percentage(turn))))
                    .tooltip(ui::tip_of(if open { "Fold this message" } else { "Open this message" }))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.queue.mine.insert(name.clone(), (list, !open));
                        cx.notify();
                    }))
            });
        let act = |part: &'static str, label: &'static str, glyph: Glyph, tip: &'static str, on: bool| {
            let b = button(named(part), label).look(Look::Ghost).dim(Dim::Xs).glyph(glyph).tint(c.muted_fg).tip(tip).busy(busy == Some(part)).disabled(!on);
            // A narrow box has room for the signs and not the words.
            if self.room.get() < 520. { key(named(part), glyph, tip).dim(Dim::Xs).busy(busy == Some(part)).disabled(!on) } else { b }
        };
        // What could be done about it goes as it leaves.
        let keys = (sent < 0.9).then(|| {
            let (steer, now, edit, drop, text, place) = (id.clone(), id.clone(), id.clone(), id.clone(), item.text.clone(), name.clone());
            row()
                .ml_auto()
                .justify_end()
                .gap(px(2.))
                .opacity(1. - sent)
                .when(rules.running, |d| {
                    d.child(act("steer", if timed.is_some() { "Steer now" } else { "Steer" }, i!("corner-down-right"), "Send this into the running turn without stopping it", can_send).on_click(cx.listener(move |this, _, window, cx| {
                        this.ask(&steer.clone(), "steer", "queue_steer", json!({"itemId": steer}), "Couldn't steer with the queued message", |_, _, _| {}, window, cx)
                    })))
                })
                .when(timed.is_none(), |d| {
                    d.child(act("send", "Send now", i!("send-horizontal"), if rules.running { "Stop the running turn and send this now" } else { "Send this now" }, can_send).tint(c.primary).on_click(cx.listener(move |this, _, window, cx| {
                        this.ask(&now.clone(), "send", "queue_send_now", json!({"itemIds": [now]}), "Couldn't send the queued message", |_, _, _| {}, window, cx)
                    })))
                })
                .child(act("edit", "Edit", i!("pencil"), "Take it back to the box. This removes it from the queue", can_edit).on_click(cx.listener(move |this, _, window, cx| {
                    // Out of the queue first: a message in both places is one that gets said twice.
                    let (id, text) = (edit.clone(), text.clone());
                    let from = place.clone();
                    this.ask(&id, "edit", "queue_remove", json!({"itemId": edit}), "Couldn't edit the queued message", move |this, window, cx| {
                        motion::takeoff(("queued", &from), &text, Some(motion::place(("words", &this.id))));
                        this.queue.cards.retain(|c| c.key != from);
                        this.set_text(&text, window, cx);
                    }, window, cx)
                })))
                .child(act("remove", "Remove", i!("x"), "Remove from the queue", can_edit).on_click(cx.listener(move |this, _, window, cx| {
                    this.ask(&drop.clone(), "remove", "queue_remove", json!({"itemId": drop}), "Couldn't remove the queued message", |_, _, _| {}, window, cx)
                })))
        });
        let said = |text: &str| div().min_w_0().pl(px(30.)).pr(px(4.)).when(gpui_kit::reads_rtl(text), |d| d.text_right()).text_size(px(14.)).line_height(px(20.)).text_color(c.muted_fg).child(text.to_string());
        let body = match (&notice, open) {
            (Some(notice), _) => self.waiting_notice(notice, open, c),
            (None, false) => said(&words).truncate().into_any_element(),
            (None, true) => col()
                .when(item.text.trim().is_empty(), |d| d.child(said(&words)))
                .children((!item.attachments.is_empty()).then(|| self.waiting_files(item, can_edit, c, cx)))
                .when(!item.text.trim().is_empty(), |d| d.child(said(item.text.trim())))
                .into_any_element(),
        };
        let face = {
            let (words, tone) = (words.clone(), c.muted_fg);
            Face::new(16., ui::blend(c.muted, crate::theme::mix(c.background, 86., c.primary), lit), move |_, _| div().size_full().flex().items_end().px(px(12.)).pb(px(8.)).child(div().truncate().text_size(px(14.)).line_height(px(20.)).text_color(tone).child(words.clone())).into_any_element())
        };
        let onto = id.clone();
        let ground = ui::blend(ui::blend(c.background, c.muted, 0.7), crate::theme::mix(c.background, 91., c.primary), lit);
        let over = ui::blend(c.muted, crate::theme::mix(c.background, 87., c.primary), lit);
        let card = div()
            .id(named("row"))
            .relative()
            .flex()
            .flex_col()
            .gap(px(4. - 2. * sent))
            .px(px(8.))
            .py(px(8. - 2. * sent))
            .rounded(px(16.))
            .overflow_hidden()
            .bg(ground)
            .hover(move |s| s.bg(over))
            .when(busy.is_some() && busy != Some("steer"), |d| d.opacity(0.5))
            .children(motion::sweep(named("sweep"), &stage, c.primary.opacity(0.28), window, cx))
            .child(row().flex_wrap().justify_between().gap_x(px(8.)).gap_y(px(4.)).text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(state_row).children(keys))
            .child(body)
            .when(sorts, |d| {
                d.on_drag_move(cx.listener(move |this, event: &DragMoveEvent<Carried>, _, cx| {
                    if !event.bounds.contains(&event.event.position) {
                        return;
                    }
                    let id = event.drag(cx).id.clone();
                    let from: Vec<String> = this.live.read(cx).data.queue.iter().filter(|q| !q.steer && q.steer_at.is_none()).map(|q| q.id.clone()).collect();
                    let ids = this.queue.order.as_ref().filter(|(f, _)| *f == from).map_or_else(|| from.clone(), |(_, ids)| ids.clone());
                    this.queue.carrying = true;
                    if let Some(next) = moved(&ids, &id, &onto) {
                        this.queue.order = Some((from, next));
                        cx.notify();
                    }
                }))
                .on_drop(cx.listener(|this, _: &Carried, _, cx| this.settle_order(cx)))
            });
        motion::landing(("queued", name), item.text.clone(), face, card).into_any_element()
    }

    /// A run reporting back is the harness's own markup, not words anybody typed.
    fn waiting_notice(&self, n: &tools::Notice, open: bool, c: &Colors) -> AnyElement {
        let failed = !n.failures.is_empty() || n.status == "failed";
        let figures: Vec<String> = [
            n.agents.map(|a| format!("{a} agents")),
            (!n.failures.is_empty()).then(|| format!("{} failed", n.failures.len())),
            n.duration_ms.map(ui::elapsed),
        ]
        .into_iter()
        .flatten()
        .collect();
        let summary = if n.summary.is_empty() { "Background task finished".to_string() } else { n.summary.clone() };
        div()
            .flex()
            .items_start()
            .gap(px(8.))
            .px(px(4.))
            .child(div().pt(px(3.)).flex_shrink_0().child(icon(if failed { i!("triangle-alert") } else { i!("list-todo") }, 14., if failed { c.destructive } else { c.muted_fg })))
            .child(
                col()
                    .min_w_0()
                    .child(div().when(!open, |d| d.line_clamp(2)).text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).text_color(if failed { c.destructive } else { c.foreground }).child(summary))
                    .when(!figures.is_empty(), |d| d.child(div().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(figures.join(" \u{b7} "))))
                    .when(open, |d| {
                        d.children(n.failures.iter().map(|(who, why)| {
                            row().flex_wrap().gap(px(4.)).pt(px(4.)).text_size(px(12.)).line_height(px(16.)).child(div().font_family(crate::theme::MONO).text_color(c.destructive).child(who.clone())).child(div().min_w_0().text_color(c.muted_fg).child(why.clone()))
                        }))
                    }),
            )
            .into_any_element()
    }

    fn waiting_files(&self, item: &QueuedMessage, removable: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let drop = |file: &AttachmentRef| {
            let (id, text) = (item.id.clone(), item.text.clone());
            let rest: Vec<String> = item.attachments.iter().filter(|f| f.id != file.id).map(|f| f.id.clone()).collect();
            key(SharedString::from(format!("q-file-{}", file.id)), i!("x"), format!("Remove {}", file.name)).dim(Dim::Xs).size(px(20.)).on_click(cx.listener(move |this, _, window, cx| {
                this.ask(&id, "remove", "queue_update", json!({"itemId": id, "text": text, "attachmentIds": rest}), "Couldn't remove the file", |_, _, _| {}, window, cx)
            }))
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
    fn the_header_and_a_folded_row_say_what_there_is() {
        assert_eq!(tally(2, 1), "2 messages, 1 setting");
        assert_eq!(tally(1, 0), "1 message");
        let file = |kind: &str| AttachmentRef { mime_type: kind.into(), ..Default::default() };
        assert_eq!(riding(&[file("image/png"), file("image/png"), file("text/plain")]), "2 images and 1 file");
        assert_eq!(riding(&[]), "");
    }
}
