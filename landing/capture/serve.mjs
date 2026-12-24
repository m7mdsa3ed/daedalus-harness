/* Serves a built client and lets a script steer every app that has it open, so
   the desktop app and the phone are driven the same way. Loopback only.
   Usage: node serve.mjs <dist dir> <port>
   POST /__do/<desktop|android> runs the JavaScript in the body there and answers its result. */
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { extname, join, normalize } from "node:path"

const [dist, port] = process.argv.slice(2)
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
}
const waiting = new Map()
const results = new Map()
let next = 1

/* Hidden in the pictures: the build's hash, the plan quota read from this
   machine's own login, and the row saying the demo has no classifier model. */
const REMOTE = `<style>
  [aria-label^="Latest commit"], [aria-label="Plan usage"] { display: none !important }
</style>
<script>
new MutationObserver(() => {
  for (const row of document.querySelectorAll("div.justify-center"))
    if (!row.hidden && row.childElementCount === 1 && /no decision model is available/.test(row.textContent) && row.textContent.length < 200) row.style.display = "none"
}).observe(document, { childList: true, subtree: true })
;(async () => {
  const device = /Android/.test(navigator.userAgent) ? "android" : "desktop"
  for (;;) {
    try {
      const response = await fetch("/__next/" + device)
      if (response.status === 204) continue
      const { id, code } = await response.json()
      let value
      try { value = await (0, eval)("(async () => {" + code + "})()") } catch (error) { value = "ERR " + error.message }
      await fetch("/__result/" + id, { method: "POST", body: JSON.stringify(value ?? null) })
    } catch { await new Promise((done) => setTimeout(done, 500)) }
  }
})()
</script>`

const readBody = async (request) => {
  let text = ""
  for await (const chunk of request) text += chunk
  return text
}

createServer(async (request, response) => {
  const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname)
  const [, verb, name] = path.split("/")
  if (verb === "__next") {
    waiting.get(name)?.writeHead(204).end()
    waiting.set(name, response)
    response.on("close", () => waiting.get(name) === response && waiting.delete(name))
    return
  }
  if (verb === "__result") {
    results.get(name)?.end(await readBody(request))
    results.delete(name)
    return response.end()
  }
  if (verb === "__do") {
    const code = await readBody(request)
    for (let tries = 0; !waiting.has(name) && tries < 60; tries++) await new Promise((done) => setTimeout(done, 250))
    const app = waiting.get(name)
    if (!app) return response.writeHead(504).end(`no ${name} is open`)
    waiting.delete(name)
    const id = String(next++)
    results.set(id, response)
    return app.end(JSON.stringify({ id, code }))
  }
  const file = join(dist, normalize(path))
  // No service worker: a cached shell would lose the remote.
  if (path === "/sw.js") return response.writeHead(404).end()
  if (path !== "/" && existsSync(file) && statSync(file).isFile()) {
    response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" })
    return createReadStream(file).pipe(response)
  }
  response.writeHead(200, { "content-type": "text/html" })
  response.end(readFileSync(join(dist, "index.html"), "utf8").replace("<head>", () => `<head>${REMOTE}`))
}).listen(Number(port), "127.0.0.1")
