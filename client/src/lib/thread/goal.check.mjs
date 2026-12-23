/* The session goal's client half: the socket hands `goal`, `caught_up.goal`,
   `caught_up.goalActions` and `session_config.goalActions` to their callbacks,
   and the reducer folds them as absolute state — a `caught_up` without a goal
   clears one, a `session_config` without `goalActions` takes the controls away,
   and `caught_up`'s word on the controls is the last one: after the replay's
   `session_config`s.

     pnpm exec tsx --tsconfig tsconfig.app.json src/lib/thread/goal.check.mjs
*/
import assert from "node:assert"

import { reducer } from "../store/reducer.ts"
import { initialState } from "../store/provider.tsx"
import { emptyThread } from "../store/thread.ts"
import { ThreadSocket } from "../thread-socket.ts"
import { foldCaughtUp } from "./replay.ts"

let passed = 0
const test = (name, fn) => {
  fn()
  passed++
  console.log(`ok  ${name}`)
}

const id = "t1"
const goal = { objective: "Ship the release", status: "active", iterations: 3, lastReason: "tests still red" }
const seeded = { ...initialState, threads: { [id]: { ...emptyThread } } }
const fold = (state, ...actions) => actions.reduce(reducer, state)
const threadOf = (state) => state.threads[id]

// ---- the reducer ----

test("a goal event sets the goal, and goal: null clears it", () => {
  let state = fold(seeded, { type: "goal", id, goal })
  assert.deepStrictEqual(threadOf(state).goal, goal)
  state = fold(state, { type: "goal", id, goal: null })
  assert.strictEqual(threadOf(state).goal, null)
})

test("no goal over no goal is the same state", () => {
  const state = fold(seeded, { type: "goal", id, goal: null })
  assert.strictEqual(state, seeded, "caught_up says it on every attach; nothing should re-render")
})

test("session_config goalActions is absolute: absent clears", () => {
  let state = fold(seeded, { type: "session-config", id, modes: null, goalActions: ["set", "clear"] })
  assert.deepStrictEqual(threadOf(state).goalActions, ["set", "clear"])
  state = fold(state, { type: "session-config", id, modes: null, canPause: true })
  assert.deepStrictEqual(threadOf(state).goalActions, [], "a config without the field means no controls")
  assert.strictEqual(threadOf(state).canPause, true)
})

test("a session_config leaves the goal itself alone", () => {
  const state = fold(
    seeded,
    { type: "goal", id, goal },
    { type: "session-config", id, modes: null }
  )
  assert.deepStrictEqual(threadOf(state).goal, goal)
})

// ---- the socket ----

/* Every callback recorded by name, so the test reads which one `handle` reached
   and with what. The socket is never connected: `handle` is the one parser,
   and a frame handed to it is a frame off the wire. */
const recorder = () => {
  const calls = []
  const callbacks = new Proxy({}, { get: (_t, name) => (...args) => calls.push([name, args]) })
  return { calls, callbacks }
}
const socketWith = (callbacks) => new ThreadSocket(id, { url: "http://x", token: "t" }, callbacks)
const named = (calls, name) => calls.filter(([n]) => n === name).map(([, args]) => args)

test("the goal event reaches onGoal, a cleared one as null", () => {
  const { calls, callbacks } = recorder()
  const socket = socketWith(callbacks)
  socket.handle({ ev: "goal", goal })
  socket.handle({ ev: "goal", goal: null })
  assert.deepStrictEqual(named(calls, "onGoal"), [[goal], [null]])
})

test("caught_up hands over the goal, background and goalActions; absent is none", () => {
  const { calls, callbacks } = recorder()
  const socket = socketWith(callbacks)
  socket.handle({ ev: "caught_up", cursor: 4, promptActive: false, goal, background: true, goalActions: ["set", "clear"] })
  socket.handle({ ev: "caught_up", cursor: 4, promptActive: false })
  const [first, second] = named(calls, "onCaughtUp")
  assert.deepStrictEqual(first.slice(-5, -1), [true, goal, ["set", "clear"], null])
  assert.deepStrictEqual(second.slice(-5, -1), [false, null, [], null])
})

