//! One frame: the conversation, what is going on, the box to write in.

use super::menu::window;
use super::screen::Screen;
use super::text::{fit, width};
use super::theme::{self, accent, bold, faint, fg, muted, spinner};
use super::transcript::{short, tokens};
use crate::VERSION;
use crate::util::Json;
use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;

/// Rows the box to write in grows to before it scrolls.
const COMPOSER: usize = 10;
const PLAN: usize = 6;
/// Text stops being easy to read long before a wide terminal ends.
const WIDEST: usize = 120;

/// What the loop has to know of the last frame.
#[derive(Default)]
pub struct Seen {
    lines: usize,
    pub page: usize,
}

pub fn draw(frame: &mut Frame, screen: &mut Screen, seen: &mut Seen, tick: usize) {
    let area = frame.area();
    let (room, high) = (area.width as usize, area.height as usize);
    if room < 20 || high < 6 {
        frame.render_widget(Paragraph::new("Too small"), area);
        return;
    }
    let below = below(screen, room, tick);
    let (composer, cursor) = composer(screen, room);
    let foot = footer(screen, room);
    // The conversation keeps a few lines, whatever else there is to show.
    let kept = high.saturating_sub(composer.len() + 1 + 3);
    let below: Vec<Line> = if below.len() > kept { below[below.len() - kept..].to_vec() } else { below };
    let page = high - composer.len() - 1 - below.len();

    let margin = 1;
    let text_room = (room - 2 * margin).min(WIDEST);
    let mut lines = screen.transcript.layout(text_room, screen.open, tick);
    if lines == 0 {
        let greeting = greeting(screen, text_room);
        lines = greeting.len();
        frame.render_widget(Paragraph::new(greeting), Rect::new(margin as u16, 1, text_room as u16, page.saturating_sub(1).min(lines) as u16));
    } else {
        // Read further up, the page stays where it is as more arrives under it.
        if screen.scroll > 0 && lines > seen.lines {
            screen.scroll += lines - seen.lines;
        }
        screen.scroll = screen.scroll.min(lines.saturating_sub(page));
        let from = lines.saturating_sub(page + screen.scroll);
        let shown = screen.transcript.lines(from, page);
        frame.render_widget(Paragraph::new(shown), Rect::new(margin as u16, 0, text_room as u16, page as u16));
        if screen.scroll > 0 {
            let text = format!(" ↓ {} more ", screen.scroll);
            let wide = width(&text).min(room) as u16;
            let at = Rect::new(area.width - wide, page as u16 - 1, wide, 1);
            frame.render_widget(Paragraph::new(Line::styled(text, accent().add_modifier(ratatui::style::Modifier::REVERSED))), at);
        }
    }
    (seen.lines, seen.page) = (lines, page.saturating_sub(2).max(1));

    let mut top = page as u16;
    for (block, cursor) in [(below, None), (composer, cursor), (vec![foot], None)] {
        let tall = block.len() as u16;
        frame.render_widget(Paragraph::new(block), Rect::new(0, top, area.width, tall));
        if let Some((row, column)) = cursor {
            frame.set_cursor_position((column as u16, top + row as u16));
        }
        top += tall;
    }
}

fn greeting(screen: &Screen, room: usize) -> Vec<Line<'static>> {
    let home = std::env::var("HOME").unwrap_or_default();
    let cwd = screen.cwd().strip_prefix(&home).filter(|_| !home.is_empty()).map_or(screen.cwd().into(), |rest| format!("~{rest}"));
    let row = |name: &str, text: String| {
        Line::from(vec![Span::styled(format!("{name:<11}"), faint()), Span::raw(fit(&text, room.saturating_sub(11)))])
    };
    let model = screen.option("model").map(|(_, name)| name.to_string()).unwrap_or_default();
    vec![
        Line::from(vec![Span::styled("◆ daedalus ", accent().patch(bold())), Span::styled(VERSION, muted())]),
        Line::default(),
        row("directory", cwd),
        row("model", if model.is_empty() { screen.provider().into() } else { format!("{model} · {}", screen.provider()) }),
        Line::default(),
        Line::styled("/ for commands · @ to name a file · /help for the keys", muted()),
    ]
}

