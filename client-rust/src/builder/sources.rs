//! What a field that is chosen can be: the profiles, agents, servers, tools, signals and events
//! the server has, and the steps of the signal itself.

use super::{
    chooser::Opt,
    completion,
    model::{list, text},
    state::{Builder, CATALOG, META, SERVERS, rows},
    values::Ctx,
};
use crate::{
    i,
    pages::{failed, fetch},
    store::store,
    theme::colors,
    ui::{self, icon},
    wire::{Agent, Modes, Profile, read},
};
use gpui_kit::*;
use serde_json::Value;
use std::rc::Rc;

const PERSONAS: &str = "/api/personas";

/// What can be chosen, and what to say when that is nothing.
#[derive(Default)]
pub struct Found {
    pub all: Vec<Opt>,
    pub none: String,
    /// The server has not said all of it yet, and this looks again.
    pub coming: Option<Again>,
}

pub type Again = Rc<dyn Fn(&App) -> Found>;

pub fn agent_mark(agent: Option<&Agent>, size: f32, cx: &App) -> AnyElement {
    let c = colors(cx);
    match agent.map(|a| a.icon.as_str()) {
        Some("app") => icon(i!("daedalus"), size, c.primary).into_any_element(),
        mark => ui::picture(mark.unwrap_or_default(), size, false, cx, || icon(i!("bot"), size, c.muted_fg).into_any_element()),
    }
}

/// A profile's logo, or the mark of the agent it runs.
pub fn profile_mark(profile: &str, agent: &str, size: f32, cx: &App) -> AnyElement {
    let shared = store(cx);
    let store = shared.read(cx);
    let logo = store.profile(profile).map(|p| p.logo_url.clone()).unwrap_or_default();
    ui::picture(&logo, size, true, cx, || agent_mark(store.agent(agent), size, cx))
}

pub fn chats(profile: &Profile) -> Vec<&crate::wire::Model> {
    profile.models.iter().filter(|m| matches!(m.kind.as_str(), "" | "chat")).collect()
}
pub fn serves_chat(p: &Profile) -> bool {
    p.models.is_empty() || !chats(p).is_empty()
}

/// The agents whose program is not on the server.
pub fn missing(cx: &App) -> Vec<String> {
    fetch("/api/agents/status", cx).map(|v| list(&v, "agents").iter().filter(|a| a["installed"] == false).map(|a| text(a, "agentId").to_string()).collect()).unwrap_or_default()
}

fn fixed(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).filter(|s| !s.starts_with('=')).unwrap_or_default().to_string()
}

/// A server's row by its id or its name, the way a run looks for it.
pub fn server_row(name: &str, cx: &App) -> Option<Value> {
    let all = fetch(SERVERS, cx)?;
    rows(&all).iter().find(|s| s["id"] == name).or_else(|| rows(&all).iter().find(|s| s["name"] == name)).cloned()
}

/// A tool of a server, as far as it is known: the tools there are, the one that is meant, and what
/// stands in the way.
#[derive(Default)]
pub struct Tool {
    pub name: String,
    pub all: Vec<Value>,
    pub info: Option<Value>,
    pub loading: bool,
    pub problem: Option<String>,
}

pub fn tool(server: Option<&Value>, tool: Option<&Value>, settings: &Value, cx: &App) -> Tool {
    let null = Value::Null;
    let server = match completion::resolve(server.unwrap_or(&null), settings) {
        Ok(s) => s,
        Err(why) => return Tool { problem: Some(format!("Can't resolve the MCP server: {why}.")), ..Default::default() },
    };
    let builtin = fetch(META, cx).and_then(|m| list(&m, "builtinMcp").iter().find(|s| s["name"] == *server).cloned());
    let (all, loading, trouble) = match &builtin {
        Some(b) => (list(b, "tools").to_vec(), false, None),
        None => match server_row(&server, cx) {
            None if fetch(SERVERS, cx).is_none() => {
                let broken = failed(SERVERS, cx).is_some();
                (Vec::new(), !broken, broken.then(|| "Could not read the list of MCP servers.".to_string()))
            }
            None => return Tool { problem: Some(format!("No MCP server named \"{server}\".")), ..Default::default() },
            Some(row) => {
                let path = format!("/api/mcp-servers/{}/catalog", crate::net::encode(text(&row, "id")));
                match fetch(&path, cx) {
                    Some(v) if v["ok"] == false => (Vec::new(), false, Some("Could not reach the MCP server to read the tool's schema.".to_string())),
                    Some(v) => (list(&v, "tools").to_vec(), false, None),
                    None => {
                        let broken = failed(&path, cx).is_some();
                        (Vec::new(), !broken, broken.then(|| "Could not reach the MCP server to read the tool's schema.".to_string()))
                    }
                }
            }
        },
    };
    let (name, unknown) = match completion::resolve(tool.unwrap_or(&null), settings) {
        Ok(t) => (t, None),
        Err(why) => (String::new(), Some(format!("Can't resolve the tool: {why}."))),
    };
    let info = all.iter().find(|t| t["name"] == *name).filter(|_| !name.is_empty()).cloned();
    let problem = trouble.or(unknown).or_else(|| (!loading && info.is_none()).then(|| format!("\"{server}\" has no tool \"{name}\".")));
    Tool { name, all, info, loading, problem }
}

