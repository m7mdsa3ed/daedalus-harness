//! How a task list is read: filters, grouping, sorting, and the facts every view draws from. No
//! drawing and no store, so a saved view and the live toolbar are the same thing.

use chrono::{Datelike, Local, Months, NaiveDate, TimeDelta, TimeZone};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value, json};
use std::{
    cmp::Ordering,
    collections::{BTreeMap, HashSet},
};

pub type Day = NaiveDate;

/// A column that is null and one that is missing mean the same thing.
fn nz<'de, D: Deserializer<'de>, T: Deserialize<'de> + Default>(d: D) -> Result<T, D::Error> {
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

macro_rules! row {
    ($name:ident { $($(#[$fmeta:meta])* $field:ident: $ty:ty),* $(,)? }) => {
        #[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase", default)]
        pub struct $name { $($(#[$fmeta])* #[serde(deserialize_with = "nz")] pub $field: $ty),* }
    };
}

// The server takes no `null` status, and reads a `null` parent as "make this a top-level item".
row!(Check {
    id: String, text: String, done: bool,
    #[serde(skip_serializing_if = "Option::is_none")] status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] parent_id: Option<String>,
});
row!(Task {
    id: String, board_id: String, number: Option<i64>, #[serde(rename = "type")] kind: String, title: String,
    description: Option<String>, status_id: String, priority: String, labels: Vec<String>, assignee: Option<String>,
    parent_id: Option<String>, sprint_id: Option<String>, estimate: Option<i64>, start_at: Option<i64>,
    due_at: Option<i64>, completed_at: Option<i64>, archived: bool, checklist: Vec<Check>, custom: Map<String, Value>,
    order: i64, created_at: i64, updated_at: i64,
});
row!(FieldDef { id: String, name: String, #[serde(rename = "type")] kind: String, options: Vec<String> });
row!(BoardRow {
    id: String, name: String, key: String, description: Option<String>, project_id: Option<String>,
    color: Option<String>, order: i64, custom_fields: Vec<FieldDef>,
});
row!(Status {
    id: String, board_id: String, name: String, color: Option<String>, category: String, wip_limit: Option<i64>, order: i64,
});
row!(Sprint {
    id: String, board_id: String, name: String, goal: Option<String>, start_at: Option<i64>, end_at: Option<i64>,
    state: String, order: i64,
});
row!(SavedView { id: String, board_id: String, name: String, kind: String, config: Value, order: i64 });

pub const PRIORITIES: [&str; 5] = ["urgent", "high", "medium", "low", "lowest"];
pub const TYPES: [&str; 4] = ["task", "bug", "story", "epic"];
pub const COLORS: [&str; 8] = ["slate", "blue", "violet", "emerald", "amber", "rose", "cyan", "orange"];
pub const CATEGORIES: [(&str, &str); 3] = [("todo", "To do"), ("in_progress", "In progress"), ("done", "Done")];
pub const FIELD_TYPES: [(&str, &str); 6] = [("text", "Text"), ("number", "Number"), ("select", "Select"), ("date", "Date"), ("checkbox", "Checkbox"), ("url", "URL")];
pub const LINKS: [(&str, &str, &str); 3] = [("blocks", "Blocks", "Blocked by"), ("relates", "Relates to", "Relates to"), ("duplicates", "Duplicates", "Duplicated by")];
/// The layouts a saved view can have. Sprints is a way of planning and is never saved.
pub const KINDS: [&str; 5] = ["board", "list", "table", "calendar", "timeline"];
pub const GROUPS: [(&str, &str); 8] = [
    ("none", "Status (default)"), ("status", "Status"), ("priority", "Priority"), ("type", "Type"),
    ("assignee", "Assignee"), ("label", "Label"), ("sprint", "Sprint"), ("epic", "Epic"),
];
pub const SORTS: [(&str, &str); 8] = [
    ("manual", "Manual"), ("priority", "Priority"), ("due", "Due date"), ("created", "Created"),
    ("updated", "Updated"), ("title", "Title"), ("key", "Key"), ("estimate", "Estimate"),
];
pub const COLUMNS: [(&str, &str); 13] = [
    ("type", "Type"), ("status", "Status"), ("priority", "Priority"), ("assignee", "Assignee"), ("labels", "Labels"),
    ("sprint", "Sprint"), ("parent", "Parent"), ("estimate", "Points"), ("start", "Start"), ("due", "Due"),
    ("progress", "Checklist"), ("created", "Created"), ("updated", "Updated"),
];
const DEFAULT_COLUMNS: [&str; 7] = ["type", "status", "priority", "assignee", "labels", "due", "estimate"];
pub const DUES: [(&str, &str); 5] = [("any", "Any time"), ("overdue", "Overdue"), ("today", "Today"), ("week", "Next 7 days"), ("none", "No date")];
pub const ARCHIVED: [(&str, &str); 3] = [("hide", "Hide"), ("all", "Include"), ("only", "Only")];

/// What a table of (id, name) calls this id.
pub fn called(table: &[(&'static str, &'static str)], id: &str) -> &'static str {
    table.iter().find(|(own, _)| *own == id).map_or("", |(_, name)| name)
}

fn rank(priority: &str) -> usize {
    PRIORITIES.iter().position(|p| *p == priority).unwrap_or(2)
}

/// As a reader sorts names: without regard to case until nothing else tells them apart.
pub fn by_name(a: &str, b: &str) -> Ordering {
    a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| b.cmp(a))
}

impl Task {
    pub fn key(&self, board: &str) -> String {
        format!("{board}-{}", self.number.map_or("?".into(), |n| n.to_string()))
    }
    pub fn done(&self) -> bool {
        self.completed_at.is_some()
    }
    pub fn overdue(&self, today: Day) -> bool {
        !self.done() && self.due_at.is_some_and(|at| day_of(at) < today)
    }
    /// How many steps are done, how many there are, and how many are being worked on.
    pub fn progress(&self) -> (usize, usize, usize) {
        let count = |state: &str| self.checklist.iter().filter(|c| c.state() == state).count();
        (count("completed"), self.checklist.len(), count("in_progress"))
    }
}

impl Check {
    /// Its status, else what its box says.
    pub fn state(&self) -> &str {
        self.status.as_deref().unwrap_or(if self.done { "completed" } else { "pending" })
    }
}

// ---- days ----

pub fn day_of(ms: i64) -> Day {
    Local.timestamp_millis_opt(ms).single().unwrap_or_else(Local::now).date_naive()
}

pub fn today() -> Day {
    day_of(crate::platform::now_ms())
}

/// The middle of a day, which is the same day wherever it is read nearby.
pub fn noon(day: Day) -> i64 {
    day.and_hms_opt(12, 0, 0).and_then(|at| Local.from_local_datetime(&at).earliest()).map_or(0, |at| at.timestamp_millis())
}

/// "Dec 22".
pub fn short_day(day: Day) -> String {
    day.format("%b %-d").to_string()
}

/// "12/22/2026".
pub fn plain_day(day: Day) -> String {
    day.format("%-m/%-d/%Y").to_string()
}

/// "Tue, Dec 22".
pub fn long_day(day: Day) -> String {
    day.format("%a, %b %-d").to_string()
}

/// "Dec 22, 1:05 PM", with the year when it is another one.
pub fn moment(ms: i64) -> String {
    let at = Local.timestamp_millis_opt(ms).single().unwrap_or_else(Local::now);
    at.format(if at.year() == today().year() { "%b %-d, %-I:%M %p" } else { "%b %-d, %Y, %-I:%M %p" }).to_string()
}

/// "2026-12-22", which is how a date field keeps one.
pub fn read_day(text: &str) -> Option<Day> {
    NaiveDate::parse_from_str(text.trim(), "%Y-%m-%d").ok()
}

/// "Overdue \u{b7} Dec 20", "Today", "Tomorrow", "Dec 25".
pub fn due_label(at: Option<i64>, today: Day) -> Option<String> {
    let day = day_of(at?);
    Some(match (day - today).num_days() {
        ..0 => format!("Overdue \u{b7} {}", short_day(day)),
        0 => "Today".into(),
        1 => "Tomorrow".into(),
        _ => short_day(day),
    })
}

/// A month as whole weeks from Monday, five of them or six.
pub fn month_grid(year: i32, month: u32) -> Vec<Day> {
    let Some(first) = NaiveDate::from_ymd_opt(year, month, 1) else { return Vec::new() };
    let start = first - chrono::Days::new(first.weekday().num_days_from_monday() as u64);
    let mut days: Vec<Day> = start.iter_days().take(42).collect();
    if days[35..].iter().all(|d| d.month() != month) {
        days.truncate(35);
    }
    days
}

// ---- what a view is ----

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Filters {
    pub query: String,
    pub status_ids: Vec<String>,
    pub priorities: Vec<String>,
    pub types: Vec<String>,
    /// An empty name is nobody.
    pub assignees: Vec<String>,
    pub labels: Vec<String>,
    /// "backlog" is no sprint.
    pub sprint_ids: Vec<String>,
    /// "none" is the top level.
    pub parent_ids: Vec<String>,
    pub due: String,
    pub archived: String,
}

impl Default for Filters {
    fn default() -> Self {
        let none = Vec::new;
        Self { query: String::new(), status_ids: none(), priorities: none(), types: none(), assignees: none(), labels: none(), sprint_ids: none(), parent_ids: none(), due: "any".into(), archived: "hide".into() }
    }
}

/// The filters that hold a list, by the name each is kept under.
pub const FACETS: [&str; 7] = ["statusIds", "priorities", "types", "assignees", "labels", "sprintIds", "parentIds"];

impl Filters {
    pub fn facet(&self, name: &str) -> &Vec<String> {
        match name {
            "statusIds" => &self.status_ids,
            "priorities" => &self.priorities,
            "types" => &self.types,
            "assignees" => &self.assignees,
            "labels" => &self.labels,
            "sprintIds" => &self.sprint_ids,
            _ => &self.parent_ids,
        }
    }
    pub fn facet_mut(&mut self, name: &str) -> &mut Vec<String> {
        match name {
            "statusIds" => &mut self.status_ids,
            "priorities" => &mut self.priorities,
            "types" => &mut self.types,
            "assignees" => &mut self.assignees,
            "labels" => &mut self.labels,
            "sprintIds" => &mut self.sprint_ids,
            _ => &mut self.parent_ids,
        }
    }
    pub fn turn(&mut self, facet: &str, value: &str) {
        let list = self.facet_mut(facet);
        match list.iter().position(|v| v == value) {
            Some(at) => drop(list.remove(at)),
            None => list.push(value.into()),
        }
    }
    /// How many of them narrow the list. The words typed are not one.
    pub fn count(&self) -> usize {
        FACETS.iter().filter(|f| !self.facet(f).is_empty()).count() + (self.due != "any") as usize + (self.archived != "hide") as usize
    }
    /// Everything let go of but the words typed.
    pub fn cleared(&self) -> Self {
        Self { query: self.query.clone(), ..Default::default() }
    }

    pub fn lets(&self, task: &Task, today: Day) -> bool {
        let among = |list: &[String], value: &str| list.is_empty() || list.iter().any(|v| v == value);
        let kept = match self.archived.as_str() {
            "only" => task.archived,
            "all" => true,
            _ => !task.archived,
        };
        kept && among(&self.status_ids, &task.status_id)
            && among(&self.priorities, &task.priority)
            && among(&self.types, &task.kind)
            && among(&self.assignees, task.assignee.as_deref().unwrap_or_default())
            && (self.labels.is_empty() || self.labels.iter().any(|l| task.labels.contains(l)))
            && among(&self.sprint_ids, task.sprint_id.as_deref().unwrap_or("backlog"))
            && among(&self.parent_ids, task.parent_id.as_deref().unwrap_or("none"))
            && self.due_lets(task, today)
    }

    fn due_lets(&self, task: &Task, today: Day) -> bool {
        let ahead = task.due_at.map(|at| (day_of(at) - today).num_days());
        match (self.due.as_str(), ahead) {
            ("any", _) => true,
            ("none", ahead) => ahead.is_none(),
            (_, None) => false,
            ("overdue", Some(n)) => n < 0 && !task.done(),
            ("today", Some(n)) => n == 0,
            (_, Some(n)) => (0..7).contains(&n),
        }
    }
}

/// The words typed, looked for in the key, the title, the description, the labels and the name.
pub fn found(task: &Task, query: &str, key: &str) -> bool {
    let needle = query.trim().to_lowercase();
    let has = |text: &str| text.to_lowercase().contains(&needle);
    needle.is_empty() || has(key) || has(&task.title) || has(task.description.as_deref().unwrap_or_default()) || task.labels.iter().any(|l| has(l)) || has(task.assignee.as_deref().unwrap_or_default())
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewState {
    pub kind: String,
    pub filters: Filters,
    pub group_by: String,
    pub sort_by: String,
    pub sort_dir: String,
    pub columns: Vec<String>,
}

impl Default for ViewState {
    fn default() -> Self {
        Self::read("board", &Value::Null)
    }
}

impl ViewState {
    /// What was saved, taken with care: the server keeps it as it was written, and an older client
    /// may have written it.
    pub fn read(kind: &str, config: &Value) -> Self {
        let one = |value: &Value, of: &[(&'static str, &'static str)], or: &str| value.as_str().filter(|v| of.iter().any(|(id, _)| id == v)).unwrap_or(or).to_string();
        let strings = |value: &Value| -> Vec<String> { value.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect() };
        let f = &config["filters"];
        let mut filters = Filters { query: f["query"].as_str().unwrap_or_default().into(), due: one(&f["due"], &DUES, "any"), archived: one(&f["archived"], &ARCHIVED, "hide"), ..Default::default() };
        for name in FACETS {
            *filters.facet_mut(name) = strings(&f[name]);
        }
        let mut columns = strings(&config["columns"]);
        columns.retain(|c| COLUMNS.iter().any(|(id, _)| id == c));
        if columns.is_empty() {
            columns = DEFAULT_COLUMNS.map(str::to_string).to_vec();
        }
        Self {
            kind: if KINDS.contains(&kind) { kind } else { "board" }.into(),
            filters,
            group_by: one(&config["groupBy"], &GROUPS, "none"),
            sort_by: one(&config["sortBy"], &SORTS, "manual"),
            sort_dir: if config["sortDir"] == "desc" { "desc" } else { "asc" }.into(),
            columns,
        }
    }

    pub fn config(&self) -> Value {
        json!({"filters": self.filters, "groupBy": self.group_by, "sortBy": self.sort_by, "sortDir": self.sort_dir, "columns": self.columns})
    }

    /// Put a table column in or take it out. They keep the table's own order.
    pub fn turn_column(&mut self, column: &str) {
        let on = self.columns.iter().any(|c| c == column);
        self.columns = if on {
            self.columns.iter().filter(|c| *c != column).cloned().collect()
        } else {
            COLUMNS.iter().filter(|(id, _)| *id == column || self.columns.iter().any(|c| c == id)).map(|(id, _)| id.to_string()).collect()
        };
    }

    /// A table heading was pressed: sort by it, or turn it round.
    pub fn sort_on(&mut self, by: &str) {
        self.sort_dir = if self.sort_by == by && self.sort_dir == "asc" { "desc" } else { "asc" }.into();
        self.sort_by = by.into();
    }
}

pub fn sort(tasks: &mut [Task], by: &str, dir: &str) {
    let compare = |a: &Task, b: &Task| match by {
        "priority" => rank(&a.priority).cmp(&rank(&b.priority)),
        "due" => a.due_at.unwrap_or(i64::MAX).cmp(&b.due_at.unwrap_or(i64::MAX)),
        "created" => a.created_at.cmp(&b.created_at),
        "updated" => b.updated_at.cmp(&a.updated_at),
        "title" => by_name(&a.title, &b.title),
        "key" => a.number.unwrap_or(0).cmp(&b.number.unwrap_or(0)),
        "estimate" => b.estimate.unwrap_or(-1).cmp(&a.estimate.unwrap_or(-1)),
        _ => a.order.cmp(&b.order),
    };
    tasks.sort_by(|a, b| {
        let way = compare(a, b);
        (if dir == "desc" { way.reverse() } else { way }).then(a.number.unwrap_or(0).cmp(&b.number.unwrap_or(0)))
    });
}

// ---- groups ----

#[derive(Clone, Debug, PartialEq)]
pub struct Group {
    pub id: String,
    pub label: String,
    pub color: Option<String>,
    pub tasks: Vec<Task>,
}

/// A sorted list in groups. An empty column is kept, because a task can be added to it.
pub fn group(tasks: &[Task], by: &str, statuses: &[Status], sprints: &[Sprint], all: &[Task]) -> Vec<Group> {
    let mut held: BTreeMap<String, Vec<Task>> = BTreeMap::new();
    for task in tasks {
        let keys: Vec<String> = match by {
            "priority" => vec![task.priority.clone()],
            "type" => vec![task.kind.clone()],
            "assignee" => vec![task.assignee.clone().unwrap_or_default()],
            "label" if task.labels.is_empty() => vec![String::new()],
            "label" => task.labels.clone(),
            "sprint" => vec![task.sprint_id.clone().unwrap_or_default()],
            "epic" => vec![task.parent_id.clone().unwrap_or_default()],
            _ => vec![task.status_id.clone()],
        };
        for key in keys {
            held.entry(key).or_default().push(task.clone());
        }
    }
    let mut out = Vec::new();
    let mut take = |id: &str, label: &str, color: Option<String>, empty: bool| {
        let tasks = held.remove(id);
        if empty || tasks.is_some() {
            out.push(Group { id: id.into(), label: label.into(), color, tasks: tasks.unwrap_or_default() });
        }
    };
    match by {
        "priority" => PRIORITIES.iter().for_each(|p| take(p, &crate::tools::capital(p), None, false)),
        "type" => ["epic", "story", "task", "bug"].iter().for_each(|t| take(t, &crate::tools::capital(t), None, false)),
        "sprint" => {
            for state in ["active", "planned", "closed"] {
                sprints.iter().filter(|s| s.state == state).for_each(|s| take(&s.id, &s.name, None, false));
            }
            take("", "Backlog", None, false);
        }
        "epic" => {
            let mut parents: Vec<&Task> = all.iter().filter(|t| tasks.iter().any(|c| c.parent_id.as_ref() == Some(&t.id))).collect();
            parents.sort_by_key(|t| t.number.unwrap_or(0));
            parents.iter().for_each(|t| take(&t.id, &t.title, None, false));
            let lost: HashSet<&String> = tasks.iter().filter_map(|t| t.parent_id.as_ref()).filter(|id| !all.iter().any(|t| t.id == **id)).collect();
            lost.into_iter().for_each(|id| take(id, "Unknown parent", None, false));
            take("", "No parent", None, false);
        }
        "assignee" | "label" => {
            let mut names: Vec<String> = tasks.iter().flat_map(|t| if by == "label" { t.labels.clone() } else { t.assignee.clone().into_iter().collect() }).collect();
            names.sort_by(|a, b| by_name(a, b));
            names.dedup();
            names.iter().filter(|n| !n.is_empty()).for_each(|n| take(n, n, None, false));
            take("", if by == "label" { "No label" } else { "Unassigned" }, None, false);
        }
        _ => statuses.iter().for_each(|s| take(&s.id, &s.name, s.color.clone(), true)),
    }
    out
}

/// What a task made inside a group takes from it.
pub fn inherits(by: &str, id: &str) -> Value {
    match by {
        "priority" => json!({"priority": id}),
        "type" => json!({"type": id}),
        _ if id.is_empty() => json!({}),
        "assignee" => json!({"assignee": id}),
        "label" => json!({"labels": [id]}),
        "sprint" => json!({"sprintId": id}),
        "epic" => json!({"parentId": id}),
        _ => json!({"statusId": id}),
    }
}

/// The names and labels in use, for the pickers.
pub fn facets(tasks: &[Task]) -> (Vec<String>, Vec<String>) {
    let tidy = |mut names: Vec<String>| {
        names.retain(|n| !n.is_empty());
        names.sort_by(|a, b| by_name(a, b));
        names.dedup();
        names
    };
    (tidy(tasks.iter().filter_map(|t| t.assignee.clone()).collect()), tidy(tasks.iter().flat_map(|t| t.labels.clone()).collect()))
}

pub fn points<'a>(tasks: impl IntoIterator<Item = &'a Task>) -> i64 {
    tasks.into_iter().filter_map(|t| t.estimate).sum()
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Progress {
    pub total: usize,
    pub done: usize,
    pub points: i64,
    pub done_points: i64,
}

impl Progress {
    pub fn percent(&self) -> u32 {
        if self.total == 0 { 0 } else { (self.done as f32 / self.total as f32 * 100.).round() as u32 }
    }
}

/// How far a sprint has come, by which of its tasks are in a column that means done.
pub fn sprint_progress(tasks: &[Task], sprint: &str, statuses: &[Status]) -> Progress {
    let mut p = Progress::default();
    for task in tasks.iter().filter(|t| t.sprint_id.as_deref() == Some(sprint) && !t.archived) {
        let worth = task.estimate.unwrap_or(0);
        p.total += 1;
        p.points += worth;
        if statuses.iter().any(|s| s.id == task.status_id && s.category == "done") {
            p.done += 1;
            p.done_points += worth;
        }
    }
    p
}

/// "Mo Saeed" is MS, "noah" is N.
pub fn initials(name: &str) -> String {
    let parts: Vec<&str> = name.split(|c: char| c.is_whitespace() || "._-".contains(c)).filter(|p| !p.is_empty()).collect();
    let first = |part: &str| part.chars().next().map_or(String::new(), |c| c.to_uppercase().collect());
    match parts.as_slice() {
        [] => "?".into(),
        [one] => first(one),
        [one, .., last] => first(one) + &first(last),
    }
}

/// A task and everything under it, none of which can be its parent.
pub fn family(id: &str, all: &[Task]) -> HashSet<String> {
    let mut out = HashSet::from([id.to_string()]);
    loop {
        let more: Vec<String> = all.iter().filter(|t| t.parent_id.as_ref().is_some_and(|p| out.contains(p)) && !out.contains(&t.id)).map(|t| t.id.clone()).collect();
        if more.is_empty() {
            return out;
        }
        out.extend(more);
    }
}

/// A board's key as its name suggests it: the initials of several words, or the start of one.
pub fn guess_key(name: &str) -> String {
    let plain: String = name.to_uppercase().chars().map(|c| if c.is_ascii_uppercase() || c.is_ascii_digit() { c } else { ' ' }).collect();
    let words: Vec<&str> = plain.split_whitespace().collect();
    match words.as_slice() {
        [] => String::new(),
        [one] => one.chars().take(4).collect(),
        many => many.iter().filter_map(|w| w.chars().next()).take(4).collect(),
    }
}

// ---- moving cards ----

/// Where in a column a carried card would land. `cards` are where each lies, its top and its height,
/// and `held` is where the carried one is drawn. `place` is the top of the gap it has here already: a
/// neighbour gives way once the near edge of the card is past its middle, and takes its place back
/// the same way, so nothing trembles between the two. With no gap here yet the middles are compared.
pub fn slot(cards: &[(String, f32, f32)], id: &str, held: (f32, f32), place: Option<f32>) -> usize {
    let (top, bottom) = (held.0, held.0 + held.1);
    let edge = |lies: f32| place.map_or((top + bottom) / 2., |place| if lies < place { top } else { bottom });
    cards.iter().filter(|(own, _, _)| own != id).filter(|(_, lies, tall)| lies + tall / 2. < edge(*lies)).count()
}

/// Where columns `step` apart come to rest nearest to `at`. Both are offsets, so they run below nothing.
pub fn snapped(at: f32, step: f32, most: f32) -> f32 {
    ((at / step).round() * step).clamp(-most.max(0.), 0.)
}

/// The columns a move changes, each in its new order.
pub fn moved(columns: &[(String, Vec<String>)], id: &str, to: &str, at: usize) -> BTreeMap<String, Vec<String>> {
    let mut out = BTreeMap::new();
    for (status, ids) in columns {
        let mut next: Vec<String> = ids.iter().filter(|i| *i != id).cloned().collect();
        if status == to {
            next.insert(at.min(next.len()), id.into());
        }
        if next != *ids {
            out.insert(status.clone(), next);
        }
    }
    out
}

/// Where the keys send a card: a column, and its place among the others there. Nothing past the end of either.
pub fn carried(columns: &[(String, Vec<String>)], id: &str, across: isize, down: isize) -> Option<(String, usize)> {
    let (column, at) = columns.iter().enumerate().find_map(|(n, (_, ids))| Some((n, ids.iter().position(|i| i == id)?)))?;
    let to = column.checked_add_signed(across).filter(|n| *n < columns.len())?;
    if to != column {
        return Some((columns[to].0.clone(), at.min(columns[to].1.len())));
    }
    let next = at.checked_add_signed(down).filter(|n| *n != at && *n < columns[to].1.len())?;
    Some((columns[to].0.clone(), next))
}

/// What stands at the same height in the nearest column to this side that has anything, or the last of it.
pub fn across(columns: &[Vec<String>], id: &str, by: isize) -> Option<String> {
    let (mut column, at) = columns.iter().enumerate().find_map(|(n, ids)| Some((n, ids.iter().position(|i| i == id)?)))?;
    loop {
        column = column.checked_add_signed(by).filter(|n| by != 0 && *n < columns.len())?;
        if let Some(last) = columns[column].len().checked_sub(1) {
            return Some(columns[column][at.min(last)].clone());
        }
    }
}

/// Where a key leads in a month of days, each a head and what stands under it: along one day, out of it into the
/// week above or below, and sideways to the day beside.
pub fn led(days: &[Vec<String>], id: &str, key: &str) -> Option<String> {
    let (n, at) = days.iter().enumerate().find_map(|(n, own)| Some((n, own.iter().position(|i| i == id)?)))?;
    let head = |n: usize| days.get(n).and_then(|d| d.first()).cloned();
    match key {
        "down" => days[n].get(at + 1).cloned().or_else(|| head(n + 7)),
        "up" if at > 0 => days[n].get(at - 1).cloned(),
        "up" => days[n.checked_sub(7)?].last().cloned(),
        "left" => head(n.checked_sub(1)?),
        "right" => head(n + 1),
        "home" => head(n - n % 7),
        "end" => head(n - n % 7 + 6),
        _ => None,
    }
}

/// The day a key leads to from another in a month to pick from.
pub fn day_by(day: Day, key: &str) -> Option<Day> {
    let on = |n: i64| day.checked_add_signed(TimeDelta::days(n));
    let past = day.weekday().num_days_from_monday() as i64;
    match key {
        "left" => on(-1),
        "right" => on(1),
        "up" => on(-7),
        "down" => on(7),
        "home" => on(-past),
        "end" => on(6 - past),
        "pageup" => day.checked_sub_months(Months::new(1)),
        "pagedown" => day.checked_add_months(Months::new(1)),
        _ => None,
    }
}

/// Put the tasks a filter hides back among the ones it shows, each after as many of them as it was
/// after before.
fn weave(full: &[&Task], shown: &[String], moved: &HashSet<&String>) -> Vec<String> {
    let mut hidden: Vec<(usize, String)> = Vec::new();
    let mut seen = 0;
    for task in full.iter().filter(|t| !moved.contains(&t.id) || shown.contains(&t.id)) {
        if shown.contains(&task.id) { seen += 1 } else { hidden.push((seen, task.id.clone())) }
    }
    let mut hidden = hidden.into_iter().peekable();
    let mut out = Vec::new();
    for (n, id) in shown.iter().enumerate() {
        while let Some((_, own)) = hidden.next_if(|(after, _)| *after == n) {
            out.push(own);
        }
        out.push(id.clone());
    }
    out.extend(hidden.map(|(_, id)| id));
    out
}

/// The whole board's order after a move, column by column: (task, column, place in it).
pub fn reorder(tasks: &[Task], statuses: &[Status], change: &BTreeMap<String, Vec<String>>) -> Vec<(String, String, usize)> {
    let touched: HashSet<&String> = change.values().flatten().collect();
    let mut out = Vec::new();
    for status in statuses {
        let mut column: Vec<&Task> = tasks.iter().filter(|t| t.status_id == status.id).collect();
        column.sort_by_key(|t| t.order);
        let ids = match change.get(&status.id) {
            Some(shown) => weave(&column, shown, &touched),
            None => column.iter().filter(|t| !touched.contains(&t.id)).map(|t| t.id.clone()).collect(),
        };
        out.extend(ids.into_iter().enumerate().map(|(n, id)| (id, status.id.clone(), n)));
    }
    out
}

/// A change drawn before the server answers it, by the server's own rules: a column that means done
/// completes a task, and a step's status decides its box.
pub fn foresee(task: &mut Value, patch: &Value, done: &HashSet<String>, now: i64) {
    let was = task["statusId"].clone();
    for (key, value) in patch.as_object().into_iter().flatten() {
        match key.as_str() {
            "custom" => {
                for (field, value) in value.as_object().into_iter().flatten() {
                    task["custom"][field] = value.clone();
                }
            }
            "checklist" => {
                let steps = value.as_array().into_iter().flatten().enumerate().map(|(n, step)| {
                    let mut step = step.clone();
                    let state = step["status"].as_str().unwrap_or(if step["done"] == true { "completed" } else { "pending" }).to_string();
                    if step["id"].is_null() {
                        step["id"] = json!(format!("pending-{n}"));
                    }
                    step["done"] = json!(state == "completed");
                    step["status"] = json!(state);
                    step
                });
                task["checklist"] = steps.collect();
            }
            _ => task[key] = value.clone(),
        }
    }
    if task["statusId"] != was {
        let ends = task["statusId"].as_str().is_some_and(|s| done.contains(s));
        task["completedAt"] = if !ends { Value::Null } else if task["completedAt"].is_null() { json!(now) } else { task["completedAt"].clone() };
    }
    task["updatedAt"] = json!(now);
}

/// One line of a task's history in words.
pub fn describe(entry: &Value, statuses: &[Status], sprints: &[Sprint], all: &[Task], key: &str) -> String {
    let (from, to) = (&entry["from"], &entry["to"]);
    let word = |v: &Value| v.as_str().map_or_else(|| v.to_string(), str::to_string);
    let status = |v: &Value| statuses.iter().find(|s| *v == *s.id).map_or("another column".to_string(), |s| s.name.clone());
    let task = |v: &Value| all.iter().find(|t| *v == *t.id).map_or("a task".to_string(), |t| t.key(key));
    let date = |v: &Value| v.as_i64().map_or("none".to_string(), |at| plain_day(day_of(at)));
    match entry["field"].as_str().unwrap_or_default() {
        "created" => "created the task".into(),
        "commented" => "commented".into(),
        "thread" => "started a thread on this task".into(),
        "description" => "edited the description".into(),
        "statusId" => format!("moved from {} to {}", status(from), status(to)),
        "title" => format!("renamed to \u{201c}{}\u{201d}", word(to)),
        "priority" => format!("set priority to {}", crate::tools::capital(&word(to))),
        "type" => format!("changed type to {}", crate::tools::capital(&word(to))),
        "assignee" => to.as_str().filter(|n| !n.is_empty()).map_or("unassigned".into(), |n| format!("assigned to {n}")),
        "labels" => {
            let labels: Vec<&str> = to.as_array().into_iter().flatten().filter_map(Value::as_str).collect();
            format!("set labels to {}", if labels.is_empty() { "none".into() } else { labels.join(", ") })
        }
        "parentId" if to.is_null() => "detached from its parent".into(),
        "parentId" => format!("moved under {}", task(to)),
        "sprintId" if to.is_null() => "moved to the backlog".into(),
        "sprintId" => format!("moved to {}", sprints.iter().find(|s| *to == *s.id).map_or("a sprint", |s| &s.name)),
        "estimate" if to.is_null() => "cleared the estimate".into(),
        "estimate" => format!("estimated {to} points"),
        "startAt" => format!("set the start to {}", date(to)),
        "dueAt" => format!("set the due date to {}", date(to)),
        "archived" => if *to == true { "archived the task" } else { "restored the task" }.into(),
        "boardId" => "moved to another board".into(),
        "linked" => match LINKS.iter().find(|l| to["kind"] == *l.0) {
            Some((_, out, inward)) => format!("{} {}", if to["inbound"] == true { inward } else { out }.to_lowercase(), task(&to["taskId"])),
            None => "linked a task".into(),
        },
        other => format!("changed {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 86_400_000;

    fn task(id: &str, status: &str, order: i64) -> Task {
        Task { id: id.into(), status_id: status.into(), order, priority: "medium".into(), kind: "task".into(), ..Default::default() }
    }
    fn status(id: &str, category: &str) -> Status {
        Status { id: id.into(), name: id.to_uppercase(), category: category.into(), ..Default::default() }
    }
    fn ids(tasks: &[Task]) -> Vec<&str> {
        tasks.iter().map(|t| t.id.as_str()).collect()
    }
    fn strings(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_due_date_reads_from_today() {
        let day = Day::from_ymd_opt(2026, 12, 22).unwrap();
        let said = |ahead: i64| due_label(Some(noon(day) + ahead * DAY), day).unwrap();
        assert_eq!([-2, 0, 1, 3].map(said), ["Overdue \u{b7} Dec 20", "Today", "Tomorrow", "Dec 25"]);
        assert_eq!(due_label(None, day), None);
    }

    #[test]
    fn the_keys_carry_a_card_as_far_as_there_is_somewhere_to_go() {
        let columns = [("todo".to_string(), strings(&["a", "b", "c"])), ("doing".into(), strings(&["d"])), ("done".into(), vec![])];
        let to = |id: &str, across: isize, down: isize| carried(&columns, id, across, down);
        assert_eq!((to("a", 0, 1), to("c", 0, -1)), (Some(("todo".into(), 1)), Some(("todo".into(), 1))));
        assert_eq!([to("a", 0, -1), to("c", 0, 1), to("a", -1, 0), to("gone", 1, 0)], [None, None, None, None]);
        // At the same height, or under the last where the column is shorter.
        assert_eq!((to("c", 1, 0), to("d", 1, 0), to("d", -1, 0)), (Some(("doing".into(), 1)), Some(("done".into(), 0)), Some(("todo".into(), 0))));
        // Handed to what a drop hands it to, it is one step.
        assert_eq!(moved(&columns, "a", "todo", 1), BTreeMap::from([("todo".to_string(), strings(&["b", "a", "c"]))]));
    }

    #[test]
    fn the_arrows_pass_over_an_empty_column() {
        let columns = [strings(&["a", "b", "c"]), vec![], strings(&["d", "e"]), vec![]];
        let to = |id: &str, by: isize| across(&columns, id, by);
        assert_eq!((to("c", 1).as_deref(), to("a", 1).as_deref(), to("e", -1).as_deref()), (Some("e"), Some("d"), Some("b")));
        assert_eq!([to("d", 1), to("a", -1), to("gone", 1), to("a", 0)], [None, None, None, None]);
    }

    #[test]
    fn a_month_is_gone_through_by_day_and_by_what_is_due() {
        let days: Vec<Vec<String>> = (0..14).map(|n| if n == 1 { strings(&["1", "a", "b"]) } else { vec![n.to_string()] }).collect();
        let to = |id: &str, key: &str| led(&days, id, key);
        assert_eq!((to("1", "down").as_deref(), to("b", "down").as_deref(), to("8", "up").as_deref()), (Some("a"), Some("8"), Some("b")));
        assert_eq!((to("a", "right").as_deref(), to("a", "left").as_deref(), to("9", "home").as_deref(), to("a", "end").as_deref()), (Some("2"), Some("0"), Some("7"), Some("6")));
        assert_eq!([to("0", "left"), to("0", "up"), to("13", "down"), to("13", "right"), to("0", "x")], [None, None, None, None, None]);
    }

    #[test]
    fn a_day_is_reached_with_the_keys_and_a_shorter_month_ends_sooner() {
        let day = |m: u32, d: u32| Day::from_ymd_opt(2026, m, d).unwrap();
        // A Tuesday.
        let to = |key: &str| day_by(day(3, 31), key);
        assert_eq!([to("left"), to("down"), to("home"), to("end"), to("pageup")], [Some(day(3, 30)), Some(day(4, 7)), Some(day(3, 30)), Some(day(4, 5)), Some(day(2, 28))]);
        assert_eq!(to("a"), None);
    }

    #[test]
    fn a_month_is_whole_weeks_from_monday() {
        let december = month_grid(2026, 12);
        assert_eq!((december.len(), december[0]), (35, Day::from_ymd_opt(2026, 11, 30).unwrap()));
        // It starts on a Sunday and has thirty-one days, so it needs a sixth week.
        assert_eq!(month_grid(2026, 3).len(), 42);
    }

    #[test]
    fn each_filter_narrows_and_none_of_them_hides_only_the_archived() {
        let day = Day::from_ymd_opt(2026, 12, 22).unwrap();
        let mut t = task("a", "todo", 0);
        (t.labels, t.due_at) = (strings(&["ui"]), Some(noon(day) - DAY));
        let lets = |edit: &dyn Fn(&mut Filters)| {
            let mut f = Filters::default();
            edit(&mut f);
            f.lets(&t, day)
        };
        assert!(lets(&|_| {}));
        assert!(lets(&|f| f.assignees = strings(&[""])) && !lets(&|f| f.assignees = strings(&["Mo"])));
        assert!(lets(&|f| f.sprint_ids = strings(&["backlog"])) && lets(&|f| f.parent_ids = strings(&["none"])));
        assert!(lets(&|f| f.labels = strings(&["api", "ui"])) && !lets(&|f| f.labels = strings(&["api"])));
        assert!(lets(&|f| f.due = "overdue".into()) && !lets(&|f| f.due = "week".into()) && !lets(&|f| f.due = "none".into()));
        assert!(!lets(&|f| f.archived = "only".into()));
        let mut f = Filters { query: "x".into(), ..Default::default() };
        f.turn("types", "bug");
        f.due = "today".into();
        assert_eq!((f.count(), f.cleared().count(), f.cleared().query.as_str()), (2, 0, "x"));
    }

    #[test]
    fn a_saved_view_comes_back_as_it_was_and_a_broken_one_as_the_default() {
        let mut view = ViewState { kind: "table".into(), ..Default::default() };
        view.filters.turn("labels", "ui");
        view.sort_on("due");
        view.sort_on("due");
        view.turn_column("sprint");
        assert_eq!((view.sort_dir.as_str(), &view.columns[5]), ("desc", &"sprint".to_string()));
        assert_eq!(ViewState::read("table", &view.config()), view);
        let broken = json!({"filters": {"labels": [1, "ui"], "due": "soon"}, "groupBy": "colour", "columns": ["nope"]});
        let read = ViewState::read("cube", &broken);
        assert_eq!((read.kind.as_str(), read.group_by.as_str(), read.filters.due.as_str(), read.filters.labels), ("board", "none", "any", strings(&["ui"])));
        assert_eq!(read.columns.len(), 7);
    }

    #[test]
    fn sorting_puts_what_has_no_date_last_and_turns_round() {
        let mut tasks = vec![task("none", "t", 0), task("late", "t", 1), task("soon", "t", 2)];
        (tasks[1].due_at, tasks[2].due_at) = (Some(9), Some(3));
        sort(&mut tasks, "due", "asc");
        assert_eq!(ids(&tasks), ["soon", "late", "none"]);
        sort(&mut tasks, "due", "desc");
        assert_eq!(ids(&tasks), ["none", "late", "soon"]);
        tasks[0].priority = "urgent".into();
        sort(&mut tasks, "priority", "asc");
        assert_eq!(tasks[0].id, "none");
    }

    #[test]
    fn groups_keep_an_empty_column_and_name_what_has_no_group() {
        let mut tasks = vec![task("a", "todo", 0), task("b", "todo", 1)];
        tasks[0].labels = strings(&["ui", "Api"]);
        let statuses = [status("todo", "todo"), status("done", "done")];
        let named = |by: &str| group(&tasks, by, &statuses, &[], &tasks).iter().map(|g| (g.label.clone(), g.tasks.len())).collect::<Vec<_>>();
        assert_eq!(named("status"), [("TODO".into(), 2), ("DONE".into(), 0)]);
        assert_eq!(named("label"), [("Api".into(), 1), ("ui".into(), 1), ("No label".into(), 1)]);
        assert_eq!(named("sprint"), [("Backlog".into(), 2)]);
        assert_eq!((inherits("label", "ui"), inherits("sprint", "")), (json!({"labels": ["ui"]}), json!({})));
    }

    #[test]
    fn a_held_card_goes_after_every_card_whose_middle_it_has_passed() {
        let cards = [("a".to_string(), 0., 100.), ("held".to_string(), 108., 60.), ("b".to_string(), 176., 100.)];
        // No gap here yet: the middle of the carried card, twenty tall, against theirs.
        assert_eq!([0., 50., 190., 220., 890.].map(|top| slot(&cards, "held", (top, 20.), None)), [0, 1, 1, 2, 2]);
        assert_eq!(slot(&[], "held", (40., 20.), None), 0);
    }

    #[test]
    fn columns_come_to_rest_at_the_nearest_one_and_never_past_the_last() {
        assert_eq!([0., -90., -170., -580., -900.].map(|at| snapped(at, 300., 650.)), [0., 0., -300., -600., -650.]);
        assert_eq!(snapped(-20., 300., 0.), 0.);
    }

    #[test]
    fn a_neighbour_gives_way_at_its_middle_and_takes_its_place_back_there() {
        // A tall card over a short one. Its foot passes the middle of the other long before its own middle does.
        let below = [("held".to_string(), 0., 180.), ("b".to_string(), 188., 100.)];
        assert_eq!([0., 50., 70.].map(|top| slot(&below, "held", (top, 180.), Some(0.))), [0, 0, 1]);
        // They have changed places, and the same hand keeps it so until its head is back over that middle.
        let above = [("held".to_string(), 108., 180.), ("b".to_string(), 0., 100.)];
        assert_eq!([70., 51., 40.].map(|top| slot(&above, "held", (top, 180.), Some(108.))), [1, 1, 0]);
    }

    #[test]
    fn a_move_changes_both_columns_and_a_drop_where_it_was_changes_none() {
        let columns = [("todo".to_string(), strings(&["a", "b", "c"])), ("done".to_string(), strings(&[]))];
        assert!(moved(&columns, "b", "todo", 1).is_empty());
        assert_eq!(moved(&columns, "a", "todo", 2)["todo"], ["b", "c", "a"]);
        let across = moved(&columns, "b", "done", 5);
        assert_eq!((across["todo"].clone(), across["done"].clone()), (strings(&["a", "c"]), strings(&["b"])));
    }

    #[test]
    fn a_hidden_task_keeps_its_place_when_the_ones_around_it_move() {
        let tasks = [task("a", "todo", 0), task("hidden", "todo", 1), task("b", "todo", 2), task("c", "todo", 3), task("d", "done", 0)];
        let statuses = [status("todo", "todo"), status("done", "done")];
        let order = |change: &BTreeMap<String, Vec<String>>, column: &str| reorder(&tasks, &statuses, change).into_iter().filter(|(_, s, _)| s == column).map(|(id, _, _)| id).collect::<Vec<_>>();
        let within = BTreeMap::from([("todo".to_string(), strings(&["b", "a", "c"]))]);
        assert_eq!(order(&within, "todo"), ["b", "hidden", "a", "c"]);
        assert_eq!(order(&within, "done"), ["d"]);
        let across = BTreeMap::from([("todo".to_string(), strings(&["b", "c"])), ("done".to_string(), strings(&["a", "d"]))]);
        assert_eq!((order(&across, "todo"), order(&across, "done")), (strings(&["hidden", "b", "c"]), strings(&["a", "d"])));
    }

    #[test]
    fn a_change_is_foreseen_by_the_servers_rules() {
        let done = HashSet::from(["done".to_string()]);
        let mut row = json!({"statusId": "todo", "completedAt": null, "custom": {"a": 1}});
        foresee(&mut row, &json!({"statusId": "done", "custom": {"b": 2}, "checklist": [{"text": "x", "done": false, "status": "completed"}]}), &done, 7);
        assert_eq!((&row["completedAt"], &row["custom"], &row["checklist"][0]["done"]), (&json!(7), &json!({"a": 1, "b": 2}), &json!(true)));
        foresee(&mut row, &json!({"title": "y"}), &done, 9);
        assert_eq!(row["completedAt"], 7);
        foresee(&mut row, &json!({"statusId": "todo"}), &done, 9);
        assert!(row["completedAt"].is_null());
    }

    #[test]
    fn a_step_has_three_states_and_an_old_one_reads_as_its_box() {
        let t: Task = serde_json::from_value(json!({"checklist": [{"done": true}, {"status": "in_progress"}, {"text": "x"}], "archived": null})).unwrap();
        assert_eq!(t.progress(), (1, 3, 1));
    }

    #[test]
    fn names_keys_and_families() {
        assert_eq!(["Mo Saeed", "noah", "ada.b.lovelace", " "].map(initials), ["MS", "N", "AL", "?"]);
        assert_eq!(["Web platform", "Lexer", "a b c d e", "!"].map(guess_key), ["WP", "LEXE", "ABCD", ""]);
        let mut all = [task("a", "t", 0), task("b", "t", 1), task("c", "t", 2)];
        (all[1].parent_id, all[2].parent_id) = (Some("a".into()), Some("b".into()));
        assert_eq!((family("a", &all).len(), family("c", &all).len()), (3, 1));
    }

    #[test]
    fn a_sprint_counts_what_is_done_by_its_column() {
        let statuses = [status("todo", "todo"), status("done", "done")];
        let mut tasks = [task("a", "todo", 0), task("b", "done", 0), task("c", "done", 1)];
        tasks.iter_mut().for_each(|t| (t.sprint_id, t.estimate) = (Some("s".into()), Some(3)));
        tasks[2].archived = true;
        let p = sprint_progress(&tasks, "s", &statuses);
        assert_eq!(p, Progress { total: 2, done: 1, points: 6, done_points: 3 });
        assert_eq!(p.percent(), 50);
    }

    #[test]
    fn history_reads_as_the_web_client_writes_it() {
        let mut one = task("a", "todo", 0);
        one.number = Some(4);
        let (statuses, all) = ([status("todo", "todo"), status("done", "done")], [one]);
        let said = |entry: Value| describe(&entry, &statuses, &[], &all, "BRD");
        assert_eq!(said(json!({"field": "statusId", "from": "todo", "to": "done"})), "moved from TODO to DONE");
        assert_eq!(said(json!({"field": "linked", "to": {"kind": "blocks", "taskId": "a", "inbound": true}})), "blocked by BRD-4");
        assert_eq!(said(json!({"field": "sprintId", "to": null})), "moved to the backlog");
        assert_eq!(said(json!({"field": "labels", "to": []})), "set labels to none");
        assert_eq!(said(json!({"field": "listId", "to": "x"})), "changed listId");
    }
}
