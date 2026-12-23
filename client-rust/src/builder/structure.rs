//! How a signal is put together, read off its definition: its sections, and which steps write or
//! read each state key.

use super::{
    meta::{handler_title, name_of},
    model::{self, Types, handler_card, interrupt_card, list, nodes, put, text, trigger_card, trigger_target},
    readable::re,
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// The colours a section can take: the kinds of step's own, so they follow the theme.
pub const SECTION_COLORS: &[(&str, &str, &str)] = &[
    ("blue", "Blue", "flow"),
    ("teal", "Teal", "data"),
    ("green", "Green", "integration"),
    ("amber", "Amber", "time"),
    ("orange", "Orange", "trigger"),
    ("red", "Red", "interrupt"),
    ("pink", "Pink", "people"),
    ("violet", "Violet", "ai"),
];

/// A section's colour: one of the kinds', or one written out.
#[derive(Clone, Debug, PartialEq)]
pub enum Paint {
    Kind(&'static str),
    Css(String),
}

re!(WRITTEN, r"(?i)^(#[0-9a-f]{3,8}|(rgb|hsl|oklch|oklab|lab|lch|color)\(.+\)|var\(--[\w-]+\))$");

pub fn paint(color: &str, index: usize) -> Paint {
    if let Some((.., kind)) = SECTION_COLORS.iter().find(|(id, ..)| *id == color) {
        return Paint::Kind(kind);
    }
    if WRITTEN.is_match(color.trim()) {
        return Paint::Css(color.trim().into());
    }
    Paint::Kind(SECTION_COLORS[index % SECTION_COLORS.len()].2)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Section {
    pub id: String,
    pub title: String,
    pub description: String,
    pub paint: Paint,
}

pub fn sections(def: &Value) -> Vec<Section> {
    list(def, "sections")
        .iter()
        .filter(|s| !text(s, "id").is_empty())
        .enumerate()
        .map(|(n, s)| {
            let id = text(s, "id");
            let title = Some(text(s, "title")).filter(|t| !t.is_empty()).unwrap_or(id);
            Section { id: id.into(), title: title.into(), description: text(s, "description").into(), paint: paint(text(s, "color"), n) }
        })
        .collect()
}

/// An unused id made from a title: "Call results" -> "call_results".
pub fn new_section_id(def: &Value, title: &str) -> String {
    let words: Vec<String> = title.to_lowercase().split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_string).collect();
    let base = if words.is_empty() { "section".into() } else { words.join("_") };
    model::unique_id(&base, &list(def, "sections").iter().map(|s| text(s, "id").to_string()).collect())
}

/// Without a section. Its steps stay where they are, in none.
pub fn remove_section(def: &Value, id: &str) -> Value {
    let mut next = def.clone();
    let left: Vec<Value> = list(def, "sections").iter().filter(|s| s["id"] != id).cloned().collect();
    put(&mut next, "sections", (!left.is_empty()).then(|| json!(left)));
    model::edit_list(&mut next, "nodes", |l| l.iter_mut().filter(|n| n["section"] == id).for_each(|n| put(n, "section", None)));
    next
}

/// What stays lit while a section is in focus: its steps, and what leads into them.
pub fn section_cards(def: &Value, id: &str) -> HashSet<String> {
    let steps: HashSet<String> = nodes(def).iter().filter(|n| n["section"] == id).map(|n| text(n, "id").to_string()).collect();
    let triggers = list(def, "triggers").iter().filter(|t| trigger_target(def, t).is_some_and(|(to, _)| steps.contains(&to))).map(|t| trigger_card(text(t, "id")));
    let jumps = list(def, "interrupts").iter().filter(|i| i["action"] == "goto" && steps.contains(text(i, "goto"))).map(|i| interrupt_card(text(i, "id")));
    triggers.chain(jumps).chain(steps.iter().cloned()).collect()
}

/// Left, top, width, height.
pub type Frame = [f32; 4];

fn meets(a: &Frame, b: &Frame) -> bool {
    a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3]
}

/// A frame around each section's steps, where one can be drawn honestly: one that would run into
/// another, or hold a step that is not its own, is left out.
pub fn frames(def: &Value, rect: impl Fn(&Value) -> Option<Frame>) -> Vec<(Section, Frame, usize)> {
    const PAD: f32 = 22.;
    const TOP: f32 = 40.;
    let all: Vec<(Section, Frame, usize)> = sections(def)
        .into_iter()
        .filter_map(|s| {
            let rects: Vec<Frame> = nodes(def).iter().filter(|n| n["section"] == s.id).filter_map(&rect).collect();
            let least = |f: fn(&Frame) -> f32| rects.iter().map(f).fold(f32::INFINITY, f32::min);
            let most = |f: fn(&Frame) -> f32| rects.iter().map(f).fold(f32::NEG_INFINITY, f32::max);
            let (x, y) = (least(|r| r[0]) - PAD, least(|r| r[1]) - TOP);
            let frame = [x, y, most(|r| r[0] + r[2]) + PAD - x, most(|r| r[1] + r[3]) + PAD - y];
            (!rects.is_empty()).then_some((s, frame, rects.len()))
        })
        .collect();
    let honest = |(s, f, _): &&(Section, Frame, usize)| {
        !all.iter().any(|(other, g, _)| other.id != s.id && meets(f, g)) && !nodes(def).iter().any(|n| n["section"] != s.id && n["type"] != "note" && rect(n).is_some_and(|r| meets(f, &r)))
    };
    all.iter().filter(honest).cloned().collect()
}

// ---- state ----

#[derive(Clone, Debug, PartialEq)]
pub struct Use {
    /// The card to light up. An on-failure step has none.
    pub card: Option<String>,
    /// The step to select, when it is in the main flow.
    pub step: Option<String>,
    pub name: String,
    pub place: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct StateKey {
    pub key: String,
    pub writes: Vec<Use>,
    pub reads: Vec<Use>,
}

#[derive(Clone, Debug, Default)]
pub struct Usage {
    pub keys: Vec<StateKey>,
    /// Signals this one runs with its own state: they may write any key.
    pub shared: Vec<String>,
}

re!(STATE, r"state\.([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)");

/// `state.x` where it is the run's state and not the tail of another name.
fn references(s: &str) -> Vec<&str> {
    let alone = |at: usize| !s[..at].chars().next_back().is_some_and(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | '$'));
    STATE.captures_iter(s).filter_map(|m| m.get(0).filter(|w| alone(w.start())).and(m.get(1))).map(|m| m.as_str()).collect()
}

/// A path's own key: its first name, and for a cadence the cadence, since each keeps its own cursor.
fn key_of(path: &str) -> String {
    let mut parts = path.split('.');
    match (parts.next(), parts.next()) {
        (Some("cadences"), Some(next)) => format!("cadences.{next}"),
        (head, _) => head.unwrap_or_default().into(),
    }
}

pub fn strings<'a>(v: &'a Value, out: &mut Vec<&'a str>) {
    match v {
        Value::String(s) => out.push(s),
        Value::Array(a) => a.iter().for_each(|x| strings(x, out)),
        Value::Object(o) => o.values().for_each(|x| strings(x, out)),
        _ => {}
    }
}

