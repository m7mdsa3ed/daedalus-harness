//! The project rail: a slim column of projects beside the sidebar, for who turns it on. A mark says which
//! project the thread list keeps to and goes nowhere by itself, and it stays when the list is folded away.

use crate::theme::px;
use crate::{
    cursor::Step,
    dock::{self, go},
    float::{self, Contextual as _, Item, Menu},
    i,
    motion::{Glider, Ground},
    prefs::{self, Prefs, RailLook, RailShape, RailSize, RailStatus},
    route::Route,
    sidebar::{Column, Sidebar, follow, leave, project_menu, start_thread, visit},
    store::{Activity, Store, store},
    theme::{Colors, colors},
    ui::{self, Button, Dim, Look, col, icon, key, row},
    wire::{Project, Session},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

/// The line a name takes under its mark.
const NAME: f32 = 15.;

/// The lengths of a rail as it was asked for. The page that loads the app draws the same ones (`index.html`).
#[derive(Clone, Copy, Debug, PartialEq)]
struct Cut {
    wide: f32,
    /// The room of a mark, across and down, and the face in it.
    across: f32,
    down: f32,
    face: f32,
    square: bool,
}

impl Cut {
    fn of(look: &RailLook) -> Self {
        let (room, face) = match look.size {
            RailSize::Small => (36., 24.),
            RailSize::Normal => (44., 32.),
            RailSize::Large => (54., 38.),
        };
        // A name needs more than its mark does.
        let (across, down, beside) = if look.names { (room + 20., room + NAME, 8.) } else { (room, room, 16.) };
        Self { wide: across + beside, across, down, face, square: look.marks == RailShape::Square }
    }

    /// The corners of a face that is this large.
    fn round(&self, size: f32) -> f32 {
        if self.square { size * 0.29 } else { size / 2. }
    }
}

/// How wide it is, in pixels of the screen.
pub fn wide(cx: &App) -> f32 {
    f32::from(px(Cut::of(&prefs::get(cx).rail_look).wide))
}

/// The same, and nothing where it is turned off.
pub fn width(cx: &App) -> f32 {
    if prefs::get(cx).project_rail { wide(cx) } else { 0. }
}

fn in_space(project: &Project, p: &Prefs) -> bool {
    p.space.is_empty() || project.space_ids.contains(&p.space)
}

/// The project that was picked on this server. One that is gone, or is in another space, is not picked.
fn picked<'a>(p: &Prefs, server: &str, projects: &'a [Project]) -> Option<&'a Project> {
    let id = p.rail_scope.get(server).filter(|_| p.project_rail)?;
    projects.iter().find(|project| project.id == *id && in_space(project, p))
}

/// The project the thread list keeps to, if it keeps to one.
pub fn scope<'a>(s: &'a Store, cx: &App) -> Option<&'a Project> {
    picked(prefs::get(cx), &s.server()?.id, &s.projects)
}

/// Keep the list to a project, or to none. The one that is picked already folds the list away.
fn pick(sidebar: &Entity<Sidebar>, project: Option<&str>, cx: &mut App) {
    let shared = store(cx);
    let s = shared.read(cx);
    let Some(server) = s.server().map(|s| s.id.clone()) else { return };
    let same = scope(s, cx).map(|p| p.id.as_str()) == project;
    // In a phone's drawer there is no list to fold.
    let folds = same && !ui::narrow() && prefs::get(cx).sidebar_open && !sidebar.read(cx).in_settings();
    sidebar.update(cx, |s, cx| s.show_settings(false, cx));
    let project = project.map(str::to_string);
    prefs::update(cx, move |p| {
        match project {
            Some(id) => p.rail_scope.insert(server, id),
            None => p.rail_scope.remove(&server),
        };
        if !ui::narrow() {
            p.sidebar_open = !folds;
        }
    });
}

/// What the threads of a project are up to.
#[derive(Clone, Copy, Default)]
struct Tally {
    needs: usize,
    running: usize,
    background: usize,
    unread: usize,
}

impl Tally {
    fn add(&mut self, s: &Store, t: &Session, cx: &App) {
        let activity = s.activity(t, cx);
        self.needs += matches!(activity, Activity::Waiting | Activity::Failed) as usize;
        self.running += matches!(activity, Activity::Running) as usize;
        self.background += matches!(activity, Activity::Background) as usize;
        self.unread += s.unread(t, cx) as usize;
    }

