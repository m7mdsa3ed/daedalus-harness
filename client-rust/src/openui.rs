//! An agent's answer: prose, with each generated view drawn where its fence stood.
//!
//! A view reaches only as far as its reader. It cannot call the server; the one thing it can do is
//! put words in the composer, unsent.

use crate::theme::px;
use crate::{
    chips::press,
    flow, i,
    lang::{Part, Program, num, split, words},
    net,
    theme::{Colors, MONO, colors, mix, oklch},
    transcript::prose,
    ui::{self, Dim, Glyph, Look, badge, button, col, icon, key, row},
};
use crate::ui::{Input, Switch};
use gpui_kit::{
    component::{
        chart::PieChart,
        checkbox::Checkbox,
        input::{InputEvent, InputState, Textarea, TextareaState},
        slider::{Slider, SliderEvent, SliderState},
        text::{InlineElement, InlineRenderContext, MarkdownExtensions, MarkdownNode, MarkdownParseContext, MarkdownPlugin, markdown_ast},
    },
    prelude::FluentBuilder as _,
    *,
};
use regex::{Captures, Regex};
use serde_json::{Value, json};
use std::{collections::HashMap, rc::Rc, sync::LazyLock};

/// Where a view's words go.
pub type Say = Rc<dyn Fn(String, &mut Window, &mut App)>;

pub fn answer(id: &str, text: &str, live: bool, say: Option<Say>, marks: &crate::asides::Marks, window: &mut Window, cx: &mut App) -> AnyElement {
    // What it offers next stands under the turn, not in the answer.
    let parts: Vec<Part> = split(text).into_iter().filter(|p| !matches!(p, Part::Suggest { .. })).collect();
    if let [Part::Prose(only)] = parts.as_slice() {
        return crate::asides::marked(format!("{id}-prose"), only.clone(), live, marks, None, cx);
    }
    let last = parts.len().saturating_sub(1);
    col()
        .w_full()
        .gap(px(12.))
        .children(parts.into_iter().enumerate().map(|(n, part)| match part {
            Part::Prose(text) => crate::asides::marked(format!("{id}-prose-{n}"), text, live && n == last, marks, None, cx),
            Part::View { code, open } => program(&format!("{id}-view-{n}"), &code, live && open, say.clone(), window, cx),
            Part::Suggest { .. } => Empty.into_any_element(),
        }))
        .into_any_element()
}

/// One program, drawn. Its state is kept with the element, so it is gone when the view is.
pub fn program(id: &str, code: &str, streaming: bool, say: Option<Say>, window: &mut Window, cx: &mut App) -> AnyElement {
    let code = code.to_string();
    let first = code.clone();
    let view = window.use_keyed_state(SharedString::from(id.to_string()), cx, move |_, _| View::new(first));
    view.update(cx, |view, _| {
        view.say = say;
        view.streaming = streaming;
        if view.code != code {
            view.program = Program::parse(&code);
            view.code = code;
        }
    });
    view.into_any_element()
}

enum Control {
    Line(Entity<InputState>),
    Area(Entity<TextareaState>),
    Slide(Entity<SliderState>),
}

pub struct View {
    code: String,
    program: Program,
    streaming: bool,
    say: Option<Say>,
    vars: HashMap<String, Value>,
    /// What each named field holds.
    fields: HashMap<String, Value>,
    controls: HashMap<String, Control>,
    /// Which tab is up, which fold is open.
    seen: HashMap<String, usize>,
    /// The fields the form being drawn sends, when one is.
    form: Option<Vec<String>>,
}

fn text(v: &Value, key: &str) -> String {
    words(&v[key])
}
fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map_or(&[], |l| l)
}

fn tone(name: &str, c: &Colors) -> Option<Hsla> {
    Some(match name {
        "success" => c.success,
        "warn" | "warning" => c.warning,
        "error" => c.destructive,
        "info" => c.kind_search,
        _ => return None,
    })
}

/// What a state word says about how it went.
fn state_tone(word: &str) -> Option<&'static str> {
    Some(match word.to_lowercase().as_str() {
        "yes" | "pass" | "passed" | "done" | "ok" | "success" => "success",
        "no" | "fail" | "failed" | "blocked" | "error" => "error",
        "partial" | "warn" | "warning" | "pending" => "warn",
        "running" | "active" => "info",
        "n/a" | "skip" | "skipped" => "neutral",
        _ => return None,
    })
}

fn chip(label: &str, tone_name: &str, c: &Colors) -> Div {
    let t = tone(tone_name, c);
    badge(label.to_string(), t.map_or(c.muted, |t| t.opacity(0.13)), t.unwrap_or(c.muted_fg))
}

fn glyph(name: &str) -> Option<Glyph> {
    Some(match name {
        "activity" => i!("activity"),
        "arrow-down" => i!("arrow-down"),
        "arrow-up" => i!("arrow-up"),
        "bug" => i!("bug"),
        "check" => i!("check"),
        "clock" => i!("clock"),
        "cloud" => i!("cloud"),
        "code" => i!("code"),
        "database" => i!("database"),
        "dollar" => i!("dollar-sign"),
        "globe" => i!("globe"),
        "info" => i!("info"),
        "lock" => i!("lock"),
        "server" => i!("server"),
        "shield" => i!("shield"),
        "star" => i!("star"),
        "alert" => i!("triangle-alert"),
        "users" => i!("users"),
        "x" => i!("x"),
        "zap" => i!("zap"),
        "box" => i!("box"),
        "flask" => i!("flask-conical"),
        "ban" => i!("ban"),
        "minus" => i!("minus"),
        _ => return None,
    })
}

/// The hues of a chart's colours, in the order it gives them out.
pub const HUES: [f32; 7] = [255., 155., 60., 25., 300., 200., 105.];

/// Any hue, as light and as strong as a chart's colours are in this theme.
pub fn hue(degrees: f32, c: &Colors) -> Hsla {
    oklch(if c.dark { 0.72 } else { 0.6 }, 0.14, degrees)
}

pub fn palette(n: usize, c: &Colors) -> Hsla {
    hue(HUES[n % HUES.len()], c)
}

/// A string any component draws: inline markdown, and `[[state]]` or `[[label|tone]]` chips.
fn rich(id: String, value: &str, size: f32, color: Hsla, cx: &App) -> AnyElement {
    let line = size * 1.55;
    let plain = !value.contains(['*', '`', '_', '[', '#', '<', '\n']);
    if plain {
        return div().min_w_0().text_size(px(size)).line_height(px(line)).text_color(color).child(value.to_string()).into_any_element();
    }
    let view = prose(SharedString::from(id), tagged(value), false, cx).markdown_extensions(TAGS.clone());
    div().min_w_0().child(view.text_size(px(size)).line_height(px(line)).text_color(color)).into_any_element()
}

/// The address a `[[chip]]` has while it is markdown.
const TAG: &str = "tag:";

/// The text with every `[[chip]]` in it written as a link, so that it stands in the sentence and
/// the words wrap round it. What is code stays as it is.
fn tagged(value: &str) -> String {
    static MARK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`+[^`]*`+|\[\[(.+?)\]\]").expect("a pattern"));
    MARK.replace_all(value, |f: &Captures| f.get(1).map_or_else(|| f[0].to_string(), |inner| format!("[c]({TAG}{})", net::encode(inner.as_str())))).into_owned()
}

/// A chip's label and the name of its tone.
fn tag(inner: &str) -> (&str, &str) {
    let (label, named) = inner.split_once('|').unwrap_or_else(|| (inner, state_tone(inner.trim()).unwrap_or("neutral")));
    (label.trim(), named.trim())
}

static TAGS: LazyLock<MarkdownExtensions> = LazyLock::new(|| crate::chips::links(false).plugin(Tags));

struct Tags;

impl MarkdownPlugin for Tags {
    fn name(&self) -> &str {
        "tag"
    }

    fn parse(&self, node: &markdown_ast::Node, _: &MarkdownParseContext<'_>) -> Option<MarkdownNode> {
        let markdown_ast::Node::Link(link) = node else { return None };
        let inner = net::unescaped(link.url.strip_prefix(TAG)?);
        let label = tag(&inner).0.to_string();
        let source = format!("[[{inner}]]");
        Some(MarkdownNode::new("tag", inner).text(label).markdown(source))
    }

    fn render_inline(&self, node: &MarkdownNode, context: &InlineRenderContext, window: &mut Window, cx: &mut App) -> Option<InlineElement> {
        let (label, named) = tag(node.data::<String>()?);
        // Its words stand on the line the others stand on.
        let (tall, words) = (px(20.), px(12.));
        let font = window.text_system().resolve_font(&context.text_style().font());
        let (up, down) = (window.text_system().ascent(font, words), window.text_system().descent(font, words).abs());
        Some(InlineElement::new(div().px(px(1.)).child(chip(label, named, &colors(cx)))).with_baseline((tall - up - down) / 2. + up))
    }
}

/// A link in a cell: its words and its address, or an address alone.
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([^\[\]]+)\]\((https?://[^\s)]+)\)|https?://[^\s<>)]+").expect("a pattern"));

/// The words and the address of a cell that is one link and nothing else.
fn only_link(value: &str) -> Option<(Option<String>, String)> {
    let value = value.trim().trim_matches('*');
    let found = LINK.captures(value).filter(|f| f[0].len() == value.len())?;
    let label = found.get(1).map(|l| l.as_str().to_string());
    // Words with marks of their own are markdown's to read.
    if label.as_ref().is_some_and(|l| l.contains(['*', '`', '\\', '<', '&'])) {
        return None;
    }
    Some((label, found.get(2).map_or(&found[0], |url| url.as_str()).to_string()))
}

