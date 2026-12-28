import type { EditOp, QuickStepInput, WorkflowDefinition, WorkflowEdge, WorkflowNode } from "./workflows-api"

/** JSON with object keys sorted, so equal values compare equal whatever order their keys were set in. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`
  }
  return JSON.stringify(value ?? null)
}

/** What the engine runs, without editor-only fields (positions, routed paths, edge ids, layout). */
function semantic(definition: WorkflowDefinition, settings: Record<string, unknown>): string {
  const nodes = definition.nodes.map((n) => ({ ...n, position: undefined })).sort((a, b) => (a.id < b.id ? -1 : 1))
  const edges = definition.edges.map((e) => `${e.source}.${e.sourcePort ?? "out"}->${e.target}`).sort()
  const triggers = definition.triggers.map((t) => ({ ...t, position: undefined, route: undefined }))
  const on = (definition.on ?? []).map((h) => ({ ...h, position: undefined }))
  const interrupts = (definition.interrupts ?? []).map((i) => ({ ...i, position: undefined }))
  const { onFailure, maxAgeDays, settingsSchema } = definition
  return stable({ nodes, edges, triggers, interrupts, on, onFailure, maxAgeDays, settingsSchema: settingsSchema ?? undefined, settings })
}

function quickStep(s: QuickStepInput): WorkflowNode {
  const step: WorkflowNode = { id: s.id, type: s.type, config: s.config ?? {} }
  if (s.name) step.name = s.name
  if (s.notes) step.notes = s.notes
  return step
}

function mergeKeys(target: Record<string, unknown>, patch: Record<string, unknown>) {
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete target[key]
    else target[key] = value
  }
}

/**
 * Whether a proposal's ops are already reflected in the draft: replays them the way
 * ai-agent-server/src/workflows/edits.ts applies them and checks nothing would change.
 * An op whose target is gone (a step to update or connect) means the change is not there.
 */
export function proposalOnCanvas(definition: WorkflowDefinition, settings: Record<string, unknown>, ops: EditOp[]): boolean {
  const def: WorkflowDefinition = structuredClone(definition)
  let next: Record<string, unknown> = structuredClone(settings ?? {})
  const find = (id: string) => def.nodes.find((n) => n.id === id)

  for (const op of ops) {
    switch (op.op) {
      case "add_node": {
        const added: WorkflowNode = { id: op.node.id, type: op.node.type, config: op.node.config ?? {} }
        if (op.node.name) added.name = op.node.name
        if (op.node.notes) added.notes = op.node.notes
        if (op.node.onError) added.onError = op.node.onError
        if (op.node.retry) added.retry = op.node.retry
        // A step with this id already there counts only if it still matches what was added.
        const existing = find(added.id)
        def.nodes = existing ? def.nodes.map((n) => (n === existing ? { ...added, position: n.position } : n)) : [...def.nodes, added]
        break
      }
      case "update_node": {
        const target = find(op.id)
        if (!target) return false
        if (op.name !== undefined) target.name = op.name || undefined
        if (op.config) {
          if (op.replaceConfig) target.config = { ...op.config }
          else mergeKeys((target.config ??= {}), op.config)
        }
        if (op.notes !== undefined) {
          if (op.notes === null) delete target.notes
          else target.notes = op.notes
        }
        if (op.onError !== undefined) target.onError = op.onError
        if (op.retry !== undefined) {
          if (op.retry === null) delete target.retry
          else target.retry = op.retry
        }
        break
      }
      case "remove_node":
        def.nodes = def.nodes.filter((n) => n.id !== op.id)
        def.edges = def.edges.filter((e) => e.source !== op.id && e.target !== op.id)
        break
      case "connect": {
        if (!find(op.from) || !find(op.to)) return false
        const port = op.port ?? "out"
        const edge: WorkflowEdge = { id: "", source: op.from, target: op.to }
        if (port !== "out") edge.sourcePort = port
        def.edges = [...def.edges.filter((e) => !(e.source === op.from && (e.sourcePort ?? "out") === port)), edge]
        break
      }
      case "disconnect": {
        const port = op.port ?? "out"
        def.edges = def.edges.filter((e) => !(e.source === op.from && (e.sourcePort ?? "out") === port))
        break
      }
      case "set_triggers":
        def.triggers = op.triggers as WorkflowDefinition["triggers"]
        break
      case "set_interrupts":
        def.interrupts = op.interrupts as WorkflowDefinition["interrupts"]
        break
      case "set_handler": {
        const handler = { id: op.handler.id, event: op.handler.event, steps: op.handler.steps.map(quickStep), ...(op.handler.when ? { when: op.handler.when } : {}) }
        const list = def.on ?? []
        def.on = list.some((h) => h.id === handler.id) ? list.map((h) => (h.id === handler.id ? handler : h)) : [...list, handler]
        break
      }
      case "remove_handler":
        def.on = (def.on ?? []).filter((h) => h.id !== op.id)
        if (def.on.length === 0) delete def.on
        break
      case "set_on_failure":
        def.onFailure = op.steps.length ? op.steps.map(quickStep) : undefined
        break
      case "set_options":
        if (op.maxAgeDays !== undefined) def.maxAgeDays = op.maxAgeDays === null ? undefined : Math.floor(op.maxAgeDays)
        if (op.settingsSchema !== undefined) def.settingsSchema = op.settingsSchema && Object.keys(op.settingsSchema).length ? op.settingsSchema : undefined
        break
      case "set_settings":
        if (op.replace) next = Object.fromEntries(Object.entries(op.settings).filter(([, v]) => v !== null))
        else mergeKeys(next, op.settings)
        break
    }
  }
  return semantic(def, next) === semantic(definition, settings ?? {})
}
