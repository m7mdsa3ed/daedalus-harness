//! Markdown as lines on a screen.

use super::text::{clean, width, wrap};
use super::theme::{self, accent, bold, faint, muted};
use pulldown_cmark::{Alignment, CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};

type Cell = Vec<Span<'static>>;

/// What stands before a block's lines: a bullet once and then its width, a
/// quote's bar on every one.
struct Lead {
    first: Option<Span<'static>>,
    rest: Span<'static>,
}

struct Page {
    room: usize,
    out: Vec<Line<'static>>,
    inline: Vec<Span<'static>>,
    styles: Vec<Style>,
    leads: Vec<Lead>,
    /// Each open list's next number, or `None` for a bulleted one.
    lists: Vec<Option<u64>>,
    /// A block ended, so whatever comes next stands off from it.
    gap: bool,
    code: Option<String>,
    link: Option<(String, usize)>,
    table: Vec<Vec<Cell>>,
    columns: Vec<Alignment>,
}

pub fn render(text: &str, room: usize) -> Vec<Line<'static>> {
    let mut page = Page {
        room,
        out: Vec::new(),
        inline: Vec::new(),
        styles: vec![Style::new()],
        leads: Vec::new(),
        lists: Vec::new(),
        gap: false,
        code: None,
        link: None,
        table: Vec::new(),
        columns: Vec::new(),
    };
    let options = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    for event in Parser::new_ext(&clean(text), options) {
        page.take(event);
    }
    page.flush();
    page.out
}

impl Page {
    fn style(&self) -> Style {
        self.styles.last().copied().unwrap_or_default()
    }

    fn push(&mut self, change: impl Fn(Style) -> Style) {
        self.styles.push(change(self.style()));
    }

    fn leads(&mut self) -> (Vec<Span<'static>>, Vec<Span<'static>>) {
        let first = self.leads.iter_mut().map(|l| l.first.take().unwrap_or_else(|| l.rest.clone())).collect();
        (first, self.leads.iter().map(|l| l.rest.clone()).collect())
    }

    /// Stand off from the block before, unless this one opens a list item.
    fn open(&mut self) {
        self.flush();
        if std::mem::take(&mut self.gap) && !self.out.is_empty() {
            let rest: Vec<_> = self.leads.iter().filter(|l| l.first.is_none()).map(|l| l.rest.clone()).collect();
            self.out.push(Line::from(rest));
        }
    }

    fn flush(&mut self) {
        if self.inline.is_empty() {
            return;
        }
        let spans = std::mem::take(&mut self.inline);
        let (first, rest) = self.leads();
        // A hard break is a line of its own under the same lead.
        for (i, line) in spans.split(|s| s.content == "\n").enumerate() {
            self.out.extend(wrap(line, self.room, if i == 0 { &first } else { &rest }, &rest));
        }
    }

    fn take(&mut self, event: Event) {
        match event {
            Event::Start(tag) => self.start(tag),
            Event::End(tag) => self.end(tag),
            Event::Text(text) => match &mut self.code {
                Some(code) => code.push_str(&text),
                None => {
                    let style = self.style();
                    self.inline.push(Span::styled(text.into_string(), style));
                }
            },
            Event::Code(text) => {
                let style = self.style().fg(theme::CODE);
                self.inline.push(Span::styled(text.into_string(), style));
            }
            Event::SoftBreak => self.inline.push(Span::styled(" ", self.style())),
            Event::HardBreak => self.inline.push(Span::raw("\n")),
            Event::Rule => {
                self.open();
                self.out.push(Line::styled("─".repeat(self.room.min(40)), faint()));
                self.gap = true;
            }
            Event::TaskListMarker(done) => {
                let (mark, style) = if done { ("[x] ", theme::fg(theme::GOOD)) } else { ("[ ] ", muted()) };
                self.inline.push(Span::styled(mark, style));
            }
            Event::Html(text) | Event::InlineHtml(text) => {
                self.inline.push(Span::styled(text.trim_end_matches('\n').to_string(), muted()));
            }
            Event::FootnoteReference(_) | Event::InlineMath(_) | Event::DisplayMath(_) => {}
        }
    }

