//! The cards of what is going on: a thread, or somebody it sent out, to be read from across the room. And
//! the bay a project is, with its logo and what it is for at its head and its threads standing in it.

use super::{Node, Pt};
use crate::{
    builder::{ink::Ink, meta::Face, scene::Words},
    motion,
    theme::{self, MONO},
    ui::{self, Glyph, col, row},
};
use gpui_kit::{prelude::FluentBuilder as _, px as raw, *};

/// What it is doing.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub enum Life {
    #[default]
    Resting,
    Working,
    /// Its turn is over, and something it left behind still works.
    Behind,
    Asking,
    Failed,
}

/// Whose picture it wears: a project's logo or an agent's own mark, by their ids.
#[derive(Clone, PartialEq, Debug)]
pub enum Mark {
    Project(String),
    Agent(String),
    Sign(Glyph),
}

/// A small figure at a bay's head. One with no colour is only counted.
#[derive(Clone, PartialEq, Debug)]
pub struct Fact {
    pub says: String,
    pub tone: Option<Hsla>,
}

/// What a card says besides its name.
#[derive(Clone, Default, PartialEq, Debug)]
pub struct Live {
    pub life: Life,
    pub mark: Option<Mark>,
    /// What it is on this moment. The words change and their line does not move.
    pub now: Option<(Glyph, Hsla, String)>,
    /// How many steps of its plan are done, and how many there are.
    pub plan: Option<(usize, usize)>,
    /// How much of its context is used, from 0 to 1.
    pub full: Option<f32>,
    /// When what it is at began. The card counts from there.
    pub since: Option<i64>,
    /// Said in place of that by one that rests.
    pub rest: String,
    /// It has other cards standing in it, and its own words are at its head.
    pub holds: bool,
    /// The folder a bay is about, and its figures.
    pub place: String,
    pub facts: Vec<Fact>,
    /// Whether a bay is folded, and nothing for one that cannot be.
    pub folded: Option<bool>,
    /// How far in it hangs under the one that sent it out.
    pub level: u8,
}

/// How wide a card is, and the room a bay leaves round those in it.
pub const POST_W: f32 = 284.;
pub const BAY_PAD: f32 = 14.;
/// How far in one hangs under another. It is narrower by as much, so both end in one line.
pub const HANG: f32 = 22.;
/// The middle of a card's first line, where the line to it arrives.
pub(super) const ARRIVES: f32 = PAD + HEAD / 2.;

const PAD: f32 = 12.;
const HEAD: f32 = 20.;
const TITLE: f32 = 17.;
const NOW: f32 = 28.;
const FOOT: f32 = 14.;
const GAP: f32 = 8.;
const LOGO: f32 = 40.;
const SAID: f32 = 15.;

/// Its words in the lines they are shown in, and how large that makes it. A bay is measured by its head
/// alone: how much further it goes is for what stands in it.
pub(super) fn measure(n: &Node, live: &Live) -> (Words, Words, Pt) {
    let tall = |w: &Words, line: f32| w.lines.len() as f32 * line;
    if live.holds {
        let room = POST_W - LOGO - 12.;
        // Its name is written larger than the face it is measured in.
        let key = if live.folded.is_some() { 26. } else { 0. };
        let title = Words::new(&n.label, Face::Title, (room - key) * 13. / 15., 1);
        let said = Words::new(&n.text, Face::Desc, room, 3);
        let place = if live.place.is_empty() { 0. } else { 16. };
        let facts = if live.facts.is_empty() { 0. } else { GAP + 18. };
        let words = 20. + tall(&said, SAID) + place + facts;
        return (title, said, (POST_W + BAY_PAD * 2., BAY_PAD + words.max(LOGO) + 12.));
    }
    let wide = POST_W - HANG * live.level as f32;
    let title = Words::new(&n.label, Face::Title, wide - PAD * 2., 2);
    let now = if live.now.is_some() { GAP + NOW } else { 0. };
    let foot = if live.plan.is_some() || live.full.is_some() { GAP + FOOT } else { 0. };
    let h = PAD * 2. + HEAD + 4. + tall(&title, TITLE).max(TITLE) + now + foot;
    (title, Words::default(), (wide, h))
}

