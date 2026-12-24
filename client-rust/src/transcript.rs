//! Drawing a conversation: which rows there are, and what each looks like.

use crate::theme::px;
use crate::{
    fold::{Item, Kind, Role, Thread},
    i,
    live::LiveThread,
    prefs,
    float::{Contextual as _, Item as MenuItem, Menu},
    groups::{self, Group, Rules},
    steps::{self, Step},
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
        // A run's steps start as each becomes ready, so they are gathered where the first one stood.
        if let Kind::Subagent(s) = &item.kind {
            if let Some(run) = s.run_id.as_deref().filter(|_| s.workflow.is_some()) {
                match flows.get(run) {
                    Some(at) => if let Row::Flow(steps) = &mut out[*at] { steps.push(n) },
                    None => {
                        flows.insert(run, out.len());
                        out.push(Row::Flow(vec![n]));
                    }
                }
                continue;
            }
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
                Row::Flow(steps) => (format!("flow-{}", items[steps[0]].tool().map_or_else(|| run_of(&items[steps[0]]), |_| items[steps[0]].id.clone())), steps.iter().map(|n| rev(*n)).sum()),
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

fn run_of(item: &Item) -> String {
    if let Kind::Subagent(s) = &item.kind { s.run_id.clone().unwrap_or_default() } else { item.id.clone() }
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

/// A picture that was sent, as large as there is room for when it is the only one. A click shows
/// it whole.
fn sent_image(file: &crate::wire::AttachmentRef, alone: bool, c: &Colors, cx: &App) -> AnyElement {
    let group = SharedString::from(format!("sent-{}", file.id));
    let name = SharedString::from(file.name.clone());
    let base = div().id(group.clone()).group(group).relative().rounded(px(12.)).overflow_hidden().bg(c.muted).tooltip(ui::tip_of(name.clone()));
    let Some(Some(image)) = ui::kept_image(&file.id, ui::INLINE, cx) else { return base.child(ui::attached(&file.id, 96., cx)).into_any_element() };
    let shown = if alone { img(image.clone()).max_h(px(288.)).max_w_full().object_fit(ObjectFit::Contain) } else { img(image.clone()).size(px(112.)).object_fit(ObjectFit::Cover) };
    let id = file.id.clone();
    base.cursor_pointer()
        .child(shown)
        .on_click(move |_, window, cx| {
            let (image, name, id) = (image.clone(), name.clone(), id.clone());
            let room = window.viewport_size();
            let wide = (f32::from(room.width) / crate::theme::scale() * 0.86).min(1_200.);
            let high = f32::from(room.height) / crate::theme::scale() * 0.74;
            crate::float::dialog(wide, None, move |_, cx| {
                let c = colors(cx);
                // What is in the conversation stands in until the whole of it is here.
                let image = ui::kept_image(&id, ui::WHOLE, cx).flatten().unwrap_or_else(|| image.clone());
                col()
                    .gap(px(10.))
                    .p(px(12.))
                    .child(row().gap(px(8.)).child(div().flex_1().min_w_0().truncate().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(name.clone())).child(key("shut", i!("x"), "Close").on_click(|_, window, cx| crate::float::close(window, cx))))
                    .child(div().w_full().h(px(high)).flex().justify_center().items_center().rounded(px(10.)).bg(c.well).overflow_hidden().child(img(image.clone()).max_w_full().max_h_full().object_fit(ObjectFit::Contain)))
                    .into_any_element()
            }, window, cx);
        })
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
    /// A workflow run: its steps under one line, each a thread of its own.
    fn flow(&mut self, items: Vec<Item>, id: String, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let steps: Vec<&crate::fold::Subagent> = items.iter().filter_map(|i| if let Kind::Subagent(s) = &i.kind { Some(&**s) } else { None }).collect();
        let running = steps.iter().any(|s| s.state == "running");
        let done = steps.iter().filter(|s| s.state == "completed").count();
        let failed = !running && steps.iter().any(|s| s.state == "failed");
        let name = steps.iter().find_map(|s| s.workflow.as_ref()?["name"].as_str()).unwrap_or("Workflow").to_string();
        let now = steps.iter().filter(|s| s.state == "running").map(|s| s.title()).collect::<Vec<_>>().join(", ");
        let tokens: i64 = steps.iter().filter_map(|s| s.usage.as_ref()).map(|u| u.total_tokens).sum();
        let turned = self.unfolding(&id, running, false, crate::steps::DEAL, window, cx);
        let step = Step::new(id, i!("workflow"), c.kind_harness, name)
            .rtl(steps::run_reads_rtl(items.iter()))
            .state(running, false, failed)
            .server(Some("Workflow".into()))
            .caption(Some(now))
            .figure(Some(format!("{done} of {}", steps.len())))
            .figure((tokens > 0).then(|| format!("{} tok", ui::tokens(tokens))))
            .open(running);
        let mut step = step.detail(true, move |this, window, cx| {
            let count = items.len();
            let steps: Vec<AnyElement> = items.iter().enumerate().map(|(n, item)| {
                this.among = crate::steps::Among { hidden: crate::steps::hidden(turned, n, count), ..Default::default() };
                this.item(item, window, cx)
            }).collect();
            this.among = Default::default();
            col().children(steps).into_any_element()
        });
        step.holds = true;
        self.step(step, window, cx)
    }

    fn user(&self, item: &Item, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let Kind::Text { text, sending, attachments, turn_id, .. } = &item.kind else { return Empty.into_any_element() };
        // As it reads: a paste is one chip, however long, and what was added for the agent is not words.
        let said = crate::chips::said(text);
        let long = said.sent.text.lines().count() > 14 || said.sent.text.len() > 1600;
        let open = self.is_open(&item.id, false);
        let marks = self.marks(cx);
        let ground = mix(c.background, if c.dark { 84. } else { 90. }, c.tint);
        let (images, files): (Vec<_>, Vec<_>) = attachments.iter().partition(|a| a.mime_type.starts_with("image/"));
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
            let (this, text, turn, thread) = (cx.entity().downgrade(), copy.clone(), rewind.clone(), self.id.clone());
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
                match branch.clone() {
                    Some(turn) => {
                        let thread = thread.clone();
                        menu.item(MenuItem::new("Fork from here").glyph(i!("git-branch")).on_click(move |_, window, cx| crate::sidebar::fork(&thread, Some(turn.clone()), window, cx)))
                    }
                    None => menu,
                }
            }
        };
        col()
            .context(menu)
            .group("message")
            .w_full()
            .items_end()
            .gap(px(6.))
            .children((!images.is_empty()).then(|| {
                let alone = images.len() == 1;
                row().max_w(relative(0.8)).flex_wrap().justify_end().gap(px(4.)).children(images.iter().map(|a| sent_image(a, alone, &c, cx)))
            }))
            .child(
                crate::motion::landing(("said", &item.id), text.clone(), face, col()
                    .max_w(relative(0.8))
                    .px(px(14.))
                    .py(px(10.))
                    .rounded(px(18.))
                    .rounded_br(px(6.))
                    .bg(ground)
                    .shadow(self.ringing(&item.id, window, cx))
                    .when(*sending, |d| d.opacity(0.6))
                    .children((!files.is_empty()).then(|| {
                        row().flex_wrap().gap(px(6.)).pb(px(6.)).children(files.iter().map(|a| chip(a.name.clone(), &c).bg(c.background).child(div().text_color(c.muted_fg).child(ui::bytes(a.size)))))
                    }))
                    .child(
                        div().when(long && !open, |d| d.max_h(px(288.)).overflow_hidden()).child(crate::asides::marked(format!("{id}-prose"), said.source.clone(), false, &marks, Some(crate::chips::Scope { thread: self.id.clone(), sent: said.sent.clone(), untold: false }), cx)),
                    )
                    .when(long, |d| {
                        d.child(
                            row().id(SharedString::from(format!("{id}-more"))).mt(px(4.)).gap(px(2.)).cursor_pointer().text_size(px(12.)).text_color(c.muted_fg).hover(|s| s.text_color(c.foreground))
                                .child(icon(if open { i!("chevron-up") } else { i!("chevron-down") }, 12., c.muted_fg))
                                .child(if open { "Show less" } else { "Show more" })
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
                            .opacity(ui::resting())
                            .group_hover("message", |s| s.opacity(1.))
                            .child(key(SharedString::from(format!("{id}-copy")), i!("copy"), "Copy").dim(ui::Dim::Xs).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))))
                            .when_some(rewind, |d, turn| {
                                d.child(key(SharedString::from(format!("{id}-rewind")), i!("undo-2"), "Rewind to before this message").dim(ui::Dim::Xs).on_click(cx.listener(move |this, _, window, cx| this.rewind(turn.clone(), edited.clone(), window, cx))))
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
        let menu = text.to_string();
        let marks = self.marks(cx);
        col()
            .context(move |m, _, _| m.item(crate::float::copies("Copy text", menu.clone())))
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
                        .child(div().opacity(ui::resting()).group_hover("message", |s| s.opacity(1.)).child(
                            key(SharedString::from(format!("{id}-copy")), i!("copy"), "Copy").dim(ui::Dim::Xs).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))),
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
                let kids = self.children_of(&id, cx);
                let (session, can_cancel) = (s.session_id.clone(), s.can_cancel && running);
                let prompt = s.prompt.clone();
                let asked = s.ask.as_ref().map(|a| ["agent", "profile"].iter().filter_map(|k| a[*k].as_str()).filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" \u{b7} ")).filter(|t| !t.is_empty());
                let newest = kids.last().cloned().filter(|_| running);
                let place = s.cwd.as_deref().map(|at| format!("in {}", tools::short_path(at, 32)));
                let who = [s.model.clone(), place].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ");
                let default = prefs::get(cx).show_tool_details;
                let thread = self.id.clone();
                let mut step = Step::new(id.clone(), if s.workflow.is_some() { i!("workflow") } else { i!("bot") }, c.kind_harness, s.title())
                    .state(running, false, s.state == "failed")
                    .server(s.workflow.as_ref().and_then(|w| w["name"].as_str().map(str::to_string)).or(asked))
                    .caption(if ui::narrow() { Some(tools::first_line(&s.task)) } else { Some(who) })
                    .figure(spent.map(crate::steps::spent))
                    .figure(s.usage.as_ref().map(|u| format!("{} tok", ui::tokens(u.total_tokens))))
                    .figure(ended)
                    .open(default)
                    .detail(true, move |this, window, cx| {
                        let steps: Vec<AnyElement> = kids.iter().map(|item| this.item(item, window, cx)).collect();
                        let known = crate::store::store(cx).read(cx).session(&session).is_some();
                        let open = session.clone();
                        // Its steps are rows of its own card, and what is said about it stands with their titles.
                        let said = || div().w_full().pl(px(steps::TITLE)).pr(px(steps::PAD));
                        col()
                            .py(px(4.))
                            .gap(px(8.))
                            .when_some(prompt, |d, p| d.child(said().pt(px(4.)).child(crate::panes::part("Brief", c.muted_fg, prose(SharedString::from(format!("{id}-prompt")), p, false, cx).text_size(px(13.)).line_height(px(20.))))))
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
                    });
                step.bare = true;
                if !ui::narrow() {
                    step.now = Some(tools::first_line(&s.task)).filter(|t| !t.trim().is_empty());
                }
                // Folded and at work, it shows the step it is on.
                if let Some(newest) = newest.filter(|_| !self.is_open(&item.id, default)) {
                    let (among, was) = (std::mem::take(&mut self.among), std::mem::replace(&mut self.inside, true));
                    let under = self.item(&newest, window, cx);
                    self.inside = was;
                    self.among = among;
                    step.peek = Some(div().w_full().pb(px(4.)).child(under).into_any_element());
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
                ui::notice(glyph, tone, title.clone(), body, &c)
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
                let step = Step::new(id, i!("workflow"), c.kind_harness, name.clone())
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
                let title = tools::describe(command);
                let typed = title.is_some().then(|| tools::first_line(command)).filter(|_| prefs::get(cx).show_tool_command);
                let mut step = Step::new(id, i!("square-terminal"), c.kind_execute, title.unwrap_or_else(|| command.clone()))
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

    /// Work that went on by itself, saying how it ended.
    /// A run or a command that outlived its call, reporting back: what ended, how, and what it left.
    fn reported(&mut self, item: &Item, n: tools::Notice, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let failed = n.status == "failed" || !n.failures.is_empty();
        let tone = if failed { c.destructive } else { c.foreground };
        let open = self.is_open(&item.id, false);
        let turned = crate::motion::follow(SharedString::from(format!("{}-told", item.id)), if open { 1. } else { 0. }, crate::motion::Feel(0.32, 0.92), window, cx).clamp(0., 1.);
        let summary = if n.summary.is_empty() { "A background task reported back".to_string() } else { n.summary.clone() };
        let facts: Vec<String> = [n.agents.map(|k| ui::plural(k as usize, "agent")), n.duration_ms.map(ui::elapsed), item.at.filter(|_| prefs::get(cx).show_timestamps).map(time::short_clock)].into_iter().flatten().collect();
        // Every stage of a run usually fails for one reason, so each reason is said once.
        let mut why: Vec<(String, Vec<String>)> = Vec::new();
        for (who, reason) in n.failures.iter().filter(|(_, r)| !summary.contains(r.as_str())) {
            match why.iter_mut().find(|(r, _)| r == reason) {
                Some((_, all)) => all.push(who.clone()),
                None => why.push((reason.clone(), vec![who.clone()])),
            }
        }
        let (flip, has) = (item.id.clone(), n.result.is_some());
        let body = n.result.filter(|_| open || turned > 0.004).map(|text| {
            // A command's output keeps its lines; an answer is written to be read.
            let log = text.trim_start().starts_with(['{', '[']) || (text.lines().count() > 3 && !text.contains("\n\n"));
            let id = SharedString::from(format!("{}-result", item.id));
            let words = if log {
                div().rounded(px(10.)).bg(c.well).overflow_hidden().child(ui::scroller(id, div().p(px(10.)).font_family(MONO).text_size(px(12.)).line_height(px(18.)).child(text)).tall(280.)).into_any_element()
            } else {
                prose(id, text, false, cx).text_size(px(14.)).line_height(px(22.)).into_any_element()
            };
            ui::folded(SharedString::from(format!("{}-fold", item.id)), turned, div().w_full().pt(px(10.)).child(words).into_any_element())
        });
        // Its mark stands under the steps' and its words under theirs.
        div()
            .flex()
            .w_full()
            .items_start()
            .gap(px(steps::GAP))
            .px(px(steps::PAD))
            .py(px(10.))
            .rounded(px(14.))
            .bg(if failed { c.destructive.opacity(0.07) } else { c.well })
            .child(row().flex_shrink_0().size(px(steps::MARK)).mt(px(2.)).justify_center().child(icon(if failed { i!("triangle-alert") } else { i!("list-todo") }, 15., if failed { c.destructive } else { c.muted_fg })))
            .child(
                col()
                    .flex_1()
                    .min_w_0()
                    .child(div().text_size(px(14.)).line_height(px(21.)).font_weight(FontWeight::MEDIUM).text_color(tone).when(gpui_kit::reads_rtl(&summary), |d| d.text_right()).child(summary))
                    .when(!facts.is_empty(), |d| d.child(div().text_size(px(12.)).line_height(px(18.)).text_color(c.muted_fg).child(facts.join(" \u{b7} "))))
                    .children(why.into_iter().map(|(reason, who)| div().mt(px(4.)).text_size(px(13.)).line_height(px(19.)).when(gpui_kit::reads_rtl(&reason), |d| d.text_right()).child(format!("{}: {reason}", who.join(", ")))))
                    .when(has, |d| {
                        d.child(row().mt(px(4.)).child(button(SharedString::from(format!("{}-show", item.id)), if open { "Hide result" } else { "Show result" }).look(Look::Ghost).dim(ui::Dim::Xs).ml(px(-8.)).on_click(cx.listener(move |this, _, _, cx| {
                            this.open.insert(flip.clone(), !open);
                            cx.notify();
                        }))))
                    })
                    .children(body),
            )
            .into_any_element()
    }

    pub fn draw_row(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(key) = self.rows.get(index).cloned() else { return Empty.into_any_element() };
        self.inside = false;
        self.side = None;
        // Steps that follow one another stand closer than what is said stands to them.
        let items = &self.live.read(cx).data.items;
        let steps_ = is_step(&key.row, items);
        let close = steps_ && self.rows.get(index + 1).is_some_and(|next| is_step(&next.row, items));
        self.among = Default::default();
        let at = |this: &Self, n: usize, cx: &App| this.live.read(cx).data.items.get(n).cloned();
        // The first thing said starts clear of the key that opens the panels.
        let gap = if index == 0 { px(46.) + self.cover } else { Pixels::ZERO };
        let content = match key.row.clone() {
            Row::Item(n) => match at(self, n, cx) {
                Some(item) => self.item(&item, window, cx),
                None => Empty.into_any_element(),
            },
            Row::Group(g) => self.group(&g, key.live, window, cx),
            Row::Flow(ns) => {
                let items: Vec<Item> = ns.iter().filter_map(|n| at(self, *n, cx)).collect();
                self.flow(items, key.id.clone(), window, cx)
            }
            Row::Footer(_) if !prefs::get(cx).show_costs => return div().h(px(8.)).into_any_element(),
            Row::Footer(turn) => footer(&turn, self.live.read(cx), &colors(cx)).into_any_element(),
            Row::Offers(n) => match at(self, n, cx).and_then(|item| self.suggestions(&item, window, cx)) {
                Some(offers) => offers,
                None => return Empty.into_any_element(),
            },
            Row::Status => match self.status(window, cx) {
                Some(status) => status,
                None => return Empty.into_any_element(),
            },
            Row::Asks => {
                let asks = self.asks.clone();
                if asks.is_empty() {
                    return Empty.into_any_element();
                }
                col().gap(px(12.)).children(asks).into_any_element()
            }
            // The box floats over the end of the conversation, so the end stands clear of it.
            Row::Tail => return div().h(self.foot.get().max(gpui_kit::px(0.)) + px(36.)).into_any_element(),
        };
        self.among = Default::default();
        let foot = if close { 8. } else { 14. };
        // The room under the last step is handed on to the one that comes after it.
        let foot = {
            let items = &self.live.read(cx).data.items;
            let new = |n: usize| self.rows.get(n).is_some_and(|r| self.arrivals.all_new(&r.row, items));
            match (steps_ && new(index), close && new(index + 1)) {
                (false, false) => foot,
                (own, _) => crate::motion::arrive(SharedString::from(format!("{}-foot", key.id)), if own { 0. } else { 14. }, foot, crate::steps::COME, window, cx).max(0.),
            }
        };
        // What has just been said comes in; what was here when the page opened is simply there. A step
        // brings itself in.
        let content = match self.fresh.get(&key.id).filter(|_| !steps_) {
            Some(at) if crate::platform::now_ms() - at < 700 => ui::enter(SharedString::from(format!("new-{}", key.id)), 420, div().relative().w_full().child(content)).into_any_element(),
            _ => content,
        };
        column(div().pt(gap).pb(px(foot)).child(content)).into_any_element()
    }
}

/// Whether a row is a step, or several of them.
fn is_step(row: &Row, items: &[Item]) -> bool {
    match row {
        Row::Item(n) => items.get(*n).is_some_and(|i| !matches!(&i.kind, Kind::Text { role: Role::User | Role::Agent | Role::Notice, .. } | Kind::Error { .. })),
        Row::Group(_) | Row::Flow(_) => true,
        _ => false,
    }
}

fn footer(turn: &str, live: &LiveThread, c: &Colors) -> Div {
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
    row()
        .flex_wrap()
        .gap(px(12.))
        .text_size(px(12.))
        .text_color(c.muted_fg)
        .children(parts.into_iter().map(|(g, t)| row().gap(px(4.)).child(icon(g, 12., c.muted_fg)).child(t)))
        .when_some(changes, |d, (n, added, removed)| {
            let review = crate::route::Route::Turn(live.id.clone(), turn.to_string());
            d.child(row().id(SharedString::from(format!("review-{turn}"))).gap(px(4.)).cursor_pointer().hover(|s| s.text_color(c.foreground)).on_click(move |_, window, cx| crate::dock::beside(review.clone(), crate::dock::Side::Right, window, cx)).child(icon(i!("git-compare"), 12., c.muted_fg)).child(ui::plural(n, "file")).child(div().text_color(c.success).child(format!("+{added}"))).child(div().text_color(c.destructive).child(format!("-{removed}"))))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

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
}
