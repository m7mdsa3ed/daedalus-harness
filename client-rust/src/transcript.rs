//! Drawing a conversation: which rows there are, and what each looks like.

use crate::theme::px;
use crate::{
    asks::{self, Place},
    fold::{Item, Kind, Role, Thread},
    i,
    live::{LiveThread, Phase},
    prefs,
    float::{Contextual as _, Item as MenuItem, Menu},
    groups::{self, Group, Rules},
    steps::{self, Joined, Joint, Step},
    theme::{Colors, MONO, colors, mix},
    thread::ThreadView,
    tools::{self, Edit},
    ui::{self, Glyph, Look, button, chip, col, icon, key, row, time},
};
use gpui_kit::{
    base::text::{CodeBlock, TextViewDefaults},
    component::text::{TextView, TextViewStyle},
    prelude::FluentBuilder as _,
    *,
};
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq)]
pub enum Row {
    /// There is more of the thread than is held, and it goes on over this.
    Earlier,
    Item(usize),
    /// Steps folded into one.
    Group(Group),
    /// The steps of one workflow run, wherever they started.
    Flow(Vec<usize>),
    /// What a finished turn cost.
    Footer(String),
    /// What a finished turn's answer offers next.
    Offers(usize),
    /// What the thread is doing now, then what it is asking, then the room under the composer.
    Status,
    Asks,
    Tail,
}

/// A row and the state it was drawn from. Two that match need no measuring again.
#[derive(Clone, Debug, PartialEq)]
pub struct RowKey {
    pub row: Row,
    pub id: String,
    pub rev: u64,
    /// It is the end of a turn that is still being written.
    pub live: bool,
}

/// Whose row this is drawn under. A script's calls are named after it: `<script>:<n>`.
fn owner<'a>(item: &'a Item, scripts: &std::collections::HashSet<&str>) -> Option<&'a str> {
    if let Some(parent) = &item.parent_id {
        return Some(parent);
    }
    let (script, n) = item.id.rsplit_once(':')?;
    (item.tool().is_some() && n.bytes().all(|b| b.is_ascii_digit()) && scripts.contains(script)).then_some(script)
}

/// The calls that script made.
pub fn calls_of<'a>(items: &'a [Item], script: &'a str) -> impl Iterator<Item = &'a Item> {
    let one = std::collections::HashSet::from([script]);
    items.iter().filter(move |i| owner(i, &one) == Some(script))
}

fn scripts(thread: &Thread) -> std::collections::HashSet<&str> {
    thread.items.iter().filter(|i| i.tool().is_some_and(tools::is_script)).map(|i| i.id.as_str()).collect()
}

/// Which items are drawn under which.
pub fn kids(thread: &Thread, items: &[Item]) -> HashMap<String, Vec<usize>> {
    let scripts = scripts(thread);
    let mut out: HashMap<String, Vec<usize>> = HashMap::new();
    for (n, item) in items.iter().enumerate() {
        if let Some(owner) = owner(item, &scripts) {
            out.entry(owner.into()).or_default().push(n);
        }
    }
    out
}

/// Whether a changed setting gets a line of its own. The reader's choice, not the thread's.
pub static NOTICES: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// The rows of the items that are let in, which are the thread's first.
pub fn rows(thread: &Thread, items: &[Item], rules: &Rules) -> Vec<RowKey> {
    let mut out: Vec<Row> = Vec::new();
    let mut turn: Option<String> = None;
    let mut children: HashMap<&str, u64> = HashMap::new();
    let mut flows: HashMap<&str, usize> = HashMap::new();
    let mut calls: HashMap<&str, Vec<usize>> = HashMap::new();
    let scripts = scripts(thread);
    let native = crate::workflow::placed(items);
    for (n, item) in items.iter().enumerate() {
        if let Some(parent) = owner(item, &scripts) {
            *children.entry(parent).or_default() += item.rev as u64 + 1;
            if scripts.contains(parent) && item.parent_id.is_none() {
                calls.entry(parent).or_default().push(n);
            }
        }
    }
    // The last answer of the turn that offers something, which is what stands at the turn's end.
    let mut offering: Option<usize> = None;
    let footer = |out: &mut Vec<Row>, turn: &Option<String>, offering: Option<usize>| {
        let offers = offering.filter(|_| turn.is_none() || thread.open_turn != *turn).map(Row::Offers);
        let Some(turn) = turn else { return out.extend(offers) };
        let facts = thread.turn_facts.get(turn).filter(|f| f.usage.is_some() || f.duration_ms.is_some());
        if facts.is_some() && thread.open_turn.as_ref() != Some(turn) {
            out.push(Row::Footer(turn.clone()));
        }
        out.extend(offers);
    };
    for (n, item) in items.iter().enumerate() {
        if owner(item, &scripts).is_some() {
            continue;
        }
        match &item.kind {
            Kind::Text { role: Role::Notice, config: true, .. } if !NOTICES.load(std::sync::atomic::Ordering::Relaxed) => continue,
            Kind::Text { role: Role::Agent | Role::Thought, text, .. } if text.trim().is_empty() => continue,
            Kind::Text { role: Role::User, turn_id, .. } => {
                // One steered in is the same turn going on, and what was offered before it is answered.
                let offered = offering.take();
                if turn_id.is_none() || turn != *turn_id {
                    footer(&mut out, &turn, offered);
                }
                turn = turn_id.clone();
            }
            Kind::Text { role: Role::Agent, text, .. } if crate::suggest::offers(text) => offering = Some(n),
            _ => {}
        }
        // A run that a runtime does by itself stands where the call that started it did.
        if let Some(run) = native.get(&n) {
            out.extend((!run.is_empty()).then(|| Row::Flow(run.clone())));
            continue;
        }
        // A run's steps start as each becomes ready, so they are gathered where the first one stood.
        if let Some(run) = crate::workflow::run_id(item).filter(|_| matches!(item.kind, Kind::Subagent(_))) {
            match flows.get(run) {
                Some(at) => if let Row::Flow(steps) = &mut out[*at] { steps.push(n) },
                None => {
                    flows.insert(run, out.len());
                    out.push(Row::Flow(vec![n]));
                }
            }
            continue;
        }
        out.push(if scripts.contains(item.id.as_str()) { groups::script(n, calls.remove(item.id.as_str()).unwrap_or_default(), items, rules) } else { Row::Item(n) });
    }
    if !thread.turn_active {
        footer(&mut out, &turn, offering);
    }
    let rev = |n: usize| items[n].rev as u64 + children.get(items[n].id.as_str()).copied().unwrap_or(0) + 1;
    let mut out: Vec<RowKey> = groups::fold(out, items, rules)
        .into_iter()
        .map(|row| {
            let (id, rev) = match &row {
                Row::Item(n) => (items[*n].id.clone(), rev(*n)),
                Row::Group(g) => (g.id.clone(), g.all().into_iter().map(rev).sum()),
                Row::Flow(steps) => (format!("flow-{}", crate::workflow::run_id(&items[steps[0]]).unwrap_or(&items[steps[0]].id)), steps.iter().map(|n| rev(*n)).sum()),
                Row::Footer(turn) => (format!("footer-{turn}"), 0),
                Row::Offers(n) => (format!("offers-{}", items[*n].id), rev(*n)),
                _ => (String::new(), 0),
            };
            RowKey { row, id, rev, live: false }
        })
        .collect();
    if thread.turn_active {
        // Reasoning at the end belongs to the group above it, which is still being written too.
        let quiet = |row: &Row| matches!(row, Row::Item(n) if matches!(&items[*n].kind, Kind::Text { role: Role::Thought, .. }));
        for key in out.iter_mut().rev() {
            key.live = true;
            if !quiet(&key.row) {
                break;
            }
        }
    }
    out
}

