//! Settings: the section that is open. The list of them is the sidebar's, and on a phone the overview's.

use crate::theme::px;
use crate::{
    appearance::Appearance,
    dock,
    float::{self, Contextual as _},
    i, keys,
    pages::{failed, fetch, waiting},
    prefs,
    records::{self, Records},
    route::Route,
    server_settings::{self, Backup, Helpers},
    signals::rows::{self, Row},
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
        ("usage", "Usage", "What is left of each plan, and where the tokens went", i!("gauge")),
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
    /// The side the section came from: the right when it was gone into, the left when it was come back to.
    way: f32,
    /// The open section's own page, for one that holds a form or a choice in progress.
    page: Option<(String, AnyView)>,
    query: Entity<InputState>,
    /// The shortcut waiting for its new keys, and what hears them.
    pressing: Option<(&'static str, FocusHandle, Subscription)>,
    /// Where the Tab key stops at each shortcut.
    stops: std::collections::HashMap<&'static str, FocusHandle>,
}

impl Settings {
    pub fn new(section: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Find a setting"));
        cx.subscribe(&query, |_, _, event: &InputEvent, cx| if matches!(event, InputEvent::Change) { cx.notify() }).detach();
        Self { section, way: 0., page: None, query, pressing: None, stops: Default::default() }
    }

    pub fn show(&mut self, section: String, _: &mut Window, cx: &mut Context<Self>) {
        let head = |s: &str| s.split('/').next().unwrap_or_default().to_string();
        let (from, to) = (head(&self.section), head(&section));
        if from != to {
            self.way = if to == OVERVIEW { -1. } else if from == OVERVIEW { 1. } else { 0. };
        }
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
                (_, "ai") => Some(cx.new(|cx| Helpers::new(cx)).into()),
                (_, "usage") => Some(cx.new(crate::usage::Usage::new).into()),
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
            "storage" => storage(&c, cx),
            "about" => server_settings::about(&c, cx),
            OVERVIEW => self.overview(&c, cx),
            _ => ui::empty(i!("settings"), "No such section", "Pick one from the list.", &c).into_any_element(),
        }
    }

    /// Wait for the keys a shortcut is to have. They are heard ahead of what they do now, or the ones that are taken
    /// could not be given to anything else.
    fn ask_for_keys(&mut self, id: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        let (this, own) = (cx.entity().downgrade(), focus.clone());
        let heard = App::intercept_keystrokes(cx, move |e, window, cx| {
            if own.is_focused(window) {
                cx.stop_propagation();
                let _ = this.update(cx, |this, cx| this.given(&e.keystroke, window, cx));
            }
        });
        self.pressing = Some((id, focus, heard));
        cx.notify();
    }

    fn given(&mut self, stroke: &Keystroke, window: &mut Window, cx: &mut Context<Self>) {
        let Some(id) = self.pressing.as_ref().map(|p| p.0) else { return };
        let chord = keys::pressed(stroke);
        // Until there is something to keep it goes on waiting, and Escape alone leaves it as it was.
        if chord.is_none() && (stroke.key != "escape" || stroke.modifiers.modified()) {
            return;
        }
        self.pressing = None;
        if let Some(stop) = self.stops.get(id) {
            stop.focus(window, cx);
        }
        if let Some(chord) = chord {
            cx.defer(move |cx| keys::rebind(id, Some(chord), cx));
        }
        cx.notify();
    }

    fn keyboard(&mut self, c: &Colors, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        for shortcut in keys::ACTIONS {
            self.stops.entry(shortcut.id).or_insert_with(|| cx.focus_handle());
        }
        let (this, cx) = (&*self, &*cx);
        let groups = keys::SECTIONS.iter().map(|(group, hint)| {
            let lines = keys::ACTIONS.iter().filter(|s| s.section == *group).map(|s| {
                let chord = keys::chord_of(s, cx);
                let own = prefs::get(cx).keys.contains_key(s.id);
                let clash = (!chord.is_empty()).then(|| keys::taken(&chord, s.id, cx)).flatten();
                let waiting = this.pressing.as_ref().filter(|p| p.0 == s.id).map(|p| p.1.clone());
                let (id, stop) = (s.id, this.stops[s.id].clone());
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
                        .into_any_element(),
                    None => row()
                        .gap(px(4.))
                        .when(own, |d| d.child(key(SharedString::from(format!("reset-{id}")), i!("undo-2"), "Back to how it shipped").dim(Dim::Xs).on_click({
                            let stop = stop.clone();
                            move |e, window, cx| {
                                // It goes with what it did, so the keyboard goes on to the keys beside it.
                                if matches!(e, ClickEvent::Keyboard(_)) {
                                    stop.focus(window, cx);
                                }
                                keys::rebind(id, None, cx)
                            }
                        })))
                        .child(
                            row().id(SharedString::from(format!("keys-{id}"))).role(Role::Button).aria_label(format!("Other keys for: {}", s.label)).track_focus(&stop.tab_stop(true)).focus_visible(|d| d.shadow(ui::ring(c))).h(px(26.)).px(px(4.)).rounded_full().cursor_pointer().hover(|s| s.bg(c.hover)).child(if chord.is_empty() { div().px(px(6.)).text_size(px(12.)).text_color(c.muted_fg).child("None").into_any_element() } else { ui::kbd(ui::chord(&chord), c).into_any_element() }).on_click(cx.listener(move |this, _, window, cx| this.ask_for_keys(id, window, cx))),
                        )
                        .into_any_element(),
                };
                ui::setting(s.label, clash.map_or(String::new(), |other| format!("Also opens: {other}")), c, control).into_any_element()
            });
            ui::block(*group, *hint, c, ui::rows(c, lines.collect()))
        });
        let fixed = keys::LISTED
            .iter()
            .map(|(group, hint, list)| ui::block(*group, *hint, c, ui::rows(c, list.iter().map(|(chord, what)| ui::setting(*what, "", c, ui::kbd(ui::chord(chord), c)).into_any_element()).collect())));
        col().gap(px(32.)).children(groups).children(fixed).into_any_element()
    }

    /// Every section there is, for a phone and for whoever is not sure what a thing is called.
    fn overview(&self, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let needle = self.query.read(cx).value().trim().to_lowercase();
        let blocks: Vec<AnyElement> = groups()
            .filter_map(|(title, _, list)| {
                let lines: Vec<Row> = list
                    .into_iter()
                    .filter(|(_, name, lead, _)| needle.is_empty() || format!("{name} {lead}").to_lowercase().contains(&needle))
                    .map(|(id, name, lead, glyph)| {
                        let route = Route::Settings(id.into());
                        let (menu, to) = (route.clone(), route.clone());
                        let el = row()
                            .id(id)
                            .role(Role::Link)
                            .aria_label(name)
                            .w_full()
                            .min_h(px(52.))
                            .px(px(if ui::narrow() { 12. } else { 16. }))
                            .py(px(10.))
                            .gap(px(14.))
                            .cursor_pointer()
                            .hover(|s| s.bg(c.hover))
                            .child(row().justify_center().flex_shrink_0().size(px(36.)).rounded(px(11.)).bg(c.lift).child(icon(glyph, 17., c.foreground)))
                            .child(col().flex_1().min_w_0().child(div().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(name)).child(div().truncate().text_size(px(13.)).text_color(c.muted_fg).child(lead)))
                            .child(icon(i!("chevron-right"), 15., c.muted_fg))
                            .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| this.leave(route.clone(), e.clone(), window, cx)))
                            .context(move |m, _, _| float::opens(m, menu.clone()));
                        rows::row(id, el).to(to)
                    })
                    .collect();
                let look = *c;
                (!lines.is_empty()).then(|| ui::block(title, if title == "Personal" { "Kept on this device." } else { "" }, c, rows::list(SharedString::from(format!("settings-of-{title}")), lines, move |lines| ui::rows(&look, lines))).into_any_element())
            })
            .collect();
        let none = blocks.is_empty();
        col().gap(px(32.)).child(div().max_w(px(420.)).child(Input::new(&self.query).cleanable(true))).children(blocks).when(none, |d| d.child(ui::empty(i!("search"), "No setting by that name", "Try another word.", c))).into_any_element()
    }
}

