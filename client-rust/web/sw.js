/*
 * The app's own files, so an installed copy opens offline. Trunk names the wasm and its glue by
 * their hash, so those never change under a name and are served from the cache; the page is asked
 * for first and only falls back. The harness server is another origin and is never touched.
 *
 * An open page asks now and then whether there is a newer build (`updates` in `src/web.rs`). It is
 * brought in beside the one that is running, and takes its place once all of it is here.
 */
const CACHE = "daedalus-rust-1"
const HASHED = /^\/[^/]+-[0-9a-f]{12,16}(_bg)?\.(js|wasm)$/
// The hash in this folder's name is the crate's, not the files': another build has other words under
// the same names.
const SNIPPET = /^\/snippets\//

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE)
      await cache.addAll(["/manifest.webmanifest", "/logo.svg", "/icon-192.png"])
      await keep(await newest())
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key.startsWith("daedalus-rust-") && key !== CACHE) await caches.delete(key)
      await self.clients.claim()
    })(),
  )
})

self.addEventListener("fetch", (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== "GET" || url.origin !== location.origin) return
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE)
        try {
          const page = await fetch(request)
          if (page.ok) await prune(cache, page.clone())
          return page
        } catch {
          return (await cache.match("/")) ?? Response.error()
        }
      })(),
    )
    return
  }
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE)
      const held = await cache.match(request)
      if (held && HASHED.test(url.pathname)) return held
      try {
        const answer = await fetch(request, SNIPPET.test(url.pathname) ? { cache: "no-cache" } : {})
        // Kept while it is read, not before: the splash counts it as it comes.
        if (answer.ok) event.waitUntil(cache.put(request, answer.clone()).catch(() => {}))
        return answer
      } catch (error) {
        if (held) return held
        throw error
      }
    })(),
  )
})

/** A page naming a new build replaces the old one, and the old build's files go with it. */
async function prune(cache, page) {
  const html = await page.clone().text()
  await cache.put("/", page)
  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname
    if ((HASHED.test(path) || SNIPPET.test(path)) && !html.includes(path)) await cache.delete(request)
  }
}

async function newest() {
  const page = await fetch("/", { cache: "no-store" })
  if (!page.ok) throw new Error(`The page answered ${page.status}`)
  return page.text()
}

/** The files a page names, each with the hash of what has to be in it. */
function named(html) {
  const read = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1]
  return [...html.matchAll(/<link\s[^>]*>/g)]
    .map(([tag]) => ({ path: read(tag, "href"), integrity: read(tag, "integrity") }))
    .filter((file) => file.path && file.integrity)
}

/** Bring in everything a page needs, and only then the page. Cut short, what was here still opens. */
async function keep(html) {
  const cache = await caches.open(CACHE)
  const last = []
  for (const { path, integrity } of named(html)) {
    const hashed = HASHED.test(path)
    if (hashed && (await cache.match(path))) continue
    const answer = await fetch(path, { integrity, cache: hashed ? "default" : "no-cache" })
    if (!answer.ok) throw new Error(`${path} answered ${answer.status}`)
    // One that shares its name with the running build's waits until the rest is here.
    if (hashed) await cache.put(path, answer)
    else last.push([path, answer])
  }
  for (const [path, answer] of last) await cache.put(path, answer)
  await prune(cache, new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }))
}

/** Two tabs asking at once are one download. */
let keeping

/** The build that is ready to take over from a page made of `own`, or nothing when that is the newest. */
async function update(own) {
  const html = await newest()
  const hashes = named(html).map((file) => file.integrity)
  if (hashes.every((hash) => own.includes(hash))) return
  keeping ??= keep(html).finally(() => (keeping = undefined))
  await keeping
  return hashes.sort().join()
}

self.addEventListener("message", (event) => {
  if (event.data?.type !== "update") return
  const [port] = event.ports
  // Offline, or in the middle of a deploy: the page asks again.
  event.waitUntil(update(event.data.own).then((build) => port.postMessage(build), () => port.postMessage(undefined)))
})

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  event.waitUntil(
    self.clients.matchAll({ type: "window" }).then((open) => (open[0] ? open[0].focus() : self.clients.openWindow("/"))),
  )
})