fn lines(words: &Words, size: f32, weight: FontWeight, tall: f32, color: Hsla, z: f32) -> Div {
    let p = |v: f32| raw(v * z);
    col().min_w_0().text_size(p(size)).font_weight(weight).text_color(color).children(
        words.lines.iter().map(|l| div().h(p(tall)).line_height(p(tall)).whitespace_nowrap().overflow_hidden().when(gpui_kit::reads_rtl(l), |d| d.text_right()).child(l.clone())),
    )
}

/// `size` is in the app's own measure, which scales with the reader's text.
fn picture(mark: &Mark, size: f32, ink: Hsla, cx: &App) -> AnyElement {
    match mark {
        Mark::Project(id) => ui::project_face(id, size, cx),
        Mark::Agent(id) => crate::config::Mark::Agent(id.clone()).draw(size, cx),
        Mark::Sign(glyph) => ui::icon(*glyph, size, ink).into_any_element(),
    }
}

/// How it stands, in words as well as in a colour: how long it has been at it, or since when it rests.
fn standing(live: &Live, id: SharedString, tone: Hsla, ink: &Ink, z: f32) -> Div {
    let p = |v: f32| raw(v * z);
    let clock = live.since.map(|at| crate::composer::activity::clock(crate::platform::now_ms() - at));
    let says = match live.life {
        Life::Working => clock.unwrap_or_else(|| "Working".into()),
        Life::Behind => "Background".into(),
        Life::Asking => "Needs you".into(),
        Life::Failed => "Failed".into(),
        Life::Resting => live.rest.clone(),
    };
    let pill = row().flex_shrink_0().text_size(p(11.)).font_weight(FontWeight::MEDIUM);
    if live.life == Life::Resting {
        return pill.text_color(ink.c.muted_fg).child(says);
    }
    pill.h(p(19.))
        .px(p(8.))
        .gap(p(6.))
        .rounded(p(9.5))
        .bg(tone.opacity(0.12))
        .text_color(tone)
        .when(live.life == Life::Working, |d| d.child(ui::beat(id, 6. * z / theme::scale(), tone)))
        .when(live.life == Life::Behind, |d| d.child(ui::behind(7. * z / theme::scale(), tone)))
        .child(says)
}

/// One that works, asks, failed or rests.
#[allow(clippy::too_many_arguments)]
pub(super) fn post(n: &Node, live: &Live, title: &Words, ink: &Ink, z: f32, tone: Hsla, window: &mut Window, cx: &mut App) -> Div {
    let c = ink.c;
    let p = |v: f32| raw(v * z);
    // For what is handed a size and scales it by itself.
    let own = |v: f32| v * z / theme::scale();
    let id = |part: &str| SharedString::from(format!("live-{part}-{}", n.id));
    let head = row()
        .h(p(HEAD))
        .gap(p(7.))
        .text_size(p(11.))
        .line_height(p(HEAD))
        .text_color(c.muted_fg)
        .children(live.mark.as_ref().map(|m| picture(m, own(18.), tone, cx)))
        .child(div().flex_1().min_w_0().truncate().child(n.kind.clone()))
        .child(standing(live, id("lamp"), tone, ink, z));
    let now = live.now.as_ref().map(|(glyph, hue, says)| {
        row()
            .mt(p(GAP))
            .h(p(NOW))
            .px(p(9.))
            .gap(p(8.))
            .rounded(p(9.))
            .bg(c.well)
            .child(svg().path(*glyph).size(p(13.)).flex_shrink_0().text_color(*hue))
            .child(div().flex_1().min_w_0().truncate().text_size(p(12.)).text_color(ink.soft).child(motion::saying(id("now"), says.clone(), own(NOW), window, cx)))
    });
    let plan = live.plan.map(|(done, all)| {
        let part = motion::follow(id("plan"), done as f32 / all.max(1) as f32, motion::GLIDE, window, cx).clamp(0., 1.);
        let filled = div().h_full().w(relative(part)).rounded_full().bg(if done >= all { c.success } else { c.tint });
        row().gap(p(7.)).child(div().w(p(64.)).h(p(4.)).rounded_full().bg(c.lift).child(filled)).child(format!("{done} of {all}"))
    });
    let full = live.full.map(|part| {
        let tone = if part > 0.9 { c.destructive } else if part > 0.7 { c.warning } else { c.muted_fg };
        div().text_color(tone).child(format!("context {:.0}%", part * 100.))
    });
    let name = if live.life == Life::Resting { ink.soft } else { c.foreground };
    col()
        .size_full()
        .p(p(PAD))
        .child(head)
        .child(lines(title, 13., FontWeight::SEMIBOLD, TITLE, name, z).mt(p(4.)))
        .children(now)
        .when(plan.is_some() || full.is_some(), |d| {
            d.child(row().mt(p(GAP)).h(p(FOOT)).line_height(p(FOOT)).text_size(p(10.5)).text_color(c.muted_fg).children(plan).child(div().flex_1()).children(full))
        })
}

