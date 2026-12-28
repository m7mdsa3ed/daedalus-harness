// Asks a real model to click things on the screenshots of shots.mjs, through Freefall's own brain, and times the
// first click. clicks.sh sets it up. Each request is one model call, and the run stops at $CALLS calls.
import { spawn } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { existsSync, openSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { setTimeout as sleep } from "node:timers/promises"

const { WebSocket } = createRequire(process.env.MODULES_FROM)("ws")
const { WORK, MODEL, BASE_URL, KEY, BOX } = process.env
const CALLS = Number(process.env.CALLS)
const now = () => performance.now()
const { tasks, maps } = JSON.parse(readFileSync(`${WORK}/shots.json`, "utf8"))
const SIZES = { 1280: [1280, 720], 1920: [1920, 1080] }

// --- Between the brain and the model: adds the real key, counts the calls and notes the times.
const counter = `${WORK}/calls`
let spent = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0
let call = null
const proxy = createServer(async (req, res) => {
  let body = ""
  for await (const part of req) body += part
  if (spent >= CALLS) return res.writeHead(429).end('{"error":{"message":"the limit of this test is reached"}}')
  writeFileSync(counter, String(++spent))
  const mine = (call = { at: now(), text: "", over: false })
  const gone = new AbortController()
  res.on("close", () => gone.abort())
  try {
    const headers = { "content-type": "application/json", authorization: `Bearer ${KEY}` }
    const up = await fetch(`${BASE_URL}/chat/completions`, { method: "POST", headers, body, signal: gone.signal })
    res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" })
    let rest = ""
    for await (const part of up.body) {
      res.write(part)
      rest += Buffer.from(part).toString("utf8")
      const lines = rest.split("\n")
      rest = lines.pop()
      for (const line of lines) {
        if (!line.startsWith("data: {")) continue
        const event = JSON.parse(line.slice(6))
        const text = event.choices?.[0]?.delta?.content
        if (text && mine.first === undefined) mine.first = now()
        mine.text += text ?? ""
        mine.usage = event.usage ?? mine.usage
      }
    }
    if (!up.ok) mine.text = `HTTP ${up.status} ${rest.slice(0, 300)}`
  } catch (error) {
    mine.text += gone.signal.aborted ? "" : ` (${error.message})`
  }
  mine.over = true
  res.end()
})
await new Promise((ready) => proxy.listen(0, "127.0.0.1", ready))

// --- The brain, in a box: no home folder, no repo, and only a made-up key.
const token = randomBytes(32).toString("hex")
const proof = (nonce) => createHmac("sha256", token).update(`freefall owner app\n${nonce}`).digest("hex")
const port = 18_790
const brain = spawn(
  BOX,
  [`${WORK}/venv/bin/freefall`, "serve", "--host", "127.0.0.1", "--port", String(port), "--provider", `openai-compatible:${MODEL}`]
    .concat(["--decider", "local", "--stt", "off"]),
  {
    env: {
      PATH: process.env.PATH,
      WORK,
      PASS: "FREEFALL_OWNER_TOKEN FREEFALL_OPENAI_COMPATIBLE_BASE_URL OPENAI_COMPATIBLE_API_KEY FREEFALL_REASONING_EFFORT",
      FREEFALL_REASONING_EFFORT: process.env.EFFORT,
      FREEFALL_OWNER_TOKEN: token,
      FREEFALL_OPENAI_COMPATIBLE_BASE_URL: `http://127.0.0.1:${proxy.address().port}/v1`,
      OPENAI_COMPATIBLE_API_KEY: "not-the-real-key",
    },
    stdio: ["ignore", "ignore", openSync(`${WORK}/brain.log`, "a")],
  },
)
process.on("exit", () => brain.kill())
const connect = () => new WebSocket(`ws://127.0.0.1:${port}/v1/session`)
while (!(await new Promise((up) => connect().on("open", function () { this.close(), up(true) }).on("error", () => up(false))))) {
  if (brain.exitCode !== null) throw new Error("the brain did not start")
  await sleep(50)
}

// --- One request: a fresh session, one picture, the words, and then the first line that would act.
const ACTS = /^(click|double|drag|type|press|hold|scroll|open|copy)\b/
async function ask(task, size) {
  const [width, height] = SIZES[size]
  const picture = readFileSync(`${WORK}/shots/${task.page}-${size}.jpg`)
  const app = connect()
  const send = (type, data) => app.readyState === WebSocket.OPEN && app.send(JSON.stringify({ type, data }))
  const nonce = randomBytes(16).toString("hex")
  let seq = 0
  const frame = () => {
    const head = Buffer.alloc(13)
    head.writeUInt8(1, 0)
    head.writeDoubleBE(now() / 1000, 1)
    head.writeUInt32BE(++seq, 9)
    if (app.readyState === WebSocket.OPEN) app.send(Buffer.concat([head, picture]))
    send("media.frame.meta", { seq, width, height, display: 1, changed_rect: [], captured: now() / 1000 - 0.001 })
  }
  app.on("open", () =>
    send("session.create", {
      client: "probe",
      platform: "windows",
      modes: ["dry-run", "drive"],
      mode: "drive",
      drive_consent: true,
      capture: "screen",
      capabilities: [],
      displays: [{ id: 1, width_pt: width, height_pt: height, scale: 1, origin: [0, 0] }],
      owner_nonce: nonce,
      owner_proof: proof(nonce),
    }),
  )
  const said = []
  let asked = null
  let ready
  const created = new Promise((ok) => (ready = ok))
  const first = new Promise((found) => {
    app.on("close", () => found({ line: "(closed)", at: now() }))
    app.on("message", (data, binary) => {
      if (binary) return
      const { type, data: event } = JSON.parse(data)
      if (type === "session.created") ready()
      if (type === "error") found({ line: `(${event.code}: ${event.message})`, at: now() })
      if (type === "task.updated" && ["done", "stopped"].includes(event.state)) found({ line: "(ended without acting)", at: now() })
      if (type === "confirm.request") {
        asked = event.summary
        send("confirm.reply", { confirm_id: event.confirm_id, approved: true })
      }
      if (type !== "computer.commands") return
      for (const cmd of event.cmds) {
        if (ACTS.test(cmd.line)) return found({ line: cmd.line, at: now(), target: cmd.target })
        said.push(cmd.line)
      }
      const results = event.cmds.map((c) => ({ cmd_id: c.cmd_id, ok: true, at: now() / 1000, observed: { via: "noop" } }))
      send("computer.command.results", { results })
    })
  })
  await created
  send("client.state", { held: [], pointer: { x: 0, y: 0 }, frontmost_app: "Google Chrome" })
  frame()
  await sleep(300)
  call = null
  const at = now()
  send("input.text.append", { text: task.ask })
  const act = await Promise.race([first, sleep(40_000).then(() => ({ line: "(nothing in 40 s)", at: now() }))])
  // The click is never answered, so the brain asks nothing more. Let the model finish, for its token count.
  for (const from = now(); call && !call.over && now() - from < 5000; ) await sleep(20)
  app.close()

  const scale = 1920 / width
  const [x, y] = act.target ? [act.target.x * scale, act.target.y * scale] : []
  const inside = (box) => x >= box[0] && x < box[0] + box[2] && y >= box[1] && y < box[1] + box[3]
  const off = (b) => Math.round(Math.hypot(Math.max(b[0] - x, 0, x - b[0] - b[2]), Math.max(b[1] - y, 0, y - b[1] - b[3])))
  const under = maps[task.page].filter(([, ...box]) => inside(box)).sort((a, b) => a[3] * a[4] - b[3] * b[4])[0]
  return {
    page: task.page,
    ask: task.ask,
    size,
    ms: Math.round(act.at - at),
    firstWord: call?.first && Math.round(call.first - at),
    line: act.line,
    right: x !== undefined && task.right.some(inside),
    away: x === undefined ? null : Math.min(...task.right.map(off)),
    under: under?.[0] ?? null,
    said,
    asked,
    answer: call?.text,
    tokens: [call?.usage?.prompt_tokens, call?.usage?.completion_tokens],
  }
}

// Half of the requests see the small picture first and half the large one, so that neither size gets a warm start.
const only = process.argv.slice(2)
const trial = only[0] === "trial"
const wanted = tasks.filter((t) => t.trial === trial && (trial || !only.length || only.includes(t.page)))
const order = trial
  ? wanted.map((t, i) => [t, i % 2 ? 1920 : 1280])
  : [0, 1].flatMap((pass) => wanted.map((t, i) => [t, (i + pass) % 2 ? 1920 : 1280]))
const results = []
for (const [task, size] of order) {
  const r = await ask(task, size)
  if (r.answer?.startsWith("HTTP")) throw new Error(r.answer)
  results.push(r)
  const verdict = r.right ? "RIGHT" : r.away === null ? "NO CLICK" : `WRONG by ${r.away} px, on "${r.under ?? "nothing"}"`
  console.log(`${size} ${r.page}: "${r.ask}" -> ${r.line} in ${r.ms} ms (first word ${r.firstWord}, tokens ${r.tokens.join("+")}) ${verdict}${r.asked ? ` | asked: ${r.asked}` : ""}`)
  await sleep(500)
}
writeFileSync(`${WORK}/${only.join("-") || "results"}.json`, JSON.stringify(results, null, 1))
const skipped = results.filter((r) => !r.tokens[0])
if (skipped.length) console.log(`${skipped.length} never reached the model: Freefall answered them by itself`)
for (const size of [1280, 1920]) {
  const mine = results.filter((r) => r.size === size && r.tokens[0])
  const times = mine.map((r) => r.ms).sort((a, b) => a - b)
  const at = (share) => times[Math.min(times.length - 1, Math.floor(times.length * share))]
  console.log(`${size}: right ${mine.filter((r) => r.right).length} of ${mine.length}, first click median ${at(0.5)} ms, fastest ${times[0]}, slowest ${times.at(-1)}, 8 of 10 within ${at(0.8)}`)
}
console.log(`model calls so far: ${spent} of ${CALLS}`)
process.exit(0)
