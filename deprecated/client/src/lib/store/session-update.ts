import type * as acp from "@daedalus/acp"
import type {
  SessionFailure,
  SessionUpdate,
  SubagentDisconnectedState,
  SubagentState,
  SubagentUpdate,
} from "@daedalus/protocol"
// Value import, but tools.ts imports only *types* from here — erased at build,
// so there is no runtime cycle.
import {
  applyTerminalMeta,
  askInfoOf,
  parentToolIdOf,
  parseTaskNotification,
  subagentItemId,
  toolNameOf,
  vendorMeta,
  spawnModelOf,
  workflowInfoOf,
} from "../tools"
import { mintItemId } from "./items"
import type {
  AsyncTaskItem,
  AutonomyItem,
  CompactionItem,
  ErrorItem,
  Placed,
  PlanItem,
  ShellItem,
  SubagentItem,
  TextItem,
  ThreadItem,
  ToolItem,
} from "./items"
import type { ThreadState } from "./thread"
import { addUsage } from "./messages"
import { fileCall, openTurnId, ownTailId } from "../trace"

// ---- update application (shared by live updates and journal rebuild) ----

/** When the step about to be added really began: the end of the last step on
    the same owner (a subagent's for its own, the thread's for the thread's) —
    or, for the first, the message that set the turn going. The agent was at
    work from then, whatever instant its first chunk or its tool call landed.
    Undefined where no earlier step has a stamp (a `session/load` narration). */
function stepFloor(items: ThreadItem[], owner: string | undefined): number | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    // A plan has no clock, and is not a step.
    if (item.parentId !== owner || item.kind === "plan") continue
    /* Not the step before this one, but one from before what is loaded. */
    if (item.borrowed) return undefined
    const end = "endedAt" in item ? item.endedAt : undefined
    const at = "at" in item ? item.at : undefined
    const start = "startedAt" in item ? item.startedAt : undefined
    return end ?? at ?? start
  }
  return undefined
}

function appendText(
  items: ThreadItem[],
  kind: TextItem["kind"],
  text: string,
  at?: number,
  parentId?: string,
  endedAt?: number
): ThreadItem[] {
  /* **The run an owner is writing, wherever it sits** — not `items.at(-1)`.
     Chunks of two sessions interleave on one thread's socket: parallel
     subagents each think at once, and every child update carries its own
     `sessionId` (so its own `parentId`). A run merged only into the literal
     last item then broke at every interleave — one thinking subagent drew as a
     row per chunk of the other's, each with its own clock, which is the
     transcript of "Thinking 10s 910ms", "Thinking 10s 637ms", "Thinking 4s
     611ms" over fragments of one sentence. So the tail is walked back to the
     newest item this owner wrote, and nothing but its own newer items may
     stand between: the moment this owner has written something else since
     (prose, a call), that earlier run is over and this chunk opens a new one.
     Which is what keeps a subagent's prose and the parent's resuming after it
     two runs rather than one, and the parent's next sentence out of the child's
     rail. */
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.parentId !== parentId) continue
    if (item.kind !== kind) break
    /* The run's end moves with every chunk that joins it, so the item ends up
       holding the last one: a run the replay split at its size cap arrives as
       two merged events, and the second's end is the run's own. */
    const grown = { ...item, text: item.text + text, endedAt: endedAt ?? item.endedAt }
    /* Inside a batch the array is the batch's own, so the chunk amends it in
       place — a replay of a 10,000-chunk thought is one copy, not 10,000. */
    if (batchItems?.has(items)) {
      items[i] = grown
      return items
    }
    const next = items.slice()
    next[i] = grown
    toolIndex.set(next, toolIndexOf(items))
    batchItems?.add(next)
    return next
  }
  /* A thought's clock starts where the step before it ended, never later than
     its own first chunk (`TextItem.startedAt`). */
  const floor = kind === "thought" && at !== undefined ? stepFloor(items, parentId) : undefined
  const startedAt = floor !== undefined && floor <= at! ? floor : undefined
  return appendItem(items, { kind, id: mintItemId(kind), text, at, endedAt, parentId, ...(startedAt !== undefined ? { startedAt } : {}) })
}

/* Agents write a synthetic user turn when a prompt is cancelled, so the model
   can see why the assistant stopped mid-sentence. It is a genuine user-role
   message in the agent's own transcript — and it stays there, in the model's
   context, which is the point. But nobody typed it, so it reads as a rule
   across the transcript, not as a user bubble. The capture keeps the agent's
   own wording (plain vs "for tool use") as the rule's label.
   Anchored on the whole (trimmed) chunk: quoting the phrase inside a real
   message must still render as that message. Pattern mirrors claude-agent-sdk's. */
const SYNTHETIC_USER_RE = /^\[(Request interrupted by user[^\]]*)\]$/

/** ACP's two terminal tool statuses — after either, nothing more is coming for
    the call, so the update that carries one is the call's own ending. */
const isSettledStatus = (status: string | null | undefined): boolean =>
  status === "completed" || status === "failed"

const metaOf = (update: object): Record<string, unknown> | undefined =>
  (update as { _meta?: Record<string, unknown> | null })._meta ?? undefined

/* Each update's `_meta` carries only what changed alongside it: the launch
   update holds the one-shot `toolResponse`, while later ones repeat constants
   like `toolName` without it — so replacing wholesale would forget the launch
   record the moment the call completed. Merged all the way down through plain
   objects: an AIR client is sent `_meta.jetbrains.air` with only the keys that
   changed, so a merge that stopped one level deep wiped the rest of the `air`
   object on every update. Arrays and scalars replace. The terminal chunks are
   not read from here — `applyTerminalMeta` takes each update's own `_meta` —
   so a merge that keeps the last chunk loses nothing. */
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

export function mergeMeta(
  prev: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!next) return prev
  if (!prev) return next
  const merged: Record<string, unknown> = { ...prev, ...next }
  for (const key of Object.keys(next)) {
    const a = prev[key]
    const b = next[key]
    if (isPlainObject(a) && isPlainObject(b)) merged[key] = mergeMeta(a, b)
  }
  return merged
}

/* ── Where a tool row is ──
   A call is announced by one `tool_call` and then updated a dozen times, so
   the fold looks up one id per update — and on a long thread that lookup was a
   scan of every item, twice (once to find it, once to rebuild the array via
   `map`). 16,193 call updates over 6,545 items spent 14.1s there, which was
   most of what opening the thread cost.

   Positions are cached beside the arrays they describe, keyed by the array
   itself: the fold is pure and returns a new array on every update, so the
   cache follows the chain rather than being invalidated by it. Every array in
   one lineage shares one map, extended in place as it meets longer arrays —
   copying it per append was itself 4.5s of the open, since a thread of 4,000
   calls copies 4,000 keys 4,000 times.

   First match wins, which is what `find` did: a journal holding one id twice
   is still read from its first row. And a lookup only ever answers with a
   position inside the array asked about — an older array sharing a map that a
   later append has grown finds nothing it does not hold, which is the one way
   sharing a growing map could go wrong. */
