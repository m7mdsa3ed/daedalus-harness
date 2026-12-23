//! What a walk can offer as the answer to a question: what the saved scenarios say for that step,
//! and the answers that are obvious from the question itself.

use super::{
    meta,
    model::{Types, list, node, number, text, truthy},
    readable::clip,
    scenario::{read_scripts, replaced},
};
use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq)]
pub struct Suggestion {
    pub id: String,
    pub label: String,
    pub value: Option<Value>,
    pub error: Option<String>,
}

fn gives(id: impl Into<String>, label: impl Into<String>, value: Value) -> Suggestion {
    Suggestion { id: id.into(), label: label.into(), value: Some(value), error: None }
}

pub fn kind_label(kind: &str) -> &'static str {
    match kind {
        "step" => "Step",
        "tool" => "Tool call",
        "http" => "HTTP request",
        "ai" => "AI output",
        "classify" => "Classification",
        "reply" => "Agent reply",
        "person" => "Waiting for a person",
        "event" => "Waiting for an event",
        _ => "Waiting for a job",
    }
}

/// What a scenario's overrides call a step: its id, or `slug/id` inside a subflow.
pub fn step_key(a: &Value) -> String {
    match text(a, "signal") {
        "" | "simulated" => text(a, "nodeId").into(),
        signal => format!("{signal}/{}", text(a, "nodeId")),
    }
}

/// Can be done for real.
pub fn live(kind: &str) -> bool {
    matches!(kind, "tool" | "http" | "classify" | "ai" | "reply")
}
pub fn waits(kind: &str) -> bool {
    matches!(kind, "event" | "person" | "operation")
}
pub fn can_fail(kind: &str) -> bool {
    !matches!(kind, "event" | "person")
}
/// Exactly `{ timeout: true }`: the wait's own timeout decides.
pub fn is_timeout(v: &Value) -> bool {
    *v == json!({"timeout": true})
}

fn from_scenario(q: &Value, sim: &Value, answered: &[Value]) -> Option<Suggestion> {
    let key = step_key(q);
    let scripts = read_scripts(&sim["overrides"]);
    let script = scripts.get(&key)?;
    let name = Some(text(sim, "name")).filter(|n| !n.is_empty()).unwrap_or("Unnamed");
    let id = format!("saved:{}", text(sim, "id"));
    let kind = text(q, "kind");
    if kind == "step" {
        let visit = list(script, "visits").get(q["visit"].as_u64()?.checked_sub(1)? as usize).filter(|v| v.is_object())?;
        if replaced(visit) {
            return Some(gives(id, format!("{name}: leaves by {}", visit["port"].as_str().unwrap_or("its first port")), visit.clone()));
        }
        return truthy(&visit["input"]).then(|| gives(id, format!("{name}: changes what it reads"), visit.clone()));
    }
    let n = answered.iter().filter(|a| a["kind"] == q["kind"] && step_key(a) == key).count();
    let results = list(script, "results");
    let Some(last) = results.len().checked_sub(1) else {
        let error = text(script, "error");
        return (!error.is_empty() && can_fail(kind)).then(|| Suggestion { id, label: format!("{name}: fails"), value: None, error: Some(error.into()) });
    };
    // A wait takes one answer each time and then times out; anything else repeats its last.
    if matches!(kind, "event" | "person") {
        return Some(match results.get(n) {
            Some(r) => gives(id, name, r.clone()),
            None => gives(id, format!("{name}: nobody answers (its answers ran out)"), json!({"timeout": true})),
        });
    }
    let at = n.min(last);
    Some(gives(id, if last > 0 { format!("{name} (#{})", at + 1) } else { name.into() }, results[at].clone()))
}

/// What the saved scenarios answer, the one the walk started like first, each distinct answer once.
pub fn saved(q: &Value, scenarios: &[Value], answered: &[Value], first: Option<&str>) -> Vec<Suggestion> {
    let mut ordered: Vec<&Value> = scenarios.iter().collect();
    ordered.sort_by_key(|s| first.is_none_or(|f| s["id"] != f));
    let mut out: Vec<Suggestion> = Vec::new();
    for found in ordered.into_iter().filter_map(|s| from_scenario(q, s, answered)) {
        if !out.iter().any(|o| o.value == found.value && o.error == found.error) {
            out.push(found);
        }
    }
    out
}

