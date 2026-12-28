//! Calls on the MCP servers Google runs for its own apps: which app, what was done there, and the answer as
//! letters, events, files and the like instead of data. To teach it a tool, add a line to its app's table; an
//! answer it cannot read is left to the view every other server has. The drawing is panes/google.

use super::{Tool, any, harness, identity, parse_mcp, whole_reply};
use crate::{fold::text, ui, wire::one_line};
use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, Timelike as _};
use serde_json::{Map, Value};
use std::{
    cell::RefCell,
    collections::HashMap,
    hash::{DefaultHasher, Hash as _, Hasher as _},
    rc::Rc,
};

/// How many of a list are read. The rest are in the raw data.
const MOST: usize = 50;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Service {
    Gmail,
    Calendar,
    Drive,
    Docs,
    Sheets,
    Slides,
    Chat,
    Tasks,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Act {
    Read,
    Write,
    /// It leaves for somebody else.
    Send,
    Delete,
}

use Act::{Delete, Read, Send, Write};

type Known = (&'static str, Act, &'static str);

const GMAIL: &[Known] = &[
    ("search_threads", Read, "Search mail"),
    ("get_thread", Read, "Read a conversation"),
    ("get_message", Read, "Read a message"),
    ("list_drafts", Read, "List drafts"),
    ("get_draft", Read, "Read a draft"),
    ("list_labels", Read, "List labels"),
    ("list_filters", Read, "List filters"),
    ("create_draft", Write, "Write a draft"),
    ("update_draft", Write, "Change a draft"),
    ("send_message", Send, "Send mail"),
    ("reply", Send, "Reply"),
    ("forward", Send, "Forward"),
    ("label_thread", Write, "Label a conversation"),
    ("unlabel_thread", Write, "Remove labels from a conversation"),
    ("label_message", Write, "Label a message"),
    ("unlabel_message", Write, "Remove labels from a message"),
    ("update_message_labels", Write, "Change a message's labels"),
    ("apply_sensitive_thread_label", Delete, "Move a conversation out of the inbox"),
    ("apply_sensitive_message_label", Delete, "Move a message out of the inbox"),
    ("trash_thread", Delete, "Move a conversation to Trash"),
    ("untrash_thread", Write, "Take a conversation out of Trash"),
    ("trash_message", Delete, "Move a message to Trash"),
    ("untrash_message", Write, "Take a message out of Trash"),
    ("mark_thread_spam", Delete, "Mark a conversation as spam"),
    ("unmark_thread_spam", Write, "Mark a conversation as not spam"),
    ("mark_message_spam", Delete, "Mark a message as spam"),
    ("unmark_message_spam", Write, "Mark a message as not spam"),
    ("create_label", Write, "Create a label"),
    ("update_label", Write, "Change a label"),
    ("create_filter", Write, "Create a filter"),
];
const CALENDAR: &[Known] = &[
    ("list_events", Read, "List events"),
    ("search_events", Read, "Search events"),
    ("get_event", Read, "Read an event"),
    ("list_calendars", Read, "List calendars"),
    ("suggest_time", Read, "Find a free time"),
    ("create_event", Write, "Create an event"),
    ("update_event", Write, "Change an event"),
    ("respond_to_event", Send, "Answer an invitation"),
    ("delete_event", Delete, "Delete an event"),
];
const DRIVE: &[Known] = &[
    ("search_files", Read, "Search files"),
    ("list_recent_files", Read, "List recent files"),
    ("get_file_metadata", Read, "Look up a file"),
    ("read_file_content", Read, "Read a file"),
    ("download_file_content", Read, "Download a file"),
    ("get_file_permissions", Read, "See who has a file"),
    ("list_file_revisions", Read, "List a file's versions"),
    ("list_shared_drives", Read, "List shared drives"),
    ("get_shared_drive_metadata", Read, "Look up a shared drive"),
    ("create_file", Write, "Create a file"),
    ("copy_file", Write, "Copy a file"),
    ("update_file", Write, "Change a file"),
    ("upload_file_revision", Write, "Upload a new version"),
    ("add_comment_reply", Write, "Reply to a comment"),
    ("resolve_comment_thread", Write, "Resolve a comment"),
    ("share_file", Send, "Share a file"),
    ("request_access", Send, "Ask for access to a file"),
    ("trash_file", Delete, "Move a file to Trash"),
];
const DOCS: &[Known] = &[("read_doc", Read, "Read a document"), ("update_doc", Write, "Edit a document")];
const SHEETS: &[Known] = &[
    ("get_values", Read, "Read cells"),
    ("get_spreadsheet", Read, "Look up a spreadsheet"),
    ("update_values", Write, "Write cells"),
    ("update_formulas", Write, "Write formulas"),
    ("append_values", Write, "Add rows"),
    ("batch_clear_values", Delete, "Clear cells"),
    ("insert_dimension", Write, "Insert rows or columns"),
    ("copy_sheet_to_another_spreadsheet", Write, "Copy a sheet"),
    ("update_spreadsheet", Write, "Edit a spreadsheet"),
];
const SLIDES: &[Known] = &[
    ("read_presentation", Read, "Read a presentation"),
    ("read_slide_page", Read, "Read a slide"),
    ("read_slide_page_thumbnail", Read, "Picture a slide"),
    ("update_presentation", Write, "Edit a presentation"),
];
const CHAT: &[Known] = &[
    ("list_messages", Read, "Read a conversation"),
    ("search_messages", Read, "Search messages"),
    ("search_conversations", Read, "Find conversations"),
    ("list_memberships", Read, "List members"),
    ("get_notification_settings", Read, "Look up notification settings"),
    ("send_message", Send, "Send a message"),
    ("add_reaction", Send, "React to a message"),
    ("create_conversation", Write, "Start a conversation"),
    ("add_membership", Send, "Add a member"),
    ("update_membership", Write, "Change a member's role"),
    ("remove_membership", Delete, "Remove a member"),
    ("mark_as_read", Write, "Mark as read"),
    ("mark_as_unread", Write, "Mark as unread"),
    ("update_notification_settings", Write, "Change notification settings"),
];
const TASKS: &[Known] = &[
    ("list_tasks", Read, "List tasks"),
    ("get_task", Read, "Read a task"),
    ("list_task_lists", Read, "List task lists"),
    ("create_task", Write, "Add a task"),
    ("update_task", Write, "Change a task"),
    ("move_task", Write, "Move a task"),
    ("complete_task", Write, "Complete a task"),
    ("uncomplete_task", Write, "Reopen a task"),
    ("undelete_task", Write, "Restore a task"),
    ("delete_task", Delete, "Delete a task"),
    ("create_task_list", Write, "Create a task list"),
    ("update_task_list", Write, "Rename a task list"),
];

impl Service {
    pub const ALL: [Service; 8] = [Service::Gmail, Service::Calendar, Service::Drive, Service::Docs, Service::Sheets, Service::Slides, Service::Chat, Service::Tasks];

    /// Which of them a server is, by the name the reader gave it. Google has to be in it: a server that is
    /// only called "tasks" is somebody else's.
    fn of(server: &str) -> Option<Self> {
        let name: String = server.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect();
        if name.contains("gmail") {
            return Some(Service::Gmail);
        }
        const WORDS: [(&str, Service); 7] = [("calendar", Service::Calendar), ("drive", Service::Drive), ("docs", Service::Docs), ("sheets", Service::Sheets), ("slides", Service::Slides), ("chat", Service::Chat), ("tasks", Service::Tasks)];
        WORDS.into_iter().find(|(word, _)| name.contains("google") && name.contains(word)).map(|(_, service)| service)
    }

    pub fn name(self) -> &'static str {
        match self {
            Service::Gmail => "Gmail",
            Service::Calendar => "Google Calendar",
            Service::Drive => "Google Drive",
            Service::Docs => "Google Docs",
            Service::Sheets => "Google Sheets",
            Service::Slides => "Google Slides",
            Service::Chat => "Google Chat",
            Service::Tasks => "Google Tasks",
        }
    }

    /// The app that has this name.
    pub fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|s| s.name() == name)
    }

    /// The colour the app is known by.
    pub fn hue(self) -> f32 {
        match self {
            Service::Gmail => 27.,
            Service::Calendar => 255.,
            Service::Drive => 130.,
            Service::Docs => 245.,
            Service::Sheets => 155.,
            Service::Slides => 80.,
            Service::Chat => 178.,
            Service::Tasks => 268.,
        }
    }

    fn tools(self) -> &'static [Known] {
        match self {
            Service::Gmail => GMAIL,
            Service::Calendar => CALENDAR,
            Service::Drive => DRIVE,
            Service::Docs => DOCS,
            Service::Sheets => SHEETS,
            Service::Slides => SLIDES,
            Service::Chat => CHAT,
            Service::Tasks => TASKS,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Google {
    pub service: Service,
    pub act: Act,
    tool: &'static str,
    label: &'static str,
}

/// Codex puts the server, the tool and what it is given inside the input.
fn wrapped(tool: &Tool) -> bool {
    let input = &tool.raw_input;
    input["server"].is_string() && input["tool"].is_string() && (tool.meta["is_mcp_tool_call"] == true || input.get("arguments").is_some())
}

fn given(tool: &Tool) -> &Value {
    if wrapped(tool) { &tool.raw_input["arguments"] } else { &tool.raw_input }
}

/// Asked several times for every row that is drawn, so it copies nothing of what the call was given.
pub fn google(tool: &Tool) -> Option<Google> {
    let (server, name) = if wrapped(tool) { (text(&tool.raw_input["server"])?, text(&tool.raw_input["tool"])?.to_lowercase()) } else { parse_mcp(&identity(tool)?)? };
    let service = Service::of(&server)?;
    let (tool, act, label) = service.tools().iter().copied().find(|(known, ..)| *known == name)?;
    Some(Google { service, act, tool, label })
}

/// A day, and the minute of it where there is one, by the reader's own clock.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct When {
    pub day: NaiveDate,
    pub minute: Option<u32>,
}

