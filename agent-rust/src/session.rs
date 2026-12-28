//! One conversation and everything a turn, its tools and its client share.

use crate::background::Job;
use crate::commands::{Command, Skill};
use crate::env::{AgentEnv, Effort};
use crate::error::Failure;
use crate::goal::{self, Goal};
use crate::mcp::Mcp;
use crate::media::Returned;
use crate::rpc::Answer;
use crate::tools::repl;
use crate::util::{Json, home_dir};
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, SystemTime};
use tokio::sync::{Notify, oneshot};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Default,
    AcceptEdits,
    Bypass,
    Plan,
}

impl Mode {
    pub const ALL: [Mode; 4] = [Self::Default, Self::AcceptEdits, Self::Bypass, Self::Plan];

    pub fn id(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::AcceptEdits => "acceptEdits",
            Self::Bypass => "bypassPermissions",
            Self::Plan => "plan",
        }
    }
    pub fn parse(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|m| m.id() == id)
    }
    pub fn name(self) -> &'static str {
        match self {
            Self::Default => "Always ask",
            Self::AcceptEdits => "Accept edits",
            Self::Bypass => "Bypass permissions",
            Self::Plan => "Plan mode",
        }
    }
    pub fn description(self) -> &'static str {
        match self {
            Self::Default => "Ask before edits and commands",
            Self::AcceptEdits => "Edits run without asking; commands still ask",
            Self::Bypass => "Run everything without asking",
            Self::Plan => "Read-only: explore and propose a plan",
        }
    }
}

/// How a hold ended. Never an error: a Stop pressed on a held turn has to end
/// it as cancelled, not as failed.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Release {
    Released,
    Cancelled,
}

pub struct Session {
    pub id: String,
    pub cwd: String,
    pub mode: Cell<Mode>,
    pub model: RefCell<String>,
    /// What the model select offers.
    pub models: RefCell<Vec<String>>,
    pub effort: Cell<Option<Effort>>,
    pub auto_compact: Cell<bool>,
    /// Whether this thread is offered `repl`; read every turn.
    pub code_mode: Cell<bool>,
    pub messages: RefCell<Vec<Value>>,
    /// Prompts that arrived in the middle of a turn, for its next step.
    pub steers: RefCell<Vec<Value>>,
    /// The prompts that steered, each owed the running turn's answer.
    pub parked: RefCell<Vec<oneshot::Sender<Answer>>>,
    pub abort: RefCell<Option<CancellationToken>>,
    pub turn_active: Cell<bool>,
    /// The two things that hold the loop, and neither clears the other: the
    /// user's pause, and a failed turn waiting to be told what to try instead.
    pub paused: Cell<bool>,
    error_hold: Cell<bool>,
    hold_changed: Notify,
    /// A compaction asked for while a turn runs, spent at its next boundary.
    pub compact_requested: Cell<bool>,
    /// A compaction between turns: the next prompt waits for it, or its message
    /// would be dropped by the history that replaces the one it joined.
    pub compacting: RefCell<Option<CancellationToken>>,
    retry_wait: RefCell<Option<Rc<Notify>>>,
    pub hold_on_error: bool,
    pub always_allow: RefCell<HashSet<String>>,
    pub always_reject: RefCell<HashSet<String>>,
    pub mcp: RefCell<Option<Rc<Mcp>>>,
    pub returned: Returned,
    pub commands: RefCell<Vec<Command>>,
    pub skills: RefCell<Vec<Skill>>,
    pub project_instructions: bool,
    pub instructions_home: PathBuf,
    pub persona: RefCell<Option<String>>,
    /// The client's own system prompt, in place of the core instructions.
    pub prompt_override: RefCell<Option<String>>,
    pub title: RefCell<Option<String>>,
    /// The last request's reading of the context, which compaction is
    /// decided on.
    pub last_tokens: Cell<u64>,
    /// Files read here and when they had last changed: what tells a stale edit
    /// from one written from memory.
    pub read_files: RefCell<IndexMap<PathBuf, Option<SystemTime>>>,
    pub goal: RefCell<Option<Goal>>,
    /// The goal was paused or cleared mid-turn: stop at the next boundary.
    pub goal_halt: Cell<bool>,
    /// Commands the turn is waiting on that a person may move to the
    /// background, by tool call.
    pub foreground: RefCell<IndexMap<String, Rc<Job>>>,
    pub jobs: RefCell<IndexMap<String, Rc<Job>>>,
    pub job_seq: Cell<u32>,
    /// Ended jobs no turn has read about yet.
    pub notices: RefCell<Vec<String>>,
    /// A harness thread: somebody is watching between turns.
    pub notify_idle: bool,
    /// Hand a notice between turns to the harness, to open a turn with.
    pub wake_on_notice: bool,
    pub jobs_closed: Cell<bool>,
    pub progress_booked: Cell<bool>,
    /// Bumped when the jobs are announced, so a booked progress report that
    /// has been overtaken says nothing.
    pub announced: Cell<u64>,
}

