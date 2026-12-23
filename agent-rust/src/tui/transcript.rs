//! The conversation: updates folded into rows, and rows drawn as lines.

use super::diff::Diff;
use super::markdown;
use super::text::{block, clean, fit, width, wrap};
use super::theme::{self, accent, bold, faint, fg, muted, spinner};
use crate::background::{read_notice, strip_escapes};
use crate::util::Json;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use serde_json::Value;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Lines of a tool's output shown before it is opened out, and after.
const FEW: usize = 5;
const EDIT_LINES: usize = 14;
const MANY: usize = 500;
/// Characters kept of a command that prints for ever.
const KEPT: usize = 200_000;

pub struct Tool {
    pub title: String,
    name: String,
    kind: String,
    status: String,
    output: String,
    diffs: Vec<Diff>,
    input: Value,
    /// Streamed output, which the finished text takes the place of.
    live: bool,
    started: Instant,
    took: Option<Duration>,
}

pub enum Item {
    User(String),
    Agent(String),
    Thought { text: String, started: Instant, took: Option<Duration> },
    Tool(Box<Tool>),
    /// A subagent, by its session's id.
    Child(String),
    Compaction { text: String, status: String, error: Option<String> },
    Note(Color, String),
}

struct Entry {
    item: Item,
    /// A message's id, a tool call's or a compaction's.
    id: Option<String>,
    drawn: Vec<Line<'static>>,
    /// What `drawn` was drawn for. `None` once the item has changed.
    fresh: Option<(usize, bool)>,
}

pub struct Child {
    pub title: String,
    model: String,
    pub state: String,
    error: Option<String>,
    log: Transcript,
    tokens: u64,
}

#[derive(Default)]
pub struct Transcript {
    entries: Vec<Entry>,
    places: HashMap<String, usize>,
    pub children: HashMap<String, Child>,
    /// Being replayed: how long things took is not known.
    pub replaying: bool,
}

impl Transcript {
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn clear(&mut self) {
        *self = Self::default();
    }

    pub fn push(&mut self, item: Item) {
        self.settle();
        self.add(item, None);
    }

    pub fn note(&mut self, color: Color, text: impl Into<String>) {
        self.push(Item::Note(color, text.into()));
    }

    fn add(&mut self, item: Item, id: Option<String>) -> usize {
        self.entries.push(Entry { item, id: id.clone(), drawn: Vec::new(), fresh: None });
        let at = self.entries.len() - 1;
        if let Some(id) = id {
            self.places.insert(id, at);
        }
        at
    }

    /// The last thought is over: something else has been said.
    fn settle(&mut self) {
        let known = !self.replaying;
        if let Some(entry) = self.entries.last_mut()
            && let Item::Thought { started, took, .. } = &mut entry.item
            && took.is_none()
        {
            *took = Some(if known { started.elapsed() } else { Duration::ZERO });
            entry.fresh = None;
        }
    }

    /// Nothing runs any more, whatever was last said of it.
    pub fn stop(&mut self) {
        self.settle();
        for entry in &mut self.entries {
            if let Item::Tool(tool) = &mut entry.item
                && tool.running()
            {
                tool.status = "stopped".into();
                entry.fresh = None;
            }
        }
        for child in self.children.values_mut().filter(|c| c.state == "running") {
            child.state = "stopped".into();
        }
    }

    /// The last thing the agent said, for the clipboard.
    pub fn last_answer(&self) -> Option<&str> {
        self.entries.iter().rev().find_map(|e| match &e.item {
            Item::Agent(text) => Some(text.trim()),
            _ => None,
        })
    }

    /// What the reader sent, oldest first.
    pub fn sent(&self) -> impl Iterator<Item = &str> {
        self.entries.iter().filter_map(|e| match &e.item {
            Item::User(text) => Some(text.as_str()),
            _ => None,
        })
    }

