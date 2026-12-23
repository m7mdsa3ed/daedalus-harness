//! The sessions on disk: one JSONL file each, and an index of them.
//!
//! The format is `agent/src/persistence.ts`'s, record for record, because both
//! runtimes read one home. `msg` records are what the model is sent; `update`
//! records are what `session/load` streams back; the rest are state, of which
//! the last one written stands.

use crate::goal::Goal;
use crate::messages::{self, one_result_per_call};
use crate::util::{Json, now_ms, uuid};
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::Duration;

const PAGE: usize = 100;
const FLUSH_AFTER: Duration = Duration::from_millis(500);

#[derive(Clone, Debug)]
pub struct SubagentEntry {
    pub id: String,
    pub name: String,
    pub task: String,
    pub status: String,
    /// What the child was started on, so a follow-up runs where it started.
    pub model: Option<String>,
    pub role: Option<String>,
    pub messages: Vec<Value>,
}

#[derive(Default)]
pub struct History {
    pub cwd: String,
    pub messages: Vec<Value>,
    pub updates: Vec<Value>,
    pub mode: Option<String>,
    pub goal: Option<Goal>,
    /// The last reading of the session's own context, so a thread that comes
    /// back nearly full compacts on its first turn.
    pub last_tokens: u64,
    pub subagents: Vec<SubagentEntry>,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Archived {
    Exclude,
    Include,
    Only,
}

pub struct Store {
    pub home: PathBuf,
    index: RefCell<IndexMap<String, Value>>,
    /// What this process changed since its last flush: all it may write over
    /// an index other processes write too.
    touched: RefCell<HashSet<String>>,
    removed: RefCell<HashSet<String>>,
    /// Rows whose archive flag this process flipped. On any other row it
    /// touched, the flag is the file's.
    flagged: RefCell<HashSet<String>>,
    flush_booked: Cell<bool>,
    running: RefCell<HashSet<(String, String)>>,
}

fn read_index(path: &Path) -> Option<IndexMap<String, Value>> {
    let parsed: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let rows = parsed.as_array()?;
    Some(rows.iter().filter_map(|e| Some((e.text("sessionId")?.to_string(), e.clone()))).collect())
}

impl Store {
    pub fn open(home: &Path) -> std::io::Result<Rc<Self>> {
        std::fs::create_dir_all(home.join("sessions"))?;
        Ok(Rc::new(Self {
            index: RefCell::new(read_index(&home.join("index.json")).unwrap_or_default()),
            home: home.into(),
            touched: RefCell::default(),
            removed: RefCell::default(),
            flagged: RefCell::default(),
            flush_booked: Cell::new(false),
            running: RefCell::default(),
        }))
    }

    fn file(&self, session: &str) -> PathBuf {
        self.home.join("sessions").join(format!("{session}.jsonl"))
    }

    /* The index is written by every process on this home, so a flush is a
       merge: the file is read again and only the rows this process changed go
       over it. Rewriting it whole from memory is how one thread's bump of its
       own row un-archived a session another process had just shelved. Written
       beside and renamed, so no reader ever meets half of it. */
    pub fn flush_index(&self) {
        self.flush_booked.set(false);
        let path = self.home.join("index.json");
        let mut index = self.index.borrow_mut();
        if let Some(mut disk) = read_index(&path) {
            for id in self.removed.borrow().iter() {
                disk.shift_remove(id);
            }
            for id in self.touched.borrow().iter() {
                let Some(own) = index.get_mut(id) else { continue };
                if let Some(theirs) = disk.get(id).filter(|_| !self.flagged.borrow().contains(id)) {
                    set_archived(own, theirs.flag("archived") == Some(true));
                }
                disk.insert(id.clone(), own.clone());
            }
            *index = disk;
        }
        self.touched.borrow_mut().clear();
        self.removed.borrow_mut().clear();
        self.flagged.borrow_mut().clear();
        index.sort_by(|_, a, _, b| updated_at(b).cmp(&updated_at(a)));
        let rows: Vec<&Value> = index.values().collect();
        let text = serde_json::to_string_pretty(&rows).unwrap_or_default();
        let beside = self.home.join(format!("index.json.{}", std::process::id()));
        if let Err(err) = std::fs::write(&beside, text).and_then(|()| std::fs::rename(&beside, &path)) {
            crate::log!("could not write {}: {err}", path.display());
        }
    }

