//! The settings sections that are lists of server rows. Each is a description of its row, and one
//! page draws the list and the form for all of them.

use crate::theme::px;
use crate::{
    folder::FolderInput,
    i,
    pages::{failed, fetch},
    store::store,
    theme::{Colors, MONO, colors},
    ui::{self, Dim, Glyph, Look, button, col, key, row},
};
use crate::ui::{Input, Switch};
use gpui_kit::{
    component::input::{InputState, Textarea, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeSet, HashMap},
    rc::Rc,
};

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    Line,
    /// Never shown back by the server: blank keeps what is stored.
    Secret,
    Long,
    /// One entry per line.
    Lines,
    /// `NAME=value` per line, kept as an object.
    Env,
    /// `Name: value` per line, kept as a list of { name, value }.
    Headers,
    /// `id | label | context window` per line. What else a model's row holds is kept.
    Models,
    Tags,
    Number,
    Toggle,
    Choice(&'static [(&'static str, &'static str)]),
    /// Which agents a profile can spawn.
    Agents,
    Project,
    /// An agent row's own declared switches.
    Behavior,
    /// A directory on the server, completed as it is typed.
    Folder,
}

pub struct Field {
    pub key: &'static str,
    pub label: &'static str,
    pub hint: &'static str,
    pub kind: Kind,
    pub required: bool,
    /// Drawn only while another field holds this value.
    pub when: Option<(&'static str, &'static str)>,
}

const fn field(key: &'static str, label: &'static str, hint: &'static str, kind: Kind) -> Field {
    Field { key, label, hint, kind, required: false, when: None }
}
const fn must(key: &'static str, label: &'static str, hint: &'static str, kind: Kind) -> Field {
    Field { key, label, hint, kind, required: true, when: None }
}
const fn only(mut field: Field, key: &'static str, value: &'static str) -> Field {
    field.when = Some((key, value));
    field
}

pub struct Section {
    pub id: &'static str,
    pub title: &'static str,
    pub lead: &'static str,
    pub glyph: Glyph,
    path: &'static str,
    /// What one row is called.
    one: &'static str,
    name: &'static str,
    fields: &'static [Field],
    creates: bool,
    deletes: bool,
    /// Slices to refresh after a write, beside the route itself.
    stale: &'static [&'static str],
}

const TRANSPORT: Kind = Kind::Choice(&[("http", "Remote (HTTP)"), ("stdio", "Local command")]);
const SOURCE: Kind = Kind::Choice(&[("managed", "Written here"), ("external", "A folder on the server")]);
const AUTH: Kind = Kind::Choice(&[("none", "None"), ("oauth", "OAuth")]);
const SEARCH: Kind = Kind::Choice(&[("brave", "Brave"), ("tavily", "Tavily"), ("firecrawl", "Firecrawl"), ("searxng", "SearXNG"), ("custom", "Custom gateway")]);

pub const SECTIONS: &[Section] = &[
    Section {
        id: "projects", title: "Projects", lead: "Folders on the server that agents work in", glyph: i!("folder"), path: "/api/projects", one: "project", name: "name",
        fields: &[
            must("name", "Name", "What it is called here", Kind::Line),
            must("cwd", "Folder", "An absolute path on the server. It is made if it is not there.", Kind::Folder),
            field("description", "Description", "", Kind::Line),
            field("logoUrl", "Logo", "An image address, or empty for the project's initial", Kind::Line),
        ],
        creates: true, deletes: true, stale: &["/api/projects", "catalog"],
    },
    Section {
        id: "profiles", title: "Profiles", lead: "Where models come from: a provider, its key, and the agents that may use it", glyph: i!("key-round"), path: "/api/profiles", one: "profile", name: "name",
        fields: &[
            must("name", "Name", "", Kind::Line),
            must("agents", "Agents", "Which runtimes can start a thread on this provider", Kind::Agents),
            field("baseUrl", "Base URL", "The provider's API address", Kind::Line),
            field("apiKey", "API key", "Kept on the server and never shown again. Blank keeps the stored one.", Kind::Secret),
            field("models", "Models", "One per line: id | label | context window", Kind::Models),
            field("defaultModel", "Default model", "A model id from the list", Kind::Line),
            field("smallModel", "Small model", "For an agent's cheap side jobs", Kind::Line),
            field("headers", "Extra headers", "Name: value, one per line", Kind::Headers),
        ],
        creates: true, deletes: true, stale: &["/api/profiles", "catalog"],
    },
    Section {
        id: "agents", title: "Agents", lead: "The runtimes this server can start, and how it starts them", glyph: i!("bot"), path: "/api/agents", one: "agent", name: "name",
        fields: &[
            must("name", "Name", "", Kind::Line),
            must("command", "Command", "The installed binary", Kind::Line),
            field("args", "Arguments", "One per line", Kind::Lines),
            field("env", "Environment", "NAME=value, one per line. {model}, {apiKey} and the rest are filled in from the profile.", Kind::Env),
            field("behaviorValues", "Behaviour", "", Kind::Behavior),
        ],
        creates: false, deletes: true, stale: &["/api/agents", "catalog"],
    },
    Section {
        id: "mcp", title: "MCP servers", lead: "Tools a thread can be given", glyph: i!("plug"), path: "/api/mcp-servers", one: "server", name: "name",
        fields: &[
            must("name", "Name", "", Kind::Line),
            must("type", "Kind", "", TRANSPORT),
            only(must("url", "Address", "https://...", Kind::Line), "type", "http"),
            only(field("headers", "Headers", "Name: value, one per line", Kind::Headers), "type", "http"),
            only(field("auth", "Sign-in", "", AUTH), "type", "http"),
            only(must("command", "Command", "", Kind::Line), "type", "stdio"),
            only(field("args", "Arguments", "One per line", Kind::Lines), "type", "stdio"),
            only(field("env", "Environment", "Name: value, one per line", Kind::Headers), "type", "stdio"),
        ],
        creates: true, deletes: true, stale: &["/api/mcp-servers"],
    },
    Section {
        id: "skills", title: "Skills", lead: "Instructions an agent loads when a task calls for them", glyph: i!("graduation-cap"), path: "/api/skills", one: "skill", name: "name",
        fields: &[
            must("source", "Where it lives", "", SOURCE),
            must("name", "Name", "", Kind::Line),
            field("description", "Description", "What the agent reads to decide whether to load it", Kind::Line),
            only(must("path", "Folder", "The directory on the server that holds SKILL.md", Kind::Line), "source", "external"),
            only(must("content", "Instructions", "The body of SKILL.md", Kind::Long), "source", "managed"),
        ],
        creates: true, deletes: true, stale: &["/api/skills"],
    },
    Section {
        id: "commands", title: "Commands", lead: "Prompts you run by typing / in the composer", glyph: i!("slash"), path: "/api/commands", one: "command", name: "name",
        fields: &[
            must("name", "Name", "Letters, digits, . _ and -", Kind::Line),
            must("description", "Description", "", Kind::Line),
            field("argumentHint", "Argument hint", "Shown after the name while it is typed", Kind::Line),
            must("content", "Prompt", "$ARGUMENTS is replaced by what is typed after the name", Kind::Long),
        ],
        creates: true, deletes: true, stale: &["/api/commands"],
    },
    Section {
        id: "personas", title: "Personas", lead: "A way of working a whole thread runs under", glyph: i!("drama"), path: "/api/personas", one: "persona", name: "name",
        fields: &[
            must("name", "Name", "", Kind::Line),
            field("description", "Description", "When to use it", Kind::Line),
            must("prompt", "Instructions", "Added to the agent's own prompt", Kind::Long),
        ],
        creates: true, deletes: true, stale: &["/api/personas"],
    },
    Section {
        id: "rules", title: "Rules", lead: "What every thread is told, everywhere or in one project", glyph: i!("scale"), path: "/api/rules", one: "rule", name: "title",
        fields: &[
            must("title", "Title", "", Kind::Line),
            field("projectId", "Applies to", "", Kind::Project),
            must("content", "Rule", "", Kind::Long),
        ],
        creates: true, deletes: true, stale: &["/api/rules"],
    },
    Section {
        id: "knowledge", title: "Knowledge", lead: "What a project's agents can look up", glyph: i!("book-open"), path: "/api/knowledge", one: "entry", name: "title",
        fields: &[
            must("title", "Title", "", Kind::Line),
            must("projectId", "Project", "", Kind::Project),
            must("content", "Content", "", Kind::Long),
            field("tags", "Tags", "Separated by commas", Kind::Tags),
        ],
        creates: true, deletes: true, stale: &["/api/knowledge"],
    },
    Section {
        id: "tags", title: "Thread tags", lead: "Marks a thread can carry", glyph: i!("tag"), path: "/api/thread-tags", one: "tag", name: "title",
        fields: &[must("title", "Title", "", Kind::Line), field("description", "Description", "", Kind::Line)],
        creates: true, deletes: true, stale: &["/api/thread-tags"],
    },
    Section {
        id: "roles", title: "Model roles", lead: "Names a subagent's model is picked by", glyph: i!("layers"), path: "/api/model-roles", one: "role", name: "label",
        fields: &[must("label", "Name", "", Kind::Line), field("description", "Description", "What the model is told it is for", Kind::Long)],
        creates: true, deletes: true, stale: &["/api/model-roles"],
    },
    Section {
        id: "search", title: "Web search", lead: "The backends the web-search tool may use", glyph: i!("globe"), path: "/api/search-providers", one: "backend", name: "name",
        fields: &[
            must("name", "Name", "", Kind::Line),
            must("kind", "Service", "", SEARCH),
            field("apiKey", "API key", "Blank keeps the stored one", Kind::Secret),
            field("baseUrl", "Base URL", "Empty uses the service's own", Kind::Line),
            field("maxResults", "Results per search", "0 leaves it to the service", Kind::Number),
            field("isDefault", "Use this one", "", Kind::Toggle),
        ],
        creates: true, deletes: true, stale: &["/api/search-providers"],
    },
    Section {
        id: "spaces", title: "Spaces", lead: "Groups of projects", glyph: i!("layout-grid"), path: "/api/spaces", one: "space", name: "name",
        fields: &[must("name", "Name", "", Kind::Line)],
        creates: true, deletes: true, stale: &["/api/spaces", "catalog"],
    },
];

