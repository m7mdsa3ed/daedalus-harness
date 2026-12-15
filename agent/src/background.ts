/**
 * Background shell jobs: a `bash` command that outlived its wait.
 *
 * The call answers at the wait with what the command printed so far and a job
 * id; the process keeps running in its own group, and when it exits the model
 * is told with a `<task-notification>` — the shape Claude Code and the
 * harness's own runs already use, which the client draws as a card rather than
 * a user bubble. Never an assistant message: the model reads its own turns as
 * things it said, and a trailing assistant message is a prefill most providers
 * refuse. A notice is news, so it arrives in the user's role.
 *
 * Where the notice goes depends on whether a turn is open:
 *  - mid-turn, it joins the turn at the next step boundary, the same door a
 *    steer takes (`turn.ts` `drainSteers`);
 *  - between turns it is written into the session's history, and told to the
 *    client as an ordinary journaled `user_message_chunk`
 *    (`flushIdleNotices`), where it *waits* for the next turn the person
 *    opens. A job ending is news, not a reason to spend a turn of
 *    somebody's money: the harness used to re-prompt the thread with it, which
 *    started a turn nobody asked for, billed it, and bumped the thread's
 *    activity as though the person had been in it;
 *  - anywhere else it waits for the next turn's first step boundary.
 *
 * A notice is journaled where it is said, so a reload or another device draws
 * it in the same place and the model reads it on its next step either way:
 * history is what carries it forward, not the turn that used to be opened.
 *
 * A job belongs to its session: closing the session kills it, and so does the
 * process exiting, because a detached group would otherwise outlive the agent.
 */
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type * as acp from "./acp.js";
import type { Session } from "./session.js";
import type { Emitter } from "./updates.js";

/** Agent → client: this session's jobs still going, absolute — the count, so an
    idle sweep never retires the process they die with, and the jobs themselves,
    so a person can see what is running and how far it has got. Said when a job
    starts or ends, and again as a running job prints (`noteProgress`).
    Spelled the same in the server's `acp-bridge.ts`. A job's *end* is not said
    here — it is a journaled `user_message_chunk` (`flushIdleNotices`). */
export const BACKGROUND_NOTIFICATION = "_daedalus/session/background_shell";

/** One running job as the harness draws it. `tail` is its newest few lines of
    output, escape codes stripped and carriage returns resolved — the progress a
    reader watches; absent while it has printed nothing. `toolCallId` is the
    `bash` call that started it, so a reader can be taken to it. */
export interface BackgroundJobInfo {
  id: string;
  command: string;
  description?: string;
  startedAt: number;
  tail?: string;
  toolCallId?: string;
}

export interface BackgroundNotification {
  sessionId: string;
  running: number;
  jobs: BackgroundJobInfo[];
}

/** What a job keeps of its output: the newest characters, for `bash_output`
    and the notice. The foreground result keeps its own head. */
const JOB_OUTPUT_LIMIT = 64_000;
/** What a notice carries of the output the model has not read yet. */
const NOTICE_OUTPUT_LIMIT = 16_000;
/** A running job's output is re-said at most this often: a test run prints
    thousands of lines, and the reader needs the newest, not every one. */
const PROGRESS_MS = 2_000;
/** How much of a job's newest output rides the notification. */
const PROGRESS_LINES = 3;
const PROGRESS_CHARS = 400;
/** How far back the tail is searched for those lines. */
const PROGRESS_SCAN = 4_000;

export type JobState = "running" | "completed" | "failed" | "killed";

export interface ShellJob {
  /** `shell-<n>`, per session; empty until the job moves to the background. */
  id: string;
  command: string;
  description?: string;
  /** The `bash` call that started it — where the transcript drew it. */
  toolCallId?: string;
  child: ChildProcess;
  startedAt: number;
  endedAt: number | null;
  state: JobState;
  exitCode: number | null;
  signal: string | null;
  /** The newest `JOB_OUTPUT_LIMIT` characters written. */
  tail: string;
  /** Characters ever written, so a reader can say what fell out of `tail`. */
  written: number;
  /** How far the model has read, in `written` terms. */
  readTo: number;
  /** Ended by `bash_kill`: the model asked for it, so no notice. */
  killedByModel: boolean;
  /** Settles when the process has closed. */
  done: Promise<void>;
  settle: () => void;
}