impl Session {
    pub fn new(id: &str, cwd: &str, env: &AgentEnv) -> Self {
        let notify_idle = env.background_told;
        Self {
            id: id.into(),
            cwd: cwd.into(),
            mode: Cell::new(Mode::Default),
            model: RefCell::new(env.model.clone()),
            models: RefCell::new(model_allowlist(cwd, &env.model, &env.models)),
            effort: Cell::new(env.effort),
            auto_compact: Cell::new(true),
            code_mode: Cell::new(env.code_mode),
            messages: RefCell::default(),
            steers: RefCell::default(),
            parked: RefCell::default(),
            abort: RefCell::default(),
            turn_active: Cell::new(false),
            paused: Cell::new(false),
            error_hold: Cell::new(false),
            hold_changed: Notify::new(),
            compact_requested: Cell::new(false),
            compacting: RefCell::default(),
            retry_wait: RefCell::default(),
            hold_on_error: env.hold_on_error,
            always_allow: RefCell::default(),
            always_reject: RefCell::default(),
            mcp: RefCell::default(),
            returned: Returned::default(),
            commands: RefCell::default(),
            skills: RefCell::new(crate::commands::scan_skills(cwd)),
            project_instructions: env.project_instructions,
            instructions_home: home_dir(),
            persona: RefCell::new(env.persona_file.as_ref().and_then(|p| std::fs::read_to_string(p).ok())),
            prompt_override: RefCell::default(),
            title: RefCell::default(),
            last_tokens: Cell::new(0),
            read_files: RefCell::default(),
            goal: RefCell::default(),
            goal_halt: Cell::new(false),
            foreground: RefCell::default(),
            jobs: RefCell::default(),
            job_seq: Cell::new(0),
            notices: RefCell::default(),
            notify_idle,
            wake_on_notice: notify_idle && env.background_wake,
            jobs_closed: Cell::new(false),
            progress_booked: Cell::new(false),
            announced: Cell::new(0),
        }
    }

    pub fn model(&self) -> String {
        self.model.borrow().clone()
    }

    pub fn refresh_skills(&self) {
        self.skills.replace(crate::commands::scan_skills(&self.cwd));
    }

    pub fn path(&self, path: &str) -> PathBuf {
        clean(&Path::new(&self.cwd).join(path))
    }

    /// The running turn's token, or one that never fires.
    pub fn abort_token(&self) -> CancellationToken {
        self.abort.borrow().clone().unwrap_or_default()
    }

    pub fn mode_state(&self) -> Value {
        let modes: Vec<Value> = Mode::ALL
            .iter()
            .map(|m| json!({ "id": m.id(), "name": m.name(), "description": m.description() }))
            .collect();
        json!({ "currentModeId": self.mode.get().id(), "availableModes": modes })
    }

