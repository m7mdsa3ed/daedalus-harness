import * as React from "react"
import type { SimulationResult, SimulationStep, WorkflowDefinition } from "./workflows-api"

/*
 * Step-by-step review of a simulation. The run itself is computed in one go on
 * the server (deterministic, fake clock); this walks its steps so a person can
 * confirm each one where it happens on the canvas.
 */

export type Verdict = "ok" | "wrong"
export type StepVerdict = { verdict: Verdict; note?: string }

export type SimulationReview = {
  result: SimulationResult | null
  steps: SimulationStep[]
  cursor: number
  current: SimulationStep | null
  /** True while there are steps left to confirm. */
  reviewing: boolean
  stepwise: boolean
  verdicts: Record<number, StepVerdict>
  /** Steps in a breakpoint the reviewer asked to stop at; "Skip to" stops there. */
  breakpoints: Set<string>
  setStepwise: (v: boolean) => void
  load: (r: SimulationResult) => void
  clear: () => void
  decide: (verdict: Verdict, note?: string) => void
  back: () => void
  jump: (index: number) => void
  /** Confirm every step until the next one that needs attention (a breakpoint, a wait, an error, a call or a write). */
  skipToInteresting: () => void
  confirmRest: () => void
  toggleBreakpoint: (nodeId: string) => void
}

/** Steps worth stopping at when skipping: anything with an effect or a decision. */
export function isInteresting(s: SimulationStep, breakpoints: Set<string>): boolean {
  return (
    breakpoints.has(s.nodeId) ||
    s.kind !== "done" ||
    s.calls.length > 0 ||
    s.toolCalls.length > 0 ||
    (s.messages?.length ?? 0) > 0 ||
    s.nodeType === "agent.reply" ||
    s.nodeType === "if" ||
    s.nodeType === "switch" ||
    s.nodeType === "decision" ||
    s.nodeType === "ai.classify"
  )
}

export function useSimulationReview(): SimulationReview {
  const [result, setResult] = React.useState<SimulationResult | null>(null)
  const [cursor, setCursor] = React.useState(0)
  const [stepwise, setStepwise] = React.useState(true)
  const [verdicts, setVerdicts] = React.useState<Record<number, StepVerdict>>({})
  const [breakpoints, setBreakpoints] = React.useState<Set<string>>(() => new Set())

  const steps = React.useMemo(() => result?.steps ?? [], [result])
  const reviewing = stepwise && result !== null && cursor < steps.length
  const current = reviewing ? steps[cursor] : null

  const confirmRange = React.useCallback((from: number, to: number) => {
    setVerdicts((v) => {
      const next = { ...v }
      for (let i = from; i < to; i++) next[i] ??= { verdict: "ok" }
      return next
    })
  }, [])

  return {
    result,
    steps,
    cursor,
    current,
    reviewing,
    stepwise,
    verdicts,
    breakpoints,
    setStepwise,
    load: React.useCallback((r: SimulationResult) => {
      setResult(r)
      setCursor(0)
      setVerdicts({})
    }, []),
    clear: React.useCallback(() => {
      setResult(null)
      setCursor(0)
      setVerdicts({})
    }, []),
    decide: React.useCallback(
      (verdict: Verdict, note?: string) => {
        setVerdicts((v) => ({ ...v, [cursor]: { verdict, note } }))
        setCursor((c) => c + 1)
      },
      [cursor],
    ),
    back: React.useCallback(() => setCursor((c) => Math.max(0, c - 1)), []),
    jump: React.useCallback((i: number) => setCursor(i), []),
    skipToInteresting: React.useCallback(() => {
      // Confirm the current step, then stop at the next one that matters.
      let i = cursor + 1
      while (i < steps.length && !isInteresting(steps[i], breakpoints)) i++
      confirmRange(cursor, i)
      setCursor(i)
    }, [breakpoints, confirmRange, cursor, steps]),
    confirmRest: React.useCallback(() => {
      confirmRange(cursor, steps.length)
      setCursor(steps.length)
    }, [confirmRange, cursor, steps.length]),
    toggleBreakpoint: React.useCallback((nodeId: string) => {
      setBreakpoints((b) => {
        const next = new Set(b)
        if (next.has(nodeId)) next.delete(nodeId)
        else next.add(nodeId)
        return next
      })
    }, []),
  }
}

