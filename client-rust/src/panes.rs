//! What an opened step shows: a command and what it printed, a file that was read, matches, a diff.
//! A port of client/src/components/tool-views/files.tsx, shell-output.tsx and ui/diff-view.tsx.

use crate::theme::px;
use crate::{
    i,
    steps::title_size,
    theme::{Colors, FONT, MONO, colors},
    tools::{self, Edit},
    transcript::brief,
    ui::{self, Dim, Look, col, key, row},
};
use gpui_kit::{
    component::text::{TextView, TextViewStyle},
    prelude::FluentBuilder as _,
    *,
};
use regex::{Regex, RegexBuilder};
use similar::{ChangeTag, TextDiff};
use std::ops::Range;

pub mod brought;
pub mod browser;
pub mod google;
pub mod handed;
pub mod harness;
pub mod json;
pub mod knowledge;
pub mod media;
pub mod questions;
pub mod script;
pub mod served;
pub mod web;

const LINE: f32 = 20.;
/// Past this a pane scrolls inside itself, so the steps after it stay in reach.
const TALL: f32 = 448.;
const SHORT: f32 = 320.;
/// More than this is cut, with a button for the rest: every line of a long log costs its layout.
const CUT: usize = 8_000;

/// Words in an opened step: the size of its own title, under the answer's. Names, fields, tables, code
/// and captions are 12, and no pane has a size of its own.
pub fn worded<T: Styled>(it: T) -> T {
    it.text_size(title_size()).line_height(px(LINE))
}

/// Markdown in an opened step, its headings hardly larger than its words.
pub fn reading(id: impl Into<ElementId>, text: impl Into<SharedString>, cx: &App) -> TextView {
    brief(id, text, cx).text_size(title_size()).line_height(px(21.))
}

fn name(id: &str, part: &str) -> SharedString {
    format!("{id}-{part}").into()
}

/// Source in its language's colours, on nothing of its own.
pub fn highlighted(id: impl Into<ElementId>, code: &str, language: &str, wraps: bool) -> TextView {
    let mut bare = StyleRefinement::default().p_0().border_0().rounded(px(0.)).bg(transparent_black()).font_family(MONO).text_size(px(12.)).line_height(px(LINE));
    // In a flex row a line is never narrower than its words: what an unbroken one needs, and what keeps the rest from breaking.
    if !wraps {
        bare = bare.flex();
    }
    bare.text.white_space = Some(if wraps { WhiteSpace::Normal } else { WhiteSpace::Nowrap });
    let ticks = code.split(|ch| ch != '`').map(str::len).max().unwrap_or(0).max(2) + 1;
    let fence = "`".repeat(ticks);
    TextView::markdown(id, format!("{fence}{language}\n{code}\n{fence}")).style(TextViewStyle::default().paragraph_gap(rems(0.)).code_block(bare)).selectable(true).code_block_actions(|_, _, _| div())
}

/// Text as it was written, in a box of its own.
pub fn code_pane(id: impl Into<ElementId>, text: impl Into<SharedString>, c: &Colors) -> impl IntoElement {
    div().w_full().rounded(px(9.)).bg(c.muted).overflow_hidden().child(
        ui::scroller(id, div().px(px(12.)).py(px(8.)).font_family(MONO).text_size(px(12.)).line_height(px(LINE)).when(!ui::wraps(), |d| d.whitespace_nowrap()).child(StyledText::new(text.into()))).tall(TALL).wraps(ui::wraps()),
    )
}

/// What went wrong, in the words it was said in.
pub fn failure(id: impl Into<ElementId>, text: String, c: &Colors) -> impl IntoElement {
    div().w_full().rounded(px(9.)).bg(c.destructive.opacity(0.1)).text_color(c.destructive).overflow_hidden().child(ui::scroller(id, div().px(px(12.)).py(px(8.)).font_family(MONO).text_size(px(12.)).line_height(px(LINE)).child(text)).tall(TALL).wraps(true))
}

