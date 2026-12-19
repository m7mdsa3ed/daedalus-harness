import { ClockIcon, MousePointerClickIcon, RefreshCwIcon, WebhookIcon, ZapIcon, type LucideIcon } from "lucide-react"
import { branchAnchor, branchSlots, branchStripHeight } from "./branch-layout"
import { readableExpr, readableStep, readableTrigger, valueLabel } from "./readable"
import type { LayoutDirection, NodeTypeInfo, PortDef, StepGuide, WorkflowDefinition, WorkflowEventHandler, WorkflowInterrupt, WorkflowNode, WorkflowTrigger } from "./workflows-api"

export const NODE_W = 232
/* The header: the kind pill on its own row, then the title and the summary,
   both wrapped in full (nothing is truncated), so its height is measured. */
export const HEAD_PAD = 10
export const PILL_H = 18
export const PILL_GAP = 6
export const TITLE_FONT_PX = 13
export const TITLE_LINE_H = 17
export const SUMMARY_FONT_PX = 10.5
export const SUMMARY_LINE_H = 14
export const SUMMARY_GAP = 2
/** A card's summary (an Agent turn's instruction, say) shows at most this many lines, then a "See more" row. */
export const SUMMARY_MAX_LINES = 3
/** Where every left/right handle sits, from the card's top: the middle of the title's first line. */
export const ANCHOR_Y = HEAD_PAD + PILL_H + PILL_GAP + TITLE_LINE_H / 2
/** The shortest header: one line of title and one of summary. */
export const HEADER_H = HEAD_PAD * 2 + PILL_H + PILL_GAP + TITLE_LINE_H + SUMMARY_GAP + SUMMARY_LINE_H

/** The step's description (node.notes) under the header: at most DESC_MAX_LINES lines, then a "See more" row. */
export const DESC_MAX_LINES = 3
export const DESC_LINE_H = 15
export const DESC_FONT_PX = 11.5
export const DESC_PAD_B = 8
/** The card's facts row: the step's kind and its badges (writes, retries, on error). */
export const FACTS_H = 26
/** A decision table's rows on its card (.wf-node-rules): one line each, at most RULES_MAX lines, between RULES_PAD_Y insets and a 1px top rule. */
export const RULE_ROW_H = 16
export const RULES_PAD_Y = 5
export const RULES_MAX = 8
/** Text width inside the card: NODE_W minus 2px of border and px-3 on each side. */
export const TEXT_W = NODE_W - 2 - 24

type Face = "desc" | "title" | "mono" | "prose"
const FACE: Record<Face, { px: number; weight: number; mono: boolean }> = {
  desc: { px: DESC_FONT_PX, weight: 400, mono: false },
  /** A summary said in words (readable.ts) rather than the raw config. */
  prose: { px: SUMMARY_FONT_PX, weight: 400, mono: false },
  title: { px: TITLE_FONT_PX, weight: 600, mono: false },
  mono: { px: SUMMARY_FONT_PX, weight: 400, mono: true },
}
let measureCtx: CanvasRenderingContext2D | null | undefined
const lineCache = new Map<string, number>()

/** Width of a string in one of the card's faces; a character estimate where there is no canvas (scripts). */
function textWidth(s: string, face: Face): number {
  if (measureCtx === undefined) measureCtx = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d")
  const { px, weight, mono } = FACE[face]
  if (!measureCtx) return s.length * px * (mono ? 0.62 : 0.55)
  const css = getComputedStyle(document.body)
  const family = mono ? css.getPropertyValue("--font-mono").trim() || "ui-monospace, SFMono-Regular, Menlo, monospace" : css.fontFamily || "sans-serif"
  measureCtx.font = `${weight} ${px}px ${family}`
  return measureCtx.measureText(s).width
}

/** Lines a text wraps to at a width, word by word like the card (a word longer than the line breaks anywhere); 0 when empty. */
export function wrapLines(text: string | null | undefined, face: Face = "desc", width = TEXT_W): number {
  const s = text?.trim().replace(/\s+/g, " ")
  if (!s) return 0
  const key = `${face}:${width}:${s}`
  const hit = lineCache.get(key)
  if (hit !== undefined) return hit
  let lines = 1
  let used = 0
  const space = textWidth(" ", face)
  for (const word of s.split(" ")) {
    const w = textWidth(word, face)
    const next = used ? used + space + w : w
    if (next <= width) used = next
    else if (!used) {
      // overflow-wrap: anywhere splits the word itself.
      lines += Math.ceil(w / width) - 1
      used = w % width
    } else {
      lines++
      used = Math.min(w, width)
      if (w > width) {
        lines += Math.ceil(w / width) - 1
        used = w % width
      }
    }
  }
  lineCache.set(key, lines)
  return lines
}

/** Lines the description wraps to, in full; 0 when empty. */
export function descriptionLines(text: string | undefined, width = TEXT_W): number {
  return wrapLines(text, "desc", width)
}

/** Height a description of this many lines adds to a card: clamped to DESC_MAX_LINES plus the "See more" row. */
export function descriptionBlockHeight(lines: number): number {
  if (!lines) return 0
  const shown = lines > DESC_MAX_LINES ? DESC_MAX_LINES + 1 : lines
  return shown * DESC_LINE_H + DESC_PAD_B
}

