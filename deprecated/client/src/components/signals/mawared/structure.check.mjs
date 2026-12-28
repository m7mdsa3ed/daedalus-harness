/* The runnable check behind structure.ts and the decision card (node-meta.ts):
   sections are only names a person gave to steps, so what they must never do is
   take a step with them when deleted, draw a frame that lies about what is in it,
   or miss a state key a step writes or reads; and a decision table's card must
   say each row once and draw each port once.

     pnpm run test:signal-structure   (from deprecated/client/)  */
import assert from "node:assert"

import { nodePorts, ruleRows, rulesHeight, RULES_MAX, RULE_ROW_H, RULES_PAD_Y, bodyHeight } from "./node-meta.ts"
import { newSectionId, removeSection, sectionCards, sectionCss, sectionFrames, sectionsOf, stateUsage } from "./structure.ts"

const n = (id, type = "step", extra = {}) => ({ id, type, config: {}, ...extra })
const types = new Map([["step", { type: "step", category: "flow", label: "Step", description: "", fields: [], ports: [{ id: "out" }] }]])
const def = (nodes, extra = {}) => ({ nodes, edges: [], triggers: [{ id: "t", type: "manual" }], ...extra })

// -- Sections: order, colours, ids --
const sections = [{ id: "intake", title: "Intake", color: "teal" }, { id: "review", title: "" }, { id: "", title: "no id" }]
assert.deepStrictEqual(sectionsOf({ sections }).map((s) => [s.id, s.title, s.index]), [["intake", "Intake", 0], ["review", "review", 1]], "a section with no id is skipped, one with no title is named by its id")
assert.strictEqual(sectionCss("teal", 5), "var(--wf-cat-data)")
assert.strictEqual(sectionCss("oklch(0.5 0.1 20)", 0), "oklch(0.5 0.1 20)")
assert.strictEqual(sectionCss("expression(alert(1))", 1), "var(--wf-cat-data)", "an arbitrary string is not taken as a colour")
assert.strictEqual(newSectionId({ sections: [{ id: "call_results", title: "x" }] }, "Call results"), "call_results_2")
assert.strictEqual(newSectionId({}, "  !!  "), "section")

// -- Deleting a section keeps its steps, ungrouped --
const grouped = def([n("a", "step", { section: "intake" }), n("b", "step", { section: "review" }), n("c")], { sections: [{ id: "intake", title: "I" }, { id: "review", title: "R" }] })
const less = removeSection(grouped, "intake")
assert.deepStrictEqual(less.sections.map((s) => s.id), ["review"])
assert.deepStrictEqual(less.nodes.map((x) => [x.id, x.section]), [["a", undefined], ["b", "review"], ["c", undefined]])
assert.strictEqual(removeSection(less, "review").sections, undefined, "the last section removed leaves no empty list")
assert.ok(!("section" in removeSection(grouped, "intake").nodes[0]), "the key is gone, not set to undefined")

// -- Focus keeps a section's steps and the triggers and interrupts that lead into them --
const wired = def([n("a", "step", { section: "intake" }), n("b", "step", { section: "review" })], { triggers: [{ id: "t", type: "manual", entry: "a" }, { id: "u", type: "manual", entry: "b" }], interrupts: [{ id: "i", event: "x", action: "goto", goto: "a" }], sections: [{ id: "intake", title: "I" }] })
assert.deepStrictEqual([...sectionCards(wired, "intake")].sort(), ["a", "interrupt:i", "trigger:t"].sort())

// -- Frames: drawn only where honest --
const rect = (m) => (m.rect ? { x: m.rect[0], y: m.rect[1], w: m.rect[2], h: m.rect[3] } : null)
const A = { sections: [{ id: "one", title: "One" }, { id: "two", title: "Two" }] }
const apart = { ...A, nodes: [n("a", "step", { section: "one", rect: [0, 0, 100, 50] }), n("b", "step", { section: "one", rect: [0, 200, 100, 50] }), n("c", "step", { section: "two", rect: [600, 0, 100, 50] })] }
const frames = sectionFrames(apart, rect)
assert.deepStrictEqual(frames.map((f) => [f.section.id, f.count]), [["one", 2], ["two", 1]])
assert.deepStrictEqual(frames[0].box, { x: -22, y: -40, w: 144, h: 312 }, "padding on every side, room above for the title")
const crossed = { ...A, nodes: [...apart.nodes, n("x", "step", { rect: [0, 100, 100, 50] })] }
assert.deepStrictEqual(sectionFrames(crossed, rect).map((f) => f.section.id), ["two"], "a frame that would hold a foreign step is left out")
assert.deepStrictEqual(sectionFrames({ ...crossed, nodes: [...apart.nodes, n("x", "note", { rect: [0, 100, 100, 50] })] }, rect).map((f) => f.section.id), ["one", "two"], "a note does not count")
const touching = { ...A, nodes: [n("a", "step", { section: "one", rect: [0, 0, 100, 50] }), n("c", "step", { section: "two", rect: [110, 0, 100, 50] })] }
assert.deepStrictEqual(sectionFrames(touching, rect), [], "two frames that run into each other are both left out")
assert.deepStrictEqual(sectionFrames({ ...A, nodes: [n("a", "step", { section: "one" })] }, rect), [], "a step with no position has no frame")

