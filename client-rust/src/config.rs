//! What a thread runs on and what it carries: the panel under the message box, the line that opens
//! it, and the changes waiting for the next turn. The same settings, order and words as the web
//! client's (`client/src/components/config-menu.tsx`).

use crate::theme::px;
use crate::{
    dock,
    float::{Item, Menu},
    fold, i,
    live::LiveHandle,
    motion,
    pages::fetch,
    platform::{load_json, save_json},
    route::Route,
    store::{Store, store},
    theme::{Colors, colors, oklch},
    ui::{self, Glyph, icon, row},
    wire::{Agent, ConfigOption, Modes, Profile, Session, read, read_list},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

// ---- the vocabularies ----

/// The blocks an answer may close with: id, name, what it is, mark.
const SUGGESTIONS: &[(&str, &str, &str, Glyph)] = &[
    ("prompts", "Follow-up prompts", "Next messages you might send", i!("arrow-up-right")),
    ("commands", "Project commands", "Helpers and scripts worth running next", i!("square-terminal")),
    ("replies", "Quick replies", "Short answers when the agent asks you something", i!("reply")),
    ("files", "Files", "Files the answer is about, as @ mentions", i!("file-text")),
    ("agents", "Ask another agent", "A second opinion from another profile and agent", i!("bot")),
];
/// What a thread that never picked asks for.
const SUGGESTED: &[&str] = &["prompts", "commands"];

/// What an answer may be drawn with. The first is what the rest stand on.
const DRAWN: &[(&str, &str, &str, Glyph)] = &[
    ("layout", "Layout", "Containers and structure. Required: turning it off turns drawn answers off.", i!("layout-panel-left")),
    ("text", "Text", "Markdown, tables, lists, badges and callouts for prose-shaped answers.", i!("type")),
    ("interactive", "Interactive", "Buttons, form fields, dates, rankings and editable tables. A pick fills the reader's composer; nothing runs on its own.", i!("mouse-pointer-click")),
    ("dev", "Developer", "Code, shell sessions and diffs, copyable.", i!("code")),
    ("diagrams", "Diagrams", "Flowcharts and sequence diagrams.", i!("workflow")),
    ("numbers", "Numbers", "Metrics with trends, charts and meters.", i!("chart-column")),
    ("media", "Media", "Images and galleries. Remote images load only on a click.", i!("image")),
];

/// Past this many lines a list gets a box to find one in.
const MANY: usize = 8;

/// What a change costs a started thread: whether it is worth a mark on the line, and the sentence.
type Cost = (bool, &'static str);

fn cost(setting: &str, live: bool) -> Cost {
    match (setting, live) {
        ("profile", true) => (true, "May restart the agent. The prompt cache starts over on another provider."),
        ("profile", false) => (true, "Restarts the agent. The prompt cache starts over on another provider."),
        ("model", true) => (true, "No restart, but the prompt cache starts over: it is per model."),
        ("model", false) => (true, "Restarts the agent. The prompt cache starts over: it is per model."),
        ("effort", true) => (true, "No restart. Some providers drop the cached history when the thinking budget changes."),
        ("effort", false) => (true, "Restarts the agent. Some providers drop the cached history when the thinking budget changes."),
        ("persona", _) => (false, "No restart, and the prompt cache is kept: the change rides your next message."),
        ("mcp", _) => (true, "Restarts the agent. The prompt cache starts over: the tool list heads the prompt."),
        ("helpers", _) => (true, "Restarts the agent. A new model for a role keeps the cache; adding or removing a role starts it over."),
        _ => (true, "Restarts the agent. The prompt cache starts over: these are system-prompt text."),
    }
}

fn cost_mark(cost: Option<Cost>, c: &Colors) -> Option<Svg> {
    cost.filter(|c| c.0).map(|_| icon(i!("refresh-cw"), 12., c.muted_fg))
}

fn cost_note(menu: Menu, cost: Option<Cost>) -> Menu {
    match cost {
        Some((costly, text)) => menu.note(Some(if costly { i!("refresh-cw") } else { i!("check") }), text),
        None => menu,
    }
}

// ---- setups used lately ----

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Recent {
    agent_id: String,
    profile_id: String,
    model: String,
    effort: String,
}

const RECENTS: &str = "ui.configRecents";

fn recents() -> Vec<Recent> {
    load_json(RECENTS).unwrap_or_default()
}

fn with_recent(mut list: Vec<Recent>, recent: Recent) -> Vec<Recent> {
    list.retain(|r| *r != recent);
    list.insert(0, recent);
    list.truncate(8);
    list
}

fn remember(recent: Recent) {
    save_json(RECENTS, &with_recent(recents(), recent));
}

thread_local! {
    /// The setup the panel opened on.
    static BEFORE: RefCell<Option<Recent>> = const { RefCell::new(None) };
}

// ---- marks ----

#[derive(Clone)]
pub enum Mark {
    Agent(String),
    /// A profile's logo, or the mark of the agent it is running.
    Profile(String, String),
    Model(String),
    Effort(usize, usize),
    Mode(String),
}

impl Mark {
    pub fn draw(&self, size: f32, cx: &App) -> AnyElement {
        let c = colors(cx);
        let shared = store(cx);
        let store = shared.read(cx);
        match self {
            Mark::Agent(id) => agent_mark(store.agent(id), size, &c, cx),
            Mark::Profile(id, agent) => {
                let logo = store.profile(id).map(|p| p.logo_url.clone()).unwrap_or_default();
                ui::picture(&logo, size, true, cx, || agent_mark(store.agent(agent), size, &c, cx))
            }
            Mark::Model(url) => ui::picture(url, size, true, cx, || icon(i!("bot"), size, c.muted_fg).into_any_element()),
            Mark::Effort(at, of) => div().mx(px(2.)).child(meter(lit(*at, *of) as f32, *of, c.muted_fg)).into_any_element(),
            Mark::Mode(words) => {
                let (glyph, warn) = mode_mark(words);
                icon(glyph, size, if warn { c.warning } else { c.muted_fg }).into_any_element()
            }
        }
    }
}

fn agent_mark(agent: Option<&Agent>, size: f32, c: &Colors, cx: &App) -> AnyElement {
    match agent.map(|a| a.icon.as_str()) {
        Some("app") => icon(i!("daedalus"), size, c.primary).into_any_element(),
        mark => ui::picture(mark.unwrap_or_default(), size, false, cx, || icon(i!("bot"), size, c.muted_fg).into_any_element()),
    }
}

/// How many of a meter's bars a step fills: its place in the agent's own list, whatever it calls it.
fn lit(at: usize, of: usize) -> usize {
    let bars = of.min(5);
    ((at + 1) as f32 / of.max(1) as f32 * bars as f32).round() as usize
}

fn meter(filled: f32, of: usize, tone: Hsla) -> Div {
    // Steps, so how high it is set reads from the shape too.
    let bars = of.min(5);
    row().flex_shrink_0().items_end().h(px(10.)).gap(px(1.5)).children((0..bars).map(move |n| div().w(px(2.5)).h(px(4. + 6. * (n + 1) as f32 / bars as f32)).rounded(px(1.)).bg(tone.opacity(0.25 + 0.75 * (filled - n as f32).clamp(0., 1.)))))
}

/// Which words the line has room for. The model's name comes first: the others have a mark that says
/// them too, so they go before any of it is cut.
#[derive(Debug, PartialEq)]
struct Shows {
    effort: bool,
    mode: bool,
    profile: bool,
}

impl Shows {
    /// `effort` is its word and whether it has a mark.
    fn of(room: f32, model: &str, effort: Option<(&str, bool)>, mode: Option<&str>, profile: Option<&str>) -> Self {
        // About how wide words are at 12.
        let wide = |s: &str| s.chars().count() as f32 * 6.3;
        let mut left = room - 19. - wide(model) - effort.map_or(0., |(word, mark)| if mark { 28. } else { 10. + wide(word) }) - mode.map_or(0., |_| 22.);
        let mut fits = |need: Option<f32>| {
            let Some(need) = need.filter(|_| left >= 0.) else { return false };
            left -= need;
            left >= 0.
        };
        let effort = fits(effort.filter(|e| e.1).map(|(word, _)| 5. + wide(word)));
        let mode = fits(mode.map(|name| 5. + wide(name)));
        let profile = fits(profile.map(|name| 17. + wide(name)));
        Self { effort, mode, profile }
    }
}

/// A mode's mark from the words it goes by, and whether it is one to be careful with. The careful
/// ones are looked for first: "auto-accept edits" is a bypass before it is a way to edit.
fn mode_mark(words: &str) -> (Glyph, bool) {
    let words = words.to_lowercase();
    let any = |of: &[&str]| of.iter().any(|w| words.contains(w));
    if any(&["bypass", "yolo", "danger", "full", "auto"]) {
        (i!("zap"), true)
    } else if any(&["plan"]) {
        (i!("clipboard-list"), false)
    } else if any(&["edit", "accept", "write"]) {
        (i!("pencil"), false)
    } else if any(&["ask", "default", "read", "review", "manual"]) {
        (i!("eye"), false)
    } else {
        (i!("shield"), false)
    }
}

/// A server on its own colour: a built-in's is given, anybody else's comes from its name.
pub(crate) fn server_mark(server: &Value, size: f32, glyph_size: f32, round: f32, cx: &App) -> Div {
    let c = colors(cx);
    let own = server["type"] == "builtin";
    let (glyph, hue) = server["builtin"].as_str().filter(|_| own).and_then(crate::mcp::own_mark).unwrap_or_else(|| {
        (if server["type"] == "http" { i!("globe") } else { i!("terminal") }, crate::theme::hue_of(server["name"].as_str().unwrap_or_default()))
    });
    let (disc, tone) = (if c.dark { oklch(0.32, 0.06, hue) } else { oklch(0.94, 0.045, hue) }, crate::mcp::ink(hue, &c));
    let logo = if own { String::new() } else { text(&server["logoUrl"]) };
    let logo = if logo.is_empty() && !own { fetch(&catalog_path(server), cx).map(|v| text(&v["serverInfo"]["icon"])).unwrap_or_default() } else { logo };
    row().justify_center().flex_shrink_0().size(px(size)).rounded(px(round)).bg(disc).child(ui::picture(&logo, glyph_size, true, cx, || icon(glyph, glyph_size, tone).into_any_element()))
}

// ---- reading ----

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn list(path: &str, cx: &App) -> Vec<Value> {
    fetch(path, cx).and_then(|v| v.as_array().cloned()).unwrap_or_default()
}

fn catalog_path(server: &Value) -> String {
    format!("/api/mcp-servers/{}/catalog", text(&server["id"]))
}

/// Where what an agent offers on a profile is kept. The project is part of it: an agent answers for the
/// folder it is asked in.
pub fn options_path(profile: &str, agent: &str, project: &str) -> String {
    format!("options:{profile}:{agent}:{project}")
}

/// What another profile's answer says of this one too: the agent's own options and modes. Its models and
/// their efforts are the other profile's, and picked here they would be refused.
pub fn borrowed(answer: &Value) -> Value {
    let own = |o: &&Value| !matches!(o["category"].as_str(), Some("model" | "thought_level"));
    json!({"configOptions": answer["configOptions"].as_array().into_iter().flatten().filter(own).collect::<Vec<_>>(), "modes": answer["modes"]})
}

/// The options an answer has for a model. One the agent was not asked about may take other efforts than the
/// model it answered on, so it is shown with none.
pub fn options_for(answer: &Value, model: &str) -> Vec<ConfigOption> {
    let on: Vec<ConfigOption> = read_list(&answer["byModel"][model]);
    if !on.is_empty() {
        return on;
    }
    let unknown = answer["unswept"].as_array().is_some_and(|l| l.iter().any(|m| m == model));
    read_list::<ConfigOption>(&answer["configOptions"]).into_iter().filter(|o| !unknown || o.category.as_deref() != Some("thought_level")).collect()
}

fn chats(profile: &Profile) -> Vec<&crate::wire::Model> {
    profile.models.iter().filter(|m| matches!(m.kind.as_str(), "" | "chat")).collect()
}

/// Whether a thread on this agent could be moved to this profile.
fn serves(profile: &Profile, agent: &str) -> bool {
    profile.agents.contains_key(agent) && !profile.hidden && !profile.disabled && (profile.models.is_empty() || !chats(profile).is_empty())
}

fn offers(option: &ConfigOption, value: &Value) -> bool {
    option.choices().iter().any(|c| c.value == *value)
}

/// What an agent offers a thread that is not running: its set for the picked model, on this
/// thread's own picks. The model and the effort are the row's, whatever they were last on.
fn shown(probe: &Value, s: &Session) -> Vec<ConfigOption> {
    let own = || probe["configOptions"].as_array()?.iter().find(|o| o["category"] == "model").and_then(|o| s.config_choices.get(o["id"].as_str()?)).map(text);
    let model = Some(s.model.clone()).filter(|m| !m.is_empty()).or_else(own).unwrap_or_default();
    options_for(probe, &model)
        .into_iter()
        .map(|mut o| {
            if let Some(pick) = s.config_choices.get(&o.id).filter(|v| if o.kind == "boolean" { v.is_boolean() } else { offers(&o, v) }) {
                o.current_value = pick.clone();
            }
            let row = match o.category.as_deref() {
                Some("model") => json!(model),
                Some("thought_level") => json!(s.effort),
                _ => Value::Null,
            };
            if offers(&o, &row) {
                o.current_value = row;
            }
            o
        })
        .collect()
}

/// A session with what waits for its next turn laid over it.
pub fn overlaid(s: &Session, staged: Option<&Value>) -> Session {
    let mut row = serde_json::to_value(s).unwrap_or_default();
    for (key, value) in staged.and_then(Value::as_object).into_iter().flatten() {
        if key != "options" {
            row[key] = value.clone();
        }
    }
    read(&row)
}

/// The value the agent itself recommends, where it says so.
fn recommended(option: &ConfigOption) -> Option<Value> {
    let value = option.meta.as_ref()?["jetbrains"]["air"]["recommendedValue"].clone();
    offers(option, &value).then_some(value)
}

struct State {
    s: Session,
    running: bool,
    profile: Option<Profile>,
    agent: Option<Agent>,
    modes: Option<Modes>,
    model: Option<ConfigOption>,
    effort: Option<ConfigOption>,
    rest: Vec<ConfigOption>,
    /// Nothing has said yet what this agent offers.
    unanswered: bool,
    /// Its process is there and says so itself.
    live: bool,
    /// This profile has answered, and nothing here is another's.
    answered: bool,
    staged_links: Option<Value>,
}

impl State {
    /// The model as the profile lists it, when the profile has models of its own.
    fn listed(&self) -> Option<&crate::wire::Model> {
        let p = self.profile.as_ref()?;
        let id = if self.s.model.is_empty() { &p.default_model } else { &self.s.model };
        chats(p).into_iter().find(|m| m.id == *id)
    }
    fn overridden(&self) -> bool {
        self.profile.as_ref().is_some_and(|p| !chats(p).is_empty())
    }
    fn efforts(&self) -> Vec<String> {
        self.listed().map(|m| m.reasoning_efforts.clone()).unwrap_or_default()
    }
    fn takes_live(&self) -> bool {
        self.agent.as_ref().is_some_and(|a| a.live_config.is_some())
    }
    fn cost(&self, setting: &str, live: bool) -> Option<Cost> {
        // While a turn runs the card says what a change costs, and a draft has nothing to lose.
        (!self.s.draft && !self.running).then(|| cost(setting, live))
    }
    fn recent(&self) -> Recent {
        Recent { agent_id: self.s.agent_id.clone(), profile_id: self.s.profile_id.clone(), model: self.s.model.clone(), effort: self.s.effort.clone() }
    }
    fn agent_name(&self) -> String {
        self.agent.as_ref().map_or("This agent".into(), |a| a.name.clone())
    }

    fn model_name(&self) -> String {
        if self.overridden() {
            return self.listed().map(|m| if m.label.is_empty() { m.id.clone() } else { m.label.clone() }).unwrap_or_else(|| if self.s.model.is_empty() { "Profile default".into() } else { self.s.model.clone() });
        }
        match &self.model {
            Some(option) => current(option),
            None => self.profile.as_ref().map_or("Agent".into(), |p| p.name.clone()),
        }
    }
    /// The effort in words, and its place among the steps.
    fn effort_name(&self) -> Option<(String, Option<(usize, usize)>)> {
        let efforts = self.efforts();
        let place = |values: &[String], now: &str| values.iter().position(|v| v == now).filter(|_| values.len() > 1).map(|at| (at, values.len()));
        if !efforts.is_empty() {
            return (!self.s.effort.is_empty()).then(|| (crate::tools::capital(&self.s.effort), place(&efforts, &self.s.effort)));
        }
        let option = self.effort.as_ref()?;
        let values: Vec<String> = option.choices().iter().map(|c| text(&c.value)).collect();
        Some((crate::tools::capital(&current(option)), place(&values, &text(&option.current_value))))
    }
    fn mode(&self) -> Option<&crate::wire::ModeInfo> {
        self.modes.as_ref().and_then(|m| m.available_modes.iter().find(|x| x.id == m.current_mode_id))
    }
}

fn current(option: &ConfigOption) -> String {
    match option.kind.as_str() {
        "boolean" => if option.current_value == true { "On" } else { "Off" }.into(),
        _ => option.choices().into_iter().find(|c| c.value == option.current_value).map_or_else(|| text(&option.current_value), |c| c.name),
    }
}

// ---- one setting ----

#[derive(Clone, Default)]
struct Choice {
    value: String,
    name: String,
    mark: Option<Mark>,
    group: String,
    details: Vec<String>,
    /// A word at the end of the line, and whether it is a warning.
    note: Option<(&'static str, bool)>,
}

impl Choice {
    fn new(value: impl Into<String>, name: impl Into<String>) -> Self {
        Self { value: value.into(), name: name.into(), ..Default::default() }
    }
    fn mark(mut self, mark: Mark) -> Self {
        self.mark = Some(mark);
        self
    }
}

type Set = Rc<dyn Fn(&str, &mut App)>;
type Add = (&'static str, Rc<dyn Fn(&mut Window, &mut App)>);

struct Pick {
    label: SharedString,
    value: String,
    choices: Vec<Choice>,
    cost: Option<Cost>,
    set: Set,
    add: Option<Add>,
}

fn choices_of(option: &ConfigOption) -> Vec<Choice> {
    let best = recommended(option);
    option.choices().into_iter().map(|c| Choice { note: (best.as_ref() == Some(&c.value)).then_some(("Recommended", false)), ..Choice::new(text(&c.value), c.name) }).collect()
}

/// Each step of an effort beside its own place on the meter. A default is not a step.
fn with_meters(choices: Vec<Choice>) -> Vec<Choice> {
    let steps = choices.iter().filter(|c| !c.value.is_empty()).count();
    let mut at = 0;
    choices
        .into_iter()
        .map(|c| {
            if c.value.is_empty() || steps < 2 {
                return c;
            }
            at += 1;
            c.mark(Mark::Effort(at - 1, steps))
        })
        .collect()
}

fn model_details(m: &crate::wire::Model) -> Vec<String> {
    let facts: Vec<String> = [
        m.context_window.map(|n| format!("{} context", ui::tokens(n))),
        m.max_output_tokens.map(|n| format!("{} max output", ui::tokens(n))),
        m.pricing.as_ref().map(|p| format!("${}/${} per 1M tokens (in/out)", p.input, p.output)),
        Some(m.modalities.join(", ")).filter(|s| !s.is_empty()),
        Some(m.reasoning_efforts.join(", ")).filter(|s| !s.is_empty()).map(|s| format!("Effort: {s}")),
    ]
    .into_iter()
    .flatten()
    .collect();
    [facts.join(" \u{b7} "), m.description.clone()].into_iter().filter(|s| !s.is_empty()).collect()
}

fn models_of(profile: &Profile) -> Vec<Choice> {
    chats(profile).into_iter().map(|m| Choice { group: m.group.clone(), details: model_details(m), ..Choice::new(&m.id, if m.label.is_empty() { &m.id } else { &m.label }) }.mark(Mark::Model(m.icon_url.clone()))).collect()
}

/// The choices of a setting, filed under their groups in the order the groups first appear.
fn choose(menu: Menu, pick: Pick) -> Menu {
    let menu = if pick.choices.len() > MANY { menu.search(format!("Search {}...", pick.label.to_lowercase())) } else { menu };
    let mut menu = cost_note(menu, pick.cost);
    let mut groups: Vec<&str> = Vec::new();
    for c in &pick.choices {
        if !groups.contains(&c.group.as_str()) {
            groups.push(&c.group);
        }
    }
    for group in groups {
        menu = menu.section(group.to_string());
        for c in pick.choices.iter().filter(|c| c.group == group) {
            let (value, now, set) = (c.value.clone(), c.value == pick.value, pick.set.clone());
            let item = Item::new(c.name.clone()).known_as(c.value.clone()).find(format!("{} {}", c.value, c.group)).checked(now).returns().on_click(move |_, _, cx| {
                if !now {
                    set(&value, cx)
                }
            });
            let item = c.details.iter().fold(item, |item, line| item.detail(line.clone()));
            let item = match c.mark.clone() {
                Some(mark) => item.lead(move |_, cx| mark.draw(16., cx)),
                None => item,
            };
            menu = menu.item(match c.note {
                Some((word, bad)) => item.trail(move |_, cx| div().flex_shrink_0().pl(px(8.)).text_size(px(12.)).text_color(if bad { colors(cx).destructive } else { colors(cx).muted_fg }).child(word).into_any_element()),
                None => item,
            });
        }
    }
    match pick.add {
        Some((label, act)) => menu.section("").item(Item::new(label).glyph(i!("plus")).on_click(move |_, window, cx| act(window, cx))),
        None => menu,
    }
}

// ---- a model for one small job ----

/// A job the server does with a model of its own, and what may do it. It is picked from the same lines a
/// thread's model is, under the profile each belongs to.
pub struct Job {
    pub title: &'static str,
    /// What does it now, as the server names it.
    pub now: Value,
    /// Somebody picked that, and it is not what the job falls back to.
    pub own: bool,
    /// The line that gives the pick up, and what it comes to.
    pub rest: (&'static str, String),
    pub candidates: Vec<Value>,
    pub set: Rc<dyn Fn(Option<Value>, &mut App)>,
}

/// A profile and a model as one value. Neither id has a line break in it.
fn pair_key(of: &Value) -> String {
    format!("{}\n{}", text(&of["profileId"]), text(&of["model"]))
}

impl Job {
    fn choice(of: &Value, cx: &App) -> Choice {
        let shared = store(cx);
        let id = text(&of["model"]);
        let model = shared.read(cx).profile(&text(&of["profileId"])).and_then(|p| p.models.iter().find(|m| m.id == id));
        Choice { group: text(&of["profileName"]), details: model.map(model_details).unwrap_or_default(), ..Choice::new(pair_key(of), text(&of["label"])) }.mark(Mark::Model(model.map(|m| m.icon_url.clone()).unwrap_or_default()))
    }

    fn menu(&self, menu: Menu, cx: &App) -> Menu {
        let rest = Choice { details: vec![self.rest.1.clone()], ..Choice::new("", self.rest.0) };
        let set = self.set.clone();
        choose(menu.width(340.), Pick {
            label: "Models".into(),
            value: if self.own { pair_key(&self.now) } else { String::new() },
            choices: std::iter::once(rest).chain(self.candidates.iter().map(|m| Self::choice(m, cx))).collect(),
            cost: None,
            set: Rc::new(move |key, cx| set(key.split_once('\n').map(|(profile, model)| json!({"profileId": profile, "model": model})), cx)),
            add: None,
        })
    }

    pub fn button(self, id: impl Into<ElementId>, cx: &App) -> ui::Button {
        let c = colors(cx);
        let now = Self::choice(&self.now, cx);
        // Where nothing does the job, that is all there is to say.
        let tail = Some(if self.own { now.group } else { self.rest.0.to_string() }).filter(|tail| *tail != *now.name);
        let says = format!("{}: {}{}", self.title, now.name, tail.as_ref().map(|t| format!(" \u{b7} {t}")).unwrap_or_default());
        let face = row()
            .min_w_0()
            .overflow_hidden()
            .gap(px(7.))
            .children(now.mark.map(|m| div().flex_shrink_0().child(m.draw(16., cx))))
            .child(div().min_w_0().truncate().text_color(c.foreground).child(now.name))
            .children(tail.map(|tail| div().min_w_0().truncate().text_color(c.muted_fg).child(tail)));
        ui::Button::new(id).content(face).tip(says).look(ui::Look::Outline).trailing(i!("chevron-down")).max_w_full().menu(move |menu, _, cx| self.menu(menu, cx))
    }
}

// ---- the panel ----

#[derive(Clone)]
pub struct Config {
    id: String,
    live: LiveHandle,
}

impl Config {
    pub fn new(id: String, live: LiveHandle) -> Self {
        Self { id, live }
    }

    fn state(&self, cx: &App) -> Option<State> {
        let shared = store(cx);
        let store: &Store = shared.read(cx);
        let data = &self.live.read(cx).data;
        let staged = data.staged.as_ref();
        let s = overlaid(store.session(&self.id)?, staged);
        let answer = |profile: &str| store.peek(&options_path(profile, &s.agent_id, &s.project_id)).and_then(|q| q.value.clone()).filter(|v| v["configOptions"].as_array().is_some_and(|l| !l.is_empty()) || v["modes"].is_object());
        // A profile only moves the model and the effort, so the rest of another's answer will do until
        // this one's own has come.
        let own = answer(&s.profile_id);
        let answered = own.is_some();
        let probe = own.or_else(|| store.profiles.iter().filter(|p| serves(p, &s.agent_id)).find_map(|p| answer(&p.id)).map(|v| Rc::new(borrowed(&v))));
        let live = !s.draft && !data.config_options.is_empty();
        let mut options = if live { data.config_options.clone() } else { probe.as_ref().map(|p| shown(p, &s)).unwrap_or_default() };
        for option in &mut options {
            if let Some(value) = staged.and_then(|st| st["options"].get(&option.id)) {
                option.current_value = value.clone();
            }
        }
        let offered = if s.draft { None } else { data.modes.clone() }.or_else(|| probe.as_ref().filter(|p| p["modes"].is_object() && (s.draft || s.mode_id.is_some())).map(|p| read(&p["modes"])));
        let modes = offered.map(|mut m: Modes| {
            let own = staged.and_then(|st| fold::text(&st["modeId"])).or_else(|| s.mode_id.clone().filter(|id| !live && m.available_modes.iter().any(|x| x.id == *id)));
            m.current_mode_id = own.unwrap_or(m.current_mode_id);
            m
        });
        let ids: Vec<String> = modes.iter().flat_map(|m| &m.available_modes).map(|m| m.id.clone()).collect();
        let (mut model, mut effort, mut rest) = (None, None, Vec::new());
        for option in options.iter().cloned() {
            let select = option.kind != "boolean";
            // An agent may offer its modes twice, once as an option. They are the one setting.
            let values: Vec<String> = option.choices().iter().map(|c| text(&c.value)).collect();
            let twin = select && !ids.is_empty() && (option.category.as_deref() == Some("mode") || values.len() == ids.len() && values.iter().all(|v| ids.contains(v)));
            match option.category.as_deref() {
                Some("model") if select && model.is_none() => model = Some(option),
                Some("thought_level") if select && effort.is_none() => effort = Some(option),
                _ if twin => {}
                _ => rest.push(option),
            }
        }
        Some(State {
            running: data.turn_active,
            profile: store.profile(&s.profile_id).cloned(),
            agent: store.agent(&s.agent_id).cloned(),
            unanswered: options.is_empty() && modes.is_none(),
            live,
            answered,
            modes: modes.filter(|m| m.available_modes.len() > 1),
            staged_links: staged.filter(|st| ["mcpServerIds", "skillIds", "commandIds"].iter().any(|k| st[*k].is_array())).cloned(),
            model,
            effort,
            rest,
            s,
        })
    }

    fn set(&self, patch: Value, cx: &mut App) {
        store(cx).update(cx, |store, cx| store.configure(&self.id, patch, cx));
    }

    fn setter(&self, patch: impl Fn(&str) -> Value + 'static) -> Set {
        let this = self.clone();
        Rc::new(move |value, cx| this.set(patch(value), cx))
    }

    /// Ask the agent what it offers, where its own process is not there to say. The store asks only when it
    /// has no answer that still stands.
    pub fn learn(&self, again: bool, cx: &mut App) {
        let Some(s) = self.state(cx).filter(|st| again || !st.live).map(|st| st.s).filter(|s| !s.profile_id.is_empty()) else { return };
        store(cx).update(cx, |store, cx| store.probe_options(&s, again, cx));
    }

    fn agent(&self, cx: &App) -> Option<Pick> {
        let st = self.state(cx)?;
        let shared = store(cx);
        let store = shared.read(cx);
        let missing: Vec<String> = fetch("/api/agents/status", cx).and_then(|v| v["agents"].as_array().cloned()).unwrap_or_default().iter().filter(|a| a["installed"] == false).map(|a| text(&a["agentId"])).collect();
        let this = self.clone();
        Some(Pick {
            label: "Agent".into(),
            value: st.s.agent_id,
            choices: store.agents.iter().map(|a| Choice { note: missing.contains(&a.id).then_some(("Not installed", true)), ..Choice::new(&a.id, &a.name) }.mark(Mark::Agent(a.id.clone()))).collect(),
            cost: None,
            // It keeps the profile where that one serves both, and starts the model over either way.
            set: Rc::new(move |agent, cx| {
                let next = {
                    let shared = crate::store::store(cx);
                    let store = shared.read(cx);
                    let now = store.session(&this.id).map(|s| s.profile_id.clone()).unwrap_or_default();
                    store.profile(&now).filter(|p| serves(p, agent)).or_else(|| store.profiles.iter().find(|p| serves(p, agent))).map(|p| p.id.clone())
                };
                if let Some(profile) = next {
                    this.set(json!({"agentId": agent, "profileId": profile, "model": "", "effort": ""}), cx)
                }
            }),
            add: None,
        })
    }

    fn profile(&self, cx: &App) -> Option<Pick> {
        let st = self.state(cx)?;
        let shared = store(cx);
        let choices = shared.read(cx).profiles.iter().filter(|p| serves(p, &st.s.agent_id) || p.id == st.s.profile_id).map(|p| Choice::new(&p.id, &p.name).mark(Mark::Profile(p.id.clone(), st.s.agent_id.clone()))).collect();
        let set = self.setter(|id| json!({"profileId": id, "model": "", "effort": ""}));
        let made = set.clone();
        Some(Pick {
            label: "Profile".into(),
            cost: st.cost("profile", st.takes_live()),
            value: st.s.profile_id,
            choices,
            set,
            // It is made to be used, so it is what the thread moves to.
            add: Some(("New profile...", Rc::new(move |window, cx| {
                let made = made.clone();
                crate::records::add("profiles", window, cx, move |id, cx| made(&id, cx))
            }))),
        })
    }

    fn model(&self, cx: &App) -> Option<Pick> {
        let st = self.state(cx)?;
        if st.overridden() {
            let profile = st.profile.clone()?;
            let set = self.setter(|id| json!({"model": id, "effort": ""}));
            let made = set.clone();
            let id = profile.id.clone();
            return Some(Pick {
                label: "Model".into(),
                cost: st.cost("model", st.takes_live()),
                value: st.s.model,
                choices: std::iter::once(Choice::new("", "Profile default")).chain(models_of(&profile)).collect(),
                set,
                add: (!profile.is_virtual).then(|| ("Add model...", Rc::new(move |window: &mut Window, cx: &mut App| add_model(id.clone(), made.clone(), window, cx)) as Rc<dyn Fn(&mut Window, &mut App)>)),
            });
        }
        let option = st.model.clone()?;
        Some(Pick {
            label: "Model".into(),
            cost: st.cost("model", true),
            value: text(&option.current_value),
            choices: choices_of(&option).into_iter().map(|c| c.mark(Mark::Model(String::new()))).collect(),
            set: self.option_setter(&st, "model", option.id),
            add: None,
        })
    }

    /// The agent's own model and effort are columns of a draft, and options of a thread that runs.
    fn option_setter(&self, st: &State, column: &'static str, option: String) -> Set {
        if st.s.draft { self.setter(move |v| json!({column: v})) } else { self.setter(move |v| json!({"pick": {"options": {option.clone(): v}}})) }
    }

    fn effort(&self, cx: &App) -> Option<Pick> {
        let st = self.state(cx)?;
        let efforts = st.efforts();
        if !efforts.is_empty() {
            return Some(Pick {
                label: "Effort".into(),
                cost: st.cost("effort", st.takes_live()),
                value: st.s.effort,
                choices: with_meters(std::iter::once(Choice::new("", "Default")).chain(efforts.iter().map(|e| Choice::new(e, e))).collect()),
                set: self.setter(|v| json!({"effort": v})),
                add: None,
            });
        }
        let option = st.effort.clone()?;
        Some(Pick { label: "Effort".into(), cost: st.cost("effort", true), value: text(&option.current_value), choices: with_meters(choices_of(&option)), set: self.option_setter(&st, "effort", option.id), add: None })
    }

    fn persona(&self, cx: &App) -> Option<Pick> {
        let st = self.state(cx)?;
        let personas = list("/api/personas", cx);
        let value = st.s.persona_id.clone().unwrap_or_default();
        (!personas.is_empty() || !value.is_empty()).then(|| Pick {
            label: "Persona".into(),
            cost: st.cost("persona", st.takes_live()),
            value,
            choices: std::iter::once(Choice::new("", "None")).chain(personas.iter().map(|p| Choice { details: Some(text(&p["description"])).filter(|d| !d.is_empty()).into_iter().collect(), ..Choice::new(text(&p["id"]), text(&p["name"])) })).collect(),
            set: self.setter(|v| json!({"personaId": Some(v).filter(|v| !v.is_empty())})),
            add: None,
        })
    }

    fn mode(&self, cx: &App) -> Option<Pick> {
        let modes = self.state(cx)?.modes?;
        Some(Pick {
            label: "Mode".into(),
            value: modes.current_mode_id,
            choices: modes.available_modes.iter().map(|m| Choice::new(&m.id, &m.name).mark(Mark::Mode(format!("{} {}", m.id, m.name)))).collect(),
            cost: None,
            set: self.setter(|v| json!({"pick": {"modeId": v}})),
            add: None,
        })
    }

    fn option(&self, id: &str, cx: &App) -> Option<Pick> {
        let option = self.state(cx)?.rest.into_iter().find(|o| o.id == id)?;
        let key = option.id.clone();
        Some(Pick { label: option.name.clone().into(), value: text(&option.current_value), choices: choices_of(&option), cost: None, set: self.setter(move |v| json!({"pick": {"options": {key.clone(): v}}})), add: None })
    }

    /// A setting as a line of the panel, which leads to its choices.
    fn pick(&self, glyph: Glyph, menu: Menu, of: impl Fn(&Self, &App) -> Option<Pick> + 'static, cx: &App) -> Menu {
        let Some(pick) = of(self, cx) else { return menu };
        let now = pick.choices.iter().find(|c| c.value == pick.value);
        let (mark, price) = (now.and_then(|c| c.mark.clone()), pick.cost);
        let item = Item::new(pick.label.clone()).glyph(glyph).value(now.map_or(pick.value.clone(), |c| c.name.clone())).trail(move |_, cx| {
            row().flex_shrink_0().gap(px(8.)).children(cost_mark(price, &colors(cx))).children(mark.as_ref().map(|m| m.draw(16., cx))).into_any_element()
        });
        let this = self.clone();
        menu.page(item, move |menu, _, cx| match of(&this, cx) {
            Some(pick) => choose(menu, pick),
            None => menu,
        })
    }

    // ---- what it carries ----

    fn links(&self, key: &'static str, ids: Vec<String>, cx: &mut App) {
        store(cx).update(cx, |store, cx| store.set_links(&self.id, key, ids, cx));
    }

    fn toggler(&self, key: &'static str, held: &[String], id: String) -> impl Fn(&ClickEvent, &mut Window, &mut App) + 'static {
        let mut next: Vec<String> = held.iter().filter(|h| **h != id).cloned().collect();
        if next.len() == held.len() {
            next.push(id);
        }
        let this = self.clone();
        move |_, _, cx| this.links(key, next.clone(), cx)
    }

    fn servers(&self, menu: Menu, cx: &App) -> Menu {
        let Some(st) = self.state(cx) else { return menu };
        let all = list("/api/mcp-servers", cx);
        let needed = st.agent.as_ref().map(|a| a.required_mcp.clone()).unwrap_or_default();
        let on: Vec<Value> = all.iter().filter(|s| needed.contains(&text(&s["id"])) || st.s.mcp_server_ids.contains(&text(&s["id"]))).cloned().collect();
        let price = st.cost("mcp", false);
        let value = if on.is_empty() { all.len().to_string() } else { format!("{} of {}", on.len(), all.len()) };
        let item = Item::new("MCP servers").glyph(i!("blocks")).value(value).trail(move |_, cx| {
            let c = colors(cx);
            row()
                .flex_shrink_0()
                .gap(px(8.))
                .when(!on.is_empty(), |d| d.child(row().children(on.iter().take(3).enumerate().map(|(n, s)| div().p(px(2.)).rounded_full().bg(c.popover).my(px(-2.)).when(n > 0, |d| d.ml(px(-8.))).child(server_mark(s, 16., 10., 8., cx))))))
                .children(cost_mark(price, &c))
                .into_any_element()
        });
        let this = self.clone();
        menu.page(item, move |menu, _, cx| this.server_list(menu, cx))
    }

    fn server_list(&self, menu: Menu, cx: &App) -> Menu {
        let Some(st) = self.state(cx) else { return menu };
        let c = colors(cx);
        let all = list("/api/mcp-servers", cx);
        let menu = if all.len() > MANY { menu.search("Search servers...") } else { menu };
        let mut menu = cost_note(menu, st.cost("mcp", false));
        if st.staged_links.as_ref().is_some_and(|l| l["mcpServerIds"].is_array()) {
            menu = menu.pending("applies on next send");
        }
        if all.is_empty() {
            menu = menu.note(None, "Nothing in the library yet. Add a server in Settings \u{203a} MCP servers.");
        }
        let needed = st.agent.as_ref().map(|a| a.required_mcp.clone()).unwrap_or_default();
        for (name, group) in server_groups(&all) {
            menu = menu.section(name);
            for server in group {
                let id = text(&server["id"]);
                let locked = needed.contains(&id);
                let (tone, trouble, tools) = server_status(server, &c, cx);
                let says = trouble.unwrap_or_else(|| if locked { format!("required by {}", st.agent_name()) } else { server_says(server) });
                let says = if tools > 0 { format!("{says} \u{b7} {}", ui::plural(tools, "tool")) } else { says };
                let face = server.clone();
                menu = menu.item(
                    Item::new(text(&server["name"])).known_as(id.clone()).lead(move |_, cx| server_mark(&face, 24., 14., 10., cx).into_any_element()).detail(says).mono().dot(tone).checked(locked || st.s.mcp_server_ids.contains(&id)).stays().disabled(locked).on_click(self.toggler("mcpServerIds", &st.s.mcp_server_ids, id)),
                );
            }
        }
        if !st.s.mcp_server_ids.is_empty() {
            let this = self.clone();
            menu = menu.section("").item(Item::new("Clear this thread's servers").glyph(i!("eraser")).stays().on_click(move |_, _, cx| this.links("mcpServerIds", Vec::new(), cx)));
        }
        menu.section("").item(Item::new("Manage servers...").glyph(i!("plus")).on_click(|_, window, cx| dock::navigate(Route::Settings("mcp".into()), false, window, cx)))
    }

    fn tools(&self, menu: Menu, st: &State, cx: &App) -> Menu {
        let mut menu = menu.section(if st.staged_links.is_some() { "Tools \u{2014} applies on next send" } else { "Tools" });
        let skills = list("/api/skills", cx);
        let held = skills.iter().filter(|s| st.s.skill_ids.contains(&text(&s["id"]))).count();
        let this = self.clone();
        menu = menu.page(Item::new("Skills").glyph(i!("graduation-cap")).value(if held == 0 { skills.len().to_string() } else { format!("{held} of {}", skills.len()) }), move |menu, _, cx| this.skills(menu, cx));
        let this = self.clone();
        menu = menu.page(Item::new("Slash commands").glyph(i!("square-terminal")).value(list("/api/commands", cx).len().to_string()), move |menu, _, cx| this.commands(menu, cx));
        let this = self.clone();
        if st.s.draft && !st.s.skill_ids.is_empty() {
            menu = menu.item(Item::new("Clear this thread's tools").glyph(i!("eraser")).stays().on_click(move |_, _, cx| this.links("skillIds", Vec::new(), cx)));
        } else if !st.s.draft && st.staged_links.is_some() {
            menu = menu.item(Item::new("Cancel pending tool changes").glyph(i!("undo-2")).stays().on_click(move |_, _, cx| store(cx).update(cx, |s, cx| s.settle_staged(&this.id, false, cx).detach())));
        }
        menu
    }

    fn reads(&self, st: &State, kind: &str) -> bool {
        // An agent that has not been heard of yet is not one that cannot.
        st.agent.as_ref().is_none_or(|a| a.workspace_layout.as_ref().is_some_and(|l| l[kind].as_str().is_some_and(|p| !p.is_empty())))
    }

    fn skills(&self, menu: Menu, cx: &App) -> Menu {
        let Some(st) = self.state(cx) else { return menu };
        let all = list("/api/skills", cx);
        let defaults: Vec<String> = store(cx).read(cx).project(&st.s.project_id).map(|p| p.defaults.skill_ids.clone()).unwrap_or_default();
        let mut menu = if all.len() > MANY { menu.search("Search skills...") } else { menu };
        if !self.reads(&st, "skills") {
            menu = menu.note(None, format!("{} does not read skills from the project \u{2014} these are linked, but it will not see them.", st.agent_name()));
        } else {
            menu = menu.note(None, "Linked skills are written into the shared project directory, so other live threads in the same folder and layout see them too (unless using a worktree).");
        }
        if all.is_empty() {
            return menu.note(None, "None in the library.");
        }
        all.iter().fold(menu.section(""), |menu, s| {
            let id = text(&s["id"]);
            let says = Some(text(&s["path"])).filter(|p| !p.is_empty()).unwrap_or_else(|| text(&s["description"]));
            let says = if defaults.contains(&id) {
                if says.is_empty() { "project default".to_string() } else { format!("{says} \u{b7} project default") }
            } else {
                says
            };
            menu.item(Item::new(text(&s["name"])).known_as(id.clone()).detail(says).mono().checked(st.s.skill_ids.contains(&id)).stays().on_click(self.toggler("skillIds", &st.s.skill_ids, id)))
        })
    }

    /// Every command is there to be typed, so there is nothing to pick.
    fn commands(&self, menu: Menu, cx: &App) -> Menu {
        let Some(st) = self.state(cx) else { return menu };
        let all = list("/api/commands", cx);
        let mut menu = if all.len() > MANY { menu.search("Search slash commands...") } else { menu };
        menu = menu.note(None, if self.reads(&st, "commands") { "Available to invoke with /name; command text is only sent when invoked.".to_string() } else { format!("{} does not support library commands.", st.agent_name()) });
        if all.is_empty() {
            return menu.note(None, "None in the library.");
        }
        all.iter().fold(menu.section(""), |menu, s| menu.item(Item::new(text(&s["name"])).known_as(text(&s["id"])).detail(format!("/{}", text(&s["name"]))).mono().checked(true).stays().disabled(true)))
    }

    // ---- who it asks, and who helps ----

    fn asks(&self, menu: Menu, st: &State, cx: &App) -> Menu {
        let agents = askable(cx);
        if agents.is_empty() {
            return menu;
        }
        let set = agents.iter().filter(|(id, ..)| st.s.ask_profiles.contains_key(id)).count();
        let this = self.clone();
        menu.page(Item::new("Ask agents").glyph(i!("handshake")).value(if set > 0 { set.to_string() } else { String::new() }), move |menu, _, cx| {
            let held = this.state(cx).map(|st| st.s.ask_profiles).unwrap_or_default();
            askable(cx).into_iter().fold(menu.section(""), |menu, (id, name, profiles)| {
                let on = held.get(&id).and_then(|h| profiles.iter().find(|p| h["profileId"] == *p.id)).map_or("Ask me".to_string(), |p| p.name.clone());
                let (this, face) = (this.clone(), Mark::Agent(id.clone()));
                menu.page(Item::new(name).known_as(id.clone()).lead(move |_, cx| face.draw(16., cx)).value(on), move |menu, _, cx| {
                    let (who, what) = (id.clone(), id.clone());
                    let menu = this.pick(i!("plug"), menu.section(""), move |this, cx| this.asked_profile(&who, cx), cx);
                    this.pick(i!("cpu"), menu, move |this, cx| this.asked_model(&what, cx), cx)
                })
            })
        })
    }

    fn set_ask(&self, agent: &str, choice: Option<Value>, cx: &mut App) {
        let Some(s) = store(cx).read(cx).session(&self.id).cloned() else { return };
        let mut asks: BTreeMap<String, Value> = s.ask_profiles;
        match choice {
            Some(choice) => asks.insert(agent.into(), choice),
            None => asks.remove(agent),
        };
        let patch = json!({"askProfiles": asks});
        // It is read when an ask is made, so it never waits for a turn.
        store(cx).update(cx, |store, cx| if s.draft { store.configure(&self.id, patch, cx) } else { store.patch_session(&self.id, patch, cx) });
    }

    fn asked_profile(&self, agent: &str, cx: &App) -> Option<Pick> {
        let st = self.state(cx)?;
        let (id, _, profiles) = askable(cx).into_iter().find(|a| a.0 == agent)?;
        let this = self.clone();
        Some(Pick {
            label: "Profile".into(),
            value: st.s.ask_profiles.get(agent).map(|h| text(&h["profileId"])).filter(|h| profiles.iter().any(|p| p.id == *h)).unwrap_or_default(),
            choices: std::iter::once(Choice::new("", "Ask me each time")).chain(profiles.iter().map(|p| Choice::new(&p.id, &p.name).mark(Mark::Profile(p.id.clone(), id.clone())))).collect(),
            cost: None,
            set: Rc::new(move |v, cx| this.set_ask(&id, (!v.is_empty()).then(|| json!({"profileId": v})), cx)),
            add: None,
        })
    }

    fn asked_model(&self, agent: &str, cx: &App) -> Option<Pick> {
        let st = self.state(cx)?;
        let (id, _, profiles) = askable(cx).into_iter().find(|a| a.0 == agent)?;
        let held = st.s.ask_profiles.get(agent)?;
        let profile = profiles.into_iter().find(|p| held["profileId"] == *p.id).filter(|p| !chats(p).is_empty())?;
        let this = self.clone();
        Some(Pick {
            label: "Model".into(),
            value: text(&held["model"]),
            choices: std::iter::once(Choice::new("", "Profile default")).chain(models_of(&profile).into_iter().map(|c| Choice { group: String::new(), details: Vec::new(), ..c })).collect(),
            cost: None,
            set: Rc::new(move |v, cx| this.set_ask(&id, Some(if v.is_empty() { json!({"profileId": profile.id}) } else { json!({"profileId": profile.id, "model": v}) }), cx)),
            add: None,
        })
    }

    fn helpers(&self, menu: Menu, st: &State, cx: &App) -> Menu {
        let models = self.model(cx).map(|p| p.choices.into_iter().filter(|c| !c.value.is_empty()).count()).unwrap_or(0);
        if st.agent.as_ref().and_then(|a| a.subagent_models_via.as_deref()) != Some("acp-env") || models == 0 || list("/api/model-roles", cx).is_empty() {
            return menu;
        }
        let (count, price) = (st.s.helper_models.len(), st.cost("helpers", false));
        let this = self.clone();
        let item = Item::new("Helper models").glyph(i!("users")).value(if count > 0 { count.to_string() } else { String::new() }).trail(move |_, cx| div().children(cost_mark(price, &colors(cx))).into_any_element());
        menu.page(item, move |menu, _, cx| {
            let Some(st) = this.state(cx) else { return menu };
            let roles = list("/api/model-roles", cx);
            let models = this.model(cx).map(|p| p.choices).unwrap_or_default();
            let mut menu = cost_note(menu, st.cost("helpers", false)).section("");
            for held in &st.s.helper_models {
                let role = held.role.clone();
                let name = roles.iter().find(|r| r["id"] == *role).map_or(role.clone(), |r| text(&r["label"]));
                let on = models.iter().find(|m| !m.value.is_empty() && m.value == held.model).map(|m| m.name.clone()).unwrap_or(if held.model.is_empty() { "Session model".into() } else { held.model.clone() });
                let this = this.clone();
                menu = menu.page(Item::new(name).known_as(role.clone()).value(on), move |menu, _, cx| {
                    let who = role.clone();
                    let menu = this.pick(i!("cpu"), menu.section(""), move |this, cx| this.helper(&who, cx), cx);
                    let (this, role) = (this.clone(), role.clone());
                    menu.section("").item(Item::new("Remove").glyph(i!("trash")).returns().on_click(move |_, _, cx| this.set_helper(&role, None, cx)))
                });
            }
            menu = menu.section("");
            match roles.iter().find(|r| !st.s.helper_models.iter().any(|h| r["id"] == *h.role)) {
                Some(role) => {
                    let (this, role) = (this.clone(), text(&role["id"]));
                    menu.item(Item::new("Add helper model").glyph(i!("plus")).stays().on_click(move |_, _, cx| this.set_helper(&role, Some(String::new()), cx)))
                }
                None => menu.note(None, "Every role is assigned"),
            }
        })
    }

    fn helper(&self, role: &str, cx: &App) -> Option<Pick> {
        let st = self.state(cx)?;
        let (this, who) = (self.clone(), role.to_string());
        Some(Pick {
            label: "Model".into(),
            value: st.s.helper_models.iter().find(|h| h.role == role)?.model.clone(),
            choices: std::iter::once(Choice::new("", "Session model")).chain(self.model(cx)?.choices.into_iter().filter(|c| !c.value.is_empty())).collect(),
            cost: None,
            set: Rc::new(move |v, cx| this.set_helper(&who, Some(v.to_string()), cx)),
            add: None,
        })
    }

    fn set_helper(&self, role: &str, model: Option<String>, cx: &mut App) {
        let Some(mut held) = self.state(cx).map(|st| st.s.helper_models) else { return };
        match (held.iter().position(|h| h.role == role), model) {
            (Some(at), Some(model)) => held[at].model = model,
            (Some(at), None) => {
                held.remove(at);
            }
            (None, Some(model)) => held.push(crate::wire::HelperModel { role: role.into(), model }),
            (None, None) => return,
        }
        self.set(json!({"helperModels": held}), cx);
    }

    // ---- how it answers ----

    fn answers(&self, menu: Menu, st: &State) -> Menu {
        let (kinds, drawn) = (suggested(&st.s), drawn(&st.s));
        let on = !kinds.is_empty() as usize + !drawn.is_empty() as usize;
        let price = st.cost("ui", false);
        let this = self.clone();
        let item = Item::new("Session settings").glyph(i!("settings-2")).value(format!("{on} of 2")).trail(move |_, cx| div().children(cost_mark(price, &colors(cx))).into_any_element());
        menu.section("").page(item, move |menu, _, cx| {
            let Some(st) = this.state(cx) else { return menu };
            let count = |n: usize, of: usize| if n == 0 { "Off".to_string() } else { format!("{n} of {of}") };
            let (a, b) = (this.clone(), this.clone());
            cost_note(menu, st.cost("ui", false))
                .section("")
                .page(Item::new("Suggestions").glyph(i!("sparkles")).value(count(suggested(&st.s).len(), SUGGESTIONS.len())), move |menu, _, cx| {
                    let held = a.state(cx).map(|st| suggested(&st.s)).unwrap_or_default();
                    SUGGESTIONS.iter().fold(menu.section(""), |menu, (id, name, says, glyph)| {
                        let (this, next) = (a.clone(), flipped(&held, id, SUGGESTIONS.iter().map(|k| k.0)));
                        menu.item(Item::new(*name).glyph(glyph).detail(*says).wrapped().checked(held.contains(id)).stays().on_click(move |_, _, cx| this.set(json!({"suggestKinds": next}), cx)))
                    })
                })
                .page(Item::new("Draw answers as UI").glyph(i!("layout-grid")).value(count(self::drawn(&st.s).len(), DRAWN.len())), move |menu, _, cx| {
                    let held = b.state(cx).map(|st| self::drawn(&st.s)).unwrap_or_default();
                    DRAWN.iter().fold(menu.section(""), |menu, (id, name, says, glyph)| {
                        let next = if *id == "layout" { if held.is_empty() { DRAWN.iter().map(|g| g.0).collect() } else { Vec::new() } } else { flipped(&held, id, DRAWN.iter().map(|g| g.0)) };
                        let this = b.clone();
                        menu.item(Item::new(*name).glyph(glyph).detail(*says).wrapped().checked(held.contains(id)).stays().disabled(*id != "layout" && held.is_empty()).on_click(move |_, _, cx| this.set(json!({"uiGroups": next}), cx)))
                    })
                })
        })
    }

    // ---- lately ----

    fn lately(&self, mut menu: Menu, st: &State, cx: &App) -> Menu {
        let shared = store(cx);
        let store = shared.read(cx);
        let now = st.recent();
        let mut first = true;
        // Only what could still be picked: the profile is there, serves the agent and lists the model.
        let rows = recents().into_iter().filter(|r| *r != now && (st.s.draft || r.agent_id == st.s.agent_id)).filter_map(|r| {
            let profile = store.profile(&r.profile_id).filter(|p| serves(p, &r.agent_id))?;
            let id = if r.model.is_empty() { &profile.default_model } else { &r.model };
            let model = chats(profile).into_iter().find(|m| m.id == *id);
            let gone = chats(profile).is_empty() || !r.model.is_empty() && model.is_none() || !r.effort.is_empty() && !model.is_some_and(|m| m.reasoning_efforts.contains(&r.effort));
            (!gone).then(|| (r.clone(), profile, model))
        });
        for (recent, profile, model) in rows.take(3) {
            if std::mem::take(&mut first) {
                menu = menu.section("Recent");
            }
            let other = (recent.agent_id != now.agent_id).then(|| store.agent(&recent.agent_id)).flatten();
            let mark = match (other, model.filter(|m| !m.icon_url.is_empty())) {
                (Some(agent), _) => Mark::Agent(agent.id.clone()),
                (None, Some(model)) => Mark::Model(model.icon_url.clone()),
                _ => Mark::Profile(profile.id.clone(), recent.agent_id.clone()),
            };
            let name = if recent.model.is_empty() { "Profile default".into() } else { model.map(|m| m.label.clone()).filter(|l| !l.is_empty()).unwrap_or(recent.model.clone()) };
            let says = [other.map(|a| a.name.clone()).unwrap_or_default(), profile.name.clone(), recent.effort.clone()].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
            let (this, now, draft) = (self.clone(), now.clone(), st.s.draft);
            let key = format!("recent {} {} {} {}", recent.agent_id, recent.profile_id, recent.model, recent.effort);
            menu = menu.item(Item::new(name).known_as(key).detail(says).lead(move |_, cx| mark.draw(16., cx)).stays().on_click(move |_, _, cx| {
                remember(now.clone());
                remember(recent.clone());
                let mut patch = json!({"profileId": recent.profile_id, "model": recent.model, "effort": recent.effort});
                if draft {
                    patch["agentId"] = json!(recent.agent_id);
                }
                this.set(patch, cx)
            }));
        }
        menu
    }

    pub fn menu(&self, menu: Menu, cx: &App) -> Menu {
        let (opening, closing) = (self.clone(), self.clone());
        let menu = menu
            .panel()
            .width(320.)
            .on_open(move |_, cx| {
                opening.learn(false, cx);
                BEFORE.set(opening.state(cx).filter(State::overridden).map(|st| st.recent()));
            })
            // A setup moved to is one to offer again, and so is the one that was left.
            .on_close(move |_, cx| {
                let (before, after) = (BEFORE.take(), closing.state(cx).filter(State::overridden).map(|st| st.recent()));
                if let Some(after) = after.filter(|a| before.as_ref() != Some(a)) {
                    before.into_iter().for_each(remember);
                    remember(after);
                }
            });
        let Some(st) = self.state(cx) else { return menu };
        let mut menu = self.lately(menu, &st, cx).section(if st.s.draft { "Start this thread with" } else { "Session" });
        if st.s.draft {
            // Until the agents have come there are none to pick from, and their page would be blank.
            menu = if store(cx).read(cx).agents.is_empty() { menu.item(Item::new("Agent").glyph(i!("bot")).waiting()) } else { self.pick(i!("bot"), menu, Self::agent, cx) };
        }
        menu = self.pick(i!("plug"), menu, Self::profile, cx);
        let (asking, refused) = store(cx).read(cx).peek(&options_path(&st.s.profile_id, &st.s.agent_id, &st.s.project_id)).map_or((false, false), |q| (q.loading, q.error.is_some()));
        // Nothing at all is known of a draft's agent, which is said once, below.
        let blank = st.s.draft && !st.overridden() && st.unanswered;
        let coming = asking && !st.answered && !st.live && !st.overridden() && !blank;
        for (glyph, name, of) in [(i!("cpu"), "Model", Self::model as fn(&Self, &App) -> Option<Pick>), (i!("gauge"), "Effort", Self::effort)] {
            menu = if coming && of(self, cx).is_none() { menu.item(Item::new(name).glyph(glyph).waiting()) } else { self.pick(glyph, menu, of, cx) };
        }
        menu = self.servers(menu, cx);
        menu = self.pick(i!("drama"), menu, Self::persona, cx);
        menu = self.asks(menu, &st, cx);
        menu = self.helpers(menu, &st, cx);
        let this = self.clone();
        if refused && !st.live {
            // Whatever else is drawn came from somewhere else, or from before.
            menu = menu.item(Item::new(format!("Couldn't reach {} \u{2014} try again", st.agent_name())).glyph(i!("refresh-cw")).stays().on_click(move |_, _, cx| this.learn(true, cx)));
        } else if blank {
            menu = match asking {
                _ if st.profile.is_none() => menu.note(None, "Pick a profile to start this thread."),
                true => [(i!("cpu"), "Model"), (i!("gauge"), "Effort"), (i!("shield"), "Mode")].into_iter().fold(menu, |menu, (glyph, name)| menu.item(Item::new(name).glyph(glyph).waiting())),
                false => menu.note(None, format!("{} offers nothing to configure before the thread starts.", st.agent_name())),
            };
        }
        menu = self.answers(self.tools(menu, &st, cx), &st);
        if st.modes.is_none() && st.rest.is_empty() {
            return menu;
        }
        menu = self.pick(i!("shield"), menu.section("Agent options"), Self::mode, cx);
        for option in &st.rest {
            if option.kind == "boolean" {
                let (this, id, on) = (self.clone(), option.id.clone(), option.current_value == true);
                menu = menu.item(Item::new(option.name.clone()).glyph(i!("sliders-horizontal")).known_as(option.id.clone()).checked(on).stays().on_click(move |_, _, cx| this.set(json!({"pick": {"options": {id.clone(): !on}}}), cx)));
            } else {
                let id = option.id.clone();
                menu = self.pick(i!("sliders-horizontal"), menu, move |this, cx| this.option(&id, cx), cx);
            }
        }
        if st.s.draft {
            let (this, busy) = (self.clone(), asking);
            let item = Item::new("Refresh options").stays().disabled(busy).on_click(move |_, _, cx| this.learn(true, cx));
            menu = menu.item(if busy { item.lead(|_, cx| ui::spinner(16., colors(cx).muted_fg).into_any_element()) } else { item.glyph(i!("refresh-cw")) });
        }
        menu
    }

    // ---- the line that opens it ----

    /// The model, the effort and the mode, in this much room. What there is no room for is dropped from the end, and
    /// `whole` still says it. `drafted` is how much of a draft the thread still is, and `ground` what it stands on.
    pub fn face(&self, room: f32, drafted: f32, ground: Hsla, window: &mut Window, cx: &mut App) -> Option<(AnyElement, String)> {
        let st = self.state(cx)?;
        let c = colors(cx);
        let (model, effort, mode) = (st.model_name(), st.effort_name(), st.mode().map(|m| (m.id.clone(), m.name.clone())));
        let profile = st.profile.as_ref().filter(|p| !p.is_virtual).map(|p| p.name.clone());
        let whole = [Some(model.clone()), effort.as_ref().map(|e| e.0.clone()), mode.as_ref().map(|m| m.1.clone()), profile.clone()].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ");
        let logo = st.listed().map(|m| m.icon_url.clone()).filter(|u| !u.is_empty());
        let vendor = |size: f32| match &logo {
            Some(url) => ui::picture(url, size, true, cx, || Mark::Profile(st.s.profile_id.clone(), st.s.agent_id.clone()).draw(size, cx)),
            None => Mark::Profile(st.s.profile_id.clone(), st.s.agent_id.clone()).draw(size, cx),
        };
        // Before it starts, who answers is a choice too, so the agent stands beside the maker. Then it goes in behind it.
        let maker = vendor(if drafted >= 1. { 16. } else { 14. });
        let marks = if drafted > 0. && (logo.is_some() || st.profile.as_ref().is_some_and(|p| !p.logo_url.is_empty())) {
            let agent = div().flex_shrink_0().w(px(16. * drafted)).overflow_hidden().opacity(drafted).child(Mark::Agent(st.s.agent_id.clone()).draw(16., cx));
            row().flex_shrink_0().child(agent).child(div().my(px(-2. * drafted)).ml(px(-6. * drafted)).p(px(2. * drafted)).rounded_full().bg(ground).child(maker))
        } else {
            row().flex_shrink_0().child(maker)
        };
        let level = effort.as_ref().and_then(|e| e.1);
        let filled = motion::follow("effort-level", level.map_or(0., |(at, of)| lit(at, of) as f32), motion::GLIDE, window, cx);
        let shows = Shows::of(room - if drafted > 0. { 10. * drafted } else { 0. }, &model, effort.as_ref().map(|e| (e.0.as_str(), e.1.is_some())), mode.as_ref().map(|m| m.1.as_str()), profile.as_deref());
        // A mark is as close to its word in each of them, and they are twice that apart.
        let face = row()
            .gap(px(10.))
            .min_w_0()
            .max_w(px(room.clamp(96., 448.)))
            .child(row().min_w_0().gap(px(5.)).child(marks).child(div().min_w_0().truncate().font_weight(FontWeight::MEDIUM).text_color(c.foreground).child(model)))
            .when_some(effort, |d, (word, level)| {
                d.child(row().flex_shrink_0().gap(px(5.)).when_some(level, |d, (_, of)| d.child(meter(filled, of, c.muted_fg))).when(level.is_none() || shows.effort, |d| d.child(word)))
            })
            .when_some(mode, |d, (id, name)| {
                let (glyph, warn) = mode_mark(&format!("{id} {name}"));
                d.child(row().flex_shrink_0().gap(px(5.)).child(icon(glyph, 12., if warn { c.warning } else { c.muted_fg })).when(shows.mode, |d| d.child(name)))
            })
            .when_some(profile.filter(|_| shows.profile), |d, name| d.child(div().min_w_0().truncate().border_l_1().border_color(c.border).pl(px(6.)).child(name)));
        Some((face.into_any_element(), whole))
    }

    // ---- what waits for the next turn ----

    pub fn waiting(&self, cx: &App) -> Option<Waiting> {
        let shared = store(cx);
        let store = shared.read(cx);
        let row = store.session(&self.id).filter(|s| !s.draft)?;
        let data = &self.live.read(cx).data;
        let staged = data.staged.as_ref()?;
        let live = store.agent(&row.agent_id).is_some_and(|a| a.live_config.is_some());
        let profile = store.profile(staged["profileId"].as_str().unwrap_or(&row.profile_id));
        let mut changes: Vec<Change> = Vec::new();
        // The server holds the profile, model and effort together, so the ones that did not move are
        // left out.
        let mut add = |kind: &'static str, glyph: Glyph, label: &str, value: String| changes.push(Change { kind, glyph, label: label.into(), value });
        let moved = |key: &str, now: &str| staged[key].as_str().filter(|v| *v != now).map(str::to_string);
        if let Some(id) = moved("profileId", &row.profile_id) {
            add("profile", i!("plug"), "Profile", store.profile(&id).map_or(id, |p| p.name.clone()));
        }
        if let Some(id) = moved("model", &row.model) {
            let name = profile.and_then(|p| p.models.iter().find(|m| m.id == id)).map(|m| m.label.clone()).filter(|l| !l.is_empty());
            add("model", i!("cpu"), "Model", name.unwrap_or(if id.is_empty() { "profile default".into() } else { id }));
        }
        if let Some(effort) = moved("effort", &row.effort) {
            add("effort", i!("gauge"), "Effort", if effort.is_empty() { "default".into() } else { effort });
        }
        let next = overlaid(row, Some(staged));
        if suggested(&next) != suggested(row) {
            add("ui", i!("sparkles"), "Suggestions", if suggested(&next).is_empty() { "off".into() } else { "on".into() });
        }
        if drawn(&next) != drawn(row) {
            let n = drawn(&next).len();
            add("ui", i!("layout-grid"), "Drawn UI", if n == 0 { "off".into() } else { format!("{n} of {} groups", DRAWN.len()) });
        }
        if next.helper_models != row.helper_models {
            let named = next.helper_models.iter().map(|h| h.role.clone()).collect::<Vec<_>>().join(", ");
            add("helpers", i!("users"), "Helper models", if named.is_empty() { "none".into() } else { named });
        }
        if let Some(id) = staged["modeId"].as_str() {
            let name = data.modes.iter().flat_map(|m| &m.available_modes).find(|m| m.id == id).map(|m| m.name.clone());
            add("mode", i!("shield"), "Mode", name.unwrap_or(id.into()));
        }
        for (id, value) in staged["options"].as_object().into_iter().flatten() {
            let option = data.config_options.iter().find(|o| o.id == *id).cloned().map(|o| ConfigOption { current_value: value.clone(), ..o });
            add("option", i!("sliders-horizontal"), option.as_ref().map_or(id, |o| &o.name), option.as_ref().map_or_else(|| text(value), current));
        }
        for (key, label, path, glyph) in [("mcpServerIds", "MCP", "/api/mcp-servers", i!("blocks")), ("skillIds", "Skills", "/api/skills", i!("graduation-cap")), ("commandIds", "Commands", "/api/commands", i!("square-terminal"))] {
            let Some(ids) = staged[key].as_array() else { continue };
            let rows = list(path, cx);
            let names = ids.iter().map(|id| rows.iter().find(|r| r["id"] == *id).map_or(text(id), |r| text(&r["name"]))).collect::<Vec<_>>().join(", ");
            add("link", glyph, label, if names.is_empty() { "none".into() } else { names });
        }
        // A running turn takes what its agent can take as it is. The rest is read when one starts.
        let steering = data.turn_active && !data.paused;
        let fits = |c: &Change| matches!(c.kind, "mode" | "option") || live && matches!(c.kind, "profile" | "model" | "effort");
        let names = |fit: bool| changes.iter().filter(|c| (!steering || fits(c)) == fit).map(|c| c.label.clone()).collect::<Vec<_>>();
        let (now, later) = (names(true), names(false));
        let costs: Vec<Cost> = changes.iter().filter(|c| data.turn_active && (!steering || fits(c))).filter_map(|c| match c.kind {
            "mode" | "option" => None,
            "link" => (c.label == "MCP").then(|| cost("mcp", false)),
            kind => Some(cost(kind, live)),
        }).collect();
        let left = data.staged_steer_at.filter(|_| steering && !now.is_empty()).map(|at| ((at - crate::platform::now_ms()).max(0) + 999) / 1000);
        (!changes.is_empty()).then(|| Waiting { steering, running: data.turn_active, now, later, cost: summed(&costs), changes, left })
    }
}

pub struct Change {
    kind: &'static str,
    pub glyph: Glyph,
    pub label: String,
    pub value: String,
}

/// The changes a started thread is carrying to its next turn.
pub struct Waiting {
    pub changes: Vec<Change>,
    steering: bool,
    running: bool,
    /// What the button takes, and what waits for the next message whatever it does.
    now: Vec<String>,
    later: Vec<String>,
    pub cost: Option<Cost>,
    /// Seconds until the server steers it in by itself.
    pub left: Option<i64>,
}

impl Waiting {
    pub fn title(&self) -> String {
        self.left.map_or("Settings on next send".into(), |n| format!("Steering in {n}s"))
    }
    pub fn verb(&self) -> Option<&'static str> {
        (!self.steering || !self.now.is_empty()).then_some(if self.steering { "Steer now" } else { "Apply now" })
    }
    pub fn says(&self) -> String {
        match (self.steering, self.running) {
            (true, _) if self.now.is_empty() => "Nothing here can be taken mid-turn. It applies on your next send.".into(),
            (true, _) => {
                let now = self.now.join(", ");
                let first = self.left.map_or_else(|| format!("Steer now takes {now} on the running agent."), |n| format!("Steering {now} in {n}s."));
                let rest = if self.later.is_empty() { String::new() } else { format!(" {} wait{} for your next send.", self.later.join(", "), if self.later.len() == 1 { "s" } else { "" }) };
                first + &rest
            }
            (false, true) => "Applies when the held turn continues. Apply now takes it now.".into(),
            _ => "Applies on the next send. Apply now takes it now.".into(),
        }
    }
}

/// Several costs as one: the worst of each kind, said once.
fn summed(costs: &[Cost]) -> Option<Cost> {
    let any = |words: &str| costs.iter().any(|c| c.1.contains(words));
    let restarts = if any("Restarts the agent") { 2 } else if any("May restart") { 1 } else { 0 };
    let cache = if any("cache starts over") { 2 } else if any("Some providers") || any("keeps the cache;") { 1 } else { 0 };
    (!costs.is_empty()).then_some(match (restarts, cache) {
        (2, 2) => (true, "Restarts the agent. The prompt cache starts over."),
        (2, 1) => (true, "Restarts the agent. Some providers may drop the cached history."),
        (2, _) => (true, "Restarts the agent. The prompt cache is kept."),
        (1, 2) => (true, "May restart the agent. The prompt cache starts over."),
        (1, 1) => (true, "May restart the agent. Some providers may drop the cached history."),
        (1, _) => (true, "May restart the agent. The prompt cache is kept."),
        (_, 2) => (true, "No restart. The prompt cache starts over."),
        (_, 1) => (true, "No restart. Some providers may drop the cached history."),
        _ => (false, "No restart. The prompt cache is kept."),
    })
}

pub fn suggested(s: &Session) -> Vec<&'static str> {
    match &s.suggest_kinds {
        Some(held) => SUGGESTIONS.iter().map(|k| k.0).filter(|id| held.iter().any(|h| h == id)).collect(),
        None => SUGGESTED.to_vec(),
    }
}

/// Nothing is off; anything at all brings the layout the rest stands on.
fn drawn(s: &Session) -> Vec<&'static str> {
    match &s.ui_groups {
        Some(held) if held.is_empty() => Vec::new(),
        Some(held) => DRAWN.iter().map(|g| g.0).filter(|id| *id == "layout" || held.iter().any(|h| h == id)).collect(),
        None => DRAWN.iter().map(|g| g.0).collect(),
    }
}

/// The set with one of its members turned over, in the order they are listed.
fn flipped(held: &[&'static str], id: &str, all: impl Iterator<Item = &'static str>) -> Vec<&'static str> {
    all.filter(|k| held.contains(k) != (*k == id)).collect()
}

/// The agents an ask can reach: installed, each with the profiles that run it.
pub fn askable(cx: &App) -> Vec<(String, String, Vec<Profile>)> {
    let installed: Vec<String> = fetch("/api/agents/status", cx).and_then(|v| v["agents"].as_array().cloned()).unwrap_or_default().iter().filter(|a| a["installed"] == true).map(|a| text(&a["agentId"])).collect();
    let shared = store(cx);
    let store = shared.read(cx);
    let own = |id: &str| store.profiles.iter().filter(|p| p.agents.contains_key(id) && !p.hidden && !p.disabled).cloned().collect::<Vec<_>>();
    store.agents.iter().filter(|a| installed.contains(&a.id)).map(|a| (a.id.clone(), a.name.clone(), own(&a.id))).filter(|a| !a.2.is_empty()).collect()
}

/// A server's light, what is wrong with it, and how many tools it brings.
fn server_status(server: &Value, c: &Colors, cx: &App) -> (Hsla, Option<String>, usize) {
    let idle = c.muted_fg.opacity(0.4);
    if server["type"] == "builtin" {
        return (c.success, None, 0);
    }
    let answer = fetch(&catalog_path(server), cx);
    let tools = answer.as_ref().filter(|a| a["ok"] == true).and_then(|a| a["tools"].as_array().map(Vec::len)).unwrap_or(0);
    let state = &server["authState"];
    if server["type"] == "http" && server["auth"] == "oauth" && state["kind"] == "oauth" && state["state"] != "connected" {
        return (c.warning, Some("Needs authorization \u{2014} Settings \u{203a} MCP servers".into()), tools);
    }
    match answer {
        Some(a) if a["ok"] == true => (c.success, None, tools),
        Some(a) if a["deferred"] != true && a["error"].is_string() => (c.destructive, Some(format!("Error \u{2014} {}", text(&a["error"]))), tools),
        _ => (idle, None, tools),
    }
}

/// The servers as a list of them is parted: each named group, then what was added to none, then the harness's own.
pub fn server_groups<'a>(all: impl IntoIterator<Item = &'a Value>) -> Vec<(String, Vec<&'a Value>)> {
    let mut groups: Vec<(u8, String, Vec<&Value>)> = Vec::new();
    for server in all {
        let (rank, name) = match server["group"].as_str().filter(|g| !g.is_empty()) {
            _ if server["type"] == "builtin" => (2, "Built-in"),
            Some(group) => (0, group),
            None => (1, "Added"),
        };
        match groups.iter_mut().find(|g| g.0 == rank && g.1 == name) {
            Some(group) => group.2.push(server),
            None => groups.push((rank, name.into(), vec![server])),
        }
    }
    groups.sort_by_key(|g| (g.0, g.1.to_lowercase()));
    groups.into_iter().map(|(_, name, servers)| (name, servers)).collect()
}

fn server_says(server: &Value) -> String {
    match (server["type"].as_str().unwrap_or_default(), server["builtin"].as_str().unwrap_or_default()) {
        ("builtin", "web-search") => "built-in \u{b7} web search + fetch".into(),
        ("builtin", "agents") => "built-in \u{b7} agents and workflows".into(),
        ("builtin", "harness") => "built-in \u{b7} manage the harness".into(),
        ("builtin", "plan") => "built-in \u{b7} plan and todos on the task board".into(),
        ("builtin", "inbox") => "built-in \u{b7} posts to the inbox while it works".into(),
        ("builtin", _) => "built-in \u{b7} project knowledge base".into(),
        ("http", _) if server["auth"] == "oauth" => format!("{} \u{b7} OAuth", text(&server["url"])),
        ("http", _) => text(&server["url"]),
        _ => std::iter::once(text(&server["command"])).chain(server["args"].as_array().into_iter().flatten().map(text)).collect::<Vec<_>>().join(" "),
    }
}

/// Put a model the profile does not list on its list, and move to it.
fn add_model(profile: String, set: Set, window: &mut Window, cx: &mut App) {
    crate::sidebar::prompt("Add a model", "anthropic/claude-sonnet-4.5", "", "Add", window, cx, move |id, _, cx| {
        let shared = store(cx);
        let call = shared.update(cx, |s, cx| s.call("POST", &format!("/api/profiles/{}/models", crate::net::encode(&profile)), Some(json!({"id": id, "label": id})), cx));
        let set = set.clone();
        cx.spawn(async move |cx| {
            let answer = call.await;
            cx.update(|cx| match answer {
                Ok(_) => {
                    shared.update(cx, |s, cx| {
                        s.load_catalog(cx);
                        s.invalidate(&["options:"], cx);
                    });
                    set(&id, cx);
                }
                Err(error) => shared.update(cx, |s, cx| s.failed("Couldn't add that model", &error, cx)),
            });
        })
        .detach();
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn option(id: &str, category: &str, now: &str, values: &[&str]) -> Value {
        json!({"id": id, "name": id, "type": "select", "category": category, "currentValue": now, "options": values.iter().map(|v| json!({"value": v, "name": v})).collect::<Vec<_>>()})
    }

    #[test]
    fn servers_are_parted_by_group_and_the_built_in_come_last() {
        let all = [json!({"id": "a", "type": "builtin"}), json!({"id": "b", "type": "http"}), json!({"id": "c", "type": "http", "group": "Work"}), json!({"id": "d", "type": "http", "group": "Google"}), json!({"id": "e", "type": "stdio", "group": "Google"})];
        let parted: Vec<(String, Vec<&str>)> = server_groups(&all).into_iter().map(|(name, of)| (name, of.iter().filter_map(|s| s["id"].as_str()).collect())).collect();
        let part = |name: &str, of: &[&'static str]| (name.to_string(), of.to_vec());
        assert_eq!(parted, vec![part("Google", &["d", "e"]), part("Work", &["c"]), part("Added", &["b"]), part("Built-in", &["a"])]);
    }

    /// What has a mark of its own gives up its words before the model's name is cut.
    #[test]
    fn the_name_of_the_model_is_the_last_to_be_cut() {
        let at = |room: f32| {
            let s = Shows::of(room, "Claude Opus 5.6", Some(("Medium", true)), Some("Bypass permissions"), Some("9router"));
            (s.effort, s.mode, s.profile)
        };
        assert_eq!(at(420.), (true, true, true));
        assert_eq!(at(340.), (true, true, false));
        assert_eq!(at(250.), (true, false, false));
        assert_eq!(at(170.), (false, false, false));
    }

    #[test]
    fn a_draft_reads_the_set_of_the_model_it_picked() {
        let probe = json!({
            "configOptions": [option("m", "model", "plain", &["plain", "deep"])],
            "byModel": {"deep": [option("m", "model", "deep", &["plain", "deep"]), option("e", "thought_level", "low", &["low", "high"]), option("x", "other", "a", &["a", "b"])]},
        });
        let mut s = Session { draft: true, ..Default::default() };
        assert_eq!(shown(&probe, &s).len(), 1);
        (s.model, s.effort) = ("deep".into(), "high".into());
        s.config_choices.insert("x".into(), json!("gone"));
        let now: Vec<String> = shown(&probe, &s).iter().map(|o| text(&o.current_value)).collect();
        // A pick the agent no longer offers is not drawn as one it is on.
        assert_eq!(now, ["deep", "high", "a"]);
    }

    #[test]
    fn a_model_nobody_asked_about_is_not_given_anothers_efforts() {
        let probe = json!({
            "configOptions": [option("m", "model", "plain", &["plain", "late"]), option("e", "thought_level", "low", &["low", "high"]), option("x", "other", "a", &["a", "b"])],
            "byModel": {},
            "unswept": ["late"],
        });
        let ids = |model: &str| options_for(&probe, model).into_iter().map(|o| o.id).collect::<Vec<_>>();
        assert_eq!(ids("late"), ["m", "x"]);
        // One the agent would not select is asked about, and gets the set there is.
        assert_eq!(ids("plain"), ["m", "e", "x"]);
    }

    #[test]
    fn another_profiles_answer_says_nothing_of_the_models() {
        let probe = json!({
            "configOptions": [option("m", "model", "theirs", &["theirs"]), option("e", "thought_level", "low", &["low"]), option("x", "other", "a", &["a", "b"])],
            "byModel": {"theirs": [option("e", "thought_level", "low", &["low"])]},
            "modes": {"currentModeId": "plan", "availableModes": [{"id": "plan", "name": "Plan"}]},
        });
        let lent = borrowed(&probe);
        let s = Session { draft: true, model: "theirs".into(), ..Default::default() };
        assert_eq!(shown(&lent, &s).into_iter().map(|o| o.id).collect::<Vec<_>>(), ["x"]);
        assert_eq!(read::<Modes>(&lent["modes"]).current_mode_id, "plan");
    }

    #[test]
    fn what_waits_is_drawn_over_the_row() {
        let s = Session { model: "a".into(), effort: "low".into(), persona_id: Some("p".into()), ..Default::default() };
        let next = overlaid(&s, Some(&json!({"model": "b", "personaId": null, "uiGroups": [], "options": {"x": 1}})));
        assert_eq!((next.model.as_str(), next.effort.as_str(), next.persona_id.as_ref()), ("b", "low", None));
        assert!(drawn(&next).is_empty() && drawn(&s).len() == DRAWN.len());
    }

    #[test]
    fn the_careful_modes_are_known_before_the_gentle_ones() {
        assert_eq!(mode_mark("acceptEdits Auto-accept edits"), (i!("zap"), true));
        assert_eq!(mode_mark("acceptEdits Accept edits"), (i!("pencil"), false));
        assert_eq!(mode_mark("plan Plan"), (i!("clipboard-list"), false));
        assert_eq!(mode_mark("x Something"), (i!("shield"), false));
    }

    #[test]
    fn an_effort_fills_its_place_in_a_list_of_any_length() {
        assert_eq!([lit(0, 3), lit(2, 3), lit(0, 8), lit(7, 8)], [1, 3, 1, 5]);
    }

    #[test]
    fn a_setup_is_listed_once_and_newest_first() {
        let r = |m: &str| Recent { model: m.into(), ..Default::default() };
        assert_eq!(with_recent(vec![r("a"), r("b")], r("b")), [r("b"), r("a")]);
    }

    #[test]
    fn a_member_turns_over_and_the_order_stays() {
        assert_eq!(flipped(&["prompts", "files"], "commands", SUGGESTIONS.iter().map(|k| k.0)), ["prompts", "commands", "files"]);
        assert_eq!(flipped(&["prompts", "files"], "prompts", SUGGESTIONS.iter().map(|k| k.0)), ["files"]);
    }

    #[test]
    fn costs_together_say_the_worst_of_each_once() {
        assert_eq!(summed(&[cost("effort", true), cost("model", true)]), Some((true, "No restart. The prompt cache starts over.")));
        assert_eq!(summed(&[cost("helpers", false)]), Some((true, "Restarts the agent. Some providers may drop the cached history.")));
        assert_eq!(summed(&[]), None);
    }
}
