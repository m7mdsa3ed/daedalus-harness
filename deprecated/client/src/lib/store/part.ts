/* ── Part of a thread ──
   A thread is opened on its newest part (`attached.window`, the server's
   session-window.ts) and holds as much more as the reader has gone back for.
   What is before it is a page at a time, folded on its own and put above what is
   here (`joinEarlier`): nothing on screen is folded again. A thread that runs for
   hours lets its oldest rows go the same way (`trimThread`), and the pages bring
   them back.

   An item that is drawn or needed here though it began before the part is
   **borrowed**: the message a turn is answering, a call still running, the child
   whose steps these are. It stands at the head of the items until the page with
   the real one arrives, and then goes to its place with everything it has become
   since. */
import type { ThreadWindow } from "@daedalus/protocol"

import type { ThreadItem, TextItem, ToolItem } from "./items"
import { mergeMeta, settleTools } from "./session-update"
import type { ThreadState } from "./thread"
import { toolViewOf } from "../tools"

export interface ThreadPart {
  /** Where it begins in the server's log. 0 is all of it. */
  from: number
  /** How long the turns before it took. */
  durationMs: number
  toolDurationMs: number
  /** A page is on its way, or why the last one did not come. */
  loading: boolean
  error: string | null
}

const sum = (record: Record<string, number>): number => Object.values(record).reduce((total, value) => total + value, 0)

/** What the window said came before it has been folded: it is all borrowed. */
export function openPart(thread: ThreadState, from: number, window: ThreadWindow): Partial<ThreadState> {
  return {
    part: { from, durationMs: window.durationMs, toolDurationMs: window.toolDurationMs, loading: false, error: null },
    usage: window.usage,
    items: thread.items.map((item) => ({ ...item, borrowed: true as const })),
    usageMark: null,
  }
}

const lastIndex = <T,>(all: readonly T[], is: (one: T, i: number) => boolean): number => {
  for (let i = all.length - 1; i >= 0; i--) if (is(all[i], i)) return i
  return -1
}

const isText = (item: ThreadItem): item is TextItem => item.kind === "user" || item.kind === "agent" || item.kind === "thought"

/** What is unfinished in front of `end`, and so may still change. */
function openBefore(items: ThreadItem[], end: number): string[] {
  const open: string[] = []
  const running = new Set<string>()
  for (let i = 0; i < end; i++) {
    const item = items[i]
    const state = item.kind === "subagent" || item.kind === "async-task" ? item.state
      : item.kind === "tool" || item.kind === "compaction" || item.kind === "shell" ? item.status
      : null
    if (state !== "running" && state !== "pending" && state !== "in_progress") continue
    open.push(item.id)
    if (item.kind === "subagent" || item.kind === "tool") running.add(item.id)
  }
  /* And the words each of those is in the middle of. */
  for (let i = end - 1; i >= 0 && running.size > 0; i--) {
    const item = items[i]
    if (item.parentId && running.delete(item.parentId) && isText(item)) open.push(item.id)
  }
  return open
}

/** Say where in the log the item just appended began, so the part can be cut in front of it. */
export function placeLast(thread: ThreadState, before: number, seq: number | undefined): void {
  const { items } = thread
  if (!thread.part || seq === undefined || items.length !== before + 1) return
  /* Made by the action being reduced and seen by nobody yet. */
  const item = items[before]
  item.seq = seq
  const open = openBefore(items, before)
  if (open.length > 0) item.open = open
}

/** A borrowed item and the real one it stood in for. */
function joined(real: ThreadItem, since: ThreadItem): ThreadItem {
  const { borrowed: _borrowed, ...now } = since
  if (real.kind === "tool" && now.kind === "tool") {
    return {
      ...real,
      ...Object.fromEntries(Object.entries(now).filter(([, value]) => value !== undefined)),
      content: now.content.length > 0 ? now.content : real.content,
      locations: now.locations.length > 0 ? now.locations : real.locations,
      meta: mergeMeta(real.meta, now.meta),
      terminal: real.terminal && now.terminal && !now.terminal.data.startsWith(real.terminal.data)
        ? { ...now.terminal, data: real.terminal.data + now.terminal.data }
        : (now.terminal ?? real.terminal),
      startedAt: real.startedAt,
      at: real.at,
    } as ToolItem
  }
  if (real.kind === "async-task" && now.kind === "async-task" && now.progress.length === 0) return { ...now, progress: real.progress }
  if (real.kind === "compaction" && now.kind === "compaction" && now.summary.length === 0) return { ...now, summary: real.summary }
  return now as ThreadItem
}

