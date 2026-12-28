//! A signal's settings on a page of their own: the values its expressions read as `settings.*`, each
//! drawn from its type in the signal's schema. Runs read what was published, so saving and
//! publishing are two acts and the page says when they differ.

use super::{
    STALE,
    kit::{self, Head, Section, Stat, Tone, Width},
    signal,
    words::text,
};
use crate::{
    coming,
    dock::go,
    float::Item,
    i,
    pages::fetch,
    store::{self, store},
    theme::{Colors, MONO, colors, px},
    ui::{self, Dim, Glyph, Input, Look, Switch, button, col, icon, key, row},
};
use gpui_kit::{
    component::input::{InputEvent, InputState, Textarea, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    Lines,
    Text,
    /// Words with a sentence said about them get a box of their own.
    Long,
    Number,
    Flag,
    Choice,
    Object,
}

fn kind_of(schema: &Value) -> Kind {
    let named = schema["type"].as_array().and_then(|t| t.first()).unwrap_or(&schema["type"]).as_str().unwrap_or_default();
    match named {
        "array" if schema["items"]["type"] == "string" => Kind::Lines,
        "boolean" => Kind::Flag,
        "number" | "integer" => Kind::Number,
        _ if schema["enum"].is_array() => Kind::Choice,
        "object" => Kind::Object,
        _ if schema["description"].as_str().is_some_and(|d| d.chars().count() > 70) => Kind::Long,
        _ => Kind::Text,
    }
}

/// A value as the line it is edited as. One that is not text is shown as the JSON it is.
fn shown(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// What a number's box holds. Empty is no value at all, and what is not a number is no answer.
fn read_number(typed: &str) -> Option<Option<Value>> {
    let typed = typed.trim();
    if typed.is_empty() {
        return Some(None);
    }
    let n = typed.parse::<f64>().ok().filter(|n| n.is_finite())?;
    Some(Some(if n.fract() == 0. && n.abs() < 9e15 { json!(n as i64) } else { json!(n) }))
}

fn kept(lines: &[String]) -> Vec<String> {
    lines.iter().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect()
}

/// The ones that are there more than once. They are marked and never merged.
fn doubled(lines: &[String]) -> HashSet<String> {
    let mut seen = HashSet::new();
    kept(lines).into_iter().filter(|l| !seen.insert(l.clone())).collect()
}

enum Control {
    Line(Entity<InputState>),
    Area(Entity<TextareaState>),
    Lines(Vec<Entity<InputState>>),
}

struct Form {
    values: Map<String, Value>,
    controls: HashMap<String, Control>,
    /// Objects that are half written.
    bad: HashSet<String>,
    name: Entity<InputState>,
    value: Entity<InputState>,
}

pub struct Settings {
    signal: String,
    path: String,
    form: Option<Form>,
    error: Option<(String, String)>,
    /// Being saved, and whether to publish it as well.
    busy: Option<bool>,
    width: Width,
}

impl Settings {
    pub fn new(signal: String, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let path = format!("/api/signals/{}", crate::net::encode(&signal));
        Self { signal, path, form: None, error: None, busy: None, width: Width::default() }
    }

    fn set(&mut self, key: &str, v: Option<Value>, cx: &mut Context<Self>) {
        let Some(form) = &mut self.form else { return };
        match v {
            Some(v) => {
                form.values.insert(key.into(), v);
            }
            None => {
                form.values.shift_remove(key);
            }
        }
        cx.notify();
    }

    fn line(&self, start: String, window: &mut Window, cx: &mut Context<Self>, changed: impl Fn(&mut Self, String, &mut Context<Self>) + 'static) -> Entity<InputState> {
        let input = cx.new(|cx| InputState::new(window, cx).default_value(start));
        cx.subscribe(&input, move |this, input, e: &InputEvent, cx| match e {
            InputEvent::Change => changed(this, input.read(cx).value().to_string(), cx),
            InputEvent::PressEnter { .. } => this.save(false, cx),
            _ => {}
        })
        .detach();
        input
    }

    /// Read the lines of a list back into its value.
    fn relist(&mut self, key: &str, cx: &mut Context<Self>) {
        let Some(Control::Lines(inputs)) = self.form.as_ref().and_then(|f| f.controls.get(key)) else { return };
        let lines: Vec<String> = inputs.iter().map(|i| i.read(cx).value().to_string()).collect();
        self.set(key, Some(json!(kept(&lines))), cx);
    }

    fn list_line(&self, key: &str, start: String, window: &mut Window, cx: &mut Context<Self>) -> Entity<InputState> {
        let key = key.to_string();
        self.line(start, window, cx, move |this, _, cx| this.relist(&key, cx))
    }

    fn control(&mut self, name: &str, kind: Kind, v: &Value, window: &mut Window, cx: &mut Context<Self>) -> Option<Control> {
        let key = name.to_string();
        Some(match kind {
            Kind::Flag | Kind::Choice => return None,
            Kind::Lines => {
                let lines: Vec<String> = v.as_array().into_iter().flatten().map(shown).collect();
                Control::Lines(lines.into_iter().map(|l| self.list_line(name, l, window, cx)).collect())
            }
            Kind::Number => Control::Line(self.line(shown(v), window, cx, move |this, typed, cx| {
                if let Some(v) = read_number(&typed) {
                    this.set(&key, v, cx);
                }
            })),
            Kind::Text => Control::Line(self.line(shown(v), window, cx, move |this, typed, cx| this.set(&key, Some(json!(typed)), cx))),
            Kind::Long | Kind::Object => {
                let object = kind == Kind::Object;
                let start = match object {
                    true if v.is_null() => "{}".to_string(),
                    true => serde_json::to_string_pretty(v).unwrap_or_default(),
                    false => shown(v),
                };
                let area = cx.new(|cx| TextareaState::new(window, cx).auto_grow(if object { 4 } else { 2 }, 16).default_value(start));
                cx.subscribe(&area, move |this, area, e: &InputEvent, cx| {
                    if !matches!(e, InputEvent::Change) {
                        return;
                    }
                    let typed = area.read(cx).value().to_string();
                    if !object {
                        return this.set(&key, Some(json!(typed)), cx);
                    }
                    // Half an object is a moment, not a mistake yet: it stays as typed and is marked.
                    let read = serde_json::from_str::<Value>(&typed).ok();
                    if let Some(form) = &mut this.form {
                        if read.is_some() { form.bad.remove(&key) } else { form.bad.insert(key.clone()) };
                    }
                    if read.is_some() { this.set(&key, read, cx) } else { cx.notify() }
                })
                .detach();
                Control::Area(area)
            }
        })
    }

    fn load(&mut self, detail: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let values = detail["signal"]["settings"].as_object().cloned().unwrap_or_default();
        let fields = detail["signal"]["draft"]["settingsSchema"]["properties"].as_object().cloned().unwrap_or_default();
        let mut controls = HashMap::new();
        let extra = values.keys().filter(|k| !fields.contains_key(*k)).map(|k| (k.clone(), Kind::Text));
        for (name, kind) in fields.iter().map(|(k, s)| (k.clone(), kind_of(s))).chain(extra).collect::<Vec<_>>() {
            if let Some(control) = self.control(&name, kind, values.get(&name).unwrap_or(&Value::Null), window, cx) {
                controls.insert(name, control);
            }
        }
        let name = cx.new(|cx| InputState::new(window, cx).placeholder("name"));
        let value = cx.new(|cx| InputState::new(window, cx).placeholder("value"));
        cx.subscribe(&name, |this, _, e: &InputEvent, cx| match e {
            InputEvent::Change => cx.notify(),
            InputEvent::PressEnter { .. } => this.save(false, cx),
            _ => {}
        })
        .detach();
        cx.subscribe_in(&value, window, |this, _, e: &InputEvent, window, cx| if matches!(e, InputEvent::PressEnter { .. }) { this.add(window, cx) }).detach();
        self.form = Some(Form { values, controls, bad: HashSet::new(), name, value });
    }

    fn add(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = &self.form else { return };
        let (name, value) = (form.name.clone(), form.value.clone());
        let key = name.read(cx).value().trim().to_string();
        if key.is_empty() || form.values.contains_key(&key) {
            return;
        }
        let v = json!(value.read(cx).value().to_string());
        let control = self.control(&key, Kind::Text, &v, window, cx);
        if let (Some(form), Some(control)) = (&mut self.form, control) {
            form.controls.insert(key.clone(), control);
        }
        self.set(&key, Some(v), cx);
        name.update(cx, |i, cx| i.set_value("", window, cx));
        value.update(cx, |i, cx| i.set_value("", window, cx));
    }

    fn save(&mut self, publish: bool, cx: &mut Context<Self>) {
        let (Some(form), None, Some(server)) = (&self.form, self.busy, store(cx).read(cx).server().cloned()) else { return };
        let mut body = json!({"settings": form.values});
        if publish {
            body["publish"] = json!(true);
            body["note"] = json!("settings");
        }
        (self.busy, self.error) = (Some(publish), None);
        let path = format!("{}/settings", self.path);
        cx.spawn(async move |this, cx| {
            let result = crate::net::answer(&server, "POST", &path, Some(body)).await;
            let _ = this.update(cx, |this, cx| {
                this.busy = None;
                let failure = if publish { "Couldn't publish the settings" } else { "Couldn't save the settings" };
                let said = |v: &Value| v.as_array().into_iter().flatten().filter_map(|i| i["message"].as_str()).map(str::to_string).collect::<Vec<_>>();
                match result {
                    Err(error) => this.error = Some((failure.into(), error.to_string())),
                    Ok((status, answer)) if !(200..300).contains(&status) => {
                        // What the schema refused, line by line, over the sentence about it.
                        let each = said(&answer["details"]);
                        this.error = Some((failure.into(), if each.is_empty() { text(&answer["error"]) } else { each.join("\n") }));
                    }
                    Ok((_, answer)) => {
                        let issues = if answer["issues"].is_array() { &answer["issues"] } else { &answer["warnings"] };
                        let wrong: Vec<String> = issues.as_array().into_iter().flatten().filter(|i| i["level"] == "error").map(|i| text(&i["message"])).collect();
                        if !wrong.is_empty() {
                            this.error = Some((wrong.join("; "), String::new()));
                        } else {
                            let (title, detail) = if publish { (format!("Published version {}", answer["version"]["version"].as_i64().unwrap_or(0)), "New runs read them from now on.") } else { ("Settings saved".into(), "Publish to make them what new runs read.") };
                            store(cx).update(cx, |s, cx| s.toast(store::Tone::Success, &title, detail, cx));
                        }
                    }
                }
                store(cx).update(cx, |s, cx| s.invalidate(STALE, cx));
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn lines(&self, name: &str, says: &str, inputs: &[Entity<InputState>], c: &Colors, cx: &Context<Self>) -> AnyElement {
        let typed: Vec<String> = inputs.iter().map(|i| i.read(cx).value().to_string()).collect();
        let twice = doubled(&typed);
        let rows = inputs.iter().zip(&typed).enumerate().map(|(n, (input, line))| {
            let own = name.to_string();
            let clash = twice.contains(line.trim());
            row()
                .w_full()
                .gap(px(6.))
                .child(div().w(px(20.)).flex_shrink_0().text_right().font_family(MONO).text_size(px(11.)).text_color(c.muted_fg).child((n + 1).to_string()))
                .child(div().flex_1().min_w_0().rounded(px(11.)).border_1().border_color(if clash { c.destructive } else { c.destructive.opacity(0.) }).child(Input::new(input)))
                .child(key(SharedString::from(format!("drop-{name}-{n}")), i!("trash"), format!("Remove item {}", n + 1)).dim(Dim::Md).tint(c.foreground).on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(Control::Lines(inputs)) = this.form.as_mut().and_then(|f| f.controls.get_mut(&own)) {
                        inputs.remove(n);
                    }
                    this.relist(&own, cx);
                })))
        });
        let own = name.to_string();
        col()
            .w_full()
            .gap(px(6.))
            .when(inputs.is_empty(), |d| d.child(div().text_size(px(14.)).text_color(c.muted_fg).child(if says.is_empty() { "Nothing yet.".to_string() } else { says.to_string() })))
            .children(rows)
            .when(!twice.is_empty(), |d| d.child(kit::small("Two items are the same \u{2014} both are kept.", c).pl(px(28.)).text_color(c.destructive)))
            .child(div().flex().pl(px(28.)).child(button(SharedString::from(format!("add-{name}")), "Add").look(Look::Outline).glyph(i!("plus")).on_click(cx.listener(move |this, _, window, cx| {
                let line = this.list_line(&own, String::new(), window, cx);
                line.update(cx, |i, cx| i.focus(window, cx));
                if let Some(Control::Lines(inputs)) = this.form.as_mut().and_then(|f| f.controls.get_mut(&own)) {
                    inputs.push(line);
                }
                cx.notify();
            }))))
            .into_any_element()
    }

    fn field(&self, form: &Form, name: &str, schema: &Value, required: bool, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let kind = kind_of(schema);
        let narrow = self.width.narrow();
        let v = form.values.get(name).unwrap_or(&Value::Null);
        let mark: Glyph = match kind {
            Kind::Lines => i!("list"),
            Kind::Number => i!("hash"),
            Kind::Flag => i!("sparkles"),
            _ => i!("type"),
        };
        let says = [&schema["description"], &schema["x-hint"]].into_iter().filter_map(Value::as_str).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
        let own = name.to_string();
        let control = match (form.controls.get(name), kind) {
            (Some(Control::Lines(inputs)), _) => self.lines(name, schema["description"].as_str().unwrap_or_default(), inputs, c, cx),
            (Some(Control::Line(input)), _) => div().w_full().max_w(px(if kind == Kind::Number { 160. } else { 610. })).child(Input::new(input)).into_any_element(),
            (Some(Control::Area(area)), _) => div()
                .w_full()
                .max_w(px(610.))
                .px(px(2.))
                .rounded(px(11.))
                .border_1()
                .bg(c.well)
                .border_color(if form.bad.contains(name) { c.destructive } else { c.border })
                .when(kind == Kind::Object, |d| d.font_family(MONO).text_size(px(12.)))
                .child(Textarea::new(area).appearance(false).bordered(false))
                .into_any_element(),
            (None, Kind::Flag) => {
                let on = *v == true;
                row().gap(px(8.)).child(Switch::new(SharedString::from(format!("flag-{name}"))).checked(on).on_click(cx.listener(move |this, on: &bool, _, cx| this.set(&own, Some(json!(on)), cx)))).child(div().text_size(px(14.)).text_color(c.muted_fg).child(if on { "On" } else { "Off" })).into_any_element()
            }
            (None, _) => {
                let now = shown(v);
                let choices: Vec<String> = schema["enum"].as_array().into_iter().flatten().map(shown).collect();
                let this = cx.entity().downgrade();
                let held = now.clone();
                div().flex().child(kit::select(SharedString::from(format!("choice-{name}")), if now.is_empty() { "Not set".into() } else { now.clone() }, !now.is_empty(), c).w(px(288.)).max_w_full().menu(move |menu, _, _| {
                    Some(String::new()).into_iter().chain(choices.clone()).fold(menu.width(288.), |menu, choice| {
                        let (this, own, pick) = (this.clone(), own.clone(), choice.clone());
                        menu.item(Item::new(if choice.is_empty() { "Not set".to_string() } else { choice.clone() }).checked(choice == held).on_click(move |_, _, cx| {
                            let _ = this.update(cx, |this, cx| this.set(&own, Some(json!(pick)), cx));
                        }))
                    })
                })).into_any_element()
            }
        };
        let title = schema["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(name).to_string();
        let label = col()
            .min_w_0()
            .when(!narrow, |d| d.w(px(208.)).flex_shrink_0())
            .child(row().gap(px(6.)).child(icon(mark, 14., c.muted_fg)).child(div().min_w_0().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(title)).when(required, |d| d.child(div().text_color(c.destructive).child("*"))))
            .child(address(name, c));
        let body = col().flex_1().min_w_0().w_full().child(control).when(!says.is_empty(), |d| d.child(kit::small(says, c).mt(px(6.)).max_w(px(500.))));
        let base = if narrow { col().gap(px(8.)) } else { row().items_start().gap(px(24.)) };
        base.w_full().py(px(16.)).child(label).child(body).into_any_element()
    }

    fn loose(&self, form: &Form, name: &str, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let Some(Control::Line(input)) = form.controls.get(name) else { return Empty.into_any_element() };
        let own = name.to_string();
        row()
            .w_full()
            .items_start()
            .gap(px(8.))
            .py(px(12.))
            .child(col().w(px(if self.width.narrow() { 110. } else { 208. })).flex_shrink_0().min_w_0().child(div().truncate().font_family(MONO).text_size(px(14.)).line_height(px(20.)).child(name.to_string())).child(address(name, c)))
            .child(div().flex_1().min_w_0().child(Input::new(input)))
            .child(key(SharedString::from(format!("drop-{name}")), i!("trash"), format!("Remove {name}")).dim(Dim::Md).tint(c.foreground).on_click(cx.listener(move |this, _, _, cx| {
                if let Some(form) = &mut this.form {
                    form.controls.remove(&own);
                }
                this.set(&own, None, cx);
            })))
            .into_any_element()
    }

    fn adding(&self, form: &Form, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let name = form.name.read(cx).value().trim().to_string();
        let clash = form.values.contains_key(&name);
        col()
            .w_full()
            .py(px(12.))
            .gap(px(8.))
            .child(
                row()
                    .gap(px(8.))
                    .child(div().w(px(160.)).flex_shrink_0().font_family(MONO).child(Input::new(&form.name)))
                    .child(div().flex_1().min_w_0().child(Input::new(&form.value)))
                    .child(button("add-value", "Add").look(Look::Outline).glyph(i!("plus")).disabled(name.is_empty() || clash).on_click(cx.listener(|this, _, window, cx| this.add(window, cx)))),
            )
            .when(clash, |d| d.child(kit::small(format!("A setting called {name} already exists."), c).text_color(c.destructive)))
            .into_any_element()
    }
}

fn address(name: &str, c: &Colors) -> Div {
    div().mt(px(4.)).font_family(MONO).text_size(px(11.)).line_height(px(15.)).text_color(c.muted_fg).child(format!("settings.{name}"))
}

fn ruled(rows: Vec<AnyElement>, narrow: bool, c: &Colors) -> AnyElement {
    let last = rows.len().saturating_sub(1);
    kit::card(c).px(px(if narrow { 12. } else { 20. })).children(rows.into_iter().enumerate().map(|(n, r)| div().w_full().when(n < last, |d| d.border_b_1().border_color(c.border)).child(r))).into_any_element()
}

impl Render for Settings {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let narrow = self.width.narrow();
        let answer = fetch(&self.path, cx);
        let Some(detail) = answer else {
            let body = kit::unread("Couldn't read the signal", &self.path, cx).unwrap_or_else(|| {
                let stat = |label| Stat { label, value: None, hint: String::new(), warn: false };
                col()
                    .child(kit::header(Head { glyph: Some(i!("settings-2")), title: "Signal settings".into(), ..Default::default() }, narrow, &c))
                    .child(kit::stats(vec![stat("Published"), stat("This draft"), stat("In step")], narrow, &c))
                    .child(kit::section(Section { label: "Settings", ..Default::default() }, &c, ruled(coming::rows("setting-coming", 4, px(76.), &c), narrow, &c)))
                    .into_any_element()
            });
            return div().size_full().child(kit::frame("signal-settings", &self.width, vec![body]));
        };
        if self.form.is_none() {
            self.load(&detail, window, cx);
        }
        let Some(form) = &self.form else { return div() };
        let s = &detail["signal"];
        let schema = &s["draft"]["settingsSchema"];
        let fields = schema["properties"].as_object().cloned().unwrap_or_default();
        let free = fields.is_empty();
        let empty = Map::new();
        let dirty = form.values != *s["settings"].as_object().unwrap_or(&empty);
        let live = detail["liveSettings"].as_object();
        let behind = live.is_some_and(|l| *l != form.values);
        let version = detail["versions"].as_array().into_iter().flatten().find(|v| v["id"] == s["activeVersionId"]).and_then(|v| v["version"].as_i64());
        let state = text(&s["status"]);
        let to = signal(&self.signal);
        let fg = c.foreground;
        let facts = vec![
            kit::status(state.clone(), match state.as_str() { "active" => Tone::Ok, "paused" => Tone::Warn, _ => Tone::Neutral }, true, &c).into_any_element(),
            div().child(if free { "no schema".into() } else { ui::plural(fields.len(), "setting") }).into_any_element(),
            super::rows::stop(div().id("open-builder"), &c).role(Role::Link).cursor_pointer().hover(move |s| s.text_color(fg).underline()).child("Open the builder").on_click(move |e, window, cx| go(to.clone(), e, window, cx)).into_any_element(),
        ];
        let lead = if free { "This signal declares no settings schema, so its values are free-form. Add them below as they are read: every expression sees them as settings.*." } else { "The values every expression reads as settings.*, drawn from the signal's settings schema. Change them here and publish; the graph stays as it is." };
        let mut out = vec![kit::header(Head { glyph: Some(i!("settings-2")), title: format!("{} settings", text(&s["name"])).into(), lead: lead.into(), facts, ..Default::default() }, narrow, &c)];
        let stat = |label, value: String, hint: &str, warn| Stat { label, value: Some(value), hint: hint.into(), warn };
        out.push(kit::stats(
            vec![
                stat("Published", if live.is_none() { "Never".into() } else { version.map_or("Yes".into(), |v| format!("v{v}")) }, if live.is_none() { "no run can start yet" } else { "what new runs read" }, false),
                stat("This draft", if dirty { "Edited" } else { "Saved" }.into(), if dirty { "unsaved changes" } else { "matches what the server holds" }, dirty),
                stat("In step", if behind { "No" } else { "Yes" }.into(), if behind { "publish to catch up" } else { "published settings match" }, behind),
            ],
            narrow,
            &c,
        ));
        if let Some((title, says)) = &self.error {
            out.push(div().mb(px(24.)).child(kit::trouble(title.clone(), says.clone(), None, &c)).into_any_element());
        }
        if !free {
            let required: Vec<&str> = schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
            let rows = fields.iter().map(|(k, f)| self.field(form, k, f, required.contains(&k.as_str()), &c, cx)).collect();
            out.push(kit::section(Section { label: "Settings", hint: "Each field is drawn from its type in the signal's settings schema.", ..Default::default() }, &c, ruled(rows, narrow, &c)));
        }
        let extra: Vec<&String> = form.values.keys().filter(|k| !fields.contains_key(*k)).collect();
        if free || !extra.is_empty() {
            let rows = extra.iter().map(|k| self.loose(form, k, &c, cx)).chain(Some(self.adding(form, &c, cx))).collect();
            let (label, hint) = if free { ("Values", "Named values this signal reads. Add the ones its expressions use.") } else { ("Other values", "Set outside the schema: kept so a save never drops them.") };
            out.push(kit::section(Section { label, hint, ..Default::default() }, &c, ruled(rows, narrow, &c)));
        }
        if let Some(live) = live.filter(|_| behind) {
            let source = serde_json::to_string_pretty(live).unwrap_or_default();
            let body = kit::card(&c).child(div().id("published").max_h(px(248.)).overflow_y_scroll().px(px(20.)).py(px(12.)).font_family(MONO).text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(StyledText::new(source)));
            out.push(kit::section(Section { label: "Published settings", hint: "What runs started before the next publish read. Saving this page changes the draft only.", ..Default::default() }, &c, body));
        }
        let busy = self.busy.is_some();
        let foot = row()
            .w_full()
            .flex_shrink_0()
            .flex_wrap()
            .gap(px(8.))
            .px(px(if narrow { 16. } else { 32. }))
            .py(px(12.))
            .border_t_1()
            .border_color(c.border)
            .bg(c.background)
            .child(button("save-publish", if self.busy == Some(true) { "Publishing\u{2026}" } else { "Save and publish" }).look(Look::Outline).dim(Dim::Md).glyph(i!("cloud-upload")).disabled(busy || (!dirty && !behind)).on_click(cx.listener(|this, _, _, cx| this.save(true, cx))))
            .when(state == "draft", |d| d.child(kit::small("This signal is a draft: publish it before any run reads these.", &c)))
            .child(div().flex_1())
            .child(button("save-settings", if self.busy == Some(false) { "Saving\u{2026}" } else { "Save" }).look(Look::Primary).dim(Dim::Md).busy(busy).on_click(cx.listener(|this, _, _, cx| this.save(false, cx))));
        div().size_full().flex().flex_col().child(div().flex_1().min_h_0().w_full().child(kit::frame("signal-settings", &self.width, out))).child(foot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_field_is_drawn_as_the_thing_it_is() {
        let kinds = [
            json!({"type": "array", "items": {"type": "string"}}),
            json!({"type": ["integer", "null"]}),
            json!({"type": "boolean"}),
            json!({"type": "string", "enum": ["a"]}),
            json!({"type": "object"}),
            json!({"type": "string", "description": "x".repeat(71)}),
            json!({"type": "array", "items": {"type": "object"}}),
            json!({}),
        ];
        assert_eq!(kinds.each_ref().map(kind_of), [Kind::Lines, Kind::Number, Kind::Flag, Kind::Choice, Kind::Object, Kind::Long, Kind::Text, Kind::Text]);
    }

    #[test]
    fn a_number_keeps_what_it_was() {
        assert_eq!(read_number("3"), Some(Some(json!(3))));
        assert_eq!(read_number(" 2.5 "), Some(Some(json!(2.5))));
        assert_eq!(read_number(""), Some(None));
        // What is half typed changes nothing.
        assert_eq!(read_number("-"), None);
    }

    #[test]
    fn a_line_said_twice_is_marked_and_kept() {
        let lines = ["Release notes", " ", "Tests", "Release notes "].map(str::to_string);
        assert_eq!(kept(&lines), ["Release notes", "Tests", "Release notes"]);
        assert_eq!(doubled(&lines), HashSet::from(["Release notes".to_string()]));
    }
}
