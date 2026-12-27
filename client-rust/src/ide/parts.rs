//! The small things every part of the panel is made of.

use crate::{
    coming, float, i,
    theme::{Colors, MONO, colors, px},
    ui::{self, Dim, Glyph, Look, button, col, icon, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{cell::Cell, rc::Rc};

/// The one strip of controls above a panel's body.
pub fn toolbar(c: &Colors) -> Div {
    row().w_full().flex_shrink_0().min_h(px(32.)).px(px(8.)).py(px(4.)).gap(px(4.)).border_b_1().border_color(c.border)
}

/// The dashed box that says there is nothing here.
pub fn nothing(glyph: Option<Glyph>, words: impl Into<SharedString>, c: &Colors) -> Div {
    col()
        .items_center()
        .gap(px(8.))
        .p(px(16.))
        .rounded(px(12.))
        .bg(c.well)
        .text_center()
        .text_size(px(14.))
        .line_height(px(20.))
        .text_color(c.muted_fg)
        .children(glyph.map(|g| icon(g, 16., c.muted_fg)))
        .child(div().w_full().child(words.into()))
}

pub fn note(words: impl Into<SharedString>, left: f32, c: &Colors) -> Div {
    div().pl(px(left)).pr(px(8.)).py(px(4.)).text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(words.into())
}

#[derive(Clone, Copy, PartialEq)]
pub enum Tone {
    Info,
    Warn,
    Error,
}

/// A message about something, with what can be done about it at its end.
pub fn message(tone: Tone, title: Option<&'static str>, words: impl Into<SharedString>, actions: Vec<AnyElement>, c: &Colors) -> Div {
    let words: SharedString = words.into();
    let (glyph, ink) = match tone {
        Tone::Info => (i!("info"), c.foreground),
        Tone::Warn => (i!("triangle-alert"), c.warning),
        Tone::Error => (i!("triangle-alert"), c.destructive),
    };
    row()
        .items_start()
        .gap(px(10.))
        .px(px(12.))
        .py(px(8.))
        .rounded(px(12.))
        .bg(c.well)
        .text_color(ink)
        .text_size(px(13.))
        .line_height(px(19.))
        .child(div().pt(px(2.)).child(icon(glyph, 15., ink)))
        .child(col().flex_1().min_w_0().gap(px(3.)).children(title.map(|t| div().font_weight(FontWeight::MEDIUM).child(t))).child(div().child(words)))
        .when(!actions.is_empty(), |d| d.child(row().flex_shrink_0().gap(px(4.)).children(actions)))
}

/// Something went wrong, with its words to take away.
pub fn trouble(id: impl Into<ElementId>, words: impl Into<String>, c: &Colors) -> Div {
    let words = words.into();
    let take = words.clone();
    message(Tone::Error, None, words, vec![key(id, i!("copy"), "Copy").dim(Dim::Xs).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(take.clone()))).into_any_element()], c)
}

/// Rows that are on their way.
pub fn rows_coming(id: &'static str, count: usize, left: f32, c: &Colors) -> Div {
    coming::lines(id, count, 180., c).py(px(8.)).pl(px(left)).pr(px(8.))
}

/// A box to tick. `None` is some of them.
pub fn tick(id: impl Into<ElementId>, on: Option<bool>, name: impl Into<SharedString>, c: &Colors) -> Stateful<Div> {
    let lit = on != Some(false);
    row()
        .id(id)
        .role(Role::CheckBox)
        .aria_label(name.into())
        .aria_toggled(match on {
            Some(true) => Toggled::True,
            Some(false) => Toggled::False,
            None => Toggled::Mixed,
        })
        .justify_center()
        .flex_shrink_0()
        .size(px(14.))
        .rounded(px(4.))
        .border_1()
        .border_color(if lit { c.primary } else { c.foreground.opacity(0.25) })
        .bg(if lit { c.primary } else { c.well })
        .cursor_pointer()
        .when(lit, |d| d.child(icon(if on.is_none() { i!("minus") } else { i!("check") }, 10., c.primary_fg)))
}

/// `+12 -3`, only where something was counted.
pub fn counts(added: Option<i64>, removed: Option<i64>, c: &Colors) -> Option<Div> {
    let (added, removed) = (added.unwrap_or(0), removed.unwrap_or(0));
    (added != 0 || removed != 0).then(|| {
        row()
            .flex_shrink_0()
            .gap(px(5.))
            .font_family(MONO)
            .text_size(px(12.))
            .when(added != 0, |d| d.child(div().text_color(c.success).child(format!("+{added}"))))
            .when(removed != 0, |d| d.child(div().text_color(c.destructive).child(format!("\u{2212}{removed}"))))
    })
}

