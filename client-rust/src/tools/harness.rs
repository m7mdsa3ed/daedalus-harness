//! The harness's own two tools, which reach every part of it: which operation ran, on what, and what
//! came back. A port of client/src/lib/tools/harness.ts.

use super::{Tool, bare, capital, clip, mcp, reply, words};
use crate::fold::text;
use serde_json::{Map, Value};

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
    /// What it did, for its mark. Asking what there is did nothing.
    pub fn act(&self) -> Option<Act> {
        let verb = self.operation.as_deref().filter(|_| !self.help)?.rsplit('_').next()?;
        Some(match verb {
            "list" | "search" | "browse" => Act::List,
            "get" | "stats" | "read" | "describe" | "probe" | "test" | "fetch" => Act::Get,
            "create" | "add" | "import" | "install" | "duplicate" | "comment" | "send" | "start" | "link" | "copy" => Act::Create,
            "update" | "set" | "reorder" | "rename" | "enable" | "disable" | "apply" | "write" | "complete" | "answer" | "restore" => Act::Update,
            "delete" | "remove" | "cancel" | "clear" | "reset" => Act::Delete,
            _ => Act::Run,
        })
    }

    pub fn effect(&self) -> Option<&'static str> {
        self.act().map(|act| match act {
            Act::List | Act::Get => "read",
            Act::Delete => "destroy",
            _ => "write",
        })
    }

    pub fn heading(&self) -> (String, Option<String>) {
        if self.help {
            return ("Find a harness operation".into(), self.search.clone().or_else(|| self.operation.clone()));
        }
        let subject = NAMES[..3].iter().find_map(|k| text(&self.args[*k])).map(|s| clip(&s, 48)).or_else(|| self.operation.clone());
        (self.operation.as_deref().map_or_else(|| "Run a harness operation".into(), operation_label), subject)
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

pub fn fields(record: &Map<String, Value>) -> Vec<(String, String)> {
    record.iter().map(|(k, v)| (k.clone(), in_brief(v))).filter(|(_, v)| !v.is_empty()).collect()
}

/// A list as at most three columns: what each row is called, and what says the most about it.
pub fn table(list: &[Value]) -> Option<Table> {
    let rows: Vec<&Map<String, Value>> = list.iter().map(Value::as_object).collect::<Option<_>>()?;
    let mut keys: Vec<&str> = Vec::new();
    for (key, value) in rows.iter().flat_map(|r| r.iter()) {
        if !keys.contains(&key.as_str()) && !in_brief(value).is_empty() {
            keys.push(key);
        }
    }
    let head = NAMES.iter().copied().find(|k| keys.contains(k)).or(keys.first().copied())?;
    let telling = TELLING.iter().copied().filter(|k| keys.contains(k));
    let others = keys.iter().copied().filter(|k| !TELLING.contains(k) && *k != "id" && !k.ends_with("Id"));
    let columns: Vec<&str> = std::iter::once(head).chain(telling.chain(others).filter(|k| *k != head).take(2)).collect();
    Some(Table {
        rows: rows.iter().take(10).map(|r| columns.iter().map(|k| r.get(*k).map(in_brief).unwrap_or_default()).collect()).collect(),
        columns: columns.into_iter().map(str::to_string).collect(),
        total: list.len(),
    })
}

/// The answer as data, when it is that.
pub fn data(answer: &str) -> Option<Value> {
    let answer = answer.trim();
    answer.starts_with(['{', '[']).then(|| serde_json::from_str(answer).ok()).flatten()
}

/// What a list came back with, as the few names a folded line has room for, and how many more.
pub fn names(answer: &Value) -> Option<(Vec<String>, usize)> {
    let list = answer.as_array()?;
    let named: Vec<String> = list.iter().filter_map(|v| NAMES.iter().find_map(|k| text(&v[*k]))).take(4).map(|n| clip(n.trim(), 28)).collect();
    (!named.is_empty()).then(|| (named, list.len().saturating_sub(4)))
}

/// The reading at the end of the line.
pub fn summary(call: &Harness, tool: &Tool) -> Option<String> {
    let answer = data(&reply(tool).text)?;
    if call.help {
        return answer["count"].as_u64().map(|n| format!("{n} operations"));
    }
    if let Some(list) = answer.as_array() {
        let noun = call.operation.as_deref().and_then(|o| o.split('_').next()).unwrap_or("rows");
        return Some(format!("{} {}", list.len(), if list.len() == 1 { singular(noun) } else { noun.into() }));
    }
    ["title", "name", "key", "error"].iter().find_map(|k| text(&answer[*k])).map(|l| clip(&l, 44))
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
        assert_eq!((call.heading(), call.act(), call.effect()), (("Delete project".into(), Some("Old".into())), Some(Act::Delete), Some("destroy")));
        assert!(harness(&Tool { name: Some("mcp__other__harness_run".into()), ..Default::default() }).is_none());
    }

    #[test]
    fn a_list_is_a_table_of_what_says_the_most() {
        let list = json!([{"id": "1", "name": "A", "status": "open", "projectId": "p", "note": "n"}, {"id": "2", "name": "B", "status": null}]);
        let table = table(list.as_array().unwrap()).unwrap();
        assert_eq!((table.columns, table.rows, table.total), (vec!["name".into(), "status".into(), "note".into()], vec![vec!["A".into(), "open".into(), "n".into()], vec!["B".into(), String::new(), String::new()]], 2));
        assert_eq!(names(&list), Some((vec!["A".into(), "B".into()], 0)));
    }
}
