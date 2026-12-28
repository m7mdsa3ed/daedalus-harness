//! Which steps are drawn together. A port of the folds in client/src/lib/transcript-rows.ts and
//! client/src/lib/tool-batches.ts: nothing here draws, and no item is changed by it.

use crate::{
    fold::{Item, Kind, Role, vendor},
    tools,
    transcript::Row,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sort {
    /// Calls that followed one another.
    Run,
    /// The calls of one reply, made side by side.
    Batch,
    /// A program and the calls it made.
    Script,
    /// Everything done between two things said.
    Work,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Part {
    Step(usize),
    Group(Group),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Group {
    pub id: String,
    pub sort: Sort,
    /// The program itself, for a script.
    pub head: Option<usize>,
    pub parts: Vec<Part>,
}

impl Group {
    /// Every row it stands for, its own head and what is in the groups inside it.
    pub fn all(&self) -> Vec<usize> {
        let inner = self.parts.iter().flat_map(|p| match p {
            Part::Step(n) => vec![*n],
            Part::Group(g) => g.all(),
        });
        self.head.into_iter().chain(inner).collect()
    }

    /// Whether it is the group of this id, or that one is inside it.
    pub fn holds(&self, id: &str) -> bool {
        self.id == id || self.parts.iter().any(|p| matches!(p, Part::Group(g) if g.holds(id)))
    }

    /// The calls it stands for one for one, as its own steps: a script inside it is the one
    /// step the agent made, however many calls the script made.
    pub fn calls(&self, items: &[Item]) -> Vec<usize> {
        self.parts
            .iter()
            .flat_map(|p| match p {
                Part::Step(n) if items[*n].tool().is_some() => vec![*n],
                Part::Step(_) => Vec::new(),
                Part::Group(g) => g.head.map_or_else(|| g.calls(items), |head| vec![head]),
            })
            .collect()
    }

    /// The calls it did the work with, which is what its line counts: a script is no tool of its
    /// own, and the calls it made are.
    pub fn counted(&self, items: &[Item]) -> Vec<usize> {
        self.parts
            .iter()
            .flat_map(|p| match p {
                Part::Step(n) if items[*n].tool().is_some() => vec![*n],
                Part::Step(_) => Vec::new(),
                Part::Group(g) => g.counted(items),
            })
            .collect()
    }

    /// The steps its header draws a mark for while it is folded, thoughts included.
    pub fn marks(&self, items: &[Item]) -> Vec<usize> {
        self.parts
            .iter()
            .flat_map(|p| match p {
                Part::Step(n) if items[*n].tool().is_some() || thought(&items[*n]) => vec![*n],
                Part::Step(_) => Vec::new(),
                Part::Group(g) => g.head.map_or_else(|| g.calls(items), |head| vec![head]),
            })
            .collect()
    }
}

/// How this reader likes steps folded.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rules {
    /// Everything between two things said becomes one group.
    pub tools: bool,
    /// Only the same step several times in a row does.
    pub similar: bool,
    /// Prose between two calls rides inside their group.
    pub notes: bool,
    /// The calls of one reply are a group of their own.
    pub parallel: bool,
    /// Edits may fold: they are not being drawn open.
    pub edits: bool,
    /// Thinking is drawn as a step, so it can stand in a group.
    pub thoughts: bool,
    /// All the work is put away, leaving what was said.
    pub answers: bool,
    /// How close together two calls must start to have come from one reply, for an agent that does not say.
    pub burst: i64,
}

impl Default for Rules {
    fn default() -> Self {
        Self { tools: false, similar: true, notes: false, parallel: true, edits: true, thoughts: true, answers: false, burst: 250 }
    }
}

fn thought(item: &Item) -> bool {
    matches!(&item.kind, Kind::Text { role: Role::Thought, .. })
}

#[derive(Clone, Copy, PartialEq)]
enum Class {
    Call,
    Edit,
    Script,
    Thought,
    Setting,
    Note,
    Other,
}

fn class(row: &Row, items: &[Item]) -> Class {
    match row {
        Row::Item(n) => match &items[*n].kind {
            Kind::Tool(t) if tools::has_diff(t) || tools::kind(t) == "edit" => Class::Edit,
            Kind::Tool(_) => Class::Call,
            Kind::Text { role: Role::Thought, .. } => Class::Thought,
            Kind::Text { role: Role::Notice, config: true, .. } => Class::Setting,
            Kind::Text { role: Role::Agent, .. } => Class::Note,
            _ => Class::Other,
        },
        Row::Group(g) if g.sort == Sort::Script => Class::Script,
        _ => Class::Other,
    }
}

/// Which of the web's two acts a call is. One whose words have not come yet is neither.
fn web_act(web: &(Option<String>, Option<String>)) -> Option<&'static str> {
    match web {
        (Some(_), _) => Some("websearch"),
        (None, Some(_)) => Some("webfetch"),
        _ => None,
    }
}

/// What a call is another one of: its kind, and for an integration which one. A tool nobody has
/// taught the views about only matches its own name.
fn like(item: &Item) -> String {
    let Some(tool) = item.tool() else { return String::new() };
    if let Some(web) = tools::web(tool) {
        return web_act(&web).unwrap_or(tools::kind(tool)).into();
    }
    if let Some((server, ..)) = tools::mcp(tool) {
        return format!("mcp:{}", server.to_lowercase());
    }
    match tools::kind(tool) {
        "other" => format!("own:{}", tools::identity(tool).unwrap_or_else(|| item.id.clone())),
        kind => kind.into(),
    }
}

/// A plan, a checklist, a question: a card to stop at, never one of several.
fn stands_alone(item: &Item) -> bool {
    item.tool().is_some_and(|t| {
        matches!(
            tools::bare(t).as_str(),
            "todowrite" | "todo_write" | "write_todos" | "update_plan" | "plan_set" | "exitplanmode" | "exit_plan_mode" | "askuserquestion" | "ask_user" | "ask_user_question" | "reportfindings" | "report_findings" | "task" | "agent"
        )
    })
}

fn part(row: Row) -> Option<Part> {
    match row {
        Row::Item(n) => Some(Part::Step(n)),
        Row::Group(g) => Some(Part::Group(g)),
        _ => None,
    }
}

fn row(part: Part) -> Row {
    match part {
        Part::Step(n) => Row::Item(n),
        Part::Group(g) => Row::Group(g),
    }
}

fn first_id(part: &Part, items: &[Item]) -> String {
    match part {
        Part::Step(n) => items[*n].id.clone(),
        Part::Group(g) => g.id.clone(),
    }
}

fn group(sort: Sort, parts: Vec<Part>, items: &[Item]) -> Group {
    let kind = match sort { Sort::Run => "run", Sort::Batch => "batch", Sort::Script => "script", Sort::Work => "work" };
    Group { id: format!("{kind}-{}", first_id(&parts[0], items)), sort, head: None, parts }
}

/// The step a part stands for at its own level.
fn step(part: &Part) -> Option<usize> {
    match part {
        Part::Step(n) => Some(*n),
        Part::Group(g) => g.head,
    }
}

/// The runs of places in `parts` whose calls were asked for in one reply. The agent's own word
/// decides; without one, calls that start together or overlap do.
fn batches(parts: &[Part], items: &[Item], burst: i64) -> Vec<(usize, usize)> {
    struct Batch {
        from: usize,
        to: usize,
        start: i64,
        end: i64,
        step: Option<String>,
    }
    let mut out: Vec<Batch> = Vec::new();
    for (at, part) in parts.iter().enumerate() {
        let Some(item) = step(part).map(|n| &items[n]) else { continue };
        let (Some(tool), Some(start)) = (item.tool(), item.started_at) else { continue };
        let end = item.ended_at.unwrap_or(if tool.active() { i64::MAX } else { start });
        let step = vendor(&tool.meta, "daedalus")["stepId"].as_str().map(str::to_string);
        let joins = out.last().is_some_and(|last| match (&step, &last.step) {
            (Some(a), Some(b)) => a == b,
            _ => start - last.start <= burst || start < last.end,
        });
        match out.last_mut().filter(|_| joins) {
            Some(last) => (last.to, last.end) = (at, last.end.max(end)),
            None => out.push(Batch { from: at, to: at, start, end, step }),
        }
    }
    out.into_iter().filter(|b| b.to > b.from).map(|b| (b.from, b.to)).collect()
}

/// Consecutive calls that are the same step, folded.
fn by_kind(parts: Vec<Part>, items: &[Item]) -> Vec<Part> {
    fn flush(run: &mut Vec<Part>, out: &mut Vec<Part>, items: &[Item]) {
        let calls = run.iter().filter(|p| step(p).is_some_and(|n| items[n].tool().is_some())).count();
        let held = std::mem::take(run);
        if calls > 1 { out.push(Part::Group(group(Sort::Run, held, items))) } else { out.extend(held) }
    }
    let (mut out, mut run, mut key) = (Vec::new(), Vec::new(), None::<String>);
    for part in parts {
        let n = match &part {
            Part::Step(n) if !matches!(&items[*n].kind, Kind::Text { role: Role::Agent, .. }) => *n,
            // A script is a fold already, and a note stands between the runs it was written between.
            _ => {
                flush(&mut run, &mut out, items);
                key = None;
                out.push(part);
                continue;
            }
        };
        if items[n].tool().is_some() {
            let own = like(&items[n]);
            if key.as_ref().is_some_and(|k| *k != own) {
                flush(&mut run, &mut out, items);
            }
            key = Some(own);
        }
        run.push(part);
    }
    flush(&mut run, &mut out, items);
    out
}

fn stretch(parts: Vec<Part>, items: &[Item], rules: &Rules) -> Vec<Part> {
    let marks = if rules.parallel { batches(&parts, items, rules.burst) } else { Vec::new() };
    let mut out = Vec::new();
    let mut rest = parts;
    let mut done = 0;
    for (from, to) in marks {
        let mut tail = rest.split_off(from - done);
        out.extend(by_kind(std::mem::replace(&mut rest, Vec::new()), items));
        rest = tail.split_off(to + 1 - from);
        done = to + 1;
        let folded = by_kind(tail, items);
        // All of one kind, it is that run and the marked one at once.
        let parts = match <[Part; 1]>::try_from(folded) {
            Ok([Part::Group(g)]) if g.sort == Sort::Run => g.parts,
            Ok([one]) => vec![one],
            Err(many) => many,
        };
        out.push(Part::Group(group(Sort::Batch, parts, items)));
    }
    out.extend(by_kind(rest, items));
    out
}

/// A call that sends somebody out, which is never folded away: what it started goes on by itself.
fn sends(item: &Item) -> bool {
    item.tool().is_some_and(crate::tools::sends_out)
}

/// Every step between two things said, as one group.
fn by_stretch(rows: Vec<Row>, items: &[Item], rules: &Rules) -> Vec<Row> {
    let mut out: Vec<Row> = Vec::new();
    let mut held: Vec<Part> = Vec::new();
    // What came between two steps and has not been placed: inside if another call follows it, after if none does.
    let mut waiting: Vec<Part> = Vec::new();
    let mut stepped = false;
    let flush = |out: &mut Vec<Row>, held: &mut Vec<Part>, stepped: &mut bool| {
        let parts = std::mem::take(held);
        *stepped = false;
        let steps = parts.iter().filter(|p| step(p).is_some_and(|n| items[n].tool().is_some())).count();
        if steps < 2 {
            out.extend(parts.into_iter().map(row));
            return;
        }
        let id = format!("run-{}", first_id(&parts[0], items));
        match <[Part; 1]>::try_from(stretch(parts, items, rules)) {
            Ok([Part::Group(only)]) if only.sort != Sort::Script => out.push(Row::Group(only)),
            Ok([one]) => out.push(row(one)),
            Err(parts) => out.push(Row::Group(Group { id, sort: Sort::Run, head: None, parts })),
        }
    };
    for r in rows {
        let class = class(&r, items);
        match class {
            Class::Call | Class::Script | Class::Edit if (class != Class::Edit || rules.edits) && !matches!(&r, Row::Item(n) if sends(&items[*n])) => {
                if held.is_empty() {
                    out.extend(waiting.drain(..).map(row));
                }
                held.append(&mut waiting);
                held.extend(part(r));
                stepped = true;
            }
            Class::Thought if rules.thoughts && waiting.is_empty() => held.extend(part(r)),
            Class::Thought if rules.thoughts => waiting.extend(part(r)),
            Class::Setting => waiting.extend(part(r)),
            Class::Note if rules.notes && stepped => waiting.extend(part(r)),
            _ => {
                flush(&mut out, &mut held, &mut stepped);
                out.extend(waiting.drain(..).map(row));
                out.push(r);
            }
        }
    }
    flush(&mut out, &mut held, &mut stepped);
    out.extend(waiting.into_iter().map(row));
    out
}

/// The same step several times in a row, as one row. Everything else stays where it arrived.
fn by_likeness(rows: Vec<Row>, items: &[Item], rules: &Rules) -> Vec<Row> {
    let mut out: Vec<Row> = Vec::new();
    let mut run: Vec<Part> = Vec::new();
    let mut key: Option<String> = None;
    let mut waiting: Vec<Part> = Vec::new();
    let flush = |out: &mut Vec<Row>, run: &mut Vec<Part>, waiting: &mut Vec<Part>, key: &mut Option<String>| {
        let parts = std::mem::take(run);
        if parts.iter().filter(|p| step(p).is_some_and(|n| items[n].tool().is_some())).count() > 1 {
            out.push(Row::Group(group(Sort::Run, parts, items)));
        } else {
            out.extend(parts.into_iter().map(row));
        }
        out.extend(waiting.drain(..).map(row));
        *key = None;
    };
    for r in rows {
        let class = class(&r, items);
        let own = match &r {
            Row::Item(n) if class == Class::Call || (class == Class::Edit && rules.edits) => Some(&items[*n]).filter(|i| !stands_alone(i) && !sends(i)).map(like),
            _ => None,
        };
        match own {
            Some(own) if key.as_ref() == Some(&own) => {
                run.append(&mut waiting);
                run.extend(part(r));
            }
            Some(own) => {
                flush(&mut out, &mut run, &mut waiting, &mut key);
                run.extend(part(r));
                key = Some(own);
            }
            None if key.is_some() && (class == Class::Setting || (class == Class::Thought && rules.thoughts)) => waiting.extend(part(r)),
            None => {
                flush(&mut out, &mut run, &mut waiting, &mut key);
                out.push(r);
            }
        }
    }
    flush(&mut out, &mut run, &mut waiting, &mut key);
    out
}

/// The work between two things said, put away. Prose with more work after it is about that work.
fn put_away(rows: Vec<Row>, items: &[Item]) -> Vec<Row> {
    let said = |r: &Row| match r {
        Row::Item(n) => matches!(&items[*n].kind, Kind::Text { role: Role::User | Role::Agent | Role::Notice, .. } | Kind::Error { .. } | Kind::Shell { .. }),
        Row::Group(_) => false,
        _ => true,
    };
    let note = |r: &Row| matches!(r, Row::Item(n) if matches!(&items[*n].kind, Kind::Text { role: Role::Agent, .. }));
    let mut out: Vec<Row> = Vec::new();
    let mut held: Vec<Row> = Vec::new();
    let flush = |out: &mut Vec<Row>, held: &mut Vec<Row>| {
        // Prose at the end of the work is what the work was for.
        let last = held.iter().rposition(|r| !note(r)).map_or(0, |n| n + 1);
        let answer = held.split_off(last);
        let parts: Vec<Part> = held.drain(..).filter_map(part).collect();
        if !parts.is_empty() {
            out.push(Row::Group(group(Sort::Work, parts, items)));
        }
        out.extend(answer);
    };
    for r in rows {
        if said(&r) && !note(&r) {
            flush(&mut out, &mut held);
            out.push(r);
        } else {
            held.push(r);
        }
    }
    flush(&mut out, &mut held);
    out
}

/// Move each script's calls under it. A script that has made none yet is a group too, so the row
/// is the same one when the first arrives.
pub fn script(head: usize, calls: Vec<usize>, items: &[Item], rules: &Rules) -> Row {
    let id = format!("script-{}", items[head].id);
    let mut parts: Vec<Part> = calls.into_iter().map(Part::Step).collect();
    if rules.similar {
        let folded = by_kind(parts.clone(), items);
        // All of one kind, the fold would only say the header again.
        if folded.len() > 1 {
            parts = folded;
        }
    }
    Row::Group(Group { id, sort: Sort::Script, head: Some(head), parts })
}

pub fn fold(rows: Vec<Row>, items: &[Item], rules: &Rules) -> Vec<Row> {
    let rows = if rules.tools {
        by_stretch(rows, items, rules)
    } else if rules.similar {
        by_likeness(rows, items, rules)
    } else {
        rows
    };
    if rules.answers { put_away(rows, items) } else { rows }
}

/// "Reading 3 files", for one kind of step in a group.
#[derive(Clone, Debug, PartialEq)]
pub struct Tally {
    pub verb: String,
    pub count: usize,
    pub noun: &'static str,
    pub kind: String,
}

pub fn tally(calls: &[usize], items: &[Item]) -> Vec<Tally> {
    let mut out: Vec<(String, Tally)> = Vec::new();
    for item in calls.iter().map(|n| &items[*n]) {
        let Some(tool) = item.tool() else { continue };
        let web = tools::web(tool);
        // The harness's own tools are steps like any other: which operation it was is on their lines.
        let server = tools::mcp(tool).map(|(server, ..)| server).filter(|_| web.is_none() && tools::harness::harness(tool).is_none());
        let key = match (&web, &server) {
            (Some(web), _) => web_act(web).unwrap_or(tools::kind(tool)).to_string(),
            (None, Some(server)) => format!("mcp:{}", server.to_lowercase()),
            _ => tools::kind(tool).to_string(),
        };
        if let Some((_, held)) = out.iter_mut().find(|(k, _)| *k == key) {
            held.count += 1;
            continue;
        }
        let (verb, noun) = match key.as_str() {
            "read" => ("Reading", "file"),
            "edit" => ("Editing", "file"),
            "delete" => ("Deleting", "file"),
            "move" => ("Moving", "file"),
            "search" => ("Searching", "search"),
            "execute" => ("Running", "shell command"),
            "think" => ("Thinking", "thought"),
            "fetch" => ("Fetching", "fetch"),
            "switch_mode" => ("Switching mode", "mode change"),
            "websearch" => ("Searching the web", "time"),
            "webfetch" => ("Reading", "page"),
            _ => ("Running", "tool"),
        };
        let kind = match key.as_str() { "websearch" => "search", "webfetch" => "fetch", k if k.starts_with("mcp:") => "other", k => k }.to_string();
        let noun = if server.is_some() { "call" } else { noun };
        out.push((key, Tally { verb: server.map_or_else(|| verb.into(), |s| tools::words(&s)), count: 1, noun, kind }));
    }
    out.into_iter().map(|(_, t)| t).collect()
}

impl Tally {
    pub fn nouns(&self) -> String {
        match (self.count, self.noun) {
            (1, noun) => noun.into(),
            (_, "search") => "searches".into(),
            (_, "fetch") => "fetches".into(),
            (_, noun) => format!("{noun}s"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fold::Thread;
    use core::prelude::v1::test;
    use serde_json::{Value, json};

    fn items(updates: &[Value]) -> Thread {
        let mut t = Thread::default();
        for u in updates {
            t.event(&json!({"ev": "update", "seq": 0, "at": 1, "update": u}), 1, false);
        }
        t
    }
    fn call(id: &str, kind: &str, step: &str) -> Value {
        json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": "x y", "kind": kind, "status": "completed", "_meta": {"daedalus": {"stepId": step}}})
    }
    fn say(kind: &str, text: &str) -> Value {
        json!({"sessionUpdate": kind, "content": {"type": "text", "text": text}})
    }
    /// The shape of a fold: a step is its place, a group is a letter and what it holds.
    fn shape(rows: &[Row]) -> String {
        fn part(p: &Part) -> String {
            match p {
                Part::Step(n) => n.to_string(),
                Part::Group(g) => {
                    let mark = match g.sort { Sort::Run => "r", Sort::Batch => "b", Sort::Script => "s", Sort::Work => "w" };
                    format!("{mark}({})", g.parts.iter().map(part).collect::<Vec<_>>().join(" "))
                }
            }
        }
        rows.iter().map(|r| match r { Row::Item(n) => n.to_string(), Row::Group(g) => part(&Part::Group(g.clone())), _ => "?".into() }).collect::<Vec<_>>().join(" ")
    }
    fn folded(t: &Thread, rules: Rules) -> String {
        shape(&fold((0..t.items.len()).map(Row::Item).collect(), &t.items, &rules))
    }

    #[test]
    fn the_same_step_several_times_is_one_row() {
        let t = items(&[call("a", "read", "1"), call("b", "read", "1"), call("c", "execute", "1"), call("d", "read", "2"), say("agent_message_chunk", "Done."), call("e", "read", "3")]);
        assert_eq!(folded(&t, Rules::default()), "r(0 1) 2 3 4 5");
        assert_eq!(folded(&t, Rules { similar: false, ..Default::default() }), "0 1 2 3 4 5");
    }

    #[test]
    fn a_thought_between_two_of_the_same_is_inside_and_one_after_them_is_not() {
        let think = || say("agent_thought_chunk", "hm");
        let t = items(&[call("a", "read", "1"), think(), call("b", "read", "2"), think(), call("c", "execute", "3")]);
        assert_eq!(folded(&t, Rules::default()), "r(0 1 2) 3 4");
        assert_eq!(folded(&t, Rules { thoughts: false, ..Default::default() }), "0 1 2 3 4");
    }

    #[test]
    fn a_stretch_of_work_is_one_group_with_its_replies_marked() {
        let t = items(&[call("a", "read", "1"), call("b", "read", "1"), call("c", "search", "1"), call("d", "execute", "2"), say("agent_message_chunk", "Done.")]);
        let all = Rules { tools: true, ..Default::default() };
        assert_eq!(folded(&t, all), "r(b(r(0 1) 2) 3) 4");
        assert_eq!(folded(&t, Rules { parallel: false, ..all }), "r(r(0 1) 2 3) 4");
        // One reply and nothing else is its own row, not a group round it.
        let t = items(&[call("a", "read", "1"), call("b", "read", "1")]);
        assert_eq!(folded(&t, all), "b(0 1)");
    }

    #[test]
    fn a_note_rides_inside_only_when_asked_and_only_between_two_calls() {
        let t = items(&[call("a", "read", "1"), say("agent_message_chunk", "Next."), call("b", "execute", "2"), say("agent_message_chunk", "Done.")]);
        let all = Rules { tools: true, ..Default::default() };
        assert_eq!(folded(&t, all), "0 1 2 3");
        assert_eq!(folded(&t, Rules { notes: true, ..all }), "r(0 1 2) 3");
    }

    #[test]
    fn answers_only_puts_the_work_away_and_keeps_the_answer() {
        let mut t = Thread::default();
        t.push_user("Go", 1, None, false, Vec::new());
        for update in [call("a", "read", "1"), say("agent_message_chunk", "Next."), call("b", "execute", "2"), say("agent_message_chunk", "Done.")] {
            t.event(&json!({"ev": "update", "seq": 0, "at": 1, "update": update}), 1, false);
        }
        assert_eq!(folded(&t, Rules { answers: true, ..Default::default() }), "0 w(1 2 3) 4");
    }

    #[test]
    fn a_group_says_what_it_holds() {
        let t = items(&[call("a", "read", "1"), call("b", "read", "1"), call("c", "search", "1")]);
        let said: Vec<String> = tally(&[0, 1, 2], &t.items).iter().map(|s| format!("{} {} {}", s.verb, s.count, s.nouns())).collect();
        assert_eq!(said, ["Reading 2 files", "Searching 1 search"]);
    }

    #[test]
    fn a_group_counts_the_calls_a_script_made_and_not_the_script() {
        let script = |id: &str| json!({"sessionUpdate": "tool_call", "toolCallId": id, "name": "repl", "title": "repl", "status": "completed", "rawInput": {"code": "return 1"}});
        let t = items(&[script("s"), call("s:1", "read", "1"), call("s:2", "search", "1"), script("u"), call("u:1", "read", "1"), call("u:2", "read", "1")]);
        let group = |id: &str, head: usize, calls: &[usize]| Group { id: id.into(), sort: Sort::Script, head: Some(head), parts: calls.iter().copied().map(Part::Step).collect() };
        // Two scripts of one reply: the batch stands for the calls they made, not for themselves.
        let batch = Group { id: "batch-s".into(), sort: Sort::Batch, head: None, parts: vec![Part::Group(group("script-s", 0, &[1, 2])), Part::Group(group("script-u", 3, &[4, 5]))] };
        assert_eq!(batch.calls(&t.items), [0, 3]);
        let said: Vec<String> = tally(&batch.counted(&t.items), &t.items).iter().map(|s| format!("{} {} {}", s.verb, s.count, s.nouns())).collect();
        assert_eq!(said, ["Reading 3 files", "Searching 1 search"]);
    }

    #[test]
    fn the_harness_is_not_counted_as_an_integration() {
        let named = |id: &str, name: &str| json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": name, "kind": "other", "status": "completed"});
        let t = items(&[named("a", "mcp__harness__harness_help"), named("b", "mcp__harness__harness_run"), named("c", "mcp__knowledge__knowledge_search")]);
        let said: Vec<String> = tally(&[0, 1, 2], &t.items).iter().map(|s| format!("{} {} {}", s.verb, s.count, s.nouns())).collect();
        assert_eq!(said, ["Running 2 tools", "Knowledge 1 call"]);
        // A plan that was written is a card to stop at, as any checklist is.
        let t = items(&[named("a", "mcp__plan__plan_step"), named("b", "mcp__plan__plan_note"), named("c", "mcp__plan__plan_set")]);
        assert_eq!(folded(&t, Rules::default()), "r(0 1) 2");
    }
}
