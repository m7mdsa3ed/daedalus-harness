//! A search of the web and a page read off it, whoever answered. A port of client/src/lib/tools/web.ts:
//! change how an answer is read there first.

use super::{Tool, answer, bare, identity, kind};
use crate::fold::{text, vendor};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

const SEARCHES: &[&str] = &[
    "websearch", "web_search", "search_web", "web-search", "exa_search", "brave_web_search", "brave_search", "tavily_search", "google_search", "bing_search",
    "duckduckgo_search", "perplexity_search",
];
const FETCHES: &[&str] = &["webfetch", "web_fetch", "fetch_url", "fetch_page", "web-fetch", "read_url", "read_page", "exa_fetch", "tavily_extract", "fetch"];

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Hit {
    pub title: String,
    pub url: String,
    pub snippet: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Search {
    pub query: Option<String>,
    /// "search", "openPage" or "findInPage", where the runtime tells them apart.
    pub action: Option<String>,
    pub url: Option<String>,
    pub pattern: Option<String>,
    pub allowed: Vec<String>,
    pub blocked: Vec<String>,
    pub hits: Vec<Hit>,
    /// What the tool wrote besides its list.
    pub summary: Option<String>,
    /// A failure the tool folded into its answer instead of failing.
    pub error: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Page {
    pub url: String,
    /// What was asked of the page, by a tool that answers instead of returning it.
    pub prompt: Option<String>,
    pub text: String,
    pub cut: bool,
}

/// A call can be both: opening a page is one of the things a search tool does.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Web {
    pub search: Option<Search>,
    pub page: Option<Page>,
}

fn is_http(url: &str) -> bool {
    let at = url.find("://").map_or("", |n| &url[..n]);
    at.eq_ignore_ascii_case("http") || at.eq_ignore_ascii_case("https")
}

/// The arguments, which Codex keeps one level down for an MCP call.
fn args(tool: &Tool) -> &Value {
    let input = &tool.raw_input;
    if input["arguments"].is_object() && input["tool"].is_string() { &input["arguments"] } else { input }
}

/// Whether a call that names several tools, "select:websearch,webfetch", names one of these.
fn selects(tool: &Tool, names: &[&str]) -> bool {
    identity(tool).and_then(|name| name.strip_prefix("select:").map(|list| list.split(',').any(|one| names.contains(&one.trim())))).unwrap_or(false)
}

fn list(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(text).collect()
}

fn asked(tool: &Tool) -> (Option<String>, Option<String>) {
    let input = args(tool);
    let action = &input["action"];
    let several = Some(list(&action["queries"]).join(", ")).filter(|q| !q.is_empty());
    (text(&action["query"]).or(several).or_else(|| text(&input["query"])), text(&action["url"]).or_else(|| text(&input["url"])))
}

pub fn is_search(tool: &Tool) -> bool {
    let input = args(tool);
    let named = input["type"] == "webSearch" || input["action"].is_object() || SEARCHES.contains(&bare(tool).as_str()) || selects(tool, SEARCHES);
    let fetches = || {
        let (query, url) = asked(tool);
        selects(tool, &["websearch"]) && selects(tool, &["webfetch"]) && query.is_none() && url.is_some_and(|u| is_http(&u))
    };
    named && !fetches()
}

/// A search's words, or the page a fetch read, from the input alone.
pub fn web(tool: &Tool) -> Option<(Option<String>, Option<String>)> {
    let (query, url) = asked(tool);
    if is_search(tool) {
        return Some((query, url));
    }
    let fetches = FETCHES.contains(&bare(tool).as_str()) || kind(tool) == "fetch" || selects(tool, FETCHES);
    url.filter(|u| fetches && is_http(u)).map(|u| (None, Some(u)))
}

/// A page's address as a row says it: no scheme and no query.
pub fn display_url(url: &str) -> String {
    const MOST: usize = 60;
    let bare = url.split_once("://").map_or(url, |(_, rest)| rest);
    let bare = bare.strip_prefix("www.").unwrap_or(bare).split(['?', '#']).next().unwrap_or(bare).trim_end_matches('/');
    if bare.chars().count() > MOST { bare.chars().take(MOST - 1).chain(['\u{2026}']).collect() } else { bare.into() }
}

/// The site an address belongs to.
pub fn site(url: &str) -> String {
    crate::chips::host(url).split(':').next().unwrap_or_default().to_lowercase()
}

macro_rules! patterns {
    ($($name:ident $pattern:literal)*) => { $(static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($pattern).expect("a pattern"));)*
        pub(super) const PATTERNS: &[fn()] = &[$(|| { LazyLock::force(&$name); }),*];
    };
}
patterns! {
    // "Title (https://...)", which is how the ACP adapters write a runtime's own results.
    PLAIN r"^(.*?)\s*\((https?://[^\s)]+)\)\s*$"
    LINK r"^(?:[-*+]|\d+\.)?\s*\[([^\]]+)\]\((https?://[^\s)]+)\)"
    // The head of a block whose next line is the address and whose others are the snippet.
    NUMBERED r"^\s*(\d+)\.\s+(.+)$"
    LABEL r"^(Title|URL|Published|Author|Score|Highlights|Text|Summary):\s*(.*)$"
    LABELLED r"(?m)^URL:\s*https?://"
    RULE r"\n\s*---+\s*\n"
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn said(text: &str) -> Option<String> {
    Some(collapse(text)).filter(|t| !t.is_empty())
}

/// Results as data: a flat list, or pages of them under "content".
fn structured(value: &Value) -> Vec<Hit> {
    let one = |entry: &Value| {
        if entry["content"].is_array() {
            return structured(&entry["content"]);
        }
        let (Some(title), Some(url)) = (text(&entry["title"]), text(&entry["url"]).filter(|u| is_http(u))) else { return Vec::new() };
        let excerpts = || Some(list(&entry["excerpts"]).join(" "));
        let snippet = ["description", "snippet", "text"].iter().find_map(|k| text(&entry[*k])).or_else(excerpts);
        vec![Hit { title, url, snippet: snippet.and_then(|s| said(&s)) }]
    };
    value.as_array().into_iter().flatten().flat_map(one).collect()
}

fn listed(value: &Value) -> Vec<Hit> {
    ["results", "hits", "data"].iter().map(|k| &value[*k]).find(|v| !v.is_null()).map(structured).unwrap_or_default()
}

/// Exa's blocks: "Title:", "URL:" and an excerpt under "Highlights:", with a rule between two.
fn labelled(text: &str) -> Vec<Hit> {
    if !LABELLED.is_match(text) {
        return Vec::new();
    }
    let block = |block: &str| {
        let (mut title, mut url, mut excerpt, mut inside) = (String::new(), String::new(), Vec::new(), false);
        for line in block.lines().map(str::trim) {
            if let Some(label) = LABEL.captures(line) {
                let value = label[2].trim().to_string();
                inside = matches!(&label[1], "Highlights" | "Text" | "Summary");
                match &label[1] {
                    "Title" => title = value,
                    "URL" => url = value,
                    _ if inside => excerpt.push(value),
                    _ => {}
                }
            } else if inside && line != "..." {
                excerpt.push(line.to_string());
            }
        }
        (!title.is_empty() && is_http(&url)).then(|| Hit { title, url, snippet: said(&excerpt.join(" ")) })
    };
    RULE.split(text).filter_map(block).collect()
}

fn numbered(text: &str) -> Vec<Hit> {
    let mut out: Vec<Hit> = Vec::new();
    let mut now: Option<(String, Option<String>, Vec<&str>)> = None;
    fn done(now: Option<(String, Option<String>, Vec<&str>)>) -> Option<Hit> {
        let (title, url, snippet) = now?;
        Some(Hit { title, url: url?, snippet: said(&snippet.join(" ")) })
    }
    for raw in text.lines() {
        if let Some(head) = NUMBERED.captures(raw).filter(|_| now.as_ref().is_none_or(|(_, url, _)| url.is_some())) {
            out.extend(done(now.take()));
            now = Some((head[2].trim().into(), None, Vec::new()));
            continue;
        }
        let Some((title, url, snippet)) = &mut now else { continue };
        let line = raw.trim();
        if url.is_some() {
            snippet.push(line);
        } else if is_http(line) {
            *url = Some(line.into());
        } else {
            *title = collapse(&format!("{title} {line}"));
        }
    }
    out.extend(done(now));
    out
}

/// A result that is one line: its title and its address.
fn line_hit(line: &str) -> Option<Hit> {
    let found = PLAIN.captures(line).or_else(|| LINK.captures(line))?;
    let title = found[1].trim().to_string();
    (!title.is_empty()).then(|| Hit { title, url: found[2].into(), snippet: None })
}

/// The results in what was written. A page's own text is not a list, and has none.
fn written(text: &str) -> Vec<Hit> {
    let blocks = labelled(text);
    if !blocks.is_empty() {
        return blocks;
    }
    let blocks = numbered(text);
    if !blocks.is_empty() { blocks } else { text.lines().filter_map(|l| line_hit(l.trim())).collect() }
}

/// Where a runtime puts an answer that is data.
fn record(tool: &Tool) -> &Value {
    let raw = &tool.raw_output;
    [&raw["result"]["structuredContent"], &raw["result"], raw].into_iter().find(|v| v.is_object()).unwrap_or(&vendor(&tool.meta, "claudeCode")["toolResponse"])
}

fn hits(tool: &Tool, text: &str) -> Vec<Hit> {
    let known = listed(record(tool));
    if !known.is_empty() {
        return known;
    }
    let inside = if text.trim_start().starts_with('{') { serde_json::from_str::<Value>(text.trim()).map(|v| listed(&v)).unwrap_or_default() } else { Vec::new() };
    if inside.is_empty() { written(text) } else { inside }
}

/// What the tool wrote around its list, which is never a copy of the list.
fn summary(tool: &Tool, hits: &[Hit], text: &str) -> Option<String> {
    let prose: Vec<&str> = record(tool)["results"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|s| !s.trim().is_empty()).collect();
    if !prose.is_empty() {
        return Some(prose.join("\n\n").trim().into());
    }
    let known = |url: &str| hits.iter().any(|h| h.url == url);
    // An answer that is data says nothing around it.
    if hits.is_empty() || text.trim_start().starts_with(['{', '[']) && serde_json::from_str::<Value>(text.trim()).is_ok() {
        return None;
    }
    let rest: Vec<&str> = text.lines().filter(|raw| { let line = raw.trim(); !(NUMBERED.is_match(line) || known(line) || line_hit(line).is_some_and(|h| known(&h.url))) }).collect();
    let rest = rest.join("\n").trim().to_string();
    // The lines of a block's snippet are not a summary either.
    let snippets = hits.iter().filter_map(|h| h.snippet.as_deref()).any(|s| collapse(&rest).contains(&s.chars().take(40).collect::<String>()));
    (!rest.is_empty() && !snippets).then_some(rest)
}

pub(super) fn cut(text: &str, most: usize) -> (String, bool) {
    text.char_indices().nth(most).map_or_else(|| (text.into(), false), |(at, _)| (text[..at].into(), true))
}

/// Whether an answer is a failure by its own words.
pub fn is_error(text: &str) -> bool {
    text.trim_start().get(..6).is_some_and(|head| head.eq_ignore_ascii_case("error:"))
}

pub fn read_web(tool: &Tool) -> Web {
    let Some((query, url)) = web(tool) else { return Web::default() };
    let input = args(tool);
    let full = answer(tool);
    let search = is_search(tool).then(|| {
        let action = &input["action"];
        let hits = hits(tool, &full);
        let domains = |keys: [&str; 2]| keys.iter().map(|k| list(&input[*k])).find(|l| !l.is_empty()).unwrap_or_default();
        Search {
            query: query.clone(),
            action: text(&action["type"]),
            url: url.clone(),
            pattern: text(&action["pattern"]),
            allowed: domains(["allowed_domains", "allowedDomains"]),
            blocked: domains(["blocked_domains", "blockedDomains"]),
            summary: summary(tool, &hits, &full),
            error: (hits.is_empty() && is_error(&full)).then(|| full.trim()[6..].lines().next().unwrap_or_default().trim().to_string()),
            text: cut(&full, 40_000).0,
            hits,
        }
    });
    let page = url.filter(|_| query.is_none()).map(|url| {
        let (text, cut) = cut(&full, 60_000);
        Page { url, prompt: crate::fold::text(&input["prompt"]), text, cut }
    });
    Web { search, page }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(name: &str, input: Value, output: Value) -> Tool {
        Tool { title: name.into(), kind: Some("other".into()), status: "completed".into(), raw_input: input, raw_output: output, ..Default::default() }
    }
    fn found(output: Value) -> Search {
        read_web(&call("mcp__web-search__web_search", json!({"query": "gpui"}), output)).search.expect("a search")
    }
    fn hit(title: &str, url: &str, snippet: Option<&str>) -> Hit {
        Hit { title: title.into(), url: url.into(), snippet: snippet.map(str::to_string) }
    }

    #[test]
    fn results_are_read_in_every_shape_they_come_in() {
        let numbered = "1. One\n   https://a.dev/x\n   First\n   words\n\n2. Two\n   https://b.dev\n";
        let both = [hit("One", "https://a.dev/x", Some("First words")), hit("Two", "https://b.dev", None)];
        assert_eq!(found(json!(numbered)).hits, both);
        assert_eq!(found(json!({"result": {"content": [{"type": "text", "text": numbered}]}})).hits, both);
        assert_eq!(found(json!({"results": [{"title": "One", "url": "https://a.dev/x", "description": "First\n words"}, {"content": [{"title": "Two", "url": "https://b.dev"}]}]})).hits, both);
        assert_eq!(found(json!({"output": json!({"results": [{"title": "One", "url": "https://a.dev/x", "excerpts": ["First", "words"]}]}).to_string()})).hits, both[..1]);
        assert_eq!(found(json!("Title: One\nURL: https://a.dev/x\nAuthor: me\nHighlights:\nFirst\n...\nwords\n\n---\n\nTitle: Two\nURL: https://b.dev")).hits, both);
        assert_eq!(found(json!("One (https://a.dev/x)\n- [Two](https://b.dev)")).hits, [hit("One", "https://a.dev/x", None), both[1].clone()]);
        assert_eq!(found(json!("A page of plain words.")).hits, []);
    }

    #[test]
    fn a_summary_is_what_stands_around_the_list() {
        assert_eq!(found(json!("One (https://a.dev/x)\n\nIt is a framework.")).summary.as_deref(), Some("It is a framework."));
        assert_eq!(found(json!({"results": ["It is a framework.", {"content": [{"title": "One", "url": "https://a.dev"}]}]})).summary.as_deref(), Some("It is a framework."));
        assert_eq!(found(json!("1. One\n   https://a.dev/x\n   First words")).summary, None);
        assert_eq!(found(json!({"results": [{"title": "One", "url": "https://a.dev"}]})).summary, None);
    }

    #[test]
    fn a_failure_in_the_answer_is_a_failure() {
        assert_eq!(found(json!("Error: no backend\nmore")).error.as_deref(), Some("no backend"));
        assert_eq!(found(json!("1. Error: what it means\n   https://a.dev")).error, None);
    }

    #[test]
    fn one_tool_can_search_and_open_a_page() {
        let t = call("Open page", json!({"type": "webSearch", "action": {"type": "openPage", "url": "https://a.dev/x"}}), Value::Null);
        let read = read_web(&t);
        assert!(is_search(&t));
        assert_eq!((read.search.unwrap().action.as_deref(), read.page.unwrap().url.as_str()), (Some("openPage"), "https://a.dev/x"));
        let t = call("x y", json!({"type": "webSearch", "action": {"queries": ["one", "two"]}}), Value::Null);
        assert_eq!(web(&t), Some((Some("one, two".into()), None)));
        let mut t = call("Look it up", json!({"url": "https://a.dev"}), json!("words"));
        t.name = Some("select:websearch,webfetch".into());
        assert!(!is_search(&t) && read_web(&t).page.is_some());
    }

    #[test]
    fn a_page_is_an_address_and_its_words() {
        let page = read_web(&call("read_page", json!({"url": "https://www.a.dev/x/?q=1", "prompt": "What is it?"}), json!("\u{e9}".repeat(60_001)))).page.unwrap();
        assert_eq!((page.prompt.as_deref(), page.text.chars().count(), page.cut), (Some("What is it?"), 60_000, true));
        assert_eq!((display_url(&page.url), site("https://www.A.dev:80/x")), ("a.dev/x".into(), "a.dev".into()));
        assert_eq!(display_url(&format!("https://a.dev/{}", "x".repeat(80))).chars().count(), 60);
        assert_eq!(web(&call("read", json!({"url": "https://a.dev"}), Value::Null)), None);
    }
}
