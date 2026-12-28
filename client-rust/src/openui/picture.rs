//! The pictures of a generated view: one, or several looked at one at a time.
//!
//! An address the model wrote can carry whatever the thread has read, so a remote picture is asked for only when
//! the reader presses its card. One that came inside the answer asks nobody and is drawn at once.

use super::{list, text};
use crate::{
    chips::press,
    i, net, platform,
    theme::{Colors, colors, px},
    ui::{self, Dim, Look, button, col, icon, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;
use std::{io::Cursor, sync::Arc};

/// How tall a picture is drawn at most.
const TALL: f32 = 384.;
/// How many bytes one inside the answer may have: what `net::picture` takes from outside.
const MOST: usize = 2_000_000;
/// The longest side that is decoded. A small file can say it is far larger than there is memory for.
const SIDE: u32 = 8_192;
/// How long a picture that is still being written has to stand still before it is decoded.
const SETTLE: u64 = 250;

/// What an address is good for.
#[derive(Clone, Debug, PartialEq)]
enum Source {
    Inline,
    /// The address as it is asked for, and the host the reader is told.
    Remote { url: String, host: String },
    Refused,
}

/// What follows the comma of a picture written out in its address, of a kind that is drawn.
fn body(src: &str) -> Option<&str> {
    let (head, body) = src.trim().split_once(',')?;
    let head = head.to_ascii_lowercase();
    let kind = head.strip_prefix("data:image/")?.strip_suffix(";base64")?;
    matches!(kind, "png" | "jpeg" | "jpg" | "gif" | "webp").then_some(body)
}

fn read(src: &str) -> Source {
    if body(src).is_some() {
        return Source::Inline;
    }
    // A name and a password in it would be sent along, and make another host look like the one that is asked.
    let url = reqwest::Url::parse(src.trim()).ok().filter(|u| matches!(u.scheme(), "http" | "https") && u.username().is_empty() && u.password().is_none());
    let Some((url, host)) = url.and_then(|u| Some((u.to_string(), u.host_str().map(|h| u.port().map_or_else(|| h.to_string(), |p| format!("{h}:{p}")))?))) else { return Source::Refused };
    Source::Remote { url, host }
}

fn decode64(body: &[u8]) -> Option<Vec<u8>> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.decode(body).ok()
}

/// The bytes of a picture inside the answer, unless there are too many.
fn inline(src: &str) -> Option<Vec<u8>> {
    body(src).filter(|b| b.len() / 4 * 3 <= MOST).and_then(|b| decode64(b.as_bytes()))
}

/// How large a picture says it is.
fn shape(bytes: &[u8]) -> Option<(u32, u32)> {
    let size = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?.into_dimensions().ok()?;
    ((1..=SIDE).contains(&size.0) && (1..=SIDE).contains(&size.1)).then_some(size)
}

/// The same from the start of one inside the answer, so that its place is kept while the rest is decoded.
fn room(src: &str) -> Option<(u32, u32)> {
    let body = body(src)?.as_bytes();
    shape(&decode64(&body[..body.len().min(65_536) / 4 * 4])?)
}

/// A picture of a kind that is drawn, by what it is and not by what it is said to be.
fn known(bytes: Vec<u8>) -> Option<Arc<Image>> {
    shape(&bytes)?;
    ui::image_of("", bytes).filter(|i| matches!(i.format, ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::Gif | ImageFormat::Webp))
}

enum Stage {
    /// Nothing was asked for yet.
    Still,
    Loading,
    Shown(Arc<RenderImage>),
    Failed,
}

struct Slide {
    src: String,
    source: Source,
    alt: String,
    caption: String,
    room: Option<(u32, u32)>,
    stage: Stage,
    /// Gone with the slide, so what comes late is never drawn for another address.
    work: Option<Task<()>>,
}

impl Slide {
    fn new(src: &str) -> Self {
        Self { src: src.into(), source: read(src), alt: String::new(), caption: String::new(), room: room(src), stage: Stage::Still, work: None }
    }

    fn let_go(self, cx: &mut App) {
        if let Stage::Shown(image) = self.stage {
            cx.drop_image(image, None);
        }
    }
}

struct Pictures {
    slides: Vec<Slide>,
    at: usize,
}

/// The pictures of one `Image`. What was loaded, and which one is up, are kept with the element.
pub fn draw(v: &Value, path: &str, streaming: bool, window: &mut Window, cx: &mut App) -> AnyElement {
    let view = window.use_keyed_state(SharedString::from(format!("{path}-picture")), cx, |_, cx| Pictures::new(cx));
    view.update(cx, |view, cx| view.take(v, streaming, cx));
    view.into_any_element()
}

impl Pictures {
    fn new(cx: &mut Context<Self>) -> Self {
        cx.on_release(|this: &mut Self, cx| this.slides.drain(..).for_each(|s| s.let_go(cx))).detach();
        Self { slides: Vec::new(), at: 0 }
    }

    /// What the program says now. A slide whose address is still the same keeps what it has.
    fn take(&mut self, v: &Value, streaming: bool, cx: &mut Context<Self>) {
        let named = |image: &&Value| image["src"].as_str().is_some_and(|s| !s.trim().is_empty());
        let mut given: Vec<&Value> = list(v, "images").iter().filter(named).collect();
        if given.is_empty() {
            given.extend(Some(v).filter(named));
        }
        while self.slides.len() > given.len() {
            self.slides.pop().into_iter().for_each(|s| s.let_go(cx));
        }
        for (n, image) in given.iter().enumerate() {
            let src = image["src"].as_str().unwrap_or_default();
            if n == self.slides.len() {
                self.slides.push(Slide::new(src));
            } else if self.slides[n].src != src {
                std::mem::replace(&mut self.slides[n], Slide::new(src)).let_go(cx);
            }
            self.slides[n].alt = Some(text(image, "alt")).filter(|t| !t.trim().is_empty()).unwrap_or("Image".into());
            self.slides[n].caption = text(image, "caption");
        }
        self.at = self.at.min(self.slides.len().saturating_sub(1));
        if self.slides.get(self.at).is_some_and(|s| s.source == Source::Inline && matches!(s.stage, Stage::Still)) {
            self.load(self.at, if streaming { SETTLE } else { 0 }, cx);
        }
    }

    /// Fetch what is remote, and decode it away from the thread that draws.
    fn load(&mut self, n: usize, after: u64, cx: &mut Context<Self>) {
        let renderer = cx.svg_renderer();
        let Some(slide) = self.slides.get_mut(n) else { return };
        let (source, src) = (slide.source.clone(), slide.src.clone());
        if source == Source::Refused {
            return;
        }
        slide.stage = Stage::Loading;
        slide.work = Some(cx.spawn(async move |this, cx| {
            if after > 0 {
                platform::sleep(after, cx).await;
            }
            let fetched = match source {
                // It carries nothing of the harness: no token, and no header of ours.
                Source::Remote { url, .. } => net::picture(url).await.map(|(_, bytes)| bytes),
                _ => None,
            };
            let made = cx.background_executor().spawn(async move {
                // A remote address has no bytes of its own, so one that did not come stays nothing.
                let image = known(fetched.or_else(|| inline(&src))?)?;
                image.to_image_data(renderer).ok().filter(|i| i.frame_count() > 0)
            });
            let made = made.await;
            let _ = this.update(cx, |this, cx| {
                if let Some(slide) = this.slides.get_mut(n) {
                    slide.stage = made.map_or(Stage::Failed, Stage::Shown);
                    cx.notify();
                }
            });
        }));
    }

    fn turn(&mut self, to: usize, cx: &mut Context<Self>) {
        self.at = to;
        cx.notify();
    }

    fn slide(&self, slide: &Slide, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let (at, alt) = (self.at, slide.alt.clone());
        match (&slide.stage, &slide.source) {
            (Stage::Shown(image), _) => {
                let size = image.size(0);
                // It has a name of its own because one that moves counts its frames by it.
                let picture = img(image.clone()).id(("shown", at)).role(Role::Image).aria_label(alt).absolute().inset_0().size_full().rounded(px(12.)).object_fit(ObjectFit::Contain);
                frame((size.width.0.max(1) as u32, size.height.0.max(1) as u32), picture, c).into_any_element()
            }
            (Stage::Failed, source) => {
                let card = card(icon(i!("image-off"), 18., c.muted_fg), alt, "The image couldn't be loaded.".into(), c);
                match source {
                    Source::Remote { url, .. } => {
                        let url = url.clone();
                        card.child(button("browser", "Open in browser").look(Look::Outline).on_click(move |_, _, cx| cx.open_url(&url))).into_any_element()
                    }
                    _ => card.into_any_element(),
                }
            }
            (Stage::Loading, Source::Remote { host, .. }) => card(ui::spinner(18., c.muted_fg), alt, format!("Loading image from {host}"), c).into_any_element(),
            (Stage::Still, Source::Remote { host, .. }) => {
                let says = format!("Load image from {host}");
                let name = format!("{says}: {alt}");
                press::stop(card(icon(i!("image"), 18., c.muted_fg), alt, says, c).id(("load", at)), c)
                    .role(Role::Button)
                    .aria_label(name)
                    .cursor_pointer()
                    .hover(|s| s.bg(c.hover))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.load(at, 0, cx);
                        cx.notify();
                    }))
                    .into_any_element()
            }
            (_, Source::Inline) => match slide.room {
                Some(size) => frame(size, row().absolute().inset_0().justify_center().child(ui::spinner(18., c.muted_fg)), c).into_any_element(),
                None => card(ui::spinner(18., c.muted_fg), alt, "Loading image".into(), c).into_any_element(),
            },
            (_, Source::Refused) => card(icon(i!("image-off"), 18., c.muted_fg), alt, String::new(), c).into_any_element(),
        }
    }
}