/// What is drawn of a cell: a link by its name, without emphasis and code marks.
fn visible(value: &str) -> String {
    LINK.replace_all(value.trim(), |f: &Captures| f.get(1).map_or_else(|| crate::chips::host(&f[0]), |l| l.as_str().to_string())).replace(['*', '`'], "")
}

/// How many characters of a cell are drawn.
fn shown(value: &str) -> usize {
    visible(value).chars().count()
}

/// The widest link among a cell's other words. It neither breaks nor narrows there, so its column has to hold it.
fn link_width(value: &str) -> f32 {
    if only_link(value).is_some() {
        return 0.;
    }
    LINK.captures_iter(value)
        .map(|f| match (f.get(1), f.get(2)) {
            (Some(label), Some(url)) => ((label.as_str().chars().count() + crate::chips::host(url.as_str()).chars().count()) as f32 * 8. + 28.).min(292.),
            // It takes the name of its page, whatever that is.
            _ => 292.,
        })
        .fold(0., f32::max)
}

/// What a cell says after its state word, without what joined the two.
fn after_state(rest: &str) -> &str {
    let rest = rest.trim_start_matches([',', ':', '.', ' ']);
    // A dash that stands alone joins; one on a figure is its sign.
    ["- ", "\u{2013} ", "\u{2014} "].iter().find_map(|dash| rest.strip_prefix(dash)).unwrap_or(rest).trim_start()
}

/// Each column's least width and its share of what is left over. A short column is as wide as its
/// longest cell, so a figure never breaks; a longer one keeps room for its longest word.
fn column_widths(columns: &[String], rows: &[Value], chips: bool) -> Vec<(f32, f32)> {
    const SHORT: usize = 12;
    // The mark and the padding of a link, in characters.
    const MARK: usize = 3;
    let held: Vec<(usize, usize, f32)> = (0..columns.len())
        .map(|n| {
            let cells: Vec<String> = rows.iter().map(|r| words(&r[n])).chain([columns[n].clone()]).collect();
            let sizes = cells.iter().map(|s| {
                if only_link(s).is_some() {
                    // Its name is cut and never broken, so all of it is one word.
                    let whole = shown(s) + MARK;
                    return (whole, whole);
                }
                (shown(s), visible(s).split_whitespace().map(|w| w.chars().count()).max().unwrap_or(0))
            });
            let (longest, word) = sizes.fold((0, 0), |a, b| (a.0.max(b.0), a.1.max(b.1)));
            (longest, word, cells.iter().map(|s| link_width(s)).fold(0., f32::max))
        })
        .collect();
    let all_short = held.iter().all(|(longest, ..)| *longest <= SHORT);
    let pad = if chips { 44. } else { 28. };
    held.into_iter()
        .map(|(longest, word, link)| {
            let short = longest <= SHORT;
            let least = if short { longest.max(3) } else { word.clamp(8, 16) };
            ((least as f32 * 8.).max(link) + pad, if short && !all_short { 0. } else { longest.clamp(6, 42) as f32 })
        })
        .collect()
}

/// The names of the fields anywhere under a component.
fn names(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::Array(items) => items.iter().for_each(|i| names(i, out)),
        Value::Object(map) => {
            if matches!(map.get("$").and_then(Value::as_str), Some("Input" | "Textarea" | "Select" | "Checkbox" | "Switch" | "RadioGroup" | "Slider" | "DatePicker" | "Rank")) {
                out.push(text(v, "name"));
            }
            map.values().for_each(|i| names(i, out));
        }
        _ => {}
    }
}

fn breaks(rules: &Value, value: &str) -> Option<&'static str> {
    let len = value.chars().count() as f64;
    if rules["required"] == true && value.trim().is_empty() {
        Some("This one is needed.")
    } else if value.is_empty() {
        None
    } else if rules["email"] == true && !(value.contains('@') && value.rsplit('@').next().is_some_and(|d| d.contains('.'))) {
        Some("That is not an email address.")
    } else if num(&rules["minLength"]).is_some_and(|n| len < n) {
        Some("That is too short.")
    } else if num(&rules["maxLength"]).is_some_and(|n| len > n) {
        Some("That is too long.")
    } else {
        None
    }
}

impl View {
    fn new(code: String) -> Self {
        Self { program: Program::parse(&code), code, streaming: false, say: None, vars: HashMap::new(), fields: HashMap::new(), controls: HashMap::new(), seen: HashMap::new(), form: None }
    }

    fn set(&mut self, v: &Value, value: Value, cx: &mut Context<Self>) {
        self.put(text(v, "name"), v["$bind"].as_str().map(str::to_string), value, cx);
    }

    fn put(&mut self, name: String, bind: Option<String>, value: Value, cx: &mut Context<Self>) {
        if let Some(var) = bind {
            self.vars.insert(var, value.clone());
        }
        self.fields.insert(name, value);
        cx.notify();
    }

    fn held(&self, v: &Value) -> Value {
        self.fields.get(&text(v, "name")).filter(|_| v["$bind"].is_null()).cloned().unwrap_or_else(|| v["value"].clone())
    }

    fn act(&mut self, action: &Value, label: &str, form: Option<&[String]>, window: &mut Window, cx: &mut Context<Self>) {
        let steps = match action {
            Value::Array(steps) if !steps.is_empty() => steps.clone(),
            Value::Object(_) => vec![action.clone()],
            _ => vec![json!({"$do": "say", "text": label})],
        };
        for step in steps {
            match step["$do"].as_str() {
                Some("say") => {
                    let mut message = text(&step, "text");
                    for name in form.unwrap_or_default() {
                        let value = self.fields.get(name).map(words).unwrap_or_default();
                        if !value.is_empty() {
                            message += &format!("\n{name}: {value}");
                        }
                    }
                    if let Some(say) = self.say.clone() {
                        cx.defer_in(window, move |_, window, cx| say(message, window, cx));
                    }
                }
                Some("open") => {
                    let url = text(&step, "url");
                    if url.starts_with("https://") || url.starts_with("http://") {
                        cx.open_url(&url);
                    }
                }
                Some("set") => {
                    self.vars.insert(text(&step, "name"), step["value"].clone());
                }
                Some("reset") => {
                    for name in list(&step, "names") {
                        self.vars.remove(&words(name));
                    }
                }
                _ => {}
            }
        }
        cx.notify();
    }

    fn all(&mut self, items: &[Value], path: &str, deep: usize, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        items.iter().enumerate().map(|(n, v)| self.draw(v, &format!("{path}.{n}"), deep, c, window, cx)).collect()
    }