/// Whether the reader has asked for all of something long, kept with the row that shows it.
fn whole(id: &str, text: String, window: &mut Window, cx: &mut App) -> (String, Option<AnyElement>) {
    let all = window.use_keyed_state(name(id, "all"), cx, |_, _| false);
    match text.char_indices().nth(CUT).filter(|_| !*all.read(cx)) {
        Some((cut, _)) => {
            let more = div().p(px(4.)).child(ui::button(name(id, "more"), "Show everything").look(Look::Ghost).dim(Dim::Xs).on_click(move |_, _, cx| all.update(cx, |all, cx| {
                *all = true;
                cx.notify();
            })));
            (format!("{}\n\u{2026}", text[..cut].trim_end()), Some(more.into_any_element()))
        }
        None => (text, None),
    }
}

// ---- a command ----

#[derive(Clone, Copy, PartialEq, Debug)]
enum Tone {
    Plain,
    Warn,
    Error,
}

/// What a line of output is about, read off its words. "0 errors" is not an error.
fn tone_of(line: &str) -> Tone {
    let line = line.to_lowercase();
    let words: Vec<&str> = line.split(|c: char| !(c.is_alphanumeric() || c == '\'')).filter(|w| !w.is_empty()).collect();
    let none = |n: usize| n > 0 && words[n - 1] == "0";
    let any = |list: &[&str]| words.iter().enumerate().any(|(n, w)| list.contains(w) && !none(n));
    if any(&["error", "errors", "failed", "failure", "failures", "fatal", "denied", "refused", "unreachable", "panic", "exception", "traceback", "cannot", "can't"])
        || ["segmentation fault", "no such file", "not found", "100% packet loss"].iter().any(|s| line.contains(s))
    {
        return Tone::Error;
    }
    if any(&["warn", "warning", "warnings", "warns", "deprecated"]) { Tone::Warn } else { Tone::Plain }
}

/// A line that only parts one piece of output from the next, as scripts print them.
fn heading_of(line: &str) -> Option<&str> {
    let line = line.trim();
    let mark = line.chars().next().filter(|c| "=-#>*".contains(*c))?;
    let label = line.trim_start_matches(mark);
    let long = line.len() - label.len();
    let least = if mark == '-' || mark == '*' { 3 } else { 2 };
    let label = label.strip_prefix(' ')?.trim_end_matches(['=', '-', '#', '<', '*']).trim();
    (long >= least && !label.is_empty()).then_some(label)
}

/// The colours a line of output has anyway: its figures, its strings, its paths.
fn shades(line: &str, c: &Colors) -> Vec<(Range<usize>, HighlightStyle)> {
    let mut out = Vec::new();
    let trimmed = line.trim_start();
    if trimmed.starts_with('#') || trimmed.starts_with("//") {
        return vec![(0..line.len(), HighlightStyle { color: Some(c.muted_fg), font_style: Some(FontStyle::Italic), ..Default::default() })];
    }
    let mut at = 0;
    let bytes = line.as_bytes();
    while at < line.len() {
        let rest = &line[at..];
        let ch = rest.chars().next().unwrap_or(' ');
        let opens = at == 0 || bytes[at - 1].is_ascii_whitespace() || b"([{=:,|".contains(&bytes[at - 1]);
        let (len, tone) = if matches!(ch, '"' | '\'') && opens {
            match rest[1..].find(ch) {
                Some(end) => (end + 2, Some(c.success)),
                None => (1, None),
            }
        } else if opens && (rest.starts_with("https://") || rest.starts_with("http://") || rest.starts_with('/') || rest.starts_with("./") || rest.starts_with("~/")) {
            let end = rest.find(|ch: char| ch.is_whitespace() || "\"'<>|,;)".contains(ch)).unwrap_or(rest.len());
            (end, (end > 2).then_some(c.kind_fetch))
        } else if opens && ch.is_ascii_digit() {
            let end = rest.find(|ch: char| !(ch.is_ascii_alphanumeric() || matches!(ch, '.' | '%' | ':' | '/'))).unwrap_or(rest.len());
            let word = &rest[..end];
            let plain = word.chars().filter(|ch| ch.is_alphabetic()).count() <= 3;
            (end, plain.then_some(c.kind_edit))
        } else if opens && ch.is_ascii_alphabetic() {
            let end = rest.find(|ch: char| !ch.is_ascii_alphanumeric()).unwrap_or(rest.len());
            let known = matches!(&rest[..end], "true" | "false" | "yes" | "no" | "on" | "off" | "null" | "none" | "ok" | "OK" | "up" | "down" | "active" | "inactive" | "enabled" | "disabled" | "running" | "stopped");
            (end, known.then_some(c.kind_think))
        } else {
            (ch.len_utf8(), None)
        };
        if let Some(tone) = tone {
            out.push((at..at + len, HighlightStyle::color(tone)));
        }
        at += len.max(1);
    }
    out
}

