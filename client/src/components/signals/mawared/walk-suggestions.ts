import { nodePorts } from "./node-meta"
import { readScripts } from "./scenario"
import { LIVE_KINDS, type DriveAnswer, type DriveKind, type DriveQuestion, type LiveKind, type NodeTypeInfo, type SavedSimulation, type StepVisitScript, type WorkflowDefinition } from "./workflows-api"

/*
 * What a walk can offer as the answer to a question. From the saved scenarios
 * of the signal: for a step, that scenario's `visits` entry for this visit; for
 * an effect or a wait, its n-th `results` entry for that step, where n is how
 * many answers the walk already gave that step's effect. From the question
 * itself: presets where the answer is obvious (an HTTP 200 or 500, a reply, a
 * wait that times out, the outcomes an Ask step offers). Plain data in, plain
 * data out.
 */

export type Suggestion = { id: string; label: string; value?: unknown; error?: string }

export const KIND_LABEL: Record<DriveKind, string> = {
  step: "Step",
  tool: "Tool call",
  http: "HTTP request",
  ai: "AI output",
  classify: "Classification",
  reply: "Agent reply",
  person: "Waiting for a person",
  event: "Waiting for an event",
  operation: "Waiting for a job",
}

/** The key a scenario's overrides use for a step: its id, or `slug/id` inside a subflow. */
export const stepKeyOf = (a: { signal?: string; nodeId: string }) => (a.signal && a.signal !== "simulated" ? `${a.signal}/${a.nodeId}` : a.nodeId)

export function isLiveKind(kind: DriveKind): kind is LiveKind {
  return (LIVE_KINDS as readonly string[]).includes(kind)
}

/** A wait: answered with a payload, or `{ timeout: true }` to deliver nothing. */
export const isWait = (kind: DriveKind) => kind === "event" || kind === "person" || kind === "operation"

/** Whether an answer may carry `error` (the server refuses it for event and person). */
export const canFail = (kind: DriveKind) => kind !== "event" && kind !== "person"

/** Exactly `{ timeout: true }`: the wait's own timeout decides. */
export function isTimeout(v: unknown): boolean {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && (v as Record<string, unknown>).timeout === true
}

const TIMEOUT = { timeout: true }

const isReplaced = (v: StepVisitScript) => "port" in v || "output" in v

/** What one scenario says for the question, or null. */
function fromScenario(q: DriveQuestion, sim: SavedSimulation, answered: DriveAnswer[]): Omit<Suggestion, "id"> | null {
  const key = stepKeyOf(q)
  const script = readScripts(sim.overrides)[key]
  if (!script) return null
  const name = sim.name || "Unnamed"

  if (q.kind === "step") {
    const visit = script.visits?.[q.visit - 1]
    if (!visit) return null
    if (isReplaced(visit)) return { label: `${name}: leaves by ${visit.port ?? "its first port"}`, value: visit }
    if (visit.input) return { label: `${name}: changes what it reads`, value: visit }
    return null
  }

  const n = answered.filter((a) => a.kind === q.kind && stepKeyOf(a) === key).length
  const results = script.results ?? []
  if (!results.length) return script.error && canFail(q.kind) ? { label: `${name}: fails`, error: script.error } : null
  // A wait takes one answer per wait and times out after the last; anything else repeats its last result.
  if (q.kind === "event" || q.kind === "person") return n < results.length ? { label: name, value: results[n] } : { label: `${name}: nobody answers (its answers ran out)`, value: TIMEOUT }
  return { label: results.length > 1 ? `${name} (#${Math.min(n, results.length - 1) + 1})` : name, value: results[Math.min(n, results.length - 1)] }
}

/** Answers the saved scenarios give for a question, the one the walk started like first; one per distinct answer. */
export function savedSuggestions(q: DriveQuestion, scenarios: SavedSimulation[], answered: DriveAnswer[], firstId: string | null): Suggestion[] {
  const ordered = [...scenarios].sort((a, b) => Number(b.id === firstId) - Number(a.id === firstId))
  const seen = new Set<string>()
  const out: Suggestion[] = []
  for (const sim of ordered) {
    const found = fromScenario(q, sim, answered)
    if (!found) continue
    const sig = JSON.stringify([found.value ?? null, found.error ?? null])
    if (seen.has(sig)) continue
    seen.add(sig)
    out.push({ id: `saved:${sim.id}`, ...found })
  }
  return out
}

type ClassifyQ = { id: string; type?: string; options?: Array<{ value: string }>; levels?: Array<{ score: number }> }

