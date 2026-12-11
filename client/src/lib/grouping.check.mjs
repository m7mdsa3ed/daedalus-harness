/* One runnable check behind the tool-run fold: what belongs inside a run, what
   ends one, and where a mid-turn setting change lands.

     ../server/node_modules/.bin/tsx src/lib/grouping.check.mjs   (from client/)
*/
import assert from "node:assert"

import { buildRows, rowTailId, shareRows, streamingRowIds, tailShape } from "./transcript-rows.ts"

const tool = (id) => ({ kind: "tool", id, title: id, status: "completed", toolKind: "read", content: [] })
const thought = (id) => ({ kind: "thought", id, text: "thinking" })
const edit = (id) => ({ kind: "tool", id, title: id, status: "completed", toolKind: "edit", content: [] })
const prose = (id) => ({ kind: "agent", id, text: "said something" })
const notice = (id, config = true) => ({ kind: "notice", id, text: "Model: A -> B", ...(config ? { config: true } : {}) })
const kinds = (rows) => rows.map((row) => row.kind).join(",")
/* A call into an MCP server, the way a runtime announces it: the flattened name
   is the whole identity, and `other` is the kind every MCP tool arrives under. */
const mcp = (id, server, tool = "get_error") => ({
  kind: "tool",
  id,
  title: `mcp__${server}__${tool}`,
  status: "completed",
  toolKind: "other",
  content: [],
})

// A run of two calls is one row, and its steps keep arrival order.
assert.equal(kinds(buildRows([tool("a"), tool("b")], true)), "run", "two calls fold")

// Consecutive calls to ONE MCP server are one run: the integration is the group.
{
  const out = buildRows([mcp("a", "Bugsnag"), mcp("b", "Bugsnag", "list_projects")], true)
  assert.equal(kinds(out), "run", `one server folds into one run, got ${kinds(out)}`)
  assert.deepEqual(out[0].items.map((item) => item.id), ["a", "b"])
}

// Two servers' calls are two groups, never one "mcp" run — the whole point of
// keying a run by the integration.
{
  const out = buildRows([mcp("a", "Bugsnag"), mcp("b", "Clickup")], true)
  assert.equal(kinds(out), "tool-group", `two servers do not fold together, got ${kinds(out)}`)
  assert.deepEqual(out[0].children.map((child) => child.id), ["a", "b"])
}

// Interleaved: no run reorders, so each stretch of one server stands alone, and
// the group holds them in arrival order.
{
  const out = buildRows([mcp("a", "Bugsnag"), mcp("b", "Clickup"), mcp("c", "Bugsnag")], true)
  assert.equal(kinds(out), "tool-group", `interleaved servers group, got ${kinds(out)}`)
  assert.deepEqual(out[0].children.map((child) => child.id), ["a", "b", "c"])
}

// The same server either side of another's call is two stretches, not one run.
{
  const out = buildRows(
    [mcp("a", "Bugsnag"), mcp("b", "Bugsnag"), mcp("c", "Clickup"), mcp("d", "Bugsnag"), mcp("e", "Bugsnag")],
    true
  )
  assert.equal(kinds(out), "tool-group")
  assert.deepEqual(out[0].children.map((child) => child.kind), ["run", "tool", "run"])
}

// A setting changed BETWEEN two calls is part of the run, in its place.
{
  const out = buildRows([tool("a"), notice("n1"), tool("b")], true)
  assert.equal(kinds(out), "run", `interior notice stays inside the run, got ${kinds(out)}`)
  assert.deepEqual(out[0].items.map((item) => item.id), ["a", "n1", "b"], "arrival order, notice in the middle")
}

// A thought rides inside the run it explains: the reasoning leading a run or
// sitting between two of its calls is part of the group, in its place. The
// counting line still counts calls only.
{
  const out = buildRows([tool("a"), tool("b"), thought("t1"), tool("c"), tool("d")], true)
  assert.equal(kinds(out), "run", `an interior thought stays inside the run, got ${kinds(out)}`)
  assert.deepEqual(out[0].items.map((item) => item.id), ["a", "b", "t1", "c", "d"])
}

