//! What a panel says about itself on its tab. A strip is the only place a panel nobody is looking at
//! can say anything, so the panel publishes it and whichever strip holds the tab draws it.

use crate::{
    theme::{Colors, px},
    ui::row,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    /// Working.
    Running,
    /// Waiting for the reader.
    Attention,
    /// Something went wrong and still is.
    Warn,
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

/// The dot for a panel that waits or has failed. One that is working lights its name instead.
pub fn dot(status: &Option<(Tone, SharedString)>, c: &Colors) -> Option<Div> {
    let tone = match status.as_ref()?.0 {
        Tone::Running => return None,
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

/// The air between two cards is what they are moved by. A short bar shows in it where the pointer is.
pub fn grip(id: ElementId, across: bool, air: f32, c: &Colors) -> Stateful<Div> {
    let bar = div().rounded_full().bg(c.foreground.opacity(0.28)).map(|d| if across { d.w(px(4.)).h(px(40.)) } else { d.h(px(4.)).w(px(40.)) });
    div()
        .id(id)
        .group("edge")
        .flex()
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .map(|d| if across { d.h_full().w(px(air)).cursor_col_resize() } else { d.w_full().h(px(air)).cursor_row_resize() })
        .child(bar.opacity(0.).group_hover("edge", |s| s.opacity(1.)))
}
