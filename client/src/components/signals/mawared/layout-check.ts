import type { LayoutDirection, WorkflowDefinition } from "./workflows-api"

/*
 * Checks a tidied definition the way the canvas will draw it: which edges'
 * routes fit their handles (else the canvas falls back to a smoothstep), which
 * routed segments lie on top of each other, and which cut through a node card.
 * Pure, so it runs from a tsx script or from the browser console.
 */

type Pt = { x: number; y: number }
type Rect = { x: number; y: number; w: number; h: number }

export type LayoutCheckInput = {
  def: WorkflowDefinition
  direction: LayoutDirection
  /** Node rectangle (absolute) as drawn. */
  rect: (nodeId: string) => Rect | undefined
  /** Absolute point React Flow anchors an edge to for this source handle. */
  sourceAnchor: (nodeId: string, port: string) => Pt | undefined
  /** True when a route may end at this point of the target node. */
  targetFits: (nodeId: string, end: Pt) => boolean
  tolerance?: number
  /** Parallel runs (and arrival points on one card) closer than this read as one line. */
  minGap?: number
}

export type LayoutCheckReport = {
  edges: number
  fallback: Array<{ edge: string; why: string }>
  overlaps: Array<{ a: string; b: string; length: number; gap: number; at: string }>
  /** Edges arriving at one card closer together than minGap. */
  crowdedEnds: Array<{ a: string; b: string; target: string; gap: number }>
  throughNodes: Array<{ edge: string; node: string }>
}

type Seg = { edge: string; a: Pt; b: Pt; first: boolean; last: boolean }

function segments(edge: string, pts: Pt[]): Seg[] {
  const out: Seg[] = []
  for (let i = 1; i < pts.length; i++) out.push({ edge, a: pts[i - 1], b: pts[i], first: i === 1, last: i === pts.length - 1 })
  return out
}

/**
 * For two parallel axis-aligned segments closer than minGap: the length they
 * run side by side and the gap between them. Null when they don't.
 */
function sideBySide(s: Seg, t: Seg, minGap: number): { length: number; gap: number } | null {
  const sh = Math.abs(s.a.y - s.b.y) < 0.5
  const th = Math.abs(t.a.y - t.b.y) < 0.5
  const sv = Math.abs(s.a.x - s.b.x) < 0.5
  const tv = Math.abs(t.a.x - t.b.x) < 0.5
  const run = (a0: number, a1: number, b0: number, b1: number) =>
    Math.min(Math.max(a0, a1), Math.max(b0, b1)) - Math.max(Math.min(a0, a1), Math.min(b0, b1))
  if (sh && th && Math.abs(s.a.y - t.a.y) < minGap) return { length: run(s.a.x, s.b.x, t.a.x, t.b.x), gap: Math.abs(s.a.y - t.a.y) }
  if (sv && tv && Math.abs(s.a.x - t.a.x) < minGap) return { length: run(s.a.y, s.b.y, t.a.y, t.b.y), gap: Math.abs(s.a.x - t.a.x) }
  return null
}

/** True when the segment enters the rectangle's interior (shrunk by 1px). */
function cuts(s: Seg, r: Rect): boolean {
  const x0 = r.x + 1
  const x1 = r.x + r.w - 1
  const y0 = r.y + 1
  const y1 = r.y + r.h - 1
  const minX = Math.min(s.a.x, s.b.x)
  const maxX = Math.max(s.a.x, s.b.x)
  const minY = Math.min(s.a.y, s.b.y)
  const maxY = Math.max(s.a.y, s.b.y)
  return maxX > x0 && minX < x1 && maxY > y0 && minY < y1
}

export function checkLayout({ def, rect, sourceAnchor, targetFits, tolerance = 2, minGap = 8 }: LayoutCheckInput): LayoutCheckReport {
  const report: LayoutCheckReport = { edges: def.edges.length, fallback: [], overlaps: [], crowdedEnds: [], throughNodes: [] }
  const routed: Array<{ id: string; source: string; port: string; target: string; segs: Seg[] }> = []
  for (const e of def.edges) {
    const route = e.route
    if (!route || route.length < 2) {
      report.fallback.push({ edge: e.id, why: "no route" })
      continue
    }
    const port = e.sourcePort ?? "out"
    const src = sourceAnchor(e.source, port)
    const start = route[0]
    const end = route[route.length - 1]
    if (!src || Math.abs(src.x - start.x) >= tolerance || Math.abs(src.y - start.y) >= tolerance) {
      report.fallback.push({ edge: e.id, why: `start ${start.x},${start.y} vs handle ${src ? `${src.x},${src.y}` : "none"}` })
      continue
    }
    if (!targetFits(e.target, end)) {
      report.fallback.push({ edge: e.id, why: `end ${end.x},${end.y} off ${e.target}` })
      continue
    }
    routed.push({ id: e.id, source: e.source, port, target: e.target, segs: segments(e.id, route) })
  }

  for (let i = 0; i < routed.length; i++) {
    for (let j = i + 1; j < routed.length; j++) {
      const p = routed[i]
      const q = routed[j]
      for (const s of p.segs) {
        for (const t of q.segs) {
          const near = sideBySide(s, t, minGap)
          if (!near || near.length <= tolerance) continue
          // Edges leaving the same handle necessarily share its stub.
          if (s.first && t.first && p.source === q.source && p.port === q.port) continue
          report.overlaps.push({ a: p.id, b: q.id, length: Math.round(near.length), gap: Math.round(near.gap * 10) / 10, at: `${s.a.x},${s.a.y}->${s.b.x},${s.b.y}` })
        }
      }
      if (p.target === q.target) {
        const a = p.segs[p.segs.length - 1].b
        const b = q.segs[q.segs.length - 1].b
        const gap = Math.hypot(a.x - b.x, a.y - b.y)
        if (gap < minGap) report.crowdedEnds.push({ a: p.id, b: q.id, target: p.target, gap: Math.round(gap * 10) / 10 })
      }
    }
  }

  for (const r of routed) {
    for (const n of def.nodes) {
      const box = rect(n.id)
      if (!box) continue
      if (r.segs.some((s) => cuts(s, box))) report.throughNodes.push({ edge: r.id, node: n.id })
    }
  }
  return report
}

export function summarize(report: LayoutCheckReport): string {
  return `edges=${report.edges} fallback=${report.fallback.length} overlaps=${report.overlaps.length} crowdedEnds=${report.crowdedEnds.length} throughNodes=${report.throughNodes.length}`
}
