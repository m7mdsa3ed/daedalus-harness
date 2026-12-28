//! The models of a profile, changed in place. Each is one line with its logo and key specs, and the one that is
//! open has its fields grouped under it alongside smart matching against models.dev and a searchable logo picker.
//! What a model holds beside those (prices, kinds, effort levels, provenance) is kept as it was.

use crate::{
    float::Item,
    i,
    pages::{failed, fetch},
    signals::{
        kit,
        rows::{self, Row},
    },
    store::store,
    theme::{Colors, MONO, colors, px},
    ui::{self, Dim, Input, Look, button, col, icon, row},
};
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// This many lines and the rest wait behind a key. A gateway may name hundreds.
const FEW: usize = 8;

/// What a model can be (server/src/db/schema.ts `MODEL_KINDS`). A chat model is offered for a thread; the others
/// are called by their wire and never appear in a thread's picker.
const KINDS: [(&str, &str, &str); 5] = [
    ("chat", "Chat", "A thread's model"),
    ("decision", "Decision", "Typed questions"),
    ("completion", "Completion", "Fill the middle"),
    ("transcription", "Transcription", "Speech to text"),
    ("realtime", "Realtime", "Speech to speech"),
];

/// The protocols a non-chat kind can be called by (server/src/db/schema.ts `MODEL_WIRES`).
fn wires(kind: &str) -> &'static [(&'static str, &'static str)] {
    match kind {
        "decision" => &[("systemone", "systemone — /v1/systemone"), ("systemone-gateway", "systemone-gateway — /v1/decisions"), ("gemini", "gemini — /v1beta/decisions")],
        "transcription" => &[("openai-transcriptions", "openai-transcriptions — /audio/transcriptions"), ("gemini-interactions", "gemini-interactions — /v1beta/interactions")],
        "realtime" => &[("gemini-live", "gemini-live — BidiGenerateContent"), ("openai-realtime", "openai-realtime — /realtime")],
        "completion" => &[("openai-completions", "openai-completions — prompt + suffix")],
        _ => &[],
    }
}

/// Whether a decision model on this wire can be sent a picture (server/src/decide.ts `WIRES`).
fn carries_images(wire: &str) -> bool {
    matches!(wire, "gemini" | "systemone-gateway")
}

fn reads_images(model: &Value) -> bool {
    model["kind"] == "decision" && carries_images(&word(model, "wire")) && model["modalities"].as_array().is_some_and(|m| m.iter().any(|m| m == "image"))
}

/// What a model reads, with images or without them. The rest of what it reads stays.
fn with_images(mut reads: Vec<String>, on: bool) -> Vec<String> {
    reads.retain(|r| r != "image");
    if on {
        if reads.is_empty() {
            reads.push("text".into());
        }
        reads.push("image".into());
    }
    reads
}

/// The URL models.dev serves a provider's mark from.
pub fn provider_logo_url(provider_id: &str) -> String {
    format!("https://models.dev/logos/{provider_id}.svg")
}

/// A compact price chip string such as "$3/$15", or None when unset.
fn price_label(model: &Value) -> Option<String> {
    let pricing = model.get("pricing")?;
    let input = pricing["input"].as_f64()?;
    let output = pricing["output"].as_f64()?;
    Some(format!("${}/${}", nice(input), nice(output)))
}

/// Short metadata summary line for a models.dev search hit.
fn hit_summary(hit: &Value) -> String {
    let mut parts = Vec::new();
    if let Some(ctx) = hit["contextWindow"].as_i64() {
        parts.push(format!("{} ctx", ui::tokens(ctx)));
    }
    if let Some(out) = hit["maxOutputTokens"].as_i64() {
        parts.push(format!("{} out", ui::tokens(out)));
    }
    if let Some(price) = price_label(hit) {
        parts.push(price);
    }
    if let Some(efforts) = hit["reasoningEfforts"].as_array().filter(|a| !a.is_empty()) {
        let joined = efforts.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ");
        if !joined.is_empty() {
            parts.push(format!("efforts: {joined}"));
        }
    }
    if let Some(mods) = hit["modalities"].as_array().filter(|a| !a.is_empty()) {
        let joined = mods.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ");
        if !joined.is_empty() {
            parts.push(joined);
        }
    }
    parts.join(" \u{b7} ")
}

/// Apply a models.dev search hit onto an existing model row. The row's `id` is preserved because it is what the
/// gateway expects; a custom `label` typed by the user survives unless it was blank or still matched the id.
fn apply_candidate(model: &mut Value, hit: &Value) {
    let Some(map) = model.as_object_mut() else { return };
    let current_id = map.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
    let current_label = map.get("label").and_then(Value::as_str).unwrap_or_default().to_string();
    let hit_id = hit["id"].as_str().unwrap_or_default();
    let hit_label = hit["label"].as_str().unwrap_or_default();
    let provider_id = hit["providerId"].as_str().unwrap_or_default();
    let dev_ref = hit["devRef"].as_str().filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| if !provider_id.is_empty() { format!("{provider_id}/{hit_id}") } else { hit_id.to_string() });

    if !dev_ref.is_empty() {
        map.insert("devRef".into(), json!(dev_ref));
    }
    if (current_label.is_empty() || current_label == current_id) && !hit_label.is_empty() && hit_label != hit_id {
        map.insert("label".into(), json!(hit_label));
    }
    if let Some(desc) = hit["description"].as_str().filter(|s| !s.is_empty()) {
        map.insert("description".into(), json!(desc));
    }
    match hit["contextWindow"].as_i64() {
        Some(n) if n > 0 => {
            map.insert("contextWindow".into(), json!(n));
        }
        _ => {
            map.remove("contextWindow");
        }
    }
    match hit["maxOutputTokens"].as_i64() {
        Some(n) if n > 0 => {
            map.insert("maxOutputTokens".into(), json!(n));
        }
        _ => {
            map.remove("maxOutputTokens");
        }
    }
    if let Some(pricing) = hit.get("pricing").filter(|p| p.is_object()) {
        map.insert("pricing".into(), pricing.clone());
    } else {
        map.remove("pricing");
    }
    let efforts: Vec<Value> = hit["reasoningEfforts"].as_array().into_iter().flatten().filter(|v| v.is_string()).cloned().collect();
    map.insert("reasoningEfforts".into(), Value::Array(efforts));
    let mods: Vec<Value> = hit["modalities"].as_array().into_iter().flatten().filter(|v| v.is_string()).cloned().collect();
    if mods.is_empty() {
        map.remove("modalities");
    } else {
        map.insert("modalities".into(), Value::Array(mods));
    }
    let icon_url = hit["iconUrl"].as_str().filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| if !provider_id.is_empty() { provider_logo_url(provider_id) } else { String::new() });
    if icon_url.is_empty() {
        map.remove("iconUrl");
    } else {
        map.insert("iconUrl".into(), json!(icon_url));
    }
}

/// Convert a models.dev candidate into a new catalog entry to append.
fn candidate_entry(hit: &Value) -> Value {
    let mut entry = json!({
        "id": hit["id"].as_str().unwrap_or_default(),
        "label": hit["label"].as_str().filter(|s| !s.is_empty()).unwrap_or_else(|| hit["id"].as_str().unwrap_or_default()),
        "reasoningEfforts": [],
    });
    apply_candidate(&mut entry, hit);
    named(entry)
}

// ---- searchable models.dev logo input ----

/// A URL input with a live preview thumbnail and a toggleable searchable models.dev provider logo picker.
/// Unless the user types or pastes a custom URL, they can search models.dev providers and pick a mark in one click.
pub struct LogoInput {
    input: Entity<InputState>,
    search: Entity<InputState>,
    open: bool,
    fallback_label: String,
    placeholder: &'static str,
}

