//! A thread's page: its transcript, what it is waiting on, and the composer.

use crate::theme::px;
use crate::{
    asks::AskCard,
    composer::Composer,
    i,
    live::{LiveHandle, Phase, Recover},
    platform::now_ms,
    prefs,
    store::store,
    theme::{colors, mix},
    transcript::{self, Row, RowKey},
    ui::{self, Look, button, col, icon, key, row, shadow_float},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::json;
use std::collections::HashMap;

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
        list(state, move |n, window, cx| thread.update(cx, |thread, cx| thread.draw_row(n, window, cx))).size_full().into_any_element()
    }
}

pub struct ThreadView {
    page: Entity<Rows>,
    /// How tall the box is, with all that stands on it.
    pub foot: std::rc::Rc<std::cell::Cell<Pixels>>,
    /// How much of its top lies under the strip of tabs (`panel::cover`).
    pub cover: Pixels,
    /// On its way to the end, and where it had got to.
    homing: Option<(crate::motion::Clock, f32)>,
    pub id: String,
    pub live: LiveHandle,
    pub composer: Entity<Composer>,
    pub rows: Vec<RowKey>,
    pub open: HashMap<String, bool>,
    pub asks: Vec<Entity<AskCard>>,
    pub list: ListState,
    /// The rows that are changing height, and until when: they are measured each frame.
    moving: HashMap<String, i64>,
    /// What is drawn now is inside another step.
    pub inside: bool,
    /// How the step that is drawn next comes out of what holds it.
    pub among: crate::steps::Among,
    /// Whether the group that is drawn now is read from the right, and all its steps with it.
    pub side: Option<bool>,
    /// Groups that were being written a moment ago.
    pub live_until: HashMap<String, i64>,
    status_open: bool,
    /// Which of the agents the details list, and whether all of those.
    pub agents_shown: usize,
    pub agents_all: bool,
    /// The box that searches this thread, and the match it stands on.
    finder: Option<(Entity<gpui_kit::component::input::InputState>, usize)>,
    turn_since: Option<i64>,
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
    pub seeking: Option<(crate::motion::Clock, String, i64)>,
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
        let mut this = Self { page, id, live, composer, rows: Vec::new(), open: HashMap::new(), asks: Vec::new(), list, moving: HashMap::new(), inside: false, among: Default::default(), side: None, live_until: HashMap::new(), status_open: false, agents_shown: 0, agents_all: false, finder: None, turn_since: None, fresh: HashMap::new(), arrivals: Default::default(), shown: 0, kids: HashMap::new(), beat: None, place: Default::default(), pressed: None, question: None, quoted: None, aside: None, rail_: Default::default(), seeking: None, rung: None, homing: None, cover: Pixels::ZERO, foot: std::rc::Rc::new(std::cell::Cell::new(gpui_kit::px(110.))) };
        this.sync(window, cx);
        this
    }

    pub fn toggle(&mut self, id: &str, open: bool, cx: &mut Context<Self>) {
        self.open.insert(id.into(), open);
        self.moves(id, cx);
        // What was clicked stays under the pointer; the page follows again once it is at its end.
        self.list.pause_following_tail();
        cx.notify();
    }

    /// Bring a step into sight, open.
    pub fn jump(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(row) = self.row_of(id, cx) else { return };
        self.open.insert(id.into(), true);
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
    fn row_of(&self, id: &str, cx: &App) -> Option<usize> {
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
        self.asks = wanted
            .into_iter()
            .map(|(ask, permission)| {
                self.asks.iter().find(|card| card.read(cx).ask.request_id == ask.request_id).cloned().unwrap_or_else(|| {
                    let live = self.live.clone();
                    cx.new(|cx| AskCard::new(live, ask, permission, window, cx))
                })
            })
            .collect();
        // A question takes the keys, unless somebody is in the middle of a sentence.
        if self.asks.len() > had && self.composer.read(cx).is_empty(cx) {
            if let Some(card) = self.asks.last() {
                let focus = card.read(cx).focus.clone();
                window.focus(&focus, cx);
            }
        } else if self.asks.is_empty() && had > 0 {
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
        // Whole seconds, once there is one: a clock of milliseconds is only a blur.
        let spent = self.turn_since.map(|at| (now_ms() - at) / 1000).filter(|s| *s > 0).map(|s| if s < 60 { format!("{s}s") } else { ui::elapsed(s * 1000) });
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
        let time = spent.map(|s| crate::motion::rolling("status-time", &s, crate::steps::LINE, window, cx).into_any_element());
        let count = (steps > 0 && !still).then(|| div().child(ui::plural(steps, "step")).into_any_element());
        let figures: Vec<AnyElement> = time.into_iter().chain(count).collect();
        Some(
            col()
                .w_full()
                // A step's columns start inside its card's line.
                .px(px(1.))
                .child(
                    row()
                        .id("status")
                        .h(px(32.))
                        .px(px(crate::steps::PAD))
                        .gap(px(crate::steps::GAP))
                        .rounded(px(9.))
                        .when(folds, |d| d.cursor_pointer().hover(|s| s.bg(c.hover)).on_click(cx.listener(|this, _, _, cx| {
                            this.status_open = !this.status_open;
                            this.moving.insert("status".into(), now_ms() + 700);
                            cx.notify();
                        })))
                        .child(row().debug_selector(|| "status-mark".into()).justify_center().flex_shrink_0().size(px(crate::steps::MARK)).child(match glyph {
                            Some(glyph) => icon(glyph, 15., tone).into_any_element(),
                            None => ui::beat("status-beat", 8., c.tint).into_any_element(),
                        }))
                        .child(div().debug_selector(|| "status-title".into()).min_w_0().text_size(crate::steps::title_size()).line_height(px(crate::steps::LINE)).child(if still { div().truncate().text_color(c.muted_fg).child(text).into_any_element() } else { ui::shimmer("status-text", text, c.foreground).into_any_element() }))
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

fn rules(p: &prefs::Prefs) -> crate::groups::Rules {
    crate::groups::Rules {
        tools: p.group_tools,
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
fn working(d: &crate::fold::Thread) -> String {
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
        self.homing = Some((Default::default(), f32::NAN));
        cx.notify();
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
        }
        cx.notify();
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
                    .child(key("find-close", i!("x"), "Close").dim(ui::Dim::Xs).on_click(cx.listener(|this, _, _, cx| {
                        this.finder = None;
                        cx.notify();
                    }))),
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
        self.seek_turn(window);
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
        let left = f32::from(self.list.max_offset_for_scrollbar().y + self.list.scroll_px_offset_for_scrollbar().y);
        let away = !self.list.is_following_tail() && left > 24.;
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
        let (offer, aside) = (self.quote_offer(window, cx), self.aside_window(window, cx));
        col()
            .size_full()
            .relative()
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .when(loading, |d| {
                        d.child(transcript::column(col().pt(px(32.) + self.cover).gap(px(16.)).items_start().children([(0usize, 420.), (1, 560.), (2, 300.), (3, 500.)].map(|(n, w)| ui::skeleton(("line", n as usize), w, 16., &c)))))
                    })
                    .when(!loading, |d| d.child(self.page.clone().kept(StyleRefinement::default().size_full())))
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
                    key("to-end", i!("arrow-down"), "Jump to the latest").look(Look::Outline).dim(ui::Dim::Md).rounded_full().shadow(shadow_float(&c)).on_click(cx.listener(|this, _, _, cx| this.to_end(cx))),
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
            }).child(div().w_full().max_w(crate::theme::composer_width()).child(crate::motion::shared(("composer", &self.id), "foot", boxed).within(2.))))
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
