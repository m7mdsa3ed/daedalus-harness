//! A program an agent ran, and what came of it: in its step, and on a sheet over the page.

use super::{LINE, TALL, highlighted, json, name, whole};
use crate::{
    fold::Item,
    i,
    live::LiveThread,
    sheet,
    steps::spent,
    theme::{Colors, MONO, colors, px},
    tools,
    ui::{self, Dim, Look, col, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;

/// A line longer than this may not fit, so there is a key that breaks it.
const LONG: usize = 40;

/// The strings of an answer that have lines of their own, by their name, and the rest of it. As data
/// such a string is one endless line with its breaks spelled out.
fn texts(value: Value) -> (Vec<(String, String)>, Option<Value>) {
    let lines = |v: &Value| v.as_str().is_some_and(|s| s.trim_end().contains('\n'));
    match value {
        Value::String(text) => (vec![(String::new(), text)], None),
        Value::Object(map) => {
            let (long, rest): (Vec<_>, Vec<_>) = map.into_iter().partition(|(_, v)| lines(v));
            let long = long.into_iter().map(|(k, v)| (k, tools::stringify(&v))).collect::<Vec<_>>();
            let rest = (long.is_empty() || !rest.is_empty()).then(|| Value::Object(rest.into_iter().collect()));
            (long, rest)
        }
        // Taken out one by one, the others would change their numbers.
        Value::Array(list) if list.iter().all(Value::is_string) && list.iter().any(lines) => (list.iter().enumerate().map(|(n, v)| (format!("[{n}]"), tools::stringify(v))).collect(), None),
        other => (Vec::new(), Some(other)),
    }
}

/// The line over a box: what is in it, how much, and the keys for it.
fn head(id: &str, label: AnyElement, fact: String, wraps: Option<Entity<bool>>, copy: String, c: &Colors, cx: &App) -> Div {
    let dim = if ui::narrow() { Dim::Sm } else { Dim::Xs };
    row()
        .w_full()
        .gap(px(6.))
        .text_size(px(12.))
        .line_height(px(16.))
        .child(div().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(label))
        .child(div().flex_1().min_w_0().truncate().text_color(c.muted_fg).child(fact))
        .children(wraps.map(|wraps| {
            let on = *wraps.read(cx);
            key(name(id, "wrap-key"), i!("text-wrap"), if on { "Don't wrap lines" } else { "Wrap long lines" }).dim(dim).look(if on { Look::Secondary } else { Look::Ghost }).on_click(move |_, _, cx| {
                wraps.update(cx, |on, cx| {
                    *on = !*on;
                    cx.notify();
                })
            })
        }))
        .child(key(name(id, "copy"), i!("copy"), "Copy").dim(dim).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))))
}

/// Text under its name. `most` is how tall it may be before it scrolls inside itself.
#[allow(clippy::too_many_arguments)]
fn block(id: &str, label: AnyElement, text: &str, language: &str, bad: bool, most: Option<f32>, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let text = text.trim_end();
    let wraps = window.use_keyed_state(name(id, "wrap"), cx, |_, _| ui::narrow() || ui::wraps());
    let wrap = *wraps.read(cx);
    let long = text.lines().any(|l| l.chars().count() > LONG);
    let count = text.lines().count();
    let (shown, more) = whole(id, text.to_string(), window, cx);
    let body = if bad {
        div().font_family(MONO).text_size(px(12.)).line_height(px(LINE)).text_color(c.destructive).when(!wrap, |d| d.whitespace_nowrap()).child(shown).into_any_element()
    } else {
        highlighted(name(id, "text"), &shown, language, wrap).into_any_element()
    };
    let fact = if count > 1 { ui::plural(count, "line") } else { String::new() };
    col()
        .w_full()
        .gap(px(4.))
        .child(head(id, label, fact, long.then_some(wraps), text.to_string(), &c, cx))
        .child(
            div()
                .w_full()
                .rounded(px(9.))
                .bg(if bad { c.destructive.opacity(0.1) } else { c.muted })
                .overflow_hidden()
                .child(ui::scroller(name(id, "box"), div().px(px(12.)).py(px(8.)).child(body)).when_some(most, |s, most| s.tall(most)).wraps(wrap))
                .children(more),
        )
        .into_any_element()
}

/// A program, and what it gave back.
#[allow(clippy::too_many_arguments)]
pub fn draw(id: &str, code: &str, output: &str, failed: bool, active: bool, most: Option<f32>, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let part = |part: &str| format!("{id}-{part}");
    let named = |label: &'static str, tone: Hsla| div().text_color(tone).child(label).into_any_element();
    let (answer, console) = output.rsplit_once("\n\nconsole:\n").map_or((output, None), |(a, b)| (a, Some(b)));
    let stopped = answer.starts_with("[script ") || answer.starts_with("[the script sandbox");
    let bad = failed || stopped || answer.starts_with("The script threw:");
    let mut out = vec![block(&part("source"), named("Code", c.foreground), code, "javascript", false, most, window, cx)];
    if answer.trim().is_empty() {
        out.push(div().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(if active { "Running\u{2026}" } else { "No output." }).into_any_element());
    } else if bad {
        out.push(block(&part("answer"), named(if stopped { "Stopped" } else { "Threw" }, c.destructive), answer, "text", true, most, window, cx));
    } else {
        let given = serde_json::from_str::<Value>(answer).unwrap_or_else(|_| Value::String(answer.into()));
        match given {
            Value::Object(_) | Value::Array(_) => {
                let all = tools::pretty(&given);
                let (long, rest) = texts(given);
                let rest = rest.map(|v| json::plain(&part("answer"), &v, 2, 12., most, window, cx));
                let long: Vec<AnyElement> = long
                    .into_iter()
                    .enumerate()
                    .map(|(n, (label, text))| block(&part(&format!("answer-{n}")), div().font_family(MONO).text_color(c.muted_fg).child(label).into_any_element(), &text, "text", false, most, window, cx))
                    .collect();
                out.push(col().w_full().gap(px(4.)).child(head(&part("all"), named("Returned", c.foreground), String::new(), None, all, &c, cx)).child(col().w_full().gap(px(8.)).children(rest).children(long)).into_any_element());
            }
            other => {
                let text = other.as_str().map_or_else(|| other.to_string(), str::to_string);
                out.push(block(&part("answer"), named("Returned", c.foreground), &text, "text", false, most, window, cx));
            }
        }
    }
    if let Some(lines) = console {
        out.push(block(&part("console"), named("Console", c.foreground), lines, "text", false, most, window, cx));
    }
    col().w_full().gap(px(16.)).children(out).into_any_element()
}

