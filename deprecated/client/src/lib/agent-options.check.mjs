/* The layering `shownOptions` states: the agent's own defaults, then this
   thread's picks, then the model and effort the row names — never the values a
   live session left in the shared store.

     pnpm exec tsx --tsconfig tsconfig.app.json src/lib/agent-options.check.mjs   (from deprecated/client/)
*/
import assert from "node:assert"
import { shownOptions } from "./agent-options.ts"

const opt = (id, cur, extra = {}) => ({ id, name: id, type: "boolean", currentValue: cur, ...extra })
const sel = (id, cur, values, extra = {}) => ({
  id,
  name: id,
  type: "select",
  currentValue: cur,
  options: values.map((v) => ({ value: v, name: v })),
  ...extra,
})

// The shared set is what a *live* thread last recorded (codeMode true); the
// probe's defaults say false. A thread with no picks must read false.
const known = {
  base: [opt("codeMode", true), opt("autoCompact", true)],
  byModel: {},
  defaults: { codeMode: false, autoCompact: true },
}
assert.equal(
  shownOptions(known, undefined).find((o) => o.id === "codeMode").currentValue,
  false,
  "a thread with no picks reads the agent's own default"
)

// This thread's own pick wins over the agent default.
assert.equal(
  shownOptions(known, { codeMode: true }).find((o) => o.id === "codeMode").currentValue,
  true,
  "the thread's pick wins"
)

// No defaults recorded (an older set, or one only a live session wrote): the
// base values stand, which is the old behaviour.
const nodefault = { base: [opt("codeMode", true)], byModel: {} }
assert.equal(
  shownOptions(nodefault, undefined).find((o) => o.id === "codeMode").currentValue,
  true,
  "no defaults keeps the base value"
)

// Model and effort are the row's, by category, whatever the set or the defaults say.
const models = {
  base: [
    sel("model", "a", ["a", "b"], { category: "model" }),
    sel("effort", "low", ["low", "high"], { category: "thought_level" }),
  ],
  byModel: {},
  defaults: { model: "a", effort: "low" },
}
const chosen = shownOptions(models, undefined, "b", "high")
assert.equal(chosen.find((o) => o.category === "model").currentValue, "b")
assert.equal(chosen.find((o) => o.category === "thought_level").currentValue, "high")

// A pick naming a value the agent no longer offers does not become the drawn value.
const stale = { base: [sel("model", "a", ["a"], { category: "model" })], byModel: {}, defaults: {} }
assert.equal(shownOptions(stale, undefined, "gone").find((o) => o.category === "model").currentValue, "a")

console.log("agent-options.check: ok")
