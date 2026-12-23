//! A signal read top to bottom, as a person would say it: each trigger, then the steps it reaches
//! in order, every branch named and indented under the step that makes it, and a loop said as "back
//! to step N" instead of drawn.

use super::{
    meta::{self, name_of},
    model::{Types, list, node, nodes, port_of, text},
    readable,
    structure::{Section, sections},
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, PartialEq)]
pub enum Line {
    /// What starts runs, or what breaks into one. The first is "trigger", "interrupt" or "handler".
    Start { kind: &'static str, id: String, title: String, text: String },
    Step { id: String, number: usize, title: String, text: String, notes: String, kind: String },
    /// One way out of the step above it.
    Branch { id: String, label: String, error: bool },
    /// The flow goes on at a step already listed: a loop, or two branches meeting.
    Jump { id: String, number: usize, title: String, back: bool },
    /// Ways out that lead nowhere. None are named for a step's one plain way out.
    Stop { id: String, ports: Vec<String> },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Placed {
    pub depth: usize,
    pub line: Line,
}

struct Walk<'a> {
    def: &'a Value,
    types: &'a Types,
    lines: Vec<Placed>,
    numbers: HashMap<&'a str, usize>,
    open: HashSet<&'a str>,
}

impl<'a> Walk<'a> {
    fn say(&mut self, depth: usize, line: Line) {
        self.lines.push(Placed { depth, line });
    }

    fn walk(&mut self, start: &str, depth: usize) {
        // Every step of this chain stays on the path until it ends: a link from its tail to its head is a loop.
        let mut chain = Vec::new();
        self.follow(start, depth, &mut chain);
        for id in chain {
            self.open.remove(id);
        }
    }

