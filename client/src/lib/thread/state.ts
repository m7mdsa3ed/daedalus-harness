/* ── One closed state for a thread, and one table saying which rung wins ──
   This file is the *situation* a thread is in, as data. It replaces the three
   ladders that each decided a different way whether a thread was busy:

   - `statusFor` (./status.ts) — nine early returns inside one function, in the
     order the foot of a transcript used to gate five separate JSX rows;
   - `markFor` (./phase.ts) — nine positional arguments and ten `if`s, for the
     lists;
   - `agentState` (./statuses.ts) — six words for the agents dashboard, folded
     out of the first two.

   Nothing in the code said those orders were the specification, so nobody could
   check one against another and a reorder was invisible until a thread read
   Idle in every list while its socket had died thirty seconds ago.

   Now there is one union (`ThreadState`), one ordered table (`PRECEDENCE`), and
   every surface is a *projection* of what the table settles on. A surface
   chooses which words it needs, never which rung wins.

   The one place the old ladders genuinely disagreed is kept, because both were
   right for their surface, and it is stated exactly once, in `activityOf`: a
   list reports a pending question even when the connection has died (the list's
   job is to bring you back to the thread), while the transcript reports the
   connection (a question behind a dead socket cannot be answered). */

import type { ThreadRetry, WireError } from "@daedalus/protocol"

import type { ErrorItem } from "@/lib/store/items"
import type { ConnPhase } from "./phase"

/* The five phases that mean "on its way to being readable", narrowed so a case
   in the union cannot be handed a phase that does not belong to it. */
export type OpeningPhase = Extract<
  ConnPhase,
  { kind: "starting" | "reviving" | "loading" | "replaying" | "attaching" }
>

/**
 * The one reading a list row, a dock tab or a project card shows.
 *
 * There used to be two unrelated types called `ThreadStatus` — a connection
 * status, and an activity reading (`idle | running | waiting`) declared in
 * `components/sidebar/thread-row.tsx` and derived from `turnActive` alone. The
 * second could not see the first at all, so a thread whose socket had died
 * thirty seconds ago and was mid-backoff read "Idle" in every list on screen.
 */
export type ThreadActivity =
  | "idle"
  | "running"
  | "waiting"
  | "failed"
  | "connecting"
  | "reconnecting"
  | "offline"
  | "stopped"
  | "gone"

/** Phases that mean "on its way to being live" — the ones a surface draws as a
    wait rather than as a state. */
export function isOpening(phase: ConnPhase): boolean {
  return (
    phase.kind === "starting" ||
    phase.kind === "reviving" ||
    phase.kind === "loading" ||
    phase.kind === "replaying" ||
    phase.kind === "attaching"
  )
}

/** The phases a connection banner is drawn from (`bannerFor`). */
export type BannerPhase = Extract<ConnPhase, { kind: "reconnecting" | "parked" | "failed" | "deleted" }>

/**
 * What a thread is doing, exactly once, for every surface.
 *
 * Closed on purpose: every arm is a distinct thing a reader can be told, and a
 * `never` guard in `settle`'s switch is what makes adding a sixth connection
 * state a compile error rather than a rung that silently falls through to
 * `working`.
 */
export type ThreadSituation =
  /** Nothing to say: no turn, no wait, no connection trouble, no failure. */
  | { kind: "idle" }
  /** Being read, spawned, respawned or replayed — a wait, not a position. */
  | { kind: "opening"; phase: OpeningPhase }
  /** The ladder is running or has given up (`reconnecting`, `parked`). */
  | { kind: "offline"; phase: BannerPhase }
  /** The agent is gone (`failed` phase) or the thread is in Trash (`deleted`). */
  | { kind: "stopped"; phase: BannerPhase }
  /** Read from the journal with no process behind it. Not a failure. */
  | { kind: "archived" }
  /** The turn failed and **did not end** — held at its last settled step,
      waiting on a model change and a Continue. Drawn as the hold's card, never
      as a status line (`statusFor` answers null), which is why it is its own
      arm and not a flavour of `failed`. A held turn is still `turnActive`. */
  | { kind: "held"; error: WireError | null }
  /** The reader's own pause (`hold.byUser`), which lifts at the step boundary. */
  | { kind: "paused" }
  /** Out waiting a backoff (`_daedalus/session/retry`). */
  | { kind: "retrying"; retry: ThreadRetry }
  /** A turn is open and the newest message has not been accepted yet. */
  | { kind: "sending" }
  /** A permission or a question the agent is blocked on. */
  | { kind: "waiting" }
  /** A turn is open and working. */
  | { kind: "working" }
  /** The last turn ended badly and nothing has been said since. */
  | { kind: "failed"; item: ErrorItem | null }
  /** The turn is over; work the agent launched is not (a workflow, a subagent). */
  | { kind: "background" }

