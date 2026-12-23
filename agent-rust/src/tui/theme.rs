//! The few colours there are. ANSI ones wherever a terminal has its own idea of
//! them, so the screen sits in a light theme as well as a dark one.

use ratatui::style::{Color, Modifier, Style};

/// Copper: the reader's own words, and what has the focus.
pub const ACCENT: Color = Color::Indexed(173);
pub const MUTED: Color = Color::Indexed(244);
pub const FAINT: Color = Color::Indexed(240);
pub const CODE: Color = Color::Indexed(73);
pub const GOOD: Color = Color::Green;
pub const BAD: Color = Color::Red;
pub const WARN: Color = Color::Yellow;
pub const INFO: Color = Color::Cyan;

pub fn fg(color: Color) -> Style {
    Style::new().fg(color)
}
pub fn muted() -> Style {
    fg(MUTED)
}
pub fn faint() -> Style {
    fg(FAINT)
}
pub fn accent() -> Style {
    fg(ACCENT)
}
pub fn bold() -> Style {
    Style::new().add_modifier(Modifier::BOLD)
}

/// A mode's colour: how much it lets through without asking.
pub fn mode(id: &str) -> Color {
    match id {
        "plan" => WARN,
        "acceptEdits" => INFO,
        "bypassPermissions" => BAD,
        _ => FAINT,
    }
}

const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

pub fn spinner(tick: usize) -> &'static str {
    SPINNER[tick % SPINNER.len()]
}
