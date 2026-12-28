//! Reading a tool call: what it is, what it acted on, what it answered. A port of
//! client/src/lib/tools. No view matches a vendor tool name; a new runtime's tool is an edit here.

use crate::{fold::{Tool, text, vendor}, wire::one_line};
pub use crate::fold::Tool as ToolRef;
use serde_json::Value;

mod brought;
mod browser;
mod describe;
pub mod google;
mod handed;
pub mod harness;
pub mod knowledge;
mod plan;
mod questions;
mod reply;
mod unwrapped;
mod web;
pub use describe::{command_title, echoes};
pub use handed::{agent_label, errand, launch, message, sends_out};
pub use brought::{findings, is_tool_search, skill, skill_body, tool_search};
pub use knowledge::knowledge;
pub use plan::{plan_call, plan_heading, plan_refused, plan_todos};
pub use browser::{Browser, browser, element, is_browser};
pub use questions::{asks, questions};
pub use reply::{Reply, media, reply, whole_reply};
pub use unwrapped::{of_request, unwrap};

/// Everything a step's words are looked through with, to be made ready while nobody waits: the first
/// row of steps would make them all at once.
pub fn patterns() -> impl Iterator<Item = &'static fn()> {
    describe::PATTERNS.iter().chain(web::PATTERNS).chain(browser::PATTERNS)
}
pub use web::{Hit, Web, display_url, is_error, is_search, read_web, site, web};