    fn start(&mut self, tag: Tag) {
        match tag {
            Tag::Paragraph | Tag::HtmlBlock => self.open(),
            Tag::Heading { level, .. } => {
                self.open();
                let style = if level <= HeadingLevel::H2 { accent().add_modifier(Modifier::BOLD) } else { bold() };
                self.styles.push(style);
            }
            Tag::BlockQuote(_) => {
                self.open();
                self.leads.push(Lead { first: None, rest: Span::styled("│ ", faint()) });
                self.push(|s| s.fg(theme::MUTED));
            }
            Tag::CodeBlock(kind) => {
                self.open();
                if let CodeBlockKind::Fenced(language) = &kind
                    && let Some(language) = language.split([' ', ',']).next().filter(|l| !l.is_empty())
                {
                    let (mut lead, _) = self.leads();
                    lead.push(Span::styled(format!("┌ {language}"), faint()));
                    self.out.push(Line::from(lead));
                }
                self.code = Some(String::new());
            }
            Tag::List(from) => {
                if self.lists.is_empty() { self.open() } else { self.flush() }
                self.lists.push(from);
            }
            Tag::Item => {
                self.open();
                let mark = match self.lists.last_mut() {
                    Some(Some(n)) => {
                        *n += 1;
                        format!("{}. ", *n - 1)
                    }
                    _ => "• ".into(),
                };
                let rest = Span::raw(" ".repeat(width(&mark)));
                self.leads.push(Lead { first: Some(Span::styled(mark, accent())), rest });
            }
            Tag::Table(columns) => {
                self.open();
                self.columns = columns;
            }
            Tag::TableHead | Tag::TableRow => self.table.push(Vec::new()),
            Tag::Emphasis => self.push(|s| s.add_modifier(Modifier::ITALIC)),
            Tag::Strong => self.push(|s| s.add_modifier(Modifier::BOLD)),
            Tag::Strikethrough => self.push(|s| s.add_modifier(Modifier::CROSSED_OUT)),
            Tag::Link { dest_url, .. } | Tag::Image { dest_url, .. } => {
                self.link = Some((dest_url.into_string(), self.inline.len()));
                self.push(|s| s.add_modifier(Modifier::UNDERLINED));
            }
            _ => {}
        }
    }

    fn end(&mut self, tag: TagEnd) {
        match tag {
            TagEnd::Paragraph | TagEnd::HtmlBlock => {
                self.flush();
                self.gap = true;
            }
            TagEnd::Heading(_) => {
                self.flush();
                self.styles.pop();
                self.gap = true;
            }
            TagEnd::BlockQuote(_) => {
                self.flush();
                self.leads.pop();
                self.styles.pop();
                self.gap = true;
            }
            TagEnd::CodeBlock => {
                let code = self.code.take().unwrap_or_default();
                let (mut first, mut rest) = self.leads();
                for lead in [&mut first, &mut rest] {
                    lead.push(Span::styled("│ ", faint()));
                }
                for (i, line) in code.trim_end_matches('\n').split('\n').enumerate() {
                    let line = [Span::styled(line, theme::fg(theme::CODE))];
                    self.out.extend(wrap(&line, self.room, if i == 0 { &first } else { &rest }, &rest));
                }
                self.gap = true;
            }
            TagEnd::List(_) => {
                self.lists.pop();
                self.gap = self.lists.is_empty();
            }
            TagEnd::Item => {
                // An item with nothing in it is still a bullet.
                if self.leads.last().is_some_and(|l| l.first.is_some()) && self.inline.is_empty() {
                    self.inline.push(Span::raw(""));
                }
                self.flush();
                self.leads.pop();
            }
            TagEnd::TableCell => {
                let cell = std::mem::take(&mut self.inline);
                if let Some(row) = self.table.last_mut() {
                    row.push(cell);
                }
            }
            TagEnd::Table => {
                self.draw_table();
                self.gap = true;
            }
            TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough => {
                self.styles.pop();
            }
            TagEnd::Link | TagEnd::Image => {
                self.styles.pop();
                // The address too, unless it is what the words already say.
                if let Some((url, from)) = self.link.take() {
                    let said: String = self.inline[from.min(self.inline.len())..].iter().map(|s| s.content.as_ref()).collect();
                    if !url.is_empty() && !url.contains(&said) || said.is_empty() {
                        self.inline.push(Span::styled(format!(" ({url})"), muted()));
                    }
                }
            }
            _ => {}
        }
    }

