//! A workflow run, as the thread and the run's own page on the server tell it: its phases, the steps of
//! each, how every one of them stands, and what the whole of it is on now. A port of the reading half of
//! client/src/components/workflow-run.tsx, of client/src/lib/transcript-rows.ts and of
//! client/src/components/workflow/step-status.ts, held to what those answer by tests/workflows
//! (scripts/workflow-snapshot.mjs). Nothing here draws: `card` is the run on the page and on the composer,
//! `stages` its steps, phase by phase, `gates` what only its own page knows.

mod card;
mod gates;
mod native;
mod stages;

pub use card::Lens;
pub use native::placed;

use crate::{
    composer::activity::agent,
    fold::{Item, Kind, Role, Subagent, Thread, Tool, text},
    i,
    platform::now_ms,
    theme::Colors,
    tools,
    transcript::{Row, RowKey},
    ui::{self, Glyph},
};
use gpui_kit::Hsla;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    hash::{DefaultHasher, Hash, Hasher},
    rc::Rc,
};

/// Which items are drawn under which, by their places among the thread's.
pub type Kids = HashMap<String, Vec<usize>>;

/// How many runs the composer carries at once.
const DOCKS: usize = 3;

/// How a step stands. The last four only the run's own page knows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Standing {
    Pending,
    Running,
    Completed,
    Failed,
    Cancelled,
    Disconnected,
    /// It failed, and is about to be tried again.
    Retrying,
    /// A person has to say yes.
    Approval,
    Sleeping,
    /// Something outside has to happen.
    Signal,
}

/// The colour of work that goes on: the theme's own, or blue where that is only a grey, which among cards that
/// are done looks like nothing goes on at all.
fn at_work(c: &Colors) -> Hsla {
    if c.tint.s > 0.15 { c.tint } else { c.kind_search }
}

/// What holds a run up, the most pressing first.
const URGENT: [Standing; 4] = [Standing::Approval, Standing::Retrying, Standing::Signal, Standing::Sleeping];

impl Standing {
    /// As a row of the thread writes it, or the run's page.
    pub fn of(word: &str) -> Self {
        match word {
            "running" => Self::Running,
            "completed" => Self::Completed,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            "disconnected" => Self::Disconnected,
            "retrying" => Self::Retrying,
            "awaiting_approval" => Self::Approval,
            "sleeping" => Self::Sleeping,
            "waiting_signal" => Self::Signal,
            _ => Self::Pending,
        }
    }

    /// Something other than its own work holds it up.
    pub fn held(self) -> bool {
        URGENT.contains(&self)
    }

    /// It is at it now, or will be in a moment.
    pub fn works(self) -> bool {
        matches!(self, Self::Running | Self::Retrying)
    }

    pub fn word(self) -> &'static str {
        match self {
            Self::Pending => "Waiting",
            Self::Running => "Running",
            Self::Completed => "Done",
            Self::Failed => "Failed",
            Self::Cancelled => "Cancelled",
            Self::Disconnected => "Disconnected",
            Self::Retrying => "Retrying",
            Self::Approval => "Awaiting approval",
            Self::Sleeping => "Sleeping",
            Self::Signal => "Waiting for signal",
        }
    }

    pub fn glyph(self) -> Glyph {
        match self {
            Self::Pending => i!("circle-dashed"),
            Self::Running => i!("loader-circle"),
            Self::Completed => i!("check"),
            Self::Failed => i!("x"),
            Self::Cancelled | Self::Disconnected => i!("circle-slash"),
            Self::Retrying => i!("rotate-cw"),
            Self::Approval => i!("shield-question-mark"),
            Self::Sleeping => i!("moon"),
            Self::Signal => i!("bell-ring"),
        }
    }

    /// Its colour as a mark or a word.
    pub fn ink(self, c: &Colors) -> Hsla {
        match self {
            Self::Completed => c.success,
            Self::Running | Self::Sleeping | Self::Signal => at_work(c),
            Self::Failed => c.destructive,
            Self::Retrying | Self::Approval => c.warning,
            Self::Pending | Self::Cancelled | Self::Disconnected => c.muted_fg,
        }
    }

    /// Its colour as a piece of the run's shape, or a bar on its clock.
    pub fn fill(self, c: &Colors) -> Hsla {
        match self {
            Self::Pending => c.muted_fg.opacity(0.18),
            Self::Cancelled | Self::Disconnected | Self::Sleeping | Self::Signal => self.ink(c).opacity(0.4),
            _ => self.ink(c),
        }
    }
}