/// What stands where a picture is not.
fn card(mark: impl IntoElement, alt: String, says: String, c: &Colors) -> Div {
    row().w_full().px(px(14.)).py(px(10.)).gap(px(10.)).rounded(px(12.)).bg(c.well).child(mark).child(
        col()
            .flex_1()
            .min_w_0()
            .gap(px(2.))
            .child(div().text_size(px(14.)).child(alt))
            .when(!says.is_empty(), |d| d.child(div().text_size(px(12.5)).text_color(c.muted_fg).child(says))),
    )
}

fn frame((width, height): (u32, u32), inside: impl IntoElement, c: &Colors) -> Div {
    col().w_full().items_center().child(ui::frame((width as f32, height as f32), TALL, div().rounded(px(12.)).bg(c.well).child(inside)))
}

impl Render for Pictures {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let (at, count) = (self.at, self.slides.len());
        let Some(slide) = self.slides.get(at) else { return Empty.into_any_element() };
        let caption = slide.caption.clone();
        let picture = self.slide(slide, &c, cx);
        col()
            .w_full()
            .gap(px(6.))
            // Over the picture, so that the keys stay under the pointer when the next one is of another height.
            .when(count > 1, |d| {
                d.child(
                    row()
                        .w_full()
                        .justify_end()
                        .gap(px(4.))
                        .child(key("before", i!("chevron-left"), "Previous image").dim(Dim::Sm).disabled(at == 0).on_click(cx.listener(move |this, _, _, cx| this.turn(at.saturating_sub(1), cx))))
                        .child(div().id("count").role(Role::Status).aria_label(format!("Image {} of {count}", at + 1)).text_size(px(12.5)).text_color(c.muted_fg).child(format!("{} / {count}", at + 1)))
                        .child(key("after", i!("chevron-right"), "Next image").dim(Dim::Sm).disabled(at + 1 >= count).on_click(cx.listener(move |this, _, _, cx| this.turn(at + 1, cx)))),
                )
            })
            .child(picture)
            .when(!caption.is_empty(), |d| d.child(div().w_full().text_size(px(12.5)).text_color(c.muted_fg).child(caption)))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    const DOT: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    fn host(src: &str) -> Option<String> {
        match read(src) {
            Source::Remote { host, .. } => Some(host),
            _ => None,
        }
    }

