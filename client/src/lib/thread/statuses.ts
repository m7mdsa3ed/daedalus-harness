/* ── One reading of a thread, for every list that draws one ──
   The sidebar, the dock tabs, the project page and the landing page all say the
   same word about the same thread, and they say it by calling the same
   function. That is not tidiness: the reading is composed from independent
   things (whether we are attached, and whether a turn is running), and the last
   time two surfaces composed it separately a thread whose socket had died
   thirty seconds ago read "Idle" in every list on screen.

   `markFor` in ./phase.ts is the vocabulary. These two are how a list gets at
   it — the pure one for a single row, the hook for a whole list. */
import * as React from "react"

import type { ThreadStatus as LiveThreadStatus } from "@daedalus/protocol"
import { loadSettings, type SessionMeta } from "@/lib/settings"
import { sessionServerIdOf } from "@/lib/server-map"
import { useStoreSelect, type LiveStatus, type State, type ThreadState } from "@/lib/store"
import { IDLE_PHASE, isOpening, markFor, type ThreadActivity } from "@/lib/thread/phase"
import { agentStateOf, settle, type AgentState, type Reading } from "@/lib/thread/state"
import { isActiveState } from "@/lib/thread/thread-graph"

/* ── Three sources, one order ──
   Every reading below is composed from up to three sources, believed in this
   order:

   1. the thread's own live socket (`thread.phase.kind === "live"`) — the
      truth, and the only one that moves on every event;
   2. the server's events socket (`state.liveStatus`, lib/server-events) —
      absolute per-thread records pushed for every thread whether or not this
      device has it open, so a turn started from another device, a schedule or
      a workflow step lights up without a refresh;
   3. the row (`SessionMeta`), a snapshot of the list as of the last
      `refreshSessions` — the fallback against a server without the events
      socket, or while it is down (its map is dropped then, so a status nobody
      can prove any more is never drawn as running).

   The second is kept apart from the third on purpose: a slow refresh reply is
   older than the newest status frame, and must not overwrite it. */

/* ── The row, with the events socket's word laid over it ──
   For the readers that take a row rather than a status — every list that sorts
   or files by `activityAt`, dims an `exited` thread, or hands the row to a
   component that does. The overlay is a *view*: `state.sessions` is never
   written, so a refresh reply that lands later cannot undo a newer frame, and
   the frame's fields win over the row's for as long as the socket is up.
   Identity is kept per row (a row with no record, or one whose fields already
   agree, is the row itself; a changed one is cached against the pair), so a
   consumer memoised on a row re-renders only when its overlay moved. */
const overlayCache = new WeakMap<SessionMeta, { live: LiveThreadStatus; row: SessionMeta }>()

export function withLive(session: SessionMeta, live: LiveThreadStatus | undefined): SessionMeta {
  if (!live) return session
  const cached = overlayCache.get(session)
  if (cached?.live === live) return cached.row
  const same =
    session.promptActive === live.promptActive &&
    (session.backgroundActive ?? false) === live.backgroundActive &&
    (session.waiting ?? false) === live.waiting &&
    (session.held ?? false) === live.held &&
    session.exited === live.exited &&
    session.lastActivityAt === live.lastActivityAt
  const row = same
    ? session
    : {
        ...session,
        promptActive: live.promptActive,
        backgroundActive: live.backgroundActive,
        waiting: live.waiting,
        held: live.held,
        exited: live.exited,
        lastActivityAt: live.lastActivityAt,
      }
  overlayCache.set(session, { live, row })
  return row
}

/** `state.sessions` with every row overlaid, as one array whose identity holds
    while no row's overlay moved. `prev` is the caller's last answer. */
export function liveSessions(state: Pick<State, "sessions" | "liveStatus">, prev?: SessionMeta[]): SessionMeta[] {
  let changed = !prev || prev.length !== state.sessions.length
  const next = state.sessions.map((session, i) => {
    const row = withLive(session, liveOf(state.liveStatus, session))
    if (!changed && prev![i] !== row) changed = true
    return row
  })
  return changed ? next : prev!
}

/** The hook form: what a list selects instead of `state.sessions`. Re-renders
    on a list change or a status frame, never on a streamed token. */
export function useLiveSessions(): SessionMeta[] {
  const prev = React.useRef<SessionMeta[] | undefined>(undefined)
  return useStoreSelect((state) => {
    prev.current = liveSessions(state, prev.current)
    return prev.current
  })
}

/** The events socket's record for this row, or undefined when there is none
    (no socket to that server, an old server, a draft, a trashed thread). A
    primary row carries no `serverId` (absent *is* the primary), so the map
    the fetch recorded is asked, then the primary itself. */