/// The head of a bay: the project's logo and name, what it is for, where it is, and how it is doing.
pub(super) fn bay(live: &Live, title: &Words, said: &Words, ink: &Ink, z: f32, cx: &App) -> Div {
    let c = ink.c;
    let p = |v: f32| raw(v * z);
    let facts: Vec<Div> = live
        .facts
        .iter()
        .map(|f| {
            let line = row().flex_shrink_0().h(p(18.)).child(f.says.clone());
            match f.tone {
                Some(tone) => line.px(p(7.)).rounded(p(9.)).bg(tone.opacity(0.12)).text_color(tone),
                None => line,
            }
        })
        .collect();
    let words = col()
        .flex_1()
        .min_w_0()
        .child(lines(title, 15., FontWeight::SEMIBOLD, 20., c.foreground, z))
        .child(lines(said, 11.5, FontWeight::NORMAL, SAID, ink.soft, z))
        .when(!live.place.is_empty(), |d| d.child(div().h(p(16.)).line_height(p(16.)).truncate().font_family(MONO).text_size(p(10.)).text_color(c.muted_fg).child(live.place.clone())))
        .when(!facts.is_empty(), |d| d.child(row().mt(p(GAP)).gap(p(6.)).text_size(p(11.)).line_height(p(18.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).children(facts)));
    row().items_start().p(p(BAY_PAD)).gap(p(12.)).children(live.mark.as_ref().map(|m| picture(m, LOGO * z / theme::scale(), c.muted_fg, cx))).child(words)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn node(label: &str, text: &str, live: Live) -> Node {
        Node { id: label.into(), label: label.into(), text: text.into(), live: Some(live), ..Default::default() }
    }

    fn size(n: &Node) -> Pt {
        measure(n, n.live.as_ref().unwrap()).2
    }

    #[test]
    fn the_words_of_the_moment_change_and_the_card_does_not_grow() {
        let working = |says: &str| node("Fix it", "", Live { life: Life::Working, now: Some(("x", Hsla::default(), says.into())), ..Default::default() });
        assert_eq!(size(&working("Read")), size(&working(&"a very long command ".repeat(20))));
        assert!(size(&working("Read")).1 > size(&node("Fix it", "", Live::default())).1);
    }

    #[test]
    fn a_bay_has_room_for_what_the_project_is_for() {
        let bay = |text: &str| node("Harness", text, Live { holds: true, place: "/srv/harness".into(), facts: vec![Fact { says: "1 thread".into(), tone: None }], ..Default::default() });
        let (bare, told) = (size(&bay("")), size(&bay(&"What it is for, said at some length. ".repeat(9))));
        assert!(told.1 > bare.1 && told.0 == bare.0, "{bare:?} {told:?}");
        // Three lines of it and no more, however much there is.
        assert_eq!(told, size(&bay(&"What it is for, said at some length. ".repeat(90))));
    }
}
