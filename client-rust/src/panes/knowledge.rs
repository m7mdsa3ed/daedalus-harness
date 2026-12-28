//! What the harness's knowledge server was given and found, drawn as entries: a slip under the folded
//! line, and the whole of each when the step is open.

use super::{TALL, failure, name, reading, web::{page, smart, waiting}, whole, worded};
use crate::theme::px;
use crate::{
    mcp,
    steps::reach,
    theme::{Colors, colors},
    tools::{self, ToolRef, knowledge::{Act, Entry}},
    ui::{self, col, icon, row},
    i,
};
use gpui_kit::{prelude::FluentBuilder as _, *};

/// How many entries a folded line names before the others are only counted.
const NAMED: usize = 4;

fn ink(c: &Colors) -> Hsla {
    mcp::ink(mcp::own_mark("knowledge").map_or(152., |(_, hue)| hue), c)
}

fn quiet(text: impl Into<SharedString>, c: &Colors) -> Div {
    div().w_full().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(text.into())
}

fn tags(tags: &[String], c: &Colors) -> Option<Div> {
    (!tags.is_empty()).then(|| row().flex_wrap().gap(px(4.)).children(tags.iter().map(|t| ui::badge(t.clone(), ink(c).opacity(0.12), ink(c)).max_w(px(160.)))))
}

/// Under the folded line: what was written down, or the names of what was found.
pub fn peek(tool: &ToolRef, rtl: bool, c: &Colors) -> Option<AnyElement> {
    let call = tools::knowledge(tool)?;
    if tool.failed() || tools::knowledge::refused(tool) {
        return None;
    }
    let entries = call.entries(tool);
    if call.act == Act::Add {
        let entry = entries.into_iter().next()?;
        let words = tools::clip(&entry.content.split_whitespace().collect::<Vec<_>>().join(" "), 240);
        let slip = col().w_full().min_w_0().gap(px(4.)).border_color(ink(c).opacity(0.5));
        let slip = if rtl { slip.border_r_2().pr(px(10.)) } else { slip.border_l_2().pl(px(10.)) };
        return Some(slip.when(!words.is_empty(), |d| d.child(quiet(words, c).line_clamp(2).text_ellipsis())).children(tags(&entry.tags, c)).into_any_element());
    }
    let more = entries.len().saturating_sub(NAMED);
    let chips: Vec<Div> = entries.iter().take(NAMED).map(|e| ui::badge(tools::clip(&e.title, 40), ink(c).opacity(0.12), ink(c)).max_w(px(220.))).collect();
    (!chips.is_empty()).then(|| row().when(rtl, |d| d.flex_row_reverse()).flex_wrap().gap(px(4.)).children(chips).when(more > 0, |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(format!("+{more}")))).into_any_element())
}

fn title(entry: &Entry, c: &Colors) -> Div {
    row().w_full().min_w_0().gap(px(8.)).child(icon(i!("book-open"), 14., ink(c))).child(worded(div()).min_w_0().font_weight(FontWeight::MEDIUM).child(entry.title.clone()))
}

/// The words of an entry, cut where they are long.
fn words(id: &str, content: &str, window: &mut Window, cx: &mut App) -> Div {
    let (shown, more) = whole(id, content.into(), window, cx);
    col().w_full().child(reading(name(id, "words"), shown, cx)).children(more)
}

/// One of what was found: its name and the start of it, and all of it when pressed.
fn found(id: SharedString, n: usize, entry: &Entry, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let open = window.use_keyed_state(name(&id, "open"), cx, |_, _| false);
    let all = *open.read(cx);
    let head = col()
        .id(name(&id, "head"))
        .role(Role::Button)
        .aria_label(entry.title.clone())
        .aria_expanded(all)
        .w_full()
        .min_w_0()
        .gap(px(4.))
        .px(px(12.))
        .py(px(8.))
        .cursor_pointer()
        .hover(|s| s.bg(c.hover))
        .child(title(entry, c))
        .when(!all, |d| d.child(quiet(tools::first_line(&entry.content), c).truncate()))
        .children(tags(&entry.tags, c))
        .map(|d| reach(d, c))
        .on_click(move |_, _, cx| open.update(cx, |open, cx| {
            *open = !*open;
            cx.notify();
        }));
    col()
        .w_full()
        .min_w_0()
        .when(n > 0, |d| d.border_t_1().border_color(c.border))
        .child(head)
        .when(all, |d| d.child(div().w_full().px(px(12.)).pb(px(8.)).child(words(&id, &entry.content, window, cx))))
        .into_any_element()
}

pub fn draw(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> AnyElement {
    let Some(call) = tools::knowledge(tool) else { return Empty.into_any_element() };
    let c = colors(cx);
    let answer = tools::whole_reply(tool);
    let failed = answer.failed || tools::knowledge::refused(tool);
    let error = (failed && !answer.text.trim().is_empty()).then(|| failure(name(id, "error"), answer.text.clone(), &c));
    let entries = call.entries(tool);
    let body = match call.act {
        // What did not get written is still worth reading.
        Act::Add => entries.first().map(|entry| {
            let (shown, more) = whole(id, entry.content.clone(), window, cx);
            col()
                .w_full()
                .gap(px(8.))
                .child(title(entry, &c))
                .children(tags(&entry.tags, &c))
                .when(!shown.is_empty(), |d| d.child(page(name(id, "page"), shown, cx)))
                .children(more)
                .into_any_element()
        }),
        _ if failed => None,
        _ if tool.active() && answer.text.trim().is_empty() => Some(waiting(id, &c).into_any_element()),
        Act::Delete => Some(quiet(answer.text.clone(), &c).into_any_element()),
        Act::Search | Act::List if !entries.is_empty() => {
            let lines: Vec<AnyElement> = entries.iter().enumerate().map(|(n, e)| found(name(id, &format!("entry-{n}")), n, e, &c, window, cx)).collect();
            Some(div().w_full().rounded(px(9.)).bg(c.muted).overflow_hidden().child(ui::scroller(name(id, "entries"), col().w_full().children(lines)).tall(TALL).wraps(true)).into_any_element())
        }
        Act::Search | Act::List if call.nothing(&answer.text) => {
            Some(quiet(if call.act == Act::Search { "No entry matched." } else { "Nothing saved yet." }, &c).into_any_element())
        }
        Act::Search | Act::List => smart(id, &answer.text, window, cx),
    };
    col().w_full().gap(px(8.)).children(error).children(body).into_any_element()
}
