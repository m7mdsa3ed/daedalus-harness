/* A thread held in part is the thread. Whatever is opened, let go and fetched
   again, in any order, what is on screen once it is all there has to be what one
   fold of the whole log makes - the only differences allowed are the ids this
   client mints and the marks that say where a row stands.

   The logs are random but seeded: turns, prose in chunks, calls whose results
   come late or never, children that work side by side and finish out of order.

     pnpm exec tsx --tsconfig tsconfig.app.json src/lib/store/part.check.mjs
*/
import assert from "node:assert"
import { registerHooks } from "node:module"

/* The fold's callbacks reach the notifications, and those the service worker,
   which only the bundler can name. */
registerHooks({
  resolve: (name, context, next) =>
    name.startsWith("virtual:") ? { url: "data:text/javascript,export const registerSW = () => {}", shortCircuit: true } : next(name, context),
})
const { foldBracket } = await import("../thread/earlier.ts")
const { reducer } = await import("./reducer.ts")
const { requestCount, trimThread, TRIM_AT } = await import("./part.ts")

let passed = 0
const test = (name, fn) => {
  fn()
  passed++
  console.log(`ok  ${name}`)
}

const id = "t"
const random = (seed) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)

function log(seed, steps) {
  const next = random(seed)
  const pick = (n) => Math.floor(next() * n)
  const events = []
  let clock = 1_000
  const say = (event) => events.push({ ...event, seq: events.length, at: (clock += 1 + pick(40)) })
  const update = (update, sessionId) => say({ ev: "update", update, ...(sessionId && { sessionId }) })
  let turn = 0
  let late = []
  let kids = []
  const chunk = (owner, kind = "agent_message_chunk") => {
    for (let n = 1 + pick(4); n > 0; n--) update({ sessionUpdate: kind, content: { type: "text", text: `w${events.length} ` } }, owner)
  }
  const call = (owner) => {
    const toolCallId = `c${events.length}`
    update({ sessionUpdate: "tool_call", toolCallId, title: "Run", kind: "other", status: "pending" }, owner)
    update({ sessionUpdate: "tool_call_update", toolCallId, title: `Run ${toolCallId}`, rawInput: { a: toolCallId }, status: "in_progress" }, owner)
    const finish = () => update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "content", content: { type: "text", text: toolCallId } }] }, owner)
    if (pick(4) === 0) late.push(finish)
    else finish()
  }
  const end = () => {
    for (const finish of late) if (pick(5)) finish()
    late = []
    for (const kid of kids) update({ sessionUpdate: "subagent_update", sessionId: kid, state: { state: "idle", stopReason: "end_turn" } })
    kids = []
    say({ ev: "turn_ended", turnId: `turn${turn}`, stopReason: "end_turn", durationMs: 1000 + turn, toolDurationMs: 10, usage: { totalTokens: 7, inputTokens: 5, outputTokens: 2 } })
  }
  for (let i = 0; i < steps; i++) {
    if (i === 0 || pick(60) === 0) {
      if (i) end()
      say({ ev: "turn_started", turnId: `turn${++turn}`, text: `ask ${turn}` })
    }
    const kid = kids.length && pick(3) ? kids[pick(kids.length)] : undefined
    const what = pick(12)
    if (what < 4) chunk(kid)
    else if (what < 6) chunk(kid, "agent_thought_chunk")
    else if (what < 10) call(kid)
    else if (what === 10 && kids.length < 3) {
      const name = `kid${events.length}`
      kids.push(name)
      update({ sessionUpdate: "subagent_update", sessionId: name, title: name, description: "work", state: { state: "running" } })
    } else if (late.length) late.splice(pick(late.length), 1)[0]()
    else if (kids.length) update({ sessionUpdate: "subagent_update", sessionId: kids.splice(pick(kids.length), 1)[0], state: { state: "idle", stopReason: "end_turn" } })
  }
  return { events, open: turn, finish: end }
}

/** A thread opened on `events` whole, by a client the server knows can page. */
const whole = (events, from = 0) =>
  foldBracket({}, id, {
    attached: { ev: "attached", from, to: events.length, resumed: false, archived: false, acpSessionId: null, window: { head: [], usage: null, durationMs: 0, toolDurationMs: 0 } },
    frames: [{ ev: "replay", events }],
    caughtUp: { ev: "caught_up", cursor: events.length, promptActive: true, queue: [] },
  })

const plain = (thread) =>
  JSON.parse(JSON.stringify(thread.items, (key, value) =>
    key === "seq" || key === "open" || key === "borrowed" ? undefined
      : key === "id" && /^(user|agent|thought)-\d+$/.test(value) ? "minted" : value))

/** Everything after `thread` was cut, folded onto it as it would have been live. */
function carryOn(thread, events) {
  const more = foldBracket({}, id, {
    attached: { ev: "attached", from: events[0]?.seq ?? 0, to: 0, resumed: true, archived: false, acpSessionId: null },
    frames: [{ ev: "replay", events }],
    caughtUp: { ev: "caught_up", cursor: 0, promptActive: true, queue: [] },
  }, thread)
  return more
}

function join(thread, events) {
  const before = thread.part.from
  const older = whole(events.slice(0, before))
  const state = { sessions: [], threads: { [id]: thread } }
  return reducer(state, { type: "thread-earlier", id, before, from: 0, older }).threads[id]
}

test("letting old rows go and fetching them again is the whole thread", () => {
  let cuts = 0
  for (let seed = 1; seed <= 60; seed++) {
    const { events } = log(seed, 2600)
    const all = whole(events)
    const half = Math.floor(events.length * 0.75)
    const first = whole(events.slice(0, half))
    const trimmed = trimThread(first)
    if (trimmed === first) continue
    cuts++
    assert.ok(trimmed.items.length < first.items.length - 200, `seed ${seed}: something went`)
    const later = carryOn(trimmed, events.slice(half))
    assert.ok(later.part.from > 0)
    assert.equal(requestCount(later), requestCount(all), `seed ${seed}: the messages are counted whether they are here or not`)
    assert.equal(later.usage?.totalTokens, all.usage?.totalTokens)
    const back = join(later, events)
    assert.equal(back.part.from, 0)
    assert.deepEqual(plain(back), plain(all), `seed ${seed}`)
    assert.deepEqual(back.turnDuration, all.turnDuration)
    assert.equal(back.part.durationMs, 0, "what those turns took is counted once")
  }
  assert.ok(cuts > 40, `${cuts} threads were long enough`)
})

test("a page for a part that has moved since is nobody's", () => {
  const { events } = log(3, 2600)
  const thread = trimThread(whole(events))
  assert.ok(thread.part.from > 0)
  const state = { sessions: [], threads: { [id]: thread } }
  const action = { type: "thread-earlier", id, before: thread.part.from - 1, from: 0, older: whole(events.slice(0, 5)) }
  assert.equal(reducer(state, action), state)
})

test("a short thread, and one on a server without pages, keep everything", () => {
  const { events } = log(5, 200)
  const short = whole(events)
  assert.ok(short.items.length <= TRIM_AT)
  assert.equal(trimThread(short), short)
  const long = { ...whole(log(3, 2600).events), part: null }
  assert.equal(trimThread(long), long)
})

console.log(`\n${passed} passed`)
