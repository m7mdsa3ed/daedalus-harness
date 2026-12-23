//! Shell jobs: a `bash` command, and what becomes of one a person moves to the
//! background. The model cannot put one there itself.
//!
//! The call answers at once with what was printed so far and a job id; the
//! command runs on in its own process group, and when it exits the model is
//! told with a `<task-notification>`, in the user's role because it is news and
//! not something the model said. In a turn it joins at the next step. Between
//! turns it goes to the harness, which opens a turn with it, or else into the
//! history, where the next turn reads it.
//!
//! A job is its session's: closing the session ends it, and so does the process
//! going away, since a group of its own would outlive us.

use crate::session::Session;
use crate::updates::{Emitter, user_chunk};
use crate::util::{Json, chars, clip, head, now_ms, tail};
use crate::messages;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::rc::Rc;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::Notify;

pub const NOTIFICATION: &str = "_daedalus/session/background_shell";
pub const KILL_METHOD: &str = "_daedalus/session/kill_shell";
pub const KILL_CAPABILITY: &str = "daedalus/kill-shell";
pub const MOVE_METHOD: &str = "_daedalus/session/background_command";
pub const MOVE_CAPABILITY: &str = "daedalus/background-command";

/// What a job keeps of its output: the newest of it.
const KEPT: usize = 64_000;
const NOTICE_OUTPUT: usize = 16_000;
/// A running job's output is said again at most this often.
const PROGRESS: Duration = Duration::from_secs(2);
const PROGRESS_LINES: usize = 3;
const PROGRESS_CHARS: usize = 400;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum State {
    Running,
    Completed,
    Failed,
    Killed,
}

/// Who stopped a job. Only a stop the model asked for is silent.
#[derive(Clone, Copy, PartialEq)]
pub enum By {
    Model,
    User,
    Close,
}

pub struct Job {
    /// `shell-<n>`; empty until it moves to the background.
    pub id: RefCell<String>,
    pub command: String,
    pub description: Option<String>,
    pub call: String,
    pub pid: Cell<Option<i32>>,
    started: i64,
    ended: Cell<Option<i64>>,
    pub state: Cell<State>,
    pub exit: Cell<Exit>,
    kept: RefCell<String>,
    written: Cell<usize>,
    read_to: Cell<usize>,
    stopped_by: Cell<Option<By>>,
    pub done: Notify,
    /// A person moved it to the background: the call that waits on it answers.
    pub moved: Notify,
}

/// How a process ended.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Exit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
}

impl Exit {
    pub fn signal_name(self) -> Option<String> {
        self.signal.map(|n| match n {
            libc::SIGHUP => "SIGHUP".into(),
            libc::SIGINT => "SIGINT".into(),
            libc::SIGABRT => "SIGABRT".into(),
            libc::SIGKILL => "SIGKILL".into(),
            libc::SIGSEGV => "SIGSEGV".into(),
            libc::SIGPIPE => "SIGPIPE".into(),
            libc::SIGTERM => "SIGTERM".into(),
            n => format!("signal {n}"),
        })
    }
}

impl Job {
    pub fn new(command: &str, description: Option<&str>, call: &str) -> Rc<Self> {
        Rc::new(Self {
            id: RefCell::default(),
            command: command.into(),
            description: description.map(Into::into),
            call: call.into(),
            pid: Cell::new(None),
            started: now_ms(),
            ended: Cell::new(None),
            state: Cell::new(State::Running),
            exit: Cell::default(),
            kept: RefCell::default(),
            written: Cell::new(0),
            read_to: Cell::new(0),
            stopped_by: Cell::new(None),
            done: Notify::new(),
            moved: Notify::new(),
        })
    }

    pub fn append(&self, text: &str) {
        self.written.set(self.written.get() + chars(text));
        let mut kept = self.kept.borrow_mut();
        kept.push_str(text);
        // Trimmed now and then rather than on every line.
        if kept.len() > KEPT * 2 {
            *kept = tail(&kept, KEPT).into();
        }
    }

