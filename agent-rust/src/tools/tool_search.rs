//! MCP tools held back until a search loads them.
//!
//! Every linked server would otherwise add its whole tool block to every step's
//! request, used or not. So each MCP tool is deferred, however few there are:
//! the model is given the catalogue of names, and loads a schema when it wants
//! one. What a thread has loaded is read off its conversation and never stored,
//! so a reload keeps it and a compaction lets it go.

use super::{Tool, ToolSet, definition, is_plan, repair::norm};
use crate::messages::{kind, parts};
use crate::util::{Json, chars, head};
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::LazyLock;

pub const SEARCH_TOOL: &str = "search_tools";
const KEYWORD_RESULTS: usize = 5;
const SERVER_RESULTS: usize = 25;
const SYNOPSIS_CHARS: usize = 160;

/// A tool as a search sees it.
pub struct Entry {
    pub name: String,
    pub description: String,
}

/// Defer every MCP tool but those the conversation has already loaded, and the
/// plan's: a model that has to look for its planning tool plans less.
pub fn defer(set: &mut ToolSet, messages: &[Value]) {
    let names: Vec<String> =
        set.tools.keys().filter(|n| n.starts_with("mcp__") && !is_plan(n)).cloned().collect();
    if names.is_empty() {
        return;
    }
    set.loaded.replace(loaded_in(messages, &names));
    let mut entries = Vec::new();
    for name in &names {
        if let Some(tool) = set.tools.get_mut(name) {
            tool.deferred = true;
            entries.push(Entry { name: name.clone(), description: tool.spec.description.clone().unwrap_or_default() });
        }
    }
    let mut spec = definition(SEARCH_TOOL);
    spec.description = spec.description.map(|d| d + &catalogue(&entries));
    // What a search finds is loaded by the loop, which owns the set.
    let entries = std::rc::Rc::new(entries);
    set.tools.insert(SEARCH_TOOL.into(), Tool::new(spec, move |input, _| {
        let found = search(input.text("query").unwrap_or_default(), &entries);
        // The descriptions are for whoever reads the row: see `model_output`.
        let tools: Vec<Value> = entries
            .iter()
            .filter_map(|e| Some((found.iter().position(|name| *name == e.name)?, e)))
            .collect::<std::collections::BTreeMap<_, _>>()
            .into_values()
            .map(|e| json!({ "name": e.name, "description": e.description }))
            .collect();
        async move { Ok(json!({ "tools": tools })) }
    }));
}

/// What a search answered, for the set to load.
pub fn found(output: &Value) -> impl Iterator<Item = &str> {
    output.list("tools").iter().filter_map(|t| t.text("name"))
}

/// What the model reads back: the names it loaded, never their descriptions,
/// which are in the catalogue and arrive whole with the tool. A miss says what
/// to do next.
pub fn model_output(output: &Value) -> Value {
    let tools: Vec<Value> = found(output).map(|name| json!({ "name": name })).collect();
    let mut value = json!({ "tools": tools });
    if tools_empty(&value) {
        value["hint"] = "Nothing matched. Select a name from the catalogue in this tool's description.".into();
    }
    json!({ "type": "json", "value": value })
}

fn tools_empty(value: &Value) -> bool {
    value.list("tools").is_empty()
}

fn loaded_in(messages: &[Value], names: &[String]) -> HashSet<String> {
    let mut loaded = HashSet::new();
    let mut load = |name: &str| {
        if names.iter().any(|n| n == name) {
            loaded.insert(name.to_string());
        }
    };
    for part in messages.iter().flat_map(parts) {
        let tool = part.text("toolName").unwrap_or_default();
        match kind(part) {
            // One called without a search counts, so its next call has a schema.
            "tool-call" => load(tool),
            "tool-result" if tool == SEARCH_TOOL => found(&part["output"]["value"]).for_each(&mut load),
            _ => {}
        }
    }
    loaded
}

