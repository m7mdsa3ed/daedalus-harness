//! The threads the control room looks over, and what is read off each of them. One that is open in a tab
//! is read there; any other is followed from here for as long as it is wanted.

use crate::{
    composer::activity::{self, agent, errand},
    fold::{Kind, Role, Thread, Tool},
    i,
    live::{LiveHandle, LiveThread, Phase},
    platform::now_ms,
    store::{Activity, store},
    theme::Colors,
    tools,
    transcript::kind_glyph,
    ui::Glyph,
};
use gpui_kit::{App, AppContext as _, Context, EntityId, Hsla, Subscription};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    rc::Rc,
};

/// How long one that could not be followed is left before it is tried again.
const AGAIN: i64 = 10_000;

#[derive(Default)]
pub struct Watch {
    held: HashMap<String, (LiveHandle, i64)>,
    ids: Vec<String>,
    /// Those that are listened to, and the ones that have said something since they were last read.
    heard: HashMap<String, (EntityId, Subscription)>,
    spoke: Rc<RefCell<HashSet<String>>>,
    /// What was read off each of them. Reading one looks through its conversation, so it is read again
    /// when it has said something and not whenever it is drawn.
    read: RefCell<HashMap<String, Reading>>,
}

impl Watch {
    /// Follow these and no others. `open` are those that are open in a tab: they are read there, whether or
    /// not they are among them.
    pub fn keep<V: 'static>(&mut self, want: Vec<String>, open: Vec<String>, cx: &mut Context<V>) {
        let shared = store(cx);
        let now = now_ms();
        self.held.retain(|id, (live, since)| {
            let s = shared.read(cx);
            // Read while it rested, or not to be had: it is at work now, so it is asked for again.
            let missed = matches!(live.read(cx).phase, Phase::Read | Phase::Archived | Phase::Parked { .. } | Phase::Failed { .. })
                && s.session(id).is_some_and(|t| matches!(s.activity(t, cx), Activity::Running | Activity::Background | Activity::Waiting));
            want.contains(id) && s.open_thread(id).is_none() && !(missed && now - *since > AGAIN)
        });
        for id in &want {
            let s = shared.read(cx);
            if self.held.contains_key(id) || s.open_thread(id).is_some() {
                continue;
            }
            let Some(server) = s.server().cloned() else { break };
            let live = cx.new(|_| LiveThread::glance(id.clone(), server, shared.downgrade()));
            live.update(cx, |live, cx| live.open(cx));
            self.held.insert(id.clone(), (live, now));
        }
        self.ids = want;
        let live: HashMap<String, LiveHandle> = self.ids.iter().chain(&open).filter_map(|id| Some((id.clone(), self.of(id, cx)?))).collect();
        self.heard.retain(|id, (known, _)| live.get(id).is_some_and(|live| live.entity_id() == *known));
        for (id, live) in live {
            if self.heard.contains_key(&id) {
                continue;
            }
            let (spoke, own) = (self.spoke.clone(), id.clone());
            spoke.borrow_mut().insert(id.clone());
            let ear = cx.observe(&live, move |_, _, _| {
                let mut spoke = spoke.borrow_mut();
                // It says something for every word it writes.
                if !spoke.contains(&own) {
                    spoke.insert(own.clone());
                }
            });
            self.heard.insert(id, (live.entity_id(), ear));
        }
        self.read.borrow_mut().retain(|id, _| self.heard.contains_key(id));
    }

    /// Forget what was read off those that have said something since. Whether there were any.
    pub fn listen(&mut self) -> bool {
        let spoke = std::mem::take(&mut *self.spoke.borrow_mut());
        let mut read = self.read.borrow_mut();
        spoke.iter().for_each(|id| {
            read.remove(id);
        });
        !spoke.is_empty()
    }

    /// Forget all of it: the colours are others, or somebody has a thread of their own now.
    pub fn forget(&mut self) {
        self.read.borrow_mut().clear();
    }

    /// What is known of one, read by `make` if it has to be.
    pub fn read(&self, id: &str, cx: &App, make: impl FnOnce(&Thread) -> Reading) -> Option<Reading> {
        if let Some(known) = self.read.borrow().get(id) {
            return Some(known.clone());
        }
        let r = make(&self.of(id, cx)?.read(cx).data);
        if self.heard.contains_key(id) {
            self.read.borrow_mut().insert(id.into(), r.clone());
        }
        Some(r)
    }

    /// Those that are followed, the first to be wanted first.
    pub fn ids(&self) -> &[String] {
        &self.ids
    }

    pub fn of(&self, id: &str, cx: &App) -> Option<LiveHandle> {
        store(cx).read(cx).open_thread(id).cloned().or_else(|| self.held.get(id).map(|held| held.0.clone()))
    }
}

