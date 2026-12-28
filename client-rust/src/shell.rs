//! The window: the sidebar beside the dock, the palette over both, and the keys that reach them.

use crate::theme::px;
use crate::{
    assistant::{Assistant, AssistantEvent, Via},
    caption,
    connect::{self, Connect},
    dock::{Current, Dock, DockEvent},
    i,
    palette::{Palette, PaletteEvent},
    platform,
    prefs,
    project_rail::{self, ProjectRail},
    route::Route,
    sidebar::Sidebar,
    store::{Asked, News, StoreEvent, Tone, store},
    theme::{self, colors},
    toast::{Act, Answer, Notice},
    ui, voice,
};
use gpui_kit::{
    component::{WindowExt as _, notification::Notification},
    prelude::FluentBuilder as _,
    *,
};
use std::rc::Rc;

pub use crate::keys::*;

/// Say something, here and through the system when the window is behind others.
pub fn notify(news: News, title: &str, detail: &str, route: Option<Route>, ask: Option<Asked>, window: &mut Window, cx: &mut App) {
    let go = route.clone();
    // Kit carries the click back from the system's own notification; the one in the window is ours.
    let system = Notification::info(detail.to_string()).title(title.to_string()).system().on_click(move |_, window, cx| {
        if let Some(route) = go.clone() {
            crate::dock::navigate(route, false, window, cx);
        }
    });
    window.push_notification(system, cx);
    tell(news, title, detail, route, ask, cx);
}

/// The same in the window alone, with what can be done about it, and the sound and the beat of its kind.
pub fn tell(news: News, title: &str, detail: &str, route: Option<Route>, ask: Option<Asked>, cx: &mut App) {
    let Some(toasts) = cx.try_global::<Board>().map(|b| b.0.clone()) else { return };
    let tone = match news {
        News::Done => Tone::Success,
        News::Failed => Tone::Error,
        News::Needs => Tone::Warning,
    };
    let glyph = ask.as_ref().map(|a| if a.permission { i!("shield-question-mark") } else { i!("message-circle-question-mark") });
    let session = if let Some(Route::Thread(id)) = &route { id.clone() } else { String::new() };
    let act: Option<Act> = route.map(|route| -> Act { Rc::new(move |window, cx| crate::dock::navigate(route.clone(), false, window, cx)) });
    let answers = match ask.as_ref().and_then(|a| Some((&a.request, a.answers.as_ref()?))) {
        Some((request, (yes, no))) => [("Allow", ui::Look::Primary, yes), ("Deny", ui::Look::Danger, no)]
            .into_iter()
            .map(|(label, look, option)| {
                let (path, option) = (format!("/api/sessions/{session}/pending/{request}"), option.clone());
                let act: Act = Rc::new(move |_, cx| store(cx).update(cx, |s, cx| s.write("POST", &path, Some(serde_json::json!({"optionId": option})), &["/api/pending"], "Couldn't answer that", cx)));
                Answer { label: label.into(), look, act }
            })
            .collect(),
        None => act.iter().map(|act| Answer { label: "Open".into(), look: ui::Look::Outline, act: act.clone() }).collect(),
    };
    let tag = ask.map(|a| tag_of(&session, &a.request));
    // An agent stands still for this one. It goes in the end all the same, and waits in the inbox.
    let stays = if news == News::Needs { 12_000 } else { 0 };
    let notice = Notice { tone, glyph, title: title.to_string().into(), detail: detail.to_string().into(), act, answers, tag, stays };
    toasts.update(cx, |t, cx| t.post(notice, cx));
    let (sound, buzz) = (prefs::get(cx).notify_sound, prefs::get(cx).notify_buzz);
    let (tones, beats): (&[f32], &[u32]) = match news {
        News::Done => (&[660., 880.], &[40]),
        News::Failed => (&[330., 220.], &[80, 40, 80]),
        News::Needs => (&[988., 988.], &[50, 40, 50]),
    };
    if sound {
        voice::cue(tones);
    }
    if buzz {
        voice::buzz(beats);
    }
}

fn tag_of(session: &str, request: &str) -> SharedString {
    format!("{session}/{request}").into()
}

struct Board(Entity<crate::toast::Toasts>);
impl Global for Board {}

#[derive(Clone)]
struct SidebarDrag;
impl Render for SidebarDrag {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        Empty
    }
}

pub struct Shell {
    dock: Option<Entity<Dock>>,
    sidebar: Entity<Sidebar>,
    rail: Entity<ProjectRail>,
    connect: Entity<Connect>,
    float: Entity<crate::float::Floating>,
    toasts: Entity<crate::toast::Toasts>,
    frames: Entity<crate::frames::Frames>,
    lab: Entity<crate::perf::Lab>,
    /// Where the sidebar and the project rail are going, while either moves.
    resizing: Option<(bool, bool)>,
    /// How the sidebar and the drawer were before a performance test moved them.
    before: Option<(bool, bool)>,
    /// The list is drawn once where nobody sees it, so that the first time it is wanted its icons and
    /// letters are there already.
    /// What is drawn unseen now: the sidebar, and after it `views::sample`.
    warming: Option<usize>,
    /// On a narrow window the sidebar lies over the page, and only while it is wanted.
    drawer: bool,
    /// Nothing but the page.
    zen: bool,
    /// Kept once it is opened, so closing it does not end what it is doing.
    assistant: Option<Entity<Assistant>>,
    asking: bool,
    focus: FocusHandle,
}

