//! Who answers an agent's step: its agent, profile, model, effort, persona and the agent's own
//! options, as one line that opens the settings, the way a thread's are.

use super::{
    ink::Ink,
    model::{text, truthy},
    sources::{agent_mark, chats, missing, profile_mark, serves_chat},
    state::{Builder, rows},
};
use crate::{
    config::{borrowed, options_for, options_path},
    float::{Item, Menu},
    i,
    pages::fetch,
    store::store,
    theme::{colors, px},
    ui::{self, Button, Look, icon, row},
    wire::{ConfigOption, Modes, Profile, Session, read},
};
use gpui_kit::*;
use serde_json::{Value, json};
use std::rc::Rc;

/// What this line sets. Nothing else in a step's settings draws them.
pub const KEYS: &[&str] = &["agentId", "profileId", "model", "effort", "modeId", "personaId", "configChoices"];

pub fn without_pair(fields: &[Value]) -> Vec<Value> {
    let has = fields.iter().any(|f| f["editor"] == "agentPair");
    fields.iter().filter(|f| !has || f["editor"] == "agentPair" || !KEYS.contains(&text(f, "key"))).cloned().collect()
}

/// Takes several settings at once. Nothing takes one away.
pub type Patch = Rc<dyn Fn(Vec<(&'static str, Option<Value>)>, &mut Window, &mut App)>;

type Draw = Rc<dyn Fn(&App) -> AnyElement>;

#[derive(Clone)]
struct Way {
    value: String,
    name: String,
    group: String,
    says: String,
    note: &'static str,
    mark: Option<Draw>,
}

impl Way {
    fn new(value: impl Into<String>, name: impl Into<String>) -> Self {
        Self { value: value.into(), name: name.into(), group: String::new(), says: String::new(), note: "", mark: None }
    }
    fn mark(mut self, draw: impl Fn(&App) -> AnyElement + 'static) -> Self {
        self.mark = Some(Rc::new(draw));
        self
    }
}

/// One line of the settings, and what it leads to.
#[derive(Clone)]
struct Pick {
    label: String,
    now: String,
    ways: Vec<Way>,
    set: Rc<dyn Fn(&str, &mut Window, &mut App)>,
}

/// Everything about the pair as it is now.
struct Pair {
    config: Value,
    agent: String,
    profile: Option<Profile>,
    stray: bool,
    serving: Vec<Profile>,
    options: Vec<ConfigOption>,
    modes: Option<Modes>,
    known: bool,
    asking: bool,
    refused: bool,
}

fn offers(o: &ConfigOption, v: &Value) -> bool {
    o.choices().iter().any(|c| c.value == *v)
}

/// What the agent offers for the model that is picked, set to what the step has chosen.
fn shown(probe: &Value, config: &Value) -> Vec<ConfigOption> {
    let choices = &config["configChoices"];
    let own = probe["configOptions"].as_array().into_iter().flatten().find(|o| o["category"] == "model").map(|o| text(choices, text(o, "id"))).unwrap_or_default();
    let model = Some(text(config, "model")).filter(|m| !m.is_empty()).unwrap_or(own);
    options_for(probe, model)
        .into_iter()
        .map(|mut o| {
            let picked = &choices[&o.id];
            if if o.kind == "boolean" { picked.is_boolean() } else { offers(&o, picked) } {
                o.current_value = picked.clone();
            }
            let own = match o.category.as_deref() {
                Some("model") => json!(model),
                Some("thought_level") => json!(text(config, "effort")),
                _ => Value::Null,
            };
            if offers(&o, &own) {
                o.current_value = own;
            }
            o
        })
        .collect()
}

fn said(o: &ConfigOption) -> String {
    o.choices().into_iter().find(|c| c.value == o.current_value).map_or_else(|| o.current_value.as_str().unwrap_or_default().to_string(), |c| c.name)
}

fn ways_of(o: &ConfigOption) -> Vec<Way> {
    o.choices().into_iter().map(|c| Way { says: c.description.unwrap_or_default(), ..Way::new(c.value.as_str().unwrap_or_default(), c.name) }).collect()
}

impl Pair {
    fn of((config, project): &(Value, String), cx: &App) -> Self {
        let shared = store(cx);
        let store = shared.read(cx);
        let (agent, id) = (text(config, "agentId").to_string(), text(config, "profileId"));
        let serving: Vec<Profile> = store.profiles.iter().filter(|p| p.agents.contains_key(&agent) && serves_chat(p) && (p.id == id || !p.hidden && !p.disabled)).cloned().collect();
        let profile = store.profile(id).cloned();
        let stray = profile.as_ref().is_some_and(|p| !serving.iter().any(|s| s.id == p.id));
        let query = store.peek(&options_path(id, &agent, project));
        let (asking, refused) = query.map_or((false, false), |q| (q.loading, q.error.is_some()));
        let known = query.and_then(|q| q.value.clone());
        // The rest of what another profile of the same agent has told will do until this one has.
        let lent = || serving.iter().find_map(|p| store.peek(&options_path(&p.id, &agent, project))?.value.clone()).map(|v| Rc::new(borrowed(&v)));
        let probe = known.clone().or_else(lent).unwrap_or_default();
        let modes = Some(read::<Modes>(&probe["modes"])).filter(|m| m.available_modes.len() > 1);
        Self { config: config.clone(), agent, profile, stray, serving, options: shown(&probe, config), modes, known: known.is_some(), asking, refused }
    }
    fn model(&self) -> Option<crate::wire::Model> {
        let p = self.profile.as_ref()?;
        let id = Some(text(&self.config, "model")).filter(|m| !m.is_empty()).unwrap_or(&p.default_model);
        chats(p).into_iter().find(|m| m.id == id).cloned()
    }
    fn listed(&self) -> bool {
        self.profile.as_ref().is_some_and(|p| !chats(p).is_empty())
    }
    fn option(&self, category: &str) -> Option<&ConfigOption> {
        self.options.iter().find(|o| o.kind != "boolean" && o.category.as_deref() == Some(category))
    }
    fn rest(&self) -> Vec<ConfigOption> {
        let mode = |o: &ConfigOption| self.modes.is_some() && o.category.as_deref() == Some("mode");
        self.options.iter().filter(|o| !matches!(o.category.as_deref(), Some("model" | "thought_level")) && !mode(o)).cloned().collect()
    }
    fn model_name(&self, cx: &App) -> String {
        if self.agent.is_empty() {
            return "Project default".into();
        }
        if self.listed() {
            return self.model().map(|m| if m.label.is_empty() { m.id } else { m.label }).or(Some(text(&self.config, "model").to_string()).filter(|m| !m.is_empty())).unwrap_or("Profile default".into());
        }
        self.option("model").map(said).filter(|s| !s.is_empty()).unwrap_or_else(|| store(cx).read(cx).agent(&self.agent).map_or(self.agent.clone(), |a| a.name.clone()))
    }
    fn effort_name(&self) -> Option<String> {
        if self.model().is_some_and(|m| !m.reasoning_efforts.is_empty()) {
            return Some(text(&self.config, "effort").to_string()).filter(|e| !e.is_empty());
        }
        self.option("thought_level").map(said)
    }
    fn mode_name(&self) -> Option<String> {
        let m = self.modes.as_ref()?;
        let id = Some(text(&self.config, "modeId")).filter(|m| !m.is_empty()).unwrap_or(&m.current_mode_id);
        m.available_modes.iter().find(|x| x.id == id).map(|x| x.name.clone())
    }

    fn picks(&self, patch: &Patch, cx: &App) -> (Vec<Pick>, Vec<Pick>) {
        let set = |of: Rc<dyn Fn(&str) -> Vec<(&'static str, Option<Value>)>>| {
            let patch = patch.clone();
            Rc::new(move |v: &str, window: &mut Window, cx: &mut App| patch(of(v), window, cx)) as Rc<dyn Fn(&str, &mut Window, &mut App)>
        };
        let kept = |v: &str| (!v.is_empty()).then(|| json!(v));
        let shared = store(cx);
        let gone = missing(cx);
        let mut out = Vec::new();
        let agents = shared.read(cx).agents.clone();
        let held = self.profile.clone();
        let profiles = shared.read(cx).profiles.clone();
        out.push(Pick {
            label: "Agent".into(),
            now: self.agent.clone(),
            ways: std::iter::once(Way { says: "The project's own agent and profile".into(), ..Way::new("", "Project default") })
                .chain(agents.into_iter().map(|a| {
                    let face = a.clone();
                    Way { note: if gone.contains(&a.id) { "Not installed" } else { "" }, ..Way::new(a.id, a.name) }.mark(move |cx| agent_mark(Some(&face), 16., cx))
                }))
                .collect(),
            // It keeps the profile where that one serves both, and starts the model over either way.
            set: set(Rc::new(move |agent| {
                let fits = |p: &&Profile| p.agents.contains_key(agent) && serves_chat(p) && !p.hidden && !p.disabled;
                let next = held.as_ref().filter(fits).or_else(|| profiles.iter().find(fits)).filter(|_| !agent.is_empty());
                vec![("agentId", kept(agent)), ("profileId", next.map(|p| json!(p.id))), ("model", None), ("effort", None), ("modeId", None), ("configChoices", None)]
            })),
        });
        if !self.agent.is_empty() {
            let face = |p: &Profile| {
                let (id, agent) = (p.id.clone(), self.agent.clone());
                Way::new(&p.id, &p.name).mark(move |cx| profile_mark(&id, &agent, 16., cx))
            };
            let stray = self.profile.iter().filter(|_| self.stray).map(|p| Way { note: "Not for this agent", ..face(p) });
            out.push(Pick {
                label: "Profile".into(),
                now: text(&self.config, "profileId").into(),
                ways: stray.chain(self.serving.iter().map(face)).collect(),
                set: set(Rc::new(move |id| vec![("profileId", kept(id)), ("model", None), ("effort", None)])),
            });
            if self.listed() {
                let models = self.profile.as_ref().map(chats).unwrap_or_default().into_iter().map(|m| {
                    let url = m.icon_url.clone();
                    let facts = [m.context_window.map(|n| format!("{} context", ui::tokens(n))), m.pricing.as_ref().map(|p| format!("${}/${} per 1M tokens (in/out)", p.input, p.output))].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ");
                    Way { group: m.group.clone(), says: facts, ..Way::new(&m.id, if m.label.is_empty() { &m.id } else { &m.label }) }.mark(move |cx| ui::picture(&url, 16., true, cx, || icon(i!("bot"), 16., colors(cx).muted_fg).into_any_element()))
                });
                out.push(Pick { label: "Model".into(), now: text(&self.config, "model").into(), ways: std::iter::once(Way::new("", "Profile default")).chain(models).collect(), set: set(Rc::new(move |v| vec![("model", kept(v)), ("effort", None)])) });
            } else if let Some(o) = self.option("model") {
                out.push(Pick { label: "Model".into(), now: o.current_value.as_str().unwrap_or_default().into(), ways: ways_of(o), set: set(Rc::new(move |v| vec![("model", kept(v))])) });
            }
            let efforts = self.model().map(|m| m.reasoning_efforts).unwrap_or_default();
            if self.listed() && !efforts.is_empty() {
                out.push(Pick { label: "Effort".into(), now: text(&self.config, "effort").into(), ways: std::iter::once(Way::new("", "Default")).chain(efforts.iter().map(|e| Way::new(e, e))).collect(), set: set(Rc::new(move |v| vec![("effort", kept(v))])) });
            } else if let Some(o) = self.option("thought_level") {
                out.push(Pick { label: "Effort".into(), now: o.current_value.as_str().unwrap_or_default().into(), ways: ways_of(o), set: set(Rc::new(move |v| vec![("effort", kept(v))])) });
            }
        }
        let personas = fetch("/api/personas", cx).map(|v| rows(&v).to_vec()).unwrap_or_default();
        out.push(Pick {
            label: "Persona".into(),
            now: text(&self.config, "personaId").into(),
            ways: std::iter::once(Way::new("", "None")).chain(personas.iter().map(|p| Way { says: text(p, "description").into(), ..Way::new(text(p, "id"), text(p, "name")) })).collect(),
            set: set(Rc::new(move |v| vec![("personaId", kept(v))])),
        });
        let mut own = Vec::new();
        if self.agent.is_empty() {
            return (out, own);
        }
        if let Some(m) = &self.modes {
            own.push(Pick {
                label: "Mode".into(),
                now: Some(text(&self.config, "modeId")).filter(|m| !m.is_empty()).unwrap_or(&m.current_mode_id).into(),
                ways: m.available_modes.iter().map(|m| Way { says: m.description.clone().unwrap_or_default(), ..Way::new(&m.id, &m.name) }).collect(),
                set: set(Rc::new(move |v| vec![("modeId", kept(v))])),
            });
        }
        for o in self.rest() {
            let (choices, id, switch) = (self.config["configChoices"].clone(), o.id.clone(), o.kind == "boolean");
            let ways = if switch { vec![Way::new("true", "On"), Way::new("false", "Off")] } else { ways_of(&o) };
            let now = if switch { truthy(&o.current_value).to_string() } else { o.current_value.as_str().unwrap_or_default().into() };
            own.push(Pick {
                label: o.name.clone(),
                now,
                ways,
                set: set(Rc::new(move |v| {
                    let mut next = if choices.is_object() { choices.clone() } else { json!({}) };
                    next[&id] = if switch { json!(v == "true") } else { json!(v) };
                    vec![("configChoices", Some(next))]
                })),
            });
        }
        (out, own)
    }
}

fn choose(menu: Menu, pick: &Pick) -> Menu {
    let menu = if pick.ways.len() > 8 { menu.search(format!("Search {}...", pick.label.to_lowercase())) } else { menu };
    let mut group = None;
    pick.ways.iter().fold(menu, |menu, w| {
        let menu = if group.as_ref() != Some(&w.group) { menu.section(w.group.clone()) } else { menu };
        group = Some(w.group.clone());
        let (set, value, on, note) = (pick.set.clone(), w.value.clone(), w.value == pick.now, w.note);
        let item = Item::new(w.name.clone()).known_as(w.value.clone()).find(w.value.clone()).detail(w.says.clone()).checked(on).returns().on_click(move |_, window, cx| set(&value, window, cx));
        let item = match w.mark.clone() {
            Some(mark) => item.lead(move |_, cx| mark(cx)),
            None => item,
        };
        menu.item(if note.is_empty() { item } else { item.trail(move |_, cx| div().pl(px(8.)).text_size(px(12.)).text_color(colors(cx).destructive).child(note).into_any_element()) })
    })
}

/// The step's settings, and the project it runs in.
type Read = Rc<dyn Fn(&App) -> (Value, String)>;

/// The settings read the step each time, so a pick is seen in the line it was made from.
fn settings(menu: Menu, read: &Read, patch: &Patch, ask: &Rc<dyn Fn(bool, &mut App)>, cx: &App) -> Menu {
    let step = read(cx);
    let p = Pair::of(&step, cx);
    let mut menu = menu.panel().width(330.);
    if let Some(profile) = p.profile.as_ref().filter(|_| p.stray) {
        menu = menu.note(None, format!("The saved profile, {}, does not serve this agent. Pick one that does.", profile.name));
    }
    if KEYS.iter().any(|k| text(&step.0, k).starts_with('=')) {
        menu = menu.note(None, "Some of these are set by an expression in the step's JSON. Picking here replaces it.");
    }
    let (first, own) = p.picks(patch, cx);
    let line = |menu: Menu, pick: &Pick| {
        let now = pick.ways.iter().find(|w| w.value == pick.now);
        let mark = now.and_then(|w| w.mark.clone());
        let item = Item::new(pick.label.clone()).value(now.map_or(pick.now.clone(), |w| w.name.clone())).trail(move |_, cx| row().flex_shrink_0().children(mark.as_ref().map(|m| m(cx))).into_any_element());
        let (read, patch, label) = (read.clone(), patch.clone(), pick.label.clone());
        menu.page(item, move |menu, _, cx| {
            let (a, b) = Pair::of(&read(cx), cx).picks(&patch, cx);
            match a.iter().chain(&b).find(|p| p.label == label) {
                Some(pick) => choose(menu, pick),
                None => menu,
            }
        })
    };
    menu = first.iter().fold(menu.section("Run this turn with"), line);
    let none = own.is_empty();
    if !none {
        menu = own.iter().fold(menu.section("Agent options"), line);
    }
    if p.agent.is_empty() || p.listed() || p.option("model").is_some() || !none {
        return menu;
    }
    if p.asking {
        return ["Model", "Effort", "Mode"].into_iter().fold(menu, |menu, name| menu.item(Item::new(name).waiting()));
    }
    if p.refused {
        let ask = ask.clone();
        return menu.note(None, "Could not ask the agent for its options.").item(Item::new("Try again").glyph(i!("refresh-cw")).stays().on_click(move |_, _, cx| ask(true, cx)));
    }
    if p.known {
        return menu.note(None, "This agent offers no model or options to pick.");
    }
    if p.profile.is_none() || p.stray { menu } else { menu.note(None, "This agent's models and options are not known yet.") }
}

/// The line. `read` gives the step's settings as they are when it is called.
pub fn pair(key: &str, builder: &Entity<Builder>, read: impl Fn(&App) -> Value + 'static, patch: Patch, ink: &Ink, cx: &mut App) -> AnyElement {
    let c = ink.c;
    let read: Read = Rc::new({
        let builder = builder.clone();
        move |cx| (read(cx), text(builder.read(cx).signal(), "projectId").to_string())
    });
    let p = Pair::of(&read(cx), cx);
    let (model, effort, mode) = (p.model_name(cx), p.effort_name(), p.mode_name());
    let profile = p.profile.as_ref().filter(|p| !p.is_virtual).map(|p| p.name.clone());
    let title = [Some(model.clone()), effort.clone(), mode.clone(), profile.clone()].into_iter().flatten().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
    let marks = if p.agent.is_empty() {
        icon(i!("bot"), 16., c.muted_fg).into_any_element()
    } else {
        let logo = p.model().map(|m| m.icon_url).filter(|u| !u.is_empty()).or(p.profile.as_ref().map(|p| p.logo_url.clone())).filter(|u| !u.is_empty());
        let agent = store(cx).read(cx).agent(&p.agent).cloned();
        row().child(agent_mark(agent.as_ref(), 16., cx)).children(logo.map(|url| div().ml(px(-4.)).child(ui::picture(&url, 16., true, cx, || Empty.into_any_element())))).into_any_element()
    };
    let quiet = [effort, mode, profile].into_iter().flatten().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
    let face = row()
        .w_full()
        .gap(px(8.))
        .child(marks)
        .child(div().min_w_0().flex_shrink_0().max_w(relative(0.6)).truncate().text_size(px(13.)).child(model))
        .child(div().flex_1().min_w_0().truncate().text_left().text_size(px(12.)).font_weight(FontWeight::NORMAL).text_color(c.muted_fg).child(quiet))
        .child(icon(i!("chevrons-up-down"), 13., c.muted_fg));
    let ask: Rc<dyn Fn(bool, &mut App)> = Rc::new({
        let read = read.clone();
        move |again, cx| {
            let step = read(cx);
            let p = Pair::of(&step, cx);
            let (agent, profile, project) = (p.agent.clone(), text(&step.0, "profileId").to_string(), step.1);
            if p.stray || agent.is_empty() || profile.is_empty() || project.is_empty() {
                return;
            }
            store(cx).update(cx, |s, cx| s.probe_options(&Session { profile_id: profile, agent_id: agent, project_id: project, ..Default::default() }, again, cx));
        }
    });
    Button::new(SharedString::from(key.to_string()))
        .look(Look::Outline)
        .content(face)
        .w_full()
        .h(px(36.))
        .px(px(12.))
        .rounded(px(8.))
        .bg(ink.field)
        .border_color(if p.stray { c.destructive } else { ink.field_line })
        .tip(title)
        .menu(move |menu, _, cx| {
            // Asked where no answer stands. The agent may be another one since the panel opened.
            ask(false, cx);
            settings(menu, &read, &patch, &ask, cx)
        })
        .into_any_element()
}
