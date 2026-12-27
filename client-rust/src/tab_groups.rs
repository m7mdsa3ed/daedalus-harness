//! Tab groups: a run of tabs in one strip, under a name and a colour. What a group is, which tabs are in
//! it, what it goes by and the panel its chip opens are here. The strip draws the rest (`tabs.rs`).
//!
//! A group is its strip's. A tab that goes to another strip leaves it, and it is gone with its last tab.
//! A pinned tab is in none: those stand at the front of the strip, and a run stands in one place.
//! Whatever moves tabs only says which group each is in, and `Pane::mend` puts the runs together.

use crate::{
    chips::press,
    dock::{Dock, Load, Pane, Tab},
    float::{self, From, Item, Menu},
    i, openui,
    prefs::{self, Filing},
    route::Route,
    store::store,
    theme::{self, Colors, colors, px},
    ui::{self, Dim, col, key, row},
};
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde::{Deserialize, Serialize};
use std::rc::Rc;

/// The longest name somebody can give one. Past it the strip is a label with some tabs.
const LONGEST: usize = 40;
/// How many colours that were picked from every hue there is come back as swatches.
const RECENT: usize = 6;
/// What one is shown as when nobody named it and its tabs have nothing in common.
const UNNAMED: &str = "Untitled";
/// Why a tab cannot be taken out of a group that was made by itself.
const KEPT: &str = "A setting keeps it together";
/// What a strip can be filed by.
const FILINGS: [(Filing, &str, &str, ui::Glyph); 3] = [
    (Filing::Project, "Project", "One group for each project", i!("folder-tree")),
    (Filing::Agent, "Agent", "Threads, by the agent they run on", i!("bot")),
    (Filing::Kind, "Kind", "Threads, terminals, files and pages", i!("shapes")),
];
/// How many parts every hue there is comes in.
const STEPS: u16 = 36;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Group {
    #[serde(skip)]
    pub id: u64,
    /// What somebody called it. Empty, it goes by what its tabs have in common.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    /// Its colour, as a hue. Without one it wears the theme's accent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hue: Option<u16>,
    /// Its tabs are put away behind its chip.
    #[serde(default)]
    pub folded: bool,
    /// What it was made for by itself: a project or an agent by its id, or a kind of page. One that somebody
    /// made or named has none, and is let be. It was only ever a project's once, and was kept as that.
    #[serde(default, alias = "project", skip_serializing_if = "Option::is_none")]
    pub filed: Option<String>,
    /// Which of those it is.
    #[serde(default)]
    pub by: Filing,
}

impl Group {
    fn new(id: u64, hue: Option<u16>) -> Self {
        Self { id, name: String::new(), hue, folded: false, filed: None, by: Filing::Project }
    }
}

/// What a strip is drawn of: its tabs, and a chip ahead of each group's run.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Piece {
    Chip(u64),
    Tab(u64),
}

/// A group's colour in this theme.
pub(crate) fn tone(hue: Option<u16>, c: &Colors) -> Hsla {
    hue.map_or(c.tint, |h| openui::hue(f32::from(h), c))
}

/// The colours that are offered by name: the accent, then each of a chart's.
fn palette() -> impl Iterator<Item = (Option<u16>, &'static str)> {
    let names = ["Blue", "Green", "Orange", "Red", "Purple", "Teal", "Olive"];
    std::iter::once((None, "Accent")).chain(openui::HUES.into_iter().zip(names).map(|(hue, name)| (Some(hue as u16), name)))
}

/// The first of them that no group of the strip wears.
fn unworn(groups: &[Group]) -> Option<u16> {
    palette().map(|(hue, _)| hue).find(|hue| groups.iter().all(|g| g.hue != *hue)).flatten()
}

/// The order that has every group in one run, where the first of its tabs stands.
fn gathered(of: &[Option<u64>]) -> Vec<usize> {
    let mut order = Vec::with_capacity(of.len());
    for (n, group) in of.iter().enumerate() {
        if group.is_none() {
            order.push(n);
        } else if !of[..n].contains(group) {
            order.extend((n..of.len()).filter(|k| of[*k] == *group));
        }
    }
    order
}

/// What several tabs of one kind are.
fn several(route: &Route) -> &'static str {
    match route {
        Route::Thread(_) => "Threads",
        Route::Terminal(_) | Route::Shell(..) => "Terminals",
        Route::Browser(_) => "Browsers",
        Route::Board(_) => "Boards",
        Route::Files(..) => "Files",
        _ => "Pages",
    }
}