type ToolIndex = { map: Map<string, number>; built: number }

const toolIndex = new WeakMap<readonly ThreadItem[], ToolIndex>()

/* ── Arrays a batch owns ──
   A replay folds thousands of events through one `batch` action, and every
   event that appends or amends an item copied the whole array first
   (`[...items, item]`): 30,000 events over a 5,000-item transcript is 150
   million element copies, and it was a 1.2s blocking task on opening this
   install's largest thread.

   Inside a batch, though, the intermediate states are thrown away as they are
   produced — nothing but the batch's own next step ever reads them. So the
   first update of a batch copies as usual and the rest mutate that copy in
   place. Rails in `reducer`'s `batch` case (`beginBatch`): the set lives for
   exactly one reduce, and nesting restores the outer one.

   An array is never in the set unless a batch made it, so a committed
   transcript can still never be mutated by an update — the immutability the
   whole store is built on holds outside a batch, which is every live event. */
let batchItems: WeakSet<ThreadItem[]> | null = null

/** Open a batch: from here, arrays it builds may be amended in place.
    Returns the close, which restores whatever batch was open before. */
export function beginBatch(): () => void {
  const was = batchItems
  batchItems = new WeakSet()
  return () => {
    batchItems = was
  }
}

/**
 * Register `next` as the result of a batch step over `prev`: the batch owns
 * it (so later steps may amend it in place) and it inherits `prev`'s index
 * (so the next lookups do not rebuild it from zero).
 *
 * This is what makes every update type participate, not only the two that
 * route through `appendItem`/`replaceItem`. A `plan` arriving as `[...items,
 * plan]`, an `items.map(...)` that rewrites one row — each built a fresh array
 * that carried neither, and the next `tool_call_update` then adopted it, found
 * no entry, and re-indexed the whole transcript: measured at 6,048 full
 * rebuilds (18 million loop iterations, 51% of the fold) on one replay even
 * after the appends themselves went in place.
 *
 * A path that rewrote the array wholesale (a `filter`, a reordered list) has
 * no index to inherit, so `prev`'s is dropped rather than shared: sharing one
 * whose positions no longer match would point a lookup at the wrong row.
 */
function adopt(prev: ThreadItem[], next: ThreadItem[]): ThreadItem[] {
  if (!batchItems || next === prev) return next
  batchItems.add(next)
  /* Only an index whose positions still match can be handed on: a `map` or a
     `slice` keeps every row where it stood, an append leaves the prefix alone,
     and a `filter` that dropped a row moves the ones after it. */
  const prior = toolIndex.get(prev)
  if (prior && next.length >= prev.length) toolIndex.set(next, prior)
  return next
}

function toolIndexOf(items: ThreadItem[]): ToolIndex {
  let entry = toolIndex.get(items)
  if (!entry) {
    entry = { map: new Map(), built: 0 }
    toolIndex.set(items, entry)
  }
  /* Extended up to this array's own length. Anything already in the map is a
     row of a shorter ancestor, standing where it stood. */
  for (let i = entry.built; i < items.length; i++) {
    const item = items[i]
    if (item.kind === "tool" && !entry.map.has(item.id)) entry.map.set(item.id, i)
  }
  if (entry.built < items.length) entry.built = items.length
  return entry
}

/** An item made again keeps its place (`store/part.ts`). */
const placeOf = ({ seq, open, borrowed }: ThreadItem): Placed => ({
  ...(seq !== undefined && { seq }),
  ...(open && { open }),
  ...(borrowed && { borrowed }),
})

/** Where the row for `id` stands, or -1. */
function findTool(items: ThreadItem[], id: string): number {
  const at = toolIndexOf(items).map.get(id)
  return at !== undefined && at < items.length ? at : -1
}

/** `items` with `at` replaced. Positions do not move, so the new array shares
    its parent's index rather than copying it. Inside a batch, an array the
    batch itself made is amended where it stands (`beginBatch`). */
function replaceItem(items: ThreadItem[], at: number, item: ThreadItem): ThreadItem[] {
  if (batchItems?.has(items)) {
    items[at] = item
    return items
  }
  const next = items.slice()
  next[at] = item
  toolIndex.set(next, toolIndexOf(items))
  /* A batch made this array, so its own later steps may amend it in place. */
  batchItems?.add(next)
  return next
}

/** One item appended. Sharing the index is safe because an append moves no
    existing row: the new length is met and indexed the next time this array is
    asked about a tool. Inside a batch the array it extends is pushed to where
    it stands, for the reason `replaceItem` gives. */
function appendItem(items: ThreadItem[], item: ThreadItem): ThreadItem[] {
  if (batchItems?.has(items)) {
    /* Pushed where it stands, and the array's own index is walked to the new
       length here: an index left at the old length would be rebuilt from
       scratch (`toolIndexOf`) by the very next lookup, once per appended item
       — the cost this path exists to remove, merely moved one call along. */
    const entry = toolIndex.get(items)
    if (entry && entry.built === items.length) {
      if (item.kind === "tool" && !entry.map.has(item.id)) entry.map.set(item.id, items.length)
      entry.built++
    }
    items.push(item)
    return items
  }
  const next = [...items, item]
  toolIndex.set(next, toolIndexOf(items))
  batchItems?.add(next)
  return next
}

/* The AIR block on an update (`VENDOR_META.air`). */
const airMetaOf = (update: object): Record<string, unknown> | undefined =>
  vendorMeta(metaOf(update), "air") ?? undefined

const sessionFailureOf = (update: object): SessionFailure | null => {
  const raw = airMetaOf(update)?.sessionFailure
  if (!isPlainObject(raw)) return null
  if (typeof raw.id !== "string" || typeof raw.title !== "string") return null
  return raw as unknown as SessionFailure
}

/* An AIR session failure, as the transcript's error row. One row per failure
   id, placed where the first record of it arrived; a restatement under the
   same id replaces it only with a higher revision, so a replay or a stale
   repeat is a no-op. The actions are the agent's, and only the ones a client
   door already exists for are kept — `retry` is the row's own Retry, which
   re-sends the thread's last prompt. `login`/`new_session` have no door on a
   transcript row yet, and an action is never inferred from `category`. */
