/* ── The one thing a thread says about itself, as data ──
   The foot of a transcript used to be five scroller items (connection,
   archived, starting, working, held) whose JSX gates kept exactly one from
   speaking. This is that ladder in one pure function, in the same order, so a
   surface draws one slot and cannot say two things. */
import { retryWhy, shownRetry, workingMessage } from "@/components/composer/activity-line"
import { runningAgents } from "@/components/composer/agents-indicator"
import type { BackgroundShell } from "@daedalus/protocol"
import { describeError } from "@/lib/errors"
import { useStoreSelect, type ThreadState } from "@/lib/store"
import { holdOf } from "@/lib/thread/hold"
import { bannerFor, slowLine, startingLine } from "@/lib/thread/phase"
import { settle, timingOf, type OpeningPhase, type Reading, type Timing } from "@/lib/thread/state"
import * as React from "react"

export type StatusActionKind =
  | "revive" | "reconnect" | "restore" | "cancel"
  | "continue" | "retry" | "retryNow" | "retryAsPaths" | "dismiss" | "settings"

/** What a `background` line is busy with: the agent's own shell commands, a
    workflow run, subagents out working, a goal the runtime works on by itself,
    or work no reading names. */
export type BackgroundWork = "commands" | "workflow" | "agents" | "goal" | "unknown"

export interface ThreadStatus {
  kind:
    | "starting" | "reviving" | "loading" | "replaying" | "attaching"
    | "reconnecting" | "parked" | "failed"
    | "retrying" | "held" | "sending" | "working" | "waiting"
    | "background"
    | "archived" | "trashed" | "turn-failed"
  tone: "progress" | "info" | "warn" | "error"
  headline: string
  /** The transcript is opening — a wait, never a position in a sequence. This
      used to carry `{n, of}` and draw "Step 1 of 4", which was a lie twice
      over: an open is not a fixed four steps (a new thread never leaves the
      spawn, and a revive is one wait, not a rung) and the phases that would
      advance it are deliberately held while a create is in flight. So it is a
      flag; the only progress with a number behind it is the replay `bar`. */
  opening?: true
  detail?: string
  /** The backoff in progress (`retrying`): which retry of how many, and its wait. */
  retry?: { attempt: number; of?: number; delayMs?: number }
  /** The cause or stack, folded under a disclosure. */
  more?: string
  /** A fix that can be copied (a missing agent's install line). */
  install?: string
  /** "Retry (text only)" when the turn carried attachments. */
  retryLabel?: string
  /** `turn-failed`: the transcript row this status stands in for. */
  itemId?: string
  /** Startup: a number behind the wait, and the sentence added once it runs long. */
  bar?: { done: number; total: number }
  slow?: string
  /** `reconnecting`: when the next attempt is made. */
  nextAt?: number
  actions?: { label: string; busyLabel?: string; kind: StatusActionKind }[]
  /** When the state began, where state already holds it (`parked`). */
  since?: number
  /** The thread's time: the open turn's start and the settled turns behind it
      (`timingOf`). Drawn by `TimeSummary`, and present on every rung the foot
      draws, not only the turn's — a thread that has just worked for four minutes
      should not go quiet about it the moment it stops. */
  timing?: Timing
  /** `background`: what the work is, so the line wears its own mark and
      sentence rather than calling everything a workflow. */
  work?: BackgroundWork
  /** `background`: the shell commands the agent left running, each with its
      newest output — the progress a reader is waiting on. */
  jobs?: BackgroundShell[]
}

/** Everything the precedence table cannot read off a `ConnPhase` alone,
    gathered once. The three sources (live socket, events socket, row) are
    believed in their order by `lib/thread/statuses.ts` before this is built, so
    a field here is simply true or it is not. */
export function readingOf(thread: ThreadState): Reading {
  const hold = holdOf(thread)
  const newest = thread.items[thread.items.length - 1]
  return {
    phase: thread.phase,
    turnActive: thread.turnActive,
    asking: thread.permissions.length > 0 || thread.elicitations.length > 0,
    hold: hold.byError ? "failure" : hold.byUser ? "user" : "none",
    holdError: hold.error,
    retrying: shownRetry(thread),
    sending: thread.items.some((item) => item.kind === "user" && item.local && item.sending),
    background: thread.background,
    lastError: newest?.kind === "error" ? newest : null,
  }
}

