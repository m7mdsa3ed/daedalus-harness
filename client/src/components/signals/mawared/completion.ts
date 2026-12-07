import * as React from "react"
import { useWorkflowEditor } from "./editor-context"
import { useWorkflowsMeta, type FunctionDoc, type JsonSchema, type NodeOutputDoc, type OutputField, type ScopeName, type WorkflowsMeta } from "./meta"
import type { WorkflowDefinition, WorkflowNode, WorkflowTrigger } from "./workflows-api"

export type { JsonSchema }

/**
 * Expression autocomplete and light linting for the workflow inspector.
 * Knows the scope roots, the live settings, step ids and their outputs (last
 * simulation, else what the node type documents), state keys written by Set
 * state steps, and the expression functions served by /workflows-meta.
 */

export type CompletionItem = { label: string; insert: string; detail?: string; kind: string; doc?: string }
export type CompletionResult = { from: number; to: number; items: CompletionItem[] }
export type Completer = (text: string, caret: number) => CompletionResult | null

/** A documented value with no sample: shown as its description, has no children. */
export class Hint {
  readonly text: string
  constructor(text: string) {
    this.text = text
  }
}

export type CompletionEnv = {
  /** Values (or Hints) reachable from each root name. */
  roots: Record<string, unknown>
  rootDocs: Record<string, string>
  functions: FunctionDoc[]
  nodes: WorkflowNode[]
  settings: Record<string, unknown>
  /** State paths that Set state steps assign. */
  statePaths: string[]
  /** Steps that can run before the edited one (their outputs exist); null when not known. */
  upstream: string[] | null
}

const FALLBACK_ROOTS: ScopeName[] = [
  { name: "input", description: "What the instance was started with." },
  { name: "state", description: "The instance's memory, written by Set state steps." },
  { name: "settings", description: "This workflow's settings JSON." },
  { name: "subject", description: "{ type, id } the instance runs for." },
  { name: "nodes", description: "Outputs of steps that already ran: nodes.<stepId>." },
  { name: "last", description: "Output of the previous step." },
  { name: "event", description: "Payload of the last event that woke the instance." },
  { name: "instance", description: "{ id, createdAt, workflow, waiting, node } of this instance." },
]

export const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Hint)
export const isExpr = (v: unknown) => typeof v === "string" && (v.startsWith("=") || v.includes("{{"))
const IDENT = /^[A-Za-z_$][\w$]*$/

export function toText(v: unknown): string {
  if (v === undefined || v === null) return ""
  if (typeof v === "string") return v
  return JSON.stringify(v, null, 2)
}

export function preview(v: unknown): string {
  if (v instanceof Hint) return v.text
  if (v === null) return "null"
  if (v === undefined) return ""
  if (Array.isArray(v)) return `list (${v.length})`
  if (typeof v === "object") {
    const k = Object.keys(v)
    return `{ ${k.slice(0, 3).join(", ")}${k.length > 3 ? ", …" : ""} }`
  }
  const s = typeof v === "string" ? JSON.stringify(v) : String(v)
  return s.length > 48 ? `${s.slice(0, 47)}…` : s
}

function kindOf(v: unknown): string {
  if (v instanceof Hint) return "field"
  if (Array.isArray(v)) return "list"
  if (isObj(v)) return "object"
  return typeof v === "string" ? "text" : v === null || v === undefined ? "value" : typeof v
}

/** Walks a dotted path; `missingAt` is the index of the first segment that does not exist. */
export function walk(root: unknown, segs: string[]): { value: unknown; missingAt: number | null } {
  let cur = root
  for (let i = 0; i < segs.length; i++) {
    if (!isObj(cur) || !(segs[i] in cur)) return { value: undefined, missingAt: i }
    cur = cur[segs[i]]
  }
  return { value: cur, missingAt: null }
}