/// What the colours of a run say.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mood {
    Quiet,
    Live,
    /// It rests until something happens.
    Wait,
    Warn,
    Good,
    Bad,
}

impl Mood {
    pub fn ink(self, c: &Colors) -> Hsla {
        match self {
            Self::Quiet => c.muted_fg,
            Self::Live | Self::Wait => at_work(c),
            Self::Warn => c.warning,
            Self::Good => c.success,
            Self::Bad => c.destructive,
        }
    }
}

/// What a runtime tells of an agent it keeps to itself.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Told {
    pub brief: Option<String>,
    pub report: Option<String>,
}

/// One step of a run: started, or so far only in the plan.
#[derive(Clone, Debug, PartialEq)]
pub struct Step {
    /// What it is called wherever the run draws it: its row's id, or its place in the plan.
    pub key: String,
    /// Where its row is among the thread's items. An agent that a runtime keeps to itself has none.
    pub at: Option<usize>,
    pub started: bool,
    /// What the plan and the run's page know it by. `name` is what it reads as.
    pub slug: String,
    pub name: String,
    session: String,
    pub standing: Standing,
    pub began: Option<i64>,
    /// When it was last heard of.
    pub ended: Option<i64>,
    pub tokens: i64,
    /// What it is on this moment.
    pub now: Option<String>,
    /// What it came back with, on one line.
    pub result: Option<String>,
    pub told: Option<Told>,
}

impl Step {
    /// One that nobody has started yet.
    fn planned(phase: usize, n: usize, slug: &str, name: String) -> Self {
        Self {
            key: format!("plan:{phase}:{n}"),
            at: None,
            started: false,
            slug: slug.into(),
            name,
            session: String::new(),
            standing: Standing::Pending,
            began: None,
            ended: None,
            tokens: 0,
            now: None,
            result: None,
            told: None,
        }
    }

    /// From when to when it was at it. One that still is, is until now.
    pub fn span(&self) -> Option<(i64, i64)> {
        let began = self.began?;
        let end = if self.standing.works() { now_ms() } else { self.ended.unwrap_or(began) };
        Some((began, end.max(began)))
    }

    pub fn took(&self) -> Option<i64> {
        self.span().map(|(from, to)| to - from).filter(|ms| *ms > 0)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Phase {
    /// None for a run that was written without phases.
    pub name: Option<String>,
    pub steps: Vec<Step>,
}

impl Phase {
    pub fn label(&self, n: usize) -> String {
        self.name.as_deref().map_or_else(|| format!("Phase {}", n + 1), readable)
    }
}

/// A run and all that is known of it.
#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub id: String,
    pub name: String,
    /// The thread whose run it is, which is where its own page is. One that a runtime does by itself has none.
    thread: Option<String>,
    pub phases: Vec<Phase>,
    pub going: bool,
    pub paused: bool,
    /// How many steps there are to be, as far as the script says, and how many have been started.
    planned: usize,
    started: usize,
    /// How it ended, where the thread says that of all of it.
    over: Option<Standing>,
    /// What its own page says.
    page: Option<Rc<Value>>,
}

fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map(Vec::as_slice).unwrap_or_default()
}

fn stands(entry: &Value) -> Standing {
    Standing::of(entry["status"].as_str().unwrap_or_default())
}

impl Run {
    pub fn steps(&self) -> impl Iterator<Item = &Step> {
        self.phases.iter().flat_map(|p| &p.steps)
    }

    fn count(&self, standing: Standing) -> usize {
        self.steps().filter(|s| s.standing == standing).count()
    }

    pub fn done(&self) -> usize {
        self.count(Standing::Completed)
    }

    pub fn total(&self) -> usize {
        self.steps().count().max(self.planned)
    }

    pub fn tokens(&self) -> i64 {
        self.steps().map(|s| s.tokens).sum()
    }

    /// How long it has gone on, or went on.
    pub fn took(&self) -> Option<i64> {
        let began = self.steps().filter_map(|s| s.began).min()?;
        let end = if self.going { now_ms() } else { self.steps().filter_map(|s| s.ended).max()? };
        Some(end - began).filter(|ms| *ms >= 2_000)
    }

    /// Where the server says more of it, and is told what to do with it.
    pub fn path(&self) -> Option<String> {
        let thread = self.thread.as_deref()?;
        Some(format!("/api/sessions/{}/workflows/{}", crate::net::encode(thread), crate::net::encode(&self.id)))
    }

