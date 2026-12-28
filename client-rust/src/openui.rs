//! An agent's answer: prose, with each generated view drawn where its fence stood.
//!
//! A view reaches only as far as its reader. It cannot call the server; all it can do is put words in
//! the composer, unsent, open an address, and load a remote picture, the last two only when pressed.

use crate::theme::px;
use crate::{
    board::{
        fields,
        model::{self, Day},
    },
    chips::press,
    float::{self, Item},
    flow, i,
    lang::{Part, Program, num, split, words},
    net,
    signals::kit,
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
use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
    sync::LazyLock,
};

pub mod data;
mod hover;
mod picture;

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
            Part::Data(value) => data::card(&format!("{id}-data-{n}"), &value, window, cx),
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

/// What holds text or a place of its own, with what it was last given: only what came from elsewhere since is
/// written into it.
enum Control {
    Line(Entity<InputState>, Given),
    Area(Entity<TextareaState>, Given),
    Slide(Entity<SliderState>, f32),
}

/// What a box that is written in is given. All of it may still change: a view is drawn while it is being written.
#[derive(Clone, PartialEq)]
struct Given {
    text: String,
    hint: String,
    secret: bool,
}

pub struct View {
    code: String,
    program: Program,
    streaming: bool,
    say: Option<Say>,
    vars: HashMap<String, Value>,
    /// What each field without a variable holds, by `slot`, once it has been touched. The others are in `vars`.
    fields: HashMap<String, Value>,
    /// The fields that say what is wrong with them, by `slot`: touched, or in the way of a submit.
    told: HashSet<String>,
    /// The fields that are on show, by `slot`.
    drawn: HashSet<String>,
    controls: HashMap<String, Control>,
    /// Which tab is up, which fold is open.
    seen: HashMap<String, usize>,
    /// The fields the form being drawn sends, when one is.
    form: Option<Rc<[Value]>>,
    /// The date field whose month is open for the last day of a range.
    ending: Option<String>,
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

/// The words a component draws, its children's too. Names, tones and code are not its language.
fn said(v: &Value, out: &mut String) {
    match v {
        Value::String(s) => {
            out.push_str(s);
            out.push(' ');
        }
        Value::Array(items) => items.iter().for_each(|v| said(v, out)),
        Value::Object(map) => ["title", "subtitle", "footer", "text", "meta", "label", "hint", "caption", "columns", "rows", "items", "children", "tabs"].iter().filter_map(|key| map.get(*key)).for_each(|v| said(v, out)),
        _ => {}
    }
}

/// Whether a component is written right to left, and so is mirrored.
fn mirrored(v: &Value) -> bool {
    let mut out = String::new();
    said(v, &mut out);
    gpui_kit::reads_rtl(&out)
}

/// What a state word says about how it went.
fn state_tone(word: &str) -> Option<&'static str> {
    Some(match word.to_lowercase().as_str() {
        "yes" | "pass" | "passed" | "done" | "ok" | "success" => "success",
        "no" | "fail" | "failed" | "blocked" | "error" => "error",
        "partial" | "warn" | "warning" => "warn",
        "running" | "active" => "info",
        "n/a" | "skip" | "skipped" | "pending" => "neutral",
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

/// The state a cell opens with, its tone, and what the cell says after it.
fn stated(value: &str) -> Option<(&str, &'static str, &str)> {
    let value = value.trim();
    let word = value.split_whitespace().next()?.trim_end_matches([',', ':', '.']);
    Some((word, state_tone(word)?, after_state(&value[word.len()..])))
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

const FIELDS: [&str; 9] = ["Input", "Textarea", "Select", "Checkbox", "Switch", "RadioGroup", "Slider", "DatePicker", "Rank"];

/// The fields anywhere under a component, but for those of a form inside it: that one has a button of its own.
fn fields_of(v: &Value, out: &mut Vec<Value>) {
    match v {
        Value::Array(items) => items.iter().for_each(|i| fields_of(i, out)),
        Value::Object(map) => {
            let name = map.get("$").and_then(Value::as_str);
            if name.is_some_and(|n| FIELDS.contains(&n)) {
                out.push(v.clone());
            }
            if name != Some("Form") {
                map.values().for_each(|i| fields_of(i, out));
            }
        }
        _ => {}
    }
}

/// Tells each field which form it stands in, so that two forms may each have an `email`.
fn housed(v: &mut Value, form: Option<&str>) {
    match v {
        Value::Array(items) => items.iter_mut().for_each(|i| housed(i, form)),
        Value::Object(map) => {
            let name = map.get("$").and_then(Value::as_str);
            let field = name.is_some_and(|n| FIELDS.contains(&n));
            let own = (name == Some("Form")).then(|| map.get("name").map(words).unwrap_or_default());
            let form = own.as_deref().or(form);
            if let Some(form) = form.filter(|_| field) {
                map.insert("$form".into(), json!(form));
            }
            map.values_mut().for_each(|i| housed(i, form));
        }
        _ => {}
    }
}

/// What a field is known by: the variable it writes, or its own name in its form.
fn slot(v: &Value) -> String {
    match (v["$bind"].as_str(), v["$form"].as_str()) {
        (Some(var), _) => format!("${var}"),
        (None, Some(form)) => format!("{form}\n{}", text(v, "name")),
        (None, None) => text(v, "name"),
    }
}

/// What the control of a field is known by. Another field may come to stand in the same place, and one that is still
/// being written may get its variable last, so the place alone does not say whose it is.
fn control(v: &Value, path: &str) -> String {
    format!("{path}\n{}\n{}", text(v, "$"), slot(v))
}

/// A place on a slider as the number it says.
fn amount(at: f64) -> Value {
    if at.fract() == 0. { json!(at as i64) } else { json!((at * 1000.).round() / 1000.) }
}

/// An address with a scheme. One of the web needs a host as well.
fn is_url(value: &str) -> bool {
    let Some((scheme, rest)) = value.trim().split_once(':') else { return false };
    let named = scheme.starts_with(|ch: char| ch.is_ascii_alphabetic()) && scheme.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.'));
    let host = rest.trim_start_matches('/').split(['/', '?', '#']).next().unwrap_or("");
    let web = matches!(scheme.to_lowercase().as_str(), "http" | "https" | "ws" | "wss" | "ftp");
    named && (!web || !host.is_empty() && !host.contains(char::is_whitespace))
}

/// What is wrong with a value, by the rules of its field. An empty one breaks only `required`.
fn breaks(rules: &Value, value: &str) -> Option<String> {
    static EMAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").expect("a pattern"));
    // A number is read as far as it goes, so "12 GB" is one.
    static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*[-+]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][-+]?[0-9]+)?").expect("a pattern"));
    let asks = |key: &str| !matches!(rules[key], Value::Null | Value::Bool(false));
    let limit = |key: &str| num(&rules[key]);
    if asks("required") && value.trim().is_empty() {
        return Some("This one is needed.".into());
    }
    if value.is_empty() {
        return None;
    }
    let len = value.chars().count() as f64;
    let number = NUMBER.find(value).and_then(|m| m.as_str().trim().parse::<f64>().ok());
    if asks("email") && !EMAIL.is_match(value) {
        Some("That is not an email address.".into())
    } else if asks("url") && !is_url(value) {
        Some("That is not a web address.".into())
    } else if asks("numeric") && number.is_none() {
        Some("That is not a number.".into())
    } else if limit("min").zip(number).is_some_and(|(least, n)| n < least) {
        Some(format!("The least it can be is {}.", words(&rules["min"])))
    } else if limit("max").zip(number).is_some_and(|(most, n)| n > most) {
        Some(format!("The most it can be is {}.", words(&rules["max"])))
    } else if limit("minLength").is_some_and(|n| len < n) {
        Some("That is too short.".into())
    } else if limit("maxLength").is_some_and(|n| len > n) {
        Some("That is too long.".into())
    } else if rules["pattern"].as_str().and_then(|p| Regex::new(p).ok()).is_some_and(|p| !p.is_match(value)) {
        Some("That is not in the right form.".into())
    } else {
        None
    }
}

/// Whether a value has a form to keep that cannot be read here: a pattern may look ahead or back, and these do not.
fn unchecked(rules: &Value, value: &str) -> bool {
    !value.is_empty() && rules["pattern"].as_str().is_some_and(|p| Regex::new(p).is_err())
}

/// The day a `YYYY-MM-DD` names.
fn day(raw: &str) -> Option<Day> {
    let raw = raw.trim();
    Day::parse_from_str(raw, "%Y-%m-%d").ok().filter(|d| d.to_string() == raw)
}

/// What a date field holds once `picked` was. A range runs from the earlier of its two days, whichever came first.
fn dates(picked: Option<Day>, start: Option<Day>, range: bool) -> String {
    match (picked, range) {
        (None, _) => String::new(),
        (Some(on), false) => on.to_string(),
        (Some(on), true) => {
            let start = start.unwrap_or(on);
            format!("{}/{}", start.min(on), start.max(on))
        }
    }
}

/// The same in words, or nothing when no day is held.
fn dates_said(raw: &str, range: bool) -> Option<String> {
    let (from, to) = raw.split_once('/').unwrap_or((raw, ""));
    let (from, say) = (day(from)?, |on: Day| on.format("%b %-d, %Y").to_string());
    Some(match day(to).filter(|to| range && *to != from) {
        Some(to) => format!("{} \u{2013} {}", say(from), say(to)),
        None => say(from),
    })
}

/// A date field and the button its month hangs from.
#[derive(Clone)]
struct Dates {
    view: WeakEntity<View>,
    field: Value,
    path: String,
    seat: ui::Seat,
}

impl Dates {
    /// Open the board's month on a day. The first day of a range opens it again, for the last.
    fn open(self, on: Option<Day>, start: Option<Day>, window: &mut Window, cx: &mut App) {
        let (at, range) = (self.seat.get(), self.field["mode"] == "range");
        // The month takes and gives a day as its local noon, which is that day again when it is read here.
        let menu = fields::date_menu(
            on.map(model::noon),
            Rc::new(move |noon: Option<i64>, window, cx| {
                let picked = noon.map(model::day_of);
                let first = picked.filter(|_| range && start.is_none());
                let _ = self.view.update(cx, |view, cx| {
                    view.ending = first.map(|_| self.path.clone());
                    view.set(&self.field, json!(dates(picked, start, range)), cx);
                });
                if first.is_some() {
                    self.clone().open(first, first, window, cx);
                }
            }),
        );
        menu(at, window, cx)
    }
}

/// What the cells of a column that can be corrected take.
#[derive(Clone, Debug, PartialEq)]
enum Kind {
    Text,
    Figure,
    Day,
    Choice(Vec<String>),
}

/// A figure as it is being written: a sign, a currency, digits and a short unit, each or none of them.
static FIGURE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[-+~]?[$\u{20ac}\u{a3}\u{a5}]?\s?[0-9,.]*\s?(?:%|[a-zA-Z]{1,3})?$").expect("a pattern"));

/// Only the choices are declared. The rest is read off the cells that are filled in.
fn kinds(columns: &[String], rows: &[Value], options: &Value) -> Vec<Kind> {
    let kind = |(n, column): (usize, &String)| {
        let choices = list(options, column);
        if !choices.is_empty() {
            return Kind::Choice(choices.iter().map(words).collect());
        }
        let cells: Vec<String> = rows.iter().map(|r| visible(&words(&r[n]))).filter(|s| !s.is_empty()).collect();
        let all = |test: &dyn Fn(&str) -> bool| !cells.is_empty() && cells.iter().all(|s| test(s));
        if all(&|s| day(s).is_some()) {
            Kind::Day
        } else if all(&|s| FIGURE.is_match(s) && s.trim_start_matches(|ch: char| !ch.is_alphanumeric()).starts_with(|ch: char| ch.is_ascii_digit())) {
            Kind::Figure
        } else {
            Kind::Text
        }
    };
    columns.iter().enumerate().map(kind).collect()
}

/// The answer a cell of a table of verdicts opens with, and what it says after it.
fn verdict(value: &str) -> Option<(&'static str, &str)> {
    let value = value.trim();
    let word = value.split_whitespace().next()?.trim_end_matches([',', ':', '.', ';']);
    let answer = match word.to_lowercase().as_str() {
        "yes" => "yes",
        "no" => "no",
        "partial" | "partly" => "partial",
        "n/a" | "na" => "n/a",
        _ => return None,
    };
    Some((answer, after_state(value[word.len()..].trim_start_matches(';'))))
}

/// A field that does not say its own name, by its name for who cannot see it.
fn named(name: String, path: &str, el: impl IntoElement) -> AnyElement {
    div().id(SharedString::from(format!("{path}-named"))).role(Role::Group).aria_label(name).w_full().child(el).into_any_element()
}

impl View {
    fn new(code: String) -> Self {
        Self { program: Program::parse(&code), code, streaming: false, say: None, vars: HashMap::new(), fields: HashMap::new(), told: HashSet::new(), drawn: HashSet::new(), controls: HashMap::new(), seen: HashMap::new(), form: None, ending: None }
    }

    /// The tree as the variables stand, each field in it told its form.
    fn tree(&self) -> Option<Value> {
        let mut tree = self.program.root(&self.vars)?;
        housed(&mut tree, None);
        Some(tree)
    }

    fn set(&mut self, v: &Value, value: Value, cx: &mut Context<Self>) {
        self.keep(v, value);
        cx.notify();
    }

    /// A field with a variable is kept there and nowhere else, so nothing can disagree with it.
    fn keep(&mut self, v: &Value, value: Value) {
        let slot = slot(v);
        self.told.insert(slot.clone());
        match v["$bind"].as_str() {
            Some(var) => self.vars.insert(var.into(), value),
            None => self.fields.insert(slot, value),
        };
    }

    /// What a field shows: what was put in it, or else what it starts with.
    fn held(&self, v: &Value) -> Value {
        match v["$bind"].as_str() {
            Some(var) => self.vars.get(var).or_else(|| self.program.defaults.get(var)).cloned().unwrap_or_default(),
            None => self.fields.get(&slot(v)).unwrap_or(&v["value"]).clone(),
        }
    }

    /// The same as a form sends it. Nothing is said of a field that shows nothing.
    fn sent(&self, v: &Value) -> String {
        let held = words(&self.held(v));
        // A ranking nobody moved is on show in the order it came.
        if held.is_empty() && v["$"] == "Rank" { list(v, "items").iter().map(words).collect::<Vec<_>>().join(" > ") } else { held }
    }

    fn failing<'a>(&self, form: &'a [Value]) -> Vec<&'a Value> {
        form.iter().filter(|v| breaks(&v["rules"], &self.sent(v)).is_some()).collect()
    }