pub fn kind_glyph(kind: &str) -> Glyph {
    match kind {
        "read" => i!("file-text"),
        "edit" => i!("pencil-line"),
        "delete" => i!("trash"),
        "move" => i!("arrow-left-right"),
        "search" => i!("search"),
        "execute" => i!("square-terminal"),
        "think" => i!("brain"),
        "fetch" => i!("globe"),
        "switch_mode" => i!("toggle-left"),
        _ => i!("wrench"),
    }
}

/// A line or two of what is most often in a conversation. The first code of a language is slow, because
/// each pattern of it is made when it is first asked for.
pub const COMMON_CODE: &[(&str, &str)] = &[
    ("bash", "cd /tmp && FOO=bar ls -la \"$HOME\" | grep -E 'a|b' > out.txt 2>&1 # list\n"),
    ("bash", "for f in *.rs; do if [ -f \"$f\" ]; then echo ${f%.rs}; fi; done\n"),
    ("rust", "pub fn sum(items: &[u32]) -> Option<u32> { let mut n = 0; // add\n"),
    ("rust", "    for i in items.iter() { n += i * 2; } Some(n) }\n#[derive(Debug)]\nstruct A<'a> { b: &'a str }\n"),
    ("ts", "import { a } from \"b\"\nexport const f = async (x: string): Promise<number> => {\n"),
    ("ts", "  if (x === `a${1}`) return await g({ y: 2, z: [true, null] }) // why\n}\n"),
    ("json", "{ \"a\": [1, true, null], \"b\": \"c\" }\n"),
    ("diff", "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-old\n+new\n"),
    ("python", "def f(a, b=1):\n    return [x for x in a if x != \"b\"]  # why\n"),
];

/// Whether a message is so long that only the start of it is shown.
pub fn runs_on(words: &str) -> bool {
    words.lines().count() > 14 || words.len() > 1600
}

pub fn warm_code(lang: &'static str, line: &'static str, cx: &App) {
    if let Some(highlight) = cx.try_global::<TextViewDefaults>().and_then(|d| d.code_block_highlighter()) {
        highlight(&CodeBlock::from_code(line, Some(lang)));
    }
}

/// Prose, with the size and rhythm of the web client's.
pub fn prose(id: impl Into<ElementId>, text: impl Into<SharedString>, live: bool, cx: &App) -> TextView {
    dressed(TextView::markdown(id, text), live, cx)
}

/// What somebody wrote, with its chips.
pub fn written(id: impl Into<ElementId>, text: &str, thread: &str, cx: &App) -> TextView {
    let said = crate::chips::said(text);
    prose(id, said.source.clone(), false, cx).markdown_extensions(crate::chips::all(crate::chips::Scope { thread: thread.into(), sent: said.sent.clone(), untold: false }))
}

/// Prose in a small panel, where a heading is hardly larger than the words under it.
pub fn brief(id: impl Into<ElementId>, text: impl Into<SharedString>, cx: &App) -> TextView {
    clothed(TextView::markdown(id, text), false, [15., 14., 13., 13.], cx).text_size(px(13.)).line_height(px(19.))
}

/// Prose in the transcript's clothes.
pub fn dressed(view: TextView, live: bool, cx: &App) -> TextView {
    clothed(view, live, [21., 18., 16., 15.], cx)
}

/// `heads` is how large a heading of each level is, the last one for all below it.
fn clothed(view: TextView, live: bool, heads: [f32; 4], cx: &App) -> TextView {
    let c = colors(cx);
    let mut code = StyleRefinement::default().rounded(px(12.)).bg(c.well).p(px(14.)).text_size(px(12.5)).font_family(MONO);
    // Long lines run on and the block scrolls to them, but only when it is pushed sideways.
    code.overflow.x = Some(Overflow::Scroll);
    code.restrict_scroll_to_axis = Some(true);
    code.display = Some(Display::Flex);
    code.text.white_space = Some(if ui::wraps() { WhiteSpace::Normal } else { WhiteSpace::Nowrap });
    let mut table = StyleRefinement::default();
    table.overflow.x = Some(Overflow::Scroll);
    let mut inline = HighlightStyle::color(c.prose_code);
    inline.background_color = Some(c.prose_code.opacity(0.1));
    let style = TextViewStyle::default()
        .paragraph_gap(rems(0.85))
        .heading_font_size(move |level, _| px(heads[(level as usize).clamp(1, 4) - 1]))
        .code_block(code)
        .table(table)
        .inline_code(inline);
    view.style(style)
        .selectable(true)
        .stream_fade(live)
        .markdown_extensions(crate::chips::links(live))
        .text_size(px(15.))
        .line_height(px(24.4))
        .code_block_actions(|block, _, _| {
            let code = block.code();
            key("copy-code", i!("copy"), "Copy").dim(ui::Dim::Xs).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(code.to_string())))
        })
}

/// A file that was sent, as the composer showed it. A click looks at a picture closely.
fn sent_file(file: &crate::wire::AttachmentRef, c: &Colors, cx: &mut App) -> AnyElement {
    let name = SharedString::from(file.name.clone());
    let picture = file.mime_type.starts_with("image/");
    let image = picture.then(|| ui::kept_image(&file.id, ui::INLINE, cx)).flatten().flatten();
    let thumb = picture.then(|| ui::attached(&file.id, 28., cx));
    let chip = ui::file_chip(SharedString::from(format!("sent-{}", file.id)), name.clone(), thumb, c).tooltip(ui::tip_of(format!("{name}\n{}", ui::bytes(file.size))));
    let Some(image) = image else { return chip.into_any_element() };
    let (id, ring) = (file.id.clone(), ui::ring(c));
    steps::reach(chip.cursor_pointer(), c)
        .focus_visible(move |s| s.shadow(ring))
        .on_click(move |_, window, cx| crate::zoom::open(name.clone(), image.clone(), Some(id.clone()), window, cx))
        .into_any_element()
}

/// The column every row shares.
pub fn column(child: impl IntoElement) -> Div {
    div().w_full().flex().justify_center().child(div().w_full().max_w(crate::theme::chat_width()).px(px(16.)).child(child))
}

pub use crate::panes::code_pane;

pub fn diff(id: impl Into<SharedString>, edits: &[Edit], c: &Colors) -> AnyElement {
    crate::panes::diff(id, edits, false, false, c)
}

