/* Copy a built desktop release into the directory `vite preview` serves, so
   electron-updater's generic feed can reach it.

   The feed lives inside `dist/` because that is the only tree the tunnel in
   front of this host exposes — and `vite build` empties that tree, so a rebuild
   silently unpublishes the release and every installed app's next check finds
   an SPA fallback where `latest.yml` should be. Run this after a build, not
   before one.

   Only `latest.yml` and the files it names travel: the blockmap makes the
   download differential, and the zip is not part of the feed at all. */
import { copyFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const releaseDir = new URL("../release/", import.meta.url).pathname
const distDir = new URL("../dist/", import.meta.url).pathname
const manifest = join(releaseDir, "latest.yml")

/* `--if-present` is the build's call: a checkout that never built a desktop
   release has nothing to restore, and that is not a failed build. */
if (!existsSync(manifest) && process.argv.includes("--if-present")) process.exit(0)
if (!existsSync(manifest)) {
  console.error(`No feed manifest at ${manifest}. Run \`pnpm electron:dist:win\` first.`)
  process.exit(1)
}
if (!existsSync(distDir)) {
  console.error(`No ${distDir}. Run \`pnpm build\` first.`)
  process.exit(1)
}

/* electron-updater reads `path:` (or `files[].url`) out of the manifest, so the
   list of things to copy is the manifest's, never a glob of the release dir. */
const yml = readFileSync(manifest, "utf8")
const names = new Set([...yml.matchAll(/url:\s*(.+)$/gm)].map((m) => m[1].trim()))
const installer = yml.match(/^path:\s*(.+)$/m)?.[1].trim()
if (!installer) {
  console.error("latest.yml names no `path:` — nothing to publish.")
  process.exit(1)
}
names.add(installer)
names.add(`${installer}.blockmap`)
names.add("latest.yml")

let published = 0
for (const name of names) {
  const from = join(releaseDir, name)
  if (!existsSync(from)) {
    console.error(`missing from release/: ${name}`)
    process.exit(1)
  }
  copyFileSync(from, join(distDir, name))
  published += 1
  console.log(`published ${name}`)
}
console.log(`\n${published} file(s) in dist/. The feed serves ${yml.match(/^version:\s*(.+)$/m)?.[1]}.`)
