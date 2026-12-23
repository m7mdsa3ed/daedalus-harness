//! Mending a tool call instead of failing it.
//!
//! A failed call costs a round trip, and the ones that fail are nearly always
//! the same few shapes: another harness's tool name, another harness's
//! parameter name, arguments encoded twice, a number typed as a string, two
//! calls' arguments run together. None of those is ambiguous, so none needs the
//! model's help. What is ambiguous stays an ordinary tool error.

use super::schema;
use crate::messages::{kind, parts};
use crate::util::{Json, num, tail};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

/// Names other harnesses use for the same tool, punctuation gone.
const TOOLS: [(&str, &[&str]); 9] = [
    ("read_file", &["read", "readfile", "view", "cat", "openfile"]),
    ("write_file", &["write", "writefile", "create", "createfile"]),
    ("edit_file", &["edit", "editfile", "strreplace", "strreplaceeditor", "replace", "multiedit"]),
    ("bash", &["shell", "run", "runcommand", "terminal", "exec", "execute", "bashtool"]),
    ("glob", &["findfiles", "fileglob", "find", "ls"]),
    ("grep", &["search", "ripgrep", "searchfiles", "codesearch"]),
    ("write_todos", &["todowrite", "writetodos", "updatetodos", "todo", "plan", "updateplan"]),
    ("ask_user", &["askuserquestion", "askquestion", "question"]),
    ("task", &["agent", "subagent", "dispatchagent"]),
];

/// Names for the same field, taken only when the schema has it and the call
/// has not already given it.
const PARAMS: [(&str, &[&str]); 15] = [
    ("path", &["filepath", "filename", "file", "targetfile", "abspath", "dir", "directory", "folder", "root"]),
    ("content", &["contents", "text", "body", "data", "filetext", "newcontent", "newtext"]),
    ("old_string", &["oldstr", "oldstring", "old", "oldtext", "search", "find", "target"]),
    ("new_string", &["newstr", "newstring", "new", "newtext", "replacement", "replacewith"]),
    ("replace_all", &["replaceall", "all", "global", "expectedreplacements"]),
    ("command", &["cmd", "shellcommand", "script", "commands", "bashcommand", "input"]),
    ("timeout_ms", &["timeout", "timeoutms", "timeoutseconds"]),
    ("pattern", &["regex", "query", "search", "searchpattern", "globpattern", "expression", "q"]),
    ("glob", &["filepattern", "include", "filter", "fileglob", "type"]),
    ("ignore_case", &["ignorecase", "caseinsensitive", "insensitive", "i"]),
    ("offset", &["start", "startline", "from", "line", "skip"]),
    ("limit", &["count", "numlines", "lines", "max", "length", "endline"]),
    ("todos", &["items", "tasks", "todo", "entries", "list", "plan"]),
    ("prompt", &["task", "instructions", "brief", "message", "input", "goal"]),
    ("description", &["desc", "title", "name", "summary"]),
];

/// What a model wraps its arguments in when it nests one level too deep.
const WRAPPERS: [&str; 8] = ["input", "arguments", "args", "parameters", "params", "tool_input", "toolInput", "properties"];

/// How much unfinished argument text is worth holding for the next call.
const CARRY: usize = 200_000;
const PROBE_BYTES: u64 = 4_000_000;

/// A name with its case and punctuation gone.
pub fn norm(name: &str) -> String {
    name.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect()
}

/// `functions.read_file`, `Read` and `read-file` are one tool.
pub fn tool_name(name: &str, available: &[String]) -> Option<String> {
    let key = norm(name.rsplit('.').next().unwrap_or(name));
    if let Some(exact) = available.iter().find(|t| norm(t) == key) {
        return Some(exact.clone());
    }
    let alias = TOOLS.iter().find(|(_, names)| names.contains(&key.as_str())).map(|(tool, _)| *tool);
    if let Some(alias) = alias.filter(|a| available.iter().any(|t| t == a)) {
        return Some(alias.into());
    }
    // An MCP tool by its leaf, when only one has it.
    let mut leaves = available.iter().filter(|t| t.rsplit("__").next().is_some_and(|leaf| norm(leaf) == key));
    leaves.next().filter(|_| leaves.next().is_none()).cloned()
}

/// Every whole JSON value in `text`, in order, and what was left over.
fn harvest(text: &str) -> (Vec<Value>, &str) {
    let mut values = Vec::new();
    let mut rest = text.trim();
    while let Some(start) = rest.find(['{', '[']) {
        let mut stream = serde_json::Deserializer::from_str(&rest[start..]).into_iter::<Value>();
        let Some(Ok(value)) = stream.next() else { break };
        rest = rest[start + stream.byte_offset()..].trim();
        values.push(value);
    }
    (values, rest)
}