    fn draw(&mut self, v: &Value, path: &str, deep: usize, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if let Value::Array(items) = v {
            let items = items.clone();
            return col().w_full().gap(px(10.)).children(self.all(&items, path, deep, c, window, cx)).into_any_element();
        }
        let Some(name) = v["$"].as_str() else {
            return if v.is_object() || v.is_null() { Empty.into_any_element() } else { rich(path.into(), &words(v), 14., c.foreground, cx) };
        };
        match name {
            "Stack" => {
                let gap = px(match v["gap"].as_str() { Some("sm") => 6., Some("lg") => 20., _ => 12. });
                let across = v["direction"] == "row";
                let kids = self.all(list(v, "children"), path, deep, c, window, cx);
                if across {
                    row().w_full().flex_wrap().gap(gap).map(|d| match v["align"].as_str() { Some("center") => d.justify_center(), Some("end") => d.justify_end(), Some("between") => d.justify_between(), _ => d }).children(kids).into_any_element()
                } else {
                    col().w_full().gap(gap).children(kids).into_any_element()
                }
            }
            "Grid" => self.grid(v, path, deep, c, window, cx),
            "Card" => {
                let t = tone(&text(v, "tone"), c);
                let (title, subtitle, footer) = (text(v, "title"), text(v, "subtitle"), text(v, "footer"));
                let kids = self.all(list(v, "children"), path, deep + 1, c, window, cx);
                col()
                    .w_full()
                    .h_full()
                    .min_w_0()
                    .gap(px(10.))
                    .px(px(16.))
                    .py(px(14.))
                    .rounded(px(if deep == 0 { 16. } else { 12. }))
                    // A frame inside a frame is a well, not another card.
                    .map(|d| match (t, deep) {
                        (Some(t), _) => d.bg(mix(c.card, 95., t)),
                        (None, 0) => d.bg(c.well),
                        _ => d.bg(c.muted.opacity(0.6)),
                    })
                    .when(!title.is_empty(), |d| {
                        d.child(
                            col()
                                .gap(px(1.))
                                .child(row().gap(px(8.)).when_some(t, |d, t| d.child(div().size(px(8.)).rounded_full().flex_shrink_0().bg(t))).child(div().min_w_0().font_weight(FontWeight::MEDIUM).child(rich(format!("{path}-title"), &title, 15., c.foreground, cx))))
                                .when(!subtitle.is_empty(), |d| d.child(rich(format!("{path}-sub"), &subtitle, 13., c.muted_fg, cx))),
                        )
                    })
                    .children(kids)
                    .when(!footer.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(footer)))
                    .into_any_element()
            }
            "Divider" => ui::divider(c).into_any_element(),
            "Tabs" => {
                let tabs = list(v, "tabs");
                let on = self.seen.get(path).copied().unwrap_or(0).min(tabs.len().saturating_sub(1));
                let (this, slot) = (cx.entity().downgrade(), path.to_string());
                let heads = ui::segmented(SharedString::from(format!("{path}-tabs")), tabs.iter().map(|t| text(t, "label")), on, move |n, _, cx| {
                    let _ = this.update(cx, |this, cx| {
                        this.seen.insert(slot.clone(), n);
                        cx.notify();
                    });
                });
                let body = tabs.get(on).map(|t| list(t, "children").to_vec()).unwrap_or_default();
                let body = self.all(&body, &format!("{path}.{on}"), deep, c, window, cx);
                col().w_full().gap(px(12.)).child(row().child(heads)).child(col().w_full().gap(px(12.)).children(body)).into_any_element()
            }
            "Accordion" => {
                let items = list(v, "items").to_vec();
                let last = items.len().saturating_sub(1);
                let folds: Vec<AnyElement> = items
                    .iter()
                    .enumerate()
                    .map(|(n, item)| {
                        let id = format!("{path}-fold-{n}");
                        let open = self.seen.get(&id).map_or(item["open"] == true, |s| *s == 1);
                        let kids = if open { self.all(list(item, "children"), &id, deep + 1, c, window, cx) } else { Vec::new() };
                        let toggle = id.clone();
                        let body = ui::fold(SharedString::from(id.clone()), open, window, cx, |_, _| col().w_full().gap(px(10.)).px(px(16.)).pb(px(14.)).children(kids).into_any_element());
                        col()
                            .w_full()
                            .when(n < last, |d| d.border_b_1().border_color(c.border))
                            .child(
                                press::stop(row().id(SharedString::from(id)), c)
                                    .role(Role::Button)
                                    .aria_expanded(open)
                                    .min_h(px(42.))
                                    .px(px(16.))
                                    .gap(px(10.))
                                    .cursor_pointer()
                                    .hover(|s| s.bg(c.hover))
                                    .child(div().flex_1().min_w_0().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(text(item, "title")))
                                    .child(icon(if open { i!("chevron-down") } else { i!("chevron-right") }, 15., c.muted_fg))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.seen.insert(toggle.clone(), !open as usize);
                                        cx.notify();
                                    })),
                            )
                            .children(body)
                            .into_any_element()
                    })
                    .collect();
                col().w_full().rounded(px(14.)).bg(c.well).overflow_hidden().children(folds).into_any_element()
            }
            "Heading" => {
                let (size, weight, color) = match num(&v["level"]).unwrap_or(2.) as i64 {
                    1 => (22., FontWeight::SEMIBOLD, c.foreground),
                    3 => (13., FontWeight::MEDIUM, c.muted_fg),
                    _ => (16., FontWeight::MEDIUM, c.foreground),
                };
                div().w_full().font_weight(weight).when(v["align"] == "center", |d| d.text_center()).child(rich(path.into(), &text(v, "text"), size, color, cx)).into_any_element()
            }
            "Text" => {
                let size = if v["size"] == "small" { 13. } else { 15. };
                let color = if v["tone"] == "muted" { c.muted_fg } else { tone(&text(v, "tone"), c).unwrap_or(c.foreground) };
                div().min_w_0().when(v["align"] == "center", |d| d.text_center()).child(rich(path.into(), &text(v, "text"), size, color, cx)).into_any_element()
            }
            "Markdown" => prose(SharedString::from(path.to_string()), text(v, "text"), false, cx).into_any_element(),
            "Table" => self.table(v, path, c, cx),
            "List" => self.list(v, path, deep, c, cx),
            "Badges" => {
                let items = list(v, "items");
                if v["avatars"] == true {
                    let max = num(&v["max"]).unwrap_or(5.) as usize;
                    let more = items.len().saturating_sub(max);
                    return row()
                        .gap(px(10.))
                        .child(row().children(items.iter().take(max).enumerate().map(|(n, item)| div().when(n > 0, |d| d.ml(px(-7.))).rounded_full().border_2().border_color(c.background).child(ui::initial(&text(item, "text"), 26.)))).when(more > 0, |d| d.child(div().ml(px(4.)).text_size(px(12.)).text_color(c.muted_fg).child(format!("+{more}")))))
                        .child(div().text_size(px(13.)).text_color(c.muted_fg).child(text(v, "caption")))
                        .into_any_element();
                }
                row().flex_wrap().gap(px(6.)).children(items.iter().map(|item| chip(&text(item, "text"), &text(item, "tone"), c))).into_any_element()
            }
            "Callout" => {
                let t = tone(&text(v, "tone"), c);
                let color = t.unwrap_or(c.muted_fg);
                let (title, body) = (text(v, "title"), text(v, "text"));
                let mark = match v["tone"].as_str() { Some("success") => i!("circle-check"), Some("warn") => i!("triangle-alert"), Some("error") => i!("circle-alert"), _ => i!("info") };
                let lead = v["lead"] == true;
                row()
                    .items_start()
                    .w_full()
                    .gap(px(12.))
                    .px(px(16.))
                    .py(px(if lead { 16. } else { 12. }))
                    .rounded(px(14.))
                    .bg(t.map_or(c.muted.opacity(0.5), |t| t.opacity(0.07)))
                    .child(div().pt(px(if lead { 4. } else { 2. })).child(icon(mark, if lead { 20. } else { 16. }, color)))
                    .child(
                        col()
                            .flex_1()
                            .min_w_0()
                            .gap(px(2.))
                            .when(!title.is_empty(), |d| d.child(div().font_weight(if lead { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM }).child(rich(format!("{path}-t"), &title, if lead { 18. } else { 14. }, c.foreground, cx))))
                            .child(rich(format!("{path}-b"), &body, 14., if title.is_empty() { c.foreground } else { c.muted_fg }, cx)),
                    )
                    .into_any_element()
            }
            "Code" => {
                let (body, language, title) = (text(v, "text"), text(v, "language"), text(v, "title"));
                let copy = body.clone();
                let pane = if language == "diff" && body.contains("@@ -") {
                    crate::pages::patch(SharedString::from(format!("{path}-diff")), &body, c).max_h(px(420.)).into_any_element()
                } else {
                    let ticks = "`".repeat(3.max(body.split(|ch| ch != '`').map(str::len).max().unwrap_or(0) + 1));
                    return col()
                        .w_full()
                        .gap(px(6.))
                        .when(!title.is_empty(), |d| d.child(div().text_size(px(12.)).font_family(MONO).text_color(c.muted_fg).child(title)))
                        .child(prose(SharedString::from(path.to_string()), format!("{ticks}{language}\n{body}\n{ticks}"), false, cx))
                        .into_any_element();
                };
                col()
                    .w_full()
                    .rounded(px(12.))
                    .bg(c.well)
                    .overflow_hidden()
                    .child(row().h(px(34.)).pl(px(12.)).pr(px(6.)).bg(c.muted.opacity(0.6)).child(div().flex_1().truncate().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(title)).child(key(SharedString::from(format!("{path}-copy")), i!("copy"), "Copy").dim(Dim::Xs).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(copy.clone())))))
                    .child(pane)
                    .into_any_element()
            }
            "Flowchart" => {
                let nodes: Vec<flow::Node> = list(v, "nodes")
                    .iter()
                    .map(|n| flow::Node {
                        id: text(n, "id"),
                        label: Some(text(n, "label")).filter(|l| !l.is_empty()).unwrap_or(text(n, "id")),
                        text: text(n, "text"),
                        items: list(n, "items").iter().map(words).collect(),
                        glyph: glyph(&text(n, "icon")),
                        tone: tone(&text(n, "tone"), c),
                        shape: text(n, "shape"),
                        ..Default::default()
                    })
                    .collect();
                let edges: Vec<flow::Edge> = list(v, "edges").iter().map(|e| flow::Edge { from: text(e, "from"), to: text(e, "to"), label: text(e, "label"), dashed: e["dashed"] == true, tone: tone(&text(e, "tone"), c) }).collect();
                let narrow = ui::narrow();
                let caption = text(v, "caption");
                col().w_full().gap(px(8.)).child(flow::chart(path, nodes, edges, v["direction"] != "right" || narrow)).when(!caption.is_empty(), |d| d.child(div().text_center().text_size(px(12.)).text_color(c.muted_fg).child(caption))).into_any_element()
            }
            "Sequence" => sequence(v, path, c),
            "Stat" => {
                let (delta, hint) = (text(v, "delta"), text(v, "hint"));
                let up = if delta.starts_with('-') { c.destructive } else { c.success };
                let trend: Vec<f32> = list(v, "values").iter().filter_map(num).map(|n| n as f32).collect();
                row()
                    .w_full()
                    .gap(px(12.))
                    .when(deep == 0, |d| d.px(px(16.)).py(px(13.)).rounded(px(14.)).bg(c.well))
                    .child(
                        col()
                            .flex_1()
                            .min_w_0()
                            .child(div().text_size(px(12.5)).text_color(c.muted_fg).child(text(v, "label")))
                            .child(row().items_baseline().gap(px(8.)).child(div().text_size(px(24.)).line_height(px(32.)).font_weight(FontWeight::MEDIUM).child(text(v, "value"))).when(!delta.is_empty(), |d| d.child(div().text_size(px(13.)).text_color(up).child(delta))))
                            .when(!hint.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(hint))),
                    )
                    .when(trend.len() > 1, |d| {
                        let color = palette(0, c);
                        d.child(canvas(|_, _, _| {}, move |b, _, window, _| line(&trend, (f(&trend, f32::min), f(&trend, f32::max)), b, color, false, window)).w(px(84.)).h(px(34.)))
                    })
                    .into_any_element()
            }
            "Chart" => chart(v, path, c),
            "Progress" => {
                let (min, max) = (num(&v["min"]).unwrap_or(0.), num(&v["max"]).unwrap_or(100.));
                let value = num(&v["value"]).unwrap_or(0.);
                let share = if max > min { ((value - min) / (max - min)).clamp(0., 1.) as f32 } else { 0. };
                let color = tone(&text(v, "tone"), c).unwrap_or(c.foreground);
                let (label, reading, hint) = (text(v, "label"), format!("{}{}", words(&v["value"]), text(v, "unit")), text(v, "hint"));
                if v["dial"] == true {
                    let track = c.muted;
                    return col()
                        .items_center()
                        .child(
                            div().relative().w(px(160.)).h(px(88.)).child(
                                canvas(|_, _, _| {}, move |b, _, window, _| {
                                    for (part, color) in [(1f32, track), (share, color)] {
                                        let mut path = PathBuilder::stroke(px(12.));
                                        let at = |t: f32| b.origin + point(px(80. - 70. * (std::f32::consts::PI * t).cos()), px(80. - 70. * (std::f32::consts::PI * t).sin()));
                                        path.move_to(at(0.));
                                        (1..=40).for_each(|n| path.line_to(at(part * n as f32 / 40.)));
                                        if let Ok(path) = path.build() {
                                            window.paint_path(path, color);
                                        }
                                    }
                                })
                                .absolute()
                                .size_full(),
                            ).child(div().absolute().bottom_0().w_full().text_center().text_size(px(22.)).font_weight(FontWeight::MEDIUM).child(reading)),
                        )
                        .child(div().text_size(px(13.)).text_color(c.muted_fg).child(label))
                        .when(!hint.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(hint)))
                        .into_any_element();
                }
                col()
                    .w_full()
                    .gap(px(6.))
                    .child(row().text_size(px(13.5)).child(div().flex_1().min_w_0().child(label)).child(div().text_color(c.muted_fg).child(reading)))
                    .child(div().w_full().h(px(8.)).rounded_full().bg(c.muted).child(div().h_full().w(relative(share)).rounded_full().bg(color)))
                    .when(!hint.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(hint)))
                    .into_any_element()
            }
            "Image" => {
                let own = [v.clone()];
                let images = if list(v, "images").is_empty() { &own[..] } else { list(v, "images") };
                col()
                    .w_full()
                    .gap(px(6.))
                    .children(images.iter().enumerate().map(|(n, image)| {
                        let src = text(image, "src");
                        let name = [text(image, "caption"), text(image, "alt")].into_iter().find(|t| !t.is_empty()).unwrap_or("Image".into());
                        // A remote image is a request to someone else's server, so it waits for a click.
                        row().w_full().px(px(14.)).py(px(10.)).gap(px(10.)).rounded(px(12.)).bg(c.well).child(icon(i!("image"), 18., c.muted_fg)).child(div().flex_1().min_w_0().truncate().text_size(px(14.)).child(name)).when(src.starts_with("https://"), |d| {
                            d.child(button(SharedString::from(format!("{path}-open-{n}")), "Open").look(Look::Outline).on_click(move |_, _, cx| cx.open_url(&src)))
                        })
                    }))
                    .into_any_element()
            }
            "FormControl" => {
                let (label, hint) = (text(v, "label"), text(v, "hint"));
                let kid = self.draw(&v["children"].clone(), &format!("{path}.c"), deep, c, window, cx);
                col().w_full().gap(px(5.)).child(div().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(label)).child(kid).when(!hint.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(hint))).into_any_element()
            }
            "Form" => {
                let mut own = Vec::new();
                names(&v["children"], &mut own);
                let kids = self.all(list(v, "children"), path, deep, c, window, cx);
                let outer = self.form.replace(own);
                let submit = self.draw(&v["submit"].clone(), &format!("{path}.submit"), deep, c, window, cx);
                self.form = outer;
                col().w_full().gap(px(14.)).children(kids).child(row().child(submit)).into_any_element()
            }
            _ => self.field(name, v, path, c, window, cx),
        }
    }

    fn grid(&mut self, v: &Value, path: &str, deep: usize, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let gap = px(match v["gap"].as_str() { Some("sm") => 6., Some("lg") => 18., _ => 10. });
        let items = list(v, "children").to_vec();
        let kids = self.all(&items, path, deep, c, window, cx);
        let narrow = ui::narrow();
        let phone = num(&v["phone"]).unwrap_or(1.).clamp(1., 2.);
        let share = v["split"].as_str().and_then(|s| s.split_once(':')).and_then(|(a, b)| Some((a.parse::<f32>().ok()?, b.parse::<f32>().ok()?)));
        let columns = match (narrow, v["min"].as_str()) {
            (true, _) => phone as f32,
            (_, Some(min)) => (700f32 / match min { "sm" => 150., "lg" => 320., _ => 220. }).floor().max(1.),
            _ => num(&v["columns"]).unwrap_or(2.).clamp(1., 4.) as f32,
        };
        if let (false, Some((a, b))) = (narrow, share) {
            let mut rows = Vec::new();
            let mut kids = kids.into_iter();
            while let Some(first) = kids.next() {
                rows.push(div().flex().w_full().gap(gap).child(div().w(relative(a / (a + b))).min_w_0().child(first)).children(kids.next().map(|k| div().flex_1().min_w_0().child(k))));
            }
            return col().w_full().gap(gap).children(rows).into_any_element();
        }
        // Rows of their own, so a card that spans crosses every column.
        let per = columns as usize;
        let mut rows: Vec<Vec<AnyElement>> = vec![Vec::new()];
        let mut wide = Vec::new();
        for (item, kid) in items.iter().zip(kids) {
            let spans = num(&item["span"]).is_some_and(|n| n >= 2.);
            if spans || rows.last().is_some_and(|r| r.len() >= per || wide.contains(&(rows.len() - 1))) {
                rows.push(Vec::new());
            }
            if spans {
                wide.push(rows.len() - 1);
            }
            if let Some(last) = rows.last_mut() {
                last.push(kid);
            }
        }
        col()
            .w_full()
            .gap(gap)
            .children(rows.into_iter().enumerate().filter(|(_, r)| !r.is_empty()).map(|(n, cells)| {
                let blanks = if wide.contains(&n) { 0 } else { per.saturating_sub(cells.len()) };
                div().flex().w_full().gap(gap).children(cells.into_iter().map(|cell| div().flex_1().flex_basis(px(0.)).min_w_0().child(cell))).children((0..blanks).map(|_| div().flex_1().flex_basis(px(0.))))
            }))
            .into_any_element()
    }

    fn table(&mut self, v: &Value, path: &str, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let columns: Vec<String> = list(v, "columns").iter().map(words).collect();
        let rows = list(v, "rows");
        let chips = v["tones"] == true || v["verdicts"] == true;
        let figure = |n: usize| !rows.is_empty() && rows.iter().all(|r| words(&r[n]).trim_start_matches(['+', '-', '~', '$']).starts_with(|c: char| c.is_ascii_digit()) && words(&r[n]).len() < 16);
        let right: Vec<bool> = (0..columns.len()).map(|n| n > 0 && figure(n)).collect();
        let app: &App = cx;
        let still = self.streaming;
        let draw = |r: usize, n: usize, value: &str| {
            // A link alone in its cell is cut where the cell ends; in a line of prose it would run on over the next one.
            if let Some((label, url)) = only_link(value) {
                let pill = crate::chips::Pill {
                    id: ElementId::from(SharedString::from(format!("{path}-{r}-{n}"))),
                    chip: crate::chips::Chip::Link(url),
                    label,
                    still,
                    scope: crate::chips::Scope::default(),
                    size: px(13.5),
                    picked: false,
                    hands: None,
                    brief: true,
                };
                return row().min_w_0().h(px(13.5 * 1.55)).child(pill.draw(app)).into_any_element();
            }
            let word = value.split_whitespace().next().unwrap_or("").trim_end_matches([',', ':', '.']).to_string();
            let state = state_tone(&word).filter(|_| chips && n > 0 || v["tones"] == true);
            match state {
                Some(t) => {
                    let rest = after_state(&value[word.len()..]).to_string();
                    row().flex_wrap().gap(px(6.)).child(chip(&word, t, c)).when(!rest.is_empty(), |d| d.child(rich(format!("{path}-{r}-{n}"), &rest, 13.5, c.foreground, app))).into_any_element()
                }
                None => rich(format!("{path}-{r}-{n}"), value, 13.5, c.foreground, app),
            }
        };
        let last = rows.len().saturating_sub(1);
        // Three columns do not fit a phone: each row is a block there, its name over its named facts.
        if ui::narrow() && columns.len() > 2 {
            let blocks: Vec<AnyElement> = rows
                .iter()
                .enumerate()
                .map(|(r, entry)| {
                    let name = words(&entry[0]).trim().to_string();
                    let facts: Vec<AnyElement> = (1..columns.len())
                        .filter_map(|n| {
                            let value = words(&entry[n]).trim().to_string();
                            if value.is_empty() {
                                return None;
                            }
                            let label = div().text_size(px(12.5)).line_height(px(21.)).text_color(c.muted_fg).child(columns[n].clone());
                            // A word ends its label's line; a sentence goes under it.
                            let long = shown(&columns[n]) + shown(&value) > 36;
                            Some(if long { col().w_full().child(label).child(draw(r, n, &value)) } else { row().w_full().items_start().justify_between().gap(px(12.)).child(label.flex_shrink_0()).child(draw(r, n, &value)) }.into_any_element())
                        })
                        .collect();
                    col()
                        .w_full()
                        .when(r < last, |d| d.border_b_1().border_color(c.border))
                        .child(div().w_full().px(px(12.)).py(px(8.)).bg(c.muted.opacity(0.6)).when(r == 0, |d| d.rounded_t(px(12.))).font_weight(FontWeight::MEDIUM).child(draw(r, 0, if name.is_empty() { "\u{2013}" } else { &name })))
                        .when(!facts.is_empty(), |d| d.child(col().w_full().px(px(12.)).py(px(9.)).gap(px(6.)).children(facts)))
                        .into_any_element()
                })
                .collect();
            return col().w_full().rounded(px(12.)).bg(c.well).overflow_hidden().children(blocks).into_any_element();
        }
        let widths = column_widths(&columns, rows, chips);
        let least: f32 = widths.iter().map(|w| w.0).sum();
        let cell = |n: usize| div().flex_basis(px(widths[n].0)).flex_grow(widths[n].1).flex_shrink_0().min_w_0().px(px(12.)).py(px(8.)).when(right[n], |d| d.text_right());
        let body: Vec<AnyElement> = rows
            .iter()
            .enumerate()
            .map(|(r, entry)| {
                div()
                    .flex()
                    .w_full()
                    .when(r < last, |d| d.border_b_1().border_color(c.border))
                    .children((0..columns.len()).map(|n| cell(n).child(draw(r, n, &words(&entry[n])))))
                    .into_any_element()
            })
            .collect();
        div()
            .id(SharedString::from(format!("{path}-across")))
            .w_full()
            .rounded(px(12.))
            .bg(c.well)
            .overflow_x_scroll()
            .restrict_scroll_to_axis()
            .child(
                col()
                    .w_full()
                    .min_w(px(least))
                    .when(v["header"] != false, |d| d.child(div().flex().w_full().rounded_t(px(12.)).bg(c.muted.opacity(0.6)).border_b_1().border_color(c.border).text_size(px(12.5)).text_color(c.muted_fg).font_weight(FontWeight::MEDIUM).children(columns.iter().enumerate().map(|(n, name)| cell(n).child(name.clone())))))
                    .children(body),
            )
            .into_any_element()
    }

    fn list(&mut self, v: &Value, path: &str, deep: usize, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let numbered = v["numbered"] == true;
        let items = list(v, "items");
        let last = items.len().saturating_sub(1);
        let lines: Vec<AnyElement> = items
            .iter()
            .enumerate()
            .map(|(n, item)| {
                let body = if item.is_string() { words(item) } else { text(item, "text") };
                let (meta, state, code, href) = (text(item, "meta"), text(item, "state"), text(item, "code"), text(item, "href"));
                let mood = Some(text(item, "tone")).filter(|t| !t.is_empty()).unwrap_or(state_tone(&state).unwrap_or("neutral").into());
                let link = href.starts_with("http://") || href.starts_with("https://");
                row()
                    .id(SharedString::from(format!("{path}-{n}")))
                    .items_start()
                    .w_full()
                    .gap(px(10.))
                    .px(px(if deep == 0 { 14. } else { 0. }))
                    .py(px(9.))
                    .when(n < last, |d| d.border_b_1().border_color(c.border))
                    .when(numbered, |d| d.child(div().w(px(18.)).flex_shrink_0().text_size(px(13.)).line_height(px(22.)).text_color(c.muted_fg).child(format!("{}.", n + 1))))
                    .child(
                        col()
                            .flex_1()
                            .min_w_0()
                            .gap(px(3.))
                            .child(rich(format!("{path}-{n}-x"), &body, 14., c.foreground, cx))
                            .when(!meta.is_empty(), |d| d.child(rich(format!("{path}-{n}-m"), &meta, 12.5, c.muted_fg, cx)))
                            .when(!code.is_empty(), |d| d.child(prose(SharedString::from(format!("{path}-{n}-c")), format!("```{}\n{code}\n```", text(item, "language")), false, cx))),
                    )
                    .when(!state.is_empty(), |d| d.child(chip(&state, &mood, c)))
                    .when(link, |d| press::stop(d, c).role(Role::Link).cursor_pointer().hover(|s| s.bg(c.hover)).child(div().pt(px(3.)).child(icon(i!("arrow-up-right"), 14., c.muted_fg))).on_click(move |_, _, cx| cx.open_url(&href)))
                    .into_any_element()
            })
            .collect();
        col().w_full().when(deep == 0, |d| d.rounded(px(14.)).bg(c.well).overflow_hidden()).children(lines).into_any_element()
    }

    fn line_input(&mut self, v: &Value, id: &str, hint: String, secret: bool, window: &mut Window, cx: &mut Context<Self>) -> Entity<InputState> {
        if let Some(Control::Line(input)) = self.controls.get(id) {
            return input.clone();
        }
        let start = words(&v["value"]);
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(hint).masked(secret).default_value(start));
        let (name, bind) = (text(v, "name"), v["$bind"].as_str().map(str::to_string));
        cx.subscribe(&input, move |this, input, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                let value = json!(input.read(cx).value().to_string());
                this.put(name.clone(), bind.clone(), value, cx);
            }
        })
        .detach();
        self.controls.insert(id.into(), Control::Line(input.clone()));
        input
    }

    fn field(&mut self, name: &str, v: &Value, path: &str, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let label = text(v, "label");
        let held = self.held(v);
        let error = breaks(&v["rules"], &words(&held)).filter(|_| self.fields.contains_key(&text(v, "name")));
        let wrap = |el: AnyElement| col().w_full().gap(px(4.)).child(el).when_some(error, |d, e| d.child(div().text_size(px(12.)).text_color(c.destructive).child(e))).into_any_element();
        match name {
            "Button" => {
                let look = match v["variant"].as_str() { Some("secondary") => Look::Secondary, Some("ghost") => Look::Ghost, _ => Look::Primary };
                let (action, form) = (v["action"].clone(), self.form.clone());
                button(SharedString::from(path.to_string()), label.clone())
                    .look(look)
                    .dim(Dim::Md)
                    .disabled(self.streaming)
                    .on_click(cx.listener(move |this, _, window, cx| this.act(&action, &label, form.as_deref(), window, cx)))
                    .into_any_element()
            }
            "Input" | "DatePicker" => {
                let range = v["mode"] == "range";
                let hint = match (name, text(v, "placeholder")) {
                    ("DatePicker", _) => if range { "YYYY-MM-DD/YYYY-MM-DD".into() } else { "YYYY-MM-DD".into() },
                    (_, hint) => hint,
                };
                let input = self.line_input(v, path, hint, v["type"] == "password", window, cx);
                wrap(Input::new(&input).into_any_element())
            }
            "Textarea" => {
                let input = match self.controls.get(path) {
                    Some(Control::Area(input)) => input.clone(),
                    _ => {
                        let (hint, start) = (text(v, "placeholder"), words(&v["value"]));
                        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(3, 12).placeholder(hint).default_value(start));
                        let (name, bind) = (text(v, "name"), v["$bind"].as_str().map(str::to_string));
                        cx.subscribe(&input, move |this, input, event: &InputEvent, cx| {
                            if matches!(event, InputEvent::Change) {
                                let value = json!(input.read(cx).value().to_string());
                                this.put(name.clone(), bind.clone(), value, cx);
                            }
                        })
                        .detach();
                        self.controls.insert(path.into(), Control::Area(input.clone()));
                        input
                    }
                };
                wrap(Textarea::new(&input).into_any_element())
            }
            "Checkbox" | "Switch" => {
                let (on, own) = (held == true, v.clone());
                let set = cx.listener(move |this: &mut Self, on: &bool, _, cx| this.set(&own, json!(on), cx));
                if name == "Checkbox" {
                    Checkbox::new(SharedString::from(path.to_string())).label(label).checked(on).on_click(set).into_any_element()
                } else {
                    row().w_full().gap(px(10.)).child(div().flex_1().text_size(px(14.)).child(label)).child(Switch::new(SharedString::from(path.to_string())).checked(on).on_click(set)).into_any_element()
                }
            }
            "Select" | "RadioGroup" => {
                let pills: Vec<AnyElement> = list(v, "items")
                    .iter()
                    .enumerate()
                    .map(|(n, item)| {
                        let (value, own) = (item["value"].clone(), v.clone());
                        let on = value == held;
                        row()
                            .id(SharedString::from(format!("{path}-{n}")))
                            .h(px(30.))
                            .px(px(12.))
                            .gap(px(6.))
                            .rounded_full()
                            .border_1()
                            .border_color(if on { c.foreground } else { c.border })
                            .when(on, |d| d.bg(c.lift))
                            .cursor_pointer()
                            .hover(|s| s.bg(c.hover))
                            .text_size(px(13.))
                            .when(name == "RadioGroup", |d| d.child(icon(if on { i!("circle-dot") } else { i!("circle") }, 14., if on { c.foreground } else { c.muted_fg })))
                            .child(text(item, "label"))
                            .on_click(cx.listener(move |this, _, _, cx| this.set(&own, value.clone(), cx)))
                            .into_any_element()
                    })
                    .collect();
                let values: Vec<Value> = list(v, "items").iter().map(|item| item["value"].clone()).collect();
                let (this, own, on) = (cx.entity(), v.clone(), values.iter().position(|value| *value == held));
                let group = press::choices(row().id(SharedString::from(format!("{path}-choices"))), on, values.len(), c, move |n, _, cx| this.update(cx, |this, cx| this.set(&own, values[n].clone(), cx)));
                wrap(group.role(Role::RadioGroup).aria_label(label.clone()).rounded(px(18.)).flex_wrap().gap(px(6.)).children(pills).into_any_element())
            }
            "Slider" => {
                let state = match self.controls.get(path) {
                    Some(Control::Slide(state)) => state.clone(),
                    _ => {
                        let n = |key: &str, or: f64| num(&v[key]).unwrap_or(or) as f32;
                        let (min, max, step) = (n("min", 0.), n("max", 100.), n("step", 1.).max(0.0001));
                        let start = num(&held).unwrap_or(min as f64) as f32;
                        let state = cx.new(|_| SliderState::new().min(min).max(max).step(step).default_value(start));
                        let own = v.clone();
                        cx.subscribe(&state, move |this, _, event: &SliderEvent, cx| {
                            if let SliderEvent::Change(value) = event {
                                let value = value.start().max(value.end()) as f64;
                                this.set(&own, if value.fract() == 0. { json!(value as i64) } else { json!((value * 1000.).round() / 1000.) }, cx);
                            }
                        })
                        .detach();
                        self.controls.insert(path.into(), Control::Slide(state.clone()));
                        state
                    }
                };
                row().w_full().gap(px(12.)).child(div().flex_1().child(Slider::new(&state))).child(div().w(px(48.)).text_right().text_size(px(13.)).text_color(c.muted_fg).child(words(&held))).into_any_element()
            }
            "Rank" => {
                let order: Vec<String> = match held.as_str().filter(|s| !s.is_empty()) {
                    Some(s) => s.split(" > ").map(str::to_string).collect(),
                    None => list(v, "items").iter().map(words).collect(),
                };
                let last = order.len().saturating_sub(1);
                let lines: Vec<AnyElement> = order
                    .iter()
                    .enumerate()
                    .map(|(n, item)| {
                        let shift = |to: usize, glyph: Glyph, tip: &'static str, off: bool| {
                            let (mut next, own) = (order.clone(), v.clone());
                            if !off {
                                next.swap(n, to);
                            }
                            key(SharedString::from(format!("{path}-{tip}-{n}")), glyph, tip).dim(Dim::Xs).disabled(off).on_click(cx.listener(move |this, _, _, cx| this.set(&own, json!(next.join(" > ")), cx)))
                        };
                        row().h(px(38.)).px(px(12.)).gap(px(8.)).when(n < last, |d| d.border_b_1().border_color(c.border)).child(div().w(px(18.)).text_size(px(13.)).text_color(c.muted_fg).child((n + 1).to_string())).child(div().flex_1().min_w_0().truncate().text_size(px(14.)).child(item.clone())).child(shift(n.saturating_sub(1), i!("chevron-up"), "Move up", n == 0)).child(shift(n + 1, i!("chevron-down"), "Move down", n == last)).into_any_element()
                    })
                    .collect();
                col().w_full().rounded(px(12.)).bg(c.well).children(lines).into_any_element()
            }
            "EditableTable" => self.editable(v, path, c, window, cx),
            _ => Empty.into_any_element(),
        }
    }

    fn editable(&mut self, v: &Value, path: &str, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let columns: Vec<String> = list(v, "columns").iter().map(words).collect();
        let rows = list(v, "rows").to_vec();
        let mut changes = Vec::new();
        let mut lines = Vec::new();
        for (r, entry) in rows.iter().enumerate() {
            let mut cells = vec![div().flex_1().flex_basis(px(0.)).min_w_0().px(px(12.)).text_size(px(13.5)).child(words(&entry[0])).into_any_element()];
            for (n, column) in columns.iter().enumerate().skip(1) {
                let id = format!("{path}-{r}-{n}");
                let was = words(&entry[n]);
                let input = self.line_input(&json!({"name": id, "value": was}), &id, String::new(), false, window, cx);
                let now = self.fields.get(&id).map(words).unwrap_or(was.clone());
                if now != was {
                    changes.push(format!("{} / {column}: {was} -> {now}", words(&entry[0])));
                }
                cells.push(div().flex_1().flex_basis(px(0.)).min_w_0().px(px(4.)).when(self.fields.get(&id).is_some_and(|f| words(f) != was), |d| d.bg(c.warning.opacity(0.1))).child(Input::new(&input).appearance(false)).into_any_element());
            }
            lines.push(row().w_full().min_h(px(38.)).when(r + 1 < rows.len(), |d| d.border_b_1().border_color(c.border)).children(cells));
        }
        let count = changes.len();
        let message = format!("Apply these changes:\n{}", changes.join("\n"));
        col()
            .w_full()
            .gap(px(10.))
            .child(
                col()
                    .w_full()
                    .rounded(px(12.))
                    .bg(c.well)
                    .overflow_hidden()
                    .child(row().w_full().h(px(34.)).bg(c.muted.opacity(0.6)).border_b_1().border_color(c.border).text_size(px(12.5)).text_color(c.muted_fg).children(columns.iter().map(|name| div().flex_1().flex_basis(px(0.)).px(px(12.)).child(name.clone()))))
                    .children(lines),
            )
            .child(row().child(button(SharedString::from(format!("{path}-send")), if count == 0 { "No changes yet".into() } else { format!("Send {}", ui::plural(count, "change")) }).look(Look::Primary).dim(Dim::Md).disabled(count == 0).on_click(cx.listener(move |this, _, window, cx| this.act(&json!([{"$do": "say", "text": message}]), "", None, window, cx)))))
            .into_any_element()
    }
}

