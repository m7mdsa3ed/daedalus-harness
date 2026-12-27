//! What an @ offers, and the chips in the box. The chips themselves are crate::chips.

use super::{Composer, Suggestion};
use crate::{
    chips::{self, Chip, Hand, Pill, Scope, sent::Sent},
    i, net, platform,
    store::store,
    theme::px,
    ui::{self, Glyph},
    wire::Session,
};
use gpui_kit::{
    component::input::{InlineToken, InputContent, Textarea},
    *,
};
use serde_json::Value;
use std::ops::Range;

/// The library row whose tools work a task.
pub const HARNESS: &str = "builtin:harness";

/// What came into a text between two readings of it, in the new one.
pub fn came(old: &str, new: &str) -> Range<usize> {
    let mut start = old.bytes().zip(new.bytes()).take_while(|(a, b)| a == b).count();
    while !new.is_char_boundary(start) || !old.is_char_boundary(start) {
        start -= 1;
    }
    let most = (old.len() - start).min(new.len() - start);
    let mut end = old.bytes().rev().zip(new.bytes().rev()).take(most).take_while(|(a, b)| a == b).count();
    while !new.is_char_boundary(new.len() - end) {
        end -= 1;
    }
    start..new.len() - end
}

/// The text with its chips. One the caret is still at the end of is being written, unless it was one
/// before or came whole.
pub fn content(text: &str, sent: &Sent, caret: Option<usize>, had: &[Range<usize>], whole: bool) -> InputContent {
    let mut content = InputContent::new(text.to_string());
    for (at, chip) in chips::scan(text) {
        let writing = caret.is_some_and(|c| at.start < c && c <= at.end) && !had.contains(&at);
        let stands = match &chip {
            Chip::Parked { quote, n } => sent.body(*quote, *n).is_some(),
            Chip::Link(_) => !writing || whole,
            // The slash is where the rest of the path goes.
            Chip::Path(path) => !writing && !path.ends_with('/'),
            _ => !writing,
        };
        if stands {
            let token = text[at.clone()].to_string();
            match content.clone().with_token(at, InlineToken::new(token.clone(), token)) {
                Ok(next) => content = next,
                Err(error) => log::debug!("a chip was not drawn: {error}"),
            }
        }
    }
    content
}

impl Composer {
    /// Whether the thread can work a task that is mentioned to it.
    pub(super) fn works_tasks(s: &Session) -> bool {
        s.mcp_server_ids.iter().any(|id| id == HARNESS)
    }

    /// The tasks and projects that fit, and the kinds the word could be the start of.
    fn known(&self, low: &str, cx: &App) -> (Vec<Suggestion>, Vec<Suggestion>) {
        let shared = store(cx);
        let kinds = shared.read(cx).has("mentionKinds");
        let mut found: Vec<Suggestion> = Vec::new();
        if !low.contains('/') {
            if self.session(cx).is_some_and(|s| Self::works_tasks(&s)) {
                found.extend(crate::board::matching(low, 6, cx).into_iter().map(|k| Suggestion::new("Tasks", k.glyph(), k.key.clone(), format!("{}{}", k.task.title, k.status.as_ref().map_or(String::new(), |s| format!(" \u{b7} {}", s.name))), format!("@{} ", k.key))));
            }
            if !low.is_empty() {
                // A path with a blank in it could not be told from the words after it.
                let fits = |p: &&crate::wire::Project| p.name.to_lowercase().contains(low) && !p.cwd.is_empty() && !p.cwd.contains(char::is_whitespace);
                found.extend(shared.read(cx).projects.iter().filter(fits).take(4).map(|p| Suggestion::new("Projects", i!("folder-kanban"), p.name.clone(), p.cwd.clone(), format!("@{} ", p.cwd))));
            }
        }
        let hints = chips::KINDS.iter().filter(|k| kinds && (k.name.starts_with(low) || k.label.to_lowercase().starts_with(low))).map(Suggestion::kind).collect();
        (found, hints)
    }

