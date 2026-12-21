/* ── The desktop browser ──
   The native backend of docs/plans/browser-devtools.md: while a project's
   Browser panel is open in this app, its tabs are WebContentsViews laid over
   the panel's rectangle — real Chromium, rendering locally, no stream — and
   this app claims the project on the server (`/browser-host`), so an agent's
   chrome-devtools-mcp, which always dials the server's `/cdp` relay, is routed
   here and drives these same views (`cdp-browser.cjs`).

   One host per project, opened when the first panel for it mounts and closed
   when the last one goes. Each project gets its own persistent session
   partition: cookies and storage stay on this computer and never touch the
   app's own session, where the bearer token lives. Tabs are sandboxed, with
   no preload and no node.

   The renderer drives it over IPC (preload's `desktop.browser`):
     browser:open {projectId, serverUrl, token}  → {tabs, front}
     browser:close {projectId}
     browser:bounds {projectId, rect|null}        where the panel is; null hides
     browser:navigate {projectId, action, url?}   url | back | forward | reload | stop
     browser:tab {projectId, action, tabId?, url?} new | select | close
     browser:occlude {projectId, on}              a menu or dialog covers the panel
     browser:devtools {projectId}
   and hears back on `browser:state` {projectId, tabs, front, activity, claim}. */
const { BrowserWindow, WebContentsView, session, shell, Menu } = require("electron")
const { WebSocket } = require("ws")
const { CdpConnection } = require("./cdp-browser.cjs")

/** projectId → Host */
const hosts = new Map()
let tabSeq = 0

function partitionFor(projectId) {
  return session.fromPartition(`persist:daedalus-browser-${projectId.replace(/[^A-Za-z0-9_-]/g, "_")}`)
}

/** A URL a tab may load: http(s), about:blank, data/blob for pages that use them. */
function safeUrl(url) {
  try {
    const parsed = new URL(url)
    return ["http:", "https:", "about:", "data:", "blob:"].includes(parsed.protocol) ? parsed.toString() : null
  } catch {
    return null
  }
}

class Host {
  constructor({ projectId, serverUrl, token, window, onState }) {
    this.projectId = projectId
    this.serverUrl = serverUrl
    this.token = token
    this.window = window
    this.onState = onState
    this.session = partitionFor(projectId)
    /** id → tab, in strip order */
    this.tabs = new Map()
    this.front = null
    this.rect = null
    this.occluded = false
    this.still = null
    /** relay client id → CdpConnection */
    this.clients = new Map()
    this.activity = {}
    this.claim = "connecting"
    /** Threads mid-turn on the server's browser that a waiting claim is behind. */
    this.waitingOn = []
    this.ws = null
    this.retry = null
    this.disposed = false
    this.installSessionHandlers()
    this.connect()
  }

  // ---- the server claim ----

  connect() {
    if (this.disposed) return
    const url = new URL("/browser-host", this.serverUrl)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    url.searchParams.set("token", this.token)
    url.searchParams.set("projectId", this.projectId)
    const ws = new WebSocket(url.toString(), { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 })
    this.ws = ws
    ws.on("open", () => this.setClaim("held"))
    ws.on("message", (raw) => this.onServerFrame(raw.toString()))
    ws.on("close", (code) => {
      if (this.ws !== ws) return
      for (const conn of this.clients.values()) conn.close()
      this.clients.clear()
      if (this.disposed) return
      if (code === 4009) return this.setClaim("taken")
      if (code === 4004 || code === 4001 || code === 401) return this.setClaim("refused")
      this.setClaim("connecting")
      this.retry = setTimeout(() => this.connect(), 2000)
    })
    ws.on("error", () => {})
  }

  setClaim(claim) {
    this.claim = claim
    this.publish()
  }

  /** Take the project back after another app took it. */
  reclaim() {
    if (this.claim !== "taken" && this.claim !== "refused") return
    this.setClaim("connecting")
    this.connect()
  }

  onServerFrame(text) {
    let frame
    try {
      frame = JSON.parse(text)
    } catch {
      return
    }
    if (frame.t === "open") {
      const id = frame.id
      const conn = new CdpConnection(this.tabsApi(), (message) => this.toServer({ t: "cdp", id, data: message }))
      this.clients.set(id, conn)
    } else if (frame.t === "cdp") {
      void this.clients.get(frame.id)?.receive(frame.data)
    } else if (frame.t === "close") {
      this.clients.get(frame.id)?.close()
      this.clients.delete(frame.id)
    } else if (frame.t === "activity") {
      this.showActivity(frame.tabId, frame.activity)
    } else if (frame.t === "claim") {
      // Absolute: a server that holds the claim back until an agent's turn ends.
      this.waitingOn = frame.state === "waiting" && Array.isArray(frame.sessions) ? frame.sessions.filter((id) => typeof id === "string") : []
      this.setClaim(frame.state === "waiting" ? "waiting" : "held")
    }
  }

