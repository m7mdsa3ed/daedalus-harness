//! The New tab page: a draft's composer, what can be opened from it, and what was being worked on.
//! A phone's has the composer at its foot, where a thread has it, and over it what is near at hand.

use crate::theme::px;
use crate::{
    alive, coming,
    dock::{self, go},
    float::{self, Contextual}, i, keys,
    motion::{Glider, Ground},
    prefs,
    route::Route,
    signals::rows::{self, Row},
    store::{Activity, Connection, Listed, Store, store},
    theme::{Colors, colors},
    thread::ThreadView,
    thread_row::{self, Says},
    ui::{self, Dim, Glyph, Look, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

/// How many threads and projects are named before the rest is left to the lists that have them all.
const THREADS: usize = 6;
const PROJECTS: usize = 5;

pub struct Landing {
    draft: Option<(String, Entity<ThreadView>)>,
    /// What the pointer is on, and the highlight that follows it inside each of the four boxes.
    under: Option<SharedString>,
    over: [Glider; 4],
}

/// A thread as this page shows it.
struct Line {
    id: String,
    title: SharedString,
    project: String,
    at: i64,
    state: Activity,
    unread: bool,
}

/// What waits for the reader, then what is at work, then the rest: each the newest first.
fn order(lines: &mut [Line]) {
    lines.sort_by_key(|l| {
        let rank = match l.state {
            Activity::Waiting => 0,
            Activity::Running | Activity::Background | Activity::Opening => 1,
            // An old failure is not news, so it keeps its place in time.
            Activity::Failed | Activity::Idle => 2,
        };
        (rank, std::cmp::Reverse(l.at))
    });
}

/// The projects by when a thread of theirs last did something. One without any keeps its own order.
fn lately(projects: &[crate::wire::Project], lines: &[Line]) -> Vec<(String, SharedString)> {
    let mut rows: Vec<_> = projects.iter().map(|p| (lines.iter().filter(|l| l.project == p.id).map(|l| l.at).max().unwrap_or(0), p)).collect();
    rows.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
    rows.into_iter().map(|(_, p)| (p.id.clone(), p.name.clone().into())).collect()
}

fn lines(s: &Store, cx: &App) -> Vec<Line> {
    let shown = |t: &&crate::wire::Session| t.is_listed() && t.deleted_at.is_none() && t.closed_at.is_none() && t.hidden_at.is_none();
    s.sessions.iter().filter(shown).map(|t| Line { id: t.id.clone(), title: t.title.clone().into(), project: t.project_id.clone(), at: t.activity_at(), state: s.activity(t, cx), unread: s.unread(t, cx) }).collect()
}

/// Whether a draft's first message has been sent. Its row is a draft's until the server answers.
fn started(s: &Store, id: &str, cx: &App) -> bool {
    s.session(id).is_none_or(|s| !s.draft) || s.open_thread(id).is_some_and(|t| t.read(cx).data.turn_active)
}

impl Landing {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut this = Self { draft: None, under: None, over: Default::default() };
        this.mint(window, cx);
        cx.observe_in(&store(cx), window, |this, shared, window, cx| {
            this.mint(window, cx);
            // Its first message was taken, so this tab is that thread now.
            if let Some((id, thread)) = &this.draft
                && started(shared.read(cx), id, cx)
            {
                let (route, sent) = (Route::Thread(id.clone()), thread.read(cx).composer.read(cx).sending());
                this.draft = None;
                dock::begun(cx.entity_id(), route, sent, window, cx);
            }
            cx.notify();
        })
        .detach();
        this
    }

    /// The conversation it is about to start, whose message box this page has.
    pub(crate) fn thread(&self) -> Option<Entity<ThreadView>> {
        self.draft.as_ref().map(|(_, thread)| thread.clone())
    }

    fn mint(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let shared = store(cx);
        let ready = {
            let s = shared.read(cx);
            s.connection == Connection::Online && !s.projects.is_empty() && !s.profiles.is_empty()
        };
        if self.draft.is_none() && ready {
            // An unsent draft with nothing in it is the one to use again. One that is being sent has an
            // empty box too, and taking it would bring the reader back to its tab.
            let s = shared.read(cx);
            let spare = s.sessions.iter().find(|d| !started(s, &d.id, cx) && crate::platform::storage_get(&format!("daedalus.draft.{}", d.id)).is_none()).map(|d| d.id.clone());
            let id = spare.or_else(|| shared.update(cx, |s, cx| s.new_draft(None, cx)));
            self.draft = id.map(|id| (id.clone(), cx.new(|cx| ThreadView::new(id, window, cx))));
            // The caret is in the box from the start. On a phone that would bring up the keyboard, and
            // whether this is one is not known until the page has a width.
            if !ui::narrow() {
                cx.on_next_frame(window, |this, window, cx| {
                    if ui::narrow() || crate::platform::width(window) < 720. {
                        return;
                    }
                    let me = cx.entity_id();
                    let front = cx.try_global::<dock::Current>().and_then(|d| d.0.read(cx).front()).is_some_and(|v| v.entity_id() == me);
                    if let Some((_, thread)) = this.draft.as_ref().filter(|_| front && !float::busy()) {
                        let composer = thread.read(cx).composer.clone();
                        composer.update(cx, |c, cx| c.focus(window, cx));
                    }
                });
            }
        }
    }

    /// Something here that leads somewhere: a tile or a row, in the `n`th box. The keys come to it through its box.
    fn way(&self, n: usize, id: SharedString, name: impl Into<SharedString>, route: Route, cx: &mut Context<Self>) -> Stateful<Div> {
        let (own, middle) = (id.clone(), route.clone());
        div()
            .id(id.clone())
            .role(Role::Link)
            .aria_label(name.into())
            .relative()
            .flex()
            .items_center()
            .min_w_0()
            .rounded(px(10.))
            .cursor_pointer()
            .active(|s| s.opacity(0.75))
            .when(self.under.as_ref() == Some(&id), |d| d.child(self.over[n].mark(&id)))
            .on_hover(cx.listener(move |this, on: &bool, _, cx| {
                let next = if *on { Some(own.clone()) } else if this.under.as_ref() == Some(&own) { None } else { return };
                if this.under != next {
                    this.under = next;
                    cx.notify();
                }
            }))
            .on_click(move |e, window, cx| go(route.clone(), e, window, cx))
            .on_mouse_down(MouseButton::Middle, move |_, window, cx| dock::navigate(middle.clone(), true, window, cx))
    }

    /// Four places side by side in one box, under what they have in common.
    fn shelf(&self, n: usize, title: AnyElement, places: Vec<(Glyph, &'static str, Route, usize)>, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let c = colors(cx);
        let tiles: Vec<Row> = places
            .into_iter()
            .map(|(glyph, label, route, count)| {
                let id: SharedString = format!("open-{n}-{label}").into();
                let lit = self.under.as_ref() == Some(&id);
                let warm = crate::motion::follow((ElementId::from(id.clone()), "warm"), if lit { 1. } else { 0. }, crate::motion::QUICK, window, cx).clamp(0., 1.);
                let mark = alive::icon((ElementId::from(id.clone()), "mark"), glyph, 18., ui::blend(c.muted_fg, c.foreground, warm), lit, window, cx);
                let spoken = if count > 0 { format!("{label}, {count} need you") } else { label.to_string() };
                let (menu, to) = (route.clone(), route.clone());
                let tile = self
                    .way(n, id.clone(), spoken, route, cx)
                    .flex_col()
                    .justify_center()
                    .gap(px(7.))
                    .h(px(62.))
                    .child(mark)
                    .child(div().max_w_full().px(px(4.)).truncate().text_size(px(12.5)).line_height(px(16.)).text_color(ui::blend(c.foreground.opacity(0.8), c.foreground, warm)).child(label))
                    .when(count > 0, |d| d.child(row().absolute().top(px(6.)).left(relative(0.5)).ml(px(8.)).justify_center().h(px(16.)).min_w(px(16.)).px(px(4.)).rounded_full().bg(c.warning.opacity(0.18)).text_color(c.warning).text_size(px(11.)).font_weight(FontWeight::SEMIBOLD).child(count.to_string())))
                    .context(move |m, _, _| float::opens(m, menu.clone()));
                rows::row(id, tile).to(to)
            })
            .collect();
        self.group(title, 320., 1., &c).child(
            div().relative().rounded(px(14.)).bg(c.well).p(px(4.)).child(self.over[n].ground(Ground::new(c.hover, 10.))).child(rows::list(("landing-shelf", n), tiles, |tiles| div().relative().grid().grid_cols(4).gap(px(2.)).children(tiles)).across()),
        )
    }

    /// A part of the page under its name. It gives way to a line of its own before it is `least` wide.
    fn group(&self, title: AnyElement, least: f32, grow: f32, c: &Colors) -> Div {
        col().flex_grow(grow).flex_shrink_1().flex_basis(px(least)).min_w_0().gap(px(6.)).child(row().h(px(20.)).px(px(10.)).gap(px(7.)).min_w_0().text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(title))
    }

    fn thread_row(&self, line: Line, cx: &mut Context<Self>) -> Row {
        let c = colors(cx);
        let shared = store(cx);
        let s = shared.read(cx);
        let project = s.project(&line.project).map_or(String::new(), |p| p.name.clone());
        let session = s.session(&line.id).cloned();
        let running = matches!(line.state, Activity::Running | Activity::Opening);
        let (said, end) = match line.state {
            Activity::Waiting => ("needs you", ui::state("Needs you", c.warning).into_any_element()),
            Activity::Failed => ("failed", ui::state("Failed", c.destructive).into_any_element()),
            Activity::Running | Activity::Opening => ("running", row().w(px(30.)).justify_end().child(ui::beat(SharedString::from(format!("beat-{}", line.id)), 7., c.tint)).into_any_element()),
            Activity::Background => ("working in the background", row().w(px(30.)).justify_end().child(ui::behind(8., c.tint)).into_any_element()),
            Activity::Idle => (if line.unread { "unread" } else { "" }, div().w(px(30.)).text_right().text_size(px(12.)).text_color(c.muted_fg).child(ui::time::age(line.at)).into_any_element()),
        };
        let spoken = [line.title.as_ref(), &project, said].into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(", ");
        let title = if running {
            ui::shimmer(SharedString::from(format!("name-{}", line.id)), line.title.clone(), c.foreground).into_any_element()
        } else {
            div().truncate().when(line.unread, |d| d.font_weight(FontWeight::MEDIUM)).child(line.title.clone()).into_any_element()
        };
        let (id, to) = (line.id.clone(), Route::Thread(line.id));
        let el = self
            .way(2, format!("recent-{id}").into(), spoken, to.clone(), cx)
            .h(crate::theme::fit(34., 40.))
            .px(px(10.))
            .gap(px(10.))
            .text_size(px(14.))
            .child(ui::project_face(&line.project, 18., cx))
            .child(div().flex_1().min_w_0().child(title))
            .when(line.unread, |d| d.child(div().flex_shrink_0().size(px(6.)).rounded_full().bg(c.tint)))
            .child(div().flex_shrink_0().max_w(px(120.)).truncate().text_size(px(12.5)).text_color(c.muted_fg).child(project))
            .child(div().flex_shrink_0().child(end))
            .when_some(session, |d, session| d.context(move |m, _, _| crate::sidebar::thread_menu(m, &session)));
        rows::row(id, el).to(to)
    }

    /// The same on two lines, as a phone's page of tabs has it.
    fn tall_row(&self, line: Line, cx: &mut Context<Self>) -> Option<Row> {
        let c = colors(cx);
        let p = prefs::get(cx);
        let (look, ages) = (p.row_look.panel(), p.sidebar_ages);
        let shared = store(cx);
        let s = shared.read(cx);
        let session = s.session(&line.id)?.clone();
        let home = s.project(&line.project);
        let tone = thread_row::tone(s, &session, cx);
        let loud = thread_row::loud(tone, &c);
        let title: SharedString = if line.title.is_empty() { "Untitled thread".into() } else { line.title };
        let detail = thread_row::about(&session, home.map(|p| p.name.as_str()), look);
        let spoken = [&*title, tone.map_or("", thread_row::word), &*detail].into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(", ");
        let mark = ui::agent_mark(s.agent(&session.agent_id).map_or("", |a| a.icon.as_str()), 16., loud.unwrap_or(c.muted_fg));
        let says = Says {
            key: SharedString::from(format!("recent-says-{}", line.id)).into(),
            title,
            ink: c.foreground,
            strong: line.unread,
            struck: false,
            copy: 0,
            state: tone.map(|tone| (tone, thread_row::word(tone).into())),
            project: home.filter(|_| look.project).map(|p| p.id.clone()),
            detail,
            notes: Vec::new(),
        }
        .draw(&c, cx);
        let (id, to) = (line.id.clone(), Route::Thread(line.id));
        let el = self
            .way(2, format!("recent-{id}").into(), spoken, to.clone(), cx)
            .h(thread_row::tall())
            .px(px(8.))
            .gap(px(10.))
            .child(thread_row::tile(mark, loud, look, &c))
            .child(says)
            .when(ages, |d| d.child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(ui::time::age(line.at))))
            .context(move |m, _, _| crate::sidebar::thread_menu(m, &session));
        Some(rows::row(id, el).to(to))
    }

    fn project_row(&self, id: String, name: SharedString, cx: &mut Context<Self>) -> Row {
        let route = Route::Project(id.clone());
        let (menu, to) = (route.clone(), route.clone());
        let el = self
            .way(3, format!("project-{id}").into(), name.clone(), route, cx)
            .h(crate::theme::fit(34., 40.))
            .px(px(10.))
            .gap(px(10.))
            .text_size(px(14.))
            .child(ui::project_face(&id, 18., cx))
            .child(div().flex_1().min_w_0().truncate().child(name))
            .context(move |m, _, _| float::opens(m, menu.clone()));
        rows::row(id, el).to(to)
    }
}

/// The page's own shape while the server is still answering.
fn waiting(c: &Colors) -> Div {
    let bar = |id: &'static str, w: f32, h: f32| ui::skeleton(id, w, h, c);
    if ui::narrow() {
        let near = col().w_full().flex_1().min_h_0().overflow_hidden().justify_center().gap(px(24.)).child(bar("wait-title", 250., 26.)).child(bar("wait-open", 2_000., 96.)).child(col().children(coming::doubles("wait-recent", 4, thread_row::tall(), c)));
        return col().size_full().gap(px(12.)).child(near).child(div().flex_shrink_0().child(bar("wait-box", 2_000., 92.)));
    }
    col().w_full().max_w(crate::theme::composer_width()).my_auto().flex_shrink_0().gap(px(24.)).child(bar("wait-title", 280., 30.)).child(bar("wait-box", 2_000., 132.)).child(bar("wait-open", 2_000., 70.)).child(col().gap(px(12.)).child(bar("wait-1", 420., 18.)).child(bar("wait-2", 360., 18.)).child(bar("wait-3", 390., 18.)))
}

impl Render for Landing {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let shared = store(cx);
        let s = shared.read(cx);
        // The column is centred by its own margins: a page too tall for its panel starts at its top.
        let page = col().id("landing").size_full().overflow_y_scroll().items_center().px(px(16.)).map(|d| if ui::narrow() { d.pt(px(20.)).pb(px(12.)) } else { d.py(px(32.)) });
        let Some((id, thread)) = &self.draft else {
            if let Connection::Offline(why) = &s.connection {
                return page.child(div().my_auto().flex_shrink_0().child(ui::empty(i!("unplug"), "Not connected", format!("{why}. It is tried again on its own."), &c)));
            }
            if s.arriving() {
                return page.child(waiting(&c));
            }
            // First run, measured: what is missing is what is offered.
            let step = |n: &'static str, done: bool, title: &'static str, detail: &'static str, to: Route| {
                ui::setting(title, detail, &c, if done { icon(i!("circle-check"), 18., c.success).into_any_element() } else { button(n, "Set up").look(Look::Primary).on_click(move |e, window, cx| go(to.clone(), e, window, cx)).into_any_element() }).into_any_element()
            };
            return page.child(
                col().w_full().max_w(px(520.)).my_auto().flex_shrink_0().gap(px(20.)).child(icon(i!("daedalus"), 32., c.foreground)).child(div().text_size(px(24.)).font_weight(FontWeight::MEDIUM).child("Set up Daedalus")).child(ui::rows(&c, vec![
                    step("setup-project", !s.projects.is_empty(), "Add a project", "A folder on the server for agents to work in.", Route::Settings("projects".into())),
                    step("setup-profile", s.profiles.iter().any(|p| !p.is_virtual), "Add a profile", "Where models come from: a provider and its key.", Route::Settings("profiles".into())),
                ])),
            );
        };
        thread.read(cx).composer.read(cx).stands.set(false);
        let composer = crate::motion::shared(("composer", id), "welcome", thread.read(cx).composer.clone()).within(2.);
        // The box says which project it is aimed at, and what opens beside it opens there.
        let aim = s.session(id).map(|d| d.project_id.clone()).unwrap_or_default();
        let named = s.project(&aim).map_or_else(|| "Project".to_string(), |p| p.name.clone());
        let (signals, listed) = (s.has("signals"), s.listed);
        let mut threads = lines(s, cx);
        let needs = threads.iter().filter(|l| matches!(l.state, Activity::Waiting | Activity::Failed)).count();
        let mut projects = lately(&s.projects, &threads);
        let all = projects.len();
        projects.truncate(PROJECTS);
        order(&mut threads);
        threads.truncate(THREADS);

        let last = if crate::browser::available(cx) { (i!("globe"), "Browser", Route::Browser(aim.clone()), 0) } else { (i!("folder"), "Overview", Route::Project(aim.clone()), 0) };
        let here = vec![(i!("folder-tree"), "Files", Route::Files(aim.clone(), None), 0), (i!("git-compare"), "Changes", Route::Changes(aim.clone()), 0), (i!("square-terminal"), "Terminal", Route::Terminal(aim.clone()), 0), last];
        let mut work = vec![(i!("square-kanban"), "Tasks", Route::Board(None), 0), (i!("network"), "Graph", Route::Graph, 0), (i!("bell"), "Inbox", Route::Inbox, needs)];
        work.insert(1, if signals { (i!("radio-tower"), "Signals", Route::Signals(None), 0) } else { (i!("settings"), "Settings", Route::Settings("general".into()), 0) });
        let title = row().min_w_0().gap(px(7.)).child(ui::project_face(&aim, 14., cx)).child(div().min_w_0().truncate().child(named)).into_any_element();
        let here = self.shelf(0, title, here, window, cx);
        let work = self.shelf(1, "Workspace".into_any_element(), work, window, cx);

        let phone = ui::narrow();
        let threads: Vec<Row> = threads.into_iter().filter_map(|l| if phone { self.tall_row(l, cx) } else { Some(self.thread_row(l, cx)) }).collect();
        let projects: Vec<Row> = projects.into_iter().map(|(id, name)| self.project_row(id, name, cx)).collect();
        let box_of = |n: usize, lines: Vec<Row>| {
            let ground = self.over[n].ground(Ground::new(c.hover, 10.));
            rows::list(("landing-list", n), lines, move |lines| col().relative().child(ground).children(lines))
        };
        let more = (all > PROJECTS).then(|| button("all-projects", format!("All {all}")).look(Look::Ghost).dim(Dim::Xs).mr(px(-6.)).on_click(|e, window, cx| go(Route::Settings("projects".into()), e, window, cx)));
        let threads = if threads.is_empty() && listed == Listed::Coming {
            let bars = if phone { coming::doubles("recent-coming", 4, thread_row::tall(), &c) } else { coming::names("recent-coming", 4, crate::theme::fit(34., 40.), &c) };
            bars.into_iter().map(rows::still).collect()
        } else {
            threads
        };
        let recent = (!threads.is_empty()).then(|| self.group("Pick up a thread".into_any_element(), 380., 1_000., &c).child(box_of(2, threads)));
        let homes = self.group(row().w_full().child(div().flex_1().child("Projects")).children(more).into_any_element(), 200., 1., &c).child(box_of(3, projects));
        let pair = || div().relative().flex().flex_wrap().items_start().w_full().gap_x(px(16.)).gap_y(px(20.));

        if phone {
            // The sidebar has the workspace too, so here it only stands in for threads there are none of yet.
            let work = recent.is_none().then_some(work);
            let search = ui::key("search", i!("search"), "Search threads and commands").size(px(36.)).on_click(|_, window, cx| window.dispatch_action(Box::new(keys::TogglePalette), cx));
            let title = row().relative().w_full().gap(px(12.)).pl(px(10.)).child(div().flex_1().min_w_0().text_size(px(22.)).line_height(px(28.)).font_weight(FontWeight::SEMIBOLD).child("What are we working on?")).child(search);
            let near = col()
                .w_full()
                .max_w(crate::theme::composer_width())
                .my_auto()
                .flex_shrink_0()
                .gap(px(20.))
                .child(ui::enter_after("landing-title", 0, 520, title))
                .child(ui::enter_after("landing-open", 2, 520, pair().child(here).children(work)))
                .children(recent.map(|recent| ui::enter_after("landing-lists", 4, 520, pair().child(recent))));
            // What is over the box scrolls by itself, so the box stays in reach when the keyboard is up.
            return col()
                .id("landing")
                .size_full()
                .child(col().id("landing-near").w_full().flex_1().min_h_0().overflow_y_scroll().items_center().px(px(16.)).pt(px(12.)).pb(px(16.)).child(near))
                .child(row().w_full().flex_shrink_0().justify_center().px(px(16.)).pb(px(12.)).child(ui::enter_after("welcome-box", 0, 520, div().relative().w_full().max_w(crate::theme::composer_width()).child(composer))));
        }

        let search = ui::Button::new("search").look(Look::Ghost).glyph(i!("search")).tip("Search threads and commands").content(row().gap(px(6.)).child("Search").child(ui::kbd(ui::chord(&keys::spoken("palette", cx)), &c))).on_click(|_, window, cx| window.dispatch_action(Box::new(keys::TogglePalette), cx));
        page.child(
            col()
                .w_full()
                .max_w(crate::theme::composer_width())
                .my_auto()
                .flex_shrink_0()
                .child(ui::enter_after("landing-title", 0, 520, row().relative().w_full().gap(px(12.)).px(px(4.)).pb(px(16.)).child(
                    div().flex_1().min_w_0().text_size(px(28.)).line_height(px(36.)).font_weight(FontWeight::SEMIBOLD).child("What are we working on?"),
                ).child(search)))
                .child(ui::enter_after("welcome-box", 2, 520, div().relative().w_full().child(composer)))
                .child(ui::enter_after("landing-open", 5, 520, pair().mt(px(24.)).child(here).child(work)))
                .child(ui::enter_after("landing-lists", 8, 520, pair().mt(px(24.)).children(recent).child(homes))),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn line(id: &str, project: &str, at: i64, state: Activity) -> Line {
        Line { id: id.into(), title: "".into(), project: project.into(), at, state, unread: false }
    }

    #[test]
    fn what_needs_the_reader_comes_first() {
        let mut rows = [line("old", "a", 1, Activity::Idle), line("new", "a", 9, Activity::Idle), line("broke", "a", 5, Activity::Failed), line("runs", "a", 3, Activity::Running), line("behind", "a", 4, Activity::Background), line("asks", "a", 2, Activity::Waiting)];
        order(&mut rows);
        assert_eq!(rows.map(|l| l.id), ["asks", "behind", "runs", "new", "broke", "old"]);
    }

    #[test]
    fn projects_come_by_their_last_thread() {
        let project = |id: &str| crate::wire::Project { id: id.into(), ..Default::default() };
        let rows = lately(&[project("idle"), project("a"), project("rest"), project("b")], &[line("1", "a", 4, Activity::Idle), line("2", "b", 7, Activity::Idle), line("3", "a", 5, Activity::Idle)]);
        assert_eq!(rows.into_iter().map(|r| r.0).collect::<Vec<_>>(), ["b", "a", "idle", "rest"]);
    }
}