/** Fixed value, or a plain `=settings.a.b` reference resolved against live settings. */
export function resolveRef(v: unknown, settings: Record<string, unknown>): { value: string | null; reason?: string } {
  if (v === undefined || v === null || v === "") return { value: null, reason: "not set" }
  if (typeof v !== "string") return { value: String(v) }
  if (!isExpr(v)) return { value: v }
  const m = /^=\s*settings((?:\.[A-Za-z_$][\w$]*)+)\s*$/.exec(v)
  if (!m) return { value: null, reason: `${v} is only known at run time` }
  const segs = m[1].slice(1).split(".")
  const r = walk(settings, segs)
  if (r.missingAt !== null) return { value: null, reason: `settings.${segs.slice(0, r.missingAt + 1).join(".")} is not in this workflow's settings` }
  if (typeof r.value !== "string" && typeof r.value !== "number") return { value: null, reason: `settings.${segs.join(".")} is not text` }
  return { value: String(r.value) }
}

function setDeep(target: Record<string, unknown>, segs: string[], leaf: unknown) {
  let cur = target
  segs.forEach((s, i) => {
    if (i === segs.length - 1) {
      if (!(s in cur)) cur[s] = leaf
      return
    }
    if (!isObj(cur[s])) cur[s] = {}
    cur = cur[s] as Record<string, unknown>
  })
}

function mergeSample(shape: unknown, sample: unknown): unknown {
  if (isObj(shape) && isObj(sample)) {
    const out: Record<string, unknown> = { ...shape }
    for (const [k, v] of Object.entries(sample)) out[k] = k in shape ? mergeSample(shape[k], v) : v
    return out
  }
  return sample === undefined ? shape : sample
}

function hints(entries: Array<[string, string]>): Record<string, Hint> {
  return Object.fromEntries(entries.map(([k, t]) => [k, new Hint(t)]))
}

/** What a step puts in nodes.<id>, derived from its config and the type's docs. */
function derivedOutput(n: WorkflowNode, all: WorkflowNode[], doc: NodeOutputDoc | undefined, events: Record<string, OutputField[]> | undefined): unknown {
  const c = n.config ?? {}
  if (n.type === "set" && Array.isArray(c.ops)) {
    return hints(c.ops.filter((o): o is { path: string } => isObj(o) && typeof o.path === "string").map((o) => [o.path, `new value of state.${o.path}`]))
  }
  if (n.type === "compute" && isObj(c.value)) return hints(Object.entries(c.value).map(([k, v]) => [k, typeof v === "string" ? v : preview(v)]))
  if (n.type === "agent.run" && isObj(c.schema) && isObj(c.schema.properties)) {
    return hints(Object.entries(c.schema.properties).map(([k, p]) => [k, isObj(p) ? String(p.description ?? p.type ?? "") : ""]))
  }
  if (n.type === "wait.event") {
    const shape = eventPayloadShape(c.event, all, events)
    if (shape) return shape
  }
  if (doc?.fields) return hints(doc.fields.map((f) => [f.name, f.description]))
  return doc?.dynamic ? new Hint(doc.dynamic) : undefined
}

function collectStrings(v: unknown, out: string[]) {
  if (typeof v === "string") out.push(v)
  else if (Array.isArray(v)) for (const x of v) collectStrings(x, out)
  else if (isObj(v)) for (const x of Object.values(v)) collectStrings(x, out)
}

/** Keys a definition reads as input.<key> anywhere in node configs. */
export function inputKeysOf(def: WorkflowDefinition | undefined | null): string[] {
  const strings: string[] = []
  for (const n of def?.nodes ?? []) collectStrings(n.config, strings)
  const keys = new Set<string>()
  for (const s of strings) for (const m of s.matchAll(/(?<![\w$.])input\.([A-Za-z_$][\w$]*)/g)) keys.add(m[1])
  return [...keys].sort()
}