#[derive(Default)]
struct Reading {
    keys: HashMap<String, StateKey>,
    shared: Vec<String>,
}

impl Reading {
    fn add(&mut self, key: String, writes: bool, who: &Use) {
        let k = self.keys.entry(key.clone()).or_insert_with(|| StateKey { key, writes: Vec::new(), reads: Vec::new() });
        let list = if writes { &mut k.writes } else { &mut k.reads };
        if !list.iter().any(|u| u.card == who.card && u.name == who.name && u.place == who.place) {
            list.push(who.clone());
        }
    }
    fn condition(&mut self, s: &str, who: &Use) {
        for path in references(s) {
            self.add(key_of(path), false, who);
        }
    }
    fn step(&mut self, n: &Value, who: &Use) {
        let kind = text(n, "type");
        let key = text(&n["config"], "key");
        if kind.starts_with("cadence.") && !key.is_empty() && !key.starts_with('=') && !key.contains("{{") {
            self.add(format!("cadences.{key}"), matches!(kind, "cadence.record" | "cadence.reset" | "cadence.adjust"), who);
        }
        let ops = if kind == "set" { list(&n["config"], "ops") } else { &[] };
        for path in ops.iter().chain(list(n, "assign")).map(|o| text(o, "path")).filter(|p| !p.is_empty()) {
            self.add(key_of(path), true, who);
        }
        let mut said = Vec::new();
        ["config", "assign", "errorInfo"].iter().for_each(|k| strings(&n[*k], &mut said));
        said.into_iter().for_each(|s| self.condition(s, who));
        if kind == "subflow" && n["config"]["state"] == "share" {
            self.shared.push(text(&n["config"], "signal").into());
        }
    }
}

