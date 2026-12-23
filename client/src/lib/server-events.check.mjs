/* The server events socket's client half: the `liveStatus` slice, the order
   the three sources are believed in (live socket > events socket > row), a
   stale list refresh never overriding a newer status, the row overlay's
   identity, and where each hint goes.

     pnpm exec tsx --tsconfig tsconfig.app.json src/lib/server-events.check.mjs
*/
import assert from "node:assert"

import { reducer } from "./store/reducer.ts"
import { initialState } from "./store/provider.tsx"
import { emptyThread } from "./store/thread.ts"
import { recordSession } from "./server-map.ts"
import {
  agentStateIn,
  backgroundOf,
  heldOf,
  liveOf,
  liveSessions,
  threadStatus,
  turnActiveOf,
  withLive,
} from "./thread/statuses.ts"
import { applyServerEvent, debounced, eventsUrl } from "./server-events.ts"
import { gitSummaryKey, pendingKey, threadInboxKey, workflowRunKey } from "./queries/keys.ts"

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed++
  console.log(`ok  ${name}`)
}

const status = (over = {}) => ({
  promptActive: false,
  backgroundActive: false,
  waiting: false,
  held: false,
  exited: false,
  lastActivityAt: 1000,
  ...over,
})
const row = (id, over = {}) => ({
  id,
  serverId: "s1",
  profileId: "p",
  projectId: "proj",
  agentId: "a",
  model: "",
  effort: "",
  title: id,
  createdAt: 1,
  lastActivityAt: 500,
  deletedAt: null,
  attached: false,
  peerCount: 0,
  exited: false,
  promptActive: false,
  cursor: 0,
  ...over,
})
const live = { ...emptyThread, phase: { kind: "live" } }
const page = (sessions) => ({ type: "session-page", serverId: "s1", sessions, ids: sessions.map((s) => s.id), total: sessions.length, reset: true })
const run = (...actions) => actions.reduce(reducer, initialState)

// ---- the reducer slice ----

await test("hello replaces that server's map and leaves another server's", () => {
  let state = run(
    { type: "live-hello", serverId: "s1", statuses: { a: status(), b: status() } },
    { type: "live-hello", serverId: "s2", statuses: { x: status() } }
  )
  state = reducer(state, { type: "live-hello", serverId: "s1", statuses: { c: status({ promptActive: true }) } })
  assert.deepStrictEqual(Object.keys(state.liveStatus.s1), ["c"], "the old snapshot is gone, not merged")
  assert.deepStrictEqual(Object.keys(state.liveStatus.s2), ["x"])
})

await test("thread_status sets one record; one for a server with no snapshot is ignored", () => {
  let state = run({ type: "live-hello", serverId: "s1", statuses: { a: status() } })
  state = reducer(state, { type: "live-status", serverId: "s1", id: "b", status: status({ waiting: true }) })
  assert.strictEqual(state.liveStatus.s1.b.waiting, true)
  assert.strictEqual(state.liveStatus.s1.a.waiting, false, "the others are untouched")
  const before = state
  state = reducer(state, { type: "live-status", serverId: "s9", id: "z", status: status() })
  assert.strictEqual(state, before, "no hello, no map, nothing to set")
})

await test("thread_gone deletes; a drop forgets the server; forget-server takes it too", () => {
  let state = run(
    { type: "live-hello", serverId: "s1", statuses: { a: status(), b: status() } },
    { type: "live-hello", serverId: "s2", statuses: { x: status() } },
    { type: "live-gone", serverId: "s1", id: "a" }
  )
  assert.deepStrictEqual(Object.keys(state.liveStatus.s1), ["b"])
  const same = reducer(state, { type: "live-gone", serverId: "s1", id: "nope" })
  assert.strictEqual(same, state, "an unknown id is a no-op")
  state = reducer(state, { type: "live-drop", serverId: "s1" })
  assert.ok(!("s1" in state.liveStatus), "the socket dropped: nothing it said is believed")
  state = reducer(state, { type: "forget-server", id: "s2" })
  assert.deepStrictEqual(state.liveStatus, {})
})

