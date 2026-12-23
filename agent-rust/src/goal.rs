//! The AIR goal: something the session keeps working toward.
//!
//! The model judges completion (`update_goal`), the user owns pause and resume,
//! and the loop that keeps a goal going lives inside one `session/prompt`
//! (`turn.rs`). Nothing here starts a turn. Every change is published whole, on
//! a `session_info_update`'s `_meta.jetbrains.air.goal`.

use crate::error::RpcError;
use crate::util::{Json, chars, num, now_ms};
use serde_json::{Value, json};

pub const CONTROL_METHOD: &str = "_session/goal";
pub const IN_PROMPT_CAPABILITY: &str = "daedalus/goal-in-prompt";
pub const COMMAND: &str = "goal";
pub const COMMAND_HINT: &str = "[<objective>|pause|resume|clear]";
const ACTIONS: [&str; 4] = ["set", "pause", "resume", "clear"];
const OBJECTIVE_MAX: usize = 4000;

#[derive(Clone, Debug, PartialEq)]
pub struct Goal {
    pub objective: String,
    /// `active`, `paused`, `blocked`, `complete` or `limited`.
    pub status: String,
    pub tokens_used: u64,
    pub seconds_used: f64,
    pub iterations: u32,
    pub last_reason: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Goal {
    pub fn new(objective: &str) -> Self {
        let now = now_ms();
        Self {
            objective: objective.into(),
            status: "active".into(),
            tokens_used: 0,
            seconds_used: 0.0,
            iterations: 0,
            last_reason: None,
            created_at: now,
            updated_at: now,
        }
    }

    pub fn active(&self) -> bool {
        self.status == "active"
    }

    pub fn to_json(&self) -> Value {
        json!({
            "objective": self.objective,
            "status": self.status,
            "tokensUsed": self.tokens_used,
            "timeUsedSeconds": num(self.seconds_used),
            "iterations": self.iterations,
            "lastReason": self.last_reason,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
        })
    }

    pub fn from_json(value: &Value) -> Option<Self> {
        let count = |key: &str| value.number(key).unwrap_or(0.0);
        Some(Self {
            objective: value.text("objective")?.into(),
            status: value.text("status")?.into(),
            tokens_used: count("tokensUsed") as u64,
            seconds_used: count("timeUsedSeconds"),
            iterations: count("iterations") as u32,
            last_reason: value.text("lastReason").map(Into::into),
            created_at: count("createdAt") as i64,
            updated_at: count("updatedAt") as i64,
        })
    }

    /// One line for the bare `/goal`.
    pub fn describe(goal: Option<&Self>) -> String {
        let Some(goal) = goal else {
            return "No goal is set. Start one with `/goal <objective>`.".into();
        };
        let reason = goal.last_reason.as_ref().map(|r| format!(" — {r}")).unwrap_or_default();
        format!(
            "Goal ({}{reason}): {}\n\nIterations: {} · tokens: {} · time: {}s",
            goal.status, goal.objective, goal.iterations, goal.tokens_used, goal.seconds_used.round()
        )
    }

    /// What the model is handed when `/goal <objective>` starts the work.
    pub fn kickoff(&self) -> String {
        format!(
            "New goal: {}\n\nWork toward this goal. Call update_goal with status \"complete\" once it is fully achieved, or \"blocked\" if you cannot make progress without the user.",
            self.objective
        )
    }

    /// The message that carries the goal into its next run, in the same prompt.
    pub fn continuation(&self) -> String {
        format!(
            "Continue working toward the goal: {}\n\nIf it is fully achieved, call update_goal with status \"complete\"; if you cannot make further progress without the user, call update_goal with status \"blocked\" and say why. Otherwise carry on with the next step.",
            self.objective
        )
    }

    /// The system prompt's block: the objective and never the counters, so the
    /// prompt stays the same across iterations and its cache holds.
    pub fn instructions(&self, has_tools: bool, continues: bool) -> String {
        let keep = if continues {
            " Until then the harness keeps you working on it, so do not stop early to ask whether to continue."
        } else {
            ""
        };
        let how = if has_tools {
            format!("When it is fully achieved, call update_goal with status \"complete\" and a short reason. If you cannot make further progress without the user, call update_goal with status \"blocked\" and say what you need. get_goal reports its progress.{keep}")
        } else {
            "Keep working toward it.".into()
        };
        format!("An active goal is set for this session:\n{}\n\n{how}", self.objective)
    }
}

pub fn capability() -> Value {
    json!({ "version": 1, "controlMethod": CONTROL_METHOD, "actions": ACTIONS })
}

pub fn update(goal: Option<&Goal>) -> Value {
    let snapshot = goal.map(|goal| {
        let mut out = goal.to_json();
        out["timeUsedSeconds"] = num(goal.seconds_used.round());
        out["tokenBudget"] = Value::Null;
        out["controlMethod"] = CONTROL_METHOD.into();
        out
    });
    json!({
        "sessionUpdate": "session_info_update",
        "_meta": { "jetbrains": { "air": { "goal": snapshot } } },
    })
}

#[derive(Debug, PartialEq, Clone)]
pub enum Action {
    Set(String),
    Pause,
    Resume,
    Clear,
}

/// Apply one control action; the bool is whether a turn is open. Answers
/// whether that turn has to stop at its next boundary. Pausing or clearing
/// nothing changes nothing and is no error: two devices can race a toggle.
pub fn apply(goal: &mut Option<Goal>, action: &Action, turn_active: bool) -> Option<bool> {
    let now = now_ms();
    let was_active = goal.as_ref().is_some_and(Goal::active);
    let reactivate = |goal: &mut Goal| {
        goal.status = "active".into();
        goal.last_reason = None;
        goal.updated_at = now;
    };
    match action {
        Action::Set(objective) => {
            match goal.as_mut().filter(|g| g.objective == *objective) {
                Some(goal) => reactivate(goal),
                None => *goal = Some(Goal::new(objective)),
            }
            Some(false)
        }
        Action::Resume => {
            if let Some(goal) = goal.as_mut().filter(|_| !was_active) {
                reactivate(goal);
            }
            Some(false)
        }
        Action::Pause => {
            if let Some(goal) = goal.as_mut().filter(|_| was_active) {
                goal.status = "paused".into();
                goal.updated_at = now;
            }
            (was_active && turn_active).then_some(true)
        }
        Action::Clear => {
            *goal = None;
            (was_active && turn_active).then_some(true)
        }
    }
}

fn check_objective(objective: Option<&str>) -> Result<String, String> {
    let trimmed = objective.unwrap_or_default().trim();
    if trimmed.is_empty() {
        return Err("goal action \"set\" requires a non-empty objective".into());
    }
    match chars(trimmed) {
        n if n > OBJECTIVE_MAX => Err(format!("goal objective is {n} characters; the limit is {OBJECTIVE_MAX}")),
        _ => Ok(trimmed.into()),
    }
}

/// `_session/goal`'s parameters: the session, and what to do.
pub fn parse_request(params: &Value) -> Result<(String, Action), RpcError> {
    let session = params
        .text("sessionId")
        .filter(|id| !id.is_empty())
        .ok_or_else(|| RpcError::invalid_params("goal params require a non-empty sessionId"))?;
    let action = match params.text("action") {
        Some("set") => Action::Set(check_objective(params.text("objective")).map_err(RpcError::invalid_params)?),
        Some("pause") => Action::Pause,
        Some("resume") => Action::Resume,
        Some("clear") => Action::Clear,
        _ => return Err(RpcError::invalid_params(format!("goal action must be one of {}", ACTIONS.join(", ")))),
    };
    Ok((session.into(), action))
}

#[derive(Debug, PartialEq)]
pub enum GoalPrompt {
    Status,
    Act(Action),
    Invalid(String),
}

/// A prompt that is a `/goal` command, read.
pub fn parse_prompt(text: &str) -> Option<GoalPrompt> {
    let rest = text.trim().strip_prefix("/goal")?;
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    Some(match rest.trim() {
        "" => GoalPrompt::Status,
        "pause" => GoalPrompt::Act(Action::Pause),
        "resume" => GoalPrompt::Act(Action::Resume),
        "clear" => GoalPrompt::Act(Action::Clear),
        objective => match check_objective(Some(objective)) {
            Ok(objective) => GoalPrompt::Act(Action::Set(objective)),
            Err(why) => GoalPrompt::Invalid(why),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompts_are_read() {
        assert_eq!(parse_prompt(" /goal "), Some(GoalPrompt::Status));
        assert_eq!(parse_prompt("/goal pause"), Some(GoalPrompt::Act(Action::Pause)));
        assert_eq!(parse_prompt("/goal ship\nit"), Some(GoalPrompt::Act(Action::Set("ship\nit".into()))));
        assert_eq!(parse_prompt("/goals"), None);
        assert!(matches!(parse_prompt(&format!("/goal {}", "x".repeat(4001))), Some(GoalPrompt::Invalid(_))));
    }

    #[test]
    fn the_same_objective_keeps_its_counters() {
        let mut goal = Some(Goal { iterations: 4, status: "limited".into(), ..Goal::new("a") });
        assert_eq!(apply(&mut goal, &Action::Set("a".into()), false), Some(false));
        assert_eq!(goal.as_ref().map(|g| (g.iterations, g.active())), Some((4, true)));
        assert_eq!(apply(&mut goal, &Action::Pause, true), Some(true));
        assert_eq!(apply(&mut goal, &Action::Pause, true), None);
        apply(&mut goal, &Action::Set("b".into()), false);
        assert_eq!(goal.as_ref().map(|g| g.iterations), Some(0));
        assert_eq!(apply(&mut goal, &Action::Clear, false), None);
        assert!(goal.is_none());
        assert_eq!(Goal::from_json(&Goal::new("z").to_json()).map(|g| g.objective), Some("z".into()));
    }
}
