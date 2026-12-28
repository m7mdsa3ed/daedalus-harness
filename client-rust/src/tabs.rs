//! How the dock is drawn: its strips and what each tab says, the menus on them, and the marks that say
//! where a carried one would land. The list of every tab is in `list`, and what a strip does with more tabs
//! than it has room for in `strip`.

mod list;
mod strip;

use crate::{
    caption,
    dock::{self, Afloat, Aim, Dock, DockEvent, Load, Pane, Preset, Pull, Side, Tab, presets},
    float::{self, Contextual as _, From, Item, Menu},
    i, keys,
    motion,
    pages, panel, platform, prefs, refresh,
    route::Route,
    splits::{self, Node, side_at},
    store::{Tone, store},
    tab_groups::{self, Piece},
    theme::{Colors, colors, header_h, px},
    thread_row,
    ui::{self, Dim, Glyph, Look, button, col, icon, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;
use std::rc::Rc;

/// The tab in front is the widest. The others are narrower, and narrower still when they have to
/// share; a pinned one is its mark and nothing else.
const FRONT: f32 = 228.;
const WIDE: f32 = 164.;
const THIN: f32 = 116.;
const PIN: f32 = 38.;
/// A pinned one that wears its project too: the second mark's 16, less the 4 it lies over the first.
const PIN_PAIR: f32 = PIN + 12.;
/// How much of its colour the ground under a group's run has.
const WASH: f32 = 0.08;

/// The row of tabs, with the air around it that a page drawn as a card has on its other sides.
pub fn strip_h(cx: &App) -> Pixels {
    header_h() + air(cx) + air(cx) / 2.
}

/// How tall a tab is in that row, and the chip of a group.
fn tall() -> f32 {
    f32::from(header_h()) / crate::theme::scale() - 6.
}

pub fn air(cx: &App) -> Pixels {
    if prefs::get(cx).floating && !ui::narrow() { px(8.) } else { Pixels::ZERO }
}
/// How much of a phone's page lies under its status bar. The page goes on up there, out of focus as it
/// is under the pills, and what is read or pressed stands below it. A wider window starts below the bar.
pub fn under_bar(window: &Window) -> Pixels {
    if ui::narrow() { gpui_kit::px(platform::covered(window).0) } else { Pixels::ZERO }
}

/// How far below a strip that lies over its page the blur under it ends.
const TAIL: f32 = 16.;
/// How tall the pills over a phone's page are.
const PILL: f32 = 36.;
/// This many tabs and the strip has a list of them.
const LIST_FROM: usize = 3;

#[derive(Clone)]
struct Carried {
    load: Load,
    title: SharedString,
}
impl Render for Carried {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        ui::carried(&c).w(px(200.)).h(px(34.)).px(px(14.)).rounded_full().text_size(px(13.)).child(div().min_w_0().truncate().child(self.title.clone()))
    }
}

macro_rules! drags {
    ($($(#[$doc:meta])* $name:ident($($of:ty),*);)*) => { $(
        $(#[$doc])*
        #[derive(Clone)]
        struct $name($($of),*);
        impl Render for $name {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                Empty
            }
        }
    )* };
}
drags! {
    /// A divider, by the turns that lead to it.
    Divider(Vec<bool>);
    /// The top edge of the bottom panel.
    Rim();
    /// A pane over the others, and whether it is being sized rather than moved.
    Haul(u64, bool);
}

/// What a tab says about what is in it.
struct Face {
    title: SharedString,
    detail: String,
    age: String,
    tip: String,
    status: Option<(panel::Tone, SharedString)>,
    /// Which of several tabs on one thread this is.
    copy: usize,
}

/// A group on its way into its strip.
struct Run {
    id: u64,
    name: SharedString,
    tone: Hsla,
    folded: bool,
    /// How much of its tabs is seen: all of them, none, or something between while it folds.
    open: f32,
    tray: Tray,
}

/// The ground under a run. What stands on it says where it is as it is placed, and the ground is painted
/// after that, so it keeps to the run whatever moves it.
#[derive(Default)]
struct Tray(Rc<std::cell::Cell<Option<Bounds<Pixels>>>>);

impl Tray {
    /// Worn by the chip and by each tab.
    fn mark(&self) -> impl IntoElement + use<> {
        let under = self.0.clone();
        canvas(move |bounds, _, _| under.set(Some(under.get().map_or(bounds, |b| b.union(&bounds)))), |_, _, _, _| {}).absolute().inset_0()
    }

    /// It lies behind the strip and not in it, so it is cut off where the strip is.
    fn ground(&self, tone: Hsla) -> AnyElement {
        let under = self.0.clone();
        canvas(|_, _, _| {}, move |strip, _, window, _| {
            let Some(at) = under.take() else { return };
            window.with_content_mask(Some(ContentMask { bounds: strip }), |window| {
                window.paint_quad(quad(at, Corners::all(px(10.)), tone.opacity(WASH), gpui_kit::px(1.), tone.opacity(0.2), BorderStyle::Solid));
            });
        })
        .absolute()
        .inset_0()
        .into_any_element()
    }
}

/// A small number beside a name.
pub(crate) fn number(n: usize, c: &Colors) -> Div {
    div().flex_shrink_0().px(px(6.)).rounded_full().bg(c.foreground.opacity(0.08)).text_size(px(10.)).line_height(px(15.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(n.to_string())
}

/// Where a pane stands: in the window's top left, along its top edge, and in its top right.
#[derive(Clone, Copy, Default)]
struct Place {
    first: bool,
    top: bool,
    corner: bool,
    under: bool,
    over: bool,
}

/// The part of a model's name that says which it is.
pub(crate) fn leaf(model: &str) -> &str {
    model.rsplit('/').next().filter(|m| !m.is_empty()).unwrap_or(model)
}

impl Dock {
    pub(crate) fn name(&self, tab: &Tab, cx: &App) -> SharedString {
        let said = tab.view.as_ref().and_then(|v| panel::said(v, cx).title);
        said.unwrap_or_else(|| {
            let title = tab.route.label(store(cx).read(cx)).0;
            if title.is_empty() { "Untitled thread".into() } else { title.into() }
        })
    }

    /// How a tab is doing: at work, at work in the background, waiting, failed, or done with something nobody has read.
    fn status(&self, tab: &Tab, cx: &App) -> Option<(panel::Tone, SharedString)> {
        let shared = store(cx);
        let s = shared.read(cx);
        let thread = if let Route::Thread(id) = &tab.route { s.session(id) } else { None };
        let Some(t) = thread else { return tab.view.as_ref().and_then(|v| panel::said(v, cx).status) };
        let tone = thread_row::tone(s, t, cx)?;
        let says = match tone {
            panel::Tone::Background => "Working in the background",
            panel::Tone::Attention => "Waiting on you",
            panel::Tone::Warn => "The last turn failed",
            tone => thread_row::word(tone),
        };
        Some((tone, says.into()))
    }

    /// `said_over` is the name of the group it is in, which is not said again.
    fn face(&self, tab: &Tab, said_over: &str, cx: &App) -> Face {
        let title = self.name(tab, cx);
        let shared = store(cx);
        let s = shared.read(cx);
        let said = tab.view.as_ref().map(|v| panel::said(v, cx)).unwrap_or_default();
        let mut face = Face { title: title.clone(), detail: tab.route.label(s).1, age: String::new(), tip: String::new(), status: self.status(tab, cx), copy: 0 };
        let mut tip = vec![title.to_string()];
        let project = self.project_of(&tab.route, cx).and_then(|id| s.project(&id)).cloned();
        let session = if let Route::Thread(id) = &tab.route { s.session(id) } else { None };
        if let Some(t) = session {
            face.detail = thread_row::about(t, project.as_ref().map(|p| p.name.as_str()).filter(|p| *p != said_over), prefs::RowLook::default());
            if !t.draft {
                face.age = ui::time::age(t.activity_at());
            }
            let mut same = self.panes.iter().flat_map(|p| &p.tabs).filter(|o| o.route == tab.route);
            let at = same.clone().position(|o| o.id == tab.id).unwrap_or(0);
            if same.nth(1).is_some() {
                face.copy = at + 1;
            }
        } else if !said.detail.is_empty() {
            face.detail = said.detail.to_string();
        }
        tip.extend(face.status.as_ref().map(|(_, l)| l.to_string()));
        tip.extend(tab.pinned.then(|| "Pinned".to_string()));
        tip.extend((face.copy > 1).then(|| format!("Tab {} of this thread", face.copy)));
        if let Some(t) = session {
            tip.extend(s.agent(&t.agent_id).map(|a| format!("Agent: {}", a.name)));
        }
        tip.extend(project.map(|p| format!("Project: {}", p.name)));
        match session {
            Some(t) => {
                tip.extend(Some(&t.model).filter(|m| !m.is_empty()).map(|m| format!("Model: {m}")));
                tip.extend(Some(&t.effort).filter(|m| !m.is_empty()).map(|m| format!("Effort: {m}")));
            }
            None if !tab.travels() => tip.extend(Some(&face.detail).filter(|d| !d.is_empty()).cloned()),
            None => tip.push(format!("Page: {}", tab.route.path())),
        }
        tip.dedup();
        face.tip = tip.join("\n");
        face
    }

    /// A thread wears its agent, a project its logo, and everything else what its sidebar row wears.
    fn mark(&self, tab: &Tab, tone: Hsla, cx: &App) -> AnyElement {
        match &tab.route {
            Route::Thread(id) => {
                let shared = store(cx);
                let s = shared.read(cx);
                match s.session(id).and_then(|t| s.agent(&t.agent_id)) {
                    Some(agent) => ui::agent_mark(&agent.icon, 16., tone),
                    None => icon(tab.route.glyph(), 16., tone).into_any_element(),
                }
            }
            Route::Project(id) => ui::project_face(id, 16., cx),
            route => icon(route.glyph(), 16., tone).into_any_element(),
        }
    }

    /// The same with a thread's project beside its agent, for a tab when it is asked for.
    fn pair(&self, tab: &Tab, tone: Hsla, cx: &App) -> AnyElement {
        let mark = self.mark(tab, tone, cx);
        match &tab.route {
            Route::Thread(_) => match self.project_of(&tab.route, cx) {
                Some(project) => row().flex_shrink_0().child(mark).child(div().ml(px(-4.)).child(ui::project_face(&project, 16., cx))).into_any_element(),
                None => mark,
            },
            _ => mark,
        }
    }

    /// A tab as a line of a menu: its mark, its name and what it is doing.
    pub(crate) fn tab_line(&self, tab: &Tab, cx: &App) -> Item {
        let face = self.face(tab, "", cx);
        let (this, id) = (self.me.clone(), tab.id);
        Item::new(face.title)
            .known_as(format!("tab-{id}"))
            .lead(move |_, cx| {
                let Some(dock) = this.upgrade() else { return Empty.into_any_element() };
                let d = dock.read(cx);
                d.tab(id).map_or_else(|| Empty.into_any_element(), |t| d.mark(t, colors(cx).muted_fg, cx))
            })
            .when_some(face.status, |item, status| {
                item.trail(move |_, cx| {
                    let c = colors(cx);
                    // One that is working has no dot.
                    panel::dot(&Some(status.clone()), &c).map_or_else(|| ui::spinner(13., c.muted_fg).into_any_element(), IntoElement::into_any_element)
                })
            })
    }

    /// What a strip is drawn of, left to right: its tabs, with a chip ahead of each group's run. Then the
    /// ground under each run, which goes behind them all.
    pub(crate) fn pieces(&self, pane: &Pane, window: &mut Window, cx: &mut Context<Self>) -> (Vec<AnyElement>, Vec<AnyElement>) {
        let c = colors(cx);
        let (mut drawn, mut grounds, mut pieces) = (Vec::new(), Vec::new(), Vec::new());
        let mut run: Option<Run> = None;
        for (n, tab) in pane.tabs.iter().enumerate() {
            if run.as_ref().map(|r| r.id) != tab.group {
                run = tab.group.and_then(|g| pane.group(g)).map(|g| Run {
                    id: g.id,
                    name: self.called(g.id, cx),
                    tone: tab_groups::tone(g.hue, &c),
                    folded: g.folded,
                    open: motion::follow(("group-open", g.id), if g.folded { 0. } else { 1. }, motion::GLIDE, window, cx).clamp(0., 1.),
                    tray: Tray::default(),
                });
                if let Some(run) = &run {
                    grounds.push(run.tray.ground(run.tone));
                    drawn.push(self.chip(pane, run, pieces.len(), window, cx));
                    pieces.push(Piece::Chip(run.id));
                }
            }
            if run.as_ref().is_some_and(|r| r.open < 0.01) {
                continue;
            }
            drawn.push(self.tab_view(pane, n, pieces.len(), run.as_ref(), window, cx));
            pieces.push(Piece::Tab(tab.id));
        }
        *pane.pieces.borrow_mut() = pieces;
        (drawn, grounds)
    }

    /// The head of a run: the group's colour and its name. Pressing it folds the tabs away behind it and
    /// brings them back. Folded over the tab in front, it stands in for that tab and names it too.
    fn chip(&self, pane: &Pane, run: &Run, slot: usize, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let (id, folded, name) = (run.id, run.folded, run.name.clone());
        let count = pane.run(id).count();
        let tabs = if count == 1 { "1 tab".to_string() } else { format!("{count} tabs") };
        let front = pane.front().filter(|t| folded && t.group == Some(id)).map(|t| self.name(t, cx));
        let stands = front.is_some();
        // Folded, it speaks for the tabs behind it.
        let news = self.news(pane, Piece::Chip(id), cx);
        let wants: Vec<String> = news.iter().take(strip::NAMED).map(|(_, says)| says.to_string()).collect();
        let says = format!(
            "{name}, {tabs}{}{}. {} group",
            front.as_ref().map_or(String::new(), |t| format!(", showing {t}")),
            wants.iter().map(|w| format!(", {w}")).collect::<String>(),
            if folded { "Expand" } else { "Collapse" }
        );
        let finger = ui::finger(window);
        let place = window.use_keyed_state(("group-place", id), cx, |_, _| Rc::new(std::cell::Cell::new(Bounds::<Pixels>::default()))).read(cx).clone();
        let held = float::holds(place.get());
        let seen = place.clone();
        let this = cx.entity().downgrade();
        let open = move |window: &mut Window, cx: &mut App| tab_groups::open(this.clone(), id, place.get(), window, cx);
        let press = open.clone();
        let arrow = key(("group-menu", id), if held { i!("chevron-up") } else { i!("chevron-down") }, format!("{name}: tabs and options")).held(held).skip().dim(Dim::Xs).size(px(if finger { 28. } else { 20. })).rounded_full().on_click(move |_, window, cx| press(window, cx));
        // The number makes way for the arrow when the pointer comes. A finger has both.
        let end = if finger {
            row().flex_shrink_0().gap(px(4.)).when(folded, |d| d.child(number(count, &c))).child(arrow)
        } else {
            row()
                .relative()
                .flex_shrink_0()
                .justify_center()
                .size(px(20.))
                .when(folded && !held, |d| d.child(number(count, &c).group_hover("chip", |s| s.opacity(0.))))
                .child(row().absolute().inset_0().justify_center().opacity(if held { 1. } else { 0. }).group_hover("chip", |s| s.opacity(1.)).child(arrow))
        };
        let over = c.foreground.opacity(if stands { 0. } else { 0.05 });
        let shell = row()
            .id(("group-chip", id))
            .role(Role::Button)
            .aria_label(says)
            .aria_expanded(!folded)
            .group("chip")
            .relative()
            .h(px(tall()))
            .pl(px(11.))
            .pr(px(5.))
            .gap(px(7.))
            .rounded(px(10.))
            .cursor_pointer()
            .text_size(px(13.5))
            .line_height(px(17.))
            .font_weight(FontWeight::MEDIUM)
            .text_color(c.muted_fg)
            .hover(move |s| s.bg(over).text_color(c.foreground))
            .on_click(cx.listener(move |this, _, _, cx| this.edit_group(id, |g| g.folded = !g.folded, cx)))
            .on_mouse_down(MouseButton::Right, move |_, window, cx| {
                cx.stop_propagation();
                open(window, cx)
            })
            .on_drag(Carried { load: Load::Group(id), title: name.clone() }, |drag, _, _, cx| cx.new(|_| drag.clone()))
            .when(!float::busy(), |d| {
                // In the words for when it is shown: the group may have been pressed since the pointer came.
                let (dock, name, wants) = (self.me.clone(), name.clone(), wants.iter().map(|w| format!("\n{w}")).collect::<String>());
                d.tooltip(move |window, cx| {
                    let folded = dock.upgrade().and_then(|d| Some(d.read(cx).group(id)?.folded)).unwrap_or(folded);
                    let does = if folded { format!("Show {tabs}") } else { "Collapse group".into() };
                    ui::tip_of(format!("{name}\n{does}{wants}"))(window, cx)
                })
            })
            .child(canvas(move |bounds, _, _| seen.set(bounds), |_, _, _, _| {}).absolute().inset_0())
            .child(run.tray.mark())
            .when(stands, |d| d.child(pane.glider.mark(("chip", id))))
            .when(pane.lit.get() == Some(Piece::Chip(id)), |d| d.aria_active_descendant().shadow(ui::ring_in(&c)))
            .child(div().flex_shrink_0().size(px(8.)).rounded_full().bg(run.tone))
            .child(div().min_w_0().max_w(px(if stands { 104. } else { 148. })).truncate().child(name))
            .children(front.map(|title| div().min_w_0().max_w(px(168.)).truncate().text_color(c.foreground).child(title)))
            .children(panel::dot(&news.first().cloned(), &c))
            .child(end);
        let shown = motion::arrive(("group-shown", id), 0., 1., motion::GLIDE, window, cx).clamp(0., 1.);
        div().flex_shrink_0().opacity(shown).child(motion::shared(("group-chip", id), (pane.id, slot), shell)).into_any_element()
    }

    /// `slot` is its place among what the strip is drawn of, and `run` the group it is in.
    fn tab_view(&self, pane: &Pane, index: usize, slot: usize, run: Option<&Run>, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let p = prefs::get(cx);
        let (details, marks) = (p.tab_details, p.tab_marks);
        let tab = &pane.tabs[index];
        let (id, pane_id, active, pinned) = (tab.id, pane.id, index == pane.active, tab.pinned);
        // A project that is not known has no mark to stand beside the agent's.
        let paired = marks && p.tab_projects && matches!(tab.route, Route::Thread(_)) && self.project_of(&tab.route, cx).is_some_and(|id| store(cx).read(cx).project(&id).is_some());
        let face = self.face(tab, run.map_or("", |r| &*r.name), cx);
        let title = face.title.clone();
        let spoken: SharedString = face.status.as_ref().map_or_else(|| title.clone(), |(_, says)| format!("{title}, {says}").into());
        let bare = pinned;
        let fresh = matches!(face.status, Some((panel::Tone::Unread, _)));
        let tone = if active || fresh { c.foreground } else { c.muted_fg };
        let mark = (marks || bare).then(|| if paired { self.pair(tab, tone, cx) } else { self.mark(tab, tone, cx) });
        let running = matches!(face.status, Some((panel::Tone::Running, _)));
        // It opens out of nothing.
        let width = motion::arrive(("tab-width", id), 34., if bare && paired { PIN_PAIR } else if bare { PIN } else if active { FRONT } else { WIDE }, motion::GLIDE, window, cx);
        // The tabs of a run that folds close up towards its chip.
        let open = run.map_or(1., |r| r.open);
        let width = width * open;
        let this = cx.entity().downgrade();
        let menu = { let this = this.clone(); move |menu: Menu, _: &mut Window, cx: &mut App| tab_menu(menu, &this, id, cx) };
        let strip = if self.flush(self.afloat(pane_id), cx) { c.background } else { c.chrome };
        let strip = run.map_or(strip, |r| ui::blend(strip, r.tone, WASH));
        let under = if active { c.background } else { ui::blend(strip, c.foreground, 0.05) };
        let flashed = (self.flash.0 == id).then_some(self.flash.1);
        // The pointer brings the keys out over the end of the words. A finger brings nothing out: the tab in front has
        // them in sight beside its words, and the others have none that it could press unseen.
        let finger = ui::finger(window);
        let shy = move |key: ui::Button| {
            // The strip is one stop, and its own keys do what these do.
            let key = row().rounded_full().child(key.skip().dim(Dim::Xs).size(px(if finger { 30. } else { 24. })).rounded_full());
            if finger { key } else { key.opacity(0.).group_hover("tab", move |s| s.opacity(1.).bg(under)) }
        };
        let keys = (!bare && (active || !finger)).then(|| {
            row()
                .flex_shrink_0()
                .rounded_full()
                .map(|d| if finger { d.mr(px(-8.)) } else { d.absolute().right(px(5.)) })
                .child(shy(key(("tab-menu", id), i!("ellipsis-vertical"), format!("Actions for {title}")).menu_from(From::TopRight, menu.clone())))
                .child(shy(key(("tab-close", id), i!("x"), format!("Close {title}")).on_click(cx.listener(move |this, _, window, cx| this.close(id, window, cx)))))
        });
        let name = div().flex_1().min_w_0().truncate().text_size(px(13.5)).line_height(px(17.)).when(active || fresh, |d| d.font_weight(FontWeight::MEDIUM)).text_color(tone);
        let words = col()
            .flex_1()
            .min_w_0()
            .child(
                row()
                    .gap(px(6.))
                    .child(if running { name.child(ui::shimmer(("tab-name", id), title.clone(), c.foreground)) } else { name.child(title.clone()) })
                    .when(face.copy > 1, |d| d.child(number(face.copy, &c)))
                    .children(panel::dot(&face.status, &c)),
            )
            .when(details && !face.detail.is_empty(), |d| {
                d.child(row().gap(px(8.)).text_size(px(11.5)).line_height(px(14.)).text_color(c.muted_fg).child(div().flex_1().min_w_0().truncate().child(face.detail.clone())).when(!face.age.is_empty(), |d| d.child(div().flex_shrink_0().opacity(0.8).child(face.age.clone()))))
            });
        let shell = row()
            .id(("tab", id))
            .role(Role::Tab)
            .aria_label(spoken)
            .aria_selected(active)
            .when(pane.lit.get() == Some(Piece::Tab(id)), |d| d.aria_active_descendant().shadow(ui::ring_in(&c)))
            .group("tab")
            .relative()
            .h(px(tall()))
            .w_full()
            .overflow_hidden()
            .gap(px(8.))
            .when(bare, |d| d.justify_center())
            .when(!bare, |d| d.px(px(11.)))
            .rounded(px(10.))
            // Only the one in front is a shape. The rest are a mark and a name until they are pointed at.
            .when(!active, |d| d.hover(|s| s.bg(c.foreground.opacity(0.05))))
            .cursor_pointer()
            .on_click(cx.listener(move |this, _, window, cx| this.activate(pane_id, index, window, cx)))
            .when(!pinned, |d| d.on_mouse_down(MouseButton::Middle, cx.listener(move |this, _, window, cx| this.close(id, window, cx))))
            .on_drag(Carried { load: Load::Tab(id), title: title.clone() }, |drag, _, _, cx| cx.new(|_| drag.clone()))
            .children(run.map(|r| r.tray.mark()))
            // Folded away, it leaves the highlight to its group's chip.
            .when(active && run.is_none_or(|r| !r.folded), |d| d.child(pane.glider.mark(id)))
            .when(!float::busy(), |d| d.tooltip(ui::tip_of(face.tip.clone())))
            .children(mark.map(|m| {
                let mark = div().relative().flex_shrink_0().child(m).when(bare, |d| d.children(panel::dot(&face.status, &c).map(|dot| div().absolute().top(px(-3.)).right(px(-3.)).child(dot))));
                // With no name to light up, its mark says it is at work.
                if bare && running && !motion::calm() { motion::round(1_600, |t| mark.opacity(0.4 + 0.6 * (t * std::f32::consts::PI).sin())).into_any_element() } else { mark.into_any_element() }
            }))
            .when(!bare, |d| d.child(words))
            .children(keys)
            .when_some(flashed.filter(|_| bare), |d, n| {
                d.child(div().absolute().inset_0().rounded(px(10.)).with_animation(("pin-flash", n), Animation::new(std::time::Duration::from_millis(900)), move |d, t| d.bg(c.tint.opacity(0.3 * (t * std::f32::consts::PI).sin()))))
            })
            .context(menu);
        div()
            .w(px(width))
            .map(|d| if active || bare { d.flex_shrink_0() } else { d.flex_shrink(1.).min_w(px(width.min(THIN))) })
            // The gap beside it goes with it.
            .when(open < 1., |d| d.ml(px(2. * (open - 1.))).opacity(open))
            .child(motion::shared(("tab", id), (pane_id, slot), shell))
            .into_any_element()
    }

    /// The window's own keys, in its top left corner, and what the thread in front is marked with.
    fn corner(&self, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let away = !prefs::get(cx).sidebar_open;
        let from = Rc::new(std::cell::Cell::new(Bounds::<Pixels>::default()));
        let seen = from.clone();
        let shared = store(cx);
        let thread = if let Some(Route::Thread(id)) = self.route() { shared.read(cx).session(id).cloned() } else { None };
        let tags: Vec<String> = thread.iter().flat_map(|t| pages::tags_of(t, cx)).map(|t| t.title).take(3).collect();
        let parent = thread.and_then(|t| t.forked_from_session_id).and_then(|id| shared.read(cx).session(&id).map(|p| (id.clone(), p.title.clone())));
        let this = cx.entity().downgrade();
        row()
            .flex_shrink_0()
            .gap(px(4.))
            .child(key("sidebar-toggle", if away { i!("panel-left-open") } else { i!("panel-left-close") }, format!("{} the sidebar ({})", if away { "Show" } else { "Hide" }, ui::chord("secondary-b"))).on_click(cx.listener(|_, _, _, cx| cx.emit(DockEvent::ToggleSidebar))))
            // The sidebar has the search box and the key that refreshes; without it there are only these.
            .when(away, |d| {
                d.child(div().relative().child(canvas(move |bounds, _, _| seen.set(bounds), |_, _, _, _| {}).absolute().inset_0()).child(key("palette-key", i!("search"), "Search threads and commands").on_click(cx.listener(move |_, _, _, cx| cx.emit(DockEvent::Palette(from.get()))))))
                    .child(refresh::key("refresh", cx))
            })
            .child(crate::assistant::door("key", key("assistant-key", crate::voice::mark().0, crate::voice::mark().1).on_click(|_, window, cx| window.dispatch_action(Box::new(keys::ToggleAssistant), cx))))
            .child(key("layout-key", i!("layout-grid"), "Arrange this dock").menu(move |menu, _, _| {
                presets().into_iter().fold(menu, |menu, (preset, label, glyph)| {
                    let this = this.clone();
                    menu.item(Item::new(label).glyph(glyph).on_click(move |_, window, cx| arrange(&this, preset, window, cx)))
                })
            }))
            .children(tags.into_iter().map(|t| ui::chip(t, &c).flex_shrink_0()))
            .children(parent.map(|(id, title)| {
                div().max_w(px(190.)).child(button("forked-from", title).look(Look::Outline).dim(Dim::Xs).glyph(i!("git-branch")).tip("Open the thread this one came from").on_click(move |e, window, cx| dock::go(Route::Thread(id.clone()), e, window, cx)))
            }))
            .into_any_element()
    }

    /// A phone has no strip. What it would do is in three pills over the page: the sidebar in one
    /// corner, and in the other the assistant, then a new tab with the menu of what is in front.
    fn pills(&self, front: Option<u64>, panels: Option<(AnyElement, f32)>, rest: AnyElement, cx: &mut Context<Self>) -> [AnyElement; 3] {
        let c = colors(cx);
        let pill = || row().flex_shrink_0().h(px(PILL)).rounded_full().bg(c.composer).border_1().border_color(c.foreground.opacity(if c.dark { 0.13 } else { 0.1 })).shadow(ui::shadow_card(&c));
        let press = |id: &'static str, glyph: Glyph, name: &'static str| ui::Button::new(id).tip(name).look(Look::Ghost).content(icon(glyph, 18., c.foreground)).w(px(PILL)).h_full().px_0().rounded_full();
        let this = cx.entity().downgrade();
        [
            pill().child(press("sidebar-toggle", i!("menu"), "Show the sidebar").on_click(cx.listener(|_, _, _, cx| cx.emit(DockEvent::ToggleSidebar)))).into_any_element(),
            match panels {
                // In the room between the two corners, on the ground the other pills have.
                Some((panels, there)) => row().flex_1().min_w_0().h_full().items_center().child(pill().opacity(there).flex_shrink(1.).min_w_0().max_w_full().items_center().px(px(1.)).child(panels)).into_any_element(),
                None => rest,
            },
            row()
                .flex_shrink_0()
                .gap(px(8.))
                .child(pill().child(crate::assistant::door("key", press("assistant-key", crate::voice::mark().0, crate::voice::mark().1).on_click(|_, window, cx| window.dispatch_action(Box::new(keys::ToggleAssistant), cx))).h_full()))
                .child(
                    pill()
                        .child(press("new-tab", i!("plus"), "New tab").on_click(cx.listener(|this, _, window, cx| this.open(Route::NewTab, window, cx))))
                        .children(front.map(|id| press("tab-menu", i!("ellipsis-vertical"), "More").menu_from(From::TopRight, move |menu, _, cx| tab_menu(menu, &this, id, cx)))),
                )
                .into_any_element(),
        ]
    }

    /// Whether a pane's strip lies over its page rather than above it.
    fn flush(&self, over: bool, cx: &App) -> bool {
        !over && (ui::narrow() || !prefs::get(cx).floating)
    }

    fn draw(&mut self, pane_id: u64, place: Place, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let p = prefs::get(cx);
        let narrow = ui::narrow();
        let card = p.floating && !narrow && !place.over;
        let bare = narrow || p.hide_tabs && !place.over;
        let Some(pane) = self.at(pane_id) else { return Empty.into_any_element() };
        let count = pane.tabs.len();
        let front = pane.front();
        let way = pane.way;
        // A tab widens as it comes, so its end moves out of sight until it has settled.
        let shown = front.map(|t| t.id);
        if pane.shown.get().0 != shown {
            pane.shown.set((shown, 40));
        }
        let strip = (!bare).then(|| self.strip_view(pane, window, cx));
        // Counted in frames: a page that is still loading draws its first few far apart.
        let left = pane.shown.get().1;
        if left > 0 && !narrow {
            pane.shown.set((shown, left - 1));
            if let Some(at) = pane.shown_at() {
                // Clear of where the strip fades, and in sight at least while it is not laid out yet.
                pane.reveal(at);
                pane.strip.scroll_to_item(at);
            }
            window.request_animation_frame();
        }
        let folded = place.under && self.bottom.is_some_and(|b| !b.open);
        let lit = motion::follow(("pane-lit", pane_id), if self.panes.len() > 1 && self.focused == pane_id { 1. } else { 0. }, motion::QUICK, window, cx);
        let air = air(cx);
        let (round, line) = (14., ui::blend(c.rim, c.foreground.opacity(0.2), lit));
        let rects = self.rects.clone();
        let rest = div().id(("strip-rest", pane_id)).flex_1().h_full().min_w(px(if caption::own(window) || place.over { 36. } else { 0. }));
        let rest = match () {
            _ if place.over => rest.cursor_grab().on_drag(Haul(pane_id, false), |drag, _, _, cx| cx.new(|_| drag.clone())).into_any_element(),
            // Never squeezed out by the tabs: there is always some header left to drag the window by.
            _ if place.top => caption::grip(div().size_full(), window).map(|d| rest.child(d)).into_any_element(),
            _ => rest.into_any_element(),
        };
        // The page fills its pane, and what scrolls goes on under the strip and out of focus there. A
        // page with a head of its own that stays put begins below it.
        let laid = self.flush(place.over, cx) && !folded;
        let bar = if place.top { under_bar(window) } else { Pixels::ZERO };
        let covered = if laid && (!bare || place.top) { header_h() + bar } else { Pixels::ZERO };
        let ends = window.use_keyed_state(("page-ends", pane_id), cx, |_, cx| [cx.focus_handle(), cx.focus_handle()]).read(cx).clone();
        pane.ends.replace(Some(ends.clone()));
        let [first, last] = ends;
        // The keyboard came to a page that has nothing to put it on.
        let whole = first.is_focused(window) && window.last_input_was_keyboard();
        let runs = laid && front.is_some_and(|t| pages::runs_under(&t.route));
        let slide = self.slide.filter(|s| shown == Some(s.front));
        let (at, past) = slide.map_or((0., 0.), |s| s.places());
        // One conversation in two tabs is one page, which cannot be in two places.
        let beside = slide.and_then(|s| pane.tabs.iter().find(|t| t.id == s.beside)).filter(|t| front.is_some_and(|f| !f.route.same_place(&t.route)));
        let across = f32::from(self.bounds.size.width);
        let pages: Vec<AnyElement> = beside
            .map(|t| (t, past, ui::STAY))
            .into_iter()
            .chain(front.map(|t| (t, at, way)))
            .filter_map(|(tab, at, way)| {
                let view = tab.view.clone()?;
                let runs = laid && pages::runs_under(&tab.route);
                let under = if runs { covered } else { Pixels::ZERO };
                panel::set_cover(view.entity_id(), under, cx);
                let turn = tab.id * 1_000 + tab.turn;
                // On a phone the page stands still under a cover that fades, so it is drawn once: moved or faded by
                // itself, all of it would be drawn again on every frame.
                let seen = if narrow && way != ui::STAY { motion::arrive(("page-seen", turn), 0., 1., motion::QUICK, window, cx).clamp(0., 1.) } else { 1. };
                let veil = (seen < 1.).then(|| div().absolute().inset_0().bg(c.background).opacity(1. - seen));
                let fill = StyleRefinement::default().size_full();
                let view = if seen < 1. { view.kept(fill) } else { view.cached(fill) };
                let page = ui::arrive(("page", turn), if narrow { ui::STAY } else { way }, div().relative().size_full().child(view));
                let page = if pages::pulls(&tab.route) { refresh::pulled(("pull", tab.id), page).under(under).into_any_element() } else { page.into_any_element() };
                let [left, ..] = motion::whole([at * across, 0., 0., 0.], window);
                Some(div().absolute().top_0().left(gpui_kit::px(left)).size_full().when(!runs, |d| d.pt(covered)).child(page).children(veil).into_any_element())
            })
            .collect();
        let blurs = runs && covered > Pixels::ZERO;
        let every = (!bare && count >= LIST_FROM).then(|| list::arrow(cx.entity().downgrade(), pane_id, count, window, cx));
        let panels = front.filter(|_| narrow && place.top).and_then(|t| t.view.clone()).and_then(|v| v.downcast::<crate::thread_dock::ThreadDock>().ok()).and_then(|dock| dock.update(cx, |dock, cx| dock.phone_capsule(window, cx)));
        let mut head = (!bare || place.top).then(|| {
            row()
                .when(laid, |d| d.absolute().top_0().left_0().block_mouse_except_scroll())
                .h(header_h() + air + air / 2. + bar)
                .pt(air + bar)
                .pb(air / 2.)
                .flex_shrink_0()
                .w_full()
                // A phone's stand on the edges of the box at the foot of the page.
                .px(px(if narrow { 16. } else if card { 8. } else { 6. }))
                .gap(px(if card { 6. } else { 4. }))
                // A press leaves the keys with the dock. Only the Tab key brings them to what stands in here.
                .when(!narrow, |d| {
                    d.capture_any_mouse_down(cx.listener(|this, e: &MouseDownEvent, window, cx| {
                        if e.button != MouseButton::Right {
                            this.focus.focus(window, cx);
                        }
                    }))
                })
                .when(place.first && !narrow, |d| d.child(self.corner(cx)))
                .when_some(strip, |d, strip| {
                    d.child(strip)
                    .child(key(("new-tab", pane_id), i!("plus"), format!("New tab ({})", ui::chord(&keys::spoken("new-tab", cx)))).stop().on_click(cx.listener(move |this, _, window, cx| {
                        this.focused = pane_id;
                        this.open(Route::NewTab, window, cx)
                    })))
                    .children(every)
                })
                .map(|d| if narrow { d.children(self.pills(shown, panels, rest, cx)) } else { d.child(rest) })
                .when(place.under, |d| d.child(key("bottom-fold", if folded { i!("chevron-up") } else { i!("chevron-down") }, if folded { "Show the bottom panel" } else { "Hide the bottom panel" }).on_click(cx.listener(|this, _, _, cx| this.toggle_bottom(cx)))))
                .when(place.corner, |d| d.child(div().flex_shrink_0().w(caption::room(window))))
        });
        col()
            .size_full()
            .relative()
            .min_w_0()
            .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, window, cx| {
                if this.focused != pane_id {
                    this.front_pane(pane_id, window, cx);
                }
            }))
            .child(canvas(move |bounds, _, _| { rects.borrow_mut().insert(pane_id, bounds); }, |_, _, _, _| {}).absolute().inset_0())
            .when(!laid, |d| d.children(head.take()))
            .when(!folded, |d| {
                d.child(
                    div().relative().flex_1().min_h_0().w_full().child(
                        div()
                            .relative()
                            .size_full()
                            .bg(c.background)
                            .overflow_hidden()
                            .when(card, |d| d.rounded(px(round)).border_1().border_color(line).shadow(ui::shadow_card(&c)))
                            .when(!card && !(laid && place.top), |d| d.border_t_1().border_color(c.border))
                            .child(div().absolute().size_0().track_focus(&first))
                            .children(pages)
                            .child(div().absolute().size_0().track_focus(&last))
                            .when(whole, |d| d.child(div().absolute().inset_0().when(card, |d| d.rounded(px(round))).shadow(ui::ring_in(&c)))),
                    )
                    .when(card, |d| d.children(panel::corners(c.chrome, c.background.blend(line), round))),
                )
            })
            .when(blurs, |d| {
                let tall = f32::from(covered) / crate::theme::scale() + TAIL;
                d.child(
                    div().absolute().top_0().left_0().right_0().h(px(tall)).child(ui::frost(28., -tall).absolute().inset_0()).child(
                        div().absolute().inset_0().bg(linear_gradient(180., linear_color_stop(c.background.opacity(if narrow { 0.85 } else { 0.6 }), 0.), linear_color_stop(c.background.opacity(0.), if narrow { 1. } else { 0.85 }))),
                    ),
                )
            })
            .children(head)
            .into_any_element()
    }

    fn node(&mut self, path: Vec<bool>, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let mut node = &self.root;
        let (mut top, mut corner) = (true, true);
        for step in &path {
            if let Node::Split { a, b, row, .. } = node {
                top &= *row || !step;
                corner &= *row == *step;
                node = if *step { b } else { a };
            }
        }
        let (across, ratio) = match node {
            Node::Pane(id) => {
                let place = Place { first: path.iter().all(|step| !step), top, corner: top && corner, ..Default::default() };
                return self.draw(*id, place, window, cx);
            }
            Node::Split { row, ratio, .. } => (*row, *ratio),
        };
        // A new pane opens from the edge it was asked for on; a dragged one is where the hand is.
        let feel = if cx.has_active_drag() { motion::AT_ONCE } else { motion::GLIDE };
        let ratio = motion::arrive(ElementId::Name(format!("split-{path:?}").into()), 1., ratio, feel, window, cx).clamp(0.02, 1.);
        let c = colors(cx);
        let (mut left, mut right) = (path.clone(), path.clone());
        left.push(false);
        right.push(true);
        let a = self.node(left, window, cx);
        let b = self.node(right, window, cx);
        let evened = path.clone();
        let grip = grip(format!("grip-{path:?}"), across, &c)
            // Twice on a divider and everything it divides has the same share.
            .on_click(cx.listener(move |this, e: &ClickEvent, _, cx| {
                if e.click_count() == 2 {
                    splits::even_at(&mut this.root, &evened);
                    this.save();
                    cx.notify();
                }
            }))
            .on_drag(Divider(path.clone()), |drag, _, _, cx| cx.new(|_| drag.clone()));
        div()
            .size_full()
            .flex()
            .map(|d| if across { d.flex_row() } else { d.flex_col() })
            .on_drag_move(cx.listener(move |this, event: &DragMoveEvent<Divider>, _, cx| {
                if event.drag(cx).0 != path {
                    return;
                }
                let (at, b) = (event.event.position, event.bounds);
                let ratio = if across { (at.x - b.left()) / b.size.width } else { (at.y - b.top()) / b.size.height };
                splits::set_ratio(&mut this.root, &path, ratio.clamp(0.12, 0.88));
                this.save();
                cx.notify();
            }))
            .child(div().min_w_0().min_h_0().map(|d| if across { d.w(relative(ratio)).h_full() } else { d.h(relative(ratio)).w_full() }).child(a))
            .child(grip)
            .child(div().flex_1().min_w_0().min_h_0().child(b))
            .into_any_element()
    }

    /// Where what is carried would go, let go of here.
    fn aim_at(&self, at: Point<Pixels>, load: Load) -> Option<Aim> {
        let rects = self.rects.borrow();
        let docked = self.filled.map_or_else(|| self.order(), |p| vec![p]);
        let all = self.floats.iter().rev().map(|f| f.pane).chain(self.bottom.map(|b| b.pane)).chain(docked);
        let (pane, rect) = all.filter_map(|id| Some((id, *rects.get(&id)?))).find(|(_, r)| r.contains(&at))?;
        let own = self.at(pane)?;
        let bare = self.bare.get() && !self.afloat(pane);
        let head = if bare { Pixels::ZERO } else { self.head.get() };
        if at.y < rect.top() + head {
            let (slot, group) = own.slot(at.x, load);
            return Some(Aim::Slot(pane, slot, group));
        }
        let body = Bounds::from_corners(point(rect.left(), rect.top() + head), rect.bottom_right());
        Some(Aim::Pane(pane, side_at(body, at).filter(|_| self.docked(pane))))
    }

    /// Over everything while a tab is carried: it hears where the pointer is, and marks the place.
    fn landing(&self, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let origin = self.bounds.origin;
        let rects = self.rects.borrow();
        let mark = self.aim.and_then(|aim| {
            let (Aim::Pane(pane, _) | Aim::Slot(pane, ..)) = aim;
            let (rect, own) = (*rects.get(&pane)?, self.at(pane)?);
            let head = if self.bare.get() && !self.afloat(pane) { Pixels::ZERO } else { self.head.get() };
            Some(match aim {
                Aim::Pane(_, side) => div().absolute().left(rect.left() - origin.x).top(rect.top() - origin.y + head).w(rect.size.width).h(rect.size.height - head).child(dock::landing(side, c)),
                Aim::Slot(_, at, group) => {
                    let within = own.strip.bounds();
                    let x = own.gap(at, group)?.clamp(within.left() - px(3.), within.right() + px(1.));
                    // In a run it is the group's own colour that says the tab stays in it.
                    let tone = group.and_then(|g| own.group(g)).map_or(c.tint, |g| tab_groups::tone(g.hue, c));
                    div().absolute().left(x - origin.x).top(rect.top() - origin.y + px(6.)).w(px(2.)).h(head - px(12.)).rounded_full().bg(tone)
                }
            })
        });
        div()
            .id("landing")
            .absolute()
            .inset_0()
            .on_drag_move(cx.listener(|this, e: &DragMoveEvent<Carried>, _, cx| {
                let (at, load) = (e.event.position, e.drag(cx).load);
                this.load = Some(load);
                let next = this.aim_at(at, load);
                // Held at an end of a strip it may not move again, and the strip is still to go on under it.
                if std::mem::replace(&mut this.aim, next) != next || this.pull_at(at) != 0. {
                    cx.notify();
                }
            }))
            .on_drop(cx.listener(|this, drag: &Carried, window, cx| {
                if let Some(aim) = this.aim.take() {
                    match drag.load {
                        Load::Tab(id) => this.drop_at(id, aim, window, cx),
                        Load::Group(id) => this.drop_group(id, aim, window, cx),
                    }
                }
            }))
            .children(mark)
            .into_any_element()
    }

    /// A pane over the others, held by the empty part of its strip and sized by its corner.
    fn over(&mut self, n: usize, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let float = self.floats[n];
        let [x, y, w, h] = float.at;
        let raw = gpui_kit::px;
        let inside = self.draw(float.pane, Place { over: true, ..Default::default() }, window, cx);
        div()
            .id(("afloat", float.pane))
            .absolute()
            .left(raw(x))
            .top(raw(y))
            .w(raw(w))
            .h(raw(h))
            .occlude()
            .rounded(px(16.))
            .overflow_hidden()
            .border_1()
            .border_color(if self.focused == float.pane { c.foreground.opacity(0.24) } else { c.rim })
            .bg(c.chrome)
            .shadow(ui::shadow_float(c))
            .child(inside)
            .child(
                div().id(("afloat-size", float.pane)).absolute().right_0().bottom_0().size(px(18.)).cursor_nwse_resize().on_drag(Haul(float.pane, true), |drag, _, _, cx| cx.new(|_| drag.clone())),
            )
            .into_any_element()
    }

    fn hauled(&mut self, e: &DragMoveEvent<Haul>, cx: &mut Context<Self>) {
        let Haul(pane, sizing) = *e.drag(cx);
        let at = e.event.position;
        let Some((from, was)) = self.grab.filter(|(p, _, _)| *p == pane).map(|(_, from, was)| (from, was)) else {
            if let Some(f) = self.floats.iter().find(|f| f.pane == pane) {
                self.grab = Some((pane, at, f.at));
            }
            return;
        };
        let (dx, dy) = (f32::from(at.x - from.x), f32::from(at.y - from.y));
        let (wide, tall) = (f32::from(self.bounds.size.width), f32::from(self.bounds.size.height));
        let next = Afloat::hauled(was, sizing, (dx, dy), (wide, tall));
        if let Some(f) = self.floats.iter_mut().find(|f| f.pane == pane) {
            f.at = next;
        }
        self.save();
        cx.notify();
    }

    /// A finger on the top of a phone's page, or on the head of the list that came down over it. The
    /// list lies over the pills as soon as it moves, so this hears the pan before either of them. Across,
    /// the page goes with it and the tab beside comes after, to stay once it is let go of. `bare` is false under the drawer or a sheet.
    fn pulled(&mut self, e: &ScrollEvent, bare: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let gone = crate::wheel::whole(e);
        match e.touch_phase {
            TouchPhase::Started => {
                // A finger whose end was never heard leaves no page halfway.
                if self.slide.is_some() {
                    cx.notify();
                }
                let head = if self.overview { px(list::HEAD) } else { header_h() };
                self.pull = (bare && e.position.y < self.bounds.top() + under_bar(window) + head).then(|| Pull::new(self.overview));
            }
            TouchPhase::Moved if self.pull.is_some_and(|p| p.spent) => return e.source == ScrollSource::Touch,
            TouchPhase::Moved => {}
            TouchPhase::Ended | TouchPhase::Cancelled => {
                let Some(pull) = self.pull.take().filter(|p| p.ours) else { return false };
                if pull.across {
                    // Whichever way it ends, the pages are on their own from here.
                    cx.notify();
                    if e.touch_phase == TouchPhase::Ended {
                        self.pull = Some(Pull { ours: false, spent: true, ..pull });
                        if let Some(by) = pull.turns().filter(|_| self.pane().tabs.len() > 1) {
                            self.slide_to(by, window, cx);
                        }
                    }
                    return true;
                }
                self.overview = if e.touch_phase == TouchPhase::Ended { pull.opens() } else { pull.open };
                cx.notify();
                return true;
            }
        }
        let Some(pull) = &mut self.pull else { return false };
        let scale = crate::theme::scale();
        let held = pull.ours;
        if !pull.go(f32::from(gone.x) / scale, f32::from(gone.y) / scale) {
            self.pull = None;
            return false;
        }
        let (ours, across, aside) = (pull.ours, pull.across, pull.aside() * scale);
        if ours && across {
            self.slide_by(aside / f32::from(self.bounds.size.width).max(1.), !held, cx);
        } else if ours {
            cx.notify();
        }
        ours
    }
}

/// Something to take hold of between two panes. It shows itself when the pointer is on it.
fn grip(id: String, across: bool, c: &Colors) -> Stateful<Div> {
    div()
        .id(ElementId::Name(id.into()))
        .group("split")
        .relative()
        .flex_shrink_0()
        .map(|d| if across { d.w(px(6.)).h_full().cursor_col_resize() } else { d.h(px(6.)).w_full().cursor_row_resize() })
        .child(
            div()
                .absolute()
                .map(|d| if across { d.left(px(1.)).top(relative(0.5)).mt(px(-22.)).w(px(4.)).h(px(44.)) } else { d.top(px(1.)).left(relative(0.5)).ml(px(-22.)).h(px(4.)).w(px(44.)) })
                .rounded_full()
                .bg(c.tint)
                .opacity(0.)
                .group_hover("split", |s| s.opacity(0.7)),
        )
}

fn arrange(dock: &WeakEntity<Dock>, preset: Preset, window: &mut Window, cx: &mut App) {
    let _ = dock.update(cx, |d, cx| d.arrange(preset, window, cx));
}

/// Ask for a name and keep the arrangement under it.
pub fn keep_layout(window: &mut Window, cx: &mut App) {
    crate::sidebar::prompt("Save this layout", "Review", "", "Save", window, cx, |name, window, cx| {
        dock::soon(window, cx, move |d, _, cx| {
            d.keep_layout(&name);
            store(cx).update(cx, |s, cx| s.toast(Tone::Success, &format!("Saved \u{201c}{name}\u{201d}"), "", cx));
        });
    });
}

/// Run one of a project's saved commands in a terminal, asking first where it says to.
fn run_saved(project: &str, command: &Value, window: &mut Window, cx: &mut App) {
    let words = |key: &str| command[key].as_str().unwrap_or_default().to_string();
    let (name, line, about) = (words("name"), words("command"), words("description"));
    let (project, path) = (project.to_string(), format!("/api/projects/{project}/helpers/{}/terminal", words("id")));
    let start = {
        let name = name.clone();
        move |window: &mut Window, cx: &mut App| {
            let call = store(cx).update(cx, |s, cx| s.call("POST", &path, Some(serde_json::json!({})), cx));
            let (project, name) = (project.clone(), name.clone());
            window
                .spawn(cx, async move |cx| {
                    let result = call.await;
                    let _ = cx.update(|window, cx| match result {
                        Ok(shell) => crate::terminal::show(&project, shell["id"].as_str().unwrap_or_default(), window, cx),
                        Err(error) => store(cx).update(cx, |s, cx| s.failed(&format!("Couldn't run {name}"), &error, cx)),
                    });
                })
                .detach();
        }
    };
    if command["confirm"] != true {
        return start(window, cx);
    }
    let start = Rc::new(start);
    let go: Rc<dyn Fn(&mut Window, &mut App)> = Rc::new(move |window, cx| {
        float::close(window, cx);
        start(window, cx);
    });
    float::dialog(420., Some(go.clone()), move |_, cx| {
        let c = colors(cx);
        let go = go.clone();
        col()
            .p(px(18.))
            .gap(px(12.))
            .child(ui::heading(i!("square-terminal"), c.tint, format!("Run \"{name}\"?"), &c))
            .when(!about.is_empty(), |d| d.child(div().text_size(px(13.5)).text_color(c.muted_fg).child(about.clone())))
            .child(div().px(px(10.)).py(px(8.)).rounded(px(10.)).bg(c.well).font_family(crate::theme::MONO).text_size(px(12.)).child(line.clone()))
            .child(row().gap(px(6.)).justify_end().child(button("run-no", "Cancel").look(Look::Ghost).dim(Dim::Md).on_click(|_, window, cx| float::close(window, cx))).child(button("run-yes", "Run").glyph(i!("play")).look(Look::Primary).dim(Dim::Md).on_click(move |_, window, cx| go(window, cx))))
            .into_any_element()
    }, window, cx);
}

fn tab_menu(menu: Menu, this: &WeakEntity<Dock>, id: u64, cx: &mut App) -> Menu {
    let Some(own) = this.upgrade() else { return menu };
    let dock = own.read(cx);
    let (Some(tab), Some((pane, index))) = (dock.tab(id), dock.seat(id)) else { return menu };
    let count = dock.at(pane).map_or(0, |p| p.tabs.len());
    let narrow = ui::narrow();
    let (others, more) = (count > 1, index + 1 < count);
    let (docked, fills, floats) = (dock.docked(pane), dock.fills(pane), dock.afloat(pane));
    let under = dock.bottom.is_some_and(|b| b.pane == pane);
    let (filled, full) = (dock.filled.is_some(), dock.full.is_some());
    let (pinned, place) = (tab.pinned, tab.travels().then(|| tab.route.clone()));
    let (back, forward) = (!tab.back.is_empty(), !tab.forward.is_empty());
    let project = dock.some_project(Some(&tab.route), cx);
    let own_project = dock.project_of(&tab.route, cx).filter(|_| matches!(tab.route, Route::Thread(_)));
    // One line of the menu: what it is called, the shortcut for it, whether it can be had, and what it does.
    let line = {
        let this = this.clone();
        move |label: &str, shortcut: &str, on: bool, cx: &App, f: fn(&mut Dock, u64, &mut Window, &mut Context<Dock>)| {
            let this = this.clone();
            let keys = if shortcut.is_empty() { String::new() } else { keys::spoken(shortcut, cx) };
            Item::new(label.to_string()).disabled(!on).when(!keys.is_empty(), |i| i.keys(&keys)).on_click(move |_, window, cx| {
                let _ = this.update(cx, |d, cx| f(d, id, window, cx));
            })
        }
    };
    let mut menu = menu.width(236.);
    if narrow {
        // Nothing else on a phone says what is in front, or leads to the rest.
        menu = menu
            .title(dock.name(tab, cx), String::new())
            .separator()
            .item(line("All tabs", "", true, cx, |d, _, _, cx| {
                d.overview = true;
                cx.notify();
            }).glyph(i!("layout-grid")).value(count.to_string()));
        if let Some(inner) = dock.inner().map(|t| t.downgrade()) {
            menu = menu.page(Item::new("Panels").glyph(i!("panel-right")), move |menu, _, cx| crate::thread_dock::panels(menu, &inner, cx));
        }
        menu = menu.separator();
    }
    if place.is_some() {
        menu = menu
            .item(line("Back", "back", back, cx, |d, id, window, cx| d.travel(id, false, window, cx)).glyph(i!("arrow-left")))
            .item(line("Forward", "forward", forward, cx, |d, id, window, cx| d.travel(id, true, window, cx)).glyph(i!("arrow-right")))
            .separator();
    }
    let sides = [(Side::Left, "Split left", i!("panel-left")), (Side::Right, "Split right", i!("panel-right")), (Side::Top, "Split up", i!("panel-top")), (Side::Bottom, "Split down", i!("panel-bottom"))];
    let splitter = this.clone();
    let can = others && docked;
    menu = menu
        // A phone has one pane, so nothing there is split, arranged or moved.
        .when(!narrow, |m| {
            m.marks(sides.iter().map(|(_, label, glyph)| (*glyph, (*label).into(), can)).collect(), move |n, window, cx| {
                let _ = splitter.update(cx, |d, cx| d.split_tab(id, sides[n].0, window, cx));
            })
            .separator()
        })
        .item(line("Close", "close-tab", true, cx, |d, id, window, cx| d.close(id, window, cx)).glyph(i!("x")));
    let l = line.clone();
    menu = menu.page(Item::new("Close more").glyph(i!("list-x")), move |menu, _, cx| {
        menu.item(l("Close others", "", others, cx, |d, id, window, cx| {
            let ids = beside(d, id, |n, at| n != at);
            d.close_each(ids, true, window, cx)
        }).glyph(i!("focus")))
        .item(l("Close to the right", "", more, cx, |d, id, window, cx| {
            let ids = beside(d, id, |n, at| n > at);
            d.close_each(ids, true, window, cx)
        }).glyph(i!("arrow-right-to-line")))
        .item(l("Close all", "", others, cx, |d, id, window, cx| {
            let ids = beside(d, id, |_, _| true);
            d.close_each(ids, true, window, cx)
        }).glyph(i!("circle-x")))
    });
    let l = line.clone();
    menu = if narrow { menu.item(line(if full { "Leave full screen" } else { "Full screen" }, "fullscreen", true, cx, |d, id, window, cx| d.toggle_full(Some(id), window, cx)).glyph(if full { i!("minimize-2") } else { i!("maximize-2") })) } else { menu.separator().page(Item::new("Arrange").glyph(i!("layout-panel-left")), move |menu, _, cx| {
        // Its shortcuts are the longest of them all.
        menu.width(300.).item(l(if filled { "Restore the columns" } else { "Fill the dock" }, "fill", fills || filled, cx, |d, id, window, cx| d.toggle_fill(Some(id), window, cx)).glyph(if filled { i!("columns-3") } else { i!("maximize") }))
            .item(l(if full { "Leave full screen" } else { "Full screen" }, "fullscreen", true, cx, |d, id, window, cx| d.toggle_full(Some(id), window, cx)).glyph(if full { i!("minimize-2") } else { i!("maximize-2") }))
            .item(l("Move left", "tab-left", others, cx, |d, id, window, cx| d.shift(Some(id), -1, window, cx)).glyph(i!("arrow-left")))
            .item(l("Move right", "tab-right", others, cx, |d, id, window, cx| d.shift(Some(id), 1, window, cx)).glyph(i!("arrow-right")))
            .item(l("Even out the panes", "even", fills, cx, |d, _, _, cx| d.even(cx)).glyph(i!("columns-2")))
    }) };
    let l = line.clone();
    menu = if narrow { menu } else { menu.page(Item::new("Switch tab").glyph(i!("arrow-left-right")), move |menu, _, cx| {
        menu.item(l("Next tab", "next-tab", others, cx, |d, id, window, cx| d.step_from(id, 1, window, cx)).glyph(i!("arrow-right")))
            .item(l("Previous tab", "previous-tab", others, cx, |d, id, window, cx| d.step_from(id, -1, window, cx)).glyph(i!("arrow-left")))
    }) };
    menu = menu.separator().item(line(if pinned { "Unpin" } else { "Pin" }, "", true, cx, |d, id, _, cx| d.pin(id, cx)).glyph(if pinned { i!("pin-off") } else { i!("pin") }));
    // A phone has no strip to show a group on.
    if !narrow {
        let this = this.clone();
        menu = menu.page(Item::new("Tab group").glyph(i!("group")), move |menu, _, cx| tab_groups::tab_menu(menu, &this, id, cx));
    }
    if let Some(project) = project {
        let this = this.clone();
        menu = menu.page(Item::new("Open with this tab").glyph(i!("square-plus")), move |menu, _, cx| {
            let browser = crate::browser::available(cx);
            let kinds: Vec<(&str, Glyph, Route, Side)> = vec![
                ("Terminal", i!("square-terminal"), Route::Terminal(project.clone()), Side::Bottom),
                ("Preview", i!("app-window"), Route::Files(project.clone(), None), Side::Right),
                ("Tasks", i!("square-kanban"), Route::Board(None), Side::Right),
                ("Browser", i!("globe"), Route::Browser(project.clone()), Side::Right),
            ];
            let open = |menu: Menu, split: bool| {
                kinds.iter().filter(|k| browser || k.0 != "Browser").fold(menu, |menu, (label, glyph, route, side)| {
                    let (this, route, side) = (this.clone(), route.clone(), split.then_some(*side));
                    let label = match side {
                        None => label.to_string(),
                        Some(Side::Bottom) => format!("{label} below"),
                        Some(_) => format!("{label} to the right"),
                    };
                    menu.item(Item::new(label).glyph(*glyph).on_click(move |_, window, cx| {
                        let _ = this.update(cx, |d, cx| d.open_with(id, route.clone(), side, window, cx));
                    }))
                })
            };
            let menu = open(menu, false);
            if narrow || !docked { menu } else { open(menu.separator(), true) }
        });
    }
    let l = line.clone();
    // The other floating windows, each by what is in front in it.
    let windows: Vec<(u64, SharedString)> = dock.floats.iter().filter(|f| f.pane != pane).filter_map(|f| Some((f.pane, dock.name(dock.at(f.pane)?.front()?, cx)))).collect();
    let over = this.clone();
    menu = if narrow { menu } else { menu.page(Item::new("Move to").glyph(i!("move-right")), move |menu, _, cx| {
        menu.item(if under { l("The main area", "", true, cx, |d, id, window, cx| d.to_main(id, window, cx)).glyph(i!("panel-top")) } else { l("The bottom panel", "", true, cx, |d, id, window, cx| d.to_bottom(id, window, cx)).glyph(i!("panel-bottom")) })
            .item(if floats { l("The main area", "", true, cx, |d, id, window, cx| d.to_main(id, window, cx)).glyph(i!("panel-top")) } else { l("A floating window", "", true, cx, |d, id, window, cx| d.toggle_float(id, window, cx)).glyph(i!("app-window")) })
            .map(|m| {
                windows.iter().fold(m, |m, (to, name)| {
                    let (over, to) = (over.clone(), *to);
                    m.item(Item::new(format!("The window with {name}")).known_as(format!("window-{to}")).glyph(i!("app-window")).on_click(move |_, window, cx| {
                        let _ = over.update(cx, |d, cx| d.lift(id, to, window, cx));
                    }))
                })
            })
            .when(platform::IS_WEB, |m| m.item(l("A new window", "", true, cx, |d, id, _, cx| d.pop_out(id, cx)).glyph(i!("external-link"))))
    }) };
    let saved = own_project.and_then(|p| Some((p.clone(), pages::fetch(&format!("/api/projects/{p}/helpers"), cx)?.as_array().filter(|a| !a.is_empty())?.clone())));
    if let Some((project, commands)) = saved {
        menu = menu.separator().page(Item::new("Project commands").glyph(i!("square-terminal")), move |menu, _, _| {
            let menu = commands.iter().fold(menu, |menu, command| {
                let (project, command) = (project.clone(), command.clone());
                let name = command["name"].as_str().unwrap_or_default().to_string();
                menu.item(Item::new(name).glyph(i!("play")).on_click(move |_, window, cx| run_saved(&project, &command, window, cx)))
            });
            let project = project.clone();
            menu.separator().item(Item::new("Manage helpers\u{2026}").glyph(i!("settings-2")).on_click(move |_, window, cx| dock::navigate(Route::Project(project.clone()), false, window, cx)))
        });
    }
    if let Some(route) = place {
        let link = platform::link(&route.path());
        let this = this.clone();
        menu = menu
            .separator()
            .item(Item::new("Duplicate tab").glyph(i!("copy-plus")).on_click(move |_, window, cx| {
                let _ = this.update(cx, |d, cx| {
                    d.front_pane(pane, window, cx);
                    d.open(route.clone(), window, cx)
                });
            }))
            .when_some(link, |m, link| {
                m.item(Item::new("Copy link").glyph(i!("link")).on_click(move |_, _, cx| {
                    cx.write_to_clipboard(ClipboardItem::new_string(link.clone()));
                    store(cx).update(cx, |s, cx| s.toast(Tone::Success, "Link copied", "", cx));
                }))
            });
    }
    menu
}

/// The tabs of a strip that stand somewhere against this one.
fn beside(dock: &Dock, id: u64, want: fn(usize, usize) -> bool) -> Vec<u64> {
    let Some((pane, at)) = dock.seat(id) else { return Vec::new() };
    dock.at(pane).map(|p| p.tabs.iter().enumerate().filter(|(n, _)| want(*n, at)).map(|(_, t)| t.id).collect()).unwrap_or_default()
}

impl Render for Dock {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let this = cx.entity();
        let narrow = ui::narrow();
        // Two panes side by side on a phone are two nobody can read.
        // Nothing puts them back, so it is the page that is asked: the first frame of one has no width yet.
        if narrow && self.panes.len() > 1 && platform::width(window) < 720. {
            self.stack();
        }
        if self.elsewhere(cx) {
            cx.defer_in(window, |this, window, cx| this.follow_space(window, cx));
        }
        // Here and not where tabs move: a project or an agent that has only now been heard of, or the setting
        // itself, is as good a reason.
        if !narrow
            && let Some(by) = prefs::get(cx).filing()
            && self.file(None, by, cx)
        {
            self.save();
        }
        // The window may be let out of full screen by its own key, which nobody tells the app about.
        if let Some(full) = &mut self.full {
            if window.is_fullscreen() {
                full.seen = true;
            } else if full.seen {
                cx.defer_in(window, |this, _, cx| this.leave_full(cx));
            }
        }
        let (held, front) = (self.pull.is_some_and(|p| p.ours && p.across), self.pane().front().map(|t| t.id));
        self.slide.take_if(|s| !narrow || Some(s.front) != front || !held && !s.settles());
        if self.slide.is_some() && !held {
            window.request_animation_frame();
        }
        // Asked ahead of the key and the menus that need to know.
        crate::browser::available(cx);
        let p = prefs::get(cx);
        self.bare.set(p.hide_tabs);
        self.head.set(strip_h(cx));
        let card = p.floating && !narrow;
        let carried = cx.has_active_drag();
        if !carried {
            (self.aim, self.grab, self.load) = (None, None, None);
        }
        if carried && !narrow {
            self.creep(window);
        } else {
            self.creeping.stop();
        }
        let whole = Place { first: true, top: true, corner: true, ..Default::default() };
        let body = match self.filled.filter(|p| self.at(*p).is_some()) {
            Some(pane) => self.draw(pane, whole, window, cx),
            None => self.node(Vec::new(), window, cx),
        };
        let bottom = self.bottom.map(|b| {
            let tall = motion::follow("bottom", if b.open { b.height } else { f32::from(strip_h(cx)) }, if carried { motion::AT_ONCE } else { motion::GLIDE }, window, cx);
            let inside = self.draw(b.pane, Place { under: true, ..Default::default() }, window, cx);
            let rim = grip("bottom-rim".into(), false, &c).on_drag(Rim(), |drag, _, _, cx| cx.new(|_| drag.clone()));
            col().flex_shrink_0().w_full().child(rim).child(div().w_full().h(gpui_kit::px(tall)).child(inside))
        });
        let floats: Vec<AnyElement> = (0..self.floats.len()).map(|n| self.over(n, &c, window, cx)).collect();
        let hand = self.pull.filter(|p| p.ours && narrow).map(|p| p.at());
        let open = if narrow || self.overview {
            motion::follow("overview", hand.unwrap_or(if self.overview && narrow { 1. } else { 0. }), if hand.is_some() { motion::AT_ONCE } else { motion::MORPH }, window, cx).clamp(0., 1.)
        } else {
            0.
        };
        #[cfg(target_os = "android")]
        crate::droid::panels::cover(crate::droid::panels::Over::Tabs, open > 0.01);
        let pulls = narrow.then(|| {
            let this = cx.entity();
            canvas(|bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal), move |_, hitbox, window, _| {
                let this = this.clone();
                window.on_mouse_event(move |e: &ScrollEvent, phase, window, cx| {
                    let bare = hitbox.should_handle_scroll(window);
                    if phase == DispatchPhase::Capture && this.update(cx, |d, cx| d.pulled(e, bare, window, cx)) {
                        cx.stop_propagation();
                    }
                });
            })
            .absolute()
            .inset_0()
        });
        let curtain = (open > 0.01).then(|| self.curtain(open, &c, window, cx));
        let landing = (carried && !narrow).then(|| self.landing(&c, cx));
        if self.lost == 0 {
            cx.on_next_frame(window, |this, window, cx| this.catch_keys(window, cx));
        }
        div()
            .id("dock")
            .track_focus(&self.focus)
            .relative()
            .size_full()
            .when(card, |d| d.pr(px(8.)).pb(px(8.)))
            .on_drag_move(cx.listener(|this, e: &DragMoveEvent<Rim>, _, cx| {
                let tall = f32::from(e.bounds.bottom() - e.event.position.y);
                let most = (f32::from(e.bounds.size.height) - 160.).max(120.);
                if let Some(bottom) = &mut this.bottom {
                    (bottom.height, bottom.open) = (tall.clamp(120., most), true);
                    this.save();
                    cx.notify();
                }
            }))
            .on_drag_move(cx.listener(|this, e: &DragMoveEvent<Haul>, _, cx| this.hauled(e, cx)))
            .when(narrow && self.overview, |d| list::escapes(d, cx))
            .child(col().size_full().child(div().flex_1().min_h_0().w_full().child(body)).children(bottom))
            .child(canvas(move |bounds, _, cx| this.update(cx, |dock, _| dock.bounds = bounds), |_, _, _, _| {}).absolute().inset_0())
            .children(floats)
            .children(landing)
            .children(curtain)
            .children(pulls)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_model_is_called_by_the_end_of_its_name() {
        assert_eq!(leaf("anthropic/claude-opus"), "claude-opus");
        assert_eq!(leaf("meridian-large"), "meridian-large");
        assert_eq!(leaf("odd/"), "odd/");
        assert_eq!(leaf(""), "");
    }
}