await test("the slice is never written into the rows", () => {
  const state = run(page([row("a")]), { type: "live-status", serverId: "s1", id: "a", status: status({ promptActive: true }) })
  const withHello = run(page([row("a")]), { type: "live-hello", serverId: "s1", statuses: { a: status({ promptActive: true }) } })
  assert.strictEqual(state.sessions[0].promptActive, false, "no snapshot yet, and still no row patch")
  assert.strictEqual(withHello.sessions[0].promptActive, false, "the row stays the server's snapshot")
})

// ---- the order the sources are believed in ----

await test("a live socket beats the events socket and the row", () => {
  const session = row("a", { promptActive: true, waiting: true })
  const rec = status({ promptActive: true, waiting: true, held: true, backgroundActive: true })
  const thread = { ...live, turnActive: false }
  assert.strictEqual(turnActiveOf(session, thread, rec), false)
  assert.strictEqual(threadStatus(session, thread, rec), "idle")
  assert.strictEqual(heldOf(session, thread, rec), false)
  assert.strictEqual(backgroundOf(session, thread, rec), false)
})

await test("without a live socket the events socket beats the row", () => {
  const session = row("a", { promptActive: false, held: false, exited: true })
  assert.strictEqual(threadStatus(session, undefined, status({ promptActive: true })), "running")
  assert.strictEqual(threadStatus(session, undefined, status({ waiting: true })), "waiting")
  assert.strictEqual(threadStatus(row("b", { promptActive: true }), undefined, status()), "idle", "a running row the server says is idle")
  assert.strictEqual(heldOf(session, undefined, status({ held: true })), true)
  assert.strictEqual(backgroundOf(session, undefined, status({ backgroundActive: true })), true)
  const read = { ...emptyThread, phase: { kind: "read" }, turnActive: false }
  assert.strictEqual(threadStatus(session, read, status({ promptActive: true })), "running", "an HTTP-read thread's false is only its snapshot")
})

await test("this device's own send, still opening, is not undone by the events socket", () => {
  const opening = { ...emptyThread, phase: { kind: "starting" }, turnActive: true }
  assert.strictEqual(turnActiveOf(row("a"), opening, status()), true)
})

await test("with no events record the row is the fallback", () => {
  assert.strictEqual(threadStatus(row("a", { promptActive: true }), undefined, undefined), "running")
  assert.strictEqual(threadStatus(row("a", { waiting: true }), undefined, undefined), "waiting")
  assert.strictEqual(heldOf(row("a", { held: true }), undefined, undefined), true)
})

await test("a stale refresh reply does not override a newer status", () => {
  // The status frame lands first; the list read before it lands after.
  let state = run(
    page([row("a", { promptActive: false })]),
    { type: "live-hello", serverId: "s1", statuses: { a: status() } },
    { type: "live-status", serverId: "s1", id: "a", status: status({ promptActive: true, lastActivityAt: 9000 }) },
    page([row("a", { promptActive: false, lastActivityAt: 500 })])
  )
  assert.strictEqual(agentStateIn(state, state.sessions[0]), "running")
  assert.strictEqual(liveSessions(state)[0].lastActivityAt, 9000, "the list sorts by the newer clock")
  // And the reverse: a stale row claiming a turn the server has since ended.
  state = run(
    { type: "live-hello", serverId: "s1", statuses: { a: status({ promptActive: false }) } },
    page([row("a", { promptActive: true })])
  )
  assert.strictEqual(agentStateIn(state, state.sessions[0]), "idle")
  // Once the socket drops, the row is believed again.
  state = reducer(state, { type: "live-drop", serverId: "s1" })
  assert.strictEqual(agentStateIn(state, state.sessions[0]), "running")
})

await test("exited comes from the events socket too", () => {
  const state = run(page([row("a", { exited: false })]), { type: "live-hello", serverId: "s1", statuses: { a: status({ exited: true }) } })
  assert.strictEqual(agentStateIn(state, state.sessions[0]), "archived")
})

await test("no events socket open: no lookup, no record", () => {
  assert.strictEqual(liveOf({}, { id: "a", serverId: "s1" }), undefined)
})