    /// Fold in one update of `session`, which is this conversation's own when
    /// it is not one of its children's.
    pub fn fold(&mut self, session: &str, update: &Value) {
        if let Some(child) = self.children.get_mut(session) {
            child.log.replaying = self.replaying;
            child.log.fold("", update);
            return;
        }
        let kind = update.text("sessionUpdate").unwrap_or_default();
        let text = || clean(update["content"].text("text").unwrap_or_default());
        match kind {
            "user_message_chunk" => {
                let text = text();
                match read_notice(&text) {
                    Some(notice) => self.note(theme::INFO, notice),
                    None => self.chunk(update, |item| matches!(item, Item::User(_)), Item::User(String::new()), &text),
                }
            }
            "agent_message_chunk" => {
                self.chunk(update, |item| matches!(item, Item::Agent(_)), Item::Agent(String::new()), &text());
            }
            "agent_thought_chunk" => {
                let empty = Item::Thought { text: String::new(), started: Instant::now(), took: None };
                self.chunk(update, |item| matches!(item, Item::Thought { .. }), empty, &text());
            }
            "tool_call" | "tool_call_update" => self.tool(update),
            "compaction_update" | "compaction_summary_chunk" => self.compaction(update, &text()),
            "subagent_update" => self.child(update),
            "_daedalus/subagent_usage" => {
                if let Some(child) = update.text("subagentSessionId").and_then(|id| self.children.get_mut(id)) {
                    child.tokens = update["usage"]["totalTokens"].as_u64().unwrap_or(0);
                }
            }
            _ => {}
        }
    }

    fn chunk(&mut self, update: &Value, same: impl Fn(&Item) -> bool, empty: Item, text: &str) {
        let id = update.text("messageId").map(String::from);
        let known = id.as_ref().and_then(|id| self.places.get(id)).copied();
        let last = self.entries.len().checked_sub(1).filter(|at| id.is_none() && self.entries[*at].id.is_none());
        let at = match known.or(last).filter(|at| same(&self.entries[*at].item)) {
            Some(at) => at,
            None if text.is_empty() => return,
            None => {
                self.settle();
                self.add(empty, id)
            }
        };
        let entry = &mut self.entries[at];
        entry.fresh = None;
        match &mut entry.item {
            Item::User(all) | Item::Agent(all) | Item::Thought { text: all, .. } => all.push_str(text),
            _ => {}
        }
    }

    fn tool(&mut self, update: &Value) {
        let Some(id) = update.text("toolCallId") else { return };
        let at = match self.places.get(id) {
            Some(at) => *at,
            None => {
                self.settle();
                let tool = Tool {
                    title: String::new(),
                    name: String::new(),
                    kind: String::new(),
                    status: "pending".into(),
                    output: String::new(),
                    diffs: Vec::new(),
                    input: Value::Null,
                    live: false,
                    started: Instant::now(),
                    took: None,
                };
                self.add(Item::Tool(Box::new(tool)), Some(id.into()))
            }
        };
        let replaying = self.replaying;
        let entry = &mut self.entries[at];
        entry.fresh = None;
        if let Item::Tool(tool) = &mut entry.item {
            tool.fold(update, replaying);
        }
    }

    /// Show what an edit is about to do. The agent says what it did, which is
    /// no help to whoever is asked whether it may.
    pub fn preview(&mut self, call: &str, cwd: &str) {
        for child in self.children.values_mut() {
            child.log.preview(call, cwd);
        }
        let Some(entry) = self.places.get(call).map(|at| &mut self.entries[*at]) else { return };
        if let Item::Tool(tool) = &mut entry.item
            && tool.diffs.is_empty()
            && let Some(diff) = planned(&tool.input, cwd)
        {
            tool.diffs.push(diff);
            entry.fresh = None;
        }
    }

    fn compaction(&mut self, update: &Value, said: &str) {
        let Some(id) = update.text("compactionId") else { return };
        let at = match self.places.get(id) {
            Some(at) => *at,
            None => {
                self.settle();
                self.add(Item::Compaction { text: String::new(), status: "in_progress".into(), error: None }, Some(id.into()))
            }
        };
        let entry = &mut self.entries[at];
        entry.fresh = None;
        if let Item::Compaction { text, status, error } = &mut entry.item {
            text.push_str(said);
            if let Some(now) = update.text("status") {
                *status = now.into();
            }
            *error = update.text("error").map(clean).or(error.take());
        }
    }

    fn child(&mut self, update: &Value) {
        let Some(id) = update.text("sessionId") else { return };
        if !self.children.contains_key(id) {
            let child = Child {
                title: "Subagent".into(),
                model: String::new(),
                state: "running".into(),
                error: None,
                log: Self::default(),
                tokens: 0,
            };
            self.children.insert(id.into(), child);
        }
        // Asked again, it goes on in a row of its own.
        let resumed = update["state"].text("state") == Some("running") && self.children[id].state != "running";
        if !self.places.contains_key(id) || resumed {
            self.settle();
            if let Some(before) = self.places.get(id) {
                let entry = &mut self.entries[*before];
                entry.item = Item::Note(theme::MUTED, format!("{}: goes on below", self.children[id].title));
                entry.fresh = None;
            }
            self.add(Item::Child(id.into()), Some(id.into()));
        }
        let child = self.children.get_mut(id).expect("just put there");
        if let Some(title) = update.text("title") {
            child.title = clean(title);
        }
        if let Some(model) = update.at(&["_meta", "daedalus", "model"]).and_then(Value::as_str) {
            child.model = model.into();
        }
        if let Some(state) = update["state"].text("state") {
            child.state = state.into();
            child.error = update["state"]["error"].text("message").map(clean);
            if state != "running" {
                child.log.stop();
            }
        }
    }

