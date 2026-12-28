//! The steps of a thread: what each says, what it holds, how it folds and how far it has got. A step is a
//! line: its mark, its title, its readings. A group is a line that holds lines, and what a line holds
//! comes out under it. How all of it looks and moves is a [`Design`], and the reader picks one: `stage`
//! makes one strip of all the work of a turn, `cards` is the web client's, `timeline` strings the steps
//! on one line.

mod cards;
mod stage;
mod timeline;
mod walk;

pub use walk::{Walk, gives_way, reach, stop};

use crate::theme::px;
use crate::{
    fold::{Item, Kind, Role},
    groups::{self, Group, Part, Sort, Tally},
    i,
    motion::{self, Feel},
    prefs,
    theme::{Colors, MONO, colors},
    thread::ThreadView,
    tools,
    transcript::{kind_glyph, prose},
    ui::{self, Glyph, col, icon, row, time},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

/// The column a mark stands in, the room before it and the room after it.
pub const MARK: f32 = 16.;
pub const PAD: f32 = 10.;
pub const GAP: f32 = 8.;
/// Where words start inside a line.
pub const TITLE: f32 = PAD + MARK + GAP;
/// How tall a line's first row of words is.
pub const LINE: f32 = 24.;
const ROUND: f32 = 9.;
/// The air under a row that shows while what holds it is folded.
pub const PEEKED: f32 = 4.;
/// How much of a folded thought shows while it is a block: three of its lines.
const PEEK: f32 = 66.;

/// The disc a mark lies on and the mark itself, against the size of the words beside them.
fn sizes() -> (f32, f32) {
    if ui::narrow() { (22., 15.) } else { (20., 14.) }
}

/// How far the steps that a line holds stand in from it: their marks begin where its title does.
pub fn nest() -> f32 {
    MARK + GAP + (sizes().0 - MARK) / 2.
}

/// A step coming in. It goes a little past its end, which is the mark landing.
const COME: Feel = Feel(0.46, 0.74);
fn paced(feel: Feel, cx: &App) -> Feel {
    Feel(feel.0 * design(cx).pace(), feel.1)
}

/// `COME` as the reader's design has it.
pub fn come(cx: &App) -> Feel {
    paced(COME, cx)
}

/// What a step holds, and the lines of a group, which take longer because they come one by one.
const TURN: Feel = Feel(0.34, 0.92);
pub const DEAL: Feel = Feel(0.46, 0.94);

/// How much of line `n` is still to come while what holds it is this far open. Each is a little
/// behind the one over it; past the first dozen they come together.
pub fn hidden(turned: f32, n: usize, count: usize) -> f32 {
    let last = count.clamp(2, 12) - 1;
    let late = 0.5 * n.min(last) as f32 / last as f32;
    1. - motion::smooth((turned - late) / 0.5)
}

/// One way the steps can look and move. What a step says, what it holds and what pressing it does are the
/// same in all of them. To add one: a file beside `cards` with this in it, its name in `prefs::Steps`
/// and in `design`, and its picture in Settings (`appearance::DESIGNS`).
pub trait Design {
    /// `held` is what the step holds, which is there for as long as any of it can be seen.
    fn draw(&self, thread: &ThreadView, step: Step, pose: &Pose, held: Option<AnyElement>, window: &mut Window, cx: &mut Context<ThreadView>) -> AnyElement;

    /// The room between two steps of the page.
    fn gap(&self) -> f32;

    /// How long its movements take, against those of the cards.
    fn pace(&self) -> f32 {
        1.
    }

    /// How many steps an opened group shows before it is asked for the ones that came first.
    fn most(&self) -> usize {
        usize::MAX
    }

    /// A turn is a chapter: its work one line that says what the agent is
    /// on, and its end a summary.
    fn chapters(&self) -> bool {
        false
    }

    /// How far its steps reach out past the column of words on both sides, so that what is seen of them
    /// begins where the words do.
    fn outset(&self) -> f32 {
        0.
    }

    /// One of the rows that a line holds, a level further in than that line.
    fn nested(&self, row: AnyElement, _: Nested, rtl: bool, _: &Colors) -> AnyElement {
        div().w_full().map(|d| if rtl { d.pr(px(nest())) } else { d.pl(px(nest())) }).child(row).into_any_element()
    }

    /// Something that stands among steps and is none itself: a note, the clock of calls made side by side
    /// or, where it `skips`, the way to the steps before.
    fn beside(&self, what: AnyElement, _by: Joined, _skips: bool, _rtl: bool, _: &Colors) -> AnyElement {
        what
    }

    /// What joins two rows of the page where they meet, drawn behind them.
    fn joint(&self, _at: Joint, _by: Joined, _rtl: bool, _: &Colors) -> Option<AnyElement> {
        None
    }
}

/// The design this reader has chosen.
pub fn design(cx: &App) -> &'static dyn Design {
    of(prefs::get(cx).steps)
}

pub fn of(steps: prefs::Steps) -> &'static dyn Design {
    match steps {
        prefs::Steps::Stage => &stage::Stage,
        prefs::Steps::Cards => &cards::Cards,
        prefs::Steps::Timeline => &timeline::Timeline,
    }
}

/// Where two rows of the page meet.
#[derive(Clone, Copy)]
pub enum Joint {
    /// The room under a step that has another after it, this tall.
    Foot(f32),
    /// The mark of the line that says what the turn is doing, right after a step.
    Status,
}

/// Where one of the rows that a line holds stands among them.
#[derive(Clone, Copy)]
pub struct Nested {
    /// It is a step, and not a note.
    pub step: bool,
    /// The line of what holds it comes down to it, and goes on past it.
    pub reached: bool,
    pub passed: bool,
    /// How much of it has come out of what holds it.
    pub seen: f32,
}

/// Which of the rows round a step are steps as well, read from the same side. A design may join them.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Joined {
    pub above: bool,
    pub below: bool,
}

impl Joined {
    /// The same for the `n`th of the `count` steps that a step like this holds.
    pub fn within(self, n: usize, count: usize) -> Self {
        Self { above: true, below: n + 1 < count || self.below }
    }
}

/// Where a step has got to in everything it does, worked out once for whichever design draws it.
#[derive(Clone, Copy)]
pub struct Pose {
    pub among: Among,
    /// It stands on the page, and not in another step.
    pub alone: bool,
    /// Whether it opens, whether it is open, and how far.
    pub folds: bool,
    pub open: bool,
    pub turned: f32,
    /// How far in it has come, which goes a little past one, and how much of its words is seen.
    pub came: f32,
    pub shown: f32,
    /// How long ago its state changed. One that it has had for a while is at one.
    pub since: f32,
    /// Its own colour, or the one that its state has.
    pub tone: Hsla,
    /// It is read from the right.
    pub rtl: bool,
}

/// How a step that is one of several comes out of what holds them.
#[derive(Clone, Copy, Default)]
pub struct Among {
    /// Its mark is in the header over it, on its way there or back.
    pub piled: bool,
    /// Its mark is one of those the header shows, so it flies there and back.
    pub flies: bool,
    /// How much of the step is still to come out of what holds it.
    pub hidden: f32,
    /// It takes the place of the one before it, so its height does not grow.
    pub stays: bool,
    pub joined: Joined,
}

pub type Detail<'a> = Box<dyn FnOnce(&mut ThreadView, &mut Window, &mut Context<ThreadView>) -> AnyElement + 'a>;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum State {
    Running,
    /// Held until the reader answers.
    Waiting,
    /// Put aside by the reader, until they let it go on.
    Held,
    Failed,
    Done,
}

pub enum Words {
    Said(SharedString),
    /// What a group holds: "Reading 3 files", its count in the colour of its rows.
    Counted(Option<String>, Vec<Tally>),
}

impl Words {
    /// The same without its colours.
    fn plain(&self) -> String {
        match self {
            Words::Said(text) => text.to_string(),
            Words::Counted(lead, tallies) => tallied(lead, tallies).0,
        }
    }
}

pub struct Mark {
    id: String,
    glyph: Glyph,
    logo: Option<String>,
    tone: Hsla,
    live: bool,
}

pub struct Step<'a> {
    pub id: String,
    pub glyph: Glyph,
    /// The mark of the integration that took it, in place of the glyph.
    pub logo: Option<String>,
    pub tone: Hsla,
    pub state: State,
    pub words: Words,
    /// Its title is an address, set as one.
    pub mono: bool,
    /// Its title keeps the quiet voice even when it is open.
    pub muted: bool,
    /// It is a thing of its own among the steps: its mark stays at its head whatever it holds, its name is
    /// never quiet, what it holds stands under that name, and its edge is in its own colour while it works.
    pub signed: bool,
    /// What stands right after its title and says how it is.
    pub tags: Vec<AnyElement>,
    pub server: Option<String>,
    pub file: Option<String>,
    pub caption: Option<String>,
    pub figures: Vec<AnyElement>,
    /// A key at the end of the line, after what is read there.
    pub control: Option<AnyElement>,
    pub detail: Option<Detail<'a>>,
    /// What it shows brings its own ground and fills the card.
    pub bare: bool,
    /// It fills the card too, but with the steps of a worker, which have no ground.
    pub rows: bool,
    /// A line that holds lines: they stand in it edge to edge, on its own columns.
    pub holds: bool,
    /// Standing alone it is a card. A plan and a note are only a line.
    pub framed: bool,
    /// What is under its header while it is folded.
    pub peek: Option<AnyElement>,
    pub marks: Vec<Mark>,
    /// How many steps it holds, where nothing else on its line says so.
    pub count: usize,
    /// What it is on right now, while it is folded.
    pub now: Option<String>,
    pub open: bool,
    pub below: Option<AnyElement>,
    /// The same, when the reader wants it beside the title.
    pub beside: Option<AnyElement>,
    /// It is read from the right, and so is all of its line. Its title decides, unless told otherwise.
    pub rtl: bool,
}

/// Whether an item is drawn as a step. What somebody said is not one, and nor is what went wrong.
pub fn is_one(item: &Item) -> bool {
    !matches!(&item.kind, Kind::Text { role: Role::User | Role::Agent | Role::Notice, .. } | Kind::Error { .. })
}

/// Whether a step is read from the right. Its own words decide, not the ones the app puts before them.
pub fn reads_rtl(item: &Item) -> bool {
    match &item.kind {
        Kind::Tool(tool) => gpui_kit::reads_rtl(&tools::heading(tool).title),
        Kind::Text { text, .. } => gpui_kit::reads_rtl(text),
        Kind::Subagent(s) => gpui_kit::reads_rtl(&s.title()),
        Kind::Plan { entries, markdown, .. } => markdown.as_deref().map_or_else(|| list_reads_rtl(entries), gpui_kit::reads_rtl),
        Kind::AsyncTask { name, .. } => gpui_kit::reads_rtl(name),
        Kind::Shell { command, .. } => gpui_kit::reads_rtl(command),
        _ => false,
    }
}

