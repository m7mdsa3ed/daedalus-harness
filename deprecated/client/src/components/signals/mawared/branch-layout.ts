import type { LayoutDirection } from "./workflows-api"

/**
 * Where a multi-output step draws its branches. The one source for the card
 * (WfNode), its handle anchors (handleAnchors) and the tidy layout (ELK ports),
 * so the three cannot disagree.
 *
 * The branches sit in a strip at the foot of the card, below its body:
 * - top to bottom: one row of equal cells, a handle under each, so links leave
 *   straight down in the flow's direction;
 * - left to right: one row per branch, a handle beside each on the right edge.
 */

/** Card width and border (kept here to avoid a cycle with node-meta). */
const CARD_W = 232
const BORDER = 1
/** Handle diameter, and how far a branch handle sits outside the card edge (bottom/right: -5px). */
const HANDLE = 9
export const BRANCH_HANDLE_OUT = 5

/** Strip padding: inline inset (px-1.5) and block inset (py-1). */
export const STRIP_INSET_X = 6
export const STRIP_INSET_Y = 4
/** Gap between cells in the top-to-bottom row. */
export const STRIP_GAP = 4
/** Height of one branch cell: a 18px chip with 1px either side, top to bottom; flush rows left to right. */
export const BRANCH_H = 20
export const BRANCH_ROW_H = 19

export type BranchSlot = {
  /** The cell's box, relative to the strip's top-left. */
  box: { left: number; top: number; width: number; height: number }
  /** Which edge the handle sits on. */
  side: "bottom" | "right"
}

/** The strip's height for `count` branches. */
export function branchStripHeight(count: number, direction: LayoutDirection): number {
  return STRIP_INSET_Y * 2 + (direction === "down" ? BRANCH_H : count * BRANCH_ROW_H)
}

/** One slot per branch, in port order. */
export function branchSlots(count: number, direction: LayoutDirection): BranchSlot[] {
  const inner = CARD_W - BORDER * 2 - STRIP_INSET_X * 2
  if (direction === "down") {
    const width = (inner - STRIP_GAP * (count - 1)) / count
    return Array.from({ length: count }, (_, i) => ({
      box: { left: STRIP_INSET_X + (width + STRIP_GAP) * i, top: STRIP_INSET_Y, width, height: BRANCH_H },
      side: "bottom" as const,
    }))
  }
  return Array.from({ length: count }, (_, i) => ({
    box: { left: STRIP_INSET_X, top: STRIP_INSET_Y + BRANCH_ROW_H * i, width: inner, height: BRANCH_ROW_H },
    side: "right" as const,
  }))
}

/**
 * Where React Flow anchors a branch's edge, relative to the card's top-left:
 * the handle's outer edge. `stripTop` is the strip's offset inside the card's
 * border box (the body's height); `cardHeight` the card's full height.
 */
export function branchAnchor(slot: BranchSlot, stripTop: number, cardHeight: number): { x: number; y: number } {
  const r = HANDLE / 2
  if (slot.side === "bottom") return { x: BORDER + slot.box.left + slot.box.width / 2, y: cardHeight - BORDER + BRANCH_HANDLE_OUT + r }
  return { x: CARD_W - BORDER + BRANCH_HANDLE_OUT + r, y: BORDER + stripTop + slot.box.top + slot.box.height / 2 }
}
