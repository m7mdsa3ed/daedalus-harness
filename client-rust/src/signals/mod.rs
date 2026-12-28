//! Signals: durable flows that start threads. The list and its tabs, one signal with the builder in
//! it, its settings, and one run. The path says which of them is drawn.

mod ask;
mod create;
mod dialogs;
mod home;
pub mod kit;
pub mod notice;
pub mod rows;
mod run;
mod settings;
mod steps;
mod trace;
mod visits;
mod words;

use crate::{
    i,
    route::Route,
    store::{Store, Tone, store},
    theme::colors,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};

pub const STALE: &[&str] = &["/api/signals", "/api/notifications"];

#[derive(Clone, Debug, PartialEq)]
enum Place {
    /// The lists, and which of them.
    Home(usize),
    /// One signal in its builder, and what the page was opened with: a run to trace, or something to ask.
    Signal { id: String, asked: String },
    Settings(String),
    Run(String, String),
}

fn decoded(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut n = 0;
    while n < bytes.len() {
        let hex = (bytes[n] == b'%').then(|| s.get(n + 1..n + 3).and_then(|h| u8::from_str_radix(h, 16).ok())).flatten();
        out.push(hex.unwrap_or(if bytes[n] == b'+' { b' ' } else { bytes[n] }));
        n += if hex.is_some() { 3 } else { 1 };
    }
    String::from_utf8_lossy(&out).into_owned()
}

impl Place {
    fn parse(place: Option<&str>) -> Self {
        let (path, query) = place.unwrap_or_default().split_once('?').unwrap_or((place.unwrap_or_default(), ""));
        let asked = |key: &str| query.split('&').filter_map(|p| p.split_once('=')).find(|(k, _)| *k == key).map(|(_, v)| decoded(v)).filter(|v| !v.is_empty());
        match path.split('/').filter(|p| !p.is_empty()).collect::<Vec<_>>().as_slice() {
            [] => Self::Home(asked("tab").and_then(|t| home::TABS.iter().position(|(id, _)| *id == t)).unwrap_or(0)),
            [id, "runs", run, ..] => Self::Run(decoded(id), decoded(run)),
            [id, "settings", ..] => Self::Settings(decoded(id)),
            [id, ..] => Self::Signal { id: decoded(id), asked: query.into() },
        }
    }
}

fn enc(s: &str) -> String {
    crate::net::encode(s)
}
pub fn home(tab: &str) -> Route {
    Route::Signals((tab != "signals").then(|| format!("?tab={tab}")))
}
pub fn signal(id: &str) -> Route {
    Route::Signals(Some(enc(id)))
}
fn settings_of(id: &str) -> Route {
    Route::Signals(Some(format!("{}/settings", enc(id))))
}
fn run_of(id: &str, run: &str) -> Route {
    Route::Signals(Some(format!("{}/runs/{}", enc(id), enc(run))))
}

/// Where a notice leads: an ask to the asks, and any other to what it says.
pub fn notice_route(n: &Value) -> Route {
    let r = &n["ref"];
    match (r["askId"].as_str(), n["id"].as_str()) {
        (Some(_), _) => home("asks"),
        (_, Some(id)) => Route::Notice(id.into()),
        _ => home("inbox"),
    }
}

/// Whether a path leads to the builder.
pub fn builds(place: Option<&str>) -> bool {
    matches!(Place::parse(place), Place::Signal { .. })
}

/// A tab's two lines.
pub fn label(place: Option<&str>, store: &Store) -> (String, String) {
    let name = |id: &str| store.peek("/api/signals").and_then(|q| q.value.as_ref()?["signals"].as_array()?.iter().find(|s| s["id"] == *id)?["name"].as_str().map(str::to_string));
    let two = |a: &str, b: String| (a.to_string(), b);
    match Place::parse(place) {
        Place::Home(_) => two("Signals", "Workspace".into()),
        Place::Signal { id, .. } => (name(&id).unwrap_or("Signal".into()), "Signals".into()),
        Place::Settings(id) => two("Settings", name(&id).unwrap_or("Signals".into())),
        Place::Run(id, _) => two("Run", name(&id).unwrap_or("Signals".into())),
    }
}