  /** Land a waiting claim now, moving the agent mid-turn. */
  take() {
    if (this.claim === "waiting") this.toServer({ t: "take" })
  }

  toServer(frame) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame))
  }

  // ---- the tab registry the CDP shim reads ----

  tabsApi() {
    return {
      list: () => [...this.tabs.values()].map((t) => t.cdp),
      create: async (url) => (await this.newTab(url, { openedBy: "agent" })).cdp,
      close: (id) => this.closeTab(id),
      activate: (id) => this.select(id, { quiet: true }),
      windowBounds: () => {
        const r = this.rect ?? { x: 0, y: 0, width: 1280, height: 800 }
        return { left: 0, top: 0, width: Math.round(r.width), height: Math.round(r.height) }
      },
      version: () => ({
        product: `Chrome/${process.versions.chrome}`,
        userAgent: this.session.getUserAgent(),
        jsVersion: process.versions.v8,
      }),
    }
  }

  async newTab(url, { openedBy = "user", openerId } = {}) {
    const view = new WebContentsView({
      webPreferences: { session: this.session, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    })
    const wc = view.webContents
    const id = `D${(++tabSeq).toString(16).toUpperCase().padStart(6, "0")}${Math.random().toString(16).slice(2, 10).toUpperCase()}`
    const tab = {
      id,
      view,
      wc,
      openedBy,
      loading: false,
      favicon: null,
      cdp: {
        id,
        title: () => wc.getTitle(),
        url: () => wc.getURL(),
        openerId,
        debugger: wc.debugger,
        children: new Set(),
        capture: (params) => this.capture(tab, params),
      },
    }
    this.tabs.set(id, tab)
    this.layout()

    /* A middle-click or Ctrl/Cmd+click is a background tab, as in a browser:
       it opens beside this one and leaves it in front. */
    wc.setWindowOpenHandler(({ url: target, disposition }) => {
      const safe = safeUrl(target)
      if (safe)
        void this.newTab(safe, { openedBy: "page", openerId: id }).then((t) => {
          if (disposition !== "background-tab") this.select(t.id)
        })
      return { action: "deny" }
    })
    wc.on("will-navigate", (event, target) => {
      if (!safeUrl(target)) event.preventDefault()
    })
    const changed = () => {
      for (const conn of this.clients.values()) conn.tabChanged(tab.cdp)
      this.publish()
    }
    wc.on("did-navigate", changed)
    wc.on("did-navigate-in-page", changed)
    wc.on("page-title-updated", changed)
    wc.on("page-favicon-updated", (_e, icons) => {
      tab.favicon = icons[0] ?? null
      this.publish()
    })
    wc.on("did-start-loading", () => {
      tab.loading = true
      this.publish()
    })
    wc.on("did-stop-loading", () => {
      tab.loading = false
      this.publish()
    })
    wc.on("context-menu", (_e, params) => this.contextMenu(tab, params))
    wc.on("destroyed", () => this.dropTab(id))

    wc.debugger.attach("1.3")
    wc.debugger.on("message", (_e, method, params, sessionId) => {
      if (method === "Target.attachedToTarget" && params?.sessionId) tab.cdp.children.add(params.sessionId)
      if (method === "Target.detachedFromTarget" && params?.sessionId) tab.cdp.children.delete(params.sessionId)
      for (const conn of this.clients.values()) conn.tabEvent(tab.cdp, method, params, sessionId)
    })

    for (const conn of this.clients.values()) conn.tabCreated(tab.cdp)
    if (!this.front) this.select(id)
    this.publish()
    const safe = safeUrl(url) ?? "about:blank"
    await wc.loadURL(safe).catch(() => {})
    return tab
  }

  closeTab(id) {
    const tab = this.tabs.get(id)
    if (!tab) return false
    tab.wc.close()
    this.dropTab(id)
    return true
  }

  dropTab(id) {
    const tab = this.tabs.get(id)
    if (!tab) return
    const order = [...this.tabs.keys()]
    const index = order.indexOf(id)
    this.tabs.delete(id)
    for (const conn of this.clients.values()) conn.tabClosed(tab.cdp)
    try {
      this.window.contentView.removeChildView(tab.view)
    } catch {
      /* not shown */
    }
    if (this.front === id) {
      const next = order[index + 1] ?? order[index - 1] ?? null
      this.front = next && this.tabs.has(next) ? next : null
      this.layout()
    }
    delete this.activity[id]
    this.publish()
  }

  select(id, { quiet = false } = {}) {
    if (!this.tabs.has(id)) return
    if (quiet && this.front && this.tabs.get(this.front)?.wc.isFocused()) return
    this.front = id
    this.layout()
    this.publish()
  }

  /* A screenshot of a tab that is not painting (a background tab, or the
     front one while the panel is hidden or covered): the debugger's own never
     resolves there, so it is taken from the view. Null = on screen, let
     Chrome do it (it honours clip, format and full-page). */
  async capture(tab, params = {}) {
    if (tab.view.getVisible()) return null
    const image = await tab.wc.capturePage(undefined, { stayHidden: true })
    const format = params.format === "png" ? "png" : "jpeg"
    const buffer = format === "png" ? image.toPNG() : image.toJPEG(typeof params.quality === "number" ? params.quality : 80)
    return { data: buffer.toString("base64") }
  }

  // ---- placement ----

  setBounds(rect) {
    this.rect = rect
    this.layout()
  }

  setOccluded(on) {
    if (on === this.occluded) return
    this.occluded = on
    if (!on) {
      this.still = null
      this.layout()
      this.publish()
      return
    }
    const tab = this.front && this.tabs.get(this.front)
    if (!tab) return this.layout()
    /* A still of the page stands in while harness UI is over the panel: a
       native view draws above every DOM element, so a menu would be hidden
       under it otherwise. */
    tab.wc
      .capturePage()
      .then((image) => {
        if (!this.occluded) return
        this.still = image.toDataURL()
        this.layout()
        this.publish()
      })
      .catch(() => this.layout())
  }

  /* Every tab stays a child of the window at the panel's size, and only the
     front one is visible. A view *detached* from the window has a 0x0 viewport
     and no animation frames, so puppeteer's wait for an element to be visible,
     in the viewport and still (what chrome-devtools-mcp's click and fill do)
     never passes on it — every input to a background tab timed out. A hidden
     view keeps both. With the panel hidden, the views sit at their last size. */
  layout() {
    const content = this.window.contentView
    const rect = this.rect ?? this.lastRect ?? { x: 0, y: 0, width: 1280, height: 800 }
    if (this.rect) this.lastRect = this.rect
    const bounds = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    }
    for (const tab of this.tabs.values()) {
      if (!content.children.includes(tab.view)) content.addChildView(tab.view)
      tab.view.setBounds(bounds)
      tab.view.setVisible(tab.id === this.front && !!this.rect && !this.occluded)
    }
  }

  // ---- what a browser needs that Electron does not give for free ----

  installSessionHandlers() {
    const s = this.session
    s.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    s.setPermissionCheckHandler(() => false)
    s.on("will-download", (_event, item) => {
      // The OS Downloads folder, the way a browser does it; the panel says so.
      item.once("done", (_e, state) => {
        if (state === "completed") this.notice(`Downloaded ${item.getFilename()}`)
      })
    })
  }

  contextMenu(tab, params) {
    const template = [
      { label: "Back", enabled: tab.wc.navigationHistory.canGoBack(), click: () => tab.wc.navigationHistory.goBack() },
      { label: "Reload", click: () => tab.wc.reload() },
      { type: "separator" },
      ...(params.linkURL && safeUrl(params.linkURL)
        ? [
            { label: "Open link in new tab", click: () => void this.newTab(params.linkURL).then((t) => this.select(t.id)) },
            { label: "Open link in system browser", click: () => shell.openExternal(params.linkURL) },
            { type: "separator" },
          ]
        : []),
      { role: "copy", enabled: params.editFlags.canCopy },
      { role: "paste", enabled: params.isEditable && params.editFlags.canPaste },
      { type: "separator" },
      { label: "Inspect", click: () => tab.wc.inspectElement(params.x, params.y) },
    ]
    Menu.buildFromTemplate(template).popup({ window: this.window })
  }

  /** The agent overlay, drawn by Chrome inside the page (a DOM ring cannot sit
      over a native view), on main's own reserved ids, never a client's. */
  showActivity(tabId, activity) {
    if (activity) this.activity[tabId] = activity
    else delete this.activity[tabId]
    const tab = this.tabs.get(tabId)
    if (tab) {
      const dbg = tab.wc.debugger
      const rect = activity?.rect
      const run = async () => {
        await dbg.sendCommand("DOM.enable").catch(() => {})
        await dbg.sendCommand("Overlay.enable").catch(() => {})
        if (rect) {
          await dbg.sendCommand("Overlay.highlightRect", {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            color: { r: 99, g: 102, b: 241, a: 0.25 },
            outlineColor: { r: 99, g: 102, b: 241, a: 1 },
          })
        } else await dbg.sendCommand("Overlay.hideHighlight")
      }
      void run().catch(() => {})
    }
    this.publish()
  }

  notice(text) {
    this.lastNotice = { text, at: Date.now() }
    this.publish()
  }

  openDevTools() {
    const tab = this.front && this.tabs.get(this.front)
    tab?.wc.openDevTools({ mode: "detach" })
  }

  navigate(action, url) {
    const tab = this.front && this.tabs.get(this.front)
    if (!tab) {
      if (action === "url" && url) void this.newTab(url)
      return
    }
    const history = tab.wc.navigationHistory
    if (action === "url") {
      const safe = safeUrl(url)
      if (safe) void tab.wc.loadURL(safe).catch(() => {})
    } else if (action === "back") history.goBack()
    else if (action === "forward") history.goForward()
    else if (action === "reload") tab.wc.reload()
    else if (action === "stop") tab.wc.stop()
  }

  state() {
    return {
      projectId: this.projectId,
      claim: this.claim,
      waitingOn: this.claim === "waiting" ? this.waitingOn : [],
      front: this.front,
      still: this.occluded ? this.still : null,
      activity: this.activity,
      notice: this.lastNotice ?? null,
      tabs: [...this.tabs.values()].map((t) => ({
        id: t.id,
        url: t.wc.getURL(),
        title: t.wc.getTitle(),
        favicon: t.favicon,
        loading: t.loading,
        canGoBack: t.wc.navigationHistory.canGoBack(),
        canGoForward: t.wc.navigationHistory.canGoForward(),
        openedBy: t.openedBy,
      })),
    }
  }

  publish() {
    if (this.disposed || this.window.isDestroyed()) return
    clearTimeout(this.publishTimer)
    this.publishTimer = setTimeout(() => {
      if (!this.window.isDestroyed()) this.onState(this.state())
    }, 16)
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.retry)
    clearTimeout(this.publishTimer)
    for (const conn of this.clients.values()) conn.close()
    this.clients.clear()
    try {
      this.ws?.close(1000, "panel closed")
    } catch {
      /* already gone */
    }
    for (const tab of [...this.tabs.values()]) {
      try {
        this.window.contentView.removeChildView(tab.view)
      } catch {
        /* not shown */
      }
      if (!tab.wc.isDestroyed()) tab.wc.close()
    }
    this.tabs.clear()
  }
}

