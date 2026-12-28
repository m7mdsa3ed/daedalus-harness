//! What the agent is waiting on: a permission, or a form of questions.

use crate::theme::px;
use crate::{
    fold::{Ask, Tool, text},
    i,
    live::LiveHandle,
    theme::{Colors, MONO, colors},
    tools,
    transcript::{code_pane, diff, kind_glyph, prose},
    ui::{self, Look, button, col, icon, row},
};
use crate::ui::Input;
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Map, Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FieldKind {
    Select,
    Multi,
    Text,
    Number,
    Boolean,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Choice {
    pub value: String,
    pub label: String,
    pub description: Option<String>,
    /// A mockup or a snippet to compare with the other choices'.
    pub preview: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Field {
    pub key: String,
    /// The sibling a typed answer goes in, when the form has one for this question.
    pub custom_key: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub kind: FieldKind,
    pub choices: Vec<Choice>,
    pub required: bool,
}

/// A form's questions, read from its JSON schema.
pub fn fields(schema: &Value) -> Vec<Field> {
    let Some(properties) = schema["properties"].as_object() else { return Vec::new() };
    let custom_of = |prop: &Value| {
        let marker = &prop["_meta"]["_askUserQuestionCustomAnswer"];
        (marker["isCustomAnswer"] == true).then(|| text(&marker["questionId"])).flatten()
    };
    let mut custom: HashMap<String, String> = HashMap::new();
    for (key, prop) in properties {
        if let Some(target) = custom_of(prop) {
            custom.entry(target).or_insert_with(|| key.clone());
        }
    }
    let choices = |list: &Value| -> Vec<Choice> {
        list.as_array()
            .into_iter()
            .flatten()
            .filter_map(|o| match o {
                Value::String(s) => Some(Choice { value: s.clone(), label: s.clone(), description: None, preview: None }),
                o => {
                    let value = o["const"].as_str()?.to_string();
                    Some(Choice { label: text(&o["title"]).unwrap_or_else(|| value.clone()), description: text(&o["description"]), preview: text(&o["_meta"]["_claude/askUserQuestionOption"]["preview"]), value })
                }
            })
            .collect()
    };
    let either = |a: &Value, b: &Value| if a.is_array() { choices(a) } else { choices(b) };
    properties
        .iter()
        .filter(|(key, prop)| !custom_of(prop).is_some_and(|t| custom.get(&t) == Some(key) && properties.contains_key(&t)))
        .map(|(key, prop)| {
            let (kind, choices) = match prop["type"].as_str() {
                Some("array") => {
                    let list = either(&prop["items"]["anyOf"], &prop["items"]["enum"]);
                    (if list.is_empty() { FieldKind::Text } else { FieldKind::Multi }, list)
                }
                Some("boolean") => {
                    let yes = |v: &str, l: &str| Choice { value: v.into(), label: l.into(), description: None, preview: None };
                    (FieldKind::Boolean, vec![yes("true", "Yes"), yes("false", "No")])
                }
                Some("number" | "integer") => (FieldKind::Number, Vec::new()),
                _ => {
                    let list = either(&prop["oneOf"], &prop["enum"]);
                    (if list.is_empty() { FieldKind::Text } else { FieldKind::Select }, list)
                }
            };
            Field {
                key: key.clone(),
                custom_key: custom.get(key).cloned(),
                title: text(&prop["title"]),
                description: text(&prop["description"]),
                kind,
                choices,
                required: schema["required"].as_array().is_some_and(|r| r.iter().any(|k| k == key)),
            }
        })
        .collect()
}

/// The form's answer: what was picked, with what was typed put where the form asked for it.
pub fn answers(fields: &[Field], picked: &HashMap<String, Vec<String>>, typed: &HashMap<String, String>) -> Map<String, Value> {
    let mut out = Map::new();
    for field in fields {
        let picks = picked.get(&field.key).cloned().unwrap_or_default();
        let said = typed.get(&field.key).map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
        let custom = field.custom_key.as_ref().unwrap_or(&field.key);
        match field.kind {
            FieldKind::Select => match (said, picks.last()) {
                (Some(said), _) => {
                    out.insert(custom.clone(), json!(said));
                }
                (None, Some(pick)) => {
                    out.insert(field.key.clone(), json!(pick));
                }
                _ => {}
            },
            FieldKind::Multi => {
                if !picks.is_empty() {
                    out.insert(field.key.clone(), json!(picks));
                }
                if let Some(said) = said {
                    if field.custom_key.is_some() {
                        out.insert(custom.clone(), json!(said));
                    } else {
                        out.insert(field.key.clone(), json!(picks.into_iter().chain([said]).collect::<Vec<_>>()));
                    }
                }
            }
            FieldKind::Boolean => {
                if let Some(pick) = picks.last() {
                    out.insert(field.key.clone(), json!(pick == "true"));
                }
            }
            FieldKind::Number => {
                if let Some(n) = said.and_then(|s| s.parse::<f64>().ok()) {
                    let whole = n.fract() == 0.;
                    out.insert(field.key.clone(), if whole { json!(n as i64) } else { json!(n) });
                }
            }
            FieldKind::Text => {
                if let Some(said) = said {
                    out.insert(field.key.clone(), json!(said));
                }
            }
        }
    }
    out
}

fn answered(field: &Field, content: &Map<String, Value>) -> bool {
    content.contains_key(&field.key) || field.custom_key.as_ref().is_some_and(|k| content.contains_key(k))
}

/// The first question still owed an answer. One that may be skipped has to be skipped on purpose.
fn owed(fields: &[Field], content: &Map<String, Value>, skipped: &HashSet<String>) -> Option<usize> {
    fields.iter().position(|f| !answered(f, content) && (f.required || !skipped.contains(&f.key)))
}

thread_local! {
    /// The cards there are, for whoever has to give one the keys without knowing the page it is on: the thread, the
    /// request and the card's own handle.
    static CARDS: RefCell<Vec<(EntityId, String, WeakFocusHandle)>> = const { RefCell::new(Vec::new()) };
}

/// Give the keys to the question of this thread that has waited longest. Says whether there is one.
pub fn focus_first(live: &LiveHandle, window: &mut Window, cx: &mut App) -> bool {
    let data = &live.read(cx).data;
    let Some(first) = data.permissions.iter().chain(&data.elicitations).next().map(|ask| ask.request_id.clone()) else { return false };
    let cards: Vec<FocusHandle> = CARDS.with_borrow(|cards| cards.iter().filter(|(own, id, _)| *own == live.entity_id() && *id == first).filter_map(|(.., focus)| focus.upgrade()).collect());
    let seen: Vec<FocusHandle> = cards.iter().filter(|card| card.is_rendered(window)).cloned().collect();
    match (seen.as_slice(), cards.last()) {
        ([one], _) => window.focus(one, cx),
        ([], None) => return false,
        ([], Some(card)) => {
            // Out of sight above or below, it is not drawn, and keys would go nowhere.
            window.dispatch_action(Box::new(crate::keys::JumpToEnd), cx);
            window.focus(card, cx);
        }
        // The thread is open in more than one place. The one over this box is the nearest on the way back.
        (several, _) => {
            let mut been = Vec::new();
            loop {
                window.focus_prev(cx);
                match window.focused(cx) {
                    Some(now) if several.contains(&now) => break,
                    Some(now) if !been.contains(&now) => been.push(now),
                    _ => {
                        window.focus(&several[0], cx);
                        break;
                    }
                }
            }
        }
    }
    true
}

/// Where the arrows lead among the choices of a question. They stop at its ends.
fn along(key: &str, at: Option<usize>, count: usize) -> Option<usize> {
    let last = count.checked_sub(1)?;
    Some(match key {
        "down" => at.map_or(0, |n| (n + 1).min(last)),
        "up" => at.map_or(last, |n| n.saturating_sub(1)),
        "home" => 0,
        "end" => last,
        _ => return None,
    })
}

/// Where a card stands among what waits.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Place {
    /// In a frame of its own.
    Alone,
    /// In the frame it shares with other permissions, and which of them it is.
    Shared(usize),
}

pub struct AskCard {
    live: LiveHandle,
    pub place: Place,
    pub ask: Ask,
    permission: bool,
    fields: Vec<Field>,
    inputs: HashMap<String, Entity<InputState>>,
    picked: HashMap<String, Vec<String>>,
    /// The questions whose written answer counts: a choice made after it takes its place.
    written: HashSet<String>,
    skipped: HashSet<String>,
    /// Going on was refused, because the question in front has no answer.
    refused: bool,
    step: usize,
    /// The choice the arrows are on.
    at: Option<usize>,
    details: bool,
    pub focus: FocusHandle,
}

impl AskCard {
    pub fn new(live: LiveHandle, ask: Ask, permission: bool, window: &mut Window, cx: &mut Context<Self>) -> Self {
        // Narrowed by shape, never by the mode's name alone: a form without a schema is not one.
        let form = !permission && ask.request["requestedSchema"].is_object();
        let fields = if form { fields(&ask.request["requestedSchema"]) } else { Vec::new() };
        let mut inputs = HashMap::new();
        for field in &fields {
            if field.choices.is_empty() || field.custom_key.is_some() {
                let hint = if field.choices.is_empty() { "Type your answer..." } else { "Or type your own answer..." };
                let input = cx.new(|cx| InputState::new(window, cx).placeholder(hint));
                let key = field.key.clone();
                cx.subscribe_in(&input, window, move |this: &mut Self, input, event: &InputEvent, window, cx| match event {
                    InputEvent::Change => {
                        let some = !input.read(cx).value().trim().is_empty();
                        this.wrote(&key, some, cx);
                    }
                    InputEvent::PressEnter { .. } if this.written.contains(&key) => this.forward(window, cx),
                    _ => {}
                })
                .detach();
                inputs.insert(field.key.clone(), input);
            }
        }
        let focus = cx.focus_handle().tab_stop(true);
        CARDS.with_borrow_mut(|cards| {
            cards.retain(|(.., focus)| focus.upgrade().is_some());
            cards.push((live.entity_id(), ask.request_id.clone(), focus.downgrade()));
        });
        Self { live, place: Place::Alone, ask, permission, fields, inputs, picked: HashMap::new(), written: HashSet::new(), skipped: HashSet::new(), refused: false, step: 0, at: None, details: false, focus }
    }

    fn answer(&self, response: Value, cx: &mut Context<Self>) {
        let (id, permission) = (self.ask.request_id.clone(), self.permission);
        self.live.update(cx, |live, cx| live.answer(permission, &id, response, cx));
    }

    fn choose(&self, option: &str, cx: &mut Context<Self>) {
        self.answer(json!({"outcome": {"outcome": "selected", "optionId": option}}), cx);
    }

    /// The call it is about, and what was known of its edits before it asked.
    fn tool(&self, cx: &App) -> (Tool, Vec<tools::Edit>) {
        let call = &self.ask.request["toolCall"];
        // The request names the call; what was streamed about it before may say more.
        let mut tool: Tool = self.live.read(cx).data.items.iter().find(|i| Some(i.id.as_str()) == call["toolCallId"].as_str()).and_then(|i| i.tool()).cloned().unwrap_or_default();
        // What it would change is worth more than what it is called, so it is kept if the request leaves it out.
        let streamed = tools::edits(&tool);
        if let Some(title) = call["title"].as_str() {
            tool.title = title.into();
        }
        if !call["rawInput"].is_null() {
            tool.raw_input = call["rawInput"].clone();
        }
        if let Some(kind) = call["kind"].as_str() {
            tool.kind = Some(kind.into());
        }
        if let Some(content) = call["content"].as_array().filter(|c| !c.is_empty()) {
            tool.content = content.clone();
        }
        tool.name = tool.name.or_else(|| tools::declared_name(call));
        tools::unwrap(&mut tool);
        (tool, streamed)
    }

    /// Whether it may be answered along with others. A plan is read before it is approved, so it never is.
    pub fn shares(&self, cx: &App) -> bool {
        self.permission && text(&self.tool(cx).0.raw_input["plan"]).is_none()
    }

    /// Whether it has an answer of this kind, "allow" or "reject".
    pub fn offers(&self, way: &str) -> bool {
        self.ask.request["options"].as_array().is_some_and(|o| of_kind(o, way).is_some())
    }

    /// Its answer of this kind, for this once if it has that.
    pub fn settle(&self, way: &str, cx: &mut Context<Self>) {
        let options = self.ask.request["options"].as_array();
        if let Some(id) = options.and_then(|o| of_kind(o, way)).and_then(|o| o["optionId"].as_str()) {
            self.choose(id, cx);
        }
    }

    /// Marks a choice. Nothing is sent and nothing moves on: that is the button's, or Enter.
    fn pick(&mut self, value: &str, cx: &mut Context<Self>) {
        let Some(field) = self.fields.get(self.step) else { return };
        let held = self.picked.entry(field.key.clone()).or_default();
        if field.kind == FieldKind::Multi {
            match held.iter().position(|v| v == value) {
                Some(at) => {
                    held.remove(at);
                }
                None => held.push(value.into()),
            }
        } else {
            *held = vec![value.into()];
            self.written.remove(&field.key);
        }
        self.skipped.remove(&field.key);
        self.refused = false;
        cx.notify();
    }

    fn wrote(&mut self, key: &str, some: bool, cx: &mut Context<Self>) {
        if some {
            self.written.insert(key.into());
            self.skipped.remove(key);
            self.refused = false;
            if self.fields.iter().any(|f| f.key == key && f.kind != FieldKind::Multi) {
                self.picked.remove(key);
            }
        } else {
            self.written.remove(key);
        }
        cx.notify();
    }

    fn content(&self, cx: &App) -> Map<String, Value> {
        let typed = self.inputs.iter().filter(|(k, _)| self.written.contains(*k)).map(|(k, input)| (k.clone(), input.read(cx).value().to_string())).collect();
        answers(&self.fields, &self.picked, &typed)
    }

    /// The keys come back to the card, for the box that had them may be gone with its question.
    fn go(&mut self, step: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.step = step;
        (self.refused, self.at) = (false, None);
        window.focus(&self.focus, cx);
        cx.notify();
    }

    /// On to the next question, or off with the answers from the last one.
    fn forward(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(field) = self.fields.get(self.step) else { return };
        if owed(std::slice::from_ref(field), &self.content(cx), &self.skipped).is_some() {
            self.refused = true;
            return cx.notify();
        }
        if self.step + 1 < self.fields.len() { self.go(self.step + 1, window, cx) } else { self.submit(window, cx) }
    }

    fn skip(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(key) = self.fields.get(self.step).filter(|f| !f.required).map(|f| f.key.clone()) else { return };
        self.picked.remove(&key);
        self.written.remove(&key);
        self.skipped.insert(key);
        self.forward(window, cx);
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let content = self.content(cx);
        if let Some(step) = owed(&self.fields, &content, &self.skipped) {
            self.go(step, window, cx);
            self.refused = true;
            return;
        }
        self.answer(json!({"action": "accept", "content": content}), cx);
    }

    fn on_key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        // Only while the card itself has the caret: a digit typed into an answer is an answer.
        // A key held down answers one, not the one that comes up after it as well.
        if !self.focus.is_focused(window) || event.keystroke.modifiers.modified() || event.is_held {
            return;
        }
        let key = event.keystroke.key.as_str();
        let digit = key.parse::<usize>().ok().filter(|n| (1..=9).contains(n)).map(|n| n - 1);
        if self.permission {
            let options = self.ask.request["options"].as_array().cloned().unwrap_or_default();
            let chosen = digit.and_then(|n| options.get(n)).or_else(|| if key == "enter" { of_kind(&options, "allow") } else { None });
            let Some(id) = chosen.and_then(|o| o["optionId"].as_str()) else { return };
            self.choose(id, cx);
        } else if let Some(value) = digit.and_then(|n| self.fields.get(self.step)?.choices.get(n)).map(|c| c.value.clone()) {
            self.pick(&value, cx);
        } else if let Some(to) = self.fields.get(self.step).and_then(|field| along(key, self.at, field.choices.len())) {
            self.at = Some(to);
            cx.notify();
        } else if let Some(value) = self.at.filter(|_| key == "space").and_then(|n| self.fields.get(self.step)?.choices.get(n)).map(|c| c.value.clone()) {
            self.pick(&value, cx);
        } else if key == "escape" {
            self.answer(json!({"action": "decline"}), cx);
        } else if key == "enter" {
            self.forward(window, cx);
        } else {
            return;
        }
        // A browser goes on to make a line break of an Enter nobody took, which comes back as another
        // Enter, and by then the next card has the keys.
        cx.stop_propagation();
    }

    fn header(&self, glyph: ui::Glyph, label: String, aside: Option<AnyElement>, c: &Colors) -> Div {
        // A question from a thread this one started says whose it is.
        let label = match self.ask.from.as_ref().and_then(|f| f["title"].as_str()) {
            Some(child) => format!("{label} \u{b7} {child}"),
            None => label,
        };
        row()
            .gap(px(8.))
            .child(icon(glyph, 12., c.foreground))
            .child(div().flex_1().text_size(px(12.)).font_weight(FontWeight::MEDIUM).child(ui::shimmer("ask-label", label, c.foreground)))
            .children(aside)
    }

    fn permission_card(&mut self, window: &mut Window, cx: &mut Context<Self>) -> (Div, Vec<AnyElement>) {
        let c = colors(cx);
        let request = self.ask.request.clone();
        let (tool, streamed) = self.tool(cx);
        let kind = tools::kind(&tool).to_string();
        let heading = tools::heading(&tool);
        let edits = Some(tools::edits(&tool)).filter(|e| !e.is_empty()).unwrap_or(streamed);
        let plan = text(&tool.raw_input["plan"]);
        let command = text(&tool.raw_input["command"]);
        let input = if tool.raw_input.is_null() { String::new() } else { tools::pretty(&tool.raw_input) };
        let facts: Vec<(String, String)> = tool
            .raw_input
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(k, v)| command.is_some() && !matches!(k.as_str(), "command" | "description") && !v.is_null() && **v != json!(false))
            .map(|(k, v)| {
                let ms = k.ends_with("_ms") || k.ends_with("Ms");
                let label = tools::words(k.trim_end_matches("_ms").trim_end_matches("Ms")).to_lowercase();
                let value = match v {
                    Value::Bool(_) => String::new(),
                    Value::Number(n) if ms => format!("{}s", n.as_f64().unwrap_or(0.) / 1000.),
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                (label, value)
            })
            .collect();
        let verb = match kind.as_str() {
            "execute" => "run",
            "other" => "tool",
            k => k,
        }
        .to_string();
        let label = if plan.is_some() { "Plan ready for review" } else { "Permission needed" };
        let title = match (&heading.server, &heading.file) {
            (Some(server), _) => format!("{server} \u{b7} {}", heading.title),
            (None, Some(file)) => format!("{} {file}", heading.title),
            _ => called(heading.title.clone(), command.as_deref()),
        };
        let open = self.details;
        // A command is shown whole with all it was given, so there is nothing more to open.
        let more = command.is_none() && !input.is_empty();
        let child = self.ask.from.as_ref().and_then(|f| f["title"].as_str()).map(str::to_string);
        let about = [verb].into_iter().chain(facts.into_iter().map(|(k, v)| if v.is_empty() { k } else { format!("{k} {v}") })).chain(child).collect::<Vec<_>>().join(" \u{b7} ");
        let alone = self.place == Place::Alone;
        let head = row()
            .items_start()
            .gap(px(12.))
            .child(row().justify_center().flex_shrink_0().size(px(32.)).rounded(px(10.)).bg(c.warning.opacity(0.12)).child(icon(if plan.is_some() { i!("clipboard-list") } else { kind_glyph(&kind) }, 16., c.warning)))
            .child(
                col()
                    .flex_1()
                    .min_w_0()
                    .child(div().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(title))
                    .child(
                        row()
                            .flex_wrap()
                            .gap_x(px(8.))
                            .text_size(px(12.))
                            .line_height(px(18.))
                            .text_color(c.muted_fg)
                            .when(alone, |d| d.child(ui::shimmer("ask-label", label, c.foreground)))
                            .child(div().min_w_0().child(about)),
                    ),
            );
        let details = ui::fold("ask-details", open, window, cx, move |_, cx| div().pt(px(8.)).child(code_pane("ask-input", input, &colors(cx))).into_any_element());
        let turned = ui::glide("ask-chevron", if open { 1. } else { 0. }, 200, window, cx);
        let shown = plan.is_some() || command.is_some() || !edits.is_empty();
        let body = col()
            .gap(px(12.))
            .child(head)
            .when_some(command, |d, command| {
                d.child(
                    row().id("ask-command").max_h(px(200.)).overflow_y_scroll().items_start().gap(px(8.)).rounded(px(10.)).bg(c.well).px(px(12.)).py(px(10.)).font_family(MONO).text_size(px(12.)).line_height(px(18.))
                        .child(div().text_color(c.muted_fg).child("$"))
                        .child(div().flex_1().min_w_0().child(StyledText::new(command))),
                )
            })
            .when_some(plan, |d, plan| d.child(div().id("ask-plan").max_h(px(420.)).overflow_y_scroll().rounded(px(10.)).bg(c.well).p(px(14.)).child(prose("ask-plan-md", plan, false, cx))))
            .when(!edits.is_empty(), |d| d.child(diff("ask-diff", &edits, &c)))
            .when(!shown && heading.detail.is_some(), |d| d.child(div().text_color(c.muted_fg).child(heading.detail.clone().unwrap_or_default())))
            .when(more, |d| {
                d.child(
                    col()
                        .child(
                            row().id("ask-more").role(Role::Button).aria_label("Details").aria_expanded(open).focusable().tab_stop(true).rounded(px(6.)).focus_visible(move |s| s.shadow(ui::ring_in(&c)))
                                // A press gives the keys to the card, as one anywhere on it does.
                                .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| {
                                    window.focus(&this.focus, cx);
                                    window.prevent_default();
                                }))
                                .gap(px(6.)).cursor_pointer().text_size(px(12.)).text_color(c.muted_fg).hover(|s| s.text_color(c.foreground))
                                .child(icon(i!("chevron-right"), 12., c.muted_fg).with_transformation(Transformation::rotate(percentage(turned * 0.25))))
                                .child("Details")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.details = !this.details;
                                    cx.notify();
                                })),
                        )
                        .children(details),
                )
            });
        let options = request["options"].as_array().cloned().unwrap_or_default();
        let first = of_kind(&options, "allow").map(|o| o["optionId"].clone());
        // Of those that share a frame only the first is lit, as the one that is answered next.
        let lead = matches!(self.place, Place::Alone | Place::Shared(0));
        // The keys are this card's only while it has the caret. The room for them stays, so that a press,
        // which brings the caret, does not move the button from under itself.
        let keyed = if self.focus.is_focused(window) { 1. } else { 0.4 };
        let mut pushed = false;
        let actions = options
            .iter()
            .enumerate()
            .map(|(n, option)| {
                let kind = option["kind"].as_str().unwrap_or("");
                let id = option["optionId"].as_str().unwrap_or_default().to_string();
                let main = first.as_ref() == Some(&option["optionId"]);
                let reject = kind.starts_with("reject");
                let look = match (main, reject, kind.ends_with("_always")) {
                    (true, ..) if lead => Look::Primary,
                    (false, _, true) => Look::Ghost,
                    (_, true, _) => Look::Danger,
                    _ => Look::Secondary,
                };
                let tone = if look == Look::Primary { c.primary_fg } else { c.muted_fg };
                let hint = (!ui::narrow() && n < 9).then(|| {
                    row().gap(px(4.)).opacity(keyed).text_size(px(12.)).text_color(tone).child((n + 1).to_string()).when(main, |d| d.child(icon(i!("corner-down-left"), 13., tone)))
                });
                // The refusals sit together at the far side, from the first of them on.
                let push = reject && !pushed;
                pushed |= reject;
                row()
                    .when(push, |d| d.flex_1().justify_end())
                    .child(
                        button(("ask-option", n), option["name"].as_str().unwrap_or("Answer").to_string())
                            .dim(ui::Dim::Md)
                            .look(look)
                            .when(look != Look::Ghost, |b| b.glyph(if reject { i!("x") } else { i!("check") }))
                            .hint(hint)
                            .on_click(cx.listener(move |this, _, _, cx| this.choose(&id, cx))),
                    )
                    .into_any_element()
            })
            .collect();
        (body, actions)
    }

    fn question_card(&mut self, window: &mut Window, cx: &mut Context<Self>) -> (Div, Vec<AnyElement>) {
        let c = colors(cx);
        let message = self.ask.request["message"].as_str().unwrap_or_default().to_string();
        let ghost = |id: &'static str, label: &'static str| button(id, label).look(Look::Ghost).dim(ui::Dim::Md);
        if let Some(url) = text(&self.ask.request["url"]) {
            let body = col().gap(px(10.)).child(self.header(i!("message-circle-question-mark"), "Action needed".into(), None, &c)).child(prose("ask-url", message, false, cx)).child(div().text_color(c.muted_fg).text_size(px(12.)).truncate().child(url.clone()));
            let actions = vec![
                ghost("dismiss", "Dismiss").on_click(cx.listener(|this, _, _, cx| this.answer(json!({"action": "decline"}), cx))).into_any_element(),
                div().flex_1().into_any_element(),
                button("open", "Open").look(Look::Primary).dim(ui::Dim::Md).glyph(i!("external-link")).on_click(cx.listener(move |this, _, _, cx| {
                    cx.open_url(&url);
                    this.answer(json!({"action": "accept"}), cx);
                })).into_any_element(),
            ];
            return (body, actions);
        }
        let total = self.fields.len();
        let Some(field) = self.fields.get(self.step).cloned() else {
            let body = col().gap(px(10.)).child(self.header(i!("message-circle-question-mark"), "Question".into(), None, &c)).child(prose("ask-odd", message, false, cx)).child(div().text_color(c.muted_fg).child("This question arrived in a form this client can't draw."));
            return (body, vec![ghost("skip", "Skip").on_click(cx.listener(|this, _, _, cx| this.answer(json!({"action": "decline"}), cx))).into_any_element()]);
        };
        let single = total == 1;
        // What the agent says over its questions stands small over them: the question is the title.
        let about = Some(message.clone()).filter(|m| !single && !m.trim().is_empty());
        let label = if single { "Question".to_string() } else { format!("Question {} of {total}", self.step + 1) };
        let step = self.step;
        let dots = (!single).then(|| {
            row().gap(px(4.)).children((0..total).map(|n| {
                let on = crate::motion::follow(("ask-dot", n), if n == step { 1. } else { 0. }, crate::motion::MORPH, window, cx);
                div().h(px(6.)).w(px(6. + 12. * on)).rounded_full().bg(ui::blend(if n < step { c.tint.opacity(0.45) } else { c.foreground.opacity(0.16) }, c.tint, on))
            })).into_any_element()
        });
        let prompt = if single { message.clone() } else { field.description.clone().or(field.title.clone()).unwrap_or_else(|| field.key.clone()) };
        // The short name of a question, unless it is the question.
        let chip = field.title.clone().filter(|t| *t != prompt);
        let held = self.picked.get(&field.key).cloned().unwrap_or_default();
        let multi = field.kind == FieldKind::Multi;
        // Not to be selected as text: a press anywhere on a choice is the choice.
        let words = |part: String, text: String| prose(SharedString::from(format!("ask-{step}-{part}")), text, false, cx).selectable(false).text_size(px(14.)).line_height(px(20.));
        let texts: Vec<(AnyElement, Option<AnyElement>, Option<AnyElement>)> = field
            .choices
            .iter()
            .enumerate()
            .map(|(n, choice)| {
                let label = words(format!("label-{n}"), choice.label.clone()).font_weight(FontWeight::MEDIUM).into_any_element();
                let about = choice.description.clone().map(|t| words(format!("about-{n}"), t).text_color(c.muted_fg).into_any_element());
                let preview = choice.preview.clone().map(|t| {
                    // The spaces of a mockup are its layout; only one that fences its code is markdown.
                    if t.contains("```") { words(format!("preview-{n}"), t).into_any_element() } else { code_pane(SharedString::from(format!("ask-{step}-preview-{n}")), t, &c).into_any_element() }
                });
                (label, about, preview)
            })
            .collect();
        let under = self.at.filter(|_| self.focus.is_focused(window) && window.last_input_was_keyboard());
        let choices = field.choices.iter().zip(texts).enumerate().map(|(n, (choice, (label, about, preview)))| {
            let on = held.contains(&choice.value);
            let value = choice.value.clone();
            let lit = crate::motion::follow(("choice-lit", step * 100 + n), if on { 1. } else { 0. }, crate::motion::QUICK, window, cx).clamp(0., 1.);
            // The mark is the key that picks it, round for one answer and square for several.
            let mark = row()
                .justify_center()
                .size(px(20.))
                .map(|d| if multi { d.rounded(px(6.)) } else { d.rounded_full() })
                .border_1()
                .border_color(ui::blend(c.input, c.primary, lit))
                .bg(c.primary.opacity(lit))
                .text_size(px(11.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(c.muted_fg)
                .map(|d| if on { d.child(icon(i!("check"), 12., c.primary_fg)) } else { d.when(n < 9, |d| d.child((n + 1).to_string())) });
            row()
                .id(("choice", n))
                .w_full()
                .items_start()
                .gap(px(10.))
                .px(px(10.))
                .py(px(8.))
                .rounded(px(10.))
                .bg(c.tint.opacity(0.1 * lit))
                .cursor_pointer()
                .when(!on, |d| d.hover(|s| s.bg(c.hover)))
                .when(under == Some(n), |d| d.shadow(ui::ring_in(&c)))
                .child(row().h(px(20.)).flex_shrink_0().child(mark))
                .child(col().flex_1().min_w_0().child(label).children(about).children(preview.map(|p| div().w_full().pt(px(6.)).child(p))))
                .on_click(cx.listener(move |this, _, window, cx| {
                    // The words took the keys with the press, and Enter is the card's.
                    window.focus(&this.focus, cx);
                    this.pick(&value, cx);
                }))
        }).collect::<Vec<_>>();
        let title = prose(SharedString::from(format!("ask-q-{step}")), prompt, false, cx).font_weight(FontWeight::MEDIUM).text_size(px(16.)).line_height(px(22.));
        let small = |text: String, tone: Hsla| div().text_size(px(12.)).line_height(px(18.)).text_color(tone).child(text);
        let hint = if multi { Some("Choose as many as apply.") } else if field.required { Some("Required.") } else { None };
        let body = col()
            .gap(px(10.))
            .child(self.header(i!("message-circle-question-mark"), label, dots, &c))
            .child(
                col()
                    .gap(px(2.))
                    .children(about.map(|t| small(t, c.muted_fg)))
                    .child(row().items_start().gap(px(12.)).child(div().flex_1().min_w_0().child(title)).children(chip.map(|t| ui::badge(t, c.lift, c.muted_fg))))
                    .children(hint.map(|t| small(t.into(), c.muted_fg))),
            )
            // Their marks stand under the title's first letter, and the light of a chosen one reaches past it.
            .when(!choices.is_empty(), |d| d.child(col().mx(px(-10.)).gap(px(2.)).children(choices)))
            .when_some(self.inputs.get(&field.key), |d, input| d.child(Input::new(input)))
            .when(self.refused, |d| d.child(small(if field.required { "Choose an answer to continue." } else { "Choose an answer or skip this question." }.into(), c.destructive)));
        let last = step + 1 == total;
        let actions = vec![
            row()
                .gap(px(8.))
                .when(step > 0, |d| d.child(ghost("back", "Previous").on_click(cx.listener(move |this, _, window, cx| this.go(step - 1, window, cx)))))
                .child(ghost("decline", if single { "Don't answer" } else { "Dismiss" }).on_click(cx.listener(|this, _, _, cx| this.answer(json!({"action": "decline"}), cx))))
                .into_any_element(),
            div().flex_1().into_any_element(),
            row()
                .gap(px(8.))
                .when(!field.required, |d| d.child(ghost("skip", "Skip this").on_click(cx.listener(|this, _, window, cx| this.skip(window, cx)))))
                .child(
                    button("next", if !last { "Next" } else if single { "Answer" } else { "Submit" })
                        .look(Look::Primary)
                        .dim(ui::Dim::Md)
                        .when(last, |b| b.glyph(i!("check")))
                        .on_click(cx.listener(|this, _, window, cx| this.forward(window, cx))),
                )
                .into_any_element(),
        ];
        (body, actions)
    }
}

fn of_kind<'a>(options: &'a [Value], way: &str) -> Option<&'a Value> {
    let kind = |o: &Value| o["kind"].as_str().unwrap_or_default().to_string();
    options.iter().find(|o| kind(o) == format!("{way}_once")).or_else(|| options.iter().find(|o| kind(o).starts_with(way)))
}