/// Somebody a thread sent out who has no thread of their own, and the workflow they are a step of.
#[derive(Clone, Debug, PartialEq)]
pub struct Out {
    pub id: String,
    pub who: String,
    pub errand: String,
    pub since: Option<i64>,
    pub run: Option<String>,
}

/// A workflow that runs inside a thread.
#[derive(Clone, Debug, PartialEq)]
pub struct Flight {
    pub id: String,
    pub name: String,
    pub done: usize,
    pub all: usize,
}

/// What is known of a thread besides its row.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Reading {
    pub now: Option<(Glyph, Hsla, String)>,
    pub since: Option<i64>,
    pub plan: Option<(usize, usize)>,
    pub full: Option<f32>,
    pub out: Vec<Out>,
    pub flights: Vec<Flight>,
}

/// `listed` says who has a thread of their own: those are drawn as that thread.
pub fn reading(d: &Thread, listed: &dyn Fn(&str) -> bool, c: &Colors) -> Reading {
    let asked = d.items.iter().rev().find(|i| i.parent_id.is_none() && matches!(&i.kind, Kind::Text { role: Role::User, .. }));
    let out = d
        .items
        .iter()
        .filter_map(|i| Some((i, agent(i)?)))
        .filter(|(_, s)| s.state == "running" && !listed(&s.session_id))
        .map(|(i, s)| Out {
            id: i.id.clone(),
            who: s.name.clone(),
            errand: errand(s),
            since: s.running_since,
            run: s.workflow.as_ref().and_then(|w| w["runId"].as_str().or(s.run_id.as_deref())).map(str::to_string),
        })
        .collect();
    let flights = activity::runs(d)
        .into_iter()
        .filter(|r| r.running() && r.steps.iter().any(|(_, s)| !listed(&s.session_id)))
        .map(|r| Flight { done: r.steps.iter().filter(|(_, s)| s.state == "completed").count(), all: r.steps.len(), id: r.id, name: r.name })
        .collect();
    Reading {
        now: (d.turn_active || d.background).then(|| on(d, c)),
        since: asked.filter(|_| d.turn_active).and_then(|i| i.at),
        plan: None,
        full: d.context.as_ref().and_then(fullness),
        out,
        flights,
    }
}

/// To the whole percent, so a card is not made again for every token.
pub fn fullness(x: &crate::wire::Context) -> Option<f32> {
    (x.size > 0 && x.used > 0).then(|| (x.used * 100 / x.size).clamp(0, 100) as f32 / 100.)
}

/// What it is on this moment: the call that runs, by its own name, or else what kind of moment it is.
fn on(d: &Thread, c: &Colors) -> (Glyph, Hsla, String) {
    if let Some(retry) = &d.retry {
        let of = retry.of.map_or(String::new(), |of| format!(" of {of}"));
        return (i!("rotate-cw"), c.warning, format!("Trying again, {}{of}", retry.attempt));
    }
    if d.paused_by_error {
        let why = d.paused_error.as_ref().map(|e| tools::first_line(&e.whole())).filter(|w| !w.is_empty());
        return (i!("circle-alert"), c.destructive, why.unwrap_or_else(|| "Held at an error".into()));
    }
    if d.paused {
        return (i!("pause"), c.muted_fg, "Paused".into());
    }
    if !d.turn_active {
        let (glyph, says) = activity::behind(d);
        return (glyph, c.tint, says);
    }
    let own = || d.items.iter().rev().filter(|i| i.parent_id.is_none());
    if let Some(tool) = own().filter_map(|i| i.tool()).find(|t| t.active()) {
        let kind = tools::kind(tool);
        return (kind_glyph(kind), c.kind(kind), told(tool));
    }
    let (glyph, tone) = match own().next().map(|i| &i.kind) {
        Some(Kind::Text { role: Role::Thought, .. }) => (i!("brain"), c.kind_think),
        Some(Kind::Text { role: Role::Agent, .. }) => (i!("message-square-text"), c.foreground),
        Some(Kind::Plan { .. }) => (i!("list-todo"), c.tint),
        _ => (i!("activity"), c.tint),
    };
    (glyph, tone, crate::thread::working(d))
}

