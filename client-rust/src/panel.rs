//! What a panel says about itself on its tab. A strip is the only place a panel nobody is looking at
//! can say anything, so the panel publishes it and whichever strip holds the tab draws it.

use crate::{
    theme::{Colors, px},
    ui::row,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::collections::HashMap;

/// In the order they matter to somebody who is looking at something else.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Tone {
    /// Its turn is over, and something it left behind still works.
    Background,
    /// Working.
    Running,
    /// Done with something nobody has read.
    Unread,
    /// Something went wrong and still is.
    Warn,
    /// Waiting for the reader.
    Attention,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Said {
    pub title: Option<SharedString>,
    /// The tab's second line.
    pub detail: SharedString,
    pub status: Option<(Tone, SharedString)>,
}

#[derive(Default)]
struct Sayings(HashMap<EntityId, Said>);
impl Global for Sayings {}

/// Say it, or say it again: only a change is news.
pub fn say(id: EntityId, said: Said, cx: &mut App) {
    if cx.try_global::<Sayings>().and_then(|s| s.0.get(&id)) != Some(&said) {
        cx.default_global::<Sayings>().0.insert(id, said);
    }
}

pub fn said(view: &AnyView, cx: &App) -> Said {
    cx.try_global::<Sayings>().and_then(|s| s.0.get(&view.entity_id())).cloned().unwrap_or_default()
}

/// The panel is gone, and what it said goes with it.
pub fn forget(id: EntityId, cx: &mut App) {
    if cx.has_global::<Sayings>() {
        cx.default_global::<Sayings>().0.remove(&id);
    }
}

/// Draw again whenever any panel says something new.
pub fn listen<V: 'static>(cx: &mut Context<V>) {
    cx.default_global::<Sayings>();
    cx.observe_global::<Sayings>(|_, cx| cx.notify()).detach();
}

/// How much of the top of a page lies under the strip over it. The page draws there, and starts what
/// it has to say below it.
#[derive(Default)]
struct Covers(HashMap<EntityId, Pixels>);
impl Global for Covers {}

pub fn cover(id: EntityId, cx: &App) -> Pixels {
    cx.try_global::<Covers>().and_then(|c| c.0.get(&id)).copied().unwrap_or_default()
}

/// Said by what draws the strip, ahead of drawing the page.
pub fn set_cover(id: EntityId, by: Pixels, cx: &mut App) {
    if cover(id, cx) != by {
        cx.default_global::<Covers>().0.insert(id, by);
        // A page that is drawn from what it drew before has to be asked again.
        cx.defer(move |cx| cx.notify(id));
    }
}

/// The dot for a panel that waits, has failed or was not read, and the ring for one with work in the background.
/// One that is working lights its name instead.
pub fn dot(status: &Option<(Tone, SharedString)>, c: &Colors) -> Option<Div> {
    let tone = match status.as_ref()?.0 {
        Tone::Running => return None,
        Tone::Background => return Some(crate::ui::behind(7., c.tint)),
        Tone::Unread => c.tint,
        Tone::Attention => c.warning,
        Tone::Warn => c.destructive,
    };
    Some(div().flex_shrink_0().size(px(6.)).rounded_full().bg(tone))
}

/// How round a card of panels is, and the air round it.
pub const ROUND: f32 = 16.;
pub const AIR: f32 = 8.;

/// A panel in its card's capsule: a sign, and out from behind it the name of the one in front.
pub fn sign(id: ElementId, mark: impl IntoElement, title: &SharedString, name: AnyElement, front: bool, glider: &crate::motion::Glider, c: &Colors, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let natural = (title.chars().count() as f32 * 7. + 6.).clamp(20., if crate::ui::narrow() { 130. } else { 170. });
    let grown = crate::motion::arrive((id.clone(), "name"), 0., if front { natural } else { 0. }, crate::motion::MORPH, window, cx).max(0.);
    let over = c.foreground.opacity(0.06);
    row()
        .id(id)
        .role(Role::Tab)
        .aria_label(title.clone())
        .aria_selected(front)
        .relative()
        .flex_shrink_0()
        .h(px(28.))
        .px(px(7.))
        .rounded(px(14.))
        .cursor_pointer()
        .text_size(px(12.5))
        .font_weight(FontWeight::MEDIUM)
        .text_color(if front { c.foreground } else { c.muted_fg })
        .when(front, |d| d.child(glider.mark(title.clone())))
        .when(!front, |d| d.hover(move |s| s.bg(over)))
        .child(mark)
        .child(div().overflow_hidden().w(px(grown)).child(div().w(px(natural)).pl(px(6.)).opacity((grown / natural).clamp(0., 1.)).child(name)))
}

