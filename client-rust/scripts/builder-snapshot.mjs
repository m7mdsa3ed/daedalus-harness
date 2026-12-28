/*
 * Write what src/builder/tests.rs holds the signal builder's logic to.
 *
 *   node client-rust/scripts/builder-snapshot.mjs           rewrite it
 *   node client-rust/scripts/builder-snapshot.mjs --check   fail when it differs
 *   node client-rust/scripts/builder-snapshot.mjs --all     every template, into /tmp, for a wider look
 *
 * The server's own templates are read by the React builder's own functions (client/src/components/
 * signals/mawared). That client is deprecated: where src/builder has moved on, this writes the old
 * answer back, so edit tests/builder/templates.json by hand instead. The layouts are ELK's: the Rust
 * layout is measured against them, not held to them to the pixel.
 */
import { createRequire } from "node:module"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const client = join(root, "../deprecated/client")
const server = join(root, "../server")
const { build } = createRequire(join(client, "package.json"))("esbuild")
const all = process.argv.includes("--all")
const check = process.argv.includes("--check")
const KEPT = ["bug-triage", "webhook-agent", "social-daily-post", "sdr-inbound-call", "sdr-busy-retry", "weekly-planner"]

const out = mkdtempSync(join(tmpdir(), "builder-"))
try {
  const mawared = join(client, "src/components/signals/mawared")
  const entry = join(out, "entry.ts")
  writeFileSync(
    entry,
    `export * as meta from ${JSON.stringify(join(mawared, "node-meta.ts"))}
export * as readable from ${JSON.stringify(join(mawared, "readable.ts"))}
export * as outline from ${JSON.stringify(join(mawared, "outline.ts"))}
export * as structure from ${JSON.stringify(join(mawared, "structure.ts"))}
export * as status from ${JSON.stringify(join(mawared, "status-meta.ts"))}
export * as elk from ${JSON.stringify(join(mawared, "elk-layout.ts"))}
export { SIGNAL_TEMPLATES } from ${JSON.stringify(join(server, "src/signals/templates.ts"))}
`,
  )
  const file = join(out, "all.cjs")
  await build({
    entryPoints: [entry],
    outfile: file,
    bundle: true,
    format: "cjs",
    platform: "node",
    logLevel: "error",
    tsconfig: join(client, "tsconfig.app.json"),
    nodePaths: [join(client, "node_modules"), join(server, "node_modules")],
    external: ["web-worker", "better-sqlite3", "pg-native"],
  })
  const { meta, readable, outline, structure, status, elk, SIGNAL_TEMPLATES } = createRequire(file)(file)
  const types = JSON.parse(readFileSync(join(root, "tests/builder/node-types.json"), "utf8"))
  const info = new Map(types.map((t) => [t.type, t]))
  const answer = {}
  for (const t of SIGNAL_TEMPLATES.filter((t) => all || KEPT.includes(t.slug))) {
    const def = JSON.parse(JSON.stringify(t.definition))
    const anchors = (n, d) => {
      const a = meta.handleAnchors(n, info.get(n.type), d)
      return { input: a.input, outputs: Object.fromEntries(a.outputs) }
    }
    const one = {
      definition: def,
      nodes: Object.fromEntries(
        def.nodes.map((n) => {
          const i = info.get(n.type)
          return [n.id, { said: readable.readableStep(n, i), summary: meta.nodeSummary(n, i), raw: meta.templateSummary(n, i), ports: meta.nodePorts(n, i), facts: meta.nodeFacts(n, i), right: meta.nodeHeight(n, i, "right"), down: meta.nodeHeight(n, i, "down"), anchors: { right: anchors(n, "right"), down: anchors(n, "down") } }]
        }),
      ),
      triggers: def.triggers.map((t) => ({ said: readable.readableTrigger(t), summary: meta.triggerSummary(t), height: meta.triggerHeight(t) })),
      interrupts: (def.interrupts ?? []).map((i) => ({ title: meta.interruptTitle(i, meta.gotoNameOf(def, i)), how: meta.interruptHow(i, meta.gotoNameOf(def, i)), height: meta.interruptCardHeight(i, meta.gotoNameOf(def, i)) })),
      handlers: (def.on ?? []).map((h) => ({ title: meta.handlerTitle(h), summary: meta.handlerSummary(h), height: meta.handlerCardHeight(h, info) })),
      links: { triggers: meta.triggerLinks(def), interrupts: meta.interruptLinks(def), handlers: meta.handlerLinks(def) },
      outline: outline.outlineText(outline.buildOutline(def, info)),
      groups: (outline.groupOutline(outline.buildOutline(def, info), def) ?? []).map((g) => [g.id, outline.outlineText(g.lines)]),
      state: structure.stateUsage(def, info),
      effects: status.effectSummary(def, info),
      layout: {},
    }
    for (const d of ["right", "down"]) {
      const laid = await elk.elkLayout(def, info, d)
      one.layout[d] = {
        nodes: Object.fromEntries(laid.nodes.map((n) => [n.id, [n.position.x, n.position.y]])),
        triggers: Object.fromEntries(laid.triggers.map((t) => [t.id, [t.position.x, t.position.y]])),
        interrupts: Object.fromEntries((laid.interrupts ?? []).map((t) => [t.id, [t.position.x, t.position.y]])),
        handlers: Object.fromEntries((laid.on ?? []).map((t) => [t.id, [t.position.x, t.position.y]])),
        routes: Object.fromEntries(laid.edges.map((e) => [e.id, (e.route ?? []).map((p) => [p.x, p.y])])),
      }
    }
    answer[t.slug] = one
  }
  const text = JSON.stringify(answer) + "\n"
  const target = all ? "/tmp/builder-all.json" : join(root, "tests/builder/templates.json")
  if (check) {
    if (readFileSync(target, "utf8") !== text) {
      console.error("tests/builder/templates.json is not what the React builder answers")
      process.exitCode = 1
    }
  } else {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text)
    console.log(`${Object.keys(answer).length} templates, ${(text.length / 1024).toFixed(0)} kB -> ${target}`)
  }
} finally {
  rmSync(out, { recursive: true, force: true })
}
