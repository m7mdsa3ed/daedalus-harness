/* The runnable check behind cdp-browser.cjs: puppeteer's browser-level
   protocol answered over a fake tab registry — discovery, flat auto-attach,
   create/close as real targets, a page's popup arriving as a new target,
   session routing to the right tab's debugger (and to a child session), and
   an unknown browser method refused loudly.

     node electron/cdp-browser.check.cjs   (from client/)
*/
const assert = require("node:assert")
const { CdpConnection } = require("./cdp-browser.cjs")

function fakeTab(id, url, openerId) {
  const sent = []
  return {
    sent,
    cdp: {
      id,
      title: () => `title ${id}`,
      url: () => url,
      openerId,
      children: new Set(),
      debugger: {
        sendCommand: async (method, params, sessionId) => {
          sent.push({ method, params, sessionId })
          return { echoed: method }
        },
      },
    },
  }
}

const tabs = [fakeTab("A", "https://a.test/")]
let seq = 0
const registry = {
  list: () => tabs.map((t) => t.cdp),
  create: async (url) => {
    const t = fakeTab(`N${++seq}`, url)
    tabs.push(t)
    conn.tabCreated(t.cdp)
    return t.cdp
  },
  close: (id) => {
    const i = tabs.findIndex((t) => t.cdp.id === id)
    if (i < 0) return false
    const [t] = tabs.splice(i, 1)
    conn.tabClosed(t.cdp)
    return true
  },
  activate: () => {},
  windowBounds: () => ({ left: 0, top: 0, width: 800, height: 600 }),
  version: () => ({ product: "Chrome/156", userAgent: "UA", jsVersion: "13" }),
}

const out = []
const conn = new CdpConnection(registry, (text) => out.push(JSON.parse(text)))
let id = 0
const call = async (method, params = {}, sessionId) => {
  const n = ++id
  await conn.receive(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }))
  return out.find((m) => m.id === n)
}
const events = (method) => out.filter((m) => m.method === method)

;(async () => {
  assert.equal((await call("Browser.getVersion")).result.product, "Chrome/156")
  assert.deepEqual((await call("Target.getBrowserContexts")).result, { browserContextIds: [] })

  await call("Target.setDiscoverTargets", { discover: true })
  assert.equal(events("Target.targetCreated").length, 1)

  await call("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: true })
  const attachedA = events("Target.attachedToTarget")[0].params
  assert.equal(attachedA.targetInfo.targetId, "A")
  const sessionA = attachedA.sessionId

  // A tab session's command reaches that tab's debugger, verbatim, and the answer carries the session.
  const nav = await call("Page.navigate", { url: "https://b.test/" }, sessionA)
  assert.equal(nav.sessionId, sessionA)
  assert.deepEqual(nav.result, { echoed: "Page.navigate" })
  assert.equal(tabs[0].sent.at(-1).method, "Page.navigate")
  assert.equal(tabs[0].sent.at(-1).sessionId, undefined, "the tab's own session is the debugger's default")

  // Answered by the browser, not the page.
  assert.deepEqual((await call("Target.setAutoAttach", { autoAttach: true }, sessionA)).result, {})
  assert.equal((await call("Browser.getWindowForTarget", {}, sessionA)).result.bounds.width, 800)

  // createTarget makes a real target: created, auto-attached, listed.
  const created = await call("Target.createTarget", { url: "https://new.test/" })
  const newId = created.result.targetId
  assert.ok(events("Target.targetCreated").some((e) => e.params.targetInfo.targetId === newId))
  const attachedNew = events("Target.attachedToTarget").find((e) => e.params.targetInfo.targetId === newId)
  assert.ok(attachedNew, "a new tab is auto-attached")
  assert.equal((await call("Target.getTargets")).result.targetInfos.length, 2)

  // A page's popup arrives as a target with its opener.
  const popup = fakeTab("P", "https://popup.test/", "A")
  tabs.push(popup)
  conn.tabCreated(popup.cdp)
  const popupInfo = events("Target.targetCreated").find((e) => e.params.targetInfo.targetId === "P").params.targetInfo
  assert.equal(popupInfo.openerId, "A")

  // A child session (an iframe the tab debugger auto-attached) routes to its tab.
  tabs[0].cdp.children.add("CHILD1")
  await call("Runtime.evaluate", { expression: "1" }, "CHILD1")
  assert.equal(tabs[0].sent.at(-1).sessionId, "CHILD1")

  // Debugger events come back on the client's session for that tab.
  conn.tabEvent(tabs[0].cdp, "Page.loadEventFired", { timestamp: 1 }, undefined)
  assert.equal(out.at(-1).sessionId, sessionA)

  // closeTarget: detached, destroyed, gone from the list.
  assert.deepEqual((await call("Target.closeTarget", { targetId: newId })).result, { success: true })
  assert.ok(events("Target.detachedFromTarget").some((e) => e.params.targetId === newId))
  assert.ok(events("Target.targetDestroyed").some((e) => e.params.targetId === newId))

  // A screenshot of an off-screen tab comes from the host's capture, not the debugger.
  tabs[0].cdp.capture = async () => ({ data: "CAPTURED" })
  assert.deepEqual((await call("Page.captureScreenshot", { format: "jpeg" }, sessionA)).result, { data: "CAPTURED" })
  tabs[0].cdp.capture = async () => null
  assert.deepEqual((await call("Page.captureScreenshot", {}, sessionA)).result, { echoed: "Page.captureScreenshot" }, "on screen: Chrome's own")

  // Unknown browser-level methods and sessions fail loudly.
  assert.match((await call("Browser.crash")).error.message, /wasn't found/)
  assert.match((await call("Page.reload", {}, "NOPE")).error.message, /No session/)
  assert.match((await call("Target.createBrowserContext")).error.message, /one context/)

  console.log("cdp-browser: ok")
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