/// A call on one line: what it does, and to what.
pub fn told(tool: &Tool) -> String {
    let h = tools::heading(tool);
    let title = h.server.as_ref().map_or_else(|| h.title.clone(), |server| format!("{server}: {}", h.title));
    let what = h.file.as_deref().map(|f| f.rsplit('/').next().unwrap_or(f).to_string()).or(h.detail).filter(|w| !w.is_empty() && !title.contains(w.as_str()));
    let said = match what {
        // "Read graph.rs", but "Check the server" and what it was checked with.
        Some(what) if !title.contains(' ') => format!("{title} {what}"),
        Some(what) => format!("{title} \u{b7} {what}"),
        None => title,
    };
    tools::clip(&tools::first_line(&said), 160)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fold::{Held, Item, Subagent};
    use serde_json::{Value, json};

    fn call(title: &str, kind: &str, status: &str, input: Value) -> Item {
        Item::new(title.to_string(), Kind::Tool(Held::new(Tool { title: title.into(), kind: Some(kind.into()), status: status.into(), raw_input: input, ..Default::default() })))
    }

    fn sent(id: &str, state: &str, workflow: Option<Value>) -> Item {
        Item::new(id.to_string(), Kind::Subagent(Held::new(Subagent { session_id: id.into(), name: id.into(), task: format!("Look at {id}"), state: state.into(), workflow, ..Default::default() })))
    }

    #[test]
    fn a_card_says_the_call_that_runs_and_not_the_one_before_it() {
        let c = Colors::light();
        let mut d = Thread::default();
        d.push_user("Fix it", 5, None, false, Vec::new());
        assert_eq!(reading(&d, &|_| false, &c).now, None, "nothing goes on yet");
        d.turn_active = true;
        d.items.push(call("Read", "read", "completed", json!({"file_path": "/srv/old.rs"})));
        d.items.push(call("Read", "read", "in_progress", json!({"file_path": "/srv/src/graph.rs"})));
        let r = reading(&d, &|_| false, &c);
        assert_eq!(r.now.map(|now| now.2).as_deref(), Some("Read graph.rs"));
        assert_eq!(r.since, Some(5));
        // Between two calls it says what kind of moment it is.
        d.items.pop();
        assert_eq!(reading(&d, &|_| false, &c).now.map(|now| now.2).as_deref(), Some("Working on it"));
    }

    #[test]
    fn who_was_sent_out_is_told_once() {
        let c = Colors::light();
        let mut d = Thread::default();
        d.turn_active = true;
        let step = |n: &str| Some(json!({"runId": "r", "name": "Release", "step": n}));
        d.items = vec![sent("own", "running", None), sent("thread", "running", None), sent("done", "completed", None), sent("lint", "completed", step("lint")), sent("tests", "running", step("tests"))];
        let r = reading(&d, &|id| id == "thread", &c);
        assert_eq!(r.out.iter().map(|o| (o.id.as_str(), o.run.as_deref())).collect::<Vec<_>>(), [("own", None), ("tests", Some("r"))]);
        assert_eq!(r.flights, [Flight { id: "r".into(), name: "Release".into(), done: 1, all: 2 }]);
        // Steps that are threads of their own are drawn as those.
        assert!(reading(&d, &|_| true, &c).flights.is_empty());
    }

    #[test]
    fn a_full_context_is_told_to_the_percent() {
        let of = |used: i64, size: i64| fullness(&crate::wire::Context { used, size });
        assert_eq!([of(500, 1_000), of(501, 1_000), of(5_000, 1_000), of(0, 1_000), of(5, 0)], [Some(0.5), Some(0.5), Some(1.), None, None]);
    }
}