impl LogoInput {
    pub fn new(value: String, fallback_label: String, placeholder: &'static str, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder).default_value(value));
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search models.dev provider logo..."));
        cx.subscribe(&input, |_, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        })
        .detach();
        cx.subscribe(&search, |_, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        })
        .detach();
        Self { input, search, open: false, fallback_label, placeholder }
    }

    pub fn text(&self, cx: &App) -> String {
        self.input.read(cx).value().trim().to_string()
    }

    fn toggle(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.open = !self.open;
        if self.open {
            let search = self.search.clone();
            search.update(cx, |s, cx| s.focus(window, cx));
        }
        cx.notify();
    }

    fn pick(&mut self, url: String, window: &mut Window, cx: &mut Context<Self>) {
        self.open = false;
        self.input.update(cx, |i, cx| i.set_value(url, window, cx));
        cx.notify();
    }
}

impl Render for LogoInput {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let url = self.text(cx);
        let fallback = self.fallback_label.clone();
        let preview = if url.is_empty() {
            row()
                .flex_shrink_0()
                .justify_center()
                .size(px(32.))
                .rounded(px(10.))
                .border_1()
                .border_color(c.rim)
                .bg(c.well)
                .child(icon(i!("image"), 15., c.muted_fg))
                .into_any_element()
        } else {
            ui::project_tile(&fallback, &url, 32., 10., cx)
        };
        let has_url = !url.is_empty();
        let open = self.open;
        let picker = open.then(|| {
            let needle = self.search.read(cx).value().trim().to_lowercase();
            let answer = fetch("/api/models-dev/providers", cx);
            let body = match answer {
                None => match failed("/api/models-dev/providers", cx) {
                    Some(err) => row().gap(px(6.)).px(px(10.)).py(px(8.)).child(icon(i!("circle-alert"), 13., c.destructive)).child(div().text_size(px(12.)).text_color(c.destructive).child(format!("Couldn't load models.dev providers: {err}"))).into_any_element(),
                    None => row().gap(px(8.)).px(px(10.)).py(px(10.)).child(ui::spinner(13., c.muted_fg)).child(div().text_size(px(12.5)).text_color(c.muted_fg).child("Loading models.dev provider logos...")).into_any_element(),
                },
                Some(value) => {
                    let providers: Vec<(String, String)> = value["providers"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|p| {
                            let id = p["id"].as_str()?.to_string();
                            let name = p["name"].as_str().unwrap_or(&id).to_string();
                            Some((id, name))
                        })
                        .filter(|(id, name)| needle.is_empty() || id.to_lowercase().contains(&needle) || name.to_lowercase().contains(&needle))
                        .take(36)
                        .collect();
                    if providers.is_empty() {
                        div().px(px(10.)).py(px(10.)).text_size(px(12.5)).text_color(c.muted_fg).child("No models.dev provider matches.").into_any_element()
                    } else {
                        div()
                            .id("logo-providers")
                            .flex()
                            .flex_wrap()
                            .gap(px(6.))
                            .max_h(px(210.))
                            .overflow_y_scroll()
                            .children(providers.into_iter().enumerate().map(|(idx, (id, name))| {
                                let logo = provider_logo_url(&id);
                                let selected = url == logo;
                                let picked_url = logo.clone();
                                row()
                                    .id(("logo-provider", idx))
                                    .role(Role::Button)
                                    .aria_label(name.clone())
                                    .h(px(32.))
                                    .px(px(8.))
                                    .gap(px(7.))
                                    .rounded(px(8.))
                                    .border_1()
                                    .border_color(if selected { c.primary.opacity(0.6) } else { c.rim })
                                    .bg(if selected { c.primary.opacity(0.1) } else { c.background })
                                    .cursor_pointer()
                                    .hover(|s| s.bg(c.hover))
                                    .child(ui::project_tile(&name, &logo, 18., 4., cx))
                                    .child(div().text_size(px(12.5)).font_weight(FontWeight::MEDIUM).child(name))
                                    .on_click(cx.listener(move |this, _, window, cx| this.pick(picked_url.clone(), window, cx)))
                            }))
                            .into_any_element()
                    }
                }
            };
            col()
                .w_full()
                .p(px(10.))
                .gap(px(8.))
                .rounded(px(10.))
                .border_1()
                .border_color(c.rim)
                .bg(c.well)
                .child(Input::new(&self.search).cleanable(true))
                .child(body)
        });
        col()
            .w_full()
            .gap(px(8.))
            .child(
                row()
                    .w_full()
                    .gap(px(8.))
                    .child(preview)
                    .child(div().flex_1().min_w_0().child(Input::new(&self.input).font_family(MONO).text_size(px(12.5)).cleanable(has_url)))
                    .child(
                        button("toggle-logo-search", if open { "Close" } else { "Search logo" })
                            .look(if open { Look::Secondary } else { Look::Outline })
                            .dim(Dim::Sm)
                            .glyph(if open { i!("x") } else { i!("search") })
                            .on_click(cx.listener(|this, _, window, cx| this.toggle(window, cx))),
                    ),
            )
            .when(url.is_empty() && !open, |d| {
                d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(format!("Paste an image URL ({}) or search models.dev provider logos.", self.placeholder)))
            })
            .children(picker)
    }
}

// ---- models.dev search state ----

enum SearchState {
    Idle,
    Loading,
    Ready(Vec<Value>),
    Failed(String),
}

struct DevSearch {
    query: Entity<InputState>,
    state: SearchState,
    /// Generation counter so late responses for stale queries are dropped.
    seq: u64,
    /// Optional model row index being matched; None means browse/add mode.
    for_row: Option<usize>,
    _heard: Subscription,
}

struct Open {
    at: usize,
    /// The id the line had when it was opened, so editing it can drop the models.dev provenance.
    started_id: String,
    id: Entity<InputState>,
    label: Entity<InputState>,
    room: Entity<InputState>,
    out: Entity<InputState>,
    efforts: Entity<InputState>,
    modalities: Entity<InputState>,
    price_in: Entity<InputState>,
    price_out: Entity<InputState>,
    peak_windows: Entity<InputState>,
    peak_mult: Entity<InputState>,
    icon: Entity<LogoInput>,
    group: Entity<InputState>,
    criteria: Entity<InputState>,
    kind: String,
    wire: String,
    peak_when: String,
    routable: bool,
    /// Why what is written cannot be kept.
    wrong: Option<String>,
    _heard: Vec<Subscription>,
}

/// The list asks for what its provider serves. The form holds the address and the key, so it does the asking.
pub struct FetchModels;

impl EventEmitter<FetchModels> for ModelList {}

pub struct ModelList {
    /// The provider is being asked, and what came of the last time.
    fetching: bool,
    fetched: Option<(bool, String)>,
    models: Vec<Value>,
    open: Option<Open>,
    find: Entity<InputState>,
    all: bool,
    /// Inline models.dev search panel (either global "Add from models.dev" or per-row "Match on models.dev").
    dev_search: Option<DevSearch>,
}

fn word(model: &Value, key: &str) -> String {
    model[key].as_str().unwrap_or_default().to_string()
}

/// Whether a thread can run on it. One that says nothing about it is a chat model.
fn chats(model: &Value) -> bool {
    matches!(model["kind"].as_str(), None | Some("" | "chat"))
}

/// A model always has a name: its id, until it is given one.
fn named(mut model: Value) -> Value {
    if word(&model, "label").is_empty() {
        model["label"] = model["id"].clone();
    }
    model
}