/** Answers that are obvious from the question's kind and request. */
export function presets(q: DriveQuestion, definition: WorkflowDefinition, nodeInfo: Map<string, NodeTypeInfo>): Suggestion[] {
  const r = (q.request ?? {}) as Record<string, unknown>
  switch (q.kind) {
    case "http":
      return [
        { id: "preset:200", label: "200 OK", value: { status: 200, body: {} } },
        { id: "preset:500", label: "500 server error", value: { status: 500, body: { error: "Internal Server Error" } } },
      ]
    case "reply":
      return [
        { id: "preset:text", label: "Replies with text", value: "Done." },
        { id: "preset:failed", label: "The turn fails", value: { status: "failed", error: "Simulated failure" } },
      ]
    case "event":
      return [
        { id: "preset:arrives", label: "The event arrives", value: {} },
        { id: "preset:timeout", label: "Nobody sends it: the wait times out", value: TIMEOUT },
      ]
    case "operation":
      return [
        { id: "preset:done", label: "The job finishes", value: {} },
        { id: "preset:timeout", label: "It never finishes: the wait times out", value: TIMEOUT },
      ]
    case "person": {
      const node = q.signal === "simulated" ? definition.nodes.find((n) => n.id === q.nodeId) : undefined
      const outcomes = node ? nodePorts(node, nodeInfo.get(node.type)).map((p) => p.id).filter((id) => id !== "timeout") : ["approve", "reject"]
      return [...outcomes.map((o) => ({ id: `preset:outcome:${o}`, label: `Answers "${o}"`, value: o })), { id: "preset:timeout", label: "Nobody answers: the wait times out", value: TIMEOUT }]
    }
    case "tool":
      return [{ id: "preset:empty", label: "Empty result", value: {} }]
    case "ai":
      return [{ id: "preset:empty", label: "Empty output", value: r.schema ? {} : "" }]
    case "classify": {
      const questions = Array.isArray(r.questions) ? (r.questions as ClassifyQ[]) : []
      if (!questions.length) return []
      const end = <T,>(list: T[] | undefined, first: boolean) => (list?.length ? list[first ? 0 : list.length - 1] : undefined)
      const pick = (first: boolean) =>
        Object.fromEntries(questions.map((c) => [c.id, c.type === "choice" ? (end(c.options, first)?.value ?? null) : c.type === "score" ? (end(c.levels, first)?.score ?? 0) : first ? 0.9 : 0.1]))
      return [
        { id: "preset:first", label: "Yes / first option / first level", value: pick(true) },
        { id: "preset:last", label: "No / last option / last level", value: pick(false) },
      ]
    }
    default:
      return []
  }
}

/** What the answer editor holds, in words, by kind. */
export function effectHint(kind: DriveKind): string {
  switch (kind) {
    case "tool":
      return "The tool's result as the following steps read it: an object, a list or a string."
    case "http":
      return "{ status, body }"
    case "ai":
      return "The step's output: an object for a step with a schema, else a string."
    case "classify":
      return "Per question id: a 0..1 score (yes/no), an option value (choice) or a level number (score)."
    case "reply":
      return '"reply text", { text, object?, durationSeconds? }, { skipped: "why" }, or { status: "failed" | "cancelled", error? }'
    case "event":
      return 'The event payload (event.*). { "timeout": true } alone: nobody sends it and the wait times out.'
    case "person":
      return '"outcome", or { outcome, values }. { "timeout": true } alone: nobody answers.'
    case "operation":
      return 'The job\'s output. { "timeout": true } alone: it never finishes.'
    default:
      return ""
  }
}

const short = (s: string, n = 50) => (s.length > n ? `${s.slice(0, n - 3)}...` : s)

/** One line saying what an answer was, for the walk's history. */
export function answerLine(a: DriveAnswer): string {
  if (a.error) return `fails: ${a.error}`
  const v = a.value
  const o = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>
  if (a.kind === "step") {
    const given = o as StepVisitScript
    if (isReplaced(given)) return `gives back${given.port ? ` by ${given.port}` : ""}`
    if (given.input) return `runs with its ${Object.keys(given.input).join(", ") || "input"} changed`
    return "runs"
  }
  if (isWait(a.kind) && isTimeout(v)) return "times out"
  if (a.kind === "person") return `answers ${typeof v === "string" ? v : String(o.outcome ?? "")}`.trim()
  if (a.kind === "event") return "event arrives"
  if (a.kind === "operation") return "job finishes"
  if (a.kind === "reply") {
    if (typeof v === "string") return `replies: ${short(v)}`
    if (typeof o.skipped === "string") return `skipped: ${short(o.skipped)}`
    if (typeof o.status === "string") return `turn ${o.status}`
    return typeof o.text === "string" ? `replies: ${short(o.text)}` : "replies"
  }
  if (a.kind === "http") return `HTTP ${String(o.status ?? 200)}`
  return short(JSON.stringify(v ?? {}), 60)
}

/** What running an effect for real does, when it does more than cost model time; `allowWrites` for a reply that cannot run dry. */
export function liveWarning(q: DriveQuestion, serverName: (id: string) => string): { message: string; allowWrites: boolean } | null {
  const r = (q.request ?? {}) as Record<string, unknown>
  switch (q.kind) {
    case "tool":
      return { message: `This calls ${serverName(String(r.server ?? ""))}.${String(r.tool ?? "")} for real with these arguments. A tool that writes changes real data, and nothing undoes it.`, allowWrites: true }
    case "http": {
      const method = String(r.method ?? "GET").toUpperCase()
      return method === "GET" ? null : { message: `This sends a real ${method} request to ${String(r.url ?? "the URL in the request")}.`, allowWrites: true }
    }
    case "reply":
      return r.thread === "session"
        ? { message: "This step replies in the session's own thread, which cannot run dry: the agent's turn runs for real there, and whatever it does is real.", allowWrites: true }
        : null
    default:
      return null
  }
}

/** One line under "Run for real" saying what it does. */
export function liveHint(q: DriveQuestion): string {
  const r = (q.request ?? {}) as Record<string, unknown>
  if (q.kind === "reply") return r.thread === "session" ? "Runs a real agent turn in the session's thread (not dry) and fills in its reply." : "Runs a real agent turn as a dry run, in a thread of its own, and fills in its reply."
  if (q.kind === "ai" || q.kind === "classify") return "Asks the model for real (one model call) and fills in what came back."
  return "Makes this request for real and fills in what came back."
}
