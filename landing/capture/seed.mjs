/* Fills an EMPTY demo server with the projects, threads, board and signal the
   screenshots show. It points every agent row at demo-agent.mjs, so never run it
   against a server somebody uses; one that already has projects is refused.
   Usage: node seed.mjs <server url> <token> <workspace dir> */
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const [base, token, workspace] = process.argv.slice(2)
if (!workspace) throw new Error("usage: node seed.mjs <server url> <token> <workspace dir>")
const agent = join(dirname(fileURLToPath(import.meta.url)), "demo-agent.mjs")

async function api(method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 400)}`)
  return text ? JSON.parse(text) : null
}

if ((await api("GET", "/api/projects")).length > 0) throw new Error("this server already has projects")

const FILES = {
  storefront: {
    "package.json": `{
  "name": "storefront",
  "scripts": { "dev": "vite", "build": "vite build", "test": "vitest run" },
  "devDependencies": { "vite": "^7.1.0", "vitest": "^4.0.0" }
}
`,
    "src/config.ts": `export const KEY = process.env.SESSION_KEY!
/** Seconds a "Keep me signed in" session lasts: 30 days. */
export const SESSION_TTL = 60 * 60 * 24 * 30
`,
    "src/auth/session.ts": `import { SESSION_TTL } from "../config"

export const sessionCookie = {
  httpOnly: true,
  sameSite: "lax",
  maxAge: SESSION_TTL,
} as const
`,
    "src/auth/token.ts": `import { sign } from "jsonwebtoken"
import { KEY } from "../config"
import type { User } from "../users"

export const issue = (user: User) =>
  sign({ sub: user.id }, KEY, {
    expiresIn: "7d",
  })
`,
    "src/users.ts": "export type User = { id: string; email: string }\n",
    "src/cart/store.ts": `export type Item = { productId: string; quantity: number }

export const load = (): Item[] => JSON.parse(localStorage.getItem("cart") ?? "[]")
`,
    "README.md": "# Storefront\n",
  },
  "docs-site": { "content/install.md": "# Install\n\nYou need Node 18 or newer.\n", "README.md": "# Docs\n" },
  api: {
    "src/routes/auth.ts": 'router.delete("/sessions/:id", remove)\nrouter.post("/invites", invite)\n',
    "src/routes/billing.ts": 'router.get("/invoices", requirePermission("billing"), list)\n',
    "README.md": "# API\n",
  },
}
for (const [name, files] of Object.entries(FILES)) {
  const cwd = join(workspace, name)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text)
  }
  const git = (...args) => execFileSync("git", ["-c", "user.name=Mona Adel", "-c", "user.email=mona@example.com", ...args], { cwd })
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-qm", `Start ${name}`)
}

for (const row of await api("GET", "/api/agents")) {
  await api("PUT", `/api/agents/${row.id}`, { name: row.name, icon: row.icon, install: row.install, command: process.execPath, args: [agent, row.id], env: {} })
}

const project = {}
for (const name of Object.keys(FILES)) project[name] = (await api("POST", "/api/projects", { name, cwd: join(workspace, name) })).id

const agentsServer = (await api("POST", "/api/mcp-servers/builtin/agents")).id
const THREADS = [
  ["vite", "storefront", "opencode", "Upgrade to Vite 8", "Upgrade the storefront to Vite 8 and check that it still builds.", { worktree: true }],
  ["build", "storefront", "daedalus", "Where the build time goes", "Where does the build time go? It takes almost four minutes."],
  ["audit", "api", "claude-code", "Audit the API", "Check every API route for missing permission checks.", { mcpServerIds: [agentsServer] }],
  ["cart", "storefront", "codex", "Move the cart to Postgres", "Move the cart from the browser’s storage to Postgres.", { worktree: true }],
  ["install", "docs-site", "claude-code", "Rewrite the install page", "Rewrite the install page for the current Node release."],
  ["login", "storefront", "claude-code", "Login ends after a week", "People get logged out after a week even with “Keep me signed in”. Find out why and fix it."],
]
const thread = {}
for (const [key, name, agentId, title, text, extra] of THREADS) {
  const created = await api("POST", "/api/sessions", { profileId: `default:${agentId}`, agentId, projectId: project[name], title, prompt: { text }, suggestKinds: [], ...extra })
  if (created.promptError) throw new Error(`${key}: ${created.promptError}`)
  thread[key] = created.id
  // Lets each scene reach its resting place, so the threads keep this order.
  await new Promise((done) => setTimeout(done, 6000))
}

const board = await api("POST", "/api/boards", { name: "Storefront", key: "WEB", projectId: project.storefront })
const statuses = await api("GET", `/api/boards/${board.id}/statuses`)
const column = (category) => statuses.find((status) => status.category === category).id
const TASKS = [
  ["Show stock on the product page", "todo", "medium", ["catalog"]],
  ["Let people save an address", "todo", "low", ["checkout"]],
  ["Send a receipt after a refund", "todo", "high", ["billing"]],
  ["Move the cart to Postgres", "in_progress", "high", ["checkout"]],
  ["Upgrade to Vite 8", "done", "medium", ["build"]],
  ["Compress product photos", "done", "low", ["catalog"]],
]
for (const [title, category, priority, labels] of TASKS) {
  await api("POST", "/api/tasks", { title, boardId: board.id, statusId: column(category), priority, labels })
}
const card = await api("POST", "/api/tasks", {
  title: "Login ends after a week",
  boardId: board.id,
  statusId: column("in_progress"),
  priority: "high",
  labels: ["auth"],
  checklist: [
    { text: "Find why the session ends early", done: true, status: "completed" },
    { text: "Make both lifetimes agree", done: true, status: "completed" },
    { text: "Run the auth tests", done: false, status: "in_progress" },
  ],
})

const { templates } = await api("GET", "/api/signals/templates")
const review = templates.find((template) => template.name === "PR review")
const { signal } = await api("POST", `/api/signals/templates/${review.slug}/install`, { projectId: project.storefront })

console.log(JSON.stringify({ project, thread, board: board.id, card: card.id, signal: signal.id }, null, 2))
