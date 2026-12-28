//! The settings that are the server's and are not lists of rows: which model answers a side job,
//! backups, and what is running.

use crate::theme::px;
use crate::{
    coming,
    config::Job,
    disk, i,
    pages::{failed, fetch, picker},
    prefs::{self, Gesture, Sensitivity},
    settings::{segments, toggle},
    store::{News, Tone, store},
    theme::{Colors, MONO, colors},
    ui::{self, Look, button, col, time},
    voice,
};
use crate::ui::Switch;
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::rc::Rc;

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
        rows.push(ui::setting("Send when I stop talking", "Holding the shortcut sends when you let go instead. The live assistant hears by itself when you have finished.", c, toggle("assistant-pauses", pauses, |p, on| p.assistant_pauses = on)));
        ui::block("Talking to the assistant", "How this device opens it and listens.", c, ui::rows(c, rows)).into_any_element()
    }

    /// One job, and the model it is given. `path` is where the server keeps the pick.
    fn lane(&self, path: &'static str, title: &'static str, detail: &'static str, none: &'static str, c: &Colors, cx: &App) -> AnyElement {
        let Some(answer) = fetch(path, cx) else { return unread(path, title, detail, c, cx) };
        let candidates = listed(&answer);
        let Some(first) = candidates.first() else { return ui::setting(title, detail, c, quiet(none, c)) };
        // The live assistant is billed by the minute, so nothing is taken for it that nobody picked.
        let rest = if path == LIVE { ("Off", "It records you and answers in text".to_string()) } else { ("Automatic", format!("The first that can do it: {}", named(first))) };
        let job = Job {
            title,
            now: if answer["default"].is_object() { answer["default"].clone() } else { json!({"label": rest.0}) },
            own: answer["source"] == "explicit",
            rest,
            candidates,
            set: Rc::new(move |pair, cx| {
                let method = if pair.is_some() { "PUT" } else { "DELETE" };
                store(cx).update(cx, |s, cx| s.write(method, path, pair, &["/api/fim", "/api/decision", "/api/transcription", "/api/assistant-model", LIVE, VOICE], "Couldn't change that model", cx));
            }),
        };
        ui::setting(title, detail, c, job.button(path, cx))
    }

    /// What the assistant sounds like. The names are its provider's, so there are none before it has a model.
    fn voice(&self, c: &Colors, cx: &mut Context<Self>) -> Option<AnyElement> {
        const SAYS: (&str, &str) = ("Voice", "What the live assistant sounds like. Each provider has voices of its own, and the pick is kept for each.");
        if !fetch(LIVE, cx)?["default"].is_object() {
            return None;
        }
        let Some(answer) = fetch(VOICE, cx) else { return Some(unread(VOICE, SAYS.0, SAYS.1, c, cx)) };
        let now = text(&answer["voice"]);
        let voices = answer["voices"].as_array().cloned().unwrap_or_default();
        let choices = std::iter::once(("Automatic".into(), json!(""), now.is_empty())).chain(voices.iter().map(|v| (text(v).into(), v.clone(), *v == *now))).collect();
        let says = if now.is_empty() { "Automatic".to_string() } else { now.clone() };
        Some(ui::setting(SAYS.0, SAYS.1, c, picker("assistant-voice", says, None, choices, cx, |_, voice, _, cx| {
            store(cx).update(cx, |s, cx| s.write("PUT", VOICE, Some(json!({"voice": voice})), &[VOICE], "Couldn't change the voice", cx))
        })))
    }

    /// One thing decided about a first message, on a model of its own or on the default one. There is
    /// nothing to say while no model decides at all: the default's own line says that.
    fn question(&self, key: &'static str, title: &'static str, detail: &'static str, c: &Colors, cx: &App) -> Option<AnyElement> {
        let lane = fetch(DECISION, cx)?;
        let candidates = listed(&lane);
        if candidates.is_empty() {
            return None;
        }
        let Some(routing) = fetch(ROUTING, cx) else { return Some(unread(ROUTING, title, detail, c, cx)) };
        let picked = routing["questions"][key].clone();
        let own = picked.is_object();
        let job = Job {
            title,
            now: if own { picked } else { lane["default"].clone() },
            own,
            rest: ("Default", format!("Now {}", named(&lane["default"]))),
            candidates,
            set: Rc::new(move |pair, cx| store(cx).update(cx, |s, cx| s.write("PUT", ROUTING, Some(json!({"questions": {key: pair}})), &[DECISION], "Couldn't change that model", cx))),
        };
        Some(ui::setting(title, detail, c, job.button(key, cx)))
    }
}

