/* A scripted ACP agent for the landing page's screenshots. It plays one of the
   scenes below for the prompt it is sent, edits the demo project's real files,
   and stops where the scene stops. No model is called.
   Spawned by the harness: node demo-agent.mjs <agent id> [clock=<folder>].
   With a folder, which is for record.mjs, every pause is measured on the clock the recorder keeps there,
   and the scenes that wait for ever end instead. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"

const agentId = process.argv[2] ?? "claude-code"
const MODELS = {
  "claude-code": [["opus", "Opus"], ["sonnet", "Sonnet"]],
  codex: [["gpt-5-codex", "GPT-5 Codex"]],
  opencode: [["deepseek-chat", "DeepSeek Chat"]],
  daedalus: [["qwen3-coder", "Qwen3 Coder"]],
}
const models = MODELS[agentId] ?? MODELS.daedalus
const sessions = new Map()
const asked = new Map()
let next = 1

const out = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
const reply = (id, result) => out({ id, result })
const CLOCK = process.argv[3] && join(process.argv[3].replace("clock=", ""), `clock-${agentId}`)
const FINISH = Boolean(CLOCK)
/** Of the recorder's clock: milliseconds, and a scene reads well with half the pauses. */
const clock = () => Number(readFileSync(CLOCK, "utf8")) || 0
const sleep = async (ms) => {
  if (!CLOCK) return void (await new Promise((done) => setTimeout(done, ms)))
  const until = clock() + ms / 2
  while (clock() < until) await new Promise((done) => setTimeout(done, 8))
}
const forever = () => new Promise(() => {})

const setup = () => ({
  modes: {
    currentModeId: "default",
    availableModes: [
      { id: "default", name: "Ask before edits" },
      { id: "acceptEdits", name: "Accept edits" },
      { id: "plan", name: "Plan" },
    ],
  },
  configOptions: [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: models[0][0], options: models.map(([value, name]) => ({ value, name })) },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "high", options: ["low", "medium", "high"].map((value) => ({ value, name: value[0].toUpperCase() + value.slice(1) })) },
  ],
})

/** What a scene is written with. */
function stage(sessionId) {
  const { cwd, mcpServers = [] } = sessions.get(sessionId)
  const update = (body) => out({ method: "session/update", params: { sessionId, update: body } })
  const callId = () => `call-${process.pid}-${next++}`

  const call = async (name, kind, title, rawInput, { path, content = [], text, ms = 350, open = false } = {}) => {
    const toolCallId = callId()
    update({ sessionUpdate: "tool_call", toolCallId, name, kind, title, rawInput, locations: path ? [{ path: join(cwd, path) }] : [], content, status: "in_progress" })
    await sleep(ms)
    update({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: open ? "in_progress" : "completed",
      content: text === undefined ? content : [{ type: "content", content: { type: "text", text } }],
      ...(text === undefined ? {} : { rawOutput: text }),
    })
  }

  return {
    mcpServers,
    call,
    say: async (text) => {
      const messageId = `message-${next++}`
      for (const piece of text.match(/(\S+\s*){1,2}/g)) {
        update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: piece } })
        await sleep(28)
      }
      await sleep(200)
    },
    context: (used) => update({ sessionUpdate: "usage_update", used, size: 200000 }),
    search: (pattern, text) => call("Grep", "search", `Grep ${pattern}`, { pattern, path: "src" }, { text }),
    read: (path) => call("Read", "read", `Read ${path}`, { file_path: join(cwd, path) }, { path, text: readFileSync(join(cwd, path), "utf8") }),
    run: (command, text, options) => call("Bash", "execute", command, { command }, { text, ms: 700, ...options }),
    edit: async (path, from, to) => {
      const file = join(cwd, path)
      const before = readFileSync(file, "utf8")
      if (!before.includes(from)) throw new Error(`${path} does not contain: ${from}`)
      writeFileSync(file, before.replace(from, () => to))
      await call("Edit", "edit", `Edit ${path}`, { file_path: file, old_string: from, new_string: to }, { path, content: [{ type: "diff", path: file, oldText: from, newText: to }] })
    },
    write: async (path, text) => {
      const file = join(cwd, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, text)
      await call("Write", "edit", `Write ${path}`, { file_path: file, content: text }, { path, content: [{ type: "diff", path: file, oldText: null, newText: text }] })
    },
    /** Blocks on a permission request; true when it was allowed. */
    ask: async (title, output, { name = "Bash", kind = "execute", rawInput = { command: title } } = {}) => {
      const toolCallId = callId()
      const toolCall = { toolCallId, name, kind, title, rawInput, status: "pending", content: [], locations: [] }
      update({ sessionUpdate: "tool_call", ...toolCall })
      const id = `ask-${next++}`
      const options = [
        { optionId: "once", name: "Allow", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "no", name: "Deny", kind: "reject_once" },
      ]
      out({ id, method: "session/request_permission", params: { sessionId, toolCall, options } })
      const answer = await new Promise((done) => asked.set(id, done))
      const allowed = ["once", "always"].includes(answer?.outcome?.optionId)
      update({ sessionUpdate: "tool_call_update", toolCallId, status: allowed ? "completed" : "failed", content: allowed ? [{ type: "content", content: { type: "text", text: output } }] : [] })
      return allowed
    },
  }
}

