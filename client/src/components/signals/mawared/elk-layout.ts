import ELK, { type ElkExtendedEdge, type ElkNode, type ElkPort } from "elkjs/lib/elk.bundled.js"
import { EVENT_CARD_W, NODE_W, TRIGGER_H, feedbackOffsets, gotoNameOf, handleAnchors, inputOffsets, interruptCardHeight, interruptCardId, interruptIdOf, interruptLinks, nodeHeight, nodePorts, placeFloatingCards, singleOut, triggerAnchorOf, triggerCardId, triggerHeight, triggerLinks } from "./node-meta"
import type { LayoutDirection, NodeTypeInfo, WorkflowDefinition, WorkflowNode } from "./workflows-api"

/*
 * Tidy layout with ELK's layered algorithm. Every port is given at the spot the
 * node card draws it, so ELK orders branches by port, keeps nodes from
 * overlapping, and routes each edge orthogonally around the other nodes. The
 * routes come back as bend points and are stored on the edge, so the canvas
 * draws exactly what was laid out until a node is moved.
 *
 * A signal with sections is laid out in bands: one ELK partition per section,
 * in the order of definition.sections, so a section's steps never sit before
 * those of an earlier one. Steps without a section go where their links put them.
 */

const elk = new ELK()

const SPACING = {
  right: { layer: 96, node: 36, edgeNode: 24, edge: 14 },
  down: { layer: 72, node: 44, edgeNode: 24, edge: 14 },
} as const

export type EdgeRoute = Array<{ x: number; y: number }>

/**
 * Zero-size ports exactly where React Flow anchors the edges (handle outer
 * edge). Each incoming edge gets its own input port, spread along the input
 * side: edges sharing a port are routed by ELK as one hyperedge, which stacks
 * their runs on the same tracks.
 */
function portsFor(node: WorkflowNode, info: NodeTypeInfo | undefined, direction: LayoutDirection, incoming: string[], feedback: string[]): ElkPort[] {
  const { input, outputs } = handleAnchors(node, info, direction)
  const height = nodeHeight(node, info, direction)
  const down = direction === "down"
  const offsets = inputOffsets(incoming.length, direction)
  // ELK clamps ports onto the border; borderOffset pushes them out to the handle.
  return [
    ...feedbackOffsets(feedback.length).slice(0, feedback.length).map((x, i): ElkPort => ({
      id: `${node.id}::in::${feedback[i]}`,
      width: 0,
      height: 0,
      x,
      y: 0,
      layoutOptions: { "elk.port.side": "NORTH" },
    })),
    ...incoming.map((edgeId, i): ElkPort => ({
      id: `${node.id}::in::${edgeId}`,
      width: 0,
      height: 0,
      ...(down ? { x: input.x + offsets[i], y: input.y } : { x: input.x, y: input.y + offsets[i] }),
      layoutOptions: { "elk.port.side": down ? "NORTH" : "WEST", "elk.port.borderOffset": String(down ? -input.y : -input.x) },
    })),
    ...[...outputs].map(([port, at], i): ElkPort => {
      // Every output leaves in the flow's direction: the bottom top to bottom, the right edge left to right.
      const side = down ? "SOUTH" : "EAST"
      const borderOffset = down ? at.y - height : at.x - NODE_W
      return {
        id: `${node.id}::${port}`,
        width: 0,
        height: 0,
        ...at,
        layoutOptions: {
          "elk.port.side": side,
          "elk.port.index": String(i),
          "elk.port.borderOffset": String(borderOffset),
        },
      }
    }),
  ]
}

/**
 * Loop-back edges: depth-first from the entry nodes in model order (as ELK's
 * DEPTH_FIRST cycle breaking does), an edge to a node still on the stack.
 */
function backEdges(def: WorkflowDefinition, edges: WorkflowDefinition["edges"]): Set<string> {
  const out = new Map<string, WorkflowDefinition["edges"]>()
  for (const e of edges) out.set(e.source, [...(out.get(e.source) ?? []), e])
  const targets = new Set(edges.map((e) => e.target))
  const state = new Map<string, "open" | "done">()
  const back = new Set<string>()
  const visit = (id: string) => {
    state.set(id, "open")
    for (const e of out.get(id) ?? []) {
      const s = state.get(e.target)
      if (s === "open") back.add(e.id)
      else if (!s) visit(e.target)
    }
    state.set(id, "done")
  }
  for (const n of def.nodes) if (!targets.has(n.id) && !state.has(n.id)) visit(n.id)
  for (const n of def.nodes) if (!state.has(n.id)) visit(n.id)
  return back
}

