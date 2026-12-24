//! A call into the project's browser: what was done to the page and where it ended up. A port of
//! client/src/lib/tools/browser.ts, which also says which answers each tool gives.

use super::{Tool, bare, clip, display_url, mcp, reply};
use crate::fold::{Item, text};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

const TOOLS: &[&str] = &[
    "click", "close_page", "drag", "emulate", "evaluate_script", "fill", "fill_form", "get_console_message", "get_css_styles", "get_network_request",
    "handle_dialog", "hover", "lighthouse_audit", "list_console_messages", "list_network_requests", "list_pages", "navigate_page", "new_page",
    "performance_analyze_insight", "performance_start_trace", "performance_stop_trace", "press_key", "resize_page", "screencast_start", "screencast_stop",
    "select_page", "set_logpoints", "take_heapsnapshot", "take_screenshot", "take_snapshot", "type_text", "upload_file", "wait_for",
    // The harness's own before those, which old journals hold.
    "tabs", "navigate", "snapshot", "act", "screenshot", "evaluate", "logs", "viewport",
];

#[derive(Clone, Debug, PartialEq)]
pub struct Tab {
    pub url: String,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Browser {
    pub tool: String,
    pub args: Value,
    pub text: String,
    /// The first line of the answer that is about the call and not the page.
    pub head: Option<String>,
    /// Where the page was when it answered.
    pub tab: Option<Tab>,
    /// The page as a tree, a line for each node.
    pub snapshot: Vec<String>,
    pub failed: bool,
}

macro_rules! patterns {
    ($($name:ident $pattern:literal)*) => { $(static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($pattern).expect("a pattern"));)*
        pub(super) const PATTERNS: &[fn()] = &[$(|| { LazyLock::force(&$name); }),*];
    };
}
patterns! {
    TAB r"^\d+: (.*) \((\S+)\)( \[selected\])?$"
    OLD_TAB r"^tab \S+: (\S+)(?: \x{2014} (.*))?$"
    NODE r#"^\s*(?:uid=(\S+)|\[([^\]\s]+)\])\s+(\S+)(?:\s+("(?:[^"\\]|\\.)*"))?"#
}

/// The arguments of a call into the browser. Any server may have a `click`, so the server is asked too.
fn call(tool: &Tool) -> Option<(String, Value)> {
    let name = bare(tool);
    if !TOOLS.contains(&name.as_str()) {
        return None;
    }
    let (server, _, args) = mcp(tool)?;
    server.eq_ignore_ascii_case("browser").then_some((name, args))
}

pub fn is_browser(tool: &Tool) -> bool {
    call(tool).is_some()
}

fn tab_of(text: &str) -> Option<Tab> {
    let mut listed = Vec::new();
    for line in text.lines().map(str::trim) {
        if let Some(found) = TAB.captures(line) {
            let tab = Tab { title: found[1].trim().into(), url: found[2].into() };
            if found.get(3).is_some() {
                return Some(tab);
            }
            listed.push(tab);
        } else if let Some(found) = OLD_TAB.captures(line) {
            return Some(Tab { url: found[1].into(), title: found.get(2).map_or("", |t| t.as_str()).trim().into() });
        }
    }
    if listed.len() == 1 { listed.pop() } else { None }
}

pub fn browser(tool: &Tool) -> Option<Browser> {
    let (name, args) = call(tool)?;
    let answer = reply(tool);
    let head = answer.text.lines().find(|l| !l.trim().is_empty() && !l.starts_with('#') && !NODE.is_match(l) && !OLD_TAB.is_match(l.trim())).map(|l| l.trim().to_string());
    Some(Browser {
        tool: name,
        args,
        head,
        tab: tab_of(&answer.text),
        snapshot: answer.text.lines().filter(|l| NODE.is_match(l)).map(str::to_string).collect(),
        failed: answer.failed,
        text: answer.text,
    })
}

/// A node by its id, and as a reader names it: `button "Sign in"`.
fn node(line: &str) -> Option<(String, String)> {
    let found = NODE.captures(line)?;
    let id = found.get(1).or_else(|| found.get(2))?.as_str().to_string();
    let name = found.get(4).map(|n| serde_json::from_str::<String>(n.as_str()).unwrap_or_else(|_| n.as_str().trim_matches('"').into())).filter(|n| !n.is_empty());
    let role = &found[3];
    Some((id, name.map_or_else(|| role.to_string(), |name| format!("{role} \"{}\"", clip(&name, 40)))))
}