    /// The server can hold it, let it go on and stop it.
    pub fn held(&self) -> bool {
        self.thread.is_some() && (self.going || self.paused)
    }

    pub fn page(&self) -> Option<&Value> {
        self.page.as_deref()
    }

    fn status(&self) -> &str {
        self.page().and_then(|p| p["status"].as_str()).unwrap_or_default()
    }

    /// With what its own page says: what a thread cannot carry, and what this one has wrong. A step can
    /// still read as running because its end was said while this device was away, and as let go because the
    /// turn that started it was over.
    pub fn with(mut self, page: Option<Rc<Value>>) -> Self {
        let Some(page) = page.filter(|p| p["status"].is_string()) else { return self };
        let live = matches!(page["status"].as_str(), Some("running" | "paused"));
        for step in self.phases.iter_mut().flat_map(|p| &mut p.steps) {
            let Some(said) = said_of(list(&page, "steps"), &step.session, &step.slug).map(stands) else { continue };
            step.standing = match said {
                _ if said.held() => if live { said } else { step.standing },
                Standing::Completed | Standing::Failed | Standing::Cancelled if step.started => said,
                Standing::Running if step.started && live => said,
                _ => step.standing,
            };
        }
        // Nothing goes on in a run that is over, whatever nobody has said the end of.
        for step in self.phases.iter_mut().flat_map(|p| &mut p.steps).filter(|s| !live && s.standing.works()) {
            step.standing = Standing::Disconnected;
        }
        self.going = live;
        self.paused = live && (self.paused || page["status"] == "paused");
        self.page = Some(page);
        self
    }

    /// What holds it up, for as long as it goes on.
    pub fn headline(&self) -> Option<Standing> {
        let page = self.page().filter(|_| self.going)?;
        URGENT.into_iter().find(|held| list(page, "steps").iter().any(|s| stands(s) == *held))
    }

    /// The first of its steps that is at work, and the phase that one is in.
    fn on(&self) -> Option<(usize, &Step)> {
        self.phases.iter().enumerate().find_map(|(n, p)| Some((n, p.steps.iter().find(|s| s.started && s.standing == Standing::Running)?)))
    }

    fn failed(&self) -> bool {
        !self.going && (self.count(Standing::Failed) > 0 || self.status() == "failed" || self.over == Some(Standing::Failed))
    }

    pub fn mood(&self) -> Mood {
        match self.headline().filter(|_| !self.paused) {
            _ if self.paused => Mood::Quiet,
            Some(Standing::Approval | Standing::Retrying) => Mood::Warn,
            Some(_) => Mood::Wait,
            None if self.going => Mood::Live,
            None if self.failed() => Mood::Bad,
            None => Mood::Quiet,
        }
    }

    /// The one word for all of it.
    pub fn badge(&self) -> (&'static str, Mood) {
        match self.headline().filter(|_| self.on().is_none()) {
            _ if self.paused => ("Paused", Mood::Warn),
            Some(held) => (held.word(), self.mood()),
            None => match self.status() {
                "cancelled" => ("Cancelled", Mood::Quiet),
                "budget_exceeded" => ("Budget hit", Mood::Bad),
                _ if self.going => ("Running", Mood::Live),
                _ if self.over == Some(Standing::Cancelled) => ("Cancelled", Mood::Quiet),
                _ if self.failed() => ("Failed", Mood::Bad),
                _ => ("Done", Mood::Good),
            },
        }
    }

    /// The line beside its name: the step it is on and what that one is doing, what it waits for, or what
    /// went wrong, so that a folded run never hides that.
    pub fn caption(&self) -> Option<String> {
        let join = |parts: [Option<String>; 2], by: &str| Some(parts.into_iter().flatten().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(by)).filter(|t| !t.is_empty());
        let on = self.on();
        let place = on.and_then(|(n, step)| {
            let phase = &self.phases[n];
            join([phase.name.is_some().then(|| phase.label(n)), Some(step.name.clone())], " \u{b7} ")
        });
        if self.paused {
            return place;
        }
        if let Some((_, step)) = on {
            return join([place, step.now.clone()], " \u{2014} ");
        }
        if let Some((held, page)) = self.headline().zip(self.page()) {
            let asked = list(page, "gates").iter().find(|g| g["status"] == "waiting").and_then(|g| text(&g["text"]));
            let named = || list(page, "steps").iter().find(|s| stands(s) == held).and_then(|s| s["name"].as_str()).map(readable);
            let step = || self.steps().find(|s| s.standing == held).map(|s| s.name.clone()).or_else(named);
            return join([Some(held.word().into()), asked.or_else(step)], " \u{2014} ");
        }
        match self.count(Standing::Failed) {
            0 => self.page().filter(|_| !self.going).and_then(|p| text(&p["error"])).map(|e| tools::first_line(&e)),
            1 => self.steps().find(|s| s.standing == Standing::Failed).map(|s| format!("{} failed", s.name)),
            n => Some(format!("{n} steps failed")),
        }
    }