/// What a command printed, as numbered lines.
fn printed(id: &str, output: String, failed: bool, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let wraps = window.use_keyed_state(name(id, "wrap"), cx, |_, _| false);
    let wrap = *wraps.read(cx);
    let full = output.trim_end().to_string();
    let count = full.lines().count();
    let (shown, more) = whole(id, full.clone(), window, cx);
    let plain = shown.contains("\n@@ ") || shown.starts_with("diff --git") || shown.contains("\n+++ ");
    let gutter = shown.lines().count().to_string().len() as f32 * 7.3 + 8.;
    let lines = shown.lines().enumerate().map(|(n, line)| {
        let number = div().flex_shrink_0().w(px(gutter + 24.)).pr(px(12.)).text_right();
        if let Some(label) = heading_of(line).filter(|_| !plain) {
            return row().mt(px(8.)).gap(px(8.)).pr(px(12.)).child(number).child(div().font_family(FONT).text_size(px(11.)).font_weight(FontWeight::MEDIUM).text_color(c.foreground).child(label.to_uppercase())).child(div().h(px(1.)).min_w(px(24.)).flex_1().bg(c.border)).into_any_element();
        }
        let tone = if failed { Tone::Plain } else { tone_of(line) };
        let shade = match tone { Tone::Error => Some(c.destructive), Tone::Warn => Some(c.warning), Tone::Plain => None };
        let text = if line.is_empty() { " ".to_string() } else { line.to_string() };
        let marks = if failed || shade.is_some() { Vec::new() } else { shades(&text, c) };
        div()
            .flex()
            .items_start()
            .when_some(shade, |d, t| d.bg(t.opacity(0.1)).text_color(t))
            .child(number.text_color(shade.unwrap_or(c.muted_fg).opacity(0.7)).child((n + 1).to_string()))
            .child(div().pr(px(12.)).when(wrap, |d| d.flex_1().min_w_0()).child(StyledText::new(text).with_highlights(marks)))
            .into_any_element()
    });
    let body = col().pb(px(8.)).font_family(MONO).text_size(px(12.)).line_height(px(19.5)).text_color(if failed { c.destructive } else { c.foreground.opacity(0.85) }).when(!wrap, |d| d.whitespace_nowrap()).children(lines);
    col()
        .w_full()
        .border_t_1()
        .border_color(c.border)
        .child(
            row()
                .gap(px(4.))
                .pl(px(12.))
                .pr(px(4.))
                .py(px(2.))
                .text_size(px(12.))
                .text_color(c.muted_fg)
                .child(div().flex_1().min_w_0().truncate().child(format!("Output \u{b7} {}", ui::plural(count, "line"))))
                .child(key(name(id, "wrap-key"), i!("text-wrap"), if wrap { "Don't wrap lines" } else { "Wrap long lines" }).dim(Dim::Xs).look(if wrap { Look::Secondary } else { Look::Ghost }).on_click(move |_, _, cx| wraps.update(cx, |on, cx| {
                    *on = !*on;
                    cx.notify();
                })))
                .child(key(name(id, "copy-out"), i!("copy"), "Copy output").dim(Dim::Xs).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(full.clone())))),
        )
        .child(ui::scroller(name(id, "lines"), body).tall(TALL).wraps(wrap))
        .children(more)
        .into_any_element()
}