/// The element an id stands for, from the newest page read before the call. The call's own answer is
/// the page after it.
pub fn element(items: &[Item], before: &str, id: &str) -> Option<String> {
    let end = items.iter().position(|i| i.id == before).unwrap_or(items.len());
    items[..end].iter().rev().filter_map(Item::tool).filter_map(browser).find_map(|b| b.snapshot.iter().filter_map(|l| node(l)).find(|(own, _)| own == id).map(|(_, label)| label))
}

fn plain(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        other => Some(other.to_string()),
    }
}

fn list(value: &Value, between: &str) -> Option<String> {
    value.as_array().map(|l| l.iter().filter_map(plain).collect::<Vec<_>>().join(between))
}

impl Browser {
    /// Something was done to the page, so it is said in one line.
    pub fn acts(&self) -> bool {
        matches!(self.tool.as_str(), "click" | "drag" | "fill" | "fill_form" | "hover" | "press_key" | "type_text" | "upload_file" | "handle_dialog" | "navigate_page" | "new_page" | "act" | "navigate")
    }

    pub fn target(&self) -> Option<String> {
        text(&self.args["uid"]).or_else(|| text(&self.args["from_uid"]))
    }

    pub fn verb(&self) -> &str {
        let a = &self.args;
        let way = |key: &str| match a[key].as_str() {
            Some("back") => "Go back",
            Some("forward") => "Go forward",
            Some("reload") => "Reload",
            _ => "Open",
        };
        match self.tool.as_str() {
            "click" if a["dblClick"] == true => "Double-click",
            "click" => "Click",
            "drag" => "Drag",
            "fill" => "Fill",
            "fill_form" => "Fill a form",
            "hover" => "Hover",
            "press_key" => "Press",
            "type_text" => "Type",
            "upload_file" => "Upload to",
            "handle_dialog" if a["action"] == "dismiss" => "Dismiss the dialog",
            "handle_dialog" => "Accept the dialog",
            "new_page" => "Open a tab",
            "navigate_page" => way("type"),
            "navigate" => way("action"),
            "act" => match a["action"].as_str().unwrap_or_default() {
                "click" => "Click",
                "dblclick" => "Double-click",
                "hover" => "Hover",
                "fill" => "Fill",
                "type" => "Type into",
                "press" => "Press",
                "select" => "Select in",
                "scroll" => "Scroll",
                "drag" => "Drag",
                "dialog" => "Answer the dialog",
                _ => "Act on",
            },
            other => other,
        }
    }

    /// What was typed, pressed or sent.
    pub fn input(&self) -> Option<String> {
        let a = &self.args;
        let quoted = |key: &str| text(&a[key]).map(|t| format!("\"{}\"", clip(&t, 40)));
        match (self.tool.as_str(), a["action"].as_str()) {
            ("fill", _) => quoted("value"),
            ("type_text", _) | ("act", Some("fill" | "type")) => quoted("text"),
            ("press_key", _) | ("act", Some("press")) => text(&a["key"]),
            ("fill_form", _) => a["elements"].as_array().map(|l| crate::ui::plural(l.len(), "field")),
            ("upload_file", _) => list(&a["filePaths"], ", "),
            ("act", Some("select")) => list(&a["values"], ", "),
            _ => None,
        }
    }