/// The word that several names all start with, when it is a whole one.
fn lead(names: &[SharedString]) -> Option<String> {
    let word = |name: &SharedString| name.trim().split(|ch: char| ch.is_whitespace() || "-\u{2013}\u{2014}:/|\u{b7}".contains(ch)).next().unwrap_or_default().to_string();
    let first = word(names.first()?);
    let same = names.iter().all(|n| word(n).to_lowercase() == first.to_lowercase());
    (names.len() > 1 && first.chars().count() > 2 && same).then_some(first)
}

// ---- in a strip ----

impl Pane {
    pub fn group(&self, id: u64) -> Option<&Group> {
        self.groups.iter().find(|g| g.id == id)
    }

    /// The tabs of a group, as they stand.
    pub fn run(&self, group: u64) -> impl Iterator<Item = &Tab> {
        self.tabs.iter().filter(move |t| t.group == Some(group))
    }

    /// Whether a tab is in a group that somebody made, and so not to be filed.
    fn made(&self, tab: &Tab) -> bool {
        tab.group.and_then(|g| self.group(g)).is_some_and(|g| g.filed.is_none())
    }

    /// Every group in one run, and none without a tab. The tab in front stays in front.
    pub fn mend(&mut self) {
        let groups = &self.groups;
        for tab in &mut self.tabs {
            let pinned = tab.pinned;
            tab.group = tab.group.filter(|id| !pinned && groups.iter().any(|g| g.id == *id));
        }
        let of: Vec<Option<u64>> = self.tabs.iter().map(|t| t.group).collect();
        self.groups.retain(|g| of.contains(&Some(g.id)));
        let order = gathered(&of);
        if order.is_sorted() {
            return;
        }
        let front = self.front().map(|t| t.id);
        let mut tabs: Vec<Option<Tab>> = std::mem::take(&mut self.tabs).into_iter().map(Some).collect();
        self.tabs = order.into_iter().filter_map(|n| tabs[n].take()).collect();
        self.active = self.tabs.iter().position(|t| Some(t.id) == front).unwrap_or(0);
    }

    /// Where the tab in front is among what the strip was drawn of: itself, or the chip it is folded behind.
    pub fn shown_at(&self) -> Option<usize> {
        let front = self.front()?;
        let chip = front.group.filter(|g| self.group(*g).is_some_and(|g| g.folded));
        let piece = chip.map_or(Piece::Tab(front.id), Piece::Chip);
        self.pieces.borrow().iter().position(|p| *p == piece)
    }

    /// From where to where something of the strip is, as it was last drawn.
    pub fn span(&self, piece: Piece) -> Option<(Pixels, Pixels)> {
        let at = self.pieces.borrow().iter().position(|p| *p == piece)?;
        let (bounds, along) = (self.strip.bounds_for_item(at)?, self.strip.offset().x);
        Some((bounds.left() + along, bounds.right() + along))
    }

    /// The same for a group, from its chip to the last of its tabs.
    fn stretch(&self, group: u64) -> Option<(Pixels, Pixels)> {
        let (left, right) = self.span(Piece::Chip(group))?;
        Some((left, self.run(group).filter_map(|t| self.span(Piece::Tab(t.id))).fold(right, |far, (_, end)| far.max(end))))
    }

    /// The place in the strip that is nearest to a point along it, for what is carried there, and the group
    /// whose run that is in. Only a tab finds a place inside a run, and only in its own: into any other it
    /// goes by name, from its menu, so it is led round it.
    pub fn slot(&self, x: Pixels, load: Load) -> (usize, Option<u64>) {
        let ahead = |(left, right): (Pixels, Pixels)| x < left + (right - left) * 0.5;
        let own = match load {
            Load::Tab(id) => self.tabs.iter().find(|t| t.id == id).and_then(|t| t.group),
            Load::Group(_) => None,
        };
        if own.and_then(|g| self.stretch(g)).is_some_and(|(left, right)| left <= x && x <= right) {
            let mut past = 0;
            for (n, tab) in self.tabs.iter().enumerate().filter(|(_, t)| t.group == own) {
                if self.span(Piece::Tab(tab.id)).is_some_and(ahead) {
                    return (n, own);
                }
                past = n + 1;
            }
            return (past, own);
        }
        let mut n = 0;
        while let Some(tab) = self.tabs.get(n) {
            let (span, count) = match tab.group {
                Some(group) => (self.stretch(group), self.run(group).count()),
                None => (self.span(Piece::Tab(tab.id)), 1),
            };
            if span.is_some_and(ahead) {
                return (n, None);
            }
            n += count;
        }
        (n, None)
    }

