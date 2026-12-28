/* ── A helper conversation, read as a thread's items ──
   A helper (`server/src/helpers/`) streams AI SDK `UIMessage`s, never ACP, so
   its transcript has no reducer behind it. This turns those messages into the
   `ThreadItem`s the thread's own rows draw, so a helper conversation (the
   signal Assistant) is drawn by the same `buildRows` → `RowView` pipeline,
   under the same view options, as a thread.

   Pure apart from the clock it is handed: a UIMessage carries no times, so the
   caller remembers when each part was first seen (`HelperClock`) and passes
   that in. Parts loaded from the server were never seen arriving and get no
   `at`, the same bargain a replayed thread item makes. */
import { getToolName, isToolUIPart, type UIMessage } from "ai"
import type { ThreadItem, ToolItem } from "@/lib/store"

/** First-seen and settled stamps per item id, kept by the caller across renders. */
export type HelperClock = {
  /** Ids present when the conversation was opened: history, no clock. */
  loaded: ReadonlySet<string>
  seen: Map<string, number>
  settled: Map<string, number>
}

export function createHelperClock(messages: UIMessage[]): HelperClock {
  const loaded = new Set<string>()
  for (const message of messages) {
    message.parts.forEach((part, index) => loaded.add(partId(message, part, index)))
  }
  return { loaded, seen: new Map(), settled: new Map() }
}

type Part = UIMessage["parts"][number]

function partId(message: UIMessage, part: Part, index: number): string {
  return isToolUIPart(part) ? part.toolCallId : `${message.id}:${index}`
}

function stamp(clock: HelperClock, id: string, now: number): number | undefined {
  if (clock.loaded.has(id)) return undefined
  let at = clock.seen.get(id)
  if (at === undefined) {
    at = now
    clock.seen.set(id, at)
  }
  return at
}

const SETTLED_OK = new Set(["output-available"])
const SETTLED_BAD = new Set(["output-error", "output-denied"])

/** `get_workflow` → `Get workflow`: the row's title when the tool has no reader of its own. */
function toolTitle(name: string): string {
  const words = name.replaceAll("_", " ").trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** The items a conversation draws, in order. */
export function helperItems(messages: UIMessage[], opts: { live: boolean; clock: HelperClock; now: number }): ThreadItem[] {
  const { live, clock, now } = opts
  const items: ThreadItem[] = []
  const last = messages[messages.length - 1]

  for (const message of messages) {
    message.parts.forEach((part, index) => {
      const id = partId(message, part, index)
      if (part.type === "text") {
        if (!part.text && message.role !== "user") return
        items.push({ kind: message.role === "user" ? "user" : "agent", id, text: part.text, at: stamp(clock, id, now) })
        return
      }
      if (part.type === "reasoning") {
        if (!part.text.trim()) return
        const at = stamp(clock, id, now)
        /* A thought still streaming is the newest part of the newest message. */
        const streaming = live && message === last && index === message.parts.length - 1
        if (!streaming && at !== undefined && !clock.settled.has(id)) clock.settled.set(id, now)
        items.push({ kind: "thought", id, text: part.text, at, startedAt: at, endedAt: clock.settled.get(id) })
        return
      }
      if (!isToolUIPart(part)) return
      const name = getToolName(part)
      const ok = SETTLED_OK.has(part.state)
      const bad = SETTLED_BAD.has(part.state)
      /* A turn that ended with a call still open never finishes it: failed,
         the same reading `settleTools` gives a thread's stranded calls. */
      const status = ok ? "completed" : bad || !live ? "failed" : part.state === "input-streaming" ? "pending" : "in_progress"
      const startedAt = stamp(clock, id, now)
      if (status !== "pending" && status !== "in_progress" && startedAt !== undefined && !clock.settled.has(id)) {
        clock.settled.set(id, now)
      }
      const errorText = "errorText" in part ? part.errorText : undefined
      const tool: ToolItem = {
        kind: "tool",
        id,
        name,
        title: toolTitle(name),
        status,
        rawInput: part.input,
        rawOutput: ok ? part.output : undefined,
        content: errorText ? [{ type: "content", content: { type: "text", text: errorText } }] : [],
        locations: [],
        /* History has no clock; 0 with no end reads as a settled call of unknown length. */
        startedAt: startedAt ?? 0,
        at: startedAt,
        endedAt: clock.settled.get(id),
      }
      items.push(tool)
    })
  }
  return items
}

/** The text a failed call carried (its error), for a host card to quote. */
export function toolText(item: ToolItem): string | undefined {
  for (const block of item.content) {
    if (block.type === "content" && block.content.type === "text") return block.content.text
  }
  return undefined
}
