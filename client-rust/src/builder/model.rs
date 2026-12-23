//! A signal's definition as the JSON it is, and the edits every surface makes to it. It is never
//! turned into structs: a field this client has not heard of has to survive being saved by it.

use serde_json::{Map, Value, json};
use std::{collections::HashSet, rc::Rc};

pub type Obj = Map<String, Value>;

/// The step types the server knows, in its order, by name.
#[derive(Clone, Default)]
pub struct Types(Rc<Vec<Value>>);

impl Types {
    pub fn new(list: Vec<Value>) -> Self {
        Self(Rc::new(list))
    }
    pub fn get(&self, kind: &str) -> Option<&Value> {
        self.0.iter().find(|t| t["type"] == kind)
    }
    pub fn of(&self, node: &Value) -> Option<&Value> {
        self.get(node["type"].as_str().unwrap_or_default())
    }
    pub fn iter(&self) -> impl Iterator<Item = &Value> {
        self.0.iter()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    /// Whether these are the very same ones, without reading them.
    pub fn same(&self, other: &Self) -> bool {
        Rc::ptr_eq(&self.0, &other.0)
    }
}

/// The text at a key, or nothing.
pub fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}

/// The list at a key, or an empty one.
pub fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map_or(&[], Vec::as_slice)
}

/// What JavaScript would call true.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// A number as JSON writes it: whole ones without a point.
pub fn number(n: f64) -> Value {
    if n.fract() == 0. && n.abs() < 9e15 { json!(n as i64) } else { json!(n) }
}

/// The value as a word: text bare, anything else as JSON.
pub fn said(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Set a key, or take it out when there is nothing to set.
pub fn put(v: &mut Value, key: &str, to: Option<Value>) {
    if !v.is_object() {
        *v = json!({});
    }
    let Some(map) = v.as_object_mut() else { return };
    match to {
        Some(to) => {
            map.insert(key.into(), to);
        }
        None => {
            map.shift_remove(key);
        }
    }
}

pub fn with(mut v: Value, key: &str, to: Option<Value>) -> Value {
    put(&mut v, key, to);
    v
}

/// Text that is worth keeping, else nothing.
pub fn filled(s: &str) -> Option<Value> {
    (!s.is_empty()).then(|| json!(s))
}

pub fn nodes(def: &Value) -> &[Value] {
    list(def, "nodes")
}

pub fn node<'a>(def: &'a Value, id: &str) -> Option<&'a Value> {
    nodes(def).iter().find(|n| n["id"] == id)
}

pub fn port_of(edge: &Value) -> &str {
    edge["sourcePort"].as_str().unwrap_or("out")
}

pub fn edit_list(def: &mut Value, key: &str, edit: impl FnOnce(&mut Vec<Value>)) {
    if !def[key].is_array() {
        put(def, key, Some(json!([])));
    }
    if let Some(list) = def[key].as_array_mut() {
        edit(list);
    }
}

/// Replace the entry of this id in a list.
pub fn replace(def: &mut Value, key: &str, id: &str, with: Value) {
    edit_list(def, key, |list| {
        if let Some(at) = list.iter().position(|n| n["id"] == id) {
            list[at] = with;
        }
    });
}

pub fn down(def: &Value) -> bool {
    def["layout"]["direction"] == "down"
}

pub fn spot(v: &Value) -> Option<(f32, f32)> {
    Some((v["position"]["x"].as_f64()? as f32, v["position"]["y"].as_f64()? as f32))
}

pub fn at(x: f32, y: f32) -> Value {
    json!({"x": number(x as f64), "y": number(y as f64)})
}

// ---- cards ----