/// A command and what it said, as one thing.
pub fn shell(id: &str, command: &str, output: String, failed: bool, running: bool, exit: Option<i64>, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let blank = output.trim().is_empty();
    let said = exit.filter(|code| *code != 0).map(|code| format!("exited {code}"));
    let copy = [Some(format!("$ {command}")), (!blank).then(|| output.trim_end().to_string()), said.clone()].into_iter().flatten().collect::<Vec<_>>().join("\n");
    col()
        .w_full()
        .rounded_b(px(9.))
        .bg(if failed { c.destructive.opacity(0.1) } else { c.muted })
        .child(
            div().flex().items_start().gap(px(8.)).pl(px(12.)).py(px(8.)).font_family(MONO).text_size(px(12.)).line_height(px(LINE)).child(div().flex_shrink_0().text_color(c.muted_fg).child("$")).child(
                div().flex_1().min_w_0().child(ui::scroller(name(id, "across"), div().pr(px(12.)).child(highlighted(name(id, "command"), command, "bash", ui::wraps()))).wraps(ui::wraps())),
            ),
        )
        .when(!blank, |d| d.child(printed(id, output, failed, &c, window, cx)))
        .when(blank && running, |d| {
            d.child(row().gap(px(8.)).border_t_1().border_color(c.border).px(px(12.)).py(px(6.)).font_family(MONO).text_size(px(12.)).child(ui::beat(name(id, "wait"), 6., c.primary)).child(ui::shimmer(name(id, "waiting"), "Waiting for output\u{2026}", c.muted_fg)))
        })
        .when(failed, |d| {
            d.child(
                row().gap(px(8.)).border_t_1().border_color(c.border).pl(px(12.)).pr(px(4.)).py(px(3.)).font_family(MONO).text_size(px(12.)).text_color(c.destructive).child(div().flex_1().child(said.unwrap_or_else(|| "failed".into()))).child(key(name(id, "copy-all"), i!("copy"), "Copy").dim(Dim::Xs).tint(c.destructive).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(copy.clone())))),
            )
        })
        .into_any_element()
}

// ---- a file ----

/// Lines that came with their own numbers, and the number the first one has.
fn numbered(text: &str, first: usize) -> (String, usize) {
    // An empty last line has lost its tab with the rest of the space at the end.
    let own = |line: &str| {
        let (n, rest) = line.split_once(['\t', '\u{2192}']).unwrap_or((line, ""));
        Some((n.trim().parse::<usize>().ok()?, rest.to_string()))
    };
    let mut lines = text.lines();
    let Some((n, head)) = lines.next().and_then(own) else { return (text.into(), first) };
    let rest: Vec<String> = lines.map(|l| own(l).map_or_else(|| l.to_string(), |(_, rest)| rest)).collect();
    (std::iter::once(head).chain(rest).collect::<Vec<_>>().join("\n"), n)
}

pub fn read(id: &str, text: String, first: usize, language: &str, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let (text, first) = numbered(text.trim_end(), first);
    let (text, more) = whole(id, text, window, cx);
    let numbers = (0..text.lines().count()).map(|n| (n + first).to_string()).collect::<Vec<_>>().join("\n");
    let mono = |d: Div| d.font_family(MONO).text_size(px(12.)).line_height(px(LINE)).whitespace_nowrap();
    let body = div().flex().items_start().py(px(8.)).child(mono(div()).flex_shrink_0().px(px(12.)).text_right().text_color(c.muted_fg).child(StyledText::new(numbers))).child(div().flex_shrink_0().pr(px(12.)).child(highlighted(name(id, "code"), &text, language, false)));
    col().w_full().rounded_b(px(9.)).bg(c.muted).child(ui::scroller(name(id, "file"), body).tall(SHORT)).children(more).into_any_element()
}

// ---- matches ----

/// `path:line:match`, the shape a search answers in.
fn hit(line: &str) -> Option<(&str, &str, &str)> {
    static HIT: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^(.*?):([0-9]+):(.*)$").expect("a pattern"));
    let (_, [path, n, text]) = HIT.captures(line)?.extract();
    Some((path, n, text))
}

/// The pattern the agent searched for. One that does not read as a pattern marks nothing.
fn pattern_of(pattern: &str) -> Option<Regex> {
    RegexBuilder::new(pattern).case_insensitive(true).build().ok().filter(|_| !pattern.is_empty())
}

/// Where a line has what was searched for.
fn found_in(pattern: Option<&Regex>, text: &str) -> Vec<Range<usize>> {
    pattern.into_iter().flat_map(|p| p.find_iter(text)).map(|m| m.range()).filter(|r| !r.is_empty()).collect()
}

/// A short word about a call, in an outline.
fn tag(text: impl Into<SharedString>, c: &Colors) -> Div {
    div().px(px(6.)).rounded_full().border_1().border_color(c.border).font_family(MONO).text_size(px(12.)).line_height(px(18.)).text_color(c.foreground).child(text.into())
}