    fn draw_table(&mut self) {
        let table = std::mem::take(&mut self.table);
        let columns = table.iter().map(Vec::len).max().unwrap_or(0);
        if columns == 0 {
            return;
        }
        let natural = |i: usize| {
            let cells = table.iter().filter_map(|row| row.get(i));
            cells.map(|c| c.iter().map(|s| width(&s.content)).sum()).max().unwrap_or(0).max(1)
        };
        let mut widths: Vec<usize> = (0..columns).map(natural).collect();
        let (first, rest) = self.leads();
        let lead: usize = rest.iter().map(|s| width(&s.content)).sum();
        let room = self.room.saturating_sub(lead + 3 * (columns - 1));
        // The widest gives way first, so a short column is never squeezed.
        while widths.iter().sum::<usize>() > room {
            let Some(widest) = widths.iter_mut().max().filter(|w| **w > 4) else { break };
            *widest -= 1;
        }
        for (r, row) in table.iter().enumerate() {
            let cells: Vec<Vec<Line>> = (0..columns)
                .map(|i| {
                    let mut cell = row.get(i).cloned().unwrap_or_default();
                    if r == 0 {
                        cell.iter_mut().for_each(|s| s.style = s.style.add_modifier(Modifier::BOLD));
                    }
                    wrap(&cell, widths[i], &[], &[])
                })
                .collect();
            for l in 0..cells.iter().map(Vec::len).max().unwrap_or(0) {
                let mut line = if r == 0 && l == 0 { first.clone() } else { rest.clone() };
                for (i, cell) in cells.iter().enumerate() {
                    if i > 0 {
                        line.push(Span::styled(" │ ", faint()));
                    }
                    let spans = cell.get(l).map(|l| l.spans.clone()).unwrap_or_default();
                    let pad = widths[i].saturating_sub(spans.iter().map(|s| width(&s.content)).sum());
                    let before = match self.columns.get(i) {
                        Some(Alignment::Right) => pad,
                        Some(Alignment::Center) => pad / 2,
                        _ => 0,
                    };
                    line.push(Span::raw(" ".repeat(before)));
                    line.extend(spans);
                    line.push(Span::raw(" ".repeat(pad - before)));
                }
                self.out.push(Line::from(line));
            }
            if r == 0 {
                let mut line = rest.clone();
                let rule: Vec<String> = widths.iter().map(|w| "─".repeat(*w)).collect();
                line.push(Span::styled(rule.join("─┼─"), faint()));
                self.out.push(Line::from(line));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tui::text::shown;

    fn page(text: &str, room: usize) -> Vec<String> {
        shown(&render(text, room))
    }

    #[test]
    fn blocks_stand_apart_and_a_tight_list_does_not() {
        assert_eq!(page("# Hi\ntext *here*\n\n- a\n- b\n  - c\n\nend", 40), ["Hi", "", "text here", "", "• a", "• b", "  • c", "", "end"]);
        assert_eq!(page("1. one two three\n2. x", 10), ["1. one two", "   three", "2. x"]);
        assert_eq!(page("- [x] done\n- [ ] not", 40), ["• [x] done", "• [ ] not"]);
    }

    #[test]
    fn code_and_quotes_keep_their_bar_when_wrapped() {
        assert_eq!(page("```rust\nlet a;\n\nb\n```", 40), ["┌ rust", "│ let a;", "│", "│ b"]);
        assert_eq!(page("> one two three", 9), ["│ one two", "│ three"]);
        // Still being written.
        assert_eq!(page("```\nhalf", 40), ["│ half"]);
    }

    #[test]
    fn a_table_gives_way_at_its_widest_column() {
        let text = "| a | b |\n|---|--:|\n| x | 12 |\n| long words here | 3 |";
        assert_eq!(page(text, 40), ["a               │  b", "────────────────┼───", "x               │ 12", "long words here │  3"]);
        assert_eq!(page(text, 15), ["a          │  b", "───────────┼───", "x          │ 12", "long words │  3", "here       │"]);
    }

    #[test]
    fn a_link_says_where_it_goes_once() {
        assert_eq!(page("[docs](https://x.y) <https://z.w>", 60), ["docs (https://x.y) https://z.w"]);
    }
}