fn is_name(title: &str) -> bool {
    let rest = title.strip_prefix("mcp__").unwrap_or(title);
    let mut chars = rest.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// The name an update declares, or a title that is itself a name.
pub fn declared_name(update: &Value) -> Option<String> {
    if let Some(name) = update["name"].as_str().map(str::trim).filter(|n| !n.is_empty()) {
        return Some(name.to_lowercase());
    }
    let title = update["title"].as_str()?.trim();
    is_name(title).then(|| title.to_lowercase())
}

pub fn identity(tool: &Tool) -> Option<String> {
    if let Some(name) = text(&vendor(&tool.meta, "claudeCode")["toolName"]) {
        return Some(name.to_lowercase());
    }
    if let Some(name) = &tool.name {
        return Some(name.clone());
    }
    let title = tool.title.trim();
    is_name(title).then(|| title.to_lowercase())
}

/// `mcp__server__tool` and `mcp.server.tool`.
pub fn parse_mcp(name: &str) -> Option<(String, String)> {
    if let Some(rest) = name.strip_prefix("mcp.") {
        let (server, tool) = rest.split_once('.')?;
        return Some((server.into(), tool.into()));
    }
    let rest = name.strip_prefix("mcp__")?;
    match rest.split_once("__") {
        Some((server, tool)) if !server.is_empty() => Some((server.into(), tool.into())),
        _ => Some((rest.into(), String::new())),
    }
}

pub fn leaf(name: &str) -> String {
    match parse_mcp(name) {
        Some((server, tool)) => if tool.is_empty() { server } else { tool },
        None => name.into(),
    }
}

pub fn bare(tool: &Tool) -> String {
    identity(tool).map(|n| leaf(&n)).unwrap_or_default()
}

pub fn words(value: &str) -> String {
    let mut spaced = String::new();
    let mut last_lower = false;
    for c in value.chars() {
        if c.is_uppercase() && last_lower {
            spaced.push(' ');
        }
        last_lower = c.is_lowercase() || c.is_ascii_digit();
        spaced.push(if matches!(c, '_' | '-') { ' ' } else { c });
    }
    spaced
        .split_whitespace()
        .map(|w| match w.to_lowercase().as_str() {
            "websearch" => "Web Search".into(),
            "webfetch" => "Web Fetch".into(),
            _ => capital(w),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn capital(word: &str) -> String {
    let mut chars = word.chars();
    chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

/// The Daedalus agent's `repl`: one call whose input is a program and whose calls are rows of their own.
pub fn is_script(tool: &Tool) -> bool {
    matches!(tool.name.as_deref().unwrap_or(&tool.title), "repl") && tool.raw_input["code"].is_string()
}

/// The workflow that a runtime (Claude Code) starts with this call and goes on with by itself: its id, which
/// is in the call's answer.
pub fn launched(tool: &Tool) -> Option<String> {
    let said = &vendor(&tool.meta, "claudeCode")["toolResponse"];
    if text(&said["transcriptDir"]).is_some() {
        return text(&said["taskId"]);
    }
    let blocks = || tool.content.iter().filter(|_| !tool.raw_output.is_string()).filter_map(|b| b["content"]["text"].as_str());
    let id = tool.raw_output.as_str().or_else(|| blocks().next())?.trim_start().strip_prefix("Workflow launched in background. Task ID: ")?.split_whitespace().next()?;
    tool.raw_output.as_str().into_iter().chain(blocks()).flat_map(str::lines).any(|line| line.starts_with("Transcript dir: ")).then(|| id.to_string())
}

pub fn kind(tool: &Tool) -> &str {
    if let Some(kind) = tool.kind.as_deref().filter(|k| *k != "other") {
        return kind;
    }
    match bare(tool).as_str() {
        "bash" | "shell" | "run" | "execute" | "terminal" => "execute",
        "read" | "readfile" | "read_file" | "cat" | "ls" | "list" => "read",
        "write" | "writefile" | "write_file" | "edit" | "editfile" | "multiedit" | "str_replace" | "apply_patch" | "notebookedit" => "edit",
        "glob" | "grep" | "search" | "find" => "search",
        "webfetch" | "web_fetch" | "fetch" | "fetch_url" | "fetch_page" | "read_url" | "websearch" | "web_search" | "search_web"
        | "exa_search" | "brave_web_search" | "tavily_search" => "fetch",
        _ => "other",
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Edit {
    pub path: Option<String>,
    pub old: String,
    pub new: String,
}

/// The first of these keys that holds a string.
fn any(input: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| text(&input[*k]))
}

const PATHS: &[&str] = &["file_path", "filePath", "path"];
const OLD: &[&str] = &["old_string", "oldString", "old_str"];
const NEW: &[&str] = &["new_string", "newString", "new_str"];

pub fn edits(tool: &Tool) -> Vec<Edit> {
    let input = &tool.raw_input;
    let path = any(input, PATHS).or_else(|| text(tool.locations.first().map_or(&Value::Null, |l| &l["path"])));
    let read = |v: &Value| Some(Edit { path: any(v, PATHS).or_else(|| path.clone()), old: any(v, OLD)?, new: any(v, NEW)? });
    let nested: Vec<Edit> = ["edits", "replacements", "changes"]
        .iter()
        .find_map(|k| input[*k].as_array())
        .into_iter()
        .flatten()
        .filter_map(read)
        .collect();
    if !nested.is_empty() {
        return nested;
    }
    if let Some(single) = read(input) {
        return vec![single];
    }
    if matches!(bare(tool).as_str(), "write" | "writefile" | "write_file" | "create_file") {
        if let Some(new) = any(input, &["content", "new_source"]) {
            return vec![Edit { path, old: String::new(), new }];
        }
    }
    // An AIR runtime keeps the text out of the input: the diff block is the source.
    tool.content
        .iter()
        .filter(|b| b["type"] == "diff")
        .map(|b| Edit {
            path: text(&b["path"]),
            old: b["oldText"].as_str().unwrap_or_default().into(),
            new: b["newText"].as_str().unwrap_or_default().into(),
        })
        .collect()
}

/// Whether it carries a change, without reading the text of it.
pub fn has_diff(tool: &Tool) -> bool {
    tool.content.iter().any(|b| b["type"] == "diff")
}

pub fn text_of(value: &Value) -> Option<String> {
    text(value)
}

/// What a search was told besides its pattern.
pub fn flags(tool: &Tool) -> Vec<String> {
    let input = &tool.raw_input;
    let mut out = Vec::new();
    if input["-i"] == true {
        out.push("case-insensitive".into());
    }
    if input["multiline"] == true {
        out.push("multiline".into());
    }
    out.extend(["-A", "-B", "-C"].iter().filter_map(|k| input[*k].as_i64().map(|n| format!("{k} {n}"))));
    out.extend(text(&input["output_mode"]).filter(|m| m != "content").map(|m| m.replace('_', " ")));
    out.extend(text(&input["type"]).map(|t| format!("type {t}")));
    out.extend(input["head_limit"].as_i64().map(|n| format!("first {n}")));
    out
}

#[cfg(test)]
pub fn diff_stats(edits: &[Edit]) -> (usize, usize) {
    let (mut added, mut removed) = (0, 0);
    for edit in edits {
        let mut counts = std::collections::HashMap::<&str, usize>::new();
        if !edit.old.is_empty() {
            edit.old.split('\n').for_each(|l| *counts.entry(l).or_default() += 1);
        }
        for line in edit.new.split('\n') {
            match counts.get_mut(line) {
                Some(n) if *n > 0 => *n -= 1,
                _ => added += 1,
            }
        }
        removed += counts.values().sum::<usize>();
    }
    (added, removed)
}

fn blocks_text(blocks: &[Value]) -> Option<String> {
    // A picture is drawn beside the words, and its bytes are not some of them.
    let blocks: Vec<&Value> = blocks.iter().filter(|b| ![&b["type"], &b["content"]["type"]].iter().any(|t| matches!(t.as_str(), Some("image" | "audio")))).collect();
    let parts: Vec<String> = blocks
        .iter()
        .filter_map(|b| b.as_str().map(str::to_string).or_else(|| text(&b["content"]["text"])).or_else(|| text(&b["text"])))
        .collect();
    (parts.len() == blocks.len()).then(|| parts.join("\n"))
}

pub fn stringify(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks_text(blocks).unwrap_or_else(|| pretty(value)),
        Value::Object(map) => {
            for key in ["output", "formatted_output"] {
                if let Some(s) = value[key].as_str() {
                    return s.into();
                }
            }
            let streams: Vec<&str> = ["stdout", "stderr"].iter().filter_map(|k| value[*k].as_str()).collect();
            if !streams.is_empty() {
                return streams.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n");
            }
            for key in ["text", "result"] {
                if let Some(s) = value[key].as_str() {
                    return s.into();
                }
            }
            for key in ["result", "content"] {
                if map.get(key).is_some_and(|v| v.is_object() || v.is_array()) {
                    return stringify(&value[key]);
                }
            }
            pretty(value)
        }
        other => other.to_string(),
    }
}

pub fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_default()
}

const MAX_OUTPUT: usize = 20_000;

/// All of what the call answered.
fn answer(tool: &Tool) -> String {
    let full = match &tool.terminal {
        Some(t) if !t.data.is_empty() => t.data.clone(),
        _ if !tool.raw_output.is_null() => stringify(&tool.raw_output),
        _ => tool.content.iter().filter_map(|b| text(&b["content"]["text"])).collect::<Vec<_>>().join("\n"),
    };
    strip_ansi(&full)
}

/// What the call answered, cut at a size a row can draw.
pub fn output(tool: &Tool) -> String {
    let full = answer(tool);
    match full.char_indices().nth(MAX_OUTPUT) {
        Some((cut, _)) => format!("{}\n... output cut here", &full[..cut]),
        None => full,
    }
}

/// What a search answered. A match is a line, so what is cut off is not said in one.
pub fn found(tool: &Tool) -> String {
    web::cut(&answer(tool), 60_000).0
}

/// Whether the call answered anything to read. A row asks each time it is drawn, so this stops at the
/// first word instead of going through all of the answer.
pub fn answered(tool: &Tool) -> bool {
    let says = |text: &str| plain(text).any(|c| !c.is_whitespace());
    match &tool.terminal {
        Some(t) if !t.data.is_empty() => says(&t.data),
        _ => match &tool.raw_output {
            Value::Null => tool.content.iter().any(|b| b["content"]["text"].as_str().is_some_and(says)),
            Value::String(text) => says(text),
            other => says(&stringify(other)),
        },
    }
}

/// The letters of what a terminal was sent, without what only it understands.
fn plain(text: &str) -> impl Iterator<Item = char> + '_ {
    let mut chars = text.chars();
    std::iter::from_fn(move || loop {
        match chars.next()? {
            '\u{1b}' => match chars.next() {
                Some('[') => while chars.next().is_some_and(|c| !('@'..='~').contains(&c)) {},
                Some(']') => while chars.next().is_some_and(|c| c != '\u{7}') {},
                _ => {}
            },
            '\r' => {}
            c => return Some(c),
        }
    })
}

pub fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    out.extend(plain(text));
    out
}

pub fn exit_code(tool: &Tool) -> Option<i64> {
    tool.terminal.as_ref().and_then(|t| t.exit_code).or_else(|| ["exitCode", "exit_code"].iter().find_map(|k| tool.raw_output[*k].as_i64()))
}

/// The first so many letters of something.
pub fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((cut, _)) => format!("{}\u{2026}", &text[..cut]),
        None => text.into(),
    }
}

