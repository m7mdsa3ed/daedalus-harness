// Self-check for lib/autocorrect.ts: which words a space corrects, and which it
// must leave alone. The speller is a stand-in table; the real one is the OS's
// (the desktop shell's webFrame). Run: pnpm test:autocorrect
import assert from "node:assert/strict"
import { autocorrection, correctWord, slipDistance } from "./autocorrect.ts"

const FIXES = {
  teh: ["the", "eh"],
  Teh: ["The"],
  recieve: ["receive"],
  becuase: ["because"],
  alot: ["a lot", "allot"],
  dont: ["don't"],
  tsx: ["tax", "tux"],
  pnpm: ["pump"],
  json: ["jason"],
  wrod: ["word"],
  Vite: ["Vine"],
  speling: ["spelling"],
  zzxq: ["quiz"],
}
const speller = {
  misspelled: (word) => word in FIXES,
  suggestions: (word) => FIXES[word] ?? [],
}
const fix = (before) => autocorrection(before, speller)?.text ?? null

assert.equal(slipDistance("teh", "the"), 1, "a swapped pair is one slip")
assert.equal(slipDistance("recieve", "receive"), 1)
assert.equal(slipDistance("alot", "a lot"), 1)
assert.ok(slipDistance("zzxq", "quiz") > 1)

// The plain slips.
assert.equal(fix("fix teh"), "the")
assert.equal(fix("I will recieve"), "receive")
assert.equal(fix("it is becuase"), "because")
assert.equal(fix("thanks alot"), "a lot")
assert.equal(fix("I dont"), "don't")
assert.equal(fix("one wrod,"), "word", "sentence punctuation after the word is fine")
assert.equal(fix('he said "wrod'), "word", "and opening punctuation before it")

// The span it reports is the word's own characters, nothing around them.
const c = autocorrection('see (wrod).', speller)
assert.deepEqual(c && { start: c.start, end: c.end, word: c.word }, { start: 5, end: 9, word: "wrod" })

// A capital is corrected only where a sentence starts.
assert.equal(fix("Teh"), "The")
assert.equal(fix("done. Teh"), "The")
assert.equal(fix("we use Vite"), null, "a capital mid-sentence is a name")
assert.equal(correctWord("Teh", speller, true), "The")

// Three letters: only a swapped pair, because that is where acronyms live.
assert.equal(fix("run tsx"), null)
assert.equal(fix("so teh"), "the")

// Only one slip, never a guess further off.
assert.equal(fix("run zzxq"), null)
assert.equal(fix("use json"), "jason", "a one-slip suggestion is taken (Backspace is the undo)")

// Anything that reads as code is left alone.
assert.equal(fix("open config.wrod"), null, "a dotted name")
assert.equal(fix("see src/wrod"), null, "a path")
assert.equal(fix("call `wrod"), null, "an open inline code span")
assert.equal(fix("call `x` and wrod"), "word", "a closed one is prose again")
assert.equal(fix("```\nwrod"), null, "inside a fence")
assert.equal(fix("```\ncode\n```\nwrod"), "word", "after a closed fence")
assert.equal(fix("@wrod"), null, "a mention being typed")
assert.equal(fix("wrod2"), null, "digits")
assert.equal(fix("useWrod"), null, "camelCase")
assert.equal(fix("WROD"), null, "ALLCAPS")

// Typed twice is meant — including the first one put back by Backspace.
assert.equal(fix("pnpm is wrod and wrod"), null)
assert.equal(fix("wrod\nagain wrod"), null, "across lines too")

// Nothing misspelled, nothing to do; and a speller with no suggestion is no fix.
assert.equal(fix("all good here"), null)
assert.equal(correctWord("speling", { misspelled: () => true, suggestions: () => [] }, false), null)
assert.equal(correctWord("speling", { misspelled: () => true, suggestions: () => ["spel-ling2"] }, false), null)

console.log("autocorrect: ok")
