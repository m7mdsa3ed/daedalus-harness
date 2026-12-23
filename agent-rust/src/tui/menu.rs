//! What takes the composer's place: a list to pick from, a permission to give,
//! a form to fill in.

use super::editor::Editor;
use super::text::{block, clean, fit, width, wrap};
use super::theme::{self, accent, bold, faint, fg, muted};
use crate::client::Question;
use crate::util::{Json, num};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::text::{Line, Span};
use serde_json::{Map, Value, json};

/// Rows of a list on the screen at once.
const ROWS: usize = 10;

#[derive(Clone, Default)]
pub struct Choice {
    pub id: String,
    pub label: String,
    pub detail: String,
    /// The one in force.
    pub on: bool,
}

/// What a list is of, which is what picking from it does.
#[derive(Clone, PartialEq)]
pub enum Of {
    Modes,
    Options,
    Values(String),
    Sessions,
    Jobs,
}

pub struct Picker {
    pub of: Of,
    title: String,
    hint: &'static str,
    choices: Vec<Choice>,
    filter: String,
    at: usize,
    /// Asked to delete, and waiting to be asked again.
    pub sure: Option<String>,
}

fn row(marked: bool, label: Vec<Span<'static>>, detail: &str, room: usize) -> Line<'static> {
    let mut line = vec![if marked { Span::styled("❯ ", accent()) } else { Span::raw("  ") }];
    line.extend(label);
    let used: usize = line.iter().map(|s| width(&s.content)).sum();
    if !detail.is_empty() && used + 4 < room {
        line.push(Span::styled(format!("  {}", fit(&detail.replace('\n', " "), room - used - 2)), muted()));
    }
    Line::from(line)
}

/// The part of a list that is on the screen, with the marked row in it.
pub fn window(at: usize, total: usize) -> std::ops::Range<usize> {
    let from = at.saturating_sub(ROWS / 2).min(total.saturating_sub(ROWS));
    from..(from + ROWS).min(total)
}

impl Picker {
    pub fn new(of: Of, title: impl Into<String>, hint: &'static str, choices: Vec<Choice>) -> Self {
        let at = choices.iter().position(|c| c.on).unwrap_or(0);
        Self { of, title: title.into(), hint, choices, filter: String::new(), at, sure: None }
    }

    fn found(&self) -> Vec<&Choice> {
        let words: Vec<String> = self.filter.to_lowercase().split_whitespace().map(String::from).collect();
        let has = |c: &&Choice| {
            let text = format!("{} {} {}", c.id, c.label, c.detail).to_lowercase();
            words.iter().all(|w| text.contains(w.as_str()))
        };
        self.choices.iter().filter(has).collect()
    }

    pub fn chosen(&self) -> Option<&Choice> {
        self.found().get(self.at).copied()
    }

    /// Move, or narrow the list. False for a key that means something else.
    pub fn key(&mut self, key: KeyEvent) -> bool {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let last = self.found().len().saturating_sub(1);
        match key.code {
            KeyCode::Up => self.at = self.at.checked_sub(1).unwrap_or(last),
            KeyCode::Down | KeyCode::Tab => self.at = if self.at >= last { 0 } else { self.at + 1 },
            KeyCode::Char('p') if ctrl => self.at = self.at.saturating_sub(1),
            KeyCode::Char('n') if ctrl => self.at = (self.at + 1).min(last),
            KeyCode::PageUp => self.at = self.at.saturating_sub(ROWS),
            KeyCode::PageDown => self.at = (self.at + ROWS).min(last),
            KeyCode::Home => self.at = 0,
            KeyCode::End => self.at = last,
            KeyCode::Backspace => {
                self.filter.pop();
                self.at = 0;
            }
            KeyCode::Char(c) if !ctrl => {
                self.filter.push(c);
                self.at = 0;
            }
            _ => return false,
        }
        self.sure = None;
        true
    }

    /// The same list, as it is now.
    pub fn refresh(&mut self, choices: Vec<Choice>) {
        self.choices = choices;
        self.at = self.at.min(self.found().len().saturating_sub(1));
    }

    pub fn remove(&mut self, id: &str) {
        self.choices.retain(|c| c.id != id);
        self.at = self.at.min(self.found().len().saturating_sub(1));
    }

    pub fn draw(&self, room: usize) -> Vec<Line<'static>> {
        let mut head = vec![Span::styled(self.title.clone(), bold())];
        if !self.filter.is_empty() {
            head.push(Span::styled(format!("  /{}", self.filter), accent()));
        }
        let mut out = vec![Line::from(head)];
        let found = self.found();
        if found.is_empty() {
            out.push(Line::styled("  nothing here", muted()));
        }
        for i in window(self.at, found.len()) {
            let c = found[i];
            let tick = if c.on { Span::styled("● ", fg(theme::GOOD)) } else { Span::raw("  ") };
            let style = if i == self.at { accent() } else { Default::default() };
            let label = Span::styled(fit(&c.label.replace('\n', " "), room.saturating_sub(5)), style);
            out.push(row(i == self.at, vec![tick, label], &c.detail, room));
        }
        let hint = match &self.sure {
            Some(_) => "press ctrl+d again to delete it for good",
            None => self.hint,
        };
        out.push(Line::styled(format!("  {hint}"), if self.sure.is_some() { fg(theme::BAD) } else { faint() }));
        out
    }
}

