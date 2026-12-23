//! A run's log read as what each step did. A visit opens when the step starts and closes when it is
//! done, so a step that ran twice is two of them.

use super::trace;
use super::words::text;
use serde_json::{Map, Value};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Went {
    Running,
    Done,
    Wrong,
}

#[derive(Clone, Debug)]
pub struct Visit {
    pub key: i64,
    pub node: String,
    pub started: i64,
    pub ended: Option<i64>,
    pub went: Went,
    pub port: Option<String>,
    pub output: Value,
    pub error: Option<String>,
    /// Its settings as they were worked out when it started.
    pub config: Value,
}

pub fn visits(timeline: &[Value]) -> Vec<Visit> {
    let mut out: Vec<Visit> = Vec::new();
    let mut open: Vec<usize> = Vec::new();
    for e in timeline {
        let Some(node) = e["nodeId"].as_str().filter(|n| !n.is_empty()) else { continue };
        let kind = e["type"].as_str().unwrap_or_default();
        let (at, data) = (e["at"].as_i64().unwrap_or(0), &e["data"]);
        let fresh = |config: Value| Visit { key: e["id"].as_i64().unwrap_or(at), node: node.into(), started: at, ended: None, went: Went::Running, port: None, output: Value::Null, error: None, config };
        let held = open.iter().position(|n| out[*n].node == node);
        match kind {
            "node.start" => {
                held.map(|n| open.remove(n));
                open.push(out.len());
                out.push(fresh(if data["config"].is_object() { data["config"].clone() } else { Value::Null }));
            }
            // `node.end` closes nothing here, as in the web client: a run's last step stays open.
            "node.done" | "node.error" => {
                let n = match held {
                    Some(n) => open.remove(n),
                    // A handler's step, or one from before starts were written down.
                    None => {
                        out.push(fresh(Value::Null));
                        out.len() - 1
                    }
                };
                let v = &mut out[n];
                v.ended = Some(at);
                if kind == "node.error" {
                    v.went = Went::Wrong;
                    v.error = Some(data["error"].as_str().or(data["message"].as_str()).map_or_else(|| trace::line(data), str::to_string));
                } else {
                    v.went = Went::Done;
                    v.port = data["port"].as_str().map(str::to_string);
                    v.output = data["output"].clone();
                }
            }
            _ => {}
        }
    }
    out
}

/// What a step answered in words, wherever its output keeps them.
pub fn reply(v: &Value) -> Option<String> {
    fn find(v: &Value, depth: usize) -> Option<String> {
        if depth > 4 {
            return None;
        }
        match v {
            Value::String(s) => match trace::unwrap_json(s) {
                Some(inner) => find(&inner, depth + 1),
                None => Some(s.clone()),
            },
            Value::Object(o) => ["text", "reply", "answer", "preview"].iter().find_map(|k| o.get(*k)).and_then(|v| find(v, depth + 1)),
            _ => None,
        }
    }
    find(v, 0)
}

/// The structured half of an answer, when the step asked for one.
fn structured(v: &Value, depth: usize) -> Option<Map<String, Value>> {
    if depth > 4 {
        return None;
    }
    match v {
        Value::String(s) => structured(&trace::unwrap_json(s)?, depth + 1),
        Value::Object(o) => match o.get("object") {
            Some(Value::Object(found)) => Some(found.clone()),
            _ => structured(o.get("preview")?, depth + 1),
        },
        _ => None,
    }
}

const FENCE: &str = "```json";

/// Where the last `json` fence is, and what is in it.
fn last_fence(text: &str) -> Option<(std::ops::Range<usize>, &str)> {
    let mut found = None;
    let mut from = 0;
    while let Some(at) = text[from..].find(FENCE).map(|n| n + from) {
        let after = at + FENCE.len();
        let line = text[after..].find('\n').filter(|n| text[after..after + n].trim().is_empty());
        let Some(start) = line.map(|n| after + n + 1) else {
            from = after;
            continue;
        };
        let (body, end) = match text[start..].find("\n```") {
            Some(n) => (start + n, start + n + 4),
            None => (text.len(), text.len()),
        };
        found = Some((at..end, &text[start..body]));
        from = end;
    }
    found
}

/// A step's answer as its words and its report, each said once.
pub fn answer(output: &Value) -> (String, Option<Map<String, Value>>) {
    let given = structured(output, 0);
    let Some(said) = reply(output) else { return (String::new(), given) };
    let fence = last_fence(&said);
    let report = given.or_else(|| match serde_json::from_str(fence.as_ref()?.1) {
        Ok(Value::Object(o)) => Some(o),
        // Cut by its cap: it stays in the words, where it reads as code.
        _ => None,
    });
    let words = match (&report, fence) {
        (Some(_), Some((at, _))) => format!("{}{}", &said[..at.start], &said[at.end..]).trim().to_string(),
        _ => said,
    };
    (words, report)
}

/// A report's short values, its long texts, and what is nested, in the order they came.
#[allow(clippy::type_complexity)]
pub fn parts(report: &Map<String, Value>) -> (Vec<(String, Value)>, Vec<(String, String)>, Map<String, Value>) {
    let (mut facts, mut texts, mut rest) = (Vec::new(), Vec::new(), Map::new());
    for (key, v) in report.iter().filter(|(_, v)| !trace::blank(v)) {
        match v {
            Value::String(s) if s.chars().count() > 40 || s.contains('\n') => texts.push((key.clone(), s.clone())),
            Value::Object(_) | Value::Array(_) => {
                rest.insert(key.clone(), v.clone());
            }
            _ => facts.push((key.clone(), v.clone())),
        }
    }
    (facts, texts, rest)
}

