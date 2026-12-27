//! The chips that stand in a line of text: a link, a file, a task, a thread, a long paste. One face for
//! each kind, the same where it is written and where it was said, and a card with more when the pointer
//! rests on it.
//!
//! A new kind of mention is a line in KINDS here and one in the server's grammar.

mod card;
pub mod press;
pub mod sent;

use crate::{
    i, net,
    pages::fetch,
    route::Route,
    store::store,
    theme::{Colors, colors, px},
    ui::{self, Glyph, icon, row},
    wire::{Project, Session},
};
use gpui_kit::{
    component::text::{InlineElement, InlineRenderContext, MarkdownExtensions, MarkdownNode, MarkdownParseContext, MarkdownPlugin, markdown_ast},
    prelude::FluentBuilder as _,
    *,
};
use regex::Regex;
use sent::Sent;
use std::{
    cell::RefCell,
    collections::HashMap,
    ops::Range,
    rc::Rc,
    sync::{Arc, LazyLock},
    time::Duration,
};

/// A thing that is mentioned as @kind:ref. The names are the server's (mentions/grammar.ts).
pub struct Kind {
    pub name: &'static str,
    /// What a list of them is called.
    pub label: &'static str,
    pub glyph: Glyph,
    pub hint: &'static str,
    pub tone: fn(&Colors) -> Hsla,
}

pub const KINDS: [Kind; 9] = [
    Kind { name: "thread", label: "Threads", glyph: i!("messages-square"), hint: "Another thread's transcript", tone: |c| c.kind_harness },
    Kind { name: "commit", label: "Commits", glyph: i!("git-commit-horizontal"), hint: "A commit: message and patch", tone: |c| c.kind_edit },
    Kind { name: "branch", label: "Branches", glyph: i!("git-branch"), hint: "A branch: its commits and diff", tone: |c| c.kind_edit },
    Kind { name: "tag", label: "Tags", glyph: i!("tag"), hint: "A tag: message and commit", tone: |c| c.kind_edit },
    Kind { name: "git", label: "Changes", glyph: i!("git-compare"), hint: "Changes, staged, last turn, stash", tone: |c| c.kind_edit },
    Kind { name: "run", label: "Runs", glyph: i!("play"), hint: "A workflow run's result", tone: |c| c.kind_harness },
    Kind { name: "kb", label: "Knowledge", glyph: i!("book-open"), hint: "A knowledge-base entry", tone: |c| c.kind_think },
    Kind { name: "term", label: "Output", glyph: i!("terminal"), hint: "Output of a recent ! command", tone: |c| c.kind_execute },
    Kind { name: "mcp", label: "MCP", glyph: i!("plug"), hint: "A resource an MCP server serves", tone: |c| c.kind_fetch },
];

impl PartialEq for Kind {
    fn eq(&self, other: &Self) -> bool {
        self.name == other.name
    }
}
impl std::fmt::Debug for Kind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.name)
    }
}

/// What is typed after the @, when it opens with a kind the server knows.
pub fn kind_query(needle: &str) -> Option<(&'static Kind, &str)> {
    let (name, rest) = needle.split_once(':')?;
    Some((KINDS.iter().find(|k| k.name == name)?, rest))
}

#[derive(Clone, Debug, PartialEq)]
pub enum Chip {
    Link(String),
    /// A path as it was written, inside the project or not.
    Path(String),
    Lines { path: String, from: usize, to: usize },
    Task(String),
    Kind(&'static Kind, String),
    /// A body that is kept beside the text.
    Parked { quote: bool, n: usize },
}

static INLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[(pasted|quoted) text #(\d+)\]|https?://[^\s<>()]+|(?:^|[\s(])@([^\s@]+)").expect("a pattern"));
static TASK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Z][A-Z0-9]{1,5}-\d+$").expect("a pattern"));
static LINES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(.+?):(\d+)(?:-(\d+))?$").expect("a pattern"));

/// What ends a sentence is the sentence's, not the word's.
fn bare(word: &str) -> &str {
    word.trim_end_matches(['.', ',', ';', ':', '!', '?', ')', ']', '}', '\'', '"'])
}

impl Chip {
    /// A mention, without its @.
    fn mention(word: &str) -> Option<Self> {
        if TASK.is_match(word) {
            return Some(Self::Task(word.into()));
        }
        if let Some((kind, rest)) = kind_query(word) {
            return (!rest.is_empty()).then(|| Self::Kind(kind, rest.into()));
        }
        if let Some(found) = LINES.captures(word) {
            let from = found[2].parse().ok()?;
            let to = found.get(3).map_or(Some(from), |n| n.as_str().parse().ok())?;
            if from >= 1 && to >= from {
                return Some(Self::Lines { path: found[1].into(), from, to });
            }
        }
        word.contains(['/', '.', '~']).then(|| Self::Path(word.into()))
    }