// A leading thought opens the run, and a trailing one joins it the moment it
// arrives: it is never drawn under the group first and inside it later.
{
  const lead = buildRows([thought("t1"), tool("a"), tool("b")], true)
  assert.equal(kinds(lead), "run", `got ${kinds(lead)}`)
  assert.deepEqual(lead[0].items.map((item) => item.id), ["t1", "a", "b"])
  const tail = buildRows([tool("a"), tool("b"), thought("t1")], true)
  assert.equal(kinds(tail), "run", `got ${kinds(tail)}`)
  assert.deepEqual(tail[0].items.map((item) => item.id), ["a", "b", "t1"])
  assert.equal(rowTailId(tail[0]), "t1", "the run ends on the thought, so it is the live row")
  // The call after it changes nothing about where the thought stands.
  const next = buildRows([tool("a"), tool("b"), thought("t1"), tool("c")], true)
  assert.deepEqual(next[0].items.map((item) => item.id), ["a", "b", "t1", "c"])
}

// Held thoughts and notices keep arrival order when a call settles them.
{
  const out = buildRows([tool("a"), notice("n1"), thought("t1"), tool("b")], true)
  assert.equal(kinds(out), "run", `got ${kinds(out)}`)
  assert.deepEqual(out[0].items.map((item) => item.id), ["a", "n1", "t1", "b"])
}

// A notice and a thought both trailing: the run, then them in order.
{
  const out = buildRows([tool("a"), tool("b"), notice("n1"), thought("t1")], true)
  assert.equal(kinds(out), "run,notice,thought", `got ${kinds(out)}`)
}

// `think -> edit -> think -> 3 edits -> think` with edits grouped (`groupEdits`):
// the thinking between them rides in the run, the last thought trails it.
{
  const out = buildRows(
    [thought("t1"), edit("e1"), thought("t2"), edit("e2"), edit("e3"), edit("e4"), thought("t3")],
    true,
    false,
    false,
    true
  )
  assert.equal(kinds(out), "run", `got ${kinds(out)}`)
  assert.deepEqual(out[0].items.map((item) => item.id), ["t1", "e1", "t2", "e2", "e3", "e4", "t3"])
}

// With notes off every prose ends the run, so the thought before it stands
// outside, between the run and what it led to.
{
  const out = buildRows([tool("a"), tool("b"), thought("t1"), prose("p1"), tool("c"), tool("d")], true)
  assert.equal(kinds(out), "run,thought,agent,run", `got ${kinds(out)}`)
  assert.deepEqual(out[0].items.map((item) => item.id), ["a", "b"])
}

// The thought before the ANSWER stands outside its group; the thought before a
// call (or before a note a call then claims) is inside. Which one prose is, is
// known once the rows are settled; live, a note-sized tail is still undecided
// and the thought waits in its group.
{
  const notes = (items, live = false) => buildRows(items, true, live, false, false, false, undefined, true)
  const long = { kind: "agent", id: "long", text: "x".repeat(400) }
  const ids = (row) => row.items.map((item) => item.id)

  const settled = notes([tool("a"), tool("b"), thought("t1"), prose("final")])
  assert.equal(kinds(settled), "run,thought,agent", `got ${kinds(settled)}`)
  assert.deepEqual(ids(settled[0]), ["a", "b"])

  const writing = notes([tool("a"), tool("b"), thought("t1"), prose("p1")], true)
  assert.equal(kinds(writing), "run,agent", `a short live tail is undecided, got ${kinds(writing)}`)
  assert.deepEqual(ids(writing[0]), ["a", "b", "t1"])

  const grown = notes([tool("a"), tool("b"), thought("t1"), long], true)
  assert.equal(kinds(grown), "run,thought,agent", `past a note's length it is the answer, got ${kinds(grown)}`)
  assert.deepEqual([...streamingRowIds(grown, "long", true)], ["long"])

  const claimed = notes([tool("a"), tool("b"), thought("t1"), prose("p1"), tool("c")], true)
  assert.equal(kinds(claimed), "tool-group", `got ${kinds(claimed)}`)
  assert.deepEqual(ids(claimed[0]), ["a", "b", "t1", "p1", "c"])

  // Only the thoughts after the last call come out, and all of them.
  const two = notes([tool("a"), thought("t0"), tool("b"), thought("t1"), thought("t2"), prose("final")])
  assert.equal(kinds(two), "run,thought,thought,agent", `got ${kinds(two)}`)
  assert.deepEqual(ids(two[0]), ["a", "t0", "b"])

  // A note that waited for a call and met a user message was the answer.
  const user = { kind: "user", id: "u", text: "asked" }
  const cut = notes([tool("a"), tool("b"), thought("t1"), prose("p1"), user], true)
  assert.equal(kinds(cut), "run,thought,agent,user", `got ${kinds(cut)}`)

  // Anything else ending the stretch leaves the thought where it was.
  const plan = { kind: "plan", id: "pl", entries: [] }
  assert.deepEqual(ids(notes([tool("a"), tool("b"), thought("t1"), plan])[0]), ["a", "b", "t1"])
}