/// The modes any profile of an agent has told of, its own default first.
fn modes(agent: &str, cx: &App) -> Vec<Opt> {
    let shared = store(cx);
    let store = shared.read(cx);
    let ids = std::iter::once(format!("default:{agent}")).chain(store.profiles.iter().map(|p| p.id.clone()));
    ids.filter_map(|p| store.told(&p, agent))
        .map(|v| read::<Modes>(&v["modes"]))
        .find(|m| !m.available_modes.is_empty())
        .map(|m| m.available_modes.into_iter().map(|m| Opt::new(m.id, m.name, m.description.unwrap_or_default())).collect())
        .unwrap_or_default()
}

/// `on` is the value of the field these depend on.
pub fn options(source: &str, on: Option<&Value>, ctx: &Ctx, cx: &App) -> Found {
    let out = |path: &str| fetch(path, cx).is_none() && failed(path, cx).is_none();
    let coming = match source {
        "personas" => out(PERSONAS),
        "mcpServers" => out(META) || out(SERVERS),
        "mcpTools" => tool(on, None, &ctx.env.settings, cx).loading,
        "workflows" | "signals" | "resources" | "events" => out(CATALOG),
        _ => false,
    };
    let coming = coming.then(|| -> Again {
        let (source, on, ctx) = (source.to_string(), on.cloned(), ctx.clone());
        Rc::new(move |cx: &App| options(&source, on.as_ref(), &ctx, cx))
    });
    Found { coming, ..known(source, on, ctx, cx) }
}

/// The same, as far as the server has said.
fn known(source: &str, on: Option<&Value>, ctx: &Ctx, cx: &App) -> Found {
    let shared = store(cx);
    let all = |all: Vec<Opt>| Found { all, ..Default::default() };
    match source {
        "profiles" => {
            let agent = fixed(on);
            let store = shared.read(cx);
            let made = store.profiles.iter().map(|p| {
                let listed = !p.hidden && !p.disabled && serves_chat(p) && (agent.is_empty() || p.agents.contains_key(&agent));
                let owner = if p.is_virtual { p.id.trim_start_matches("default:").to_string() } else { agent.clone() };
                let name = if p.is_virtual && agent.is_empty() { format!("Default \u{b7} {}", store.agent(&owner).map_or(owner.clone(), |a| a.name.clone())) } else { p.name.clone() };
                let says = match (listed, p.disabled, p.hidden, p.is_virtual) {
                    (false, true, ..) => "Disabled",
                    (false, _, true, _) => "Hidden",
                    (true, .., true) => "No credentials: the agent's own login",
                    (true, .., false) => &p.default_model,
                    _ => "",
                };
                let id = p.id.clone();
                Opt { unlisted: !listed, ..Opt::new(&p.id, name, says) }.mark(move |_, cx| profile_mark(&id, &owner, 16., cx))
            });
            all(made.collect())
        }
        "agents" => {
            let gone = missing(cx);
            all(shared
                .read(cx)
                .agents
                .iter()
                .map(|a| {
                    let agent = a.clone();
                    Opt::new(&a.id, &a.name, if gone.contains(&a.id) { "Not installed" } else { "" }).mark(move |_, cx| agent_mark(Some(&agent), 16., cx))
                })
                .collect())
        }
        "personas" => all(fetch(PERSONAS, cx).map(|v| rows(&v).iter().map(|p| Opt::new(text(p, "id"), text(p, "name"), text(p, "description"))).collect()).unwrap_or_default()),
        "agentModes" => {
            let agent = fixed(on);
            if agent.is_empty() {
                return Found { none: "Pick an Agent first, or type a mode id.".into(), ..Default::default() };
            }
            Found { all: modes(&agent, cx), none: "This agent's modes are not known yet: start a thread with it once, or type a mode id.".into(), ..Default::default() }
        }
        "mcpServers" => {
            let builtin = fetch(META, cx).map(|m| list(&m, "builtinMcp").iter().map(|s| Opt::new(text(s, "name"), text(s, "name"), text(s, "description"))).collect::<Vec<_>>()).unwrap_or_default();
            let own = fetch(SERVERS, cx).map(|v| {
                rows(&v)
                    .iter()
                    .map(|s| {
                        let says = match text(s, "type") {
                            "builtin" => "built-in".to_string(),
                            "http" => text(s, "url").to_string(),
                            _ => std::iter::once(text(s, "command")).chain(list(s, "args").iter().filter_map(Value::as_str)).collect::<Vec<_>>().join(" "),
                        };
                        let (logo, web) = (text(s, "logoUrl").to_string(), s["type"] == "http");
                        Opt::new(text(s, "name"), text(s, "name"), says).alias(text(s, "id")).mark(move |_, cx| ui::picture(&logo, 16., true, cx, || icon(if web { i!("globe") } else { i!("terminal") }, 15., colors(cx).muted_fg).into_any_element()))
                    })
                    .collect::<Vec<_>>()
            });
            Found { all: builtin.into_iter().chain(own.unwrap_or_default()).collect(), none: "Add MCP servers in Settings > MCP servers, or type a name.".into(), ..Default::default() }
        }
        "mcpTools" => {
            let t = tool(on, None, &ctx.env.settings, cx);
            let made: Vec<Opt> = t.all.iter().map(|t| Opt::new(text(t, "name"), text(t, "name"), text(t, "description"))).collect();
            // That no tool is chosen yet is not something in the way of choosing one.
            let none = t.problem.filter(|p| !p.starts_with("Can't resolve the tool")).unwrap_or_default();
            Found { all: made, none, ..Default::default() }
        }
        "workflows" | "signals" | "resources" | "events" => {
            let Some(d) = fetch(CATALOG, cx) else { return Found::default() };
            all(match source {
                "resources" => list(&d, "resources").iter().map(|r| Opt::new(text(r, "name"), text(r, "name"), r["description"].as_str().map(str::to_string).unwrap_or_else(|| format!("capacity {}", r["capacity"])))).collect(),
                "events" => events(&d, cx),
                _ => list(&d, "signals").iter().map(|w| Opt::new(text(w, "slug"), text(w, "name"), format!("{}{}", text(w, "slug"), if w["published"] == true { "" } else { " \u{b7} not published" })).alias(text(w, "id"))).collect(),
            })
        }
        "nodes" => all(completion::node_options(&ctx.env.nodes, ctx.own.as_deref()).into_iter().map(|(id, name, kind)| Opt::new(id, name, kind)).collect()),
        "statePaths" => all(ctx.env.state_paths.iter().map(|p| Opt::new(p, p, "assigned by a Set state step")).collect()),
        _ => Found::default(),
    }
}

