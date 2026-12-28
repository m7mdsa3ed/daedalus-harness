/* The pin's decision on a scroll event (`nextPinned`): an upward gesture
   unpins even inside the edge, while reaching the bottom re-pins.

     pnpm test:follow-pin   (from deprecated/client/)
*/
import assert from "node:assert"

import { nextPinned } from "./follow-pin.ts"

// Scrolling up by a small step while a turn streams must unpin even though the
// viewport is still inside the generous edge.
assert.equal(
  nextPinned(true, { atBottom: true, movedUp: true, gesturing: true }),
  false,
  "an upward gesture inside the edge unpins"
)

// A scroll with no recent gesture (growth settling, our own correction) never
// unpins a pinned viewport, even when it is not at the bottom.
assert.equal(
  nextPinned(true, { atBottom: false, movedUp: false, gesturing: false }),
  true,
  "a layout scroll does not unpin"
)

// Reaching the bottom by any means re-pins when the gesture is downward or
// absent, so the reader resumes following without another press.
assert.equal(
  nextPinned(false, { atBottom: true, movedUp: false, gesturing: true }),
  true,
  "scrolling back down to the bottom re-pins"
)
assert.equal(
  nextPinned(false, { atBottom: true, movedUp: false, gesturing: false }),
  true,
  "the bottom re-pins without a gesture"
)

// A gesture mid-transcript moving away leaves an unpinned viewport unpinned; a
// downward gesture that has not reached the bottom does too.
assert.equal(
  nextPinned(false, { atBottom: false, movedUp: true, gesturing: true }),
  false
)
assert.equal(
  nextPinned(false, { atBottom: false, movedUp: false, gesturing: true }),
  false
)