    /// How far along the strip the mark of a place is drawn, in the gap ahead of what stands there.
    pub fn gap(&self, at: usize, group: Option<u64>) -> Option<Pixels> {
        // What is not in a run stands ahead of the chip or past the last tab, never between them.
        let span = |tab: &Tab| match tab.group.filter(|_| group.is_none()) {
            Some(whole) => self.stretch(whole),
            None => self.span(Piece::Tab(tab.id)),
        };
        if let Some((left, _)) = self.tabs.get(at).filter(|t| group.is_none() || t.group == group).and_then(span) {
            return Some(left - px(3.));
        }
        self.tabs.get(at.checked_sub(1)?).and_then(span).map(|(_, right)| right + px(1.))
    }
}

// ---- in the dock ----

impl Dock {
    pub(crate) fn group(&self, id: u64) -> Option<&Group> {
        self.panes.iter().find_map(|p| p.group(id))
    }

    fn strip_of(&self, group: u64) -> Option<&Pane> {
        self.panes.iter().find(|p| p.group(group).is_some())
    }

    /// What a group goes by: the name it was given, or what its tabs have in common.
    pub(crate) fn called(&self, id: u64, cx: &App) -> SharedString {
        let given = self.group(id).map(|g| g.name.clone()).filter(|n| !n.is_empty());
        given.or_else(|| self.common(id, cx)).map_or_else(|| UNNAMED.into(), SharedString::from)
    }

    /// What it was made for while its tabs are all that, else the project they are all about, else what they
    /// all are, else the word their names all start with. A page that is still empty has no say in it.
    fn common(&self, id: u64, cx: &App) -> Option<String> {
        let pane = self.strip_of(id)?;
        let mut tabs: Vec<&Tab> = pane.run(id).collect();
        if tabs.iter().any(|t| t.route != Route::NewTab) {
            tabs.retain(|t| t.route != Route::NewTab);
        }
        let first = &tabs.first()?.route;
        let own = pane.group(id)?;
        let filed = own.filed.as_ref().filter(|key| tabs.iter().all(|t| self.about(pane, t, own.by, cx).as_ref() == Some(*key)));
        if let Some(name) = filed.and_then(|key| title(own.by, key, cx)).filter(|n| !n.is_empty()) {
            return Some(name);
        }
        let project = self.project_of(first, cx).filter(|own| tabs.iter().all(|t| self.project_of(&t.route, cx).as_ref() == Some(own)));
        let name = project.and_then(|id| store(cx).read(cx).project(&id).map(|p| p.name.clone())).filter(|n| !n.is_empty());
        if name.is_some() {
            return name;
        }
        if tabs.len() > 1 && tabs.iter().all(|t| several(&t.route) == several(first)) {
            return Some(several(first).into());
        }
        lead(&tabs.iter().map(|t| self.name(t, cx)).collect::<Vec<_>>())
    }

    /// Change what a group is like. Which tabs are in it is not a part of that.
    pub(crate) fn edit_group(&mut self, id: u64, edit: impl FnOnce(&mut Group), cx: &mut Context<Self>) {
        let Some(group) = self.panes.iter_mut().flat_map(|p| &mut p.groups).find(|g| g.id == id) else { return };
        let was = group.clone();
        edit(group);
        // A hand on the colours says the same one again for every bit it moves.
        if *group != was {
            self.save();
            cx.notify();
        }
    }

    /// A new group with this tab in it, where the tab stands.
    fn found(&mut self, id: u64) -> Option<u64> {
        let (pane, index) = self.seat(id)?;
        let group = self.mint();
        let own = self.panes.iter_mut().find(|p| p.id == pane)?;
        if own.tabs[index].pinned {
            return None;
        }
        let hue = unworn(&own.groups);
        own.groups.push(Group::new(group, hue));
        own.tabs[index].group = Some(group);
        Some(group)
    }

    /// The group a tab is in, made for it where there is none. A phone has no strip to show one on.
    pub(crate) fn grouped(&mut self, id: u64) -> Option<u64> {
        let group = self.tab(id)?.group;
        if group.is_none() && !ui::narrow() { self.found(id) } else { group }
    }