/** Wire the IPC. `ipcMain` from main.cjs; hosts are per window that asked. */
function installBrowserHost(ipcMain) {
  const owner = (event) => BrowserWindow.fromWebContents(event.sender)
  const key = (event, projectId) => `${event.sender.id}:${projectId}`
  const get = (event, projectId) => hosts.get(key(event, projectId))

  ipcMain.handle("browser:open", async (event, { projectId, serverUrl, token }) => {
    const window = owner(event)
    if (!window || typeof projectId !== "string" || typeof serverUrl !== "string" || typeof token !== "string") {
      return { ok: false, error: "bad request" }
    }
    const k = key(event, projectId)
    let host = hosts.get(k)
    if (!host) {
      const sender = event.sender
      host = new Host({ projectId, serverUrl, token, window, onState: (state) => sender.isDestroyed() || sender.send("browser:state", state) })
      hosts.set(k, host)
      sender.once("destroyed", () => {
        hosts.get(k)?.dispose()
        hosts.delete(k)
      })
      await host.newTab("about:blank")
    }
    host.publish()
    return { ok: true }
  })
  ipcMain.handle("browser:close", (event, { projectId }) => {
    const k = key(event, projectId)
    hosts.get(k)?.dispose()
    hosts.delete(k)
  })
  ipcMain.on("browser:bounds", (event, { projectId, rect }) => get(event, projectId)?.setBounds(rect ?? null))
  ipcMain.on("browser:occlude", (event, { projectId, on }) => get(event, projectId)?.setOccluded(!!on))
  ipcMain.handle("browser:navigate", (event, { projectId, action, url }) => get(event, projectId)?.navigate(action, url))
  ipcMain.handle("browser:tab", async (event, { projectId, action, tabId, url }) => {
    const host = get(event, projectId)
    if (!host) return
    if (action === "new") host.select((await host.newTab(url ?? "about:blank")).id)
    else if (action === "select") host.select(tabId)
    else if (action === "close") host.closeTab(tabId)
  })
  ipcMain.handle("browser:devtools", (event, { projectId }) => get(event, projectId)?.openDevTools())
  ipcMain.handle("browser:reclaim", (event, { projectId }) => get(event, projectId)?.reclaim())
  ipcMain.handle("browser:take", (event, { projectId }) => get(event, projectId)?.take())
}

module.exports = { installBrowserHost, safeUrl }