export async function elkLayout(
  def: WorkflowDefinition,
  info: Map<string, NodeTypeInfo>,
  direction: LayoutDirection,
): Promise<WorkflowDefinition> {
  const s = SPACING[direction]
  const ids = new Set(def.nodes.map((n) => n.id))
  const partition = new Map((def.sections ?? []).map((s, i) => [s.id, i]))
  const valid = def.edges.filter((e) => ids.has(e.source) && ids.has(e.target))
  // Left to right the input side is one header tall: loop-back edges enter
  // through the top edge instead so incoming edges stay apart.
  const back = direction === "right" ? backEdges(def, valid) : new Set<string>()
  // Trigger cards are laid out with the steps, in the first layer, one link each into
  // the step they start at. Their links take the first input ports of that step.
  const links = triggerLinks(def)
  // Goto interrupt cards are laid out like triggers: a card linked into the step it moves the
  // run to, so ELK keeps them clear of the other steps instead of stacking them on top.
  const gotoLinks = interruptLinks(def)
  const incoming = new Map<string, string[]>()
  const feedback = new Map<string, string[]>()
  for (const l of [...links, ...gotoLinks]) incoming.set(l.target, [...(incoming.get(l.target) ?? []), l.id])
  for (const e of valid) {
    const into = back.has(e.id) ? feedback : incoming
    into.set(e.target, [...(into.get(e.target) ?? []), e.id])
  }
  const graph: ElkNode = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": direction === "down" ? "DOWN" : "RIGHT",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.layered.spacing.nodeNodeBetweenLayers": String(s.layer),
      "elk.spacing.nodeNode": String(s.node),
      "elk.spacing.edgeNode": String(s.edgeNode),
      "elk.spacing.edgeEdge": String(s.edge),
      "elk.layered.spacing.edgeNodeBetweenLayers": String(s.edgeNode),
      "elk.layered.spacing.edgeEdgeBetweenLayers": String(s.edge),
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.layered.cycleBreaking.strategy": "DEPTH_FIRST",
      "elk.layered.mergeEdges": "false",
      "elk.separateConnectedComponents": "true",
      // Sections as consecutive bands. Components are kept together then: packed apart, each would start its own bands.
      ...(partition.size > 0 ? { "elk.partitioning.activate": "true", "elk.separateConnectedComponents": "false" } : {}),
      "elk.spacing.componentComponent": String(s.layer),
    },
    children: [
      ...def.triggers.map((t): ElkNode => {
        const h = triggerHeight(t)
        const at = triggerAnchorOf(t, direction)
        return {
          id: triggerCardId(t.id),
          width: NODE_W,
          height: h,
          ports: [
            {
              id: `${triggerCardId(t.id)}::out`,
              width: 0,
              height: 0,
              ...at,
              layoutOptions: { "elk.port.side": direction === "down" ? "SOUTH" : "EAST", "elk.port.borderOffset": String(direction === "down" ? at.y - h : at.x - NODE_W) },
            },
          ],
          layoutOptions: { "elk.portConstraints": "FIXED_POS", "elk.layered.layering.layerConstraint": "FIRST" },
        }
      }),
      ...gotoLinks.map((l): ElkNode => {
        const i = def.interrupts?.find((x) => interruptCardId(x.id) === l.source)
        const h = i ? interruptCardHeight(i, gotoNameOf(def, i)) : TRIGGER_H
        return {
        id: l.source,
        width: EVENT_CARD_W,
        height: h,
        ports: [
          {
            id: `${l.source}::out`,
            width: 0,
            height: 0,
            ...(direction === "down" ? { x: EVENT_CARD_W / 2, y: h } : { x: EVENT_CARD_W, y: h / 2 }),
            layoutOptions: { "elk.port.side": direction === "down" ? "SOUTH" : "EAST" },
          },
        ],
        layoutOptions: { "elk.portConstraints": "FIXED_POS" },
        }
      }),
      ...def.nodes.map((n) => {
        const nodeInfo = info.get(n.type)
        const height = nodeHeight(n, nodeInfo, direction)
        const band = n.section !== undefined ? partition.get(n.section) : undefined
        return {
          id: n.id,
          width: NODE_W,
          height,
          ports: n.type === "note" ? [] : portsFor(n, nodeInfo, direction, incoming.get(n.id) ?? [], feedback.get(n.id) ?? []),
          layoutOptions: { "elk.portConstraints": "FIXED_POS", ...(band !== undefined ? { "elk.partitioning.partition": String(band) } : {}) },
        }
      }),
    ],
    edges: [
      ...[...links, ...gotoLinks].map((l): ElkExtendedEdge => ({ id: l.id, sources: [`${l.source}::out`], targets: [`${l.target}::in::${l.id}`] })),
      ...valid.map((e): ElkExtendedEdge => {
      const source = def.nodes.find((n) => n.id === e.source)!
      const single = singleOut(nodePorts(source, info.get(source.type)))
      return {
        id: e.id,
        sources: [`${e.source}::${single ? "out" : (e.sourcePort ?? "out")}`],
        targets: [`${e.target}::in::${e.id}`],
      }
      }),
    ],
  }

  const laid = await elk.layout(graph)
  const pos = new Map((laid.children ?? []).map((c) => [c.id, { x: Math.round(c.x ?? 0), y: Math.round(c.y ?? 0) }]))
  const routes = new Map<string, EdgeRoute>()
  for (const e of laid.edges ?? []) {
    const section = e.sections?.[0]
    if (!section) continue
    routes.set(e.id, [section.startPoint, ...(section.bendPoints ?? []), section.endPoint].map((p) => ({ x: p.x, y: p.y })))
  }

  // Goto interrupts keep the spot ELK gave them; cancel interrupts and event
  // handlers are placed around the laid-out steps, in a row above the graph.
  const gotoAt = new Map<string, { x: number; y: number }>()
  for (const [id, p] of pos) {
    const interruptId = interruptIdOf(id)
    if (interruptId) gotoAt.set(interruptId, p)
  }
  return placeFloatingCards({
    ...def,
    layout: { direction },
    nodes: def.nodes.map((n) => (pos.has(n.id) ? { ...n, position: pos.get(n.id) } : n)),
    // A trigger keeps its card position and the routed path of its link (editor-only, like an edge's).
    triggers: def.triggers.map((t) => {
      const p = pos.get(triggerCardId(t.id))
      const route = routes.get(links.find((l) => l.triggerId === t.id)?.id ?? "")
      return { ...t, ...(p ? { position: p } : {}), route }
    }),
    edges: def.edges.map((e) => {
      const route = routes.get(e.id)
      return route ? { ...e, route } : { ...e, route: undefined }
    }),
  }, gotoAt)
}
