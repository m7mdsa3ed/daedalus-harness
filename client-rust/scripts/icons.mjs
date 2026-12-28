/*
 * Copy every icon the source names with i!("...") into assets/icons, plus the set Kit's own
 * components draw. The SVGs are Lucide's (ISC), from the gpui-kit-assets crate cargo downloaded.
 * `bell+0-1` is the first two shapes of `bell` on their own, for an icon that moves in parts.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const registry = join(process.env.CARGO_HOME ?? join(homedir(), ".cargo"), "registry/src")
const version = /name = "gpui-kit-assets"\nversion = "([^"]+)"/.exec(readFileSync(join(root, "Cargo.lock"), "utf8"))[1]
const crate = readdirSync(registry).map((d) => join(registry, d, `gpui-kit-assets-${version}`)).find(existsSync)
if (!crate) throw new Error("gpui-kit-assets is not downloaded; run cargo fetch first")

const names = new Set(readFileSync(join(crate, "default-icons.txt"), "utf8").split(/\s+/).filter((l) => l && !l.startsWith("#")).map((l) => l.replace(/^icons\/|\.svg$/g, "")))
const walk = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]))
for (const file of walk(join(root, "src"))) for (const [, name] of readFileSync(file, "utf8").matchAll(/i!\("([^"]+)"/g)) names.add(name)

const out = join(root, "assets/icons")
mkdirSync(out, { recursive: true })
const missing = []
for (const name of names) {
  const [base, picked] = name.split("+")
  const from = join(crate, "assets/icons", `${base}.svg`)
  if (picked && existsSync(from)) {
    const svg = readFileSync(from, "utf8")
    const shapes = svg.match(/<(?!svg|\/)[^>]+\/>/g)
    const own = picked.split("-").map((n) => shapes[n])
    if (own.includes(undefined)) missing.push(name)
    else writeFileSync(join(out, `${name}.svg`), `${svg.match(/<svg[^>]*>/)[0]}${own.join("")}</svg>\n`)
    continue
  }
  if (existsSync(from)) copyFileSync(from, join(out, `${name}.svg`))
  else if (!existsSync(join(out, `${name}.svg`))) missing.push(name)
}
const mark = readFileSync(join(root, "../deprecated/client/public/logo.svg"), "utf8").match(/<path d="[^"]+"\/>/g).join("")
writeFileSync(
  join(out, "daedalus.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">${mark}</svg>\n`,
)
const left = missing.filter((n) => n !== "daedalus")
if (left.length) {
  console.error("no such icon:", left.join(", "))
  process.exit(1)
}
console.log(`${names.size} icons`)
