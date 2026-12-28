/* The mawared builder's API module (`lib/workflows-api.ts`), re-pointed at
   the harness's Signals routes. The types are mawared's with ids as text; the
   calls map `/workflows/*` onto `/api/signals/*` and go through the harness's
   own `api()` (its server URL and bearer token), and every write invalidates
   the `signalsKey` family so the rest of the Signals page follows. */
import { api } from "@/lib/settings"
import { getActiveServer } from "./server"
import type { JsonSchema } from "./meta"

/** Types mirror ai-agent-server/src/workflows/types.ts and routes/workflows.ts. */

export type WorkflowStatus = "draft" | "active" | "paused" | "dry_run" | "draining"

export type WorkflowNode = {
  id: string
  type: string
  name?: string
  config: Record<string, unknown>
  position?: { x: number; y: number }
  /** After its retries: fail the run (default), take the error port, or go on by the first non-error port (ignore). */
  onError?: "fail" | "continue" | "ignore"
  /** Handed to the signal's step.error handler as event.info when the error is continued or ignored. */
  errorInfo?: unknown
  /** State writes applied when the step completes (the Set step's operations). */
  assign?: StateOp[]
  retry?: { max: number; delaySeconds: number }
  /** Editor-only: id of the definition's section the step is grouped under. */
  section?: string
  notes?: string
}

/** A named part of a signal: how the canvas frames, colours and focuses steps. Editor-only; the runtime ignores it. */
export type WorkflowSection = { id: string; title: string; description?: string; color?: string }

/** One state write: the Set step's operations, and a step's own `assign`. */
export type StateOp = { path: string; op?: "set" | "inc" | "append" | "unset" | "merge" | "setIfEmpty"; value?: unknown }

export type WorkflowEdge = {
  id: string
  source: string
  sourcePort?: string
  target: string
  /** Editor-only: the tidy layout's routed path (absolute points). Dropped when either end moves. */
  route?: Array<{ x: number; y: number }>
  /** What this link means, drawn on it (like a branch name). Editor-only; the runtime ignores it. */
  label?: string
}

export type WorkflowTrigger = Record<string, unknown> & {
  id: string
  type: "manual" | "event" | "schedule" | "poll" | "webhook"
  /** What this trigger is for, shown on its card. Editor text; the runtime ignores it. */
  notes?: string
  /** The step it starts at (default: the one with no incoming link). */
  entry?: string
  /** Editor-only: where the builder draws its card. Ignored by the engine. */
  position?: { x: number; y: number }
  /** Editor-only: the tidy layout's path of its link to the entry step. Dropped when either end moves. */
  route?: Array<{ x: number; y: number }>
}

export type WorkflowInterrupt = {
  id: string
  event: string
  when?: string
  action: "cancel" | "goto"
  goto?: string
  /** Editor-only: where the builder draws its card. Ignored by the engine. */
  position?: { x: number; y: number }
}

/**
 * An event handler: quick steps (schedule.add, set, notify, ...) that run beside
 * the main flow when the event reaches the run, without moving it. Agent events
 * arrive as `agent.<name>`.
 */
export type WorkflowEventHandler = {
  id: string
  event: string
  when?: string
  steps: WorkflowNode[]
  /** Editor-only: where the builder draws its card. Ignored by the engine. */
  position?: { x: number; y: number }
}

export type LayoutDirection = "right" | "down"

export type WorkflowDefinition = {
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  triggers: WorkflowTrigger[]
  interrupts?: WorkflowInterrupt[]
  on?: WorkflowEventHandler[]
  /** JSON Schema the workflow's settings must match at publish (also drives the settings form). */
  settingsSchema?: Record<string, unknown> | null
  /** Quick steps (handler-safe types) that run when a run fails. */
  onFailure?: WorkflowNode[]
  /** Fail parked runs older than this many days. */
  maxAgeDays?: number
  /** Editor-only: the sections steps belong to (WorkflowNode.section), in the order the tidy layout bands them. */
  sections?: WorkflowSection[]
  /** Editor-only: which way the graph flows. Ignored by the engine. */
  layout?: { direction: LayoutDirection }
}

/** A person's task (approval or form) a workflow waits on; see ai-agent-server TaskRecord. */
export type TaskRow = {
  id: string
  instanceId: string
  workflowId: string
  nodeId: string
  kind: "approval" | "form"
  title: string
  body: string
  fields: Array<{ key: string; label?: string; kind?: string; required?: boolean; options?: string[] }>
  outcomes: string[]
  assignee: string | null
  data: unknown
  status: "open" | "done" | "cancelled" | "expired"
  outcome: string | null
  values: unknown
  completedBy: string | null
  createdAt: number
  dueAt: number | null
  completedAt: number | null
}

