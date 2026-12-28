/* ── A browser of N pages ──
   What chrome-devtools-mcp (puppeteer) sees when it drives the desktop app's
   native Browser panel (docs/plans/browser-devtools.md, desktop backend).
   Puppeteer wants a *browser* endpoint: it discovers targets, auto-attaches
   flat sessions and creates and closes pages. Each tab here is a
   WebContentsView with its own `webContents.debugger`, which only speaks for
   that page, so the browser-level half is answered here — over a real target
   list, unlike the removed one-page shim (`d15df142^:client/electron/cdp-shim.cjs`),
   whose missing `createTarget`/`closeTarget` and popups were the prime suspect
   for "chrome-devtools-mcp could not drive it reliably".

   Deliberately not `--remote-debugging-port`: that is every webContents of the
   app, the harness's own page and its token included, open to anything local.

   Pure: the tabs and their debuggers are handed in (`tabs` below), so this
   file runs under plain Node in `cdp-browser.check.cjs`. Phase 0 drove this
   protocol end to end with chrome-devtools-mcp 1.14 (docs/plans/spikes/).

   One `CdpConnection` per relay client. `tabs` is the host's:
     list()                     → Tab[]
     create(url, openerId?)     → Promise<Tab>   (a new tab, shown in the panel)
     close(id)                  → boolean
     activate(id)               → void
     windowBounds()             → {left, top, width, height}
     version()                  → {product, userAgent, jsVersion}
   and a Tab is { id, title(), url(), openerId?, debugger, children:Set,
   capture?(params) }. `capture`, when the host offers it, answers
   `Page.captureScreenshot` for a tab that is not on screen: Chromium only
   paints the visible view, so the debugger's own screenshot of a background
   tab never resolves (measured, Electron 45), while `capturePage` with
   `stayHidden` does. */

const CONTEXT = "DAEDALUS-DESKTOP"
/** Commands main sends on a tab's session for itself (the overlay) use ids
    from here up, so their answers are never forwarded to the client. */
const RESERVED_ID = 1_000_000_000

let sessionSeq = 0

class CdpConnection {
  /**
   * @param {object} tabs the host's tab registry (see the header)
   * @param {(message: string) => void} emit a frame for the client
   */
  constructor(tabs, emit) {
    this.tabs = tabs
    this.emit = emit
    this.discover = false
    this.autoAttach = false
    /** our session id → tab */
    this.sessions = new Map()
    /** tab id → our session id */
    this.byTab = new Map()
    this.closed = false
  }

  send(message) {
    if (!this.closed) this.emit(JSON.stringify(message))
  }

  info(tab) {
    return {
      targetId: tab.id,
      type: "page",
      title: tab.title(),
      url: tab.url() || "about:blank",
      attached: this.byTab.has(tab.id),
      canAccessOpener: false,
      browserContextId: CONTEXT,
      ...(tab.openerId ? { openerId: tab.openerId } : {}),
    }
  }

  attach(tab) {
    const existing = this.byTab.get(tab.id)
    if (existing) return existing
    const sessionId = `S${(++sessionSeq).toString(16).toUpperCase().padStart(8, "0")}`
    this.sessions.set(sessionId, tab)
    this.byTab.set(tab.id, sessionId)
    this.send({ method: "Target.attachedToTarget", params: { sessionId, targetInfo: this.info(tab), waitingForDebugger: false } })
    return sessionId
  }

  detach(tab, notify = true) {
    const sessionId = this.byTab.get(tab.id)
    if (!sessionId) return
    this.byTab.delete(tab.id)
    this.sessions.delete(sessionId)
    if (notify) this.send({ method: "Target.detachedFromTarget", params: { sessionId, targetId: tab.id } })
  }

  // ---- events from the host ----

  /** A tab appeared (the person's +, a page's window.open, our createTarget). */
  tabCreated(tab) {
    if (this.discover) this.send({ method: "Target.targetCreated", params: { targetInfo: this.info(tab) } })
    if (this.autoAttach) this.attach(tab)
  }

  tabChanged(tab) {
    if (this.discover) this.send({ method: "Target.targetInfoChanged", params: { targetInfo: this.info(tab) } })
  }

  tabClosed(tab) {
    this.detach(tab)
    if (this.discover) this.send({ method: "Target.targetDestroyed", params: { targetId: tab.id } })
  }

  /** A CDP event from a tab's debugger, re-addressed to this client's session. */
  tabEvent(tab, method, params, childSessionId) {
    const own = this.byTab.get(tab.id)
    if (!own) return
    this.send({ method, params, sessionId: childSessionId || own })
  }

  // ---- frames from the client ----