/// Everything between the conversation and the composer: what is being asked,
/// what is going on, the plan, what is queued.
fn below(screen: &mut Screen, room: usize, tick: usize) -> Vec<Line<'static>> {
    let mut out = vec![Line::default()];
    if let Some(line) = status(screen, room, tick) {
        out.push(line);
    }
    let left = screen.plan.iter().any(|(_, status)| status != "completed");
    if left && screen.asks.is_empty() && screen.forms.is_empty() && screen.picker.is_none() {
        out.extend(plan(&screen.plan, room));
    }
    for text in &screen.queue {
        out.push(Line::styled(format!("  ↳ {}", fit(&text.replace('\n', " "), room.saturating_sub(5))), muted()));
    }
    if let Some(ask) = screen.asks.front() {
        out.push(rule(room, theme::WARN));
        out.extend(ask.draw(room, screen.asks.len() - 1));
    } else if let Some(form) = screen.forms.front() {
        out.push(rule(room, theme::ACCENT));
        out.extend(form.draw(room));
    } else if let Some(picker) = &screen.picker {
        out.push(rule(room, theme::ACCENT));
        out.extend(picker.draw(room));
    } else if let Some(found) = screen.suggestions() {
        let names = found.choices.iter().map(|c| width(&c.label)).max().unwrap_or(0).min(room / 2);
        let at = screen.suggested.min(found.choices.len() - 1);
        for i in window(at, found.choices.len()) {
            let (on, choice) = (i == at, &found.choices[i]);
            let style = if on { accent() } else { muted() };
            let label = fit(&choice.label, if choice.detail.is_empty() { room - 4 } else { names });
            let pad = " ".repeat(names.saturating_sub(width(&label)));
            let detail = fit(&choice.detail, room.saturating_sub(names + 6));
            out.push(Line::from(vec![
                Span::styled(if on { "❯ " } else { "  " }, accent()),
                Span::styled(format!("{label}{pad}"), style),
                Span::styled(format!("  {detail}"), faint()),
            ]));
        }
    }
    out
}

fn status(screen: &Screen, room: usize, tick: usize) -> Option<Line<'static>> {
    let line = |mark: Span<'static>, text: String, style, hint: String| {
        let text = fit(&text, room.saturating_sub(width(&hint) + 5));
        Some(Line::from(vec![mark, Span::styled(text, style), Span::styled(format!("  {hint}"), faint())]))
    };
    let turning = || Span::styled(format!("{} ", spinner(tick)), accent());
    if screen.session.is_none() {
        return line(turning(), "Opening the session".into(), muted(), String::new());
    }
    if let Some(held) = &screen.held {
        let mark = Span::styled("‖ ", fg(theme::WARN));
        return if held.failed {
            line(mark, held.message.clone(), fg(theme::BAD), "enter: try again · /model: with another · esc: stop".into())
        } else {
            line(mark, "Paused".into(), fg(theme::WARN), "enter: go on · esc: stop".into())
        };
    }
    if let Some(retry) = &screen.retry {
        let left = retry.until.saturating_duration_since(std::time::Instant::now());
        let hint = format!("again in {} ({} of {}) · enter: now", short(left), retry.attempt, retry.of);
        return line(turning(), retry.message.clone(), fg(theme::WARN), hint);
    }
    let started = screen.started?;
    let what = if screen.stopping { "Stopping" } else if !screen.asks.is_empty() || !screen.forms.is_empty() { "Waiting for you" } else { "Working" };
    let hint = if screen.stopping { short(started.elapsed()) } else { format!("{} · esc: stop", short(started.elapsed())) };
    line(turning(), what.into(), muted(), hint)
}

/// The plan around where it has got to.
fn plan(plan: &[(String, String)], room: usize) -> Vec<Line<'static>> {
    let done = plan.iter().filter(|(_, status)| status == "completed").count();
    let at = plan.iter().position(|(_, status)| status != "completed").unwrap_or(0);
    let from = at.saturating_sub(1).min(plan.len().saturating_sub(PLAN));
    let mut out: Vec<Line> = plan[from..(from + PLAN).min(plan.len())]
        .iter()
        .map(|(text, status)| {
            let (mark, style) = match status.as_str() {
                "completed" => (Span::styled("  ✓ ", fg(theme::GOOD)), faint()),
                "in_progress" => (Span::styled("  ▸ ", accent()), bold()),
                _ => (Span::styled("  · ", faint()), muted()),
            };
            Line::from(vec![mark, Span::styled(fit(&text.replace('\n', " "), room.saturating_sub(5)), style)])
        })
        .collect();
    if plan.len() > PLAN {
        out.push(Line::styled(format!("    {done} of {} done", plan.len()), faint()));
    }
    out
}

