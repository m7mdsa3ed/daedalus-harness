//! The list over the box while a word is being completed: what a /, an @ or a ! could become. What is in it
//! is found by the composer and by "mentions"; here is what an entry is, how it is drawn, and moving in it.

use super::Composer;
use crate::{
    chips, coming, i,
    motion::Ground,
    store::store,
    theme::{MONO, colors, px},
    ui::{self, Glyph, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::ops::Range;

/// A box narrower than this has no room for a name and what is said of it on one line.
const CLOSE: f32 = 520.;

#[derive(Clone, PartialEq)]
pub(super) struct Suggestion {
    /// What it stands under. Those of one section come one after the other.
    pub(super) section: &'static str,
    pub(super) glyph: Glyph,
    pub(super) label: String,
    pub(super) detail: String,
    pub(super) insert: String,
    /// It is a whole kind of thing, to look through next. These come last, and stand at the foot.
    pub(super) kind: Option<&'static chips::Kind>,
}

impl Suggestion {
    pub(super) fn new(section: &'static str, glyph: Glyph, label: impl Into<String>, detail: impl Into<String>, insert: impl Into<String>) -> Self {
        Self { section, glyph, label: label.into(), detail: detail.into(), insert: insert.into(), kind: None }
    }

    pub(super) fn kind(kind: &'static chips::Kind) -> Self {
        Self { kind: Some(kind), ..Self::new("", kind.glyph, kind.label, kind.hint, format!("@{}:", kind.name)) }
    }

    /// Whether it goes on from "own", and has the word in it. What a kind is for is not a name of it.
    pub(super) fn fits(&self, own: &str, word: &str) -> bool {
        let detail = if self.insert.ends_with(':') { "" } else { &self.detail };
        self.insert != own && self.insert.starts_with(own) && [self.label.as_str(), detail, &self.insert].into_iter().any(|t| t.to_lowercase().contains(word))
    }

    /// Picking it leads on to more: a folder, a kind, an address with a part to fill in.
    fn opens(&self) -> bool {
        self.insert.starts_with('@') && !self.insert.ends_with(' ')
    }
}

/// Where the word stands in a name, whatever its case.
fn hit(name: &str, word: &str) -> Option<Range<usize>> {
    let (low, word) = (name.to_lowercase(), word.to_lowercase());
    // A letter that is longer in the other case would put the rest out of step.
    if word.is_empty() || low.len() != name.len() {
        return None;
    }
    let start = low.find(&word)?;
    let end = start + word.len();
    (name.is_char_boundary(start) && name.is_char_boundary(end)).then_some(start..end)
}

impl Composer {
    /// The kind that is being looked through, once its name and the colon are typed.
    fn within(&self, cx: &App) -> Option<&'static chips::Kind> {
        let trigger = self.trigger.as_ref().filter(|t| t.sign == '@')?;
        let (kind, _) = chips::kind_query(&trigger.needle)?;
        store(cx).read(cx).has("mentionKinds").then_some(kind)
    }

    /// The part of what is typed that names are looked through for.
    fn sought(&self, cx: &App) -> &str {
        let Some(trigger) = &self.trigger else { return "" };
        match chips::kind_query(&trigger.needle).filter(|_| self.within(cx).is_some()) {
            Some((_, rest)) => rest,
            None if trigger.sign == '@' => trigger.needle.rsplit('/').next().unwrap_or_default(),
            None => &trigger.needle,
        }
    }

    /// Why a kind has nothing to pick. Any other word that fits nothing is only a word.
    fn nothing(&self, cx: &App) -> Option<String> {
        let kind = self.within(cx).filter(|_| self.found.is_empty() && !self.finding && self.slow.is_none())?;
        let word = self.sought(cx);
        Some(if self.failed {
            format!("{} could not be searched", kind.label)
        } else if kind.name == "mcp" && self.session(cx).is_none_or(|s| s.draft) {
            "MCP resources can be named once the thread has started".into()
        } else if word.is_empty() {
            format!("Nothing under {} yet", kind.label)
        } else {
            format!("Nothing under {} fits \"{word}\"", kind.label)
        })
    }

    /// Whether there is something in the list to pick.
    pub(super) fn suggesting(&self) -> bool {
        self.trigger.is_some() && !self.found.is_empty()
    }

    /// Whether the list is there, if only to say that it is being filled or has nothing.
    pub(super) fn listing(&self, cx: &App) -> bool {
        self.suggesting() || (self.trigger.is_some() && self.finding) || self.nothing(cx).is_some()
    }

    /// Go to the next one or the one before, round the ends, and keep it in sight.
    pub(super) fn step(&mut self, by: isize, cx: &mut Context<Self>) {
        if self.found.is_empty() {
            return;
        }
        self.selected = (self.selected as isize + by).rem_euclid(self.found.len() as isize) as usize;
        let listed = self.found.iter().filter(|s| s.kind.is_none()).count();
        match self.selected.checked_sub(listed) {
            Some(n) => self.kinds.scroll_to_item(n),
            None => self.picks.scroll_to_item(self.selected),
        }
        cx.notify();
    }

    /// One that can be picked, before anything is in it.
    fn entry(&self, n: usize, s: &Suggestion, cx: &mut Context<Self>) -> Stateful<Div> {
        let on = n == self.selected;
        row()
            .id(("suggest", n))
            .role(Role::ListBoxOption)
            .aria_label(if s.detail.is_empty() { s.label.clone() } else { format!("{}, {}", s.label, s.detail) })
            .aria_selected(on)
            .relative()
            .flex_shrink_0()
            .cursor_pointer()
            .when(on, |d| d.child(self.glider.mark(n)))
            .on_mouse_move(cx.listener(move |this, _: &MouseMoveEvent, _, cx| {
                if this.selected != n {
                    this.selected = n;
                    cx.notify();
                }
            }))
            .on_click(cx.listener(move |this, _, window, cx| this.accept(n, window, cx)))
    }

    pub(super) fn suggestions(&self, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.listing(cx) {
            return None;
        }
        let c = colors(cx);
        if let Some(words) = self.nothing(cx) {
            let glyph = self.within(cx).map_or(i!("search"), |k| k.glyph);
            return Some(row().px(px(16.)).py(px(14.)).gap(px(10.)).text_size(px(13.)).text_color(c.muted_fg).child(icon(glyph, 16., c.muted_fg)).child(div().flex_1().min_w_0().child(words)).into_any_element());
        }
        let sign = self.trigger.as_ref().map_or('/', |t| t.sign);
        let (close, finger) = (self.room.get() < CLOSE, ui::finger(window));
        let tall = if finger { 42. } else { 34. };
        let word = self.sought(cx).to_string();

        let mut last = "";
        let mut rows: Vec<AnyElement> = Vec::new();
        for (n, s) in self.found.iter().enumerate().filter(|(_, s)| s.kind.is_none()) {
            let head = (s.section != last).then_some(s.section);
            last = s.section;
            // What was typed stands out from the rest of the name.
            let typed = hit(&s.label, &word);
            let rest = if typed.is_some() { c.foreground.opacity(0.72) } else { c.foreground };
            let strong = HighlightStyle { color: Some(c.foreground), font_weight: Some(FontWeight::SEMIBOLD), ..Default::default() };
            let name = StyledText::new(s.label.clone()).with_highlights(typed.map(|at| (at, strong)));
            let label = div().min_w_0().truncate().text_color(rest).text_size(px(if sign == '@' { 13.5 } else { 13. })).when(sign != '@', |d| d.font_family(MONO)).child(name);
            let detail = (!s.detail.is_empty()).then(|| div().min_w_0().truncate().text_size(px(12.)).text_color(c.muted_fg).when(sign == '!', |d| d.font_family(MONO)).child(s.detail.clone()));
            let words = if close {
                col().flex_1().min_w_0().py(px(6.)).child(label).children(detail)
            } else {
                let most = if detail.is_some() { 0.6 } else { 1. };
                row().flex_1().min_w_0().gap(px(10.)).child(label.flex_shrink_0().max_w(relative(most))).children(detail.map(|d| d.flex_1()))
            };
            let line = self
                .entry(n, s, cx)
                .w_full()
                .min_h(px(tall))
                .px(px(10.))
                .gap(px(10.))
                .child(icon(s.glyph, 16., if n == self.selected { c.tint } else { c.muted_fg }))
                .child(words)
                .when(s.opens(), |d| d.child(icon(i!("chevron-right"), 14., c.muted_fg)));
            // The heading goes with its first row, so the place of a row in the box is its place in the list.
            let heading = head.map(|words| div().px(px(10.)).pt(px(if n == 0 { 4. } else { 10. })).pb(px(4.)).text_size(px(11.5)).line_height(px(14.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(words));
            rows.push(col().w_full().flex_shrink_0().children(heading).child(line).into_any_element());
        }

        let mut kinds: Vec<AnyElement> = Vec::new();
        for (n, s) in self.found.iter().enumerate() {
            let Some(kind) = s.kind else { continue };
            kinds.push(
                self.entry(n, s, cx)
                    .h(px(if finger { 36. } else { 28. }))
                    .px(px(8.))
                    .gap(px(6.))
                    .text_size(px(12.5))
                    .text_color(if n == self.selected { c.foreground } else { c.muted_fg })
                    .child(icon(s.glyph, 14., (kind.tone)(&c)))
                    .child(s.label.clone())
                    .tooltip(ui::tip_of(kind.hint))
                    .into_any_element(),
            );
        }
        // Side by side where there is room, and one line to push along where there is not.
        let kinds = (!kinds.is_empty()).then(|| {
            let strip = row().id("mention-kinds").w_full().px(px(6.)).py(px(6.)).gap(px(2.));
            if close { strip.overflow_x_scroll().restrict_scroll_to_axis().track_scroll(&self.kinds).children(kinds) } else { strip.flex_wrap().children(kinds) }
        });
        let hints = (!close && !finger && self.suggesting()).then(|| {
            let hint = |keys: &str, says: &'static str| row().gap(px(6.)).child(ui::kbd(ui::chord(keys), &c)).child(says);
            let leads = self.found.get(self.selected).is_some_and(Suggestion::opens);
            row().h(px(32.)).px(px(16.)).gap(px(16.)).text_size(px(12.)).text_color(c.muted_fg).child(hint("enter", if leads { "open" } else { "insert" })).child(div().flex_1()).child(hint("escape", "close"))
        });
        let list = (!rows.is_empty() || self.finding).then(|| {
            div()
                .id("suggestions")
                .track_scroll(&self.picks)
                .flex()
                .flex_col()
                .max_h(px(if close { 232. } else { 300. }))
                .overflow_y_scroll()
                .p(px(6.))
                .children(rows)
                .when(self.finding, |d| d.children(coming::names("suggest-coming", if self.found.is_empty() { 3 } else { 2 }, px(tall), &c)))
        });
        let foot = (kinds.is_some() || hints.is_some()).then(|| col().w_full().bg(c.well).children(kinds).children(hints));
        let name = match sign {
            '@' => "Things to mention",
            '!' => "Project commands",
            _ => "Commands",
        };
        Some(div().id("picks").role(Role::ListBox).aria_label(name).relative().overflow_hidden().child(self.glider.ground(Ground::new(c.lift, 10.))).children(list).children(foot).into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn the_typed_part_of_a_name_is_found_in_any_case() {
        assert_eq!(hit("Settings.rs", "sett"), Some(0..4));
        assert_eq!(hit("my Settings", "SET"), Some(3..6));
        assert_eq!(hit("main.rs", ""), None);
        assert_eq!(hit("main.rs", "x"), None);
        // This one is longer in lower case.
        assert_eq!(hit("\u{130}stanbul", "stan"), None);
    }

    #[test]
    fn what_is_left_open_leads_on() {
        let one = |insert: &str| Suggestion::new("", i!("folder"), "", "", insert);
        assert!(one("@src/").opens() && Suggestion::kind(&chips::KINDS[0]).opens());
        assert!(!one("@src/main.rs ").opens());
        assert!(!one("!pnpm test").opens(), "a line is whole without a blank after it");
    }
}
