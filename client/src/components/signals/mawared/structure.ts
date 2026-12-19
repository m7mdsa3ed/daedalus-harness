import { handlerCardId, handlerStepName, handlerTitle, interruptCardId, triggerCardId, triggerTarget } from "./node-meta"
import type { NodeTypeInfo, WorkflowDefinition, WorkflowNode, WorkflowSection } from "./workflows-api"

/*
 * How a signal is put together, read off its definition: its sections (the
 * named parts the canvas frames and focuses) and which steps write or read each
 * state key. Pure, so the canvas, the dock panels and the builder page share
 * one reading of it.
 */

// ─── Sections ────────────────────────────────────────────────────────────────

/** The colours a section can take: the canvas's own category colours, so they follow the theme. */
export const SECTION_COLORS: Array<{ id: string; label: string; css: string }> = [
  { id: "blue", label: "Blue", css: "var(--wf-cat-flow)" },
  { id: "teal", label: "Teal", css: "var(--wf-cat-data)" },
  { id: "green", label: "Green", css: "var(--wf-cat-integration)" },
  { id: "amber", label: "Amber", css: "var(--wf-cat-time)" },
  { id: "orange", label: "Orange", css: "var(--wf-cat-trigger)" },
  { id: "red", label: "Red", css: "var(--wf-cat-interrupt)" },
  { id: "pink", label: "Pink", css: "var(--wf-cat-people)" },
  { id: "violet", label: "Violet", css: "var(--wf-cat-ai)" },
]

