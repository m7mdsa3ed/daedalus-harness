/* Serves a built web client on loopback, without its service worker, for shots.mjs and record.mjs.
   Usage: node serve.mjs <dist dir> <port> */
import { existsSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { extname, join, normalize } from "node:path"

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".wasm": "application/wasm", ".ttf": "font/ttf", ".webmanifest": "application/manifest+json" }
const [root, port] = process.argv.slice(2)

createServer((request, response) => {
  const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname)
  if (path === "/sw.js") return response.writeHead(404).end()
  let file = join(root, normalize(path))
  if (!existsSync(file) || !statSync(file).isFile()) file = join(root, "index.html")
  response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" })
  response.end(readFileSync(file))
}).listen(Number(port), "127.0.0.1")
