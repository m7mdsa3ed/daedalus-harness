// Self-check for lib/assistant-steps.ts: how a voice-assistant turn is read
// into steps and an answer. Run: pnpm test:assistant-steps
import assert from "node:assert/strict"
import { answerOf, operationLabel, stepsOf } from "./assistant-steps.ts"

const tool = (name, toolCallId, state, input, output) => ({ type: `tool-${name}`, toolCallId, state, input, output })

assert.equal(operationLabel("tasks_create"), "Creating tasks")
assert.equal(operationLabel("projects_list"), "Listing projects")
assert.equal(operationLabel("mcp_builtin_inject"), "Running mcp builtin inject")

const message = {
  id: "m",
  role: "assistant",
  parts: [
    tool("harness_help", "a", "output-available", { search: "project" }, { tools: [] }),
    tool("harness_run", "b", "output-available", { tool: "projects_create", args: { name: "Web" } }, { id: "p1", name: "Web" }),
    tool("harness_run", "c", "output-available", { tool: "projects_delete", args: { id: "p0" } }, { declined: true, message: "no" }),
    tool("harness_run", "d", "output-error", { tool: "tasks_get" }, undefined),
    tool("page_help", "e", "output-available", {}, { count: 3 }),
    tool("page_run", "f", "output-available", { tool: "dock_open", args: { path: "/projects/p1" } }, { opened: "/projects/p1" }),
    tool("page_run", "g", "input-available", { tool: "theme_set", args: { mode: "dark" } }, undefined),
    { type: "text", text: "Created Web " },
    { type: "text", text: "and opened it." },
  ],
}

const titles = { dock_open: "Opening a page" }
const steps = stepsOf(message, (name) => titles[name])
assert.deepEqual(
  steps.map((s) => [s.label, s.state]),
  [
    ['Looking up "project"', "done"],
    ["Creating projects", "done"],
    ["Deleting projects", "declined"],
    ["Reading tasks", "failed"],
    ["Looking at what the app can do", "done"],
    ["Opening a page", "done"],
    ["Running theme set", "running"],
  ],
)
assert.deepEqual(steps[1].ref, { label: "Web", path: "/projects/p1" })
assert.equal(steps[2].ref, undefined, "a declined step links nowhere")
assert.equal(answerOf(message), "Created Web and opened it.")
assert.deepEqual(stepsOf({ id: "u", role: "user", parts: [] }), [])

console.log("assistant-steps: ok")