/* Not a goal, but handed over beside one: the background shell jobs, so a peer
   attaching mid-run sees what the thread is busy with. */
test("caught_up hands over the background shells, absent as none; the shells event reaches onShells", () => {
  const { calls, callbacks } = recorder()
  const socket = socketWith(callbacks)
  const shells = [{ id: "shell-1", command: "pnpm test", startedAt: 1, tail: "12 passed", toolCallId: "call-1" }]
  socket.handle({ ev: "caught_up", cursor: 4, promptActive: false, background: true, shells })
  socket.handle({ ev: "caught_up", cursor: 4, promptActive: false })
  const [first, second] = named(calls, "onCaughtUp")
  assert.deepStrictEqual(first.at(-1), shells)
  assert.deepStrictEqual(second.at(-1), [])
  socket.handle({ ev: "shells", shells: [] })
  assert.deepStrictEqual(named(calls, "onShells"), [[[]]])
})

test("session_config passes goalActions through, absent as undefined", () => {
  const { calls, callbacks } = recorder()
  const socket = socketWith(callbacks)
  socket.handle({ ev: "session_config", seq: 1, goalActions: ["set", "pause", "resume", "clear"] })
  socket.handle({ ev: "session_config", seq: 2 })
  const [first, second] = named(calls, "onSessionConfig")
  assert.deepStrictEqual(first.at(-1), ["set", "pause", "resume", "clear"])
  assert.strictEqual(second.at(-1), undefined)
})

test("goal-actions is absolute, and the same list is the same state", () => {
  let state = fold(seeded, { type: "goal-actions", id, goalActions: ["set", "clear"] })
  assert.deepStrictEqual(threadOf(state).goalActions, ["set", "clear"])
  assert.strictEqual(fold(state, { type: "goal-actions", id, goalActions: ["set", "clear"] }), state)
  state = fold(state, { type: "goal-actions", id, goalActions: [] })
  assert.deepStrictEqual(threadOf(state).goalActions, [])
})

// ---- the folds ----

/* A fold context over a plain store, buffered the way the replay sink is:
   `send` holds the action and `flush` commits the batch in order, so a fold
   reading `getState` mid-batch sees what was committed before it. */
const foldCtx = (initial) => {
  let state = initial
  let pending = []
  const commit = () => {
    state = pending.reduce(reducer, state)
    pending = []
  }
  const sink = {
    send: (action) => void pending.push(action),
    flush: commit,
    open: () => {},
    commit,
  }
  const host = {
    id,
    state: { cursor: 0, restarting: false, seamless: false, promptActiveAtLoad: false, backgroundAtLoad: false },
    getState: () => state,
    isCurrent: () => true,
    apply: () => {},
  }
  return { ctx: { host, sink, owner: () => null, carried: [], drawn: new Map(), attachedArchived: false }, now: () => state }
}
const caughtUp = (ctx, { goal: g = null, goalActions } = {}) =>
  foldCaughtUp(ctx, 9, false, [], { paused: false }, null, null, null, null, false, g, goalActions)

test("a retired thread's replayed offer is taken back by caught_up", () => {
  const { ctx, now } = foldCtx(seeded)
  // The journal's last session_config is the dead process's, still naming set.
  ctx.sink.send({ type: "session-config", id, modes: null, goalActions: ["set", "clear"] })
  caughtUp(ctx) // no live process: no goalActions
  assert.deepStrictEqual(threadOf(now()).goalActions, [], "no process to set a goal on")
})

test("a live process's offer stands over a replay that held no session_config", () => {
  const { ctx, now } = foldCtx(seeded)
  caughtUp(ctx, { goal, goalActions: ["set", "pause", "resume", "clear"] })
  assert.deepStrictEqual(threadOf(now()).goalActions, ["set", "pause", "resume", "clear"])
  assert.deepStrictEqual(threadOf(now()).goal, goal)
})

console.log(`\n${passed} passed`)
