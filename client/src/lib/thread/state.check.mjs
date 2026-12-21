/* The thread's state: one union, one precedence table, every surface a
   projection of it.

   What this pins is the *order*, which is the whole reason the file exists. The
   three ladders it replaced were each an ordered list of `if`s inside a
   function, so nothing said a reorder was a behaviour change and one was
   invisible until a thread read Idle in every list while its socket had died
   thirty seconds ago. Here every rung is stated and every disagreement between
   the old ladders is stated too.

     pnpm exec tsx --tsconfig tsconfig.app.json src/lib/thread/state.check.mjs
*/
import assert from "node:assert"

import { settle, settledBy, activityOf, agentStateOf, timingOf, ticking, PRECEDENCE } from "./state.ts"
import { createOwnsOpen } from "./phase.ts"

let passed = 0
const test = (name, fn) => {
  fn()
  passed++
  console.log(`ok  ${name}`)
}

/* A reading with nothing true about it: an idle thread, no turn, no trouble. */
const quiet = { phase: { kind: "idle" }, turnActive: false }

test("nothing at all is idle", () => {
  assert.strictEqual(settle(quiet).kind, "idle")
  assert.strictEqual(settle({ ...quiet, turnActive: true }).kind, "working")
})

test("the union names every rung the table can settle on", () => {
  /* Every rung's `name` is a member of the union, and every arm is reachable —
     a rung that can never fire is a rule nobody can read off the code. */
  const seen = new Set()
  const phase = (kind, extra = {}) => ({ ...quiet, phase: { kind, ...extra } })
  seen.add(settle(phase("failed", { title: "t", reason: "r", recover: "none" })).kind)
  seen.add(settle(phase("deleted")).kind)
  seen.add(settle(phase("parked", { since: 1 })).kind)
  seen.add(settle(phase("reconnecting", { attempt: 1, max: 5, nextAt: 1 })).kind)
  seen.add(settle(phase("archived")).kind)
  seen.add(settle(phase("replaying", { done: 1, total: 2 })).kind)
  seen.add(settle({ ...quiet, turnActive: true, hold: "failure" }).kind)
  seen.add(settle({ ...quiet, lastTurnFailed: true }).kind)
  seen.add(settle({ ...quiet, background: true }).kind)
  seen.add(settle({ ...quiet, turnActive: true, retrying: { attempt: 2 } }).kind)
  seen.add(settle({ ...quiet, turnActive: true, hold: "user" }).kind)
  seen.add(settle({ ...quiet, turnActive: true, sending: true }).kind)
  seen.add(settle({ ...quiet, turnActive: true, asking: true }).kind)
  seen.add(settle({ ...quiet, turnActive: true }).kind)
  seen.add(settle(quiet).kind)
  assert.deepStrictEqual([...seen].sort(), [
    "archived", "background", "failed", "held", "idle", "offline", "opening", "paused",
    "retrying", "sending", "stopped", "waiting", "working",
  ])
  /* And every name the table declares is a rung that is actually in the union. */
  for (const rung of PRECEDENCE) assert.ok(seen.has(rung.name), `${rung.name} is unreachable`)
})

/* ── The order itself ──
   Each of these is a precedence decision, and each would be silently wrong in
   the other order. */

test("a dead connection outranks everything a turn could be doing", () => {
  const reading = { phase: { kind: "parked", since: 0 }, turnActive: true, asking: true, retrying: { attempt: 2 } }
  assert.strictEqual(settle(reading).kind, "offline")
})

test("a failure phase outranks a parked one (nothing a retry can fix)", () => {
  assert.strictEqual(
    settle({ ...quiet, phase: { kind: "failed", title: "t", reason: "r", recover: "none" } }).kind,
    "stopped"
  )
})

test("an archive outranks an open, and an open outranks the turn", () => {
  assert.strictEqual(settle({ ...quiet, phase: { kind: "archived" }, turnActive: true }).kind, "archived")
  assert.strictEqual(
    settle({ ...quiet, phase: { kind: "starting" }, turnActive: true, asking: true }).kind,
    "opening"
  )
})

test("a held turn outranks the turn it is holding", () => {
  const reading = { ...quiet, turnActive: true, hold: "failure", asking: true, retrying: { attempt: 2 } }
  assert.strictEqual(settle(reading).kind, "held")
})

test("with the turn over: the failure, then the work it launched, then nothing", () => {
  assert.strictEqual(settle({ ...quiet, lastTurnFailed: true, background: true }).kind, "failed")
  assert.strictEqual(settle({ ...quiet, background: true }).kind, "background")
  assert.strictEqual(settle({ ...quiet, lastTurnFailed: true, turnActive: true }).kind, "working")
})

test("in a turn: backoff, then the reader's pause, then the unaccepted message, then the question", () => {
  const base = { ...quiet, turnActive: true }
  assert.strictEqual(settle({ ...base, retrying: { attempt: 2 }, asking: true }).kind, "retrying")
  assert.strictEqual(settle({ ...base, hold: "user", asking: true }).kind, "paused")
  assert.strictEqual(settle({ ...base, sending: true, asking: true }).kind, "sending")
  assert.strictEqual(settle({ ...base, asking: true }).kind, "waiting")
})

test("a first retry is not a blip worth changing the reading for", () => {
  /* `shownRetry` is the caller's filter (attempt >= 2); the table believes what
     it is handed. Asserted so the division stays visible. */
  assert.strictEqual(settle({ ...quiet, turnActive: true, retrying: { attempt: 1 } }).kind, "retrying")
})

