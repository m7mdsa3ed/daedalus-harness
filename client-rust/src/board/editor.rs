//! A description. It is read as it will look, and pressed to be written: the words are Markdown, and
//! the keys over them put its marks round whatever is chosen.

use super::{
    fields::stop,
    walk::{Act, Walk},
};
use crate::{
    i,
    store::store,
    theme::{MONO, colors, px},
    transcript::prose,
    ui::{Dim, Glyph, Look, button, col, key, row},
};
use gpui_kit::{
    component::input::{InputEvent, Textarea, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::json;
use std::ops::Range;

/// The words as they are now.
pub struct Edited(pub String);
impl EventEmitter<Edited> for Editor {}

pub struct Editor {
    input: Entity<TextareaState>,
    text: String,
    /// The caret is in it.
    writing: bool,
    /// Kept as Markdown whether or not the caret is in it.
    source: bool,
    drafting: bool,
    /// Said when the assistant may be asked: what the words are about.
    title: Option<String>,
    id: SharedString,
    /// The marks over the words, which are one stop of the Tab key.
    marks: Walk,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Tool {
    /// Round the choice.
    Round(&'static str),
    /// At the head of each of its lines.
    Head(&'static str),
    Numbers,
    Link,
    Fence,
    Rule,
}

/// (what it is, its mark, what it does, whether a narrow panel keeps it in the row)
const TOOLS: [&[(&str, Option<Glyph>, Tool, bool)]; 4] = [
    &[("Heading 1", None, Tool::Head("# "), false), ("Heading 2", None, Tool::Head("## "), false), ("Heading 3", None, Tool::Head("### "), false)],
    &[
        ("Bold", Some(i!("bold")), Tool::Round("**"), true),
        ("Italic", Some(i!("italic")), Tool::Round("*"), true),
        ("Strikethrough", Some(i!("strikethrough")), Tool::Round("~~"), false),
        ("Inline code", Some(i!("code")), Tool::Round("`"), true),
        ("Link", Some(i!("link-2")), Tool::Link, true),
    ],
    &[("Bulleted list", Some(i!("list")), Tool::Head("- "), true), ("Numbered list", Some(i!("list-ordered")), Tool::Numbers, false), ("Task list", Some(i!("list-checks")), Tool::Head("- [ ] "), true)],
    &[("Quote", Some(i!("text-quote")), Tool::Head("> "), false), ("Code block", Some(i!("square-code")), Tool::Fence, false), ("Divider", Some(i!("minus")), Tool::Rule, false)],
];

/// What a line starts with that says what kind of line it is.
fn head_of(line: &str) -> usize {
    let marks = ["- [ ] ", "- [x] ", "### ", "## ", "# ", "- ", "* ", "> "];
    if let Some(mark) = marks.iter().find(|m| line.starts_with(**m)) {
        return mark.len();
    }
    let digits = line.bytes().take_while(u8::is_ascii_digit).count();
    if digits > 0 && line[digits..].starts_with(". ") { digits + 2 } else { 0 }
}

/// The text with a tool used on what is chosen, and what is chosen then. Used again it takes its mark off.
fn mark(text: &str, chosen: Range<usize>, tool: Tool) -> (String, Range<usize>) {
    let (from, to) = (chosen.start.min(text.len()), chosen.end.min(text.len()));
    let (before, inside, after) = (&text[..from], &text[from..to], &text[to..]);
    match tool {
        // A mark does not reach over a line's end, so each line gets its own.
        Tool::Round(m) if inside.contains('\n') => {
            let mut fenced = false;
            let lines: Vec<(&str, bool)> = inside
                .split('\n')
                .map(|line| {
                    let edge = line.trim_start().starts_with("```");
                    fenced ^= edge;
                    (line, !edge && !fenced && !line[head_of(line)..].trim().is_empty())
                })
                .collect();
            let round = |line: &str| line[head_of(line)..].strip_prefix(m).and_then(|l| l.strip_suffix(m)).map(str::to_string);
            let off = lines.iter().filter(|(_, own)| *own).all(|(line, _)| round(line).is_some());
            let next = lines
                .iter()
                .map(|(line, own)| {
                    let (head, words) = line.split_at(head_of(line));
                    match round(line).filter(|_| off) {
                        _ if !own => line.to_string(),
                        Some(bare) => format!("{head}{bare}"),
                        None => format!("{head}{m}{words}{m}"),
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            (format!("{before}{next}{after}"), from..from + next.len())
        }
        Tool::Round(m) => {
            // One star is not half of two.
            let whole = |s: &str, end: bool| if end { s.ends_with(m) && (m != "*" || !s.ends_with("**")) } else { s.starts_with(m) && (m != "*" || !s.starts_with("**")) };
            if whole(before, true) && whole(after, false) {
                return (format!("{}{inside}{}", &before[..from - m.len()], &after[m.len()..]), from - m.len()..to - m.len());
            }
            (format!("{before}{m}{inside}{m}{after}"), from + m.len()..to + m.len())
        }
        Tool::Link => {
            let words = if inside.is_empty() { "link" } else { inside };
            let at = from + words.len() + 3;
            (format!("{before}[{words}](https://){after}"), at..at + 8)
        }
        Tool::Rule => {
            let gap = if before.is_empty() || before.ends_with("\n\n") { "" } else if before.ends_with('\n') { "\n" } else { "\n\n" };
            let at = from + gap.len() + 5;
            (format!("{before}{gap}---\n\n{inside}{after}"), at..at)
        }
        Tool::Fence => {
            let gap = if before.is_empty() || before.ends_with('\n') { "" } else { "\n" };
            let at = from + gap.len() + 4;
            (format!("{before}{gap}```\n{inside}\n```\n{after}"), at..at + inside.len())
        }
        Tool::Head(_) | Tool::Numbers => {
            let start = before.rfind('\n').map_or(0, |n| n + 1);
            let end = to + after.find('\n').unwrap_or(after.len());
            let own = |n: usize| if let Tool::Head(m) = tool { m.to_string() } else { format!("{}. ", n + 1) };
            let lines: Vec<&str> = text[start..end].split('\n').collect();
            let off = lines.iter().enumerate().all(|(n, l)| l.starts_with(&own(n)) && head_of(l) == own(n).len());
            let next = lines.iter().enumerate().map(|(n, l)| format!("{}{}", if off { String::new() } else { own(n) }, &l[head_of(l)..])).collect::<Vec<_>>().join("\n");
            let stop = start + next.len();
            (format!("{}{next}{}", &text[..start], &text[end..]), if lines.len() == 1 { stop..stop } else { start..stop })
        }
    }
}

impl Editor {
    pub fn new(id: impl Into<SharedString>, text: &str, hint: &'static str, title: Option<String>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(7, 60).placeholder(hint).default_value(text.to_string()));
        cx.subscribe(&input, |this, input, event: &InputEvent, cx| match event {
            InputEvent::Change => {
                let text = input.read(cx).value().to_string();
                if text != this.text {
                    this.text = text.clone();
                    cx.emit(Edited(text));
                    cx.notify();
                }
            }
            InputEvent::Focus => {
                this.writing = true;
                cx.notify();
            }
            InputEvent::Blur => {
                this.writing = false;
                cx.notify();
            }
            _ => {}
        })
        .detach();
        Self { input, text: text.into(), writing: false, source: false, drafting: false, title, id: id.into(), marks: Walk::new(cx) }
    }

    fn write(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.writing = true;
        self.input.update(cx, |i, cx| i.focus(window, cx));
        cx.notify();
    }

    fn put(&mut self, text: String, chosen: Range<usize>, window: &mut Window, cx: &mut Context<Self>) {
        // Said here: the box does not speak of a change it was handed.
        self.text = text.clone();
        cx.emit(Edited(text.clone()));
        self.input.update(cx, |i, cx| {
            // All of it in one step, so one undo takes it back.
            let whole = i.value().len();
            i.set_selected_range(0..whole, cx);
            i.replace(text, window, cx);
            i.set_selected_range(chosen, cx);
        });
    }

    fn use_tool(&mut self, tool: Tool, window: &mut Window, cx: &mut Context<Self>) {
        self.write(window, cx);
        let chosen = self.input.read(cx).selected_range();
        let (text, chosen) = mark(&self.text, chosen, tool);
        self.put(text, chosen, window, cx);
    }

    /// Have the words written, or put in order, from the title and what is there.
    fn draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((profile, model)) = super::fill::helper(cx) else { return };
        if self.drafting {
            return;
        }
        self.drafting = true;
        let asked = format!("Title: {}\n\n{}", self.title.clone().unwrap_or_default(), self.text).trim().to_string();
        let mut body = json!({"text": asked, "profileId": profile, "kind": "task"});
        if !model.is_empty() {
            body["model"] = json!(model);
        }
        let call = store(cx).update(cx, |s, cx| s.call("POST", "/api/enhance", Some(body), cx));
        cx.spawn_in(window, async move |this, cx| {
            let answer = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.drafting = false;
                match answer {
                    Ok(v) => {
                        let text = v["enhanced"].as_str().unwrap_or_default().to_string();
                        if !text.trim().is_empty() {
                            let end = text.len();
                            this.put(text, end..end, window, cx);
                        }
                    }
                    Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't draft the description", &error, cx)),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

impl Render for Editor {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let small = crate::ui::narrow();
        let open = self.writing || self.source || self.text.trim().is_empty();
        let this = cx.entity().downgrade();
        let mut keys: Vec<AnyElement> = Vec::new();
        for (n, group) in TOOLS.iter().enumerate() {
            let shown: Vec<_> = group.iter().filter(|t| !small || t.3).collect();
            if n > 0 && !shown.is_empty() && !keys.is_empty() {
                keys.push(div().mx(px(4.)).w(gpui_kit::px(1.)).h(px(18.)).bg(c.border).into_any_element());
            }
            keys.extend(shown.into_iter().map(|(name, glyph, tool, _)| {
                let tool = *tool;
                let mark = match glyph {
                    Some(glyph) => key(*name, glyph, *name),
                    None => button(*name, format!("H{}", &name[8..])).look(Look::Ghost).dim(Dim::Sm).px(px(6.)).tip(*name),
                }
                .skip()
                .on_click(cx.listener(move |this, _, window, cx| this.use_tool(tool, window, cx)));
                self.marks.row(name, div(), &c, window).flex_shrink_0().rounded(px(14.)).child(mark).into_any_element()
            }));
        }
        if small {
            keys.push(key("more-marks", i!("ellipsis"), "More formatting").menu(move |menu, _, _| {
                TOOLS.iter().flat_map(|g| g.iter()).filter(|t| !t.3).fold(menu.width(200.), |menu, (name, glyph, tool, _)| {
                    let (this, tool) = (this.clone(), *tool);
                    menu.item(crate::float::Item::new(*name).when_some(*glyph, |i, g| i.glyph(g)).on_click(move |_, window, cx| drop(this.update(cx, |e, cx| e.use_tool(tool, window, cx)))))
                })
            }).into_any_element());
        }
        let (this, walk) = (cx.entity(), self.marks.clone());
        let ids: Vec<String> = TOOLS.iter().flat_map(|g| g.iter()).filter(|t| !small || t.3).map(|t| t.0.to_string()).collect();
        let marks = self.marks.list(ids.clone(), row().flex_shrink_0().gap(px(1.)), None, window, move |act, id, window, cx| {
            match act {
                Act::Out | Act::In => {
                    walk.along(&ids, if act == Act::In { 1 } else { -1 });
                    this.update(cx, |_, cx| cx.notify());
                }
                Act::Open | Act::Pick { .. } => {
                    let tool = TOOLS.iter().flat_map(|g| g.iter()).find(|t| t.0 == id).map(|t| t.2);
                    if let Some(tool) = tool {
                        this.update(cx, |e, cx| e.use_tool(tool, window, cx));
                    }
                }
                _ => return false,
            }
            true
        });
        let able = self.title.is_some() && super::fill::helper(cx).is_some();
        col()
            .w_full()
            .rounded(px(13.))
            .border_1()
            .border_color(if self.writing { c.tint } else { c.border })
            .overflow_hidden()
            .child(
                row()
                    .w_full()
                    .flex_shrink_0()
                    .p(px(4.))
                    .gap(px(1.))
                    .border_b_1()
                    .border_color(c.border)
                    .bg(c.well)
                    // The words keep the caret and what is chosen in them.
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    // Said here too: this is asked first, and it can have the keyboard.
                    .child(marks.on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default()).children(keys))
                    .child(div().flex_1())
                    .when(able, |d| d.child(button("draft", "AI").look(Look::Ghost).glyph(i!("sparkles")).busy(self.drafting).tip(if self.text.trim().is_empty() { "Draft with AI" } else { "Restructure with AI" }).on_click(cx.listener(|this, _, window, cx| this.draft(window, cx)))))
                    .child(key("source", i!("file-code"), if self.source { "Rich text" } else { "Markdown source" }).when(self.source, |b| b.look(Look::Secondary)).on_click(cx.listener(|this, _, window, cx| {
                        this.source = !this.source;
                        if this.source {
                            this.write(window, cx)
                        } else if this.input.focus_handle(cx).is_focused(window) {
                            // On this key itself the keyboard stays where it is.
                            window.blur(cx)
                        }
                        this.writing = this.source;
                        cx.notify();
                    }))),
            )
            .child(if open {
                div().w_full().min_h(px(150.)).px(px(6.)).py(px(4.)).when(self.source, |d| d.font_family(MONO)).child(Textarea::new(&self.input).appearance(false).bordered(false)).into_any_element()
            } else {
                stop(div().id("read"), &c).role(Role::Button).aria_label("Edit the description").rounded(px(11.)).w_full().min_h(px(150.)).px(px(16.)).py(px(12.)).cursor_text().child(prose(self.id.clone(), self.text.clone(), false, cx).text_size(px(14.)).line_height(px(22.))).on_click(cx.listener(|this, _, window, cx| this.write(window, cx))).into_any_element()
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn on(text: &str, chosen: Range<usize>, tool: Tool) -> (String, String) {
        let (text, at) = mark(text, chosen, tool);
        let held = text[at].to_string();
        (text, held)
    }

    #[test]
    fn a_mark_goes_round_the_choice_and_comes_off_again() {
        let (text, at) = mark("make it bold", 8..12, Tool::Round("**"));
        assert_eq!((text.as_str(), &text[at.clone()]), ("make it **bold**", "bold"));
        assert_eq!(mark(&text, at.clone(), Tool::Round("**")), ("make it bold".into(), 8..12));
        // Italic inside bold is a third star, not one fewer.
        assert_eq!(on(&text, at, Tool::Round("*")).0, "make it ***bold***");
    }

    #[test]
    fn a_mark_over_several_lines_goes_round_each_and_leaves_code_alone() {
        let (plain, bold) = ("one\n\n- two\n```\nthree\n```", "**one**\n\n- **two**\n```\nthree\n```");
        assert_eq!(on(plain, 0..plain.len(), Tool::Round("**")), (bold.into(), bold.into()));
        assert_eq!(on(bold, 0..bold.len(), Tool::Round("**")).0, plain);
    }

    #[test]
    fn a_line_mark_replaces_the_one_that_was_there() {
        assert_eq!(on("a\n- b\nc", 4..4, Tool::Head("- [ ] ")).0, "a\n- [ ] b\nc");
        assert_eq!(on("- a\n- b", 0..7, Tool::Numbers), ("1. a\n2. b".into(), "1. a\n2. b".into()));
        assert_eq!(on("1. a\n2. b", 0..9, Tool::Numbers).0, "a\nb");
        assert_eq!(on("## a", 1..1, Tool::Head("# ")).0, "# a");
    }

    #[test]
    fn a_link_leaves_its_address_chosen() {
        assert_eq!(on("see docs now", 4..8, Tool::Link), ("see [docs](https://) now".into(), "https://".into()));
        assert_eq!(on("", 0..0, Tool::Link).0, "[link](https://)");
    }

    #[test]
    fn blocks_start_on_a_line_of_their_own() {
        assert_eq!(on("a b", 2..3, Tool::Fence), ("a \n```\nb\n```\n".into(), "b".into()));
        assert_eq!(on("a", 1..1, Tool::Rule).0, "a\n\n---\n\n");
    }
}
