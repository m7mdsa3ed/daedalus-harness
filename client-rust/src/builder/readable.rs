//! Plain words for the canvas: a step's settings and a condition said as a sentence ("If new
//! commits were pushed") instead of the raw expression. Every one of these answers nothing when it
//! cannot read what it was given, and the caller shows the raw text: an unusual expression is shown
//! as written, never paraphrased wrongly.

use super::model::{list, text, truthy};
use serde_json::Value;

macro_rules! re {
    ($name:ident, $pattern:literal) => {
        static $name: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new($pattern).expect("a pattern written here"));
    };
}
pub(crate) use re;

re!(IDENT, r"^[A-Za-z_$][\w$]*$");
re!(NUMBER, r"^-?\d+(\.\d+)?$");
re!(SPACES, r"\s+");
re!(HUMP, r"([a-z0-9])([A-Z])");
re!(DASHES, r"[_-]+");
re!(TEMPLATE, r"\{\{\s*([\w.]+)\s*\}\}");
re!(SETTING, r"^(?:\{\{\s*settings\.([\w.]+)\s*\}\}|=?\s*settings\.([\w.]+))$");
re!(OBJECT_KEY, r#"^\s*["']?([A-Za-z_$][\w$]*)["']?\s*(:|$)"#);

const ACTIONS: &[(&str, &str)] = &[
    ("synchronize", "new commits were pushed"),
    ("opened", "it was opened"),
    ("reopened", "it was reopened"),
    ("closed", "it was closed"),
    ("edited", "it was edited"),
    ("labeled", "a label was added"),
    ("unlabeled", "a label was removed"),
    ("assigned", "someone was assigned"),
    ("unassigned", "someone was unassigned"),
    ("review_requested", "a review was requested"),
    ("ready_for_review", "it was marked ready for review"),
    ("converted_to_draft", "it was turned into a draft"),
    ("submitted", "a review was submitted"),
    ("created", "it was created"),
    ("deleted", "it was deleted"),
    ("completed", "it completed"),
];

const ROOTS: &[(&str, &str)] = &[
    ("input", "the input"),
    ("event", "the event"),
    ("state", "the run's state"),
    ("last", "the previous step"),
    ("subject", "the subject"),
    ("settings", "the settings"),
    ("body", "the request body"),
];

fn known(table: &[(&str, &'static str)], key: &str) -> Option<&'static str> {
    table.iter().find(|(k, _)| *k == key).map(|(_, v)| *v)
}

/// `pull_request`, `headSha` -> "pull request", "head sha".
pub fn words(segment: &str) -> String {
    DASHES.replace_all(&HUMP.replace_all(segment, "$1 $2"), " ").to_lowercase()
}

/// "1 row", "2 rows".
fn count(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

fn join(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

/// `event.pull_request.head.sha` -> "the head's sha".
pub fn path(path: &str) -> Option<String> {
    let parts: Vec<&str> = path.trim().split('.').collect();
    if !parts.iter().all(|p| IDENT.is_match(p)) {
        return None;
    }
    let root = parts[0];
    let rest = &parts[1..];
    if root == "nodes" && !rest.is_empty() {
        let tail: Vec<String> = rest[1..].iter().filter(|f| **f != "output" && **f != "object").map(|f| words(f)).collect();
        return Some(if tail.is_empty() { format!("{}'s output", rest[0]) } else { format!("{}'s {}", rest[0], tail.join(" ")) });
    }
    Some(match rest {
        [] => known(ROOTS, root).map_or_else(|| words(root), str::to_string),
        [one] => {
            let owner = known(ROOTS, root).map_or_else(|| format!("the {}", words(root)), str::to_string);
            let said = format!("{owner}'s {}", words(one));
            said.strip_prefix("the the ").map_or(said.clone(), |s| format!("the {s}"))
        }
        [.., owner, last] => format!("the {}'s {}", words(owner), words(last)),
    })
}

fn quoted(s: &str) -> bool {
    let mut it = s.chars();
    let Some(q) = it.next().filter(|q| matches!(q, '"' | '\'')) else { return false };
    let mut closed = false;
    while let Some(ch) = it.next() {
        if closed {
            return false;
        }
        if ch == '\\' {
            it.next();
        } else if ch == q {
            closed = true;
        }
    }
    closed
}

fn literal(v: &str) -> Option<String> {
    let s = v.trim();
    if quoted(s) {
        return Some(format!("\"{}\"", &s[1..s.len() - 1]));
    }
    if NUMBER.is_match(s) || s == "true" || s == "false" {
        return Some(s.into());
    }
    if s == "null" { Some("empty".into()) } else { path(s) }
}

/// Split on an operator that is in no quotes and no brackets.
fn split_top<'a>(expr: &'a str, op: &str) -> Vec<&'a str> {
    let mut out = Vec::new();
    let (mut depth, mut quote, mut start, mut skip) = (0i32, None, 0, 0);
    let mut escaped = false;
    for (i, ch) in expr.char_indices() {
        if i < skip {
            continue;
        }
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == q {
                quote = None;
            }
            continue;
        }
        match ch {
            '"' | '\'' => quote = Some(ch),
            '(' => depth += 1,
            ')' => depth -= 1,
            _ if depth == 0 && expr[i..].starts_with(op) => {
                out.push(&expr[start..i]);
                start = i + op.len();
                skip = start;
            }
            _ => {}
        }
    }
    out.push(&expr[start..]);
    out
}

const COMPARE: &[(&str, &str)] = &[("==", "is"), ("!=", "is not"), (">=", "is at least"), ("<=", "is at most"), (">", "is more than"), ("<", "is less than")];

fn term(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    // The web client's splitter counts a bracket before it looks for one, so this always holds.
    while s.len() >= 2 && s.starts_with('(') && s.ends_with(')') {
        s = s[1..s.len() - 1].trim();
    }
    if let Some(rest) = s.strip_prefix('!').filter(|r| !r.starts_with('=')) {
        if let Some(bare) = path(rest) {
            return Some(format!("{bare} is not set"));
        }
        return term(rest).map(|inner| format!("not ({inner})"));
    }
    for (op, says) in COMPARE {
        let sides = split_top(s, op);
        let [left, right] = sides.as_slice() else { continue };
        let (left, right) = (left.trim(), right.trim());
        let action = (left == "action" || left.ends_with(".action")).then(|| right.strip_prefix(['"', '\'']).and_then(|r| r.strip_suffix(['"', '\'']))).flatten().filter(|a| !a.is_empty());
        if let Some(action) = action.filter(|_| matches!(*op, "==" | "!=")) {
            let happened = known(ACTIONS, action).map_or_else(|| format!("the action was \"{action}\""), str::to_string);
            return Some(if *op == "==" { happened } else { format!("not ({happened})") });
        }
        return Some(format!("{} {says} {}", literal(left)?, literal(right)?));
    }
    path(s).map(|p| format!("{p} is set"))
}

/// A condition as a clause: "new commits were pushed and ...".
pub fn expr(source: &str) -> Option<String> {
    let s = source.trim();
    let s = s.strip_prefix('=').unwrap_or(s).trim();
    if s.is_empty() {
        return None;
    }
    let ors: Option<Vec<String>> = split_top(s, "||").into_iter().map(|part| split_top(part, "&&").into_iter().map(term).collect::<Option<Vec<_>>>().map(|ands| ands.join(" and "))).collect();
    ors.map(|ors| ors.join(", or "))
}

fn expr_of(v: &Value) -> Option<String> {
    v.as_str().and_then(expr)
}

/// `webhook.github` -> "the next GitHub webhook".
pub fn event(name: &str) -> Option<String> {
    if name.is_empty() {
        return None;
    }
    let mut parts = name.split('.');
    let kind = parts.next().unwrap_or_default();
    let rest = parts.collect::<Vec<_>>().join(" ");
    Some(match kind {
        "webhook" => {
            let brand = known(&[("github", "GitHub"), ("gitlab", "GitLab"), ("slack", "Slack"), ("stripe", "Stripe")], &rest).unwrap_or(&rest).to_string();
            SPACES.replace_all(&format!("the next {brand} webhook"), " ").into_owned()
        }
        "agent" => format!("the agent to report \"{rest}\""),
        _ => format!("the \"{name}\" event"),
    })
}

fn last_word(path: &str) -> String {
    words(path.rsplit('.').next().unwrap_or(path))
}

/// `{{settings.crmServer}}` -> "the crm server setting", for a value that is only a setting.
fn setting_name(v: &Value) -> Option<String> {
    let m = SETTING.captures(v.as_str()?.trim())?;
    let path = m.get(1).or(m.get(2))?.as_str();
    Some(format!("the {} setting", last_word(path)))
}

/// A value as bare text, an expression without its sign.
pub fn plain(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.strip_prefix('=').unwrap_or(s).to_string(),
        other => other.to_string(),
    }
}

/// The name a step type knows a stored value by, else the value as written.
pub fn label(info: Option<&Value>, key: &str, v: &Value) -> String {
    v.as_str().and_then(|s| info?["labels"][key][s].as_str()).map_or_else(|| plain(v), str::to_string)
}

fn time_rule(r: &Value) -> Option<String> {
    let n = |key: &str| r[key].as_f64().filter(|n| *n != 0.);
    let amount = |key: &str, unit: &str| truthy(&r[key]).then(|| format!("{} {unit}", plain_js(&r[key])));
    match text(r, "kind") {
        "offset" => {
            let parts: Vec<String> = [amount("days", "d"), amount("hours", "h"), amount("minutes", "min")].into_iter().flatten().collect();
            Some(if parts.is_empty() { "at once".into() } else { format!("{} later", parts.join(" ")) })
        }
        "window" => Some("when the window next opens".into()),
        "slot" => {
            let days = n("dayOffset").filter(|d| *d > 0.).map_or(String::new(), |d| format!("{d} day{} later, ", if d == 1. { "" } else { "s" }));
            let slot = match text(r, "slot") {
                "next" => "the next part of the day".into(),
                "same" => "the same part of the day".into(),
                "first" => "the first part of the day".into(),
                "unused" => "a part of the day not used yet".into(),
                _ => format!("the {} slot", words(r["slotId"].as_str().unwrap_or("named"))),
            };
            Some(format!("{days}in {slot}"))
        }
        "sameDayRetry" => {
            let hours = n("preferredMinutes").map_or(1., |m| (m / 60.).round()).max(1.);
            Some(format!("later the same day (about {hours} h, at least {} min)", plain_js(&r["minMinutes"])))
        }
        "prefer" => time_rule(list(r, "rules").first()?).map(|first| format!("{first}, if that is still today")),
        _ => None,
    }
}

fn plain_js(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// `{{subject.id}}: {{last.error}}` -> "<id>: <error>".
fn template(v: &Value) -> String {
    let Some(t) = v.as_str() else { return String::new() };
    let said = TEMPLATE.replace_all(t, |m: &regex::Captures| format!("<{}>", last_word(&m[1])));
    said.strip_prefix('=').unwrap_or(&said).to_string()
}

/// The names of what a step is handed: an object's keys, or those of an object written as an expression.
pub fn data_keys(v: &Value) -> Vec<String> {
    if let Some(o) = v.as_object() {
        return o.keys().cloned().collect();
    }
    let Some(s) = v.as_str() else { return Vec::new() };
    let s = s.trim();
    let s = s.strip_prefix('=').unwrap_or(s).trim();
    let Some(inner) = s.strip_prefix('{').and_then(|s| s.strip_suffix('}')) else { return Vec::new() };
    split_top(inner, ",").into_iter().filter_map(|part| OBJECT_KEY.captures(part).map(|m| m[1].to_string())).collect()
}

fn field_list(keys: &[String]) -> String {
    let shown: Vec<String> = keys.iter().take(5).map(|k| words(k)).collect();
    let more = keys.len() - shown.len();
    if more > 0 { format!("{} and {more} more", shown.join(", ")) } else { join(&shown) }
}

// ---- schedules ----

const MONTHS: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SHORT_DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// "Africa/Cairo" -> "Cairo time". Blank is the server's own zone.
pub fn zone(tz: &str) -> String {
    if tz.trim().is_empty() { "server time".into() } else { format!("{} time", tz.rsplit('/').next().unwrap_or(tz).replace('_', " ")) }
}

fn digits(s: &str) -> Option<usize> {
    if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) { s.parse().ok() } else { None }
}

fn cron_field(field: &str, names: &[&str], offset: usize) -> Option<String> {
    if field == "*" {
        return None;
    }
    let name = |n: usize, raw: &str| if names.is_empty() { raw.to_string() } else { names[(n + names.len() - offset) % names.len()].to_string() };
    if let Some(step) = field.strip_prefix("*/").filter(|s| digits(s).is_some()) {
        return Some(format!("every {step}"));
    }
    Some(
        field
            .split(',')
            .map(|p| match p.split_once('-') {
                Some((a, b)) if digits(a).is_some() && digits(b).is_some() => format!("{} to {}", name(digits(a).unwrap_or(0), a), name(digits(b).unwrap_or(0), b)),
                _ => digits(p).map_or_else(|| p.to_string(), |n| name(n, p)),
            })
            .collect::<Vec<_>>()
            .join(", "),
    )
}

/// A cron expression in words, or nothing when it is not five plain fields.
pub fn cron(source: &str, tz: &str) -> Option<String> {
    let source = source.trim();
    if source.is_empty() {
        return None;
    }
    let f: Vec<&str> = source.split_whitespace().collect();
    let [min, hour, dom, mon, dow] = f[..] else { return None };
    if !source.chars().all(|c| c.is_ascii_digit() || c.is_whitespace() || "*,/-".contains(c)) {
        return None;
    }
    let small = |s: &str| digits(s).filter(|_| s.len() <= 2);
    // The presets of the schedule form read as that form says them, when they are spelled as it spells them.
    if source.split(' ').count() == 5 {
        let place = zone(tz);
        if let (Some(m), ["*", "*", "*", "*"]) = (small(min), [hour, dom, mon, dow]) {
            return Some(format!("Every hour at :{m:02}"));
        }
        if let (Some(m), Some(h), "*") = (small(min), small(hour), mon) {
            let time = format!("{h:02}:{m:02} {place}");
            let days: Option<Vec<usize>> = dow.split(',').map(|d| digits(d).filter(|n| d.len() == 1 && *n <= 6)).collect();
            match (dom, dow, days, small(dom)) {
                ("*", "*", ..) => return Some(format!("Daily at {time}")),
                ("*", "1-5", ..) => return Some(format!("Weekdays at {time}")),
                ("*", _, Some(mut days), _) => {
                    days.sort();
                    return Some(format!("{} at {time}", days.iter().map(|d| SHORT_DAYS[*d]).collect::<Vec<_>>().join(", ")));
                }
                (_, "*", _, Some(day)) => return Some(format!("Monthly on day {day} at {time}")),
                _ => {}
            }
        }
    }
    let step = |s: &str| s.strip_prefix("*/").and_then(digits);
    let pad = |s: &str| format!("{s:0>2}");
    let range = hour.split_once('-').filter(|(a, b)| digits(a).is_some() && digits(b).is_some());
    let when = match (digits(min), digits(hour)) {
        (Some(_), Some(_)) => format!("at {}:{}", pad(hour), pad(min)),
        (None, _) if step(min).is_some() && hour == "*" => format!("every {} minutes", &min[2..]),
        (Some(_), _) if step(hour).is_some() => format!("every {} hours at :{}", &hour[2..], pad(min)),
        (Some(_), _) if range.is_some() => range.map(|(a, b)| format!("hourly at :{} from {}:00 to {}:00", pad(min), pad(a), pad(b)))?,
        (Some(_), _) if hour == "*" => format!("every hour at :{}", pad(min)),
        _ if min == "*" && hour == "*" => "every minute".into(),
        _ => return None,
    };
    let mut parts = vec![when];
    parts.extend(cron_field(dow, &DAYS, 0).map(|d| format!("on {d}")));
    parts.extend(cron_field(dom, &[], 0).map(|d| format!("on day {d} of the month")));
    parts.extend(cron_field(mon, &MONTHS, 1).map(|m| format!("in {m}")));
    let mut s = parts.join(" ");
    s[..1].make_ascii_uppercase();
    if !tz.is_empty() {
        s.push_str(&format!(" {}", zone(tz)));
    }
    Some(s)
}

// ---- triggers ----

re!(GITHUB, r"body\.repository\.full_name|x-github|body\.sender\.login");
re!(ISSUE, r"body\.issue\b");
re!(RELEASE, r"body\.release\b");
re!(PUSH, r"body\.commits|body\.ref\b");

fn webhook_source(t: &Value) -> String {
    let text = format!("{}{}{}", t["input"], t["subject"], t["when"]);
    let what = if text.contains("body.pull_request") {
        Some("a pull request event")
    } else if ISSUE.is_match(&text) {
        Some("an issue event")
    } else if RELEASE.is_match(&text) {
        Some("a release event")
    } else if PUSH.is_match(&text) {
        Some("a push")
    } else {
        None
    };
    if GITHUB.is_match(&text) {
        return format!("When GitHub sends {}", what.unwrap_or("an event"));
    }
    what.map_or_else(|| "When the webhook is called".into(), |w| format!("When a webhook brings {w}"))
}

/// What a poll asks, in short: a tool's name, or an address without its scheme and query.
pub fn poll_source(t: &Value) -> String {
    let s = &t["source"];
    if s["kind"] == "http" {
        let url = text(s, "url");
        let url = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")).unwrap_or(url);
        return url.split(['?', '#']).next().unwrap_or(url).into();
    }
    text(s, "tool").into()
}

/// A trigger in words: what fires it, which subject keys its runs, and what it hands them.
pub fn trigger(t: &Value) -> Option<String> {
    let every = t["everyMinutes"].as_f64().filter(|n| *n > 0.);
    let head = match text(t, "type") {
        "manual" => Some("When you start it from the builder or the API".to_string()),
        "webhook" => Some(webhook_source(t)),
        "event" => event(text(t, "event")).map(|ev| format!("On {}", ev.strip_prefix("the next ").map_or(ev.clone(), |rest| format!("each {rest}")))),
        "schedule" => cron(text(t, "cron"), text(t, "tz")).or_else(|| {
            let w = &t["window"];
            let span = match (w["start"].as_str(), w["end"].as_str()) {
                (Some(a), Some(b)) => format!(" between {a} and {b}"),
                _ => String::new(),
            };
            every.map(|n| format!("Every {n} minutes{span}"))
        }),
        "poll" => every.map(|n| {
            let what = poll_source(t);
            format!("Checks {} every {n} minutes", if what.is_empty() { "a source" } else { &what })
        }),
        _ => None,
    }?;
    let mut extra = Vec::new();
    extra.extend(expr_of(&t["when"]).map(|w| format!("only if {w}")));
    if !text(&t["subject"], "id").is_empty() {
        let kind = text(&t["subject"], "type");
        // Short ones are letters that stand for something: "pr" -> "PR".
        let kind = match kind.chars().count() {
            0 => "subject".into(),
            1..=3 => kind.to_uppercase(),
            _ => words(kind),
        };
        extra.push(format!("one run per {kind}{}", if t["onExisting"] == "signal" { ", later events go to it" } else { "" }));
    }
    let keys = data_keys(&t["input"]);
    if !keys.is_empty() {
        extra.push(format!("passes {}", field_list(&keys)));
    }
    Some(if extra.is_empty() { head } else { format!("{head}; {}", extra.join("; ")) })
}

// ---- steps ----

fn schema_fields(schema: &Value) -> Vec<String> {
    let required: Vec<String> = list(schema, "required").iter().filter_map(|x| x.as_str().map(str::to_string)).collect();
    if required.is_empty() { schema["properties"].as_object().map(|p| p.keys().cloned().collect()).unwrap_or_default() } else { required }
}

fn pick_name(strategy: &str) -> String {
    known(&[("", "the first"), ("first", "the first"), ("random", "one at random"), ("leastUsed", "the least used, ties at random"), ("min", "the lowest"), ("max", "the highest")], strategy).map_or_else(|| strategy.into(), str::to_string)
}

/// One sentence for what a step does. Nothing for a type this does not know.
pub fn step(node: &Value, info: Option<&Value>) -> Option<String> {
    let c = &node["config"];
    let has = |key: &str| truthy(&c[key]);
    let word = |key: &str| words(&plain(&c[key]));
    let said = |key: &str| plain(&c[key]);
    let or = |s: String, other: &str| if s.is_empty() { other.to_string() } else { s };
    let with = |lead: &str, keys: &[String]| if keys.is_empty() { String::new() } else { format!("{lead}{}", field_list(keys)) };
    let named = |key: &str| setting_name(&c[key]).unwrap_or_else(|| said(key));
    Some(match text(node, "type") {
        "agent.run" => {
            let place = match text(c, "thread") {
                "new" => "in a new thread",
                "session" => "in an existing thread",
                _ => "in this run's thread",
            };
            let fields = schema_fields(&c["schema"]);
            let answers = if fields.is_empty() { String::new() } else { format!(" and answers with {}", join(&fields)) };
            let timeout = if has("timeoutMinutes") { format!(", giving up after {} min", said("timeoutMinutes")) } else { String::new() };
            format!("The agent works {place}{}{answers}{timeout}", with(" on ", &data_keys(&c["context"])))
        }
        "if" => format!("If {}", expr_of(&c["condition"])?),
        "switch" => {
            let n = list(c, "cases").len();
            if said("value").is_empty() {
                return (n > 0).then(|| format!("Takes the first of {} that holds, else the default", count(n, "condition")));
            }
            let v = expr_of(&c["value"]).or_else(|| path(&said("value")))?;
            format!("Branches on {v}{}", if n > 0 { format!(" ({} + default)", count(n, "case")) } else { String::new() })
        }
        "decision" => {
            let names: Vec<String> = list(c, "inputs").iter().filter(|i| i.is_object()).map(|i| filled(text(i, "label")).or_else(|| expr_of(&i["value"])).unwrap_or_else(|| plain(&i["id"]))).filter(|n| !n.is_empty()).collect();
            if names.is_empty() {
                return None;
            }
            let rows = list(c, "rules").len();
            format!("Decides on {}{}", join(&names), if rows > 0 { format!(" ({}, first match wins)", count(rows, "row")) } else { String::new() })
        }
        "wait.event" => {
            let limit = if has("timeoutMinutes") { format!(", up to {} min", said("timeoutMinutes")) } else if has("timeoutAt") { ", until a deadline".into() } else { String::new() };
            format!("Waits for {}{limit}", event(text(c, "event"))?)
        }
        "wait" if has("until") => format!("Waits until {}", path(&said("until"))?),
        "wait" if has("minutes") => format!("Waits {} min", said("minutes")),
        "notify" => {
            let title = template(&c["title"]);
            let loud = match text(c, "level") {
                "error" => "Alerts you",
                "warning" => "Warns you",
                _ => "Notifies you",
            };
            format!("{loud}{}{}", if title.is_empty() { String::new() } else { format!(": {title}") }, with("; keeps ", &data_keys(&c["data"])))
        }
        "set" => {
            let paths: Vec<String> = list(c, "ops").iter().map(|o| plain(&o["path"])).filter(|p| !p.is_empty()).map(|p| words(&p)).collect();
            if paths.is_empty() { "Updates the run's state".into() } else { format!("Remembers {}", join(&paths)) }
        }
        "compute" => format!("Works out {}", expr_of(&c["value"]).or_else(|| path(&said("value")))?),
        "script" => "Runs a script over the run's data".into(),
        "end" => format!("Ends the run{}{}", if has("status") { format!(" as {}", said("status")) } else { String::new() }, if has("reason") { format!(": {}", template(&c["reason"])) } else { String::new() }),
        "http" if has("url") => format!("Sends {} to {}{}", or(said("method"), "GET"), template(&c["url"]), with(" with ", &data_keys(&c["body"]))),
        "tool" if has("tool") => {
            let server = if has("server") { format!(" on {}", setting_name(&c["server"]).unwrap_or_else(|| label(info, "server", &c["server"]))) } else { String::new() };
            let waits = if c["async"].is_object() || c["async"].is_array() { ", then waits for it to finish" } else { "" };
            format!("Calls {}{server}{}{waits}", said("tool"), with(" with ", &data_keys(&c["args"])))
        }
        "emit" if has("event") => format!("Announces \"{}\"{}", said("event"), with(" with ", &data_keys(&c["payload"]))),
        "raise" if has("event") => format!("Hands \"{}\" to the handlers", said("event")),
        "foreach" => format!("For each of {}{}", path(&said("items"))?, if has("signal") { format!(", runs {}", label(info, "signal", &c["signal"])) } else { String::new() }),
        "parallel" if !list(c, "branches").is_empty() => format!("Runs {} branches at once", list(c, "branches").len()),
        "ask" => format!("Asks {}{}", or(said("assignee"), "a person"), if has("title") { format!(": {}", template(&c["title"])) } else { String::new() }),
        "subflow" if has("signal") => format!("Runs signal {}{}{}", label(info, "signal", &c["signal"]), if c["wait"] == false { " without waiting" } else { "" }, if c["state"] == "share" { ", sharing this run's state" } else { "" }),
        "resource.acquire" if has("resource") => {
            let how: Vec<&str> = [has("priority").then_some("by priority"), has("window").then_some("only inside its time window")].into_iter().flatten().collect();
            let lead = if c["onBusy"] == "skip" { "Takes" } else { "Queues for" };
            format!("{lead} {}{}", named("resource"), if how.is_empty() { String::new() } else { format!(", {}", how.join(", ")) })
        }
        "resource.release" if has("resource") => format!("Gives back {}", named("resource")),
        "resource.pause" if has("resource") => format!("{} {}", if c["paused"] == false { "Resumes" } else { "Pauses" }, named("resource")),
        "respond" => "Answers whoever is waiting on the trigger".into(),
        "cadence.record" if has("key") => format!("Counts this attempt on the {} cadence and works out the next one", word("key")),
        "cadence.plan" if has("key") => format!("Plans the next {} from the {} cadence, unless one is already planned", words(&or(said("action"), "job")), word("key")),
        "cadence.reset" if has("key") => format!("Starts the {} cadence over", word("key")),
        "time.next" => {
            let rule = time_rule(&c["rule"]).or_else(|| setting_name(&c["rule"]).map(|s| format!("by {s}")))?;
            let from = if has("base") { path(&said("base")) } else { None };
            format!("Works out a time: {rule}{}", from.map_or(String::new(), |f| format!(", counted from {f}")))
        }
        "schedule.add" if has("action") => {
            let soon = !c["in"].is_null() && c["in"] != "";
            let when = if soon { format!(" in {} min", said("in")) } else if has("at") { format!(" at {}", path(&said("at")).unwrap_or_else(|| "a set time".into())) } else { String::new() };
            format!("Plans \"{}\"{when}{}", word("action"), if has("key") { ", replacing the one already planned" } else { "" })
        }
        "schedule.cancel" if c["all"] == true => "Cancels every planned job of this run".into(),
        "schedule.cancel" => format!("Cancels the planned {}", words(&or(or(said("action"), &said("key")), "job"))),
        "schedule.next" => format!("Looks up the next planned {}", words(&or(said("action"), "job"))),
        "schedule.done" => if has("error") { "Marks the job as failed" } else { "Marks the job as handled" }.into(),
        "select" => format!("Picks {} of {}{}{}", pick_name(&said("strategy")), path(&said("items"))?, if has("filter") { " that pass a filter" } else { "" }, if c["increment"] == true { ", and counts the pick" } else { "" }),
        "counter" => {
            let what = setting_name(&c["key"]).unwrap_or_else(|| template(&c["key"]));
            if what.is_empty() {
                return None;
            }
            let does = match text(c, "op") {
                "inc" => "Adds to",
                "reset" => "Resets",
                _ => "Reads",
            };
            format!("{does} the counter {what}")
        }
        "ai.classify" => {
            let ids: Vec<String> = list(c, "questions").iter().map(|q| plain(&q["id"])).filter(|q| !q.is_empty()).map(|q| words(&q)).collect();
            if ids.is_empty() {
                return None;
            }
            format!("Has the decision model answer {}", join(&ids))
        }
        "knowledge.add" if has("title") => format!("Saves \"{}\" to the knowledge base", template(&c["title"])),
        "task.create" if has("title") => format!("Puts \"{}\" on the task board", template(&c["title"])),
        _ => return None,
    })
}

fn filled(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_string())
}

// ---- what a step did in a run ----

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Trace {
    pub started: Option<i64>,
    pub ended: Option<i64>,
    /// "running", "done", "error" or "waiting".
    pub status: &'static str,
    pub port: Option<String>,
    /// What it was handed. Nothing for a run kept before that was recorded.
    pub config: Option<Value>,
    pub output: Value,
    pub error: Option<String>,
    pub visits: usize,
}

/// Each step's latest visit, read from a run's timeline.
pub fn traces(events: &[Value]) -> std::collections::HashMap<String, Trace> {
    let mut out: std::collections::HashMap<String, Trace> = Default::default();
    for e in events {
        let (Some(id), kind, at, d) = (e["nodeId"].as_str().filter(|s| !s.is_empty()), text(e, "type"), e["at"].as_i64(), &e["data"]) else { continue };
        let visits = out.get(id).map_or(0, |t| t.visits);
        if kind == "node.start" {
            out.insert(id.into(), Trace { started: at, status: "running", config: d["config"].is_object().then(|| d["config"].clone()), visits: visits + 1, ..Default::default() });
            continue;
        }
        if !matches!(kind, "node.done" | "node.end" | "node.error") && !kind.starts_with("wait.") {
            continue;
        }
        let t = out.entry(id.into()).or_insert_with(|| Trace { status: "running", visits: 1, ..Default::default() });
        match kind {
            "node.done" | "node.end" => {
                (t.ended, t.status, t.output) = (at, "done", d["output"].clone());
                t.port = d["port"].as_str().map(str::to_string).or((kind == "node.end").then(|| "end".into()));
            }
            "node.error" => (t.ended, t.status, t.error) = (at, "error", Some(d["error"].as_str().unwrap_or("error").into())),
            _ => t.status = "waiting",
        }
    }
    out
}

/// One value in a few characters: "acme/api", "{3 keys}", "[5 items]".
pub fn short(v: &Value, max: usize) -> String {
    let s = match v {
        Value::Null => "empty".into(),
        Value::String(s) => s.clone(),
        Value::Array(a) => format!("[{}]", count(a.len(), "item")),
        Value::Object(o) if o.get("truncated").is_some_and(truthy) => "(too large)".into(),
        Value::Object(o) => format!("{{{} keys}}", o.len()),
        other => other.to_string(),
    };
    clip(&SPACES.replace_all(&s, " "), max, "...")
}

/// At most `max` characters, ending in `tail` when some were left out.
pub fn clip(s: &str, max: usize, tail: &str) -> String {
    if s.chars().count() <= max { s.into() } else { s.chars().take(max - 1).chain(tail.chars()).collect() }
}

const DATA_KEYS: [&str; 6] = ["context", "input", "payload", "args", "body", "data"];
const NOT_DATA: [&str; 10] = ["prompt", "schema", "events", "thread", "sessionId", "sideEffect", "dryRunResult", "level", "model", "effort"];

/// What a step received, name by name: its data object if it has one, else its plain settings.
pub fn received(config: Option<&Value>) -> Vec<(String, Value)> {
    let Some(config) = config.and_then(Value::as_object) else { return Vec::new() };
    let own = |o: &serde_json::Map<String, Value>| o.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    if let Some(data) = DATA_KEYS.iter().find_map(|k| config.get(*k)?.as_object().filter(|o| !o.get("truncated").is_some_and(truthy))) {
        return own(data);
    }
    let kept = config.iter().filter(|(k, v)| !NOT_DATA.contains(&k.as_str()) && **v != "" && v.as_str().is_none_or(|s| s.len() <= 200)).map(|(k, v)| (k.clone(), v.clone())).collect();
    own(&kept)
}

/// "850ms", "2.3s", "4m 12s", "2h 5m", "3d 4h".
pub fn duration(ms: i64) -> String {
    if ms < 1000 {
        return format!("{}ms", ms.max(0));
    }
    let s = ms as f64 / 1000.;
    if s < 60. {
        return if s < 10. { format!("{s:.1}s") } else { format!("{}s", s.round()) };
    }
    let m = (s / 60.) as i64;
    match (m, m / 60) {
        (0..60, _) => format!("{m}m {}s", (s % 60.).round()),
        (_, h) if h < 24 => format!("{h}h {}m", m % 60),
        (_, h) => format!("{}d {}h", h / 24, h % 24),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_condition_reads_as_a_clause_or_not_at_all() {
        let is = |e: &str, said: &str| assert_eq!(expr(e).as_deref(), Some(said), "{e}");
        is("=event.action == \"synchronize\"", "new commits were pushed");
        is("event.action != 'opened' && !state.done", "not (it was opened) and the run's state's done is not set");
        is("state.tries >= 3 || last.ok", "the run's state's tries is at least 3, or the previous step's ok is set");
        is("(input.a == null)", "the input's a is empty");
        is("event.pull_request.head.sha != \"a || b\"", "the head's sha is not \"a || b\"");
        assert_eq!(expr("len(state.items) > 2"), None);
        assert_eq!(expr("  "), None);
    }

    #[test]
    fn a_schedule_reads_as_the_form_says_it() {
        let is = |c: &str, tz: &str, said: &str| assert_eq!(cron(c, tz).as_deref(), Some(said), "{c}");
        is("0 9 * * 1-5", "Africa/Cairo", "Weekdays at 09:00 Cairo time");
        is("7 * * * *", "", "Every hour at :07");
        is("30 18 * * 5,1", "America/New_York", "Mon, Fri at 18:30 New York time");
        is("0 8 1 * *", "", "Monthly on day 1 at 08:00 server time");
        is("*/5 * * * *", "", "Every 5 minutes");
        is("15 9-17 * * 1-5", "", "Hourly at :15 from 09:00 to 17:00 on Monday to Friday");
        is("0 6 * 1,7 *", "", "At 06:00 in January, July");
        assert_eq!(cron("@daily", ""), None);
        assert_eq!(cron("0 9 * * MON", ""), None);
    }

    #[test]
    fn a_run_says_what_each_step_was_handed_last() {
        let t = traces(&[
            json!({"nodeId": "a", "type": "node.start", "at": 10, "data": {"config": {"args": {"id": 7}, "prompt": "x"}}}),
            json!({"nodeId": "a", "type": "node.done", "at": 40, "data": {"port": "ok", "output": 1}}),
            json!({"nodeId": "a", "type": "node.start", "at": 50, "data": {}}),
            json!({"nodeId": "a", "type": "wait.event", "at": 60}),
            json!({"nodeId": null, "type": "node.start", "at": 60}),
            json!({"nodeId": "b", "type": "node.error", "at": 70, "data": {"error": "no"}}),
        ]);
        assert_eq!((t["a"].status, t["a"].visits, t["a"].started), ("waiting", 2, Some(50)));
        assert_eq!((t["b"].status, t["b"].error.as_deref()), ("error", Some("no")));
        assert_eq!(received(Some(&json!({"args": {"id": 7}, "prompt": "x"}))), [("id".to_string(), json!(7))]);
        assert_eq!(received(Some(&json!({"prompt": "x", "url": "u", "empty": ""}))), [("url".to_string(), json!("u"))]);
        assert_eq!([850, 2_300, 45_000, 252_000, 7_500_000, 273_600_000].map(duration), ["850ms", "2.3s", "45s", "4m 12s", "2h 5m", "3d 4h"]);
    }
}
