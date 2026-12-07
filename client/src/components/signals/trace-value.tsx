import * as React from "react"

import { Prose } from "@/components/prose"

/* A step's output as a reader sees it: a string that is itself JSON (an agent
   step's `preview`) is unwrapped, objects become key/value rows, and text is
   markdown through `Prose`, so a reply's own fences and lists draw. A string
   that will not parse stays text. */
/* Always key over value: a column of keys beside the value, nested twice, left
   a phone's text a third of the popover. A nested level is indented under a
   hairline instead, so depth reads without costing width. */
export const TRACE_ROWS = "grid grid-cols-1 gap-y-0.5 [&>dt]:break-all [&>dt]:text-[10px] [&>dt]:uppercase [&>dt]:tracking-wide [&>dd]:mb-2 [&>dd:last-child]:mb-0 [&_dd_&]:border-l [&_dd_&]:pl-2"

export function parseJsonString(s: string): unknown {
  const t = s.trim()
  if (!/^[[{]/.test(t)) return undefined
  try {
    const v: unknown = JSON.parse(t)
    return typeof v === "object" && v !== null ? v : undefined
  } catch {
    /* A preview cut at its length cap (`runtime/base.ts`) is half a JSON
       document; recover a leading string field's text so it still reads. */
    const m = t.match(/^\{\s*"(\w+)"\s*:\s*"((?:[^"\\]|\\.)*)/)
    if (!m) return undefined
    try {
      return { [m[1]]: JSON.parse(`"${m[2].replace(/\\$/, "")}"`) + " ..." }
    } catch {
      return undefined
    }
  }
}

/* One line for a folded row: `key: value` pairs, JSON strings unwrapped the
   way `TraceValue` unwraps them, markdown marks dropped, nested objects
   summarised by their own first fields. Never raw JSON. */
export function traceLine(value: unknown, depth = 0, unwraps = 0): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") {
    // An unwrap is the same value said again, not a level deeper.
    const parsed = unwraps < 4 ? parseJsonString(value) : undefined
    if (parsed !== undefined) return traceLine(parsed, depth, unwraps + 1)
    return value.replace(/`{3}\w*|[*_#>`]/g, "").replace(/\s+/g, " ").trim()
  }
  if (Array.isArray(value)) {
    if (depth > 1) return `${value.length} items`
    return value.map((v) => traceLine(v, depth + 1)).filter(Boolean).join(", ")
  }
  if (typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== null && v !== undefined && v !== "")
    if (depth > 2) return `{${entries.length}}`
    return entries.map(([k, v]) => `${k}: ${traceLine(v, depth + 1)}`).join(" · ")
  }
  return String(value)
}

export function TraceValue({ value, depth = 0 }: { value: unknown; depth?: number }): React.ReactNode {
  if (typeof value === "string") {
    const parsed = depth < 4 ? parseJsonString(value) : undefined
    if (parsed !== undefined) return <TraceValue value={parsed} depth={depth + 1} />
    // `prose-sm` sets its own size; the popover's is smaller, so it is forced.
    return <Prose text={value} className="text-xs! leading-relaxed [overflow-wrap:anywhere] [&_pre]:text-[11px]!" />
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="wf-mono text-muted-foreground">[]</span>
    return (
      <ol className="space-y-1">
        {value.map((v, i) => (
          <li key={i} className="min-w-0"><TraceValue value={v} depth={depth + 1} /></li>
        ))}
      </ol>
    )
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value)
    if (entries.length === 0) return <span className="wf-mono text-muted-foreground">{"{}"}</span>
    return (
      <dl className={TRACE_ROWS}>
        {entries.map(([k, v]) => (
          <React.Fragment key={k}>
            <dt className="wf-mono text-muted-foreground">{k}</dt>
            <dd className="min-w-0"><TraceValue value={v} depth={depth + 1} /></dd>
          </React.Fragment>
        ))}
      </dl>
    )
  }
  return <span className="wf-mono">{String(value)}</span>
}