const CHART = `root = Stack([lead, stats, chart])
lead = Callout("Check types incrementally and cache the resized images.", "info", "Two changes would save about two minutes", true)
stats = Grid([now, after, largest], 3)
now = Stat("Build now", "3m 44s")
after = Stat("After both", "1m 46s", "estimate")
largest = Stat("Largest step", "Types", "92 seconds")
chart = Chart("bar", ["Types", "Bundle", "Images", "Tests"], [{name: "Seconds", values: [92, 58, 41, 33]}], 220, false, "Seconds by step")`

const AUDIT = `export const meta = { name: 'Audit the API', description: 'Find routes that skip the permission check', phases: [{ title: 'List' }, { title: 'Audit' }, { title: 'Judge' }] }
phase('List')
await agent('List every API route', { label: 'List the routes' })
phase('Audit')
await parallel([
  () => agent('Audit the auth routes', { label: 'Auth routes' }),
  () => agent('Audit the billing routes', { label: 'Billing routes' }),
  () => agent('Audit the upload routes', { label: 'Upload routes' }),
])
phase('Judge')
return await agent('Judge the findings', { label: 'Judge the findings' })`

const CART_TABLE = `create table cart_items (
  user_id    uuid not null references users (id) on delete cascade,
  product_id uuid not null references products (id),
  quantity   integer not null check (quantity > 0),
  added_at   timestamptz not null default now(),
  primary key (user_id, product_id)
);
`