export type WorkflowSummary = {
  id: string
  slug: string
  name: string
  description: string
  status: WorkflowStatus
  /** Built-in (seeded) workflow: cannot be deleted, only paused or edited. */
  protected: boolean
  activeVersion: number | null
  updatedAt: string | number
  /** The group this workflow belongs to, or null. */
  groupId: string | null
  instances: Record<string, number>
}

/** A set of workflows that work together; its own description and Markdown write-up (group About page). */
export type WorkflowGroupSummary = {
  id: string
  slug: string
  name: string
  description: string
  /** Shipped groups: workflow slugs in reading order. */
  order: string[]
}

export type WorkflowGroupDetail = {
  group: { id: string; slug: string; name: string; description: string; details: string; updatedAt: string }
  workflows: Array<{ id: string; slug: string; name: string; description: string; status: WorkflowStatus }>
  /** The shipped write-up for a shipped group (offered as "Restore"), else null. */
  shippedDetails: string | null
}

export type WorkflowDetail = {
  workflow: {
    id: string
    slug: string
    name: string
    description: string
    /** Markdown write-up shown on the About page. */
    details: string
    status: WorkflowStatus
    /** Built-in (seeded) workflow: never true for a signal. */
    protected: boolean
    draft: WorkflowDefinition
    projectId: string
    dryRunCompleted: boolean
    settings: Record<string, unknown>
    activeVersionId: string | null
    updatedAt: string | number
  }
  /** The workflow's group, if it has one. */
  group: { id: string; slug: string; name: string; description: string } | null
  versions: Array<{ id: string; version: number; note: string; createdAt: string | number }>
  /** Settings the live version's runs read; null before the first publish. */
  liveSettings: Record<string, unknown> | null
  triggerState: Array<{ triggerId: string; lastRunAt: number | null; lastError: string | null }>
  issues: ValidationIssue[]
}

export type ValidationIssue = { level: "error" | "warning"; message: string; nodeId?: string; edgeId?: string; triggerId?: string }

/** A quick step of a handler or onFailure in an edit op. */
export type QuickStepInput = { id: string; type: string; name?: string; config?: Record<string, unknown>; notes?: string }

/** One edit of a copilot proposal; mirrors ai-agent-server/src/workflows/edits.ts. */
export type EditOp =
  | { op: "add_node"; node: { id: string; type: string; name?: string; config?: Record<string, unknown>; notes?: string; onError?: "fail" | "continue"; retry?: { max: number; delaySeconds: number } } }
  | { op: "update_node"; id: string; name?: string; notes?: string | null; config?: Record<string, unknown>; replaceConfig?: boolean; onError?: "fail" | "continue"; retry?: { max: number; delaySeconds: number } | null }
  | { op: "remove_node"; id: string }
  | { op: "connect"; from: string; port?: string; to: string }
  | { op: "disconnect"; from: string; port?: string }
  | { op: "set_triggers"; triggers: Record<string, unknown>[] }
  | { op: "set_interrupts"; interrupts: Record<string, unknown>[] }
  | { op: "set_handler"; handler: { id: string; event: string; when?: string; steps: QuickStepInput[] } }
  | { op: "remove_handler"; id: string }
  | { op: "set_on_failure"; steps: QuickStepInput[] }
  | { op: "set_options"; maxAgeDays?: number | null; settingsSchema?: Record<string, unknown> | null }
  | { op: "set_settings"; settings: Record<string, unknown>; replace?: boolean }

export type ApplyEditsResult = { definition: WorkflowDefinition; settings: Record<string, unknown>; changes: string[]; touched: string[]; issues: ValidationIssue[] }

export type FieldSource =
  | "profiles"
  | "agents"
  | "agentModes"
  | "personas"
  | "signals"
  | "statePaths"
  | "mcpServers"
  | "mcpTools"
  | "workflows"
  | "resources"
  | "chatProviders"
  | "classificationProviders"
  | "presets"
  | "voices"
  | "asteriskClients"
  | "asteriskDevices"
  | "nodes"
  | "events"

