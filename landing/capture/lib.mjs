/* What shots.mjs and record.mjs share: the demo server they look at and a browser on it.

   Before them, with nothing real behind it:
     1. a server on loopback with its own DATABASE_URL (a new, empty database) and DAEDALUS_DATA_DIR
     2. node seed.mjs http://127.0.0.1:4197 <token> <demo dir>/work > <demo dir>/ids.json
     3. a release web build of client-rust: node serve.mjs <its dist> 4199
   DEMO is that folder, with ids.json, data/ (the server's) and work/ in it. SERVER and CLIENT are the
   two addresses. Needs Google Chrome, ImageMagick, ffmpeg and a global `playwright`. */
import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"

const require = createRequire(`${execSync("npm root -g").toString().trim()}/`)
const { chromium } = require("playwright")

export const DEMO = process.env.DEMO ?? "/dev/shm/daedalus-demo"
export const SERVER = process.env.SERVER ?? "http://127.0.0.1:4197"
const CLIENT = process.env.CLIENT ?? "http://localhost:4199"
export const ids = JSON.parse(readFileSync(`${DEMO}/ids.json`, "utf8"))
const { token } = JSON.parse(readFileSync(`${DEMO}/data/config.json`, "utf8"))

export async function api(method, path, body) {
  const response = await fetch(SERVER + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}

// Headless Chrome has no WebGPU that can be photographed, so the client falls back to WebGL.
export const launch = () => chromium.launch({ channel: "chrome", headless: true, args: ["--no-sandbox", "--disable-features=WebGPU", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] })

const server = { id: "demo", name: "studio", url: SERVER, token }
export const PREFS = { showConfigNotices: false, switchHint: false, notify: false, showSuggestions: false }
export async function open(browser, { mode = "dark", phone = false, scale = 2, width = 1200, height = 750, prefs = {}, path = "/" } = {}) {
  const size = phone ? { width: 390, height: 844 } : { width, height }
  const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: phone ? 3 : scale, isMobile: phone, hasTouch: phone, colorScheme: mode })
  await ctx.addInitScript(([p, server]) => {
    localStorage.setItem("daedalus.prefs", JSON.stringify(p))
    localStorage.setItem("daedalus.servers", JSON.stringify({ servers: [server], activeId: server.id }))
    // The page's own clock and timers. They run as usual until __hold stops them; then __at moves them on.
    const now = performance.now.bind(performance), date = Date.now, frame = requestAnimationFrame
    const born = date() - now()
    let held = null, from = 0, next = 1e9
    const due = new Map()
    const time = () => held ?? now()
    window.__hold = () => void (from = held = now())
    window.__at = (ms) => {
      held = from + ms
      for (const [id, timer] of [...due]) {
        if (timer.at > held || !due.has(id)) continue
        if (timer.every === undefined) due.delete(id)
        else timer.at = held + timer.every
        timer.run()
      }
      return new Promise((drawn) => frame(drawn))
    }
    performance.now = time
    const Real = Date; window.Date = class extends Real { constructor(...a) { a.length ? super(...a) : super(born + time()) } static now() { return Math.floor(born + time()) } }
    for (const [set, clear, repeats] of [["setTimeout", "clearTimeout", false], ["setInterval", "clearInterval", true]]) {
      const [start, stop] = [window[set].bind(window), window[clear].bind(window)]
      window[set] = (f, ms = 0, ...a) => {
        if (held === null) return start(f, ms, ...a)
        due.set(++next, { at: held + ms, every: repeats ? ms : undefined, run: () => f(...a) })
        return next
      }
      window[clear] = (id) => (due.delete(id) ? undefined : stop(id))
    }
    window.requestAnimationFrame = (f) => frame(() => f(time()))
  }, [{ ...PREFS, showTimestamps: !phone, ...prefs }, server])
  const page = await ctx.newPage()
  // The room a phone keeps for its status bar and its gesture bar, which src/components/phone.tsx draws.
  if (phone) await (await ctx.newCDPSession(page)).send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 40, bottom: 18 } })
  page.on("pageerror", (e) => console.log("ERR", e.message.slice(0, 200)))
  await page.goto(CLIENT + path)
  return page
}
