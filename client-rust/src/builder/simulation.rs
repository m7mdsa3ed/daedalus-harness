//! Going over a simulation step by step. The run was worked out in one go on the server; this walks
//! its steps so a person can confirm each one where it happens on the canvas.

use super::model::{list, node, text};
use chrono::{DateTime, Local, TimeZone};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
};

#[derive(Clone, Debug, PartialEq)]
pub struct Verdict {
    pub ok: bool,
    pub note: Option<String>,
}

#[derive(Default)]
pub struct Review {
    pub result: Option<Rc<Value>>,
    pub cursor: usize,
    pub stepwise: bool,
    pub verdicts: HashMap<usize, Verdict>,
    /// Steps to stop at when skipping.
    pub breakpoints: HashSet<String>,
}

/// Worth stopping at when skipping: anything with an effect or a decision.
pub fn interesting(s: &Value, breakpoints: &HashSet<String>) -> bool {
    breakpoints.contains(text(s, "nodeId")) || s["kind"] != "done" || ["calls", "toolCalls", "messages"].iter().any(|k| !list(s, k).is_empty()) || matches!(text(s, "nodeType"), "agent.reply" | "if" | "switch" | "decision" | "ai.classify")
}

impl Review {
    pub fn new() -> Self {
        Self { stepwise: true, ..Default::default() }
    }
    pub fn steps(&self) -> &[Value] {
        self.result.as_ref().map_or(&[], |r| list(r, "steps"))
    }
    /// The step to be confirmed, while there is one.
    pub fn current(&self) -> Option<&Value> {
        self.steps().get(self.cursor).filter(|_| self.stepwise)
    }
    pub fn load(&mut self, result: Value) {
        self.result = Some(Rc::new(result));
        self.cursor = 0;
        self.verdicts.clear();
    }
    pub fn clear(&mut self) {
        self.result = None;
        self.cursor = 0;
        self.verdicts.clear();
    }
    pub fn decide(&mut self, ok: bool, note: Option<String>) {
        self.verdicts.insert(self.cursor, Verdict { ok, note });
        self.cursor += 1;
    }
    pub fn back(&mut self) {
        self.cursor = self.cursor.saturating_sub(1);
    }
    fn confirm_to(&mut self, to: usize) {
        for i in self.cursor..to {
            self.verdicts.entry(i).or_insert(Verdict { ok: true, note: None });
        }
        self.cursor = to;
    }
    /// Confirm this step and every plain one after it, up to the next that matters.
    pub fn skip(&mut self) {
        let len = self.steps().len();
        let to = (self.cursor + 1..len).find(|i| interesting(&self.steps()[*i], &self.breakpoints)).unwrap_or(len);
        self.confirm_to(to);
    }
    pub fn confirm_rest(&mut self) {
        self.confirm_to(self.steps().len());
    }
    pub fn toggle_breakpoint(&mut self, id: &str) {
        if !self.breakpoints.remove(id) {
            self.breakpoints.insert(id.into());
        }
    }
}

/// A state key before and after a step. Nothing on one side: it was added, or removed.
pub type Change = (String, Option<Value>, Option<Value>);

/// What a step changed in the state, against the step before it in the same run.
pub fn state_changes(steps: &[Value], index: usize) -> Vec<Change> {
    let Some(step) = steps.get(index) else { return Vec::new() };
    let before = steps[..index].iter().rev().find(|s| s["instanceId"] == step["instanceId"]).map_or(&Value::Null, |s| &s["state"]);
    let after = &step["state"];
    let keys = |v: &Value| v.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>()).unwrap_or_default();
    let mut all = keys(before);
    all.extend(keys(after).into_iter().filter(|k| before.get(k).is_none()));
    all.into_iter().filter(|k| before.get(k) != after.get(k)).map(|k| (k.clone(), before.get(&k).cloned(), after.get(&k).cloned())).collect()
}

pub fn instant(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| DateTime::parse_from_rfc3339(v.as_str()?).ok().map(|d| d.timestamp_millis()))
}

/// The simulated time that passed before a step, when it is worth saying.
pub fn time_jump(steps: &[Value], index: usize) -> Option<String> {
    let ms = instant(&steps.get(index)?["at"])? - instant(&steps.get(index.checked_sub(1)?)?["at"])?;
    if ms < 60_000 {
        return None;
    }
    let m = (ms as f64 / 60_000.).round() as i64;
    let h = m / 60;
    Some(if m < 60 {
        format!("{m} min later")
    } else if h < 48 {
        format!("{h} h {}later", if m % 60 > 0 { format!("{} min ", m % 60) } else { String::new() })
    } else {
        format!("{} days later", (h as f64 / 24.).round())
    })
}