// "Notes inside groups": prose between two calls rides in their group, at the
// stretch's own level - between the same-kind runs, never inside one.
{
  const notes = (items) => buildRows(items, true, false, false, false, false, undefined, true)
  const out = notes([tool("a"), tool("b"), prose("p1"), tool("c"), tool("d")])
  assert.equal(kinds(out), "tool-group", `got ${kinds(out)}`)
  assert.deepEqual(out[0].items.map((item) => item.id), ["a", "b", "p1", "c", "d"])
  assert.deepEqual(out[0].children.map((child) => child.kind), ["run", "agent", "run"])
  assert.equal(out[0].id, "a", "the group keeps the id it had before the note joined it")

  // Prose nothing follows is the answer: it waits outside, and a thought
  // behind it waits with it so arrival order holds.
  assert.equal(kinds(notes([tool("a"), tool("b"), prose("final")])), "run,agent")
  assert.equal(kinds(notes([tool("a"), tool("b"), prose("p1"), thought("t1")])), "run,agent,thought")
  const settled = notes([tool("a"), tool("b"), prose("p1"), thought("t1"), tool("c")])
  assert.equal(kinds(settled), "tool-group", `got ${kinds(settled)}`)
  assert.deepEqual(settled[0].items.map((item) => item.id), ["a", "b", "p1", "t1", "c"])

  // Prose before a stretch's first call is a break, and so is a user message.
  assert.equal(kinds(notes([prose("plan"), tool("a"), tool("b")])), "agent,run")
  assert.equal(kinds(notes([thought("t1"), prose("plan"), tool("a"), tool("b")])), "thought,agent,run")
  const user = { kind: "user", id: "u", text: "asked" }
  assert.equal(kinds(notes([tool("a"), tool("b"), prose("p1"), user, tool("c"), tool("d")])), "run,agent,user,run")

  // One call either side of a note is two calls of one stretch.
  const pair = notes([tool("a"), prose("p1"), tool("b")])
  assert.equal(kinds(pair), "tool-group", `got ${kinds(pair)}`)
  assert.deepEqual(pair[0].children.map((child) => child.kind), ["tool", "agent", "tool"])

  // A short note standing after a group does not close it; a long answer does.
  const waiting = notes([tool("a"), tool("b"), prose("p1")])
  assert.deepEqual([...streamingRowIds(waiting, "p1", true)].sort(), ["a", "p1"])
  assert.deepEqual([...streamingRowIds(waiting, "p1")], ["p1"], "off, prose is only itself")
  const answer = notes([tool("a"), tool("b"), { kind: "agent", id: "long", text: "x".repeat(400) }])
  assert.deepEqual([...streamingRowIds(answer, "long", true)], ["long"])
  const thinking = notes([tool("a"), tool("b"), prose("p1"), thought("t1")])
  assert.deepEqual([...streamingRowIds(thinking, "t1", true)].sort(), ["a", "t1"], "the note is on screen, not being written")
}

// One call with the thinking around it is rows, not a fold: a group needs a
// second call to count.
{
  const out = buildRows([thought("t1"), tool("a"), thought("t2")], true)
  assert.equal(kinds(out), "thought,tool,thought", `got ${kinds(out)}`)
}

