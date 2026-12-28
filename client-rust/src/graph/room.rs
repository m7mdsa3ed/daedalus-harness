//! What stands in the control room: a bay for each project, its threads in it, and who each of them sent
//! out. It is worked out from rows alone, so what is drawn and what is counted can be tested.

use super::{
    Scope,
    wall::Bay,
    watch::{Out, Reading},
};
use crate::{
    flow::{Edge, Fact, Life, Live, Mark, Node},
    i,
    prefs::Bays,
    route::Route,
    store::Activity,
    theme::Colors,
    tools, ui,
    wire::{Project, Session},
};
use gpui_kit::Hsla;
use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
};

/// How many threads a bay holds, and how many of those one sent out, before the rest is only counted.
const THREADS: usize = 40;
const KIDS: usize = 8;
/// A turn that failed is news for this long. After that it only waits in the list of what needs somebody.
const NEWS: i64 = 3_600_000;

/// How many threads are at work, want somebody, and there are; and how many were sent out by them.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Tally {
    pub active: usize,
    pub needs: usize,
    pub all: usize,
    pub out: usize,
}

#[derive(Default)]
pub struct Room {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub bays: Vec<Bay>,
    pub tally: Tally,
}

/// What it is furnished from: the store in the app, and plain rows in a test.
pub struct Source<'a> {
    pub projects: &'a [Project],
    pub sessions: &'a [Session],
    pub activity: &'a dyn Fn(&Session) -> Activity,
    /// Whether its turn is held at a failure, and so not over.
    pub held: &'a dyn Fn(&Session) -> bool,
    pub reading: &'a dyn Fn(&Session) -> Reading,
    pub model: &'a dyn Fn(&Session) -> String,
    pub agent: &'a dyn Fn(&Session) -> String,
    pub scope: Scope,
    /// What a bay is.
    pub by: Bays,
    /// The words somebody looks for, in small letters.
    pub words: &'a [String],
    /// The bays that are folded, by their cards.
    pub folded: &'a [String],
    /// The place that was picked. It stays while it is, whatever it does.
    pub picked: Option<&'a Route>,
    pub now: i64,
    pub c: &'a Colors,
}

/// What a bay is about.
struct Home {
    /// What its threads have in common.
    key: String,
    id: String,
    label: String,
    text: String,
    place: String,
    mark: Mark,
}

impl Home {
    fn project(p: &Project) -> Self {
        Self {
            key: p.id.clone(),
            id: Route::Project(p.id.clone()).path(),
            label: p.name.clone(),
            text: p.description.as_deref().unwrap_or_default().trim().to_string(),
            place: tools::short_path(&p.cwd, 40),
            mark: Mark::Project(p.id.clone()),
        }
    }

    fn other() -> Self {
        Self { key: String::new(), id: "/projects/#other".into(), label: "Other".into(), text: "Threads whose project is not here any more.".into(), place: String::new(), mark: Mark::Sign(i!("folder")) }
    }
}

/// The card of a thread is known by the thread's own path, and whatever is only inside it by that and more:
/// read as a path, both lead to the thread.
fn inside(thread: &str, what: &str) -> String {
    format!("{}#{what}", Route::Thread(thread.into()).path())
}

