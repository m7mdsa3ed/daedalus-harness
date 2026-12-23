//! Every setting of the runtime, read from `DAEDALUS_AGENT_*`.
//!
//! The harness writes these from a profile at spawn; the command line writes
//! the same ones from its config file (`config.rs`). An empty value and the
//! literal `null` both mean unset: the first is a pruned key, the second what
//! the harness's unquoted JSON placeholders resolve to.

use crate::util::{Json, home_dir};
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Effort {
    None,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

impl Effort {
    pub const ALL: [Effort; 7] =
        [Self::None, Self::Minimal, Self::Low, Self::Medium, Self::High, Self::Xhigh, Self::Max];

    pub fn id(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Minimal => "minimal",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::None => "None",
            Self::Minimal => "Minimal",
            Self::Low => "Low",
            Self::Medium => "Medium",
            Self::High => "High",
            Self::Xhigh => "Extra high",
            Self::Max => "Max",
        }
    }
    pub fn parse(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|e| e.id() == id)
    }
}

/// The wire the endpoint speaks.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Protocol {
    OpenAi,
    Anthropic,
}

/// How this process hands work to another worker. Said by whoever spawned it,
/// never inferred from the MCP servers it was given: that would hand a
/// workflow step a `task` tool of its own, and make a tree of a one-level rule.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Subagents {
    /// A harness thread: the `agents` MCP server does it.
    Harness,
    /// A workflow step or an ask's child: it may not.
    Off,
    /// Standalone: the in-process loop is all there is.
    Local,
}

/// A named helper model a subagent may run on. An empty `model` is an
/// unassigned role, which means the session's own.
#[derive(Clone, Debug)]
pub struct ModelRole {
    pub id: String,
    pub label: String,
    pub description: String,
    pub model: String,
}

#[derive(Clone, Debug)]
pub struct AgentEnv {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub protocol: Protocol,
    pub model: String,
    pub small_model: String,
    pub effort: Option<Effort>,
    /// The window of the model spawned on, and of any the map does not name.
    pub context_window: Option<u64>,
    pub max_output_tokens: Option<u64>,
    /// Context window and output cap by model id: the model is a live setting,
    /// so the two figures above stop being true once it is changed.
    pub model_windows: HashMap<String, (u64, u64)>,
    pub model_modalities: HashMap<String, Vec<String>>,
    pub model_roles: Vec<ModelRole>,
    pub models: Vec<String>,
    pub persona_file: Option<PathBuf>,
    pub project_instructions: bool,
    pub prompt_cache_key: bool,
    pub hold_on_error: bool,
    pub auto_title: bool,
    pub code_mode: bool,
    pub subagents: Subagents,
    pub goal_max_iterations: u32,
    pub background_shell: bool,
    pub background_wake: bool,
    /// Whether the client is told of its jobs between turns. A harness is, and
    /// so is the terminal UI; an editor would not know what it was hearing.
    pub background_told: bool,
    pub home: PathBuf,
}

impl AgentEnv {
    pub fn from_process() -> Self {
        Self::read(&process_vars())
    }

    pub fn read(vars: &HashMap<String, String>) -> Self {
        let get = |key: &str| {
            vars.get(&format!("DAEDALUS_AGENT_{key}")).map(String::as_str).filter(|v| !v.is_empty() && *v != "null")
        };
        let positive = |key: &str| {
            get(key).and_then(|v| v.trim().parse::<f64>().ok()).filter(|n| n.is_finite() && *n > 0.0).map(|n| n as u64)
        };
        let word = |key: &str| get(key).unwrap_or_default().to_lowercase();
        let on = |key: &str| !matches!(word(key).as_str(), "0" | "false" | "off");
        let json = |key: &str| get(key).and_then(|v| serde_json::from_str::<Value>(v).ok());

        let model = get("MODEL").unwrap_or_default().to_string();
        let windows = json("MODEL_WINDOWS").unwrap_or_default();
        Self {
            api_key: get("API_KEY").map(Into::into),
            base_url: get("BASE_URL").map(Into::into),
            protocol: if get("PROTOCOL") == Some("anthropic") { Protocol::Anthropic } else { Protocol::OpenAi },
            small_model: get("SMALL_MODEL").map_or_else(|| model.clone(), Into::into),
            model,
            effort: get("EFFORT").and_then(Effort::parse),
            context_window: positive("CONTEXT_WINDOW"),
            max_output_tokens: positive("MAX_OUTPUT_TOKENS"),
            model_windows: read_windows(&windows),
            model_modalities: read_modalities(&windows),
            model_roles: read_roles(&json("MODEL_ROLES").unwrap_or_default()),
            models: get("MODELS").map(read_models).unwrap_or_default(),
            persona_file: get("PERSONA_FILE").map(Into::into),
            project_instructions: on("PROJECT_INSTRUCTIONS"),
            prompt_cache_key: on("PROMPT_CACHE_KEY"),
            hold_on_error: on("HOLD_ON_ERROR"),
            auto_title: on("TITLES"),
            code_mode: matches!(word("CODE_MODE").as_str(), "1" | "true" | "on"),
            subagents: match get("SUBAGENTS") {
                Some("harness") => Subagents::Harness,
                Some("off") => Subagents::Off,
                _ => Subagents::Local,
            },
            goal_max_iterations: get("GOAL_MAX_ITERATIONS")
                .and_then(|v| v.trim().parse::<f64>().ok())
                .filter(|n| n.is_finite() && *n >= 0.0)
                .map_or(25, |n| n as u32),
            background_shell: on("BACKGROUND_SHELL"),
            background_wake: on("BACKGROUND_WAKE"),
            background_told: get("SUBAGENTS") == Some("harness"),
            home: get("HOME").map_or_else(|| home_dir().join(".daedalus-agent"), Into::into),
        }
    }
}

