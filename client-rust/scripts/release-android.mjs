/* Build the Android app, and the signed release an installed one looks for updates in.

     node scripts/release-android.mjs                 target/android-release/, for you to try
     node scripts/release-android.mjs --publish       puts what was built there on the update address
     node scripts/release-android.mjs --new-wrapper   after a change outside the web files: raises the wrapper's number

   A release is the web files as a zip and the APK. An installed app takes the zip when its wrapper is new enough for
   it, and otherwise the APK, which Android asks about. `android/wrapper.json` has the wrapper's number, a hash of what
   it is made of, and the certificate APKs are signed with: Android installs no other over the one that is there.

   The update address and the signing key are the Windows app's (`release-windows.mjs`). */
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { client, fail, loadAddress, part, publish, root, run, signingKey, version, writeManifest } from "./release/kit.mjs"

const out = join(root, "target/android-release")
const manifest = "client-rust-android.json"
const wrapperFile = join(root, "android/wrapper.json")

if (process.argv.includes("--publish")) {
  publish(out, manifest, (release) => [release.web.file, release.apk.file])
  process.exit(0)
}

/** Everything in the APK that is not the web files. */
function wrapperHash() {
  const main = join(root, "android/app/src/main")
  const files = readdirSync(main, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.startsWith(join(main, "assets")))
  for (const name of ["app/build.gradle", "build.gradle", "settings.gradle", "gradle.properties", "capacitor.config.json"]) files.push(join(root, "android", name))
  files.push(join(root, "update.pub"), join(client, "android/variables.gradle"))
  const hash = createHash("sha256")
  for (const path of files.sort()) hash.update(path.slice(join(root, "..").length)).update("\0").update(readFileSync(path)).update("\0")
  hash.update(JSON.parse(readFileSync(join(client, "node_modules/@capacitor/android/package.json"), "utf8")).version)
  return hash.digest("hex")
}

const wrapper = JSON.parse(readFileSync(wrapperFile, "utf8"))
const sources = wrapperHash()

if (process.argv.includes("--new-wrapper")) {
  if (wrapper.sources === sources) fail(`Nothing in the wrapper has changed since ${wrapper.code}.`)
  writeFileSync(wrapperFile, `${JSON.stringify({ ...wrapper, code: wrapper.code + 1, sources }, null, 2)}\n`)
  console.log(`The wrapper is number ${wrapper.code + 1}. The next release reaches older ones as an APK.`)
  process.exit(0)
}

if (wrapper.sources !== sources) fail("The wrapper has changed, and an installed app would not know. Run this with --new-wrapper first, and commit android/wrapper.json.")
const key = signingKey()
const now = version()
loadAddress()
run("scripts/android.sh", [])

const apk = `Daedalus-Rust-${now}.apk`
const web = `Daedalus-Rust-Web-${now}.zip`
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
copyFileSync(join(root, "android/app/build/outputs/apk/debug/app-debug.apk"), join(out, apk))
run("zip", ["-q", "-r", "-9", "-X", join(out, web), ".", "-x", ".trunk-lock"], { cwd: join(root, "target/android-dist") })

const sdk = [process.env.ANDROID_HOME, join(homedir(), "android-sdk"), join(homedir(), "Android/Sdk")].find((dir) => dir && existsSync(join(dir, "build-tools")))
if (!sdk) fail("No Android SDK with build-tools. Set ANDROID_HOME to one.")
const tools = join(sdk, "build-tools", readdirSync(join(sdk, "build-tools")).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1))
const signer = run(join(tools, "apksigner"), ["verify", "--print-certs", join(out, apk)], { stdio: ["ignore", "pipe", "inherit"] }).match(/certificate SHA-256 digest: ([0-9a-f]{64})/)?.[1]
if (signer !== wrapper.signer) fail(`This APK is signed with another certificate (${signer}), so no phone would install it over the app. Copy ~/.android/debug.keystore from where the last one was built.`)

const release = { version: now, wrapper: wrapper.code, web: part(out, web), apk: part(out, apk) }
const lines = ["daedalus-client-rust android", now, wrapper.code]
for (const { file, size, sha256 } of [release.web, release.apk]) lines.push(file, size, sha256)
writeManifest(join(out, manifest), release, lines, key)
console.log(`target/android-release/${apk}`)
