/* The arrival queue: calls that land together wait their beat, nothing is
   reordered, and a replay is never queued.

     pnpm test:arrival-queue   (from deprecated/client/)
*/
import assert from "node:assert"

import { ARRIVAL_FLUSH, ARRIVAL_MIN_BEAT_MS, ARRIVAL_BEAT_MS, admit, beatFor } from "./arrival-queue.ts"

const tool = (id) => ({ id, kind: "tool" })
const text = (id) => ({ id, kind: "agent" })

// Already shown items pass; new calls wait from the first one on.
{
  const ids = new Set(["a"])
  const r = admit([text("a"), tool("b"), tool("c")], ids)
  assert.deepEqual(r, { cut: 1, waiting: 2 })
}

// Prose is let straight in when nothing waits ahead of it...
{
  const ids = new Set(["a"])
  const r = admit([tool("a"), text("b")], ids)
  assert.deepEqual(r, { cut: 2, waiting: 0 })
  assert.ok(ids.has("b"))
}

// ...and waits behind a call that is still waiting: order is never changed.
{
  const ids = new Set()
  const r = admit([tool("a"), text("b")], ids)
  assert.equal(r.cut, 0)
  assert.ok(!ids.has("b"), "prose after a waiting call is not let in ahead of it")
}

// A backlog past the flush is a replay: everything is let in at once.
{
  const ids = new Set()
  const many = Array.from({ length: ARRIVAL_FLUSH + 1 }, (_, i) => tool(`t${i}`))
  const r = admit(many, ids)
  assert.deepEqual(r, { cut: many.length, waiting: 0 })
  assert.equal(ids.size, many.length)
}

// The beat shortens as the queue grows, and has a floor.
assert.equal(beatFor(1), ARRIVAL_BEAT_MS)
assert.ok(beatFor(4) < beatFor(2))
assert.equal(beatFor(100), ARRIVAL_MIN_BEAT_MS)

console.log("arrival-queue: ok")
