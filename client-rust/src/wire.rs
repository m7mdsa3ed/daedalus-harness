//! The rows the server answers with. Only what the client reads is named; everything else on a row
//! is ignored, so an additive server change is not a break.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// A column that is null and a column that is missing mean the same thing here.
fn nz<'de, D: Deserializer<'de>, T: Deserialize<'de> + Default>(d: D) -> Result<T, D::Error> {
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

macro_rules! row {
    ($(#[$meta:meta])* $name:ident { $($(#[$fmeta:meta])* $field:ident: $ty:ty),* $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase", default)]
        pub struct $name { $($(#[$fmeta])* #[serde(deserialize_with = "nz")] pub $field: $ty),* }
    };
}

row!(Context { used: i64, size: i64 });
row!(
    /// Where a thread's agent is in a browser: whose thread drives, the tab, and whether that is one of the server's
    /// (`server`) or of an app on somebody's computer (`desktop`). `since` is when it began there.
    ThreadBrowser { session_id: String, tab_id: String, on: String, since: i64 }
);
row!(Worktree { path: String, branch: String, exists: Option<bool> });

row!(HelperModel { role: String, model: String });
row!(Session {
    id: String, profile_id: String, project_id: String, agent_id: String, model: String, effort: String,
    persona_id: Option<String>, title: String, created_at: i64, last_activity_at: Option<i64>,
    last_turn_error: Option<String>, deleted_at: Option<i64>, pinned_at: Option<i64>, hidden_at: Option<i64>,
    notify: Option<bool>, closed_at: Option<i64>, tag_ids: Vec<String>, exited: bool, prompt_active: bool,
    waiting: bool, held: bool, queued: usize, background_active: bool, context: Option<Context>, cursor: i64, draft: bool,
    config_choices: BTreeMap<String, Value>, mode_id: Option<String>, mcp_server_ids: Vec<String>,
    skill_ids: Vec<String>, command_ids: Vec<String>, parent_session_id: Option<String>,
    child_kind: Option<String>, child_run_id: Option<String>, child_run_name: Option<String>,
    forked_from_session_id: Option<String>, aside_quote: Option<String>, task_id: Option<String>,
    worktree: Option<Worktree>, isolate: bool,
    /// Which closing blocks answers carry, and which components they may be drawn with. Nothing said
    /// is the server's own default.
    suggest_kinds: Option<Vec<String>>, ui_groups: Option<Vec<String>>, helper_models: Vec<HelperModel>,
    /// Agent to `{profileId, model?}`: who the `agent` tool asks without stopping to find out.
    ask_profiles: BTreeMap<String, Value>,
    /// What the reader chose for a draft by hand, which its first message never moves.
    hand_picked: Vec<String>,
});

/// Words on one line. The text layout breaks at a newline even where it truncates, and a title cut
/// from a message can hold one.
pub fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Session {
    /// The row as the store keeps it.
    pub fn tidy(mut self) -> Self {
        self.title = one_line(&self.title);
        self
    }

    /// What a thread is called until it has a name of its own.
    pub fn title_from(message: &str) -> String {
        one_line(message).chars().take(60).collect()
    }

    /// The name a person gave it, and not the one it was minted with.
    pub fn given_name(&self) -> Option<&str> {
        Some(self.title.as_str()).filter(|t| !t.is_empty() && *t != "New thread")
    }

    /// What a draft's row says once `message` is on its way.
    pub fn title_on_send(&self, message: &str) -> String {
        let cut = Self::title_from(message);
        if self.given_name().is_some() || cut.is_empty() { self.title.clone() } else { cut }
    }

    pub fn activity_at(&self) -> i64 {
        self.last_activity_at.unwrap_or(self.created_at)
    }

    /// Drafts and children are never rows of a list.
    pub fn is_listed(&self) -> bool {
        !self.draft && self.parent_session_id.is_none()
    }
}

row!(ProjectDefaults {
    profile_id: String, agent_id: String, model: String, effort: String, mode_id: String,
    config_choices: BTreeMap<String, Value>, mcp_server_ids: Vec<String>, skill_ids: Vec<String>,
    command_ids: Vec<String>, persona_id: String, suggest_kinds: Option<Vec<String>>,
    ui_groups: Option<Vec<String>>, helper_models: Vec<HelperModel>, ask_profiles: BTreeMap<String, Value>,
});
row!(Project {
    id: String, name: String, cwd: String, description: Option<String>, logo_url: String,
    preview_url: Option<String>, sort_order: i64, space_ids: Vec<String>, defaults: ProjectDefaults,
});

row!(Pricing { input: f64, output: f64 });
row!(Model {
    id: String, label: String, context_window: Option<i64>, reasoning_efforts: Vec<String>, kind: String,
    hidden: bool, group: String, icon_url: String, description: String, max_output_tokens: Option<i64>,
    pricing: Option<Pricing>, modalities: Vec<String>,
});
row!(Profile {
    id: String, name: String, agents: BTreeMap<String, Value>, base_url: String, models: Vec<Model>,
    default_model: String, small_model: String, logo_url: String, hidden: bool, disabled: bool,
    #[serde(rename = "virtual")] is_virtual: bool, has_api_key: bool, usage: Value,
});
row!(Agent {
    id: String, name: String, command: String, icon: String, disabled: bool, required_mcp: Vec<String>,
    live_config: Option<String>, subagent_models_via: Option<String>, workspace_layout: Option<Value>,
});

row!(LiveStatus {
    prompt_active: bool, background_active: bool, waiting: bool, held: bool, queued: usize, exited: bool,
    last_activity_at: i64,
});

row!(SessionPage {
    sessions: Vec<Session>, total: usize, trashed: Vec<Session>, pinned: Vec<Session>, hidden: Vec<Session>,
    closed: Vec<Session>, children: Vec<Session>,
});

row!(AttachmentRef { id: String, name: String, mime_type: String, size: u64 });
row!(QueuedMessage {
    id: String, text: String, attachments: Vec<AttachmentRef>, created_at: i64, steer: bool, setting: bool,
    steer_at: Option<i64>,
});
row!(Goal {
    objective: String, status: String, iterations: Option<i64>, last_reason: Option<String>,
    token_budget: Option<i64>, tokens_used: Option<i64>, time_used_seconds: Option<i64>,
});
row!(BackgroundShell { id: String, command: String, description: Option<String>, started_at: i64, tail: Option<String>, tool_call_id: Option<String> });
row!(WireError { code: i64, message: String, data: Value });

impl WireError {
    /// All that was said of it. A long message arrives cut, with the whole of it in the details.
    pub fn whole(&self) -> String {
        let details = self.data["details"].as_str().unwrap_or_default().trim();
        let message = self.message.trim();
        if details.is_empty() {
            message.into()
        } else if details.starts_with(message.trim_end_matches('\u{2026}')) {
            details.into()
        } else {
            format!("{message}\n{details}")
        }
    }
}

row!(Retry { attempt: i64, of: Option<i64>, delay_ms: Option<i64>, error: Option<WireError> });
row!(TurnTick { turn_id: String, seq: i64, text: String, reply: String });

row!(ModeInfo { id: String, name: String, description: Option<String> });
row!(Modes { current_mode_id: String, available_modes: Vec<ModeInfo> });
row!(OptionChoice { value: Value, name: String, description: Option<String> });
row!(ConfigOption {
    id: String, name: String, #[serde(rename = "type")] kind: String, description: Option<String>,
    category: Option<String>, current_value: Value, options: Vec<Value>,
    #[serde(rename = "_meta")] meta: Option<Value>,
});

impl ConfigOption {
    /// ACP allows a flat list or named groups of choices.
    pub fn choices(&self) -> Vec<OptionChoice> {
        let read = |v: &Value| serde_json::from_value::<OptionChoice>(v.clone()).ok();
        self.options
            .iter()
            .flat_map(|entry| match entry["options"].as_array() {
                Some(group) => group.iter().filter_map(read).collect::<Vec<_>>(),
                None => read(entry).into_iter().collect(),
            })
            .collect()
    }
}

row!(CommandInfo { name: String, description: String, input: Option<Value> });

row!(Usage {
    total_tokens: i64, input_tokens: i64, output_tokens: i64, thought_tokens: Option<i64>,
    cached_read_tokens: Option<i64>, cached_write_tokens: Option<i64>,
});

impl Usage {
    pub fn add(&mut self, next: &Usage) {
        fn sum(a: Option<i64>, b: Option<i64>) -> Option<i64> {
            if a.is_none() && b.is_none() { None } else { Some(a.unwrap_or(0) + b.unwrap_or(0)) }
        }
        self.total_tokens += next.total_tokens;
        self.input_tokens += next.input_tokens;
        self.output_tokens += next.output_tokens;
        self.thought_tokens = sum(self.thought_tokens, next.thought_tokens);
        self.cached_read_tokens = sum(self.cached_read_tokens, next.cached_read_tokens);
        self.cached_write_tokens = sum(self.cached_write_tokens, next.cached_write_tokens);
    }
}

pub fn read<T: serde::de::DeserializeOwned + Default>(value: &Value) -> T {
    match serde_json::from_value(value.clone()) {
        Ok(row) => row,
        Err(error) => {
            log::warn!("could not read a {}: {error}", std::any::type_name::<T>());
            T::default()
        }
    }
}

/// A list whose one malformed row does not cost the rest.
pub fn read_list<T: serde::de::DeserializeOwned>(value: &Value) -> Vec<T> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            serde_json::from_value(row.clone())
                .inspect_err(|e| log::warn!("skipped a {}: {e}", std::any::type_name::<T>()))
                .ok()
        })
        .collect()
}