export function liveOf(
  liveStatus: LiveStatus,
  session: Pick<SessionMeta, "id" | "serverId">
): LiveThreadStatus | undefined {
  /* Asked per row on every store notify, so the common case — no events
     socket open at all — costs nothing beyond this check. */
  if (!hasAny(liveStatus)) return undefined
  const serverId = session.serverId ?? sessionServerIdOf(session.id) ?? loadSettings()?.id
  return serverId ? liveStatus[serverId]?.[session.id] : undefined
}

function hasAny(liveStatus: LiveStatus): boolean {
  for (const _ in liveStatus) return true
  return false
}

/** Whether a turn is running. An opening thread's own `true` is believed
    over the events socket because it is this device's send still spinning up
    (`turn-active` is dispatched before the socket exists); a non-live
    thread's `false` is not, because it is only the snapshot the thread was
    read with. */
export function turnActiveOf(
  session: SessionMeta,
  thread: ThreadState | undefined,
  live: LiveThreadStatus | undefined
): boolean {
  if (thread?.phase.kind === "live") return thread.turnActive
  if (thread && isOpening(thread.phase) && thread.turnActive) return true
  if (live) return live.promptActive
  return thread?.turnActive ?? session.promptActive
}

/** A turn held at a failure — `markFor` reads it as running, because a held
    turn is still `turnActive`, so the lists that draw it ask this. */
export function heldOf(
  session: SessionMeta,
  thread: ThreadState | undefined,
  live: LiveThreadStatus | undefined
): boolean {
  if (thread?.phase.kind === "live") return thread.paused && thread.pausedReason === "error"
  return live ? live.held : !!session.held
}

/**
 * What one thread is doing, as far as this device can tell — the three sources
 * above, in their order.
 *
 * "Waiting on you" (an open permission or elicitation) is exact for a thread
 * with a live connection; for any other it is the cards this device holds, or
 * else the server's word on its bridge (`waiting`), pushed or from the row.
 */
export function threadStatus(
  session: SessionMeta,
  thread: ThreadState | undefined,
  live: LiveThreadStatus | undefined
): ThreadActivity {
  const reading = readingIn(session, thread, live)
  return markFor(
    reading.phase,
    reading.turnActive,
    !!reading.asking,
    !!reading.lastTurnFailed,
    !!reading.background
  )
}

/**
 * The three sources, resolved — and the last place that knows about them.
 *
 * Everything downstream (the transcript's foot, the lists, the dashboard) asks
 * this for a `Reading` and hands it to the one precedence table, so belief order
 * lives here once instead of being re-stated by each surface.
 *
 * The order, outermost first: a live socket is the truth and the only source
 * that moves on every event; the events socket's record is absolute but arrives
 * per thread; the row is a snapshot of the last list refresh. "Waiting on you"
 * is the one reading that is not overlaid wholesale — a live connection answers
 * it from the cards this device holds, and only a thread without a socket falls
 * back to the server's word.
 */
export function readingIn(
  session: SessionMeta,
  thread: ThreadState | undefined,
  live: LiveThreadStatus | undefined
): Reading {
  const asks = !!thread && (thread.permissions.length > 0 || thread.elicitations.length > 0)
  return {
    phase: thread?.phase ?? IDLE_PHASE,
    turnActive: turnActiveOf(session, thread, live),
    asking: thread?.phase.kind === "live" ? asks : asks || (live ? live.waiting : !!session.waiting),
    hold: heldOf(session, thread, live) ? "failure" : "none",
    retrying: thread?.retry ?? null,
    sending: false,
    background: backgroundOf(session, thread, live),
    lastError: null,
    lastTurnFailed: !!session.lastTurnError,
    exited: live ? live.exited : session.exited,
  }
}

/* A native workflow (Claude Code's Workflow tool) is a background task that
   outlives the turn that launched it: the turn ends at "launched", and the run
   works on for minutes after. It reads as busy in every list, and ONLY here —
   `turnActive` stays the turn's, because it is what Stop, the queue and the
   turn footers mean by "running", and none of them apply to a task the agent
   is no longer waiting on.

   Four sources, in the order they can be believed:

   - a live socket's `background`, which is the server's own answer and moves
     on both ends of a run (`background` event, `caught_up`) — the only one
     that knows a run ended while this device was watching;
   - the events socket's `backgroundActive`, the same reading off the
     server's bridge, pushed when it moves;
   - the row (`SessionMeta.backgroundActive`), that reading as of the last
     list refresh, for a list with no socket to the thread at all — a phone, or
     a desktop that has never opened it. That is the case this was missing: the
     transcript's own reading cannot help where there is no transcript;
   - and, on a server that predates the field, the transcript itself.

   Read from the server rather than only from the journal, because the journal
   keeps the run's own beats: an archive of a run that died mid-flight ends on
   its last `running` and would keep the thread busy for good. Which is also
   why there is no longer a "a respawn mid-run reads busy forever" bug: the new
   process reports no run, and its answer is the one believed. */
