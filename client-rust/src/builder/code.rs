//! A box to write code in: JSON, an expression, a script, or text with `{{ }}` in it. It colours what
//! is typed and offers what a name can be finished with, under the caret.

use super::{
    completion::{Completer, Found},
    form::{Said, Style, frame},
    ink::{Code, Ink},
};
use crate::{
    motion::{Glider, Ground},
    theme::{MONO, colors, mix, px},
    ui::{self, col, row},
};
use gpui_kit::{
    component::input::{self, InputEvent, Position, TabSize, TextDecoration, Textarea, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use std::{ops::Range, time::Duration};

#[derive(Clone, Copy, PartialEq, Debug, Default)]
pub enum Lang {
    #[default]
    Json,
    /// An expression. A script is coloured the same way.
    Expr,
    Text,
}

const WORDS: &[&str] = &["true", "false", "null", "undefined", "const", "let", "var", "function", "return", "if", "else", "for", "while", "of", "in", "new", "await", "async", "typeof", "throw", "try", "catch", "and", "or", "not"];

/// What each part of a text is, for the ones that are not plain.
pub fn tokens(source: &str, lang: Lang) -> Vec<(Range<usize>, Code)> {
    let mut out = Vec::new();
    if lang == Lang::Text {
        let mut from = 0;
        while let Some(a) = source[from..].find("{{").map(|n| n + from) {
            let Some(b) = source[a..].find("}}").map(|n| n + a + 2) else { break };
            out.push((a..b, Code::Template));
            from = b;
        }
        return out;
    }
    let bytes = source.as_bytes();
    let json = lang == Lang::Json && !source.trim_start().starts_with('=');
    let mut n = 0;
    while n < bytes.len() {
        let from = n;
        match bytes[n] {
            b'/' if !json && bytes.get(n + 1) == Some(&b'/') => {
                n = source[n..].find('\n').map_or(bytes.len(), |k| k + n);
                out.push((from..n, Code::Quiet));
            }
            quote @ (b'"' | b'\'' | b'`') => {
                n += 1;
                while n < bytes.len() && bytes[n] != quote {
                    n += if bytes[n] == b'\\' { 2 } else { 1 };
                }
                n = (n + 1).min(bytes.len());
                let key = json && source[n..].trim_start().starts_with(':');
                out.push((from..n, if key { Code::Key } else { Code::Text }));
            }
            c if c.is_ascii_digit() => {
                while n < bytes.len() && (bytes[n].is_ascii_alphanumeric() || bytes[n] == b'.') {
                    n += 1;
                }
                out.push((from..n, Code::Number));
            }
            c if c.is_ascii_alphabetic() || c == b'_' || c == b'$' => {
                while n < bytes.len() && (bytes[n].is_ascii_alphanumeric() || bytes[n] == b'_' || bytes[n] == b'$') {
                    n += 1;
                }
                let word = &source[from..n];
                if WORDS.contains(&word) {
                    out.push((from..n, Code::Word));
                } else if source[n..].trim_start().starts_with('(') {
                    out.push((from..n, Code::Call));
                } else {
                    // The name of a part: after a dot, or before the colon of an object.
                    let before = source[..from].trim_end();
                    let part = before.ends_with('.') || before.ends_with(['{', ',']) && source[n..].trim_start().starts_with(':');
                    if part {
                        out.push((from..n, Code::Key));
                    }
                }
            }
            c if c.is_ascii_punctuation() => {
                n += 1;
                out.push((from..n, Code::Quiet));
            }
            _ => n += source[n..].chars().next().map_or(1, char::len_utf8),
        }
    }
    // An escape at the very end may step past a letter of several bytes.
    out.retain(|(r, _)| source.is_char_boundary(r.start) && source.is_char_boundary(r.end));
    out
}

fn painted(source: &str, lang: Lang, ink: &Ink) -> Vec<TextDecoration> {
    tokens(source, lang).into_iter().map(|(range, what)| TextDecoration::new(range, HighlightStyle { color: Some(ink.code(what)), ..Default::default() })).collect()
}

const LINE: f32 = 19.;

/// The number of each line, in a column that moves with the text beside it.
fn numbers(source: &str, moved: Pixels, ground: Hsla, ink: &Ink) -> Div {
    let count = source.split('\n').count();
    let digits = count.to_string().len().max(2) as f32;
    div().relative().flex_shrink_0().overflow_hidden().w(px(digits * 7.3 + 19.)).bg(ground).border_r_1().border_color(ink.field_line).child(
        col().absolute().top(moved).left_0().right_0().pt(px(8.)).pr(px(8.)).font_family(MONO).text_size(px(12.)).line_height(px(LINE)).text_color(ink.c.muted_fg).children((1..=count).map(|n| div().h(px(LINE)).text_right().child(n.to_string()))),
    )
}

/// The ground code stands on. It is opaque, so the light round a focused box does not show through.
fn ground(ink: &Ink) -> Hsla {
    if ink.c.dark { ink.field } else { mix(ink.c.muted, 60., ink.c.card) }
}

/// Code to read with its lines numbered and as long as they are.
pub fn listed(id: impl Into<SharedString>, source: &str, most: f32, ink: &Ink) -> Stateful<Div> {
    let id: SharedString = id.into();
    let runs = tokens(source, Lang::Json).into_iter().map(|(r, what)| (r, HighlightStyle { color: Some(ink.code(what)), ..Default::default() })).collect::<Vec<_>>();
    div()
        .id(id.clone())
        .w_full()
        .min_w_0()
        .max_h(px(most))
        .overflow_y_scroll()
        .rounded(px(8.))
        .border_1()
        .border_color(ink.field_line)
        .bg(ground(ink))
        .child(
            row().items_stretch().min_w_0().child(numbers(source, px(0.), ground(ink), ink)).child(
                div().id(SharedString::from(format!("{id}-across"))).flex_1().min_w_0().overflow_x_scroll().px(px(10.)).py(px(8.)).font_family(MONO).text_size(px(12.)).line_height(px(LINE)).whitespace_nowrap().child(StyledText::new(source.to_string()).with_highlights(runs)),
            ),
        )
}

/// Code to read, coloured the same way.
pub fn shown(id: impl Into<SharedString>, source: &str, lang: Lang, most: f32, ink: &Ink) -> Stateful<Div> {
    let runs = tokens(source, lang).into_iter().map(|(r, what)| (r, HighlightStyle { color: Some(ink.code(what)), ..Default::default() })).collect::<Vec<_>>();
    div()
        .id(id.into())
        .w_full()
        .max_h(px(most))
        .overflow_y_scroll()
        .rounded(px(8.))
        .border_1()
        .border_color(ink.field_line)
        .bg(ground(ink))
        .px(px(10.))
        .py(px(8.))
        .font_family(MONO)
        .text_size(px(11.5))
        .line_height(px(18.))
        .child(StyledText::new(source.to_string()).with_highlights(runs))
}

/// The indentation a new line starts with, and what closes the bracket the caret stands in.
fn broken_line(source: &str, at: usize) -> (String, Option<String>) {
    let before = &source[..at];
    let line = &before[before.rfind('\n').map_or(0, |n| n + 1)..];
    let indent: String = line.chars().take_while(|c| c.is_whitespace()).collect();
    let opens = before.ends_with(['{', '[']);
    let shuts = source[at..].starts_with(['}', ']']);
    let inner = format!("\n{indent}{}", if opens { "  " } else { "" });
    (inner, (opens && shuts).then(|| format!("\n{indent}")))
}

fn position(source: &str, at: usize) -> Position {
    let before = &source[..at.min(source.len())];
    let line = before.matches('\n').count();
    let start = before.rfind('\n').map_or(0, |n| n + 1);
    Position { line: line as u32, character: before[start..].encode_utf16().count() as u32 }
}

pub struct CodeBox {
    input: Entity<TextareaState>,
    last: String,
    said: Said,
    complete: Option<Completer>,
    single: bool,
    lang: Lang,
    dark: Option<bool>,
    offered: Option<(Found, usize)>,
    scroll: ScrollHandle,
    glider: Glider,
    asking: Task<()>,
    _heard: Subscription,
}

impl CodeBox {
    fn new(value: &str, style: &Boxed, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (single, hint, rows, wrap) = (style.single, style.look.hint.clone(), style.look.rows, style.wrap);
        let value_ = value.to_string();
        let input = cx.new(|cx| {
            let s = TextareaState::new(window, cx).placeholder(hint).tab_size(TabSize { tab_size: 2, hard_tabs: false }).soft_wrap(wrap && !single);
            let s = if single { s.auto_grow(1, 1) } else { s.auto_grow(rows.0.max(1), rows.1.max(rows.0).max(1)) };
            s.default_value(value_)
        });
        let heard = cx.subscribe_in(&input, window, |this, input, e: &InputEvent, window, cx| match e {
            InputEvent::Change => {
                let mut now = input.read(cx).value().to_string();
                if this.single && now.contains('\n') {
                    now = now.replace('\n', " ");
                }
                this.paint(&now, cx);
                if now != this.last {
                    this.last = now.clone();
                    let said = this.said.clone();
                    window.defer(cx, move |window, cx| said(now, window, cx));
                    this.ask(120, window, cx);
                }
            }
            InputEvent::Blur => {
                this.offered = None;
                cx.notify();
            }
            _ => {}
        });
        Self { input, last: value.into(), said: std::rc::Rc::new(|_, _, _| {}), complete: None, single, lang: style.lang, dark: None, offered: None, scroll: ScrollHandle::new(), glider: Glider::default(), asking: Task::ready(()), _heard: heard }
    }

    fn paint(&mut self, now: &str, cx: &mut Context<Self>) {
        let ink = Ink::new(&colors(cx));
        self.dark = Some(ink.c.dark);
        let marks = painted(now, self.lang, &ink);
        self.input.update(cx, |i, cx| i.set_decorations(marks, cx));
    }

    /// Look for what could be written next, once the hand rests.
    fn ask(&mut self, ms: u64, window: &mut Window, cx: &mut Context<Self>) {
        let Some(complete) = self.complete.clone() else { return };
        self.asking = cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(ms)).await;
            let _ = this.update(cx, |this, cx| {
                let i = this.input.read(cx);
                let (text, at) = (i.value().to_string(), i.cursor());
                let found = if text.is_char_boundary(at) { complete(&text, at) } else { None }.filter(|f| !f.items.is_empty());
                let on = match (&this.offered, &found) {
                    (Some((old, on)), Some(new)) if old.items.get(*on).map(|i| &i.label) == new.items.first().map(|i| &i.label) => *on,
                    _ => 0,
                };
                this.offered = found.map(|f| {
                    let on = on.min(f.items.len() - 1);
                    (f, on)
                });
                cx.notify();
            });
        });
    }

    fn take(&mut self, n: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some((found, _)) = self.offered.take() else { return };
        let Some(item) = found.items.get(n) else { return };
        let old = self.input.read(cx).value().to_string();
        let (Some(a), Some(b)) = (old.get(..found.from), old.get(found.to..)) else { return };
        let next = format!("{a}{}{b}", item.insert);
        self.write(next, found.from + item.insert.len(), window, cx);
        // On into what it leads to.
        if item.insert.ends_with(['.', '(']) || matches!(item.kind, "root" | "step" | "object") {
            self.ask(10, window, cx);
        }
    }

    fn write(&mut self, next: String, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        let to = position(&next, at);
        self.last = next.clone();
        self.input.update(cx, |i, cx| {
            i.set_value(next.clone(), window, cx);
            i.set_cursor_position(to, window, cx);
        });
        self.paint(&next, cx);
        let said = self.said.clone();
        window.defer(cx, move |window, cx| said(next, window, cx));
        cx.notify();
    }

    fn walk(&mut self, by: isize, cx: &mut Context<Self>) -> bool {
        let Some((found, on)) = &mut self.offered else { return false };
        *on = (*on as isize + by).rem_euclid(found.items.len() as isize) as usize;
        self.scroll.scroll_to_item(*on);
        cx.notify();
        true
    }

    fn enter(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if let Some((_, on)) = &self.offered {
            let on = *on;
            self.take(on, window, cx);
            return true;
        }
        if self.single {
            return true;
        }
        if self.lang == Lang::Text {
            return false;
        }
        let i = self.input.read(cx);
        let (text, at) = (i.value().to_string(), i.cursor());
        if !i.selected_value().is_empty() || !text.is_char_boundary(at) {
            return false;
        }
        let (inner, outer) = broken_line(&text, at);
        let next = format!("{}{inner}{}{}", &text[..at], outer.unwrap_or_default(), &text[at..]);
        self.write(next, at + inner.len(), window, cx);
        true
    }
}

