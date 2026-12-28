//! When a live turn's steps are let onto the page, and which of them are new to it. The queue is a
//! port of client/src/lib/arrival-queue.ts: calls that land together come in one beat apart, so each
//! has an entrance of its own. Only calls wait, nothing is reordered, and what was read back is not
//! news. Nothing here draws.

use crate::{
    fold::{Item, Kind, Role},
    groups::{Group, Part},
    transcript::Row,
};
use std::collections::{HashMap, HashSet};

/// Between two calls that landed together, and the least of it when many are waiting.
const BEAT: i64 = 240;
const LEAST: i64 = 120;
/// More than this waiting is a conversation catching up, not a burst.
const FLUSH: usize = 8;
/// How long something counts as new. Every movement of an arrival is over by then.
const NEW: i64 = 1_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArrivalVisibility {
    InView,
    ScrolledUp,
}

#[derive(Default)]
pub struct Arrivals {
    known: HashSet<String>,
    born: HashMap<String, i64>,
    last: i64,
    following: bool,
}

/// Words that have not begun are not drawn, so they have not come yet either.
fn blank(item: &Item) -> bool {
    matches!(&item.kind, Kind::Text { role: Role::Agent | Role::Thought, text, .. } if text.trim().is_empty())
}

fn beat(waiting: usize) -> i64 {
    (BEAT - (waiting as i64 - 1).max(0) * 30).max(LEAST)
}

impl Arrivals {
    /// How many of these may be drawn now, and in how many milliseconds to ask again. `following` is
    /// whether they come from a live connection; `paced` is whether calls take turns; `visibility` distinguishes
    /// new content in view from content arriving while the reader is scrolled up.
    pub fn admit(&mut self, items: &[Item], following: bool, paced: bool, visibility: ArrivalVisibility, now: i64) -> (usize, Option<u64>) {
        self.born.retain(|_, at| now - *at < NEW);
        // What came with the connection itself was missed, not awaited.
        let news = std::mem::replace(&mut self.following, following) && following;
        let first = items.iter().rposition(|i| self.known.contains(&i.id)).map_or(0, |n| n + 1);
        let coming: Vec<(usize, &Item)> = items.iter().enumerate().skip(first).filter(|(_, i)| !blank(i)).collect();
        if visibility == ArrivalVisibility::ScrolledUp {
            self.known.extend(coming.into_iter().map(|(_, i)| i.id.clone()));
            return (items.len(), None);
        }
        if !news || coming.len() > FLUSH {
            self.known.extend(coming.into_iter().map(|(_, i)| i.id.clone()));
            return (items.len(), None);
        }
        for (done, (n, item)) in coming.iter().enumerate() {
            if item.tool().is_some() {
                let next = self.last + beat(coming.len() - done);
                if paced && now < next {
                    return (*n, Some((next - now) as u64));
                }
                self.last = now;
            }
            self.known.insert(item.id.clone());
            self.born.insert(item.id.clone(), now);
        }
        (items.len(), None)
    }

    /// A line that stands for several steps is new when it was made for one that is.
    pub fn gather(&mut self, row: &Row, id: &str, items: &[Item], now: i64) {
        match row {
            Row::Group(g) => self.group(g, items, now),
            Row::Flow(steps) => self.holder(id, steps, items, now),
            _ => {}
        }
    }

    fn group(&mut self, g: &Group, items: &[Item], now: i64) {
        for part in &g.parts {
            if let Part::Group(inner) = part {
                self.group(inner, items, now);
            }
        }
        if !self.known.contains(&g.id) {
            self.holder(&g.id, &g.all(), items, now);
        }
    }

    fn holder(&mut self, id: &str, holds: &[usize], items: &[Item], now: i64) {
        if self.known.insert(id.to_string()) && holds.iter().any(|n| self.is_new(&items[*n].id)) {
            self.born.insert(id.to_string(), now);
        }
    }

    pub fn is_new(&self, id: &str) -> bool {
        self.born.contains_key(id)
    }

    /// Whether nothing in this row was on the page before.
    pub fn all_new(&self, row: &Row, items: &[Item]) -> bool {
        let new = |n: &usize| items.get(*n).is_some_and(|i| self.is_new(&i.id));
        !self.born.is_empty()
            && match row {
                Row::Item(n) => new(n),
                Row::Group(g) => g.all().iter().all(new),
                Row::Flow(steps) => steps.iter().all(new),
                _ => false,
            }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{fold::Thread, groups::Rules, transcript};
    use core::prelude::v1::test;
    use serde_json::json;

    fn thread(calls: &[&str]) -> Thread {
        let mut t = Thread::default();
        for id in calls {
            t.event(&json!({"ev": "update", "seq": 0, "at": 1, "update": {"sessionUpdate": "tool_call", "toolCallId": id, "title": "x", "kind": "read", "status": "completed"}}), 1, false);
        }
        t
    }

    fn say(t: &mut Thread, text: &str) {
        t.event(&json!({"ev": "update", "seq": 0, "at": 1, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}}), 1, false);
    }