/// "200000", "200_000", "200k" and "1m" are context windows. Nothing at all is one that is not known.
fn window_of(text: &str) -> Result<Option<i64>, String> {
    let said = text.trim().to_lowercase().replace([',', '_', ' '], "");
    if said.is_empty() {
        return Ok(None);
    }
    let (digits, times) = match said.strip_suffix('k') {
        Some(rest) => (rest, 1_000),
        None => said.strip_suffix('m').map_or((said.as_str(), 1), |rest| (rest, 1_000_000)),
    };
    digits.parse::<i64>().ok().and_then(|n| n.checked_mul(times)).filter(|n| *n > 0).map(Some).ok_or_else(|| format!("\"{}\" is not a context window. Write a number of tokens, such as 200000 or 200k.", text.trim()))
}

/// A positive whole number, or nothing at all for a blank box.
fn number_of(text: &str, what: &str) -> Result<Option<i64>, String> {
    let said = text.trim();
    if said.is_empty() {
        return Ok(None);
    }
    match said.replace([',', '_', ' '], "").parse::<i64>() {
        Ok(n) if n > 0 => Ok(Some(n)),
        Ok(_) => Err(format!("{what} must be above 0.")),
        Err(_) => Err(format!("\"{said}\" is not a number")),
    }
}

/// A positive decimal, or nothing at all for a blank box.
fn decimal_of(text: &str, what: &str) -> Result<Option<f64>, String> {
    let said = text.trim();
    if said.is_empty() {
        return Ok(None);
    }
    match said.parse::<f64>() {
        Ok(n) if n.is_finite() && n >= 0.0 => Ok(Some(n)),
        _ => Err(format!("{what} must be a number of 0 or above.")),
    }
}

/// A price may be 0, a multiplier may not: the server refuses one.
fn multiplier_of(text: &str) -> Result<Option<f64>, String> {
    match decimal_of(text, "Multiplier")? {
        Some(n) if n == 0.0 => Err("Multiplier must be above 0.".into()),
        other => Ok(other),
    }
}

/// Comma- or space-separated words, lower-cased: efforts and modalities.
fn list_of(text: &str) -> Vec<String> {
    text.split(|ch: char| ch == ',' || ch.is_whitespace()).map(|w| w.trim().to_lowercase()).filter(|w| !w.is_empty()).collect()
}

fn listed(model: &Value, key: &str) -> String {
    model[key].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")
}

fn nice(n: f64) -> String {
    if (n.fract()).abs() < 1e-9 { format!("{}", n as i64) } else { n.to_string() }
}

/// Put what a provider named with what is there. A model that is known keeps all it says and gains only what it
/// did not say. Tells how many are new.
fn joined(models: &mut Vec<Value>, found: &Value) -> usize {
    let before = models.len();
    for new in found.as_array().into_iter().flatten().filter(|m| !word(m, "id").is_empty()) {
        match models.iter_mut().find(|m| m["id"] == new["id"]) {
            Some(old) => {
                if let (Some(old), Some(new)) = (old.as_object_mut(), new.as_object()) {
                    for (key, value) in new.iter().filter(|(_, value)| !value.is_null()) {
                        if !old.contains_key(key) {
                            old.insert(key.clone(), value.clone());
                        }
                    }
                }
            }
            None => models.push(named(new.clone())),
        }
    }
    models.len() - before
}

fn line_box(window: &mut Window, cx: &mut Context<ModelList>, hint: &'static str, value: String) -> Entity<InputState> {
    cx.new(|cx| InputState::new(window, cx).placeholder(hint).default_value(value))
}

impl ModelList {
    pub fn new(stored: &Value, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let find = cx.new(|cx| InputState::new(window, cx).placeholder("Filter models..."));
        cx.observe(&find, |_, _, cx| cx.notify()).detach();
        let models = stored.as_array().into_iter().flatten().filter(|m| m.is_object()).cloned().map(named).collect();
        Self { models, open: None, find, all: false, dev_search: None, fetching: false, fetched: None }
    }

    /// What is to be saved, or why it cannot be.
    pub fn value(&self) -> Result<Value, String> {
        if let Some(why) = self.open.as_ref().and_then(|o| o.wrong.clone()) {
            return Err(why);
        }
        let mut seen = HashSet::new();
        for model in &self.models {
            let id = word(model, "id");
            if id.is_empty() {
                return Err("One of them has no id. Write it, or remove the model.".into());
            }
            if !seen.insert(id.clone()) {
                return Err(format!("{id} is listed twice."));
            }
        }
        Ok(Value::Array(self.models.clone()))
    }

    /// The id and name of each that a thread can run on.
    pub fn offers(&self) -> Vec<(String, String)> {
        self.models.iter().filter(|m| chats(m)).map(|m| (word(m, "id"), word(m, "label"))).filter(|m| !m.0.is_empty()).collect()
    }

    /// What the model with this id is called, whatever it is for.
    pub fn name(&self, id: &str) -> Option<String> {
        self.models.iter().find(|m| m["id"] == id).map(|m| word(m, "label"))
    }

    fn fetch(&mut self, cx: &mut Context<Self>) {
        (self.fetching, self.fetched) = (true, None);
        cx.emit(FetchModels);
        cx.notify();
    }

    /// What the provider answered: its models are joined to these, or why there are none.
    pub fn fetched(&mut self, answer: Result<Value, String>, cx: &mut Context<Self>) {
        self.fetching = false;
        self.fetched = Some(match answer {
            Ok(found) => {
                // Its fields would go on saying what the line said before.
                self.open = None;
                self.dev_search = None;
                match joined(&mut self.models, &found) {
                    0 => (true, "Nothing new. All of them are in the list.".into()),
                    n => (true, format!("{} added.", ui::plural(n, "model"))),
                }
            }
            Err(why) => (false, why),
        });
        cx.notify();
    }