/** Height of a header whose title and summary wrap in full at a width. */
export function headHeight(title: string, summary: string | null | undefined, width = TEXT_W, prose = false): number {
  const t = Math.max(1, wrapLines(title, "title", width))
  const raw = wrapLines(summary, prose ? "prose" : "mono", width)
  const s = raw > SUMMARY_MAX_LINES ? SUMMARY_MAX_LINES + 1 : raw
  return HEAD_PAD * 2 + PILL_H + PILL_GAP + t * TITLE_LINE_H + (s ? SUMMARY_GAP + s * SUMMARY_LINE_H : 0)
}

/** Height the description block adds to a card. */
export function descriptionHeight(node: WorkflowNode): number {
  return descriptionBlockHeight(node.type === "note" ? 0 : descriptionLines(node.notes))
}

/** Everything a card shows between its header and its ports: the description, a decision table's rows, then the facts row. */
export function bodyHeight(node: WorkflowNode, info: NodeTypeInfo | undefined): number {
  if (node.type === "note") return 0
  // The facts row is drawn only when the step has facts: an empty reserved band was dead space.
  return descriptionHeight(node) + rulesHeight(node) + (nodeFacts(node, info).length > 0 ? FACTS_H : 0)
}

export type RuleRow = { label: string; port: string }

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

/** A row's cells in short when it has no label: "stage beginning, callback busy/didnt_ring". */
function cellsText(when: unknown): string {
  if (!isRecord(when)) return ""
  const cell = (v: unknown) => (Array.isArray(v) ? v.map(String).join("/") : typeof v === "string" ? v.replace(/^=/, "") : JSON.stringify(v))
  return Object.entries(when)
    .filter(([, v]) => v !== undefined && !(typeof v === "string" && ["", "*", "-"].includes(v.trim())))
    .map(([k, v]) => `${k} ${cell(v)}`)
    .join(", ")
}

/** The rows a decision step draws on its card (label -> port); past RULES_MAX the last line says how many more. */
export function ruleRows(node: WorkflowNode): { rows: RuleRow[]; more: number } {
  if (node.type !== "decision") return { rows: [], more: 0 }
  const rules = Array.isArray(node.config?.rules) ? node.config.rules.filter(isRecord) : []
  const all = rules.map((r, i) => ({
    label: typeof r.label === "string" && r.label.trim() ? r.label.trim() : cellsText(r.when) || `Row ${i + 1}`,
    port: typeof r.port === "string" ? r.port : "",
  }))
  if (all.length <= RULES_MAX) return { rows: all, more: 0 }
  return { rows: all.slice(0, RULES_MAX - 1), more: all.length - (RULES_MAX - 1) }
}

/** Height of a decision table's rows block; 0 for every other step. */
export function rulesHeight(node: WorkflowNode): number {
  const { rows, more } = ruleRows(node)
  const lines = rows.length + (more ? 1 : 0)
  return lines ? 1 + RULES_PAD_Y * 2 + lines * RULE_ROW_H : 0
}

/** A step card's header height: its title and summary, as WfNode draws them. */
export function stepHeadHeight(node: WorkflowNode, info: NodeTypeInfo | undefined): number {
  return headHeight(node.name || info?.label || node.type, nodeSummary(node, info) ?? info?.label ?? node.type, TEXT_W, readableStep(node, info) !== null)
}

export type CardFact = { label: string; tone?: "write" | "warn" | "muted" }

/** The badges on a step card: what it touches and how it fails, read off its config. */
export function nodeFacts(node: WorkflowNode, info: NodeTypeInfo | undefined): CardFact[] {
  const out: CardFact[] = []
  const writes = info?.effects === "write" || node.config?.sideEffect === true
  if (writes) out.push({ label: "writes", tone: "write" })
  else if (info?.effects === "read") out.push({ label: "reads", tone: "muted" })
  if (node.retry && node.retry.max > 0) out.push({ label: `retry x${node.retry.max}`, tone: "muted" })
  if (node.onError === "continue") out.push({ label: "continues on error", tone: "warn" })
  if (typeof node.config?.timeoutMinutes === "number") out.push({ label: `${node.config.timeoutMinutes}m timeout`, tone: "muted" })
  return out
}

export function directionOf(def: WorkflowDefinition): LayoutDirection {
  return def.layout?.direction ?? "right"
}

/** True when a node draws one plain output (no labelled ports). */
export function singleOut(ports: PortDef[]): boolean {
  return ports.length === 1 && ports[0].id === "out"
}

/** Shown while a step's icon loads, and for types that name none (StepIcon draws the type's ui.icon). */
export const FALLBACK_ICON = ClockIcon

export const CATEGORY_LABEL: Record<NodeTypeInfo["category"], string> = {
  flow: "Flow",
  data: "Data",
  time: "Time",
  ai: "AI & calls",
  integration: "Integrations",
  people: "People",
}

export const CATEGORY_ORDER: NodeTypeInfo["category"][] = ["ai", "integration", "flow", "time", "data", "people"]

/** Ports of a node: static from its type, or computed from its config by the type's ui.ports rule (switch cases, task outcomes). */
export function nodePorts(node: WorkflowNode, info: NodeTypeInfo | undefined): PortDef[] {
  if (!info) return [{ id: "out" }]
  const base: PortDef[] = info.ports !== "dynamic" ? info.ports : dynamicPorts(node.config ?? {}, info.ui?.ports)
  if (node.onError === "continue" && !base.some((p) => p.id === "error")) return [...base, { id: "error", label: "error" }]
  return base
}