/** What an event's payload holds: the platform's docs plus Emit steps of this workflow raising it. */
export function eventPayloadShape(event: unknown, nodes: WorkflowNode[], docs: Record<string, OutputField[]> | undefined): Record<string, Hint> | undefined {
  if (typeof event !== "string" || !event) return undefined
  const keys: Array<[string, string]> = (docs?.[event] ?? []).map((f) => [f.name, f.description])
  for (const e of nodes) if ((e.type === "emit" || e.type === "raise") && e.config?.event === event && isObj(e.config.payload)) for (const k of Object.keys(e.config.payload)) keys.push([k, `payload from ${e.type} ${e.id}`])
  // agent.<name>: the payload schema an agent.reply step declares for that event, plus name and sessionId.
  const agent = /^agent\.(.+)$/.exec(event)?.[1]
  if (agent) {
    for (const n of nodes) {
      if (n.type !== "agent.reply" || !Array.isArray(n.config?.events)) continue
      const def = (n.config.events as Array<Record<string, unknown>>).find((d) => d?.name === agent)
      const props = isObj(def?.schema) && isObj((def.schema as Record<string, unknown>).properties) ? ((def.schema as Record<string, unknown>).properties as Record<string, unknown>) : {}
      for (const [k, p] of Object.entries(props)) keys.push([k, isObj(p) && typeof p.description === "string" ? p.description : `from the agent (${n.id})`])
      if (def) keys.push(["name", "The agent event's name"], ["sessionId", "Session the agent answered on"])
    }
  }
  return keys.length ? hints(keys) : undefined
}

/** What one trigger starts an instance with. */
function triggerInputShape(t: WorkflowTrigger, nodes: WorkflowNode[], docs: Record<string, OutputField[]> | undefined): unknown {
  const input = t.input
  if (isObj(input)) return hints(Object.entries(input).map(([k, v]) => [k, typeof v === "string" ? v : preview(v)]))
  if (t.type === "event" && (input === undefined || (typeof input === "string" && /^=\s*event\s*$/.test(input)))) return eventPayloadShape(t.event, nodes, docs)
  return undefined
}

/** Steps with a path to `id` (their outputs exist when it runs). */
function upstreamOf(def: WorkflowDefinition | null, id: string): string[] | null {
  if (!def) return null
  const into = new Map<string, string[]>()
  for (const e of def.edges) into.set(e.target, [...(into.get(e.target) ?? []), e.source])
  const seen = new Set<string>()
  const queue = [id]
  while (queue.length) {
    for (const s of into.get(queue.pop()!) ?? []) {
      if (seen.has(s)) continue
      seen.add(s)
      queue.push(s)
    }
  }
  seen.delete(id)
  return [...seen]
}

type EnvBase = { data: WorkflowsMeta | undefined; definition: WorkflowDefinition | null; settings: Record<string, unknown>; simulation: ReturnType<typeof useWorkflowEditor>["simulation"] }