    pub fn mark_read(&self) {
        self.read_to.set(self.written.get());
    }

    /// What the model has not read, the newest `limit` of it, saying how much
    /// was skipped rather than passing the end off as the whole.
    pub fn read_new(&self, limit: usize) -> String {
        let unread = self.written.get() - self.read_to.get();
        self.mark_read();
        let kept = self.kept.borrow();
        let text = tail(&kept, unread.min(limit).min(KEPT));
        match unread - chars(text) {
            _ if unread == 0 => String::new(),
            0 => text.into(),
            skipped => format!("[{skipped} earlier characters not kept]\n{text}"),
        }
    }

    pub fn running(&self) -> bool {
        self.state.get() == State::Running
    }

    /// End the job's whole group. Whoever waits on it records how it went.
    pub fn kill(&self, by: By) {
        if self.running() {
            self.stopped_by.set(Some(by));
            kill_group(self.pid.get());
        }
    }

    pub fn elapsed(&self) -> String {
        let ms = self.ended.get().unwrap_or_else(now_ms) - self.started;
        let seconds = |ms: i64| (ms as f64 / 1000.0).round();
        if ms < 60_000 { format!("{}s", seconds(ms)) } else { format!("{}m {}s", ms / 60_000, seconds(ms % 60_000)) }
    }

    pub fn outcome(&self) -> String {
        let after = self.elapsed();
        match (self.state.get(), self.exit.get().signal_name(), self.exit.get().code) {
            (State::Running, ..) => format!("still running after {after}"),
            (State::Killed, ..) => format!("was stopped after {after}"),
            (_, Some(signal), _) => format!("was killed by {signal} after {after}"),
            (_, _, Some(0)) => format!("exited 0 after {after}"),
            (_, _, code) => format!("exited with code {} after {after}", code.unwrap_or(-1)),
        }
    }

    fn notice(&self) -> String {
        let output = self.read_new(NOTICE_OUTPUT);
        let output = output.trim_end();
        let label = self.description.as_deref().map(str::trim).filter(|d| !d.is_empty()).unwrap_or(&self.command);
        let status = match self.state.get() {
            State::Running => "running",
            State::Completed => "completed",
            State::Failed => "failed",
            State::Killed => "killed",
        };
        let mut lines = vec![
            "<task-notification>".to_string(),
            format!("<task-id>{}</task-id>", self.id.borrow()),
            format!("<status>{status}</status>"),
            format!("<summary>Background command \"{}\" {}</summary>", clip(label, 80), self.outcome()),
        ];
        if !output.is_empty() {
            lines.push(format!("<result>\n{output}\n</result>"));
        }
        let ms = self.ended.get().unwrap_or_else(now_ms) - self.started;
        lines.push(format!("<usage><duration_ms>{ms}</duration_ms></usage>"));
        lines.push("</task-notification>".into());
        lines.join("\n")
    }

    /// The newest lines as a terminal would show them.
    fn progress(&self) -> Option<String> {
        let kept = self.kept.borrow();
        let plain = strip_escapes(tail(&kept, 4_000));
        let lines: Vec<&str> = plain
            .split('\n')
            .map(|line| line.trim_end_matches('\r').rsplit('\r').next().unwrap_or_default().trim_end())
            .filter(|line| !line.trim().is_empty())
            .collect();
        let text = lines[lines.len().saturating_sub(PROGRESS_LINES)..].join("\n");
        (!text.is_empty()).then(|| tail(&text, PROGRESS_CHARS).into())
    }

    fn info(&self) -> Value {
        let mut out = json!({ "id": *self.id.borrow(), "command": self.command });
        if let Some(description) = &self.description {
            out["description"] = description.as_str().into();
        }
        out["startedAt"] = self.started.into();
        if let Some(tail) = self.progress() {
            out["tail"] = tail.into();
        }
        out["toolCallId"] = self.call.as_str().into();
        out
    }
}

