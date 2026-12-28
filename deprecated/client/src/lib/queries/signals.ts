/* Signals (server/src/signals/, routes/signals.ts) — the one query family.
   Every key hangs off `signalsKey`, so the server's one `signals` invalidate
   hint refreshes whatever tab is open. Writes invalidate that prefix; nothing
   here is mirrored into the reducer. */
import { api, type ServerSettings } from "@/lib/settings"
import { signalsKey } from "./keys"
import { useApiMutation, useApiQuery } from "./helpers"
import { useServer } from "@/lib/server-context"
import type { AppNotification } from "@/lib/notifications-inbox"

// ---- shapes (as the routes answer them) ----

export type SignalStatus = "draft" | "active" | "paused" | "dry_run" | "draining"
export type RunStatus = "running" | "waiting" | "completed" | "failed" | "cancelled"

export interface SignalNode {
  id: string
  type: string
  name?: string
  config?: Record<string, unknown>
  position?: { x: number; y: number }
  onError?: "fail" | "continue"
  retry?: { max: number; delaySeconds: number }
  timeoutSeconds?: number
}
export interface SignalEdge {
  id: string
  source: string
  sourcePort?: string
  target: string
}
export interface SignalTrigger {
  id: string
  type: "manual" | "webhook" | "event" | "schedule" | "poll"
  [key: string]: unknown
}
export interface SignalInterrupt {
  id: string
  event: string
  when?: string
  action: "cancel" | "goto"
  goto?: string
}
export interface SignalDefinition {
  schemaVersion?: number
  nodes: SignalNode[]
  edges: SignalEdge[]
  triggers: SignalTrigger[]
  interrupts?: SignalInterrupt[]
  on?: Array<{ id: string; event: string; when?: string; steps: SignalNode[] }>
  onFailure?: SignalNode[]
  settingsSchema?: Record<string, unknown> | null
  layout?: { direction: "right" | "down" }
}
export interface ValidationIssue {
  level: "error" | "warning"
  message: string
  nodeId?: string
  edgeId?: string
  triggerId?: string
}

export interface SignalListRow {
  id: string
  slug: string
  name: string
  description: string
  status: SignalStatus
  projectId: string
  activeVersion: number | null
  updatedAt: number
  runs: Partial<Record<RunStatus, number>>
}

export interface Signal {
  id: string
  slug: string
  name: string
  description: string
  details: string
  status: SignalStatus
  draft: SignalDefinition
  settings: Record<string, unknown>
  activeVersionId: string | null
  projectId: string
  dryRunCompleted: boolean
  mcpServerIds: string[]
  skillIds: string[]
  commandIds: string[]
  createdAt: number
  updatedAt: number
}

export interface SignalDetail {
  signal: Signal
  versions: Array<{ id: string; version: number; note: string; createdAt: number }>
  triggerState: Array<{ triggerId: string; lastRunAt: number | null; lastError: string | null; hasToken: boolean; hasSecret: boolean; secretCreatedAt: number | null }>
  liveSettings: Record<string, unknown> | null
  issues: ValidationIssue[]
}

export interface SignalRunRow {
  id: string
  signalId: string
  slug: string
  signalName: string
  subjectType: string
  subjectId: string
  status: RunStatus
  currentNode: string | null
  waitKind: string | null
  waitEvent: string | null
  nextRunAt: number | null
  resource: string | null
  error: string | null
  parentId: string | null
  dryRun: boolean
  createdAt: number
  updatedAt: number
}

export interface TimelineEntry {
  id: number
  nodeId: string | null
  type: string
  data: unknown
  at: number
}

export interface SignalJob {
  id: string
  instanceId: string
  signalId: string
  at: number
  action: string
  data: unknown
  key: string | null
  source: string
  status: "pending" | "done" | "cancelled" | "failed"
  createdAt: number
  slug?: string
  signalName?: string
  subjectType?: string
  subjectId?: string
}

export interface SignalAsk {
  id: string
  instanceId: string
  signalId: string
  nodeId: string
  kind: "approval" | "form"
  title: string
  body: string
  fields: Array<{ key: string; label?: string; kind?: string; required?: boolean; options?: string[] }>
  outcomes: string[]
  assignee: string | null
  status: "open" | "done" | "cancelled" | "expired"
  outcome: string | null
  values: Record<string, unknown> | null
  createdAt: number
  completedAt: number | null
  slug?: string | null
  signalName?: string | null
}

