//! Where the command line gets its provider from, without the harness.
//!
//! A provider (the built-in one, overlaid by `~/.daedalus-agent/config.json`)
//! is turned into the same `DAEDALUS_AGENT_*` env the harness writes, so there
//! is one reader of every setting. Lowest first: the built-in provider, the
//! file, the real environment, the command line.

use crate::util::{Json, home_dir};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// `agent/src/cli-config.ts`'s built-in provider (`scripts/assets.mjs`).
const BUILTIN: &str = include_str!("../assets/providers.json");

pub struct Config {
    pub provider: String,
    pub providers: Map<String, Value>,
}

#[derive(Clone)]
pub struct Provider {
    pub name: String,
    pub base_url: String,
    pub api_key: Option<String>,
    pub api_key_env: Option<String>,
    pub protocol: String,
    pub default_model: String,
    pub small_model: Option<String>,
    /// Model id to `[context, output, modalities]`, in the order offered.
    pub models: Map<String, Value>,
}

pub fn home(vars: &HashMap<String, String>) -> PathBuf {
    match vars.get("DAEDALUS_AGENT_HOME").filter(|h| !h.is_empty()) {
        Some(home) => home.into(),
        None => home_dir().join(".daedalus-agent"),
    }
}

/// The built-in config with the file laid over it. A provider that is also
/// built in is merged field by field, so a file holding only its key keeps
/// every model; `models` replaces, because a list someone wrote is the list
/// they want. An unreadable file is an error, never a quiet fallback.
pub fn load(path: &Path) -> Result<Config, String> {
    let builtin: Value = serde_json::from_str(BUILTIN).expect("assets/providers.json");
    let mut config = Config {
        provider: builtin["provider"].as_str().unwrap_or_default().into(),
        providers: builtin["providers"].as_object().cloned().unwrap_or_default(),
    };
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(config),
        Err(err) => return Err(format!("{}: {err}", path.display())),
    };
    let at = path.display();
    let file: Value = serde_json::from_str(&text).map_err(|err| format!("{at} is not valid JSON: {err}"))?;
    if !file.is_object() {
        return Err(format!("{at} must hold a JSON object"));
    }
    if let Some(providers) = file.get("providers") {
        let providers = providers.as_object().ok_or(format!("{at}: \"providers\" must be an object"))?;
        for (name, patch) in providers {
            let patch = patch.as_object().ok_or(format!("{at}: provider \"{name}\" must be an object"))?;
            let entry = config.providers.entry(name.clone()).or_insert_with(|| Value::Object(Map::new()));
            for (key, value) in patch {
                entry[key] = value.clone();
            }
        }
    }
    if let Some(name) = file.text("provider").filter(|p| !p.is_empty()) {
        config.provider = name.into();
    }
    Ok(config)
}

/// The named provider, checked whole: a missing field is said here, by name,
/// rather than as a failed request in the middle of a turn.
pub fn resolve(config: &Config, name: Option<&str>) -> Result<Provider, String> {
    let name = name.unwrap_or(&config.provider);
    let Some(p) = config.providers.get(name) else {
        let have: Vec<_> = config.providers.keys().map(String::as_str).collect();
        return Err(format!("unknown provider \"{name}\" (have: {})", have.join(", ")));
    };
    let text = |key: &str| p.text(key).filter(|v| !v.is_empty()).map(String::from);
    let models = p.get("models").and_then(Value::as_object).cloned().unwrap_or_default();
    Ok(Provider {
        name: name.into(),
        base_url: text("baseUrl").ok_or(format!("provider \"{name}\" has no baseUrl"))?,
        protocol: text("protocol")
            .filter(|p| p == "openai" || p == "anthropic")
            .ok_or(format!("provider \"{name}\" protocol must be one of: openai, anthropic"))?,
        default_model: text("defaultModel")
            .or_else(|| models.keys().next().cloned())
            .ok_or(format!("provider \"{name}\" names no models"))?,
        api_key: text("apiKey"),
        api_key_env: text("apiKeyEnv"),
        small_model: text("smallModel"),
        models,
    })
}

/// The env a provider stands for. Only keys with a value, so a real variable of
/// the same name laid over this still wins.
pub fn provider_env(provider: &Provider, model: &str, vars: &HashMap<String, String>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut set = |key: &str, value: String| out.insert(format!("DAEDALUS_AGENT_{key}"), value);
    set("BASE_URL", provider.base_url.clone());
    set("PROTOCOL", provider.protocol.clone());
    set("MODEL", model.into());
    set("MODELS", serde_json::to_string(&provider.models.keys().collect::<Vec<_>>()).unwrap_or_default());
    set("MODEL_WINDOWS", Value::Object(provider.models.clone()).to_string());
    let named = provider.api_key_env.as_ref().and_then(|name| vars.get(name)).filter(|key| !key.is_empty());
    if let Some(key) = provider.api_key.as_ref().or(named) {
        set("API_KEY", key.clone());
    }
    if let Some(small) = &provider.small_model {
        set("SMALL_MODEL", small.clone());
    }
    if let Some(spec) = provider.models.get(model) {
        if let Some(context) = spec.get(0).and_then(Value::as_u64) {
            set("CONTEXT_WINDOW", context.to_string());
        }
        if let Some(output) = spec.get(1).and_then(Value::as_u64).filter(|n| *n > 0) {
            set("MAX_OUTPUT_TOKENS", output.to_string());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_alone_keeps_the_builtin_models() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, r#"{"providers":{"9router":{"apiKey":"k"},"mine":{"baseUrl":"http://x"}}}"#).unwrap();
        let config = load(&path).unwrap();
        let provider = resolve(&config, None).unwrap();
        assert_eq!(provider.api_key.as_deref(), Some("k"));
        assert!(provider.models.len() > 5);
        let env = provider_env(&provider, &provider.default_model, &HashMap::new());
        assert_eq!(env["DAEDALUS_AGENT_API_KEY"], "k");
        assert!(resolve(&config, Some("mine")).is_err_and(|e| e.contains("protocol")));
        assert!(resolve(&config, Some("nope")).is_err_and(|e| e.contains("have: 9router, mine")));
        std::fs::write(&path, "{").unwrap();
        assert!(load(&path).is_err_and(|e| e.contains("not valid JSON")));
    }
}
