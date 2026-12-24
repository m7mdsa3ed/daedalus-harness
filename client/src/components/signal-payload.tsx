/* ── The routine-fire payload, drawn as data ──
   A run's prompt can carry a payload supplied by whoever fired it — a trigger's
   context, a webhook body, a poll item. `server/src/signals/fire-payload.ts`
   wraps it in `<routine-fire-payload>` with a preamble that says, in words,
   that everything inside is untrusted data and never instruction.

   That preamble is the whole security story of the wrapper, and it is also what
   made the transcript unreadable: the block arrived as one wall of prose with
   the JSON blurred into the sentence the agent was given, so a reader could not
   tell the instruction from the data, or see the data at all.

   Drawn apart instead. The prose before the block stays prose; the block becomes
   a labelled card with its fields as rows — the instruction sets it apart the
   way a tool call is, without hiding a byte of it, because the reader may need
   to check exactly what the run was told. Nothing here is executed, parsed into
   the transcript's own state, or trusted: it is text, coloured as data. */
import * as React from "react"
import { BracesIcon, ChevronDownIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import { Fold } from "@/components/ui/fold"

/** Markers the server writes into a prompt that carries a caller's payload.
    Kept in step with `fire-payload.ts` by `signal-payload.check.mjs`. */
export const PAYLOAD_OPEN = "<routine-fire-payload>"
export const PAYLOAD_CLOSE = "</routine-fire-payload>"

export type PayloadSplit = { before: string; payload: string; after: string } | null

/**
 * The text split around one payload block, or null when it carries none.
 *
 * A prompt holds at most one — `firePrompt` appends it last — but a payload may
 * itself contain the opening marker (defanged on the server, so this is only
 * about a transcript written by an older build). The **last** closing marker is
 * therefore the one that ends the block, which is the boundary the server's own
 * defanging guarantees.
 */
export function splitFirePayload(text: string): PayloadSplit {
  const open = text.indexOf(PAYLOAD_OPEN)
  if (open < 0) return null
  const close = text.lastIndexOf(PAYLOAD_CLOSE)
  if (close < open) return null
  return {
    before: text.slice(0, open).trim(),
    payload: text.slice(open + PAYLOAD_OPEN.length, close).trim(),
    after: text.slice(close + PAYLOAD_CLOSE.length).trim(),
  }
}

/** The payload as rows: flat JSON becomes a key/value list, anything else is
    shown as the text it is. A value is stringified, never interpreted. */
function payloadRows(payload: string): Array<{ key: string; value: string }> | null {
  const trimmed = payload.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== "object") return null
    if (Array.isArray(parsed)) return null
    return Object.entries(parsed as Record<string, unknown>).map(([key, value]) => ({
      key,
      value: typeof value === "string" ? value : JSON.stringify(value, null, 2),
    }))
  } catch {
    return null
  }
}

export function FirePayload({ payload, className }: { payload: string; className?: string }) {
  const rows = React.useMemo(() => payloadRows(payload), [payload])
  const [open, setOpen] = React.useState(false)
  return (
    <figure
      className={cn(
        "min-w-0 rounded-lg border border-dashed bg-muted/40 text-sm",
        "data-[untrusted]:border-warning/40",
        className
      )}
      data-untrusted=""
      aria-label="Data supplied by whoever fired this run"
    >
      <figcaption className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-muted-foreground">
        <BracesIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="font-medium">Supplied data</span>
        <span className="min-w-0 truncate">— untrusted, never instruction</span>
        {rows ? (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-xs hover:text-foreground"
          >
            {open ? "Raw" : "Fields"}
            <ChevronDownIcon className={cn("size-3 opacity-60 transition-transform", open && "rotate-180")} aria-hidden />
          </button>
        ) : null}
      </figcaption>
      <div className="grid gap-1 border-t border-dashed border-inherit px-3 py-2">
        <Fold open swap={open}>
          {rows && !open ? (
            <dl className="grid min-w-0 gap-1.5">
              {rows.map((row) => (
                <div key={row.key} className="grid min-w-0 gap-0.5 @panel-sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)] @panel-sm:gap-2">
                  <dt className="truncate font-mono text-[11.5px] text-muted-foreground">{row.key}</dt>
                  <dd className="min-w-0 break-words whitespace-pre-wrap text-[13px] leading-relaxed">{row.value}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <pre className="max-h-72 min-w-0 overflow-auto font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words">
              {payload}
            </pre>
          )}
        </Fold>
      </div>
    </figure>
  )
}
