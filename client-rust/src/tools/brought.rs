//! What a call brought in or found: tools that were held back, a skill, the findings of a review. A port
//! of client/src/lib/tools/tool-search.ts and of extractSkill and extractFindings in structured.ts.

use super::{Tool, any, bare, identity, kind, output, parse_mcp};
use crate::fold::text;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ToolSearch {
    pub query: Option<String>,
    /// Tools asked for by name.
    pub selected: Vec<String>,
    /// Each tool that came, and what it does where that was said.
    pub tools: Vec<(String, Option<String>)>,
}

fn tools_of(value: &Value) -> Option<Vec<(String, Option<String>)>> {
    Some(value["tools"].as_array()?.iter().filter_map(|t| Some((text(&t["name"])?, text(&t["description"])))).collect())
}

/// Whether the call loads tools, by its name or else by its shape. A server that lists tools loads none.
pub fn is_tool_search(tool: &Tool) -> bool {
    let named = matches!(bare(tool).as_str(), "toolsearch" | "tool_search" | "search_tools" | "searchtools");
    named || (tool.raw_output["tools"].is_array() && tool.raw_input["query"].is_string() && identity(tool).is_none_or(|n| parse_mcp(&n).is_none()))
}

pub fn tool_search(tool: &Tool) -> Option<ToolSearch> {
    static NAMED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^Tool:\s*(\S+)\s*$").expect("a pattern"));
    if !is_tool_search(tool) {
        return None;
    }
    let query = tool.raw_input["query"].as_str().unwrap_or_default().trim();
    let selected: Option<Vec<String>> = query.get(..7).filter(|p| p.eq_ignore_ascii_case("select:")).map(|_| query[7..].split(',').map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).collect());
    let tools = tools_of(&tool.raw_output).unwrap_or_else(|| {
        let said = output(tool);
        serde_json::from_str(&said).ok().and_then(|v| tools_of(&v)).unwrap_or_else(|| NAMED.captures_iter(&said).map(|c| (c[1].to_string(), None)).collect())
    });
    Some(ToolSearch { query: Some(query.to_string()).filter(|q| selected.is_none() && !q.is_empty()), selected: selected.unwrap_or_default(), tools })
}

#[derive(Clone, Debug, PartialEq)]
pub struct Skill {
    pub name: String,
    pub args: Option<String>,
    pub description: Option<String>,
}

/// The value of a key in the lines a skill file opens with.
fn front(text: &str, key: &str) -> Option<String> {
    let head = text.strip_prefix("---")?.split_once("\n---")?.0;
    head.lines().filter_map(|l| l.split_once(':')).find(|(k, _)| k.trim() == key).map(|(_, v)| v.trim().trim_matches(['"', '\'']).to_string()).filter(|v| !v.is_empty())
}

/// A skill that was loaded, by a tool for it or by reading its file.
pub fn skill(tool: &Tool) -> Option<Skill> {
    static FILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(?:^|/)(?:\.claude|\.opencode)/skills/([^/]+)/SKILL\.md$").expect("a pattern"));
    let input = &tool.raw_input;
    if matches!(bare(tool).as_str(), "skill" | "loadskill" | "load_skill") {
        return Some(Skill { name: any(input, &["skill", "name"])?, args: text(&input["args"]), description: text(&input["description"]) });
    }
    if kind(tool) != "read" {
        return None;
    }
    let path = any(input, super::PATHS)?.replace('\\', "/");
    let name = FILE.captures(&path)?[1].to_string();
    Some(Skill { name, args: None, description: front(&output(tool), "description") })
}

/// A skill's instructions, without the lines its file opens with.
pub fn skill_body(text: &str) -> &str {
    let text = text.trim();
    text.strip_prefix("---").and_then(|t| t.split_once("\n---")).map_or(text, |(_, rest)| rest.split_once('\n').map_or("", |(_, body)| body)).trim()
}

#[derive(Clone, Debug, PartialEq)]
pub struct Finding {
    pub file: String,
    pub line: Option<u64>,
    pub summary: String,
    pub category: Option<String>,
    pub verdict: Option<String>,
}

/// What a review found. None at all is an answer too.
pub fn findings(tool: &Tool) -> Option<Vec<Finding>> {
    if !matches!(bare(tool).as_str(), "reportfindings" | "report_findings") {
        return None;
    }
    let one = |f: &Value| Some(Finding { file: text(&f["file"])?, line: f["line"].as_u64(), summary: any(f, &["short_summary", "summary"])?, category: text(&f["category"]), verdict: text(&f["verdict"]) });
    Some(tool.raw_input["findings"].as_array()?.iter().filter_map(one).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    fn call(name: &str, raw_input: Value, raw_output: Value) -> Tool {
        Tool { name: Some(name.into()), raw_input, raw_output, ..Default::default() }
    }

    #[test]
    fn loaded_tools_are_read_in_both_dialects() {
        let ours = tool_search(&call("search_tools", json!({"query": "task"}), json!({"tools": [{"name": "a", "description": "does"}]}))).unwrap();
        assert_eq!((ours.query, ours.tools), (Some("task".into()), vec![("a".into(), Some("does".into()))]));
        let theirs = tool_search(&call("toolsearch", json!({"query": "select:x, y"}), json!([{"type": "text", "text": "Tool: x"}, {"type": "text", "text": "Tool: y"}]))).unwrap();
        assert_eq!((theirs.selected.len(), theirs.tools.len(), theirs.query), (2, 2, None));
        assert!(!is_tool_search(&call("mcp__registry__list", json!({"query": "x"}), json!({"tools": []}))));
    }

    #[test]
    fn a_skill_is_its_tool_or_its_file() {
        let file = "---\nname: art\ndescription: \"Draws\"\n---\n# Art\nDo it.";
        let read = skill(&call("read", json!({"file_path": "/x/.claude/skills/art/SKILL.md"}), json!(file))).unwrap();
        assert_eq!((read.name.as_str(), read.description.as_deref(), skill_body(file)), ("art", Some("Draws"), "# Art\nDo it."));
        assert!(skill(&call("write", json!({"file_path": "/x/.claude/skills/art/SKILL.md"}), json!(null))).is_none());
    }

    #[test]
    fn a_review_with_nothing_to_say_is_still_one() {
        assert_eq!(findings(&call("reportfindings", json!({"findings": []}), json!(null))), Some(vec![]));
        assert_eq!(findings(&call("reportfindings", json!({"findings": [{"file": "a.rs", "line": 3, "summary": "s"}, {"file": "b.rs"}]}), json!(null))).unwrap().len(), 1);
    }
}
