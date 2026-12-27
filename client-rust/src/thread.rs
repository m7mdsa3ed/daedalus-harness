//! A thread's page: its transcript, what it is waiting on, and the composer.

use crate::theme::px;
use crate::{
    asks::AskCard,
    coming,
    composer::Composer,
    i,
    live::{LiveHandle, Phase, Recover},
    platform::now_ms,
    prefs, refresh,
    store::store,
    theme::{colors, mix},
    transcript::{self, Row, RowKey},
    ui::{self, Look, button, col, icon, key, row, shadow_float},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::json;
use std::collections::{HashMap, HashSet};

/// The conversation, in a view of its own. What moves beside it, which is the light at the foot of the
/// page while a turn runs, leaves it as it was drawn.
struct Rows(WeakEntity<ThreadView>);

impl Rows {
    fn new(thread: Entity<ThreadView>, cx: &mut Context<Self>) -> Self {
        cx.observe(&thread, |_, _, cx| cx.notify()).detach();
        Self(thread.downgrade())
    }
}

impl Render for Rows {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(thread) = self.0.upgrade() else { return Empty.into_any_element() };
        let state = thread.read(cx).list.clone();
        let rows = list(state, move |n, window, cx| thread.update(cx, |thread, cx| thread.draw_row(n, window, cx))).size_full();
        rows.into_any_element()
    }
}

pub struct ThreadView {
    page: Entity<Rows>,
    /// How tall the box is, with all that stands on it.
    pub foot: std::rc::Rc<std::cell::Cell<Pixels>>,
    /// How much of its top lies under the strip of tabs (`panel::cover`).
    pub cover: Pixels,
    /// The message at the top of the page that all of is shown (`stuck`).
    pub stuck_open: Option<String>,
    /// On its way to the end, and where it had got to.
    pub homing: Option<(crate::motion::Clock, f32)>,
    /// How much of a page is still to go by, after a key that turns one.
    pub paging: Option<(crate::motion::Clock, f32)>,
    /// Where the keyboard is in the conversation.
    pub walk: crate::steps::Walk,
    pub id: String,
    pub live: LiveHandle,
    pub composer: Entity<Composer>,
    pub rows: Vec<RowKey>,
    pub open: HashMap<String, bool>,
    pub asks: Vec<Entity<AskCard>>,
    /// The calls whose questions wait for an answer.
    asking: HashSet<String>,
    pub list: ListState,
    /// The rows that are changing height, and until when: they are measured each frame.
    moving: HashMap<String, i64>,
    /// What is drawn now is inside another step.
    pub inside: bool,
    /// How the step that is drawn next comes out of what holds it.
    pub among: crate::steps::Among,
    /// Whether the group that is drawn now is read from the right, and all its steps with it.
    pub side: Option<bool>,
    /// The steps that were read from the right when they were last drawn.
    pub from_right: HashSet<String>,
    /// How each of its workflow runs is looked at.
    pub runs: HashMap<String, crate::workflow::Lens>,
    /// Groups that were being written a moment ago.
    pub live_until: HashMap<String, i64>,
    status_open: bool,
    /// Which of the agents the details list, and whether all of those.
    pub agents_shown: usize,
    pub agents_all: bool,
    /// The box that searches this thread, and the match it stands on.
    finder: Option<(Entity<gpui_kit::component::input::InputState>, usize)>,
    pub turn_since: Option<i64>,
    /// Rows that came while the page was open, and when.
    pub fresh: HashMap<String, i64>,
    /// The steps that came while the page was open, how many items are let in, and the wait for the next.
    pub arrivals: crate::arrivals::Arrivals,
    pub shown: usize,
    /// Which items are drawn under which, as of the last change.
    pub kids: HashMap<String, Vec<usize>>,
    beat: Option<Task<()>>,
    /// Where this page stands in the window.
    pub place: std::rc::Rc<std::cell::Cell<Bounds<Pixels>>>,
    /// Where the button went down over the conversation.
    pressed: Option<Point<Pixels>>,
    /// The box in the details that asks the agent something.
    pub question: Option<Entity<gpui_kit::component::input::InputState>>,
    pub quoted: Option<crate::asides::Quoted>,
    pub aside: Option<crate::asides::Aside>,
    pub rail_: crate::rail::Rail,
    /// The turn that is being gone to, and the one that was just arrived at.
    pub seeking: Option<crate::rail::Seeking>,
    pub rung: Option<(String, i64)>,
}

impl ThreadView {
    pub fn new(id: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let shared = store(cx);
        shared.update(cx, |store, cx| store.locate(&id, cx));
        let live = shared.update(cx, |store, cx| store.thread(&id, cx)).unwrap_or_else(|| {
            let weak = shared.downgrade();
            cx.new(|_| crate::live::LiveThread::alone(id.clone(), weak))
        });
        Self::over(id, live, window, cx)
    }

    /// The page of a thread that is already at hand.
    pub fn over(id: String, live: LiveHandle, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let shared = store(cx);
        let composer = cx.new(|cx| Composer::new(id.clone(), live.clone(), window, cx));
        cx.observe_in(&live, window, |this, _, window, cx| this.sync(window, cx)).detach();
        cx.subscribe(&composer, |this, _, jump: &crate::composer::activity::Jump, cx| this.jump(&jump.0, cx)).detach();
        // The row may arrive after the tab does: a reload opens the page before the list.
        cx.observe(&shared, |this, shared, cx| {
            if this.live.read(cx).phase == Phase::Idle && shared.read(cx).session(&this.id).is_some_and(|s| !s.draft) {
                this.live.update(cx, |live, cx| live.open(cx));
            }
            cx.notify();
        })
        .detach();
        // Steps of another design have other heights, and the list keeps what it has measured.
        let mut steps = prefs::get(cx).steps;
        cx.observe_global::<prefs::Held>(move |this, cx| {
            let now = prefs::get(cx).steps;
            if std::mem::replace(&mut steps, now) != now {
                this.list.remeasure();
                // One may gather the steps into other rows, too.
                this.live.update(cx, |_, cx| cx.notify());
                cx.notify();
            }
        })
        .detach();
        // Elapsed figures count while something runs.
        cx.spawn(async move |this, cx| {
            loop {
                crate::platform::sleep(1000, cx).await;
                let ok = this.update(cx, |this, cx| {
                    let live = this.live.read(cx);
                    if live.data.turn_active || live.data.background || matches!(live.phase, Phase::Reconnecting { .. }) {
                        this.composer.update(cx, |_, cx| cx.notify());
                        cx.notify();
                    }
                });
                if ok.is_err() {
                    break;
                }
            }
        })
        .detach();
        live.update(cx, |live, cx| live.open(cx));
        let list = ListState::new(0, ListAlignment::Top, px(600.));
        list.set_follow_mode(FollowMode::Tail);
        let this = cx.entity();
        let page = cx.new(|cx| Rows::new(this, cx));
        let mut this = Self { page, id, live, composer, rows: Vec::new(), open: HashMap::new(), asks: Vec::new(), asking: HashSet::new(), list, moving: HashMap::new(), inside: false, among: Default::default(), side: None, from_right: HashSet::new(), runs: HashMap::new(), live_until: HashMap::new(), status_open: false, agents_shown: 0, agents_all: false, finder: None, turn_since: None, fresh: HashMap::new(), arrivals: Default::default(), shown: 0, kids: HashMap::new(), beat: None, place: Default::default(), pressed: None, question: None, quoted: None, aside: None, rail_: Default::default(), seeking: None, rung: None, homing: None, paging: None, walk: crate::steps::Walk::new(cx), cover: Pixels::ZERO, stuck_open: None, foot: std::rc::Rc::new(std::cell::Cell::new(gpui_kit::px(110.))) };
        this.sync(window, cx);
        this.answer_first(window, cx);
        this
    }