    /// Draw whatever has changed. Answers how many lines there are.
    pub fn layout(&mut self, room: usize, open: bool, tick: usize) -> usize {
        let mut lines = 0;
        let mut beside_tool = false;
        for entry in &mut self.entries {
            let is_tool = matches!(entry.item, Item::Tool(_));
            let moving = match &entry.item {
                Item::Tool(tool) => tool.running(),
                Item::Child(_) => true,
                Item::Thought { took, .. } => took.is_none(),
                Item::Compaction { status, .. } => status == "in_progress",
                _ => false,
            };
            if moving || entry.fresh != Some((room, open)) {
                let mut drawn = draw(&entry.item, &mut self.children, room, open, tick);
                // One-line tools sit together; everything else stands apart.
                if lines > 0 && !drawn.is_empty() && !(is_tool && beside_tool && drawn.len() == 1) {
                    drawn.insert(0, Line::default());
                }
                entry.drawn = drawn;
                entry.fresh = Some((room, open));
            }
            if !entry.drawn.is_empty() {
                beside_tool = is_tool;
            }
            lines += entry.drawn.len();
        }
        lines
    }

    pub fn lines(&self, from: usize, count: usize) -> Vec<Line<'static>> {
        self.entries.iter().flat_map(|e| &e.drawn).skip(from).take(count).cloned().collect()
    }
}

/// The edit an input asks for, against the file as it stands.
fn planned(input: &Value, cwd: &str) -> Option<Diff> {
    let old = std::fs::read_to_string(std::path::Path::new(cwd).join(input.text("path")?)).unwrap_or_default();
    let new = match (input.text("old_string"), input.text("new_string")) {
        (Some(from), Some(to)) if !from.is_empty() => {
            old.replacen(from, to, if input.flag("replace_all") == Some(true) { usize::MAX } else { 1 })
        }
        _ => input.text("content")?.to_string(),
    };
    let diff = Diff::read(&serde_json::json!({ "oldText": old, "newText": new }));
    (!diff.is_empty()).then_some(diff)
}

impl Tool {
    fn running(&self) -> bool {
        matches!(self.status.as_str(), "pending" | "in_progress")
    }

    fn fold(&mut self, update: &Value, replaying: bool) {
        if let Some(title) = update.text("title") {
            self.title = clean(title);
        }
        if let Some(name) = update.text("name") {
            self.name = name.into();
        }
        if let Some(kind) = update.text("kind") {
            self.kind = kind.into();
        }
        if let Some(more) = update.at(&["_meta", "terminal_output_delta"]).and_then(|d| d.text("data")) {
            if !std::mem::replace(&mut self.live, true) {
                self.output.clear();
            }
            self.output.push_str(&clean(&strip_escapes(more)));
            if self.output.len() > KEPT * 2 {
                self.output = crate::util::tail(&self.output, KEPT).into();
            }
        }
        if let Some(input) = update.get("rawInput") {
            self.input = input.clone();
        }
        for part in update.list("content") {
            if part.text("type") == Some("diff") {
                self.diffs = vec![Diff::read(part)];
            } else if let Some(text) = part["content"].text("text") {
                self.live = false;
                self.output = clean(&strip_escapes(text));
                // What follows is told to the model: how to read it, and not to poll.
                if self.kind == "execute"
                    && let Some(at) = self.output.rfind("in the background as job ").or(self.output.rfind("to the background as job "))
                    && let Some(end) = self.output[at..].find('.')
                {
                    self.output.truncate(at + end);
                    self.output.push(']');
                }
            }
        }
        if let Some(status) = update.text("status") {
            self.status = status.into();
            if !self.running() && !replaying {
                self.took = Some(self.started.elapsed());
            }
        }
    }