fn sequence(v: &Value, path: &str, c: &Colors) -> AnyElement {
    let actors: Vec<String> = list(v, "actors").iter().map(words).collect();
    let lane = |name: &str| actors.iter().position(|a| a == name);
    // A lane's floor, under which the view scrolls, and the width past which it stops growing.
    const MIN: f32 = 128.;
    const MAX: f32 = 240.;
    let messages: Vec<(&Value, usize, usize)> = list(v, "messages").iter().filter_map(|m| Some((m, lane(&text(m, "from"))?, lane(&text(m, "to")).or(lane(&text(m, "from")))?))).collect();
    let count = actors.len().max(1) as f32;
    let share = |lanes: f32| relative(lanes / count);
    div()
        .id(SharedString::from(format!("{path}-seq")))
        .w_full()
        .overflow_x_scroll()
        .child(
            col()
                .mx_auto()
                .w_full()
                .min_w(px(MIN * count))
                .max_w(px(MAX * count))
                .child(row().w_full().items_stretch().children(actors.iter().map(|name| {
                    div().w(share(1.)).flex_shrink_0().px(px(8.)).child(row().size_full().min_h(px(34.)).justify_center().rounded(px(10.)).bg(c.well).px(px(8.)).py(px(6.)).text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(div().min_w_0().text_center().child(name.clone())))
                })))
                .child(col().relative().w_full().gap(px(14.)).py(px(14.)).children((0..actors.len()).map(|n| div().absolute().left(share(n as f32 + 0.5)).top_0().bottom_0().w(px(1.)).bg(c.border))).children(messages.iter().map(|(m, from, to)| {
                    let (a, b) = (*from.min(to), *from.max(to));
                    let words = text(m, "text");
                    if m["kind"] == "note" || a == b {
                        // Over one actor it hugs its words; over several it reaches from the first to the last.
                        return row()
                            .ml(share(a as f32))
                            .w(share((b - a + 1) as f32))
                            .px(px(8.))
                            .justify_center()
                            .child(div().min_w_0().max_w_full().when(a != b, |d| d.w_full()).rounded(px(8.)).bg(mix(c.card, 90., c.warning)).border_1().border_color(c.warning.opacity(0.3)).px(px(10.)).py(px(6.)).text_center().text_size(px(12.)).child(words))
                            .into_any_element();
                    }
                    let right = to > from;
                    let reply = m["kind"] == "reply";
                    let color = if reply { c.muted_fg } else { c.foreground };
                    col()
                        .ml(share(a as f32 + 0.5))
                        .w(share((b - a) as f32))
                        .child(div().w_full().px(px(10.)).pb(px(3.)).text_center().text_size(px(12.)).text_color(color).child(words))
                        .child(
                            canvas(|_, _, _| {}, move |bounds, _, window, _| {
                                let y = bounds.origin.y + px(4.);
                                let (start, end) = (bounds.origin.x, bounds.origin.x + bounds.size.width);
                                let mut path = PathBuilder::stroke(px(1.3));
                                if reply {
                                    path = path.dash_array(&[px(5.), px(4.)]);
                                }
                                path.move_to(point(start, y));
                                path.line_to(point(end, y));
                                if let Ok(path) = path.build() {
                                    window.paint_path(path, color);
                                }
                                let (tip, back) = if right { (end, px(-7.)) } else { (start, px(7.)) };
                                let mut head = PathBuilder::fill();
                                head.move_to(point(tip, y));
                                head.line_to(point(tip + back, y - px(4.)));
                                head.line_to(point(tip + back, y + px(4.)));
                                head.close();
                                if let Ok(path) = head.build() {
                                    window.paint_path(path, color);
                                }
                            })
                            .w_full()
                            .h(px(8.)),
                        )
                        .into_any_element()
                }))),
        )
        .into_any_element()
}

