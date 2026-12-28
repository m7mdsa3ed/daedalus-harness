/*
 * Write the snapshots src/workflow_tests.rs holds the reading of a workflow run to.
 *
 *   node client-rust/scripts/workflow-snapshot.mjs           rewrite them
 *   node client-rust/scripts/workflow-snapshot.mjs --check   fail when they differ
 *
 * Each tests/workflows/<name>.json is a journal of `update` events, whether the thread still has work, and
 * what the run's own page says. The React client's code folds it into rows (lib/transcript-rows.ts) and reads
 * the runs among them (components/workflow-run.tsx). That client is deprecated: where src/workflow.rs has
 * moved on, this writes the old answer back, so edit the snapshot by hand instead.
 */
import { createRequire } from "node:module"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const client = join(root, "../deprecated/client")
const require = createRequire(join(client, "package.json"))
const { build } = require("esbuild")
const out = mkdtempSync(join(client, "node_modules/.workflow-"))
const check = process.argv.includes("--check")
const wanted = ["@/components/workflow-run", "@/components/workflow/step-status"]
let stale = 0
try {
  const entry = join(out, "workflow.mjs")
  await build({
    stdin: {
      contents: `
        export { applySessionUpdate } from "@/lib/store/session-update"
        export { buildRows } from "@/lib/transcript-rows"
        export { currentActivity, phasesOf, stepNameOf, stepResultOf, stepStateOf, stepUsage } from "@/components/workflow-run"
        export { restStepFor } from "@/components/workflow/step-status"`,
      resolveDir: client,
      loader: "ts",
    },
    outfile: entry,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    logLevel: "error",
    tsconfig: join(client, "tsconfig.app.json"),
    packages: "external",
    // Only the reading of a run is wanted: what a page is drawn with, and all that comes along, is left out.
    plugins: [{
      name: "page",
      setup(own) {
        own.onResolve({ filter: /^virtual:|\.css$|\?|^@\/components\// }, ({ path }) => (wanted.includes(path) ? undefined : { path, namespace: "page" }))
        own.onLoad({ filter: /.*/, namespace: "page" }, () => ({ contents: "module.exports = {}" }))
      },
    }],
  })
  globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} }
  const the = await import(pathToFileURL(entry).href)
  const dir = join(root, "tests/workflows")
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".snapshot.json"))) {
    const { events, live, page } = JSON.parse(readFileSync(join(dir, file), "utf8"))
    let items = []
    for (const e of events) items = the.applySessionUpdate(items, e.update, false, e.sessionId, e.at, undefined, undefined, e.endAt)
    const runs = the.buildRows(items, false, live).filter((row) => row.kind === "workflow-group")
    const text = JSON.stringify({ runs: runs.map((run) => read(the, run, page)) }, null, 1) + "\n"
    const path = join(dir, file.replace(".json", ".snapshot.json"))
    if (!check) writeFileSync(path, text)
    else if (readFileSync(path, "utf8") !== text) {
      stale++
      console.error(`${file}: the snapshot no longer matches the client's reading`)
    }
  }
} finally {
  rmSync(out, { recursive: true, force: true })
}
process.exit(stale ? 1 : 0)

function read(the, run, page) {
  return {
    id: run.id.slice("workflow:".length),
    name: run.name,
    finished: run.finished,
    phases: the.phasesOf(run).map((phase, p) => ({
      name: phase.name,
      steps: phase.steps.map((step, n) => {
        const head = step.group?.head
        const slug = head?.workflow?.step ?? step.slug ?? step.name
        return {
          key: step.group?.id ?? `plan:${p}:${n}`,
          name: step.name || (step.group ? the.stepNameOf(step.group) : ""),
          state: step.group ? the.stepStateOf(step.group) : "pending",
          now: (step.group && the.currentActivity(step.group)) ?? null,
          result: (step.group && the.stepResultOf(step.group)) ?? null,
          tokens: (step.group && the.stepUsage(step.group)?.totalTokens) ?? 0,
          said: the.restStepFor(page, head?.sessionId ?? null, slug)?.status ?? null,
        }
      }),
    })),
  }
}
