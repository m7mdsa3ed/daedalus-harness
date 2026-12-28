//! The settings sections that are lists of server rows. Each is a description of its row, and one
//! page draws the list and the form for all of them.

use crate::theme::px;
use crate::{
    coming,
    float::{Contextual as _, Item},
    folder::FolderInput,
    i,
    model_list::{FetchModels, LogoInput, ModelList},
    pages::{failed, fetch, waiting},
    signals::{kit, rows::{self, Row}},
    store::store,
    theme::{Colors, colors},
    ui::{self, Dim, Glyph, Look, button, col, key, row},
};
use crate::ui::{Area, Input, Switch};
use gpui_kit::{
    component::input::{InputEvent, InputState, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeSet, HashMap},
    rc::Rc,
};

type Act = Rc<dyn Fn(&ClickEvent, &mut Window, &mut App)>;

/// Something that can be done to a row: a key in it, and a line of its menu.
#[derive(Clone)]
struct Deed {
    label: SharedString,
    glyph: Glyph,
    look: Look,
    /// Not while another of them is under way.
    waits: bool,
    run: Act,
}

impl Deed {
    fn item(&self, busy: bool) -> Item {
        let run = self.run.clone();
        Item::new(self.label.clone()).glyph(self.glyph).disabled(busy && self.waits).on_click(move |e, window, cx| run(e, window, cx))
    }
}

enum Deeds {
    /// Which there are depends on an answer that has not come.
    Asking,
    /// The ways to sign in, under one key.
    SignIn(Vec<Deed>),
    Are(Vec<Deed>),
}

impl Deeds {
    fn all(&self) -> &[Deed] {
        match self {
            Self::Asking => &[],
            Self::SignIn(all) | Self::Are(all) => all,
        }
    }
}

/// What a server's tools are listed under, and what Enter does on one that cannot be changed.
const TOOLS: &str = "Tools";

/// Whether each agent is there, and signed in. The server asks every one of them, which takes a while.
const STATUS: &str = "/api/agents/status";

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
    /// A profile's models, each on a line of its own that opens.
    Models,
    /// One of those, by its id.
    Model,
    Tags,
    Number,
    Toggle,
    Choice(&'static [(&'static str, &'static str)]),
    /// Which agents a profile can spawn.
    Agents,
    /// A whole number; blank is null.
    Whole,
    /// A choice too long for a track or a pill row, drawn as a dropdown.
    Pick(&'static [(&'static str, &'static str)]),
    Project,
    /// An agent row's own declared switches.
    Behavior,
    /// A directory on the server, completed as it is typed.
    Folder,
    /// The heading a row is listed under: one that others have, or a new one.
    Group,
    /// A logo URL with a live preview and searchable models.dev provider logos.
    Logo,
}

pub struct Field {
    pub key: &'static str,
    pub label: &'static str,
    pub hint: &'static str,
    pub kind: Kind,
    pub required: bool,
    /// Drawn only while another field holds this value.
    pub when: Option<(&'static str, &'static str)>,
    /// Drawn only while another field does not hold this value.
    pub unless: Option<(&'static str, &'static str)>,
}

const fn field(key: &'static str, label: &'static str, hint: &'static str, kind: Kind) -> Field {
    Field { key, label, hint, kind, required: false, when: None, unless: None }
}
const fn must(key: &'static str, label: &'static str, hint: &'static str, kind: Kind) -> Field {
    Field { key, label, hint, kind, required: true, when: None, unless: None }
}
const fn only(mut field: Field, key: &'static str, value: &'static str) -> Field {
    field.when = Some((key, value));
    field
}
const fn except(mut field: Field, key: &'static str, value: &'static str) -> Field {
    field.unless = Some((key, value));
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

/// What a profile's plan-usage reader can be (server/src/db/schema.ts `USAGE_KINDS`): no reader, or one adapter.
const USAGE: Kind = Kind::Pick(&[
    ("none", "None"),
    ("zai", "Z.AI / Zhipu — GLM Coding Plan"),
    ("minimax", "MiniMax — Coding Plan"),
    ("kimi", "Moonshot — Kimi For Coding"),
    ("synthetic", "Synthetic"),
    ("deepseek", "DeepSeek — account balance"),
    ("openrouter", "OpenRouter — key limit and credits"),
    ("command-code", "Command Code — plan credits"),
    ("9router", "9Router — every linked account"),
]);

/// The wire protocol the Daedalus agent speaks to an endpoint; every other runtime has its own fixed one.
const PROTOCOL: Kind = Kind::Choice(&[("openai", "OpenAI chat"), ("anthropic", "Anthropic messages")]);

/// The agent ids whose per-profile link picks a wire protocol (client/src/components/settings/profiles.tsx `PROTOCOL_AGENT`).
const PROTOCOL_AGENT: &str = "daedalus";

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
            must("agents", "Agents", "Which runtimes can start a thread on this provider. Each may point at its own base URL when the provider serves it at a different path.", Kind::Agents),
            field("baseUrl", "Base URL", "The provider's API address. An agent of this profile may override it.", Kind::Line),
            field("apiKey", "API key", "Kept on the server and never shown again. Blank keeps the stored one.", Kind::Secret),
            field("logoUrl", "Logo", "Search models.dev provider logos or paste an image URL. Shown next to this profile in pickers and the profile list.", Kind::Logo),
            field("models", "Models", "", Kind::Models),
            field("defaultModel", "Default model", "What a new thread starts on", Kind::Model),
            field("smallModel", "Small model", "The id of one for an agent's cheap side jobs. Empty uses the thread's own.", Kind::Line),
            field("usageKind", "Plan usage", "Which provider's plan the threads on this profile spend. Set here, it outranks the agent's own /usage reading.", USAGE),
            except(field("usageBaseUrl", "Usage host", "Optional — the provider's default unless it is served somewhere else.", Kind::Line), "usageKind", "none"),
            except(field("usageApiKey", "Usage API key", "Optional — stored on the server and never shown again. Blank keeps the stored one, or uses this profile's own key when there is none.", Kind::Secret), "usageKind", "none"),
            field("hidden", "Hidden", "Offered when starting a thread. On, the profile is kept but out of the pickers; its credentials, catalog and linked tools stay, its threads keep running, and the usage page keeps tracking its plan.", Kind::Toggle),
            field("disabled", "Disabled", "Closed everywhere: out of the pickers and off the usage page too, for when a plan is paused. Threads already on it keep running — move them to another profile to close it fully.", Kind::Toggle),
            field("suppressModelMetadataWarning", "Quiet Codex's model-metadata notice", "On, a custom model id with no built-in metadata no longer gets Codex's \"Model metadata … not found. Defaulting to fallback metadata\" notice in the transcript.", Kind::Toggle),
            field("upstreamTimeoutSeconds", "Response timeout (seconds)", "How long the server waits for this provider to start answering before the agent retries. Blank uses the default (600). Allowed: 10 to 3600.", Kind::Whole),
            field("headers", "Extra headers", "Sent with every request to the provider. Name: value, one per line — a relay that only accepts the official client's User-Agent is fixed here.", Kind::Headers),
        ],
        creates: true, deletes: true, stale: &["/api/profiles", "options:", "catalog"],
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
        creates: false, deletes: true, stale: &["/api/agents", "options:", "catalog"],
    },
    Section {
        id: "mcp", title: "MCP servers", lead: "Tools a thread can be given", glyph: i!("plug"), path: "/api/mcp-servers", one: "server", name: "name",
        fields: &[
            must("name", "Name", "", Kind::Line),
            field("group", "Group", "Servers of one group are listed together.", Kind::Group),
            must("type", "Kind", "", TRANSPORT),
            only(must("url", "Address", "https://...", Kind::Line), "type", "http"),
            only(field("headers", "Headers", "Name: value, one per line", Kind::Headers), "type", "http"),
            only(field("auth", "Sign-in", "", AUTH), "type", "http"),
            only(field("oauthClientId", "OAuth client ID", "For a provider that does not register this app by itself, such as Google. Make a web client in its console, with this server's address and /oauth/mcp/callback as the redirect.", Kind::Line), "auth", "oauth"),
            only(field("oauthClientSecret", "OAuth client secret", "Kept on the server and never shown again. Blank keeps the stored one.", Kind::Secret), "auth", "oauth"),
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

/// Some of a form's fields under a name of their own.
struct Part {
    title: &'static str,
    hint: &'static str,
    fields: Vec<&'static str>,
}

/// How a section's form is laid out. A short one is a single card without a name.
fn parts(section: &Section) -> Vec<Part> {
    let list: &[(&'static str, &'static str, &[&'static str])] = match section.id {
        "projects" => &[("Project", "What it is called, and where its files are.", &["name", "cwd"]), ("How it looks", "What tells it from the others in a list.", &["description", "logoUrl"])],
        "profiles" => &[
            ("Provider", "Where requests go, and the key that pays for them.", &["name", "baseUrl", "apiKey", "logoUrl"]),
            ("Agents", "", &["agents"]),
            ("Models", "What a thread on this profile can run on.", &["models", "defaultModel", "smallModel"]),
            ("Plan usage", "Whose plan the threads on this profile spend. Set here, it outranks the agent's own /usage reading.", &["usageKind", "usageBaseUrl", "usageApiKey"]),
            ("Behaviour", "Where the profile is offered, and the limits and notices every thread on it lives with.", &["hidden", "disabled", "suppressModelMetadataWarning", "upstreamTimeoutSeconds"]),
            ("Extra headers", "", &["headers"]),
        ],
        "agents" => &[("Agent", "What it is called, and the program that is started.", &["name", "command"]), ("How it starts", "What the program is given each time.", &["args", "env"]), ("Behaviour", "What it does when nobody says otherwise.", &["behaviorValues"])],
        "mcp" => &[("Server", "What it is called, and where it runs.", &["name", "group", "type"]), ("Connection", "How a thread reaches it.", &["url", "headers", "auth", "oauthClientId", "oauthClientSecret", "command", "args", "env"])],
        "skills" => &[("Skill", "What an agent sees before it loads it.", &["name", "description", "source"]), ("Instructions", "", &["path", "content"])],
        "commands" => &[("Command", "What you type, and what the list says about it.", &["name", "description", "argumentHint"]), ("Prompt", "", &["content"])],
        "personas" => &[("Persona", "How you find it.", &["name", "description"]), ("Instructions", "", &["prompt"])],
        "rules" => &[("Rule", "What it is called, and where it holds.", &["title", "projectId"]), ("What it says", "Every thread it applies to is told this.", &["content"])],
        "knowledge" => &[("Entry", "How an agent finds it.", &["title", "projectId", "tags"]), ("Content", "What the agent reads.", &["content"])],
        "search" => &[("Service", "Who searches, and the key for it.", &["name", "kind", "apiKey", "baseUrl"]), ("Results", "How it is used.", &["maxResults", "isDefault"])],
        _ => return vec![Part { title: "", hint: "", fields: section.fields.iter().map(|f| f.key).collect() }],
    };
    list.iter().map(|(title, hint, fields)| Part { title, hint, fields: fields.to_vec() }).collect()
}

/// Whether the control stands beside its words where there is room for both. What is long has a line of its own.
fn beside(kind: Kind) -> bool {
    match kind {
        Kind::Line | Kind::Secret | Kind::Number | Kind::Whole | Kind::Tags | Kind::Model | Kind::Group | Kind::Pick(_) => true,
        Kind::Choice(choices) => choices.len() <= FEW,
        _ => false,
    }
}

/// This many choices stand in one track. More of them are on as many lines as they need.
const FEW: usize = 3;

/// What an empty box of this kind shows.
fn example(kind: Kind) -> &'static str {
    match kind {
        Kind::Env => "NAME=value",
        Kind::Headers => "Name: value",
        Kind::Lines => "--flag",
        _ => "",
    }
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
        _ => value.as_str().map_or_else(|| if value.is_null() { String::new() } else { value.to_string() }, str::to_string),
    }
}

/// What a field's text means.
pub fn from_text(kind: Kind, text: &str) -> Result<Value, String> {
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
        // A whole number or nothing: an empty box is "the server's own default", sent as null so it is dropped.
        Kind::Whole if text.trim().is_empty() => Value::Null,
        Kind::Whole => text
            .trim()
            .parse::<i64>()
            .map(Value::from)
            .map_err(|_| format!("\"{}\" is not a whole number", text.trim()))?,
        // A picked folder ends in a slash, so that what is in it is offered next. It is not part of the name.
        Kind::Folder if text.trim().ends_with('/') => json!(Some(text.trim().trim_end_matches('/')).filter(|t| !t.is_empty()).unwrap_or("/")),
        _ => json!(text.trim()),
    })
}