/**
 * Everything `settle` is allowed to know.
 *
 * Deliberately flat and pre-resolved: the three sources (the live socket, the
 * events socket and the row) are believed in that order by
 * `lib/thread/statuses.ts`, which is the only place that knows about them. By
 * the time a reading arrives here, a field is simply true or it is not.
 */
export interface Reading {
  phase: ConnPhase
  /** A turn is open — the server's word, never inferred from what it said. */
  turnActive: boolean
  /** A permission or elicitation is waiting on the reader. */
  asking?: boolean
  /** Which hold, if any: a failed turn that did not end, or the reader's pause. */
  hold?: "none" | "failure" | "user"
  /** The failure a `hold: "failure"` is waiting on. */
  holdError?: WireError | null
  /** The harness's own retry, announced before its backoff. */
  retrying?: ThreadRetry | null
  /** A local message the server has not accepted yet. */
  sending?: boolean
  /** Work this thread started that outlived its turn. */
  background?: boolean
  /** The transcript's reading of a failed turn — the row itself, when the
      newest item is an error. Absent for a list, which has no transcript. */
  lastError?: ErrorItem | null
  /** The row's reading of the same thing (`SessionMeta.lastTurnError`), for a
      surface that has no transcript to read it off. */
  lastTurnFailed?: boolean
  /** No agent process behind the thread (`readThreadStatus.exited`). */
  exited?: boolean
}

/** One rung: a name, so a settled reading can say why it won, and the test
    over it. First rung whose test passes is the answer. */
interface Rung {
  name: ThreadSituation["kind"]
  of(reading: Reading): ThreadSituation | null
}

/**
 * The precedence table — the whole of the specification, in one list.
 *
 * Read it top down and the first rung that fires is the thread's state. The
 * order is the reader's own priority, and each move down it has a reason:
 *
 * 1. a connection that cannot be reached or a thread that is gone is the loudest
 *    thing wrong, and nothing below it can be true of a thread you cannot open;
 * 2. an archive is a state rather than a wait, and sending revives it;
 * 3. an open is a wait in front of a transcript that is empty or stale, so saying
 *    it late reads as an app that has hung (`waitDelayMs` is the one exception);
 * 4. a failed turn that did not end is the hold's card, and it outranks the turn
 *    it is holding — the turn is not moving, whatever the transcript last said;
 * 5. a turn that is over is judged on what it left behind, in that order: the
 *    failure, then the work it launched, then nothing at all;
 * 6. and then the turn itself, most specific first — a backoff is not the work it
 *    is waiting to do, a pause is not the work either, an unaccepted message is
 *    not yet the work, and a question is the one the reader has to answer.
 *
 * `turnActive` gates rungs 6-9 on purpose: `held`, `paused`, `retrying` and
 * `sending` are all things a *turn* is doing, and a thread with no turn open has
 * none of them.
 */
export const PRECEDENCE: readonly Rung[] = [
  {
    name: "stopped",
    of: ({ phase }) => (phase.kind === "failed" || phase.kind === "deleted" ? { kind: "stopped", phase } : null),
  },
  {
    name: "offline",
    of: ({ phase }) => (phase.kind === "parked" || phase.kind === "reconnecting" ? { kind: "offline", phase } : null),
  },
  { name: "archived", of: ({ phase }) => (phase.kind === "archived" ? { kind: "archived" } : null) },
  {
    name: "opening",
    of: ({ phase }) => (isOpening(phase) ? { kind: "opening", phase: phase as OpeningPhase } : null),
  },
  {
    name: "held",
    of: ({ hold, holdError }) => (hold === "failure" ? { kind: "held", error: holdError ?? null } : null),
  },
  {
    name: "failed",
    of: ({ turnActive, lastError, lastTurnFailed }) =>
      !turnActive && (lastError || lastTurnFailed) ? { kind: "failed", item: lastError ?? null } : null,
  },
  {
    name: "background",
    of: ({ turnActive, background }) => (!turnActive && background ? { kind: "background" } : null),
  },
  {
    name: "retrying",
    of: ({ turnActive, retrying }) => (turnActive && retrying ? { kind: "retrying", retry: retrying } : null),
  },
  {
    name: "paused",
    of: ({ turnActive, hold }) => (turnActive && hold === "user" ? { kind: "paused" } : null),
  },
  {
    name: "sending",
    of: ({ turnActive, sending }) => (turnActive && sending ? { kind: "sending" } : null),
  },
  {
    name: "waiting",
    of: ({ turnActive, asking }) => (turnActive && asking ? { kind: "waiting" } : null),
  },
  {
    name: "working",
    of: ({ turnActive }) => (turnActive ? { kind: "working" } : null),
  },
]

