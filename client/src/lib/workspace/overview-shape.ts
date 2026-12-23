/* ── The tab overview's shape at each point of the pull ──
   What `workspace/tab-overview.tsx` draws, as numbers: `p` is 0 (the tab in the
   strip) .. 1 (the whole screen), from a finger or from a spring. Kept apart from
   the drawing so the one thing that has to hold can be checked: whatever is on the
   box is inside it all the way (`overview-shape.check.mjs`). */

/** Finger travel that takes the overview from 0 to 1, px. */
export const OVERVIEW_DRAG_PX = 220
/** What the travelling tab does in the same time: a little less than the edge
    under the finger, so the edge always leads. */
const TAB_PX = 180

export const lerp = (a: number, b: number, t: number) => a + (b - a) * t
export const clamp01 = (n: number) => Math.min(1, Math.max(0, n))

/** How far something with `distance` to go has come. At the hand's own pace first,
    `pace` px over the whole pull, and the rest of the way in the second half: a
    share of the distance from the start ran away from the finger holding it. */
export function fall(distance: number, p: number, pace = TAB_PX): number {
  return distance <= pace ? distance * p : pace * p + (distance - pace) * p ** 3
}

/** Sideways it is out early: a card first, and then the card gets longer. */
export const spread = (p: number) => 1 - (1 - clamp01(p)) ** 2.2

export type Box = { top: number; left: number; width: number; height: number }

/** The box as insets from the screen's edges. Its corners open as it lifts out of
    the strip and are gone when it stands on the screen's own. */
export function boxAt(tab: Box, vw: number, vh: number, p: number) {
  const s = spread(p)
  const foot = tab.top + tab.height
  const round = lerp(tab.height / 2, Math.max(28, tab.height / 2), clamp01(p / 0.4))
  return {
    top: tab.top * (1 - s),
    right: (vw - tab.left - tab.width) * (1 - s),
    bottom: Math.max(0, vh - foot - fall(vh - foot, p, OVERVIEW_DRAG_PX)),
    left: tab.left * (1 - s),
    radius: round * (1 - clamp01((p - 0.6) / 0.4) ** 2),
  }
}

/** The tab on its way to its row. */
export function tabAt(tab: Box, row: Box, p: number): Box {
  const s = spread(p)
  return {
    top: tab.top + fall(row.top - tab.top, p),
    left: lerp(tab.left, row.left, s),
    width: lerp(tab.width, row.width, s),
    height: lerp(tab.height, row.height, p),
  }
}

/** Rows start this close together, as a share of their real distance: near enough
    to read as opening out, never so near that two lines of text cross. */
const PACKED = 0.72

/** Where a row under the travelling tab stands, as an offset from its place, and
    how much of it is seen. They hang from the tab and open out below it. */
export function rowBelow(tabTop: number, home: number, top: number, step: number, p: number) {
  const open = lerp(PACKED, 1, clamp01(p) ** (1 + 0.1 * step))
  return { y: tabTop - home + (top - home) * (open - 1), seen: clamp01((p - 0.2 - 0.03 * step) / 0.4) }
}

/** A row over it: under the tab until the tab has come down far enough to leave
    room between itself and the list's `first` row. */
export function rowAbove(tabTop: number, home: number, first: number, top: number) {
  const room = home > first ? clamp01((tabTop - first) / (home - first)) : 1
  return { y: tabTop - (home - top) * room - top, seen: clamp01((room - 0.55) / 0.45) }
}