    /// What of it is drawn on a mark.
    fn shown(self, status: RailStatus) -> Self {
        match status {
            RailStatus::All => self,
            RailStatus::Needs => Self { needs: self.needs, ..Default::default() },
            RailStatus::None => Self::default(),
        }
    }

    fn told(&self, name: &str) -> String {
        let mut said = Vec::new();
        if self.needs > 0 {
            said.push(format!("{} {} you", self.needs, if self.needs == 1 { "needs" } else { "need" }));
        }
        if self.running > 0 {
            said.push(format!("{} running", self.running));
        }
        if self.background > 0 {
            said.push(format!("{} in the background", self.background));
        }
        if self.unread > 0 {
            said.push(format!("{} unread", self.unread));
        }
        if said.is_empty() { name.to_string() } else { format!("{name}: {}", said.join(", ")) }
    }
}

pub struct ProjectRail {
    sidebar: Entity<Sidebar>,
    on: Glider,
    scroll: ScrollHandle,
    /// All of it, and every mark and key in it, which are one stop of the Tab key.
    focus: FocusHandle,
    column: Column,
}

/// Where a mark or a key of the rail leads in a tab of its own.
fn route_of(id: &str) -> Option<Route> {
    Some(match id.strip_prefix("rail-")? {
        "all" => return None,
        "home" | "new" => Route::NewTab,
        "add" => Route::Settings("projects".into()),
        "inbox" => Route::Inbox,
        "settings" => Route::Settings(crate::settings::OVERVIEW.into()),
        project => Route::Project(project.into()),
    })
}

impl ProjectRail {
    pub fn new(sidebar: Entity<Sidebar>, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        cx.observe(&sidebar, |_, _, cx| cx.notify()).detach();
        cx.observe_global::<prefs::Held>(|_, cx| cx.notify()).detach();
        Self { sidebar, on: Glider::default(), scroll: ScrollHandle::new(), focus: cx.focus_handle(), column: Column::default() }
    }

    /// The keyboard comes to the project that is picked, or to where it was last.
    pub fn take_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.column.enter(window, cx) {
            self.focus.focus(window, cx);
        }
        cx.notify();
    }

    /// Whether it is on anything in here.
    pub fn has_focus(&self, window: &Window, cx: &App) -> bool {
        self.focus.contains_focused(window, cx)
    }

    /// A key, while anything in here has them. Right goes on to the list beside it.
    fn keyed(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some((step, on)) = self.column.step(e, window, cx) else { return };
        match step {
            Step::Leave => leave(window, cx),
            Step::OpenNew => match route_of(&on) {
                Some(route) if !e.is_held => visit(route, true, window, cx),
                _ => return,
            },
            Step::In if ui::narrow() || prefs::get(cx).sidebar_open => self.sidebar.update(cx, |s, cx| s.take_focus(window, cx)),
            _ => return,
        }
        cx.stop_propagation();
    }

    /// One mark: a project, or all of them. What its threads are up to is said on the face itself.
    fn mark(&self, project: Option<&str>, name: &str, face: AnyElement, tally: Tally, on: bool, ground: Hsla, cx: &App) -> Button {
        let c = colors(cx);
        let look = prefs::get(cx).rail_look;
        let cut = Cut::of(&look);
        let label: SharedString = if project.is_some() { name.to_string() } else { "All".to_string() }.into();
        let own: SharedString = format!("rail-{}", project.unwrap_or("all")).into();
        // Cut out of whatever the face lies on.
        let edge = if on { c.composer } else { ground };
        // All of them together would only say again what the marks under it say.
        let shown = if project.is_some() { tally.shown(look.status) } else { Tally::default() };
        let (sidebar, id) = (self.sidebar.clone(), project.map(str::to_string));
        Button::new(own.clone())
            .look(Look::Ghost)
            .when_some(self.column.keys(&own), |b, keys| b.track_focus(keys))
            .tip(tally.told(name))
            .beside(wide(cx) + 6.)
            .w(px(cut.across))
            .h(px(cut.down))
            .px_0()
            .rounded(px(14.))
            .content(
                col()
                    .relative()
                    .size_full()
                    .items_center()
                    .justify_center()
                    .children(self.column.seen(&own))
                    .when(on, |d| d.child(self.on.mark(&own)))
                    .child(
                        div()
                            .relative()
                            .flex_shrink_0()
                            .size(px(cut.face))
                            .child(face)
                            // A white logo on a light ground, and a black one on a dark, still has an edge.
                            .when(project.is_some(), |d| d.child(div().absolute().inset_0().rounded(px(cut.round(cut.face))).border_1().border_color(c.foreground.opacity(if c.dark { 0.16 } else { 0.1 }))))
                            // At work is said at the foot, so it can stand with either of the two at the top.
                            .when(shown.running + shown.background > 0, |d| {
                                let foot = row().absolute().bottom(px(-4.)).right(px(-4.)).size(px(13.)).justify_center().rounded_full().bg(edge);
                                d.child(if shown.running > 0 { foot.child(ui::beat(SharedString::from(format!("{own}-beat")), 7., c.success)) } else { foot.child(ui::behind(8., c.success)) })
                            })
                            // What waits for somebody comes before what is only new.
                            .when(shown.needs > 0, |d| d.child(count(shown.needs, edge, &c)))
                            .when(shown.needs == 0 && shown.unread > 0, |d| d.child(div().absolute().top(px(-4.)).right(px(-4.)).size(px(12.)).rounded_full().border(px(2.)).border_color(edge).bg(c.tint))),
                    )
                    .when(look.names, |d| {
                        d.child(div().w_full().h(px(NAME)).px(px(3.)).text_center().truncate().text_size(px(10.5)).line_height(px(NAME)).text_color(if on { c.foreground } else { c.muted_fg }).child(label))
                    }),
            )
            .on_click(move |_, _, cx| pick(&sidebar, id.as_deref(), cx))
    }
}

