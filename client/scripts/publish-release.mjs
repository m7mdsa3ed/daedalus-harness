/* Copy a built desktop release into the directory `vite preview` serves, so
   electron-updater's generic feed can reach it.

   The feed lives inside `dist/` because that is the only tree the tunnel in
   front of this host exposes — and `vite build` empties that tree, so a rebuild
   silently unpublishes the release and every installed app's next check finds
   an SPA fallback where `latest.yml` should be. Run this after a build, not
   before one.

   Only `latest.yml` and the files it names travel, plus every installer's
   blockmap: the zip is not part of the feed at all. The download is
   differential only when the updater can read BOTH blockmaps — the new one and
   the one for the version it is running, which it asks the feed for by
   swapping the version in the installer's name. Publishing the newest alone
   meant every older install fetched an SPA fallback where its blockmap should
   be, failed to parse it, and downloaded the whole installer. */
import { copyFileSync, existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

const releaseDir = new URL("../release/", import.meta.url).pathname
const distDir = new URL("../dist/", import.meta.url).pathname
const manifest = join(releaseDir, "latest.yml")

/* The Rust client's releases and their manifests, as `--publish` of `client-rust/scripts/release-*.mjs` left them.
   Only what was published is there, so a build never publishes one that was made to be tried. */
const rustDir = join(releaseDir, "rust")
if (existsSync(rustDir) && existsSync(distDir)) {
  for (const name of readdirSync(rustDir)) {
    copyFileSync(join(rustDir, name), join(distDir, name))
    console.log(`published ${name}`)
  }
}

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
for (const name of readdirSync(releaseDir)) if (name.endsWith(".exe.blockmap")) names.add(name)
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
