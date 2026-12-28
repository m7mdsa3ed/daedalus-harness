/* The checklist reading's two halves, driven without a DOM:
   - `threadTodos` prefers the plan server's own answers (a `plan_step` moves one
     item and its input cannot say how far the list has got);
   - `boardTodos` is the merge: a board plan wins over a transcript list, and a
     thread with none reads the transcript as before.

     pnpm exec tsx --tsconfig tsconfig.app.json src/components/composer/todo-indicator.check.mjs
*/
import assert from "node:assert"

import { boardTodos, threadTodos } from "./todo-indicator.tsx"

const tool = (name, args, output, id) => ({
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
  markdown: "Find the race.",
  todos: [
    { id: "a", text: "read the test", status: "completed" },
    { id: "b", text: "fix it", status: "in_progress" },
    { id: "c", text: "ship it", status: "pending" },
  ],
  rev: "r1",
  progress: { done: 1, total: 3 },
}

// --- the transcript: a plan_server answer is the reading, newest first ---
{
  const set = tool("mcp__plan__plan_set", { todos: [{ text: "a", status: "in_progress" }] }, { content: [{ type: "text", text: JSON.stringify({ applied: true, plan }) }] }, "1")
  const step = tool("mcp__plan__plan_step", { index: 2, status: "completed" }, { content: [{ type: "text", text: JSON.stringify({ applied: true, plan: { ...plan, todos: plan.todos.map((t) => (t.id === "b" ? { ...t, status: "completed" } : t)) } }) }] }, "2")
  const got = threadTodos({ items: [set, step] })
  assert.deepStrictEqual(got.map((t) => [t.content, t.status]), [["read the test", "completed"], ["fix it", "completed"], ["ship it", "pending"]])
  // A plain todo tool call still reads as a todo list, and loses to a newer plan answer.
  const todo = tool("TodoWrite", { todos: [{ content: "own list", status: "pending" }] }, undefined, "3")
  assert.deepStrictEqual(threadTodos({ items: [set, todo] }).map((t) => t.content), ["own list"])
  assert.deepStrictEqual(threadTodos({ items: [todo, step] }).map((t) => t.content), ["read the test", "fix it", "ship it"])
  // A plan call still running (no answer yet) breaks the loop; a call before it is the reading.
  const running = tool("mcp__plan__plan_set", { todos: [] }, undefined, "4")
  assert.deepStrictEqual(threadTodos({ items: [set, running] }).map((t) => t.content), ["read the test", "fix it", "ship it"])
}

// --- the merge: the board plan wins when the thread has one ---
{
  assert.strictEqual(boardTodos(undefined), null)
  assert.strictEqual(boardTodos({ ...plan, task: null }), null, "no card, no board plan")
  assert.strictEqual(boardTodos({ ...plan, todos: [] }), null, "an empty plan is not a reading")
  assert.deepStrictEqual(boardTodos(plan).map((t) => [t.content, t.key, t.status]), [["read the test", "a", "completed"], ["fix it", "b", "in_progress"], ["ship it", "c", "pending"]])
}

console.log("todo-indicator.check ok")