/// The model the assistant is spoken with, and the voice it has there.
const LIVE: &str = "/api/assistant-live";
const VOICE: &str = "/api/assistant-live/voice";
const DECISION: &str = "/api/decision";
/// Which model each question is asked of, and whether those that share one go together.
const ROUTING: &str = "/api/decision/routing";
/// Whether a first message's images are shown to a model that reads them.
const IMAGES: &str = "/api/decision/images";

/// Whether any model that decides about a first message reads images: the default one, or a question's own.
fn sees(lane: &Value, routing: Option<&Value>) -> bool {
    let reads = |model: &Value| model["images"] == true;
    reads(&lane["default"]) || routing.and_then(|r| r["questions"].as_object()).is_some_and(|own| own.values().any(reads))
}

fn showing(routing: Option<&Value>, c: &Colors, cx: &App) -> AnyElement {
    const TITLE: &str = "Show attached images";
    const WHAT: &str = "Sends a first message's images, made small, to a decision model that reads them. A screenshot with few words can then be decided on too. Its provider gets to see them.";
    let Some(answer) = fetch(IMAGES, cx) else { return unread(IMAGES, TITLE, WHAT, c, cx) };
    let on = answer["enabled"] == true;
    let blind = on && fetch(DECISION, cx).is_some_and(|lane| !sees(&lane, routing));
    let says = if blind { "No model picked here reads images yet. Pick one that does, or turn on Reads images for it in its profile." } else { WHAT };
    ui::setting(TITLE, says, c, Switch::new("decision-images").checked(on).on_click(|on, _, cx| {
        store(cx).update(cx, |s, cx| s.write("PUT", IMAGES, Some(json!({"enabled": on})), &[IMAGES], "Couldn't change that", cx))
    }))
}

fn listed(answer: &Value) -> Vec<Value> {
    answer["candidates"].as_array().cloned().unwrap_or_default()
}

fn named(model: &Value) -> String {
    format!("{} \u{b7} {}", text(&model["label"]), text(&model["profileName"]))
}

/// A length of time in words: "30 seconds", "2 minutes".
fn lasting(ms: i64) -> String {
    let (n, unit) = if ms % 60_000 == 0 { (ms / 60_000, "minute") } else { (ms / 1000, "second") };
    ui::plural(n as usize, unit)
}

fn quiet(says: &'static str, c: &Colors) -> AnyElement {
    div().text_size(px(13.)).text_color(c.muted_fg).child(says).into_any_element()
}

/// A setting whose answer is on its way, or did not come.
fn unread(path: &'static str, title: &'static str, detail: &'static str, c: &Colors, cx: &App) -> AnyElement {
    let control = if failed(path, cx).is_none() { ui::skeleton(title, 148., 28., c).into_any_element() } else { quiet("Couldn't load this", c) };
    ui::setting(title, detail, c, control)
}