    /// How far it is, how long it took and what it cost.
    pub fn facts(&self) -> Vec<String> {
        let (total, tokens) = (self.total(), self.tokens());
        [
            (total > 0).then(|| format!("{}/{total} steps", self.done())),
            self.took().map(|ms| card::timed(ms, self.going)),
            (tokens > 0).then(|| format!("{} tok", ui::tokens(tokens))),
        ]
        .into_iter()
        .flatten()
        .collect()
    }
}

/// What the run's page says of a step: by the thread that has it, or by its name where that can be nobody
/// else. One that was tried again has another thread by now.
fn said_of<'a>(said: &'a [Value], session: &str, slug: &str) -> Option<&'a Value> {
    if let Some(own) = said.iter().find(|s| !session.is_empty() && s["sessionId"] == session) {
        return Some(own);
    }
    let named: Vec<&Value> = said.iter().filter(|s| !slug.is_empty() && s["name"] == slug).collect();
    let held: Vec<&Value> = named.iter().copied().filter(|s| stands(s).held()).collect();
    match (&named[..], &held[..]) {
        ([only], _) | (_, [only]) => Some(*only),
        _ => None,
    }
}

/// A step's name in words: `audit-render` reads "Audit render". What is no plain slug was written to be read.
pub fn readable(slug: &str) -> String {
    let plain = slug.split(['-', '_']).all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
    if plain { tools::capital(&slug.replace(['-', '_'], " ")) } else { slug.into() }
}

/// What a step came back with, on one line. Data is said by what it holds.
fn summary(report: &str) -> Option<String> {
    let whole = report.trim();
    if whole.is_empty() {
        return None;
    }
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let fenced = whole.strip_prefix("```").and_then(|t| t.strip_suffix("```")).map(|t| if t.get(..4).is_some_and(|w| w.eq_ignore_ascii_case("json")) { &t[4..] } else { t });
    let source = fenced.unwrap_or(whole).trim();
    if !source.starts_with(['{', '[']) {
        return Some(flat(whole));
    }
    Some(match serde_json::from_str::<Value>(source) {
        Ok(Value::Array(all)) => ui::plural(all.len(), "result"),
        Ok(Value::Object(all)) => {
            let said = |keys: &[&str]| keys.iter().filter_map(|k| all.get(*k)?.as_str()).map(str::to_string).collect::<Vec<_>>();
            if let Some(found) = all.get("findings").and_then(Value::as_array) {
                let how = said(&["status", "verdict"]).into_iter().next().filter(|s| !s.is_empty());
                return Some([Some(ui::plural(found.len(), "finding")), how].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} "));
            }
            said(&["summary", "overview", "message"]).iter().find(|s| !s.trim().is_empty()).map_or_else(|| ui::plural(all.len(), "result field"), |s| flat(s))
        }
        _ => flat(whole),
    })
}

/// Which run this is a step of, or which one it is itself.
pub fn run_id(item: &Item) -> Option<&str> {
    match &item.kind {
        Kind::Subagent(s) => {
            let info = s.workflow.as_ref()?;
            info["runId"].as_str().or(s.run_id.as_deref())
        }
        Kind::AsyncTask { task_id, .. } => Some(task_id),
        _ => None,
    }
}

fn under<'a>(kids: &'a Kids, item: &Item) -> &'a [usize] {
    kids.get(&item.id).map(Vec::as_slice).unwrap_or_default()
}

/// Every call made under these, those of a worker's own workers with them, in the order they stand in.
fn calls<'a>(d: &'a Thread, kids: &Kids, own: &[usize], out: &mut Vec<&'a Tool>) {
    for item in own.iter().filter_map(|n| d.items.get(*n)) {
        out.extend(item.tool());
        calls(d, kids, under(kids, item), out);
    }
}

/// Whether anything under these is still going on.
fn busy(d: &Thread, kids: &Kids, own: &[usize]) -> bool {
    own.iter().filter_map(|n| d.items.get(*n)).any(|item| item.tool().is_some_and(Tool::active) || agent(item).is_some_and(|s| s.state == "running") || busy(d, kids, under(kids, item)))
}

