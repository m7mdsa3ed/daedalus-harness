/* The runnable check behind scenario.ts: what the Simulate panel saves and what
   it sends to the simulator are built by pure functions, and a mistake in one is
   a scenario that silently runs as something else.

     pnpm run test:signal-scenario   (from deprecated/client/)

   The answer kinds exist twice - a step type declares `simulate: { kind }` on the
   server, scenario.ts says what a result of that kind is - and a kind the client
   does not know is a step the form cannot script. So the check reads the
   server's own step files and compares. */
import assert from "node:assert"
import { readdirSync, readFileSync } from "node:fs"

import {
  answerKind,
  eventTriggerNames,
  foreignKeys,
  readScripts,
  readSetup,
  replacePorts,
  scriptSummary,
  simulateBody,
  tidyScript,
  tidyScripts,
  tidySetup,
} from "./scenario.ts"

const info = (simulate) => ({ type: "x", category: "flow", label: "X", description: "", fields: [], ports: [{ id: "out" }], simulate })
const node = (config = {}) => ({ id: "n", type: "x", config })

// -- Every kind a server step declares is one the form can script --
const nodesDir = new URL("../../../../../../server/src/signals/nodes/", import.meta.url)
const declared = new Set()
for (const file of readdirSync(nodesDir)) {
  if (!file.endsWith(".ts") || file === "types.ts") continue
  for (const m of readFileSync(new URL(file, nodesDir), "utf8").matchAll(/simulate: \{ kind: "([a-z]+)"/g)) declared.add(m[1])
}
assert.ok(declared.size >= 6, "the server's step files declare their simulate kinds where this check looks")
for (const kind of declared) assert.ok(answerKind(node(), info({ kind })), `the form has no answer for the server's "${kind}" kind`)

// -- answerKind --
assert.strictEqual(answerKind(node(), info(null)), null, "a step with no outside answer has none")
assert.strictEqual(answerKind(node(), undefined), null, "an unknown type has none")
assert.strictEqual(answerKind(node(), info({ kind: "tool" })).label, "Tool result")
assert.strictEqual(answerKind(node({ async: { idPath: "callId" } }), info({ kind: "tool" })).label, "Job result", "a tool that starts a job answers with the job's output")
const switching = info({ kind: "ai", as: [{ kind: "http", when: { mode: "b" } }] })
assert.strictEqual(answerKind(node({ mode: "b" }), switching).label, "HTTP response", "a matching config switches the kind")
assert.strictEqual(answerKind(node({ mode: "a" }), switching).label, "AI output")
assert.strictEqual(answerKind(node(), info({ kind: "event" })).waits, true, "a wait takes one answer per wait")
assert.strictEqual(answerKind(node(), info({ kind: "person" })).waits, true)
assert.strictEqual(answerKind(node(), info({ kind: "tool" })).waits, false)

// -- tidyScript: nothing said is nothing saved --
assert.strictEqual(tidyScript(null), null)
assert.strictEqual(tidyScript({}), null)
assert.strictEqual(tidyScript({ results: [], error: "  ", visits: [null, null] }), null)
assert.deepStrictEqual(tidyScript({ results: [{ ok: true }], error: " boom " }), { results: [{ ok: true }], error: "boom" })
assert.deepStrictEqual(tidyScript({ results: [null] }), { results: [null] }, "a null result is still a result")
assert.strictEqual(tidyScript({ afterMinutes: 5 }), null, "a delay with nothing to delay says nothing")
assert.deepStrictEqual(tidyScript({ results: [1], afterMinutes: 0 }), { results: [1], afterMinutes: 0 })

// A blank visit in the middle holds the later ones' place; trailing blanks go.
assert.deepStrictEqual(tidyScript({ visits: [null, { input: { state: {} } }, { input: { state: { tries: 2 } } }, null, {}] }), {
  visits: [null, null, { input: { state: { tries: 2 } } }],
})
// A replaced visit always has an output, and its delay only counts when it is replaced.
assert.deepStrictEqual(tidyScript({ visits: [{ port: "busy" }] }), { visits: [{ port: "busy", output: null }] })
assert.deepStrictEqual(tidyScript({ visits: [{ output: { a: 1 }, afterMinutes: 3 }] }), { visits: [{ output: { a: 1 }, afterMinutes: 3 }] })
assert.deepStrictEqual(tidyScript({ visits: [{ input: { last: null }, afterMinutes: 3 }] }), { visits: [{ input: { last: null } }] }, "an explicit null `last` is kept; a delay on a step that runs is not")

assert.deepStrictEqual(tidyScripts({ a: {}, b: { results: [1] }, c: { visits: [null] } }), { b: { results: [1] } })

// -- scriptSummary --
assert.deepStrictEqual(scriptSummary(null, null), [])
assert.deepStrictEqual(scriptSummary({ results: [1, 2] }, answerKind(node(), info({ kind: "tool" }))), ["2 results"])
assert.deepStrictEqual(scriptSummary({ results: [1] }, answerKind(node(), info({ kind: "event" }))), ["1 answer"])
assert.deepStrictEqual(scriptSummary({ results: [1], error: "x" }, null), ["fails"], "an error wins over the results")
assert.deepStrictEqual(scriptSummary({ visits: [{ input: { last: 1 } }, null, { port: "no", input: { event: {} } }] }, null), ["input on visit 1, 3", "replaced on visit 3"])

// -- Reading what is stored --
assert.deepStrictEqual(readScripts(null), {})
assert.deepStrictEqual(readScripts([1]), {})
assert.deepStrictEqual(readScripts({ a: { results: [1] }, b: "nope", c: [1], "child/step": { error: "x" } }), { a: { results: [1] }, "child/step": { error: "x" } })
assert.deepStrictEqual(readSetup(undefined), {}, "an older server sends no setup")
assert.deepStrictEqual(readSetup([]), {})

// -- tidySetup --
assert.strictEqual(tidySetup({}), null)
assert.strictEqual(tidySetup({ startAt: "", subject: { type: "lead", id: "" }, state: {}, entry: "", startEvent: { name: "" }, maxDays: 0, events: [] }), null)
assert.deepStrictEqual(
  tidySetup({ subject: { type: "lead", id: 7 }, state: { tries: 1 }, maxDays: 3 }),
  { subject: { type: "lead", id: "7" }, state: { tries: 1 }, maxDays: 3 },
  "a subject id is a string on the wire"
)

// -- simulateBody: the scenario as one simulate call --
const definition = {
  nodes: [
    { id: "load", type: "tool", config: {} },
    { id: "call", type: "subflow", config: {} },
  ],
  edges: [{ id: "e", source: "load", target: "call" }],
  triggers: [
    { id: "t1", type: "manual" },
    { id: "t2", type: "event", event: "lead.assigned" },
    { id: "t3", type: "event", event: "lead.assigned" },
    { id: "t4", type: "event", event: "" },
  ],
}
const bare = simulateBody({ definition, settings: { a: 1 }, input: { id: 1 }, setup: {}, scripts: {} })
assert.deepStrictEqual(
  bare,
  { definition, settings: { a: 1 }, input: { id: 1 }, subject: { type: "test", id: "1" }, script: { nodes: {} } },
  "an empty scenario is the draft, the input and the default subject"
)
const events = [{ at: "2026-01-05T10:00:00.000Z", event: { name: "call.inbound", payload: { from: "+966500000000" } } }]
const full = simulateBody({
  definition,
  settings: {},
  input: null,
  setup: { startAt: "2026-01-05T08:00:00.000Z", subject: { type: "lead", id: "L1" }, state: { attempts: 2 }, entry: "call", startEvent: { name: "lead.assigned" }, maxDays: 14, events },
  scripts: { load: { results: [{ id: "L1" }] }, call: {}, "sdr-call-attempt/dial": { visits: [{ port: "busy" }] } },
})
assert.strictEqual(full.startAt, "2026-01-05T08:00:00.000Z")
assert.deepStrictEqual(full.subject, { type: "lead", id: "L1" })
assert.deepStrictEqual(full.state, { attempts: 2 })
assert.strictEqual(full.entry, "call")
assert.deepStrictEqual(full.startEvent, { name: "lead.assigned" })
assert.strictEqual(full.maxDays, 14)
assert.deepStrictEqual(
  full.script,
  { nodes: { load: { results: [{ id: "L1" }] }, "sdr-call-attempt/dial": { visits: [{ port: "busy", output: null }] } }, events },
  "the scripts go tidied; the timed events ride in the script"
)

// -- The small readers --
assert.deepStrictEqual(foreignKeys({ load: {}, gone: {}, "sdr-call-attempt/dial": {} }, definition), ["gone", "sdr-call-attempt/dial"])
assert.deepStrictEqual(replacePorts([]), [{ id: "out" }])
assert.deepStrictEqual(replacePorts([{ id: "yes" }, { id: "no" }]), [{ id: "yes" }, { id: "no" }])
assert.deepStrictEqual(eventTriggerNames(definition), ["lead.assigned"], "each event once, unnamed triggers left out")

console.log("scenario: ok")
