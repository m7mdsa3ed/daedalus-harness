//! A dialog whose own controls open menus. `float` has one panel at a time, so what a menu is opened
//! from inside stands on this layer, under it. One sheet may lead to another, which lies over it.

use crate::{
    i,
    motion::{self, Clock, DIM, Feel, Moving, OPEN, Outline, SHUT},
    theme::{Colors, colors, px},
    ui::{self, col, key, row},
};
use gpui_kit::{base::FocusTrapElement as _, component::input, prelude::FluentBuilder as _, *};
use std::{cell::Cell, rc::Rc};

type Act = Rc<dyn Fn(&mut Window, &mut App)>;

struct Sheet {
    id: u64,
    view: AnyView,
    width: f32,
    /// What a press outside, the cross and Escape do. It closes the sheet itself, or does not.
    leave: Act,
    focus: FocusHandle,
    back: Option<FocusHandle>,
    from: Bounds<Pixels>,
    outline: Outline,
    /// It has been put where it comes from, which on a phone depends on how tall it is.
    placed: bool,
    veil: Moving,
    dim: Moving,
    ink: Moving,
    clock: Clock,
    height: Rc<Cell<Option<f32>>>,
    closing: bool,
}

#[derive(Default)]
pub struct Sheets {
    open: Vec<Sheet>,
    next: u64,
}

struct Host(Entity<Sheets>);
impl Global for Host {}

pub fn init(cx: &mut App) -> Entity<Sheets> {
    let host = cx.new(|_| Sheets::default());
    cx.set_global(Host(host.clone()));
    host
}

fn with<R>(cx: &mut App, f: impl FnOnce(&mut Sheets, &mut Context<Sheets>) -> R) -> Option<R> {
    let host = cx.try_global::<Host>()?.0.clone();
    Some(host.update(cx, f))
}

/// Open one. It grows out of the pointer, and on a phone it comes up from the foot of the screen. What it is given back is what closes it.
pub fn open(width: f32, view: AnyView, leave: impl Fn(&mut Window, &mut App) + 'static, window: &mut Window, cx: &mut App) -> u64 {
    let from = Bounds::centered_at(window.mouse_position(), size(gpui_kit::px(28.), gpui_kit::px(28.)));
    let back = window.focused(cx);
    let focus = cx.focus_handle();
    window.focus(&focus, cx);
    with(cx, |s, cx| {
        s.next += 1;
        let id = s.next;
        s.open.push(Sheet { id, view, width, leave: Rc::new(leave), focus, back, from, outline: Outline::new(from), placed: false, veil: Moving::between(0., 1.), dim: Moving::between(0., 1.), ink: Moving::between(0., 1.), clock: Clock::default(), height: Rc::new(Cell::new(None)), closing: false });
        cx.notify();
        id
    })
    .unwrap_or(0)
}

pub fn close(id: u64, window: &mut Window, cx: &mut App) {
    let left = with(cx, |s, cx| {
        let sheet = s.open.iter_mut().find(|s| s.id == id && !s.closing)?;
        (sheet.closing, sheet.veil.to, sheet.dim.to, sheet.ink.to) = (true, 0., 0., 0.);
        let left = (sheet.back.clone(), sheet.focus.clone());
        cx.notify();
        Some(left)
    });
    let Some(Some((back, own))) = left else { return };
    match back.filter(|back| back.is_rendered(window)) {
        Some(back) => window.focus(&back, cx),
        // What it was opened from is gone. Free, the Tab key starts over; left here, it would reach nobody.
        None if own.contains_focused(window, cx) => window.blur(cx),
        None => {}
    }
}

/// Whether there is one that is not on its way out.
#[cfg(any(target_family = "wasm", target_os = "android"))]
pub fn open_now(cx: &App) -> bool {
    cx.try_global::<Host>().is_some_and(|host| host.0.read(cx).open.iter().any(|s| !s.closing))
}

/// Ask the one on top to go, as Escape does.
pub fn leave(window: &mut Window, cx: &mut App) {
    if let Some(Some(act)) = with(cx, |s, _| s.open.iter().rev().find(|s| !s.closing).map(|s| s.leave.clone())) {
        window.defer(cx, move |window, cx| act(window, cx));
    }
}

/// How tall one may be before its middle scrolls.
pub fn cap(tall: bool, window: &Window) -> Pixels {
    let high = f32::from(crate::platform::room(window).height) - crate::platform::covered(window).0;
    gpui_kit::px((high * if tall { 0.92 } else { 0.85 }).min(high - 32.))
}

/// The furniture of one: a head with the cross at its end, a middle that scrolls, and a foot.
pub fn frame(id: &'static str, tall: bool, head: impl IntoElement, body: impl IntoElement, foot: Option<AnyElement>, c: &Colors, window: &Window) -> Div {
    framed(id, tall, None, head, body, foot, c, window)
}

/// The same, for one that has to know how far its middle has scrolled.
#[allow(clippy::too_many_arguments)]
pub fn framed(id: &'static str, tall: bool, scroll: Option<&ScrollHandle>, head: impl IntoElement, body: impl IntoElement, foot: Option<AnyElement>, c: &Colors, window: &Window) -> Div {
    let side = px(if ui::narrow() { 16. } else { 24. });
    col()
        .w_full()
        .max_h(cap(tall, window))
        .child(row().flex_shrink_0().w_full().items_start().pl(side).pr(px(14.)).py(px(14.)).gap(px(8.)).border_b_1().border_color(c.border).child(div().flex_1().min_w_0().child(head)).child(key("sheet-close", i!("x"), "Close").on_click(|_, window, cx| leave(window, cx))))
        .child(div().id(id).w_full().flex_shrink_1().min_h_0().overflow_y_scroll().when_some(scroll, |d, at| d.track_scroll(at)).child(body))
        .when_some(foot, |d, foot| d.child(row().flex_shrink_0().w_full().px(side).py(px(12.)).gap(px(8.)).justify_end().border_t_1().border_color(c.border).child(foot)))
}

