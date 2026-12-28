/* The plan calls' layout: a plan call's checklist entry is its ANSWERED plan
   (what the board holds) — not its input, so a `plan_step` or a refused write
   draws the real list — and `plan_set` is still a checklist so the next write
   diffs against the last plan state, whichever call produced it.

     pnpm exec tsx --tsconfig tsconfig.app.json src/components/tool-views/plan.check.mjs
*/
import assert from "node:assert"

import { checklistEntries } from "./structured.tsx"
import { toolViewOf } from "../../lib/tools/view.ts"

const tool = (id, name, args, output) => ({
  kind: "tool",
  id,
  parentId: undefined,
  title: name,
  meta: { claudeCode: {} },
  content: [],
  rawInput: args,
  rawOutput: output,
  toolKind: "other",
  status: "completed",
  locations: [],
})

const plan = {
  task: { id: "t1", key: "WEB-3", title: "Fix it", status: "In progress" },
  markdown: "",
  todos: [
    { id: "a", text: "read the test", status: "completed" },
    { id: "b", text: "fix it", status: "in_progress" },
    { id: "c", text: "ship it", status: "pending" },
  ],
  rev: "r1",
}
const answer = { content: [{ type: "text", text: JSON.stringify({ applied: true, plan }) }] }

// plan_set: its input is the list, and it is drawn as a checklist.
const set = tool("s", "mcp__plan__plan_set", { todos: [{ text: "a", status: "pending" }] }, answer)
assert.equal(toolViewOf(set), "todos")

// plan_step: the input names a position, never the list — the answer does.
const step = tool("p", "mcp__plan__plan_step", { index: 2, status: "completed" }, {
  content: [{ type: "text", text: JSON.stringify({ applied: true, plan: { ...plan, rev: "r2", todos: plan.todos.map((t) => (t.id === "b" ? { ...t, status: "completed" } : t)) } }) }],
})
assert.deepEqual(
  checklistEntries(step).map((t) => [t.content, t.status]),
  [["read the test", "completed"], ["fix it", "completed"], ["ship it", "pending"]],
)

// A refused plan_set draws the plan as it stands, never its unwritten input.
const refused = tool("r", "mcp__plan__plan_set", { todos: [{ text: "zzz", status: "pending" }] }, {
  content: [{ type: "text", text: JSON.stringify({ applied: false, plan }) }],
})
assert.deepEqual(checklistEntries(refused).map((t) => t.content), ["read the test", "fix it", "ship it"])

// While it runs (no answer yet) the input's list is the reading.
assert.deepEqual(checklistEntries({ ...refused, rawOutput: undefined }).map((t) => t.content), ["zzz"])

// plan_set's own answer shares the same list, so it diffs against whatever came before.
assert.deepEqual(checklistEntries(set).map((t) => t.content), ["read the test", "fix it", "ship it"])

console.log("plan.check ok")