pub fn mark_tone(mark: &str, c: &Colors) -> Hsla {
    match mark {
        "A" | "?" => c.success,
        "D" | "U" => c.destructive,
        "R" | "C" => c.tint,
        "M" => c.warning,
        _ => c.muted_fg,
    }
}

/// A ref or a word about a checkout, in a thin frame.
pub fn tag(words: impl Into<SharedString>, c: &Colors) -> Div {
    div().flex_shrink_0().px(px(6.)).rounded(px(6.)).bg(c.lift).text_size(px(11.)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).text_color(c.foreground).child(words.into())
}

type Then = Rc<dyn Fn(&mut Window, &mut App)>;

/// Ask before doing. The words may be about something in particular, which is why this is not the
/// sidebar's.
#[allow(clippy::too_many_arguments)]
pub fn confirm(title: impl Into<SharedString>, detail: impl Into<SharedString>, verb: impl Into<SharedString>, danger: bool, window: &mut Window, cx: &mut App, done: impl Fn(&mut Window, &mut App) + 'static) {
    let (title, detail, verb) = (title.into(), detail.into(), verb.into());
    let done: Then = Rc::new(move |window, cx| {
        float::close(window, cx);
        done(window, cx);
    });
    let enter = done.clone();
    float::dialog(
        420.,
        Some(enter),
        move |_, cx| {
            let c = colors(cx);
            let done = done.clone();
            let (glyph, tone) = if danger { (i!("triangle-alert"), c.destructive) } else { (i!("circle-question-mark"), c.tint) };
            sheet(glyph, tone, title.clone(), &c)
                .child(div().text_size(px(13.5)).line_height(px(20.)).text_color(c.muted_fg).child(detail.clone()))
                .child(keys(
                    button("submit", verb.clone()).look(if danger { Look::Danger } else { Look::Primary }).dim(Dim::Md).on_click(move |_, window, cx| done(window, cx)),
                ))
                .into_any_element()
        },
        window,
        cx,
    );
}

pub fn sheet(glyph: Glyph, tone: Hsla, title: impl Into<SharedString>, c: &Colors) -> Div {
    col().gap(px(14.)).child(ui::heading(glyph, tone, title, c))
}

/// A dialog's last line: the way out, and what it is for.
pub fn keys(submit: impl IntoElement) -> Div {
    row().w_full().justify_end().gap(px(8.)).child(button("cancel", "Cancel").look(Look::Outline).dim(Dim::Md).on_click(|_, window, cx| float::close(window, cx))).child(submit)
}

/// Something to press that is no `Button`: the Tab key comes to it, and a ring says so.
pub fn stop(el: Stateful<Div>, c: &Colors) -> Stateful<Div> {
    let ring = ui::ring_in(c);
    el.focusable().tab_stop(true).focus_visible(move |s| s.shadow(ring))
}

/// A line that is dragged. The arrows move it too, once the Tab key has come to it (`slid`).
pub fn grip(el: Stateful<Div>, c: &Colors) -> Stateful<Div> {
    let tone = c.tint.opacity(0.5);
    el.role(Role::Splitter).focusable().tab_stop(true).focus_visible(move |s| s.bg(tone))
}

/// Which way an arrow moves a line: one step back or on. `across` is for a line between two columns.
pub fn slid(key: &Keystroke, across: bool) -> Option<f32> {
    if key.modifiers.modified() {
        return None;
    }
    match (key.key.as_str(), across) {
        ("left", true) | ("up", false) => Some(-1.),
        ("right", true) | ("down", false) => Some(1.),
        _ => None,
    }
}

/// How far a key scrolls a box that is this tall: to the side, and down.
pub fn rolled(key: &Keystroke, tall: f32) -> Option<(f32, f32)> {
    if key.modifiers.modified() {
        return None;
    }
    Some(match key.key.as_str() {
        "down" => (0., 40.),
        "up" => (0., -40.),
        "right" => (40., 0.),
        "left" => (-40., 0.),
        "pagedown" => (0., tall * 0.9),
        "pageup" => (0., -tall * 0.9),
        "home" => (0., f32::NEG_INFINITY),
        "end" => (0., f32::INFINITY),
        _ => return None,
    })
}

/// A box that scrolls, for whoever has no wheel. The Tab key comes to it only where there is more than it shows.
pub struct Rolls {
    pub scroll: ScrollHandle,
    pub focus: FocusHandle,
}

impl Rolls {
    pub fn new(cx: &mut App) -> Self {
        Self { scroll: ScrollHandle::new(), focus: cx.focus_handle() }
    }