    /// What an @ can name: the tasks, projects and files that fit, or the things of one kind.
    pub(super) fn mention(&mut self, project: String, needle: String, cx: &mut Context<Self>) {
        let shared = store(cx);
        if let Some((kind, rest)) = chips::kind_query(&needle).filter(|_| shared.read(cx).has("mentionKinds")) {
            return self.mention_kind(kind, rest.to_string(), project, cx);
        }
        let low = needle.to_lowercase();
        let path = format!("/api/projects/{project}/files/search?q={}&limit=20", net::encode(&needle));
        let call = shared.update(cx, |store, cx| store.call("GET", &path, None, cx));
        if self.found.is_empty() {
            let (named, hints) = self.known(&low, cx);
            self.found = named.into_iter().chain(hints).collect();
        }
        self.expect("@".into(), low.clone(), cx);
        self.search = Some(cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                // A project whose folder has moved fails for every letter, and what is known is still an answer.
                let answer = result.unwrap_or_else(|error| {
                    log::warn!("the files were not searched: {error}");
                    Value::Null
                });
                let files = answer["entries"].as_array().into_iter().flatten().filter_map(|e| {
                    let path = e["path"].as_str()?;
                    let dir = e["type"] == "directory" || e["type"] == "dir";
                    // A folder is left open, to go on into it.
                    let insert = if dir { format!("@{}/", path.trim_end_matches('/')) } else { format!("@{path} ") };
                    let name = e["name"].as_str().unwrap_or(path);
                    let place = path.trim_end_matches('/').rsplit_once('/').map_or("", |(place, _)| place);
                    Some(Suggestion::new("Files", if dir { i!("folder") } else { chips::file_glyph(name) }, name, place, insert))
                });
                let (named, hints) = this.known(&low, cx);
                this.found = named.into_iter().chain(files).chain(hints).collect();
                this.answered();
                cx.notify();
            });
        }));
    }

    fn mention_kind(&mut self, kind: &'static chips::Kind, needle: String, project: String, cx: &mut Context<Self>) {
        let low = needle.trim().to_lowercase();
        if kind.name == "thread" {
            return self.mention_thread(kind, low, cx);
        }
        let mcp = kind.name == "mcp";
        if mcp && self.session(cx).is_none_or(|s| s.draft) {
            // A draft has no servers running that could be asked.
            self.answered();
            self.found.clear();
            return;
        }
        let path = if mcp { format!("/api/sessions/{}/mcp", self.id) } else { format!("/api/projects/{project}/mentions/search?kind={}&q={}&session={}", kind.name, net::encode(&needle), net::encode(&self.id)) };
        self.expect(format!("@{}:", kind.name), low.clone(), cx);
        self.search = Some(cx.spawn(async move |this, cx| {
            platform::sleep(120, cx).await;
            let call = cx.update(|cx| store(cx).update(cx, |s, cx| s.call("GET", &path, None, cx)));
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                this.answered();
                match result {
                    Ok(answer) if mcp => this.found = resources(&answer, &low, kind),
                    Ok(answer) => {
                        this.found = answer["matches"].as_array().into_iter().flatten().filter_map(|m| {
                            let said = |k: &str| m[k].as_str().filter(|t| !t.is_empty());
                            let r = said("ref")?;
                            Some(one(kind, r, said("label").unwrap_or(r).into(), [said("repo"), said("description"), said("aside")].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ")))
                        }).collect();
                    }
                    Err(error) => {
                        this.found.clear();
                        this.failed = true;
                        store(cx).update(cx, |s, cx| s.failed("Couldn't search the mentions", &error, cx));
                    }
                }
                cx.notify();
            });
        }));
    }

    fn mention_thread(&mut self, kind: &'static chips::Kind, low: String, cx: &mut Context<Self>) {
        let shared = store(cx);
        let row = move |s: &Session, cx: &App| {
            let place = store(cx).read(cx).project(&s.project_id).map_or(String::new(), |p| format!("{} \u{b7} ", p.name));
            one(kind, &s.id, s.title.clone(), format!("{place}{}", ui::time::age(s.activity_at())))
        };
        let own = self.id.clone();
        let parent = self.session(cx).and_then(|s| s.forked_from_session_id);
        let mut pool: Vec<Session> = shared.read(cx).sessions.iter().filter(|s| s.is_listed() && s.deleted_at.is_none() && s.id != own).cloned().collect();
        // What this thread came from and what came from it are the likeliest.
        let kin = |s: &Session| if parent.as_deref() == Some(&s.id) { 0 } else if s.forked_from_session_id.as_deref() == Some(&own) { 1 } else { 2 };
        pool.sort_by_key(|s| (kin(s), -s.activity_at()));
        self.found = pool.iter().filter(|s| s.title.to_lowercase().contains(&low) || s.id.starts_with(&low)).take(8).map(|s| row(s, cx)).collect();
        if low.chars().count() < 3 || self.found.len() >= 8 {
            self.answered();
            return;
        }
        let call = shared.update(cx, |s, cx| s.call("GET", &format!("/api/search?q={}", net::encode(&low)), None, cx));
        self.expect(format!("@{}:", kind.name), low, cx);
        self.search = Some(cx.spawn(async move |this, cx| {
            // The titles that fit are an answer already, so one that fails here says nothing.
            let answer = call.await.unwrap_or_default();
            let _ = this.update(cx, |this, cx| {
                this.answered();
                for hit in answer["results"].as_array().into_iter().flatten() {
                    let Some(s) = pool.iter().find(|s| hit["sessionId"] == s.id.as_str()) else { continue };
                    let row = row(s, cx);
                    if this.found.len() < 8 && !this.found.contains(&row) {
                        this.found.push(row);
                    }
                }
                cx.notify();
            });
        }));
    }

    /// The box, with a chip for each thing named in it. "size" is the one of its words.
    pub(super) fn field(&self, s: &Session, size: f32, cx: &mut Context<Self>) -> Textarea {
        let this = cx.entity().downgrade();
        let scope = Scope { thread: self.id.clone(), sent: self.parked.clone(), untold: !Self::works_tasks(s) };
        Textarea::new(&self.input).appearance(false).bordered(false).token(move |token, _, cx| {
            let text = token.token().text();
            let Some(chip) = Chip::parse(text) else { return div().child(text.clone()).into_any_element() };
            let at = token.range();
            let swap = |label: &'static str, glyph: Glyph, text: Option<String>| {
                let (this, at) = (this.clone(), at.clone());
                let act = move |window: &mut Window, cx: &mut App| {
                    let _ = this.update(cx, |this, cx| {
                        this.unfolding = text.is_some();
                        this.swap(at.clone(), text.clone().unwrap_or_default(), window, cx);
                    });
                };
                Hand { label, glyph, act: std::rc::Rc::new(act) }
            };
            let whole = match &chip {
                Chip::Parked { quote: false, n } => scope.sent.body(false, *n).map(str::to_string),
                _ => None,
            };
            let mut hands: Vec<Hand> = whole.map(|t| swap("Expand", i!("maximize-2"), Some(t))).into_iter().collect();
            hands.push(swap("Remove", i!("x"), None));
            let pill = Pill { id: ElementId::from(("written", at.start)), chip, label: None, still: false, scope: scope.clone(), size: px(size), picked: token.is_selected(), hands: Some(hands), brief: false };
            div().px(px(1.)).max_w_full().child(pill.draw(cx)).into_any_element()
        })
    }
}