/// Every tool under its server, one line each. The whole list and not only
/// what is still held back, so it reads the same as tools load.
fn catalogue(entries: &[Entry]) -> String {
    let mut groups: IndexMap<&str, Vec<String>> = IndexMap::new();
    for entry in entries {
        let (server, leaf) = split(&entry.name);
        groups.entry(server).or_default().push(format!("  {leaf}{}", synopsis(&entry.description)));
    }
    let blocks: Vec<String> = groups
        .into_iter()
        .map(|(server, lines)| {
            let s = if lines.len() == 1 { "tool" } else { "tools" };
            format!("{server} ({} {s})\n{}", lines.len(), lines.join("\n"))
        })
        .collect();
    blocks.join("\n")
}

/// The first sentence of what a tool does, cut at a clause.
fn synopsis(description: &str) -> String {
    let text = description.split_whitespace().collect::<Vec<_>>().join(" ");
    let end = text.match_indices(['.', '!', '?']).map(|(at, _)| at + 1).find(|at| text[*at..].starts_with(' '));
    let first = text[..end.unwrap_or(text.len())].trim();
    if first.is_empty() {
        return String::new();
    }
    if chars(first) <= SYNOPSIS_CHARS {
        return format!(": {first}");
    }
    let cut = head(first, SYNOPSIS_CHARS);
    let clause = cut.rfind("; ").max(cut.rfind(", ")).filter(|at| *at > SYNOPSIS_CHARS / 2);
    format!(": {}…", cut[..clause.or(cut.rfind(' ')).unwrap_or(cut.len())].trim_end())
}

/// `mcp__<server>__<tool>`, in two.
fn split(name: &str) -> (&str, &str) {
    let mut parts = name.splitn(3, "__");
    match (parts.next(), parts.next(), parts.next()) {
        (_, Some(server), Some(leaf)) => (server, leaf),
        (first, ..) => (first.unwrap_or(name), name),
    }
}

pub fn search(query: &str, entries: &[Entry]) -> Vec<String> {
    let text = query.trim();
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    if text.get(..7).is_some_and(|start| start.eq_ignore_ascii_case("select:")) {
        let mut chosen = IndexSet::new();
        for token in text[7..].split([',', ' ', '\n', '\t']).filter(|t| !t.is_empty()) {
            chosen.extend(select(token, &names));
        }
        return chosen.into_iter().map(Into::into).collect();
    }
    /* `+gh` names a server; a `+term` that names none has to be in the tool's
       own name. */
    let (mut servers, mut required, mut words) = (HashSet::new(), Vec::new(), Vec::new());
    for token in text.split_whitespace() {
        let Some(term) = token.strip_prefix('+').filter(|t| !t.is_empty()) else {
            words.extend(tokenize(token));
            continue;
        };
        match servers_named(&norm(term.trim_end_matches("/*")), &names) {
            found if found.is_empty() => required.extend(tokenize(term)),
            found => servers.extend(found),
        }
    }
    if words.is_empty() && servers.is_empty() && required.is_empty() {
        return Vec::new();
    }
    let among = |e: &&Entry| servers.is_empty() || servers.contains(split(&e.name).0);
    // A server alone is a request for it, not for its best five.
    let whole = words.is_empty() && !servers.is_empty() && required.is_empty();
    let mut ranked: Vec<(&str, usize)> = entries
        .iter()
        .filter(among)
        .filter(|e| required.iter().all(|term| has(&tokenize(&e.name), term)))
        .map(|e| (e.name.as_str(), if words.is_empty() { 1 } else { score(e, &words) }))
        .filter(|(_, score)| *score > 0)
        .collect();
    ranked.sort_by_key(|(_, score)| std::cmp::Reverse(*score));
    /* A match under half the best is a stranger: with a server that names itself
       in every description, they would fill the five. */
    let best = ranked.first().map_or(0, |(_, score)| *score);
    let kept: Vec<String> = ranked
        .into_iter()
        .filter(|(_, score)| whole || score * 2 >= best)
        .take(if whole { SERVER_RESULTS } else { KEYWORD_RESULTS })
        .map(|(name, _)| name.into())
        .collect();
    if !kept.is_empty() || words.is_empty() {
        return kept;
    }
    /* Nothing scored: one suffix away from a name is close enough. Only the
       name, since loose text in a description is how strangers get in. */
    let terms: Vec<String> = words.iter().map(|w| norm(w)).filter(|w| w.len() >= 3).collect();
    let mut loose: Vec<(&str, usize)> = entries
        .iter()
        .filter(among)
        .map(|e| (e.name.as_str(), terms.iter().filter(|t| norm(&e.name).contains(t.as_str())).count()))
        .filter(|(_, score)| *score > 0)
        .collect();
    loose.sort_by_key(|(_, score)| std::cmp::Reverse(*score));
    loose.into_iter().take(KEYWORD_RESULTS).map(|(name, _)| name.into()).collect()
}