/// What the rail can be asked, on a right click where it is empty. Read as it is drawn, so what is
/// turned in it shows at once.
fn options(menu: Menu, cx: &App) -> Menu {
    fn set(cx: &mut App, edit: impl FnOnce(&mut RailLook)) {
        prefs::update(cx, |p| edit(&mut p.rail_look));
    }
    const SIZES: [RailSize; 3] = [RailSize::Small, RailSize::Normal, RailSize::Large];
    const SHAPES: [RailShape; 2] = [RailShape::Square, RailShape::Circle];
    const STATUS: [RailStatus; 3] = [RailStatus::All, RailStatus::Needs, RailStatus::None];
    let look = prefs::get(cx).rail_look;
    menu.width(300.)
        .label("Project rail")
        .choice(Some(i!("scaling")), "Size", vec!["Small".into(), "Normal".into(), "Large".into()], SIZES.iter().position(|v| *v == look.size), |n, _, cx| set(cx, |l| l.size = SIZES[n]))
        .choice(Some(i!("shapes")), "Marks", vec!["Square".into(), "Circle".into()], SHAPES.iter().position(|v| *v == look.marks), |n, _, cx| set(cx, |l| l.marks = SHAPES[n]))
        .choice(Some(i!("activity")), "Status", vec!["All".into(), "Needs you".into(), "None".into()], STATUS.iter().position(|v| *v == look.status), |n, _, cx| set(cx, |l| l.status = STATUS[n]))
        .item(Item::new("Names").glyph(i!("type")).switch(look.names).on_click(|_, _, cx| set(cx, |l| l.names = !l.names)))
        .item(Item::new("Darker than the sidebar").glyph(i!("palette")).switch(look.deep).on_click(|_, _, cx| set(cx, |l| l.deep = !l.deep)))
        .separator()
        .item(Item::new("Hide the rail").glyph(i!("eye-off")).on_click(|_, _, cx| prefs::update(cx, |p| p.project_rail = false)))
}

/// How deep the fade is at the top and at the foot of a column that is this far down, out of this much.
/// It comes with the first pixels that are out of sight, and at an end there is none.
fn fades(down: f32, most: f32, deep: f32) -> (f32, f32) {
    (down.clamp(0., deep), (most - down).clamp(0., deep))
}

/// What passes the ends of the column goes into its ground, so that there is more can be seen.
fn ends(scroll: &ScrollHandle, ground: Hsla) -> impl IntoElement + use<> {
    let at = scroll.clone();
    // Read as it is painted: where the column is has been settled by then.
    canvas(|_, _, _| {}, move |bounds, _, window, _| {
        let (top, foot) = fades(-f32::from(at.offset().y), f32::from(at.max_offset().y), f32::from(px(36.)));
        let mut edge = |y: Pixels, deep: f32, angle: f32| {
            if deep > 0. {
                let edge = Bounds::new(point(bounds.left(), y), size(bounds.size.width, gpui_kit::px(deep)));
                window.paint_quad(fill(edge, linear_gradient(angle, linear_color_stop(ground, 0.), linear_color_stop(ground.opacity(0.), 1.))));
            }
        };
        edge(bounds.top(), top, 180.);
        edge(bounds.bottom() - gpui_kit::px(foot), foot, 0.);
    })
    .absolute()
    .inset_0()
}

