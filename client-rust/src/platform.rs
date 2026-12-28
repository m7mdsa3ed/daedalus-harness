//! What differs between a desktop process and a browser page: storage, the clock, the address bar.

use std::time::Duration;

pub fn now_ms() -> i64 {
    web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub async fn sleep(ms: u64, cx: &gpui_kit::AsyncApp) {
    cx.background_executor().timer(Duration::from_millis(ms)).await;
}

/// The connect link's two parameters. They are read once and stripped, so a token never stays in
/// the address bar or its history.
pub struct ConnectLink {
    pub url: String,
    pub token: String,
}

#[cfg(not(target_family = "wasm"))]
mod imp {
    use super::ConnectLink;
    use std::{collections::BTreeMap, path::PathBuf};
    #[cfg(not(test))]
    use std::sync::Mutex;

    #[cfg(not(test))]
    static STORE: Mutex<Option<BTreeMap<String, String>>> = Mutex::new(None);
    // Tests run side by side, and one is not to open on what another left.
    #[cfg(test)]
    thread_local! {
        static STORE: std::cell::RefCell<BTreeMap<String, String>> = Default::default();
    }

    #[cfg(test)]
    fn with<R>(f: impl FnOnce(&mut BTreeMap<String, String>) -> R) -> R {
        STORE.with_borrow_mut(f)
    }

    fn path() -> Option<PathBuf> {
        // The settings on this machine are somebody's own, so a test keeps its in memory.
        if cfg!(test) {
            return None;
        }
        if let Some(dir) = std::env::var_os("DAEDALUS_CLIENT_DIR") {
            return Some(PathBuf::from(dir).join("storage.json"));
        }
        // Not `daedalus-client`: that folder is the Electron app's own profile.
        dirs::config_dir().map(|d| d.join("daedalus-client-rust").join("storage.json"))
    }

    #[cfg(not(test))]
    fn with<R>(f: impl FnOnce(&mut BTreeMap<String, String>) -> R) -> R {
        let mut guard = STORE.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(|| {
            path()
                .and_then(|p| std::fs::read_to_string(p).ok())
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default()
        });
        f(map)
    }

    pub fn storage_get(key: &str) -> Option<String> {
        with(|m| m.get(key).cloned())
    }

    pub fn storage_set(key: &str, value: Option<&str>) {
        let changed = with(|m| {
            if m.get(key).map(String::as_str) == value {
                return false;
            }
            match value {
                Some(v) => m.insert(key.into(), v.into()),
                None => m.remove(key),
            };
            true
        });
        if changed {
            keep();
        }
    }

    #[cfg(not(target_os = "android"))]
    fn keep() {
        write();
    }

    /// On a thread of its own: a phone's storage can take longer than several frames. It is written at once, and
    /// what is set while that goes on is in the next one. A desktop program may be quit right after, so not there.
    #[cfg(target_os = "android")]
    fn keep() {
        use std::sync::{LazyLock, mpsc::{Sender, channel}};
        static WRITER: LazyLock<Sender<()>> = LazyLock::new(|| {
            let (tell, told) = channel::<()>();
            let run = move || {
                while told.recv().is_ok() {
                    while told.try_recv().is_ok() {}
                    write();
                }
            };
            if let Err(error) = std::thread::Builder::new().name("daedalus-storage".into()).spawn(run) {
                log::error!("no thread to save settings on: {error}");
            }
            tell
        });
        // Nobody took it, so it is done here.
        if WRITER.send(()).is_err() {
            write();
        }
    }

    fn write() {
        let Some(path) = path() else { return };
        let all = with(|m| m.clone());
        let Ok(text) = serde_json::to_string_pretty(&all) else { return };
        if let Err(error) = write_private(&path, &text) {
            log::error!("could not save settings to {}: {error}", path.display());
        }
    }

    /// The file holds bearer tokens, so it is the owner's alone and replaced whole.
    fn write_private(path: &std::path::Path, text: &str) -> std::io::Result<()> {
        use std::io::Write;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&tmp)?.write_all(text.as_bytes())?;
        std::fs::rename(tmp, path)
    }

    pub fn connect_link() -> Option<ConnectLink> {
        let (mut url, mut token) = (None, None);
        let mut args = std::env::args().skip(1);
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--server" => url = args.next(),
                "--token" => token = args.next(),
                _ => {}
            }
        }
        let token = token.or_else(|| std::env::var("DAEDALUS_CLIENT_TOKEN").ok());
        Some(ConnectLink { url: url?.trim_end_matches('/').to_string(), token: token? })
    }

    pub fn default_server_url() -> String {
        "http://localhost:4001".into()
    }

    pub fn initial_path() -> String {
        std::env::args().skip_while(|a| a != "--open").nth(1).unwrap_or_else(|| "/".into())
    }

    pub fn set_path(_path: &str) {}

    pub fn origin() -> Option<String> {
        None
    }

    /// An address of this app that opens on a place. A desktop program has none.
    pub fn link(_path: &str) -> Option<String> {
        None
    }

    pub fn popped() -> bool {
        false
    }

    /// Give the window the whole screen.
    pub fn fill_screen(window: &gpui_kit::Window) {
        window.toggle_fullscreen();
    }

    pub fn open_window(_path: &str) -> bool {
        false
    }

    /// How much of the window's top and foot something else lies over: nothing, in a window of its own.
    #[cfg(not(target_os = "android"))]
    pub fn covered(_: &gpui_kit::Window) -> (f32, f32) {
        (0., 0.)
    }

    /// The phone's bars, and its keyboard at the foot.
    #[cfg(target_os = "android")]
    pub fn covered(window: &gpui_kit::Window) -> (f32, f32) {
        let (whole, seen) = (window.viewport_size(), window.fully_visible_bounds());
        if seen.size.height < gpui_kit::px(80.) {
            return (0., 0.);
        }
        let under = f32::from(whole.height - seen.bottom()).max(0.);
        (f32::from(seen.top()).max(0.), under.max(crate::web::keyboard().unwrap_or(0.)))
    }

    /// Whether `covered` is where the keyboard is, and not only where it is going.
    pub fn follows_keyboard() -> bool {
        cfg!(target_os = "android")
    }

    /// How wide the page is.
    pub fn width(window: &gpui_kit::Window) -> f32 {
        window.viewport_size().width.into()
    }

    /// Whether this is worked with a finger.
    pub fn coarse() -> bool {
        cfg!(target_os = "android")
    }

    pub const IS_WEB: bool = false;
}