fn f(values: &[f32], pick: fn(f32, f32) -> f32) -> f32 {
    values.iter().copied().reduce(pick).unwrap_or(0.)
}

fn line(values: &[f32], (low, high): (f32, f32), b: Bounds<Pixels>, color: Hsla, fill: bool, window: &mut Window) {
    let span = (high - low).max(f32::EPSILON);
    let (w, h) = (f32::from(b.size.width), f32::from(b.size.height));
    let step = if values.len() > 1 { w / (values.len() - 1) as f32 } else { 0. };
    let at = |n: usize| b.origin + point(gpui_kit::px(step * n as f32), gpui_kit::px(h - (values[n] - low) / span * h));
    if values.is_empty() {
        return;
    }
    if fill {
        let mut area = PathBuilder::fill();
        area.move_to(b.origin + point(gpui_kit::px(0.), gpui_kit::px(h)));
        (0..values.len()).for_each(|n| area.line_to(at(n)));
        area.line_to(b.origin + point(gpui_kit::px(step * (values.len() - 1) as f32), gpui_kit::px(h)));
        area.close();
        if let Ok(path) = area.build() {
            window.paint_path(path, color.opacity(0.16));
        }
    }
    let mut path = PathBuilder::stroke(gpui_kit::px(2.));
    path.move_to(at(0));
    (1..values.len()).for_each(|n| path.line_to(at(n)));
    if let Ok(path) = path.build() {
        window.paint_path(path, color);
    }
}