export type FieldSpec = {
  key: string
  label: string
  kind: "text" | "textarea" | "number" | "boolean" | "select" | "expression" | "json" | "code" | "list"
  options?: Array<{ value: string; label: string; description?: string }>
  placeholder?: string
  help?: string
  required?: boolean
  source?: FieldSource
  dependsOn?: string
  why?: string
  how?: string
  example?: unknown
  /** One line of how-to under the field. */
  hint?: string
  /** More values offered as chips beside `example`. */
  examples?: unknown[]
  section?: string
  /** Applies only while another field holds one of `in` / none of `notIn` (server FieldSpec.when). */
  when?: { key: string; in?: string[]; notIn?: string[] }
  /** Shape of a json field's value, rendered as a form. */
  schema?: JsonSchema
  /** A purpose-built editor for the value (server FieldSpec.editor). */
  editor?: "toolArgs" | "presetVariables" | "subflowInput" | "eventPayload" | "jsonSchema" | "stateOps" | "cadence" | "schedulePolicy" | "agentPair" | "decisionTable"
}

/** One way a workflow reacts to an event name. */
export type EventListener = { slug: string; name: string; kind: "trigger" | "wait" | "interrupt"; detail: string | null }

export type WorkflowCatalog = {
  workflows: Array<{ id: string; slug: string; name: string; status: WorkflowStatus; published: boolean }>
  resources: Array<{ name: string; capacity: number; description: string | null }>
  events: Array<{ name: string; description: string }>
  /** Event name -> the workflows that start, resume or interrupt on it (from drafts). */
  listeners: Record<string, EventListener[]>
}

/** `kind: "error"` marks a failure exit (a tool's or an HTTP step's error port): the step's failure policy applies to it. */
export type PortDef = { id: string; label?: string; kind?: "ok" | "error" }

/** Builder help for a step or trigger: why it exists, typical uses and a worked example. */
export type StepGuide = {
  why: string
  useCases: string[]
  example: { scenario: string; config: Record<string, unknown> }
}

/** Config-driven ports, computed in the builder (server NodeUi.ports). */
export type DynamicPortsUi = {
  from: string
  idKey?: string
  labelKey?: string
  fallback?: PortDef[]
  fallbackBy?: { key: string; values: Record<string, PortDef[]> }
  /** No fallback while config[fallbackUnless] holds something. */
  fallbackUnless?: string
  append?: PortDef[]
}

/** Mirrors describeNodeTypes() in ai-agent-server/src/workflows/nodes/registry.ts: everything the builder draws a step from. */
export type NodeTypeInfo = {
  type: string
  category: "flow" | "data" | "time" | "ai" | "integration" | "people"
  label: string
  description: string
  guide?: StepGuide
  fields: FieldSpec[]
  ports: PortDef[] | "dynamic"
  handlerSafe?: boolean
  effects?: "none" | "read" | "write"
  inert?: boolean
  /** Outside effect the simulator scripts; `as` switches kind when the config matches. */
  simulate?: { kind: string; as?: Array<{ kind: string; when: Record<string, unknown> }> } | null
  /** Lucide icon name, summary template ({{path}}), dynamic ports rule. */
  ui?: { icon?: string; summary?: string; ports?: DynamicPortsUi } | null
  /** Filled by the builder, never sent by the server: per field key, the name a stored value is said as (an MCP library row's id as the server's name). */
  labels?: Record<string, Record<string, string>>
}

export type InstanceRow = {
  id: string
  subjectType: string
  subjectId: string
  status: "running" | "waiting" | "completed" | "failed" | "cancelled"
  currentNode: string | null
  waitKind: string | null
  nextRunAt: number | null
  resource: string | null
  priority: unknown
  error: string | null
  parentId: string | null
  versionId: string
  createdAt: number
  updatedAt: number
}

export type ScheduleStatus = "pending" | "done" | "cancelled" | "failed"
export type ScheduleJob = {
  id: string
  instanceId: string
  workflowId: string
  at: number
  action: string
  data: unknown
  key: string | null
  cancelOn: string[]
  source: "workflow" | "agent" | "user" | "api"
  nodeId: string | null
  status: ScheduleStatus
  createdAt: number
  firedAt: number | null
  cancelledAt: number | null
  error: string | null
}
/** A pending job across runs (GET /workflows/schedule/pending), with its workflow and run subject. */
export type PendingJobRow = {
  id: string
  instanceId: string
  workflowId: string
  at: number
  action: string
  data: unknown
  key: string | null
  source: ScheduleJob["source"]
  createdAt: number
  workflowSlug: string
  workflowName: string
  subjectType: string
  subjectId: string
  runStatus: "running" | "waiting"
}
export type ScheduleJobInput = { at?: string | number; in?: number; action: string; data?: unknown; key?: string | null; cancelOn?: string[] }

export type TimelineEvent = { id: number; nodeId: string | null; type: string; data: unknown; at: number }