/// A checklist has its marks on one side, so all of its lines decide together.
pub fn list_reads_rtl(entries: &[serde_json::Value]) -> bool {
    let words: Vec<&str> = entries.iter().filter_map(|e| e["content"].as_str().or(e["text"].as_str())).collect();
    gpui_kit::reads_rtl(&words.join(" "))
}

/// A group has one side: its steps hang on one line, and that cannot be on both. The calls decide,
/// and where there are none, the thoughts.
pub fn group_reads_rtl(g: &Group, items: &[Item]) -> bool {
    let calls: Vec<String> = g.head.into_iter().chain(g.calls(items)).filter_map(|n| items.get(n)?.tool()).map(|t| tools::heading(t).title).collect();
    if !calls.is_empty() {
        return gpui_kit::reads_rtl(&calls.join(" "));
    }
    let thoughts: Vec<&str> = g.marks(items).into_iter().filter_map(|n| if let Kind::Text { text, .. } = &items.get(n)?.kind { Some(text.as_str()) } else { None }).collect();
    gpui_kit::reads_rtl(&thoughts.join(" "))
}

impl<'a> Step<'a> {
    pub fn new(id: impl Into<String>, glyph: Glyph, tone: Hsla, title: impl Into<SharedString>) -> Self {
        let title: SharedString = title.into();
        Self {
            rtl: gpui_kit::reads_rtl(&title),
            id: id.into(),
            glyph,
            logo: None,
            tone,
            state: State::Done,
            words: Words::Said(title),
            mono: false,
            muted: false,
            signed: false,
            tags: Vec::new(),
            server: None,
            file: None,
            caption: None,
            figures: Vec::new(),
            control: None,
            detail: None,
            bare: false,
            rows: false,
            holds: false,
            framed: true,
            peek: None,
            marks: Vec::new(),
            count: 0,
            now: None,
            open: false,
            below: None,
            beside: None,
        }
    }
    pub fn state(mut self, running: bool, waiting: bool, failed: bool) -> Self {
        self.state = if failed { State::Failed } else if waiting { State::Waiting } else if running { State::Running } else { State::Done };
        self
    }
    /// A mark says it in colour, so a name says it in words.
    fn spoken(&self) -> String {
        format!("{}{}", self.words.plain(), match self.state { State::Running => ", running", State::Waiting => ", waiting for you", State::Held => ", paused", State::Failed => ", failed", State::Done => "" })
    }
    /// It is running, or waits to.
    fn at_work(&self) -> bool {
        matches!(self.state, State::Running | State::Waiting)
    }
    pub fn server(mut self, name: Option<String>) -> Self {
        self.server = name;
        self
    }
    pub fn caption(mut self, text: Option<String>) -> Self {
        self.caption = text.filter(|t| !t.trim().is_empty());
        self
    }
    pub fn figure(mut self, figure: Option<impl IntoElement>) -> Self {
        self.figures.extend(figure.map(|f| f.into_any_element()));
        self
    }
    pub fn open(mut self, on: bool) -> Self {
        self.open = on;
        self
    }
    /// Only a line, wherever it stands.
    pub fn bare_line(mut self) -> Self {
        self.framed = false;
        self
    }
    pub fn rtl(mut self, on: bool) -> Self {
        self.rtl = on;
        self
    }
    pub fn detail(mut self, on: bool, detail: impl FnOnce(&mut ThreadView, &mut Window, &mut Context<ThreadView>) -> AnyElement + 'a) -> Self {
        self.detail = on.then(|| Box::new(detail) as Detail<'a>);
        self
    }
}

/// The first line of a step as something to press, by hand or by key, where there is anything to open.
fn pressable(head: Stateful<Div>, thread: &ThreadView, id: &str, pose: &Pose, c: &Colors, cx: &Context<ThreadView>) -> Stateful<Div> {
    let head = stop(head, thread, id, pose.folds, c, cx);
    if !pose.folds {
        return head;
    }
    let (toggle, open, pointed) = (id.to_string(), pose.open, c.foreground.opacity(0.04));
    head.aria_expanded(open)
        .cursor_pointer()
        .hover(move |s| s.bg(pointed))
        .on_click(cx.listener(move |this, _, _, cx| this.toggle(&toggle, !open, cx)))
}

/// The chevron at the end of a line, turned as far as it is open. The pointer brings out what is not `seen`.
fn turner(pose: &Pose, seen: f32, group: &SharedString, c: &Colors) -> Div {
    let (rtl, turned) = (pose.rtl, pose.turned);
    let turn = if rtl { 1. - turned * 0.25 } else { turned * 0.25 };
    row().flex_shrink_0().size(px(14.)).my(px((LINE - 14.) / 2.)).justify_center().opacity(seen).group_hover(group.clone(), |s| s.opacity(1.)).child(icon(if rtl { i!("chevron-left") } else { i!("chevron-right") }, 13., c.muted_fg).with_transformation(Transformation::rotate(percentage(turn))))
}

/// A step's clock. Under a second it is milliseconds, and a narrow page gets the short of it.
pub fn spent(ms: i64) -> String {
    let ms = ms.max(0);
    match ms {
        0..1_000 => format!("{ms}ms"),
        1_000..60_000 if ui::narrow() => if ms < 10_000 { format!("{:.1}s", (ms / 100) as f64 / 10.) } else { format!("{}s", ms / 1000) },
        1_000..60_000 => format!("{}s {}ms", ms / 1000, ms % 1000),
        _ => format!("{}m {}s", ms / 60_000, ms % 60_000 / 1000),
    }
}

/// How long a call has taken or took. A live one waits two seconds before it counts.
fn clock(item: &Item) -> Option<i64> {
    let tool = item.tool()?;
    let started = item.started_at? + tool.waited_ms;
    match item.ended_at {
        _ if tool.active() => Some(tool.waiting_since.unwrap_or_else(crate::platform::now_ms) - started).filter(|ms| *ms >= 2_000),
        Some(end) => Some((end - started).max(0)),
        None => None,
    }
}

/// What a group holds in words, and where in them its figures are.
fn tallied(lead: &Option<String>, tallies: &[Tally]) -> (String, Vec<std::ops::Range<usize>>) {
    let mut text = lead.clone().unwrap_or_default();
    let mut figures = Vec::new();
    for t in tallies {
        if !text.is_empty() {
            text.push_str(" \u{b7} ");
        }
        text.push_str(&t.verb);
        text.push(' ');
        let from = text.len();
        text.push_str(&t.count.to_string());
        figures.push(from..text.len());
        text.push(' ');
        text.push_str(&t.nouns());
    }
    (text, figures)
}

fn counted(lead: &Option<String>, tallies: &[Tally], c: &Colors) -> StyledText {
    let (text, figures) = tallied(lead, tallies);
    let runs: Vec<_> = tallies.iter().zip(figures).map(|(t, at)| (at, HighlightStyle { color: Some(c.kind(&t.kind)), font_weight: Some(FontWeight::SEMIBOLD), ..Default::default() })).collect();
    StyledText::new(text).with_highlights(runs)
}

/// Words on one line. What has no room is scrolled to, sideways. Words read from the right are cut
/// instead: a scroller begins at the left, which is their end.
fn on_a_line(id: SharedString, words: Div, rtl: bool) -> AnyElement {
    if rtl { words.text_right().truncate().into_any_element() } else { ui::scroller(id, words.whitespace_nowrap()).into_any_element() }
}

/// A step's title. `lit` is the light that passes through it while it runs.
fn titled(id: &str, text: SharedString, lit: Option<fn(StyledText) -> motion::Lit>) -> AnyElement {
    let rtl = gpui_kit::reads_rtl(&text);
    let words = match lit {
        Some(lit) => div().child(lit(StyledText::new(text))),
        None => div().child(text),
    };
    on_a_line(format!("{id}-title-line").into(), words, rtl)
}

/// What was typed, under the title. It keeps its own direction, and stands with the title.
fn captioned(id: &str, caption: &str, rtl: bool, c: &Colors) -> Div {
    let caption = crate::wire::one_line(caption);
    let own = gpui_kit::reads_rtl(&caption);
    let words = div().when(rtl, |d| d.text_right()).child(caption);
    div().debug_selector(|| format!("caption-{id}")).mt(px(-4.)).text_size(px(12.)).line_height(px(20.)).text_color(c.muted_fg.opacity(0.75)).child(on_a_line(format!("{id}-caption").into(), words, own))
}

pub fn dotted(parts: Vec<AnyElement>, rtl: bool, c: &Colors) -> Div {
    let mut out: Vec<AnyElement> = Vec::new();
    for part in parts {
        if !out.is_empty() {
            out.push(div().child("\u{b7}").into_any_element());
        }
        out.push(part);
    }
    row().when(rtl, |d| d.flex_row_reverse()).flex_shrink_0().h(px(LINE)).gap(px(4.)).text_size(px(12.)).line_height(px(LINE)).text_color(c.muted_fg).children(out)
}

/// How many marks a folded group shows. The ones after them are only counted.
fn shows(marks: &[Mark]) -> usize {
    marks.len().min(if ui::narrow() { 3 } else { 5 })
}

/// How large a step's title is written.
pub fn title_size() -> Pixels {
    px(if ui::narrow() { 14. } else { 13. })
}

/// A step's glyph in its column. `grown` is its size, which can pass one on the way there.
fn face(glyph: Glyph, logo: Option<&str>, ink: Hsla, grown: f32, cx: &App) -> Div {
    let grown = grown.max(0.);
    if let Some(logo) = logo {
        return row().flex_shrink_0().size(px(MARK)).justify_center().opacity(grown.min(1.)).child(ui::picture(logo, sizes().1, false, cx, || icon(glyph, sizes().1, ink).into_any_element()));
    }
    row().flex_shrink_0().size(px(MARK)).justify_center().child(icon(glyph, sizes().1, ink).with_transformation(Transformation::scale(size(grown, grown))))
}

/// An integration's name, in a colour that is its own.
fn server_chip(name: &str, c: &Colors) -> Div {
    let hue = tools::google::Service::named(name).map_or_else(|| crate::theme::hue_of(name), |app| app.hue());
    let tone = if c.dark { crate::theme::oklch(0.78, 0.12, hue) } else { crate::theme::oklch(0.5, 0.13, hue) };
    row().flex_shrink_0().h(px(20.)).px(px(6.)).rounded(px(6.)).bg(tone.opacity(0.12)).text_size(px(12.)).line_height(px(16.)).text_color(tone).child(name.to_string())
}

impl ThreadView {
    pub fn is_open(&self, id: &str, default: bool) -> bool {
        self.open.get(id).copied().unwrap_or(default)
    }

