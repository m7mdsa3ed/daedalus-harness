// Runs Freefall's brain (MIT) behind a relay like the one our server would have, for
// docs/plans/live-desktop.md. Nothing real is touched: the model is a script, the app is a script and the
// screen is three pictures. brain.sh sets it up and runs it with no network.
import { spawn } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { openSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { setTimeout as sleep } from "node:timers/promises"

const { WebSocket, WebSocketServer } = createRequire(process.env.WS_FROM)("ws")
const { WORK } = process.env
const now = () => performance.now()
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const ms = (x) => (x === undefined ? "never" : `${x.toFixed(1)} ms`)
const [page, scrolled, opened] = ["page", "scrolled", "opened"].map((name) => readFileSync(`${WORK}/${name}.jpg`))

// --- The model: whatever the running test wants it to write, as an OpenAI-compatible stream.
let planner = async () => {}
let checker = async () => {}
// Runs `write` for a task's first model call, and says "done" to any later one.
function script(write) {
  let turn = 0
  planner = (call) => (turn++ ? call.write('done "ok"\n') : write(call))
}
const model = createServer(async (req, res) => {
  let body = ""
  for await (const part of req) body += part
  const at = now()
  const ask = JSON.parse(body)
  res.writeHead(200, { "content-type": "text/event-stream" })
  const write = (text) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
  const call = { at, ask, write, bytes: body.length, auth: req.headers.authorization, closed: undefined }
  res.on("close", () => (call.closed = now()))
  await (ask.model === "checker" ? checker(call) : planner(call))
  res.end("data: [DONE]\n\n")
})
await new Promise((ready) => model.listen(0, "127.0.0.1", ready))

// --- The brain, started the way our server would start it: a clean environment and one loopback key.
const token = randomBytes(32).toString("hex")
const loopbackKey = "loopback-key-for-the-test"
async function startBrain(port, decider) {
  const child = spawn(
    `${WORK}/venv/bin/freefall`,
    ["serve", "--host", "127.0.0.1", "--port", String(port), "--provider", "openai-compatible:planner"]
      .concat(["--decider", decider, "--stt", "off"]),
    {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: `${WORK}/home`,
        PYTHONDONTWRITEBYTECODE: "1",
        FREEFALL_OWNER_TOKEN: token,
        FREEFALL_OPENAI_COMPATIBLE_BASE_URL: `http://127.0.0.1:${model.address().port}/gw/key/profile/id/agent`,
        OPENAI_COMPATIBLE_API_KEY: loopbackKey,
      },
      stdio: ["ignore", "ignore", openSync(`${WORK}/brain.log`, "a")],
    },
  )
  const from = now()
  while (child.exitCode === null) {
    const up = await new Promise((done) => {
      const probe = new WebSocket(`ws://127.0.0.1:${port}/v1/session`)
      probe.on("open", () => (probe.close(), done(true)))
      probe.on("error", () => done(false))
    })
    if (up) return { child, port, bootMs: now() - from }
    await sleep(20)
  }
  throw new Error("the brain did not start")
}

const proof = (role, nonce) => createHmac("sha256", token).update(`freefall owner ${role}\n${nonce}`).digest("hex")

// --- The relay: it alone knows the owner token. Everything after the first message passes untouched.
const relay = new WebSocketServer({ port: 0, host: "127.0.0.1" })
let brainPort = 0
relay.on("connection", (app) => {
  const nonce = randomBytes(16).toString("hex")
  const brain = new WebSocket(`ws://127.0.0.1:${brainPort}/v1/session`)
  const opened = new Promise((ready) => brain.on("open", ready))
  let first = true
  app.on("message", async (data, binary) => {
    await opened
    if (!first) return brain.send(data, { binary })
    first = false
    const hello = JSON.parse(data)
    Object.assign(hello.data, { owner_nonce: nonce, owner_proof: proof("app", nonce) })
    brain.send(JSON.stringify(hello))
  })
  let greeted = false
  brain.on("message", (data, binary) => {
    if (greeted) return app.send(data, { binary })
    greeted = true
    const hello = JSON.parse(data)
    if (hello.data.owner_proof !== proof("brain", nonce)) return app.close(4401, "not our brain")
    delete hello.data.owner_proof
    app.send(JSON.stringify(hello))
  })
  app.on("close", () => brain.close())
  brain.on("close", () => app.close())
})
await new Promise((ready) => relay.on("listening", ready))