/// When anything was last heard from under these.
fn heard(d: &Thread, kids: &Kids, own: &[usize]) -> Option<i64> {
    own.iter().filter_map(|n| d.items.get(*n)).filter_map(|item| item.ended_at.max(item.at).max(heard(d, kids, under(kids, item)))).max()
}

/// The step a row is.
fn step(d: &Thread, kids: &Kids, at: usize, live: bool) -> Option<Step> {
    let item = d.items.get(at)?;
    let s: &Subagent = agent(item)?;
    let info = s.workflow.as_ref()?;
    let own = under(kids, item);
    let mut made: Vec<&Tool> = Vec::new();
    calls(d, kids, own, &mut made);
    let slug = info["step"].as_str().unwrap_or_default().to_string();
    let name = text(&info["title"]).unwrap_or_else(|| if slug.is_empty() { s.name.clone() } else { readable(&slug) });
    let standing = if live && busy(d, kids, own) { Standing::Running } else { Standing::of(&s.state) };
    // Both are read, whatever the step is at: its own page may say that it is at something else.
    let now = made.iter().rev().find(|t| t.active()).or(made.last()).map(|t| tools::heading(t).title);
    let result = own.iter().rev().filter_map(|n| d.items.get(*n)).find_map(|i| match &i.kind {
        Kind::Text { role: Role::Agent, text, .. } => summary(text),
        _ => None,
    });
    Some(Step {
        key: item.id.clone(),
        at: Some(at),
        started: true,
        slug,
        name,
        session: s.session_id.clone(),
        standing,
        began: item.started_at,
        ended: s.duration_ms.zip(item.started_at).map(|(ms, at)| at + ms).or_else(|| heard(d, kids, own)),
        tokens: s.usage.as_ref().map_or(0, |u| u.total_tokens),
        now,
        result,
        told: None,
    })
}

type Plan = Vec<(Option<String>, Vec<String>)>;

/// The outline a step was stamped with. One that is not what it should be is none.
fn plan(info: &Value) -> Option<Plan> {
    let phases: Option<Plan> = info["plan"].as_array()?.iter().map(|p| Some((text(&p["name"]), p["steps"].as_array()?.iter().filter_map(|s| s.as_str().map(str::to_string)).collect()))).collect();
    phases.filter(|p| !p.is_empty())
}

/// The steps that were started, in the phases that were planned, with those that were not started yet. A
/// step that the plan does not name goes last: it may not vanish.
fn phases(steps: Vec<Step>, infos: &[&Value]) -> Vec<Phase> {
    // A script only ever adds to its plan, so the fullest is the newest.
    let Some(plan) = infos.iter().filter_map(|i| plan(i)).max_by_key(|p| p.len() + p.iter().map(|phase| phase.1.len()).sum::<usize>()) else {
        // In the order they were written where that is said, and otherwise as they came.
        let mut order: Vec<(i64, Step)> = steps.into_iter().zip(infos).map(|(step, info)| (info["index"].as_i64().unwrap_or(i64::MAX), step)).collect();
        order.sort_by_key(|(index, _)| *index);
        return vec![Phase { name: None, steps: order.into_iter().map(|(_, step)| step).collect() }];
    };
    let titles: HashMap<&str, &str> = infos.iter().filter_map(|i| i["titles"].as_object()).flatten().filter_map(|(slug, title)| Some((slug.as_str(), title.as_str().filter(|t| !t.is_empty())?))).collect();
    let mut left = steps;
    let named: HashSet<&String> = plan.iter().flat_map(|phase| &phase.1).collect();
    let mut out: Vec<Phase> = plan
        .iter()
        .enumerate()
        .map(|(p, (name, slugs))| Phase {
            name: name.clone(),
            steps: slugs
                .iter()
                .enumerate()
                .map(|(n, slug)| {
                    let title = titles.get(slug.as_str()).map(|t| t.to_string());
                    match left.iter().position(|s| s.slug == *slug) {
                        Some(at) => {
                            let step = left.remove(at);
                            Step { name: title.unwrap_or(step.name), ..step }
                        }
                        None => Step::planned(p, n, slug, title.unwrap_or_else(|| readable(slug))),
                    }
                })
                .collect(),
        })
        .collect();
    if let Some(last) = out.last_mut() {
        last.steps.extend(left.into_iter().filter(|s| !named.contains(&s.slug)));
    }
    out
}