/** A section's colour as CSS: a palette name, a colour written out, else one by its position. */
export function sectionCss(color: string | undefined, index: number): string {
  const named = SECTION_COLORS.find((c) => c.id === color)
  if (named) return named.css
  if (color && /^(#[0-9a-f]{3,8}|(rgb|hsl|oklch|oklab|lab|lch|color)\(.+\)|var\(--[\w-]+\))$/i.test(color.trim())) return color.trim()
  return SECTION_COLORS[index % SECTION_COLORS.length].css
}

export type SectionInfo = WorkflowSection & { index: number; css: string }

/** The signal's sections in their order, each with its colour. */
export function sectionsOf(def: Pick<WorkflowDefinition, "sections">): SectionInfo[] {
  return (def.sections ?? []).filter((s) => s && typeof s.id === "string" && s.id).map((s, index) => ({ ...s, title: s.title || s.id, index, css: sectionCss(s.color, index) }))
}

/** Section by id. */
export function sectionMap(def: Pick<WorkflowDefinition, "sections">): Map<string, SectionInfo> {
  return new Map(sectionsOf(def).map((s) => [s.id, s]))
}

/** An unused section id from a title ("Call results" -> "call_results"). */
export function newSectionId(def: Pick<WorkflowDefinition, "sections">, title: string): string {
  const base = title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "section"
  const taken = new Set((def.sections ?? []).map((s) => s.id))
  if (!taken.has(base)) return base
  let i = 2
  while (taken.has(`${base}_${i}`)) i++
  return `${base}_${i}`
}

/** The definition without a section: its steps keep their place, ungrouped. */
export function removeSection(def: WorkflowDefinition, id: string): WorkflowDefinition {
  const sections = (def.sections ?? []).filter((s) => s.id !== id)
  return {
    ...def,
    sections: sections.length ? sections : undefined,
    nodes: def.nodes.map((n) => {
      if (n.section !== id) return n
      const next = { ...n }
      delete next.section
      return next
    }),
  }
}

/** The cards a section's focus keeps lit: its steps, and the trigger and interrupt cards that lead into them. */
export function sectionCards(def: WorkflowDefinition, id: string): Set<string> {
  const ids = new Set(def.nodes.filter((n) => n.section === id).map((n) => n.id))
  for (const t of def.triggers) {
    const to = triggerTarget(def, t)
    if (to && ids.has(to.target)) ids.add(triggerCardId(t.id))
  }
  for (const i of def.interrupts ?? []) if (i.action === "goto" && i.goto && ids.has(i.goto)) ids.add(interruptCardId(i.id))
  return ids
}

export type Box = { x: number; y: number; w: number; h: number }

const FRAME_PAD = 22
/** Room above a section's steps for its title. */
const FRAME_TOP = 40

const meets = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/**
 * A titled frame around each section's steps, where one can be drawn honestly:
 * a frame that would run into another section's frame, or hold a step that is
 * not its own, is left out (the steps were moved, or the layout predates the sections).
 */
export function sectionFrames(def: Pick<WorkflowDefinition, "nodes" | "sections">, rectOf: (node: WorkflowNode) => Box | null): Array<{ section: SectionInfo; box: Box; count: number }> {
  const all = sectionsOf(def).flatMap((section) => {
    const rects = def.nodes.filter((n) => n.section === section.id).flatMap((n) => rectOf(n) ?? [])
    if (rects.length === 0) return []
    const x0 = Math.min(...rects.map((r) => r.x)) - FRAME_PAD
    const y0 = Math.min(...rects.map((r) => r.y)) - FRAME_TOP
    const x1 = Math.max(...rects.map((r) => r.x + r.w)) + FRAME_PAD
    const y1 = Math.max(...rects.map((r) => r.y + r.h)) + FRAME_PAD
    return [{ section, box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, count: rects.length }]
  })
  return all.filter((f) => {
    if (all.some((g) => g !== f && meets(f.box, g.box))) return false
    return !def.nodes.some((n) => {
      if (n.section === f.section.id || n.type === "note") return false
      const r = rectOf(n)
      return !!r && meets(f.box, r)
    })
  })
}

// ─── State ───────────────────────────────────────────────────────────────────

export type StateUse = {
  /** The canvas card to light up; null for an on-failure step (it has no card). */
  cardId: string | null
  /** The step to select, when the use sits in the main flow. */
  stepId: string | null
  name: string
  /** Where the step sits when not in the main flow. */
  where?: string
}

export type StateKey = { key: string; writes: StateUse[]; reads: StateUse[] }

export type StateUsage = {
  keys: StateKey[]
  /** Run signal steps that share this run's state: the child may write any key. */
  shared: Array<StateUse & { signal: string }>
}

const STATE_REF = /(?<![\w.$])state\.([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/g
/** Cadence steps that move the cursor kept at state.cadences.<key>. */
const CADENCE_WRITES = new Set(["cadence.record", "cadence.reset", "cadence.adjust"])

/** The state key a path belongs to: its first name, or cadences.<name> (each cadence keeps its own cursor). */
function stateKeyOf(path: string): string {
  const [head, next] = path.split(".")
  return head === "cadences" && next ? `cadences.${next}` : head
}

function strings(v: unknown, out: string[]): string[] {
  if (typeof v === "string") out.push(v)
  else if (Array.isArray(v)) for (const x of v) strings(x, out)
  else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, out)
  return out
}

function opPaths(ops: unknown): string[] {
  if (!Array.isArray(ops)) return []
  return ops.flatMap((o) => (o && typeof o === "object" && typeof (o as { path?: unknown }).path === "string" && (o as { path: string }).path ? [(o as { path: string }).path] : []))
}

/**
 * Every state key the signal uses, with the steps that write it (Set steps'
 * ops, any step's assign, cadence cursors) and the steps that read it
 * (state.<path> in an expression or a template), main flow first.
 */
export function stateUsage(def: WorkflowDefinition, types: Map<string, NodeTypeInfo>): StateUsage {
  const keys = new Map<string, StateKey>()
  const shared: StateUsage["shared"] = []
  const at = (key: string) => {
    let k = keys.get(key)
    if (!k) keys.set(key, (k = { key, writes: [], reads: [] }))
    return k
  }
  const add = (list: StateUse[], use: StateUse) => {
    if (!list.some((u) => u.cardId === use.cardId && u.name === use.name && u.where === use.where)) list.push(use)
  }
  const step = (n: WorkflowNode, use: StateUse) => {
    const written = [...(n.type === "set" ? opPaths(n.config?.ops) : []), ...opPaths(n.assign)]
    const cadence = n.type.startsWith("cadence.") && typeof n.config?.key === "string" && n.config.key && !/^=|\{\{/.test(n.config.key) ? `cadences.${n.config.key}` : null
    if (cadence) add(CADENCE_WRITES.has(n.type) ? at(cadence).writes : at(cadence).reads, use)
    for (const path of written) add(at(stateKeyOf(path)).writes, use)
    for (const text of strings([n.config, n.assign, n.errorInfo], [])) for (const m of text.matchAll(STATE_REF)) add(at(stateKeyOf(m[1])).reads, use)
    // The shared-state option is `state: "share"` on a Run signal step.
    if (n.type === "subflow" && n.config?.state === "share") shared.push({ ...use, signal: typeof n.config.signal === "string" ? n.config.signal : "" })
  }
  const condition = (text: unknown, use: StateUse) => {
    if (typeof text === "string") for (const m of text.matchAll(STATE_REF)) add(at(stateKeyOf(m[1])).reads, use)
  }
  for (const n of def.nodes) step(n, { cardId: n.id, stepId: n.id, name: n.name || types.get(n.type)?.label || n.type })
  for (const h of def.on ?? []) {
    const where = handlerTitle(h)
    condition(h.when, { cardId: handlerCardId(h.id), stepId: null, name: "its condition", where })
    for (const s of h.steps ?? []) step(s, { cardId: handlerCardId(h.id), stepId: null, name: handlerStepName(s, types), where })
  }
  for (const i of def.interrupts ?? []) condition(i.when, { cardId: interruptCardId(i.id), stepId: null, name: "its condition", where: `Interrupt on ${i.event}` })
  for (const s of def.onFailure ?? []) step(s, { cardId: null, stepId: null, name: handlerStepName(s, types), where: "When a run fails" })
  return { keys: [...keys.values()].sort((a, b) => a.key.localeCompare(b.key)), shared }
}