/// JSON out of prose, a fence, or a string of JSON.
fn loose(raw: &str) -> Option<Value> {
    let text = raw.trim();
    if text.is_empty() {
        return Some(Value::Object(Map::new()));
    }
    serde_json::from_str(text).ok().or_else(|| harvest(text).0.into_iter().next())
}

/// The object one level in, of `"{\"path\":…}"` or `{input: {…}}`.
fn unwrapped(mut value: Value) -> Value {
    for _ in 0..3 {
        let inner = match &value {
            Value::String(text) => loose(text).filter(|v| v.is_object() || v.is_array()),
            Value::Object(map) if map.len() == 1 => map
                .iter()
                .next()
                .filter(|(key, inner)| WRAPPERS.contains(&key.as_str()) && (inner.is_object() || inner.is_string()))
                .map(|(_, inner)| inner.clone()),
            _ => None,
        };
        match inner {
            Some(inner) => value = inner,
            None => break,
        }
    }
    value
}

/// A candidate as arguments. A bare value can only be the one thing the tool
/// needs.
fn shaped(value: Value, schema: &Value) -> Option<Map<String, Value>> {
    match value {
        Value::Null => None,
        Value::Object(map) => Some(map),
        bare => {
            let names: Vec<&String> = schema.get("properties")?.as_object()?.keys().collect();
            let only = match schema.list("required") {
                [one] => one.as_str().map(String::from),
                _ if names.len() == 1 => Some(names[0].clone()),
                _ => None,
            }?;
            Some(Map::from_iter([(only, bare)]))
        }
    }
}

fn renamed(input: Map<String, Value>, schema: &Value) -> Map<String, Value> {
    let Some(props) = schema.get("properties").and_then(Value::as_object).filter(|p| !p.is_empty()) else { return input };
    let (known, other): (Vec<_>, Vec<_>) = input.into_iter().partition(|(key, _)| props.contains_key(key));
    let mut out = Map::from_iter(known);
    for (key, value) in other {
        let k = norm(&key);
        let alias = |name: &&String| PARAMS.iter().any(|(p, names)| p == name && names.contains(&k.as_str()));
        let target = props.keys().find(|n| norm(n) == k).or_else(|| props.keys().find(alias));
        match target.filter(|t| !out.contains_key(*t)) {
            Some(target) => out.insert(target.clone(), value),
            None => out.insert(key, value), // unknown: the check's to refuse
        };
    }
    out
}

fn coerced(mut input: Map<String, Value>, schema: &Value) -> Map<String, Value> {
    for (key, value) in &mut input {
        let wanted = schema["properties"][key.as_str()].text("type").unwrap_or_default();
        let better = match (wanted, &*value) {
            (_, Value::Null) => None,
            ("number" | "integer", Value::String(text)) => text.trim().parse::<f64>().ok().filter(|n| n.is_finite()).map(num),
            ("boolean", Value::String(text)) => match text.trim().to_lowercase().as_str() {
                "true" => Some(true.into()),
                "false" => Some(false.into()),
                _ => None,
            },
            ("array", Value::String(text)) => loose(text).filter(Value::is_array),
            ("string", other) if !other.is_string() => Some(other.to_string().into()),
            _ => None,
        };
        if let Some(better) = better {
            *value = better;
        }
    }
    input
}

/// Everything required is there and nothing is left unnamed.
fn satisfies(input: &Map<String, Value>, schema: &Value) -> bool {
    let props = schema.get("properties").and_then(Value::as_object);
    schema.list("required").iter().filter_map(Value::as_str).all(|key| input.get(key).is_some_and(|v| !v.is_null()))
        && input.keys().all(|key| props.is_some_and(|p| p.contains_key(key)))
}

/// What a step's calls can lend one another.
///
/// Two calls whose arguments were merged arrive as `{…}{…}` in one and nothing
/// in the other, so what one call does not need is kept for the next. Scoped
/// to the step, because that is the scope of the damage.
#[derive(Default)]
pub struct Repair {
    pending: Vec<Value>,
    carry: String,
}

pub struct Mended {
    pub name: String,
    pub input: Value,
    pub note: String,
}

impl Repair {
    /// Forget the last step's leftovers.
    pub fn next_step(&mut self) {
        *self = Self::default();
    }