    /// The words it stands for in the text.
    pub fn token(&self) -> String {
        match self {
            Self::Link(url) => url.clone(),
            Self::Path(path) => format!("@{path}"),
            Self::Lines { path, from, to } if from == to => format!("@{path}:{from}"),
            Self::Lines { path, from, to } => format!("@{path}:{from}-{to}"),
            Self::Task(key) => format!("@{key}"),
            Self::Kind(kind, r) => format!("@{}:{r}", kind.name),
            Self::Parked { quote, n } => sent::token(*quote, *n),
        }
    }

    /// One token on its own.
    pub fn parse(token: &str) -> Option<Self> {
        scan(token).into_iter().next().map(|(_, chip)| chip)
    }

    /// Whether the server has to read it before the message goes.
    pub fn is_expanded(&self) -> bool {
        matches!(self, Self::Kind(..) | Self::Lines { .. })
    }
}

/// The chips in a run of plain text, and where each stands.
pub fn scan(text: &str) -> Vec<(Range<usize>, Chip)> {
    INLINE
        .captures_iter(text)
        .filter_map(|found| {
            let whole = found.get(0)?;
            if let Some(word) = found.get(3) {
                let word_ = bare(word.as_str());
                let at = word.start() - 1;
                return Some((at..at + 1 + word_.len(), Chip::mention(word_)?));
            }
            if let (Some(what), Some(n)) = (found.get(1), found.get(2)) {
                return Some((whole.range(), Chip::Parked { quote: what.as_str() == "quoted", n: n.as_str().parse().ok()? }));
            }
            let url = bare(whole.as_str());
            (url.len() > "https://".len()).then(|| (whole.start()..whole.start() + url.len(), Chip::Link(url.into())))
        })
        .collect()
}

/// Whose text it is, and what came with it.
#[derive(Clone, Default)]
pub struct Scope {
    pub thread: String,
    pub sent: Arc<Sent>,
    /// It is still being written, and the thread has nobody who could be told of a task.
    pub untold: bool,
}

impl Scope {
    fn project(&self, cx: &App) -> Option<Project> {
        let shared = store(cx);
        let store = shared.read(cx);
        store.project(&store.session(&self.thread)?.project_id).cloned()
    }
}

/// A path in the project's own terms, or nothing when it is somewhere else.
fn within(path: &str, cwd: &str) -> Option<String> {
    let path = path.trim_end_matches('/');
    if let Some(rest) = path.strip_prefix(cwd.trim_end_matches('/')).filter(|_| path.starts_with('/')) {
        return if rest.is_empty() { Some(String::new()) } else { rest.strip_prefix('/').map(str::to_string) };
    }
    (!path.starts_with(['/', '~']) && !path.split('/').any(|p| p == "..")).then(|| path.trim_start_matches("./").to_string())
}

fn base(path: &str) -> &str {
    let path = path.trim_end_matches('/');
    path.rsplit('/').next().filter(|b| !b.is_empty()).unwrap_or(path)
}

pub fn file_glyph(path: &str) -> Glyph {
    let name = base(path);
    match name.rsplit_once('.').map(|(_, end)| end.to_lowercase()).as_deref() {
        None => if path.contains('/') || path.starts_with('~') { i!("folder") } else { i!("file") },
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "ico") => i!("file-image"),
        Some("zip" | "gz" | "tar" | "7z") => i!("file-archive"),
        Some("csv" | "xlsx" | "xls") => i!("file-spreadsheet"),
        Some("mp4" | "mov" | "webm") => i!("file-video-camera"),
        Some("md" | "txt" | "log" | "pdf" | "doc" | "docx") => i!("file-text"),
        Some(_) => i!("file-code"),
    }
}

