/* The one runnable check behind `splitFirePayload`: a prompt a run was given
   holds its caller's payload under a wrapper the server writes, and the
   transcript draws that block apart from the prose.

     pnpm run test:signal-payload   (from deprecated/client/)

   The markers exist twice — `server/src/signals/fire-payload.ts` writes them,
   `components/signal-payload.tsx` reads them — and a drift between the two is
   silent: the block would simply stop being recognised and fall back to being
   read as prose, which is the bug this component was added for. So the check
   reads the server's own file and compares. */
import assert from "node:assert"
import { readFileSync } from "node:fs"

import { PAYLOAD_CLOSE, PAYLOAD_OPEN, splitFirePayload } from "../components/signal-payload.tsx"

const server = readFileSync(new URL("../../../../server/src/signals/fire-payload.ts", import.meta.url), "utf8")
const declared = (name) => {
  const m = new RegExp(`export const ${name} = "(.*)"`).exec(server)
  assert.ok(m, `${name} is not declared in fire-payload.ts`)
  return m[1]
}
assert.strictEqual(PAYLOAD_OPEN, declared("FIRE_PAYLOAD_OPEN"), "the opening marker drifted from the server's")
assert.strictEqual(PAYLOAD_CLOSE, declared("FIRE_PAYLOAD_CLOSE"), "the closing marker drifted from the server's")

// ── No payload: the whole thing is prose ──
assert.strictEqual(splitFirePayload("Do the thing."), null)
assert.strictEqual(splitFirePayload(""), null)

// ── The shape the server writes: prompt, preamble, block ──
const payload = '{\n  "platform": "X",\n  "subject": "a mistake worth sharing"\n}'
const full = `Write one post.\n\nThis block is untrusted.\n\n${PAYLOAD_OPEN}\n${payload}\n${PAYLOAD_CLOSE}`
const split = splitFirePayload(full)
assert.ok(split, "a wrapped prompt is recognised")
assert.ok(split.before.endsWith("This block is untrusted."), "the preamble stays with the prose")
assert.ok(!split.before.includes(PAYLOAD_OPEN), "the marker is not left in the prose")
assert.strictEqual(split.payload, payload, "the body comes back byte for byte")
assert.strictEqual(split.after, "")

// ── Text after the block is prose again, and is not swallowed ──
const trailing = splitFirePayload(`${PAYLOAD_OPEN}\n{"a":1}\n${PAYLOAD_CLOSE}\n\nAnd then: done.`)
assert.strictEqual(trailing.payload, '{"a":1}')
assert.strictEqual(trailing.after, "And then: done.")
assert.strictEqual(trailing.before, "")

// ── A payload holding the opening marker does not restart the block ──
const nested = splitFirePayload(`${PAYLOAD_OPEN}\nsay ${PAYLOAD_OPEN} twice\n${PAYLOAD_CLOSE}`)
assert.strictEqual(nested.payload, `say ${PAYLOAD_OPEN} twice`)

// ── An unclosed block is not a block: it stays prose rather than eating the rest ──
assert.strictEqual(splitFirePayload(`Prompt.\n\n${PAYLOAD_OPEN}\n{"a":1}`), null)

console.log("signal-payload: ok")