pub fn presets(q: &Value, def: &Value, types: &Types) -> Vec<Suggestion> {
    let r = &q["request"];
    let timeout = |label: &str| gives("preset:timeout", label, json!({"timeout": true}));
    match text(q, "kind") {
        "http" => vec![gives("preset:200", "200 OK", json!({"status": 200, "body": {}})), gives("preset:500", "500 server error", json!({"status": 500, "body": {"error": "Internal Server Error"}}))],
        "reply" => vec![gives("preset:text", "Replies with text", json!("Done.")), gives("preset:failed", "The turn fails", json!({"status": "failed", "error": "Simulated failure"}))],
        "event" => vec![gives("preset:arrives", "The event arrives", json!({})), timeout("Nobody sends it: the wait times out")],
        "operation" => vec![gives("preset:done", "The job finishes", json!({})), timeout("It never finishes: the wait times out")],
        "person" => {
            let own = node(def, text(q, "nodeId")).filter(|_| q["signal"] == "simulated");
            let outcomes = own.map_or_else(|| vec!["approve".into(), "reject".into()], |n| meta::ports(n, types.of(n)).into_iter().map(|p| p.id).filter(|id| id != "timeout").collect::<Vec<_>>());
            outcomes.into_iter().map(|o| gives(format!("preset:outcome:{o}"), format!("Answers \"{o}\""), json!(o))).chain([timeout("Nobody answers: the wait times out")]).collect()
        }
        "tool" => vec![gives("preset:empty", "Empty result", json!({}))],
        "ai" => vec![gives("preset:empty", "Empty output", if truthy(&r["schema"]) { json!({}) } else { json!("") })],
        "classify" => {
            let questions = list(r, "questions");
            if questions.is_empty() {
                return Vec::new();
            }
            let pick = |first: bool| -> Value {
                let end = |c: &Value, key: &str, part: &str| if first { list(c, key).first() } else { list(c, key).last() }.map(|v| v[part].clone());
                let one = |c: &Value| match text(c, "type") {
                    "choice" => end(c, "options", "value").unwrap_or_default(),
                    "score" => end(c, "levels", "score").unwrap_or(json!(0)),
                    _ => number(if first { 0.9 } else { 0.1 }),
                };
                Value::Object(questions.iter().map(|c| (text(c, "id").to_string(), one(c))).collect())
            };
            vec![gives("preset:first", "Yes / first option / first level", pick(true)), gives("preset:last", "No / last option / last level", pick(false))]
        }
        _ => Vec::new(),
    }
}

/// What the answer's box holds.
pub fn effect_hint(kind: &str) -> &'static str {
    match kind {
        "tool" => "The tool's result as the following steps read it: an object, a list or a string.",
        "http" => "{ status, body }",
        "ai" => "The step's output: an object for a step with a schema, else a string.",
        "classify" => "Per question id: a 0..1 score (yes/no), an option value (choice) or a level number (score).",
        "reply" => "\"reply text\", { text, object?, durationSeconds? }, { skipped: \"why\" }, or { status: \"failed\" | \"cancelled\", error? }",
        "event" => "The event payload (event.*). { \"timeout\": true } alone: nobody sends it and the wait times out.",
        "person" => "\"outcome\", or { outcome, values }. { \"timeout\": true } alone: nobody answers.",
        "operation" => "The job's output. { \"timeout\": true } alone: it never finishes.",
        _ => "",
    }
}

fn cut(s: &str, n: usize) -> String {
    if s.chars().count() > n { clip(s, n - 2, "...") } else { s.into() }
}

/// One line saying what an answer was.
pub fn answer_line(a: &Value) -> String {
    let error = text(a, "error");
    if !error.is_empty() {
        return format!("fails: {error}");
    }
    let (v, kind) = (&a["value"], text(a, "kind"));
    match kind {
        "step" if replaced(v) => format!("gives back{}", v["port"].as_str().filter(|p| !p.is_empty()).map_or(String::new(), |p| format!(" by {p}"))),
        "step" if truthy(&v["input"]) => {
            let keys = v["input"].as_object().map(|o| o.keys().cloned().collect::<Vec<_>>().join(", ")).filter(|k| !k.is_empty());
            format!("runs with its {} changed", keys.unwrap_or("input".into()))
        }
        "step" => "runs".into(),
        _ if waits(kind) && is_timeout(v) => "times out".into(),
        "person" => format!("answers {}", v.as_str().unwrap_or(text(v, "outcome"))).trim().into(),
        "event" => "event arrives".into(),
        "operation" => "job finishes".into(),
        "reply" => match (v.as_str(), v["skipped"].as_str(), v["status"].as_str(), v["text"].as_str()) {
            (Some(s), ..) => format!("replies: {}", cut(s, 50)),
            (_, Some(why), ..) => format!("skipped: {}", cut(why, 50)),
            (_, _, Some(status), _) => format!("turn {status}"),
            (.., Some(s)) => format!("replies: {}", cut(s, 50)),
            _ => "replies".into(),
        },
        "http" => format!("HTTP {}", if v["status"].is_null() { "200".into() } else { super::model::said(&v["status"]) }),
        _ => cut(&if v.is_null() { "{}".into() } else { v.to_string() }, 60),
    }
}