    /// Put a tab in a group of its strip, after the tabs that are in it, or in a new one.
    pub(crate) fn join(&mut self, id: u64, group: Option<u64>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(group) = group.or_else(|| self.found(id)) else { return };
        let Some((pane, index)) = self.seat(id) else { return };
        let about = self.group(group).map(|g| g.by).and_then(|by| self.key_of(by, &self.tab(id)?.route, cx));
        let Some(own) = self.panes.iter_mut().find(|p| p.id == pane) else { return };
        let front = own.front().map(|t| t.id);
        let mut tab = own.tabs.remove(index);
        tab.group = Some(group);
        let at = own.tabs.iter().rposition(|t| t.group == Some(group)).map_or(index, |last| last + 1);
        own.tabs.insert(at, tab);
        own.active = own.tabs.iter().position(|t| Some(t.id) == front).unwrap_or(0);
        // It was made for one thing, and somebody has made it about more than that.
        if let Some(own) = own.groups.iter_mut().find(|g| g.id == group).filter(|g| g.filed.is_some() && g.filed != about) {
            own.filed = None;
        }
        self.settle(window, cx);
    }

    /// Out of its group. From the middle of the run it goes past the end of it.
    pub(crate) fn leave(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(tab) = self.tab_mut(id) {
            tab.group = None;
            self.settle(window, cx);
        }
    }

    /// The tabs stay and the group goes.
    pub(crate) fn ungroup(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        self.panes.iter_mut().for_each(|p| p.groups.retain(|g| g.id != id));
        self.settle(window, cx);
    }

    /// The same for every group of a strip.
    pub(crate) fn ungroup_all(&mut self, pane: u64, window: &mut Window, cx: &mut Context<Self>) {
        self.panes.iter_mut().filter(|p| p.id == pane).for_each(|p| p.groups.clear());
        self.settle(window, cx);
    }

    /// Put every group of a strip away behind its chip, or bring them all out, but for one.
    pub(crate) fn fold_each(&mut self, pane: u64, but: Option<u64>, folded: bool, cx: &mut Context<Self>) {
        let own = self.panes.iter_mut().filter(|p| p.id == pane).flat_map(|p| &mut p.groups);
        own.filter(|g| Some(g.id) != but).for_each(|g| g.folded = folded);
        self.save();
        cx.notify();
    }

    /// A new tab at the end of a group, which opens to show it.
    pub(crate) fn new_in(&mut self, group: u64, window: &mut Window, cx: &mut Context<Self>) {
        let Some(last) = self.strip_of(group).and_then(|p| p.run(group).last()).map(|t| t.id) else { return };
        self.edit_group(group, |g| g.folded = false, cx);
        self.open_with(last, Route::NewTab, None, window, cx);
    }

    pub(crate) fn close_group(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let ids = self.strip_of(id).map_or_else(Vec::new, |p| p.run(id).map(|t| t.id).collect());
        self.close_each(ids, true, window, cx);
    }

    /// One group for each project, agent or kind with several tabs in a strip: in this strip, or in all of
    /// them. A pinned tab and a group somebody made stay as they are. False when there was nothing to do.
    pub(crate) fn file(&mut self, only: Option<u64>, by: Filing, cx: &App) -> bool {
        let mut changed = false;
        for n in 0..self.panes.len() {
            let pane = &self.panes[n];
            if only.is_some_and(|id| id != pane.id) {
                continue;
            }
            // What each tab that may be moved is about, and nothing for one that may not.
            let about: Vec<Option<String>> = pane.tabs.iter().map(|t| if t.pinned || pane.made(t) { None } else { self.about(pane, t, by, cx) }).collect();
            let mut want: Vec<Option<u64>> = pane.tabs.iter().map(|t| t.group.filter(|_| pane.made(t))).collect();
            let mut fresh = Vec::new();
            for (at, key) in about.iter().enumerate() {
                let alike = |other: &Option<String>| other == key;
                // The first of those that are alike speaks for the rest, and one alone needs no label.
                let Some(key) = key.as_ref().filter(|_| !about[..at].iter().any(alike) && about[at + 1..].iter().any(alike)) else { continue };
                let held = self.panes[n].groups.iter().find(|g| g.by == by && g.filed.as_ref() == Some(key)).map(|g| g.id);
                let group = match held {
                    Some(group) => group,
                    None => {
                        // It wears what a project's own initial does.
                        let Some(hue) = title(by, key, cx).map(|name| theme::hue_of(&name) as u16) else { continue };
                        let group = self.mint();
                        fresh.push(Group { filed: Some(key.clone()), by, ..Group::new(group, Some(hue)) });
                        group
                    }
                };
                want.iter_mut().zip(&about).filter(|(_, other)| alike(other)).for_each(|(want, _)| *want = Some(group));
            }
            let own = &mut self.panes[n];
            if own.tabs.iter().map(|t| t.group).eq(want.iter().copied()) {
                continue;
            }
            own.groups.extend(fresh);
            own.tabs.iter_mut().zip(want).for_each(|(tab, want)| tab.group = want);
            own.mend();
            changed = true;
        }
        changed
    }

