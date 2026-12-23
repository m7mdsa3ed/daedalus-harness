//! What a signal's and a run's states are called, and how a time or a length of time is said. One
//! table each, so the list, a run and the builder's frame agree.

use super::kit::Tone;
use chrono::{DateTime, Local, TimeZone};
use serde_json::Value;

pub fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

/// What it is called, how it is toned and what it means.
pub fn signal_status(status: &str) -> (&'static str, Tone, &'static str) {
    match status {
        "active" => ("Active", Tone::Ok, "Its triggers start runs"),
        "dry_run" => ("Dry run", Tone::Info, "Runs for real with every write denied"),
        "paused" => ("Paused", Tone::Warn, "Triggers are off and runs are held"),
        "draining" => ("Draining", Tone::Warn, "No new runs; live runs finish"),
        _ => ("Draft", Tone::Neutral, "Not published; nothing starts it"),
    }
}

pub fn run_status(status: &str) -> (&'static str, Tone) {
    match status {
        "running" => ("Running", Tone::Info),
        "completed" => ("Completed", Tone::Ok),
        "failed" => ("Failed", Tone::Bad),
        "cancelled" => ("Cancelled", Tone::Neutral),
        _ => ("Waiting", Tone::Neutral),
    }
}

pub fn live(status: &str) -> bool {
    matches!(status, "running" | "waiting")
}

pub fn until(at: i64, now: i64) -> String {
    if at <= now {
        return "now".into();
    }
    // Halves go up, as they do in the web client.
    let part = |n: f64, of: f64| (n / of + 0.5).floor() as i64;
    let minutes = part((at - now) as f64, 60_000.);
    let hours = part(minutes as f64, 60.);
    match (minutes, hours) {
        (m, _) if m < 60 => format!("in {m}m"),
        (_, h) if h < 48 => format!("in {h}h"),
        (_, h) => format!("in {}d", part(h as f64, 24.)),
    }
}

/// What a waiting run in a list waits for.
pub fn wait_label(run: &Value, now: i64) -> String {
    if run["status"] != "waiting" {
        return String::new();
    }
    match run["waitKind"].as_str() {
        Some("timer") => run["nextRunAt"].as_i64().map_or("on a timer".into(), |at| format!("until {}", until(at, now))),
        Some("event") => run["waitEvent"].as_str().map_or("for an event".into(), |e| format!("for {e}")),
        Some("resource") => run["resource"].as_str().map_or("queued".into(), |r| format!("queued on {r}")),
        Some("child") => "for a subflow".into(),
        _ => String::new(),
    }
}

/// The same for the run on show, as a sentence.
pub fn wait_sentence(wait: &Value, now: i64) -> String {
    if !wait.is_object() {
        return String::new();
    }
    let node = text(&wait["node"]);
    match wait["kind"].as_str() {
        Some("timer") => wait["until"].as_i64().map_or(format!("Waiting on a timer at {node}"), |at| format!("Waiting {} at {node}", until(at, now))),
        Some("event") => {
            let limit = wait["timeoutAt"].as_i64().map(|at| format!(", gives up {}", until(at, now))).unwrap_or_default();
            format!("Waiting at {node} for {}{limit}", wait["event"].as_str().unwrap_or("an event"))
        }
        Some("resource") => format!("Queued on {} at {node}", text(&wait["resource"])),
        Some("child") => format!("Waiting at {node} for a subflow"),
        _ => format!("Waiting at {node}"),
    }
}

/// "850ms", "2.3s", "4m 12s", "2h 5m", "3d 4h".
pub fn lasted(ms: i64) -> String {
    let ms = ms.max(0);
    let s = ms as f64 / 1000.;
    let m = ms / 60_000;
    let h = m / 60;
    match ms {
        0..1_000 => format!("{ms}ms"),
        1_000..10_000 => format!("{s:.1}s"),
        10_000..60_000 => format!("{}s", s.round()),
        60_000..3_600_000 => format!("{m}m {}s", (s % 60.).round()),
        3_600_000..86_400_000 => format!("{h}h {}m", m % 60),
        _ => format!("{}d {}h", h / 24, h % 24),
    }
}

fn at(ms: i64) -> DateTime<Local> {
    Local.timestamp_millis_opt(ms).single().unwrap_or_else(Local::now)
}

/// The whole of it, for a tooltip or a fact.
pub fn stamp(ms: i64) -> String {
    at(ms).format("%-m/%-d/%Y, %-I:%M:%S %p").to_string()
}
pub fn seconds(ms: i64) -> String {
    at(ms).format("%I:%M:%S %p").to_string()
}
pub fn minutes(ms: i64) -> String {
    at(ms).format("%I:%M %p").to_string()
}
/// A name as a new signal's address: what the server takes for one.
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for ch in name.to_lowercase().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            out.push(ch);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_matches('-').chars().take(62).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    #[test]
    fn a_wait_says_what_it_is_for() {
        let run = |kind: &str| json!({"status": "waiting", "waitKind": kind, "waitEvent": "pr.updated", "resource": "line", "nextRunAt": 7_200_000});
        assert_eq!(["timer", "event", "resource", "child"].map(|k| wait_label(&run(k), 0)), ["until in 2h", "for pr.updated", "queued on line", "for a subflow"]);
        assert_eq!(wait_label(&json!({"status": "running", "waitKind": "timer"}), 0), "");
        assert_eq!(wait_sentence(&json!({"kind": "event", "node": "ask", "timeoutAt": 1_800_000}), 0), "Waiting at ask for an event, gives up in 30m");
    }

    #[test]
    fn a_time_ahead_rounds_as_the_web_client_does() {
        let m = 60_000;
        assert_eq!([0, 29 * m, 90 * m, 47 * 60 * m, 60 * 60 * m].map(|at| until(at, 0)), ["now", "in 29m", "in 2h", "in 47h", "in 3d"]);
    }

    #[test]
    fn a_length_of_time_keeps_two_units() {
        assert_eq!([7, 2_300, 45_000, 252_000, 7_500_000, 273_600_000].map(lasted), ["7ms", "2.3s", "45s", "4m 12s", "2h 5m", "3d 4h"]);
    }

    #[test]
    fn a_name_becomes_an_address() {
        assert_eq!(slug("  Release notes, on Tag! "), "release-notes-on-tag");
        assert_eq!(slug("***"), "");
    }
}