pub fn trigger_card(id: &str) -> String {
    format!("trigger:{id}")
}
pub fn trigger_of(card: &str) -> Option<&str> {
    card.strip_prefix("trigger:")
}
pub fn interrupt_card(id: &str) -> String {
    format!("interrupt:{id}")
}
pub fn interrupt_of(card: &str) -> Option<&str> {
    card.strip_prefix("interrupt:")
}
pub fn handler_card(id: &str) -> String {
    format!("handler:{id}")
}
pub fn handler_of(card: &str) -> Option<&str> {
    card.strip_prefix("handler:")
}
pub fn port_key(node: &str, port: &str) -> String {
    format!("{node}:{port}")
}

/// The step nothing links into: where a run starts when its trigger names no step.
pub fn entry_of(def: &Value) -> Option<String> {
    let targets: HashSet<&str> = list(def, "edges").iter().map(|e| text(e, "target")).collect();
    nodes(def).iter().find(|n| !targets.contains(text(n, "id")) && n["type"] != "note").map(|n| text(n, "id").to_string())
}

/// The step a trigger starts at, and whether the trigger names it.
pub fn trigger_target(def: &Value, t: &Value) -> Option<(String, bool)> {
    match text(t, "entry") {
        "" => entry_of(def).map(|id| (id, false)),
        entry => node(def, entry).map(|_| (entry.to_string(), true)),
    }
}

/// The trigger starting at `entry`, or where it would by itself. The line it was drawn with is gone.
pub fn with_entry(mut t: Value, entry: Option<&str>) -> Value {
    put(&mut t, "route", None);
    put(&mut t, "entry", entry.map(|e| json!(e)));
    t
}

/// Take cards out, steps and triggers, with everything that links them.
pub fn remove_cards(def: &Value, ids: &HashSet<String>) -> Value {
    let mut next = def.clone();
    if ids.is_empty() {
        return next;
    }
    let gone = |v: &Value, key: &str| ids.contains(text(v, key));
    edit_list(&mut next, "nodes", |l| l.retain(|n| !gone(n, "id")));
    edit_list(&mut next, "edges", |l| l.retain(|e| !gone(e, "source") && !gone(e, "target")));
    edit_list(&mut next, "triggers", |l| {
        l.retain(|t| !ids.contains(&trigger_card(text(t, "id"))));
        for t in l.iter_mut().filter(|t| gone(t, "entry")) {
            *t = with_entry(t.take(), None);
        }
    });
    next
}

/// Link a port to a step. A port leads to one place, so whatever it led to before is let go.
pub fn connect(def: &Value, source: &str, port: &str, target: &str) -> Value {
    let mut next = def.clone();
    if source == target || trigger_of(target).is_some() {
        return next;
    }
    if let Some(id) = trigger_of(source) {
        edit_list(&mut next, "triggers", |l| {
            for t in l.iter_mut().filter(|t| t["id"] == id) {
                *t = with_entry(t.take(), Some(target));
            }
        });
        return next;
    }
    edit_list(&mut next, "edges", |l| {
        l.retain(|e| !(e["source"] == source && port_of(e) == port));
        let mut edge = json!({"id": format!("e_{source}_{port}_{target}"), "source": source});
        if port != "out" {
            edge["sourcePort"] = json!(port);
        }
        edge["target"] = json!(target);
        l.push(edge);
    });
    next
}

/// Put cards where they were dragged. A line that was laid out for the old place no longer fits.
pub fn move_cards(def: &Value, to: &[(String, (f32, f32))]) -> Value {
    let find = |id: &str| to.iter().find(|(card, _)| card == id).map(|(_, p)| at(p.0, p.1));
    let mut next = def.clone();
    let entry = entry_of(def);
    edit_list(&mut next, "nodes", |l| {
        for n in l {
            if let Some(p) = find(text(n, "id")) {
                put(n, "position", Some(p));
            }
        }
    });
    edit_list(&mut next, "edges", |l| {
        for e in l.iter_mut().filter(|e| e["route"].is_array()) {
            if find(text(e, "source")).is_some() || find(text(e, "target")).is_some() {
                put(e, "route", None);
            }
        }
    });
    edit_list(&mut next, "triggers", |l| {
        for t in l {
            let p = find(&trigger_card(text(t, "id")));
            let target = t["entry"].as_str().map(str::to_string).or_else(|| entry.clone());
            if p.is_some() || target.is_some_and(|t| find(&t).is_some()) {
                put(t, "route", None);
            }
            if p.is_some() {
                put(t, "position", p);
            }
        }
    });
    for (key, card) in [("interrupts", interrupt_card as fn(&str) -> String), ("on", handler_card)] {
        if def[key].is_array() {
            edit_list(&mut next, key, |l| {
                for v in l {
                    if let Some(p) = find(&card(text(v, "id"))) {
                        put(v, "position", Some(p));
                    }
                }
            });
        }
    }
    next
}