function upsertFailure(items: ThreadItem[], failure: SessionFailure, at?: number): ThreadItem[] {
  const id = `failure:${failure.id}`
  const revision = typeof failure.revision === "number" ? failure.revision : 0
  const index = items.findIndex((i) => i.kind === "error" && i.id === id)
  const prev = index >= 0 ? (items[index] as ErrorItem) : undefined
  if (prev && (prev.revision ?? 0) >= revision) return items
  const prompt = Array.isArray(failure.actions) && failure.actions.includes("retry")
    ? (items.filter((i) => i.kind === "user" && !i.parentId).at(-1) as TextItem | undefined)
    : undefined
  const item: ErrorItem = {
    kind: "error",
    id,
    title: failure.title,
    ...(failure.details ? { detail: failure.details } : {}),
    ...(prompt?.text ? { retryText: prompt.text } : {}),
    ...(prompt?.attachments?.length ? { retryAttachments: prompt.attachments } : {}),
    ...(failure.severity === "warning" ? { severity: "warning" as const } : {}),
    /* A warning is a retry in flight unless it is the agent's `advisory`, which
       is a note to keep. */
    ...(failure.severity === "warning" && failure.category !== "advisory" ? { transient: true } : {}),
    revision,
    at: prev?.at ?? at,
  }
  return prev ? items.map((i, n) => (n === index ? item : i)) : [...items, item]
}

/** Past this an inline image from a replay is described rather than held. */
const MAX_INLINE_HISTORY_IMAGE_BYTES = 256 * 1024

function pushHistoryImage(
  items: ThreadItem[],
  content: { data: string; mimeType: string },
  at?: number
): ThreadItem[] {
  // base64 is 4/3, near enough for a threshold.
  const size = Math.floor((content.data.length * 3) / 4)
  const oversized = size > MAX_INLINE_HISTORY_IMAGE_BYTES
  const ref = {
    // Not a harness id — nothing will ever fetch it. It exists so the chip has
    // a React key and so the shape matches every other attachment.
    id: `history:${items.length}:${size}`,
    name: oversized ? "large image (from history)" : "image",
    mimeType: content.mimeType,
    size,
    ...(oversized ? { oversized: true } : { inlineData: `data:${content.mimeType};base64,${content.data}` }),
  }
  /* Onto the user bubble this chunk belongs to, when one is already open: a
     runtime sends the prose and the picture as two chunks of one message. */
  const last = items[items.length - 1]
  if (last && last.kind === "user" && !last.parentId) {
    return [...items.slice(0, -1), { ...last, attachments: [...(last.attachments ?? []), ref] }]
  }
  return [...items, { kind: "user", id: mintItemId("user"), text: "", at, attachments: [ref] }]
}

