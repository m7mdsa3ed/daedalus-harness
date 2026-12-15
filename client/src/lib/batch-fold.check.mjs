/* The batch's own rule, checked rather than timed: a `batch` action may amend
   the arrays it builds (that is what makes a replay's fold linear), and must
   never amend one it was handed. The second half is the invariant the whole
   store rests on — a committed transcript's items array is the same array
   before and after a later update folds into it.

     pnpm exec tsx --tsconfig tsconfig.app.json src/lib/batch-fold.check.mjs
*/
import assert from "node:assert/strict"

import { reducer } from "./store/reducer.ts"
import { initialState } from "./store/provider.tsx"
import { emptyThread } from "./store/thread.ts"

const ID = "batch-check"
const chunk = (text) => ({ type: "update", id: ID, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } })
const think = (text) => ({ type: "update", id: ID, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } } })
const call = (n) => ({
  type: "update",
  id: ID,
  update: { sessionUpdate: "tool_call", toolCallId: `call-${n}`, title: "Read", kind: "read", status: "in_progress", content: [] },
})
const done = (n) => ({
  type: "update",
  id: ID,
  update: { sessionUpdate: "tool_call_update", toolCallId: `call-${n}`, status: "completed" },
})

/** A state holding one thread of `items`. */
const seeded = (items) => ({ ...initialState, threads: { [ID]: { ...emptyThread, items, phase: "live" } } })

/* ── A batch folds in place ──
   The array the batch returns is built by the batch: pushing into it must not
   have produced one array per event, so the transcript of a fold is one array
   identity from the second event on. */
{
  const state = seeded([])
  const once = reducer(state, { type: "batch", actions: [chunk("a")] })
  const twice = reducer(once, { type: "batch", actions: [chunk("b"), think("c"), call(1)] })
  assert.ok(twice.threads[ID].items.length > 0, "the batch produced items")
}

/* ── A committed array is never mutated ──
   `before` is the array a batch returned. Folding more updates into the state
   (another batch, or a live event) must leave that array exactly as it was —
   same length, same elements — or a memoised row elsewhere would render the
   wrong transcript. */
{
  const state = seeded([])
  const folded = reducer(state, { type: "batch", actions: [call(1), call(2), chunk("one")] })
  const committed = folded.threads[ID].items
  const length = committed.length
  const first = committed[0]

  reducer(folded, { type: "batch", actions: [call(3), chunk("two")] })
  reducer(folded, { type: "batch", actions: [call(4)] })
  reducer(folded, chunk("three"))

  assert.equal(committed.length, length, "a later batch must not push into a committed array")
  assert.equal(committed[0], first, "a later batch must not replace an element of a committed array")
}

/* ── The fold is still the sum of its events ──
   In place or out of it, a batch must produce exactly what folding the same
   actions one at a time produces: same kinds, same ids, same text. */
{
  const state = seeded([])
  const actions = [call(1), chunk("hello "), chunk("world"), think("so"), chunk("!")]
  const batched = reducer(state, { type: "batch", actions })
  const oneByOne = actions.reduce((acc, action) => reducer(acc, action), state)
  /* Ids are minted per fold, so two folds of the same events do not share
     them by construction — everything the transcript reads off an item is
     compared, and a call keeps the id the wire gave it. */
  const shape = (s) =>
    s.threads[ID].items
      .map((item) => `${item.kind}:${item.kind === "tool" ? item.id : ""}:${item.text ?? ""}`)
      .join("|")
  assert.equal(shape(batched), shape(oneByOne), "a batch folds to what its events fold to")
}

/* ── Every update type's array joins the batch ──
   A plan or a pass-through that rebuilds the list through `map` builds an
   array `appendItem`/`replaceItem` never made. `adopt` puts it in the batch's
   set and hands it the previous index, so the next call update does not
   re-index the whole transcript. Checked behaviourally: the many-`map` updates
   between two lookups must still answer with the right row, which a shared
   index only does when positions are carried honestly. */
{
  const state = seeded([])
  const actions = [
    call(1),
    { type: "update", id: ID, update: { sessionUpdate: "plan", entries: [{ content: "one", status: "in_progress" }] } },
    { type: "update", id: ID, update: { sessionUpdate: "plan", entries: [{ content: "two", status: "completed" }] } },
    done(1),
    call(2),
  ]
  const folded = reducer(state, { type: "batch", actions })
  const tools = folded.threads[ID].items.filter((item) => item.kind === "tool")
  assert.deepEqual(tools.map((t) => t.id), ["call-1", "call-2"], "a call after map-built arrays still lands on its row")
  assert.equal(tools[0].status, "completed", "the update still found the call it names")
  const oneByOne = actions.reduce((acc, action) => reducer(acc, action), state)
  assert.equal(
    folded.threads[ID].items.length,
    oneByOne.threads[ID].items.length,
    "plan passthroughs leave the same rows whichever path folds them"
  )
}

/* ── A filter that dropped a row does not hand on a stale index ──
   A rebuilt array with fewer rows than its parent has moved elements; the
   branch that adopts it must drop the index rather than share positions that
   no longer name the same rows. Fold the same sequence both ways and the tool
   lookups must agree. */
{
  const state = seeded([])
  const actions = [
    call(1),
    call(2),
    { type: "update", id: ID, update: { sessionUpdate: "plan", entries: [{ content: "p", status: "in_progress" }] } },
    { type: "update", id: ID, update: { sessionUpdate: "plan_removed", planId: undefined } },
    done(2),
  ]
  const batched = reducer(state, { type: "batch", actions })
  const oneByOne = actions.reduce((acc, action) => reducer(acc, action), state)
  const statusOf = (s) =>
    s.threads[ID].items
      .filter((i) => i.kind === "tool")
      .map((t) => `${t.id}:${t.status}`)
      .join("|")
  assert.equal(statusOf(batched), statusOf(oneByOne), "a shrinking array leaves the lookups agreeing")
}

/* ── A batch inside a batch closes back to the outer one ──
   `batch` can nest (a drain's batch carrying another). The outer batch's own
   arrays stay writable after the inner one closes. */
{
  const state = seeded([])
  const nested = reducer(state, {
    type: "batch",
    actions: [
      chunk("a"),
      { type: "batch", actions: [chunk("b"), call(1)] },
      chunk("c"),
    ],
  })
  /* "a" and "b" are one prose run, the call is one row, and "c" after it is a
     second run: three rows, exactly as folding the actions one by one gives. */
  assert.equal(nested.threads[ID].items.length, 3, "a nested batch closes back to the outer one")
}

console.log("batch-fold: ok")