// -- State: who writes and who reads --
const stateful = def(
  [
    n("s", "set", { config: { ops: [{ path: "lead.status", op: "set", value: "new" }, { path: "tries", op: "inc" }] } }),
    n("r", "step", { name: "Reader", config: { text: "Hello {{state.lead.name}}", cond: "=state.tries > 2" } }),
    n("k", "step", { assign: [{ path: "kept", value: "=output.x" }], config: { when: "state.kept" } }),
    n("c1", "cadence.record", { config: { key: "followup" } }),
    n("c2", "cadence.plan", { config: { key: "followup" } }),
    n("sub", "subflow", { config: { signal: "child", state: "share" } }),
    n("nostate", "step", { config: { note: "lookalikes: nostate.y, mystate.z and $state.w" } }),
  ],
  {
    on: [{ id: "h", event: "agent.done", when: "state.tries", steps: [n("hs", "step", { config: { v: "=state.late" } })] }],
    interrupts: [{ id: "i", event: "cancel", action: "cancel", when: "state.lead.vip" }],
    onFailure: [n("f", "step", { config: { v: "=state.tries" } })],
  },
)
const u = stateUsage(stateful, types)
const by = Object.fromEntries(u.keys.map((k) => [k.key, k]))
assert.deepStrictEqual(Object.keys(by).sort(), ["cadences.followup", "kept", "late", "lead", "tries"], "keys are first names, a cadence its own cursor; lookalikes are not references")
assert.deepStrictEqual(by.lead.writes.map((x) => x.cardId), ["s"], "a set op's path belongs to its first name")
assert.deepStrictEqual(by.lead.reads.map((x) => x.cardId).sort(), ["interrupt:i", "r"].sort())
assert.deepStrictEqual(by.tries.writes.map((x) => x.cardId), ["s"])
assert.deepStrictEqual(by.tries.reads.map((x) => String(x.cardId)).sort(), ["handler:h", "null", "r"], "reads: the step, the handler's condition and the on-failure step (no card)")
assert.deepStrictEqual(by.kept.writes.map((x) => x.cardId), ["k"])
assert.deepStrictEqual(by.kept.reads.map((x) => x.cardId), ["k"])
assert.deepStrictEqual(by["cadences.followup"].writes.map((x) => x.cardId), ["c1"], "record moves the cursor")
assert.deepStrictEqual(by["cadences.followup"].reads.map((x) => x.cardId), ["c2"], "plan only reads it")
assert.deepStrictEqual(by.late.reads.map((x) => [x.cardId, x.stepId, x.where]), [["handler:h", null, by.late.reads[0].where]], "a handler's step lights its card, selects nothing")
assert.deepStrictEqual(u.shared.map((x) => x.signal), ["child"], "a signal that shares its state may write any key")
assert.deepStrictEqual(stateUsage(def([n("a")]), types).keys, [])
assert.strictEqual(u.keys.map((k) => k.key).join(), [...u.keys.map((k) => k.key)].sort((a, b) => a.localeCompare(b)).join(), "keys are listed alphabetically")

// -- A decision table's card --
const rules = (count) => Array.from({ length: count }, (_, i) => ({ label: `Row ${i}`, when: {}, port: `p${i % 3}` }))
const decision = (config) => ({ id: "d", type: "decision", config })
assert.deepStrictEqual(ruleRows(n("x")), { rows: [], more: 0 }, "only a decision draws rows")
assert.strictEqual(rulesHeight(n("x")), 0)
const small = ruleRows(decision({ rules: [{ label: "  Approved  ", port: "merge" }, { when: { verdict: "changes", ci: ["a", "b"], any: "*", x: "=value > 1" }, port: "revise" }, { port: "" }] }))
assert.deepStrictEqual(small.rows.map((r) => [r.label, r.port]), [["Approved", "merge"], ["verdict changes, ci a/b, x value > 1", "revise"], ["Row 3", ""]], "a label, else the cells in short (wildcards left out), else the row's number")
assert.strictEqual(rulesHeight(decision({ rules: rules(3) })), 1 + RULES_PAD_Y * 2 + 3 * RULE_ROW_H)
const long = ruleRows(decision({ rules: rules(RULES_MAX + 4) }))
assert.strictEqual(long.rows.length, RULES_MAX - 1, "a long table shows one line fewer, for the 'more' line")
assert.strictEqual(long.more, 5)
assert.strictEqual(rulesHeight(decision({ rules: rules(RULES_MAX + 4) })), 1 + RULES_PAD_Y * 2 + RULES_MAX * RULE_ROW_H, "the block is never taller than RULES_MAX lines")
assert.strictEqual(bodyHeight(decision({ rules: rules(2) }), undefined) - bodyHeight(decision({}), undefined), rulesHeight(decision({ rules: rules(2) })), "the card's body grows by exactly the rows' block")

// Several rows leading to one port draw that port once, then the default.
const info = { type: "decision", category: "flow", label: "Decision table", description: "", fields: [], ports: "dynamic", ui: { icon: "table", ports: { from: "rules", idKey: "port", append: [{ id: "default", label: "no rule matched" }] } } }
assert.deepStrictEqual(nodePorts(decision({ rules: [{ port: "a" }, { port: "b" }, { port: "a" }, { port: "default" }] }), info).map((p) => p.id), ["a", "b", "default"])
assert.deepStrictEqual(nodePorts(decision({}), info).map((p) => p.id), ["default"])

console.log("structure.check ok")