function applyUpdate(
  items: ThreadItem[],
  update: SessionUpdate,
  allowUserChunks = false,
  sessionId?: string,
  stamp?: number,
  historyText?: string,
  historyAttachments?: TextItem["attachments"],
  endStamp?: number
): ThreadItem[] {
  /* `allowUserChunks` is set only by the replay path, so it doubles as "this is
     history": replayed items get no timestamp rather than the reload's. The run's
     own end rides the same rule — an item with no honest start can have no
     honest length either. */
  const now = stamp ?? Date.now()
  const at = allowUserChunks ? undefined : now
  /* A live chunk is its own end: each one that joins a run moves `endedAt` to
     its arrival, so a thought stops its clock at the last word it wrote and
     not at the tool call that follows it (the call lands only after the model
     has also written its arguments, which can take longer than the thinking). */
  const endedAt = allowUserChunks ? undefined : (endStamp ?? now)
  /* Whose item this is. The vendor `_meta` naming a parent tool call (Claude
     Code's Task, or the child session OpenCode projects) wins over an update
     that arrived on a subagent's session (the RFD: `sessionId` names the
     child) — but only when that tool row exists. A workflow step's own Task
     tree arrives mirrored WITH the step's session id AND the Task attribution,
     and filing it under the step flattened the tree Claude Code's native
     transcript nests. But claude-agent-acp with native subagent sessions never
     sends the Task row at all, while every child update keeps its
     `parentToolUseId`: meta-first there filed the whole child under a head
     that never arrives, and it drew flat. So a missing tool yields to the
     session. No meta, but a session — the child's item. Neither — the
     thread's own. */
  // ponytail: O(n) scan per child update that carries both; index ids if replay of huge transcripts gets slow.
  const ownerOf = (metaParent: string | undefined): string | undefined =>
    metaParent !== undefined && (!sessionId || items.some((i) => i.id === metaParent))
      ? metaParent
      : sessionId
        ? subagentItemId(sessionId)
        : undefined
  const owner = ownerOf(parentToolIdOf(metaOf(update)))
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      if (update.content.type !== "text") return items
      const kind = update.sessionUpdate === "agent_message_chunk" ? "agent" : "thought"
      return appendText(items, kind, update.content.text, at, owner, endedAt)
    }
    case "user_message_chunk": {
      /* An image the agent is replaying back at us. It reaches here only on a
         `session/load` (a live prompt's own attachments are drawn from
         `turn_started`'s refs), and dropping it — which is what this line did
         for every non-text block — is why a replayed prompt that carried a
         picture used to show the prose and silently lose it.

         There is no harness row behind this one: it is the agent's copy, so it
         becomes an attachment with an inline data URL instead of an id. And it
         is capped, because those updates are journaled and a history with
         twenty images would otherwise write twenty base64 blobs into
         `session_events`: over the cap the chip says "large image (from
         history)" rather than holding megabytes in the store. The journal cost
         is then bounded by the agent's own history rather than by anything the
         composer does. */
      if (update.content.type === "image" && !owner) {
        return pushHistoryImage(items, update.content, at)
      }
      if (update.content.type !== "text") return items
      /* A subagent's "user" turns are its tool results and the brief it was
         handed, echoed by the runtime for the model's benefit. Nobody typed
         them and the brief is already on the parent, so they are dropped
         rather than counted as prompts by everything that counts prompts. */
      if (owner) return items
      /* A background task announcing that it finished. The runtime injects it
         as a user turn so the model reads it on its next turn, but nobody
         typed it and no local push mirrors it — so unlike an ordinary user
         chunk it has to pass through LIVE as well as on replay, and it must
         not render as a bubble of XML. `notice` is the existing home for an
         agent-authored transcript event; the renderer parses the block. */
      if (historyAttachments?.length) {
        const text = historyText ?? update.content.text
        const last = items[items.length - 1]
        if (last?.kind === "user" && !last.parentId) {
          return [
            ...items.slice(0, -1),
            { ...last, text: last.text + text, attachments: [...(last.attachments ?? []), ...historyAttachments] },
          ]
        }
        return [...items, { kind: "user", id: mintItemId("user"), text, at, attachments: historyAttachments }]
      }
      if (parseTaskNotification(update.content.text)) {
        const text = update.content.text.trim()
        /* Deduped across the whole transcript, not just against the previous
           item: a load replay can restate a turn the client already has (and
           has been observed restating one turn twice inside a single replay),
           with other items in between. The block carries the task's id, so
           identical text is the same completion — the way a repeated tool_call
           is the same call by its toolCallId. */
        if (items.some((item) => item.kind === "notice" && item.text === text)) return items
        return [...items, { kind: "notice", id: mintItemId("notice"), text, at }]
      }
      // Live prompts push user messages locally, so the agent echo is skipped —
      // EXCEPT during a session/load replay, where chunks are the only source.
      if (!allowUserChunks) return items
      const synthetic = SYNTHETIC_USER_RE.exec(update.content.text.trim())
      // Not appendText: two interrupts in a row are two rules, never one
      // concatenated label.
      // Live cancels push their own notice from actions.stop() so the rule (and
      // its Continue button) appears immediately; on replay the agent's own
      // wording rebuilds the transcript and supersedes it.
      if (synthetic) {
        return [...items, { kind: "notice", id: mintItemId("notice"), text: synthetic[1], at }]
      }
      return appendText(items, "user", update.content.text, at)
    }
    case "tool_call": {
      const item: ToolItem = {
        kind: "tool",
        id: update.toolCallId,
        title: update.title,
        name: toolNameOf(update) ?? undefined,
        status: update.status ?? "pending",
        toolKind: update.kind ?? undefined,
        rawInput: update.rawInput,
        rawOutput: update.rawOutput,
        content: update.content ?? [],
        locations: update.locations ?? [],
        meta: metaOf(update),
        terminal: applyTerminalMeta(undefined, metaOf(update)),
        startedAt: now,
        at,
        // An agent may announce a call already finished, and then this is the
        // only update it ever sends.
        endedAt: allowUserChunks || !isSettledStatus(update.status) ? undefined : now,
      }
      const found = findTool(items, item.id)
      const existing = found < 0 ? undefined : (items[found] as ToolItem)
      /* A re-announced call is replaced wholesale, bar what it may have learned
         since: who it belongs to, and when it settled — a call that has reached
         a terminal status has not un-reached it. Claude Code's attribution is
         best-effort — a child's `tool_call` can go out before the runtime
         knows which Task it serves and be told on a later update — so an
         owner once learned is never forgotten. */
      item.parentId = owner ?? existing?.parentId
      item.name = item.name ?? existing?.name
      /* A re-announced call started when it was first announced — a
         restatement is later only because it was sent later. A call announced
         already finished (its one and only update) started where the step
         before it ended: stamping it at its arrival made its start its end,
         and the row had no length to say. */
      if (existing) item.startedAt = existing.startedAt
      else if (item.endedAt !== undefined) {
        const floor = stepFloor(items, item.parentId)
        if (floor !== undefined && floor <= item.endedAt) item.startedAt = floor
      }
      /* The FIRST ending, not the latest: a restatement arrives later simply
         because it was sent later, and the call did not end twice. */
      item.endedAt = existing?.endedAt ?? item.endedAt
      /* Held with the clock it adjusts: a restatement does not forget a wait. */
      item.waitingSince = existing?.waitingSince
      item.waitedMs = existing?.waitedMs
      if (existing) return replaceItem(items, found, { ...item, ...placeOf(existing) })
      return appendItem(items, item)
    }
    case "tool_call_update": {
      const at = findTool(items, update.toolCallId)
      /* An update for a call the journal never announced: nothing on screen
         to amend, and inventing a headless row would draw a step with no
         title. Dropped, which is what the `map`'s no-op was. */
      if (at < 0) return items
      const i = items[at] as ToolItem
      const meta = mergeMeta(i.meta, metaOf(update))
      const status = update.status ?? i.status
      return replaceItem(items, at, {
        ...i,
        title: update.title ?? i.title,
        status,
        /* Where the call stopped, for the row to say how long it took once
           nothing is ticking any more. First one wins — a runtime that
           restates a terminal update has not moved the ending — and a
           `session/load` replay is left without one, its stamps being the
           reload's rather than the call's (`at` above makes the same call). */
        endedAt: i.endedAt ?? (allowUserChunks || !isSettledStatus(status) ? undefined : now),
        toolKind: update.kind ?? i.toolKind,
        rawInput: update.rawInput ?? i.rawInput,
        rawOutput: update.rawOutput ?? i.rawOutput,
        content: update.content ?? i.content,
        locations: update.locations ?? i.locations,
        meta,
        terminal: applyTerminalMeta(i.terminal, metaOf(update)),
        // From the MERGED meta: a later update that repeats `toolName`
        // without the parent must not lose an attribution already learned —
        // and the meta's tool parent outranks the session owner here for the
        // same reason it does in `owner` above.
        parentId: ownerOf(parentToolIdOf(meta)) ?? i.parentId,
      })
    }
    case "plan": {
      // The legacy channel: one plan per session, replaced wholesale each
      // time — per owner: a subagent's plan is its own, keyed apart so it can
      // never replace the thread's.
      const id = owner ? `plan@${owner}` : "plan"
      const plan: PlanItem = { kind: "plan", id, entries: update.entries, parentId: owner }
      return items.some((i) => i.kind === "plan" && i.id === id)
        ? items.map((i) => (i.kind === "plan" && i.id === id ? plan : i))
        : [...items, plan]
    }
    case "plan_update": {
      /* The newer channel. Each variant replaces that plan entirely — the spec
         is explicit that an update carries the whole thing, so there is nothing
         to merge. An unknown variant is dropped rather than rendered as an
         empty plan. */
      const content = update.plan
      const base = {
        kind: "plan" as const,
        id: owner ? `plan:${content.planId}@${owner}` : `plan:${content.planId}`,
        entries: [],
        parentId: owner,
      }
      /* Schema v1.32 (SDK 2.7) folded `type: "file"` into `markdown` + `path`,
         but a journal written before it still replays the old variant, so its
         reader stays — on a widened view, since the union no longer names it. */
      const legacy = content as { type: string; uri?: unknown }
      const plan: PlanItem | null =
        content.type === "items"
          ? { ...base, entries: content.entries }
          : content.type === "markdown"
            ? { ...base, markdown: content.content, ...(content.path ? { uri: content.path } : {}) }
            : legacy.type === "file" && typeof legacy.uri === "string"
              ? { ...base, uri: legacy.uri }
              : null
      if (!plan) return items
      /* Except one: an AIR client that declared `planContentDelta` is sent a
         markdown plan whole once, and after that an empty `content` with the
         appended text at `_meta.jetbrains.air.contentDelta`. Only an empty
         content with a delta, onto a plan we hold, appends — anything else is
         a snapshot and replaces, as above. */
      const delta = airMetaOf(update)?.contentDelta
      if (content.type === "markdown" && content.content === "" && typeof delta === "string") {
        const held = items.find((i): i is PlanItem => i.kind === "plan" && i.id === plan.id)
        if (held) {
          return items.map((i) => (i === held ? { ...held, markdown: (held.markdown ?? "") + delta } : i))
        }
      }
      return items.some((i) => i.kind === "plan" && i.id === plan.id)
        ? items.map((i) => (i.kind === "plan" && i.id === plan.id ? plan : i))
        : [...items, plan]
    }
    case "compaction_update": {
      /* Patch semantics, per field: an omitted `summary`/`error` leaves what is
         stored alone, `null` clears it, a value replaces it. `summary: []` is a
         value that happens to clear too. Conflating "absent" with "empty" here
         would wipe a streamed summary the moment the terminal update lands
         without one — which is exactly how agents send it. */
      const id = owner ? `compaction:${update.compactionId}@${owner}` : `compaction:${update.compactionId}`
      const existing = items.find(
        (i): i is CompactionItem => i.kind === "compaction" && i.id === id
      )
      const summary =
        update.summary === undefined ? (existing?.summary ?? []) : (update.summary ?? [])
      const error =
        update.error === undefined ? existing?.error : (update.error ?? undefined)
      const item: CompactionItem = {
        kind: "compaction",
        id,
        status: update.status,
        summary,
        error,
        at: existing?.at ?? at,
        parentId: existing?.parentId ?? owner,
      }
      return existing
        ? items.map((i) => (i.kind === "compaction" && i.id === id ? item : i))
        : [...items, item]
    }
    case "compaction_summary_chunk": {
      /* Appends to a compaction already on screen. The spec has chunks arrive
         only between the `in_progress` update and the terminal one, so a chunk
         for an id we have never seen is a stray — dropped rather than made into
         a headless summary with no status to describe it. */
      const id = owner ? `compaction:${update.compactionId}@${owner}` : `compaction:${update.compactionId}`
      return items.map((i) =>
        i.kind === "compaction" && i.id === id
          ? { ...i, summary: [...i.summary, update.content] }
          : i
      )
    }
    case "plan_removed": {
      // The agent abandoned this plan; leaving it on screen would describe work
      // nobody is doing any more.
      const id = owner ? `plan:${update.planId}@${owner}` : `plan:${update.planId}`
      return items.filter((i) => !(i.kind === "plan" && i.id === id))
    }
    case "subagent_update":
      /* The RFD's one upsert, the harness's canonical subagent shape. Sent on
         the parent's session — so `owner` here is the parent when the parent
         is itself a child, and undefined at the top — and the first for an
         unknown child announces it, before every update of the child's, which
         is what lets the reducer file those under an item that already
         exists. An omitted field is unchanged, `null` clears one, and `state`
         is a whole snapshot; a `session/load` restates it. */
      return upsertSubagent(items, subagentPatchOf(update), owner, now, at)
    case "subagent_spawned":
      /* The superseded draft pair, which old journals hold and the workflow
         engine's mirror still writes (an old reader is never deleted). Read
         as exactly the patch the RFD's announcement is — a spawn restates
         name and task and is running by definition — so the two shapes build
         one tree. */
      return upsertSubagent(
        items,
        {
          sessionId: update.subagentSessionId,
          title: update.name,
          description: update.task,
          capabilities: update.capabilities ?? {},
          state: "running",
          cwd: update.cwd,
          additionalDirectories: update.additionalDirectories,
          prompt: update.prompt,
          meta: metaOf(update),
        },
        owner,
        now,
        at
      )
    case "subagent_state_update":
      /* The draft's ending: the RFD's state snapshot and nothing else. */
      return upsertSubagent(items, { sessionId: update.subagentSessionId, state: update.state, meta: metaOf(update) }, owner, now, at)
    /* ── Async background tasks ──
       A dynamic workflow, announced by the adapter's AIR lifecycle. Only a
       workflow is kept: a backgrounded shell command is already drawn as its
       own tool call, and a monitor is not work anyone asked for. Upsert,
       because `session/load` restates a spawn it has already sent.

       `showInTranscript` is deliberately NOT consulted, and it took a live run
       to learn why. The SDK sends `background_tasks_changed` — a level with no
       transcript policy on it — before `task_started`, which the adapter's own
       note calls unspecified but "in practice the level precedes them". Seeing
       the level first, the adapter marks the task a panel-only recovery and
       pins `showInTranscript` to false *forever*, because a late
       `skip_transcript: true` must not be able to retract a card it had
       already drawn. Sound for a task whose kind it does not yet know — and
       always wrong for this one: `local_workflow` is the Workflow tool and
       nothing else, so it is user work by definition, never the housekeeping
       (monitors, update watchers) that the flag exists to hide. Gating on it
       meant every native run was dropped here in silence. */
    case "async_task_spawned": {
      if (update.taskType !== "workflow") return items
      const id = `async-task:${update.asyncTaskId}`
      const existing = items.find((i): i is AsyncTaskItem => i.kind === "async-task" && i.id === id)
      const item: AsyncTaskItem = {
        kind: "async-task",
        id,
        taskId: update.asyncTaskId,
        name: update.name,
        taskType: update.taskType,
        description: update.description,
        state: existing?.state ?? "running",
        summary: existing?.summary,
        toolCallId: update.toolCallId ?? existing?.toolCallId,
        progress: existing?.progress ?? [],
        usage: existing?.usage,
        startedAt: existing?.startedAt ?? now,
        at: existing?.at ?? at,
        parentId: owner ?? existing?.parentId,
      }
      return existing
        ? items.map((i) => (i.kind === "async-task" && i.id === id ? item : i))
        : [...items, item]
    }
    /* A beat. `workflowProgress` is the run's whole shape restated, so it
       REPLACES what we held rather than appending to it — the runtime rewrites
       an agent's entry in place as it works, and accumulating would leave every
       agent on screen once per beat. A beat that carries none (an unpatched
       adapter) still moves the run's totals, so the array is only replaced when
       one actually arrived.

       A beat for a task we never took the spawn of is a stray — dropped rather
       than made into a headless run, the same rule `compaction_summary_chunk`
       follows. */
    case "async_task_progress": {
      const id = `async-task:${update.asyncTaskId}`
      return items.map((i) =>
        i.kind === "async-task" && i.id === id
          ? {
              ...i,
              description: update.description ?? i.description,
              summary: update.summary ?? i.summary,
              usage: update.usage ?? i.usage,
              toolCallId: i.toolCallId ?? update.toolCallId,
              progress: update.workflowProgress ?? i.progress,
            }
          : i
      )
    }
    case "async_task_state_update": {
      const id = `async-task:${update.asyncTaskId}`
      return items.map((i) =>
        i.kind === "async-task" && i.id === id
          ? {
              ...i,
              state: update.state,
              summary: update.summary ?? i.summary,
              /* The adapter mentions the launching call whenever it happens to
                 have one, which for some runs is only here, on the last frame. */
              toolCallId: i.toolCallId ?? update.toolCallId,
            }
          : i
      )
    }
    /* A workflow run held or released. The run has no item — it is folded at
       view time from its steps — so the hold is stamped onto every step that
       carries the run's id, and the card reads it off any of them. Journaled,
       so a replayed run stands where it stood. */
    case "_daedalus/workflow_state": {
      return items.map((i) =>
        i.kind === "subagent" && i.workflow?.runId === update.runId
          ? { ...i, workflow: { ...i.workflow, paused: update.paused } }
          : i
      )
    }
    /* What the step's turn cost, lifted off the child's own `turn_ended` by the
       workflow runner (see SubagentUsage in the protocol). One per settled
       turn, so it accumulates — `addUsage` is the same fold the thread's own
       total uses, and each event is journaled exactly once, so a replay cannot
       count a turn twice. */
    case "_daedalus/subagent_usage": {
      const id = subagentItemId(update.subagentSessionId)
      return items.map((i) =>
        i.kind === "subagent" && i.id === id ? { ...i, usage: addUsage(i.usage ?? null, update.usage) } : i
      )
    }
    /* The durable half of an auto-answered permission or elicitation. Appended
       rather than folded onto the tool row it names: the tool call may not have
       arrived yet (an agent asks before it acts) and, for an elicitation, there
       is no tool row at all. Its place in the transcript is where the question
       was answered, which is what a reader is looking for. */
    case "_daedalus/autonomy_answer": {
      const item: AutonomyItem = {
        kind: "autonomy",
        id: update.toolCallId ? `autonomy:${update.toolCallId}` : mintItemId(`autonomy:${update.kind}`),
        request: update.kind,
        ...(update.toolKind ? { toolKind: update.toolKind } : {}),
        ...(update.title ? { title: update.title } : {}),
        answer: update.answer.answer,
        timedOut: update.answer.timedOut,
        at: now,
        ...(owner ? { parentId: owner } : {}),
      }
      return [...items, item]
    }
    /* A `!` line the user ran, in the thread where it was run. Appended, like
       the autonomy row above: it is an act of the user's, not a patch to
       anything already on screen. Unlike the agent's own tool steps it fired no
       turn — the server ran the line and wrote this row — so `turnActive` never
       moved and the agent was never told. */
    case "_daedalus/shell": {
      /* Keyed by the caller's id, not appended: the composer draws the row the
         moment the line starts, and the `running`/`done` updates that follow are
         that same row with more said about it. The first update to arrive fixes
         its place, the way a compaction's first one does. */
      const id = `shell:${update.shellId}`
      const index = items.findIndex((i) => i.kind === "shell" && i.id === id)
      const prev = index >= 0 ? (items[index] as ShellItem) : undefined
      const output = update.output ?? ""
      const exitCode = update.exitCode ?? null
      const timedOut = update.timedOut ?? false
      /* The same update a second time — the fan-out and this device's own
         dispatch are the same news — must not rebuild the item, or the row
         re-renders for nothing. */
      if (
        prev &&
        prev.command === update.command &&
        prev.status === update.status &&
        prev.output === output &&
        prev.exitCode === exitCode &&
        prev.timedOut === timedOut
      ) {
        return items
      }
      const item: ShellItem = {
        kind: "shell",
        id,
        command: update.command,
        status: update.status,
        output,
        exitCode,
        timedOut,
        at: prev?.at ?? now,
        ...(owner ? { parentId: owner } : {}),
      }
      return index >= 0 ? items.map((i, n) => (n === index ? item : i)) : [...items, item]
    }
    /* The AIR failure record rides a `session_info_update` (the rest of which
       — title, timestamps — is the server's to say, not the transcript's). The
       failure of a running turn also comes back on the prompt's response,
       which the server lifts onto `turn_ended.failure`; the socket hands that
       one here as this same update, so both doors are one reader. */
    case "session_info_update": {
      const failure = sessionFailureOf(update)
      return failure ? upsertFailure(items, failure, at) : items
    }
    /* ACP's `notice`: a warning, a deprecation, a config problem the agent
       reports without a turn failing. The error row in a softer tone. It
       carries no id, so its words are its key — a `session/load` restating
       one must not draw it twice, the same bargain task notifications make. */
    case "notice": {
      const id = `acp-notice:${update.title}\n${update.description ?? ""}`
      if (items.some((i) => i.kind === "error" && i.id === id)) return items
      const item: ErrorItem = {
        kind: "error",
        id,
        title: update.title,
        ...(update.description ? { reason: update.description } : {}),
        ...(update.severity === "error" ? {} : { severity: update.severity === "info" ? "info" : "warning" }),
        at,
      }
      return [...items, item]
    }
    /* A child's context occupancy. Session-level for the thread — and dropped
       there — but a step IS a session, so on this side of the fence it is the
       one thing that says how full the worker's own window got. */
    case "usage_update": {
      if (!owner) return items
      return items.map((i) => (i.kind === "subagent" && i.id === owner ? { ...i, context: update } : i))
    }
    default:
      return items
  }
}

