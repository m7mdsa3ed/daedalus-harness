//! The steps of a thread, drawn as the web client draws them (components/step-row.tsx and "Steps are a
//! timeline" in client/src/index.css). A step is a line: its mark, its title, its readings. One that
//! stands alone is a card of one, a group is a card whose rows stand flush with its header, and what a
//! line holds comes out under it. Folded, a group shows the marks of its steps, and unfolding carries
//! each to its own line.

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
/// How much of a folded thought shows while it is a block: three of its lines.
const PEEK: f32 = 66.;

/// The disc a mark lies on and the mark itself, against the size of the words beside them.
fn sizes() -> (f32, f32) {
    if ui::narrow() { (22., 15.) } else { (20., 14.) }
}

/// A step coming in. It goes a little past its end, which is the mark landing.
pub const COME: Feel = Feel(0.46, 0.74);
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
}

pub type Detail<'a> = Box<dyn FnOnce(&mut ThreadView, &mut Window, &mut Context<ThreadView>) -> AnyElement + 'a>;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum State {
    Running,
    /// Held until the reader answers.
    Waiting,
    Failed,
    Done,
}

pub enum Words {
    Said(SharedString),
    /// What a group holds: "Reading 3 files", its count in the colour of its rows.
    Counted(Option<String>, Vec<Tally>),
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
    pub server: Option<String>,
    pub file: Option<String>,
    pub caption: Option<String>,
    pub figures: Vec<AnyElement>,
    /// A key at the end of the line, after what is read there.
    pub control: Option<AnyElement>,
    pub detail: Option<Detail<'a>>,
    /// What it shows brings its own ground and fills the card.
    pub bare: bool,
    /// A line that holds lines: they stand in it edge to edge, on its own columns.
    pub holds: bool,
    /// Standing alone it is a card. A plan and a note are only a line.
    pub framed: bool,
    /// What is under its header while it is folded.
    pub peek: Option<AnyElement>,
    pub marks: Vec<Mark>,
    /// What it is on right now, while it is folded.
    pub now: Option<String>,
    pub open: bool,
    pub below: Option<AnyElement>,
    /// The same, when the reader wants it beside the title.
    pub beside: Option<AnyElement>,
    /// It is read from the right, and so is all of its line. Its title decides, unless told otherwise.
    pub rtl: bool,
}