    pub fn mend(
        &mut self, name: &str, raw: &str, available: &[String], schema_of: impl Fn(&str) -> Option<Value>,
        messages: &[Value], read: &[PathBuf],
    ) -> Option<Mended> {
        let tool = if available.iter().any(|t| t == name) { name.into() } else { tool_name(name, available)? };
        let schema = schema_of(&tool)?;
        /* Behind whatever an earlier call could not finish, with nothing
           between: a head and its tail were one buffer, and the cut may be in
           the middle of a string. */
        let text = format!("{}{raw}", self.carry);
        let (values, rest) = harvest(&text);
        self.carry = if rest.contains(['{', '[']) { tail(rest, CARRY).into() } else { String::new() };
        let mut mine = if values.is_empty() { vec![loose(raw).unwrap_or_default()] } else { values };
        let own = mine.len();
        let mut chosen = None;
        let mut best = None;
        for (i, candidate) in mine.iter().chain(&self.pending).enumerate() {
            let Some(shape) = shaped(unwrapped(candidate.clone()), &schema) else { continue };
            let fixed = coerced(renamed(shape, &schema), &schema);
            if satisfies(&fixed, &schema) {
                chosen = Some((i, fixed));
                break;
            }
            best.get_or_insert(fixed);
        }
        let mut how = String::new();
        let taken = chosen.as_ref().map(|(i, _)| *i);
        if let Some(i) = taken.filter(|i| *i >= own) {
            self.pending.remove(i - own);
        }
        if let Some(i) = taken.filter(|i| *i < own) {
            mine.remove(i);
        }
        self.pending.extend(mine);
        // Last, the one argument models actually drop.
        let input = match chosen {
            Some((i, input)) => {
                if i > 0 {
                    how = "; recovered arguments merged into a sibling call".into();
                } else if !self.pending.is_empty() {
                    how = format!("; held {} salvaged argument object(s) for sibling calls", self.pending.len());
                }
                input
            }
            None => {
                let mut input = best.filter(|b| !b.contains_key("path") && schema["properties"].get("path").is_some())?;
                input.insert("path".into(), likely_path(&tool, &input, messages, read)?.into());
                how = "; filled path from the transcript".into();
                satisfies(&input, &schema).then_some(input)?
            }
        };
        let input = Value::Object(input);
        Some(Mended { note: format!("repaired tool call {name} → {tool}{how}"), name: tool, input })
    }
}

/// The file an edit meant, by evidence rather than by guess: the only one of
/// the files at hand that holds `old_string`. Several holding it is ambiguous,
/// and an edit in the wrong file is damage. None holding it is the file named
/// last, where a wrong guess can only be refused.
fn likely_path(tool: &str, input: &Map<String, Value>, messages: &[Value], read: &[PathBuf]) -> Option<String> {
    let mut candidates: Vec<String> = Vec::new();
    let named = messages.iter().rev().flat_map(|m| parts(m).iter().rev()).filter(|p| kind(p) == "tool-call");
    for path in named.filter_map(|p| p["input"].text("path")).filter(|p| !p.is_empty()) {
        if candidates.len() >= 12 {
            break;
        }
        if !candidates.iter().any(|c| c == path) {
            candidates.push(path.into());
        }
    }
    for path in read.iter().rev().map(|p| p.display().to_string()) {
        if !candidates.contains(&path) {
            candidates.push(path);
        }
    }
    if let Some(needle) = input.get("old_string").and_then(Value::as_str).filter(|n| !n.is_empty()) {
        let holding: Vec<&String> = candidates.iter().filter(|path| holds(Path::new(path), needle)).collect();
        match holding[..] {
            [only] => return Some(only.clone()),
            [] => {}
            _ => return None,
        }
    }
    candidates.into_iter().next().filter(|_| matches!(tool, "edit_file" | "read_file"))
}

fn holds(path: &Path, needle: &str) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.len() <= PROBE_BYTES)
        && std::fs::read(path).is_ok_and(|text| String::from_utf8_lossy(&text).contains(needle))
}

/// A call as it will be run, or why it will not be.
pub struct Parsed {
    pub name: String,
    pub input: Value,
    pub error: Option<String>,
}