impl When {
    pub fn date(self) -> String {
        self.day.format("%b %-d").to_string()
    }

    pub fn clock(self) -> Option<String> {
        let minute = self.minute?;
        let hour = minute / 60;
        Some(format!("{}:{:02} {}", if hour % 12 == 0 { 12 } else { hour % 12 }, minute % 60, if hour < 12 { "AM" } else { "PM" }))
    }

    /// The hour of something today, and the day of anything else.
    pub fn brief(self) -> String {
        self.clock().filter(|_| self.day == Local::now().date_naive()).unwrap_or_else(|| self.date())
    }
}

fn moment(said: &str) -> Option<When> {
    let of = |at: NaiveDateTime| When { day: at.date(), minute: Some(at.hour() * 60 + at.minute()) };
    if let Ok(at) = DateTime::parse_from_rfc3339(said) {
        return Some(of(at.with_timezone(&Local).naive_local()));
    }
    // One without an offset is meant by the clock of whoever wrote it.
    NaiveDateTime::parse_from_str(said, "%Y-%m-%dT%H:%M:%S").ok().map(of).or_else(|| Some(When { day: NaiveDate::parse_from_str(said, "%Y-%m-%d").ok()?, minute: None }))
}

/// "2026-12-28", a full moment, or the pair of both that Calendar answers with.
fn when(value: &Value) -> Option<When> {
    [value, &value["dateTime"], &value["date"]].into_iter().find_map(|v| moment(v.as_str()?.trim()))
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Letter {
    pub from: String,
    pub to: Vec<String>,
    pub subject: String,
    pub words: String,
    pub at: Option<When>,
    pub unread: bool,
    pub files: usize,
    /// How many messages its conversation has.
    pub count: usize,
    pub link: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Event {
    pub title: String,
    pub start: Option<When>,
    pub end: Option<When>,
    pub place: Option<String>,
    pub guests: Vec<String>,
    pub about: Option<String>,
    pub meet: Option<String>,
    pub link: Option<String>,
    pub cancelled: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Sort {
    Document,
    Sheet,
    Slides,
    Folder,
    Pdf,
    Image,
    Video,
    Audio,
    Archive,
    #[default]
    Other,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct File {
    pub title: String,
    pub sort: Sort,
    pub owner: Option<String>,
    pub at: Option<When>,
    pub bytes: Option<u64>,
    pub starred: bool,
    pub link: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Said {
    pub who: String,
    pub words: String,
    pub at: Option<When>,
    pub reactions: Vec<(String, u64)>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Todo {
    pub title: String,
    pub about: Option<String>,
    pub done: bool,
    pub due: Option<When>,
    pub starred: bool,
}

/// Something with a name and a word about it: a label, a calendar, somebody who has a file.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Named {
    pub title: String,
    pub about: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Grid {
    /// The column and the row its first cell stands in.
    pub from: (usize, usize),
    pub rows: Vec<Vec<String>>,
    pub total: usize,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Shown {
    /// In a shape nothing here can read, or not there yet.
    #[default]
    Unknown,
    /// It looked, and there is none.
    Nothing,
    Letters(Vec<Letter>),
    Events(Vec<Event>),
    Files(Vec<File>),
    Page(Option<String>, String),
    Grid(Grid),
    /// The words of each slide.
    Slides(Vec<String>),
    Talk(Vec<Said>),
    Todos(Vec<Todo>),
    Names(Vec<Named>),
    /// Somebody, and what they may do there.
    People(Vec<Named>),
    /// What a change was given, where the thing itself is not in the answer.
    Facts(Vec<(String, String)>),
}

#[derive(Debug, Default)]
pub struct Answer {
    pub shown: Shown,
    /// Where it is in the app.
    pub link: Option<String>,
    /// There is another page of it.
    pub more: bool,
    /// How many Google left out by a filter of its own.
    pub withheld: u64,
    pub failed: bool,
    pub data: Value,
}

fn list<'a>(value: &'a Value, key: &str) -> Option<&'a [Value]> {
    value[key].as_array().filter(|l| !l.is_empty()).map(Vec::as_slice)
}

fn number(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| value.as_str()?.parse().ok())
}

fn each<T>(list: &[Value], read: impl FnMut(&Value) -> T) -> Vec<T> {
    list.iter().take(MOST).map(read).collect()
}

fn on_page(value: &Value, key: &str) -> Option<String> {
    text(&value[key]).filter(|url| url.starts_with("https://"))
}

fn blank(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        Value::Array(l) => l.is_empty(),
        Value::Object(o) => o.is_empty(),
        _ => false,
    }
}

/// `Ada <ada@example.com>` as a name, and a bare address as it is.
fn person(said: &str) -> String {
    let name = said.split('<').next().unwrap_or_default().trim().trim_matches('"').trim();
    if name.is_empty() { said.trim().trim_matches(['<', '>']).to_string() } else { name.to_string() }
}

/// Gmail writes the start of a message as a web page would hold it.
fn unescaped(said: &str) -> String {
    [("&#39;", "'"), ("&quot;", "\""), ("&lt;", "<"), ("&gt;", ">"), ("&nbsp;", " "), ("&amp;", "&")].iter().fold(said.to_string(), |words, (code, letter)| words.replace(code, letter))
}

fn letter(value: &Value) -> Letter {
    let named = |said: &str| {
        let shown = value["addressDisplayNames"].as_array().into_iter().flatten().find(|n| n["emailAddress"].as_str().is_some_and(|a| said.contains(a)));
        shown.and_then(|n| text(&n["displayName"])).unwrap_or_else(|| person(said))
    };
    let to = ["toRecipients", "to"].iter().find_map(|k| list(value, k)).unwrap_or_default();
    Letter {
        from: text(&value["sender"]).map(|s| named(&s)).unwrap_or_default(),
        to: to.iter().filter_map(Value::as_str).map(named).collect(),
        subject: text(&value["subject"]).map(|s| one_line(&s)).unwrap_or_default(),
        words: any(value, &["plaintextBody", "body", "forwardText"]).or_else(|| text(&value["snippet"]).map(|s| unescaped(&s))).unwrap_or_default().trim().to_string(),
        at: when(&value["date"]),
        unread: value["labelIds"].as_array().is_some_and(|l| l.iter().any(|id| id == "UNREAD")),
        files: ["attachments", "attachmentIds"].iter().find_map(|k| list(value, k)).map_or(0, <[Value]>::len),
        count: 1,
        link: on_page(value, "viewUrl"),
    }
}

/// A conversation as its newest message.
fn conversation(value: &Value) -> Letter {
    let held = list(value, "messages").unwrap_or_default();
    let newest = held.last().map(letter).unwrap_or_default();
    Letter {
        unread: held.iter().map(letter).any(|l| l.unread),
        count: number(&value["messageCount"]).map_or(held.len(), |n| n as usize),
        link: on_page(value, "viewUrl").or(newest.link.clone()),
        ..newest
    }
}

fn filter(value: &Value) -> Named {
    let words = |value: &Value| {
        let (facts, texts) = value.as_object().map(harness::split).unwrap_or_default();
        facts.into_iter().chain(texts).map(|(key, said)| format!("{} {said}", harness::label(&key))).collect::<Vec<_>>().join(", ")
    };
    Named { title: Some(words(&value["criteria"])).filter(|w| !w.is_empty()).unwrap_or_else(|| "Every message".into()), about: Some(words(&value["action"])).filter(|w| !w.is_empty()) }
}

fn mail(value: &Value) -> Option<Shown> {
    if let Some(found) = list(value, "threads") {
        return Some(Shown::Letters(each(found, conversation)));
    }
    if let Some(found) = list(value, "messages").or_else(|| list(value, "drafts")) {
        return Some(Shown::Letters(each(found, letter)));
    }
    let label = |v: &Value| Named { title: any(v, &["name", "displayName"]).unwrap_or_default(), about: number(&v["messagesUnread"]).filter(|n| *n > 0).map(|n| format!("{n} unread")) };
    if let Some(found) = list(value, "labels") {
        // The reader's own come first; the others are the same in every mailbox.
        let (own, theirs): (Vec<&Value>, Vec<&Value>) = found.iter().partition(|l| l["labelType"] == "USER");
        return Some(Shown::Names(own.into_iter().chain(theirs).take(MOST).map(label).collect()));
    }
    if let Some(found) = list(value, "filters") {
        return Some(Shown::Names(each(found, filter)));
    }
    if value["criteria"].is_object() {
        return Some(Shown::Names(vec![filter(value)]));
    }
    if ["sender", "subject", "plaintextBody", "body", "forwardText", "to", "toRecipients"].iter().any(|k| !blank(&value[*k])) {
        return Some(Shown::Letters(vec![letter(value)]));
    }
    any(value, &["name", "displayName"]).map(|_| Shown::Names(vec![label(value)]))
}

fn event(value: &Value) -> Event {
    let guest = |g: &Value| text(g).or_else(|| any(g, &["displayName", "email"]));
    let guests = ["attendees", "attendeeEmails"].iter().find_map(|k| list(value, k)).unwrap_or_default();
    Event {
        title: text(&value["summary"]).map(|s| one_line(&s)).unwrap_or_else(|| "No title".into()),
        start: when(&value["start"]).or_else(|| when(&value["startTime"])),
        end: when(&value["end"]).or_else(|| when(&value["endTime"])),
        place: text(&value["location"]).map(|s| one_line(&s)),
        guests: guests.iter().filter_map(guest).collect(),
        about: text(&value["description"]),
        meet: on_page(value, "conferenceUrl").or_else(|| on_page(value, "googleMeetUrl")),
        link: on_page(value, "htmlLink"),
        cancelled: value["status"] == "cancelled",
    }
}

fn agenda(value: &Value) -> Option<Shown> {
    if let Some(found) = list(value, "events") {
        return Some(Shown::Events(each(found, event)));
    }
    if let Some(found) = list(value, "timeSlots") {
        return Some(Shown::Events(each(found, |slot| Event { title: "Free".into(), ..event(slot) })));
    }
    if let Some(found) = list(value, "calendars") {
        return Some(Shown::Names(each(found, |c| Named { title: any(c, &["summary", "id"]).unwrap_or_default(), about: text(&c["timeZone"]) })));
    }
    // A list of no events says which calendar it is of, and that is not an event.
    ["start", "startTime"].iter().any(|k| when(&value[*k]).is_some()).then(|| Shown::Events(vec![event(value)]))
}

fn sort(mime: &str) -> Sort {
    let held = |words: &[&str]| words.iter().any(|w| mime.contains(w));
    match mime {
        _ if held(&["folder"]) => Sort::Folder,
        _ if held(&["spreadsheet", "ms-excel", "csv"]) => Sort::Sheet,
        _ if held(&["presentation", "powerpoint"]) => Sort::Slides,
        _ if held(&["pdf"]) => Sort::Pdf,
        _ if mime.starts_with("image/") || held(&["drawing"]) => Sort::Image,
        _ if mime.starts_with("video/") => Sort::Video,
        _ if mime.starts_with("audio/") => Sort::Audio,
        _ if held(&["zip", "x-tar", "compressed"]) => Sort::Archive,
        _ if mime.starts_with("text/") || held(&["document", "msword"]) => Sort::Document,
        _ => Sort::Other,
    }
}

fn file(value: &Value) -> File {
    File {
        title: text(&value["title"]).map(|s| one_line(&s)).unwrap_or_else(|| "Untitled".into()),
        sort: sort(&any(value, &["mimeType", "contentMimeType"]).unwrap_or_default()),
        owner: any(value, &["ownerName", "owner"]),
        at: when(&value["modifiedTime"]).or_else(|| when(&value["createdTime"])),
        bytes: number(&value["fileSize"]),
        starred: value["starred"] == true,
        link: on_page(value, "viewUrl"),
    }
}

fn drive(value: &Value) -> Option<Shown> {
    if let Some(found) = list(value, "files") {
        return Some(Shown::Files(each(found, file)));
    }
    if let Some(words) = text(&value["fileContent"]) {
        return Some(Shown::Page(text(&value["title"]), words));
    }
    if let Some(found) = list(value, "permissions") {
        return Some(Shown::People(each(found, |p| Named { title: any(p, &["displayName", "emailAddress", "type"]).unwrap_or_default(), about: text(&p["role"]) })));
    }
    if let Some(found) = list(value, "revisions") {
        return Some(Shown::Names(each(found, |r| Named { title: when(&r["modifiedTime"]).map_or_else(|| "A version".into(), When::date), about: text(&r["lastModifyingUserName"]) })));
    }
    if let Some(found) = list(value, "sharedDrives") {
        return Some(Shown::Names(each(found, |d| Named { title: text(&d["name"]).unwrap_or_default(), about: None })));
    }
    if let Some(who) = text(&value["emailAddress"]) {
        return Some(Shown::People(vec![Named { title: who, about: text(&value["role"]) }]));
    }
    value["title"].is_string().then(|| Shown::Files(vec![file(value)]))
}

/// The words in a document or a slide, in the order they stand there, and those an edit puts in.
fn runs(value: &Value, out: &mut String) {
    match value {
        Value::Array(list) => list.iter().for_each(|v| runs(v, out)),
        Value::Object(map) => match value["textRun"]["content"].as_str().or(value["insertText"]["text"].as_str()) {
            Some(words) => out.push_str(words),
            None => map.values().for_each(|v| runs(v, out)),
        },
        _ => {}
    }
}

fn words_in(value: &Value) -> Option<String> {
    let mut out = String::new();
    runs(value, &mut out);
    Some(out.trim().to_string()).filter(|w| !w.is_empty())
}

fn document(value: &Value) -> Option<Shown> {
    let content = &value["content"];
    let body = if content["body"].is_object() { &content["body"] } else { content };
    let words = text(content).or_else(|| words_in(body)).or_else(|| words_in(&value["requests"]))?;
    Some(Shown::Page(text(&content["title"]), words))
}

fn slides(value: &Value) -> Option<Shown> {
    let content = &value["content"];
    if let Some(found) = list(content, "slides") {
        return Some(Shown::Slides(each(found, |s| words_in(s).unwrap_or_default())));
    }
    words_in(content).or_else(|| words_in(&value["requests"])).map(|words| Shown::Slides(vec![words]))
}

/// Where "Sheet1!B2:D9" begins, counted from nothing. A sheet's name alone is all of it.
fn corner(range: &str) -> (usize, usize) {
    let cell: String = range.rsplit('!').next().unwrap_or_default().split(':').next().unwrap_or_default().chars().filter(|c| *c != '$').collect();
    let letters = cell.chars().take_while(char::is_ascii_alphabetic).count();
    if !(1..=3).contains(&letters) {
        return (0, 0);
    }
    let column = cell[..letters].bytes().fold(0, |n, b| n * 26 + (b.to_ascii_uppercase() - b'A') as usize + 1);
    (column - 1, cell[letters..].parse::<usize>().unwrap_or(1).saturating_sub(1))
}

fn cells(value: &Value) -> Option<Shown> {
    if let Some(rows) = list(value, "values").or_else(|| list(value, "formulas")) {
        let said = |v: &Value| v.as_str().map_or_else(|| if v.is_null() { String::new() } else { v.to_string() }, one_line);
        let read: Option<Vec<Vec<String>>> = rows.iter().take(MOST).map(|row| Some(row.as_array()?.iter().map(said).collect())).collect();
        return Some(Shown::Grid(Grid { from: corner(value["range"].as_str().unwrap_or_default()), rows: read?, total: rows.len() }));
    }
    let found = list(&value["content"], "sheets")?;
    Some(Shown::Names(each(found, |sheet| {
        let about = &sheet["properties"];
        let size = number(&about["gridProperties"]["rowCount"]).zip(number(&about["gridProperties"]["columnCount"]));
        Named { title: text(&about["title"]).unwrap_or_default(), about: size.map(|(rows, columns)| format!("{rows} rows, {columns} columns")) }
    })))
}

fn said(value: &Value) -> Said {
    let sender = &value["sender"];
    Said {
        who: any(sender, &["displayName", "email"]).unwrap_or_else(|| "Someone".into()),
        words: text(&value["plaintextBody"]).unwrap_or_default(),
        at: when(&value["createTime"]),
        reactions: value["reactionSummaries"].as_array().into_iter().flatten().filter_map(|r| Some((text(&r["emoji"])?, number(&r["count"]).unwrap_or(1)))).collect(),
    }
}

fn chat(value: &Value) -> Option<Shown> {
    if let Some(found) = list(value, "messages") {
        return Some(Shown::Talk(each(found, said)));
    }
    if let Some(words) = text(&value["message"]["plaintextBody"]).or_else(|| text(&value["messageText"])) {
        return Some(Shown::Talk(vec![Said { who: "You".into(), words, ..Said::default() }]));
    }
    if let Some(found) = list(value, "conversations") {
        let sort = |v: &Value| match v["conversationType"].as_str()? {
            "NAMED_SPACE" => Some("space".to_string()),
            "GROUP_CHAT" => Some("group".into()),
            "DIRECT_MESSAGE" => Some("direct message".into()),
            _ => None,
        };
        return Some(Shown::Names(each(found, |v| Named { title: text(&v["displayName"]).unwrap_or_else(|| "A conversation".into()), about: sort(v) })));
    }
    let member = |m: &Value| Some(Named { title: any(&m["member"], &["displayName", "email"]).or_else(|| any(m, &["memberEmail", "groupEmail"]))?, about: text(&m["role"]).map(|r| harness::label(&r)) });
    match list(value, "memberships") {
        Some(found) => Some(Shown::People(found.iter().take(MOST).filter_map(member).collect())),
        None => member(value).map(|one| Shown::People(vec![one])),
    }
}

fn todo(value: &Value) -> Todo {
    Todo {
        title: text(&value["title"]).map(|s| one_line(&s)).unwrap_or_else(|| "No title".into()),
        about: text(&value["description"]),
        done: value["completed"] == true,
        due: when(&value["deadlineDate"]).or_else(|| when(&value["scheduledDate"])),
        starred: value["starred"] == true,
    }
}

fn tasks(value: &Value, lists: bool) -> Option<Shown> {
    if let Some(found) = list(value, "tasks") {
        return Some(Shown::Todos(each(found, todo)));
    }
    let named = |v: &Value| Named { title: text(&v["title"]).unwrap_or_default(), about: None };
    if let Some(found) = list(value, "taskLists") {
        return Some(Shown::Names(each(found, named)));
    }
    value["title"].is_string().then(|| if lists { Shown::Names(vec![named(value)]) } else { Shown::Todos(vec![todo(value)]) })
}

fn facts(record: &Map<String, Value>) -> Shown {
    let (short, long) = harness::split(record);
    // A file's bytes are no reading.
    Shown::Facts(short.into_iter().chain(long).filter(|(key, _)| !key.starts_with("base64")).map(|(key, said)| (harness::label(&key), one_line(&said))).collect())
}

impl Google {
    /// The step's title. What was looked for or written is in it, so it reads folded.
    pub fn heading(&self, tool: &Tool) -> String {
        let args = given(tool);
        let said = |keys: &[&str]| any(args, keys).map(|s| one_line(&s)).filter(|s| !s.is_empty());
        let label = self.label;
        if self.act == Read {
            if let Some(query) = said(&["query", "fullText", "spaceNameQuery"]) {
                return format!("{label} for \u{201c}{query}\u{201d}");
            }
            if let Some((from, to)) = when(&args["startTime"]).zip(when(&args["endTime"])) {
                // Midnight is the end of the day before it.
                let last = if to.minute == Some(0) && to.day > from.day { to.day.pred_opt().unwrap_or(to.day) } else { to.day };
                return if last == from.day { format!("{label}: {}", from.date()) } else { format!("{label}: {} to {}", from.date(), When { day: last, minute: None }.date()) };
            }
        }
        said(&["subject", "summary", "title", "displayName", "name", "range"]).map_or_else(|| label.into(), |s| format!("{label}: {s}"))
    }

    fn lists(&self) -> bool {
        ["search_", "list_", "suggest_"].iter().any(|verb| self.tool.starts_with(verb))
    }

    fn shown(&self, value: &Value) -> Option<Shown> {
        match self.service {
            Service::Gmail => mail(value),
            Service::Calendar => agenda(value),
            Service::Drive => drive(value),
            Service::Docs => document(value),
            Service::Sheets => cells(value),
            Service::Slides => slides(value),
            Service::Chat => chat(value),
            Service::Tasks => tasks(value, self.tool.contains("task_list")),
        }
    }

    fn answer(&self, tool: &Tool) -> Answer {
        let reply = whole_reply(tool);
        let data = if reply.failed { Value::Null } else { harness::data(&reply.text).unwrap_or(reply.structured) };
        let shown = if self.act == Read {
            match self.shown(&data) {
                Some(shown) => shown,
                None if self.lists() && data.as_object().is_some_and(|o| !o.values().any(|v| v.as_array().is_some_and(|l| !l.is_empty()))) => Shown::Nothing,
                None => Shown::Unknown,
            }
        } else {
            // A change often answers with less than it was given, and before it has answered that is all there is.
            let mut record = given(tool).as_object().cloned().unwrap_or_default();
            record.extend(data.as_object().into_iter().flatten().filter(|(_, v)| !blank(v)).map(|(k, v)| (k.clone(), v.clone())));
            let record = Value::Object(record);
            self.shown(&record).unwrap_or_else(|| record.as_object().map(facts).unwrap_or_default())
        };
        Answer {
            shown,
            link: ["viewUrl", "htmlLink", "link", "shareableLink", "contentUrl"].iter().find_map(|k| on_page(&data, k)),
            more: !blank(&data["nextPageToken"]) || data["hasMoreItems"] == true,
            failed: reply.failed,
            withheld: data["omittedContent"]["omittedReasonCounts"].as_array().into_iter().flatten().filter_map(|r| number(&r["omittedCount"])).sum(),
            data,
        }
    }

    /// The reading at the end of the line: how many of what was asked for there are.
    pub fn summary(&self, tool: &Tool) -> Option<String> {
        if !self.lists() || tool.active() {
            return None;
        }
        let answer = read(tool)?;
        let (count, noun) = match &answer.shown {
            Shown::Nothing => return Some("none".into()),
            Shown::Letters(l) => (l.len(), if self.tool.contains("thread") { "conversation" } else { "draft" }),
            Shown::Events(l) => (l.len(), if self.tool == "suggest_time" { "free time" } else { "event" }),
            Shown::Files(l) => (l.len(), "file"),
            Shown::Talk(l) => (l.len(), "message"),
            Shown::Todos(l) => (l.len(), "task"),
            Shown::Names(l) => (l.len(), "result"),
            Shown::People(l) => return Some(if l.len() == 1 { "1 person".into() } else { format!("{}{} people", l.len(), if answer.more { "+" } else { "" }) }),
            _ => return None,
        };
        Some(if answer.more { format!("{count}+ {noun}s") } else { ui::plural(count, noun) })
    }
}

/// What a call answered, or is about to change, read once: a mailbox can be hundreds of kilobytes, and a line
/// is drawn far more often than it changes.
pub fn read(tool: &Tool) -> Option<Rc<Answer>> {
    thread_local!(static READ: RefCell<HashMap<u64, Rc<Answer>>> = RefCell::default());
    let call = google(tool)?;
    let mut hash = DefaultHasher::new();
    (call.service as u8, call.tool, &tool.status, &tool.raw_input, &tool.raw_output, &tool.content).hash(&mut hash);
    let now = hash.finish();
    if let Some(held) = READ.with_borrow(|read| read.get(&now).cloned()) {
        return Some(held);
    }
    let fresh = Rc::new(call.answer(tool));
    READ.with_borrow_mut(|read| {
        if read.len() >= 32 {
            read.clear();
        }
        read.insert(now, fresh.clone());
    });
    Some(fresh)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    fn call(name: &str, args: Value, answer: Value) -> Tool {
        let raw_output = if answer.is_null() { answer } else { json!(answer.to_string()) };
        Tool { name: Some(name.into()), status: "completed".into(), raw_input: args, raw_output, ..Default::default() }
    }

    #[test]
    fn only_googles_own_servers_and_tools_are_read() {
        let of = |name: &str| google(&call(name, json!({}), Value::Null)).map(|g| g.service);
        assert_eq!(of("mcp__gmail__search_threads"), Some(Service::Gmail));
        assert_eq!(of("mcp__claude_ai_google_calendar__list_events"), Some(Service::Calendar));
        assert_eq!(of("mcp__google-drive__search_files"), Some(Service::Drive));
        // Somebody else's, and one of Google's that nobody has taught it.
        assert_eq!((of("mcp__tasks__create_task"), of("mcp__agents__agent_message"), of("mcp__gmail__dance"), of("send_message")), (None, None, None, None));
        let codex = Tool { raw_input: json!({"server": "Google Tasks", "tool": "create_task", "arguments": {"title": "Milk"}}), ..Default::default() };
        assert_eq!(google(&codex).unwrap().heading(&codex), "Add a task: Milk");
    }

    #[test]
    fn a_tool_is_in_its_table_once() {
        for service in Service::ALL {
            let mut names: Vec<_> = service.tools().iter().map(|t| t.0).collect();
            names.sort();
            let all = names.len();
            names.dedup();
            assert_eq!(names.len(), all, "{}", service.name());
            assert_eq!(Service::named(service.name()), Some(service));
        }
    }

    #[test]
    fn a_line_says_what_was_looked_for() {
        let title = |tool: Tool| google(&tool).unwrap().heading(&tool);
        assert_eq!(title(call("mcp__gmail__search_threads", json!({"query": "is:unread\n"}), Value::Null)), "Search mail for \u{201c}is:unread\u{201d}");
        assert_eq!(title(call("mcp__gmail__send_message", json!({"subject": "Hello", "to": ["a@b.c"]}), Value::Null)), "Send mail: Hello");
        let week = |to: &str| title(call("mcp__google_calendar__list_events", json!({"startTime": "2026-12-28T00:00:00", "endTime": to}), Value::Null));
        assert_eq!([week("2026-12-29T00:00:00"), week("2027-01-02T12:00:00")], ["List events: Dec 28", "List events: Dec 28 to Jan 2"]);
    }

    #[test]
    fn a_conversation_is_its_newest_message() {
        let answer = json!({"threads": [{"id": "t", "messageCount": 2, "viewUrl": "https://mail.google.com/t", "messages": [
            {"sender": "me@x.y", "subject": "Plan", "snippet": "first", "labelIds": ["UNREAD"]},
            {"sender": "ada@x.y", "addressDisplayNames": [{"emailAddress": "ada@x.y", "displayName": "Ada"}], "subject": "Re: Plan", "snippet": "it&#39;s on", "attachments": [{"id": "1"}]}]}],
            "nextPageToken": "n", "omittedContent": {"omittedReasonCounts": [{"reason": "SPAM", "omittedCount": 3}]}});
        let tool = call("mcp__gmail__search_threads", json!({}), answer);
        let read = read(&tool).unwrap();
        let Shown::Letters(found) = &read.shown else { panic!("{:?}", read.shown) };
        let l = &found[0];
        assert_eq!((l.from.as_str(), l.subject.as_str(), l.words.as_str(), l.unread, l.files, l.count), ("Ada", "Re: Plan", "it's on", true, 1, 2));
        assert_eq!((read.more, read.withheld), (true, 3));
        assert_eq!(google(&tool).unwrap().summary(&tool).as_deref(), Some("1+ conversations"));
    }

    #[test]
    fn nothing_found_is_not_an_answer_nobody_can_read() {
        let of = |name: &str, answer: Value| read(&call(name, json!({}), answer)).unwrap().shown.clone();
        assert_eq!(of("mcp__gmail__search_threads", json!({})), Shown::Nothing);
        assert_eq!(of("mcp__google_calendar__list_events", json!({"summary": "me@x.y", "timeZone": "Africa/Cairo"})), Shown::Nothing);
        assert_eq!(of("mcp__google_drive__search_files", json!({"documents": [{"a": 1}]})), Shown::Unknown);
        assert_eq!(of("mcp__google_docs__read_doc", json!({})), Shown::Unknown);
    }

    #[test]
    fn a_change_shows_what_it_was_given_until_it_is_answered() {
        let args = json!({"to": ["Ada <ada@x.y>"], "subject": "Hi", "body": "Words"});
        for answer in [Value::Null, json!({"id": "1", "viewUrl": "https://mail.google.com/1"})] {
            let tool = call("mcp__gmail__send_message", args.clone(), answer);
            let Shown::Letters(sent) = &read(&tool).unwrap().shown else { panic!("no letter") };
            assert_eq!((sent[0].to[0].as_str(), sent[0].words.as_str()), ("Ada", "Words"));
        }
        let shared = call("mcp__google_drive__share_file", json!({"fileId": "f", "emailAddress": "a@b.c", "role": "reader"}), json!({}));
        assert_eq!(read(&shared).unwrap().shown, Shown::People(vec![Named { title: "a@b.c".into(), about: Some("reader".into()) }]));
        let added = call("mcp__google_chat__add_membership", json!({"conversationId": "c", "memberEmail": "a@b.c"}), json!({"member": {"displayName": "Ada"}, "role": "MANAGER"}));
        assert_eq!(read(&added).unwrap().shown, Shown::People(vec![Named { title: "Ada".into(), about: Some("manager".into()) }]));
        let muted = call("mcp__google_chat__mark_as_read", json!({"note": "all"}), json!({}));
        assert_eq!(read(&muted).unwrap().shown, Shown::Facts(vec![("note".into(), "all".into())]));
    }

    #[test]
    fn the_other_apps_answer_in_their_own_shapes() {
        let of = |name: &str, args: Value, answer: Value| read(&call(name, args, answer)).unwrap().shown.clone();
        let Shown::Events(day) = of("mcp__google_calendar__list_events", json!({}), json!({"events": [{"summary": "Standup", "start": {"dateTime": "2026-12-28T10:00:00"}, "end": {"dateTime": "2026-12-28T10:30:00"}, "attendees": [{"email": "a@b.c"}]}, {"summary": "Holiday", "start": {"date": "2026-12-29"}}]})) else { panic!("no events") };
        assert_eq!((day[0].start.unwrap().clock().as_deref(), day[0].guests.len(), day[1].start.unwrap().minute), (Some("10:00 AM"), 1, None));
        let Shown::Files(files) = of("mcp__google_drive__search_files", json!({}), json!({"files": [{"title": "Plan", "mimeType": "application/vnd.google-apps.spreadsheet", "fileSize": "2048"}]})) else { panic!("no files") };
        assert_eq!((files[0].sort, files[0].bytes), (Sort::Sheet, Some(2048)));
        assert_eq!(of("mcp__google_sheets__update_values", json!({"range": "Costs!B3:C4", "values": [["a", 1], [null, true]]}), json!({"content": {}})), Shown::Grid(Grid { from: (1, 2), rows: vec![vec!["a".into(), "1".into()], vec!["".into(), "true".into()]], total: 2 }));
        assert_eq!(of("mcp__google_docs__read_doc", json!({}), json!({"content": {"title": "Notes", "body": {"content": [{"paragraph": {"elements": [{"textRun": {"content": "One\n"}}]}}, {"paragraph": {"elements": [{"textRun": {"content": "Two\n"}}]}}]}}})), Shown::Page(Some("Notes".into()), "One\nTwo".into()));
        let Shown::Todos(list) = of("mcp__google_tasks__complete_task", json!({"taskId": "1"}), json!({"title": "Milk", "completed": true, "deadlineDate": "2026-12-30"})) else { panic!("no task") };
        assert!(list[0].done && list[0].due.is_some());
        let Shown::Talk(said) = of("mcp__google_chat__send_message", json!({"messageText": "Hi"}), Value::Null) else { panic!("no message") };
        assert_eq!((said[0].who.as_str(), said[0].words.as_str()), ("You", "Hi"));
    }

    #[test]
    fn a_range_begins_at_its_first_cell() {
        assert_eq!(["A1", "Sheet1!$C$7:D9", "Sheet1", "'My sheet'!AA10", "A:C", ""].map(corner), [(0, 0), (2, 6), (0, 0), (26, 9), (0, 0), (0, 0)]);
    }
}