/// Whether a step is read from the right. Its own words decide, not the ones the app puts before them.
pub fn reads_rtl(item: &Item) -> bool {
    match &item.kind {
        Kind::Tool(tool) => gpui_kit::reads_rtl(&tools::heading(tool).title),
        Kind::Text { role: Role::Thought, text, .. } => gpui_kit::reads_rtl(text),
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

/// The same for the steps of a workflow run.
pub fn run_reads_rtl<'a>(steps: impl Iterator<Item = &'a Item>) -> bool {
    let titles: Vec<String> = steps.filter_map(|i| if let Kind::Subagent(s) = &i.kind { Some(s.title()) } else { None }).collect();
    gpui_kit::reads_rtl(&titles.join(" "))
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
            server: None,
            file: None,
            caption: None,
            figures: Vec::new(),
            control: None,
            detail: None,
            bare: false,
            holds: false,
            framed: true,
            peek: None,
            marks: Vec::new(),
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

fn counted(lead: &Option<String>, tallies: &[Tally], c: &Colors) -> StyledText {
    let mut text = lead.clone().unwrap_or_default();
    let mut runs = Vec::new();
    for t in tallies {
        if !text.is_empty() {
            text.push_str(" \u{b7} ");
        }
        text.push_str(&t.verb);
        text.push(' ');
        let from = text.len();
        text.push_str(&t.count.to_string());
        runs.push((from..text.len(), HighlightStyle { color: Some(c.kind(&t.kind)), font_weight: Some(FontWeight::SEMIBOLD), ..Default::default() }));
        text.push(' ');
        text.push_str(&t.nouns());
    }
    StyledText::new(text).with_highlights(runs)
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

/// Steps that are folded: a mark each, in the order they ran.
fn ribbon(marks: &[Mark], rtl: bool, c: &Colors, cx: &App) -> Div {
    let past = marks.len() - shows(marks);
    row()
        .when(rtl, |d| d.flex_row_reverse())
        .flex_shrink_0()
        .h(px(LINE))
        .gap(px(4.))
        .children(marks[..shows(marks)].iter().map(|m| motion::shared(("mark", &m.id), "ribbon", face(m.glyph, m.logo.as_deref(), m.tone, 1., cx).when(m.live, |d| d.opacity(0.6))).within(1.).aloft()))
        .when(past > 0, |d| d.child(div().pl(px(2.)).text_size(px(10.5)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(format!("+{past}"))))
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

/// The disc under a mark, which says what state its step is in. It is wider than the column.
fn disc(tone: Hsla, state: State, lit: f32, grown: f32) -> Div {
    let wide = sizes().0;
    let out = (MARK - wide) / 2.;
    let ground = div().absolute().inset(px(wide * (1. - grown.max(0.)) / 2.)).rounded_full();
    let ground = match state {
        State::Waiting if !motion::calm() => motion::round(2_000, move |t| ground.bg(tone.opacity(0.16 * (0.45 + 0.55 * (t * 2. - 1.).abs())))).into_any_element(),
        State::Running => ground.bg(tone.opacity(0.22)).into_any_element(),
        _ => ground.bg(tone.opacity(0.13 + 0.07 * lit)).into_any_element(),
    };
    let work = (state == State::Running).then(|| ui::at_work(wide, grown, tone));
    div().absolute().left(px(out)).top(px(out)).size(px(wide)).children(work).child(ground)
}

/// An integration's name, in a colour that is its own.
fn server_chip(name: &str, c: &Colors) -> Div {
    let hue = crate::theme::hue_of(name);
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

    /// The file a step was about, which is the way to it.
    fn file_chip(&self, id: &str, path: &str, rtl: bool, c: &Colors, cx: &App) -> Stateful<Div> {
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
            .bg(c.muted)
            .font_family(MONO)
            .text_size(px(12.))
            .line_height(px(16.))
            .text_color(c.muted_fg)
            .child(icon(i!("file-text"), 12., c.muted_fg.opacity(0.8)))
            .child(div().min_w_0().truncate().child(name))
            .tooltip(ui::tip_of(whole))
            .when_some(project.zip(inside), |d, (project, file)| {
                d.cursor_pointer().hover(|s| s.text_color(c.foreground)).on_click(move |_, window, cx| {
                    cx.stop_propagation();
                    crate::dock::beside(crate::route::Route::Files(project.clone(), Some(file.clone())), crate::dock::Side::Right, window, cx)
                })
            })
    }

    pub fn step(&mut self, step: Step, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let among = std::mem::take(&mut self.among);
        let id = step.id.clone();
        let part = |name: &str| SharedString::from(format!("{id}-{name}"));
        let folds = step.detail.is_some();
        let open = folds && self.is_open(&id, step.open);
        let holds = step.holds;
        let alone = !self.inside;
        // What a line holds was often here before it, so only a step's own detail starts out shut.
        let turned = if folds { self.unfolding(&id, step.open, !holds, if holds { DEAL } else { TURN }, window, cx) } else { 0. };
        // One that has only just begun comes in; one that is read back is simply there.
        let came = if self.arrivals.is_new(&id) { motion::arrive(part("came"), 0., 1., COME, window, cx) } else { 1. };
        let shown = motion::smooth((came - 0.15) / 0.8).min(1. - among.hidden);
        let view = cx.entity_id();
        let group: SharedString = format!("step-{id}").into();
        let (active, failed) = (matches!(step.state, State::Running | State::Waiting), step.state == State::Failed);
        // The moment it is done its mark is the colour of a thing that went well, and eases back.
        let since = motion::since(part("state"), &step.state, Feel(0.9, 1.), window, cx);
        let tone = match step.state {
            State::Failed => c.destructive,
            State::Waiting => c.warning,
            State::Done if since < 0.99 => ui::blend(c.success, step.tone, since * since),
            _ => step.tone,
        };
        let ink = if failed { c.destructive } else if step.muted { c.muted_fg } else { ui::blend(c.muted_fg, c.foreground, if active && !holds { 1. } else if holds { 0. } else { turned }) };
        // An Arabic title is read from the right, and its step with it. In a group the group decides.
        let rtl = self.side.unwrap_or(step.rtl);
        let side = |d: Div, far: f32, near: f32| if rtl { d.pr(px(far)).pl(px(near)) } else { d.pl(px(far)).pr(px(near)) };
        let framed = alone && step.framed;
        // Opened, a line is a card too, and one in a card stands a step further in.
        let lifted = if holds && alone { 0. } else { turned };
        let edge = ui::blend(c.border.opacity(0.), c.border, if framed { 1. } else { turned });
        let edge = if failed { ui::blend(edge, c.destructive, 0.35 * if framed { 1. } else { turned }) } else if active && framed { ui::blend(c.border, c.primary, 0.22) } else { edge };
        let rule = c.foreground.opacity(0.07);

        let detail = step.detail.filter(|_| open || turned > 0.004).map(|detail| {
            let was = std::mem::replace(&mut self.inside, true);
            // The lines it gathers stand on its own columns; what a call shows has a side of its own again.
            let outer = std::mem::replace(&mut self.side, holds.then_some(rtl));
            let body = detail(self, window, cx);
            self.side = outer;
            self.inside = was;
            let base = div().w_full().border_t_1().border_color(rule);
            let body = match (step.bare, holds) {
                (_, true) => base.pt(px(2.)).pb(px(6.)).child(body),
                (true, _) => base.rounded_b(px(ROUND)).overflow_hidden().child(body),
                _ => base.p(px(PAD)).child(body),
            };
            ui::opened((view, &id, "detail"), turned, body.into_any_element())
        });
        let title = match step.words {
            Words::Said(text) => div().truncate().child(text).into_any_element(),
            Words::Counted(lead, tallies) => div().truncate().child(counted(&lead, &tallies, &c)).into_any_element(),
        };
        // A group's header has its chevron where a step has its mark. On any other line the chevron stands
        // in for the mark while it is pointed at or open, and a group in a group has it at its end.
        let (heads, ends) = (holds && alone, holds && !alone);
        let chevron = |tone: Hsla| {
            let turn = if rtl { 1. - turned * 0.25 } else { turned * 0.25 };
            row().size(px(MARK)).justify_center().child(icon(if rtl { i!("chevron-left") } else { i!("chevron-right") }, sizes().1, tone).with_transformation(Transformation::rotate(percentage(turn))))
        };
        let mark = div().debug_selector(|| format!("mark-{id}")).relative().flex_shrink_0().size(px(MARK)).my(px((LINE - MARK) / 2.)).map(|d| {
            // One out of the header is its full size already.
            let grown = if among.flies { came } else { came.min(1. - among.hidden) };
            if heads {
                let works = active && turned < 0.5;
                return d.when(works, |d| d.child(disc(c.primary, State::Running, 0., grown))).child(chevron(if active { c.primary } else { c.muted_fg }));
            }
            if among.piled {
                return d;
            }
            let swaps = folds && !ends;
            let glyph = motion::shared(("mark", &id), "line", face(step.glyph, step.logo.as_deref(), tone, grown, cx)).within(1.).aloft();
            d.child(disc(tone, step.state, turned, grown))
                .child(div().when(swaps, |d| d.opacity(1. - turned).when(turned < 0.02, |d| d.group_hover(group.clone(), |s| s.opacity(0.)))).child(glyph))
                .when(swaps, |d| d.child(div().absolute().inset_0().opacity(turned).group_hover(group.clone(), |s| s.opacity(1.)).child(chevron(c.muted_fg))))
        });
        let words = row()
            .when(rtl, |d| d.flex_row_reverse())
            .min_w_0()
            .h(px(LINE))
            .gap(px(8.))
            .child(
                div()
                    .min_w_0()
                    .when(step.now.is_some(), |d| d.flex_shrink_0().max_w(relative(0.55)))
                    .debug_selector(|| format!("title-{id}"))
                    .text_size(title_size())
                    .line_height(px(LINE))
                    .text_color(ink)
                    .when(heads, |d| d.font_weight(FontWeight::MEDIUM))
                    .when(step.mono, |d| d.font_family(MONO))
                    .when(!failed && !step.muted, |d| d.group_hover(group.clone(), |s| s.text_color(c.foreground)))
                    .child(title),
            )
            .children(step.server.as_deref().map(|name| server_chip(name, &c)))
            .children(step.file.as_deref().map(|path| self.file_chip(&id, path, rtl, &c, cx)))
            .children(step.now.map(|now| div().flex_1().min_w_0().when(rtl, |d| d.text_right()).truncate().text_size(px(12.)).text_color(c.muted_fg).child(now)))
            .when(holds && !open && !step.marks.is_empty(), |d| d.child(ribbon(&step.marks, rtl, &c, cx)));
        let toggle = id.clone();
        let pointed = c.foreground.opacity(0.04);
        // Closed, a card is all header, so the pointer tints the whole of it.
        let whole = framed && !open && !failed && step.peek.is_none();
        let head = div()
            .id(part("line"))
            .role(gpui_kit::Role::Button)
            .when(folds, |d| d.aria_expanded(open))
            .group(group.clone())
            .flex()
            .when(rtl, |d| d.flex_row_reverse())
            .items_start()
            .w_full()
            .px(px(PAD))
            .py(px(4.))
            .gap(px(GAP))
            .rounded(px(ROUND))
            .when(folds, |d| d.cursor_pointer().when(!whole, |d| d.hover(|s| s.bg(pointed))).on_click(cx.listener(move |this, _, _, cx| this.toggle(&toggle, !open, cx))))
            .child(mark)
            .child(
                col().flex_1().min_w_0().child(words).when_some(step.caption, |d, caption| {
                    // What was typed keeps its own direction, and stands with the title.
                    d.child(div().mt(px(-4.)).when(rtl, |d| d.text_right()).truncate().text_size(px(12.)).line_height(px(20.)).text_color(c.muted_fg.opacity(0.75)).child(caption))
                })
                // The words come out from behind the mark.
                .when(shown < 1., |d| { let gone = px((1. - shown) * 10.); d.relative().opacity(shown).map(|d| if rtl { d.left(gone) } else { d.right(gone) }) }),
            )
            .children(step.beside.map(|beside| row().min_w_0().max_w(relative(0.5)).h(px(LINE)).child(beside).opacity(shown)))
            .when(!step.figures.is_empty(), |d| d.child(dotted(step.figures, rtl, &c).opacity(shown)))
            .children(step.control.map(|control| row().flex_shrink_0().h(px(LINE)).child(control).opacity(shown)))
            .when(ends, |d| d.child(row().flex_shrink_0().h(px(LINE)).child(chevron(c.muted_fg))));
        let ground = if framed { c.card } else if lifted > 0.004 { ui::blend(c.card.opacity(0.), crate::theme::mix(c.card, if alone { 100. } else { 97. }, c.foreground), lifted) } else { c.card.opacity(0.) };
        let ground = if failed && !framed { ui::blend(ground, c.destructive.opacity(0.04), 1. - lifted) } else { ground };
        let mut depth: Vec<BoxShadow> = Vec::new();
        if active && framed {
            depth.push(BoxShadow::new(px(0.), px(0.), c.primary.opacity(0.06)).spread_radius(px(4.)));
        }
        if lifted > 0.004 && alone {
            depth.extend(ui::shadow_card(&c).into_iter().map(|mut s| { s.color = s.color.opacity(lifted); s }));
        }
        let line = div()
            .id(part("card"))
            .debug_selector(|| format!("card-{id}"))
            .relative()
            .rounded(px(ROUND))
            .border_1()
            .border_color(edge)
            .bg(ground)
            .shadow(depth)
            .when(!alone, |d| d.mx(px((PAD - 1.) * lifted)).my(px(4. * lifted)))
            .when(whole && folds, |d| d.hover(|s| s.bg(crate::theme::mix(c.card, 96., c.foreground))))
            .child(head)
            .children(step.below.map(|below| side(div().w_full().pt(px(2.)).pb(px(8.)), TITLE, PAD).child(below).opacity(shown)))
            .children(detail)
            .children(step.peek);
        // A line in a card has the card's own columns: its edge is there only to be drawn when it opens.
        let line = if alone { div().w_full().child(line) } else { div().mx(px(-1. * (1. - lifted))).my(px(-1. * (1. - lifted))).child(line) };
        // It makes its own room, and what stands under it goes down with it.
        if among.stays || came >= 1. { line.into_any_element() } else { motion::opening((view, &id, "came"), came, line).into_any_element() }
    }

    /// The logo of the server that took a call, where the library has one. Each runtime spells a
    /// server's name its own way, so only its letters and figures are compared.
    pub fn logo_of(&self, item: &Item, cx: &App) -> Option<String> {
        let tool = item.tool()?;
        let (server, ..) = tools::mcp(tool)?;
        if crate::mcp::is_ours(&server) {
            return None;
        }
        let fold = |name: &str| name.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect::<String>();
        let own = fold(&server);
        let all = crate::pages::fetch("/api/mcp-servers", cx)?;
        let row = all.as_array()?.iter().find(|s| s["name"].as_str().is_some_and(|n| fold(n) == own))?;
        row["logoUrl"].as_str().filter(|u| !u.is_empty()).map(str::to_string)
    }

    /// The mark a call wears wherever it is drawn.
    pub fn mark_of(&self, item: &Item, c: &Colors) -> (Glyph, Hsla) {
        let Some(tool) = item.tool() else { return (i!("brain"), c.kind_think) };
        if tool.failed() {
            return (kind_glyph(tools::kind(tool)), c.destructive);
        }
        if let Some(call) = tools::harness::harness(tool) {
            use tools::harness::Act;
            let glyph = match call.act() {
                Some(Act::List) => i!("list"),
                Some(Act::Get) => i!("search"),
                Some(Act::Create) => i!("plus"),
                Some(Act::Update) => i!("pencil"),
                Some(Act::Delete) => i!("trash"),
                Some(Act::Run) => i!("play"),
                None => i!("boxes"),
            };
            return (glyph, if call.act() == Some(Act::Delete) { c.destructive } else { c.kind_harness });
        }
        if tools::launch(tool).is_some() || tools::message(tool).is_some() {
            return (i!("bot"), c.kind_harness);
        }
        if tools::plan_call(tool).is_some() {
            return (i!("list-todo"), c.primary);
        }
        if tools::skill(tool).is_some() {
            return (i!("sparkles"), c.kind_switch);
        }
        let web = tools::web(tool);
        if let Some((server, ..)) = tools::mcp(tool).filter(|_| web.is_none()) {
            return if crate::mcp::is_ours(&server) { (i!("daedalus"), c.kind_harness) } else { (i!("plug"), c.kind_other) };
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
    fn background_key(&self, calls: &[Item], cx: &App) -> Option<AnyElement> {
        let item = calls.iter().rev().find(|i| i.tool().is_some_and(|t| t.can_background()))?;
        let waited = item.started_at.is_some_and(|at| crate::platform::now_ms() - at >= 2_000);
        if !waited || !crate::store::store(cx).read(cx).has("backgroundCommand") {
            return None;
        }
        let (id, live) = (item.id.clone(), self.live.clone());
        let (name, tip) = (SharedString::from(format!("{id}-background")), "Move to the background: the agent goes on without waiting for it");
        let key = if ui::narrow() { ui::key(name, i!("arrow-down-to-line"), tip) } else { ui::button(name, "Background").glyph(i!("arrow-down-to-line")).tip(tip).look(ui::Look::Ghost) };
        let failure = "Couldn't move the command to the background";
        Some(key.dim(ui::Dim::Xs).on_click(move |_, _, cx| live.update(cx, |live, cx| live.act("background_command", serde_json::json!({ "toolCallId": id }), failure, cx))).into_any_element())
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
        let mut step = Step::new(item.id.clone(), glyph, tone, heading.title)
            .state(tool.active(), tool.waiting_since.is_some(), tool.failed())
            .server(heading.server)
            .caption(heading.detail.filter(|_| p.show_tool_command))
            .figure(clock(item).map(spent))
            .figure(at)
            .figure(tool.failed().then(|| div().text_color(c.destructive).child("failed")))
            .open(p.show_tool_details || crate::views::opens(view, p.expand_edits));
        step.file = heading.file;
        step.logo = self.logo_of(item, cx);
        if let Some(call) = tools::harness::harness(tool) {
            step.below = crate::panes::served::names(tool, self.side.unwrap_or(step.rtl), &c);
            if let Some(said) = tools::harness::summary(&call, tool).filter(|_| !tool.failed()) {
                step.figures.insert(0, div().child(said).into_any_element());
            }
        }
        step.mono = tools::web(tool).is_some_and(|(query, url)| query.is_none() && url.is_some());
        step.control = self.background_key(std::slice::from_ref(item), cx);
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
            let rows: Vec<AnyElement> = children.iter().map(|item| this.item(item, window, cx)).collect();
            if view == crate::views::View::Launch {
                return col().gap(px(8.)).children(brief).child(col().children(rows)).child(main).into_any_element();
            }
            col().gap(px(8.)).child(main).children(rows).into_any_element()
        });
        self.step(step, window, cx)
    }

    /// The setting for "still going", kept a moment past the end of a call so a gap between two
    /// does not fold a group and open it again.
    fn held(&mut self, id: &str, live: bool, window: &mut Window) -> bool {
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
        let (calls, marks, head, last, own_rtl) = {
            let items = &self.live.read(cx).data.items;
            let get = |ns: Vec<usize>| ns.into_iter().filter_map(|n| items.get(n).cloned()).collect::<Vec<Item>>();
            (get(g.calls(items)), get(g.marks(items)), g.head.and_then(|n| items.get(n).cloned()), g.all().last().and_then(|n| items.get(*n)).map(|i| i.id.clone()), group_reads_rtl(g, items))
        };
        let rtl = self.side.unwrap_or(own_rtl);
        let _ = last;
        let going = |i: &Item| i.tool().is_some_and(|t| t.active());
        let active = calls.iter().any(going) || head.as_ref().is_some_and(going);
        let live = active || tail;
        let failed = calls.iter().filter(|i| i.tool().is_some_and(|t| t.failed())).count();
        let notes = g.parts.iter().filter(|part| matches!(part, Part::Step(n) if self.live.read(cx).data.items.get(*n).is_some_and(|i| matches!(&i.kind, Kind::Text { role: Role::Agent, .. })))).count();
        let own: Vec<usize> = (0..calls.len()).collect();
        let tallies = groups::tally(&own, &calls);
        let lead = head.as_ref().and_then(Item::tool).map(|t| tools::heading(t).title).or_else(|| tallies.is_empty().then(|| ui::plural(g.parts.len(), "step")));
        let tone = tallies.first().map_or(c.primary, |t| c.kind(&t.kind));
        let marks: Vec<Mark> = marks.iter().map(|i| { let (glyph, tone) = self.mark_of(i, &c); Mark { id: i.id.clone(), glyph, logo: self.logo_of(i, cx), tone, live: going(i) } }).collect();
        let now = calls.iter().rev().find(|i| going(i)).and_then(Item::tool).map(|t| tools::heading(t).title);
        let held = self.held(&g.id, live, window);
        let by_itself = calls.iter().filter_map(Item::tool).any(|t| crate::views::opens(crate::views::of(t), p.expand_edits));
        let default = g.sort != Sort::Work && ((p.open_running_group && held) || by_itself);

        let mut figures: Vec<AnyElement> = Vec::new();
        if g.sort == Sort::Batch {
            figures.push(row().h(px(20.)).px(px(4.)).gap(px(4.)).rounded(px(6.)).bg(c.primary.opacity(0.1)).font_weight(FontWeight::MEDIUM).line_height(px(16.)).text_color(c.primary).child(icon(i!("layers"), 12., c.primary)).child(if ui::narrow() { calls.len().to_string() } else { format!("{} in parallel", calls.len()) }).into_any_element());
            let start = calls.iter().filter_map(|i| i.started_at).min();
            let ends: Option<Vec<i64>> = calls.iter().map(|i| i.ended_at.filter(|_| !going(i))).collect();
            match (start, ends.and_then(|e| e.into_iter().max())) {
                (Some(start), Some(end)) => figures.push(div().child(spent(end - start)).into_any_element()),
                _ => figures.push(div().child(format!("{} of {} running", calls.iter().filter(|i| going(i)).count(), calls.len())).into_any_element()),
            }
        }
        if notes > 0 {
            figures.push(div().child(ui::plural(notes, "note")).into_any_element());
        }
        if failed > 0 {
            figures.push(div().text_color(c.destructive).child(format!("{failed} failed")).into_any_element());
        }
        if let Some(script) = head.as_ref().and_then(Item::tool) {
            let code = tools::stringify(&script.raw_input["code"]);
            let answer = tools::output(script);
            let label = if calls.is_empty() { "Script".to_string() } else if ui::narrow() { calls.len().to_string() } else { format!("{} from code", ui::plural(calls.len(), "call")) };
            figures.push(
                row().id(SharedString::from(format!("{}-code", g.id))).h(px(20.)).px(px(4.)).gap(px(4.)).rounded(px(6.)).bg(c.primary.opacity(0.1)).font_weight(FontWeight::MEDIUM).line_height(px(16.)).text_color(c.primary).cursor_pointer().hover(|s| s.bg(c.primary.opacity(0.2)))
                    .child(icon(i!("square-code"), 12., c.primary)).child(label)
                    .on_click(move |_, window, cx| {
                        cx.stop_propagation();
                        let (code, answer) = (code.clone(), answer.clone());
                        crate::float::dialog(560., None, move |window, cx| {
                            let c = colors(cx);
                            col().p(px(16.)).gap(px(12.)).child(div().font_weight(FontWeight::MEDIUM).child("Script")).child(crate::views::script("script-view", &code, &answer, false, &c, window, cx)).into_any_element()
                        }, window, cx)
                    })
                    .into_any_element(),
            );
        }

        let parts = g.parts.clone();
        let (sort, id) = (g.sort, g.id.clone());
        let timed = (sort == Sort::Batch).then(|| lanes(&calls, rtl, &c)).flatten();
        let peeks = !self.inside && live;
        let open = self.is_open(&id, default);
        let turned = self.unfolding(&id, default, false, DEAL, window, cx);
        let flying: std::collections::HashSet<String> = marks[..shows(&marks)].iter().map(|m| m.id.clone()).collect();
        let list = move |this: &mut Self, all: bool, window: &mut Window, cx: &mut Context<Self>| {
            let c = colors(cx);
            let count = parts.len();
            let from = if all { 0 } else { count.saturating_sub(1) };
            let was = std::mem::replace(&mut this.inside, true);
            let rows: Vec<AnyElement> = parts[from..].iter().enumerate().map(|(n, part)| {
                let ends = tail && from + n + 1 == count;
                let flies = all && matches!(part, Part::Step(n) if this.live.read(cx).data.items.get(*n).is_some_and(|i| flying.contains(&i.id)));
                this.among = Among { piled: !open && flies, flies, hidden: if all { hidden(turned, n, count) } else { 0. }, stays: from > 0 };
                match part {
                    Part::Group(g) => this.group(g, ends, window, cx),
                    Part::Step(n) => {
                        let Some(item) = this.live.read(cx).data.items.get(*n).cloned() else { return Empty.into_any_element() };
                        let words = matches!(&item.kind, Kind::Text { role: Role::Agent | Role::User | Role::Notice, .. } | Kind::Error { .. });
                        let among = this.among;
                        if words {
                            this.among = Among::default();
                        }
                        let row = this.item(&item, window, cx);
                        this.among = Among::default();
                        if words {
                            // Words start where the titles do.
                            let (far, near) = (px(TITLE), px(PAD));
                            div()
                                .relative()
                                .opacity(1. - among.hidden)
                                .map(|d| if rtl { d.pr(far).pl(near) } else { d.pl(far).pr(near) })
                                .py(px(4.))
                                .child(row)
                                .into_any_element()
                        } else {
                            row
                        }
                    }
                }
            }).collect();
            this.inside = was;
            let key = id.clone();
            col()
                .w_full()
                .children(timed.filter(|_| all))
                .child(
                    col().w_full().when(from > 0, |d| {
                        d.child(div().id(SharedString::from(format!("{key}-earlier"))).map(|d| if rtl { d.pr(px(TITLE)).text_right() } else { d.pl(px(TITLE)) }).h(px(32.)).rounded(px(ROUND)).text_size(px(12.)).line_height(px(32.)).text_color(c.muted_fg).cursor_pointer().hover(|s| s.bg(c.foreground.opacity(0.04)).text_color(c.foreground)).child(format!("{from} earlier {}", if from == 1 { "step" } else { "steps" })).on_click(cx.listener(move |this, _, _, cx| this.toggle(&key, true, cx))))
                    }).children(rows),
                )
                .into_any_element()
        };

        let glyph = match sort { Sort::Script => i!("square-code"), Sort::Batch => i!("layers"), _ => i!("list") };
        let state = (active || live && !self.inside, false, failed > 0 && !active && (self.inside || g.sort == Sort::Work));
        // Folded and at work, it shows the step it is on.
        let peek = peeks && !open && turned < 0.02;
        // Folded by hand, it comes back out from under its header.
        let peeked = motion::follow(SharedString::from(format!("{}-peek", g.id)), if peek { 1. } else { 0. }, TURN, window, cx);
        let list = std::rc::Rc::new(std::cell::RefCell::new(Some(list)));
        let shown = list.clone();
        let mut step = Step::new(g.id.clone(), glyph, tone, "").rtl(rtl).state(state.0, state.1, state.2).open(default).detail(true, move |this, window, cx| shown.take().map_or_else(|| Empty.into_any_element(), |list| list(this, true, window, cx)));
        step.words = Words::Counted(lead, tallies);
        step.figures = figures;
        step.holds = true;
        step.marks = marks;
        step.now = now.filter(|_| !open && !peek);
        // The line it is on is folded away, and its key with it.
        step.control = if step.now.is_some() { self.background_key(&calls, cx) } else { None };
        if !peek {
            return self.step(step, window, cx);
        }
        // The one mark there is stands under it already.
        step.marks = Vec::new();
        step.detail = Some(Box::new(|_, _, _| Empty.into_any_element()));
        let outer = self.side.replace(rtl);
        let under = list.take().map(|list| list(self, false, window, cx));
        self.side = outer;
        step.peek = under.map(|under| ui::opened((cx.entity_id(), &g.id, "peek"), peeked.clamp(0., 1.), div().pb(px(4.)).child(under).into_any_element()));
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
            let turned = self.unfolding(&item.id, p.show_thinking && live, false, TURN, window, cx);
            let came = if self.arrivals.is_new(&item.id) { motion::arrive(SharedString::from(format!("{}-came", item.id)), 0., 1., COME, window, cx) } else { 1. };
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
                .cursor_pointer()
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

/// The calls of one reply as bars on one clock: what overlapped, and which of them held it up.
fn lanes(calls: &[Item], rtl: bool, c: &Colors) -> Option<AnyElement> {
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
            prefs::init(cx);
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
        assert_eq!([at("mark-run-first"), at("mark-first"), at("mark-second")], [right; 3]);
    }

    /// What the turn is doing now is a line under its steps, on their columns.
    #[gpui_kit::test]
    fn the_status_line_stands_on_the_columns_of_the_steps(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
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
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("web".into(), window, cx));
        // No site is a real one, so nothing is asked of the network but what cannot answer.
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

        cx.update(|_, cx| prefs::pretend(prefs::Prefs { sources_beside: true, ..Default::default() }, cx));
        view.update(cx, |_, cx| cx.notify());
        cx.run_until_parked();
        assert_eq!(cx.debug_bounds("sites-find").unwrap().center().y, cx.debug_bounds("title-find").unwrap().center().y);
        cx.update(|_, cx| prefs::pretend(prefs::Prefs { show_sources: false, ..Default::default() }, cx));
        view.update(cx, |_, cx| cx.notify());
        cx.run_until_parked();
        assert!(cx.debug_bounds("sites-find").is_none());
    }

    #[test]
    fn a_steps_clock_reads_as_the_web_clients() {
        assert_eq!([279, 28_250, 61_000].map(spent), ["279ms", "28s 250ms", "1m 1s"]);
    }
}
