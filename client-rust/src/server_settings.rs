//! The settings that are the server's and are not lists of rows: which model answers a side job,
//! backups, and what is running.

use crate::theme::px;
use crate::{
    disk, i,
    pages::{fetch, picker},
    prefs::{self, Gesture, Sensitivity},
    settings::{segments, toggle},
    store::{Tone, store},
    theme::{Colors, MONO, colors},
    ui::{self, Look, button, col, time},
    voice,
};
use crate::ui::Switch;
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

// ---- AI helpers ----

#[derive(Default)]
pub struct Helpers {
    /// The motion was just made.
    felt: bool,
    /// The browser would not let us read how the phone moves.
    refused: bool,
}

impl Helpers {
    pub fn new(cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        cx.observe_global::<prefs::Held>(|_, cx| cx.notify()).detach();
        cx.observe_global::<crate::gesture::Felt>(|this, cx| {
            this.felt = true;
            cx.notify();
            cx.spawn(async move |this, cx| {
                crate::platform::sleep(1_500, cx).await;
                let _ = this.update(cx, |this, cx| {
                    this.felt = false;
                    cx.notify();
                });
            })
            .detach();
        })
        .detach();
        Self::default()
    }

    /// How this device asks for the assistant. The model is every device's, and this is not.
    fn asking(&self, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        const MOTIONS: [Gesture; 3] = [Gesture::Off, Gesture::Shake, Gesture::Twist];
        let p = prefs::get(cx);
        let (gesture, how, floats, pauses) = (p.assistant_gesture, p.assistant_sensitivity, p.assistant_button, p.assistant_pauses);
        let this = cx.entity().downgrade();
        let choose = ui::segmented("assistant-gesture", ["Off", "Shake", "Twist"], MOTIONS.iter().position(|g| *g == gesture).unwrap_or(0), move |n, _, cx| {
            let this = this.clone();
            // An iPhone asks once, and only inside a tap: this is the one.
            let leave = (MOTIONS[n] != Gesture::Off).then(voice::motion_ask);
            cx.spawn(async move |cx| {
                let given = match leave {
                    Some(leave) => leave.await,
                    None => true,
                };
                cx.update(|cx| {
                    if given {
                        prefs::update(cx, |p| p.assistant_gesture = MOTIONS[n]);
                    }
                    let _ = this.update(cx, |this, cx| {
                        this.refused = !given;
                        cx.notify();
                    });
                });
            })
            .detach();
        });
        let about = if !voice::motion_can() {
            "This device reports no motion sensors."
        } else if self.refused {
            "Motion access was refused. Allow it for this site in the browser's settings, then pick again."
        } else {
            match gesture {
                Gesture::Off => "Only while the app is on screen, never in a pocket.",
                Gesture::Shake => "Shake the phone three times. It listens, and sends when you pause.",
                Gesture::Twist => "Flick the phone around its long side and back. It listens, and sends when you pause.",
            }
        };
        let mut rows = vec![ui::setting("Open with a motion", about, c, choose)];
        if gesture != Gesture::Off {
            rows.push(ui::setting(
                "Sensitivity",
                if self.felt { "Detected." } else { "Make the motion now to try it here." },
                c,
                segments("assistant-sensitivity", how, &[("Gentle", Sensitivity::Gentle), ("Normal", Sensitivity::Normal), ("Firm", Sensitivity::Firm)], c, |p, v| p.assistant_sensitivity = v),
            ));
        }
        rows.push(ui::setting("Floating mic button", "On a phone, over the page, for when the top is out of reach.", c, toggle("assistant-button", floats, |p, on| p.assistant_button = on)));
        rows.push(ui::setting("Send when I stop talking", "Holding the shortcut sends when you let go instead.", c, toggle("assistant-pauses", pauses, |p, on| p.assistant_pauses = on)));
        ui::block("Talking to the assistant", "How this device opens it and listens.", c, ui::rows(c, rows)).into_any_element()
    }

