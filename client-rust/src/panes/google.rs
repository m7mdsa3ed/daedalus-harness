//! What was done in one of Google's apps, drawn as that app would show it: mail as letters, a calendar as days, a
//! drive as files. What the reader in tools/google cannot make out is drawn as any other server's answer.
//!
//! The first few lines under a folded step and all of it in an opened one are one drawing (`slip`), and a
//! `Turn` says how far it is from the one to the other: a chip grows into a tile, a date stands up into a leaf
//! off a calendar, words come out of their line into a bubble. Only what the opened step has besides is drawn
//! as its detail (`draw`).
//!
//! While a call runs, its app is seen at work (`scene`). What it found then takes the scene's place, each app
//! from its own side, and a light goes over what it changed.

mod scene;

use super::{LINE, TALL, failure, json, name, reading, served, web::link, whole, worded};
use crate::{
    i, mcp,
    motion::{self, Feel},
    steps::{reach, title_size},
    theme::{Colors, MONO, colors, px},
    tools::{self, ToolRef, google::{self, Act, Answer, Event, File, Google, Grid, Letter, Named, Said, Service, Shown, Sort, Todo, When}},
    ui::{self, Glyph, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{cell::Cell, rc::Rc};

/// How many lines a folded step shows, and how many short names.
const LINES: usize = 3;
const CHIPS: usize = 5;
/// How long all that was found takes to come.
const DEAL: Feel = Feel(0.8, 1.);
/// The part of that one line takes.
const ONE: f32 = 0.44;

/// The sign of a call: what is thrown away or sent off has its own, and the rest that of its app.
pub fn glyph(call: &Google) -> Glyph {
    match (call.act, call.service) {
        (Act::Delete, _) => i!("trash"),
        (Act::Send, _) => i!("send"),
        (_, Service::Gmail) => i!("mail"),
        (_, Service::Calendar) => i!("calendar-days"),
        (_, Service::Drive) => i!("hard-drive"),
        (_, Service::Docs) => i!("file-text"),
        (_, Service::Sheets) => i!("table-2"),
        (_, Service::Slides) => i!("gallery-vertical-end"),
        (_, Service::Chat) => i!("messages-square"),
        (_, Service::Tasks) => i!("square-check-big"),
    }
}

pub fn ink(call: &Google, c: &Colors) -> Hsla {
    if call.act == Act::Delete { c.destructive } else { mcp::ink(call.service.hue(), c) }
}

fn doing(call: &Google) -> &'static str {
    match (call.act, call.service) {
        (Act::Send, _) => "Sending\u{2026}",
        (Act::Write, _) => "Saving\u{2026}",
        (Act::Delete, _) => "Removing\u{2026}",
        (_, Service::Gmail) => "Going through the mail\u{2026}",
        (_, Service::Calendar) => "Looking at the calendar\u{2026}",
        (_, Service::Drive) => "Going through the files\u{2026}",
        (_, Service::Docs) => "Reading the document\u{2026}",
        (_, Service::Sheets) => "Reading the cells\u{2026}",
        (_, Service::Slides) => "Reading the slides\u{2026}",
        (_, Service::Chat) => "Reading the chat\u{2026}",
        (_, Service::Tasks) => "Looking at the tasks\u{2026}",
    }
}

fn small(c: &Colors) -> Div {
    div().min_w_0().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg)
}

fn quiet(text: impl Into<SharedString>, c: &Colors) -> Div {
    small(c).child(text.into())
}

/// The app at work, and what it is on.
fn working(call: &Google, rtl: bool, c: &Colors) -> Div {
    row().when(rtl, |d| d.flex_row_reverse()).gap(px(10.)).child(scene::at_work(call.service, ink(call, c))).child(small(c).child(motion::lit_softly(doing(call))))
}

/// How what was found is coming in, or that it has been there all along.
#[derive(Clone, Copy)]
struct Deal {
    /// How far to the side and how far down a line begins.
    from: (f32, f32),
    landed: f32,
}

impl Deal {
    /// A change was seen before it was made, so only what was read is dealt.
    fn of(id: &str, call: &Google, tool: &ToolRef, window: &mut Window, cx: &mut App) -> Self {
        let landed = motion::since(name(id, "landed"), &tool.active(), DEAL, window, cx);
        let from = match call.service {
            Service::Gmail => (28., 0.),
            Service::Calendar => (0., -12.),
            Service::Drive => (0., 18.),
            Service::Slides => (40., 0.),
            Service::Chat => (-12., 8.),
            Service::Tasks => (-16., 0.),
            Service::Docs | Service::Sheets => (0., 8.),
        };
        Self { from, landed: if call.act == Act::Read { landed } else { 1. } }
    }

    /// How much of the nth is there. Past the first few they come together.
    fn seen(self, n: usize) -> f32 {
        motion::smooth((self.landed - n.min(8) as f32 * (1. - ONE) / 8.) / ONE)
    }

    /// A line on its way in. They come out of one place, so a later one has further to go.
    fn deal(self, n: usize, line: impl IntoElement) -> Div {
        let left = 1. - self.seen(n);
        div().relative().w_full().min_w_0().left(px(self.from.0 * left)).top(px((self.from.1 - 12. * n.min(4) as f32) * left)).opacity(1. - left).child(line)
    }
}

fn hours(event: &Event) -> Option<String> {
    let start = event.start?;
    let Some(from) = start.clock() else { return Some("All day".into()) };
    match event.end.and_then(|end| Some((end.day, end.clock()?))) {
        Some((day, to)) if day == start.day => Some(format!("{from} \u{2013} {to}")),
        Some((_, to)) => Some(format!("{from} \u{2013} {}, {to}", event.end?.date())),
        None => Some(from),
    }
}

/// The sign and the colour of a kind of file, as they are in Drive.
fn face(sort: Sort, c: &Colors) -> (Glyph, Hsla) {
    let (glyph, hue) = match sort {
        Sort::Document => (i!("file-text"), 245.),
        Sort::Sheet => (i!("file-spreadsheet"), 155.),
        Sort::Slides => (i!("gallery-vertical-end"), 80.),
        Sort::Pdf => (i!("file-text"), 27.),
        Sort::Image => (i!("file-image"), 330.),
        Sort::Video => (i!("file-video-camera"), 15.),
        Sort::Audio => (i!("file-headphone"), 300.),
        Sort::Folder => return (i!("folder"), c.muted_fg),
        Sort::Archive => return (i!("file-archive"), c.muted_fg),
        Sort::Other => return (i!("file"), c.muted_fg),
    };
    (glyph, mcp::ink(hue, c))
}

fn subject(letter: &Letter) -> String {
    if letter.subject.is_empty() { "No subject".into() } else { letter.subject.clone() }
}

