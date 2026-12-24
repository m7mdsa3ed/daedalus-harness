//! The thread list and the ways to every other place.

use crate::theme::px;
use crate::{
    alive,
    dock::{self, Side, go},
    float::{self, Contextual as _, From, Item, Menu},
    i,
    pages::{Tag, home_tag, tags_of},
    prefs::{self, Filter, GroupBy, Sort, Subs},
    route::Route,
    store::{Activity, Connection, store},
    theme::{Colors, SCRIPT, colors},
    ui::{self, Dim, Glyph, Look, badge, col, icon, key, row, time},
    wire::Session,
};
use crate::{motion::{Glider, Ground}, ui::Input};
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::json;
use std::{cell::RefCell, collections::HashMap, rc::Rc};

pub struct Sidebar {
    query: Entity<InputState>,
    searching: bool,
    list: ListState,
    entries: Vec<Entry>,
    /// What the list is made of has changed since it was made. A frame of scrolling has not.
    stale: bool,
    counts: Counts,
    /// The place that is open, and the one under the pointer. Both travel between every row there is.
    on: Glider,
    over: Glider,
    under: Option<SharedString>,
    /// The sections of the settings stand where the threads do.
    settings: bool,
    /// The section that was open when they were last drawn.
    section: Option<String>,
    /// Where the search box is, which the palette comes out of.
    search_at: Rc<std::cell::Cell<Bounds<Pixels>>>,
}

/// How many of the threads listed want something.
#[derive(Clone, Copy, Default)]
struct Counts {
    needs: usize,
    unread: usize,
    running: usize,
}

