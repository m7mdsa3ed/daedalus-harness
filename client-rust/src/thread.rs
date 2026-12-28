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
    store::{Activity, store},
    theme::{colors, mix},
    transcript::{self, Row, RowKey},
    ui::{self, Look, button, col, icon, key, row, shadow_float},
    wheel,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::json;
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    rc::Rc,
};

/// The conversation, in a view of its own. What moves beside it, which is the light at the foot of the
/// page while a turn runs, leaves it as it was drawn.
///
/// Each of its rows is one too, and stays as it was drawn while words come into another (`written`).
/// Everything else the thread says may be about any of them, so all are measured and drawn again. A second
/// that went by is only about the rows that count time (`ThreadView::tick`).
struct Rows {
    thread: WeakEntity<ThreadView>,
    made: Rc<RefCell<HashMap<String, Entity<OneRow>>>>,
    /// How often it was drawn.
    draws: usize,
}

impl Rows {
    fn new(thread: Entity<ThreadView>, cx: &mut Context<Self>) -> Self {
        cx.observe(&thread, |this, thread, cx| match thread.update(cx, |thread, _| thread.ticked.take()) {
            Some(counting) => this.written(&counting, cx),
            None => this.all_again(cx),
        })
        .detach();
        Self { thread: thread.downgrade(), made: Default::default(), draws: 0 }
    }

    fn all_again(&mut self, cx: &mut Context<Self>) {
        self.made.borrow().values().for_each(|row| row.read(cx).size.set(None));
        cx.notify();
    }

    /// Something changed in these rows and in no other: words came into them, or time went by.
    fn written(&mut self, ids: &[String], cx: &mut Context<Self>) {
        let made = self.made.borrow();
        ids.iter().filter_map(|id| made.get(id)).for_each(|row| row.read(cx).size.set(None));
        cx.notify();
    }
}

/// One row of a conversation. It draws itself again for what is its own: a pointer over it, an answer that
/// fades in, a picture that came.
struct OneRow {
    thread: WeakEntity<ThreadView>,
    n: usize,
    /// The drawing of the rows it was last in.
    drawn: usize,
    /// How large it is, or nothing when it has to be measured. Only at a height that is known can it be kept.
    size: Rc<Cell<Option<Size<Pixels>>>>,
}

impl Render for OneRow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(thread) = self.thread.upgrade() else { return Empty.into_any_element() };
        let (n, size) = (self.n, self.size.clone());
        let row = thread.update(cx, |thread, cx| thread.draw_row(n, window, cx));
        let measured = canvas(move |bounds, window, _| {
            let was = size.replace(Some(bounds.size));
            // It has another height than the one it was given.
            if was.is_some_and(|was| (was.height - bounds.size.height).abs() > gpui_kit::px(0.5)) {
                size.set(None);
                window.request_animation_frame();
            }
        }, |_, _, _, _| {});
        div().relative().w_full().child(row).child(measured.absolute().inset_0()).into_any_element()
    }
}

impl Render for Rows {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(thread) = self.thread.upgrade() else { return Empty.into_any_element() };
        // What an element remembers goes when it is not drawn, so a row that was scrolled away loses nothing here.
        if self.made.borrow().len() > 200 {
            let last = self.draws;
            self.made.borrow_mut().retain(|_, row| row.read(cx).drawn == last);
        }
        self.draws += 1;
        let (state, made, draws) = (thread.read(cx).list.clone(), self.made.clone(), self.draws);
        let rows = list(state, move |n, window, cx| {
            let Some(id) = thread.read(cx).rows.get(n).map(|row| row.id.clone()) else { return Empty.into_any_element() };
            let row = made.borrow_mut().entry(id).or_insert_with(|| cx.new(|_| OneRow { thread: thread.downgrade(), n, drawn: 0, size: Default::default() })).clone();
            let (taken, size) = row.update(cx, |row, _| {
                // Two rows of one name cannot be one view.
                let taken = row.drawn == draws && row.n != n;
                if !taken {
                    (row.n, row.drawn) = (n, draws);
                }
                (taken, row.size.clone())
            });
            if taken {
                return thread.update(cx, |thread, cx| thread.draw_row(n, window, cx));
            }
            let wide = window.cached_view_bounds().map(|b| b.size.width);
            let fits = |s: &Size<Pixels>| wide.is_some_and(|wide| (s.width - wide).abs() < gpui_kit::px(0.5));
            match size.get().filter(fits).filter(|_| !window.draws_again(row.entity_id())) {
                Some(size) => row.kept(StyleRefinement::default().w_full().h(size.height)).into_any_element(),
                None => {
                    size.set(None);
                    row.into_any_element()
                }
            }
        });
        rows.size_full().into_any_element()
    }
}

/// How long a thread at rest is read again before that is said.
const LATE: i64 = 500;
/// The page before what is held is asked for with this many rows still over what is in sight.
const NEAR: usize = 3;
/// How many are asked for before the reader has moved: enough to fill any screen, and not all of a thread
/// whose steps are folded into a line each.
const UNASKED: u8 = 3;

/// What a row may show besides its own words, when it was last looked at: how much the thread was told that
/// was not words, its phase, and whether it was read.
type Heard = (u64, Phase, bool, [usize; 5], [bool; 4]);

/// Said while the whole page is on its way to another width, as the sidebar opens or closes: how much of
/// its width now it will have at the end.
#[derive(Default, PartialEq)]
pub struct PageResize(pub Option<f32>);