/* ── The two projections, and the one place they may disagree ── */

test("a list says the question even behind a dead socket; the transcript would not", () => {
  /* The divergence the old ladders had, kept on purpose and stated once. The
     agent is still blocked on the question, so the list still needs you; the
     transcript says the connection because the question is not answerable. */
  const reading = { phase: { kind: "parked", since: 0 }, turnActive: false, asking: true }
  const situation = settle(reading)
  assert.strictEqual(situation.kind, "offline")
  assert.strictEqual(activityOf(situation, reading), "waiting")
})

test("without asking to be asked, a list says the connection", () => {
  const reading = { phase: { kind: "parked", since: 0 }, turnActive: false }
  assert.strictEqual(activityOf(settle(reading), reading), "offline")
})

test("every situation has one list word", () => {
  const word = (situation, reading = {}) => activityOf(situation, reading)
  assert.strictEqual(word({ kind: "idle" }), "idle")
  assert.strictEqual(word({ kind: "opening", phase: { kind: "starting" } }), "connecting")
  assert.strictEqual(word({ kind: "offline", phase: { kind: "reconnecting", attempt: 1, max: 5, nextAt: 0 } }), "reconnecting")
  assert.strictEqual(word({ kind: "offline", phase: { kind: "parked", since: 0 } }), "offline")
  assert.strictEqual(word({ kind: "stopped", phase: { kind: "deleted" } }), "gone")
  assert.strictEqual(word({ kind: "stopped", phase: { kind: "failed", title: "t", reason: "r", recover: "none" } }), "stopped")
  assert.strictEqual(word({ kind: "archived" }), "stopped")
  assert.strictEqual(word({ kind: "failed", item: null }), "failed")
  /* A held turn is still at work as far as a row is concerned. */
  assert.strictEqual(word({ kind: "held", error: null }), "running")
  assert.strictEqual(word({ kind: "paused" }), "running")
  assert.strictEqual(word({ kind: "working" }), "running")
  assert.strictEqual(word({ kind: "background" }), "running")
})

test("the dashboard's words: held is its own, and a dead process is an archive", () => {
  const state = (situation, reading) => agentStateOf(situation, reading)
  assert.strictEqual(state({ kind: "held", error: null }, { ...quiet, turnActive: true }), "held")
  assert.strictEqual(state({ kind: "working" }, { ...quiet, turnActive: true }), "running")
  assert.strictEqual(state({ kind: "waiting" }, { ...quiet, turnActive: true, asking: true }), "waiting")
  assert.strictEqual(state({ kind: "failed", item: null }, quiet), "failed")
  /* Exited, with no socket of this device's: the agent is gone. */
  assert.strictEqual(state({ kind: "idle" }, { ...quiet, exited: true }), "archived")
  /* Attached, it is merely idle — the process is there. */
  assert.strictEqual(state({ kind: "idle" }, { ...quiet, phase: { kind: "live" }, exited: true }), "idle")
  assert.strictEqual(state({ kind: "idle" }, quiet), "idle")
})

/* ── Time ── */

test("the clock is the open turn's, and the total is what has settled", () => {
  const thread = {
    turnActive: true,
    turnDuration: { a: 1000, b: 2500 },
    items: [
      { kind: "user", at: 10 },
      { kind: "agent" },
      { kind: "user", at: 99 },
    ],
  }
  assert.deepStrictEqual(timingOf(thread), { since: 99, settled: 3500 })
  assert.strictEqual(ticking(timingOf(thread)), true)
})

test("a settled turn is not a running clock, and a subagent's message is its own turn", () => {
  const settled = { turnActive: false, turnDuration: { a: 1000 }, items: [{ kind: "user", at: 10 }] }
  assert.deepStrictEqual(timingOf(settled), { since: null, settled: 1000 })
  assert.strictEqual(ticking(timingOf(settled)), false)
  const withChild = {
    turnActive: true,
    turnDuration: {},
    items: [
      { kind: "user", at: 5 },
      { kind: "user", at: 90, parentId: "child" },
    ],
  }
  assert.strictEqual(timingOf(withChild).since, 5)
})

test("no message, no clock — and no turn, no clock", () => {
  assert.deepStrictEqual(timingOf({ turnActive: true, turnDuration: {}, items: [] }), { since: null, settled: 0 })
  assert.strictEqual(ticking(null), false)
  assert.strictEqual(ticking(undefined), false)
})

/* A settled reading says which rung won, which is what the transcript's foot
   switches on — a name, never a re-derived boolean. */
test("settledBy names the rung that won", () => {
  assert.strictEqual(settledBy({ ...quiet, turnActive: true, asking: true }), "waiting")
  assert.strictEqual(settledBy(quiet), "idle")
})

test("a create owns the open while it is in flight, and takes it with fresh or revive", () => {
  const starting = { kind: "starting" }
  assert.strictEqual(createOwnsOpen(starting, {}), true, "the panel's unasked open waits")
  assert.strictEqual(createOwnsOpen(starting, { revive: true }), false, "ready()'s rescue gets through")
  assert.strictEqual(createOwnsOpen(starting, { fresh: true }), false, "the create's own attach gets through")
  assert.strictEqual(createOwnsOpen({ kind: "idle" }, {}), false, "nothing else is gated")
  assert.strictEqual(createOwnsOpen({ kind: "live" }, {}), false)
})

console.log(`\n${passed} passed`)