/** The instance-wide roots: input, state, settings, nodes, event... as seen from inside a run. */
function instanceRoots(base: EnvBase, nodes: WorkflowNode[]) {
  const { data, settings, simulation, definition } = base
  const rootList = data?.roots?.length ? data.roots : FALLBACK_ROOTS
  const rootDocs: Record<string, string> = Object.fromEntries(rootList.map((r) => [r.name, r.description]))

  const samples: Record<string, unknown> = {}
  for (const s of simulation?.steps ?? []) if (s.kind !== "error" && s.output !== undefined) samples[s.nodeId] = s.output
  const nodeShapes: Record<string, unknown> = {}
  for (const n of nodes) nodeShapes[n.id] = mergeSample(derivedOutput(n, nodes, data?.outputs?.[n.type], data?.events), samples[n.id])

  const statePaths: string[] = []
  const stateShape: Record<string, unknown> = {}
  for (const n of nodes) {
    if (n.type !== "set" || !Array.isArray(n.config?.ops)) continue
    for (const op of n.config.ops) {
      if (!isObj(op) || typeof op.path !== "string" || !op.path) continue
      statePaths.push(op.path)
      setDeep(stateShape, op.path.split("."), new Hint(`${String(op.op ?? "set")} by ${n.name ?? n.id}`))
    }
  }

  // input: keys the steps read, and what each trigger starts with.
  let input: unknown = inputKeysOf(definition).length ? hints(inputKeysOf(definition).map((k) => [k, `read as input.${k}`])) : undefined
  for (const t of definition?.triggers ?? []) {
    const shape = triggerInputShape(t, nodes, data?.events)
    if (shape) input = isObj(input) ? mergeSample(input, shape) : shape
  }
  // event: payloads of the events this workflow is started, woken or interrupted by.
  let event: Record<string, unknown> | undefined
  const names = [
    ...(definition?.triggers ?? []).filter((t) => t.type === "event").map((t) => t.event),
    ...nodes.filter((n) => n.type === "wait.event").map((n) => n.config?.event),
    ...(definition?.interrupts ?? []).map((i) => i.event),
    // Event handlers: their steps see the handled event's payload as event.*
    ...(definition?.on ?? []).map((h) => h.event),
  ]
  for (const name of new Set(names)) {
    const shape = eventPayloadShape(name, nodes, data?.events)
    if (shape) event = { ...(event ?? {}), ...shape }
  }

  const roots: Record<string, unknown> = {
    input: input ?? new Hint(rootDocs.input ?? ""),
    state: mergeSample(stateShape, simulation?.instance?.state),
    settings,
    subject: hints([["type", "Subject type, e.g. lead"], ["id", "Subject id"]]),
    nodes: nodeShapes,
    last: new Hint(rootDocs.last ?? ""),
    event: event ?? new Hint(rootDocs.event ?? ""),
    instance: hints([["id", "Instance id"], ["createdAt", "ISO start time"], ["workflow", "Workflow slug"], ["waiting", "What it is parked on, or null"], ["node", "Current step id"]]),
  }
  return { roots, rootDocs, rootList, statePaths: [...new Set(statePaths)] }
}

function useEnvBase(): EnvBase {
  const editor = useWorkflowEditor()
  const meta = useWorkflowsMeta()
  return React.useMemo(() => ({ data: meta.data, definition: editor.definition, settings: editor.settings, simulation: editor.simulation }), [meta.data, editor.definition, editor.settings, editor.simulation])
}

/** Builds the completion environment for one field of one node. */
export function useCompletionEnv(node: WorkflowNode | null, nodes: WorkflowNode[], fieldKey?: string): CompletionEnv {
  const base = useEnvBase()
  return React.useMemo(() => {
    const { data, settings } = base
    const { roots, rootDocs, rootList, statePaths } = instanceRoots(base, nodes)

    // Per-field locals (item, result, value, args), with a sample for `item` when items is a plain path.
    for (const l of (node && fieldKey && data?.locals?.[`${node.type}.${fieldKey}`]) || []) {
      rootDocs[l.name] = l.description
      let sample: unknown = new Hint(l.description)
      const items = node?.config?.items
      const m = l.name === "item" && typeof items === "string" ? /^=\s*([A-Za-z_$][\w$]*)((?:\.[A-Za-z_$][\w$]*)*)\s*$/.exec(items) : null
      if (m) {
        const r = walk(roots[m[1]], m[2] ? m[2].slice(1).split(".") : [])
        if (Array.isArray(r.value) && r.value.length) sample = r.value[0]
      }
      roots[l.name] = sample
    }
    for (const r of rootList) if (!(r.name in roots)) roots[r.name] = new Hint(r.description)

    return { roots, rootDocs, functions: data?.functions ?? [], nodes, settings, statePaths, upstream: node ? upstreamOf(base.definition, node.id) : null }
  }, [base, nodes, node, fieldKey])
}

