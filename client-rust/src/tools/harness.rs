//! The harness's own two tools, which reach every part of it: which operation ran, on what, and what
//! came back. A port of client/src/lib/tools/harness.ts.

use super::{Tool, bare, capital, clip, mcp, whole_reply, words};
use crate::{fold::text, ui::time, wire::one_line};
use serde_json::{Map, Value, json};
use std::{
    borrow::Cow,
    cell::RefCell,
    collections::HashMap,
    hash::{DefaultHasher, Hash as _, Hasher as _},
    rc::Rc,
};

#[derive(Clone, Debug, PartialEq)]
pub struct Harness {
    /// It asked what there is, and ran nothing.
    pub help: bool,
    pub operation: Option<String>,
    pub args: Value,
    pub search: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Act {
    List,
    Get,
    Create,
    Update,
    Delete,
    Run,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Table {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub total: usize,
}

const VERBS: &[&str] = &[
    "list", "get", "create", "update", "delete", "set", "add", "remove", "fetch", "test", "run", "start", "complete", "reorder", "duplicate", "inject",
    "search", "install", "reset", "cancel", "answer", "comment", "link", "copy", "probe", "apply", "send", "read", "write", "describe", "browse", "import",
    "export", "enable", "disable", "restore", "clear", "rename",
];
const NAMES: &[&str] = &["name", "title", "key", "label"];
const TELLING: &[&str] = &["status", "state", "kind", "type", "agentId", "model", "cwd", "path", "method", "description"];

pub fn harness(tool: &Tool) -> Option<Harness> {
    let name = bare(tool);
    if !matches!(name.as_str(), "harness_help" | "harness_run") {
        return None;
    }
    let args = match mcp(tool) {
        Some((server, ..)) if server != "harness" => return None,
        Some((_, _, args)) => args,
        None => tool.raw_input.clone(),
    };
    let help = name == "harness_help";
    Some(Harness { help, operation: text(&args["tool"]), search: text(&args["search"]).filter(|_| help), args: if help { Value::Null } else { args["args"].clone() } })
}

fn singular(noun: &str) -> String {
    match noun.strip_suffix("ies") {
        Some(stem) => format!("{stem}y"),
        None if noun.ends_with('s') && !noun.ends_with("ss") => noun[..noun.len() - 1].into(),
        None => noun.into(),
    }
}

/// "Create task" for `tasks_create`. Only a list is of many.
pub fn operation_label(operation: &str) -> String {
    match operation.split('_').filter(|p| !p.is_empty()).collect::<Vec<_>>()[..] {
        [noun, verb] if VERBS.contains(&verb) => format!("{} {}", capital(verb), if verb == "list" { noun.into() } else { singular(noun) }),
        _ => words(operation),
    }
}

impl Harness {
    /// What it did, for its mark. Asking what there is did nothing; a call whose operation has not come
    /// yet is going to run one.
    pub fn act(&self) -> Option<Act> {
        if self.help {
            return None;
        }
        let verb = self.operation.as_deref().and_then(|o| o.rsplit('_').next()).unwrap_or_default();
        Some(match verb {
            "list" | "search" | "browse" => Act::List,
            "get" | "stats" | "read" | "describe" | "probe" | "test" | "fetch" => Act::Get,
            "create" | "add" | "import" | "install" | "duplicate" | "comment" | "send" | "start" | "link" | "copy" => Act::Create,
            "update" | "set" | "reorder" | "rename" | "enable" | "disable" | "apply" | "write" | "complete" | "answer" | "restore" => Act::Update,
            "delete" | "remove" | "cancel" | "clear" | "reset" => Act::Delete,
            _ => Act::Run,
        })
    }

    /// What the operation is on: the first word of its name.
    pub fn noun(&self) -> &str {
        self.operation.as_deref().and_then(|o| o.split('_').next()).unwrap_or_default()
    }

    /// What it was given, with what a route takes in `data` beside the rest.
    pub fn given(&self) -> Map<String, Value> {
        let mut given = self.args.as_object().cloned().unwrap_or_default();
        if let Some(Value::Object(data)) = given.get("data").cloned() {
            given.remove("data");
            given.extend(data);
        }
        given
    }

    /// The name of the one thing it is about, as it was given or else as it was answered.
    pub fn subject(&self, tool: &Tool) -> Option<String> {
        if self.act() == Some(Act::List) {
            return None;
        }
        let named = |record: &Map<String, Value>| NAMES[..3].iter().find_map(|k| record.get(*k).and_then(text));
        named(&self.given()).or_else(|| read_answer(tool)?.as_object().and_then(named)).map(|s| clip(s.trim(), 80))
    }

    pub fn heading(&self, tool: &Tool) -> (String, Option<String>) {
        if self.help {
            return ("Find a harness operation".into(), self.search.clone().or_else(|| self.operation.clone()));
        }
        let Some(operation) = self.operation.as_deref() else { return ("Run a harness operation".into(), None) };
        if operation == "sql_query" {
            return ("Query the database".into(), self.given().get("sql").and_then(text));
        }
        let label = operation_label(operation);
        (self.subject(tool).map_or_else(|| label.clone(), |s| format!("{label}: {}", one_line(&s))), None)
    }
}

/// A value as a cell. A picture is said, not spelled.
pub fn in_brief(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => match s.strip_prefix("data:") {
            Some(rest) => format!("inline {} \u{b7} {} KB", rest.split([';', ',']).next().unwrap_or_default(), s.len().div_ceil(1365)),
            None => clip(&s.split_whitespace().collect::<Vec<_>>().join(" "), 64),
        },
        Value::Array(list) if list.is_empty() => String::new(),
        Value::Array(list) => crate::ui::plural(list.len(), "item"),
        Value::Object(map) if map.is_empty() => String::new(),
        Value::Object(map) => crate::ui::plural(map.len(), "field"),
        other => other.to_string(),
    }
}

/// A field whose value is not to be read off a screen.
fn secret(key: &str) -> bool {
    let key = key.to_lowercase();
    ["apikey", "token", "secret", "password", "authorization"].iter().any(|end| key.ends_with(end))
}

/// A field's name as words: `dueAt` is "due at".
pub fn label(key: &str) -> String {
    words(key).to_lowercase()
}

fn short(key: &str, value: &Value) -> Option<String> {
    let brief = in_brief(value);
    if brief.is_empty() {
        return None;
    }
    if secret(key) {
        return Some("hidden".into());
    }
    match value {
        // A moment, as the server keeps it.
        Value::Number(n) if key.ends_with("At") => Some(n.as_i64().filter(|ms| *ms > 100_000_000_000).map_or(brief, time::day)),
        Value::Array(list) if list.iter().all(Value::is_string) => Some(clip(&list.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "), 64)),
        _ => Some(brief),
    }
}

/// Named readings of a record: each a field's key and what it says.
pub type Readings = Vec<(String, String)>;

/// A record as it is read: its short fields, and its long texts apart. Its name is said over it, and ids
/// are left to the raw data.
pub fn split(record: &Map<String, Value>) -> (Readings, Readings) {
    let (mut facts, mut texts) = (Vec::new(), Vec::new());
    for (key, value) in record {
        if key == "id" || key.ends_with("Id") || key.ends_with("Ids") || matches!(key.as_str(), "createdAt" | "updatedAt") || NAMES[..3].contains(&key.as_str()) {
            continue;
        }
        let long = value.as_str().filter(|s| !secret(key) && !s.starts_with("data:") && (s.contains('\n') || s.chars().count() > 80));
        match long {
            Some(long) => texts.push((key.clone(), long.to_string())),
            None => facts.extend(short(key, value).map(|v| (key.clone(), v))),
        }
    }
    (facts, texts)
}

/// How one thing stands, in the few fields that say it.
pub fn telling(record: &Map<String, Value>) -> Readings {
    TELLING.iter().filter_map(|k| Some((k.to_string(), short(k, record.get(*k)?)?))).take(4).collect()
}

/// The list in an answer: the answer itself, or the one list an envelope such as `{tables: [..]}` holds.
pub fn listed(answer: &Value) -> Option<&[Value]> {
    match answer {
        Value::Array(list) => Some(list),
        Value::Object(map) if !NAMES.iter().chain(&["id"]).any(|k| map.contains_key(*k)) => {
            let mut lists = map.values().filter_map(Value::as_array);
            let one = lists.next()?;
            (lists.next().is_none() && one.iter().all(Value::is_object)).then_some(one.as_slice())
        }
        _ => None,
    }
}

/// What a query answered: its columns, and each row as their values in order.
pub fn queried(answer: &Value) -> Option<Table> {
    let columns: Vec<String> = answer["fields"].as_array()?.iter().map(|f| f.as_str().or(f["name"].as_str()).unwrap_or_default().to_string()).collect();
    let rows = answer["rows"].as_array().filter(|_| !columns.is_empty())?;
    let cells = |row: &Value| (0..columns.len()).map(|n| if secret(&columns[n]) && !row[n].is_null() { "hidden".into() } else { in_brief(&row[n]) }).collect();
    Some(Table { rows: rows.iter().take(10).map(cells).collect(), total: rows.len(), columns })
}

/// The answer as data, when it is that.
pub fn data(answer: &str) -> Option<Value> {
    let answer = answer.trim();
    answer.starts_with(['{', '[']).then(|| serde_json::from_str(answer).ok()).flatten()
}

/// The answer of this call as data, read once: a list can be hundreds of kilobytes, and a line is drawn
/// far more often than it changes.
pub fn read_answer(tool: &Tool) -> Option<Rc<Value>> {
    thread_local!(static READ: RefCell<HashMap<u64, Option<Rc<Value>>>> = RefCell::default());
    let mut hash = DefaultHasher::new();
    (&tool.raw_output, &tool.content).hash(&mut hash);
    let now = hash.finish();
    if let Some(held) = READ.with_borrow(|read| read.get(&now).cloned()) {
        return held;
    }
    let fresh = data(&whole_reply(tool).text).map(Rc::new);
    READ.with_borrow_mut(|read| {
        if read.len() >= 32 {
            read.clear();
        }
        read.insert(now, fresh.clone());
    });
    fresh
}

/// The tables a description of the database names, each with its columns a line apiece.
fn schema(answer: &Value) -> Option<Vec<Value>> {
    let tables = answer["tables"].as_object()?;
    let columns = |v: &Value| v.as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join("\n");
    Some(tables.iter().map(|(name, v)| json!({"name": name, "columns": columns(v)})).collect())
}

/// What a list came back with, as the few names a folded line has room for, and how many more.
pub fn names(list: &[Value]) -> Option<(Vec<String>, usize)> {
    let named: Vec<String> = list.iter().filter_map(|v| NAMES.iter().find_map(|k| text(&v[*k]))).take(4).map(|n| clip(n.trim(), 28)).collect();
    (!named.is_empty()).then(|| (named, list.len().saturating_sub(4)))
}

/// The rows an answer holds, however this operation lays them out.
pub fn rows(answer: &Value) -> Option<Cow<'_, [Value]>> {
    schema(answer).map(Cow::Owned).or_else(|| listed(answer).map(Cow::Borrowed))
}

/// The reading at the end of the line.
pub fn summary(call: &Harness, tool: &Tool) -> Option<String> {
    let answer = read_answer(tool);
    if call.help {
        // What one operation takes comes without a count.
        let count = answer.as_ref().and_then(|a| a["count"].as_u64());
        return count.map(|n| format!("{n} operations")).or_else(|| answer.map(|_| "operations".into()));
    }
    let answer = answer?;
    if let Some(rows) = answer["rows"].as_array().filter(|_| answer["fields"].is_array()) {
        return Some(crate::ui::plural(rows.len(), "row"));
    }
    if let Some(list) = rows(&answer) {
        let noun = match call.noun() {
            "sql" => "tables",
            "" => "rows",
            noun => noun,
        };
        return Some(format!("{} {}", list.len(), if list.len() == 1 { singular(noun) } else { noun.into() }));
    }
    ["key", "status", "error"].iter().find_map(|k| text(&answer[*k])).map(|l| clip(&l, 44))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    fn run(operation: &str, args: Value) -> Tool {
        Tool { name: Some("mcp__harness__harness_run".into()), raw_input: json!({"tool": operation, "args": args}), ..Default::default() }
    }

    #[test]
    fn an_operation_is_said_as_what_it_does() {
        assert_eq!(["tasks_create", "tasks_list", "entries_get", "threads_pending_answer"].map(operation_label), ["Create task", "List tasks", "Get entry", "Threads Pending Answer"]);
        let call = harness(&run("projects_delete", json!({"name": "Old"}))).unwrap();
        assert_eq!((call.heading(&Tool::default()), call.act()), (("Delete project: Old".into(), None), Some(Act::Delete)));
        assert!(harness(&Tool { name: Some("mcp__other__harness_run".into()), ..Default::default() }).is_none());
    }

    #[test]
    fn a_call_whose_operation_has_not_come_yet_is_a_run() {
        let call = harness(&run("", Value::Null)).unwrap();
        assert_eq!((call.heading(&Tool::default()), call.act()), (("Run a harness operation".into(), None), Some(Act::Run)));
    }

    #[test]
    fn the_end_of_the_line_says_what_came_back() {
        let said = |name: &str, operation: &str, answer: Value| {
            let tool = Tool { name: Some(format!("mcp__harness__{name}")), raw_input: json!({"tool": operation}), raw_output: json!(answer.to_string()), ..Default::default() };
            summary(&harness(&tool).unwrap(), &tool)
        };
        assert_eq!(said("harness_help", "", json!({"count": 120, "operations": []})).as_deref(), Some("120 operations"));
        assert_eq!(said("harness_help", "tasks_create", json!({"name": "tasks_create", "method": "POST"})).as_deref(), Some("operations"));
        assert_eq!(said("harness_run", "projects_list", json!([{"name": "A"}, {"name": "B"}])).as_deref(), Some("2 projects"));
        assert_eq!(said("harness_run", "tasks_get", json!({"id": "1", "title": "A", "key": "T-1"})).as_deref(), Some("T-1"));
        assert_eq!(said("harness_run", "sql_query", json!({"fields": ["a"], "rows": [[1]]})).as_deref(), Some("1 row"));
    }

    #[test]
    fn the_rows_of_an_answer_are_named_however_they_are_laid_out() {
        let list = json!([{"id": "1", "name": "A"}, {"id": "2", "title": "B"}]);
        assert_eq!(names(&rows(&list).unwrap()), Some((vec!["A".into(), "B".into()], 0)));
        let schema = json!({"tables": {"tasks": ["id text not null", "title text"]}});
        assert_eq!(rows(&schema).unwrap()[0], json!({"name": "tasks", "columns": "id text not null\ntitle text"}));
    }

    #[test]
    fn an_answer_longer_than_a_pane_is_still_data() {
        let answer = json!([{"name": "A", "note": "x".repeat(30_000)}]).to_string();
        let tool = Tool { name: Some("mcp__harness__harness_run".into()), content: vec![json!({"type": "content", "content": {"type": "text", "text": answer}})], ..Default::default() };
        assert_eq!(read_answer(&tool).and_then(|v| v.as_array().map(Vec::len)), Some(1));
    }

    #[test]
    fn a_record_is_read_without_its_ids_or_its_secrets() {
        let call = harness(&run("profiles_create", json!({"data": {"name": "P", "apiKey": "sk-1", "projectId": "p", "maxOutputTokens": 5, "note": "a\nb"}}))).unwrap();
        let (facts, texts) = split(&call.given());
        assert_eq!(facts, [("apiKey".to_string(), "hidden".to_string()), ("maxOutputTokens".into(), "5".into())]);
        assert_eq!(texts, [("note".to_string(), "a\nb".to_string())]);
        assert_eq!(call.heading(&Tool::default()).0, "Create profile: P");
        let answer = json!({"fields": ["id", "apiKey"], "rows": [["1", "sk-1"]], "truncated": false});
        assert_eq!(queried(&answer).unwrap().rows, [vec!["1".to_string(), "hidden".into()]]);
        assert_eq!(listed(&json!({"tables": [{"name": "a"}]})).map(<[Value]>::len), Some(1));
        assert!(listed(&json!({"id": "1", "checklist": [{}]})).is_none());
    }
}