pub fn first_line(value: &str) -> String {
    let mut lines = value.lines().filter(|l| !l.trim().is_empty());
    let head = lines.next().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
    if lines.next().is_some() { format!("{head} \u{2026}") } else { head }
}

/// Words of several lines as a title and what goes under it: the first line, and all the others.
fn headed(words: &str) -> (String, Option<String>) {
    let (head, rest) = words.trim().split_once('\n').unwrap_or((words.trim(), ""));
    (one_line(head), Some(rest.to_string()).filter(|rest| !rest.trim().is_empty()))
}

pub fn short_path(path: &str, max: usize) -> String {
    if path.chars().count() <= max {
        return path.into();
    }
    let mut out = String::new();
    for part in path.rsplit('/') {
        let next = if out.is_empty() { part.to_string() } else { format!("{part}/{out}") };
        if !out.is_empty() && next.chars().count() + 2 > max {
            break;
        }
        out = next;
    }
    format!("\u{2026}/{out}")
}

pub fn mcp(tool: &Tool) -> Option<(String, String, Value)> {
    let input = &tool.raw_input;
    if let (Some(server), Some(name)) = (text(&input["server"]), text(&input["tool"])) {
        if tool.meta["is_mcp_tool_call"] == true || input.get("arguments").is_some() {
            return Some((server, name, input["arguments"].clone()));
        }
    }
    let (server, name) = parse_mcp(&identity(tool)?)?;
    Some((server, name, input.clone()))
}