export interface SignalRunDetail {
  run: {
    id: string
    signalId: string
    signalSlug: string
    versionId: string
    subjectType: string
    subjectId: string
    status: RunStatus
    currentNode: string | null
    state: Record<string, unknown>
    context: { dryRun?: boolean; outputs?: Record<string, unknown>; result?: unknown } & Record<string, unknown>
    wait: { kind: string; node: string; event?: string; until?: number; resource?: string; timeoutAt?: number | null } | null
    error: string | null
    createdAt: number
    updatedAt: number
    completedAt: number | null
  }
  timeline: TimelineEntry[]
  held: string[]
  jobs: SignalJob[]
  threads: Array<{ instanceId: string; nodeId: string; sessionId: string; turnId: string | null; mode: string; startedAt: number; settledAt: number | null }>
  asks: SignalAsk[]
  /** The notices this run raised, oldest first. Absent from an older server. */
  notifications?: AppNotification[]
  definition: SignalDefinition | null
  version: number | null
}

export interface EventLogRow {
  id: number
  name: string
  source: "system" | "signal" | "api"
  origin: string | null
  key: string | null
  subjectType: string | null
  subjectId: string | null
  payload: unknown
  signalId: string | null
  instanceId: string | null
  delivered: string[]
  started: string[]
  error: string | null
  at: number
}

export interface SignalResource {
  name: string
  capacity: number
  paused: boolean
  description: string | null
  holders: Array<{ resource: string; instanceId: string; acquiredAt: number }>
  queued: number
}

export interface FieldSpec {
  key: string
  label: string
  kind: "text" | "textarea" | "number" | "boolean" | "select" | "expression" | "json" | "code" | "list"
  options?: Array<{ value: string; label: string; description?: string }>
  placeholder?: string
  help?: string
  required?: boolean
  expression?: boolean
  source?: string
  section?: string
  schema?: JsonSchema
  editor?: string
}
export interface NodeTypeInfo {
  type: string
  category: "flow" | "data" | "time" | "ai" | "integration" | "people"
  label: string
  description: string
  guide?: { why?: string; useCases?: string[]; example?: { scenario: string; config: Record<string, unknown> } } | null
  fields: FieldSpec[]
  ports: Array<{ id: string; label?: string; kind?: string }> | "dynamic"
  outputs: { fields?: Array<{ name: string; description: string }> } | null
  handlerSafe: boolean
  effects: "none" | "read" | "write"
  inert: boolean
  ui: { icon?: string; summary?: string; ports?: { from: string; idKey?: string; labelKey?: string; append?: Array<{ id: string; label?: string }>; fallback?: Array<{ id: string; label?: string }> } } | null
}
/** A JSON schema with the builder's hints (server/src/signals/schemas.ts). */
export type JsonSchema = {
  type?: string | string[]
  title?: string
  description?: string
  properties?: Record<string, JsonSchema>
  required?: string[]
  items?: JsonSchema
  enum?: unknown[]
  const?: unknown
  oneOf?: JsonSchema[]
  default?: unknown
  additionalProperties?: boolean | JsonSchema
  "x-kind"?: "expression" | "template" | "textarea" | "schema" | "toolArgs"
  "x-source"?: string
  "x-dependsOn"?: string
  "x-fixed"?: boolean
  "x-literal"?: boolean
}
export interface NodeTypesAnswer {
  roots: Array<{ name: string; description: string }>
  schemas: { triggers: JsonSchema; interrupts: JsonSchema; simulationScript: JsonSchema }
  nodeTypes: NodeTypeInfo[]
  functions: Array<{ name: string; signature: string; description: string; group: string }>
  events: Array<{ name: string; description: string; owner: string; delivery: string; fields?: Array<{ name: string; description: string }> }>
}

export type SignalTemplateCategory = "code" | "agents" | "board" | "ops" | "inbox" | "personal" | "sales"

export interface SignalTemplateInfo {
  slug: string
  name: string
  description: string
  category: SignalTemplateCategory
  /** The first trigger's kind: manual, webhook, event, schedule or poll. */
  trigger: string
  /** Every step in order, with what it does. */
  steps?: Array<{ name: string; type: string; notes: string }>
  details: string
  setup: string[]
  /** The template's settings shape, when it has one: install asks for its required fields. Absent on an older server. */
  settingsSchema?: Record<string, unknown> | null
  /** Trigger secrets install asks for (label + hint only; the value is never sent back to the client). Absent on an older server. */
  triggerSecrets?: Array<{ triggerId: string; label: string; hint: string | null }>
  /** Saved simulations install writes beside the draft. Absent on an older server. */
  scenarios?: Array<{ name: string; description: string }>
  /** Other templates this one runs as subflows; install adds the ones the project lacks. Absent on an older server. */
  requires?: Array<{ slug: string; name: string }>
  existing: string | null
}

