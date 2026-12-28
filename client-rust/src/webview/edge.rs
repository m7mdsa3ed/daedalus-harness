//! The pages themselves, on WebView2: the engine of Edge, which Windows keeps up to date by itself.

use super::{
    News, Pointer,
    cdp::{self, About, Target},
    key_name, looks, notches, profile,
};
use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use gpui_kit::{App, Bounds, CursorStyle, Hsla, Keystroke, Modifiers, MouseButton, NavigationDirection, Pixels, Point, Rgba, ScrollDelta, Window};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    path::PathBuf,
    rc::{Rc, Weak},
    sync::{
        OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::{
    UI::{
        Color,
        Composition::{CompositionColorBrush, Compositor, ContainerVisual, Desktop::DesktopWindowTarget},
    },
    Win32::{
        Foundation::{E_POINTER, HWND, POINT, RECT},
        System::WinRT::{Composition::ICompositorDesktopInterop, CreateDispatcherQueueController, DQTAT_COM_NONE, DQTYPE_THREAD_CURRENT, DispatcherQueueOptions},
        UI::{
            Input::KeyboardAndMouse::{GetFocus, GetKeyState, MAPVK_VK_TO_CHAR, MapVirtualKeyW, SetFocus, VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT},
            WindowsAndMessaging::{GetForegroundWindow, SPI_GETWHEELSCROLLCHARS, SPI_GETWHEELSCROLLLINES, SYSTEM_PARAMETERS_INFO_ACTION, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS, SystemParametersInfoW},
        },
    },
    core::{BOOL, Error, HSTRING, Interface, PCWSTR, PWSTR, Result},
};
use windows_numerics::{Vector2, Vector3};

const BLANK: &str = "about:blank";
/// Where a page of the app's own is. A browser shows the screen only to a page that came over https, and this
/// name is nobody's: the engine reads it from a folder.
const HOST: &str = "daedalus.example";

/// Something the engine said. It calls while the window may be in the middle of something of ours, so it is
/// only written down, and looked at in `Pages::take`.
pub enum Event {
    Engine(Result<ICoreWebView2Environment10>),
    Made(Want, Result<ICoreWebView2CompositionController>),
    /// A page wants a window.
    Asked(Popup),
    /// A tab has another address, title or icon.
    Said(usize),
    Loading(usize, bool),
    Closed(usize),
    Looks(usize),
    Focused,
    Pressed(Keystroke),
    Tabs,
    Trouble(String),
    /// Whatever drew the page has stopped.
    Unwatched,
    /// What a page answered an agent, a page that was opened for one, and what happens in a page with one.
    Answer(u64, std::result::Result<String, String>),
    Opened(u64, std::result::Result<String, String>),
    Heard(usize, &'static str, String),
    Died,
}

/// What a tab is opened with.
pub struct Want {
    url: String,
    /// It goes in front of the others.
    front: bool,
    popup: Option<Popup>,
    /// An agent asked for it, with this number.
    ticket: Option<u64>,
}

/// A window a page asked for. The page is told what became of it, so that the two can go on talking.
pub struct Popup(ICoreWebView2NewWindowRequestedEventArgs, ICoreWebView2Deferral);

impl Popup {
    fn becomes(self, page: &ICoreWebView2_15) {
        let _ = unsafe { self.0.SetNewWindow(page) };
    }
}

impl Drop for Popup {
    fn drop(&mut self) {
        unsafe {
            // Or the engine opens a window of its own.
            let _ = self.0.SetHandled(true);
            let _ = self.1.Complete();
        }
    }
}

/// A number nothing else here has.
fn next() -> usize {
    static NEXT: AtomicUsize = AtomicUsize::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

/// A text the engine hands over. Nothing when it has none.
fn text(ask: impl FnOnce(*mut PWSTR) -> Result<()>) -> String {
    let mut held = PWSTR::null();
    ask(&mut held).map(|()| take_pwstr(held)).unwrap_or_default()
}

fn down(key: VIRTUAL_KEY) -> bool {
    unsafe { GetKeyState(key.0.into()) < 0 }
}

/// One of the reader's settings for the wheel.
fn setting(which: SYSTEM_PARAMETERS_INFO_ACTION) -> f32 {
    let mut said = 3u32;
    let _ = unsafe { SystemParametersInfoW(which, 0, Some((&raw mut said).cast()), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)) };
    said.max(1) as f32
}

/// This key with the modifiers that are down now.
fn chord(number: u32) -> Option<Keystroke> {
    let typed = char::from_u32(unsafe { MapVirtualKeyW(number, MAPVK_VK_TO_CHAR) }).filter(|c| !c.is_control());
    let modifiers = Modifiers { control: down(VK_CONTROL), alt: down(VK_MENU), shift: down(VK_SHIFT), platform: down(VK_LWIN) || down(VK_RWIN), function: false };
    Some(Keystroke { key: key_name(number, typed)?, modifiers, key_char: None })
}

/// Cookies, logins and what was fetched stay on this computer, beside the threads kept there.
fn folder() -> Option<PathBuf> {
    std::env::var_os("DAEDALUS_CLIENT_DIR").map(|d| PathBuf::from(d).join("browser")).or_else(|| Some(dirs::cache_dir()?.join("daedalus-client-rust").join("browser")))
}

/// Whether this computer has the engine. Windows 11 comes with it, and nearly every Windows 10 has it.
pub fn here() -> bool {
    static HERE: OnceLock<bool> = OnceLock::new();
    *HERE.get_or_init(|| {
        // GPUI's own switch. With it on, there is no place under the window's picture.
        let flat = std::env::var("GPUI_DISABLE_DIRECT_COMPOSITION").is_ok_and(|v| v == "true" || v == "1");
        !flat && !text(|to| unsafe { GetAvailableCoreWebView2BrowserVersionString(PCWSTR::null(), to) }).is_empty()
    })
}

// ---- under the window's picture ----

/// What is under a window's picture: a ground in the theme's colour, and the pages on it. The ground is seen
/// where a page has not caught up with its place yet. Without it, that would be whatever is behind the window.
struct Under {
    compositor: Compositor,
    target: DesktopWindowTarget,
    root: ContainerVisual,
    ground: CompositionColorBrush,
    painted: Cell<Option<Hsla>>,
}

thread_local! {
    static UNDER: RefCell<HashMap<isize, Weak<Under>>> = RefCell::default();
}

impl Under {
    /// A window has one, however many panels have pages in it.
    fn of(window: HWND) -> Result<Rc<Self>> {
        let key = window.0 as isize;
        if let Some(held) = UNDER.with_borrow(|all| all.get(&key).and_then(Weak::upgrade)) {
            return Ok(held);
        }
        Self::queue();
        let compositor = Compositor::new()?;
        let target = unsafe { compositor.cast::<ICompositorDesktopInterop>()?.CreateDesktopWindowTarget(window, false) }?;
        let whole = Vector2 { X: 1., Y: 1. };
        let root = compositor.CreateContainerVisual()?;
        root.SetRelativeSizeAdjustment(whole)?;
        let ground = compositor.CreateColorBrush()?;
        let floor = compositor.CreateSpriteVisual()?;
        floor.SetRelativeSizeAdjustment(whole)?;
        floor.SetBrush(&ground)?;
        root.Children()?.InsertAtBottom(&floor)?;
        target.SetRoot(&root)?;
        let made = Rc::new(Self { compositor, target, root, ground, painted: Cell::new(None) });
        UNDER.with_borrow_mut(|all| all.insert(key, Rc::downgrade(&made)));
        Ok(made)
    }

    /// A compositor needs a queue on its thread, for as long as the app runs.
    fn queue() {
        thread_local! {
            static MADE: Cell<bool> = const { Cell::new(false) };
        }
        if MADE.replace(true) {
            return;
        }
        let options = DispatcherQueueOptions { dwSize: size_of::<DispatcherQueueOptions>() as u32, threadType: DQTYPE_THREAD_CURRENT, apartmentType: DQTAT_COM_NONE };
        // It fails where there is one already, which does as well.
        if let Ok(queue) = unsafe { CreateDispatcherQueueController(options) } {
            std::mem::forget(queue);
        }
    }

    fn paint(&self, ground: Hsla) {
        if self.painted.replace(Some(ground)) == Some(ground) {
            return;
        }
        let c = Rgba::from(ground);
        let byte = |v: f32| (v.clamp(0., 1.) * 255.).round() as u8;
        let _ = self.ground.SetColor(Color { A: 255, R: byte(c.r), G: byte(c.g), B: byte(c.b) });
    }
}

impl Drop for Under {
    fn drop(&mut self) {
        let _ = self.target.Close();
    }
}

// ---- one page ----

type Ours = Rc<RefCell<Vec<Keystroke>>>;

struct Page {
    id: usize,
    composed: ICoreWebView2CompositionController,
    controller: ICoreWebView2Controller3,
    core: ICoreWebView2_15,
    visual: ContainerVisual,
    under: Rc<Under>,
    /// Another page opened it, and may have written in it without going anywhere.
    popup: bool,
    url: String,
    title: String,
    icon: String,
    loading: bool,
    /// Its place in the window and how many dots a pixel is, both in the screen's own dots.
    at: RECT,
    scale: f32,
    seen: bool,
    /// It runs as if it were seen, at the bottom of everything.
    covered: bool,
    /// An agent opened it.
    by_agent: bool,
    /// What it is heard with while there is an agent. They stop when they are let go of.
    heard: Vec<ICoreWebView2DevToolsProtocolEventReceiver>,
}

impl Page {
    fn new(composed: ICoreWebView2CompositionController, popup: bool, by_agent: bool, under: &Rc<Under>, tell: &UnboundedSender<Event>, ours: &Ours) -> Result<Self> {
        let controller: ICoreWebView2Controller3 = composed.cast()?;
        let core: ICoreWebView2_15 = unsafe { controller.CoreWebView2() }?.cast()?;
        let visual = under.compositor.CreateContainerVisual()?;
        let page = Self {
            id: next(),
            composed,
            controller,
            core,
            visual,
            under: under.clone(),
            popup,
            url: String::new(),
            title: String::new(),
            icon: String::new(),
            loading: false,
            at: RECT::default(),
            scale: 0.,
            seen: false,
            covered: false,
            by_agent,
            heard: Vec::new(),
        };
        page.visual.SetIsVisible(false)?;
        under.root.Children()?.InsertAtTop(&page.visual)?;
        unsafe {
            page.composed.SetRootVisualTarget(&page.visual)?;
            page.controller.SetIsVisible(false)?;
            // The window says how many dots a pixel is, as it does for all else that is drawn in it.
            page.controller.SetShouldDetectMonitorScaleChanges(false)?;
            page.controller.SetBoundsMode(COREWEBVIEW2_BOUNDS_MODE_USE_RAW_PIXELS)?;
            // The app has nothing to say to a page, and hears nothing from one.
            let settings = page.core.Settings()?;
            settings.SetIsWebMessageEnabled(false)?;
            settings.SetAreHostObjectsAllowed(false)?;
        }
        page.listen(tell, ours)?;
        Ok(page)
    }

    fn listen(&self, tell: &UnboundedSender<Event>, ours: &Ours) -> Result<()> {
        let (id, mut token) = (self.id, 0);
        macro_rules! on {
            ($of:ident.$add:ident, $handler:ident => $event:expr) => {{
                let tell = tell.clone();
                let handler = $handler::create(Box::new(move |_, _| {
                    let _ = tell.unbounded_send($event);
                    Ok(())
                }));
                unsafe { self.$of.$add(&handler, &mut token) }?;
            }};
        }
        on!(core.add_SourceChanged, SourceChangedEventHandler => Event::Said(id));
        on!(core.add_DocumentTitleChanged, DocumentTitleChangedEventHandler => Event::Said(id));
        on!(core.add_FaviconChanged, FaviconChangedEventHandler => Event::Said(id));
        on!(core.add_NavigationStarting, NavigationStartingEventHandler => Event::Loading(id, true));
        on!(core.add_NavigationCompleted, NavigationCompletedEventHandler => Event::Loading(id, false));
        on!(core.add_WindowCloseRequested, WindowCloseRequestedEventHandler => Event::Closed(id));
        on!(controller.add_GotFocus, FocusChangedEventHandler => Event::Focused);
        on!(composed.add_CursorChanged, CursorChangedEventHandler => Event::Looks(id));

        let said = tell.clone();
        let windows = NewWindowRequestedEventHandler::create(Box::new(move |_, asked| {
            let Some(asked) = asked else { return Ok(()) };
            let mut by_hand = BOOL::default();
            unsafe {
                asked.IsUserInitiated(&mut by_hand)?;
                // Nobody pressed anything, so it is not opened, as in any browser.
                if !by_hand.as_bool() {
                    return asked.SetHandled(true);
                }
                let answer = asked.GetDeferral()?;
                let _ = said.unbounded_send(Event::Asked(Popup(asked, answer)));
            }
            Ok(())
        }));

        let said = tell.clone();
        let failures = ProcessFailedEventHandler::create(Box::new(move |_, what| {
            let Some(what) = what else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            unsafe { what.ProcessFailedKind(&mut kind) }?;
            // When it is only a page's own process, the engine says so in the page, which can be loaded again.
            if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
                let _ = said.unbounded_send(Event::Died);
            }
            Ok(())
        }));

        let (said, ours) = (tell.clone(), ours.clone());
        let keys = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, key| {
            let Some(key) = key else { return Ok(()) };
            let (mut kind, mut number) = (COREWEBVIEW2_KEY_EVENT_KIND::default(), 0);
            unsafe {
                key.KeyEventKind(&mut kind)?;
                key.VirtualKey(&mut number)?;
            }
            if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN {
                return Ok(());
            }
            if let Some(stroke) = chord(number).filter(|s| ours.borrow().contains(s)) {
                unsafe { key.SetHandled(true) }?;
                let _ = said.unbounded_send(Event::Pressed(stroke));
            }
            Ok(())
        }));

        unsafe {
            self.core.add_NewWindowRequested(&windows, &mut token)?;
            self.core.add_ProcessFailed(&failures, &mut token)?;
            self.controller.add_AcceleratorKeyPressed(&keys, &mut token)
        }
    }

    /// Read off what it says of itself.
    fn read(&mut self) {
        self.url = text(|to| unsafe { self.core.Source(to) });
        self.title = text(|to| unsafe { self.core.DocumentTitle(to) });
        self.icon = text(|to| unsafe { self.core.FaviconUri(to) });
    }

    /// A new tab nobody has gone anywhere in. The panel has something better to show there.
    fn blank(&self) -> bool {
        !self.popup && (self.url.is_empty() || self.url == BLANK)
    }

    fn go(&self, action: &str, url: &str) -> Result<()> {
        unsafe {
            match action {
                "url" => self.core.Navigate(&HSTRING::from(url)),
                "back" => self.core.GoBack(),
                "forward" => self.core.GoForward(),
                "reload" => self.core.Reload(),
                "stop" => self.core.Stop(),
                _ => Ok(()),
            }
        }
    }

    fn stand(&mut self, at: RECT, scale: f32) {
        if self.scale != scale {
            self.scale = scale;
            let _ = unsafe { self.controller.SetRasterizationScale(scale.into()) };
        }
        if self.at != at {
            self.at = at;
            let _ = unsafe { self.controller.SetBounds(at) };
            let _ = self.visual.SetOffset(Vector3 { X: at.left as f32, Y: at.top as f32, Z: 0. });
            let _ = self.visual.SetSize(Vector2 { X: (at.right - at.left) as f32, Y: (at.bottom - at.top) as f32 });
        }
    }

    /// Under the ground, or over all the other pages.
    fn lay(&self, under: bool) {
        let Ok(all) = self.under.root.Children() else { return };
        let _ = all.Remove(&self.visual);
        let _ = if under { all.InsertAtBottom(&self.visual) } else { all.InsertAtTop(&self.visual) };
    }

    /// Let it run as if it were seen, though the whole window is over it.
    fn cover(&mut self) {
        if std::mem::replace(&mut self.covered, true) {
            return;
        }
        self.seen = false;
        self.lay(true);
        if self.scale == 0. {
            self.stand(RECT { left: 0, top: 0, right: 640, bottom: 400 }, 1.);
        }
        let _ = self.visual.SetIsVisible(true);
        let _ = unsafe { self.controller.SetIsVisible(true) };
    }

    /// Out of sight, and yet it runs: a page that is hidden draws nothing, and what an agent does in it waits
    /// for that. Whether it was in sight before.
    fn sink(&mut self) -> bool {
        let was = self.seen;
        self.cover();
        was
    }

    /// Nobody needs it to run unseen any more.
    fn rest(&mut self) {
        if std::mem::take(&mut self.covered) {
            self.lay(false);
            let _ = self.visual.SetIsVisible(false);
            let _ = unsafe { self.controller.SetIsVisible(false) };
        }
    }

    /// Hear what an agent is to know of. The engine tells only of what it is asked for, name by name.
    fn overhear(&mut self, tell: &UnboundedSender<Event>) {
        if !self.heard.is_empty() {
            return;
        }
        for &method in cdp::EVENTS {
            let Ok(receiver) = (unsafe { self.core.GetDevToolsProtocolEventReceiver(&HSTRING::from(method)) }) else { continue };
            let (tell, id) = (tell.clone(), self.id);
            let handler = DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, said| {
                if let Some(said) = said {
                    let _ = tell.unbounded_send(Event::Heard(id, method, text(|to| unsafe { said.ParameterObjectAsJson(to) })));
                }
                Ok(())
            }));
            let mut token = 0;
            if unsafe { receiver.add_DevToolsProtocolEventReceived(&handler, &mut token) }.is_ok() {
                self.heard.push(receiver);
            }
        }
    }

    /// Whether that changed anything.
    fn show(&mut self, on: bool) -> bool {
        if std::mem::replace(&mut self.seen, on) == on {
            return false;
        }
        if std::mem::take(&mut self.covered) {
            self.lay(false);
        }
        let _ = self.visual.SetIsVisible(on);
        // Out of sight it stops drawing, and what it is doing goes on.
        let _ = unsafe { self.controller.SetIsVisible(on) };
        true
    }
}