#[cfg(target_family = "wasm")]
mod imp {
    use super::ConnectLink;

    fn window() -> Option<web_sys::Window> {
        web_sys::window()
    }

    /// Where this page is served from, which is what a link to it starts with.
    pub fn origin() -> Option<String> {
        window()?.location().origin().ok()
    }

    fn storage() -> Option<web_sys::Storage> {
        window()?.local_storage().ok().flatten()
    }

    pub fn storage_get(key: &str) -> Option<String> {
        storage()?.get_item(key).ok().flatten()
    }

    pub fn storage_set(key: &str, value: Option<&str>) {
        let Some(storage) = storage() else { return };
        let done = match value {
            Some(v) => storage.set_item(key, v),
            None => storage.remove_item(key),
        };
        if done.is_err() {
            log::error!("the browser refused to store {key}");
        }
    }

    pub fn connect_link() -> Option<ConnectLink> {
        let window = window()?;
        let location = window.location();
        let params = web_sys::UrlSearchParams::new_with_str(&location.search().ok()?).ok()?;
        let (url, token) = (params.get("server"), params.get("token"));
        if url.is_none() && token.is_none() {
            return None;
        }
        params.delete("server");
        params.delete("token");
        let rest = String::from(params.to_string());
        let path = location.pathname().unwrap_or_else(|_| "/".into());
        let next = if rest.is_empty() { path } else { format!("{path}?{rest}") };
        if let Ok(history) = window.history() {
            let _ = history.replace_state_with_url(&wasm_bindgen::JsValue::NULL, "", Some(&next));
        }
        Some(ConnectLink { url: url?.trim_end_matches('/').to_string(), token: token? })
    }