    fn lane(&self, path: &'static str, title: &'static str, detail: &'static str, none: &'static str, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let answer = fetch(path, cx);
        let now = answer.as_ref().map(|a| a["default"].clone()).unwrap_or_default();
        let fallback = answer.as_ref().is_none_or(|a| a["source"] != "explicit");
        let candidates: Vec<Value> = answer.as_ref().and_then(|a| a["candidates"].as_array().cloned()).unwrap_or_default();
        let control = if candidates.is_empty() {
            div().text_size(px(13.)).text_color(c.muted_fg).child(if answer.is_none() { "" } else { none }).into_any_element()
        } else {
            let face = if now.is_null() { "Choose".to_string() } else { format!("{} \u{b7} {}", text(&now["label"]), text(&now["profileName"])) };
            let mut choices: Vec<(SharedString, Value, bool)> = vec![("Pick for me".into(), Value::Null, fallback)];
            choices.extend(candidates.iter().map(|m| (format!("{} \u{b7} {}", text(&m["label"]), text(&m["profileName"])).into(), json!({"profileId": m["profileId"], "model": m["model"]}), !fallback && m["profileId"] == now["profileId"] && m["model"] == now["model"])));
            picker(path, face, None, choices, cx, move |_, v, _, cx| {
                let (method, body) = if v.is_null() { ("DELETE", None) } else { ("PUT", Some(v.clone())) };
                store(cx).update(cx, |s, cx| s.write(method, path, body, &["/api/fim", "/api/decision", "/api/transcription", "/api/assistant-model"], "Couldn't change that model", cx));
            })
        };
        ui::setting(title, detail, c, control).into_any_element()
    }
}

impl Render for Helpers {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let routing = fetch("/api/decision/routing", cx);
        let combine = routing.as_ref().is_none_or(|r| r["combine"] != false);
        let body = routing.map(|r| (*r).clone()).unwrap_or(json!({"questions": {}}));
        col()
            .gap(px(32.))
            .child(ui::block("Models for side jobs", "Each does one small thing around a thread, never a turn of it.", &c, ui::rows(&c, vec![
                self.lane("/api/assistant-model", "Assistant", "Answers in the assistant and drives the app for you.", "Add a profile with a model first", &c, cx),
                self.lane("/api/fim", "Completion", "Finishes your sentence in the composer.", "No profile has a completion model", &c, cx),
                self.lane("/api/transcription", "Voice notes", "Turns a recording into words.", "No profile has a transcription model", &c, cx),
                self.lane("/api/decision", "Decisions", "Picks a persona, a model and a project for a first message.", "No profile has a decision model", &c, cx),
            ])))
            .when(voice::can(), |d| d.child(self.asking(&c, cx)))
            .child(ui::block("First message", "How a new thread's persona, model and project are picked.", &c, ui::rows(&c, vec![
                ui::setting("Ask everything at once", "One request for every question that shares a model, instead of one each.", &c, Switch::new("combine").checked(combine).on_click(move |on, _, cx| {
                    let mut next = body.clone();
                    next["combine"] = json!(on);
                    store(cx).update(cx, |s, cx| s.write("PUT", "/api/decision/routing", Some(next), &["/api/decision"], "Couldn't change that", cx))
                })).into_any_element(),
            ])))
    }
}

// ---- backup ----

pub struct Backup {
    secrets: bool,
    journals: bool,
    replace: bool,
    busy: Option<&'static str>,
}

impl Backup {
    pub fn new(_: &mut Context<Self>) -> Self {
        Self { secrets: false, journals: true, replace: false, busy: None }
    }