#[derive(Clone, PartialEq)]
enum Entry {
    Heading(String, Option<String>),
    /// A thread, how far in it stands, and whether what it started is folded away, if it started any.
    Thread(String, u8, Option<bool>),
    /// The steps of one workflow, as one line.
    Run { id: String, name: String, steps: Vec<String>, folded: bool },
    Blank(&'static str),
    More,
}

impl Sidebar {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Filter by title, project or agent"));
        cx.subscribe(&query, |this, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                this.changed(cx);
            }
        })
        .detach();
        cx.observe(&store(cx), |this, _, cx| this.changed(cx)).detach();
        cx.observe_global::<prefs::Held>(Self::changed).detach();
        // Ages move on their own.
        cx.spawn(async move |this, cx| {
            while this.update(cx, Self::changed).is_ok() {
                crate::platform::sleep(30_000, cx).await;
            }
        })
        .detach();
        Self { query, searching: false, list: ListState::new(0, ListAlignment::Top, px(200.)), entries: Vec::new(), stale: true, counts: Counts::default(), on: Glider::default(), over: Glider::default(), under: None, settings: false, section: None, search_at: Default::default() }
    }

    fn changed(&mut self, cx: &mut Context<Self>) {
        self.stale = true;
        cx.notify();
    }

    fn count(cx: &App) -> Counts {
        let shared = store(cx);
        let s = shared.read(cx);
        let mut counts = Counts::default();
        for t in s.sessions.iter().filter(|s| s.is_listed() && s.deleted_at.is_none() && s.closed_at.is_none()) {
            let activity = s.activity(t, cx);
            counts.needs += matches!(activity, Activity::Waiting | Activity::Failed) as usize;
            counts.running += matches!(activity, Activity::Running | Activity::Waiting) as usize;
            counts.unread += s.unread(t, cx) as usize;
        }
        counts
    }

    pub fn search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.searching = true;
        self.query.update(cx, |q, cx| q.focus(window, cx));
        cx.notify();
    }

    fn derive(&self, cx: &App) -> Vec<Entry> {
        let shared = store(cx);
        let store = shared.read(cx);
        let p = prefs::get(cx);
        let needle = self.query.read(cx).value().trim().to_lowercase();
        let project = |s: &Session| store.project(&s.project_id).map_or("Other".to_string(), |p| p.name.clone());
        let matches = |s: &Session| {
            let hay = format!("{} {} {} {}", s.title, project(s), s.agent_id, s.model).to_lowercase();
            needle.split_whitespace().all(|word| hay.contains(word))
        };
        let keep = |s: &&Session| {
            if !s.is_listed() || !matches(s) {
                return false;
            }
            if !p.space.is_empty() && store.project(&s.project_id).is_some_and(|x| !x.space_ids.contains(&p.space)) {
                return false;
            }
            if !p.sidebar_tag.is_empty() && !s.tag_ids.contains(&p.sidebar_tag) {
                return false;
            }
            let live = s.deleted_at.is_none() && s.hidden_at.is_none() && s.closed_at.is_none();
            match p.sidebar_filter {
                Filter::Trash => s.deleted_at.is_some(),
                Filter::Closed => s.deleted_at.is_none() && s.closed_at.is_some(),
                Filter::Hidden => s.deleted_at.is_none() && s.hidden_at.is_some(),
                Filter::All => live,
                Filter::Unread => live && store.unread(s, cx),
                Filter::Running => live && store.activity(s, cx) == Activity::Running,
                Filter::Waiting => live && matches!(store.activity(s, cx), Activity::Waiting | Activity::Failed),
            }
        };
        let mut rows: Vec<&Session> = store.sessions.iter().filter(keep).collect();
        match p.sidebar_sort {
            Sort::Recent => rows.sort_by_key(|s| std::cmp::Reverse(s.activity_at())),
            Sort::Created => rows.sort_by_key(|s| std::cmp::Reverse(s.created_at)),
            Sort::Title => rows.sort_by_key(|s| s.title.to_lowercase()),
        }
        // What each thread started, oldest first: a list of work in the order it was handed out.
        let mut kids: HashMap<&str, Vec<&Session>> = HashMap::new();
        if p.sidebar_subs != Subs::Hidden && p.sidebar_filter != Filter::Trash {
            for s in store.sessions.iter().filter(|s| !s.draft && s.deleted_at.is_none()) {
                let Some(parent) = &s.parent_session_id else { continue };
                if p.sidebar_subs == Subs::All || matches!(store.activity(s, cx), Activity::Running | Activity::Opening | Activity::Waiting | Activity::Failed) {
                    kids.entry(parent).or_default().push(s);
                }
            }
            for own in kids.values_mut() {
                own.sort_by_key(|s| s.created_at);
            }
        }
        let family = |s: &Session, out: &mut Vec<Entry>| {
            let Some(own) = kids.get(s.id.as_str()) else { return out.push(Entry::Thread(s.id.clone(), 0, None)) };
            let folded = p.folds.get(&format!("thread:{}", s.id)).copied().unwrap_or(false);
            out.push(Entry::Thread(s.id.clone(), 0, Some(folded)));
            if folded {
                return;
            }
            let mut seen: Vec<&str> = Vec::new();
            for kid in own {
                match kid.child_run_id.as_deref().filter(|_| kid.child_kind.as_deref() == Some("workflow")) {
                    Some(run) => {
                        if seen.contains(&run) {
                            continue;
                        }
                        seen.push(run);
                        let steps: Vec<String> = own.iter().filter(|k| k.child_run_id.as_deref() == Some(run)).map(|k| k.id.clone()).collect();
                        let folded = p.folds.get(&format!("run:{run}")).copied().unwrap_or(true);
                        let name = kid.child_run_name.clone().filter(|n| !n.is_empty()).unwrap_or("Workflow".into());
                        out.push(Entry::Run { id: run.into(), name, steps: steps.clone(), folded });
                        if !folded {
                            out.extend(steps.into_iter().map(|id| Entry::Thread(id, 2, None)));
                        }
                    }
                    None => out.push(Entry::Thread(kid.id.clone(), 1, None)),
                }
            }
        };
        let mut out = Vec::new();
        let (mut pinned, rest): (Vec<&Session>, Vec<&Session>) = rows.into_iter().partition(|s| s.pinned_at.is_some() && p.sidebar_filter != Filter::Trash);
        pinned.sort_by_key(|s| s.pinned_at);
        if !pinned.is_empty() {
            out.push(Entry::Heading("Pinned".into(), None));
            pinned.iter().for_each(|s| family(s, &mut out));
        }
        if p.sidebar_group == GroupBy::Project {
            for project in &store.projects {
                let own: Vec<&&Session> = rest.iter().filter(|s| s.project_id == project.id).collect();
                if !own.is_empty() {
                    out.push(Entry::Heading(project.name.clone(), Some(project.id.clone())));
                    own.iter().for_each(|s| family(s, &mut out));
                }
            }
            let lost: Vec<&&Session> = rest.iter().filter(|s| store.project(&s.project_id).is_none()).collect();
            if !lost.is_empty() {
                out.push(Entry::Heading("Other".into(), None));
                lost.iter().for_each(|s| family(s, &mut out));
            }
        } else if p.sidebar_group == GroupBy::Tag {
            let known = crate::pages::fetch("/api/thread-tags", cx).and_then(|v| v.as_array().cloned()).unwrap_or_default();
            let mut groups: Vec<Vec<&Session>> = vec![Vec::new(); known.len() + 1];
            for s in &rest {
                groups[home_tag(&s.tag_ids, &known).unwrap_or(known.len())].push(s);
            }
            for (n, own) in groups.iter().enumerate().filter(|(_, own)| !own.is_empty()) {
                let title = known.get(n).map_or("Untagged", |t| t["title"].as_str().unwrap_or_default());
                out.push(Entry::Heading(title.into(), None));
                own.iter().for_each(|s| family(s, &mut out));
            }
        } else {
            let mut last = String::new();
            for s in &rest {
                let label = match p.sidebar_sort {
                    Sort::Recent => time::period(s.activity_at()),
                    Sort::Created => time::period(s.created_at),
                    Sort::Title => "Threads".into(),
                };
                if label != last {
                    out.push(Entry::Heading(label.clone(), None));
                    last = label;
                }
                family(s, &mut out);
            }
        }
        if out.is_empty() {
            out.push(Entry::Blank(if !needle.is_empty() {
                "No thread matches that."
            } else {
                match p.sidebar_filter {
                    Filter::Trash => "Trash is empty.",
                    Filter::Running => "Nothing is running right now.",
                    Filter::Waiting => "Nothing needs you right now.",
                    Filter::Unread => "You are all caught up.",
                    Filter::Closed => "No closed threads.",
                    Filter::Hidden => "No hidden threads.",
                    Filter::All if store.connection == Connection::Online => "No threads yet. Start one from a new tab.",
                    Filter::All => "Connecting...",
                }
            }));
        } else if p.sidebar_filter == Filter::All && store.sessions.iter().filter(|s| s.is_listed()).count() < store.total {
            out.push(Entry::More);
        }
        out
    }

    /// The pointer came onto a row, or left it.
    fn hover(&mut self, row: &SharedString, on: bool, cx: &mut Context<Self>) {
        let next = if on { Some(row.clone()) } else if self.under.as_ref() == Some(row) { None } else { return };
        if self.under != next {
            self.under = next;
            cx.notify();
        }
    }

    fn nav(&self, glyph: Glyph, label: &'static str, route: Route, count: usize, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let c = colors(cx);
        let active = cx.try_global::<dock::Current>().is_some_and(|d| d.0.read(cx).route().is_some_and(|r| r.same_place(&route) && *r != Route::NewTab));
        let fresh = route == Route::NewTab;
        let (middle, place) = (route.clone(), route.clone());
        let name: SharedString = label.into();
        let over = self.under.as_ref() == Some(&name) && !active;
        let warm = crate::motion::follow((ElementId::from(label), "warm"), if active || over { 1. } else { 0. }, crate::motion::QUICK, window, cx).clamp(0., 1.);
        row()
            .id(label)
            .role(Role::Link)
            .aria_label(label)
            .relative()
            .h(crate::theme::fit(32., 36.))
            .w_full()
            .px(px(10.))
            .gap(px(10.))
            .text_size(crate::theme::fit(13.5, 14.))
            .cursor_pointer()
            .when(active, |d| d.child(self.on.mark(label)))
            .when(over, |d| d.child(self.over.mark(label)))
            .on_hover(cx.listener(move |this, on: &bool, _, cx| this.hover(&name, *on, cx)))
            .on_click(move |event, window, cx| {
                if fresh { dock::navigate(route.clone(), true, window, cx) } else { go(route.clone(), event, window, cx) }
            })
            .on_mouse_down(MouseButton::Middle, move |_, window, cx| dock::navigate(middle.clone(), true, window, cx))
            .context(move |menu, _, _| float::opens(menu, place.clone()))
            .child(alive::icon((ElementId::from(label), "mark"), glyph, 16., ui::blend(c.muted_fg, if active { c.tint } else { c.foreground }, warm), active || over, window, cx))
            .child(div().flex_1().truncate().when(active, |d| d.font_weight(FontWeight::MEDIUM)).text_color(ui::blend(c.foreground.opacity(0.8), c.foreground, warm)).child(label))
            .when(fresh && !ui::narrow(), |d| d.child(ui::kbd(ui::chord("secondary-n"), &c)))
            .when(count > 0, |d| d.child(row().h(px(18.)).px(px(6.)).rounded(px(6.)).bg(c.tint.opacity(0.14)).text_color(c.tint).text_size(px(11.5)).font_weight(FontWeight::SEMIBOLD).child(crate::motion::rolling((ElementId::from(label), "count"), &count.to_string(), 18., window, cx))))
    }

    /// What a thread or a run is folded by: kept only where it is not how it comes.
    fn fold(kind: &'static str, id: &str, folded: bool, cx: &mut App) {
        let usual = kind == "run";
        let name = format!("{kind}:{id}");
        prefs::update(cx, |p| {
            if folded == usual { p.folds.remove(&name) } else { p.folds.insert(name, folded) };
        });
    }

    /// The line down the side of what a thread started.
    fn stem(depth: u8, c: &Colors) -> Vec<Div> {
        (0..depth).map(|n| div().absolute().top_0().bottom_0().left(px(24. + 16. * n as f32)).w(px(1.)).bg(c.foreground.opacity(0.09))).collect()
    }

    fn run(&self, id: &str, name: &str, steps: &[String], folded: bool, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let shared = store(cx);
        let s = shared.read(cx);
        let states: Vec<Activity> = steps.iter().filter_map(|id| s.session(id)).map(|t| s.activity(t, cx)).collect();
        let any = |a: Activity| states.contains(&a);
        let (waits, runs) = (any(Activity::Waiting), any(Activity::Running) || any(Activity::Opening));
        let failed = !waits && any(Activity::Failed);
        let tone = if waits { c.warning } else if failed { c.destructive } else { c.foreground.opacity(if runs { 1. } else { 0.72 }) };
        let own: SharedString = format!("run-{id}").into();
        let over = self.under.as_ref() == Some(&own);
        let title: SharedString = name.to_string().into();
        let run = id.to_string();
        let said = div().flex_1().min_w_0().text_color(tone);
        let line = row()
            .id(own.clone())
            .role(Role::Button)
            .aria_label(format!("{name}, {}", ui::plural(steps.len(), "step")))
            .aria_expanded(!folded)
            .relative()
            .h(crate::theme::fit(30., 34.))
            .w_full()
            .px(px(10.))
            .gap(px(8.))
            .rounded(px(10.))
            .text_size(crate::theme::fit(13., 13.5))
            .cursor_pointer()
            .when(waits, |d| d.bg(c.warning.opacity(0.1)))
            .when(failed, |d| d.bg(c.destructive.opacity(0.08)))
            .when(over, |d| d.child(self.over.mark(&own)))
            .on_hover(cx.listener(move |this, on: &bool, _, cx| this.hover(&own, *on, cx)))
            .child(icon(i!("workflow"), 14., if waits || failed { tone } else { c.muted_fg }))
            .child(if runs { said.child(ui::shimmer(SharedString::from(format!("run-name-{id}")), title, tone)) } else { said.truncate().child(title) })
            .when(runs, |d| d.child(ui::beat(SharedString::from(format!("run-beat-{id}")), 6., c.tint)))
            .child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(steps.len().to_string()))
            .child(icon(if folded { i!("chevron-right") } else { i!("chevron-down") }, 13., c.muted_fg))
            .on_click(cx.listener(move |_, _, _, cx| {
                Self::fold("run", &run, !folded, cx);
                cx.notify();
            }));
        div().relative().children(Self::stem(1, &c)).pl(px(26.)).pr(px(8.)).pb(crate::theme::fit(1., 2.)).child(line).into_any_element()
    }

    /// What a thread is marked with, at the end of its row: the first by name, the next two by
    /// their icon and the rest as a count, so its title keeps most of the line.
    fn marks(id: &str, tags: &[Tag], c: &Colors) -> Option<Div> {
        let (first, others) = tags.split_first()?;
        let (shown, rest) = others.split_at(others.len().min(2));
        let pill = |nth: usize, tag: &Tag| row().id(SharedString::from(format!("tag-{nth}-{id}"))).flex_shrink_0().h(px(18.)).px(px(4.)).rounded_full().bg(c.lift).tooltip(ui::tip_of(tag.title.clone())).child(icon(tag.glyph, 11., c.muted_fg));
        Some(
            row()
                .flex_shrink_0()
                .gap(px(2.))
                .text_size(px(11.))
                .text_color(c.muted_fg)
                .child(pill(0, first).px(px(6.)).gap(px(4.)).max_w(px(84.)).child(div().min_w_0().truncate().child(first.title.clone())))
                .children(shown.iter().enumerate().map(|(n, tag)| pill(n + 1, tag)))
                .when(!rest.is_empty(), |d| {
                    let names: Vec<&str> = rest.iter().map(|t| t.title.as_str()).collect();
                    d.child(div().id(SharedString::from(format!("tags-{id}"))).tooltip(ui::tip_of(names.join(", "))).child(format!("+{}", rest.len())))
                }),
        )
    }

    fn thread(&self, id: &str, depth: u8, folded: Option<bool>, place: usize, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let shared = store(cx);
        let store = shared.read(cx);
        let Some(s) = store.session(id) else { return Empty.into_any_element() };
        let state = store.activity(s, cx);
        let unread = store.unread(s, cx);
        let trash = s.deleted_at.is_some();
        let active = store.looking_at.as_deref() == Some(id);
        let sub = depth > 0;
        let (waits, failed) = (!trash && state == Activity::Waiting, !trash && state == Activity::Failed);
        let tone = if waits { c.warning } else if failed { c.destructive } else if trash || (s.exited && !unread && !matches!(state, Activity::Waiting | Activity::Failed)) { c.foreground.opacity(0.62) } else { c.foreground };
        let p = prefs::get(cx);
        let age = (if sub { p.sub_ages } else { p.sidebar_ages }).then(|| time::age(s.activity_at()));
        let mark = ui::agent_mark(store.agent(&s.agent_id).map_or("", |a| a.icon.as_str()), if sub { 14. } else { 15. }, tone);
        let kin = (sub && p.sub_marks).then(|| icon(if s.child_kind.as_deref() == Some("workflow") { i!("workflow") } else { i!("users") }, 13., c.muted_fg));
        let title: SharedString = s.title.clone().into();
        let tags = if trash { Vec::new() } else { tags_of(s, cx) };
        let spoken: SharedString = std::iter::once(s.title.as_str()).chain(tags.iter().map(|t| t.title.as_str())).collect::<Vec<_>>().join(", ").into();
        let name = if matches!(state, Activity::Running | Activity::Opening) {
            ui::shimmer(SharedString::from(format!("row-{id}")), title.clone(), tone).into_any_element()
        } else {
            div().truncate().text_color(tone).when(unread || active, |d| d.font_weight(FontWeight::MEDIUM)).when(trash, |d| d.line_through()).child(title.clone()).into_any_element()
        };
        // Its words say it runs, waits or failed. A dot is only for what nobody has read.
        let dot = (unread && !trash && !waits && !failed && !sub).then(|| div().flex_shrink_0().size(px(6.)).rounded_full().bg(c.tint));
        let turn = folded.map(|folded| {
            let own = id.to_string();
            key(SharedString::from(format!("fold-{id}")), if folded { i!("chevron-right") } else { i!("chevron-down") }, if folded { "Show what it started" } else { "Fold what it started" }).dim(Dim::Xs).size(px(20.)).mr(px(-6.)).on_click(cx.listener(move |_, _, _, cx| {
                Self::fold("thread", &own, !folded, cx);
                cx.notify();
            }))
        });
        let session = s.clone();
        let menu = move |menu: Menu, _: &mut Window, _: &mut App| thread_menu(menu, &session);
        let route = Route::Thread(id.to_string());
        let middle = route.clone();
        let own: SharedString = id.to_string().into();
        let over = self.under.as_ref() == Some(&own);
        let line = row()
            .id(SharedString::from(format!("thread-{id}")))
            .role(Role::Link)
            .aria_label(spoken)
            .group("thread")
            .relative()
            .h(if sub { crate::theme::fit(30., 34.) } else { crate::theme::fit(32., 36.) })
            .w_full()
            .px(px(10.))
            .gap(px(if sub { 7. } else { 9. }))
            .rounded(px(10.))
            .text_size(if sub { crate::theme::fit(13., 13.5) } else { crate::theme::fit(13.5, 14.) })
            .cursor_pointer()
            .when(waits, |d| d.bg(c.warning.opacity(0.1)))
            .when(failed, |d| d.bg(c.destructive.opacity(0.08)))
            .when(active, |d| d.child(self.on.mark(&own)))
            .when(over && !active, |d| d.child(self.over.mark(&own)))
            .on_hover(cx.listener(move |this, on: &bool, _, cx| this.hover(&own, *on, cx)))
            .on_click(move |event, window, cx| go(route.clone(), event, window, cx))
            .on_mouse_down(MouseButton::Middle, move |_, window, cx| dock::navigate(middle.clone(), true, window, cx))
            .child(mark)
            .children(kin)
            .child(div().flex_1().min_w_0().child(name))
            .when(s.aside_quote.is_some(), |d| d.child(badge("Aside", c.lift, c.muted_fg)))
            .children(Self::marks(id, &tags, &c))
            .children(dot)
            .when_some(age.filter(|_| !over), |d, age| d.child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(age)))
            .when(over, |d| d.child(div().mr(px(-5.)).child(key(SharedString::from(format!("menu-{id}")), i!("ellipsis"), "Thread actions").dim(Dim::Xs).size(px(22.)).menu_from(From::TopRight, menu.clone()))))
            .children(turn)
            .context(menu);
        div().relative().children(Self::stem(depth, &c)).pl(px(if sub { 10. + 16. * depth as f32 } else { 8. })).pr(px(8.)).pb(crate::theme::fit(1., 2.)).child(crate::motion::shared(("thread-row", id), place, line)).into_any_element()
    }

    fn entry(&self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        match self.entries.get(index).cloned() {
            Some(Entry::Heading(label, project)) => row()
                .group("heading")
                .h(px(if index == 0 { 30. } else { 38. }))
                .pt(px(if index == 0 { 0. } else { 8. }))
                .px(px(18.))
                .gap(px(8.))
                .text_size(px(12.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(c.muted_fg)
                .when_some(project.as_deref(), |d, id| d.child(ui::project_face(id, 16., cx)))
                .child(div().flex_1().truncate().child(label))
                .when_some(project.clone(), |d, id| {
                    d.context(move |menu, _, _| {
                        let (start, open) = (id.clone(), id.clone());
                        let menu = menu
                            .item(Item::new("New thread here").glyph(i!("plus")).on_click(move |_, window, cx| start_thread(Some(&start), window, cx)))
                            .item(Item::new("Open page").glyph(i!("folder-open")).on_click(move |_, window, cx| dock::navigate(Route::Project(open.clone()), false, window, cx)))
                            .separator();
                        float::opens(menu, Route::Project(id.clone()))
                    })
                })
                .when_some(project, |d, id| {
                    let open = id.clone();
                    d.child(
                        row()
                            .opacity(ui::resting())
                            .group_hover("heading", |s| s.opacity(1.))
                            .child(key(SharedString::from(format!("open-{id}")), i!("folder-open"), "Open project").dim(Dim::Xs).on_click(move |e, window, cx| go(Route::Project(open.clone()), e, window, cx)))
                            .child(key(SharedString::from(format!("new-{id}")), i!("plus"), "New thread here").dim(Dim::Xs).on_click(move |_, window, cx| start_thread(Some(&id), window, cx))),
                    )
                })
                .into_any_element(),
            Some(Entry::Thread(id, depth, folded)) => self.thread(&id, depth, folded, index, cx),
            Some(Entry::Run { id, name, steps, folded }) => self.run(&id, &name, &steps, folded, cx),
            Some(Entry::Blank(text)) => div().px(px(20.)).py(px(8.)).text_size(px(12.)).text_color(c.muted_fg).child(text).into_any_element(),
            Some(Entry::More) => {
                store(cx).update(cx, |store, cx| store.load_more(cx));
                row().h(px(40.)).justify_center().child(ui::spinner(14., c.muted_fg)).into_any_element()
            }
            None => Empty.into_any_element(),
        }
    }
}

pub fn start_thread(project: Option<&str>, window: &mut Window, cx: &mut App) {
    let draft = store(cx).update(cx, |store, cx| store.new_draft(project, cx));
    match draft {
        Some(id) => dock::navigate(Route::Thread(id), true, window, cx),
        None => dock::navigate(Route::Settings("projects".into()), false, window, cx),
    }
}

/// Branch a thread off another at its last turn.
pub fn fork(id: &str, turn: Option<String>, _: &mut Window, cx: &mut App) {
    branch(id, turn, None, |_| {}, cx);
}

/// The same, with the first thing to say there. `done` is told when it is made, or was refused.
pub fn branch(id: &str, turn: Option<String>, words: Option<String>, done: impl FnOnce(&mut App) + 'static, cx: &mut App) {
    let from = id.to_string();
    let next = crate::platform::new_id();
    let (server, open) = (store(cx), next.clone());
    cx.spawn(async move |cx| {
        // The last turn's id is the thread's to say, so a thread that is not open is asked for it.
        let turn = match turn {
            Some(turn) => Some(turn),
            None => {
                let call = cx.update(|cx| server.update(cx, |s, cx| s.call("GET", &format!("/api/sessions/{from}/changes"), None, cx)));
                call.await.ok().and_then(|v| v["turns"].as_array()?.last()?["turnId"].as_str().map(str::to_string))
            }
        };
        let Some(turn) = turn else {
            return cx.update(|cx| {
                done(cx);
                server.update(cx, |s, cx| s.toast(crate::store::Tone::Info, "Nothing to branch from", "This thread has no finished turn yet.", cx))
            });
        };
        let call = cx.update(|cx| server.update(cx, |s, cx| s.call("POST", &format!("/api/sessions/{from}/fork"), Some(json!({"turnId": turn, "id": next})), cx)));
        let result = call.await;
        cx.update(|cx| {
            done(cx);
            if let Some(words) = words.filter(|_| result.is_ok()) {
                first_words(&open, words, cx);
            }
            server.update(cx, |s, cx| {
                s.refresh_sessions(cx);
                if let Err(error) = &result {
                    s.failed("Couldn't branch this thread", error, cx);
                }
            });
            if result.is_ok() {
                cx.defer(move |cx| {
                    if let Some(window) = cx.active_window().or_else(|| cx.windows().first().copied()) {
                        let _ = window.update(cx, |_, window, cx| dock::navigate(Route::Thread(open), true, window, cx));
                    }
                });
            }
        });
    })
    .detach();
}

/// Say something in a thread nobody has opened yet. Its history is read first: a message put in
/// before that would be gone from the page once the history came.
fn first_words(id: &str, words: String, cx: &mut App) {
    let (server, id) = (store(cx), id.to_string());
    let Some(live) = server.update(cx, |s, cx| s.thread(&id, cx)) else { return };
    let ready = live.update(cx, |live, cx| live.ready(cx));
    cx.spawn(async move |cx| {
        let sent = match ready.await {
            Ok(()) => cx.update(|cx| server.update(cx, |s, cx| s.send(&id, words, Vec::new(), false, cx))).await,
            Err(error) => Err(error),
        };
        if let Err(error) = sent {
            cx.update(|cx| server.update(cx, |s, cx| s.failed("Couldn't send the message", &error, cx)));
        }
    })
    .detach();
}

pub fn thread_menu(menu: Menu, s: &Session) -> Menu {
    let id = s.id.clone();
    let item = |label: &'static str, glyph: Glyph, f: fn(&str, &mut Window, &mut App)| {
        let id = id.clone();
        Item::new(label).glyph(glyph).on_click(move |_, window, cx| f(&id, window, cx))
    };
    if s.deleted_at.is_some() {
        return menu
            .item(item("Restore", i!("undo-2"), |id, _, cx| store(cx).update(cx, |s, cx| s.restore(id, cx))))
            .separator()
            .item(item("Delete forever", i!("trash"), |id, window, cx| {
                let id = id.to_string();
                confirm("Delete this thread forever?", "Its conversation is removed from the server and cannot be brought back.", "Delete forever", window, cx, move |_, cx| store(cx).update(cx, |s, cx| s.purge(&id, cx)));
            }).danger());
    }
    let patch = |key: &'static str, on: bool, yes: (&'static str, Glyph), no: (&'static str, Glyph)| {
        let id = id.clone();
        let (label, glyph) = if on { no } else { yes };
        Item::new(label).glyph(glyph).on_click(move |_, _, cx| store(cx).update(cx, |s, cx| s.patch_session(&id, json!({key: !on}), cx)))
    };
    let (own, tagged) = (s.id.clone(), s.tag_ids.clone());
    let link = Route::Thread(s.id.clone()).path();
    let last = s.id.clone();
    let tags = s.tag_ids.len();
    menu.item(item("Open in new tab", i!("arrow-up-right"), |id, window, cx| dock::navigate(Route::Thread(id.into()), true, window, cx)))
        .item(item("Open to the right", i!("columns-2"), |id, window, cx| dock::beside(Route::Thread(id.into()), Side::Right, window, cx)))
        .separator()
        .item(item("Rename...", i!("pencil"), |id, window, cx| rename(id, window, cx)))
        .item(patch("pinned", s.pinned_at.is_some(), ("Pin", i!("pin")), ("Unpin", i!("pin-off"))))
        .item(Item::new("Tags...").glyph(i!("tag")).when(tags > 0, |i| i.value(tags.to_string())).on_click(move |_, window, cx| tag_dialog(&own, &tagged, window, cx)))
        .item(Item::new("Branch off a new thread").glyph(i!("git-fork")).on_click(move |_, window, cx| fork(&last, None, window, cx)))
        .item(Item::new("Copy link").glyph(i!("link")).on_click(move |_, _, cx| {
            let base = store(cx).read(cx).server().map(|s| s.url.clone()).unwrap_or_default();
            cx.write_to_clipboard(ClipboardItem::new_string(format!("{base}{link}")));
        }))
        .separator()
        .item(Item::new(if s.notify == Some(false) { "Notify me about this" } else { "Mute this thread" }).glyph(if s.notify == Some(false) { i!("bell") } else { i!("bell-off") }).on_click({
            let (id, muted) = (s.id.clone(), s.notify == Some(false));
            move |_, _, cx| store(cx).update(cx, |st, cx| st.patch_session(&id, json!({"notify": muted}), cx))
        }))
        .item(patch("hidden", s.hidden_at.is_some(), ("Hide", i!("eye-off")), ("Show in list", i!("eye"))))
        .item(patch("closed", s.closed_at.is_some(), ("Close thread", i!("archive")), ("Reopen thread", i!("undo-2"))))
        .separator()
        .item(item("Move to trash", i!("trash"), |id, _, cx| store(cx).update(cx, |s, cx| s.trash(id, cx))).danger())
}