/// A tool that wants to run.
pub struct Permission {
    pub question: Question,
    at: usize,
}

impl Permission {
    pub fn new(question: Question) -> Self {
        Self { question, at: 0 }
    }

    /// The option a key picks, by its id.
    pub fn key(&mut self, key: KeyEvent) -> Option<String> {
        let options = self.question.params.list("options");
        let kind = |kind: &str| options.iter().find(|o| o.text("kind") == Some(kind)).or(options.last());
        let picked = match key.code {
            KeyCode::Up | KeyCode::BackTab => {
                self.at = self.at.checked_sub(1).unwrap_or(options.len().saturating_sub(1));
                return None;
            }
            KeyCode::Down | KeyCode::Tab => {
                self.at = (self.at + 1) % options.len().max(1);
                return None;
            }
            KeyCode::Enter => options.get(self.at),
            KeyCode::Char(c) if c.is_ascii_digit() => options.get((c as usize).checked_sub('1' as usize)?),
            KeyCode::Char('y') => kind("allow_once"),
            KeyCode::Char('a') => kind("allow_always"),
            KeyCode::Char('n') | KeyCode::Esc => kind("reject_once"),
            _ => None,
        };
        picked?.text("optionId").map(String::from)
    }

    pub fn draw(&self, room: usize, waiting: usize) -> Vec<Line<'static>> {
        let call = &self.question.params["toolCall"];
        let title = clean(call.text("title").unwrap_or("a tool"));
        let command = call["rawInput"].text("command").map(clean);
        let mut head = vec![Span::styled("Allow this? ", bold().fg(theme::WARN))];
        let bar = [Span::styled("  │ ", fg(theme::WARN))];
        let mut out = Vec::new();
        if let Some(command) = command {
            out.extend(clipped(block(&command, fg(theme::CODE), room, &bar)));
        } else {
            head.push(Span::raw(title));
            // What it is called with, where that is not already on the screen.
            let input = &call["rawInput"];
            if call.text("kind") != Some("edit") && input.as_object().is_some_and(|i| !i.is_empty()) {
                let input = serde_json::to_string_pretty(input).unwrap_or_default();
                out.extend(clipped(block(&clean(&input), muted(), room, &bar)));
            }
        }
        if waiting > 0 {
            head.push(Span::styled(format!("  and {waiting} more after it"), muted()));
        }
        out.splice(0..0, wrap(&head, room, &[], &[]));
        for (i, option) in self.question.params.list("options").iter().enumerate() {
            let label = option.text("name").unwrap_or_default().to_string();
            let key = match option.text("kind") {
                Some("allow_once") => "y",
                Some("allow_always") => "a",
                Some("reject_once") => "n",
                _ => "",
            };
            let style = if i == self.at { accent() } else { Default::default() };
            out.push(row(i == self.at, vec![Span::styled(format!("{}. {label}", i + 1), style)], key, room));
        }
        out
    }
}