impl Drop for Page {
    fn drop(&mut self) {
        let _ = unsafe { self.controller.Close() };
        if let Ok(all) = self.under.root.Children() {
            let _ = all.Remove(&self.visual);
        }
    }
}

// ---- all pages of a panel ----

/// Held by the panel that draws the page, so that the page is out of sight when that is.
pub struct Watched(u64, Rc<RefCell<Vec<u64>>>, UnboundedSender<Event>);

impl Drop for Watched {
    fn drop(&mut self) {
        let mut all = self.1.borrow_mut();
        if let Some(at) = all.iter().position(|who| *who == self.0) {
            all.remove(at);
        }
        let _ = self.2.unbounded_send(Event::Unwatched);
    }
}

pub struct Pages {
    serial: usize,
    window: HWND,
    tabs: Vec<Page>,
    front: Option<usize>,
    /// The page that was in sight has been closed, and the keyboard went with it.
    closed: bool,
    engine: Option<ICoreWebView2Environment10>,
    under: Rc<Under>,
    profile: HSTRING,
    /// The folder of the app's own page, if this is for that.
    home: Option<PathBuf>,
    tell: UnboundedSender<Event>,
    /// What was asked for before the engine was up.
    waiting: Vec<Want>,
    /// Where the panel last had a page, for the next one to start out in.
    at: Option<(RECT, f32)>,
    looks: CursorStyle,
    /// The buttons that are down in the page, and whether the last one pressed was the middle one.
    buttons: i32,
    middle: bool,
    /// How far the wheel has gone since the page was last told.
    rest: (f32, f32),
    /// The shortcuts a page leaves to the app.
    ours: Ours,
    watchers: Rc<RefCell<Vec<u64>>>,
    /// Agents are in them, so those out of sight go on as if they were in it.
    driven: bool,
}