    /// How far open what a step holds is. One that has only just come starts out shut.
    pub fn unfolding(&self, id: &str, default: bool, shut: bool, feel: Feel, window: &mut Window, cx: &mut Context<Self>) -> f32 {
        let to = if self.is_open(id, default) { 1. } else { 0. };
        let from = if shut && self.arrivals.is_new(id) { 0. } else { to };
        motion::arrive(SharedString::from(format!("{id}-turn")), from, to, feel, window, cx).clamp(0., 1.)
    }

    /// The file a step was about, which is the way to it. `ground` has to show on what the design puts under it.
    fn file_chip(&self, id: &str, path: &str, rtl: bool, ground: Hsla, c: &Colors, cx: &App) -> Stateful<Div> {
        let shared = crate::store::store(cx);
        let store = shared.read(cx);
        let session = store.session(&self.id);
        let project = session.map(|s| s.project_id.clone());
        // One the agent did not write out in full starts where the agent works.
        let checkout = session.and_then(|s| s.worktree.as_ref()).map(|w| w.path.trim_end_matches('/')).filter(|p| !p.is_empty());
        let inside = project.as_deref().and_then(|p| store.project(p)).and_then(|p| if path.starts_with('/') { path.strip_prefix(p.cwd.trim_end_matches('/'))?.strip_prefix('/').map(str::to_string) } else { Some(checkout.map_or(path.to_string(), |at| format!("{at}/{}", path.trim_start_matches("./")))) });
        let name = path.rsplit('/').next().unwrap_or(path).to_string();
        let whole = path.to_string();
        row()
            .id(SharedString::from(format!("{id}-file")))
            .when(rtl, |d| d.flex_row_reverse())
            .min_w_0()
            .h(px(20.))
            .px(px(4.))
            .gap(px(4.))
            .rounded(px(6.))
            .bg(ground)
            .font_family(MONO)
            .text_size(px(12.))
            .line_height(px(16.))
            .text_color(c.muted_fg)
            .child(icon(i!("file-text"), 12., c.muted_fg.opacity(0.8)))
            .child(div().min_w_0().truncate().child(name))
            .tooltip(ui::tip_of(whole))
            .when_some(project.zip(inside), |d, (project, file)| {
                reach(d.cursor_pointer().hover(|s| s.text_color(c.foreground)), c).on_click(move |_, window, cx| {
                    cx.stop_propagation();
                    crate::dock::beside(crate::route::Route::Files(project.clone(), Some(file.clone())), crate::dock::Side::Right, window, cx)
                })
            })
    }

    /// The one way a step is drawn. Where it has got to is worked out here and what it holds is drawn here;
    /// what it looks like is the design's.
    pub fn step(&mut self, mut step: Step, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let among = std::mem::take(&mut self.among);
        let (id, holds) = (step.id.clone(), step.holds);
        let part = |name: &str| SharedString::from(format!("{id}-{name}"));
        let folds = step.detail.is_some();
        let open = folds && self.is_open(&id, step.open);
        // The keyboard goes into what is open, and past what is not.
        if folds && self.walk.folds.get(&id) != Some(&open) {
            self.walk.folds.insert(id.clone(), open);
        }
        // What a line holds was often here before it, so only a step's own detail starts out shut.
        let turned = if folds { self.unfolding(&id, step.open, !holds, paced(if holds { DEAL } else { TURN }, cx), window, cx) } else { 0. };
        // One that has only just begun comes in; one that is read back is simply there.
        let came = if self.arrivals.is_new(&id) { motion::arrive(part("came"), 0., 1., come(cx), window, cx) } else { 1. };
        let shown = motion::smooth((came - 0.15) / 0.8).min(1. - among.hidden);
        // The moment it is done its mark is the colour of a thing that went well, and eases back.
        let since = motion::since(part("state"), &step.state, paced(Feel(0.9, 1.), cx), window, cx);
        let tone = match step.state {
            State::Failed => c.destructive,
            State::Waiting => c.warning,
            State::Done if since < 0.99 => ui::blend(c.success, step.tone, since * since),
            _ => step.tone,
        };
        // An Arabic title is read from the right, and its step with it. In a group the group decides.
        let rtl = self.side.unwrap_or(step.rtl);
        if rtl != self.from_right.contains(&id) {
            if rtl { self.from_right.insert(id.clone()); } else { self.from_right.remove(&id); }
            // The rows round it took it for one that is read from the left.
            window.request_animation_frame();
        }
        let alone = !self.inside;
        let held = step.detail.take().filter(|_| open || turned > 0.004).map(|detail| {
            let was = std::mem::replace(&mut self.inside, true);
            // The lines it gathers stand on its own columns; what a call shows has a side of its own again.
            let outer = std::mem::replace(&mut self.side, holds.then_some(rtl));
            let body = detail(self, window, cx);
            self.side = outer;
            self.inside = was;
            body
        });
        let pose = Pose { among, alone, folds, open, turned, came, shown, since, tone, rtl };
        let line = design(cx).draw(self, step, &pose, held, window, cx);
        // It makes its own room, and what stands under it goes down with it.
        if among.stays || came >= 1. { line } else { motion::opening((cx.entity_id(), &id, "came"), came, line).into_any_element() }
    }

    /// One item inside something that holds steps. What is said among them starts where their titles do.
    pub fn placed(&mut self, item: &Item, among: Among, rtl: bool, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let step = is_one(item);
        self.among = if step { among } else { Among::default() };
        let row = self.item(item, window, cx);
        self.among = Among::default();
        if step {
            return row;
        }
        let (far, near) = (px(TITLE), px(PAD));
        let words = div().relative().opacity(1. - among.hidden).map(|d| if rtl { d.pr(far).pl(near) } else { d.pl(far).pr(near) }).py(px(4.)).child(row);
        design(cx).beside(words.into_any_element(), among.joined, false, rtl, &colors(cx))
    }

    /// Items one under another inside something else, each joined to the steps round it.
    pub fn listed(&mut self, items: &[Item], window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        (0..items.len()).map(|n| {
            let meets = |view: &Self, a: usize, b: usize| {
                let right = |n: usize| view.from_right.contains(&items[n].id);
                b < items.len() && is_one(&items[a]) && is_one(&items[b]) && right(a) == right(b)
            };
            let joined = Joined { above: n > 0 && meets(self, n - 1, n), below: meets(self, n, n + 1) };
            self.placed(&items[n], Among { joined, ..Default::default() }, reads_rtl(&items[n]), window, cx)
        }).collect()
    }

    /// The logo of the server that took a call, where the library has one. Each runtime spells a
    /// server's name its own way, so only its letters and figures are compared.
    pub fn logo_of(&self, item: &Item, cx: &App) -> Option<String> {
        let tool = item.tool()?;
        let (server, ..) = tools::mcp(tool)?;
        // One of Google's apps has a sign for what was done in it.
        if crate::mcp::own_mark(&server).is_some() || tools::google::google(tool).is_some() {
            return None;
        }
        let fold = |name: &str| name.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect::<String>();
        let own = fold(&server);
        let all = crate::pages::fetch("/api/mcp-servers", cx)?;
        let row = all.as_array()?.iter().find(|s| s["name"].as_str().is_some_and(|n| fold(n) == own))?;
        row["logoUrl"].as_str().filter(|u| !u.is_empty()).map(str::to_string)
    }

    /// The mark a call wears wherever it is drawn. One that failed keeps it, in the colour of a failure.
    pub fn mark_of(&self, item: &Item, c: &Colors) -> (Glyph, Hsla) {
        let Some(tool) = item.tool() else { return (i!("brain"), c.kind_think) };
        let (glyph, tone) = Self::sign(tool, c);
        (glyph, if tool.failed() { c.destructive } else { tone })
    }

    /// What a harness operation or a call on the knowledge base did, else the server that took the call, else what kind of step it is.
    fn sign(tool: &tools::ToolRef, c: &Colors) -> (Glyph, Hsla) {
        if tools::asks(tool) {
            return (i!("message-circle-question-mark"), c.kind_other);
        }
        if let Some(call) = tools::harness::harness(tool) {
            use tools::harness::Act;
            return (crate::panes::harness::glyph(&call), if call.act() == Some(Act::Delete) { c.destructive } else { c.kind_harness });
        }
        if let Some(call) = tools::knowledge(tool) {
            use tools::knowledge::Act;
            let glyph = match call.act {
                Act::Add => i!("bookmark"),
                Act::Search => i!("text-search"),
                Act::List => i!("library"),
                Act::Delete => i!("trash"),
            };
            let hue = crate::mcp::own_mark("knowledge").map_or(152., |(_, hue)| hue);
            let destructive = call.act == Act::Delete || tools::knowledge::refused(tool);
            return (glyph, if destructive { c.destructive } else { crate::mcp::ink(hue, c) });
        }
        if let Some(call) = tools::google::google(tool) {
            return (crate::panes::google::glyph(&call), crate::panes::google::ink(&call, c));
        }
        if tools::launch(tool).is_some() || tools::message(tool).is_some() {
            return (i!("bot"), c.muted_fg);
        }
        if tools::skill(tool).is_some() {
            return (i!("sparkles"), c.kind_switch);
        }
        let web = tools::web(tool);
        if let Some((server, ..)) = tools::mcp(tool).filter(|_| web.is_none()) {
            return crate::mcp::own_mark(&server).map_or((i!("plug"), c.kind_other), |(glyph, hue)| (glyph, crate::mcp::ink(hue, c)));
        }
        match tools::bare(tool).as_str() {
            "todowrite" | "todo_write" | "write_todos" | "update_plan" => return (i!("list-todo"), c.primary),
            _ => {}
        }
        let kind = tools::kind(tool);
        (kind_glyph(kind), if tools::is_search(tool) { c.kind_search } else { c.kind(kind) })
    }

    /// Moves the newest of these commands that is running to the background. Only the reader does that:
    /// the agent waits for whatever it runs. A quick command is over before the key is there.
    fn background_key<'a>(&self, calls: impl DoubleEndedIterator<Item = &'a Item>, cx: &App) -> Option<AnyElement> {
        let item = calls.rev().find(|i| i.tool().is_some_and(|t| t.can_background()))?;
        let waited = item.started_at.is_some_and(|at| crate::platform::now_ms() - at >= 2_000);
        if !waited || !crate::store::store(cx).read(cx).has("backgroundCommand") {
            return None;
        }
        let (id, live) = (item.id.clone(), self.live.clone());
        let (name, tip) = (SharedString::from(format!("{id}-background")), "Move to the background: the agent goes on without waiting for it");
        let key = if ui::narrow() { ui::key(name, i!("arrow-down-to-line"), tip) } else { ui::button(name, "Background").glyph(i!("arrow-down-to-line")).tip(tip).look(ui::Look::Ghost) };
        Some(key.dim(ui::Dim::Xs).on_click(move |_, _, cx| live.update(cx, |live, cx| live.to_background(&id, cx))).into_any_element())
    }