    /// What a page is filed under. An empty one is about nothing yet.
    fn key_of(&self, by: Filing, route: &Route, cx: &App) -> Option<String> {
        let key = match by {
            Filing::Project => self.project_of(route, cx),
            Filing::Agent => match route {
                Route::Thread(id) | Route::Changes(id) | Route::Calls(id) | Route::Turn(id, _) => store(cx).read(cx).session(id).map(|s| s.agent_id.clone()),
                _ => None,
            },
            Filing::Kind => (*route != Route::NewTab).then(|| several(route).into()),
        };
        key.filter(|k| !k.is_empty())
    }

    /// The same for a tab. A thread whose row has not come yet stays where it was filed.
    fn about(&self, pane: &Pane, tab: &Tab, by: Filing, cx: &App) -> Option<String> {
        let own = self.key_of(by, &tab.route, cx);
        match &tab.route {
            Route::Thread(_) | Route::Changes(_) | Route::Calls(_) | Route::Turn(..) => own.or_else(|| pane.group(tab.group?).filter(|g| g.by == by)?.filed.clone()),
            _ => own,
        }
    }

    /// File one strip, when somebody asks. Where a setting keeps tabs in groups it goes by this from now on:
    /// it would put them back otherwise.
    fn file_strip(&mut self, pane: u64, by: Filing, window: &mut Window, cx: &mut Context<Self>) {
        if prefs::get(cx).group_tabs {
            prefs::update(cx, |p| p.tabs_by = by);
        }
        if self.file(Some(pane), by, cx) {
            self.settle(window, cx);
        }
    }

    /// The setting keeps these tabs together, so taking them apart would last for one frame.
    fn keeps(&self, group: &Group, cx: &App) -> bool {
        group.filed.is_some() && prefs::get(cx).group_tabs
    }
}

/// The name of what tabs are filed under, once it is known.
fn title(by: Filing, key: &str, cx: &App) -> Option<String> {
    let shared = store(cx);
    let s = shared.read(cx);
    match by {
        Filing::Project => s.project(key).map(|p| p.name.clone()),
        Filing::Agent => s.agent(key).map(|a| a.name.clone()),
        Filing::Kind => Some(key.into()),
    }
}

// ---- the panel ----

type Act = fn(&mut Dock, u64, &mut Window, &mut Context<Dock>);

/// Do this to the dock, about this tab or group, when a line is taken.
fn act(dock: &WeakEntity<Dock>, id: u64, f: Act) -> impl Fn(&ClickEvent, &mut Window, &mut App) + use<> {
    let dock = dock.clone();
    move |_, window, cx| {
        let _ = dock.update(cx, |d, cx| f(d, id, window, cx));
    }
}

/// The ways to file a strip, a line each. The one a setting keeps to is marked, and picking another moves it.
fn filings(menu: Menu, dock: &WeakEntity<Dock>, pane: u64, cx: &App) -> Menu {
    let kept = prefs::get(cx).filing();
    FILINGS.into_iter().fold(menu, |menu, (by, name, detail, glyph)| {
        let dock = dock.clone();
        menu.item(Item::new(name).known_as(format!("file-by-{name}")).detail(detail).glyph(glyph).when(kept.is_some(), |i| i.checked(kept == Some(by))).on_click(move |_, window, cx| {
            let _ = dock.update(cx, |d, cx| d.file_strip(pane, by, window, cx));
        }))
    })
}

/// What a group's chip opens, out of the chip.
pub(crate) fn open(dock: WeakEntity<Dock>, id: u64, from: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
    let Some(own) = dock.upgrade() else { return };
    let d = own.read(cx);
    let Some(was) = d.group(id).cloned() else { return };
    let hint = d.common(id, cx).unwrap_or_else(|| UNNAMED.into());
    let field = cx.new(|cx| InputState::new(window, cx).placeholder(hint).default_value(was.name.clone()).validate(|name, _| name.chars().count() <= LONGEST));
    let this = dock.clone();
    cx.subscribe(&field, move |field, event: &InputEvent, cx| {
        if matches!(event, InputEvent::Change) {
            let name = field.read(cx).value().trim().to_string();
            // Once somebody names it, it is theirs.
            let _ = this.update(cx, |d, cx| d.edit_group(id, |g| (g.name, g.filed) = (name, None), cx));
        }
    })
    .detach();
    let build: float::Build = Rc::new(move |menu, _, cx| {
        let (last, first) = (dock.clone(), dock.clone());
        let (hue, name) = (was.hue, (was.name.clone(), was.filed.clone()));
        panel(menu, &dock, id, &field, cx)
            .on_close(move |_, cx| {
                let now = last.upgrade().and_then(|d| d.read(cx).group(id)?.hue);
                if let Some(now) = now.filter(|_| now != hue) {
                    remember(now, cx);
                }
            })
            // The name it had comes back, and with it whose it was.
            .on_escape(move |_, cx| {
                let _ = first.update(cx, |d, cx| d.edit_group(id, |g| (g.name, g.filed) = name.clone(), cx));
            })
    });
    float::menu(from, From::TopLeft, 10., build, window, cx);
}