/// Enough of something long to judge it by, on a screen that has to hold more.
fn clipped(mut lines: Vec<Line<'static>>) -> Vec<Line<'static>> {
    const MOST: usize = 12;
    if lines.len() > MOST {
        let hidden = lines.len() - MOST;
        lines.truncate(MOST);
        lines.push(Line::styled(format!("  │ … {hidden} more lines"), fg(theme::WARN)));
    }
    lines
}

enum Input {
    /// One of these, or any number of them.
    Choice { options: Vec<Choice>, many: bool, at: usize },
    Text { editor: Box<Editor>, number: bool, whole: bool },
}

struct Field {
    key: String,
    title: String,
    detail: String,
    required: bool,
    input: Input,
}

/// Questions, one at a time.
pub struct Form {
    pub question: Question,
    fields: Vec<Field>,
    at: usize,
    wrong: Option<&'static str>,
}

pub enum Filled {
    Accept(Value),
    Decline,
}

impl Form {
    pub fn new(question: Question) -> Self {
        let schema = &question.params["requestedSchema"];
        let required = |key: &str| schema.list("required").iter().any(|r| r.as_str() == Some(key));
        let fields = schema["properties"].as_object().into_iter().flatten();
        let fields = fields.map(|(key, spec)| field(key, spec, required(key))).collect();
        Self { question, fields, at: 0, wrong: None }
    }

    pub fn paste(&mut self, text: &str) {
        if let Some(Field { input: Input::Text { editor, .. }, .. }) = self.fields.get_mut(self.at) {
            editor.insert(text);
        }
    }

    pub fn key(&mut self, key: KeyEvent) -> Option<Filled> {
        self.wrong = None;
        if key.code == KeyCode::Esc {
            return Some(Filled::Decline);
        }
        if key.code == KeyCode::BackTab {
            self.at = self.at.saturating_sub(1);
            return None;
        }
        let Some(field) = self.fields.get_mut(self.at) else {
            // A page to visit, or a plain yes or no.
            return (key.code == KeyCode::Enter).then(|| Filled::Accept(json!({})));
        };
        let newline = key.modifiers.intersects(KeyModifiers::ALT | KeyModifiers::SHIFT);
        if key.code == KeyCode::Enter && !newline {
            if let Some(why) = field.refuses() {
                self.wrong = Some(why);
                return None;
            }
            if self.at + 1 < self.fields.len() {
                self.at += 1;
                return None;
            }
            let values: Map<String, Value> = self.fields.iter().filter_map(|f| Some((f.key.clone(), f.value()?))).collect();
            return Some(Filled::Accept(values.into()));
        }
        match &mut field.input {
            Input::Text { editor, .. } => {
                if key.code == KeyCode::Enter {
                    editor.insert("\n");
                } else {
                    editor.key(key);
                }
            }
            Input::Choice { options, many, at } => {
                let last = options.len().saturating_sub(1);
                match key.code {
                    KeyCode::Up => *at = at.checked_sub(1).unwrap_or(last),
                    KeyCode::Down | KeyCode::Tab => *at = if *at >= last { 0 } else { *at + 1 },
                    KeyCode::Char(' ') if *many => options[*at].on = !options[*at].on,
                    KeyCode::Char(c) if c.is_ascii_digit() => {
                        if let Some(n) = (c as usize).checked_sub('1' as usize).filter(|n| *n <= last) {
                            *at = n;
                            if *many {
                                options[n].on = !options[n].on;
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        None
    }

    pub fn draw(&self, room: usize) -> Vec<Line<'static>> {
        let params = &self.question.params;
        let message = clean(params.text("message").unwrap_or_default());
        let many = self.fields.len() > 1;
        let mut out = Vec::new();
        let titled = self.fields.get(self.at).is_some_and(|f| f.title == message);
        if !titled {
            out.extend(wrap(&[Span::styled(message, if many { muted() } else { bold() })], room, &[], &[]));
        }
        let Some(field) = self.fields.get(self.at) else {
            if let Some(url) = params.text("url") {
                out.extend(block(&clean(url), accent(), room, &[Span::raw("  ")]));
            }
            out.push(Line::styled("  enter: go on · esc: decline", faint()));
            return out;
        };
        let mut head = vec![Span::styled(field.title.clone(), bold())];
        if many {
            head.push(Span::styled(format!("  {} of {}", self.at + 1, self.fields.len()), muted()));
        }
        out.extend(wrap(&head, room, &[], &[]));
        if !field.detail.is_empty() {
            out.extend(block(&field.detail, muted(), room, &[]));
        }
        let hint = match &field.input {
            Input::Text { editor, .. } => {
                let (rows, cursor) = editor.rows(room.saturating_sub(2));
                for (i, text) in rows.iter().enumerate() {
                    let mut line = vec![Span::styled(if i == 0 { "› " } else { "  " }, accent())];
                    if i == cursor.0 {
                        // Drawn, since the terminal's own is the composer's.
                        let at = text.char_indices().scan(0, |used, (at, c)| {
                            let from = *used;
                            *used += width(c.encode_utf8(&mut [0; 4]));
                            Some((at, from))
                        });
                        let at = at.into_iter().find(|(_, from)| *from >= cursor.1).map_or(text.len(), |(at, _)| at);
                        let under = text[at..].chars().next().unwrap_or(' ');
                        line.push(Span::raw(text[..at].to_string()));
                        line.push(Span::styled(under.to_string(), accent().add_modifier(ratatui::style::Modifier::REVERSED)));
                        line.push(Span::raw(text.get(at + under.len_utf8()..).unwrap_or_default().to_string()));
                    } else {
                        line.push(Span::raw(text.clone()));
                    }
                    out.push(Line::from(line));
                }
                "enter: next · alt+enter: new line · shift+tab: back · esc: decline"
            }
            Input::Choice { options, many, at } => {
                for i in window(*at, options.len()) {
                    let option = &options[i];
                    let tick = match (many, option.on) {
                        (true, true) => Span::styled("[x] ", fg(theme::GOOD)),
                        (true, false) => Span::styled("[ ] ", muted()),
                        _ => Span::raw(""),
                    };
                    let style = if i == *at { accent() } else { Default::default() };
                    out.push(row(i == *at, vec![tick, Span::styled(option.label.clone(), style)], &option.detail, room));
                }
                if *many { "space: mark · enter: next · shift+tab: back · esc: decline" } else { "enter: pick · shift+tab: back · esc: decline" }
            }
        };
        match self.wrong {
            Some(why) => out.push(Line::styled(format!("  {why}"), fg(theme::BAD))),
            None => out.push(Line::styled(format!("  {hint}"), faint())),
        }
        out
    }
}

fn field(key: &str, spec: &Value, required: bool) -> Field {
    let kind = spec.text("type").unwrap_or("string");
    let named = |spec: &Value| -> Vec<Choice> {
        let titled = if spec.list("oneOf").is_empty() { spec.list("anyOf") } else { spec.list("oneOf") };
        let titled = titled.iter().map(|o| {
            let id = o.text("const").unwrap_or_default().to_string();
            Choice {
                label: clean(o.text("title").unwrap_or(&id)),
                detail: clean(o.text("description").unwrap_or_default()),
                on: false,
                id,
            }
        });
        let plain = spec.list("enum").iter().filter_map(Value::as_str).enumerate().map(|(i, id)| Choice {
            id: id.into(),
            label: clean(spec.list("enumNames").get(i).and_then(Value::as_str).unwrap_or(id)),
            ..Choice::default()
        });
        titled.chain(plain).collect()
    };
    let standing = &spec["default"];
    let input = match kind {
        "boolean" => {
            let choice = |id: &str, label: &str| Choice { id: id.into(), label: label.into(), ..Choice::default() };
            let at = usize::from(standing.as_bool() == Some(false));
            Input::Choice { options: vec![choice("true", "Yes"), choice("false", "No")], many: false, at }
        }
        "array" => {
            let mut options = named(&spec["items"]);
            for option in &mut options {
                option.on = spec.list("default").iter().any(|d| d.as_str() == Some(&option.id));
            }
            Input::Choice { options, many: true, at: 0 }
        }
        _ => match named(spec) {
            options if !options.is_empty() => {
                let at = options.iter().position(|o| standing.as_str() == Some(&o.id)).unwrap_or(0);
                Input::Choice { options, many: false, at }
            }
            _ => {
                let mut editor = Editor::default();
                match standing {
                    Value::Null => {}
                    Value::String(text) => editor.set(text.clone()),
                    other => editor.set(other.to_string()),
                }
                Input::Text { editor: Box::new(editor), number: matches!(kind, "number" | "integer"), whole: kind == "integer" }
            }
        },
    };
    Field {
        key: key.into(),
        title: clean(spec.text("title").unwrap_or(key)),
        detail: clean(spec.text("description").unwrap_or_default()),
        required,
        input,
    }
}

impl Field {
    fn refuses(&self) -> Option<&'static str> {
        match &self.input {
            Input::Text { editor, number, whole } => {
                let text = editor.text().trim();
                if text.is_empty() {
                    return self.required.then_some("this one has to be answered");
                }
                let n = text.parse::<f64>().ok().filter(|n| n.is_finite());
                match n {
                    None if *number => Some("that is not a number"),
                    Some(n) if *whole && n.fract() != 0.0 => Some("that is not a whole number"),
                    _ => None,
                }
            }
            Input::Choice { .. } => None,
        }
    }

    /// `None` for one left unanswered.
    fn value(&self) -> Option<Value> {
        match &self.input {
            Input::Text { editor, .. } if editor.text().trim().is_empty() => None,
            Input::Text { editor, number: true, .. } => editor.text().trim().parse().ok().map(num),
            Input::Text { editor, .. } => Some(editor.text().into()),
            Input::Choice { options, many: true, .. } => {
                Some(options.iter().filter(|o| o.on).map(|o| Value::String(o.id.clone())).collect())
            }
            Input::Choice { options, at, .. } => {
                let id = &options.get(*at)?.id;
                // A yes or no is not its spelling.
                let yes_or_no = options.len() == 2 && options[0].id == "true" && options[1].id == "false" && options[0].label == "Yes";
                Some(if yes_or_no { (id == "true").into() } else { id.clone().into() })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tui::text::shown;

    fn press(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn a_list_narrows_as_it_is_typed_at() {
        let choice = |id: &str, on| Choice { id: id.into(), label: id.into(), detail: String::new(), on };
        let mut picker = Picker::new(Of::Modes, "Model", "", vec![choice("gpt", false), choice("glm", true), choice("kimi", false)]);
        assert_eq!(picker.chosen().unwrap().id, "glm");
        "ki".chars().for_each(|c| assert!(picker.key(press(KeyCode::Char(c)))));
        assert_eq!(picker.chosen().unwrap().id, "kimi");
        picker.key(press(KeyCode::Char('z')));
        assert!(picker.chosen().is_none());
        assert_eq!(shown(&picker.draw(40))[..2], ["Model  /kiz", "  nothing here"]);
        assert_eq!((window(0, 3), window(20, 40), window(39, 40)), (0..3, 15..25, 30..40));
    }

    #[test]
    fn a_form_answers_in_the_types_it_was_asked_in() {
        let (question, _wait) = Question::new(json!({ "message": "Tell me", "requestedSchema": {
            "required": ["n"],
            "properties": {
                "c": { "type": "string", "title": "Colour", "oneOf": [{ "const": "r", "title": "Red" }, { "const": "b", "title": "Blue" }] },
                "n": { "type": "integer", "title": "How many" },
                "ok": { "type": "boolean", "default": false },
                "many": { "type": "array", "items": { "enum": ["x", "y"] } },
                "why": { "type": "string" },
            },
        } }));
        let mut form = Form::new(question);
        form.key(press(KeyCode::Down));
        assert!(form.key(press(KeyCode::Enter)).is_none());
        // Refused while it is empty, and while it is not a number.
        form.key(press(KeyCode::Enter));
        assert!(form.wrong.is_some());
        "3x".chars().for_each(|c| assert!(form.key(press(KeyCode::Char(c))).is_none()));
        form.key(press(KeyCode::Enter));
        assert!(form.wrong.is_some());
        form.key(press(KeyCode::Backspace));
        form.key(press(KeyCode::Enter));
        form.key(press(KeyCode::Enter));
        form.key(press(KeyCode::Char('2')));
        form.key(press(KeyCode::Enter));
        let Some(Filled::Accept(values)) = form.key(press(KeyCode::Enter)) else { panic!("not sent") };
        assert_eq!(values, json!({ "c": "b", "n": 3, "ok": false, "many": ["y"] }));
    }
}
