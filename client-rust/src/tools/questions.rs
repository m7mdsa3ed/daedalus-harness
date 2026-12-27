//! The questions a call asked and what was answered. A port of extractQuestions in
//! client/src/lib/tools/structured.ts.

use super::{Tool, answer, bare};
use crate::fold::{text, vendor};
use regex::Regex;
use serde_json::Value;
use std::{collections::HashMap, sync::LazyLock};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Question {
    pub question: String,
    pub header: Option<String>,
    pub multi: bool,
    /// Each option's label, and what it says under it.
    pub options: Vec<(String, Option<String>)>,
    /// What was chosen. An entry that is no option's label was typed.
    pub answer: Vec<String>,
    pub notes: Option<String>,
}

/// Whether the call asks something, without reading what was answered.
pub fn asks(tool: &Tool) -> bool {
    matches!(bare(tool).as_str(), "askuserquestion" | "ask_user_question" | "ask_user" | "question" | "ask")
        && tool.raw_input["questions"].as_array().is_some_and(|l| l.iter().any(|q| text(&q["question"]).is_some()))
}

pub fn questions(tool: &Tool) -> Vec<Question> {
    if !asks(tool) {
        return Vec::new();
    }
    let mut asked: Vec<Question> = tool.raw_input["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|q| {
            Some(Question {
                question: text(&q["question"])?,
                header: text(&q["header"]),
                multi: q["multiSelect"] == true,
                options: q["options"].as_array().into_iter().flatten().filter_map(|o| Some((text(&o["label"])?, text(&o["description"])))).collect(),
                ..Default::default()
            })
        })
        .collect();
    let said = Said::read(tool, &asked);
    for (n, q) in asked.iter_mut().enumerate() {
        let of = |map: &HashMap<String, Vec<String>>| map.get(&q.question).or_else(|| map.get(q.header.as_ref()?)).cloned();
        let picks = of(&said.by_key).or_else(|| said.by_place.get(&n).cloned()).unwrap_or_default();
        q.notes = said.notes.get(&q.question).or_else(|| said.notes.get(q.header.as_ref()?)).cloned();
        q.answer = picks.into_iter().flat_map(|pick| apart(pick, q)).collect();
    }
    asked
}

/// Several picks may come as one line with commas, and one label may hold a comma of its own.
fn apart(pick: String, q: &Question) -> Vec<String> {
    let known = |label: &str| q.options.iter().any(|(l, _)| l == label);
    if known(&pick) {
        return vec![pick];
    }
    let parts: Vec<&str> = pick.split(',').map(str::trim).filter(|p| !p.is_empty()).collect();
    let listed = if q.multi { parts.iter().any(|p| known(p)) } else { !parts.is_empty() && parts.iter().all(|p| known(p)) };
    if listed { parts.into_iter().map(str::to_string).collect() } else { vec![pick] }
}

/// The answers as they were found. Runtimes do not agree on where they go or on what they are filed
/// under: the question, its header, or only its place.
#[derive(Default)]
struct Said {
    by_key: HashMap<String, Vec<String>>,
    by_place: HashMap<usize, Vec<String>>,
    notes: HashMap<String, String>,
}

impl Said {
    /// The first place that names a question wins, and the prose is read last.
    fn read(tool: &Tool, asked: &[Question]) -> Self {
        let mut said = Self::default();
        let words = answer(tool);
        let parsed = serde_json::from_str::<Value>(words.trim()).unwrap_or_default();
        let raw = &tool.raw_output;
        for source in [&tool.raw_input, &raw["result"]["structuredContent"], &raw["result"], raw, &vendor(&tool.meta, "claudeCode")["toolResponse"], &parsed] {
            said.structured(if source["answers"].is_null() { source } else { &source["answers"] });
            for (key, note) in source["annotations"].as_object().into_iter().flatten() {
                if let Some(note) = text(&note["notes"]) {
                    said.notes.entry(key.clone()).or_insert(note);
                }
            }
        }
        said.arrows(&words, asked);
        said.quoted(&words);
        said
    }

    fn structured(&mut self, value: &Value) {
        match value {
            Value::Array(list) => {
                for (n, entry) in list.iter().enumerate() {
                    let given = ["answer", "answers", "selected", "value"].iter().map(|k| &entry[*k]).find(|v| !v.is_null());
                    let Some(picks) = given.and_then(picks) else { continue };
                    if let Some(key) = text(&entry["question"]).or_else(|| text(&entry["header"])) {
                        self.by_key.entry(key).or_insert_with(|| picks.clone());
                    }
                    self.by_place.entry(n).or_insert(picks);
                }
            }
            Value::Object(map) => {
                for (key, entry) in map {
                    if let Some(picks) = picks(entry) {
                        self.by_key.entry(key.clone()).or_insert(picks);
                    }
                }
            }
            _ => {}
        }
    }

