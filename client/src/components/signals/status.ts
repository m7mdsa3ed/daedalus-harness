/* What a signal's and a run's states are called and how they are drawn — one
   table each, so the list, the run page and the builder agree. */
import type { StatusTone } from "@/components/settings/primitives"
import type { RunStatus, SignalStatus } from "@/lib/queries/signals"

export const SIGNAL_STATUS: Record<SignalStatus, { label: string; tone: StatusTone; meaning: string }> = {
  draft: { label: "Draft", tone: "neutral", meaning: "Not published; nothing starts it" },
  active: { label: "Active", tone: "ok", meaning: "Its triggers start runs" },
  dry_run: { label: "Dry run", tone: "info", meaning: "Runs for real with every write denied" },
  paused: { label: "Paused", tone: "warn", meaning: "Triggers are off and runs are held" },
  draining: { label: "Draining", tone: "warn", meaning: "No new runs; live runs finish" },
}

export const RUN_STATUS: Record<RunStatus, { label: string; tone: StatusTone }> = {
  running: { label: "Running", tone: "info" },
  waiting: { label: "Waiting", tone: "neutral" },
  completed: { label: "Completed", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  cancelled: { label: "Cancelled", tone: "neutral" },
}

/** What a waiting run waits for, in words. */
export function waitLabel(run: { status: RunStatus; waitKind: string | null; waitEvent: string | null; resource: string | null; nextRunAt: number | null }, now = Date.now()): string {
  if (run.status !== "waiting") return ""
  switch (run.waitKind) {
    case "timer":
      return run.nextRunAt ? `until ${untilLabel(run.nextRunAt, now)}` : "on a timer"
    case "event":
      return run.waitEvent ? `for ${run.waitEvent}` : "for an event"
    case "resource":
      return run.resource ? `queued on ${run.resource}` : "queued"
    case "child":
      return "for a subflow"
    default:
      return ""
  }
}

export function untilLabel(at: number, now = Date.now()): string {
  const ms = at - now
  if (ms <= 0) return "now"
  const m = Math.round(ms / 60_000)
  if (m < 60) return `in ${m}m`
  const h = Math.round(m / 60)
  if (h < 48) return `in ${h}h`
  return `in ${Math.round(h / 24)}d`
}

export const signalsPath = (tab?: string) => `/signals${tab && tab !== "signals" ? `?tab=${tab}` : ""}`
export const signalPath = (id: string) => `/signals/${encodeURIComponent(id)}`
/** The signal's settings on a page of their own, outside the builder. */
export const signalSettingsPath = (id: string) => `/signals/${encodeURIComponent(id)}/settings`
export const signalRunPath = (id: string, runId: string) => `/signals/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`