    /// Once per prompt, so it is written soon rather than now: a crash inside
    /// the window loses a recency, never a session.
    fn flush_soon(self: &Rc<Self>) {
        if self.flush_booked.replace(true) {
            return;
        }
        let store = self.clone();
        tokio::task::spawn_local(async move {
            tokio::time::sleep(FLUSH_AFTER).await;
            store.settle();
        });
    }

    /// Write what is still booked. The last thing a process does.
    pub fn settle(&self) {
        if self.flush_booked.get() {
            self.flush_index();
        }
    }

    fn append(&self, session: &str, record: Value) {
        self.append_line(session, &record.to_string());
    }

    fn append_line(&self, session: &str, line: &str) {
        let written = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.file(session))
            .and_then(|mut f| f.write_all(format!("{line}\n").as_bytes()));
        if let Err(err) = written {
            crate::log!("could not write session {session}: {err}");
        }
    }

    pub fn append_tool_error(&self, record: Value) {
        let written = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(self.home.join("tool-errors.jsonl"))
            .and_then(|mut f| f.write_all(format!("{record}\n").as_bytes()));
        if let Err(err) = written {
            crate::log!("could not write tool error log: {err}");
        }
    }

    pub fn create(&self, session: &str, cwd: &str) {
        self.append(session, json!({ "t": "meta", "cwd": cwd, "createdAt": now_ms() }));
        let row = json!({ "sessionId": session, "cwd": cwd, "title": null, "updatedAt": now_ms() });
        self.index.borrow_mut().insert(session.into(), row);
        self.touched.borrow_mut().insert(session.into());
        self.removed.borrow_mut().remove(session);
        self.flush_index();
    }

    pub fn has(&self, session: &str) -> bool {
        self.file(session).exists()
    }

    /// False when there was nothing to delete.
    pub fn delete(&self, session: &str) -> bool {
        let known = self.index.borrow_mut().shift_remove(session).is_some();
        self.touched.borrow_mut().remove(session);
        self.removed.borrow_mut().insert(session.into());
        let gone = std::fs::remove_file(self.file(session)).is_ok();
        if known || gone {
            self.flush_index();
        }
        known || gone
    }

    pub fn append_messages(&self, session: &str, messages: &[Value]) {
        for m in messages {
            self.append(session, json!({ "t": "msg", "m": m }));
        }
    }

    pub fn append_update(&self, session: &str, params: &Value) {
        self.append(session, json!({ "t": "update", "u": params }));
    }

    pub fn set_mode(&self, session: &str, mode: &str) {
        self.append(session, json!({ "t": "mode", "mode": mode }));
    }

    pub fn set_goal(&self, session: &str, goal: Option<&Goal>) {
        self.append(session, json!({ "t": "goal", "goal": goal.map(Goal::to_json) }));
    }

    /// The barrier a compaction leaves: messages before it are not read again,
    /// the transcript is.
    pub fn append_compaction(&self, session: &str) {
        self.append(session, json!({ "t": "compact" }));
    }

    pub fn touch(self: &Rc<Self>, session: &str, title: Option<&str>) {
        let landed = {
            let mut index = self.index.borrow_mut();
            let Some(row) = index.get_mut(session) else { return };
            row["updatedAt"] = now_ms().into();
            let title = title.filter(|_| row.text("title").is_none_or(str::is_empty));
            if let Some(title) = title {
                row["title"] = title.into();
            }
            title.is_some()
        };
        self.touched.borrow_mut().insert(session.into());
        if landed { self.flush_index() } else { self.flush_soon() }
    }

    /// The generated title takes the first line's place.
    pub fn retitle(&self, session: &str, title: &str) {
        match self.index.borrow_mut().get_mut(session) {
            Some(row) => row["title"] = title.into(),
            None => return,
        }
        self.touched.borrow_mut().insert(session.into());
        self.flush_index();
    }

