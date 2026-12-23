//! What is on a terminal's screen as text that can be picked, looked through and followed, and what a
//! press or the pointer sends to the program on it. No window here, so all of it is tested.

use crate::terminal_keys::{Held, with_modifiers};
use gpui_kit::Keystroke;
use vt100::{MouseProtocolEncoding, MouseProtocolMode, Screen};

// ---- keys ----

/// What a key sends. The letters come from the platform, already composed. Nothing for a press that
/// means nothing to a shell, which is then the app's.
pub fn bytes(stroke: &Keystroke, app_cursor: bool) -> Option<String> {
    let m = &stroke.modifiers;
    let held = Held { ctrl: m.control, alt: m.alt, shift: m.shift };
    let moves = |last: char| {
        let plain = format!("\u{1b}[{last}");
        if held != Held::default() { with_modifiers(&plain, held) } else if app_cursor { format!("\u{1b}O{last}") } else { plain }
    };
    let coded = |base: &str| with_modifiers(base, held);
    if m.platform {
        return None;
    }
    let named = match stroke.key.as_str() {
        "enter" => if m.alt { "\u{1b}\r".into() } else { "\r".into() },
        "backspace" => match (m.alt, m.control) {
            (true, _) => "\u{1b}\u{7f}".into(),
            (_, true) => "\u{8}".into(),
            _ => "\u{7f}".into(),
        },
        "tab" => if m.shift { "\u{1b}[Z".into() } else { "\t".into() },
        "escape" => if m.alt { "\u{1b}\u{1b}".into() } else { "\u{1b}".into() },
        "up" => moves('A'),
        "down" => moves('B'),
        "right" => moves('C'),
        "left" => moves('D'),
        "home" => moves('H'),
        "end" => moves('F'),
        "pageup" => coded("\u{1b}[5~"),
        "pagedown" => coded("\u{1b}[6~"),
        "delete" => coded("\u{1b}[3~"),
        "insert" => coded("\u{1b}[2~"),
        "f1" => "\u{1b}OP".into(),
        "f2" => "\u{1b}OQ".into(),
        "f3" => "\u{1b}OR".into(),
        "f4" => "\u{1b}OS".into(),
        "f5" => coded("\u{1b}[15~"),
        "f6" => coded("\u{1b}[17~"),
        "f7" => coded("\u{1b}[18~"),
        "f8" => coded("\u{1b}[19~"),
        "f9" => coded("\u{1b}[20~"),
        "f10" => coded("\u{1b}[21~"),
        "f11" => coded("\u{1b}[23~"),
        "f12" => coded("\u{1b}[24~"),
        "space" if m.control => "\0".into(),
        "space" => if m.alt { "\u{1b} ".into() } else { " ".into() },
        _ => String::new(),
    };
    if !named.is_empty() {
        return Some(named);
    }
    let single = stroke.key.chars().next().filter(|_| stroke.key.chars().count() == 1);
    // Ctrl and Alt together with a sign that was typed is how some keyboards write it.
    let written = stroke.key_char.clone().filter(|_| m.control && m.alt);
    if m.control && written.is_none() {
        if m.shift {
            return None;
        }
        // Ctrl and a letter is that letter's place in the alphabet.
        let sent = match single?.to_ascii_lowercase() {
            letter @ 'a'..='z' => (letter as u8 - b'a' + 1) as char,
            '[' => '\u{1b}',
            '\\' => '\u{1c}',
            ']' => '\u{1d}',
            '/' => '\u{1f}',
            _ => return None,
        };
        return Some(if m.alt { format!("\u{1b}{sent}") } else { sent.to_string() });
    }
    if let Some(written) = written {
        return Some(written);
    }
    let typed = stroke.key_char.clone().or_else(|| single.map(|c| if m.shift { c.to_uppercase().collect() } else { c.to_string() }))?;
    Some(if m.alt { format!("\u{1b}{typed}") } else { typed })
}

