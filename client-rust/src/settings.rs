//! Settings: the section that is open. The list of them is the sidebar's, and on a phone the overview's.

use crate::theme::px;
use crate::{
    appearance::Appearance,
    dock, i,
    keys,
    pages::{fetch, waiting},
    prefs,
    records::{self, Records},
    route::Route,
    server_settings::{self, Backup, Helpers},
    store::store,
    theme::{Colors, colors},
    ui::{self, Dim, Glyph, Look, button, col, icon, key, row},
};
use crate::ui::{Input, Switch};
use gpui_kit::{component::input::{InputEvent, InputState}, prelude::FluentBuilder as _, *};

type Entry = (&'static str, &'static str, &'static str, Glyph);

type Group<L> = (&'static str, Glyph, L);

/// A group's name and mark, then each section's id, name, lead and mark. A section that is a list of
/// server rows says the last three itself.
const GROUPS: &[Group<&[Entry]>] = &[
    ("Personal", i!("user"), &[
        ("general", "General", "How sending and queuing behave on this device", i!("settings")),
        ("appearance", "Appearance", "Theme, size, and how a thread reads", i!("palette")),
        ("notifications", "Notifications", "What this device tells you about", i!("bell")),
        ("keyboard", "Keyboard", "Every shortcut, and the keys it answers to", i!("keyboard")),
    ]),
    ("Workspace", i!("briefcase"), &[
        ("projects", "", "", ""),
        ("spaces", "", "", ""),
        ("files", "Files", "Documents kept on the server, ready to attach", i!("folder-open")),
        ("knowledge", "", "", ""),
        ("rules", "", "", ""),
        ("tags", "", "", ""),
    ]),
    ("Tools", i!("wrench"), &[("mcp", "", "", ""), ("skills", "", "", ""), ("commands", "", "", ""), ("personas", "", "", ""), ("search", "", "", "")]),
    ("AI & models", i!("cpu"), &[
        ("profiles", "", "", ""),
        ("agents", "", "", ""),
        ("roles", "", "", ""),
        ("ai", "AI helpers", "Which model does the small jobs around a thread", i!("sparkles")),
        ("usage", "Usage", "What each provider has been asked for, and what is left of a plan", i!("gauge")),
    ]),
    ("Server", i!("hard-drive"), &[
        ("servers", "Servers", "The harness servers this device connects to", i!("server")),
        ("storage", "Storage", "How long the server keeps a thread's journal", i!("database")),
        ("backup", "Backup", "Everything on this server, in one file", i!("archive")),
        ("about", "About", "What is running, and what changed", i!("info")),
    ]),
];

/// The place that lists all the others.
pub const OVERVIEW: &str = "overview";

/// Every section in its group.
pub fn groups() -> impl Iterator<Item = Group<Vec<Entry>>> {
    GROUPS.iter().map(|(title, glyph, list)| (*title, *glyph, list.iter().map(filled).collect()))
}

fn filled(entry: &Entry) -> Entry {
    match records::section(entry.0) {
        Some(s) => (s.id, s.title, s.lead, s.glyph),
        None => *entry,
    }
}

/// Every section's id, name and lead, in the order they are listed.
pub fn sections() -> impl Iterator<Item = (&'static str, &'static str, &'static str)> {
    groups().flat_map(|(_, _, list)| list).map(|(id, name, lead, _)| (id, name, lead))
}

pub struct Settings {
    section: String,
    /// The open section's own page, for one that holds a form or a choice in progress.
    page: Option<(String, AnyView)>,
    query: Entity<InputState>,
    /// The shortcut waiting for its new keys.
    pressing: Option<(&'static str, FocusHandle)>,
}

impl Settings {
    pub fn new(section: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Find a setting"));
        cx.subscribe(&query, |_, _, event: &InputEvent, cx| if matches!(event, InputEvent::Change) { cx.notify() }).detach();
        Self { section, page: None, query, pressing: None }
    }

    pub fn show(&mut self, section: String, _: &mut Window, cx: &mut Context<Self>) {
        self.section = section;
        self.pressing = None;
        cx.notify();
    }

    fn leave(&mut self, route: Route, event: ClickEvent, window: &mut Window, cx: &mut Context<Self>) {
        // The dock hands the section back to this page, so it is asked once this page is free: `defer_in` would still hold it.
        window.defer(cx, move |window, cx| dock::go(route, &event, window, cx));
    }

    fn body(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let head = self.section.split('/').next().unwrap_or("").to_string();
        // A form being filled in belongs to its section, so another section is another page.
        if self.page.as_ref().is_none_or(|(id, _)| *id != head) {
            let view: Option<AnyView> = match (records::section(&head), head.as_str()) {
                (Some(section), _) => Some(cx.new(|cx| Records::new(section, cx).found_by(window, cx)).into()),
                (_, "appearance") => Some(cx.new(|cx| Appearance::new(cx)).into()),
                (_, "files") => Some(cx.new(|cx| crate::library::Library::new(window, cx)).into()),
                (_, "ai") => Some(cx.new(|cx| Helpers::new(cx)).into()),
                (_, "backup") => Some(cx.new(|cx| Backup::new(cx)).into()),
                _ => None,
            };
            self.page = view.map(|v| (head.clone(), v));
        }
        if let Some((_, page)) = &self.page {
            return page.clone().into_any_element();
        }
        match head.as_str() {
            "general" => general(&c, cx),
            "notifications" => server_settings::notifications(&c, cx),
            "keyboard" => self.keyboard(&c, window, cx),
            "servers" => servers(&c, cx),
            "usage" => usage(&c, cx),
            "storage" => storage(&c, cx),
            "about" => server_settings::about(&c, cx),
            OVERVIEW => self.overview(&c, cx),
            _ => ui::empty(i!("settings"), "No such section", "Pick one from the list.", &c).into_any_element(),
        }
    }

    fn keyboard(&self, c: &Colors, window: &Window, cx: &Context<Self>) -> AnyElement {
        let groups = ["General", "Tabs", "Thread"].map(|group| {
            let lines = keys::ACTIONS.iter().filter(|s| s.section == group).map(|s| {
                let chord = keys::chord_of(s, cx);
                let own = prefs::get(cx).keys.contains_key(s.id);
                let clash = (!chord.is_empty()).then(|| keys::taken(&chord, s.id, cx)).flatten();
                let waiting = self.pressing.as_ref().filter(|(id, _)| *id == s.id).map(|(_, f)| f.clone());
                let id = s.id;
                let control = match waiting {
                    Some(focus) => row()
                        .id("press")
                        .track_focus(&focus)
                        .h(px(26.))
                        .px(px(12.))
                        .rounded_full()
                        .bg(if focus.is_focused(window) { c.tint.opacity(0.14) } else { c.lift })
                        .text_size(px(12.5))
                        .text_color(c.muted_fg)
                        .child("Press the keys, or Esc")
                        .capture_key_down(cx.listener(move |this, e: &KeyDownEvent, _, cx| {
                            cx.stop_propagation();
                            if e.keystroke.key == "escape" && !e.keystroke.modifiers.modified() {
                                this.pressing = None;
                            } else if let Some(chord) = keys::pressed(&e.keystroke) {
                                this.pressing = None;
                                cx.defer(move |cx| keys::rebind(id, Some(chord), cx));
                            }
                            cx.notify();
                        }))
                        .into_any_element(),
                    None => row()
                        .gap(px(4.))
                        .when(own, |d| d.child(key(SharedString::from(format!("reset-{id}")), i!("undo-2"), "Back to how it shipped").dim(Dim::Xs).on_click(move |_, _, cx| keys::rebind(id, None, cx))))
                        .child(
                            row().id(SharedString::from(format!("keys-{id}"))).h(px(26.)).px(px(4.)).rounded_full().cursor_pointer().hover(|s| s.bg(c.hover)).child(if chord.is_empty() { div().px(px(6.)).text_size(px(12.)).text_color(c.muted_fg).child("None").into_any_element() } else { ui::kbd(ui::chord(&chord), c).into_any_element() }).on_click(cx.listener(move |this, _, window, cx| {
                                let focus = cx.focus_handle();
                                focus.focus(window, cx);
                                this.pressing = Some((id, focus));
                                cx.notify();
                            })),
                        )
                        .into_any_element(),
                };
                ui::setting(s.label, clash.map_or(String::new(), |other| format!("Also opens: {other}")), c, control).into_any_element()
            });
            ui::section(group, c).child(ui::rows(c, lines.collect()))
        });
        let fixed = ui::section("While writing", c).child(ui::rows(c, keys::FIXED.iter().map(|(chord, what)| ui::setting(*what, "", c, ui::kbd(ui::chord(chord), c)).into_any_element()).collect()));
        col().gap(px(32.)).children(groups).child(fixed).into_any_element()
    }

    /// Every section there is, for a phone and for whoever is not sure what a thing is called.
    fn overview(&self, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let needle = self.query.read(cx).value().trim().to_lowercase();
        let blocks: Vec<AnyElement> = groups()
            .filter_map(|(title, _, list)| {
                let lines: Vec<AnyElement> = list
                    .into_iter()
                    .filter(|(_, name, lead, _)| needle.is_empty() || format!("{name} {lead}").to_lowercase().contains(&needle))
                    .map(|(id, name, lead, glyph)| {
                        let route = Route::Settings(id.into());
                        row()
                            .id(id)
                            .w_full()
                            .min_h(px(52.))
                            .px(px(if ui::narrow() { 12. } else { 16. }))
                            .py(px(10.))
                            .gap(px(14.))
                            .cursor_pointer()
                            .hover(|s| s.bg(c.hover))
                            .child(icon(glyph, 17., c.muted_fg))
                            .child(col().flex_1().min_w_0().child(div().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(name)).child(div().truncate().text_size(px(13.)).text_color(c.muted_fg).child(lead)))
                            .child(icon(i!("chevron-right"), 15., c.muted_fg))
                            .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| this.leave(route.clone(), e.clone(), window, cx)))
                            .into_any_element()
                    })
                    .collect();
                (!lines.is_empty()).then(|| ui::section(title, c).child(ui::rows(c, lines)).into_any_element())
            })
            .collect();
        let none = blocks.is_empty();
        col().gap(px(32.)).child(div().max_w(px(420.)).child(Input::new(&self.query).cleanable(true))).children(blocks).when(none, |d| d.child(ui::empty(i!("search"), "No setting by that name", "Try another word.", c))).into_any_element()
    }
}

pub fn toggle(id: &'static str, on: bool, set: fn(&mut prefs::Prefs, bool)) -> AnyElement {
    Switch::new(id).checked(on).on_click(move |on, _, cx| prefs::update(cx, |p| set(p, *on))).into_any_element()
}

/// A few choices side by side, one of them on.
pub fn segments<T: Copy + PartialEq + 'static>(id: &'static str, current: T, choices: &[(&'static str, T)], _: &Colors, set: fn(&mut prefs::Prefs, T)) -> ui::Segmented {
    let values: Vec<T> = choices.iter().map(|c| c.1).collect();
    let on = values.iter().position(|v| *v == current).unwrap_or(0);
    ui::segmented(id, choices.iter().map(|c| c.0), on, move |n, _, cx| prefs::update(cx, |p| set(p, values[n])))
}

const GRACE: &[u64] = &[0, 2_000, 5_000, 10_000, 15_000, 30_000];

fn grace(ms: Option<u64>) -> String {
    match ms {
        None => "Off, only Steer now".into(),
        Some(0) => "None, steer at once".into(),
        Some(ms) => format!("{} seconds", ms / 1_000),
    }
}

/// One of more choices than fit side by side.
pub fn choose<T: Copy + PartialEq + 'static>(id: &'static str, current: T, choices: Vec<(String, T)>, set: fn(&mut prefs::Prefs, T)) -> ui::Button {
    let said = choices.iter().find(|(_, v)| *v == current).map(|(l, _)| l.clone()).unwrap_or_default();
    button(id, said).look(Look::Outline).trailing(i!("chevron-down")).menu(move |menu, _, _| {
        choices.iter().fold(menu, |menu, (label, value)| {
            let value = *value;
            menu.item(crate::float::Item::new(label.clone()).checked(value == current).on_click(move |_, _, cx| prefs::update(cx, |p| set(p, value))))
        })
    })
}

fn general(c: &Colors, cx: &App) -> AnyElement {
    let p = prefs::get(cx);
    col()
        .gap(px(32.))
        .child(ui::section("Sending", c).child(ui::rows(c, vec![
            ui::setting("Enter sends", "Shift Enter always writes a new line. Off, Enter does too, and Ctrl Enter sends.", c, toggle("enter", p.enter_sends, |p, on| p.enter_sends = on)).into_any_element(),
        ])))
        .child(ui::section("Sending while the agent works", c).child(ui::rows(c, vec![
            ui::setting("Send button and Enter", format!("{} {}", if p.busy_steers { "Steer: the message joins the running turn at its next step." } else { "Queue: the message waits for the running turn to finish." }, format_args!("{} {}", ui::chord("secondary-enter"), if p.busy_steers { "queues it instead." } else { "steers it instead." })), c, segments("busy", p.busy_steers, &[("Queue", false), ("Steer", true)], c, |p, v| p.busy_steers = v)).into_any_element(),
            ui::setting("Steer grace window", "How long a steer waits as a row you can edit, remove or take back with Escape before it reaches the agent.", c, choose("grace", p.steer_undo_ms, GRACE.iter().map(|ms| (grace(Some(*ms)), *ms)).collect(), |p, v| p.steer_undo_ms = v)).into_any_element(),
            ui::setting("Settings change grace window", "How long a setting picked while the agent works waits on its card before what the running turn can take is steered in. The rest waits for your next send.", c, choose("config-grace", p.config_steer_ms, std::iter::once(None).chain(GRACE.iter().copied().map(Some)).map(|ms| (grace(ms), ms)).collect(), |p, v| p.config_steer_ms = v)).into_any_element(),
        ])))
        .child(ui::section("Threads", c).child(ui::rows(c, vec![
            ui::setting("Details beside every thread", "Context, tools, changes and cost, in a panel on the right.", c, toggle("details", p.details, |p, on| p.details = on)).into_any_element(),
        ])))
        .child(ui::section("Your prompts", c).child(ui::rows(c, vec![
            ui::setting("Prompt history", "What you sent, on every device, so Up can bring it back.", c, button("forget", "Clear").look(Look::Outline).on_click(|_, window, cx| {
                crate::sidebar::confirm("Clear your prompt history?", "The threads keep their messages. Only the list Up walks is emptied.", "Clear", window, cx, |_, cx| store(cx).update(cx, |s, cx| s.write("DELETE", "/api/composer-history", None, &["/api/composer-history"], "Couldn't clear it", cx)))
            })).into_any_element(),
        ])))
        .into_any_element()
}

fn servers(c: &Colors, cx: &App) -> AnyElement {
    let shared = store(cx);
    let s = shared.read(cx);
    let active = s.server().map(|x| x.id.clone());
    let rows = s
        .servers
        .iter()
        .map(|server| {
            let on = Some(&server.id) == active.as_ref();
            let (use_id, name_id, drop_id, name) = (server.id.clone(), server.id.clone(), server.id.clone(), server.name.clone());
            ui::setting(server.name.clone(), server.url.clone(), c, row().gap(px(4.))
                .child(if on { ui::state("Connected", c.success).into_any_element() } else { button(SharedString::from(format!("use-{use_id}")), "Connect").look(Look::Outline).on_click(move |_, _, cx| store(cx).update(cx, |s, cx| s.switch_server(&use_id, cx))).into_any_element() })
                .child(ui::key(SharedString::from(format!("name-{name_id}")), i!("pencil"), "Rename").on_click(move |_, window, cx| {
                    let id = name_id.clone();
                    crate::sidebar::prompt("Rename server", "Name", &name, "Rename", window, cx, move |name, _, cx| store(cx).update(cx, |s, cx| s.rename_server(&id, name, cx)))
                }))
                .child(ui::key(SharedString::from(format!("drop-{drop_id}")), i!("trash"), "Forget").on_click(move |_, window, cx| {
                    let id = drop_id.clone();
                    crate::sidebar::confirm("Forget this server?", "Its address and token are removed from this device. Nothing on the server changes.", "Forget", window, cx, move |_, cx| store(cx).update(cx, |s, cx| s.remove_server(&id, cx)))
                })),
            )
            .into_any_element()
        })
        .collect();
    col()
        .gap(px(12.))
        .child(ui::rows(c, rows))
        .child(row().child(button("add-server", "Add a server").look(Look::Primary).glyph(i!("plus")).on_click(|_, window, cx| {
            crate::sidebar::prompt("Add a server", "http://host:4001/?token=...", "", "Connect", window, cx, |link, _, cx| {
                // The link the server prints carries both halves.
                let (url, token) = link.split_once("token=").map_or((link.clone(), String::new()), |(u, t)| (u.trim_end_matches(['?', '&', '/']).to_string(), t.split('&').next().unwrap_or("").to_string()));
                let added = store(cx).update(cx, |s, cx| s.add_server(url, token, cx));
                cx.spawn(async move |cx| {
                    if let Err(error) = added.await {
                        cx.update(|cx| store(cx).update(cx, |s, cx| s.toast(crate::store::Tone::Error, "Couldn't connect", &error, cx)));
                    }
                })
                .detach();
            })
        })))
        .into_any_element()
}

fn usage(c: &Colors, cx: &App) -> AnyElement {
    let calls = fetch("/api/usage/calls?groupBy=profile", cx);
    let models = fetch("/api/usage/calls?groupBy=model", cx);
    let quota = fetch("/api/quota", cx);
    let table = |answer: &Option<std::rc::Rc<serde_json::Value>>, path: &str| match answer {
        None => waiting(path, c, cx),
        Some(v) => {
            let rows: Vec<AnyElement> = v["groups"].as_array().into_iter().flatten().map(|g| {
                let n = |key: &str| g[key].as_i64().unwrap_or(0);
                let cost = g["costUsd"].as_f64().map(|usd| format!(" \u{b7} ${usd:.2}")).unwrap_or_default();
                let cached = if n("cacheRead") > 0 { format!(", {} cached", ui::tokens(n("cacheRead"))) } else { String::new() };
                ui::setting(g["name"].as_str().unwrap_or("Unknown").to_string(), format!("{} in{cached}, {} out", ui::tokens(n("input")), ui::tokens(n("output"))), c, div().text_size(px(13.)).text_color(c.muted_fg).child(format!("{}{cost}", ui::plural(n("calls") as usize, "call")))).into_any_element()
            }).collect();
            if rows.is_empty() { ui::empty(i!("activity"), "No calls yet", "Usage shows up after the first turn.", c).into_any_element() } else { ui::rows(c, rows).into_any_element() }
        }
    };
    let shared = store(cx);
    let limits: Vec<AnyElement> = quota.iter().flat_map(|v| v.as_array().cloned().unwrap_or_default()).filter(|q| q["windows"].as_array().is_some_and(|w| !w.is_empty())).map(|q| {
        let agent = q["agentId"].as_str().and_then(|id| shared.read(cx).agent(id).map(|a| a.name.clone())).unwrap_or_default();
        let plan = q["planName"].as_str().map(|p| format!(" \u{b7} {p}")).unwrap_or_default();
        col().px(px(16.)).py(px(12.)).gap(px(10.)).child(div().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(format!("{agent}{plan}"))).children(q["windows"].as_array().cloned().unwrap_or_default().into_iter().map(|w| {
            let used = w["usedPercent"].as_f64().or(w["percent"].as_f64()).unwrap_or(0.).clamp(0., 100.) as f32;
            let tone = if used > 90. { c.destructive } else if used > 70. { c.warning } else { c.tint };
            col().gap(px(5.)).child(row().text_size(px(13.)).child(div().flex_1().child(w["label"].as_str().or(w["name"].as_str()).unwrap_or("Limit").to_string())).child(div().text_color(c.muted_fg).child(format!("{used:.0}% used")))).child(div().w_full().h(px(6.)).rounded_full().bg(c.lift).child(div().h_full().w(relative(used / 100.)).rounded_full().bg(tone)))
        })).into_any_element()
    }).collect();
    col()
        .gap(px(32.))
        .when(!limits.is_empty(), |d| d.child(ui::section("Plan limits", c).child(ui::rows(c, limits))))
        .child(ui::section("By profile", c).child(table(&calls, "/api/usage/calls?groupBy=profile")))
        .child(ui::section("By model", c).child(table(&models, "/api/usage/calls?groupBy=model")))
        .into_any_element()
}

fn storage(c: &Colors, cx: &App) -> AnyElement {
    const PATH: &str = "/api/settings/journal-retention";
    let Some(now) = fetch(PATH, cx) else { return waiting(PATH, c, cx) };
    let days = now["days"].as_i64().unwrap_or(30);
    const KEEP: [(&str, i64); 4] = [("7 days", 7), ("30 days", 30), ("90 days", 90), ("Always", -1)];
    let on = KEEP.iter().position(|k| k.1 == days).unwrap_or(usize::MAX);
    let choose = ui::segmented("keep", KEEP.map(|k| k.0), on, |n, _, cx| store(cx).update(cx, |s, cx| s.write("PUT", PATH, Some(serde_json::json!({"days": KEEP[n].1})), &[PATH], "Couldn't change that", cx)));
    ui::rows(c, vec![
        ui::setting("Keep closed journals", "An agent restores a conversation from its own store, so this only affects what can be read here without starting it.", c, choose).into_any_element(),
    ]).into_any_element()
}


impl Render for Settings {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let head = self.section.split('/').next().unwrap_or("").to_string();
        let (_, title, lead, glyph) = groups().flat_map(|(_, _, list)| list).find(|e| e.0 == head).unwrap_or((OVERVIEW, "Settings", "Everything that can be set, on this device and on the server", i!("settings")));
        let body = self.body(window, cx);
        // These say what can be done to them at their own top, so the head is theirs to draw.
        let own = records::section(&head).is_some() || head == "appearance";
        let up = (ui::narrow() && head != OVERVIEW).then(|| {
            row().ml(px(-8.)).mb(px(8.)).child(button("sections", "Settings").look(Look::Ghost).dim(Dim::Md).glyph(i!("arrow-left")).on_click(cx.listener(|this, e: &ClickEvent, window, cx| this.leave(Route::Settings(OVERVIEW.into()), e.clone(), window, cx))))
        });
        let page = col().w_full().children(up).when(!own, |d| d.child(ui::Head::new(title).glyph(glyph).lead(lead).draw(&c))).child(body);
        ui::enter(SharedString::from(format!("enter-{head}")), 200, div().relative().size_full().child(ui::leaf(SharedString::from(format!("settings-{head}")), page)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    /// The dock answers a section by calling back into the page that asked for it.
    #[gpui_kit::test]
    fn a_section_opens_from_the_page_already_showing_one(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::init(cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let cx = cx.add_empty_window();
        let page = cx.update(|window, cx| {
            let dock = cx.new(|cx| dock::Dock::new(window, cx));
            cx.set_global(dock::Current(dock.clone()));
            dock.update(cx, |dock, cx| dock.open(Route::Settings("general".into()), window, cx));
            let page = dock.read(cx).front().and_then(|view| view.downcast::<Settings>().ok()).expect("settings is in front");
            page.update(cx, |page, cx| page.leave(Route::Settings("appearance".into()), ClickEvent::default(), window, cx));
            page
        });
        cx.run_until_parked();
        page.read_with(cx, |page, _| assert_eq!(page.section, "appearance"));
    }
}