function dynamicPorts(config: Record<string, unknown>, rule: NonNullable<NodeTypeInfo["ui"]>["ports"]): PortDef[] {
  if (!rule) return [{ id: "out" }]
  const list = Array.isArray(config[rule.from]) ? (config[rule.from] as unknown[]) : []
  const toPort = (item: unknown): PortDef | null => {
    if (typeof item === "string") return item ? { id: item, label: item } : null
    if (!item || typeof item !== "object") return null
    const o = item as Record<string, unknown>
    const id = o[rule.idKey ?? "id"]
    if (typeof id !== "string" || !id) return null
    return { id, label: rule.labelKey && typeof o[rule.labelKey] === "string" ? (o[rule.labelKey] as string) : id }
  }
  let ports: PortDef[] = []
  for (const port of list.map(toPort)) {
    // Several items may lead to one port (decision rows): the port is drawn once.
    if (port && !ports.some((p) => p.id === port.id)) ports.push(port)
  }
  const held = rule.fallbackUnless ? config[rule.fallbackUnless] : null
  const suppressed = !!held && typeof held === "object" && Object.keys(held).length > 0
  if (ports.length === 0 && !suppressed) {
    const by = rule.fallbackBy ? rule.fallbackBy.values[String(config[rule.fallbackBy.key] ?? "")] : undefined
    ports = [...(by ?? rule.fallback ?? [])]
  }
  for (const p of rule.append ?? []) if (!ports.some((q) => q.id === p.id)) ports.push(p)
  return ports
}

/**
 * One line under a node's title, from its type's ui.summary template:
 * {{path}} reads the config (a leading = is dropped from expressions); a path
 * through a list joins its items. Empty when every part is empty.
 */
export function nodeSummary(node: WorkflowNode, info: NodeTypeInfo | undefined): string | null {
  const said = readableStep(node, info)
  if (said) return said
  return templateSummary(node, info)
}

/** The type's ui.summary template filled from the config: the raw form, shown when no sentence can be made. */
export function templateSummary(node: WorkflowNode, info: NodeTypeInfo | undefined): string | null {
  const template = info?.ui?.summary
  if (!template) return null
  const show = (v: unknown): string => {
    if (v === undefined || v === null || v === "") return ""
    if (Array.isArray(v)) return v.map(show).filter(Boolean).join(", ")
    if (typeof v === "string") return v.replace(/^=/, "")
    return typeof v === "object" ? JSON.stringify(v) : String(v)
  }
  const read = (obj: unknown, path: string[]): unknown => {
    if (path.length === 0) return obj
    if (Array.isArray(obj)) return obj.map((item) => read(item, path))
    if (!obj || typeof obj !== "object") return undefined
    return read((obj as Record<string, unknown>)[path[0]], path.slice(1))
  }
  let any = false
  const text = template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, path: string) => {
    const value = read(node.config ?? {}, path.split("."))
    const part = typeof value === "string" ? valueLabel(info, path, value) : show(value)
    if (part) any = true
    return part
  })
  return any ? text.trim() : null
}

export function entryOf(def: WorkflowDefinition): string | null {
  const targets = new Set(def.edges.map((e) => e.target))
  return def.nodes.find((n) => !targets.has(n.id) && n.type !== "note")?.id ?? null
}

// ─── Triggers ────────────────────────────────────────────────────────────────
// Each trigger is drawn as a card before the steps, linked to the step it starts
// at. Cards and links live only on the canvas: the definition keeps triggers in
// `triggers` (with an editor-only `position`) and the link is the trigger's `entry`.

/** The shortest trigger card: a one-line header only. */
export const TRIGGER_H = HEADER_H + 2

/** A trigger card: its header, then its description (its own notes, else what fires it in words). */
export function triggerHeight(t: WorkflowTrigger): number {
  const said = readableTrigger(t)
  return headHeight(triggerKindLabel(t), said ?? triggerSummary(t), TEXT_W, said !== null) + descriptionBlockHeight(descriptionLines(triggerDescription(t))) + 2
}

/** What a trigger card says under its title: the trigger's own notes, else its kind's sentence. */
export function triggerDescription(t: WorkflowTrigger): string {
  const own = typeof t.notes === "string" ? t.notes.trim() : ""
  return own || (TRIGGER_KINDS.find((k) => k.type === t.type)?.description ?? "")
}
const TRIGGER_PREFIX = "trigger:"
const TRIGGER_EDGE_PREFIX = "trigger-edge:"

export const triggerCardId = (triggerId: string) => TRIGGER_PREFIX + triggerId
/** The trigger id of a canvas card id, or null for a step. */
export const triggerIdOf = (cardId: string | null | undefined): string | null => (cardId?.startsWith(TRIGGER_PREFIX) ? cardId.slice(TRIGGER_PREFIX.length) : null)
/** The trigger id of a canvas link id, or null for a step-to-step edge. */
export const triggerIdOfEdge = (edgeId: string): string | null => (edgeId.startsWith(TRIGGER_EDGE_PREFIX) ? edgeId.slice(TRIGGER_EDGE_PREFIX.length) : null)