    pub fn toggle(&mut self, id: &str, open: bool, cx: &mut Context<Self>) {
        self.open.insert(id.into(), open);
        self.walk.folds.insert(id.into(), open);
        self.mend_walk(cx);
        self.moves(id, cx);
        // What was clicked stays under the pointer; the page follows again once it is at its end.
        self.list.pause_following_tail();
        cx.notify();
    }

    /// Bring a step into sight, open.
    pub fn jump(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.run_docked(id) {
            return cx.notify();
        }
        let Some(row) = self.row_of(id, cx) else { return };
        self.open.insert(id.into(), true);
        if let Some(RowKey { row: Row::Flow(steps), id: run, .. }) = self.rows.get(row).cloned() {
            self.open.insert(run, true);
            self.run_show(&steps, id, cx);
        }
        self.moves(id, cx);
        self.list.set_follow_mode(FollowMode::Normal);
        self.list.scroll_to(ListOffset { item_ix: row, offset_in_item: px(-72.) - self.cover });
        cx.notify();
    }

    /// The row this step is in is about to change its height.
    pub fn moves(&mut self, id: &str, cx: &App) {
        if let Some(row) = self.row_of(id, cx).and_then(|n| self.rows.get(n)) {
            self.moving.insert(row.id.clone(), now_ms() + 700);
        }
    }

    /// The row a step is drawn in.
    pub fn row_of(&self, id: &str, cx: &App) -> Option<usize> {
        let items = &self.live.read(cx).data.items;
        // A step may be a child of a child; the row is the one of whoever owns them all.
        let mut top = id.to_string();
        while let Some(parent) = items.iter().find(|i| i.id == top).and_then(|i| i.parent_id.clone()) {
            top = parent;
        }
        let holds = |row: &Row| match row {
            Row::Group(g) => g.holds(&top) || g.all().iter().any(|n| items[*n].id == top),
            Row::Flow(ns) => ns.iter().any(|n| items[*n].id == top),
            _ => false,
        };
        self.rows.iter().position(|r| r.id == top || holds(&r.row))
    }

    /// Whether nobody has the keys: nothing is focused, or only what this page lies in, which it does while
    /// it is on the screen. A message box, a shell or a menu that has them is in use, whichever page it is of.
    fn keys_are_free(&self, window: &Window, cx: &App) -> bool {
        let own = self.composer.read(cx).input.focus_handle(cx);
        // A press leaves them with a cursor that nobody sees any more: on the page, or beside it on whatever was
        // opened there. What is written in the sidebar's filter is not left lying.
        let beside = || {
            let stack = window.context_stack();
            let within = |name: &str| stack.iter().any(|c| c.contains(name));
            within("Sidebar") && !within("Input")
        };
        let idle = |f: &FocusHandle| !window.last_input_was_keyboard() && (*f == self.walk.keys || beside());
        window.focused(cx).is_none_or(|f| f != own && f.contains(&own, window) || idle(&f))
    }

    /// Whoever comes to a thread that waits for an answer came to give it, so the question has the keys,
    /// unless a message is half written. One that is still on its way finds them free.
    pub fn answer_first(&self, window: &mut Window, cx: &mut Context<Self>) {
        let shared = store(cx);
        let shared = shared.read(cx);
        let waits = shared.session(&self.id).is_some_and(|s| shared.activity(s, cx) == crate::store::Activity::Waiting);
        if waits && self.composer.read(cx).is_empty(cx) {
            match self.asks.first().map(|card| card.read(cx).focus.clone()) {
                Some(focus) => window.focus(&focus, cx),
                None => window.blur(cx),
            }
        }
    }