/// The environment, less what is not text: `vars()` panics on that.
pub fn process_vars() -> HashMap<String, String> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

/* A malformed table is an absent one, and a malformed row a dropped one: a
   gauge or a role is not worth failing a spawn over. */

fn read_windows(raw: &Value) -> HashMap<String, (u64, u64)> {
    let mut out = HashMap::new();
    for (id, entry) in raw.as_object().into_iter().flatten() {
        let size = |i: usize| entry.get(i).and_then(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0);
        if let Some(context) = size(0) {
            out.insert(id.clone(), (context as u64, size(1).unwrap_or(0.0) as u64));
        }
    }
    out
}

fn read_modalities(raw: &Value) -> HashMap<String, Vec<String>> {
    let mut out = HashMap::new();
    for (id, entry) in raw.as_object().into_iter().flatten() {
        if let Some(list) = entry.get(2).and_then(Value::as_array) {
            out.insert(id.clone(), list.iter().filter_map(Value::as_str).map(Into::into).collect());
        }
    }
    out
}

fn read_roles(raw: &Value) -> Vec<ModelRole> {
    raw.as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let id = entry.text("id").filter(|id| !id.is_empty())?;
            Some(ModelRole {
                id: id.into(),
                label: entry.text("label").filter(|l| !l.is_empty()).unwrap_or(id).into(),
                description: entry.text("description").unwrap_or_default().into(),
                model: entry.text("model").unwrap_or_default().into(),
            })
        })
        .collect()
}

/// A JSON array of ids, or a comma list for an env somebody typed.
fn read_models(raw: &str) -> Vec<String> {
    let items: Vec<String> = if raw.trim_start().starts_with('[') {
        let parsed: Value = serde_json::from_str(raw).unwrap_or_default();
        parsed.as_array().into_iter().flatten().filter_map(Value::as_str).map(Into::into).collect()
    } else {
        raw.split(',').map(Into::into).collect()
    };
    items.iter().map(|m| m.trim().to_string()).filter(|m| !m.is_empty()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(pairs: &[(&str, &str)]) -> AgentEnv {
        AgentEnv::read(&pairs.iter().map(|(k, v)| (format!("DAEDALUS_AGENT_{k}"), v.to_string())).collect())
    }

    #[test]
    fn null_and_empty_are_unset() {
        let env = read(&[("MODEL", "m"), ("CONTEXT_WINDOW", "null"), ("SMALL_MODEL", ""), ("EFFORT", "loud")]);
        assert_eq!(env.context_window, None);
        assert_eq!(env.small_model, "m");
        assert_eq!(env.effort, None);
        assert!(env.hold_on_error && env.auto_title && !env.code_mode);
    }

    #[test]
    fn tables_drop_what_they_cannot_read() {
        let env = read(&[
            ("MODEL_WINDOWS", r#"{"a":[1000,50,["text","image"]],"b":["x"],"c":[2000]}"#),
            ("MODEL_ROLES", r#"[{"id":"advisor"},{"label":"no id"},3]"#),
            ("MODELS", "x, y ,"),
        ]);
        assert_eq!(env.model_windows.get("a"), Some(&(1000, 50)));
        assert_eq!(env.model_windows.get("c"), Some(&(2000, 0)));
        assert!(!env.model_windows.contains_key("b"));
        assert_eq!(env.model_modalities["a"], ["text", "image"]);
        assert_eq!(env.model_roles.len(), 1);
        assert_eq!(env.model_roles[0].label, "advisor");
        assert_eq!(env.models, ["x", "y"]);
    }

    #[test]
    fn a_goal_that_is_not_a_number_gets_the_default() {
        assert_eq!(read(&[("GOAL_MAX_ITERATIONS", "0")]).goal_max_iterations, 0);
        assert_eq!(read(&[("GOAL_MAX_ITERATIONS", "x")]).goal_max_iterations, 25);
    }
}
