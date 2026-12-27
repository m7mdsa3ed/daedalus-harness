//! A project's file, drawn by what it is. A page, a PDF and a film are the browser's to draw where
//! there is one; on a desktop they are handed to the program that opens them. Everything else is
//! drawn here. A text follows the disk while it is on show.

use super::{
    nav::{self, folder},
    office::{self, Cell, Deck, Piece, Sheet, Side},
    parts::{Rolls, nothing, rolled, stop, tick, trouble, why},
    state::{Drafts, Moved, Typed, Watch, drafts, watch_of},
};
use crate::{
    net::encode,
    store::store,
    theme::{Colors, MONO, colors, px, scale},
    transcript::prose,
    ui::{col, row, skeleton},
};
use gpui_kit::{
    component::input::{Editor, EditorState},
    prelude::FluentBuilder as _,
    *,
};
use std::{rc::Rc, sync::Arc, time::Duration};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Image,
    Video,
    Audio,
    Pdf,
    Html,
    Markdown,
    Office,
    Csv,
    Text,
}

pub fn ending(path: &str) -> String {
    path.rsplit('.').next().unwrap_or_default().to_lowercase()
}

pub fn kind(path: &str) -> Kind {
    match ending(path).as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "bmp" | "ico" | "svg" => Kind::Image,
        "mp4" | "m4v" | "mov" | "webm" | "ogv" => Kind::Video,
        "pdf" => Kind::Pdf,
        "html" | "htm" => Kind::Html,
        "csv" | "tsv" => Kind::Csv,
        "docx" | "xlsx" | "pptx" => Kind::Office,
        "md" | "markdown" | "mdx" => Kind::Markdown,
        _ => Kind::Text,
    }
}

impl Kind {
    /// Read as it is, and never edited.
    pub fn bytes(self) -> bool {
        matches!(self, Kind::Image | Kind::Video | Kind::Audio | Kind::Pdf | Kind::Office)
    }
}

/// What the bytes say they are, whatever the name says.
pub fn sniff(bytes: &[u8], path: &str) -> Option<ImageFormat> {
    let starts = |head: &[u8]| bytes.starts_with(head);
    if starts(b"\x89PNG") {
        Some(ImageFormat::Png)
    } else if starts(b"\xff\xd8\xff") {
        Some(ImageFormat::Jpeg)
    } else if starts(b"GIF8") {
        Some(ImageFormat::Gif)
    } else if starts(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some(ImageFormat::Webp)
    } else if starts(b"BM") {
        Some(ImageFormat::Bmp)
    } else if starts(b"\0\0\x01\0") {
        Some(ImageFormat::Ico)
    } else {
        (ending(path) == "svg").then_some(ImageFormat::Svg)
    }
}

struct Table {
    rows: Vec<Vec<String>>,
    widths: Vec<f32>,
    more: bool,
    list: ListState,
}