/// Round numbers to rule an axis with, zero among them when it is in sight.
pub fn ticks(low: f64, high: f64) -> Vec<f64> {
    let span = (high - low).max(1e-9);
    let raw = span / 4.;
    let power = 10f64.powf(raw.log10().floor());
    let step = [1., 2., 2.5, 5., 10.].iter().map(|m| m * power).find(|s| *s >= raw - 1e-12).unwrap_or(power * 10.);
    let first = (low / step).floor() as i64;
    let last = (high / step).ceil() as i64;
    (first..=last).map(|n| n as f64 * step).collect()
}

fn short(n: f64) -> String {
    match n.abs() {
        a if a >= 1e9 => format!("{}B", words(&json!((n / 1e8).round() / 10.))),
        a if a >= 1e6 => format!("{}M", words(&json!((n / 1e5).round() / 10.))),
        a if a >= 1e4 => format!("{}k", words(&json!((n / 1e2).round() / 10.))),
        _ => words(&json!((n * 100.).round() / 100.)),
    }
}

fn chart(v: &Value, path: &str, c: &Colors) -> AnyElement {
    let kind = text(v, "kind");
    let labels: Vec<String> = list(v, "labels").iter().map(words).collect();
    let series: Vec<(String, Vec<f64>)> = list(v, "series").iter().map(|s| (text(s, "name"), list(s, "values").iter().map(|n| num(n).unwrap_or(0.)).collect())).collect();
    let height = num(&v["height"]).unwrap_or(220.).clamp(100., 480.) as f32;
    let first = series.first().map(|s| s.1.clone()).unwrap_or_default();
    let title = text(v, "title");
    let legend = |names: Vec<String>| row().flex_wrap().justify_center().gap(px(14.)).children(names.into_iter().enumerate().map(|(n, name)| row().gap(px(6.)).text_size(px(12.)).text_color(c.muted_fg).child(div().size(px(8.)).rounded(px(2.)).bg(palette(n, c))).child(name)));
    let mut keys = if series.len() > 1 { series.iter().map(|s| s.0.clone()).collect() } else { Vec::new() };
    let body: AnyElement = match kind.as_str() {
        "pie" | "donut" => {
            keys = labels.iter().zip(&first).map(|(l, n)| format!("{l} {}", short(*n))).collect();
            let slices: Vec<(usize, f64)> = first.iter().copied().enumerate().collect();
            let c = *c;
            let pie = PieChart::new(slices).id(SharedString::from(path.to_string())).value(|s: &(usize, f64)| s.1.max(0.) as f32).color(move |s: &(usize, f64)| palette(s.0, &c)).outer_radius(height / 2. - 8.);
            div().h(px(height)).w_full().child(if kind == "donut" { pie.inner_radius(height / 3.4) } else { pie }).into_any_element()
        }
        "heatmap" => {
            let top = series.iter().flat_map(|s| s.1.iter().copied()).fold(f64::MIN, f64::max).max(1e-9);
            keys.clear();
            let cell = || row().flex_1().flex_basis(px(0.)).h(px(32.)).justify_center().rounded(px(6.)).text_size(px(12.));
            col()
                .gap(px(3.))
                .child(row().gap(px(3.)).child(div().w(px(90.))).children(series.iter().map(|s| cell().text_color(c.muted_fg).child(s.0.clone()))))
                .children(labels.iter().enumerate().map(|(r, label)| {
                    row().gap(px(3.)).child(div().w(px(90.)).truncate().text_size(px(12.5)).child(label.clone())).children(series.iter().map(|s| {
                        let n = s.1.get(r).copied().unwrap_or(0.);
                        let heat = (n / top).clamp(0., 1.) as f32;
                        cell().bg(palette(0, c).opacity(0.08 + 0.8 * heat)).text_color(if heat > 0.6 { c.background } else { c.foreground }).child(short(n))
                    }))
                }))
                .into_any_element()
        }
        "funnel" => {
            let top = first.first().copied().unwrap_or(1.).max(1e-9);
            col()
                .gap(px(4.))
                .children(labels.iter().zip(&first).map(|(label, n)| {
                    let share = (n / top).clamp(0.02, 1.) as f32;
                    row().gap(px(12.)).child(div().w(px(110.)).truncate().text_size(px(13.)).child(label.clone())).child(row().flex_1().justify_center().child(div().w(relative(share)).h(px(30.)).rounded(px(6.)).bg(palette(0, c).opacity(0.35 + 0.65 * share)))).child(div().w(px(90.)).text_right().text_size(px(13.)).text_color(c.muted_fg).child(format!("{} \u{b7} {}%", short(*n), (n / top * 100.).round())))
                }))
                .into_any_element()
        }
        "radar" => {
            let top = series.iter().flat_map(|s| s.1.iter().copied()).fold(0., f64::max).max(1e-9) as f32;
            let (sides, shapes, rule) = (labels.len().max(3), series.iter().enumerate().map(|(n, s)| (s.1.clone(), palette(n, c))).collect::<Vec<_>>(), c.border);
            let spoke = move |n: usize, r: f32| {
                let a = std::f32::consts::TAU * n as f32 / sides as f32 - std::f32::consts::FRAC_PI_2;
                (a.cos() * r, a.sin() * r)
            };
            let radius = height / 2. - 26.;
            div()
                .relative()
                .mx_auto()
                .w(px(height + 160.))
                .h(px(height))
                .child(
                    canvas(|_, _, _| {}, move |b, _, window, _| {
                        let mid = b.center();
                        let ring = |values: &dyn Fn(usize) -> f32, mut path: PathBuilder| {
                            for n in 0..sides {
                                let (x, y) = spoke(n, values(n));
                                let p = mid + point(px(x), px(y));
                                if n == 0 { path.move_to(p) } else { path.line_to(p) }
                            }
                            path.close();
                            path.build().ok()
                        };
                        for step in 1..=4 {
                            if let Some(path) = ring(&|_| radius * step as f32 / 4., PathBuilder::stroke(px(1.))) {
                                window.paint_path(path, rule);
                            }
                        }
                        for (values, color) in &shapes {
                            let at = |n: usize| radius * (values.get(n).copied().unwrap_or(0.) as f32 / top).clamp(0., 1.);
                            if let Some(path) = ring(&at, PathBuilder::fill()) {
                                window.paint_path(path, color.opacity(0.14));
                            }
                            if let Some(path) = ring(&at, PathBuilder::stroke(px(2.))) {
                                window.paint_path(path, *color);
                            }
                        }
                    })
                    .absolute()
                    .size_full(),
                )
                .children(labels.iter().enumerate().map(|(n, label)| {
                    let (x, y) = spoke(n, radius + 14.);
                    div().absolute().left(px((height + 160.) / 2. + x - 50.)).top(px(height / 2. + y - 9.)).w(px(100.)).text_center().truncate().text_size(px(12.)).text_color(c.muted_fg).child(label.clone())
                }))
                .into_any_element()
        }
        _ => {
            let scatter = kind == "scatter";
            let bars = matches!(kind.as_str(), "bar" | "waterfall");
            let stacked = v["stacked"] == true && series.len() > 1;
            // Every shape below is boxes or lines over one ruled ground.
            let mut boxes: Vec<(f32, f32, f64, f64, Hsla)> = Vec::new();
            let count = labels.len().max(1) as f32;
            let mut values: Vec<f64> = series.iter().skip(scatter as usize).flat_map(|s| s.1.clone()).collect();
            if kind == "waterfall" {
                let mut at = 0.;
                values.clear();
                for (n, step) in first.iter().enumerate() {
                    boxes.push(((n as f32 + 0.18) / count, 0.64 / count, at, at + step, if *step < 0. { c.destructive } else { c.success }));
                    values.extend([at, at + step]);
                    at += step;
                }
            } else if bars && stacked {
                values.clear();
                for n in 0..labels.len() {
                    let mut at = 0.;
                    for (s, (_, own)) in series.iter().enumerate() {
                        let step = own.get(n).copied().unwrap_or(0.);
                        boxes.push(((n as f32 + 0.18) / count, 0.64 / count, at, at + step, palette(s, c)));
                        at += step;
                    }
                    values.push(at);
                }
            } else if bars {
                let each = 0.7 / count / series.len().max(1) as f32;
                for (s, (_, own)) in series.iter().enumerate() {
                    for (n, value) in own.iter().enumerate() {
                        boxes.push(((n as f32 + 0.15) / count + each * s as f32, each * 0.92, 0., *value, palette(s, c)));
                    }
                }
            }
            let mut lines: Vec<Vec<f64>> = if bars || scatter { Vec::new() } else { series.iter().map(|s| s.1.clone()).collect() };
            if stacked && !bars {
                for s in 1..lines.len() {
                    let below = lines[s - 1].clone();
                    lines[s].iter_mut().zip(below).for_each(|(a, b)| *a += b);
                }
                values.extend(lines.iter().flatten());
            }
            let (mut low, high) = (values.iter().copied().fold(f64::MAX, f64::min), values.iter().copied().fold(f64::MIN, f64::max));
            if values.is_empty() {
                return Empty.into_any_element();
            }
            if bars || kind == "area" || (low > 0. && low < high * 0.5) {
                low = low.min(0.);
            }
            let marks = ticks(low, high.max(if bars { 0. } else { high }));
            let (low, high) = (marks[0], marks[marks.len() - 1]);
            let span = (high - low).max(1e-9);
            let up = move |n: f64| (1. - (n - low) / span) as f32;
            let area = kind == "area";
            let tones: Vec<Hsla> = (0..series.len()).map(|n| palette(n, c)).collect();
            let xs = series.first().map(|s| s.1.clone()).unwrap_or_default();
            let across = ticks(xs.iter().copied().fold(f64::MAX, f64::min), xs.iter().copied().fold(f64::MIN, f64::max));
            let points: Vec<(f32, f32)> = if scatter { series.get(1).map(|ys| xs.iter().zip(&ys.1).map(|(x, y)| (((x - across[0]) / (across[across.len() - 1] - across[0]).max(1e-9)) as f32, up(*y))).collect()).unwrap_or_default() } else { Vec::new() };
            if scatter {
                keys.clear();
            }
            let (rule, ys, dot) = (c.border, marks.iter().map(|m| up(*m)).collect::<Vec<_>>(), palette(0, c));
            let dots = points.clone();
            let plot = canvas(|_, _, _| {}, move |b, _, window, _| {
                let (w, h) = (f32::from(b.size.width), f32::from(b.size.height));
                for y in &ys {
                    window.paint_quad(gpui_kit::fill(Bounds::new(b.origin + point(gpui_kit::px(0.), gpui_kit::px(y * h)), size(b.size.width, gpui_kit::px(1.))), rule));
                }
                for (x, width, from, to, color) in &boxes {
                    let (top, bottom) = (up(from.max(*to)) * h, up(from.min(*to)) * h);
                    window.paint_quad(gpui_kit::fill(Bounds::new(b.origin + point(gpui_kit::px(x * w), gpui_kit::px(top)), size(gpui_kit::px((width * w).max(1.)), gpui_kit::px((bottom - top).max(1.)))), *color).corner_radii(gpui_kit::px(3.)));
                }
                for (n, values) in lines.iter().enumerate() {
                    let values: Vec<f32> = values.iter().map(|v| *v as f32).collect();
                    // Points sit in the middle of their label's column.
                    let inset = w / count / 2.;
                    let inner = Bounds::new(b.origin + point(gpui_kit::px(inset), gpui_kit::px(0.)), size(gpui_kit::px(w - inset * 2.), b.size.height));
                    line(&values, (low as f32, high as f32), inner, tones[n], area, window);
                }
                for (x, y) in &dots {
                    window.paint_quad(gpui_kit::fill(Bounds::new(b.origin + point(gpui_kit::px(x * w - 4.), gpui_kit::px(y * h - 4.)), size(gpui_kit::px(8.), gpui_kit::px(8.))), dot.opacity(0.8)).corner_radii(gpui_kit::px(4.)));
                }
            });
            let every = (labels.len() as f32 / 10.).ceil().max(1.) as usize;
            let foot: Vec<AnyElement> = if scatter {
                across.iter().map(|m| div().child(short(*m)).into_any_element()).collect()
            } else {
                labels.iter().enumerate().map(|(n, l)| div().flex_1().flex_basis(px(0.)).min_w_0().text_center().truncate().when(n % every == 0, |d| d.child(l.clone())).into_any_element()).collect()
            };
            let names = if scatter { series.iter().take(2).map(|s| s.0.clone()).collect::<Vec<_>>() } else { Vec::new() };
            col()
                .w_full()
                .gap(px(6.))
                .children(names.get(1).map(|y| div().text_size(px(12.)).text_color(c.muted_fg).child(y.clone())))
                .child(
                    div()
                        .flex()
                        .w_full()
                        .h(px(height))
                        .child(div().relative().w(px(46.)).h_full().text_size(px(11.)).text_color(c.muted_fg).children(marks.iter().map(|m| div().absolute().right(px(8.)).top(px(up(*m) * height - 8.)).line_height(px(16.)).child(short(*m)))))
                        .child(
                            div().relative().flex_1().h_full().child(plot.absolute().size_full()).children(points.iter().zip(&labels).map(|((x, y), label)| div().absolute().left(relative(*x)).top(px(y * height - 20.)).pl(px(6.)).text_size(px(11.)).text_color(c.muted_fg).child(label.clone()))),
                        ),
                )
                .child(row().w_full().pl(px(46.)).when(scatter, |d| d.justify_between()).text_size(px(11.)).text_color(c.muted_fg).children(foot))
                .children(names.first().map(|x| div().text_center().text_size(px(12.)).text_color(c.muted_fg).child(x.clone())))
                .into_any_element()
        }
    };
    col()
        .w_full()
        .gap(px(12.))
        .when(!title.is_empty(), |d| d.child(div().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(title)))
        .child(body)
        .when(!keys.is_empty(), |d| d.child(legend(keys)))
        .into_any_element()
}

