/* Spike: tabs as WebContentsViews in one window, exposed to CDP clients as a
   browser of N pages over webContents.debugger. No debugging port. */
const { app, BaseWindow, WebContentsView, session } = require("electron")
const http = require("node:http")
const { WebSocketServer } = require("/tmp/wcv-spike/node_modules/ws")

const PORT = Number(process.env.SHIM_PORT || 9400)
const CTX = "DAEDALUS-CTX"
let win
const tabs = new Map() // targetId -> { view, wc, sessionId, attached }
let seq = 0
const part = () => session.fromPartition("persist:daedalus-browser-spike")

function layout() {
  const [w, h] = win.getContentSize()
  const list = [...tabs.values()]
  const n = Math.max(list.length, 1)
  list.forEach((t, i) => t.view.setBounds({ x: Math.floor((i * w) / n), y: 0, width: Math.floor(w / n), height: h }))
}

function info(t) {
  return {
    targetId: t.id, type: "page", title: t.wc.getTitle(), url: t.wc.getURL() || "about:blank",
    attached: t.attached, canAccessOpener: false, browserContextId: CTX, ...(t.openerId ? { openerId: t.openerId } : {}),
  }
}

/* One CDP client connection (the relay). */
class Conn {
  constructor(ws) {
    this.ws = ws; this.discover = false; this.autoAttach = false; this.reservedSeq = 1e9
    this.byFlat = new Map() // our sessionId -> tab
    ws.on("message", (raw) => this.onMessage(JSON.parse(raw.toString())))
    ws.on("close", () => { conns.delete(this); for (const t of tabs.values()) this.detachTab(t, false) })
  }
  send(m) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(m)) }
  emitTarget(method, params) { this.send({ method, params }) }
  attachTab(t, waiting = false) {
    if (t.sessions.has(this)) return t.sessions.get(this)
    const sid = `S-${t.id}-${++seq}`
    t.sessions.set(this, sid); this.byFlat.set(sid, t); t.attached = true
    if (!t.wc.debugger.isAttached()) t.wc.debugger.attach("1.3")
    this.send({ method: "Target.attachedToTarget", params: { sessionId: sid, targetInfo: info(t), waitingForDebugger: waiting } })
    return sid
  }
  detachTab(t, notify = true) {
    const sid = t.sessions.get(this); if (!sid) return
    t.sessions.delete(this); this.byFlat.delete(sid); t.attached = t.sessions.size > 0
    if (notify) this.send({ method: "Target.detachedFromTarget", params: { sessionId: sid, targetId: t.id } })
  }
  async onMessage(m) {
    const reply = (result) => this.send({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })
    const fail = (message) => this.send({ id: m.id, error: { code: -32000, message }, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })
    try {
      // A flat session: either a tab's own session, or a child (iframe/worker) the guest debugger made.
      if (m.sessionId) {
        const t = this.byFlat.get(m.sessionId) ?? [...tabs.values()].find((x) => x.children.has(m.sessionId))
        if (!t) return fail(`No session with given id`)
        const child = this.byFlat.has(m.sessionId) ? undefined : m.sessionId
        const local = sessionScoped[m.method]
        if (local && !child) return reply(await local(t, m.params || {}, this))
        const result = await t.wc.debugger.sendCommand(m.method, m.params || {}, child)
        return reply(result)
      }
      const fn = browserLevel[m.method]
      if (!fn) return fail(`'${m.method}' wasn't found`)
      reply(await fn(m.params || {}, this))
    } catch (e) { fail(String(e.message || e)) }
  }
}
const conns = new Set()

