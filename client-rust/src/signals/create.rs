//! A new signal: from a template or a blank canvas, on a project. It asks for what the template says
//! it cannot do without, and lands in the builder as a draft.

use super::{STALE, kit, rows::{self, Row}, signal, words::{slug, text}};
use crate::{
    dock, float, i,
    pages::{failed, fetch, waiting},
    store::{Tone, store},
    theme::{Colors, MONO, colors, px},
    ui::{self, Dim, Glyph, Input, Look, button, col, icon, key, row},
};
use gpui_kit::{component::input::{InputEvent, InputState}, prelude::FluentBuilder as _, *};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

const PATH: &str = "/api/signals/templates";
const KINDS: [(&str, &str); 8] = [("", "All"), ("code", "Code"), ("agents", "Agents"), ("board", "Board"), ("ops", "Ops"), ("inbox", "Inbox"), ("personal", "Personal"), ("sales", "Sales")];
/// The shortest secret the server keeps.
const SECRET: usize = 16;

fn glyph(slug: &str) -> Glyph {
    match slug {
        "pr-review" => i!("git-pull-request"),
        "bug-triage" => i!("bug"),
        "inbox-reply" => i!("inbox"),
        "daily-standup" => i!("clock"),
        "weekly-planner" => i!("calendar-days"),
        "test-on-push" => i!("flask-conical"),
        "release-notes" => i!("scroll-text"),
        "dependency-audit" => i!("package"),
        "failed-turn-followup" => i!("bell-ring"),
        "permission-watchdog" => i!("hand"),
        "board-card-agent" => i!("bot"),
        "board-card-triage" => i!("square-kanban"),
        "uptime-check" => i!("activity"),
        "webhook-agent" => i!("webhook"),
        "zoom-team-chat" => i!("webcam"),
        "docs-drift" => i!("book-open"),
        "research-brief" => i!("search"),
        "sdr-lead-outreach" => i!("phone-outgoing"),
        "sdr-call-attempt" => i!("phone-call"),
        "sdr-no-answer" => i!("phone-off"),
        "sdr-busy-retry" => i!("phone-forwarded"),
        "sdr-conversation" => i!("messages-square"),
        "sdr-line-drop" => i!("unplug"),
        "sdr-wrong-contact" => i!("user-x"),
        "sdr-handoff" => i!("handshake"),
        "sdr-demo-booking" => i!("calendar-check"),
        "sdr-inbound-call" => i!("phone-incoming"),
        "sdr-missed-call" => i!("phone-missed"),
        _ => i!("radio"),
    }
}

fn started(trigger: &str) -> String {
    match trigger {
        "manual" => "Started by hand",
        "webhook" => "Webhook",
        "event" => "On an event",
        "schedule" => "On a schedule",
        "poll" => "Polls a source",
        other => other,
    }
    .into()
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map_or(&[], Vec::as_slice)
}

/// Whether a template is of this kind and says these words anywhere a reader can see.
fn fits(t: &Value, kind: &str, needle: &str) -> bool {
    let own = text(&t["category"]);
    let words = || {
        let steps = list(t, "steps").iter().map(|s| format!("{} {}", text(&s["name"]), text(&s["notes"])));
        [text(&t["name"]), text(&t["description"])].into_iter().chain(steps).collect::<Vec<_>>().join(" ").to_lowercase()
    };
    (kind.is_empty() || own.is_empty() || own == kind) && (needle.is_empty() || words().contains(needle))
}

/// The settings it will not start without, each with what its schema says of it.
fn needed(t: &Value) -> Vec<(String, Value)> {
    let schema = &t["settingsSchema"];
    list(schema, "required").iter().filter_map(Value::as_str).filter_map(|k| Some((k.to_string(), schema["properties"].get(k)?.clone()))).collect()
}

fn wants_address(key: &str, field: &Value) -> bool {
    [key.to_string(), text(&field["title"]), text(&field["description"])].iter().any(|s| s.to_lowercase().contains("url"))
}