/// What doing it for real does, when that is more than cost model time. It then has to be allowed.
pub fn live_warning(q: &Value, server: impl Fn(&str) -> String) -> Option<String> {
    let r = &q["request"];
    match text(q, "kind") {
        "tool" => Some(format!("This calls {}.{} for real with these arguments. A tool that writes changes real data, and nothing undoes it.", server(text(r, "server")), text(r, "tool"))),
        "http" => {
            let method = r["method"].as_str().unwrap_or("GET").to_uppercase();
            (method != "GET").then(|| format!("This sends a real {method} request to {}.", r["url"].as_str().unwrap_or("the URL in the request")))
        }
        "reply" if r["thread"] == "session" => Some("This step replies in the session's own thread, which cannot run dry: the agent's turn runs for real there, and whatever it does is real.".into()),
        _ => None,
    }
}

pub fn live_hint(q: &Value) -> &'static str {
    match text(q, "kind") {
        "reply" if q["request"]["thread"] == "session" => "Runs a real agent turn in the session's thread (not dry) and fills in its reply.",
        "reply" => "Runs a real agent turn as a dry run, in a thread of its own, and fills in its reply.",
        "ai" | "classify" => "Asks the model for real (one model call) and fills in what came back.",
        _ => "Makes this request for real and fills in what came back.",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scenario_answers_each_time_with_its_next_result() {
        let sims = [json!({"id": "1", "name": "One", "overrides": {"ask": {"results": ["approve"]}, "load": {"results": [1, 2]}, "bad": {"error": "no"}, "s": {"visits": [null, {"port": "busy", "output": null}]}}}), json!({"id": "2", "name": "Two", "overrides": {"load": {"results": [1]}, "child/x": {"results": [3]}}})];
        let q = |kind: &str, id: &str, visit: usize| json!({"kind": kind, "nodeId": id, "signal": "simulated", "visit": visit});
        let labels = |q: &Value, answered: &[Value], first: Option<&str>| saved(q, &sims, answered, first).into_iter().map(|s| s.label).collect::<Vec<_>>();
        let load = q("tool", "load", 1);
        assert_eq!(labels(&load, &[], None), ["One (#1)"], "the second says the same");
        assert_eq!(labels(&load, &[], Some("2")), ["Two"]);
        assert_eq!(labels(&load, &[load.clone(), load.clone()], None), ["One (#2)", "Two"], "the last repeats");
        let ask = q("person", "ask", 1);
        assert_eq!(labels(&ask, &[], None), ["One"]);
        assert_eq!(labels(&ask, &[ask.clone()], None), ["One: nobody answers (its answers ran out)"]);
        assert_eq!(labels(&q("tool", "bad", 1), &[], None), ["One: fails"]);
        assert_eq!((labels(&q("step", "s", 1), &[], None).len(), labels(&q("step", "s", 2), &[], None)), (0, vec!["One: leaves by busy".to_string()]));
        assert_eq!(labels(&json!({"kind": "tool", "nodeId": "x", "signal": "child", "visit": 1}), &[], None), ["Two"]);
    }

    #[test]
    fn an_answer_in_one_line() {
        let says = |kind: &str, v: Value| answer_line(&json!({"kind": kind, "value": v}));
        assert_eq!(says("step", json!({"port": "no"})), "gives back by no");
        assert_eq!(says("step", json!({"input": {"last": 1}})), "runs with its last changed");
        assert_eq!((says("step", Value::Null), says("event", json!({"timeout": true}))), ("runs".into(), "times out".into()));
        assert_eq!((says("person", json!({"outcome": "approve"})), says("http", json!({"status": 500}))), ("answers approve".into(), "HTTP 500".into()));
        assert_eq!(says("reply", json!("x".repeat(60))), format!("replies: {}...", "x".repeat(47)));
        assert_eq!(answer_line(&json!({"kind": "tool", "error": "no"})), "fails: no");
    }

    #[test]
    fn the_obvious_answers() {
        let def = json!({"nodes": [{"id": "a", "type": "ask", "config": {}}]});
        let types = Types::new(vec![json!({"type": "ask", "ports": [{"id": "yes"}, {"id": "timeout"}]})]);
        let ids = |q: Value| presets(&q, &def, &types).into_iter().map(|s| s.id).collect::<Vec<_>>();
        assert_eq!(ids(json!({"kind": "person", "nodeId": "a", "signal": "simulated"})), ["preset:outcome:yes", "preset:timeout"]);
        assert_eq!(ids(json!({"kind": "person", "nodeId": "a", "signal": "child"})).len(), 3);
        let c = presets(&json!({"kind": "classify", "request": {"questions": [{"id": "q"}, {"id": "c", "type": "choice", "options": [{"value": "x"}, {"value": "y"}]}, {"id": "s", "type": "score", "levels": [{"score": 1}, {"score": 5}]}]}}), &def, &types);
        assert_eq!((c[0].value.clone().unwrap(), c[1].value.clone().unwrap()), (json!({"q": 0.9, "c": "x", "s": 1}), json!({"q": 0.1, "c": "y", "s": 5})));
        assert!(live_warning(&json!({"kind": "http", "request": {"method": "get"}}), |s| s.into()).is_none());
        assert!(live_warning(&json!({"kind": "http", "request": {"method": "post", "url": "u"}}), |s| s.into()).unwrap().contains("real POST request to u"));
    }
}
