//! The builder's colours. Its surfaces are the app's own; only the kinds of step and the code have
//! hues of their own, because a palette of greys would make every kind look alike.

use super::structure::Paint;
use crate::theme::{self, Colors, mix, oklch};
use gpui_kit::Hsla;

#[derive(Clone, Copy)]
pub struct Ink {
    pub c: Colors,
    pub canvas: Hsla,
    pub grid: Hsla,
    pub line_strong: Hsla,
    /// Between the words that matter and the quiet ones.
    pub soft: Hsla,
    pub edge: Hsla,
    pub accent_soft: Hsla,
    pub field: Hsla,
    pub field_line: Hsla,
}

impl Ink {
    pub fn new(c: &Colors) -> Self {
        let ink = c.foreground;
        let (strong, edge, grid) = if c.dark { (0.28, 0.42, 0.12) } else { (0.22, 0.35, 0.16) };
        Self {
            c: *c,
            canvas: if c.dark { c.background } else { mix(c.muted, 55., c.background) },
            grid: ink.opacity(grid),
            line_strong: ink.opacity(strong),
            soft: mix(c.muted_fg, 70., ink),
            edge: ink.opacity(edge),
            accent_soft: c.tint.opacity(if c.dark { 0.3 } else { 0.22 }),
            field: if c.dark { mix(ink, 6., c.card) } else { c.card },
            field_line: if c.dark { c.input } else { c.border },
        }
    }

    /// The colour of a kind of step, or of what is not one: "trigger", "interrupt", "handler".
    pub fn cat(&self, kind: &str) -> Hsla {
        let (l, c, h) = match (kind, self.c.dark) {
            ("data", false) => (0.6, 0.1, 195.),
            ("time", false) => (0.7, 0.14, 75.),
            ("ai", false) => (0.6, 0.16, 300.),
            ("integration", false) => (0.6, 0.13, 150.),
            ("people", false) => (0.62, 0.16, 355.),
            ("trigger", false) => (0.66, 0.17, 40.),
            ("interrupt", false) => (0.62, 0.15, 15.),
            ("handler", false) => (0.6, 0.13, 250.),
            (_, false) => (0.6, 0.12, 255.),
            ("data", true) => (0.74, 0.1, 195.),
            ("time", true) => (0.8, 0.13, 80.),
            ("ai", true) => (0.74, 0.13, 300.),
            ("integration", true) => (0.74, 0.12, 150.),
            ("people", true) => (0.74, 0.13, 355.),
            ("trigger", true) => (0.76, 0.14, 45.),
            ("interrupt", true) => (0.74, 0.13, 15.),
            ("handler", true) => (0.74, 0.11, 250.),
            (_, true) => (0.72, 0.11, 255.),
        };
        oklch(l, c, h)
    }

    pub fn paint(&self, p: &Paint) -> Hsla {
        match p {
            Paint::Kind(kind) => self.cat(kind),
            Paint::Css(css) => theme::css(css).unwrap_or(self.c.muted_fg),
        }
    }

    /// What a word of code is drawn in.
    pub fn code(&self, what: Code) -> Hsla {
        let (l, c, h) = match (what, self.c.dark) {
            (Code::Key, false) => (0.5, 0.12, 250.),
            (Code::Text, false) => (0.5, 0.12, 150.),
            (Code::Number, false) => (0.55, 0.14, 45.),
            (Code::Word, false) => (0.52, 0.15, 300.),
            (Code::Call, false) => (0.5, 0.13, 220.),
            (Code::Key, true) => (0.78, 0.1, 250.),
            (Code::Text, true) => (0.8, 0.12, 150.),
            (Code::Number, true) => (0.8, 0.13, 55.),
            (Code::Word, true) => (0.78, 0.12, 300.),
            (Code::Call, true) => (0.78, 0.1, 220.),
            (Code::Template, _) => return self.c.tint,
            (Code::Quiet, _) => return self.c.muted_fg,
        };
        oklch(l, c, h)
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Code {
    Key,
    Text,
    Number,
    /// A keyword.
    Word,
    /// The name of what is called.
    Call,
    /// `{{ ... }}` in plain text.
    Template,
    Quiet,
}