    fn opened(t: &Thread) -> Arrivals {
        let mut a = Arrivals::default();
        a.admit(&t.items, true, true, ArrivalVisibility::InView, 0);
        a
    }

    #[test]
    fn what_was_read_back_is_not_new() {
        let t = thread(&["a", "b"]);
        let mut a = Arrivals::default();
        assert_eq!(a.admit(&t.items, false, true, ArrivalVisibility::InView, 1_000), (2, None));
        // Missed while the connection was away, and here by the time it is back.
        assert_eq!(a.admit(&thread(&["a", "b", "c"]).items, true, true, ArrivalVisibility::InView, 1_000), (3, None));
        assert!(["a", "b", "c"].iter().all(|id| !a.is_new(id)));
    }

    #[test]
    fn incoming_rows_while_scrolled_up_are_not_treated_as_in_view() {
        let mut a = Arrivals::default();
        a.admit(&thread(&["a"]).items, true, true, ArrivalVisibility::InView, 1_000);
        let t = thread(&["a", "b", "c"]);

        assert_eq!(a.admit(&t.items, true, true, ArrivalVisibility::ScrolledUp, 1_100), (3, None));
        assert!(!a.is_new("b") && !a.is_new("c"));

        let t = thread(&["a", "b", "c", "d"]);
        // What was passed over holds nothing back: the next one in sight comes at once.
        assert_eq!(a.admit(&t.items, true, true, ArrivalVisibility::InView, 1_100), (4, None));
        assert!(a.is_new("d"));
    }

    #[test]
    fn calls_that_land_together_come_in_a_beat_apart() {
        let mut a = opened(&thread(&["a"]));
        let t = thread(&["a", "b", "c"]);
        assert_eq!(a.admit(&t.items, true, true, ArrivalVisibility::InView, 1_000), (2, Some(BEAT as u64)));
        assert!(a.is_new("b") && !a.is_new("a") && !a.is_new("c"));
        assert_eq!(a.admit(&t.items, true, true, ArrivalVisibility::InView, 1_100), (2, Some(BEAT as u64 - 100)));
        assert_eq!(a.admit(&t.items, true, true, ArrivalVisibility::InView, 1_000 + BEAT), (3, None));
        assert!(a.is_new("c"));
        a.admit(&t.items, true, true, ArrivalVisibility::InView, 1_000 + BEAT + NEW);
        assert!(!a.is_new("c"));
    }

    #[test]
    fn words_wait_only_behind_a_call_that_waits() {
        let mut a = opened(&thread(&["a"]));
        let mut t = thread(&["a"]);
        say(&mut t, "one");
        assert_eq!(a.admit(&t.items, true, true, ArrivalVisibility::InView, 1_000), (2, None));
        let mut t = thread(&["a", "b", "c"]);
        say(&mut t, "two");
        let mut a = opened(&thread(&["a"]));
        assert_eq!(a.admit(&t.items, true, true, ArrivalVisibility::InView, 1_000).0, 2);
        assert!(!a.is_new(&t.items[3].id));
        // The turn is over: nobody waits any more.
        assert_eq!(a.admit(&t.items, true, false, ArrivalVisibility::InView, 1_001), (4, None));
    }

    #[test]
    fn a_backlog_is_let_in_whole() {
        let mut a = opened(&thread(&["a"]));
        let ids: Vec<String> = (0..FLUSH + 2).map(|n| n.to_string()).collect();
        let all: Vec<&str> = std::iter::once("a").chain(ids.iter().map(String::as_str)).collect();
        assert_eq!(a.admit(&thread(&all).items, true, true, ArrivalVisibility::InView, 1_000), (all.len(), None));
        assert!(!a.is_new("0"));
        assert!(beat(1) == BEAT && beat(4) < beat(2) && beat(100) == LEAST);
    }

    #[test]
    fn a_group_is_new_when_a_new_step_made_it() {
        let mut a = opened(&thread(&["a"]));
        let t = thread(&["a", "b"]);
        a.admit(&t.items, true, true, ArrivalVisibility::InView, 1_000);
        let rows = transcript::rows(&t, &t.items, &Rules::default());
        let [row] = &rows[..] else { panic!("not one row") };
        a.gather(&row.row, &row.id, &t.items, 1_000);
        assert!(a.is_new(&row.id) && !a.all_new(&row.row, &t.items));
    }
}