    pub fn title(&self, session: &str) -> Option<String> {
        self.index.borrow().get(session)?.text("title").map(Into::into)
    }

    /// False for a session this store does not list.
    pub fn set_archived(&self, session: &str, archived: bool) -> bool {
        match self.index.borrow_mut().get_mut(session) {
            Some(row) => set_archived(row, archived),
            None => return false,
        }
        self.touched.borrow_mut().insert(session.into());
        self.flagged.borrow_mut().insert(session.into());
        self.flush_index();
        true
    }

    fn lines(&self, session: &str) -> Option<Vec<String>> {
        let mut reader = BufReader::new(File::open(self.file(session)).ok()?);
        let mut out = Vec::new();
        let mut raw = Vec::new();
        while reader.read_until(b'\n', &mut raw).is_ok_and(|n| n > 0) {
            out.push(String::from_utf8_lossy(raw.strip_suffix(b"\n").unwrap_or(&raw)).into_owned());
            raw.clear();
        }
        Some(out)
    }

    pub fn read(&self, session: &str) -> Option<History> {
        let mut history = History::default();
        let mut subagents: IndexMap<String, SubagentEntry> = IndexMap::new();
        for line in self.lines(session)? {
            // A torn last line loses one record, not the session.
            let Ok(mut record) = serde_json::from_str::<Value>(&line) else { continue };
            let id = record.text("id").unwrap_or_default().to_string();
            match record.text("t").unwrap_or_default() {
                "meta" => history.cwd = record.text("cwd").unwrap_or_default().into(),
                "msg" => history.messages.push(record["m"].take()),
                "compact" => history.messages.clear(),
                "mode" => history.mode = record.text("mode").map(Into::into),
                "goal" => history.goal = Goal::from_json(&record["goal"]),
                "subagent" => {
                    let text = |key: &str| record.text(key).map(String::from);
                    let entry = SubagentEntry {
                        name: text("name").unwrap_or_default(),
                        task: text("task").unwrap_or_default(),
                        status: text("status").unwrap_or_default(),
                        model: text("model").filter(|m| !m.is_empty()),
                        role: text("role").filter(|r| !r.is_empty()),
                        messages: Vec::new(),
                        id: id.clone(),
                    };
                    subagents.insert(id, entry);
                }
                "subagent_messages" => {
                    if let (Some(entry), Value::Array(messages)) = (subagents.get_mut(&id), record["messages"].take()) {
                        entry.messages.extend(messages);
                    }
                }
                "subagent_status" => {
                    if let Some(entry) = subagents.get_mut(&id) {
                        entry.status = record.text("status").unwrap_or_default().into();
                    }
                }
                "update" => {
                    let params = record["u"].take();
                    /* Only the session's own: a child's steps are in this file
                       too, and measure a window of their own. */
                    if params.text("sessionId") == Some(session)
                        && params["update"].text("sessionUpdate") == Some("usage_update")
                        && let Some(used) = params["update"].number("used")
                    {
                        history.last_tokens = used as u64;
                    }
                    history.updates.push(params);
                }
                _ => {}
            }
        }
        history.messages = one_result_per_call(history.messages);
        history.subagents = subagents
            .into_values()
            .map(|mut entry| {
                entry.messages = one_result_per_call(entry.messages);
                entry
            })
            .collect();
        Some(history)
    }

    pub fn create_subagent(&self, session: &str, entry: &SubagentEntry) {
        let mut record = json!({
            "t": "subagent", "id": entry.id, "name": entry.name, "task": entry.task, "status": entry.status,
        });
        if let Some(model) = &entry.model {
            record["model"] = model.as_str().into();
        }
        if let Some(role) = &entry.role {
            record["role"] = role.as_str().into();
        }
        self.append(session, record);
    }

    /// False when that child is already running here.
    pub fn claim_subagent(&self, session: &str, id: &str) -> bool {
        self.running.borrow_mut().insert((session.into(), id.into()))
    }

    pub fn release_subagent(&self, session: &str, id: &str) {
        self.running.borrow_mut().remove(&(session.into(), id.into()));
    }