    fn draw(&self, room: usize, open: bool, tick: usize) -> Vec<Line<'static>> {
        let failed = self.status == "failed";
        let mark = match self.status.as_str() {
            "pending" | "in_progress" => Span::styled(format!("{} ", spinner(tick)), accent()),
            "failed" => Span::styled("✗ ", fg(theme::BAD)),
            "stopped" => Span::styled("○ ", faint()),
            _ => Span::styled("● ", fg(theme::GOOD)),
        };
        let command = self.kind == "execute" && self.title != "Run command";
        let title = if self.title.is_empty() { "Tool" } else { &self.title };
        let mut head = vec![Span::styled(title.replace('\n', " ↵ "), if command { fg(theme::CODE) } else { Style::new() })];
        let output = self.output.trim_end();
        let count = if output.is_empty() { 0 } else { output.lines().count() };
        // What was read is for the model; that it was is for the reader. A plan
        // is on the screen already.
        let quiet = (matches!(self.kind.as_str(), "read" | "search") || self.name == "write_todos") && !failed && !open;
        let mut aside = Vec::new();
        if let Some(diff) = self.diffs.first() {
            aside.push(format!("+{} -{}", diff.added, diff.removed));
        } else if quiet && count > 1 {
            aside.push(format!("{count} lines"));
        }
        if let Some(took) = self.took.filter(|took| took.as_secs() >= 2) {
            aside.push(short(took));
        } else if self.running() && self.started.elapsed().as_secs() >= 2 {
            aside.push(short(self.started.elapsed()));
        }
        if !aside.is_empty() {
            head.push(Span::styled(format!("  {}", aside.join(" · ")), muted()));
        }
        if !open && command {
            // A script is a line of its own only once it is opened out.
            let aside = if head.len() > 1 { head.pop() } else { None };
            let taken = aside.as_ref().map_or(0, |a| width(&a.content));
            let left = room.saturating_sub(2 + taken);
            head = vec![Span::styled(fit(&head[0].content, left), head[0].style)];
            // Named by what it is for, it still says what it runs.
            if let Some(command) = self.input.text("command").filter(|c| clean(c) != self.title) {
                let left = left.saturating_sub(width(&head[0].content) + 2);
                if left > 8 {
                    head.push(Span::styled(format!("  {}", fit(&clean(command).replace('\n', " ↵ "), left)), faint()));
                }
            }
            head.extend(aside);
        }
        let mut out = wrap(&head, room, &[mark], &[Span::raw("  ")]);
        let bar = [Span::styled("  │ ", faint())];
        if let Some(diff) = self.diffs.first().filter(|d| !d.is_empty()) {
            let most = if open { MANY } else { EDIT_LINES };
            for line in diff.draw(room.saturating_sub(4), most) {
                let mut spans = bar.to_vec();
                spans.extend(line.spans);
                out.push(Line::from(spans));
            }
            more(&mut out, diff.len().saturating_sub(most));
            if !failed {
                return out;
            }
        }
        if quiet || count == 0 {
            return out;
        }
        let most = if open { MANY } else { FEW };
        let lines: Vec<&str> = output.lines().collect();
        // A command is read from its end, anything else from its start.
        let newest = self.kind == "execute" && !failed || self.live;
        let shown = if newest { &lines[lines.len().saturating_sub(most)..] } else { &lines[..lines.len().min(most)] };
        let style = if failed { fg(theme::BAD) } else { muted() };
        if newest {
            more(&mut out, lines.len().saturating_sub(most));
        }
        for line in shown {
            if open {
                out.extend(wrap(&[Span::styled(line.to_string(), style)], room, &bar, &bar));
            } else {
                out.push(Line::from(vec![bar[0].clone(), Span::styled(fit(line, room.saturating_sub(4)), style)]));
            }
        }
        if !newest {
            more(&mut out, lines.len().saturating_sub(most));
        }
        out
    }
}

fn more(out: &mut Vec<Line<'static>>, hidden: usize) {
    if hidden > 0 {
        let s = if hidden == 1 { "" } else { "s" };
        out.push(Line::styled(format!("  │ … {hidden} more line{s} (ctrl+o)"), faint()));
    }
}

pub fn short(took: Duration) -> String {
    match took.as_secs() {
        s if s < 60 => format!("{s}s"),
        s if s < 3600 => format!("{}m {:02}s", s / 60, s % 60),
        s => format!("{}h {:02}m", s / 3600, s / 60 % 60),
    }
}

/// `12.3k`, `1.2M`.
pub fn tokens(n: u64) -> String {
    match n {
        n if n < 1_000 => n.to_string(),
        n if n < 100_000 => format!("{:.1}k", n as f64 / 1e3),
        n if n < 1_000_000 => format!("{}k", n / 1_000),
        n => format!("{:.1}M", n as f64 / 1e6),
    }
}