await test("a primary row without a serverId is found through the server map", () => {
  recordSession("p1", "primary")
  const liveStatus = { primary: { p1: status({ promptActive: true }) } }
  assert.strictEqual(liveOf(liveStatus, { id: "p1" })?.promptActive, true)
  assert.strictEqual(liveOf(liveStatus, { id: "unknown" }), undefined)
})

// ---- the overlay ----

await test("the overlay keeps identity while nothing moved", () => {
  const a = row("a", { lastActivityAt: 1000 })
  assert.strictEqual(withLive(a, undefined), a, "no record, the row itself")
  assert.strictEqual(withLive(a, status()), a, "a record that agrees, the row itself")
  const rec = status({ promptActive: true })
  const over = withLive(a, rec)
  assert.notStrictEqual(over, a)
  assert.strictEqual(over.promptActive, true)
  assert.strictEqual(withLive(a, rec), over, "the same pair, the same object")
  const state = { sessions: [a, row("b")], liveStatus: { s1: { a: rec } } }
  const first = liveSessions(state)
  assert.strictEqual(liveSessions(state, first), first, "an unchanged list is the previous array")
  assert.strictEqual(first[1], state.sessions[1])
})

// ---- hints ----

await test("each hint invalidates its own key family; sessions asks for a refresh", () => {
  const server = { id: "s1", name: "one", url: "http://x", token: "t" }
  const invalidated = []
  const dispatched = []
  let refreshes = 0
  const sinks = {
    dispatch: (a) => dispatched.push(a),
    invalidate: (k) => invalidated.push(JSON.stringify(k)),
    refreshSessions: () => refreshes++,
  }
  applyServerEvent(server, {
    ev: "invalidate",
    hints: [
      { key: "pending" },
      { key: "gitSummary" },
      { key: "workflowRun", sessionId: "sess", runId: "run" },
      { key: "threadInbox", sessionId: "sess" },
      { key: "sessions" },
    ],
  }, sinks)
  assert.deepStrictEqual(invalidated, [
    JSON.stringify(pendingKey(server)),
    JSON.stringify(gitSummaryKey(server)),
    JSON.stringify(workflowRunKey(server, "sess", "run")),
    JSON.stringify(threadInboxKey(server, "sess")),
  ])
  assert.strictEqual(refreshes, 1)
  applyServerEvent(server, { ev: "hello", statuses: { a: status() } }, sinks)
  applyServerEvent(server, { ev: "thread_status", id: "a", status: status({ held: true }) }, sinks)
  applyServerEvent(server, { ev: "thread_gone", id: "a" }, sinks)
  assert.deepStrictEqual(dispatched.map((a) => a.type), ["live-hello", "live-status", "live-gone"])
  assert.ok(dispatched.every((a) => a.serverId === "s1"))
})

await test("a burst of sessions hints is one refresh", async () => {
  let calls = 0
  const d = debounced(() => calls++, 30)
  d.request()
  d.request()
  d.request()
  assert.strictEqual(calls, 0)
  await new Promise((r) => setTimeout(r, 80))
  assert.strictEqual(calls, 1)
  d.request()
  d.cancel()
  await new Promise((r) => setTimeout(r, 80))
  assert.strictEqual(calls, 1, "a cancel drops the pending call")
})

await test("browserHost=1 is said only by a desktop app that runs its browser here", () => {
  const server = { id: "s1", url: "http://localhost:4001", token: "t" }
  const had = globalThis.window
  try {
    globalThis.window = { desktop: { browser: {} } }
    assert.strictEqual(new URL(eventsUrl(server, true)).searchParams.get("browserHost"), "1")
    assert.strictEqual(new URL(eventsUrl(server, false)).searchParams.get("browserHost"), null, "off: no claim to wait for")
    assert.strictEqual(new URL(eventsUrl(server)).searchParams.get("browserHost"), "1", "the stored pick defaults on")
    globalThis.window = {}
    assert.strictEqual(new URL(eventsUrl(server, true)).searchParams.get("browserHost"), null, "no bridge: never said")
  } finally {
    if (had === undefined) delete globalThis.window
    else globalThis.window = had
  }
})

console.log(`\n${passed} passed`)