fn unused(base: &str, first: usize, taken: impl Fn(&str) -> bool) -> String {
    (first..).map(|i| format!("{base}_{i}")).find(|id| !taken(id)).unwrap_or_default()
}

pub fn new_node_id(def: &Value, kind: &str) -> String {
    let mut base = String::new();
    for ch in kind.chars() {
        if ch.is_ascii_alphanumeric() {
            base.push(ch.to_ascii_lowercase());
        } else if !base.ends_with('_') {
            base.push('_');
        }
    }
    unused(&base, 1, |id| node(def, id).is_some())
}

pub fn new_trigger_id(def: &Value, kind: &str) -> String {
    let taken = |id: &str| list(def, "triggers").iter().any(|t| t["id"] == id);
    if taken(kind) { unused(kind, 2, taken) } else { kind.into() }
}

pub fn unique_id(base: &str, taken: &HashSet<String>) -> String {
    if taken.contains(base) { unused(base, 2, |id| taken.contains(id)) } else { base.into() }
}

/// Ids in use by steps, handlers and handlers' steps, which share one space.
pub fn taken_ids(def: &Value) -> HashSet<String> {
    let own = |v: &Value| text(v, "id").to_string();
    nodes(def).iter().map(own).chain(list(def, "on").iter().flat_map(|h| std::iter::once(own(h)).chain(list(h, "steps").iter().map(own)))).collect()
}

/// A new trigger: the keys its kind needs, left blank for the inspector to say so.
pub fn blank_trigger(id: &str, kind: &str) -> Value {
    let subject = json!({"type": "", "id": ""});
    match kind {
        "event" => json!({"id": id, "type": kind, "event": "", "subject": subject}),
        "schedule" => json!({"id": id, "type": kind, "everyMinutes": 60}),
        "poll" => json!({"id": id, "type": kind, "everyMinutes": 15, "source": {"kind": "mcp", "server": "", "tool": ""}, "items": "", "subject": subject}),
        "webhook" => json!({"id": id, "type": kind, "secretSetting": "", "subject": subject}),
        _ => json!({"id": id, "type": kind}),
    }
}

// ---- undo ----

#[derive(Clone, PartialEq)]
pub struct Snapshot {
    pub def: Rc<Value>,
    pub settings: Rc<Value>,
}

/// The draft and the drafts before it. A drag replaces the newest until it is let go.
pub struct History {
    past: Vec<Snapshot>,
    pub present: Snapshot,
    future: Vec<Snapshot>,
    /// What was there before the drag that is going on.
    held: Option<Snapshot>,
}

const KEPT: usize = 100;

