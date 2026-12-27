//! Notifications of the Android app, which come whether it is open or not. A server sends them through its own Firebase
//! project, and this gives each server this phone's address there. Showing one is Java's (`Notices.java`), and so is
//! leaving out the kinds the reader does not want, since by then there may be no app.

#[cfg(any(target_family = "wasm", target_os = "android"))]
mod imp {
    use crate::{
        dock,
        net::{self, Server},
        platform::{load_json, now_ms, save_json, storage_get, storage_set},
        prefs,
        route::Route,
        store::{Tone, store},
        toast,
        ui::{self, Look, button},
        web,
    };
    use futures::StreamExt;
    use gpui_kit::*;
    use serde_json::json;
    use std::collections::HashMap;

    const OFFERED: &str = "daedalus.noticesOffered";
    /// A server drops an address that Firebase calls dead, and never says so.
    const AGAIN: i64 = 7 * 24 * 60 * 60 * 1_000;

    /// How it stands with one server.
    enum Reach {
        Ready,
        /// It has no Firebase project for this app.
        Unset,
        Failed(String),
    }

    #[derive(Default)]
    struct Phone {
        /// What Android last said.
        allowed: String,
        reach: HashMap<String, Reach>,
        /// Letting go of these ends what they were doing.
        tasks: Vec<Task<()>>,
    }
    impl Global for Phone {}

    /// The address a server was given, and when. Written down before it is sent, so it can always be taken back.
    #[derive(serde::Serialize, serde::Deserialize)]
    struct Given {
        token: String,
        at: i64,
        /// Whether the server was told that this app draws the live card.
        #[serde(default)]
        live: bool,
    }

    fn key(server: &Server) -> String {
        format!("push.token:{}", server.id)
    }

    pub fn init(window: &mut Window, cx: &mut App) {
        let Some(allowed) = web::phone_notices() else { return };
        cx.set_global(Phone { allowed, ..Default::default() });
        let mut news = web::phone_news();
        window
            .spawn(cx, async move |cx| {
                while cx.update(heard).is_ok() && news.next().await.is_some() {}
            })
            .detach();
        sync(cx);
    }

    /// The app has been put away or is back, a notification was tapped, or Android has another answer.
    fn heard(window: &mut Window, cx: &mut App) {
        let hidden = web::page_hidden();
        store(cx).update(cx, |s, cx| s.out_of_sight(hidden, cx));
        if let Some(path) = web::phone_opened() {
            open(Route::parse(&path), window, cx);
        }
        let Some(allowed) = web::phone_notices() else { return };
        if cx.global::<Phone>().allowed != allowed {
            cx.global_mut::<Phone>().allowed = allowed;
            sync(cx);
        }
    }

    /// Nobody can see this page, and it has no way to be heard: the servers have to do it.
    pub fn hidden() -> bool {
        web::page_hidden() && web::phone_notices().is_some()
    }

    /// Bring the wrapper and every server up to what the reader wants.
    pub fn sync(cx: &mut App) {
        if !cx.has_global::<Phone>() {
            return;
        }
        let p = prefs::get(cx);
        let on = p.notify;
        let kinds = [("done", p.notify_done), ("failed", p.notify_failed), ("needs", p.notify_needs), ("other", true)];
        web::phone_want_notices(&kinds.iter().filter(|(_, wanted)| on && *wanted).map(|(kind, _)| *kind).collect::<Vec<_>>().join(" "));
        let servers = store(cx).read(cx).servers.clone();
        let tasks = servers
            .into_iter()
            .map(|server| {
                cx.spawn(async move |cx| {
                    if !on {
                        return take_back(&server).await;
                    }
                    let reach = give(&server).await.unwrap_or_else(|why| {
                        log::warn!("notifications from {}: {why}", server.name);
                        Reach::Failed(why)
                    });
                    cx.update(|cx| {
                        if matches!(reach, Reach::Ready) {
                            offer(cx);
                        }
                        cx.global_mut::<Phone>().reach.insert(server.id, reach);
                        cx.refresh_windows();
                    });
                })
            })
            .collect();
        cx.global_mut::<Phone>().tasks = tasks;
    }

    async fn give(server: &Server) -> Result<Reach, String> {
        let config = net::api(server, "GET", "/api/push/config", None).await.map_err(|e| e.to_string())?;
        if !config["android"].is_object() {
            return Ok(Reach::Unset);
        }
        let token = web::push_token(config["android"].to_string()).await?;
        // A server from before the card would drop the key, and be asked again only in a week.
        let live = config["liveCard"] == true && web::phone_live();
        let held: Option<Given> = load_json(&key(server));
        match held {
            Some(held) if held.token == token && held.live == live && now_ms() - held.at < AGAIN => return Ok(Reach::Ready),
            // The one it had is no longer this phone's.
            Some(held) if held.token != token => take_back(server).await,
            _ => {}
        }
        save_json(&key(server), &Given { token: token.clone(), at: 0, live });
        net::api(server, "POST", "/api/push/register", Some(json!({"token": token, "live": live}))).await.map_err(|e| e.to_string())?;
        save_json(&key(server), &Given { token, at: now_ms(), live });
        Ok(Reach::Ready)
    }