/* Session-scoped methods Chrome answers at the browser layer, not the page. */
const sessionScoped = {
  "Target.setAutoAttach": () => ({}), // children come through the guest debugger's own events
  "Runtime.runIfWaitingForDebugger": (t) => t.wc.debugger.sendCommand("Runtime.runIfWaitingForDebugger").catch(() => ({})),
  "Browser.getWindowForTarget": () => ({ windowId: 1, bounds: { left: 0, top: 0, width: win.getContentSize()[0], height: win.getContentSize()[1], windowState: "normal" } }),
  "Browser.setContentsSize": () => ({}),
  "Target.getTargetInfo": (t) => ({ targetInfo: info(t) }),
}

const browserLevel = {
  "Browser.getVersion": () => ({ protocolVersion: "1.3", product: `Chrome/${process.versions.chrome}`, revision: "", userAgent: part().getUserAgent(), jsVersion: process.versions.v8 }),
  "Browser.getWindowBounds": () => ({ bounds: { left: 0, top: 0, width: win.getContentSize()[0], height: win.getContentSize()[1], windowState: "normal" } }),
  "Browser.getWindowForTarget": () => ({ windowId: 1, bounds: { left: 0, top: 0, width: win.getContentSize()[0], height: win.getContentSize()[1], windowState: "normal" } }),
  "Browser.setWindowBounds": () => ({}),
  "Browser.setDownloadBehavior": () => ({}),
  "Target.getBrowserContexts": () => ({ browserContextIds: [] }),
  "Target.setDiscoverTargets": ({ discover }, c) => {
    c.discover = !!discover
    if (discover) for (const t of tabs.values()) c.emitTarget("Target.targetCreated", { targetInfo: info(t) })
    return {}
  },
  "Target.setAutoAttach": ({ autoAttach, waitForDebuggerOnStart }, c) => {
    c.autoAttach = !!autoAttach
    if (autoAttach) for (const t of tabs.values()) c.attachTab(t, false)
    return {}
  },
  "Target.getTargets": () => ({ targetInfos: [...tabs.values()].map(info) }),
  "Target.getTargetInfo": ({ targetId }) => {
    const t = tabs.get(targetId)
    return { targetInfo: t ? info(t) : { targetId: "browser", type: "browser", title: "", url: "", attached: true, canAccessOpener: false } }
  },
  "Target.attachToTarget": ({ targetId }, c) => { const t = tabs.get(targetId); if (!t) throw new Error("No target with given id found"); return { sessionId: c.attachTab(t) } },
  "Target.detachFromTarget": ({ sessionId }, c) => { const t = c.byFlat.get(sessionId); if (t) c.detachTab(t); return {} },
  "Target.createTarget": async ({ url }) => { const t = await newTab(url || "about:blank"); return { targetId: t.id } },
  "Target.closeTarget": ({ targetId }) => { const t = tabs.get(targetId); if (!t) return { success: false }; closeTab(t); return { success: true } },
  "Target.activateTarget": () => ({}),
  "Target.getDevToolsTarget": () => ({}),
  "Target.createBrowserContext": () => { throw new Error("Not supported") },
}

async function newTab(url, openerId) {
  const view = new WebContentsView({ webPreferences: { session: part(), sandbox: true, contextIsolation: true, backgroundThrottling: process.env.THROTTLE !== "0" } })
  const wc = view.webContents
  const id = `T${(++seq).toString().padStart(6, "0")}${Math.random().toString(16).slice(2, 10)}`.toUpperCase()
  const t = { id, view, wc, sessions: new Map(), children: new Set(), attached: false, openerId }
  tabs.set(id, t)
  win.contentView.addChildView(view); layout()
  wc.setWindowOpenHandler(({ url }) => { newTab(url, id); return { action: "deny" } })
  wc.debugger.attach("1.3")
  wc.debugger.on("message", (_e, method, params, sessionId) => {
    // Child sessions (iframes/workers) the guest auto-attached: remember them so commands route back.
    if (method === "Target.attachedToTarget" && params?.sessionId) t.children.add(params.sessionId)
    if (method === "Target.detachedFromTarget" && params?.sessionId) t.children.delete(params.sessionId)
    for (const [c, sid] of t.sessions) c.send({ method, params, sessionId: sessionId || sid })
  })
  wc.debugger.on("detach", (_e, reason) => console.log("debugger detached", id, reason))
  const changed = () => { for (const c of conns) if (c.discover) c.emitTarget("Target.targetInfoChanged", { targetInfo: info(t) }) }
  wc.on("did-navigate", changed); wc.on("page-title-updated", changed); wc.on("did-navigate-in-page", changed)
  for (const c of conns) {
    if (c.discover) c.emitTarget("Target.targetCreated", { targetInfo: info(t) })
    if (c.autoAttach) c.attachTab(t, false)
  }
  await wc.loadURL(url).catch(() => {})
  return t
}