/**
 * One update folded into the transcript, with the batch's own bookkeeping done
 * (`adopt`): the array it returns is the batch's to amend from here on and
 * inherits the index of the array it came from, whichever branch built it.
 */
export function applySessionUpdate(
  items: ThreadItem[],
  update: SessionUpdate,
  allowUserChunks = false,
  sessionId?: string,
  stamp?: number,
  historyText?: string,
  historyAttachments?: TextItem["attachments"],
  endStamp?: number
): ThreadItem[] {
  return adopt(
    items,
    applyUpdate(items, update, allowUserChunks, sessionId, stamp, historyText, historyAttachments, endStamp)
  )
}

/**
 * What one step cost, out of the only mid-turn reading there is.
 *
 * ACP reports tokens once, on `turn_ended` — that is the turn's bill and it is
 * what the footer prints. Nothing in the protocol says what a *step* inside it
 * cost. But `usage_update` is not the running context total it sounds like:
 * both runtimes that send one fill `used` with the **last model request's** own
 * token count (claude-agent-acp from the assistant message's `message_start` /
 * `message_delta` usage, codex-acp from `tokenUsage.last`), which is exactly a
 * step's bill — the context that request carried plus what it wrote.
 *
 * So the reading is real and only its *owner* has to be inferred, which is what
 * the mark is for. A request reports twice: once when it opens, before it has
 * written anything, and once when it closes, by which time the steps it decided
 * on are in the transcript. The tail item is therefore unchanged for the first
 * and has moved for the second — so a reading at a tail that has not moved is
 * the next request opening and is dropped, and one at a tail that has is the
 * request closing, filed against the last thing it produced. One figure per
 * model request, on the step it ended with.
 *
 * Two deliberate limits. A tail is the last **top-level** item: a subagent's
 * own requests are not metered here (claude-agent-acp reports only the main
 * loop), so a reading that arrives while a rail is filling belongs to the Task
 * call that owns the rail, not to whatever row is deepest. And a runtime that
 * refines its reading a second time at the same tail is not read twice — the
 * later, larger figure is dropped rather than risk reading the next request's
 * opening as a refinement. The figure is drawn as approximate for both reasons.
 */