export interface SimulationStep {
  index: number
  at: string
  signal: string
  nodeId: string
  nodeName: string | null
  nodeType: string | null
  kind: "done" | "wait" | "end" | "error" | "retry"
  port?: string
  /** What the step was handed on this visit. Absent on an older server. */
  input?: unknown
  /** The scenario answered or replaced this step. */
  scripted?: boolean
  output?: unknown
  error?: string
  next: string | null
}
export interface SimulationResult {
  instance: { status: RunStatus; error: string | null } | null
  steps: SimulationStep[]
  turns: Array<{ at: string; nodeId: string; thread: string; prompt: string; reply: string }>
  toolCalls: Array<{ at: string; server: string; tool: string; args: Record<string, unknown> }>
  notifications: Array<{ at: string; title: string; level: string }>
  endedAt: string
  question?: { kind: string; nodeId: string; nodeName: string | null; signal: string; request: unknown; diverged?: boolean } | null
  notStarted?: string
}

// ---- paths ----

const sig = (id: string) => `/api/signals/${encodeURIComponent(id)}`
const post = <T>(s: ServerSettings, path: string, body?: unknown) =>
  api<T>(s, path, { method: "POST", body: JSON.stringify(body ?? {}) })
const patch = <T>(s: ServerSettings, path: string, body: unknown) => api<T>(s, path, { method: "PATCH", body: JSON.stringify(body) })
const put = <T>(s: ServerSettings, path: string, body: unknown) => api<T>(s, path, { method: "PUT", body: JSON.stringify(body) })
const del = <T>(s: ServerSettings, path: string) => api<T>(s, path, { method: "DELETE" })

const k = (s: ServerSettings, ...rest: unknown[]) => signalsKey(s).concat(rest)

// ---- reads ----

export function useSignals(options: { enabled?: boolean } = {}) {
  const s = useServer()
  return useApiQuery<{ signals: SignalListRow[] }>(k(s, "list"), "/api/signals", options)
}

export function useSignal(id: string | undefined) {
  const s = useServer()
  return useApiQuery<SignalDetail>(k(s, "one", id), sig(id ?? ""), { enabled: !!id })
}

export function useSignalRuns(filter: { signalId?: string; status?: string; limit?: number } = {}) {
  const s = useServer()
  const q = new URLSearchParams()
  if (filter.signalId) q.set("signalId", filter.signalId)
  if (filter.status) q.set("status", filter.status)
  if (filter.limit) q.set("limit", String(filter.limit))
  return useApiQuery<{ runs: SignalRunRow[] }>(k(s, "runs", filter), `/api/signals/runs?${q}`)
}

export function useSignalRun(runId: string | undefined) {
  const s = useServer()
  return useApiQuery<SignalRunDetail>(k(s, "run", runId), `/api/signals/runs/${encodeURIComponent(runId ?? "")}`, { enabled: !!runId })
}

export function usePendingJobs() {
  const s = useServer()
  return useApiQuery<{ jobs: SignalJob[] }>(k(s, "jobs"), "/api/signals/jobs/pending")
}

export function useSignalAsks(status: "open" | "done" | "all" = "open", options: { enabled?: boolean } = {}) {
  const s = useServer()
  return useApiQuery<{ asks: SignalAsk[] }>(k(s, "asks", status), `/api/signals/asks?status=${status}`, options)
}

export function useEventLog(filter: { name?: string; source?: string; unmatched?: boolean; errors?: boolean } = {}) {
  const s = useServer()
  const q = new URLSearchParams()
  if (filter.name) q.set("name", filter.name)
  if (filter.source) q.set("source", filter.source)
  if (filter.unmatched) q.set("unmatched", "1")
  if (filter.errors) q.set("errors", "1")
  return useApiQuery<{ events: EventLogRow[]; hasMore: boolean; runs: Record<string, { signalId: string; slug: string; subjectType: string; subjectId: string; status: RunStatus }> }>(
    k(s, "events", filter),
    `/api/signals/events/log?${q}`
  )
}

export function useSignalResources() {
  const s = useServer()
  return useApiQuery<{ resources: SignalResource[] }>(k(s, "resources"), "/api/signals/resources")
}

export function useNodeTypes() {
  const s = useServer()
  // The catalogue only changes with a server build.
  return useApiQuery<NodeTypesAnswer>(k(s, "node-types"), "/api/signals/node-types", { staleTime: Infinity })
}

export function useSignalTemplates() {
  const s = useServer()
  return useApiQuery<{ templates: SignalTemplateInfo[] }>(k(s, "templates"), "/api/signals/templates")
}

// ---- writes (every one invalidates the whole family) ----

const all = (s: ServerSettings) => [signalsKey(s)]