// --- The app: sends the picture four times a second, and answers every command as done. It has no programs to open.
class App {
  constructor(url, prove, mode = "drive") {
    Object.assign(this, { seq: 0, picture: page, commands: [], confirms: [], waiting: [] })
    this.shown = new Map()
    // The check we would add: refuse a click when the screen no longer looks like the frame it came from.
    this.compares = false
    this.socket = new WebSocket(url)
    this.ready = new Promise((ready, failed) => {
      this.socket.on("open", () => {
        const nonce = randomBytes(16).toString("hex")
        this.send("session.create", {
          client: "probe",
          platform: "windows",
          modes: ["dry-run", "background", "drive", "guide"],
          mode,
          drive_consent: true,
          ...(mode === "drive" ? { capture: "screen" } : { capture: "app", target_app: "Shop" }),
          displays: [{ id: 1, width_pt: 1280, height_pt: 800, scale: 1, origin: [0, 0] }],
          capabilities: [],
          ...(prove ? { owner_nonce: nonce, owner_proof: proof("app", nonce) } : {}),
        })
      })
      this.socket.on("close", (code, why) => failed(new Error(`${code} ${why}`)))
      this.socket.on("message", (data, binary) => {
        if (binary) return
        const event = JSON.parse(data)
        if (event.type === "session.created") ready(event.data)
        if (event.type === "computer.commands") this.run(event.data.cmds)
        if (event.type === "confirm.request") {
          this.confirms.push(event.data.summary)
          this.send("confirm.reply", { confirm_id: event.data.confirm_id, approved: false })
        }
        for (const check of this.waiting) check(event)
      })
    })
    this.ready.catch(() => {})
  }
  clock() {
    return now() / 1000
  }
  send(type, data) {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type, data }))
  }
  frame() {
    if (this.socket.readyState !== WebSocket.OPEN) return
    const head = Buffer.alloc(13)
    const at = this.clock()
    const moved = this.picture !== this.sent
    this.sent = this.picture
    this.shown.set(this.seq + 1, this.picture)
    head.writeUInt8(1, 0)
    head.writeDoubleBE(at, 1)
    head.writeUInt32BE(++this.seq, 9)
    this.socket.send(Buffer.concat([head, this.picture]))
    const changed_rect = moved ? [0, 0, 1280, 800] : []
    this.send("media.frame.meta", { seq: this.seq, width: 1280, height: 800, display: 1, changed_rect, captured: at })
  }
  async run(cmds) {
    const at = this.clock()
    const old = cmds.find((c) => this.compares && c.target && this.shown.get(c.frame_seq) !== this.picture)
    if (old) {
      const results = [{ cmd_id: old.cmd_id, ok: false, at, error: "stale_target" }]
      return this.send("computer.command.results", { results })
    }
    for (const cmd of cmds) this.commands.push({ at: now(), line: cmd.line })
    const results = cmds.map((c) =>
      c.line.startsWith("open ")
        ? { cmd_id: c.cmd_id, ok: false, at, error: "open_not_found" }
        : { cmd_id: c.cmd_id, ok: true, at, observed: { via: "hid-events" } },
    )
    this.send("computer.command.results", { results })
    if (cmds.some((c) => c.line.startsWith("click"))) {
      this.picture = opened
      this.frame()
    }
  }
  async open() {
    const hello = await this.ready
    this.send("client.state", { held: [], pointer: { x: 0, y: 0 }, frontmost_app: "Shop" })
    this.frame()
    this.beat = setInterval(() => this.frame(), 250)
    return hello
  }
  when(test, timeout = 30_000) {
    return new Promise((found, lost) => {
      const timer = setTimeout(() => lost(new Error("timed out")), timeout)
      this.waiting.push((event) => test(event) && (clearTimeout(timer), found(event)))
    })
  }
  finished() {
    return this.when((e) => e.type === "task.updated" && ["done", "stopped"].includes(e.data.state))
  }
  async ask(text) {
    this.commands = []
    this.confirms = []
    this.picture = page
    this.frame()
    await sleep(60)
    const over = this.finished()
    const at = now()
    this.send("input.text.append", { text })
    return { at, over }
  }
  close() {
    clearInterval(this.beat)
    this.socket.close()
  }
}