/// The run these rows are of, as the thread has it.
pub fn read(d: &Thread, kids: &Kids, rows: &[usize]) -> Option<Run> {
    if let Some(run) = rows.iter().find_map(|n| native::run(d.items.get(*n)?)) {
        return Some(run);
    }
    // Nothing goes on in a thread that is neither in a turn nor has work behind it.
    let live = d.turn_active || d.background;
    let first = d.items.get(*rows.first()?)?;
    let id = run_id(first)?.to_string();
    let (steps, infos): (Vec<Step>, Vec<&Value>) = rows.iter().filter_map(|n| Some((step(d, kids, *n, live)?, agent(d.items.get(*n)?)?.workflow.as_ref()?))).unzip();
    let says = |key: &str| infos.iter().find_map(|i| text(&i[key]));
    Some(Run {
        id,
        name: says("name").unwrap_or_else(|| "Workflow".into()),
        thread: says("sessionId"),
        going: live && steps.iter().any(|s| s.standing == Standing::Running),
        paused: infos.iter().any(|i| i["paused"] == true),
        planned: infos.iter().filter_map(|i| i["total"].as_u64()).max().unwrap_or(0) as usize,
        started: steps.len(),
        over: None,
        phases: phases(steps, &infos),
        page: None,
    })
}

/// Moves with anything the run is read from, so that it is read again only then.
fn stamp(d: &Thread, kids: &Kids, rows: &[usize]) -> u64 {
    fn all(d: &Thread, kids: &Kids, rows: &[usize], hash: &mut DefaultHasher) {
        for n in rows {
            let Some(item) = d.items.get(*n) else { continue };
            (n, item.rev).hash(hash);
            if let Kind::Text { text, .. } = &item.kind {
                text.len().hash(hash);
            }
            all(d, kids, under(kids, item), hash);
        }
    }
    let mut hash = DefaultHasher::new();
    (d.turn_active || d.background).hash(&mut hash);
    all(d, kids, rows, &mut hash);
    hash.finish()
}

/// Whether the run of these rows has ended, by its steps. How many it was to have says nothing: one that was
/// stopped never starts the rest.
fn finished(d: &Thread, rows: &[usize]) -> bool {
    !rows.iter().filter_map(|n| d.items.get(*n)).any(|item| match &item.kind {
        Kind::AsyncTask { state, .. } => matches!(state.as_str(), "running" | "paused"),
        _ => agent(item).is_some_and(|s| s.state == "running" || s.workflow.as_ref().is_some_and(|w| w["paused"] == true)),
    })
}

/// Whether what is said in this row comes right after a run that is over, and is set off from it by a line.
pub fn parted(rows: &[RowKey], at: usize, d: &Thread) -> bool {
    let said = |row: &Row| matches!(row, Row::Item(n) if d.items.get(*n).is_some_and(|i| !crate::steps::is_one(i)));
    // What a turn cost stands under what it did, and is no part of the conversation.
    let above = rows.get(..at).unwrap_or_default().iter().rev().find(|r| !matches!(r.row, Row::Footer(_) | Row::Offers(_)));
    rows.get(at).is_some_and(|r| said(&r.row)) && above.is_some_and(|r| matches!(&r.row, Row::Flow(steps) if finished(d, steps)))
}

/// The runs that are past the turn that started them, the newest few: all of them while no turn is open, and
/// otherwise those above its first message. Whether one of them still goes on is its own to say.
pub fn past(rows: &[RowKey], d: &Thread) -> Vec<Vec<usize>> {
    let turn = |row: &RowKey| match row.row {
        Row::Item(n) => d.items.get(n).and_then(|i| match &i.kind {
            Kind::Text { role: Role::User, turn_id, .. } => Some(turn_id.clone()),
            _ => None,
        }),
        _ => None,
    };
    let end = if d.turn_active {
        // A message that was steered into it is a later row of the same turn.
        let last = rows.iter().rposition(|r| turn(r).is_some()).unwrap_or(0);
        let open = rows.get(last).and_then(&turn).flatten();
        rows[..last].iter().position(|r| open.is_some() && turn(r).flatten() == open).unwrap_or(last)
    } else {
        rows.len()
    };
    let all: Vec<Vec<usize>> = rows[..end].iter().filter_map(|r| if let Row::Flow(steps) = &r.row { Some(steps.clone()) } else { None }).collect();
    all[all.len().saturating_sub(DOCKS)..].to_vec()
}

#[cfg(test)]
#[path = "workflow_tests.rs"]
mod tests;