    /// Bring the list in line with the thread: rows that did not change keep their measure.
    fn sync(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let live = self.live.read(cx);
        transcript::NOTICES.store(prefs::get(cx).show_config_notices, std::sync::atomic::Ordering::Relaxed);
        let now = now_ms();
        let following = live.loaded && live.phase == Phase::Live;
        let (shown, wait) = self.arrivals.admit(&live.data.items, following, live.data.turn_active && !crate::motion::calm(), now);
        self.shown = shown;
        let items = &live.data.items[..shown];
        self.kids = transcript::kids(&live.data, items);
        let mut next = transcript::rows(&live.data, items, &rules(prefs::get(cx)));
        for row in &next {
            self.arrivals.gather(&row.row, &row.id, items, now);
        }
        let mark = |row: Row, id: &str, rev: u64| RowKey { row, id: id.into(), rev, live: false };
        next.push(mark(Row::Status, "status", 0));
        next.push(mark(Row::Asks, "asks", 0));
        next.push(mark(Row::Tail, "tail", 0));
        self.turn_since = live.data.turn_active.then(|| {
            live.data.items.iter().rev().find(|i| matches!(&i.kind, crate::fold::Kind::Text { role: crate::fold::Role::User, .. })).and_then(|i| i.at).unwrap_or_else(now_ms)
        });
        let wanted: Vec<(crate::fold::Ask, bool)> =
            live.data.permissions.iter().map(|a| (a.clone(), true)).chain(live.data.elicitations.iter().map(|a| (a.clone(), false))).collect();
        let had = self.asks.len();
        let held = self.asks.iter().any(|card| card.read(cx).focus.contains_focused(window, cx));
        self.asks = wanted
            .into_iter()
            .map(|(ask, permission)| {
                self.asks.iter().find(|card| card.read(cx).ask.request_id == ask.request_id).cloned().unwrap_or_else(|| {
                    let live = self.live.clone();
                    cx.new(|cx| AskCard::new(live, ask, permission, window, cx))
                })
            })
            .collect();
        // A question takes the keys only if nobody has them, and gives back only what it had. This page may
        // be behind another, and an Enter that was meant for a message would answer the question.
        // One that was answered hands them to the next that waits.
        let left = held && !self.asks.iter().any(|card| card.read(cx).focus.contains_focused(window, cx));
        if left && !self.asks.is_empty() || self.asks.len() > had && self.keys_are_free(window, cx) {
            if let Some(card) = self.asks.first() {
                let focus = card.read(cx).focus.clone();
                window.focus(&focus, cx);
            }
        } else if self.asks.is_empty() && held {
            // A caret on a phone brings its keyboard over the thread that was opened to be read.
            if !ui::narrow() {
                self.composer.update(cx, |composer, cx| composer.focus(window, cx));
            }
        }
        let same = next.iter().zip(&self.rows).take_while(|(a, b)| a.id == b.id).count();
        let (old, new) = (self.rows.len(), next.len());
        // The status, the asks and the tail are always the last three, so a new message goes in
        // above them and they are not measured as new.
        let kept = next[same..].iter().rev().zip(self.rows[same..].iter().rev()).take_while(|(a, b)| a.id == b.id).count();
        if same < old || same < new {
            self.list.splice(same..old - kept, new - kept - same);
        }
        for (n, row) in next.iter().enumerate().take(same) {
            if self.rows[n] != *row {
                self.list.remeasure_items(n..n + 1);
            }
        }
        self.list.remeasure_items(new - 3..new);
        // A conversation being read back is not news, and nor is more of it than fits a moment.
        self.fresh.retain(|_, at| now - *at < 1_000);
        if old > 3 && new > old && new - old <= 4 {
            let had: std::collections::HashSet<&str> = self.rows.iter().map(|r| r.id.as_str()).collect();
            let came: Vec<String> = next.iter().filter(|r| !had.contains(r.id.as_str())).map(|r| r.id.clone()).collect();
            self.fresh.extend(came.into_iter().map(|id| (id, now)));
        }
        self.rows = next;
        self.mend_walk(cx);
        // An answered call opens by itself, and its row is measured while it does.
        let asking: HashSet<String> = self.live.read(cx).data.items.iter().filter(|i| i.tool().is_some_and(|t| t.active() && crate::tools::asks(t))).map(|i| i.id.clone()).collect();
        for id in std::mem::replace(&mut self.asking, asking) {
            if !self.asking.contains(&id) {
                self.moves(&id, cx);
            }
        }
        if let Some(wait) = wait.filter(|_| self.beat.is_none()) {
            self.beat = Some(cx.spawn_in(window, async move |this, cx| {
                crate::platform::sleep(wait, cx).await;
                let _ = this.update_in(cx, |this, window, cx| {
                    this.beat = None;
                    this.sync(window, cx);
                });
            }));
        }
        cx.notify();
    }

    pub fn retry(&mut self, text: String, _: &mut Window, cx: &mut Context<Self>) {
        let id = self.id.clone();
        let sent = store(cx).update(cx, |store, cx| store.send(&id, text, Vec::new(), false, cx));
        cx.spawn(async move |_, cx| {
            if let Err(error) = sent.await {
                cx.update(|cx| store(cx).update(cx, |s, cx| s.failed("Couldn't send the message", &error, cx)));
            }
        })
        .detach();
    }

    /// Cut the conversation before a message and put its words back in the composer.
    pub fn rewind(&mut self, turn: String, text: String, window: &mut Window, cx: &mut Context<Self>) {
        let (id, composer, live) = (self.id.clone(), self.composer.clone(), self.live.clone());
        crate::sidebar::confirm(
            "Rewind to before this message?",
            "Everything after it leaves the conversation. Files the agent changed stay as they are. The message goes back in the composer.",
            "Rewind",
            window,
            cx,
            move |window, cx| {
                let call = store(cx).update(cx, |s, cx| s.call("POST", &format!("/api/sessions/{id}/rewind"), Some(json!({"turnId": turn, "scope": "conversation"})), cx));
                let (composer, live, text) = (composer.clone(), live.clone(), text.clone());
                window
                    .spawn(cx, async move |cx| {
                        let result = call.await;
                        let _ = cx.update(|window, cx| match result {
                            Ok(_) => {
                                composer.update(cx, |composer, cx| composer.set_text(&text, window, cx));
                                live.update(cx, |live, cx| live.reread(cx));
                            }
                            Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't rewind", &error, cx)),
                        });
                    })
                    .detach();
            },
        );
    }

    /// How long the turn has gone on. Whole seconds, once there is one: a clock of milliseconds is only a blur.
    pub fn turn_clock(&self) -> Option<String> {
        self.turn_since.map(|at| (now_ms() - at) / 1000).filter(|s| *s > 0).map(|s| if s < 60 { format!("{s}s") } else { ui::elapsed(s * 1000) })
    }

