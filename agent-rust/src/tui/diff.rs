//! An edit as the lines it changed.

use super::text::{clean, fit};
use super::theme::{self, faint, muted};
use crate::util::Json;
use ratatui::text::{Line, Span};
use serde_json::Value;
use similar::{ChangeTag, TextDiff};

pub struct Diff {
    pub added: usize,
    pub removed: usize,
    rows: Vec<Row>,
}

enum Row {
    Line { tag: ChangeTag, number: usize, text: String },
    Skipped,
}

const CONTEXT: usize = 2;

impl Diff {
    /// A `diff` content block. Read once: an edit is not diffed again for
    /// every frame it is on the screen.
    pub fn read(block: &Value) -> Self {
        let side = |key: &str| clean(block.text(key).unwrap_or_default());
        let (old, new) = (side("oldText"), side("newText"));
        let diff = TextDiff::from_lines(&old, &new);
        let mut out = Self { added: 0, removed: 0, rows: Vec::new() };
        for (i, group) in diff.grouped_ops(CONTEXT).iter().enumerate() {
            if i > 0 {
                out.rows.push(Row::Skipped);
            }
            for change in group.iter().flat_map(|op| diff.iter_changes(op)) {
                match change.tag() {
                    ChangeTag::Insert => out.added += 1,
                    ChangeTag::Delete => out.removed += 1,
                    ChangeTag::Equal => {}
                }
                let number = change.new_index().or(change.old_index()).unwrap_or(0) + 1;
                out.rows.push(Row::Line { tag: change.tag(), number, text: change.value().trim_end_matches('\n').into() });
            }
        }
        out
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    pub fn draw(&self, room: usize, most: usize) -> Vec<Line<'static>> {
        self.rows
            .iter()
            .take(most)
            .map(|row| match row {
                Row::Skipped => Line::styled("     ⋯", faint()),
                Row::Line { tag, number, text } => {
                    let (sign, style) = match tag {
                        ChangeTag::Insert => ("+", theme::fg(theme::GOOD)),
                        ChangeTag::Delete => ("-", theme::fg(theme::BAD)),
                        ChangeTag::Equal => (" ", muted()),
                    };
                    let text = fit(text, room.saturating_sub(7));
                    Line::from(vec![Span::styled(format!("{number:>4} "), faint()), Span::styled(format!("{sign} {text}"), style)])
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tui::text::shown;
    use serde_json::json;

    #[test]
    fn only_what_changed_and_the_lines_beside_it() {
        let old: String = (1..=20).map(|n| format!("{n}\n")).collect();
        let new = old.replace("\n3\n", "\nthree\n").replace("\n18\n", "\n18\nmore\n");
        let diff = Diff::read(&json!({ "type": "diff", "path": "a", "oldText": old, "newText": new }));
        assert_eq!((diff.added, diff.removed), (2, 1));
        let lines = shown(&diff.draw(40, 100));
        assert_eq!(lines[..4], ["   1   1", "   2   2", "   3 - 3", "   3 + three"]);
        assert!(lines.contains(&"     ⋯".to_string()) && lines.contains(&"  19 + more".to_string()));
        let fresh = Diff::read(&json!({ "newText": "a\nb\n" }));
        assert_eq!((fresh.added, fresh.len()), (2, 2));
    }
}