enum Shown {
    Reading,
    Failed(String),
    Cannot(&'static str),
    Text(Entity<EditorState>),
    Prose(SharedString),
    Picture(Arc<Image>),
    Table(Rc<Table>),
    Word(Vec<Word>),
    Excel(Rc<Vec<Sheet>>),
    Slides(Rc<Deck>, Vec<Vec<Option<Arc<Image>>>>),
    /// For the browser, or for another program.
    Handed { kind: &'static str, mime: &'static str, bytes: Rc<Vec<u8>> },
}

enum Word {
    Prose(SharedString),
    Picture(Arc<Image>),
}

pub struct Preview {
    project: String,
    pub path: String,
    kind: Kind,
    /// Where the bytes are, when this is not a file of a project.
    own: Option<String>,
    /// The text as it is written, where it would otherwise be drawn.
    source: bool,
    shown: Shown,
    /// The text on show, so that a read that changed nothing changes nothing here.
    words: Option<String>,
    formulas: bool,
    drafts: Entity<Drafts>,
    rolls: Rolls,
    reading: Option<Task<()>>,
    /// It stands in a sheet, and not on the page.
    #[cfg(target_os = "android")]
    lifted: bool,
    _watch: Option<Entity<Watch>>,
}

impl Preview {
    pub fn new(project: String, root: &str, path: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let drafts = drafts(cx);
        // An edit is shown here too, not the text it has left behind.
        cx.observe_in(&drafts, window, |this, _, window, cx| this.redraw(window, cx)).detach();
        cx.subscribe_in(&drafts, window, |this, _, typed: &Typed, window, cx| {
            if typed.path == this.path && typed.project == this.project {
                this.redraw(window, cx);
            }
        })
        .detach();
        // What is outside the project is on nobody's watch, and a film must not start again because
        // something wrote to it.
        let watch = (!nav::outside(&path) && !kind(&path).bytes()).then(|| {
            let watch = watch_of(&project, root, &path, cx);
            cx.subscribe_in(&watch, window, |this, _, moved: &Moved, window, cx| {
                if moved.touches(&this.path) {
                    this.read(250, window, cx);
                }
            })
            .detach();
            watch
        });
        let kind = kind(&path);
        let mut this = Self { project, path, kind, own: None, source: false, shown: Shown::Reading, words: None, formulas: false, drafts, rolls: Rolls::new(cx), reading: None, _watch: watch, #[cfg(target_os = "android")] lifted: false };
        #[cfg(any(target_family = "wasm", target_os = "android"))]
        this.step_aside(cx);
        this.read(0, window, cx);
        this
    }

    /// A file that is not a project's: its bytes are at this route, and nobody edits it here.
    pub fn of(route: String, name: String, kind: Kind, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let drafts = drafts(cx);
        let mut this = Self { project: String::new(), path: name, kind, own: Some(route), source: false, shown: Shown::Reading, words: None, formulas: false, drafts, rolls: Rolls::new(cx), reading: None, _watch: None, #[cfg(target_os = "android")] lifted: true };
        #[cfg(any(target_family = "wasm", target_os = "android"))]
        this.step_aside(cx);
        this.read(0, window, cx);
        this
    }

    /// What the browser draws lies over the canvas, so it steps aside for a menu.
    #[cfg(any(target_family = "wasm", target_os = "android"))]
    fn step_aside(&self, cx: &mut Context<Self>) {
        if let Some(host) = crate::float::host(cx) {
            cx.observe(&host, |this, _, cx| {
                if matches!(this.shown, Shown::Handed { .. }) {
                    cx.notify();
                }
            })
            .detach();
        }
    }

    pub fn words(&self) -> Option<&str> {
        self.words.as_deref()
    }

    pub fn picture(&self) -> Option<Arc<Image>> {
        if let Shown::Picture(image) = &self.shown { Some(image.clone()) } else { None }
    }

    pub fn as_source(&mut self, on: bool, wrap: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.source = on;
        self.redraw(window, cx);
        if let Shown::Text(editor) = &self.shown {
            editor.update(cx, |e, cx| e.set_soft_wrap(wrap, window, cx));
        }
    }

    fn read(&mut self, wait: u64, window: &mut Window, cx: &mut Context<Self>) {
        let bytes = self.kind.bytes();
        let route = match (nav::outside(&self.path), bytes) {
            (true, true) => "file-outside-raw",
            (true, false) => "file-outside",
            (false, true) => "file-raw",
            (false, false) => "file",
        };
        let route = self.own.clone().unwrap_or_else(|| format!("/api/projects/{}/{route}?path={}", self.project, encode(&self.path)));
        let raw = self.own.is_some();
        let Some(server) = store(cx).read(cx).server().cloned() else { return };
        self.reading = Some(cx.spawn_in(window, async move |this, cx| {
            if wait > 0 {
                cx.background_executor().timer(Duration::from_millis(wait)).await;
            }
            if bytes || raw {
                let read = crate::net::raw(&server, &route).await;
                let _ = this.update_in(cx, |this, window, cx| {
                    this.shown = match read {
                        Ok(bytes) if raw && !this.kind.bytes() => {
                            this.words = Some(String::from_utf8_lossy(&bytes).into_owned());
                            return this.redraw(window, cx);
                        }
                        Ok(bytes) => this.made(bytes),
                        Err(error) => Shown::Failed(why(&error)),
                    };
                    cx.notify();
                });
                return;
            }
            let read = crate::net::api(&server, "GET", &route, None).await;
            let _ = this.update_in(cx, |this, window, cx| {
                match read {
                    Ok(file) => match file["content"].as_str() {
                        Some(words) => {
                            this.words = Some(words.into());
                            this.redraw(window, cx);
                        }
                        None => this.shown = Shown::Cannot(if file["tooLarge"] == true { "This file is too large to preview." } else { "This is a binary file, so there is nothing to show." }),
                    },
                    Err(error) => this.shown = Shown::Failed(why(&error)),
                }
                cx.notify();
            });
        }));
    }

    fn made(&self, bytes: Vec<u8>) -> Shown {
        const UNREAD: &str = "This document could not be read.";
        let picture = |bytes: Vec<u8>, path: &str| sniff(&bytes, path).map(|f| Arc::new(Image::from_bytes(f, bytes)));
        match (self.kind, ending(&self.path).as_str()) {
            (Kind::Image, end) => {
                if sniff(&bytes, &self.path).is_none() {
                    return Shown::Handed { kind: "image", mime: if end == "avif" { "image/avif" } else { "" }, bytes: Rc::new(bytes) };
                }
                picture(bytes, &self.path).map_or(Shown::Cannot("This picture could not be read."), Shown::Picture)
            }
            (Kind::Video, end) => Shown::Handed {
                kind: "video",
                mime: match end {
                    "mov" => "video/quicktime",
                    "webm" => "video/webm",
                    "ogv" => "video/ogg",
                    _ => "video/mp4",
                },
                bytes: Rc::new(bytes),
            },
            (Kind::Audio, _) => Shown::Handed { kind: "audio", mime: "", bytes: Rc::new(bytes) },
            (Kind::Pdf, _) => Shown::Handed { kind: "pdf", mime: "application/pdf", bytes: Rc::new(bytes) },
            (_, "docx") => office::word(&bytes).map_or(Shown::Cannot(UNREAD), |pieces| {
                Shown::Word(
                    pieces
                        .into_iter()
                        .filter_map(|p| match p {
                            Piece::Prose(words) => Some(Word::Prose(words.into())),
                            Piece::Picture(bytes) => picture(bytes, "").map(Word::Picture),
                        })
                        .collect(),
                )
            }),
            (_, "xlsx") => office::excel(&bytes).map_or(Shown::Cannot(UNREAD), |s| Shown::Excel(Rc::new(s))),
            _ => office::slides(&bytes).map_or(Shown::Cannot(UNREAD), |mut deck| {
                let pictures = deck.slides.iter_mut().map(|s| s.blocks.iter_mut().map(|b| b.picture.take().and_then(|p| picture(p, ""))).collect()).collect();
                Shown::Slides(Rc::new(deck), pictures)
            }),
        }
    }

    /// Draw the text there is: the edit nobody saved, or what is on disk.
    fn redraw(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(disk) = &self.words else { return };
        let edit = self.drafts.read(cx).get(&self.project, &self.path).filter(|d| d.dirty()).map(|d| d.text.to_string());
        let words = edit.unwrap_or_else(|| disk.clone());
        match if self.source { Kind::Text } else { self.kind } {
            Kind::Markdown => self.shown = Shown::Prose(words.into()),
            Kind::Csv => {
                let (rows, more) = office::csv(&words, ending(&self.path) == "tsv");
                let wide = rows.iter().map(Vec::len).max().unwrap_or(0);
                let widths = (0..wide).map(|n| rows.iter().take(400).filter_map(|r| r.get(n)).flat_map(|c| c.lines()).map(|l| l.chars().count()).max().unwrap_or(0) as f32 * 7.6 + 18.).map(|w| w.clamp(44., 380.)).collect();
                self.shown = Shown::Table(Rc::new(Table { list: ListState::new(rows.len() + more as usize, ListAlignment::Top, gpui_kit::px(400.)), rows, widths, more }));
            }
            Kind::Html if crate::platform::IS_WEB || cfg!(target_os = "android") => self.shown = Shown::Handed { kind: "html", mime: "text/html", bytes: Rc::new(words.into_bytes()) },
            _ => match &self.shown {
                Shown::Text(editor) => {
                    if editor.read(cx).value() != words {
                        editor.update(cx, |e, cx| e.set_value(words, window, cx));
                    }
                }
                _ => {
                    let language = crate::tools::language(&self.path);
                    self.shown = Shown::Text(cx.new(|cx| EditorState::new(window, cx).language(language).line_number(false).folding(false).soft_wrap(false).default_value(words)));
                }
            },
        }
        cx.notify();
    }

    fn handed(&self, kind: &'static str, mime: &'static str, bytes: &Rc<Vec<u8>>, _c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
        #[cfg(any(target_family = "wasm", target_os = "android"))]
        {
            let bytes = bytes.clone();
            // It goes with the element, so another tab in front takes it off the page.
            let id = SharedString::from(format!("frame-{}-{:p}", self.path, Rc::as_ptr(&bytes)));
            #[cfg(target_os = "android")]
            let lifted = self.lifted;
            let held = window.use_keyed_state(id, cx, move |_, _| {
                let frame = crate::web::Frame::open(kind, &bytes, mime);
                #[cfg(target_os = "android")]
                if lifted {
                    frame.lift();
                }
                frame
            });
            return canvas(move |bounds, _, cx| held.read(cx).place(bounds, !crate::float::busy()), |_, _, _, _| {}).size_full().into_any_element();
        }
        #[cfg(not(any(target_family = "wasm", target_os = "android")))]
        {
            let _ = (window, mime, cx);
            let (bytes, name) = (bytes.clone(), nav::name(&self.path).to_string());
            let what = match kind {
                "video" => "A film plays in the program this computer opens films with.",
                "audio" => "A recording plays in the program this computer opens sound with.",
                "pdf" => "A PDF opens in the program this computer reads them with.",
                _ => "This picture opens in the program this computer shows pictures with.",
            };
            col()
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(10.))
                .p(px(16.))
                .child(nothing(Some(crate::i!("file")), what, _c))
                .child(crate::ui::button("hand-over", format!("Open {name}")).look(crate::ui::Look::Outline).on_click(move |_, _, cx| crate::disk::show(&name, "", &bytes, cx)))
                .into_any_element()
        }
    }
}

/// White paper, whatever the theme: what a document says about colour, it says about paper.
fn paper() -> (Hsla, Hsla, Hsla) {
    (white(), rgb(0x1f2328).into(), rgb(0xe5e8eb).into())
}

fn csv(table: &Rc<Table>) -> AnyElement {
    let (ground, ink, rule) = paper();
    let held = table.clone();
    let wide: f32 = table.widths.iter().sum::<f32>() + 48.;
    let rows = list(table.list.clone(), move |n, _, _| {
        let Some(cells) = held.rows.get(n) else {
            return div().px(px(24.)).py(px(12.)).italic().child(format!("Showing the first {} rows.", office::CSV_ROWS)).into_any_element();
        };
        debug_assert!(n < held.rows.len() || held.more);
        div()
            .flex()
            .px(px(24.))
            // A list takes a row's height without its margin, so the room above is padding.
            .when(n == 0, |d| d.pt(px(24.)).font_weight(FontWeight::SEMIBOLD))
            .children(held.widths.iter().enumerate().map(|(c, w)| div().flex_shrink_0().w(px(*w)).px(px(6.)).py(px(2.)).border_r_1().border_b_1().when(c == 0, |d| d.border_l_1()).border_color(rule).when(n == 0, |d| d.border_t_1().text_center()).child(cells.get(c).cloned().unwrap_or_default())))
            .into_any_element()
    });
    div().id("csv").size_full().overflow_x_scroll().bg(ground).text_color(ink).text_size(px(14.)).line_height(px(22.)).child(div().min_w_full().w(px(wide)).h_full().child(rows.size_full())).into_any_element()
}

fn along(d: Div, side: Side) -> Div {
    match side {
        Side::Left => d,
        Side::Middle => d.text_center(),
        Side::Right => d.text_right(),
    }
}

/// Only the lines in sight are drawn: a sheet can have eighty thousand cells.
fn sheet(s: &Sheet, top: f32, seen: std::ops::Range<f32>, formulas: bool) -> AnyElement {
    let (_, ink, rule) = paper();
    let starts = |sizes: &[f32]| sizes.iter().scan(0., |at, w| { let now = *at; *at += w; Some(now) }).collect::<Vec<f32>>();
    let (left, tops) = (starts(&s.columns), starts(&s.rows));
    let whole = |sizes: &[f32]| sizes.iter().sum::<f32>();
    let extent = |sizes: &[f32], at: usize, span: usize| sizes.iter().skip(at).take(span).sum::<f32>();
    let blank = Cell::default();
    let mut cells = Vec::new();
    let mut under = std::collections::HashSet::new();
    for (&(r, c), cell) in s.cells.iter().filter(|(_, cell)| cell.span.0 > 1 || cell.span.1 > 1) {
        under.extend((r..r + cell.span.0).flat_map(|y| (c..c + cell.span.1).map(move |x| (y, x))).skip(1));
    }
    for (r, y) in tops.iter().enumerate() {
        let reach = (0..s.columns.len()).filter_map(|c| s.cells.get(&(r, c))).map(|c| c.span.0).max().unwrap_or(1);
        if top + y > seen.end || top + y + extent(&s.rows, r, reach) < seen.start || s.rows[r] == 0. {
            continue;
        }
        for (c, x) in left.iter().enumerate() {
            if s.columns[c] == 0. || under.contains(&(r, c)) {
                continue;
            }
            let cell = s.cells.get(&(r, c)).unwrap_or(&blank);
            let (high, wide) = (extent(&s.rows, r, cell.span.0.max(1)), extent(&s.columns, c, cell.span.1.max(1)));
            let look = &cell.style;
            let words = cell.formula.as_ref().filter(|_| formulas).map_or_else(|| cell.text.clone(), |f| format!("={f}"));
            let side = look.side.unwrap_or(if cell.number { Side::Right } else { Side::Left });
            cells.push(
                along(div(), side)
                    .absolute()
                    .left(px(*x))
                    .top(px(*y))
                    .w(px(wide + 1.))
                    .h(px(high + 1.))
                    .flex()
                    .flex_col()
                    .justify_end()
                    .overflow_hidden()
                    .px(px(6.))
                    .pb(px(1.))
                    .border_1()
                    .border_color(rule)
                    .text_color(look.ink.map_or(ink, |i| rgb(i).into()))
                    .when_some(look.fill, |d, f| d.bg(rgb(f)))
                    .when(look.bold, |d| d.font_weight(FontWeight::SEMIBOLD))
                    .when(look.italic, |d| d.italic())
                    .when(look.underline, |d| d.underline())
                    .when(formulas && cell.formula.is_some(), |d| d.font_family(MONO))
                    .text_size(px(look.points.unwrap_or(10.5) * 1.33))
                    .line_height(relative(1.2))
                    .child(div().w_full().when(!look.wrap, |d| d.whitespace_nowrap()).child(words)),
            );
        }
    }
    div().relative().flex_shrink_0().w(px(whole(&s.columns) + 1.)).h(px(whole(&s.rows) + 1.)).children(cells).into_any_element()
}

fn slide(deck: &Deck, n: usize, pictures: &[Option<Arc<Image>>], wide: f32) -> AnyElement {
    let (w, h) = deck.size;
    let k = wide / w;
    let s = &deck.slides[n];
    let blocks = s.blocks.iter().zip(pictures).map(|(b, picture)| {
        let [x, y, bw, bh] = b.at;
        let words = b.words.iter().map(|l| {
            let size = l.points * k;
            let mut text = String::new();
            let mut runs = Vec::new();
            for r in &l.runs {
                let from = text.len();
                text += &r.text;
                runs.push((from..text.len(), HighlightStyle { color: r.ink.map(|i| rgb(i).into()), font_weight: r.bold.then_some(FontWeight::BOLD), font_style: r.italic.then_some(FontStyle::Italic), ..Default::default() }));
            }
            // An empty line still takes its place.
            if text.is_empty() {
                text.push(' ');
            }
            along(div(), l.side).w_full().flex().gap(px(size * 0.4)).pl(px(l.level as f32 * size * 0.9)).text_size(px(size)).line_height(relative(1.2)).mb(px(size * 0.18)).when(l.bullet, |d| d.child("\u{2022}")).child(div().flex_1().min_w_0().child(StyledText::new(text).with_highlights(runs)))
        });
        div()
            .absolute()
            .left(px(x * wide))
            .top(px(y * h * k))
            .w(px(bw * wide))
            .h(px(bh * h * k))
            .when_some(b.fill, |d, f| d.bg(rgb(f)))
            .when_some(b.line, |d, l| d.border_1().border_color(rgb(l)))
            .flex()
            .flex_col()
            .map(|d| match b.stand {
                Side::Left => d,
                Side::Middle => d.justify_center(),
                Side::Right => d.justify_end(),
            })
            .when(!b.words.is_empty(), |d| d.px(px(7.2 * k)).py(px(3.6 * k)))
            .children(picture.clone().map(|p| img(p).absolute().inset_0().size_full().object_fit(ObjectFit::Fill)))
            .children(words)
    });
    div().relative().flex_shrink_0().overflow_hidden().w(px(wide)).h(px(h * k)).bg(s.ground.map_or(white(), |g| rgb(g).into())).text_color(rgb(0x1f2328)).children(blocks).into_any_element()
}

impl Render for Preview {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let room = self.rolls.scroll.bounds().size;
        let (wide, high) = (f32::from(room.width) / scale(), f32::from(room.height) / scale());
        let down = -f32::from(self.rolls.scroll.offset().y) / scale();
        // Everything measured is measured a frame late, so the first one asks for another.
        if wide == 0. && matches!(self.shown, Shown::Slides(..) | Shown::Excel(_)) {
            window.request_animation_frame();
        }
        // Round the whole of it: the paper it lies on is over its own edges.
        let ring = (self.rolls.focus.is_focused(window) && window.last_input_was_keyboard()).then(|| div().absolute().inset_0().shadow(crate::ui::ring_in(&c)));
        let body = match &self.shown {
            Shown::Reading if self.kind.bytes() => row().size_full().justify_center().p(px(10.)).child(skeleton("reading", 440., 256., &c)).into_any_element(),
            Shown::Reading => col().p(px(16.)).gap(px(8.)).children((0..14usize).map(|n| skeleton(("line", n), 220. + ((n * 137) % 330) as f32, 12., &c))).into_any_element(),
            Shown::Failed(words) => div().p(px(10.)).child(trouble("copy-failed", words.clone(), &c)).into_any_element(),
            Shown::Cannot(words) => div().p(px(10.)).child(nothing(None, *words, &c)).into_any_element(),
            Shown::Text(editor) => return div().size_full().p(px(6.)).font_family(MONO).text_size(px(12.5)).child(Editor::new(editor).readonly(true).appearance(false).bordered(false).h(relative(1.))).into_any_element(),
            Shown::Table(table) => {
                let list = table.list.clone();
                let hold = div().id("table").size_full().track_focus(&self.rolls.focus.clone().tab_stop(true)).on_key_down(move |e, window, cx| {
                    let Some((_, by)) = rolled(&e.keystroke, list.viewport_bounds().size.height.into()).filter(|by| by.1 != 0.) else { return };
                    if by == f32::INFINITY {
                        list.scroll_to_end()
                    } else if by == f32::NEG_INFINITY {
                        list.scroll_to(ListOffset::default())
                    } else {
                        list.scroll_by(gpui_kit::px(by))
                    }
                    window.refresh();
                    cx.stop_propagation();
                });
                return div().relative().size_full().child(hold.child(csv(table))).children(ring).into_any_element();
            }
            Shown::Handed { kind, mime, bytes } => {
                let (kind, mime, bytes) = (*kind, *mime, bytes.clone());
                return div().size_full().when(kind == "video", |d| d.bg(black())).when(kind == "image", |d| d.p(px(16.))).child(self.handed(kind, mime, &bytes, &c, window, cx)).into_any_element();
            }
            Shown::Picture(image) => return row().size_full().justify_center().p(px(16.)).child(img(image.clone()).max_w_full().max_h_full().object_fit(ObjectFit::ScaleDown)).into_any_element(),
            Shown::Prose(words) => div().mx_auto().w_full().max_w(px(768.)).p(px(24.)).child(prose("document", words.clone(), false, cx)).into_any_element(),
            Shown::Word(pieces) => {
                let (ground, ..) = paper();
                let own = c.dark;
                // The words wear the app's own ink, so on a dark theme they keep its own ground.
                col()
                    .min_h_full()
                    .w_full()
                    .p(px(24.))
                    .gap(px(12.))
                    .when(!own, |d| d.bg(ground))
                    .children(pieces.iter().enumerate().map(|(n, piece)| match piece {
                        Word::Prose(words) => prose(("piece", n), words.clone(), false, cx).into_any_element(),
                        Word::Picture(image) => img(image.clone()).max_w_full().object_fit(ObjectFit::ScaleDown).into_any_element(),
                    }))
                    .into_any_element()
            }
            Shown::Excel(sheets) => {
                let (ground, ink, _) = paper();
                let formulas = self.formulas;
                let mut top = 24. + 22.;
                let mut out = Vec::new();
                for s in sheets.iter() {
                    top += 24. + 22.;
                    out.push(div().pt(px(24.)).h(px(46.)).text_size(px(12.)).text_color(rgb(0x57606a)).child(s.name.to_uppercase()).into_any_element());
                    out.push(sheet(s, top, down - 200.0..down + high.max(600.) + 200., formulas));
                    top += s.rows.iter().sum::<f32>() + 1.;
                    if s.clipped {
                        top += 34.;
                        out.push(div().h(px(34.)).pt(px(12.)).text_size(px(14.)).italic().child("Showing the first 1000 rows and 80 columns.").into_any_element());
                    }
                }
                col()
                    .items_start()
                    .min_w_full()
                    .min_h_full()
                    .p(px(24.))
                    .bg(ground)
                    .text_color(ink)
                    .child(stop(row().id("formulas"), &c).role(Role::CheckBox).aria_label("Show formulas").h(px(22.)).gap(px(6.)).cursor_pointer().text_size(px(12.)).text_color(rgb(0x57606a)).child(tick("show-formulas", Some(formulas), "Show formulas", &c)).child("Show formulas").on_click(cx.listener(|this, _, _, cx| {
                        this.formulas = !this.formulas;
                        cx.notify();
                    })))
                    .children(out)
                    .into_any_element()
            }
            Shown::Slides(deck, pictures) => {
                let wide = (wide - 32.).max(320.);
                col().items_center().p(px(16.)).gap(px(12.)).bg(rgb(0xf3f4f6)).min_h_full().children((0..deck.slides.len()).map(|n| slide(deck, n, &pictures[n], wide))).into_any_element()
            }
        };
        div().relative().size_full().child(self.rolls.hold(div().id("preview"), &c).size_full().overflow_scroll().child(body)).children(ring).into_any_element()
    }
}

/// A file's name, then its folder.
pub fn title(path: &str, c: &Colors) -> Div {
    let dir = folder(path).to_string();
    row()
        .flex_1()
        .min_w_0()
        .overflow_hidden()
        .gap(px(8.))
        .font_family(MONO)
        .text_size(px(13.5))
        .child(div().flex_shrink_0().child(nav::name(path).to_string()))
        .when(!dir.is_empty(), |d| d.child(div().min_w_0().truncate().text_color(c.muted_fg).child(dir)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_file_is_drawn_by_its_ending() {
        let kinds = ["a/b.PNG", "x.tsv", "Makefile", "a.b/c", "x.mdx", "x.pptx", "x.htm"].map(kind);
        assert_eq!(kinds, [Kind::Image, Kind::Csv, Kind::Text, Kind::Text, Kind::Markdown, Kind::Office, Kind::Html]);
        assert!(Kind::Pdf.bytes() && !Kind::Html.bytes());
    }

    #[test]
    fn a_picture_is_what_its_bytes_say() {
        assert_eq!(sniff(b"\x89PNG\r\n", "a.jpg"), Some(ImageFormat::Png));
        assert_eq!(sniff(b"<svg/>", "a.svg"), Some(ImageFormat::Svg));
        assert_eq!(sniff(b"\0\0\0 ftypavif", "a.avif"), None);
    }
}