// What a group cannot be is a group of one step: thinking stays the rows it was,
// and so does one call.
{
  assert.equal(kinds(buildRows([thought("t1"), thought("t2")], true)), "thought,thought")
  assert.equal(kinds(buildRows([tool("a")], true)), "tool")
}

// Prose ends a run too, and is drawn where it arrived.
{
  const out = buildRows([tool("a"), tool("b"), prose("p1"), tool("c"), tool("d")], true)
  assert.equal(kinds(out), "run,agent,run", `got ${kinds(out)}`)
  assert.deepEqual(out[0].items.map((item) => item.id), ["a", "b"])
  assert.deepEqual(out[2].items.map((item) => item.id), ["c", "d"])
}

// Mixed views under the same stretch: one parent group, its same-view children
// split, the thought riding in the group.
{
  const out = buildRows([tool("a"), thought("t1"), edit("e1"), tool("b")], true, false, false, true)
  assert.equal(kinds(out), "tool-group", `got ${kinds(out)}`)
  assert.deepEqual(out[0].items.map((item) => item.id), ["a", "t1", "e1", "b"])
}

// A notice BEFORE the first call is a break: the run starts after it.
{
  const out = buildRows([notice("n1"), tool("a"), tool("b")], true)
  assert.equal(kinds(out), "notice,run", `a leading notice is not swept in, got ${kinds(out)}`)
}

// A notice AFTER the last call ends the run and is drawn after it — it is the
// item the turn's footer anchors on.
{
  const out = buildRows([tool("a"), tool("b"), notice("n1")], true)
  assert.equal(kinds(out), "run,notice", `a trailing notice is not swept in, got ${kinds(out)}`)
  assert.equal(rowTailId(out[0]), "b", "the run still ends on its last call")
}

// One call is not a run, so a notice beside it has nothing to join.
{
  const out = buildRows([tool("a"), notice("n1"), prose("p1")], true)
  assert.equal(kinds(out), "tool,notice,agent", `a lone call stays a step, got ${kinds(out)}`)
}

// An interrupt rule is not a setting change: it breaks the run either way.
{
  const out = buildRows([tool("a"), notice("n1", false), tool("b")], true)
  assert.equal(kinds(out), "tool,notice,tool", `an interrupt rule is not absorbed, got ${kinds(out)}`)
}

// Grouping off draws every item where it arrived.
{
  const out = buildRows([tool("a"), notice("n1"), tool("b")], false)
  assert.equal(kinds(out), "tool,notice,tool")
}

// A rebuild keeps every group whose parts did not move, and only those.
{
  const a = tool("a"), b = tool("b"), c = tool("c"), d = tool("d")
  const first = buildRows([a, b, prose("p"), c, d], true)
  const p = first[1]
  assert.strictEqual(shareRows(first, buildRows([a, b, p, c, d], true)), first, "nothing moved: the same array")
  const d2 = { ...d, status: "failed" }
  const shared = shareRows(first, buildRows([a, b, p, c, d2], true))
  assert.strictEqual(shared[0], first[0], "an untouched run keeps its object")
  assert.notStrictEqual(shared[2], first[2], "a changed run is new")
  assert.strictEqual(shared[2].items[1], d2, "and carries the new item")
  assert.strictEqual(shared[2].items[0], c, "beside the old one")
}

// One call and the thought after it are rows, in the order they arrived.
{
  const out = buildRows([tool("a"), thought("t"), prose("p")], true)
  assert.equal(kinds(out), "tool,thought,agent", `got ${kinds(out)}`)
}

