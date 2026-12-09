// Self-check for lib/assistant-steps.ts: how a voice-assistant turn is read
// into steps, navigations and an answer. Run: pnpm test:assistant-steps
import assert from "node:assert/strict"
import { answerOf, clientActionsOf, navigationsOf, operationLabel, stepsOf } from "./assistant-steps.ts"

const tool = (name, toolCallId, state, input, output) => ({ type: `tool-${name}`, toolCallId, state, input, output })

assert.equal(operationLabel("tasks_create"), "Creating tasks")
assert.equal(operationLabel("projects_list"), "Listing projects")
assert.equal(operationLabel("mcp_builtin_inject"), "Running mcp builtin inject")
assert.equal(operationLabel("signals_trigger_secret"), "Running signals trigger secret")

const message = {
  id: "m",
  role: "assistant",
  parts: [
    tool("harness_help", "a", "output-available", { search: "project" }, { tools: [] }),
    tool("harness_run", "b", "output-available", { tool: "projects_create", args: { name: "Web" } }, { id: "p1", name: "Web" }),
    tool("harness_run", "c", "output-available", { tool: "projects_delete", args: { id: "p0" } }, { declined: true, message: "no" }),
    tool("harness_run", "d", "output-error", { tool: "tasks_get" }, undefined),
    tool("ui_open", "e", "output-available", { path: "/projects/p1" }, { opened: "/projects/p1" }),
    tool("ui_open_tab", "f", "input-available", { path: "/settings" }, undefined),
    tool("ui_open", "g", "output-available", { path: "//evil" }, { opened: "//evil" }),
    { type: "text", text: "Created Web " },
    { type: "text", text: "and opened it." },
  ],
}

const steps = stepsOf(message)
assert.deepEqual(
  steps.map((s) => [s.label, s.state]),
  [
    ['Looking up "project"', "done"],
    ["Creating projects", "done"],
    ["Deleting projects", "declined"],
    ["Reading tasks", "failed"],
    ["Opening /projects/p1", "done"],
    ["Opening /settings", "running"],
    ["Opening //evil", "done"],
  ],
)
assert.deepEqual(steps[1].ref, { label: "Web", path: "/projects/p1" })
assert.equal(steps[2].ref, undefined, "a declined step links nowhere")

assert.deepEqual(navigationsOf(message), [{ id: "e", path: "/projects/p1", newTab: false }], "only answered app paths navigate")
assert.equal(answerOf(message), "Created Web and opened it.")
assert.deepEqual(stepsOf({ id: "u", role: "user", parts: [] }), [])

const client = {
  id: "c",
  role: "assistant",
  parts: [
    tool("ui_dock", "x", "output-available", { action: "split_right" }, { client: { action: "split_right" } }),
    tool("ui_open_beside", "y", "output-available", { path: "//evil" }, { client: { action: "beside", path: "//evil", side: "right" } }),
    tool("ui_theme", "z", "input-available", { mode: "dark" }, undefined),
    tool("ui_shortcut", "w", "output-available", { id: "terminal" }, { client: { action: "shortcut", id: "terminal" } }),
  ],
}
assert.deepEqual(clientActionsOf(client), [
  { id: "x", act: { action: "split_right" } },
  { id: "w", act: { action: "shortcut", id: "terminal" } },
])
assert.deepEqual(stepsOf(client).map((s) => s.label), ["Split right", "Opening //evil beside", "Switching to dark", "Pressing terminal"])

console.log("assistant-steps: ok")
