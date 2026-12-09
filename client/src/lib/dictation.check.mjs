/* The voice note's pure half (`lib/dictation.ts`): which recogniser a note
   runs on, what the recorder is asked for, and what a kept recording is called.

     pnpm exec tsx --tsconfig tsconfig.app.json src/lib/dictation.check.mjs
*/
import assert from "node:assert"

import { DICTATION_BYTE_BUDGET, dictationEngine, recordingMime, voiceNoteName } from "./dictation.ts"

let passed = 0
const test = (name, fn) => {
  fn()
  passed++
  console.log(`ok  ${name}`)
}

const all = { serverFeature: true, laneDefault: true, canRecord: true, webSpeech: true }

test("a chosen transcription model wins over Web Speech", () => {
  assert.equal(dictationEngine(all), "server")
})

test("the lane counts only with the feature, a default and a recorder", () => {
  assert.equal(dictationEngine({ ...all, serverFeature: false }), "browser")
  assert.equal(dictationEngine({ ...all, laneDefault: false }), "browser")
  assert.equal(dictationEngine({ ...all, canRecord: false }), "browser")
})

test("Firefox with a model: the server, though it has no Web Speech", () => {
  assert.equal(dictationEngine({ ...all, webSpeech: false }), "server")
})

test("neither is none, so the key says why instead of doing nothing", () => {
  assert.equal(dictationEngine({ ...all, laneDefault: false, webSpeech: false }), "none")
})

test("the device pick keeps Web Speech even with a model chosen", () => {
  assert.equal(dictationEngine({ ...all, browserOnly: true }), "browser")
})

test("a browser pick with no Web Speech still uses the model, never nothing", () => {
  assert.equal(dictationEngine({ ...all, webSpeech: false, browserOnly: true }), "server")
  assert.equal(dictationEngine({ ...all, webSpeech: false, laneDefault: false, browserOnly: true }), "none")
})

test("the recorder asks for opus in webm first, then ogg, then mp4", () => {
  assert.equal(recordingMime(() => true), "audio/webm;codecs=opus")
  assert.equal(recordingMime((t) => t.startsWith("audio/ogg")), "audio/ogg;codecs=opus")
  assert.equal(recordingMime((t) => t === "audio/mp4"), "audio/mp4")
  assert.equal(recordingMime(() => false), undefined)
})

test("a probe that throws is a no, not a crash", () => {
  assert.equal(
    recordingMime((t) => {
      if (t.includes("webm")) throw new Error("unsupported")
      return true
    }),
    "audio/ogg;codecs=opus"
  )
})

test("a kept recording is dated and named for its container", () => {
  const at = new Date("2026-12-08T14:03:09Z")
  assert.equal(voiceNoteName("audio/webm;codecs=opus", at), "voice-note-2026-12-08-14-03-09.webm")
  assert.equal(voiceNoteName("audio/ogg", at), "voice-note-2026-12-08-14-03-09.ogg")
  assert.equal(voiceNoteName("audio/mp4", at), "voice-note-2026-12-08-14-03-09.m4a")
  assert.equal(voiceNoteName("", at), "voice-note-2026-12-08-14-03-09.webm")
})

test("the byte budget stays under the server's 25MB cap", () => {
  assert.ok(DICTATION_BYTE_BUDGET < 25 * 1024 * 1024)
})

console.log(`\n${passed} passed`)