    /// The switches are left out for a client that never claimed booleans.
    pub fn config_options(&self, booleans: bool) -> Value {
        let mut options = Vec::new();
        let model = self.model();
        if !model.is_empty() {
            let offered: Vec<Value> = self.models.borrow().iter().map(|m| json!({ "value": m, "name": m })).collect();
            options.push(json!({
                "type": "select", "id": "model", "name": "Model", "category": "model",
                "currentValue": model, "options": offered,
            }));
        }
        let mut efforts = vec![json!({ "value": "default", "name": "Default", "description": "Provider default" })];
        efforts.extend(Effort::ALL.iter().map(|e| json!({ "value": e.id(), "name": e.label() })));
        options.push(json!({
            "type": "select", "id": "effort", "name": "Reasoning effort", "category": "thought_level",
            "currentValue": self.effort.get().map_or("default", Effort::id), "options": efforts,
        }));
        if booleans {
            options.push(json!({
                "type": "boolean", "id": "autoCompact", "name": "Auto-compact",
                "description": "Summarize the conversation when it nears the context window",
                "currentValue": self.auto_compact.get(),
            }));
            // Only where the sandbox can run: a switch that turns on nothing lies.
            if repl::available() {
                options.push(json!({
                    "type": "boolean", "id": "codeMode", "name": "Code mode",
                    "description": "Let the model run many tool calls from one JavaScript script (repl). Each call still asks permission. Switching it changes the tool list, so the next request misses the prompt cache once.",
                    "currentValue": self.code_mode.get(),
                }));
            }
        }
        options.into()
    }

    /// False for an option or a value this session does not have.
    pub fn set_config(&self, id: &str, value: &Value) -> bool {
        match (id, value) {
            ("model", Value::String(model)) if self.models.borrow().contains(model) => {
                self.model.replace(model.clone());
            }
            ("effort", Value::String(id)) if id == "default" => self.effort.set(None),
            ("effort", Value::String(id)) => match Effort::parse(id) {
                Some(effort) => self.effort.set(Some(effort)),
                None => return false,
            },
            ("autoCompact", Value::Bool(on)) => self.auto_compact.set(*on),
            ("codeMode", Value::Bool(on)) if repl::available() => self.code_mode.set(*on),
            _ => return false,
        }
        true
    }

    pub fn act_on_goal(&self, action: &goal::Action) {
        if let Some(halt) = goal::apply(&mut self.goal.borrow_mut(), action, self.turn_active.get()) {
            self.goal_halt.set(halt);
        }
    }

    pub fn goal_active(&self) -> bool {
        self.goal.borrow().as_ref().is_some_and(Goal::active)
    }

    pub fn held(&self) -> bool {
        self.paused.get() || self.error_hold.get()
    }

    /// Abandon the turn, and with it whatever was waiting for it.
    pub fn cancel(&self) {
        self.paused.set(false);
        self.error_hold.set(false);
        self.compact_requested.set(false);
        if let Some(abort) = &*self.abort.borrow() {
            abort.cancel();
        }
        self.hold_changed.notify_waiters();
    }

    pub fn pause(&self) {
        self.paused.set(true);
    }

    /// Let go of both reasons: a person saying "carry on" is not asked which
    /// of the two they meant.
    pub fn resume(&self) {
        self.paused.set(false);
        self.error_hold.set(false);
        self.hold_changed.notify_waiters();
    }

    /// The step boundary: at once while running, and when held, after a resume.
    pub async fn gate(&self, abort: &CancellationToken) -> Result<(), Failure> {
        loop {
            if abort.is_cancelled() {
                return Err(Failure::aborted());
            }
            let changed = self.hold_changed.notified();
            if !self.held() {
                return Ok(());
            }
            tokio::select! {
                _ = changed => {}
                _ = abort.cancelled() => {}
            }
        }
    }

    /// Hold a turn that failed until somebody lets it go.
    pub async fn hold_error(&self, abort: &CancellationToken) -> Release {
        self.error_hold.set(true);
        loop {
            let changed = self.hold_changed.notified();
            if abort.is_cancelled() {
                self.error_hold.set(false);
                return Release::Cancelled;
            }
            if !self.error_hold.get() {
                return Release::Released;
            }
            tokio::select! {
                _ = changed => {}
                _ = abort.cancelled() => {}
            }
        }
    }