pub fn host(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let host = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    let host = host.rsplit('@').next().unwrap_or(host);
    host.strip_prefix("www.").unwrap_or(host).to_string()
}

/// A thread by its id, asked for when the list has not come to it.
fn thread(id: &str, cx: &App) -> Option<Session> {
    if let Some(known) = store(cx).read(cx).session(id) {
        return Some(known.clone());
    }
    let rows = fetch(&format!("/api/sessions?ids={}", net::encode(id)), cx)?;
    crate::wire::read_list::<Session>(&rows).into_iter().find(|s| s.id == id).map(Session::tidy)
}

/// The part of a thread's ref that names it, and the turn if it names one.
fn thread_ref(r: &str) -> (&str, Option<&str>) {
    r.split_once('#').map_or((r, None), |(id, rest)| (id, rest.strip_prefix("turn-")))
}

fn short(id: &str) -> String {
    id.chars().take(8).collect()
}

enum Mark {
    Glyph(Glyph),
    Picture(String),
    Project(String),
    Agent(String),
}

impl Mark {
    fn draw(&self, glyph: Glyph, size: f32, tone: Hsla, cx: &App) -> AnyElement {
        match self {
            Self::Glyph(own) => icon(own, size, tone).into_any_element(),
            Self::Picture(url) => ui::picture(url, size, true, cx, || icon(glyph, size, tone).into_any_element()),
            Self::Project(id) => ui::project_face(id, size, cx),
            Self::Agent(data) => ui::agent_mark(data, size, tone),
        }
    }
}

/// How a chip looks: its mark, its name, a fact beside it, and the colour of its kind.
struct Face {
    mark: Mark,
    glyph: Glyph,
    label: String,
    aside: Option<String>,
    tone: Hsla,
}

impl Face {
    fn plain(glyph: Glyph, label: impl Into<String>, tone: Hsla) -> Self {
        Self { mark: Mark::Glyph(glyph), glyph, label: label.into(), aside: None, tone }
    }
    fn aside(mut self, aside: impl Into<String>) -> Self {
        self.aside = Some(aside.into()).filter(|a: &String| !a.is_empty());
        self
    }
}