/// Why a branching step went the way it did, from its settings.
pub fn branch_reason(step: &Value, def: &Value) -> Option<String> {
    let n = node(def, text(step, "nodeId")).filter(|_| step["kind"] == "done")?;
    let c = &n["config"];
    let bare = |v: &Value| v.as_str().map_or_else(|| v.to_string(), |s| s.strip_prefix('=').unwrap_or(s).to_string());
    let set = |v: &Value| super::model::truthy(v);
    match text(n, "type") {
        "if" if set(&c["condition"]) => Some(format!("{} was {}", bare(&c["condition"]), text(step, "port"))),
        "switch" => {
            if step["port"] == "default" {
                return Some(if set(&c["value"]) { format!("{} matched no case", bare(&c["value"])) } else { "no case matched".into() });
            }
            let hit = list(c, "cases").iter().find(|x| x["port"] == step["port"])?;
            if set(&hit["when"]) {
                return Some(format!("{} was true", bare(&hit["when"])));
            }
            set(&c["value"]).then(|| format!("{} = {}", bare(&c["value"]), bare(&hit["equals"])))
        }
        "decision" => {
            let out = &step["output"];
            let inputs = out["inputs"].as_object().map(|o| o.iter().map(|(k, v)| format!("{k} = {v}")).collect::<Vec<_>>().join(", ")).unwrap_or_default();
            let inputs = if inputs.is_empty() { inputs } else { format!(": {inputs}") };
            Some(if out["row"].is_number() { format!("row {} ({}) matched{inputs}", out["row"], bare(&out["rule"])) } else { format!("no row matched{inputs}") })
        }
        _ => None,
    }
}

pub fn outcome(s: &Value) -> String {
    let port = |or: &str| s["port"].as_str().unwrap_or(or).to_string();
    match text(s, "kind") {
        "done" => port("out").replace('_', " "),
        "wait" => format!("waits for {}", port("")),
        "end" => format!("ends: {}", port("completed")),
        "retry" => "will retry".into(),
        _ => "failed".into(),
    }
}

/// "Mon, Jan 5, 10:00 AM".
pub fn when(v: &Value) -> String {
    instant(v).and_then(|ms| Local.timestamp_millis_opt(ms).single()).map(|d| d.format("%a, %b %-d, %I:%M %p").to_string()).unwrap_or_default()
}

pub fn wait_line(w: &Value) -> Option<String> {
    let set = |k: &str| super::model::truthy(&w[k]);
    if set("until") {
        return Some(format!("until {}", when(&w["until"])));
    }
    if set("event") {
        let limit = if set("timeoutAt") { format!(", at most until {}", when(&w["timeoutAt"])) } else { String::new() };
        return Some(format!("for {}{limit}", text(w, "event")));
    }
    set("resource").then(|| format!("for {}", text(w, "resource")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn run() -> Value {
        let s = |id: &str, kind: &str, more: Value| {
            let mut v = json!({"nodeId": id, "nodeType": "set", "kind": "done", "instanceId": "1", "state": {}, "at": "2026-01-05T10:00:00.000Z"});
            v["kind"] = json!(kind);
            for (k, x) in more.as_object().into_iter().flatten() {
                v[k] = x.clone();
            }
            v
        };
        json!({"steps": [
            s("a", "done", json!({"state": {"n": 1, "gone": true}})),
            s("b", "done", json!({"state": {"n": 2, "new": "x"}, "at": "2026-01-05T11:30:00.000Z"})),
            s("c", "done", json!({"nodeType": "if", "port": "true", "at": "2026-01-08T11:30:00.000Z"})),
            s("d", "done", json!({})),
            s("e", "end", json!({}))
        ]})
    }

    #[test]
    fn skipping_confirms_the_plain_steps_and_stops_at_what_matters() {
        let mut r = Review::new();
        r.load(run());
        r.skip();
        assert_eq!((r.cursor, r.verdicts.len()), (2, 2));
        r.decide(false, Some("no".into()));
        r.toggle_breakpoint("d");
        r.back();
        r.skip();
        assert_eq!(r.cursor, 3, "it stops at a breakpoint");
        assert!(!r.verdicts[&2].ok, "what was said of a step stays said");
        r.confirm_rest();
        assert_eq!((r.cursor, r.current()), (5, None));
        r.clear();
        assert!(r.steps().is_empty() && r.breakpoints.contains("d"));
    }

    #[test]
    fn a_step_says_what_it_changed_and_why_it_went_that_way() {
        let run = run();
        let steps = list(&run, "steps");
        assert_eq!(state_changes(steps, 1), [("n".into(), Some(json!(1)), Some(json!(2))), ("gone".into(), Some(json!(true)), None), ("new".into(), None, Some(json!("x")))]);
        assert_eq!([0, 1, 2, 3].map(|i| time_jump(steps, i)), [None, Some("1 h 30 min later".into()), Some("3 days later".into()), None]);
        let def = json!({"nodes": [{"id": "c", "type": "if", "config": {"condition": "=state.n > 1"}}, {"id": "s", "type": "switch", "config": {"value": "=last.kind", "cases": [{"port": "x", "equals": "bug"}]}}, {"id": "t", "type": "decision"}]});
        assert_eq!(branch_reason(&steps[2], &def).unwrap(), "state.n > 1 was true");
        let went = |id: &str, port: &str, output: Value| branch_reason(&json!({"nodeId": id, "kind": "done", "port": port, "output": output}), &def).unwrap();
        assert_eq!((went("s", "x", json!(null)), went("s", "default", json!(null))), ("last.kind = bug".into(), "last.kind matched no case".into()));
        assert_eq!(went("t", "x", json!({"row": 2, "rule": "Busy", "inputs": {"a": "b"}})), "row 2 (Busy) matched: a = \"b\"");
        assert_eq!(outcome(&json!({"kind": "done", "port": "no_answer"})), "no answer");
        assert_eq!(wait_line(&json!({"event": "call.done"})).unwrap(), "for call.done");
    }
}
