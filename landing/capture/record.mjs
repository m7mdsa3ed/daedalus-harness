/* Records the live scenes the videos are cut from, into ../video/public (VIDEO_PUBLIC for another folder).
   The page's clock is stepped by exactly one frame, 1/120 s, for each picture taken, so what moves moves
   evenly however long a picture takes; the demo agent keeps the same clock. `thread` and `pocket` show the
   inbox or the sidebar, so nothing else may record beside them. See lib.mjs for what has to run.
   Usage: node record.mjs <thread|pocket|workflow|answer|changes> <light|dark> */
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { api, DEMO, ids, launch, open } from "./lib.mjs"
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"; import { execFileSync } from "node:child_process"
const FPS = 120, [name, mode] = process.argv.slice(2)
const here = dirname(fileURLToPath(import.meta.url))
const agent = join(here, "demo-agent.mjs")
const out = process.env.VIDEO_PUBLIC ?? join(here, "../video/public")
mkdirSync(out, { recursive: true })
for (const row of await api("GET", "/api/agents")) await api("PUT", `/api/agents/${row.id}`, { name: row.name, icon: row.icon, install: row.install, command: process.execPath, args: [agent, row.id, `clock=${DEMO}`], env: {} })
const git = (...a) => execFileSync("git", ["-c", "user.name=Mona Adel", "-c", "user.email=mona@example.com", ...a], { cwd: `${DEMO}/work/storefront` })
const create = async (agentId, project, title, text, extra) => (await api("POST", "/api/sessions", { profileId: `default:${agentId}`, agentId, projectId: ids.project[project], title, prompt: { text }, suggestKinds: [], ...extra })).id
for (const id of Object.values(ids.project)) await api("PATCH", `/api/projects/${id}/defaults`, { agentId: "claude-code", profileId: "default:claude-code" })
// What an earlier take left behind.
for (const x of await api("GET", "/api/sessions").then((j) => j.sessions ?? j)) if (/^(People get|Login ends|Rewrite the install)/.test(x.title)) await api("DELETE", `/api/sessions/${x.id}`)
await api("DELETE", "/api/notifications")
const agents = async () => [(await api("GET", "/api/mcp-servers")).find((s) => JSON.stringify(s).includes("agents"))?.id].filter(Boolean)
const b = await launch(); const made = []; const marks = []
let shot = 0; const waiting = []
const clock = `${DEMO}/clock-${name === "answer" ? "daedalus" : "claude-code"}`
if (name !== "changes") writeFileSync(clock, "0")
const mark = (kind, x, y) => marks.push({ kind, t: +(shot / FPS).toFixed(3), x, y })
/** Resolves once this much of the recording has been taken. */
const wait = (_, ms) => new Promise((done) => waiting.push([shot + Math.round((ms / 1000) * FPS), done]))
async function film(p, act) {
  const dir = `${DEMO}/frames-${name}-${mode}`; rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
  const cdp = await p.context().newCDPSession(p)
  const clip = { x: 0, y: 0, ...p.viewportSize(), scale: p.viewportSize().width < 500 ? 3 : 2 }
  await p.evaluate(() => window.__hold())
  let on = true
  const roll = (async () => {
    for (; on; shot++) {
      // Swapped in whole, because the agent reads it at any moment.
      if (name !== "changes") { writeFileSync(`${clock}.next`, String((shot * 1000) / FPS)); renameSync(`${clock}.next`, clock) }
      await p.evaluate((ms) => window.__at(ms), (shot * 1000) / FPS)
      const { data } = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 93, optimizeForSpeed: true, clip })
      writeFileSync(`${dir}/${String(shot).padStart(5, "0")}.jpg`, Buffer.from(data, "base64"))
      for (let n = waiting.length; n--; ) if (waiting[n][0] <= shot) waiting.splice(n, 1)[0][1]()
    }
  })()
  await act(p); on = false; await roll
  writeFileSync(`${out}/${name}-${mode}.json`, JSON.stringify(marks))
  execFileSync("ffmpeg", ["-v", "error", "-y", "-framerate", String(FPS), "-i", `${dir}/%05d.jpg`, "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-c:v", "libx264", "-crf", "10", "-preset", "veryfast", "-g", "30", `${out}/${name}-${mode}.mp4`])
  console.log(name, mode, `${(shot / FPS).toFixed(1)}s, ${shot} frames`)
  rmSync(dir, { recursive: true })
}
/** Notes when the agent asks for something. */
const asks = (async () => { while (!(await api("GET", "/api/pending")).length) await new Promise((done) => setTimeout(done, 150)); mark("ask") })
const type = async (p, text) => { for (const c of text) { await p.keyboard.type(c); await wait(p, 16) } }
const SCENES = {
  pocket: async () => {
    const p = await open(b, { mode, phone: true, path: "/notifications" }); await p.waitForTimeout(9000)
    await film(p, async () => {
      await wait(p, 100); made.push(await create("claude-code", "storefront", "Login ends after a week", "People get logged out after a week even with “Keep me signed in”. Find out why and fix it.", { worktree: true }))
      await asks(); await wait(p, 1000); mark("tap", 59, 397); await wait(p, 100); await p.touchscreen.tap(59, 397); await wait(p, 2200) })
  },
  thread: async () => {
    git("reset", "-q", "--hard"); const p = await open(b, { mode, prefs: { sidebarOpen: true } }); await p.waitForTimeout(14000)
    await p.mouse.click(600, 262); await p.waitForTimeout(1500); await p.keyboard.type("x"); await p.waitForTimeout(500); await p.keyboard.press("Backspace"); await p.waitForTimeout(500)
    await film(p, async () => {
      await wait(p, 250); await type(p, "People get logged out after a week even with “Keep me signed in”. Find out why and fix it."); await wait(p, 200); mark("send"); await p.keyboard.press("Enter")
      await asks(); await wait(p, 1000); mark("click", 440, 565); await wait(p, 80); await p.keyboard.press("Enter"); await wait(p, 2400) })
  },
  workflow: async () => {
    const id = await create("claude-code", "api", "Audit the API", "Check every API route for missing permission checks.", { mcpServerIds: await agents() }); made.push(id); const p = await open(b, { mode, path: "/t/" + id, prefs: { sidebarOpen: false } }); await p.waitForTimeout(6000)
    await film(p, async () => { await wait(p, 8500) })
  },
  answer: async () => {
    const id = await create("daedalus", "storefront", "Where the build time goes", "Where does the build time go? It takes almost four minutes."); made.push(id); const p = await open(b, { mode, phone: true, path: "/t/" + id }); await p.waitForTimeout(5000)
    await film(p, async () => { await wait(p, 5500) })
  },
  changes: async () => {
    git("reset", "-q"); const p = await open(b, { mode, path: `/changes/${ids.project.storefront}`, prefs: { sidebarOpen: false } }); await p.waitForTimeout(9000)
    await film(p, async () => { await wait(p, 700); mark("click", 1128, 171); await wait(p, 80); await p.mouse.click(1128, 171); await wait(p, 2700) })
  },
}
await SCENES[name](); await b.close()
for (const id of made) await api("DELETE", `/api/sessions/${id}`).catch((e) => console.log("keep", e.message.slice(0, 80)))