/// What a program asks its terminal and waits to hear: what it is, and where the cursor stands.
/// Live output is answered, and so is what a new shell said first. Any other scrollback was asked of somebody else.
pub fn replies(data: &str, (row, col): (u16, u16)) -> String {
    let mut out = String::new();
    if data.contains("\u{1b}[c") || data.contains("\u{1b}[0c") {
        out += "\u{1b}[?62;22c";
    }
    if data.contains("\u{1b}[6n") {
        out += &format!("\u{1b}[{};{}R", row + 1, col + 1);
    }
    out
}

/// Words put on the clipboard elsewhere, as a terminal hands them over: each line's end is a return,
/// and a program that asked is told where they begin and end.
pub fn pasted(text: &str, bracketed: bool) -> String {
    let text = text.replace("\r\n", "\r").replace('\n', "\r");
    if bracketed { format!("\u{1b}[200~{}\u{1b}[201~", text.replace("\u{1b}[201~", "")) } else { text }
}

// ---- the pointer, for a program that asked for it ----

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Act {
    Press,
    Release,
    /// Moved, with a button down or without.
    Move { held: bool },
}

/// `button` is 0 left, 1 middle, 2 right, 3 none, 64 and 65 a wheel up and down.
pub fn mouse(mode: MouseProtocolMode, encoding: MouseProtocolEncoding, act: Act, button: u8, (row, col): (u16, u16), m: Held) -> Option<String> {
    use MouseProtocolMode::*;
    let wanted = match (mode, act) {
        (None, _) => false,
        (_, Act::Press) => true,
        (Press, _) => false,
        (_, Act::Release) => button < 64,
        (ButtonMotion, Act::Move { held }) => held,
        (AnyMotion, Act::Move { .. }) => true,
        (PressRelease, Act::Move { .. }) => false,
    };
    if !wanted {
        return Option::None;
    }
    let extra = 4 * m.shift as u8 + 8 * m.alt as u8 + 16 * m.ctrl as u8 + if matches!(act, Act::Move { .. }) { 32 } else { 0 };
    let (row, col) = (row + 1, col + 1);
    if encoding == MouseProtocolEncoding::Sgr {
        return Some(format!("\u{1b}[<{};{col};{row}{}", button + extra, if act == Act::Release { 'm' } else { 'M' }));
    }
    // The old form has no room for a place past the 223rd, and does not say which button was let go.
    let button = if act == Act::Release { 3 } else { button };
    let sign = |n: u16| char::from_u32(n as u32 + 32).filter(|_| n <= 223);
    Some(format!("\u{1b}[M{}{}{}", sign((button + extra) as u16)?, sign(col)?, sign(row)?))
}

// ---- text ----

/// A line counted from the first the shell ever wrote, and a column of it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Place {
    pub line: usize,
    pub col: u16,
}

/// From the first of two places up to and with the second.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Span {
    pub from: Place,
    pub to: Place,
}

impl Span {
    pub fn between(a: Place, b: Place) -> Self {
        Self { from: a.min(b), to: a.max(b) }
    }
    /// The columns of one line that are in it, as a start and an end.
    pub fn on(&self, line: usize, cols: u16) -> Option<(u16, u16)> {
        if line < self.from.line || line > self.to.line {
            return None;
        }
        let from = if line == self.from.line { self.from.col } else { 0 };
        let to = if line == self.to.line { self.to.col + 1 } else { cols };
        (from < to).then_some((from, to.min(cols)))
    }
    pub fn holds(&self, at: Place) -> bool {
        self.from <= at && at <= self.to
    }
}

pub struct Line {
    pub at: usize,
    /// Each character and the column it starts in.
    pub text: Vec<(char, u16)>,
    /// It goes on in the next one: the words were too long for the screen, not ended.
    pub wrapped: bool,
}