export function useSignalWrites() {
  const s = useServer()
  const inv = all(s)
  return {
    create: useApiMutation(inv, (st, input: Record<string, unknown>) => post<{ signal: Signal }>(st, "/api/signals", input)),
    update: useApiMutation(inv, (st, { id, patch: body }: { id: string; patch: Record<string, unknown> }) =>
      patch<{ signal: Signal; issues: ValidationIssue[] }>(st, sig(id), body)
    ),
    remove: useApiMutation(inv, (st, { id, force }: { id: string; force?: boolean }) =>
      del<{ deleted: boolean; cancelled: number }>(st, `${sig(id)}${force ? "?force=1" : ""}`)
    ),
    publish: useApiMutation(inv, (st, { id, ...body }: { id: string; note?: string; status?: SignalStatus; migrate?: boolean }) =>
      post<{ signal: Signal; version: { id: string; version: number }; migrating: number; warnings: ValidationIssue[] }>(st, `${sig(id)}/publish`, body)
    ),
    status: useApiMutation(inv, (st, { id, status }: { id: string; status: SignalStatus }) => post<{ signal: Signal }>(st, `${sig(id)}/status`, { status })),
    restore: useApiMutation(inv, (st, { id, versionId }: { id: string; versionId: string }) =>
      post<{ signal: Signal }>(st, `${sig(id)}/versions/${encodeURIComponent(versionId)}/restore`)
    ),
    start: useApiMutation(inv, (st, { id, ...body }: { id: string; subject: { type: string; id: string }; input?: unknown; dryRun?: boolean }) =>
      post<{ run: { id: string } }>(st, `${sig(id)}/start`, body)
    ),
    runTrigger: useApiMutation(inv, (st, { id, triggerId }: { id: string; triggerId: string }) =>
      post<{ started: number; signalled: number; unchanged: number }>(st, `${sig(id)}/triggers/${encodeURIComponent(triggerId)}/run`)
    ),
    mintSecret: useApiMutation(inv, (st, { id, triggerId, kind, secret }: { id: string; triggerId: string; kind: "token" | "hmac"; secret?: string }) =>
      post<{ kind: string; secret?: string; supplied?: boolean; url: string }>(st, `${sig(id)}/triggers/${encodeURIComponent(triggerId)}/secret`, secret ? { kind, secret } : { kind })
    ),
    revokeSecret: useApiMutation(inv, (st, { id, triggerId }: { id: string; triggerId: string }) =>
      del<{ ok: true }>(st, `${sig(id)}/triggers/${encodeURIComponent(triggerId)}/secret`)
    ),
    cancelRun: useApiMutation(inv, (st, { runId, reason }: { runId: string; reason?: string }) =>
      post<{ cancelled: boolean }>(st, `/api/signals/runs/${encodeURIComponent(runId)}/cancel`, { reason })
    ),
    wakeRun: useApiMutation(inv, (st, { runId }: { runId: string }) => post(st, `/api/signals/runs/${encodeURIComponent(runId)}/wake`)),
    gotoRun: useApiMutation(inv, (st, { runId, node }: { runId: string; node: string }) => post(st, `/api/signals/runs/${encodeURIComponent(runId)}/goto`, { node })),
    cancelJob: useApiMutation(inv, (st, { runId, jobId }: { runId: string; jobId: string }) =>
      del(st, `/api/signals/runs/${encodeURIComponent(runId)}/jobs/${encodeURIComponent(jobId)}`)
    ),
    answer: useApiMutation(inv, (st, { askId, outcome, values }: { askId: string; outcome: string; values?: Record<string, unknown> }) =>
      post(st, `/api/signals/asks/${encodeURIComponent(askId)}/answer`, { outcome, values })
    ),
    setResource: useApiMutation(inv, (st, { name, ...body }: { name: string; capacity: number; paused?: boolean }) =>
      put(st, `/api/signals/resources/${encodeURIComponent(name)}`, body)
    ),
    install: useApiMutation(
      inv,
      (st, { slug, ...owner }: { slug: string; projectId: string; settings?: Record<string, unknown>; triggerSecrets?: Record<string, string> }) =>
        post<{ signal: Signal; alongside?: Array<{ id: string; slug: string; name: string }> }>(st, `/api/signals/templates/${encodeURIComponent(slug)}/install`, owner),
    ),
  }
}

/** Not cached: a simulation is a question asked of the draft on screen. */
export function simulateSignal(s: ServerSettings, id: string, body: Record<string, unknown>) {
  return post<SimulationResult>(s, `${sig(id)}/simulate`, body)
}

/** Not cached either: the edits apply to the editor's draft, and saving is a separate write. */
export function applySignalEdits(s: ServerSettings, body: { definition: SignalDefinition; settings: Record<string, unknown>; ops: unknown[] }) {
  return post<{ definition: SignalDefinition; settings: Record<string, unknown>; issues: ValidationIssue[] }>(s, "/api/signals/edits/apply", body)
}