// What an open turn is still writing: the newest row - a run whose last item is
// the thought being written - and the group under a thought that is standing
// outside one (held behind a setting change).
{
  const calls = buildRows([tool("a"), tool("b")], true)
  assert.deepEqual([...streamingRowIds(calls, "b")], ["a"], `a live run is live, got ${kinds(calls)}`)

  const thinking = buildRows([tool("a"), tool("b"), thought("t1")], true)
  assert.deepEqual([...streamingRowIds(thinking, "t1")], ["a"], `the run holding the live thought is the live row`)
  const behind = buildRows([tool("a"), tool("b"), notice("n1"), thought("t1")], true)
  assert.deepEqual([...streamingRowIds(behind, "n1")], [], "the notice is not the tail")
  assert.deepEqual([...streamingRowIds(behind, "t1")], ["t1"], "a setting change between them is a break")

  // A leading thought with no run under it is only itself — there is no fold to
  // keep open, and a group of one call is a step, not a group.
  const lead = buildRows([thought("t1"), tool("a")], true)
  assert.deepEqual([...streamingRowIds(lead, "a")], ["a"])

  // Prose already on screen does not become unfinished because the agent has
  // started thinking again: only a group is read through a trailing thought.
  const after = buildRows([tool("a"), tool("b"), thought("t1"), prose("p1"), thought("t2")], true)
  assert.deepEqual([...streamingRowIds(after, "t2")], ["t2"], `got ${kinds(after)}`)
  assert.deepEqual([...streamingRowIds(after, "t2", true)].sort(), ["a", "t2"], "with notes on, a short note keeps its group open")

  // A row that is not the tail at all is never live — including a trailing
  // thought whose id is not what the rows actually end in.
  assert.deepEqual([...streamingRowIds(calls, "nope")], [])
  assert.deepEqual([...streamingRowIds(calls, undefined)], [])
  assert.deepEqual([...streamingRowIds(thinking, "b")], [])
}

// Inside an "Answers only" fold the newest item is a level down, and the run a
// trailing thought belongs to is a child of the fold: asked against the fold's
// own rows, the same reading answers.
{
  const fold = buildRows([tool("a"), tool("b"), tool("c"), thought("t1")], true, true, false, false, true)
  assert.equal(kinds(fold), "work-fold")
  const inner = fold[0].rows
  assert.equal(kinds(inner), "run")
  assert.deepEqual([...streamingRowIds(inner, "t1")], ["a"])
  assert.deepEqual([...streamingRowIds(fold, "t1")], [fold[0].id])
}

// "Answers only": prose with more work after it is narration and folds with
// the work; only the prose that closes the stretch stays out as the answer.
{
  const user = (id) => ({ kind: "user", id, text: "asked" })
  const out = buildRows(
    [user("u1"), tool("a"), prose("note"), tool("b"), thought("t1"), prose("final"), user("u2"), prose("p2")],
    true, false, false, false, true
  )
  assert.equal(kinds(out), "user,work-fold,agent,user,agent", `got ${kinds(out)}`)
  assert.deepEqual(out[1].rows.map((row) => row.id), ["a", "note", "b", "t1"])
  assert.equal(out[1].id, "work:a", "the fold keeps the id it had before the note joined it")
  assert.equal(out[2].id, "final")

  // A note that opens the turn's work folds too.
  const lead = buildRows([user("u1"), prose("plan"), tool("a"), prose("done")], true, false, false, false, true)
  assert.equal(kinds(lead), "user,work-fold,agent", `got ${kinds(lead)}`)
  assert.deepEqual(lead[1].rows.map((row) => row.id), ["plan", "a"])

  // An error ends the stretch: prose before it is not narration of later work.
  const err = buildRows(
    [user("u1"), tool("a"), prose("p"), { kind: "error", id: "e", message: "boom" }, tool("b")],
    true, false, false, false, true
  )
  assert.equal(kinds(err), "user,work-fold,agent,error,work-fold", `got ${kinds(err)}`)
}

// The tail's shape changes when its structure does - an item arriving, a row
// joining a group, a call settling - and never for a token.
{
  const a = tool("a"), b = tool("b"), p = prose("p1")
  const before = tailShape(buildRows([a, b, p], true, false, false, false, false, undefined, true))
  const token = tailShape(buildRows([a, b, { ...p, text: "said something more" }], true, false, false, false, false, undefined, true))
  assert.equal(token, before, "a token is not a change of shape")
  const joined = tailShape(buildRows([a, b, p, tool("c")], true, false, false, false, false, undefined, true))
  assert.notEqual(joined, before, "a note joining its group is")
  const settled = tailShape(buildRows([a, { ...b, status: "failed" }, p], true, false, false, false, false, undefined, true))
  assert.notEqual(settled, before, "and so is a call settling")
}

console.log("grouping.check: ok")