/** Where a workflow-level expression runs; each sees different names (runtime.ts emit, service.ts runTrigger). */
export type ExprScope = { kind: "event"; event?: unknown } | { kind: "schedule" } | { kind: "poll" } | { kind: "webhook" } | { kind: "interrupt"; event?: unknown } | { kind: "instance" }

/** Completion environment for triggers, interrupts and other workflow-level values. */
export function useScopeEnv(scope: ExprScope): CompletionEnv {
  const base = useEnvBase()
  const kind = scope.kind
  const event = "event" in scope ? scope.event : undefined
  return React.useMemo(() => {
    const { data, settings } = base
    const nodes = base.definition?.nodes ?? []
    const all = instanceRoots(base, nodes)
    const payload = eventPayloadShape(event, nodes, data?.events) ?? new Hint("The event's payload")
    let roots: Record<string, unknown>
    const rootDocs: Record<string, string> = { ...all.rootDocs }
    if (kind === "event") roots = { event: payload, settings }
    else if (kind === "schedule") roots = { settings }
    else if (kind === "poll") {
      roots = { settings, result: new Hint("The poll tool's parsed result"), item: new Hint("One entry of the items list") }
      rootDocs.result = "The poll tool's parsed result (in Items)."
      rootDocs.item = "One entry of the items list (in Subject and Input)."
    } else if (kind === "webhook") {
      roots = { settings, body: new Hint("The request's JSON body"), headers: new Hint("Request headers (lower-case names)") }
      rootDocs.body = "The webhook request's JSON body (checked against Payload schema)."
      rootDocs.headers = "The webhook request's headers, lower-case names."
    } else if (kind === "interrupt") roots = { ...all.roots, event: payload }
    else roots = all.roots
    return { roots, rootDocs, functions: data?.functions ?? [], nodes, settings, statePaths: all.statePaths, upstream: kind === "instance" || kind === "interrupt" ? null : [] }
  }, [base, kind, event])
}

// ─── References ──────────────────────────────────────────────────────────────

export type Reference = { path: string; group: string; detail: string; kind: string }

const GROUPS: Record<string, string> = { nodes: "Earlier steps", state: "State", input: "Input", settings: "Settings", event: "Event", subject: "Subject", last: "Previous step", instance: "Instance" }

function joinPath(base: string, seg: string): string {
  return IDENT.test(seg) ? `${base}.${seg}` : `${base}["${seg.replace(/"/g, '\\"')}"]`
}

/** Every value an expression here can point at, flattened for a picker. */
export function referencePaths(env: CompletionEnv, limit = 500): Reference[] {
  const out: Reference[] = []
  const visit = (path: string, v: unknown, group: string, depth: number) => {
    if (out.length >= limit) return
    out.push({ path, group, detail: preview(v), kind: kindOf(v) })
    if (depth >= 4 || !isObj(v)) return
    for (const [k, c] of Object.entries(v)) visit(joinPath(path, k), c, group, depth + 1)
  }
  for (const [root, value] of Object.entries(env.roots)) {
    const group = GROUPS[root] ?? root
    if (root === "nodes" && isObj(value)) {
      const ids = env.upstream ? env.nodes.filter((n) => env.upstream!.includes(n.id)).map((n) => n.id) : Object.keys(value)
      for (const id of ids) {
        const n = env.nodes.find((x) => x.id === id)
        const label = n ? `${n.name ?? n.id} (${n.type})` : id
        visit(joinPath("nodes", id), value[id] ?? new Hint(label), `Step: ${label}`, 1)
      }
      continue
    }
    visit(root, value, group, 0)
  }
  return out
}

// ─── Expression completion ───────────────────────────────────────────────────

function rank(items: CompletionItem[], partial: string): CompletionItem[] {
  const p = partial.toLowerCase()
  const starts = items.filter((i) => i.label.toLowerCase().startsWith(p))
  const has = p ? items.filter((i) => !i.label.toLowerCase().startsWith(p) && i.label.toLowerCase().includes(p)) : []
  return [...starts, ...has].slice(0, 60)
}