/// What a command is called over the command itself, which need not be said twice.
fn called(title: String, command: Option<&str>) -> String {
    let said = title.strip_prefix("Run ").unwrap_or(&title);
    if command.is_some_and(|command| tools::echoes(said, command)) { "Run a command".into() } else { title }
}

fn frame(focused: bool, c: &Colors) -> Div {
    col()
        .relative()
        .w_full()
        .rounded(px(18.))
        .border_1()
        .border_color(if focused { c.foreground.opacity(0.3) } else { c.border })
        .bg(c.card)
        .shadow(ui::shadow_card(c))
}

/// Permissions that wait together, in one frame that can answer all of them.
pub fn together(cards: Vec<Entity<AskCard>>, cx: &App) -> AnyElement {
    let c = colors(cx);
    let count = |way: &str| cards.iter().filter(|card| card.read(cx).offers(way)).count();
    let (allow, reject) = (count("allow"), count("reject"));
    let every = |id: &'static str, label: String, way: &'static str| {
        let cards = cards.clone();
        button(id, label).dim(ui::Dim::Md).on_click(move |_, _, cx| {
            for card in &cards {
                card.update(cx, |card, cx| card.settle(way, cx));
            }
        })
    };
    let head = row()
        .gap(px(8.))
        .px(px(16.))
        .py(px(12.))
        .child(icon(i!("list-checks"), 14., c.warning))
        .child(div().flex_1().min_w_0().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(ui::shimmer("asks-label", "Permission needed", c.foreground)))
        .child(div().text_size(px(12.)).text_color(c.muted_fg).child(ui::plural(cards.len(), "request")));
    let foot = row()
        .flex_wrap()
        .gap(px(8.))
        .px(px(16.))
        .py(px(12.))
        .border_t_1()
        .border_color(c.border)
        .when(allow > 0, |d| d.child(every("allow-all", format!("Allow all ({allow})"), "allow").glyph(i!("check-check"))))
        .child(div().flex_1())
        .when(reject > 0, |d| d.child(every("reject-all", format!("Reject all ({reject})"), "reject").look(Look::Danger).glyph(i!("x"))));
    ui::enter("asks-together", 200, frame(false, &c).child(head).children(cards).child(foot)).into_any_element()
}