impl ThreadView {
    fn user(&self, item: &Item, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let Kind::Text { text, sending, attachments, turn_id, .. } = &item.kind else { return Empty.into_any_element() };
        // As it reads: a paste is one chip, however long, and what was added for the agent is not words.
        let said = crate::chips::said(text);
        let long = runs_on(&said.sent.text);
        let open = self.is_open(&item.id, false);
        let marks = self.marks(cx);
        let held = self.walk.held(&item.id, window, cx);
        let ground = mix(c.background, if c.dark { 84. } else { 90. }, c.tint);
        let face = {
            let (words, thread, key) = (text.clone(), self.id.clone(), SharedString::from(format!("{}-flying", item.id)));
            crate::motion::Face::new(18., ground, move |_, cx| div().px(px(14.)).py(px(10.)).child(written(key.clone(), &words, &thread, cx)).into_any_element())
        };
        let (id, toggle) = (item.id.clone(), item.id.clone());
        // What was typed, without what was added to it for the agent.
        let copy = crate::chips::sent::expand(&said.sent.text, &said.sent.parked).trim().to_string();
        let rewind = turn_id.clone().filter(|_| self.live.read(cx).data.can_rewind && !self.live.read(cx).data.turn_active);
        let edited = text.clone();
        let menu = {
            let (this, text, turn, thread, asides) = (cx.entity().downgrade(), copy.clone(), rewind.clone(), self.id.clone(), marks.0.clone());
            let branch = turn_id.clone().filter(|_| !self.live.read(cx).data.turn_active);
            move |menu: Menu, _: &mut Window, _: &mut App| {
                let menu = menu.item(crate::float::copies("Copy text", text.clone()));
                let menu = match turn.clone() {
                    Some(turn) => {
                        let (this, text) = (this.clone(), text.clone());
                        menu.item(MenuItem::new("Rewind to here").glyph(i!("undo-2")).on_click(move |_, window, cx| {
                            let _ = this.update(cx, |this, cx| this.rewind(turn.clone(), text.clone(), window, cx));
                        }))
                    }
                    None => menu,
                };
                let menu = match branch.clone() {
                    Some(turn) => {
                        let thread = thread.clone();
                        menu.item(MenuItem::new("Fork from here").glyph(i!("git-branch")).on_click(move |_, window, cx| crate::sidebar::fork(&thread, Some(turn.clone()), window, cx)))
                    }
                    None => menu,
                };
                crate::asides::lines(menu, &this, &text, &asides)
            }
        };
        self.walk.seated(col(), &item.id, window, &c)
            .context(menu)
            .group("message")
            .w_full()
            .items_end()
            .gap(px(6.))
            .child(
                // Every thread numbers its messages from one, and a landing is known by its name in the whole app.
                crate::motion::landing(("said", &self.id, &item.id), text.clone(), face, col()
                    .max_w(relative(0.8))
                    .px(px(14.))
                    .py(px(10.))
                    .rounded(px(18.))
                    .rounded_br(px(6.))
                    .bg(ground)
                    .shadow(self.ringing(&item.id, window, cx))
                    .when(*sending, |d| d.opacity(0.6))
                    .children((!attachments.is_empty()).then(|| {
                        row().flex_wrap().gap(px(6.)).pb(px(6.)).children(attachments.iter().map(|a| sent_file(a, &c, cx)))
                    }))
                    .child(
                        div().when(long && !open, |d| d.max_h(px(288.)).overflow_hidden()).child(crate::asides::marked(format!("{id}-prose"), said.source.clone(), false, &marks, Some(crate::chips::Scope { thread: self.id.clone(), sent: said.sent.clone(), untold: false }), cx)),
                    )
                    .when(long, |d| {
                        d.child(
                            row().id(SharedString::from(format!("{id}-more"))).mt(px(4.)).gap(px(2.)).cursor_pointer().text_size(px(12.)).text_color(c.muted_fg).hover(|s| s.text_color(c.foreground))
                                .child(icon(if open { i!("chevron-up") } else { i!("chevron-down") }, 12., c.muted_fg))
                                .child(if open { "Show less" } else { "Show more" })
                                .map(|d| steps::reach(d, &c))
                                .on_click(cx.listener(move |this, _, _, cx| this.toggle(&toggle, !open, cx))),
                        )
                    })),
            )
            .child(
                row()
                    .h(px(20.))
                    .gap(px(4.))
                    .text_size(px(12.))
                    .text_color(c.muted_fg)
                    .child(
                        row()
                            // The menu says the same, so the Tab key comes to them only while the cursor brings them out.
                            .opacity(if held { 1. } else { ui::resting() })
                            .group_hover("message", |s| s.opacity(1.))
                            .child(key(SharedString::from(format!("{id}-copy")), i!("copy"), "Copy").dim(ui::Dim::Xs).when(!held, |k| k.skip()).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))))
                            .when_some(rewind, |d, turn| {
                                d.child(key(SharedString::from(format!("{id}-rewind")), i!("undo-2"), "Rewind to before this message").dim(ui::Dim::Xs).when(!held, |k| k.skip()).on_click(cx.listener(move |this, _, window, cx| this.rewind(turn.clone(), edited.clone(), window, cx))))
                            }),
                    )
                    .when(*sending, |d| d.child("Sending..."))
                    .when_some(item.at.filter(|_| !*sending && prefs::get(cx).show_timestamps), |d, at| d.child(time::clock(at))),
            )
            .into_any_element()
    }

    fn agent(&self, item: &Item, text: &str, last: bool, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let id = &item.id;
        let live = last && self.live.read(cx).data.turn_active;
        let copy = text.to_string();
        // A view asks in the reader's words, so they land in this thread's composer, unsent.
        let composer = self.composer.downgrade();
        let say: crate::openui::Say = std::rc::Rc::new(move |text, window, cx| {
            let _ = composer.update(cx, |composer, cx| composer.set_text(&text, window, cx));
        });
        let marks = self.marks(cx);
        let (this, menu, asides) = (cx.entity().downgrade(), text.to_string(), marks.0.clone());
        let held = self.walk.held(id, window, cx);
        self.walk.seated(col(), id, window, &c)
            .context(move |m, _, _| crate::asides::lines(m.item(crate::float::copies("Copy text", menu.clone())), &this, &menu, &asides))
            .group("message")
            .w_full()
            .gap(px(6.))
            .child(crate::openui::answer(id, text, live, Some(say), &marks, window, cx))
            .when(!live, |d| {
                d.child(
                    row()
                        .h(px(20.))
                        .gap(px(6.))
                        .text_size(px(12.))
                        .text_color(c.muted_fg)
                        .when_some(item.at.filter(|_| prefs::get(cx).show_timestamps), |d, at| d.child(time::clock(at)))
                        .child(div().opacity(if held { 1. } else { ui::resting() }).group_hover("message", |s| s.opacity(1.)).child(
                            key(SharedString::from(format!("{id}-copy")), i!("copy"), "Copy").dim(ui::Dim::Xs).when(!held, |k| k.skip()).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))),
                        )),
                )
            })
            .into_any_element()
    }

    pub fn children_of(&self, id: &str, cx: &App) -> Vec<Item> {
        let items = &self.live.read(cx).data.items;
        self.kids.get(id).into_iter().flatten().filter_map(|n| items.get(*n).cloned()).collect()
    }

    pub fn item(&mut self, item: &Item, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let id = item.id.clone();
        let last = self.live.read(cx).data.items.last().is_some_and(|l| l.id == id);
        match &item.kind {
            // The harness starts a turn of its own to say it, so it can come as either.
            Kind::Text { role: Role::User | Role::Notice, text, .. } if tools::notice(text).is_some() => self.reported(item, tools::notice(text).unwrap_or_default(), window, cx),
            Kind::Text { role: Role::User, .. } => self.user(item, window, cx),
            Kind::Text { role: Role::Agent, text, .. } => self.agent(item, text, last, window, cx),
            Kind::Text { role: Role::Thought, text, .. } => {
                let live = last && self.live.read(cx).data.turn_active;
                self.thought(item, text, live, window, cx)
            }
            Kind::Text { role: Role::Notice, text, config: true, change, .. } => self.changed(item, text, change, cx),
            Kind::Text { role: Role::Notice, text, .. } => {
                let rule = || div().flex_1().h(px(1.)).bg(c.border);
                row()
                    .w_full()
                    .gap(px(8.))
                    .text_size(px(12.))
                    .text_color(c.muted_fg)
                    .child(rule())
                    .child(div().max_w(relative(0.85)).child(text.clone()))
                    .children(item.at.filter(|_| prefs::get(cx).show_timestamps).map(time::clock))
                    .child(rule())
                    .into_any_element()
            }
            Kind::Tool(_) => self.tool_step(item, window, cx),
            Kind::Subagent(s) => {
                let running = s.state == "running";
                let spent = s.duration_ms.or_else(|| s.running_since.filter(|_| running).map(|at| crate::platform::now_ms() - at));
                let ended = (!running && s.state != "completed").then(|| div().text_color(c.destructive).child(s.state.clone()));
                let asked = s.ask.as_ref().map(|a| ["agent", "profile"].iter().filter_map(|k| a[*k].as_str()).filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" \u{b7} ")).filter(|t| !t.is_empty());
                let newest = self.children_of(&id, cx).pop().filter(|_| running);
                let place = s.cwd.as_deref().map(|at| format!("in {}", tools::short_path(at, 32)));
                let who = [s.model.clone(), place].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ");
                let default = prefs::get(cx).show_tool_details;
                let mut step = Step::new(id.clone(), if s.workflow.is_some() { i!("workflow") } else { i!("bot") }, c.muted_fg, s.title())
                    .state(running, false, s.state == "failed")
                    .server(s.workflow.as_ref().and_then(|w| w["name"].as_str().map(str::to_string)).or(asked))
                    .caption(if ui::narrow() { Some(tools::first_line(&s.task)) } else { Some(who) })
                    .figure(spent.map(crate::steps::spent))
                    .figure(s.usage.as_ref().map(|u| format!("{} tok", ui::tokens(u.total_tokens))))
                    .figure(ended)
                    .open(default)
                    .detail(true, |this, window, cx| this.work_of(item, window, cx));
                (step.bare, step.rows) = (true, true);
                if !ui::narrow() {
                    step.now = Some(tools::first_line(&s.task)).filter(|t| !t.trim().is_empty());
                }
                // Folded and at work, it shows the step it is on.
                if let Some(newest) = newest.filter(|_| !self.is_open(&item.id, default)) {
                    let (among, was) = (std::mem::take(&mut self.among), std::mem::replace(&mut self.inside, true));
                    let (joined, one) = (among.joined, steps::is_one(&newest));
                    let under = self.placed(&newest, Default::default(), steps::reads_rtl(&newest), window, cx);
                    let at = steps::Nested { step: one, reached: one || joined.below, passed: joined.below, seen: 1. };
                    let under = steps::design(cx).nested(under, at, self.from_right.contains(&item.id), &c);
                    self.inside = was;
                    self.among = among;
                    step.peek = Some(div().w_full().pb(px(steps::PEEKED)).child(under).into_any_element());
                }
                self.step(step, window, cx)
            }
            Kind::Plan { entries, markdown, .. } => {
                let done = entries.iter().filter(|e| e["status"] == "completed").count();
                let total = entries.len();
                let (entries, markdown, key) = (entries.clone(), markdown.clone(), format!("{id}-md"));
                let step = Step::new(id, i!("list-todo"), c.primary, "Plan")
                    .bare_line()
                    .rtl(steps::reads_rtl(item))
                    .caption(entries.iter().find(|e| e["status"] == "in_progress").and_then(|e| e["content"].as_str().map(str::to_string)))
                    .figure((total > 0).then(|| format!("{done} of {total}")))
                    .open(true)
                    .detail(true, move |_, _, cx| match markdown {
                        Some(text) => prose(SharedString::from(key), text, false, cx).into_any_element(),
                        None => crate::todos::given(&entries, &c).into_any_element(),
                    });
                self.step(step, window, cx)
            }
            Kind::Error { title, reason, detail, retry_text, severity, stopped, .. } => {
                let (tone, glyph) = match *severity {
                    "error" => (c.destructive, i!("circle-x")),
                    "warning" => (c.warning, i!("triangle-alert")),
                    _ => (c.kind_search, i!("info")),
                };
                let body = [reason, detail].into_iter().flatten().cloned().collect::<Vec<_>>().join("\n");
                let (retry, dismiss) = (retry_text.clone(), id.clone());
                let resume = *stopped;
                let menu = {
                    let (this, text, key, whole) = (cx.entity().downgrade(), retry.clone(), id.clone(), format!("{title}\n{body}"));
                    move |menu: Menu, _: &mut Window, _: &mut App| {
                        let menu = match text.clone() {
                            Some(text) => {
                                let this = this.clone();
                                menu.item(MenuItem::new(if resume { "Continue" } else { "Retry" }).glyph(i!("rotate-cw")).on_click(move |_, window, cx| {
                                    let _ = this.update(cx, |this, cx| this.retry(if resume { "Continue".into() } else { text.clone() }, window, cx));
                                }))
                            }
                            None => menu,
                        };
                        let (this, key) = (this.clone(), key.clone());
                        menu.item(crate::float::copies("Copy", whole.trim().to_string())).item(MenuItem::new("Dismiss").glyph(i!("x")).on_click(move |_, _, cx| {
                            let _ = this.update(cx, |this, cx| this.live.update(cx, |live, cx| {
                                live.data.dismiss(&key);
                                cx.notify();
                            }));
                        }))
                    }
                };
                self.walk.seated(ui::notice(glyph, tone, title.clone(), body, &c), &item.id, window, &c)
                    .context(menu)
                    .child(
                        row()
                            .gap(px(4.))
                            .when_some(retry, |d, text| d.child(button(SharedString::from(format!("{id}-retry")), if resume { "Continue" } else { "Retry" }).look(Look::Outline).on_click(cx.listener(move |this, _, window, cx| {
                                this.retry(if resume { "Continue".into() } else { text.clone() }, window, cx)
                            }))))
                            .child(key(SharedString::from(format!("{id}-dismiss")), i!("x"), "Dismiss").on_click(cx.listener(move |this, _, _, cx| {
                                let id = dismiss.clone();
                                this.live.update(cx, |live, cx| { live.data.dismiss(&id); cx.notify(); });
                            }))),
                    )
                    .into_any_element()
            }
            Kind::Compaction { status, summary, error } => {
                let text = summary.iter().filter_map(|b| b["text"].as_str()).collect::<String>();
                let running = status == "in_progress";
                let error = error.clone();
                let key = format!("{id}-md");
                let title = match status.as_str() { "in_progress" => "Compacting the conversation", "failed" => "Compaction failed", _ => "Compacted the conversation" };
                let step = Step::new(id, i!("archive"), c.kind_other, title)
                    .bare_line()
                    .state(running, false, status == "failed")
                    .caption(error)
                    .detail(!text.is_empty(), move |_, _, cx| prose(SharedString::from(key), text, false, cx).into_any_element());
                self.step(step, window, cx)
            }
            Kind::Autonomy { title, answer, timed_out, .. } => {
                let allowed = answer == "allow";
                let words = format!("{} {} automatically{}", if allowed { "Allowed" } else { "Refused" }, title.clone().unwrap_or_else(|| "a request".into()), if *timed_out { " after nobody answered" } else { "" });
                let mut step = Step::new(id, if allowed { i!("shield-check") } else { i!("shield-x") }, c.muted_fg, words).bare_line();
                step.muted = true;
                self.step(step, window, cx)
            }
            Kind::AsyncTask { name, description, state, summary, progress, .. } => {
                let agents: Vec<serde_json::Value> = progress.iter().filter(|e| e["type"] == "workflow_agent").cloned().collect();
                let done = agents.iter().filter(|a| a["state"] == "done").count();
                let running = state == "running";
                let figure = (!agents.is_empty()).then(|| format!("{done} of {}", agents.len()));
                let step = Step::new(id, i!("workflow"), c.muted_fg, name.clone())
                    .state(running, false, state == "failed")
                    .server(Some("Workflow".into()))
                    .caption(summary.clone().or(Some(description.clone())))
                    .figure(figure)
                    .open(running)
                    .detail(true, move |_, _, _| {
                        let rtl = gpui_kit::reads_rtl(&agents.iter().filter_map(|a| a["label"].as_str()).collect::<Vec<_>>().join(" "));
                        col().gap(px(6.)).children(agents.iter().map(|a| {
                            let state = a["state"].as_str().unwrap_or("running").to_string();
                            let tone = match state.as_str() { "done" => c.success, "error" => c.destructive, _ => c.muted_fg };
                            row().when(rtl, |d| d.flex_row_reverse()).gap(px(8.)).child(icon(i!("circle-dot"), 12., tone)).child(div().flex_1().when(rtl, |d| d.text_right()).truncate().child(a["label"].as_str().unwrap_or("Agent").to_string())).child(div().text_size(px(12.)).text_color(tone).child(state))
                        })).into_any_element()
                    });
                self.step(step, window, cx)
            }
            Kind::Shell { command, running, output, exit_code, timed_out } => {
                let failed = !running && exit_code.is_some_and(|code| code != 0);
                let (output, line, running, code) = (tools::strip_ansi(output), command.clone(), *running, *exit_code);
                let pane = id.clone();
                let typed = Some(command.trim().to_string()).filter(|_| prefs::get(cx).show_tool_command);
                let mut step = Step::new(id, i!("square-terminal"), c.kind_execute, tools::command_title(command))
                    .caption(typed)
                    .state(running, false, failed)
                    .server(Some("You ran".into()))
                    .figure(timed_out.then_some("timed out"))
                    .figure(failed.then(|| div().text_color(c.destructive).child("failed")))
                    .figure(item.at.filter(|_| prefs::get(cx).show_timestamps).map(time::short_clock))
                    .detail(true, move |_, window, cx| crate::panes::shell(&pane, &line, output, failed, running, code, window, cx));
                step.bare = true;
                self.step(step, window, cx)
            }
        }
    }

    /// What a worker was asked and what it did, under the line that names it.
    pub fn work_of(&mut self, item: &Item, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Kind::Subagent(s) = &item.kind else { return Empty.into_any_element() };
        let c = colors(cx);
        let kids = self.children_of(&item.id, cx);
        let steps = self.listed(&kids, window, cx);
        let (session, can_cancel) = (s.session_id.clone(), s.can_cancel && s.state == "running");
        let known = crate::store::store(cx).read(cx).session(&session).is_some();
        let (open, thread, prompt) = (session.clone(), self.id.clone(), s.prompt.clone());
        // Its steps are rows of its own card, and what is said about it stands with their titles.
        let said = || div().w_full().pl(px(steps::TITLE)).pr(px(steps::PAD));
        col()
            .py(px(4.))
            .gap(px(8.))
            .when_some(prompt, |d, p| d.child(said().pt(px(4.)).child(crate::panes::part("Brief", c.muted_fg, prose(SharedString::from(format!("{}-prompt", item.id)), p, false, cx).text_size(px(13.)).line_height(px(20.))))))
            .when(!steps.is_empty(), |d| d.child(col().children(steps)))
            .when(known || can_cancel, |d| {
                d.child(said().pb(px(4.)).child(
                    row()
                        .gap(px(8.))
                        .when(known, |d| d.child(button("open-child", "Open thread").look(Look::Outline).on_click(move |e, window, cx| crate::dock::go(crate::route::Route::Thread(open.clone()), e, window, cx))))
                        .when(can_cancel, |d| d.child(button("stop-child", "Stop").look(Look::Danger).on_click(move |_, _, cx| {
                            let path = format!("/api/sessions/{thread}/subagents/{session}/cancel");
                            crate::store::store(cx).update(cx, |s, cx| s.write("POST", &path, Some(serde_json::json!({})), &[], "Couldn't stop the subagent", cx));
                        }))),
                ))
            })
            .into_any_element()
    }

    /// Whether two rows are both steps, read from the same side. While a turn runs the line that says what
    /// it is doing counts as one: it comes right after the newest.
    fn meets(&self, a: usize, b: usize, cx: &App) -> bool {
        let live = self.live.read(cx);
        let as_steps = prefs::get(cx).thought_step;
        let hangs = |n: usize| {
            self.rows.get(n).is_some_and(|key| match &key.row {
                Row::Status => says_what(live),
                // A thought that is a block is read as an answer is.
                Row::Item(n) if !as_steps && live.data.items.get(*n).is_some_and(|i| matches!(&i.kind, Kind::Text { role: Role::Thought, .. })) => false,
                row => is_step(row, &live.data.items),
            })
        };
        let right = |n: usize| self.rows.get(n).is_some_and(|key| self.from_right.contains(&key.id));
        hangs(a) && hangs(b) && right(a) == right(b)
    }

    /// Which of the rows round this one are steps as well.
    pub fn joined(&self, index: usize, cx: &App) -> Joined {
        Joined { above: index > 0 && self.meets(index - 1, index, cx), below: self.meets(index, index + 1, cx) }
    }

    /// What the reader meets who is faster than the page before this one. It is as tall whatever it says, so
    /// that nothing moves when it says something else.
    fn earlier(&self, gap: Pixels, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let Some(part) = self.live.read(cx).data.part.clone() else { return Empty.into_any_element() };
        let line = row().h(px(40.)).justify_center().gap(px(8.)).text_size(px(13.)).text_color(c.muted_fg);
        let line = if part.loading {
            line.justify_start().child(col().gap(px(10.)).child(ui::skeleton("earlier-one", 420., 12., &c)).child(ui::skeleton("earlier-two", 260., 12., &c)))
        } else {
            let label = if part.error.is_some() { "Try again" } else { "Load earlier messages" };
            let load = button("load-earlier", label).look(Look::Ghost).dim(ui::Dim::Xs).on_click(cx.listener(|this, _, _, cx| this.live.update(cx, |live, cx| live.load_earlier(None, cx))));
            line.children(part.error.map(|e| div().min_w_0().truncate().child(format!("Couldn't load earlier messages. {e}")))).child(load)
        };
        column(div().pt(gap).pb(px(14.)).child(line)).into_any_element()
    }

    /// Whether the row over the status line is a strip that says all of it: what the turn is on, and for how
    /// long. What is wrong, held or asked is never left to the strip.
    fn strip_says(&self, index: usize, cx: &App) -> bool {
        let live = self.live.read(cx);
        let d = &live.data;
        steps::design(cx).chapters()
            && says_what(live)
            && d.retry.is_none()
            && !(d.paused || d.paused_by_error)
            && d.permissions.is_empty()
            && d.elicitations.is_empty()
            && index.checked_sub(1).and_then(|n| self.rows.get(n)).is_some_and(|over| over.live && matches!(over.row, Row::Group(_)))
    }

    pub fn draw_row(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(key) = self.rows.get(index).cloned() else { return Empty.into_any_element() };
        #[cfg(test)]
        self.drawn.push(index);
        self.inside = false;
        self.side = None;
        // Steps that follow one another stand closer than what is said stands to them.
        let items = &self.live.read(cx).data.items;
        let steps_ = is_step(&key.row, items);
        let close = steps_ && self.rows.get(index + 1).is_some_and(|next| is_step(&next.row, items));
        let joined = self.joined(index, cx);
        self.among = steps::Among { joined, ..Default::default() };
        let at = |this: &Self, n: usize, cx: &App| this.shown_item(n, cx);
        // The first thing said starts clear of the key that opens the panels.
        let gap = if index == 0 { px(46.) + self.cover } else { Pixels::ZERO };
        // How much there is of a line that makes way for the strip over it.
        let mut seen = 1.;
        let content = match key.row.clone() {
            Row::Earlier => return self.earlier(gap, cx),
            Row::Item(n) => match at(self, n, cx) {
                Some(item) => self.item(&item, window, cx),
                None => Empty.into_any_element(),
            },
            Row::Group(g) => self.group(&g, key.live, window, cx),
            Row::Flow(ns) => self.run_row(&ns, &key.id, window, cx),
            Row::Footer(_) if !prefs::get(cx).show_costs => return div().h(px(8.)).into_any_element(),
            Row::Footer(turn) => {
                // The end of a chapter is told a figure at a time.
                let told = steps::design(cx).chapters().then(|| {
                    let from = if self.fresh.contains_key(&key.id) { 0. } else { 1. };
                    crate::motion::arrive(SharedString::from(format!("{}-told", key.id)), from, 1., crate::motion::Feel(0.9, 1.), window, cx).clamp(0., 1.)
                });
                footer(&turn, self.live.read(cx), told, &colors(cx)).into_any_element()
            }
            Row::Offers(n) => match at(self, n, cx).and_then(|item| self.suggestions(&item, window, cx)) {
                Some(offers) => offers,
                None => return Empty.into_any_element(),
            },
            Row::Status => {
                let told = self.strip_says(index, cx);
                seen = crate::motion::follow("status-seen", if told { 0. } else { 1. }, crate::motion::GLIDE, window, cx).clamp(0., 1.);
                if told && seen < 0.01 {
                    return Empty.into_any_element();
                }
                match self.status(window, cx) {
                    Some(status) if seen < 1. => crate::motion::opening((cx.entity_id(), "status"), seen, div().opacity(seen).child(status)).into_any_element(),
                    Some(status) => status,
                    None => return Empty.into_any_element(),
                }
            }
            Row::Asks => {
                let asks = self.asks.clone();
                if asks.is_empty() {
                    return Empty.into_any_element();
                }
                let (shared, own): (Vec<_>, Vec<_>) = asks.into_iter().partition(|card| card.read(cx).shares(cx));
                let many = shared.len() > 1;
                for (n, card) in shared.iter().enumerate() {
                    card.update(cx, |card, _| card.place = if many { Place::Shared(n) } else { Place::Alone });
                }
                let shared: Vec<AnyElement> = if many { vec![asks::together(shared, cx)] } else { shared.into_iter().map(|card| card.into_any_element()).collect() };
                col().gap(px(12.)).children(shared).children(own).into_any_element()
            }
            // The box floats over the end of the conversation, so the end stands clear of it.
            Row::Tail => return div().h(self.foot.get().max(gpui_kit::px(0.)) + px(36.)).into_any_element(),
        };
        self.among = Default::default();
        let look = steps::design(cx);
        let foot = if close { look.gap() } else { 14. };
        // The room under the last step is handed on to the one that comes after it.
        let foot = {
            let items = &self.live.read(cx).data.items;
            let new = |n: usize| self.rows.get(n).is_some_and(|r| self.arrivals.all_new(&r.row, items));
            match (steps_ && new(index), close && new(index + 1)) {
                (false, false) => foot,
                (own, _) => crate::motion::arrive(SharedString::from(format!("{}-foot", key.id)), if own { 0. } else { 14. }, foot, crate::steps::come(cx), window, cx).max(0.),
            }
        };
        // What has just been said comes in; what was here when the page opened is simply there. A step
        // brings itself in.
        let chapters = look.chapters();
        let spoken = matches!(&key.row, Row::Item(n) if matches!(self.live.read(cx).data.items.get(*n).map(|i| &i.kind), Some(Kind::Text { role: Role::Agent, .. })));
        let content = match self.fresh.get(&key.id).filter(|_| !steps_) {
            // An answer unfolds under the work, and what stands under it makes way.
            Some(at) if chapters && spoken && crate::platform::now_ms() - at < 900 => {
                let part = crate::motion::arrive(SharedString::from(format!("{}-unfolds", key.id)), 0., 1., crate::motion::Feel(0.5, 0.95), window, cx);
                ui::opened((cx.entity_id(), &key.id, "unfolds"), part, content)
            }
            Some(_) if chapters && matches!(key.row, Row::Footer(_)) => content,
            Some(at) if crate::platform::now_ms() - at < 700 => ui::enter(SharedString::from(format!("new-{}", key.id)), 420, div().relative().w_full().child(content)).into_any_element(),
            _ => content,
        };
        let joint = match &key.row {
            Row::Status => joined.above.then_some(Joint::Status),
            _ => joined.below.then_some(Joint::Foot(foot)),
        };
        let joint = joint.and_then(|at| look.joint(at, joined, self.from_right.contains(&key.id), &colors(cx)));
        // A run that is over is closed off from what the thread went on to say.
        let parted = crate::workflow::parted(&self.rows, index, &self.live.read(cx).data).then(|| div().w_full().h(px(1.)).mb(px(14.)).bg(colors(cx).border));
        // Markdown selects itself; this is for every other text of the row.
        let content = gpui_kit::base::SelectableArea::new(SharedString::from(format!("{}-text", key.id)), content);
        column(div().relative().pt(gap).pb(px(foot * seen)).children(joint).children(parted).child(content)).into_any_element()
    }
}