/** Whether the text ends inside an unclosed '...' or "..." literal. */
function insideString(before: string): boolean {
  let q: string | null = null
  for (let i = 0; i < before.length; i++) {
    const ch = before[i]
    if (q) {
      if (ch === "\\") i++
      else if (ch === q) q = null
    } else if (ch === '"' || ch === "'") q = ch
  }
  return q !== null
}

/** Completes the expression `expr` at `caret`; positions are shifted by `offset`. */
export function completeExpression(env: CompletionEnv, expr: string, caret: number, offset = 0): CompletionResult | null {
  const before = expr.slice(0, caret)
  if (insideString(before)) return null
  const m = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.?$/.exec(before)
  if (!m) return null
  const prev = before[m.index - 1]
  if (prev === "." || prev === ")" || prev === "]" || (prev && /[\d]/.test(prev))) return null
  const parts = m[0].split(".")
  const partial = parts.pop() ?? ""
  const tail = /^[\w$]*/.exec(expr.slice(caret))?.[0].length ?? 0
  let items: CompletionItem[]
  let from = caret - partial.length
  if (parts.length === 0) {
    if (!partial) return null
    items = [
      ...Object.keys(env.roots).map((name) => ({ label: name, insert: name, kind: "root", detail: env.rootDocs[name] })),
      ...env.functions.map((f) => ({ label: f.name, insert: `${f.name}(`, kind: "function", detail: f.signature, doc: f.description })),
    ]
  } else if (parts.length === 1 && parts[0] === "nodes") {
    items = env.nodes.map((n) => ({
      label: n.id,
      insert: IDENT.test(n.id) ? n.id : `["${n.id}"]`,
      kind: "step",
      detail: `${n.name ?? n.id} · ${n.type}`,
      doc: preview(env.roots.nodes && isObj(env.roots.nodes) ? env.roots.nodes[n.id] : undefined),
    }))
  } else {
    const parent = walk(env.roots[parts[0]], parts.slice(1)).value
    if (!isObj(parent)) return null
    items = Object.entries(parent).map(([k, v]) => ({ label: k, insert: IDENT.test(k) ? k : `["${k.replace(/"/g, '\\"')}"]`, kind: kindOf(v), detail: preview(v) }))
  }
  items = rank(items, partial)
  if (!items.length) return null
  if (items.length === 1 && items[0].insert === partial) return null
  // A bracketed key (e.g. ["my-step"]) replaces the dot, so the others re-insert it.
  if (parts.length > 0 && items.some((i) => i.insert.startsWith("["))) {
    from -= 1
    items = items.map((i) => (i.insert.startsWith("[") ? i : { ...i, insert: `.${i.insert}` }))
  }
  return { from: offset + from, to: offset + caret + tail, items }
}

/** Completes `{{ ... }}` templates inside plain text. */
export function completeTemplate(env: CompletionEnv, text: string, caret: number, offset = 0): CompletionResult | null {
  const before = text.slice(0, caret)
  const open = before.lastIndexOf("{{")
  if (open < 0 || before.lastIndexOf("}}") > open) return null
  return completeExpression(env, text.slice(open + 2), caret - open - 2, offset + open + 2)
}

// ─── JSON completion ─────────────────────────────────────────────────────────

type JsonCaret =
  | { where: "key"; path: string[]; start: number; end: number; present: string[] }
  | { where: "value"; path: string[]; key: string | null; start: number; end: number; content: string }
  | null

