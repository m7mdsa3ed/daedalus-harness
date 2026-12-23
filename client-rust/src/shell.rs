//! The window: the sidebar beside the dock, the palette over both, and the keys that reach them.

use crate::theme::px;
use crate::{
    caption,
    connect::{self, Connect},
    dock::{Current, Dock, DockEvent},
    palette::{Palette, PaletteEvent},
    platform,
    prefs,
    route::Route,
    sidebar::Sidebar,
    store::{StoreEvent, Tone, store},
    theme::{self, colors},
    ui,
};
use gpui_kit::{
    component::{WindowExt as _, notification::Notification},
    prelude::FluentBuilder as _,
    *,
};

pub use crate::keys::*;

/// Say something, here and through the system when the window is behind others.
pub fn notify(title: &str, detail: &str, route: Option<Route>, window: &mut Window, cx: &mut App) {
    let go = move |window: &mut Window, cx: &mut App| {
        if let Some(route) = route.clone() {
            crate::dock::navigate(route, false, window, cx);
        }
    };
    let act = go.clone();
    // Kit carries the click back from the system's own notification; the one in the window is ours.
    window.push_notification(Notification::info(detail.to_string()).title(title.to_string()).system().on_click(move |_, window, cx| go(window, cx)), cx);
    if let Some(toasts) = cx.try_global::<Board>().map(|b| b.0.clone()) {
        let (title, detail) = (title.to_string(), detail.to_string());
        toasts.update(cx, |t, cx| t.say(Tone::Info, title, detail, Some(std::rc::Rc::new(act)), cx));
    }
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
    connect: Entity<Connect>,
    float: Entity<crate::float::Floating>,
    toasts: Entity<crate::toast::Toasts>,
    frames: Entity<crate::frames::Frames>,
    /// On a narrow window the sidebar lies over the page, and only while it is wanted.
    drawer: bool,
    /// Nothing but the page.
    zen: bool,
    /// Kept once it is opened, so closing it does not end what it is doing.
    assistant: Option<Entity<crate::assistant::Assistant>>,
    asking: bool,
    focus: FocusHandle,
}

const NARROW: Pixels = gpui_kit::px(720.);

