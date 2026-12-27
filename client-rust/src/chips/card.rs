//! What a chip says when the pointer rests on it: what it is, the facts known of it, what of it was sent,
//! and what can be done with it.

use super::{Act, Chip, Face, Hand, Scope, face, place, sent::reads_as_markdown, thread, thread_ref, within};
use crate::{
    board::fields,
    i, net,
    pages::fetch,
    store::store,
    theme::{self, MONO, colors, px},
    transcript::prose,
    ui::{self, Dim, Glyph, Look, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;
use std::rc::Rc;

/// A chip away from its line.
#[derive(Clone)]
pub struct Held {
    pub chip: Chip,
    pub label: Option<String>,
    pub scope: Scope,
    pub hands: Vec<Hand>,
}

impl Held {
    /// The same card in the middle of the window, for a finger and for a chip that leads nowhere.
    pub fn show(self, window: &mut Window, cx: &mut App) {
        let card = cx.new(|cx| Card::new(self, false, cx));
        crate::float::dialog(520., None, move |_, _| card.clone().into_any_element(), window, cx);
    }
}

pub struct Card {
    held: Held,
    /// It hangs by its chip and goes with the pointer.
    hangs: bool,
}

impl Card {
    pub fn new(held: Held, hangs: bool, cx: &mut Context<Self>) -> Self {
        // Most of what it says is still on its way when it opens.
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { held, hangs }
    }
}

enum Body {
    /// Written to be read.
    Words(String),
    /// Characters that are the point.
    Raw(String),
    Code { text: String, language: &'static str },
    Waiting,
}

/// What there is to say, whatever it is about.
#[derive(Default)]
struct Told {
    title: Option<String>,
    /// The whole of what the chip only names.
    lead: Option<String>,
    facts: Vec<AnyElement>,
    caption: Option<String>,
    body: Option<Body>,
    note: Option<String>,
    copy: Option<(&'static str, String)>,
}

fn fact(glyph: Glyph, words: impl Into<SharedString>, cx: &App) -> AnyElement {
    let c = colors(cx);
    row().gap(px(4.)).max_w_full().child(icon(glyph, 12., c.muted_fg)).child(div().min_w_0().truncate().child(words.into())).into_any_element()
}

enum Answer {
    Here(Rc<Value>),
    Waiting,
    Failed(String),
}

fn ask(path: &str, cx: &App) -> Answer {
    if let Some(value) = fetch(path, cx) {
        return Answer::Here(value);
    }
    store(cx).read(cx).peek(path).and_then(|q| q.error.clone()).map_or(Answer::Waiting, Answer::Failed)
}

/// The words as they were sent, whatever they are.
fn as_sent(told: &mut Told, body: Option<&String>) -> bool {
    let Some(body) = body.filter(|b| !b.trim().is_empty()) else { return false };
    told.caption = Some("Sent to the agent".into());
    told.body = Some(Body::Raw(body.clone()));
    true
}

fn link(told: &mut Told, url: &str, cx: &App) {
    let page = fetch(&format!("/api/link-preview?url={}", net::encode(url)), cx);
    let said = |key: &str| page.as_ref().and_then(|p| p[key].as_str()).map(crate::wire::one_line).filter(|t| !t.is_empty());
    told.title = said("title");
    told.lead = Some(url.to_string());
    told.body = said("description").map(Body::Words);
    if page.is_none() && matches!(ask(&format!("/api/link-preview?url={}", net::encode(url)), cx), Answer::Waiting) {
        told.body = Some(Body::Waiting);
    }
    told.copy = Some(("Copy link", url.to_string()));
}

fn file(told: &mut Told, path: &str, lines: Option<(usize, usize)>, scope: &Scope, cx: &App) {
    told.lead = Some(path.to_string());
    told.copy = Some(("Copy path", path.to_string()));
    let Some(project) = scope.project(cx) else { return };
    let own = within(path, &project.cwd);
    if own.is_none() {
        told.facts.push(fact(i!("external-link"), "Outside the project", cx));
    }
    let route = |what: &str| match &own {
        Some(own) => format!("/api/projects/{}/file{what}?path={}", project.id, net::encode(own)),
        None => format!("/api/projects/{}/file-outside{what}?path={}", project.id, net::encode(path)),
    };
    let language = crate::tools::language(path);
    if let Some((from, to)) = lines {
        told.facts.push(fact(i!("list-ordered"), if from == to { format!("Line {from}") } else { format!("Lines {from} to {to}") }, cx));
        let token = Chip::Lines { path: path.into(), from, to }.token().replacen('@', "file:", 1);
        if as_sent(told, scope.sent.mentions.get(&token)) {
            return;
        }
    }
    let stat = match ask(&route("-stat"), cx) {
        Answer::Here(stat) => stat,
        Answer::Waiting => return told.body = Some(Body::Waiting),
        Answer::Failed(error) => return told.note = Some(error),
    };
    if stat["type"] == "dir" {
        told.facts.push(fact(i!("folder"), "Folder", cx));
        let Some(own) = own else { return };
        let listed = fetch(&format!("/api/projects/{}/tree?path={}", project.id, net::encode(&own)), cx);
        let names: Vec<String> = listed.iter().flat_map(|v| v["entries"].as_array().into_iter().flatten()).filter_map(|e| Some(format!("{}{}", e["name"].as_str()?, if e["type"] == "dir" { "/" } else { "" }))).collect();
        if !names.is_empty() {
            told.facts.push(fact(i!("list"), ui::plural(names.len(), "item"), cx));
            told.body = Some(Body::Raw(names.join("\n")));
        }
        return;
    }
    told.facts.push(fact(i!("hard-drive"), ui::bytes(stat["size"].as_u64().unwrap_or(0)), cx));
    if stat["binary"] == true || stat["tooLarge"] == true {
        return;
    }
    let Answer::Here(read) = ask(&route(""), cx) else { return told.body = Some(Body::Waiting) };
    let Some(text) = read["content"].as_str().filter(|t| !t.trim().is_empty()) else { return };
    if lines.is_none() {
        told.facts.push(fact(i!("list-ordered"), ui::plural(text.lines().count(), "line"), cx));
    }
    // Enough to know it by; the file itself is one press away.
    let (from, count) = lines.map_or((1, 40), |(from, to)| (from, (to - from + 1).min(200)));
    let part = text.lines().skip(from - 1).take(count).collect::<Vec<_>>().join("\n");
    if !part.is_empty() {
        told.body = Some(Body::Code { text: part, language });
    }
}

fn task(told: &mut Told, key: &str, scope: &Scope, cx: &App) {
    let c = colors(cx);
    told.copy = Some(("Copy key", key.to_string()));
    if scope.untold {
        told.note = Some("This goes as plain text: the thread has no Harness MCP to work the task with.".into());
    }
    let Some(known) = crate::board::known(key, cx) else {
        as_sent(told, scope.sent.tasks.get(key));
        return;
    };
    let t = &known.task;
    told.title = Some(crate::wire::one_line(&t.title));
    told.lead = Some(format!("{key} in {}", known.board));
    told.facts.push(fields::status_pill(known.status.as_ref(), false, &c));
    told.facts.push(row().gap(px(4.)).child(fields::priority_icon(&t.priority, &c)).child(crate::tools::capital(&t.priority)).into_any_element());
    if let Some(who) = &t.assignee {
        told.facts.push(row().gap(px(4.)).child(fields::avatar(Some(who), 16., &c)).child(who.clone()).into_any_element());
    }
    told.facts.extend(fields::due_chip(t, crate::board::model::today(), &c).map(IntoElement::into_any_element));
    let (done, all, _) = t.progress();
    if all > 0 {
        told.facts.push(fact(i!("list-checks"), format!("{done} of {all}"), cx));
    }
    let labels = t.labels.iter().take(4).map(|l| fields::chip(l.clone(), &c).into_any_element());
    told.facts.extend(labels);
    // What the agent was told is the record; the board may have moved on since.
    if !as_sent(told, scope.sent.tasks.get(key)) {
        told.body = t.description.clone().filter(|d| !d.trim().is_empty()).map(Body::Words);
    }
}

fn project(told: &mut Told, id: &str, cx: &App) {
    let shared = store(cx);
    let store = shared.read(cx);
    let Some(p) = store.project(id) else { return };
    told.lead = Some(p.cwd.clone());
    told.copy = Some(("Copy path", p.cwd.clone()));
    let threads: Vec<_> = store.sessions.iter().filter(|s| s.project_id == id && s.is_listed() && s.deleted_at.is_none()).collect();
    if !threads.is_empty() {
        told.facts.push(fact(i!("messages-square"), ui::plural(threads.len(), "thread"), cx));
    }
    if let Some(at) = threads.iter().map(|s| s.activity_at()).max() {
        told.facts.push(fact(i!("clock"), format!("Last used {}", ago(at)), cx));
    }
    told.body = p.description.clone().filter(|d| !d.trim().is_empty()).map(Body::Words);
}

fn ago(at: i64) -> String {
    let age = ui::time::age(at);
    match age.as_str() {
        "now" => "just now".into(),
        // Past a week it is a date.
        _ if age.ends_with(['m', 'h', 'd']) => format!("{age} ago"),
        _ => age,
    }
}

fn conversation(told: &mut Told, r: &str, scope: &Scope, cx: &App) {
    let (id, turn) = thread_ref(r);
    if let Some(s) = thread(id, cx) {
        let shared = store(cx);
        let store = shared.read(cx);
        told.lead = store.project(&s.project_id).map(|p| p.name.clone());
        let doing = if s.waiting { Some((i!("circle-question-mark"), "Needs you")) } else if s.prompt_active { Some((i!("circle-dot"), "Running")) } else if s.background_active { Some((i!("circle"), "Working in the background")) } else { None };
        told.facts.extend(doing.map(|(glyph, words)| fact(glyph, words, cx)));
        if let Some(agent) = store.agent(&s.agent_id) {
            told.facts.push(fact(i!("bot"), agent.name.clone(), cx));
        }
        let model = store.model_label(&s);
        if !model.is_empty() {
            told.facts.push(fact(i!("cpu"), model, cx));
        }
        told.facts.push(fact(i!("clock"), ago(s.activity_at()), cx));
        if s.deleted_at.is_some() {
            told.note = Some("This thread is in Trash.".into());
        }
    }
    told.facts.extend(turn.map(|n| fact(i!("corner-down-right"), format!("Turn {n} only"), cx)));
    as_sent(told, scope.sent.mentions.get(&format!("thread:{r}")));
}

fn mention(told: &mut Told, kind: &'static super::Kind, r: &str, scope: &Scope, cx: &App) {
    told.lead = Some(r.to_string());
    told.facts.push(fact(kind.glyph, kind.hint, cx));
    told.copy = Some(("Copy", r.to_string()));
    if as_sent(told, scope.sent.mentions.get(&format!("{}:{r}", kind.name))) || kind.name == "mcp" {
        return;
    }
    let Some(project) = scope.project(cx) else { return };
    let path = format!("/api/projects/{}/mentions/search?kind={}&q={}&session={}", project.id, kind.name, net::encode(r), net::encode(&scope.thread));
    match ask(&path, cx) {
        Answer::Here(found) => {
            let Some(row) = found["matches"].as_array().and_then(|all| all.iter().find(|m| m["ref"] == r)) else { return };
            let said = |key: &str| row[key].as_str().filter(|t| !t.is_empty());
            told.title = said("label").map(str::to_string);
            told.facts.extend(said("aside").map(|t| fact(i!("info"), t.to_string(), cx)));
            told.body = said("description").map(|t| Body::Words(t.to_string()));
        }
        Answer::Waiting => told.body = Some(Body::Waiting),
        Answer::Failed(error) => told.note = Some(error),
    }
}

fn parked(told: &mut Told, quote: bool, n: usize, scope: &Scope, composing: bool, cx: &App) {
    let Some(body) = scope.sent.body(quote, n) else {
        told.note = Some("Its text is no longer on this device.".into());
        return;
    };
    let (lines, chars) = (body.split('\n').count(), body.chars().count());
    told.title = Some(if quote { "Quote".into() } else { format!("Pasted text #{n}") });
    told.facts.push(fact(i!("list-ordered"), ui::plural(lines, "line"), cx));
    told.facts.push(fact(i!("type"), format!("{chars} characters, about {} tokens", ui::tokens((chars as i64 + 3) / 4)), cx));
    if composing && !quote {
        told.caption = Some("Sent where the chip stands".into());
    }
    told.body = Some(if !quote && reads_as_markdown(body) { Body::Words(body.into()) } else { Body::Raw(body.into()) });
    told.copy = Some(("Copy text", body.to_string()));
}

fn told(held: &Held, cx: &App) -> Told {
    let mut told = Told::default();
    let scope = &held.scope;
    match &held.chip {
        Chip::Link(url) => link(&mut told, url, cx),
        Chip::Path(path) => match place(&held.chip, scope, cx) {
            Some(crate::route::Route::Project(id)) => project(&mut told, &id, cx),
            _ => file(&mut told, path, None, scope, cx),
        },
        Chip::Lines { path, from, to } => file(&mut told, path, Some((*from, *to)), scope, cx),
        Chip::Task(key) => task(&mut told, key, scope, cx),
        Chip::Kind(kind, r) if kind.name == "thread" => conversation(&mut told, r, scope, cx),
        Chip::Kind(kind, r) => mention(&mut told, kind, r, scope, cx),
        Chip::Parked { quote, n } => parked(&mut told, *quote, *n, scope, !held.hands.is_empty(), cx),
    }
    told
}

/// What a press on the chip itself does, in words.
fn verb(chip: &Chip) -> (&'static str, Glyph) {
    match chip {
        Chip::Link(_) => ("Open link", i!("external-link")),
        Chip::Path(_) | Chip::Lines { .. } => ("Open", i!("arrow-up-right")),
        Chip::Task(_) => ("Open task", i!("arrow-up-right")),
        Chip::Kind(kind, _) if kind.name == "git" => ("Open changes", i!("arrow-up-right")),
        _ => ("Open thread", i!("arrow-up-right")),
    }
}

impl Render for Card {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let held = &self.held;
        let Face { mark, glyph, label, tone, .. } = face(&held.chip, held.label.as_deref(), false, &held.scope, cx);
        let told = told(held, cx);
        let hangs = self.hangs;
        let title = told.title.unwrap_or(label);
        let lead = told.lead.filter(|l| *l != title);
        let tall = if hangs { 210. } else { (f32::from(window.viewport_size().height) / theme::scale() * 0.6).min(560.) };
        let ground = |child: AnyElement| div().w_full().rounded(px(9.)).bg(c.well).overflow_hidden().child(ui::scroller("chip-body", div().px(px(11.)).py(px(9.)).child(child)).tall(tall).wraps(true));
        let body = told.body.map(|body| match body {
            Body::Words(text) => ground(prose("chip-words", text, false, cx).text_size(px(13.)).line_height(px(20.)).into_any_element()),
            Body::Raw(text) => ground(div().font_family(MONO).text_size(px(12.)).line_height(px(18.)).text_color(ui::blend(c.muted_fg, c.foreground, 0.5)).child(text).into_any_element()),
            // Its own ground is the one of the block.
            Body::Code { text, language } => {
                let most = text.split(|ch| ch != '`').map(str::len).max().unwrap_or(0);
                let fence = "`".repeat(3.max(most + 1));
                div().w_full().rounded(px(9.)).overflow_hidden().child(ui::scroller("chip-code", prose("chip-lines", format!("{fence}{language}\n{text}\n{fence}"), false, cx)).tall(tall).wraps(true))
            }
            Body::Waiting => col().gap(px(7.)).py(px(3.)).child(ui::skeleton("chip-wait-1", 250., 11., &c)).child(ui::skeleton("chip-wait-2", 170., 11., &c)),
        });
        let mut keys: Vec<AnyElement> = Vec::new();
        let mut add = |label: &'static str, glyph: Glyph, act: Act| {
            keys.push(
                button(SharedString::from(format!("chip-{label}")), label)
                    .look(Look::Ghost)
                    .dim(Dim::Xs)
                    .glyph(glyph)
                    .on_click(move |_, window, cx| {
                        cx.stop_propagation();
                        if !hangs {
                            crate::float::close(window, cx);
                        }
                        act(window, cx)
                    })
                    .into_any_element(),
            )
        };
        let open: Option<Act> = match (&held.chip, place(&held.chip, &held.scope, cx)) {
            (Chip::Link(url), _) => {
                let url = url.clone();
                Some(Rc::new(move |_, cx| cx.open_url(&url)))
            }
            (_, Some(place)) => Some(Rc::new(move |window, cx| super::go(place.clone(), window, cx))),
            _ => None,
        };
        if let Some(open) = open {
            let (label, glyph) = verb(&held.chip);
            add(label, glyph, open);
        }
        if let Some((label, text)) = told.copy {
            add(label, i!("copy"), Rc::new(move |_, cx| cx.write_to_clipboard(ClipboardItem::new_string(text.clone()))));
        }
        for hand in held.hands.clone() {
            add(hand.label, hand.glyph, hand.act);
        }
        let own = col()
            .id("chip-card")
            .debug_selector(|| "chip-card".into())
            .relative()
            .w(px(if hangs { 348. } else { 520. }))
            .max_w_full()
            .p(px(12.))
            .gap(px(10.))
            .font(theme::face())
            .text_size(px(13.))
            .line_height(px(18.))
            .text_color(c.foreground)
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap(px(10.))
                    .child(row().flex_shrink_0().justify_center().size(px(32.)).rounded(px(9.)).bg(tone.opacity(if c.dark { 0.2 } else { 0.12 })).child(mark.draw(glyph, 17., tone, cx)))
                    .child(
                        col()
                            .flex_1()
                            .min_w_0()
                            .child(div().w_full().line_clamp(2).font_weight(FontWeight::SEMIBOLD).text_size(px(13.5)).child(title))
                            .when_some(lead, |d, lead| d.child(div().w_full().line_clamp(if hangs { 2 } else { 6 }).text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).child(lead))),
                    ),
            )
            .when(!told.facts.is_empty(), |d| d.child(row().flex_wrap().gap_x(px(12.)).gap_y(px(6.)).text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).children(told.facts)))
            .when_some(told.note, |d, note| d.child(div().flex().items_start().gap(px(6.)).text_size(px(12.)).line_height(px(17.)).text_color(c.warning).child(div().pt(px(2.)).child(icon(i!("triangle-alert"), 12., c.warning))).child(div().flex_1().min_w_0().child(note))))
            .when_some(body, |d, body| d.child(col().gap(px(5.)).children(told.caption.map(|t| div().text_size(px(12.)).text_color(c.muted_fg).child(t))).child(body)))
            .when(!keys.is_empty(), |d| d.child(row().flex_wrap().gap(px(2.)).mx(px(-4.)).mb(px(-4.)).children(keys)));
        if !hangs {
            return own.into_any_element();
        }
        let own = own.rounded(px(14.)).border_1().border_color(c.rim).bg(c.popover).shadow(ui::shadow_float(&c));
        div().pt(px(6.)).child(ui::arrive("chip-came", 0., own)).into_any_element()
    }
}