export type InstanceDetail = {
  instance: InstanceRow & { state: Record<string, unknown>; context: Record<string, unknown>; wait: Record<string, unknown> | null; workflowSlug: string }
  events: TimelineEvent[]
  calls: Array<{ id: string; number: string | null; direction: string; status: string; bucket: string | null; outcome: unknown; createdAt: number; sessionId: string }>
  held: string[]
}

/** A message a simulated run sent to the customer (channel.send_message). */
export type SimulationMessage = { at: string; nodeId: string; sessionId: string; text: string }

export type SimulationStep = {
  index: number
  at: string
  instanceId: string
  workflow: string
  signal?: string
  nodeId: string
  nodeName: string | null
  nodeType: string | null
  kind: "done" | "wait" | "end" | "error" | "retry"
  port?: string
  /** What the step was handed: its settings with expressions resolved. Absent on an older server and for a replaced step. */
  input?: unknown
  output?: unknown
  wait?: unknown
  error?: string
  /** The scenario answered or replaced this step, rather than dummy data. */
  scripted?: boolean
  toolCalls: Array<{ server: string; tool: string; args: Record<string, unknown> }>
  calls: Array<{ at: string; number: string; nodeId: string; result: Record<string, unknown> }>
  /** Messages the step sent to the customer. */
  messages: SimulationMessage[]
  /** Agent turns the step asked for (agent.run). */
  turns?: Array<{ at: string; nodeId: string; thread: string; prompt: string; reply: string }>
  /** Instance state right after the step. */
  state: Record<string, unknown>
  /** The node the instance moves to next (done steps only). */
  next: string | null
}

/** A saved simulation scenario: what the Simulate panel runs the draft with (server signals/scenarios.ts). */
export type SavedSimulation = {
  id: string
  signalId: string
  name: string
  description: string
  input: unknown
  /** Per-step scripts by step id (scenario.ts StepScript). */
  overrides: Record<string, unknown>
  /** How the run starts (scenario.ts ScenarioSetup); null or absent: now, with the input. */
  setup?: Record<string, unknown> | null
  createdAt: number
  updatedAt: number
}

export type SavedSimulationInput = { name: string; description?: string; input?: unknown; overrides?: Record<string, unknown>; setup?: Record<string, unknown> | null }

/** A kept simulation run as the Runs panel lists it; the result is fetched when one is opened. */
export type SimulationRunSummary = {
  id: string
  scenarioId: string | null
  /** The scenario's name when it ran; empty for a run of the editors as they stood. */
  scenarioName: string
  /** The simulated instance's status, or "not_started". */
  status: string
  stepCount: number
  error: string | null
  createdAt: number
}

export type SimulationResult = {
  /** Set when the run was asked to be kept (`save`): its row in the simulation runs. */
  runId?: string
  instance: (InstanceRow & { state: Record<string, unknown>; context: { result?: unknown } }) | null
  steps: SimulationStep[]
  timeline: Array<TimelineEvent & { iso: string }>
  calls: Array<{ at: string; number: string; nodeId: string; result: Record<string, unknown> }>
  toolCalls: Array<{ at: string; server: string; tool: string; args: Record<string, unknown> }>
  /** Everything the run sent to the customer, in order. */
  messages: SimulationMessage[]
  notifications: Array<{ at: string; title: string; level: string }>
  endedAt: string
  /** Started from an event: set when no trigger of the draft started a run for it. */
  notStarted?: string
  /** A run started from `scenario` whose setup expects something, and that did not stop at a question. */
  checks?: ScenarioCheck[]
}

// ─── Walking a simulation (drive mode, server simulate.ts / walk.ts / simLive.ts) ───

/** What a walk stops to ask: a step about to run, or an outside effect or wait it made. */
export type DriveKind = "step" | "tool" | "http" | "ai" | "classify" | "reply" | "person" | "event" | "operation"

/** One visit of a step as an answer gives it: laid over what it reads, or a port and output it leaves with instead of running. */
export type StepVisitScript = {
  input?: { state?: Record<string, unknown>; last?: unknown; event?: unknown }
  port?: string
  output?: unknown
  afterMinutes?: number
}

export type DriveAnswer = {
  kind: DriveKind
  nodeId: string
  /** The subflow the step is in; absent (or "simulated") for the signal being simulated. */
  signal?: string
  value?: unknown
  /** Fails the step (or the job, for `operation`). Refused for `event` and `person`. */
  error?: string
  /** Filled in by the server; sent back as is and never matched. */
  visit?: number
  at?: string
  on?: { event: string; key: string | null }
}