/// `openIssues`, `open_issues` and `open-issues` are all "open issues".
pub fn label(key: &str) -> String {
    let mut out = String::new();
    let mut low = false;
    for ch in key.chars() {
        if ch == '_' || ch == '-' {
            if !out.ends_with(' ') {
                out.push(' ');
            }
        } else {
            if low && ch.is_ascii_uppercase() {
                out.push(' ');
            }
            out.push(ch);
        }
        low = ch.is_ascii_lowercase();
    }
    out
}

/// What a step told somebody, read off the shape of its settings and never its type.
#[derive(Clone, Debug, PartialEq)]
pub struct Message {
    pub title: String,
    pub body: String,
    pub level: String,
    pub data: Value,
}

pub fn message(config: &Value) -> Option<Message> {
    let pick = |keys: &[&str]| keys.iter().filter_map(|k| config[*k].as_str()).find(|s| !s.trim().is_empty()).unwrap_or_default().to_string();
    let title = pick(&["title", "subject"]);
    let level = config["level"].as_str().filter(|l| matches!(*l, "warn" | "error")).unwrap_or("info").to_string();
    (!title.is_empty()).then(|| Message { title, body: pick(&["body", "message", "text", "content"]), level, data: config["data"].clone() })
}

/// The notices each visit sent, by its place, and the ones no visit owns.
pub fn placed(visits: &[Visit], notices: &[Value]) -> (Vec<Vec<Value>>, Vec<Value>) {
    let mut left: Vec<Value> = notices.to_vec();
    let own = visits
        .iter()
        .map(|v| {
            let (mine, others) = std::mem::take(&mut left).into_iter().partition(|n: &Value| {
                let at = n["createdAt"].as_i64().unwrap_or(0);
                text(&n["ref"]["nodeId"]) == v.node && at >= v.started - 1000 && v.ended.is_none_or(|end| at <= end + 1000)
            });
            left = others;
            mine
        })
        .collect();
    (own, left)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    fn log(rows: &[(&str, &str, i64, Value)]) -> Vec<Value> {
        rows.iter().enumerate().map(|(n, (node, kind, at, data))| json!({"id": n, "nodeId": node, "type": kind, "at": at, "data": data})).collect()
    }

    #[test]
    fn a_step_that_ran_twice_is_two_visits() {
        let v = visits(&log(&[
            ("a", "node.start", 1, json!({"config": {"x": 1}})),
            ("a", "node.done", 5, json!({"port": "out", "output": 1})),
            ("b", "node.start", 6, json!({})),
            ("b", "node.error", 7, json!({"error": "It broke"})),
            ("a", "node.start", 8, json!({})),
        ]));
        assert_eq!(v.iter().map(|v| (v.node.as_str(), v.went, v.ended)).collect::<Vec<_>>(), [("a", Went::Done, Some(5)), ("b", Went::Wrong, Some(7)), ("a", Went::Running, None)]);
        assert_eq!(v[0].config, json!({"x": 1}));
        assert_eq!(v[1].error.as_deref(), Some("It broke"));
    }

    #[test]
    fn a_step_with_no_start_still_shows() {
        let v = visits(&log(&[("h", "node.done", 4, json!({"output": "x"}))]));
        assert_eq!((v[0].started, v[0].went), (4, Went::Done));
    }

    #[test]
    fn a_report_is_taken_out_of_the_words_around_it() {
        let (words, report) = answer(&json!({"text": "Before\n```json\n{\"status\": \"ok\"}\n```\nAfter"}));
        assert_eq!(words, "Before\n\nAfter");
        assert_eq!(report.unwrap()["status"], "ok");
        // Half of one is left where it was.
        let (words, report) = answer(&json!("Before\n```json\n{\"status\": \"o"));
        assert!(report.is_none() && words.contains("```json"));
    }

    #[test]
    fn an_answer_with_a_shape_gives_the_shape() {
        let (words, report) = answer(&json!({"preview": "{\"text\": \"Done\", \"object\": {\"n\": 1}}"}));
        assert_eq!((words.as_str(), report.unwrap()["n"].as_i64()), ("Done", Some(1)));
        assert_eq!(answer(&json!({"count": 1})), (String::new(), None));
    }

    #[test]
    fn a_report_is_sorted_by_the_shape_of_what_it_holds() {
        let report = json!({"ok": true, "n": 3, "short": "yes", "long": "x".repeat(41), "empty": "", "areas": {"a": 1}});
        let (facts, texts, rest) = parts(report.as_object().unwrap());
        assert_eq!((facts.len(), texts.len(), rest.len()), (3, 1, 1));
        assert_eq!(["needsReview", "open_issues", "a--b"].map(label), ["needs Review", "open issues", "a b"]);
    }

    #[test]
    fn a_notice_belongs_to_the_visit_that_was_open_when_it_was_sent() {
        let v = visits(&log(&[("n", "node.start", 10_000, json!({})), ("n", "node.done", 10_500, json!({})), ("n", "node.start", 60_000, json!({}))]));
        let note = |at: i64, node: &str| json!({"createdAt": at, "ref": {"source": "signal", "nodeId": node}});
        let (own, stray) = placed(&v, &[note(10_200, "n"), note(60_100, "n"), note(60_100, "gone")]);
        assert_eq!((own[0].len(), own[1].len(), stray.len()), (1, 1, 1));
    }

    #[test]
    fn a_message_is_known_by_its_title() {
        assert_eq!(message(&json!({"subject": "Hi", "text": "There", "level": "loud"})).map(|m| (m.body, m.level)), Some(("There".into(), "info".into())));
        assert_eq!(message(&json!({"title": " "})), None);
        assert_eq!(message(&Value::Null), None);
    }
}
