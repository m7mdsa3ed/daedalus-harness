/* The runnable check behind decision-table.ts: the grid shows a cell as one line
   of text, so what it must never do is change what a cell means on the way
   (a list of one becoming a value, the text "5" becoming the number), lose a
   column's cells on a rename, or let the text mean something the engine does not.

     pnpm run test:signal-decision-table   (from deprecated/client/)

   The engine half is the server's own `cellMatches` (nodes/decision.ts), imported
   here, so the language the grid writes is the one the step reads. */
import assert from "node:assert"

import {
  cellKind, formatCell, formatOutput, inputIdProblem, moveItem, newInputId, parseCell, parseOutput, portProblem, readTable, removeInput, renameInput, setCell, tablePorts,
} from "./decision-table.ts"

const { cellMatches } = await import(new URL("../../../../../../server/src/signals/nodes/decision.ts", import.meta.url).href)

// -- What a line of text means --
assert.strictEqual(parseCell(""), undefined, "empty: any value, no cell")
assert.strictEqual(parseCell("   "), undefined)
assert.strictEqual(parseCell("pass"), "pass")
assert.strictEqual(parseCell("  pass  "), "pass", "surrounding space is not part of a value")
assert.strictEqual(parseCell("5"), 5)
assert.strictEqual(parseCell("-2.5"), -2.5)
assert.strictEqual(parseCell("true"), true)
assert.strictEqual(parseCell("null"), null)
assert.strictEqual(parseCell('"5"'), "5", "quoted: the text, not the number")
assert.strictEqual(parseCell('"true"'), "true")
assert.strictEqual(parseCell('"a, b"'), "a, b", "quoted: a comma is part of the text")
assert.strictEqual(parseCell("*"), "*")
assert.strictEqual(parseCell("=value >= 15"), "=value >= 15")
assert.deepStrictEqual(parseCell("a, b"), ["a", "b"])
assert.deepStrictEqual(parseCell("a,b,"), ["a", "b"], "a trailing comma is a list still being typed")
assert.deepStrictEqual(parseCell("1, two, true"), [1, "two", true], "each item is read like a lone value")
assert.deepStrictEqual(parseCell('["a"]'), ["a"], "JSON for a list of one")
assert.deepStrictEqual(parseCell('{"k": 1}'), { k: 1 })
assert.strictEqual(parseCell("[oops"), "[oops", "text that is not JSON is the text")
assert.strictEqual(parseCell('"oops'), '"oops')

// -- Written back, a cell reads the same --
const cells = ["pass", "5", 5, true, false, null, "5", "true", "null", "a, b", "*", "-", "=value > 1", ["a", "b"], ["a"], [], [1, "1", true, "true"], ["x,y", "z"], ["=x", "b"], [["nested"]], { k: [1] }, " padded", "", "[x", '"quoted"', 0, -1.5]
for (const cell of cells) assert.deepStrictEqual(parseCell(formatCell(cell)), cell === "" ? undefined : cell, `${JSON.stringify(cell)} through "${formatCell(cell)}"`)
assert.strictEqual(formatCell(undefined), "")
assert.strictEqual(formatCell("pass"), "pass")
assert.strictEqual(formatCell(5), "5")
assert.strictEqual(formatCell("5"), '"5"')
assert.strictEqual(formatCell(["a", "b"]), "a, b")
assert.strictEqual(formatCell(["a"]), '["a"]', "a list of one is not written as the value")
assert.strictEqual(formatCell("=value > 1"), "=value > 1")

// -- What the engine reads out of what the grid writes --
const scope = { state: { limit: 10 } }
for (const [text, value, expected] of [
  ["", "anything", true],
  ["*", 3, true],
  ["pass", "pass", true],
  ["pass", "fail", false],
  ["5", 5, true],
  ["5", "5", false],
  ['"5"', "5", true],
  ["a, b", "b", true],
  ["a, b", "c", false],
  ['["a"]', "a", true],
  ["=value >= state.limit", 12, true],
  ["=value >= state.limit", 3, false],
  ["null", null, true],
]) assert.strictEqual(cellMatches(parseCell(text), value, scope), expected, `"${text}" against ${JSON.stringify(value)}`)

// -- The hint beside a cell --
assert.deepStrictEqual(["", "*", "-", "pass", "a, b", "=x", "5", '["a"]'].map((t) => cellKind(parseCell(t))), ["any", "any", "any", "value", "list", "expr", "value", "list"])

