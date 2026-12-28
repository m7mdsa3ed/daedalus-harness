/* A scenario as the Simulate panel edits it: how the run starts (setup) and what
   each step is handed and gives back (a StepScript per step). Mirrors the
   server's signals/scenarios.ts and simulate.ts NodeScript; everything here is
   pure, so the panel is forms over it and `scenario.check.mjs` can run it. */
import type { NodeTypeInfo, PortDef, WorkflowDefinition, WorkflowNode } from "./workflows-api"

/** One visit of a step: what it reads, and a port and output it leaves with instead of running. */
export type StepVisit = {
  input?: { state?: Record<string, unknown>; last?: unknown; event?: unknown }
  port?: string
  output?: unknown
  afterMinutes?: number
}

/** A step's script. `results`: what its outside call (or its wait) is answered. `visits`: per visit, first to last. */
export type StepScript = {
  results?: unknown[]
  error?: string
  afterMinutes?: number
  visits?: Array<StepVisit | null>
}

export type StepScripts = Record<string, StepScript>

export type ScenarioEvent = { name: string; key?: string | null; subject?: { type: string; id: string } | null; payload?: unknown }

/** How a scenario's run starts and what reaches it on the way. */
export type ScenarioSetup = {
  startAt?: string
  subject?: { type: string; id: string }
  state?: Record<string, unknown>
  entry?: string
  startEvent?: ScenarioEvent
  maxDays?: number
  events?: Array<{ at: string; event: ScenarioEvent }>
  /** What must come out of the run (server scenarios.ts `scenarioExpectSchema`). The panel does not edit it yet, but it must survive an edit of the rest. */
  expect?: Record<string, unknown>
}

/** What a step's `results` are, in words, by the simulate kind its type declares. */
export type AnswerKind = {
  /** "Tool result", "Event payload": the label over the list. */
  label: string
  /** What one entry is. */
  hint: string
  /** A step that waits on the world: one entry per wait, and the list does not repeat. */
  waits: boolean
  /** A value the editor can start from. */
  example: unknown
}

const ANSWERS: Record<string, AnswerKind> = {
  tool: { label: "Tool result", hint: "What the tool returns. One per call; the last repeats.", waits: false, example: { ok: true } },
  job: { label: "Job result", hint: "What the job reports when it finishes. One per call; the last repeats.", waits: false, example: { status: "done" } },
  http: { label: "HTTP response", hint: "{ status, body }. One per call; the last repeats.", waits: false, example: { status: 200, body: {} } },
  reply: { label: "Agent reply", hint: "The reply text, or { text, object } for a step with an output schema. The last repeats.", waits: false, example: "Done." },
  ai: { label: "AI output", hint: "The step's output. The last repeats.", waits: false, example: {} },
  classify: { label: "Classification", hint: "An answer per question id: a score, a choice or a level. The last repeats.", waits: false, example: {} },
  event: { label: "Event payload", hint: "What the wait resumes with. One per wait, in order; after the last, nobody answers and the wait times out.", waits: true, example: {} },
  person: { label: "Answer", hint: "The outcome a person picks (\"approve\"), or { outcome, values }. One per ask; after the last, nobody answers.", waits: true, example: "approve" },
}

/** How a step's results are read, or null for a step with no outside answer (it can still be replaced on a visit). */
export function answerKind(node: WorkflowNode, info: NodeTypeInfo | undefined): AnswerKind | null {
  const sim = info?.simulate
  if (!sim) return null
  const kind = sim.as?.find((a) => Object.entries(a.when).every(([k, v]) => node.config?.[k] === v))?.kind ?? sim.kind
  // A tool that waits for a job answers with the job's output.
  if (kind === "tool" && node.config?.async && typeof node.config.async === "object") return ANSWERS.job
  return ANSWERS[kind] ?? null
}

const isEmptyObject = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0

function tidyVisit(v: StepVisit | null): StepVisit | null {
  if (!v) return null
  const out: StepVisit = {}
  const input: NonNullable<StepVisit["input"]> = {}
  if (v.input?.state && !isEmptyObject(v.input.state)) input.state = v.input.state
  if (v.input && "last" in v.input) input.last = v.input.last
  if (v.input && "event" in v.input) input.event = v.input.event
  if (Object.keys(input).length > 0) out.input = input
  const replaced = "port" in v || "output" in v
  if (replaced) {
    if (v.port) out.port = v.port
    out.output = v.output ?? null
    if (v.afterMinutes && v.afterMinutes > 0) out.afterMinutes = v.afterMinutes
  }
  return Object.keys(out).length > 0 ? out : null
}

