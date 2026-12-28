//! The control room: every project with something going on, what each of its threads is at right now, and
//! what waits for an answer. It is looked at more than it is used, so nothing in it walks about, and colour
//! is kept for what wants somebody.

mod room;
mod side;
mod wall;
mod watch;

use crate::{
    coming,
    dock::{self, go},
    float::{Item, Menu, opens},
    flow::{Arrange, BAY_PAD, Flow, Hands, POST_W},
    i,
    inbox::Asks,
    live::LiveHandle,
    pages::{bar, unlisted},
    platform::now_ms,
    prefs::{self, Bays},
    route::Route,
    sidebar::thread_menu,
    store::{Activity, Connection, Listed, store},
    theme::{self, Colors, colors, px},
    tools,
    ui::{self, Dim, Input, Look, button, col, key, row},
    wire::Session,
};
use gpui_kit::{
    component::input::{InputEvent, InputState, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use room::{Room, Source, Tally};
use serde_json::Value;
use side::Panel;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
};
use wall::Wall;
use watch::{Reading, Watch};

/// How many threads are followed at once. Each is a connection to the server; the rest say only how they stand.
const FOLLOWED: usize = 10;
const FOLLOWED_NARROW: usize = 4;
/// How many beats go by before the wall is worked out again with nobody having done anything: "5m ago" has
/// become 6, and a failure is no longer news.
const STILL: u32 = 15;
/// How tall the card at the foot of a narrow page is, and the air round it.
const PEEK: f32 = 122.;
const PEEK_AIR: f32 = 10.;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Scope {
    Active,
    NeedsYou,
    All,
}

pub struct Graph {
    scope: Scope,
    flow: Entity<Flow>,
    wall: Rc<RefCell<Wall>>,
    watch: Watch,
    /// The project or the thread that was picked on the wall.
    picked: Option<Route>,
    /// Whether the panel is out, once somebody has said. Until then it is where there is room for both.
    side: Option<bool>,
    asks: Asks,
    /// How wide the page is, as it was last drawn: half a window is as narrow as a phone.
    width: Rc<Cell<f32>>,
    /// How many beats ago it was last drawn. One that nobody sees follows nobody.
    unseen: u8,
    beats: u32,
    /// What stands in the room is to be worked out again. It costs a look at every thread there is, so it is
    /// done when one of them has changed and never because something moves.
    stale: bool,
    tally: Tally,
    /// The bays on the wall, by their cards.
    bays: Vec<String>,
    /// The colours the cards were made in.
    worn: Option<[Hsla; 4]>,
    /// How many threads there were: another one may be somebody who was only drawn inside its parent.
    threads: usize,
    query: Entity<InputState>,
    /// A narrow page has the line to search in under its keys, once it is asked for.
    finding: bool,
    panel: Entity<Panel>,
    /// What is being written to the thread that was picked, and to those picked before it.
    words: Entity<TextareaState>,
    /// How far the panel is scrolled.
    along: ScrollHandle,
    drafts: HashMap<String, String>,
    sending: bool,
}

/// A press picks a card and brings out the panel. Two of them, or one with the platform's key held, go to
/// what it stands for.
fn hands(page: WeakEntity<Graph>) -> Hands {
    Hands {
        pick: Rc::new(move |id: &str, e: &ClickEvent, window: &mut Window, cx: &mut App| {
            let route = Route::parse(id);
            if stands(&route) && (e.click_count() > 1 || e.modifiers().secondary(cx)) {
                return go(route, e, window, cx);
            }
            let _ = page.update(cx, |page, cx| {
                // A narrow page says it at its foot, and keeps the wall.
                if !page.tight() {
                    page.side = Some(true);
                }
                cx.notify();
            });
        }),
        open: Rc::new(|id: &str, window: &mut Window, cx: &mut App| {
            let route = Route::parse(id);
            if stands(&route) {
                dock::navigate(route, false, window, cx);
            }
        }),
        fold: Rc::new(|id: &str, _: &mut Window, cx: &mut App| fold(id, cx)),
        offer: Rc::new(|id: &str, menu: Menu, _: &mut Window, cx: &mut App| match Route::parse(id) {
            Route::Thread(id) => match store(cx).read(cx).session(&id) {
                Some(t) => thread_menu(menu, t),
                None => menu,
            },
            route @ Route::Project(_) => opens(menu, route),
            _ => menu,
        }),
    }
}

/// Whether a card stands for a place of its own: not every bay is a project.
fn stands(route: &Route) -> bool {
    matches!(route, Route::Thread(_) | Route::Project(_))
}

/// Fold a bay, or open it again.
fn fold(id: &str, cx: &mut App) {
    prefs::update(cx, |p| match p.graph_folded.iter().position(|f| f == id) {
        Some(at) => {
            p.graph_folded.remove(at);
        }
        None => p.graph_folded.push(id.into()),
    });
}

/// How a thread is doing, in a word and its colour.
fn doing(a: Activity, c: &Colors) -> (&'static str, Hsla) {
    match a {
        Activity::Running => ("Working", c.tint),
        Activity::Background => ("Background", c.tint),
        Activity::Opening => ("Starting", c.tint),
        Activity::Waiting => ("Needs you", c.warning),
        Activity::Failed => ("Failed", c.destructive),
        Activity::Idle => ("At rest", c.muted_fg),
    }
}

impl Graph {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |this, _, cx| this.renew(cx)).detach();
        cx.observe_global::<prefs::Held>(|this, cx| {
            let sends = prefs::get(cx).enter_sends;
            this.words.update(cx, |w, cx| w.set_submit_on_enter(sends, cx));
            this.renew(cx);
        })
        .detach();
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Find a thread, project or agent"));
        cx.subscribe(&query, |this, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                this.renew(cx);
            }
        })
        .detach();
        let sends = prefs::get(cx).enter_sends;
        let words = cx.new(|cx| TextareaState::new(window, cx).auto_grow(1, 6).submit_on_enter(sends).placeholder("Message this thread"));
        cx.subscribe_in(&words, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { secondary, shift } if *secondary || (!shift && prefs::get(cx).enter_sends) => this.send(window, cx),
            _ => cx.notify(),
        })
        .detach();
        let flow = cx.new(|_| Flow::new(true, window));
        let panel = Panel::of(cx);
        cx.observe_in(&flow, window, |this, flow, window, cx| {
            // A card that is only inside a thread stands for that thread.
            let picked = flow.read(cx).picked().map(Route::parse).filter(stands);
            if this.picked != picked {
                // Where the panel lies over the wall, letting go of a card is the way back to it.
                if picked.is_none() && this.tight() {
                    this.side = Some(false);
                }
                let thread = |r: &Option<Route>| if let Some(Route::Thread(id)) = r { Some(id.clone()) } else { None };
                if let Some(id) = thread(&this.picked) {
                    this.drafts.insert(id, this.words.read(cx).value().to_string());
                }
                let words = thread(&picked).and_then(|id| this.drafts.remove(&id)).unwrap_or_default();
                this.words.update(cx, |w, cx| w.set_value(words, window, cx));
                this.picked = picked;
                this.follow(cx);
                this.seat(cx);
                this.renew(cx);
                cx.notify();
            }
        })
        .detach();
        cx.spawn(async move |this, cx| {
            while this.update(cx, Self::beat).is_ok() {
                crate::platform::sleep(1_000, cx).await;
            }
        })
        .detach();
        let mut this = Self {
            scope: Scope::Active,
            flow,
            wall: Default::default(),
            watch: Watch::default(),
            picked: None,
            side: None,
            asks: Asks::default(),
            width: Default::default(),
            unseen: 0,
            beats: 0,
            stale: false,
            tally: Tally::default(),
            bays: Vec::new(),
            worn: None,
            threads: 0,
            query,
            finding: false,
            panel,
            words,
            along: ScrollHandle::new(),
            drafts: HashMap::new(),
            sending: false,
        };
        this.furnish(cx);
        this
    }

    /// The room is another one now. However much changes at once, it is worked out once, and not at all
    /// while nobody sees it.
    fn renew(&mut self, cx: &mut Context<Self>) {
        if !std::mem::replace(&mut self.stale, true) && self.unseen < 3 {
            self.furnish_soon(cx);
        }
    }

    /// After what is going on now: the canvas may be the one that asked.
    fn furnish_soon(&self, cx: &mut Context<Self>) {
        let this = cx.weak_entity();
        cx.defer(move |cx| {
            let _ = this.update(cx, |this, cx| {
                if this.stale {
                    this.furnish(cx);
                }
            });
        });
    }

    fn furnish(&mut self, cx: &mut Context<Self>) {
        self.stale = false;
        let c = colors(cx);
        let threads = store(cx).read(cx).sessions.len();
        if std::mem::replace(&mut self.threads, threads) != threads {
            self.watch.forget();
        }
        let Room { nodes, edges, bays, tally } = self.room(&c, cx);
        self.tally = tally;
        self.bays = bays.iter().map(|b| b.id.clone()).collect();
        let (wall, hands) = (self.wall.clone(), hands(cx.entity().downgrade()));
        let arrange: Arrange = Rc::new(move |sizes: &[(f32, f32)], links: &[(usize, usize)], room: (f32, f32)| wall.borrow_mut().lay(&bays, sizes, links, room));
        self.flow.update(cx, |flow, cx| flow.show(nodes, edges, false, Some(arrange), Some(hands), cx));
        self.seat(cx);
        cx.notify();
    }

    /// The canvas is told how much of its foot the card of what was picked lies over.
    fn seat(&self, cx: &mut Context<Self>) {
        let foot = if self.tight() && self.picked.is_some() { (PEEK + PEEK_AIR) * theme::scale() } else { 0. };
        self.flow.update(cx, |flow, cx| flow.set_foot(foot, cx));
    }

    fn look_at(&mut self, scope: Scope, cx: &mut Context<Self>) {
        self.scope = scope;
        self.renew(cx);
        cx.notify();
    }

    /// Go to the next thread that waits or failed. An old failure is only on the wall of those.
    fn next_wanting(&mut self, cx: &mut Context<Self>) {
        if !self.flow.update(cx, |flow, cx| flow.next_wanting(cx)) {
            self.look_at(Scope::NeedsYou, cx);
        }
    }

    /// Say it to the thread that was picked, from here. One at work hears it after its turn.
    fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.words.read(cx).value().trim().to_string();
        let Some(Route::Thread(id)) = self.picked.clone() else { return };
        let Some(live) = self.watch.of(&id, cx).filter(|_| !text.is_empty() && !self.sending) else { return };
        self.sending = true;
        self.words.update(cx, |w, cx| w.set_value("", window, cx));
        let sent = live.update(cx, |live, cx| live.send(text.clone(), Vec::new(), false, 0, cx));
        cx.spawn_in(window, async move |this, cx| {
            let sent = sent.await;
            // Until now, or picking another one would hang up on it.
            drop::<LiveHandle>(live);
            let _ = this.update_in(cx, |this, window, cx| {
                this.sending = false;
                if let Err(error) = &sent {
                    store(cx).update(cx, |s, cx| s.failed("Couldn't send that", error, cx));
                    // The words go back to where they were written, before whatever was written since.
                    if this.picked == Some(Route::Thread(id.clone())) {
                        let since = this.words.read(cx).value().to_string();
                        let all = [text.as_str(), since.as_str()].into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join("\n");
                        this.words.update(cx, |w, cx| w.set_value(all, window, cx));
                    } else {
                        this.drafts.insert(id, text);
                    }
                }
                this.renew(cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn asks(&mut self) -> &mut Asks {
        &mut self.asks
    }

    /// Once a second: who is followed, and the clocks.
    fn beat(&mut self, cx: &mut Context<Self>) {
        self.follow(cx);
        // A frame may be late without the page being out of sight.
        let seen = self.unseen < 3;
        self.unseen = self.unseen.saturating_add(1);
        self.beats = self.beats.wrapping_add(1);
        if self.watch.listen() || self.beats.is_multiple_of(STILL) {
            self.renew(cx);
        }
        if seen {
            self.seat(cx);
            self.flow.update(cx, |flow, cx| flow.tick(cx));
        }
        cx.notify();
    }

    fn follow(&mut self, cx: &mut Context<Self>) {
        let (want, open) = if self.unseen < 3 {
            let shared = store(cx);
            let s = shared.read(cx);
            (self.wanted(cx), s.sessions.iter().filter(|t| s.open_thread(&t.id).is_some()).map(|t| t.id.clone()).collect())
        } else {
            Default::default()
        };
        self.watch.keep(want, open, cx);
    }

    /// Who is worth following: the one that was picked, then those at work, and among those the newest. By
    /// when they began, or the list would change with every word one of them says.
    fn wanted(&self, cx: &App) -> Vec<String> {
        let shared = store(cx);
        let s = shared.read(cx);
        let mut rows: Vec<(u8, std::cmp::Reverse<i64>, &str)> = Vec::new();
        for t in s.sessions.iter().filter(|t| !t.draft && t.deleted_at.is_none()) {
            let held = held(s, t);
            let rank = match s.activity(t, cx) {
                _ if matches!(&self.picked, Some(Route::Thread(id)) if *id == t.id) => 0,
                Activity::Running | Activity::Background | Activity::Opening if t.parent_session_id.is_none() => 1,
                Activity::Running | Activity::Background | Activity::Opening => 2,
                Activity::Waiting => 3,
                Activity::Failed if held => 3,
                Activity::Failed | Activity::Idle => continue,
            };
            rows.push((rank, std::cmp::Reverse(t.created_at), &t.id));
        }
        rows.sort();
        rows.truncate(if ui::narrow() { FOLLOWED_NARROW } else { FOLLOWED });
        rows.into_iter().map(|r| r.2.to_string()).collect()
    }

    /// What is known of a thread: what is read off it while it is followed, and what it asks, which is known
    /// of every one of them.
    fn reads(&self, t: &Session, asks: &[Value], c: &Colors, cx: &App) -> Reading {
        let shared = store(cx);
        let s = shared.read(cx);
        let board = self.watch.of(&t.id, cx).and_then(|_| crate::todos::on_board(t, cx)).map(|list| (list.done(), list.todos.len()));
        let mut r = self
            .watch
            .read(&t.id, cx, |d| {
                let mut r = watch::reading(d, &|id| s.session(id).is_some(), c);
                // The list on its card is asked for each time: it changes without the thread saying a word.
                r.plan = board.is_none().then(|| crate::todos::said(&d.items)).flatten().map(|list| (list.iter().filter(|t| t.done()).count(), list.len()));
                r
            })
            .unwrap_or_default();
        r.plan = board.or(r.plan);
        if let Some(ask) = asks.iter().find(|a| a["sessionId"] == *t.id) {
            r.now = Some((i!("circle-question-mark"), c.warning, crate::inbox::asked(ask)));
        }
        r
    }

    fn room(&self, c: &Colors, cx: &App) -> Room {
        let shared = store(cx);
        let s = shared.read(cx);
        let asks = self.asks.open(cx);
        let words: Vec<String> = self.query.read(cx).value().to_lowercase().split_whitespace().map(str::to_string).collect();
        let p = prefs::get(cx);
        Source {
            projects: &s.projects,
            sessions: &s.sessions,
            activity: &|t: &Session| s.activity(t, cx),
            held: &|t: &Session| held(s, t),
            reading: &|t: &Session| self.reads(t, &asks, c, cx),
            model: &|t: &Session| s.model_label(t),
            agent: &|t: &Session| s.agent(&t.agent_id).map_or_else(|| t.agent_id.clone(), |a| a.name.clone()),
            scope: self.scope,
            by: p.graph_bays,
            words: &words,
            folded: &p.graph_folded,
            picked: self.picked.as_ref(),
            now: now_ms(),
            c,
        }
        .furnish()
    }

    /// Whether there is no room for the panel beside the wall.
    fn tight(&self) -> bool {
        let wide = self.width.get() / theme::scale();
        ui::narrow() || (wide > 0. && wide < side::WIDE * 2.2)
    }

    /// How the wall is arranged: what a bay is, and all of them folded or open.
    fn arranged(menu: Menu, bays: &[String], cx: &App) -> Menu {
        const BY: [Bays; 3] = [Bays::Project, Bays::Agent, Bays::Model];
        let p = prefs::get(cx);
        let open: Vec<String> = bays.iter().filter(|id| !p.graph_folded.contains(id)).cloned().collect();
        let menu = menu.choice(Some(i!("layers")), "Bays", vec!["Project".into(), "Agent".into(), "Model".into()], BY.iter().position(|b| *b == p.graph_bays), move |n, _, cx| prefs::update(cx, |p| p.graph_bays = BY[n]));
        if !open.is_empty() {
            menu.item(Item::new("Fold all").glyph(i!("chevrons-down-up")).on_click(move |_, _, cx| prefs::update(cx, |p| p.graph_folded.extend(open.iter().cloned()))))
        } else if !bays.is_empty() {
            let bays = bays.to_vec();
            menu.item(Item::new("Unfold all").glyph(i!("chevrons-up-down")).on_click(move |_, _, cx| prefs::update(cx, |p| p.graph_folded.retain(|id| !bays.contains(id)))))
        } else {
            menu
        }
    }

    /// `side` is whether the panel is out, or nothing where there is none to bring out.
    fn controls(&self, side: Option<bool>, tight: bool, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> Div {
        const SCOPES: [Scope; 3] = [Scope::Active, Scope::NeedsYou, Scope::All];
        let n = self.tally;
        let counted = |word: &str, n: usize| if n > 0 { format!("{word} {n}") } else { word.to_string() };
        let labels = [counted("Active", n.active), counted("Needs you", n.needs), "All".to_string()];
        let on = SCOPES.iter().position(|s| *s == self.scope).unwrap_or(0);
        let this = cx.entity().downgrade();
        let dim = if tight { Dim::Md } else { Dim::Sm };
        let out = (!tight && n.out > 0).then(|| {
            row().gap(px(7.)).text_size(px(12.5)).text_color(c.muted_fg).child(ui::beat("agents-out", 6., c.tint)).child(format!("{} out", ui::plural(n.out, "subagent")))
        });
        let next = (!tight && n.needs > 0).then(|| {
            button("graph-next", "Next that needs you").look(Look::Ghost).glyph(i!("bell-ring")).tint(c.warning).on_click(cx.listener(|this, _, _, cx| this.next_wanting(cx)))
        });
        let looking = !self.query.read(cx).value().is_empty();
        let find = tight.then(|| {
            key("graph-find", if self.finding { i!("x") } else { i!("search") }, if self.finding { "Stop searching" } else { "Find a thread" }).dim(dim).when(looking, |b| b.tint(c.tint)).on_click(cx.listener(|this, _, window, cx| {
                this.finding = !this.finding;
                if this.finding {
                    this.query.update(cx, |q, cx| q.focus(window, cx));
                } else {
                    this.query.update(cx, |q, cx| q.set_value("", window, cx));
                    this.renew(cx);
                }
                cx.notify();
            }))
        });
        let more = {
            let (bays, page) = (self.bays.clone(), this.clone());
            key("graph-more", if tight { i!("ellipsis") } else { i!("layers") }, "How the wall is arranged").dim(dim).menu(move |menu, _, cx| {
                let page = page.clone();
                let menu = if tight && n.needs > 0 {
                    menu.item(Item::new("Next that needs you").glyph(i!("bell-ring")).on_click(move |_, _, cx| {
                        let _ = page.update(cx, |page, cx| {
                            page.side = None;
                            page.next_wanting(cx);
                        });
                    }))
                    .separator()
                } else {
                    menu
                };
                Self::arranged(menu, &bays, cx)
            })
        };
        let bar = bar(c)
            .child(ui::segmented("scope", labels, on, move |n, _, cx| {
                let _ = this.update(cx, |this, cx| this.look_at(SCOPES[n], cx));
            }))
            .when(!tight, |d| d.child(div().w(px(230.)).min_w_0().child(Input::new(&self.query).cleanable(true))))
            .child(div().flex_1())
            .children(out.map(|d| d.mr(px(6.))))
            .children(next)
            .children(find)
            .child(more)
            .children(side.map(|side| {
                let (glyph, says) = match (side, tight) {
                    (true, true) => (i!("network"), "Back to the graph"),
                    (true, false) => (i!("panel-right-close"), "Hide the panel"),
                    (false, _) => (i!("panel-right-open"), "Show what waits and what happened"),
                };
                key("graph-panel", glyph, says)
                    .dim(dim)
                    // Shut, it would keep what waits on somebody to itself.
                    .when(!side && n.needs > 0, |b| b.tint(c.warning))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.side = Some(!side);
                        cx.notify();
                    }))
            }));
        let query = self.query.clone();
        let line = ui::fold("graph-find-line", tight && self.finding, window, cx, move |_, _| div().w_full().px(px(12.)).py(px(8.)).child(Input::new(&query).cleanable(true)).into_any_element());
        col().w_full().flex_shrink_0().child(bar).children(line)
    }

    /// What was picked on a narrow page, over the foot of the wall: what it is, what it is on, and the ways on.
    fn peek(&self, c: &Colors, cx: &Context<Self>) -> Option<AnyElement> {
        let route = self.picked.clone()?;
        let shared = store(cx);
        let s = shared.read(cx);
        let (face, name, says, tone, asks) = match &route {
            Route::Thread(id) => {
                let t = s.session(id)?;
                let a = s.activity(t, cx);
                let (word, tone) = doing(a, c);
                let now = self.reads(t, &self.asks.open(cx), c, cx).now.filter(|_| a != Activity::Idle).map(|now| now.2);
                let says = match now {
                    // What it says of itself has the word in it.
                    Some(now) if a == Activity::Background => now,
                    Some(now) => format!("{word} \u{b7} {now}"),
                    None => word.to_string(),
                };
                (crate::config::Mark::Agent(t.agent_id.clone()).draw(24., cx), t.title.clone(), says, tone, a == Activity::Waiting)
            }
            Route::Project(id) => {
                let p = s.project(id)?;
                let said = p.description.as_deref().map(str::trim).filter(|d| !d.is_empty()).map_or_else(|| tools::short_path(&p.cwd, 40), str::to_string);
                (ui::project_face(id, 24., cx), p.name.clone(), said, c.muted_fg, false)
            }
            _ => return None,
        };
        Some(
            col()
                .id("graph-peek")
                .debug_selector(|| "graph-peek".into())
                .absolute()
                .left(px(PEEK_AIR))
                .right(px(PEEK_AIR))
                .bottom(px(PEEK_AIR))
                .h(px(PEEK))
                .p(px(12.))
                .rounded(px(18.))
                .bg(c.popover)
                .shadow(ui::shadow_float(c))
                .occlude()
                .child(
                    row()
                        .gap(px(10.))
                        .child(face)
                        .child(
                            col()
                                .flex_1()
                                .min_w_0()
                                .child(div().truncate().text_size(px(14.5)).line_height(px(21.)).font_weight(FontWeight::SEMIBOLD).child(name))
                                .child(div().truncate().text_size(px(12.5)).line_height(px(19.)).text_color(tone).child(says)),
                        )
                        .child(self.let_go_key(Dim::Md, cx)),
                )
                .child(div().flex_1())
                .child(
                    row()
                        .gap(px(8.))
                        .child(button("peek-open", "Open").look(if asks { Look::Secondary } else { Look::Primary }).dim(Dim::Md).h(px(42.)).rounded(px(21.)).flex_1().on_click(move |e, window, cx| go(route.clone(), e, window, cx)))
                        .child(button("peek-more", if asks { "Answer" } else { "Details" }).look(if asks { Look::Primary } else { Look::Secondary }).dim(Dim::Md).h(px(42.)).rounded(px(21.)).flex_1().on_click(cx.listener(|this, _, _, cx| {
                            this.side = Some(true);
                            cx.notify();
                        }))),
                )
                .into_any_element(),
        )
    }

    /// What stands where the wall would, and why it is empty.
    fn nothing(&self, all: usize, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let shared = store(cx);
        let s = shared.read(cx);
        let middle = |d: Div| col().size_full().justify_center().child(d).into_any_element();
        if let Connection::Offline(why) = &s.connection {
            return middle(ui::empty(i!("unplug"), "Not connected", format!("{why}. It is tried again on its own."), c));
        }
        if s.arriving() || s.listed == Listed::Coming {
            return shape(c).into_any_element();
        }
        if s.listed == Listed::Failed {
            return middle(col().child(unlisted(c)));
        }
        if !self.query.read(cx).value().trim().is_empty() {
            let clear = button("graph-clear", "Clear the search").look(Look::Outline).dim(Dim::Md).on_click(cx.listener(|this, _, window, cx| {
                this.query.update(cx, |q, cx| q.set_value("", window, cx));
                this.renew(cx);
            }));
            let wider = (self.scope != Scope::All).then(|| button("graph-wider", "Look in all threads").look(Look::Outline).dim(Dim::Md).on_click(cx.listener(|this, _, _, cx| this.look_at(Scope::All, cx))));
            return middle(col().child(ui::empty(i!("search"), "No thread by those words", "A title, a project, an agent and a model are looked through.", c).pb(px(16.))).child(row().justify_center().flex_wrap().gap(px(8.)).children(wider).child(clear)));
        }
        let (title, says) = match self.scope {
            Scope::Active => ("All quiet", "A thread stands here while it works or waits on you."),
            Scope::NeedsYou => ("Nothing needs you", "A thread that asks for an answer, or whose turn failed, stands here."),
            Scope::All => ("No threads yet", "Start one from a new tab."),
        };
        let more = (self.scope != Scope::All && all > 0).then(|| {
            row().justify_center().child(button("graph-all", format!("Show all {}", ui::plural(all, "thread"))).look(Look::Outline).dim(Dim::Md).on_click(cx.listener(|this, _, _, cx| this.look_at(Scope::All, cx))))
        });
        middle(col().child(ui::empty(i!("network"), title, says, c).pb(px(16.))).children(more))
    }
}

/// The wall before anybody is known to stand on it: bays with a thread or two in each.
fn shape(c: &Colors) -> Div {
    let bay = |n: usize, posts: usize| {
        let bar = |k: usize, w: f32, h: f32| ui::skeleton(("bay-coming", n * 16 + k), w, h, c);
        let post = |k: usize| col().w(px(POST_W)).p(px(12.)).gap(px(10.)).rounded(px(14.)).bg(c.card).child(bar(k, 110., 12.)).child(bar(k + 1, 220., 14.)).child(bar(k + 2, coming::WIDE, 20.));
        col()
            .flex_shrink_0()
            .p(px(BAY_PAD))
            .gap(px(14.))
            .rounded(px(18.))
            .bg(c.well)
            .child(row().gap(px(12.)).child(bar(0, 40., 40.)).child(col().gap(px(8.)).child(bar(1, 130., 14.)).child(bar(2, 180., 11.))))
            .children((0..posts).map(|p| post(3 + p * 3)))
    };
    div().flex().size_full().overflow_hidden().items_center().justify_center().gap(px(28.)).p(px(20.)).child(bay(0, 2)).when(!ui::narrow(), |d| d.child(bay(1, 1)))
}

/// Whether its turn is held at a failure: it is not over, and somebody can have it go on.
fn held(s: &crate::store::Store, t: &Session) -> bool {
    s.statuses.as_ref().and_then(|all| all.get(&t.id)).map_or(t.held, |live| live.held)
}

impl Render for Graph {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.unseen = 0;
        let c = colors(cx);
        let worn = [c.tint, c.card, c.warning, c.kind_read];
        if self.worn.replace(worn).is_some_and(|had| had != worn) {
            self.watch.forget();
            self.stale = true;
        }
        // It was out of sight when something changed.
        if self.stale {
            self.furnish_soon(cx);
        }
        let tight = self.tight();
        let empty = self.bays.is_empty();
        // With no server there is one thing to say, and the wall says it.
        let lost = empty && store(cx).read(cx).connection != Connection::Online;
        let side = !lost && self.side.unwrap_or(!tight);
        // Each stays as it was drawn while the other moves.
        let kept = || StyleRefinement::default().size_full();
        let wall = (!side || !tight).then(|| {
            let peek = if tight && !empty { self.peek(&c, cx) } else { None };
            div().relative().flex_1().min_w_0().h_full().child(if empty { self.nothing(self.tally.all, &c, cx) } else { self.flow.clone().kept(kept()).into_any_element() }).children(peek)
        });
        let panel = side.then(|| {
            div().h_full().map(|d| if tight { d.flex_1().min_w_0() } else { d.w(px(side::WIDE)).flex_shrink_0().border_l_1().border_color(c.border) }).child(self.panel.clone().kept(kept()))
        });
        let held = self.width.clone();
        let measure = canvas(
            move |bounds, window, _| {
                let wide = f32::from(bounds.size.width);
                if (held.get() - wide).abs() > 0.5 {
                    held.set(wide);
                    window.request_animation_frame();
                }
            },
            |_, _, _, _| {},
        );
        col()
            .relative()
            .size_full()
            .child(measure.absolute().inset_0())
            .child(self.controls((!lost).then_some(side), tight, &c, window, cx))
            .child(div().flex().flex_1().min_h_0().w_full().children(wall).children(panel))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::Project;
    use core::prelude::v1::test;

    /// The page over one project with a thread that works and one that rests.
    fn open(cx: &mut gpui_kit::TestAppContext) -> (Entity<Graph>, &mut gpui_kit::VisualTestContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            theme::apply(None, cx);
            let shared = crate::store::init(cx);
            shared.update(cx, |s, _| {
                s.connection = Connection::Online;
                s.projects = vec![Project { id: "p".into(), name: "Harness".into(), description: Some("Runs the agents.".into()), cwd: "/srv/harness".into(), ..Default::default() }];
                let row = |id: &str, works: bool| Session { id: id.into(), title: id.into(), project_id: "p".into(), created_at: 1, prompt_active: works, ..Default::default() };
                s.sessions = vec![row("works", true), row("rests", false)];
            });
        });
        let (page, cx) = cx.add_window_view(Graph::new);
        cx.simulate_resize(size(gpui_kit::px(1_400.), gpui_kit::px(900.)));
        settle(cx);
        (page, cx)
    }

    /// The page learns how wide it is from one frame and is drawn for it in the next.
    fn settle(cx: &mut gpui_kit::VisualTestContext) {
        for _ in 0..4 {
            cx.run_until_parked();
            cx.update(|window, cx| window.simulate_next_frame(cx));
        }
        cx.run_until_parked();
    }

    #[gpui_kit::test]
    fn a_thread_at_work_stands_in_the_bay_of_its_project(cx: &mut gpui_kit::TestAppContext) {
        let (page, cx) = open(cx);
        let bay = cx.debug_bounds("card /projects/p").expect("the bay is drawn");
        let card = cx.debug_bounds("card /t/works").expect("the thread is drawn");
        assert!(bay.contains(&card.origin) && bay.contains(&card.bottom_right()), "{card:?} in {bay:?}");
        assert!(cx.debug_bounds("card /t/rests").is_none(), "one that rests is not");
        page.update(cx, |page, cx| page.look_at(Scope::All, cx));
        settle(cx);
        assert!(cx.debug_bounds("card /t/rests").is_some());
    }

    #[gpui_kit::test]
    fn a_narrow_page_says_what_was_picked_at_its_foot_and_keeps_the_wall(cx: &mut gpui_kit::TestAppContext) {
        let (page, cx) = open(cx);
        cx.simulate_resize(size(gpui_kit::px(420.), gpui_kit::px(800.)));
        settle(cx);
        let card = cx.debug_bounds("card /t/works").expect("the thread is drawn");
        cx.simulate_click(card.center(), Modifiers::default());
        settle(cx);
        page.read_with(cx, |page, _| assert_eq!((page.tight(), page.side), (true, None)));
        let (card, peek) = (cx.debug_bounds("card /t/works").expect("the wall is still there"), cx.debug_bounds("graph-peek").expect("and says what was picked"));
        assert!(card.bottom() <= peek.top(), "{card:?} is not under {peek:?}");
        // More of it is the panel, in place of the wall.
        page.update(cx, |page, cx| {
            page.side = Some(true);
            cx.notify();
        });
        settle(cx);
        assert!(cx.debug_bounds("card /t/works").is_none());
        page.update(cx, |page, cx| page.flow.update(cx, |flow, cx| flow.let_go(cx)));
        settle(cx);
        page.read_with(cx, |page, _| assert_eq!((page.side, page.picked.clone()), (Some(false), None)));
    }

    #[gpui_kit::test]
    fn what_moves_on_the_wall_does_not_have_the_room_worked_out_again(cx: &mut gpui_kit::TestAppContext) {
        let (page, cx) = open(cx);
        // Something that was changed behind its back shows whether it looked.
        page.update(cx, |page, _| page.tally.all = 99);
        let card = cx.debug_bounds("card /t/works").expect("the thread is drawn");
        cx.simulate_mouse_move(card.center(), None, Modifiers::default());
        settle(cx);
        page.read_with(cx, |page, _| assert_eq!(page.tally.all, 99));
        // A change in the store is a reason to.
        cx.update(|_, cx| store(cx).update(cx, |_, cx| cx.notify()));
        settle(cx);
        page.read_with(cx, |page, _| assert_eq!(page.tally.all, 2));
    }

    #[gpui_kit::test]
    fn the_arrows_and_the_search_find_a_thread(cx: &mut gpui_kit::TestAppContext) {
        let (page, cx) = open(cx);
        page.update(cx, |page, cx| page.look_at(Scope::All, cx));
        settle(cx);
        let card = cx.debug_bounds("card /t/works").expect("the thread is drawn");
        cx.simulate_click(card.center(), Modifiers::default());
        settle(cx);
        cx.simulate_keystrokes("down");
        settle(cx);
        page.read_with(cx, |page, _| assert_eq!(page.picked, Some(Route::Thread("rests".into()))));
        page.update(cx, |page, cx| page.flow.update(cx, |flow, cx| flow.let_go(cx)));
        page.update_in(cx, |page, window, cx| page.query.update(cx, |q, cx| q.set_value("works", window, cx)));
        page.update(cx, |page, cx| page.renew(cx));
        settle(cx);
        assert!(cx.debug_bounds("card /t/works").is_some() && cx.debug_bounds("card /t/rests").is_none());
    }

    #[gpui_kit::test]
    fn a_press_picks_a_card_and_a_press_beside_it_lets_go(cx: &mut gpui_kit::TestAppContext) {
        let (page, cx) = open(cx);
        let card = cx.debug_bounds("card /t/works").expect("the thread is drawn");
        cx.simulate_click(card.center(), Modifiers::default());
        settle(cx);
        page.read_with(cx, |page, _| assert_eq!((page.picked.clone(), page.side), (Some(Route::Thread("works".into())), Some(true))));
        // The bay's own head is the project.
        let bay = cx.debug_bounds("card /projects/p").expect("the bay is drawn");
        cx.simulate_click(bay.origin + point(gpui_kit::px(20.), gpui_kit::px(20.)), Modifiers::default());
        settle(cx);
        page.read_with(cx, |page, _| assert_eq!(page.picked, Some(Route::Project("p".into()))));
        cx.simulate_click(bay.origin - point(gpui_kit::px(12.), gpui_kit::px(12.)), Modifiers::default());
        settle(cx);
        page.read_with(cx, |page, _| assert_eq!(page.picked, None));
    }
}
