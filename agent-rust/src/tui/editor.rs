//! The box words are written in.

use super::text::width;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use unicode_width::UnicodeWidthChar;

#[derive(Default)]
pub struct Editor {
    text: String,
    /// A byte offset, always on a character's edge.
    at: usize,
    killed: String,
    history: Vec<String>,
    /// Where in the history, and what was being written before going there.
    recall: Option<(usize, String)>,
}

impl Editor {
    pub fn text(&self) -> &str {
        &self.text
    }
    pub fn is_empty(&self) -> bool {
        self.text.is_empty()
    }
    pub fn set(&mut self, text: impl Into<String>) {
        self.text = text.into();
        self.at = self.text.len();
        self.recall = None;
    }
    /// Take what was written, and remember it.
    pub fn take(&mut self) -> String {
        let text = std::mem::take(&mut self.text);
        self.at = 0;
        self.recall = None;
        self.remember(&text);
        text
    }
    pub fn remember(&mut self, text: &str) {
        if !text.trim().is_empty() && self.history.last().is_none_or(|last| last != text) {
            self.history.push(text.into());
        }
    }
    pub fn insert(&mut self, text: &str) {
        self.text.insert_str(self.at, text);
        self.at += text.len();
        self.recall = None;
    }

    /// The word the cursor is at the end of, and where it starts.
    pub fn word(&self) -> (usize, &str) {
        let before = &self.text[..self.at];
        let from = before.rfind(char::is_whitespace).map_or(0, |at| at + before[at..].chars().next().map_or(1, char::len_utf8));
        (from, &before[from..])
    }
    /// Put something in the place of what stands from `from` to the cursor.
    pub fn replace(&mut self, from: usize, with: &str) {
        self.text.replace_range(from..self.at, with);
        self.at = from + with.len();
    }

    fn line_start(&self) -> usize {
        self.text[..self.at].rfind('\n').map_or(0, |at| at + 1)
    }
    fn line_end(&self) -> usize {
        self.text[self.at..].find('\n').map_or(self.text.len(), |at| self.at + at)
    }
    fn back(&self) -> usize {
        self.text[..self.at].char_indices().next_back().map_or(0, |(at, _)| at)
    }
    fn forth(&self) -> usize {
        self.text[self.at..].chars().next().map_or(self.at, |c| self.at + c.len_utf8())
    }
    fn word_back(&self) -> usize {
        let before = self.text[..self.at].trim_end();
        before.rfind(|c: char| !c.is_alphanumeric() && c != '_').map_or(0, |at| {
            // On a run of punctuation, that is the word.
            if at + 1 >= before.len() { at } else { at + before[at..].chars().next().map_or(1, char::len_utf8) }
        })
    }
    fn word_forth(&self) -> usize {
        let rest = &self.text[self.at..];
        let gap = rest.find(|c: char| c.is_alphanumeric() || c == '_').unwrap_or(rest.len());
        rest[gap..].find(|c: char| !c.is_alphanumeric() && c != '_').map_or(self.text.len(), |at| self.at + gap + at)
    }
    fn kill(&mut self, from: usize, to: usize) {
        if from < to {
            self.killed = self.text[from..to].into();
            self.text.replace_range(from..to, "");
            self.at = from;
        }
    }