    pub fn tool_step(&mut self, item: &Item, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let Some(tool) = item.tool() else { return Empty.into_any_element() };
        let heading = tools::heading(tool);
        let p = prefs::get(cx).clone();
        let children = self.children_of(&item.id, cx);
        let view = crate::views::of(tool);
        let has_detail = !children.is_empty() || crate::views::has_detail(tool, view) || p.show_raw || tool.active();
        let (glyph, tone) = self.mark_of(item, &c);
        let at = item.at.filter(|_| p.show_timestamps).map(|at| div().text_color(c.muted_fg.opacity(0.75)).child(time::short_clock(at)));
        let ours = tools::harness::harness(tool);
        let kept = tools::knowledge(tool);
        let app = tools::google::google(tool);
        let failed = tool.failed() || kept.is_some() && tools::knowledge::refused(tool);
        let said = ours.as_ref().filter(|_| !failed).and_then(|call| tools::harness::summary(call, tool));
        let said = said.or_else(|| kept.as_ref().filter(|_| !failed).and_then(|call| call.summary(tool)));
        let said = said.or_else(|| app.filter(|_| !failed).and_then(|call| call.summary(tool)));
        let mut step = Step::new(item.id.clone(), glyph, tone, heading.title)
            .state(tool.active(), tool.waiting_since.is_some(), failed)
            .server(heading.server)
            .caption(heading.detail.filter(|_| p.show_tool_command))
            .figure(clock(item).map(spent))
            .figure(said)
            .figure(at)
            .figure(failed.then(|| div().text_color(c.destructive).child("failed")))
            .open(p.show_tool_details || crate::views::opens(tool, view, p.expand_edits));
        step.file = heading.file;
        step.logo = self.logo_of(item, cx);
        // Somebody was sent out: what it is, and for a workflow its shape.
        if let Some(sent) = tools::errand(tool) {
            step.logo = None;
            step.tone = c.muted_fg;
            step.glyph = match sent.kind { Some("Workflow") => i!("workflow"), Some(_) => i!("bot"), None => i!("network") };
            if let Some(kind) = sent.kind {
                step.tags.push(crate::reported::sent_as(kind, &sent.shape, tool.active(), &c).into_any_element());
            }
        }
        if app.is_some() {
            // What is under this line is all of it when the step is open, and grows into that.
            let (on, rtl) = (self.is_open(&item.id, step.open), self.side.unwrap_or(step.rtl));
            step.below = crate::panes::google::slip(&item.id, tool, on, rtl, cx.entity_id(), &c, window, cx);
        } else if (ours.is_some() || kept.is_some()) && !self.is_open(&item.id, step.open) {
            // Open, the step shows these whole.
            let rtl = self.side.unwrap_or(step.rtl);
            step.below = if ours.is_some() { crate::panes::harness::peek(tool, rtl, &c) } else { crate::panes::knowledge::peek(tool, rtl, &c) };
        }
        step.mono = tools::web(tool).is_some_and(|(query, url)| query.is_none() && url.is_some());
        step.control = self.background_key(std::iter::once(item), cx);
        if p.show_sources && step.below.is_none() {
            let rtl = self.side.unwrap_or(step.rtl);
            let sites = crate::panes::web::sites(&item.id, tool, rtl, window, cx);
            *(if p.sources_beside { &mut step.beside } else { &mut step.below }) = sites;
        }
        step.bare = view.fills() && !p.show_raw && children.is_empty();
        let body = item.clone();
        let step = step.detail(has_detail, move |this, window, cx| {
            let mut around = crate::views::Around::of(&body, view, &this.id, &this.live.read(cx).data.items);
            // What it was asked, what it did, what it said: the order it happened in.
            let brief = body.tool().filter(|_| view == crate::views::View::Launch && !children.is_empty()).and_then(|tool| crate::panes::handed::brief(&body.id, tool, window, cx));
            around.asked = brief.is_some();
            let main = crate::views::detail(&body, view, &around, window, cx);
            if children.is_empty() {
                return main;
            }
            let rows = this.listed(&children, window, cx);
            if view == crate::views::View::Launch {
                return col().gap(px(8.)).children(brief).child(col().children(rows)).child(main).into_any_element();
            }
            col().gap(px(8.)).child(main).children(rows).into_any_element()
        });
        self.step(step, window, cx)
    }

    /// The setting for "still going", kept a moment past the end of a call so a gap between two
    /// does not fold a group and open it again.
    fn lingers(&mut self, id: &str, live: bool, window: &mut Window) -> bool {
        let now = crate::platform::now_ms();
        if live {
            self.live_until.insert(id.into(), now + 600);
            return true;
        }
        let still = self.live_until.get(id).is_some_and(|until| *until > now);
        if still { window.request_animation_frame() } else { self.live_until.remove(id); }
        still
    }