fn rule(room: usize, color: ratatui::style::Color) -> Line<'static> {
    Line::styled("─".repeat(room), fg(color))
}

type Cursor = Option<(usize, usize)>;

fn composer(screen: &Screen, room: usize) -> (Vec<Line<'static>>, Cursor) {
    let (id, name) = screen.mode();
    let color = theme::mode(id);
    let title = screen.title.as_deref().map(|t| format!(" {} ", fit(t, room / 2))).unwrap_or_default();
    let name = format!(" {} ", fit(name, room / 3));
    let dashes = room.saturating_sub(width(&name) + width(&title) + 4);
    let mut out = vec![Line::from(vec![
        Span::styled("──", fg(color)),
        Span::styled(name, if color == theme::FAINT { muted() } else { fg(color) }),
        Span::styled("─".repeat(dashes), fg(color)),
        Span::styled(title, muted()),
        Span::styled("──", fg(color)),
    ])];
    let taken = !screen.asks.is_empty() || !screen.forms.is_empty() || screen.picker.is_some();
    let (rows, (row, column)) = screen.editor.rows(room - 2);
    if screen.editor.is_empty() {
        let hint = match () {
            () if taken => "",
            () if screen.busy() => "Add something, or tab to queue it",
            () => "What should be done?",
        };
        out.push(Line::from(vec![Span::styled("› ", accent()), Span::styled(fit(hint, room - 3), faint())]));
        return (out, (!taken).then_some((1, 2)));
    }
    let from = (row + 1).saturating_sub(COMPOSER);
    for (i, text) in rows.into_iter().enumerate().skip(from).take(COMPOSER) {
        out.push(Line::from(vec![Span::styled(if i == 0 { "› " } else { "  " }, accent()), Span::raw(text)]));
    }
    (out, (!taken).then_some((1 + row - from, 2 + column)))
}

fn footer(screen: &Screen, room: usize) -> Line<'static> {
    let mut left: Vec<Span> = Vec::new();
    if let Some((text, _)) = &screen.toast {
        left.push(Span::styled(text.clone(), accent()));
    } else {
        let model = screen.option("model").map(|(_, name)| name.to_string()).unwrap_or_default();
        left.push(Span::styled(model, muted()));
        if let Some((_, effort)) = screen.option("effort").filter(|(value, _)| *value != "default") {
            left.push(Span::styled(format!(" · {}", effort.to_lowercase()), faint()));
        }
        if let Some(goal) = &screen.goal {
            let status = goal.text("status").unwrap_or_default();
            let color = match status {
                "active" => theme::ACCENT,
                "complete" => theme::GOOD,
                _ => theme::WARN,
            };
            let objective = fit(&goal.text("objective").unwrap_or_default().replace('\n', " "), room / 3);
            left.push(Span::styled(format!(" · goal {status}: {objective}"), fg(color)));
        }
    }
    let mut right: Vec<Span> = Vec::new();
    if !screen.jobs.is_empty() {
        let s = if screen.jobs.len() == 1 { "" } else { "s" };
        right.push(Span::styled(format!("{} job{s} · ", screen.jobs.len()), fg(theme::INFO)));
    }
    if let Some((used, size)) = screen.used.filter(|(_, size)| *size > 0) {
        let share = used * 100 / size;
        let style = if share >= 80 { fg(theme::WARN) } else { faint() };
        right.push(Span::styled(format!("{} of {} ({share}%)", tokens(used), tokens(size)), style));
    }
    let wide = |spans: &[Span]| spans.iter().map(|s| width(&s.content)).sum::<usize>();
    let gap = room.saturating_sub(wide(&left) + wide(&right) + 4);
    let mut line = vec![Span::raw("  ")];
    line.extend(left);
    if gap > 0 {
        line.push(Span::raw(" ".repeat(gap)));
        line.extend(right);
    }
    Line::from(line)
}