/** The first thing each speaker says after the seam, as it is with what they said
    before it: a child is not waited for, so its paragraph may have been cut in two
    (the halves are put together in `page`), and a thought began when the step
    before it ended. */
function sewn(page: ThreadItem[], rest: ThreadItem[]): ThreadItem[] {
  const met = new Set<string | undefined>()
  return rest.flatMap((item) => {
    if (met.has(item.parentId)) return [item]
    met.add(item.parentId)
    const i = lastIndex(page, (other) => other.parentId === item.parentId)
    const said = page[i]
    if (!said || (item.kind !== "agent" && item.kind !== "thought")) return [item]
    if (said.kind === item.kind) {
      page[i] = { ...said, text: said.text + item.text, endedAt: item.endedAt ?? said.endedAt }
      return []
    }
    if (item.kind !== "thought" || item.at === undefined || item.startedAt !== undefined) return [item]
    /* `stepFloor`, asked later than it would have been: an end the step has come
       to since is not one the thought began at. */
    const { endedAt, at, startedAt } = said as { endedAt?: number; at?: number; startedAt?: number }
    const floor = [endedAt, at, startedAt].find((time) => time !== undefined && time <= item.at!)
    return [floor !== undefined ? { ...item, startedAt: floor } : item]
  })
}

/** The page that ends where the part begins, already folded on its own, put above it. */
export function joinEarlier(thread: ThreadState, older: ThreadState, from: number): ThreadState {
  const part = thread.part
  if (!part) return thread
  /* Whatever this part has not heard of again was over when its turn was. */
  const page = settleTools(older.items)
  const at = new Map(page.map((item, i) => [item.id, i]))
  const left: ThreadItem[] = []
  const rest: ThreadItem[] = []
  for (const item of thread.items) {
    let i = at.get(item.id) ?? -1
    /* Words have no id of their own: they are the last their speaker said there. */
    if (i < 0 && item.borrowed && isText(item)) {
      i = lastIndex(page, (other) =>
        other.kind === item.kind && other.parentId === item.parentId && (other as TextItem).turnId === item.turnId)
    }
    if (i < 0) (item.borrowed ? left : rest).push(item)
    /* Still borrowed when the page only borrowed it too. */
    else page[i] = page[i].borrowed ? { ...joined(page[i], item), borrowed: true } : joined(page[i], item)
  }
  const borrowed = page.filter((item) => item.borrowed)
  const real = page.filter((item) => !item.borrowed)
  const since = sewn(real, rest)
  const items = [...left, ...borrowed, ...real, ...since]
  const known = new Set(thread.calls.map((call) => call.callId))
  return {
    ...thread,
    items: from > 0 ? items : items.map((item) => (item.borrowed ? { ...item, borrowed: undefined } : item)),
    turnUsage: { ...older.turnUsage, ...thread.turnUsage },
    turnDuration: { ...older.turnDuration, ...thread.turnDuration },
    turnToolDuration: { ...older.turnToolDuration, ...thread.turnToolDuration },
    turnGeneration: { ...older.turnGeneration, ...thread.turnGeneration },
    stepUsage: { ...older.stepUsage, ...thread.stepUsage },
    stepAt: { ...older.stepAt, ...thread.stepAt },
    calls: [...older.calls.filter((call) => !known.has(call.callId)), ...thread.calls],
    part: {
      from,
      durationMs: Math.max(0, part.durationMs - sum(older.turnDuration)),
      toolDurationMs: Math.max(0, part.toolDurationMs - sum(older.turnToolDuration)),
      loading: false,
      error: null,
    },
  }
}

/** A thread this long lets go of its oldest rows, down to about `KEEP`. */
export const TRIM_AT = 700
const KEEP = 300
const KEEP_AT_LEAST = 80

/** Where to cut: in front of the thread's own words for choice, else of anything of its own, else of anything. */
function cutOf(items: ThreadItem[]): number {
  const wanted = items.length - KEEP
  const last = items.length - KEEP_AT_LEAST
  const rules: ((item: ThreadItem) => boolean)[] = [
    (item) => !item.parentId && (item.kind === "agent" || item.kind === "user"),
    (item) => !item.parentId,
    () => true,
  ]
  for (const rule of rules) {
    for (let i = wanted; i < last; i++) if (items[i].seq !== undefined && rule(items[i])) return i
  }
  return -1
}