/// How a box is set up.
#[derive(Clone)]
pub struct Boxed {
    pub lang: Lang,
    pub single: bool,
    pub wrap: bool,
    pub look: Style,
    pub complete: Option<Completer>,
}

impl Boxed {
    pub fn new(lang: Lang, hint: impl Into<SharedString>) -> Self {
        Self { lang, single: false, wrap: true, look: Style::hint(hint).rows(1, 14), complete: None }
    }
    pub fn single(mut self) -> Self {
        self.single = true;
        self
    }
    /// Every line as long as it is, with its number beside it.
    pub fn numbered(mut self) -> Self {
        self.wrap = false;
        self
    }
    pub fn rows(mut self, least: usize, most: usize) -> Self {
        self.look.rows = (least, most);
        self
    }
    pub fn bad(mut self, on: bool) -> Self {
        self.look.bad = on;
        self
    }
    pub fn complete(mut self, with: Completer) -> Self {
        self.complete = Some(with);
        self
    }
}

pub fn code(key: impl Into<SharedString>, value: &str, style: Boxed, said: Said, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let key: SharedString = key.into();
    let (first, set_up) = (value.to_string(), style.clone());
    let state = window.use_keyed_state(key.clone(), cx, |window, cx| CodeBox::new(&first, &set_up, window, cx));
    state.update(cx, |s, cx| {
        (s.said, s.complete, s.lang) = (said, style.complete.clone(), style.lang);
        if s.last != value {
            s.last = value.to_string();
            s.input.update(cx, |i, cx| i.set_value(value.to_string(), window, cx));
            s.offered = None;
            s.paint(value, cx);
        } else if s.dark != Some(ink.c.dark) {
            s.paint(value, cx);
        }
    });
    let s = state.read(cx);
    let input = s.input.clone();
    let focused = input.focus_handle(cx).is_focused(window);
    let list = s.offered.as_ref().filter(|_| focused).and_then(|(found, on)| Some(offered(&state, found, *on, input.read(cx).cursor_layout()?.0, (&s.scroll, &s.glider), ink, window)));
    let on = |f: fn(&mut CodeBox, &mut Window, &mut Context<CodeBox>) -> bool| {
        let state = state.clone();
        move |window: &mut Window, cx: &mut App| {
            if state.update(cx, |s, cx| f(s, window, cx)) {
                cx.stop_propagation();
            }
        }
    };
    let (up, down, enter, tab, away) = (on(|s, _, cx| s.walk(-1, cx)), on(|s, _, cx| s.walk(1, cx)), on(CodeBox::enter), on(|s, window, cx| s.offered.is_some() && s.enter(window, cx)), on(|s, _, cx| {
        cx.notify();
        s.offered.take().is_some()
    }));
    let ask = state.clone();
    let count = (!style.single && !style.wrap).then(|| {
        let i = input.read(cx);
        numbers(&i.value(), i.scroll_offset().y, ground(ink), ink)
    });
    frame(focused, &style.look, ink)
        .id(key)
        .relative()
        .bg(ground(ink))
        .when(count.is_none(), |d| d.py(px(if style.single { 2. } else { 3. })))
        .capture_action(move |_: &input::MoveUp, window, cx| up(window, cx))
        .capture_action(move |_: &input::MoveDown, window, cx| down(window, cx))
        .capture_action(move |_: &input::Enter, window, cx| enter(window, cx))
        .capture_action(move |_: &input::IndentInline, window, cx| tab(window, cx))
        .capture_action(move |_: &input::Escape, window, cx| away(window, cx))
        .on_key_down(move |e, window, cx| {
            if e.keystroke.key == "space" && e.keystroke.modifiers.control {
                cx.stop_propagation();
                ask.update(cx, |s, cx| s.ask(0, window, cx));
            }
        })
        .child({
            let text = Textarea::new(&input).appearance(false).disabled(style.look.locked).font_family(MONO).text_size(px(12.)).line_height(px(LINE));
            match count {
                None => text.into_any_element(),
                Some(n) => row().items_stretch().min_w_0().overflow_hidden().rounded(px(7.)).child(n).child(div().flex_1().min_w_0().child(text)).into_any_element(),
            }
        })
        .children(list)
        .into_any_element()
}