/// A key is never sent back, only that there is one.
fn has_key(row: &Value) -> bool {
    row["hasApiKey"] == true || row["hasKey"] == true || row["hasOauthClient"] == true
}

// ---- the page ----

enum Control {
    Line(Entity<InputState>),
    Area(Entity<TextareaState>),
    Folder(Entity<FolderInput>),
    Models(Entity<ModelList>),
    Logo(Entity<LogoInput>),
}

/// Why it was not saved, and the field that is about when it is about one.
type Trouble = (Option<&'static str>, String);

struct Form {
    /// Nothing for a row that does not exist yet.
    id: Option<String>,
    stored: Value,
    controls: HashMap<&'static str, Control>,
    /// A profile's per-agent base URL, by agent id. A text box is its own control, so it is kept apart from `controls`.
    overrides: HashMap<String, Entity<InputState>>,
    picked: Map<String, Value>,
    error: Option<Trouble>,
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
    /// The row that was left for what stands in the list's place, so the keyboard can come back to it. Empty for
    /// what was opened from over the list.
    was: Option<String>,
    /// Who is told of a new row, when the form was opened to make just the one.
    made: Option<Rc<dyn Fn(String, &mut App)>>,
    /// How the list comes: it stands at first, and slides back in once something was opened from it.
    way: f32,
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
            .max_h((crate::platform::room(window).height - gpui_kit::px(crate::platform::covered(window).0)) * 0.8)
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
        Self { section, form: None, browsing: None, busy: BTreeSet::new(), said: HashMap::new(), catalog: None, query: None, was: None, made: None, way: ui::STAY }
    }

    /// With a box to look for a row in.
    pub fn found_by(mut self, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let query = cx.new(|cx| InputState::new(window, cx).placeholder(format!("Search {}", self.section.title.to_lowercase())));
        cx.observe(&query, |_, _, cx| cx.notify()).detach();
        self.query = Some(query);
        self
    }

    /// Whether something opened from the list stands in its place.
    pub fn deep(&self) -> bool {
        self.form.is_some() || self.browsing.is_some() || self.catalog.is_some()
    }

    fn edit(&mut self, stored: Value, window: &mut Window, cx: &mut Context<Self>) {
        let id = stored["id"].as_str().map(str::to_string);
        let mut picked = Map::new();
        let mut controls = HashMap::new();
        let kind = self.section.id == "profiles";
        let mut overrides: HashMap<String, Entity<InputState>> = HashMap::new();
        let links = stored["agents"].as_object().cloned().unwrap_or_default();
        if kind {
            // One box per agent, holding its own base URL — kept apart from `picked` because a text box is its own state.
            let mut ids: Vec<String> = store(cx).read(cx).agents.iter().map(|a| a.id.clone()).collect();
            for id in links.keys() {
                if !ids.contains(id) {
                    ids.push(id.clone());
                }
            }
            for id in ids {
                let text = links.get(&id).and_then(|l| l["baseUrl"].as_str()).unwrap_or_default().to_string();
                let input = cx.new(|cx| InputState::new(window, cx).placeholder("Base URL override (optional)").default_value(text));
                overrides.insert(id, input);
            }
        }
        for field in self.section.fields {
            let value = match (kind, field.key) {
                (true, "usageKind") => stored["usage"]["kind"].clone(),
                (true, "usageBaseUrl") => stored["usage"]["baseUrl"].clone(),
                (true, "usageApiKey") => Value::Null,
                _ => stored[field.key].clone(),
            };
            let value = &value;
            match field.kind {
                Kind::Toggle | Kind::Agents | Kind::Project | Kind::Model => {
                    picked.insert(field.key.into(), value.clone());
                }
                Kind::Group => {
                    // A server that does not know it would drop it without a word.
                    if store(cx).read(cx).features.contains("mcpGroups") {
                        picked.insert(field.key.into(), value.clone());
                    }
                }
                Kind::Behavior => {
                    picked.insert(field.key.into(), stored["behavior"]["values"].clone());
                }
                Kind::Choice(choices) | Kind::Pick(choices) => {
                    let fallback = json!(choices.first().map(|c| c.0));
                    picked.insert(field.key.into(), if value.is_string() { value.clone() } else { fallback });
                }
                Kind::Models => {
                    let list = cx.new(|cx| ModelList::new(value, window, cx));
                    // The default is picked from what it holds.
                    cx.observe(&list, |this, _, cx| {
                        this.settle("models");
                        cx.notify();
                    })
                    .detach();
                    cx.subscribe(&list, |this, list, _: &FetchModels, cx| this.fetch_models(list, cx)).detach();
                    controls.insert(field.key, Control::Models(list));
                }
                Kind::Long | Kind::Lines | Kind::Env | Kind::Headers => {
                    let (text, rows) = (to_text(field.kind, value), if field.kind == Kind::Long { 10 } else { 2 });
                    let (key, hint) = (field.key, example(field.kind));
                    let area = cx.new(|cx| TextareaState::new(window, cx).auto_grow(rows, 24).placeholder(hint).default_value(text));
                    cx.subscribe(&area, move |this, _, event: &InputEvent, cx| if matches!(event, InputEvent::Change) && this.settle(key) { cx.notify() }).detach();
                    controls.insert(key, Control::Area(area));
                }
                Kind::Folder => {
                    let text = to_text(field.kind, value);
                    controls.insert(field.key, Control::Folder(cx.new(|cx| FolderInput::new(text, window, cx))));
                }
                Kind::Logo => {
                    let text = to_text(field.kind, value);
                    let fallback = stored["name"].as_str().unwrap_or_default().to_string();
                    let logo = cx.new(|cx| LogoInput::new(text, fallback, "https://models.dev/logos/anthropic.svg", window, cx));
                    controls.insert(field.key, Control::Logo(logo));
                }
                _ => {
                    let text = to_text(field.kind, value);
                    let secret = field.kind == Kind::Secret;
                    let hint = if secret && has_key(&stored) { "Type to replace it" } else { "" };
                    let key = field.key;
                    let input = cx.new(|cx| InputState::new(window, cx).placeholder(hint).masked(secret).default_value(text));
                    cx.subscribe(&input, move |this, _, event: &InputEvent, cx| if matches!(event, InputEvent::Change) && this.settle(key) { cx.notify() }).detach();
                    controls.insert(key, Control::Line(input));
                }
            }
        }
        // Asked for with a key, it is written in next.
        if window.last_input_was_keyboard()
            && let Some(line) = self.section.fields.iter().find_map(|f| match controls.get(f.key) {
                Some(Control::Line(line)) => Some(line.clone()),
                _ => None,
            })
        {
            line.update(cx, |line, cx| line.focus(window, cx));
        }
        self.form = Some(Form { id, stored, controls, overrides, picked, error: None, saving: false });
        cx.notify();
    }

    fn open(&mut self, row: Value, window: &mut Window, cx: &mut Context<Self>) {
        self.was = row["id"].as_str().map(str::to_string);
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

    /// What was wrong with this field has been seen to. Says whether anything was.
    fn settle(&mut self, key: &str) -> bool {
        let Some(form) = self.form.as_mut().filter(|f| f.error.as_ref().is_some_and(|e| e.0 == Some(key))) else { return false };
        form.error = None;
        true
    }

    fn pick(&mut self, key: &'static str, value: Value, cx: &mut Context<Self>) {
        self.settle(key);
        if let Some(form) = &mut self.form {
            form.picked.insert(key.into(), value);
        }
        cx.notify();
    }

    /// One that hangs on another field is there only while that one is.
    fn shown(&self, form: &Form, field: &Field) -> bool {
        let holds = |key: &'static str, value: &'static str| form.picked.get(key).and_then(Value::as_str) == Some(value);
        let there = |key: &'static str| self.section.fields.iter().find(|f| f.key == key).is_none_or(|f| self.shown(form, f));
        (field.kind != Kind::Group || form.picked.contains_key(field.key)) && field.when.is_none_or(|(key, value)| holds(key, value) && there(key)) && field.unless.is_none_or(|(key, value)| !holds(key, value))
    }

    /// A profile's usage block, from the three fields the form shows: absent when no reader is chosen, and a blank
    /// key left out so the server keeps the stored one (or falls back to the profile's own key).
    fn usage_of(form: &Form, cx: &App) -> Result<Value, Trouble> {
        let kind = form.picked.get("usageKind").and_then(Value::as_str).unwrap_or("none").to_string();
        if kind == "none" {
            return Ok(Value::Null);
        }
        let text = |key: &str| form.controls.get(key).map(|c| match c {
            Control::Line(input) => input.read(cx).value().trim().to_string(),
            Control::Area(input) => input.read(cx).value().trim().to_string(),
            Control::Folder(input) => input.read(cx).text(cx),
            Control::Logo(input) => input.read(cx).text(cx),
            Control::Models(_) => String::new(),
        });
        let base = text("usageBaseUrl").unwrap_or_default();
        let key = text("usageApiKey").unwrap_or_default();
        if key.is_empty() {
            return Ok(json!({"kind": kind, "baseUrl": base}));
        }
        Ok(json!({"kind": kind, "baseUrl": base, "apiKey": key}))
    }

    /// A profile's agent links, from what is ticked and each agent's own box: an empty override is left out, and the
    /// OpenAI protocol is the default and is left out too — the server reads an absent URL as the shared one and an
    /// absent protocol as OpenAI.
    fn links_of(form: &Form, cx: &App) -> Value {
        let mut links = form.picked.get("agents").and_then(Value::as_object).cloned().unwrap_or_default();
        for (id, link) in links.iter_mut() {
            let base = form.overrides.get(id).map(|i| i.read(cx).value().trim().to_string()).unwrap_or_default();
            let mut next = link.as_object().cloned().unwrap_or_default();
            if base.is_empty() {
                next.shift_remove("baseUrl");
            } else {
                next.insert("baseUrl".into(), json!(base));
            }
            if next.get("protocol") == Some(&json!("openai")) {
                next.shift_remove("protocol");
            }
            *link = Value::Object(next);
        }
        Value::Object(links)
    }

    /// The fields a profile's form shows under flattened names, and how the server expects them nested. Their
    /// flat keys never travel: the server's schema strips what it does not know, and `usage` is one object.
    fn flattened(section: &str, key: &str) -> bool {
        section == "profiles" && matches!(key, "usageKind" | "usageBaseUrl" | "usageApiKey" | "usage")
    }

    fn body(&self, cx: &App) -> Result<Value, Trouble> {
        let Some(form) = &self.form else { return Err((None, "Nothing is open.".into())) };
        let profile = self.section.id == "profiles";
        // A PUT replaces the row, so what the form does not draw goes back as it was.
        let mut body = form.stored.as_object().cloned().unwrap_or_default();
        for gone in ["id", "createdAt", "updatedAt", "authState", "behavior"] {
            body.shift_remove(gone);
        }
        for key in ["usageKind", "usageBaseUrl", "usageApiKey", "usage"] {
            body.shift_remove(key);
        }
        for field in self.section.fields {
            if Self::flattened(self.section.id, field.key) {
                continue;
            }
            if !self.shown(form, field) {
                body.shift_remove(field.key);
                continue;
            }
            let wrong = |why: String| (Some(field.key), why);
            let value = match form.controls.get(field.key) {
                Some(Control::Models(list)) => list.read(cx).value().map_err(wrong)?,
                Some(control) => {
                    let text = match control {
                        Control::Models(_) => String::new(),
                        Control::Line(input) => input.read(cx).value().to_string(),
                        Control::Area(input) => input.read(cx).value().to_string(),
                        Control::Folder(input) => input.read(cx).text(cx),
                        Control::Logo(input) => input.read(cx).text(cx),
                    };
                    // The usage key is a `Kind::Secret` too, and its own rule is `usage_of`. Every other secret: blank
                    // keeps the stored one.
                    if field.kind == Kind::Secret && text.trim().is_empty() {
                        body.shift_remove(field.key);
                        continue;
                    }
                    if field.required && text.trim().is_empty() {
                        return Err(wrong(format!("{} is needed.", field.label)));
                    }
                    from_text(field.kind, &text).map_err(|e| wrong(format!("{}: {e}", field.label)))?
                }
                None if profile && field.key == "agents" => Self::links_of(form, cx),
                None => form.picked.get(field.key).cloned().unwrap_or(Value::Null),
            };
            if field.required && (value.is_null() || value.as_object().is_some_and(Map::is_empty)) {
                return Err(wrong(if field.kind == Kind::Agents { "Pick at least one agent.".into() } else { format!("{} is needed.", field.label) }));
            }
            if value.is_null() && matches!(field.kind, Kind::Toggle | Kind::Behavior) {
                body.shift_remove(field.key);
                continue;
            }
            // A column that is null when it is unset stays null when its box is left empty.
            let blank = value.as_str() == Some("") && (form.stored[field.key].is_null() && field.key != "description" || field.key == "argumentHint");
            body.insert(field.key.into(), if blank && field.key != "logoUrl" && field.key != "baseUrl" { Value::Null } else { value });
        }
        if profile {
            body.insert("usage".into(), Self::usage_of(form, cx)?);
        }
        body.retain(|key, value| !value.is_null() || matches!(key.as_str(), "projectId" | "argumentHint"));
        Ok(Value::Object(body))
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let body = match self.body(cx) {
            Ok(body) => body,
            Err(error) => {
                if let Some(form) = &mut self.form {
                    // The caret goes to what has to be put right.
                    match error.0.and_then(|key| form.controls.get(key)) {
                        Some(Control::Line(input)) => input.update(cx, |i, cx| i.focus(window, cx)),
                        Some(Control::Area(input)) => input.update(cx, |i, cx| i.focus(window, cx)),
                        _ => {}
                    }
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
                            form.error = Some((None, error.to_string()));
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
                store(cx).update(cx, |s, cx| s.invalidate(&[STATUS], cx));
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

    fn fetch_models(&mut self, list: Entity<ModelList>, cx: &mut Context<Self>) {
        let Some(form) = &self.form else { return };
        let text = |key: &str| match form.controls.get(key) {
            Some(Control::Line(input)) => input.read(cx).value().trim().to_string(),
            _ => String::new(),
        };
        let body = json!({"baseUrl": text("baseUrl"), "apiKey": text("apiKey")});
        // The route reads the form's own credentials first, so an unsaved profile can ask too.
        let id = form.id.clone().unwrap_or_else(|| "new".into());
        let call = store(cx).update(cx, |s, cx| s.call("POST", &format!("/api/profiles/{}/fetch-models", crate::net::encode(&id)), Some(body), cx));
        cx.spawn(async move |_, cx| {
            let answer = call.await.map(|mut answer| answer["models"].take()).map_err(|e| e.to_string());
            // The list is its form's, so an answer for a form that was left goes nowhere.
            list.update(cx, |list, cx| list.fetched(answer, cx));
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
        self.was = Some(String::new());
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
        let look = *c;
        let have: Vec<String> = store(cx).read(cx).agents.iter().map(|a| a.id.clone()).collect();
        let body = match fetch(&path, cx) {
            None => waiting(&path, ui::rows(c, coming::rows("offer-coming", 6, px(56.), c)), c, cx),
            Some(answer) => {
                let lines: Vec<Row> = if list.is_empty() { &*answer } else { &answer[list] }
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
                        let take: Act = Rc::new(cx.listener(move |this, _: &ClickEvent, window, cx| {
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
                        }));
                        let (can, by_key) = (!there && cannot.is_none(), take.clone());
                        // By what it is and by its place: not every list gives its entries an id.
                        let stop = format!("{n}-{id}");
                        let el = row()
                            .id(("offer", n))
                            .role(Role::Button)
                            .aria_label(name.clone())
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
                                button(("take", n), if agent { "Install" } else { "Use" }).skip().look(Look::Outline).busy(busy).disabled(cannot.is_some()).on_click(move |e, window, cx| take(e, window, cx)).into_any_element()
                            });
                        let line = rows::row(stop, el);
                        if can { line.opens(move |window, cx| by_key(&ClickEvent::default(), window, cx)) } else { line }
                    })
                    .collect();
                if lines.is_empty() { ui::empty(i!("search"), "Nothing matches", "Try another word.", c).into_any_element() } else { rows::list("offers", lines, move |lines| ui::rows(&look, lines)).into_any_element() }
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
            let el = row()
                .id((name, n))
                .role(Role::Button)
                .aria_label(label.clone())
                .aria_selected(on)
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
                .on_click(cx.listener(move |this, _, _, cx| this.pick(name, value.clone(), cx)));
            rows::row(n.to_string(), el)
        };
        let pills = |items: Vec<Row>| rows::list(name, items, |items| row().flex_wrap().gap(px(6.)).children(items)).across().round().into_any_element();
        match (form.controls.get(name), field.kind) {
            (Some(Control::Folder(input)), _) => input.clone().into_any_element(),
            (Some(Control::Logo(input)), _) => input.clone().into_any_element(),
            (Some(Control::Line(input)), kind) => {
                let input = Input::new(input);
                if kind == Kind::Secret { input.mask_toggle().into_any_element() } else { input.into_any_element() }
            }
            (Some(Control::Area(input)), kind) => Area::new(input).mono(kind != Kind::Long).into_any_element(),
            (Some(Control::Models(list)), _) => list.clone().into_any_element(),
            (None, Kind::Model) => {
                let now = current.as_str().unwrap_or_default().to_string();
                let (models, called) = match form.controls.get("models") {
                    Some(Control::Models(list)) => (list.read(cx).offers(), list.read(cx).name(&now)),
                    _ => (Vec::new(), None),
                };
                let says = match called.filter(|_| !now.is_empty()) {
                    Some(label) if models.iter().any(|m| m.0 == now) => label,
                    // Set before this list left them out.
                    Some(label) => format!("{label} (not a chat model)"),
                    None if now.is_empty() => "Not set".into(),
                    None => format!("{now} (not in the list)"),
                };
                let this = cx.entity().downgrade();
                kit::select(name, says, !now.is_empty(), c)
                    .w_full()
                    .disabled(models.is_empty() && now.is_empty())
                    .menu(move |menu, _, _| {
                        let menu = if models.len() > 9 { menu.search("Find a model") } else { menu };
                        let line = |item: Item, id: String| {
                            let (this, on) = (this.clone(), id == now);
                            item.checked(on).on_click(move |_, _, cx| {
                                let _ = this.update(cx, |this, cx| this.pick(name, json!(id), cx));
                            })
                        };
                        let menu = menu.width(320.).item(line(Item::new("Not set"), String::new()));
                        models.iter().fold(menu, |menu, (id, label)| menu.item(line(Item::new(label.clone()).known_as(id.clone()).find(id.clone()), id.clone())))
                    })
                    .into_any_element()
            }
            (None, Kind::Choice(choices)) if choices.len() <= FEW => {
                let on = choices.iter().position(|(value, _)| current == *value).unwrap_or(usize::MAX);
                let this = cx.entity().downgrade();
                let track = ui::segmented(name, choices.iter().map(|(_, label)| *label), on, move |n, _, cx| {
                    let _ = this.update(cx, |this, cx| this.pick(name, json!(choices[n].0), cx));
                });
                // A finger has all of the line. A pointer finds it at the end, where every other setting has its own.
                row().w_full().justify_end().child(if ui::narrow() { track.fill() } else { track }).into_any_element()
            }
            (None, Kind::Choice(choices)) => pills(choices.iter().enumerate().map(|(n, (value, label))| pill(n, (*label).into(), current == *value, json!(value))).collect()),
            (None, Kind::Pick(choices)) => {
                let chosen = current.as_str().and_then(|now| choices.iter().find(|(value, _)| *value == now)).map(|(_, label)| *label).unwrap_or_else(|| choices.first().map_or("Pick one", |c| c.1));
                let this = cx.entity().downgrade();
                kit::select(name, chosen, current.is_string(), c)
                    .w_full()
                    .menu(move |menu, _, _| {
                        choices.iter().fold(menu.width(320.), |menu, (value, label)| {
                            let (this, on, value) = (this.clone(), current == *value, *value);
                            menu.item(Item::new(*label).checked(on).on_click(move |_, _, cx| {
                                let _ = this.update(cx, |this, cx| this.pick(name, json!(value), cx));
                            }))
                        })
                    })
                    .into_any_element()
            }
            (None, Kind::Group) => {
                let now = current.as_str().unwrap_or_default().to_string();
                let listed = fetch(self.section.path, cx);
                let taken = listed.as_ref().and_then(|v| v.as_array()).into_iter().flatten().filter_map(|s| s[name].as_str());
                let groups: BTreeSet<String> = taken.chain([now.as_str()]).filter(|g| !g.is_empty()).map(str::to_string).collect();
                let this = cx.entity().downgrade();
                kit::select(name, if now.is_empty() { "No group".to_string() } else { now.clone() }, !now.is_empty(), c)
                    .w_full()
                    .menu(move |menu, _, _| {
                        let line = |label: String, group: String| {
                            let (this, on) = (this.clone(), group == now);
                            Item::new(label).checked(on).on_click(move |_, _, cx| {
                                let _ = this.update(cx, |this, cx| this.pick(name, json!(group), cx));
                            })
                        };
                        let menu = groups.iter().fold(menu.width(280.).item(line("No group".into(), String::new())), |menu, group| menu.item(line(group.clone(), group.clone())));
                        let this = this.clone();
                        menu.separator().item(Item::new("New group...").glyph(i!("plus")).on_click(move |_, window, cx| {
                            let this = this.clone();
                            crate::sidebar::prompt("New group", "Google", "", "Use it", window, cx, move |group, _, cx| {
                                let _ = this.update(cx, |this, cx| this.pick(name, json!(group), cx));
                            })
                        }))
                    })
                    .into_any_element()
            }
            (None, Kind::Project) => {
                let shared = store(cx);
                let mut items = Vec::new();
                if !field.required {
                    items.push(pill(0, "Every project".into(), current.is_null(), Value::Null));
                }
                items.extend(shared.read(cx).projects.iter().enumerate().map(|(n, p)| pill(n + 1, p.name.clone(), current == *p.id, json!(p.id))));
                pills(items)
            }
            (None, Kind::Agents) => self.agents_control(form, field, &current, c, cx),
            _ => Empty.into_any_element(),
        }
    }

    /// The agents a profile serves, each a tile with its mark and a tick, and — once ticked — its own base URL and,
    /// for the one runtime that picks a wire protocol, that choice too.
    fn agents_control(&self, form: &Form, field: &'static Field, current: &Value, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let name = field.key;
        let profile = self.section.id == "profiles";
        let cols = if ui::narrow() { 1 } else { 2 };
        let known = store(cx).read(cx).agents.clone();
        // An agent this profile names that the server no longer registers is kept and shown by id, or editing
        // anything else would silently drop it.
        let mut rows_data: Vec<(String, String, String)> = known.iter().map(|a| (a.id.clone(), a.name.clone(), a.icon.clone())).collect();
        for id in current.as_object().into_iter().flat_map(|m| m.keys()) {
            if !rows_data.iter().any(|(known_id, ..)| known_id == id) {
                rows_data.push((id.clone(), id.clone(), String::new()));
            }
        }
        let tiles = rows_data
            .into_iter()
            .enumerate()
            .map(|(n, (id, label, icon))| {
                let mut next = current.as_object().cloned().unwrap_or_default();
                let on = next.contains_key(&id);
                if on {
                    next.shift_remove(&id);
                } else {
                    // Taken off and put back, it has the address of its own that it had.
                    let link = Some(form.stored["agents"][&id].clone()).filter(Value::is_object).unwrap_or_else(|| json!({}));
                    next.insert(id.clone(), link);
                }
                let next = Value::Object(next);
                let link = current[&id].clone();
                let protocol = if link["protocol"].as_str() == Some("anthropic") { "anthropic" } else { "openai" };
                let pick = cx.listener(move |this, _, _, cx| this.pick(name, next.clone(), cx));
                let header = row()
                    .id((name, n))
                    .role(Role::CheckBox)
                    .aria_label(label.clone())
                    .aria_toggled(on.into())
                    .min_w_0()
                    .h(px(44.))
                    .px(px(12.))
                    .gap(px(10.))
                    .child(ui::agent_mark(&icon, 18., c.foreground))
                    .child(div().flex_1().min_w_0().truncate().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(label.clone()))
                    .child(ui::tick(("tick", n), on, c))
                    .cursor_pointer()
                    .on_click(pick);
                let overrides = (on && profile).then(|| {
                    let input = form.overrides.get(&id).cloned();
                    let base = div().w_full().when_some(input, |d, input| d.child(Input::new(&input)));
                    let protocol = (id == PROTOCOL_AGENT).then(|| {
                        let (id_now, on_now) = (id.clone(), protocol.to_string());
                        let this = cx.entity().downgrade();
                        let current_agents = current.clone();
                        kit::select(SharedString::from(format!("agent-protocol-{n}")), if on_now == "anthropic" { "Anthropic messages" } else { "OpenAI chat" }, true, c)
                            .w_full()
                            .menu(move |menu, _, _| {
                                [("openai", "OpenAI chat"), ("anthropic", "Anthropic messages")].into_iter().fold(menu.width(220.), |menu, (value, label)| {
                                    let (this, on_option, value, agents, id) = (this.clone(), value == on_now, value, current_agents.clone(), id_now.clone());
                                    menu.item(Item::new(label).checked(on_option).on_click(move |_, _, cx| {
                                        let mut links = agents.as_object().cloned().unwrap_or_default();
                                        let mut link = links.get(&id).and_then(Value::as_object).cloned().unwrap_or_default();
                                        if value == "openai" {
                                            link.remove("protocol");
                                        } else {
                                            link.insert("protocol".into(), json!(value));
                                        }
                                        links.insert(id.clone(), Value::Object(link));
                                        let _ = this.update(cx, |this, cx| this.pick(name, Value::Object(links), cx));
                                    }))
                                })
                            })
                    });
                    col().w_full().px(px(12.)).pb(px(10.)).gap(px(8.)).child(base).children(protocol)
                });
                let tile = col()
                    .id(("agent-tile", n))
                    .min_w_0()
                    .rounded(px(12.))
                    .border_1()
                    .border_color(if on { c.primary.opacity(0.45) } else { c.rim })
                    .bg(if on { c.primary.opacity(0.06) } else { c.well })
                    .when(!on, |d| d.hover(|s| s.bg(c.lift)))
                    .child(header)
                    .children(overrides);
                rows::row(id, tile)
            })
            .collect();
        rows::list(name, tiles, move |tiles| kit::tiles(cols, 8., tiles)).grid(cols).round().into_any_element()
    }

    /// The switches an agent says it has.
    fn switches(&self, form: &Form, c: &Colors, cx: &Context<Self>) -> Vec<AnyElement> {
        let current = form.picked.get("behaviorValues").cloned().unwrap_or(Value::Null);
        let lines: Vec<AnyElement> = form.stored["behavior"]["switches"]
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
                let turn = cx.listener(move |this, on: &bool, _, cx| {
                    let mut values = this.form.as_ref().and_then(|f| f.picked.get("behaviorValues")).and_then(Value::as_object).cloned().unwrap_or_default();
                    values.insert(key.clone(), json!(on));
                    this.pick("behaviorValues", Value::Object(values), cx);
                });
                Some(ui::setting(title, detail, c, Switch::new(id).checked(on).on_click(turn)))
            })
            .collect();
        if lines.is_empty() { vec![ui::setting("No switches", "This agent declares none.", c, Empty)] } else { lines }
    }

    /// A field as the lines of its card. `bare` is one whose part has said what it is.
    fn lines(&self, form: &Form, field: &'static Field, bare: bool, c: &Colors, cx: &Context<Self>) -> Vec<AnyElement> {
        let name = field.key;
        let wrong = form.error.as_ref().filter(|e| e.0 == Some(name)).map(|e| div().id("wrong").role(Role::Alert).text_size(px(12.5)).line_height(px(18.)).text_color(c.destructive).child(e.1.clone()));
        match field.kind {
            Kind::Behavior => return self.switches(form, c, cx),
            Kind::Toggle => {
                let on = form.picked.get(name).is_some_and(|v| *v == true);
                return vec![ui::setting(field.label, field.hint, c, Switch::new(name).checked(on).on_click(cx.listener(move |this, on: &bool, _, cx| this.pick(name, json!(on), cx))))];
            }
            // It has lines of its own, from edge to edge.
            Kind::Models => return vec![col().w_full().child(self.control(form, field, c, cx)).children(wrong.map(|w| w.px(px(if ui::narrow() { 12. } else { 16. })).pb(px(12.)))).into_any_element()],
            _ => {}
        }
        let optional = !field.required && !matches!(field.kind, Kind::Choice(_) | Kind::Project);
        let stored = field.kind == Kind::Secret && has_key(&form.stored);
        let words = col()
            .gap(px(2.))
            .child(
                row()
                    .flex_wrap()
                    .gap_x(px(8.))
                    .gap_y(px(4.))
                    .min_h(px(22.))
                    .child(div().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(field.label))
                    .when(optional && !stored, |d| d.child(div().text_size(px(12.5)).text_color(c.muted_fg).child("Optional")))
                    .when(stored, |d| d.child(ui::state("Stored", c.success))),
            )
            .when(!field.hint.is_empty(), |d| d.child(div().max_w(px(560.)).text_size(px(13.)).line_height(px(19.)).text_color(c.muted_fg).child(field.hint)));
        let body = col().min_w_0().gap(px(6.)).child(self.control(form, field, c, cx)).children(wrong);
        let line = div().id(SharedString::from(format!("field-{name}"))).role(Role::Group).aria_label(field.label).w_full().px(px(if ui::narrow() { 12. } else { 16. })).py(px(14.));
        let line = if bare {
            line.child(body)
        } else if beside(field.kind) {
            line.child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_start()
                    .w_full()
                    .gap_x(px(24.))
                    .gap_y(px(8.))
                    .child(words.flex_grow(1.).flex_shrink_1().flex_basis(px(180.)).min_w_0().pt(px(4.)))
                    // It takes most of what is left over, and all of a line that it has to itself.
                    .child(body.flex_grow(3.).flex_shrink_1().flex_basis(px(290.))),
            )
        } else {
            line.child(col().w_full().gap(px(10.)).child(words).child(body))
        };
        vec![line.into_any_element()]
    }

    fn part(&self, form: &Form, part: &Part, c: &Colors, cx: &Context<Self>) -> Option<AnyElement> {
        let fields: Vec<&'static Field> = part.fields.iter().filter_map(|key| self.section.fields.iter().find(|f| f.key == *key)).filter(|f| self.shown(form, f)).collect();
        let first = *fields.first()?;
        let bare = fields.len() == 1 && !part.title.is_empty();
        let card = ui::rows(c, fields.iter().flat_map(|field| self.lines(form, field, bare, c, cx)).collect());
        if part.title.is_empty() {
            return Some(card.into_any_element());
        }
        let hint = if part.hint.is_empty() { first.hint } else { part.hint };
        Some(ui::block(part.title, hint, c, card).into_any_element())
    }

    fn form_view(&self, form: &Form, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let section = self.section;
        let (title, lead) = match &form.id {
            Some(_) => (form.stored[section.name].as_str().unwrap_or(section.one).to_string(), self.detail(&form.stored, cx)),
            None => (format!("New {}", section.one), section.lead.to_string()),
        };
        // In a panel of its own it is the panel's; on the page it is a page.
        let head = match self.made {
            Some(_) => ui::heading(section.glyph, c.tint, title, c),
            None => ui::Head::new(title)
                .glyph(section.glyph)
                .lead(lead)
                .back("back", cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.form = None;
                    cx.notify();
                }))
                .draw(c)
                .mb(px(0.)),
        };
        // Under a thumb the two share the line.
        let thumb = ui::narrow();
        let cancel = button("cancel", "Cancel").look(Look::Ghost).dim(Dim::Md).when(thumb, |b| b.flex_1().h(px(40.))).on_click(cx.listener(|this, _, _, cx| {
            this.form = None;
            cx.notify();
        }));
        let save = button("save", if form.id.is_some() { "Save" } else { "Create" }).look(Look::Primary).dim(Dim::Md).when(thumb, |b| b.flex_1().h(px(40.))).busy(form.saving).on_click(cx.listener(|this, _, window, cx| this.save(window, cx)));
        col()
            .w_full()
            .gap(px(if self.made.is_some() { 22. } else { 32. }))
            .child(head)
            .children(parts(section).iter().filter_map(|part| self.part(form, part, c, cx)))
            .when_some(form.error.clone(), |d, (_, says)| d.child(ui::notice(i!("circle-alert"), c.destructive, "Not saved", says, c)))
            .child(row().w_full().justify_end().gap(px(8.)).child(cancel).child(save))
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

    /// What can be done to a row besides opening and deleting it.
    fn deeds(&self, item: &Value, cx: &Context<Self>) -> Deeds {
        let id = item["id"].as_str().unwrap_or_default().to_string();
        let encoded = crate::net::encode(&id);
        let act = |label: &'static str, glyph: Glyph, method: &'static str, path: String, tell: fn(&Value) -> String| {
            let id = id.clone();
            Deed { label: label.into(), glyph, look: Look::Outline, waits: true, run: Rc::new(cx.listener(move |this, _: &ClickEvent, _, cx| this.run(id.clone(), method, path.clone(), None, tell, cx))) }
        };
        let check = |path: String, tell: fn(&Value) -> String| act("Check", i!("circle-check"), "POST", path, tell);
        match self.section.id {
            "mcp" => {
                let mut all = Vec::new();
                let auth = &item["authState"];
                if auth["kind"] == "oauth" {
                    all.push(if auth["state"] == "connected" {
                        act("Disconnect", i!("unplug"), "DELETE", format!("/api/mcp-servers/{encoded}/authorize"), |_| "Signed out.".into())
                    } else {
                        let id = id.clone();
                        Deed { label: "Connect".into(), glyph: i!("link"), look: Look::Primary, waits: false, run: Rc::new(cx.listener(move |this, _: &ClickEvent, _, cx| this.connect(id.clone(), cx))) }
                    });
                }
                if item["threadScoped"] != true {
                    let own = id.clone();
                    let tools = cx.listener(move |this, _: &ClickEvent, window, cx| {
                        let id = own.clone();
                        this.was = Some(own.clone());
                        this.catalog = Some((own.clone(), cx.new(|cx| crate::mcp::Catalog::new(id, window, cx))));
                        cx.notify();
                    });
                    all.push(Deed { label: TOOLS.into(), glyph: i!("wrench"), look: Look::Ghost, waits: false, run: Rc::new(tools) });
                    all.push(check(format!("/api/mcp-servers/{encoded}/check"), |v| match v["error"].as_str() {
                        Some(error) => error.into(),
                        None => format!("Connected in {}: {}, {}", ui::elapsed(v["ms"].as_i64().unwrap_or(0)), ui::plural(v["tools"].as_array().map_or(0, Vec::len), "tool"), ui::plural(v["prompts"].as_array().map_or(0, Vec::len), "prompt")),
                    }));
                }
                Deeds::Are(all)
            }
            "search" => Deeds::Are(vec![check(format!("/api/search-providers/{encoded}/check"), |v| v["error"].as_str().unwrap_or("It answered.").into())]),
            "agents" => {
                let status = fetch(STATUS, cx);
                // Which key it gets depends on the answer, and one that turned into another would be pressed for it.
                if status.is_none() && failed(STATUS, cx).is_none() {
                    return Deeds::Asking;
                }
                let found = status.as_ref().and_then(|v| v["agents"].as_array()?.iter().find(|a| a["agentId"] == *id).cloned()).unwrap_or_default();
                if found["installed"] == false && found["install"].is_string() {
                    return Deeds::Are(vec![act("Install", i!("download"), "POST", format!("/api/agents/{encoded}/install"), |_| "Installed.".into())]);
                }
                let ways = found["login"].as_array().filter(|ways| found["authenticated"] != true && !ways.is_empty());
                let Some(ways) = ways else {
                    return Deeds::Are(vec![act("Reset", i!("undo-2"), "POST", format!("/api/agents/{encoded}/reset"), |_| "Back to how it shipped.".into())]);
                };
                Deeds::SignIn(
                    ways.iter()
                        .map(|way| {
                            let (own, way) = (id.clone(), way.clone());
                            Deed { label: way["name"].as_str().unwrap_or("Sign in").to_string().into(), glyph: i!("user"), look: Look::Ghost, waits: false, run: Rc::new(cx.listener(move |this, _: &ClickEvent, window, cx| this.sign_in(own.clone(), &way, window, cx))) }
                        })
                        .collect(),
                )
            }
            _ => Deeds::Are(Vec::new()),
        }
    }

    /// The same as keys at the end of the row. The row is one stop of the Tab key, so its menu says them too.
    fn actions(id: &str, deeds: &Deeds, busy: bool, c: &Colors) -> Div {
        let line = row().gap(px(4.));
        match deeds {
            Deeds::Asking => line.child(ui::skeleton(SharedString::from(format!("act-{id}")), 58., 28., c)),
            Deeds::SignIn(ways) => {
                let ways = ways.clone();
                line.when(busy, |d| d.child(ui::spinner(14., c.muted_fg))).child(button(SharedString::from(format!("sign-in-{id}")), "Sign in").skip().max_w_full().look(Look::Ghost).trailing(i!("chevron-down")).menu(move |menu, _, _| ways.iter().fold(menu, |menu, way| menu.item(way.item(false)))))
            }
            Deeds::Are(all) => line.children(all.iter().map(|deed| {
                let run = deed.run.clone();
                button(SharedString::from(format!("{}-{id}", deed.label)), deed.label.clone()).skip().look(deed.look).busy(busy && deed.waits).on_click(move |e, window, cx| run(e, window, cx))
            })),
        }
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
            button("add", format!("New {}", section.one)).look(Look::Primary).dim(Dim::Md).glyph(i!("plus")).on_click(cx.listener(|this, _, window, cx| {
                this.was = Some(String::new());
                this.edit(json!({}), window, cx)
            }))
        });
        let head = ui::Head::new(section.title).glyph(section.glyph).lead(section.lead).actions(add).actions(sources).draw(c);
        let Some(value) = answer else {
            return match failed(section.path, cx) {
                Some(error) => col().child(head).child(ui::notice(i!("circle-alert"), c.destructive, "Couldn't load this list", error, c)).into_any_element(),
                None => col().child(head).child(ui::rows(c, coming::rows("record-coming", 6, crate::theme::fit(58., 63.), c))).into_any_element(),
            };
        };
        let status = (section.id == "agents").then(|| fetch(STATUS, cx)).flatten();
        let asking = section.id == "agents" && status.is_none() && failed(STATUS, cx).is_none();
        let items: Vec<&Value> = value.as_array().into_iter().flatten().filter(|v| section.id != "profiles" || v["virtual"] != true).collect();
        if items.is_empty() {
            return col().child(head).child(ui::card(c).child(ui::empty(section.glyph, format!("No {}s yet", section.one), "Make the first one with the button above.", c))).into_any_element();
        }
        let figures = (section.id == "profiles").then(|| {
            let models: usize = items.iter().map(|p| p["models"].as_array().map_or(0, Vec::len)).sum();
            let bare = items.iter().filter(|p| !has_key(p) && !p["baseUrl"].as_str().is_none_or(str::is_empty)).count();
            ui::stats(vec![("Profiles", items.len().to_string()), ("Models", models.to_string()), ("Without a key", bare.to_string())], c).mb(px(32.))
        });
        let needle = self.query.as_ref().map(|q| q.read(cx).value().trim().to_lowercase()).unwrap_or_default();
        let search = self.query.as_ref().filter(|_| items.len() > 5 || !needle.is_empty()).map(|q| div().mb(px(14.)).max_w(px(360.)).child(Input::new(q).cleanable(true)));
        let items = items.into_iter().filter(|item| needle.is_empty() || format!("{} {}", item[section.name].as_str().unwrap_or_default(), self.detail(item, cx)).to_lowercase().contains(&needle));
        // Under headings or not, it is one list to the keyboard.
        let groups = if section.id == "mcp" { crate::config::server_groups(items) } else { vec![(String::new(), items.collect())] };
        let parts: Vec<(String, usize)> = groups.iter().map(|(title, of)| (title.clone(), of.len())).collect();
        let lines: Vec<Row> = groups
            .into_iter()
            .flat_map(|(_, of)| of)
            .map(|item| {
                let id = item["id"].as_str().unwrap_or_default().to_string();
                let fixed = item["builtin"] == true || item["type"] == "builtin";
                let opens = !fixed || section.id == "personas";
                let deletes = section.deletes && !(fixed && matches!(section.id, "tags" | "personas"));
                let (row_open, row_drop) = (item.clone(), item.clone());
                let open: Act = Rc::new(cx.listener(move |this, _: &ClickEvent, window, cx| this.open(row_open.clone(), window, cx)));
                let drop: Act = Rc::new(cx.listener(move |this, _: &ClickEvent, window, cx| this.remove(&row_drop, window, cx)));
                let (deeds, busy) = (self.deeds(item, cx), self.busy.contains(&id));
                let (press, by_key) = (open.clone(), open.clone());
                let at_corner = drop.clone();
                // One that cannot be changed shows what it offers, if it offers anything.
                let instead = deeds.all().iter().find(|d| !opens && &*d.label == TOOLS).map(|d| d.run.clone());
                let name = item[section.name].as_str().unwrap_or("Untitled").to_string();
                let is_profile = section.id == "profiles";
                let profile_badges = is_profile.then(|| {
                    let disabled = item["disabled"] == true;
                    let hidden = item["hidden"] == true;
                    let keyed = has_key(item);
                    let usage_kind = item["usage"]["kind"].as_str().filter(|k| !k.is_empty() && *k != "none").map(|k| k.to_string());
                    (disabled, hidden, keyed, usage_kind)
                });
                let profile_meta = is_profile.then(|| {
                    let host = match item["baseUrl"].as_str().filter(|s| !s.is_empty()) {
                        Some(url) => crate::net::host_of(url),
                        None => "The agent's own sign-in".into(),
                    };
                    let default_model = item["defaultModel"].as_str().filter(|s| !s.is_empty()).map(str::to_string);
                    let mut chat = 0usize;
                    let mut decision = 0usize;
                    let mut completion = 0usize;
                    let mut transcription = 0usize;
                    for m in item["models"].as_array().into_iter().flatten() {
                        match m["kind"].as_str() {
                            Some("decision") => decision += 1,
                            Some("completion") => completion += 1,
                            Some("transcription") => transcription += 1,
                            _ => chat += 1,
                        }
                    }
                    let mut kinds = Vec::new();
                    if chat > 0 {
                        kinds.push(format!("{chat} chat"));
                    }
                    if decision > 0 {
                        kinds.push(format!("{decision} decision"));
                    }
                    if completion > 0 {
                        kinds.push(format!("{completion} completion"));
                    }
                    if transcription > 0 {
                        kinds.push(format!("{transcription} transcription"));
                    }
                    if kinds.is_empty() {
                        kinds.push("0 models".into());
                    }
                    let known_agents = store(cx).read(cx).agents.clone();
                    let agents: Vec<(String, String)> = item["agents"]
                        .as_object()
                        .into_iter()
                        .flat_map(|m| m.keys())
                        .map(|aid| match known_agents.iter().find(|a| a.id == *aid) {
                            Some(a) => (a.name.clone(), a.icon.clone()),
                            None => (aid.clone(), String::new()),
                        })
                        .collect();
                    (host, default_model, kinds, agents)
                });
                let mark = if section.id == "projects" {
                    ui::project_mark(&name, item["logoUrl"].as_str().unwrap_or_default(), 24., cx)
                } else if is_profile {
                    ui::project_mark(&name, item["logoUrl"].as_str().unwrap_or_default(), 28., cx)
                } else if section.id == "agents" {
                    ui::agent_mark(item["icon"].as_str().unwrap_or_default(), 20., c.foreground)
                } else if section.id == "mcp" {
                    crate::config::server_mark(item, 24., 14., 10., cx).into_any_element()
                } else {
                    ui::icon(section.glyph, 18., c.muted_fg).into_any_element()
                };
                let state = status.as_ref().and_then(|v| v["agents"].as_array()?.iter().find(|a| a["agentId"] == *id).cloned());
                let said = self.said.get(&id).cloned();
                let keys = Self::actions(&id, &deeds, busy, c);
                let el = col()
                    .id(SharedString::from(format!("row-{id}")))
                    .role(Role::Button)
                    .aria_label(name.clone())
                    .group("record")
                    .w_full()
                    .px(px(if ui::narrow() { 12. } else { 16. }))
                    .py(crate::theme::fit(10., 12.))
                    .gap(px(6.))
                    .when(opens, |d| d.cursor_pointer().hover(|s| s.bg(c.hover)).on_click(move |e, window, cx| press(e, window, cx)))
                    .when(opens || deletes || !deeds.all().is_empty(), |d| {
                        d.context(move |menu, _, _| {
                            let (open, drop) = (by_key.clone(), drop.clone());
                            let menu = if opens { menu.item(Item::new("Open").glyph(i!("pencil")).on_click(move |e, window, cx| open(e, window, cx))) } else { menu };
                            let menu = deeds.all().iter().fold(menu, |menu, deed| menu.item(deed.item(busy)));
                            if deletes { menu.separator().item(Item::new("Delete").glyph(i!("trash")).danger().on_click(move |e, window, cx| drop(e, window, cx))) } else { menu }
                        })
                    })
                    .child(
                        row()
                            .gap(px(12.))
                            .child(mark)
                            .child(
                                col()
                                    .flex_1()
                                    .min_w_0()
                                    .gap(px(3.))
                                    .child(
                                        row()
                                            .flex_wrap()
                                            .gap(px(6.))
                                            .child(div().truncate().text_size(crate::theme::fit(13.5, 14.)).font_weight(FontWeight::MEDIUM).child(name))
                                            .when(fixed, |d| d.child(ui::badge("Built in", c.muted, c.muted_fg)))
                                            .when_some(profile_badges, |d, (disabled, hidden, keyed, usage_kind)| {
                                                d.when(disabled, |d| d.child(ui::state("Disabled", c.destructive)))
                                                    .when(!disabled && hidden, |d| d.child(ui::badge("Hidden", c.muted, c.muted_fg)))
                                                    .child(ui::state(if keyed { "Key set" } else { "No key" }, if keyed { c.success } else { c.warning }))
                                                    .when_some(usage_kind, |d, kind| d.child(ui::badge(format!("Usage: {kind}"), c.tint.opacity(0.12), c.tint)))
                                            })
                                            .when_some(state, |d, s| {
                                                let (text, tone) = if s["installed"] == false {
                                                    ("Not installed".to_string(), c.warning)
                                                } else if s["authenticated"] == false && s["login"].as_array().is_some_and(|l| !l.is_empty()) {
                                                    ("Signed out".to_string(), c.warning)
                                                } else {
                                                    (s["agent"]["version"].as_str().map_or("Installed".into(), |v| format!("v{v}")), c.success)
                                                };
                                                d.child(ui::state(text, tone))
                                            })
                                            .when(asking, |d| d.child(ui::skeleton(SharedString::from(format!("state-{id}")), 64., 20., c))),
                                    )
                                    .when_some(profile_meta, |d, (host, default_model, kinds, agents)| {
                                        let extra = agents.len().saturating_sub(4);
                                        d.child(
                                            row()
                                                .flex_wrap()
                                                .gap(px(6.))
                                                .child(div().truncate().text_size(px(12.5)).text_color(c.muted_fg).child(host))
                                                .when_some(default_model, |d, model| d.child(div().text_size(px(12.5)).text_color(c.muted_fg).child(format!("· default: {model}"))))
                                                .children(kinds.into_iter().map(|k| ui::chip(k, c)))
                                                .children(agents.into_iter().take(4).map(|(aname, aicon)| {
                                                    row()
                                                        .h(px(20.))
                                                        .px(px(6.))
                                                        .gap(px(4.))
                                                        .rounded(px(6.))
                                                        .border_1()
                                                        .border_color(c.rim)
                                                        .bg(c.well)
                                                        .child(ui::agent_mark(&aicon, 12., c.muted_fg))
                                                        .child(div().text_size(px(11.5)).text_color(c.muted_fg).child(aname))
                                                }))
                                                .when(extra > 0, |d| d.child(ui::chip(format!("+{extra}"), c))),
                                        )
                                    })
                                    .when(!is_profile, |d| d.child(div().truncate().text_size(px(13.)).text_color(c.muted_fg).child(self.detail(item, cx)))),
                            )
                            .child(keys)
                            .when(deletes, |d| {
                                d.child(
                                    div().opacity(ui::resting()).group_hover("record", |s| s.opacity(1.)).child(
                                        key(SharedString::from(format!("drop-{id}")), i!("trash"), "Delete").skip().on_click(move |e, window, cx| at_corner(e, window, cx)),
                                    ),
                                )
                            }),
                    )
                    .when_some(said, |d, (ok, text)| d.child(div().pl(px(30.)).text_size(px(12.5)).text_color(if ok { c.success } else { c.destructive }).child(text)));
                let line = rows::row(id, el);
                match instead {
                    Some(run) => line.opens(move |window, cx| run(&ClickEvent::default(), window, cx)),
                    None => line,
                }
            })
            .collect();
        let (none, look) = (lines.is_empty(), *c);
        col().child(head).children(figures).children(search).child(if none { ui::empty(i!("search"), "Nothing matches", "Try another word.", c).into_any_element() } else { rows::list("records", lines, move |lines| {
            let mut lines = lines.into_iter();
            col().w_full().gap(px(24.)).children(parts.into_iter().map(move |(title, count)| {
                let body = ui::rows(&look, lines.by_ref().take(count).collect());
                if title.is_empty() { body } else { ui::section(format!("{title} \u{b7} {count}"), &look).child(body) }
            }))
        }).from(self.was.clone()).into_any_element() }).into_any_element()
    }
}

