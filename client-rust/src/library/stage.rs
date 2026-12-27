//! One file of the library, looked at: a picture that is zoomed and dragged about, a text that is
//! drawn or read as it is written, and whatever else a file can be shown as.

use super::shelf::{Record, TEXT_MOST};
use crate::{
    i,
    ide::{
        parts::copy,
        preview::{Kind, Preview},
    },
    theme::{Colors, MONO, colors, px, scale},
    ui::{Dim, Look, button, col, icon, key, row, segmented},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{cell::Cell, rc::Rc, sync::Arc};

const LEAST: f32 = 0.05;
const MOST: f32 = 16.;

pub struct Stage {
    pub record: Record,
    preview: Option<Entity<Preview>>,
    source: bool,
    wrap: bool,
    /// A size the reader chose. Without one a picture fits.
    zoom: Option<f32>,
    pan: Point<f32>,
    ground: usize,
    room: Rc<Cell<Size<f32>>>,
    drag: Option<(Point<Pixels>, Point<f32>)>,
    /// How big the picture is by itself.
    whole: Option<(f32, f32)>,
}

/// How big a picture is drawn when nobody chose: never more than itself, with a margin round it.
fn fitting(whole: (f32, f32), room: Size<f32>) -> f32 {
    if room.width <= 0. { 1. } else { ((room.width - 32.) / whole.0).min((room.height - 32.) / whole.1).clamp(LEAST, 1.) }
}

impl Stage {
    pub fn new(record: Record, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let preview = record.viewer().map(|kind| {
            let made = cx.new(|cx| Preview::of(format!("/api/files/{}/content", record.id), record.name.clone(), kind, window, cx));
            cx.observe(&made, |_, _, cx| cx.notify()).detach();
            made
        });
        let wrap = record.viewer() == Some(Kind::Markdown);
        Self { record, preview, source: false, wrap, zoom: None, pan: point(0., 0.), ground: 0, room: Rc::default(), drag: None, whole: None }
    }

    fn scale(&self) -> f32 {
        self.zoom.unwrap_or_else(|| self.whole.map_or(1., |w| fitting(w, self.room.get())))
    }

    fn zoom_to(&mut self, to: Option<f32>, cx: &mut Context<Self>) {
        self.zoom = to.map(|z| z.clamp(LEAST, MOST));
        if to.is_none() {
            self.pan = point(0., 0.);
        }
        cx.notify();
    }

    fn zoom_by(&mut self, by: f32, cx: &mut Context<Self>) {
        self.zoom_to(Some(self.scale() * by), cx);
    }

    /// The keys of a picture. The answer is whether it was one of them.
    pub fn pressed(&mut self, typed: &str, cx: &mut Context<Self>) -> bool {
        if self.whole.is_none() {
            return false;
        }
        match typed {
            "+" | "=" => self.zoom_by(1.25, cx),
            "-" | "_" => self.zoom_by(0.8, cx),
            "0" => self.zoom_to(None, cx),
            "1" => self.zoom_to(Some(1.), cx),
            _ => return false,
        }
        true
    }

    fn bar(c: &Colors) -> Div {
        row().w_full().flex_shrink_0().flex_wrap().min_h(px(36.)).px(px(8.)).py(px(4.)).gap(px(4.)).border_b_1().border_color(c.border).text_size(px(13.)).text_color(c.muted_fg)
    }

    fn read_as(&mut self, source: bool, wrap: bool, window: &mut Window, cx: &mut Context<Self>) {
        (self.source, self.wrap) = (source, wrap);
        if let Some(preview) = &self.preview {
            preview.update(cx, |p, cx| p.as_source(source, wrap, window, cx));
        }
        cx.notify();
    }

    fn picture(&mut self, image: Arc<Image>, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if self.whole.is_none() {
            self.whole = image.clone().get_render_image(window, cx).map(|drawn| drawn.size(0)).map(|s| (s.width.0 as f32, s.height.0 as f32));
        }
        let (room, k, this) = (self.room.clone(), self.scale(), cx.entity().downgrade());
        let (w, h) = self.whole.unwrap_or((0., 0.));
        let at = self.room.get();
        let bar = Self::bar(c)
            .child(key("smaller", i!("minus"), "Zoom out (\u{2212})").dim(Dim::Sm).on_click(cx.listener(|this, _, _, cx| this.zoom_by(0.8, cx))))
            .child(button("actual", format!("{:.0}%", k * 100.)).look(Look::Ghost).dim(Dim::Sm).w(px(56.)).tip("Actual size (1)").on_click(cx.listener(|this, _, _, cx| this.zoom_to(Some(1.), cx))))
            .child(key("larger", i!("plus"), "Zoom in (+)").dim(Dim::Sm).on_click(cx.listener(|this, _, _, cx| this.zoom_by(1.25, cx))))
            .child(key("fit", i!("shrink"), "Fit to the window (0)").dim(Dim::Sm).look(if self.zoom.is_none() { Look::Secondary } else { Look::Ghost }).on_click(cx.listener(|this, _, _, cx| this.zoom_to(None, cx))))
            .child(div().mx(px(4.)).h(px(16.)).w(gpui_kit::px(1.)).bg(c.border))
            .child(segmented("ground", ["Grid", "Light", "Dark"], self.ground, move |n, _, cx| {
                let _ = this.update(cx, |this, cx| {
                    this.ground = n;
                    cx.notify();
                });
            }))
            .child(div().flex_1())
            .when(self.whole.is_some(), |d| d.child(format!("{w} \u{d7} {h} px")));
        let this = cx.entity().downgrade();
        col()
            .size_full()
            .min_h_0()
            .child(bar)
            .child(
                div()
                    .id("picture")
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .overflow_hidden()
                    .cursor(if self.drag.is_some() { CursorStyle::ClosedHand } else { CursorStyle::OpenHand })
                    .map(|d| match self.ground {
                        0 => d.child(div().absolute().inset_0().bg(checkerboard(c.muted, 8. * scale()))),
                        1 => d.bg(white()),
                        _ => d.bg(rgb(0x0a0a0a)),
                    })
                    .child(
                        canvas(
                            move |bounds, window, cx| {
                                let now = size(f32::from(bounds.size.width) / scale(), f32::from(bounds.size.height) / scale());
                                if room.replace(now) != now {
                                    window.defer(cx, move |_, cx| {
                                        let _ = this.update(cx, |_, cx| cx.notify());
                                    });
                                }
                            },
                            |_, _, _, _| {},
                        )
                        .absolute()
                        .inset_0(),
                    )
                    .child(img(image).absolute().left(px((at.width - w * k) / 2. + self.pan.x)).top(px((at.height - h * k) / 2. + self.pan.y)).w(px(w * k)).h(px(h * k)).object_fit(ObjectFit::Fill))
                    .on_scroll(cx.listener(|this, e: &ScrollEvent, _, cx| {
                        cx.stop_propagation();
                        this.zoom_by(1.0015f32.powf(f32::from(e.delta.pixel_delta(gpui_kit::px(20.)).y)), cx);
                    }))
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, e: &MouseDownEvent, _, cx| {
                        if e.click_count == 2 {
                            this.zoom_to(this.zoom.is_none().then_some(1.), cx);
                        }
                        this.drag = Some((e.position, this.pan));
                        cx.notify();
                    }))
                    .on_mouse_move(cx.listener(|this, e: &MouseMoveEvent, _, cx| {
                        if e.pressed_button != Some(MouseButton::Left) {
                            this.drag = None;
                        }
                        if let Some((from, pan)) = this.drag {
                            this.pan = point(pan.x + f32::from(e.position.x - from.x) / scale(), pan.y + f32::from(e.position.y - from.y) / scale());
                            cx.notify();
                        }
                    }))
                    .on_mouse_up(MouseButton::Left, cx.listener(|this, _, _, cx| {
                        this.drag = None;
                        cx.notify();
                    })),
            )
            .into_any_element()
    }

    fn words(&mut self, kind: Kind, preview: Entity<Preview>, text: &str, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let drawn = matches!(kind, Kind::Markdown | Kind::Csv) || kind == Kind::Html && (crate::platform::IS_WEB || cfg!(target_os = "android"));
        let (source, wrap, this) = (self.source || !drawn, self.wrap, cx.entity().downgrade());
        let count = text.split('\n').count();
        let end = crate::ide::preview::ending(&self.record.name);
        let named = if end.is_empty() || end == self.record.name.to_lowercase() { String::new() } else { format!(" \u{b7} {end}") };
        let taken = text.to_string();
        let bar = Self::bar(c)
            .when(drawn, |d| {
                d.child(segmented("drawn", [if kind == Kind::Csv { "Table" } else { "Rendered" }, "Source"], source as usize, move |n, window, cx| {
                    let _ = this.update(cx, |this, cx| this.read_as(n == 1, this.wrap, window, cx));
                }))
            })
            .when(source, |d| {
                d.child(key("wrap", i!("text-wrap"), if wrap { "Don\u{2019}t wrap lines" } else { "Wrap long lines" }).dim(Dim::Sm).look(if wrap { Look::Secondary } else { Look::Ghost }).on_click(cx.listener(move |this, _, window, cx| this.read_as(this.source, !wrap, window, cx))))
            })
            .child(key("copy-text", i!("copy"), "Copy the text").dim(Dim::Sm).on_click(move |_, _, cx| copy(taken.clone(), "Copied", cx)))
            .child(div().flex_1())
            .child(format!("{count} {}{named}", if count == 1 { "line" } else { "lines" }));
        col().size_full().min_h_0().child(bar).child(div().flex_1().min_h_0().w_full().font_family(if source { MONO } else { crate::theme::FONT }).child(preview)).into_any_element()
    }
}