pub fn matches(id: &str, tool: &tools::ToolRef, output: &str, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let pick = |keys: &[&str]| keys.iter().find_map(|k| tool.raw_input[*k].as_str()).filter(|s| !s.is_empty()).map(str::to_string);
    let (pattern, scope) = (pick(&["pattern", "query"]), pick(&["path", "glob"]));
    let lines: Vec<&str> = output.lines().filter(|l| !l.trim().is_empty()).collect();
    // Kept with the row: a pattern costs more to compile than a line does to draw.
    let asked = pattern.clone().unwrap_or_default();
    let held = window.use_keyed_state(name(id, "pattern"), cx, |_, _| (String::new(), None::<Regex>));
    if held.read(cx).0 != asked {
        let fresh = pattern_of(&asked);
        held.update(cx, |held, _| *held = (asked, fresh));
    }
    let needle = held.read(cx).1.clone();
    let marked = |text: &str| {
        let mark = HighlightStyle { background_color: Some(c.accent), ..Default::default() };
        StyledText::new(text.to_string()).with_highlights(found_in(needle.as_ref(), text).into_iter().map(|at| (at, mark)))
    };
    let shown = lines.iter().take(200).enumerate().map(|(n, line)| {
        let base = div().flex().gap(px(8.)).px(px(12.)).py(px(4.)).when(n > 0, |d| d.border_t_1().border_color(c.border));
        match hit(line) {
            Some((path, at, text)) => base.child(div().flex_shrink_0().text_color(c.muted_fg).child(format!("{}:{at}", tools::short_path(path, 42)))).child(div().flex_1().min_w_0().truncate().child(marked(text.trim()))),
            None => base.child(div().flex_1().min_w_0().truncate().text_color(c.muted_fg).child(line.to_string())),
        }
    });
    let mono = |text: String, tone: Hsla| div().font_family(MONO).text_size(px(12.)).text_color(tone).child(text);
    col()
        .w_full()
        .gap(px(8.))
        .child(
            worded(row()).flex_wrap().gap_x(px(8.)).gap_y(px(4.)).children(pattern.map(|p| mono(p, c.foreground))).children(scope.map(|s| mono(format!("in {}", tools::short_path(&s, 44)), c.muted_fg))).child(div().text_color(c.muted_fg).child(if lines.len() == 1 { "1 match".into() } else { format!("{} matches", lines.len()) })).children(
                tools::flags(tool).into_iter().map(|flag| tag(flag, &c)),
            ),
        )
        .when(!lines.is_empty(), |d| {
            let more = lines.len().saturating_sub(200);
            d.child(div().w_full().rounded(px(9.)).bg(c.muted).overflow_hidden().child(ui::scroller(name(id, "hits"), col().w_full().font_family(MONO).text_size(px(12.)).line_height(px(17.)).children(shown).when(more > 0, |d| d.child(div().px(px(12.)).py(px(4.)).font_family(FONT).text_color(c.muted_fg).child(format!("\u{2026}and {more} more"))))).tall(SHORT).wraps(true)))
        })
        .into_any_element()
}

// ---- a diff ----

#[derive(Debug, PartialEq)]
enum Line {
    Same(String),
    Came(String),
    Went(String),
    Skipped(usize),
}

/// Every line of a change, with long stretches nobody touched folded to three either side.
fn compare(old: &str, new: &str) -> Vec<Line> {
    const AROUND: usize = 3;
    let diff = TextDiff::from_lines(old, new);
    let mut out: Vec<Line> = Vec::new();
    let mut same: Vec<String> = Vec::new();
    fn flush(same: &mut Vec<String>, out: &mut Vec<Line>, end: bool) {
        let (head, tail) = (if out.is_empty() { 0 } else { AROUND }, if end { 0 } else { AROUND });
        if same.len() > head + tail + 1 {
            let skipped = same.len() - head - tail;
            let last = same.split_off(same.len() - tail);
            same.truncate(head);
            out.extend(same.drain(..).map(Line::Same));
            out.push(Line::Skipped(skipped));
            out.extend(last.into_iter().map(Line::Same));
        } else {
            out.extend(same.drain(..).map(Line::Same));
        }
    }
    for change in diff.iter_all_changes() {
        let text = change.value().trim_end_matches(['\n', '\r']).to_string();
        match change.tag() {
            ChangeTag::Equal => same.push(text),
            tag => {
                flush(&mut same, &mut out, false);
                out.push(if tag == ChangeTag::Insert { Line::Came(text) } else { Line::Went(text) });
            }
        }
    }
    flush(&mut same, &mut out, true);
    out
}