const NARROW: Pixels = gpui_kit::px(720.);
/// How far a key moves the edge of the sidebar.
const NUDGE: f32 = 24.;

/// The parts of the window, in the order F6 goes round them. The last three are those of the pane in front.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Region {
    Rail,
    Sidebar,
    Strip,
    Page,
    Composer,
}

const REGIONS: [Region; 5] = [Region::Rail, Region::Sidebar, Region::Strip, Region::Page, Region::Composer];

/// The next part that is on the screen. Where the keyboard is may have been folded away since, and then it goes on
/// from there. From nowhere it comes in at an end.
fn beside(shown: &[Region], at: Option<Region>, by: isize) -> Option<Region> {
    let all = REGIONS.len() as isize;
    let from = at.and_then(|at| REGIONS.iter().position(|r| *r == at)).map_or(if by > 0 { -1 } else { all }, |at| at as isize);
    (1..=all).map(|n| REGIONS[(from + by.signum() * n).rem_euclid(all) as usize]).find(|r| shown.contains(r))
}

impl Shell {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let shared = store(cx);
        cx.subscribe_in(&shared, window, |this, _, event: &StoreEvent, window, cx| match event {
            StoreEvent::Toast { tone, title, detail } => {
                let (tone, title, detail) = (*tone, title.clone(), detail.clone());
                this.toasts.update(cx, |t, cx| t.say(tone, title, detail, None, cx));
            }
            StoreEvent::Settled { session, request } => {
                let tag = tag_of(session, request);
                this.toasts.update(cx, |t, cx| t.withdraw(&tag, cx));
            }
            StoreEvent::Announce { session, news, title, detail, ask } => {
                let reading = window.is_window_active() && shared_is_reading(session, cx);
                if prefs::get(cx).notify && !reading {
                    notify(*news, title, detail, Some(Route::Thread(session.clone())), ask.clone(), window, cx);
                }
            }
            StoreEvent::Movable { live, session, call, label } => {
                const TITLE: &str = "This command can go on in the background";
                let (live, call) = (live.clone(), call.clone());
                if window.is_window_active() && shared_is_reading(session, cx) {
                    crate::toast::offer(Tone::Info, TITLE, label.clone(), "Move", move |_, cx| live.update(cx, |live, cx| live.to_background(&call, cx)), cx);
                } else if prefs::get(cx).notify && prefs::get(cx).notify_needs {
                    notify(News::Needs, TITLE, label, Some(Route::Thread(session.clone())), None, window, cx);
                }
            }
            StoreEvent::Connected => {
                if this.dock.is_none() {
                    this.open_dock(window, cx);
                }
                crate::push::sync(cx);
                this.warm_up(window, cx);
            }
            StoreEvent::Perf { run, tests } => this.lab.update(cx, |lab, cx| lab.start(run.clone(), tests, window, cx)),
            StoreEvent::Route(_) | StoreEvent::Catalog => {}
        })
        .detach();
        cx.observe(&shared, |_, _, cx| cx.notify()).detach();
        cx.observe_global::<prefs::Held>(|_, cx| cx.notify()).detach();
        #[cfg(target_family = "wasm")]
        {
            use futures::StreamExt as _;
            let mut newer = crate::web::updates();
            cx.spawn(async move |_, cx| {
                while newer.next().await.is_some() {
                    cx.update(|cx| crate::update::offer("A new version is ready".into(), "", "Reload", |_| crate::web::reload(), cx));
                }
            })
            .detach();
        }
        #[cfg(any(target_family = "wasm", target_os = "android"))]
        {
            use futures::StreamExt as _;
            let wants = |cx: &App| crate::web::motion_on(prefs::get(cx).assistant_gesture != prefs::Gesture::Off);
            wants(cx);
            cx.observe_global::<prefs::Held>(move |_, cx| wants(cx)).detach();
            let mut motions = crate::web::motions();
            cx.spawn_in(window, async move |this, cx| {
                let mut detector = crate::gesture::Detector::default();
                while let Some(sample) = motions.next().await {
                    let going = this.update_in(cx, |this, window, cx| {
                        let p = prefs::get(cx);
                        if !detector.feels(p.assistant_gesture, p.assistant_sensitivity, sample) {
                            return;
                        }
                        cx.set_global(crate::gesture::Felt);
                        // On the page that tries it out it is only tried out.
                        let trying = matches!(this.dock.as_ref().and_then(|d| d.read(cx).route()), Some(Route::Settings(s)) if s == "ai");
                        if !trying && !this.asking && voice::holder().is_none() && this.dock.is_some() {
                            this.ask(Via::Motion, window, cx);
                        }
                    });
                    if going.is_err() {
                        return;
                    }
                }
            })
            .detach();
            let mut presses = crate::web::backs();
            cx.spawn_in(window, async move |this, cx| {
                while presses.next().await.is_some() {
                    let gone = this.update_in(cx, |this, window, cx| {
                        let went = this.back(window, cx);
                        // A browser's own Back has put an older address in the bar.
                        if let Some(route) = this.dock.as_ref().and_then(|d| d.read(cx).route()) {
                            platform::set_path(&route.path());
                        }
                        if went { crate::web::back_stay() } else { crate::web::back_leave() }
                    });
                    if gone.is_err() {
                        return;
                    }
                }
            })
            .detach();
            #[cfg(target_os = "android")]
            {
                let mut moves = crate::web::keyboard_moves();
                cx.spawn_in(window, async move |this, cx| {
                    while let Some(closed) = moves.next().await {
                        let _ = this.update_in(cx, |_, window, cx| {
                            // Put away by the phone, it comes back for a tap only if GPUI knows it went.
                            if closed {
                                window.dismiss_virtual_keyboard();
                            }
                            // Not `refresh`: every view would be drawn again on each frame of its way.
                            cx.notify();
                        });
                    }
                })
                .detach();
            }
        }
        cx.observe_window_appearance(window, |_, window, cx| theme::apply(Some(window), cx)).detach();
        let sidebar = cx.new(|cx| Sidebar::new(window, cx));
        let mut this = Self {
            dock: None,
            rail: cx.new(|cx| ProjectRail::new(sidebar.clone(), cx)),
            sidebar,
            connect: cx.new(|cx| Connect::new(window, cx)),
            float: crate::float::init(cx),
            frames: cx.new(|_| Default::default()),
            lab: cx.new(|_| Default::default()),
            resizing: None,
            before: None,
            warming: None,
            toasts: {
                let toasts = cx.new(|_| crate::toast::Toasts::new());
                cx.set_global(Board(toasts.clone()));
                toasts
            },
            drawer: false,
            zen: false,
            assistant: None,
            asking: false,
            focus: cx.focus_handle(),
        };
        cx.subscribe_in(&this.lab, window, |this, _, event: &crate::perf::LabEvent, window, cx| this.tested(event, window, cx)).detach();
        if shared.read(cx).server().is_some() {
            this.open_dock(window, cx);
        }
        crate::push::init(window, cx);
        this
    }

    fn open_dock(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let dock = cx.new(|cx| Dock::new(window, cx));
        cx.set_global(Current(dock.clone()));
        cx.subscribe_in(&dock, window, |this, _, event: &DockEvent, window, cx| match event {
            DockEvent::ToggleSidebar => this.toggle_sidebar(window, cx),
            DockEvent::Palette(from) => this.toggle_palette(Some(*from), window, cx),
        })
        .detach();
        // Going somewhere from the drawer is done with the drawer.
        // The dock speaks up for much less than that, so what is in front is what is compared.
        let mut front = None;
        cx.observe(&dock, move |this, dock, cx| {
            let now = dock.read(cx).route().cloned();
            if now != front {
                front = now;
                this.drawer = false;
            }
            cx.notify();
        })
        .detach();
        self.dock = Some(dock);
        cx.notify();
    }

    /// What is slow only the first time is done once the first page has settled.
    fn warm_up(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        thread_local! {
            static DONE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
        }
        if DONE.replace(true) {
            return;
        }
        cx.spawn_in(window, async move |this, cx| {
            platform::sleep(2_500, cx).await;
            for on in [Some(0), None] {
                let _ = this.update(cx, |this, cx| {
                    this.warming = on;
                    cx.notify();
                });
                platform::sleep(100, cx).await;
            }
            for pattern in crate::tools::patterns() {
                platform::sleep(30, cx).await;
                pattern();
            }
            for (lang, line) in crate::transcript::COMMON_CODE {
                platform::sleep(120, cx).await;
                let _ = cx.update(|_, cx| crate::transcript::warm_code(lang, line, cx));
            }
            for n in (1..=crate::views::SAMPLES).map(Some).chain([None]) {
                let _ = this.update(cx, |this, cx| {
                    this.warming = n;
                    cx.notify();
                });
                platform::sleep(100, cx).await;
            }
        })
        .detach();
    }

    /// What a performance test asks of the window around its page.
    fn tested(&mut self, event: &crate::perf::LabEvent, window: &mut Window, cx: &mut Context<Self>) {
        use crate::perf::LabEvent;
        let narrow = window.viewport_size().width < NARROW;
        match event {
            LabEvent::Started => self.before = Some((prefs::get(cx).sidebar_open, self.drawer)),
            LabEvent::Sidebar { turned } => {
                let Some((open, drawer)) = self.before else { return };
                if narrow { self.drawer = drawer != *turned } else { prefs::update(cx, |p| p.sidebar_open = open != *turned) }
            }
            LabEvent::Palette(on) => {
                if *on != crate::float::shows("palette") {
                    self.toggle_palette(None, window, cx);
                }
            }
            LabEvent::Ended => {
                if let Some((open, drawer)) = self.before.take() {
                    self.drawer = drawer;
                    prefs::update(cx, |p| p.sidebar_open = open);
                }
                if crate::float::shows("palette") {
                    crate::float::close(window, cx);
                }
                window.focus(&self.focus, cx);
            }
        }
        cx.notify();
    }

    /// The phone's Back, or the browser's: whatever lies on top goes first, then the page goes back.
    /// False when there is nothing left to go back from.
    #[cfg(any(target_family = "wasm", target_os = "android"))]
    fn back(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if crate::float::open() {
            crate::float::escape(window, cx);
            return true;
        }
        if crate::sheet::open_now(cx) {
            crate::sheet::leave(window, cx);
            return true;
        }
        let shared = store(cx);
        // Neither the page to connect on nor the one that says why it cannot has the dock behind it.
        if shared.read(cx).server().is_none() || connect::blocked(&shared.read(cx).connection.clone(), cx).is_some() {
            return false;
        }
        if let Some(assistant) = self.assistant.clone().filter(|_| self.asking) {
            assistant.update(cx, |a, cx| a.back(window, cx));
            return true;
        }
        if ui::narrow() && std::mem::take(&mut self.drawer) {
            cx.notify();
            return true;
        }
        self.dock.clone().is_some_and(|dock| dock.update(cx, |dock, cx| dock.back(window, cx)))
    }

    fn toggle_sidebar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let narrow = window.viewport_size().width < NARROW;
        // A drawer has the rail in it too.
        let had = self.sidebar.read(cx).has_focus(window, cx) || narrow && self.rail.read(cx).has_focus(window, cx);
        let open = if narrow {
            self.drawer = !self.drawer;
            cx.notify();
            self.drawer
        } else {
            prefs::update(cx, |p| p.sidebar_open = !p.sidebar_open);
            prefs::get(cx).sidebar_open
        };
        if had && !open {
            self.into_page(window, cx);
        }
    }

    /// The keyboard was in something that is no longer on the screen, so the page in front has it.
    fn into_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.on_dock(window, cx, |d, window, cx| {
            let pane = d.focused;
            d.enter(pane, window, cx);
        });
    }

    fn toggle_palette(&mut self, from: Option<Bounds<Pixels>>, window: &mut Window, cx: &mut Context<Self>) {
        if crate::float::shows("palette") {
            return crate::float::close(window, cx);
        }
        if self.dock.is_none() {
            return;
        }
        let palette = cx.new(|cx| Palette::new(window, cx));
        cx.subscribe_in(&palette, window, |_, _, _: &PaletteEvent, window, cx| crate::float::close(window, cx)).detach();
        crate::float::view("palette", from, 640., palette.clone().into(), window, cx);
        palette.update(cx, |p, cx| p.focus(window, cx));
    }

    /// The keyboard goes to the part of the window beside the one that has it.
    fn step_region(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(dock) = self.dock.clone() else { return };
        // What lies over the page keeps the keyboard until it is put away.
        if crate::float::busy() || window.context_stack().iter().any(|c| c.contains("Sheet")) {
            return;
        }
        let narrow = ui::narrow();
        let p = prefs::get(cx);
        let open = if narrow { self.drawer } else { p.sidebar_open && !self.zen };
        let rails = p.project_rail && if narrow { self.drawer } else { !self.zen && dock.read(cx).full.is_none() };
        let at = if self.rail.read(cx).has_focus(window, cx) {
            Some(Region::Rail)
        } else if self.sidebar.read(cx).has_focus(window, cx) {
            Some(Region::Sidebar)
        } else {
            let found = dock.read(cx).region(window, cx);
            // The Tab key may have gone on into another pane than the one in front.
            if let Some((pane, _)) = found.filter(|(pane, _)| *pane != dock.read(cx).focused) {
                dock.update(cx, |d, cx| d.front_pane(pane, window, cx));
            }
            found.map(|(_, region)| region)
        };
        let shown: Vec<Region> = REGIONS
            .into_iter()
            .filter(|region| match region {
                Region::Rail => rails,
                Region::Sidebar => open,
                own => dock.read(cx).offers(*own, window, cx),
            })
            .collect();
        match beside(&shown, at, by) {
            Some(Region::Rail) => self.rail.update(cx, |rail, cx| rail.take_focus(window, cx)),
            Some(Region::Sidebar) => self.sidebar.update(cx, |sidebar, cx| sidebar.take_focus(window, cx)),
            Some(region) => {
                // The drawer lies over the page that is gone to.
                self.drawer = false;
                dock.update(cx, |d, cx| d.go_to(region, window, cx));
            }
            None => {}
        }
        cx.notify();
    }

    /// The keys for a divider, while the sidebar is what they are pressed in. Anywhere else they are the dock's.
    fn widen(&mut self, by: f32, window: &mut Window, cx: &mut Context<Self>) {
        if ui::narrow() || !self.sidebar.read(cx).has_focus(window, cx) {
            return cx.propagate();
        }
        prefs::update(cx, |p| p.sidebar_width = (p.sidebar_width + by * NUDGE).clamp(208., 480.));
    }

    fn on_dock(&self, window: &mut Window, cx: &mut Context<Self>, f: impl FnOnce(&mut Dock, &mut Window, &mut Context<Dock>)) {
        if let Some(dock) = &self.dock {
            dock.update(cx, |dock, cx| f(dock, window, cx));
        }
    }
}