    /// Whether something in the form has to be put right first. What has then says so, touched or not.
    fn stopped(&mut self, form: &[Value]) -> bool {
        let wrong: Vec<String> = self.failing(form).into_iter().map(slot).collect();
        let stop = !wrong.is_empty();
        self.told.extend(wrong);
        stop
    }

    fn message(&self, lead: String, form: &[Value]) -> String {
        form.iter().map(|v| (text(v, "name"), self.sent(v))).filter(|(_, value)| !value.is_empty()).fold(lead, |said, (name, value)| format!("{said}\n{name}: {value}"))
    }

    /// `@Set` and `@Reset`. A field on such a variable is as good as untouched after it.
    fn turn(&mut self, step: &Value) {
        let set = step["$do"] == "set";
        let names: Vec<String> = if set { vec![text(step, "name")] } else { list(step, "names").iter().map(words).collect() };
        for name in names {
            self.told.remove(&format!("${name}"));
            if set {
                self.vars.insert(name, step["value"].clone());
            } else {
                self.vars.remove(&name);
            }
        }
    }

    fn act(&mut self, action: &Value, label: &str, form: Option<&[Value]>, window: &mut Window, cx: &mut Context<Self>) {
        let steps = match action {
            Value::Array(steps) if !steps.is_empty() => steps.clone(),
            Value::Object(_) => vec![action.clone()],
            _ => vec![json!({"$do": "say", "text": label})],
        };
        let form = form.unwrap_or_default();
        if steps.iter().any(|step| step["$do"] == "say") && self.stopped(form) {
            return cx.notify();
        }
        for step in steps {
            match step["$do"].as_str() {
                Some("say") => {
                    let message = self.message(text(&step, "text"), form);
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
                Some("set" | "reset") => self.turn(&step),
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
                    row().when(mirrored(v), |d| d.flex_row_reverse()).w_full().flex_wrap().gap(gap).map(|d| match v["align"].as_str() { Some("center") => d.justify_center(), Some("end") => d.justify_end(), Some("between") => d.justify_between(), _ => d }).children(kids).into_any_element()
                } else {
                    col().w_full().gap(gap).children(kids).into_any_element()
                }
            }
            "Grid" => self.grid(v, path, deep, c, window, cx),
            "Card" => {
                let t = tone(&text(v, "tone"), c);
                let (title, subtitle, footer) = (text(v, "title"), text(v, "subtitle"), text(v, "footer"));
                let kids = self.all(list(v, "children"), path, deep + 1, c, window, cx);
                let rtl = mirrored(v);
                col()
                    .when(rtl, |d| d.text_right())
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
                                .child(row().when(rtl, |d| d.flex_row_reverse()).gap(px(8.)).when_some(t, |d, t| d.child(div().size(px(8.)).rounded_full().flex_shrink_0().bg(t))).child(div().min_w_0().font_weight(FontWeight::MEDIUM).child(rich(format!("{path}-title"), &title, 15., c.foreground, cx))))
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
                let rtl = mirrored(v);
                col().when(rtl, |d| d.text_right()).w_full().gap(px(12.)).child(row().when(rtl, |d| d.flex_row_reverse()).child(heads)).child(col().w_full().gap(px(12.)).children(body)).into_any_element()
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
                        let rtl = mirrored(item);
                        let body = ui::fold(SharedString::from(id.clone()), open, window, cx, |_, _| col().when(rtl, |d| d.text_right()).w_full().gap(px(10.)).px(px(16.)).pb(px(14.)).children(kids).into_any_element());
                        col()
                            .w_full()
                            .when(n < last, |d| d.border_b_1().border_color(c.border))
                            .child(
                                press::stop(row().id(SharedString::from(id)), c)
                                    .role(Role::Button)
                                    .aria_expanded(open)
                                    .when(rtl, |d| d.flex_row_reverse())
                                    .min_h(px(42.))
                                    .px(px(16.))
                                    .gap(px(10.))
                                    .cursor_pointer()
                                    .hover(|s| s.bg(c.hover))
                                    .child(div().flex_1().min_w_0().when(rtl, |d| d.text_right()).text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(text(item, "title")))
                                    .child(icon(if open { i!("chevron-down") } else if rtl { i!("chevron-left") } else { i!("chevron-right") }, 15., c.muted_fg))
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
                div().w_full().font_weight(weight).when(mirrored(v), |d| d.text_right()).when(v["align"] == "center", |d| d.text_center()).child(rich(path.into(), &text(v, "text"), size, color, cx)).into_any_element()
            }
            "Text" => {
                let size = if v["size"] == "small" { 13. } else { 15. };
                let color = if v["tone"] == "muted" { c.muted_fg } else { tone(&text(v, "tone"), c).unwrap_or(c.foreground) };
                div().min_w_0().when(mirrored(v), |d| d.text_right()).when(v["align"] == "center", |d| d.text_center()).child(rich(path.into(), &text(v, "text"), size, color, cx)).into_any_element()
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
                row().when(mirrored(v), |d| d.flex_row_reverse()).flex_wrap().gap(px(6.)).children(items.iter().map(|item| chip(&text(item, "text"), &text(item, "tone"), c))).into_any_element()
            }
            "Callout" => {
                let t = tone(&text(v, "tone"), c);
                let color = t.unwrap_or(c.muted_fg);
                let (title, body) = (text(v, "title"), text(v, "text"));
                let mark = match v["tone"].as_str() { Some("success") => i!("circle-check"), Some("warn") => i!("triangle-alert"), Some("error") => i!("circle-alert"), _ => i!("info") };
                let lead = v["lead"] == true;
                let rtl = mirrored(v);
                row()
                    .when(rtl, |d| d.flex_row_reverse())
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
                            .when(rtl, |d| d.text_right())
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
                        .text_left()
                        .gap(px(6.))
                        .when(!title.is_empty(), |d| d.child(div().text_size(px(12.)).font_family(MONO).text_color(c.muted_fg).child(title)))
                        .child(prose(SharedString::from(path.to_string()), format!("{ticks}{language}\n{body}\n{ticks}"), false, cx))
                        .into_any_element();
                };
                col()
                    .w_full()
                    .text_left()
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
                let rtl = mirrored(v);
                row()
                    .when(rtl, |d| d.flex_row_reverse())
                    .w_full()
                    .gap(px(12.))
                    .when(deep == 0, |d| d.px(px(16.)).py(px(13.)).rounded(px(14.)).bg(c.well))
                    .child(
                        col()
                            .flex_1()
                            .min_w_0()
                            .when(rtl, |d| d.text_right())
                            .child(div().text_size(px(12.5)).text_color(c.muted_fg).child(text(v, "label")))
                            .child(row().when(rtl, |d| d.flex_row_reverse()).items_baseline().gap(px(8.)).child(div().text_size(px(24.)).line_height(px(32.)).font_weight(FontWeight::MEDIUM).child(text(v, "value"))).when(!delta.is_empty(), |d| d.child(div().text_size(px(13.)).text_color(up).child(delta))))
                            .when(!hint.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(hint))),
                    )
                    .when(trend.len() > 1, |d| {
                        let color = palette(0, c);
                        d.child(canvas(|_, _, _| {}, move |b, _, window, _| line(&trend, (f(&trend, f32::min), f(&trend, f32::max)), b, color, false, window)).w(px(84.)).h(px(34.)))
                    })
                    .into_any_element()
            }
            "Chart" => chart(v, path, c, window, cx),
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
                let rtl = mirrored(v);
                col()
                    .when(rtl, |d| d.text_right())
                    .w_full()
                    .gap(px(6.))
                    .child(row().when(rtl, |d| d.flex_row_reverse()).text_size(px(13.5)).child(div().flex_1().min_w_0().child(label)).child(div().text_color(c.muted_fg).child(reading)))
                    .child(div().w_full().h(px(8.)).rounded_full().bg(c.muted).child(div().h_full().when(rtl, |d| d.ml_auto()).w(relative(share)).rounded_full().bg(color)))
                    .when(!hint.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(hint)))
                    .into_any_element()
            }
            "Image" => picture::draw(v, path, self.streaming, window, cx),
            "FormControl" => {
                let (label, hint) = (text(v, "label"), text(v, "hint"));
                let kid = self.draw(&v["children"].clone(), &format!("{path}.c"), deep, c, window, cx);
                col().when(mirrored(v), |d| d.text_right()).w_full().gap(px(5.)).child(div().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(label)).child(kid).when(!hint.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(hint))).into_any_element()
            }
            "Form" => {
                let mut own = Vec::new();
                fields_of(&v["children"], &mut own);
                let own: Rc<[Value]> = own.into();
                // A button among the fields sends them as well.
                let outer = self.form.replace(own.clone());
                let kids = self.all(list(v, "children"), path, deep, c, window, cx);
                let submit = self.draw(&v["submit"].clone(), &format!("{path}.submit"), deep, c, window, cx);
                self.form = outer;
                // In a tab or a fold that is not open it cannot say so where it stands, and the button would seem dead.
                let unseen: Vec<String> = self.failing(&own).into_iter().filter(|v| self.told.contains(&slot(v)) && !self.drawn.contains(&slot(v))).map(|v| text(v, "name")).collect();
                col()
                    .w_full()
                    .gap(px(14.))
                    .children(kids)
                    .child(row().when(mirrored(v), |d| d.flex_row_reverse()).child(submit))
                    .when(!unseen.is_empty(), |d| d.child(div().text_size(px(12.)).text_color(c.destructive).child(format!("Not right yet, and out of sight: {}", unseen.join(", ")))))
                    .into_any_element()
            }
            _ => self.field(name, v, path, c, window, cx),
        }
    }

    fn grid(&mut self, v: &Value, path: &str, deep: usize, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let gap = px(match v["gap"].as_str() { Some("sm") => 6., Some("lg") => 18., _ => 10. });
        let items = list(v, "children").to_vec();
        let kids = self.all(&items, path, deep, c, window, cx);
        let narrow = ui::narrow();
        let rtl = mirrored(v);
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
                rows.push(div().flex().when(rtl, |d| d.flex_row_reverse()).w_full().gap(gap).child(div().w(relative(a / (a + b))).min_w_0().child(first)).children(kids.next().map(|k| div().flex_1().min_w_0().child(k))));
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
                div().flex().when(rtl, |d| d.flex_row_reverse()).w_full().gap(gap).children(cells.into_iter().map(|cell| div().flex_1().flex_basis(px(0.)).min_w_0().child(cell))).children((0..blanks).map(|_| div().flex_1().flex_basis(px(0.))))
            }))
            .into_any_element()
    }

    fn table(&mut self, v: &Value, path: &str, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let columns: Vec<String> = list(v, "columns").iter().map(words).collect();
        let rows = list(v, "rows");
        let (tones, verdicts) = (v["tones"] == true, v["verdicts"] == true);
        // Greyed, or read by its first column, which then stands out from the rest.
        let (muted, accent) = (v["tone"] == "muted", v["tone"] == "accent");
        let figure = |n: usize| !rows.is_empty() && rows.iter().all(|r| words(&r[n]).trim_start_matches(['+', '-', '~', '$']).starts_with(|c: char| c.is_ascii_digit()) && words(&r[n]).len() < 16);
        let right: Vec<bool> = (0..columns.len()).map(|n| n > 0 && figure(n)).collect();
        let app: &App = cx;
        let rtl = mirrored(v);
        let still = self.streaming;
        let draw = |r: usize, n: usize, value: &str| {
            let ink = if muted { c.muted_fg } else if accent && n > 0 { c.foreground.opacity(0.85) } else { c.foreground };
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
            if let Some((answer, rest)) = Some(value).filter(|_| verdicts && n > 0).and_then(verdict) {
                let (mark, t) = match answer {
                    "yes" => (Some(i!("check")), c.success),
                    "no" => (Some(i!("x")), c.destructive),
                    "partial" => (Some(i!("minus")), c.warning),
                    // Not an answer, so it has no mark of one.
                    _ => (None, c.muted_fg),
                };
                let lead = mark.map_or_else(|| div().text_size(px(11.)).text_color(t).child(answer).into_any_element(), |mark| icon(mark, 14., t).into_any_element());
                let ink = if mark.is_none() { c.muted_fg } else { ink };
                return row()
                    .when(rtl, |d| d.flex_row_reverse())
                    .items_start()
                    .min_w_0()
                    .gap(px(6.))
                    .child(row().id(SharedString::from(format!("{path}-{r}-{n}-v"))).role(Role::Image).aria_label(answer).flex_shrink_0().h(px(13.5 * 1.55)).child(lead))
                    .when(!rest.is_empty(), |d| d.child(rich(format!("{path}-{r}-{n}"), rest, 13.5, ink, app)))
                    .into_any_element();
            }
            match Some(value).filter(|_| tones).and_then(stated) {
                Some((word, t, rest)) => row().when(rtl, |d| d.flex_row_reverse()).flex_wrap().gap(px(6.)).child(chip(word, t, c)).when(!rest.is_empty(), |d| d.child(rich(format!("{path}-{r}-{n}"), rest, 13.5, ink, app))).into_any_element(),
                None => rich(format!("{path}-{r}-{n}"), value, 13.5, ink, app),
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
                            Some(if long { col().w_full().child(label).child(draw(r, n, &value)) } else { row().when(rtl, |d| d.flex_row_reverse()).w_full().items_start().justify_between().gap(px(12.)).child(label.flex_shrink_0()).child(draw(r, n, &value)) }.into_any_element())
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
            return col().when(rtl, |d| d.text_right()).w_full().rounded(px(12.)).bg(c.well).overflow_hidden().children(blocks).into_any_element();
        }
        let widths = column_widths(&columns, rows, tones || verdicts);
        let least: f32 = widths.iter().map(|w| w.0).sum();
        let cell = |n: usize| div().flex_basis(px(widths[n].0)).flex_grow(widths[n].1).flex_shrink_0().min_w_0().px(px(12.)).py(px(8.)).when(right[n] != rtl, |d| d.text_right());
        let body: Vec<AnyElement> = rows
            .iter()
            .enumerate()
            .map(|(r, entry)| {
                div()
                    .flex()
                    .when(rtl, |d| d.flex_row_reverse())
                    .w_full()
                    .when(r < last, |d| d.border_b_1().border_color(c.border))
                    .children((0..columns.len()).map(|n| cell(n).when(accent && n == 0, |d| d.font_weight(FontWeight::MEDIUM)).child(draw(r, n, &words(&entry[n])))))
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
                    .when(v["header"] != false, |d| d.child(div().flex().when(rtl, |d| d.flex_row_reverse()).w_full().rounded_t(px(12.)).bg(c.muted.opacity(0.6)).border_b_1().border_color(c.border).text_size(px(12.5)).text_color(c.muted_fg).font_weight(FontWeight::MEDIUM).children(columns.iter().enumerate().map(|(n, name)| cell(n).child(name.clone())))))
                    .children(body),
            )
            .into_any_element()
    }

    fn list(&mut self, v: &Value, path: &str, deep: usize, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let numbered = v["numbered"] == true;
        let items = list(v, "items");
        let last = items.len().saturating_sub(1);
        let rtl = mirrored(v);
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
                    .when(rtl, |d| d.flex_row_reverse())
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
                            .when(rtl, |d| d.text_right())
                            .gap(px(3.))
                            .child(rich(format!("{path}-{n}-x"), &body, 14., c.foreground, cx))
                            .when(!meta.is_empty(), |d| d.child(rich(format!("{path}-{n}-m"), &meta, 12.5, c.muted_fg, cx)))
                            .when(!code.is_empty(), |d| d.child(div().text_left().child(prose(SharedString::from(format!("{path}-{n}-c")), format!("```{}\n{code}\n```", text(item, "language")), false, cx)))),
                    )
                    .when(!state.is_empty(), |d| d.child(chip(&state, &mood, c)))
                    .when(link, |d| press::stop(d, c).role(Role::Link).cursor_pointer().hover(|s| s.bg(c.hover)).child(div().pt(px(3.)).child(icon(i!("arrow-up-right"), 14., c.muted_fg))).on_click(move |_, _, cx| cx.open_url(&href)))
                    .into_any_element()
            })
            .collect();
        col().w_full().when(deep == 0, |d| d.rounded(px(14.)).bg(c.well).overflow_hidden()).children(lines).into_any_element()
    }

    fn given(&self, v: &Value) -> Given {
        Given { text: words(&self.held(v)), hint: text(v, "placeholder"), secret: v["type"] == "password" }
    }

    fn line_input(&mut self, v: &Value, path: &str, window: &mut Window, cx: &mut Context<Self>) -> Entity<InputState> {
        let (id, given) = (control(v, path), self.given(v));
        if let Some(Control::Line(input, last)) = self.controls.get_mut(&id) {
            let input = input.clone();
            if *last != given {
                let veiled = last.secret != given.secret;
                *last = given.clone();
                let own = input.clone();
                // Setting it is no change of its own, so nothing is written back.
                window.defer(cx, move |window, cx| {
                    own.update(cx, |i, cx| {
                        i.set_placeholder(given.hint, window, cx);
                        if veiled {
                            i.set_masked(given.secret, window, cx);
                        }
                        if i.value() != given.text {
                            i.set_value(given.text, window, cx);
                        }
                    })
                });
            }
            return input;
        }
        let input = cx.new(|cx| {
            let fresh = InputState::new(window, cx);
            // A cell of figures takes nothing else.
            let fresh = if v["$"] == "Figure" { fresh.pattern(FIGURE.clone()) } else { fresh };
            fresh.masked(given.secret).placeholder(given.hint.clone()).default_value(given.text.clone())
        });
        // Its key says where it is kept, so a field that is kept elsewhere has another control.
        let own = v.clone();
        cx.subscribe(&input, move |this, input, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                let value = json!(input.read(cx).value().to_string());
                this.set(&own, value, cx);
            }
        })
        .detach();
        self.controls.insert(id, Control::Line(input.clone(), given));
        input
    }

    fn field(&mut self, name: &str, v: &Value, path: &str, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let label = text(v, "label");
        let held = self.held(v);
        self.drawn.insert(slot(v));
        let (touched, now) = (self.told.contains(&slot(v)), words(&held));
        let error = Some(&v["rules"]).filter(|_| touched).and_then(|rules| breaks(rules, &now));
        let unsure = touched && error.is_none() && unchecked(&v["rules"], &now);
        let wrap = |el: AnyElement| {
            col()
                .w_full()
                .gap(px(4.))
                .child(el)
                .when_some(error, |d, e| d.child(div().text_size(px(12.)).text_color(c.destructive).child(e)))
                .when(unsure, |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child("Whether that is in the right form could not be checked.")))
                .into_any_element()
        };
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
            "Input" => {
                let input = self.line_input(v, path, window, cx);
                wrap(named(text(v, "name"), path, Input::new(&input)))
            }
            "DatePicker" => {
                let range = v["mode"] == "range";
                let seat = window.use_keyed_state(SharedString::from(format!("{path}-seat")), cx, |_, _| ui::Seat::default()).read(cx).clone();
                let open = float::holds(seat.get());
                let said = dates_said(&words(&held), range);
                let picked = said.is_some();
                let face = match said {
                    Some(said) if open && self.ending.as_deref() == Some(path) => format!("{said} \u{2013} pick the last day"),
                    Some(said) => said,
                    None => Some(text(v, "placeholder")).filter(|h| !h.is_empty()).unwrap_or(if range { "Pick dates" } else { "Pick a date" }.into()),
                };
                let own = Dates { view: cx.entity().downgrade(), field: v.clone(), path: path.into(), seat: seat.clone() };
                let door = kit::select(SharedString::from(format!("{path}-pick")), face, picked, c).glyph(i!("calendar-days")).w_full().held(open).seated(seat).on_click(cx.listener(move |this, _, window, cx| {
                    this.ending = None;
                    let on = day(words(&this.held(&own.field)).split('/').next().unwrap_or(""));
                    own.clone().open(on, None, window, cx)
                }));
                wrap(named(text(v, "name"), path, door))
            }
            "Textarea" => {
                let (id, given) = (control(v, path), self.given(v));
                let input = match self.controls.get_mut(&id) {
                    Some(Control::Area(input, last)) => {
                        if *last != given {
                            *last = given.clone();
                            let own = input.clone();
                            window.defer(cx, move |window, cx| {
                                own.update(cx, |i, cx| {
                                    i.set_placeholder(given.hint, window, cx);
                                    if i.value() != given.text {
                                        i.set_value(given.text, window, cx);
                                    }
                                })
                            });
                        }
                        input.clone()
                    }
                    _ => {
                        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(3, 12).placeholder(given.hint.clone()).default_value(given.text.clone()));
                        let own = v.clone();
                        cx.subscribe(&input, move |this, input, event: &InputEvent, cx| {
                            if matches!(event, InputEvent::Change) {
                                let value = json!(input.read(cx).value().to_string());
                                this.set(&own, value, cx);
                            }
                        })
                        .detach();
                        self.controls.insert(id, Control::Area(input.clone(), given));
                        input
                    }
                };
                wrap(Textarea::new(&input).aria_label(text(v, "name")).into_any_element())
            }
            "Checkbox" | "Switch" => {
                let (on, own) = (held == true, v.clone());
                let set = cx.listener(move |this: &mut Self, on: &bool, _, cx| this.set(&own, json!(on), cx));
                if name == "Checkbox" {
                    Checkbox::new(SharedString::from(path.to_string())).label(label).checked(on).on_click(set).into_any_element()
                } else {
                    let said = if label.is_empty() { text(v, "name") } else { label.clone() };
                    let switch = ui::Control::named(Switch::new(SharedString::from(path.to_string())).checked(on).on_click(set), said.into());
                    row().w_full().gap(px(10.)).child(div().flex_1().text_size(px(14.)).child(label)).child(switch).into_any_element()
                }
            }
            "Select" | "RadioGroup" => {
                let items = list(v, "items");
                // By its words: a variable may hold 7 where the choice is "7".
                let chosen = items.iter().position(|item| !held.is_null() && words(&item["value"]) == words(&held));
                if name == "Select" && items.len() > 5 {
                    let choices: Vec<(String, Value)> = items.iter().map(|item| (text(item, "label"), item["value"].clone())).collect();
                    // A value that is none of the choices is shown as it is.
                    let said = chosen.map(|n| choices[n].0.clone()).or(Some(words(&held)).filter(|w| !w.is_empty()));
                    let picked = said.is_some();
                    let face = said.or(Some(text(v, "placeholder")).filter(|h| !h.is_empty())).unwrap_or("Pick one".into());
                    let (this, own) = (cx.entity().downgrade(), v.clone());
                    let door = kit::select(SharedString::from(format!("{path}-pick")), face, picked, c).w_full().menu(move |menu, _, _| {
                        choices.iter().enumerate().fold(menu.width(280.), |menu, (n, (label, value))| {
                            let (this, own, value) = (this.clone(), own.clone(), value.clone());
                            menu.item(Item::new(label.clone()).known_as(words(&value)).checked(chosen == Some(n)).on_click(move |_, _, cx| {
                                let _ = this.update(cx, |this, cx| this.set(&own, value.clone(), cx));
                            }))
                        })
                    });
                    return wrap(named(text(v, "name"), path, door));
                }
                let pills: Vec<AnyElement> = items
                    .iter()
                    .enumerate()
                    .map(|(n, item)| {
                        let (value, own) = (item["value"].clone(), v.clone());
                        let on = chosen == Some(n);
                        row()
                            .id(SharedString::from(format!("{path}-{n}")))
                            .role(Role::RadioButton)
                            .aria_label(text(item, "label"))
                            .aria_selected(on)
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
                let values: Vec<Value> = items.iter().map(|item| item["value"].clone()).collect();
                let (this, own) = (cx.entity(), v.clone());
                let group = press::choices(row().id(SharedString::from(format!("{path}-choices"))), chosen, values.len(), c, move |n, _, cx| this.update(cx, |this, cx| this.set(&own, values[n].clone(), cx)));
                wrap(group.role(Role::RadioGroup).aria_label(text(v, "name")).rounded(px(18.)).flex_wrap().gap(px(6.)).children(pills).into_any_element())
            }
            "Slider" => {
                let n = |key: &str, or: f64| num(&v[key]).filter(|n| n.is_finite()).unwrap_or(or) as f32;
                let (min, max, step) = (n("min", 0.), n("max", 100.), n("step", 1.).max(0.0001));
                let id = control(v, path);
                let known = match self.controls.get(&id) {
                    Some(Control::Slide(state, last)) => Some((state.clone(), *last)),
                    _ => None,
                };
                let refit = known.as_ref().is_some_and(|(state, _)| {
                    let state = state.read(cx);
                    (state.min_value(), state.max_value(), state.step_value()) != (min, max, step)
                });
                let mut held = held;
                // Its range may come after the reader moved it, and holds for what was picked before as well.
                if refit && min < max && let Some(at) = num(&held).filter(|at| *at < min as f64 || *at > max as f64) {
                    self.keep(v, amount(at.clamp(min as f64, max as f64)));
                    held = self.held(v);
                }
                let now = num(&held).unwrap_or(min as f64) as f32;
                let state = match known {
                    Some((state, last)) => {
                        if refit || last != now {
                            let own = state.clone();
                            window.defer(cx, move |window, cx| {
                                own.update(cx, |state, cx| {
                                    if refit {
                                        state.set_min(min, window, cx);
                                        state.set_max(max, window, cx);
                                        state.set_step(step, window, cx);
                                    }
                                    // What it says itself is rounded, and is no reason to move it.
                                    if (state.value().start().max(state.value().end()) - now).abs() > 0.001 {
                                        state.set_value(now, window, cx)
                                    }
                                })
                            });
                        }
                        state
                    }
                    None => {
                        let state = cx.new(|_| SliderState::new().min(min).max(max).step(step).default_value(now));
                        let own = v.clone();
                        cx.subscribe(&state, move |this, _, event: &SliderEvent, cx| {
                            if let SliderEvent::Change(value) = event {
                                this.set(&own, amount(value.start().max(value.end()) as f64), cx);
                            }
                        })
                        .detach();
                        state
                    }
                };
                self.controls.insert(id, Control::Slide(state.clone(), now));
                row().w_full().gap(px(12.)).child(div().flex_1().child(Slider::new(&state).accessibility_label(text(v, "name")))).child(div().w(px(48.)).text_right().text_size(px(13.)).text_color(c.muted_fg).child(words(&held))).into_any_element()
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
        let kinds = kinds(&columns, &rows, &v["options"]);
        let view = cx.entity().downgrade();
        // Three columns do not fit a phone: each row is a block there, as in a table that is only read.
        let stacked = ui::narrow() && columns.len() > 2;
        let mut changes = Vec::new();
        let mut lines = Vec::new();
        for (r, entry) in rows.iter().enumerate() {
            let head = words(&entry[0]);
            let mut cells = Vec::new();
            for (n, column) in columns.iter().enumerate().skip(1) {
                // By the name of the table too: another one may come to stand in its place.
                let id = format!("{path}-{}-{r}-{n}", text(v, "name"));
                let was = words(&entry[n]);
                let now = self.fields.get(&id).map(words).unwrap_or(was.clone());
                let figure = kinds[n] == Kind::Figure;
                // One the model wrote with marks round it would refuse every key.
                let cell = json!({"$": if figure && FIGURE.is_match(&was) { "Figure" } else { "Text" }, "name": id, "value": was});
                let (view, own, name) = (view.clone(), cell.clone(), format!("{} {column}", visible(&head)));
                let keep = move |value: String, cx: &mut App| {
                    let _ = view.update(cx, |view, cx| view.set(&own, json!(value), cx));
                };
                let said = || div().flex_1().min_w_0().truncate().text_color(if now.is_empty() { c.muted_fg } else { c.foreground }).child(if now.is_empty() { "\u{2013}".to_string() } else { now.clone() }).into_any_element();
                let face = |mark: Glyph| [said(), icon(mark, 13., c.muted_fg).into_any_element()];
                let field = match &kinds[n] {
                    // While it is being written a cell may yet say something else, and its column be of another kind.
                    kind if self.streaming => row().w_full().min_h(px(32.)).px(px(if matches!(kind, Kind::Choice(_) | Kind::Day) { 8. } else { 0. })).text_size(px(13.5)).when(figure, |d| d.text_right()).child(said()).into_any_element(),
                    Kind::Choice(options) => {
                        // A value the model wrote outside its own choices can be gone back to.
                        let other = Some(was.clone()).filter(|w| !w.is_empty() && !options.contains(w));
                        let choices = other.into_iter().chain(options.iter().cloned()).map(|o| (o.clone(), o)).collect();
                        let open = fields::choose(choices, now.clone(), Rc::new(move |value: String, _, cx| keep(value, cx)));
                        fields::press(SharedString::from(id.clone()), fields::Shape::Value, name, open).children(face(i!("chevrons-up-down"))).into_any_element()
                    }
                    Kind::Day => {
                        let open = fields::date_menu(day(&now).map(model::noon), Rc::new(move |noon: Option<i64>, _, cx| keep(dates(noon.map(model::day_of), None, false), cx)));
                        fields::press(SharedString::from(id.clone()), fields::Shape::Value, name, open).children(face(i!("calendar-days"))).into_any_element()
                    }
                    _ => {
                        let input = self.line_input(&cell, &id, window, cx);
                        named(name, &id, Input::new(&input).appearance(false).when(figure, |i| i.text_right()))
                    }
                };
                if now != was {
                    changes.push(format!("{head} / {column}: {was} -> {now}"));
                }
                let field = div().flex_1().flex_basis(px(0.)).min_w_0().px(px(4.)).when(now != was, |d| d.bg(c.warning.opacity(0.1))).child(field);
                cells.push(if stacked { row().w_full().gap(px(12.)).child(div().w(relative(0.36)).flex_shrink_0().text_size(px(12.5)).text_color(c.muted_fg).child(column.clone())).child(field.rounded(px(8.))) } else { field });
            }
            let line = if stacked {
                col()
                    .child(div().w_full().px(px(12.)).py(px(8.)).bg(c.muted.opacity(0.6)).when(r == 0, |d| d.rounded_t(px(12.))).text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(if head.is_empty() { "\u{2013}".to_string() } else { head }))
                    .child(col().w_full().px(px(12.)).py(px(6.)).gap(px(4.)).children(cells))
            } else {
                row().min_h(px(38.)).child(div().flex_1().flex_basis(px(0.)).min_w_0().px(px(12.)).text_size(px(13.5)).child(head)).children(cells)
            };
            lines.push(line.w_full().when(r + 1 < rows.len(), |d| d.border_b_1().border_color(c.border)));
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
                    .when(!stacked, |d| d.child(row().w_full().h(px(34.)).bg(c.muted.opacity(0.6)).border_b_1().border_color(c.border).text_size(px(12.5)).text_color(c.muted_fg).children(columns.iter().enumerate().map(|(n, name)| div().flex_1().flex_basis(px(0.)).px(px(12.)).when(n > 0 && kinds[n] == Kind::Figure, |d| d.text_right()).child(name.clone())))))
                    .children(lines),
            )
            .child(row().child(button(SharedString::from(format!("{path}-send")), if count == 0 { "No changes yet".into() } else { format!("Send {}", ui::plural(count, "change")) }).look(Look::Primary).dim(Dim::Md).disabled(count == 0 || self.streaming).on_click(cx.listener(move |this, _, window, cx| this.act(&json!([{"$do": "say", "text": message}]), "", None, window, cx)))))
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
    // Against how large the numbers are: steps too fine for them cannot be counted.
    let span = (high - low).max(high.abs().max(low.abs()) * 1e-6).max(1e-9);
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

fn chart(v: &Value, path: &str, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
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
            keys = labels.iter().zip(&first).map(|(l, n)| format!("{l} {}", hover::exact(*n))).collect();
            let names = labels.clone();
            let slices: Vec<(usize, f64)> = first.iter().copied().enumerate().collect();
            let c = *c;
            let pie = PieChart::new(slices).id(SharedString::from(path.to_string())).value(|s: &(usize, f64)| s.1.max(0.) as f32).color(move |s: &(usize, f64)| palette(s.0, &c)).outer_radius(height / 2. - 8.);
            let pie = pie.tooltip_name(move |s: &(usize, f64)| names.get(s.0).cloned().unwrap_or_default().into()).tooltip_value(|s: &(usize, f64), _, share| format!("{} ({share:.1}%)", hover::exact(s.1)).into());
            div().h(px(height)).w_full().child(if kind == "donut" { pie.inner_radius(height / 3.4) } else { pie }).into_any_element()
        }
        "heatmap" => {
            let top = series.iter().flat_map(|s| s.1.iter().copied()).fold(f64::MIN, f64::max).max(1e-9);
            keys.clear();
            let cell = || row().flex_1().flex_basis(px(0.)).h(px(32.)).justify_center().rounded(px(6.)).text_size(px(12.));
            let (across, down) = (series.len(), labels.len());
            // The middle of each cell, row by row.
            let spots: Vec<(f32, f32)> = (0..down).flat_map(|r| (0..across).map(move |s| ((s as f32 + 0.5) / across as f32, (r as f32 + 0.5) / down as f32))).collect();
            let grid = col().relative().flex_1().min_w_0().gap(px(3.)).children((0..down).map(|r| {
                row().gap(px(3.)).children(series.iter().map(|s| {
                    let n = s.1.get(r).copied().unwrap_or(0.);
                    let heat = (n / top).clamp(0., 1.) as f32;
                    cell().bg(palette(0, c).opacity(0.08 + 0.8 * heat)).text_color(if heat > 0.6 { c.background } else { c.foreground }).child(short(n))
                }))
            }));
            let side = col().w(px(90.)).flex_shrink_0().gap(px(3.)).children(labels.iter().map(|label| row().h(px(32.)).child(div().min_w_0().truncate().text_size(px(12.5)).child(label.clone()))));
            col()
                .gap(px(3.))
                .child(row().gap(px(3.)).child(div().w(px(90.)).flex_shrink_0()).children(series.iter().map(|s| cell().text_color(c.muted_fg).child(s.0.clone()))))
                .child(row().gap(px(3.)).child(side).child(grid.child(hover::layer(v, path, &spots, c, window, cx))))
                .into_any_element()
        }
        "funnel" => {
            let top = first.first().copied().unwrap_or(1.).max(1e-9);
            let said: Vec<String> = first.iter().map(|n| format!("{} \u{b7} {}%", hover::exact(*n), (n / top * 100.).round())).collect();
            // As wide as the longest, so that every bar has the same room.
            let wide = said.iter().map(|s| s.chars().count()).max().unwrap_or(0) as f32 * 7.5;
            col()
                .gap(px(4.))
                .children(labels.iter().zip(&first).zip(said).map(|((label, n), said)| {
                    let share = (n / top).clamp(0.02, 1.) as f32;
                    row().gap(px(12.)).child(div().w(px(110.)).truncate().text_size(px(13.)).child(label.clone())).child(row().flex_1().justify_center().child(div().w(relative(share)).h(px(30.)).rounded(px(6.)).bg(palette(0, c).opacity(0.35 + 0.65 * share)))).child(div().w(px(wide.max(90.))).flex_shrink_0().text_right().text_size(px(13.)).text_color(c.muted_fg).child(said))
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
            // Where each spoke ends: whatever is pointed at belongs to the nearest one.
            let spots: Vec<(f32, f32)> = (0..labels.len()).map(|n| spoke(n, radius)).map(|(x, y)| (0.5 + x / (height + 160.), 0.5 + y / height)).collect();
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
                .child(hover::layer(v, path, &spots, c, window, cx))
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
                    // A series that ends early stops at its last label.
                    let wide = (w / count * values.len().saturating_sub(1) as f32).min(w - inset * 2.);
                    let inner = Bounds::new(b.origin + point(gpui_kit::px(inset), gpui_kit::px(0.)), size(gpui_kit::px(wide), b.size.height));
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
                            div()
                                .relative()
                                .flex_1()
                                .h_full()
                                .child(plot.absolute().size_full())
                                .children(points.iter().zip(&labels).map(|((x, y), label)| div().absolute().left(relative(*x)).top(px(y * height - 20.)).pl(px(6.)).text_size(px(11.)).text_color(c.muted_fg).child(label.clone())))
                                .child(hover::layer(v, path, &points, c, window, cx)),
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
        self.drawn.clear();
        let tree = self.tree();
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
        assert_eq!(ticks(3e9, 3e9), [3e9], "a flat line stands at its own number");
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
        assert_eq!(["\u{3000}ok", "\u{2009}no, later", " Yes ok", "fine", ""].map(stated), [Some(("ok", "success", "")), Some(("no", "error", "later")), Some(("Yes", "success", "ok")), None, None]);
        assert_eq!(state_tone("Pending"), Some("neutral"), "what has not begun is no warning");
    }

    #[test]
    fn a_rule_says_what_is_wrong() {
        assert!(breaks(&json!({"required": true}), " ").is_some());
        assert!(breaks(&json!({"email": true}), "a@b").is_some());
        assert_eq!(breaks(&json!({"email": true, "minLength": 3}), "a@b.co"), None);
        assert_eq!(breaks(&Value::Null, ""), None);
        let broken = |rule: Value, values: [&str; 3]| values.map(|value| breaks(&rule, value).is_some());
        assert_eq!(broken(json!({"url": true}), ["https://a.dev/x", "a.dev", "https://"]), [false, true, true]);
        assert_eq!(broken(json!({"numeric": true}), ["-3.5", "12 GB", "many"]), [false, false, true]);
        assert_eq!(broken(json!({"min": 2, "max": 10}), ["2", "1", "10.5"]), [false, true, true]);
        assert_eq!(broken(json!({"pattern": "^[A-Z]{2}$"}), ["AB", "ab", ""]), [false, true, false]);
        assert_eq!(broken(json!({"minLength": 2, "maxLength": 3}), ["ab", "a", "abcd"]), [false, true, true]);
        // One that is switched off, or that nobody can read, asks for nothing.
        assert_eq!(broken(json!({"required": false, "pattern": "("}), ["", " ", "a"]), [false; 3]);
        // A rule of its own that cannot be read here is not passed over in silence.
        let ahead = json!({"pattern": "^(?=.*\\d).{8,}$"});
        assert_eq!([unchecked(&ahead, "short"), unchecked(&ahead, ""), unchecked(&json!({"pattern": "^a$"}), "b"), unchecked(&Value::Null, "b")], [true, false, false, false]);
    }

    /// The fields of a view, which may be one form.
    fn fields(view: &View) -> Vec<Value> {
        let tree = view.tree().unwrap();
        let mut fields = Vec::new();
        fields_of(if tree["$"] == "Form" { &tree["children"] } else { &tree }, &mut fields);
        fields
    }

    /// A view with the fields of its form.
    fn form(code: &str) -> (View, Vec<Value>) {
        let view = View::new(code.into());
        let fields = fields(&view);
        (view, fields)
    }

    #[test]
    fn a_form_is_stopped_by_every_field_that_breaks_a_rule() {
        let (mut view, fields) = form("$mail = \"a@b\"\nroot = Form(\"f\", Button(\"Send\"), [Input(\"who\", null, \"text\", {required: true}), Input(\"mail\", null, \"email\", {email: true}, $mail), Input(\"note\")])");
        let failing = |view: &View| view.failing(&fields).into_iter().map(|v| text(v, "name")).collect::<Vec<_>>();
        assert_eq!(failing(&view), ["who", "mail"]);
        assert!(view.told.is_empty());
        assert!(view.stopped(&fields));
        assert_eq!(view.told, HashSet::from(["f\nwho".to_string(), "$mail".to_string()]));
        view.keep(&fields[0], json!("Ada"));
        assert_eq!(failing(&view), ["mail"]);
        view.keep(&fields[1], json!("a@b.co"));
        assert!(!view.stopped(&fields));
        assert!(!view.stopped(&[]));
    }

    #[test]
    fn a_form_sends_what_its_untouched_fields_show() {
        let (mut view, fields) = form("$days = 7\nroot = Form(\"f\", Button(\"Send\"), [Input(\"who\", null, null, null, \"Ada\"), Slider(\"days\", 1, 30, 1, $days), Slider(\"limit\", 0, 9), Checkbox(\"loud\", \"Loud\", false), Input(\"note\"), Rank(\"order\", [\"a\", \"b\"])])");
        assert_eq!(view.message("Go".into(), &fields), "Go\nwho: Ada\ndays: 7\nloud: false\norder: a > b");
        view.keep(&fields[0], json!(""));
        view.keep(&fields[1], json!(9));
        assert_eq!(view.message("Go".into(), &fields), "Go\ndays: 9\nloud: false\norder: a > b");
        assert_eq!(view.message("Go".into(), &[]), "Go");
    }

    #[test]
    fn a_reset_leaves_a_field_as_it_started() {
        let (mut view, fields) = form("$who = \"Ada\"\nroot = Stack([Input(\"name\", null, null, {minLength: 2}, $who), Input(\"free\", null, null, null, $free), Input(\"own\")])");
        fields.iter().zip(["x", "y", "z"]).for_each(|(v, said)| view.keep(v, json!(said)));
        view.turn(&json!({"$do": "reset", "names": ["who", "free"]}));
        assert_eq!(fields.iter().map(|v| view.held(v)).collect::<Vec<_>>(), [json!("Ada"), Value::Null, json!("z")]);
        // What the reader wrote in a field of its own is not the variable's to take.
        assert_eq!((view.fields.len(), &view.told), (1, &HashSet::from(["own".to_string()])));
        view.turn(&json!({"$do": "set", "name": "who", "value": "Bo"}));
        assert_eq!(view.message("Go".into(), &fields), "Go\nname: Bo\nown: z");
    }

    #[test]
    fn a_form_in_a_form_keeps_its_fields_to_itself() {
        let (mut view, outer) = form("root = Form(\"outer\", Button(\"Send\"), [Input(\"email\", null, null, null, \"a\"), Form(\"inner\", Button(\"Save\"), [Input(\"email\", null, null, {required: true})])])");
        let mut inner = Vec::new();
        fields_of(&view.tree().unwrap()["children"][1]["children"], &mut inner);
        assert_eq!((outer.len(), inner.len()), (1, 1));
        assert!(!view.stopped(&outer) && view.stopped(&inner));
        view.keep(&inner[0], json!("b"));
        assert_eq!([view.message("Go".into(), &outer), view.message("Go".into(), &inner)], ["Go\nemail: a", "Go\nemail: b"]);
    }

    fn page<'a>(code: &str, streaming: bool, cx: &'a mut TestAppContext) -> (Entity<View>, &'a mut VisualTestContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            crate::theme::apply(None, cx);
        });
        let mut view = View::new(code.into());
        view.streaming = streaming;
        let (view, cx) = cx.add_window_view(move |_, _| view);
        cx.run_until_parked();
        (view, cx)
    }

    /// More of the program is there.
    fn arrive(view: &Entity<View>, code: &str, streaming: bool, cx: &mut VisualTestContext) {
        view.update(cx, |view, cx| {
            (view.program, view.code, view.streaming) = (Program::parse(code), code.into(), streaming);
            cx.notify();
        });
        cx.run_until_parked();
    }

    fn line_of(view: &Entity<View>, v: Value, path: &str, cx: &mut VisualTestContext) -> Entity<InputState> {
        view.read_with(cx, |view, _| match view.controls.get(&control(&v, path)) {
            Some(Control::Line(input, _)) => input.clone(),
            _ => panic!("no line at {path}"),
        })
    }

    fn write(input: &Entity<InputState>, said: &str, cx: &mut VisualTestContext) {
        let said = said.to_string();
        cx.update(|window, cx| input.update(cx, |i, cx| i.replace_all(said, window, cx)));
        cx.run_until_parked();
    }

    #[gpui_kit::test]
    fn a_field_drawn_before_all_of_it_was_there_sends_what_it_shows(cx: &mut TestAppContext) {
        let (view, cx) = page("root = Form(\"f\", Button(\"Send\"), [Input(\"who\"", true, cx);
        let own = json!({"$": "Input", "name": "who", "$form": "f"});
        let first = line_of(&view, own.clone(), "root.0", cx);
        arrive(&view, "root = Form(\"f\", Button(\"Send\"), [Input(\"who\", \"Your name\", \"password\"", true, cx);
        assert_eq!(line_of(&view, own, "root.0", cx), first);
        assert_eq!(first.read_with(cx, |i, _| (i.presentation().is_masked(), i.presentation().placeholder().to_string())), (true, "Your name".to_string()));
        arrive(&view, "$who = \"Bo\"\nroot = Form(\"f\", Button(\"Send\"), [Input(\"who\", \"Your name\", \"text\", null, $who)])", false, cx);
        let bound = line_of(&view, json!({"$": "Input", "name": "who", "$bind": "who"}), "root.0", cx);
        assert_eq!(bound.read_with(cx, |i, _| i.value().to_string()), "Bo");
        write(&bound, "Ada", cx);
        assert_eq!(view.read_with(cx, |view, _| view.message("Go".into(), &fields(view))), "Go\nwho: Ada");
    }

    #[gpui_kit::test]
    fn a_field_that_comes_to_stand_in_another_s_place_is_its_own(cx: &mut TestAppContext) {
        let (view, cx) = page("$k = \"y\"\nroot = Stack([$k == \"x\" ? Input(\"detail\") : null, Input(\"note\")])", false, cx);
        let note = line_of(&view, json!({"$": "Input", "name": "note"}), "root.0", cx);
        write(&note, "first", cx);
        view.update(cx, |view, cx| {
            view.vars.insert("k".into(), json!("x"));
            cx.notify();
        });
        cx.run_until_parked();
        let detail = line_of(&view, json!({"$": "Input", "name": "detail"}), "root.0", cx);
        write(&detail, "second", cx);
        view.read_with(cx, |view, _| assert_eq!(view.fields, HashMap::from([("note".to_string(), json!("first")), ("detail".to_string(), json!("second"))])));
    }

    #[gpui_kit::test]
    fn a_slider_takes_the_range_that_came_late(cx: &mut TestAppContext) {
        let (view, cx) = page("root = Slider(\"days\"", true, cx);
        let own = json!({"$": "Slider", "name": "days"});
        view.update(cx, |view, cx| view.set(&own, json!(80), cx));
        cx.run_until_parked();
        arrive(&view, "root = Slider(\"days\", 1, 30, 1)", false, cx);
        view.read_with(cx, |view, cx| {
            let Some(Control::Slide(state, _)) = view.controls.get(&control(&own, "root")) else { panic!("no slider") };
            assert_eq!((state.read(cx).min_value(), state.read(cx).max_value()), (1., 30.));
            assert_eq!(view.fields.get("days"), Some(&json!(30)));
        });
    }

    #[gpui_kit::test]
    fn a_cell_is_edited_once_it_is_whole_and_shows_all_of_it(cx: &mut TestAppContext) {
        let table = |cell: &str| format!("root = EditableTable(\"t\", [\"Task\", \"Left\"], [[\"a\", \"{cell}\"]])");
        let cell = |kind: &str| json!({"$": kind, "name": "root-t-0-1"});
        let (view, cx) = page("root = EditableTable(\"t\", [\"Task\", \"Left\"], [[\"a\", \"3", true, cx);
        assert!(view.read_with(cx, |view, _| view.controls.is_empty()));
        arrive(&view, &table("3"), false, cx);
        line_of(&view, cell("Figure"), "root-t-0-1", cx);
        // Its column is one of words now, and takes them.
        arrive(&view, &table("3 days left"), false, cx);
        assert_eq!(line_of(&view, cell("Text"), "root-t-0-1", cx).read_with(cx, |i, _| i.value().to_string()), "3 days left");
    }

    #[test]
    fn a_range_runs_from_its_earlier_day() {
        let [a, b] = ["2026-12-27", "2027-01-03"].map(|raw| day(raw).unwrap());
        assert_eq!(dates(Some(a), None, true), "2026-12-27/2026-12-27");
        assert_eq!([dates(Some(b), Some(a), true), dates(Some(a), Some(b), true)], ["2026-12-27/2027-01-03", "2026-12-27/2027-01-03"]);
        assert_eq!([dates(Some(a), None, false), dates(None, Some(a), true)], ["2026-12-27", ""]);
        assert_eq!(dates_said("2026-12-27/2027-01-03", true).unwrap(), "Dec 27, 2026 \u{2013} Jan 3, 2027");
        assert_eq!(dates_said("2026-12-27/2026-12-27", true).unwrap(), "Dec 27, 2026");
        assert_eq!(["", "2026-2-3", "2026-02-30", "soon"].map(day), [None; 4]);
        // The month hands a day over as a moment, and it comes back as the same day.
        assert_eq!([a, b].map(|on| model::day_of(model::noon(on))), [a, b]);
    }

    #[test]
    fn a_verdict_is_read_off_the_first_word() {
        assert_eq!(["Yes", "no, too slow", "Partly: two of five", "N/A \u{2014} no server"].map(verdict), [Some(("yes", "")), Some(("no", "too slow")), Some(("partial", "two of five")), Some(("n/a", "no server"))]);
        assert_eq!(["", "None", "no-op", "done", "Not yet"].map(verdict), [None; 5]);
    }

    #[test]
    fn a_column_takes_what_its_cells_hold() {
        let columns = ["Item", "Price", "Due", "Status", "Note"].map(String::from);
        let rows = [json!(["a", "$1,200", "2026-12-27", "open", "1 of 2"]), json!(["b", "**12%**", "", "odd", "2026-12-27"])];
        assert_eq!(kinds(&columns, &rows, &json!({"Status": ["open", "closed"]})), [Kind::Text, Kind::Figure, Kind::Day, Kind::Choice(vec!["open".into(), "closed".into()]), Kind::Text]);
        assert_eq!(kinds(&columns[1..2], &[], &Value::Null), [Kind::Text]);
    }
}