export const TRIGGER_KINDS: Array<{ type: WorkflowTrigger["type"]; label: string; description: string; guide: StepGuide }> = [
  {
    type: "event",
    label: "Event",
    description: "When an event arrives: a call, another workflow's Emit, POST /workflows/events.",
    guide: {
      why: "Reacts the moment something happens instead of checking on a timer. The subject decides which run the event belongs to.",
      useCases: ["Answer inbound calls (call.inbound, sync on)", "Call back a missed call (call.missed)", "Start when another workflow emits an event"],
      example: {
        scenario: "One run per caller for missed calls; a second missed call while a run is active is ignored.",
        config: { event: "call.missed", subject: { type: "phone", id: "=event.number" }, onExisting: "skip" },
      },
    },
  },
  {
    type: "schedule",
    label: "Schedule",
    description: "On a cron schedule, or every N minutes (optionally only inside a window).",
    guide: {
      why: "Runs housekeeping on a clock: reports, clean-ups, checks that do not belong to one lead.",
      useCases: ["A daily summary at 19:00 (cron 0 19 * * *)", "Hourly checks during office hours"],
      example: {
        scenario: "Every hour, only Sunday to Thursday between 09:00 and 17:00 Cairo time.",
        config: { everyMinutes: 60, window: { start: "09:00", end: "17:00", days: [7, 1, 2, 3, 4], tz: "Africa/Cairo" } },
      },
    },
  },
  {
    type: "webhook",
    label: "Webhook",
    description: "When another system POSTs to /api/hooks/:workflow/:trigger, signed with a shared secret.",
    guide: {
      why: "Lets an outside system (a payment provider, a form, a CRM) start or wake a run with one HTTP call, without a platform login. Each trigger has its own secret.",
      useCases: ["Start a run when a form is submitted", "Wake an order's run when the payment provider confirms it (onExisting: signal)"],
      example: {
        scenario: "One run per order; a second call for the same order raises webhook.<id> on its run. Put a 16+ character secret in settings.orderHookSecret.",
        config: {
          secretSetting: "orderHookSecret",
          payloadSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          subject: { type: "order", id: "=body.id" },
          onExisting: "signal",
        },
      },
    },
  },
  {
    type: "poll",
    label: "Poll",
    description: "Every N minutes, call an MCP tool and start one run per subject it lists.",
    guide: {
      why: "Keeps one run per record in a list from another system (the CRM). New records start runs; with signalMissing, records that leave the list can stop theirs.",
      useCases: ["One run per lead assigned to the AI", "Pick up new leads every 5 minutes", "Stop when a lead is reassigned to a person"],
      example: {
        scenario: "Every 5 minutes, one run per lead the CRM query returns; leads that leave the list get subject.missing.",
        config: {
          everyMinutes: 5,
          source: { server: "mawared", tool: "run-query", args: { query: "assigned-leads" } },
          items: "result.rows",
          subject: { type: "lead", id: "=str(item.id)" },
          signalMissing: true,
        },
      },
    },
  },
  {
    type: "manual",
    label: "Manual",
    description: "Started from the builder or POST /workflows/:id/start.",
    guide: {
      why: "Starts runs by hand or from your own code: for testing, one-off jobs, or when another system decides when to start.",
      useCases: ["Try the workflow from the builder", "Start it from a script via the API"],
      example: {
        scenario: "Starts from the Start button or POST /workflows/:id/start; inputSchema refuses a start without a leadId.",
        config: { inputSchema: { type: "object", properties: { leadId: { type: "string" } }, required: ["leadId"] } },
      },
    },
  },
]

export const TRIGGER_ICON: Record<WorkflowTrigger["type"], LucideIcon> = {
  manual: MousePointerClickIcon,
  event: ZapIcon,
  schedule: ClockIcon,
  poll: RefreshCwIcon,
  webhook: WebhookIcon,
}

export function triggerKindLabel(t: WorkflowTrigger): string {
  return TRIGGER_KINDS.find((k) => k.type === t.type)?.label ?? t.type
}