/// Who a letter is from, or who one that is being written goes to.
fn party(letter: &Letter) -> String {
    match (letter.from.is_empty(), letter.to.as_slice()) {
        (false, _) => letter.from.clone(),
        (true, []) => "Nobody yet".into(),
        (true, [only]) => format!("To {only}"),
        (true, [first, rest @ ..]) => format!("To {first} +{}", rest.len()),
    }
}

/// Whose first letter stands for it.
fn face_of(letter: &Letter) -> &str {
    if letter.from.is_empty() { letter.to.first().map_or("?", String::as_str) } else { &letter.from }
}

// ---- a step on its way between its folded line and all of it ----

/// How long a step takes to turn from one into the other. It can be sent back halfway.
const MORPH: Feel = Feel(0.5, 0.88);
/// How long a change goes on saying that it was made, under a folded line.
const STAY: Feel = Feel(2.2, 1.);

/// Where a step is between folded and open. Both are the same drawing: what is in both of them has a place
/// and a size in each and goes from one to the other, and only the rest comes and goes.
struct Turn<'a> {
    id: &'a str,
    here: EntityId,
    /// Where it is going, and how far it has come.
    on: bool,
    t: f32,
    rtl: bool,
    deal: Deal,
    tone: Hsla,
    c: &'a Colors,
}

/// What comes with the opened step is seen once there is room for it.
fn late(t: f32) -> f32 {
    motion::smooth((t - 0.3) / 0.7)
}

/// Letters are drawn anew for every size they have, so on the way they have few.
fn half(size: f32) -> f32 {
    (size * 2.).round() / 2.
}

impl Turn<'_> {
    fn mix(&self, folded: f32, open: f32) -> f32 {
        folded + (open - folded) * self.t
    }

    /// The ground of a chip on its way to paper. The one is a thin shade and the other solid: mixed as they are
    /// they would be a dark grey halfway.
    fn ground(&self) -> Hsla {
        let (thin, solid) = (Rgba::from(self.c.lift), Rgba::from(self.c.card));
        let (from, to) = (thin.a * (1. - self.t), solid.a * self.t);
        let all = (from + to).max(0.001);
        let mix = |a: f32, b: f32| (a * from + b * to) / all;
        Rgba { r: mix(thin.r, solid.r), g: mix(thin.g, solid.g), b: mix(thin.b, solid.b), a: from + to }.into()
    }

    /// The size of the words that become the opened step's.
    fn letters(&self) -> Pixels {
        let (from, to) = (f32::from(px(12.)), f32::from(title_size()));
        gpui_kit::px(((from + (to - from) * self.t) * 4.).round() / 4.)
    }

    fn partly(&self, part: &str, seen: f32, draw: impl FnOnce() -> AnyElement) -> Option<AnyElement> {
        if seen <= 0. {
            return None;
        }
        let key = (self.here, self.id, part);
        let body = div().w_full().min_w_0().opacity(late(seen)).child(draw());
        Some(if seen < 1. { motion::opening(key, seen, body).into_any_element() } else { motion::measured(key, body).into_any_element() })
    }

    /// Something that only the opened step has. It makes its own room.
    fn grows(&self, part: &str, draw: impl FnOnce() -> AnyElement) -> Option<AnyElement> {
        self.partly(part, self.t, draw)
    }

    /// Something that only the folded line has.
    fn shrinks(&self, part: &str, draw: impl FnOnce() -> AnyElement) -> Option<AnyElement> {
        self.partly(part, 1. - self.t, draw)
    }

    /// Something that stands beside a thing in one of the two and under it in the other.
    fn flies(&self, part: &str, n: usize, child: impl IntoElement) -> motion::Shared {
        motion::shared((self.here, self.id, part, n), self.on, child).within(1.)
    }

    fn row(&self) -> Div {
        row().when(self.rtl, |d| d.flex_row_reverse()).w_full().min_w_0()
    }

    /// The line that says how many more there are.
    fn more(&self, n: usize) -> Option<AnyElement> {
        (n > 0).then(|| self.shrinks("more", || self.deal.deal(LINES, quiet(format!("+{n} more"), self.c).when(self.rtl, |d| d.text_right())).into_any_element())).flatten()
    }

    /// Lines one under another: the first few in both, the others in the opened step.
    fn lines(&self, part: &str, mut lines: Vec<AnyElement>) -> AnyElement {
        let rest = lines.split_off(lines.len().min(LINES));
        let (count, end) = (rest.len(), self.mix(LINES as f32 * 24. + 24., TALL));
        let rest = (count > 0).then(|| self.grows("rest", || col().w_full().children(rest).into_any_element())).flatten();
        ui::scroller(name(self.id, part), col().w_full().min_w_0().py(px(self.mix(0., 5.))).children(lines).children(rest).children(self.more(count))).tall(end).wraps(true).into_any_element()
    }
}

/// Where a box is and how large.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Spot {
    x: f32,
    y: f32,
    w: f32,
    h: f32,
}

impl Spot {
    fn to(self, other: Self, t: f32) -> Self {
        let mix = |a: f32, b: f32| a + (b - a) * t;
        Self { x: mix(self.x, other.x), y: mix(self.y, other.y), w: mix(self.w, other.w), h: mix(self.h, other.h) }
    }
}

/// Boxes beside one another, a new row where this one is full, and how tall all of it is.
fn flow(boxes: &[(f32, f32)], gap: f32, room: f32) -> (Vec<Spot>, f32) {
    let (mut x, mut y, mut tall) = (0f32, 0f32, 0f32);
    let mut spots = Vec::with_capacity(boxes.len());
    for &(w, h) in boxes {
        let w = w.min(room);
        if x > 0. && x + w > room {
            (x, y, tall) = (0., y + tall + gap, 0.);
        }
        spots.push(Spot { x, y, w, h });
        x += w + gap;
        tall = tall.max(h);
    }
    (spots, y + tall)
}

/// How wide these words are on one line.
fn wide(words: &str, size: f32, window: &Window) -> f32 {
    let words: SharedString = crate::wire::one_line(words).into();
    let run = TextRun { len: words.len(), font: Font { weight: FontWeight::MEDIUM, ..crate::theme::face() }, color: black(), background_color: None, underline: None, strikethrough: None };
    (f32::from(window.text_system().shape_line(words, px(size), &[run], None).width()) / crate::theme::scale()).ceil() + 2.
}

/// Chips that turn into tiles, each on its own way from its place in a line to its place on the board. What
/// has only just been found grows out of a piece of the scene.
struct Board<'a> {
    part: &'a str,
    /// How wide each chip is.
    chips: Vec<f32>,
    /// How large a tile is. One wider than the board is as wide as it.
    tile: (f32, f32),
    gap: f32,
    pad: f32,
}