/// A dialog's own furniture: what it is, what it says, and its keys at the foot.
fn sheet(glyph: Glyph, tone: Hsla, title: &'static str, c: &crate::theme::Colors) -> Div {
    col().gap(px(14.)).child(ui::heading(glyph, tone, title, c))
}

fn keys(verb: &'static str, look: Look, submit: impl Fn(&mut Window, &mut App) + 'static) -> Div {
    row()
        .w_full()
        .justify_end()
        .gap(px(8.))
        .child(ui::button("cancel", "Cancel").look(Look::Ghost).dim(Dim::Md).on_click(|_, window, cx| float::close(window, cx)))
        .child(ui::button("submit", verb).look(look).dim(Dim::Md).on_click(move |_, window, cx| submit(window, cx)))
}

/// The tags a thread wears, each a switch.
fn tag_dialog(id: &str, held: &[String], window: &mut Window, cx: &mut App) {
    let id = id.to_string();
    let held = Rc::new(RefCell::new(held.to_vec()));
    float::dialog(400., Some(Rc::new(float::close)), move |_, cx| {
        let c = colors(cx);
        let tags = crate::pages::fetch("/api/thread-tags", cx);
        // The first three are read off the thread's own dates and are not anyone's to set.
        let lines: Vec<AnyElement> = tags
            .iter()
            .flat_map(|v| v.as_array().cloned().unwrap_or_default())
            .filter(|t| !matches!(t["id"].as_str(), Some("deleted" | "hidden" | "closed")))
            .map(|t| {
                let tag = t["id"].as_str().unwrap_or_default().to_string();
                let on = held.borrow().contains(&tag);
                let (held, id) = (held.clone(), id.clone());
                row()
                    .py(px(7.))
                    .gap(px(10.))
                    .child(div().flex_1().min_w_0().child(div().text_size(px(13.5)).child(t["title"].as_str().unwrap_or_default().to_string())).child(div().text_size(px(12.)).text_color(c.muted_fg).child(t["description"].as_str().unwrap_or_default().to_string())))
                    .child(ui::Switch::new(SharedString::from(format!("tag-{tag}"))).checked(on).on_click(move |on, window, cx| {
                        let mut next = held.borrow_mut();
                        next.retain(|t| *t != tag);
                        if *on {
                            next.push(tag.clone());
                        }
                        let body = json!({"tags": *next});
                        store(cx).update(cx, |s, cx| s.patch_session(&id, body, cx));
                        window.refresh();
                    }))
                    .into_any_element()
            })
            .collect();
        sheet(i!("tag"), c.tint, "Tags", &c)
            .child(col().children(lines))
            .child(
                row()
                    .w_full()
                    .child(ui::button("edit-tags", "Edit tags").look(Look::Ghost).dim(Dim::Md).on_click(|_, window, cx| {
                        float::close(window, cx);
                        dock::navigate(Route::Settings("tags".into()), false, window, cx)
                    }))
                    .child(div().flex_1())
                    .child(ui::button("done", "Done").look(Look::Primary).dim(Dim::Md).on_click(|_, window, cx| float::close(window, cx))),
            )
            .into_any_element()
    }, window, cx);
}

