/* The checklist peek: a long plan shows at most three rows and a "Show all N"
   toggle, leading with the step in progress when it is past the first few; the
   full list is one press away.

     pnpm exec tsx --tsconfig tsconfig.app.json src/components/todo-checklist.check.mjs
*/
import assert from "node:assert"

import { CHECKLIST_PEEK, peekChecklist } from "./todo-checklist.tsx"

const items = [
  { content: "one", status: "completed" },
  { content: "two", status: "completed" },
  { content: "three", status: "completed" },
  { content: "four", status: "in_progress" },
  { content: "five", status: "pending" },
]

assert.equal(CHECKLIST_PEEK, 3)
assert.deepEqual(peekChecklist(items.slice(0, 2), false), { shown: items.slice(0, 2), hidden: 0 }, "a short list is never capped")
assert.deepEqual(peekChecklist(items.slice(0, 3), false).hidden, 0, "three is not capped")

// The in-progress step is past the first row: the peek leads with it.
const peek = peekChecklist(items, false)
assert.deepEqual(peek.shown.map((t) => t.content), ["four", "five"])
assert.equal(peek.hidden, 3)

// A list with nothing in progress shows its first three.
const q = items.map((t) => ({ ...t, status: "pending" }))
assert.deepEqual(peekChecklist(q, false).shown.map((t) => t.content), ["one", "two", "three"])
assert.equal(peekChecklist(q, false).hidden, 2)

// Everything shown on demand.
assert.deepEqual(peekChecklist(items, true).shown, items)
assert.equal(peekChecklist(items, true).hidden, 0)

// In progress at the very start: the first three are already the answer.
const head = items.map((t, i) => ({ ...t, status: i === 0 ? "in_progress" : t.status }))
assert.deepEqual(peekChecklist(head, false).shown.map((t) => t.content), ["one", "two", "three"])

console.log("todo-checklist.check ok")