/// A name outranks a description, and an inflection is its stem.
fn score(entry: &Entry, words: &[String]) -> usize {
    let (name, about) = (tokenize(&entry.name), tokenize(&entry.description));
    words.iter().map(|w| if has(&name, w) { 2 } else { 0 } + usize::from(has(&about, w))).sum()
}

/// One selected name, from the exact spelling outwards. Nothing matching is
/// nothing loaded, which the model can see and answer with the whole name.
fn select<'a>(token: &str, names: &[&'a str]) -> Vec<&'a str> {
    if let Some(exact) = names.iter().find(|n| **n == token) {
        return vec![exact];
    }
    let key = norm(token);
    if key.is_empty() {
        return Vec::new();
    }
    if let Some(spelled) = names.iter().find(|n| norm(n) == key) {
        return vec![spelled];
    }
    let of = |servers: &[&str]| -> Vec<&'a str> { names.iter().copied().filter(|n| servers.contains(&split(n).0)).collect() };
    if let Some((server, leaf)) = token.split_once('/').filter(|(server, _)| !server.is_empty()) {
        let own = of(&servers_named(&norm(server), names));
        return match leaf.trim() {
            "*" | "" => own.into_iter().take(SERVER_RESULTS).collect(),
            leaf => own.into_iter().filter(|n| norm(split(n).1) == norm(leaf)).collect(),
        };
    }
    // A server's bare name is the cluster, before it is any one tool's.
    let exact: Vec<&str> = servers(names).into_iter().filter(|s| norm(s) == key).collect();
    if !exact.is_empty() {
        return of(&exact);
    }
    let leaves: Vec<&str> = names.iter().copied().filter(|n| norm(split(n).1) == key).collect();
    if leaves.len() == 1 {
        return leaves;
    }
    if key.len() > 1 { of(&servers_named(&key, names)) } else { Vec::new() }
}

fn servers<'a>(names: &[&'a str]) -> IndexSet<&'a str> {
    names.iter().map(|n| split(n).0).collect()
}

/// The servers a key names: exactly, else by prefix, else the one it
/// abbreviates. Two answering to an abbreviation load nothing: a wrong server
/// is dozens of schemas.
fn servers_named<'a>(key: &str, names: &[&'a str]) -> Vec<&'a str> {
    if key.is_empty() {
        return Vec::new();
    }
    let all = servers(names);
    let which = |test: &dyn Fn(&str) -> bool| -> Vec<&'a str> { all.iter().copied().filter(|s| test(&norm(s))).collect() };
    for found in [which(&|s| s == key), which(&|s| s.starts_with(key))] {
        if !found.is_empty() {
            return found;
        }
    }
    let abbreviated = which(&|s| {
        let mut rest = s.chars();
        key.chars().all(|c| rest.any(|r| r == c))
    });
    if key.len() >= 2 && abbreviated.len() == 1 { abbreviated } else { Vec::new() }
}