pub fn rename(id: &str, window: &mut Window, cx: &mut App) {
    let title = store(cx).read(cx).session(id).map(|s| s.title.clone()).unwrap_or_default();
    let id = id.to_string();
    prompt("Rename thread", "Title", &title, "Rename", window, cx, move |title, _, cx| store(cx).update(cx, |s, cx| s.patch_session(&id, json!({"title": title}), cx)));
}

/// Ask for one line of text.
pub fn prompt(title: &'static str, hint: &'static str, value: &str, verb: &'static str, window: &mut Window, cx: &mut App, done: impl Fn(String, &mut Window, &mut App) + 'static) {
    ask(title, hint, value, verb, false, window, cx, done)
}

/// The same box, for a value that may be left empty.
#[allow(clippy::too_many_arguments)]
pub fn ask(title: &'static str, hint: &'static str, value: &str, verb: &'static str, blank: bool, window: &mut Window, cx: &mut App, done: impl Fn(String, &mut Window, &mut App) + 'static) {
    let input = cx.new(|cx| InputState::new(window, cx).placeholder(hint).default_value(value.to_string()));
    let done = Rc::new(done);
    let submit: Rc<dyn Fn(&mut Window, &mut App)> = {
        let input = input.clone();
        Rc::new(move |window, cx| {
            let value = input.read(cx).value().trim().to_string();
            if blank || !value.is_empty() {
                float::close(window, cx);
                done(value, window, cx);
            }
        })
    };
    let line = input.clone();
    float::dialog(420., Some(submit.clone()), move |_, cx| {
        let submit = submit.clone();
        let c = colors(cx);
        sheet(i!("pencil-line"), c.tint, title, &c).child(ui::Input::new(&line)).child(keys(verb, Look::Primary, move |window, cx| submit(window, cx))).into_any_element()
    }, window, cx);
    // Opening takes the caret for the panel; this hands it on to the line in it.
    input.update(cx, |i, cx| i.focus(window, cx));
}