impl Render for Records {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        if self.deep() {
            self.way = -1.;
        }
        if let Some((id, catalog)) = &self.catalog {
            let name = fetch(self.section.path, cx).and_then(|v| v.as_array()?.iter().find(|s| s["id"] == **id).and_then(|s| s["name"].as_str().map(str::to_string))).unwrap_or_default();
            let head = ui::Head::new(name).back("back-from-tools", cx.listener(|this, _: &ClickEvent, _, cx| {
                this.catalog = None;
                cx.notify();
            })).draw(&c).mb(px(8.));
            return ui::arrive("catalog", 1., col().relative().w_full().gap(px(14.)).child(head).child(catalog.clone())).into_any_element();
        }
        match (&self.form, &self.browsing) {
            (Some(form), _) => ui::arrive("form", if self.made.is_some() { 0. } else { 1. }, div().relative().w_full().child(self.form_view(form, &c, cx))).into_any_element(),
            (_, Some((source, query))) => ui::arrive("browse", 1., div().relative().w_full().child(self.browser(*source, query, &c, cx))).into_any_element(),
            _ => ui::arrive("list", self.way, div().relative().w_full().child(self.list_view(&c, cx))).into_any_element(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn every_field_stands_in_one_part_of_its_form() {
        for section in SECTIONS {
            let mut laid: Vec<&str> = parts(section).iter().flat_map(|p| p.fields.clone()).collect();
            let mut fields: Vec<&str> = section.fields.iter().map(|f| f.key).collect();
            laid.sort_unstable();
            fields.sort_unstable();
            assert_eq!(laid, fields, "{}", section.id);
        }
    }

    #[test]
    fn pairs_round_trip_in_both_shapes() {
        let env = json!({"A": "1", "B": "x=y"});
        assert_eq!(from_text(Kind::Env, &to_text(Kind::Env, &env)).unwrap(), env);
        let headers = json!([{"name": "Authorization", "value": "Bearer a:b"}]);
        assert_eq!(from_text(Kind::Headers, &to_text(Kind::Headers, &headers)).unwrap(), headers);
        assert!(from_text(Kind::Env, "NOPE").is_err());
    }

    #[test]
    fn a_folder_is_kept_without_the_slash_it_was_picked_with() {
        let kept = |text: &str| from_text(Kind::Folder, text).unwrap();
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