    pub fn hold(&self, el: Stateful<Div>, c: &Colors) -> Stateful<Div> {
        let (scroll, ring, most) = (self.scroll.clone(), ui::ring_in(c), self.scroll.max_offset());
        let more = most.x > Pixels::ZERO || most.y > Pixels::ZERO;
        el.track_scroll(&self.scroll).track_focus(&self.focus.clone().tab_stop(more)).focus_visible(move |s| s.shadow(ring)).on_key_down(move |e, window, cx| {
            let Some((x, y)) = rolled(&e.keystroke, scroll.bounds().size.height.into()) else { return };
            let (at, most) = (scroll.offset(), scroll.max_offset());
            let to = |at: Pixels, by: f32, most: Pixels| gpui_kit::px((f32::from(at) - by).clamp(-f32::from(most).max(0.), 0.));
            scroll.set_offset(point(to(at.x, x, most.x), to(at.y, y, most.y)));
            window.refresh();
            cx.stop_propagation();
        })
    }
}

/// How wide something was when it was last laid out. What fits in a panel is asked of the panel and
/// never of the window.
#[derive(Clone, Default)]
pub struct Room(Rc<Cell<f32>>);

impl Room {
    pub fn width(&self) -> f32 {
        self.0.get()
    }

    /// Lay this in the box being measured. Whoever draws it is told when it changes.
    pub fn measure<V: 'static>(&self, cx: &Context<V>) -> impl IntoElement + use<V> {
        let (held, this) = (self.0.clone(), cx.entity().downgrade());
        canvas(
            move |bounds, window, cx| {
                let wide = f32::from(bounds.size.width) / crate::theme::scale();
                if (held.get() - wide).abs() > 0.5 {
                    held.set(wide);
                    let this = this.clone();
                    window.defer(cx, move |_, cx| {
                        let _ = this.update(cx, |_, cx| cx.notify());
                    });
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0()
    }
}

/// Copy, and say so.
pub fn copy(text: String, said: &str, cx: &mut App) {
    cx.write_to_clipboard(ClipboardItem::new_string(text));
    let said = said.to_string();
    crate::store::store(cx).update(cx, |s, cx| s.toast(crate::store::Tone::Success, &said, "", cx));
}

/// What to say of a call that failed.
pub fn why(error: &crate::net::ApiError) -> String {
    error.to_string()
}

/// Lay this under a list that grows. It says so when the reader comes near it.
pub fn foot<V: 'static>(cx: &Context<V>, reached: impl Fn(&mut V, &mut Context<V>) + 'static) -> Div {
    let this = cx.entity().downgrade();
    let reached = Rc::new(reached);
    div().relative().w_full().h(px(8.)).child(
        canvas(
            move |bounds, window, cx| {
                if bounds.top() < window.content_mask().bounds.bottom() + px(120.) {
                    let (this, reached) = (this.clone(), reached.clone());
                    window.defer(cx, move |_, cx| {
                        let _ = this.update(cx, |this, cx| reached(this, cx));
                    });
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0(),
    )
}

/// Ask for one line of text.
pub fn prompt(title: impl Into<SharedString>, value: &str, verb: &'static str, window: &mut Window, cx: &mut App, done: impl Fn(String, &mut Window, &mut App) + 'static) {
    let title = title.into();
    let input = cx.new(|cx| gpui_kit::component::input::InputState::new(window, cx).default_value(value.to_string()));
    let line = input.clone();
    let submit: Then = Rc::new(move |window, cx| {
        let value = line.read(cx).value().trim().to_string();
        if !value.is_empty() {
            float::close(window, cx);
            done(value, window, cx);
        }
    });
    let (line, enter) = (input.clone(), submit.clone());
    float::dialog(
        420.,
        Some(enter),
        move |_, cx| {
            let submit = submit.clone();
            let c = colors(cx);
            sheet(i!("pencil-line"), c.tint, title.clone(), &c)
                .child(ui::Input::new(&line))
                .child(keys(button("submit", verb).look(Look::Primary).dim(Dim::Md).on_click(move |_, window, cx| submit(window, cx))))
                .into_any_element()
        },
        window,
        cx,
    );
    // Opening takes the caret for the panel; this hands it on to the line in it.
    input.update(cx, |i, cx| i.focus(window, cx));
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_line_and_a_box_hear_only_the_arrows_that_are_theirs() {
        let key = |chord: &'static str| Keystroke::parse(chord).unwrap();
        assert_eq!([slid(&key("left"), true), slid(&key("down"), false), slid(&key("down"), true), slid(&key("alt-left"), true)], [Some(-1.), Some(1.), None, None]);
        assert_eq!((rolled(&key("pagedown"), 100.), rolled(&key("up"), 100.)), (Some((0., 90.)), Some((0., -40.))));
        assert!(["space", "shift-down", "a"].into_iter().all(|chord| rolled(&key(chord), 100.).is_none()));
    }
}