/* ── Subagent sessions ──
   What one update says about a child, whichever shape said it. `undefined` is
   "unchanged" and `null` is "cleared", as the RFD has it; `state` is what the
   snapshot can say in the row's own words — running, or how it ended — and
   absent when it says nothing the row can keep (`unknown`, an extension state
   nobody here knows, a cleared snapshot). */
interface SubagentPatch {
  sessionId: string
  title?: string | null
  description?: string | null
  capabilities?: SubagentItem["capabilities"] | null
  state?: "running" | SubagentState
  /** What the child spent, when its ending says it (the RFD's `idle.usage`). */
  usage?: acp.Usage
  cwd?: string | null
  additionalDirectories?: string[] | null
  /** The whole brief, where a shape has a field for it (the draft's `prompt`). */
  prompt?: string
  meta: unknown
}

/** The harness's one extension state: a child that was lost rather than
    finished (`subagent-update.ts` on the server spells the value). */
const DISCONNECTED_STATE: SubagentDisconnectedState = "_daedalus/disconnected"

/** The RFD's snapshot in the row's words. `idle` is an ending named by its
    stop reason; `requires_action` is a child blocked on a question — still at
    work; `unknown` and a foreign extension keep what the row had. */
function subagentStateOf(state: SubagentUpdate["state"]): "running" | SubagentState | undefined {
  if (!state) return undefined
  switch (state.state) {
    case "running":
    case "requires_action":
      return "running"
    case "idle": {
      /* `idle` is "ready for another prompt", not "finished": only the stop
         reason says how the work ended. `end_turn` is the one success; a
         child cut off by a limit did not do what it was asked (the same rule
         a `length` finish follows on the thread's own turn); and an omitted,
         `null` or unknown reason is "not reported" — the row keeps what it
         had rather than being drawn as a success nobody claimed. */
      const reason = (state as { stopReason?: unknown }).stopReason
      if (reason === "end_turn") return "completed"
      if (reason === "cancelled") return "cancelled"
      if (reason === "error" || reason === "refusal" || reason === "max_tokens" || reason === "max_turn_requests") {
        return "failed"
      }
      return undefined
    }
    case DISCONNECTED_STATE:
      return "disconnected"
    default:
      return undefined
  }
}