/** What a step would be handed, as `node.start` records it. */
export type StepPreview = {
  visit: number
  config: Record<string, unknown> | null
  error?: string
  last: unknown
  event: unknown
  state: Record<string, unknown>
  /** The starting scenario's own `visits` entry for this visit; an answer is laid over it. */
  scripted?: StepVisitScript
}

export type DriveQuestion = {
  index: number
  kind: DriveKind
  at: string
  instanceId: string
  signal: string
  nodeId: string
  nodeName: string | null
  nodeType: string | null
  visit: number
  /** StepPreview for a step, the effect's request otherwise. */
  request: unknown
  /** The answer at `index` did not fit (the draft changed): it and every later one were dropped. */
  diverged?: true
}

/** A simulation run in drive mode: where it stopped and the answers it used, server-completed. */
export type DriveResult = SimulationResult & { question: DriveQuestion | null; answered: number; answers: DriveAnswer[] }

export type ScenarioCheck = { label: string; ok: boolean; expected?: unknown; actual?: unknown }

/** How a scenario starts, as the simulate route's `scenario` takes it. */
export type ScenarioStart = { input?: unknown; setup?: Record<string, unknown> | null; overrides?: Record<string, unknown> }

export const LIVE_KINDS = ["tool", "http", "classify", "ai", "reply"] as const
export type LiveKind = (typeof LIVE_KINDS)[number]

/** An effect run for real (simLive.ts). `value` is shaped as that kind's answer, ready to send. */
export type LiveJob = {
  id: string
  kind: LiveKind
  status: "running" | "done" | "failed" | "cancelled"
  startedAt: number
  endedAt: number | null
  value?: unknown
  error?: string
  detail: string | null
}

/** The helper model's draft: a value, or (for an answer to an effect that can fail) an error. */
export type SimulationSuggestion = { value?: unknown; error?: string; reason: string }

/** A walk or a run saved as a scenario, and whether running it takes the same path. */
export type ScenarioSaved = { simulation: SavedSimulation; notes: string[]; checks: ScenarioCheck[]; reproduces: boolean }

export type SaveWalkInput = {
  definition: WorkflowDefinition
  settings: Record<string, unknown>
  walk: { name: string; description?: string } & ScenarioStart
  answers: DriveAnswer[]
  steps?: boolean
  expect?: boolean
}

export type ResourceRow = {
  name: string
  capacity: number
  paused: boolean
  description: string | null
  holders: Array<{ instanceId: string; acquiredAt: number }>
  queued: number
}

export type EventSourceKind = "system" | "workflow" | "api"

/** One emitted event and what it reached (GET /workflows/events/list). */
export type EventLogRow = {
  id: number
  name: string
  source: EventSourceKind
  origin: string | null
  key: string | null
  subjectType: string | null
  subjectId: string | null
  payload: unknown
  workflowId: string | null
  instanceId: string | null
  delivered: string[]
  started: string[]
  error: string | null
  at: number
}

export type EventLogRun = { workflowId: string; slug: string; subjectType: string; subjectId: string; status: InstanceRow["status"] }

export type EventLogPage = {
  events: EventLogRow[]
  hasMore: boolean
  /** Runs named by these events (emitter, woken, started); deleted runs are absent. */
  runs: Record<string, EventLogRun>
  /** Slugs of emitting workflows by id. */
  workflows: Record<string, string>
}

export type EventLogFilters = { name?: string; source?: EventSourceKind; subject?: string; workflowId?: string; unmatched?: boolean; errors?: boolean }


/** A failed workflows API call; `details` is the server's structured payload (e.g. why a delete was refused). */
export class WorkflowApiError extends Error {
  readonly status: number
  readonly details: unknown
  constructor(message: string, status: number, details: unknown) {
    super(message)
    this.name = "WorkflowApiError"
    this.status = status
    this.details = details
  }
}

/** 409 body of DELETE /workflows/:id when the workflow is still in use. */
export type DeleteBlockers = {
  liveInstances: number
  running: number
  waiting: number
  childInstances: number
  referencedBy: Array<{ id?: string; slug: string; name?: string; in?: Array<"draft" | "live version"> }> | string[]
}

export type DeleteWorkflowResult = { deleted: boolean; cancelled: number; referencedBy: DeleteBlockers["referencedBy"] }

export type WorkflowTemplateInfo = {
  slug: string
  name: string
  description: string
  summary: string
  workflows: Array<{ slug: string; name: string; description: string; startedBy: string | null; existing: { id: string; status: WorkflowStatus } | null }>
  resources: Array<{ name: string; capacity: number; description: string | null; exists: boolean }>
  /** What install does when slugs / resources already exist. */
  onExisting: string
  setup: Array<{ title: string; detail: string }>
  docs: string | null
}