fn tokenize(text: &str) -> Vec<String> {
    static HUMP: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"([a-z\d])([A-Z])").expect("a pattern"));
    HUMP.replace_all(text, "$1 $2")
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(Into::into)
        .collect()
}

fn has(terms: &[String], term: &str) -> bool {
    terms.iter().any(|t| t == term || stem(t) == stem(term))
}

/// One inflection, not a stemmer.
fn stem(term: &str) -> String {
    let n = term.len();
    if let Some(base) = term.strip_suffix("ies").filter(|_| n > 4) {
        return format!("{base}y");
    }
    if let Some(base) = term.strip_suffix("es").filter(|_| n > 4) {
        // "boxes" loses both letters, "issues" only the last.
        let whole = base.ends_with(['s', 'x', 'z']) || base.ends_with("ch") || base.ends_with("sh");
        return if whole { base.into() } else { term[..n - 1].into() };
    }
    if n > 3 && term.ends_with('s') && !term.ends_with("ss") && !term.ends_with("us") {
        return term[..n - 1].into();
    }
    term.into()
}

/// Load what a search found, for the next step.
pub fn load(set: &ToolSet, output: &Value) {
    set.loaded.borrow_mut().extend(found(output).map(String::from));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entries() -> Vec<Entry> {
        [
            ("mcp__github__create_issue", "Create an issue. Then more."),
            ("mcp__github__list_issues", "List issues in github"),
            ("mcp__github__get_me", "Who am I"),
            ("mcp__gitlab__list_issues", "List issues"),
            ("mcp__exa__search", "Search the web"),
        ]
        .map(|(n, d)| Entry { name: n.into(), description: d.into() })
        .into()
    }

    #[test]
    fn a_selection_takes_a_name_however_it_is_spelled() {
        let e = entries();
        assert_eq!(search("select:github/create-issue, search", &e), ["mcp__github__create_issue", "mcp__exa__search"]);
        assert_eq!(search("select:mcp__github__getMe", &e), ["mcp__github__get_me"]);
        assert_eq!(search("SELECT:github/*", &e).len(), 3);
        assert_eq!(search("select:exa", &e), ["mcp__exa__search"]);
        assert!(search("select:list_issues", &e).is_empty());
        assert!(search("select:nope", &e).is_empty());
    }

    #[test]
    fn keywords_rank_and_a_plus_names_a_server() {
        let e = entries();
        assert_eq!(search("+github issue", &e), ["mcp__github__create_issue", "mcp__github__list_issues"]);
        assert_eq!(search("+gh", &e).len(), 3);
        assert_eq!(search("+git issues", &e).len(), 3);
        assert_eq!(search("web", &e), ["mcp__exa__search"]);
        assert_eq!(search("searc", &e), ["mcp__exa__search"]);
        assert!(search("+", &e).is_empty());
        assert!(search("weather", &e).is_empty());
    }

    #[test]
    fn a_conversation_remembers_what_it_loaded() {
        let names: Vec<String> = entries().into_iter().map(|e| e.name).collect();
        let history = [
            json!({ "role": "assistant", "content": [{ "type": "tool-call", "toolName": "mcp__exa__search" }] }),
            json!({ "role": "tool", "content": [{ "type": "tool-result", "toolName": SEARCH_TOOL, "output":
                { "type": "json", "value": { "tools": [{ "name": "mcp__github__get_me" }, { "name": "gone" }] } } }] }),
        ];
        let loaded = loaded_in(&history, &names);
        assert_eq!(loaded, HashSet::from(["mcp__exa__search".into(), "mcp__github__get_me".into()]));
        assert!(catalogue(&entries()).starts_with("github (3 tools)\n  create_issue: Create an issue.\n"));
        assert!(model_output(&json!({ "tools": [] }))["value"]["hint"].is_string());
    }
}