pub fn confirm(title: &'static str, detail: &'static str, verb: &'static str, window: &mut Window, cx: &mut App, done: impl Fn(&mut Window, &mut App) + 'static) {
    let done = Rc::new(done);
    float::dialog(420., None, move |_, cx| {
        let c = colors(cx);
        let done = done.clone();
        sheet(i!("triangle-alert"), c.destructive, title, &c)
            .child(div().text_size(px(13.5)).line_height(px(20.)).text_color(c.muted_fg).child(detail))
            .child(keys(verb, Look::Danger, move |window, cx| {
                float::close(window, cx);
                done(window, cx);
            }))
            .into_any_element()
    }, window, cx);
}

/// Read as it is drawn, so what is turned in it shows at once.
fn view_menu(menu: Menu, cx: &App) -> Menu {
    let p = prefs::get(cx).clone();
    let filters = [("All threads", i!("message-square"), Filter::All), ("Unread", i!("circle-dot"), Filter::Unread), ("Running", i!("activity"), Filter::Running), ("Needs you", i!("circle-question-mark"), Filter::Waiting), ("Closed", i!("archive"), Filter::Closed), ("Hidden", i!("eye-off"), Filter::Hidden), ("Trash", i!("trash"), Filter::Trash)];
    let mut menu = menu.width(268.).label("Show");
    for (label, glyph, value) in filters {
        menu = menu.item(Item::new(label).glyph(glyph).checked(p.sidebar_filter == value).on_click(move |_, _, cx| prefs::update(cx, |p| p.sidebar_filter = value)));
    }
    let sorts = [Sort::Recent, Sort::Created, Sort::Title];
    let groups = [GroupBy::Date, GroupBy::Project, GroupBy::Tag];
    menu.separator()
        .choice(Some(i!("layers")), "Group", vec!["Date".into(), "Project".into(), "Tag".into()], groups.iter().position(|g| *g == p.sidebar_group), move |n, _, cx| prefs::update(cx, |p| p.sidebar_group = groups[n]))
        .choice(Some(i!("sort-descending")), "Sort", vec!["Recent".into(), "New".into(), "A-Z".into()], sorts.iter().position(|s| *s == p.sidebar_sort), move |n, _, cx| prefs::update(cx, |p| p.sidebar_sort = sorts[n]))
        .separator()
        .item(Item::new("Ages").glyph(i!("clock")).switch(p.sidebar_ages).on_click(|_, _, cx| prefs::update(cx, |p| p.sidebar_ages = !p.sidebar_ages)))
        .choice(Some(i!("list-tree")), "Sub threads", vec!["All".into(), "At work".into(), "Hidden".into()], [Subs::All, Subs::Active, Subs::Hidden].iter().position(|s| *s == p.sidebar_subs), |n, _, cx| prefs::update(cx, |p| p.sidebar_subs = [Subs::All, Subs::Active, Subs::Hidden][n]))
        .item(Item::new("Marks on sub threads").glyph(i!("users")).switch(p.sub_marks).on_click(|_, _, cx| prefs::update(cx, |p| p.sub_marks = !p.sub_marks)))
        .item(Item::new("Ages on sub threads").glyph(i!("clock")).switch(p.sub_ages).on_click(|_, _, cx| prefs::update(cx, |p| p.sub_ages = !p.sub_ages)))
        .item(Item::new("Places").glyph(i!("layout-grid")).switch(p.sidebar_places).on_click(|_, _, cx| prefs::update(cx, |p| p.sidebar_places = !p.sidebar_places)))
}

