//! A thread's row on two lines: its mark on a tile, its name, and under that in words how it is doing and what it is.
//! The thread list, the panel under a strip's arrow and a phone's page of tabs all draw it from here, and the last
//! two their other tabs as well. The frame around it, and what pressing it does, is each list's own.

use crate::{
    panel::Tone,
    prefs::RowLook,
    store::{Activity, Store},
    tabs::{leaf, number},
    theme::{Colors, fit, px},
    ui::{self, col, row},
    wire::Session,
};
use gpui_kit::{prelude::FluentBuilder as _, *};

/// What a mark stands on.
pub const TILE: f32 = 32.;

/// How tall a row is, whether or not there is anything to say under its name.
pub fn tall() -> Pixels {
    fit(52., 56.)
}

/// How a thread is doing, if there is anything to say of it.
pub fn tone(s: &Store, t: &Session, cx: &App) -> Option<Tone> {
    match s.activity(t, cx) {
        Activity::Running | Activity::Opening => Some(Tone::Running),
        Activity::Background => Some(Tone::Background),
        Activity::Waiting => Some(Tone::Attention),
        Activity::Failed => Some(Tone::Warn),
        Activity::Idle => (!t.draft && s.unread(t, cx)).then_some(Tone::Unread),
    }
}

/// The same in as few words as a sidebar has room for.
pub fn word(tone: Tone) -> &'static str {
    match tone {
        Tone::Running => "Working",
        Tone::Background => "In background",
        Tone::Attention => "Needs you",
        Tone::Warn => "Failed",
        Tone::Unread => "Unread",
    }
}

fn colour(tone: Tone, c: &Colors) -> Hsla {
    match tone {
        Tone::Attention => c.warning,
        Tone::Warn => c.destructive,
        _ => c.tint,
    }
}

/// The colour of what wants somebody, which its tile has too, so it is seen down the side of a long list.
pub fn loud(tone: Option<Tone>, c: &Colors) -> Option<Hsla> {
    tone.filter(|t| matches!(t, Tone::Attention | Tone::Warn)).map(|t| colour(t, c))
}

/// What a thread is, for its second line. `project` is left out where something over the row says it.
pub fn about(t: &Session, project: Option<&str>, look: RowLook) -> String {
    let parts = [t.draft.then_some("Draft"), project.filter(|_| look.project), look.model.then(|| leaf(&t.model))];
    parts.into_iter().flatten().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" \u{b7} ")
}

/// A mark on its tile, or in a narrower column of its own without one.
pub fn tile(mark: AnyElement, loud: Option<Hsla>, look: RowLook, c: &Colors) -> Div {
    let place = row().flex_shrink_0().justify_center().child(mark);
    if look.tile { place.size(px(TILE)).rounded(px(10.)).bg(loud.map_or(c.lift, |t| t.opacity(0.14))) } else { place.w(px(20.)) }
}

/// The two lines beside the mark.
pub struct Says {
    /// What its dot is known by while it moves.
    pub key: ElementId,
    pub title: SharedString,
    pub ink: Hsla,
    pub strong: bool,
    /// It is in the trash.
    pub struck: bool,
    /// Which of several tabs on one thread this is.
    pub copy: usize,
    pub state: Option<(Tone, SharedString)>,
    /// Whose mark stands before the detail.
    pub project: Option<String>,
    pub detail: String,
    /// What stands at the end of the second line.
    pub notes: Vec<AnyElement>,
}

impl Says {
    pub fn draw(self, c: &Colors, cx: &App) -> Div {
        // One that is at work keeps its name as it is: lit as it is on a tab, it reads as switched off in a list.
        let name = div()
            .flex_1()
            .min_w_0()
            .text_size(px(14.))
            .line_height(px(19.))
            .text_color(self.ink)
            .when(self.strong, |d| d.font_weight(FontWeight::MEDIUM))
            .when(self.struck, |d| d.line_through())
            .truncate()
            .child(self.title);
        let tall = px(16.);
        let key = self.key;
        let state = self.state.map(|(kind, word)| {
            let tone = colour(kind, c);
            let dot = match kind {
                Tone::Running => ui::beat((key, "beat"), 6., tone).into_any_element(),
                Tone::Background => ui::behind(7., tone).into_any_element(),
                _ => div().flex_shrink_0().size(px(6.)).rounded_full().bg(tone).into_any_element(),
            };
            row().flex_shrink_0().gap(px(6.)).font_weight(FontWeight::MEDIUM).text_color(tone).child(dot).child(word)
        });
        let silent = state.is_none() && self.project.is_none() && self.detail.is_empty() && self.notes.is_empty();
        let what = row().flex_1().min_w_0().gap(px(5.)).children(self.project.map(|id| ui::project_face(&id, 13., cx))).child(div().min_w_0().truncate().child(self.detail));
        let (copy, notes) = (self.copy, self.notes);
        col()
            .flex_1()
            .min_w_0()
            .gap(px(1.))
            .child(row().items_start().gap(px(6.)).child(name).when(copy > 1, |d| d.child(number(copy, c))))
            .when(!silent, |d| d.child(row().h(tall).gap(px(8.)).text_size(px(12.)).line_height(tall).text_color(c.muted_fg).children(state).child(what).children(notes)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn the_second_line_names_what_it_was_asked_to() {
        let t = Session { model: "anthropic/claude-opus".into(), ..Default::default() };
        let all = RowLook::default();
        assert_eq!(about(&t, Some("Shop"), all), "Shop \u{b7} claude-opus");
        assert_eq!(about(&t, None, all), "claude-opus");
        assert_eq!(about(&t, Some("Shop"), RowLook { model: false, ..all }), "Shop");
        assert_eq!(about(&t, Some("Shop"), RowLook { model: false, project: false, ..all }), "");
        assert_eq!(about(&Session { draft: true, ..Default::default() }, Some("Shop"), all), "Draft \u{b7} Shop");
    }
}