impl Render for AskCard {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let (body, actions) = if self.permission { self.permission_card(window, cx) } else { self.question_card(window, cx) };
        let focused = self.focus.is_focused(window);
        let shell = match self.place {
            Place::Alone => frame(focused, &c),
            Place::Shared(_) => col().relative().w_full().border_t_1().border_color(c.border).when(focused, |d| d.bg(c.foreground.opacity(0.03))),
        };
        let foot = row().flex_wrap().gap(px(8.));
        let foot = foot.px(px(16.)).pb(px(16.));
        ui::enter(
            SharedString::from(format!("ask-{}", self.ask.request_id)),
            200,
            shell.track_focus(&self.focus).on_key_down(cx.listener(Self::on_key)).child(body.p(px(16.))).child(foot.children(actions)),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn schema() -> Value {
        json!({"type": "object", "required": ["q"], "properties": {
            "q": {"type": "string", "title": "Which", "oneOf": [{"const": "a", "title": "A"}, {"const": "b", "title": "B", "description": "second"}]},
            "q_other": {"type": "string", "_meta": {"_askUserQuestionCustomAnswer": {"isCustomAnswer": true, "questionId": "q"}}},
            "many": {"type": "array", "items": {"enum": ["x", "y"]}},
            "n": {"type": "integer"},
            "ok": {"type": "boolean"},
        }})
    }

    #[test]
    fn a_typed_answers_field_is_not_a_question_of_its_own() {
        let f = fields(&schema());
        assert_eq!(f.iter().map(|f| f.key.as_str()).collect::<Vec<_>>(), ["q", "many", "n", "ok"]);
        assert_eq!(f[0].custom_key.as_deref(), Some("q_other"));
        assert_eq!((f[0].kind, f[1].kind, f[2].kind, f[3].kind), (FieldKind::Select, FieldKind::Multi, FieldKind::Number, FieldKind::Boolean));
    }

    #[test]
    fn answers_go_where_the_form_asked() {
        let f = fields(&schema());
        let picked = HashMap::from([("q".into(), vec!["a".into()]), ("many".into(), vec!["x".into()]), ("ok".into(), vec!["false".into()])]);
        let typed = HashMap::from([("q".into(), " my own ".into()), ("n".into(), "4".into())]);
        assert_eq!(Value::Object(answers(&f, &picked, &typed)), json!({"q_other": "my own", "many": ["x"], "n": 4, "ok": false}));
        assert_eq!(Value::Object(answers(&f, &picked, &HashMap::new()))["q"], "a");
    }

    #[test]
    fn an_answer_for_once_goes_before_a_standing_one() {
        let options = [json!({"optionId": "ever", "kind": "allow_always"}), json!({"optionId": "once", "kind": "allow_once"}), json!({"optionId": "never", "kind": "reject_always"})];
        let id = |way| of_kind(&options, way).map(|o| o["optionId"].clone());
        assert_eq!((id("allow"), id("reject")), (Some(json!("once")), Some(json!("never"))));
        assert_eq!(of_kind(&options[..2], "reject"), None);
    }

    #[test]
    fn the_arrows_stop_at_the_first_and_the_last_choice() {
        assert_eq!([("down", None), ("down", Some(2)), ("up", None), ("up", Some(0)), ("home", Some(2)), ("end", None), ("x", None)].map(|(key, at)| along(key, at, 3)), [Some(0), Some(2), Some(2), Some(0), Some(0), Some(2), None]);
        assert_eq!(along("down", None, 0), None);
    }

    #[test]
    fn a_command_is_not_said_twice() {
        let command = "pdftotext -layout \"/var/www/a.pdf\" - | head";
        assert_eq!(called("pdftotext -layout \"/var/www/...".into(), Some(command)), "Run a command");
        assert_eq!(called(format!("Run {command}"), Some(command)), "Run a command");
        assert_eq!(called("Read the brief".into(), Some(command)), "Read the brief");
        assert_eq!(called("Edit".into(), None), "Edit");
    }

    #[test]
    fn a_question_is_owed_until_it_is_answered_or_skipped() {
        let f = fields(&schema());
        let skipped = |keys: &[&str]| keys.iter().map(|k| k.to_string()).collect::<HashSet<_>>();
        let typed = answers(&f, &HashMap::new(), &HashMap::from([("q".into(), "mine".into())]));
        assert_eq!(owed(&f, &Map::new(), &skipped(&["q", "many", "n", "ok"])), Some(0), "a required one can't be skipped");
        assert_eq!(owed(&f, &typed, &skipped(&[])), Some(1), "what was typed is an answer");
        assert_eq!(owed(&f, &typed, &skipped(&["many", "n", "ok"])), None);
    }
}