/// What the server and an agent know a page by. The server hears of the pages of other computers too, and of those
/// of this one before it was started again, so no two of them are called the same.
fn name(id: usize) -> String {
    static RUN: OnceLock<String> = OnceLock::new();
    format!("here-{}-{id}", RUN.get_or_init(|| uuid::Uuid::new_v4().simple().to_string()[..8].to_string()))
}

/// How large a page is that no panel has shown yet.
const UNSEEN: RECT = RECT { left: 0, top: 0, right: 1280, bottom: 720 };

/// The engine's words for a button: that it goes down, that it is down, and which of the two at the side it
/// is. That it comes up is the word after the first, and that it was pressed twice the one after that.
fn button(which: MouseButton) -> (i32, i32, u32) {
    let extra = COREWEBVIEW2_MOUSE_EVENT_KIND_X_BUTTON_DOWN;
    let (word, bit, side) = match which {
        MouseButton::Left => (COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_DOWN, COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_LEFT_BUTTON, 0),
        MouseButton::Right => (COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_DOWN, COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_RIGHT_BUTTON, 0),
        MouseButton::Middle => (COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_DOWN, COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_MIDDLE_BUTTON, 0),
        MouseButton::Navigate(NavigationDirection::Back) => (extra, COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_X_BUTTON1, 1),
        MouseButton::Navigate(NavigationDirection::Forward) => (extra, COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_X_BUTTON2, 2),
    };
    (word.0, bit.0, side)
}

