//! Styled text cut into lines of a width.

use ratatui::style::Style;
use ratatui::text::{Line, Span};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

pub fn width(text: &str) -> usize {
    text.width()
}

/// What a terminal can show: tabs opened out, control characters gone.
pub fn clean(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\t' => out.push_str("    "),
            '\n' => out.push('\n'),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// Cut to a width, with the cut marked.
pub fn fit(text: &str, room: usize) -> String {
    if width(text) <= room {
        return text.into();
    }
    let mut out = String::new();
    let mut used = 1;
    for c in text.chars() {
        used += c.width().unwrap_or(0);
        if used > room {
            break;
        }
        out.push(c);
    }
    if room > 0 {
        out.push('…');
    }
    out
}

fn span_width(spans: &[Span]) -> usize {
    spans.iter().map(|s| width(&s.content)).sum()
}

/// Wrap at words, and inside one only where it is longer than a line. `first`
/// goes before the first line and `rest` before each that follows.
pub fn wrap(spans: &[Span], room: usize, first: &[Span<'static>], rest: &[Span<'static>]) -> Vec<Line<'static>> {
    let text: Vec<(char, Style)> = spans.iter().flat_map(|s| s.content.chars().map(|c| (c, s.style))).collect();
    let mut out = Vec::new();
    let mut start = 0;
    loop {
        let lead = if out.is_empty() { first } else { rest };
        let room = room.saturating_sub(span_width(lead)).max(4);
        let (mut used, mut end, mut space) = (0, start, None);
        while let Some((c, _)) = text.get(end) {
            let wide = c.width().unwrap_or(0);
            // A space past the edge ends the line without needing room on it.
            if *c == ' ' {
                space = Some(end);
            }
            if used + wide > room {
                break;
            }
            used += wide;
            end += 1;
        }
        let whole = end == text.len();
        let cut = if whole { end } else { space.filter(|at| *at > start).unwrap_or(end.max(start + 1)) };
        let mut line = lead.to_vec();
        line.extend(joined(&text[start..cut]));
        out.push(Line::from(line));
        if whole {
            return out;
        }
        start = if text.get(cut).is_some_and(|(c, _)| *c == ' ') { cut + 1 } else { cut };
    }
}

fn joined(text: &[(char, Style)]) -> Vec<Span<'static>> {
    let mut out: Vec<Span<'static>> = Vec::new();
    for (c, style) in text {
        match out.last_mut() {
            Some(last) if last.style == *style => last.content.to_mut().push(*c),
            _ => out.push(Span::styled(c.to_string(), *style)),
        }
    }
    out
}

/// Plain text of one style, line by line.
pub fn block(text: &str, style: Style, room: usize, lead: &[Span<'static>]) -> Vec<Line<'static>> {
    text.split('\n').flat_map(|line| wrap(&[Span::styled(line, style)], room, lead, lead)).collect()
}

#[cfg(test)]
pub fn shown(lines: &[Line]) -> Vec<String> {
    lines.iter().map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect::<String>().trim_end().to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cut(text: &str, room: usize) -> Vec<String> {
        shown(&wrap(&[Span::raw(text)], room, &[Span::raw("- ")], &[Span::raw("  ")]))
    }

    #[test]
    fn words_stay_whole_where_they_fit() {
        assert_eq!(cut("one two three", 9), ["- one two", "  three"]);
        assert_eq!(cut("abcdefghijkl", 8), ["- abcdef", "  ghijkl"]);
        assert_eq!(cut("", 8), ["-"]);
        assert_eq!(cut("ab 日本語日本語", 8), ["- ab", "  日本語", "  日本語"]);
    }

    #[test]
    fn a_cut_is_marked_and_never_too_wide() {
        assert_eq!(fit("hello", 5), "hello");
        assert_eq!(fit("hello!", 5), "hell…");
        assert_eq!(fit("日本語", 4), "日…");
        assert_eq!(clean("a\tb\u{7}c"), "a    bc");
    }
}