fn draw(item: &Item, children: &mut HashMap<String, Child>, room: usize, open: bool, tick: usize) -> Vec<Line<'static>> {
    match item {
        Item::User(text) => {
            let bar = [Span::styled("▌ ", accent())];
            block(text.trim(), bold(), room, &bar)
        }
        Item::Agent(text) if text.trim().is_empty() => Vec::new(),
        Item::Agent(text) => markdown::render(text, room),
        Item::Thought { text, .. } if text.trim().is_empty() => Vec::new(),
        Item::Thought { text, took, .. } => {
            let style = muted().add_modifier(Modifier::ITALIC);
            let bar = [Span::styled("  ", faint())];
            let head = match took {
                None => Line::from(vec![Span::styled(format!("{} ", spinner(tick)), accent()), Span::styled("Thinking", muted())]),
                Some(took) if took.as_secs() > 0 => Line::styled(format!("∴ Thought for {}", short(*took)), faint()),
                Some(_) => Line::styled("∴ Thought", faint()),
            };
            let mut out = vec![head];
            if open || took.is_none() {
                let lines = block(text.trim(), style, room, &bar);
                let most = if open { MANY } else { FEW };
                out.extend(lines[lines.len().saturating_sub(most)..].iter().cloned());
            }
            out
        }
        Item::Tool(tool) => tool.draw(room, open, tick),
        Item::Child(id) => match children.get_mut(id) {
            Some(child) => child.draw(room, open, tick),
            None => Vec::new(),
        },
        Item::Compaction { text, status, error } => {
            let (mark, head) = match status.as_str() {
                "in_progress" => (Span::styled(format!("{} ", spinner(tick)), accent()), "Summarizing the conversation to make room".to_string()),
                "failed" => {
                    let why = error.as_deref().unwrap_or("no reason was given");
                    (Span::styled("✗ ", fg(theme::BAD)), format!("The conversation could not be compacted: {why}"))
                }
                _ => (Span::styled("◇ ", accent()), "Conversation compacted".to_string()),
            };
            let mut out = wrap(&[Span::styled(head, muted())], room, &[mark], &[Span::raw("  ")]);
            if open {
                out.extend(block(text.trim(), muted(), room, &[Span::styled("  │ ", faint())]));
            }
            out
        }
        Item::Note(color, text) => {
            let style = fg(*color);
            text.trim().split('\n').enumerate().flat_map(|(i, line)| {
                let lead = [Span::styled(if i == 0 { "· " } else { "  " }, style)];
                wrap(&[Span::styled(line.to_string(), style)], room, &lead, &[Span::raw("  ")])
            }).collect()
        }
    }
}