impl Pages {
    /// Start the engine for this project, in this window. The first tab opens by itself.
    pub fn new(project: &str, window: &Window) -> std::result::Result<(Self, UnboundedReceiver<Event>), String> {
        Self::start(profile(project), None, window)
    }

    /// The same for one page of the app's own, which is this text.
    pub fn own(name: &str, page: &str, window: &Window) -> std::result::Result<(Self, UnboundedReceiver<Event>), String> {
        let home = folder().ok_or("There is no folder to keep the page in.")?.with_file_name(name);
        std::fs::create_dir_all(&home).and_then(|()| std::fs::write(home.join("index.html"), page)).map_err(|e| format!("The page could not be written: {e}"))?;
        let (mut pages, news) = Self::start(name.into(), Some(home), window)?;
        pages.open(Want { url: format!("https://{HOST}/index.html"), front: true, popup: None, ticket: None });
        Ok((pages, news))
    }

    fn start(profile: String, home: Option<PathBuf>, window: &Window) -> std::result::Result<(Self, UnboundedReceiver<Event>), String> {
        let handle = HasWindowHandle::window_handle(window).map_err(|e| e.to_string())?;
        let RawWindowHandle::Win32(handle) = handle.as_raw() else { return Err("This window is not one of Windows' own.".into()) };
        let window = HWND(handle.hwnd.get() as *mut _);
        let folder = folder().ok_or("There is no folder to keep the browser's data in.")?;
        let why = |error: Error| format!("The browser did not start: {}", error.message());
        let under = Under::of(window).map_err(why)?;
        let (tell, news) = unbounded();
        let said = tell.clone();
        let started = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |error, engine| {
            let engine = error.and_then(|()| engine.ok_or_else(|| Error::from(E_POINTER))?.cast());
            let _ = said.unbounded_send(Event::Engine(engine));
            Ok(())
        }));
        unsafe { CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &HSTRING::from(folder.as_path()), None, &started) }.map_err(why)?;
        let pages = Self {
            serial: next(),
            window,
            tabs: Vec::new(),
            front: None,
            closed: false,
            engine: None,
            under,
            profile: profile.into(),
            home,
            tell,
            waiting: Vec::new(),
            at: None,
            looks: CursorStyle::Arrow,
            buttons: 0,
            middle: false,
            rest: (0., 0.),
            ours: Ours::default(),
            watchers: Rc::default(),
            driven: false,
        };
        Ok((pages, news))
    }

    /// Tells these pages from the ones another start brings.
    pub fn serial(&self) -> usize {
        self.serial
    }

    fn say(&self, event: Event) {
        let _ = self.tell.unbounded_send(event);
    }

    fn front(&self) -> Option<&Page> {
        self.tabs.iter().find(|p| Some(p.id) == self.front)
    }

    fn page(&mut self, id: usize) -> Option<&mut Page> {
        self.tabs.iter_mut().find(|p| p.id == id)
    }

    /// A command of the panel's, as it is said to the server's browser. What it says of pictures, sizes and
    /// keys is for that one alone.
    pub fn hear(&mut self, command: &Value) {
        let word = |key: &str| command[key].as_str().unwrap_or_default();
        let at = self.tabs.iter().position(|p| name(p.id) == word("tabId"));
        match (word("type"), word("action"), at) {
            // It says so itself once it is there.
            ("tab", "new", _) => return self.open(Want { url: word("url").into(), front: true, popup: None, ticket: None }),
            ("navigate", action, Some(at)) => {
                let url = word("url");
                if self.tabs[at].go(action, url).is_err() && action == "url" {
                    self.say(Event::Trouble(format!("{url} is not an address this browser can open.")));
                }
                return;
            }
            ("tab", "close", Some(at)) => self.close(at),
            ("tab", "select", Some(at)) | ("watch", _, Some(at)) => self.front = Some(self.tabs[at].id),
            _ => return,
        }
        self.say(Event::Tabs);
    }

    fn open(&mut self, want: Want) {
        let Some(engine) = &self.engine else { return self.waiting.push(want) };
        let ticket = want.ticket;
        let tell = self.tell.clone();
        let made = CreateCoreWebView2CompositionControllerCompletedHandler::create(Box::new(move |error, page| {
            let page = error.and_then(|()| page.ok_or_else(|| Error::from(E_POINTER)));
            let _ = tell.unbounded_send(Event::Made(want, page));
            Ok(())
        }));
        let asked = unsafe {
            engine.CreateCoreWebView2ControllerOptions().and_then(|options| {
                options.SetProfileName(&self.profile)?;
                engine.CreateCoreWebView2CompositionControllerWithOptions(self.window, &options, &made)
            })
        };
        if let Err(error) = asked {
            let said = format!("A tab could not be opened: {}", error.message());
            self.say(ticket.map_or(Event::Trouble(said.clone()), |ticket| Event::Opened(ticket, Err(said))));
        }
    }

    fn made(&mut self, want: Want, page: Result<ICoreWebView2CompositionController>) -> News {
        let page = page.and_then(|page| Page::new(page, want.popup.is_some(), want.ticket.is_some(), &self.under, &self.tell, &self.ours));
        let mut page = match page {
            Ok(page) => page,
            Err(error) => {
                let said = format!("A tab could not be opened: {}", error.message());
                if let Some(ticket) = want.ticket {
                    self.say(Event::Opened(ticket, Err(said.clone())));
                }
                return if self.tabs.is_empty() { News::Ended(said) } else { News::Trouble(said) };
            }
        };
        if let Some((at, scale)) = self.at {
            page.stand(at, scale);
        }
        if self.driven {
            if self.at.is_none() {
                page.stand(UNSEEN, 1.);
            }
            page.overhear(&self.tell);
            page.cover();
        }
        if let Some(home) = &self.home
            && let Err(error) = unsafe { page.core.SetVirtualHostNameToFolderMapping(&HSTRING::from(HOST), &HSTRING::from(home.as_path()), COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY_CORS) }
        {
            return News::Ended(format!("The page could not be opened: {}", error.message()));
        }
        if let Some(popup) = want.popup {
            popup.becomes(&page.core);
        } else if !want.url.is_empty() && page.go("url", &want.url).is_err() {
            self.say(Event::Trouble(format!("{} is not an address this browser can open.", want.url)));
        }
        if want.front || self.front.is_none() {
            self.front = Some(page.id);
        }
        // Looked at after this, when the page is among the others.
        if let Some(ticket) = want.ticket {
            self.say(Event::Opened(ticket, Ok(name(page.id))));
        }
        self.tabs.push(page);
        News::Tabs
    }

    fn close(&mut self, at: usize) {
        let gone = self.tabs.remove(at);
        self.closed |= gone.seen;
        if self.front == Some(gone.id) {
            self.front = self.tabs.get(at).or(self.tabs.last()).map(|p| p.id);
        }
    }

    pub fn take(&mut self, event: Event) -> News {
        match event {
            Event::Engine(Ok(engine)) => {
                self.engine = Some(engine);
                let mut wants = std::mem::take(&mut self.waiting);
                if wants.is_empty() {
                    wants.push(Want { url: String::new(), front: true, popup: None, ticket: None });
                }
                wants.into_iter().for_each(|want| self.open(want));
                News::Nothing
            }
            Event::Engine(Err(error)) => News::Ended(format!("The browser did not start: {}", error.message())),
            Event::Made(want, page) => self.made(want, page),
            Event::Asked(popup) => {
                // Pressed with Ctrl or the middle button, it opens behind, as in any browser.
                let front = !down(VK_CONTROL) && !self.middle;
                self.open(Want { url: String::new(), front, popup: Some(popup), ticket: None });
                News::Nothing
            }
            Event::Said(id) => {
                self.page(id).into_iter().for_each(Page::read);
                News::Tabs
            }
            Event::Loading(id, on) => {
                self.page(id).into_iter().for_each(|p| p.loading = on);
                News::Tabs
            }
            Event::Closed(id) => {
                if let Some(at) = self.tabs.iter().position(|p| p.id == id) {
                    self.close(at);
                }
                News::Tabs
            }
            Event::Looks(id) => {
                let mut number = 0;
                let Some(page) = self.front().filter(|p| p.id == id) else { return News::Nothing };
                let _ = unsafe { page.composed.SystemCursorId(&mut number) };
                self.looks = looks(number);
                News::Looks
            }
            // Unless the window has taken it back since.
            Event::Focused if unsafe { GetFocus() } == self.window => News::Nothing,
            Event::Focused => News::Focused,
            Event::Pressed(stroke) => News::Pressed(stroke),
            Event::Tabs => News::Tabs,
            Event::Trouble(said) => News::Trouble(said),
            Event::Unwatched => {
                // Something else may have begun to draw it meanwhile.
                if self.watchers.borrow().is_empty() {
                    self.hide();
                }
                News::Nothing
            }
            Event::Answer(ticket, said) => News::Answer(ticket, said),
            Event::Opened(ticket, tab) => News::Opened(ticket, tab),
            Event::Heard(id, method, params) => News::Heard { tab: name(id), method, params },
            Event::Died => News::Ended("The browser stopped.".into()),
        }
    }

    // ---- what an agent does in them ----

    /// Agents are in these pages now, or none is any more.
    pub fn drive(&mut self, on: bool) {
        self.driven = on;
        for page in &mut self.tabs {
            if !on {
                page.heard.clear();
                page.rest();
                continue;
            }
            page.overhear(&self.tell);
            if !page.seen {
                if page.scale == 0. {
                    page.stand(UNSEEN, 1.);
                }
                page.cover();
            }
        }
    }

    pub fn list(&self) -> Vec<Target> {
        self.tabs.iter().map(|p| Target { id: name(p.id), title: p.title.clone(), url: p.url.clone() }).collect()
    }

    /// The tab in front, and whether nobody has gone anywhere in it.
    pub fn ahead(&self) -> Option<(String, bool)> {
        self.front().map(|p| (name(p.id), p.blank()))
    }

    pub fn about(&self) -> About {
        let version = self.engine.as_ref().map(|engine| text(|to| unsafe { engine.BrowserVersionString(to) })).unwrap_or_default();
        let settings = self.tabs.first().and_then(|p| unsafe { p.core.Settings() }.ok()?.cast::<ICoreWebView2Settings2>().ok());
        let agent = settings.map(|s| text(|to| unsafe { s.UserAgent(to) })).unwrap_or_default();
        let (at, scale) = self.at.unwrap_or((UNSEEN, 1.));
        let dots = |v: i32| (v as f32 / scale).round() as i64;
        // A preview of the engine says which one it is after its number.
        About { version: version.split(' ').next().unwrap_or_default().into(), agent, size: (dots(at.right - at.left), dots(at.bottom - at.top)) }
    }

    /// Have a page do this. What it says comes back as `News::Answer`, with this number.
    pub fn call(&self, tab: &str, method: &str, params: &str, ticket: u64) {
        let Some(page) = self.tabs.iter().find(|p| name(p.id) == tab) else { return self.say(Event::Answer(ticket, Err("No target with given id found".into()))) };
        let tell = self.tell.clone();
        let heard = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |error, said| {
            let answer = match error {
                Ok(()) => Ok(said),
                Err(error) => Err(cdp::refusal(&said).unwrap_or_else(|| error.message())),
            };
            let _ = tell.unbounded_send(Event::Answer(ticket, answer));
            Ok(())
        }));
        if let Err(error) = unsafe { page.core.CallDevToolsProtocolMethod(&HSTRING::from(method), &HSTRING::from(params), &heard) } {
            self.say(Event::Answer(ticket, Err(error.message())));
        }
    }

    /// Open a page for an agent, behind the others. It comes back as `News::Opened`, with this number.
    pub fn create(&mut self, url: String, ticket: u64) {
        self.open(Want { url, front: false, popup: None, ticket: Some(ticket) });
    }

    pub fn drop_tab(&mut self, tab: &str) {
        if let Some(at) = self.tabs.iter().position(|p| name(p.id) == tab) {
            self.close(at);
            self.say(Event::Tabs);
        }
    }

    pub fn pick(&mut self, tab: &str) {
        if let Some(id) = self.tabs.iter().find(|p| name(p.id) == tab).map(|p| p.id) {
            self.front = Some(id);
            self.say(Event::Tabs);
        }
    }

    /// The tabs and which of them is in front, as the server's browser says it.
    pub fn said(&self) -> [Value; 2] {
        let tab = |p: &Page| json!({"id": name(p.id), "url": p.url, "title": if p.blank() { "" } else { p.title.as_str() }, "favicon": p.icon, "loading": p.loading, "openedBy": {"kind": if p.by_agent { "agent" } else { "user" }}});
        [json!({"type": "tabs", "tabs": self.tabs.iter().map(tab).collect::<Vec<_>>()}), json!({"type": "front", "tabId": self.front.map(name)})]
    }

    // ---- where it is, and what is done to it ----

    /// Put the page in front here. The answer is what its hole is called, if it has something to show, and
    /// whether another page is in sight than before, or none is any more.
    pub fn place(&mut self, at: Bounds<Pixels>, scale: f32, ground: Hsla) -> (Option<usize>, bool) {
        self.under.paint(ground);
        let edge = |v: Pixels| (f32::from(v) * scale).round() as i32;
        let at = RECT { left: edge(at.left()), top: edge(at.top()), right: edge(at.right()), bottom: edge(at.bottom()) };
        self.at = Some((at, scale));
        let (mut hole, mut other) = (None, std::mem::take(&mut self.closed));
        for page in &mut self.tabs {
            let on = Some(page.id) == self.front && !page.blank();
            if on || self.driven {
                page.stand(at, scale);
            }
            if on {
                hole = Some(page.id);
            }
            other |= if on || !self.driven { page.show(on) } else { page.sink() };
        }
        (hole, other)
    }

    /// Nobody can see them, until they are placed again, and they are not to know.
    pub fn cover(&mut self) {
        self.tabs.iter_mut().for_each(Page::cover);
    }

    /// Have the page in front work these words out, as if somebody had just pressed something in it. `then`
    /// hears the engine's answer as it comes, and is dropped when there is nobody to answer.
    pub fn ask(&self, words: &str, then: impl FnOnce(std::result::Result<String, String>) + 'static) {
        let Some(page) = self.front() else { return };
        let how = json!({"expression": words, "awaitPromise": true, "returnByValue": true, "userGesture": true}).to_string();
        let heard = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |error, said| {
            then(error.map(|()| said).map_err(|e| e.message()));
            Ok(())
        }));
        // What it refuses to be asked it drops, and `then` with it.
        let _ = unsafe { page.core.CallDevToolsProtocolMethod(&HSTRING::from("Runtime.evaluate"), &HSTRING::from(how), &heard) };
    }

    /// Nobody can see them, until they are placed again.
    pub fn hide(&mut self) {
        let driven = self.driven;
        self.tabs.iter_mut().for_each(|p| _ = if driven { p.sink() } else { p.show(false) });
    }

    /// This panel draws them, for as long as it holds on to the answer.
    pub fn watched(&self, who: u64) -> Watched {
        self.watchers.borrow_mut().push(who);
        Watched(who, self.watchers.clone(), self.tell.clone())
    }

    pub fn watching(&self, who: u64) -> bool {
        self.watchers.borrow().contains(&who)
    }

    /// The window is somewhere else, and so are the lists and menus the pages open over it.
    pub fn moved(&self) {
        for page in &self.tabs {
            let _ = unsafe { page.controller.NotifyParentWindowPositionChanged() };
        }
    }

    pub fn point(&mut self, what: Pointer, at: Point<Pixels>, held: &Modifiers) {
        let Some(page) = self.tabs.iter().find(|p| Some(p.id) == self.front && p.seen) else { return };
        let dots = |v: Pixels, from: i32| (f32::from(v) * page.scale).round() as i32 - from;
        let place = POINT { x: dots(at.x, page.at.left), y: dots(at.y, page.at.top) };
        let send = |word: i32, keys: i32, data: u32, place: POINT| {
            let _ = unsafe { page.composed.SendMouseInput(COREWEBVIEW2_MOUSE_EVENT_KIND(word), COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS(keys), data, place) };
        };
        let control = if held.control { COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_CONTROL.0 } else { 0 };
        let shift = if held.shift { COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_SHIFT.0 } else { 0 };
        match what {
            Pointer::Move(down) => {
                self.buttons = if down { self.buttons } else { 0 };
                send(COREWEBVIEW2_MOUSE_EVENT_KIND_MOVE.0, self.buttons | control | shift, 0, place);
            }
            Pointer::Leave => {
                // After a drag the engine does not believe it before it has seen the pointer move, so it goes
                // out by the edge.
                let within = |v: i32, most: i32| v.min(most - 1).max(0);
                let edge = POINT { x: within(place.x, page.at.right - page.at.left), y: within(place.y, page.at.bottom - page.at.top) };
                send(COREWEBVIEW2_MOUSE_EVENT_KIND_MOVE.0, 0, 0, edge);
                send(COREWEBVIEW2_MOUSE_EVENT_KIND_LEAVE.0, 0, 0, POINT::default());
            }
            Pointer::Press(which, times) => {
                let (word, bit, side) = button(which);
                self.buttons |= bit;
                self.middle = which == MouseButton::Middle;
                // Windows has a word for the second press of two, and the third is a first one again.
                send(if times % 2 == 0 { word + 2 } else { word }, self.buttons | control | shift, side, place);
            }
            Pointer::Lift(which) => {
                let (word, bit, side) = button(which);
                // One that went down somewhere else is none of the page's.
                if self.buttons & bit != 0 {
                    self.buttons &= !bit;
                    send(word + 1, self.buttons | control | shift, side, place);
                }
            }
            Pointer::Wheel(by) => self.rest = turn(self.rest, by, |word, data| {
                // GPUI has made a way across of Shift already, and the page is not to do it again.
                let across = word == COREWEBVIEW2_MOUSE_EVENT_KIND_HORIZONTAL_WHEEL;
                send(word.0, self.buttons | control | if across { 0 } else { shift }, data, place);
            }),
        }
    }

    /// Whether a button that went down in the page has yet to come up.
    pub fn held(&self) -> bool {
        self.buttons != 0
    }

    pub fn looks(&self) -> CursorStyle {
        self.looks
    }

    /// Give the page in front the keyboard, all but these. With no page in sight it is the window's.
    pub fn focus(&self, ours: Vec<Keystroke>, cx: &App) {
        *self.ours.borrow_mut() = ours;
        let Some(page) = self.front().filter(|p| p.seen) else { return self.unfocus(cx) };
        let controller = page.controller.clone();
        self.give(cx, move |_| _ = unsafe { controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC) });
    }

    /// Take the keyboard back to the window.
    pub fn unfocus(&self, cx: &App) {
        self.give(cx, |window| _ = unsafe { SetFocus(Some(window)) });
    }

    /// Not at once, because the window hears of it before the call is over, and not while the reader is in
    /// another program.
    fn give(&self, cx: &App, to: impl FnOnce(HWND) + 'static) {
        let window = self.window;
        cx.spawn(async move |_| {
            if unsafe { GetForegroundWindow() } == window {
                to(window);
            }
        })
        .detach();
    }
}

/// Say the whole steps of this turn of the wheel and the last ones together. The answer is what is left over.
fn turn(rest: (f32, f32), by: ScrollDelta, say: impl Fn(COREWEBVIEW2_MOUSE_EVENT_KIND, u32)) -> (f32, f32) {
    let (x, y) = notches(by, setting(SPI_GETWHEELSCROLLLINES), setting(SPI_GETWHEELSCROLLCHARS));
    let step = |word, way: f32| {
        let whole = way.trunc().clamp(i16::MIN.into(), i16::MAX.into());
        if whole != 0. {
            say(word, whole as i32 as u32);
        }
        way.fract()
    };
    (step(COREWEBVIEW2_MOUSE_EVENT_KIND_HORIZONTAL_WHEEL, rest.0 + x), step(COREWEBVIEW2_MOUSE_EVENT_KIND_WHEEL, rest.1 + y))
}