/// How many wait for somebody, on the corner of what they wait in.
fn count(n: usize, edge: Hsla, c: &Colors) -> Div {
    let said = if n > 9 { "9+".to_string() } else { n.to_string() };
    row().absolute().top(px(-7.)).right(px(-7.)).h(px(18.)).min_w(px(18.)).px(px(3.)).justify_center().rounded_full().border(px(2.)).border_color(edge).bg(c.warning).text_color(c.background).text_size(px(10.)).line_height(px(14.)).font_weight(FontWeight::BOLD).child(said)
}

impl Render for ProjectRail {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let p = prefs::get(cx).clone();
        // A step below the sidebar, so the two read as two things without a line between them.
        let ground = if p.rail_look.deep { crate::theme::mix(c.chrome, if c.dark { 75. } else { 95. }, black()) } else { c.chrome };
        let cut = Cut::of(&p.rail_look);
        let clear = wide(cx) + 6.;
        let shared = store(cx);
        let s = shared.read(cx);
        let settings = self.sidebar.read(cx).in_settings();
        let here = scope(s, cx).map(|p| p.id.clone());
        let (mut all, mut waiting) = (Tally::default(), 0);
        let mut projects: Vec<(&Project, Tally)> = s.projects.iter().filter(|x| in_space(x, &p)).map(|x| (x, Tally::default())).collect();
        for t in s.sessions.iter().filter(|t| t.is_listed() && t.deleted_at.is_none() && t.closed_at.is_none()) {
            // The inbox is about every thread there is, as it is in the sidebar.
            waiting += matches!(s.activity(t, cx), Activity::Waiting | Activity::Failed) as usize;
            if t.hidden_at.is_some() {
                continue;
            }
            if let Some((_, own)) = projects.iter_mut().find(|(x, _)| x.id == t.project_id) {
                own.add(s, t, cx);
                all.add(s, t, cx);
            }
        }
        let coming = s.arriving() && s.projects.is_empty();
        let folded = !ui::narrow() && !p.sidebar_open;
        let named = |id: &str| SharedString::from(format!("rail-{id}"));
        let mut ids = vec![named("home"), named("all")];
        ids.extend(projects.iter().map(|(x, _)| named(&x.id)));
        ids.extend([("add", !coming), ("new", folded), ("inbox", true), ("settings", true)].into_iter().filter(|(_, there)| *there).map(|(id, _)| named(id)));
        self.column.lay(ids, Some(&*named(here.as_deref().unwrap_or("all"))), Some(&self.scroll), window, cx);
        let marks: Vec<Button> = projects
            .iter()
            .map(|(x, tally)| {
                let id = x.id.clone();
                self.mark(Some(&x.id), &x.name, ui::project_tile(&x.name, &x.logo_url, cut.face, cut.round(cut.face), cx), *tally, !settings && here.as_deref() == Some(x.id.as_str()), ground, cx).context(move |menu, _, _| project_menu(menu, &id))
            })
            .collect();
        let every = !settings && here.is_none();
        let face = row().flex_shrink_0().size(px(cut.face)).justify_center().child(icon(i!("messages-square"), cut.face * 0.62, if every { c.foreground } else { c.muted_fg }));
        let every = self.mark(None, "All threads", face.into_any_element(), all, every, ground, cx);
        let column = &self.column;
        let foot_key = |id: &'static str, glyph: ui::Glyph, tip: &'static str| key(id, glyph, tip).dim(Dim::Md).size(px(36.)).beside(clear).when_some(column.keys(id), |b, keys| b.track_focus(keys));
        // The sidebar has a line for this one. It is here for as long as that is folded away.
        let start = ui::fold("rail-start", folded, window, cx, |_, _| {
            foot_key("rail-new", i!("message-square-plus"), if here.is_some() { "New thread in this project" } else { "New thread" })
                .on_click(move |e, window, cx| {
                    match &here {
                        Some(id) => start_thread(Some(id), window, cx),
                        None => dock::navigate(Route::NewTab, true, window, cx),
                    }
                    follow(e, window, cx);
                })
                .into_any_element()
        });
        let inbox = cx.try_global::<dock::Current>().is_some_and(|d| d.0.read(cx).route() == Some(&Route::Inbox));
        let sidebar = self.sidebar.clone();
        // Folded away, the settings cannot be what is on the screen.
        let settings = settings && (ui::narrow() || p.sidebar_open);
        col()
            .key_context("Sidebar")
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::keyed))
            .relative()
            .size_full()
            .bg(ground)
            .context(|menu, _, cx| options(menu, cx))
            // Folded, it meets the page itself, and in the sidebar's own colour nothing else parts them.
            .when(!p.rail_look.deep || (!p.floating && !ui::narrow() && !p.sidebar_open), |d| d.border_r_1().border_color(c.border))
            .child(self.on.ground(Ground::new(c.composer, 14.).line(c.rim).shadow(ui::shadow_card(&c))))
            .child(
                row()
                    .h(crate::tabs::strip_h(cx))
                    .pt(crate::tabs::air(cx))
                    .pb(crate::tabs::air(cx) / 2.)
                    .flex_shrink_0()
                    .justify_center()
                    .child(Button::new("rail-home").look(Look::Ghost).dim(Dim::Md).when_some(self.column.keys("rail-home"), |b, keys| b.track_focus(keys)).tip("Home").beside(clear).w(px(32.)).px_0().content(icon(i!("daedalus"), 19., c.tint)).on_click(|e, window, cx| {
                        go(Route::NewTab, e, window, cx);
                        follow(e, window, cx);
                    })),
            )
            .child(
                div().relative().flex_1().min_h_0().child(div().id("rail-marks").size_full().overflow_y_scroll().track_scroll(&self.scroll).child(
                    col()
                        .items_center()
                        .gap(px(4.))
                        .py(px(6.))
                        .child(every)
                        .child(div().flex_shrink_0().my(px(4.)).w(px(20.)).h(px(1.)).bg(c.foreground.opacity(0.12)))
                        .children(marks)
                        .when(coming, |d| d.children((0..3usize).map(|n| row().flex_shrink_0().w(px(cut.across)).h(px(cut.down)).justify_center().child(ui::skeleton(("rail-coming", n), cut.face, cut.face, &c)))))
                        .when(!coming, |d| {
                            d.child(
                                Button::new("rail-add")
                                    .look(Look::Ghost)
                                    .when_some(self.column.keys("rail-add"), |b, keys| b.track_focus(keys))
                                    .tip("Add a project")
                                    .beside(clear)
                                    .w(px(cut.across))
                                    .h(px(cut.face + 14.))
                                    .px_0()
                                    .rounded(px(14.))
                                    .content(row().relative().children(self.column.seen("rail-add")).size(px(cut.face)).justify_center().rounded(px(cut.round(cut.face))).border_1().border_dashed().border_color(c.foreground.opacity(0.25)).child(icon(i!("plus"), 14., c.muted_fg)))
                                    .on_click(|e, window, cx| {
                                        go(Route::Settings("projects".into()), e, window, cx);
                                        follow(e, window, cx);
                                    }),
                            )
                        }),
                )).child(ends(&self.scroll, ground)),
            )
            .child(
                col()
                    .flex_shrink_0()
                    .items_center()
                    .gap(px(2.))
                    .py(px(8.))
                    .children(start)
                    .child(
                        div()
                            .relative()
                            .child(foot_key("rail-inbox", i!("bell"), "Inbox").alive().when(inbox, |b| b.tint(c.tint).bg(c.tint.opacity(0.12))).on_click(|e, window, cx| {
                                go(Route::Inbox, e, window, cx);
                                follow(e, window, cx);
                            }).context(|menu, _, _| float::opens(menu, Route::Inbox)))
                            .when(waiting > 0, |d| d.child(count(waiting, ground, &c).top(px(0.)).right(px(-1.)))),
                    )
                    .child(foot_key("rail-settings", i!("settings"), if settings { "Back to threads" } else { "Settings" }).alive().when(settings, |b| b.tint(c.tint).bg(c.tint.opacity(0.12))).on_click(move |e, window, cx| {
                        sidebar.update(cx, |s, cx| s.show_settings(!settings, cx));
                        if settings {
                            return;
                        }
                        if !ui::narrow() {
                            prefs::update(cx, |p| p.sidebar_open = true);
                        }
                        // The menu of them is what was asked for, and it is in the sidebar.
                        if e.is_keyboard() {
                            sidebar.update(cx, |s, cx| s.take_focus(window, cx));
                        }
                        go(Route::Settings(crate::settings::OVERVIEW.into()), e, window, cx)
                    })),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_pick_is_one_servers_and_holds_while_its_project_can_be_seen() {
        let project = |id: &str, space: &str| Project { id: id.into(), space_ids: vec![space.into()], ..Default::default() };
        let projects = [project("a", "work"), project("b", "home")];
        let mut p = Prefs { project_rail: true, ..Default::default() };
        p.rail_scope.insert("one".into(), "a".into());
        p.rail_scope.insert("two".into(), "gone".into());
        let on = |p: &Prefs, server: &str| picked(p, server, &projects).map(|x| x.id.clone());
        assert_eq!(on(&p, "one").as_deref(), Some("a"));
        assert_eq!((on(&p, "two"), on(&p, "three")), (None, None));
        p.space = "home".into();
        assert_eq!(on(&p, "one"), None);
        p.space = "work".into();
        assert_eq!(on(&p, "one").as_deref(), Some("a"));
        // Without the rail nothing on the screen says why threads are missing, so none are.
        p.project_rail = false;
        assert_eq!(on(&p, "one"), None);
    }

    #[test]
    fn a_mark_opens_its_projects_page_in_a_new_tab() {
        assert_eq!(route_of("rail-shop"), Some(Route::Project("shop".into())));
        assert_eq!((route_of("rail-inbox"), route_of("rail-all")), (Some(Route::Inbox), None));
    }

    #[gpui_kit::test]
    fn the_rail_is_one_stop_with_the_arrows_inside(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Prefs { project_rail: true, ..Default::default() }, cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
            store(cx).update(cx, |s, _| s.projects = ["a", "b"].map(|id| Project { id: id.into(), name: id.into(), ..Default::default() }).into());
        });
        let (rail, cx) = cx.add_window_view(|window, cx| {
            let sidebar = cx.new(|cx| Sidebar::new(window, cx));
            ProjectRail::new(sidebar, cx)
        });
        cx.run_until_parked();
        cx.update(|window, cx| rail.update(cx, |r, cx| r.take_focus(window, cx)));
        cx.run_until_parked();
        // It comes in at what is picked, which is all of them, and that has the sign over it.
        for (key, on) in [("down", "rail-a"), ("down", "rail-b"), ("home", "rail-home"), ("end", "rail-settings")] {
            cx.simulate_keystrokes(key);
            cx.update(|window, cx| {
                let r = rail.read(cx);
                assert!(r.column.keys(on).is_some_and(|keys| keys.is_focused(window)), "{key}");
                assert!(r.has_focus(window, cx));
            });
        }
    }

    #[test]
    fn a_mark_says_what_its_threads_are_up_to() {
        assert_eq!(Tally::default().told("Harness"), "Harness");
        assert_eq!(Tally { needs: 1, running: 2, background: 1, unread: 3 }.told("Harness"), "Harness: 1 needs you, 2 running, 1 in the background, 3 unread");
        let drawn = |status| { let t = Tally { needs: 1, running: 2, background: 4, unread: 3 }.shown(status); (t.needs, t.running, t.background, t.unread) };
        assert_eq!([RailStatus::All, RailStatus::Needs, RailStatus::None].map(drawn), [(1, 2, 4, 3), (1, 0, 0, 0), (0, 0, 0, 0)]);
    }

    #[test]
    fn the_column_fades_only_where_there_is_more() {
        assert_eq!(fades(0., 0., 36.), (0., 0.));
        assert_eq!(fades(0., 200., 36.), (0., 36.));
        assert_eq!(fades(10., 200., 36.), (10., 36.));
        assert_eq!(fades(200., 200., 36.), (36., 0.));
        // Pulled past its end by a finger.
        assert_eq!(fades(-20., 200., 36.), (0., 36.));
    }

    #[test]
    fn a_name_makes_room_for_itself_at_every_size() {
        for size in [RailSize::Small, RailSize::Normal, RailSize::Large] {
            let bare = Cut::of(&RailLook { size, ..Default::default() });
            let named = Cut::of(&RailLook { size, names: true, ..Default::default() });
            assert!(named.wide > bare.wide && named.down > bare.down && named.face == bare.face);
            assert!(bare.wide > bare.across && bare.across > bare.face && named.wide > named.across);
        }
    }
}
