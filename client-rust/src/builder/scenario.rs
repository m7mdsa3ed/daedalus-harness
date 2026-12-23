//! A scenario as the Simulate panel edits it: how the run starts, and what each step is handed and
//! gives back. Everything here is pure, so the panel is forms over it.

use super::{
    meta::{self, Port},
    model::{Obj, list, nodes, put, text, truthy},
};
use serde_json::{Value, json};

/// What a step's results are, in words, by the kind of outside effect its type has.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Answer {
    pub label: &'static str,
    pub hint: &'static str,
    /// It waits on the world: one entry a wait, and the list does not repeat.
    pub waits: bool,
    /// A value to start from, as JSON.
    pub example: &'static str,
}

const fn answer(label: &'static str, hint: &'static str, waits: bool, example: &'static str) -> Answer {
    Answer { label, hint, waits, example }
}

fn answers(kind: &str) -> Option<Answer> {
    Some(match kind {
        "tool" => answer("Tool result", "What the tool returns. One per call; the last repeats.", false, r#"{"ok":true}"#),
        "job" => answer("Job result", "What the job reports when it finishes. One per call; the last repeats.", false, r#"{"status":"done"}"#),
        "http" => answer("HTTP response", "{ status, body }. One per call; the last repeats.", false, r#"{"status":200,"body":{}}"#),
        "reply" => answer("Agent reply", "The reply text, or { text, object } for a step with an output schema. The last repeats.", false, r#""Done.""#),
        "ai" => answer("AI output", "The step's output. The last repeats.", false, "{}"),
        "classify" => answer("Classification", "An answer per question id: a score, a choice or a level. The last repeats.", false, "{}"),
        "event" => answer("Event payload", "What the wait resumes with. One per wait, in order; after the last, nobody answers and the wait times out.", true, "{}"),
        "person" => answer("Answer", "The outcome a person picks (\"approve\"), or { outcome, values }. One per ask; after the last, nobody answers.", true, r#""approve""#),
        _ => return None,
    })
}

/// How a step's results are read. Nothing for one with no outside answer.
pub fn answer_kind(n: &Value, info: Option<&Value>) -> Option<Answer> {
    let kind = meta::effect(n, info)?;
    // A tool that waits for a job answers with what the job gives.
    let job = kind == "tool" && (n["config"]["async"].is_object() || n["config"]["async"].is_array());
    answers(if job { "job" } else { kind })
}

fn bare(v: &Value) -> bool {
    v.as_object().is_none_or(Obj::is_empty)
}

pub fn replaced(visit: &Value) -> bool {
    visit.get("port").is_some() || visit.get("output").is_some()
}

fn tidy_visit(v: &Value) -> Value {
    let mut out = json!({});
    let mut input = json!({});
    if !bare(&v["input"]["state"]) {
        input["state"] = v["input"]["state"].clone();
    }
    for key in ["last", "event"] {
        if let Some(x) = v["input"].get(key) {
            input[key] = x.clone();
        }
    }
    if !bare(&input) {
        out["input"] = input;
    }
    if replaced(v) {
        if truthy(&v["port"]) {
            out["port"] = v["port"].clone();
        }
        out["output"] = v["output"].clone();
        if v["afterMinutes"].as_f64().is_some_and(|m| m > 0.) {
            out["afterMinutes"] = v["afterMinutes"].clone();
        }
    }
    if bare(&out) { Value::Null } else { out }
}

/// A script with nothing in it said. Nothing, when nothing is left.
pub fn tidy_script(s: &Value) -> Option<Value> {
    let mut out = json!({});
    if !list(s, "results").is_empty() {
        out["results"] = s["results"].clone();
    }
    let error = text(s, "error").trim();
    if !error.is_empty() {
        out["error"] = json!(error);
    }
    let mut visits: Vec<Value> = list(s, "visits").iter().map(tidy_visit).collect();
    // Past the list a step runs as usual, so blanks at the end say nothing. Those between hold a place.
    while visits.last().is_some_and(Value::is_null) {
        visits.pop();
    }
    if !visits.is_empty() {
        out["visits"] = json!(visits);
    }
    if s["afterMinutes"].as_f64().is_some_and(|m| m >= 0.) && (out.get("results").is_some() || out.get("error").is_some()) {
        out["afterMinutes"] = s["afterMinutes"].clone();
    }
    (!bare(&out)).then_some(out)
}

pub fn tidy_scripts(scripts: &Value) -> Value {
    Value::Object(scripts.as_object().into_iter().flatten().filter_map(|(id, s)| Some((id.clone(), tidy_script(s)?))).collect())
}

/// A script in a few words, for its closed row: "2 results", "replaced on visit 1".
pub fn script_summary(script: &Value, answers: Option<Answer>) -> Vec<String> {
    let Some(s) = tidy_script(script) else { return Vec::new() };
    let mut out = Vec::new();
    let n = list(&s, "results").len();
    if s.get("error").is_some() {
        out.push("fails".into());
    } else if n > 0 {
        out.push(crate::ui::plural(n, if answers.is_some_and(|a| a.waits) { "answer" } else { "result" }));
    }
    let on = |which: fn(&Value) -> bool| list(&s, "visits").iter().enumerate().filter(|(_, v)| which(v)).map(|(i, _)| (i + 1).to_string()).collect::<Vec<_>>().join(", ");
    let (reads, replaces) = (on(|v| v.get("input").is_some()), on(replaced));
    if !reads.is_empty() {
        out.push(format!("input on visit {reads}"));
    }
    if !replaces.is_empty() {
        out.push(format!("replaced on visit {replaces}"));
    }
    out
}

/// Stored overrides as scripts: whatever is not an object per step is left out.
pub fn read_scripts(overrides: &Value) -> Value {
    Value::Object(overrides.as_object().into_iter().flatten().filter(|(_, v)| v.is_object()).map(|(k, v)| (k.clone(), v.clone())).collect())
}

pub fn read_setup(setup: &Value) -> Value {
    if setup.is_object() { setup.clone() } else { json!({}) }
}

/// A setup without its empty parts. Nothing when it says nothing: the run starts now, with the input.
pub fn tidy_setup(setup: &Value) -> Option<Value> {
    let mut out = json!({});
    let mut keep = |key: &str, when: bool| {
        if when {
            put(&mut out, key, Some(setup[key].clone()));
        }
    };
    keep("startAt", truthy(&setup["startAt"]));
    let subject = &setup["subject"];
    keep("subject", truthy(&subject["type"]) && truthy(&subject["id"]));
    keep("state", !bare(&setup["state"]));
    keep("entry", truthy(&setup["entry"]));
    keep("startEvent", truthy(&setup["startEvent"]["name"]));
    keep("maxDays", setup["maxDays"].as_f64().is_some_and(|d| d > 0.));
    keep("events", !list(setup, "events").is_empty());
    keep("expect", !bare(&setup["expect"]));
    if out.get("subject").is_some() {
        out["subject"] = json!({"type": subject["type"], "id": super::model::said(&subject["id"])});
    }
    (!bare(&out)).then_some(out)
}

/// One simulate call for the draft on screen.
pub fn simulate_body(def: &Value, settings: &Value, input: &Value, setup: &Value, scripts: &Value) -> Value {
    let setup = tidy_setup(setup).unwrap_or_default();
    let mut out = json!({"definition": def, "settings": settings, "input": input, "subject": {"type": "test", "id": "1"}});
    for key in ["subject", "startAt", "state", "entry", "startEvent", "maxDays"] {
        if let Some(v) = setup.get(key) {
            out[key] = v.clone();
        }
    }
    out["script"] = json!({"nodes": tidy_scripts(scripts)});
    if let Some(events) = setup.get("events") {
        out["script"]["events"] = events.clone();
    }
    out
}

/// Scripts for no step of this draft: a subflow's, or a step's since removed.
pub fn foreign_keys(scripts: &Value, def: &Value) -> Vec<String> {
    scripts.as_object().into_iter().flatten().map(|(k, _)| k.clone()).filter(|k| !nodes(def).iter().any(|n| n["id"] == **k)).collect()
}

/// The ways a replaced step may leave by.
pub fn replace_ports(ports: Vec<Port>) -> Vec<String> {
    if ports.is_empty() { vec!["out".into()] } else { ports.into_iter().map(|p| p.id).collect() }
}

/// The events the draft starts on, each once.
pub fn event_triggers(def: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for e in list(def, "triggers").iter().filter(|t| t["type"] == "event").map(|t| text(t, "event")).filter(|e| !e.is_empty()) {
        if !out.iter().any(|x| x == e) {
            out.push(e.into());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kind(config: Value, simulate: Value) -> Option<Answer> {
        answer_kind(&json!({"id": "n", "type": "x", "config": config}), Some(&json!({"type": "x", "simulate": simulate})))
    }

    #[test]
    fn every_kind_the_server_declares_can_be_scripted() {
        let types = super::super::tests::types();
        let mut seen = 0;
        for t in types.iter().filter(|t| t["simulate"].is_object()) {
            seen += 1;
            assert!(answers(text(&t["simulate"], "kind")).is_some(), "{}", t["type"]);
        }
        assert!(seen >= 6);
        assert_eq!(kind(json!({}), Value::Null), None);
        assert_eq!(kind(json!({}), json!({"kind": "tool"})).unwrap().label, "Tool result");
        assert_eq!(kind(json!({"async": {"idPath": "callId"}}), json!({"kind": "tool"})).unwrap().label, "Job result");
        let switching = json!({"kind": "ai", "as": [{"kind": "http", "when": {"mode": "b"}}]});
        assert_eq!(kind(json!({"mode": "b"}), switching.clone()).unwrap().label, "HTTP response");
        assert_eq!(kind(json!({"mode": "a"}), switching).unwrap().label, "AI output");
        assert!(kind(json!({}), json!({"kind": "event"})).unwrap().waits && !kind(json!({}), json!({"kind": "tool"})).unwrap().waits);
    }

    #[test]
    fn nothing_said_is_nothing_saved() {
        for empty in [Value::Null, json!({}), json!({"results": [], "error": "  ", "visits": [null, null]}), json!({"afterMinutes": 5})] {
            assert_eq!(tidy_script(&empty), None);
        }
        let is = |s: Value, tidy: Value| assert_eq!(tidy_script(&s), Some(tidy));
        is(json!({"results": [{"ok": true}], "error": " boom "}), json!({"results": [{"ok": true}], "error": "boom"}));
        is(json!({"results": [null]}), json!({"results": [null]}));
        is(json!({"results": [1], "afterMinutes": 0}), json!({"results": [1], "afterMinutes": 0}));
        is(json!({"visits": [null, {"input": {"state": {}}}, {"input": {"state": {"tries": 2}}}, null, {}]}), json!({"visits": [null, null, {"input": {"state": {"tries": 2}}}]}));
        is(json!({"visits": [{"port": "busy"}]}), json!({"visits": [{"port": "busy", "output": null}]}));
        is(json!({"visits": [{"output": {"a": 1}, "afterMinutes": 3}]}), json!({"visits": [{"output": {"a": 1}, "afterMinutes": 3}]}));
        is(json!({"visits": [{"input": {"last": null}, "afterMinutes": 3}]}), json!({"visits": [{"input": {"last": null}}]}));
        assert_eq!(tidy_scripts(&json!({"a": {}, "b": {"results": [1]}, "c": {"visits": [null]}})), json!({"b": {"results": [1]}}));
    }

    #[test]
    fn a_script_in_a_few_words() {
        let says = |s: Value, k: &str| script_summary(&s, answers(k));
        assert!(says(Value::Null, "").is_empty());
        assert_eq!(says(json!({"results": [1, 2]}), "tool"), ["2 results"]);
        assert_eq!(says(json!({"results": [1]}), "event"), ["1 answer"]);
        assert_eq!(says(json!({"results": [1], "error": "x"}), ""), ["fails"]);
        assert_eq!(says(json!({"visits": [{"input": {"last": 1}}, null, {"port": "no", "input": {"event": {}}}]}), ""), ["input on visit 1, 3", "replaced on visit 3"]);
    }

    #[test]
    fn a_scenario_is_one_simulate_call() {
        assert_eq!(read_scripts(&json!([1])), json!({}));
        assert_eq!(read_scripts(&json!({"a": {"results": [1]}, "b": "nope", "c": [1], "child/step": {"error": "x"}})), json!({"a": {"results": [1]}, "child/step": {"error": "x"}}));
        assert_eq!((read_setup(&Value::Null), read_setup(&json!([]))), (json!({}), json!({})));
        assert_eq!(tidy_setup(&json!({"startAt": "", "subject": {"type": "lead", "id": ""}, "state": {}, "entry": "", "startEvent": {"name": ""}, "maxDays": 0, "events": []})), None);
        assert_eq!(tidy_setup(&json!({"subject": {"type": "lead", "id": 7}, "state": {"tries": 1}, "maxDays": 3})), Some(json!({"subject": {"type": "lead", "id": "7"}, "state": {"tries": 1}, "maxDays": 3})));
        let def = json!({"nodes": [{"id": "load"}, {"id": "call"}], "edges": [], "triggers": [{"id": "1", "type": "manual"}, {"id": "2", "type": "event", "event": "lead.assigned"}, {"id": "3", "type": "event", "event": "lead.assigned"}, {"id": "4", "type": "event", "event": ""}]});
        assert_eq!(simulate_body(&def, &json!({"a": 1}), &json!({"id": 1}), &json!({}), &json!({})), json!({"definition": def, "settings": {"a": 1}, "input": {"id": 1}, "subject": {"type": "test", "id": "1"}, "script": {"nodes": {}}}));
        let events = json!([{"at": "2026-01-05T10:00:00.000Z", "event": {"name": "call.inbound"}}]);
        let full = simulate_body(&def, &json!({}), &Value::Null, &json!({"startAt": "2026-01-05T08:00:00.000Z", "entry": "call", "events": events, "maxDays": 14}), &json!({"load": {"results": [1]}, "call": {}, "sdr/dial": {"visits": [{"port": "busy"}]}}));
        assert_eq!((&full["entry"], &full["maxDays"]), (&json!("call"), &json!(14)));
        assert_eq!(full["script"], json!({"nodes": {"load": {"results": [1]}, "sdr/dial": {"visits": [{"port": "busy", "output": null}]}}, "events": events}));
        assert_eq!(foreign_keys(&json!({"load": {}, "gone": {}, "sdr/dial": {}}), &def), ["gone", "sdr/dial"]);
        assert_eq!(replace_ports(vec![]), ["out"]);
        assert_eq!(event_triggers(&def), ["lead.assigned"]);
    }
}