impl Sidebar {
    /// Turn to the sections of the settings, or back to the threads.
    pub fn show_settings(&mut self, on: bool, cx: &mut Context<Self>) {
        self.settings = on;
        cx.notify();
    }

    /// One row of the settings menu: a section, a group of them, or the way back.
    fn place(&self, id: &'static str, glyph: Glyph, label: &'static str, active: bool, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let c = colors(cx);
        let own: SharedString = format!("set-{id}").into();
        let over = self.under.as_ref() == Some(&own) && !active;
        let warm = crate::motion::follow((ElementId::from(own.clone()), "warm"), if active || over { 1. } else { 0. }, crate::motion::QUICK, window, cx).clamp(0., 1.);
        let mark = alive::icon((ElementId::from(own.clone()), "mark"), glyph, 16., ui::blend(c.muted_fg, c.foreground, warm), active || over, window, cx);
        let focus = window.use_keyed_state((ElementId::from(own.clone()), "focus"), cx, |_, cx| cx.focus_handle()).read(cx).clone();
        let ring = c.tint.opacity(0.3);
        row()
            .id(own.clone())
            .track_focus(&focus.tab_stop(true))
            .rounded(px(10.))
            .focus_visible(move |s| s.shadow(vec![BoxShadow::new(px(0.), px(0.), ring).spread_radius(px(2.)).inset()]))
            .role(Role::Link)
            .aria_label(label)
            .relative()
            .h(crate::theme::fit(32., 36.))
            .w_full()
            .px(px(10.))
            .gap(px(10.))
            .text_size(crate::theme::fit(13.5, 14.))
            .cursor_pointer()
            .when(active, |d| d.font_weight(FontWeight::MEDIUM).child(self.on.mark(&own)))
            .when(over, |d| d.child(self.over.mark(&own)))
            .on_hover(cx.listener(move |this, on: &bool, _, cx| this.hover(&own, *on, cx)))
            .child(mark)
            .child(div().flex_1().truncate().child(label))
    }

    fn section(&self, id: &'static str, glyph: Glyph, label: &'static str, active: bool, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let route = Route::Settings(id.into());
        let (middle, menu) = (route.clone(), route.clone());
        self.place(id, glyph, label, active, window, cx)
            .on_click(move |e, window, cx| go(route.clone(), e, window, cx))
            .on_mouse_down(MouseButton::Middle, move |_, window, cx| dock::navigate(middle.clone(), true, window, cx))
            .context(move |m, _, _| float::opens(m, menu.clone()))
    }