export function backgroundOf(
  session: SessionMeta,
  thread: ThreadState | undefined,
  live: LiveThreadStatus | undefined
): boolean {
  if (live || session.backgroundActive !== undefined) {
    if (thread?.phase.kind === "live") return thread.background
    return live ? live.backgroundActive : !!session.backgroundActive
  }
  return thread ? backgroundRunning(thread.items) : false
}

/* The transcript's own reading of the same thing, kept for the one case the
   server cannot answer: a client newer than its server. Cached per items
   array, because `useThreadStatuses` asks this on every store write and the
   array only changes for the thread that wrote. */
const backgroundCache = new WeakMap<ThreadState["items"], boolean>()
export function backgroundRunning(items: ThreadState["items"]): boolean {
  let running = backgroundCache.get(items)
  if (running === undefined) {
    running = items.some((i) => i.kind === "async-task" && i.state === "running")
    backgroundCache.set(items, running)
  }
  return running
}

/** The agents dashboard's vocabulary: `threadStatus` folded down to what a
    person scanning every thread asks, plus the two things it does not say — a
    turn *held* at a failure (which `markFor` reads as running, because a held
    turn is still `turnActive`) and a thread with no agent process behind it. */
export type { AgentState } from "@/lib/thread/state"

/** The dashboard's word, from the same settled reading as every other surface:
    `agentStateOf` in `lib/thread/state.ts` is the whole of it now, so a held turn
    and a dead process cannot be read differently here than in a list row. */
export function agentState(
  session: SessionMeta,
  thread: ThreadState | undefined,
  live: LiveThreadStatus | undefined
): AgentState {
  const reading = readingIn(session, thread, live)
  return agentStateOf(settle(reading), reading)
}

/** `agentState` for one row of a whole `State` — the graph's and the count's. */
export function agentStateIn(state: State, session: SessionMeta): AgentState {
  return agentState(session, state.threads[session.id], liveOf(state.liveStatus, session))
}

/** How full the thread's context window is, 0–100, or null where no reading
    exists. The live thread's when a tab holds one, else the list's snapshot. */
export function contextPercent(session: SessionMeta, thread: ThreadState | undefined): number | null {
  const context = thread?.context ?? session.context
  if (!context || !context.size) return null
  return Math.min(100, Math.round((context.used / context.size) * 100))
}

/**
 * Every thread's reading at once, as a map that keeps its identity for as long
 * as the readings do.
 *
 * The derivation lives *inside* the selector on purpose: the store's own
 * `Object.is` on the returned map is then what decides whether the caller
 * re-renders at all. `state.threads` is replaced on every streamed token of
 * every thread, so a caller that selected it directly would re-render on each
 * one and merely skip the memos below it.
 *
 * The cached ref is safe because the selector is idempotent — the same state
 * yields the same map — and it is replaced only when a status word actually
 * differs.
 */
export function useThreadStatuses(): Map<string, ThreadActivity> {
  const prev = React.useRef<Map<string, ThreadActivity>>(new Map())
  return useStoreSelect((state) => {
    const next = new Map<string, ThreadActivity>()
    for (const session of state.sessions) {
      next.set(session.id, threadStatus(session, state.threads[session.id], liveOf(state.liveStatus, session)))
    }
    let same = next.size === prev.current.size
    if (same) {
      for (const [id, value] of next) {
        if (prev.current.get(id) !== value) {
          same = false
          break
        }
      }
    }
    if (!same) prev.current = next
    return prev.current
  })
}

/** Which threads are mid-turn, by id — the three sources in their order
    (`turnActiveOf`), for a list that draws a running mark per row. The map is
    reused by identity while its contents hold, so the store's `Object.is`
    stops the render at the subscription: `threads` is replaced on every
    streamed token, and a list reading it directly re-rendered thousands of
    times a turn to draw the same marks. */
export function useTurnActive(): Map<string, boolean> {
  const prev = React.useRef<Map<string, boolean>>(new Map())
  return useStoreSelect((state) => {
    const next = new Map<string, boolean>()
    for (const session of state.sessions) {
      next.set(session.id, turnActiveOf(session, state.threads[session.id], liveOf(state.liveStatus, session)))
    }
    let same = next.size === prev.current.size
    if (same) {
      for (const [id, value] of next) {
        if (prev.current.get(id) !== value) {
          same = false
          break
        }
      }
    }
    if (!same) prev.current = next
    return prev.current
  })
}

/** How many threads are at work right now (running, waiting on you, or held),
    asks and workflow steps included: the graph row's count. A number, so the
    store's `Object.is` stops the render whenever it has not moved. */
export function useActiveThreadCount(): number {
  return useStoreSelect((state) => {
    let n = 0
    for (const s of state.sessions) {
      if (!s.draft && !s.deletedAt && isActiveState(agentStateIn(state, s))) n++
    }
    return n
  })
}
