//! A project's own page: its threads, its numbers, and the ways into its folder.

use crate::theme::px;
use crate::{
    coming,
    dock::{self, go},
    i,
    pages::{failed, fetch, tabs, unlisted, waiting},
    route::Route,
    signals::rows::{self, Row},
    store::{Activity, Listed, store},
    theme::{Colors, colors},
    ui::{self, Dim, Glyph, Look, button, col, icon, key, row, time},
};
use crate::{float::{self, Contextual as _, Item}, ui::Input};
use gpui_kit::{component::input::InputState, prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::rc::Rc;

/// What a row can do, for a key in it and for a line of its menu.
type Do = Rc<dyn Fn(&mut Window, &mut App)>;

fn on(act: &Do) -> impl Fn(&ClickEvent, &mut Window, &mut App) + use<> {
    let act = act.clone();
    move |_, window, cx| act(window, cx)
}

#[derive(Clone, Copy, PartialEq)]
enum View {
    Overview,
    Threads,
    Import,
    Commands,
    Defaults,
}

pub struct ProjectPage {
    id: String,
    view: View,
    /// The pair whose own conversations are listed, and those picked from them.
    pair: Option<(String, String)>,
    found: Option<Result<Vec<Value>, String>>,
    picked: std::collections::BTreeSet<String>,
    busy: bool,
    /// The command being written: the row it replaces, its name, its line and its folder.
    writing: Option<(Option<String>, [Entity<InputState>; 3])>,
}

/// One thread as a line of a page, the same row wherever a page lists threads.
fn thread_line(id: &str, c: &Colors, cx: &App) -> Option<Row> {
    let shared = store(cx);
    let s = shared.read(cx);
    let session = s.session(id)?;
    let (glyph, tone): (Glyph, Hsla) = match s.activity(session, cx) {
        Activity::Running | Activity::Opening => (i!("loader-circle"), c.foreground),
        Activity::Background => (i!("circle"), c.foreground),
        Activity::Waiting => (i!("circle-question-mark"), c.warning),
        Activity::Failed => (i!("circle-alert"), c.destructive),
        Activity::Idle => (i!("daedalus"), c.muted_fg),
    };
    let agent = s.agent(&session.agent_id).map_or(session.agent_id.clone(), |a| a.name.clone());
    let route = Route::Thread(session.id.clone());
    let (own, to) = (session.clone(), route.clone());
    Some(rows::row(
        id.to_string(),
        row()
            .id(SharedString::from(format!("line-{id}")))
            .role(Role::Link)
            .aria_label(session.title.clone())
            .w_full()
            .px(px(16.))
            .py(px(10.))
            .gap(px(12.))
            .cursor_pointer()
            .hover(|s| s.bg(c.hover))
            .child(icon(glyph, 16., tone))
            .child(col().flex_1().min_w_0().child(div().truncate().text_size(px(14.)).child(session.title.clone())).child(div().truncate().text_size(px(12.)).text_color(c.muted_fg).child(format!("{agent} \u{b7} {}", s.model_label(session)))))
            .child(div().text_size(px(12.)).text_color(c.muted_fg).child(time::age(session.activity_at())))
            .on_click(move |e, window, cx| go(route.clone(), e, window, cx))
            .context(move |menu, _, _| crate::sidebar::thread_menu(menu, &own)),
    ).to(to))
}

/// A number and what it counts. Nothing is one that is still being read: a nought that turns into four hundred
/// is taken back.
pub fn figure(label: &'static str, value: Option<String>, c: &Colors) -> Div {
    let value = match value {
        Some(value) => div().text_size(px(22.)).line_height(px(28.)).font_weight(FontWeight::MEDIUM).child(value).into_any_element(),
        None => row().h(px(28.)).child(ui::skeleton(label, 52., 18., c)).into_any_element(),
    };
    col().px(px(16.)).py(px(12.)).gap(px(2.)).rounded(px(14.)).bg(c.well).child(div().text_size(px(12.)).text_color(c.muted_fg).child(label)).child(value)
}

/// The page before anything of the project is known.
fn shape(c: &Colors) -> Div {
    let bar = |n: usize, w: f32, h: f32| ui::skeleton(("project-coming", n), w, h, c);
    let head = row().w_full().gap(px(16.)).pb(px(24.)).border_b_1().border_color(c.rim).child(div().flex_shrink_0().child(bar(0, 40., 40.))).child(col().flex_1().min_w_0().gap(px(10.)).child(bar(1, 200., 20.)).child(bar(2, 300., 12.)));
    let figures = div().grid().grid_cols(if ui::narrow() { 2 } else { 4 }).gap(px(10.)).children((0..4usize).map(|n| col().px(px(16.)).py(px(14.)).gap(px(12.)).rounded(px(14.)).bg(c.well).child(bar(4 + n * 2, 64., 10.)).child(bar(5 + n * 2, 52., 18.))));
    col().gap(px(24.)).child(head).child(bar(3, 380., 32.)).child(figures).child(ui::rows(c, coming::rows("work-coming", 5, px(59.), c)))
}

impl ProjectPage {
    pub fn new(id: String, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { id, view: View::Overview, pair: None, found: None, picked: Default::default(), busy: false, writing: None }
    }

    fn overview(&self, threads: &[String], c: &Colors, cx: &Context<Self>) -> AnyElement {
        let path = format!("/api/projects/{}/stats", self.id);
        let read = fetch(&path, cx);
        let refused = read.is_none() && failed(&path, cx).is_some();
        let stats = read.as_deref().unwrap_or(&Value::Null);
        let n = |v: &Value| v.as_i64().unwrap_or(0);
        let said = |v: &Value| if refused { Some("\u{2013}".to_string()) } else { read.as_ref().map(|_| n(v).to_string()) };
        let days: Vec<(String, i64)> = stats["activity"].as_array().into_iter().flatten().map(|d| (d["day"].as_str().unwrap_or_default().to_string(), n(&d["turns"]))).collect();
        let top = days.iter().map(|d| d.1).max().unwrap_or(1).max(1);
        let place = |id: &'static str, glyph: Glyph, title: &'static str, detail: &'static str, route: Route| {
            let (menu, to) = (route.clone(), route.clone());
            let el = row()
                .id(id)
                .role(Role::Link)
                .aria_label(title)
                .flex_1()
                .min_w(px(190.))
                .px(px(14.))
                .py(px(12.))
                .gap(px(12.))
                .rounded(px(14.))
                .bg(c.well)
                .cursor_pointer()
                .hover(|s| s.border_color(c.ring))
                .child(icon(glyph, 18., c.foreground))
                .child(col().min_w_0().child(div().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(title)).child(div().text_size(px(12.)).text_color(c.muted_fg).truncate().child(detail)))
                .on_click(move |e, window, cx| go(route.clone(), e, window, cx))
                .context(move |m, _, _| float::opens(m, menu.clone()));
            rows::row(id, el).to(to)
        };
        let places = vec![
            place("files", i!("folder-tree"), "Files", "Browse and edit", Route::Files(self.id.clone(), None)),
            place("changes", i!("git-compare"), "Changes", "Review and commit", Route::Changes(self.id.clone())),
            place("terminal", i!("square-terminal"), "Terminal", "A shell in this folder", Route::Terminal(self.id.clone())),
        ];
        col()
            .gap(px(24.))
            .when(stats["cwdExists"] == false, |d| d.child(ui::notice(i!("circle-alert"), c.warning, "The folder is missing", "It is made again when a thread starts here.", c)))
            .child(rows::list("project-places", places, |places| row().flex_wrap().gap(px(10.)).children(places)).across())
            .child(
                div().grid().grid_cols(if ui::narrow() { 2 } else { 4 }).gap(px(10.))
                    .child(figure("Threads", said(&stats["threads"]["total"]), c))
                    .child(figure("Turns", said(&stats["turns"]), c))
                    .child(figure("Workflow runs", said(&stats["workflows"]["total"]), c))
                    .child(figure("Knowledge", said(&stats["knowledge"]), c)),
            )
            .when(read.is_none() && !refused, |d| d.child(ui::section("Turns a day", c).child(coming::chart("day-coming", 30, 96., c).px(px(4.)))))
            .when(!days.is_empty(), |d| {
                d.child(ui::section("Turns a day", c).child(
                    row().items_end().h(px(96.)).gap(px(3.)).px(px(4.)).children(days.iter().enumerate().map(|(n, (day, turns))| {
                        let tip: SharedString = format!("{day}: {}", ui::plural(*turns as usize, "turn")).into();
                        div().id(("day", n)).flex_1().max_w(px(28.)).h(px(4. + 88. * *turns as f32 / top as f32)).rounded(px(4.)).bg(if *turns > 0 { c.tint } else { c.lift }).tooltip(ui::tip_of(tip))
                    })),
                ))
            })
            .child(ui::section("Recent threads", c).child(self.list(&threads[..threads.len().min(6)], c, cx)))
            .into_any_element()
    }

    fn look(&mut self, cx: &mut Context<Self>) {
        let Some((profile, agent)) = self.pair.clone() else { return };
        self.found = None;
        self.picked.clear();
        self.busy = true;
        let body = json!({"profileId": profile, "agentId": agent, "projectId": self.id});
        let call = store(cx).update(cx, |s, cx| s.call("POST", "/api/sessions/importable", Some(body), cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                this.found = Some(match result {
                    Ok(v) if v["supported"] == false => Err("This agent does not list its conversations.".into()),
                    Ok(v) => Ok(v["sessions"].as_array().cloned().unwrap_or_default()),
                    Err(error) => Err(error.to_string()),
                });
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn bring(&mut self, cx: &mut Context<Self>) {
        let (Some((profile, agent)), Some(Ok(found))) = (self.pair.clone(), &self.found) else { return };
        let chosen: Vec<Value> = found.iter().filter(|s| self.picked.contains(s["acpSessionId"].as_str().unwrap_or_default())).map(|s| json!({"acpSessionId": s["acpSessionId"], "title": s["title"], "updatedAt": s["updatedAt"], "projectId": self.id})).collect();
        self.busy = true;
        let body = json!({"profileId": profile, "agentId": agent, "sessions": chosen});
        let call = store(cx).update(cx, |s, cx| s.call("POST", "/api/sessions/import", Some(body), cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                store(cx).update(cx, |s, cx| {
                    match &result {
                        Ok(v) => {
                            let count = |k: &str| v[k].as_array().map_or(0, Vec::len);
                            let left = count("skipped");
                            s.toast(crate::store::Tone::Success, &format!("{} brought in", ui::plural(count("created"), "thread")), &if left > 0 { format!("{left} were here already") } else { String::new() }, cx);
                        }
                        Err(error) => s.failed("Couldn't import", error, cx),
                    }
                    s.refresh_sessions(cx);
                });
                if result.is_ok() {
                    this.view = View::Threads;
                    this.picked.clear();
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn import(&self, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let shared = store(cx);
        let s = shared.read(cx);
        let mut pairs = Vec::new();
        for p in s.profiles.iter().filter(|p| !p.hidden && !p.disabled) {
            for a in p.agents.keys() {
                let name = format!("{} / {}", s.agent(a).map_or(a.clone(), |x| x.name.clone()), p.name);
                pairs.push((name.into(), json!([p.id, a]), self.pair.as_ref() == Some(&(p.id.clone(), a.clone()))));
            }
        }
        let face = pairs.iter().find(|p: &&(SharedString, Value, bool)| p.2).map_or("Pick an agent".into(), |p| p.0.clone());
        let head = row()
            .gap(px(8.))
            .child(crate::pages::picker("pair", face, Some(i!("bot")), pairs, cx, |this, v, _, cx| {
                this.pair = Some((v[0].as_str().unwrap_or_default().into(), v[1].as_str().unwrap_or_default().into()));
                this.look(cx);
            }))
            .child(div().flex_1())
            .when(!self.picked.is_empty(), |d| d.child(button("bring", format!("Bring in {}", ui::plural(self.picked.len(), "thread"))).look(Look::Primary).busy(self.busy).on_click(cx.listener(|this, _, _, cx| this.bring(cx)))));
        let body = match &self.found {
            None if self.busy => ui::rows(c, coming::rows("talk-coming", 6, px(55.), c)).into_any_element(),
            None => ui::empty(i!("import"), "Conversations from elsewhere", "Pick an agent to see what you have talked about with it outside the harness.", c).into_any_element(),
            Some(Err(why)) => ui::notice(i!("circle-alert"), c.warning, "Nothing to list", why.clone(), c).into_any_element(),
            Some(Ok(list)) if list.is_empty() => ui::empty(i!("import"), "Nothing to bring in", "This agent has no conversations of its own here.", c).into_any_element(),
            Some(Ok(list)) => rows::list("importable", list.iter().take(200).map(|s| {
                let id = s["acpSessionId"].as_str().unwrap_or_default().to_string();
                let on = self.picked.contains(&id);
                let own = id.clone();
                rows::row(id.clone(), row().id(SharedString::from(id)).role(Role::CheckBox).aria_label(crate::wire::one_line(s["title"].as_str().unwrap_or("Untitled"))).aria_toggled(if on { Toggled::True } else { Toggled::False }).px(px(14.)).py(px(8.)).gap(px(10.)).cursor_pointer().hover(|s| s.bg(c.hover)).child(icon(if on { i!("circle-check") } else { i!("circle") }, 16., if on { c.tint } else { c.muted_fg })).child(col().flex_1().min_w_0().child(div().truncate().text_size(px(13.5)).child(crate::wire::one_line(s["title"].as_str().unwrap_or("Untitled")))).child(div().truncate().text_size(px(12.)).text_color(c.muted_fg).child(s["cwd"].as_str().unwrap_or_default().to_string()))).on_click(cx.listener(move |this, _, _, cx| {
                    if !this.picked.remove(&own) {
                        this.picked.insert(own.clone());
                    }
                    cx.notify();
                })))
            }).collect(), { let c = *c; move |lines| ui::rows(&c, lines) }).into_any_element(),
        };
        col().gap(px(14.)).child(head).child(body).into_any_element()
    }

    fn write(&mut self, row: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let mut line = |value: &Value, hint: &'static str| {
            let text = value.as_str().unwrap_or_default().to_string();
            cx.new(|cx| InputState::new(window, cx).placeholder(hint).default_value(text))
        };
        let boxes = [line(&row["name"], "Name, like Dev server"), line(&row["command"], "Command, like pnpm dev"), line(&row["cwd"], "Folder inside the project (optional)")];
        boxes[0].update(cx, |b, cx| b.focus(window, cx));
        self.writing = Some((row["id"].as_str().map(str::to_string), boxes));
        cx.notify();
    }

    fn keep(&mut self, cx: &mut Context<Self>) {
        let Some((id, boxes)) = &self.writing else { return };
        let [name, command, cwd] = [0, 1, 2].map(|n| boxes[n].read(cx).value().trim().to_string());
        if name.is_empty() || command.is_empty() {
            return store(cx).update(cx, |s, cx| s.toast(crate::store::Tone::Info, "Not saved yet", "It needs a name and a command.", cx));
        }
        let base = format!("/api/projects/{}/helpers", self.id);
        let old = id.as_ref().and_then(|id| fetch(&base, cx)?.as_array()?.iter().find(|h| h["id"] == **id).cloned()).unwrap_or_default();
        // A PUT replaces the row, so what is not drawn here goes back as it was.
        let body = json!({"name": name, "command": command, "cwd": if cwd.is_empty() { Value::Null } else { json!(cwd) }, "env": old["env"], "description": old["description"], "confirm": old["confirm"]});
        let (method, path) = match id {
            Some(id) => ("PUT", format!("{base}/{id}")),
            None => ("POST", base.clone()),
        };
        self.writing = None;
        store(cx).update(cx, |s, cx| s.write(method, &path, Some(body), &["/api/projects/"], "Couldn't save the command", cx));
        cx.notify();
    }

    fn commands(&self, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let base = format!("/api/projects/{}/helpers", self.id);
        let words = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let line = |name: String, command: String| col().flex_1().min_w_0().child(div().truncate().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(name)).child(div().truncate().font_family(crate::theme::MONO).text_size(px(12.)).text_color(c.muted_fg).child(command));
        let shape = |id: String, name: String| row().id(SharedString::from(id)).role(Role::Button).aria_label(name).group("command").px(px(14.)).py(px(8.)).gap(px(8.));
        let writes = |command: Value| -> Do {
            let this = cx.entity().downgrade();
            Rc::new(move |window, cx| {
                let _ = this.update(cx, |this, cx| this.write(&command, window, cx));
            })
        };
        let kept = fetch(&base, cx);
        let saved: Vec<Row> = kept
            .as_ref()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default()
            .iter()
            .map(|h| {
                let id = words(&h["id"]);
                let (run, project) = (format!("{base}/{id}/terminal"), self.id.clone());
                let gone = format!("{base}/{id}");
                let asks = h["confirm"] == true;
                let edit = writes(h.clone());
                let drop: Do = Rc::new(move |window, cx| {
                    let gone = gone.clone();
                    crate::sidebar::confirm("Delete this command?", "Only the shortcut goes. Nothing it made is touched.", "Delete", window, cx, move |_, cx| store(cx).update(cx, |s, cx| s.write("DELETE", &gone, None, &["/api/projects/"], "Couldn't delete it", cx)));
                });
                let runs: Do = Rc::new(move |window, cx| {
                    let (run, project) = (run.clone(), project.clone());
                    let start = move |window: &mut Window, cx: &mut App| {
                        let call = store(cx).update(cx, |s, cx| s.call("POST", &run, Some(json!({})), cx));
                        let project = project.clone();
                        window.spawn(cx, async move |cx| {
                            let result = call.await;
                            let _ = cx.update(|window, cx| match result {
                                Ok(shell) => crate::terminal::show(&project, shell["id"].as_str().unwrap_or_default(), window, cx),
                                Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't run it", &error, cx)),
                            });
                        }).detach();
                    };
                    if asks { crate::sidebar::confirm("Run this command?", "It is marked to ask first.", "Run", window, cx, start) } else { start(window, cx) }
                });
                let el = shape(format!("command-{id}"), words(&h["name"]))
                    .child(line(words(&h["name"]), words(&h["command"])))
                    .child(
                        row().opacity(ui::resting()).group_hover("command", |s| s.opacity(1.))
                            .child(key(SharedString::from(format!("edit-{id}")), i!("pencil"), "Edit").skip().dim(Dim::Xs).on_click(on(&edit)))
                            .child(key(SharedString::from(format!("drop-{id}")), i!("trash"), "Delete").skip().dim(Dim::Xs).on_click(on(&drop))),
                    )
                    .child(button(SharedString::from(format!("run-{id}")), "Run").skip().look(Look::Outline).glyph(i!("play")).on_click(on(&runs)));
                let by_key = runs.clone();
                rows::row(id, el.context(move |menu, _, _| {
                    menu.item(Item::new("Run").glyph(i!("play")).on_click(on(&runs))).item(Item::new("Edit").glyph(i!("pencil")).on_click(on(&edit))).separator().item(Item::new("Delete").glyph(i!("trash")).danger().on_click(on(&drop)))
                })).opens(move |window, cx| by_key(window, cx))
            })
            .collect();
        let scripts: Vec<Row> = fetch(&format!("/api/projects/{}/scripts", self.id), cx)
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default()
            .iter()
            .enumerate()
            .map(|(n, h)| {
                let (project, name, command) = (self.id.clone(), words(&h["name"]), words(&h["command"]));
                let keep = writes(json!({"name": h["name"], "command": h["command"]}));
                let el = shape(format!("script-of-{name}"), name.clone())
                    .child(line(name.clone(), command.clone()))
                    .child(div().opacity(ui::resting()).group_hover("command", |s| s.opacity(1.)).child(key(("keep", n), i!("plus"), "Keep as a command").skip().dim(Dim::Xs).on_click(on(&keep))));
                let runs: Do = Rc::new(move |window, cx| crate::terminal::run(&project, &command, window, cx));
                let (el, by_key) = (el.child(button(("script", n), "Run").skip().look(Look::Ghost).glyph(i!("play")).on_click(on(&runs))), runs.clone());
                rows::row(name, el.context(move |menu, _, _| {
                    menu.item(Item::new("Run").glyph(i!("play")).on_click(on(&runs))).item(Item::new("Keep as a command").glyph(i!("plus")).on_click(on(&keep)))
                })).opens(move |window, cx| by_key(window, cx))
            })
            .collect();
        let look = *c;
        let writing = self.writing.as_ref().map(|(id, boxes)| {
            col().gap(px(8.)).p(px(12.)).rounded(px(14.)).bg(c.well).children(boxes.iter().map(Input::new)).child(
                row().gap(px(6.)).child(button("keep-command", if id.is_some() { "Save" } else { "Add" }).look(Look::Primary).dim(Dim::Md).on_click(cx.listener(|this, _, _, cx| this.keep(cx)))).child(button("leave-command", "Cancel").look(Look::Ghost).dim(Dim::Md).on_click(cx.listener(|this, _, _, cx| {
                    this.writing = None;
                    cx.notify();
                }))),
            )
        });
        col()
            .gap(px(20.))
            .map(|d| match writing {
                Some(form) => d.child(form),
                None => d.child(row().child(button("add-command", "Add a command").look(Look::Primary).dim(Dim::Md).glyph(i!("plus")).on_click(cx.listener(|this, _, window, cx| this.write(&Value::Null, window, cx))))),
            })
            .map(|d| match kept {
                None => d.child(waiting(&base, ui::section("Saved", c).child(ui::rows(c, coming::rows("command-coming", 3, px(54.), c))), c, cx)),
                Some(_) if saved.is_empty() => d.child(ui::empty(i!("play"), "No commands saved", "Keep the lines this project is run with, one click each.", c)),
                Some(_) => d.child(ui::section("Saved", c).child(rows::list("commands", saved, move |lines| ui::rows(&look, lines)))),
            })
            .when(!scripts.is_empty(), |d| d.child(ui::section("From package.json", c).child(rows::list("scripts", scripts, move |lines| ui::rows(&look, lines)))))
            .into_any_element()
    }

    /// What a thread started here opens on.
    fn defaults(&self, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let shared = store(cx);
        let s = shared.read(cx);
        let Some(project) = s.project(&self.id) else { return Empty.into_any_element() };
        let d = &project.defaults;
        let set = {
            let path = format!("/api/projects/{}/defaults", self.id);
            move |patch: Value, cx: &mut Context<Self>| {
                let call = store(cx).update(cx, |s, cx| s.call("PATCH", &path, Some(patch), cx));
                cx.spawn(async move |_, cx| {
                    let result = call.await;
                    cx.update(|cx| store(cx).update(cx, |s, cx| match result {
                        Ok(_) => s.load_catalog(cx),
                        Err(error) => s.failed("Couldn't change that", &error, cx),
                    }));
                })
                .detach();
            }
        };
        let mut pairs: Vec<(SharedString, Value, bool)> = Vec::new();
        for p in s.profiles.iter().filter(|p| !p.hidden && !p.disabled) {
            for a in p.agents.keys() {
                pairs.push((format!("{} / {}", s.agent(a).map_or(a.clone(), |x| x.name.clone()), p.name).into(), json!({"profileId": p.id, "agentId": a, "model": p.default_model, "effort": ""}), p.id == d.profile_id && *a == d.agent_id));
            }
        }
        let profile = s.profile(&d.profile_id);
        let models: Vec<(SharedString, Value, bool)> = profile.iter().flat_map(|p| p.models.iter()).filter(|m| !m.hidden && (m.kind.is_empty() || m.kind == "chat")).map(|m| (if m.label.is_empty() { m.id.clone() } else { m.label.clone() }.into(), json!({"model": m.id, "effort": ""}), m.id == d.model)).collect();
        let efforts: Vec<(SharedString, Value, bool)> = profile.iter().flat_map(|p| p.models.iter()).find(|m| m.id == d.model).map(|m| m.reasoning_efforts.iter().map(|e| (crate::tools::capital(e).into(), json!({"effort": e}), *e == d.effort)).collect()).unwrap_or_default();
        const PERSONAS: &str = "/api/personas";
        let naming = !d.persona_id.is_empty() && fetch(PERSONAS, cx).is_none() && failed(PERSONAS, cx).is_none();
        let personas = std::iter::once(("None".into(), json!({"personaId": ""}), d.persona_id.is_empty())).chain(fetch(PERSONAS, cx).and_then(|v| v.as_array().cloned()).unwrap_or_default().iter().map(|p| (p["name"].as_str().unwrap_or_default().to_string().into(), json!({"personaId": p["id"]}), p["id"] == *d.persona_id))).collect::<Vec<_>>();
        const SKILLS: &str = "/api/skills";
        let skills_loading = !d.skill_ids.is_empty() && fetch(SKILLS, cx).is_none() && failed(SKILLS, cx).is_none();
        let all_skills = fetch(SKILLS, cx).and_then(|v| v.as_array().cloned()).unwrap_or_default();
        let skill_ids = d.skill_ids.clone();
        let skill_face: SharedString = match skill_ids.as_slice() {
            [] => "None".into(),
            [only] => all_skills.iter().find(|sk| sk["id"].as_str() == Some(only.as_str())).and_then(|sk| sk["name"].as_str()).map(String::from).unwrap_or_else(|| ui::plural(1, "skill")).into(),
            many => ui::plural(many.len(), "skill").into(),
        };
        let skills_control = if skills_loading {
            ui::skeleton("skills-coming", 96., 28., c).into_any_element()
        } else {
            let this = cx.entity().downgrade();
            let project_id = self.id.clone();
            let set = set.clone();
            button("d-skills", skill_face)
                .max_w_full()
                .look(Look::Ghost)
                .dim(Dim::Sm)
                .trailing(i!("chevron-down"))
                .menu(move |menu, _, cx| {
                    let held = store(cx).read(cx).project(&project_id).map(|p| p.defaults.skill_ids.clone()).unwrap_or_else(|| skill_ids.clone());
                    let menu = if all_skills.len() > 8 { menu.search("Search skills...") } else { menu };
                    if all_skills.is_empty() {
                        return menu.note(None, "None in the library.");
                    }
                    let mut menu = all_skills.iter().fold(menu.section(""), |menu, sk| {
                        let id = sk["id"].as_str().unwrap_or_default().to_string();
                        let name = sk["name"].as_str().unwrap_or_default().to_string();
                        let path = sk["path"].as_str().unwrap_or_default();
                        let desc = sk["description"].as_str().unwrap_or_default();
                        let says = if !path.is_empty() { path.to_string() } else { desc.to_string() };
                        let on = held.contains(&id);
                        let (this, project_id, set) = (this.clone(), project_id.clone(), set.clone());
                        menu.item(Item::new(name).known_as(id.clone()).detail(says).mono().checked(on).stays().on_click(move |_, _, cx| {
                            let cur = store(cx).read(cx).project(&project_id).map(|p| p.defaults.skill_ids.clone()).unwrap_or_default();
                            let mut next: Vec<String> = cur.iter().filter(|h| **h != id).cloned().collect();
                            if next.len() == cur.len() {
                                next.push(id.clone());
                            }
                            let _ = this.update(cx, |_, cx| set(json!({"skillIds": next}), cx));
                        }))
                    });
                    if !held.is_empty() {
                        let (this, set) = (this.clone(), set.clone());
                        menu = menu.section("").item(Item::new("Clear default skills").glyph(i!("eraser")).stays().on_click(move |_, _, cx| {
                            let _ = this.update(cx, |_, cx| set(json!({"skillIds": []}), cx));
                        }));
                    }
                    menu
                })
                .into_any_element()
        };
        let choose = |id: &'static str, list: Vec<(SharedString, Value, bool)>, none: &'static str| {
            let face = list.iter().find(|x| x.2).map_or(none.into(), |x| x.0.clone());
            let set = set.clone();
            crate::pages::picker(id, face, None, list, cx, move |_, v, _, cx| set(v.clone(), cx))
        };
        col()
            .gap(px(12.))
            .child(ui::rows(c, vec![
                ui::setting("Agent and profile", "Who does the work, and on whose account.", c, choose("d-pair", pairs, "Whatever is set up")).into_any_element(),
                ui::setting("Model", "The profile's own default until you pick one.", c, if models.is_empty() { div().text_size(px(13.)).text_color(c.muted_fg).child("The agent's own").into_any_element() } else { choose("d-model", models, "The profile's default") }).into_any_element(),
            ].into_iter().chain((!efforts.is_empty()).then(|| ui::setting("Effort", "How long it thinks before it answers.", c, choose("d-effort", efforts, "The model's default")).into_any_element())).chain([
                ui::setting("Persona", "The voice and the habits it takes on.", c, if naming { ui::skeleton("persona-coming", 96., 28., c).into_any_element() } else { choose("d-persona", personas, "None") }).into_any_element(),
                ui::setting("Skills", "Materialized into the shared project directory when an agent reads them.", c, skills_control).into_any_element(),
            ]).collect()))
            .child(div().px(px(4.)).text_size(px(12.5)).text_color(c.muted_fg).child("What you pick in a new thread here is remembered as well."))
            .into_any_element()
    }

    fn list(&self, threads: &[String], c: &Colors, cx: &App) -> AnyElement {
        if threads.is_empty() {
            return match store(cx).read(cx).listed {
                Listed::Coming => ui::rows(c, coming::rows("thread-coming", 5, px(59.), c)).into_any_element(),
                Listed::Failed => unlisted(c),
                Listed::Here => ui::empty(i!("daedalus"), "No threads yet", "Start one and it shows up here.", c).into_any_element(),
            };
        }
        let c = *c;
        rows::list("project-threads", threads.iter().filter_map(|id| thread_line(id, &c, cx)).collect(), move |lines| ui::rows(&c, lines)).into_any_element()
    }
}

impl Render for ProjectPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let shared = store(cx);
        let Some(project) = shared.read(cx).project(&self.id).cloned() else {
            if shared.read(cx).arriving() {
                return ui::leaf("project", shape(&c)).into_any_element();
            }
            return col().size_full().justify_center().child(ui::empty(i!("folder"), "No such project", "It may have been deleted, or belong to another server.", &c)).into_any_element();
        };
        let mut own: Vec<(i64, String)> = shared.read(cx).sessions.iter().filter(|s| s.project_id == self.id && s.is_listed() && s.deleted_at.is_none() && s.closed_at.is_none()).map(|s| (s.activity_at(), s.id.clone())).collect();
        own.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
        let threads: Vec<String> = own.into_iter().map(|(_, id)| id).collect();
        let body = match self.view {
            View::Overview => self.overview(&threads, &c, cx),
            View::Threads => self.list(&threads, &c, cx),
            View::Import => self.import(&c, cx),
            View::Commands => self.commands(&c, cx),
            View::Defaults => self.defaults(&c, cx),
        };
        let id = self.id.clone();
        let head = row()
            .flex_wrap()
            .gap(px(10.))
            .child(ui::project_face(&self.id, 28., cx))
            .child(tabs("project-view", self.view, &[("Overview", View::Overview), ("Threads", View::Threads), ("Commands", View::Commands), ("Defaults", View::Defaults), ("Import", View::Import)], &c, cx, |this, v, _| this.view = v))
            .child(div().flex_1())
            .child(button("edit", "Settings").look(Look::Ghost).glyph(i!("settings")).on_click(|e, window, cx| go(Route::Settings("projects".into()), e, window, cx)))
            .child(button("start", "New thread").look(Look::Primary).glyph(i!("plus")).on_click(move |_, window, cx| crate::sidebar::start_thread(Some(&id), window, cx)));
        let _ = dock::navigate;
        ui::page("project", i!("folder"), project.name.clone(), project.description.clone().filter(|d| !d.is_empty()).unwrap_or(project.cwd.clone()), &c, col().gap(px(20.)).child(head).child(body)).into_any_element()
    }
}