/// Lines `from` to `to` of what the terminal still remembers, counted from the oldest.
pub fn read(screen: &mut Screen, from: usize, to: usize) -> Vec<Line> {
    let (keep, back) = (screen.scrollback(), screen.scrollback_len());
    let (rows, cols) = (screen.size().0.get(), screen.size().1.get());
    let last = to.min(back + rows as usize - 1);
    let mut out = Vec::new();
    let mut at = from;
    while at <= last {
        screen.set_scrollback(back.saturating_sub(at));
        let top = back - screen.scrollback();
        for r in (at - top) as u16..rows {
            if at > last {
                break;
            }
            let mut text = Vec::new();
            for col in 0..cols {
                let Some(cell) = screen.cell(r, col).filter(|c| !c.is_wide_continuation()) else { continue };
                if cell.has_contents() { text.extend(cell.contents().chars().map(|c| (c, col))) } else { text.push((' ', col)) }
            }
            out.push(Line { at, text, wrapped: screen.row_wrapped(r) });
            at += 1;
        }
    }
    screen.set_scrollback(keep);
    out
}

/// The words in a span, a line that only wrapped staying one line.
pub fn picked(lines: &[Line], span: Span, cols: u16) -> String {
    let mut out = String::new();
    for line in lines {
        let Some((from, to)) = span.on(line.at, cols) else { continue };
        let words: String = line.text.iter().filter(|(_, col)| (from..to).contains(col)).map(|(c, _)| *c).collect();
        if line.wrapped { out.push_str(&words) } else { out.push_str(words.trim_end()) }
        if line.at < span.to.line && !line.wrapped {
            out.push('\n');
        }
    }
    out
}

/// Lines joined where they only wrapped, each character with its place.
fn joined(lines: &[Line]) -> Vec<Vec<(char, Place)>> {
    let mut out: Vec<Vec<(char, Place)>> = Vec::new();
    let mut open = false;
    for line in lines {
        let words = line.text.iter().map(|(c, col)| (*c, Place { line: line.at, col: *col }));
        match out.last_mut().filter(|_| open) {
            Some(last) => last.extend(words),
            None => out.push(words.collect()),
        }
        open = line.wrapped;
    }
    out
}

/// Everywhere these words are, whatever their case.
pub fn search(lines: &[Line], words: &str) -> Vec<Span> {
    let low = |c: char| c.to_lowercase().next().unwrap_or(c);
    let needle: Vec<char> = words.chars().map(low).collect();
    if needle.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for line in joined(lines) {
        let mut at = 0;
        while at + needle.len() <= line.len() {
            if needle.iter().zip(&line[at..]).all(|(n, (c, _))| *n == low(*c)) {
                out.push(Span { from: line[at].1, to: line[at + needle.len() - 1].1 });
                at += needle.len();
            } else {
                at += 1;
            }
        }
    }
    out
}

/// The run of characters of one kind around a place.
fn around(lines: &[Line], at: Place, same: impl Fn(char) -> bool) -> Option<(String, Span)> {
    let line = joined(lines).into_iter().find(|l| l.iter().any(|(_, p)| *p == at))?;
    let here = line.iter().position(|(_, p)| *p == at)?;
    if !same(line[here].0) {
        return None;
    }
    let from = line[..here].iter().rposition(|(c, _)| !same(*c)).map_or(0, |n| n + 1);
    let to = line[here..].iter().position(|(c, _)| !same(*c)).map_or(line.len(), |n| here + n);
    Some((line[from..to].iter().map(|(c, _)| *c).collect(), Span { from: line[from].1, to: line[to - 1].1 }))
}

/// The word under a double press.
pub fn word(lines: &[Line], at: Place) -> Option<Span> {
    around(lines, at, |c| !c.is_whitespace() && !"()[]{}'\",;:<>|`".contains(c)).map(|w| w.1)
}