impl Render for Helpers {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        const ASK: (&str, &str) = ("Ask everything at once", "One request for every question that shares a model, instead of one each.");
        let routing = fetch(ROUTING, cx);
        let ask = if routing.is_none() && failed(ROUTING, cx).is_none() {
            ui::setting(ASK.0, ASK.1, &c, ui::skeleton("combine-coming", 36., 20., &c).into_any_element())
        } else {
            let combine = routing.as_ref().is_none_or(|r| r["combine"] != false);
            ui::setting(ASK.0, ASK.1, &c, Switch::new("combine").checked(combine).on_click(move |on, _, cx| {
                // Only what changed: the models would be written back as they were last read.
                store(cx).update(cx, |s, cx| s.write("PUT", ROUTING, Some(json!({"combine": on})), &[DECISION], "Couldn't change that", cx))
            }))
        };
        let mut decisions = vec![self.lane(DECISION, "Default", "Decides whatever has no model of its own here, and signal steps that name none.", "No profile has a decision model", &c, cx)];
        decisions.extend([
            self.question("persona", "Pick the persona", "Which persona a new thread starts with.", &c, cx),
            self.question("model", "Pick the model", "Which of the profile's models a new thread runs on.", &c, cx),
            self.question("project", "Suggest the project", "Offers another project when the message reads like it belongs there.", &c, cx),
        ].into_iter().flatten());
        decisions.push(ask);
        if store(cx).read(cx).has("decisionImages") {
            decisions.push(showing(routing.as_deref(), &c, cx));
        }
        const LONG: &str = "/api/decision/long-commands";
        const WAITS: (&str, &str) = ("Long commands", "Asks the default decision model if a command that takes long can go on in the background, and tells you when it can. Only you move it.");
        let long = store(cx).read(cx).has("longCommandAdvice").then(|| match fetch(LONG, cx) {
            None => vec![unread(LONG, WAITS.0, WAITS.1, &c, cx)],
            Some(answer) => {
                let mut rows = vec![ui::setting(WAITS.0, WAITS.1, &c, Switch::new("long-commands").checked(answer["enabled"] != false).on_click(|on, _, cx| {
                    store(cx).update(cx, |s, cx| s.write("PUT", LONG, Some(json!({"enabled": on})), &[LONG], "Couldn't change that", cx))
                }))];
                if let Some(now) = answer["afterMs"].as_i64().filter(|_| answer["enabled"] != false) {
                    let choices = [30_000, 60_000, 120_000, 300_000].map(|ms| (SharedString::from(lasting(ms)), json!(ms), ms == now)).to_vec();
                    let pick = picker("long-commands-after", lasting(now), None, choices, cx, move |_, ms, _, cx| {
                        store(cx).update(cx, |s, cx| s.write("PUT", LONG, Some(json!({"afterMs": ms})), &[LONG], "Couldn't change that", cx))
                    });
                    rows.push(ui::setting("Ask after", "How long a command runs first. One the agent gave no limit of its own is stopped after 2 minutes, so pick less than that to hear about it.", &c, pick));
                }
                rows
            }
        });
        let mut jobs = vec![self.lane("/api/assistant-model", "Assistant", "Answers in the assistant and drives the app for you.", "Add a profile with a model first", &c, cx)];
        if store(cx).read(cx).has("assistantLive") {
            jobs.push(self.lane(LIVE, "Live assistant", "Hears you and answers out loud, and can be interrupted. Without one the assistant records you and answers in text. Its provider bills by the minute.", "No profile has a realtime model", &c, cx));
            jobs.extend(self.voice(&c, cx));
        }
        jobs.push(self.lane("/api/fim", "Completion", "Finishes your sentence in the composer.", "No profile has a completion model", &c, cx));
        jobs.push(self.lane("/api/transcription", "Voice notes", "Turns a recording into words.", "No profile has a transcription model", &c, cx));
        col()
            .gap(px(32.))
            .child(ui::block("Models for side jobs", "Each does one small thing around a thread, never a turn of it.", &c, ui::rows(&c, jobs)))
            .child(ui::block("Decisions", "What is read from a new thread's first message. Each can have a model of its own.", &c, ui::rows(&c, decisions)))
            .children(long.map(|rows| ui::block("While an agent works", "What is looked at during a turn.", &c, ui::rows(&c, rows))))
            .when(voice::can(), |d| d.child(self.asking(&c, cx)))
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
    let reading = meta.is_none() && failed("/api/meta", cx).is_none();
    let version = meta.as_ref().map(|m| text(&m["version"])).unwrap_or_default();
    let notes: Vec<Value> = meta.as_ref().and_then(|m| m["changelog"].as_array().cloned()).unwrap_or_default();
    let commit = meta.as_ref().and_then(|m| m["commit"].as_str().map(str::to_string));
    col()
        .gap(px(32.))
        .child(ui::block("Versions", "The two are updated apart, so they can differ.", c, ui::rows(c, vec![
            ui::setting("Server", commit.unwrap_or("The harness this client is connected to.".into()), c, if reading { ui::skeleton("version-coming", 52., 22., c).into_any_element() } else { ui::chip(version, c).into_any_element() }).into_any_element(),
            ui::setting("This client", crate::update::says(cx).unwrap_or(if crate::platform::IS_WEB { "In a browser" } else if cfg!(target_os = "android") { "In the Android app" } else { "On the desktop" }.into()), c, ui::row().gap(px(8.)).child(ui::chip(env!("CARGO_PKG_VERSION"), c)).children(crate::update::control(cx))).into_any_element(),
        ])))
        .children(reading.then(|| ui::block("What changed", "The newest releases of the server.", c, div().px(px(16.)).py(px(18.)).rounded(px(12.)).bg(c.well).child(coming::prose("notes-coming", c)))))
        .children((!notes.is_empty()).then(|| {
            ui::block("What changed", "The newest releases of the server.", c, releases(&notes, 6, c, cx))
        }))
        .into_any_element()
}

