// Takes screenshots of real websites in a real Chrome window, on the virtual screen clicks.sh starts, and writes
// down where the right answer to each request is. The requests are fixed here, before any model sees them.
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { setTimeout as sleep } from "node:timers/promises"

const puppeteer = createRequire(process.env.MODULES_FROM)("puppeteer-core")
const { WORK } = process.env

const PAGES = {
  wikipedia: "https://en.wikipedia.org/wiki/Cairo",
  "wikipedia-arabic": "https://ar.wikipedia.org/wiki/%D8%A7%D9%84%D9%82%D8%A7%D9%87%D8%B1%D8%A9",
  github: "https://github.com/python/cpython",
  "hacker-news": "https://news.ycombinator.com",
  mdn: "https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/dialog",
  excalidraw: "https://excalidraw.com",
  vscode: "https://vscode.dev",
  photopea: "https://www.photopea.com",
  bbc: "https://www.bbc.com/news",
  duckduckgo: "https://duckduckgo.com/?q=pyramids+of+giza+tickets",
  desmos: "https://www.desmos.com/scientific",
  youtube: "https://www.youtube.com/results?search_query=um+kulthum",
  "python-docs": "https://docs.python.org/3/library/asyncio.html",
}

// `find` runs in the page and returns every element that would be a right click.
const TASKS = [
  ["wikipedia", "open the edit history of this article", () => named(/^View history$/)],
  ["wikipedia", "switch this page to dark mode", () => named(/^Dark$/, "label").flatMap((l) => [l, l.control])],
  ["wikipedia-arabic", "افتح صفحة النقاش", () => named(/^نقاش$/)],
  ["wikipedia-arabic", "روح لقسم الاقتصاد", () => named(/^الاقتصاد$/)],
  ["github", "show me the pull requests", () => named(/^Pull requests/, "a")],
  ["github", "I want to download this project, open the menu for that", () => named(/^Code$/, "button")],
  ["hacker-news", "open the comments of the third story", () => [named(/^\d+\scomments?$/, "a")[2]]],
  ["mdn", "jump to the part about browser compatibility", () => named(/^Browser compatibility$/)],
  ["excalidraw", "pick the arrow tool", () => named(/^Arrow$/)],
  ["excalidraw", "give me the eraser", () => named(/^Eraser$/)],
  ["vscode", "click the extensions icon", () => named(/^Extensions/)],
  ["vscode", "close the banner at the top", () => named(/^Close Banner$/)],
  // "Click", because Freefall takes "open the Filter menu" for the name of an app and never asks the model.
  ["photopea", "click the Filter menu", () => named(/^Filter$/)],
  ["bbc", "show me the news from the Middle East", () => named(/^Middle East$/)],
  ["duckduckgo", "click the second result", () => [...document.querySelectorAll("article")][1].querySelectorAll("a[data-testid^=result]")],
  ["desmos", "press the square root key", () => named(/^Square Root$/)],
  ["youtube", "let me search by voice", () => named(/^Search with your voice$/)],
  ["python-docs", "open the page about queues", () => named(/^queues$/)],
  // Only for trying the test out; not counted.
  ["desmos", "press the number 8", () => named(/^8$/), "trial"],
  ["hacker-news", "go to the jobs page", () => named(/^jobs$/), "trial"],
]

const CLICKABLE = "a,button,input,select,textarea,summary,label,[role=button],[role=tab],[role=menuitem],[role=link],[tabindex='0']"
const helpers = (clickable) => {
  const top = outerHeight - innerHeight
  const label = (e) => (e.getAttribute("aria-label") || e.innerText || e.title || e.placeholder || "").trim().replace(/\s+/g, " ")
  window.named = (name, selector = clickable) => [...document.querySelectorAll(selector)].filter((e) => name.test(label(e)))
  // On the screen, and not covered by something else. The browser's own bars are above the page.
  window.boxes = (e) =>
    [...e.getClientRects()].flatMap((r) => {
      const [x, y] = [r.x + r.width / 2, r.y + r.height / 2]
      const hit = r.width > 3 && r.height > 3 && document.elementFromPoint(x, y)
      return hit && (e.contains(hit) || hit.contains(e)) ? [[r.x, r.y + top, r.width, r.height].map(Math.round)] : []
    })
  window.everything = () => [...document.querySelectorAll(clickable)].flatMap((e) => boxes(e).map((box) => [label(e).slice(0, 60), ...box]))
}
const SHOOT = `
import sys, mss
from PIL import Image
with mss.MSS() as screen:
    shot = screen.grab(screen.monitors[0])
image = Image.frombytes("RGB", shot.size, shot.rgb)
image.save(sys.argv[1] + "-1920.jpg", quality=70)
image.resize((1280, 720), Image.LANCZOS).save(sys.argv[1] + "-1280.jpg", quality=70)
`

mkdirSync(`${WORK}/shots`, { recursive: true })
const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: false,
  defaultViewport: null,
  ignoreDefaultArgs: ["--enable-automation"],
  args: ["--no-sandbox", "--test-type", "--disable-gpu", "--ozone-platform=x11", "--window-position=0,0"]
    .concat(["--window-size=1920,1080", "--no-first-run", "--lang=en-US", "--user-data-dir=/tmp/chrome"]),
})
const [page] = await browser.pages()
const tasks = []
const maps = {}
for (const [name, url] of Object.entries(PAGES)) {
  await page.goto(url, { waitUntil: "networkidle2", timeout: 25_000 }).catch(() => {})
  await sleep(2500)
  await page.evaluate(helpers, CLICKABLE)
  if (name === "photopea") {
    await page.evaluate(() => named(/^Start using/)[0].click())
    await sleep(9000)
  }
  const shot = spawnSync(`${WORK}/venv/bin/python`, ["-c", SHOOT, `${WORK}/shots/${name}`], { encoding: "utf8" })
  if (shot.status) throw new Error(shot.stderr)
  maps[name] = await page.evaluate(() => everything())
  for (const [where, ask, find, trial] of TASKS) {
    if (where !== name) continue
    const right = await page.evaluate(`[...(${find})()].flatMap(boxes)`)
    console.log(`${name}: "${ask}" -> ${right.map((b) => b.join(",")).join(" or ") || "NOT ON THE SCREEN"}`)
    if (!right.length) throw new Error("a request has no right answer")
    tasks.push({ page: name, ask, right, trial: !!trial })
  }
}
await browser.close()
writeFileSync(`${WORK}/shots.json`, JSON.stringify({ tasks: TASKS.map(([p, a]) => tasks.find((t) => t.page === p && t.ask === a)), maps }))