/// A colour that has no name comes back as a swatch.
fn remember(hue: u16, cx: &mut App) {
    if palette().any(|(own, _)| own == Some(hue)) {
        return;
    }
    prefs::update(cx, |p| {
        p.tab_hues.retain(|h| *h != hue);
        p.tab_hues.insert(0, hue);
        p.tab_hues.truncate(RECENT);
    });
}

/// The group's tabs, any of which comes to the front from here while the run stays folded, then what can
/// be changed about it. It stands clear of the chip, which shows each change as it is made.
fn panel(menu: Menu, dock: &WeakEntity<Dock>, id: u64, field: &Entity<InputState>, cx: &App) -> Menu {
    let Some(own) = dock.upgrade() else { return menu };
    let d = own.read(cx);
    let Some((pane, group)) = d.strip_of(id).and_then(|p| Some((p, p.group(id)?))) else { return menu };
    let front = pane.front().map(|t| t.id);
    let common = d.common(id, cx);
    let follows = group.name.is_empty() && common.is_some();
    let offer = common.filter(|n| !group.name.is_empty() && *n != group.name);
    let (folded, keeps) = (group.folded, d.keeps(group, cx));
    let show: Act = |d, tab, window, cx| {
        if let Some((pane, index)) = d.seat(tab) {
            d.activate(pane, index, window, cx);
        }
    };
    let menu = pane.run(id).fold(menu.panel().width(272.).section("Tabs"), |menu, tab| menu.item(d.tab_line(tab, cx).checked(Some(tab.id) == front).on_click(act(dock, tab.id, show))));
    let (line, named, worn, filer) = (field.clone(), dock.clone(), dock.clone(), dock.clone());
    let (strip, others) = (pane.id, pane.groups.iter().any(|g| g.id != id && !g.folded));
    menu.section("Name")
        .body(move |_, _| {
            let (line, named) = (line.clone(), named.clone());
            row()
                .px(px(4.))
                .pb(px(4.))
                .gap(px(4.))
                .child(div().flex_1().min_w_0().child(ui::Input::new(&line)))
                .when_some(offer.clone(), |d, name| {
                    d.child(key("group-name-back", i!("wand-sparkles"), format!("Name it \u{201c}{name}\u{201d} and keep it in step with its tabs")).dim(Dim::Md).on_click(move |_, window, cx| {
                        line.update(cx, |l, cx| l.set_value(String::new(), window, cx));
                        let _ = named.update(cx, |d, cx| d.edit_group(id, |g| g.name.clear(), cx));
                    }))
                })
                .into_any_element()
        })
        .when(follows, |m| m.note(None, "Named from its tabs. Type to keep a name of your own."))
        .section("Colour")
        .body(move |_, cx| colours(&worn, id, cx))
        .section("")
        // What a setting files, it would take an empty tab out of again.
        .when(!keeps, |m| m.item(Item::new("New tab in group").glyph(i!("square-plus")).on_click(act(dock, id, Dock::new_in))))
        .item(Item::new(if folded { "Expand" } else { "Collapse" }).glyph(if folded { i!("unfold-horizontal") } else { i!("fold-horizontal") }).on_click(act(dock, id, |d, id, _, cx| d.edit_group(id, |g| g.folded = !g.folded, cx))))
        .when(others, |m| {
            m.item(Item::new("Collapse other groups").glyph(i!("chevrons-down-up")).on_click(act(dock, id, |d, id, _, cx| {
                if let Some(strip) = d.strip_of(id).map(|p| p.id) {
                    d.fold_each(strip, Some(id), true, cx);
                }
            })))
        })
        .page(Item::new("Group tabs by").glyph(i!("folder-tree")), move |menu, _, cx| filings(menu.width(272.), &filer, strip, cx))
        .item(Item::new("Ungroup").detail(if keeps { KEPT } else { "Keep the tabs, drop the group" }).glyph(i!("ungroup")).disabled(keeps).on_click(act(dock, id, Dock::ungroup)))
        .section("")
        .item(Item::new("Close group").glyph(i!("x")).on_click(act(dock, id, Dock::close_group)))
}

