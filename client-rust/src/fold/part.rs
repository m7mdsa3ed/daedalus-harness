//! A conversation of which only the newest part is held. The server says where it can be cut and what the part
//! has to be told of what came before it; each page of that is folded by itself and put above what is here, so
//! nothing on screen is folded again. As client/src/lib/store/part.ts does it.
//!
//! What is drawn or needed here though it began before the part is **borrowed**: the message a turn is
//! answering, a call that still runs, the child whose steps these are. It stands at the head of the items until
//! the page with the real one is here, and then goes to its place with all it has become since.

use super::*;
use std::collections::HashSet;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Part {
    /// Where it begins in the server's log.
    pub from: i64,
    /// How long the turns before it took.
    pub duration_ms: i64,
    pub tool_duration_ms: i64,
    /// The page before it is on its way, or why it did not come.
    pub loading: bool,
    pub error: Option<String>,
}

impl Thread {
    /// What stands before a replay: the table of contents, and what the part that follows has to be told.
    pub fn begin(&mut self, attached: &Value, now: i64) {
        if attached["turns"].is_array() {
            self.turns = read_list(&attached["turns"]);
        }
        let (window, from) = (&attached["window"], attached["from"].as_i64().unwrap_or(0));
        if from <= 0 || !window.is_object() {
            return;
        }
        self.borrow_from(&window["head"], now);
        let ms = |key: &str| window[key].as_f64().unwrap_or(0.) as i64;
        self.part = Some(Part { from, duration_ms: ms("durationMs"), tool_duration_ms: ms("toolDurationMs"), ..Default::default() });
        self.usage = window["usage"].is_object().then(|| read(&window["usage"]));
    }

    fn borrow_from(&mut self, head: &Value, now: i64) {
        for said in head.as_array().into_iter().flatten() {
            self.event(said, now, true);
        }
        self.items.iter_mut().for_each(|i| i.borrowed = true);
    }

    /// Where in the log what is held begins. 0 is all of it.
    pub fn begins_at(&self) -> i64 {
        self.part.as_ref().map_or(0, |p| p.from)
    }

    /// How many messages it was sent, with those that are not here.
    pub fn requests(&self) -> usize {
        let from = self.begins_at();
        let here = self.items.iter().filter(|i| !i.borrowed && i.parent_id.is_none() && matches!(&i.kind, Kind::Text { role: Role::User, .. })).count();
        here + self.turns.iter().filter(|t| t.seq < from).count()
    }

    /// Put the page that ends where this part begins above it.
    pub fn join(&mut self, page: &Value, now: i64) {
        let Some(part) = self.part.take() else { return };
        // It goes on with the names this one gives, so that no two rows have the same.
        let mut older = Thread { seq: self.seq, ..Default::default() };
        older.borrow_from(&page["head"], now);
        for frame in page["frames"].as_array().into_iter().flatten() {
            older.event(frame, now, true);
        }
        // What this part has not heard of again was over when its turn was.
        older.settle_tools();
        self.seq = older.seq;

        let mut there = older.items;
        let places: HashMap<String, usize> = there.iter().enumerate().map(|(n, i)| (i.id.clone(), n)).collect();
        let (mut left, mut rest) = (Vec::new(), Vec::new());
        for item in std::mem::take(&mut self.items) {
            match places.get(&item.id).copied().or_else(|| same_words(&there, &item)) {
                // Still borrowed when the page only borrowed it too.
                Some(n) => there[n] = Item { borrowed: there[n].borrowed, ..joined(&there[n], item) },
                None if item.borrowed => left.push(item),
                None => rest.push(item),
            }
        }
        let (borrowed, mut own): (Vec<Item>, Vec<Item>) = there.into_iter().partition(|i| i.borrowed);
        sew(&mut own, &mut rest);
        self.items = left.into_iter().chain(borrowed).chain(own).chain(rest).collect();

        let (mut spent, mut in_tools) = (0, 0);
        for (turn, facts) in older.turn_facts {
            spent += facts.duration_ms.unwrap_or(0);
            in_tools += facts.tool_duration_ms.unwrap_or(0);
            self.turn_facts.entry(turn).or_insert(facts);
        }
        let known: HashSet<String> = self.calls.iter().filter_map(|c| text(&c["callId"])).collect();
        let before = older.calls.into_iter().filter(|c| text(&c["callId"]).is_none_or(|id| !known.contains(&id)));
        self.calls = before.chain(std::mem::take(&mut self.calls)).collect();

        let from = page["from"].as_i64().unwrap_or(0);
        if from > 0 {
            self.part = Some(Part { from, duration_ms: (part.duration_ms - spent).max(0), tool_duration_ms: (part.tool_duration_ms - in_tools).max(0), ..Default::default() });
        } else {
            self.items.iter_mut().for_each(|i| i.borrowed = false);
        }
        self.index();
        self.shape += 1;
        self.told += 1;
    }
}