pub fn section(id: &str) -> Option<&'static Section> {
    SECTIONS.iter().find(|s| s.id == id)
}

// ---- a field's value as text, and back ----

fn pair_lines(value: &Value, sep: &str) -> String {
    let show = |v: &Value| v.as_str().map_or_else(|| v.to_string(), str::to_string);
    match value {
        Value::Object(map) => map.iter().map(|(k, v)| format!("{k}{sep}{}", show(v))).collect::<Vec<_>>().join("\n"),
        Value::Array(list) => list.iter().map(|p| format!("{}{sep}{}", show(&p["name"]), show(&p["value"]))).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

pub fn to_text(kind: Kind, value: &Value) -> String {
    match kind {
        Kind::Secret => String::new(),
        Kind::Lines => value.as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join("\n"),
        Kind::Tags => value.as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
        Kind::Env => pair_lines(value, "="),
        Kind::Headers => pair_lines(value, ": "),
        Kind::Models => value
            .as_array()
            .into_iter()
            .flatten()
            .map(|m| {
                let mut line = m["id"].as_str().unwrap_or_default().to_string();
                let label = m["label"].as_str().unwrap_or_default();
                let window = m["contextWindow"].as_i64();
                if window.is_some() || (label != line && !label.is_empty()) {
                    line += &format!(" | {label}");
                }
                window.map_or(line.clone(), |n| format!("{line} | {n}"))
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => value.as_str().map_or_else(|| if value.is_null() { String::new() } else { value.to_string() }, str::to_string),
    }
}

/// What a field's text means. `old` is the stored value, for a kind whose text says only part of it.
pub fn from_text(kind: Kind, text: &str, old: &Value) -> Result<Value, String> {
    let lines = || text.lines().map(str::trim).filter(|l| !l.is_empty());
    let pairs = |sep: char| {
        lines()
            .map(|line| line.split_once(sep).map(|(k, v)| (k.trim().to_string(), v.trim().to_string())).ok_or_else(|| format!("\"{line}\" has no {sep}")))
            .collect::<Result<Vec<_>, _>>()
    };
    Ok(match kind {
        Kind::Lines => lines().collect(),
        Kind::Tags => text.split(',').map(str::trim).filter(|t| !t.is_empty()).collect(),
        Kind::Env => Value::Object(pairs('=')?.into_iter().map(|(k, v)| (k, Value::from(v))).collect()),
        Kind::Headers => pairs(':')?.into_iter().map(|(name, value)| json!({"name": name, "value": value})).collect(),
        Kind::Number => text.trim().parse::<i64>().map(Value::from).or_else(|_| if text.trim().is_empty() { Ok(json!(0)) } else { Err(format!("\"{}\" is not a number", text.trim())) })?,
        Kind::Models => lines()
            .map(|line| {
                let mut parts = line.split('|').map(str::trim);
                let id = parts.next().unwrap_or_default().to_string();
                let label = parts.next().filter(|l| !l.is_empty()).unwrap_or(&id).to_string();
                let window = match parts.next().filter(|w| !w.is_empty()) {
                    Some(w) => Some(w.replace([',', '_'], "").parse::<i64>().map_err(|_| format!("{id}: \"{w}\" is not a context window"))?),
                    None => None,
                };
                let stored = old.as_array().into_iter().flatten().find(|m| m["id"] == *id).cloned();
                let mut model = stored.unwrap_or_else(|| json!({}));
                model["id"] = json!(id);
                model["label"] = json!(label);
                match window {
                    Some(n) => model["contextWindow"] = json!(n),
                    None => {
                        model.as_object_mut().map(|m| m.shift_remove("contextWindow"));
                    }
                }
                Ok(model)
            })
            .collect::<Result<Vec<_>, String>>()?
            .into(),
        // A picked folder ends in a slash, so that what is in it is offered next. It is not part of the name.
        Kind::Folder if text.trim().ends_with('/') => json!(Some(text.trim().trim_end_matches('/')).filter(|t| !t.is_empty()).unwrap_or("/")),
        _ => json!(text.trim()),
    })
}

// ---- the page ----

enum Control {
    Line(Entity<InputState>),
    Area(Entity<TextareaState>),
    Folder(Entity<FolderInput>),
}

struct Form {
    /// Nothing for a row that does not exist yet.
    id: Option<String>,
    stored: Value,
    controls: HashMap<&'static str, Control>,
    picked: Map<String, Value>,
    error: Option<String>,
    saving: bool,
}

/// Where a new row can be taken from instead of typed.
#[derive(Clone, Copy, PartialEq)]
enum Source {
    Registry,
    Presets,
    Templates,
    /// What the agents on the server's own machine are already set up with.
    Found,
}

pub struct Records {
    section: &'static Section,
    form: Option<Form>,
    browsing: Option<(Source, Entity<InputState>)>,
    /// A row whose check, install or fetch is under way, and what the last one said.
    busy: BTreeSet<String>,
    said: HashMap<String, (bool, String)>,
    /// The MCP server whose tools are on show.
    catalog: Option<(String, Entity<crate::mcp::Catalog>)>,
    /// What the list is narrowed to.
    query: Option<Entity<InputState>>,
    /// Who is told of a new row, when the form was opened to make just the one.
    made: Option<Rc<dyn Fn(String, &mut App)>>,
}

/// The form for a new row on its own, over whatever page asked for one. `done` hears its id.
pub fn add(section: &str, window: &mut Window, cx: &mut App, done: impl Fn(String, &mut App) + 'static) {
    let Some(section) = self::section(section) else { return };
    let records = cx.new(|cx| Records { made: Some(Rc::new(done)), ..Records::new(section, cx) });
    records.update(cx, |r, cx| r.edit(json!({}), window, cx));
    let view = cx.new(|cx| {
        // Saved or left, the form is gone, and so is what it was shown in.
        cx.observe_in(&records, window, |_, records, window, cx| {
            if records.read(cx).form.is_none() {
                crate::float::close(window, cx);
            }
            cx.notify();
        })
        .detach();
        Adding { records: records.clone(), scroll: ScrollHandle::new() }
    });
    crate::float::view("add", None, 620., view.into(), window, cx);
    // Opening takes the caret for the panel; this hands it on to the first line of the form.
    let first = section.fields.first().map(|f| f.key);
    records.update(cx, |r, cx| {
        if let Some(Control::Line(input)) = r.form.as_ref().zip(first).and_then(|(form, key)| form.controls.get(key)) {
            input.update(cx, |i, cx| i.focus(window, cx));
        }
    });
}

struct Adding {
    records: Entity<Records>,
    scroll: ScrollHandle,
}

impl Render for Adding {
    fn render(&mut self, window: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .id("adding")
            .w_full()
            .max_h(crate::platform::room(window).height * 0.8)
            .overflow_y_scroll()
            .track_scroll(&self.scroll)
            .p(px(20.))
            .capture_action(|_: &gpui_kit::component::input::Escape, window, cx| {
                cx.stop_propagation();
                window.defer(cx, crate::float::close);
            })
            .child(self.records.clone())
    }
}

impl Records {
    pub fn new(section: &'static Section, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { section, form: None, browsing: None, busy: BTreeSet::new(), said: HashMap::new(), catalog: None, query: None, made: None }
    }

    /// With a box to look for a row in.
    pub fn found_by(mut self, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let query = cx.new(|cx| InputState::new(window, cx).placeholder(format!("Search {}", self.section.title.to_lowercase())));
        cx.observe(&query, |_, _, cx| cx.notify()).detach();
        self.query = Some(query);
        self
    }

    fn edit(&mut self, stored: Value, window: &mut Window, cx: &mut Context<Self>) {
        let id = stored["id"].as_str().map(str::to_string);
        let mut picked = Map::new();
        let mut controls = HashMap::new();
        for field in self.section.fields {
            let value = &stored[field.key];
            match field.kind {
                Kind::Toggle | Kind::Agents | Kind::Project => {
                    picked.insert(field.key.into(), value.clone());
                }
                Kind::Behavior => {
                    picked.insert(field.key.into(), stored["behavior"]["values"].clone());
                }
                Kind::Choice(choices) => {
                    let fallback = json!(choices.first().map(|c| c.0));
                    picked.insert(field.key.into(), if value.is_string() { value.clone() } else { fallback });
                }
                Kind::Long | Kind::Lines | Kind::Env | Kind::Headers | Kind::Models => {
                    let (text, rows) = (to_text(field.kind, value), if field.kind == Kind::Long { 10 } else { 3 });
                    let hint = field.hint;
                    controls.insert(field.key, Control::Area(cx.new(|cx| TextareaState::new(window, cx).auto_grow(rows, 24).placeholder(hint).default_value(text))));
                }
                Kind::Folder => {
                    let text = to_text(field.kind, value);
                    controls.insert(field.key, Control::Folder(cx.new(|cx| FolderInput::new(text, window, cx))));
                }
                _ => {
                    let text = to_text(field.kind, value);
                    let secret = field.kind == Kind::Secret;
                    let hint = if secret && stored["hasApiKey"] == true || stored["hasKey"] == true { "Stored. Type to replace it." } else { "" };
                    let input = cx.new(|cx| InputState::new(window, cx).placeholder(hint).masked(secret).default_value(text));
                    controls.insert(field.key, Control::Line(input));
                }
            }
        }
        self.form = Some(Form { id, stored, controls, picked, error: None, saving: false });
        cx.notify();
    }

    fn open(&mut self, row: Value, window: &mut Window, cx: &mut Context<Self>) {
        // The list leaves a skill's text out, so its form waits for the whole row.
        if self.section.id == "skills" {
            let id = row["id"].as_str().unwrap_or_default().to_string();
            let call = store(cx).update(cx, |s, cx| s.call("GET", &format!("/api/skills/{id}/content"), None, cx));
            cx.spawn_in(window, async move |this, cx| {
                let result = call.await;
                let _ = this.update_in(cx, |this, window, cx| match result {
                    Ok(full) => this.edit(full, window, cx),
                    Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't open the skill", &error, cx)),
                });
            })
            .detach();
        } else {
            self.edit(row, window, cx);
        }
    }

    fn shown(form: &Form, field: &Field) -> bool {
        field.when.is_none_or(|(key, value)| form.picked.get(key).and_then(Value::as_str) == Some(value))
    }

    fn body(&self, cx: &App) -> Result<Value, String> {
        let Some(form) = &self.form else { return Err("Nothing is open.".into()) };
        // A PUT replaces the row, so what the form does not draw goes back as it was.
        let mut body = form.stored.as_object().cloned().unwrap_or_default();
        for gone in ["id", "createdAt", "updatedAt", "authState", "behavior"] {
            body.shift_remove(gone);
        }
        for field in self.section.fields {
            if !Self::shown(form, field) {
                body.shift_remove(field.key);
                continue;
            }
            let value = match form.controls.get(field.key) {
                Some(control) => {
                    let text = match control {
                        Control::Line(input) => input.read(cx).value().to_string(),
                        Control::Area(input) => input.read(cx).value().to_string(),
                        Control::Folder(input) => input.read(cx).text(cx),
                    };
                    if field.kind == Kind::Secret && text.trim().is_empty() {
                        body.shift_remove(field.key);
                        continue;
                    }
                    if field.required && text.trim().is_empty() {
                        return Err(format!("{} is needed.", field.label));
                    }
                    from_text(field.kind, &text, &form.stored[field.key]).map_err(|e| format!("{}: {e}", field.label))?
                }
                None => form.picked.get(field.key).cloned().unwrap_or(Value::Null),
            };
            if field.required && (value.is_null() || value.as_object().is_some_and(Map::is_empty)) {
                return Err(format!("{} is needed.", field.label));
            }
            if value.is_null() && matches!(field.kind, Kind::Toggle | Kind::Behavior) {
                body.shift_remove(field.key);
                continue;
            }
            // A column that is null when it is unset stays null when its box is left empty.
            let blank = value.as_str() == Some("") && (form.stored[field.key].is_null() && field.key != "description" || field.key == "argumentHint");
            body.insert(field.key.into(), if blank && field.key != "logoUrl" && field.key != "baseUrl" { Value::Null } else { value });
        }
        body.retain(|key, value| !value.is_null() || matches!(key.as_str(), "projectId" | "argumentHint"));
        Ok(Value::Object(body))
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        let body = match self.body(cx) {
            Ok(body) => body,
            Err(error) => {
                if let Some(form) = &mut self.form {
                    form.error = Some(error);
                }
                return cx.notify();
            }
        };
        let Some(form) = &mut self.form else { return };
        form.saving = true;
        form.error = None;
        let section = self.section;
        let project = body["projectId"].as_str().unwrap_or_default().to_string();
        let (method, path) = match (&form.id, section.id) {
            // Knowledge is a project's, and an entry is replaced rather than edited.
            (_, "knowledge") => ("POST", format!("/api/projects/{project}/knowledge")),
            (Some(id), _) => ("PUT", format!("{}/{}", section.path, crate::net::encode(id))),
            (None, _) => ("POST", section.path.to_string()),
        };
        let replaced = form.id.clone().filter(|_| section.id == "knowledge").map(|id| (form.stored["projectId"].as_str().unwrap_or_default().to_string(), id));
        let call = store(cx).update(cx, |s, cx| s.call(method, &path, Some(body), cx));
        cx.spawn(async move |this, cx| {
            let mut result = call.await;
            if let (Ok(_), Some((project, id))) = (&result, replaced) {
                let drop = cx.update(|cx| store(cx).update(cx, |s, cx| s.call("DELETE", &format!("/api/projects/{project}/knowledge/{id}"), None, cx)));
                result = drop.await;
            }
            let _ = this.update(cx, |this, cx| {
                match result {
                    Ok(row) => {
                        this.form = None;
                        if let (Some(made), Some(id)) = (this.made.clone(), row["id"].as_str().map(str::to_string)) {
                            cx.defer(move |cx| made(id, cx));
                        }
                    }
                    Err(error) => {
                        if let Some(form) = &mut this.form {
                            form.saving = false;
                            form.error = Some(error.to_string());
                        }
                    }
                }
                store(cx).update(cx, |s, cx| {
                    s.invalidate(section.stale, cx);
                    if section.stale.contains(&"catalog") {
                        s.load_catalog(cx);
                    }
                });
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn remove(&self, row: &Value, window: &mut Window, cx: &mut App) {
        let section = self.section;
        let id = row["id"].as_str().unwrap_or_default().to_string();
        let path = match section.id {
            "knowledge" => format!("/api/projects/{}/knowledge/{id}", row["projectId"].as_str().unwrap_or_default()),
            _ => format!("{}/{}", section.path, crate::net::encode(&id)),
        };
        let detail = match section.id {
            "projects" => "Its folder and files stay where they are. Its threads lose their project.",
            "profiles" => "Threads on this profile cannot start again until they are moved to another.",
            _ => "Threads that use it stop getting it the next time they start.",
        };
        crate::sidebar::confirm("Delete this?", detail, "Delete", window, cx, move |_, cx| {
            store(cx).update(cx, |s, cx| s.write("DELETE", &path, None, section.stale, "Couldn't delete it", cx));
        });
    }

    /// Sign an agent in the way it offered: in a terminal of its own, or by its own page.
    fn sign_in(&mut self, id: String, method: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let encoded = crate::net::encode(&id);
        let body = json!({"methodId": method["id"]});
        self.said.remove(&id);
        if method["kind"] == "terminal" {
            let call = store(cx).update(cx, |s, cx| s.call("POST", &format!("/api/agents/{encoded}/login"), Some(body), cx));
            cx.spawn_in(window, async move |this, cx| {
                let result = call.await;
                let _ = this.update_in(cx, |this, window, cx| match result {
                    Ok(shell) => crate::terminal::show(shell["projectId"].as_str().unwrap_or("setup"), shell["id"].as_str().unwrap_or_default(), window, cx),
                    Err(error) => {
                        this.said.insert(id, (false, error.to_string()));
                        cx.notify();
                    }
                });
            })
            .detach();
            return;
        }
        let Some(server) = store(cx).read(cx).server().cloned() else { return };
        self.busy.insert(id.clone());
        cx.spawn(async move |this, cx| {
            use futures::StreamExt;
            let mut events = crate::net::stream_lines(server, format!("/api/agents/{encoded}/authenticate"), body);
            let mut ended = (false, "The sign-in ended before it finished.".to_string());
            while let Some(event) = events.next().await {
                match event {
                    Ok(event) if event["elicitation"].is_object() => {
                        let (url, says) = (event["elicitation"]["url"].as_str().unwrap_or_default().to_string(), event["elicitation"]["message"].as_str().unwrap_or("Finish signing in on the page that opened.").to_string());
                        let id = id.clone();
                        let _ = this.update(cx, |this, cx| {
                            this.said.insert(id, (true, format!("{says} {url}")));
                            cx.open_url(&url);
                            cx.notify();
                        });
                    }
                    Ok(event) => ended = if event["ok"] == true { (true, "Signed in.".into()) } else { (false, event["error"].as_str().unwrap_or("It was not signed in.").into()) },
                    Err(error) => ended = (false, error.to_string()),
                }
            }
            let _ = this.update(cx, |this, cx| {
                this.busy.remove(&id);
                this.said.insert(id, ended);
                store(cx).update(cx, |s, cx| s.invalidate(&["/api/agents/status"], cx));
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// Send the reader to the server's own sign-in page. It comes back to the harness by itself.
    fn connect(&mut self, id: String, cx: &mut Context<Self>) {
        self.said.remove(&id);
        let path = format!("/api/mcp-servers/{}/authorize", crate::net::encode(&id));
        let call = store(cx).update(cx, |s, cx| s.call("POST", &path, Some(json!({})), cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                let said = match &result {
                    Ok(answer) => {
                        cx.open_url(answer["authorizeUrl"].as_str().unwrap_or_default());
                        (true, "Finish signing in on the page that opened, then check it here.".into())
                    }
                    Err(error) => (false, error.to_string()),
                };
                this.said.insert(id, said);
                cx.notify();
            });
        })
        .detach();
    }

    /// A row's own action: it runs, then the row says how it went.
    fn run(&mut self, id: String, method: &'static str, path: String, body: Option<Value>, tell: fn(&Value) -> String, cx: &mut Context<Self>) {
        if !self.busy.insert(id.clone()) {
            return;
        }
        self.said.remove(&id);
        let stale = self.section.stale;
        let call = store(cx).update(cx, |s, cx| s.call(method, &path, body, cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                this.busy.remove(&id);
                // Something that ran and failed is an answer too.
                let said = match &result {
                    Ok(value) => (value["ok"] != false, tell(value)),
                    Err(error) => (false, error.to_string()),
                };
                this.said.insert(id, said);
                store(cx).update(cx, |s, cx| s.invalidate(stale, cx));
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn fetch_models(&mut self, cx: &mut Context<Self>) {
        let Some(form) = &self.form else { return };
        let text = |key: &str| match form.controls.get(key) {
            Some(Control::Line(input)) => input.read(cx).value().trim().to_string(),
            _ => String::new(),
        };
        let body = json!({"baseUrl": text("baseUrl"), "apiKey": text("apiKey")});
        // The route reads the form's own credentials first, so an unsaved profile can ask too.
        let id = form.id.clone().unwrap_or_else(|| "new".into());
        let call = store(cx).update(cx, |s, cx| s.call("POST", &format!("/api/profiles/{}/fetch-models", crate::net::encode(&id)), Some(body), cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                let Some(form) = &mut this.form else { return };
                match result {
                    Ok(answer) => {
                        let found = to_text(Kind::Models, &answer["models"]);
                        // Kept whole, so prices and windows the provider named survive the save.
                        form.stored["models"] = answer["models"].clone();
                        if let Some(Control::Area(input)) = form.controls.get("models") {
                            let input = input.clone();
                            cx.defer(move |cx| {
                                if let Some(window) = cx.active_window() {
                                    let _ = window.update(cx, |_, window, cx| input.update(cx, |i, cx| i.set_value(found, window, cx)));
                                }
                            });
                        }
                    }
                    Err(error) => form.error = Some(error.to_string()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn sources(&self) -> &'static [(&'static str, Source)] {
        match self.section.id {
            "mcp" => &[("Browse the registry", Source::Registry), ("Found on the server", Source::Found)],
            "agents" => &[("Add an agent", Source::Registry)],
            "profiles" => &[("Start from a provider", Source::Presets)],
            "projects" => &[("Start from a template", Source::Templates)],
            "skills" | "commands" => &[("Found on the server", Source::Found)],
            _ => &[],
        }
    }

    fn browse(&mut self, source: Source, window: &mut Window, cx: &mut Context<Self>) {
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Search"));
        cx.subscribe(&query, |_, _, event: &gpui_kit::component::input::InputEvent, cx| if matches!(event, gpui_kit::component::input::InputEvent::Change) { cx.notify() }).detach();
        query.update(cx, |q, cx| q.focus(window, cx));
        self.browsing = Some((source, query));
        cx.notify();
    }

    fn browser(&self, source: Source, query: &Entity<InputState>, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let needle = query.read(cx).value().trim().to_lowercase();
        let (path, list) = match (self.section.id, source) {
            // The registry searches itself; the rest are short enough to filter here.
            ("mcp", Source::Registry) => (format!("/api/mcp-registry?limit=40&search={}", crate::net::encode(&needle)), "entries"),
            (_, Source::Registry) => ("/api/acp-registry".into(), "entries"),
            (_, Source::Presets) => ("/api/profile-presets".into(), "presets"),
            (_, Source::Templates) => ("/api/project-templates".into(), ""),
            ("mcp", _) => ("/api/import".into(), "mcpServers"),
            ("skills", _) => ("/api/import".into(), "skills"),
            _ => ("/api/import".into(), "commands"),
        };
        let words = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let have: Vec<String> = store(cx).read(cx).agents.iter().map(|a| a.id.clone()).collect();
        let body = match fetch(&path, cx) {
            None => crate::pages::waiting(&path, c, cx),
            Some(answer) => {
                let lines: Vec<AnyElement> = if list.is_empty() { &*answer } else { &answer[list] }
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|e| needle.is_empty() || e.to_string().to_lowercase().contains(&needle))
                    .take(60)
                    .enumerate()
                    .map(|(n, entry)| {
                        let id = words(&entry["id"]);
                        let name = [&entry["name"], &entry["server"]["name"], &entry["qualifiedName"]].into_iter().map(words).find(|t| !t.is_empty()).unwrap_or_default();
                        let from = [&entry["stack"], &entry["qualifiedName"], &entry["foundIn"], &entry["license"]].into_iter().map(words).find(|t| !t.is_empty() && *t != name).unwrap_or_default();
                        let agent = self.section.id == "agents";
                        let there = agent && have.contains(&id);
                        let cannot = entry["unsupported"].as_str().map(str::to_string);
                        let (row_id, taken) = (id.clone(), entry.clone());
                        let busy = self.busy.contains(&id);
                        row()
                            .px(px(14.))
                            .py(px(9.))
                            .gap(px(12.))
                            .child(ui::initial(&name, 24.))
                            .child(
                                col().flex_1().min_w_0().child(row().gap(px(8.)).child(div().flex_shrink_0().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(name)).child(div().min_w_0().truncate().text_size(px(12.)).text_color(c.muted_fg).child(from))).child(div().text_size(px(12.5)).line_height(px(17.)).line_clamp(2).text_color(c.muted_fg).child(cannot.clone().unwrap_or(words(&entry["description"])))),
                            )
                            .child(if there {
                                ui::badge("Added", c.success.opacity(0.12), c.success).into_any_element()
                            } else {
                                button(("take", n), if agent { "Install" } else { "Use" }).look(Look::Outline).busy(busy).disabled(cannot.is_some()).on_click(cx.listener(move |this, _, window, cx| {
                                    if this.section.id == "agents" {
                                        return this.run(row_id.clone(), "POST", "/api/agents".into(), Some(json!({"registryId": row_id, "install": true})), |v| if v["install"]["ok"] == false { "Added, but its install failed. Its Install button tries again.".into() } else { "Installed.".into() }, cx);
                                    }
                                    // Never a one-click install: half of what is published needs a value only the reader has.
                                    if source == Source::Templates {
                                        this.browsing = None;
                                        // The server writes the scaffold as it makes the project.
                                        return this.edit(json!({"template": taken["id"], "description": taken["description"]}), window, cx);
                                    }
                                    let mut start = if taken["server"].is_object() { taken["server"].clone() } else { taken.clone() };
                                    if let Some(map) = start.as_object_mut() {
                                        for extra in ["id", "foundIn", "description"] {
                                            if this.section.id != "skills" && this.section.id != "commands" || extra != "description" {
                                                map.shift_remove(extra);
                                            }
                                        }
                                    }
                                    this.browsing = None;
                                    this.edit(start, window, cx);
                                })).into_any_element()
                            })
                            .into_any_element()
                    })
                    .collect();
                if lines.is_empty() { ui::empty(i!("search"), "Nothing matches", "Try another word.", c).into_any_element() } else { ui::rows(c, lines).into_any_element() }
            }
        };
        let said: Vec<AnyElement> = self.said.values().map(|(ok, text)| div().text_size(px(12.5)).text_color(if *ok { c.success } else { c.destructive }).child(text.clone()).into_any_element()).collect();
        let title = self.sources().iter().find(|(_, s)| *s == source).map_or("Browse", |(label, _)| *label);
        let back = cx.listener(|this, _: &ClickEvent, _, cx| {
            this.browsing = None;
            this.said.clear();
            cx.notify();
        });
        col()
            .gap(px(12.))
            .child(ui::Head::new(title).back("back-to-list", back).draw(c).mb(px(8.)))
            .child(div().max_w(px(420.)).child(Input::new(query).cleanable(true)))
            .children(said)
            .child(body)
            .into_any_element()
    }

    fn control(&self, form: &Form, field: &'static Field, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let name = field.key;
        let current = form.picked.get(name).cloned().unwrap_or(Value::Null);
        let pill = |n: usize, label: String, on: bool, value: Value| {
            row()
                .id((name, n))
                .h(px(28.))
                .px(px(12.))
                .rounded_full()
                .bg(if on { c.primary } else { c.lift })
                .text_size(px(13.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(if on { c.primary_fg } else { c.muted_fg })
                .cursor_pointer()
                .when(!on, |d| d.hover(|s| s.text_color(c.foreground)))
                .child(label)
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(form) = &mut this.form {
                        form.picked.insert(name.into(), value.clone());
                    }
                    cx.notify();
                }))
                .into_any_element()
        };
        let pills = |items: Vec<AnyElement>| row().flex_wrap().gap(px(6.)).children(items).into_any_element();
        match (form.controls.get(name), field.kind) {
            (Some(Control::Folder(input)), _) => input.clone().into_any_element(),
            (Some(Control::Line(input)), kind) => {
                let input = Input::new(input);
                if kind == Kind::Secret { input.mask_toggle().into_any_element() } else { input.into_any_element() }
            }
            (Some(Control::Area(input)), kind) => div().when(kind != Kind::Long, |d| d.font_family(MONO).text_size(px(12.5))).child(Textarea::new(input)).into_any_element(),
            (None, Kind::Choice(choices)) => pills(choices.iter().enumerate().map(|(n, (value, label))| pill(n, (*label).into(), current == *value, json!(value))).collect()),
            (None, Kind::Project) => {
                let shared = store(cx);
                let mut items = Vec::new();
                if !field.required {
                    items.push(pill(0, "Every project".into(), current.is_null(), Value::Null));
                }
                items.extend(shared.read(cx).projects.iter().enumerate().map(|(n, p)| pill(n + 1, p.name.clone(), current == *p.id, json!(p.id))));
                pills(items)
            }
            (None, Kind::Agents) => {
                let shared = store(cx);
                pills(
                    shared
                        .read(cx)
                        .agents
                        .iter()
                        .enumerate()
                        .map(|(n, agent)| {
                            let mut next = current.as_object().cloned().unwrap_or_default();
                            let on = next.contains_key(&agent.id);
                            if on {
                                next.shift_remove(&agent.id);
                            } else {
                                next.insert(agent.id.clone(), json!({}));
                            }
                            pill(n, agent.name.clone(), on, Value::Object(next))
                        })
                        .collect(),
                )
            }
            (None, Kind::Toggle) => Switch::new(name)
                .checked(current == true)
                .on_click(cx.listener(move |this, on: &bool, _, cx| {
                    if let Some(form) = &mut this.form {
                        form.picked.insert(name.into(), json!(on));
                    }
                    cx.notify();
                }))
                .into_any_element(),
            (None, Kind::Behavior) => {
                let switches: Vec<AnyElement> = form.stored["behavior"]["switches"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|s| {
                        let key = s["key"].as_str()?.to_string();
                        // Untouched, a switch is on the runtime's own default.
                        let on = current[&key].as_bool().or(s["fallback"].as_bool()).unwrap_or(false);
                        let title = s["label"].as_str().unwrap_or(&key).to_string();
                        let detail = s["description"].as_str().unwrap_or_default().to_string();
                        let id = SharedString::from(format!("switch-{key}"));
                        Some(
                            ui::setting(title, detail, c, Switch::new(id).checked(on).on_click(cx.listener(move |this, on: &bool, _, cx| {
                                if let Some(form) = &mut this.form {
                                    let mut values = form.picked.get("behaviorValues").and_then(Value::as_object).cloned().unwrap_or_default();
                                    values.insert(key.clone(), json!(on));
                                    form.picked.insert("behaviorValues".into(), Value::Object(values));
                                }
                                cx.notify();
                            })))
                            .into_any_element(),
                        )
                    })
                    .collect();
                if switches.is_empty() { div().text_size(px(13.)).text_color(c.muted_fg).child("This agent declares no switches.").into_any_element() } else { ui::rows(c, switches).into_any_element() }
            }
            _ => Empty.into_any_element(),
        }
    }

    fn form_view(&self, form: &Form, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let section = self.section;
        let back = |id: &'static str, label: &'static str| {
            button(id, label).look(Look::Ghost).dim(Dim::Md).on_click(cx.listener(|this, _, _, cx| {
                this.form = None;
                cx.notify();
            }))
        };
        let title = match &form.id {
            Some(_) => form.stored[section.name].as_str().unwrap_or(section.one).to_string(),
            None => format!("New {}", section.one),
        };
        // In a panel of its own it is the panel's; on the page it is a page.
        let head = match self.made {
            Some(_) => div().text_size(px(16.)).font_weight(FontWeight::MEDIUM).child(title),
            None => ui::Head::new(title)
                .back("back", cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.form = None;
                    cx.notify();
                }))
                .draw(c)
                .mb(px(0.)),
        };
        let fields = col()
            .gap(px(18.))
            .children(section.fields.iter().filter(|f| Self::shown(form, f)).map(|field| {
                col()
                    .gap(px(6.))
                    .child(
                        row()
                            .gap(px(6.))
                            .text_size(px(14.))
                            .font_weight(FontWeight::MEDIUM)
                            .child(field.label)
                            .when(!field.required && matches!(field.kind, Kind::Line | Kind::Long), |d| d.child(div().text_color(c.muted_fg).font_weight(FontWeight::NORMAL).child("optional")))
                            .when(field.kind == Kind::Models, |d| {
                                d.child(div().flex_1()).child(button("fetch-models", "Fetch from the provider").dim(Dim::Xs).glyph(i!("refresh-cw")).on_click(cx.listener(|this, _, _, cx| this.fetch_models(cx))))
                            }),
                    )
                    .child(self.control(form, field, c, cx))
                    .when(!field.hint.is_empty(), |d| d.child(div().text_size(px(13.)).text_color(c.muted_fg).child(field.hint)))
            }));
        col()
            .gap(px(20.))
            .child(head)
            .child(if self.made.is_some() { fields } else { ui::card(c).p(px(if ui::narrow() { 12. } else { 20. })).child(fields) })
            .when_some(form.error.clone(), |d, e| d.child(ui::notice(i!("circle-alert"), c.destructive, "Not saved", e, c)))
            .child(
                row()
                    .gap(px(8.))
                    .child(button("save", if form.id.is_some() { "Save" } else { "Create" }).look(Look::Primary).dim(Dim::Md).busy(form.saving).on_click(cx.listener(|this, _, _, cx| this.save(cx))))
                    .child(back("cancel", "Cancel")),
            )
            .into_any_element()
    }

    fn detail(&self, item: &Value, cx: &App) -> String {
        let text = |key: &str| item[key].as_str().unwrap_or_default().to_string();
        let count = |key: &str| item[key].as_array().map_or(0, Vec::len);
        match self.section.id {
            "projects" => text("cwd"),
            "profiles" => {
                let agents = item["agents"].as_object().map_or(0, Map::len);
                let host = if text("baseUrl").is_empty() { "The agent's own sign-in".into() } else { crate::net::host_of(&text("baseUrl")) };
                format!("{host} \u{b7} {} \u{b7} {}", ui::plural(count("models"), "model"), ui::plural(agents, "agent"))
            }
            "agents" => [text("command"), item["args"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")].join(" ").trim().to_string(),
            "mcp" => match item["type"].as_str() {
                Some("http") => text("url"),
                Some("builtin") => "Built into the harness".into(),
                _ => text("command"),
            },
            "skills" if item["source"] == "external" => text("path"),
            "rules" | "knowledge" => {
                let shared = store(cx);
                let place = item["projectId"].as_str().and_then(|id| shared.read(cx).project(id).map(|p| p.name.clone())).unwrap_or("Every project".into());
                format!("{place} \u{b7} {}", crate::tools::first_line(&text("content")))
            }
            "search" => format!("{}{}", crate::tools::words(&text("kind")), if item["isDefault"] == true { " \u{b7} in use" } else { "" }),
            _ => text("description"),
        }
    }

    fn actions(&self, item: &Value, c: &Colors, cx: &Context<Self>) -> Div {
        let id = item["id"].as_str().unwrap_or_default().to_string();
        let busy = self.busy.contains(&id);
        let encoded = crate::net::encode(&id);
        let act = |label: &'static str, method: &'static str, path: String, tell: fn(&Value) -> String| {
            let id = id.clone();
            button(SharedString::from(format!("{label}-{id}")), label).look(Look::Outline).busy(busy).on_click(cx.listener(move |this, _, _, cx| this.run(id.clone(), method, path.clone(), None, tell, cx)))
        };
        let mcp = (self.section.id == "mcp").then(|| {
            let (own, auth) = (id.clone(), item["authState"].clone());
            let sign = (auth["kind"] == "oauth").then(|| {
                let id = id.clone();
                if auth["state"] == "connected" {
                    act("Disconnect", "DELETE", format!("/api/mcp-servers/{encoded}/authorize"), |_| "Signed out.".into())
                } else {
                    button(SharedString::from(format!("connect-{id}")), "Connect").look(Look::Primary).on_click(cx.listener(move |this, _, _, cx| this.connect(id.clone(), cx)))
                }
            });
            row().gap(px(4.)).children(sign).when(item["threadScoped"] != true, |d| {
                d.child(button(SharedString::from(format!("tools-{own}")), "Tools").look(Look::Ghost).on_click(cx.listener(move |this, _, window, cx| {
                    let id = own.clone();
                    this.catalog = Some((own.clone(), cx.new(|cx| crate::mcp::Catalog::new(id, window, cx))));
                    cx.notify();
                })))
            })
        });
        let own = match self.section.id {
            "mcp" if item["threadScoped"] != true => Some(act("Check", "POST", format!("/api/mcp-servers/{encoded}/check"), |v| match v["error"].as_str() {
                Some(error) => error.into(),
                None => format!("Connected in {}: {}, {}", ui::elapsed(v["ms"].as_i64().unwrap_or(0)), ui::plural(v["tools"].as_array().map_or(0, Vec::len), "tool"), ui::plural(v["prompts"].as_array().map_or(0, Vec::len), "prompt")),
            })),
            "search" => Some(act("Check", "POST", format!("/api/search-providers/{encoded}/check"), |v| v["error"].as_str().unwrap_or("It answered.").into())),
            "agents" => {
                let status = fetch("/api/agents/status", cx);
                let missing = status.as_ref().and_then(|v| v["agents"].as_array()?.iter().find(|a| a["agentId"] == *id).cloned()).is_some_and(|a| a["installed"] == false && a["install"].is_string());
                if missing {
                    Some(act("Install", "POST", format!("/api/agents/{encoded}/install"), |_| "Installed.".into()))
                } else if let Some(methods) = status.as_ref().and_then(|v| v["agents"].as_array()?.iter().find(|a| a["agentId"] == *id).cloned()).filter(|a| a["authenticated"] != true).and_then(|a| a["login"].as_array().cloned()).filter(|l| !l.is_empty()) {
                    let own = id.clone();
                    let choices = methods.iter().map(|m| (m["name"].as_str().unwrap_or("Sign in").to_string().into(), m.clone(), false)).collect();
                    return row().gap(px(4.)).when(busy, |d| d.child(ui::spinner(14., c.muted_fg))).child(crate::pages::picker(SharedString::from(format!("sign-in-{id}")), "Sign in", None, choices, cx, move |this: &mut Self, m, window, cx| this.sign_in(own.clone(), m, window, cx)));
                } else {
                    Some(act("Reset", "POST", format!("/api/agents/{encoded}/reset"), |_| "Back to how it shipped.".into()))
                }
            }
            _ => None,
        };
        row().gap(px(4.)).children(mcp).children(own)
    }

    fn list_view(&self, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let section = self.section;
        let answer = fetch(section.path, cx);
        let sources = self.sources().iter().enumerate().map(|(n, (label, source))| {
            let source = *source;
            button(("source", n), *label).look(Look::Outline).dim(Dim::Md).glyph(if source == Source::Found { i!("import") } else { i!("search") }).on_click(cx.listener(move |this, _, window, cx| this.browse(source, window, cx)))
        });
        let sources: Vec<_> = sources.collect();
        let add = section.creates.then(|| {
            button("add", format!("New {}", section.one)).look(Look::Primary).dim(Dim::Md).glyph(i!("plus")).on_click(cx.listener(|this, _, window, cx| this.edit(json!({}), window, cx)))
        });
        let head = ui::Head::new(section.title).glyph(section.glyph).lead(section.lead).actions(add).actions(sources).draw(c);
        let Some(value) = answer else {
            return match failed(section.path, cx) {
                Some(error) => col().child(head).child(ui::notice(i!("circle-alert"), c.destructive, "Couldn't load this list", error, c)).into_any_element(),
                None => col().child(head).child(col().gap(px(8.)).children((0..4usize).map(|n| ui::skeleton(("line", n), 960., 52., c)))).into_any_element(),
            };
        };
        let status = (section.id == "agents").then(|| fetch("/api/agents/status", cx)).flatten();
        let items: Vec<&Value> = value.as_array().into_iter().flatten().filter(|v| section.id != "profiles" || v["virtual"] != true).collect();
        if items.is_empty() {
            return col().child(head).child(ui::card(c).child(ui::empty(section.glyph, format!("No {}s yet", section.one), "Make the first one with the button above.", c))).into_any_element();
        }
        let figures = (section.id == "profiles").then(|| {
            let models: usize = items.iter().map(|p| p["models"].as_array().map_or(0, Vec::len)).sum();
            let bare = items.iter().filter(|p| p["apiKey"].as_str().is_none_or(str::is_empty) && !p["baseUrl"].as_str().is_none_or(str::is_empty)).count();
            ui::stats(vec![("Profiles", items.len().to_string()), ("Models", models.to_string()), ("Without a key", bare.to_string())], c).mb(px(32.))
        });
        let needle = self.query.as_ref().map(|q| q.read(cx).value().trim().to_lowercase()).unwrap_or_default();
        let search = self.query.as_ref().filter(|_| items.len() > 5 || !needle.is_empty()).map(|q| div().mb(px(14.)).max_w(px(360.)).child(Input::new(q).cleanable(true)));
        let rows: Vec<AnyElement> = items
            .into_iter()
            .filter(|item| needle.is_empty() || format!("{} {}", item[section.name].as_str().unwrap_or_default(), self.detail(item, cx)).to_lowercase().contains(&needle))
            .map(|item| {
                let id = item["id"].as_str().unwrap_or_default().to_string();
                let fixed = item["builtin"] == true || item["type"] == "builtin";
                let (row_open, row_drop) = (item.clone(), item.clone());
                let name = item[section.name].as_str().unwrap_or("Untitled").to_string();
                let state = status.as_ref().and_then(|v| v["agents"].as_array()?.iter().find(|a| a["agentId"] == *id).cloned());
                let said = self.said.get(&id).cloned();
                col()
                    .id(SharedString::from(format!("row-{id}")))
                    .group("record")
                    .w_full()
                    .px(px(if ui::narrow() { 12. } else { 16. }))
                    .py(crate::theme::fit(10., 12.))
                    .gap(px(6.))
                    .when(!fixed || section.id == "personas", |d| d.cursor_pointer().hover(|s| s.bg(c.hover)).on_click(cx.listener(move |this, _, window, cx| this.open(row_open.clone(), window, cx))))
                    .child(
                        row()
                            .gap(px(12.))
                            .child(if section.id == "projects" { ui::project_mark(&name, item["logoUrl"].as_str().unwrap_or_default(), 22., cx) } else if section.id == "agents" { ui::agent_mark(item["icon"].as_str().unwrap_or_default(), 20., c.foreground) } else { ui::icon(section.glyph, 18., c.muted_fg).into_any_element() })
                            .child(
                                col()
                                    .flex_1()
                                    .min_w_0()
                                    .child(
                                        row()
                                            .gap(px(8.))
                                            .child(div().truncate().text_size(crate::theme::fit(13.5, 14.)).font_weight(FontWeight::MEDIUM).child(name))
                                            .when(fixed, |d| d.child(ui::badge("Built in", c.muted, c.muted_fg)))
                                            .when_some(state, |d, s| {
                                                let (text, tone) = if s["installed"] == false {
                                                    ("Not installed".to_string(), c.warning)
                                                } else if s["authenticated"] == false && s["login"].as_array().is_some_and(|l| !l.is_empty()) {
                                                    ("Signed out".to_string(), c.warning)
                                                } else {
                                                    (s["agent"]["version"].as_str().map_or("Installed".into(), |v| format!("v{v}")), c.success)
                                                };
                                                d.child(ui::state(text, tone))
                                            }),
                                    )
                                    .child(div().truncate().text_size(px(13.)).text_color(c.muted_fg).child(self.detail(item, cx))),
                            )
                            .child(self.actions(item, c, cx))
                            .when(section.deletes && !(fixed && matches!(section.id, "tags" | "personas")), |d| {
                                d.child(
                                    div().opacity(ui::resting()).group_hover("record", |s| s.opacity(1.)).child(
                                        key(SharedString::from(format!("drop-{id}")), i!("trash"), "Delete").on_click(cx.listener(move |this, _, window, cx| this.remove(&row_drop, window, cx))),
                                    ),
                                )
                            }),
                    )
                    .when_some(said, |d, (ok, text)| d.child(div().pl(px(30.)).text_size(px(12.5)).text_color(if ok { c.success } else { c.destructive }).child(text)))
                    .into_any_element()
            })
            .collect();
        let none = rows.is_empty();
        col().child(head).children(figures).children(search).child(if none { ui::empty(i!("search"), "Nothing matches", "Try another word.", c) } else { ui::rows(c, rows) }).into_any_element()
    }
}

impl Render for Records {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        if let Some((id, catalog)) = &self.catalog {
            let name = fetch(self.section.path, cx).and_then(|v| v.as_array()?.iter().find(|s| s["id"] == **id).and_then(|s| s["name"].as_str().map(str::to_string))).unwrap_or_default();
            let head = ui::Head::new(name).back("back-from-tools", cx.listener(|this, _: &ClickEvent, _, cx| {
                this.catalog = None;
                cx.notify();
            })).draw(&c).mb(px(8.));
            return ui::enter("catalog", 200, col().relative().w_full().gap(px(14.)).child(head).child(catalog.clone())).into_any_element();
        }
        match (&self.form, &self.browsing) {
            (Some(form), _) => ui::enter("form", 200, div().relative().w_full().child(self.form_view(form, &c, cx))).into_any_element(),
            (_, Some((source, query))) => ui::enter("browse", 200, div().relative().w_full().child(self.browser(*source, query, &c, cx))).into_any_element(),
            _ => self.list_view(&c, cx),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_models_line_keeps_what_it_does_not_say() {
        let old = json!([{"id": "a", "label": "A", "contextWindow": 1000, "pricing": {"input": 1, "output": 2}}, {"id": "b", "label": "b"}]);
        let text = to_text(Kind::Models, &old);
        assert_eq!(text, "a | A | 1000\nb");
        assert_eq!(from_text(Kind::Models, &text, &old).unwrap(), old);
        let edited = from_text(Kind::Models, "a | Alpha | 200_000\nc", &old).unwrap();
        assert_eq!(edited, json!([{"id": "a", "label": "Alpha", "contextWindow": 200000, "pricing": {"input": 1, "output": 2}}, {"id": "c", "label": "c"}]));
        assert!(from_text(Kind::Models, "a | A | lots", &old).is_err());
    }

    #[test]
    fn pairs_round_trip_in_both_shapes() {
        let env = json!({"A": "1", "B": "x=y"});
        assert_eq!(from_text(Kind::Env, &to_text(Kind::Env, &env), &Value::Null).unwrap(), env);
        let headers = json!([{"name": "Authorization", "value": "Bearer a:b"}]);
        assert_eq!(from_text(Kind::Headers, &to_text(Kind::Headers, &headers), &Value::Null).unwrap(), headers);
        assert!(from_text(Kind::Env, "NOPE", &Value::Null).is_err());
    }

    #[test]
    fn a_folder_is_kept_without_the_slash_it_was_picked_with() {
        let kept = |text: &str| from_text(Kind::Folder, text, &Value::Null).unwrap();
        assert_eq!(kept("/srv/app/"), "/srv/app");
        assert_eq!(kept(" /srv/app "), "/srv/app");
        assert_eq!(kept("/"), "/");
    }

    #[test]
    fn every_condition_names_a_field_of_its_section() {
        for section in SECTIONS {
            for field in section.fields {
                if let Some((key, value)) = field.when {
                    let owner = section.fields.iter().find(|f| f.key == key).expect("a field to depend on");
                    assert!(matches!(owner.kind, Kind::Choice(choices) if choices.iter().any(|c| c.0 == value)), "{}.{}", section.id, field.key);
                }
            }
        }
    }
}