/// The address under the pointer, when there is one.
pub fn link(lines: &[Line], at: Place) -> Option<(String, Span)> {
    let (run, span) = around(lines, at, |c| !c.is_whitespace() && !c.is_control() && !"<>\"'`{}|\\^".contains(c))?;
    let start = ["https://", "http://"].iter().filter_map(|s| run.rfind(s)).max()?;
    let mut url = &run[start..];
    // The sign a sentence ends with is the sentence's, and so is a bracket the address did not open.
    while let Some(last) = url.chars().last() {
        let unopened = |open: char, close: char| last == close && url.matches(close).count() > url.matches(open).count();
        let loose = ".,;:!?".contains(last) || unopened('(', ')') || unopened('[', ']');
        if !loose {
            break;
        }
        url = &url[..url.len() - last.len_utf8()];
    }
    if url.ends_with("//") {
        return None;
    }
    // Counted again in places, since what was cut off both ends is not part of it.
    let line = joined(lines).into_iter().find(|l| l.iter().any(|(_, p)| *p == at))?;
    let first = line.iter().position(|(_, p)| *p == span.from)? + run[..start].chars().count();
    let span = Span { from: line[first].1, to: line[first + url.chars().count() - 1].1 };
    span.holds(at).then(|| (url.to_string(), span))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use std::num::NonZero;

    fn shell(rows: u16, cols: u16, said: &str) -> vt100::Parser {
        let mut parser = vt100::Parser::new(NonZero::new(rows).unwrap(), NonZero::new(cols).unwrap(), 100);
        parser.process(said.as_bytes());
        parser
    }
    fn at(line: usize, col: u16) -> Place {
        Place { line, col }
    }

    #[test]
    fn keys_become_what_a_shell_reads() {
        let send = |chord: &'static str| bytes(&Keystroke::parse(chord).unwrap(), false);
        assert_eq!(send("ctrl-c").as_deref(), Some("\u{3}"));
        assert_eq!(send("enter").as_deref(), Some("\r"));
        assert_eq!(send("up").as_deref(), Some("\u{1b}[A"));
        assert_eq!(bytes(&Keystroke::parse("up").unwrap(), true).as_deref(), Some("\u{1b}OA"));
        assert_eq!(send("ctrl-right").as_deref(), Some("\u{1b}[1;5C"));
        assert_eq!(send("shift-f5").as_deref(), Some("\u{1b}[15;2~"));
        assert_eq!(send("a").as_deref(), Some("a"));
        assert_eq!(send("alt-b").as_deref(), Some("\u{1b}b"));
        // These are not a shell's, so they stay the app's.
        assert_eq!([send("cmd-k"), send("ctrl-shift-f"), send("ctrl-,"), send("ctrl-=")], [None, None, None, None]);
    }

    #[test]
    fn a_terminal_says_what_it_is_when_asked() {
        assert_eq!(replies("\u{1b}[0c", (0, 0)), "\u{1b}[?62;22c");
        assert_eq!(replies("x\u{1b}[6n", (2, 4)), "\u{1b}[3;5R");
        assert_eq!(replies("plain", (0, 0)), "");
    }

    #[test]
    fn a_paste_cannot_end_itself_early() {
        assert_eq!(pasted("a\nb\r\nc", false), "a\rb\rc");
        assert_eq!(pasted("a\u{1b}[201~rm", true), "\u{1b}[200~arm\u{1b}[201~");
    }

    #[test]
    fn the_pointer_is_said_only_to_who_asked() {
        use {MouseProtocolEncoding as E, MouseProtocolMode as M};
        let none = Held::default();
        assert_eq!(mouse(M::None, E::Sgr, Act::Press, 0, (0, 0), none), None);
        assert_eq!(mouse(M::PressRelease, E::Sgr, Act::Press, 0, (4, 9), none).as_deref(), Some("\u{1b}[<0;10;5M"));
        assert_eq!(mouse(M::PressRelease, E::Sgr, Act::Release, 0, (4, 9), none).as_deref(), Some("\u{1b}[<0;10;5m"));
        assert_eq!(mouse(M::PressRelease, E::Sgr, Act::Move { held: true }, 0, (4, 9), none), None);
        assert_eq!(mouse(M::ButtonMotion, E::Sgr, Act::Move { held: true }, 0, (4, 9), none).as_deref(), Some("\u{1b}[<32;10;5M"));
        assert_eq!(mouse(M::ButtonMotion, E::Sgr, Act::Move { held: false }, 3, (4, 9), none), None);
        assert_eq!(mouse(M::PressRelease, E::Sgr, Act::Press, 64, (0, 0), Held { ctrl: true, ..none }).as_deref(), Some("\u{1b}[<80;1;1M"));
        assert_eq!(mouse(M::PressRelease, E::Default, Act::Press, 0, (0, 0), none).as_deref(), Some("\u{1b}[M !!"));
        assert_eq!(mouse(M::PressRelease, E::Default, Act::Press, 0, (0, 400), none), None);
    }

    #[test]
    fn lines_are_read_from_what_has_scrolled_away_and_the_view_stays() {
        let mut p = shell(3, 10, "one\r\ntwo\r\nthree\r\nfour\r\nfive");
        p.screen_mut().set_scrollback(1);
        let lines = read(p.screen_mut(), 0, 99);
        let words: Vec<String> = lines.iter().map(|l| l.text.iter().map(|c| c.0).collect::<String>().trim_end().to_string()).collect();
        assert_eq!(words, ["one", "two", "three", "four", "five"]);
        assert_eq!(p.screen().scrollback(), 1);
        assert_eq!(read(p.screen_mut(), 1, 2).iter().map(|l| l.at).collect::<Vec<_>>(), [1, 2]);
    }

    #[test]
    fn a_line_that_wrapped_is_picked_as_one() {
        let mut p = shell(4, 5, "abcdefg\r\nhi  \r\nend");
        let lines = read(p.screen_mut(), 0, 9);
        assert_eq!(picked(&lines, Span { from: at(0, 1), to: at(3, 1) }, 5), "bcdefg\nhi\nen");
        assert_eq!(picked(&lines, Span { from: at(0, 4), to: at(1, 0) }, 5), "ef");
    }

    #[test]
    fn words_are_found_in_any_case_and_over_a_wrap() {
        let mut p = shell(5, 6, "Error: an error\r\nok");
        let lines = read(p.screen_mut(), 0, 9);
        let found = search(&lines, "ERROR");
        assert_eq!(found, [Span { from: at(0, 0), to: at(0, 4) }, Span { from: at(1, 4), to: at(2, 2) }]);
        assert!(search(&lines, "").is_empty());
    }

    #[test]
    fn an_address_is_found_without_the_sentence_around_it() {
        let mut p = shell(4, 60, "see (http://localhost:5173/a_(b)?q=1), or https://x.dev.");
        let lines = read(p.screen_mut(), 0, 3);
        assert_eq!(link(&lines, at(0, 10)).unwrap().0, "http://localhost:5173/a_(b)?q=1");
        assert_eq!(link(&lines, at(0, 50)).unwrap().0, "https://x.dev");
        assert!(link(&lines, at(0, 1)).is_none());
    }

    #[test]
    fn an_address_that_wraps_is_whole() {
        let mut p = shell(4, 12, "https://example.dev/path x");
        let lines = read(p.screen_mut(), 0, 3);
        let (url, span) = link(&lines, at(1, 3)).unwrap();
        assert_eq!(url, "https://example.dev/path");
        assert_eq!((span.from, span.to), (at(0, 0), at(1, 11)));
    }

    #[test]
    fn a_double_press_takes_the_word() {
        let mut p = shell(2, 30, "cargo run --bin web-app");
        let lines = read(p.screen_mut(), 0, 1);
        assert_eq!(picked(&lines, word(&lines, at(0, 18)).unwrap(), 30), "web-app");
        assert!(word(&lines, at(0, 5)).is_none());
    }
}