    pub fn default_server_url() -> String {
        let host = window().and_then(|w| w.location().hostname().ok()).unwrap_or_else(|| "localhost".into());
        format!("http://{host}:4001")
    }

    /// The path in the address bar with what stands after its `?`.
    fn address() -> Option<String> {
        let location = window()?.location();
        Some(location.pathname().ok()? + &location.search().unwrap_or_default())
    }

    pub fn initial_path() -> String {
        address().unwrap_or_else(|| "/".into())
    }

    pub fn set_path(path: &str) {
        let Some(window) = window() else { return };
        if address().as_deref() == Some(path) {
            return;
        }
        if let Ok(history) = window.history() {
            let path = if popped() { format!("{path}?popout=1") } else { path.into() };
            // What `web::backs` keeps with an entry stays with it.
            let state = history.state().unwrap_or(wasm_bindgen::JsValue::NULL);
            let _ = history.replace_state_with_url(&state, "", Some(&path));
        }
    }

    /// Whether this window was opened to hold one tab of another. Its tabs are its own.
    pub fn popped() -> bool {
        static POPPED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *POPPED.get_or_init(|| window().and_then(|w| w.location().search().ok()).is_some_and(|q| q.contains("popout=1")))
    }

    /// How much of the page's top and foot something else lies over: a notch, the bar a phone is put
    /// away with, and the keyboard. The canvas keeps its height while a keyboard is up, so this is
    /// the only thing that says one is.
    pub fn covered(window: &gpui_kit::Window) -> (f32, f32) {
        let (whole, seen) = (window.viewport_size(), window.fully_visible_bounds());
        if seen.size.height < gpui_kit::px(80.) {
            return (0., 0.);
        }
        (f32::from(seen.top()).max(0.), f32::from(whole.height - seen.bottom()).max(0.))
    }

    /// Whether `covered` is where the keyboard is, and not only where it is going. A browser only says the latter.
    pub fn follows_keyboard() -> bool {
        false
    }

    /// How wide the page is. The canvas has no size of its own until it has been drawn once.
    pub fn width(drawn: &gpui_kit::Window) -> f32 {
        window().and_then(|w| w.inner_width().ok()?.as_f64()).map_or_else(|| drawn.viewport_size().width.into(), |w| w as f32)
    }

    /// Give the page the whole screen: all of it, since the box that is typed into is beside the
    /// picture and not in it. The browser may refuse.
    pub fn fill_screen(_: &gpui_kit::Window) {
        if let Some(root) = window().and_then(|w| w.document()).and_then(|d| d.document_element())
            && let Err(why) = root.request_fullscreen()
        {
            log::warn!("no full screen: {why:?}");
        }
    }

    /// Open a place in a window of its own. The browser may refuse.
    pub fn open_window(path: &str) -> bool {
        window().and_then(|w| w.open_with_url_and_target_and_features(&format!("{path}?popout=1"), "_blank", "popup,width=1100,height=820").ok().flatten()).is_some()
    }

    pub fn link(path: &str) -> Option<String> {
        Some(format!("{}{path}", window()?.location().origin().ok()?))
    }

    pub fn coarse() -> bool {
        crate::web::finger()
    }

    pub const IS_WEB: bool = true;
}

pub use imp::*;

pub fn load_json<T: serde::de::DeserializeOwned>(key: &str) -> Option<T> {
    serde_json::from_str(&storage_get(key)?).ok()
}

pub fn save_json<T: serde::Serialize>(key: &str, value: &T) {
    if let Ok(text) = serde_json::to_string(value) {
        storage_set(key, Some(&text));
    }
}

/// What is left of the window over a phone's keyboard.
pub fn room(window: &gpui_kit::Window) -> gpui_kit::Size<gpui_kit::Pixels> {
    let whole = window.viewport_size();
    gpui_kit::size(whole.width, whole.height - gpui_kit::px(covered(window).1))
}