    fn open_dev_search(&mut self, for_row: Option<usize>, seed: String, window: &mut Window, cx: &mut Context<Self>) {
        if self.dev_search.as_ref().is_some_and(|s| s.for_row == for_row) {
            self.dev_search = None;
            return cx.notify();
        }
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Search models.dev (e.g. claude sonnet, gpt4o, vendor/id)...").default_value(seed));
        let heard = cx.subscribe(&query, |this, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                this.run_dev_search(cx);
            }
        });
        query.update(cx, |q, cx| q.focus(window, cx));
        self.dev_search = Some(DevSearch { query, state: SearchState::Idle, seq: 0, for_row, _heard: heard });
        self.run_dev_search(cx);
    }

    fn run_dev_search(&mut self, cx: &mut Context<Self>) {
        let Some(search) = self.dev_search.as_mut() else { return };
        search.seq += 1;
        let seq = search.seq;
        let q = search.query.read(cx).value().trim().to_string();
        search.state = SearchState::Loading;
        let path = format!("/api/models-dev/search?limit=25&q={}", crate::net::encode(&q));
        let call = store(cx).update(cx, |s, cx| s.call("GET", &path, None, cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                let Some(search) = this.dev_search.as_mut().filter(|s| s.seq == seq) else { return };
                search.state = match result {
                    Ok(value) => SearchState::Ready(value["models"].as_array().cloned().unwrap_or_default()),
                    Err(err) => SearchState::Failed(err.to_string()),
                };
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn pick_dev_hit(&mut self, hit: Value, window: &mut Window, cx: &mut Context<Self>) {
        let target = self.dev_search.as_ref().and_then(|s| s.for_row);
        match target {
            Some(at) => {
                if let Some(model) = self.models.get_mut(at) {
                    apply_candidate(model, &hit);
                }
                self.dev_search = None;
                self.unfold(at, window, cx);
            }
            None => {
                let id = word(&hit, "id");
                if id.is_empty() {
                    return;
                }
                if !self.models.iter().any(|m| word(m, "id") == id) {
                    self.models.push(candidate_entry(&hit));
                }
                cx.notify();
            }
        }
    }

    fn clear_dev_ref(&mut self, cx: &mut Context<Self>) {
        let Some(at) = self.open.as_ref().map(|o| o.at) else { return };
        if let Some(map) = self.models.get_mut(at).and_then(Value::as_object_mut) {
            map.remove("devRef");
        }
        cx.notify();
    }

    fn unfold(&mut self, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(model) = self.models.get(at) else { return };
        let id_text = word(model, "id");
        let label = Some(word(model, "label")).filter(|l| *l != id_text).unwrap_or_default();
        let room = model["contextWindow"].as_i64().map(|n| n.to_string()).unwrap_or_default();
        let out = model["maxOutputTokens"].as_i64().map(|n| n.to_string()).unwrap_or_default();
        let efforts = listed(model, "reasoningEfforts");
        let modalities = listed(model, "modalities");
        let pricing = model.get("pricing");
        let price_in = pricing.and_then(|p| p["input"].as_f64()).map(nice).unwrap_or_default();
        let price_out = pricing.and_then(|p| p["output"].as_f64()).map(nice).unwrap_or_default();
        let peak = model.get("peak");
        let peak_windows = peak.and_then(|p| p["windows"].as_str()).unwrap_or_default().to_string();
        let peak_mult = peak.and_then(|p| p["multiplier"].as_f64()).map(nice).unwrap_or_default();
        let peak_when = if peak.and_then(|p| p["when"].as_str()) == Some("off-peak") { "off-peak".to_string() } else { "peak".to_string() };
        let kind = match model["kind"].as_str() {
            Some(k) if !k.is_empty() => k.to_string(),
            _ => "chat".to_string(),
        };
        let wire = word(model, "wire");
        let routable = model["routable"] == true;
        let icon_url = word(model, "iconUrl");
        let group = word(model, "group");
        let criteria = word(model, "routeCriteria");
        let fallback_name = if label.is_empty() { id_text.clone() } else { label.clone() };

        let id = line_box(window, cx, "As the provider spells it", id_text.clone());
        let label = line_box(window, cx, "Same as the id", label);
        let room = line_box(window, cx, "e.g. 200k or 1m", room);
        let out = line_box(window, cx, "e.g. 16384", out);
        let efforts = line_box(window, cx, "low, medium, high", efforts);
        let modalities = line_box(window, cx, "text, image", modalities);
        let price_in = line_box(window, cx, "3", price_in);
        let price_out = line_box(window, cx, "15", price_out);
        let peak_windows = line_box(window, cx, "01:00-04:00, 06:00-10:00 UTC", peak_windows);
        let peak_mult = line_box(window, cx, "2", peak_mult);
        let icon = cx.new(|cx| LogoInput::new(icon_url, fallback_name, "https://models.dev/logos/anthropic.svg", window, cx));
        let group = line_box(window, cx, "e.g. Frontier, Fast", group);
        let criteria = line_box(window, cx, "Multi-file refactors, design trade-offs", criteria);

        let mut heard = Vec::new();
        for input in [&id, &label, &room, &out, &efforts, &modalities, &price_in, &price_out, &peak_windows, &peak_mult, &group, &criteria] {
            heard.push(cx.subscribe(input, |this, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    this.written(cx);
                }
            }));
        }
        heard.push(cx.observe(&icon, |this, _, cx| {
            this.written(cx);
        }));
        self.open = Some(Open { at, started_id: id_text, id, label, room, out, efforts, modalities, price_in, price_out, peak_windows, peak_mult, icon, group, criteria, kind, wire, peak_when, routable, wrong: None, _heard: heard });
        cx.notify();
    }

    fn written(&mut self, cx: &mut Context<Self>) {
        let Some(open) = self.open.as_mut() else { return };
        let at = open.at;
        let id = open.id.read(cx).value().trim().to_string();
        let label = open.label.read(cx).value().trim().to_string();
        let room = window_of(&open.room.read(cx).value());
        let out = number_of(&open.out.read(cx).value(), "Max output tokens");
        let efforts = list_of(&open.efforts.read(cx).value());
        let modalities = list_of(&open.modalities.read(cx).value());
        let price_in = decimal_of(&open.price_in.read(cx).value(), "Price in");
        let price_out = decimal_of(&open.price_out.read(cx).value(), "Price out");
        let icon = open.icon.read(cx).text(cx);
        let group = open.group.read(cx).value().trim().to_string();
        let criteria = open.criteria.read(cx).value().trim().to_string();
        let peak_windows = open.peak_windows.read(cx).value().trim().to_string();
        let peak_mult = multiplier_of(&open.peak_mult.read(cx).value());
        let kind = open.kind.clone();
        let wire = open.wire.clone();
        let peak_when = if open.peak_when == "off-peak" { "off-peak" } else { "peak" };
        let routable = open.routable;
        let started_id = open.started_id.clone();

        let mut wrong = None;
        let pricing = match (&price_in, &price_out) {
            (Ok(Some(i)), Ok(Some(o))) => Some((*i, *o)),
            (Ok(None), Ok(None)) => None,
            (Err(why), _) | (_, Err(why)) => {
                wrong = wrong.or(Some(why.clone()));
                None
            }
            _ => {
                wrong = Some("Give both prices, or leave both empty.".into());
                None
            }
        };
        let Some(model) = self.models.get_mut(at) else { return };
        {
            let Some(map) = model.as_object_mut() else { return };
            map.insert("id".into(), json!(id));
            map.insert("label".into(), json!(if label.is_empty() { &id } else { &label }));
            // Provenance described the old id; an edited one must not claim it.
            if id != started_id {
                map.remove("devRef");
            }
            match room {
                Ok(Some(n)) => {
                    map.insert("contextWindow".into(), json!(n));
                }
                Ok(None) => {
                    map.remove("contextWindow");
                }
                Err(why) => wrong = wrong.or(Some(why)),
            }
            match out {
                Ok(Some(n)) => {
                    map.insert("maxOutputTokens".into(), json!(n));
                }
                Ok(None) => {
                    map.remove("maxOutputTokens");
                }
                Err(why) => wrong = wrong.or(Some(why)),
            }
            map.insert("reasoningEfforts".into(), json!(efforts));
            if modalities.is_empty() {
                map.remove("modalities");
            } else {
                map.insert("modalities".into(), json!(modalities));
            }
            match pricing {
                Some((i, o)) => {
                    map.insert("pricing".into(), json!({"input": i, "output": o}));
                }
                None => {
                    map.remove("pricing");
                }
            }
            if peak_windows.is_empty() {
                map.remove("peak");
            } else {
                let mut peak = Map::new();
                peak.insert("windows".into(), json!(peak_windows));
                peak.insert("when".into(), json!(peak_when));
                match peak_mult {
                    Ok(Some(m)) => {
                        peak.insert("multiplier".into(), json!(m));
                    }
                    Ok(None) => {}
                    Err(why) => wrong = wrong.or(Some(why)),
                }
                map.insert("peak".into(), Value::Object(peak));
            }
            if icon.is_empty() {
                map.remove("iconUrl");
            } else {
                map.insert("iconUrl".into(), json!(icon));
            }
            if group.is_empty() {
                map.remove("group");
            } else {
                map.insert("group".into(), json!(group));
            }
            if kind == "chat" {
                map.remove("kind");
            } else {
                map.insert("kind".into(), json!(kind));
            }
            if kind != "chat" && !wire.is_empty() {
                map.insert("wire".into(), json!(wire));
            } else {
                map.remove("wire");
            }
            if kind == "chat" && routable {
                map.insert("routable".into(), json!(true));
            } else {
                map.remove("routable");
            }
            if kind == "chat" && !criteria.is_empty() {
                map.insert("routeCriteria".into(), json!(criteria));
            } else {
                map.remove("routeCriteria");
            }
        }
        open.wrong = wrong;
        cx.notify();
    }

    fn set_kind(&mut self, kind: &str, cx: &mut Context<Self>) {
        let Some(open) = self.open.as_mut() else { return };
        open.kind = kind.to_string();
        if kind == "chat" || !wires(kind).iter().any(|w| w.0 == open.wire) {
            open.wire.clear();
        }
        self.written(cx);
    }

    fn set_wire(&mut self, wire: &str, cx: &mut Context<Self>) {
        let Some(open) = self.open.as_mut() else { return };
        open.wire = wire.to_string();
        self.written(cx);
    }

    /// Written into the same box a chat model's are, so there is one place they are kept.
    fn set_reads_images(&mut self, on: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.open.as_ref() else { return };
        let modalities = open.modalities.clone();
        let reads = with_images(list_of(&modalities.read(cx).value()), on).join(", ");
        modalities.update(cx, |input, cx| input.set_value(reads, window, cx));
        self.written(cx);
    }

    fn set_peak_when(&mut self, when: &str, cx: &mut Context<Self>) {
        let Some(open) = self.open.as_mut() else { return };
        open.peak_when = when.to_string();
        self.written(cx);
    }

    fn set_routable(&mut self, on: bool, cx: &mut Context<Self>) {
        let Some(open) = self.open.as_mut() else { return };
        open.routable = on;
        self.written(cx);
    }

    /// Open a line, or close the one that is. One that cannot be kept as it is written stays open.
    fn turn(&mut self, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        match &self.open {
            Some(open) if open.wrong.is_some() => {}
            Some(open) if open.at == at => {
                if self.dev_search.as_ref().is_some_and(|s| s.for_row == Some(at)) {
                    self.dev_search = None;
                }
                self.open = None;
                cx.notify();
            }
            _ => {
                if self.dev_search.as_ref().is_some_and(|s| s.for_row.is_some()) {
                    self.dev_search = None;
                }
                self.unfold(at, window, cx);
            }
        }
    }

    fn add(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.open.as_ref().is_some_and(|o| o.wrong.is_some()) {
            return;
        }
        let at = self.models.iter().position(|m| word(m, "id").is_empty()).unwrap_or_else(|| {
            self.models.push(json!({"id": "", "label": "", "reasoningEfforts": []}));
            self.models.len() - 1
        });
        self.unfold(at, window, cx);
        if let Some(open) = &self.open {
            let id = open.id.clone();
            id.update(cx, |id, cx| id.focus(window, cx));
        }
    }

    fn remove(&mut self, at: usize, cx: &mut Context<Self>) {
        if at < self.models.len() {
            self.models.remove(at);
        }
        if self.dev_search.as_ref().is_some_and(|s| s.for_row == Some(at)) {
            self.dev_search = None;
        }
        self.open = None;
        cx.notify();
    }

    fn cell(label: &'static str, basis: f32, el: AnyElement, c: &Colors) -> AnyElement {
        col().id(label).role(Role::Group).aria_label(label).flex_grow(1.).flex_shrink_1().flex_basis(px(basis)).min_w_0().gap(px(5.)).child(div().text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(label)).child(el).into_any_element()
    }

    fn section_card(title: &'static str, c: &Colors, content: impl IntoElement) -> Div {
        col()
            .w_full()
            .p(px(12.))
            .gap(px(10.))
            .rounded(px(10.))
            .border_1()
            .border_color(c.rim)
            .bg(c.background)
            .child(div().text_size(px(11.5)).font_weight(FontWeight::SEMIBOLD).text_color(c.muted_fg).child(title))
            .child(content)
    }

    fn dev_search_panel(&self, search: &DevSearch, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let existing: HashSet<String> = self.models.iter().map(|m| word(m, "id")).collect();
        let matching = search.for_row.is_some();
        let results = match &search.state {
            SearchState::Idle => div().px(px(6.)).py(px(8.)).text_size(px(12.5)).text_color(c.muted_fg).child("Type a model name, id, or gateway id (e.g. vendor/claude-sonnet-4).").into_any_element(),
            SearchState::Loading => row().gap(px(8.)).px(px(6.)).py(px(10.)).child(ui::spinner(13., c.muted_fg)).child(div().text_size(px(12.5)).text_color(c.muted_fg).child("Searching models.dev...")).into_any_element(),
            SearchState::Failed(err) => row()
                .flex_wrap()
                .gap(px(8.))
                .px(px(6.))
                .py(px(8.))
                .child(icon(i!("circle-alert"), 14., c.destructive))
                .child(div().flex_1().min_w_0().text_size(px(12.5)).text_color(c.destructive).child(format!("models.dev search failed: {err}")))
                .child(button("retry-dev-search", "Retry").look(Look::Outline).dim(Dim::Sm).glyph(i!("refresh-cw")).on_click(cx.listener(|this, _, _, cx| this.run_dev_search(cx))))
                .into_any_element(),
            SearchState::Ready(hits) if hits.is_empty() => div().px(px(6.)).py(px(10.)).text_size(px(12.5)).text_color(c.muted_fg).child("No models matched on models.dev. Try a shorter name or provider.").into_any_element(),
            SearchState::Ready(hits) => col()
                .id("dev-hits")
                .w_full()
                .max_h(px(280.))
                .overflow_y_scroll()
                .gap(px(4.))
                .children(hits.iter().enumerate().map(|(idx, hit)| {
                    let hit_id = word(hit, "id");
                    let hit_label = Some(word(hit, "label")).filter(|s| !s.is_empty()).unwrap_or_else(|| hit_id.clone());
                    let provider_id = word(hit, "providerId");
                    let provider_name = Some(word(hit, "providerName")).filter(|s| !s.is_empty()).unwrap_or_else(|| provider_id.clone());
                    let icon_url = Some(word(hit, "iconUrl")).filter(|s| !s.is_empty()).unwrap_or_else(|| if !provider_id.is_empty() { provider_logo_url(&provider_id) } else { String::new() });
                    let summary = hit_summary(hit);
                    let already = !matching && existing.contains(&hit_id);
                    let picked = hit.clone();
                    row()
                        .id(("dev-hit", idx))
                        .w_full()
                        .px(px(10.))
                        .py(px(8.))
                        .gap(px(10.))
                        .rounded(px(8.))
                        .border_1()
                        .border_color(c.rim)
                        .bg(c.background)
                        .when(!already, |d| d.cursor_pointer().hover(|s| s.bg(c.hover)).on_click(cx.listener(move |this, _, window, cx| this.pick_dev_hit(picked.clone(), window, cx))))
                        .child(ui::project_tile(&provider_name, &icon_url, 24., 6., cx))
                        .child(
                            col()
                                .flex_1()
                                .min_w_0()
                                .gap(px(1.))
                                .child(div().truncate().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(hit_label))
                                .child(div().truncate().font_family(MONO).text_size(px(11.5)).text_color(c.muted_fg).child(if provider_name.is_empty() { hit_id } else { format!("{provider_name} \u{b7} {hit_id}") }))
                                .when(!summary.is_empty(), |d| d.child(div().truncate().text_size(px(11.5)).text_color(c.muted_fg).child(summary))),
                        )
                        .child(if already {
                            ui::badge("Added", c.success.opacity(0.14), c.success).into_any_element()
                        } else {
                            let label = if matching { "Apply" } else { "Add" };
                            ui::badge(label, c.primary.opacity(0.12), c.primary).into_any_element()
                        })
                }))
                .into_any_element(),
        };
        col()
            .w_full()
            .p(px(12.))
            .gap(px(8.))
            .rounded(px(10.))
            .border_1()
            .border_color(c.primary.opacity(0.35))
            .bg(c.well)
            .child(
                row()
                    .w_full()
                    .gap(px(8.))
                    .child(icon(i!("sparkles"), 14., c.primary))
                    .child(div().flex_1().text_size(px(12.5)).font_weight(FontWeight::SEMIBOLD).child(if matching { "Smart match on models.dev" } else { "Add models from models.dev" }))
                    .child(
                        button("close-dev-search", "Close")
                            .look(Look::Ghost)
                            .dim(Dim::Sm)
                            .glyph(i!("x"))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.dev_search = None;
                                cx.notify();
                            })),
                    ),
            )
            .child(Input::new(&search.query).cleanable(true))
            .child(results)
            .into_any_element()
    }

    fn fields(&self, open: &Open, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let at = open.at;
        let model = &self.models[at];
        let dev_ref = word(model, "devRef");
        let text = |label: &'static str, basis: f32, input: Input| Self::cell(label, basis, input.into_any_element(), c);

        let this = cx.entity().downgrade();
        let kind_now = open.kind.clone();
        let kind_label = KINDS.iter().find(|k| k.0 == kind_now).map_or("Chat", |k| k.1);
        let kind_select = Self::cell(
            "Kind",
            160.,
            kit::select(SharedString::from(format!("model-kind-{at}")), kind_label, true, c)
                .w_full()
                .menu(move |menu, _, _| {
                    let mut menu = menu.width(280.);
                    for (key, label, detail) in KINDS {
                        let (this, on) = (this.clone(), key == kind_now);
                        menu = menu.item(Item::new(label).detail(detail).checked(on).on_click(move |_, _, cx| {
                            let _ = this.update(cx, |this, cx| this.set_kind(key, cx));
                        }));
                    }
                    menu
                })
                .into_any_element(),
            c,
        );

        let choices = wires(&open.kind);
        let this = cx.entity().downgrade();
        let wire_now = open.wire.clone();
        let wire_label = choices.iter().find(|w| w.0 == wire_now).map_or("Pick a wire", |w| w.1);
        let wire_select = (!choices.is_empty()).then(|| {
            Self::cell(
                "Wire",
                220.,
                kit::select(SharedString::from(format!("model-wire-{at}")), wire_label, !wire_now.is_empty(), c)
                    .w_full()
                    .menu(move |menu, _, _| {
                        choices.iter().fold(menu.width(300.), |menu, (key, label)| {
                            let (this, on, key) = (this.clone(), *key == wire_now, *key);
                            menu.item(Item::new(*label).checked(on).on_click(move |_, _, cx| {
                                let _ = this.update(cx, |this, cx| this.set_wire(key, cx));
                            }))
                        })
                    })
                    .into_any_element(),
                c,
            )
        });

        let this = cx.entity().downgrade();
        let when_index = if open.peak_when == "off-peak" { 1 } else { 0 };
        let when = ui::segmented(SharedString::from(format!("model-peak-when-{at}")), ["Peak", "Off-peak"], when_index, move |n, _, cx| {
            let when = if n == 0 { "peak" } else { "off-peak" };
            let _ = this.update(cx, |this, cx| this.set_peak_when(when, cx));
        });
        let has_peak = !open.peak_windows.read(cx).value().trim().is_empty();
        let matching_open = self.dev_search.as_ref().filter(|s| s.for_row == Some(at));
        let seed_id = open.id.read(cx).value().trim().to_string();

        col()
            .w_full()
            .px(px(if ui::narrow() { 12. } else { 16. }))
            .pt(px(6.))
            .pb(px(14.))
            .gap(px(10.))
            // models.dev smart match bar
            .child(
                row()
                    .w_full()
                    .flex_wrap()
                    .p(px(10.))
                    .gap(px(8.))
                    .rounded(px(10.))
                    .border_1()
                    .border_color(if dev_ref.is_empty() { c.rim } else { c.success.opacity(0.35) })
                    .bg(if dev_ref.is_empty() { c.background } else { c.success.opacity(0.05) })
                    .child(icon(if dev_ref.is_empty() { i!("sparkles") } else { i!("circle-check") }, 14., if dev_ref.is_empty() { c.muted_fg } else { c.success }))
                    .child(div().flex_1().min_w(px(160.)).text_size(px(12.5)).text_color(if dev_ref.is_empty() { c.muted_fg } else { c.foreground }).child(if dev_ref.is_empty() { "Not matched to models.dev. Search to auto-fill limits, pricing, efforts, and logo.".to_string() } else { format!("Matched to {dev_ref}") }))
                    .when(!dev_ref.is_empty(), |d| {
                        d.child(button("clear-dev-ref", "Unlink").look(Look::Ghost).dim(Dim::Sm).on_click(cx.listener(|this, _, _, cx| this.clear_dev_ref(cx))))
                    })
                    .child(
                        button("match-dev", if matching_open.is_some() { "Close" } else if dev_ref.is_empty() { "Match on models.dev" } else { "Change match" })
                            .look(if dev_ref.is_empty() { Look::Primary } else { Look::Outline })
                            .dim(Dim::Sm)
                            .glyph(i!("search"))
                            .on_click(cx.listener(move |this, _, window, cx| this.open_dev_search(Some(at), seed_id.clone(), window, cx))),
                    ),
            )
            .when_some(matching_open, |d, search| d.child(self.dev_search_panel(search, c, cx)))
            // Identity & Logo
            .child(Self::section_card(
                "IDENTITY & LOGO",
                c,
                col()
                    .w_full()
                    .gap(px(10.))
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .w_full()
                            .gap(px(10.))
                            .child(text("Model id", 220., Input::new(&open.id).font_family(MONO).text_size(px(12.5))))
                            .child(text("Display name", 180., Input::new(&open.label)))
                            .child(text("Group", 140., Input::new(&open.group)))
                            .child(kind_select)
                            .children(wire_select),
                    )
                    .child(Self::cell("Icon / Logo", 300., open.icon.clone().into_any_element(), c)),
            ))
            // Capabilities & Limits
            .child(Self::section_card(
                "CAPABILITIES & LIMITS",
                c,
                div()
                    .flex()
                    .flex_wrap()
                    .w_full()
                    .gap(px(10.))
                    .child(text("Context window", 150., Input::new(&open.room).font_family(MONO).text_size(px(12.5))))
                    .child(text("Max output tokens", 150., Input::new(&open.out).font_family(MONO).text_size(px(12.5))))
                    .child(text("Reasoning efforts", 200., Input::new(&open.efforts).font_family(MONO).text_size(px(12.5))))
                    .when(open.kind != "decision", |d| d.child(text("Input modalities", 180., Input::new(&open.modalities).font_family(MONO).text_size(px(12.5)))))
                    .when(open.kind == "decision", |d| {
                        let able = carries_images(&open.wire);
                        let on = able && list_of(&open.modalities.read(cx).value()).iter().any(|m| m == "image");
                        let says = match (able, open.wire.is_empty()) {
                            (true, _) => "It is shown the images of a first message while Show attached images is on in Settings, AI.",
                            (_, true) => "Pick a wire first.",
                            _ => "This wire sends text only.",
                        };
                        d.child(
                            row()
                                .w_full()
                                .gap(px(8.))
                                .child(ui::Switch::new(SharedString::from(format!("model-images-{at}"))).checked(on).disabled(!able).on_click(cx.listener(|this, on: &bool, window, cx| this.set_reads_images(*on, window, cx))))
                                .child(
                                    col()
                                        .flex_1()
                                        .min_w_0()
                                        .child(div().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child("Reads images"))
                                        .child(div().text_size(px(12.)).text_color(c.muted_fg).child(says)),
                                ),
                        )
                    }),
            ))
            // Pricing
            .child(Self::section_card(
                "PRICING",
                c,
                div()
                    .flex()
                    .flex_wrap()
                    .w_full()
                    .gap(px(10.))
                    .child(text("Price in (USD / Mtok)", 150., Input::new(&open.price_in).font_family(MONO).text_size(px(12.5))))
                    .child(text("Price out (USD / Mtok)", 150., Input::new(&open.price_out).font_family(MONO).text_size(px(12.5))))
                    .child(text("Peak / off-peak windows", 260., Input::new(&open.peak_windows).font_family(MONO).text_size(px(12.5))))
                    .when(has_peak, |d| d.child(Self::cell("The windows are", 180., when.into_any_element(), c)).child(text("Multiplier", 100., Input::new(&open.peak_mult).font_family(MONO).text_size(px(12.5)))))
                    .when(!has_peak, |d| {
                        d.child(div().w_full().text_size(px(12.)).text_color(c.muted_fg).child("Optional peak hours: e.g. 01:00-04:00 UTC or Mon-Fri 01:00-04:00 UTC. Empty means flat pricing."))
                    }),
            ))
            // Routing (chat models only)
            .when(open.kind == "chat", |d| {
                d.child(Self::section_card(
                    "ROUTING",
                    c,
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .w_full()
                        .gap(px(12.))
                        .child(
                            row()
                                .gap(px(8.))
                                .child(ui::Switch::new(SharedString::from(format!("model-routable-{at}"))).checked(open.routable).on_click(cx.listener(move |this, on: &bool, _, cx| this.set_routable(*on, cx))))
                                .child(div().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child("Route first messages here")),
                        )
                        .when(open.routable, |d| d.child(div().flex_grow(1.).flex_shrink_1().flex_basis(px(260.)).min_w_0().child(Input::new(&open.criteria)))),
                ))
            })
            .when_some(open.wrong.clone(), |d, why| d.child(row().id("model-wrong").role(Role::Alert).gap(px(6.)).child(icon(i!("circle-alert"), 14., c.destructive)).child(div().text_size(px(12.5)).text_color(c.destructive).child(why))))
            .child(
                row()
                    .w_full()
                    .justify_between()
                    .gap(px(8.))
                    .child(button("remove-model", "Remove").look(Look::Danger).dim(Dim::Sm).glyph(i!("trash")).on_click(cx.listener(move |this, _, _, cx| this.remove(at, cx))))
                    .child(button("done-model", "Done").look(Look::Outline).dim(Dim::Sm).glyph(i!("check")).disabled(open.wrong.is_some()).on_click(cx.listener(move |this, _, window, cx| this.turn(at, window, cx)))),
            )
            .into_any_element()
    }

    fn line(&self, at: usize, first: bool, c: &Colors, cx: &Context<Self>) -> Row {
        let model = &self.models[at];
        let (id, label, icon_url) = (word(model, "id"), word(model, "label"), word(model, "iconUrl"));
        let open = self.open.as_ref().filter(|o| o.at == at);
        let on = open.is_some();
        let name = if label.is_empty() { "New model".to_string() } else { label };
        let kind = (!chats(model)).then(|| crate::tools::words(&word(model, "kind")));
        let group = Some(word(model, "group")).filter(|g| !g.is_empty());
        let matched = !word(model, "devRef").is_empty();
        let room = model["contextWindow"].as_i64().map(ui::tokens);
        let price = price_label(model);
        let efforts = model["reasoningEfforts"].as_array().map(Vec::len).filter(|n| *n > 0);
        let routable = model["routable"] == true && chats(model);

        let mark = if icon_url.is_empty() {
            row().flex_shrink_0().justify_center().size(px(26.)).rounded(px(7.)).border_1().border_color(c.rim).bg(c.well).child(icon(i!("bot"), 14., c.muted_fg)).into_any_element()
        } else {
            ui::project_tile(&name, &icon_url, 26., 7., cx)
        };

        let el = row()
            .id(("model", at))
            .role(Role::Button)
            .aria_label(name.clone())
            .aria_expanded(on)
            .w_full()
            .min_h(px(if ui::narrow() { 52. } else { 46. }))
            .px(px(if ui::narrow() { 12. } else { 16. }))
            .py(px(8.))
            .gap(px(10.))
            .cursor_pointer()
            .hover(|s| s.bg(c.hover))
            .child(mark)
            .child(
                col()
                    .flex_1()
                    .min_w_0()
                    .gap(px(1.))
                    .child(
                        row()
                            .gap(px(6.))
                            .child(div().truncate().text_size(px(13.5)).line_height(px(19.)).font_weight(FontWeight::MEDIUM).child(name.clone()))
                            .when_some(kind, |d, kind| d.child(ui::badge(kind, c.muted, c.muted_fg)))
                            .when_some(group, |d, g| d.child(ui::badge(g, c.primary.opacity(0.1), c.primary)))
                            .when(routable, |d| d.child(ui::badge("Routable", c.tint.opacity(0.12), c.tint)))
                            .when(reads_images(model), |d| d.child(ui::badge("Reads images", c.tint.opacity(0.12), c.tint))),
                    )
                    .child(
                        row()
                            .gap(px(6.))
                            .when(name != id && !id.is_empty(), |d| d.child(div().truncate().font_family(MONO).text_size(px(11.5)).line_height(px(16.)).text_color(c.muted_fg).child(id)))
                            .when(matched, |d| d.child(ui::state("models.dev", c.success))),
                    ),
            )
            .when(!ui::narrow(), |d| {
                d.when_some(efforts, |d, n| d.child(ui::chip(ui::plural(n, "effort"), c)))
                    .when_some(price, |d, price| d.child(ui::chip(price, c)))
            })
            .when_some(room, |d, room| d.child(ui::chip(room, c)))
            .child(icon(if on { i!("chevron-up") } else { i!("chevron-down") }, 14., c.muted_fg))
            .on_click(cx.listener(move |this, _, window, cx| this.turn(at, window, cx)));
        let fields = open.map(|open| self.fields(open, c, cx));
        let (this, rule, well) = (cx.entity().downgrade(), c.rim, c.well);
        rows::row(at.to_string(), el)
            .folds(on, move |window, cx| {
                let _ = this.update(cx, |this, cx| this.turn(at, window, cx));
            })
            .within(move |el| col().w_full().when(!first, |d| d.border_t_1().border_color(rule)).when(on, |d| d.bg(well)).child(el).children(fields).into_any_element())
    }
}