    /// The one line at the transcript's foot: what is happening, or what went wrong.
    pub fn status(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let c = colors(cx);
        let live = self.live.read(cx);
        let d = &live.data;
        let warn = |title: &str, detail: String, verb: Option<(&'static str, bool)>, tone: Hsla, cx: &mut Context<Self>| {
            Some(
                ui::notice(if tone == c.muted_fg { i!("power-off") } else { i!("wifi-off") }, tone, title.to_string(), detail, &c)
                    .when_some(verb, |d, (label, revive)| {
                        d.child(button("status-act", label).look(Look::Outline).on_click(cx.listener(move |this, _, _, cx| {
                            this.live.update(cx, |live, cx| if revive { live.revive(cx) } else { live.reconnect(cx) })
                        })))
                    })
                    .into_any_element(),
            )
        };
        if store(cx).read(cx).session(&live.id).is_some_and(|s| s.deleted_at.is_some()) {
            let id = live.id.clone();
            return Some(
                ui::notice(i!("trash"), c.muted_fg, "This thread is in Trash", "Restore it to keep working.", &c)
                    .child(button("restore", "Restore").look(Look::Outline).on_click(move |_, _, cx| store(cx).update(cx, |s, cx| s.restore(&id, cx))))
                    .into_any_element(),
            );
        }
        match live.phase.clone() {
            Phase::Failed { title, reason, recover } => {
                let revive = recover == Recover::Revive;
                return warn(&title, reason, Some((if revive { "Revive" } else { "Reconnect" }, revive)), c.destructive, cx);
            }
            Phase::Reconnecting { attempt, next_at, reason } => {
                let left = ((next_at - now_ms()) as f64 / 1000.).ceil().max(0.);
                return warn("Reconnecting...", format!("{}{reason} Next attempt in {left}s.", if attempt > 1 { format!("Attempt {attempt} of 5. ") } else { String::new() }), Some(("Reconnect now", false)), c.warning, cx);
            }
            Phase::Parked { reason } => {
                return warn("Can't reach the server", format!("{reason} Your conversation is safe, and this reconnects by itself once the server is back."), Some(("Retry now", false)), c.destructive, cx);
            }
            _ => {}
        }
        let asking = d.permissions.len() + d.elicitations.len() > 0;
        let (glyph, tone, text, detail): (Option<ui::Glyph>, Hsla, String, Option<String>) = if let Some(retry) = &d.retry {
            let of = retry.of.map_or(String::new(), |n| format!(" of {n}"));
            (Some(i!("rotate-cw")), c.warning, format!("Request failed, trying again (attempt {}{of})", retry.attempt), retry.error.as_ref().map(|e| e.whole()))
        } else if d.paused_by_error {
            (Some(i!("triangle-alert")), c.warning, "The turn is held after an error. Change the model or resume.".into(), d.paused_error.as_ref().map(|e| e.whole()))
        } else if d.paused {
            (Some(i!("pause")), c.muted_fg, "Paused at a step boundary".into(), None)
        } else if asking {
            (Some(i!("circle-question-mark")), c.warning, if d.permissions.is_empty() { "Waiting for your answer".into() } else { "Waiting for your approval".into() }, None)
        } else if live.phase.opening() && live.phase != Phase::Loading && !live.loaded {
            let text = match live.phase {
                Phase::Starting => "Starting the agent...",
                Phase::Reviving => "Waking the agent...",
                Phase::Applying => "Applying your change...",
                _ => "Connecting...",
            };
            (None, c.foreground, text.into(), None)
        } else if d.turn_active {
            (None, c.foreground, working(&live.data), None)
        } else if d.background {
            let (glyph, text) = crate::composer::activity::behind(d);
            (Some(glyph), c.foreground, text, None)
        } else if live.phase == Phase::Archived && !d.items.is_empty() {
            (Some(i!("power-off")), c.muted_fg, "Agent stopped".into(), Some("Send a message to restart the agent and continue this conversation.".into()))
        } else {
            return None;
        };
        let still = live.phase == Phase::Archived && !d.turn_active;
        let spent = self.turn_clock();
        let steps = d.items.iter().rev().take_while(|i| !matches!(&i.kind, crate::fold::Kind::Text { role: crate::fold::Role::User, .. })).filter(|i| i.parent_id.is_none()).count();
        let (can_retry, held) = (d.retry.is_some() && d.can_retry_now, d.paused);
        let folds = detail.is_some();
        let failure = detail.clone().filter(|_| d.retry.is_some() || d.paused_by_error);
        let open = self.status_open;
        let more = folds.then(|| {
            ui::fold("status-more", open, window, cx, |_, _| {
                col()
                    .id("status-detail")
                    .max_h(px(240.))
                    .overflow_y_scroll()
                    .gap(px(6.))
                    .pl(px(crate::steps::TITLE))
                    .pb(px(10.))
                    .text_size(px(13.))
                    .text_color(c.muted_fg)
                    .children(detail)
                    .into_any_element()
            })
        });
        let chapters = crate::steps::design(cx).chapters();
        let said = match still {
            true => div().truncate().text_color(c.muted_fg).child(text).into_any_element(),
            // One thing makes way for the next, in the light that passes through both.
            false if chapters => div().text_color(c.foreground).child(crate::motion::lit(crate::motion::saying("status-said", text, crate::steps::LINE, window, cx).truncate())).into_any_element(),
            false => ui::shimmer("status-text", text, c.foreground).into_any_element(),
        };
        let time = spent.map(|s| crate::motion::rolling("status-time", &s, crate::steps::LINE, window, cx).into_any_element());
        let count = (steps > 0 && !still).then(|| div().child(ui::plural(steps, "step")).into_any_element());
        let figures: Vec<AnyElement> = time.into_iter().chain(count).collect();
        Some(
            col()
                // A step's columns start inside its card's line, and go out as far as the design's do.
                .mx(px(-crate::steps::design(cx).outset()))
                .px(px(1.))
                .child(
                    row()
                        .id("status")
                        .h(px(32.))
                        .px(px(crate::steps::PAD))
                        .gap(px(crate::steps::GAP))
                        .rounded(px(9.))
                        .when(folds, |d| crate::steps::reach(d.cursor_pointer().hover(|s| s.bg(c.hover)), &c).on_click(cx.listener(|this, _, _, cx| {
                            this.status_open = !this.status_open;
                            this.moving.insert("status".into(), now_ms() + 700);
                            cx.notify();
                        })))
                        .child(row().debug_selector(|| "status-mark".into()).justify_center().flex_shrink_0().size(px(crate::steps::MARK)).child(match glyph {
                            Some(glyph) => icon(glyph, 15., tone).into_any_element(),
                            None => ui::beat("status-beat", 8., c.tint).into_any_element(),
                        }))
                        .child(div().debug_selector(|| "status-title".into()).min_w_0().text_size(crate::steps::title_size()).line_height(px(crate::steps::LINE)).child(said))
                        .when(!figures.is_empty(), |d| d.child(crate::steps::dotted(figures, false, &c)))
                        .child(div().flex_1())
                        .when_some(failure, |d, failure| d.child(key("status-copy", i!("copy"), "Copy the error").dim(ui::Dim::Xs).on_click(move |_, _, cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(failure.clone()));
                            store(cx).update(cx, |s, cx| s.toast(crate::store::Tone::Success, "Error copied", "", cx));
                        })))
                        .when(can_retry, |d| d.child(button("retry-now", "Retry now").look(Look::Outline).dim(ui::Dim::Xs).on_click(cx.listener(|this, _, _, cx| this.live.update(cx, |live, cx| live.act("retry_now", json!({}), "Couldn't retry now", cx))))))
                        .when(held, |d| d.child(button("resume", "Resume").look(Look::Outline).dim(ui::Dim::Xs).on_click(cx.listener(|this, _, _, cx| this.live.update(cx, |live, cx| live.act("resume", json!({}), "Couldn't continue the turn", cx))))))
                        .when(folds, |d| d.child(icon(if open { i!("chevron-up") } else { i!("chevron-down") }, 12., c.muted_fg))),
                )
                .children(more.flatten())
                .into_any_element(),
        )
    }

    fn welcome(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        col()
            .items_center()
            .child(ui::enter_after("welcome-mark", 0, 520, div().relative().child(row().justify_center().size(px(56.)).rounded(px(17.)).bg(mix(c.background, 88., c.tint)).child(icon(i!("daedalus"), 30., c.tint)))))
            .child(ui::enter_after("welcome-title", 2, 520, div().relative().mt(px(20.)).text_size(px(27.)).line_height(px(34.)).font_weight(FontWeight::SEMIBOLD).child("What are we working on?")))
            .child(ui::enter_after("welcome-lead", 4, 520, div().relative().mt(px(6.)).text_size(px(14.5)).text_color(c.muted_fg).child("The agent starts when you send the first message.")))
    }
}

