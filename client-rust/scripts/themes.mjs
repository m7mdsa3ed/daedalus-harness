/*
 * Write assets/themes.json: the React client's built-in colour schemes, resolved to plain colours.
 * That client is deprecated and a theme is edited in assets/themes.json now: this writes the old ones back.
 *
 *   node client-rust/scripts/themes.mjs           rewrite it
 *   node client-rust/scripts/themes.mjs --check   fail when it differs
 */
import { createRequire } from "node:module"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const client = join(root, "../deprecated/client")
const { build } = createRequire(join(client, "package.json"))("esbuild")
const out = mkdtempSync(join(client, "node_modules/.themes-"))
try {
  const entry = join(out, "schemes.mjs")
  await build({ entryPoints: [join(client, "src/lib/color-schemes.ts")], outfile: entry, bundle: true, format: "esm", platform: "node", logLevel: "error", tsconfig: join(client, "tsconfig.app.json"), packages: "external" })
  const { COLOR_SCHEMES, schemePalette } = await import(pathToFileURL(entry).href)
  const text = JSON.stringify(COLOR_SCHEMES.map((s) => ({ id: s.id, name: s.label, note: s.note, light: schemePalette(s.light), dark: schemePalette(s.dark), base: s.design })), null, 1) + "\n"
  const file = join(root, "assets/themes.json")
  if (process.argv.includes("--check")) {
    if (!existsSync(file) || readFileSync(file, "utf8") !== text) {
      console.error("assets/themes.json is not what the React client has")
      process.exitCode = 1
    }
  } else writeFileSync(file, text)
  console.log(`${COLOR_SCHEMES.length} themes`)
} finally {
  rmSync(out, { recursive: true, force: true })
}
