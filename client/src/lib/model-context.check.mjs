// Self-check for lib/model-context.ts, the app's WebMCP-shaped tool registry.
// Run: pnpm test:model-context
import assert from "node:assert/strict"
import { appPath, describeTools, executeTool, getTool, getTools, onToolChange, registerTool } from "./model-context.ts"

const tool = (name, answer, extra = {}) => ({
  name,
  title: `Title ${name}`,
  description: `Does ${name}`,
  inputSchema: { type: "object" },
  execute: (args) => ({ answer, args }),
  ...extra,
})

let changes = 0
const off = onToolChange(() => (changes += 1))

const first = new AbortController()
registerTool(tool("dock_open", 1), { signal: first.signal })
assert.equal((await executeTool("dock_open", { path: "/" })).answer, 1)
assert.equal(getTool("dock_open").execute, undefined, "info never carries the function")

// A second registration under the same name wins, and unmounting it restores the first.
const second = new AbortController()
registerTool(tool("dock_open", 2), { signal: second.signal })
assert.equal((await executeTool("dock_open")).answer, 2)
assert.equal(getTools().length, 1, "one name, one listing")
second.abort()
assert.equal((await executeTool("dock_open")).answer, 1)
first.abort()
assert.equal(getTool("dock_open"), undefined)
await assert.rejects(executeTool("dock_open"), /no tool named "dock_open"/)

// An already-aborted signal registers nothing.
const dead = new AbortController()
dead.abort()
registerTool(tool("ghost", 0), { signal: dead.signal })
assert.equal(getTool("ghost"), undefined)

// Args must be an object; a throwing tool rejects with its own message.
const live = new AbortController()
registerTool(tool("theme_set", 3, { annotations: { readOnlyHint: false } }), { signal: live.signal })
registerTool(tool("boom", 0, { execute: () => { throw new Error("broke") } }), { signal: live.signal })
await assert.rejects(executeTool("theme_set", [1]), /args must be an object/)
await assert.rejects(executeTool("boom"), /broke/)

const listed = describeTools({})
assert.deepEqual(listed.tools.map((t) => t.name).sort(), ["boom", "theme_set"])
assert.deepEqual(describeTools({ search: "theme" }).tools.map((t) => t.name), ["theme_set"])
assert.equal(describeTools({ tool: "theme_set" }).inputSchema.type, "object")
assert.throws(() => describeTools({ tool: "nope" }), /no tool named/)
live.abort()

assert.ok(changes >= 6, "every register and unregister is announced")
off()

assert.equal(appPath("/settings/ai"), "/settings/ai")
for (const bad of ["https://x", "//x", "settings", "/a b", "/a\\b", 3]) assert.throws(() => appPath(bad), /app path/)

console.log("model-context: ok")