impl Shell {
    fn more_actions<E: InteractiveElement>(&self, el: E, cx: &mut Context<Self>) -> E {
        macro_rules! dock {
            ($el:expr, $($action:ident => $f:expr),* $(,)?) => { $el$(.on_action(cx.listener(|this, _: &$action, window, cx| this.on_dock(window, cx, $f))))* };
        }
        macro_rules! thread {
            ($el:expr, $($action:ident => $f:expr),* $(,)?) => { $el$(.on_action(cx.listener(|this, _: &$action, window, cx| this.on_thread(window, cx, $f))))* };
        }
        let el = dock!(el,
            Tab1 => |d, window, cx| d.jump(0, window, cx),
            Tab2 => |d, window, cx| d.jump(1, window, cx),
            Tab3 => |d, window, cx| d.jump(2, window, cx),
            Tab4 => |d, window, cx| d.jump(3, window, cx),
            TabLast => |d, window, cx| d.jump(usize::MAX, window, cx),
            SplitRight => |d, window, cx| d.split_front(crate::dock::Side::Right, window, cx),
            SplitDown => |d, window, cx| d.split_front(crate::dock::Side::Bottom, window, cx),
            NextPane => |d, window, cx| d.step_pane(1, window, cx),
            PreviousPane => |d, window, cx| d.step_pane(-1, window, cx),
            OpenTerminal => |d, window, cx| d.open_terminal(window, cx),
            FocusComposer => |d, window, cx| d.go_to(Region::Composer, window, cx),
        );
        thread!(el,
            AttachFile => |t, _, cx| t.composer.update(cx, |c, cx| c.pick_files(cx)),
            JumpToEnd => |t, _, cx| t.to_end(cx),
            CopyReply => |t, _, cx| t.copy_reply(cx),
            PinThread => |t, _, cx| t.toggle_pin(cx),
            ForkThread => |t, window, cx| t.fork(window, cx),
            FindInThread => |t, window, cx| t.find(window, cx),
            PreviousTurn => |t, window, cx| t.turn_by(-1, window, cx),
            NextTurn => |t, window, cx| t.turn_by(1, window, cx),
            PageUpThread => |t, window, cx| t.page_by(-1., window, cx),
            PageDownThread => |t, window, cx| t.page_by(1., window, cx),
            StepsFocus => |t, window, cx| t.focus_steps(window, cx),
        )
        .on_action(cx.listener(|this, _: &NextRegion, window, cx| this.step_region(1, window, cx)))
        .on_action(cx.listener(|this, _: &PreviousRegion, window, cx| this.step_region(-1, window, cx)))
        .on_action(cx.listener(|this, _: &PushLeft, window, cx| this.widen(-1., window, cx)))
        .on_action(cx.listener(|this, _: &PushRight, window, cx| this.widen(1., window, cx)))
        .on_action(cx.listener(|this, _: &ToggleAssistant, window, cx| {
            // A chord is still down when it is heard; a click or a row of the palette is not.
            this.ask(if window.modifiers().modified() { Via::Hold } else { Via::Key }, window, cx);
        }))
        .on_action(cx.listener(|_, _: &ToggleDetails, _, cx| prefs::update(cx, |p| p.turn_details(!p.shows_details()))))
        .on_action(cx.listener(|_, _: &TextBigger, _, cx| prefs::update(cx, |p| p.text_size = (p.text_size + 5).min(140))))
        .on_action(cx.listener(|_, _: &TextSmaller, _, cx| prefs::update(cx, |p| p.text_size = (p.text_size - 5).max(80))))
        .on_action(cx.listener(|this, _: &ToggleZen, window, cx| {
            let had = this.sidebar.read(cx).has_focus(window, cx) || this.rail.read(cx).has_focus(window, cx);
            this.zen = !this.zen;
            if had && this.zen && !ui::narrow() {
                this.into_page(window, cx);
            }
            cx.notify();
        }))
    }