impl Render for Stage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let Some(preview) = self.preview.clone() else {
            let words = if self.record.size > TEXT_MOST && self.record.is_text() { "Too large to preview" } else { "No preview for this kind of file" };
            return col().size_full().items_center().justify_center().gap(px(8.)).p(px(24.)).text_size(px(14.)).text_color(c.muted_fg).child(icon(self.record.glyph(), 64., c.muted_fg)).child(words).into_any_element();
        };
        let (picture, text) = {
            let held = preview.read(cx);
            (held.picture(), held.words().map(String::from))
        };
        let kind = self.record.viewer().unwrap_or(Kind::Text);
        match (picture, text) {
            (Some(image), _) => self.picture(image, &c, window, cx),
            (_, Some(text)) => self.words(kind, preview, &text, &c, cx),
            _ if kind == Kind::Audio && (crate::platform::IS_WEB || cfg!(target_os = "android")) => col().size_full().items_center().justify_center().gap(px(24.)).p(px(24.)).child(icon(self.record.glyph(), 64., c.muted_fg)).child(div().text_size(px(14.)).text_color(c.muted_fg).child(self.record.name.clone())).child(div().w_full().max_w(px(576.)).h(px(54.)).child(preview)).into_any_element(),
            _ => div().size_full().child(preview).into_any_element(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_picture_fits_with_a_margin_and_is_never_blown_up() {
        assert_eq!(fitting((1000., 500.), size(532., 532.)), 0.5);
        assert_eq!(fitting((10., 10.), size(532., 532.)), 1.);
        assert_eq!(fitting((10., 10.), size(0., 0.)), 1.);
        assert_eq!(fitting((100., 100.), size(20., 20.)), LEAST);
    }
}
