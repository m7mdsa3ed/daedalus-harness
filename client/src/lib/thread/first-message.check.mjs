/* A thread's first message is drawn before the thread exists, and the attach that
   follows replays it from the journal. What that must not do is redraw it: the
   row keeps its id, or React mounts a second bubble under the flight landing on
   the first. And a list read while the create is in flight must not take the
   title back.

     pnpm exec tsx --tsconfig tsconfig.app.json src/lib/thread/first-message.check.mjs
*/
import assert from "node:assert"

import { reducer } from "../store/reducer.ts"
import { emptyThread } from "../store/thread.ts"
import { drawnTurns } from "./carry.ts"
import { newFoldState } from "./fold-context.ts"
import { makeReplaySink } from "./replay-buffer.ts"
import { foldAttached, foldCaughtUp } from "./replay.ts"

const id = "t1"
const row = { id, serverId: "s", title: "hello there", agentId: "a", profileId: "p", projectId: "x", createdAt: 1, lastActivityAt: 1 }
let state = { sessions: [row], sessionWindows: {}, sessionWindow: { ids: [], total: 0 }, threads: { [id]: emptyThread }, servers: {}, liveStatus: {} }
const dispatch = (action) => {
  state = reducer(state, action)
}
const users = () => state.threads[id].items.filter((item) => item.kind === "user")

const fold = newFoldState()
fold.seamless = true
const ctx = {
  host: { id, dispatch, getState: () => state, state: fold, phaseNow: () => ({ kind: "attaching" }), isCurrent: () => true, apply: () => {} },
  sink: makeReplaySink(dispatch, () => false),
  owner: () => ({}),
  carried: [],
  drawn: new Map(),
  attachedArchived: false,
}
// The turn's own line is `onTurnStarted` in callbacks.ts, which needs a browser to import.
const replay = (turns) => {
  foldAttached(ctx, { from: 0, to: 9, resumed: false, archived: false }, undefined)
  for (const [turnId, text] of turns) ctx.sink.send({ type: "user-message", id, itemId: ctx.drawn.get(turnId)?.shift(), text, turnId })
  foldCaughtUp(ctx, 9, true, [], { paused: false }, null, null, null, null, false)
}

// The bubble the send drew, acknowledged, then replayed: one row, the same row.
dispatch({ type: "user-message", id, text: "hello there", local: true, sending: true })
dispatch({ type: "tag-user-turn", id, turnId: "turn-1" })
const drawn = users()[0].id
replay([["turn-1", "hello there"]])
assert.deepStrictEqual(users().map((item) => item.id), [drawn], "the replayed message is the row on screen")

// A turn steered into is two rows, and each keeps its own.
dispatch({ type: "user-message", id, text: "and this", turnId: "turn-1" })
const both = users().map((item) => item.id)
assert.deepStrictEqual([...drawnTurns(state.threads[id].items)], [["turn-1", both]])
replay([["turn-1", "hello there"], ["turn-1", "and this"], ["turn-2", "new here"]])
assert.deepStrictEqual(users().slice(0, 2).map((item) => item.id), both)
assert.strictEqual(new Set(users().map((item) => item.id)).size, 3, "a message not drawn yet gets an id of its own")

// A list read before the server has named the thread.
const page = (title) => dispatch({ type: "session-page", serverId: "s", sessions: [{ ...row, title }], ids: [id], total: 1, reset: true })
page("New thread")
assert.strictEqual(state.sessions[0].title, "hello there")
page("Named by the agent")
assert.strictEqual(state.sessions[0].title, "Named by the agent")

console.log("first-message: ok")