impl Board<'_> {
    fn draw(self, turn: &Turn, tile: impl Fn(usize, Spot) -> AnyElement, window: &mut Window, cx: &mut App) -> AnyElement {
        let room = window.use_keyed_state(name(turn.id, "room"), cx, |_, _| Rc::new(Cell::new(0f32))).read(cx).clone();
        let scale = crate::theme::scale();
        // Until it has been laid out once it is taken to be as wide as the page's words.
        let guess = f32::from(crate::theme::chat_width().min(window.viewport_size().width)) / scale - 64.;
        let wide_ = if room.get() > 0. { room.get() } else { guess.max(120.) };
        let count = self.chips.len();
        let rest = count.saturating_sub(CHIPS);
        let more = format!("+{rest} more");
        let mut small: Vec<(f32, f32)> = self.chips.iter().take(CHIPS).map(|w| (*w, 22.)).collect();
        if rest > 0 {
            small.push((wide(&more, 12., window), 22.));
        }
        let (folded, low) = flow(&small, 4., wide_);
        let (open, high) = flow(&vec![self.tile; count], self.gap, wide_ - self.pad * 2.);
        let high = high + self.pad * 2.;
        let put = |at: Spot| div().absolute().left(px(if turn.rtl { wide_ - at.x - at.w } else { at.x })).top(px(at.y)).w(px(at.w.max(0.))).h(px(at.h.max(0.)));
        let tiles: Vec<Div> = (0..count)
            .filter(|n| *n < CHIPS || turn.t > 0.)
            .map(|n| {
                let place = Spot { x: open[n].x + self.pad, y: open[n].y + self.pad, ..open[n] };
                let seen = turn.deal.seen(n);
                let piece = Spot { x: 4. + 9. * n.min(3) as f32, y: 4., w: 14., h: 20. };
                let at = piece.to(folded[n.min(CHIPS)].to(place, turn.t), seen);
                put(at).opacity(seen * if n < CHIPS { 1. } else { turn.t }).child(tile(n, at))
            })
            .collect();
        let more = (rest > 0 && turn.t < 1.).then(|| put(folded[CHIPS]).opacity((1. - turn.t * 2.).max(0.) * turn.deal.seen(CHIPS)).child(quiet(more, turn.c).line_height(px(22.))));
        let measure = canvas(
            move |bounds, window, _| {
                let now = f32::from(bounds.size.width) / scale;
                if (room.get() - now).abs() > 0.5 {
                    room.set(now);
                    window.request_animation_frame();
                }
            },
            |_, _, _, _| {},
        );
        let board = div().relative().w_full().h(px(turn.mix(low, high))).child(measure.absolute().inset_0()).children(tiles).children(more);
        ui::scroller(name(turn.id, self.part), board).tall(turn.mix(low.max(24.), TALL)).wraps(true).into_any_element()
    }
}

/// A sign drawn at one size and shown at another.
fn sign(glyph: Glyph, size: f32, tone: Hsla) -> Svg {
    icon(glyph, 15., tone).with_transformation(Transformation::scale(gpui_kit::size(size / 15., size / 15.)))
}

fn initial(who: &str, turn: &Turn, folded: f32, open: f32) -> Div {
    ui::initial(who, half(turn.mix(folded, open)))
}

// ---- mail ----

/// Something to press that shows the rest of itself.
fn press(head: Div, id: &SharedString, label: String, open: Entity<bool>, all: bool, c: &Colors) -> AnyElement {
    let hover = c.hover;
    head.id(name(id, "head"))
        .debug_selector(|| format!("head-{id}"))
        .role(Role::Button)
        .aria_label(label)
        .aria_expanded(all)
        .cursor_pointer()
        .hover(move |s| s.bg(hover))
        .map(|d| reach(d, c))
        .on_click(move |_, _, cx| open.update(cx, |open, cx| {
            *open = !*open;
            cx.notify();
        }))
        .into_any_element()
}

/// All of a letter. One that is the whole answer scrolls by itself, and one of a list goes with the list.
fn wrote(id: &str, letter: &Letter, alone: bool, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let (words, more) = whole(id, letter.words.clone(), window, cx);
    // The line over it has named the only one a letter of the reader's goes to.
    let to = (letter.to.len() > usize::from(letter.from.is_empty())).then(|| row().flex_wrap().gap(px(4.)).child(quiet("To", c)).children(letter.to.iter().map(|t| ui::badge(t.clone(), c.lift, c.foreground).max_w(px(220.)))));
    // As it was written: a letter is a stranger's, and what it says must not fetch or link anything.
    let said = (!words.is_empty()).then(|| {
        let words = worded(div()).debug_selector(|| format!("letter-{id}")).w_full().child(words);
        if alone { ui::scroller(name(id, "words"), words).tall(TALL).wraps(true).into_any_element() } else { words.into_any_element() }
    });
    col().w_full().min_w_0().gap(px(8.)).children(to).children(said).children(more).into_any_element()
}

