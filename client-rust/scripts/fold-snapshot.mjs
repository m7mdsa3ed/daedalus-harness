/*
 * Write the snapshots src/fold_tests.rs holds the Rust fold to.
 *
 *   node client-rust/scripts/fold-snapshot.mjs           rewrite them
 *   node client-rust/scripts/fold-snapshot.mjs --check   fail when they differ
 *
 * Each tests/journals/<name>.json is a list of journaled `update` events. They are folded by the
 * React client's reducer (client/src/lib/store/session-update.ts). That client is deprecated: where
 * src/fold.rs has moved on, this writes the old answer back, so edit the snapshot by hand instead.
 */
import { createRequire } from "node:module"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const client = join(root, "../deprecated/client")
const require = createRequire(join(client, "package.json"))
const { build } = require("esbuild")
const out = mkdtempSync(join(client, "node_modules/.fold-"))
const check = process.argv.includes("--check")
let stale = 0
try {
  const entry = join(out, "fold.mjs")
  await build({
    entryPoints: [join(client, "src/lib/store/session-update.ts")],
    outfile: entry,
    bundle: true,
    format: "esm",
    platform: "node",
    logLevel: "error",
    tsconfig: join(client, "tsconfig.app.json"),
    packages: "external",
  })
  globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} }
  const { applySessionUpdate, settleTools } = await import(pathToFileURL(entry).href)
  const dir = join(root, "tests/journals")
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".snapshot.json"))) {
    const { events, settle } = JSON.parse(readFileSync(join(dir, file), "utf8"))
    let items = []
    for (const e of events) {
      items = applySessionUpdate(items, e.update, e.historyReplay ?? false, e.sessionId, e.at, e.historyText, e.historyAttachments, e.endAt)
    }
    if (settle) items = settleTools(items)
    const text = JSON.stringify(items.map(row), null, 1) + "\n"
    const path = join(dir, file.replace(".json", ".snapshot.json"))
    if (!check) writeFileSync(path, text)
    else if (readFileSync(path, "utf8") !== text) {
      stale++
      console.error(`${file}: the snapshot no longer matches the client's fold`)
    }
  }
} finally {
  rmSync(out, { recursive: true, force: true })
}
process.exit(stale ? 1 : 0)

function row(i) {
  const own = {
    tool: () => ({
      id: i.id, title: i.title, name: i.name ?? null, status: i.status, toolKind: i.toolKind ?? null,
      content: i.content.length, terminal: i.terminal?.data ?? null, meta: i.meta ?? null,
    }),
    subagent: () => ({ id: i.id, name: i.name, state: i.state, durationMs: i.durationMs ?? null }),
    plan: () => ({ entries: i.entries.length, markdown: i.markdown ?? null }),
    error: () => ({ title: i.title }),
    compaction: () => ({ status: i.status, summary: i.summary.length }),
    autonomy: () => ({ answer: i.answer }),
    "async-task": () => ({ state: i.state }),
    shell: () => ({ command: i.command, running: i.status === "running", output: i.output }),
  }[i.kind]
  return {
    kind: i.kind,
    ...(own ? own() : { text: i.text, ...(i.turnId ? { turnId: i.turnId } : {}) }),
    parentId: i.parentId ?? null,
    startedAt: i.startedAt ?? null,
    endedAt: i.endedAt ?? null,
  }
}