    /// Wait out a retry's backoff, unless `retry_now` or a cancel ends it.
    pub async fn wait_retry(&self, delay: Duration, abort: &CancellationToken) {
        let wake = Rc::new(Notify::new());
        self.retry_wait.replace(Some(wake.clone()));
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            _ = wake.notified() => {}
            _ = abort.cancelled() => {}
        }
        self.retry_wait.replace(None);
    }

    /// False when no backoff was waiting.
    pub fn retry_now(&self) -> bool {
        match self.retry_wait.take() {
            Some(wake) => {
                wake.notify_one();
                true
            }
            None => false,
        }
    }
}

/// `a/./b/../c` as `a/c`, without asking the disk.
fn clean(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            part => out.push(part),
        }
    }
    out
}

/// The models a session offers: the one it was spawned on, the configured
/// ones, and those the harness wrote into the workspace's Claude settings,
/// which is what its live model switch checks against.
pub fn model_allowlist(cwd: &str, spawned: &str, extra: &[String]) -> Vec<String> {
    let mut ids = IndexSet::new();
    ids.extend((!spawned.is_empty()).then(|| spawned.to_string()));
    ids.extend(extra.iter().cloned());
    let settings = Path::new(cwd).join(".claude").join("settings.local.json");
    let raw: Value =
        std::fs::read_to_string(settings).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    ids.extend(raw.list("availableModels").iter().filter_map(|m| m.as_str().or(m.text("value"))).map(String::from));
    ids.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn options_refuse_what_is_not_offered() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".claude")).unwrap();
        let settings = r#"{"availableModels":["b",{"value":"c"},3]}"#;
        std::fs::write(dir.path().join(".claude/settings.local.json"), settings).unwrap();
        let env = AgentEnv::read(&HashMap::from([("DAEDALUS_AGENT_MODEL".into(), "a".into())]));
        let s = Session::new("s", dir.path().to_str().unwrap(), &env);
        assert_eq!(*s.models.borrow(), ["a", "b", "c"]);
        assert!(s.set_config("model", &json!("c")) && !s.set_config("model", &json!("z")));
        assert!(s.set_config("effort", &json!("high")) && !s.set_config("effort", &json!("loud")));
        assert!(!s.set_config("autoCompact", &json!("yes")));
        assert_eq!(s.path("./x/../y"), dir.path().join("y"));
        assert_eq!(s.config_options(false).as_array().unwrap().len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn either_hold_keeps_the_gate_shut_and_a_cancel_opens_it_as_cancelled() {
        let env = AgentEnv::read(&HashMap::new());
        let s = Session::new("s", "/", &env);
        let abort = CancellationToken::new();
        assert!(s.gate(&abort).await.is_ok());
        s.pause();
        let (gate, ()) = tokio::join!(s.gate(&abort), async { s.resume() });
        assert!(gate.is_ok());
        let (held, ()) = tokio::join!(s.hold_error(&abort), async { s.resume() });
        assert_eq!(held, Release::Released);
        s.abort.replace(Some(abort.clone()));
        s.pause();
        let (gate, ()) = tokio::join!(s.gate(&abort), async { s.cancel() });
        assert!(gate.is_err_and(|e| e.aborted));
        assert_eq!(s.hold_error(&abort).await, Release::Cancelled);
        assert!(!s.retry_now());
    }

    #[test]
    fn skills_refresh_picks_up_disk_changes() {
        let dir = tempfile::tempdir().unwrap();
        let env = AgentEnv::read(&HashMap::new());
        let s = Session::new("s", dir.path().to_str().unwrap(), &env);
        assert!(s.skills.borrow().is_empty());

        let skill_dir = dir.path().join(".claude/skills/alpha");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "---\ndescription: First\n---\nBody").unwrap();
        s.refresh_skills();
        assert_eq!(s.skills.borrow().iter().map(|k| (k.name.as_str(), k.description.as_str())).collect::<Vec<_>>(), [("alpha", "First")]);

        std::fs::write(skill_dir.join("SKILL.md"), "---\ndescription: Updated\n---\nBody").unwrap();
        s.refresh_skills();
        assert_eq!(s.skills.borrow()[0].description, "Updated");

        std::fs::remove_dir_all(&skill_dir).unwrap();
        s.refresh_skills();
        assert!(s.skills.borrow().is_empty());
    }
}