impl Render for ModelList {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let (this, cx) = (&*self, &*cx);
        let side = px(if ui::narrow() { 12. } else { 16. });
        let needle = this.find.read(cx).value().trim().to_lowercase();
        let open = this.open.as_ref().map(|o| o.at);
        let found: Vec<usize> = this
            .models
            .iter()
            .enumerate()
            .filter(|(at, m)| needle.is_empty() || open == Some(*at) || format!("{} {} {} {}", word(m, "id"), word(m, "label"), word(m, "group"), word(m, "devRef")).to_lowercase().contains(&needle))
            .map(|(at, _)| at)
            .collect();
        let most = if this.all || !needle.is_empty() { found.len() } else { FEW };
        let shown = found.iter().enumerate().filter(|(n, at)| *n < most || open == Some(**at)).map(|(_, at)| *at);
        let lines: Vec<Row> = shown.enumerate().map(|(n, at)| this.line(at, n == 0, &c, cx)).collect();
        let none = lines.is_empty();
        let says = if this.models.is_empty() { "No models yet. Fetch them from the provider, search models.dev, or add one manually." } else { "No model matches that filter." };
        let global_search = this.dev_search.as_ref().filter(|s| s.for_row.is_none());
        let more = (needle.is_empty() && found.len() > FEW).then(|| {
            let label = if this.all { "Show fewer".to_string() } else { format!("Show all {}", found.len()) };
            button("all-models", label).look(Look::Ghost).dim(Dim::Md).on_click(cx.listener(|this, _, _, cx| {
                this.all = !this.all;
                cx.notify();
            }))
        });
        col()
            .w_full()
            // Top bar: filter, fetch from the provider, search models.dev
            .child(
                row()
                    .w_full()
                    .flex_wrap()
                    .px(side)
                    .py(px(10.))
                    .gap(px(8.))
                    .border_b_1()
                    .border_color(c.rim)
                    .when(this.models.len() > 5 || !needle.is_empty(), |d| d.child(div().flex_1().min_w(px(160.)).child(Input::new(&this.find).cleanable(true))))
                    .when(this.models.len() <= 5 && needle.is_empty(), |d| d.child(div().flex_1().text_size(px(12.5)).text_color(c.muted_fg).child(ui::plural(this.models.len(), "model"))))
                    .child(button("fetch-models", "Fetch models").look(Look::Outline).dim(Dim::Sm).glyph(i!("refresh-cw")).busy(this.fetching).on_click(cx.listener(|this, _, _, cx| this.fetch(cx))))
                    .child(
                        button("search-models-dev", if global_search.is_some() { "Close search" } else { "Search models.dev" })
                            .look(if global_search.is_some() { Look::Secondary } else { Look::Outline })
                            .dim(Dim::Sm)
                            .glyph(if global_search.is_some() { i!("x") } else { i!("sparkles") })
                            .on_click(cx.listener(|this, _, window, cx| this.open_dev_search(None, String::new(), window, cx))),
                    ),
            )
            .when_some(this.fetched.clone(), |d, (ok, says)| {
                d.child(div().id("fetched").role(if ok { Role::Status } else { Role::Alert }).w_full().px(side).py(px(8.)).border_b_1().border_color(c.rim).text_size(px(12.5)).line_height(px(18.)).text_color(if ok { c.success } else { c.destructive }).child(says))
            })
            .when_some(global_search, |d, search| d.child(div().px(side).py(px(10.)).border_b_1().border_color(c.rim).child(self.dev_search_panel(search, &c, cx))))
            .when(none, |d| d.child(div().px(side).py(px(16.)).text_size(px(13.)).line_height(px(19.)).text_color(c.muted_fg).child(says)))
            .when(!none, |d| d.child(rows::list("models", lines, |lines| col().w_full().children(lines))))
            .child(
                row()
                    .w_full()
                    .flex_wrap()
                    .px(px(8.))
                    .py(px(6.))
                    .gap(px(6.))
                    .when(!none, |d| d.border_t_1().border_color(c.rim))
                    .child(button("add-model", "Add manually").look(Look::Ghost).dim(Dim::Md).glyph(i!("plus")).on_click(cx.listener(|this, _, window, cx| this.add(window, cx))))
                    .child(div().flex_1())
                    .children(more),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_context_window_is_written_the_way_people_write_one() {
        assert_eq!(window_of(""), Ok(None));
        for text in ["200000", "200_000", "200,000", " 200k ", "200K"] {
            assert_eq!(window_of(text), Ok(Some(200_000)), "{text}");
        }
        assert_eq!(window_of("1m"), Ok(Some(1_000_000)));
        for text in ["lots", "0", "-5", "k", "99999999999999999999"] {
            assert!(window_of(text).is_err(), "{text}");
        }
    }

    #[test]
    fn only_a_chat_model_can_run_a_thread() {
        for model in [json!({"id": "a"}), json!({"id": "a", "kind": "chat"}), json!({"id": "a", "kind": null})] {
            assert!(chats(&model), "{model}");
        }
        for kind in ["transcription", "decision", "completion", "realtime"] {
            assert!(!chats(&json!({"id": "a", "kind": kind})), "{kind}");
        }
    }

    #[test]
    fn what_a_provider_names_is_added_and_takes_nothing_back() {
        let mut models = vec![json!({"id": "a", "label": "Mine", "routable": true}), json!({"id": "gone", "label": "gone"})];
        let found = json!([{"id": "a", "label": "A", "contextWindow": 1000}, {"id": "b"}, {"label": "no id"}]);
        assert_eq!(joined(&mut models, &found), 1);
        assert_eq!(
            models,
            [json!({"id": "a", "label": "Mine", "routable": true, "contextWindow": 1000}), json!({"id": "gone", "label": "gone"}), json!({"id": "b", "label": "b"})]
        );
        assert_eq!(joined(&mut models, &found), 0);
    }

    #[test]
    fn a_price_may_be_nothing_but_a_multiplier_may_not() {
        assert_eq!(decimal_of("0", "Price in"), Ok(Some(0.)));
        assert!(multiplier_of("0").is_err());
        assert_eq!(multiplier_of("2"), Ok(Some(2.)));
        assert_eq!(multiplier_of(""), Ok(None));
    }

    #[test]
    fn a_decision_model_reads_images_where_its_wire_carries_them() {
        assert_eq!(with_images(vec![], true), ["text", "image"]);
        assert_eq!(with_images(list_of("text, image, audio"), true), ["text", "audio", "image"]);
        assert_eq!(with_images(list_of("text, image, audio"), false), ["text", "audio"]);
        let model = |kind: &str, wire: &str| json!({"id": "a", "kind": kind, "wire": wire, "modalities": ["text", "image"]});
        assert!(reads_images(&model("decision", "gemini")) && reads_images(&model("decision", "systemone-gateway")));
        assert!(!reads_images(&model("decision", "systemone")) && !reads_images(&model("chat", "")));
        assert!(!reads_images(&json!({"id": "a", "kind": "decision", "wire": "gemini"})));
    }

    #[test]
    fn efforts_and_modalities_are_lists_of_words() {
        assert_eq!(list_of(" low, MEDIUM high "), ["low", "medium", "high"]);
        assert_eq!(list_of("text, image"), ["text", "image"]);
        assert!(list_of("  ").is_empty());
    }

    #[test]
    fn applying_a_models_dev_candidate_keeps_the_gateway_id() {
        let mut model = json!({"id": "gw/claude-sonnet-4", "label": "gw/claude-sonnet-4", "reasoningEfforts": []});
        let hit = json!({
            "providerId": "anthropic",
            "id": "claude-sonnet-4",
            "label": "Claude Sonnet 4",
            "devRef": "anthropic/claude-sonnet-4",
            "contextWindow": 200000,
            "maxOutputTokens": 64000,
            "pricing": {"input": 3, "output": 15},
            "reasoningEfforts": ["low", "high"],
            "modalities": ["text", "image"],
            "iconUrl": "https://models.dev/logos/anthropic.svg"
        });
        apply_candidate(&mut model, &hit);
        assert_eq!(model["id"], "gw/claude-sonnet-4");
        assert_eq!(model["label"], "Claude Sonnet 4");
        assert_eq!(model["devRef"], "anthropic/claude-sonnet-4");
        assert_eq!(model["contextWindow"], 200000);
        assert_eq!(model["iconUrl"], "https://models.dev/logos/anthropic.svg");
    }

    #[test]
    fn price_label_formats_whole_and_fractional_rates() {
        assert_eq!(price_label(&json!({"pricing": {"input": 3, "output": 15}})), Some("$3/$15".into()));
        assert_eq!(price_label(&json!({"pricing": {"input": 0.15, "output": 0.6}})), Some("$0.15/$0.6".into()));
        assert_eq!(price_label(&json!({"id": "no-price"})), None);
    }
}
