/* The live stream is held for a frame and committed once, and nothing may
   overtake it: a plain `send`, an `open` and a second thread's chunks all keep
   arrival order. Node has no requestAnimationFrame, so the 100ms floor is the
   frame here.

     pnpm exec tsx --tsconfig tsconfig.app.json src/lib/thread/replay-buffer.check.mjs
*/
import assert from "node:assert"

import { makeReplaySink } from "./replay-buffer.ts"

const tick = () => new Promise((resolve) => setTimeout(resolve, 150))
const names = (actions) => actions.map((a) => (a.type === "batch" ? `[${a.actions.map((x) => x.n).join(",")}]` : a.n))

// Chunks within a frame are one commit.
{
  const seen = []
  const sink = makeReplaySink((a) => seen.push(a), () => false)
  sink.sendStream({ type: "update", n: 1 })
  sink.sendStream({ type: "update", n: 2 })
  sink.sendStream({ type: "update", n: 3 })
  assert.deepStrictEqual(seen, [], "nothing lands before the frame")
  await tick()
  assert.deepStrictEqual(names(seen), ["[1,2,3]"])
}

// A plain send takes the waiting chunks with it, ahead of itself.
{
  const seen = []
  const sink = makeReplaySink((a) => seen.push(a), () => false)
  sink.sendStream({ type: "update", n: 1 })
  sink.send({ type: "turn", n: "end" })
  assert.deepStrictEqual(names(seen), ["[1,end]"])
  await tick()
  assert.deepStrictEqual(names(seen), ["[1,end]"], "the frame finds nothing left to drain")
}

// A replay opening mid-frame starts its buffer with the waiting chunks.
{
  const seen = []
  const sink = makeReplaySink((a) => seen.push(a), () => false)
  sink.sendStream({ type: "update", n: 1 })
  sink.open()
  sink.send({ type: "reset", n: "reset" })
  await tick()
  assert.deepStrictEqual(seen, [], "held by the open buffer")
  sink.flush()
  assert.deepStrictEqual(names(seen), ["[1,reset]"])
}

// Two threads share the frame: each commits its own chunks once.
{
  const seen = []
  const a = makeReplaySink((x) => seen.push(["a", x]), () => false)
  const b = makeReplaySink((x) => seen.push(["b", x]), () => false)
  a.sendStream({ type: "update", n: 1 })
  b.sendStream({ type: "update", n: 2 })
  a.sendStream({ type: "update", n: 3 })
  await tick()
  assert.deepStrictEqual(
    seen.map(([who, x]) => `${who}${names([x])[0]}`),
    ["a[1,3]", "b2"]
  )
}

// Deaf drops, as before.
{
  const seen = []
  const sink = makeReplaySink((a) => seen.push(a), () => true)
  sink.sendStream({ type: "update", n: 1 })
  sink.send({ type: "x", n: 2 })
  await tick()
  assert.deepStrictEqual(seen, [])
}

console.log("replay-buffer: ok")