fn face(chip: &Chip, label: Option<&str>, still: bool, scope: &Scope, cx: &App) -> Face {
    let c = colors(cx);
    match chip {
        Chip::Link(url) => {
            let own = host(url);
            // One that is still being written is another address with every letter.
            let page = if still { None } else { fetch(&format!("/api/link-preview?url={}", net::encode(url)), cx) };
            let said = |key: &str| page.as_ref().and_then(|p| p[key].as_str()).map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
            let name = label.filter(|l| *l != url && !l.is_empty()).map(str::to_string);
            let mut face = match name.or_else(|| said("title")) {
                Some(name) => Face::plain(i!("link"), crate::wire::one_line(&name), c.kind_fetch).aside(own),
                None => Face::plain(i!("link"), own, c.kind_fetch),
            };
            if let Some(image) = said("image") {
                face.mark = Mark::Picture(image);
            }
            face
        }
        Chip::Path(path) => {
            let whole = path.trim_end_matches('/');
            let shared = store(cx);
            if let Some(p) = shared.read(cx).projects.iter().find(|p| p.cwd.trim_end_matches('/') == whole && !whole.is_empty()) {
                return Face { mark: Mark::Project(p.id.clone()), ..Face::plain(i!("folder"), p.name.clone(), c.kind_harness) };
            }
            Face::plain(file_glyph(path), base(path), c.kind_read)
        }
        Chip::Lines { path, from, to } => Face::plain(file_glyph(path), base(path), c.kind_read).aside(if from == to { format!("line {from}") } else { format!("{from}\u{2013}{to}") }),
        Chip::Task(key) => {
            let face = Face::plain(i!("square-check"), key.clone(), c.primary);
            match crate::board::known(key, cx) {
                Some(known) => Face { glyph: known.glyph(), mark: Mark::Glyph(known.glyph()), ..face }.aside(crate::wire::one_line(&known.task.title)),
                None => face,
            }
        }
        Chip::Parked { quote: false, n } => {
            let lines = scope.sent.body(false, *n).map_or(0, |b| b.split('\n').count());
            Face::plain(i!("clipboard-list"), format!("Pasted text #{n}"), c.kind_search).aside(if lines > 0 { ui::plural(lines, "line") } else { String::new() })
        }
        Chip::Parked { quote: true, n } => {
            let body = scope.sent.body(true, *n).unwrap_or_default();
            let more = body.lines().filter(|l| !l.trim().is_empty()).count().saturating_sub(1);
            let first = crate::tools::first_line(body.trim_start());
            Face::plain(i!("text-quote"), if first.is_empty() { "Quote".into() } else { first }, c.kind_think).aside(if more > 0 { format!("+{more}") } else { String::new() })
        }
        Chip::Kind(kind, r) => {
            let face = |label: String| Face::plain(kind.glyph, label, (kind.tone)(&c));
            match kind.name {
                "thread" => {
                    let (id, turn) = thread_ref(r);
                    let found = thread(id, cx);
                    let mark = found.as_ref().and_then(|s| store(cx).read(cx).agent(&s.agent_id).map(|a| Mark::Agent(a.icon.clone())));
                    let title = found.map(|s| s.title).filter(|t| !t.is_empty()).unwrap_or_else(|| format!("Thread {}", short(id)));
                    let face = face(title).aside(turn.map_or(String::new(), |t| format!("turn {t}")));
                    Face { mark: mark.unwrap_or(Mark::Glyph(kind.glyph)), ..face }
                }
                "commit" => face(short(r)),
                "run" => face(format!("run {}", short(r))),
                "kb" => face(format!("note {}", short(r))),
                "term" => face(if r == "last" { "last command".into() } else { format!("output {}", short(r)) }),
                "mcp" => {
                    let (server, uri) = r.split_once('/').unwrap_or(("", r));
                    let name = fetch("/api/mcp-servers", cx).and_then(|v| v.as_array()?.iter().find(|s| s["id"] == server)?["name"].as_str().map(str::to_string));
                    face(base(uri.split(['?', '#']).next().unwrap_or(uri)).to_string()).aside(name.unwrap_or_default())
                }
                _ => face(r.clone()),
            }
        }
    }
}

/// Where a chip leads, when that is a page of the app.
fn place(chip: &Chip, scope: &Scope, cx: &App) -> Option<Route> {
    match chip {
        Chip::Path(path) | Chip::Lines { path, .. } => {
            let whole = path.trim_end_matches('/');
            if let Some(p) = store(cx).read(cx).projects.iter().find(|p| p.cwd.trim_end_matches('/') == whole) {
                return Some(Route::Project(p.id.clone()));
            }
            let project = scope.project(cx)?;
            let own = within(path, &project.cwd)?;
            // A folder has no page of its own.
            let folder = path.ends_with('/') || file_glyph(path) == i!("folder");
            Some(Route::Files(project.id, Some(own).filter(|p| !p.is_empty() && !folder)))
        }
        Chip::Task(key) => crate::board::known(key, cx).map(|k| Route::Board(Some(format!("{}?task={}", k.task.board_id, k.task.id)))),
        Chip::Kind(kind, r) if kind.name == "thread" => Some(Route::Thread(thread_ref(r).0.into())),
        Chip::Kind(kind, r) if kind.name == "git" && !r.starts_with("stash") => scope.project(cx).map(|p| Route::Changes(p.id)),
        _ => None,
    }
}

