/* cargo as `serve.mjs` has Trunk run it: the same run and the same output, with a build's errors kept for the page. */
import { spawn } from "node:child_process"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { constants } from "node:os"
import { dirname } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { diagnostics } from "./diagnostics.mjs"

const { DAEDALUS_CARGO: cargo, DAEDALUS_BUILD_STATUS: file } = process.env
const args = process.argv.slice(2)
const build = args[0] === "build"

/** Renamed into place, so the page never reads half of it. */
function write(status) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file + ".new", JSON.stringify(status))
  renameSync(file + ".new", file)
}

function last() {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return { errors: [], warnings: 0 }
  }
}

if (build) write({ ...last(), building: true })
const env = build && process.stderr.isTTY ? { CARGO_TERM_COLOR: "always", ...process.env } : process.env
const child = spawn(cargo, args, { stdio: ["inherit", "inherit", build ? "pipe" : "inherit"], env })
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal))

let said = ""
child.stderr?.setEncoding("utf8").on("data", (text) => {
  said += text
  process.stderr.write(text)
})
child.on("error", (error) => {
  console.error(`cargo did not start: ${error.message}`)
  process.exitCode = 1
})
child.on("close", (code, signal) => {
  if (build) {
    if (code === 0) rmSync(file, { force: true })
    else write({ building: false, at: Date.now(), ...diagnostics(stripVTControlCharacters(said)) })
  }
  process.exitCode = code ?? 128 + (constants.signals[signal] ?? 0)
})
