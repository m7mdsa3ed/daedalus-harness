//! A workflow that a runtime does by itself (Claude Code's). Its agents have no rows in the thread: what
//! comes is a list of all of them, said again at every beat, and what each was asked and answered only as
//! the first of its words. From here on it is a run like any other, but for its page on the server.

use super::{Phase, Run, Standing, Step, Told, readable, summary};
use crate::{
    fold::{Item, Kind, text},
    tools,
};
use serde_json::Value;
use std::collections::HashMap;

fn of<'a>(progress: &'a [Value], what: &str) -> Vec<&'a Value> {
    progress.iter().filter(|e| e["type"] == what).collect()
}

/// Where these runs are drawn: in place of the call that started one, or where the run itself stands when that
/// call is not here. A list with nothing in it is a row that some run is drawn in place of.
pub fn placed(items: &[Item]) -> HashMap<usize, Vec<usize>> {
    let mut out = HashMap::new();
    for (at, item) in items.iter().enumerate().filter(|(_, i)| i.parent_id.is_none()) {
        let Kind::AsyncTask { task_id, tool_call_id, progress, .. } = &item.kind else { continue };
        // Of one that does not tell its agents there is nothing to draw but its own line.
        if of(progress, "workflow_agent").is_empty() {
            continue;
        }
        // The runtime names the call only when it happens to know it, and the call's answer names the run.
        let starts = |i: &Item| i.parent_id.is_none() && i.tool().is_some_and(|t| tool_call_id.as_deref() == Some(i.id.as_str()) || tools::launched(t).as_ref() == Some(task_id));
        let calls: Vec<usize> = items.iter().enumerate().filter(|(_, i)| starts(i)).map(|(n, _)| n).collect();
        for n in calls.iter().chain([&at]) {
            out.insert(*n, Vec::new());
        }
        out.insert(calls.first().copied().unwrap_or(at), [at].into_iter().chain(calls).collect());
    }
    out
}

/// The run an item is, when it is one that tells its agents.
pub(super) fn run(item: &Item) -> Option<Run> {
    let Kind::AsyncTask { task_id, name, state, progress, .. } = &item.kind else { return None };
    let agents = of(progress, "workflow_agent");
    if agents.is_empty() {
        return None;
    }
    let going = matches!(state.as_str(), "running" | "paused");
    let number = |n: usize, otherwise: usize| agents[n]["index"].as_i64().unwrap_or(otherwise as i64);
    let labels: Vec<String> = (0..agents.len()).map(|n| text(&agents[n]["label"]).unwrap_or_else(|| format!("agent {}", number(n, n + 1)))).collect();
    let mut told: HashMap<&str, usize> = HashMap::new();
    for label in &labels {
        *told.entry(label).or_default() += 1;
    }
    let step = |n: usize| {
        let agent = agents[n];
        // Two agents of one name are told apart by their numbers.
        let slug = if told[labels[n].as_str()] > 1 { format!("{} ({})", labels[n], number(n, n)) } else { labels[n].clone() };
        let standing = match agent["state"].as_str().unwrap_or_default() {
            "done" => Standing::Completed,
            "error" => Standing::Failed,
            "blocked" => Standing::Cancelled,
            // What was still at it when the run was stopped did not go on by itself.
            _ => if going { Standing::Running } else { Standing::Cancelled },
        };
        let report = text(&agent["resultPreview"]).or_else(|| text(&agent["error"]));
        Step {
            key: format!("subagent:wf:{task_id}:{}", number(n, n)),
            at: None,
            started: true,
            name: readable(&slug),
            slug,
            session: String::new(),
            standing,
            began: agent["startedAt"].as_i64().or(agent["queuedAt"].as_i64()).or(item.started_at),
            ended: agent["lastProgressAt"].as_i64(),
            tokens: agent["tokens"].as_i64().unwrap_or(0),
            now: text(&agent["lastToolSummary"]).or_else(|| text(&agent["lastToolName"])),
            result: report.as_deref().and_then(summary),
            told: Some(Told { brief: text(&agent["promptPreview"]), report }),
        }
    };
    let mut declared = of(progress, "workflow_phase");
    declared.sort_by_key(|p| p["index"].as_i64().unwrap_or(0));
    let mut phases: Vec<Phase> = declared.iter().map(|p| Phase { name: text(&p["title"]), steps: (0..agents.len()).filter(|n| agents[*n]["phaseIndex"] == p["index"]).map(&step).collect() }).collect();
    // One whose phase was never told goes into the last, and all of them into one where there are none.
    let lost = (0..agents.len()).filter(|n| !declared.iter().any(|p| p["index"] == agents[*n]["phaseIndex"])).map(&step);
    match phases.last_mut() {
        Some(last) => last.steps.extend(lost),
        None => phases.push(Phase { name: None, steps: lost.collect() }),
    }
    Some(Run {
        id: task_id.clone(),
        name: name.clone(),
        thread: None,
        going,
        paused: state == "paused",
        planned: agents.len(),
        started: agents.len(),
        over: match state.as_str() {
            "failed" => Some(Standing::Failed),
            "stopped" => Some(Standing::Cancelled),
            _ => None,
        },
        phases,
        page: None,
    })
}