type Act = Rc<dyn Fn(&mut Window, &mut App)>;

/// Something more that can be done with it where it stands.
#[derive(Clone)]
pub struct Hand {
    pub label: &'static str,
    pub glyph: Glyph,
    pub act: Act,
}

/// A chip, ready to be drawn.
pub struct Pill {
    pub id: ElementId,
    pub chip: Chip,
    /// The words its author gave it.
    pub label: Option<String>,
    /// It is still being written, so nothing is asked about it yet.
    pub still: bool,
    pub scope: Scope,
    /// The size of the words round it.
    pub size: Pixels,
    pub picked: bool,
    /// In the composer: what can be done to it. A press picks it there and leads nowhere.
    pub hands: Option<Vec<Hand>>,
    /// Its name alone, as wide as its place lets it be: for a place that has a width of its own.
    pub brief: bool,
}

impl Pill {
    pub fn tall(size: Pixels) -> Pixels {
        (size * 1.44).round()
    }

    pub fn draw(self, cx: &App) -> Stateful<Div> {
        let c = colors(cx);
        let Self { id, chip, label, still, scope, size, picked, hands, brief } = self;
        let mut face = face(&chip, label.as_deref(), still, &scope, cx);
        if brief {
            face.aside = None;
        }
        let words = size * 0.91;
        let mark = f32::from(words) / crate::theme::scale();
        let ground = |a: f32| face.tone.opacity(if c.dark { a * 1.35 } else { a });
        let (rest, over) = if picked { (ground(0.26), ground(0.3)) } else { (ground(0.1), ground(0.19)) };
        let held = card::Held { chip: chip.clone(), label, scope: scope.clone(), hands: hands.clone().unwrap_or_default() };
        let shown = held.clone();
        // In a message that is being written the keys are the message's.
        let stops = hands.is_none();
        row()
            .id(id)
            .when(stops, |d| press::stop(d, &c).role(Role::Link))
            .h(Self::tall(size))
            .min_w_0()
            .when(!brief, |d| d.max_w(px(290.)))
            .pl(px(5.))
            .pr(px(6.))
            .gap(px(4.))
            .rounded(px(6.5))
            .bg(rest)
            .hover(move |s| s.bg(over))
            .cursor_pointer()
            .text_size(words)
            .line_height(Self::tall(size))
            .font_weight(FontWeight::MEDIUM)
            .text_color(c.foreground)
            .whitespace_nowrap()
            .child(face.mark.draw(face.glyph, mark, face.tone, cx))
            .child(div().min_w_0().truncate().child(face.label))
            .when_some(face.aside, |d, aside| {
                // What a task is called may be as long as it likes; a fact is said whole.
                let long = aside.chars().count() > 18;
                d.child(div().map(|d| if long { d.min_w_0().truncate() } else { d.flex_shrink_0() }).font_weight(FontWeight::NORMAL).text_color(c.muted_fg).child(aside))
            })
            .tooltip_show_delay(Duration::from_millis(280))
            .hoverable_tooltip(move |_, cx| cx.new(|cx| card::Card::new(held.clone(), true, cx)).into())
            .on_click(move |_, window, cx| {
                cx.stop_propagation();
                if hands.is_none() {
                    if let Chip::Link(url) = &chip {
                        return cx.open_url(url);
                    }
                    if let Some(place) = place(&chip, &scope, cx) {
                        return go(place, window, cx);
                    }
                }
                shown.clone().show(window, cx);
            })
    }
}

/// Beside what is being read, for what is looked at along with it.
fn go(place: Route, window: &mut Window, cx: &mut App) {
    match place {
        Route::Files(..) | Route::Changes(_) => crate::dock::beside(place, crate::dock::Side::Right, window, cx),
        _ => crate::dock::pick(place, false, window, cx),
    }
}

// ---- in prose ----

/// What is held for a chip from the reading of the text to its drawing.
struct Found {
    chip: Chip,
    label: Option<String>,
    /// Nothing comes after it.
    last: bool,
}

struct Chips {
    live: bool,
    scope: Scope,
}