    /// The settings as a menu: groups that unfold, each with its sections standing under it.
    fn sections(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let front = cx.try_global::<dock::Current>().and_then(|d| match d.0.read(cx).route() {
            Some(Route::Settings(section)) => Some(section.split('/').next().unwrap_or_default().to_string()),
            _ => None,
        });
        let holds = |list: &[(&'static str, &'static str, &'static str, Glyph)]| list.iter().any(|(id, ..)| front.as_deref() == Some(*id));
        let fold = |title: &str| format!("settings:{title}");
        // Whatever led to a section, the group it is in opens, and stays open when the reader moves on.
        if self.section != front {
            self.section = front.clone();
            if let Some((title, ..)) = crate::settings::groups().find(|(_, _, list)| holds(list)) {
                let name = fold(title);
                cx.defer(move |cx| prefs::update(cx, |p| { p.folds.insert(name, false); }));
            }
        }
        let back = self.place("back", i!("arrow-left"), "Back to threads", false, window, cx).text_color(c.muted_fg).on_click(cx.listener(|this, _, _, cx| this.show_settings(false, cx)));
        let top = self.section(crate::settings::OVERVIEW, i!("settings-2"), "Overview", front.as_deref() == Some(crate::settings::OVERVIEW), window, cx);
        let mut blocks: Vec<Div> = Vec::new();
        for (title, glyph, list) in crate::settings::groups() {
            let name = fold(title);
            let open = !prefs::get(cx).folds.get(&name).copied().unwrap_or(true);
            let here = holds(&list);
            let turned = crate::motion::follow((ElementId::from(title), "turn"), if open { 0.25 } else { 0. }, crate::motion::GLIDE, window, cx).max(0.);
            // Folded, it stands for the section that is open in it.
            let head = self
                .place(title, glyph, title, here && !open, window, cx)
                .role(Role::Button)
                .aria_expanded(open)
                .child(icon(i!("chevron-right"), 14., c.muted_fg).with_transformation(Transformation::rotate(percentage(turned))))
                .on_click(move |_, _, cx| prefs::update(cx, |p| { p.folds.insert(name.clone(), open); }));
            let lines: Vec<_> = list.into_iter().map(|(id, name, _, glyph)| self.section(id, glyph, name, open && front.as_deref() == Some(id), window, cx).h(crate::theme::fit(30., 36.))).collect();
            let kids = ui::fold((ElementId::from(title), "kids"), open, window, cx, move |_, _| {
                // The line comes down from the middle of the group's mark.
                let stem = div().absolute().top(px(2.)).bottom(px(2.)).left(px(17.5)).w(px(1.)).bg(c.foreground.opacity(0.09));
                col().relative().gap(px(1.)).pt(px(1.)).pb(px(6.)).pl(px(26.)).child(stem).children(lines).into_any_element()
            });
            blocks.push(col().child(head).children(kids));
        }
        col()
            .flex_1()
            .min_h_0()
            .child(col().px(px(8.)).pt(px(8.)).gap(px(1.)).child(back).child(top))
            .child(div().id("sections").flex_1().min_h_0().overflow_y_scroll().px(px(8.)).pt(px(10.)).pb(px(16.)).child(col().gap(px(1.)).children(blocks)))
            .into_any_element()
    }

    /// Which space the list keeps to, and which tag.
    fn space_menu(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let c = colors(cx);
        let p = prefs::get(cx);
        let on = !p.space.is_empty() || !p.sidebar_tag.is_empty();
        // Asked for while the sidebar is drawn, so the lists are there when the menu opens.
        let read = |path: &str, name: &str, cx: &mut App| -> Vec<(String, String)> { crate::pages::fetch(path, cx).iter().flat_map(|v| v.as_array().cloned().unwrap_or_default()).map(|r| (r["id"].as_str().unwrap_or_default().to_string(), r[name].as_str().unwrap_or_default().to_string())).collect() };
        read("/api/spaces", "name", cx);
        read("/api/thread-tags", "title", cx);
        key("spaces", i!("boxes"), "Spaces and tags").alive().when(on, |b| b.tint(c.tint)).menu_from(From::BottomLeft, move |menu, _, cx| {
            let (spaces, tags) = (read("/api/spaces", "name", cx), read("/api/thread-tags", "title", cx));
            let p = prefs::get(cx).clone();
            let space = |name: String, id: String, on: bool| Item::new(name).glyph(i!("boxes")).checked(on).on_click(move |_, _, cx| prefs::update(cx, |p| p.space = id.clone()));
            let tag = |name: String, id: String, on: bool| Item::new(name).glyph(i!("tag")).checked(on).on_click(move |_, _, cx| prefs::update(cx, |p| p.sidebar_tag = id.clone()));
            let mut menu = menu.label("Space").item(space("All spaces".into(), String::new(), p.space.is_empty()));
            for (id, name) in &spaces {
                menu = menu.item(space(name.clone(), id.clone(), *id == p.space));
            }
            menu = menu.separator().label("Tag").item(tag("Any tag".into(), String::new(), p.sidebar_tag.is_empty()));
            for (id, name) in tags.iter().filter(|(id, _)| !matches!(id.as_str(), "deleted" | "hidden" | "closed")) {
                menu = menu.item(tag(name.clone(), id.clone(), *id == p.sidebar_tag));
            }
            menu.separator().item(Item::new("Edit spaces").glyph(i!("settings-2")).on_click(|_, window, cx| dock::navigate(Route::Settings("spaces".into()), false, window, cx)))
        })
    }
}

impl Render for Sidebar {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        if std::mem::take(&mut self.stale) {
            let next = self.derive(cx);
            if next != self.entries {
                // Only what moved is measured again, so the list holds its place under a refresh.
                let same = next.iter().zip(&self.entries).take_while(|(a, b)| a == b).count();
                self.list.splice(same..self.entries.len(), next.len() - same);
                self.entries = next;
            }
            self.counts = Self::count(cx);
        }
        let Counts { needs, unread, running } = self.counts;
        let shared = store(cx);
        let s = shared.read(cx);
        let signals = s.has("signals");
        let version = s.version.clone();
        let servers: Vec<(String, String, bool)> = s.servers.iter().map(|x| (x.id.clone(), x.name.clone(), s.server().is_some_and(|a| a.id == x.id))).collect();
        let offline = matches!(s.connection, Connection::Offline(_));
        let p = prefs::get(cx).clone();
        let filter = p.sidebar_filter;
        let places = p.sidebar_places;
        let this = cx.entity();
        let server = servers.iter().find(|s| s.2).map(|s| s.1.clone()).unwrap_or_else(|| "No server".into());
        let at = self.search_at.clone();
        let from = self.search_at.clone();
        let searching = self.searching;
        let query = self.query.clone();
        let box_ = row()
            .id("search-box")
            .role(Role::Button)
            .aria_label("Search or run a command")
            .relative()
            .h(crate::theme::fit(33., 36.))
            .mx(px(8.))
            .px(px(10.))
            .gap(px(9.))
            .rounded(px(10.))
            .bg(c.well)
            .cursor_pointer()
            .hover(|s| s.bg(c.lift))
            .rounded_full()
            .text_size(px(13.5))
            .text_color(c.muted_fg)
            .child(canvas(move |bounds, _, _| at.set(bounds), |_, _, _, _| {}).absolute().inset_0())
            .child(icon(i!("search"), 15., c.muted_fg))
            .child(div().flex_1().truncate().child("Search or run"))
            .when(!ui::narrow(), |d| d.child(ui::kbd(ui::chord("secondary-k"), &c)))
            .on_click(move |_, _, cx| {
                let from = from.get();
                if let Some(dock) = cx.try_global::<dock::Current>().map(|d| d.0.clone()) {
                    dock.update(cx, |_, cx| cx.emit(dock::DockEvent::Palette(from)));
                }
            });
        let filter_open = ui::fold("filter-box", searching, window, cx, |_, _| div().px(px(8.)).pb(px(6.)).child(Input::new(&query).cleanable(true)).into_any_element());
        let lost = ui::fold("offline", offline, window, cx, |_, _| {
            row().mx(px(8.)).mb(px(6.)).px(px(12.)).py(px(8.)).gap(px(9.)).rounded(px(10.)).bg(c.warning.opacity(0.12)).text_size(px(12.5)).child(ui::beat("offline-dot", 7., c.warning)).child("Reconnecting to the server...").into_any_element()
        });
        let nav = col()
            .flex_shrink_0()
            .px(px(8.))
            .pt(px(8.))
            .gap(px(1.))
            .child(self.nav(i!("message-square-plus"), "New thread", Route::NewTab, 0, window, cx))
            .when(places, |d| {
                d.child(self.nav(i!("square-kanban"), "Tasks", Route::Board(None), 0, window, cx))
                    .when(signals, |d| d.child(self.nav(i!("radio-tower"), "Signals", Route::Signals(None), 0, window, cx)))
                    .child(self.nav(i!("network"), "Thread graph", Route::Graph, running, window, cx))
            })
            .child(self.nav(i!("bell"), "Inbox", Route::Inbox, needs, window, cx));
        let sections = self.settings.then(|| self.sections(window, cx));
        let settings = self.settings;
        col()
            .relative()
            .size_full()
            .bg(c.chrome)
            .when(!p.floating && !ui::narrow(), |d| d.border_r_1().border_color(c.border))
            // Under every row there is, so it can go from any of them to any other.
            .child(self.over.ground(Ground::new(c.hover, 10.)))
            .child(self.on.ground(Ground::new(c.foreground.opacity(if c.dark { 0.1 } else { 0.07 }), 10.)))
            .child(
                row()
                    .h(crate::tabs::strip_h(cx))
                    .pt(crate::tabs::air(cx))
                    .pb(crate::tabs::air(cx) / 2.)
                    .flex_shrink_0()
                    .px(px(16.))
                    .gap(px(8.))
                    .child(icon(i!("daedalus"), 17., c.tint))
                    .child(div().id("home").cursor_pointer().font_family(SCRIPT).text_size(px(20.)).line_height(px(24.)).child("Daedalus").on_click(|e, window, cx| go(Route::NewTab, e, window, cx)))
                    .child(crate::caption::grip(div().flex_1().h_full(), window))
                    .when(!version.is_empty(), |d| d.child(div().text_size(px(11.)).text_color(c.muted_fg).child(version))),
            )
            .child(div().pt(px(2.)).child(box_))
            .children(sections)
            .when(!self.settings, |d| d.child(nav)
            .child(
                row()
                    .h(px(32.))
                    .flex_shrink_0()
                    .mx(px(8.))
                    .mt(px(10.))
                    .pl(px(10.))
                    .gap(px(2.))
                    .child(div().text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child("Threads"))
                    .when(unread > 0, |d| {
                        d.child(
                            row().id("unread").ml(px(6.)).h(px(18.)).px(px(6.)).rounded(px(6.)).cursor_pointer().bg(c.tint.opacity(if filter == Filter::Unread { 0.26 } else { 0.14 })).text_color(c.tint).text_size(px(11.5)).font_weight(FontWeight::SEMIBOLD)
                                .child(crate::motion::rolling("unread-count", &unread.to_string(), 18., window, cx))
                                .child(" new")
                                .on_click(move |_, _, cx| prefs::update(cx, |p| p.sidebar_filter = if filter == Filter::Unread { Filter::All } else { Filter::Unread })),
                        )
                    })
                    .child(div().flex_1())
                    .child(key("filter", if searching { i!("x") } else { i!("search") }, "Filter threads").dim(Dim::Xs).on_click(cx.listener(|this, _, window, cx| {
                        if this.searching {
                            this.searching = false;
                            this.query.update(cx, |q, cx| q.set_value("", window, cx));
                            this.changed(cx);
                        } else {
                            this.search(window, cx);
                        }
                    })))
                    .child(key("refresh", i!("refresh-cw"), "Refresh threads").dim(Dim::Xs).on_click(|_, _, cx| store(cx).update(cx, |s, cx| s.refresh_sessions(cx))))
                    .child(key("view", i!("list-filter"), "Sort and filter threads").dim(Dim::Xs).when(filter != Filter::All, |b| b.tint(c.tint)).menu_from(From::TopRight, |menu, _, cx| view_menu(menu, cx))),
            )
            .children(filter_open)
            .child(div().flex_1().min_h_0().pt(px(2.)).child(list(self.list.clone(), move |n, _, cx| this.update(cx, |this, cx| this.entry(n, cx))).size_full())))
            .children(lost)
            .child(
                row()
                    .h(crate::theme::fit(44., 48.))
                    .flex_shrink_0()
                    .px(px(8.))
                    .gap(px(2.))
                    .child(
                        row().flex_1().min_w_0().child(
                            ui::Button::new("servers")
                                .look(Look::Ghost)
                                .w_auto()
                                .max_w_full()
                                .tip("Servers")
                                .content(row().min_w_0().gap(px(8.)).child(if offline { ui::beat("server-dot", 7., c.warning).into_any_element() } else { div().size(px(7.)).rounded_full().bg(c.success).into_any_element() }).child(div().truncate().child(server)).child(icon(i!("chevrons-up-down"), 12., c.muted_fg)))
                                .menu_from(From::BottomLeft, move |menu, _, _| {
                                    let menu = servers.clone().into_iter().fold(menu.width(260.).label("Servers"), |menu, (id, name, on)| {
                                        menu.item(Item::new(name).glyph(i!("server")).checked(on).on_click(move |_, _, cx| store(cx).update(cx, |s, cx| s.switch_server(&id, cx))))
                                    });
                                    menu.separator().item(Item::new("Add or edit servers").glyph(i!("settings-2")).on_click(|_, window, cx| dock::navigate(Route::Settings("servers".into()), false, window, cx)))
                                }),
                        ),
                    )
                    .child(self.space_menu(cx))
                    .child(key("projects", i!("folder"), "Projects").alive().on_click(|e, window, cx| go(Route::Settings("projects".into()), e, window, cx)))
                    .child(key("settings", i!("settings"), if settings { "Back to threads" } else { "Settings" }).alive().when(settings, |b| b.tint(c.tint)).on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                        this.show_settings(!settings, cx);
                        if !settings {
                            let event = e.clone();
                            window.defer(cx, move |window, cx| go(Route::Settings("general".into()), &event, window, cx));
                        }
                    }))),
            )
    }
}