/// One change to one file. `bare` leaves off the frame, for a card it fills.
fn change(id: SharedString, edit: &Edit, bare: bool, split: bool, c: &Colors) -> AnyElement {
    let mut lines = compare(&edit.old, &edit.new);
    let count = |f: fn(&Line) -> bool| lines.iter().filter(|l| f(l)).count();
    let (added, removed) = (count(|l| matches!(l, Line::Came(_))), count(|l| matches!(l, Line::Went(_))));
    let rest = lines.len().saturating_sub(1_500);
    lines.truncate(1_500);
    let skipped = |n: usize| div().w_full().my(px(4.)).border_y_1().border_color(c.border).bg(c.muted.opacity(0.5)).px(px(12.)).text_color(c.muted_fg).child(format!("\u{22ef} {n} unchanged {}", if n == 1 { "line" } else { "lines" }));
    let said = |text: &str| if text.is_empty() { " ".to_string() } else { text.to_string() };
    let body = if split {
        let half = |text: Option<String>, tone: Option<Hsla>| div().w(relative(0.5)).px(px(12.)).overflow_hidden().when_some(tone, |d, t| d.bg(t.opacity(0.1)).text_color(t)).when(tone.is_none(), |d| d.text_color(c.muted_fg)).child(text.unwrap_or_else(|| " ".into()));
        col().w_full().children(lines.iter().map(|line| match line {
            Line::Skipped(n) => skipped(*n).into_any_element(),
            Line::Same(t) => div().flex().child(half(Some(said(t)), None)).child(half(Some(said(t)), None)).into_any_element(),
            Line::Went(t) => div().flex().child(half(Some(format!("- {t}")), Some(c.destructive))).child(half(None, None)).into_any_element(),
            Line::Came(t) => div().flex().child(half(None, None)).child(half(Some(format!("+ {t}")), Some(c.success))).into_any_element(),
        }))
    } else {
        col().py(px(4.)).children(lines.iter().map(|line| {
            let (sign, text, tone) = match line {
                Line::Skipped(n) => return skipped(*n).into_any_element(),
                Line::Same(t) => ("", t, None),
                Line::Came(t) => ("+", t, Some(c.success)),
                Line::Went(t) => ("\u{2212}", t, Some(c.destructive)),
            };
            div().flex().when_some(tone, |d, t| d.bg(t.opacity(0.1)).text_color(t)).when(tone.is_none(), |d| d.text_color(c.muted_fg)).child(div().w(px(20.)).flex_shrink_0().text_center().child(sign)).child(div().when(ui::wraps(), |d| d.flex_1().min_w_0()).pr(px(12.)).child(said(text))).into_any_element()
        }))
    };
    let body = body.font_family(MONO).text_size(px(12.)).line_height(px(LINE)).when(!ui::wraps(), |d| d.whitespace_nowrap()).when(rest > 0, |d| d.child(div().px(px(12.)).text_color(c.muted_fg).child(format!("\u{2026}and {rest} more lines"))));
    col()
        .w_full()
        .overflow_hidden()
        .when(!bare, |d| d.rounded(px(9.)).bg(c.well))
        .child(
            row()
                .gap(px(8.))
                .border_b_1()
                .border_color(c.border)
                .bg(c.muted.opacity(0.5))
                .px(px(12.))
                .py(px(4.))
                .font_family(MONO)
                .text_size(px(12.))
                .child(div().flex_1().min_w_0().text_color(c.muted_fg).children(edit.path.clone()))
                .child(div().flex_shrink_0().text_color(c.success).child(format!("+{added}")))
                .child(div().flex_shrink_0().text_color(c.destructive).child(format!("\u{2212}{removed}"))),
        )
        .child(ui::scroller(id, body).tall(SHORT).wraps(split || ui::wraps()))
        .into_any_element()
}