/// The address a chip has while it is markdown.
const SCHEME: &str = "chip:";

impl MarkdownPlugin for Chips {
    fn name(&self) -> &str {
        "chip"
    }

    fn parse(&self, node: &markdown_ast::Node, cx: &MarkdownParseContext<'_>) -> Option<MarkdownNode> {
        let markdown_ast::Node::Link(link) = node else { return None };
        if let Some(token) = link.url.strip_prefix(SCHEME) {
            let token = net::unescaped(token);
            let chip = Chip::parse(&token)?;
            return Some(MarkdownNode::new("chip", Found { chip, label: None, last: false }).text(token.clone()).markdown(token));
        }
        if !link.url.starts_with("http://") && !link.url.starts_with("https://") {
            return None;
        }
        // Words with marks of their own keep them, and stay an ordinary link.
        let label = match link.children.as_slice() {
            [] => None,
            [markdown_ast::Node::Text(text)] => Some(text.value.clone()),
            _ => return None,
        };
        let last = node.position().is_some_and(|p| p.end.offset >= cx.source().trim_end().len());
        let said = label.clone().unwrap_or_else(|| link.url.clone());
        Some(MarkdownNode::new("chip", Found { chip: Chip::Link(link.url.clone()), label, last }).text(said.clone()).accessibility_label(said))
    }

    fn render_inline(&self, node: &MarkdownNode, context: &InlineRenderContext, window: &mut Window, cx: &mut App) -> Option<InlineElement> {
        let found: &Found = node.data()?;
        let at = node.source_range().map_or(0, |r| r.start);
        let size = context.font_size();
        let pill = Pill {
            id: ElementId::from((SharedString::from(format!("chip-{}", node.as_text())), at)),
            chip: found.chip.clone(),
            label: found.label.clone(),
            still: self.live && found.last,
            scope: self.scope.clone(),
            size,
            picked: false,
            hands: None,
            brief: false,
        };
        // Its words stand on the line the others stand on.
        let (tall, words) = (Pill::tall(size), size * 0.91);
        let font = window.text_system().resolve_font(&context.text_style().font());
        let (up, down) = (window.text_system().ascent(font, words), window.text_system().descent(font, words).abs());
        Some(InlineElement::new(div().px(px(1.)).child(pill.draw(cx))).with_baseline((tall - up - down) / 2. + up))
    }
}

/// Links as chips, for any prose.
pub fn links(live: bool) -> MarkdownExtensions {
    static BOTH: LazyLock<[MarkdownExtensions; 2]> = LazyLock::new(|| [false, true].map(|live| MarkdownExtensions::default().plugin(Chips { live, scope: Scope::default() })));
    BOTH[usize::from(live)].clone()
}

/// Every chip, for what somebody wrote.
pub fn all(scope: Scope) -> MarkdownExtensions {
    MarkdownExtensions::default().plugin(Chips { live: false, scope })
}

/// A sent message, ready to be read.
pub struct Said {
    /// Its words as markdown, with an address for each chip.
    pub source: SharedString,
    pub sent: Arc<Sent>,
}

/// A message taken apart once, however often it is drawn.
pub fn said(text: &str) -> Rc<Said> {
    thread_local! {
        static HELD: RefCell<HashMap<String, Rc<Said>>> = RefCell::default();
    }
    if let Some(held) = HELD.with_borrow(|h| h.get(text).cloned()) {
        return held;
    }
    let sent = sent::fold(text);
    let made = Rc::new(Said { source: marked_up(&sent).into(), sent: Arc::new(sent) });
    HELD.with_borrow_mut(|h| {
        if h.len() > 300 {
            h.clear();
        }
        h.insert(text.into(), made.clone());
    });
    made
}

