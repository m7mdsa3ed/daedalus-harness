//! How the dock is drawn: its strips and what each tab says, the menus on them, the list of every tab,
//! and the marks that say where a carried one would land.

use crate::{
    caption,
    dock::{self, Aim, Dock, DockEvent, Pane, Preset, Pull, Side, Tab, presets},
    float::{self, Contextual as _, From, Item, Menu},
    i, keys,
    motion::{self, Ground},
    pages, panel, platform, prefs,
    route::Route,
    splits::{self, Node, side_at},
    store::{Activity, Tone, store},
    theme::{Colors, colors, header_h, px},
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

/// The row of tabs, with the air around it that a page drawn as a card has on its other sides.
pub fn strip_h(cx: &App) -> Pixels {
    header_h() + air(cx) + air(cx) / 2.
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
    tab: u64,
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
fn leaf(model: &str) -> &str {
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

    fn face(&self, tab: &Tab, cx: &App) -> Face {
        let title = self.name(tab, cx);
        let shared = store(cx);
        let s = shared.read(cx);
        let said = tab.view.as_ref().map(|v| panel::said(v, cx)).unwrap_or_default();
        let mut face = Face { title: title.clone(), detail: tab.route.label(s).1, age: String::new(), tip: String::new(), status: said.status, copy: 0 };
        let mut tip = vec![title.to_string()];
        let project = self.project_of(&tab.route, cx).and_then(|id| s.project(&id)).cloned();
        let session = if let Route::Thread(id) = &tab.route { s.session(id) } else { None };
        if let Some(t) = session {
            let parts = [t.draft.then_some("Draft"), project.as_ref().map(|p| p.name.as_str()), Some(leaf(&t.model))];
            face.detail = parts.into_iter().flatten().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
            if !t.draft {
                face.age = ui::time::age(t.activity_at());
            }
            face.status = match s.activity(t, cx) {
                Activity::Running | Activity::Opening => Some((panel::Tone::Running, "Working".into())),
                Activity::Waiting => Some((panel::Tone::Attention, "Waiting on you".into())),
                Activity::Failed => Some((panel::Tone::Warn, "The last turn failed".into())),
                _ => None,
            };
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

    /// The same in a list, where a thread has the room to wear its project too.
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

    fn tab_view(&self, pane: &Pane, index: usize, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let p = prefs::get(cx);
        let (details, marks) = (p.tab_details, p.tab_marks);
        let tab = &pane.tabs[index];
        let (id, pane_id, active, pinned) = (tab.id, pane.id, index == pane.active, tab.pinned);
        let face = self.face(tab, cx);
        let title = face.title.clone();
        let bare = pinned;
        let tone = if active { c.foreground } else { c.muted_fg };
        let mark = (marks || bare).then(|| self.mark(tab, tone, cx));
        let running = matches!(face.status, Some((panel::Tone::Running, _)));
        // It opens out of nothing.
        let width = motion::arrive(("tab-width", id), 34., if bare { PIN } else if active { FRONT } else { WIDE }, motion::GLIDE, window, cx);
        let tall = f32::from(header_h()) / crate::theme::scale() - 6.;
        let this = cx.entity().downgrade();
        let menu = { let this = this.clone(); move |menu: Menu, _: &mut Window, cx: &mut App| tab_menu(menu, &this, id, cx) };
        let strip = if self.flush(self.afloat(pane_id), cx) { c.background } else { c.chrome };
        let under = if active { c.background } else { ui::blend(strip, c.foreground, 0.05) };
        let flashed = (self.flash.0 == id).then_some(self.flash.1);
        let keys = row()
            .absolute()
            .right(px(5.))
            .rounded_full()
            .child(row().opacity(0.).group_hover("tab", move |s| s.opacity(1.).bg(under)).rounded_full().child(key(("tab-menu", id), i!("ellipsis-vertical"), format!("Actions for {title}")).dim(Dim::Xs).size(px(24.)).rounded_full().menu_from(From::TopRight, menu.clone())))
            .child(if pinned {
                let pin = key(("tab-pin", id), i!("pin"), format!("Unpin {title}")).dim(Dim::Xs).size(px(24.)).rounded_full().on_click(cx.listener(move |this, _, _, cx| this.pin(id, cx)));
                match flashed {
                    // Asked to show something else, it says why it did not.
                    Some(n) => div().rounded_full().child(pin).with_animation(("pin-flash", n), Animation::new(std::time::Duration::from_millis(900)), move |d, t| d.bg(c.tint.opacity(0.45 * (t * std::f32::consts::PI).sin()))).into_any_element(),
                    None => pin.into_any_element(),
                }
            } else {
                row().opacity(0.).group_hover("tab", move |s| s.opacity(1.).bg(under)).rounded_full().child(key(("tab-close", id), i!("x"), format!("Close {title}")).dim(Dim::Xs).size(px(24.)).rounded_full().on_click(cx.listener(move |this, _, window, cx| this.close(id, window, cx)))).into_any_element()
            });
        let name = div().flex_1().min_w_0().truncate().text_size(px(13.5)).line_height(px(17.)).when(active, |d| d.font_weight(FontWeight::MEDIUM)).text_color(tone);
        let words = col()
            .flex_1()
            .min_w_0()
            .child(
                row()
                    .gap(px(6.))
                    .child(if running { name.child(ui::shimmer(("tab-name", id), title.clone(), c.foreground)) } else { name.child(title.clone()) })
                    .when(face.copy > 1, |d| d.child(div().flex_shrink_0().px(px(6.)).rounded_full().bg(c.foreground.opacity(0.08)).text_size(px(10.)).line_height(px(15.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(face.copy.to_string())))
                    .children(panel::dot(&face.status, &c)),
            )
            .when(details && !face.detail.is_empty(), |d| {
                d.child(row().gap(px(8.)).text_size(px(11.5)).line_height(px(14.)).text_color(c.muted_fg).child(div().flex_1().min_w_0().truncate().child(face.detail.clone())).when(!face.age.is_empty(), |d| d.child(div().flex_shrink_0().opacity(0.8).child(face.age.clone()))))
            });
        let shell = row()
            .id(("tab", id))
            .role(Role::Tab)
            .aria_label(title.clone())
            .aria_selected(active)
            .group("tab")
            .relative()
            .h(px(tall))
            .w_full()
            .overflow_hidden()
            .gap(px(8.))
            .when(bare, |d| d.justify_center())
            // The keys lie over the end of the words where a pointer brings them out.
            .when(!bare, |d| d.px(px(11.)))
            .rounded(px(10.))
            // Only the one in front is a shape. The rest are a mark and a name until they are pointed at.
            .when(!active, |d| d.hover(|s| s.bg(c.foreground.opacity(0.05))))
            .cursor_pointer()
            .on_click(cx.listener(move |this, _, window, cx| this.activate(pane_id, index, window, cx)))
            .when(!pinned, |d| d.on_mouse_down(MouseButton::Middle, cx.listener(move |this, _, window, cx| this.close(id, window, cx))))
            .on_drag(Carried { tab: id, title: title.clone() }, |drag, _, _, cx| cx.new(|_| drag.clone()))
            .when(active, |d| d.child(pane.glider.mark(id)))
            .when(!float::busy(), |d| d.tooltip(ui::tip_of(face.tip.clone())))
            .children(mark.map(|m| {
                let mark = div().relative().flex_shrink_0().child(m).when(bare, |d| d.children(panel::dot(&face.status, &c).map(|dot| div().absolute().top(px(-3.)).right(px(-3.)).child(dot))));
                // With no name to light up, its mark says it is at work.
                if bare && running && !motion::calm() { motion::round(1_600, |t| mark.opacity(0.4 + 0.6 * (t * std::f32::consts::PI).sin())).into_any_element() } else { mark.into_any_element() }
            }))
            .when(!bare, |d| d.child(words).child(keys))
            .when_some(flashed.filter(|_| bare), |d, n| {
                d.child(div().absolute().inset_0().rounded(px(10.)).with_animation(("pin-flash", n), Animation::new(std::time::Duration::from_millis(900)), move |d, t| d.bg(c.tint.opacity(0.3 * (t * std::f32::consts::PI).sin()))))
            })
            .context(menu);
        div()
            .w(px(width))
            .map(|d| if active || bare { d.flex_shrink_0() } else { d.flex_shrink(1.).min_w(px(width.min(THIN))) })
            .child(motion::shared(("tab", id), (pane_id, index), shell))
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
            // The sidebar has the search box; without it there is only this.
            .when(away, |d| {
                d.child(div().relative().child(canvas(move |bounds, _, _| seen.set(bounds), |_, _, _, _| {}).absolute().inset_0()).child(key("palette-key", i!("search"), "Search threads and commands").on_click(cx.listener(move |_, _, _, cx| cx.emit(DockEvent::Palette(from.get()))))))
            })
            .child(key("assistant-key", crate::voice::mark().0, crate::voice::mark().1).on_click(|_, window, cx| window.dispatch_action(Box::new(keys::ToggleAssistant), cx)))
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

    /// A phone has no strip. What it would do is in two pills over the page: the sidebar in one
    /// corner, and in the other the assistant, a new tab and the menu of what is in front.
    fn pills(&self, front: Option<u64>, rest: AnyElement, cx: &mut Context<Self>) -> [AnyElement; 3] {
        let c = colors(cx);
        let pill = || row().flex_shrink_0().h(px(PILL)).rounded_full().bg(c.composer).border_1().border_color(c.foreground.opacity(if c.dark { 0.13 } else { 0.1 })).shadow(ui::shadow_card(&c));
        let press = |id: &'static str, glyph: Glyph, name: &'static str| ui::Button::new(id).tip(name).look(Look::Ghost).content(icon(glyph, 18., c.foreground)).w(px(PILL)).h_full().px_0().rounded_full();
        let this = cx.entity().downgrade();
        [
            pill().child(press("sidebar-toggle", i!("menu"), "Show the sidebar").on_click(cx.listener(|_, _, _, cx| cx.emit(DockEvent::ToggleSidebar)))).into_any_element(),
            rest,
            pill()
                .child(press("assistant-key", crate::voice::mark().0, crate::voice::mark().1).on_click(|_, window, cx| window.dispatch_action(Box::new(keys::ToggleAssistant), cx)))
                .child(press("new-tab", i!("plus"), "New tab").on_click(cx.listener(|this, _, window, cx| this.open(Route::NewTab, window, cx))))
                .children(front.map(|id| press("tab-menu", i!("ellipsis-vertical"), "More").menu_from(From::TopRight, move |menu, _, cx| tab_menu(menu, &this, id, cx))))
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
        let (view, key_of, turn) = (front.and_then(|t| t.view.clone()), front.map_or(0, |t| t.id), front.map_or(0, |t| t.turn));
        let (glider, way, strip) = (pane.glider.clone(), pane.way, pane.strip.clone());
        // A tab widens as it comes, so its end moves out of sight until it has settled.
        let shown = front.map(|t| t.id);
        if pane.shown.get().0 != shown {
            pane.shown.set((shown, 40));
        }
        // Counted in frames: a page that is still loading draws its first few far apart.
        let left = pane.shown.get().1;
        if left > 0 && !narrow {
            pane.shown.set((shown, left - 1));
            strip.scroll_to_item(pane.active);
            window.request_animation_frame();
        }
        let tabs: Vec<AnyElement> = if bare {
            Vec::new()
        } else {
            (0..count).map(|n| self.tab_view(pane, n, window, cx)).collect()
        };
        let folded = place.under && self.bottom.is_some_and(|b| !b.open);
        let lit = motion::follow(("pane-lit", pane_id), if self.panes.len() > 1 && self.focused == pane_id { 1. } else { 0. }, motion::QUICK, window, cx);
        let ground = Ground::new(c.background, 10.).line(c.foreground.opacity(if c.dark { 0.13 } else { 0.1 })).shadow(ui::shadow_edge());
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
        let runs = laid && front.is_some_and(|t| pages::runs_under(&t.route));
        if let Some(view) = &view {
            panel::set_cover(view.entity_id(), if runs { covered } else { Pixels::ZERO }, cx);
        }
        let blurs = runs && covered > Pixels::ZERO;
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
                .when(place.first && !narrow, |d| d.child(self.corner(cx)))
                .when(!bare, |d| {
                    d.child(
                        div().relative().min_w_0().child(glider.ground(ground)).child(
                            row()
                                .id(("strip", pane_id))
                                .role(Role::TabList)
                                .min_w_0()
                                .gap(px(2.))
                                .py(px(3.))
                                .overflow_x_scroll()
                                .track_scroll(&strip)
                                .children(tabs),
                        ),
                    )
                    .child(key(("new-tab", pane_id), i!("plus"), format!("New tab ({})", ui::chord(&keys::spoken("new-tab", cx)))).on_click(cx.listener(move |this, _, window, cx| {
                        this.focused = pane_id;
                        this.open(Route::NewTab, window, cx)
                    })))
                    .when(count >= LIST_FROM, |d| d.child(key(("tab-list", pane_id), i!("chevron-down"), format!("Switch tabs ({count})")).on_click(cx.listener(move |_, _, window, cx| tab_list(cx.entity().downgrade(), pane_id, window, cx)))))
                })
                .map(|d| if narrow { d.children(self.pills(shown, rest, cx)) } else { d.child(rest) })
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
                            .when(!runs, |d| d.pt(covered))
                            .when_some(view, |d, v| d.child(ui::arrive(("page", key_of * 1_000 + turn), way, div().relative().size_full().child(v.cached(StyleRefinement::default().size_full()))))),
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

    /// Where a tab let go of here would go.
    fn aim_at(&self, at: Point<Pixels>) -> Option<Aim> {
        let rects = self.rects.borrow();
        let docked = self.filled.map_or_else(|| self.order(), |p| vec![p]);
        let all = self.floats.iter().rev().map(|f| f.pane).chain(self.bottom.map(|b| b.pane)).chain(docked);
        let (pane, rect) = all.filter_map(|id| Some((id, *rects.get(&id)?))).find(|(_, r)| r.contains(&at))?;
        let own = self.at(pane)?;
        let bare = self.bare.get() && !self.afloat(pane);
        let head = if bare { Pixels::ZERO } else { self.head.get() };
        if at.y < rect.top() + head {
            let along = own.strip.offset().x;
            let middle = |n: usize| own.strip.bounds_for_item(n).map(|b| b.center().x + along);
            let slot = (0..own.tabs.len()).find(|n| middle(*n).is_some_and(|x| at.x < x)).unwrap_or(own.tabs.len());
            return Some(Aim::Slot(pane, slot));
        }
        let body = Bounds::from_corners(point(rect.left(), rect.top() + head), rect.bottom_right());
        Some(Aim::Pane(pane, side_at(body, at).filter(|_| self.docked(pane))))
    }

    /// Over everything while a tab is carried: it hears where the pointer is, and marks the place.
    fn landing(&self, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let origin = self.bounds.origin;
        let rects = self.rects.borrow();
        let mark = self.aim.and_then(|aim| {
            let (Aim::Pane(pane, _) | Aim::Slot(pane, _)) = aim;
            let (rect, own) = (*rects.get(&pane)?, self.at(pane)?);
            let head = if self.bare.get() && !self.afloat(pane) { Pixels::ZERO } else { self.head.get() };
            Some(match aim {
                Aim::Pane(_, side) => div().absolute().left(rect.left() - origin.x).top(rect.top() - origin.y + head).w(rect.size.width).h(rect.size.height - head).child(dock::landing(side, c)),
                Aim::Slot(_, at) => {
                    let along = own.strip.offset().x;
                    let left = own.strip.bounds_for_item(at).map(|b| b.left()).or_else(|| own.strip.bounds_for_item(at.checked_sub(1)?).map(|b| b.right() + px(4.)))?;
                    let within = own.strip.bounds();
                    let x = (left + along - px(3.)).clamp(within.left() - px(3.), within.right() + px(1.));
                    div().absolute().left(x - origin.x).top(rect.top() - origin.y + px(6.)).w(px(2.)).h(head - px(12.)).rounded_full().bg(c.tint)
                }
            })
        });
        div()
            .id("landing")
            .absolute()
            .inset_0()
            .on_drag_move(cx.listener(|this, e: &DragMoveEvent<Carried>, _, cx| {
                let next = this.aim_at(e.event.position);
                if std::mem::replace(&mut this.aim, next) != next {
                    cx.notify();
                }
            }))
            .on_drop(cx.listener(|this, drag: &Carried, window, cx| {
                if let Some(aim) = this.aim.take() {
                    this.drop_at(drag.tab, aim, window, cx);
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
        let next = if sizing {
            [was[0], was[1], (was[2] + dx).clamp(280., (wide - was[0]).max(280.)), (was[3] + dy).clamp(180., (tall - was[1]).max(180.))]
        } else {
            // Never so far out that it cannot be taken hold of again.
            [(was[0] + dx).clamp(0., (wide - was[2]).max(0.)), (was[1] + dy).clamp(0., (tall - was[3]).max(0.)), was[2], was[3]]
        };
        if let Some(f) = self.floats.iter_mut().find(|f| f.pane == pane) {
            f.at = next;
        }
        self.save();
        cx.notify();
    }

    /// A finger on the top of a phone's page, or on the head of the list that came down over it. The
    /// list lies over the pills as soon as it moves, so this hears the pan before either of them. Across,
    /// it is the tab beside, once it is let go of. `bare` is false under the drawer or a sheet.
    fn pulled(&mut self, e: &ScrollEvent, bare: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let gone = crate::wheel::whole(e);
        match e.touch_phase {
            TouchPhase::Started => {
                let head = if self.overview { px(52.) } else { header_h() };
                self.pull = (bare && e.position.y < self.bounds.top() + under_bar(window) + head).then(|| Pull::new(self.overview));
            }
            TouchPhase::Moved if self.pull.is_some_and(|p| p.spent) => return e.source == ScrollSource::Touch,
            TouchPhase::Moved => {}
            TouchPhase::Ended | TouchPhase::Cancelled => {
                let Some(pull) = self.pull.take().filter(|p| p.ours) else { return false };
                if pull.across {
                    if e.touch_phase == TouchPhase::Ended {
                        self.pull = Some(Pull { ours: false, spent: true, ..pull });
                        if let Some(by) = pull.turns().filter(|_| self.pane().tabs.len() > 1) {
                            self.step(by, window, cx);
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
        if !pull.go(f32::from(gone.x) / scale, f32::from(gone.y) / scale) {
            self.pull = None;
            return false;
        }
        let ours = pull.ours;
        if ours && !pull.across {
            cx.notify();
        }
        ours
    }

    /// Every tab, over the whole of a phone's screen. It comes down from the top of it.
    fn curtain(&mut self, open: f32, c: &Colors, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let full = self.bounds.size.height;
        let bar = under_bar(window);
        let head = header_h() + bar;
        let shut = cx.listener(|this: &mut Self, _: &ClickEvent, _, cx| {
            this.overview = false;
            cx.notify();
        });
        let count = self.pane().tabs.len();
        let pane = self.pane().id;
        let this = cx.entity().downgrade();
        let done: Rc<dyn Fn(&mut Window, &mut App)> = Rc::new(move |_, cx| {
            let _ = this.update(cx, |d, cx| {
                d.overview = false;
                cx.notify();
            });
        });
        let fresh = done.clone();
        div()
            .id("tab-overview")
            .role(Role::Dialog)
            .aria_label(format!("Tabs, {count} open"))
            .absolute()
            .top_0()
            .left_0()
            .right_0()
            .h(head + (full - head) * open)
            .overflow_hidden()
            .occlude()
            .bg(c.chrome)
            .opacity((open * 4.).min(1.))
            .shadow(ui::shadow_float(c))
            .child(
                col()
                    .absolute()
                    .top_0()
                    .left_0()
                    .right_0()
                    .h(full)
                    .pt(bar)
                    .opacity(((open - 0.2) / 0.8).clamp(0., 1.))
                    .child(
                        row()
                            .h(px(52.))
                            .px(px(16.))
                            .gap(px(8.))
                            .child(div().text_size(px(16.)).font_weight(FontWeight::SEMIBOLD).child("Tabs"))
                            .child(ui::chip(count.to_string(), c))
                            .child(div().flex_1())
                            .when(count > 1, |d| d.child(button("overview-close-all", "Close all").look(Look::Ghost).on_click(cx.listener(move |this, _, window, cx| {
                                all_shut(this, pane, window, cx);
                                this.overview = false;
                            }))))
                            .child(button("overview-done", "Done").look(Look::Outline).glyph(i!("chevron-up")).on_click(shut)),
                    )
                    .child(div().id("overview-rows").flex_1().min_h_0().overflow_y_scroll().px(px(8.)).pb(px(16.)).child(self.every(pane, 44., c, done, cx)))
                    .child(div().px(px(12.)).py(px(8.)).border_t_1().border_color(c.border).child(button("overview-new", "New tab").look(Look::Outline).dim(Dim::Md).glyph(i!("plus")).w_full().on_click(cx.listener(move |this, _, window, cx| {
                        this.open(Route::NewTab, window, cx);
                        let fresh = fresh.clone();
                        window.defer(cx, move |window, cx| fresh(window, cx));
                    })))),
            )
            .into_any_element()
    }

    /// The tabs of a strip as a list, and the threads that were last at work and have none.
    fn every(&self, pane: u64, tall: f32, c: &Colors, done: Rc<dyn Fn(&mut Window, &mut App)>, cx: &App) -> Div {
        let this = self.me.clone();
        let Some(own) = self.at(pane) else { return div() };
        let line = |id: ElementId| row().id(id).group("line").relative().h(px(tall)).w_full().px(px(12.)).gap(px(10.)).rounded(px(if ui::narrow() { 10. } else { 14. })).cursor_pointer().text_size(px(14.)).hover(|s| s.bg(c.hover));
        let tabs = own.tabs.iter().enumerate().map(|(n, tab)| {
            let face = self.face(tab, cx);
            let (id, front) = (tab.id, n == own.active);
            let waits = matches!(face.status, Some((panel::Tone::Attention, _)));
            let (go, shut, done) = (this.clone(), this.clone(), done.clone());
            let name = div().flex_1().min_w_0().truncate().when(front, |d| d.font_weight(FontWeight::MEDIUM)).when(waits, |d| d.text_color(c.warning));
            line(("every", id).into())
                .aria_label(face.title.clone())
                .when(front, |d| d.bg(c.hover))
                .when(waits && !front, |d| d.bg(c.warning.opacity(0.1)))
                .on_click(move |_, window, cx| {
                    let _ = go.update(cx, |d, cx| d.activate(pane, n, window, cx));
                    done(window, cx);
                })
                .child(self.pair(tab, if front { c.foreground } else { c.muted_fg }, cx))
                .child(if matches!(face.status, Some((panel::Tone::Running, _))) { name.child(ui::shimmer(("every-name", id), face.title.clone(), c.foreground)) } else { name.child(face.title.clone()) })
                .when(!waits || !ui::narrow(), |d| d.children(panel::dot(&face.status, c)))
                .child(if tab.pinned {
                    row().size(px(28.)).justify_center().child(icon(i!("pin"), 14., c.muted_fg)).into_any_element()
                } else {
                    key(("every-close", id), i!("x"), format!("Close {}", face.title)).dim(Dim::Xs).size(px(28.)).on_click(move |_, window, cx| {
                        // Closing one is not going to it.
                        cx.stop_propagation();
                        let _ = shut.update(cx, |d, cx| d.close(id, window, cx));
                    }).into_any_element()
                })
        });
        let shared = store(cx);
        let s = shared.read(cx);
        let open = |id: &str| self.panes.iter().flat_map(|p| &p.tabs).any(|t| matches!(&t.route, Route::Thread(own) if own == id));
        let mut recent: Vec<_> = s.sessions.iter().filter(|t| t.is_listed() && t.deleted_at.is_none() && t.hidden_at.is_none() && t.closed_at.is_none() && !open(&t.id)).collect();
        recent.sort_by_key(|t| std::cmp::Reverse(t.activity_at()));
        recent.truncate(6);
        let head = (!recent.is_empty()).then(|| row().h(px(32.)).mt(px(12.)).px(px(12.)).gap(px(10.)).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(icon(i!("rotate-ccw-clock"), 16., c.muted_fg)).child("Recent"));
        let recent = recent.into_iter().enumerate().map(|(n, t)| {
            let (go, done, id) = (this.clone(), done.clone(), t.id.clone());
            line(("recent", n).into())
                .on_click(move |_, window, cx| {
                    let _ = go.update(cx, |d, cx| {
                        d.front_pane(pane, window, cx);
                        d.open(Route::Thread(id.clone()), window, cx)
                    });
                    done(window, cx);
                })
                .child(match s.agent(&t.agent_id) {
                    Some(agent) => ui::agent_mark(&agent.icon, 16., c.muted_fg),
                    None => icon(i!("daedalus"), 16., c.muted_fg).into_any_element(),
                })
                // Over a phone's whole screen there is room for its project as well.
                .when(ui::narrow(), |d| d.child(div().ml(px(-14.)).child(ui::project_face(&t.project_id, 16., cx))))
                .child(div().flex_1().min_w_0().truncate().child(if t.title.is_empty() { "Untitled thread".to_string() } else { t.title.clone() }))
                .child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(ui::time::age(t.activity_at())))
        });
        col().gap(px(2.)).children(tabs).children(head).children(recent)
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

fn all_shut(dock: &mut Dock, pane: u64, window: &mut Window, cx: &mut Context<Dock>) {
    let ids = dock.at(pane).map(|p| p.tabs.iter().map(|t| t.id).collect()).unwrap_or_default();
    dock.close_each(ids, true, window, cx);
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

/// The list of a strip's tabs, in the middle of the window.
fn tab_list(dock: WeakEntity<Dock>, pane: u64, window: &mut Window, cx: &mut App) {
    float::dialog(448., None, move |_, cx| {
        let c = colors(cx);
        let Some(own) = dock.upgrade() else { return Empty.into_any_element() };
        let count = own.read(cx).at(pane).map_or(0, |p| p.tabs.len());
        let rows = own.read(cx).every(pane, 44., &c, Rc::new(float::close), cx);
        let (all, new) = (dock.clone(), dock.clone());
        col()
            .p(px(8.))
            .gap(px(4.))
            .child(
                row().h(px(40.)).px(px(12.)).gap(px(8.)).child(div().text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).child("Tabs")).child(ui::chip(count.to_string(), &c)).child(div().flex_1()).when(count > 1, |d| {
                    d.child(button("close-all", "Close all").look(Look::Ghost).on_click(move |_, window, cx| {
                        float::close(window, cx);
                        let _ = all.update(cx, |d, cx| all_shut(d, pane, window, cx));
                    }))
                }),
            )
            .child(div().id("tab-rows").max_h(px(460.)).overflow_y_scroll().child(rows))
            .child(div().pt(px(4.)).child(button("list-new", "New tab").look(Look::Outline).dim(Dim::Md).glyph(i!("plus")).w_full().on_click(move |_, window, cx| {
                float::close(window, cx);
                let _ = new.update(cx, |d, cx| {
                    d.front_pane(pane, window, cx);
                    d.open(Route::NewTab, window, cx)
                });
            })))
            .into_any_element()
    }, window, cx);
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
    menu = if narrow { menu } else { menu.page(Item::new("Move to").glyph(i!("move-right")), move |menu, _, cx| {
        menu.item(if under { l("The main area", "", true, cx, |d, id, window, cx| d.to_main(id, window, cx)).glyph(i!("panel-top")) } else { l("The bottom panel", "", true, cx, |d, id, window, cx| d.to_bottom(id, window, cx)).glyph(i!("panel-bottom")) })
            .item(if floats { l("The main area", "", true, cx, |d, id, window, cx| d.to_main(id, window, cx)).glyph(i!("panel-top")) } else { l("A floating window", "", true, cx, |d, id, window, cx| d.toggle_float(id, window, cx)).glyph(i!("app-window")) })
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
        // The window may be let out of full screen by its own key, which nobody tells the app about.
        if let Some(full) = &mut self.full {
            if window.is_fullscreen() {
                full.seen = true;
            } else if full.seen {
                cx.defer_in(window, |this, _, cx| this.leave_full(cx));
            }
        }
        // Asked ahead of the key and the menus that need to know.
        crate::browser::available(cx);
        let p = prefs::get(cx);
        self.bare.set(p.hide_tabs);
        self.head.set(strip_h(cx));
        let card = p.floating && !narrow;
        let carried = cx.has_active_drag();
        if !carried {
            (self.aim, self.grab) = (None, None);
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
