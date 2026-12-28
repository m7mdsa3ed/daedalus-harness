//! One signal being edited: the draft and the drafts before it, what is picked in it, and all that
//! can be done to it. The canvas and the panels are drawn from this and change nothing by themselves.

use super::{
    completion::{Base, Env},
    layout,
    meta::{self, Effects, NODE_W, Pt},
    model::{self, History, Snapshot, Types, list, node, nodes, put, text, trigger_card, trigger_of},
    readable::{self, Trace},
    simulation::Review,
    structure::{self, Section, Usage},
    wires::Activity,
};
use crate::{
    net::{self, encode},
    pages::fetch,
    platform::{load_json, save_json},
    store::{Tone, store},
};
use gpui_kit::*;
use serde_json::{Value, json};
use std::{
    cell::Cell,
    collections::{BTreeSet, HashMap, HashSet},
    rc::Rc,
    time::Duration,
};

/// What can stand beside the canvas.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Panel {
    /// The step or trigger that is picked.
    Node,
    Assistant,
    Outline,
    State,
    Events,
    Settings,
    Runs,
    Simulate,
    Versions,
}

/// What the page or the canvas is asked to do.
pub enum Cue {
    Open(Panel),
    Shut(Panel),
    /// Bring cards into view, or all of them.
    Fit { cards: Option<Vec<String>>, pad: f32, ms: u64 },
    /// Go to a card and make it readable.
    Look(String),
}

/// What the Simulate panel is showing.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Mode {
    #[default]
    Scenarios,
    Walk,
}

pub struct Builder {
    pub id: String,
    pub detail: Option<Rc<Value>>,
    pub types: Types,
    /// The answers the step types were made from, to know when they are others.
    made_from: [Option<Rc<Value>>; 3],
    pub history: History,
    saved: Snapshot,
    /// The draft as the server has it, which may be written differently from what was sent.
    stored: Snapshot,
    /// What the server has now, when it was changed elsewhere under edits that are not saved.
    pub elsewhere: Option<Snapshot>,
    pub dirty: bool,
    pub issues: Rc<Vec<Value>>,
    pub selected: Option<String>,
    /// The other cards of a selection of several.
    pub also: BTreeSet<String>,
    pub section: Option<String>,
    pub state_key: Option<String>,
    pub show_map: bool,
    pub inspected: Option<String>,
    pub review: Review,
    pub mode: Mode,
    /// A scenario asked to be open in the Simulate panel.
    pub scenario: Option<String>,
    /// What should have happened instead is being written down.
    pub noting: bool,
    stepwise_before_walk: Option<bool>,
    /// The handler or interrupt a card on the canvas opened.
    pub event: Option<String>,
    /// The first thing to ask the assistant, when the page was opened with it.
    pub ask: Option<String>,
    pub copied: Option<Value>,
    pub saving: bool,
    pub publishing: bool,
    pub gone: bool,
    tidied: bool,
    /// The middle of what the canvas shows. The canvas keeps it.
    pub middle: Rc<Cell<Pt>>,
    /// What the pieces drawn from the draft were worked out from last.
    derived: Option<Derived>,
    activity: Option<Rc<Activity>>,
    pub traces: Rc<HashMap<String, Trace>>,
    pub jobs: Rc<HashMap<String, Job>>,
    /// What an expression can read, by the place it stands in, for the draft as it is.
    known: (Base, HashMap<String, Rc<Env>>),
    _again: Task<()>,
}

/// The next thing a run has planned, on the step that planned it.
#[derive(Clone, Debug, PartialEq)]
pub struct Job {
    pub action: String,
    pub at: i64,
    pub source: String,
    pub count: usize,
}

#[derive(Clone)]
struct Derived {
    from: Rc<Value>,
    types: Types,
    sections: Rc<Vec<Section>>,
    usage: Rc<Usage>,
    effects: Effects,
}

impl EventEmitter<Cue> for Builder {}

const COPIED: &str = "wf_copied_step";
pub const NODE_TYPES: &str = "/api/signals/node-types";
pub const CATALOG: &str = "/api/signals/catalog";
pub const META: &str = "/api/signals/meta";
pub const SERVERS: &str = "/api/mcp-servers";
const STALE: &[&str] = &["/api/signals"];

fn copied() -> Option<Value> {
    load_json::<Value>(COPIED).filter(|v| v["type"].is_string() && v["id"].is_string())
}

/// The rows of a list route, which are either the answer or under its one name.
pub fn rows(v: &Value) -> &[Value] {
    v.as_array().or_else(|| v.as_object()?.values().find_map(Value::as_array)).map_or(&[], Vec::as_slice)
}