function subagentPatchOf(update: SubagentUpdate): SubagentPatch {
  return {
    sessionId: update.sessionId,
    title: update.title,
    description: update.description,
    /* `cancel` is a capability object (`{}` is "supported") or absent/null. */
    capabilities:
      update.capabilities === undefined
        ? undefined
        : update.capabilities === null
          ? null
          : { ...(update.capabilities.cancel ? { cancel: true } : {}) },
    state: subagentStateOf(update.state),
    /* The RFD's idle snapshot may carry what the child's foreground work
       cost (`IdleStateUpdate.usage`) — the one place a runtime speaking the
       RFD reports it. Our own runtime says it on `_daedalus/subagent_usage`
       instead and leaves this empty, so the two never meet on one row. */
    usage: update.state?.state === "idle" ? ((update.state as { usage?: acp.Usage | null }).usage ?? undefined) : undefined,
    cwd: update.cwd,
    additionalDirectories: update.additionalDirectories,
    meta: metaOf(update),
  }
}

/** Upsert by `subagent:<sessionId>`: the first update fixes the row's place
    and every later one patches it where it sits. */
function upsertSubagent(
  items: ThreadItem[],
  patch: SubagentPatch,
  owner: string | undefined,
  now: number,
  at: number | undefined
): ThreadItem[] {
  const id = subagentItemId(patch.sessionId)
  const existing = items.find((i): i is SubagentItem => i.kind === "subagent" && i.id === id)
  /* A stray: an update for a child nobody announced that announces nothing
     itself — no name, no brief, not running. The RFD's first update for a
     child IS its announcement, and one that names it or says it runs is one
     whatever else it lacks; a bare ending for an unknown child (the draft's
     `subagent_state_update` outliving its spawn) has always been dropped
     rather than drawn as a headless row. */
  if (!existing && patch.state !== "running" && patch.title == null && patch.description == null) return items
  const meta = patch.meta
  /* Our runtime trims `task` for the RFD and sends the whole brief in
     `_meta.daedalus.prompt`. */
  const daedalusBrief = vendorMeta(meta, "daedalus")?.prompt
  const brief = typeof daedalusBrief === "string" ? daedalusBrief : undefined
  const state = patch.state ?? existing?.state ?? "running"
  const wasRunning = existing?.state === "running"
  const item: SubagentItem = {
    kind: "subagent",
    id,
    sessionId: patch.sessionId,
    /* A cleared title or brief is the client's fallback to choose. */
    name: patch.title === undefined ? (existing?.name ?? "Subagent") : (patch.title ?? "Subagent"),
    task: patch.description === undefined ? (existing?.task ?? "") : (patch.description ?? ""),
    capabilities: patch.capabilities === undefined ? (existing?.capabilities ?? {}) : (patch.capabilities ?? {}),
    workflow: workflowInfoOf(meta) ?? existing?.workflow,
    ask: askInfoOf(meta) ?? existing?.ask,
    runId: harnessRunOf(meta) ?? existing?.runId,
    /* A `session/load` restating the announcement keeps what the first said. */
    model: spawnModelOf(meta).model ?? existing?.model,
    role: spawnModelOf(meta).role ?? existing?.role,
    /* Placement is a patch: a key the update leaves out keeps what was said,
       `null` is "cleared" and reads as never said. */
    cwd: patch.cwd === undefined ? existing?.cwd : (patch.cwd ?? undefined),
    additionalDirectories:
      patch.additionalDirectories === undefined
        ? existing?.additionalDirectories
        : (patch.additionalDirectories ?? undefined),
    prompt: patch.prompt ?? brief ?? existing?.prompt,
    /* The ending's figure is added once, on the settle (running → idle) or
       for a child first met already ended — the same fold
       `_daedalus/subagent_usage` uses. A restated snapshot (a `session/load`
       saying the ending again) is not a second bill. */
    usage:
      patch.usage && (wasRunning || !existing) && state !== "running"
        ? addUsage(existing?.usage ?? null, patch.usage)
        : existing?.usage,
    context: existing?.context,
    /* Only a running child's settle adds time — a restated end is not a second turn. */
    durationMs:
      existing && wasRunning && state !== "running"
        ? (existing.durationMs ?? 0) + Math.max(0, now - (existing.runningSince ?? existing.startedAt))
        : existing?.durationMs,
    /* A restated announcement keeps the run it restates; a settled child
       announced again is a wake, and its clock starts here. */
    runningSince:
      state === "running" ? (wasRunning ? (existing?.runningSince ?? now) : now) : existing?.runningSince,
    state,
    startedAt: existing?.startedAt ?? now,
    at: existing?.at ?? at,
    parentId: owner ?? existing?.parentId,
  }
  if (existing) Object.assign(item, placeOf(existing))
  return existing ? items.map((i) => (i.kind === "subagent" && i.id === id ? item : i)) : [...items, item]
}

