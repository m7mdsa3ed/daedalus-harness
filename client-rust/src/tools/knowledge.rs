//! The harness's knowledge server: what a project's agents wrote down and look up. It answers in words,
//! so the entries are read back out of them (formatKnowledgeRows in server/src/knowledge-db.ts).

use super::{Tool, mcp, reply, whole_reply};
use crate::{fold::text, wire::one_line};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Act {
    Add,
    Search,
    List,
    Delete,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Entry {
    pub title: String,
    pub content: String,
    pub tags: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Knowledge {
    pub act: Act,
    args: Value,
}

const NONE: &str = "No knowledge entries found.";

pub fn knowledge(tool: &Tool) -> Option<Knowledge> {
    let (server, name, args) = mcp(tool)?;
    let act = match name.as_str() {
        "knowledge_add" => Act::Add,
        "knowledge_search" => Act::Search,
        "knowledge_list" => Act::List,
        "knowledge_delete" => Act::Delete,
        _ => return None,
    };
    (server == "knowledge").then_some(Knowledge { act, args })
}

/// The server says what went wrong in an answer that passes for a good one.
pub fn refused(tool: &Tool) -> bool {
    reply(tool).text.starts_with("Error: ")
}

/// Where an entry starts: `- [its id] its title`. A list in an entry's own words has no id in it.
fn head(line: &str) -> Option<&str> {
    let (id, title) = line.strip_prefix("- [")?.split_once("] ")?;
    (id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')).then_some(title)
}

fn entry(title: &str, mut lines: Vec<&str>) -> Entry {
    let tags = lines.last().and_then(|l| l.strip_prefix("   tags: ")).map(|t| t.split(", ").map(str::to_string).collect::<Vec<_>>());
    if tags.is_some() {
        lines.pop();
    }
    if let Some(first) = lines.first_mut() {
        *first = first.strip_prefix("   ").unwrap_or(first);
    }
    Entry { title: title.into(), content: lines.join("\n"), tags: tags.unwrap_or_default() }
}

fn entries(answer: &str) -> Vec<Entry> {
    let mut found: Vec<(&str, Vec<&str>)> = Vec::new();
    for line in answer.lines() {
        match (head(line), found.last_mut()) {
            (Some(title), _) => found.push((title, Vec::new())),
            (None, Some((_, lines))) => lines.push(line),
            (None, None) => {}
        }
    }
    found.into_iter().map(|(title, lines)| entry(title, lines)).collect()
}

impl Knowledge {
    fn said(&self, key: &str) -> Option<String> {
        text(&self.args[key]).map(|t| t.trim().to_string()).filter(|t| !t.is_empty())
    }

    /// The step's title. What was written or asked for is in it, so it reads folded.
    pub fn heading(&self) -> String {
        match self.act {
            Act::Add => self.said("title").map_or_else(|| "Add to knowledge".into(), |t| format!("Add to knowledge: {}", one_line(&t))),
            Act::Search => self.said("query").map_or_else(|| "Search knowledge".into(), |q| format!("Search knowledge for \u{201c}{}\u{201d}", one_line(&q))),
            Act::List => "List knowledge".into(),
            Act::Delete => "Delete from knowledge".into(),
        }
    }

    /// The entries it is about: the one it wrote, or those it was answered.
    pub fn entries(&self, tool: &Tool) -> Vec<Entry> {
        match self.act {
            Act::Add => {
                let tags = self.args["tags"].as_array().into_iter().flatten().filter_map(text).collect();
                let entry = Entry { title: self.said("title").unwrap_or_default(), content: self.said("content").unwrap_or_default(), tags };
                Some(entry).filter(|e| !e.title.is_empty() || !e.content.is_empty()).into_iter().collect()
            }
            Act::Search | Act::List => entries(&whole_reply(tool).text),
            Act::Delete => Vec::new(),
        }
    }

    /// The reading at the end of the line.
    pub fn summary(&self, tool: &Tool) -> Option<String> {
        let answer = whole_reply(tool).text;
        match self.act {
            Act::Add => None,
            Act::Delete => answer.starts_with("No knowledge entry").then(|| "not found".into()),
            Act::Search | Act::List if answer.trim() == NONE => Some("no entries".into()),
            Act::Search | Act::List => match entries(&answer).len() {
                0 => None,
                1 => Some("1 entry".into()),
                n => Some(format!("{n} entries")),
            },
        }
    }

    /// The answer says there is nothing, as against being in words this cannot read.
    pub fn nothing(&self, answer: &str) -> bool {
        answer.trim() == NONE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    fn call(name: &str, args: Value, answer: &str) -> Tool {
        Tool { name: Some(format!("mcp__knowledge__{name}")), raw_input: args, raw_output: json!(answer), ..Default::default() }
    }

    #[test]
    fn entries_are_read_out_of_the_words() {
        let answer = "- [0b9f6a52-1111-4222-8333-944455556666] Deploys\n   Run it twice.\n- [ ] not an entry\n   tags: ops, ci\n- [1b9f6a52-1111-4222-8333-944455556666] Ports\n   4001";
        let tool = call("knowledge_list", json!({}), answer);
        let found = knowledge(&tool).unwrap();
        assert_eq!(
            found.entries(&tool),
            [
                Entry { title: "Deploys".into(), content: "Run it twice.\n- [ ] not an entry".into(), tags: vec!["ops".into(), "ci".into()] },
                Entry { title: "Ports".into(), content: "4001".into(), tags: Vec::new() },
            ]
        );
        assert_eq!(found.summary(&tool).as_deref(), Some("2 entries"));
    }

    #[test]
    fn a_call_says_what_it_wrote_or_looked_for() {
        let add = call("knowledge_add", json!({"title": "Ports", "content": "4001"}), "Error: no database.");
        assert_eq!(knowledge(&add).unwrap().heading(), "Add to knowledge: Ports");
        assert!(refused(&add));
        let search = call("knowledge_search", json!({"query": "port"}), NONE);
        let found = knowledge(&search).unwrap();
        assert_eq!((found.heading(), found.summary(&search)), ("Search knowledge for \u{201c}port\u{201d}".into(), Some("no entries".into())));
        assert!(knowledge(&Tool { name: Some("mcp__other__knowledge_add".into()), ..Default::default() }).is_none());
    }
}
