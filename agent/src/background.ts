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
 *  - between turns, under the harness, it is handed to the client
 *    (`BACKGROUND_NOTIFICATION` with `notice`), which sends it back as a queued
 *    prompt — ACP gives an agent no way to open a turn of its own;
 *  - anywhere else it waits for the next turn's first step boundary.
 *
 * A job belongs to its session: closing the session kills it, and so does the
 * process exiting, because a detached group would otherwise outlive the agent.
 */
import type { ChildProcess } from "node:child_process";
import type * as acp from "./acp.js";
import type { Session } from "./session.js";

/** Agent → client. Absolute `running` (how many of this session's jobs are
    still going), and a `notice` to deliver as a prompt when one finished
    between turns. Spelled the same in the server's `acp-bridge.ts`. */
export const BACKGROUND_NOTIFICATION = "_daedalus/session/background_shell";

export interface BackgroundNotification {
  sessionId: string;
  running: number;
  notice?: string;
}

/** What a job keeps of its output: the newest characters, for `bash_output`
    and the notice. The foreground result keeps its own head. */
const JOB_OUTPUT_LIMIT = 64_000;
/** What a notice carries of the output the model has not read yet. */
const NOTICE_OUTPUT_LIMIT = 16_000;

export type JobState = "running" | "completed" | "failed" | "killed";

export interface ShellJob {
  /** `shell-<n>`, per session; empty until the job moves to the background. */
  id: string;
  command: string;
  description?: string;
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

export function newJob(child: ChildProcess, command: string, description?: string): ShellJob {
  let settle = () => {};
  const done = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return {
    id: "",
    command,
    ...(description ? { description } : {}),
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

/** The process closed. Records how, and tells the model unless it asked for
    the kill or the session is gone. Idempotent: a spawn error can be followed
    by a close. */
export function finishJob(
  session: Session,
  ctx: acp.AgentContext,
  job: ShellJob,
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
  if (!job.killedByModel) deliverNotice(session, ctx, notice(job));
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
  for (const job of session.shellJobs.values()) killJob(job, false);
}

export function runningJobs(session: Session): number {
  let n = 0;
  for (const job of session.shellJobs.values()) if (job.state === "running") n += 1;
  return n;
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
    boundary; with no turn open it goes out now. */
function deliverNotice(session: Session, ctx: acp.AgentContext, text: string): void {
  session.backgroundNotices.push(text);
  if (!session.turnActive) void flushIdleNotices(session, ctx);
}

/**
 * Hand the notices nobody's turn read to the client, which prompts the session
 * with them (the harness's queued-prompt path). Called when a job ends between
 * turns and when a turn ends with notices still waiting. A client that is not
 * the harness has no such door, so there they stay for the next turn.
 */
export async function flushIdleNotices(session: Session, ctx: acp.AgentContext): Promise<void> {
  if (!session.notifyIdle || session.jobsClosed || session.turnActive) return;
  const pending = session.backgroundNotices.splice(0);
  for (const text of pending) {
    try {
      await ctx.notify(BACKGROUND_NOTIFICATION, {
        sessionId: session.id,
        running: runningJobs(session),
        notice: text,
      } satisfies BackgroundNotification as unknown as never);
    } catch {
      // The connection is going away; the process exit kills the jobs.
    }
  }
}

/* Best-effort, like the hold and the retry: a count nobody could be told is
   still the count, and failing here would fail the tool call for the wrong
   reason. Only the harness reads it. */
async function announce(session: Session, ctx: acp.AgentContext): Promise<void> {
  if (!session.notifyIdle) return;
  try {
    await ctx.notify(BACKGROUND_NOTIFICATION, {
      sessionId: session.id,
      running: runningJobs(session),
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