/// How far a page goes in one frame with this much to go. Never further than what is measured beyond its edge.
fn page_step(left: f32, passed: f32, calm: bool) -> f32 {
    let step = if calm { left.abs() } else { (left.abs() * (1. - (-passed / 0.07).exp())).max(1.) };
    step.min(left.abs()).min(400.).copysign(left)
}

fn rules(p: &prefs::Prefs) -> crate::groups::Rules {
    crate::groups::Rules {
        // Where a turn is a chapter, all the work between two things said is one step.
        tools: p.group_tools || crate::steps::of(p.steps).chapters() && p.group_similar,
        similar: p.group_similar,
        notes: p.group_notes,
        parallel: p.parallel_groups,
        edits: !p.expand_edits,
        thoughts: p.thought_step || p.answers_only,
        answers: p.answers_only,
        burst: p.batch_burst,
    }
}

/// What the running turn is doing, in a few words.
pub fn working(d: &crate::fold::Thread) -> String {
    let out = crate::composer::activity::agents_out(d).len();
    if out > 0 {
        return format!("{} running", ui::plural(out, "agent"));
    }
    let running = d.items.iter().rev().filter(|i| i.parent_id.is_none()).filter_map(|i| i.tool()).find(|t| t.active());
    if let Some(tool) = running {
        // The step's own name is on the row over this line. This says what part of the work it is.
        return match tool.kind.as_deref() {
            Some("read") => "Reading through the code".into(),
            Some("search") => "Searching the project".into(),
            Some("edit") => "Making changes".into(),
            Some("delete") => "Removing files".into(),
            Some("move") => "Moving files around".into(),
            Some("execute") => "Running a command".into(),
            Some("fetch") => "Looking something up online".into(),
            Some("think") => "Thinking it through".into(),
            Some("switch_mode") => "Switching modes".into(),
            _ => crate::tools::heading(tool).title.trim_end_matches(['.', '\u{2026}']).to_string(),
        };
    }
    match d.items.last().map(|i| &i.kind) {
        Some(crate::fold::Kind::Text { role: crate::fold::Role::Thought, .. }) => "Thinking it through".into(),
        Some(crate::fold::Kind::Text { role: crate::fold::Role::Agent, .. }) => "Writing a reply".into(),
        Some(crate::fold::Kind::Text { role: crate::fold::Role::User, .. }) => "Reading your message".into(),
        Some(crate::fold::Kind::Plan { .. }) => "Working through the plan".into(),
        Some(crate::fold::Kind::Compaction { .. }) => "Compacting the context".into(),
        _ => "Working on it".into(),
    }
}

impl ThreadView {
    /// How far down the conversation is scrolled.
    pub fn scrolled(&self) -> Pixels {
        -self.list.scroll_px_offset_for_scrollbar().y
    }

    pub fn to_end(&mut self, cx: &mut Context<Self>) {
        (self.seeking, self.paging) = (None, None);
        self.homing = Some((Default::default(), f32::NAN));
        cx.notify();
    }

    /// How much there is below what is in sight.
    pub fn left(&self) -> f32 {
        f32::from(self.list.max_offset_for_scrollbar().y + self.list.scroll_px_offset_for_scrollbar().y)
    }

    /// Scroll by this much of a page. A key that is held adds to what is still to go.
    pub fn page_by(&mut self, by: f32, _: &mut Window, cx: &mut Context<Self>) {
        let room = f32::from(self.list.viewport_bounds().size.height - self.cover - self.foot.get());
        if room <= 0. {
            return;
        }
        (self.homing, self.seeking) = (None, None);
        // Up, the page stays where it is brought, whatever is still being written.
        if by < 0. {
            self.list.pause_following_tail();
        }
        let left = self.paging.take().map(|(_, left)| left).filter(|left| left.signum() == by.signum()).unwrap_or(0.);
        // A few lines are still there, to go on reading from.
        self.paging = Some((Default::default(), (left + by * room * 0.9).clamp(-3. * room, 3. * room)));
        cx.notify();
    }

    /// One frame of a page going by. At its end the conversation is followed again.
    fn turn_page(&mut self, window: &mut Window) {
        let Some((mut clock, left)) = self.paging.take() else { return };
        window.request_animation_frame();
        let step = page_step(left, clock.tick().max(0.008), crate::motion::calm());
        if step >= self.left() && left > 0. {
            self.list.set_follow_mode(FollowMode::Tail);
            self.list.scroll_to_end();
            return;
        }
        self.list.scroll_by(gpui_kit::px(step));
        let top = self.list.logical_scroll_top();
        let gone = left < 0. && top.item_ix == 0 && top.offset_in_item <= Pixels::ZERO;
        if !gone && (left - step).abs() > 0.5 {
            self.paging = Some((clock, left - step));
        }
    }