// ─── Explaining a step ───────────────────────────────────────────────────────

export type StateChange = { key: string; before: unknown; after: unknown; kind: "added" | "changed" | "removed" }

/** Top-level state keys this step changed, compared with the previous step of the same instance. */
export function stateChanges(steps: SimulationStep[], index: number): StateChange[] {
  const step = steps[index]
  let prev: Record<string, unknown> = {}
  for (let i = index - 1; i >= 0; i--) {
    if (steps[i].instanceId === step.instanceId) {
      prev = steps[i].state
      break
    }
  }
  const out: StateChange[] = []
  const keys = new Set([...Object.keys(prev), ...Object.keys(step.state)])
  for (const key of keys) {
    const before = prev[key]
    const after = step.state[key]
    if (JSON.stringify(before) === JSON.stringify(after)) continue
    out.push({ key, before, after, kind: before === undefined ? "added" : after === undefined ? "removed" : "changed" })
  }
  return out
}

/** Simulated time that passed between the previous step and this one, in words. */
export function timeJump(steps: SimulationStep[], index: number): string | null {
  if (index === 0) return null
  const ms = Date.parse(steps[index].at) - Date.parse(steps[index - 1].at)
  if (ms < 60_000) return null
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m} min later`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h} h ${m % 60 ? `${m % 60} min ` : ""}later`
  return `${Math.round(h / 24)} days later`
}

/** Why a branching step went the way it did, from its config. */
export function branchReason(step: SimulationStep, def: WorkflowDefinition | null): string | null {
  const node = def?.nodes.find((n) => n.id === step.nodeId)
  if (!node || step.kind !== "done") return null
  const c = node.config ?? {}
  const strip = (v: unknown) => (typeof v === "string" ? v.replace(/^=/, "") : JSON.stringify(v))
  if (node.type === "if" && c.condition) return `${strip(c.condition)} was ${step.port}`
  if (node.type === "switch") {
    const cases = Array.isArray(c.cases) ? (c.cases as Array<{ port: string; when?: string; equals?: unknown }>) : []
    const hit = cases.find((x) => x.port === step.port)
    if (step.port === "default") return c.value ? `${strip(c.value)} matched no case` : "no case matched"
    if (hit?.when) return `${strip(hit.when)} was true`
    if (hit && c.value) return `${strip(c.value)} = ${strip(hit.equals)}`
  }
  if (node.type === "decision") {
    const out = (step.output ?? {}) as { rule?: unknown; row?: unknown; inputs?: unknown }
    const inputs = out.inputs && typeof out.inputs === "object" ? Object.entries(out.inputs).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ") : ""
    return typeof out.row === "number" ? `row ${out.row} (${String(out.rule)}) matched${inputs ? `: ${inputs}` : ""}` : `no row matched${inputs ? `: ${inputs}` : ""}`
  }
  return null
}

export function stepOutcome(s: SimulationStep): string {
  if (s.kind === "done") return (s.port ?? "out").replace(/_/g, " ")
  if (s.kind === "wait") return `waits for ${s.port ?? ""}`
  if (s.kind === "end") return `ends: ${s.port ?? "completed"}`
  if (s.kind === "retry") return "will retry"
  return "failed"
}

export function waitLine(wait: unknown): string | null {
  const w = (wait ?? {}) as { until?: number | string; event?: string; resource?: string; timeoutAt?: string | null }
  const fmt = (t: number | string) => new Date(t).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
  if (w.until) return `until ${fmt(w.until)}`
  if (w.event) return `for ${w.event}${w.timeoutAt ? `, at most until ${fmt(w.timeoutAt)}` : ""}`
  if (w.resource) return `for ${w.resource}`
  return null
}

export function fmtStepTime(iso: string): string {
  return new Date(iso).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}