    pub fn append_subagent_messages(&self, session: &str, id: &str, messages: &[Value]) {
        if !messages.is_empty() {
            self.append(session, json!({ "t": "subagent_messages", "id": id, "messages": messages }));
        }
    }

    pub fn set_subagent_status(&self, session: &str, id: &str, status: &str) {
        self.append(session, json!({ "t": "subagent_status", "id": id, "status": status }));
    }

    /// The session's children. One recorded as running that no loop here holds
    /// died with its process: it is stopped, and said to be.
    pub fn subagents(&self, session: &str) -> Vec<SubagentEntry> {
        let mut entries = self.read(session).map(|h| h.subagents).unwrap_or_default();
        for entry in &mut entries {
            if entry.status == "running" && !self.running.borrow().contains(&(session.into(), entry.id.clone())) {
                self.set_subagent_status(session, &entry.id, "stopped");
                entry.status = "stopped".into();
            }
        }
        entries
    }

    pub fn subagent(&self, session: &str, id_or_name: &str) -> Option<SubagentEntry> {
        self.subagents(session).into_iter().find(|e| e.id == id_or_name || e.name == id_or_name)
    }

    pub fn list(&self, cwd: Option<&str>, cursor: Option<&str>, archived: Archived) -> (Vec<Value>, Option<String>) {
        let index = self.index.borrow();
        let mut rows: Vec<&Value> = index
            .values()
            .filter(|e| cwd.is_none_or(|cwd| cwd.is_empty() || e.text("cwd") == Some(cwd)))
            .filter(|e| match archived {
                Archived::Include => true,
                Archived::Only => e.flag("archived") == Some(true),
                Archived::Exclude => e.flag("archived") != Some(true),
            })
            .collect();
        rows.sort_by_key(|e| std::cmp::Reverse(updated_at(e)));
        let offset: usize = cursor.and_then(|c| c.parse().ok()).unwrap_or(0);
        let next = (offset + PAGE < rows.len()).then(|| (offset + PAGE).to_string());
        (rows.into_iter().skip(offset).take(PAGE).cloned().collect(), next)
    }

    /// Copy a session into a new one, cut after the turn that said `point`, or
    /// whole without one. `None` when there is nothing there to cut at.
    ///
    /// `update` records carry the message id the cut is named for; `msg`
    /// records carry none, but those of the turn that produced it are written
    /// once it has settled. So the cut is the first record that can only belong
    /// to what came next: the next turn's opening user message, or a compaction
    /// barrier raised at its door. Lines are copied as they are, so a record
    /// this version has never heard of survives.
    pub fn fork(self: &Rc<Self>, from: &str, point: Option<&str>) -> Option<String> {
        let raw = self.lines(from).filter(|lines| !lines.is_empty())?;
        let parse = |line: &String| serde_json::from_str::<Value>(line).unwrap_or_default();
        let mut cut = raw.len();
        if let Some(point) = point {
            let seen = raw.iter().rposition(|line| {
                let record = parse(line);
                record.text("t") == Some("update") && record["u"]["update"].text("messageId") == Some(point)
            })?;
            if let Some(next) = raw[seen + 1..].iter().position(|line| {
                let record = parse(line);
                match record.text("t") {
                    Some("compact") => true,
                    Some("msg") => messages::role(&record["m"]) == "user",
                    _ => false,
                }
            }) {
                cut = seen + 1 + next;
            }
        }
        let row = self.index.borrow().get(from).cloned();
        let cwd = row.as_ref().and_then(|r| r.text("cwd").map(String::from));
        let cwd = cwd.unwrap_or_else(|| parse(&raw[0]).text("cwd").unwrap_or_default().into());
        let id = uuid();
        self.create(&id, &cwd);
        let mut goal = None;
        for line in raw.get(1..cut).unwrap_or_default() {
            self.append_line(&id, line);
            if line.contains(r#""t":"goal""#) {
                goal = Goal::from_json(&parse(line)["goal"]);
            }
        }
        /* A fork inherits the goal but not its momentum: left active, it would
           set the first prompt off on a continuation nobody asked for. */
        if let Some(mut goal) = goal.filter(Goal::active) {
            goal.status = "paused".into();
            goal.last_reason = Some("paused by fork".into());
            goal.updated_at = now_ms();
            self.set_goal(&id, Some(&goal));
        }
        if let Some(title) = row.as_ref().and_then(|r| r.text("title")) {
            self.touch(&id, Some(title));
        }
        Some(id)
    }
}