  async receive(text) {
    let message
    try {
      message = JSON.parse(text)
    } catch {
      return
    }
    const { id, method, params = {}, sessionId } = message
    const reply = (result) => this.send({ id, result, ...(sessionId ? { sessionId } : {}) })
    const fail = (error) =>
      this.send({ id, error: { code: -32000, message: String(error?.message ?? error) }, ...(sessionId ? { sessionId } : {}) })
    try {
      if (sessionId) {
        const own = this.sessions.get(sessionId)
        const tab = own ?? this.tabs.list().find((t) => t.children.has(sessionId))
        if (!tab) return fail(`No session with given id: ${sessionId}`)
        const local = own ? SESSION_SCOPED[method] : undefined
        if (local) return reply(await local.call(this, tab, params))
        return reply(await tab.debugger.sendCommand(method, params, own ? undefined : sessionId))
      }
      const handler = BROWSER_SCOPED[method]
      if (!handler) return fail(`'${method}' wasn't found`)
      reply(await handler.call(this, params))
    } catch (error) {
      fail(error)
    }
  }

  close() {
    this.closed = true
    this.sessions.clear()
    this.byTab.clear()
  }
}

/* Asked on a tab's own session, but answered by the browser in Chrome. */
const SESSION_SCOPED = {
  "Target.setAutoAttach"() {
    // Children (iframes, workers) come through the tab debugger's own events.
    return {}
  },
  async "Runtime.runIfWaitingForDebugger"(tab) {
    await tab.debugger.sendCommand("Runtime.runIfWaitingForDebugger").catch(() => {})
    return {}
  },
  "Target.getTargetInfo"(tab) {
    return { targetInfo: this.info(tab) }
  },
  async "Page.captureScreenshot"(tab, params) {
    const captured = tab.capture ? await tab.capture(params) : null
    return captured ?? tab.debugger.sendCommand("Page.captureScreenshot", params)
  },
  "Browser.getWindowForTarget"() {
    return { windowId: 1, bounds: { ...this.tabs.windowBounds(), windowState: "normal" } }
  },
  "Browser.setContentsSize"() {
    // The panel sizes the view; a page's own resize is `Emulation.*`, which passes through.
    return {}
  },
}

const BROWSER_SCOPED = {
  "Browser.getVersion"() {
    const v = this.tabs.version()
    return { protocolVersion: "1.3", product: v.product, revision: "", userAgent: v.userAgent, jsVersion: v.jsVersion }
  },
  "Browser.getWindowForTarget"() {
    return { windowId: 1, bounds: { ...this.tabs.windowBounds(), windowState: "normal" } }
  },
  "Browser.getWindowBounds"() {
    return { bounds: { ...this.tabs.windowBounds(), windowState: "normal" } }
  },
  "Browser.setWindowBounds"() {
    return {}
  },
  "Browser.setDownloadBehavior"() {
    return {}
  },
  "Target.getBrowserContexts"() {
    return { browserContextIds: [] }
  },
  "Target.setDiscoverTargets"({ discover }) {
    this.discover = !!discover
    if (this.discover) for (const tab of this.tabs.list()) this.send({ method: "Target.targetCreated", params: { targetInfo: this.info(tab) } })
    return {}
  },
  "Target.setAutoAttach"({ autoAttach }) {
    this.autoAttach = !!autoAttach
    if (this.autoAttach) for (const tab of this.tabs.list()) this.attach(tab)
    return {}
  },
  "Target.getTargets"() {
    return { targetInfos: this.tabs.list().map((tab) => this.info(tab)) }
  },
  "Target.getTargetInfo"({ targetId }) {
    const tab = targetId && this.tabs.list().find((t) => t.id === targetId)
    if (tab) return { targetInfo: this.info(tab) }
    return { targetInfo: { targetId: "browser", type: "browser", title: "", url: "", attached: true, canAccessOpener: false } }
  },
  "Target.attachToTarget"({ targetId }) {
    const tab = this.tabs.list().find((t) => t.id === targetId)
    if (!tab) throw new Error("No target with given id found")
    return { sessionId: this.attach(tab) }
  },
  "Target.detachFromTarget"({ sessionId }) {
    const tab = this.sessions.get(sessionId)
    if (tab) this.detach(tab)
    return {}
  },
  async "Target.createTarget"({ url }) {
    const tab = await this.tabs.create(url || "about:blank")
    return { targetId: tab.id }
  },
  "Target.closeTarget"({ targetId }) {
    return { success: this.tabs.close(targetId) }
  },
  "Target.activateTarget"({ targetId }) {
    this.tabs.activate(targetId)
    return {}
  },
  "Target.getDevToolsTarget"() {
    return {}
  },
  "Target.createBrowserContext"() {
    throw new Error("The desktop browser has one context")
  },
}

module.exports = { CdpConnection, RESERVED_ID, CONTEXT, BROWSER_SCOPED_METHODS: Object.keys(BROWSER_SCOPED) }