/**
 * `waitShown` is `useWaitShown(phase)`: the one time-dependent input (a config
 * restart is held back 450ms), so it stays the caller's and this stays pure.
 *
 * The order is no longer here — it is `PRECEDENCE` in `lib/thread/state.ts`, the
 * one table every surface reads. This function is now only the two things the
 * table cannot do: it turns a settled situation into the sentences a transcript
 * says, and it answers `null` where the foot draws nothing at all (a wait that
 * has not earned its delay, and a failure that is the hold card's, not a line).
 */
export function statusFor(thread: ThreadState, waitShown = true): ThreadStatus | null {
  const reading = readingOf(thread)
  const situation = settle(reading)

  switch (situation.kind) {
    case "stopped":
    case "offline": {
      /* Both are the connection banner's: the same `bannerFor` sentence, and the
         same rule that a banner can disappear where a transcript row could not. */
      const phase = situation.phase
      const banner = bannerFor(phase)
      if (!banner) return null
      return {
        kind: phase.kind === "deleted" ? "trashed" : (phase.kind as "reconnecting" | "parked" | "failed"),
        tone: banner.tone,
        headline: banner.title,
        detail: banner.message,
        more: banner.detail,
        nextAt: phase.kind === "reconnecting" ? phase.nextAt : undefined,
        actions: banner.action ? [banner.action] : undefined,
        since: phase.kind === "parked" ? phase.since : undefined,
      }
    }
    case "archived":
      return {
        kind: "archived",
        tone: "info",
        headline: "Agent stopped",
        detail: "Send a message to restart the agent and continue this conversation.",
      }
    case "opening": {
      /* A wait that has not beaten its delay is not drawn at all
         (`waitDelayMs`: a config restart lands long before anyone reads it). */
      if (!waitShown) return null
      const phase = situation.phase as OpeningPhase
      const line = startingLine(phase)
      if (!line) return null
      return {
        kind: phase.kind as "starting" | "reviving" | "loading" | "replaying" | "attaching",
        tone: "progress",
        headline: reading.sending ? `Sending your message — ${line.text}` : line.text,
        opening: true,
        detail: reading.sending
          ? `Your message is safe and will be delivered as soon as the agent is ready. ${line.detail}`
          : line.detail,
        bar: line.bar,
        slow: slowLine(phase) ?? undefined,
        // Only the waits whose request can be abandoned; a settings restart is the server's.
        actions:
          phase.kind === "starting" || (phase.kind === "reviving" && phase.because === "revive")
            ? [{ label: "Cancel", kind: "cancel" }]
            : undefined,
      }
    }
    /* A turn held on a failure is the held card's (model picker, Continue), not a line. */
    case "held":
      return null
    case "failed":
      return failureStatus(thread)
    case "background":
      return backgroundStatus(thread)
    case "retrying": {
      const { attempt, of, delayMs, error } = situation.retry
      return {
        kind: "retrying",
        tone: "warn",
        headline: "Request failed, trying again",
        detail: error ? retryWhy(error) : undefined,
        retry: { attempt, of, delayMs },
        /* The wait is a Retry-After the provider named, not always the
           harness's own backoff: on a runtime that takes the request, the
           reader may skip the rest of it rather than sit out a minute. */
        actions: thread.canRetryNow ? [{ label: "Retry now", busyLabel: "Retrying…", kind: "retryNow" }] : undefined,
        more: error ? [describeError(error).title, describeError(error).detail].filter(Boolean).join("\n\n") : undefined,
      }
    }
    case "paused":
      return { kind: "held", tone: "info", headline: holdOf(thread).message }
    case "sending":
      return {
        kind: "sending",
        tone: "progress",
        headline: "Sending your message…",
        detail: "Waiting for the server to accept this message.",
      }
    case "waiting":
    case "working":
      return {
        kind: situation.kind === "waiting" ? "waiting" : "working",
        tone: "progress",
        headline: workingMessage(thread),
      }
    case "idle":
    default:
      return null
  }
}