impl History {
    pub fn new(present: Snapshot) -> Self {
        Self { past: Vec::new(), present, future: Vec::new(), held: None }
    }
    pub fn set(&mut self, next: Snapshot, transient: bool) {
        if transient {
            self.held.get_or_insert_with(|| self.present.clone());
            self.present = next;
            return;
        }
        let before = self.held.take().unwrap_or_else(|| self.present.clone());
        self.past.push(before);
        if self.past.len() > KEPT {
            self.past.remove(0);
        }
        self.present = next;
        self.future.clear();
    }
    /// The draft put in order by itself, which is nothing to undo.
    pub fn settle(&mut self, next: Snapshot) {
        self.present = next;
    }
    pub fn undo(&mut self) -> bool {
        let Some(last) = self.past.pop() else { return false };
        self.future.push(std::mem::replace(&mut self.present, last));
        true
    }
    pub fn redo(&mut self) -> bool {
        let Some(next) = self.future.pop() else { return false };
        self.past.push(std::mem::replace(&mut self.present, next));
        true
    }
    pub fn can_undo(&self) -> bool {
        !self.past.is_empty()
    }
    pub fn can_redo(&self) -> bool {
        !self.future.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flow() -> Value {
        json!({
            "nodes": [{"id": "a", "type": "set", "position": {"x": 0, "y": 0}}, {"id": "b", "type": "if", "position": {"x": 300, "y": 0}}],
            "edges": [{"id": "e", "source": "a", "target": "b", "route": [{"x": 1, "y": 1}, {"x": 2, "y": 2}], "label": "then"}],
            "triggers": [{"id": "manual", "type": "manual", "entry": "b", "route": []}],
            "unheardOf": {"kept": true}
        })
    }

    #[test]
    fn a_port_leads_to_one_place_and_a_trigger_starts_at_one_step() {
        let def = connect(&connect(&flow(), "b", "true", "a"), "b", "true", "b");
        assert_eq!(list(&def, "edges").len(), 2, "a step does not link to itself");
        let def = connect(&flow(), "a", "out", "b");
        assert_eq!(def["edges"], json!([{"id": "e_a_out_b", "source": "a", "target": "b"}]), "the new link replaces the old one");
        assert_eq!(connect(&flow(), "trigger:manual", "out", "a")["triggers"][0], json!({"id": "manual", "type": "manual", "entry": "a"}));
        assert_eq!(connect(&flow(), "a", "out", "trigger:manual"), flow(), "nothing links into a trigger");
    }

    #[test]
    fn a_card_taken_out_takes_its_links_and_nothing_else() {
        let def = remove_cards(&flow(), &["b".to_string()].into());
        assert_eq!((nodes(&def).len(), list(&def, "edges").len()), (1, 0));
        assert_eq!(def["triggers"][0], json!({"id": "manual", "type": "manual"}), "its trigger starts where it would by itself");
        assert_eq!(def["unheardOf"]["kept"], true);
        assert!(list(&remove_cards(&flow(), &["trigger:manual".to_string()].into()), "triggers").is_empty());
    }

    #[test]
    fn a_dragged_card_drops_the_lines_laid_out_for_it() {
        let def = move_cards(&flow(), &[("b".into(), (8., 16.))]);
        assert_eq!(def["nodes"][1]["position"], json!({"x": 8, "y": 16}));
        assert!(def["edges"][0].get("route").is_none() && def["triggers"][0].get("route").is_none());
        assert_eq!(def["edges"][0]["label"], "then");
    }

    #[test]
    fn a_drag_is_one_step_back() {
        let snap = |n: i32| Snapshot { def: Rc::new(json!(n)), settings: Rc::new(json!({})) };
        let mut h = History::new(snap(0));
        h.set(snap(1), true);
        h.set(snap(2), true);
        h.set(snap(3), false);
        assert!(h.undo() && *h.present.def == json!(0) && !h.can_undo());
        assert!(h.redo() && *h.present.def == json!(3));
        h.undo();
        h.set(snap(9), false);
        assert!(!h.can_redo(), "a new edit ends what could be done again");
    }

    #[test]
    fn new_ids_are_not_taken_ones() {
        assert_eq!(new_node_id(&flow(), "agent.run"), "agent_run_1");
        let mut def = flow();
        def["nodes"][0]["id"] = json!("if_1");
        assert_eq!(new_node_id(&def, "if"), "if_2");
        assert_eq!(new_trigger_id(&def, "manual"), "manual_2");
        assert_eq!(new_trigger_id(&def, "poll"), "poll");
    }
}