impl Builder {
    pub fn new(id: String, query: &[(String, String)], cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |this, _, cx| this.read_server(cx)).detach();
        let asked = |key: &str| query.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone()).filter(|v| !v.is_empty());
        let empty = Snapshot { def: Rc::new(json!({})), settings: Rc::new(json!({})) };
        // A run that is watched moves on by itself.
        let again = cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(5)).await;
                let Ok(watched) = this.read_with(cx, |this: &Self, _| this.inspected.clone()) else { return };
                if let Some(run) = watched {
                    cx.update(|cx| store(cx).update(cx, |s, cx| s.invalidate(&[&format!("/api/signals/runs/{run}")], cx)));
                }
            }
        });
        let mut this = Self {
            id,
            detail: None,
            types: Types::new(Vec::new()),
            made_from: [None, None, None],
            history: History::new(empty.clone()),
            saved: empty.clone(),
            stored: empty,
            elsewhere: None,
            dirty: false,
            issues: Default::default(),
            selected: None,
            also: BTreeSet::new(),
            section: None,
            state_key: None,
            show_map: !crate::ui::narrow(),
            inspected: asked("run"),
            review: Review::new(),
            mode: Mode::Scenarios,
            scenario: None,
            noting: false,
            stepwise_before_walk: None,
            event: None,
            ask: asked("ask"),
            copied: copied(),
            saving: false,
            publishing: false,
            gone: false,
            tidied: false,
            middle: Default::default(),
            derived: None,
            activity: None,
            traces: Default::default(),
            jobs: Default::default(),
            known: Default::default(),
            _again: again,
        };
        this.read_server(cx);
        this
    }

    pub fn path(&self) -> String {
        format!("/api/signals/{}", encode(&self.id))
    }
    pub fn ready(&self) -> bool {
        self.detail.is_some() && !self.types.is_empty()
    }
    pub fn def(&self) -> &Rc<Value> {
        &self.history.present.def
    }
    pub fn settings(&self) -> &Rc<Value> {
        &self.history.present.settings
    }
    pub fn signal(&self) -> &Value {
        self.detail.as_ref().map_or(&Value::Null, |d| &d["signal"])
    }
    pub fn versions(&self) -> &[Value] {
        self.detail.as_ref().map_or(&[], |d| list(d, "versions"))
    }
    pub fn published(&self) -> bool {
        self.signal()["activeVersionId"].is_string()
    }
    /// The functions an expression can call.
    pub fn functions(&self) -> Vec<Value> {
        self.made_from[0].as_ref().map(|v| list(v, "functions").to_vec()).unwrap_or_default()
    }

    // ---- what the server has ----

    fn read_server(&mut self, cx: &mut Context<Self>) {
        let from = [fetch(NODE_TYPES, cx), fetch(SERVERS, cx), fetch(CATALOG, cx)];
        let same = |a: &Option<Rc<Value>>, b: &Option<Rc<Value>>| match (a, b) {
            (Some(a), Some(b)) => Rc::ptr_eq(a, b),
            (None, None) => true,
            _ => false,
        };
        let mut changed = false;
        if from[0].is_some() && !from.iter().zip(&self.made_from).all(|(a, b)| same(a, b)) {
            let of = |n: usize| from[n].as_ref().map_or(&[][..], |v| rows(v));
            let signals = from[2].as_ref().map_or(&[][..], |v| list(v, "signals"));
            self.types = meta::named_types(from[0].as_ref().map_or(&[], |v| list(v, "nodeTypes")), of(1), signals);
            self.made_from = from;
            changed = true;
        }
        if let Some(detail) = fetch(&self.path(), cx).filter(|d| !self.detail.as_ref().is_some_and(|old| Rc::ptr_eq(old, d))) {
            self.take_in(detail);
            changed = true;
        }
        self.arrange_once(cx);
        self.follow_run(cx);
        // What is not here yet may just have failed, and the page says so.
        if changed || !self.ready() {
            cx.notify();
        }
    }

    fn take_in(&mut self, detail: Rc<Value>) {
        let first = self.detail.is_none();
        let signal = &detail["signal"];
        let theirs = Snapshot { def: Rc::new(signal["draft"].clone()), settings: Rc::new(if signal["settings"].is_object() { signal["settings"].clone() } else { json!({}) }) };
        let issues = Rc::new(list(&detail, "issues").to_vec());
        self.detail = Some(detail);
        if first {
            self.history = History::new(theirs.clone());
            (self.saved, self.stored, self.issues) = (theirs.clone(), theirs, issues);
            return;
        }
        if theirs == self.stored {
            if !self.dirty {
                self.issues = issues;
            }
            return;
        }
        // Changed by someone else, or by the server on its way in.
        self.stored = theirs.clone();
        if self.dirty && theirs != self.history.present {
            self.elsewhere = Some(theirs);
            return;
        }
        self.take_theirs(theirs, issues);
    }

    fn take_theirs(&mut self, theirs: Snapshot, issues: Rc<Vec<Value>>) {
        if theirs != self.history.present {
            self.history.set(theirs, false);
        }
        self.saved = self.history.present.clone();
        (self.dirty, self.elsewhere, self.issues) = (false, None, issues);
        self.forget_the_gone();
    }

    /// Settle a draft that was changed elsewhere: theirs, or this one over it.
    pub fn settle_elsewhere(&mut self, take: bool, cx: &mut Context<Self>) {
        let Some(theirs) = self.elsewhere.take() else { return };
        if take {
            let issues = self.detail.as_ref().map(|d| Rc::new(list(d, "issues").to_vec())).unwrap_or_default();
            self.take_theirs(theirs, issues);
        }
        cx.notify();
    }

    /// Cards placed by an older layout can lie on each other. Those are put in order once, when the
    /// signal is opened, which shows as a change to save.
    fn arrange_once(&mut self, cx: &mut Context<Self>) {
        if self.tidied || !self.ready() {
            return;
        }
        self.tidied = true;
        if meta::crowded(self.def(), &self.types) {
            let def = layout::tidy(self.def(), &self.types, model::down(self.def()));
            self.history.settle(Snapshot { def: Rc::new(def), settings: self.settings().clone() });
            self.dirty = true;
            cx.emit(Cue::Fit { cards: None, pad: 0.15, ms: 0 });
        }
    }

    fn follow_run(&mut self, cx: &mut Context<Self>) {
        let run = self.inspected.clone().and_then(|run| fetch(&format!("/api/signals/runs/{run}"), cx));
        let Some(run) = run else {
            (self.traces, self.jobs) = Default::default();
            self.activity = self.simulated();
            return;
        };
        let events = list(&run, "timeline");
        self.traces = Rc::new(readable::traces(events));
        self.activity = Some(Rc::new(Activity {
            current: run["run"]["currentNode"].as_str().map(str::to_string),
            visited: events.iter().filter_map(|e| e["nodeId"].as_str()).map(str::to_string).collect(),
            taken: events.iter().filter(|e| e["type"] == "node.done").filter_map(|e| Some(model::port_key(e["nodeId"].as_str()?, e["data"]["port"].as_str().unwrap_or("out")))).collect(),
        }));
        let asked = self.inspected.clone().unwrap_or_default();
        let planned = fetch(&format!("/api/signals/runs/{asked}/jobs"), cx);
        let mut pending: Vec<&Value> = planned.iter().flat_map(|v| rows(v)).filter(|j| j["status"] == "pending" && j["nodeId"].is_string()).collect();
        pending.sort_by_key(|j| j["at"].as_i64());
        let mut jobs: HashMap<String, Job> = HashMap::new();
        for j in pending {
            jobs.entry(text(j, "nodeId").into()).or_insert_with(|| Job { action: text(j, "action").into(), at: j["at"].as_i64().unwrap_or(0), source: text(j, "source").into(), count: 0 }).count += 1;
        }
        self.jobs = Rc::new(jobs);
    }

    /// The steps a simulation has been through as far as it was gone over.
    fn simulated(&self) -> Option<Rc<Activity>> {
        self.review.result.as_ref()?;
        let steps = self.review.steps();
        let shown = if self.review.stepwise { &steps[..(self.review.cursor + 1).min(steps.len())] } else { steps };
        let own: Vec<&Value> = shown.iter().filter(|s| own_step(s)).collect();
        let current = self.review.current().filter(|s| own_step(s)).or(own.last().copied()).map(|s| text(s, "nodeId").to_string());
        Some(Rc::new(Activity {
            current,
            visited: own.iter().map(|s| text(s, "nodeId").to_string()).collect(),
            taken: own.iter().filter(|s| s["kind"] == "done").map(|s| model::port_key(text(s, "nodeId"), s["port"].as_str().unwrap_or("out"))).collect(),
        }))
    }

    pub fn activity(&self) -> Option<&Rc<Activity>> {
        self.activity.as_ref()
    }

    pub fn inspect(&mut self, run: Option<String>, cx: &mut Context<Self>) {
        self.inspected = run;
        self.follow_run(cx);
        cx.notify();
    }

    /// Something about the simulation was changed: light the canvas for it and go where it is.
    pub fn reviewed(&mut self, cx: &mut Context<Self>) {
        if self.inspected.is_none() {
            self.activity = self.simulated();
        }
        if let Some(at) = self.review.current().filter(|s| own_step(s)).map(|s| text(s, "nodeId").to_string()) {
            cx.emit(Cue::Look(at));
        }
        cx.notify();
    }

    /// Show a saved scenario in the Simulate panel.
    pub fn open_scenario(&mut self, id: String, cx: &mut Context<Self>) {
        self.set_mode(Mode::Scenarios, cx);
        self.scenario = Some(id);
        cx.emit(Cue::Open(Panel::Simulate));
        cx.notify();
    }
    /// Put a simulation that was kept back where it is gone over.
    pub fn open_simulation(&mut self, run: &str, cx: &mut Context<Self>) {
        let call = self.call("GET", &format!("/simulation-runs/{}", encode(run)), None, cx);
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| match result {
                Ok(mut v) => {
                    this.set_mode(Mode::Scenarios, cx);
                    this.inspected = None;
                    this.review.load(v["run"]["result"].take());
                    this.reviewed(cx);
                    cx.emit(Cue::Open(Panel::Simulate));
                }
                Err(e) => this.say(Tone::Error, "Couldn't open the simulation", &e.to_string(), cx),
            });
        })
        .detach();
    }

    pub fn clear_trace(&mut self, cx: &mut Context<Self>) {
        self.review.clear();
        self.inspect(None, cx);
    }

    /// A walk confirms its own steps as it goes; leaving it puts back what was chosen before.
    pub fn set_mode(&mut self, mode: Mode, cx: &mut Context<Self>) {
        if mode == self.mode {
            return;
        }
        self.review.clear();
        if mode == Mode::Walk {
            self.stepwise_before_walk = Some(self.review.stepwise);
        } else if let Some(before) = self.stepwise_before_walk.take() {
            self.review.stepwise = before;
        }
        self.mode = mode;
        self.reviewed(cx);
    }

    // ---- what is read off the draft ----

    fn derive(&mut self) -> &Derived {
        let fresh = self.derived.as_ref().is_some_and(|d| Rc::ptr_eq(&d.from, self.def()) && d.types.same(&self.types));
        if !fresh {
            let def = self.def().clone();
            self.derived = Some(Derived {
                sections: Rc::new(structure::sections(&def)),
                usage: Rc::new(structure::state_usage(&def, &self.types)),
                effects: meta::effects(&def, &self.types),
                types: self.types.clone(),
                from: def,
            });
        }
        self.derived.as_ref().expect("just made")
    }
    pub fn sections(&mut self) -> Rc<Vec<Section>> {
        self.derive().sections.clone()
    }
    pub fn usage(&mut self) -> Rc<Usage> {
        self.derive().usage.clone()
    }
    pub fn effects(&mut self) -> Effects {
        self.derive().effects
    }

    /// The section in focus, while there is one of that name.
    pub fn focused_section(&mut self) -> Option<String> {
        let sections = self.sections();
        self.section.clone().filter(|id| sections.iter().any(|s| s.id == *id))
    }
    pub fn active_key(&mut self) -> Option<String> {
        let usage = self.usage();
        self.state_key.clone().filter(|key| usage.keys.iter().any(|k| k.key == *key))
    }
    /// The cards that stay lit while the rest step back.
    pub fn spotlight(&mut self) -> Option<HashSet<String>> {
        if let Some(key) = self.active_key() {
            let usage = self.usage();
            let key = usage.keys.iter().find(|k| k.key == key)?;
            return Some(key.writes.iter().chain(&key.reads).filter_map(|u| u.card.clone()).collect());
        }
        let section = self.focused_section()?;
        Some(structure::section_cards(self.def(), &section))
    }
    /// The worst that is wrong with each card.
    pub fn trouble(&self) -> HashMap<String, bool> {
        let mut out: HashMap<String, bool> = HashMap::new();
        for i in self.issues.iter() {
            let card = i["nodeId"].as_str().map(str::to_string).or_else(|| i["triggerId"].as_str().map(trigger_card));
            if let Some(card) = card {
                *out.entry(card).or_default() |= i["level"] == "error";
            }
        }
        out
    }
    pub fn step(&self) -> Option<&Value> {
        node(self.def(), self.selected.as_deref()?)
    }
    pub fn trigger(&self) -> Option<&Value> {
        let id = trigger_of(self.selected.as_deref()?)?;
        list(self.def(), "triggers").iter().find(|t| t["id"] == id)
    }

    /// What an expression in a place can read, worked out once for each draft.
    pub fn env(&mut self, place: String, make: impl FnOnce(&Base) -> Env, cx: &App) -> Rc<Env> {
        let meta = fetch(META, cx).unwrap_or_default();
        let old = &self.known.0;
        let same = Rc::ptr_eq(&old.def, self.def())
            && Rc::ptr_eq(&old.settings, self.settings())
            && Rc::ptr_eq(&old.meta, &meta)
            && match (&old.simulation, &self.review.result) {
                (Some(a), Some(b)) => Rc::ptr_eq(a, b),
                (None, None) => true,
                _ => false,
            };
        // Nothing the server says is a new nothing each time, which only costs working it out again.
        if !same {
            self.known = (Base { def: self.def().clone(), settings: self.settings().clone(), meta, simulation: self.review.result.clone() }, HashMap::new());
        }
        let (base, known) = &mut self.known;
        known.entry(place).or_insert_with(|| Rc::new(make(base))).clone()
    }

    // ---- editing ----

    pub fn set(&mut self, next: Snapshot, transient: bool, cx: &mut Context<Self>) {
        self.history.set(next, transient);
        self.changed(cx);
    }
    pub fn edit(&mut self, def: Value, cx: &mut Context<Self>) {
        self.set(Snapshot { def: Rc::new(def), settings: self.settings().clone() }, false, cx);
    }
    pub fn set_settings(&mut self, settings: Value, cx: &mut Context<Self>) {
        self.set(Snapshot { def: self.def().clone(), settings: Rc::new(settings) }, false, cx);
    }
    fn changed(&mut self, cx: &mut Context<Self>) {
        self.dirty = self.history.present != self.saved;
        self.forget_the_gone();
        cx.notify();
    }
    /// A card that is not there any more is not picked either.
    fn forget_the_gone(&mut self) {
        let there = meta::cards(self.def());
        self.also.retain(|c| there.contains(c));
        if self.selected.as_ref().is_some_and(|s| !there.contains(s)) {
            self.selected = self.also.pop_first();
        }
    }
    pub fn undo(&mut self, cx: &mut Context<Self>) {
        if self.history.undo() {
            self.changed(cx);
        }
    }
    pub fn redo(&mut self, cx: &mut Context<Self>) {
        if self.history.redo() {
            self.changed(cx);
        }
    }

    pub fn select(&mut self, card: Option<String>, cx: &mut Context<Self>) {
        self.also.clear();
        cx.emit(if card.is_some() { Cue::Open(Panel::Node) } else { Cue::Shut(Panel::Node) });
        self.selected = card;
        cx.notify();
    }
    pub fn is_picked(&self, card: &str) -> bool {
        self.selected.as_deref() == Some(card) || self.also.contains(card)
    }
    pub fn picked(&self) -> Vec<String> {
        self.selected.iter().chain(&self.also).cloned().collect()
    }
    /// Put a card in the selection, or take it out.
    pub fn toggle(&mut self, card: &str, cx: &mut Context<Self>) {
        if self.selected.as_deref() == Some(card) {
            self.selected = self.also.pop_first();
        } else if !self.also.remove(card) {
            match self.selected {
                None => self.selected = Some(card.into()),
                Some(_) => {
                    self.also.insert(card.into());
                }
            }
        }
        // Several at once have no settings to show.
        cx.emit(if self.selected.is_some() && self.also.is_empty() { Cue::Open(Panel::Node) } else { Cue::Shut(Panel::Node) });
        cx.notify();
    }
    pub fn pick_all(&mut self, cards: Vec<String>, cx: &mut Context<Self>) {
        let mut cards = cards.into_iter();
        self.selected = cards.next();
        self.also = cards.collect();
        cx.emit(if self.selected.is_some() && self.also.is_empty() { Cue::Open(Panel::Node) } else { Cue::Shut(Panel::Node) });
        cx.notify();
    }

    /// Show the handler or interrupt of a card, where those are edited.
    pub fn open_event(&mut self, id: String, cx: &mut Context<Self>) {
        self.event = Some(id);
        cx.emit(Cue::Open(Panel::Events));
        cx.notify();
    }

    fn free_spot(&self) -> Pt {
        let (x, y) = self.middle.get();
        (x - NODE_W / 2., y - 26.)
    }
    fn placed((x, y): Pt) -> Value {
        model::at(x.round(), y.round())
    }

    pub fn add_step(&mut self, kind: &str, at: Option<Pt>, from: Option<(String, String)>, cx: &mut Context<Self>) {
        let mut def = (**self.def()).clone();
        let id = model::new_node_id(&def, kind);
        model::edit_list(&mut def, "nodes", |all| all.push(json!({"id": id, "type": kind, "config": {}, "position": Self::placed(at.unwrap_or_else(|| self.free_spot()))})));
        if let Some((card, port)) = from {
            def = model::connect(&def, &card, &port, &id);
        }
        self.edit(def, cx);
        self.select(Some(id), cx);
    }
    pub fn add_trigger(&mut self, kind: &str, at: Option<Pt>, cx: &mut Context<Self>) {
        let mut def = (**self.def()).clone();
        let id = model::new_trigger_id(&def, kind);
        let mut t = model::blank_trigger(&id, kind);
        put(&mut t, "position", at.map(Self::placed));
        model::edit_list(&mut def, "triggers", |all| all.push(t));
        self.edit(def, cx);
        self.select(Some(trigger_card(&id)), cx);
    }
    /// A trigger that was given another name stays picked under it.
    pub fn update_trigger(&mut self, id: &str, next: Value, cx: &mut Context<Self>) {
        let mut def = (**self.def()).clone();
        let new = text(&next, "id").to_string();
        model::replace(&mut def, "triggers", id, next);
        if new != id && self.selected.as_deref() == Some(&trigger_card(id)) {
            self.selected = Some(trigger_card(&new));
        }
        self.edit(def, cx);
    }
    pub fn remove(&mut self, cards: Vec<String>, cx: &mut Context<Self>) {
        // What an event does is changed where events are.
        let cards: HashSet<String> = cards.into_iter().filter(|c| model::interrupt_of(c).is_none() && model::handler_of(c).is_none()).collect();
        if !cards.is_empty() {
            let def = model::remove_cards(self.def(), &cards);
            self.edit(def, cx);
            self.select(None, cx);
        }
    }
    pub fn remove_link(&mut self, id: &str, cx: &mut Context<Self>) {
        let mut def = (**self.def()).clone();
        model::edit_list(&mut def, "edges", |all| all.retain(|e| e["id"] != id));
        // A trigger without its link starts where it would by itself.
        let ties = meta::trigger_ties(self.def());
        if let Some(t) = ties.iter().find(|t| t.id == id && t.explicit).and_then(|t| trigger_of(&t.source)) {
            model::edit_list(&mut def, "triggers", |all| all.iter_mut().filter(|x| x["id"] == t).for_each(|x| *x = model::with_entry(x.take(), None)));
        }
        self.edit(def, cx);
    }
    pub fn describe_link(&mut self, id: &str, words: &str, cx: &mut Context<Self>) {
        let mut def = (**self.def()).clone();
        model::edit_list(&mut def, "edges", |all| all.iter_mut().filter(|e| e["id"] == id).for_each(|e| put(e, "label", model::filled(words.trim()))));
        if def != **self.def() {
            self.edit(def, cx);
        }
    }
    pub fn connect(&mut self, card: &str, port: &str, to: &str, cx: &mut Context<Self>) {
        let def = model::connect(self.def(), card, port, to);
        if def != **self.def() {
            self.edit(def, cx);
        }
    }

    pub fn duplicate(&mut self, cards: &[String], cx: &mut Context<Self>) {
        let mut def = (**self.def()).clone();
        let places: HashMap<String, Pt> = meta::trigger_places(&def).into_iter().collect();
        let mut made = Vec::new();
        for card in cards {
            if let Some(t) = trigger_of(card).and_then(|id| list(self.def(), "triggers").iter().find(|t| t["id"] == id)) {
                let id = model::new_trigger_id(&def, text(t, "type"));
                let (x, y) = places.get(text(t, "id")).copied().unwrap_or_default();
                let mut copy = t.clone();
                (copy["id"], copy["position"]) = (json!(id), Self::placed((x + 32., y + meta::TRIGGER_H + 16.)));
                model::edit_list(&mut def, "triggers", |all| all.push(copy));
                made.push(trigger_card(&id));
            } else if let Some(n) = node(self.def(), card) {
                let id = model::new_node_id(&def, text(n, "type"));
                let (x, y) = model::spot(n).unwrap_or_default();
                let mut copy = n.clone();
                (copy["id"], copy["position"]) = (json!(id), Self::placed((x + 32., y + 32.)));
                if let Some(name) = n["name"].as_str().filter(|n| !n.is_empty()) {
                    copy["name"] = json!(format!("{name} copy"));
                }
                model::edit_list(&mut def, "nodes", |all| all.push(copy));
                made.push(id);
            }
        }
        if !made.is_empty() {
            self.edit(def, cx);
            self.pick_all(made, cx);
        }
    }

    /// Copy steps, with the links among them. They are kept on this device and not on the system's
    /// clipboard, so they can be pasted into another signal without being asked for leave.
    pub fn copy(&mut self, cards: &[String], cx: &mut Context<Self>) {
        let steps: Vec<&Value> = cards.iter().filter_map(|c| node(self.def(), c)).collect();
        let Some(first) = steps.first() else { return };
        let mut kept = (*first).clone();
        let words = if steps.len() == 1 {
            format!("Copied \"{}\"", first["name"].as_str().unwrap_or(text(first, "id")))
        } else {
            let inside = |id: &str| cards.iter().any(|c| c == id);
            // The first is written as a step by itself, so the web builder can paste it too.
            kept["$with"] = json!({"nodes": steps[1..], "edges": list(self.def(), "edges").iter().filter(|e| inside(text(e, "source")) && inside(text(e, "target"))).collect::<Vec<_>>()});
            format!("Copied {} steps", steps.len())
        };
        save_json(COPIED, &kept);
        self.copied = Some(kept);
        self.say(Tone::Success, &words, "", cx);
        cx.notify();
    }
    pub fn paste(&mut self, at: Option<Pt>, cx: &mut Context<Self>) {
        // It may have been copied in another tab since.
        let Some(mut first) = copied().or_else(|| self.copied.clone()) else { return };
        let with = first.as_object_mut().and_then(|o| o.shift_remove("$with")).unwrap_or_default();
        let mut def = (**self.def()).clone();
        let (x, y) = model::spot(&first).unwrap_or_default();
        let (dx, dy) = at.map_or((32., 32.), |(tx, ty)| (tx - x, ty - y));
        let mut names: HashMap<String, String> = HashMap::new();
        for step in std::iter::once(&first).chain(list(&with, "nodes")) {
            let id = model::new_node_id(&def, text(step, "type"));
            let (x, y) = model::spot(step).unwrap_or_default();
            let mut copy = step.clone();
            (copy["id"], copy["position"]) = (json!(id), Self::placed((x + dx, y + dy)));
            names.insert(text(step, "id").into(), id);
            model::edit_list(&mut def, "nodes", |all| all.push(copy));
        }
        for e in list(&with, "edges") {
            if let (Some(a), Some(b)) = (names.get(text(e, "source")), names.get(text(e, "target"))) {
                def = model::connect(&def, a, model::port_of(e), b);
            }
        }
        self.edit(def, cx);
        let mut made: Vec<String> = names.into_values().collect();
        made.sort();
        self.pick_all(made, cx);
    }

    pub fn tidy(&mut self, down: bool, cx: &mut Context<Self>) {
        let def = layout::tidy(self.def(), &self.types, down);
        self.edit(def, cx);
        cx.emit(Cue::Fit { cards: None, pad: 0.15, ms: 300 });
    }

    // ---- focus ----

    pub fn focus_section(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        if let Some(id) = &id {
            self.show_cards(nodes(self.def()).iter().filter(|n| n["section"] == **id).map(|n| text(n, "id").to_string()).collect(), cx);
        }
        (self.section, self.state_key) = (id, None);
        cx.notify();
    }
    pub fn focus_key(&mut self, key: Option<String>, cx: &mut Context<Self>) {
        (self.section, self.state_key) = (None, key);
        cx.notify();
    }
    pub fn show_cards(&mut self, cards: Vec<String>, cx: &mut Context<Self>) {
        if !cards.is_empty() {
            cx.emit(Cue::Fit { cards: Some(cards), pad: 0.3, ms: 300 });
        }
    }

    // ---- what goes to the server ----

    pub fn say(&self, tone: Tone, title: &str, detail: &str, cx: &mut Context<Self>) {
        store(cx).update(cx, |s, cx| s.toast(tone, title, detail, cx));
    }
    pub fn call(&self, method: &str, rest: &str, body: Option<Value>, cx: &mut Context<Self>) -> Task<Result<Value, net::ApiError>> {
        let path = format!("{}{rest}", self.path());
        store(cx).update(cx, |s, cx| s.call(method, &path, body, cx))
    }
    pub fn stale(cx: &mut App) {
        store(cx).update(cx, |s, cx| s.invalidate(STALE, cx));
    }

    /// Save the draft. Gives whether it went.
    pub fn save(&mut self, cx: &mut Context<Self>) -> Task<bool> {
        if self.saving {
            return Task::ready(false);
        }
        self.saving = true;
        cx.notify();
        let sent = self.history.present.clone();
        let call = self.call("PATCH", "", Some(json!({"draft": *sent.def, "settings": *sent.settings})), cx);
        cx.spawn(async move |this, cx| {
            let result = call.await;
            this.update(cx, |this, cx| {
                this.saving = false;
                cx.notify();
                match result {
                    Ok(answer) => {
                        let signal = &answer["signal"];
                        this.issues = Rc::new(list(&answer, "issues").to_vec());
                        this.saved = sent.clone();
                        this.elsewhere = None;
                        if signal["draft"].is_object() {
                            this.stored = Snapshot { def: Rc::new(signal["draft"].clone()), settings: Rc::new(signal["settings"].clone()) };
                            // The server may write it another way. That is not an edit.
                            if this.history.present == sent {
                                this.history.settle(this.stored.clone());
                                this.saved = this.stored.clone();
                            }
                        }
                        this.dirty = this.history.present != this.saved;
                        this.say(Tone::Success, "Draft saved", "", cx);
                        Self::stale(cx);
                        true
                    }
                    Err(error) => {
                        this.say(Tone::Error, "Couldn't save the draft", &error.to_string(), cx);
                        false
                    }
                }
            })
            .unwrap_or(false)
        })
    }

    pub fn publish(&mut self, note: String, migrate: bool, cx: &mut Context<Self>) -> Task<bool> {
        self.publishing = true;
        cx.notify();
        let saved = if self.dirty { self.save(cx) } else { Task::ready(true) };
        cx.spawn(async move |this, cx| {
            let ok = saved.await;
            let result = match this.update(cx, |this, cx| ok.then(|| this.call("POST", "/publish", Some(json!({"note": note, "migrate": migrate})), cx))) {
                Ok(Some(call)) => Some(call.await),
                _ => None,
            };
            this.update(cx, |this, cx| {
                this.publishing = false;
                cx.notify();
                let Some(result) = result else { return false };
                Self::stale(cx);
                match result {
                    Ok(answer) => {
                        this.say(Tone::Success, &format!("Published version {}", answer["version"]["version"]), "", cx);
                        for w in list(&answer, "warnings") {
                            this.say(Tone::Info, text(w, "message"), "", cx);
                        }
                        true
                    }
                    Err(error) => {
                        this.say(Tone::Error, "Couldn't publish it", &error.to_string(), cx);
                        false
                    }
                }
            })
            .unwrap_or(false)
        })
    }

    pub fn set_status(&mut self, status: &str, cx: &mut Context<Self>) {
        let path = format!("{}/status", self.path());
        store(cx).update(cx, |s, cx| s.write("POST", &path, Some(json!({"status": status})), STALE, "Couldn't change its state", cx));
    }

    /// Fire a schedule or a poll now. It is the published one that runs.
    pub fn run_trigger(&mut self, id: &str, cx: &mut Context<Self>) {
        let call = self.call("POST", &format!("/triggers/{}/run", encode(id)), Some(json!({})), cx);
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| match result {
                Ok(r) => {
                    let n = r["started"].as_u64().unwrap_or(0) as usize;
                    let words = if n > 0 { format!("Started {}", crate::ui::plural(n, "run")) } else { format!("Nothing started (signalled {})", r["signalled"].as_u64().unwrap_or(0)) };
                    this.say(Tone::Success, &words, "", cx);
                    Self::stale(cx);
                }
                Err(error) => this.say(Tone::Error, "Couldn't run it", &error.to_string(), cx),
            });
        })
        .detach();
    }

    pub fn restore(&mut self, version: &Value, cx: &mut Context<Self>) {
        let number = version["version"].clone();
        let call = self.call("POST", &format!("/versions/{}/restore", encode(text(version, "id"))), Some(json!({})), cx);
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| match result {
                Ok(_) => {
                    // It was asked for, so it is not a change under anyone's hands.
                    this.dirty = false;
                    this.say(Tone::Success, &format!("Draft restored from v{number}"), "", cx);
                    Self::stale(cx);
                }
                Err(error) => this.say(Tone::Error, "Couldn't restore it", &error.to_string(), cx),
            });
        })
        .detach();
    }

    /// Put the assistant's edits on the draft as it is now, as one thing to undo. Gives what was
    /// changed and the cards it touched.
    pub fn apply(&mut self, ops: Value, cx: &mut Context<Self>) -> Task<Result<Value, String>> {
        let body = json!({"definition": **self.def(), "settings": **self.settings(), "ops": ops});
        let call = store(cx).update(cx, |s, cx| s.call("POST", "/api/signals/edits/apply", Some(body), cx));
        cx.spawn(async move |this, cx| {
            let mut answer = call.await.map_err(|e| e.to_string())?;
            this.update(cx, |this, cx| {
                let mut def = answer["definition"].take();
                if nodes(&def).iter().any(|n| model::spot(n).is_none()) {
                    def = layout::tidy(&def, &this.types, model::down(&def));
                }
                this.issues = Rc::new(list(&answer, "issues").to_vec());
                this.set(Snapshot { def: Rc::new(def), settings: Rc::new(answer["settings"].take()) }, false, cx);
            })
            .map_err(|e| e.to_string())?;
            Ok(answer)
        })
    }
}

/// Whether a simulated step is one of this signal's own, and not of one it runs.
pub fn own_step(step: &Value) -> bool {
    step["signal"].as_str().or(step["workflow"].as_str()).is_none_or(|s| s == "simulated")
}
