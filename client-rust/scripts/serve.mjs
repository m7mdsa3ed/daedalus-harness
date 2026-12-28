/*
 * `trunk serve`, with a page that says what the compiler said when a build fails.
 *
 *   node client-rust/scripts/serve.mjs [any flag of trunk serve]
 *
 * Trunk tells the page only that cargo failed. Here it finds `serve/bin/cargo` first, which keeps the
 * errors in build-status.json beside the page, and `serve/page.mjs` (a hook in Trunk.toml) puts
 * `serve/overlay.js` into the page. Neither does anything to a `trunk build`.
 *
 * Trunk itself listens on a port of its own on this machine, and `serve/front.mjs` on the one asked for,
 * which compresses what another device downloads. With TLS flags Trunk is left to serve by itself.
 */
import { spawn } from "node:child_process"
import { accessSync, constants, readFileSync } from "node:fs"
import { createServer } from "node:net"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { front } from "./serve/front.mjs"

const scripts = dirname(fileURLToPath(import.meta.url))
const root = join(scripts, "..")
const dist = join(root, "target/serve-dist")
const cargo = (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "cargo")).find((file) => {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
})
if (!cargo) {
  console.error("cargo is not on PATH")
  process.exit(1)
}

/** The flags with the port and addresses taken out, which are the front's; what they leave out is Trunk.toml's. */
function flags(argv) {
  const { values, tokens } = parseArgs({
    args: argv,
    strict: false,
    tokens: true,
    options: { port: { type: "string", short: "p" }, address: { type: "string", short: "a", multiple: true } },
  })
  const taken = new Set()
  for (const one of tokens) {
    if (one.kind !== "option" || !["port", "address"].includes(one.name)) continue
    taken.add(one.index)
    if (!one.inlineValue) taken.add(one.index + 1)
  }
  const toml = readFileSync(join(root, "Trunk.toml"), "utf8")
  return {
    rest: argv.filter((_, index) => !taken.has(index)),
    port: Number(values.port ?? process.env.TRUNK_SERVE_PORT ?? toml.match(/^port = (\d+)/m)[1]),
    addresses: values.address ?? process.env.TRUNK_SERVE_ADDRESS?.split(",") ?? JSON.parse(toml.match(/^addresses = (\[.*\])/m)[1]),
  }
}

const listen = (server, port, address) => new Promise((done, failed) => server.once("error", failed).listen(port, address, done))

async function free() {
  const probe = createServer()
  await listen(probe, 0, "127.0.0.1")
  const { port } = probe.address()
  await new Promise((done) => probe.close(done))
  return port
}

let args = process.argv.slice(2)
if (!args.some((arg) => arg.startsWith("--tls-"))) {
  const { rest, port, addresses } = flags(args)
  const inner = await free()
  try {
    for (const address of addresses) await listen(front(inner), port, address)
  } catch (error) {
    console.error(`Port ${port} cannot be served: ${error.message}`)
    process.exit(1)
  }
  console.log(`Serving on port ${port} of ${addresses.join(", ")}, compressed for other devices`)
  args = [...rest, "--address", "127.0.0.1", "--port", String(inner)]
}

const trunk = spawn("trunk", ["serve", "--dist", dist, "--ignore", "target", ...args], {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    // Without line numbers there is less wasm to link and read again at each save.
    CARGO_PROFILE_DEV_DEBUG: process.env.CARGO_PROFILE_DEV_DEBUG ?? "0",
    PATH: join(scripts, "serve/bin") + delimiter + process.env.PATH,
    DAEDALUS_CARGO: cargo,
    DAEDALUS_BUILD_STATUS: join(dist, "build-status.json"),
  },
})
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => trunk.kill(signal))
trunk.on("error", (error) => {
  console.error(`trunk did not start: ${error.message}`)
  process.exit(1)
})
trunk.on("exit", (code) => process.exit(code ?? 1))