    /// One frame of the way to the end. A push the other way ends it.
    fn go_home(&mut self, window: &mut Window) {
        let Some((clock, last)) = &mut self.homing else { return };
        let at = -f32::from(self.list.scroll_px_offset_for_scrollbar().y);
        let left = f32::from(self.list.max_offset_for_scrollbar().y) - at;
        if at + 2. < *last {
            self.homing = None;
            return;
        }
        if left < 2. || crate::motion::calm() {
            self.homing = None;
            self.list.set_follow_mode(FollowMode::Tail);
            self.list.scroll_to_end();
            return;
        }
        // A long way is not travelled whole: it starts within sight of the end.
        let sight = f32::from(self.list.viewport_bounds().size.height) * 2.;
        let step = if left > sight { left - sight } else { (left * (1. - (-clock.tick().max(0.008) / 0.09).exp())).max(1.) };
        self.list.scroll_by(gpui_kit::px(step));
        *last = at;
        window.request_animation_frame();
    }

    pub fn copy_reply(&mut self, cx: &mut Context<Self>) {
        let text = self.live.read(cx).data.items.iter().rev().find_map(|i| match &i.kind {
            crate::fold::Kind::Text { role: crate::fold::Role::Agent, text, .. } if i.parent_id.is_none() && !text.trim().is_empty() => Some(text.clone()),
            _ => None,
        });
        if let Some(text) = text {
            cx.write_to_clipboard(ClipboardItem::new_string(text));
            store(cx).update(cx, |s, cx| s.toast(crate::store::Tone::Success, "Reply copied", "", cx));
        }
    }

    pub fn toggle_pin(&mut self, cx: &mut Context<Self>) {
        let id = self.id.clone();
        store(cx).update(cx, |s, cx| {
            let on = s.session(&id).is_some_and(|s| s.pinned_at.is_some());
            s.patch_session(&id, serde_json::json!({"pinned": !on}), cx)
        });
    }

    /// Everything said so far, in a thread of its own.
    pub fn fork(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        crate::sidebar::fork(&self.id, self.live.read(cx).data.turns.last().map(|t| t.turn_id.clone()), window, cx);
    }

    pub fn find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        use gpui_kit::component::input::{InputEvent, InputState};
        if self.finder.take().is_none() {
            let input = cx.new(|cx| InputState::new(window, cx).placeholder("Find in this thread"));
            cx.subscribe(&input, |this, _, event: &InputEvent, cx| match event {
                InputEvent::Change => this.seek(0, true, cx),
                InputEvent::PressEnter { shift, .. } => this.seek(if *shift { -1 } else { 1 }, false, cx),
                _ => {}
            })
            .detach();
            input.update(cx, |i, cx| i.focus(window, cx));
            self.finder = Some((input, 0));
        } else {
            self.found(window, cx);
        }
        cx.notify();
    }

    /// The box that searches is gone, and the caret goes from it to the message.
    fn found(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.finder = None;
        // On a phone that would bring its keyboard.
        if !ui::narrow() {
            self.composer.update(cx, |composer, cx| composer.focus(window, cx));
        }
        cx.notify();
    }

    pub fn finding(&self) -> bool {
        self.finder.is_some()
    }

    /// The rows that hold what is typed.
    fn matches(&self, cx: &App) -> Vec<usize> {
        let Some((input, _)) = &self.finder else { return Vec::new() };
        let needle = input.read(cx).value().trim().to_lowercase();
        if needle.is_empty() {
            return Vec::new();
        }
        let items = &self.live.read(cx).data.items;
        let holds = |n: usize| match &items[n].kind {
            crate::fold::Kind::Text { text, .. } => text.to_lowercase().contains(&needle),
            crate::fold::Kind::Tool(t) => format!("{} {}", t.title, t.raw_input).to_lowercase().contains(&needle),
            _ => false,
        };
        self.rows
            .iter()
            .enumerate()
            .filter(|(_, r)| match &r.row {
                Row::Item(n) => holds(*n),
                Row::Group(g) => g.all().iter().any(|n| holds(*n)),
                _ => false,
            })
            .map(|(n, _)| n)
            .collect()
    }

    fn seek(&mut self, by: isize, fresh: bool, cx: &mut Context<Self>) {
        let found = self.matches(cx);
        let Some((_, at)) = &mut self.finder else { return };
        *at = if found.is_empty() { 0 } else if fresh { found.len() - 1 } else { (*at as isize + by).rem_euclid(found.len() as isize) as usize };
        if let Some(row) = found.get(*at) {
            self.list.set_follow_mode(FollowMode::Normal);
            self.list.scroll_to(ListOffset { item_ix: *row, offset_in_item: px(-60.) - self.cover });
        }
        cx.notify();
    }

    fn finder_bar(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let c = colors(cx);
        let (input, at) = self.finder.as_ref()?;
        let count = self.matches(cx).len();
        let says = if input.read(cx).value().trim().is_empty() { String::new() } else if count == 0 { "None".into() } else { format!("{} of {count}", at + 1) };
        Some(
            ui::enter(
                "finder",
                180,
                row()
                    .absolute()
                    .mt(px(8.) + self.cover)
                    // Clear of the key for the panels, which a phone has elsewhere.
                    .right(px(if ui::narrow() { 16. } else { 52. }))
                    .w(px(320.))
                    .h(px(40.))
                    .pl(px(12.))
                    .pr(px(6.))
                    .gap(px(4.))
                    .rounded(px(12.))
                    .border_1()
                    .border_color(c.border)
                    .bg(c.popover)
                    .shadow(shadow_float(&c))
                    .occlude()
                    .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
                        if e.keystroke.key == "escape" {
                            cx.stop_propagation();
                            this.finder = None;
                            this.composer.update(cx, |c, cx| c.focus(window, cx));
                            cx.notify();
                        }
                    }))
                    .child(icon(i!("search"), 14., c.muted_fg))
                    .child(div().flex_1().child(ui::Input::new(input).appearance(false)))
                    .child(div().text_size(px(12.)).text_color(c.muted_fg).child(says))
                    .child(key("find-up", i!("chevron-up"), "Previous").dim(ui::Dim::Xs).on_click(cx.listener(|this, _, _, cx| this.seek(-1, false, cx))))
                    .child(key("find-down", i!("chevron-down"), "Next").dim(ui::Dim::Xs).on_click(cx.listener(|this, _, _, cx| this.seek(1, false, cx))))
                    .child(key("find-close", i!("x"), "Close").dim(ui::Dim::Xs).on_click(cx.listener(|this, _, window, cx| this.found(window, cx)))),
            )
            .into_any_element(),
        )
    }
}

