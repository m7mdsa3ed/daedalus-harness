/* The runnable check behind the plan server's reader: its tools are found in
   every runtime's dialect (and only on the `plan` server), a row says what the
   call did, and the plan is read off the call's own answer — the whole plan,
   which is the only thing that can say how far a list has got after a one-item
   `plan_step`.

     pnpm exec tsx src/lib/tools/plan-board.check.mjs   (from deprecated/client/)
*/
import assert from "node:assert"

import {
  extractPlanBoardCall,
  latestPlanRev,
  planAlreadyShown,
  planBoardHeading,
  planBoardTodos,
  planStepHeading,
  planWriteRefused,
} from "./plan-board.ts"
import { toolHeading } from "./heading.ts"

const answer = {
  applied: true,
  plan: {
    task: { id: "t1", key: "WEB-3", title: "Fix it", status: "In progress" },
    todos: [
      { id: "a", text: "read the test", status: "completed" },
      { id: "b", text: "fix it", status: "in_progress" },
      { id: "c", text: "ship it", status: "pending" },
    ],
  },
}

// Claude Code / OpenCode: the server flattened into the name.
const step = {
  kind: "tool",
  parentId: undefined,
  title: "mcp__plan__plan_step",
  meta: { claudeCode: {} },
  rawInput: { index: 1, status: "completed", note: "reproduced" },
  rawOutput: { content: [{ type: "text", text: JSON.stringify(answer) }] },
  content: [],
}
const call = extractPlanBoardCall(step)
assert.deepEqual([call.tool, call.args.index], ["plan_step", 1])

// Codex: the pair kept apart.
const codex = extractPlanBoardCall({
  title: "mcp.plan.plan_note",
  meta: { is_mcp_tool_call: true },
  rawInput: { server: "plan", tool: "plan_note", arguments: { body: "found it" } },
  content: [],
})
assert.deepEqual([codex.tool, codex.args.body], ["plan_note", "found it"])

// Another server's `plan_step` is not ours.
assert.equal(extractPlanBoardCall({ title: "mcp__other__plan_step", meta: {}, rawInput: {}, content: [] }), null)
assert.equal(extractPlanBoardCall({ title: "mcp__plan__something_else", meta: {}, rawInput: {}, content: [] }), null)

// The row says what the call did.
assert.deepEqual(planBoardHeading(call), { title: "Finish todo 1", detail: "reproduced" }, "with no plan to resolve against, the position is the label")
assert.deepEqual(planBoardHeading({ tool: "plan_set", args: { todos: [1, 2, 3] } }), { title: "Write the plan", detail: "3 todos" })
assert.deepEqual(planBoardHeading({ tool: "plan_get", args: {} }), { title: "Read the plan" })
assert.equal(planBoardHeading({ tool: "plan_step", args: { id: "x", status: "in_progress" } }).title, "Start a todo")
assert.equal(toolHeading({ ...step, status: "completed" }).title, "Finish read the test", "the transcript row names the todo the answer moved")

// The plan is the answer's: the whole list, whichever of the four said it.
assert.deepEqual(
  planBoardTodos(step).map((t) => [t.content, t.status]),
  [["read the test", "completed"], ["fix it", "in_progress"], ["ship it", "pending"]],
)
assert.deepEqual(planBoardTodos({ ...step, rawOutput: { todos: answer.plan.todos } }).length, 3, "plan_get answers {todos}")
// A refused write is still a plan, and it is the one to draw.
assert.equal(planBoardTodos({ ...step, rawOutput: { applied: false, plan: answer.plan } }).length, 3)

// Nothing to read while the call runs, on an error, or on an empty plan.
assert.equal(planBoardTodos({ ...step, rawOutput: undefined, content: [] }), null)
assert.equal(planBoardTodos({ ...step, rawOutput: "plan error: no todo at position 7" }), null)
assert.equal(planBoardTodos({ ...step, rawOutput: { plan: { todos: [] } } }), null)

// A refused write is still an answer (it carries the plan it was refused against) and it says so on the row.
assert.equal(planWriteRefused(step), false)
assert.equal(planWriteRefused({ ...step, rawOutput: { applied: false, plan: answer.plan } }), true)
assert.equal(planWriteRefused({ ...step, rawOutput: "plan error: stale" }), false)
assert.equal(planWriteRefused({ ...step, rawOutput: undefined, content: [] }), false)

// --- the transcript's own rows decide whether the board plan says anything new ---
const withRev = { ...step, rawOutput: { applied: true, plan: { ...answer.plan, rev: "r2" } } }
const item = (id, kind, extra = {}) => ({ id, kind, parentId: undefined, content: [], ...extra })
assert.equal(latestPlanRev([]), null)
assert.equal(latestPlanRev([item("p", "plan", { entries: [] })]), null)
assert.equal(latestPlanRev([withRev, item("t", "tool", { title: "mcp__plan__plan_step", rawInput: {} })]), "r2", "newest answered plan call")
const plan = { rev: "r2", todos: answer.plan.todos }
assert.equal(planAlreadyShown([withRev], plan), true, "the same rev is already on screen")
assert.equal(planAlreadyShown([withRev], { ...plan, rev: "r3" }), false, "the board moved on")
// A step after the set: the rev came from the answer, and that answer is r3.
assert.equal(planAlreadyShown([withRev, { ...withRev, id: "step2", rawOutput: { applied: true, plan: { ...answer.plan, rev: "r3" } } }], { ...plan, rev: "r3" }), true)
// An ACP plan with the same list ends the transcript on it; a different list does not.
const acp = item("plan", "plan", { entries: answer.plan.todos.map((t) => ({ content: t.text, status: t.status })) })
const none = { ...plan, rev: "r9" }
assert.equal(planAlreadyShown([acp], none), true, "Codex's own plan holds the same list")
const changed = item("plan", "plan", { entries: answer.plan.todos.map((t) => ({ content: t.text, status: "pending" })) })
assert.equal(planAlreadyShown([changed], none), false)
assert.equal(planAlreadyShown([item("child", "plan", { parentId: "sub", entries: answer.plan.todos.map((t) => ({ content: t.text, status: t.status })) })], none), false, "a subagent's plan is not the thread's")

console.log("plan-board.check ok")