pub fn diff(id: impl Into<SharedString>, edits: &[Edit], bare: bool, split: bool, c: &Colors) -> AnyElement {
    let id: SharedString = id.into();
    let of = |edit: &Edit| edits.iter().filter(|e| e.path == edit.path).count();
    col()
        .w_full()
        .gap(px(8.))
        .children(edits.iter().enumerate().map(|(n, edit)| {
            let (all, nth) = (of(edit), edits[..=n].iter().filter(|e| e.path == edit.path).count());
            col().gap(px(4.)).when(all > 1, |d| d.child(div().px(px(10.)).pt(px(if n == 0 { 8. } else { 0. })).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(format!("hunk {nth} of {all}")))).child(change(format!("{id}-{n}").into(), edit, bare, split, c))
        }))
        .into_any_element()
}

/// A part of an opened step, under its name.
pub fn part(label: impl Into<SharedString>, tone: Hsla, body: impl IntoElement) -> Div {
    col().w_full().gap(px(4.)).child(div().text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(tone).child(label.into())).child(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_line_is_an_error_when_it_says_so_and_not_when_it_counts_none() {
        assert_eq!(tone_of("fatal: your current branch 'main' does not have any commits yet"), Tone::Error);
        assert_eq!(tone_of("ls: x: No such file or directory"), Tone::Error);
        assert_eq!(tone_of("Found 0 errors, 2 warnings"), Tone::Warn);
        assert_eq!(tone_of("Found 0 errors"), Tone::Plain);
        assert_eq!(tone_of("terror"), Tone::Plain);
    }

    #[test]
    fn a_rule_with_words_is_a_heading() {
        assert_eq!(heading_of("== host =="), Some("host"));
        assert_eq!(heading_of("--- conf"), Some("conf"));
        assert_eq!(heading_of("- item"), None);
        assert_eq!(heading_of("====="), None);
    }

    #[test]
    fn a_far_away_line_is_not_drawn() {
        let old: Vec<String> = (0..20).map(|n| n.to_string()).collect();
        let mut new = old.clone();
        new[10] = "ten".into();
        let lines = compare(&(old.join("\n") + "\n"), &(new.join("\n") + "\n"));
        assert_eq!(lines[0], Line::Skipped(7));
        assert_eq!(lines.last(), Some(&Line::Skipped(6)));
        assert_eq!(lines.iter().filter(|l| matches!(l, Line::Same(_))).count(), 6);
    }

    #[test]
    fn numbers_a_file_came_with_are_not_said_twice() {
        assert_eq!(numbered("     5\tlet a;\n     6\tlet b;", 1), ("let a;\nlet b;".into(), 5));
        assert_eq!(numbered("plain", 3), ("plain".into(), 3));
        assert_eq!(hit("src/a.rs:12:let a: u8;"), Some(("src/a.rs", "12", "let a: u8;")));
        assert_eq!(hit(r"C:\src\a.rs:12:let a: u8;"), Some((r"C:\src\a.rs", "12", "let a: u8;")));
        assert_eq!(hit("note: this"), None);
    }

    #[test]
    fn a_match_is_marked_by_the_pattern_that_found_it() {
        let marks = |pattern: &str, text: &str| found_in(pattern_of(pattern).as_ref(), text);
        assert_eq!(marks("web_?(search|fetch)", "WebSearch, web_fetch"), [0..9, 11..20]);
        assert_eq!(marks("x*", "axb"), [1..2]);
        assert!(marks("(", "f(").is_empty());
        assert!(marks("", "f(").is_empty());
    }

    #[test]
    fn a_long_search_counts_only_its_matches() {
        let line = "src/a.rs:12:let a: u8;\n";
        let tool = tools::ToolRef { raw_output: serde_json::json!(line.repeat(1_000)), ..Default::default() };
        assert_eq!(tools::found(&tool).lines().count(), 1_000);
        assert!(tools::output(&tool).lines().count() < 1_000);
    }

    #[test]
    fn every_shade_is_inside_its_line() {
        let c = crate::theme::preview(&serde_json::json!({}), false);
        for line in ["  8 lexer.rs", "a \u{e9}'x' /usr/bin 12ms \"open", "# note", "http://a.b/c?d=1, 10.0.0.1:80"] {
            let mut last = 0;
            for (range, _) in shades(line, &c) {
                assert!(range.start >= last && line.get(range.clone()).is_some(), "{line} {range:?}");
                last = range.end;
            }
        }
    }
}