impl Render for ThreadView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let cover = crate::panel::cover(cx.entity_id(), cx);
        if std::mem::replace(&mut self.cover, cover) != cover && !self.rows.is_empty() {
            // The first row is what stands clear of the strip.
            self.list.remeasure_items(0..1);
            let page = self.page.clone();
            cx.defer(move |cx| page.update(cx, |_, cx| cx.notify()));
        }
        let now = now_ms();
        self.moving.retain(|_, until| *until > now);
        if !self.moving.is_empty() {
            for (n, row) in self.rows.iter().enumerate().filter(|(_, row)| self.moving.contains_key(&row.id)) {
                let _ = row;
                self.list.remeasure_items(n..n + 1);
            }
            window.request_animation_frame();
        }
        if !prefs::get(cx).follow_stream && self.live.read(cx).data.turn_active && self.list.is_following_tail() {
            self.list.pause_following_tail();
        }
        self.go_home(window);
        self.turn_page(window);
        self.seek_turn(window, cx);
        self.chase(window);
        // Its row wears them while it is drawn, and lies further in than this.
        let walks = self.walk.keys.is_focused(window).then(|| self.walk.keys.clone().tab_stop(false));
        let live = self.live.read(cx);
        let blank = live.data.items.is_empty() && !live.data.turn_active;
        let draft = store(cx).read(cx).session(&self.id).is_some_and(|s| s.draft);
        if blank && draft {
            self.composer.read(cx).stands.set(false);
        }
        if blank && draft && ui::narrow() {
            // As the New tab page has it: where it will be once there is something over it.
            return col().size_full().justify_end().items_center().px(px(16.)).pb(px(12.)).child(div().relative().w_full().max_w(crate::theme::composer_width()).child(crate::motion::shared(("composer", &self.id), "welcome", self.composer.clone()).within(2.))).into_any_element();
        }
        if blank && draft {
            return col().size_full().justify_center().items_center().px(px(16.)).pb(px(48.)).gap(px(28.)).child(self.welcome(cx)).child(ui::enter_after("welcome-box", 6, 520, div().relative().w_full().max_w(crate::theme::composer_width()).child(crate::motion::shared(("composer", &self.id), "welcome", self.composer.clone()).within(2.)))).into_any_element();
        }
        let loading = blank && matches!(live.phase, Phase::Idle | Phase::Loading | Phase::Attaching);
        // Asked whether it is at its end, the list does not know until every row has been measured, and in
        // a long thread the ones above have not been. How much is left below it always knows.
        let away = !self.list.is_following_tail() && self.left() > 24.;
        let jump = crate::motion::follow("jump", if away { 1. } else { 0. }, crate::motion::MORPH, window, cx).max(0.);
        let foot = self.foot.get();
        let worn = {
            let (look, live) = (&prefs::get(cx).composer, &self.live.read(cx).data);
            let shows = (live.turn_active || live.can_pause && live.paused) && look.on_screen();
            shows.then(|| div().absolute().bottom_0().left_0().right_0().h(px(96.)).child(crate::composer::run::on_page(look, live.paused)))
        };
        // Its height is only known once it has been drawn. A box that grows does so from its foot up.
        let tall = self.composer.read(cx).tall.get();
        self.composer.read(cx).stands.set(tall > Pixels::ZERO);
        let boxed = if tall > Pixels::ZERO { self.composer.clone().kept(StyleRefinement::default().w_full().h(tall)).into_any_element() } else { self.composer.clone().into_any_element() };
        let finder = self.finder_bar(cx);
        let rail = if loading { None } else { self.turn_rail(window, cx) };
        let stuck = if loading { None } else { self.stuck(window, cx) };
        let (offer, aside) = (self.quote_offer(window, cx), self.aside_window(window, cx));
        let runs = self.run_docks(window, cx);
        col()
            .size_full()
            .relative()
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .when_some(walks, |d, keys| d.track_focus(&keys))
                    .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| this.walked(e, window, cx)))
                    .when(loading, |d| {
                        d.overflow_hidden().child(transcript::column(div().pt(px(32.) + self.cover).child(coming::talk("turn-coming", &c))))
                    })
                    .when(!loading, |d| {
                        // What is held at the top of the page goes down with it.
                        let page = div().relative().size_full().child(self.page.clone().kept(StyleRefinement::default().size_full())).children(stuck);
                        d.child(refresh::pulled("pull", page).under(self.cover).thread(self.live.clone()).long(self.list.clone()))
                    })
                    .capture_any_mouse_down(cx.listener(|this, e: &MouseDownEvent, _, cx| {
                        this.pressed = Some(e.position);
                        if this.quoted.take().is_some() {
                            cx.notify();
                        }
                    }))
                    .capture_any_mouse_up(cx.listener(|this, e: &MouseUpEvent, window, cx| {
                        if let Some(from) = this.pressed.take().filter(|_| e.button == MouseButton::Left) {
                            this.selected(from, e.position, window, cx);
                        }
                    })),
            )
            .child({
                // The conversation goes on under the box, out of focus, and comes out over it.
                let clear = c.background.opacity(0.);
                div().absolute().bottom_0().left_0().right_0().h(foot + px(44.)).child(ui::frost(30., f32::from(foot) / crate::theme::scale() + 44.).absolute().inset_0()).child(div().absolute().inset_0().bg(linear_gradient(180., linear_color_stop(clear, 0.15), linear_color_stop(c.background.opacity(if prefs::get(cx).blur { 0.6 } else { 0.96 }), 1.))))
            })
            .children(worn)
            // Over what is out of focus, and under the box it comes out from behind.
            .when(jump > 0.01, |d| {
                d.child(row().absolute().left_0().bottom(foot + px(24. * jump - 20.)).w_full().justify_center().opacity(jump.min(1.)).child(
                    key("to-end", i!("arrow-down"), "Jump to the latest").look(Look::Outline).dim(ui::Dim::Md).rounded_full().shadow(shadow_float(&c)).on_click(cx.listener(|this, e: &ClickEvent, window, cx| {
                        this.to_end(cx);
                        // It is gone once it is there, and the keys would be nowhere.
                        if matches!(e, ClickEvent::Keyboard(_)) {
                            this.composer.update(cx, |composer, cx| composer.focus(window, cx));
                        }
                    })),
                ))
            })
            .child(div().absolute().bottom_0().left_0().w_full().flex().justify_center().px(px(16.)).pb(px(12.)).pt(px(4.)).child({
                let (seen, list, tail) = (self.foot.clone(), self.list.clone(), self.rows.len());
                canvas(move |bounds, window, _| {
                    if (seen.get() - bounds.size.height).abs() > gpui_kit::px(0.5) {
                        seen.set(bounds.size.height);
                        if tail > 0 {
                            list.remeasure_items(tail - 1..tail);
                        }
                        window.request_animation_frame();
                    }
                }, |_, _, _, _| {}).absolute().inset_0()
            }).child(div().w_full().max_w(crate::theme::composer_width()).child(runs).child(crate::motion::shared(("composer", &self.id), "foot", boxed).within(2.))))
            .children(rail)
            .children(offer)
            .children(finder)
            .children(aside)
            .child({
                let place = self.place.clone();
                canvas(move |bounds, _, _| place.set(bounds), |_, _, _, _| {}).absolute().inset_0()
            })
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_page_goes_by_gently_and_never_past_its_end() {
        for far in [-700_f32, 420.] {
            let (mut left, mut frames) = (far, 0);
            while left.abs() > 0.5 {
                let step = page_step(left, 0.016, false);
                assert!(step.signum() == left.signum() && step.abs() <= left.abs() && step.abs() < far.abs() / 2.);
                (left, frames) = (left - step, frames + 1);
                assert!(frames < 60);
            }
        }
        // At once for a calm reader, but no further than what is measured.
        assert_eq!((page_step(-300., 0.016, true), page_step(900., 0.016, true)), (-300., 400.));
    }

    /// Whoever is writing goes on writing, here or on another page. A question has the keys only when they
    /// are free, and gives back only what it had.
    /// The sidebar, and the thread that was opened from it.
    struct Beside(FocusHandle, Entity<ThreadView>);
    impl Render for Beside {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            col().size_full().child(div().key_context("Sidebar").track_focus(&self.0).flex_shrink_0().w_full().h(gpui_kit::px(20.))).child(div().flex_1().min_h_0().child(self.1.clone()))
        }
    }

    #[gpui_kit::test]
    fn a_question_has_the_keys_after_a_press_beside_it_but_not_after_a_key(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| Beside(cx.focus_handle(), cx.new(|cx| ThreadView::new("beside".into(), window, cx))));
        let (side, thread) = view.read_with(cx, |v, _| (v.0.clone(), v.1.clone()));
        cx.run_until_parked();
        for (keyed, taken) in [(false, true), (true, false)] {
            let ask = |cx: &mut gpui_kit::VisualTestContext, id: Option<&str>| {
                let request = json!({"toolCall": {"title": "Run it"}, "options": [{"optionId": "once", "name": "Allow", "kind": "allow_once"}]});
                let ask = id.map(|id| crate::fold::Ask { request_id: id.into(), request, from: None });
                thread.update(cx, |thread, cx| {
                    thread.live.update(cx, |live, cx| {
                        live.data.permissions = ask.into_iter().collect();
                        cx.notify();
                    });
                });
                cx.run_until_parked();
            };
            ask(cx, None);
            cx.simulate_click(point(gpui_kit::px(5.), gpui_kit::px(5.)), Modifiers::default());
            if keyed {
                cx.simulate_keystrokes("down");
            }
            assert!(cx.update(|window, _| side.is_focused(window)));
            ask(cx, Some("a"));
            let card = thread.read_with(cx, |thread, cx| thread.asks[0].read(cx).focus.clone());
            assert_eq!(cx.update(|window, _| card.is_focused(window)), taken, "by a key: {keyed}");
        }
    }

    #[gpui_kit::test]
    fn a_question_takes_the_keys_from_nobody(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("asked".into(), window, cx));
        cx.run_until_parked();
        let waits = |cx: &mut gpui_kit::VisualTestContext, id: Option<&str>| {
            let ask = id.map(|id| crate::fold::Ask {
                request_id: id.into(),
                request: json!({"toolCall": {"title": "Run it"}, "options": [{"optionId": "once", "name": "Allow", "kind": "allow_once"}]}),
                from: None,
            });
            view.update(cx, |view, cx| {
                view.live.update(cx, |live, cx| {
                    live.data.permissions = ask.into_iter().collect();
                    cx.notify();
                });
            });
            cx.run_until_parked();
        };
        let has = |cx: &mut gpui_kit::VisualTestContext, keys: &FocusHandle| cx.update(|window, _| keys.is_focused(window));
        let own = view.read_with(cx, |view, cx| view.composer.read(cx).input.focus_handle(cx));

        // Its own message box, though nothing is written in it yet.
        assert!(has(cx, &own));
        waits(cx, Some("a"));
        assert!(has(cx, &own), "it took them from its message box");
        waits(cx, None);

        // Somebody else: the box of another tab, a shell, a menu.
        let other = cx.update(|_, cx| cx.focus_handle());
        cx.update(|window, cx| window.focus(&other, cx));
        waits(cx, Some("b"));
        assert!(has(cx, &other), "it took them from another page");
        waits(cx, None);
        assert!(has(cx, &other), "answered, it gave its message box what it never had");

        // Nobody.
        cx.update(|window, cx| window.blur(cx));
        waits(cx, Some("c"));
        let card = view.read_with(cx, |view, cx| view.asks[0].read(cx).focus.clone());
        assert!(has(cx, &card), "it left them lying");
        waits(cx, None);
        assert!(has(cx, &own), "it did not give them back");

        // Two at once: the one that has waited longest is answered first, and then the other.
        let two = |ids: &[&str]| {
            ids.iter()
                .map(|id| crate::fold::Ask {
                    request_id: id.to_string(),
                    request: json!({"toolCall": {"title": "Run it"}, "options": [{"optionId": "once", "name": "Allow", "kind": "allow_once"}]}),
                    from: None,
                })
                .collect::<Vec<_>>()
        };
        for ids in [&["d", "e"][..], &["e"][..]] {
            if ids.len() == 2 {
                cx.update(|window, cx| window.blur(cx));
            }
            view.update(cx, |view, cx| {
                view.live.update(cx, |live, cx| {
                    live.data.permissions = two(ids);
                    cx.notify();
                });
            });
            cx.run_until_parked();
            let first = view.read_with(cx, |view, cx| view.asks[0].read(cx).focus.clone());
            assert!(has(cx, &first), "the keys are not with the first of {ids:?}");
        }
    }
}
