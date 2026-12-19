/* A signal read top to bottom, as a person would say it: each trigger, then the
   steps it reaches in order, every branch named and indented under the step
   that makes it, and a loop said as "back to step N" instead of drawn. The
   canvas shows the shape; this shows the story, and it is what a forty-step
   flow needs before anybody can review it.

   Pure: the same definition gives the same lines, so `outline.check.mjs` runs
   it without a browser. Sentences come from readable.ts, so a step reads here
   exactly as it does on its card. */
import { nodePorts } from "./node-meta"
import { readableEvent, readableExpr, readableStep, readableTrigger } from "./readable"
import { sectionsOf, type SectionInfo } from "./structure"
import type { NodeTypeInfo, WorkflowDefinition, WorkflowEdge, WorkflowNode } from "./workflows-api"

export type OutlineLine =
  /** What starts runs, or what breaks into one. */
  | { kind: "trigger" | "interrupt" | "handler"; depth: number; id: string; title: string; text: string }
  /** A step, numbered in reading order. */
  | { kind: "step"; depth: number; nodeId: string; number: number; title: string; text: string; notes: string; type: string }
  /** One way out of the step above: the port's name, and what the link says. */
  | { kind: "branch"; depth: number; nodeId: string; port: string; label: string; error: boolean }
  /** The flow continues at a step already listed (a loop back, or two branches meeting). */
  | { kind: "jump"; depth: number; nodeId: string; number: number; title: string; back: boolean }
  /** Ways out that lead nowhere: the run ends there. `ports` names them, empty for a step's one plain exit. */
  | { kind: "stop"; depth: number; nodeId: string; ports: string[] }

const portName = (label: string | undefined, id: string) => (label ?? id).replace(/_/g, " ")

/**
 * The outline of a definition. Steps are numbered the first time the walk
 * reaches them, depth first, each step's ways out in the order its card draws
 * them. Steps only an interrupt reaches are listed under that interrupt; steps
 * nothing reaches come last, under no heading, so nothing is ever left out.
 */
export function buildOutline(definition: WorkflowDefinition, nodeInfo: Map<string, NodeTypeInfo>): OutlineLine[] {
  const lines: OutlineLine[] = []
  const nodes = new Map(definition.nodes.filter((n) => n.type !== "note").map((n) => [n.id, n]))
  const out = new Map<string, WorkflowEdge[]>()
  for (const e of definition.edges) out.set(e.source, [...(out.get(e.source) ?? []), e])
  const numbers = new Map<string, number>()
  const open = new Set<string>()
  const titleOf = (n: WorkflowNode) => n.name || nodeInfo.get(n.type)?.label || n.id

  const walk = (startId: string, depth: number) => {
    // Every step of this chain stays on the path until the chain ends: a link from its tail to its head is a loop.
    const chain: string[] = []
    try {
      follow(startId, depth, chain)
    } finally {
      for (const id of chain) open.delete(id)
    }
  }
  const follow = (startId: string, depth: number, chain: string[]) => {
    let id: string | null = startId
    // A chain of single-exit steps stays at one depth; only a real branch indents.
    while (id) {
      const node = nodes.get(id)
      if (!node) return
      const seen = numbers.get(id)
      if (seen !== undefined) {
        lines.push({ kind: "jump", depth, nodeId: id, number: seen, title: titleOf(node), back: open.has(id) })
        return
      }
      const info = nodeInfo.get(node.type)
      numbers.set(id, numbers.size + 1)
      open.add(id)
      chain.push(id)
      lines.push({ kind: "step", depth, nodeId: id, number: numbers.size, title: titleOf(node), text: readableStep(node, info) ?? "", notes: node.notes?.trim() ?? "", type: info?.label ?? node.type })
      const edges = out.get(id) ?? []
      const ports = nodePorts(node, info)
      // Ports the card draws, then any link from a port it does not (an "else", an error path).
      const ways = [
        ...ports.map((p) => ({ port: p.id, label: p.label, edge: edges.find((e) => (e.sourcePort ?? "out") === p.id) })),
        ...edges.filter((e) => !ports.some((p) => p.id === (e.sourcePort ?? "out"))).map((e) => ({ port: e.sourcePort ?? "out", label: undefined as string | undefined, edge: e })),
      ]
      const linked = ways.filter((w) => w.edge)
      // An unlinked error path fails the run, as every step's does: saying so on each would bury the rest.
      const loose = ways.filter((w) => !w.edge && w.port !== "error")
      const said = (way: (typeof ways)[number]) => (way.edge?.label ? (way.port === "out" ? way.edge.label : `${portName(way.label, way.port)}: ${way.edge.label}`) : portName(way.label, way.port))
      if (loose.length > 0 && (linked.length > 0 || ports.length > 0)) {
        lines.push({ kind: "stop", depth: depth + 1, nodeId: id, ports: loose.length === 1 && loose[0].port === "out" ? [] : loose.map((w) => portName(w.label, w.port)) })
      }
      if (linked.length === 1) {
        // One way on: the next step follows at the same depth, named only when the way has a name.
        const only = linked[0]
        if (only.edge!.label || only.port !== "out") lines.push({ kind: "branch", depth: depth + 1, nodeId: id, port: only.port, label: said(only), error: only.port === "error" })
        const next: string = only.edge!.target
        id = next
        continue
      }
      for (const way of linked) {
        lines.push({ kind: "branch", depth: depth + 1, nodeId: id, port: way.port, label: said(way), error: way.port === "error" })
        walk(way.edge!.target, depth + 2)
      }
      return
    }
  }

  const targets = new Set(definition.edges.map((e) => e.target))
  const firstStep = definition.nodes.find((n) => n.type !== "note" && !targets.has(n.id))?.id ?? definition.nodes.find((n) => n.type !== "note")?.id ?? null
  for (const trigger of definition.triggers) {
    const kind = trigger.type === "manual" ? "Started by hand" : trigger.type === "webhook" ? "Webhook" : trigger.type === "event" ? "Event" : trigger.type === "schedule" ? "Schedule" : "Poll"
    lines.push({ kind: "trigger", depth: 0, id: trigger.id, title: kind, text: readableTrigger(trigger) ?? "" })
    const entry = trigger.entry ?? firstStep
    if (entry) walk(entry, 1)
  }
  if (definition.triggers.length === 0 && firstStep) walk(firstStep, 0)

  for (const interrupt of definition.interrupts ?? []) {
    const event = readableEvent(interrupt.event) ?? `"${interrupt.event}"`
    const when = readableExpr(interrupt.when)
    const target = interrupt.goto ? nodes.get(interrupt.goto) : undefined
    const does = interrupt.action === "cancel" ? "the run is cancelled, wherever it is" : `the run jumps to ${target ? titleOf(target) : interrupt.goto}, wherever it is`
    lines.push({ kind: "interrupt", depth: 0, id: interrupt.id, title: "Interrupt", text: `When ${event} arrives${when ? `, only if ${when}` : interrupt.when ? ` (${interrupt.when})` : ""}: ${does}` })
    if (interrupt.action === "goto" && interrupt.goto) walk(interrupt.goto, 1)
  }
  for (const handler of definition.on ?? []) {
    const event = readableEvent(handler.event) ?? `"${handler.event}"`
    const steps = handler.steps.map((s) => s.name || nodeInfo.get(s.type)?.label || s.id).join(", then ")
    lines.push({ kind: "handler", depth: 0, id: handler.id, title: "Handler", text: `When ${event} arrives the run stays where it is and does: ${steps}` })
  }
  // Anything no trigger or interrupt reaches is still part of the draft.
  for (const id of nodes.keys()) if (!numbers.has(id)) walk(id, 0)
  return lines
}

