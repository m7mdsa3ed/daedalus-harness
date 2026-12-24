/* Build the Windows installer, and the signed file an installed app looks for updates in.

     node scripts/release-windows.mjs             target/windows-release/, for you to try
     node scripts/release-windows.mjs --publish   puts what was built there on the update address
     node scripts/release-windows.mjs --new-key   once: the key releases are signed with

   The address is `DAEDALUS_UPDATE_URL`, exported or in `client/.env`, the same one the Electron app uses. It is
   written into the program, so a build without it never updates itself.

   The private key is `~/.config/daedalus/client-rust-update.key` or `DAEDALUS_UPDATE_KEY`. Keep a copy: an installed
   app accepts no other, so losing it means everyone installs by hand once more. */
import { generateKeyPairSync } from "node:crypto"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fail, keyFile, loadAddress, part, publicFile, publicOf, publish, root, run, signingKey, version, writeManifest } from "./release/kit.mjs"

const out = join(root, "target/windows-release")
const manifest = "client-rust-windows.json"

if (process.argv.includes("--new-key")) {
  if (existsSync(keyFile)) fail(`${keyFile} is already there. Installed apps accept only that one.`)
  const { privateKey } = generateKeyPairSync("ed25519")
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
  writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" })
  writeFileSync(publicFile, `${publicOf(privateKey)}\n`)
  console.log(`${keyFile}\nKeep a copy of it. Its public half is in update.pub, which is committed.`)
  process.exit(0)
}

if (process.argv.includes("--publish")) {
  publish(out, manifest, (release) => [release.file])
  process.exit(0)
}

const key = signingKey()
const now = version()
loadAddress()
run("scripts/windows.sh", [])

const file = `Daedalus-Rust-Setup-${now}.exe`
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
run("makensis", ["-V2", `-DVERSION=${now}`, `-DEXE=${join(root, "target/x86_64-pc-windows-msvc/release/daedalus-client.exe")}`, `-DOUT=${join(out, file)}`, "scripts/windows-setup.nsi"])

const setup = part(out, file)
writeManifest(join(out, manifest), { version: now, ...setup }, ["daedalus-client-rust windows-x64", now, setup.file, setup.size, setup.sha256], key)
console.log(`target/windows-release/${file}`)