fn offered(state: &Entity<CodeBox>, found: &Found, on: usize, caret: Bounds<Pixels>, (scroll, glider): (&ScrollHandle, &Glider), ink: &Ink, window: &Window) -> AnyElement {
    let c = ink.c;
    let above = caret.bottom() + px(262.) > window.viewport_size().height && caret.top() > px(262.);
    let at = if above { point(caret.left(), caret.top() - px(4.)) } else { point(caret.left(), caret.bottom() + px(4.)) };
    let items = found.items.iter().enumerate().map(|(n, item)| {
        let mark = match item.kind {
            "root" => "R",
            "function" => "fn",
            "step" => "S",
            "object" => "{}",
            "list" => "[]",
            "required" => "*",
            "key" => "K",
            "enum" => "E",
            _ => "\u{b7}",
        };
        let (over, take) = (state.clone(), state.clone());
        let about = item.doc.clone();
        col()
            .id(("offer", n))
            .relative()
            .flex_shrink_0()
            .px(px(8.))
            .py(px(4.))
            .cursor_pointer()
            .when(n == on, |d| d.child(glider.mark(n)))
            .on_mouse_move(move |_, _, cx| over.update(cx, |s, cx| if let Some((_, on)) = s.offered.as_mut().filter(|o| o.1 != n) {
                *on = n;
                cx.notify();
            }))
            // Before the box loses the caret.
            .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                cx.stop_propagation();
                window.prevent_default();
                take.update(cx, |s, cx| s.take(n, window, cx))
            })
            .child(
                row()
                    .gap(px(8.))
                    .child(div().w(px(18.)).flex_shrink_0().text_center().font_family(MONO).text_size(px(10.)).text_color(c.tint).child(mark))
                    .child(div().flex_shrink_0().max_w(px(170.)).truncate().font_family(MONO).text_size(px(12.)).child(item.label.clone()))
                    .child(div().flex_1().min_w_0().truncate().text_right().text_size(px(11.)).text_color(c.muted_fg).child(item.detail.clone())),
            )
            .when(n == on && !about.is_empty(), |d| d.child(div().pl(px(26.)).text_size(px(11.)).line_height(px(15.)).text_color(ink.soft).child(about)))
    });
    deferred(
        anchored().anchor(if above { Anchor::BottomLeft } else { Anchor::TopLeft }).snap_to_window_with_margin(px(8.)).position(at).child(
            div()
                .occlude()
                .relative()
                .w(px(330.))
                .rounded(px(9.))
                .border_1()
                .border_color(c.border)
                .bg(c.popover)
                .shadow(ui::shadow_float(&c))
                .child(glider.ground(Ground::new(ink.accent_soft, 0.)))
                .child(div().id("offers").max_h(px(254.)).overflow_y_scroll().track_scroll(scroll).flex().flex_col().py(px(4.)).children(items)),
        ),
    )
    .with_priority(3)
    .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn said(source: &str, lang: Lang) -> Vec<(&str, Code)> {
        tokens(source, lang).into_iter().filter(|t| t.1 != Code::Quiet).map(|(r, c)| (&source[r], c)).collect()
    }

    #[test]
    fn code_is_coloured_by_what_it_is() {
        assert_eq!(said("{\"a\": \"b\", \"n\": 12, \"t\": true}", Lang::Json), [("\"a\"", Code::Key), ("\"b\"", Code::Text), ("\"n\"", Code::Key), ("12", Code::Number), ("\"t\"", Code::Key), ("true", Code::Word)]);
        assert_eq!(said("len(state.rows) > 3", Lang::Expr), [("len", Code::Call), ("rows", Code::Key), ("3", Code::Number)]);
        assert_eq!(said("{ a: b ? c : d, e: 1 }", Lang::Expr), [("a", Code::Key), ("e", Code::Key), ("1", Code::Number)]);
        assert_eq!(said("Hi {{ input.name }}, {{", Lang::Text), [("{{ input.name }}", Code::Template)]);
        // Half a text, letters of several bytes, and an escape with nothing after it.
        for s in ["\"\u{e9}\\", "'\\\u{1f600}", "\u{e9}\u{e9} = `"] {
            tokens(s, Lang::Expr);
        }
    }

    #[test]
    fn a_new_line_keeps_its_place_and_opens_a_bracket() {
        assert_eq!(broken_line("  {}", 3), ("\n    ".into(), Some("\n  ".into())));
        assert_eq!(broken_line("  a,", 4), ("\n  ".into(), None));
        assert_eq!(position("ab\nc\u{1f600}d", 8), Position { line: 1, character: 3 });
    }
}