/// The newest releases of a changelog, as `/api/meta` gives it.
pub fn releases(notes: &[Value], most: usize, c: &Colors, cx: &App) -> Div {
    col().gap(px(12.)).children(notes.iter().take(most).enumerate().map(|(n, release)| {
        let head = [text(&release["version"]), text(&release["date"])].into_iter().filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
        // A release's notes are long; the newest says enough on its own.
        let body: String = text(&release["markdown"]).chars().take(if n == 0 { 6_000 } else { 1_500 }).collect();
        col().gap(px(8.)).px(px(16.)).py(px(14.)).rounded(px(12.)).bg(c.well).child(div().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(head)).child(crate::transcript::prose(("release", n), body, false, cx).text_size(px(13.5)).line_height(px(21.)))
    }))
}

// ---- notifications ----

pub fn notifications(c: &Colors, cx: &App) -> AnyElement {
    let p = prefs::get(cx);
    let on = p.notify;
    const TEST: (&str, &str) = ("Turn finished: a test", "This is what one looks like.");
    let phone = crate::push::says(cx).filter(|_| on).map(|(says, change)| ui::setting("On this phone", says, c, ui::row().children(change)).into_any_element());
    let urgent = crate::push::fills(cx).map(|allowed| {
        const TITLE: &str = "Fill the screen when it can't wait";
        if allowed || !p.notify_urgent {
            ui::setting(TITLE, "An agent that needs an answer, or a signal that asks for it, while the phone is locked or its screen is off.", c, toggle("urgent", p.notify_urgent, |p, on| p.notify_urgent = on)).into_any_element()
        } else {
            ui::setting(TITLE, "Android has this turned off for the app.", c, button("fills", "Open settings").look(Look::Outline).on_click(|_, _, _| crate::push::ask_fills())).into_any_element()
        }
    });
    let details = crate::push::fills(cx).filter(|_| p.notify_needs).map(|_| {
        ui::setting("Show what it asks", "The command or the question, also on the lock screen, with Allow and Deny on the full screen. Off, it only says which thread waits.", c, toggle("details", p.notify_details, |p, on| p.notify_details = on)).into_any_element()
    });
    let covers = crate::push::covers(cx).filter(|_| p.notify_urgent).map(|allowed| {
        let says = if allowed { "On: it also comes up over what you are doing." } else { "Needs Android's \"Display over other apps\". Without it, a pop-up shows while the phone is in use." };
        ui::setting("Also while the phone is in use", says, c, button("covers", "Open settings").look(Look::Outline).on_click(|_, _, _| crate::push::ask_covers())).into_any_element()
    });
    col()
        .gap(px(32.))
        .child(ui::block("Delivery", "Whether this device may reach you at all.", c, ui::rows(c, [
            Some(ui::setting("Notify me on this device", "Only about threads you are not looking at.", c, toggle("notify", on, |p, on| p.notify = on)).into_any_element()),
            phone,
            Some(ui::setting("Try it", "Shows one now, as if it had happened on another thread.", c, button("test", "Send a test").look(Look::Outline).on_click(|_, window, cx| {
                // Android shows its own, and the one in the app is what the sound and the vibration belong to.
                if crate::push::try_out(TEST.0, TEST.1) {
                    crate::shell::tell(News::Done, TEST.0, TEST.1, None, None, cx);
                } else {
                    crate::shell::notify(News::Done, TEST.0, TEST.1, None, None, window, cx);
                }
            })).into_any_element()),
        ].into_iter().flatten().collect())))
        .child(ui::block("Tell me when", "Only what happens on threads you are not looking at.", c, ui::rows(c, [
            Some(ui::setting("A turn finishes", "", c, toggle("done", p.notify_done, |p, on| p.notify_done = on)).into_any_element()),
            Some(ui::setting("A turn fails", "", c, toggle("failed", p.notify_failed, |p, on| p.notify_failed = on)).into_any_element()),
            Some(ui::setting("An agent needs an answer", "A permission, or a question.", c, toggle("needs", p.notify_needs, |p, on| p.notify_needs = on)).into_any_element()),
            details,
            urgent,
            covers,
        ].into_iter().flatten().collect())).when(!on, |d| d.opacity(0.55)))
        // A desktop build has no sound of its own, and nothing to shake.
        .when(crate::platform::IS_WEB || cfg!(target_os = "android"), |d| {
            d.child(ui::block("In the app", "While it is open, besides the notification at its top.", c, ui::rows(c, vec![
                ui::setting("Sound", "Two short tones: rising when a turn finishes, falling when it fails, the same twice when an agent waits.", c, toggle("notify-sound", p.notify_sound, |p, on| p.notify_sound = on)).into_any_element(),
                ui::setting("Vibration", "On a phone that can.", c, toggle("notify-buzz", p.notify_buzz, |p, on| p.notify_buzz = on)).into_any_element(),
            ])).when(!on, |d| d.opacity(0.55)))
        })
        .into_any_element()
}