function closeTab(t) {
  for (const [c, sid] of [...t.sessions]) { c.send({ method: "Target.detachedFromTarget", params: { sessionId: sid, targetId: t.id } }); c.byFlat.delete(sid) }
  t.sessions.clear(); tabs.delete(t.id)
  win.contentView.removeChildView(t.view); t.wc.close(); layout()
  for (const c of conns) if (c.discover) c.emitTarget("Target.targetDestroyed", { targetId: t.id })
}

/* The overlay check: main draws a ring on tab 1 through its own debugger call
   (not a client's), then samples the pixel under it. */
async function overlayCheck() {
  const t = [...tabs.values()].find((x) => x.wc.getURL().startsWith("data:text/html,%3Ctitle%3Eform") || x.wc.getTitle().startsWith("clicked") || x.wc.getTitle() === "form") ?? [...tabs.values()].pop()
  await t.wc.debugger.sendCommand("DOM.enable")
  await t.wc.debugger.sendCommand("Overlay.enable")
  await t.wc.debugger.sendCommand("Overlay.highlightRect", { x: 5, y: 5, width: 60, height: 60, color: { r: 255, g: 0, b: 0, a: 1 } })
  await new Promise((r) => setTimeout(r, 300))
  const shot = await t.wc.debugger.sendCommand("Page.captureScreenshot", { format: "png", clip: { x: 30, y: 30, width: 1, height: 1, scale: 1 } })
  const img = require("electron").nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"))
  const bmp = img.toBitmap() // BGRA
  await t.wc.debugger.sendCommand("Overlay.hideHighlight")
  return { b: bmp[0], g: bmp[1], r: bmp[2], red: bmp[2] > 200 && bmp[1] < 60, title: t.wc.getTitle() }
}

app.whenReady().then(async () => {
  win = new BaseWindow({ width: 1280, height: 800, show: true })
  await newTab("about:blank")
  const server = http.createServer(async (req, res) => {
    if (req.url === "/raf") {
      const out = []
      for (const t of tabs.values()) {
        const r = await t.wc.executeJavaScript("new Promise(r => { const t0 = performance.now(); requestAnimationFrame(() => r('raf ' + Math.round(performance.now() - t0) + 'ms vis=' + document.visibilityState)); setTimeout(() => r('NO raf in 1s vis=' + document.visibilityState), 1000) })").catch((e) => "err " + e.message)
        out.push({ id: t.id.slice(0, 8), url: t.wc.getURL().slice(0, 30), bounds: t.view.getBounds(), r, painting: t.wc.isPainting?.(), throttling: t.wc.getBackgroundThrottling() })
      }
      res.end(JSON.stringify(out)); return
    }
    if (req.url === "/overlay") { try { res.end(JSON.stringify(await overlayCheck())) } catch (e) { res.end(JSON.stringify({ error: e.message })) } return }
    res.end("{}")
  })
  const wss = new WebSocketServer({ server, perMessageDeflate: false })
  wss.on("connection", (ws) => conns.add(new Conn(ws)))
  server.listen(PORT, "127.0.0.1", () => console.log("shim up", PORT, process.versions.electron, process.versions.chrome))
})
app.on("window-all-closed", (e) => e.preventDefault())