    #[test]
    fn a_picture_inside_the_answer_is_of_a_kind_that_is_drawn() {
        for kind in ["png", "jpeg", "jpg", "gif", "webp", "PNG"] {
            assert_eq!(read(&format!("data:image/{kind};base64,AAAA")), Source::Inline, "{kind}");
        }
        for src in ["data:image/svg+xml;base64,AAAA", "data:image/bmp;base64,AAAA", "data:text/html;base64,AAAA", "data:image/png,AAAA", "data:image/png;base64"] {
            assert_eq!(read(src), Source::Refused, "{src}");
        }
    }

    #[test]
    fn a_remote_picture_names_the_host_that_is_asked() {
        assert_eq!(host("https://example.com/a.png?q=1").as_deref(), Some("example.com"));
        assert_eq!(host(" http://example.com:8080/a.png ").as_deref(), Some("example.com:8080"));
        assert_eq!(host("https://evil.test?https://good.test/a.png").as_deref(), Some("evil.test"));
        assert_eq!(host("https://evil.test\\@good.test/a.png").as_deref(), Some("evil.test"));
        assert_eq!(read("https://good.test@evil.test/a.png"), Source::Refused);
        assert_eq!(read("https://a:b@evil.test/a.png"), Source::Refused);
    }

    #[test]
    fn no_other_address_is_opened_or_asked() {
        for src in ["", "a.png", "/etc/passwd", "file:///etc/passwd", "javascript:alert(1)", "ftp://example.com/a.png", "blob:https://example.com/1", "//example.com/a.png"] {
            assert_eq!(read(src), Source::Refused, "{src}");
        }
    }

