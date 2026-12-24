//! What a message carries besides its words: long pastes, quotes, and what the server added about the
//! things it mentions. Folded out of the text to be read, and put back for the agent. No drawing.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// A body that stands in the text as a token.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Parked {
    pub n: usize,
    pub quote: bool,
    pub text: String,
}

impl Parked {
    pub fn token(&self) -> String {
        token(self.quote, self.n)
    }
}

pub fn token(quote: bool, n: usize) -> String {
    format!("[{} text #{n}]", if quote { "quoted" } else { "pasted" })
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Sent {
    /// What was typed, with a token for each body.
    pub text: String,
    pub parked: Vec<Parked>,
    /// What the agent was told of each task, by its key.
    pub tasks: HashMap<String, String>,
    /// And of each typed mention, by its kind:ref.
    pub mentions: HashMap<String, String>,
}

impl Sent {
    pub fn body(&self, quote: bool, n: usize) -> Option<&str> {
        self.parked.iter().find(|p| p.quote == quote && p.n == n).map(|p| p.text.as_str())
    }
}

/// The same thresholds as the web client's lib/pastes.ts.
pub fn is_long(text: &str) -> bool {
    text.len() >= 1_200 && text.chars().count() >= 1_200 || text.split('\n').count() >= 12
}

/// The token for a body, which is parked unless it is already. A number that is taken by other words
/// is not given out again.
pub fn park(parked: &mut Vec<Parked>, quote: bool, wanted: Option<usize>, text: &str) -> String {
    if let Some(p) = parked.iter().find(|p| p.quote == quote && p.text == text) {
        return p.token();
    }
    let own = |n: usize| parked.iter().any(|p| p.quote == quote && p.n == n);
    let n = wanted.filter(|n| *n > 0 && !own(*n)).unwrap_or_else(|| parked.iter().filter(|p| p.quote == quote).map(|p| p.n).max().unwrap_or(0) + 1);
    parked.push(Parked { n, quote, text: text.into() });
    token(quote, n)
}

/// The message without what the server added to it.
pub fn fold_context(text: &str) -> String {
    let sent = fold_added(text);
    sent.text
}

/// A message as it was sent, taken apart.
pub fn fold(text: &str) -> Sent {
    let mut sent = fold_added(text);
    sent.text = fold_into(&sent.text, &mut sent.parked);
    sent
}

fn fold_added(text: &str) -> Sent {
    let mut sent = Sent::default();
    let mut rest = drop_persona(text);
    loop {
        if let Some((typed, found)) = trailing(rest, "context") {
            found.into_iter().for_each(|(k, v)| drop(sent.mentions.entry(k).or_insert(v)));
            rest = typed;
        } else if let Some((typed, found)) = trailing(rest, "tasks") {
            found.into_iter().for_each(|(k, v)| drop(sent.tasks.entry(k).or_insert(v)));
            rest = typed;
        } else {
            break;
        }
    }
    sent.text = rest.to_string();
    sent
}

/// Pastes and quotes only, beside the bodies that are parked already.
pub fn fold_into(text: &str, parked: &mut Vec<Parked>) -> String {
    let text = fold_pastes(text, parked);
    fold_quotes(&text, parked)
}

/// What the composer keeps of a message: its words and quotes, with a token for a long paste.
pub fn typed(text: &str) -> String {
    let sent = fold(text);
    unquote(&sent.text, &sent.parked).trim().to_string()
}

/// A persona's change is said by a row of its own.
fn drop_persona(text: &str) -> &str {
    let end = text.trim_end();
    match end.rfind("\n\n<persona>\n") {
        Some(at) if end.ends_with("\n</persona>") => &end[..at],
        _ => text,
    }
}

/// The block of this name at the very end, and what stands before it. One inside the words is words.
fn trailing<'a>(text: &'a str, name: &str) -> Option<(&'a str, Vec<(String, String)>)> {
    let end = text.trim_end();
    if !end.ends_with(&format!("</{name}>")) {
        return None;
    }
    let at = end.rfind(&format!("<{name}>\n"))?;
    let (open, close) = if name == "tasks" { ("<task ", "\n</task>") } else { ("<mention ", "\n</mention>") };
    let (mut found, mut rest) = (Vec::new(), &end[at..]);
    while let Some(from) = rest.find(open) {
        let Some(head) = rest[from..].find(">\n").map(|n| from + n) else { break };
        let Some(foot) = rest[head + 1..].find(close).map(|n| head + 1 + n) else { break };
        let attr = |key: &str| {
            let tag = &rest[from..head];
            let value = &tag[tag.find(&format!(" {key}=\""))? + key.len() + 3..];
            Some(value[..value.find('"')?].replace("&quot;", "\"").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&"))
        };
        let key = if name == "tasks" { attr("key") } else { attr("kind").zip(attr("ref")).map(|(k, r)| format!("{k}:{r}")) };
        if let Some(key) = key {
            found.push((key, rest[(head + 2).min(foot)..foot].to_string()));
        }
        rest = &rest[foot + close.len()..];
    }
    (!found.is_empty()).then(|| (end[..at].trim_end(), found))
}

fn ticks(line: &str) -> usize {
    line.bytes().take_while(|b| *b == b'`').count()
}

fn fold_pastes(text: &str, parked: &mut Vec<Parked>) -> String {
    let lines: Vec<&str> = text.split('\n').collect();
    let (mut out, mut at, mut joined) = (String::with_capacity(text.len()), 0, true);
    while let Some(line) = lines.get(at) {
        let fence = ticks(line);
        let named = (fence >= 3).then(|| line[fence..].strip_prefix("pasted-text")).flatten();
        let long = named.and_then(|_| lines[at + 1..].iter().position(|l| l.len() == fence && ticks(l) == fence));
        if let (Some(named), Some(long)) = (named, long) {
            let n = named.trim().trim_start_matches('#').parse().ok();
            out.push_str(&park(parked, false, n, &lines[at + 1..at + 1 + long].join("\n")));
            // The line breaks round the fence were put there with it.
            joined = true;
            at += long + 2;
            continue;
        }
        if !joined {
            out.push('\n');
        }
        out.push_str(line);
        joined = false;
        at += 1;
    }
    out
}

fn fold_quotes(text: &str, parked: &mut Vec<Parked>) -> String {
    if !text.starts_with('>') && !text.contains("\n>") {
        return text.to_string();
    }
    let said = |line: &str| line.strip_prefix('>').map(|l| l.strip_prefix(' ').unwrap_or(l).to_string());
    let lines: Vec<&str> = text.split('\n').collect();
    let (mut out, mut at, mut joined, mut fence) = (String::with_capacity(text.len()), 0, true, 0);
    while let Some(line) = lines.get(at) {
        let own = ticks(line.trim_start());
        if own >= 3 && (fence == 0 || own >= fence) {
            fence = if fence == 0 { own } else { 0 };
        }
        let quoted: Vec<String> = if fence == 0 { lines[at..].iter().map_while(|l| said(l)).collect() } else { Vec::new() };
        if !joined {
            out.push('\n');
        }
        if quoted.is_empty() {
            out.push_str(line);
            joined = false;
            at += 1;
            continue;
        }
        at += quoted.len();
        out.push_str(&park(parked, true, None, &quoted.join("\n")));
        out.push(' ');
        // The blank line after a quote is what parts it from the words it leads.
        if lines.get(at).is_some_and(|l| l.is_empty()) {
            at += 1;
        }
        joined = true;
    }
    out
}

/// The quotes as markdown again. The pastes stay tokens.
pub fn unquote(text: &str, parked: &[Parked]) -> String {
    let mut out = text.to_string();
    for p in parked.iter().filter(|p| p.quote) {
        let token = p.token();
        let quote = p.text.split('\n').map(|l| if l.is_empty() { ">".to_string() } else { format!("> {l}") }).collect::<Vec<_>>().join("\n");
        while let Some(at) = out.find(&token) {
            let end = at + token.len();
            let end = end + usize::from(out[end..].starts_with(' '));
            let before = if at == 0 || out[..at].ends_with('\n') { "" } else { "\n\n" };
            out.replace_range(at..end, &format!("{before}{quote}\n\n"));
        }
    }
    out
}

/// The message as it goes out: every body where its token stood.
pub fn expand(text: &str, parked: &[Parked]) -> String {
    let mut out = unquote(text, parked);
    for p in parked.iter().filter(|p| !p.quote) {
        let token = p.token();
        if !out.contains(&token) {
            continue;
        }
        // Longer than any run of ticks in what it holds, or it would close early.
        let most = p.text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
        let fence = "`".repeat(3.max(most + 1));
        out = out.split(token.as_str()).collect::<Vec<_>>().join(&format!("\n{fence}pasted-text #{}\n{}\n{fence}\n", p.n, p.text));
    }
    out
}

/// Whether a body was written as markdown. A log has no blank lines, and read as markdown it would
/// run together. The web client's lib/paste-markdown.ts.
pub fn reads_as_markdown(text: &str) -> bool {
    let body = text.trim();
    if body.is_empty() || body.lines().any(|l| l.chars().count() > 200) {
        return false;
    }
    let marked = |line: &str| {
        let l = line.trim_start_matches(' ');
        if line.len() - l.len() > 3 {
            return false;
        }
        let hashes = l.bytes().take_while(|b| *b == b'#').count();
        let digits = l.bytes().take_while(u8::is_ascii_digit).count();
        (1..=6).contains(&hashes) && l[hashes..].starts_with(' ')
            || ["- ", "* ", "+ ", "> ", "```", "~~~"].iter().any(|m| l.starts_with(m))
            || digits > 0 && [". ", ") "].iter().any(|m| l[digits..].starts_with(m))
            || l.starts_with('|') && l[1..].contains('|')
            || l.starts_with('[') && l.contains("]:")
    };
    if body.lines().any(marked) {
        return true;
    }
    body.split('\n').collect::<Vec<_>>().split(|l| l.trim().is_empty()).all(|run| run.len() < 4)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_paste_goes_out_whole_and_comes_back_as_its_token() {
        let body = "one\n```\ntwo\n```";
        let mut parked = Vec::new();
        let token = park(&mut parked, false, None, body);
        let text = format!("Read {token} and say");
        let out = expand(&text, &parked);
        assert_eq!(out, format!("Read \n````pasted-text #1\n{body}\n````\n and say"));
        let back = fold(&out);
        assert_eq!((back.text, back.parked), (text, parked));
    }

    #[test]
    fn a_quote_leads_the_words_under_it() {
        let sent = fold("First\n\n> a\n>\n> b\n\nWhy?");
        assert_eq!(sent.text, "First\n\n[quoted text #1] Why?");
        assert_eq!(sent.body(true, 1), Some("a\n\nb"));
        assert_eq!(expand(&sent.text, &sent.parked), "First\n\n> a\n>\n> b\n\nWhy?");
        assert_eq!(fold("```\n> not one\n```").parked, []);
        assert_eq!(expand("see [quoted text #1]", &sent.parked), "see \n\n> a\n>\n> b\n\n");
    }

    #[test]
    fn a_number_is_not_given_to_other_words() {
        let mut parked = vec![Parked { n: 1, quote: false, text: "a".into() }];
        assert_eq!(fold_into("```pasted-text #1\nb\n```", &mut parked), "[pasted text #2]");
        assert_eq!(fold_into("```pasted-text #1\na\n```", &mut parked), "[pasted text #1]");
        assert_eq!(parked.len(), 2);
    }

    #[test]
    fn what_the_server_added_is_folded_out_in_either_order() {
        let tasks = "<tasks>\nWork them.\n<task key=\"DAE-1\" title=\"x\">\nBody\n</task>\n</tasks>";
        let context = "<context>\n<mention kind=\"file\" ref=\"src/a.ts:1-2\">\n1 a\n</mention>\n<mention kind=\"tag\" ref=\"a&amp;b\">\nT\n</mention>\n</context>";
        for text in [format!("Do it\n\n{tasks}\n\n{context}"), format!("Do it\n\n{context}\n\n{tasks}\n")] {
            let sent = fold(&text);
            assert_eq!(sent.text, "Do it");
            assert_eq!(sent.tasks["DAE-1"], "Body");
            assert_eq!(sent.mentions["file:src/a.ts:1-2"], "1 a");
            assert_eq!(sent.mentions["tag:a&b"], "T");
        }
        assert_eq!(fold("a <context> b").text, "a <context> b");
        assert_eq!(fold("Hi\n\n<persona>\nBe kind\n</persona>").text, "Hi");
    }

    #[test]
    fn a_brief_is_markdown_and_a_log_is_not() {
        assert!(reads_as_markdown("# Plan\nDo it"));
        assert!(reads_as_markdown("One.\n\nTwo."));
        assert!(!reads_as_markdown("at a\nat b\nat c\nat d\nat e"));
        assert!(!reads_as_markdown(&"x".repeat(300)));
    }
}