/// The text with every chip in it written as a link. What is code stays as it is.
fn marked_up(sent: &Sent) -> String {
    fn words(node: &markdown::mdast::Node, out: &mut Vec<Range<usize>>) {
        use markdown::mdast::Node;
        match node {
            Node::Text(text) => out.extend(text.position.as_ref().map(|p| p.start.offset..p.end.offset)),
            Node::Link(_) | Node::LinkReference(_) => {}
            _ => node.children().into_iter().flatten().for_each(|child| words(child, out)),
        }
    }
    let text = &sent.text;
    if !text.contains('@') && sent.parked.is_empty() {
        return text.clone();
    }
    let Ok(tree) = markdown::to_mdast(text, &markdown::ParseOptions::gfm()) else { return text.clone() };
    let mut runs = Vec::new();
    words(&tree, &mut runs);
    let (mut out, mut last) = (String::with_capacity(text.len() + 64), 0);
    for run in runs {
        for (at, chip) in scan(text.get(run.clone()).unwrap_or_default()) {
            // A token somebody typed has nothing behind it, and stays the words it is.
            if matches!(chip, Chip::Link(_)) || matches!(chip, Chip::Parked { quote, n } if sent.body(quote, n).is_none()) {
                continue;
            }
            out.push_str(&text[last..run.start + at.start]);
            out.push_str(&format!("[c]({SCHEME}{})", net::encode(&chip.token())));
            last = run.start + at.end;
        }
    }
    out.push_str(&text[last..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn found(text: &str) -> Vec<String> {
        scan(text).into_iter().map(|(at, chip)| {
            assert_eq!(&text[at], chip.token());
            format!("{chip:?}")
        }).collect()
    }

    #[test]
    fn each_kind_is_told_by_how_it_is_written() {
        assert_eq!(found("see @src/a.ts, then @DAE-12."), [r#"Path("src/a.ts")"#, r#"Task("DAE-12")"#]);
        assert_eq!(found("@src/a.ts:40-80 (@b.rs:7)"), [r#"Lines { path: "src/a.ts", from: 40, to: 80 }"#, r#"Lines { path: "b.rs", from: 7, to: 7 }"#]);
        assert_eq!(found("@thread:abc#turn-2 @branch:feature/x"), [r#"Kind(thread, "abc#turn-2")"#, r#"Kind(branch, "feature/x")"#]);
        assert_eq!(found("at https://a.dev/x?y=1. [pasted text #3]"), [r#"Link("https://a.dev/x?y=1")"#, "Parked { quote: false, n: 3 }"]);
        assert!(found("me@example.com @channel @foo:bar https://").is_empty());
    }

    #[test]
    fn the_kinds_are_the_servers() {
        let grammar = include_str!("../../server/src/mentions/grammar.ts");
        let list = grammar.split("MENTION_KINDS = [").nth(1).and_then(|rest| rest.split(']').next()).expect("the list");
        let theirs: Vec<&str> = list.split(',').map(|k| k.trim().trim_matches('"')).filter(|k| !k.is_empty()).collect();
        assert_eq!(KINDS.map(|k| k.name).to_vec(), theirs);
    }

    #[test]
    fn a_path_is_the_projects_only_inside_it() {
        assert_eq!(within("/w/p/src/a.rs", "/w/p/"), Some("src/a.rs".into()));
        assert_eq!(within("./src/a.rs", "/w/p"), Some("src/a.rs".into()));
        assert_eq!(within("/w/p", "/w/p"), Some(String::new()));
        assert_eq!([within("/w/pq/a", "/w/p"), within("~/a", "/w/p"), within("../a", "/w/p")], [None, None, None]);
    }

    #[test]
    fn what_is_code_has_no_chips() {
        let said = said("Read @src/a.ts and `@src/b.ts`\n\n```\n@src/c.ts\n```\n\n[@d/e](https://x.dev) [pasted text #1]");
        assert_eq!(said.source.matches(SCHEME).count(), 1);
        assert!(said.source.starts_with("Read [c](chip:%40src%2Fa.ts) and `@src/b.ts`"));
        assert!(said.source.ends_with("[pasted text #1]"));
    }

    #[test]
    fn a_host_is_what_names_the_site() {
        assert_eq!(host("https://www.example.com/a?b"), "example.com");
        assert_eq!(host("http://me@localhost:4001#x"), "localhost:4001");
    }
}
