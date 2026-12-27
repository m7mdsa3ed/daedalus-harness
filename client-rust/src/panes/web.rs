//! What a search of the web found and what a page said, and the sites of both on the step's own line.
//! A port of client/src/components/tool-views/web.tsx.

use super::{TALL, code_pane, failure, name, part, reading, tag, whole, worded};
use crate::theme::px;
use crate::{
    i,
    steps::{gives_way, reach},
    theme::{Colors, MONO, colors},
    tools::{self, Hit, ToolRef, Web},
    ui::{self, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{
    hash::{DefaultHasher, Hash as _, Hasher as _},
    rc::Rc,
};

/// How many sites a line shows before the others are only counted.
const SITES: usize = 6;

/// The call as it was read last. A line is drawn far more often than its answer changes.
fn read(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> Rc<Web> {
    let mut hash = DefaultHasher::new();
    (&tool.name, &tool.title, &tool.kind, &tool.raw_input, &tool.raw_output, &tool.content, &tool.meta).hash(&mut hash);
    let now = hash.finish();
    let held = window.use_keyed_state(name(id, "web"), cx, |_, _| (0u64, Rc::<Web>::default()));
    if held.read(cx).0 != now {
        let fresh = Rc::new(tools::read_web(tool));
        held.update(cx, |held, _| *held = (now, fresh));
    }
    held.read(cx).1.clone()
}

/// A site's icon, from the service the web client asks.
fn face(url: &str, size: f32, cx: &App, instead: impl FnOnce() -> AnyElement) -> AnyElement {
    let site = tools::site(url);
    let address = if site.is_empty() { String::new() } else { format!("https://www.google.com/s2/favicons?domain={}&sz=32", crate::net::encode(&site)) };
    ui::picture(&address, size, false, cx, instead)
}

fn favicon(url: &str, size: f32, c: &Colors, cx: &App) -> AnyElement {
    face(url, size, cx, || icon(i!("globe"), size, c.muted_fg).into_any_element())
}

/// Words that open a page.
pub(super) fn link(id: SharedString, words: &str, url: &str) -> Stateful<Div> {
    let (to, tip) = (url.to_string(), url.to_string());
    let words = div().id(id).min_w_0().max_w_full().truncate().cursor_pointer().hover(|s| s.underline()).tooltip(ui::tip_of(tip)).child(words.to_string());
    // Words that are cut off at their sides have no room for a ring.
    words.tab_index(0).focus_visible(|s| s.underline()).on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default()).on_click(move |_, _, cx| {
        cx.stop_propagation();
        if to.starts_with("http") {
            cx.open_url(&to);
        }
    })
}

/// The pages behind a step, one face for each site, whether or not the step is open.
pub fn sites(id: &str, tool: &ToolRef, rtl: bool, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    tools::web(tool)?;
    let web = read(id, tool, window, cx);
    let pages: Vec<(&str, &str)> = match (&web.page, &web.search) {
        (Some(page), _) => vec![(page.url.as_str(), page.prompt.as_deref().unwrap_or_default())],
        (None, Some(search)) => search.hits.iter().map(|h| (h.url.as_str(), h.title.as_str())).collect(),
        _ => Vec::new(),
    };
    let mut hosts: Vec<(String, &str, &str)> = Vec::new();
    for (url, title) in &pages {
        let host = Some(tools::site(url)).filter(|h| !h.is_empty()).unwrap_or_else(|| url.to_string());
        if !hosts.iter().any(|(known, ..)| *known == host) {
            hosts.push((host, url, title));
        }
    }
    let first = hosts.first()?.0.clone();
    let c = colors(cx);
    let all = window.use_keyed_state(name(id, "all-sites"), cx, |_, _| false);
    let shown = if *all.read(cx) { hosts.len() } else { hosts.len().min(SITES) };
    let disc = |n: usize| row().justify_center().flex_shrink_0().size(px(20.)).rounded_full().cursor_pointer().shadow(vec![BoxShadow::new(px(0.), px(0.), c.card).spread_radius(px(2.))]).when(n > 0, |d| if rtl { d.mr(px(-6.)) } else { d.ml(px(-6.)) });
    let faces: Vec<AnyElement> = hosts[..shown].iter().enumerate().map(|(n, (host, url, title))| {
        let to = url.to_string();
        let letter = host.chars().next().unwrap_or('?').to_uppercase().to_string();
        disc(n)
            .id(name(id, &format!("site-{n}")))
            .debug_selector(|| format!("site-{id}-{n}"))
            .bg(c.background)
            .border_1()
            .border_color(c.border)
            .tooltip(ui::tip_of(if title.is_empty() { host.clone() } else { format!("{host}\n{title}") }))
            .child(face(url, 14., cx, || div().text_size(px(10.)).line_height(px(14.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(letter).into_any_element()))
            .map(|d| reach(d, &c))
            .on_click(move |_, _, cx| {
                cx.stop_propagation();
                cx.open_url(&to);
            })
            .into_any_element()
    }).collect();
    let rest = (hosts.len() > shown).then(|| {
        let names: Vec<&str> = hosts[shown..].iter().map(|(host, ..)| host.as_str()).collect();
        disc(shown).id(name(id, "more-sites")).debug_selector(|| format!("more-sites-{id}")).bg(c.muted).text_size(px(10.)).text_color(c.muted_fg).hover(|s| s.text_color(c.foreground)).tooltip(ui::tip_of(names.join("\n"))).child(format!("+{}", names.len())).map(|d| reach(d, &c)).on_click(move |e, window, cx| {
            cx.stop_propagation();
            gives_way(e, window, cx);
            all.update(cx, |all, cx| {
                *all = true;
                cx.notify();
            })
        })
    });
    let words = if web.page.is_some() { first } else { format!("{} \u{b7} {}", ui::plural(pages.len(), "result"), ui::plural(hosts.len(), "site")) };
    Some(
        row()
            .debug_selector(|| format!("sites-{id}"))
            .when(rtl, |d| d.flex_row_reverse())
            .min_w_0()
            .gap(px(8.))
            .child(row().when(rtl, |d| d.flex_row_reverse()).flex_shrink_0().children(faces).children(rest))
            .child(div().min_w_0().truncate().text_size(px(12.)).line_height(px(20.)).text_color(c.muted_fg).child(words))
            .into_any_element(),
    )
}

/// Markdown in a box of its own.
pub(super) fn page(id: SharedString, text: String, cx: &App) -> AnyElement {
    let words = reading(name(&id, "words"), text, cx);
    div().w_full().rounded(px(9.)).bg(colors(cx).muted).overflow_hidden().child(ui::scroller(id, div().px(px(12.)).py(px(8.)).child(words)).tall(TALL).wraps(true)).into_any_element()
}

fn is_markdown(text: &str) -> bool {
    static MARKS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"(?:^|\n)\s*(?:#{1,6} |[-*+] |\d+\. |> |\|)|\*\*|```").expect("a pattern"));
    MARKS.is_match(text)
}

/// An answer of no known shape: data as data, markdown as markdown, and anything else as it was written.
pub(super) fn smart(id: &str, text: &str, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let data = trimmed.starts_with(['{', '[']).then(|| serde_json::from_str::<serde_json::Value>(trimmed).ok()).flatten().map(|v| tools::pretty(&v));
    let marked = data.is_none() && is_markdown(trimmed);
    let (shown, more) = whole(id, data.unwrap_or_else(|| trimmed.into()), window, cx);
    let c = colors(cx);
    let body = if marked { page(name(id, "page"), shown, cx) } else { code_pane(name(id, "out"), shown, &c).into_any_element() };
    Some(col().w_full().child(body).children(more).into_any_element())
}

pub(super) fn waiting(id: &str, c: &Colors) -> Div {
    col().w_full().py(px(4.)).gap(px(6.)).child(ui::skeleton(name(id, "wait-one"), 280., 12., c)).child(ui::skeleton(name(id, "wait-two"), 190., 12., c))
}

fn result(id: SharedString, n: usize, hit: &Hit, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let open = window.use_keyed_state(name(&id, "open"), cx, |_, _| false);
    let all = *open.read(cx);
    col()
        .w_full()
        .min_w_0()
        .gap(px(4.))
        .px(px(12.))
        .py(px(8.))
        .when(n > 0, |d| d.border_t_1().border_color(c.border))
        .child(row().min_w_0().gap(px(4.)).text_size(px(12.)).line_height(px(20.)).text_color(c.muted_fg).child(favicon(&hit.url, 12., c, cx)).child(div().min_w_0().truncate().child(tools::site(&hit.url))))
        .child(worded(div()).flex().w_full().min_w_0().font_weight(FontWeight::MEDIUM).text_color(c.foreground).child(link(name(&id, "title"), &hit.title, &hit.url)))
        .children(hit.snippet.clone().map(|snippet| {
            div()
                .id(name(&id, "snippet"))
                .debug_selector(|| format!("snippet-{id}"))
                .w_full()
                .cursor_pointer()
                .text_size(px(12.))
                .line_height(px(16.))
                .text_color(c.muted_fg)
                .when(!all, |d| d.line_clamp(3).text_ellipsis())
                .child(snippet)
                .map(|d| reach(d, c))
                .on_click(move |_, _, cx| open.update(cx, |open, cx| {
                    *open = !*open;
                    cx.notify();
                }))
        }))
        .into_any_element()
}

/// A search of the web: what was asked, and what it found as pages to open.
pub fn search(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> AnyElement {
    let web = read(id, tool, window, cx);
    let Some(call) = &web.search else { return Empty.into_any_element() };
    let c = colors(cx);
    let quiet = |text: String| div().flex_shrink_0().text_color(c.muted_fg).child(text);
    let head = worded(row())
        .flex_wrap()
        .w_full()
        .gap_x(px(8.))
        .gap_y(px(4.))
        .child(icon(i!("globe"), 14., c.muted_fg))
        .children(call.query.as_ref().map(|q| div().min_w_0().child(format!("\u{201c}{q}\u{201d}"))))
        .children(call.pattern.as_ref().map(|p| div().min_w_0().font_family(MONO).text_size(px(12.)).child(p.clone())))
        .children(call.url.as_ref().map(|url| link(name(id, "address"), url, url).font_family(MONO).text_size(px(12.)).text_color(c.primary)))
        .children(call.action.as_ref().filter(|a| *a != "search").map(|a| quiet(tools::words(a).to_lowercase())))
        .when(!call.hits.is_empty(), |d| d.child(quiet(ui::plural(call.hits.len(), "result")).ml_auto()));
    let blocked = |d: &String| tag(format!("\u{2212}{d}"), &c).border_color(transparent_black()).bg(c.destructive.opacity(0.1)).text_color(c.destructive);
    let domains: Vec<Div> = call.allowed.iter().map(|d| tag(d.clone(), &c)).chain(call.blocked.iter().map(blocked)).collect();
    let body = if !call.hits.is_empty() {
        let hits: Vec<AnyElement> = call.hits.iter().enumerate().map(|(n, hit)| result(name(id, &format!("hit-{n}")), n, hit, &c, window, cx)).collect();
        let found = div().w_full().rounded(px(9.)).bg(c.muted).overflow_hidden().child(ui::scroller(name(id, "hits"), col().w_full().children(hits)).tall(TALL).wraps(true));
        Some(col().w_full().gap(px(8.)).child(found).children(call.summary.clone().map(|text| part("Summary", c.muted_fg, page(name(id, "summary"), text, cx)))).into_any_element())
    } else if tool.failed() || call.error.is_some() {
        Some(call.error.as_deref().unwrap_or(&call.text)).filter(|t| !t.trim().is_empty()).map(|text| failure(name(id, "error"), text.to_string(), &c).into_any_element())
    } else if call.text.trim().is_empty() {
        tool.active().then(|| waiting(id, &c).into_any_element())
    } else {
        smart(id, &call.text, window, cx)
    };
    col().w_full().gap(px(8.)).child(head).when(!domains.is_empty(), |d| d.child(row().flex_wrap().gap(px(4.)).children(domains))).children(body).into_any_element()
}

/// A page read off the web: its address, and what it says.
pub fn fetch(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> AnyElement {
    let web = read(id, tool, window, cx);
    let Some(call) = &web.page else { return Empty.into_any_element() };
    let c = colors(cx);
    let failed = tool.failed() || tools::is_error(&call.text);
    let long = call.text.chars().count();
    let size = if long >= 1_000 { format!("{}k", (long + 500) / 1_000) } else { long.to_string() };
    let head = worded(row())
        .w_full()
        .min_w_0()
        .gap(px(8.))
        .child(favicon(&call.url, 14., &c, cx))
        .child(div().flex_shrink_0().text_color(c.muted_fg).child(tools::site(&call.url)))
        .child(div().flex().flex_1().min_w_0().child(link(name(id, "address"), &call.url, &call.url).font_family(MONO).text_size(px(12.)).text_color(c.primary)))
        .when(long > 0 && !failed, |d| d.child(div().flex_shrink_0().text_color(c.muted_fg).child(format!("{size} chars{}", if call.cut { "+" } else { "" }))));
    let body = if call.text.trim().is_empty() {
        tool.active().then(|| waiting(id, &c).into_any_element())
    } else if failed {
        Some(failure(name(id, "error"), call.text.clone(), &c).into_any_element())
    } else {
        let (shown, more) = whole(id, call.text.clone(), window, cx);
        Some(col().w_full().child(page(name(id, "page"), shown, cx)).children(more).into_any_element())
    };
    col().w_full().gap(px(8.)).child(head).children(call.prompt.clone().map(|asked| part("Asked", c.muted_fg, worded(div()).w_full().child(asked)))).children(body).into_any_element()
}

/// A fetch of something that is not a page on the web.
pub fn plain_fetch(id: &str, tool: &ToolRef, output: &str, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let url = tools::text_of(&tool.raw_input["url"]);
    let query = ["query", "prompt"].iter().find_map(|k| tools::text_of(&tool.raw_input[*k])).filter(|_| url.is_none());
    let body = if output.trim().is_empty() {
        tool.active().then(|| waiting(id, &c).into_any_element())
    } else if tool.failed() {
        Some(failure(name(id, "error"), output.to_string(), &c).into_any_element())
    } else {
        smart(id, output, window, cx)
    };
    col()
        .w_full()
        .gap(px(8.))
        .children(url.map(|url| row().min_w_0().gap(px(4.)).text_size(px(12.)).line_height(px(20.)).child(icon(i!("globe"), 12., c.primary)).child(div().min_w_0().font_family(MONO).text_color(c.primary).child(url))))
        .children(query.map(|q| div().text_size(px(12.)).text_color(c.muted_fg).child(format!("\u{201c}{q}\u{201d}"))))
        .children(body)
        .into_any_element()
}