    /// The title and what goes under it, from the arguments alone: a call that runs says what it does.
    pub fn heading(&self) -> (String, Option<String>) {
        let a = &self.args;
        let node = self.target().map(|id| format!("[{id}]"));
        let url = text(&a["url"]).map(|u| display_url(&u));
        let nth = |key: &str| plain(&a[key]).map(|n| format!("#{n}"));
        let (title, detail) = match self.tool.as_str() {
            "list_pages" => ("List browser tabs", None),
            "select_page" => ("Switch browser tab", nth("pageId")),
            "close_page" => ("Close a browser tab", nth("pageId")),
            "new_page" => ("Open a browser tab", url),
            "navigate_page" | "navigate" => if url.is_some() { ("Open", url) } else { (self.verb(), None) },
            "take_snapshot" | "snapshot" => ("Read the page", None),
            "take_screenshot" | "screenshot" => (if node.is_some() { "Screenshot an element" } else { "Screenshot the page" }, node),
            "evaluate_script" | "evaluate" => ("Run JavaScript in the page", text(&a["function"]).and_then(|f| f.trim().lines().next().map(|l| clip(l, 48)))),
            "wait_for" => ("Wait for", list(&a["text"], " | ").or_else(|| text(&a["text"])).map(|t| format!("\"{}\"", clip(&t, 40))).or(node)),
            "list_console_messages" => ("Read the console", None),
            "get_console_message" => ("Read a console message", nth("msgid")),
            "list_network_requests" => ("Read the network log", None),
            "get_network_request" => ("Read a network request", nth("reqid")),
            "get_css_styles" => ("Read an element's styles", node),
            "emulate" => ("Emulate a device", text(&a["viewport"]).or_else(|| text(&a["networkConditions"]))),
            "resize_page" => ("Resize the page", a["width"].as_f64().zip(a["height"].as_f64()).map(|(w, h)| format!("{w}\u{d7}{h}"))),
            "performance_start_trace" => ("Start a performance trace", None),
            "performance_stop_trace" => ("Stop the performance trace", None),
            "performance_analyze_insight" => ("Analyze a performance insight", text(&a["insightName"])),
            "lighthouse_audit" => ("Run a Lighthouse audit", text(&a["mode"])),
            "take_heapsnapshot" => ("Take a heap snapshot", None),
            "screencast_start" => ("Start recording the page", None),
            "screencast_stop" => ("Stop recording the page", None),
            "set_logpoints" => ("Set logpoints", None),
            "logs" if a["request"].is_number() => ("Read a network request", nth("request")),
            "logs" => (if a["kind"] == "network" { "Read the network log" } else { "Read the console" }, None),
            "viewport" => (if a["reset"] == true { "Reset the viewport" } else { "Set the viewport" }, None),
            "tabs" => (
                match a["action"].as_str() {
                    Some("new") => "Open a browser tab",
                    Some("select") => "Switch browser tab",
                    Some("close") => "Close a browser tab",
                    _ => "List browser tabs",
                },
                url,
            ),
            _ => (self.verb(), Some([node, self.input()].into_iter().flatten().collect::<Vec<_>>().join(" ")).filter(|d| !d.is_empty())),
        };
        (title.to_string(), detail)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fold::Kind;
    use core::prelude::v1::test;
    use serde_json::json;

    fn call(name: &str, args: Value, answer: &str) -> Tool {
        Tool { title: name.into(), name: Some(name.into()), status: "completed".into(), raw_input: args, raw_output: json!({"content": [{"type": "text", "text": answer}]}), ..Default::default() }
    }

    #[test]
    fn a_page_is_the_one_that_was_selected() {
        let b = browser(&call("mcp__browser__navigate_page", json!({"url": "https://example.com/"}), "Successfully navigated.\n## Pages\n1: Blank (about:blank)\n2: Example Domain (https://example.com/) [selected]")).unwrap();
        assert_eq!(b.tab, Some(Tab { url: "https://example.com/".into(), title: "Example Domain".into() }));
        assert_eq!(b.heading(), ("Open".into(), Some("example.com".into())));
        let old = browser(&call("mcp__browser__act", json!({"action": "click", "uid": "3_7"}), "click done\ntab t2: https://example.com/a \u{2014} Account\n\n[4_1] button \"Go\"")).unwrap();
        assert_eq!((old.tab.unwrap().title, old.head, old.snapshot.len()), ("Account".into(), Some("click done".into()), 1));
    }

    #[test]
    fn an_element_is_named_by_the_page_read_before_it() {
        let snap = call("mcp__browser__take_snapshot", json!({}), "## Latest page snapshot\nuid=1_0 RootWebArea \"Form\"\n  uid=1_2 button \"Go\"");
        let click = call("mcp__browser__click", json!({"uid": "1_2"}), "Successfully clicked on the element");
        assert_eq!(browser(&click).unwrap().heading(), ("Click".into(), Some("[1_2]".into())));
        let items = [Item::new("snap", Kind::Tool(crate::fold::Held::new(snap))), Item::new("click", Kind::Tool(crate::fold::Held::new(click)))];
        assert_eq!(element(&items, "click", "1_2"), Some("button \"Go\"".into()));
        assert_eq!(element(&items, "snap", "1_2"), None);
    }

    #[test]
    fn another_servers_snapshot_is_not_ours() {
        assert!(!is_browser(&call("mcp__figma__snapshot", json!({}), "x")) && !is_browser(&call("mcp__browser__unknown", json!({}), "x")));
    }
}