    /// Open the assistant, listening where it can. Where it cannot, asking again puts it away.
    fn ask(&mut self, via: Via, window: &mut Window, cx: &mut Context<Self>) {
        let talks = voice::can();
        self.asking = talks || !self.asking;
        cx.notify();
        if !self.asking {
            return;
        }
        let assistant = self.assistant.get_or_insert_with(|| {
            let assistant = cx.new(|cx| Assistant::new(window, cx));
            cx.subscribe_in(&assistant, window, |this, _, _: &AssistantEvent, window, cx| {
                this.asking = false;
                window.focus(&this.focus, cx);
                cx.notify();
            })
            .detach();
            assistant
        });
        assistant.clone().update(cx, |a, cx| a.summoned(if talks { via } else { Via::Words }, window, cx));
    }

    fn on_thread(&self, window: &mut Window, cx: &mut Context<Self>, f: impl FnOnce(&mut crate::thread::ThreadView, &mut Window, &mut Context<crate::thread::ThreadView>)) {
        if let Some(thread) = self.dock.as_ref().and_then(|d| d.read(cx).thread()) {
            thread.update(cx, |thread, cx| f(thread, window, cx));
        }
    }
}

fn shared_is_reading(id: &str, cx: &App) -> bool {
    store(cx).read(cx).looking_at.as_deref() == Some(id)
}

