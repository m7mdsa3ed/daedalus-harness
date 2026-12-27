//! The panel beside the wall. With nothing picked it is about everything: what waits for an answer, and what
//! has happened lately. With a project or a thread picked it says what that is, and keeps to it.

use super::{Graph, Scope, doing, room::at_work, watch};
use crate::{
    chips::press,
    coming,
    composer::activity::{clock, errand},
    dock::{self, Side, go},
    float::{self, Contextual as _},
    fold::{Kind, Role as Voice, Thread},
    i,
    inbox::{self, Asks},
    pages::{failed, fetch, waiting},
    platform::now_ms,
    project::figure,
    route::Route,
    sidebar::{start_thread, thread_menu},
    store::{Activity, store},
    theme::{Colors, MONO, px},
    tools,
    transcript::kind_glyph,
    ui::{self, Dim, Glyph, Look, button, col, icon, key, row, time},
    wire::Session,
};
use gpui_kit::{component::input::Textarea, prelude::FluentBuilder as _, *};
use serde_json::Value;

/// How wide it is beside the wall.
pub(super) const WIDE: f32 = 348.;
/// How much of what happened is told, and how much of that one thread may take while all of them are.
const LINES: usize = 40;
const EACH: usize = 8;
/// How many failed turns are named before the rest is left to the wall.
const FAILED: usize = 3;

const PENDING: &str = "/api/pending";
const NOTICES: &str = "/api/notifications";

/// The panel as a view of its own, so that it is not drawn again while the wall moves. All it shows is the
/// page's, which says when that has changed.
pub(super) struct Panel(WeakEntity<Graph>);

impl Panel {
    pub(super) fn of(cx: &mut Context<Graph>) -> Entity<Self> {
        let page = cx.entity();
        cx.new(|cx| {
            cx.observe(&page, |_, _, cx| cx.notify()).detach();
            Self(page.downgrade())
        })
    }
}

impl Render for Panel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = crate::theme::colors(cx);
        self.0.update(cx, |page, cx| page.panel(&c, window, cx)).unwrap_or_else(|_| Empty.into_any_element())
    }
}

/// Something that happened, and the way to where it did.
struct Line {
    id: String,
    at: i64,
    glyph: Glyph,
    tone: Hsla,
    says: String,
    /// The thread it was in, or whatever else it came from, and the project of that.
    of: String,
    home: String,
    to: Option<Route>,
    going: bool,
}

/// The last things a thread did, the newest first.
fn steps(t: &Session, d: &Thread, most: usize, c: &Colors) -> Vec<Line> {
    let own = d.items.iter().rev().filter(|i| i.parent_id.is_none());
    own.filter_map(|i| {
        let (glyph, tone, says, going) = match &i.kind {
            Kind::Tool(tool) => {
                let kind = tools::kind(tool);
                (kind_glyph(kind), if tool.failed() { c.destructive } else { c.kind(kind) }, watch::told(tool), tool.active())
            }
            Kind::Subagent(s) => (i!("bot"), if s.state == "failed" { c.destructive } else { c.kind_harness }, format!("Sent out: {}", errand(s)), s.state == "running"),
            Kind::Text { role: Voice::User, text, .. } => (i!("message-square-text"), c.muted_fg, format!("Asked: {}", tools::clip(&tools::first_line(text), 160)), false),
            Kind::Error { title, .. } => (i!("circle-alert"), c.destructive, title.clone(), false),
            _ => return None,
        };
        let at = i.started_at.or(i.at).or(i.ended_at)?;
        Some(Line { id: format!("{}-{}", t.id, i.id), at, glyph, tone, says, of: t.title.clone(), home: t.project_id.clone(), to: Some(Route::Thread(t.id.clone())), going })
    })
    .take(most)
    .collect()
}

/// What the server wrote down, as the same kind of line.
fn noted(n: &Value, home: String, c: &Colors) -> Line {
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let (glyph, tone, what) = inbox::look(n, c);
    let (title, thread) = (text(&n["title"]), text(&n["threadTitle"]));
    // A thread's own notice is only named by what it is; whatever else has a name says that.
    let (says, of) = if title.is_empty() { (what.to_string(), thread) } else { (title, if thread.is_empty() { what.to_string() } else { thread }) };
    Line { id: format!("note-{}", text(&n["id"])), at: n["createdAt"].as_i64().unwrap_or(0), glyph, tone, says, of, home, to: inbox::route_of(n), going: false }
}