/// The capsule itself. The highlight under the one in front goes from sign to sign.
pub fn capsule(id: ElementId, lit: bool, glider: &crate::motion::Glider, c: &Colors) -> Stateful<Div> {
    let ground = crate::motion::Ground::new(if lit { c.card } else { c.card.opacity(0.6) }, 14.).shadow(if lit { crate::ui::shadow_edge() } else { Vec::new() });
    row().id(id).role(Role::TabList).min_w_0().overflow_x_scroll().restrict_scroll_to_axis().rounded(px(16.)).p(px(2.)).gap(px(1.)).bg(c.foreground.opacity(0.05)).relative().child(glider.ground(ground))
}

/// What is drawn in a card has square corners. This lays the ground over them again, and a hair of a
/// line round what is left. The last child of a `relative` card.
pub fn frame(ground: Hsla, apart: f32, c: &Colors) -> Option<Div> {
    let round = ROUND * apart;
    (apart > 0.01).then(|| div().absolute().inset(px(-AIR)).rounded(px(round + AIR)).border(px(AIR)).border_color(ground).child(div().absolute().inset_0().rounded(px(round)).border_1().border_color(c.foreground.opacity(0.07 * apart))))
}

/// The same for a card whose shadow is to be seen: only its four corners are laid over. It goes beside
/// the card rather than in it, since a card cuts what it holds at the inside of its own line. It is as
/// dark as `ui::shadow_card` leaves the ground there, which is more under the card than over it.
pub fn corners(ground: Hsla, line: Hsla, round: f32) -> impl Iterator<Item = Div> {
    [(false, false), (true, false), (false, true), (true, true)].into_iter().map(move |(right, below)| {
        let ring = |out: f32| {
            div()
                .absolute()
                .size(px((round + out) * 2.))
                .rounded(px(round + out))
                .map(|d| if right { d.right(px(-out)) } else { d.left(px(-out)) })
                .map(|d| if below { d.bottom(px(-out)) } else { d.top(px(-out)) })
        };
        div()
            .absolute()
            .size(px(round))
            .overflow_hidden()
            .map(|d| if right { d.right_0() } else { d.left_0() })
            .map(|d| if below { d.bottom_0() } else { d.top_0() })
            .child(ring(AIR).border(px(AIR)).border_color(ground.blend(black().opacity(if below { 0.018 } else { 0.01 }))))
            .child(ring(0.).border_1().border_color(line))
    })
}

/// What is between two panels that meet at a line: the line, and room for a pointer to take hold of it.
pub const SEAM: f32 = 6.;

/// The air between two cards is what they are moved by. A short bar shows in it where the pointer is.
/// `line` is how much of a line is drawn down the middle, for panels that are not cards.
pub fn grip(id: ElementId, across: bool, air: f32, line: f32, c: &Colors) -> Stateful<Div> {
    let bar = div().rounded_full().bg(c.foreground.opacity(0.28)).map(|d| if across { d.w(px(4.)).h(px(40.)) } else { d.h(px(4.)).w(px(40.)) });
    div()
        .id(id)
        .group("edge")
        .relative()
        .flex()
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .map(|d| if across { d.h_full().w(px(air)).cursor_col_resize() } else { d.w_full().h(px(air)).cursor_row_resize() })
        .when(line > 0.01, |d| {
            let rule = div().absolute().bg(c.border).opacity(line);
            let middle = px((air - 1.) / 2.);
            d.child(if across { rule.top_0().bottom_0().left(middle).w(px(1.)) } else { rule.left_0().right_0().top(middle).h(px(1.)) })
        })
        .child(bar.opacity(0.).group_hover("edge", |s| s.opacity(1.)))
}