/// Who, about what and when. The subject goes from beside the name to under it, and `brief` is how much of
/// the first words is seen under that.
fn envelope(turn: &Turn, n: usize, l: &Letter, brief: f32) -> Div {
    let c = turn.c;
    let who = div()
        .min_w_0()
        .truncate()
        .when(!turn.on, |d| d.flex_shrink_0().max_w(px(if ui::narrow() { 96. } else { 150. })))
        .font_weight(if l.unread { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
        .child(party(l));
    let about = |d: Div| turn.flies("subject", n, d.min_w_0().truncate().when(turn.rtl, |d| d.text_right()).text_color(ui::blend(c.muted_fg, c.foreground, turn.t)).child(subject(l)));
    let line = turn
        .row()
        .h(px(turn.mix(18., LINE)))
        .gap(px(turn.mix(8., 6.)))
        .child(who)
        .when(l.unread, |d| d.child(div().flex_shrink_0().size(px(6.)).rounded_full().bg(turn.tone)))
        .when(turn.on && l.count > 1, |d| d.child(quiet(l.count.to_string(), c).flex_shrink_0().opacity(turn.t)))
        .map(|d| if turn.on { d.child(div().flex_1()) } else { d.child(about(div().flex_1())) })
        .when(l.files > 0, |d| d.child(icon(i!("paperclip"), 12., c.muted_fg)))
        .children(l.at.map(|at| quiet(at.brief(), c).flex_shrink_0()));
    // Its room closes behind it when it goes back up.
    let under = div().w_full().h(px(LINE * turn.t)).when(turn.on, |d| d.child(about(div().w_full())));
    let words = (!l.words.is_empty()).then(|| turn.partly(&format!("brief-{n}"), turn.t * brief, || quiet(tools::clip(&crate::wire::one_line(&l.words), 200), c).truncate().when(turn.rtl, |d| d.text_right()).into_any_element())).flatten();
    turn.row()
        .items_start()
        .gap(px(turn.mix(8., 10.)))
        .px(px(turn.mix(0., 12.)))
        .py(px(turn.mix(3., 9.)))
        .text_size(turn.letters())
        .line_height(px(turn.mix(18., LINE)))
        .child(initial(face_of(l), turn, 18., 28.))
        .child(col().flex_1().min_w_0().child(line).child(under).children(words))
}

fn letters(turn: &Turn, list: &[Letter], window: &mut Window, cx: &mut App) -> AnyElement {
    let (id, c) = (turn.id, turn.c);
    if let [only] = list {
        let words = turn.grows("only", || div().w_full().px(px(12.)).pb(px(12.)).child(wrote(id, only, true, c, window, cx)).into_any_element());
        return turn.deal.deal(0, col().w_full().child(envelope(turn, 0, only, 0.)).children(words)).into_any_element();
    }
    let mut lines = Vec::with_capacity(list.len());
    for (n, l) in list.iter().enumerate() {
        if n >= LINES && turn.t <= 0. {
            lines.push(Empty.into_any_element());
            continue;
        }
        let own = name(id, &format!("letter-{n}"));
        let open = window.use_keyed_state(name(&own, "open"), cx, |_, _| false);
        let all = *open.read(cx);
        let brief = motion::follow(name(&own, "brief"), if all { 0. } else { 1. }, motion::GLIDE, window, cx).clamp(0., 1.);
        let head = envelope(turn, n, l, brief);
        let head = if turn.on { press(head, &own, format!("{}, {}", party(l), subject(l)), open, all, c) } else { head.into_any_element() };
        let rest = ui::fold(name(&own, "rest"), all, window, cx, |window, cx| {
            let to = l.link.as_ref().map(|url| small(c).child(link(name(&own, "app"), "Open in Gmail", url)));
            col().w_full().gap(px(8.)).pl(px(50.)).pr(px(12.)).pb(px(10.)).child(wrote(&own, l, false, c, window, cx)).children(to).into_any_element()
        });
        let rest = rest.and_then(|rest| turn.grows(&format!("rest-{n}"), || rest));
        lines.push(turn.deal.deal(n, col().w_full().min_w_0().when(n > 0, |d| d.border_t_1().border_color(c.border.opacity(c.border.a * turn.t))).child(head).children(rest)).into_any_element());
    }
    turn.lines("letters", lines)
}

// ---- a calendar ----

/// A day: a few letters in a line, which stand up into a leaf off a calendar. One that has been `said` by the
/// line over it is only in the folded lines.
fn day(turn: &Turn, when: When, said: bool) -> Div {
    let (c, tone) = (turn.c, turn.tone);
    let part = |left: (f32, f32), top: (f32, f32), w: (f32, f32), h: (f32, f32), size: f32| {
        let tall = px(turn.mix(h.0, h.1));
        div().absolute().left(px(turn.mix(left.0, left.1))).top(px(turn.mix(top.0, top.1))).w(px(turn.mix(w.0, w.1))).h(tall).line_height(tall).text_center().text_size(px(size)).font_weight(FontWeight::SEMIBOLD)
    };
    div()
        .relative()
        .flex_shrink_0()
        .w(px(turn.mix(46., 40.)))
        .h(px(turn.mix(18., if said { 18. } else { 52. })))
        .rounded(px(turn.mix(6., 9.)))
        .overflow_hidden()
        .bg(turn.ground())
        .when(said, |d| d.opacity(1. - turn.t))
        .child(part((0., 0.), (0., 0.), (26., 40.), (18., 15.), 9.).bg(tone.opacity(0.2)).text_color(tone).child(when.day.format("%b").to_string().to_uppercase()))
        .child(part((26., 0.), (0., 15.), (20., 40.), (18., 22.), half(turn.mix(11., 17.))).child(when.day.format("%-d").to_string()))
        .when(turn.t > 0., |d| d.child(part((0., 0.), (18., 37.), (46., 40.), (12., 12.), 9.).opacity(late(turn.t)).text_color(c.muted_fg).child(when.day.format("%a").to_string())))
}

fn faces(who: &[String]) -> Div {
    row().flex_shrink_0().children(who.iter().take(5).enumerate().map(|(n, who)| ui::initial(who, 18.).when(n > 0, |d| d.ml(px(-5.))))).when(who.len() > 5, |d| d.child(div().ml(px(4.)).text_size(px(12.)).child(format!("+{}", who.len() - 5))))
}

fn agenda(turn: &Turn, list: &[Event]) -> AnyElement {
    let (id, c, tone) = (turn.id, turn.c, turn.tone);
    let lines = list.iter().enumerate().map(|(n, e)| {
        // A day is said once, by the first thing in it.
        let said = n > 0 && list[n - 1].start.map(|s| s.day) == e.start.map(|s| s.day);
        let date = e.start.map_or_else(|| div().flex_shrink_0().w(px(turn.mix(46., 40.))), |at| day(turn, at, said));
        let title = div().min_w_0().truncate().when(turn.rtl, |d| d.text_right()).font_weight(FontWeight::MEDIUM).when(e.cancelled, |d| d.line_through().text_color(c.muted_fg));
        let title = match e.link.as_ref().filter(|_| turn.on) {
            Some(url) => title.child(link(name(id, &format!("event-{n}")), &e.title, url)),
            None => title.child(e.title.clone()),
        };
        let time = || hours(e).map(|h| turn.flies("hours", n, quiet(h, c).flex_shrink_0().line_height(px(18.))));
        let head = turn.row().h(px(turn.mix(18., LINE))).gap(px(8.)).child(title.flex_1()).when(!turn.on, |d| d.children(time()));
        let place = e.place.as_ref().filter(|_| turn.on).map(|place| quiet(format!("\u{b7} {place}"), c).line_height(px(18.)).truncate().opacity(motion::smooth((turn.t - 0.8) / 0.2)));
        let under = turn.row().h(px(18. * turn.t)).items_start().gap(px(4.)).when(turn.on, |d| d.children(time()).children(place));
        let about = e.about.as_ref().filter(|_| list.len() == 1).and_then(|about| turn.grows("about", || quiet(about.clone(), c).text_color(c.foreground).pt(px(4.)).into_any_element()));
        let people = (!e.guests.is_empty() || e.meet.is_some()).then(|| turn.grows(&format!("people-{n}"), || {
            turn.row().pt(px(4.)).gap(px(10.)).text_color(c.muted_fg).child(faces(&e.guests)).children(e.meet.as_ref().map(|url| div().min_w_0().text_size(px(12.)).text_color(tone).child(link(name(id, &format!("meet-{n}")), "Join the call", url)))).into_any_element()
        })).flatten();
        let bar = div().flex_shrink_0().self_stretch().py(px(turn.mix(2., 0.))).child(div().h_full().w(px(3.)).rounded_full().bg(tone.opacity(if e.cancelled { 0.3 } else { 0.8 })));
        let line = div()
            .flex()
            .when(turn.rtl, |d| d.flex_row_reverse())
            .items_start()
            .w_full()
            .min_w_0()
            .gap(px(turn.mix(8., 10.)))
            .px(px(turn.mix(0., 12.)))
            .py(px(turn.mix(3., 7.)))
            .text_size(turn.letters())
            .line_height(px(turn.mix(18., LINE)))
            .child(date)
            .child(bar)
            .child(col().flex_1().min_w_0().child(head).child(under).children(about).children(people));
        turn.deal.deal(n, line).into_any_element()
    });
    turn.lines("agenda", lines.collect())
}

// ---- files, slides and names ----

fn files(turn: &Turn, list: &[File], window: &mut Window, cx: &mut App) -> AnyElement {
    let (id, c, t) = (turn.id, turn.c, turn.t);
    let chips = list.iter().map(|f| (wide(&f.title, 12., window) + 33.).min(220.)).collect();
    Board { part: "files", chips, tile: (168., 104.), gap: 8., pad: 10. }.draw(turn, |n, at| {
        let f = &list[n];
        let (glyph, tone) = face(f.sort, c);
        let facts: Vec<String> = [f.at.map(When::brief), f.owner.clone(), f.bytes.filter(|b| *b > 0).map(ui::bytes)].into_iter().flatten().collect();
        let mark = row().absolute().left(px(turn.mix(8., 10.))).top(px(turn.mix(5., 10.))).size(px(turn.mix(12., 28.))).justify_center().rounded(px(turn.mix(3., 8.))).bg(tone.opacity(0.14 * t)).child(sign(glyph, turn.mix(12., 15.), tone));
        let title = div()
            .absolute()
            .left(px(turn.mix(25., 10.)))
            .top(px(turn.mix(1., 44.)))
            .w(px((at.w - turn.mix(32., 20.)).max(0.)))
            .text_size(px(12.))
            .line_height(px(turn.mix(20., 16.)))
            .font_weight(FontWeight::MEDIUM)
            .map(|d| if t < 0.5 { d.truncate() } else { d.line_clamp(2).text_ellipsis() })
            .child(f.title.clone());
        let tile = div()
            .id(name(id, &format!("file-{n}")))
            .debug_selector(|| format!("file-{id}-{n}"))
            .relative()
            .size_full()
            .overflow_hidden()
            .rounded(px(turn.mix(11., 10.)))
            .bg(turn.ground())
            .child(mark)
            .child(title)
            .when(t > 0., |d| {
                d.child(quiet(facts.join(" \u{b7} "), c).absolute().left(px(10.)).bottom(px(10.)).w(px((at.w - 20.).max(0.))).truncate().opacity(late(t)))
                    .when(f.starred, |d| d.child(div().absolute().right(px(10.)).top(px(18.)).opacity(late(t)).child(icon(i!("star-fill"), 12., c.warning))))
            });
        let hover = c.hover;
        match f.link.clone().filter(|_| turn.on) {
            Some(url) => reach(tile.role(Role::Link).aria_label(f.title.clone()).cursor_pointer().hover(move |s| s.bg(hover)).tooltip(ui::tip_of("Open in Drive")), c).on_click(move |_, _, cx| cx.open_url(&url)).into_any_element(),
            None => tile.into_any_element(),
        }
    }, window, cx)
}

fn slides(turn: &Turn, list: &[String], window: &mut Window, cx: &mut App) -> AnyElement {
    let (c, t, tone) = (turn.c, turn.t, turn.tone);
    let read: Vec<(String, String, f32)> = list
        .iter()
        .enumerate()
        .map(|(n, words)| {
            let mut lines = words.lines().filter(|l| !l.trim().is_empty());
            let title = lines.next().unwrap_or("No words").to_string();
            (title, lines.collect::<Vec<_>>().join("\n"), wide(&(n + 1).to_string(), 12., window))
        })
        .collect();
    let chips = read.iter().map(|(title, _, number)| (wide(title, 12., window) + number + 36.).min(220.)).collect();
    Board { part: "slides", chips, tile: (208., 137.), gap: 10., pad: 10. }.draw(turn, |n, at| {
        let (title, words, number) = &read[n];
        let left = turn.mix(29. + number, 12.);
        // A title of two lines pushes the words down.
        let down = if at.w < 24. || title.chars().count() > 27 { 50. } else { 33. };
        let sheet = div()
            .absolute()
            .left_0()
            .right_0()
            .top_0()
            .h(px((at.h - 20. * t).max(0.)))
            .rounded(px(turn.mix(11., 8.)))
            .bg(turn.ground())
            .overflow_hidden()
            .when(t < 1., |d| d.child(div().absolute().left(px(8.)).top(px(5.)).opacity((1. - t * 2.).max(0.)).child(icon(i!("gallery-vertical-end"), 12., tone))))
            .child(
                div()
                    .absolute()
                    .left(px(left))
                    .top(px(turn.mix(1., 12.)))
                    .w(px((at.w - left - turn.mix(6., 12.)).max(0.)))
                    .text_size(px(half(turn.mix(12., 13.))))
                    .line_height(px(turn.mix(20., 17.)))
                    .font_weight(FontWeight::MEDIUM)
                    .map(|d| if t < 0.5 { d.truncate() } else { d.line_clamp(2).text_ellipsis() })
                    .child(title.clone()),
            )
            .when(t > 0., |d| d.child(div().absolute().left(px(12.)).top(px(down)).w(px((at.w - 24.).max(0.))).opacity(late(t)).text_size(px(10.)).line_height(px(14.)).text_color(c.muted_fg).line_clamp(4).text_ellipsis().child(words.clone())));
        // Its number stands in the chip and then under the slide. On the way it would cross the slide's words.
        let number = |seen: f32| small(c).absolute().opacity(seen.clamp(0., 1.)).child((n + 1).to_string());
        div()
            .relative()
            .size_full()
            .child(sheet)
            .when(t < 0.4, |d| d.child(number(1. - t * 3.).left(px(25.)).top(px(3.))))
            .when(t > 0.4, |d| d.child(number(late(t)).left_0().bottom_0().text_color(tone)))
            .into_any_element()
    }, window, cx)
}

fn names(turn: &Turn, call: &Google, list: &[Named], window: &mut Window, cx: &mut App) -> AnyElement {
    let (c, t) = (turn.c, turn.t);
    let chips = list.iter().map(|n| (wide(&n.title, 12., window) + 33.).min(220.)).collect();
    Board { part: "names", chips, tile: (f32::INFINITY, 30.), gap: 0., pad: 5. }.draw(turn, |n, at| {
        let one = &list[n];
        let left = turn.mix(25., 32.);
        let end = one.about.as_ref().filter(|_| t > 0.).map(|about| quiet(about.clone(), c).absolute().right(px(7.)).top(px(7.)).max_w(px(at.w * 0.5)).truncate().opacity(late(t)));
        let room = at.w - left - turn.mix(6., if one.about.is_some() { at.w * 0.5 } else { 7. });
        div()
            .relative()
            .size_full()
            .overflow_hidden()
            .rounded(px(11.))
            .bg(c.lift.opacity(c.lift.a * (1. - t)))
            .child(div().absolute().left(px(turn.mix(6., 7.))).top(px(turn.mix(3.5, 7.5))).child(sign(glyph(call), turn.mix(12., 14.), turn.tone)))
            .child(div().absolute().left(px(left)).top(px(turn.mix(1., 5.))).w(px(room.max(0.))).truncate().text_size(px(half(turn.mix(12., 13.)))).line_height(px(LINE)).font_weight(FontWeight::MEDIUM).child(one.title.clone()))
            .children(end)
            .into_any_element()
    }, window, cx)
}

/// Somebody, and what they may do.
fn people(turn: &Turn, list: &[Named]) -> AnyElement {
    let lines = list.iter().enumerate().map(|(n, one)| {
        let role = one.about.clone().map(|role| row().flex_shrink_0().h(px(LINE)).px(px(8.)).rounded_full().bg(turn.tone.opacity(0.12)).text_size(px(12.)).text_color(turn.tone).child(role));
        let line = turn
            .row()
            .gap(px(turn.mix(8., 10.)))
            .px(px(turn.mix(0., 12.)))
            .py(px(turn.mix(2., 6.)))
            .text_size(turn.letters())
            .line_height(px(LINE))
            .child(initial(&one.title, turn, 18., 26.))
            .child(div().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(one.title.clone()))
            .children(role);
        turn.deal.deal(n, line).into_any_element()
    });
    turn.lines("people", lines.collect())
}

// ---- cells ----

/// What a column is called: A to Z, then AA.
fn letters_of(mut column: usize) -> String {
    let mut out = String::new();
    loop {
        out.insert(0, (b'A' + (column % 26) as u8) as char);
        if column < 26 {
            return out;
        }
        column = column / 26 - 1;
    }
}

/// Cells with their letters and numbers round them. They come in as a wave from the first, and the rows that
/// a folded line has no room for slide out from under the last of its own.
fn grid(turn: &Turn, g: &Grid) -> AnyElement {
    let (id, c, tone) = (turn.id, turn.c, turn.tone);
    let columns = g.rows.iter().map(Vec::len).max().unwrap_or(0).min(26);
    let cell = || div().flex_1().min_w(px(84.)).px(px(8.)).truncate().border_l_1().border_color(c.border);
    let side = |text: String| div().flex_shrink_0().w(px(34.)).text_center().text_color(tone).bg(tone.opacity(0.1)).child(text);
    let head = div().flex().w_full().text_color(tone).bg(tone.opacity(0.1)).child(side(String::new()).bg(transparent_black())).children((0..columns).map(|n| cell().text_center().child(letters_of(g.from.0 + n))));
    let line = |r: usize| {
        let cells = (0..columns).map(|n| cell().child(div().truncate().opacity(turn.deal.seen(r + n)).child(g.rows[r].get(n).cloned().unwrap_or_default())));
        div().flex().w_full().border_t_1().border_color(c.border).child(side((g.from.1 + r + 1).to_string())).children(cells)
    };
    let few = g.rows.len().min(LINES);
    let rest = (g.rows.len() > few).then(|| turn.grows("rows", || col().w_full().children((few..g.rows.len()).map(line)).into_any_element())).flatten();
    let table = col().w_full().min_w(px(34. + 84. * columns as f32)).font_family(MONO).text_size(px(12.)).line_height(px(24.)).child(head).children((0..few).map(line)).children(rest);
    let more = |n: usize| quiet(format!("+{n} more {}", if n == 1 { "row" } else { "rows" }), c).pt(px(6.)).into_any_element();
    let (folded, open) = (g.total - few, g.total - g.rows.len());
    col()
        .w_full()
        .min_w_0()
        .p(px(turn.mix(0., 8.)))
        .child(div().id(name(id, "cells")).w_full().rounded(px(9.)).bg(c.card).overflow_x_scroll().restrict_scroll_to_axis().child(table))
        .children((folded > 0).then(|| turn.shrinks("more", || more(folded))).flatten())
        .children((open > 0).then(|| turn.grows("beyond", || more(open))).flatten())
        .into_any_element()
}

// ---- a talk, tasks, a page and the rest ----

/// A talk: lines, whose words come out of them into bubbles.
fn talk(turn: &Turn, list: &[Said]) -> AnyElement {
    let (c, t) = (turn.c, turn.t);
    let lines = list.iter().enumerate().map(|(n, s)| {
        // One who goes on speaking is named once.
        let again = n > 0 && list[n - 1].who == s.who;
        let seen = if again { (1. - t * 3.).max(0.) } else { 1. };
        let words = if s.words.is_empty() { "No words".to_string() } else { s.words.clone() };
        let said = |d: Div, words: String| turn.flies("words", n, d.min_w_0().text_color(ui::blend(c.muted_fg, c.foreground, t)).child(words));
        let time = s.at.map(|at| turn.flies("time", n, quiet(at.brief(), c).flex_shrink_0().opacity(seen)));
        let who = div().flex_shrink_0().max_w(px(if ui::narrow() { 96. } else { 150. })).truncate().text_size(px(12.)).font_weight(FontWeight::MEDIUM).opacity(seen).child(s.who.clone());
        let head = turn
            .row()
            .h(px(turn.mix(18., if again { 0. } else { 18. })))
            .gap(px(turn.mix(8., 6.)))
            .child(who)
            .when(!turn.on, |d| d.child(said(div().flex_1().truncate().when(turn.rtl, |d| d.text_right()), crate::wire::one_line(&words))))
            .children(time);
        let key = (turn.here, turn.id, "bubble", n);
        // Going back, the words are in their line already and only the bubble's room is left.
        let bubble = if turn.on {
            let ground = if s.who == "You" { turn.tone.opacity(0.18 * t) } else { c.card.opacity(t) };
            let bubble = div().flex().when(turn.rtl, |d| d.flex_row_reverse()).w_full().pt(px(3.)).child(div().min_w_0().max_w_full().px(px(11.)).py(px(6.)).rounded(px(13.)).when(!again, |d| d.rounded_tl(px(4.))).bg(ground).child(said(div(), words)));
            if t < 1. { motion::opening(key, t, bubble).loose().into_any_element() } else { motion::measured(key, bubble).into_any_element() }
        } else {
            motion::room(key, t).into_any_element()
        };
        let reactions = (!s.reactions.is_empty()).then(|| turn.grows(&format!("reactions-{n}"), || turn.row().flex_wrap().pt(px(3.)).gap(px(4.)).children(s.reactions.iter().map(|(sign, count)| ui::badge(format!("{sign} {count}"), c.lift, c.foreground))).into_any_element())).flatten();
        let line = turn
            .row()
            .items_start()
            .gap(px(8.))
            .px(px(turn.mix(0., 12.)))
            .py(px(3.))
            .text_size(turn.letters())
            .line_height(px(turn.mix(18., LINE)))
            .child(div().flex_shrink_0().when(again, |d| d.h(px(turn.mix(18., 0.)))).child(initial(&s.who, turn, 18., 24.).opacity(seen)))
            .child(col().flex_1().min_w_0().child(head).child(bubble).children(reactions));
        turn.deal.deal(n, line).into_any_element()
    });
    turn.lines("talk", lines.collect())
}

fn todos(turn: &Turn, list: &[Todo], window: &mut Window, cx: &mut App) -> AnyElement {
    let (id, c, t, tone) = (turn.id, turn.c, turn.t, turn.tone);
    let mut lines = Vec::with_capacity(list.len());
    for (n, one) in list.iter().enumerate() {
        // The box turns into a tick while the reader looks on.
        let mark = motion::turning(name(id, &format!("tick-{n}")), if one.done { i!("circle-check") } else { i!("circle") }, 15., if one.done { tone } else { c.muted_fg }, window, cx);
        let title = div().min_w_0().flex_1().truncate().when(turn.rtl, |d| d.text_right()).when(one.done, |d| d.line_through().text_color(c.muted_fg)).child(one.title.clone());
        let due = one.due.map(|due| row().flex_shrink_0().h(px(18.)).px(px(8. * t)).rounded_full().bg(tone.opacity(0.12 * t)).text_size(px(12.)).text_color(ui::blend(c.muted_fg, tone, t)).child(due.date()));
        let head = turn.row().h(px(turn.mix(18., LINE))).gap(px(8.)).child(title).when(one.starred, |d| d.child(icon(i!("star-fill"), 12., c.warning))).children(due);
        let about = one.about.as_ref().and_then(|about| turn.grows(&format!("about-{n}"), || quiet(tools::first_line(about), c).truncate().when(turn.rtl, |d| d.text_right()).into_any_element()));
        let line = turn
            .row()
            .items_start()
            .gap(px(turn.mix(8., 10.)))
            .px(px(turn.mix(0., 12.)))
            .py(px(turn.mix(3., 6.)))
            .text_size(turn.letters())
            .line_height(px(turn.mix(18., LINE)))
            .child(div().flex_shrink_0().pt(px(turn.mix(1.5, 2.5))).child(mark))
            .child(col().flex_1().min_w_0().child(head).children(about));
        lines.push(turn.deal.deal(n, line).into_any_element());
    }
    turn.lines("todos", lines)
}

/// A page: its name and its first words, and then all of it on paper. The bar at its side is the same one.
fn paper(turn: &Turn, call: &Google, title: Option<&String>, words: &str, window: &mut Window, cx: &mut App) -> AnyElement {
    let (id, c, t) = (turn.id, turn.c, turn.t);
    let first = (t < 1.).then(|| div().min_w_0().flex_1().truncate().when(turn.rtl, |d| d.text_right()).text_color(c.muted_fg).opacity((1. - t * 2.).max(0.)).child(tools::clip(&crate::wire::one_line(words), 240)));
    let head = turn
        .row()
        .h(px(if title.is_some() { turn.mix(18., 22.) } else { turn.mix(18., 0.) }))
        .gap(px(8.))
        .overflow_hidden()
        .children(title.map(|title| div().min_w_0().truncate().when(t < 1., |d| d.flex_shrink_0().max_w(relative(0.6))).font_weight(FontWeight::SEMIBOLD).child(title.clone())))
        .children(first);
    let body = turn.grows("page", || {
        // A paragraph of a document ends with its line, which markdown would run into the next one.
        let words = if call.service == Service::Docs { words.replace('\n', "\n\n") } else { words.to_string() };
        let (shown, more) = whole(id, words, window, cx);
        col().w_full().min_w_0().pt(px(4.)).child(ui::scroller(name(id, "page"), reading(name(id, "words"), shown, cx)).tall(TALL).wraps(true)).children(more).into_any_element()
    });
    let bar = div().flex_shrink_0().self_stretch().py(px(turn.mix(2., 0.))).child(div().h_full().w(px(3.)).rounded_full().bg(turn.tone));
    let sheet = turn
        .row()
        .items_start()
        .gap(px(turn.mix(8., 12.)))
        .px(px(turn.mix(0., 12.)))
        .py(px(turn.mix(3., 12.)))
        .rounded(px(9.))
        .bg(c.card.opacity(t))
        .text_size(turn.letters())
        .line_height(px(turn.mix(18., LINE)))
        .child(bar)
        .child(col().flex_1().min_w_0().child(head).children(body));
    turn.deal.deal(0, div().w_full().p(px(turn.mix(0., 8.))).child(sheet)).into_any_element()
}

fn facts(turn: &Turn, list: &[(String, String)]) -> AnyElement {
    let c = turn.c;
    let chips = turn.shrinks("chips", || {
        let chips = list.iter().take(CHIPS).map(|(key, said)| row().max_w(px(260.)).h(px(22.)).gap(px(5.)).px(px(8.)).rounded_full().bg(c.lift).text_size(px(12.)).child(div().flex_shrink_0().text_color(c.muted_fg).child(key.clone())).child(div().min_w_0().truncate().child(said.clone())));
        turn.row().flex_wrap().gap(px(4.)).children(chips).children((list.len() > CHIPS).then(|| quiet(format!("+{} more", list.len() - CHIPS), c))).into_any_element()
    });
    let sheet = turn.grows("sheet", || {
        let lines = list.iter().map(|(key, said)| div().flex().w_full().gap(px(12.)).text_size(px(12.)).line_height(px(LINE)).child(div().w(px(112.)).max_w(relative(0.4)).flex_shrink_0().text_color(c.muted_fg).child(key.clone())).child(div().flex_1().min_w_0().child(said.clone())));
        col().w_full().px(px(12.)).py(px(8.)).gap(px(2.)).children(lines).into_any_element()
    });
    col().w_full().children(chips).children(sheet).into_any_element()
}

/// How far a change has got. Under a folded line it says so for a moment, and goes.
fn stamp(turn: &Turn, call: &Google, tool: &ToolRef, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let active = tool.active();
    let since = motion::since(name(turn.id, "made"), &active, STAY, window, cx);
    let seen = if active { 1. } else { turn.t.max(1. - motion::smooth((since - 0.75) / 0.25)) };
    let words = match call.act {
        _ if active => doing(call),
        Act::Send => "Sent",
        Act::Delete => "Removed",
        _ => "Saved",
    };
    let tone = if active { turn.tone } else { turn.c.success };
    let mark = motion::turning(name(turn.id, "stamp"), if active { glyph(call) } else { i!("check") }, 14., tone, window, cx);
    let said = motion::saying(name(turn.id, "stamped"), words, LINE, window, cx);
    turn.partly("stamp", seen, || {
        turn.row().h(px(30.)).gap(px(8.)).px(px(turn.mix(2., 12.))).text_size(px(12.)).text_color(tone).child(mark).child(said).child(div().flex_1()).when(active, |d| d.child(scene::at_work(call.service, tone))).into_any_element()
    })
}

fn drawn(turn: &Turn, call: &Google, answer: &Answer, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    Some(match &answer.shown {
        Shown::Unknown => return None,
        Shown::Nothing => return turn.grows("nothing", || quiet("Nothing found.", turn.c).px(px(12.)).py(px(8.)).into_any_element()),
        Shown::Letters(l) => letters(turn, l, window, cx),
        Shown::Events(l) => agenda(turn, l),
        Shown::Files(l) => files(turn, l, window, cx),
        Shown::Page(title, words) => paper(turn, call, title.as_ref(), words, window, cx),
        Shown::Grid(g) => grid(turn, g),
        Shown::Slides(l) => slides(turn, l, window, cx),
        Shown::Talk(l) => talk(turn, l),
        Shown::Todos(l) => todos(turn, l, window, cx),
        Shown::Names(l) => names(turn, call, l, window, cx),
        Shown::People(l) => people(turn, l),
        Shown::Facts(l) if l.is_empty() => return None,
        Shown::Facts(l) => facts(turn, l),
    })
}

/// A quiet ground in the app's colour, which comes with the opened step.
fn framed(turn: &Turn) -> Div {
    col().relative().w_full().min_w_0().overflow_hidden().rounded(px(12.)).bg(ui::blend(turn.c.card, turn.tone, 0.08).opacity(turn.t))
}

/// What stands under a step's line, folded and open: the app at work, then what it found, or what is changed.
/// `here` is the view it is in, since a thread can be open twice.
#[allow(clippy::too_many_arguments)]
pub fn slip(id: &str, tool: &ToolRef, on: bool, rtl: bool, here: EntityId, c: &Colors, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let call = google::google(tool)?;
    let t = motion::follow(name(id, "morph"), if on { 1. } else { 0. }, MORPH, window, cx).clamp(0., 1.);
    let deal = Deal::of(id, &call, tool, window, cx);
    let answer = google::read(tool)?;
    let active = tool.active();
    // The step says what went wrong, or shows the answer as anybody's.
    if answer.failed || unread(&call, &answer, tool) {
        return None;
    }
    let turn = Turn { id, here, on, t, rtl, deal, tone: ink(&call, c), c };
    let body = drawn(&turn, &call, &answer, window, cx);
    let work = || div().w_full().px(px(turn.mix(0., 12.))).py(px(turn.mix(0., 8.))).child(working(&call, rtl, c));
    let held = if call.act != Act::Read {
        let light = motion::sweep(name(id, "light"), &active, turn.tone, window, cx);
        let stamp = stamp(&turn, &call, tool, window, cx);
        (body.is_some() || stamp.is_some()).then(|| framed(&turn).children(light).children(body).children(stamp))
    } else if active {
        Some(framed(&turn).children(body).child(work()))
    } else if deal.landed < 0.99 {
        // What was found takes the place of the scene, from where that stood.
        let way = motion::smooth(deal.landed / 0.5);
        let tall = turn.mix(30., 46.) * (1. - way);
        let body = body.map(|body| if way < 1. { motion::opening((here, id, "found"), way, body).into_any_element() } else { body });
        Some(framed(&turn).children(body).child(div().w_full().h(px(tall))).when(way < 1., |d| d.child(div().absolute().top_0().left_0().right_0().opacity((1. - way * 1.6).max(0.)).child(work()))))
    } else {
        body.map(|body| framed(&turn).child(body))
    };
    held.map(|held| held.debug_selector(|| format!("google-{id}")).into_any_element())
}

/// An answer that nothing here can read.
fn unread(call: &Google, answer: &Answer, tool: &ToolRef) -> bool {
    call.act == Act::Read && !tool.active() && answer.shown == Shown::Unknown
}

/// What an opened step has besides its slip: the way to the app, and the data itself.
pub fn draw(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> AnyElement {
    let (Some(call), Some(answer)) = (google::google(tool), google::read(tool)) else { return Empty.into_any_element() };
    let c = colors(cx);
    if unread(&call, &answer, tool) || answer.failed && call.act == Act::Read {
        return served::theirs(id, tool, window, cx);
    }
    let body = if answer.failed {
        // What did not get made is still worth reading.
        let said = tools::reply(tool).text;
        let error = (!said.trim().is_empty()).then(|| failure(name(id, "error"), said, &c).into_any_element());
        let turn = Turn { id, here: window.current_view(), on: true, t: 1., rtl: false, deal: Deal { from: (0., 0.), landed: 1. }, tone: ink(&call, &c), c: &c };
        let tried = drawn(&turn, &call, &answer, window, cx).map(|tried| framed(&turn).child(tried).into_any_element());
        [error, tried]
    } else {
        [None, None]
    };
    let open = answer.link.as_ref().map(|url| div().min_w_0().text_size(px(12.)).text_color(ink(&call, &c)).child(link(name(id, "app"), &format!("Open in {}", call.service.name()), url)));
    let withheld = (answer.withheld > 0).then(|| quiet(format!("Google left out {} by its own filters.", answer.withheld), &c));
    let raw = (!answer.data.is_null()).then(|| json::raw(id, &answer.data, window, cx));
    col().debug_selector(|| format!("google-open-{id}")).w_full().gap(px(8.)).children(body.into_iter().flatten()).children(open).children(withheld).children(raw).into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_column_is_called_as_in_a_sheet() {
        assert_eq!([0, 25, 26, 51, 52, 701, 702].map(letters_of), ["A", "Z", "AA", "AZ", "BA", "ZZ", "AAA"]);
    }

    /// Nothing is left half there once all of it has come, and nothing is there before.
    #[test]
    fn what_was_found_comes_in_turn_and_all_of_it() {
        let at = |landed: f32| Deal { from: (0., 0.), landed };
        assert!((0..40).all(|n| at(1.).seen(n) > 0.999 && at(0.).seen(n) == 0.));
        assert!(at(0.4).seen(0) > at(0.4).seen(3));
    }

    #[test]
    fn boxes_go_on_in_the_next_row_where_one_is_full() {
        let (spots, tall) = flow(&[(60., 20.), (30., 30.), (50., 20.), (500., 10.)], 5., 100.);
        assert_eq!(spots.iter().map(|s| (s.x, s.y, s.w)).collect::<Vec<_>>(), [(0., 0., 60.), (65., 0., 30.), (0., 35., 50.), (0., 60., 100.)]);
        assert_eq!((tall, flow(&[], 5., 100.).1), (70., 0.));
    }

    /// A step that is folded or open is exactly there, or its words would stand between two pixels.
    #[test]
    fn a_box_begins_and_ends_in_its_places() {
        let (a, b) = (Spot { x: 0., y: 4., w: 90., h: 22. }, Spot { x: 186., y: 10., w: 168., h: 104. });
        assert_eq!((a.to(b, 0.), a.to(b, 1.), a.to(b, 0.5).w), (a, b, 129.));
    }
}