/// A hand on the bar of every hue. There is nothing to see of it.
struct Hand;
impl Render for Hand {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        Empty
    }
}

/// What a group can wear: the colours with a name, those picked lately, and every hue there is. The one it
/// wears from among those is where the thumb is, and no swatch: one more could move the bar from under the hand.
fn colours(dock: &WeakEntity<Dock>, id: u64, cx: &App) -> AnyElement {
    let c = colors(cx);
    let Some(worn) = dock.upgrade().and_then(|d| d.read(cx).group(id).map(|g| g.hue)) else { return Empty.into_any_element() };
    let wear = |hue: Option<u16>| {
        let dock = dock.clone();
        move |cx: &mut App| {
            let _ = dock.update(cx, |d, cx| d.edit_group(id, |g| g.hue = hue, cx));
        }
    };
    let swatch = |hue: Option<u16>, name: &'static str| {
        let (on, look, wear) = (hue == worn, tone(hue, &c), wear(hue));
        row()
            .id(("group-hue", hue.map_or(360, u64::from)))
            .role(Role::RadioButton)
            .aria_label(name)
            .aria_selected(on)
            .justify_center()
            .size(px(27.))
            .rounded_full()
            .border(px(1.5))
            .border_color(if on { look } else { transparent_black() })
            .cursor_pointer()
            .hover(|s| s.bg(c.lift))
            .tooltip(ui::tip_of(name))
            .child(div().size(px(16.)).rounded_full().bg(look))
            .on_click(move |_, _, cx| wear(cx))
    };
    let picked = prefs::get(cx).tab_hues.clone();
    // The same two for the arrows.
    let each: Vec<Option<u16>> = palette().map(|(hue, _)| hue).chain(picked.iter().copied().map(Some)).collect();
    let turned = |hues: Vec<Option<u16>>| {
        let dock = dock.clone();
        move |n: usize, _: &mut Window, cx: &mut App| {
            let _ = dock.update(cx, |d, cx| d.edit_group(id, |g| g.hue = hues[n], cx));
        }
    };
    let (by_key, by_hue) = (turned(each.clone()), turned((0..STEPS).map(|n| Some(n * (360 / STEPS))).collect()));
    let bar = (0..STEPS).map(|n| {
        let hue = Some(n * (360 / STEPS));
        let press = wear(hue);
        div()
            .flex_1()
            .h_full()
            .bg(tone(hue, &c))
            .when(n == 0, |d| d.rounded_l(px(6.)))
            .when(n == STEPS - 1, |d| d.rounded_r(px(6.)))
            .on_mouse_down(MouseButton::Left, move |_, _, cx| press(cx))
    });
    // It goes on with the hand wherever that is, over the bar or not.
    let held = dock.clone();
    let slide = move |e: &DragMoveEvent<Hand>, _: &mut Window, cx: &mut App| {
        let part = (e.event.position.x - e.bounds.left()) / e.bounds.size.width;
        let hue = ((part * f32::from(STEPS)) as u16).min(STEPS - 1) * (360 / STEPS);
        let _ = held.update(cx, |d, cx| d.edit_group(id, |g| g.hue = Some(hue), cx));
    };
    // Over the middle of the step it is on.
    let thumb = worn.map(|h| div().absolute().top(px(-3.)).left(relative((f32::from(h) + 5.) / 360.)).ml(px(-9.)).size(px(18.)).rounded_full().border_2().border_color(c.popover).bg(tone(Some(h), &c)).shadow(ui::shadow_edge()));
    col()
        .px(px(6.))
        .pt(px(2.))
        .pb(px(8.))
        .gap(px(10.))
        .child(press::choices(row().id("group-hues"), each.iter().position(|h| *h == worn), each.len(), &c, by_key).role(Role::RadioGroup).aria_label("Colour").rounded(px(9.)).flex_wrap().gap(px(2.)).children(palette().map(|(hue, name)| swatch(hue, name))).children(picked.into_iter().map(|hue| swatch(Some(hue), "Custom colour"))))
        .child(press::choices(div().id("group-any-hue"), worn.map(|h| usize::from(h / (360 / STEPS))), usize::from(STEPS), &c, by_hue).role(Role::Slider).aria_label("Any colour").rounded(px(6.)).relative().flex().w_full().h(px(12.)).cursor_pointer().on_drag(Hand, |_, _, _, cx| cx.new(|_| Hand)).on_drag_move(slide).children(bar).children(thumb))
        .into_any_element()
}

