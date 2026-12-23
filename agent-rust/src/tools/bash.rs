//! `bash`, and the tools that read and stop a job it left running.

use super::{CallCtx, Rt, Tool, definition, title};
use crate::background::{self, By, Exit, Job};
use crate::error::Failure;
use crate::permissions::{Ask, Group};
use crate::util::{Json, chars, head, tail};
use serde_json::{Value, json};
use std::os::unix::process::ExitStatusExt;
use std::process::Stdio;
use std::rc::Rc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::mpsc;
use tokio::time::Instant;

const DEFAULT_TIMEOUT_MS: u64 = 120_000;
const MAX_TIMEOUT_MS: u64 = 600_000;
const OUTPUT_LIMIT: usize = 64_000;
const DELTA_EVERY: Duration = Duration::from_millis(100);
const KILL_SETTLE: Duration = Duration::from_secs(2);

/// A command runs until it ends or its timeout kills it: the model cannot put
/// one in the background. A person can, where `movable` says the thread would
/// hear how it ended.
pub fn bash(rt: &Rt, movable: bool) -> Tool {
    let mut spec = definition(if movable { "bash" } else { "bash_foreground" });
    spec.name = "bash".into();
    let rt = rt.clone();
    Tool::new(spec, move |input, ctx| {
        let rt = rt.clone();
        async move {
            let command = input.text("command").unwrap_or_default();
            let description = input.text("description").filter(|d| !d.is_empty());
            let timeout = input.number("timeout_ms").map_or(DEFAULT_TIMEOUT_MS, |n| n.max(0.0) as u64);
            let mut shown = json!({ "command": command });
            if let Some(description) = description {
                shown["description"] = description.into();
            }
            shown["timeout_ms"] = timeout.into();
            let ask = Ask { call: &ctx.id, tool: "bash", title: title("bash", &input), kind: "execute", input: shown };
            rt.ask(Group::Execute, ask).await?;
            Ok(Value::String(run(&rt, command, description, timeout, movable, &ctx).await))
        }
    })
}

/// What the process says to the call that waits on it.
enum Event {
    Output(String),
    Exited(Exit),
}

/// The command's own output, kept to a head, and the live stream of it.
struct Shown {
    output: String,
    truncated: bool,
    pending: String,
    said_cut: bool,
}

impl Shown {
    fn push(&mut self, text: &str) {
        if chars(&self.output) < OUTPUT_LIMIT {
            self.output.push_str(text);
        } else {
            self.truncated = true;
        }
        if self.output.len() > OUTPUT_LIMIT && chars(&self.output) > OUTPUT_LIMIT {
            self.output = head(&self.output, OUTPUT_LIMIT).into();
            self.truncated = true;
        }
        self.pending.push_str(text);
        if self.pending.len() > OUTPUT_LIMIT * 2 {
            // The newest bytes are the ones a live view is watching.
            self.pending = tail(&self.pending, OUTPUT_LIMIT).into();
            if !std::mem::replace(&mut self.said_cut, true) {
                self.pending.insert_str(0, "[stream truncated]\n");
            }
        }
    }

    /// The live stream rides `_meta`; the content is the result's to give.
    fn flush(&mut self, rt: &Rt, call: &str) {
        if !self.pending.is_empty() {
            rt.emit.transient(json!({
                "sessionUpdate": "tool_call_update", "toolCallId": call, "status": "in_progress",
                "_meta": { "terminal_output_delta": { "data": std::mem::take(&mut self.pending) } },
            }));
        }
    }

    fn said(&self) -> String {
        format!("{}{}", self.output, if self.truncated { "\n[output truncated]" } else { "" })
    }
}

