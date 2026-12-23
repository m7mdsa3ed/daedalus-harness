//! The assistant: a small conversation that drives the app and the server for you. It is a helper on
//! the server and never a thread, and what it cannot undo waits for a click here.

use crate::theme::px;
use crate::{
    dock::{self, Current},
    i, keys, net,
    prefs::{self, ThemeChoice},
    route::Route,
    store::store,
    theme::{self, Colors, colors},
    transcript::prose,
    ui::{self, Dim, Look, button, col, icon, key, row, shadow_float},
};
use futures::StreamExt;
use gpui_kit::{component::input::{InputEvent, Textarea, TextareaState}, prelude::FluentBuilder as _, *};
use serde_json::{Value, json};

enum Said {
    User(String),
    Text(String),
    /// A tool it ran: what, and whether it is done, and whether it went wrong.
    Tool { id: String, title: String, done: bool, failed: bool },
    Trouble(String),
}

pub struct Assistant {
    session: Option<String>,
    said: Vec<Said>,
    approvals: Vec<(String, String)>,
    input: Entity<TextareaState>,
    running: bool,
    scroll: ScrollHandle,
    stream: Option<Task<()>>,
    window: AnyWindowHandle,
    /// How far it has come out of its key. The shell says, because it also takes it back.
    pub shown: std::cell::Cell<f32>,
}

pub enum AssistantEvent {
    Close,
}
impl EventEmitter<AssistantEvent> for Assistant {}