impl Shell {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let shared = store(cx);
        cx.subscribe_in(&shared, window, |this, _, event: &StoreEvent, window, cx| match event {
            StoreEvent::Toast { tone, title, detail } => {
                let (tone, title, detail) = (*tone, title.clone(), detail.clone());
                this.toasts.update(cx, |t, cx| t.say(tone, title, detail, None, cx));
            }
            StoreEvent::Announce { session, title, detail } => {
                let reading = window.is_window_active() && shared_is_reading(session, cx);
                if prefs::get(cx).notify && !reading {
                    notify(title, detail, Some(Route::Thread(session.clone())), window, cx);
                }
            }
            StoreEvent::Connected => {
                if this.dock.is_none() {
                    this.open_dock(window, cx);
                }
            }
        })
        .detach();
        cx.observe(&shared, |_, _, cx| cx.notify()).detach();
        #[cfg(target_family = "wasm")]
        {
            use futures::StreamExt as _;
            let mut newer = crate::web::updates();
            cx.spawn(async move |_, cx| {
                while newer.next().await.is_some() {
                    cx.update(|cx| crate::toast::hold(crate::store::Tone::Info, "A new version is ready", "", "Reload", |_, _| crate::web::reload(), cx));
                }
            })
            .detach();
        }
        cx.observe_window_appearance(window, |_, window, cx| theme::apply(Some(window), cx)).detach();
        let mut this = Self {
            dock: None,
            sidebar: cx.new(|cx| Sidebar::new(window, cx)),
            connect: cx.new(|cx| Connect::new(window, cx)),
            float: crate::float::init(cx),
            frames: cx.new(|_| Default::default()),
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
        if shared.read(cx).server().is_some() {
            this.open_dock(window, cx);
        }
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

    fn toggle_sidebar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if window.viewport_size().width < NARROW {
            self.drawer = !self.drawer;
            return cx.notify();
        }
        prefs::update(cx, |p| p.sidebar_open = !p.sidebar_open);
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
        );
        thread!(el,
            FocusComposer => |t, window, cx| t.composer.update(cx, |c, cx| c.focus(window, cx)),
            AttachFile => |t, _, cx| t.composer.update(cx, |c, cx| c.pick_files(cx)),
            JumpToEnd => |t, _, cx| t.to_end(cx),
            CopyReply => |t, _, cx| t.copy_reply(cx),
            PinThread => |t, _, cx| t.toggle_pin(cx),
            ForkThread => |t, window, cx| t.fork(window, cx),
            FindInThread => |t, window, cx| t.find(window, cx),
        )
        .on_action(cx.listener(|this, _: &ToggleAssistant, window, cx| {
            this.asking = !this.asking;
            if this.asking && this.assistant.is_none() {
                let assistant = cx.new(|cx| crate::assistant::Assistant::new(window, cx));
                cx.subscribe_in(&assistant, window, |this, _, _: &crate::assistant::AssistantEvent, window, cx| {
                    this.asking = false;
                    window.focus(&this.focus, cx);
                    cx.notify();
                })
                .detach();
                this.assistant = Some(assistant);
            }
            cx.notify();
        }))
        .on_action(cx.listener(|_, _: &ToggleDetails, _, cx| prefs::update(cx, |p| p.turn_details(!p.shows_details()))))
        .on_action(cx.listener(|this, _: &ShowShortcuts, window, cx| this.on_dock(window, cx, |d, window, cx| d.navigate(Route::Settings("keyboard".into()), window, cx))))
        .on_action(cx.listener(|_, _: &TextBigger, _, cx| prefs::update(cx, |p| p.text_size = (p.text_size + 5).min(140))))
        .on_action(cx.listener(|_, _: &TextSmaller, _, cx| prefs::update(cx, |p| p.text_size = (p.text_size - 5).max(80))))
        .on_action(cx.listener(|this, _: &ToggleZen, _, cx| {
            this.zen = !this.zen;
            cx.notify();
        }))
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
        theme::turn(window, cx);
        let c = colors(cx);
        let base = div().id("shell").key_context("Daedalus").track_focus(&self.focus).relative().size_full().bg(c.background).text_color(c.foreground).font(theme::face()).text_size(theme::fit(13.5, 14.)).line_height(px(20.)).child(crate::wheel::listen()).child(self.frames.clone());
        let connection = store(cx).read(cx).connection.clone();
        if store(cx).read(cx).server().is_none() {
            return base.child(self.connect.clone()).children(caption::band(window)).child(self.float.clone()).child(self.toasts.clone()).children(caption::keys(false, window, &c));
        }
        if let Some(screen) = connect::blocked(&connection, cx) {
            return base.child(screen).children(caption::band(window)).child(self.float.clone()).child(self.toasts.clone()).children(caption::keys(false, window, &c));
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
        // Dragged to a place on the screen, so it is that many pixels whatever the text size.
        let px = gpui_kit::px;
        let width = if narrow { 296. } else { p.sidebar_width };
        let inset = p.floating && !narrow && !self.zen;
        // A phone's keyboard lies over the page, and so do its notch and its bar: what is in the
        // window is drawn in what they leave of it, and moves up with the keyboard.
        let (above, under) = platform::covered(window);
        let under = crate::motion::follow("keyboard", under, if settled { crate::motion::Feel(0.24, 1.) } else { crate::motion::AT_ONCE }, window, cx).max(0.);
        let asked = crate::motion::follow("assistant", if self.asking { 1. } else { 0. }, crate::motion::MORPH, window, cx).max(0.);
        // Drawn from what it drew before unless something in it changed, so a movement elsewhere in
        // the window costs only itself.
        let list = |own: &Entity<Sidebar>| own.clone().cached(StyleRefinement::default().size_full());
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
            .on_action(cx.listener(|_, _: &ToggleTheme, _, cx| {
                let dark = colors(cx).dark;
                prefs::update(cx, |p| p.theme = if dark { prefs::ThemeChoice::Light } else { prefs::ThemeChoice::Dark });
            }))
            .on_action(cx.listener(|_, _: &Quit, _, cx| {
                if !platform::IS_WEB {
                    cx.quit();
                }
            }))
            .flex()
            .flex_col()
            .pb(px(under))
            .when(above > 0., |d| d.child(div().flex_shrink_0().w_full().h(px(above)).bg(c.chrome)))
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .on_drag_move(cx.listener(|_, event: &DragMoveEvent<SidebarDrag>, _, cx| {
                        let width = f32::from(event.event.position.x).clamp(208., 480.);
                        prefs::update(cx, |p| p.sidebar_width = width);
                    }))
                    .when(!narrow, |d| {
                        d.child(sidebar).when(open, |d| d.child(div().id("sidebar-grip").group("grip").relative().w(px(8.)).ml(px(-8.)).h_full().cursor_col_resize().child(div().absolute().top(relative(0.5)).mt(px(-24.)).left(px(3.)).w(px(4.)).h(px(48.)).rounded_full().bg(c.tint).opacity(0.).group_hover("grip", |s| s.opacity(0.7))).on_drag(SidebarDrag, |_, _, _, cx| cx.new(|_| SidebarDrag))))
                    })
                    .bg(c.chrome)
                    .child(div().flex_1().min_w_0().h_full().when(inset, |d| d.pl(px(8. * (1. - shown.min(1.))))).child(dock)),
            )
            .when(narrow && shown > 0.01, |d| {
                d.child(
                    div().absolute().left_0().right_0().top(px(above)).bottom_0().flex().child(ui::haze(shown)).child(
                        div().id("drawer-back").absolute().inset_0().occlude().bg(c.scrim.opacity(0.35 * shown.min(1.))).on_click(cx.listener(|this, _, _, cx| {
                            this.drawer = false;
                            cx.notify();
                        })),
                    ).child(div().absolute().left(px((shown - 1.) * width)).top_0().bottom_0().w(px(width)).occlude().bg(c.chrome).shadow(ui::shadow_float(&c)).child(list(&self.sidebar))),
                )
            })
            .children(self.assistant.clone().filter(|_| asked > 0.01).inspect(|a| a.read(cx).shown.set(asked)))
            .child(self.float.clone())
            .child(self.toasts.clone())
            // Over all of it: a window can always be put away.
            .children(caption::keys(inset, window, &c))
    }
}