impl Render for View {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let tree = self.program.root(&self.vars);
        let hollow = tree.as_ref().is_none_or(|t| t["$"].is_null() || (t["$"] == "Stack" && list(t, "children").is_empty()));
        if hollow {
            // Still arriving, an empty shell is right. Settled, the source is worth more than nothing.
            return if self.streaming {
                col().w_full().gap(px(8.)).child(ui::skeleton("view-a", 420., 16., &c)).child(ui::skeleton("view-b", 300., 16., &c)).into_any_element()
            } else {
                crate::transcript::code_pane("view-source", self.code.clone(), &c).into_any_element()
            };
        }
        let tree = tree.unwrap_or_default();
        div().w_full().child(self.draw(&tree, "root", 0, &c, window, cx)).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn an_axis_is_ruled_at_round_numbers() {
        assert_eq!(ticks(0., 97.), [0., 25., 50., 75., 100.]);
        assert_eq!(ticks(0., 4.), [0., 1., 2., 3., 4.]);
        let t = ticks(-30., 70.);
        assert!(t.contains(&0.) && t[0] <= -30. && t[t.len() - 1] >= 70.);
    }

    #[test]
    fn a_short_column_keeps_its_words_whole() {
        let columns = ["What", "Size", "Type"].map(String::from);
        let rows = [json!(["Harness Rust targets not used by trunk serve", "1.9 GB", "Rebuildable"]), json!(["7 old Codex desktop runtimes", "**2.9 GB**", "Check which is current"])];
        let widths = column_widths(&columns, &rows, false);
        assert_eq!(widths[1], (6. * 8. + 28., 0.));
        assert!(widths[0].1 > widths[2].1 && widths[2].1 > 0.);
        // With nothing long to take the room, the short ones share it.
        assert!(column_widths(&columns[1..2], &[json!(["1 GB"])], false)[0].1 > 0.);
    }