function markStepUsage(
  thread: ThreadState,
  update: acp.UsageUpdate,
  at: number
): Pick<ThreadState, "stepUsage" | "stepAt" | "usageMark"> {
  const kept = { stepUsage: thread.stepUsage, stepAt: thread.stepAt, usageMark: thread.usageMark }
  if (!(update.used > 0)) return kept
  let tail: ThreadItem | undefined
  for (let i = thread.items.length - 1; i >= 0; i--) {
    if (!thread.items[i].parentId) {
      tail = thread.items[i]
      break
    }
  }
  if (!tail || thread.usageMark === tail.id) return kept
  return { stepUsage: { ...thread.stepUsage, [tail.id]: update }, stepAt: { ...thread.stepAt, [tail.id]: at }, usageMark: tail.id }
}

/** Folds a step's own bill into the running turn's, when the runtime says it. */
function liveStep(thread: ThreadState, update: acp.UsageUpdate): Pick<ThreadState, "liveUsage"> | null {
  const step = vendorMeta(update._meta, "daedalus")?.step as acp.Usage | null | undefined
  return step ? { liveUsage: addUsage(thread.liveUsage, step) } : null
}

/** Session-level (non-transcript) updates applied to ThreadState. */
export function applyMetaUpdate(
  thread: ThreadState,
  update: SessionUpdate,
  allowUserChunks = false,
  sessionId?: string,
  stamp?: number,
  historyText?: string,
  historyAttachments?: TextItem["attachments"],
  endStamp?: number
): ThreadState {
  /* A subagent's session-level state is its own — its mode, its options, its
     context window. None of it describes the thread, so none of it reaches
     ThreadState; only its transcript does. */
  const sessionLevel =
    update.sessionUpdate === "current_mode_update" ||
    update.sessionUpdate === "config_option_update" ||
    update.sessionUpdate === "available_commands_update" ||
    update.sessionUpdate === "session_info_update"
  if (sessionId && sessionLevel) return thread
  /* A model call is the thread's wherever it was observed: a child's record
     (filed on the child's session id) is kept with the thread's, named by its
     child, so the Trace panel reads one list. Filed under the open turn. */
  if (update.sessionUpdate === "_daedalus/model_call")
    return {
      ...thread,
      calls: fileCall(thread.calls, update.call, openTurnId(thread.items), sessionId, sessionId ? undefined : ownTailId(thread.items)),
    }
  /* The one session-level update a child still has somewhere to go: its
     context occupancy is not the thread's, but it IS the step's, and the step
     is an item. Everything else about a child's session dies here. */
  if (sessionId && update.sessionUpdate === "usage_update")
    return {
      ...thread,
      items: applySessionUpdate(thread.items, update, allowUserChunks, sessionId, stamp, historyText, historyAttachments),
    }
  switch (update.sessionUpdate) {
    case "current_mode_update":
      return thread.modes
        ? { ...thread, modes: { ...thread.modes, currentModeId: update.currentModeId } }
        : thread
    case "config_option_update":
      return { ...thread, configOptions: update.configOptions }
    case "available_commands_update":
      return { ...thread, availableCommands: update.availableCommands }
    case "usage_update":
      return { ...thread, context: update, ...markStepUsage(thread, update, stamp ?? Date.now()), ...liveStep(thread, update) }
    default:
      return {
        ...thread,
        items: applySessionUpdate(thread.items, update, allowUserChunks, sessionId, stamp, historyText, historyAttachments, endStamp),
      }
  }
}

/** A turn can end with tool calls still in flight (cancel, agent crash) — no
    further update will ever arrive for them, so settle them at turn end instead
    of leaving a spinner running forever. A compaction is the same bargain: its
    terminal update is owed by the same process that just stopped talking.
 *
 *  Which is exactly why **losing the socket is not a reason to run this**: the
 *  turn is the server's and it keeps going with nobody attached, so a phone
 *  backgrounded mid-run came back to a transcript full of failed tools and
 *  `disconnected` workflow steps that a reconnect immediately contradicted —
 *  the run had been fine the whole time. Callers that expect to come back and
 *  be corrected (a close that will reconnect, a parked reconnect ladder) pass
 *  `settle: false`; only an ending the *agent* reported settles. */
/** The engine run a spawn belongs to (`_meta.daedalus.runId`). */
function harnessRunOf(meta: unknown): string | undefined {
  const runId = vendorMeta(meta, "daedalus")?.runId
  return typeof runId === "string" && runId ? runId : undefined
}

/** A child the harness's workflow engine spawned rather than the agent. A
    journal written before `runId` was stamped still has `workflow`/`ask`. */
const harnessChild = (item: SubagentItem): boolean =>
  item.runId !== undefined || item.workflow !== undefined || item.ask !== undefined

export function settleTools(items: ThreadItem[]): ThreadItem[] {
  return items.map((item) => {
    if (item.kind === "tool" && (item.status === "pending" || item.status === "in_progress")) {
      return { ...item, status: "failed" }
    }
    if (item.kind === "compaction" && item.status === "in_progress") {
      return { ...item, status: "failed" as acp.CompactionStatus }
    }
    /* The RFD's own word for a child whose outcome the agent can no longer
       report: not failed, not cancelled — unknown. The turn ending is exactly
       that for any child still marked running. */
    /* Except a child the harness runs itself: a workflow step, an ask or an
       own-pair subagent is the engine's, outlives the turn that launched it
       (`background`), and the engine says its end with its own
       `subagent_state_update` — even after a restart (`failRow`). Marking it
       here was every card reading `disconnected` the moment the launching turn
       answered "started", while its steps ran on. */
    if (item.kind === "subagent" && item.state === "running" && !harnessChild(item)) {
      return { ...item, state: "disconnected" }
    }
    return item
  })
}