/// On a tab's menu: the groups of its strip, to put it in one, the way out of the one it is in, and what is
/// done to all of them.
pub(crate) fn tab_menu(menu: Menu, dock: &WeakEntity<Dock>, id: u64, cx: &App) -> Menu {
    let Some(own) = dock.upgrade() else { return menu };
    let d = own.read(cx);
    let Some((tab, pane)) = d.tab(id).zip(d.seat(id).and_then(|(pane, _)| d.at(pane))) else { return menu };
    let menu = menu.width(272.).item(Item::new("New tab group").glyph(i!("plus")).disabled(tab.pinned).on_click(act(dock, id, |d, id, window, cx| d.join(id, None, window, cx))));
    let mut menu = filings(menu.section("Group tabs by"), dock, pane.id, cx);
    let mut groups: Vec<u64> = pane.tabs.iter().filter_map(|t| t.group).collect();
    groups.dedup();
    if !groups.is_empty() {
        menu = menu.section("Groups");
    }
    for group in groups.into_iter().filter_map(|g| pane.group(g)) {
        let (to, hue, here) = (group.id, group.hue, tab.group == Some(group.id));
        let tabs = pane.run(to).map(|t| d.name(t, cx).to_string()).collect::<Vec<_>>().join(", ");
        let dock = dock.clone();
        menu = menu.item(
            Item::new(d.called(to, cx))
                .known_as(format!("group-{to}"))
                .detail(tabs)
                .lead(move |_, cx| row().justify_center().flex_shrink_0().size(px(16.)).child(div().size(px(8.)).rounded_full().bg(tone(hue, &colors(cx)))).into_any_element())
                .checked(here)
                .disabled(here || tab.pinned)
                .on_click(move |_, window, cx| {
                    let _ = dock.update(cx, |d, cx| d.join(id, Some(to), window, cx));
                }),
        );
    }
    if let Some(group) = tab.group.and_then(|g| pane.group(g)) {
        let keeps = d.keeps(group, cx);
        menu = menu.separator().item(Item::new("Remove from tab group").when(keeps, |i| i.detail(KEPT)).glyph(i!("ungroup")).disabled(keeps).on_click(act(dock, id, Dock::leave)));
    }
    if pane.groups.is_empty() {
        return menu;
    }
    let (out, keeps) = (pane.groups.iter().any(|g| !g.folded), pane.groups.iter().any(|g| d.keeps(g, cx)));
    let fold: Act = if out { |d, pane, _, cx| d.fold_each(pane, None, true, cx) } else { |d, pane, _, cx| d.fold_each(pane, None, false, cx) };
    menu.separator()
        .item(Item::new(if out { "Collapse all groups" } else { "Expand all groups" }).glyph(if out { i!("fold-horizontal") } else { i!("unfold-horizontal") }).on_click(act(dock, pane.id, fold)))
        .item(Item::new("Ungroup all").detail(if keeps { KEPT } else { "Keep the tabs, drop every group" }).glyph(i!("ungroup")).disabled(keeps).on_click(act(dock, pane.id, Dock::ungroup_all)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_group_is_one_run_where_its_first_tab_stands() {
        assert_eq!(gathered(&[None, Some(1), None, Some(1), Some(2), Some(1)]), [0, 1, 3, 5, 2, 4]);
        assert_eq!(gathered(&[Some(1), Some(1), None, Some(2)]), [0, 1, 2, 3]);
        assert!(gathered(&[]).is_empty());
    }

    #[test]
    fn names_share_a_word_only_when_it_is_a_whole_one() {
        let lead = |names: &[&'static str]| lead(&names.iter().map(|n| SharedString::from(*n)).collect::<Vec<_>>());
        assert_eq!(lead(&["Release \u{2014} notes", "release: checks"]).as_deref(), Some("Release"));
        assert_eq!(lead(&["Set up", "Settings"]), None);
        assert_eq!(lead(&["To read", "To write"]), None);
        assert_eq!(lead(&["Release notes"]), None);
    }

    #[test]
    fn a_new_group_wears_a_colour_its_strip_has_not() {
        let mut groups: Vec<Group> = Vec::new();
        for id in 0..palette().count() as u64 {
            let hue = unworn(&groups);
            assert!(groups.iter().all(|g| g.hue != hue), "{hue:?} twice");
            groups.push(Group::new(id, hue));
        }
        assert_eq!(unworn(&groups), None);
    }
}