/** A script with nothing in it said: empty lists, blank errors and bare visits dropped. Null when nothing is left. */
export function tidyScript(s: StepScript | null | undefined): StepScript | null {
  if (!s) return null
  const out: StepScript = {}
  if (Array.isArray(s.results) && s.results.length > 0) out.results = s.results
  if (typeof s.error === "string" && s.error.trim()) out.error = s.error.trim()
  if (Array.isArray(s.visits)) {
    const visits = s.visits.map(tidyVisit)
    // A visit past the list runs as usual, so trailing blanks say nothing; the ones in between hold the later ones' place.
    while (visits.length > 0 && visits[visits.length - 1] === null) visits.pop()
    if (visits.length > 0) out.visits = visits
  }
  if (typeof s.afterMinutes === "number" && s.afterMinutes >= 0 && (out.results || out.error)) out.afterMinutes = s.afterMinutes
  return Object.keys(out).length > 0 ? out : null
}

/** Every script tidied, the empty ones gone: what is saved and what is run. */
export function tidyScripts(scripts: StepScripts): StepScripts {
  const out: StepScripts = {}
  for (const [id, script] of Object.entries(scripts)) {
    const tidy = tidyScript(script)
    if (tidy) out[id] = tidy
  }
  return out
}

/** A step's script in a few words, for its collapsed row: "2 results", "reads on visit 1", "replaced". Empty when unset. */
export function scriptSummary(script: StepScript | null | undefined, answers: AnswerKind | null): string[] {
  const s = tidyScript(script)
  if (!s) return []
  const out: string[] = []
  if (s.error) out.push("fails")
  else if (s.results) out.push(`${s.results.length} ${answers?.waits ? (s.results.length === 1 ? "answer" : "answers") : s.results.length === 1 ? "result" : "results"}`)
  const visits = s.visits ?? []
  const reads = visits.flatMap((v, i) => (v?.input ? [i + 1] : []))
  const replaced = visits.flatMap((v, i) => (v && ("port" in v || "output" in v) ? [i + 1] : []))
  if (reads.length) out.push(`input on visit ${reads.join(", ")}`)
  if (replaced.length) out.push(`replaced on visit ${replaced.join(", ")}`)
  return out
}

/** Stored overrides read as scripts; anything that is not an object per step is left out. */
export function readScripts(overrides: unknown): StepScripts {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return {}
  const out: StepScripts = {}
  for (const [id, value] of Object.entries(overrides)) {
    if (value && typeof value === "object" && !Array.isArray(value)) out[id] = value as StepScript
  }
  return out
}

/** A stored setup read leniently: an older server sends none. */
export function readSetup(setup: unknown): ScenarioSetup {
  return setup && typeof setup === "object" && !Array.isArray(setup) ? (setup as ScenarioSetup) : {}
}

/** A setup with its empty parts gone; null when it says nothing (the run starts now, with the input). */
export function tidySetup(setup: ScenarioSetup): ScenarioSetup | null {
  const out: ScenarioSetup = {}
  if (setup.startAt) out.startAt = setup.startAt
  if (setup.subject?.type && setup.subject.id) out.subject = { type: setup.subject.type, id: String(setup.subject.id) }
  if (setup.state && !isEmptyObject(setup.state)) out.state = setup.state
  if (setup.entry) out.entry = setup.entry
  if (setup.startEvent?.name) out.startEvent = setup.startEvent
  if (setup.maxDays && setup.maxDays > 0) out.maxDays = setup.maxDays
  if (setup.events?.length) out.events = setup.events
  if (setup.expect && !isEmptyObject(setup.expect)) out.expect = setup.expect
  return Object.keys(out).length > 0 ? out : null
}

/** The body of one simulate call for the draft on screen: the scenario's start, input and step scripts. */
export function simulateBody(args: { definition: WorkflowDefinition; settings: Record<string, unknown>; input: unknown; setup: ScenarioSetup; scripts: StepScripts }): Record<string, unknown> {
  const setup = tidySetup(args.setup) ?? {}
  const nodes = tidyScripts(args.scripts)
  return {
    definition: args.definition,
    settings: args.settings,
    input: args.input,
    subject: setup.subject ?? { type: "test", id: "1" },
    ...(setup.startAt ? { startAt: setup.startAt } : {}),
    ...(setup.state ? { state: setup.state } : {}),
    ...(setup.entry ? { entry: setup.entry } : {}),
    ...(setup.startEvent ? { startEvent: setup.startEvent } : {}),
    ...(setup.maxDays ? { maxDays: setup.maxDays } : {}),
    script: { nodes, ...(setup.events?.length ? { events: setup.events } : {}) },
  }
}

/** Script keys that are not a step of this draft: a subflow's steps (`slug/step`), or a step since removed. */
export function foreignKeys(scripts: StepScripts, definition: WorkflowDefinition): string[] {
  const own = new Set(definition.nodes.map((n) => n.id))
  return Object.keys(scripts).filter((key) => !own.has(key))
}

/** The ports a replaced step may leave on, for its picker. */
export function replacePorts(ports: PortDef[]): PortDef[] {
  return ports.length > 0 ? ports : [{ id: "out" }]
}

/** A draft's event triggers by name: what "start with an event" can raise. */
export function eventTriggerNames(definition: WorkflowDefinition): string[] {
  return [...new Set(definition.triggers.flatMap((t) => (t.type === "event" && typeof t.event === "string" && t.event ? [t.event] : [])))]
}