impl Global for PageResize {}

impl PageResize {
    /// An answer that is being written takes long to draw, so its words do not fade in meanwhile either.
    pub fn set(factor: Option<f32>, cx: &mut App) {
        // At the end each conversation is wrapped first, one in a frame.
        let wait = std::time::Duration::from_millis(if factor.is_some() { 2_000 } else { 120 });
        cx.set_global(gpui_kit::base::text::StreamFadesWait(cx.background_executor().now() + wait));
        cx.set_global(Self(factor));
    }
}

/// The width a conversation is wrapped at while the page's changes: the narrower of the two ends, with a
/// little to spare for the lines between panes, which do not shrink with them.
fn held_width(now: Pixels, factor: f32) -> Pixels {
    if factor >= 1. { now } else { (now * factor).floor() - gpui_kit::px(4.) }
}

/// The width a conversation keeps while the page's changes.
#[derive(Clone, Copy)]
struct Held {
    at: Pixels,
    /// What it is to be, once it is this one's turn to be wrapped.
    to: Pixels,
}

impl Held {
    /// `then` is how wide it was before the page last changed. It is that again when the page goes back, and
    /// then nothing is wrapped a second time at the end.
    fn new(at: Pixels, factor: f32, then: Option<Pixels>) -> Self {
        let near = held_width(at, factor);
        Self { at, to: then.filter(|then| factor < 1. && (*then - near).abs() < gpui_kit::px(8.)).unwrap_or(near) }
    }
}

/// Whether a conversation may be wrapped for another width in this frame. One is: several side by side would
/// take longer than a frame has.
fn wraps_now(window: &Window) -> bool {
    thread_local! {
        static LAST: Cell<Option<crate::instant::Instant>> = const { Cell::new(None) };
    }
    // A window that is gone never says that its frame is over.
    if LAST.get().is_some_and(|at| at.elapsed().as_millis() < 100) {
        return false;
    }
    LAST.set(Some(crate::instant::Instant::now()));
    window.on_next_frame(|_, _| LAST.set(None));
    true
}