/** The newest failure, while it is the last thing that happened: the turn is
    over and nothing has been said since. The same rule `thread-view` used to
    give the row its Continue (`last.stopped`) and Retry (`retryText`). */
function failureStatus(thread: ThreadState): ThreadStatus | null {
  const item = thread.items[thread.items.length - 1]
  if (item?.kind !== "error") return null
  const missing = item.notInstalled
  const carried = (item.retryAttachments?.length ?? 0) > 0
  const actions: NonNullable<ThreadStatus["actions"]> = [
    ...(missing ? [{ label: "Open Agents settings", kind: "settings" as const }] : []),
    ...(item.stopped ? [{ label: "Continue", kind: "continue" as const }] : []),
    ...(item.retryText ? [{ label: carried ? "Retry (text only)" : "Retry", kind: "retry" as const }] : []),
    ...(carried ? [{ label: "Retry as file paths", kind: "retryAsPaths" as const }] : []),
    { label: "Dismiss", kind: "dismiss" },
  ]
  return {
    kind: "turn-failed",
    tone: missing || item.severity === "warning" ? "warn" : item.severity === "info" ? "info" : "error",
    headline: item.title,
    detail: item.reason,
    more: item.detail,
    install: missing?.install,
    retryLabel: carried ? "Retry (text only)" : undefined,
    itemId: item.id,
    actions,
  }
}

const WORKFLOW_DETAIL =
  "This turn is over; the workflow it launched is not. Its steps are in the transcript above, and this line goes when the run ends."

/**
 * The thread's own line while its agent still has background work going and no
 * turn is open: a Claude Code workflow, which answers its prompt at "launched"
 * and works on afterwards; an ask or a subagent; a shell command the agent
 * moved to the background; a goal the runtime pursues on turns of its own.
 * Without this the transcript simply fell silent at the turn's end and the
 * thread read as done while its work was mid-flight — the one reading a person
 * watching the thread has.
 *
 * Its own kind rather than `working`, because `working` is the turn's: it is
 * what a Stop button, the queue and the composer are about, and none of them
 * apply to work the agent is no longer waiting on. Named off the run for the
 * same reason `workingMessage` names a step: at least one agent's `name` here is
 * the workflow's own, since a native run's steps carry it (`nativeWorkflowRun`).
 *
 * `background` says only that something runs, so the sentence is built from
 * what the thread can actually see, and says "workflow" only when one is: the
 * fallback used to be "A workflow is still running" for anything unnamed, which
 * is what a thread running its test suite in the background was told.
 */