/// Text without the sequences a terminal acts on.
pub fn strip_escapes(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text.chars().peekable();
    while let Some(c) = rest.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        match rest.next() {
            Some('[') => while rest.next().is_some_and(|c| !('@'..='~').contains(&c)) {},
            Some(']') => {
                while let Some(c) = rest.next() {
                    if c == '\u{7}' || (c == '\u{1b}' && rest.next_if_eq(&'\\').is_some()) {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// A person moves what the turn is waiting on to the background: the command of
/// one call, or every one. False when there was nothing left to move.
pub fn move_foreground(session: &Rc<Session>, emit: &Emitter, call: Option<&str>) -> bool {
    if session.abort_token().is_cancelled() {
        return false;
    }
    let mut waiting = session.foreground.borrow_mut();
    let moving: Vec<Rc<Job>> = match call {
        Some(call) => waiting.shift_remove(call).into_iter().collect(),
        None => waiting.drain(..).map(|(_, job)| job).collect(),
    };
    drop(waiting);
    let moving: Vec<_> = moving.into_iter().filter(|job| job.running()).collect();
    for job in &moving {
        // What the call is about to answer with; anything printed from here on is unread.
        job.mark_read();
        move_to_background(session, emit, job);
        job.moved.notify_one();
    }
    !moving.is_empty()
}

/// Name the job and count it as the session's background work.
fn move_to_background(session: &Rc<Session>, emit: &Emitter, job: &Rc<Job>) {
    session.job_seq.set(session.job_seq.get() + 1);
    let id = format!("shell-{}", session.job_seq.get());
    job.id.replace(id.clone());
    session.jobs.borrow_mut().insert(id, job.clone());
    announce(session, emit);
}

/// The process is gone. Says so, unless the model asked for it or the session
/// has closed.
pub fn finish(session: &Rc<Session>, emit: &Emitter, job: &Job, exit: Exit) {
    if !job.running() {
        return;
    }
    job.ended.set(Some(now_ms()));
    job.exit.set(exit);
    job.state.set(match job.stopped_by.get() {
        Some(By::Model | By::User) => State::Killed,
        _ if exit.code == Some(0) => State::Completed,
        _ => State::Failed,
    });
    job.done.notify_waiters();
    if job.id.borrow().is_empty() || session.jobs_closed.get() {
        return;
    }
    announce(session, emit);
    if job.stopped_by.get() != Some(By::Model) {
        session.notices.borrow_mut().push(job.notice());
        if !session.turn_active.get() {
            flush_idle_notices(session, emit);
        }
    }
}

/// A person stops a job. False when there was none running by that id.
pub fn stop(session: &Session, id: &str) -> bool {
    match session.jobs.borrow().get(id.trim()) {
        Some(job) if job.running() => {
            job.kill(By::User);
            true
        }
        _ => false,
    }
}

/// End everything the session started, and say nothing more of it.
pub fn close(session: &Session) {
    session.jobs_closed.set(true);
    session.notices.borrow_mut().clear();
    for job in session.jobs.borrow().values() {
        job.kill(By::Close);
    }
}

/// Hand on the notices no turn has read: to the harness, to prompt with, or
/// into the history. One the harness could not be told falls back to history.
pub fn flush_idle_notices(session: &Session, emit: &Emitter) {
    if session.jobs_closed.get() || session.turn_active.get() {
        return;
    }
    for text in session.notices.take() {
        if session.wake_on_notice {
            let mut said = state(session);
            said["notice"] = text.as_str().into();
            if emit.peer.notify(NOTIFICATION, said) {
                continue;
            }
        }
        /* In the live history as well as on disk: a notice only the log knew
           of was one the next turn never read. */
        let message = messages::user(text.as_str());
        emit.store.append_messages(&session.id, std::slice::from_ref(&message));
        session.messages.borrow_mut().push(message);
        if session.notify_idle { emit.update(user_chunk(&text)) } else { emit.record(user_chunk(&text)) }
    }
}

/// A job in the background printed something: say the jobs again, soon.
pub fn note_progress(session: &Rc<Session>, emit: &Emitter) {
    if !session.notify_idle || session.jobs_closed.get() || session.progress_booked.replace(true) {
        return;
    }
    let (session, emit, said) = (session.clone(), emit.clone(), session.announced.get());
    tokio::task::spawn_local(async move {
        tokio::time::sleep(PROGRESS).await;
        if session.announced.get() == said && !session.jobs_closed.get() {
            announce(&session, &emit);
        }
    });
}

fn announce(session: &Session, emit: &Emitter) {
    /* Says the whole state, so a report still booked has nothing to add, and
       what is printed after this books one of its own. */
    session.announced.set(session.announced.get() + 1);
    session.progress_booked.set(false);
    if session.notify_idle {
        emit.peer.notify(NOTIFICATION, state(session));
    }
}

fn state(session: &Session) -> Value {
    let jobs: Vec<Value> = session.jobs.borrow().values().filter(|j| j.running()).map(|j| j.info()).collect();
    json!({ "sessionId": session.id, "running": jobs.len(), "jobs": jobs })
}

/* Every group this process started, so its end can take them with it: they
   are groups of their own, which is what lets a kill reach grandchildren, so
   nothing else would. */
static GROUPS: Mutex<Option<HashSet<i32>>> = Mutex::new(None);

pub fn track(pid: i32) {
    if let Ok(mut groups) = GROUPS.lock() {
        groups.get_or_insert_default().insert(pid);
    }
}

pub fn untrack(pid: i32) {
    if let Ok(mut groups) = GROUPS.lock() {
        groups.get_or_insert_default().remove(&pid);
    }
}

pub fn kill_all() {
    if let Ok(mut groups) = GROUPS.lock() {
        groups.take().into_iter().flatten().for_each(|pid| kill_group(Some(pid)));
    }
}

pub fn kill_group(pid: Option<i32>) {
    if let Some(pid) = pid.filter(|p| *p > 0) {
        // SAFETY: a signal to a process group; one already gone is an error we ignore.
        unsafe { libc::kill(-pid, libc::SIGKILL) };
    }
}

/// The task's name and how it went, for a reader of a notice.
pub fn read_notice(text: &str) -> Option<String> {
    let text = text.trim();
    if !text.starts_with("<task-notification>") {
        return None;
    }
    let (_, rest) = text.split_once("<summary>")?;
    Some(head(rest.split_once("</summary>")?.0, 300).into())
}

/// The jobs as `NOTIFICATION` says them, for a client that draws them.
pub fn job_lines(params: &Value) -> Vec<String> {
    params
        .list("jobs")
        .iter()
        .map(|job| {
            let what = job.text("description").or(job.text("command")).unwrap_or_default();
            format!("{} {}", job.text("id").unwrap_or_default(), clip(what, 60))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_is_read_once_and_a_gap_is_owned_up_to() {
        let job = Job::new("make", None, "c");
        job.append("one\n");
        assert_eq!(job.read_new(KEPT), "one\n");
        assert_eq!(job.read_new(KEPT), "");
        job.append(&"x".repeat(KEPT * 3));
        let text = job.read_new(10);
        assert_eq!(text, format!("[{} earlier characters not kept]\nxxxxxxxxxx", KEPT * 3 - 10));
    }

    #[test]
    fn progress_is_what_a_terminal_would_show() {
        let job = Job::new("build", Some("Build it"), "c");
        job.append("\u{1b}[32mone\u{1b}[0m\n10%\r50%\r\n\n\u{1b}]0;title\u{7}three\nfour");
        assert_eq!(job.progress().as_deref(), Some("50%\nthree\nfour"));
        job.id.replace("shell-1".into());
        let notice = job.notice();
        assert_eq!(read_notice(&notice).as_deref(), Some("Background command \"Build it\" still running after 0s"));
        assert_eq!(read_notice("hello"), None);
    }
}