/// Read a call against the tools there are, mending it where that is plain.
pub fn parse(
    repair: &mut Repair, name: &str, raw: &str, available: &[String],
    tool_of: impl Fn(&str) -> Option<(Value, bool)>, messages: &[Value], read: &[PathBuf],
) -> Parsed {
    let attempt = |name: &str, raw: &str| -> Result<Value, String> {
        let Some((schema, checked)) = tool_of(name) else {
            return Err(format!(
                "AI_NoSuchToolError: Model tried to call unavailable tool '{name}'. Available tools: {}.", available.join(", ")
            ));
        };
        let why = |cause: String| format!("AI_InvalidToolInputError: Invalid input for tool {name}: {cause}");
        let raw = if raw.trim().is_empty() { "{}" } else { raw };
        let value: Value = serde_json::from_str(raw)
            .map_err(|err| why(format!("AI_JSONParseError: JSON parsing failed: Text: {raw}.\nError message: {err}")))?;
        if !checked {
            return Ok(value);
        }
        schema::check(&schema, &value)
            .map_err(|issues| why(format!("AI_TypeValidationError: Type validation failed: Value: {value}.\nError message: {issues}")))
    };
    let mut error = match attempt(name, raw) {
        Ok(input) => return Parsed { name: name.into(), input, error: None },
        Err(error) => error,
    };
    let schema_of = |name: &str| tool_of(name).map(|(schema, _)| schema);
    if let Some(mended) = repair.mend(name, raw, available, schema_of, messages, read) {
        crate::log!("{}", mended.note);
        match attempt(&mended.name, &mended.input.to_string()) {
            Ok(input) => return Parsed { name: mended.name, input, error: None },
            // What is still wrong with it is the nearer thing to say.
            Err(still) => error = still,
        }
    }
    let input = serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.into()));
    Parsed { name: name.into(), input, error: Some(error) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::definition;
    use serde_json::json;

    const ALL: [&str; 6] = ["read_file", "write_file", "edit_file", "bash", "grep", "mcp__exa__crawl"];

    fn call(repair: &mut Repair, name: &str, raw: &str, messages: &[Value]) -> Parsed {
        let available = ALL.map(String::from);
        let tool = |n: &str| {
            let known = ALL.contains(&n).then_some(n)?;
            Some(if known.starts_with("mcp") { (json!({ "type": "object" }), false) } else { (definition(known).schema, true) })
        };
        parse(repair, name, raw, &available, tool, messages, &[])
    }
    fn mended(name: &str, raw: &str) -> (String, Value) {
        let got = call(&mut Repair::default(), name, raw, &[]);
        assert_eq!(got.error, None);
        (got.name, got.input)
    }

    #[test]
    fn other_harnesses_words_are_understood() {
        assert_eq!(mended("Read", r#"{"file_path":"a","limit":"5"}"#), ("read_file".into(), json!({ "path": "a", "limit": 5 })));
        assert_eq!(mended("functions.bash", r#""{\"cmd\":\"ls\"}""#), ("bash".into(), json!({ "command": "ls" })));
        assert_eq!(mended("grep", r#"{"input":{"query":"x"}}"#).1, json!({ "pattern": "x" }));
        assert_eq!(mended("bash", "```json\n{\"command\":\"ls\"}\n```").1, json!({ "command": "ls" }));
        assert_eq!(mended("crawl", "{}").0, "mcp__exa__crawl");
        assert!(call(&mut Repair::default(), "nope", "{}", &[]).error.unwrap().starts_with("AI_NoSuchToolError"));
        assert!(call(&mut Repair::default(), "grep", r#"{"bogus":1}"#, &[]).error.unwrap().contains("received undefined"));
    }

    #[test]
    fn merged_arguments_find_the_call_they_were_taken_from() {
        let mut repair = Repair::default();
        let first = call(&mut repair, "read_file", r#"{"path":"a"}{"path":"b"}"#, &[]);
        let second = call(&mut repair, "read_file", "", &[]);
        assert_eq!((first.input["path"].clone(), second.input["path"].clone()), (json!("a"), json!("b")));
        repair.next_step();
        assert!(call(&mut repair, "read_file", "", &[]).error.is_some());
        let head = call(&mut repair, "bash", r#"{"command":"a"}{"command":"b"#, &[]);
        let rest = call(&mut repair, "bash", r#" c"}"#, &[]);
        assert_eq!((head.input["command"].clone(), rest.input["command"].clone()), (json!("a"), json!("b c")));
    }

    #[test]
    fn a_dropped_path_is_the_file_that_holds_the_text() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("a"), dir.path().join("b"));
        std::fs::write(&a, "alpha").unwrap();
        std::fs::write(&b, "beta").unwrap();
        let history = [json!({ "role": "assistant", "content": [
            { "type": "tool-call", "input": { "path": a } }, { "type": "tool-call", "input": { "path": b } },
        ] })];
        let edit = |old: &str| call(&mut Repair::default(), "edit_file", &json!({ "old_string": old, "new_string": "x" }).to_string(), &history);
        assert_eq!(edit("alpha").input["path"], json!(a));
        assert_eq!(edit("neither").input["path"], json!(b));
        assert!(edit("a").error.is_some());
        let write = call(&mut Repair::default(), "write_file", r#"{"content":"x"}"#, &history);
        assert!(write.error.is_some());
    }
}