/**
 * The situation, settled. Pure, total, and the only place the order lives.
 *
 * The `never` at the end is the point of the union: a rung whose `kind` has no
 * arm here is a compile error, not a reading that quietly becomes `idle`.
 */
export function settle(reading: Reading): ThreadSituation {
  for (const rung of PRECEDENCE) {
    const state = rung.of(reading)
    if (state) return state
  }
  return { kind: "idle" }
}

/** Which rung settled a reading — for the check and for a debug readout, never
    for a branch. `settle` is the only consumer of the answer that matters. */
export function settledBy(reading: Reading): ThreadSituation["kind"] {
  return settle(reading).kind
}

/* ── Projection 1: what a list row says (`ThreadActivity`) ──
   Nine words, and the precedence is this file's. The story it tells is the same
   one the transcript tells, in the vocabulary a 1.5px dot and a tab label have
   room for. */

/**
 * The word a list shows, from the settled state.
 *
 * The one early return is the divergence the old ladders had and the reason both
 * are right: `markFor` put "waiting on you" above every connection phase, and
 * `statusFor` put the connection banner above the question. A question behind a
 * dead socket is real — the agent is still blocked on it — but it is not
 * answerable, so the transcript says the connection and the list still says the
 * question, because the list's whole job is to get you back to the thread that
 * is asking. Stated here once; every list and the dock's tabs come through it.
 */
export function activityOf(state: ThreadSituation, reading: Pick<Reading, "asking"> = {}): ThreadActivity {
  if (reading.asking) return "waiting"
  switch (state.kind) {
    case "idle":
      return "idle"
    case "opening":
      return "connecting"
    case "offline":
      return state.phase.kind === "parked" ? "offline" : "reconnecting"
    case "stopped":
      return state.phase.kind === "deleted" ? "gone" : "stopped"
    case "archived":
      return "stopped"
    case "failed":
      return "failed"
    case "held":
    case "paused":
    case "retrying":
    case "sending":
    case "waiting":
    case "working":
    case "background":
      /* A held turn is still `turnActive`, and every one of these is a thread at
         work as far as a list is concerned — "held at a failure" is a different
         word only where there is room to act on it (`agentStateOf`). */
      return "running"
    default: {
      const unhandled: never = state
      return unhandled
    }
  }
}

/* ── Projection 2: what the agents dashboard says (`AgentState`) ──
   Six words, which is `activityOf` folded down to what a person scanning every
   thread asks — plus the two things the list vocabulary cannot say: a turn held
   at a failure (which reads as running, because it is), and a thread with no
   agent process behind it. */

export type AgentState = "waiting" | "held" | "running" | "failed" | "idle" | "archived"

export function agentStateOf(state: ThreadSituation, reading: Reading): AgentState {
  const activity = activityOf(state, reading)
  if (activity === "waiting") return "waiting"
  if (state.kind === "held") return "held"
  if (activity === "running") return "running"
  if (activity === "failed") return "failed"
  /* Attached is the phase's own answer; `exited` is the server's, and only
     believed where this device holds no socket to the thread. */
  const attached = reading.phase.kind === "live"
  if (activity === "stopped" || (!attached && reading.exited)) return "archived"
  return "idle"
}

/* ── Time, summarised ──
   How long this thread has been at it: the open turn's clock while one runs, and
   the settled turns behind it — which used to be drawn only for as long as the
   turn was open, so a thread that had just worked for four minutes said nothing
   the moment it stopped. */

export interface Timing {
  /** When the open turn began, from its message. Absent when none is open. */
  since: number | null
  /** The wall time of the turns already settled, as far as this device has read
      them (`turnDuration` holds only the ones this window replayed). */
  settled: number
}

/** A thread's time, from the transcript it holds. `turnActive` gates `since`
    because a settled turn's start is not a clock — it is a fact in `settled`. */
export function timingOf(thread: {
  items: readonly { kind: string; parentId?: string; at?: number }[]
  turnDuration: Record<string, number>
  turnActive: boolean
  part?: { durationMs: number } | null
}): Timing {
  const settled = Object.values(thread.turnDuration).reduce((sum, ms) => sum + ms, thread.part?.durationMs ?? 0)
  if (!thread.turnActive) return { since: null, settled }
  /* The open turn began at its message: the newest of the thread's own bubbles.
     A subagent's message is its own turn and is skipped. */
  for (let i = thread.items.length - 1; i >= 0; i--) {
    const item = thread.items[i]
    if (item.kind !== "user" || item.parentId) continue
    return { since: item.at ?? null, settled }
  }
  return { since: null, settled }
}

/** Whether the summary needs to tick: only a turn with a start has a clock. */
export const ticking = (timing: Timing | null | undefined): boolean => typeof timing?.since === "number"