async fn run(rt: &Rt, command: &str, description: Option<&str>, ms: u64, movable: bool, ctx: &CallCtx) -> String {
    let job = Job::new(command, description, &ctx.id);
    let mut child = match tokio::process::Command::new("bash")
        .args(["-c", command])
        .current_dir(&rt.session.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
    {
        Ok(child) => child,
        Err(err) => return format!("Failed to start command: {err}"),
    };
    let pid = child.id().map(|p| p as i32);
    job.pid.set(pid);
    pid.into_iter().for_each(background::track);
    let (tx, mut events) = mpsc::unbounded_channel();
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    {
        let (rt, job) = (rt.clone(), job.clone());
        tokio::task::spawn_local(async move {
            tokio::join!(pump(stdout, &rt, &job, &tx), pump(stderr, &rt, &job, &tx));
            let status = child.wait().await.ok();
            /* What the command left behind with `&` or nohup goes with it: only
               a person puts work in the background. */
            background::kill_group(pid);
            pid.into_iter().for_each(background::untrack);
            let exit = status.map(|s| Exit { code: s.code(), signal: s.signal() }).unwrap_or_default();
            let _ = tx.send(Event::Exited(exit));
            background::finish(&rt.session, &rt.emit, &job, exit);
        });
    }

    let mut shown = Shown { output: String::new(), truncated: false, pending: String::new(), said_cut: false };
    if movable {
        rt.session.foreground.borrow_mut().insert(ctx.id.clone(), job.clone());
        /* Said once the command is really running, so no button stands beside a
           call still waiting on its permission. */
        rt.emit.transient(json!({
            "sessionUpdate": "tool_call_update", "toolCallId": ctx.id, "status": "in_progress",
            "_meta": { "daedalus": { "canBackground": true } },
        }));
    }
    let deadline = tokio::time::sleep(Duration::from_millis(ms));
    tokio::pin!(deadline);
    let mut tick: Option<Instant> = None;
    let mut timed_out = false;
    let exit = loop {
        let flush_at = tick.unwrap_or_else(|| Instant::now() + Duration::from_secs(3600));
        tokio::select! {
            biased;
            () = job.moved.notified() => {
                while let Ok(Event::Output(text)) = events.try_recv() {
                    shown.push(&text);
                }
                shown.flush(rt, &ctx.id);
                return moved(rt, &job, &shown);
            }
            event = events.recv() => match event {
                Some(Event::Output(text)) => {
                    shown.push(&text);
                    tick.get_or_insert_with(|| Instant::now() + DELTA_EVERY);
                }
                Some(Event::Exited(exit)) => break exit,
                None => break Exit::default(),
            },
            () = tokio::time::sleep_until(flush_at), if tick.is_some() => {
                shown.flush(rt, &ctx.id);
                tick = None;
            }
            () = ctx.abort.cancelled(), if !timed_out => {
                background::kill_group(pid);
                // Wait for it to go, without watching a token that stays fired.
                break wait_for_exit(&mut events, &mut shown).await;
            }
            () = &mut deadline, if !timed_out => {
                timed_out = true;
                rt.session.foreground.borrow_mut().shift_remove(&ctx.id);
                background::kill_group(pid);
            }
        }
    };
    rt.session.foreground.borrow_mut().shift_remove(&ctx.id);
    shown.flush(rt, &ctx.id);
    let mut result = shown.said();
    if timed_out {
        result += &format!("\n[command timed out after {ms}ms and was killed. Re-run a longer job with a bigger timeout_ms (max {MAX_TIMEOUT_MS}).]");
    } else if let Some(signal) = exit.signal_name() {
        result += &format!("\n[killed by {signal}]");
    } else if exit.code != Some(0) {
        let quiet = if shown.output.trim().is_empty() { " — the command printed nothing" } else { "" };
        result += &format!("\n[exit code {}{quiet}]", exit.code.unwrap_or(-1));
    }
    if result.is_empty() { "[the command produced no output and exited 0]".into() } else { result }
}

async fn wait_for_exit(events: &mut mpsc::UnboundedReceiver<Event>, shown: &mut Shown) -> Exit {
    while let Some(event) = events.recv().await {
        match event {
            Event::Output(text) => shown.push(&text),
            Event::Exited(exit) => return exit,
        }
    }
    Exit::default()
}

/// What the call says of a command a person moved: the turn no longer owns the
/// process and the session does.
fn moved(rt: &Rt, job: &Job, shown: &Shown) -> String {
    let said = shown.said();
    let said = if said.is_empty() { said } else { format!("{said}\n") };
    let then = if rt.session.wake_on_notice {
        "Its result arrives as a <task-notification> when it exits, and you continue from there — do not poll or sleep for it; do other work, or end your turn if there is none."
    } else {
        "Its result arrives as a <task-notification> when it exits; if this turn has ended by then, you read it only when the next one starts — do not poll or sleep for it."
    };
    format!(
        "{said}[after {} the user moved this command to the background as job {}. {then} bash_output reads its new output, bash_kill stops it.]",
        job.elapsed(),
        job.id.borrow(),
    )
}

/// Read a pipe to its end, whole characters at a time.
async fn pump(pipe: Option<impl AsyncRead + Unpin>, rt: &Rt, job: &Job, tx: &mpsc::UnboundedSender<Event>) {
    let Some(mut pipe) = pipe else { return };
    let mut chunk = vec![0; 32 * 1024];
    let mut held: Vec<u8> = Vec::new();
    loop {
        let n = pipe.read(&mut chunk).await.unwrap_or(0);
        held.extend_from_slice(&chunk[..n]);
        /* A character cut by the end of a read waits for its other half, which
           is never more than three bytes away. */
        let whole = match std::str::from_utf8(&held) {
            Err(err) if n > 0 && err.error_len().is_none() => err.valid_up_to(),
            _ => held.len(),
        };
        let text = String::from_utf8_lossy(&held[..whole]).into_owned();
        held.drain(..whole);
        if !text.is_empty() {
            job.append(&text);
            if job.id.borrow().is_empty() {
                let _ = tx.send(Event::Output(text));
            } else {
                background::note_progress(&rt.session, &rt.emit);
            }
        }
        if n == 0 {
            return;
        }
    }
}

fn job_of(rt: &Rt, input: &Value) -> Result<Rc<Job>, Failure> {
    let id = input.text("job_id").unwrap_or_default();
    let jobs = rt.session.jobs.borrow();
    jobs.get(id.trim()).cloned().ok_or_else(|| {
        let known: Vec<&str> = jobs.keys().map(String::as_str).collect();
        let known = if known.is_empty() { String::new() } else { format!(" (jobs: {})", known.join(", ")) };
        Failure::new(format!("no background job \"{id}\" in this session{known}"))
    })
}

pub fn bash_output(rt: &Rt) -> Tool {
    let rt = rt.clone();
    Tool::new(definition("bash_output"), move |input, _| {
        let job = job_of(&rt, &input);
        async move {
            let job = job?;
            let output = job.read_new(OUTPUT_LIMIT);
            let output = match output.trim_end() {
                "" => "[no new output]",
                output => output,
            };
            Ok(format!("{output}\n[{} {}]", job.id.borrow(), job.outcome()).into())
        }
    })
}

pub fn bash_kill(rt: &Rt) -> Tool {
    let rt = rt.clone();
    Tool::new(definition("bash_kill"), move |input, _| {
        let job = job_of(&rt, &input);
        async move {
            let job = job?;
            let was_running = job.running();
            if was_running {
                let done = job.done.notified();
                job.kill(By::Model);
                let _ = tokio::time::timeout(KILL_SETTLE, done).await;
            }
            let output = job.read_new(OUTPUT_LIMIT);
            let output = output.trim_end();
            let output = if output.is_empty() { String::new() } else { format!("{output}\n") };
            let how = if was_running { "stopped".into() } else { format!("had already ended: it {}", job.outcome()) };
            Ok(format!("{output}[{} {how}]", job.id.borrow()).into())
        }
    })
}