/// What happened, each thing under the name of where it did. Several in one place say that once.
fn feed(lines: Vec<Line>, alone: bool, along: &ScrollHandle, c: &Colors, cx: &App) -> press::Rows {
    let mut out: Vec<press::Entry> = Vec::new();
    let mut last = String::new();
    for l in lines {
        if !alone && !l.of.is_empty() && l.of != last {
            let face = if l.home.is_empty() { icon(i!("radio-tower"), 14., c.muted_fg).into_any_element() } else { ui::project_face(&l.home, 14., cx) };
            let first = out.is_empty();
            out.push(press::still(
                row()
                    .px(px(8.))
                    .pt(px(if first { 2. } else { 12. }))
                    .pb(px(2.))
                    .gap(px(9.))
                    .text_size(px(12.5))
                    .line_height(px(18.))
                    .text_color(c.muted_fg)
                    .child(face)
                    .child(div().min_w_0().truncate().child(l.of.clone())),
            ));
            last.clone_from(&l.of);
        }
        out.push(drawn(l, c));
    }
    press::rows("graph-feed", out).along(along)
}

/// A turn that failed, as one more thing that waits for somebody.
fn broke(t: &Session, c: &Colors) -> AnyElement {
    let why = t.last_turn_error.as_deref().map(tools::first_line).filter(|e| !e.is_empty()).unwrap_or_else(|| "The last turn failed".into());
    let open = Route::Thread(t.id.clone());
    row()
        .px(px(16.))
        .py(px(12.))
        .gap(px(12.))
        .child(icon(i!("circle-alert"), 18., c.destructive))
        .child(
            col()
                .flex_1()
                .min_w_0()
                .child(div().truncate().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(t.title.clone()))
                .child(div().truncate().text_size(px(12.5)).text_color(c.muted_fg).child(format!("{} \u{b7} {why}", time::age(t.activity_at())))),
        )
        .child(button(SharedString::from(format!("broke-{}", t.id)), "Open").look(Look::Outline).on_click(move |e, window, cx| go(open.clone(), e, window, cx)))
        .into_any_element()
}

fn drawn(l: Line, c: &Colors) -> press::Entry {
    let key: SharedString = l.id.clone().into();
    let spoken = format!("{}, {}", l.says, l.of);
    let says = if l.going { ui::shimmer(SharedString::from(format!("does-{}", l.id)), l.says, c.foreground).into_any_element() } else { div().truncate().child(l.says).into_any_element() };
    let over = c.hover;
    let line = row()
        .id(SharedString::from(format!("line-{}", l.id)))
        .role(Role::Link)
        .aria_label(spoken)
        .items_start()
        .px(px(8.))
        .py(px(4.))
        .gap(px(9.))
        .rounded(px(9.))
        .child(div().pt(px(2.)).child(icon(l.glyph, 14., l.tone)))
        .child(div().flex_1().min_w_0().text_size(px(13.)).line_height(px(18.)).child(says))
        .child(div().flex_shrink_0().text_size(px(12.)).line_height(px(18.)).text_color(c.muted_fg).child(time::age(l.at)));
    match l.to {
        Some(to) => {
            let menu = to.clone();
            press::row(key, line.cursor_pointer().hover(move |s| s.bg(over)).on_click(move |e, window, cx| go(to.clone(), e, window, cx)).context(move |m, _, _| float::opens(m, menu.clone())))
        }
        None => press::still(line),
    }
}

