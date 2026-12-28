//! A step in the project's browser: what was done and where the page ended up, the page as it was read,
//! and the picture that was taken. A port of client/src/components/tool-views/browser.tsx.

use super::{code_pane, failure, media, name, part, web::{link, smart, waiting}, worded};
use crate::{
    i,
    theme::{Colors, MONO, colors, px},
    tools::{self, Browser, ToolRef},
    ui::{self, Dim, Look, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

/// How much of a page's tree shows before the rest is asked for.
const PEEK: usize = 12;

fn address(id: SharedString, url: &str, c: &Colors) -> AnyElement {
    let words = tools::display_url(url);
    if url.starts_with("http") { link(id, &words, url).font_family(MONO).text_size(px(12.)).text_color(c.primary).into_any_element() } else { div().min_w_0().truncate().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(words).into_any_element() }
}

/// What the answer said, unless it only said that it worked.
fn news(call: &Browser) -> Option<String> {
    let head = call.head.as_deref()?;
    let fine = head.ends_with(" done") || head == "navigated" || head.starts_with("Successfully ") || head.strip_prefix("status 2").is_some_and(|n| n.len() == 2);
    (!fine).then(|| head.to_string())
}

fn line(id: &str, call: &Browser, named: Option<&str>, c: &Colors) -> AnyElement {
    let base = worded(row()).flex_wrap().w_full().min_w_0().gap_x(px(6.)).gap_y(px(4.)).child(icon(i!("globe"), 14., c.muted_fg));
    let mono = |text: String, tone: Hsla| div().min_w_0().font_family(MONO).text_size(px(12.)).text_color(tone).child(text);
    let Some(tab) = call.tab.as_ref().filter(|_| !call.acts()) else {
        let target = named.map(str::to_string).or_else(|| call.target().map(|id| format!("[{id}]")));
        let went = call.tab.as_ref().map(|t| t.url.clone());
        let arrow = went.is_some();
        return base
            .child(div().flex_shrink_0().child(call.verb().to_string()))
            .children(target.map(|t| mono(t, c.foreground)))
            .children(call.input().map(|t| mono(t, c.muted_fg)))
            .when(arrow, |d| d.child(icon(i!("chevron-right"), 12., c.muted_fg)))
            .children(went.or_else(|| tools::text_of(&call.args["url"])).map(|url| address(name(id, "address"), &url, c)))
            .children(news(call).map(|t| div().min_w_0().text_color(if call.failed { c.destructive } else { c.muted_fg }).child(t)))
            .into_any_element();
    };
    base.child(address(name(id, "address"), &tab.url, c)).when(!tab.title.is_empty(), |d| d.child(div().min_w_0().truncate().text_color(c.muted_fg).child(tab.title.clone()))).into_any_element()
}

/// `named` is the element the call was about, as the page it was read from calls it.
pub fn draw(id: &str, tool: &ToolRef, named: Option<&str>, window: &mut Window, cx: &mut App) -> AnyElement {
    let Some(call) = tools::browser(tool) else { return Empty.into_any_element() };
    let c = colors(cx);
    let picture = tools::media(tool).into_iter().find(|b| b["type"] == "image").and_then(|b| media::picture(id, "Screenshot", b, 384., window, cx));
    let blank = call.text.trim().is_empty() && picture.is_none();
    let only_words = call.snapshot.is_empty() && picture.is_none() && call.tab.is_none();
    let snapshot = (!call.snapshot.is_empty()).then(|| {
        let open = window.use_keyed_state(name(id, "tree-open"), cx, |_, _| false);
        let all = *open.read(cx);
        let count = call.snapshot.len();
        let shown = if all { count } else { count.min(PEEK) };
        part(
            format!("Snapshot \u{b7} {}", ui::plural(count, "node")),
            c.muted_fg,
            col().w_full().gap(px(4.)).child(code_pane(name(id, "tree"), call.snapshot[..shown].join("\n"), &c)).when(count > PEEK, |d| {
                d.child(row().child(ui::button(name(id, "tree-more"), if all { "Fold the snapshot".to_string() } else { format!("Show {} more lines", count - PEEK) }).look(Look::Ghost).dim(Dim::Xs).on_click(move |_, _, cx| open.update(cx, |open, cx| {
                    *open = !*open;
                    cx.notify();
                }))))
            }),
        )
    });
    let words = if !only_words || blank {
        None
    } else if call.failed {
        Some(failure(name(id, "error"), call.text.clone(), &c).into_any_element())
    } else if call.acts() && news(&call).is_none() {
        // The line has said it already.
        None
    } else {
        smart(id, &call.text, window, cx)
    };
    col()
        .w_full()
        .gap(px(8.))
        .when(call.acts() || call.tab.is_some(), |d| d.child(line(id, &call, named, &c)))
        .children(picture)
        .children(snapshot)
        .children(words)
        .when(blank && tool.active(), |d| d.child(waiting(id, &c)))
        .into_any_element()
}