/// Every state key the signal uses, with who writes it and who reads it, the main flow first.
pub fn state_usage(def: &Value, types: &Types) -> Usage {
    let mut r = Reading::default();
    let beside = |card: Option<String>, name: String, place: String| Use { card, step: None, name, place: Some(place) };
    for n in nodes(def) {
        let id = Some(text(n, "id").to_string());
        r.step(n, &Use { card: id.clone(), step: id, name: name_of(n, types.of(n)), place: None });
    }
    for h in list(def, "on") {
        let (card, place) = (Some(handler_card(text(h, "id"))), handler_title(h));
        r.condition(text(h, "when"), &beside(card.clone(), "its condition".into(), place.clone()));
        for s in list(h, "steps") {
            r.step(s, &beside(card.clone(), name_of(s, types.of(s)), place.clone()));
        }
    }
    for i in list(def, "interrupts") {
        r.condition(text(i, "when"), &beside(Some(interrupt_card(text(i, "id"))), "its condition".into(), format!("Interrupt on {}", text(i, "event"))));
    }
    for s in list(def, "onFailure") {
        r.step(s, &beside(None, name_of(s, types.of(s)), "When a run fails".into()));
    }
    let mut keys: Vec<StateKey> = r.keys.into_values().collect();
    keys.sort_by(|a, b| a.key.to_lowercase().cmp(&b.key.to_lowercase()).then_with(|| b.key.cmp(&a.key)));
    Usage { keys, shared: r.shared }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::builder::meta;

    fn n(id: &str, kind: &str, extra: Value) -> Value {
        let mut v = json!({"id": id, "type": kind, "config": {}});
        for (k, x) in extra.as_object().into_iter().flatten() {
            v[k] = x.clone();
        }
        v
    }
    fn types() -> Types {
        Types::new(vec![json!({"type": "step", "category": "flow", "label": "Step", "fields": [], "ports": [{"id": "out"}]})])
    }
    fn def(nodes: Vec<Value>, extra: Value) -> Value {
        let mut v = json!({"nodes": nodes, "edges": [], "triggers": [{"id": "t", "type": "manual"}]});
        for (k, x) in extra.as_object().into_iter().flatten() {
            v[k] = x.clone();
        }
        v
    }

    #[test]
    fn a_section_is_named_and_coloured() {
        let s = sections(&json!({"sections": [{"id": "intake", "title": "Intake", "color": "teal"}, {"id": "review", "title": ""}, {"id": "", "title": "no id"}]}));
        assert_eq!(s.iter().map(|s| (s.id.as_str(), s.title.as_str())).collect::<Vec<_>>(), [("intake", "Intake"), ("review", "review")]);
        assert_eq!(paint("teal", 5), Paint::Kind("data"));
        assert_eq!(paint("oklch(0.5 0.1 20)", 0), Paint::Css("oklch(0.5 0.1 20)".into()));
        assert_eq!(paint("expression(alert(1))", 1), Paint::Kind("data"), "any other text is not taken as a colour");
        assert_eq!(new_section_id(&json!({"sections": [{"id": "call_results"}]}), "Call results"), "call_results_2");
        assert_eq!(new_section_id(&json!({}), "  !!  "), "section");
    }

    #[test]
    fn deleting_a_section_keeps_its_steps() {
        let grouped = def(vec![n("a", "step", json!({"section": "intake"})), n("b", "step", json!({"section": "review"})), n("c", "step", json!({}))], json!({"sections": [{"id": "intake", "title": "I"}, {"id": "review", "title": "R"}]}));
        let less = remove_section(&grouped, "intake");
        assert_eq!(list(&less, "sections").len(), 1);
        assert!(less["nodes"][0].get("section").is_none(), "the key is gone, not emptied");
        assert_eq!(less["nodes"][1]["section"], "review");
        assert!(remove_section(&less, "review").get("sections").is_none(), "the last one leaves no empty list");
    }

    #[test]
    fn focus_keeps_what_leads_into_a_section() {
        let wired = def(vec![n("a", "step", json!({"section": "intake"})), n("b", "step", json!({"section": "review"}))], json!({"triggers": [{"id": "t", "type": "manual", "entry": "a"}, {"id": "u", "type": "manual", "entry": "b"}], "interrupts": [{"id": "i", "event": "x", "action": "goto", "goto": "a"}]}));
        assert_eq!(section_cards(&wired, "intake"), ["a", "interrupt:i", "trigger:t"].map(str::to_string).into());
    }

    #[test]
    fn a_frame_is_drawn_only_where_it_is_honest() {
        let rect = |n: &Value| n["rect"].as_array().map(|r| [0, 1, 2, 3].map(|i| r[i].as_f64().unwrap() as f32));
        let ids = |v: &Value| frames(v, rect).into_iter().map(|(s, ..)| s.id).collect::<Vec<_>>();
        let two = json!({"sections": [{"id": "one", "title": "One"}, {"id": "two", "title": "Two"}]});
        let make = |mut extra: Vec<Value>| {
            let mut all = vec![n("a", "step", json!({"section": "one", "rect": [0, 0, 100, 50]})), n("b", "step", json!({"section": "one", "rect": [0, 200, 100, 50]})), n("c", "step", json!({"section": "two", "rect": [600, 0, 100, 50]}))];
            all.append(&mut extra);
            def(all, two.clone())
        };
        let drawn = frames(&make(vec![]), rect);
        assert_eq!((drawn[0].1, drawn[0].2), ([-22., -40., 144., 312.], 2));
        assert_eq!(ids(&make(vec![n("x", "step", json!({"rect": [0, 100, 100, 50]}))])), ["two"], "it would hold a step that is not its own");
        assert_eq!(ids(&make(vec![n("x", "note", json!({"rect": [0, 100, 100, 50]}))])), ["one", "two"], "a note does not count");
        let touching = def(vec![n("a", "step", json!({"section": "one", "rect": [0, 0, 100, 50]})), n("c", "step", json!({"section": "two", "rect": [110, 0, 100, 50]}))], two.clone());
        assert!(ids(&touching).is_empty());
        assert!(ids(&def(vec![n("a", "step", json!({"section": "one"}))], two)).is_empty());
    }

    #[test]
    fn who_writes_and_who_reads_each_key() {
        let stateful = def(
            vec![
                n("s", "set", json!({"config": {"ops": [{"path": "lead.status", "op": "set", "value": "new"}, {"path": "tries", "op": "inc"}]}})),
                n("r", "step", json!({"name": "Reader", "config": {"text": "Hello {{state.lead.name}}", "cond": "=state.tries > 2"}})),
                n("k", "step", json!({"assign": [{"path": "kept", "value": "=output.x"}], "config": {"when": "state.kept"}})),
                n("c1", "cadence.record", json!({"config": {"key": "followup"}})),
                n("c2", "cadence.plan", json!({"config": {"key": "followup"}})),
                n("sub", "subflow", json!({"config": {"signal": "child", "state": "share"}})),
                n("nostate", "step", json!({"config": {"note": "lookalikes: nostate.y, mystate.z and $state.w"}})),
            ],
            json!({
                "on": [{"id": "h", "event": "agent.done", "when": "state.tries", "steps": [n("hs", "step", json!({"config": {"v": "=state.late"}}))]}],
                "interrupts": [{"id": "i", "event": "cancel", "action": "cancel", "when": "state.lead.vip"}],
                "onFailure": [n("f", "step", json!({"config": {"v": "=state.tries"}}))]
            }),
        );
        let u = state_usage(&stateful, &types());
        assert_eq!(u.keys.iter().map(|k| k.key.as_str()).collect::<Vec<_>>(), ["cadences.followup", "kept", "late", "lead", "tries"]);
        let cards = |key: &str, writes: bool| {
            let k = u.keys.iter().find(|k| k.key == key).unwrap();
            let mut c: Vec<String> = if writes { &k.writes } else { &k.reads }.iter().map(|u| u.card.clone().unwrap_or("none".into())).collect();
            c.sort();
            c
        };
        assert_eq!((cards("lead", true), cards("lead", false)), (vec!["s".into()], vec!["interrupt:i".into(), "r".into()]));
        assert_eq!(cards("tries", false), ["handler:h", "none", "r"]);
        assert_eq!((cards("kept", true), cards("kept", false)), (vec!["k".to_string()], vec!["k".to_string()]));
        assert_eq!((cards("cadences.followup", true), cards("cadences.followup", false)), (vec!["c1".to_string()], vec!["c2".to_string()]));
        let late = &u.keys[2].reads[0];
        assert_eq!((late.card.as_deref(), late.step.as_deref()), (Some("handler:h"), None), "a handler's step lights its card and selects nothing");
        assert_eq!(u.shared, ["child"]);
        assert!(state_usage(&def(vec![n("a", "step", json!({}))], json!({})), &types()).keys.is_empty());
    }

    #[test]
    fn a_decision_says_each_row_once_and_draws_each_port_once() {
        let rules = |count: usize| -> Vec<Value> { (0..count).map(|i| json!({"label": format!("Row {i}"), "when": {}, "port": format!("p{}", i % 3)})).collect() };
        let decision = |config: Value| json!({"id": "d", "type": "decision", "config": config});
        assert_eq!(meta::rule_rows(&n("x", "step", json!({}))), (vec![], 0));
        assert_eq!(meta::rules_height(&n("x", "step", json!({}))), 0.);
        let small = meta::rule_rows(&decision(json!({"rules": [{"label": "  Approved  ", "port": "merge"}, {"when": {"verdict": "changes", "ci": ["a", "b"], "any": "*", "x": "=value > 1"}, "port": "revise"}, {"port": ""}]})));
        let row = |a: &str, b: &str| (a.to_string(), b.to_string());
        assert_eq!(small.0, [row("Approved", "merge"), row("verdict changes, ci a/b, x value > 1", "revise"), row("Row 3", "")]);
        assert_eq!(meta::rules_height(&decision(json!({"rules": rules(3)}))), 1. + meta::RULES_PAD * 2. + 3. * meta::RULE_ROW);
        let long = meta::rule_rows(&decision(json!({"rules": rules(meta::RULES_MAX + 4)})));
        assert_eq!((long.0.len(), long.1), (meta::RULES_MAX - 1, 5));
        assert_eq!(meta::rules_height(&decision(json!({"rules": rules(meta::RULES_MAX + 4)}))), 1. + meta::RULES_PAD * 2. + meta::RULES_MAX as f32 * meta::RULE_ROW);
        let info = json!({"type": "decision", "label": "Decision table", "ports": "dynamic", "ui": {"ports": {"from": "rules", "idKey": "port", "append": [{"id": "default", "label": "no rule matched"}]}}});
        let ports = |c: Value| meta::ports(&decision(c), Some(&info)).into_iter().map(|p| p.id).collect::<Vec<_>>();
        assert_eq!(ports(json!({"rules": [{"port": "a"}, {"port": "b"}, {"port": "a"}, {"port": "default"}]})), ["a", "b", "default"]);
        assert_eq!(ports(json!({})), ["default"]);
    }
}