/// What a head says when it is only words.
pub fn title(name: impl Into<SharedString>, detail: impl Into<SharedString>, c: &Colors) -> Div {
    let detail: SharedString = detail.into();
    col()
        .py(px(3.))
        .gap(px(3.))
        .child(div().text_size(px(16.)).line_height(px(22.)).font_weight(FontWeight::SEMIBOLD).child(name.into()))
        .when(!detail.is_empty(), |d| d.child(div().text_size(px(13.)).line_height(px(19.)).text_color(c.muted_fg).child(detail)))
}

impl Render for Sheets {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let raw = gpui_kit::px;
        let view = crate::platform::room(window);
        let (vw, vh) = (f32::from(view.width), f32::from(view.height));
        let bar = crate::platform::covered(window).0;
        let edge = if ui::narrow() { 8. } else { 16. };
        self.open.retain(|s| !(s.closing && s.veil.at < 0.02 && s.dim.at < 0.02));
        #[cfg(target_os = "android")]
        crate::droid::panels::cover(crate::droid::panels::Over::Sheet, !self.open.is_empty());
        let mut layers: Vec<AnyElement> = Vec::new();
        for sheet in &mut self.open {
            let width = (sheet.width * crate::theme::scale()).min(vw - edge * 2.);
            let seconds = sheet.clock.tick();
            if let Some(height) = sheet.height.get() {
                // A phone's stands at the foot of the screen, under the thumb.
                let top = (if ui::narrow() { vh - height - edge } else { (bar + vh - height) / 2. }).max(bar + edge);
                let left = (vw - width) / 2.;
                let from = if ui::narrow() { [left, vh, width, height] } else { motion::frame_of(sheet.from) };
                if !std::mem::replace(&mut sheet.placed, true) {
                    sheet.outline.go(from, 0., motion::AT_ONCE);
                }
                let end = if sheet.closing { from } else { [left, top, width, height] };
                sheet.outline.go(motion::whole(end, window), seconds, if sheet.closing { SHUT } else { OPEN });
                sheet.dim.step(seconds, if sheet.closing { Feel(0.24, 1.) } else { DIM }, 0.01);
                sheet.veil.step(seconds, if sheet.closing { Feel(0.24, 1.) } else { Feel(0.12, 1.) }, 0.01);
                sheet.ink.step(seconds, if sheet.closing { Feel(0.12, 1.) } else { Feel(0.3, 1.) }, 0.01);
            }
            if sheet.height.get().is_none() || !sheet.outline.resting() || ![&sheet.veil, &sheet.dim, &sheet.ink].into_iter().all(Moving::resting) {
                window.request_animation_frame();
            } else {
                sheet.clock.stop();
            }
            let [x, y, w, h] = sheet.outline.at();
            let (veil, dim, ink) = (sheet.veil.at.clamp(0., 1.), sheet.dim.at.clamp(0., 1.), sheet.ink.at.clamp(0., 1.));
            let known = sheet.height.clone();
            let measure = canvas(move |bounds, window, _| {
                let height = f32::from(bounds.size.height);
                if known.get().is_none_or(|h| (h - height).abs() > 0.4) {
                    known.set(Some(height));
                    window.request_animation_frame();
                }
            }, |_, _, _, _| {});
            layers.push(
                div()
                    .absolute()
                    .inset_0()
                    .child(ui::haze(dim))
                    .child(div().absolute().inset_0().bg(c.scrim.opacity(dim * if c.dark { 0.5 } else { 0.22 })))
                    .when(!sheet.closing, |d| {
                        let away = |_: &MouseDownEvent, window: &mut Window, cx: &mut App| {
                            cx.stop_propagation();
                            leave(window, cx)
                        };
                        d.child(div().id(("sheet-back", sheet.id)).absolute().inset_0().occlude().on_mouse_down(MouseButton::Left, away))
                    })
                    .child(
                        div()
                            .id(("sheet", sheet.id))
                            .role(Role::Dialog)
                            .key_context("Sheet")
                            .on_key_down(|event: &KeyDownEvent, window, cx| {
                                if event.keystroke.key == "escape" {
                                    cx.stop_propagation();
                                    leave(window, cx);
                                }
                            })
                            // After what is being written in has had its say: that may be all Escape is for.
                            .on_action(|_: &input::Escape, window: &mut Window, cx: &mut App| {
                                cx.stop_propagation();
                                leave(window, cx);
                            })
                            .absolute()
                            .left(raw(x))
                            .top(raw(y))
                            .w(raw(w))
                            .h(raw(h))
                            .when(!sheet.closing, |d| d.occlude())
                            .rounded(px(22.))
                            .border_1()
                            .border_color(c.rim)
                            .bg(c.popover)
                            .shadow(ui::shadow_float(&c))
                            .opacity(veil)
                            .overflow_hidden()
                            .child(div().absolute().top_0().left(raw((w - width) / 2.)).w(raw(width - 2.)).opacity(ink).child(measure.absolute().inset_0()).child(sheet.view.clone()))
                            // The Tab key goes round in it for as long as it is open.
                            .focus_trap(("sheet", sheet.id), &sheet.focus),
                    )
                    .into_any_element(),
            );
        }
        div().absolute().inset_0().children(layers)
    }
}
