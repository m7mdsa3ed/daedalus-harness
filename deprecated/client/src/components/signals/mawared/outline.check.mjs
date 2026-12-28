/* The runnable check behind outline.ts: the Outline panel is a walk of the draft,
   and what it must never do is leave a step out, list one twice or call a loop a
   new step.

     pnpm run test:signal-outline   (from deprecated/client/)

   The sentences are readable.ts's; this pins the shape - the numbering, the
   depth, where a branch, a jump and a stop are said. */
import assert from "node:assert"

import { buildOutline, groupOutline, outlineText, stopText } from "./outline.ts"

const type = (t, ports, label) => [t, { type: t, category: "flow", label, description: "", fields: [], ports }]
const info = new Map([
  type("step", [{ id: "out" }], "Step"),
  type("if", [{ id: "true", label: "yes" }, { id: "false", label: "no" }], "If"),
  type("route", [{ id: "answered" }, { id: "no_answer" }, { id: "busy" }], "Route"),
])
const n = (id, t = "step", extra = {}) => ({ id, type: t, name: id.toUpperCase(), config: {}, ...extra })
const e = (source, target, sourcePort, label) => ({ id: [source, sourcePort ?? "out", target].join("-"), source, target, ...(sourcePort ? { sourcePort } : {}), ...(label ? { label } : {}) })
const said = (l) => {
  if (l.kind === "step") return l.number + ":" + l.nodeId
  if (l.kind === "jump") return (l.back ? "back" : "on") + ":" + l.number
  if (l.kind === "branch") return l.label
  if (l.kind === "stop") return l.ports.join("|")
  return l.id
}
const shape = (lines) => lines.map((l) => [l.depth, l.kind, said(l)].join(" ").trimEnd())

// -- A chain stays at one depth and says nothing between its steps --
const chain = { nodes: [n("a"), n("b"), n("c")], edges: [e("a", "b"), e("b", "c")], triggers: [{ id: "t", type: "manual" }] }
assert.deepStrictEqual(shape(buildOutline(chain, info)), ["0 trigger t", "1 step 1:a", "1 step 2:b", "1 step 3:c", "2 stop"], "three steps in order, and the last one ends the run")

// -- A named link on a chain is said, without indenting what follows --
const named = { nodes: [n("a"), n("b")], edges: [e("a", "b", undefined, "once loaded")], triggers: [{ id: "t", type: "manual" }] }
assert.deepStrictEqual(shape(buildOutline(named, info)).slice(1, 4), ["1 step 1:a", "2 branch once loaded", "1 step 2:b"])

// -- A loop: wait, call, route; one way goes on, one goes back, one leads nowhere --
const loop = {
  nodes: [n("wait"), n("call"), n("route", "route"), n("book"), n("retry"), n("note", "note")],
  edges: [e("wait", "call"), e("call", "route"), e("route", "book", "answered", "they picked up"), e("route", "retry", "no_answer"), e("retry", "wait")],
  triggers: [{ id: "t", type: "event", event: "lead.assigned" }],
}
const lines = buildOutline(loop, info)
assert.deepStrictEqual(shape(lines), [
  "0 trigger t",
  "1 step 1:wait",
  "1 step 2:call",
  "1 step 3:route",
  "2 stop busy",
  "2 branch answered: they picked up",
  "3 step 4:book",
  "4 stop",
  "2 branch no answer",
  "3 step 5:retry",
  "3 jump back:1",
])
const steps = lines.filter((l) => l.kind === "step")
assert.deepStrictEqual(
  steps.map((s) => s.nodeId),
  ["wait", "call", "route", "book", "retry"],
  "every step once, and a canvas note is not a step"
)
assert.strictEqual(steps[2].type, "Route", "a step carries its type's label")

// -- Two branches meeting: the second says where it continues, and that is not a loop --
const meet = {
  nodes: [n("ask", "if"), n("yes"), n("no"), n("done")],
  edges: [e("ask", "yes", "true"), e("ask", "no", "false"), e("yes", "done"), e("no", "done")],
  triggers: [{ id: "t", type: "manual" }],
}
assert.deepStrictEqual(shape(buildOutline(meet, info)), ["0 trigger t", "1 step 1:ask", "2 branch yes", "3 step 2:yes", "3 step 3:done", "4 stop", "2 branch no", "3 step 4:no", "3 jump on:3"])

// -- An error path is a branch of its own, and an unlinked one is never called a dead end --
const failing = {
  nodes: [n("a", "step", { onError: "continue" }), n("b"), n("c", "step", { onError: "continue" })],
  edges: [e("a", "b", "error"), e("b", "c")],
  triggers: [{ id: "t", type: "manual" }],
}
const failed = buildOutline(failing, info)
assert.deepStrictEqual(shape(failed), ["0 trigger t", "1 step 1:a", "2 stop", "2 branch error", "1 step 2:b", "1 step 3:c", "2 stop"])
assert.strictEqual(failed.find((l) => l.kind === "branch").error, true)

// -- A trigger with its own entry starts there; steps nothing reaches still come last --
const entries = {
  nodes: [n("a"), n("b"), n("orphan")],
  edges: [e("a", "b")],
  triggers: [
    { id: "t1", type: "manual" },
    { id: "t2", type: "webhook", entry: "b" },
  ],
}
assert.deepStrictEqual(shape(buildOutline(entries, info)), ["0 trigger t1", "1 step 1:a", "1 step 2:b", "2 stop", "0 trigger t2", "1 jump on:2", "0 step 3:orphan", "1 stop"])