/** Finds the string the caret is in, and whether it is an object key or a value. */
function locateJsonString(text: string, caret: number): JsonCaret {
  type Frame = { kind: "obj" | "arr"; self: string; key: string | null; expectKey: boolean; keys: string[] }
  const stack: Frame[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"') {
      const start = i
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1
      const top = stack[stack.length - 1]
      const isKey = !!top && top.kind === "obj" && top.expectKey
      if (caret > start && caret <= j) {
        const path = stack.slice(1).map((f) => f.self)
        if (isKey) return { where: "key", path, start: start + 1, end: Math.min(j, text.length), present: top.keys }
        const key = top?.kind === "obj" ? top.key : null
        return { where: "value", path, key, start: start + 1, end: Math.min(j, text.length), content: text.slice(start + 1, caret) }
      }
      const raw = text.slice(start + 1, j)
      if (isKey && top) {
        top.key = raw
        top.keys.push(raw)
      }
      i = j + 1
      continue
    }
    if (i >= caret && ch !== '"') break
    const top = stack[stack.length - 1]
    if (ch === "{" || ch === "[") stack.push({ kind: ch === "{" ? "obj" : "arr", self: top ? (top.kind === "arr" ? "[]" : (top.key ?? "")) : "", key: null, expectKey: ch === "{", keys: [] })
    else if (ch === "}" || ch === "]") stack.pop()
    else if (top && ch === ",") top.expectKey = top.kind === "obj"
    else if (top && ch === ":") top.expectKey = false
    i++
  }
  return null
}

export function schemaAt(schema: JsonSchema | undefined, path: string[]): JsonSchema | undefined {
  let cur = schema
  for (const seg of path) {
    if (!cur) return undefined
    cur = seg === "[]" ? cur.items : cur.properties?.[seg]
  }
  return cur
}

export type JsonCompleteOptions = {
  schema?: JsonSchema
  /** Extra value suggestions for a string under `key` at `path`. */
  values?: (path: string[], key: string | null) => CompletionItem[]
}

/** Completer for JSON editors: `=` expressions in strings, templates, schema keys and enum values. */
export function jsonCompleter(env: CompletionEnv, opts: JsonCompleteOptions = {}): Completer {
  return (text, caret) => {
    const lead = text.search(/\S/)
    if (lead >= 0 && text[lead] === "=") return completeExpression(env, text.slice(lead + 1), caret - lead - 1, lead + 1)
    const at = locateJsonString(text, caret)
    if (!at) return null
    if (at.where === "key") {
      const s = schemaAt(opts.schema, at.path)
      if (!s?.properties) return null
      const partial = text.slice(at.start, caret)
      const required = new Set(s.required ?? [])
      const items = Object.entries(s.properties)
        .filter(([k]) => !at.present.includes(k) || k === partial)
        .map(([k, p]) => ({ label: k, insert: k, kind: required.has(k) ? "required" : "key", detail: [p.title, schemaType(p), p.default !== undefined ? `default ${JSON.stringify(p.default)}` : "", p.description].filter(Boolean).join(" · ") }))
      const ranked = rank(items, partial)
      return ranked.length ? { from: at.start, to: at.end, items: ranked } : null
    }
    if (at.content.startsWith("=")) return completeExpression(env, text.slice(at.start + 1, at.end), caret - at.start - 1, at.start + 1)
    const tpl = completeTemplate(env, text.slice(at.start, at.end), caret - at.start, at.start)
    if (tpl) return tpl
    const parent = schemaAt(opts.schema, at.path)
    const prop = at.key ? parent?.properties?.[at.key] : parent
    const items: CompletionItem[] = [
      ...(prop?.enum ?? []).filter((e): e is string => typeof e === "string").map((e) => ({ label: e, insert: e, kind: "enum" })),
      ...(opts.values?.(at.path, at.key) ?? []),
    ]
    const ranked = rank(items, at.content)
    return ranked.length ? { from: at.start, to: at.end, items: ranked } : null
  }
}

export function schemaType(s: JsonSchema | undefined): string {
  if (!s) return ""
  if (s.enum) return "enum"
  // A list of every type is "any value": no single editor fits, so the form offers a kind picker.
  if (Array.isArray(s.type) && s.type.filter((x) => x !== "null").length > 1) return ""
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== "null") : s.type
  return t ?? (s.properties ? "object" : "")
}