/** The first scene whose pattern the prompt matches is played. */
const SCENES = [
  [/task-notification/, async (s) => {
    s.context(29800)
    await s.say("All 38 routes are checked. Two of them skip the permission check: `DELETE /sessions/:id` lets anyone end a session, and `POST /invites` lets anyone send an invite. Shall I add the checks?")
  }],
  [/logged out after a week/, async (s) => {
    s.context(18400)
    await s.say("I’ll look for every place that sets a session lifetime.")
    await s.search("maxAge|expiresIn", 'src/auth/session.ts:6:  maxAge: SESSION_TTL,\nsrc/auth/token.ts:7:    expiresIn: "7d",')
    await s.read("src/auth/session.ts")
    await s.read("src/auth/token.ts")
    await s.say("The cookie lives for 30 days, but the token inside it expires after 7. After a week the browser still sends the cookie and the server turns it away. Both should read the same setting.")
    await s.edit("src/auth/token.ts", 'import { KEY } from "../config"', 'import { KEY, SESSION_TTL } from "../config"')
    await s.edit("src/auth/token.ts", '    expiresIn: "7d",', "    // one lifetime for the cookie and the token\n    expiresIn: SESSION_TTL,")
    s.context(31200)
    await s.say("Now I’ll run the auth tests.")
    const allowed = await s.ask("pnpm test auth", "Test Files  3 passed (3)\n     Tests  18 passed (18)")
    await s.say(allowed ? "All 18 auth tests pass. People who tick “Keep me signed in” now stay signed in for 30 days." : "The tests were not run.")
  }],
  [/cart .*Postgres/, async (s) => {
    s.context(42800)
    await s.say("The cart is read in one place, so I can move the storage without touching the pages.")
    await s.read("src/cart/store.ts")
    await s.write("src/db/cart.sql", CART_TABLE)
    await s.edit("src/cart/store.ts", 'export const load = (): Item[] => JSON.parse(localStorage.getItem("cart") ?? "[]")', "export const load = (userId: string): Promise<Item[]> =>\n  sql`select product_id, quantity from cart_items where user_id = ${userId}`")
    await s.say("Next, the migration on the development database.")
    await s.run("pnpm db:migrate", "Applying 0007_cart_items.sql", { open: true })
    await forever()
  }],
  [/build time go/, async (s) => {
    s.context(12100)
    await s.run("pnpm build --profile", "types   92s\nbundle  58s\nimages  41s\ntests   33s")
    await s.say(`Type checking takes the largest share, and it checks files that did not change.\n\n\`\`\`openui-lang\n${CHART}\n\`\`\`\n\nShall I make both changes?`)
  }],
  [/install page/, async (s) => {
    s.context(9600)
    await s.read("content/install.md")
    await s.say("The page still asks for Node 18. I’ll check which release is current before I rewrite it.")
    const url = "https://nodejs.org/en/about/previous-releases"
    await s.ask(`Fetch ${url}`, "Node 24 is the active LTS release.", { name: "WebFetch", kind: "fetch", rawInput: { url } })
  }],
  [/Vite 8/, async (s) => {
    s.context(26700)
    await s.read("package.json")
    await s.edit("package.json", '"vite": "^7.1.0"', '"vite": "^8.0.0"')
    await s.run("pnpm install && pnpm build", "dependencies updated\nbuilt in 2.31s")
    await s.say("The storefront now builds on Vite 8. One line changed in `package.json`, and the build passes.")
  }],
  [/missing permission checks/, async (s) => {
    s.context(22300)
    await s.say("There are three groups of routes. I’ll have each one audited in its own thread, then judge the findings together.")
    const url = s.mcpServers.flatMap((server) => server.env ?? []).find((entry) => entry.name === "AGENTS_URL")?.value
    const response = await fetch(`${url}/scripts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ script: AUDIT }) })
    const run = await response.text()
    if (!response.ok) throw new Error(run)
    await s.call("mcp__agents__agent", "other", "mcp__agents__agent", { script: AUDIT }, { text: run })
    if (!FINISH) await forever()
  }],
  [/List every API route/, async (s) => {
    await s.search("router\\.(get|post|put|delete)", "38 matches in 9 files")
    await s.say("38 routes in 9 files: 11 for auth, 15 for billing and 12 for uploads.")
  }],
  [/Audit the auth routes/, async (s) => {
    await s.read("src/routes/auth.ts")
    await s.say("Two routes skip the permission check: `DELETE /sessions/:id` and `POST /invites`.")
  }],
  [/Audit the (billing|upload) routes/, async (s, text) => {
    await s.read("src/routes/billing.ts")
    await s.run("rg -L requirePermission src/routes", "", { open: !FINISH, ms: /billing/.test(text) ? 2600 : 3800 })
    if (!FINISH) await forever()
    await s.say("Every route here checks a permission.")
  }],
  [/Judge the findings/, async (s) => {
    await s.say("Two routes need a check: `DELETE /sessions/:id` and `POST /invites`. The other 36 are covered.")
  }],
]

async function prompt(id, { sessionId, prompt: blocks }) {
  const text = blocks.map((block) => block.text ?? "").join("\n")
  const s = stage(sessionId)
  const scene = SCENES.find(([when]) => when.test(text))?.[1]
  if (scene) await scene(s, text)
  else await s.say("Done.")
  reply(id, { stopReason: "end_turn" })
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line)
  if (!message.method) {
    asked.get(message.id)?.(message.result)
    asked.delete(message.id)
    return
  }
  const { id, method, params } = message
  if (id === undefined) return
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: 1,
        agentInfo: { name: agentId, version: "1.0.0" },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {} } },
      })
    case "session/new": {
      const sessionId = `demo-${process.pid}-${next++}`
      sessions.set(sessionId, params)
      return reply(id, { sessionId, ...setup() })
    }
    case "session/load":
    case "session/resume":
      sessions.set(params.sessionId, params)
      return reply(id, setup())
    case "session/set_mode":
    case "session/close":
      return reply(id, {})
    case "session/set_config_option":
      return reply(id, { configOptions: setup().configOptions })
    case "session/prompt":
      return void prompt(id, params).catch((error) => out({ id, error: { code: -32603, message: error.message } }))
    default:
      return out({ id, error: { code: -32601, message: `no ${method}` } })
  }
})
