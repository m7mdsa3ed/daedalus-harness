//! The thread list and the ways to every other place.

use crate::theme::px;
use crate::{
    alive, coming,
    cursor::{self, Step},
    dock::{self, Side, go},
    float::{self, Contextual as _, From, Item, Menu},
    i,
    pages::{Tag, failed, fetch, home_tag, tags_of, waiting},
    prefs::{self, Filter, GroupBy, Rows, Sort, Subs},
    route::Route,
    store::{Activity, Connection, Listed, store},
    theme::{Colors, SCRIPT, colors},
    thread_row::{self, Says},
    ui::{self, Dim, Glyph, Look, badge, col, icon, key, row, time},
    wire::Session,
};
use crate::{motion::{Glider, Ground}, ui::Input};
use gpui_kit::{
    component::input::{self, InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::json;
use std::{cell::RefCell, collections::HashMap, rc::Rc};

const TAGS: &str = "/api/thread-tags";

pub struct Sidebar {
    query: Entity<InputState>,
    searching: bool,
    list: ListState,
    entries: Vec<Entry>,
    /// What the list is made of has changed since it was made. A frame of scrolling has not.
    stale: bool,
    /// Its rows had two lines when it was last measured.
    double: bool,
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
    /// All of it, and the list, which is one stop of the Tab key.
    focus: FocusHandle,
    keys: FocusHandle,
    /// The row the arrows are on, by what it is, and where that was when it was last seen: the row that comes to
    /// stand there takes over from one that is gone.
    at: Option<SharedString>,
    near: usize,
    /// The thread that was in front when the arrows were last put on it.
    read: Option<String>,
    /// The list had the keyboard when it was last drawn, and the row that says so.
    had: bool,
    lit: Option<SharedString>,
    /// The places at the top, or the menu of the settings while that is there instead.
    rows: Column,
    sections_at: ScrollHandle,
}

/// A column of controls that is one stop of the Tab key, with the arrows going along it. Unlike the rows of a long
/// list each of them is always there, so each has a handle of its own, and with it Enter and its own menu.
#[derive(Default)]
pub(crate) struct Column {
    spots: Vec<Spot>,
    /// The one the Tab key comes to.
    on: Option<SharedString>,
    held: Option<SharedString>,
}

struct Spot {
    id: SharedString,
    keys: FocusHandle,
    seat: ui::Seat,
}

impl Column {
    /// What is in it now, from the top. The Tab key comes to the one that has the keyboard, or else to `home`, or
    /// else to where it was last.
    pub fn lay(&mut self, ids: Vec<SharedString>, home: Option<&str>, scroll: Option<&ScrollHandle>, window: &Window, cx: &App) {
        let mut was = std::mem::take(&mut self.spots);
        for id in ids {
            let spot = match was.iter().position(|s| s.id == id) {
                Some(n) => was.swap_remove(n),
                None => Spot { id, keys: cx.focus_handle(), seat: Default::default() },
            };
            self.spots.push(spot);
        }
        let held = self.spots.iter().position(|s| s.keys.is_focused(window));
        let stop = held.or_else(|| self.find(home?)).or_else(|| self.find(self.on.as_ref()?)).unwrap_or(0);
        let now = held.map(|n| self.spots[n].id.clone());
        if now != self.held {
            if let (Some(n), Some(scroll)) = (held, scroll.filter(|_| window.last_input_was_keyboard())) {
                self.spots[n].reveal(scroll);
            }
            self.held = now;
        }
        for (n, spot) in self.spots.iter_mut().enumerate() {
            spot.keys = spot.keys.clone().tab_stop(n == stop);
        }
        self.on = self.spots.get(stop).map(|s| s.id.clone());
    }

    fn find(&self, id: &str) -> Option<usize> {
        self.spots.iter().position(|s| s.id.as_ref() == id)
    }

    /// What one of them has the keyboard with.
    pub fn keys(&self, id: &str) -> Option<&FocusHandle> {
        self.find(id).map(|n| &self.spots[n].keys)
    }

    /// Goes into one that scrolls, which has to be `relative`, to say where it is.
    pub fn seen(&self, id: &str) -> Option<impl IntoElement + use<>> {
        let seat = self.spots[self.find(id)?].seat.clone();
        Some(canvas(move |bounds, _, _| seat.set(bounds), |_, _, _, _| {}).absolute().inset_0())
    }

    /// The keyboard comes to one of them, which may only be drawn after this.
    pub fn go(&mut self, id: &str, window: &mut Window, cx: &mut App) {
        let n = self.find(id).unwrap_or_else(|| {
            self.spots.push(Spot { id: SharedString::from(id.to_string()), keys: cx.focus_handle(), seat: Default::default() });
            self.spots.len() - 1
        });
        self.spots[n].keys.focus(window, cx);
    }

    /// It comes to where the Tab key would. Not so before anything was laid.
    pub fn enter(&self, window: &mut Window, cx: &mut App) -> bool {
        let Some(keys) = self.on.as_ref().and_then(|on| self.keys(on)) else { return false };
        keys.focus(window, cx);
        true
    }

    /// Goes along it, or says what else a key means and for which of them. Enter and the key for the menu are heard by
    /// the control itself.
    pub fn step(&self, e: &KeyDownEvent, window: &mut Window, cx: &mut App) -> Option<(Step, SharedString)> {
        let at = self.spots.iter().position(|s| s.keys.is_focused(window))?;
        match cursor::step(&e.keystroke, Some(at), self.spots.len(), cx)? {
            Step::To(to) => {
                self.spots[to].keys.focus(window, cx);
                cx.stop_propagation();
                None
            }
            step => Some((step, self.spots[at].id.clone())),
        }
    }
}

impl Spot {
    /// As far as it takes for all of it to be in sight.
    fn reveal(&self, scroll: &ScrollHandle) {
        let (row, room, at) = (self.seat.get(), scroll.bounds(), scroll.offset());
        if row.size.height > Pixels::ZERO {
            let by = nudge((f32::from(row.top()), f32::from(row.bottom())), (f32::from(room.top()), f32::from(room.bottom())));
            scroll.set_offset(point(at.x, (at.y + gpui_kit::px(by)).clamp(-scroll.max_offset().y, Pixels::ZERO)));
        }
    }
}

/// How far a row has to move to stand in a room, with some air round it.
fn nudge(row: (f32, f32), room: (f32, f32)) -> f32 {
    const AIR: f32 = 8.;
    if row.0 - AIR < room.0 {
        room.0 + AIR - row.0
    } else if row.1 + AIR > room.1 {
        room.1 - AIR - row.1
    } else {
        0.
    }
}

/// How many of the threads listed want something.
#[derive(Clone, Copy, Default)]
struct Counts {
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
    /// The first of them are on their way.
    Coming,
    More,
}

impl Entry {
    /// What it is, for as long as it is in the list. Nothing for a line the arrows pass by, which has nothing to press.
    fn key(&self) -> Option<SharedString> {
        match self {
            Self::Heading(_, Some(id)) => Some(format!("project-{id}").into()),
            Self::Thread(id, ..) => Some(id.clone().into()),
            Self::Run { id, .. } => Some(format!("run-{id}").into()),
            _ => None,
        }
    }

    fn stops(&self) -> bool {
        matches!(self, Self::Heading(_, Some(_)) | Self::Thread(..) | Self::Run { .. })
    }

    /// How far in it stands.
    fn level(&self) -> u8 {
        match self {
            Self::Heading(..) => 0,
            Self::Thread(_, depth, _) => 1 + depth,
            Self::Run { .. } => 2,
            _ => u8::MAX,
        }
    }
}

/// The line that a line stands under, if the arrows can go there.
fn parent(entries: &[Entry], at: usize) -> Option<usize> {
    let own = entries.get(at)?.level();
    let up = entries[..at].iter().rposition(|e| e.level() < own)?;
    entries[up].stops().then_some(up)
}

/// The line that has come to stand where one was, or else the last before it.
fn nearest(entries: &[Entry], near: usize) -> Option<usize> {
    let near = near.min(entries.len());
    (near..entries.len()).chain((0..near).rev()).find(|n| entries[*n].stops())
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
        Self { query, searching: false, list: ListState::new(0, ListAlignment::Top, px(200.)), entries: Vec::new(), stale: true, double: prefs::get(cx).row_look.double(), counts: Counts::default(), on: Glider::default(), over: Glider::default(), under: None, settings: false, section: None, search_at: Default::default(), focus: cx.focus_handle(), keys: cx.focus_handle(), at: None, near: 0, read: None, had: false, lit: None, rows: Column::default(), sections_at: ScrollHandle::new() }
    }

    // ---- the keyboard ----

    /// The keyboard comes to the list, or to the menu of the settings.
    pub fn take_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.settings {
            let on = self.rows.on.clone().filter(|on| on.starts_with("set-")).unwrap_or_else(|| format!("set-{}", crate::settings::OVERVIEW).into());
            self.rows.go(&on, window, cx);
        } else {
            self.keys.focus(window, cx);
        }
        cx.notify();
    }

    /// Whether it is on anything in here.
    pub fn has_focus(&self, window: &Window, cx: &App) -> bool {
        self.focus.contains_focused(window, cx)
    }

    /// The line the arrows are on.
    fn index(&self) -> Option<usize> {
        let at = self.at.as_ref()?;
        self.entries.iter().position(|e| e.key().as_ref() == Some(at))
    }

    /// The lines are not what they were. The arrows stay on theirs wherever it went.
    fn mend(&mut self) {
        if let Some(n) = self.index() {
            self.near = n;
        } else if let Some(n) = nearest(&self.entries, if self.at.is_some() { self.near } else { 0 }) {
            (self.at, self.near) = (self.entries[n].key(), n);
        }
    }

    fn put(&mut self, n: usize, cx: &mut Context<Self>) {
        (self.at, self.near) = (self.entries[n].key(), n);
        self.reveal(n);
        cx.notify();
    }

    fn reveal(&self, n: usize) {
        // The name of a group is in sight with its first line, or nothing could bring it back.
        let from = if n > 0 && matches!(self.entries[n - 1], Entry::Heading(..)) { n - 1 } else { n };
        if from <= self.list.logical_scroll_top().item_ix {
            self.list.scroll_to_reveal_item(from);
        } else if self.list.bounds_for_item(n).is_some() {
            self.list.scroll_to_reveal_item(n);
        } else {
            // Nobody has measured the way there.
            self.list.scroll_to(ListOffset { item_ix: from, offset_in_item: Pixels::ZERO });
        }
    }

    /// A key, while the list has them.
    fn keyed(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let stops: Vec<usize> = (0..self.entries.len()).filter(|n| self.entries[*n].stops()).collect();
        let on = self.index();
        let at = on.and_then(|on| stops.iter().position(|n| *n == on));
        // Escape is the same everywhere in the sidebar.
        let Some(step) = cursor::step(&e.keystroke, at, stops.len(), cx).filter(|step| *step != Step::Leave) else { return };
        cx.stop_propagation();
        if let Step::To(to) = step {
            return self.put(stops[to], cx);
        }
        let Some((at, on)) = at.zip(on) else { return };
        let fresh = step == Step::OpenNew;
        match (step, self.entries[on].clone()) {
            // Held down, they would do it again.
            (Step::Open | Step::OpenNew | Step::Menu, _) if e.is_held => {}
            (Step::Menu, entry) => self.offer(on, entry, window, cx),
            (Step::Open | Step::OpenNew, Entry::Thread(id, ..)) => visit(Route::Thread(id), fresh, window, cx),
            (Step::Open | Step::OpenNew, Entry::Heading(_, Some(id))) => visit(Route::Project(id), fresh, window, cx),
            (Step::Open | Step::OpenNew, Entry::Run { id, folded, .. }) => Self::fold("run", &id, !folded, cx),
            (Step::Out, Entry::Thread(id, _, Some(false))) => Self::fold("thread", &id, true, cx),
            (Step::Out, Entry::Run { id, folded: false, .. }) => Self::fold("run", &id, true, cx),
            (Step::Out, _) => {
                if let Some(up) = parent(&self.entries, on) {
                    self.put(up, cx);
                }
            }
            (Step::In, Entry::Thread(id, _, Some(true))) => Self::fold("thread", &id, false, cx),
            (Step::In, Entry::Run { id, folded: true, .. }) => Self::fold("run", &id, false, cx),
            (Step::In, Entry::Thread(_, _, Some(false)) | Entry::Run { .. } | Entry::Heading(..)) => {
                if let Some(next) = stops.get(at + 1) {
                    self.put(*next, cx);
                }
            }
            _ => {}
        }
    }

    /// What a right click on a line opens, under it.
    fn offer(&self, n: usize, entry: Entry, window: &mut Window, cx: &mut Context<Self>) {
        let Some(bounds) = self.list.bounds_for_item(n) else { return };
        let build: float::Build = match entry {
            Entry::Thread(id, ..) => {
                let Some(session) = store(cx).read(cx).session(&id).cloned() else { return };
                Rc::new(move |menu: Menu, _: &mut Window, _: &mut App| thread_menu(menu, &session))
            }
            Entry::Heading(_, Some(id)) => Rc::new(move |menu: Menu, _: &mut Window, _: &mut App| project_menu(menu, &id)),
            _ => return,
        };
        float::menu_by_key(bounds, build, window, cx);
    }

    /// A key, while one of the places or of the settings has them.
    fn walk(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some((step, on)) = self.rows.step(e, window, cx) else { return };
        match step {
            Step::OpenNew => match route_of(&on) {
                Some(route) if !e.is_held => visit(route, true, window, cx),
                _ => return,
            },
            Step::Out | Step::In if self.settings => self.turn(&on, step == Step::In, window, cx),
            _ => return,
        }
        cx.stop_propagation();
    }

    /// Unfold a group of the settings, or go into it, and the other way round.
    fn turn(&mut self, on: &str, open: bool, window: &mut Window, cx: &mut Context<Self>) {
        let name = on.strip_prefix("set-").unwrap_or(on);
        for (title, _, list) in crate::settings::groups() {
            if title == name {
                let fold = format!("settings:{title}");
                let folded = prefs::get(cx).folds.get(&fold).copied().unwrap_or(true);
                if folded == open {
                    prefs::update(cx, |p| { p.folds.insert(fold, !open); });
                } else if let Some((id, ..)) = list.first().filter(|_| open) {
                    self.rows.go(&format!("set-{id}"), window, cx);
                }
                return;
            }
            if !open && list.iter().any(|(id, ..)| *id == name) {
                return self.rows.go(&format!("set-{title}"), window, cx);
            }
        }
    }

    /// From the box over the list to its first line.
    fn descend(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(first) = nearest(&self.entries, 0) {
            self.put(first, cx);
            self.keys.focus(window, cx);
        }
    }

    /// Put the box away, and what was written in it.
    fn unfilter(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.searching = false;
        self.query.update(cx, |q, cx| q.set_value("", window, cx));
        self.changed(cx);
    }

    fn changed(&mut self, cx: &mut Context<Self>) {
        self.stale = true;
        cx.notify();
    }

    fn count(cx: &App) -> Counts {
        let shared = store(cx);
        let s = shared.read(cx);
        let mut counts = Counts::default();
        let scope = crate::project_rail::scope(s, cx).map(|p| p.id.as_str());
        for t in s.sessions.iter().filter(|s| s.is_listed() && s.deleted_at.is_none() && s.closed_at.is_none()) {
            let activity = s.activity(t, cx);
            counts.running += matches!(activity, Activity::Running | Activity::Background | Activity::Waiting) as usize;
            // This one stands over the list and filters it, so it counts what the list can show.
            counts.unread += (scope.is_none_or(|id| t.project_id == id) && s.unread(t, cx)) as usize;
        }
        counts
    }

    pub fn search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.searching = true;
        // The box is over the threads.
        self.settings = false;
        self.query.update(cx, |q, cx| q.focus(window, cx));
        cx.notify();
    }

    fn derive(&self, cx: &App) -> Vec<Entry> {
        let shared = store(cx);
        let store = shared.read(cx);
        let p = prefs::get(cx);
        let needle = self.query.read(cx).value().trim().to_lowercase();
        let scope = crate::project_rail::scope(store, cx).map(|p| p.id.as_str());
        let project = |s: &Session| store.project(&s.project_id).map_or("Other".to_string(), |p| p.name.clone());
        let matches = |s: &Session| {
            let hay = format!("{} {} {} {}", s.title, project(s), s.agent_id, s.model).to_lowercase();
            needle.split_whitespace().all(|word| hay.contains(word))
        };
        let keep = |s: &&Session| {
            if !s.is_listed() || !matches(s) || scope.is_some_and(|id| s.project_id != id) {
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
                Filter::Running => live && matches!(store.activity(s, cx), Activity::Running | Activity::Background),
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
                if p.sidebar_subs == Subs::All || matches!(store.activity(s, cx), Activity::Running | Activity::Background | Activity::Opening | Activity::Waiting | Activity::Failed) {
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
        if store.listed == Listed::Coming {
            out.push(Entry::Coming);
        } else if out.is_empty() && scope.is_some() && needle.is_empty() && p.sidebar_filter == Filter::All && store.has_more() {
            // The project's own may be further down than the list has been read.
            out.push(Entry::More);
        } else if out.is_empty() {
            out.push(Entry::Blank(if store.listed == Listed::Failed {
                "Couldn't load the threads. Refresh to try again."
            } else if !needle.is_empty() {
                "No thread matches that."
            } else {
                match p.sidebar_filter {
                    Filter::Trash => "Trash is empty.",
                    Filter::Running => "Nothing is running right now.",
                    Filter::Waiting => "Nothing needs you right now.",
                    Filter::Unread => "You are all caught up.",
                    Filter::Closed => "No closed threads.",
                    Filter::Hidden => "No hidden threads.",
                    Filter::All if scope.is_some() => "No threads in this project yet.",
                    Filter::All => "No threads yet. Start one from a new tab.",
                }
            }));
        } else if p.sidebar_filter == Filter::All && store.has_more() {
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

    /// Whether a line is under the pointer, and whether the arrows are on it. While they are on one, only that is marked.
    fn marked(&self, own: &SharedString) -> (bool, bool) {
        (self.lit.is_none() && self.under.as_ref() == Some(own), self.lit.as_ref() == Some(own))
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
            .when_some(self.rows.keys(label), |d, keys| d.track_focus(keys))
            .rounded(px(10.))
            .focus_visible(|s| s.shadow(ui::ring_in(&c)))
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
                follow(event, window, cx);
            })
            .on_mouse_down(MouseButton::Middle, move |_, window, cx| dock::navigate(middle.clone(), true, window, cx))
            .context(move |menu, _, _| float::opens(menu, place.clone()))
            .child(alive::icon((ElementId::from(label), "mark"), glyph, 16., ui::blend(c.muted_fg, if active { c.tint } else { c.foreground }, warm), active || over, window, cx))
            .child(div().flex_1().truncate().when(active, |d| d.font_weight(FontWeight::MEDIUM)).text_color(ui::blend(c.foreground.opacity(0.8), c.foreground, warm)).child(label))
            .when(fresh && !ui::narrow(), |d| d.child(ui::kbd(ui::chord("secondary-n"), &c)))
            .when(count > 0, |d| d.child(row().h(px(18.)).px(px(6.)).rounded(px(6.)).bg(c.tint.opacity(0.14)).text_color(c.tint).text_size(px(11.5)).font_weight(FontWeight::SEMIBOLD).child(crate::motion::rolling((ElementId::from(label), "count"), &count.to_string(), 18., window, cx))))
    }

    /// The way to the thread graph, beside the name of what it shows, with how many are at work.
    fn graph(running: usize, cx: &App) -> ui::Button {
        let c = colors(cx);
        let here = cx.try_global::<dock::Current>().is_some_and(|d| d.0.read(cx).route() == Some(&Route::Graph));
        ui::Button::new("graph")
            .look(Look::Ghost)
            .dim(Dim::Xs)
            .glyph(i!("network"))
            .alive()
            .tip(if running > 0 { format!("Thread graph, {running} at work") } else { "Thread graph".into() })
            .ml(px(4.))
            .px(px(5.))
            .when(here, |b| b.tint(c.tint).bg(c.tint.opacity(0.12)))
            .when(running > 0, |b| b.content(div().text_size(px(11.5)).font_weight(FontWeight::SEMIBOLD).text_color(c.tint).child(running.to_string())))
            .on_click(|e, window, cx| {
                go(Route::Graph, e, window, cx);
                follow(e, window, cx);
            })
            .on_mouse_down(MouseButton::Middle, |_, window, cx| dock::navigate(Route::Graph, true, window, cx))
            .context(|menu, _, _| float::opens(menu, Route::Graph))
    }

    /// What a thread or a run is folded by: kept only where it is not how it comes.
    fn fold(kind: &'static str, id: &str, folded: bool, cx: &mut App) {
        let usual = kind == "run";
        let name = format!("{kind}:{id}");
        prefs::update(cx, |p| {
            if folded == usual { p.folds.remove(&name) } else { p.folds.insert(name, folded) };
        });
    }

    /// How much further in what a thread started stands, for its line to come down from the middle of a tile.
    fn inset(cx: &App) -> f32 {
        let look = prefs::get(cx).row_look;
        if look.double() && look.tile { 8. } else { 0. }
    }

    /// The line down the side of what a thread started.
    fn stem(depth: u8, inset: f32, c: &Colors) -> Vec<Div> {
        (0..depth).map(|n| div().absolute().top_0().bottom_0().left(px(24. + inset + 16. * n as f32)).w(px(1.)).bg(c.foreground.opacity(0.09))).collect()
    }

    fn run(&self, id: &str, name: &str, steps: &[String], folded: bool, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let shared = store(cx);
        let s = shared.read(cx);
        let states: Vec<Activity> = steps.iter().filter_map(|id| s.session(id)).map(|t| s.activity(t, cx)).collect();
        let any = |a: Activity| states.contains(&a);
        let (waits, runs) = (any(Activity::Waiting), any(Activity::Running) || any(Activity::Background) || any(Activity::Opening));
        let failed = !waits && any(Activity::Failed);
        let tone = if waits { c.warning } else if failed { c.destructive } else { c.foreground.opacity(if runs { 1. } else { 0.72 }) };
        let own: SharedString = format!("run-{id}").into();
        let (over, lit) = self.marked(&own);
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
            .when(lit, |d| d.aria_active_descendant().shadow(ui::ring_in(&c)))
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
        let inset = Self::inset(cx);
        div().relative().children(Self::stem(1, inset, &c)).pl(px(26. + inset)).pr(px(8.)).pb(crate::theme::fit(1., 2.)).child(line).into_any_element()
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
        let look = p.row_look;
        // What a thread started stays on one line under it.
        let double = look.double() && !sub;
        let doing = if trash { None } else { thread_row::tone(store, s, cx) };
        let loud = thread_row::loud(doing, &c);
        let age = (if sub { p.sub_ages } else { p.sidebar_ages }).then(|| time::age(s.activity_at()));
        let art = store.agent(&s.agent_id).map_or("", |a| a.icon.as_str());
        let mark = if double { ui::agent_mark(art, 16., loud.unwrap_or(if active { c.foreground } else { c.muted_fg })) } else { ui::agent_mark(art, if sub { 14. } else { 15. }, tone) };
        // A row under another is in its project already. One whose project is not known keeps the room, so
        // every name starts at the same place.
        let mark = if double {
            thread_row::tile(mark, loud, look, &c).into_any_element()
        } else if p.sidebar_projects && !sub {
            let face = store.project(&s.project_id).is_some().then(|| ui::project_face(&s.project_id, 15., cx));
            row().flex_shrink_0().child(mark).child(div().ml(px(-4.)).flex_shrink_0().size(px(15.)).children(face)).into_any_element()
        } else {
            mark
        };
        let kin = (sub && p.sub_marks).then(|| icon(if s.child_kind.as_deref() == Some("workflow") { i!("workflow") } else { i!("users") }, 13., c.muted_fg));
        let title: SharedString = s.title.clone().into();
        let tags = if trash { Vec::new() } else { tags_of(s, cx) };
        let queued = if trash { 0 } else { store.queued(s) };
        let waiting = (queued > 0).then(|| format!("{} queued", ui::plural(queued, "message")));
        let behind = !trash && state == Activity::Background;
        // The project is not said again under its own name, over this group or over the whole list.
        let headed = double && (crate::project_rail::scope(store, cx).is_some() || matches!(self.entries[..place.min(self.entries.len())].iter().rfind(|e| matches!(e, Entry::Heading(..))), Some(Entry::Heading(_, Some(own))) if *own == s.project_id));
        let home = store.project(&s.project_id).filter(|_| double && look.project && !headed);
        let detail = if double { thread_row::about(s, home.map(|p| p.name.as_str()), look) } else { String::new() };
        let says = if double { doing.map(thread_row::word) } else { behind.then_some("working in the background") };
        let spoken: SharedString = std::iter::once(s.title.as_str()).chain(says).chain(waiting.as_deref()).chain((!detail.is_empty()).then_some(detail.as_str())).chain(tags.iter().map(|t| t.title.as_str())).collect::<Vec<_>>().join(", ").into();
        // What it wears beside its name, or with two lines at the end of the second.
        let mut notes: Vec<AnyElement> = Vec::new();
        notes.extend(s.aside_quote.is_some().then(|| badge("Aside", c.lift, c.muted_fg).into_any_element()));
        notes.extend(waiting.map(|says| {
            row()
                .id(SharedString::from(format!("queued-{id}")))
                .flex_shrink_0()
                .h(px(18.))
                .px(px(6.))
                .gap(px(4.))
                .rounded_full()
                .bg(c.lift)
                .text_size(px(11.))
                .text_color(c.muted_fg)
                .tooltip(ui::tip_of(says))
                .child(icon(i!("list-ordered"), 11., c.muted_fg))
                .child(queued.to_string())
                .into_any_element()
        }));
        notes.extend(Self::marks(id, &tags, &c).map(IntoElement::into_any_element));
        let name = if double {
            let says = Says {
                key: SharedString::from(format!("row-{id}")).into(),
                title: title.clone(),
                // The tile and the words under it have the colour of what is wrong.
                ink: if waits || failed { c.foreground } else { tone },
                strong: unread || active,
                struck: trash,
                copy: 0,
                state: doing.map(|tone| (tone, thread_row::word(tone).into())),
                project: home.map(|p| p.id.clone()),
                detail,
                notes: std::mem::take(&mut notes),
            };
            says.draw(&c, cx).into_any_element()
        } else if matches!(state, Activity::Running | Activity::Opening) {
            ui::shimmer(SharedString::from(format!("row-{id}")), title.clone(), tone).into_any_element()
        } else {
            div().truncate().text_color(tone).when(unread || active, |d| d.font_weight(FontWeight::MEDIUM)).when(trash, |d| d.line_through()).child(title.clone()).into_any_element()
        };
        // Its words say it runs, waits or failed. A dot is only for what nobody has read, and a ring for what
        // works on in the background. With two lines the second says all of it.
        let dot = (unread && !trash && !waits && !failed && !sub && !double).then(|| div().flex_shrink_0().size(px(6.)).rounded_full().bg(c.tint));
        let turn = folded.map(|folded| {
            let own = id.to_string();
            key(SharedString::from(format!("fold-{id}")), if folded { i!("chevron-right") } else { i!("chevron-down") }, if folded { "Show what it started" } else { "Fold what it started" }).skip().dim(Dim::Xs).size(px(20.)).mr(px(-6.)).on_click(cx.listener(move |_, _, _, cx| {
                Self::fold("thread", &own, !folded, cx);
                cx.notify();
            }))
        });
        let session = s.clone();
        let menu = move |menu: Menu, _: &mut Window, _: &mut App| thread_menu(menu, &session);
        let route = Route::Thread(id.to_string());
        let middle = route.clone();
        let own: SharedString = id.to_string().into();
        let (over, lit) = self.marked(&own);
        // Under the pointer or under the arrows, it shows what can be done with it.
        let bare = over || lit;
        let line = row()
            .id(SharedString::from(format!("thread-{id}")))
            .role(Role::Link)
            .aria_label(spoken)
            .group("thread")
            .relative()
            .h(if double { thread_row::tall() } else if sub { crate::theme::fit(30., 34.) } else { crate::theme::fit(32., 36.) })
            .w_full()
            .px(px(if double { 8. } else { 10. }))
            .gap(px(if double { 10. } else if sub { 7. } else { 9. }))
            .rounded(px(10.))
            .text_size(if sub { crate::theme::fit(13., 13.5) } else { crate::theme::fit(13.5, 14.) })
            .cursor_pointer()
            .when(waits && !double, |d| d.bg(c.warning.opacity(0.1)))
            .when(failed && !double, |d| d.bg(c.destructive.opacity(0.08)))
            .when(active, |d| d.child(self.on.mark(&own)))
            .when(over && !active, |d| d.child(self.over.mark(&own)))
            .when(lit, |d| d.aria_active_descendant().shadow(ui::ring_in(&c)))
            .on_hover(cx.listener(move |this, on: &bool, _, cx| this.hover(&own, *on, cx)))
            .on_click(move |event, window, cx| go(route.clone(), event, window, cx))
            .on_mouse_down(MouseButton::Middle, move |_, window, cx| dock::navigate(middle.clone(), true, window, cx))
            .child(mark)
            .children(kin)
            .child(div().flex_1().min_w_0().child(name))
            .children(notes)
            .when(behind && !double, |d| d.child(div().id(SharedString::from(format!("behind-{id}"))).flex_shrink_0().p(px(3.)).tooltip(ui::tip_of("Working in the background")).child(ui::behind(8., c.tint))))
            .children(dot)
            .when_some(age.filter(|_| !bare), |d, age| d.child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(age)))
            .when(bare, |d| d.child(div().mr(px(-5.)).child(key(SharedString::from(format!("menu-{id}")), i!("ellipsis"), "Thread actions").skip().dim(Dim::Xs).size(px(22.)).menu_from(From::TopRight, menu.clone()))))
            .children(turn)
            .context(menu);
        let inset = Self::inset(cx);
        div().relative().children(Self::stem(depth, inset, &c)).pl(px(if sub { 10. + inset + 16. * depth as f32 } else { 8. })).pr(px(8.)).pb(crate::theme::fit(1., 2.)).child(crate::motion::shared(("thread-row", id), place, line)).into_any_element()
    }

    /// Threads that are not known yet, each where `thread` will draw one.
    fn coming(&self, count: usize, c: &Colors) -> Div {
        let rows = if self.double { coming::doubles("thread-coming", count, thread_row::tall(), c) } else { coming::names("thread-coming", count, crate::theme::fit(32., 36.), c) };
        col().px(px(8.)).gap(crate::theme::fit(1., 2.)).children(rows)
    }

    fn entry(&self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        match self.entries.get(index).cloned() {
            Some(Entry::Heading(label, project)) => row()
                .id(SharedString::from(format!("heading-{}", project.as_deref().unwrap_or(&label))))
                .role(Role::Heading)
                .aria_label(label.clone())
                .relative()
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
                .when_some(project.clone(), |d, id| d.context(move |menu, _, _| project_menu(menu, &id)))
                .when_some(project, |d, id| {
                    let open = id.clone();
                    let lit = self.marked(&format!("project-{id}").into()).1;
                    // Round the words and their keys, and not round the room over them.
                    let ring = || div().absolute().top(px(if index == 0 { 1. } else { 9. })).bottom(px(1.)).left(px(8.)).right(px(8.)).rounded(px(10.)).shadow(ui::ring_in(&c));
                    d.when(lit, |d| d.aria_active_descendant().child(ring())).child(
                        row()
                            .opacity(if lit { 1. } else { ui::resting() })
                            .group_hover("heading", |s| s.opacity(1.))
                            .child(key(SharedString::from(format!("open-{id}")), i!("folder-open"), "Open project").skip().dim(Dim::Xs).on_click(move |e, window, cx| go(Route::Project(open.clone()), e, window, cx)))
                            .child(key(SharedString::from(format!("new-{id}")), i!("plus"), "New thread here").skip().dim(Dim::Xs).on_click(move |_, window, cx| start_thread(Some(&id), window, cx))),
                    )
                })
                .into_any_element(),
            Some(Entry::Thread(id, depth, folded)) => self.thread(&id, depth, folded, index, cx),
            Some(Entry::Run { id, name, steps, folded }) => self.run(&id, &name, &steps, folded, cx),
            Some(Entry::Blank(text)) => div().px(px(20.)).py(px(8.)).text_size(px(12.)).text_color(c.muted_fg).child(text).into_any_element(),
            Some(Entry::Coming) => col().child(row().h(px(30.)).px(px(18.)).child(ui::skeleton("period-coming", 56., 10., &c))).child(self.coming(9, &c)).into_any_element(),
            Some(Entry::More) => {
                store(cx).update(cx, |store, cx| store.load_more(cx));
                self.coming(3, &c).into_any_element()
            }
            None => Empty.into_any_element(),
        }
    }
}

/// The keyboard goes into the page in front, once whatever was asked for is there.
pub(crate) fn into_page(window: &mut Window, cx: &mut App) {
    dock::soon(window, cx, |dock, window, cx| {
        let pane = dock.focused;
        dock.enter(pane, window, cx);
    });
}

/// The keyboard goes along to what was opened, if it was a key that opened it.
pub(crate) fn follow(event: &ClickEvent, window: &mut Window, cx: &mut App) {
    if event.is_keyboard() {
        into_page(window, cx);
    }
}

/// Back to the page. A phone's drawer lies over it.
pub(crate) fn leave(window: &mut Window, cx: &mut App) {
    if ui::narrow() && let Some(dock) = cx.try_global::<dock::Current>().map(|d| d.0.clone()) {
        dock.update(cx, |_, cx| cx.emit(dock::DockEvent::ToggleSidebar));
    }
    into_page(window, cx);
}

/// Open what the arrows are on.
pub(crate) fn visit(route: Route, fresh: bool, window: &mut Window, cx: &mut App) {
    dock::pick(route, fresh, window, cx);
    into_page(window, cx);
}

/// The places at the top of the sidebar.
fn places(p: &prefs::Prefs, signals: bool) -> Vec<(Glyph, &'static str, Route)> {
    let mut all = vec![(i!("message-square-plus"), "New thread", Route::NewTab)];
    if p.sidebar_places {
        all.push((i!("square-kanban"), "Tasks", Route::Board(None)));
        if signals {
            all.push((i!("radio-tower"), "Signals", Route::Signals(None)));
        }
    }
    // The rail has this one, and at its foot the settings and the projects.
    if !p.project_rail {
        all.push((i!("bell"), "Inbox", Route::Inbox));
    }
    all
}

/// What one of the places has to count: the notices nobody has read, the tasks not done, the signals
/// that are on. Nothing where the server has not said yet.
pub fn place_count(route: &Route, cx: &App) -> usize {
    match route {
        Route::Inbox => fetch("/api/notifications", cx).and_then(|v| v["unread"].as_u64()).unwrap_or(0) as usize,
        Route::Board(_) => crate::board::open_tasks(cx),
        Route::Signals(_) => fetch("/api/signals", cx).map_or(0, |v| v["signals"].as_array().into_iter().flatten().filter(|s| s["status"] == "active").count()),
        _ => 0,
    }
}

/// Where one of the places leads, or a line of the settings that is no group of them.
fn route_of(id: &str) -> Option<Route> {
    match id.strip_prefix("set-") {
        Some(section) => (section == crate::settings::OVERVIEW || crate::settings::sections().any(|(id, ..)| id == section)).then(|| Route::Settings(section.into())),
        None => places(&prefs::Prefs::default(), true).into_iter().find(|(_, name, _)| *name == id).map(|(.., route)| route),
    }
}

/// What can be done with a project, wherever its name or its mark stands.
pub fn project_menu(menu: Menu, id: &str) -> Menu {
    let (start, open) = (id.to_string(), id.to_string());
    let menu = menu
        .item(Item::new("New thread here").glyph(i!("plus")).on_click(move |_, window, cx| start_thread(Some(&start), window, cx)))
        .item(Item::new("Open page").glyph(i!("folder-open")).on_click(move |_, window, cx| dock::navigate(Route::Project(open.clone()), false, window, cx)))
        .separator();
    float::opens(menu, Route::Project(id.into()))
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
pub fn sheet(glyph: Glyph, tone: Hsla, title: &'static str, c: &crate::theme::Colors) -> Div {
    col().gap(px(14.)).child(ui::heading(glyph, tone, title, c))
}

pub fn keys(verb: &'static str, look: Look, submit: impl Fn(&mut Window, &mut App) + 'static) -> Div {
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
        let tags = fetch(TAGS, cx);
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
        let shape = || {
            col().children((0..3usize).map(|n| {
                let bar = |k: usize, w: f32, h: f32| ui::skeleton(("tag-coming", n * 3 + k), w, h, &c);
                row().h(px(52.)).gap(px(10.)).child(col().flex_1().min_w_0().gap(px(8.)).child(bar(0, 70. + 18. * n as f32, 12.)).child(bar(1, 230. - 30. * n as f32, 10.))).child(div().flex_shrink_0().child(bar(2, 32., 18.)))
            }))
        };
        sheet(i!("tag"), c.tint, "Tags", &c)
            .child(if tags.is_none() { waiting(TAGS, shape(), &c, cx) } else { col().children(lines).into_any_element() })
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
    let look = p.row_look;
    let shapes = [Rows::Line, Rows::Double];
    let menu = menu
        .separator()
        .choice(Some(i!("rows-2")), "Rows", vec!["One line".into(), "Two lines".into()], shapes.iter().position(|r| *r == look.rows), move |n, _, cx| prefs::update(cx, |p| p.row_look.rows = shapes[n]));
    // One line has room for the project's mark alone, and two for its name and the model's.
    let menu = if look.double() {
        menu.item(Item::new("Marks on tiles").glyph(i!("square")).switch(look.tile).on_click(|_, _, cx| prefs::update(cx, |p| p.row_look.tile = !p.row_look.tile)))
            .item(Item::new("Project").glyph(i!("folder")).switch(look.project).on_click(|_, _, cx| prefs::update(cx, |p| p.row_look.project = !p.row_look.project)))
            .item(Item::new("Model").glyph(i!("cpu")).switch(look.model).on_click(|_, _, cx| prefs::update(cx, |p| p.row_look.model = !p.row_look.model)))
    } else {
        menu.item(Item::new("Project marks").glyph(i!("folder")).switch(p.sidebar_projects).on_click(|_, _, cx| prefs::update(cx, |p| p.sidebar_projects = !p.sidebar_projects)))
    };
    menu.separator()
        .choice(Some(i!("layers")), "Group", vec!["Date".into(), "Project".into(), "Tag".into()], groups.iter().position(|g| *g == p.sidebar_group), move |n, _, cx| prefs::update(cx, |p| p.sidebar_group = groups[n]))
        .choice(Some(i!("sort-descending")), "Sort", vec!["Recent".into(), "New".into(), "A-Z".into()], sorts.iter().position(|s| *s == p.sidebar_sort), move |n, _, cx| prefs::update(cx, |p| p.sidebar_sort = sorts[n]))
        .separator()
        .item(Item::new("Ages").glyph(i!("clock")).switch(p.sidebar_ages).on_click(|_, _, cx| prefs::update(cx, |p| p.sidebar_ages = !p.sidebar_ages)))
        .choice(Some(i!("list-tree")), "Sub threads", vec!["All".into(), "At work".into(), "Hidden".into()], [Subs::All, Subs::Active, Subs::Hidden].iter().position(|s| *s == p.sidebar_subs), |n, _, cx| prefs::update(cx, |p| p.sidebar_subs = [Subs::All, Subs::Active, Subs::Hidden][n]))
        .item(Item::new("Marks on sub threads").glyph(i!("users")).switch(p.sub_marks).on_click(|_, _, cx| prefs::update(cx, |p| p.sub_marks = !p.sub_marks)))
        .item(Item::new("Ages on sub threads").glyph(i!("clock")).switch(p.sub_ages).on_click(|_, _, cx| prefs::update(cx, |p| p.sub_ages = !p.sub_ages)))
        .item(Item::new("Project rail").glyph(i!("panel-left")).switch(p.project_rail).on_click(|_, _, cx| prefs::update(cx, |p| p.project_rail = !p.project_rail)))
        .item(Item::new("Places").glyph(i!("layout-grid")).switch(p.sidebar_places).on_click(|_, _, cx| prefs::update(cx, |p| p.sidebar_places = !p.sidebar_places)))
}

impl Sidebar {
    /// Turn to the sections of the settings, or back to the threads.
    pub fn show_settings(&mut self, on: bool, cx: &mut Context<Self>) {
        self.settings = on;
        cx.notify();
    }

    pub fn in_settings(&self) -> bool {
        self.settings
    }

    /// One row of the settings menu: a section, a group of them, or the way back.
    fn place(&self, id: &'static str, glyph: Glyph, label: &'static str, active: bool, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let c = colors(cx);
        let own: SharedString = format!("set-{id}").into();
        let over = self.under.as_ref() == Some(&own) && !active;
        let warm = crate::motion::follow((ElementId::from(own.clone()), "warm"), if active || over { 1. } else { 0. }, crate::motion::QUICK, window, cx).clamp(0., 1.);
        let mark = alive::icon((ElementId::from(own.clone()), "mark"), glyph, 16., ui::blend(c.muted_fg, c.foreground, warm), active || over, window, cx);
        row()
            .id(own.clone())
            .when_some(self.rows.keys(&own), |d, keys| d.track_focus(keys))
            .rounded(px(10.))
            .focus_visible(|s| s.shadow(ui::ring_in(&c)))
            .children(self.rows.seen(&own))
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
            .on_click(move |e, window, cx| {
                go(route.clone(), e, window, cx);
                follow(e, window, cx);
            })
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
        let mut ids = vec![SharedString::from("set-back"), SharedString::from(format!("set-{}", crate::settings::OVERVIEW))];
        let mut home = format!("set-{}", front.as_deref().unwrap_or(crate::settings::OVERVIEW));
        for (title, _, list) in crate::settings::groups() {
            ids.push(SharedString::from(format!("set-{title}")));
            if !prefs::get(cx).folds.get(&fold(title)).copied().unwrap_or(true) {
                ids.extend(list.iter().map(|(id, ..)| SharedString::from(format!("set-{id}"))));
            } else if holds(&list) {
                home = format!("set-{title}");
            }
        }
        self.rows.lay(ids, Some(home.as_str()), Some(&self.sections_at), window, cx);
        let back = self.place("back", i!("arrow-left"), "Back to threads", false, window, cx).text_color(c.muted_fg).on_click(cx.listener(|this, e: &ClickEvent, window, cx| {
            this.show_settings(false, cx);
            if e.is_keyboard() {
                this.take_focus(window, cx);
            }
        }));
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
            .on_key_down(cx.listener(Self::walk))
            .child(col().px(px(8.)).pt(px(8.)).gap(px(1.)).child(back).child(top))
            .child(div().id("sections").flex_1().min_h_0().overflow_y_scroll().track_scroll(&self.sections_at).px(px(8.)).pt(px(10.)).pb(px(16.)).child(col().gap(px(1.)).children(blocks)))
            .into_any_element()
    }

    /// Which space the list keeps to, and which tag.
    fn space_menu(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let c = colors(cx);
        let p = prefs::get(cx);
        let on = !p.space.is_empty() || !p.sidebar_tag.is_empty();
        // Asked for while the sidebar is drawn, so the lists are there when the menu opens.
        const SPACES: &str = "/api/spaces";
        let read = |path: &str, name: &str, cx: &mut App| -> Vec<(String, String)> { fetch(path, cx).iter().flat_map(|v| v.as_array().cloned().unwrap_or_default()).map(|r| (r["id"].as_str().unwrap_or_default().to_string(), r[name].as_str().unwrap_or_default().to_string())).collect() };
        read(SPACES, "name", cx);
        read(TAGS, "title", cx);
        key("spaces", i!("boxes"), "Spaces and tags").alive().when(on, |b| b.tint(c.tint)).menu_from(From::BottomLeft, move |menu, _, cx| {
            let (spaces, tags) = (read(SPACES, "name", cx), read(TAGS, "title", cx));
            let out = |path: &str| fetch(path, cx).is_none() && failed(path, cx).is_none();
            let (no_spaces, no_tags) = (out(SPACES), out(TAGS));
            let p = prefs::get(cx).clone();
            let space = |name: String, id: String, on: bool| Item::new(name).glyph(i!("boxes")).checked(on).on_click(move |_, _, cx| prefs::update(cx, |p| p.space = id.clone()));
            let tag = |name: String, id: String, on: bool| Item::new(name).glyph(i!("tag")).checked(on).on_click(move |_, _, cx| prefs::update(cx, |p| p.sidebar_tag = id.clone()));
            let mut menu = menu.label("Space").item(space("All spaces".into(), String::new(), p.space.is_empty()));
            for (id, name) in &spaces {
                menu = menu.item(space(name.clone(), id.clone(), *id == p.space));
            }
            if no_spaces {
                menu = menu.item(Item::new("Your spaces").glyph(i!("boxes")).waiting());
            }
            menu = menu.separator().label("Tag").item(tag("Any tag".into(), String::new(), p.sidebar_tag.is_empty()));
            for (id, name) in tags.iter().filter(|(id, _)| !matches!(id.as_str(), "deleted" | "hidden" | "closed")) {
                menu = menu.item(tag(name.clone(), id.clone(), *id == p.sidebar_tag));
            }
            if no_tags {
                menu = menu.item(Item::new("Your tags").glyph(i!("tag")).waiting());
            }
            menu.separator().item(Item::new("Edit spaces").glyph(i!("settings-2")).on_click(|_, window, cx| dock::navigate(Route::Settings("spaces".into()), false, window, cx)))
        })
    }
}

impl Render for Sidebar {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let looking = store(cx).read(cx).looking_at.clone();
        let mut moved = false;
        if std::mem::take(&mut self.stale) {
            let next = self.derive(cx);
            moved = next != self.entries;
            if moved {
                // Only what moved is measured again, so the list holds its place under a refresh.
                let same = next.iter().zip(&self.entries).take_while(|(a, b)| a == b).count();
                self.list.splice(same..self.entries.len(), next.len() - same);
                self.entries = next;
            }
            self.counts = Self::count(cx);
        }
        // What is out of sight is as tall as it was until it is measured again.
        let double = prefs::get(cx).row_look.double();
        if std::mem::replace(&mut self.double, double) != double {
            self.list.remeasure();
        }
        // The arrows start from the thread in front.
        if looking != self.read {
            let there = looking.as_ref().is_some_and(|id| self.entries.iter().any(|e| matches!(e, Entry::Thread(own, ..) if own == id)));
            if there {
                self.at = looking.clone().map(SharedString::from);
                moved = true;
            }
            if there || looking.is_none() {
                self.read = looking;
            }
        }
        if moved {
            self.mend();
        }
        let (had, by_key) = (std::mem::replace(&mut self.had, self.keys.is_focused(window)), window.last_input_was_keyboard());
        if self.had && !had && by_key && let Some(n) = self.index() {
            self.reveal(n);
        }
        self.lit = self.at.clone().filter(|_| self.had && by_key);
        let full = self.entries.iter().any(Entry::stops);
        let Counts { unread, running } = self.counts;
        let shared = store(cx);
        let s = shared.read(cx);
        let signals = s.has("signals");
        let version = s.version.clone();
        let scope = crate::project_rail::scope(s, cx).map(|p| (p.id.clone(), p.name.clone()));
        let servers: Vec<(String, String, bool)> = s.servers.iter().map(|x| (x.id.clone(), x.name.clone(), s.server().is_some_and(|a| a.id == x.id))).collect();
        let offline = matches!(s.connection, Connection::Offline(_));
        let p = prefs::get(cx).clone();
        let filter = p.sidebar_filter;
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
            .focusable()
            .tab_stop(true)
            .focus_visible(|s| s.shadow(ui::ring_in(&c)))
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
        let down = cx.listener(|this, _: &input::MoveDown, window, cx| {
            cx.stop_propagation();
            this.descend(window, cx);
        });
        let away = cx.listener(|this, _: &input::Escape, window, cx| {
            cx.stop_propagation();
            this.unfilter(window, cx);
            this.keys.focus(window, cx);
        });
        let filter_open = ui::fold("filter-box", searching, window, cx, move |_, _| div().px(px(8.)).pb(px(6.)).capture_action(down).capture_action(away).child(Input::new(&query).cleanable(true)).into_any_element());
        let lost = ui::fold("offline", offline, window, cx, |_, _| {
            row().mx(px(8.)).mb(px(6.)).px(px(12.)).py(px(8.)).gap(px(9.)).rounded(px(10.)).bg(c.warning.opacity(0.12)).text_size(px(12.5)).child(ui::beat("offline-dot", 7., c.warning)).child("Reconnecting to the server...").into_any_element()
        });
        let all = places(&p, signals);
        if !self.settings {
            self.rows.lay(all.iter().map(|(_, label, _)| SharedString::from(*label)).collect(), None, None, window, cx);
        }
        let mut nav = col().flex_shrink_0().px(px(8.)).pt(px(8.)).gap(px(1.)).on_key_down(cx.listener(Self::walk));
        for (glyph, label, route) in all {
            let count = place_count(&route, cx);
            nav = nav.child(self.nav(glyph, label, route, count, window, cx));
        }
        let sections = self.settings.then(|| self.sections(window, cx));
        let settings = self.settings;
        col()
            .key_context("Sidebar")
            .track_focus(&self.focus)
            .on_key_down(|e: &KeyDownEvent, window, cx| {
                if e.keystroke.key == "escape" && !e.keystroke.modifiers.modified() {
                    cx.stop_propagation();
                    leave(window, cx);
                }
            })
            .relative()
            .size_full()
            .bg(c.chrome)
            .when(!p.floating && !ui::narrow(), |d| d.border_r_1().border_color(c.border))
            // Under every row there is, so it can go from any of them to any other.
            .child(self.over.ground(Ground::new(c.hover, 10.)))
            .child(self.on.ground(Ground::new(c.foreground.opacity(if c.dark { 0.1 } else { 0.07 }), 10.).line(if double { c.foreground.opacity(if c.dark { 0.13 } else { 0.1 }) } else { transparent_black() })))
            .child(
                row()
                    .h(crate::tabs::strip_h(cx))
                    .pt(crate::tabs::air(cx))
                    .pb(crate::tabs::air(cx) / 2.)
                    .flex_shrink_0()
                    .px(px(16.))
                    .gap(px(8.))
                    // The rail has the sign at its own top.
                    .when(!p.project_rail, |d| d.child(icon(i!("daedalus"), 17., c.tint)))
                    .child(div().id("home").role(Role::Link).aria_label("Home").focusable().tab_stop(true).rounded(px(6.)).focus_visible(|s| s.shadow(ui::ring(&c))).cursor_pointer().font_family(SCRIPT).text_size(px(20.)).line_height(px(24.)).child("Daedalus").on_click(|e, window, cx| {
                        go(Route::NewTab, e, window, cx);
                        follow(e, window, cx);
                    }))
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
                    .child(div().text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).min_w_0().truncate().child(scope.as_ref().map_or("Threads".to_string(), |(_, name)| name.clone())))
                    .child(Self::graph(running, cx))
                    .when(unread > 0, |d| {
                        d.child(
                            row().id("unread").role(Role::Button).aria_label("Unread threads only").aria_toggled((filter == Filter::Unread).into()).focusable().tab_stop(true).focus_visible(|s| s.shadow(ui::ring(&c))).ml(px(6.)).h(px(18.)).px(px(6.)).rounded(px(6.)).cursor_pointer().bg(c.tint.opacity(if filter == Filter::Unread { 0.26 } else { 0.14 })).text_color(c.tint).text_size(px(11.5)).font_weight(FontWeight::SEMIBOLD)
                                .child(crate::motion::rolling("unread-count", &unread.to_string(), 18., window, cx))
                                .child(" new")
                                .on_click(move |_, _, cx| prefs::update(cx, |p| p.sidebar_filter = if filter == Filter::Unread { Filter::All } else { Filter::Unread })),
                        )
                    })
                    .child(div().flex_1())
                    .when_some(scope, |d, (id, _)| d.child(key("scope-new", i!("plus"), "New thread in this project").dim(Dim::Xs).on_click(move |e, window, cx| {
                        start_thread(Some(&id), window, cx);
                        follow(e, window, cx);
                    })))
                    .child(key("filter", if searching { i!("x") } else { i!("search") }, "Filter threads").dim(Dim::Xs).on_click(cx.listener(|this, _, window, cx| {
                        if this.searching {
                            this.unfilter(window, cx);
                        } else {
                            this.search(window, cx);
                        }
                    })))
                    .child(crate::refresh::key("refresh", cx).dim(Dim::Xs))
                    .child(key("view", i!("list-filter"), "Sort and filter threads").dim(Dim::Xs).when(filter != Filter::All, |b| b.tint(c.tint)).menu_from(From::TopRight, |menu, _, cx| view_menu(menu, cx))),
            )
            .children(filter_open)
            .child(
                div()
                    .id("threads")
                    .role(Role::List)
                    .aria_label("Threads")
                    .track_focus(&self.keys.clone().tab_stop(full))
                    // With no line in it to wear the ring it wears it itself.
                    .when(!full, |d| d.focus_visible(|s| s.shadow(ui::ring_in(&c))))
                    .on_key_down(cx.listener(Self::keyed))
                    .flex_1()
                    .min_h_0()
                    .pt(px(2.))
                    .child(crate::refresh::pulled("pull", list(self.list.clone(), move |n, _, cx| this.update(cx, |this, cx| this.entry(n, cx))).size_full())),
            ))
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
                    .when(!p.project_rail, |d| d.child(key("projects", i!("folder"), "Projects").alive().on_click(|e, window, cx| {
                        go(Route::Settings("projects".into()), e, window, cx);
                        follow(e, window, cx);
                    }))
                    .child(key("settings", i!("settings"), if settings { "Back to threads" } else { "Settings" }).alive().when(settings, |b| b.tint(c.tint)).on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                        this.show_settings(!settings, cx);
                        if !settings {
                            if e.is_keyboard() {
                                this.take_focus(window, cx);
                            }
                            let event = e.clone();
                            window.defer(cx, move |window, cx| go(Route::Settings(crate::settings::OVERVIEW.into()), &event, window, cx));
                        }
                    })))),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_line_leads_out_to_what_it_stands_under() {
        let thread = |id: &str, depth, folded| Entry::Thread(id.into(), depth, folded);
        let run = |folded| Entry::Run { id: "r".into(), name: "Run".into(), steps: vec!["s".into()], folded };
        let list = [
            Entry::Heading("Pinned".into(), None),
            thread("a", 0, None),
            Entry::Heading("Shop".into(), Some("shop".into())),
            thread("b", 0, Some(false)),
            thread("kid", 1, None),
            run(false),
            thread("s", 2, None),
            thread("c", 0, None),
        ];
        // The name of a time has nothing to press, so the arrows do not go there.
        assert_eq!([0, 1, 2, 3, 4, 5, 6, 7, 8].map(|at| parent(&list, at)), [None, None, None, Some(2), Some(3), Some(3), Some(5), Some(2), None]);
        // One that is gone leaves them on what took its place, and at the end on the last there is.
        assert_eq!([0, 1, 2, 7, 8, 20].map(|near| nearest(&list, near)), [Some(1), Some(1), Some(2), Some(7), Some(7), Some(7)]);
        assert_eq!((nearest(&list[..1], 0), nearest(&[], 3)), (None, None));
    }

    #[test]
    fn a_row_moves_no_further_than_into_sight() {
        assert_eq!(nudge((100., 130.), (50., 400.)), 0.);
        assert_eq!(nudge((40., 70.), (50., 400.)), 18.);
        assert_eq!(nudge((390., 420.), (50., 400.)), -28.);
    }

    #[test]
    fn every_place_and_section_can_be_opened_in_a_new_tab() {
        assert_eq!(route_of("Inbox"), Some(Route::Inbox));
        assert_eq!(route_of(&format!("set-{}", crate::settings::OVERVIEW)), Some(Route::Settings(crate::settings::OVERVIEW.into())));
        assert_eq!((route_of("set-back"), route_of("set-nothing")), (None, None));
        for (id, ..) in crate::settings::sections() {
            assert_eq!(route_of(&format!("set-{id}")), Some(Route::Settings(id.into())));
        }
    }

    /// Two threads, and one that the first of them started.
    fn listed(cx: &mut gpui_kit::TestAppContext) -> (Entity<Sidebar>, &mut gpui_kit::VisualTestContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs { sidebar_subs: Subs::All, ..Default::default() }, cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
            store(cx).update(cx, |s, _| {
                let thread = |id: &str, parent: Option<&str>| Session { id: id.into(), title: id.into(), parent_session_id: parent.map(Into::into), ..Default::default() };
                s.sessions = vec![thread("a", None), thread("b", None), thread("kid", Some("a"))];
                s.listed = Listed::Here;
            });
        });
        let (sidebar, cx) = cx.add_window_view(Sidebar::new);
        cx.run_until_parked();
        cx.update(|window, cx| sidebar.update(cx, |s, cx| s.take_focus(window, cx)));
        cx.run_until_parked();
        (sidebar, cx)
    }

    #[gpui_kit::test]
    fn the_arrows_go_along_the_threads_and_stay_on_theirs(cx: &mut gpui_kit::TestAppContext) {
        let (sidebar, cx) = listed(cx);
        // Left goes out to the thread, then folds it; right unfolds it, then goes in.
        for (key, lands, lines) in [("down", "kid", 3), ("left", "a", 3), ("left", "a", 2), ("right", "a", 3), ("right", "kid", 3), ("end", "b", 3)] {
            cx.simulate_keystrokes(key);
            cx.update(|window, cx| {
                let s = sidebar.read(cx);
                let lines_now = s.entries.iter().filter(|e| e.stops()).count();
                assert_eq!((s.at.as_ref().map(|at| at.to_string()).as_deref(), lines_now), (Some(lands), lines), "{key}");
                assert!(s.has_focus(window, cx) && s.lit == s.at);
            });
        }
        let at = |cx: &mut gpui_kit::VisualTestContext| cx.update(|_, cx| sidebar.read(cx).at.as_ref().map(|at| at.to_string()));
        cx.update(|_, cx| store(cx).update(cx, |s, cx| { s.sessions.reverse(); cx.notify(); }));
        cx.run_until_parked();
        assert_eq!(at(cx).as_deref(), Some("b"));
        // The first of the list now, so what came after it stands there once it is gone.
        cx.update(|_, cx| store(cx).update(cx, |s, cx| { s.sessions.retain(|s| s.id != "b"); cx.notify(); }));
        cx.run_until_parked();
        assert_eq!(at(cx).as_deref(), Some("a"));
    }

    #[gpui_kit::test]
    fn a_thread_takes_two_lines_once_it_is_asked_to(cx: &mut gpui_kit::TestAppContext) {
        let (sidebar, cx) = listed(cx);
        let tall = |id: &str, cx: &mut gpui_kit::VisualTestContext| {
            cx.update(|_, cx| {
                let s = sidebar.read(cx);
                let at = s.entries.iter().position(|e| matches!(e, Entry::Thread(own, ..) if own == id)).unwrap();
                s.list.bounds_for_item(at).unwrap().size.height
            })
        };
        let (one, kid) = (tall("a", cx), tall("kid", cx));
        cx.update(|_, cx| {
            let mut next = prefs::get(cx).clone();
            next.row_look.rows = Rows::Double;
            prefs::pretend(next, cx);
        });
        cx.run_until_parked();
        // What it started keeps to one.
        assert!(tall("a", cx) > one && tall("kid", cx) == kid);
    }

    #[gpui_kit::test]
    fn the_places_are_one_stop_with_the_arrows_inside(cx: &mut gpui_kit::TestAppContext) {
        let (sidebar, cx) = listed(cx);
        cx.update(|window, cx| sidebar.update(cx, |s, cx| s.rows.go("New thread", window, cx)));
        cx.run_until_parked();
        cx.simulate_keystrokes("end");
        cx.update(|_, cx| {
            let rows = &sidebar.read(cx).rows;
            let stops: Vec<String> = rows.spots.iter().filter(|s| s.keys.tab_stop).map(|s| s.id.to_string()).collect();
            assert_eq!(stops, ["Inbox"]);
        });
    }

    #[gpui_kit::test]
    fn the_list_keeps_to_the_project_picked_on_the_rail(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs { project_rail: true, ..Default::default() }, cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let cx = cx.add_empty_window();
        cx.update(|window, cx| {
            store(cx).update(cx, |s, _| {
                s.servers = vec![crate::net::Server { id: "here".into(), name: String::new(), url: String::new(), token: String::new() }];
                s.projects = ["a", "b"].map(|id| crate::wire::Project { id: id.into(), name: id.into(), ..Default::default() }).into();
                s.sessions = ["a", "b"].map(|id| Session { id: format!("in-{id}"), project_id: id.into(), ..Default::default() }).into();
            });
            let sidebar = cx.new(|cx| Sidebar::new(window, cx));
            let listed = |cx: &App| -> Vec<String> { sidebar.read(cx).derive(cx).into_iter().filter_map(|e| if let Entry::Thread(id, ..) = e { Some(id) } else { None }).collect() };
            assert_eq!(listed(cx).len(), 2);
            let mut next = prefs::get(cx).clone();
            next.rail_scope.insert("here".into(), "b".into());
            prefs::pretend(next, cx);
            assert_eq!(listed(cx), ["in-b"]);
        });
    }
}