impl Render for Shell {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::motion::next_frame();
        #[cfg(any(target_family = "wasm", target_os = "android"))]
        crate::web::drawn(window);
        theme::turn(window, cx);
        let c = colors(cx);
        let base = div().id("shell").key_context("Daedalus").track_focus(&self.focus).relative().size_full().bg(c.background).text_color(c.foreground).font(theme::face()).text_size(theme::fit(13.5, 14.)).line_height(px(20.)).child(crate::wheel::listen()).child(self.frames.clone())
            // Before there is a server too: there is something to press, and the keys can be read up on.
            .on_action(|_: &ToggleHints, window: &mut Window, cx: &mut App| crate::hints::toggle(window, cx))
            .on_action(|_: &ShowShortcuts, window: &mut Window, cx: &mut App| crate::cheatsheet::toggle(window, cx));
        let connection = store(cx).read(cx).connection.clone();
        if store(cx).read(cx).server().is_none() {
            return base.child(self.connect.clone()).children(caption::band(window)).child(self.float.clone()).child(self.toasts.clone()).children(crate::hints::layer(window, cx)).children(caption::keys(false, window, &c));
        }
        if let Some(screen) = connect::blocked(&connection, cx) {
            return base.child(screen).children(caption::band(window)).child(self.float.clone()).child(self.toasts.clone()).children(crate::hints::layer(window, cx)).children(caption::keys(false, window, &c));
        }
        let Some(dock) = self.dock.clone() else { return base };
        // Kit's own controls measure in rems, so they follow the reader's text size through here.
        window.set_rem_size(px(16.));
        let narrow = window.viewport_size().width < NARROW;
        // A window that has just become a phone's, or stopped being one, is another layout: nothing in
        // it has moved.
        let settled = ui::narrow() == narrow;
        ui::set_narrow(narrow);
        let p = prefs::get(cx).clone();
        let open = if narrow { self.drawer } else { p.sidebar_open && !self.zen };
        let shown = crate::motion::follow("sidebar", if open { 1. } else { 0. }, if settled { crate::motion::Feel(0.36, 0.92) } else { crate::motion::AT_ONCE }, window, cx).max(0.);
        // It stays when the sidebar is folded, and goes when nothing but a page is wanted.
        let rails = p.project_rail && !self.zen && dock.read(cx).full.is_none();
        let railed = crate::motion::follow("project-rail", if rails { 1. } else { 0. }, if settled { crate::motion::Feel(0.36, 1.) } else { crate::motion::AT_ONCE }, window, cx).clamp(0., 1.);
        let beside = crate::motion::follow("project-rail-wide", project_rail::wide(cx), if settled { crate::motion::Feel(0.36, 1.) } else { crate::motion::AT_ONCE }, window, cx).max(0.);
        // Dragged to a place on the screen, so it is that many pixels whatever the text size.
        let px = gpui_kit::px;
        // A drawer with the rail in it is wider, but leaves some of the page to press.
        let drawer = if p.project_rail { (296. + beside).min(f32::from(window.viewport_size().width) - 56.).max(296.) } else { 296. };
        let width = if narrow { drawer } else { p.sidebar_width };
        // The threads are told where the page is going, to be wrapped once for it (`PageResize`).
        let resize = (!narrow && (shown != if open { 1. } else { 0. } || railed != if rails { 1. } else { 0. })).then_some((open, rails));
        if resize != self.resizing {
            self.resizing = resize;
            let whole = f32::from(window.viewport_size().width);
            let left = |rail: f32, bar: f32| whole - f32::from(px(beside * rail + width * bar));
            let factor = resize.map(|_| left(if rails { 1. } else { 0. }, if open { 1. } else { 0. }) / left(railed, shown));
            crate::thread::PageResize::set(factor, cx);
        }
        let inset = p.floating && !narrow && !self.zen;
        let testing = crate::perf::running().then(|| self.lab.clone());
        // A phone's keyboard lies over the page, and so do its notch and its bar: what is in the
        // window is drawn in what they leave of it, and moves up with the keyboard.
        let (above, under) = platform::covered(window);
        let page = match testing {
            Some(lab) => div().size_full().when(narrow, |d| d.pt(gpui_kit::px(above))).child(lab).into_any_element(),
            None => dock.into_any_element(),
        };
        // Where only its last place is known, the way there is ours.
        let guess = settled && !platform::follows_keyboard();
        let under = crate::motion::follow("keyboard", under, if guess { crate::motion::Feel(0.24, 1.) } else { crate::motion::AT_ONCE }, window, cx).max(0.);
        let asked = crate::motion::follow("assistant", if self.asking { 1. } else { 0. }, if self.asking { crate::motion::OPEN } else { crate::assistant::LEAVES }, window, cx).clamp(0., 1.);
        #[cfg(target_os = "android")]
        {
            use crate::droid::panels::{Over, cover};
            cover(Over::Drawer, narrow && shown > 0.01);
            cover(Over::Assistant, asked > 0.01);
        }
        // Drawn from what it drew before unless something in it changed, so a movement elsewhere in
        // the window costs only itself.
        let list = |own: &Entity<Sidebar>| own.clone().cached(StyleRefinement::default().size_full());
        let marks = || self.rail.clone().cached(StyleRefinement::default().size_full());
        let rail = (!narrow && railed > 0.01).then(|| div().relative().h_full().flex_shrink_0().overflow_hidden().w(px(beside * railed)).opacity(railed).child(div().absolute().top_0().bottom_0().right_0().w(px(beside)).child(marks())));
        let ghost = |wide: f32| div().absolute().top_0().left_0().h_full().w(gpui_kit::px(wide)).overflow_hidden().opacity(0.004);
        let unseen = match self.warming {
            Some(0) if narrow && shown <= 0.01 => Some(ghost(width).child(list(&self.sidebar))),
            Some(n) if n > 0 => Some(ghost(360.).child(crate::views::sample(n - 1, window, cx))),
            _ => None,
        };
        // It slides out from under the page rather than being squeezed by it.
        let sidebar = div().relative().h_full().flex_shrink_0().overflow_hidden().w(px(width * shown)).when(shown > 0.01, |d| {
            d.child(div().absolute().top_0().bottom_0().left(px((shown.min(1.) - 1.) * 48.)).w(px(width)).opacity(shown.min(1.)).child(list(&self.sidebar)))
        });
        base.on_action(cx.listener(|this, _: &TogglePalette, window, cx| this.toggle_palette(None, window, cx)))
            .on_action(cx.listener(|this, _: &ToggleSidebar, window, cx| this.toggle_sidebar(window, cx)))
            .on_action(cx.listener(|this, _: &NewTab, window, cx| this.on_dock(window, cx, |d, window, cx| d.open(Route::NewTab, window, cx))))
            .on_action(cx.listener(|this, _: &CloseTab, window, cx| this.on_dock(window, cx, |d, window, cx| d.close_active(window, cx))))
            .on_action(cx.listener(|this, _: &ReopenTab, window, cx| this.on_dock(window, cx, |d, window, cx| d.reopen(window, cx))))
            .on_action(cx.listener(|this, _: &NextTab, window, cx| this.on_dock(window, cx, |d, window, cx| d.step(1, window, cx))))
            .on_action(cx.listener(|this, _: &PreviousTab, window, cx| this.on_dock(window, cx, |d, window, cx| d.step(-1, window, cx))))
            .on_action(cx.listener(|this, _: &Back, window, cx| this.on_dock(window, cx, |d, window, cx| d.walk(false, window, cx))))
            .on_action(cx.listener(|this, _: &Forward, window, cx| this.on_dock(window, cx, |d, window, cx| d.walk(true, window, cx))))
            .map(|d| self.more_actions(d, cx))
            .on_action(cx.listener(|this, _: &OpenSettings, window, cx| {
                this.sidebar.update(cx, |s, cx| s.show_settings(true, cx));
                this.on_dock(window, cx, |d, window, cx| d.navigate(Route::Settings("general".into()), window, cx))
            }))
            .on_action(cx.listener(|this, _: &OpenInbox, window, cx| this.on_dock(window, cx, |d, window, cx| d.navigate(Route::Inbox, window, cx))))
            .on_action(cx.listener(|this, _: &OpenTasks, window, cx| this.on_dock(window, cx, |d, window, cx| d.navigate(Route::Board(None), window, cx))))
            .on_action(cx.listener(|this, _: &FilterThreads, window, cx| {
                prefs::update(cx, |p| p.sidebar_open = true);
                this.sidebar.update(cx, |s, cx| s.search(window, cx));
            }))
            .on_action(cx.listener(|_, _: &RefreshAll, _, cx| crate::refresh::all(cx)))
            .on_action(cx.listener(|_, _: &ToggleTheme, _, cx| {
                let dark = colors(cx).dark;
                prefs::update(cx, |p| p.theme = if dark { prefs::ThemeChoice::Light } else { prefs::ThemeChoice::Dark });
            }))
            .on_action(cx.listener(|_, _: &Quit, _, cx| {
                if !platform::IS_WEB && !cfg!(target_os = "android") {
                    cx.quit();
                }
            }))
            .flex()
            .flex_col()
            .pb(px(under))
            // A phone's page goes on under the bar at the top (`tabs::under_bar`).
            .when(above > 0. && !narrow, |d| d.child(div().flex_shrink_0().w_full().h(px(above)).bg(c.chrome)))
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .on_drag_move(cx.listener(|_, event: &DragMoveEvent<SidebarDrag>, _, cx| {
                        let width = (f32::from(event.event.position.x) - project_rail::width(cx)).clamp(208., 480.);
                        prefs::update(cx, |p| p.sidebar_width = width);
                    }))
                    .when(!narrow, |d| {
                        d.children(rail).child(sidebar).when(open, |d| d.child(div().id("sidebar-grip").group("grip").relative().w(px(8.)).ml(px(-8.)).h_full().cursor_col_resize().child(div().absolute().top(relative(0.5)).mt(px(-24.)).left(px(3.)).w(px(4.)).h(px(48.)).rounded_full().bg(c.tint).opacity(0.).group_hover("grip", |s| s.opacity(0.7))).on_drag(SidebarDrag, |_, _, _, cx| cx.new(|_| SidebarDrag))))
                    })
                    .bg(c.chrome)
                    .child(div().flex_1().min_w_0().h_full().when(inset, |d| d.pl(px(8. * (1. - shown.min(1.)) * (1. - railed)))).child(page)),
            )
            .when(narrow && shown > 0.01, |d| {
                d.child(
                    div().absolute().inset_0().flex().child(ui::haze(shown)).child(
                        div().id("drawer-back").absolute().inset_0().occlude().bg(c.scrim.opacity(0.35 * shown.min(1.))).on_click(cx.listener(|this, _, _, cx| {
                            this.drawer = false;
                            cx.notify();
                        })),
                    ).child(div().absolute().left(px((shown - 1.) * width)).top_0().bottom_0().w(px(width)).pt(px(above)).occlude().bg(c.chrome).shadow(ui::shadow_float(&c)).flex().when(p.project_rail, |d| d.child(div().h_full().flex_shrink_0().w(px(beside)).child(marks()))).child(div().flex_1().min_w_0().h_full().child(list(&self.sidebar)))),
                )
            })
            .when(narrow && p.assistant_button && voice::can() && asked < 0.01, |d| {
                d.child(
                    crate::assistant::door(
                        "talk",
                        ui::Button::new("talk")
                            .tip("Talk to the assistant")
                            .look(ui::Look::Primary)
                            .content(ui::icon(i!("mic"), 24., c.primary_fg))
                            .disabled(voice::holder().is_some())
                            .size(theme::px(56.))
                            .px_0()
                            .rounded_full()
                            .shadow(ui::shadow_float(&c))
                            .on_click(cx.listener(|this, _, window, cx| this.ask(Via::Key, window, cx))),
                    )
                    .absolute()
                    .right(theme::px(16.))
                    .bottom(px(under) + theme::px(88.)),
                )
            })
            .children(self.assistant.clone().filter(|_| asked > 0.01).map(|a| {
                a.read(cx).shown.set((asked, self.asking));
                div().absolute().left_0().right_0().top(px(above)).bottom(px(under)).child(a)
            }))
            .children(unseen)
            .child(self.float.clone())
            .child(self.toasts.clone())
            .children(crate::hints::layer(window, cx))
            // Over all of it: a window can always be put away.
            .children(caption::keys(inset, window, &c))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn f6_goes_round_what_is_on_the_screen() {
        use Region::*;
        let all = REGIONS.as_slice();
        assert_eq!((beside(all, Some(Rail), 1), beside(all, Some(Composer), 1), beside(all, Some(Rail), -1)), (Some(Sidebar), Some(Rail), Some(Composer)));
        // A page that is no conversation, with the sidebar folded and no rail.
        let few = [Strip, Page];
        assert_eq!((beside(&few, Some(Page), 1), beside(&few, Some(Strip), -1)), (Some(Strip), Some(Page)));
        // It was in the sidebar when that was folded away.
        assert_eq!((beside(&few, Some(Sidebar), 1), beside(&few, Some(Sidebar), -1)), (Some(Strip), Some(Page)));
        assert_eq!((beside(all, None, 1), beside(all, None, -1)), (Some(Rail), Some(Composer)));
        assert_eq!((beside(&[Page], Some(Page), 1), beside(&[], Some(Page), 1)), (Some(Page), None));
    }
}