/// What the app in front of the reader can be asked to do.
const PAGE_TOOLS: &[(&str, &str, &str)] = &[
    ("app_state", "What is on screen: the page in front, every tab, the theme.", "{}"),
    ("app_open", "Open a path in the tab in front, or in a new one.", r#"{"path":{"type":"string"},"newTab":{"type":"boolean"}}"#),
    ("app_shortcut", "Run one of the app's shortcuts by id. app_shortcuts lists them.", r#"{"id":{"type":"string"}}"#),
    ("app_shortcuts", "Every shortcut's id, name and keys.", "{}"),
    ("theme_mode", "Light, dark, or the system's.", r#"{"mode":{"type":"string","enum":["light","dark","system"]}}"#),
    ("theme_wear", "Put on a colour theme by id. theme_list lists them.", r#"{"id":{"type":"string"}}"#),
    ("theme_list", "The colour themes there are.", "{}"),
    ("text_size", "The app's text size in percent, 80 to 140.", r#"{"percent":{"type":"integer"}}"#),
    ("composer_write", "Put words in the open thread's message box, unsent.", r#"{"text":{"type":"string"}}"#),
];

fn help(request: &Value) -> Value {
    let describe = |(name, about, props): &(&str, &str, &str), whole: bool| {
        let mut v = json!({"name": name, "description": about});
        if whole {
            v["inputSchema"] = json!({"type": "object", "properties": serde_json::from_str::<Value>(props).unwrap_or_default()});
        }
        v
    };
    if let Some(name) = request["tool"].as_str() {
        return PAGE_TOOLS.iter().find(|t| t.0 == name).map_or(json!({"error": "no such tool"}), |t| describe(t, true));
    }
    let needle = request["search"].as_str().unwrap_or("").to_lowercase();
    let tools: Vec<Value> = PAGE_TOOLS.iter().filter(|t| format!("{} {}", t.0, t.1).to_lowercase().contains(&needle)).map(|t| describe(t, false)).collect();
    json!({"tools": tools})
}

/// Run one page tool. An error goes back to the model in words it can act on.
fn run(request: &Value, window: &mut Window, cx: &mut App) -> Result<Value, String> {
    if request["kind"] == "help" {
        return Ok(help(request));
    }
    let args = &request["args"];
    let text = |key: &str| args[key].as_str().map(str::to_string).ok_or_else(|| format!("{key} is required"));
    match request["tool"].as_str().unwrap_or_default() {
        "app_state" => {
            let dock = cx.try_global::<Current>().map(|d| d.0.clone()).ok_or("no page is open")?;
            let (front, tabs) = dock.read(cx).describe(cx);
            let p = prefs::get(cx);
            Ok(json!({"front": front, "tabs": tabs, "theme": p.color_theme, "dark": colors(cx).dark, "textSize": p.text_size}))
        }
        "app_open" => {
            let path = text("path")?;
            let route = Route::parse(&path);
            if matches!(route, Route::Missing(_)) {
                return Err(format!("{path} is not a page of this app"));
            }
            dock::navigate(route, args["newTab"] == true, window, cx);
            Ok(json!({"opened": path}))
        }
        "app_shortcuts" => Ok(keys::ACTIONS.iter().map(|s| json!({"id": s.id, "name": s.label, "keys": keys::chord_of(s, cx)})).collect()),
        "app_shortcut" => {
            let id = text("id")?;
            let shortcut = keys::ACTIONS.iter().find(|s| s.id == id).filter(|s| s.id != "quit").ok_or("no such shortcut")?;
            window.dispatch_action((shortcut.make)(), cx);
            Ok(json!({"ran": shortcut.label}))
        }
        "theme_mode" => {
            let mode = match text("mode")?.as_str() {
                "light" => ThemeChoice::Light,
                "dark" => ThemeChoice::Dark,
                "system" => ThemeChoice::System,
                _ => return Err("mode is light, dark or system".into()),
            };
            prefs::update(cx, |p| p.theme = mode);
            Ok(json!({"ok": true}))
        }
        "theme_list" => Ok(std::iter::once(json!({"id": "default", "name": "Default"})).chain(theme::BUILTIN.iter().map(|t| json!({"id": t["id"], "name": t["name"], "note": t["note"]}))).collect()),
        "theme_wear" => {
            let id = text("id")?;
            if id != "default" && !theme::BUILTIN.iter().any(|t| t["id"] == *id) {
                return Err("no such theme".into());
            }
            prefs::update(cx, |p| p.color_theme = id);
            Ok(json!({"ok": true}))
        }
        "text_size" => {
            let percent = args["percent"].as_u64().ok_or("percent is required")?;
            prefs::update(cx, |p| p.text_size = percent.clamp(80, 140) as u32);
            Ok(json!({"ok": true}))
        }
        "composer_write" => {
            let words = text("text")?;
            let thread = cx.try_global::<Current>().and_then(|d| d.0.read(cx).thread()).ok_or("no thread is open")?;
            let composer = thread.read(cx).composer.clone();
            composer.update(cx, |c, cx| c.set_text(&words, window, cx));
            Ok(json!({"ok": true}))
        }
        other => Err(format!("{other} is not one of the app's tools")),
    }
}

impl Assistant {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(1, 5).submit_on_enter(true).placeholder("Ask, or tell me what to do"));
        cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| {
            if let InputEvent::PressEnter { shift: false, .. } = event {
                this.send(window, cx);
            }
        })
        .detach();
        input.update(cx, |i, cx| i.focus(window, cx));
        let mut this = Self { session: None, said: Vec::new(), approvals: Vec::new(), input, running: false, scroll: ScrollHandle::new(), stream: None, window: window.window_handle(), shown: std::cell::Cell::new(0.) };
        this.restore(cx);
        this
    }

    /// The last conversation, as it was left.
    fn restore(&mut self, cx: &mut Context<Self>) {
        let list = store(cx).update(cx, |s, cx| s.call("GET", "/api/helpers/assistant/sessions?scope=app", None, cx));
        cx.spawn(async move |this, cx| {
            let Some(id) = list.await.ok().and_then(|v| v["sessions"][0]["id"].as_str().map(str::to_string)) else { return };
            let read = cx.update(|cx| store(cx).update(cx, |s, cx| s.call("GET", &format!("/api/helper-sessions/{id}"), None, cx)));
            let Ok(answer) = read.await else { return };
            let _ = this.update(cx, |this, cx| {
                if !this.said.is_empty() {
                    return;
                }
                this.session = Some(id);
                for message in answer["messages"].as_array().into_iter().flatten() {
                    for part in message["parts"].as_array().into_iter().flatten() {
                        let text = part["text"].as_str().unwrap_or_default().to_string();
                        match (message["role"].as_str(), part["type"].as_str()) {
                            (Some("user"), Some("text")) => this.said.push(Said::User(text)),
                            (_, Some("text")) if !text.is_empty() => this.said.push(Said::Text(text)),
                            (_, Some(kind)) if kind.starts_with("tool-") => {
                                let title = tool_title(&kind[5..], &part["input"]);
                                this.said.push(Said::Tool { id: String::new(), title, done: true, failed: part["state"] == "output-error" });
                            }
                            _ => {}
                        }
                    }
                }
                this.scroll.scroll_to_bottom();
                cx.notify();
            });
        })
        .detach();
    }

    fn fresh(&mut self, cx: &mut Context<Self>) {
        self.stop(cx);
        self.session = None;
        self.said.clear();
        self.approvals.clear();
        cx.notify();
    }

    fn stop(&mut self, cx: &mut Context<Self>) {
        if let (true, Some(id)) = (self.running, &self.session) {
            let path = format!("/api/helper-sessions/{id}/cancel");
            store(cx).update(cx, |s, cx| s.write("POST", &path, Some(json!({})), &[], "Couldn't stop it", cx));
        }
        self.running = false;
        self.stream = None;
        cx.notify();
    }

    fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.input.read(cx).value().trim().to_string();
        if text.is_empty() || self.running {
            return;
        }
        let shared = store(cx);
        let Some(server) = shared.read(cx).server().cloned() else { return };
        self.input.update(cx, |i, cx| i.set_value("", window, cx));
        self.said.push(Said::User(text.clone()));
        self.running = true;
        self.scroll.scroll_to_bottom();
        let looking = cx.try_global::<Current>().and_then(|d| d.0.read(cx).route().cloned());
        let data = json!({
            "path": looking.as_ref().map(Route::path),
            "title": looking.as_ref().map(|r| r.label(shared.read(cx)).0),
            "sessionId": if let Some(Route::Thread(id)) = &looking { Some(id) } else { None },
        });
        let session = self.session.clone();
        self.stream = Some(cx.spawn(async move |this, cx| {
            let trouble = |this: &WeakEntity<Self>, cx: &mut AsyncApp, why: String| {
                let _ = this.update(cx, |this, cx| {
                    this.said.push(Said::Trouble(why));
                    this.running = false;
                    cx.notify();
                });
            };
            let id = match session {
                Some(id) => id,
                None => match net::api(&server, "POST", "/api/helpers/assistant/sessions", Some(json!({"scope": "app"}))).await {
                    Ok(made) => made["session"]["id"].as_str().unwrap_or_default().to_string(),
                    Err(error) => return trouble(&this, cx, error.to_string()),
                },
            };
            let _ = this.update(cx, |this, _| this.session = Some(id.clone()));
            let body = json!({"message": {"id": crate::platform::new_id(), "role": "user", "parts": [{"type": "text", "text": text}]}, "data": data});
            let mut parts = net::stream(server, format!("/api/helper-sessions/{id}/messages"), body);
            while let Some(part) = parts.next().await {
                match part {
                    Ok(part) => {
                        if this.update(cx, |this, cx| this.take(&id, &part, cx)).is_err() {
                            return;
                        }
                    }
                    Err(error) => return trouble(&this, cx, error.to_string()),
                }
            }
            let _ = this.update(cx, |this, cx| {
                this.running = false;
                this.approvals.clear();
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn take(&mut self, session: &str, part: &Value, cx: &mut Context<Self>) {
        let text = |key: &str| part[key].as_str().unwrap_or_default().to_string();
        match part["type"].as_str().unwrap_or_default() {
            "text-start" => self.said.push(Said::Text(String::new())),
            "text-delta" => {
                if let Some(Said::Text(t)) = self.said.last_mut() {
                    t.push_str(&text("delta"));
                }
            }
            "tool-input-available" => {
                let title = tool_title(&text("toolName"), &part["input"]);
                self.said.push(Said::Tool { id: text("toolCallId"), title, done: false, failed: false });
            }
            kind @ ("tool-output-available" | "tool-output-error") => {
                let call = text("toolCallId");
                for said in &mut self.said {
                    if let Said::Tool { id, done, failed, .. } = said {
                        if *id == call {
                            (*done, *failed) = (true, kind == "tool-output-error");
                        }
                    }
                }
            }
            "data-approval" => {
                let (call, title) = (part["data"]["toolCallId"].as_str().unwrap_or_default().to_string(), part["data"]["title"].as_str().unwrap_or("Go ahead?").to_string());
                self.approvals.retain(|(id, _)| *id != call);
                if part["data"]["state"] == "pending" {
                    self.approvals.push((call, title));
                }
            }
            "data-client-call" if part["data"]["state"] == "pending" => {
                let (call, request) = (part["data"]["toolCallId"].clone(), part["data"]["request"].clone());
                let path = format!("/api/helper-sessions/{session}/tool-result");
                let window = self.window;
                // Out of this update first: what it asks for may be a change to the very page this is on.
                cx.defer(move |cx| {
                    let answer = window.update(cx, |_, window, cx| run(&request, window, cx)).unwrap_or_else(|e| Err(e.to_string()));
                    let body = match answer {
                        Ok(result) => json!({"toolCallId": call, "result": result}),
                        Err(error) => json!({"toolCallId": call, "error": error}),
                    };
                    store(cx).update(cx, |s, cx| s.write("POST", &path, Some(body), &[], "Couldn't answer the assistant", cx));
                });
            }
            "error" => self.said.push(Said::Trouble(text("errorText"))),
            _ => return,
        }
        self.scroll.scroll_to_bottom();
        cx.notify();
    }

    fn approve(&mut self, call: &str, yes: bool, cx: &mut Context<Self>) {
        self.approvals.retain(|(id, _)| id != call);
        if let Some(session) = &self.session {
            let path = format!("/api/helper-sessions/{session}/approve");
            let body = json!({"toolCallId": call, "approve": yes});
            store(cx).update(cx, |s, cx| s.write("POST", &path, Some(body), &[], "Couldn't answer that", cx));
        }
        cx.notify();
    }

    fn line(n: usize, said: &Said, live: bool, c: &Colors, cx: &App) -> AnyElement {
        match said {
            Said::User(text) => row().w_full().justify_end().child(div().max_w(relative(0.86)).px(px(12.)).py(px(7.)).rounded(px(15.)).bg(theme::mix(c.popover, if c.dark { 84. } else { 90. }, c.tint)).text_size(px(13.5)).line_height(px(20.)).child(text.clone())).into_any_element(),
            Said::Text(text) => prose(("said", n), text.clone(), live, cx).text_size(px(13.5)).line_height(px(21.)).into_any_element(),
            Said::Tool { title, done, failed, .. } => row()
                .gap(px(7.))
                .text_size(px(12.5))
                .text_color(c.muted_fg)
                .child(if !done { row().flex_shrink_0().size(px(13.)).justify_center().child(ui::beat(("said-runs", n), 7., c.tint)).into_any_element() } else { icon(if *failed { i!("circle-alert") } else { i!("check") }, 13., if *failed { c.destructive } else { c.success }).into_any_element() })
                .child(div().min_w_0().truncate().child(title.clone()))
                .into_any_element(),
            Said::Trouble(why) => ui::notice(i!("circle-alert"), c.destructive, "That didn't work", why.clone(), c).into_any_element(),
        }
    }
}

/// A call in the reader's words: what it runs, not the tool that runs it.
fn tool_title(name: &str, input: &Value) -> String {
    let of = input["tool"].as_str().or(input["search"].as_str()).unwrap_or_default();
    match name {
        "harness_help" | "page_help" => "Looking up how".into(),
        _ => crate::tools::capital(&crate::tools::words(if of.is_empty() { name } else { of }).to_lowercase()),
    }
}

impl Render for Assistant {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let last = self.said.len().saturating_sub(1);
        let lines: Vec<AnyElement> = self.said.iter().enumerate().map(|(n, s)| Self::line(n, s, self.running && n == last, &c, cx)).collect();
        let waiting = self.running && !matches!(self.said.last(), Some(Said::Text(t)) if !t.is_empty());
        let hello = self.said.is_empty();
        let ideas = ["Open the board and add a task", "Switch to a dark theme", "What is waiting on me?"];
        let narrow = ui::narrow();
        // It is the key it was asked for with, grown: the corner stays where the key is.
        let t = self.shown.get();
        let (small, ink) = (28., ((t - 0.35) / 0.65).clamp(0., 1.));
        let size = |full: f32| px(small + (full - small) * t);
        let (above, under) = crate::platform::covered(window);
        let place = div().absolute().map(|d| if narrow { d.inset_0().top(gpui_kit::px(above)).bottom(gpui_kit::px(under)).when(crate::caption::own(window), |d| d.top(theme::header_h())).opacity(t.min(1.)) } else { d.right(px(10.) + crate::caption::room(window) * (1. - t.min(1.))).top(px(6. + 38. * t)).w(size(384.)).h(size(540.)).max_h(relative(0.9)).opacity((t * 3.).min(1.)) });
        place.child(
            div().relative().size_full().overflow_hidden().rounded(px(if narrow { 0. } else { 9. + 9. * t })).bg(c.popover).when(!narrow, |d| d.border_1().border_color(c.rim).shadow(shadow_float(&c))).occlude().child(
            col()
                .absolute()
                .top_0()
                .right_0()
                .map(|d| if narrow { d.size_full() } else { d.w(px(382.)).h_full() })
                .opacity(ink)
                .on_key_down(cx.listener(|this, e: &KeyDownEvent, _, cx| {
                    if e.keystroke.key == "escape" {
                        cx.stop_propagation();
                        if this.running { this.stop(cx) } else { cx.emit(AssistantEvent::Close) }
                    }
                }))
                .child(
                    row()
                        .h(px(44.))
                        .flex_shrink_0()
                        .pl(px(14.))
                        .pr(px(8.))
                        .gap(px(8.))
                        .child(icon(i!("sparkles"), 15., c.tint))
                        .child(div().flex_1().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child("Assistant"))
                        .when(!hello, |d| d.child(key("fresh", i!("square-pen"), "New conversation").dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| this.fresh(cx)))))
                        .child(key("close-assistant", i!("x"), "Close").dim(Dim::Xs).on_click(cx.listener(|_, _, _, cx| cx.emit(AssistantEvent::Close)))),
                )
                .child(
                    col()
                        .id("said")
                        .flex_1()
                        .min_h_0()
                        .overflow_y_scroll()
                        .track_scroll(&self.scroll)
                        .px(px(14.))
                        .pb(px(10.))
                        .gap(px(12.))
                        .when(hello, |d| {
                            d.justify_end().child(div().px(px(2.)).text_size(px(13.)).text_color(c.muted_fg).child("I can open pages, start threads, change settings and look things up.")).child(col().gap(px(6.)).children(ideas.into_iter().map(|idea| {
                                row().id(idea).h(px(34.)).px(px(12.)).rounded(px(11.)).bg(c.well).cursor_pointer().hover(|s| s.bg(c.hover)).text_size(px(13.)).child(idea).on_click(cx.listener(move |this, _, window, cx| {
                                    this.input.update(cx, |i, cx| i.set_value(idea, window, cx));
                                    this.send(window, cx);
                                }))
                            })))
                        })
                        .children(lines)
                        .when(waiting && self.approvals.is_empty(), |d| d.child(ui::shimmer("thinking", "Thinking", c.muted_fg)))
                        .children(self.approvals.iter().map(|(id, title)| {
                            let (yes, no) = (id.clone(), id.clone());
                            col().gap(px(10.)).p(px(12.)).rounded(px(13.)).bg(c.warning.opacity(0.07)).child(div().text_size(px(13.)).child(title.clone())).child(
                                row().gap(px(6.)).child(button(SharedString::from(format!("yes-{id}")), "Go ahead").look(Look::Primary).on_click(cx.listener(move |this, _, _, cx| this.approve(&yes, true, cx)))).child(button(SharedString::from(format!("no-{id}")), "Don't").look(Look::Secondary).on_click(cx.listener(move |this, _, _, cx| this.approve(&no, false, cx)))),
                            )
                        })),
                )
                .child(
                    row()
                        .items_end()
                        .flex_shrink_0()
                        .m(px(10.))
                        .pl(px(6.))
                        .pr(px(5.))
                        .py(px(4.))
                        .gap(px(4.))
                        .rounded(px(14.))
                        .border_1()
                        .border_color(c.border)
                        .bg(c.composer)
                        .child(div().flex_1().min_w_0().child(Textarea::new(&self.input).appearance(false).bordered(false)))
                        .child(if self.running { key("stop-assistant", i!("square"), "Stop").look(Look::Secondary).on_click(cx.listener(|this, _, _, cx| this.stop(cx))) } else { key("send-assistant", i!("arrow-up"), "Send").look(Look::Primary).on_click(cx.listener(|this, _, window, cx| this.send(window, cx))) }),
                ),
            ),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn every_page_tool_says_what_it_takes() {
        assert_eq!(help(&json!({"kind": "help"}))["tools"].as_array().unwrap().len(), PAGE_TOOLS.len());
        assert_eq!(help(&json!({"search": "theme"}))["tools"].as_array().unwrap().len(), 4);
        for (name, _, props) in PAGE_TOOLS {
            assert!(serde_json::from_str::<Value>(props).is_ok(), "{name}");
            assert!(help(&json!({"tool": name}))["inputSchema"]["properties"].is_object());
        }
    }

    #[test]
    fn a_call_is_named_by_what_it_does() {
        assert_eq!(tool_title("harness_run", &json!({"tool": "tasks_create"})), "Tasks create");
        assert_eq!(tool_title("page_help", &json!({"search": "x"})), "Looking up how");
    }
}