    /// The Daedalus agent's own answer: each question, and what was said under it behind an arrow.
    fn arrows(&mut self, words: &str, asked: &[Question]) {
        let mark = |q: &Question| format!("{}\n\u{2192} ", q.question);
        let mut rest = words;
        for (n, q) in asked.iter().enumerate() {
            let lead = mark(q);
            let Some(at) = rest.find(&lead) else { continue };
            rest = &rest[at + lead.len()..];
            let end = asked.get(n + 1).and_then(|next| rest.find(&format!("\n\n{}", mark(next)))).unwrap_or(rest.len());
            let given = rest[..end].trim();
            if !given.is_empty() && given != "(no answer)" {
                self.by_key.entry(q.question.clone()).or_insert_with(|| vec![given.into()]);
            }
            rest = &rest[end..];
        }
    }

    /// Claude Code's sentence: "Q"="A", "Q2"="A2".
    fn quoted(&mut self, words: &str) {
        static PAIR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""((?:[^"\\]|\\.)+)"="((?:[^"\\]|\\.)*)""#).unwrap());
        for pair in PAIR.captures_iter(words) {
            let given = pair[2].trim();
            if !given.is_empty() {
                self.by_key.entry(pair[1].to_string()).or_insert_with(|| vec![given.into()]);
            }
        }
    }
}

fn picks(value: &Value) -> Option<Vec<String>> {
    let list: Vec<String> = match value {
        Value::String(s) => vec![s.trim().to_string()],
        Value::Array(list) => list.iter().filter_map(|e| text(e).or_else(|| text(&e["label"])).or_else(|| text(&e["value"]))).collect(),
        _ => Vec::new(),
    };
    Some(list.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>()).filter(|l| !l.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn asked(name: &str, questions: Value, output: Value) -> Tool {
        Tool { name: Some(name.into()), raw_input: json!({"questions": questions}), raw_output: output, ..Default::default() }
    }

    fn given(tool: &Tool) -> Vec<Vec<String>> {
        questions(tool).into_iter().map(|q| q.answer).collect()
    }

    #[test]
    fn an_answer_behind_an_arrow_is_read_whole() {
        let list = json!([
            {"question": "Stop it?\n\nIt is running.", "options": [{"label": "Stop, then edit", "description": "d"}, {"label": "Stop"}]},
            {"question": "Why?"},
            {"question": "Else?"},
        ]);
        let tool = asked("ask_user", list, json!("Stop it?\n\nIt is running.\n\u{2192} Stop, then edit\n\nWhy?\n\u{2192} one, two\n\nthree\n\nElse?\n\u{2192} (no answer)"));
        assert_eq!(given(&tool), [vec!["Stop, then edit".to_string()], vec!["one, two\n\nthree".to_string()], vec![]]);
        assert_eq!(questions(&tool)[0].options[0], ("Stop, then edit".to_string(), Some("d".to_string())));
    }

    #[test]
    fn answers_are_found_wherever_a_runtime_puts_them() {
        let list = json!([{"question": "Which?", "header": "Pick", "multiSelect": true, "options": [{"label": "A"}, {"label": "B"}]}]);
        let both = [vec!["A".to_string(), "B".to_string()]];
        let name = "askuserquestion";
        assert_eq!(given(&asked(name, list.clone(), json!({"answers": {"Which?": "A, B"}}))), both);
        assert_eq!(given(&asked(name, list.clone(), json!({"answers": {"Pick": ["A", "B"]}}))), both);
        assert_eq!(given(&asked(name, list.clone(), json!({"answers": [{"answer": ["A", "B"]}]}))), both);
        assert_eq!(given(&asked(name, list.clone(), json!("User has answered your questions: \"Which?\"=\"A, B\". You can now continue"))), both);
        assert_eq!(given(&asked(name, list, json!("The user skipped the question."))), [Vec::<String>::new()]);
    }

    #[test]
    fn a_folded_call_says_what_it_asked() {
        let detail = |list: Value| super::super::heading(&asked("ask_user", list, Value::Null)).detail;
        assert_eq!(detail(json!([{"question": "Which one?\n\nMore on it."}])).as_deref(), Some("Which one?\n\nMore on it."));
        assert_eq!(detail(json!([{"question": "A"}, {"question": "B"}])).as_deref(), Some("2 questions"));
    }

    #[test]
    fn a_call_that_asks_nothing_is_not_one() {
        assert!(!asks(&asked("ask", json!([]), Value::Null)));
        assert!(!asks(&asked("read", json!([{"question": "Q"}]), Value::Null)));
        assert!(asks(&asked("mcp__desk__ask_user", json!([{"question": "Q"}]), Value::Null)));
    }
}