    #[test]
    fn what_is_drawn_is_known_by_its_bytes() {
        assert_eq!(room(DOT), Some((1, 1)));
        assert_eq!(known(inline(DOT).unwrap()).map(|i| i.format), Some(ImageFormat::Png));
        assert!(known(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>".to_vec()).is_none());
        assert!(known(b"<!doctype html>".to_vec()).is_none());
        assert!(inline("data:image/png;base64,not base64").is_none());
        assert!(inline(&format!("data:image/png;base64,{}", "A".repeat(MOST / 3 * 4 + 8))).is_none());
    }

    #[gpui_kit::test]
    fn each_picture_waits_for_its_own_press_and_forgets_it_with_its_address(cx: &mut gpui_kit::TestAppContext) {
        let view = cx.new(Pictures::new);
        let two = json!({"images": [{"src": "https://a.test/1.png", "alt": "One"}, {"src": "https://a.test/2.png", "alt": "Two"}]});
        let still = |p: &Pictures| p.slides.iter().map(|s| matches!(s.stage, Stage::Still)).collect::<Vec<_>>();
        view.update(cx, |p, cx| {
            p.take(&two, true, cx);
            p.turn(1, cx);
            p.take(&two, true, cx);
            assert_eq!(still(p), [true, true]);
            p.load(1, 0, cx);
            p.take(&two, true, cx);
            assert_eq!(still(p), [true, false]);
        });
        cx.run_until_parked();
        // A test asks nobody, so the one that was pressed could not be had.
        view.update(cx, |p, cx| {
            assert!(matches!(p.slides[1].stage, Stage::Failed));
            p.take(&json!({"images": [two["images"][0], {"src": "https://a.test/3.png", "alt": "Three"}]}), true, cx);
            assert_eq!((still(p), p.at), (vec![true, true], 1));
            p.take(&json!({"src": "https://a.test/1.png"}), true, cx);
            assert_eq!((still(p), p.at), (vec![true], 0));
        });
    }

    #[gpui_kit::test]
    fn a_picture_inside_the_answer_is_drawn_unasked(cx: &mut gpui_kit::TestAppContext) {
        let view = cx.new(Pictures::new);
        view.update(cx, |p, cx| p.take(&json!({"src": DOT, "alt": "A dot"}), false, cx));
        cx.run_until_parked();
        view.update(cx, |p, _| assert!(matches!(p.slides[0].stage, Stage::Shown(_))));
    }
}