/// A write that says how it went, and has every list here read again.
fn act(method: &'static str, path: String, body: Option<Value>, done: impl Into<Option<String>>, failure: &'static str, cx: &mut App) {
    let done = done.into();
    let call = store(cx).update(cx, |s, cx| s.call(method, &path, body, cx));
    cx.spawn(async move |cx| {
        let result = call.await;
        cx.update(|cx| {
            store(cx).update(cx, |s, cx| {
                match (&result, done) {
                    (Err(error), _) => s.failed(failure, error, cx),
                    (Ok(_), Some(done)) => s.toast(Tone::Success, &done, "", cx),
                    _ => {}
                }
                s.invalidate(STALE, cx);
            })
        });
    })
    .detach();
}

fn read_notice(id: Option<&str>, cx: &mut App) {
    let body = id.map_or(json!({"source": "signal"}), |id| json!({"ids": [id]}));
    act("POST", "/api/notifications/read".into(), Some(body), None, "Couldn't mark that read", cx);
}

pub struct Signals {
    place: Option<String>,
    view: Option<AnyView>,
}

impl Signals {
    pub fn new(place: Option<String>, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { place, view: None }
    }

    pub fn show(&mut self, place: Option<String>, cx: &mut Context<Self>) {
        self.place = place;
        self.view = None;
        cx.notify();
    }
}

impl Render for Signals {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let page = div().size_full().text_color(c.foreground);
        if !store(cx).read(cx).has("signals") {
            // What a server can do is not known until it has answered.
            let known = !store(cx).read(cx).features.is_empty();
            return page.when(known, |d| d.p(px(24.)).child(kit::nothing(Some(i!("radio-tower")), "This server has no Signals yet. Update it to use them.", None, &c)));
        }
        // A tab is named after the signal it shows, so the names are read whatever is on show.
        crate::pages::fetch("/api/signals", cx);
        let view = match &self.view {
            Some(view) => view.clone(),
            None => {
                let view: AnyView = match Place::parse(self.place.as_deref()) {
                    Place::Home(tab) => cx.new(|cx| home::Home::new(tab, window, cx)).into(),
                    Place::Signal { id, asked } => crate::builder::builder(if asked.is_empty() { id } else { format!("{id}?{asked}") }, window, cx),
                    Place::Settings(id) => cx.new(|cx| settings::Settings::new(id, cx)).into(),
                    Place::Run(id, run) => cx.new(|cx| run::Run::new(id, run, cx)).into(),
                };
                self.view = Some(view.clone());
                view
            }
        };
        page.child(view)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_path_names_its_page() {
        assert_eq!(Place::parse(None), Place::Home(0));
        assert_eq!(Place::parse(Some("?tab=asks")), Place::Home(3));
        assert_eq!(Place::parse(Some("?tab=nope")), Place::Home(0));
        assert_eq!(Place::parse(Some("sg1/settings")), Place::Settings("sg1".into()));
        assert_eq!(Place::parse(Some("sg1/runs/wfi_a%2Fb")), Place::Run("sg1".into(), "wfi_a/b".into()));
        assert_eq!(Place::parse(Some("sg1?run=r1")), Place::Signal { id: "sg1".into(), asked: "run=r1".into() });
    }

    #[test]
    fn a_notice_leads_to_what_it_is_about() {
        assert_eq!(notice_route(&json!({"id": "n", "ref": {"signalId": "s", "runId": "r"}})).path(), "/notifications/n");
        assert_eq!(notice_route(&json!({"id": "n", "ref": {"signalId": "s", "runId": "r", "askId": "a"}})).path(), "/signals?tab=asks");
        assert_eq!(notice_route(&json!({"ref": {}})).path(), "/signals?tab=inbox");
    }
}