    /// Several steps as one: a card on the page, a line of the card it is in.
    pub fn group(&mut self, g: &Group, tail: bool, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let p = prefs::get(cx).clone();
        let (look, told) = (design(cx), self.among);
        let thread = self.live.clone();
        let read = {
            // Read where they are: a call carries all it answered, and this is drawn in every frame of a movement.
            let items = &thread.read(cx).data.items;
            let going = |i: &Item| i.tool().is_some_and(|t| t.active());
            let is = |n: usize, what: fn(&Item) -> bool| items.get(n).is_some_and(what);
            // How many of its parts there are up to its last step. A note after that joins nothing.
            let hung = g.parts.iter().rposition(|part| match part { Part::Step(n) => is(*n, is_one), Part::Group(_) => true }).map_or(0, |n| n + 1);
            let notes = g.parts.iter().filter(|part| matches!(part, Part::Step(n) if is(*n, |i| matches!(&i.kind, Kind::Text { role: Role::Agent, .. })))).count();
            let rtl = self.side.unwrap_or_else(|| group_reads_rtl(g, items));
            let numbers: Vec<usize> = g.calls(items).into_iter().filter(|n| *n < items.len()).collect();
            let calls: Vec<&Item> = numbers.iter().map(|n| &items[*n]).collect();
            let head = g.head.and_then(|n| items.get(n));
            let active = calls.iter().any(|i| going(i)) || head.is_some_and(going);
            let done: Vec<usize> = g.counted(items).into_iter().filter(|n| *n < items.len()).collect();
            let tallies = groups::tally(&done, items);
            let lead = head.and_then(Item::tool).map(|t| tools::heading(t).title).or_else(|| tallies.is_empty().then(|| ui::plural(g.parts.len(), "step")));
            let marked: Vec<&Item> = g.marks(items).into_iter().filter_map(|n| items.get(n)).collect();
            // Only the first few are ever drawn, so only those are asked for their logo.
            let marks: Vec<Mark> = marked.into_iter().enumerate().map(|(n, i)| { let (glyph, tone) = self.mark_of(i, &c); Mark { id: i.id.clone(), glyph, logo: if n < 5 { self.logo_of(i, cx) } else { None }, tone, live: going(i) } }).collect();
            let ends: Option<Vec<i64>> = calls.iter().map(|i| i.ended_at.filter(|_| !going(i))).collect();
            Read {
                hung,
                notes,
                rtl,
                active,
                count: calls.len(),
                running: calls.iter().filter(|i| going(i)).count(),
                failed: calls.iter().filter(|i| i.tool().is_some_and(|t| t.failed())).count(),
                took: calls.iter().filter_map(|i| i.started_at).min().zip(ends.and_then(|e| e.into_iter().max())).map(|(start, end)| end - start),
                // A strip goes on saying the last thing it was on until there is another.
                now: calls.iter().rev().find(|i| going(i)).or(calls.last().filter(|_| tail && look.chapters() && !self.inside)).and_then(|i| i.tool()).map(|t| {
                    let heading = tools::heading(t);
                    match heading.file {
                        Some(file) => format!("{} {}", heading.title, file.rsplit('/').next().unwrap_or(&file)),
                        None => heading.title,
                    }
                }),
                by_itself: calls.iter().filter_map(|i| i.tool()).any(|t| crate::views::opens(t, crate::views::of(t), p.expand_edits)),
                new: calls.iter().all(|i| self.arrivals.is_new(&i.id)),
                key: if active { self.background_key(calls.iter().copied(), cx) } else { None },
                timed: if g.sort == Sort::Batch { lanes(&calls, rtl, &c) } else { None },
                script: head.filter(|i| i.tool().is_some()).map(|i| i.id.clone()),
                tallies,
                lead,
                marks,
            }
        };
        let Read { hung, notes, rtl, active, count: called, running, failed, took, now, by_itself, new, key, timed, script, tallies, lead, marks } = read;
        let live = active || tail;
        let tone = tallies.first().map_or(c.primary, |t| c.kind(&t.kind));
        let held = self.lingers(&g.id, live, window);
        // A strip says what it is on by itself, so it stays folded while it works.
        let default = g.sort != Sort::Work && ((p.open_running_group && held && !look.chapters()) || by_itself);

        let mut figures: Vec<AnyElement> = Vec::new();
        if g.sort == Sort::Batch {
            figures.push(row().h(px(20.)).px(px(4.)).gap(px(4.)).rounded(px(6.)).bg(c.primary.opacity(0.1)).font_weight(FontWeight::MEDIUM).line_height(px(16.)).text_color(c.primary).child(icon(i!("layers"), 12., c.primary)).child(if ui::narrow() { called.to_string() } else { format!("{called} in parallel") }).into_any_element());
            figures.push(div().child(took.map_or_else(|| format!("{running} of {called} running"), spent)).into_any_element());
        }
        if notes > 0 {
            figures.push(div().child(ui::plural(notes, "note")).into_any_element());
        }
        if failed > 0 {
            figures.push(div().text_color(c.destructive).child(format!("{failed} failed")).into_any_element());
        }
        if look.chapters() && !self.inside {
            let clock = self.turn_clock().filter(|_| live);
            figures.extend(clock.map(|s| motion::rolling("strip-clock", &s, LINE, window, cx).into_any_element()));
            if g.sort != Sort::Batch {
                figures.extend(took.filter(|_| !live).map(|ms| div().child(spent(ms)).into_any_element()));
            }
        }
        if let Some(script) = script {
            let label = if called == 0 { "Script".to_string() } else if ui::narrow() { called.to_string() } else { format!("{} from code", ui::plural(called, "call")) };
            let thread = thread.clone();
            figures.push(
                row().id(SharedString::from(format!("{}-code", g.id))).h(px(20.)).px(px(4.)).gap(px(4.)).rounded(px(6.)).bg(c.primary.opacity(0.1)).font_weight(FontWeight::MEDIUM).line_height(px(16.)).text_color(c.primary).cursor_pointer().hover(|s| s.bg(c.primary.opacity(0.2)))
                    .child(icon(i!("square-code"), 12., c.primary)).child(label)
                    .map(|d| reach(d, &c))
                    .on_click(move |_, window, cx| {
                        cx.stop_propagation();
                        crate::panes::script::open(&thread, script.clone(), window, cx);
                    })
                    .into_any_element(),
            );
        }

        let parts = g.parts.clone();
        let (sort, id) = (g.sort, g.id.clone());
        let peeks = !self.inside && live && !look.chapters();
        if look.chapters() && !self.inside && !new {
            self.among.stays = true;
        }
        let open = self.is_open(&id, default);
        let turned = self.unfolding(&id, default, false, paced(DEAL, cx), window, cx);
        let flying: std::collections::HashSet<String> = marks[..shows(&marks)].iter().map(|m| m.id.clone()).collect();
        let list = move |this: &mut Self, all: bool, window: &mut Window, cx: &mut Context<Self>| {
            let c = colors(cx);
            let count = parts.len();
            // Of a long one the newest: every step that is out is laid out in each frame it moves.
            let whole = format!("{id}-whole");
            let from = if !all { count.saturating_sub(1) } else if this.is_open(&whole, false) { 0 } else { count.saturating_sub(look.most()) };
            let was = std::mem::replace(&mut this.inside, true);
            let rows: Vec<AnyElement> = parts[from..].iter().enumerate().map(|(n, part)| {
                let ends = tail && from + n + 1 == count;
                let flies = all && matches!(part, Part::Step(n) if this.live.read(cx).data.items.get(*n).is_some_and(|i| flying.contains(&i.id)));
                let gone = if all { hidden(turned, n, count - from) } else { 0. };
                let among = Among { piled: !open && flies, flies, hidden: gone, stays: !all, joined: Joined::default() };
                let step = match part { Part::Group(_) => true, Part::Step(n) => this.live.read(cx).data.items.get(*n).is_some_and(is_one) };
                let at = Nested { step, reached: told.joined.below || from + n < hung, passed: told.joined.below || from + n + 1 < hung, seen: 1. - gone };
                let row = match part {
                    Part::Group(g) => {
                        this.among = among;
                        this.group(g, ends, window, cx)
                    }
                    Part::Step(n) => {
                        let Some(item) = this.live.read(cx).data.items.get(*n).cloned() else { return Empty.into_any_element() };
                        this.placed(&item, among, rtl, window, cx)
                    }
                };
                look.nested(row, at, rtl, &c)
            }).collect();
            this.inside = was;
            let key = id.clone();
            let first = told.joined.within(0, count + 1);
            let earlier = (from > 0).then(|| {
                let line = div().id(SharedString::from(format!("{key}-earlier"))).map(|d| if rtl { d.pr(px(TITLE)).text_right() } else { d.pl(px(TITLE)) }).h(px(32.)).rounded(px(ROUND)).text_size(px(12.)).line_height(px(32.)).text_color(c.muted_fg).cursor_pointer().hover(|s| s.bg(c.foreground.opacity(0.04)).text_color(c.foreground)).child(format!("{from} earlier {}", if from == 1 { "step" } else { "steps" })).map(|d| reach(d, &c)).on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                    gives_way(e, window, cx);
                    this.toggle(if all { &whole } else { &key }, true, cx);
                    this.moves(&key, cx);
                }));
                look.beside(line.into_any_element(), first, true, rtl, &c)
            });
            col()
                .w_full()
                .children(timed.filter(|_| all).map(|clock| look.beside(clock, first, false, rtl, &c)))
                .child(col().w_full().children(earlier).children(rows))
                .into_any_element()
        };

        let glyph = match sort { Sort::Script => i!("square-code"), Sort::Batch => i!("layers"), _ => i!("list") };
        let state = (active || live && !self.inside, false, failed > 0 && !active && (self.inside || g.sort == Sort::Work));
        // Folded and at work, it shows the step it is on.
        let peek = peeks && !open && turned < 0.02;
        // Folded by hand, it comes back out from under its header.
        let peeked = motion::follow(SharedString::from(format!("{}-peek", g.id)), if peek { 1. } else { 0. }, paced(TURN, cx), window, cx);
        let list = std::rc::Rc::new(std::cell::RefCell::new(Some(list)));
        let shown = list.clone();
        let mut step = Step::new(g.id.clone(), glyph, tone, "").rtl(rtl).state(state.0, state.1, state.2).open(default).detail(true, move |this, window, cx| shown.take().map_or_else(|| Empty.into_any_element(), |list| list(this, true, window, cx)));
        step.words = Words::Counted(lead, tallies);
        step.figures = figures;
        step.holds = true;
        // A batch and a script have a chip that says it.
        step.count = if matches!(sort, Sort::Run | Sort::Work) { marks.len() } else { 0 };
        step.marks = marks;
        step.now = now.filter(|_| !open && !peek);
        // The line it is on is folded away, and its key with it.
        step.control = if step.now.is_some() && active { key } else { None };
        if !peek {
            return self.step(step, window, cx);
        }
        // The one mark there is stands under it already.
        step.marks = Vec::new();
        step.detail = Some(Box::new(|_, _, _| Empty.into_any_element()));
        let outer = self.side.replace(rtl);
        let under = list.take().map(|list| list(self, false, window, cx));
        self.side = outer;
        step.peek = under.map(|under| ui::opened((cx.entity_id(), &g.id, "peek"), peeked.clamp(0., 1.), div().pb(px(PEEKED)).child(under).into_any_element()));
        // Drawing that one took what this one had been told.
        self.among = told;
        self.step(step, window, cx)
    }

    /// The model's reasoning: its clock is its title, and what it measured is behind it.
    pub fn thought(&mut self, item: &Item, text: &str, live: bool, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let p = prefs::get(cx).clone();
        let started = item.started_at.or(item.at);
        let took = if live { started.map(|at| crate::platform::now_ms() - at) } else { started.zip(item.ended_at.or(item.at)).map(|(a, b)| b - a) }.filter(|ms| *ms >= 0);
        let title = match took {
            Some(ms) if live => format!("Thinking {}", spent(ms / 1000 * 1000)),
            Some(ms) => format!("Thought for {}", spent(ms)),
            None => "Thinking".into(),
        };
        let body = text.trim().to_string();
        let key = item.id.clone();
        let reading = move |cx: &App| prose(SharedString::from(format!("{key}-prose")), body.clone(), live, cx).text_size(px(14.)).line_height(px(22.)).text_color(colors(cx).muted_fg);
        let tall = p.thought_full;
        let id = item.id.clone();
        if !p.thought_step && !self.inside {
            let open = self.is_open(&item.id, p.show_thinking && live);
            let toggle = item.id.clone();
            self.walk.folds.insert(item.id.clone(), open);
            let turned = self.unfolding(&item.id, p.show_thinking && live, false, paced(TURN, cx), window, cx);
            let came = if self.arrivals.is_new(&item.id) { motion::arrive(SharedString::from(format!("{}-came", item.id)), 0., 1., come(cx), window, cx) } else { 1. };
            if turned > 0. && turned < 1. {
                // It also folds by itself, when the thought is over.
                self.moves(&item.id, cx);
            }
            // How tall all of it was when it was last laid out, which is whole even while it is folded.
            let whole = window.use_keyed_state(SharedString::from(format!("{}-whole", item.id)), cx, |_, _| std::rc::Rc::new(std::cell::Cell::new(Pixels::ZERO))).read(cx).clone();
            let folded = px(PEEK);
            let shown = folded + (whole.get() - folded).max(Pixels::ZERO) * turned;
            let measure = canvas(move |bounds, _, _| whole.set(bounds.size.height), |_, _, _, _| {}).absolute().inset_0();
            // It is read as prose, so it has no mark and is as wide as the answer and the cards around it.
            let rtl = self.side.unwrap_or_else(|| reads_rtl(item));
            let block = div()
                .id(SharedString::from(format!("{}-block", item.id)))
                .w_full()
                .py(px(4.))
                .rounded(px(ROUND))
                .cursor_pointer()
                .map(|d| stop(d, self, &item.id, true, &c, cx))
                .on_click(cx.listener(move |this, _, _, cx| this.toggle(&toggle, !open, cx)))
                .child(div().w_full().truncate().when(rtl, |d| d.text_right()).text_size(px(if ui::narrow() { 14. } else { 13. })).line_height(px(LINE)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(title))
                .child(div().debug_selector(|| format!("reading-{id}")).w_full().when(turned < 1., |d| d.max_h(shown).overflow_hidden()).child(div().relative().w_full().child(measure).child(reading(cx))));
            return if came >= 1. { block.into_any_element() } else { motion::opening((cx.entity_id(), &item.id, "came"), came, block).into_any_element() };
        }
        let lines = match p.thought_peek { 1 => 1., 3 => 3., _ => 0. };
        let open = self.is_open(&item.id, p.show_thinking && live);
        let mut step = Step::new(item.id.clone(), i!("brain"), c.kind_think, title).rtl(reads_rtl(item)).state(live, false, false).open(p.show_thinking && live);
        step.muted = true;
        step.below = (lines > 0. && !open).then(|| div().w_full().h(px(22. * lines)).overflow_hidden().child(reading(cx)).into_any_element());
        let step = step.detail(!text.trim().is_empty(), move |_, _, cx| {
            let words = reading(cx);
            if tall { words.into_any_element() } else { ui::scroller(SharedString::from(format!("{id}-reading")), words).tall(420.).wraps(true).into_any_element() }
        });
        self.step(step, window, cx)
    }

    /// A setting somebody changed: what moved, on a quiet line of its own.
    pub fn changed(&self, item: &Item, text: &str, change: &serde_json::Value, cx: &App) -> AnyElement {
        let c = colors(cx);
        let names = |key: &str| change[key].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect::<Vec<_>>());
        let (added, removed) = (names("added"), names("removed"));
        let parsed = text.split_once(": ").filter(|(label, _)| label.chars().count() <= 40);
        let label = change["label"].as_str().map(str::to_string).or_else(|| parsed.map(|(l, _)| l.to_string()));
        let side = |names: Vec<String>, came: bool| -> Vec<AnyElement> {
            let tone = if came { c.success } else { c.destructive };
            if names.len() > 4 {
                return vec![div().font_weight(FontWeight::MEDIUM).text_color(tone).child(format!("{}{}", if came { "+" } else { "\u{2212}" }, names.len())).into_any_element()];
            }
            names.into_iter().map(|name| div().px(px(6.)).py(px(1.)).rounded(px(6.)).bg(tone.opacity(0.11)).font_weight(FontWeight::MEDIUM).text_color(tone).when(!came, |d| d.line_through()).child(name).into_any_element()).collect()
        };
        let mut why = None;
        let words: Vec<AnyElement> = if added.is_some() || removed.is_some() {
            let mut parts = side(added.unwrap_or_default(), true);
            parts.extend(side(removed.unwrap_or_default(), false));
            if parts.is_empty() { vec![div().child("unchanged").into_any_element()] } else { parts }
        } else if let (Some(from), Some(to)) = (change["from"].as_str(), change["to"].as_str()) {
            let (value, reason) = to.split_once(" \u{2014} ").map_or((to, None), |(v, r)| (v, Some(r.to_string())));
            // A classifier's pick is a chip: what it chose and how sure it was, the rest on hover.
            if let Some((reason, sure)) = reason.as_deref().and_then(|r| Some((r, sureness(r)?))) {
                let at = item.at.filter(|_| prefs::get(cx).show_timestamps).map(|at| format!(" \u{b7} {}", time::clock(at))).unwrap_or_default();
                let whole = format!("{} was {from}. {reason}{at}", label.as_deref().unwrap_or("Setting"));
                return row()
                    .w_full()
                    .justify_center()
                    .child(
                        row()
                            .id(SharedString::from(format!("{}-picked", item.id)))
                            .max_w_full()
                            .h(px(22.))
                            .gap(px(6.))
                            .px(px(8.))
                            .rounded_full()
                            .border_1()
                            .border_color(c.border)
                            .text_size(px(12.))
                            .text_color(c.muted_fg)
                            .child(icon(i!("sparkles"), 12., c.muted_fg.opacity(0.75)))
                            .child(div().min_w_0().truncate().child(format!("{value} \u{b7} {sure}%")))
                            .tooltip(ui::tip_of(whole)),
                    )
                    .into_any_element();
            }
            why = reason;
            vec![
                div().min_w_0().line_through().child(from.to_string()).into_any_element(),
                icon(i!("chevron-right"), 12., c.border).into_any_element(),
                div().min_w_0().font_weight(FontWeight::MEDIUM).text_color(c.foreground.opacity(0.85)).child(value.to_string()).into_any_element(),
            ]
        } else {
            let body = change["to"].as_str().or(parsed.map(|(_, b)| b)).unwrap_or(text);
            vec![div().min_w_0().child(body.to_string()).into_any_element()]
        };
        div()
            .flex()
            .w_full()
            .justify_center()
            .text_size(px(12.))
            .line_height(px(18.))
            .text_color(c.muted_fg)
            .child(
                div()
                    .flex()
                    .items_start()
                    .max_w_full()
                    .gap(px(8.))
                    .px(px(8.))
                    .child(div().pt(px(3.)).child(icon(i!("settings"), 12., c.muted_fg.opacity(0.75))))
                    .child(col().min_w_0().gap(px(2.)).child(row().flex_wrap().min_w_0().gap_x(px(6.)).gap_y(px(2.)).children(label.map(|l| div().font_weight(FontWeight::MEDIUM).child(l))).children(words)).children(why.map(|w| div().min_w_0().opacity(0.85).child(w))))
                    .children(item.at.filter(|_| prefs::get(cx).show_timestamps).map(|at| div().flex_shrink_0().child(time::clock(at)))),
            )
            .into_any_element()
    }
}

