/* ── A helper conversation, drawn as a thread ──
   Every helper chat (the signal Assistant, the voice assistant) draws its turns
   exactly as a thread does: `helperItems` reads the UIMessages into thread
   items, `buildRows` groups them under the reader's view options, and each row
   is the thread's own `RowView` with its `TurnFooter`. One hook and one list,
   so two helper surfaces cannot drift apart from each other or from a thread. */
import * as React from "react"
import type { UIMessage } from "ai"

import { RowView } from "@/components/thread-items/rows"
import { Entrance } from "@/components/thread-view/thread-view"
import { arrivesIn } from "@/lib/morph"
import { TurnFooter } from "@/components/thread-view/turn-footer"
import { withTurnSuggestions } from "@/components/thread-view/turn-footers"
import { MessageScrollerItem } from "@/components/ui/message-scroller"
import { createHelperClock, helperItems } from "@/lib/helper-transcript"
import { thoughtsGroup, useLayoutOptions, type LayoutOptions } from "@/lib/layout-options"
import type { ThreadItem } from "@/lib/store"
import type { ThreadStatus as Status } from "@/lib/thread/status"
import { burstMs } from "@/lib/tool-batches"
import { buildRows, rowTailId, streamingRowIds, type Row } from "@/lib/transcript-rows"

const NO_COMMANDS = { definedCommands: new Map<string, string>() }
const EMPTY_ROWS: ReadonlySet<string> = new Set()
const DEFAULT_SUGGEST_KINDS: readonly string[] = ["prompts", "replies"]

export interface HelperTranscript {
  options: LayoutOptions
  items: ThreadItem[]
  rows: Row[]
  streamingRows: ReadonlySet<string>
  suggestionsAfter: ReturnType<typeof withTurnSuggestions>
  /** The thread's working line while a turn runs, else null. */
  status: Status | null
}

export function useHelperTranscript(opts: {
  messages: UIMessage[]
  /** The messages the conversation opened with: history, drawn with no clock. */
  initialMessages: UIMessage[]
  status: "submitted" | "streaming" | "ready" | "error"
  /** A failed turn, drawn as the thread's own error row at the foot. */
  error: string | null
  errorTitle?: string
  suggestKinds?: readonly string[]
}): HelperTranscript {
  const { messages, error } = opts
  const busy = opts.status === "submitted" || opts.status === "streaming"
  /* Deferred for the reason ThreadView gives: a flipped switch re-renders
     every row, and the switch itself should not wait for that. */
  const options = React.useDeferredValue(useLayoutOptions())
  const [clock] = React.useState(() => createHelperClock(opts.initialMessages))
  const lastUser = [...messages].reverse().find((m) => m.role === "user")
  const retryText = lastUser?.parts.find((part) => part.type === "text")?.text
  const errorTitle = opts.errorTitle ?? "The assistant stopped"
  const items = React.useMemo(() => {
    const read = helperItems(messages, { live: busy, clock, now: Date.now() }).filter(
      (item) => options.showConfigNotices || item.kind !== "notice",
    )
    if (error) read.push({ kind: "error", id: "helper-error", title: errorTitle, reason: error, retryText, local: true })
    return read
  }, [messages, busy, clock, error, errorTitle, retryText, options.showConfigNotices])
  const rows = React.useMemo(
    () =>
      buildRows(
        items,
        options.groupTools,
        busy,
        options.groupShellCommands,
        !options.expandEdits,
        options.answersOnly,
        options.parallelGroups ? burstMs(options.batchBurst) : undefined,
        options.groupNotes,
        thoughtsGroup(options),
        options.groupSimilar,
      ),
    [items, busy, options.groupSimilar, options.groupTools, options.groupShellCommands, options.expandEdits, options.answersOnly, options.parallelGroups, options.batchBurst, options.groupNotes, options.thoughtStep],
  )
  const kinds = opts.suggestKinds ?? DEFAULT_SUGGEST_KINDS
  const suggestionsAfter = React.useMemo(() => withTurnSuggestions(items, busy, kinds, NO_COMMANDS), [items, busy, kinds])
  const streamingRows = React.useMemo(
    () =>
      busy
        ? streamingRowIds(rows, items[items.length - 1]?.id, options.groupNotes, thoughtsGroup(options))
        : EMPTY_ROWS,
    [busy, rows, items, options.groupNotes, options.thoughtStep, options.answersOnly],
  )

  /* The thread's working line: the turn's clock, and what it is doing. */
  const [turnSince, setTurnSince] = React.useState<number | null>(null)
  React.useEffect(() => setTurnSince(busy ? Date.now() : null), [busy])
  const status: Status | null = busy
    ? { kind: "working", tone: "progress", headline: opts.status === "submitted" ? "Thinking" : "Writing", timing: turnSince ? { since: turnSince, settled: 0 } : undefined }
    : null

  return { options, items, rows, streamingRows, suggestionsAfter, status }
}

/** The rows, each the thread's own `RowView` and `TurnFooter`, inside a `MessageScroller`. */
export function HelperRows({
  transcript,
  onRetry,
  onDismissError,
  onPickSuggestion,
}: {
  transcript: HelperTranscript
  /** Sent again as a new message, as a thread's Retry is. */
  onRetry: (text: string) => void
  onDismissError: () => void
  onPickSuggestion: (text: string) => void
}) {
  const { rows, streamingRows, suggestionsAfter, options } = transcript
  /* Rows rise in only once the surface is up: the loaded history mounts whole. */
  const mounted = React.useRef(false)
  React.useEffect(() => {
    mounted.current = true
  }, [])
  return rows.map((row) => (
    <MessageScrollerItem key={row.id} messageId={row.id} className="-mx-2 -my-1 px-2 py-1">
      <Entrance animate={mounted.current} step={arrivesIn(row.kind)}>
        <RowView
          row={row}
          showTimestamps={options.showTimestamps}
          streaming={streamingRows.has(row.id)}
          onRetry={row.kind === "error" && row.retryText ? () => onRetry(row.retryText!) : undefined}
          onDismiss={row.kind === "error" ? onDismissError : undefined}
        />
      </Entrance>
      {/* No Fork & send: a helper conversation has no branch to send into. */}
      <TurnFooter suggestions={suggestionsAfter.get(rowTailId(row))?.groups} onPick={onPickSuggestion} />
    </MessageScrollerItem>
  ))
}