    fn export(&mut self, cx: &mut Context<Self>) {
        self.busy = Some("export");
        let path = format!("/api/backup?secrets={}&journals={}", self.secrets as u8, self.journals as u8);
        let call = store(cx).update(cx, |s, cx| s.call("GET", &path, None, cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let saved = match result {
                Ok(bundle) => {
                    let name = format!("daedalus-backup-{}.json", time::file_stamp());
                    cx.update(|cx| disk::save(&name, bundle.to_string().into_bytes(), cx)).await
                }
                Err(error) => Err(error.to_string()),
            };
            let _ = this.update(cx, |this, cx| {
                this.busy = None;
                if let Err(error) = saved {
                    store(cx).update(cx, |s, cx| s.toast(Tone::Error, "Couldn't export", &error, cx));
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn import(&mut self, cx: &mut Context<Self>) {
        self.busy = Some("import");
        let mode = if self.replace { "replace" } else { "merge" };
        let picked = disk::pick(false, cx);
        let shared = store(cx);
        cx.spawn(async move |this, cx| {
            let answer = match picked.await.into_iter().next().map(|f| serde_json::from_slice::<Value>(&f.bytes)) {
                None => None,
                Some(Err(_)) => Some(Err("That file is not a backup.".to_string())),
                Some(Ok(bundle)) => {
                    let call = cx.update(|cx| shared.update(cx, |s, cx| s.call("POST", &format!("/api/backup/import?mode={mode}"), Some(bundle), cx)));
                    Some(call.await.map_err(|e| e.to_string()))
                }
            };
            let _ = this.update(cx, |this, cx| {
                this.busy = None;
                store(cx).update(cx, |s, cx| match &answer {
                    None => {}
                    Some(Ok(_)) => {
                        s.toast(Tone::Success, "Backup imported", "Everything on screen is read again.", cx);
                        s.refresh_sessions(cx);
                        s.load_catalog(cx);
                        s.invalidate(&["/api/"], cx);
                    }
                    Some(Err(error)) => s.toast(Tone::Error, "Couldn't import", error, cx),
                });
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

impl Render for Backup {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let flip = |id: &'static str, on: bool, set: fn(&mut Self, bool)| {
            Switch::new(id).checked(on).on_click(cx.listener(move |this, on: &bool, _, cx| {
                set(this, *on);
                cx.notify();
            }))
        };
        let this = cx.entity().downgrade();
        let replace = self.replace;
        col()
            .gap(px(32.))
            .child(ui::block("Export", "Everything on this server, in one file.", &c, ui::rows(&c, vec![
                ui::setting("Keys and tokens", "Leave these out of a file you mean to share.", &c, flip("secrets", self.secrets, |t, on| t.secrets = on)).into_any_element(),
                ui::setting("Conversations", "Without them, threads still come back through their agent's own store.", &c, flip("journals", self.journals, |t, on| t.journals = on)).into_any_element(),
                ui::setting("One file with everything on this server", "Its own token, host and port are not in it.", &c, button("export", "Export").look(Look::Primary).glyph(i!("download")).busy(self.busy == Some("export")).on_click(cx.listener(|this, _, _, cx| this.export(cx)))).into_any_element(),
            ])))
            .child(ui::block("Import", "Bring back a file made here or on another server.", &c, ui::rows(&c, vec![
                ui::setting("How it comes in", if replace { "Everything here is removed first." } else { "What the file does not name stays as it is." }, &c, ui::segmented("mode", ["Merge", "Replace"], replace as usize, move |n, _, cx| {
                    let _ = this.update(cx, |this, cx| {
                        this.replace = n == 1;
                        cx.notify();
                    });
                })).into_any_element(),
                ui::setting("From a file", "Made by an export, on this server or another.", &c, button("import", "Choose a file").look(if replace { Look::Danger } else { Look::Outline }).glyph(i!("upload")).busy(self.busy == Some("import")).on_click(cx.listener(|this, _, window, cx| {
                    if !this.replace {
                        return this.import(cx);
                    }
                    let own = cx.entity().downgrade();
                    crate::sidebar::confirm("Replace everything?", "Every project, profile and thread on this server is removed before the file is read. This cannot be undone.", "Replace", window, cx, move |_, cx| {
                        let _ = own.update(cx, |this, cx| this.import(cx));
                    })
                }))).into_any_element(),
            ])))
    }
}

// ---- about ----

pub fn about(c: &Colors, cx: &App) -> AnyElement {
    let meta = fetch("/api/meta", cx);
    let version = meta.as_ref().map(|m| text(&m["version"])).unwrap_or_default();
    let notes: Vec<Value> = meta.as_ref().and_then(|m| m["changelog"].as_array().cloned()).unwrap_or_default();
    let commit = meta.as_ref().and_then(|m| m["commit"].as_str().map(str::to_string));
    col()
        .gap(px(32.))
        .child(ui::block("Versions", "The two are updated apart, so they can differ.", c, ui::rows(c, vec![
            ui::setting("Server", commit.unwrap_or("The harness this client is connected to.".into()), c, ui::chip(version, c)).into_any_element(),
            ui::setting("This client", crate::update::says(cx).unwrap_or(if crate::platform::IS_WEB { "In a browser" } else { "On the desktop" }.into()), c, ui::row().gap(px(8.)).child(ui::chip(env!("CARGO_PKG_VERSION"), c)).children(crate::update::control(cx))).into_any_element(),
        ])))
        .children((!notes.is_empty()).then(|| {
            ui::block("What changed", "The newest releases of the server.", c, col().gap(px(12.)).children(notes.iter().take(6).enumerate().map(|(n, release)| {
                let head = [text(&release["version"]), text(&release["date"])].into_iter().filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
                // A release's notes are long; the newest says enough on its own.
                let body: String = text(&release["markdown"]).chars().take(if n == 0 { 6_000 } else { 1_500 }).collect();
                col().gap(px(8.)).px(px(16.)).py(px(14.)).rounded(px(12.)).bg(c.well).child(div().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(head)).child(crate::transcript::prose(("release", n), body, false, cx).text_size(px(13.5)).line_height(px(21.)))
            })))
        }))
        .into_any_element()
}

// ---- notifications ----

pub fn notifications(c: &Colors, cx: &App) -> AnyElement {
    let p = prefs::get(cx);
    let on = p.notify;
    const TEST: (&str, &str) = ("Turn finished: a test", "This is what one looks like.");
    let phone = crate::push::says(cx).filter(|_| on).map(|(says, change)| ui::setting("On this phone", says, c, ui::row().children(change)).into_any_element());
    col()
        .gap(px(32.))
        .child(ui::block("Delivery", "Whether this device may reach you at all.", c, ui::rows(c, [
            Some(ui::setting("Notify me on this device", "Only about threads you are not looking at.", c, toggle("notify", on, |p, on| p.notify = on)).into_any_element()),
            phone,
            Some(ui::setting("Try it", "Shows one now, as if it had happened on another thread.", c, button("test", "Send a test").look(Look::Outline).on_click(|_, window, cx| {
                if !crate::push::try_out(TEST.0, TEST.1) {
                    crate::shell::notify(TEST.0, TEST.1, None, window, cx);
                }
            })).into_any_element()),
        ].into_iter().flatten().collect())))
        .child(ui::block("Tell me when", "Only what happens on threads you are not looking at.", c, ui::rows(c, vec![
            ui::setting("A turn finishes", "", c, toggle("done", p.notify_done, |p, on| p.notify_done = on)).into_any_element(),
            ui::setting("A turn fails", "", c, toggle("failed", p.notify_failed, |p, on| p.notify_failed = on)).into_any_element(),
            ui::setting("An agent needs an answer", "A permission, or a question.", c, toggle("needs", p.notify_needs, |p, on| p.notify_needs = on)).into_any_element(),
        ])).when(!on, |d| d.opacity(0.55)))
        .into_any_element()
}