/// Whether the line under the last row says what a turn is doing, and not what is wrong with the thread.
fn says_what(live: &LiveThread) -> bool {
    live.data.turn_active && !matches!(live.phase, Phase::Failed { .. } | Phase::Reconnecting { .. } | Phase::Parked { .. })
}

/// Whether a row is a step, or several of them.
fn is_step(row: &Row, items: &[Item]) -> bool {
    match row {
        Row::Item(n) => items.get(*n).is_some_and(steps::is_one),
        Row::Group(_) | Row::Flow(_) => true,
        _ => false,
    }
}

/// `told` is how much of it has been told, for one that closes a chapter.
fn footer(turn: &str, live: &LiveThread, told: Option<f32>, c: &Colors) -> Div {
    let Some(facts) = live.data.turn_facts.get(turn) else { return div() };
    let mut parts: Vec<(Glyph, String)> = Vec::new();
    if let Some(ms) = facts.duration_ms {
        parts.push((i!("clock"), ui::elapsed(ms)));
    }
    if let Some(u) = &facts.usage {
        parts.push((i!("arrow-up"), ui::tokens(u.input_tokens)));
        parts.push((i!("arrow-down"), ui::tokens(u.output_tokens)));
        if let Some(read) = u.cached_read_tokens.filter(|n| *n > 0) {
            parts.push((i!("database"), format!("{} cached", ui::tokens(read))));
        }
        let writing = facts.duration_ms.unwrap_or(0) - facts.tool_duration_ms.unwrap_or(0);
        if writing > 500 && u.output_tokens > 0 {
            parts.push((i!("gauge"), format!("{:.0} tok/s", u.output_tokens as f64 * 1000. / writing as f64)));
        }
    }
    let changes = facts.changes.as_ref().and_then(|ch| ch["files"].as_array()).filter(|f| !f.is_empty()).map(|f| {
        let sum = |k: &str| f.iter().filter_map(|x| x[k].as_i64()).sum::<i64>();
        (f.len(), sum("added").max(sum("additions")), sum("removed").max(sum("deletions")))
    });
    let count = parts.len() + 1;
    let comes = move |n: usize, d: Div| match told {
        Some(told) if told < 1. => {
            let gone = steps::hidden(told, n, count);
            d.relative().opacity(1. - gone).left(px(-10. * gone))
        }
        _ => d,
    };
    row()
        .flex_wrap()
        .gap(px(12.))
        .text_size(px(12.))
        .text_color(c.muted_fg)
        // How long it took leads, in the voice of what was said.
        .children(parts.into_iter().enumerate().map(|(n, (g, t))| comes(n, row().gap(px(4.)).when(told.is_some() && n == 0, |d| d.font_weight(FontWeight::SEMIBOLD).text_color(c.foreground)).child(icon(g, 12., c.muted_fg)).child(t))))
        .when_some(changes, |d, (n, added, removed)| {
            let review = crate::route::Route::Turn(live.id.clone(), turn.to_string());
            d.child(row().id(SharedString::from(format!("review-{turn}"))).gap(px(4.)).rounded(px(6.)).cursor_pointer().hover(|s| s.text_color(c.foreground)).map(|d| steps::reach(d, c)).on_click(move |_, window, cx| crate::dock::beside(review.clone(), crate::dock::Side::Right, window, cx)).child(icon(i!("git-compare"), 12., c.muted_fg)).child(ui::plural(n, "file")).child(div().text_color(c.success).child(format!("+{added}"))).child(div().text_color(c.destructive).child(format!("-{removed}"))))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;
    use std::{cell::Cell, rc::Rc, time::Duration};

    fn thread(updates: &[serde_json::Value]) -> Thread {
        let mut t = Thread::default();
        for u in updates {
            t.event(&json!({"ev": "update", "seq": 0, "at": 1, "update": u}), 1, false);
        }
        t
    }
    fn call(id: &str, kind: &str, status: &str) -> serde_json::Value {
        json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": "x y", "kind": kind, "status": status})
    }

    #[test]
    fn a_scripts_calls_are_its_own() {
        let script = json!({"sessionUpdate": "tool_call", "toolCallId": "s", "name": "repl", "title": "repl", "status": "completed", "rawInput": {"code": "return 1"}});
        let t = thread(&[script, call("s:1", "read", "completed"), call("s:2", "edit", "completed"), call("x:1", "read", "completed")]);
        let shape: Vec<Row> = rows(&t, &t.items, &Rules::default()).into_iter().map(|k| k.row).collect();
        assert!(matches!(&shape[..], [Row::Group(g), Row::Item(3)] if g.head == Some(0) && g.all() == [0, 1, 2]));
    }

    #[test]
    fn a_turn_being_written_ends_in_the_group_its_thinking_follows() {
        let mut t = thread(&[call("a", "read", "completed"), call("b", "read", "completed"), json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "hm"}})]);
        t.turn_active = true;
        assert_eq!(rows(&t, &t.items, &Rules::default()).iter().map(|k| k.live).collect::<Vec<_>>(), [true, true]);
        t.turn_active = false;
        assert!(rows(&t, &t.items, &Rules::default()).iter().all(|k| !k.live));
    }

    #[test]
    fn what_an_answer_offers_stands_at_the_end_of_its_turn() {
        let say = |text: &str| json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}});
        let mut t = thread(&[say("Done.\n```suggest-prompts\nGo on\n```\n"), call("a", "read", "completed")]);
        let shape = |t: &Thread| rows(t, &t.items, &Rules::default()).into_iter().map(|k| k.row).collect::<Vec<_>>();
        assert_eq!(shape(&t).last(), Some(&Row::Offers(0)));
        t.turn_active = true;
        assert!(!shape(&t).contains(&Row::Offers(0)));
    }

    #[test]
    fn a_childs_rows_are_not_the_threads_and_move_their_parent() {
        let mut child = call("k", "read", "completed");
        child["_meta"] = json!({"claudeCode": {"parentToolUseId": "a"}});
        let mut t = thread(&[call("a", "other", "in_progress")]);
        let before = rows(&t, &t.items, &Rules::default());
        t.event(&json!({"ev": "update", "seq": 1, "at": 2, "update": child}), 2, false);
        let after = rows(&t, &t.items, &Rules::default());
        assert_eq!(after.len(), 1);
        assert_ne!(before, after);
    }

    /// A long text in a box that scrolls, as an open thought is.
    struct Boxed {
        state: Entity<gpui_kit::component::text::TextViewState>,
        at: ScrollHandle,
        wide: f32,
    }

    impl Render for Boxed {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div().id("box").w(gpui_kit::px(self.wide)).h(gpui_kit::px(120.)).overflow_y_scroll().track_scroll(&self.at).child(gpui_kit::base::TextSelectionLayer).child(TextView::new(&self.state).selectable(true))
        }
    }

    fn boxed<'a>(text: &str, cx: &'a mut gpui_kit::TestAppContext) -> (Entity<Boxed>, &'a mut gpui_kit::VisualTestContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
        });
        let (view, cx) = cx.add_window_view(|_, cx| Boxed { state: cx.new(|cx| gpui_kit::component::text::TextViewState::markdown(text, cx)), at: ScrollHandle::new(), wide: 300. });
        cx.run_until_parked();
        cx.simulate_mouse_move(point(gpui_kit::px(400.), gpui_kit::px(400.)), None, Modifiers::default());
        (view, cx)
    }

    /// Words that are fading in draw their text again for each step, and none while the page is on its way.
    #[gpui_kit::test]
    fn words_wait_with_their_fade_while_the_page_moves(cx: &mut gpui_kit::TestAppContext) {
        struct Written(Entity<gpui_kit::component::text::TextViewState>, Rc<Cell<usize>>);
        impl Render for Written {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                self.1.set(self.1.get() + 1);
                div().size_full().child(TextView::new(&self.0).stream_fade(true))
            }
        }
        cx.update(gpui_kit::init);
        let drawn = Rc::new(Cell::new(0));
        let count = drawn.clone();
        let (view, cx) = cx.add_window_view(|_, cx| {
            let state = cx.new(|cx| gpui_kit::component::text::TextViewState::markdown("It", cx));
            cx.observe(&state, |_, _, cx| cx.notify()).detach();
            Written(state, count)
        });
        cx.run_until_parked();
        view.update(cx, |view, cx| view.0.update(cx, |state, cx| state.push_str(" is done, and so is the rest of it.", cx)));
        cx.run_until_parked();
        let mut later = |cx: &mut gpui_kit::VisualTestContext| {
            drawn.set(0);
            cx.executor().advance_clock(Duration::from_millis(40));
            cx.run_until_parked();
            drawn.get() > 0
        };
        assert!(later(cx), "they fade in");
        cx.update(|_, cx| crate::thread::PageResize::set(Some(0.8), cx));
        assert_eq!([later(cx), later(cx)], [false, false]);
        cx.update(|_, cx| crate::thread::PageResize::set(None, cx));
        assert!(!later(cx), "each conversation is wrapped first");
        assert!((0..4).any(|_| later(cx)), "they go on");
    }

    fn again(view: &Entity<Boxed>, cx: &mut gpui_kit::VisualTestContext) {
        for _ in 0..4 {
            view.update(cx, |v, cx| {
                v.state.update(cx, |_, cx| cx.notify());
                cx.notify();
            });
            cx.run_until_parked();
        }
    }

    /// How many blocks are drawn, of how many, and how far the box scrolls.
    fn drawn(view: &Entity<Boxed>, cx: &mut gpui_kit::VisualTestContext) -> (usize, usize, f32) {
        again(view, cx);
        view.read_with(cx, |v, cx| {
            let (drawn, all) = v.state.read(cx).blocks_drawn();
            (drawn, all, f32::from(v.at.max_offset().y))
        })
    }

    /// Only what is in sight is drawn, and the text is as tall as when all of it is.
    fn only_in_sight(view: &Entity<Boxed>, cx: &mut gpui_kit::VisualTestContext) {
        // For the keyboard everything is drawn, since the Tab key goes to links out of sight.
        cx.simulate_keystrokes("f7");
        let whole = drawn(view, cx);
        assert_eq!(whole.0, whole.1);
        cx.simulate_mouse_move(point(gpui_kit::px(401.), gpui_kit::px(400.)), None, Modifiers::default());
        cx.simulate_mouse_move(point(gpui_kit::px(400.), gpui_kit::px(400.)), None, Modifiers::default());
        let some = drawn(view, cx);
        assert!(some.0 > 0 && some.0 < 20, "{some:?}");
        assert_eq!((some.1, some.2), (whole.1, whole.2));
    }

    fn long_text() -> String {
        (0..200).map(|n| if n % 10 == 0 { format!("## Part {n}") } else if n % 10 == 5 { format!("- one of {n}\n- two of {n}") } else { format!("Paragraph {n} has words enough to be cut into more than one line in a box this narrow.") }).collect::<Vec<_>>().join("\n\n")
    }

    #[gpui_kit::test]
    fn a_long_text_is_drawn_where_it_is_seen(cx: &mut gpui_kit::TestAppContext) {
        let (view, cx) = boxed(&long_text(), cx);
        only_in_sight(&view, cx);
        for down in [3_000., 9_000., 0.] {
            view.update(cx, |v, _| v.at.set_offset(point(Pixels::ZERO, gpui_kit::px(-down))));
            only_in_sight(&view, cx);
        }
        // Another width has other heights.
        view.update(cx, |v, _| v.wide = 220.);
        let narrow = drawn(&view, cx).2;
        only_in_sight(&view, cx);
        assert_eq!(drawn(&view, cx).2, narrow);
        // One that scrolls sideways would lose its place.
        let code = "```rust\nfn long() {}\n```\n\n".repeat(30);
        view.update(cx, |v, cx| v.state.update(cx, |s, cx| s.set_text(&code, cx)));
        cx.run_until_parked();
        let (some, all, _) = drawn(&view, cx);
        assert_eq!((some, all), (30, 30));
    }

    #[gpui_kit::test]
    fn a_long_text_that_is_still_written_keeps_its_height(cx: &mut gpui_kit::TestAppContext) {
        let (view, cx) = boxed(&long_text(), cx);
        only_in_sight(&view, cx);
        // Into the last paragraph, a new one, and a heading under it.
        for more in [" And more words that make the last one longer than it was.", "\n\nA new one", " that goes on.\n\n### And", " a heading"] {
            view.update(cx, |v, cx| v.state.update(cx, |s, cx| s.push_str(more, cx)));
            cx.run_until_parked();
            only_in_sight(&view, cx);
        }
    }

    #[gpui_kit::test]
    fn what_is_selected_past_the_box_is_copied_whole(cx: &mut gpui_kit::TestAppContext) {
        let (view, cx) = boxed(&long_text(), cx);
        only_in_sight(&view, cx);
        let at = |x: f32, y: f32| point(gpui_kit::px(x), gpui_kit::px(y));
        cx.simulate_mouse_down(at(4., 60.), MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_move(at(80., 90.), MouseButton::Left, Modifiers::default());
        view.update(cx, |v, _| v.at.set_offset(point(Pixels::ZERO, gpui_kit::px(-4_000.))));
        again(&view, cx);
        cx.simulate_mouse_move(at(90., 60.), MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_up(at(90., 60.), MouseButton::Left, Modifiers::default());
        let (some, all, _) = drawn(&view, cx);
        assert_eq!(some, all);
        let said = cx.update(gpui_kit::base::TextSelection::selected_text);
        for n in [2, 7, 23, 31] {
            assert!(said.contains(&format!("Paragraph {n} has words enough to be cut into more than one line in a box this narrow.")), "{n} is missing");
        }
        assert!(!said.contains("Paragraph 199"));
    }
}