    /// A key that edits. False for one that means nothing here.
    pub fn key(&mut self, key: KeyEvent) -> bool {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);
        match key.code {
            KeyCode::Char('a') if ctrl => self.at = self.line_start(),
            KeyCode::Char('e') if ctrl => self.at = self.line_end(),
            KeyCode::Char('b') if ctrl => self.at = self.back(),
            KeyCode::Char('f') if ctrl => self.at = self.forth(),
            KeyCode::Char('b') if alt => self.at = self.word_back(),
            KeyCode::Char('f') if alt => self.at = self.word_forth(),
            KeyCode::Char('u') if ctrl => self.kill(self.line_start(), self.at),
            KeyCode::Char('k') if ctrl => {
                // At the end of a line, the line's own end.
                let end = self.line_end();
                self.kill(self.at, if end == self.at { self.forth() } else { end });
            }
            KeyCode::Char('w') if ctrl => self.kill(self.word_back(), self.at),
            KeyCode::Char('d') if alt => self.kill(self.at, self.word_forth()),
            KeyCode::Char('y') if ctrl => {
                let text = self.killed.clone();
                self.insert(&text);
            }
            KeyCode::Char('j') if ctrl => self.insert("\n"),
            KeyCode::Char(c) if !ctrl && !alt => self.insert(c.encode_utf8(&mut [0; 4])),
            KeyCode::Backspace if ctrl || alt => self.kill(self.word_back(), self.at),
            KeyCode::Backspace => {
                let from = self.back();
                self.text.replace_range(from..self.at, "");
                self.at = from;
            }
            KeyCode::Delete => {
                let to = self.forth();
                self.text.replace_range(self.at..to, "");
            }
            KeyCode::Left if ctrl || alt => self.at = self.word_back(),
            KeyCode::Right if ctrl || alt => self.at = self.word_forth(),
            KeyCode::Left => self.at = self.back(),
            KeyCode::Right => self.at = self.forth(),
            KeyCode::Home => self.at = self.line_start(),
            KeyCode::End => self.at = self.line_end(),
            KeyCode::Up => self.up(),
            KeyCode::Down => self.down(),
            _ => return false,
        }
        true
    }

    /// Up a line, and from the first one back through what was sent before.
    fn up(&mut self) {
        let start = self.line_start();
        if start > 0 {
            let column = self.text[start..self.at].chars().count();
            self.at = start - 1;
            self.go_to_column(column);
            return;
        }
        let from = self.recall.as_ref().map_or(self.history.len(), |(at, _)| *at);
        if let Some(older) = from.checked_sub(1) {
            let draft = self.recall.take().map_or_else(|| self.text.clone(), |(_, draft)| draft);
            self.set(self.history[older].clone());
            self.recall = Some((older, draft));
        }
    }

    fn down(&mut self) {
        let end = self.line_end();
        if end < self.text.len() {
            let column = self.text[self.line_start()..self.at].chars().count();
            self.at = end + 1;
            self.go_to_column(column);
            return;
        }
        let Some((at, draft)) = self.recall.take() else { return };
        match self.history.get(at + 1).cloned() {
            Some(newer) => {
                self.set(newer);
                self.recall = Some((at + 1, draft));
            }
            None => self.set(draft),
        }
    }

    fn go_to_column(&mut self, column: usize) {
        let start = self.line_start();
        let line = &self.text[start..self.line_end()];
        self.at = start + line.char_indices().nth(column).map_or(line.len(), |(at, _)| at);
    }

    /// The text as rows of a width, and the cursor's row and column in them.
    pub fn rows(&self, room: usize) -> (Vec<String>, (usize, usize)) {
        let room = room.max(2);
        let mut rows = vec![String::new()];
        let mut used = 0;
        let mut cursor = (0, 0);
        for (at, c) in self.text.char_indices().chain([(self.text.len(), '\0')]) {
            let wide = if c == '\t' { 4 } else { c.width().unwrap_or(0) };
            // One column is kept for a cursor standing past the last letter.
            if c != '\n' && c != '\0' && used + wide > room - 1 {
                rows.push(String::new());
                used = 0;
            }
            if at == self.at {
                cursor = (rows.len() - 1, used);
            }
            match c {
                '\0' => {}
                '\n' => {
                    rows.push(String::new());
                    used = 0;
                }
                c => {
                    let row = rows.last_mut().expect("a row");
                    if c == '\t' { row.push_str("    ") } else { row.push(c) }
                    used += wide;
                }
            }
        }
        debug_assert!(rows.iter().all(|row| width(row) < room.max(5)));
        (rows, cursor)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn press(editor: &mut Editor, code: KeyCode, modifiers: KeyModifiers) {
        editor.key(KeyEvent::new(code, modifiers));
    }
    fn ctrl(editor: &mut Editor, c: char) {
        press(editor, KeyCode::Char(c), KeyModifiers::CONTROL);
    }

    #[test]
    fn words_and_lines_are_cut_and_put_back() {
        let mut e = Editor::default();
        e.insert("git commit --amend");
        ctrl(&mut e, 'w');
        assert_eq!(e.text(), "git commit --");
        ctrl(&mut e, 'w');
        ctrl(&mut e, 'w');
        ctrl(&mut e, 'w');
        assert_eq!(e.text(), "git ");
        ctrl(&mut e, 'a');
        ctrl(&mut e, 'k');
        ctrl(&mut e, 'y');
        ctrl(&mut e, 'y');
        assert_eq!(e.text(), "git git ");
        e.set("é");
        press(&mut e, KeyCode::Backspace, KeyModifiers::NONE);
        assert!(e.is_empty());
    }

    #[test]
    fn up_goes_through_the_lines_and_then_the_history() {
        let mut e = Editor::default();
        e.insert("first");
        e.take();
        e.insert("second");
        e.take();
        e.insert("a\nbc");
        press(&mut e, KeyCode::Up, KeyModifiers::NONE);
        assert_eq!(e.text(), "a\nbc");
        press(&mut e, KeyCode::Up, KeyModifiers::NONE);
        assert_eq!(e.text(), "second");
        press(&mut e, KeyCode::Up, KeyModifiers::NONE);
        press(&mut e, KeyCode::Up, KeyModifiers::NONE);
        assert_eq!(e.text(), "first");
        press(&mut e, KeyCode::Down, KeyModifiers::NONE);
        press(&mut e, KeyCode::Down, KeyModifiers::NONE);
        assert_eq!(e.text(), "a\nbc");
    }

    #[test]
    fn the_cursor_is_where_the_next_letter_goes() {
        let mut e = Editor::default();
        e.insert("abcd");
        assert_eq!(e.rows(5), (vec!["abcd".into()], (0, 4)));
        e.insert("e\n");
        assert_eq!(e.rows(5), (vec!["abcd".into(), "e".into(), String::new()], (2, 0)));
        e.set("日本");
        assert_eq!(e.rows(4), (vec!["日".into(), "本".into()], (1, 2)));
        e.set("see @src/ma");
        assert_eq!(e.word(), (4, "@src/ma"));
        e.replace(4, "@src/main.rs ");
        assert_eq!(e.text(), "see @src/main.rs ");
    }
}