fn events(catalog: &Rc<Value>, cx: &App) -> Vec<Opt> {
    let meta = fetch(META, cx);
    list(catalog, "events")
        .iter()
        .map(|e| {
            let (name, says) = (text(e, "name"), text(e, "description"));
            // One that is claimed reaches one signal; the system's own cannot be sent by a step.
            let def = meta.as_ref().and_then(|m| list(m, "eventDefs").iter().find(|d| d["name"] == name));
            let note = def.map(|d| [(d["delivery"] == "claim").then_some("one handler"), (d["owner"] == "system").then_some("platform")].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ")).unwrap_or_default();
            Opt::new(name, name, if note.is_empty() { says.to_string() } else { format!("{says} ({note})") })
        })
        .collect()
}

/// The events this signal sends to itself: what its steps raise, and what its agents may report.
pub fn own_events(def: &Value) -> Vec<Opt> {
    let mut out = Vec::new();
    for n in super::model::nodes(def) {
        let name = n["name"].as_str().unwrap_or(text(n, "id"));
        let event = text(&n["config"], "event");
        if n["type"] == "raise" && !event.is_empty() {
            out.push(Opt::new(event, event, format!("raised by {name}")).group("This workflow"));
        }
        if n["type"] == "agent.reply" {
            for e in list(&n["config"], "events").iter().filter(|e| !text(e, "name").is_empty()) {
                let full = format!("agent.{}", text(e, "name"));
                out.push(Opt::new(&full, &full, e["description"].as_str().map(str::to_string).unwrap_or_else(|| format!("agent event of {name}"))).group("Agent events"));
            }
        }
    }
    out
}

/// What the step at the other end of a signal reads from its input, when it is another signal.
pub fn signal_input(slug: &str, builder: &Entity<Builder>, cx: &App) -> Result<Option<Vec<String>>, ()> {
    let own = builder.read(cx).signal();
    if own["slug"] == slug || own["id"] == slug {
        return Ok(Some(completion::input_keys(builder.read(cx).def())));
    }
    let id = fetch(CATALOG, cx).and_then(|d| list(&d, "signals").iter().find(|w| w["slug"] == slug || w["id"] == slug).map(|w| text(w, "id").to_string()));
    let path = format!("/api/signals/{}", crate::net::encode(id.as_deref().unwrap_or(slug)));
    match fetch(&path, cx) {
        Some(v) => Ok(Some(completion::input_keys(&v["signal"]["draft"]))),
        None if failed(&path, cx).is_some() => Err(()),
        None => Ok(None),
    }
}
