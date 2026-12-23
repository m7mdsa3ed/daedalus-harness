// Self-check for lib/workspace/overview-shape.ts: both ends are exact, the edge is
// under the finger, and the travelling tab never leaves its box.
// Run: pnpm test:overview-shape
import assert from "node:assert/strict"
import { OVERVIEW_DRAG_PX, boxAt, fall, rowAbove, rowBelow, tabAt } from "./overview-shape.ts"

const tab = { top: 4, left: 86, width: 252, height: 32 }
const near = (a, b, why) => assert.ok(Math.abs(a - b) < 0.01, `${why}: ${a} is not ${b}`)

for (const [vw, vh] of [[320, 568], [390, 844], [430, 932]]) {
  const start = boxAt(tab, vw, vh, 0)
  near(start.top, tab.top, "starts on the tab")
  near(vh - start.bottom, tab.top + tab.height, "starts at the tab's foot")
  near(start.left, tab.left, "starts at the tab's side")
  near(start.radius, tab.height / 2, "starts as a pill")
  for (const [edge, n] of Object.entries(boxAt(tab, vw, vh, 1))) near(n, 0, `${edge} at the end`)

  // A quarter of the pull: the edge has moved about as far as the finger.
  const edge = vh - boxAt(tab, vw, vh, 0.25).bottom - tab.top - tab.height
  assert.ok(Math.abs(edge - OVERVIEW_DRAG_PX * 0.25) < 15, `edge ${edge} is away from the finger`)

  for (let top = 52; top + 44 + 60 <= vh; top += 46) {
    const row = { top, left: 8, width: vw - 16, height: 44 }
    let was = 0
    for (let p = 0; p <= 1; p += 0.01) {
      const box = boxAt(tab, vw, vh, p)
      const at = tabAt(tab, row, p)
      assert.ok(at.top + at.height <= vh - box.bottom + 0.01, `row at ${top} out of the foot at ${p}`)
      assert.ok(at.left >= box.left - 0.01 && at.left + at.width <= vw - box.right + 0.01, `out of the side at ${p}`)
      assert.ok(at.top >= was, "it turned back")
      was = at.top
    }
    near(tabAt(tab, row, 1).top, top, "lands on its row")
  }
}

// Rows end where they are laid out, and never cross on the way.
near(rowBelow(144, 144, 190, 1, 1).y, 0, "a row below, at rest")
near(rowAbove(144, 144, 52, 98).y, 0, "a row above, at rest")
assert.equal(rowBelow(144, 144, 190, 1, 1).seen, 1)
for (let p = 0.2; p <= 1; p += 0.02) {
  const tops = [1, 2, 3, 9].map((i) => 144 + 46 * i + rowBelow(4 + fall(140, p), 144, 144 + 46 * i, Math.min(i, 8), p).y)
  for (let i = 1; i < 3; i++) assert.ok(tops[i] - tops[i - 1] > 24, `rows ${i} cross at ${p}`)
}
console.log("overview-shape.check ok")
