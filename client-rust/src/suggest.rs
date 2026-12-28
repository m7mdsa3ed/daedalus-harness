//! What an answer offers next, under the turn it closed: follow-ups, the project's own commands, quick
//! replies, files, and other agents to ask. The kinds, the words and the shapes are the web client's
//! (`client/src/lib/suggestions.ts`, `suggestion-group.tsx`, `suggestion-ask.tsx`).
//!
//! Pressing one fills the composer, unsent. Only "Fork & send" and "Ask now" set anything going.

use crate::{
    config::{self, Mark},
    float::Item as MenuItem,
    fold::{Item, Kind, Role as Who},
    i,
    lang::{Part, split},
    openui::Say,
    pages::fetch,
    sheet,
    store::store,
    theme::{MONO, colors, mix, px},
    thread::ThreadView,
    ui::{self, Dim, Glyph, Look, button, col, icon, key, row, shadow_card, shadow_edge},
};
use gpui_kit::{
    component::input::{InputEvent, Textarea, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    rc::Rc,
};

/// Rows shown before the rest fold behind "N more".
const FOLDED: usize = 4;

struct Sort {
    id: &'static str,
    caption: &'static str,
    /// Rows kept of an answer, and the longest line that is one.
    max: usize,
    longest: usize,
}

/// In the order they are drawn.
const SORTS: &[Sort] = &[
    Sort { id: "prompts", caption: "Next", max: 6, longest: 800 },
    Sort { id: "commands", caption: "Project commands", max: 2, longest: 320 },
    Sort { id: "replies", caption: "Reply", max: 4, longest: 80 },
    Sort { id: "files", caption: "Files", max: 3, longest: 200 },
    Sort { id: "agents", caption: "Ask another agent", max: 2, longest: 200 },
];

fn glyph(kind: &str) -> Glyph {
    match kind {
        "prompts" => i!("arrow-up-right"),
        "commands" => i!("square-terminal"),
        "replies" => i!("reply"),
        "files" => i!("file-text"),
        _ => i!("bot"),
    }
}

/// Who a line would ask, by name, and what.
#[derive(Clone, Debug, PartialEq)]
struct Ask {
    agent: String,
    profile: String,
    task: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
struct Offer {
    line: String,
    title: Option<String>,
    text: String,
    /// What it puts in the composer.
    fill: String,
    ask: Option<Ask>,
}

struct Group {
    sort: &'static Sort,
    offers: Vec<Offer>,
}

/// `left | right`, when both sides say something.
fn halves(line: &str) -> Option<(&str, &str)> {
    let (left, right) = line.split_once('|')?;
    Some((left.trim(), right.trim())).filter(|(l, r)| !l.is_empty() && !r.is_empty())
}

/// One line as it is drawn. None for one that names nothing real.
fn offer(kind: &str, line: &str, commands: &HashMap<String, String>) -> Option<Offer> {
    let whole = line.to_string();
    Some(match kind {
        "prompts" => {
            // A left side that is plainly part of the message is not a title.
            let (title, body) = halves(line).filter(|(t, _)| t.chars().count() <= 60 && !t.contains('`')).map_or((None, line), |(t, b)| (Some(t.to_string()), b));
            Offer { line: whole, title, text: body.into(), fill: body.into(), ask: None }
        }
        "commands" => {
            // The project's own name for it: one the model wrote could describe another command.
            let name = commands.get(line)?.trim();
            Offer { title: Some(name.to_string()).filter(|n| !n.is_empty() && n != line), text: whole.clone(), fill: format!("!{line}"), line: whole, ask: None }
        }
        "files" => Offer { text: whole.clone(), fill: format!("@{line} "), line: whole, ..Default::default() },
        "agents" => {
            let (who, task) = halves(line)?;
            let ask = who.split_once(" / ").map(|(a, p)| (a.trim(), p.trim())).filter(|(a, p)| !a.is_empty() && !p.is_empty()).map(|(agent, profile)| Ask { agent: agent.into(), profile: profile.into(), task: task.into() });
            Offer { line: whole, title: Some(who.into()), text: task.into(), fill: format!("Ask {who} to {task}"), ask }
        }
        _ => Offer { text: whole.clone(), fill: whole.clone(), line: whole, ..Default::default() },
    })
}

/// What an answer offers, of the kinds that are on.
fn groups(text: &str, kinds: &[&str], commands: &HashMap<String, String>) -> Vec<Group> {
    if !offers(text) {
        return Vec::new();
    }
    let parts = split(text);
    SORTS
        .iter()
        .filter(|sort| kinds.contains(&sort.id))
        .filter_map(|sort| {
            let mut seen = HashSet::new();
            let offers: Vec<Offer> = parts
                .iter()
                .filter_map(|part| if let Part::Suggest { kind, lines } = part { (kind == sort.id).then_some(lines) } else { None })
                .flatten()
                .filter(|line| (2..=sort.longest).contains(&line.chars().count()) && !line.chars().all(|c| matches!(c, '`' | '<')))
                .filter(|line| seen.insert(line.to_lowercase()))
                .filter_map(|line| offer(sort.id, line, commands))
                .take(sort.max)
                .collect();
            (!offers.is_empty()).then_some(Group { sort, offers })
        })
        .collect()
}

/// Whether an answer closes with any at all.
pub fn offers(text: &str) -> bool {
    text.contains("```suggest-")
}

/// What pressing one can do besides filling the composer.
#[derive(Clone, Default)]
struct Doors {
    /// The thread and the turn a branch would be cut at.
    fork: Option<(String, String)>,
    /// The thread that would ask, and whom it always asks for each agent.
    ask: Option<(String, BTreeMap<String, Value>)>,
}

#[derive(Default)]
struct Held {
    open: HashSet<&'static str>,
    /// The line that is on its way.
    busy: Option<String>,
}

impl ThreadView {
    /// The card under a finished turn, from the answer that closed it.
    pub fn suggestions(&mut self, item: &Item, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let Kind::Text { role: Who::Agent, text, .. } = &item.kind else { return None };
        if !crate::prefs::get(cx).show_suggestions {
            return None;
        }
        let s = store(cx).read(cx).session(&self.id).cloned()?;
        let kinds = config::suggested(&s);
        let commands = if kinds.contains(&"commands") && text.contains("```suggest-commands") { commands(&s.project_id, cx) } else { HashMap::new() };
        let data = &self.live.read(cx).data;
        let turn = data.items.iter().rev().skip_while(|i| i.id != item.id).find_map(|i| if let Kind::Text { role: Who::User, turn_id, .. } = &i.kind { Some(turn_id.clone()) } else { None }).flatten();
        let doors = Doors {
            fork: turn.filter(|_| data.can_rewind).map(|turn| (self.id.clone(), turn)),
            // A child asks nobody: one level, never a tree.
            ask: (s.parent_session_id.is_none() && store(cx).read(cx).has("directAsk")).then(|| (self.id.clone(), s.ask_profiles.clone())),
        };
        let composer = self.composer.downgrade();
        let say: Say = Rc::new(move |text, window, cx| {
            let _ = composer.update(cx, |composer, cx| composer.set_text(&text, window, cx));
        });
        draw(&item.id, groups(text, &kinds, &commands), say, doors, window, cx)
    }
}

/// The follow-ups of a helper's answer, which has no thread to branch and no project to run in.
pub fn helper(id: &str, text: &str, say: Say, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    if !crate::prefs::get(cx).show_suggestions {
        return None;
    }
    draw(id, groups(text, &["prompts"], &HashMap::new()), say, Doors::default(), window, cx)
}

/// Every line the project defines, by the name it goes by. What a person saved names it last.
fn commands(project: &str, cx: &App) -> HashMap<String, String> {
    if project.is_empty() {
        return HashMap::new();
    }
    ["scripts", "helpers"]
        .iter()
        .filter_map(|what| fetch(&format!("/api/projects/{project}/{what}"), cx))
        .flat_map(|v| v.as_array().cloned().unwrap_or_default())
        .filter_map(|r| Some((r["command"].as_str()?.trim().to_string(), r["name"].as_str().unwrap_or_default().to_string())))
        .collect()
}

fn draw(id: &str, groups: Vec<Group>, say: Say, doors: Doors, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    if groups.is_empty() {
        return None;
    }
    let c = colors(cx);
    let held = window.use_keyed_state(SharedString::from(format!("{id}-offers")), cx, |_, _| Held::default());
    let drawn: Vec<AnyElement> = groups
        .into_iter()
        .map(|Group { sort, mut offers }| {
            let kind = sort.id;
            let folded = !held.read(cx).open.contains(kind) && offers.len() > FOLDED + 1;
            let more = if folded { offers.split_off(FOLDED).len() } else { 0 };
            let rtl = gpui_kit::reads_rtl(&offers.iter().flat_map(|o| [o.title.as_deref().unwrap_or_default(), o.text.as_str()]).collect::<Vec<_>>().join(" "));
            let ctx = Ctx { rtl, id: format!("{id}-{kind}"), kind, held: held.clone(), say: say.clone(), doors: doors.clone() };
            col()
                .w_full()
                .gap(px(6.))
                .child(row().when(rtl, |d| d.flex_row_reverse()).gap(px(6.)).text_size(px(12.)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(icon(glyph(kind), 12., c.muted_fg.opacity(0.7))).child(sort.caption))
                .child(match kind {
                    "prompts" => ctx.cards(offers, more, window, cx),
                    "commands" => ctx.commands(offers, window, cx),
                    "agents" => ctx.asks(offers, window, cx),
                    _ => ctx.list(offers, window, cx),
                })
                .into_any_element()
        })
        .collect();
    Some(col().w_full().gap(px(14.)).children(drawn).into_any_element())
}

struct Ctx {
    id: String,
    kind: &'static str,
    /// Whether what is offered is written right to left, and the cards are mirrored.
    rtl: bool,
    held: Entity<Held>,
    say: Say,
    doors: Doors,
}

impl Ctx {
    /// Something to press, with the pointer, a finger or the keyboard.
    fn press(&self, name: impl std::fmt::Display, label: String, round: f32, window: &mut Window, cx: &mut App) -> Stateful<Div> {
        let id = SharedString::from(format!("{}-{name}", self.id));
        let focus = window.use_keyed_state((ElementId::from(id.clone()), "focus"), cx, |_, cx| cx.focus_handle()).read(cx).clone();
        let ring = colors(cx).tint.opacity(0.4);
        div()
            .id(id)
            .role(Role::Button)
            .aria_label(label)
            .cursor_pointer()
            .rounded(px(round))
            .track_focus(&focus.tab_stop(true))
            .focus_visible(move |s| s.shadow(vec![BoxShadow::new(px(0.), px(0.), ring).spread_radius(px(2.)).inset()]))
            // Pressing it is not going to it: the caret is on its way to the composer.
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
    }

    /// Whether the keyboard is on the key of a line that only the pointer brings out, and what to know it by.
    fn near(&self, n: usize, window: &mut Window, cx: &mut App) -> (FocusHandle, bool) {
        let id = SharedString::from(format!("{}-near-{n}", self.id));
        let keys = window.use_keyed_state((ElementId::from(id), "focus"), cx, |_, cx| cx.focus_handle()).read(cx).clone();
        let on = keys.contains_focused(window, cx);
        (keys, on)
    }

    fn fills(&self, offer: &Offer) -> impl Fn(&ClickEvent, &mut Window, &mut App) + 'static {
        let (say, fill) = (self.say.clone(), offer.fill.clone());
        move |_, window, cx| say(fill.clone(), window, cx)
    }

    fn fork(&self, n: usize, offer: &Offer, cx: &App) -> Option<ui::Button> {
        let (thread, turn) = self.doors.fork.clone()?;
        let busy = self.held.read(cx).busy.clone();
        let (held, line, words) = (self.held.clone(), offer.line.clone(), offer.fill.clone());
        Some(
            button(SharedString::from(format!("{}-fork-{n}", self.id)), "Fork & send")
                .look(Look::Ghost)
                .dim(Dim::Xs)
                .glyph(i!("git-branch"))
                .tip("Fork this thread at this answer and send it there")
                .busy(busy.as_ref() == Some(&offer.line))
                .disabled(busy.is_some_and(|b| b != offer.line))
                .on_click(move |_, _, cx| {
                    let after = held.clone();
                    hold(&held, Some(line.clone()), cx);
                    crate::sidebar::branch(&thread, Some(turn.clone()), Some(words.clone()), move |cx| hold(&after, None, cx), cx);
                }),
        )
    }

    /// Follow-ups: numbered cards, two across where there is room.
    fn cards(&self, offers: Vec<Offer>, more: usize, window: &mut Window, cx: &mut App) -> Div {
        let c = colors(cx);
        let rtl = self.rtl;
        let cell = || col().flex_1().min_w(px(230.));
        let foot = if c.dark { mix(c.card, 70., c.muted) } else { mix(c.card, 60., c.muted) };
        let mut cells: Vec<AnyElement> = Vec::new();
        for (n, offer) in offers.iter().enumerate() {
            let strong = c.prose_strong;
            let ground = c.background;
            let face = self
                .press(n, offer.title.clone().unwrap_or_else(|| offer.text.clone()), 12., window, cx)
                .w_full()
                .flex_1()
                .flex()
                .when(rtl, |d| d.flex_row_reverse())
                .items_start()
                .gap(px(10.))
                .px(px(12.))
                .pt(px(12.))
                .pb(px(10.))
                .child(
                    row()
                        // Words only change colour under the pointer where the box has a name.
                        .id("number")
                        .mt(px(1.))
                        .size(px(20.))
                        .flex_shrink_0()
                        .justify_center()
                        .rounded(px(6.))
                        .border_1()
                        .border_color(strong.opacity(0.25))
                        .bg(strong.opacity(0.1))
                        .text_color(strong)
                        .font_family(MONO)
                        .text_size(px(11.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .group_hover("offer", move |s| s.bg(strong).text_color(ground))
                        .child((n + 1).to_string()),
                )
                .child(
                    col()
                        .flex_1()
                        .min_w_0()
                        .when(rtl, |d| d.text_right())
                        .gap(px(2.))
                        .children(offer.title.clone().map(|t| div().w_full().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(t)))
                        .child(
                            div()
                                .w_full()
                                .line_clamp(3)
                                .text_ellipsis()
                                .line_height(px(20.))
                                .map(|d| if offer.title.is_some() { d.text_size(px(13.)).text_color(c.muted_fg) } else { d.text_size(px(14.)) })
                                .child(offer.text.clone()),
                        ),
                )
                .child(div().mt(px(3.)).flex_shrink_0().opacity(0.).group_hover("offer", |s| s.opacity(1.)).child(icon(i!("arrow-up-right"), 14., c.muted_fg)))
                .on_click(self.fills(offer));
            let (edge, lifted) = (c.foreground.opacity(0.2), shadow_card(&c));
            cells.push(
                cell()
                    .group("offer")
                    .rounded(px(12.))
                    .border_1()
                    .border_color(c.rim)
                    .bg(linear_gradient(180., linear_color_stop(c.card, 0.), linear_color_stop(foot, 1.)))
                    .shadow(shadow_edge())
                    .hover(move |s| s.border_color(edge).shadow(lifted.clone()))
                    .child(face)
                    .children(self.fork(n, offer, cx).map(|fork| row().w_full().map(|d| if rtl { d.justify_start() } else { d.justify_end() }).px(px(6.)).py(px(4.)).border_t_1().border_color(c.foreground.opacity(0.05)).child(fork)))
                    .into_any_element(),
            );
        }
        if more > 0 {
            let held = self.held.clone();
            let kind = self.kind;
            let edge = c.foreground.opacity(0.3);
            cells.push(
                cell()
                    .child(
                        self.press("more", format!("{more} more"), 12., window, cx)
                            .w_full()
                            .flex_1()
                            .min_h(px(48.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .gap(px(6.))
                            .border_1()
                            .border_dashed()
                            .border_color(c.foreground.opacity(0.15))
                            .text_size(px(12.))
                            .text_color(c.muted_fg)
                            .hover(move |s| s.border_color(edge).text_color(c.foreground))
                            .child(icon(i!("chevron-down"), 14., c.muted_fg))
                            .child(format!("{more} more"))
                            .on_click(move |e, window, cx| {
                                crate::steps::gives_way(e, window, cx);
                                held.update(cx, |h, cx| {
                                    h.open.insert(kind);
                                    cx.notify();
                                })
                            }),
                    )
                    .into_any_element(),
            );
        }
        // Pairs that part where the column is too narrow for two. An odd one keeps to its half.
        let mut pairs: Vec<Div> = Vec::new();
        let mut cells = cells.into_iter();
        while let Some(first) = cells.next() {
            let second = cells.next().unwrap_or_else(|| cell().mt(px(-8.)).into_any_element());
            pairs.push(div().w_full().flex().when(rtl, |d| d.flex_row_reverse()).flex_wrap().items_stretch().gap(px(8.)).child(first).child(second));
        }
        col().w_full().gap(px(8.)).children(pairs)
    }

    /// Commands: what the project calls each, over the line itself on a prompt.
    fn commands(&self, offers: Vec<Offer>, window: &mut Window, cx: &mut App) -> Div {
        let c = colors(cx);
        let rtl = self.rtl;
        let foot = if c.dark { mix(c.card, 70., c.muted) } else { mix(c.card, 60., c.muted) };
        let tiles: Vec<AnyElement> = offers
            .iter()
            .enumerate()
            .map(|(n, offer)| {
                let (edge, lifted, ink, ground) = (c.foreground.opacity(0.2), shadow_card(&c), c.foreground, c.background);
                // The card is drawn round what is pressed, so the ring of the one never hides the shadow of the other.
                let face = self
                    .press(n, format!("Insert into the composer: {}", offer.fill), 12., window, cx)
                    .w_full()
                    .flex()
                    .when(rtl, |d| d.flex_row_reverse())
                    .items_center()
                    .gap(px(12.))
                    .px(px(12.))
                    .py(px(10.))
                    .child(
                        row()
                            .relative()
                            .size(px(32.))
                            .flex_shrink_0()
                            .justify_center()
                            .rounded(px(9.))
                            .border_1()
                            .border_color(c.rim)
                            .bg(c.muted)
                            .group_hover("offer", move |s| s.bg(ink))
                            .child(icon(i!("square-terminal"), 16., c.muted_fg).group_hover("offer", move |s| s.text_color(ground))),
                    )
                    .child(
                        col()
                            .flex_1()
                            .min_w_0()
                            .children(offer.title.clone().map(|t| div().w_full().when(rtl, |d| d.text_right()).truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(t)))
                            .child(
                                row()
                                    .w_full()
                                    .gap(px(6.))
                                    .font_family(MONO)
                                    .text_size(px(12.))
                                    .line_height(px(20.))
                                    .text_color(if offer.title.is_some() { c.muted_fg } else { c.foreground })
                                    .child(div().flex_shrink_0().text_color(c.muted_fg.opacity(0.6)).child("$"))
                                    .child(div().id("line").flex_1().min_w_0().truncate().group_hover("offer", move |s| s.text_color(ink)).child(offer.text.clone())),
                            ),
                    )
                    .child(
                        row()
                            .flex_shrink_0()
                            .gap(px(4.))
                            .text_size(px(12.))
                            .text_color(c.muted_fg)
                            .opacity(ui::resting())
                            .group_hover("offer", |s| s.opacity(1.))
                            .child(icon(i!("corner-down-left"), 12., c.muted_fg))
                            .when(!ui::narrow(), |d| d.child("Insert")),
                    )
                    .on_click(self.fills(offer));
                div()
                    .w_full()
                    .group("offer")
                    .rounded(px(12.))
                    .border_1()
                    .border_color(c.rim)
                    .bg(linear_gradient(180., linear_color_stop(c.card, 0.), linear_color_stop(foot, 1.)))
                    .shadow(shadow_edge())
                    .hover(move |s| s.border_color(edge).shadow(lifted.clone()))
                    .child(face)
                    .into_any_element()
            })
            .collect();
        col().w_full().gap(px(6.)).children(tiles)
    }

    /// Replies and files: one card, a line each.
    fn list(&self, offers: Vec<Offer>, window: &mut Window, cx: &mut App) -> Div {
        let c = colors(cx);
        let mono = self.kind == "files";
        // A path is read from the left whatever stands round it.
        let rtl = self.rtl && !mono;
        let last = offers.len().saturating_sub(1);
        let rows: Vec<AnyElement> = offers
            .iter()
            .enumerate()
            .map(|(n, offer)| {
                let ink = c.foreground;
                let words = div().id("words").when(rtl, |d| d.text_right()).flex_1().min_w_0().text_color(c.muted_fg).line_height(px(20.)).group_hover("offer", move |s| s.text_color(ink));
                let words = if mono { words.truncate().font_family(MONO).text_size(px(12.)) } else { words.line_clamp(2).text_ellipsis().text_size(px(14.)) };
                let fork = if mono { None } else { self.fork(n, offer, cx) };
                let (keys, near) = self.near(n, window, cx);
                row()
                    .when(rtl, |d| d.flex_row_reverse())
                    .w_full()
                    .group("offer")
                    .when(n < last, |d| d.border_b_1().border_color(c.rim))
                    .hover(|s| s.bg(c.hover))
                    .child(self.press(n, offer.text.clone(), 11., window, cx).flex_1().min_w_0().flex().px(px(12.)).py(px(8.)).child(words.child(offer.text.clone())).on_click(self.fills(offer)))
                    .children(fork.map(|fork| div().track_focus(&keys).flex_shrink_0().map(|d| if rtl { d.pl(px(6.)) } else { d.pr(px(6.)) }).opacity(if near { 1. } else { ui::resting() }).group_hover("offer", |s| s.opacity(1.)).child(fork)))
                    .into_any_element()
            })
            .collect();
        shelf(&c).children(rows)
    }

    /// Other agents: who, what, and a key that asks them now.
    fn asks(&self, offers: Vec<Offer>, window: &mut Window, cx: &mut App) -> Div {
        let c = colors(cx);
        let rtl = self.rtl;
        let last = offers.len().saturating_sub(1);
        let rows: Vec<AnyElement> = offers
            .iter()
            .enumerate()
            .map(|(n, offer)| {
                let pair = named(offer, cx);
                let mark = Mark::Agent(pair.as_ref().map(|p| p.0.clone()).unwrap_or_default()).draw(16., cx);
                let busy = self.held.read(cx).busy.clone();
                let keys = self.doors.ask.clone().map(|(thread, always)| {
                    let locked = busy.is_some();
                    let going = busy.as_ref() == Some(&offer.line);
                    let sheet = {
                        let (thread, always, offer, held, say) = (thread.clone(), always, offer.clone(), self.held.clone(), self.say.clone());
                        Rc::new(move |window: &mut Window, cx: &mut App| configure(thread.clone(), always.clone(), offer.clone(), held.clone(), say.clone(), window, cx))
                    };
                    let (held, line, task, more) = (self.held.clone(), offer.line.clone(), offer.text.clone(), sheet.clone());
                    let tip = if pair.is_some() { "Ask them now" } else { "Pick who to ask" };
                    let now = ask_now(format!("{}-now-{n}", self.id)).tip(tip).busy(going).disabled(locked && !going);
                    row()
                        .flex_shrink_0()
                        .gap(px(2.))
                        .map(|d| if rtl { d.pl(px(6.)) } else { d.pr(px(6.)) })
                        .child(now.on_click(move |_, window, cx| match &pair {
                            Some((agent, profile)) => launch(&thread, agent, profile, &task, &line, &held, cx),
                            None => sheet(window, cx),
                        }))
                        .child(key(SharedString::from(format!("{}-set-{n}", self.id)), i!("chevron-down"), "Configure this ask").dim(Dim::Xs).disabled(locked).on_click(move |_, window, cx| more(window, cx)))
                });
                row()
                    .when(rtl, |d| d.flex_row_reverse())
                    .w_full()
                    .group("offer")
                    .when(n < last, |d| d.border_b_1().border_color(c.rim))
                    .hover(|s| s.bg(c.hover))
                    .child(
                        self.press(n, offer.fill.clone(), 11., window, cx)
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .when(rtl, |d| d.flex_row_reverse())
                            .items_start()
                            .gap(px(10.))
                            .px(px(12.))
                            .py(px(8.))
                            .child(row().mt(px(2.)).size(px(24.)).flex_shrink_0().justify_center().rounded(px(7.)).bg(c.muted).child(mark))
                            .child(
                                col()
                                    .flex_1()
                                    .min_w_0()
                                    .when(rtl, |d| d.text_right())
                                    .gap(px(2.))
                                    .children(offer.title.clone().map(|t| div().w_full().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(t)))
                                    .child(div().w_full().line_clamp(2).text_ellipsis().text_size(px(13.)).line_height(px(20.)).text_color(c.muted_fg).child(offer.text.clone())),
                            )
                            .on_click(self.fills(offer)),
                    )
                    .children(keys)
                    .into_any_element()
            })
            .collect();
        shelf(&c).children(rows)
    }
}

/// "Ask now", which on a phone is only its mark.
fn ask_now(id: String) -> ui::Button {
    let id = SharedString::from(id);
    let face = if ui::narrow() { key(id, i!("play"), "Ask now") } else { button(id, "Ask now").glyph(i!("play")) };
    face.look(Look::Secondary).dim(Dim::Xs)
}

fn shelf(c: &crate::theme::Colors) -> Div {
    col().w_full().rounded(px(12.)).border_1().border_color(c.rim).bg(c.card).overflow_hidden()
}

fn hold(held: &Entity<Held>, line: Option<String>, cx: &mut App) {
    held.update(cx, |h, cx| {
        h.busy = line;
        cx.notify();
    })
}

/// The agent and the profile a line names, when this server can run them.
fn named(offer: &Offer, cx: &App) -> Option<(String, String)> {
    let ask = offer.ask.as_ref()?;
    let same = |a: &str, b: &str| a.trim().to_lowercase() == b.trim().to_lowercase();
    let (id, _, profiles) = config::askable(cx).into_iter().find(|(id, name, _)| same(name, &ask.agent) || *id == ask.agent)?;
    let profile = profiles.into_iter().find(|p| same(&p.name, &ask.profile) || p.id == ask.profile)?;
    Some((id, profile.id))
}

/// A short name for the child: how its task starts.
fn described(task: &str) -> String {
    let first = task.lines().next().unwrap_or_default().trim();
    if first.chars().count() > 100 { format!("{}\u{2026}", first.chars().take(99).collect::<String>()) } else { first.into() }
}

/// The `agent` tool's own run, set going by the reader. Its answer comes back to the thread's agent.
fn launch(thread: &str, agent: &str, profile: &str, task: &str, line: &str, held: &Entity<Held>, cx: &mut App) {
    let server = store(cx);
    let task = task.trim();
    let body = json!({"agent": agent, "profile": profile, "prompt": task, "description": described(task)});
    let call = server.update(cx, |s, cx| s.call("POST", &format!("/api/sessions/{thread}/steps"), Some(body), cx));
    hold(held, Some(line.into()), cx);
    let held = held.clone();
    cx.spawn(async move |cx| {
        let result = call.await;
        cx.update(|cx| {
            hold(&held, None, cx);
            if let Err(error) = &result {
                server.update(cx, |s, cx| s.failed("Couldn't ask that agent", error, cx));
            }
        });
    })
    .detach();
}

/// An ask before it goes: who, on which profile, and in what words.
struct Asking {
    thread: String,
    always: BTreeMap<String, Value>,
    offer: Offer,
    agent: Option<String>,
    profile: Option<String>,
    /// The reader has chosen, so the line's own pair no longer has a say.
    chosen: bool,
    task: Entity<TextareaState>,
    held: Entity<Held>,
    say: Say,
    sheet: u64,
}

fn configure(thread: String, always: BTreeMap<String, Value>, offer: Offer, held: Entity<Held>, say: Say, window: &mut Window, cx: &mut App) {
    let view = cx.new(|cx| {
        // Who can be asked may still be on its way.
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let task = cx.new(|cx| TextareaState::new(window, cx).auto_grow(4, 9).placeholder("What to ask").default_value(offer.text.clone()));
        cx.subscribe(&task, |_, _, _: &InputEvent, cx| cx.notify()).detach();
        Asking { thread, always, offer, agent: None, profile: None, chosen: false, task, held, say, sheet: 0 }
    });
    let own = view.downgrade();
    let id = sheet::open(448., view.clone().into(), move |window, cx| if let Some(view) = own.upgrade() { sheet::close(view.read(cx).sheet, window, cx) }, window, cx);
    let types = !window.last_input_was_touch();
    view.update(cx, |v, cx| {
        v.sheet = id;
        if types {
            let task = v.task.clone();
            window.defer(cx, move |window, cx| task.update(cx, |t, cx| t.focus(window, cx)));
        }
    });
}

impl Render for Asking {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        if !self.chosen && self.agent.is_none() && let Some((agent, profile)) = named(&self.offer, cx) {
            (self.agent, self.profile) = (Some(agent), Some(profile));
        }
        let agents = config::askable(cx);
        let agent = agents.iter().find(|a| Some(&a.0) == self.agent.as_ref()).cloned();
        let profile = agent.as_ref().and_then(|a| a.2.iter().find(|p| Some(&p.id) == self.profile.as_ref()).cloned());
        let always = agent.as_ref().and_then(|a| {
            let id = self.always.get(&a.0)?["profileId"].as_str()?;
            a.2.iter().find(|p| p.id == id && Some(&p.id) != self.profile.as_ref()).map(|p| (a.1.clone(), p.name.clone()))
        });
        let task = self.task.read(cx).value().trim().to_string();
        let field = |label: &'static str, control: AnyElement| col().w_full().items_start().gap(px(7.)).child(div().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(label)).child(control);
        let face = |mark: Option<AnyElement>, name: String| row().gap(px(8.)).children(mark).child(name).child(icon(i!("chevron-down"), 13., c.muted_fg));
        let this = cx.entity().downgrade();
        let who = {
            let (this, on) = (this.clone(), self.agent.clone());
            let choices = agents.clone();
            button("ask-agent", "")
                .content(face(agent.as_ref().map(|a| Mark::Agent(a.0.clone()).draw(16., cx)), agent.as_ref().map_or("Pick an agent".into(), |a| a.1.clone())))
                .look(Look::Outline)
                .dim(Dim::Md)
                .disabled(agents.is_empty())
                .menu(move |menu, _, _| {
                    choices.iter().cloned().fold(menu, |menu, (id, name, profiles)| {
                        let (this, mark, held) = (this.clone(), Mark::Agent(id.clone()), on.as_ref() == Some(&id));
                        menu.item(MenuItem::new(name).known_as(id.clone()).lead(move |_, cx| mark.draw(16., cx)).checked(held).on_click(move |_, _, cx| {
                            let _ = this.update(cx, |v, cx| {
                                (v.agent, v.profile, v.chosen) = (Some(id.clone()), profiles.first().map(|p| p.id.clone()), true);
                                cx.notify();
                            });
                        }))
                    })
                })
        };
        let on = agent.clone().map(|(id, _, profiles)| {
            let (this, held) = (this.clone(), self.profile.clone());
            button("ask-profile", "")
                .content(face(profile.as_ref().map(|p| Mark::Profile(p.id.clone(), id.clone()).draw(16., cx)), profile.as_ref().map_or("Pick a profile".into(), |p| p.name.clone())))
                .look(Look::Outline)
                .dim(Dim::Md)
                .menu(move |menu, _, _| {
                    profiles.iter().fold(menu, |menu, p| {
                        let (this, mark, own) = (this.clone(), Mark::Profile(p.id.clone(), id.clone()), p.id.clone());
                        menu.item(MenuItem::new(p.name.clone()).known_as(p.id.clone()).lead(move |_, cx| mark.draw(16., cx)).checked(held.as_ref() == Some(&p.id)).on_click(move |_, _, cx| {
                            let _ = this.update(cx, |v, cx| {
                                (v.profile, v.chosen) = (Some(own.clone()), true);
                                cx.notify();
                            });
                        }))
                    })
                })
        });
        let quiet = |text: String| div().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(text);
        let body = col()
            .w_full()
            .p(px(if ui::narrow() { 16. } else { 24. }))
            .gap(px(16.))
            .child(field("Agent", who.into_any_element()))
            .children(on.map(|on| field("Profile", on.into_any_element())))
            .children(always.map(|(agent, profile)| quiet(format!("This thread asks {agent} on {profile} (Ask agents), so that profile is used."))))
            .when(agents.is_empty(), |d| d.child(quiet("No installed agent has a profile to ask.".into())))
            .child(field("Task", div().w_full().child(Textarea::new(&self.task)).into_any_element()));
        let ready = agent.is_some() && profile.is_some() && !task.is_empty();
        let locked = self.held.read(cx).busy.is_some();
        let go = format!("Ask {}", agent.map_or("agent".into(), |a| a.1));
        let foot = row()
            .gap(px(8.))
            .child(button("ask-edit", "Edit in composer").look(Look::Ghost).dim(Dim::Md).on_click(cx.listener(|this, _, window, cx| {
                // Closing gives the caret back to where it was, so the words go in after.
                sheet::close(this.sheet, window, cx);
                (this.say.clone())(this.offer.fill.clone(), window, cx);
            })))
            .child(button("ask-go", go).look(Look::Primary).dim(Dim::Md).glyph(i!("play")).disabled(!ready || locked).on_click(cx.listener(move |this, _, window, cx| {
                if let (Some(agent), Some(profile)) = (&this.agent, &this.profile) {
                    launch(&this.thread, agent, profile, &task, &this.offer.line, &this.held, cx);
                    sheet::close(this.sheet, window, cx);
                }
            })));
        sheet::frame("ask-body", false, sheet::title("Ask another agent", "It works in a thread of its own, and its answer comes back to this one.", &c), body, Some(foot.into_any_element()), &c, window)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn read(kind: &str, lines: &str, kinds: &[&str]) -> Vec<Offer> {
        let commands = HashMap::from([("pnpm test".to_string(), "Tests".to_string()), ("ls".to_string(), "ls".to_string())]);
        groups(&format!("Done.\n\n```suggest-{kind}\n{lines}\n```\n"), kinds, &commands).into_iter().flat_map(|g| g.offers).collect()
    }

    #[test]
    fn a_follow_up_has_a_title_only_where_it_wrote_one() {
        let all = read("prompts", "Add tests | Add a test for it.\nJust do it\n`a|b` is wrong", &["prompts"]);
        assert_eq!((all[0].title.as_deref(), all[0].fill.as_str()), (Some("Add tests"), "Add a test for it."));
        assert_eq!((all[1].title.as_deref(), all[1].fill.as_str()), (None, "Just do it"));
        assert_eq!((all[2].title.as_deref(), all[2].fill.as_str()), (None, "`a|b` is wrong"));
    }

    #[test]
    fn a_command_the_project_does_not_have_is_not_offered() {
        let all = read("commands", "rm -rf x\npnpm test\nls", &["commands"]);
        assert_eq!(all.iter().map(|o| (o.title.as_deref(), o.fill.as_str())).collect::<Vec<_>>(), [(Some("Tests"), "!pnpm test"), (None, "!ls")]);
    }

    #[test]
    fn an_ask_names_its_pair() {
        let all = read("agents", "Codex / Default | review this diff\nCodex | look\nnobody", &["agents"]);
        assert_eq!(all[0].ask, Some(Ask { agent: "Codex".into(), profile: "Default".into(), task: "review this diff".into() }));
        assert_eq!(all[0].fill, "Ask Codex / Default to review this diff");
        assert_eq!((all.len(), &all[1].ask), (2, &None));
    }

    #[test]
    fn lines_are_cut_to_the_kinds_that_are_on_and_said_once() {
        assert!(read("files", "a.rs", &["prompts"]).is_empty());
        assert_eq!(read("files", "a.rs\nA.rs\nx\nb.rs\nc.rs\nd.rs", &["files"]).iter().map(|o| o.fill.as_str()).collect::<Vec<_>>(), ["@a.rs ", "@b.rs ", "@c.rs "]);
        assert_eq!(read("replies", "Yes, go on", &["replies"])[0].fill, "Yes, go on");
    }
}