export function newJob(child: ChildProcess, command: string, description?: string, toolCallId?: string): ShellJob {
  let settle = () => {};
  const done = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return {
    id: "",
    command,
    ...(description ? { description } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    child,
    startedAt: Date.now(),
    endedAt: null,
    state: "running",
    exitCode: null,
    signal: null,
    tail: "",
    written: 0,
    readTo: 0,
    killedByModel: false,
    done,
    settle,
  };
}

export function appendOutput(job: ShellJob, text: string): void {
  job.written += text.length;
  job.tail += text;
  if (job.tail.length > JOB_OUTPUT_LIMIT) job.tail = job.tail.slice(-JOB_OUTPUT_LIMIT);
}

/** The output the model has not read, newest `limit` characters of it, and
    marks it read. Says how much it had to skip rather than pretending the
    tail is the whole. */
export function readNewOutput(job: ShellJob, limit = JOB_OUTPUT_LIMIT): string {
  const unread = job.written - job.readTo;
  job.readTo = job.written;
  if (unread <= 0) return "";
  const available = Math.min(unread, job.tail.length, limit);
  const text = job.tail.slice(job.tail.length - available);
  const skipped = unread - available;
  return skipped > 0 ? `[${skipped} earlier characters not kept]\n${text}` : text;
}

/** Name the job and start counting it as this session's background work. */
export function moveToBackground(session: Session, ctx: acp.AgentContext, job: ShellJob): void {
  session.shellJobSeq += 1;
  job.id = `shell-${session.shellJobSeq}`;
  session.shellJobs.set(job.id, job);
  trackPid(job);
  void announce(session, ctx);
}

/** The process closed. Records how, and says so unless the model asked for the
    kill or the session is gone. Idempotent: a spawn error can be followed by a
    close. */
export function finishJob(
  session: Session,
  ctx: acp.AgentContext,
  job: ShellJob,
  emit: Emitter,
  code: number | null,
  signal: string | null,
  error?: string,
): void {
  if (job.state !== "running") return;
  job.endedAt = Date.now();
  job.exitCode = code;
  job.signal = signal;
  job.state = job.killedByModel ? "killed" : error || signal || code !== 0 ? "failed" : "completed";
  if (error) appendOutput(job, `${job.tail ? "\n" : ""}Failed to start command: ${error}`);
  untrackPid(job);
  job.settle();
  if (session.jobsClosed) return;
  void announce(session, ctx);
  if (!job.killedByModel) deliverNotice(session, emit, notice(job));
}

/** Kill a job's whole group. The close handler records it. */
export function killJob(job: ShellJob, byModel: boolean): void {
  if (job.state !== "running") return;
  if (byModel) job.killedByModel = true;
  killGroup(job.child.pid);
}

/** The session is closing: kill everything it started, and say nothing more
    about any of it — there is nobody left to tell. */
export function closeJobs(session: Session): void {
  session.jobsClosed = true;
  session.backgroundNotices = [];
  clearProgress(session);
  for (const job of session.shellJobs.values()) killJob(job, false);
}

/** How long a job has run, said the way a person reads it. */
export function elapsed(job: ShellJob): string {
  const ms = (job.endedAt ?? Date.now()) - job.startedAt;
  return ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/** How a job ended, in words — the notice's summary and `bash_output`'s footer. */
export function outcome(job: ShellJob): string {
  if (job.state === "running") return `still running after ${elapsed(job)}`;
  if (job.state === "killed") return `was stopped after ${elapsed(job)}`;
  if (job.signal) return `was killed by ${job.signal} after ${elapsed(job)}`;
  return job.exitCode === 0 ? `exited 0 after ${elapsed(job)}` : `exited with code ${job.exitCode} after ${elapsed(job)}`;
}

function label(job: ShellJob): string {
  const text = job.description?.trim() || job.command;
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

function notice(job: ShellJob): string {
  const output = readNewOutput(job, NOTICE_OUTPUT_LIMIT).trimEnd();
  return [
    "<task-notification>",
    `<task-id>${job.id}</task-id>`,
    `<status>${job.state}</status>`,
    `<summary>Background command "${label(job)}" ${outcome(job)}</summary>`,
    ...(output ? [`<result>\n${output}\n</result>`] : []),
    `<usage><duration_ms>${(job.endedAt ?? Date.now()) - job.startedAt}</duration_ms></usage>`,
    "</task-notification>",
  ].join("\n");
}

/** Queue a notice for the model: the running turn reads it at its next step
    boundary; with no turn open it is said now, as history and nothing more. */
function deliverNotice(session: Session, emit: Emitter, text: string): void {
  session.backgroundNotices.push(text);
  if (!session.turnActive) flushIdleNotices(session, emit);
}

/**
 * Hand the notices nobody's turn read to the transcript, and to history, and
 * leave them there.
 *
 * It is history that carries a notice, not a turn: the messages are written
 * into the session's own log, so the model meets them at the next step
 * boundary whenever that is, and `user_message_chunk` is journaled and said
 * live so the client draws the same card a mid-turn notice draws — now, or
 * from its journal after a reload. What it must never be is a prompt: an agent
 * may be handed a notice at any hour, and a turn is somebody's money.
 *
 * On a client that is not the harness (`notifyIdle` false) the update is only
 * recorded: nobody is watching that transcript, and history has it either way.
 */
export function flushIdleNotices(session: Session, emit: Emitter): void {
  if (session.jobsClosed || session.turnActive) return;
  const pending = session.backgroundNotices.splice(0);
  if (pending.length === 0) return;
  emit.appendHistory(pending.map((text) => ({ role: "user", content: text })));
  for (const text of pending) {
    const update = { sessionUpdate: "user_message_chunk", content: { type: "text", text }, messageId: randomUUID() } as const;
    if (session.notifyIdle) void emit.update(update);
    else emit.record(update);
  }
}

/* A progress announcement already booked, per session. A WeakMap rather than a
   session field: it is this module's bookkeeping, and nothing else reads it. */
const progressTimers = new WeakMap<Session, NodeJS.Timeout>();

function clearProgress(session: Session): void {
  const timer = progressTimers.get(session);
  if (!timer) return;
  clearTimeout(timer);
  progressTimers.delete(session);
}

/** A job already in the background printed something: say the jobs again, at
    most once per `PROGRESS_MS`, so the reader's view of its output keeps up
    without a notification per chunk. */
export function noteProgress(session: Session, ctx: acp.AgentContext): void {
  if (!session.notifyIdle || session.jobsClosed || progressTimers.has(session)) return;
  const timer = setTimeout(() => {
    progressTimers.delete(session);
    if (!session.jobsClosed) void announce(session, ctx);
  }, PROGRESS_MS);
  timer.unref();
  progressTimers.set(session, timer);
}

// CSI and OSC sequences, and the two-byte escapes: what a terminal acts on and a transcript would print.
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-_]/g;

/** The newest lines a job printed, as a terminal would show them: escapes
    stripped, and a line a progress bar rewrote with `\r` read as its last
    rewrite. */
function progressOf(job: ShellJob): string | undefined {
  const lines = job.tail
    .slice(-PROGRESS_SCAN)
    .replace(ESCAPES, "")
    .split("\n")
    .map((line) => {
      const bare = line.replace(/\r+$/, "");
      return bare.slice(bare.lastIndexOf("\r") + 1).trimEnd();
    })
    .filter((line) => line.trim());
  const text = lines.slice(-PROGRESS_LINES).join("\n");
  return text ? text.slice(-PROGRESS_CHARS) : undefined;
}

function jobInfo(job: ShellJob): BackgroundJobInfo {
  const tail = progressOf(job);
  return {
    id: job.id,
    command: job.command,
    ...(job.description ? { description: job.description } : {}),
    startedAt: job.startedAt,
    ...(tail ? { tail } : {}),
    ...(job.toolCallId ? { toolCallId: job.toolCallId } : {}),
  };
}

/* Best-effort, like the hold and the retry: a count nobody could be told is
   still the count, and failing here would fail the tool call for the wrong
   reason. Only the harness reads it. Says the whole state, so a progress
   announcement still booked has nothing left to add. */
async function announce(session: Session, ctx: acp.AgentContext): Promise<void> {
  clearProgress(session);
  if (!session.notifyIdle) return;
  const jobs = [...session.shellJobs.values()].filter((job) => job.state === "running").map(jobInfo);
  try {
    await ctx.notify(BACKGROUND_NOTIFICATION, {
      sessionId: session.id,
      running: jobs.length,
      jobs,
    } satisfies BackgroundNotification as unknown as never);
  } catch {
    // See flushIdleNotices.
  }
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // group already gone
  }
}

/* Every background group this process started, so an exit can take them with
   it: they are detached (their own group, which is what lets a kill reach
   their grandchildren), so nothing else would. The hook is installed with the
   first job — a process that never backgrounds keeps its default signals. A
   SIGKILL of the agent still orphans them; nothing can run then. */
const livePids = new Set<number>();
let exitHookInstalled = false;

function trackPid(job: ShellJob): void {
  if (job.child.pid) livePids.add(job.child.pid);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  const killAll = () => {
    for (const pid of livePids) killGroup(pid);
    livePids.clear();
  };
  process.on("exit", killAll);
  for (const sig of ["SIGTERM", "SIGHUP"] as const) {
    process.once(sig, () => {
      killAll();
      process.exit(sig === "SIGTERM" ? 143 : 129);
    });
  }
}

function untrackPid(job: ShellJob): void {
  if (job.child.pid) livePids.delete(job.child.pid);
}