    #[test]
    fn a_link_in_a_cell_is_as_wide_as_its_name() {
        let cell = "[Resource Planning V2](https://app.clickup.com/t/a-very-long-address-that-is-never-drawn)";
        assert_eq!(only_link(cell), Some((Some("Resource Planning V2".into()), "https://app.clickup.com/t/a-very-long-address-that-is-never-drawn".into())));
        assert_eq!(only_link(&format!("**{cell}**")), only_link(cell));
        assert_eq!(only_link("https://a.dev/x"), Some((None, "https://a.dev/x".into())));
        assert_eq!([only_link("see [a](https://a.dev)"), only_link("[`a`](https://a.dev)"), only_link("[a](/b)")], [None, None, None]);
        assert_eq!(shown(cell), 20);
        let columns = ["Ticket", "Next step"].map(String::from);
        let widths = |ticket: &str| column_widths(&columns, &[json!([ticket, "Get the PRs reviewed by Friday"])], false)[0];
        assert_eq!(widths(cell), (16. * 8. + 28., 23.));
        // Among other words it cannot be cut, so the column holds all of it.
        assert_eq!(widths("see https://a.dev/x").0, 292. + 28.);
    }

    #[test]
    fn a_chip_stays_in_its_sentence() {
        assert_eq!(tagged("[[pass]] 596 tests, [[not run|warn]]."), "[c](tag:pass) 596 tests, [c](tag:not%20run%7Cwarn).");
        assert_eq!(["`[[ -f x ]]` [a](https://a.dev)", "still [[wri"].map(tagged), ["`[[ -f x ]]` [a](https://a.dev)", "still [[wri"]);
        assert_eq!(["pass", "not run|warn", " Beta "].map(tag), [("pass", "success"), ("not run", "warn"), ("Beta", "neutral")]);
    }

    #[test]
    fn what_joins_a_state_to_its_words_is_not_drawn() {
        assert_eq!([" - Todo", ": two left", " \u{2014} later", " -3", ""].map(after_state), ["Todo", "two left", "later", "-3", ""]);
    }

    #[test]
    fn a_rule_says_what_is_wrong() {
        assert!(breaks(&json!({"required": true}), " ").is_some());
        assert!(breaks(&json!({"email": true}), "a@b").is_some());
        assert_eq!(breaks(&json!({"email": true, "minLength": 3}), "a@b.co"), None);
        assert_eq!(breaks(&Value::Null, ""), None);
    }
}