const refused = async (promise) => promise.then(() => "ACCEPTED", (error) => `refused: ${error.message}`)

// --- 1. Who may talk to the brain, what it can see, and what the relay costs.
let brain = await startBrain(18_765, "local")
brainPort = brain.port
console.log(`brain ready after ${ms(brain.bootMs)}`)
console.log(`app without the owner proof, straight to the brain: ${await refused(new App(`ws://127.0.0.1:${brain.port}/v1/session`).ready)}`)
const fromBrowser = new WebSocket(`ws://127.0.0.1:${brain.port}/v1/session`, { origin: "https://example.com" })
console.log(`a web page (it sends an Origin): ${await refused(new Promise((ok, no) => (fromBrowser.on("open", ok), fromBrowser.on("error", no))))}`)
const names = readFileSync(`/proc/${brain.child.pid}/environ`, "utf8").split("\0").filter(Boolean).map((v) => v.split("=")[0])
console.log(`names in its environment: ${names.sort().join(", ")}`)
const rss = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${brain.child.pid}/status`, "utf8"))[1]
console.log(`memory when idle: ${Math.round(rss / 1024)} MB`)

const urls = { straight: `ws://127.0.0.1:${brain.port}/v1/session`, relayed: `ws://127.0.0.1:${relay.address().port}/` }
for (const [how, url] of Object.entries(urls)) {
  const app = new App(url, how === "straight")
  const hello = await app.open()
  if (how === "relayed") console.log(`through the relay, with no token in the app: ${hello.brain}, ${hello.provider}`)
  const think = []
  const act = []
  let size = 0
  for (let round = 0; round < 15; round++) {
    let wrote
    let call
    script(async (c) => {
      call = c
      c.write("click 412 ")
      await sleep(30)
      wrote = now()
      c.write("88\n")
      await sleep(30)
      c.write('done "ok"\n')
    })
    const { at, over } = await app.ask(`press the save button, round ${round}`)
    await over
    if (call.auth !== `Bearer ${loopbackKey}`) throw new Error("the wrong key reached the model")
    think.push(call.at - at)
    act.push(app.commands[0].at - wrote)
    size = call.bytes
  }
  console.log(`${how}: request to model call ${ms(median(think))}, finished line to the app ${ms(median(act))} (medians of 15), ${Math.round(size / 1024)} KB per call`)
  app.close()
}

// --- 2. The page scrolls 200 ms after the picture was sent. Does the click still come?
async function scrollTest(app, firstLine) {
  script(async (call) => {
    await sleep(200)
    app.picture = scrolled
    app.frame()
    await sleep(firstLine - 200)
    call.write("click 412 88\n")
    await sleep(20)
    call.write('done "ok"\n')
  })
  const { over } = await app.ask("open the first item in the list")
  await over
  return app.commands.some((c) => c.line.startsWith("click"))
}
async function scrollTests(app, name, rounds = 5) {
  const results = []
  for (const firstLine of [400, 700, 1000, 1300, 1800, 2500]) {
    let wrong = 0
    for (let round = 0; round < rounds; round++) wrong += await scrollTest(app, firstLine)
    results.push(`${firstLine} ms: ${wrong}`)
  }
  console.log(`page moved, ${name}: clicks on the old place out of ${rounds}, by when the first line came: ${results.join(", ")}`)
}
let app = new App(urls.relayed)
await app.open()
await scrollTests(app, "offline checker")
app.compares = true
await scrollTests(app, "offline checker, and the app compares the picture first")
app.compares = false

// --- 3. Which steps ask first, with the offline checker and the whole screen shared.
async function asks(task, ...lines) {
  script((call) => lines.forEach((line) => call.write(`${line}\n`)))
  const { over } = await app.ask(task)
  await over
  const ran = app.commands.map((c) => c.line)
  return `${app.confirms.length ? `asked (${app.confirms.join("; ")})` : "did not ask"}, ran: ${ran.join(" | ") || "nothing"}`
}
console.log(`"delete the report", then a click: ${await asks("delete the report", "click 412 88")}`)
console.log(`"tidy up this folder", then a click on a Delete button: ${await asks("tidy up this folder", "click 412 88")}`)
console.log(`type a message, then Enter: ${await asks("tell Sam I am late", 'type "I am late"', "press enter")}`)
console.log(`close the window: ${await asks("make some room", "press alt+f4")}`)

// --- 4. Esc twice while the model is still writing.
const late = []
const cut = []
for (let round = 0; round < 10; round++) {
  let call
  script(async (c) => {
    call = c
    for (let i = 0; i < 200 && c.closed === undefined; i++) {
      c.write(`move ${100 + i} 200\n`)
      await sleep(15)
    }
  })
  await app.ask(`draw a line, round ${round}`)
  await sleep(500)
  const paused = app.when((e) => e.type === "computer.label.updated" && e.data.label === "Paused")
  const at = now()
  app.send("computer.input.nack", { scope: "escape", cmd_ids: [], released: [] })
  await paused
  await sleep(300)
  late.push(app.commands.filter((c) => c.at > at).length)
  cut.push(call.closed - at)
}
console.log(`stop: commands that still arrived ${late.join(" ")}, model call closed after ${ms(median(cut))} (median of 10)`)
app.close()

// --- 5. "Open X" when no program is called X. Does the request still reach the model, and what is the model told?
for (const mode of ["drive", "background"]) {
  app = new App(urls.relayed, false, mode)
  await app.open()
  for (const text of ["open the second item", "On this screen, open the second item"]) {
    let prompt
    script((call) => {
      prompt = JSON.stringify(call.ask.messages)
      call.write("click 412 178\n")
    })
    const { over } = await app.ask(text)
    await over
    const told = prompt?.includes("found no app") ? ", which is told that an app is missing" : ""
    console.log(`"${text}", ${mode}: ${prompt ? `reached the model${told}` : "ended without the model"}`)
  }
  app.close()
}
brain.child.kill()

// --- 6. The same as 2 with a model as the checker, which sees the new picture and says "plan again".
brain = await startBrain(18_766, "structured:openai-compatible:checker")
brainPort = brain.port
app = new App(urls.relayed)
await app.open()
const asked = new Set()
let checkerMs = 0
checker = async (call) => {
  const { questions } = JSON.parse(call.ask.messages.at(-1).content.at?.(-1).text ?? call.ask.messages.at(-1).content)
  await sleep(checkerMs)
  const answers = questions.map((q) => {
    asked.add(q.name)
    if (q.type === "predicate") return { name: q.name, type: q.type, probability: 1 }
    if (q.type === "score") return { name: q.name, type: q.type, score: 0 }
    return { name: q.name, type: q.type, choice: q.options[0], probabilities: Object.fromEntries(q.options.map((o, i) => [o, i ? 0 : 1])) }
  })
  call.write(JSON.stringify({ answers }))
}
for (checkerMs of [300, 800]) await scrollTests(app, `a model as the checker, ${checkerMs} ms per answer`)
console.log(`questions the checker was asked: ${[...asked].join(", ")}`)
app.close()
brain.child.kill()
process.exit(0)