// -- A row's cells --
const rule = { label: "r", when: { a: "x", b: 1 }, port: "go", output: { n: 1 } }
assert.deepStrictEqual(setCell(rule, "a", "y, z"), { ...rule, when: { a: ["y", "z"], b: 1 } })
assert.deepStrictEqual(setCell(rule, "a", ""), { ...rule, when: { b: 1 } }, "emptying a cell takes it out: the row matches any value there")
assert.deepStrictEqual(setCell({ port: "go" }, "a", "x"), { port: "go", when: { a: "x" } }, "a row with no cells yet")
assert.deepStrictEqual(rule.when, { a: "x", b: 1 }, "the row it was given is not changed")
assert.strictEqual(setCell(rule, "a", "").output, rule.output, "what the grid does not edit stays on the row")

// -- Renaming and removing an input --
const inputs = [{ id: "a", label: "A", value: "=state.a" }, { id: "b", value: "=state.b" }]
const rules = [{ when: { a: "x", b: 1 }, port: "p" }, { when: { b: 2 }, port: "q" }, { port: "r" }]
const renamed = renameInput(inputs, rules, "a", "alpha")
assert.deepStrictEqual(renamed.inputs.map((i) => i.id), ["alpha", "b"])
assert.deepStrictEqual(renamed.inputs[0], { id: "alpha", label: "A", value: "=state.a" }, "an input keeps its heading and value")
assert.deepStrictEqual(Object.keys(renamed.rules[0].when), ["alpha", "b"], "the cells follow the name and keep their order")
assert.deepStrictEqual(renamed.rules[1], rules[1], "a row without that cell is the same row")
assert.strictEqual(renameInput(inputs, rules, "a", "a").rules, rules)
const removed = removeInput(inputs, rules, "b")
assert.deepStrictEqual(removed.inputs.map((i) => i.id), ["a"])
assert.deepStrictEqual(removed.rules.map((r) => r.when), [{ a: "x" }, {}, undefined], "the column's cells leave every row")
assert.deepStrictEqual(rules[0].when, { a: "x", b: 1 }, "the rows it was given are not changed")

// -- Ids and ports --
assert.strictEqual(newInputId([]), "input_1")
assert.strictEqual(newInputId([{ id: "input_2" }]), "input_3", "never one already taken")
assert.strictEqual(inputIdProblem(inputs, 0, "alpha"), null)
assert.strictEqual(inputIdProblem(inputs, 0, "a"), null, "an input's own id is not a clash")
assert.match(inputIdProblem(inputs, 0, "b"), /Another input/)
assert.match(inputIdProblem(inputs, 0, "1x"), /Letters, digits/)
assert.match(inputIdProblem(inputs, 0, ""), /Letters, digits/)
assert.strictEqual(portProblem("go"), null)
assert.match(portProblem(""), /needs a port/)
assert.match(portProblem(undefined), /needs a port/)
assert.match(portProblem("error"), /"error"/)
assert.deepStrictEqual(tablePorts([{ port: "a" }, { port: "" }, { port: "b" }, { port: "a" }, {}]), ["a", "b"])

// -- Order is priority --
assert.deepStrictEqual(moveItem([1, 2, 3], 0, 1), [2, 1, 3])
assert.deepStrictEqual(moveItem([1, 2, 3], 2, -1), [1, 3, 2])
const edge = [1, 2]
assert.strictEqual(moveItem(edge, 0, -1), edge, "past the top is no move")
assert.strictEqual(moveItem(edge, 1, 1), edge)

// -- Row outputs --
assert.strictEqual(formatOutput(undefined), "")
assert.strictEqual(formatOutput({ n: 1 }), '{"n":1}')
assert.deepStrictEqual(parseOutput(""), { ok: true, value: undefined })
assert.deepStrictEqual(parseOutput('{"n": "=inputs.a"}'), { ok: true, value: { n: "=inputs.a" } })
assert.deepStrictEqual(parseOutput("5"), { ok: true, value: 5 })
assert.deepStrictEqual(parseOutput("{oops"), { ok: false })

// -- A config written elsewhere --
assert.deepStrictEqual(readTable(undefined), { inputs: [], rules: [] })
assert.deepStrictEqual(readTable({ inputs: "nope", rules: [1, null, { port: "a" }] }), { inputs: [], rules: [{ port: "a" }] }, "anything that is not a list of objects reads as empty")

console.log("decision-table.check ok")
