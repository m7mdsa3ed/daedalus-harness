//! One file of the library, looked at: a picture that is zoomed and dragged about, a text that is
//! drawn or read as it is written, and whatever else a file can be shown as.

use super::shelf::{Record, TEXT_MOST};
use crate::{
    i,
    ide::{
        parts::copy,
        preview::{Kind, Preview},
    },
    theme::{Colors, MONO, colors, px},
    ui::{Dim, Look, col, icon, key, row, segmented},
    zoom::{Zoom, bar},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

pub struct Stage {
    pub record: Record,
    preview: Option<Entity<Preview>>,
    source: bool,
    wrap: bool,
    picture: Option<Entity<Zoom>>,
}

impl Stage {
    pub fn new(record: Record, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let preview = record.viewer().map(|kind| {
            let made = cx.new(|cx| Preview::of(format!("/api/files/{}/content", record.id), record.name.clone(), kind, window, cx));
            cx.observe(&made, |_, _, cx| cx.notify()).detach();
            made
        });
        let wrap = record.viewer() == Some(Kind::Markdown);
        Self { record, preview, source: false, wrap, picture: None }
    }

    /// The keys of a picture. The answer is whether it was one of them.
    pub fn pressed(&mut self, typed: &str, cx: &mut Context<Self>) -> bool {
        self.picture.clone().is_some_and(|picture| picture.update(cx, |picture, cx| picture.pressed(typed, cx)))
    }

    fn read_as(&mut self, source: bool, wrap: bool, window: &mut Window, cx: &mut Context<Self>) {
        (self.source, self.wrap) = (source, wrap);
        if let Some(preview) = &self.preview {
            preview.update(cx, |p, cx| p.as_source(source, wrap, window, cx));
        }
        cx.notify();
    }

    fn words(&mut self, kind: Kind, preview: Entity<Preview>, text: &str, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let drawn = matches!(kind, Kind::Markdown | Kind::Csv) || kind == Kind::Html && (crate::platform::IS_WEB || cfg!(target_os = "android"));
        let (source, wrap, this) = (self.source || !drawn, self.wrap, cx.entity().downgrade());
        let count = text.split('\n').count();
        let end = crate::ide::preview::ending(&self.record.name);
        let named = if end.is_empty() || end == self.record.name.to_lowercase() { String::new() } else { format!(" \u{b7} {end}") };
        let taken = text.to_string();
        let bar = bar(c)
            .border_b_1()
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
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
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
            (Some(image), _) => self.picture.get_or_insert_with(|| cx.new(|_| Zoom::new(image.into()))).clone().into_any_element(),
            (_, Some(text)) => self.words(kind, preview, &text, &c, cx),
            _ if kind == Kind::Audio && (crate::platform::IS_WEB || cfg!(target_os = "android")) => col().size_full().items_center().justify_center().gap(px(24.)).p(px(24.)).child(icon(self.record.glyph(), 64., c.muted_fg)).child(div().text_size(px(14.)).text_color(c.muted_fg).child(self.record.name.clone())).child(div().w_full().max_w(px(576.)).h(px(54.)).child(preview)).into_any_element(),
            _ => div().size_full().child(preview).into_any_element(),
        }
    }
}

