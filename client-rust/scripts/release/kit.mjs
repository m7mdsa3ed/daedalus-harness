/* What the Windows and the Android release have in common: the signing key, the update address and publishing. */
import { spawnSync } from "node:child_process"
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const root = fileURLToPath(new URL("../..", import.meta.url))
export const client = join(root, "../deprecated/client")
export const keyFile = process.env.DAEDALUS_UPDATE_KEY ?? join(homedir(), ".config/daedalus/client-rust-update.key")
export const publicFile = join(root, "update.pub")

export function fail(why) {
  console.error(why)
  process.exit(1)
}

export function run(command, args, options = {}) {
  const { status, error, stdout } = spawnSync(command, args, { cwd: root, stdio: "inherit", encoding: "utf8", ...options })
  if (status !== 0) fail(`${command} failed${error ? `: ${error.message}` : ""}`)
  return stdout
}

/** The 32 bytes themselves, which end the key's DER form. */
export const publicOf = (key) => createPublicKey(key).export({ type: "spki", format: "der" }).subarray(-32).toString("base64")

export function signingKey() {
  if (!existsSync(keyFile)) fail(`There is no signing key at ${keyFile}. Copy it here, or make the first one with \`node scripts/release-windows.mjs --new-key\`.`)
  const key = createPrivateKey(readFileSync(keyFile))
  if (publicOf(key) !== readFileSync(publicFile, "utf8").trim()) fail(`${keyFile} is not the key in update.pub, so no app would accept this release.`)
  return key
}

/** Written into the app when it is built. */
export function loadAddress() {
  const envFile = join(client, ".env")
  if (existsSync(envFile)) process.loadEnvFile(envFile)
  if (!process.env.DAEDALUS_UPDATE_URL) console.warn("DAEDALUS_UPDATE_URL is not set: this build will never update itself.")
}

export function version() {
  const found = readFileSync(join(root, "Cargo.toml"), "utf8").match(/^version = "(\d+\.\d+\.\d+)"$/m)?.[1]
  return found ?? fail("The version in Cargo.toml has to be three numbers.")
}

/** A file as a manifest names it. */
export function part(dir, file) {
  const bytes = readFileSync(join(dir, file))
  return { file, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
}

export function writeManifest(path, release, lines, key) {
  const signature = sign(null, Buffer.from(lines.join("\n")), key).toString("base64")
  writeFileSync(path, `${JSON.stringify({ ...release, signature }, null, 2)}\n`)
}

/** Put what was built in `out` on the update address. */
export function publish(out, manifest, filesOf) {
  if (!existsSync(join(out, manifest))) fail("Nothing is built. Run this without --publish first.")
  if (!existsSync(join(client, "dist"))) fail("There is no deprecated/client/dist. Run `pnpm build` in deprecated/client/ first.")
  const read = (dir) => JSON.parse(readFileSync(join(dir, manifest), "utf8"))
  const release = read(out)
  // Kept beside the Electron release, because every client build empties dist/ and publish-release.mjs refills it.
  // The other platform's release is in there too.
  const kept = join(client, "release/rust")
  mkdirSync(kept, { recursive: true })
  if (existsSync(join(kept, manifest))) for (const file of filesOf(read(kept))) rmSync(join(kept, file), { force: true })
  // The manifest goes last, so nobody is sent to a file that is not there yet.
  for (const dir of [kept, join(client, "dist")]) for (const name of [...filesOf(release), manifest]) copyFileSync(join(out, name), join(dir, name))
  console.log(`Version ${release.version} is on the update address.`)
}
