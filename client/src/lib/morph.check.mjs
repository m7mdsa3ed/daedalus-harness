// Self-check for lib/morph.ts, the parts that need no DOM: the flight's spring
// and the rule that says two strings are one message. The flights themselves
// are a browser's to check. Run: pnpm test:morph
import assert from "node:assert/strict"
import { arrivalClass, arrivesIn, foldFrame, referencedVars, sameWords, springAt, titleSettles } from "./morph.ts"

// The spring starts at rest, ends exactly on its target, and never stalls.
assert.equal(springAt(0), 0)
assert.equal(springAt(1), 1)
assert.equal(springAt(-1), 0, "before the flight is the start")
assert.equal(springAt(2), 1, "after the flight is the end")
assert.ok(springAt(0.25) > 0.6, "most of the distance is covered in the first quarter")

// It overshoots a little (the prototypes' --spring) and never by much: a
// bubble that sails past its row and comes back reads as a bounce, not a land.
let peak = 0
for (let i = 0; i <= 1000; i++) peak = Math.max(peak, springAt(i / 1000))
assert.ok(peak > 1 && peak < 1.03, `overshoot stays under 3% (${peak})`)

// The last frame before the end is already on the target, so snapping to it
// moves nothing a reader could see.
assert.ok(Math.abs(springAt(0.99) - 1) < 0.005, "the flight has settled before it is cut")

// One message, however its whitespace was folded on the way.
assert.ok(sameWords("fix  the\nbug", "fix the bug"))
assert.ok(sameWords("  fix the bug ", "fix the bug"))
// What is sent may trail blocks the box never showed.
assert.ok(sameWords("fix the bug", "fix the bug\n\n<context>\nfile\n</context>"))
assert.ok(sameWords("fix the bug\n\n<tasks>t</tasks>", "fix the bug"))
// Different messages are different, and nothing is not a prefix of something.
assert.ok(!sameWords("fix the bug", "ship the fix"))
assert.ok(!sameWords("", "fix the bug"))
assert.ok(!sameWords("fix the bug", " "))
assert.ok(sameWords("", " "), "two empty boxes are the same box")

// A step's detail, as its mark: a 24x20 mark column holds a 20px disc, 4px in
// from the detail's start edge and one row above it.
const detail = { left: 100, top: 228, width: 600, height: 0 }
const mark = { left: 104, top: 202, width: 20, height: 24 }
assert.deepEqual(foldFrame(detail, mark), { dx: 0, dy: -14, left: 4, right: 576, radius: 10 })
// A run's stack of marks is wider than it is tall: the box folds to that pill.
assert.deepEqual(foldFrame(detail, { left: 100, top: 202, width: 44, height: 24 }), { dx: 0, dy: -14, left: 0, right: 556, radius: 12 })
// Right-to-left: the mark is at the row's end, so the box clips from its start.
assert.deepEqual(foldFrame(detail, { left: 676, top: 202, width: 20, height: 24 }), { dx: 0, dy: -14, left: 576, right: 4, radius: 10 })
// A mark outside the box's width is reached by sliding, never by a negative clip.
assert.deepEqual(foldFrame(detail, { left: 60, top: 202, width: 20, height: 24 }), { dx: -40, dy: -14, left: 0, right: 580, radius: 10 })
// A box narrower than its mark clips nothing.
assert.deepEqual(foldFrame({ left: 0, top: 0, width: 12, height: 0 }, { left: 0, top: -24, width: 20, height: 24 }), { dx: 0, dy: -12, left: 0, right: 0, radius: 10 })
// No mark on screen, or no box: nothing to draw.
assert.equal(foldFrame(detail, { left: 0, top: 0, width: 0, height: 0 }), null)
assert.equal(foldFrame(detail, { left: 0, top: 0, width: 20, height: 0 }), null)
assert.equal(foldFrame({ left: 0, top: 0, width: 0, height: 0 }, mark), null)

// A copy in flight carries the variables its own declarations read, because a
// dock tab's size lives in its strip's (`var(--dock-control-h)`) and resolving
// it outside the strip gave a 32px control at 20px. Each name once.
assert.deepEqual([...referencedVars("width:var(--dock-control-h);height:var(--dock-tab-h)")], ["--dock-control-h", "--dock-tab-h"])
assert.deepEqual([...referencedVars("padding:var(--tab-pad, 0.5rem)")], ["--tab-pad"], "a fallback is not the name")
assert.deepEqual([...referencedVars("color:var(--a);gap:var(--a)")], ["--a"], "a name read twice travels once")
assert.deepEqual([...referencedVars("color:red;width:10px")], [], "an ordinary declaration names nothing")
assert.deepEqual([...referencedVars("shadow:var( --x )")], ["--x"], "whitespace inside var() is allowed")

// A step's title is swapped as a new sentence only where the step settles onto
// different words. A command streaming in never is: the row is still running.
let streamed = { active: true, title: "" }
for (const next of ["npm", "npm run", "npm run build"]) {
  assert.ok(!titleSettles(streamed, { active: true, title: next }), "a streaming title is rewritten in place")
  streamed = { active: true, title: next }
}
assert.ok(titleSettles(streamed, { active: false, title: "Built in 4s" }))
assert.ok(!titleSettles(streamed, { active: false, title: "npm run build" }), "settling on the same words swaps nothing")
// Settled already, or starting to run: a change is not a settle.
assert.ok(!titleSettles({ active: false, title: "a" }, { active: false, title: "b" }))
assert.ok(!titleSettles({ active: false, title: "a" }, { active: true, title: "b" }))
// A node is a new object every render, so it is never a reason to remount.
assert.ok(!titleSettles({ active: true, title: {} }, { active: false, title: {} }))

// Which rows arrive as steps: the work rows, and nothing the reader wrote or
// the agent said as an answer.
assert.ok(arrivesIn("tool") && arrivesIn("thought") && arrivesIn("run") && arrivesIn("tool-group") && arrivesIn("script"))
assert.ok(!arrivesIn("agent"), "an answer grows as it streams, not as it lands")
assert.ok(!arrivesIn("user"), "a user message lands through its own morph")
assert.ok(!arrivesIn("notice") && !arrivesIn("error"))

// The entrance a row wears: none when it is not news, one class when it just
// rises, two when it arrives as a step with the newest-row wash.
assert.equal(arrivalClass(false, true), undefined, "a replay plays nothing")
assert.equal(arrivalClass(true, false), "harness-item-in")
assert.equal(arrivalClass(true, true), "harness-item-in harness-row-arrive")

console.log("morph: ok")