/** One line under a trigger card's title: what fires it. */
export function triggerSummary(t: WorkflowTrigger): string {
  const every = typeof t.everyMinutes === "number" && t.everyMinutes > 0 ? `every ${t.everyMinutes} min` : "no interval set"
  switch (t.type) {
    case "manual":
      return "builder or API"
    case "event":
      return typeof t.event === "string" && t.event ? t.event : "no event set"
    case "schedule": {
      if (typeof t.cron === "string" && t.cron) return `cron ${t.cron}${typeof t.tz === "string" && t.tz ? ` · ${t.tz}` : ""}`
      const w = t.window as { start?: unknown; end?: unknown } | undefined
      return w && typeof w.start === "string" && typeof w.end === "string" ? `${every} · ${w.start}-${w.end}` : every
    }
    case "webhook":
      return `POST /api/hooks/.../${t.id}`
    case "poll": {
      const s = t.source as { kind?: unknown; tool?: unknown; url?: unknown } | undefined
      const what = s?.kind === "http" ? (typeof s.url === "string" && s.url ? s.url.replace(/^https?:\/\//, "").split(/[?#]/)[0] : "") : typeof s?.tool === "string" ? s.tool : ""
      return what ? `${what} · ${every}` : every
    }
  }
}

export function newTriggerId(def: WorkflowDefinition, type: string): string {
  const taken = new Set(def.triggers.map((t) => t.id))
  if (!taken.has(type)) return type
  let i = 2
  while (taken.has(`${type}_${i}`)) i++
  return `${type}_${i}`
}

/** The step a trigger starts at: its `entry`, else the step with no incoming link (as the runtime picks it). */
export function triggerTarget(def: WorkflowDefinition, t: WorkflowTrigger): { target: string; explicit: boolean } | null {
  if (t.entry) return def.nodes.some((n) => n.id === t.entry) ? { target: t.entry, explicit: true } : null
  const target = entryOf(def)
  return target ? { target, explicit: false } : null
}

/** Canvas links from each trigger card to the step it starts at; `explicit` when the trigger names its entry. */
export function triggerLinks(def: WorkflowDefinition): Array<{ id: string; triggerId: string; source: string; target: string; explicit: boolean; route?: Array<{ x: number; y: number }> }> {
  return def.triggers.flatMap((t) => {
    const to = triggerTarget(def, t)
    return to ? [{ id: TRIGGER_EDGE_PREFIX + t.id, triggerId: t.id, source: triggerCardId(t.id), ...to, route: t.route }] : []
  })
}

/**
 * Where each trigger card sits: its stored position, else stacked before the
 * step it starts at (left of it, or above it top to bottom), else in a column
 * left of the origin.
 */
export function triggerPositions(def: WorkflowDefinition): Map<string, Pt> {
  const down = directionOf(def) === "down"
  const out = new Map<string, Pt>()
  const stacked = new Map<string, number>()
  let loose = 0
  for (const t of def.triggers) {
    if (t.position) {
      out.set(t.id, t.position)
      continue
    }
    const to = triggerTarget(def, t)
    const at = to ? def.nodes.find((n) => n.id === to.target)?.position : undefined
    if (!to || !at) {
      out.set(t.id, { x: -NODE_W - 96, y: loose++ * (triggerHeight(t) + 16) })
      continue
    }
    const i = stacked.get(to.target) ?? 0
    stacked.set(to.target, i + 1)
    out.set(t.id, down ? { x: at.x + i * (NODE_W + 24), y: at.y - triggerHeight(t) - 72 } : { x: at.x - NODE_W - 96, y: at.y + i * (triggerHeight(t) + 16) })
  }
  return out
}

// ─── Interrupts and event handlers ───────────────────────────────────────────
// Each interrupt and event handler is drawn as a card that can be dragged but
// not edited on the canvas: a goto interrupt above the step it moves the run to,
// with a dashed link into it; cancel interrupts, then event handlers, in a row
// above the graph. A dragged card keeps its position (editor-only, like a
// trigger's); tidy places them all again. Both are edited in the Events sheet.
// Cards are wider than steps and grow with their rows (condition, steps), so
// the layout asks handlerCardHeight / interruptCardHeight for their size.

export const EVENT_CARD_W = 288
/** Text width inside an event card (px-3 each side, 1px borders). */
export const EVENT_TEXT_W = EVENT_CARD_W - 2 - 24
/** A handler step row: icon, name and summary wrapped beside it (10px inset each side, 20px icon, 7px gap). */
const EVENT_STEP_TEXT_W = EVENT_CARD_W - 2 - 20 - 20 - 7
const EVENT_LINE_H = 14
export const EVENT_WHEN_H = 22
export const EVENT_STEP_H = 24
export const EVENT_STEPS_PAD = 8
export const EVENT_FOOT_H = 48
/* The "how it works" footer wraps at ~50 characters a line (288px card, 10.5px
   text, 12px padding); 14px a line plus 12px of padding and the rule. */
const FOOT_LINE_H = 14
const FOOT_CHARS = 50
function footHeight(text: string): number {
  return Math.max(EVENT_FOOT_H, Math.ceil(text.length / FOOT_CHARS) * FOOT_LINE_H + 13)
}

/** The "only if" row: the condition, said in words where it can be, wraps in full beside its 40px label. */
export function eventWhenHeight(when: string | undefined): number {
  if (!when) return 0
  const said = readableExpr(when)
  return Math.max(EVENT_WHEN_H, wrapLines(said ?? when, said ? "desc" : "mono", EVENT_TEXT_W - 46) * EVENT_LINE_H + 8)
}

/** One handler step row: the name over its summary, both wrapped. */
export function eventStepHeight(name: string, summary: string | null | undefined): number {
  const lines = Math.max(1, wrapLines(name, "desc", EVENT_STEP_TEXT_W)) + wrapLines(summary, "mono", EVENT_STEP_TEXT_W)
  return Math.max(EVENT_STEP_H, lines * EVENT_LINE_H + 8)
}

export function handlerCardHeight(h: WorkflowEventHandler, nodeInfo?: Map<string, NodeTypeInfo>): number {
  const steps = h.steps ?? []
  const rows = steps.length ? steps.reduce((sum, s) => sum + eventStepHeight(handlerStepName(s, nodeInfo), handlerStepSummary(s, nodeInfo)), 0) : EVENT_STEP_H
  return headHeight(handlerTitle(h), h.event || "no event", EVENT_TEXT_W) + eventWhenHeight(h.when) + rows + EVENT_STEPS_PAD + footHeight(handlerHow(h)) + 2 * CARD_BORDER
}

export function handlerStepName(s: WorkflowNode, nodeInfo?: Map<string, NodeTypeInfo>): string {
  return s.name ?? nodeInfo?.get(s.type)?.label ?? s.type
}

export function handlerStepSummary(s: WorkflowNode, nodeInfo?: Map<string, NodeTypeInfo>): string {
  const info = nodeInfo?.get(s.type)
  return nodeSummary(s, info) ?? info?.label ?? s.type
}

/** The name of the step a goto interrupt moves the run to, as its card titles it. */
export function gotoNameOf(def: WorkflowDefinition, i: WorkflowInterrupt): string | undefined {
  return i.goto ? def.nodes.find((n) => n.id === i.goto)?.name : undefined
}

export function interruptCardHeight(i: WorkflowInterrupt, gotoName?: string): number {
  return headHeight(interruptTitle(i, gotoName), i.event || "no event", EVENT_TEXT_W) + eventWhenHeight(i.when) + footHeight(interruptHow(i, gotoName)) + 2 * CARD_BORDER
}

/** A handler card's title: what the event means, in words. */
export function handlerTitle(h: WorkflowEventHandler): string {
  if (!h.event) return "Handler without an event"
  const agent = /^agent\.(.+)$/.exec(h.event)
  return agent ? `Agent reports: ${agent[1].replace(/_/g, " ")}` : `On ${h.event}`
}

/** One sentence on what happens when a handler's event arrives. */
export function handlerHow(h: WorkflowEventHandler): string {
  return `Runs these steps at once when the event reaches a run${h.when ? " and the condition holds" : ""}, beside the flow: the run stays on its step.`
}

export function interruptTitle(i: WorkflowInterrupt, gotoName?: string): string {
  return i.action === "goto" ? `Jump to ${gotoName ?? i.goto ?? "?"}` : "Cancel the run"
}

export function interruptHow(i: WorkflowInterrupt, gotoName?: string): string {
  const when = `When the event arrives for the run's subject${i.when ? " and the condition holds" : ""}`
  return i.action === "goto" ? `${when}, the current step stops and the run moves to ${gotoName ?? i.goto ?? "?"}.` : `${when}, the current step stops and the run ends.`
}

const INTERRUPT_PREFIX = "interrupt:"
const INTERRUPT_EDGE_PREFIX = "interrupt-edge:"

export const interruptCardId = (interruptId: string) => INTERRUPT_PREFIX + interruptId
/** The interrupt id of a canvas card id, or null for any other card. */
export const interruptIdOf = (cardId: string | null | undefined): string | null => (cardId?.startsWith(INTERRUPT_PREFIX) ? cardId.slice(INTERRUPT_PREFIX.length) : null)

/** Canvas links from each goto interrupt card to the step it moves the run to. */
export function interruptLinks(def: WorkflowDefinition): Array<{ id: string; source: string; target: string }> {
  return (def.interrupts ?? []).flatMap((i) =>
    i.action === "goto" && i.goto && def.nodes.some((n) => n.id === i.goto) ? [{ id: INTERRUPT_EDGE_PREFIX + i.id, source: interruptCardId(i.id), target: i.goto }] : [],
  )
}

const HANDLER_PREFIX = "handler:"

export const handlerCardId = (handlerId: string) => HANDLER_PREFIX + handlerId
/** The event handler id of a canvas card id, or null for any other card. */
export const handlerIdOf = (cardId: string | null | undefined): string | null => (cardId?.startsWith(HANDLER_PREFIX) ? cardId.slice(HANDLER_PREFIX.length) : null)

const RELATION_EDGE_PREFIX = "relation-edge:"

/** Config values a step plans or cancels jobs under (a literal key, not an expression). */
function jobKey(n: WorkflowNode): string | null {
  const k = n.config?.key
  return typeof k === "string" && k && !k.startsWith("=") ? k : null
}
const PLANS_JOBS = new Set(["schedule.add", "cadence.plan"])

/** State paths a set step writes (ops[].path). */
function writtenState(n: WorkflowNode): string[] {
  const ops = n.config?.ops
  if (n.type !== "set" || !Array.isArray(ops)) return []
  return ops.flatMap((o) => (o && typeof o === "object" && typeof (o as { path?: unknown }).path === "string" ? [String((o as { path: string }).path)] : []))
}

/**
 * Canvas links from each handler card to the main-flow steps it works with:
 * the agent step that reports its event, the Raise step that sends it, steps
 * that plan jobs under a key its steps also plan or cancel, and steps that
 * read state its Set steps write. One link per step, its reasons joined.
 */
export function handlerLinks(def: WorkflowDefinition): Array<{ id: string; source: string; target: string; label: string }> {
  const out: Array<{ id: string; source: string; target: string; label: string }> = []
  for (const h of def.on ?? []) {
    const reasons = new Map<string, string[]>()
    const add = (target: string, why: string) => {
      const list = reasons.get(target) ?? []
      if (!list.includes(why)) list.push(why)
      reasons.set(target, list)
    }
    const agentEvent = /^agent\.(.+)$/.exec(h.event ?? "")?.[1]
    for (const n of def.nodes) {
      const events = n.config?.events
      if (agentEvent && Array.isArray(events) && events.some((e) => e && typeof e === "object" && (e as { name?: unknown }).name === agentEvent)) add(n.id, "reports it")
      if (n.type === "raise" && n.config?.event === h.event) add(n.id, "raises it")
    }
    for (const s of h.steps ?? []) {
      const key = jobKey(s)
      if (key) for (const n of def.nodes) if (PLANS_JOBS.has(n.type) && jobKey(n) === key) add(n.id, `job "${key}"`)
      for (const path of writtenState(s)) {
        const read = new RegExp(`\\bstate\\.${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`)
        for (const n of def.nodes) if (read.test(JSON.stringify(n.config ?? {}))) add(n.id, `state.${path}`)
      }
    }
    for (const [target, why] of reasons) out.push({ id: `${RELATION_EDGE_PREFIX}${h.id}:${target}`, source: handlerCardId(h.id), target, label: why.join(", ") })
  }
  return out
}

/** One line under a handler card's title: its condition, then what its steps do. */
export function handlerSummary(h: WorkflowEventHandler): string {
  const steps = (h.steps ?? []).map((s) => s.name ?? s.type).join(" \u2192 ") || "no steps"
  return h.when ? `when ${h.when} \u00b7 ${steps}` : steps
}

/**
 * Where the interrupt and event handler cards sit. A stored position wins
 * unless `fresh` (tidy). Otherwise a goto interrupt sits above the step it
 * targets (side by side when several share one); cancel interrupts (and gotos
 * to a missing step), then handlers, share a row above the whole graph.
 */
export function floatingPositions(def: WorkflowDefinition, fresh = false, laidOut?: Map<string, Pt>): { interrupts: Map<string, Pt>; handlers: Map<string, Pt> } {
  const interrupts = new Map<string, Pt>()
  const handlers = new Map<string, Pt>()
  const placed = [...def.nodes.map((n) => n.position), ...triggerPositions(def).values()].filter((p): p is Pt => !!p)
  const minX = placed.length ? Math.min(...placed.map((p) => p.x)) : 0
  const minY = placed.length ? Math.min(...placed.map((p) => p.y)) : 0
  const gotoTall = Math.max(0, ...(def.interrupts ?? []).filter((i) => i.action === "goto" && i.goto && def.nodes.some((n) => n.id === i.goto)).map((i) => interruptCardHeight(i, gotoNameOf(def, i))))
  const looseTall = Math.max(
    ...def.triggers.map(triggerHeight),
    TRIGGER_H,
    ...(def.interrupts ?? []).filter((i) => !(i.action === "goto" && i.goto && def.nodes.some((n) => n.id === i.goto))).map((i) => interruptCardHeight(i)),
    ...(def.on ?? []).map((h) => handlerCardHeight(h)),
  )
  const rowY = minY - (gotoTall ? gotoTall + 72 : 0) - looseTall - 96
  const step = EVENT_CARD_W + 24
  const stacked = new Map<string, number>()
  let loose = 0
  for (const i of def.interrupts ?? []) {
    const laid = laidOut?.get(i.id)
    if (laid) {
      interrupts.set(i.id, laid)
      continue
    }
    if (i.position && !fresh) {
      interrupts.set(i.id, i.position)
      continue
    }
    const at = i.action === "goto" && i.goto ? def.nodes.find((n) => n.id === i.goto)?.position : undefined
    if (at && i.goto) {
      const k = stacked.get(i.goto) ?? 0
      stacked.set(i.goto, k + 1)
      interrupts.set(i.id, { x: at.x + k * step, y: at.y - interruptCardHeight(i, gotoNameOf(def, i)) - 72 })
    } else {
      interrupts.set(i.id, { x: minX + loose++ * step, y: rowY })
    }
  }
  for (const h of def.on ?? []) {
    handlers.set(h.id, h.position && !fresh ? h.position : { x: minX + loose++ * step, y: rowY })
  }
  return { interrupts, handlers }
}

/** Where each interrupt card sits (see floatingPositions). */
export function interruptPositions(def: WorkflowDefinition): Map<string, Pt> {
  return floatingPositions(def).interrupts
}

/**
 * The definition with every interrupt and handler card placed afresh around the
 * current steps (tidy). `laidOut`: interrupt positions the layout already chose (gotos).
 */
export function placeFloatingCards(def: WorkflowDefinition, laidOut?: Map<string, Pt>): WorkflowDefinition {
  const at = floatingPositions(def, true, laidOut)
  return {
    ...def,
    ...(def.interrupts ? { interrupts: def.interrupts.map((i) => ({ ...i, position: at.interrupts.get(i.id) })) } : {}),
    ...(def.on ? { on: def.on.map((h) => ({ ...h, position: at.handlers.get(h.id) })) } : {}),
  }
}

/**
 * Drop canvas cards by id (steps and `trigger:<id>` cards) with their links.
 * A trigger whose entry step is removed falls back to the default entry.
 */
export function removeCards(def: WorkflowDefinition, ids: Set<string>): WorkflowDefinition {
  if (ids.size === 0) return def
  return {
    ...def,
    nodes: def.nodes.filter((n) => !ids.has(n.id)),
    edges: def.edges.filter((e) => !ids.has(e.source) && !ids.has(e.target)),
    triggers: def.triggers.filter((t) => !ids.has(triggerCardId(t.id))).map((t) => (t.entry && ids.has(t.entry) ? withEntry(t, undefined) : t)),
  }
}

/** The trigger starting at `entry` (or at the default entry when undefined); its routed link no longer applies. */
export function withEntry(t: WorkflowTrigger, entry: string | undefined): WorkflowTrigger {
  const next = { ...t }
  delete next.route
  if (entry) next.entry = entry
  else delete next.entry
  return next
}

/** Where React Flow anchors a trigger card's one output (see TriggerNode in WorkflowCanvas). */
export function triggerAnchor(direction: LayoutDirection): Pt {
  const r = HANDLE_SIZE / 2
  return direction === "down" ? { x: NODE_W / 2, y: TRIGGER_H - CARD_BORDER + r } : { x: NODE_W - CARD_BORDER + r, y: CARD_BORDER + ANCHOR_Y }
}

/** As triggerAnchor, for one trigger whose card grows with its description. */
export function triggerAnchorOf(t: WorkflowTrigger, direction: LayoutDirection): Pt {
  const r = HANDLE_SIZE / 2
  return direction === "down" ? { x: NODE_W / 2, y: triggerHeight(t) - CARD_BORDER + r } : triggerAnchor(direction)
}

export function newNodeId(def: WorkflowDefinition, type: string): string {
  const base = type.replace(/[^a-z0-9]+/gi, "_").toLowerCase()
  let i = 1
  while (def.nodes.some((n) => n.id === `${base}_${i}`)) i++
  return `${base}_${i}`
}

export function fmtTime(ms: number | null | undefined): string {
  if (!ms) return "—"
  const d = new Date(ms)
  const sameDay = d.toDateString() === new Date().toDateString()
  return sameDay ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}

/** Card border width (.wf-node) and handle diameter (.wf-scope .react-flow__handle). */
export const CARD_BORDER = 1
export const HANDLE_SIZE = 9

export type Pt = { x: number; y: number }

/**
 * Where React Flow anchors edges on a card, relative to the card's top-left:
 * the outer edge of each handle (left/top edge for targets, right/bottom edge
 * for sources). Must match the handle styles in WorkflowCanvas's WfNode.
 */
export function handleAnchors(node: WorkflowNode, info: NodeTypeInfo | undefined, direction: LayoutDirection): { input: Pt; outputs: Map<string, Pt> } {
  const ports = nodePorts(node, info)
  const height = nodeHeight(node, info, direction)
  const desc = stepHeadHeight(node, info) + bodyHeight(node, info)
  const r = HANDLE_SIZE / 2
  const outputs = new Map<string, Pt>()
  if (direction === "down") {
    const input = { x: NODE_W / 2, y: CARD_BORDER - r }
    if (singleOut(ports)) outputs.set("out", { x: NODE_W / 2, y: height - CARD_BORDER + r })
    else branchSlots(ports.length, direction).forEach((s, i) => outputs.set(ports[i].id, branchAnchor(s, desc, height)))
    return { input, outputs }
  }
  const input = { x: CARD_BORDER - r, y: CARD_BORDER + ANCHOR_Y }
  if (singleOut(ports)) outputs.set("out", { x: NODE_W - CARD_BORDER + r, y: CARD_BORDER + ANCHOR_Y })
  else branchSlots(ports.length, direction).forEach((s, i) => outputs.set(ports[i].id, branchAnchor(s, desc, height)))
  return { input, outputs }
}



/**
 * Incoming edges end at their own point along the input side so they never
 * merge: this far either side of the input handle, at least INPUT_GAP apart.
 */
export const INPUT_SPREAD = { right: 22, down: 96 } as const
export const INPUT_GAP = { right: 4, down: 12 } as const

/** Offsets (along the input side, from the handle) for `count` incoming edges. */
export function inputOffsets(count: number, direction: LayoutDirection): number[] {
  if (count <= 1) return [0]
  const step = Math.min(INPUT_GAP[direction] * 2, (2 * INPUT_SPREAD[direction]) / (count - 1))
  return Array.from({ length: count }, (_, i) => (i - (count - 1) / 2) * step)
}

/**
 * Left to right, loop-back edges enter through the card's top edge instead of
 * the (short) input side, each at its own point FEEDBACK_GAP apart from
 * FEEDBACK_INSET in from the left corner.
 */
export const FEEDBACK_INSET = 16
export const FEEDBACK_GAP = 14

/** Offsets along the top edge (from the card's left) for `count` loop-back edges. */
export function feedbackOffsets(count: number): number[] {
  const step = Math.min(FEEDBACK_GAP, (NODE_W - 2 * FEEDBACK_INSET) / Math.max(1, count - 1))
  return Array.from({ length: count }, (_, i) => FEEDBACK_INSET + i * step)
}

/** True when a route ending at `end` lands on the input span around `handle` (or, left to right, on the card's top edge). */
export function inputFits(handle: Pt, end: Pt, direction: LayoutDirection, tolerance = 2): boolean {
  const spread = INPUT_SPREAD[direction] + tolerance
  if (direction === "down") return Math.abs(end.y - handle.y) < tolerance && Math.abs(end.x - handle.x) <= spread
  if (Math.abs(end.x - handle.x) < tolerance && Math.abs(end.y - handle.y) <= spread) return true
  // Card top-left from the input handle (see handleAnchors).
  const left = handle.x - CARD_BORDER + HANDLE_SIZE / 2
  const top = handle.y - CARD_BORDER - ANCHOR_Y
  return Math.abs(end.y - top) < tolerance && end.x >= left + FEEDBACK_INSET - tolerance && end.x <= left + NODE_W - FEEDBACK_INSET + tolerance
}

/** Height a node will render at, for auto-layout before React Flow measures. */
export function nodeHeight(node: WorkflowNode, info: NodeTypeInfo | undefined, direction: LayoutDirection = "right"): number {
  if (node.type === "note") return 72
  const ports = nodePorts(node, info)
  const top = stepHeadHeight(node, info) + bodyHeight(node, info)
  if (singleOut(ports) || ports.length === 0) return top + 2
  // The branch strip (branch-layout.ts) plus 2px of borders.
  return top + branchStripHeight(ports.length, direction) + 2
}


/** Key of one exit of a step ("node:port"), as a run trace records it. */
export function portKey(node: string, port: string): string {
  return `${node}:${port}`
}