export type InstallTemplateResult = { installed: string[]; skipped: string[]; workflows: Array<{ id: string; slug: string; name: string }>; groupId: string | null }


/** Answer shapes the routes give that the builder reads differently; normalised here, never in the vendored code. */
function normaliseSim<T>(r: T): T {
  const res = r as unknown as { steps?: Array<Record<string, unknown>>; turns?: unknown[]; messages?: unknown[]; calls?: unknown[] }
  for (const s of res.steps ?? []) {
    s.workflow = s.signal ?? s.workflow
    s.calls ??= []
    s.messages ??= []
  }
  res.messages ??= []
  res.calls ??= []
  return r
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const server = getActiveServer()
  try {
    return await api<T>(server, `/api/signals${path === "/" ? "" : path}`, options)
  } catch (err) {
    const e = err as { status?: number; message?: string; details?: unknown }
    throw new WorkflowApiError(e.message ?? String(err), e.status ?? 0, e.details)
  }
}

const json = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) })
const enc = encodeURIComponent

/** A signal row as the builder reads a workflow: versions and timestamps in its shape. */
function toDetail(raw: Record<string, unknown>): WorkflowDetail {
  const r = raw as { signal: Record<string, unknown> } & Omit<WorkflowDetail, "workflow" | "group">
  return { ...r, group: null, workflow: { ...(r.signal as unknown as WorkflowDetail["workflow"]), protected: false } } as WorkflowDetail
}

