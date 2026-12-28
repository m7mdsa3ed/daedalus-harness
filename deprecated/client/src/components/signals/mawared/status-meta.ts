import type { NodeTypeInfo, WorkflowDefinition, WorkflowStatus } from "./workflows-api"

/** What each workflow status means, shown wherever a status is shown or changed. */
export const WORKFLOW_STATUS: Record<WorkflowStatus, { label: string; help: string }> = {
  draft: { label: "Draft", help: "Never runs. Publish a version, then activate it or dry run it." },
  active: { label: "Active", help: "Runs for real, with every outside effect" },
  dry_run: { label: "Dry run", help: "Real timing, skips calls and writes" },
  draining: { label: "Draining", help: "Running instances finish; nothing new starts" },
  paused: { label: "Paused", help: "Nothing moves: timers, jobs and messages wait for a resume" },
}

export type EffectSummary = { calls: number; answers: number; writes: number; reads: number; ai: number; messages: number }

/** What a workflow does to the outside world, for the status hints: each step's simulate kind (or an `as` kind whose config matches). */
export function effectSummary(def: WorkflowDefinition, types: Map<string, NodeTypeInfo>): EffectSummary {
  const s = { calls: 0, answers: 0, writes: 0, reads: 0, ai: 0, messages: 0 }
  for (const node of def.nodes) {
    const sim = types.get(node.type)?.simulate
    if (!sim) continue
    const kind = sim.as?.find((a) => Object.entries(a.when).every(([k, v]) => node.config?.[k] === v))?.kind ?? sim.kind
    // A wait for an event or for a person is scripted in a simulation but touches nothing outside.
    if (kind === "event" || kind === "person") continue
    if (kind === "call") s.calls++
    else if (kind === "answer") s.answers++
    else if (kind === "ai" || kind === "classify" || kind === "reply") s.ai++
    else if (kind === "send") s.messages++
    else if (node.config?.sideEffect === true) s.writes++
    else s.reads++
  }
  return s
}

function list(parts: string[], last = "and"): string {
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} ${last} ${parts[parts.length - 1]}`
}

/**
 * The status hint for a workflow whose steps are known: what going live or
 * dry running actually does with them. Dry runs skip outbound calls, messages
 * to customers and steps marked as writes; reads, AI steps and inbound answers still run.
 */
export function statusHelp(status: WorkflowStatus, s: EffectSummary): string {
  if (status === "active") {
    const parts = [s.calls && "places calls", s.answers && "answers calls", s.messages && "messages customers", s.writes && "writes data", s.reads && "reads data", s.ai && "runs AI steps"].filter((p): p is string => !!p)
    return parts.length ? `Runs for real: ${list(parts)}` : "Runs for real: logic and timers only"
  }
  if (status === "dry_run") {
    const skipped = [s.calls && "calls", s.messages && "messages", s.writes && "writes"].filter((p): p is string => !!p)
    const kept = [s.answers && "inbound answers", s.reads && "reads", s.ai && "AI steps"].filter((p): p is string => !!p)
    if (!skipped.length) return kept.length ? `Same as active: nothing to skip, ${list(kept)} run` : "Same as active: nothing to skip"
    return `Real timing, no ${list(skipped, "or")}${kept.length ? `; ${list(kept)} still run` : ""}`
  }
  return WORKFLOW_STATUS[status].help
}
