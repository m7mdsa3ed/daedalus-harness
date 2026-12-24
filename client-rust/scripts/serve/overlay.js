/* What a failed build says over the page, in place of Trunk's own overlay. Only `serve.mjs` puts this in. */
{
  const host = document.createElement("div")
  const root = host.attachShadow({ mode: "open" })
  root.innerHTML = `
    <style>
      :host { --ground: #ffffff; --well: #f5f5f5; --ink: #171717; --muted: #666666; --line: #dedede; --bad: #c5221f; color-scheme: light; }
      :host(.dark) { --ground: #151515; --well: #0c0c0c; --ink: #f2f2f2; --muted: #a0a0a0; --line: #303030; --bad: #ff8078; color-scheme: dark; }
      * { box-sizing: border-box; }
      [hidden] { display: none !important; }
      .veil { position: fixed; inset: 0; z-index: 1000001; display: grid; place-items: center; padding: max(16px, env(safe-area-inset-top)) 16px max(16px, env(safe-area-inset-bottom)); background: rgb(0 0 0 / 0.45); font: 500 14px/1.5 Figtree, system-ui, sans-serif; color: var(--ink); }
      .panel { display: flex; flex-direction: column; width: 100%; max-width: 960px; max-height: 100%; overflow: hidden; border: 1px solid var(--line); border-radius: 16px; background: var(--ground); outline: none; box-shadow: 0 24px 64px rgb(0 0 0 / 0.3); animation: come 0.18s ease-out; }
      header { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 18px 20px; border-bottom: 1px solid var(--line); }
      header div { flex: 1 1 220px; min-width: 0; }
      h1 { margin: 0; font-size: 18px; line-height: 1.35; font-weight: 600; }
      p { margin: 2px 0 0; color: var(--muted); font-variant-numeric: tabular-nums; }
      button { font: inherit; color: inherit; cursor: pointer; }
      header button, .pill { height: 36px; padding: 0 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--ground); }
      button:hover { background: var(--well); }
      button:focus-visible, a:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
      .list { overflow: auto; overscroll-behavior: contain; }
      article { padding: 18px 20px 20px; }
      article + article { border-top: 1px solid var(--line); }
      h2 { margin: 0; font-size: 15px; line-height: 1.45; font-weight: 600; overflow-wrap: anywhere; }
      .where { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 4px; font: 13px/1.6 ui-monospace, Menlo, Consolas, monospace; }
      .where button { padding: 0; border: 0; background: none; text-align: left; overflow-wrap: anywhere; text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--line); }
      .where a { color: var(--bad); text-underline-offset: 3px; }
      pre { margin: 12px 0 0; padding: 12px 14px; overflow-x: auto; border-radius: 10px; background: var(--well); font: 12.5px/1.6 ui-monospace, Menlo, Consolas, monospace; user-select: text; -webkit-user-select: text; }
      pre .mark { color: var(--bad); }
      pre .note { color: var(--muted); }
      .pill { position: fixed; z-index: 1000001; left: 50%; bottom: max(16px, env(safe-area-inset-bottom)); transform: translateX(-50%); font: 500 14px/1 Figtree, system-ui, sans-serif; color: var(--bad); white-space: nowrap; box-shadow: 0 6px 20px rgb(0 0 0 / 0.2); }
      @keyframes come { from { opacity: 0; transform: translateY(8px); } }
      @media (max-width: 600px) { .veil { padding: 0; } .panel { height: 100%; border: 0; border-radius: 0; padding: env(safe-area-inset-top) 0 env(safe-area-inset-bottom); } header div { flex-basis: 100%; } header button { flex: 1; } }
      @media (prefers-reduced-motion: reduce) { .panel { animation: none; } }
    </style>
    <div class="veil"><section class="panel" role="alertdialog" aria-modal="true" aria-labelledby="title" aria-describedby="says" tabindex="-1">
      <header><div><h1 id="title"></h1><p id="says" aria-live="polite"></p></div><button id="copy">Copy errors</button><button id="hide">Hide</button></header>
      <div class="list"></div>
    </section></div>
    <button class="pill" hidden></button>`
  const at = (selector) => root.querySelector(selector)
  const veil = at(".veil"), pill = at(".pill"), list = at(".list")

  // Trunk's overlay has no name to go by, only the layer it stands on, and it comes back when it is removed.
  const quiet = document.createElement("style")
  quiet.textContent = 'body > div[style*="z-index: 1000000"] { display: none !important; }'
  document.head.append(quiet)

  let reason = "", status, drawn, timer

  const element = (tag, text, name) => {
    const made = document.createElement(tag)
    if (text !== undefined) made.textContent = text
    if (name) made.className = name
    return made
  }
  const copy = async (text, button) => {
    const label = button.textContent
    let said = "Copied"
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      // No clipboard outside https and localhost, which is how a phone opens this page.
      const field = element("textarea", text)
      at(".panel").append(field)
      field.select()
      if (!document.execCommand("copy")) said = "Could not copy"
      field.remove()
    }
    button.disabled = true
    button.textContent = said
    setTimeout(() => {
      button.textContent = label
      button.disabled = false
    }, 1200)
  }
  const show = (open) => {
    veil.hidden = !open
    pill.hidden = open
    if (open) at(".panel").focus()
  }
  const source = (text) => {
    const pre = element("pre")
    for (const line of text.split("\n")) {
      const name = /^\s*\|.*(\^|-{2,})/.test(line) ? "mark" : /^\s*(-->|:::|\||=|\.\.\.)/.test(line) ? "note" : ""
      pre.append(element("span", line + "\n", name))
    }
    return pre
  }
  const article = ({ code, title, at: place, body }) => {
    const made = element("article")
    made.append(element("h2", title))
    const where = element("div", undefined, "where")
    if (place) {
      const button = element("button", place)
      button.title = "Copy this path"
      button.onclick = () => copy(place, button)
      where.append(button)
    }
    if (/^E\d{4}$/.test(code)) {
      const link = element("a", code)
      Object.assign(link, { href: `https://doc.rust-lang.org/error_codes/${code}.html`, target: "_blank", rel: "noreferrer", title: "What this error means" })
      where.append(link)
    }
    if (where.childNodes.length) made.append(where)
    if (body) made.append(source(body))
    return made
  }
  const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`

  const draw = () => {
    const errors = status?.errors ?? []
    const total = status?.total ?? errors.length
    const files = new Set(errors.map((one) => one.at?.replace(/:\d+:\d+$/, "")).filter(Boolean)).size
    at("#title").textContent = total ? `Build failed with ${count(total, "error")}` : "Build failed"
    at("#says").textContent = [
      status?.building && "Building again",
      files && `In ${count(files, "file")}`,
      status?.warnings && count(status.warnings, "warning"),
      status?.at && new Date(status.at).toLocaleTimeString(),
    ].filter(Boolean).join(", ")
    pill.textContent = status?.building ? "Building again" : total ? `Build failed: ${count(total, "error")}` : "Build failed"
    // Only for other errors: a list being read keeps its place and its selection.
    const next = JSON.stringify(errors.length ? errors : reason)
    if (next === drawn) return
    drawn = next
    list.replaceChildren(...(errors.length ? errors.map(article) : [article({ title: "Trunk stopped before the page was built", body: reason })]))
    if (total > errors.length) list.append(article({ title: `${total - errors.length} more in the terminal` }))
    list.scrollTop = 0
  }
  /** Nothing when the failure was not cargo's: Trunk then answers with the page itself, or a 404. */
  const read = async () => {
    try {
      const answer = await fetch("/build-status.json", { cache: "no-store" })
      return answer.ok ? await answer.json() : undefined
    } catch {
      return undefined
    }
  }
  const watch = () => {
    clearTimeout(timer)
    timer = setTimeout(async () => {
      const now = await read()
      // Gone means cargo is through and Trunk is at the rest; it reloads the page or says what failed.
      status = now ?? (status && { ...status, building: true })
      draw()
      watch()
    }, 1500)
  }
  const failed = async (why) => {
    reason = why
    status = await read()
    // Once hidden it stays hidden through the failures that follow; the pill counts them.
    const first = !host.isConnected
    document.body.append(host)
    let theme
    try {
      theme = JSON.parse(localStorage.getItem("daedalus.prefs"))?.theme
    } catch {}
    host.classList.toggle("dark", theme === "dark" || (theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches))
    draw()
    if (first) show(true)
    watch()
  }

  at("#hide").onclick = () => show(false)
  pill.onclick = () => show(true)
  at("#copy").onclick = (event) => {
    const errors = status?.errors ?? []
    copy(errors.length ? errors.map((one) => `error${one.code ? `[${one.code}]` : ""}: ${one.title}\n${one.body}`).join("\n\n") : reason, event.currentTarget)
  }
  // Ahead of the app, which listens for keys on the whole window.
  addEventListener("keydown", (event) => {
    if (!host.isConnected || veil.hidden) return
    event.stopImmediatePropagation()
    if (event.key === "Escape") show(false)
  }, true)

  // Trunk's own script is the one that reloads the page, here and after a lost connection.
  const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/.well-known/trunk/ws`)
  socket.onmessage = (event) => {
    const said = JSON.parse(event.data)
    if (said.type === "buildFailure") failed(said.data.reason)
  }
}