    /// One that cannot be reached now is asked again the next time, and until then the wrapper shows nothing.
    async fn take_back(server: &Server) {
        let Some(Given { token, .. }) = load_json(&key(server)) else { return };
        match net::api(server, "DELETE", "/api/push/register", Some(json!({"token": token}))).await {
            Ok(_) => storage_set(&key(server), None),
            Err(why) => log::warn!("notifications from {} are still on there: {why}", server.name),
        }
    }

    /// The reader is done with this server.
    pub fn forget(server: Server, cx: &mut App) {
        if !cx.has_global::<Phone>() {
            return;
        }
        cx.global_mut::<Phone>().reach.remove(&server.id);
        cx.spawn(async move |_| {
            take_back(&server).await;
            storage_set(&key(&server), None);
        })
        .detach();
    }

    /// Said once, and only when a server could make use of the answer. After that it is in Settings.
    fn offer(cx: &mut App) {
        if cx.global::<Phone>().allowed != "ask" || storage_get(OFFERED).is_some() {
            return;
        }
        storage_set(OFFERED, Some("1"));
        toast::hold(Tone::Info, "Get notifications on this phone?", "When a turn ends or an agent needs an answer, also while the app is closed.", "Turn on", |_, _| web::phone_ask_notices(), cx);
    }

    /// A notification does not say which server sent it, so with several of them they are asked who has the thread.
    fn open(route: Route, window: &mut Window, cx: &mut App) {
        if matches!(route, Route::Missing(_)) {
            return;
        }
        let shared = store(cx);
        let held = shared.read(cx);
        let front = held.server().map(|s| s.id.clone());
        let mut servers = held.servers.clone();
        let thread = match &route {
            Route::Thread(id) if servers.len() > 1 && held.session(id).is_none() => id.clone(),
            _ => return dock::navigate(route, false, window, cx),
        };
        servers.sort_by_key(|s| Some(&s.id) != front.as_ref());
        window
            .spawn(cx, async move |cx| {
                let mut found = None;
                for server in servers {
                    // The smallest answer there is about one thread.
                    if net::api(&server, "GET", &format!("/api/sessions/{thread}/stderr"), None).await.is_ok() {
                        found = Some(server.id);
                        break;
                    }
                }
                let _ = cx.update(|window, cx| {
                    if let Some(id) = found.filter(|id| Some(id) != front.as_ref()) {
                        store(cx).update(cx, |s, cx| s.switch_server(&id, cx));
                    }
                    dock::navigate(route, false, window, cx);
                });
            })
            .detach();
    }

    /// Shows one the way they come. Answers whether it could.
    pub fn try_out(title: &str, body: &str) -> bool {
        let on = web::phone_notices().as_deref() == Some("on");
        if on {
            web::phone_try_notice(title, body);
        }
        on
    }

    /// How it stands, and what the reader can do about it. Nothing outside the Android app.
    pub fn says(cx: &App) -> Option<(String, Option<ui::Button>)> {
        let phone = cx.try_global::<Phone>()?;
        let change = |label: &'static str| Some(button("notices", label).look(Look::Outline).on_click(|_, _, _| web::phone_ask_notices()));
        let server = store(cx).read(cx).server().map(|s| s.id.clone())?;
        Some(match (phone.allowed.as_str(), phone.reach.get(&server)) {
            (_, Some(Reach::Unset)) => ("This server has no Firebase app for Android, so nothing comes while the app is closed.".into(), None),
            ("ask", _) => ("Android has to be asked first.".into(), change("Turn on")),
            ("off", _) => ("Android has them turned off for this app.".into(), change("Open settings")),
            (_, Some(Reach::Failed(why))) => (format!("Couldn't set them up. {why}"), Some(button("notices", "Try again").look(Look::Outline).on_click(|_, _, cx| sync(cx)))),
            (_, Some(Reach::Ready)) => ("They come while the app is closed too.".into(), None),
            _ => ("Setting them up with the server.".into(), None),
        })
    }
}

/// Elsewhere the app only speaks for itself, while it is open (`shell::notify`).
#[cfg(not(any(target_family = "wasm", target_os = "android")))]
mod imp {
    use crate::{net::Server, ui};
    use gpui_kit::{App, Window};

    pub fn init(_: &mut Window, _: &mut App) {}

    pub fn hidden() -> bool {
        false
    }

    pub fn sync(_: &mut App) {}

    pub fn forget(_: Server, _: &mut App) {}

    pub fn try_out(_: &str, _: &str) -> bool {
        false
    }

    pub fn says(_: &App) -> Option<(String, Option<ui::Button>)> {
        None
    }
}

pub use imp::*;