/// A part of the panel under its name.
fn part(title: &'static str, c: &Colors, body: impl IntoElement) -> Div {
    col().w_full().gap(px(6.)).child(div().px(px(8.)).text_size(px(12.5)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(title)).child(body)
}

/// A reading with its bar: what it is of, how much, and what that is in words.
fn gauge(id: &'static str, label: &'static str, says: String, part: f32, tone: Hsla, c: &Colors, window: &mut Window, cx: &mut App) -> Div {
    col()
        .w_full()
        .gap(px(6.))
        .child(row().w_full().gap(px(10.)).text_size(px(12.5)).line_height(px(18.)).child(div().flex_shrink_0().text_color(c.muted_fg).child(label)).child(div().flex_1().min_w_0().truncate().text_right().font_weight(FontWeight::MEDIUM).child(says)))
        .child(ui::meter(id, part, tone, c, window, cx))
}

impl Graph {
    /// Whether the panel keeps to this thread. With nothing picked it keeps to all of them.
    fn about(&self, t: &Session) -> bool {
        match &self.picked {
            Some(Route::Project(id)) => t.project_id == *id,
            Some(Route::Thread(id)) => t.id == *id || t.parent_session_id.as_ref() == Some(id),
            _ => true,
        }
    }

    /// What was done and what was written down, the newest first.
    fn log(&self, c: &Colors, cx: &App) -> Vec<Line> {
        let shared = store(cx);
        let s = shared.read(cx);
        let most = if matches!(self.picked, Some(Route::Thread(_))) { LINES } else { EACH };
        let mut lines: Vec<Line> = Vec::new();
        for id in self.watch.ids() {
            let Some(t) = s.session(id).filter(|t| self.about(t)) else { continue };
            if let Some(live) = self.watch.of(id, cx) {
                lines.extend(steps(t, &live.read(cx).data, most, c));
            }
        }
        let notes = fetch(NOTICES, cx);
        for n in notes.iter().flat_map(|v| v["items"].as_array().into_iter().flatten()) {
            let thread = n["sessionId"].as_str().and_then(|id| s.session(id));
            let kept = match (&self.picked, thread) {
                (None, _) => true,
                (Some(_), Some(t)) => self.about(t),
                (Some(Route::Project(id)), None) => n["ref"]["projectId"] == **id,
                (Some(_), None) => false,
            };
            if kept {
                let home = thread.map(|t| t.project_id.as_str()).or(n["ref"]["projectId"].as_str()).unwrap_or_default();
                lines.push(noted(n, home.to_string(), c));
            }
        }
        lines.sort_by_key(|l| std::cmp::Reverse(l.at));
        lines.truncate(LINES);
        lines
    }

    /// The threads whose turn failed, the last of them first.
    fn failed(&self, cx: &App) -> Vec<Session> {
        let shared = store(cx);
        let s = shared.read(cx);
        let here = |t: &&Session| !t.draft && t.deleted_at.is_none() && t.closed_at.is_none() && t.hidden_at.is_none() && self.about(t);
        let mut all: Vec<Session> = s.sessions.iter().filter(here).filter(|t| s.activity(t, cx) == Activity::Failed).cloned().collect();
        all.sort_by_key(|t| std::cmp::Reverse(t.activity_at()));
        all
    }

    pub(super) fn let_go_key(&self, dim: Dim, cx: &Context<Self>) -> ui::Button {
        key("let-go", i!("x"), "Back to everything").dim(dim).on_click(cx.listener(|this, _, _, cx| this.flow.update(cx, |flow, cx| flow.let_go(cx))))
    }

    /// A project: its logo and name, where it is, what it is for, and how its threads are doing.
    fn of_project(&self, id: &str, c: &Colors, cx: &mut Context<Self>) -> Option<AnyElement> {
        let shared = store(cx);
        let s = shared.read(cx);
        let p = s.project(id)?.clone();
        let own: Vec<(bool, Activity)> = s.sessions.iter().filter(|t| t.project_id == p.id && !t.draft && t.deleted_at.is_none()).map(|t| (t, s.activity(t, cx))).filter(|(t, a)| (t.closed_at.is_none() && t.hidden_at.is_none()) || at_work(*a)).map(|(t, a)| (t.parent_session_id.is_none(), a)).collect();
        let working = own.iter().filter(|(_, a)| matches!(a, Activity::Running | Activity::Background | Activity::Opening)).count();
        let needs = own.iter().filter(|(_, a)| matches!(a, Activity::Waiting | Activity::Failed)).count();
        let threads = own.iter().filter(|(top, _)| *top).count();
        let said = match p.description.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
            Some(said) => div().text_size(px(13.5)).line_height(px(20.)).text_color(c.foreground.opacity(0.85)).child(said.to_string()).into_any_element(),
            None => row().child(button("describe", "Add a description").look(Look::Ghost).dim(Dim::Xs).glyph(i!("pencil")).ml(px(-8.)).on_click(|e, window, cx| go(Route::Settings("projects".into()), e, window, cx))).into_any_element(),
        };
        let (start, open) = (p.id.clone(), p.id.clone());
        Some(
            col()
                .w_full()
                .gap(px(14.))
                .child(
                    row()
                        .items_start()
                        .gap(px(12.))
                        .child(ui::project_mark(&p.name, &p.logo_url, 40., cx))
                        .child(
                            col()
                                .flex_1()
                                .min_w_0()
                                .child(div().text_size(px(16.)).line_height(px(22.)).font_weight(FontWeight::SEMIBOLD).child(p.name.clone()))
                                .child(div().truncate().font_family(MONO).text_size(px(11.5)).line_height(px(18.)).text_color(c.muted_fg).child(tools::short_path(&p.cwd, 44))),
                        )
                        .child(self.let_go_key(if self.tight() { Dim::Md } else { Dim::Xs }, cx)),
                )
                .child(said)
                .child(div().grid().grid_cols(3).gap(px(6.)).child(figure("Working", Some(working.to_string()), c)).child(figure("Needs you", Some(needs.to_string()), c)).child(figure("Threads", Some(threads.to_string()), c)))
                .child(
                    row()
                        .gap(px(6.))
                        .child(button("picked-open", "Open project").look(Look::Primary).on_click(move |e, window, cx| go(Route::Project(open.clone()), e, window, cx)))
                        .child(button("picked-start", "New thread").look(Look::Outline).glyph(i!("plus")).on_click(move |_, window, cx| start_thread(Some(&start), window, cx))),
                )
                .into_any_element(),
        )
    }

    /// A thread: what it is at, how far it has come, and the keys to see to it.
    fn of_thread(&self, id: &str, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let shared = store(cx);
        let s = shared.read(cx);
        let t = s.session(id)?.clone();
        let state = s.activity(&t, cx);
        let model = [s.agent(&t.agent_id).map_or(t.agent_id.clone(), |a| a.name.clone()), s.model_label(&t), t.effort.clone()].into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
        let project = s.project(&t.project_id).map(|p| p.name.clone()).unwrap_or_default();
        let r = self.reads(&t, &self.asks.open(cx), c, cx);
        let live = self.watch.of(id, cx);
        let list = live.as_ref().and_then(|live| crate::todos::of(&t, &live.read(cx).data, cx));
        // One that another sent out answers to that one, and one that was put away has no box to write in either.
        let hears = live.is_some() && t.parent_session_id.is_none() && t.closed_at.is_none();
        let stops = live.filter(|live| {
            let live = live.read(cx);
            live.connected() && live.data.turn_active
        });
        let mark = crate::config::Mark::Agent(t.agent_id.clone()).draw(22., cx);
        let (word, tone) = doing(state, c);
        let says = match r.since.filter(|_| state == Activity::Running) {
            Some(at) => format!("{word} for {}", clock(now_ms() - at)),
            None => word.to_string(),
        };
        let now = r.now.filter(|_| state != Activity::Idle).map(|(glyph, hue, says)| {
            row().items_start().gap(px(9.)).px(px(11.)).py(px(8.)).rounded(px(11.)).bg(c.well).child(div().pt(px(3.)).child(icon(glyph, 14., hue))).child(div().flex_1().min_w_0().text_size(px(13.)).line_height(px(20.)).line_clamp(3).child(says))
        });
        let broke = t.last_turn_error.as_deref().filter(|e| state == Activity::Failed && !e.is_empty()).map(|e| ui::notice(i!("circle-alert"), c.destructive, "The last turn failed", tools::clip(e, 400), c));
        let plan = list.map(|list| {
            let at = list.current().map(|t| t.text.clone()).unwrap_or_default();
            let says = [format!("{} of {}", list.done(), list.todos.len()), at].into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
            gauge("picked-plan", "Plan", says, list.part(), list.tone(c), c, window, cx)
        });
        let full = r.full.or_else(|| t.context.as_ref().and_then(watch::fullness)).map(|part| {
            let tone = if part > 0.9 { c.destructive } else if part > 0.7 { c.warning } else { c.tint };
            gauge("picked-context", "Context", format!("{:.0}%", part * 100.), part, tone, c, window, cx)
        });
        let (open, beside, menu) = (Route::Thread(t.id.clone()), Route::Thread(t.id.clone()), t.clone());
        let write = hears.then(|| {
            // Work in the background is no turn to wait for.
            let says = if at_work(state) && state != Activity::Background { "Send after this turn" } else { "Send" };
            let empty = self.words.read(cx).value().trim().is_empty();
            row().w_full().items_end().gap(px(6.)).child(div().flex_1().min_w_0().child(Textarea::new(&self.words))).child(
                key("picked-send", i!("send-horizontal"), says).look(Look::Primary).dim(Dim::Md).busy(self.sending).disabled(empty).on_click(cx.listener(|this, _, window, cx| this.send(window, cx))),
            )
        });
        let stop = stops.map(|live| button("picked-stop", "Stop").look(Look::Danger).glyph(i!("square")).on_click(move |_, _, cx| live.update(cx, |live, cx| live.stop(false, cx)).detach()));
        Some(
            col()
                .w_full()
                .gap(px(14.))
                .child(
                    row()
                        .items_start()
                        .gap(px(10.))
                        .child(div().pt(px(1.)).child(mark))
                        .child(
                            col()
                                .flex_1()
                                .min_w_0()
                                .child(div().text_size(px(15.)).line_height(px(21.)).font_weight(FontWeight::SEMIBOLD).line_clamp(3).child(t.title.clone()))
                                .when(!project.is_empty(), |d| d.child(row().gap(px(6.)).text_size(px(12.5)).line_height(px(20.)).text_color(c.muted_fg).child(ui::project_face(&t.project_id, 14., cx)).child(div().min_w_0().truncate().child(project))))
                                .child(div().truncate().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(model)),
                        )
                        .child(self.let_go_key(if self.tight() { Dim::Md } else { Dim::Xs }, cx)),
                )
                .child(row().child(ui::state(says, tone)).child(div().flex_1()).child(div().text_size(px(12.)).text_color(c.muted_fg).child(time::age(t.activity_at()))))
                .children(now)
                .children(broke)
                .children(plan)
                .children(full)
                .child(
                    row()
                        .gap(px(6.))
                        .child(button("picked-open", "Open thread").look(Look::Primary).on_click(move |e, window, cx| go(open.clone(), e, window, cx)))
                        .when(!ui::narrow(), |d| d.child(key("picked-beside", i!("columns-2"), "Open to the right").on_click(move |_, window, cx| dock::beside(beside.clone(), Side::Right, window, cx))))
                        .child(key("picked-more", i!("ellipsis"), "Thread actions").menu(move |m, _, _| thread_menu(m, &menu)))
                        .child(div().flex_1())
                        .children(stop),
                )
                .children(write)
                .into_any_element(),
        )
    }

    fn panel(&self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let head = match self.picked.clone() {
            Some(Route::Project(id)) => self.of_project(&id, c, cx),
            Some(Route::Thread(id)) => self.of_thread(&id, c, window, cx),
            _ => None,
        };
        let shared = store(cx);
        let asks: Vec<Value> = {
            let s = shared.read(cx);
            let kept = |a: &Value| a["sessionId"].as_str().and_then(|id| s.session(id)).map_or(self.picked.is_none(), |t| self.about(t));
            self.asks.open(cx).into_iter().filter(kept).collect()
        };
        let alone = matches!(self.picked, Some(Route::Thread(_)));
        // One that was picked says over this that it failed.
        let broken = if alone { Vec::new() } else { self.failed(cx) };
        let left = broken.len().saturating_sub(FAILED);
        let rest = (left > 0).then(|| {
            row().px(px(8.)).py(px(4.)).child(button("failed-rest", format!("{left} more that failed")).look(Look::Ghost).dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| {
                this.side = None;
                this.look_at(Scope::NeedsYou, cx);
            }))).into_any_element()
        });
        let wants: Vec<AnyElement> = asks.iter().map(|a| Asks::row(a, Graph::asks, c, cx)).chain(broken.iter().take(FAILED).map(|t| broke(t, c))).chain(rest).collect();
        // Said, or a list that was never read would look like one with nothing in it.
        let unread = failed(PENDING, cx).map(|why| {
            col().w_full().gap(px(8.)).child(ui::notice(i!("circle-alert"), c.warning, "Couldn't read what waits on you", why, c)).child(row().px(px(8.)).child(button("ask-again", "Try again").look(Look::Outline).dim(Dim::Xs).on_click(|_, _, cx| store(cx).update(cx, |s, cx| s.invalidate(&[PENDING], cx)))))
        });
        let log = self.log(c, cx);
        let log = if !log.is_empty() {
            feed(log, alone, &self.along, c, cx).into_any_element()
        } else if fetch(NOTICES, cx).is_none() {
            waiting(NOTICES, col().mx(px(-8.)).children(coming::rows("line-coming", 8, px(28.), c)), c, cx)
        } else {
            div().px(px(8.)).text_size(px(13.)).line_height(px(19.)).text_color(c.muted_fg).child("Nothing yet. What threads do shows up here as they do it.").into_any_element()
        };
        div()
            .id("graph-side")
            .size_full()
            .overflow_y_scroll()
            .track_scroll(&self.along)
            .bg(c.background)
            .child(
                col()
                    .w_full()
                    .px(px(14.))
                    .pt(px(16.))
                    .pb(px(48.))
                    .gap(px(22.))
                    .children(head.map(|h| div().px(px(8.)).child(h)))
                    .children(unread)
                    .when(!wants.is_empty(), |d| d.child(part("Needs you", c, ui::rows(c, wants))))
                    .child(part("Activity", c, log)),
            )
            .into_any_element()
    }
}