/// Where the page has the message that is borrowed here. Words have no name of their own: they are the last
/// their speaker said there.
fn same_words(page: &[Item], item: &Item) -> Option<usize> {
    let Kind::Text { role, turn_id, .. } = &item.kind else { return None };
    if !item.borrowed {
        return None;
    }
    page.iter().rposition(|other| other.parent_id == item.parent_id && matches!(&other.kind, Kind::Text { role: r, turn_id: t, .. } if r == role && t == turn_id))
}

/// The real one, and all it has become since. It keeps the name it is on screen by.
fn joined(real: &Item, mut now: Item) -> Item {
    now.rev += real.rev + 1;
    now.parent_id = now.parent_id.or_else(|| real.parent_id.clone());
    match (&real.kind, &mut now.kind) {
        (Kind::Tool(was), Kind::Tool(tool)) => {
            let was: &Tool = was;
            let tool: &mut Tool = tool;
            if tool.title.is_empty() {
                tool.title = was.title.clone();
            }
            tool.name = tool.name.take().or_else(|| was.name.clone());
            tool.kind = tool.kind.take().or_else(|| was.kind.clone());
            for (slot, was) in [(&mut tool.raw_input, &was.raw_input), (&mut tool.raw_output, &was.raw_output)] {
                if slot.is_null() {
                    *slot = was.clone();
                }
            }
            for (slot, was) in [(&mut tool.content, &was.content), (&mut tool.locations, &was.locations)] {
                if slot.is_empty() {
                    *slot = was.clone();
                }
            }
            let mut meta = was.meta.clone();
            merge_meta(&mut meta, &tool.meta);
            tool.meta = meta;
            tool.terminal = match (&was.terminal, tool.terminal.take()) {
                (Some(was), Some(mut held)) => {
                    if !held.data.starts_with(&was.data) {
                        held.data.insert_str(0, &was.data);
                    }
                    Some(held)
                }
                (was, held) => held.or_else(|| was.clone()),
            };
            now.ended_at = now.ended_at.or(real.ended_at);
            (now.started_at, now.at) = (real.started_at, real.at);
        }
        (Kind::AsyncTask { progress: was, .. }, Kind::AsyncTask { progress, .. }) if progress.is_empty() => *progress = was.clone(),
        (Kind::Compaction { summary: was, .. }, Kind::Compaction { summary, .. }) if summary.is_empty() => *summary = was.clone(),
        _ => {}
    }
    now
}

/// The first thing each speaker says after the seam, as it is with what they said before it: a child is not
/// waited for, so its paragraph may have been cut in two, and a thought began when the step before it ended.
fn sew(page: &mut [Item], rest: &mut Vec<Item>) {
    let mut met: HashSet<Option<String>> = HashSet::new();
    rest.retain_mut(|item| {
        if !met.insert(item.parent_id.clone()) {
            return true;
        }
        let Some(said) = page.iter_mut().rev().find(|other| other.parent_id == item.parent_id) else { return true };
        let (role, more) = match &item.kind {
            Kind::Text { role, text, .. } if matches!(role, Role::Agent | Role::Thought) => (*role, text),
            _ => return true,
        };
        if let Kind::Text { role: held, text, .. } = &mut said.kind {
            if *held == role {
                text.push_str(more);
                said.ended_at = item.ended_at.or(said.ended_at);
                said.rev += item.rev + 1;
                said.id = item.id.clone();
                return false;
            }
        }
        if let (Role::Thought, None, Some(at)) = (role, item.started_at, item.at) {
            item.started_at = [said.ended_at, said.at, said.started_at].into_iter().flatten().find(|t| *t <= at);
        }
        true
    });
}