fn updated_at(row: &Value) -> i64 {
    row.number("updatedAt").unwrap_or(0.0) as i64
}

fn set_archived(row: &mut Value, archived: bool) {
    if archived {
        row["archived"] = true.into();
    } else if let Some(row) = row.as_object_mut() {
        row.shift_remove("archived");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::user;

    fn store() -> (tempfile::TempDir, Rc<Store>) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        (dir, store)
    }

    #[test]
    fn a_compaction_hides_messages_and_keeps_the_transcript() {
        let (_dir, store) = store();
        store.create("s", "/x");
        store.append_messages("s", &[user("one")]);
        store.append_update("s", &json!({ "sessionId": "s", "update": { "sessionUpdate": "usage_update", "used": 70 } }));
        store.append_update("s", &json!({ "sessionId": "child", "update": { "sessionUpdate": "usage_update", "used": 3 } }));
        store.append_compaction("s");
        store.append_messages("s", &[user("summary")]);
        std::fs::OpenOptions::new().append(true).open(store.file("s")).unwrap().write_all(b"{\"t\":\"ms").unwrap();
        let history = store.read("s").unwrap();
        assert_eq!(history.messages, [user("summary")]);
        assert_eq!(history.updates.len(), 2);
        assert_eq!(history.last_tokens, 70);
        assert_eq!(history.cwd, "/x");
    }

    #[test]
    fn a_flush_merges_with_what_another_process_wrote() {
        let (dir, ours) = store();
        ours.create("a", "/x");
        let theirs = Store::open(dir.path()).unwrap();
        theirs.create("b", "/x");
        assert!(theirs.set_archived("a", true));
        ours.retitle("a", "named");
        let third = Store::open(dir.path()).unwrap();
        let (rows, _) = third.list(None, None, Archived::Include);
        assert_eq!(rows.len(), 2);
        let (only, _) = third.list(Some("/x"), None, Archived::Only);
        assert_eq!(only.len(), 1);
        assert_eq!(only[0].text("title"), Some("named"));
        assert!(!third.set_archived("nope", true));
    }

    #[test]
    fn a_fork_cuts_after_the_turn_that_said_the_message() {
        let (_dir, store) = store();
        let said = |id: &str| json!({ "sessionId": "s", "update": { "sessionUpdate": "agent_message_chunk", "messageId": id } });
        store.create("s", "/x");
        store.append_messages("s", &[user("one")]);
        store.append_update("s", &said("m1"));
        store.append_messages("s", &[json!({ "role": "assistant", "content": "a" })]);
        store.set_goal("s", Some(&Goal::new("ship it")));
        store.append_messages("s", &[user("two")]);
        store.append_update("s", &said("m2"));
        assert!(store.fork("s", Some("nope")).is_none());
        let fork = store.fork("s", Some("m1")).unwrap();
        let history = store.read(&fork).unwrap();
        assert_eq!(history.messages.len(), 2);
        assert_eq!(history.goal.unwrap().status, "paused");
        let whole = store.fork("s", None).unwrap();
        assert_eq!(store.read(&whole).unwrap().messages.len(), 3);
    }

    #[test]
    fn a_child_left_running_by_a_dead_process_is_stopped() {
        let (_dir, store) = store();
        store.create("s", "/x");
        let entry = SubagentEntry {
            id: "c".into(), name: "scout".into(), task: "look".into(), status: "running".into(),
            model: None, role: None, messages: vec![],
        };
        store.create_subagent("s", &entry);
        assert!(store.claim_subagent("s", "c"));
        assert!(!store.claim_subagent("s", "c"));
        assert_eq!(store.subagent("s", "scout").unwrap().status, "running");
        store.release_subagent("s", "c");
        assert_eq!(store.subagent("s", "c").unwrap().status, "stopped");
    }
}