/** The thread without its oldest rows, or itself when there is nowhere to cut. */
export function trimThread(thread: ThreadState): ThreadState {
  const { items, part } = thread
  if (!part || items.length <= TRIM_AT) return thread
  const cut = cutOf(items)
  if (cut <= 0) return thread

  const needed = new Set(items[cut].open)
  const byId = new Map(items.map((item) => [item.id, item]))
  const lines = (item: ThreadItem) => {
    for (let owner = item.parentId; owner && !needed.has(owner); owner = byId.get(owner)?.parentId) needed.add(owner)
  }
  for (const id of [...needed]) if (byId.has(id)) lines(byId.get(id)!)
  for (let i = cut; i < items.length; i++) lines(items[i])
  /* The message being answered, and the lists read from anywhere in the thread. */
  const asked = items[cut].kind === "user" ? -1 : lastIndex(items, (item, i) => i < cut && item.kind === "user" && !item.parentId)
  const list = lastIndex(items, (item) => item.kind === "tool" && !item.parentId && toolViewOf(item) === "todos")
  const front = items
    .slice(0, cut)
    .filter((item, i) => i === asked || i === list || item.kind === "plan" || needed.has(item.id))
    .map((item) => ({ ...item, borrowed: true as const }))
  const kept = [...front, ...items.slice(cut)]

  const ids = new Set(kept.map((item) => item.id))
  const turns = new Set(kept.flatMap((item) => (item.kind === "user" && item.turnId ? [item.turnId] : [])))
  const gone = (id: string) => items.some((item) => item.kind === "user" && item.turnId === id) && !turns.has(id)
  const split = <T,>(record: Record<string, T>, keep: (id: string) => boolean) => ({
    kept: Object.fromEntries(Object.entries(record).filter(([id]) => keep(id))),
    let: Object.fromEntries(Object.entries(record).filter(([id]) => !keep(id))),
  })
  const inTurn = (id: string) => !gone(id)
  const duration = split(thread.turnDuration, inTurn)
  const tools = split(thread.turnToolDuration, inTurn)
  return {
    ...thread,
    items: kept,
    turns: listed(thread, cut),
    turnUsage: split(thread.turnUsage, inTurn).kept,
    turnDuration: duration.kept,
    turnToolDuration: tools.kept,
    turnGeneration: split(thread.turnGeneration, inTurn).kept,
    stepUsage: split(thread.stepUsage, (id) => ids.has(id)).kept,
    stepAt: split(thread.stepAt, (id) => ids.has(id)).kept,
    calls: thread.calls.filter((call) => call.turnId === null || inTurn(call.turnId)),
    part: {
      ...part,
      from: items[cut].seq!,
      durationMs: part.durationMs + sum(duration.let),
      toolDurationMs: part.toolDurationMs + sum(tools.let),
    },
  }
}

/** The table of contents, with the turns taken since it was sent that are about to leave the screen. */
function listed(thread: ThreadState, cut: number): ThreadState["turns"] {
  const known = new Set(thread.turns.map((turn) => turn.turnId))
  const added: ThreadState["turns"] = []
  /* A message this device sent was never told its place: at or after the last one that was. */
  let seq = thread.part!.from
  for (const item of thread.items.slice(0, cut)) {
    seq = item.seq ?? seq
    if (item.parentId) continue
    if (item.kind === "user" && item.turnId && !known.has(item.turnId)) {
      known.add(item.turnId)
      added.push({ turnId: item.turnId, seq, text: item.text.slice(0, 280), reply: "" })
    } else if (item.kind === "agent" && added.length > 0 && !added.at(-1)!.reply) added.at(-1)!.reply = item.text.slice(0, 280)
  }
  return added.length > 0 ? [...thread.turns, ...added] : thread.turns
}

/** How many messages the thread has been sent, those not loaded included. */
export function requestCount(thread: Pick<ThreadState, "items" | "turns">): number {
  const listed = new Map<string, number>()
  for (const { turnId } of thread.turns) listed.set(turnId, (listed.get(turnId) ?? 0) + 1)
  let count = thread.turns.length
  for (const item of thread.items) {
    if (item.kind !== "user" || item.borrowed) continue
    const left = item.turnId ? (listed.get(item.turnId) ?? 0) : 0
    if (left > 0) listed.set(item.turnId!, left - 1)
    else count++
  }
  return count
}

/** Whether there is more of the thread than is loaded. */
export const hasEarlier = (thread: Pick<ThreadState, "part">): boolean => (thread.part?.from ?? 0) > 0