pub struct ThreadView {
    /// What the conversation is wrapped at until the page has come to its width.
    held: Option<Held>,
    /// Words came while it did, which are shown once the page is there.
    late: bool,
    /// It is this one's turn to be wrapped (`wraps_now`): what waited has been let in for it.
    turn: bool,
    /// How wide it was when the page last began to change.
    stood: Option<Pixels>,
    /// What was written last, and how long it was when the rows were last told.
    words: Option<(String, usize)>,
    page: Entity<Rows>,
    heard: Option<Heard>,
    /// The rows a second that went by is about, until the conversation has heard of it.
    ticked: Option<Vec<String>>,
    /// Which rows were drawn, for a test to see that the others were not.
    #[cfg(test)]
    pub drawn: Vec<usize>,
    /// How tall the box is, with all that stands on it.
    pub foot: std::rc::Rc<std::cell::Cell<Pixels>>,
    /// How much of its top lies under the strip of tabs (`panel::cover`).
    pub cover: Pixels,
    /// Whether a phone's switcher of panels is out of the way, and how far the finger has gone one way.
    pub tucked: Rc<Cell<bool>>,
    travel: Rc<Cell<f32>>,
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
    /// Since when what came after the part on screen is being read.
    loading_since: Option<i64>,
    /// Where in the log the rows begin, how many more pages may be asked for unasked, and how many frames are
    /// still to be drawn to see whether one is needed.
    from: i64,
    unasked: u8,
    looks: u8,
    /// The turn that is being gone to and is not held yet.
    pub going_back: Option<crate::rail::Away>,
    /// How many rows held what is searched for when they were last counted.
    found: usize,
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
        cx.observe_in(&live, window, |this, _, window, cx| if this.can_wait(cx) { this.late = true } else { this.sync(window, cx) }).detach();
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
                    if live.data.turn_active || live.data.background || this.loading_since.is_some() || matches!(live.phase, Phase::Reconnecting { .. }) {
                        this.composer.update(cx, |_, cx| cx.notify());
                        this.tick(cx);
                    }
                });
                if ok.is_err() {
                    break;
                }
            }
        })
        .detach();
        // It may end with a step too small to draw this page again.
        cx.observe_global::<PageResize>(|this, cx| this.resized(cx)).detach();
        live.update(cx, |live, cx| live.open(cx));
        let list = ListState::new(0, ListAlignment::Top, px(600.));
        list.set_follow_mode(FollowMode::Tail);
        let this = cx.entity();
        let page = cx.new(|cx| Rows::new(this, cx));
        let mut this = Self { held: None, late: false, turn: false, stood: None, words: None, tucked: Default::default(), travel: Default::default(), page, heard: None, ticked: None, #[cfg(test)] drawn: Vec::new(), id, live, composer, rows: Vec::new(), open: HashMap::new(), asks: Vec::new(), asking: HashSet::new(), list, moving: HashMap::new(), inside: false, among: Default::default(), side: None, from_right: HashSet::new(), runs: HashMap::new(), live_until: HashMap::new(), status_open: false, agents_shown: 0, agents_all: false, finder: None, turn_since: None, loading_since: None, from: 0, unasked: UNASKED, looks: 0, going_back: None, found: 0, fresh: HashMap::new(), arrivals: Default::default(), shown: 0, kids: HashMap::new(), beat: None, place: Default::default(), pressed: None, question: None, quoted: None, aside: None, rail_: Default::default(), seeking: None, rung: None, homing: None, paging: None, walk: crate::steps::Walk::new(cx), cover: Pixels::ZERO, stuck_open: None, foot: std::rc::Rc::new(std::cell::Cell::new(gpui_kit::px(110.))) };
        this.sync(window, cx);
        this.answer_first(window, cx);
        this
    }

    /// A second went by. The page is drawn again, and of its rows only those that count time: a thread that
    /// is at work beside others must not draw its whole conversation for a clock.
    fn tick(&mut self, cx: &mut Context<Self>) {
        let items = &self.live.read(cx).data.items;
        let counts = |key: &&RowKey| {
            key.live
                || match &key.row {
                    Row::Status | Row::Asks | Row::Tail | Row::Flow(_) => true,
                    Row::Item(n) => self.at_work(items, *n),
                    Row::Group(group) => group.all().into_iter().any(|n| self.at_work(items, n)),
                    _ => false,
                }
        };
        self.ticked = Some(self.rows.iter().filter(counts).map(|key| key.id.clone()).collect());
        cx.notify();
    }

    /// Whether only words came, while the page is on its way to another width. That takes a moment, and a long
    /// answer takes most of a frame to be drawn again.
    fn can_wait(&self, cx: &App) -> bool {
        self.held.is_some() && self.heard.as_ref() == Some(&self.hears(self.shown, cx))
    }

    /// An item as it is to be drawn: words that wait are not in it, or a row that is drawn meanwhile would go on
    /// and on for them.
    pub fn shown_item(&self, n: usize, cx: &App) -> Option<crate::fold::Item> {
        let mut item = self.live.read(cx).data.items.get(n)?.clone();
        if let (true, Some((id, long)), crate::fold::Kind::Text { text, .. }) = (self.late, &self.words, &mut item.kind) && item.id == *id && text.is_char_boundary(*long) {
            text.truncate(*long);
        }
        Some(item)
    }

    /// What there is besides words, with this many items let in.
    fn hears(&self, shown: usize, cx: &App) -> Heard {
        let live = self.live.read(cx);
        let d = &live.data;
        (d.told, live.phase.clone(), live.loaded, [d.items.len(), shown, d.permissions.len() + d.elicitations.len(), d.queue.len(), d.shells.len()], [d.turn_active, d.paused, d.background, d.part.as_ref().is_some_and(|p| p.loading)])
    }

    /// The page begins or ends its way to another width. No row is about that, so none is drawn again for it.
    fn resized(&mut self, cx: &mut Context<Self>) {
        self.ticked.get_or_insert_default();
        cx.notify();
    }

    /// Whether an item, or one that is drawn under it, is still running.
    fn at_work(&self, items: &[crate::fold::Item], n: usize) -> bool {
        items.get(n).is_some_and(|item| {
            item.tool().is_some_and(|tool| tool.active())
                || matches!(&item.kind, crate::fold::Kind::Subagent(agent) if agent.state == "running")
                || self.kids.get(&item.id).is_some_and(|kids| kids.iter().any(|kid| self.at_work(items, *kid)))
        })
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
        let user_scrolled_up = prefs::get(cx).follow_stream && !self.list.is_following_tail() && self.left() > 24.;
        let visibility = if user_scrolled_up {
            crate::arrivals::ArrivalVisibility::ScrolledUp
        } else {
            crate::arrivals::ArrivalVisibility::InView
        };
        let (shown, wait) = self.arrivals.admit(&live.data.items, following, live.data.turn_active && !crate::motion::calm(), visibility, now);
        self.shown = shown;
        let items = &live.data.items[..shown];
        self.kids = transcript::kids(&live.data, items);
        let mut next = transcript::rows(&live.data, items, &rules(prefs::get(cx)));
        for row in &next {
            self.arrivals.gather(&row.row, &row.id, items, now);
        }
        let mark = |row: Row, id: &str, rev: u64| RowKey { row, id: id.into(), rev, live: false };
        let from = live.data.begins_at();
        if from > 0 {
            next.insert(0, mark(Row::Earlier, "earlier", 0));
        }
        let was = std::mem::replace(&mut self.from, from);
        // A page came in above what was here.
        let paged = from < was;
        if from != was {
            self.looks = 3;
        }
        next.push(mark(Row::Status, "status", 0));
        next.push(mark(Row::Asks, "asks", 0));
        next.push(mark(Row::Tail, "tail", 0));
        self.turn_since = live.data.turn_active.then(|| {
            live.data.items.iter().rev().find(|i| matches!(&i.kind, crate::fold::Kind::Text { role: crate::fold::Role::User, .. })).and_then(|i| i.at).unwrap_or_else(now_ms)
        });
        self.loading_since = (live.loaded && live.phase == Phase::Loading).then(|| self.loading_since.unwrap_or(now));
        let wanted: Vec<(crate::fold::Ask, bool)> =
            live.data.permissions.iter().map(|a| (a.clone(), true)).chain(live.data.elicitations.iter().map(|a| (a.clone(), false))).collect();
        let heard = self.hears(shown, cx);
        let quiet = self.heard.as_ref() == Some(&heard);
        self.heard = Some(heard);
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
        // What is being read stays where it is when a page comes in above it. Only the rows from the seam on
        // are where they were: what was borrowed has gone to its own place.
        let top = self.list.viewport_bounds().top();
        let stays = if paged && !self.list.is_following_tail() { (old - kept..old).find_map(|n| Some((n, self.list.bounds_for_item(n)?.top() - top))) } else { None };
        if same < old || same < new {
            self.list.splice(same..old - kept, new - kept - same);
        }
        if let Some((n, down)) = stays {
            self.list.scroll_to(ListOffset { item_ix: n + new - old, offset_in_item: -down });
        }
        for (n, row) in next.iter().enumerate().take(same) {
            if self.rows[n] != *row {
                self.list.remeasure_items(n..n + 1);
            }
        }
        self.list.remeasure_items(new - 3..new);
        // Only words came, and only into rows that were there.
        let stands = |(now, was): (&RowKey, &RowKey)| now.id == was.id && now.live == was.live && now.row == was.row;
        let written: Vec<String> = if quiet && new == old && next.iter().zip(&self.rows).all(stands) {
            next.iter().zip(&self.rows).filter(|(now, was)| now.rev != was.rev).map(|(now, _)| now.id.clone()).collect()
        } else {
            Vec::new()
        };
        // A conversation being read back is not news, and nor is more of it than fits a moment.
        self.fresh.retain(|_, at| now - *at < 1_000);
        if !user_scrolled_up && !paged && old > 3 && new > old && new - old <= 4 {
            let had: std::collections::HashSet<&str> = self.rows.iter().map(|r| r.id.as_str()).collect();
            let came: Vec<String> = next.iter().filter(|r| !had.contains(r.id.as_str())).map(|r| r.id.clone()).collect();
            self.fresh.extend(came.into_iter().map(|id| (id, now)));
        }
        self.rows = next;
        self.words = self.live.read(cx).data.items.iter().rev().find_map(|item| match &item.kind {
            crate::fold::Kind::Text { text, .. } => Some((item.id.clone(), text.len())),
            _ => None,
        });
        self.mend_walk(cx);
        if self.finding() {
            self.recount(paged, cx);
        }
        self.arrive_back(cx);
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
        if written.is_empty() { cx.notify() } else { self.page.update(cx, |page, cx| page.written(&written, cx)) }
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
        // What is on screen may be old, and looks like the end of the conversation. Said at once where work
        // goes on, and otherwise only when it takes a while: most answers are here before it could be read.
        let loading = !d.turn_active && !d.background && self.loading_since.is_some_and(|since| {
            let shared = store(cx).read(cx);
            let busy = shared.session(&self.id).is_some_and(|s| matches!(shared.activity(s, cx), Activity::Running | Activity::Background | Activity::Waiting));
            busy || now_ms() - since > LATE
        });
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
        } else if loading {
            (None, c.foreground, "Loading new messages...".into(), None)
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
        let count = (steps > 0 && !still && !loading).then(|| div().child(ui::plural(steps, "step")).into_any_element());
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

    /// Ask for the page before what is held as its first rows come near. A reader who has not moved is only
    /// given enough to fill the screen.
    fn reach_back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(part) = &self.live.read(cx).data.part else { return };
        if self.looks > 0 {
            // Whether they fill it is known once they have been laid out.
            self.looks -= 1;
            window.request_animation_frame();
        }
        if part.loading || part.error.is_some() || self.loading_since.is_some() || self.homing.is_some() {
            return;
        }
        let near = if self.list.is_following_tail() {
            let bare = self.unasked > 0 && self.list.bounds_for_item(0).is_some();
            self.unasked -= bare as u8;
            bare
        } else {
            self.list.logical_scroll_top().item_ix <= NEAR
        };
        if near {
            let live = self.live.clone();
            cx.defer(move |cx| live.update(cx, |live, cx| live.load_earlier(None, cx)));
        }
    }

    pub fn to_end(&mut self, cx: &mut Context<Self>) {
        (self.seeking, self.paging) = (None, None);
        self.homing = Some((Default::default(), f32::NAN));
        cx.notify();
    }

    /// Hears a finger scroll the conversation: on down it tucks the switcher away, and back up brings it out.
    fn tucks(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let (tucked, travel, view) = (self.tucked.clone(), self.travel.clone(), cx.entity_id());
        let (list, foot) = (self.list.clone(), self.foot.clone());
        canvas(|bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal), move |_, hitbox, window, _| {
            window.on_mouse_event(move |e: &ScrollEvent, phase, window, cx| {
                if phase != DispatchPhase::Capture || e.source != ScrollSource::Touch || !hitbox.should_handle_scroll(window) || e.position.y > hitbox.bottom() - foot.get() {
                    return;
                }
                let way = wheel::whole(e);
                let down = f32::from(way.y);
                // Sideways is a table or a block of code going by, and a page that fits has nowhere to go.
                if down.abs() <= f32::from(way.x).abs() || list.max_offset_for_scrollbar().y <= Pixels::ZERO {
                    return;
                }
                let gone = travelled(travel.get(), down);
                travel.set(gone);
                if gone.abs() >= TUCK && tucked.replace(gone < 0.) != (gone < 0.) {
                    cx.notify(view);
                }
            })
        })
        .absolute()
        .inset_0()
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
            // What is searched is the thread, and not only what is held of it.
            self.live.update(cx, |live, cx| live.load_earlier(Some(0), cx));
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

    /// The match that is stood on is another one by number once there are more above it. When there was none
    /// in what was held, the first page that has one is gone to.
    fn recount(&mut self, paged: bool, cx: &mut Context<Self>) {
        let now = self.matches(cx).len();
        let had = std::mem::replace(&mut self.found, now);
        if !paged || now <= had {
            return;
        }
        if had == 0 {
            return self.seek(0, true, cx);
        }
        if let Some((_, at)) = &mut self.finder {
            *at += now - had;
        }
    }

    fn seek(&mut self, by: isize, fresh: bool, cx: &mut Context<Self>) {
        let found = self.matches(cx);
        self.found = found.len();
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
        // More may still be found in what is on its way.
        let part = self.live.read(cx).data.part.as_ref();
        let more = if part.is_some() { "+" } else { "" };
        let says = match count {
            _ if input.read(cx).value().trim().is_empty() => String::new(),
            0 if part.is_some_and(|p| p.loading) => "Searching...".into(),
            0 => "None".into(),
            _ => format!("{} of {count}{more}", at + 1),
        };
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

/// How far a finger goes one way before it is meant.
const TUCK: f32 = 24.;

/// The way gone so far with this much more of it. Turning round starts over.
fn travelled(gone: f32, by: f32) -> f32 {
    if gone * by < 0. { by } else { (gone + by).clamp(-TUCK, TUCK) }
}

#[cfg(test)]
mod tuck_tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_turn_of_the_finger_starts_the_way_over() {
        assert_eq!(travelled(-10., -20.), -TUCK);
        assert_eq!(travelled(-TUCK, 3.), 3.);
        assert_eq!(travelled(3., 30.), TUCK);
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
            cx.defer(move |cx| page.update(cx, |page, cx| page.all_again(cx)));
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
        self.reach_back(window, cx);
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
        // All of the page is behind the conversation, and its foot is over what goes out of focus there.
        let (behind, worn) = {
            let (look, live) = (&prefs::get(cx).composer, &self.live.read(cx).data);
            let shows = (live.turn_active || live.can_pause && live.paused) && look.on_screen();
            let run = || div().absolute().left_0().right_0().bottom_0().child(crate::composer::run::on_page(look, live.paused));
            ((shows && look.fills()).then(|| run().top_0()), (shows && !look.fills()).then(|| run().h(px(96.))))
        };
        // Its height is only known once it has been drawn. A box that grows does so from its foot up.
        let tall = self.composer.read(cx).tall.get();
        self.composer.read(cx).stands.set(tall > Pixels::ZERO);
        let boxed = if tall > Pixels::ZERO { self.composer.clone().kept(StyleRefinement::default().w_full().h(tall)).into_any_element() } else { self.composer.clone().into_any_element() };
        // Every line is wrapped again for a new width, so while it moves the conversation keeps one, and is only
        // slid along.
        let wide = self.place.get().size.width;
        let factor = cx.try_global::<PageResize>().and_then(|r| r.0).filter(|_| wide > Pixels::ZERO);
        let held = self.held.or_else(|| factor.map(|factor| Held::new(wide, factor, self.stood.replace(wide))));
        let settled = held.is_none_or(|held| factor.is_some() && held.at == held.to);
        self.held = if settled {
            held
        } else if self.turn || wraps_now(window) {
            let words = factor.is_none() && self.late;
            if words {
                cx.on_next_frame(window, |this, window, cx| {
                    this.late = false;
                    this.turn = this.held.is_some() && wraps_now(window);
                    this.sync(window, cx);
                });
            }
            // The words that waited come first, or the answer would be drawn once for its width and once for them.
            let first = words && !std::mem::take(&mut self.turn);
            self.turn = false;
            match held {
                held if first => held,
                Some(held) if factor.is_some() => Some(Held { at: held.to, ..held }),
                _ => None,
            }
        } else {
            cx.on_next_frame(window, |this, _, cx| this.resized(cx));
            held
        };
        self.list.set_follow_glide(self.held.is_none() && !crate::motion::calm());
        let finder = self.finder_bar(cx);
        let rail = if loading { None } else { self.turn_rail(window, cx) };
        let stuck = if loading { None } else { self.stuck(window, cx) };
        let (offer, aside) = (self.quote_offer(window, cx), self.aside_window(window, cx));
        let runs = self.run_docks(window, cx);
        col()
            .size_full()
            .relative()
            .children(behind)
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .when_some(walks, |d, keys| d.track_focus(&keys))
                    .when(ui::narrow(), |d| d.child(self.tucks(cx)))
                    .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| this.walked(e, window, cx)))
                    .when(loading, |d| {
                        d.overflow_hidden().child(transcript::column(div().pt(px(32.) + self.cover).child(coming::talk("turn-coming", &c))))
                    })
                    .when(!loading, |d| {
                        // What is held at the top of the page goes down with it.
                        let rows = self.page.clone().kept(StyleRefinement::default().size_full()).slides(self.held.is_some());
                        let page = div().relative().size_full().child(div().h_full().mx_auto().map(|d| match self.held {
                            Some(held) => d.w(held.at),
                            None => d.w_full(),
                        }).child(rows)).children(stuck);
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
                let (p, clear) = (prefs::get(cx), c.background.opacity(0.));
                // The settings of a Line lie on the page itself: with no blur, it has to be gone before it is under them.
                let gone = if !p.blur && p.composer.layout() == prefs::Layout::Line { 0.35 } else { 1. };
                div().absolute().bottom_0().left_0().right_0().h(foot + px(44.)).child(ui::frost(30., f32::from(foot) / crate::theme::scale() + 44.).absolute().inset_0()).child(div().absolute().inset_0().bg(linear_gradient(180., linear_color_stop(clear, 0.15), linear_color_stop(c.background.opacity(if p.blur { 0.6 } else { 0.96 }), gone))))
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

    /// The reader who scrolls up is not moved by the page that comes in above.
    #[gpui_kit::test]
    fn what_is_read_stays_where_it_is_when_a_page_comes_in(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let said = |n: i64| json!({"ev": "turn_started", "seq": n, "turnId": format!("t{n}"), "text": format!("Message {n}"), "at": n});
        let (view, cx) = cx.add_window_view(|window, cx| {
            let shared = store(cx).downgrade();
            let live = cx.new(|_| crate::live::LiveThread::alone("paged".into(), shared));
            ThreadView::over("paged".into(), live, window, cx)
        });
        cx.simulate_resize(size(gpui_kit::px(900.), gpui_kit::px(600.)));
        let live = view.read_with(cx, |view, _| view.live.clone());
        live.update(cx, |live, cx| {
            live.data.begin(&json!({"from": 40, "window": {"head": []}}), 0);
            (40..80).for_each(|n| live.data.event(&said(n), n, true));
            // On its way already, so that nothing is asked of a server that is not there.
            live.data.part.as_mut().unwrap().loading = true;
            live.loaded = true;
            cx.notify();
        });
        cx.run_until_parked();
        // At its first rows, and further down.
        for from in [0, 5] {
            let page = |from: i64, to: i64| json!({"from": from, "head": [], "frames": [{"ev": "replay", "events": (from..to).map(said).collect::<Vec<_>>()}]});
            view.update(cx, |view, cx| {
                assert_eq!(view.rows[0].row, Row::Earlier);
                view.list.scroll_to(ListOffset { item_ix: from, offset_in_item: gpui_kit::px(10.) });
                cx.notify();
            });
            cx.run_until_parked();
            let (id, top) = view.read_with(cx, |view, _| (view.rows[from + 2].id.clone(), view.list.bounds_for_item(from + 2).expect("it is in sight").top()));
            live.update(cx, |live, cx| {
                let to = live.data.begins_at();
                live.data.join(&page(to - 20, to), 0);
                if let Some(part) = &mut live.data.part {
                    part.loading = true;
                }
                cx.notify();
            });
            cx.run_until_parked();
            let now = view.read_with(cx, |view, _| view.rows.iter().position(|r| r.id == id).and_then(|n| view.list.bounds_for_item(n)).expect("it is still in sight").top());
            assert!((now - top).abs() < gpui_kit::px(1.), "from row {from} it went from {top:?} to {now:?}");
        }
        // All of it is here, and nothing says that there is more.
        assert!(view.read_with(cx, |view, _| !view.rows.iter().any(|r| r.row == Row::Earlier)));
    }

    /// A clock that counts beside other threads must not cost a drawing of the whole conversation.
    #[gpui_kit::test]
    fn a_second_that_goes_by_draws_only_what_counts_it(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| {
            let shared = store(cx).downgrade();
            let live = cx.new(|_| crate::live::LiveThread::alone("ticking".into(), shared));
            ThreadView::over("ticking".into(), live, window, cx)
        });
        cx.simulate_resize(size(gpui_kit::px(900.), gpui_kit::px(600.)));
        view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                for n in 1..3 {
                    live.data.event(&json!({"ev": "turn_started", "turnId": format!("t{n}"), "text": format!("Message {n}"), "at": n}), n, true);
                }
                live.loaded = true;
                cx.notify();
            });
        });
        cx.run_until_parked();
        // A row is only kept from the second time it is drawn at its height.
        view.update(cx, |view, cx| view.tick(cx));
        cx.run_until_parked();
        view.update(cx, |view, cx| {
            view.drawn.clear();
            view.tick(cx);
        });
        cx.run_until_parked();
        view.read_with(cx, |view, _| {
            assert!(!view.drawn.contains(&0), "the first message was drawn again: {:?}", view.drawn);
            assert!(view.drawn.contains(&(view.rows.len() - 3)), "the status was not: {:?}", view.drawn);
        });
    }

    /// A pane that the sidebar makes narrower, in a window that stays as it is.
    struct Sliding(f32, Entity<ThreadView>);
    impl Render for Sliding {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div().w(gpui_kit::px(self.0)).h_full().child(self.1.clone())
        }
    }

    /// Text in a row says where it is for a selection, and asked for another frame whenever the row had moved.
    #[gpui_kit::test]
    fn a_row_that_moves_is_drawn_once_for_it(cx: &mut gpui_kit::TestAppContext) {
        struct Moved(f32, Rc<Cell<usize>>);
        struct Text(Rc<Cell<usize>>);
        impl Render for Text {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                self.0.set(self.0.get() + 1);
                gpui_kit::base::SelectableArea::new("text", div().child("Some words"))
            }
        }
        impl Render for Moved {
            fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
                let drawn = self.1.clone();
                let text = window.use_keyed_state("view", cx, |_, _| Text(drawn));
                div().size_full().relative().child(div().absolute().top(gpui_kit::px(self.0)).child(text))
            }
        }
        cx.update(gpui_kit::init);
        let drawn = Rc::new(Cell::new(0));
        let count = drawn.clone();
        let (view, cx) = cx.add_window_view(|_, _| Moved(0., count));
        let mut frame = |top: f32| {
            drawn.set(0);
            view.update(cx, |view, cx| {
                view.0 = top;
                cx.notify();
            });
            cx.run_until_parked();
            cx.update(|window, cx| window.simulate_next_frame(cx));
            cx.run_until_parked();
            drawn.get()
        };
        // It learns where its text is the first time.
        frame(0.);
        assert_eq!([frame(10.), frame(37.), frame(37.)], [1, 1, 1]);
    }

    /// A box in a cached view, which is slid from place to place.
    struct Slid {
        left: f32,
        slides: bool,
        boxed: Entity<Boxed>,
    }
    #[derive(Default)]
    struct Boxed {
        drawn: usize,
        pressed: usize,
    }
    impl Render for Boxed {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            self.drawn += 1;
            div().size_full().child(div().id("box").debug_selector(|| "box".into()).size(gpui_kit::px(20.)).bg(gpui_kit::black()).on_click(cx.listener(|this, _, _, _| this.pressed += 1)))
                .child(gpui_kit::canvas(|_, _, _| {}, |bounds, _, window, _| {
                    let mut corner = gpui_kit::PathBuilder::fill();
                    corner.move_to(bounds.origin);
                    corner.line_to(bounds.top_right());
                    corner.curve_to(bounds.bottom_left(), bounds.origin);
                    corner.close();
                    window.paint_path(corner.build().expect("it is a path"), gpui_kit::black());
                }).size(gpui_kit::px(8.5)))
        }
    }
    impl Render for Slid {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let px = gpui_kit::px;
            div().size_full().relative().child(div().absolute().left(px(self.left)).top(px(10.)).size(px(100.)).child(self.boxed.clone().kept(StyleRefinement::default().size_full()).slides(self.slides)))
        }
    }

    #[gpui_kit::test]
    fn what_is_slid_is_where_it_went_and_not_drawn_again(cx: &mut gpui_kit::TestAppContext) {
        let (view, cx) = cx.add_window_view(|_, cx| Slid { left: 0., slides: true, boxed: cx.new(|_| Boxed::default()) });
        let boxed = view.read_with(cx, |view, _| view.boxed.clone());
        let put = |cx: &mut gpui_kit::VisualTestContext, left: f32, slides: bool| {
            view.update(cx, |view, cx| {
                (view.left, view.slides) = (left, slides);
                cx.notify();
            });
            cx.run_until_parked();
            (cx.debug_bounds("box").expect("it is drawn").left(), boxed.read_with(cx, |boxed, _| boxed.drawn))
        };
        for left in [40., 90., 200.] {
            assert_eq!(put(cx, left, true), (gpui_kit::px(left), 1));
        }
        let corner = |cx: &mut gpui_kit::VisualTestContext| {
            let path = cx.update(|window, _| window.painted_paths()).pop().expect("its corner is painted");
            let (mut paints, mut curves, mut tiles) = (Vec::new(), Vec::new(), Vec::new());
            path.append_to(&mut paints, &mut curves, &mut tiles);
            (paints[0].bounds, curves, tiles)
        };
        let slid = corner(cx);
        // At rest it is drawn once for where it is, and then kept.
        assert_eq!(put(cx, 200., false), (gpui_kit::px(200.), 2));
        assert_eq!(slid, corner(cx));
        assert_eq!(put(cx, 200., false), (gpui_kit::px(200.), 2));
        assert_eq!(put(cx, 150., false), (gpui_kit::px(150.), 3));
        // What is pressed is where it is seen, while it is still on its way too.
        assert_eq!(put(cx, 200., true), (gpui_kit::px(200.), 3));
        cx.simulate_click(point(gpui_kit::px(210.), gpui_kit::px(20.)), Modifiers::default());
        cx.simulate_click(point(gpui_kit::px(10.), gpui_kit::px(20.)), Modifiers::default());
        assert_eq!(boxed.read_with(cx, |boxed, _| boxed.pressed), 1);
    }

    /// The sidebar moving must not wrap every conversation again in each of its frames.
    #[gpui_kit::test]
    fn a_page_on_its_way_to_another_width_is_wrapped_once(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (pane, cx) = cx.add_window_view(|window, cx| {
            let shared = store(cx).downgrade();
            let live = cx.new(|_| crate::live::LiveThread::alone("sliding".into(), shared));
            Sliding(900., cx.new(|cx| ThreadView::over("sliding".into(), live, window, cx)))
        });
        cx.simulate_resize(size(gpui_kit::px(900.), gpui_kit::px(600.)));
        let view = pane.read_with(cx, |pane, _| pane.1.clone());
        let narrow = |cx: &mut gpui_kit::VisualTestContext, wide: f32| {
            pane.update(cx, |pane, cx| {
                pane.0 = wide;
                cx.notify();
            });
            cx.run_until_parked();
        };
        view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                for n in 1..3 {
                    live.data.event(&json!({"ev": "turn_started", "turnId": format!("t{n}"), "text": format!("Message {n}"), "at": n}), n, true);
                }
                live.loaded = true;
                cx.notify();
            });
        });
        cx.run_until_parked();
        let wrapped = |cx: &mut gpui_kit::VisualTestContext| view.read_with(cx, |view, _| view.list.viewport_bounds().size.width);
        cx.update(|_, cx| PageResize::set(Some(0.8), cx));
        cx.run_until_parked();
        let held = view.read_with(cx, |view, _| view.held).expect("its width is held").at;
        assert_eq!(held, gpui_kit::px(716.));
        view.update(cx, |view, _| view.drawn.clear());
        for wide in [860., 830., 780.] {
            narrow(cx, wide);
            assert_eq!(wrapped(cx), held, "at {wide}");
        }
        // They stand somewhere else each time, and are not drawn again for that.
        view.read_with(cx, |view, _| assert_eq!(view.drawn, Vec::<usize>::new()));
        // Words wait until the page is there, and anything else is shown at once.
        let said = |cx: &mut gpui_kit::VisualTestContext, event: serde_json::Value| {
            view.update(cx, |view, cx| view.live.update(cx, |live, cx| {
                live.data.event(&event, 3, false);
                cx.notify();
            }));
            cx.run_until_parked();
            view.update(cx, |view, _| (view.late, std::mem::take(&mut view.drawn).is_empty()))
        };
        let words = |text: &str| json!({"ev": "update", "at": 3, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}});
        assert_eq!(said(cx, words("It ")), (false, false), "a new answer is not only words");
        assert_eq!(said(cx, words("is done.")), (true, true));
        // A row that is drawn meanwhile for something of its own does not go on with them.
        view.read_with(cx, |view, cx| {
            let last = view.live.read(cx).data.items.len() - 1;
            let Some(crate::fold::Kind::Text { text, .. }) = view.shown_item(last, cx).map(|item| item.kind) else { panic!("no answer") };
            assert_eq!(text, "It ");
        });
        crate::instant::pass(200);
        cx.update(|_, cx| PageResize::set(None, cx));
        cx.run_until_parked();
        cx.update(|window, cx| window.simulate_next_frame(cx));
        cx.run_until_parked();
        assert!(!view.read_with(cx, |view, _| view.late), "what came late is not shown");
        assert_eq!(wrapped(cx), gpui_kit::px(780.));
    }

    /// A conversation that is followed goes to a new line over a few frames.
    #[gpui_kit::test]
    fn a_followed_answer_glides_to_its_end(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| {
            let shared = store(cx).downgrade();
            let live = cx.new(|_| crate::live::LiveThread::alone("gliding".into(), shared));
            ThreadView::over("gliding".into(), live, window, cx)
        });
        cx.simulate_resize(size(gpui_kit::px(900.), gpui_kit::px(600.)));
        let said = |cx: &mut gpui_kit::VisualTestContext, event: serde_json::Value| {
            view.update(cx, |view, cx| {
                view.live.update(cx, |live, cx| {
                    live.data.event(&event, 1, true);
                    live.loaded = true;
                    cx.notify();
                })
            });
            cx.run_until_parked();
        };
        for n in 0..30 {
            said(cx, json!({"ev": "turn_started", "turnId": format!("t{n}"), "text": format!("Message {n}"), "at": n}));
        }
        // To be at its end and at rest, a frame at a time.
        let settle = |cx: &mut gpui_kit::VisualTestContext| {
            for _ in 0..60 {
                cx.executor().advance_clock(std::time::Duration::from_millis(16));
                view.update(cx, |view, cx| view.page.update(cx, |_, cx| cx.notify()));
                cx.run_until_parked();
            }
        };
        settle(cx);
        let at = |cx: &mut gpui_kit::VisualTestContext| view.read_with(cx, |view, _| view.scrolled());
        let before = at(cx);
        cx.executor().advance_clock(std::time::Duration::from_millis(16));
        said(cx, json!({"ev": "turn_started", "turnId": "long", "text": "one\ntwo\nthree\nfour", "at": 31}));
        let first = at(cx);
        settle(cx);
        let end = at(cx);
        assert!(end - before > gpui_kit::px(60.), "nothing was added: {before:?} {end:?}");
        assert!(first > before && end - first > gpui_kit::px(20.), "it was there at once: {before:?} {first:?} {end:?}");
    }

    /// What this device kept of a thread looks like all of it. That more is on its way is said at once where a
    /// turn runs, and of one at rest only when it takes a while.
    #[gpui_kit::test]
    fn an_old_conversation_says_that_more_is_coming(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| {
            let shared = store(cx);
            shared.update(cx, |s, _| s.sessions.push(crate::wire::Session { id: "old".into(), ..Default::default() }));
            let live = cx.new(|_| crate::live::LiveThread::alone("old".into(), shared.downgrade()));
            ThreadView::over("old".into(), live, window, cx)
        });
        for (phase, runs, waited, said) in [
            (Phase::Loading, false, 0, false),
            (Phase::Loading, false, LATE + 1_000, true),
            (Phase::Read, false, 0, false),
            (Phase::Loading, true, 0, true),
        ] {
            let status = crate::wire::LiveStatus { prompt_active: runs, ..Default::default() };
            cx.update(|_, cx| store(cx).update(cx, |s, _| s.statuses = Some([("old".to_string(), status)].into())));
            view.update(cx, |view, cx| {
                view.loading_since = (phase == Phase::Loading).then(|| now_ms() - waited);
                view.live.update(cx, |live, cx| {
                    if live.data.items.is_empty() {
                        live.data.push_user("Fix it", 1, Some("t".into()), false, Vec::new());
                    }
                    (live.loaded, live.phase) = (true, phase.clone());
                    cx.notify();
                });
            });
            cx.run_until_parked();
            assert_eq!(cx.debug_bounds("status-title").is_some(), said, "{phase:?}, runs: {runs}, after {waited} ms");
        }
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
