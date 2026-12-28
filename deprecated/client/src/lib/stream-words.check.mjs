/* The arrival effects' runs (`wrapRuns`): a commit's words are one span, a
   standing run keeps its name, the caret rides the newest, old runs fold back.

     pnpm test:stream-words   (from deprecated/client/)
*/
import assert from "node:assert"

import { RUN_LIVE_MS, createRunMemory, wrapRuns } from "./stream-words.ts"

const tree = (...paragraphs) => ({
  type: "root",
  children: paragraphs.map((text) => ({ type: "element", tagName: "p", children: [{ type: "text", value: text }] })),
})
const textOf = (node) => (node.type === "text" ? node.value : (node.children ?? []).map(textOf).join(""))
const spans = (node, out = []) => {
  for (const child of node.children ?? []) {
    if (child.type === "element" && child.tagName.startsWith("t-w")) out.push(child)
    else spans(child, out)
  }
  return out
}
const render = (memory, now, ...paragraphs) => {
  const t = tree(...paragraphs)
  const before = textOf(t)
  wrapRuns(t, memory, now)
  assert.equal(textOf(t), before, "wrapping never changes the text")
  return spans(t).map((s) => ({ name: s.tagName, text: textOf(s), caret: s.properties["data-tail"] === "0" }))
}

// One commit is one run, and the caret is on it.
{
  const memory = createRunMemory()
  assert.deepEqual(render(memory, 0, "one two three"), [{ name: "t-w0", text: "one two three", caret: true }])
}

// Each later commit is a run of its own; the earlier keeps its name and text.
{
  const memory = createRunMemory()
  render(memory, 0, "one two")
  const second = render(memory, 50, "one two three four")
  assert.deepEqual(second, [
    { name: "t-w0", text: "one two", caret: false },
    { name: "t-w2", text: "three four", caret: true },
  ])
  // A render with nothing new (a re-render, StrictMode's second pass) adds no run.
  assert.deepEqual(render(memory, 60, "one two three four"), second)
}

// A run crossing a paragraph is a span per text node, the caret on its last.
{
  const memory = createRunMemory()
  render(memory, 0, "one two")
  assert.deepEqual(render(memory, 50, "one two three", "four five"), [
    { name: "t-w0", text: "one two", caret: false },
    { name: "t-w2", text: "three", caret: false },
    { name: "t-w3", text: "four five", caret: true },
  ])
}

// A run folds back into plain text once its fade is over; the newest never does.
{
  const memory = createRunMemory()
  render(memory, 0, "one two")
  render(memory, 50, "one two three")
  const later = render(memory, 50 + RUN_LIVE_MS + 1, "one two three four")
  assert.deepEqual(later, [{ name: "t-w3", text: "four", caret: true }])
  const quiet = render(memory, 10_000, "one two three four")
  assert.deepEqual(quiet, [{ name: "t-w3", text: "four", caret: true }], "the newest run keeps the caret")
}

// Fewer words than last time is a new tail block: nothing carries over.
{
  const memory = createRunMemory()
  render(memory, 0, "one two three four five")
  assert.deepEqual(render(memory, 50, "six seven"), [{ name: "t-w0", text: "six seven", caret: true }])
}

// Code is not prose: a fence's text is never wrapped or counted.
{
  const memory = createRunMemory()
  const t = tree("intro")
  t.children.push({ type: "element", tagName: "pre", children: [{ type: "element", tagName: "code", children: [{ type: "text", value: "let x = 1" }] }] })
  wrapRuns(t, memory, 0)
  assert.equal(memory.total, 1)
  assert.equal(spans(t).length, 1)
}

console.log("stream-words: ok")
