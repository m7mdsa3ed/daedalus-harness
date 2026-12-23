//! A kind of step's mark. The server names it; a name this table does not have is a clock.

use crate::{i, ui::Glyph};
use serde_json::Value;

pub fn glyph(info: Option<&Value>) -> Glyph {
    match info.and_then(|i| i["ui"]["icon"].as_str()).unwrap_or_default() {
        "bell" => i!("bell"),
        "calculator" => i!("calculator"),
        "calendar-check" => i!("calendar-check"),
        "chart-column" => i!("chart-column"),
        "calendar-clock" => i!("calendar-clock"),
        "calendar-plus" => i!("calendar-plus"),
        "calendar-search" => i!("calendar-search"),
        "calendar-sync" => i!("calendar-sync"),
        "calendar-x" => i!("calendar-x"),
        "circle-stop" => i!("circle-stop"),
        "code" => i!("code"),
        "database" => i!("database"),
        "file-text" => i!("file-text"),
        "filter" => i!("funnel"),
        "git-branch" => i!("git-branch"),
        "git-fork" => i!("git-fork"),
        "globe" => i!("globe"),
        "hash" => i!("hash"),
        "hourglass" => i!("hourglass"),
        "link" => i!("link"),
        "list-checks" => i!("list-checks"),
        "lock" => i!("lock"),
        "lock-open" => i!("lock-open"),
        "mail" => i!("mail"),
        "megaphone" => i!("megaphone"),
        "message-square" => i!("message-square"),
        "message-square-reply" => i!("message-square-reply"),
        "octagon-pause" => i!("octagon-pause"),
        "phone-forwarded" => i!("phone-forwarded"),
        "phone-incoming" => i!("phone-incoming"),
        "phone-outgoing" => i!("phone-outgoing"),
        "plug" => i!("plug"),
        "radio" => i!("radio"),
        "repeat" => i!("repeat"),
        "reply" => i!("reply"),
        "rotate-ccw" => i!("rotate-ccw"),
        "scan-search" => i!("scan-search"),
        "send" => i!("send"),
        "sparkles" => i!("sparkles"),
        "split" => i!("split"),
        "sticky-note" => i!("sticky-note"),
        "table" => i!("table"),
        "timer" => i!("timer"),
        "user-check" => i!("user-check"),
        "user-round-check" => i!("user-round-check"),
        "users" => i!("users"),
        "variable" => i!("variable"),
        "webhook" => i!("webhook"),
        "workflow" => i!("workflow"),
        "zap" => i!("zap"),
        _ => i!("clock"),
    }
}

/// What the server says of a kind of step.
pub fn info<'a>(kinds: Option<&'a Value>, kind: &str) -> Option<&'a Value> {
    kinds?["nodeTypes"].as_array()?.iter().find(|t| t["type"] == *kind)
}