/** One heading of a grouped outline and the lines under it. */
export type OutlineGroup = {
  id: string
  /** `starts`: the triggers; `section`: one of the signal's sections; `steps`: steps in none; `events`: interrupts and handlers. */
  kind: "starts" | "section" | "steps" | "events"
  title: string
  section: SectionInfo | null
  lines: OutlineLine[]
}

/**
 * The outline under its sections: what starts the signal, each section in the
 * order the signal lists them, the steps in none, then the events. The lines
 * and their numbers are buildOutline's, untouched: a step is still the Nth the
 * walk reached, so a section reads 2, 3, 7 when the flow leaves and comes back.
 * Each line goes where its step is: a branch, a stop and a jump stay under the
 * step that makes them, a jump after a trigger under the trigger. Each group's
 * depths start from its own shallowest line, so it is not indented by the
 * steps that lie above it in another section. Null when the signal has no
 * sections: the plain outline is the whole story then.
 */
export function groupOutline(lines: OutlineLine[], definition: Pick<WorkflowDefinition, "nodes" | "sections">): OutlineGroup[] | null {
  const sections = sectionsOf(definition)
  if (sections.length === 0) return null
  const known = new Set(sections.map((s) => s.id))
  const sectionOf = new Map(definition.nodes.map((n) => [n.id, n.section !== undefined && known.has(n.section) ? `section:${n.section}` : "steps"]))
  const groupOf = (nodeId: string) => sectionOf.get(nodeId) ?? "steps"
  const buckets = new Map<string, OutlineLine[]>()
  let current = "starts"
  for (const line of lines) {
    switch (line.kind) {
      case "trigger":
        current = "starts"
        break
      case "interrupt":
      case "handler":
        current = "events"
        break
      case "step":
      case "branch":
      case "stop":
        current = groupOf(line.nodeId)
        break
      case "jump":
        // Continues the line above it, whichever group that is: its own node is where it points, not where it sits.
        break
    }
    buckets.set(current, [...(buckets.get(current) ?? []), line])
  }
  const group = (id: string, kind: OutlineGroup["kind"], title: string, section: SectionInfo | null): OutlineGroup[] => {
    const own = buckets.get(id)
    if (!own?.length) return []
    const base = Math.min(...own.map((l) => l.depth))
    return [{ id, kind, title, section, lines: own.map((l) => ({ ...l, depth: l.depth - base })) }]
  }
  return [
    ...group("starts", "starts", "Starts", null),
    ...sections.flatMap((s) => group(`section:${s.id}`, "section", s.title, s)),
    ...group("steps", "steps", "No section", null),
    ...group("events", "events", "Events", null),
  ]
}

/** What a "stop" line says: a plain exit that leads nowhere, or the named ways out nobody connected. */
export function stopText(ports: string[]): string {
  return ports.length === 0 ? "the run ends here" : `not connected: ${ports.join(", ")} - the run ends there`
}

/** The outline as plain text, for copying into a review or a document. */
export function outlineText(lines: OutlineLine[]): string {
  return lines
    .map((line) => {
      const pad = "  ".repeat(line.depth)
      switch (line.kind) {
        case "trigger":
        case "interrupt":
        case "handler":
          return `${pad}${line.title}: ${line.text}`
        case "step":
          return `${pad}${line.number}. ${line.title}${line.text ? ` - ${line.text}` : ""}${line.notes ? `\n${pad}   ${line.notes}` : ""}`
        case "branch":
          return `${pad}${line.label}:`
        case "jump":
          return `${pad}${line.back ? "back to" : "continue at"} ${line.number}. ${line.title}`
        case "stop":
          return `${pad}(${stopText(line.ports)})`
      }
    })
    .join("\n")
}