/// The same in a step, where a long part scrolls inside itself.
pub fn step(id: &str, tool: &tools::ToolRef, output: &str, window: &mut Window, cx: &mut App) -> AnyElement {
    draw(id, &tools::stringify(&tool.raw_input["code"]), output, tool.failed(), tool.active(), Some(TALL), window, cx)
}

/// What the sheet says of a script, read once and not in every frame it moves.
#[derive(Default, PartialEq)]
struct Said {
    title: String,
    detail: String,
    code: String,
    output: String,
    failed: bool,
    active: bool,
}

fn read(items: &[Item], id: &str) -> Option<Said> {
    let item = items.iter().find(|i| i.id == id)?;
    let tool = item.tool()?;
    let (mut calls, mut wrong) = (0, 0);
    for call in crate::transcript::calls_of(items, id).filter_map(Item::tool) {
        calls += 1;
        wrong += usize::from(call.failed());
    }
    let about = tool.raw_input["description"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let took = item.started_at.zip(item.ended_at).filter(|_| !tool.active()).map(|(start, end)| spent(end - start));
    let detail = [about.map(|_| "Script".to_string()), (calls > 0).then(|| ui::plural(calls, "call")), (wrong > 0).then(|| format!("{wrong} failed")), took];
    Some(Said {
        title: about.unwrap_or("Script").into(),
        detail: detail.into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} "),
        code: tools::stringify(&tool.raw_input["code"]),
        output: tools::output(tool),
        failed: tool.failed(),
        active: tool.active(),
    })
}

struct Script {
    said: Said,
    sheet: u64,
}

/// Show one over the page. It follows the script for as long as that runs.
pub fn open(thread: &Entity<LiveThread>, id: String, window: &mut Window, cx: &mut App) {
    let Some(said) = read(&thread.read(cx).data.items, &id) else { return };
    let view = cx.new(|cx| {
        cx.observe(thread, move |this: &mut Script, thread, cx| {
            if !this.said.active {
                return;
            }
            if let Some(said) = read(&thread.read(cx).data.items, &id).filter(|said| *said != this.said) {
                this.said = said;
                cx.notify();
            }
        })
        .detach();
        Script { said, sheet: 0 }
    });
    let own = view.downgrade();
    let sheet = sheet::open(720., view.clone().into(), move |window, cx| if let Some(view) = own.upgrade() { sheet::close(view.read(cx).sheet, window, cx) }, window, cx);
    view.update(cx, |v, _| v.sheet = sheet);
}

impl Render for Script {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let said = &self.said;
        let body = div().w_full().px(px(if ui::narrow() { 16. } else { 24. })).pt(px(12.)).pb(px(if ui::narrow() { 16. } else { 24. })).child(draw("script-view", &said.code, &said.output, said.failed, said.active, None, window, cx));
        sheet::frame("script-body", false, sheet::title(said.title.clone(), said.detail.clone(), &c), body, None, &c, window)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    #[test]
    fn a_string_with_lines_is_read_as_text_and_the_rest_as_data() {
        let named = |k: &str, v: &str| (k.to_string(), v.to_string());
        assert_eq!(texts(json!({"b": "## Pages\n1: blank", "n": 2})), (vec![named("b", "## Pages\n1: blank")], Some(json!({"n": 2}))));
        assert_eq!(texts(json!({"b": "one\ntwo"})), (vec![named("b", "one\ntwo")], None));
        assert_eq!(texts(json!({"b": "one line\n"})), (vec![], Some(json!({"b": "one line\n"}))));
        assert_eq!(texts(json!({})), (vec![], Some(json!({}))));
        assert_eq!(texts(json!(["a\nb", "c"])), (vec![named("[0]", "a\nb"), named("[1]", "c")], None));
        assert_eq!(texts(json!(["a\nb", 1])), (vec![], Some(json!(["a\nb", 1]))));
    }

    #[test]
    fn a_script_says_what_it_was_for_and_how_its_calls_went() {
        let call = |id: &str, status: &str, input: Value| Item::new(id, crate::fold::Kind::Tool(crate::fold::Held::new(tools::ToolRef { name: Some("repl".into()), status: status.into(), raw_input: input, ..Default::default() })));
        let mut head = call("s", "completed", json!({"code": "return 1", "description": "Open the page"}));
        (head.started_at, head.ended_at) = (Some(0), Some(500));
        let items = [head, call("s:0", "completed", Value::Null), call("s:1", "failed", Value::Null), call("other", "failed", Value::Null)];
        let said = read(&items, "s").unwrap();
        assert_eq!((said.title.as_str(), said.detail.as_str()), ("Open the page", "Script \u{b7} 2 calls \u{b7} 1 failed \u{b7} 500ms"));
        assert!(read(&items, "gone").is_none());
    }
}