function backgroundStatus(thread: ThreadState): ThreadStatus | null {
  if (!thread.background) return null
  const agents = runningAgents(thread)
  const jobs = thread.shells.length > 0 ? thread.shells : undefined
  /* A run whose per-agent beats never arrived (an unpatched adapter) still
     has its task row, and a harness workflow's steps say whose they are. */
  const workflow =
    thread.items.some((item) => item.kind === "async-task" && item.state === "running" && !item.parentId) ||
    agents.some((agent) => {
      const head = thread.items.find((item) => item.id === agent.id)
      return head?.kind === "subagent" && !!head.workflow
    })
  const line = { kind: "background" as const, tone: "progress" as const, ...(jobs ? { jobs } : {}) }
  if (agents.length > 0) {
    const run = agents.find((agent) => agent.name)?.name
    /* A one-step run's child is no workflow: name it by its pair, and say "agent". */
    const head = agents.length === 1 ? thread.items.find((item) => item.id === agents[0].id) : undefined
    const ask = head?.kind === "subagent" ? head.ask : undefined
    const asked = ask ? ask.agent ?? "The asked agent" : undefined
    return {
      ...line,
      work: workflow && !asked ? "workflow" : "agents",
      headline:
        agents.length > 1
          ? `${agents.length} agents still running`
          : asked
            ? `${asked} is still working`
            : `${run ?? (workflow ? "A workflow" : "A subagent")} is still running`,
      detail: asked
        ? "This turn is over; the agent it asked is not. Its work is in the transcript above, and its answer comes back as a new turn."
        : workflow
          ? WORKFLOW_DETAIL
          : "This turn is over; the subagents it started are not. Their work is in the transcript above, and this line goes when they finish.",
    }
  }
  if (jobs) {
    return {
      ...line,
      work: "commands",
      headline:
        jobs.length === 1 ? "A command is running in the background" : `${jobs.length} commands are running in the background`,
      detail: `This turn is over; the ${jobs.length === 1 ? "command" : "commands"} it started ${jobs.length === 1 ? "is" : "are"} not. Each result comes back into the transcript when it exits.`,
    }
  }
  if (workflow) return { ...line, work: "workflow", headline: "A workflow is still running", detail: WORKFLOW_DETAIL }
  if (thread.goal?.status === "active") {
    return {
      ...line,
      work: "goal",
      headline: "Still working toward the goal",
      detail: "This turn is over; the agent is working toward its goal on turns of its own. This line goes when it stops.",
    }
  }
  return {
    ...line,
    work: "unknown",
    headline: "Background work is still running",
    detail: "This turn is over; something the agent started is not. This line goes when it ends.",
  }
}

const same = (a: ThreadStatus | null, b: ThreadStatus | null) => JSON.stringify(a) === JSON.stringify(b)

/**
 * `statusFor` over the store, referentially stable while the derived value is
 * unchanged (the pattern of `useTurnActive`): a streamed token that leaves
 * the line as it was does not re-render the foot.
 */
export function useThreadStatus(sessionId: string, waitShown: boolean): ThreadStatus | null {
  const prev = React.useRef<ThreadStatus | null>(null)
  /* What the last answer was read from: a notify that left this thread's
     object as it was (another thread's chunk) is answered without re-deriving
     the line or serialising it to compare. */
  const from = React.useRef<{ thread: ThreadState | undefined; waitShown: boolean } | null>(null)
  return useStoreSelect((state) => {
    const thread = state.threads[sessionId]
    if (from.current && from.current.thread === thread && from.current.waitShown === waitShown) return prev.current
    from.current = { thread, waitShown }
    const next = thread ? statusFor(thread, waitShown) : null
    if (!same(prev.current, next)) prev.current = next
    return prev.current
  })
}

/**
 * The same line with the thread's time on it — `TimeSummary`'s reading, attached
 * here rather than inside `statusFor` so that function stays pure over the
 * knowledge of *what a thread is doing* and gains no second subject.
 *
 * The timing rides every rung the foot draws, which is the point: a thread that
 * has just worked for four minutes should not go quiet about it the moment its
 * turn settles. It is read off the same store selection, so a turn settling and
 * the summary appearing are one render, not two.
 *
 * `timingOf` is referentially cheap but not free (it walks the transcript back
 * to the newest message), so it is keyed on the two fields it reads — the turn's
 * own flag and the settled map — and re-derived only when one of them moves.
 */
export function useThreadStatusLine(sessionId: string, waitShown: boolean): ThreadStatus | null {
  const status = useThreadStatus(sessionId, waitShown)
  /* The reading is referentially stable while the two numbers hold, and a second
     selector that returned a fresh `Timing` per store write would re-enter the
     foot on every streamed token of the thread. So it is cached on those two
     numbers, and the object is reused while they agree. */
  const prev = React.useRef<Timing | null>(null)
  const timedFrom = React.useRef<ThreadState | undefined | null>(null)
  const timing = useStoreSelect((state) => {
    const thread = state.threads[sessionId]
    if (timedFrom.current === thread) return prev.current
    timedFrom.current = thread
    const next = thread ? timingOf(thread) : null
    if (prev.current?.since === next?.since && prev.current?.settled === next?.settled) return prev.current
    prev.current = next
    return next
  })
  return React.useMemo(() => (status ? { ...status, timing: timing ?? undefined } : null), [status, timing])
}