impl Source<'_> {
    fn active(&self, t: &Session, a: Activity) -> bool {
        match a {
            Activity::Idle => false,
            Activity::Failed => (self.held)(t) || self.now - t.activity_at() < NEWS,
            _ => at_work(a),
        }
    }

    fn is_picked(&self, t: &Session) -> bool {
        matches!(self.picked, Some(Route::Thread(id)) if *id == t.id)
    }

    fn shows(&self, t: &Session, a: Activity) -> bool {
        self.is_picked(t) || match self.scope {
            Scope::Active => self.active(t, a),
            Scope::NeedsYou => wants(a),
            Scope::All => true,
        }
    }

    /// Whether it is what somebody looks for: every word is in its title, its project, its agent or its model.
    fn found(&self, t: &Session) -> bool {
        if self.words.is_empty() {
            return true;
        }
        let hay = format!("{} {} {} {}", t.title, self.project(t), (self.agent)(t), (self.model)(t)).to_lowercase();
        self.words.iter().all(|word| hay.contains(word.as_str()))
    }

    fn project(&self, t: &Session) -> &str {
        self.projects.iter().find(|p| p.id == t.project_id).map_or("Other", |p| p.name.as_str())
    }

    /// The bays there may be.
    fn homes(&self, tops: &[(&Session, Activity)]) -> Vec<Home> {
        if self.by == Bays::Project {
            return self.projects.iter().map(Home::project).chain([Home::other()]).collect();
        }
        let mut homes: HashMap<String, Home> = HashMap::new();
        for (t, _) in tops {
            let key = self.home(t);
            homes.entry(key.clone()).or_insert_with(|| match self.by {
                Bays::Agent => Home { id: format!("/graph/agent/{key}"), label: (self.agent)(t), text: String::new(), place: String::new(), mark: Mark::Agent(key.clone()), key },
                _ => Home { id: format!("/graph/model/{key}"), label: key.clone(), text: String::new(), place: String::new(), mark: Mark::Sign(i!("bot")), key },
            });
        }
        let mut homes: Vec<Home> = homes.into_values().collect();
        homes.sort_by_cached_key(|h| (h.label.to_lowercase(), h.key.clone()));
        homes
    }

    fn home(&self, t: &Session) -> String {
        match self.by {
            Bays::Project => self.projects.iter().find(|p| p.id == t.project_id).map(|p| p.id.clone()).unwrap_or_default(),
            Bays::Agent => t.agent_id.clone(),
            Bays::Model => (self.model)(t),
        }
    }

    /// The card of a thread. `kind` is what it is to the one that sent it, or nothing for one that stands by itself.
    fn post(&self, t: &Session, a: Activity, kind: Option<&str>, r: &Reading) -> Node {
        let c = self.c;
        let (life, tone, usual): (Life, Hsla, (ui::Glyph, String)) = match a {
            Activity::Running => (Life::Working, c.tint, (i!("activity"), "Working".into())),
            Activity::Background => (Life::Behind, c.tint, (i!("activity"), "Working in the background".into())),
            Activity::Opening => (Life::Working, c.tint, (i!("activity"), "Starting the agent".into())),
            Activity::Waiting => (Life::Asking, c.warning, (i!("circle-question-mark"), "Waits for your answer".into())),
            Activity::Failed => (Life::Failed, c.destructive, (i!("circle-alert"), t.last_turn_error.as_deref().map(tools::first_line).filter(|e| !e.is_empty()).unwrap_or_else(|| "The last turn failed".into()))),
            Activity::Idle => (Life::Resting, c.muted_fg, (i!("activity"), String::new())),
        };
        let now = (life != Life::Resting).then(|| r.now.clone().unwrap_or((usual.0, tone, usual.1)));
        let model = [(self.model)(t), t.effort.clone()].into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
        Node {
            id: Route::Thread(t.id.clone()).path(),
            label: if t.title.is_empty() { "Thread".into() } else { t.title.clone() },
            kind: kind.map_or(model.clone(), |kind| format!("{kind} \u{b7} {model}")),
            tone: Some(tone),
            live: Some(Live {
                life,
                mark: Some(Mark::Agent(t.agent_id.clone())),
                now,
                plan: r.plan,
                full: r.full.or_else(|| t.context.as_ref().and_then(super::watch::fullness)),
                since: r.since.filter(|_| life == Life::Working),
                rest: if life == Life::Resting { ago(t.activity_at()) } else { String::new() },
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    pub fn furnish(&self) -> Room {
        let c = self.c;
        let mut room = Room::default();
        let all: Vec<(&Session, Activity)> = self.sessions.iter().filter(|t| !t.draft && t.deleted_at.is_none()).map(|t| (t, (self.activity)(t))).collect();
        let busy: HashSet<&str> = all.iter().filter(|(_, a)| at_work(*a)).filter_map(|(t, _)| t.parent_session_id.as_deref()).collect();
        // One that was put away, by somebody or by the signal that made it, is here only while it is at work.
        let stays = |t: &Session, a: Activity| (t.closed_at.is_none() && t.hidden_at.is_none()) || at_work(a) || self.is_picked(t) || busy.contains(t.id.as_str());
        let live: Vec<(&Session, Activity)> = all.into_iter().filter(|(t, a)| stays(t, *a)).collect();
        let known: HashSet<&str> = live.iter().map(|(t, _)| t.id.as_str()).collect();
        // Everybody is put where they belong in one go: a list of a thousand is worked out many times an hour.
        let mut kids: HashMap<&str, Vec<(&Session, Activity)>> = HashMap::new();
        let mut tops: Vec<(&Session, Activity)> = Vec::new();
        for (t, a) in live {
            // One whose parent is not here stands by itself, or nobody would see it.
            let parent = t.parent_session_id.as_deref().filter(|id| known.contains(id));
            room.tally.all += parent.is_none() as usize;
            room.tally.active += (parent.is_none() && self.active(t, a)) as usize;
            room.tally.needs += wants(a) as usize;
            room.tally.out += (parent.is_some() && at_work(a)) as usize;
            match parent {
                Some(id) => kids.entry(id).or_default().push((t, a)),
                None => tops.push((t, a)),
            }
        }
        // By when they began, which never changes: a list that is sorted by news is never still.
        tops.sort_by_key(|(t, _)| t.created_at);
        kids.values_mut().for_each(|own| own.sort_by_key(|(k, _)| k.created_at));
        let homes = self.homes(&tops);
        let mut stands: HashMap<String, Vec<(&Session, Activity)>> = HashMap::new();
        for (t, a) in tops {
            stands.entry(self.home(t)).or_default().push((t, a));
        }
        // What somebody asked to see is never folded away.
        let folds = self.words.is_empty() && self.scope != Scope::NeedsYou;
        let nobody = Vec::new();
        for home in homes {
            let own = stands.remove(&home.key).unwrap_or_default();
            let sent = |t: &Session| kids.get(t.id.as_str()).unwrap_or(&nobody);
            let here = |t: &Session, a: Activity| {
                let named = self.found(t);
                self.is_picked(t) || named && self.shows(t, a) || sent(t).iter().any(|(k, a)| self.shows(k, *a) && (named || self.is_picked(k) || self.found(k)))
            };
            let mut shown: Vec<(&Session, Activity)> = own.iter().filter(|(t, a)| here(t, *a)).copied().collect();
            let picked = matches!(self.picked, Some(route @ Route::Project(_)) if route.path() == home.id);
            if shown.is_empty() && !picked {
                continue;
            }
            let all: Vec<Activity> = own.iter().flat_map(|(t, a)| std::iter::once(*a).chain(sent(t).iter().map(|k| k.1))).collect();
            let folded = folds.then(|| self.folded.contains(&home.id));
            if folded == Some(true) {
                shown.retain(|(t, _)| self.is_picked(t));
            }
            let left = shown.len().saturating_sub(THREADS);
            if left > 0 {
                // Those that do something, and then the newest.
                let mut order: Vec<usize> = (0..shown.len()).collect();
                order.sort_by_key(|n| (!self.is_picked(shown[*n].0), shown[*n].1 == Activity::Idle, Reverse(*n)));
                order.truncate(THREADS);
                order.sort_unstable();
                shown = order.into_iter().map(|n| shown[n]).collect();
            }
            let card = room.nodes.len();
            room.nodes.push(head(home, &all, own.len(), left, folded, c));
            let mut bay = Bay { id: room.nodes[card].id.clone(), card, threads: Vec::new() };
            for (t, a) in shown {
                let r = (self.reading)(t);
                let mut post = self.post(t, a, None, &r);
                if self.by != Bays::Project {
                    post.kind = format!("{} \u{b7} {}", self.project(t), post.kind);
                }
                bay.threads.push((post.id.clone(), room.nodes.len()));
                let at = post.id.clone();
                room.nodes.push(post);
                self.sent(t, &at, sent(t), &r, &mut room);
            }
            room.bays.push(bay);
        }
        room
    }

    /// Who a thread sent out: those with a thread of their own, those without, and the workflows they are
    /// steps of.
    fn sent(&self, t: &Session, at: &str, kids: &[(&Session, Activity)], r: &Reading, room: &mut Room) {
        let c = self.c;
        let join = |from: &str, mut node: Node, room: &mut Room| {
            if let Some(live) = &mut node.live {
                live.level = if from == at { 1 } else { 2 };
            }
            room.edges.push(Edge { from: from.into(), to: node.id.clone(), ..Default::default() });
            room.nodes.push(node);
        };
        let flight = |id: &str, name: &str, done: usize, all: usize| Node {
            id: inside(&t.id, &format!("run:{id}")),
            label: if name.is_empty() { "Workflow".into() } else { name.into() },
            kind: "Workflow".into(),
            tone: Some(c.tint),
            live: Some(Live { life: Life::Working, mark: Some(Mark::Sign(i!("workflow"))), plan: Some((done, all)), ..Default::default() }),
            ..Default::default()
        };
        let mut left = 0;
        let mut runs: Vec<String> = Vec::new();
        let named = self.found(t);
        let shown: Vec<&(&Session, Activity)> = kids.iter().filter(|(k, a)| self.shows(k, *a) && (named || self.is_picked(k) || self.found(k))).collect();
        left += shown.len().saturating_sub(KIDS);
        for (k, a) in shown.into_iter().take(KIDS) {
            let run = k.child_run_id.as_deref().filter(|_| k.child_kind.as_deref() == Some("workflow"));
            let from = match run {
                Some(run) => {
                    let id = inside(&t.id, &format!("run:{run}"));
                    if !runs.contains(&id) {
                        let steps: Vec<_> = kids.iter().filter(|(k, _)| k.child_run_id.as_deref() == Some(run)).collect();
                        let done = steps.iter().filter(|(_, a)| *a == Activity::Idle).count();
                        join(at, flight(run, k.child_run_name.as_deref().unwrap_or_default(), done, steps.len()), room);
                        runs.push(id.clone());
                    }
                    id
                }
                None => at.to_string(),
            };
            let kind = match k.child_kind.as_deref() {
                Some("workflow") => "Step",
                Some("ask") => "Ask",
                _ => "Subagent",
            };
            let own = (self.reading)(k);
            join(&from, self.post(k, *a, Some(kind), &own), room);
        }
        for f in &r.flights {
            join(at, flight(&f.id, &f.name, f.done, f.all), room);
        }
        room.tally.out += r.out.len();
        left += r.out.len().saturating_sub(KIDS);
        for out in r.out.iter().take(KIDS) {
            let from = out.run.as_ref().filter(|run| r.flights.iter().any(|f| f.id == **run)).map_or_else(|| at.to_string(), |run| inside(&t.id, &format!("run:{run}")));
            join(&from, helper(&t.id, out, c), room);
        }
        if left > 0 {
            let node = Node {
                id: inside(&t.id, "more"),
                label: format!("{left} more at work"),
                kind: "Subagents".into(),
                tone: Some(c.tint),
                live: Some(Live { life: Life::Working, mark: Some(Mark::Sign(i!("users"))), ..Default::default() }),
                ..Default::default()
            };
            join(at, node, room);
        }
    }
}

/// Whether its turn is going on, if only to wait for an answer, or something it left behind is.
pub fn at_work(a: Activity) -> bool {
    matches!(a, Activity::Running | Activity::Background | Activity::Opening | Activity::Waiting)
}

/// Whether somebody has to do something about it.
fn wants(a: Activity) -> bool {
    matches!(a, Activity::Waiting | Activity::Failed)
}

/// Somebody with no thread of their own: what they were sent to do, and for how long they have been at it.
fn helper(thread: &str, out: &Out, c: &Colors) -> Node {
    let named = !out.who.is_empty() && out.who != out.errand;
    Node {
        id: inside(thread, &out.id),
        label: if out.errand.is_empty() { "Subagent".into() } else { out.errand.clone() },
        kind: if named { format!("Subagent \u{b7} {}", out.who) } else { "Subagent".into() },
        tone: Some(c.tint),
        live: Some(Live { life: Life::Working, mark: Some(Mark::Sign(i!("bot"))), since: out.since, ..Default::default() }),
        ..Default::default()
    }
}

/// The head of a bay: its mark, its name, what it is for, where it is, and how those in it are doing. `left`
/// is how many there is no room for.
fn head(home: Home, all: &[Activity], threads: usize, left: usize, folded: Option<bool>, c: &Colors) -> Node {
    let count = |f: fn(&Activity) -> bool| all.iter().filter(|a| f(a)).count();
    let working = count(|a| matches!(a, Activity::Running | Activity::Background | Activity::Opening));
    let needs = count(|a| wants(*a));
    let mut facts = Vec::new();
    if working > 0 {
        facts.push(Fact { says: format!("{working} working"), tone: Some(c.tint) });
    }
    if needs > 0 {
        facts.push(Fact { says: format!("{needs} need{} you", if needs == 1 { "s" } else { "" }), tone: Some(c.warning) });
    }
    facts.push(Fact { says: ui::plural(threads, "thread"), tone: None });
    if left > 0 {
        facts.push(Fact { says: format!("{left} not shown"), tone: None });
    }
    let Home { id, label, text, place, mark, .. } = home;
    Node { id, label, text, live: Some(Live { mark: Some(mark), place, facts, holds: true, folded, ..Default::default() }), ..Default::default() }
}

/// "just now", "5m ago", or the day.
fn ago(at: i64) -> String {
    match ui::time::age(at) {
        age if age == "now" => "just now".into(),
        age if age.starts_with(|c: char| c.is_ascii_digit()) => format!("{age} ago"),
        age => age,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::watch::Flight;

    const NOW: i64 = 1_000_000_000;

    fn project(id: &str) -> Project {
        Project { id: id.into(), name: id.to_uppercase(), ..Default::default() }
    }

    fn thread(id: &str, project: &str) -> Session {
        Session { id: id.into(), title: id.into(), project_id: project.into(), created_at: NOW - 100, last_activity_at: Some(NOW - 60_000), ..Default::default() }
    }

    fn child(id: &str, of: &str, project: &str) -> Session {
        Session { parent_session_id: Some(of.into()), ..thread(id, project) }
    }

    /// The room when these are doing that, and everybody else nothing.
    fn room(projects: &[Project], sessions: &[Session], doing: &[(&str, Activity)], scope: Scope, picked: Option<Route>, read: &dyn Fn(&Session) -> Reading) -> Room {
        looked(projects, sessions, doing, scope, picked, read, Bays::Project, "", &[])
    }

    /// The same, looked at in another way.
    #[allow(clippy::too_many_arguments)]
    fn looked(projects: &[Project], sessions: &[Session], doing: &[(&str, Activity)], scope: Scope, picked: Option<Route>, read: &dyn Fn(&Session) -> Reading, by: Bays, words: &str, folded: &[&str]) -> Room {
        let c = Colors::light();
        let words: Vec<String> = words.split_whitespace().map(str::to_string).collect();
        let folded: Vec<String> = folded.iter().map(|id| id.to_string()).collect();
        let activity = |t: &Session| doing.iter().find(|d| d.0 == t.id).map_or(Activity::Idle, |d| d.1);
        Source { projects, sessions, activity: &activity, held: &|t| t.held, reading: read, model: &|_| "Model".into(), agent: &|t| t.agent_id.to_uppercase(), scope, by, words: &words, folded: &folded, picked: picked.as_ref(), now: NOW, c: &c }.furnish()
    }

    fn ids(r: &Room) -> Vec<&str> {
        r.nodes.iter().map(|n| n.id.as_str()).collect()
    }

    fn live<'a>(r: &'a Room, id: &str) -> &'a Live {
        r.nodes.iter().find(|n| n.id == id).and_then(|n| n.live.as_ref()).unwrap_or_else(|| panic!("no {id} in {:?}", ids(r)))
    }

    #[test]
    fn a_bay_says_what_its_project_is() {
        let p = Project { cwd: "/srv/harness".into(), description: Some(" Runs the agents. ".into()), logo_url: "https://x/logo.png".into(), ..project("p") };
        let r = room(&[p], &[thread("a", "p"), thread("b", "p"), thread("c", "p")], &[("a", Activity::Running), ("b", Activity::Waiting)], Scope::Active, None, &|_| Reading::default());
        let head = &r.nodes[r.bays[0].card];
        assert_eq!((head.label.as_str(), head.text.as_str()), ("P", "Runs the agents."));
        let live = live(&r, "/projects/p");
        assert_eq!((live.mark.clone(), live.place.as_str(), live.holds), (Some(Mark::Project("p".into())), "/srv/harness", true));
        assert_eq!(live.facts.iter().map(|f| f.says.as_str()).collect::<Vec<_>>(), ["1 working", "1 needs you", "3 threads"]);
        // The third rests, so it is counted and not drawn.
        assert_eq!(ids(&r), ["/projects/p", "/t/a", "/t/b"]);
        assert_eq!(r.tally, Tally { active: 2, needs: 1, all: 3, out: 0 });
        assert!(r.edges.is_empty(), "a bay holds its threads, so nothing joins them to it");
    }

    #[test]
    fn one_that_works_in_the_background_is_active_and_looks_its_own_way() {
        let r = room(&[project("p")], &[thread("a", "p"), thread("b", "p")], &[("a", Activity::Background)], Scope::Active, None, &|_| Reading::default());
        assert_eq!(ids(&r), ["/projects/p", "/t/a"]);
        assert_eq!(live(&r, "/t/a").life, Life::Behind);
        assert_eq!(live(&r, "/projects/p").facts[0].says, "1 working");
    }

    #[test]
    fn a_failure_is_news_for_an_hour_and_after_that_only_needs_you() {
        let old = Session { last_activity_at: Some(NOW - NEWS * 5), ..thread("old", "p") };
        let held = Session { held: true, last_activity_at: Some(NOW - NEWS * 5), ..thread("held", "p") };
        let all = [old, held, thread("new", "p")];
        let doing = [("old", Activity::Failed), ("held", Activity::Failed), ("new", Activity::Failed)];
        let show = |scope: Scope| ids(&room(&[project("p")], &all, &doing, scope, None, &|_| Reading::default())).iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(show(Scope::Active), ["/projects/p", "/t/held", "/t/new"]);
        assert_eq!(show(Scope::NeedsYou).len(), 4);
    }

    #[test]
    fn one_that_was_put_away_is_here_only_while_it_works() {
        let closed = |id: &str| Session { closed_at: Some(1), ..thread(id, "p") };
        let all = [closed("signal"), closed("done"), Session { hidden_at: Some(1), ..thread("hidden", "p") }, thread("open", "p")];
        let doing = [("signal", Activity::Running), ("done", Activity::Failed)];
        let show = |scope: Scope| ids(&room(&[project("p")], &all, &doing, scope, None, &|_| Reading::default())).iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(show(Scope::All), ["/projects/p", "/t/signal", "/t/open"]);
        assert_eq!(show(Scope::Active), ["/projects/p", "/t/signal"]);
        assert!(show(Scope::NeedsYou).is_empty());
    }

    #[test]
    fn one_that_works_for_another_brings_it_along_and_an_orphan_stands_by_itself() {
        let all = [thread("rests", "p"), child("ask", "rests", "p"), child("lost", "gone", "p"), thread("stray", "nowhere")];
        let r = room(&[project("p"), project("quiet")], &all, &[("ask", Activity::Running), ("lost", Activity::Running), ("stray", Activity::Running)], Scope::Active, None, &|_| Reading::default());
        assert_eq!(ids(&r), ["/projects/p", "/t/rests", "/t/ask", "/t/lost", "/projects/#other", "/t/stray"]);
        assert_eq!(r.edges.iter().map(|e| (e.from.as_str(), e.to.as_str())).collect::<Vec<_>>(), [("/t/rests", "/t/ask")]);
        assert_eq!(live(&r, "/t/rests").life, Life::Resting);
        assert_eq!(r.tally, Tally { active: 2, needs: 0, all: 3, out: 1 });
    }

    #[test]
    fn the_steps_of_a_workflow_hang_on_it() {
        let step = |id: &str| Session { child_kind: Some("workflow".into()), child_run_id: Some("r".into()), child_run_name: Some("Release".into()), ..child(id, "t", "p") };
        let all = [thread("t", "p"), step("lint"), step("tests"), step("ship")];
        let r = room(&[project("p")], &all, &[("t", Activity::Running), ("tests", Activity::Running)], Scope::Active, None, &|_| Reading::default());
        assert_eq!(ids(&r), ["/projects/p", "/t/t", "/t/t#run:r", "/t/tests"]);
        assert_eq!(live(&r, "/t/t#run:r").plan, Some((2, 3)));
        assert_eq!(["/t/t", "/t/t#run:r", "/t/tests"].map(|id| live(&r, id).level), [0, 1, 2]);
        assert_eq!(Route::parse("/t/t#run:r"), Route::Thread("t".into()), "a press on it leads to the thread it runs in");
    }

    #[test]
    fn those_with_no_thread_of_their_own_are_drawn_and_the_rest_counted() {
        let out = |n: usize| Out { id: format!("s{n}"), who: "explorer".into(), errand: format!("Look at {n}"), since: Some(1), run: (n == 0).then(|| "w".into()) };
        let read = |_: &Session| Reading { out: (0..11).map(out).collect(), flights: vec![Flight { id: "w".into(), name: "Audit".into(), done: 1, all: 4 }], ..Default::default() };
        let r = room(&[project("p")], &[thread("t", "p")], &[("t", Activity::Running)], Scope::Active, None, &read);
        assert_eq!(r.nodes.iter().filter(|n| n.kind.starts_with("Subagent \u{b7}")).count(), KIDS);
        assert!(r.edges.iter().any(|e| e.from == "/t/t#run:w" && e.to == "/t/t#s0"));
        assert_eq!(r.nodes.last().unwrap().label, "3 more at work");
        assert_eq!(r.tally.out, 11);
    }

    #[test]
    fn what_was_picked_stays_when_it_is_done() {
        let all = [thread("a", "p"), thread("b", "p")];
        let show = |picked: Option<Route>| ids(&room(&[project("p"), project("q")], &all, &[], Scope::Active, picked, &|_| Reading::default())).len();
        assert_eq!(show(None), 0);
        assert_eq!(show(Some(Route::Thread("a".into()))), 2);
        assert_eq!(show(Some(Route::Project("q".into()))), 1);
    }

    #[test]
    fn a_search_finds_a_thread_by_its_words_its_project_or_who_it_sent_out() {
        let all = [thread("fix login", "app"), thread("ship it", "app"), Session { title: "login tests".into(), ..child("kid", "ship it", "app") }, thread("fix docs", "site")];
        let find = |words: &str| ids(&looked(&[project("app"), project("site")], &all, &[], Scope::All, None, &|_| Reading::default(), Bays::Project, words, &["/projects/app"])).iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // The one that sent it comes along, and a fold does not hide what was looked for.
        assert_eq!(find("login"), ["/projects/app", "/t/fix login", "/t/ship it", "/t/kid"]);
        assert_eq!(find("site fix"), ["/projects/site", "/t/fix docs"]);
        assert!(find("nowhere").is_empty());
    }

    #[test]
    fn a_folded_bay_keeps_its_figures_and_the_one_that_was_picked() {
        let all = [thread("a", "p"), thread("b", "p")];
        let show = |scope: Scope, picked: Option<Route>| looked(&[project("p")], &all, &[("a", Activity::Waiting)], scope, picked, &|_| Reading::default(), Bays::Project, "", &["/projects/p"]);
        let shut = show(Scope::All, None);
        assert_eq!(ids(&shut), ["/projects/p"]);
        let head = live(&shut, "/projects/p");
        assert_eq!((head.folded, head.facts.len()), (Some(true), 2), "one needs you, and there are two");
        assert_eq!(ids(&show(Scope::All, Some(Route::Thread("b".into())))), ["/projects/p", "/t/b"]);
        let asked = show(Scope::NeedsYou, None);
        assert_eq!((ids(&asked), live(&asked, "/projects/p").folded), (vec!["/projects/p", "/t/a"], None));
    }

    #[test]
    fn bays_may_be_agents_and_a_card_then_says_its_project() {
        let by = |id: &str, project: &str, agent: &str| Session { agent_id: agent.into(), ..thread(id, project) };
        let all = [by("a", "p", "zed"), by("b", "q", "ace"), by("c", "q", "zed")];
        let r = looked(&[project("p"), project("q")], &all, &[], Scope::All, None, &|_| Reading::default(), Bays::Agent, "", &[]);
        assert_eq!(ids(&r), ["/graph/agent/ace", "/t/b", "/graph/agent/zed", "/t/a", "/t/c"]);
        assert_eq!(r.nodes[1].kind, "Q \u{b7} Model");
        assert_eq!(live(&r, "/graph/agent/zed").mark, Some(Mark::Agent("zed".into())));
        assert!(!matches!(Route::parse("/graph/agent/ace"), Route::Thread(_) | Route::Project(_)));
    }

    #[test]
    fn a_full_bay_keeps_those_at_work_and_the_newest() {
        let all: Vec<Session> = (0..THREADS + 3).map(|n| Session { created_at: n as i64, ..thread(&format!("t{n}"), "p") }).collect();
        let r = room(&[project("p")], &all, &[("t0", Activity::Running)], Scope::All, None, &|_| Reading::default());
        let shown = ids(&r);
        assert_eq!((shown.len(), shown[1], shown[2]), (THREADS + 1, "/t/t0", "/t/t4"));
        assert_eq!(live(&r, "/projects/p").facts.last().unwrap().says, "3 not shown");
    }

    #[test]
    fn a_thread_keeps_its_place_whatever_it_does() {
        let first = Session { created_at: 1, last_activity_at: Some(2), ..thread("first", "p") };
        let second = Session { created_at: 2, last_activity_at: Some(NOW), ..thread("second", "p") };
        let r = room(&[project("p")], &[second, first], &[], Scope::All, None, &|_| Reading::default());
        assert_eq!(ids(&r), ["/projects/p", "/t/first", "/t/second"]);
    }
}