    fn follow(&mut self, start: &str, depth: usize, chain: &mut Vec<&'a str>) {
        let mut at = node(self.def, start).filter(|n| n["type"] != "note");
        // A run of steps with one way out stays at one depth; only a real branch indents.
        while let Some(n) = at {
            let id = text(n, "id");
            let info = self.types.of(n);
            let title = name_of(n, info);
            if let Some(number) = self.numbers.get(id).copied() {
                let back = self.open.contains(id);
                self.say(depth, Line::Jump { id: id.into(), number, title, back });
                return;
            }
            let number = self.numbers.len() + 1;
            self.numbers.insert(id, number);
            self.open.insert(id);
            chain.push(id);
            self.say(depth, Line::Step { id: id.into(), number, title, text: readable::step(n, info).unwrap_or_default(), notes: text(n, "notes").trim().into(), kind: meta::kind_of(n, info) });
            let edges: Vec<&Value> = list(self.def, "edges").iter().filter(|e| e["source"] == id).collect();
            let ports = meta::ports(n, info);
            // The ways out the card draws, then any link from one it does not.
            let mut ways: Vec<(String, String, Option<&Value>)> = ports.iter().map(|p| (p.id.clone(), p.name(), edges.iter().find(|e| port_of(e) == p.id).copied())).collect();
            ways.extend(edges.iter().filter(|e| !ports.iter().any(|p| p.id == port_of(e))).map(|e| (port_of(e).to_string(), port_of(e).replace('_', " "), Some(*e))));
            let (linked, loose): (Vec<_>, Vec<_>) = ways.into_iter().partition(|w| w.2.is_some());
            // An error with nowhere to go fails the run, as every step's does: not worth saying each time.
            let loose: Vec<_> = loose.into_iter().filter(|w| w.0 != "error").collect();
            if !loose.is_empty() {
                let plain = loose.len() == 1 && loose[0].0 == "out";
                self.say(depth + 1, Line::Stop { id: id.into(), ports: if plain { Vec::new() } else { loose.into_iter().map(|w| w.1).collect() } });
            }
            let said = |(port, name, edge): &(String, String, Option<&Value>)| match edge.map_or("", |e| text(e, "label")) {
                "" => name.clone(),
                label if port == "out" => label.into(),
                label => format!("{name}: {label}"),
            };
            let branch = |way: &(String, String, Option<&Value>)| Line::Branch { id: id.into(), label: said(way), error: way.0 == "error" };
            if let [only] = linked.as_slice() {
                let edge = only.2.unwrap_or(&Value::Null);
                if !text(edge, "label").is_empty() || only.0 != "out" {
                    self.say(depth + 1, branch(only));
                }
                at = node(self.def, text(edge, "target")).filter(|n| n["type"] != "note");
                continue;
            }
            for way in &linked {
                self.say(depth + 1, branch(way));
                self.walk(way.2.map_or("", |e| text(e, "target")), depth + 2);
            }
            return;
        }
    }
}

pub fn build(def: &Value, types: &Types) -> Vec<Placed> {
    let mut w = Walk { def, types, lines: Vec::new(), numbers: HashMap::new(), open: HashSet::new() };
    let title_of = |id: &str| node(def, id).map_or(id.to_string(), |n| name_of(n, types.of(n)));
    let first = super::model::entry_of(def).or_else(|| nodes(def).iter().find(|n| n["type"] != "note").map(|n| text(n, "id").to_string()));
    for t in list(def, "triggers") {
        let title = match text(t, "type") {
            "manual" => "Started by hand",
            "webhook" => "Webhook",
            "event" => "Event",
            "schedule" => "Schedule",
            _ => "Poll",
        };
        w.say(0, Line::Start { kind: "trigger", id: text(t, "id").into(), title: title.into(), text: readable::trigger(t).unwrap_or_default() });
        if let Some(entry) = t["entry"].as_str().map(str::to_string).or_else(|| first.clone()) {
            w.walk(&entry, 1);
        }
    }
    if let Some(first) = first.filter(|_| list(def, "triggers").is_empty()) {
        w.walk(&first, 0);
    }
    let event_of = |v: &Value| readable::event(text(v, "event")).unwrap_or_else(|| format!("\"{}\"", text(v, "event")));
    for i in list(def, "interrupts") {
        let raw = text(i, "when");
        let when = readable::expr(raw).map(|w| format!(", only if {w}")).unwrap_or_else(|| if raw.is_empty() { String::new() } else { format!(" ({raw})") });
        let goto = text(i, "goto");
        let does = if i["action"] == "cancel" { "the run is cancelled, wherever it is".into() } else { format!("the run jumps to {}, wherever it is", title_of(goto)) };
        w.say(0, Line::Start { kind: "interrupt", id: text(i, "id").into(), title: "Interrupt".into(), text: format!("When {} arrives{when}: {does}", event_of(i)) });
        if i["action"] == "goto" && !goto.is_empty() {
            w.walk(goto, 1);
        }
    }
    for h in list(def, "on") {
        let steps: Vec<String> = list(h, "steps").iter().map(|s| Some(text(s, "name")).filter(|n| !n.is_empty()).or_else(|| types.of(s)?["label"].as_str()).unwrap_or(text(s, "id")).to_string()).collect();
        w.say(0, Line::Start { kind: "handler", id: text(h, "id").into(), title: "Handler".into(), text: format!("When {} arrives the run stays where it is and does: {}", event_of(h), steps.join(", then ")) });
    }
    // What nothing reaches is still part of the draft.
    for n in nodes(def).iter().filter(|n| n["type"] != "note") {
        if !w.numbers.contains_key(text(n, "id")) {
            w.walk(text(n, "id"), 0);
        }
    }
    w.lines
}

#[derive(Clone, Debug, PartialEq)]
pub struct Group {
    pub id: String,
    /// Whether how many steps it holds is worth saying.
    pub counted: bool,
    pub title: String,
    pub section: Option<Section>,
    pub lines: Vec<Placed>,
}

/// The outline under its sections. The lines and their numbers are the walk's, untouched: a section
/// reads 2, 3, 7 when the flow leaves it and comes back. Nothing when the signal has no sections.
pub fn groups(lines: &[Placed], def: &Value) -> Option<Vec<Group>> {
    let sections = sections(def);
    if sections.is_empty() {
        return None;
    }
    let group_of = |id: &str| node(def, id).and_then(|n| n["section"].as_str()).filter(|s| sections.iter().any(|x| x.id == *s)).map_or("steps".to_string(), |s| format!("section:{s}"));
    let mut buckets: HashMap<String, Vec<Placed>> = HashMap::new();
    let mut current = "starts".to_string();
    for placed in lines {
        match &placed.line {
            Line::Start { kind: "trigger", .. } => current = "starts".into(),
            Line::Start { .. } => current = "events".into(),
            Line::Step { id, .. } | Line::Branch { id, .. } | Line::Stop { id, .. } => current = group_of(id),
            // It carries on from the line above it: its step is where it points, not where it is.
            Line::Jump { .. } => {}
        }
        buckets.entry(current.clone()).or_default().push(placed.clone());
    }
    let mut group = |id: String, counted: bool, title: &str, section: Option<Section>| {
        let mut lines = buckets.remove(&id)?;
        let base = lines.iter().map(|l| l.depth).min().unwrap_or(0);
        lines.iter_mut().for_each(|l| l.depth -= base);
        Some(Group { id, counted, title: title.into(), section, lines })
    };
    let mut out: Vec<Group> = group("starts".into(), false, "Starts", None).into_iter().collect();
    out.extend(sections.into_iter().filter_map(|s| group(format!("section:{}", s.id), true, &s.title.clone(), Some(s))));
    out.extend(group("steps".into(), true, "No section", None));
    out.extend(group("events".into(), false, "Events", None));
    Some(out)
}

pub fn stop_text(ports: &[String]) -> String {
    if ports.is_empty() { "the run ends here".into() } else { format!("not connected: {} - the run ends there", ports.join(", ")) }
}

/// The outline as plain text, for a review or a document.
pub fn as_text(lines: &[Placed]) -> String {
    let line = |Placed { depth, line }: &Placed| {
        let pad = "  ".repeat(*depth);
        match line {
            Line::Start { title, text, .. } => format!("{pad}{title}: {text}"),
            Line::Step { number, title, text, notes, .. } => {
                let said = if text.is_empty() { String::new() } else { format!(" - {text}") };
                let notes = if notes.is_empty() { String::new() } else { format!("\n{pad}   {notes}") };
                format!("{pad}{number}. {title}{said}{notes}")
            }
            Line::Branch { label, .. } => format!("{pad}{label}:"),
            Line::Jump { number, title, back, .. } => format!("{pad}{} {number}. {title}", if *back { "back to" } else { "continue at" }),
            Line::Stop { ports, .. } => format!("{pad}({})", stop_text(ports)),
        }
    };
    lines.iter().map(line).collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn types() -> Types {
        let t = |t: &str, ports: Value, label: &str| json!({"type": t, "category": "flow", "label": label, "fields": [], "ports": ports});
        Types::new(vec![t("step", json!([{"id": "out"}]), "Step"), t("if", json!([{"id": "true", "label": "yes"}, {"id": "false", "label": "no"}]), "If"), t("route", json!([{"id": "answered"}, {"id": "no_answer"}, {"id": "busy"}]), "Route")])
    }
    fn n(id: &str, kind: &str) -> Value {
        json!({"id": id, "type": kind, "name": id.to_uppercase(), "config": {}})
    }
    fn e(from: &str, to: &str, port: &str, label: &str) -> Value {
        json!({"id": format!("{from}-{port}-{to}"), "source": from, "target": to, "sourcePort": port, "label": label})
    }
    fn shape(lines: &[Placed]) -> Vec<String> {
        lines
            .iter()
            .map(|p| {
                let said = match &p.line {
                    Line::Step { number, id, .. } => format!("step {number}:{id}"),
                    Line::Jump { back, number, .. } => format!("jump {}:{number}", if *back { "back" } else { "on" }),
                    Line::Branch { label, .. } => format!("branch {label}"),
                    Line::Stop { ports, .. } => format!("stop {}", ports.join("|")),
                    Line::Start { kind, id, .. } => format!("{kind} {id}"),
                };
                format!("{} {said}", p.depth).trim_end().to_string()
            })
            .collect()
    }
    fn read(nodes: Vec<Value>, edges: Vec<Value>, triggers: Value) -> (Value, Vec<Placed>) {
        let def = json!({"nodes": nodes, "edges": edges, "triggers": triggers});
        let lines = build(&def, &types());
        (def, lines)
    }
    fn manual() -> Value {
        json!([{"id": "t", "type": "manual"}])
    }

    #[test]
    fn a_chain_stays_at_one_depth() {
        let (_, l) = read(vec![n("a", "step"), n("b", "step"), n("c", "step")], vec![e("a", "b", "out", ""), e("b", "c", "out", "")], manual());
        assert_eq!(shape(&l), ["0 trigger t", "1 step 1:a", "1 step 2:b", "1 step 3:c", "2 stop"]);
        let (_, l) = read(vec![n("a", "step"), n("b", "step")], vec![e("a", "b", "out", "once loaded")], manual());
        assert_eq!(&shape(&l)[1..4], ["1 step 1:a", "2 branch once loaded", "1 step 2:b"]);
    }

    #[test]
    fn a_loop_goes_back_and_two_branches_meet() {
        let nodes = vec![n("wait", "step"), n("call", "step"), n("route", "route"), n("book", "step"), n("retry", "step"), n("note", "note")];
        let edges = vec![e("wait", "call", "out", ""), e("call", "route", "out", ""), e("route", "book", "answered", "they picked up"), e("route", "retry", "no_answer", ""), e("retry", "wait", "out", "")];
        let (_, l) = read(nodes, edges, json!([{"id": "t", "type": "event", "event": "lead.assigned"}]));
        assert_eq!(shape(&l), ["0 trigger t", "1 step 1:wait", "1 step 2:call", "1 step 3:route", "2 stop busy", "2 branch answered: they picked up", "3 step 4:book", "4 stop", "2 branch no answer", "3 step 5:retry", "3 jump back:1"]);
        let said = as_text(&l);
        let said: Vec<&str> = said.lines().collect();
        assert_eq!((said[4], said[5], said[10]), ("    (not connected: busy - the run ends there)", "    answered: they picked up:", "      back to 1. WAIT"));
        let (_, l) = read(vec![n("ask", "if"), n("yes", "step"), n("no", "step"), n("done", "step")], vec![e("ask", "yes", "true", ""), e("ask", "no", "false", ""), e("yes", "done", "out", ""), e("no", "done", "out", "")], manual());
        assert_eq!(shape(&l), ["0 trigger t", "1 step 1:ask", "2 branch yes", "3 step 2:yes", "3 step 3:done", "4 stop", "2 branch no", "3 step 4:no", "3 jump on:3"]);
    }

    #[test]
    fn an_error_is_a_branch_and_an_unlinked_one_is_not_a_dead_end() {
        let failing = |id: &str| super::super::model::with(n(id, "step"), "onError", Some(json!("continue")));
        let (_, l) = read(vec![failing("a"), n("b", "step"), failing("c")], vec![e("a", "b", "error", ""), e("b", "c", "out", "")], manual());
        assert_eq!(shape(&l), ["0 trigger t", "1 step 1:a", "2 stop", "2 branch error", "1 step 2:b", "1 step 3:c", "2 stop"]);
        assert!(matches!(l[3].line, Line::Branch { error: true, .. }));
    }

    #[test]
    fn every_step_is_listed_whatever_reaches_it() {
        let (_, l) = read(vec![n("a", "step"), n("b", "step"), n("orphan", "step")], vec![e("a", "b", "out", "")], json!([{"id": "t1", "type": "manual"}, {"id": "t2", "type": "webhook", "entry": "b"}]));
        assert_eq!(shape(&l), ["0 trigger t1", "1 step 1:a", "1 step 2:b", "2 stop", "0 trigger t2", "1 jump on:2", "0 step 3:orphan", "1 stop"]);
        let (_, l) = read(vec![n("a", "step"), n("b", "step")], vec![e("a", "b", "out", "")], json!([]));
        assert_eq!(shape(&l), ["0 step 1:a", "0 step 2:b", "1 stop"]);
        let mut def = json!({"nodes": [n("a", "step"), n("handoff", "step")], "edges": [], "triggers": manual()});
        def["interrupts"] = json!([{"id": "i1", "event": "lead.owner_changed", "action": "goto", "goto": "handoff"}, {"id": "i2", "event": "lead.closed", "action": "cancel"}]);
        def["on"] = json!([{"id": "h1", "event": "lead.updated", "steps": [n("x", "step"), n("y", "step")]}]);
        let l = build(&def, &types());
        assert_eq!(shape(&l), ["0 trigger t", "1 step 1:a", "2 stop", "0 interrupt i1", "1 step 2:handoff", "2 stop", "0 interrupt i2", "0 handler h1"]);
        let said = as_text(&l);
        assert!(said.contains("jumps to HANDOFF, wherever it is\n") && said.contains("is cancelled, wherever it is\n") && said.ends_with("does: X, then Y"));
    }

    #[test]
    fn under_sections_every_line_stays_with_its_step() {
        let of = |id: &str, kind: &str, section: &str| super::super::model::with(n(id, kind), "section", Some(json!(section)));
        let (mut def, l) = read(vec![of("ask", "if", "one"), of("yes", "step", "two"), of("no", "step", "one"), n("done", "step"), of("ghost", "step", "gone")], vec![e("ask", "yes", "true", ""), e("ask", "no", "false", ""), e("yes", "done", "out", ""), e("no", "done", "out", "")], manual());
        assert_eq!(groups(&l, &def), None);
        def["interrupts"] = json!([{"id": "i", "event": "x", "action": "cancel"}]);
        def["sections"] = json!([{"id": "one", "title": "One"}, {"id": "two", "title": "Two"}, {"id": "empty", "title": "Empty"}]);
        let l = build(&def, &types());
        let g = groups(&l, &def).unwrap();
        assert_eq!(g.iter().map(|g| (g.id.as_str(), g.title.as_str())).collect::<Vec<_>>(), [("starts", "Starts"), ("section:one", "One"), ("section:two", "Two"), ("steps", "No section"), ("events", "Events")]);
        assert_eq!(shape(&g[1].lines), ["0 step 1:ask", "1 branch yes", "1 branch no", "2 step 4:no", "2 jump on:3"]);
        assert_eq!(shape(&g[2].lines), ["0 step 2:yes"]);
        assert_eq!(shape(&g[3].lines), ["3 step 3:done", "4 stop", "0 step 5:ghost", "1 stop"]);
        assert_eq!(g.iter().map(|g| g.lines.len()).sum::<usize>(), l.len(), "no line is dropped or listed twice");
    }

    #[test]
    fn a_note_is_said_under_its_step() {
        let (_, l) = read(vec![super::super::model::with(n("a", "step"), "notes", Some(json!(" Why it is here. ")))], vec![], json!([]));
        assert_eq!(as_text(&l), "1. A\n   Why it is here.\n  (the run ends here)");
        assert_eq!(stop_text(&["busy".into(), "no answer".into()]), "not connected: busy, no answer - the run ends there");
    }
}