impl Child {
    fn draw(&mut self, room: usize, open: bool, tick: usize) -> Vec<Line<'static>> {
        let running = self.state == "running";
        let mark = match () {
            () if running => Span::styled(format!("{} ", spinner(tick)), accent()),
            () if self.error.is_some() => Span::styled("✗ ", fg(theme::BAD)),
            () => Span::styled("◆ ", accent()),
        };
        let mut aside = Vec::new();
        if !self.model.is_empty() {
            aside.push(self.model.clone());
        }
        if self.tokens > 0 {
            aside.push(format!("{} tokens", tokens(self.tokens)));
        }
        if self.state == "stopped" {
            aside.push("stopped".into());
        }
        let head = [Span::styled(self.title.clone(), bold()), Span::styled(format!("  {}", aside.join(" · ")), muted())];
        let mut out = wrap(&head, room, &[mark], &[Span::raw("  ")]);
        let bar = Span::styled("  │ ", faint());
        let total = self.log.layout(room.saturating_sub(4), open, tick);
        // Closed, only what it is at now, and then what it came back with.
        let most = if open { MANY * 4 } else { FEW };
        let from = if open { 0 } else { total.saturating_sub(most) };
        for line in self.log.lines(from, most) {
            let mut spans = vec![bar.clone()];
            spans.extend(line.spans);
            out.push(Line::from(spans));
        }
        if let Some(error) = &self.error {
            out.extend(block(error, fg(theme::BAD), room, &[bar]));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tui::text::shown;
    use serde_json::json;

    fn page(t: &mut Transcript, open: bool) -> Vec<String> {
        let count = t.layout(60, open, 0);
        shown(&t.lines(0, count))
    }
    fn call(t: &mut Transcript, id: &str, rest: Value) {
        let mut update = json!({ "sessionUpdate": "tool_call_update", "toolCallId": id });
        update.as_object_mut().unwrap().extend(rest.as_object().unwrap().clone());
        t.fold("s", &update);
    }
    fn say(t: &mut Transcript, kind: &str, id: &str, text: &str) {
        t.fold("s", &json!({ "sessionUpdate": kind, "messageId": id, "content": { "type": "text", "text": text } }));
    }

    #[test]
    fn a_message_is_one_row_however_it_arrives() {
        let mut t = Transcript { replaying: true, ..Transcript::default() };
        say(&mut t, "agent_thought_chunk", "a", "hm");
        say(&mut t, "agent_message_chunk", "b", "one ");
        // A call opened in the middle of a message that goes on after it.
        call(&mut t, "c", json!({ "title": "Read a.rs", "kind": "read", "status": "completed" }));
        say(&mut t, "agent_message_chunk", "b", "two");
        assert_eq!(page(&mut t, false), ["∴ Thought", "", "one two", "", "● Read a.rs"]);
        assert_eq!(t.last_answer(), Some("one two"));
    }

    #[test]
    fn a_tool_shows_what_a_reader_needs_of_it() {
        let mut t = Transcript { replaying: true, ..Transcript::default() };
        let text = |text: &str| json!([{ "type": "content", "content": { "type": "text", "text": text } }]);
        call(&mut t, "r", json!({ "title": "Read a", "kind": "read", "status": "completed", "content": text("1\n2\n3") }));
        call(&mut t, "g", json!({ "title": "Search b", "kind": "search", "status": "completed" }));
        call(&mut t, "x", json!({ "title": "seq 9", "kind": "execute", "status": "in_progress", "_meta": { "terminal_output_delta": { "data": "old\n" } } }));
        call(&mut t, "x", json!({ "status": "completed", "content": text("1\n2\n3\n4\n5\n6\n7\n") }));
        let lines = page(&mut t, false);
        assert_eq!(lines[..2], ["● Read a  3 lines", "● Search b"]);
        assert_eq!(lines[2..6], ["", "● seq 9", "  │ … 2 more lines (ctrl+o)", "  │ 3"]);
        assert_eq!(page(&mut t, true).len(), 1 + 3 + 1 + 1 + 1 + 7);
        call(&mut t, "f", json!({ "title": "Edit a", "kind": "edit", "status": "failed", "content": text("no such text") }));
        assert_eq!(page(&mut t, false)[10..], ["", "✗ Edit a", "  │ no such text"]);
    }

    #[test]
    fn an_edit_is_shown_before_it_is_made() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a"), "one\ntwo\n").unwrap();
        let mut t = Transcript { replaying: true, ..Transcript::default() };
        let input = json!({ "path": "a", "old_string": "two", "new_string": "2" });
        call(&mut t, "e", json!({ "title": "Edit a", "kind": "edit", "status": "in_progress", "rawInput": input }));
        t.preview("e", dir.path().to_str().unwrap());
        assert_eq!(page(&mut t, false)[1..], ["  │    1   one", "  │    2 - two", "  │    2 + 2"]);
        t.preview("nope", "/");
    }

    #[test]
    fn a_subagent_is_a_row_with_its_own_conversation() {
        let mut t = Transcript { replaying: true, ..Transcript::default() };
        let state = |state: Value| json!({ "sessionUpdate": "subagent_update", "sessionId": "k", "title": "Look", "state": state });
        t.fold("s", &state(json!({ "state": "running" })));
        t.fold("k", &json!({ "sessionUpdate": "agent_message_chunk", "messageId": "m", "content": { "type": "text", "text": "found it" } }));
        t.fold("s", &state(json!({ "state": "idle", "stopReason": "end_turn" })));
        assert_eq!(page(&mut t, false), ["◆ Look", "  │ found it"]);
        t.fold("s", &state(json!({ "state": "running" })));
        t.fold("s", &state(json!({ "state": "idle", "error": { "message": "bad key" } })));
        assert_eq!(page(&mut t, false).last().unwrap(), "  │ bad key");
    }

    #[test]
    fn figures_are_short() {
        assert_eq!([999, 12_345, 200_000, 1_250_000].map(tokens), ["999", "12.3k", "200k", "1.2M"]);
        assert_eq!([5, 65, 3_720].map(|s| short(Duration::from_secs(s))), ["5s", "1m 05s", "1h 02m"]);
    }
}