pub fn toggle(id: &'static str, on: bool, set: fn(&mut prefs::Prefs, bool)) -> Switch {
    Switch::new(id).checked(on).on_click(move |on, _, cx| prefs::update(cx, |p| set(p, *on)))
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
    button(id, said).max_w_full().look(Look::Outline).trailing(i!("chevron-down")).menu(move |menu, _, _| {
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
        .child(ui::block("Sending", "What the Enter key does in the composer.", c, ui::rows(c, vec![
            ui::setting("Enter sends", "Shift Enter always writes a new line. Off, Enter does too, and Ctrl Enter sends.", c, toggle("enter", p.enter_sends, |p, on| p.enter_sends = on)).into_any_element(),
        ])))
        .child(ui::block("While the agent works", "What happens to a message or a setting picked during a turn.", c, ui::rows(c, vec![
            ui::setting("Send button and Enter", format!("{} {}", if p.busy_steers { "Steer: the message joins the running turn at its next step." } else { "Queue: the message waits for the running turn to finish." }, format_args!("{} {}", ui::chord("secondary-enter"), if p.busy_steers { "queues it instead." } else { "steers it instead." })), c, segments("busy", p.busy_steers, &[("Queue", false), ("Steer", true)], c, |p, v| p.busy_steers = v)).into_any_element(),
            ui::setting("Steer grace window", "How long a steer waits as a row you can edit, remove or take back by pressing Escape twice, which stops the turn, before it reaches the agent.", c, choose("grace", p.steer_undo_ms, GRACE.iter().map(|ms| (grace(Some(*ms)), *ms)).collect(), |p, v| p.steer_undo_ms = v)).into_any_element(),
            ui::setting("Settings change grace window", "How long a setting picked while the agent works waits on its card before what the running turn can take is steered in. The rest waits for your next send.", c, choose("config-grace", p.config_steer_ms, std::iter::once(None).chain(GRACE.iter().copied().map(Some)).map(|ms| (grace(ms), ms)).collect(), |p, v| p.config_steer_ms = v)).into_any_element(),
        ])))
        .child(ui::block("Threads", "What stands beside a conversation.", c, ui::rows(c, vec![
            ui::setting("Details beside every thread", "Context, tools, changes and cost, in a panel on the right.", c, toggle("details", p.details, |p, on| p.details = on)).into_any_element(),
        ])))
        .child(ui::block("Your prompts", "Shared by every device on this server.", c, ui::rows(c, vec![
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

fn storage(c: &Colors, cx: &App) -> AnyElement {
    const PATH: &str = "/api/settings/journal-retention";
    const KEEP: [(&str, i64); 4] = [("7 days", 7), ("30 days", 30), ("90 days", 90), ("Always", -1)];
    const KEPT: (&str, &str) = ("Keep closed journals", "An agent restores a conversation from its own store, so this only affects what can be read here without starting it.");
    let kept = match fetch(PATH, cx) {
        Some(now) => {
            let days = now["days"].as_i64().unwrap_or(30);
            let on = KEEP.iter().position(|k| k.1 == days).unwrap_or(usize::MAX);
            ui::setting(KEPT.0, KEPT.1, c, ui::segmented("keep", KEEP.map(|k| k.0), on, |n, _, cx| store(cx).update(cx, |s, cx| s.write("PUT", PATH, Some(serde_json::json!({"days": KEEP[n].1})), &[PATH], "Couldn't change that", cx))))
        }
        None if failed(PATH, cx).is_some() => return waiting(PATH, Empty, c, cx),
        None => ui::setting(KEPT.0, KEPT.1, c, ui::skeleton("keep-coming", 272., 32., c).into_any_element()),
    };
    ui::block("Transcripts", "The server's copy of what was said.", c, ui::rows(c, vec![kept])).into_any_element()
}


impl Render for Settings {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let head = self.section.split('/').next().unwrap_or("").to_string();
        let (_, title, lead, glyph) = groups().flat_map(|(_, _, list)| list).find(|e| e.0 == head).unwrap_or((OVERVIEW, "Settings", "Everything that can be set, on this device and on the server", i!("settings")));
        let body = self.body(window, cx);
        // These say what can be done to them at their own top, so the head is theirs to draw.
        let own = records::section(&head).is_some() || head == "appearance";
        // A form or a list opened inside a section has its own way back, to that section.
        let deep = self.page.as_ref().and_then(|(_, page)| page.clone().downcast::<Records>().ok()).is_some_and(|r| r.read(cx).deep());
        let up = (head != OVERVIEW && !deep).then(|| {
            row().ml(px(-8.)).mb(px(12.)).child(button("sections", "Back").look(Look::Ghost).dim(Dim::Md).glyph(i!("arrow-left")).on_click(|e, window, cx| dock::up(Route::Settings(OVERVIEW.into()), e, window, cx)))
        });
        let page = col().w_full().children(up).when(!own, |d| d.child(ui::Head::new(title).glyph(glyph).lead(lead).draw(&c))).child(body);
        ui::arrive(SharedString::from(format!("enter-{head}")), self.way, div().relative().size_full().child(ui::leaf(SharedString::from(format!("settings-{head}")), page)))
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
        // Beside, back, into, and then the same place again, which is no move.
        for (section, way) in [("mcp", 0.), (OVERVIEW, -1.), ("general", 1.), ("general", 1.)] {
            cx.update(|window, cx| page.update(cx, |page, cx| page.show(section.into(), window, cx)));
            page.read_with(cx, |page, _| assert_eq!(page.way, way, "{section}"));
        }
    }

    /// Keys that are taken are heard here and do nothing, and what waits for them is left with Escape.
    #[gpui_kit::test]
    fn a_shortcut_waits_for_its_keys_ahead_of_everything(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::init(cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
            keys::init(cx);
        });
        let (page, cx) = cx.add_window_view(|window, cx| Settings::new("keyboard".into(), window, cx));
        cx.run_until_parked();
        let waits = |cx: &mut gpui_kit::VisualTestContext| page.read_with(cx, |page, _| page.pressing.is_some());
        let ask = |cx: &mut gpui_kit::VisualTestContext| {
            cx.update(|window, cx| page.update(cx, |page, cx| page.ask_for_keys("zen", window, cx)));
            cx.run_until_parked();
        };
        ask(cx);
        // The Tab key would be of no use as a shortcut, and is not one of them.
        cx.simulate_keystrokes("tab");
        assert!(waits(cx));
        cx.simulate_keystrokes("escape");
        assert!(!waits(cx));
        cx.update(|window, cx| assert!(page.read(cx).stops["zen"].is_focused(window)));
        ask(cx);
        let taken = cx.update(|_, cx| keys::chord_of(keys::ACTIONS.iter().find(|s| s.id == "inbox").unwrap(), cx)).replace("secondary", "ctrl");
        cx.simulate_keystrokes(&taken);
        cx.run_until_parked();
        assert!(!waits(cx));
        cx.update(|_, cx| assert_eq!(keys::spoken("zen", cx), taken));
        cx.update(|_, cx| keys::rebind("zen", None, cx));
    }

    #[gpui_kit::test]
    fn the_way_up_goes_back_only_where_the_overview_was_before(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::init(cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let cx = cx.add_empty_window();
        let dock = cx.update(|window, cx| {
            let dock = cx.new(|cx| dock::Dock::new(window, cx));
            cx.set_global(dock::Current(dock.clone()));
            dock
        });
        let place = |section: &str| Route::Settings(section.into());
        for (from, back, forward) in [(OVERVIEW, vec![], vec![place("general")]), ("appearance", vec![place("appearance"), place("general")], vec![])] {
            cx.update(|window, cx| {
                dock.update(cx, |dock, cx| {
                    dock.open(place(from), window, cx);
                    dock.navigate(place("general"), window, cx);
                });
                dock::up(place(OVERVIEW), &ClickEvent::default(), window, cx);
            });
            cx.run_until_parked();
            dock.read_with(cx, |dock, _| {
                let tab = dock.pane().front().expect("a tab is in front");
                assert_eq!((&tab.route, &tab.back, &tab.forward), (&place(OVERVIEW), &back, &forward), "from {from}");
            });
        }
    }
}