export const workflowsApi = {
  list: async () => {
    const r = await request<{ signals: Array<Record<string, unknown>> }>("/")
    return { workflows: r.signals.map((s) => ({ ...s, protected: false, groupId: null, instances: s.runs })) as unknown as WorkflowSummary[], groups: [] as WorkflowGroupSummary[] }
  },
  get: async (id: string) => toDetail(await request<Record<string, unknown>>(`/${enc(id)}`)),
  update: async (id: string, data: { name?: string; description?: string; details?: string; draft?: WorkflowDefinition; settings?: Record<string, unknown> }) => {
    const r = await request<{ signal: WorkflowDetail["workflow"]; issues: ValidationIssue[] }>(`/${enc(id)}`, { method: "PATCH", body: JSON.stringify(data) })
    return { workflow: r.signal, issues: r.issues }
  },
  deleteWorkflow: (id: string, { force = false }: { force?: boolean } = {}) => request<DeleteWorkflowResult>(`/${enc(id)}${force ? "?force=1" : ""}`, { method: "DELETE" }),
  publish: (id: string, data: { note?: string; status?: WorkflowStatus; migrate?: boolean }) =>
    request<{ version: { id: string; version: number }; migrating: number; warnings: ValidationIssue[] }>(`/${enc(id)}/publish`, json(data)),
  suggestVersionNote: (id: string, draft?: WorkflowDefinition) => request<{ note: string; changes: number }>(`/${enc(id)}/version-note`, json({ draft })),
  setStatus: async (id: string, status: WorkflowStatus) => ({ workflow: (await request<{ signal: WorkflowDetail["workflow"] }>(`/${enc(id)}/status`, json({ status }))).signal }),
  resetBuiltIn: (_id: string, _data: { keepSettings?: boolean }): Promise<{ workflow: WorkflowDetail["workflow"]; version: { id: string; version: number } }> =>
    Promise.reject(new WorkflowApiError("Signals have no built-in originals", 400, null)),
  restoreVersion: async (id: string, versionId: string) => ({ workflow: (await request<{ signal: WorkflowDetail["workflow"] }>(`/${enc(id)}/versions/${enc(versionId)}/restore`, json({}))).signal }),
  start: async (id: string, data: { subject: { type: string; id: string }; input?: unknown; dryRun?: boolean }) => ({ instance: (await request<{ run: InstanceRow }>(`/${enc(id)}/start`, json(data))).run }),
  runTrigger: (id: string, triggerId: string) => request<{ started: number; signalled: number }>(`/${enc(id)}/triggers/${enc(triggerId)}/run`, json({})),
  simulate: async (id: string, data: Record<string, unknown>) => normaliseSim(await request<SimulationResult>(`/${enc(id)}/simulate`, json(data))),
  simulations: async (id: string) => (await request<{ simulations: SavedSimulation[] }>(`/${enc(id)}/simulations`)).simulations,
  createSimulation: async (id: string, data: SavedSimulationInput) => (await request<{ simulation: SavedSimulation }>(`/${enc(id)}/simulations`, json(data))).simulation,
  updateSimulation: async (id: string, simId: string, data: Partial<SavedSimulationInput>) =>
    (await request<{ simulation: SavedSimulation }>(`/${enc(id)}/simulations/${enc(simId)}`, { method: "PATCH", body: JSON.stringify(data) })).simulation,
  deleteSimulation: (id: string, simId: string) => request<{ deleted: boolean }>(`/${enc(id)}/simulations/${enc(simId)}`, { method: "DELETE" }),
  simulationRuns: async (id: string) => (await request<{ runs: SimulationRunSummary[] }>(`/${enc(id)}/simulation-runs`)).runs,
  /** One kept run with its whole result, read the way a fresh `simulate` answer is. */
  simulationRun: async (id: string, runId: string) => {
    const { run } = await request<{ run: SimulationRunSummary & { result: SimulationResult } }>(`/${enc(id)}/simulation-runs/${enc(runId)}`)
    return { ...run, result: normaliseSim(run.result) }
  },
  deleteSimulationRun: (id: string, runId: string) => request<{ deleted: boolean }>(`/${enc(id)}/simulation-runs/${enc(runId)}`, { method: "DELETE" }),
  /** Drafts a scenario with the helper model from the draft on screen (and an optional brief), and saves it. */
  generateSimulation: async (id: string, data: { definition: WorkflowDefinition; settings: Record<string, unknown>; brief?: string }) =>
    (await request<{ simulation: SavedSimulation }>(`/${enc(id)}/simulations/generate`, json(data))).simulation,
  /** One replay of a walk: the run from the start with every answer so far, halted at the first unanswered question. */
  drive: async (id: string, data: { definition: WorkflowDefinition; settings: Record<string, unknown>; scenario: ScenarioStart; drive: { answers: DriveAnswer[]; steps?: boolean; skipSteps?: boolean } }) =>
    normaliseSim(await request<DriveResult>(`/${enc(id)}/simulate`, json(data))),
  /** Saves a walk as a scenario (409 when the draft changed under it: `details.question`). */
  saveWalk: (id: string, data: SaveWalkInput) => request<ScenarioSaved>(`/${enc(id)}/simulate/save-walk`, json(data)),
  startLive: (id: string, data: { kind: LiveKind; request: unknown; allowWrites?: boolean }) => request<{ job: LiveJob }>(`/${enc(id)}/simulate/live`, json(data)),
  liveJob: (id: string, jobId: string) => request<{ job: LiveJob }>(`/${enc(id)}/simulate/live/${enc(jobId)}`),
  cancelLive: (id: string, jobId: string) => request<{ job: LiveJob }>(`/${enc(id)}/simulate/live/${enc(jobId)}`, { method: "DELETE" }),
  suggestSimulation: (
    id: string,
    data: { definition: WorkflowDefinition; settings: Record<string, unknown>; brief?: string; target: "input" | "event" | "answer"; question?: DriveQuestion; steps?: unknown[]; event?: string; entry?: string },
  ) => request<SimulationSuggestion>(`/${enc(id)}/simulate/suggest`, json(data)),
  /** A run (and every run below it) saved as a scenario of its signal, then replayed on the version it ran. */
  scenarioFromRun: (runId: string, data: { name: string; description?: string; expect?: boolean }) => request<ScenarioSaved>(`/runs/${enc(runId)}/scenario`, json(data)),
  instances: async (id: string, filters: { status?: string; subject?: string } = {}) => {
    const q = new URLSearchParams({ signalId: id, ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)) as Record<string, string> })
    return { instances: (await request<{ runs: InstanceRow[] }>(`/runs?${q}`)).runs }
  },
  instance: async (instanceId: string): Promise<InstanceDetail> => {
    const r = await request<{ run: InstanceDetail["instance"] & { signalSlug: string }; timeline: TimelineEvent[]; held: string[] }>(`/runs/${enc(instanceId)}`)
    return { instance: { ...r.run, workflowSlug: r.run.signalSlug }, events: r.timeline, calls: [], held: r.held }
  },
  cancelInstance: (instanceId: string) => request<{ cancelled: boolean }>(`/runs/${enc(instanceId)}/cancel`, json({})),
  wakeInstance: (instanceId: string) => request<unknown>(`/runs/${enc(instanceId)}/wake`, json({})),
  pendingJobs: async (filters: { workflowId?: string; action?: string; withinHours?: number } = {}) => {
    const q = new URLSearchParams()
    if (filters.workflowId) q.set("signalId", filters.workflowId)
    if (filters.action) q.set("action", filters.action)
    if (filters.withinHours) q.set("withinHours", String(filters.withinHours))
    const r = await request<{ jobs: Array<Record<string, unknown>> }>(`/jobs/pending?${q}`)
    return { jobs: r.jobs.map((j) => ({ ...j, workflowId: j.signalId, workflowSlug: j.slug, workflowName: j.signalName, runStatus: "waiting" })) as unknown as PendingJobRow[] }
  },
  schedule: (instanceId: string) => request<{ jobs: ScheduleJob[] }>(`/runs/${enc(instanceId)}/jobs`),
  addScheduleJob: (instanceId: string, job: ScheduleJobInput) => request<{ job: ScheduleJob; replaced: ScheduleJob[] }>(`/runs/${enc(instanceId)}/jobs`, json(job)),
  cancelScheduleJob: (instanceId: string, jobId: string) => request<{ job: ScheduleJob }>(`/runs/${enc(instanceId)}/jobs/${enc(jobId)}`, { method: "DELETE" }),
  rescheduleJob: async (instanceId: string, jobId: string, at: string | number) => {
    // No PATCH route: cancel and re-add with the same action, data and key.
    const { jobs } = await workflowsApi.schedule(instanceId)
    const job = jobs.find((j) => j.id === jobId)
    if (!job) throw new WorkflowApiError("Job not found", 404, null)
    await workflowsApi.cancelScheduleJob(instanceId, jobId)
    return workflowsApi.addScheduleJob(instanceId, { at, action: job.action, data: job.data, key: job.key, cancelOn: job.cancelOn })
  },
  nodeTypes: async () => {
    const r = await request<{ nodeTypes: NodeTypeInfo[]; functions: Array<{ name: string }> }>("/node-types")
    return { nodeTypes: r.nodeTypes, functions: r.functions.map((f) => f.name) }
  },
  catalog: async (): Promise<WorkflowCatalog> => {
    const r = await request<{ signals: WorkflowCatalog["workflows"] } & Omit<WorkflowCatalog, "workflows">>("/catalog")
    return { workflows: r.signals, resources: r.resources, events: r.events, listeners: r.listeners }
  },
  applyEdits: (data: { definition: WorkflowDefinition; settings: Record<string, unknown>; ops: EditOp[] }) => request<ApplyEditsResult>("/edits/apply", json(data)),
  resources: async () => ({ resources: (await request<{ resources: ResourceRow[] }>("/resources")).resources }),
  saveResource: (name: string, data: { capacity: number; paused?: boolean; description?: string | null }) => request<unknown>(`/resources/${enc(name)}`, { method: "PUT", body: JSON.stringify(data) }),
  tasks: async (status: "open" | "all" = "open") => {
    const r = await request<{ asks: Array<Record<string, unknown>> }>(`/asks?status=${status}`)
    return { tasks: r.asks.map((a) => ({ ...a, workflowId: a.signalId })) as unknown as TaskRow[] }
  },
  completeTask: async (taskId: string, outcome: string, values?: Record<string, unknown>) => {
    const r = await request<{ ask: Record<string, unknown> }>(`/asks/${enc(taskId)}/answer`, json({ outcome, values }))
    return { task: { ...r.ask, workflowId: r.ask.signalId } as unknown as TaskRow }
  },
  emit: (event: { name: string; key?: string; subject?: { type: string; id: string }; payload?: unknown }) => request<unknown>("/events", json(event)),
  eventLog: async (filters: EventLogFilters, before?: number, limit = 100): Promise<EventLogPage> => {
    const q = new URLSearchParams({ limit: String(limit) })
    if (filters.name) q.set("name", filters.name)
    if (filters.source) q.set("source", filters.source === "workflow" ? "signal" : filters.source)
    if (filters.subject) q.set("subject", filters.subject)
    if (filters.workflowId !== undefined) q.set("signalId", String(filters.workflowId))
    if (filters.unmatched) q.set("unmatched", "1")
    if (filters.errors) q.set("errors", "1")
    if (before !== undefined) q.set("before", String(before))
    const r = await request<{ events: Array<Record<string, unknown>>; hasMore: boolean; runs: Record<string, Record<string, unknown>> }>(`/events/log?${q}`)
    return {
      events: r.events.map((e) => ({ ...e, workflowId: e.signalId, source: e.source === "signal" ? "workflow" : e.source })) as unknown as EventLogRow[],
      hasMore: r.hasMore,
      runs: Object.fromEntries(Object.entries(r.runs).map(([k, v]) => [k, { ...v, workflowId: v.signalId }])) as unknown as EventLogPage["runs"],
      workflows: {},
    }
  },
}