/// How sure a classifier was of its pick, in percent, read from the sentence `server/src/classify/judge.ts` writes.
fn sureness(reason: &str) -> Option<u8> {
    let (sure, rest) = reason.split_once("% match for your first message")?;
    (rest.is_empty() || rest.starts_with("; next was ")).then(|| sure.parse().ok())?
}

/// What a group says of the steps in it.
struct Read {
    hung: usize,
    notes: usize,
    rtl: bool,
    active: bool,
    count: usize,
    running: usize,
    failed: usize,
    /// From the first call's start to the last one's end, once all of them are over.
    took: Option<i64>,
    now: Option<String>,
    by_itself: bool,
    /// None of its calls was on the page before.
    new: bool,
    key: Option<AnyElement>,
    timed: Option<AnyElement>,
    script: Option<String>,
    tallies: Vec<Tally>,
    lead: Option<String>,
    marks: Vec<Mark>,
}

/// The calls of one reply as bars on one clock: what overlapped, and which of them held it up.
fn lanes(calls: &[&Item], rtl: bool, c: &Colors) -> Option<AnyElement> {
    let now = crate::platform::now_ms();
    let timed: Vec<(i64, i64, Hsla)> = calls.iter().filter_map(|i| {
        let tool = i.tool()?;
        let start = i.started_at?;
        let end = i.ended_at.unwrap_or(if tool.active() { now.max(start) } else { start });
        let kind = if tools::web(tool).is_some_and(|(q, _)| q.is_some()) { "search" } else { tools::kind(tool) };
        Some((start, end, if tool.failed() { c.destructive } else { c.kind(kind) }))
    }).take(12).collect();
    if timed.len() < 2 {
        return None;
    }
    let first = timed.iter().map(|l| l.0).min()?;
    let whole = (timed.iter().map(|l| l.1).max()? - first).max(1) as f32;
    let tall: f32 = if timed.len() > 6 { 3. } else { 4. };
    Some(
        col()
            .w_full()
            .gap(px(tall))
            .pt(px(6.))
            .pb(px(6.))
            .map(|d| if rtl { d.pr(px(TITLE)).pl(px(PAD)) } else { d.pl(px(TITLE)).pr(px(PAD)) })
            .children(timed.into_iter().map(|(start, end, tone)| {
                let (from, width) = (relative(((start - first) as f32 / whole).min(0.99)), (end - start) as f32 / whole);
                div().relative().w_full().h(px(tall)).rounded_full().bg(c.foreground.opacity(0.05)).child(div().absolute().top_0().bottom_0().map(|d| if rtl { d.right(from) } else { d.left(from) }).w(relative(width)).min_w(px(tall)).rounded_full().bg(tone.opacity(0.7)))
            }))
            .into_any_element(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_classifiers_reason_gives_its_figure() {
        assert_eq!(sureness("69% match for your first message; next was Builder at 20%"), Some(69));
        assert_eq!(sureness("100% match for your first message"), Some(100));
        assert_eq!(sureness("best match Builder 40%, under the 50% minimum"), None);
    }

    #[test]
    fn lines_are_dealt_out_in_order_and_all_of_them() {
        for count in [1, 2, 7, 40] {
            assert!((0..count).all(|n| hidden(0., n, count) == 1. && hidden(1., n, count) == 0.));
            assert!((1..count).all(|n| hidden(0.5, n, count) >= hidden(0.5, n - 1, count)));
        }
    }

    /// "Check the server", "Read the file" and "Run the tests again".
    const CHECK: &str = "\u{627}\u{641}\u{62d}\u{635} \u{627}\u{644}\u{62e}\u{627}\u{62f}\u{645}";
    const READ: &str = "\u{627}\u{642}\u{631}\u{623} \u{627}\u{644}\u{645}\u{644}\u{641}";
    const AGAIN: &str = "\u{634}\u{63a}\u{644} \u{627}\u{644}\u{627}\u{62e}\u{62a}\u{628}\u{627}\u{631}\u{627}\u{62a} \u{645}\u{631}\u{629} \u{623}\u{62e}\u{631}\u{649}";

    fn say(t: &mut crate::fold::Thread, update: serde_json::Value) {
        t.event(&serde_json::json!({"ev": "update", "seq": 0, "at": 1, "update": update}), 1, false);
    }
    fn call(id: &str, kind: &str, title: &str) -> serde_json::Value {
        serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": title, "kind": kind, "status": "completed"})
    }

    #[test]
    fn a_step_is_read_from_the_side_its_own_words_are() {
        let mut t = crate::fold::Thread::default();
        say(&mut t, call("en", "search", "Check the server"));
        say(&mut t, call("ar", "execute", &format!("{AGAIN} API")));
        say(&mut t, serde_json::json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": CHECK}}));
        say(&mut t, serde_json::json!({"sessionUpdate": "plan", "entries": [{"content": READ, "status": "pending"}, {"content": "npm", "status": "pending"}]}));
        assert_eq!(t.items.iter().map(reads_rtl).collect::<Vec<_>>(), [false, true, true, true]);
        // The calls of a group decide for all of it, and its thoughts only where it has none.
        let group = |parts: &[usize]| Group { id: "g".into(), sort: Sort::Work, head: None, parts: parts.iter().map(|n| Part::Step(*n)).collect() };
        assert_eq!([&[0, 2][..], &[1, 2], &[2]].map(|parts| group_reads_rtl(&group(parts), &t.items)), [false, true, true]);
    }

    /// Where the marks are drawn: a step on the side it is read from, and a group all on one.
    #[gpui_kit::test]
    fn the_marks_of_a_group_stand_on_one_side(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs { steps: prefs::Steps::Timeline, ..Default::default() }, cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("rtl".into(), window, cx));
        view.update(cx, |view, cx| {
            view.open.insert("run-first".into(), true);
            view.live.update(cx, |live, cx| {
                for update in [call("en", "search", "Check the server"), call("ar", "execute", CHECK), call("first", "read", AGAIN), call("second", "read", "Read it")] {
                    say(&mut live.data, update);
                }
                cx.notify();
            });
        });
        cx.run_until_parked();
        let mut at = |name: &'static str| f32::from(cx.debug_bounds(name).unwrap_or_else(|| panic!("{name} is not drawn")).center().x);
        let (left, right) = (at("mark-en"), at("mark-ar"));
        assert!(right - left > 200., "{left} {right}");
        assert_eq!(at("mark-run-first"), right);
        assert_eq!([at("mark-first"), at("mark-second")], [right - f32::from(px(nest())); 2], "its steps stand in from it");
    }

    /// What the turn is doing now is a line under its steps, on their columns.
    #[gpui_kit::test]
    fn the_status_line_stands_on_the_columns_of_the_steps(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs { steps: prefs::Steps::Timeline, ..Default::default() }, cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("status".into(), window, cx));
        view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                say(&mut live.data, call("one", "execute", "Run it"));
                live.data.turn_active = true;
                cx.notify();
            });
        });
        cx.run_until_parked();
        let mut at = |name: &'static str| cx.debug_bounds(name).unwrap_or_else(|| panic!("{name} is not drawn"));
        assert_eq!(at("status-mark").center().x, at("mark-one").center().x);
        assert_eq!(at("status-title").left(), at("title-one").left());
    }

    /// A thought that is not a step is as wide as their cards, and it opens by degrees.
    #[gpui_kit::test]
    fn a_thought_as_a_block_stands_with_the_steps_and_unfolds(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs { thought_step: false, ..Default::default() }, cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("block".into(), window, cx));
        let id = view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                say(&mut live.data, call("one", "search", "Check the server"));
                say(&mut live.data, serde_json::json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "A line of its own.\n\n".repeat(12)}}));
                say(&mut live.data, call("two", "execute", "Run it"));
                cx.notify();
                live.data.items[1].id.clone()
            })
        });
        cx.run_until_parked();
        let reading: &'static str = format!("reading-{id}").leak();
        let card = cx.debug_bounds("card-one").expect("the step is not drawn");
        let words = cx.debug_bounds(reading).expect("the thought is not drawn");
        assert_eq!((words.left(), words.right()), (card.left(), card.right()));
        let tall = |cx: &mut gpui_kit::VisualTestContext| cx.debug_bounds(reading).expect("its words are not drawn").size.height;
        let folded = tall(cx);
        assert_eq!(folded, px(PEEK));
        for open in [true, false] {
            let from = tall(cx);
            view.update(cx, |view, cx| view.toggle(&id, open, cx));
            let mut seen = Vec::new();
            for _ in 0..80 {
                std::thread::sleep(std::time::Duration::from_millis(16));
                view.update(cx, |_, cx| cx.notify());
                cx.run_until_parked();
                seen.push(tall(cx));
            }
            let to = *seen.last().unwrap();
            assert!(if open { to > folded * 2. } else { to == folded }, "{to:?}");
            assert!(seen.iter().filter(|h| **h > from.min(to) && **h < from.max(to)).count() > 3, "{seen:?}");
        }
    }

    /// A search shows the sites that answered, once each, and all of what it found when it is opened.
    #[gpui_kit::test]
    fn a_web_step_wears_the_sites_it_used(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs { steps: prefs::Steps::Timeline, ..Default::default() }, cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("web".into(), window, cx));
        // No site is a real one, and a test fetches no pictures.
        let hits: Vec<_> = (0..9).map(|n| serde_json::json!({"title": format!("Page {n}"), "url": format!("https://s{}.invalid/{n}", n % 8), "description": "Words of the page. ".repeat(60)})).collect();
        let web = |id: &str, name: &str, input: serde_json::Value, output: serde_json::Value| serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": name, "kind": "other", "status": "completed", "rawInput": input, "rawOutput": output});
        view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                say(&mut live.data, web("find", "mcp__web-search__web_search", serde_json::json!({"query": "gpui"}), serde_json::json!({"results": hits})));
                say(&mut live.data, web("page", "webfetch", serde_json::json!({"url": "https://s1.invalid/x"}), serde_json::json!("# A page")));
                cx.notify();
            });
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("sites-page").is_some() && cx.debug_bounds("site-page-0").is_some());
        assert!(cx.debug_bounds("site-find-5").is_some() && cx.debug_bounds("site-find-6").is_none());
        let line = cx.debug_bounds("sites-find").expect("the sites are not drawn");
        assert_eq!(line.left(), cx.debug_bounds("title-find").unwrap().left());
        let more = cx.debug_bounds("more-sites-find").expect("the others are not counted").center();
        cx.simulate_click(more, Modifiers::default());
        cx.run_until_parked();
        assert!(cx.debug_bounds("site-find-7").is_some() && cx.debug_bounds("more-sites-find").is_none());

        view.update(cx, |view, cx| {
            view.toggle("find", true, cx);
            view.toggle("page", true, cx);
        });
        for _ in 0..60 {
            std::thread::sleep(std::time::Duration::from_millis(16));
            view.update(cx, |_, cx| cx.notify());
            cx.run_until_parked();
        }
        let snippet = cx.debug_bounds("snippet-find-hit-0").expect("what it found is not drawn");
        assert_eq!(snippet.size.height, px(48.));
        cx.simulate_click(snippet.center(), Modifiers::default());
        cx.run_until_parked();
        assert!(cx.debug_bounds("snippet-find-hit-0").unwrap().size.height > px(48.));

        cx.update(|_, cx| prefs::pretend(prefs::Prefs { sources_beside: true, steps: prefs::Steps::Timeline, ..Default::default() }, cx));
        view.update(cx, |_, cx| cx.notify());
        cx.run_until_parked();
        assert_eq!(cx.debug_bounds("sites-find").unwrap().center().y, cx.debug_bounds("title-find").unwrap().center().y);
        cx.update(|_, cx| prefs::pretend(prefs::Prefs { show_sources: false, steps: prefs::Steps::Timeline, ..Default::default() }, cx));
        view.update(cx, |_, cx| cx.notify());
        cx.run_until_parked();
        assert!(cx.debug_bounds("sites-find").is_none());
    }

    /// A picture is on the page without its step being opened, and folds away like any other detail.
    #[gpui_kit::test]
    fn a_step_shows_the_picture_it_took_or_read(cx: &mut gpui_kit::TestAppContext) {
        const DOT: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        begin(cx);
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("shot".into(), window, cx));
        let browser = |id: &str, name: &str, content: serde_json::Value| serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": name, "name": name, "kind": "other", "status": "completed", "rawInput": {}, "rawOutput": {"output": "Took a screenshot."}, "content": content});
        let words = serde_json::json!({"type": "content", "content": {"type": "text", "text": "Took a screenshot."}});
        let picture = serde_json::json!({"type": "content", "content": {"type": "image", "data": DOT, "mimeType": "image/png"}});
        view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                say(&mut live.data, browser("shot", "mcp__browser__take_screenshot", serde_json::json!([words, picture])));
                say(&mut live.data, serde_json::json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "There it is."}}));
                say(&mut live.data, browser("tabs", "mcp__browser__list_pages", serde_json::json!([words])));
                say(&mut live.data, serde_json::json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "And the file."}}));
                say(&mut live.data, serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "look", "title": "Read a.png", "name": "read_file", "kind": "read", "status": "completed", "rawInput": {"path": "a.png"}, "content": [words, picture]}));
                cx.notify();
            });
        });
        let settle = |cx: &mut gpui_kit::VisualTestContext| for _ in 0..60 {
            std::thread::sleep(std::time::Duration::from_millis(16));
            view.update(cx, |_, cx| cx.notify());
            cx.run_until_parked();
        };
        settle(cx);
        assert!(cx.debug_bounds("picture-shot").is_some(), "the screenshot is not drawn");
        assert!(cx.debug_bounds("picture-look-part-0").is_some(), "the image that was read is not drawn");
        view.update(cx, |view, cx| {
            assert!(!view.is_open("tabs", false));
            view.toggle("shot", false, cx);
        });
        settle(cx);
        assert!(cx.debug_bounds("picture-shot").is_none(), "it cannot be folded away");
    }

    /// A call on one of Google's apps is that app at work, then the first of what it found, and all of it opened.
    #[gpui_kit::test]
    fn a_call_on_a_google_app_is_drawn_as_that_app(cx: &mut gpui_kit::TestAppContext) {
        use serde_json::json;
        begin(cx);
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("google".into(), window, cx));
        let told = |cx: &mut gpui_kit::VisualTestContext, update: serde_json::Value| {
            view.update(cx, |view, cx| view.live.update(cx, |live, cx| {
                say(&mut live.data, update);
                cx.notify();
            }));
            for _ in 0..60 {
                std::thread::sleep(std::time::Duration::from_millis(16));
                view.update(cx, |_, cx| cx.notify());
                cx.run_until_parked();
            }
        };
        told(cx, json!({"sessionUpdate": "tool_call", "toolCallId": "mail", "title": "x", "name": "mcp__gmail__search_threads", "kind": "other", "status": "in_progress", "rawInput": {"query": "plan"}}));
        assert!(cx.debug_bounds("google-mail").is_some(), "the app is not seen at work");
        let threads: Vec<_> = (0..5).map(|n| json!({"id": n.to_string(), "messages": [{"sender": format!("ada{n}@x.invalid"), "subject": format!("Plan {n}"), "snippet": "It is on.", "date": "2026-12-01T10:00:00Z"}]})).collect();
        told(cx, json!({"sessionUpdate": "tool_call_update", "toolCallId": "mail", "status": "completed", "rawOutput": json!({"threads": threads}).to_string()}));
        let folded = cx.debug_bounds("google-mail").expect("what it found is not under the line").size.height;
        assert!(folded >= px(72.));
        assert!(cx.debug_bounds("head-mail-letter-0").is_none(), "a folded letter is one to press");
        view.update(cx, |view, cx| view.toggle("mail", true, cx));
        told(cx, json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Found."}}));
        // It is the same slip, grown.
        assert!(cx.debug_bounds("google-mail").expect("the slip is gone").size.height > folded * 2.);
        let head = cx.debug_bounds("head-mail-letter-0").expect("the letters are not drawn").center();
        assert!(cx.debug_bounds("letter-mail-letter-0").is_none());
        cx.simulate_click(head, Modifiers::default());
        cx.run_until_parked();
        assert!(cx.debug_bounds("letter-mail-letter-0").is_some(), "a letter does not open");
        view.update(cx, |view, cx| view.toggle("mail", false, cx));
        told(cx, json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": " Folded."}}));
        assert_eq!(cx.debug_bounds("google-mail").expect("the slip is gone").size.height, folded, "it does not fold back to what it was");
    }

    /// Every shape an app answers in can be drawn, folded and open.
    #[gpui_kit::test]
    fn every_google_app_draws_what_it_answers(cx: &mut gpui_kit::TestAppContext) {
        use serde_json::json;
        begin(cx);
        let calls = [
            ("mcp__google_calendar__list_events", json!({}), json!({"events": [{"summary": "Standup", "start": {"dateTime": "2026-12-28T10:00:00"}, "end": {"dateTime": "2026-12-28T10:30:00"}, "attendees": [{"email": "a@x.invalid"}], "conferenceUrl": "https://meet.invalid/a"}, {"summary": "Away", "start": {"date": "2026-12-29"}, "status": "cancelled"}]})),
            ("mcp__google_drive__search_files", json!({"query": "plan"}), json!({"files": [{"title": "Plan", "mimeType": "application/pdf", "viewUrl": "https://drive.invalid/a", "starred": true}, {"title": "Costs", "mimeType": "text/csv"}]})),
            ("mcp__google_docs__read_doc", json!({}), json!({"content": {"title": "Notes", "body": {"content": [{"paragraph": {"elements": [{"textRun": {"content": "One"}}]}}]}}})),
            ("mcp__google_sheets__update_values", json!({"range": "A!B2:C3", "values": [["a", 1], ["b"]]}), json!({"content": {}})),
            ("mcp__google_slides__read_presentation", json!({}), json!({"content": {"slides": [{"pageElements": [{"shape": {"text": {"textElements": [{"textRun": {"content": "Title\nWords"}}]}}}]}]}})),
            ("mcp__google_chat__list_messages", json!({}), json!({"messages": [{"sender": {"displayName": "Ada"}, "plaintextBody": "Hi", "reactionSummaries": [{"emoji": "+1", "count": 2}]}]})),
            ("mcp__google_tasks__list_tasks", json!({}), json!({"tasks": [{"title": "Milk", "completed": true, "deadlineDate": "2026-12-30"}]})),
            ("mcp__gmail__send_message", json!({"to": ["a@x.invalid"], "subject": "Hi", "body": "Words"}), json!({"id": "1"})),
            ("mcp__gmail__list_labels", json!({}), json!({"labels": [{"name": "Work", "labelType": "USER", "messagesUnread": 3}]})),
            ("mcp__google_drive__share_file", json!({"fileId": "f", "emailAddress": "a@x.invalid", "role": "reader"}), json!({})),
            // It found nothing, which its line says already.
            ("mcp__gmail__search_threads", json!({"query": "none"}), json!({})),
        ];
        let last = calls.len() - 1;
        for (n, (name, input, answer)) in calls.into_iter().enumerate() {
            // A thread of its own for each, so that none is out of sight.
            let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new(format!("google-{n}"), window, cx));
            view.update(cx, |view, cx| view.live.update(cx, |live, cx| {
                say(&mut live.data, json!({"sessionUpdate": "tool_call", "toolCallId": "it", "title": "x", "name": name, "kind": "other", "status": "completed", "rawInput": input, "rawOutput": answer.to_string()}));
                cx.notify();
            }));
            cx.run_until_parked();
            assert_eq!(cx.debug_bounds("google-it").is_some(), n != last, "{name}");
            view.update(cx, |view, cx| view.toggle("it", true, cx));
            for _ in 0..40 {
                std::thread::sleep(std::time::Duration::from_millis(16));
                view.update(cx, |_, cx| cx.notify());
                cx.run_until_parked();
            }
            assert!(cx.debug_bounds("google-it").expect("it does not open").size.height > px(20.), "{name}");
            assert!(cx.debug_bounds("google-open-it").is_some(), "{name} has no detail");
        }
    }

    /// The harness's tools by what they did, its other servers by which it was.
    #[test]
    fn a_call_is_marked_as_in_the_web_client() {
        let c = crate::theme::preview(&serde_json::json!({}), false);
        let of = |name: &str, operation: &str| ThreadView::sign(&tools::ToolRef { name: Some(name.into()), raw_input: serde_json::json!({"tool": operation}), ..Default::default() }, &c);
        let run = |operation: &str| of("mcp__harness__harness_run", operation);
        assert_eq!([run("projects_list"), run("projects_delete"), run("")], [(i!("folder"), c.kind_harness), (i!("folder"), c.destructive), (i!("wrench"), c.kind_harness)]);
        assert_eq!(of("mcp__harness__harness_help", ""), (i!("boxes"), c.kind_harness));
        let others = ["mcp__agents__agent_status", "mcp__plan__plan_step", "mcp__plan__plan_set", "mcp__linear__get_issue"];
        assert_eq!(others.map(|name| of(name, "").0), [i!("users"), i!("list-checks"), i!("list-checks"), i!("plug")]);
    }

    #[test]
    fn a_steps_clock_reads_as_the_web_clients() {
        assert_eq!([279, 28_250, 61_000].map(spent), ["279ms", "28s 250ms", "1m 1s"]);
    }

    fn begin(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs { steps: prefs::Steps::Timeline, ..Default::default() }, cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
    }

    /// Whatever they look like, steps have the same parts on the same columns, in a page and on a phone.
    #[gpui_kit::test]
    fn every_design_has_all_of_a_step_on_the_same_columns(cx: &mut gpui_kit::TestAppContext) {
        begin(cx);
        for (n, steps) in [prefs::Steps::Cards, prefs::Steps::Timeline].into_iter().enumerate() {
            cx.update(|cx| prefs::pretend(prefs::Prefs { steps, ..Default::default() }, cx));
            let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new(format!("design-{n}"), window, cx));
            view.update(cx, |view, cx| {
                for id in ["shell", "run-first"] {
                    view.open.insert(id.into(), true);
                }
                view.live.update(cx, |live, cx| {
                    let shell = serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "shell", "title": "Run the tests", "kind": "execute", "status": "completed", "rawInput": {"command": "cargo test"}, "rawOutput": "ok\n".repeat(20)});
                    let bad = serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "bad", "title": "Fetch the page", "kind": "fetch", "status": "failed"});
                    let now = serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "now", "title": "Build the whole of it again, with every target and every feature there is", "kind": "execute", "status": "in_progress"});
                    let long = serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "long", "title": "Write the script", "kind": "execute", "status": "failed", "rawInput": {"command": "echo a line of it\n".repeat(40)}});
                    for update in [call("find", "search", "Find it"), shell, bad, long, call("first", "read", "Read one"), call("second", "read", "Read two"), now] {
                        say(&mut live.data, update);
                    }
                    live.data.turn_active = true;
                    cx.notify();
                });
            });
            for wide in [900., 390.] {
                cx.simulate_resize(size(gpui_kit::px(wide), gpui_kit::px(1_600.)));
                for _ in 0..3 {
                    cx.run_until_parked();
                    cx.update(|window, _| window.refresh());
                }
                cx.run_until_parked();
                let mut at = |part: &str, id: &str| cx.debug_bounds(format!("{part}-{id}").leak()).unwrap_or_else(|| panic!("{steps:?} at {wide} has no {part} of {id}"));
                let column = at("mark", "find").center().x;
                // Its bead begins where the words of the page do. A card does itself.
                let words = (gpui_kit::px(wide).min(crate::theme::chat_width()) - px(32.)).max(Pixels::ZERO);
                let edge = (gpui_kit::px(wide) - words) / 2.;
                let begins = if steps == prefs::Steps::Cards { at("card", "find").left() } else { column - px(sizes().0 / 2.) };
                assert!((begins - edge).abs() < gpui_kit::px(1.), "{steps:?} at {wide}: {begins:?} beside {edge:?}");
                for id in ["find", "shell", "bad", "run-first", "first", "second", "now"] {
                    let (mark, title, card) = (at("mark", id), at("title", id), at("card", id));
                    let level = if ["first", "second"].contains(&id) { column + px(nest()) } else { column };
                    assert_eq!(mark.center().x, level, "{steps:?} at {wide}: {id}");
                    assert!(title.left() > mark.right() && title.right() <= card.right(), "{steps:?} at {wide}: {id}: {title:?} in {card:?}");
                    assert!((mark.center().y - title.center().y).abs() < gpui_kit::px(1.), "{steps:?} at {wide}: {id}: {mark:?} beside {title:?}");
                }
                // Long words stay on one line, inside the card.
                assert_eq!(at("title", "now").size.height, px(LINE), "{steps:?} at {wide}");
                let command = at("caption", "long");
                assert_eq!(command.size.height, px(20.), "{steps:?} at {wide}");
                assert!(command.left() >= at("title", "long").left() && command.right() <= at("card", "long").right(), "{steps:?} at {wide}: {command:?}");
                assert_eq!(at("status", "mark").center().x, column, "{steps:?} at {wide}");
                // One under the other, and none on another.
                assert!(["find", "shell", "bad", "run-first", "now"].windows(2).all(|two| at("card", two[0]).bottom() <= at("card", two[1]).top()), "{steps:?} at {wide}");
                assert!(at("card", "shell").size.height > gpui_kit::px(200.), "{steps:?} at {wide}: it is open");
            }
        }
    }

    /// The line goes from step to step, stops at what is said, and leads down to what the turn is doing.
    #[gpui_kit::test]
    fn steps_are_joined_until_something_is_said(cx: &mut gpui_kit::TestAppContext) {
        begin(cx);
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("joined".into(), window, cx));
        let mut joined = |going: bool| {
            view.update(cx, |view, cx| {
                view.live.update(cx, |live, cx| {
                    if live.data.items.is_empty() {
                        for update in [call("a", "read", "Read it"), call("b", "execute", "Run it"), serde_json::json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "So far so good."}}), call("c", "search", "Find it")] {
                            say(&mut live.data, update);
                        }
                    }
                    live.data.turn_active = going;
                    cx.notify();
                });
            });
            cx.run_until_parked();
            view.update(cx, |view, cx| (0..5).map(|n| { let j = view.joined(n, cx); (j.above, j.below) }).collect::<Vec<_>>())
        };
        let (none, first, second) = ((false, false), (false, true), (true, false));
        assert_eq!(joined(true), [first, second, none, first, second]);
        assert_eq!(joined(false), [first, second, none, none, none]);
        let holder = Joined { above: false, below: false };
        assert_eq!([holder.within(0, 2), holder.within(1, 2)].map(|j| (j.above, j.below)), [(true, true), (true, false)]);
    }

    /// Another design has rows of another height, and all of them are measured again for it.
    #[gpui_kit::test]
    fn the_design_can_be_changed_under_an_open_thread(cx: &mut gpui_kit::TestAppContext) {
        begin(cx);
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("change".into(), window, cx));
        view.update(cx, |view, cx| view.live.update(cx, |live, cx| {
            for update in [call("a", "read", "Read it"), call("b", "execute", "Run it"), call("c", "search", "Find it")] {
                say(&mut live.data, update);
            }
            cx.notify();
        }));
        let mut apart = |steps: prefs::Steps| {
            cx.update(|_, cx| {
                prefs::pretend(prefs::Prefs { steps, ..Default::default() }, cx);
                cx.refresh_windows();
            });
            cx.run_until_parked();
            cx.debug_bounds("mark-c").expect("the last is drawn").top() - cx.debug_bounds("mark-a").expect("the first is drawn").top()
        };
        let (cards, line) = (apart(prefs::Steps::Cards), apart(prefs::Steps::Timeline));
        assert_eq!(line, px((LINE + 8. + 4.) * 2.));
        assert!(line < cards);
        assert_eq!(apart(prefs::Steps::Cards), cards);
    }
}
