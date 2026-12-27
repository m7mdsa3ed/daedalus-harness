/* Takes the landing page's pictures from the web client, in light and dark, into ../src/assets/shots.
   See lib.mjs for what has to run. Usage: node shots.mjs [pattern] [light,dark] */
import { execFileSync } from "node:child_process"
import { mkdirSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { ids, launch, open } from "./lib.mjs"

const out = join(dirname(fileURLToPath(import.meta.url)), "../src/assets/shots")
mkdirSync(out, { recursive: true })
const only = new RegExp(process.argv[2] ?? "."), modes = (process.argv[3] ?? "light,dark").split(",")
const SCENES = [
  ["app-home", "/"], ["app-thread", `/t/${ids.thread.login}`], ["app-details", `/t/${ids.thread.login}`, { details: true, sidebarOpen: false }], ["app-ide", `/t/${ids.thread.cart}`, { sidebarOpen: false }, async (p) => { await p.mouse.click(1176, 54); await p.waitForTimeout(1200); await p.mouse.click(1003, 73); await p.waitForTimeout(5000) }], ["app-workflow", `/t/${ids.thread.audit}`], ["app-answer", `/t/${ids.thread.build}`],
  ["app-changes", `/changes/${ids.project.storefront}`, { sidebarOpen: false }], ["app-signal", `/signals/${ids.signal}`, { sidebarOpen: false }, async (p) => { await p.mouse.move(560, 480); await p.keyboard.down("Control"); for (let n = 0; n < 5; n++) { await p.mouse.wheel(0, -120); await p.waitForTimeout(300) } await p.keyboard.up("Control") }], ["app-board", `/board/${ids.board}`, { sidebarOpen: false }],
  ["phone-inbox", "/notifications"], ["phone-answer", `/t/${ids.thread.build}`],
]
const b = await launch()
for (const mode of modes) await Promise.all(["app", "phone"].map(async (kind) => {
  for (const [name, path, prefs, act] of SCENES.filter(([n]) => only.test(n) && n.startsWith(kind))) {
    const p = await open(b, { mode, phone: kind === "phone", path, prefs }); await p.waitForTimeout(9000)
    if (act) { await act(p); await p.waitForTimeout(3000) }
    const png = join(out, `${name}-${mode}.png`)
    await p.screenshot({ path: png }); await p.context().close()
    execFileSync("convert", [png, ...(kind === "phone" ? ["-resize", "1080x"] : []), "-quality", "84", "-define", "webp:method=6", png.replace(/png$/, "webp")]); rmSync(png); console.log(name, mode)
  }
}))
await b.close()