pub struct Create {
    /// Empty is the blank canvas.
    chosen: String,
    kind: usize,
    query: Entity<InputState>,
    name: Entity<InputState>,
    project: String,
    projects_open: bool,
    /// What each template was told, so looking at another loses none of it.
    typed: HashMap<String, Entity<InputState>>,
    busy: bool,
    scroll: ScrollHandle,
}

pub fn open(window: &mut Window, cx: &mut App) {
    let view = cx.new(|cx| {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Search templates"));
        let name = cx.new(|cx| InputState::new(window, cx).placeholder("Release notes on tag"));
        for input in [&query, &name] {
            cx.subscribe(input, |_, _, e: &InputEvent, cx| if matches!(e, InputEvent::Change) { cx.notify() }).detach();
        }
        let project = store(cx).read(cx).projects.first().map(|p| p.id.clone()).unwrap_or_default();
        Create { chosen: String::new(), kind: 0, query, name, project, projects_open: false, typed: HashMap::new(), busy: false, scroll: ScrollHandle::new() }
    });
    float::view("new-signal", None, 768., view.into(), window, cx);
}

impl Create {
    fn input(&mut self, slot: String, start: String, hint: String, secret: bool, window: &mut Window, cx: &mut Context<Self>) -> Entity<InputState> {
        if let Some(input) = self.typed.get(&slot) {
            return input.clone();
        }
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(hint).masked(secret).default_value(start));
        cx.subscribe(&input, |_, _, e: &InputEvent, cx| if matches!(e, InputEvent::Change) { cx.notify() }).detach();
        self.typed.insert(slot, input.clone());
        input
    }

    fn said(&self, slot: &str, cx: &App) -> String {
        self.typed.get(slot).map(|i| i.read(cx).value().to_string()).unwrap_or_default()
    }

    fn ready(&self, chosen: Option<&Value>, cx: &App) -> bool {
        let Some(t) = chosen else { return !self.project.is_empty() && slug(&self.name.read(cx).value()).len() >= 2 };
        let settings = needed(t).iter().all(|(k, _)| !self.said(&format!("{}/set/{k}", self.chosen), cx).trim().is_empty());
        let secrets = list(t, "triggerSecrets").iter().all(|s| {
            let n = self.said(&format!("{}/secret/{}", self.chosen, text(&s["triggerId"])), cx).chars().count();
            n == 0 || n >= SECRET
        });
        !self.project.is_empty() && settings && secrets
    }

    fn create(&mut self, chosen: Option<Value>, cx: &mut Context<Self>, window: &mut Window) {
        let (path, body) = match &chosen {
            Some(t) => {
                let settings: Map<String, Value> = needed(t).into_iter().map(|(k, _)| { let v = self.said(&format!("{}/set/{k}", self.chosen), cx); (k, json!(v.trim())) }).collect();
                let secrets: Map<String, Value> = list(t, "triggerSecrets").iter().map(|s| text(&s["triggerId"])).map(|id| { let v = self.said(&format!("{}/secret/{id}", self.chosen), cx); (id, v) }).filter(|(_, v)| !v.is_empty()).map(|(k, v)| (k, json!(v))).collect();
                (format!("{PATH}/{}/install", crate::net::encode(&self.chosen)), json!({"projectId": self.project, "settings": settings, "triggerSecrets": secrets}))
            }
            None => {
                let name = self.name.read(cx).value().trim().to_string();
                ("/api/signals".into(), json!({"slug": slug(&name), "name": name, "projectId": self.project}))
            }
        };
        self.busy = true;
        let call = store(cx).update(cx, |s, cx| s.call("POST", &path, Some(body), cx));
        cx.spawn_in(window, async move |this, cx| {
            let result = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                match result {
                    Ok(made) => {
                        let beside: Vec<String> = list(&made, "alongside").iter().map(|a| text(&a["name"])).collect();
                        store(cx).update(cx, |s, cx| {
                            if !beside.is_empty() {
                                s.toast(Tone::Success, &format!("Also installed: {}", beside.join(", ")), "", cx);
                            }
                            s.invalidate(STALE, cx);
                        });
                        let route = signal(&text(&made["signal"]["id"]));
                        window.defer(cx, move |window, cx| {
                            float::close(window, cx);
                            dock::navigate(route, false, window, cx);
                        });
                    }
                    Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't make the signal", &error, cx)),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn tile(&self, id: String, mark: Glyph, blank: bool, title: String, taken: bool, says: String, foot: String, c: &Colors, cx: &Context<Self>) -> Row {
        let on = self.chosen == id;
        let (pick, key) = (id.clone(), id.clone());
        let hover = c.hover;
        let el = kit::inset(c)
            .id(SharedString::from(format!("template-{id}")))
            .role(Role::RadioButton)
            .aria_label(title.clone())
            .aria_selected(on)
            .flex_row()
            .items_start()
            .gap(px(12.))
            .p(px(12.))
            .when(on, |d| d.bg(c.background.blend(c.muted.opacity(0.5))).border_color(c.primary).shadow(vec![BoxShadow::new(px(0.), px(0.), c.primary).spread_radius(px(1.))]))
            .map(|d| if taken { d.opacity(0.5) } else { d.cursor_pointer().hover(move |s| s.bg(hover)).on_click(cx.listener(move |this, _, _, cx| { this.chosen = pick.clone(); cx.notify(); })) })
            .child(row().flex_shrink_0().justify_center().size(px(32.)).rounded(px(9.)).bg(if blank { c.muted } else { c.primary.opacity(0.1) }).child(icon(mark, 16., if blank { c.muted_fg } else { c.primary })))
            .child(
                col()
                    .flex_1()
                    .min_w_0()
                    .child(row().gap(px(8.)).child(div().min_w_0().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(title)).when(taken, |d| d.child(div().flex_shrink_0().text_size(px(11.)).text_color(c.muted_fg).child("installed"))))
                    .child(kit::small(says, c).line_clamp(2).text_ellipsis())
                    .when(!foot.is_empty(), |d| d.child(div().mt(px(4.)).text_size(px(11.)).line_height(px(16.)).text_color(c.muted_fg.opacity(0.8)).child(foot))),
            );
        if taken { rows::still(el) } else { rows::row(key, el) }
    }

    /// Everything the chosen template says about itself, and what it asks for.
    fn about(&mut self, t: &Value, window: &mut Window, c: &Colors, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let mut out = Vec::new();
        let heading = |s: &'static str| div().text_size(px(12.)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).child(s);
        let tiny = |s: String| div().text_size(px(11.)).line_height(px(16.)).text_color(c.muted_fg).child(s);
        // The name and what it does run on as one text, so they wrap as one.
        let pair = |name: String, notes: String| {
            let bold = HighlightStyle { color: Some(c.foreground), font_weight: Some(FontWeight::MEDIUM), ..Default::default() };
            let at = 0..name.len();
            div().flex_1().min_w_0().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(StyledText::new(format!("{name} {notes}")).with_highlights([(at, bold)]))
        };
        let steps = list(t, "steps");
        let setup: Vec<String> = list(t, "setup").iter().map(text).collect();
        if !steps.is_empty() {
            let lines = steps.iter().enumerate().map(|(n, s)| {
                row().items_start().gap(px(8.)).child(row().flex_shrink_0().justify_center().size(px(20.)).rounded_full().bg(c.muted).font_family(MONO).text_size(px(10.)).text_color(c.muted_fg).child((n + 1).to_string())).child(pair(text(&s["name"]), text(&s["notes"])).pt(px(2.)))
            });
            out.push(kit::inset(c).p(px(12.)).gap(px(8.)).child(heading("What it does, step by step")).child(col().gap(px(6.)).children(lines)).when(!setup.is_empty(), |d| d.child(tiny(format!("Needs: {}", setup.join("; "))))).into_any_element());
        }
        let (requires, scenarios) = (list(t, "requires"), list(t, "scenarios"));
        if !requires.is_empty() || !scenarios.is_empty() {
            let names = requires.iter().map(|r| text(&r["name"])).collect::<Vec<_>>().join(", ");
            out.push(
                kit::inset(c)
                    .p(px(12.))
                    .gap(px(8.))
                    .when(!requires.is_empty(), |d| d.child(pair("Also installs".into(), format!("the signals it runs as subflows, where the project does not have them yet: {names}.")).flex_none()))
                    .when(!scenarios.is_empty(), |d| d.child(heading("Scenarios it comes with")).child(col().gap(px(4.)).children(scenarios.iter().map(|s| pair(text(&s["name"]), text(&s["description"])).flex_none()))).child(tiny("Each is a saved simulation: open Simulate in the builder to run or change one.".into())))
                    .into_any_element(),
            );
        }
        let (settings, secrets) = (needed(t), list(t, "triggerSecrets"));
        if !settings.is_empty() || !secrets.is_empty() {
            let own = self.chosen.clone();
            let base = store(cx).read(cx).server().map(|s| s.url.trim_end_matches('/').to_string()).unwrap_or_default();
            let mut asks = Vec::new();
            for (key, field) in &settings {
                // An address a sender must reach starts as this server's, to be made the public one.
                let start = if wants_address(key, field) { base.clone() } else { String::new() };
                let says = text(&field["description"]);
                let input = self.input(format!("{own}/set/{key}"), start, says.clone(), false, window, cx);
                asks.push(col().gap(px(4.)).child(kit::small(field["title"].as_str().unwrap_or(key).to_string(), c)).child(Input::new(&input)).when(!says.is_empty(), |d| d.child(tiny(says))).into_any_element());
            }
            for s in secrets {
                let slot = format!("{own}/secret/{}", text(&s["triggerId"]));
                let input = self.input(slot.clone(), String::new(), "Paste it, or leave empty to add it later".into(), true, window, cx);
                let short = (1..SECRET).contains(&self.said(&slot, cx).chars().count());
                let hint = text(&s["hint"]);
                asks.push(col().gap(px(4.)).child(kit::small(text(&s["label"]), c)).child(Input::new(&input)).when(!hint.is_empty(), |d| d.child(tiny(hint))).when(short, |d| d.child(tiny("At least 16 characters (the stored-secret rule).".into()).text_color(c.destructive))).into_any_element());
            }
            out.push(kit::inset(c).p(px(12.)).gap(px(12.)).child(heading("What it needs")).children(asks).into_any_element());
        }
        out
    }
}

/// A template that is not known yet, as `tile` draws one.
fn coming(n: usize, c: &Colors) -> AnyElement {
    let bar = |k: usize, w: f32, h: f32| ui::skeleton(("template-coming", n * 5 + k), w, h, c);
    kit::inset(c)
        .flex_row()
        .items_start()
        .gap(px(12.))
        .p(px(12.))
        .child(div().flex_shrink_0().child(bar(0, 32., 32.)))
        .child(col().flex_1().min_w_0().pt(px(4.)).gap(px(8.)).child(bar(1, 104. + ((n * 37) % 60) as f32, 12.)).child(bar(2, 260., 10.)).child(bar(3, 200. - ((n * 23) % 70) as f32, 10.)).child(bar(4, 90., 9.)))
        .into_any_element()
}

impl Render for Create {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let narrow = ui::narrow();
        let answer = fetch(PATH, cx);
        let all = answer.as_ref().map_or(&[][..], |v| list(v, "templates"));
        if self.project.is_empty() {
            self.project = store(cx).read(cx).projects.first().map(|p| p.id.clone()).unwrap_or_default();
        }
        let needle = self.query.read(cx).value().trim().to_lowercase();
        let chosen = all.iter().find(|t| !self.chosen.is_empty() && t["slug"] == *self.chosen).cloned();
        let mut tiles = vec![self.tile(String::new(), i!("file"), true, "Blank".into(), false, "A manual trigger and an empty canvas.".into(), String::new(), &c, cx)];
        let shown: Vec<&Value> = all.iter().filter(|t| fits(t, KINDS[self.kind].0, &needle)).collect();
        let nobody = shown.is_empty() && answer.is_some();
        tiles.extend(shown.into_iter().map(|t| {
            let own = text(&t["slug"]);
            let (steps, scenarios) = (list(t, "steps").len(), list(t, "scenarios").len());
            let foot = [t["trigger"].as_str().map(started), (steps > 0).then(|| format!("{steps} steps")), (scenarios > 0).then(|| ui::plural(scenarios, "scenario"))].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ");
            self.tile(own.clone(), glyph(&own), false, text(&t["name"]), !t["existing"].is_null(), text(&t["description"]), foot, &c, cx)
        }));
        let refused = answer.is_none() && failed(PATH, cx).is_some();
        if answer.is_none() && !refused {
            tiles.extend((0..5).map(|n| rows::still(coming(n, &c))));
        }
        let about = chosen.as_ref().map(|t| self.about(t, window, &c, cx)).unwrap_or_default();
        let kinds = KINDS.iter().enumerate().map(|(n, (_, label))| {
            let on = n == self.kind;
            let (hover, fg) = (c.muted, c.foreground);
            rows::row(*label, row()
                .id(("kind", n))
                .role(Role::Tab)
                .aria_label(*label)
                .aria_selected(on)
                .h(px(28.))
                .px(px(10.))
                .rounded(px(8.))
                .cursor_pointer()
                .text_size(px(12.))
                .font_weight(FontWeight::MEDIUM)
                .map(|d| if on { d.bg(c.foreground).text_color(c.background) } else { d.text_color(c.muted_fg).hover(move |s| s.bg(hover).text_color(fg)) })
                .child(*label)
                .on_click(cx.listener(move |this, _, _, cx| { this.kind = n; cx.notify(); })))
        }).collect();
        let kinds = rows::list("kinds", kinds, |kinds| row().flex_wrap().gap(px(4.)).children(kinds)).across().round();
        let search = row().when(narrow, |d| d.w_full()).when(!narrow, |d| d.w(px(192.))).h(px(32.)).px(px(10.)).gap(px(8.)).rounded(px(10.)).bg(c.well).child(icon(i!("search"), 14., c.muted_fg)).child(div().flex_1().min_w_0().child(Input::new(&self.query).appearance(false)));
        let shared = store(cx);
        let projects: Vec<(String, String)> = shared.read(cx).projects.iter().map(|p| (p.id.clone(), p.name.clone())).collect();
        let named = projects.iter().find(|(id, _)| *id == self.project).map(|(_, n)| n.clone());
        // A menu would take the place of this dialog, so the projects open under their own box.
        let opened = self.projects_open;
        let (this, picked) = (cx.entity().downgrade(), self.project.clone());
        let choices = ui::fold("projects", opened, window, cx, |_, cx| {
            let hover = c.hover;
            let lines = projects.iter().enumerate().map(|(n, (id, name))| {
                let (this, id, on) = (this.clone(), id.clone(), *id == picked);
                rows::row(id.clone(), row().id(("project", n)).role(Role::ListBoxOption).aria_label(name.clone()).aria_selected(on).h(px(30.)).flex_shrink_0().px(px(8.)).gap(px(8.)).rounded(px(8.)).cursor_pointer().hover(move |s| s.bg(hover)).text_size(px(13.5)).child(ui::project_face(&id, 16., cx)).child(div().flex_1().min_w_0().truncate().child(name.clone())).when(on, |d| d.child(icon(i!("check"), 14., c.tint)))
                    .on_click(move |e, window, cx| {
                        // The list goes, and the keyboard with it: back to the box it came out of, which is the stop before it.
                        if matches!(e, ClickEvent::Keyboard(_)) {
                            window.focus_prev(cx);
                        }
                        let _ = this.update(cx, |this, cx| { this.project = id.clone(); this.projects_open = false; cx.notify(); });
                    }))
            }).collect();
            let at = opened.then(|| picked.clone());
            rows::list("project-list", lines, move |lines| div().child(kit::inset(&c).id("project-lines").mt(px(4.)).max_h(px(180.)).overflow_y_scroll().p(px(4.)).children(lines))).from(at).into_any_element()
        });
        let project = col().gap(px(4.)).child(kit::small("Project", &c)).child(kit::select("project-box", named.clone().unwrap_or("Pick one".into()), named.is_some(), &c).w_full().on_click(cx.listener(|this, _, _, cx| { this.projects_open = !this.projects_open; cx.notify(); }))).children(choices);
        let address = slug(&self.name.read(cx).value());
        let note = div().text_size(px(11.)).line_height(px(16.)).text_color(c.muted_fg).child("Each Agent turn step picks its own agent and profile; empty uses the project's default.");
        let ready = self.ready(chosen.as_ref(), cx) && !self.busy;
        let made = chosen.clone();
        let cols = if narrow { 1 } else { 2 };
        col()
            .w_full()
            .h((window.viewport_size().height - gpui_kit::px(48.)).min(px(700.)))
            .capture_action(|_: &gpui_kit::component::input::Escape, window, cx| {
                cx.stop_propagation();
                window.defer(cx, float::close);
            })
            .child(
                row()
                    .items_start()
                    .flex_shrink_0()
                    .px(px(24.))
                    .pt(px(20.))
                    .pb(px(18.))
                    .border_b_1()
                    .border_color(c.border)
                    .child(col().flex_1().gap(px(6.)).child(div().text_size(px(16.)).line_height(px(22.)).font_weight(FontWeight::MEDIUM).child("New signal")).child(div().text_size(px(14.)).line_height(px(20.)).text_color(c.muted_fg).child("A template is a starting point; every step stays editable in the builder.")))
                    .child(key("close-new", i!("x"), "Close").on_click(|_, window, cx| float::close(window, cx))),
            )
            .child(
                div().id("new-body").flex_1().min_h_0().overflow_y_scroll().track_scroll(&self.scroll).child(
                    col()
                        .px(px(24.))
                        .py(px(20.))
                        .gap(px(12.))
                        .child(row().flex_wrap().gap(px(8.)).child(kinds).when(!narrow, |d| d.child(div().flex_1())).child(search))
                        .child(rows::list("templates", tiles, move |tiles| kit::tiles(cols, 8., tiles)).grid(cols).round())
                        .when(nobody, |d| d.child(kit::small("No template matches.", &c).p(px(12.))))
                        .when(refused, |d| d.child(waiting(PATH, Empty, &c, cx)))
                        .children(about)
                        .when(chosen.is_none(), |d| d.child(col().gap(px(4.)).child(kit::small("Name", &c)).child(Input::new(&self.name)).when(!address.is_empty(), |d| d.child(kit::small(address, &c).font_family(MONO)))))
                        .child(if narrow { col().gap(px(8.)).child(project).child(note) } else { row().items_end().gap(px(12.)).child(project.flex_1()).child(note.flex_1()) }),
                ),
            )
            .child(
                row()
                    .flex_shrink_0()
                    .justify_end()
                    .gap(px(8.))
                    .px(px(24.))
                    .py(px(16.))
                    .border_t_1()
                    .border_color(c.border)
                    .child(button("cancel-new", "Cancel").look(Look::Outline).dim(Dim::Md).on_click(|_, window, cx| float::close(window, cx)))
                    .child(button("create-draft", "Create draft").look(Look::Primary).dim(Dim::Md).disabled(!ready).busy(self.busy).on_click(cx.listener(move |this, _, window, cx| this.create(made.clone(), cx, window)))),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn template() -> Value {
        json!({"name": "Zoom chat", "description": "Answers", "category": "inbox", "steps": [{"name": "Parse", "notes": "Reads the body"}],
            "settingsSchema": {"required": ["publicUrl", "gone"], "properties": {"publicUrl": {"title": "Public address"}, "tone": {}}}})
    }

    #[test]
    fn a_template_is_found_by_what_its_steps_say() {
        let t = template();
        assert!(fits(&t, "", "reads the body") && fits(&t, "inbox", "") && !fits(&t, "code", "") && !fits(&t, "", "github"));
        // One from a server that does not sort them is in every kind.
        assert!(fits(&json!({"name": "Old"}), "code", ""));
    }

    #[test]
    fn it_asks_only_for_what_the_schema_knows() {
        let asked = needed(&template());
        assert_eq!(asked.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), ["publicUrl"]);
        assert!(wants_address("publicUrl", &json!({})) && wants_address("base", &json!({"title": "Server URL"})) && !wants_address("repo", &json!({})));
        assert!(needed(&json!({"settingsSchema": null})).is_empty());
    }
}