// ─── Lint ────────────────────────────────────────────────────────────────────

const STRINGS = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g

/** Unknown functions and settings paths in one expression (without the leading =). */
export function lintExpression(env: CompletionEnv, expr: string): string[] {
  const out: string[] = []
  const code = expr.replace(STRINGS, (m) => " ".repeat(m.length))
  if (env.functions.length) {
    const known = new Set(env.functions.map((f) => f.name))
    for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) if (!known.has(m[1])) out.push(`Unknown function ${m[1]}()`)
  }
  for (const m of code.matchAll(/(?<![\w$.])settings((?:\.[A-Za-z_$][\w$]*)+)/g)) {
    const segs = m[1].slice(1).split(".")
    const r = walk(env.settings, segs)
    if (r.missingAt !== null) out.push(`settings.${segs.slice(0, r.missingAt + 1).join(".")} is not in this workflow's settings`)
  }
  return out
}

/** Lints every expression in a field value (strings starting with =, and {{ }} templates). */
export function lintValue(env: CompletionEnv, value: unknown): string[] {
  const out: string[] = []
  const visit = (v: unknown) => {
    if (typeof v === "string") {
      if (v.startsWith("=")) out.push(...lintExpression(env, v.slice(1)))
      else for (const m of v.matchAll(/\{\{([\s\S]*?)\}\}/g)) out.push(...lintExpression(env, m[1]))
    } else if (Array.isArray(v)) v.forEach(visit)
    else if (isObj(v)) Object.values(v).forEach(visit)
  }
  visit(value)
  return [...new Set(out)]
}

/** A starting value for a schema property, for "Fill from schema". */
export function defaultFor(s: JsonSchema | undefined): unknown {
  if (!s) return ""
  if (s.default !== undefined) return s.default
  if (s.enum?.length) return s.enum[0]
  switch (schemaType(s)) {
    case "number":
    case "integer":
      return 0
    case "boolean":
      return false
    case "object":
      return {}
    case "array":
      return []
    default:
      return ""
  }
}

/** Structural problems in a JSON schema meant for structured output. */
export function validateJsonSchema(v: unknown): string[] {
  if (v === undefined || v === null || isExpr(v)) return []
  if (!isObj(v)) return ["The schema must be a JSON object."]
  const out: string[] = []
  const check = (s: Record<string, unknown>, where: string) => {
    const t = s.type
    const types = ["object", "array", "string", "number", "integer", "boolean", "null"]
    if (t !== undefined && !(typeof t === "string" ? types.includes(t) : Array.isArray(t) && t.every((x) => types.includes(String(x))))) out.push(`${where}: unknown type ${JSON.stringify(t)}`)
    if (t === undefined && !s.enum && !s.properties && !s.anyOf && !s.oneOf) out.push(`${where}: missing "type"`)
    if (s.properties !== undefined) {
      if (!isObj(s.properties)) out.push(`${where}: "properties" must be an object`)
      else for (const [k, p] of Object.entries(s.properties)) {
        if (isObj(p)) check(p, `${where}.${k}`)
        else out.push(`${where}.${k}: must be a schema object`)
      }
    }
    if (s.required !== undefined) {
      if (!Array.isArray(s.required)) out.push(`${where}: "required" must be a list`)
      else for (const r of s.required) if (!isObj(s.properties) || !(String(r) in s.properties)) out.push(`${where}: required "${String(r)}" is not in properties`)
    }
    if (t === "array" && s.items !== undefined) {
      if (isObj(s.items)) check(s.items, `${where}[]`)
      else out.push(`${where}: "items" must be a schema object`)
    }
  }
  check(v, "schema")
  if (v.type !== undefined && v.type !== "object") out.push('Structured output expects the root "type": "object".')
  return out
}