fn one(kind: &chips::Kind, r: &str, label: String, detail: String) -> Suggestion {
    Suggestion::new(kind.label, kind.glyph, label, detail, format!("@{}:{r} ", kind.name))
}

/// What the thread's MCP servers can be asked for. One with a part to fill in is left open there.
fn resources(servers: &Value, needle: &str, kind: &chips::Kind) -> Vec<Suggestion> {
    let mut found = Vec::new();
    for server in servers.as_array().into_iter().flatten().filter(|s| s["ok"] == true) {
        let (id, name) = (server["id"].as_str().unwrap_or_default(), server["name"].as_str().unwrap_or_default());
        for (list, open) in [("resources", false), ("resourceTemplates", true)] {
            for entry in server[list].as_array().into_iter().flatten() {
                let Some(uri) = entry["uri"].as_str().or(entry["name"].as_str()) else { continue };
                let what = entry["description"].as_str().filter(|d| !d.is_empty());
                let r = format!("{id}/{}", if open { uri.split('{').next().unwrap_or(uri) } else { uri });
                if !format!("{r} {name} {}", what.unwrap_or_default()).to_lowercase().contains(needle) || r.contains(char::is_whitespace) {
                    continue;
                }
                found.push(Suggestion { insert: format!("@{}:{r}{}", kind.name, if open { "" } else { " " }), ..one(kind, "", what.map_or_else(|| uri.to_string(), crate::tools::first_line), format!("{name} \u{b7} {uri}")) });
            }
        }
    }
    found.truncate(12);
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn what_came_in_is_told_from_what_was_there() {
        assert_eq!(came("ab", "aXYb"), 1..3);
        assert_eq!(came("aa", "aaa"), 2..3);
        assert_eq!(came("", "x"), 0..1);
        assert_eq!(came("abc", "ac"), 1..1);
        // Two letters that share their first byte.
        assert_eq!(came("\u{e9}", "\u{e8}"), 0..2);
    }

    #[test]
    fn a_list_that_waits_keeps_what_fits_the_word() {
        let said = |label: &str, detail: &str, insert: &str| Suggestion::new("", i!("folder"), label, detail, insert);
        assert!(said("Settings.rs", "", "@src/Settings.rs ").fits("@", "sett"));
        assert!(said("TASK-9", "Commit on save", "@TASK-9 ").fits("@", "comm"));
        assert!(said("commit:", "", "@commit:").fits("@", "comm"));
        assert!(!said("branch:", "Its commits", "@branch:").fits("@", "comm"), "a kind is found by its name");
        assert!(said("Fix the login", "", "@commit:ab12 ").fits("@commit:", "login"));
        assert!(!said("commit:", "", "@commit:").fits("@commit:", ""), "the kind itself is none of its commits");
    }

    #[test]
    fn a_chip_is_one_once_it_is_finished() {
        let chips = |text: &str, caret: usize, had: &[Range<usize>], whole: bool| content(text, &Sent::default(), Some(caret), had, whole).tokens().iter().map(|t| t.token().text().to_string()).collect::<Vec<_>>();
        assert_eq!(chips("@src/a.ts", 9, &[], false), [""; 0]);
        assert_eq!(chips("@src/a.ts ", 10, &[], false), ["@src/a.ts"]);
        // The blank after it is gone, and it is still one.
        assert_eq!(chips("@src/a.ts", 9, std::slice::from_ref(&(0..9)), false), ["@src/a.ts"]);
        // A link that was pasted is whole, and a folder that is being gone into is not.
        assert_eq!(chips("https://a.dev", 13, &[], true), ["https://a.dev"]);
        assert_eq!(chips("@src/", 5, &[], true), [""; 0]);
        assert_eq!(chips("[pasted text #1] x", 0, &[], false), [""; 0]);
    }
}