const SUBJECTS: &[&str] = &[
    "query", "q", "search", "pattern", "command", "url", "uri", "path", "file", "file_path", "filePath", "sql", "task_id", "taskId", "issue",
    "repo", "owner", "name", "title", "subject", "symbol", "prompt", "description", "id",
];

/// What a call is said as. Nothing in it is cut: a place with less room does that itself.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Heading {
    /// One line, however long.
    pub title: String,
    pub detail: Option<String>,
    pub file: Option<String>,
    /// Set for an MCP call: drawn as the server's name, then the tool's.
    pub server: Option<String>,
}

pub fn heading(tool: &Tool) -> Heading {
    let input = &tool.raw_input;
    if asks(tool) {
        let asked: Vec<String> = input["questions"].as_array().into_iter().flatten().filter_map(|q| text(&q["question"])).collect();
        let detail = if let [only] = asked.as_slice() { only.trim().to_string() } else { format!("{} questions", asked.len()) };
        return Heading { title: "Ask the user".into(), detail: Some(detail), server: mcp(tool).map(|(server, ..)| words(&server)), ..Default::default() };
    }
    if let Some(found) = tool_search(tool) {
        let detail = found.query.clone().or_else(|| Some(found.selected.iter().map(|n| words(&leaf(n))).collect::<Vec<_>>().join(", ")).filter(|d| !d.is_empty()));
        return Heading { title: if found.query.is_some() { "Search tools" } else { "Load tools" }.into(), detail, ..Default::default() };
    }
    if let Some(call) = google::google(tool) {
        return Heading { title: call.heading(tool), server: Some(call.service.name().into()), ..Default::default() };
    }
    if let Some(sent) = message(tool) {
        return Heading { title: if sent.to.is_empty() { "Message agent".into() } else { format!("Message {}", agent_label(&sent.to)) }, detail: sent.summary, ..Default::default() };
    }
    if let Some(sent) = errand(tool) {
        return Heading { title: sent.title, detail: sent.detail, ..Default::default() };
    }
    let handed = |tool: &Tool| launch(tool).and_then(|l| Some((l.description.clone().or_else(|| l.prompt.as_deref().map(|p| headed(p).0)).or_else(|| l.agent.clone())?, [l.agent, l.model].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ")))).map(|(title, who)| (title, Some(who).filter(|w| !w.is_empty())));
    let said = plan_heading(tool).or_else(|| harness::harness(tool).map(|h| h.heading(tool))).or_else(|| knowledge(tool).map(|k| (k.heading(), None))).or_else(|| browser(tool).map(|b| b.heading())).or_else(|| skill(tool).map(|s| (format!("Load skill: {}", s.name), s.args))).or_else(|| handed(tool));
    if let Some((title, detail)) = said {
        return Heading { title, detail, ..Default::default() };
    }
    if let Some((query, url)) = web(tool) {
        if let Some(query) = query {
            return Heading { title: format!("Search the web for \u{201c}{}\u{201d}", one_line(&query)), ..Default::default() };
        }
        if let Some(url) = url {
            return Heading { title: format!("Fetch {}", display_url(&url)), ..Default::default() };
        }
    }
    if let Some((server, name, args)) = mcp(tool) {
        let detail = any(&args, SUBJECTS).map(|s| s.trim().to_string());
        let server = words(&server);
        let label = words(&name);
        let label = label.strip_prefix(&format!("{server} ")).unwrap_or(&label).to_string();
        return Heading { title: label, detail, server: Some(server), ..Default::default() };
    }
    let kind = kind(tool);
    let title = tool.title.trim();
    let said = text(&vendor(&tool.meta, "air")["commandTitle"])
        .or_else(|| text(&vendor(&tool.meta, "claudeCode")["title"]))
        .or_else(|| text(&input["description"]))
        .or_else(|| (!title.is_empty() && !is_name(title)).then(|| title.to_string()));
    if let Some(command) = text(&input["command"]) {
        // What the agent called it is often only the command again.
        let title = said.filter(|s| !echoes(s, &command)).map_or_else(|| command_title(&command), |s| one_line(&s));
        return Heading { title, detail: Some(command.trim().to_string()), ..Default::default() };
    }
    let verb = match kind {
        "read" => "Read",
        "edit" => "Edit",
        "delete" => "Delete",
        "move" => "Move",
        "search" => "Search",
        "execute" => "Run",
        "fetch" => "Fetch",
        _ => "",
    };
    let search = kind == "search";
    let target = if search { any(input, &["pattern", "query"]) } else { None };
    let file = if target.is_some() { None } else { any(input, PATHS).or_else(|| any(input, &["notebook_path"])) }
        .or_else(|| if target.is_none() { text(tool.locations.first().map_or(&Value::Null, |l| &l["path"])) } else { None })
        .map(|p| p.replace('\\', "/"));
    if let Some(path) = file {
        let name = path.rsplit('/').next().unwrap_or(&path);
        // The title usually repeats the file, which is drawn beside it as a chip.
        let title = said
            .map(|s| s.replace(&path, "").replace(name, "").split_whitespace().collect::<Vec<_>>().join(" "))
            .map(|s| s.trim_matches(|c: char| " -:,`'\"".contains(c)).to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| verb.to_string());
        return Heading { title, file: Some(path), ..Default::default() };
    }
    let target = target.or_else(|| any(input, &["query", "url", "prompt"]));
    match (said, target) {
        (Some(said), target) => match target.map(|t| t.trim().to_string()).filter(|t| one_line(t) != one_line(&said)) {
            Some(target) => Heading { title: one_line(&said), detail: Some(target), ..Default::default() },
            None => {
                let (title, detail) = headed(&said);
                Heading { title, detail, ..Default::default() }
            }
        },
        (None, Some(target)) => {
            let (title, detail) = headed(&target);
            Heading { title: if verb.is_empty() { title } else { format!("{verb} {title}") }, detail, ..Default::default() }
        }
        (None, None) => Heading { title: identity(tool).map(|n| words(&leaf(&n))).unwrap_or_else(|| title.into()), ..Default::default() },
    }
}

pub fn language(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
        "ts" | "mts" | "cts" => "typescript",
        "tsx" => "tsx",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "py" => "python",
        "rb" => "ruby",
        "go" => "go",
        "rs" => "rust",
        "java" => "java",
        "kt" => "kotlin",
        "swift" => "swift",
        "c" | "h" => "c",
        "cpp" | "cc" | "hpp" => "cpp",
        "cs" => "csharp",
        "php" => "php",
        "sh" | "bash" | "zsh" | "fish" => "bash",
        "json" => "json",
        "yaml" | "yml" => "yaml",
        "toml" => "toml",
        "sql" => "sql",
        "css" | "scss" => "css",
        "html" => "html",
        "xml" | "svg" => "xml",
        "md" | "mdx" => "markdown",
        _ => "text",
    }
}

/// A run reporting back, as the harness and Claude Code both write it into a message.
#[derive(Debug, Default, PartialEq)]
pub struct Notice {
    pub status: String,
    pub summary: String,
    pub result: Option<String>,
    pub failures: Vec<(String, String)>,
    pub agents: Option<i64>,
    pub duration_ms: Option<i64>,
    pub tokens: Option<i64>,
    pub calls: Option<i64>,
    /// The run or the task it is about, and the thread of the one agent it had.
    pub id: String,
    pub thread: Option<String>,
}

impl Notice {
    /// What it is about, without how it ended, and whether it was a workflow.
    pub fn name(&self) -> (String, bool) {
        let ended = self.status.replace('_', " ");
        let said = self.summary.split_once(&format!(" {ended}")).map_or(self.summary.as_str(), |(name, _)| name).trim();
        match said.strip_prefix("Workflow \"").and_then(|rest| rest.strip_suffix('"')) {
            Some(name) => (name.into(), true),
            None if said.is_empty() => ("Background task".into(), false),
            None => (said.into(), self.agents.is_some_and(|n| n > 1)),
        }
    }
}

pub fn notice(text: &str) -> Option<Notice> {
    let body = text.trim().strip_prefix("<task-notification>")?.split("</task-notification>").next()?;
    fn tag<'a>(body: &'a str, name: &str) -> Option<&'a str> {
        let rest = body.split_once(&format!("<{name}>"))?.1;
        Some(rest.split(&format!("</{name}>")).next()?.trim())
    }
    let mut failures: Vec<(String, String)> = Vec::new();
    for line in ["failures", "failed-agents"].iter().filter_map(|t| tag(body, t)).flat_map(str::lines).map(str::trim).filter(|l| !l.is_empty()) {
        // `[stage] failed: why` from the one, `step: why` from the other.
        let named = line.strip_prefix('[').and_then(|l| l.split_once(']')).map(|(who, why)| (who, why.trim().trim_start_matches("failed:"))).or_else(|| line.split_once(": ").filter(|(who, _)| who.len() <= 60));
        match (named, failures.last_mut()) {
            (Some((who, why)), _) => failures.push((who.trim().into(), why.trim().into())),
            // A message that wrapped belongs to the failure before it.
            (None, Some(last)) => last.1 = format!("{} {line}", last.1),
            _ => {}
        }
    }
    let usage = tag(body, "usage").unwrap_or_default();
    let number = |name: &str| tag(usage, name).and_then(|v| v.parse().ok());
    let summary = tag(body, "summary").unwrap_or_default();
    Some(Notice {
        status: tag(body, "status").unwrap_or_default().into(),
        summary: summary.split(" (askId ").next().unwrap_or(summary).into(),
        result: tag(body, "result").or_else(|| tag(body, "output")).filter(|r| !matches!(*r, "" | "null" | "{}" | "[]" | "\"\"")).map(|r| {
            // One step's answer is wrapped in an object with one key.
            match serde_json::from_str::<Value>(r) {
                Ok(Value::Object(o)) if o.len() == 1 => o.values().next().and_then(Value::as_str).map_or_else(|| r.to_string(), |s| s.trim().to_string()),
                _ => r.to_string(),
            }
        }),
        failures,
        agents: number("agent_count"),
        duration_ms: number("duration_ms"),
        tokens: number("subagent_tokens"),
        calls: number("tool_uses"),
        id: tag(body, "task-id").unwrap_or_default().into(),
        thread: tag(body, "note").and_then(|note| note.split_once("child's thread (")?.1.split(')').next()).map(str::to_string),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tool(title: &str, kind: &str, input: Value) -> Tool {
        Tool { title: title.into(), kind: Some(kind.into()), raw_input: input, ..Default::default() }
    }

    #[test]
    fn a_report_is_read_whoever_wrote_it() {
        let n = notice("<task-notification>\n<status>failed</status><summary>Audit failed (askId 12)</summary><result>{\"ask\": \" done \"}</result>\n<failures>\n[web] failed: no\nroute to host\nlint: two errors\n</failures><usage><agent_count>3</agent_count><duration_ms>9000</duration_ms></usage></task-notification>").unwrap();
        assert_eq!((n.status.as_str(), n.summary.as_str(), n.result.as_deref()), ("failed", "Audit failed", Some("done")));
        assert_eq!(n.failures, [("web".to_string(), "no route to host".to_string()), ("lint".to_string(), "two errors".to_string())]);
        assert_eq!((n.agents, n.duration_ms), (Some(3), Some(9_000)));
        assert_eq!(notice("hello <task-notification>"), None);
        let one = notice("<task-notification><task-id>r1</task-id><status>completed</status><summary>Audit: routes completed</summary><note>The task-id names this run. The child's thread (t-9) keeps it.</note><result>ok</result><usage><subagent_tokens>104</subagent_tokens><tool_uses>2</tool_uses></usage></task-notification>").unwrap();
        assert_eq!((one.id.as_str(), one.thread.as_deref(), one.tokens, one.calls), ("r1", Some("t-9"), Some(104), Some(2)));
        assert_eq!(one.name(), ("Audit: routes".to_string(), false));
        let run = Notice { status: "budget_exceeded".into(), summary: "Workflow \"Release\" budget exceeded: agents".into(), ..Default::default() };
        assert_eq!(run.name(), ("Release".to_string(), true));
    }

    #[test]
    fn a_file_is_a_chip_and_not_said_twice() {
        let h = heading(&tool("Read README.md", "read", json!({"path": "docs/README.md"})));
        assert_eq!((h.title.as_str(), h.file.as_deref()), ("Read", Some("docs/README.md")));
    }

    #[test]
    fn a_command_leads_with_what_it_is_for() {
        let h = heading(&tool("Build the project", "execute", json!({"command": "make all", "description": "Build the project"})));
        assert_eq!((h.title.as_str(), h.detail.as_deref()), ("Build the project", Some("make all")));
    }

    #[test]
    fn a_command_has_a_short_title_and_is_whole_under_it() {
        let script = format!("cd /srv\npython3 - <<'PY'\nprint('{}')\nPY", "x".repeat(300));
        let of = |title: &str, input: Value| { let h = heading(&tool(title, "execute", input)); (h.title, h.detail) };
        assert_eq!(of("Count them", json!({"command": script, "description": "Count them"})), ("Count them".into(), Some(script.clone())));
        // With no words of its own it is called after what it runs.
        for title in ["", script.as_str()] {
            assert_eq!(of(title, json!({"command": script})), ("Run python3".into(), Some(script.clone())));
        }
        let long = format!("./deploy.sh --prod {}", "y".repeat(200));
        assert_eq!(of("./deploy.sh --prod yyyy...", json!({"command": long})), ("Run deploy.sh".into(), Some(long.clone())));
    }

    #[test]
    fn mcp_calls_name_their_server() {
        // The harness's own servers have headings of their own.
        let mut t = tool("mcp__linear__linear_close_issue", "other", json!({"title": "Ship it"}));
        t.name = Some("mcp__linear__linear_close_issue".into());
        let h = heading(&t);
        assert_eq!((h.server.as_deref(), h.title.as_str(), h.detail.as_deref()), (Some("Linear"), "Close Issue", Some("Ship it")));
    }

    #[test]
    fn an_air_edit_is_read_from_its_diff_block() {
        let mut t = tool("Edit a.rs", "edit", json!({"file_path": "a.rs"}));
        t.content = vec![json!({"type": "diff", "path": "a.rs", "oldText": "a\nb", "newText": "a\nc\nd"})];
        assert_eq!(diff_stats(&edits(&t)), (2, 1));
    }

    #[test]
    fn output_drops_terminal_escapes() {
        assert_eq!(strip_ansi("\u{1b}[31mred\u{1b}[0m\r\n"), "red\n");
    }

    #[test]
    fn colours_and_blanks_are_not_an_answer() {
        let of = |said: &str| Tool { raw_output: said.into(), ..Default::default() };
        assert!(answered(&of("\u{1b}[31m x")));
        assert!(!answered(&of("\u{1b}[31m\u{1b}[0m \r\n")));
        assert!(!answered(&Tool::default()));
    }
}