// -- Interrupts and handlers: a goto lists what only it reaches --
const broken = {
  nodes: [n("a"), n("handoff")],
  edges: [],
  triggers: [{ id: "t", type: "manual" }],
  interrupts: [
    { id: "i1", event: "lead.owner_changed", action: "goto", goto: "handoff" },
    { id: "i2", event: "lead.closed", action: "cancel" },
  ],
  on: [{ id: "h1", event: "lead.updated", steps: [n("x"), n("y")] }],
}
const both = buildOutline(broken, info)
assert.deepStrictEqual(shape(both), ["0 trigger t", "1 step 1:a", "2 stop", "0 interrupt i1", "1 step 2:handoff", "2 stop", "0 interrupt i2", "0 handler h1"])
assert.match(both[3].text, /jumps to HANDOFF, wherever it is$/)
assert.match(both[6].text, /is cancelled, wherever it is$/)
assert.match(both[7].text, /does: X, then Y$/)

// -- No trigger and no type info: still every step --
assert.deepStrictEqual(shape(buildOutline({ nodes: [n("a"), n("b")], edges: [e("a", "b")], triggers: [] }, new Map())), ["0 step 1:a", "0 step 2:b", "1 stop"])

// -- Under sections: the flow's own numbers, each line with the step that owns it --
const sectioned = {
  nodes: [n("ask", "if", { section: "one" }), n("yes", "step", { section: "two" }), n("no", "step", { section: "one" }), n("done"), n("ghost", "step", { section: "gone" })],
  edges: [e("ask", "yes", "true"), e("ask", "no", "false"), e("yes", "done"), e("no", "done")],
  triggers: [{ id: "t", type: "manual" }],
  interrupts: [{ id: "i", event: "x", action: "cancel" }],
  sections: [{ id: "one", title: "One" }, { id: "two", title: "Two" }, { id: "empty", title: "Empty" }],
}
const flat = buildOutline(sectioned, info)
const grouped = groupOutline(flat, sectioned)
assert.deepStrictEqual(
  grouped.map((g) => [g.id, g.kind, g.title]),
  [["starts", "starts", "Starts"], ["section:one", "section", "One"], ["section:two", "section", "Two"], ["steps", "steps", "No section"], ["events", "events", "Events"]],
  "starts, sections in their order (an empty one is left out), the steps in none, then the events"
)
const inGroup = (id) => shape(grouped.find((g) => g.id === id).lines)
assert.deepStrictEqual(inGroup("starts"), ["0 trigger t"])
assert.deepStrictEqual(inGroup("section:one"), ["0 step 1:ask", "1 branch yes", "1 branch no", "2 step 4:no", "2 jump on:3"], "the branches stay under the step that makes them, the jump under the step it follows, depths start at the group's own shallowest line")
assert.deepStrictEqual(inGroup("section:two"), ["0 step 2:yes"], "numbers are the walk's, so a section can read 2 where another reads 1 and 4")
assert.deepStrictEqual(inGroup("steps"), ["3 step 3:done", "4 stop", "0 step 5:ghost", "1 stop"], "a step in no section, or in one the signal does not list, is in none; depth is relative to the group's shallowest line (the unreached step), so a step reached through a branch keeps its indent")
assert.deepStrictEqual(inGroup("events"), ["0 interrupt i"])
assert.deepStrictEqual(
  grouped.flatMap((g) => g.lines).filter((l) => l.kind === "step").map((l) => l.number).sort((a, b) => a - b),
  [1, 2, 3, 4, 5],
  "every step is in exactly one group"
)
assert.strictEqual(grouped.flatMap((g) => g.lines).length, flat.length, "no line is dropped or listed twice")
assert.strictEqual(groupOutline(flat, { ...sectioned, sections: [] }), null, "no sections: the plain outline")
assert.strictEqual(groupOutline(flat, { ...sectioned, sections: undefined }), null)
// A jump right after a trigger continues the trigger's line.
const entry = { nodes: [n("a", "step", { section: "one" }), n("b", "step", { section: "one" })], edges: [e("a", "b")], triggers: [{ id: "t1", type: "manual" }, { id: "t2", type: "webhook", entry: "b" }], sections: [{ id: "one", title: "One" }] }
const entryGroups = groupOutline(buildOutline(entry, info), entry)
assert.deepStrictEqual(shape(entryGroups[0].lines), ["0 trigger t1", "0 trigger t2", "1 jump on:2"], "a trigger whose entry is already listed says so under the triggers")

// -- As text --
assert.strictEqual(stopText([]), "the run ends here")
assert.strictEqual(stopText(["busy", "no answer"]), "not connected: busy, no answer - the run ends there")
const text = outlineText(lines).split("\n")
assert.match(text[1], /^ {2}1\. WAIT/)
assert.strictEqual(text[4], "    (not connected: busy - the run ends there)")
assert.strictEqual(text[5], "    answered: they picked up:")
assert.strictEqual(text[10], "      back to 1. WAIT")
assert.strictEqual(outlineText(buildOutline({ nodes: [n("a", "step", { notes: " Why it is here. " })], edges: [], triggers: [] }, info)), "1. A\n   Why it is here.\n  (the run ends here)")

console.log("outline: ok")
