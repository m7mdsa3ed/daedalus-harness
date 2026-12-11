/* ── kit-rows: the transcript's rows, at parity with the real thread ──
   Every row the app's transcript draws, plugged into the shared story through
   the helpers it already reaches (`h.step`, `h.body`, `h.prose`, `h.bubble`,
   `h.foot`, `h.sugg`, `h.notice(s)`, `h.perm`, `h.gate`, `h.workerBody`,
   `h.runMore`, `h.budgets`) and the extra step events below. No new block
   type: a new kind of row is a step in a work block, or content inside one of
   those helpers. Wording is the app's (`thread-cards.tsx`, `tool-views/*`,
   `workflow/*`, `tool-approval.tsx`, `elicitation-form.tsx`).

   Two toggles: `Waits` (w) cycles what the agent is blocked on at the
   permission beat (a permission, a grouped pair, a stepped question, a plan
   approval); `Run state` (u) puts the run in the states the story lacks
   (sleeping on a timer, waiting for a signal, budget hit, cancelled).

   Readings a reader can hide carry `vw-ts`, `vw-tok`, `vw-src`, `vw-note`,
   `vw-raw` (kit-chrome's View options). Classic script, after
   `shared-thread.js`. */
(function () {
  const I = TH.I
  const ic = TH.ic
  const D = TH.data
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]))
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

  /* ── Icons for the kinds the story did not have ── */
  const RI = {
    fetch: ic('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'),
    websearch: ic('<circle cx="10" cy="10" r="6.5"/><path d="M3.5 10h13M10 3.5a10 10 0 0 1 0 13M20.5 20.5 15 15"/>'),
    browser: ic('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M6.5 6.5h.01M9.5 6.5h.01"/>'),
    mcp: ic('<path d="M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0ZM12 16v5"/>'),
    skill: I.spark,
    todos: ic('<path d="m4 6 1.5 1.5L8 5M4 12l1.5 1.5L8 11M4 18l1.5 1.5L8 17M11 6h9M11 12h9M11 18h9"/>'),
    toolsearch: ic('<circle cx="10" cy="10" r="6"/><path d="m20 20-5.5-5.5M8 10h4M10 8v4"/>'),
    harness: ic('<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9Z"/><circle cx="12" cy="12" r="2.5"/>'),
    code: ic('<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m10 9-3 3 3 3M14 9l3 3-3 3"/>'),
    parallel: ic('<path d="M12 3 3 8l9 5 9-5Z"/><path d="m3 12.5 9 5 9-5"/>'),
    shell: ic('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 8v5M12 16h.01"/>'),
    compaction: ic('<path d="M4 5h16M4 19h16M8 9l4 3 4-3M8 15l4-3 4 3"/>'),
    autonomy: I.shield,
    message: ic('<path d="M4 5h16v11H9l-5 4Z"/>'),
    delete: ic('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'),
    move: ic('<path d="M4 12h14M14 7l5 5-5 5"/>'),
    questions: I.ask,
    findings: ic('<path d="M5 3h10l4 4v14H5Z"/><path d="m9 13 2 2 4-4"/>'),
    plan: ic('<path d="M12 3 21 12 12 21 3 12Z"/>'),
    other: I.other,
    gap: I.clock,
    error: I.alert,
  }
  const X = {
    chev: ic('<path d="m9 18 6-6-6-6"/>'),
    coins: ic('<circle cx="9" cy="9" r="5.5"/><path d="M15.4 9.6a5.5 5.5 0 1 1-5.8 5.8"/>'),
    down: ic('<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>'),
    image: ic('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m21 16-5-5-9 9"/>'),
    imageOff: ic('<path d="M3 3l18 18M21 15V6a2 2 0 0 0-2-2H9M3 7v11a2 2 0 0 0 2 2h12"/>'),
    file: ic('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/>'),
    dots: ic('<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>'),
    copy: ic('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>'),
    rewind: ic('<path d="M4 12a8 8 0 1 0 2.3-5.7"/><path d="M4 4v6h6M12 8v4l3 2"/>'),
    bot: ic('<rect x="5" y="8" width="14" height="11" rx="3"/><path d="M12 4v4M9.5 13h.01M14.5 13h.01"/>'),
    paste: ic('<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4V3h6v1M9 10h6M9 14h4"/>'),
    quote: ic('<path d="M7 7h4v4c0 3-2 5-4 6M14 7h4v4c0 3-2 5-4 6"/>'),
    at: ic('<circle cx="12" cy="12" r="3.5"/><path d="M15.5 12v1.5a2.5 2.5 0 0 0 5 0V12a8.5 8.5 0 1 0-3.4 6.8"/>'),
    full: ic('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>'),
    send: ic('<path d="M4 12 20 4l-6 16-3-7Z"/>'),
  }

  /* The state the paint is drawing: helpers that are handed only an event or
     a run read the rest from here. Set by the state wrap below. */
  let lastS = null
  const flag = (k) => (lastS && lastS.flags ? lastS.flags[k] || "" : "")

  /* ── Rows the story lacked, as steps of the turns it already has ── */
  TH.extra.a.push(
    { after: "a2", id: "a-web", t: "step", k: "websearch", title: "Web search", target: '"append-only log compaction"', meta: "8 results" },
    { after: "a-web", id: "a-fetch", t: "step", k: "fetch", title: "Fetch", target: "sqlite.org/wal.html", meta: "18.2k chars" },
    { after: "a4", id: "a-q", t: "step", k: "questions", title: "Asked", target: "2 questions", meta: "answered" },
    { after: "a-q", id: "a-plan", t: "step", k: "plan", title: "Plan", target: "Proposed plan", meta: "approved" },
    { after: "a-plan", id: "a-err", t: "step", k: "error", title: "Error", target: "MCP server linear disconnected", meta: "warning" },
  )
  TH.extra.b.push(
    { after: "b1", id: "rw-sk", t: "step", k: "skill", title: "Skill", target: "journal-format", meta: "loaded", on: [2, 3] },
    { after: "b3", id: "rw-ts", t: "step", k: "toolsearch", title: "Tool search", target: '"github code"', meta: "3 tools", on: [3, 3] },
    { after: "rw-ts", id: "rw-mcp", t: "step", k: "mcp", title: "search_code", target: "compactedFrom", meta: "4 results", on: [3, 4] },
    { after: "b4", id: "rw-gap", t: "step", k: "gap", title: "Time between steps", target: "", meta: "12s", on: [4, 4] },
    { after: "b5", id: "rw-todo", t: "step", k: "todos", title: "Todos", target: "Write compactTurn", meta: "1/4", on: [4, 4] },
    { after: "rw-todo", id: "rw-har", t: "step", k: "harness", title: "Harness", target: "sessions list", meta: "read", on: [4, 5] },
    { after: "b6", id: "rw-auto", t: "step", k: "autonomy", title: "Auto-approved", target: "Read docs/plans/journal-compaction.md", meta: "allow", on: [5, 5] },
    { after: "rw-auto", id: "rw-sh", t: "step", k: "shell", title: "!", target: "git status --short", meta: "exit 0", on: [6, 6] },
    { after: "rw-sh", id: "rw-cmp", t: "step", k: "compaction", title: "Context compacted", target: "118k -> 9k tokens", meta: "", on: [6, 7] },
    { after: "rw-cmp", id: "rw-gen", t: "step", k: "other", title: "TaskOutput", target: "bg-7f3c", meta: "done", on: [6, 7] },
    { after: "p2", id: "rw-br", t: "step", k: "browser", title: "Browser", target: "localhost:5173/t/b", meta: "screenshot", on: [7, 8] },
    { after: "rw-br", id: "rw-mv", t: "step", k: "move", title: "Move", target: "journal.test.ts -> session-journal.test.ts", meta: "", on: [8, 8] },
    { after: "rw-mv", id: "rw-msg", t: "step", k: "message", title: "Message", target: "Audit journal readers", meta: "resumed", on: [8, 9] },
    { after: "rw-msg", id: "rw-code", t: "step", k: "code", title: "Script", target: "check-readers.ts", meta: "5 calls", on: [8, 9] },
    { after: "run", id: "rw-par", t: "step", k: "parallel", title: "Parallel", target: "3 checks", meta: "1 lane failed", on: [9, 10] },
    { after: "rw-par", id: "rw-find", t: "step", k: "findings", title: "Findings", target: "3 readers", meta: "3 found", on: [9, 9] },
    { after: "rw-find", id: "rw-del", t: "step", k: "delete", title: "Delete", target: "server/src/journal.old.ts", meta: "", on: [9, 9] },
  )

  /* ── Two toggles ── */
  TH.story.toggles.push(
    { id: "rwWait", key: "w", icon: I.shield, label: "Waits", values: ["grouped", "question", "plan approval"], title: "What the agent waits on at the permission beat: a permission (off), two grouped, a stepped question, a plan approval" },
    { id: "rwRun", key: "u", icon: I.clock, label: "Run state", values: ["sleeping", "waiting for signal", "budget hit", "cancelled"], title: "Run states the story lacks, while the run is live: sleeping on a timer gate, waiting for a signal, budget hit, cancelled" },
  )

  const TIMER = { kind: "timer", text: "Sleeping until 14:32", left: "4m 10s" }
  const SIGNAL = { kind: "signal", text: "Waiting for signal ci-green", name: "ci-green" }
  const baseState = TH.story.state
  TH.story.state = (S) => {
    const s = baseState(S)
    lastS = s
    const v = S.flags.rwRun
    const run = s.run
    if (!v || !run || run.settled) return s
    const phaseState = (p) => {
      const has = (x) => p.steps.some((y) => y.state === x)
      return has("failed") ? "failed" : has("awaiting") ? "awaiting" : has("running") || has("retrying") ? "running"
        : p.steps.every((y) => y.state === "done") ? "done" : "pending"
    }
    if (v === "sleeping" || v === "waiting for signal") {
      const gate = v === "sleeping" ? TIMER : SIGNAL
      const target = run.steps.find((x) => x.state === "awaiting") || run.live[0] || run.steps.find((x) => x.state === "pending")
      if (target) {
        target.state = "awaiting"
        target.gate = gate
        target.now = gate.text
      }
      run.steps.forEach((x) => x !== target && x.gate && (x.gate = null))
      run.phases.forEach((p) => {
        p.state = phaseState(p)
        p.gate = p.steps.some((x) => x.gate) ? gate : null
      })
      run.live = run.live.filter((x) => x !== target)
      run.status = "paused"
      run.word = v === "sleeping" ? "Sleeping" : "Waiting for signal"
      run.gate = gate
      run.headline = v === "sleeping" ? `${gate.text}, in ${gate.left}` : `${gate.text}, from CI`
    } else {
      /* Steps stay in the states pages know (`h.WORD`): an in-flight step that was
         cancelled wears the failed mark and says so. The run's own status is new. */
      run.steps.forEach((x) => {
        if (x.state === "running" || x.state === "retrying" || x.state === "awaiting") {
          x.state = "failed"
          x.now = v === "budget hit" ? "Stopped: the run hit its token budget" : "Cancelled"
        }
        x.gate = null
      })
      run.phases.forEach((p) => {
        p.state = phaseState(p)
        p.gate = null
        p.done = p.steps.filter((x) => x.state === "done").length
      })
      run.status = v === "budget hit" ? "failed" : "cancelled"
      run.word = v === "budget hit" ? "Budget hit" : "Cancelled"
      run.headline = v === "budget hit" ? "Tokens budget reached: 600k / 600k" : `Cancelled at ${run.clock}, ${run.total - run.done} steps unfinished`
      run.gate = null
      run.live = []
      run.settled = true
      if (v === "budget hit") run.budgets = [{ label: "Tokens", reading: "600k / 600k", ratio: 1 }].concat(run.budgets.slice(1))
    }
    s.background = !s.turnActive && !run.settled
    return s
  }

  /* ── Shared bodies: code, JSON, labels ── */
  const KW = /\b(export|function|const|let|for|of|return|if|else|import|from|async|await|new|type|while|true|false|null)\b/g
  const hl = (line) => {
    const cut = line.indexOf("//")
    const code = cut < 0 ? line : line.slice(0, cut)
    const cm = cut < 0 ? "" : line.slice(cut)
    return esc(code)
      .replace(/(&quot;[^&]*&quot;|'[^']*')/g, '<span class="rw-s">$1</span>')
      .replace(KW, '<span class="rw-kw">$1</span>')
      .replace(/\b(\d+)\b/g, '<span class="rw-n">$1</span>') + (cm ? `<span class="rw-c">${esc(cm)}</span>` : "")
  }
  const json = (v) =>
    esc(JSON.stringify(v, null, 2))
      .replace(/(&quot;[^&]*?&quot;)(\s*:)/g, '<span class="rw-jk">$1</span>$2')
      .replace(/: (&quot;[^&]*?&quot;)/g, ': <span class="rw-s">$1</span>')
      .replace(/: (-?\d[\d.]*|true|false|null)/g, ': <span class="rw-n">$1</span>')
  const jsonPane = (v) => `<pre class="rw-pane rw-json">${json(v)}</pre>`
  const lab = (text, extra) => `<span class="rw-lab">${esc(text)}${extra ? `<em>${extra}</em>` : ""}</span>`

  TH.kits.push((o, h) => {
    const ui = (k, f) => h.ui(k, f === undefined ? "" : f)
    const on = (k) => ui(k) === "1"
    const flip = (k) => `data-ui="${k}=${on(k) ? "" : "1"}"`
    const fold = (k, closed, open) => `<button class="rw-fold" ${flip(k)} aria-expanded="${on(k)}">${X.chev}<span>${esc(on(k) ? open || closed : closed)}</span></button>`
    const live = (ev) => ev.state === "running"
    const raw = (ev, call, result) =>
      `<div class="rw-raw vw-raw">${fold("rw-raw-" + ev.id, "Raw call")}${on("rw-raw-" + ev.id) ? `${lab("Raw call")}${jsonPane(call)}${lab("Raw result")}${jsonPane(result)}` : ""}</div>`
    /* A small segmented control: a static page's way to reach a row's other states. */
    const seg = (key, list, cur) =>
      `<span class="rw-seg" role="group">${list.map((x) => `<button data-ui="${key}=${x}" aria-pressed="${cur === x}">${esc(x)}</button>`).join("")}</span>`
    const face = (host) => `<span class="rw-face" title="${esc(host)}">${esc(host[0].toUpperCase())}</span>`
    const copyBtn = (key, label) => `<button class="rw-ib" data-ui="${key}=1" title="${esc(label || "Copy")}">${on(key) ? I.check : X.copy}</button>`

    Object.assign(o.icons, RI)

    /* ── The step row: what the app puts beside the title ── */
    const RANGE = { a3: "L120-180", a4: "L880-960", b2: "L1-200" }
    const SITES = ["sqlite.org", "github.com", "martinfowler.com", "kafka.apache.org", "postgresql.org"]
    const baseStep = o.step
    o.step = (ev) => {
      const e = ev.k === "compaction" && live(ev) ? Object.assign({}, ev, { title: "Context summary" }) : ev
      const html = baseStep(e)
      const add = []
      if (ev.k === "mcp") add.push(`<span class="rw-srv" title="MCP server">github</span>`)
      if (ev.k === "harness") add.push(`<span class="rw-hmark">Harness</span>`)
      if (ev.k === "read" && RANGE[ev.id]) add.push(`<span class="rw-range">${RANGE[ev.id]}</span>`)
      if (ev.k === "skill") add.push(`<span class="rw-badge">--strict</span>`)
      if (ev.k === "shell") add.push(`<span class="rw-badge">Not sent to the agent</span>`)
      if (ev.k === "websearch" && !live(ev)) add.push(`<span class="rw-faces vw-src" title="8 results · 5 sites">${SITES.slice(0, 3).map(face).join("")}<i>+2</i></span>`)
      if (ev.k === "fetch" && !live(ev)) add.push(`<span class="rw-faces vw-src">${face("sqlite.org")}</span>`)
      if (ev.t === "thought" && !live(ev)) add.push(`<span class="rw-tok vw-tok" title="This step">${ev.id === "a1" ? "212" : "684"} tok</span>`)
      if (!add.length) return html
      const at = html.indexOf('<span class="meta">')
      return at < 0 ? html + add.join("") : html.slice(0, at) + add.join("") + html.slice(at)
    }

    /* ── Bodies, per kind ── */
    const B = o.bodies
    const READ = [
      "export function coalescedPage(log, from, to) {",
      "  const out = []",
      "  for (const row of log.read(from, to)) {",
      "    const last = out[out.length - 1]",
      "    // a run of chunks is one event when it is read",
      "    if (last && last.run === row.run) last.text += row.text",
      "    else out.push({ ...row })",
      "  }",
      "  return out",
      "}",
      "",
      "export function appendEvent(log, ev) {",
      "  return log.append({ seq: log.next(), ...ev })",
      "}",
    ]
    B.read = (ev) => {
      if (live(ev)) return o.skel("text")
      const from = ev.id === "a3" || ev.id === "b2" ? 140 : 1
      const all = on("rw-all-" + ev.id)
      const rows = all ? READ : READ.slice(0, 9)
      return `<div class="rw-file"><div class="rw-fhead">${X.file}<span class="rw-path">server/src/${esc(ev.target)}</span><span class="rw-dim">${esc(ev.meta)}</span></div>
        <pre class="rw-pane rw-code">${rows.map((l, i) => `<span class="rw-ln"><b>${from + i}</b>${hl(l) || " "}</span>`).join("")}</pre>
        ${fold("rw-all-" + ev.id, "Show everything", "Show less")}${raw(ev, { path: "server/src/" + ev.target, offset: from, limit: 200 }, { lines: READ.length })}</div>`
    }
    const HITS = {
      a2: { pat: "merge", rows: [["session-journal.ts", 140, "// merged when read, never at append"], ["session-journal.ts", 152, "const merged = coalescedPage(log, from, to)"], ["acp-bridge.ts", 611, "replay(merge(page))"], ["replay.ts", 88, "if (merged) return merged"], ["journal.ts", 301, "windowOf(merged, rows)"], ["thread-socket.ts", 214, "progress.merge(seq)"]], more: 3 },
      b3: { pat: "coalescedPage", rows: [["session-journal.ts", 140, "export function coalescedPage(log, from, to) {"], ["session-journal.ts", 205, "return coalescedPage(log, cursor, end)"], ["replay.ts", 41, "import { coalescedPage } from './session-journal'"], ["replay.ts", 88, "const page = coalescedPage(log, from, to)"], ["session-journal.test.ts", 12, "coalescedPage(fixture, 0, 40)"], ["acp-bridge.ts", 611, "coalescedPage(this.log, seq, end)"]], more: 0 },
    }
    B.search = (ev) => {
      if (live(ev)) return o.skel("rows", 3)
      const d = HITS[ev.id] || HITS.b3
      const mark = (t) => esc(t).replace(new RegExp(d.pat, "g"), `<mark>${d.pat}</mark>`)
      return `<div class="rw-search"><div class="rw-fhead">${I.searchIc}<code>${esc(d.pat)}</code><span class="rw-dim">in server/src</span><span class="rw-badge">-n</span><span class="rw-badge">glob *.ts</span><span class="rw-dim rw-end">${esc(ev.meta)}</span></div>
        <div class="rw-hits">${d.rows.map(([f, n, t]) => `<div class="rw-hit"><span class="rw-path">${esc(f)}:${n}</span><span class="rw-hit-t">${mark(t)}</span></div>`).join("")}</div>
        ${d.more ? `<span class="rw-dim rw-small">…and ${d.more} more</span>` : ""}</div>`
    }
    B.edit = (ev) => {
      if (live(ev)) return o.skel("diff")
      const split = ui("rw-split-" + ev.id) === "split"
      const del = D.DIFF.filter((l) => l.c !== "add")
      const add = D.DIFF.filter((l) => l.c !== "del")
      return `<div class="rw-file"><div class="rw-fhead">${I.edit}<span class="rw-path">server/src/${esc(ev.target)}</span><span class="rw-dim">hunk 1 of 1</span><span class="rw-end">${seg("rw-split-" + ev.id, ["unified", "split"], split ? "split" : "unified")}</span></div>
        ${split
          ? `<div class="rw-split"><pre class="th-diff">${h.lines(del, { on: false })}</pre><pre class="th-diff">${h.lines(add, { on: false })}</pre></div>`
          : `<pre class="th-diff">${h.lines(D.DIFF, { on: false })}</pre>`}
        ${ev.state === "failed" ? `<div class="rw-errline">${I.alert}<span>old_string not found in the file</span></div>` : ""}</div>`
    }
    B.execute = (ev) => {
      const going = live(ev)
      const lines = going ? D.TERM.slice(0, 3) : D.TERM
      const bad = ev.state === "failed"
      return `<div class="rw-shellpane${bad ? " rw-bad" : ""}"><pre class="th-term">${h.lines(lines, { on: o.arriving(ev) })}${going ? '<i class="ax-caret"></i>' : ""}</pre>
        ${bad ? `<div class="rw-exit"><span>exited 1</span>${copyBtn("rw-cpx-" + ev.id, "Copy the command and its output")}</div>` : ""}</div>`
    }
    B.fetch = (ev) => {
      if (live(ev)) return o.skel("text")
      const all = on("rw-all-" + ev.id)
      return `<div class="rw-web"><div class="rw-fhead">${face("sqlite.org")}<span class="rw-host">sqlite.org</span><a class="rw-url">https://sqlite.org/wal.html</a><span class="rw-dim rw-end">18,204 characters</span></div>
        <div class="rw-asked">${lab("Asked")}<span>How does a checkpoint fold WAL frames back into the database?</span></div>
        <div class="rw-page${all ? " rw-open" : ""}"><p><b>Write-Ahead Logging.</b> The original content is preserved in the database file and changes are appended to a separate WAL file. A checkpoint moves the WAL frames back into the database, oldest first.</p><p>Readers find the last valid commit frame and read from there; a frame past it is ignored, so a checkpoint never moves a reader backwards.</p></div>
        ${fold("rw-all-" + ev.id, "Show everything", "Show less")}${raw(ev, { url: "https://sqlite.org/wal.html", prompt: "checkpoint" }, { chars: 18204 })}</div>`
    }
    const RESULTS = [
      ["sqlite.org", "Write-Ahead Logging", "Changes are appended to the WAL; a checkpoint folds them back into the database file."],
      ["martinfowler.com", "Segmented Log", "Split the log into segments so old ones can be compacted or dropped once applied."],
      ["kafka.apache.org", "Log Compaction", "Retain at least the last known value for each key; offsets are never renumbered."],
      ["github.com", "rocksdb/wiki: Compaction", "Leveled and universal compaction trade write amplification against space."],
    ]
    B.websearch = (ev) => {
      if (live(ev)) return o.skel("rows", 3)
      const open = ui("rw-snip-" + ev.id)
      return `<div class="rw-web"><div class="rw-fhead">${RI.websearch}<span>append-only log compaction</span><span class="rw-dim rw-end">8 results</span></div>
        <div class="rw-tags"><span class="rw-badge" data-tone="ok">allowed: sqlite.org</span><span class="rw-badge" data-tone="bad">blocked: pinterest.com</span></div>
        <div class="rw-results">${RESULTS.map(([host, title, snip], i) => `<button class="rw-result" data-ui="rw-snip-${ev.id}=${open === String(i) ? "" : i}">${face(host)}<span class="rw-rt"><span class="rw-rh">${esc(host)}</span><b>${esc(title)}</b><span class="rw-snip${open === String(i) ? " rw-open" : ""}">${esc(snip)}</span></span></button>`).join("")}</div>
        <div>${lab("Summary")}<p class="rw-p">Compaction keeps the newest value per key and never renumbers offsets, so readers that move by offset stay correct across it.</p></div></div>`
    }
    B.browser = (ev) => {
      if (live(ev)) return `<div class="rw-browser">${o.skel("text", 1)}<div class="rw-shot rw-wait"><span>Screenshot</span></div></div>`
      const snap = on("rw-snap-" + ev.id)
      return `<div class="rw-browser"><div class="rw-fhead">${RI.browser}<b>click</b><span class="rw-badge">button "Replay from 412"</span><span class="rw-dim">-&gt;</span><a class="rw-url">localhost:5173/t/b</a></div>
        <div class="rw-dim rw-small">Page: Journal compaction · Daedalus</div>
        <div class="rw-shot" role="img" aria-label="Screenshot"><span>Screenshot · 1280 x 800</span></div>
        ${fold("rw-snap-" + ev.id, "Snapshot · 142 nodes", "Fold the snapshot")}
        ${snap ? `<pre class="rw-pane">main "Thread"\n  list "Transcript"\n    listitem "Compact closed turns in the journal…"\n    button "Replay from 412" [focused]\n  textbox "Queue a message, or steer the turn…"</pre>` : ""}</div>`
    }
    B.mcp = (ev) => {
      if (live(ev)) return `<div class="rw-mcp">${lab("Result so far")}${o.skel("rows", 2)}</div>`
      return `<div class="rw-mcp"><div class="rw-fhead"><span class="rw-srv">github</span><span class="rw-dim">&gt;</span><code>search_code</code></div>
        ${lab("Arguments")}${jsonPane({ q: "compactedFrom repo:daedalus/harness", per_page: 5 })}
        ${lab("Result")}${jsonPane({ total_count: 4, items: [{ path: "server/src/journal.ts", line: 77 }, { path: "server/src/replay.ts", line: 92 }] })}
        ${raw(ev, { server: "github", tool: "search_code" }, { isError: false })}</div>`
    }
    B.harness = (ev) => {
      if (live(ev)) return o.skel("rows", 3)
      const rows = [["c41d09b2", "Journal compaction", "running"], ["7f3c2a1e", "Audit journal readers", "idle"], ["e09a77c1", "Voice notes", "closed"]]
      return `<div class="rw-harness"><div class="rw-fhead">${RI.harness}<span>Harness &gt; sessions</span><span class="rw-badge" data-tone="ok">read</span><span class="rw-dim rw-end">GET /api/sessions</span></div>
        ${lab("Fields")}<div class="rw-kv"><span>project</span><b>daedalus-harness</b><span>limit</span><b>3</b></div>
        ${lab("Result")}<div class="rw-table" style="--cols:3"><span>id</span><span>title</span><span>status</span>${rows.map((r) => r.map((c) => `<b>${esc(c)}</b>`).join("")).join("")}</div>
        <span class="rw-dim rw-small">+ 9 more</span>${raw(ev, { op: "GET /api/sessions", query: { limit: 3 } }, { total: 12 })}</div>`
    }
    B.skill = (ev) => {
      const going = live(ev)
      return `<div class="rw-skill${going ? " rw-loading" : ""}"><div class="rw-fhead">${I.spark}<b>journal-format</b><span class="rw-badge">--strict</span>${going ? '<span class="rw-badge">Loading</span>' : ""}</div>
        <p class="rw-p rw-dim">How the session journal is laid out: seq, runs, turn boundaries.</p>
        ${going ? '<span class="rw-dim rw-small">Preparing skill instructions for this turn</span>' : `<div class="rw-prose"><p>Every row has a <code>seq</code>. A run of streamed chunks shares a <code>run</code> id. Never renumber; readers move by seq.</p></div>`}</div>`
    }
    const TODOS = [["Write compactTurn", "in_progress"], ["Run the journal tests", "pending"], ["Audit readers that count rows", "pending"], ["Guard the resume cursor", "pending"]]
    const todoList = (list) => `<div class="rw-todos">${list.map(([t, st]) => `<div class="rw-todo" data-st="${st}"><span class="rw-box">${st === "completed" ? I.check : ""}</span><span>${esc(t)}</span></div>`).join("")}</div>`
    B.todos = (ev) => {
      const full = on("rw-full-" + ev.id)
      return `<div class="rw-todosv">${full ? todoList(TODOS) : todoList(TODOS.slice(0, 1))}${fold("rw-full-" + ev.id, `Show full list (${TODOS.length})`, "Show changes only")}</div>`
    }
    const TOOLS = [["search_code", "github", "Search code across GitHub repositories with qualifiers such as repo: and path:."], ["get_file_contents", "github", "Get the contents of a file or directory from a GitHub repository."], ["list_commits", "github", "List the commits of a branch, newest first."]]
    B.toolsearch = () => `<div class="rw-tools">${TOOLS.map(([n, s, d]) => `<div class="rw-tool"><div class="rw-fhead"><code>${n}</code><span class="rw-srv">${s}</span></div><p class="rw-p rw-dim rw-clamp">${esc(d)}</p></div>`).join("")}</div>`
    const CALLS = [["read", "replay.ts"], ["read", "journal.ts"], ["search", '"rowCount"'], ["read", "thread-socket.ts"], ["search", '"windowOf"']]
    B.code = (ev) => {
      const going = live(ev)
      const n = going ? 3 : CALLS.length
      return `<div class="rw-coderun"><div class="rw-fhead">${RI.code}<span class="rw-badge">${n} calls from code</span><span class="rw-ribbon">${CALLS.map((c, i) => `<i data-k="${c[0]}"${i >= n ? ' data-pending=""' : ""}></i>`).join("")}</span></div>
        ${lab("Script")}<pre class="rw-pane rw-code">${["const readers = await search('rowCount')", "for (const f of readers) await read(f)", "return readers.length"].map((l) => `<span class="rw-ln">${hl(l)}</span>`).join("")}</pre>
        <div class="rw-rail">${CALLS.slice(0, n).map((c, i) => `<div class="rw-railrow">${o.step({ id: ev.id + "-c" + i, t: "step", k: c[0], title: c[0] === "read" ? "Read" : "Search", target: c[1], meta: "", state: going && i === n - 1 ? "running" : "done" })}</div>`).join("")}</div>
        ${going ? "" : `${lab("Returned")}${jsonPane(3)}${lab("Console")}<pre class="rw-pane">found 3 readers that move by row count</pre><div class="rw-tags"><span class="rw-badge">read x3</span><span class="rw-badge">search x2</span></div>`}</div>`
    }
    const LANES = [["Typecheck", 0, 38, "done"], ["Journal tests", 4, 70, "done"], ["Lint", 2, 22, "failed"]]
    B.parallel = (ev) => {
      const going = live(ev)
      return `<div class="rw-par"><div class="rw-fhead">${RI.parallel}<span class="rw-badge">${LANES.length} in parallel</span><span class="rw-dim">${going ? `2 of ${LANES.length} running` : "batch 14.2s"}</span></div>
        <div class="rw-lanes">${LANES.map(([n, start, w, st], i) => {
          const s = going && i < 2 ? "running" : st
          return `<div class="rw-lane" data-s="${s}">${h.mark(s)}<span class="rw-lname">${esc(n)}</span><span class="rw-track"><i style="left:${start}%;width:${going && i < 2 ? w / 2 : w}%"></i></span></div>`
        }).join("")}</div>
        ${going ? "" : `<div class="rw-errline">${I.alert}<span>Lint: 2 problems in session-journal.ts</span></div>`}</div>`
    }
    B.shell = () => `<div class="rw-shellpane"><pre class="th-term"><span class="sl cmd" data-still>! git status --short</span><span class="sl" data-still> M server/src/session-journal.ts</span><span class="sl" data-still>?? server/src/session-journal.test.ts</span></pre><div class="rw-exit rw-ok"><span>exit 0 · Not sent to the agent</span></div></div>`
    B.compaction = (ev) => {
      const v = ui("rw-cv-" + ev.id, live(ev) ? "running" : "compacted")
      const body = v === "running" ? o.skel("text")
        : v === "failed" ? `<div class="rw-errline">${I.alert}<span>Compaction failed: the summary request timed out</span>${copyBtn("rw-cpc-" + ev.id)}</div>`
        : v === "cancelled" ? `<p class="rw-p rw-dim">Compaction cancelled. The context was left as it was.</p>`
        : `${lab("Context summary")}<div class="rw-prose"><p>The user asked to compact closed turns and prove a resume inside a compacted run replays from 0. <code>compactTurn</code> is written; the resume test fails at seq 412.</p></div>`
      return `<div class="rw-cmp">${seg("rw-cv-" + ev.id, ["running", "compacted", "failed", "cancelled"], v)}${body}</div>`
    }
    const AUTO = {
      allow: "Allowed Read docs/plans/journal-compaction.md: reads inside the project are allowed in Auto mode.",
      deny: "Denied rm -rf server/data: destructive commands outside the worktree are denied.",
      decline: "Declined a question from the agent: the thread is unattended.",
      cancel: "Cancelled a permission: the turn was stopped.",
      "timed out": "Timed out after 90s with nobody to answer; treated as a denial.",
    }
    B.autonomy = (ev) => {
      const v = ui("rw-av-" + ev.id, "allow")
      return `<div class="rw-auto" data-v="${v}">${seg("rw-av-" + ev.id, Object.keys(AUTO), v)}<div class="rw-autoline">${v === "timed out" ? I.alert : I.shield}<span>${esc(AUTO[v])}</span></div></div>`
    }
    B.message = (ev) => {
      if (live(ev)) return o.skel("text", 2)
      const v = ui("rw-mv-" + ev.id, "resumed")
      return `<div class="rw-msgv">${fold("rw-msgf-" + ev.id, "Message")}${on("rw-msgf-" + ev.id) ? `<p class="rw-p">Also check <code>windowOf</code> in journal.ts: does it count rows or seqs?</p>` : ""}
        ${seg("rw-mv-" + ev.id, ["resumed", "reply", "not delivered"], v)}
        ${v === "resumed" ? `<div class="rw-autoline">${X.bot}<span>Resumed agent Audit journal readers</span></div>`
          : v === "reply" ? `<div>${lab("Reply")}<p class="rw-p"><code>windowOf</code> counts rows (journal.ts:301). It should move by seq.</p></div>`
          : `<div class="rw-errline">${I.alert}<span>Not delivered: the agent is running and refuses a message instead of racing</span></div>`}</div>`
    }
    B.delete = (ev) => `<div class="rw-file"><div class="rw-fhead">${RI.delete}<span class="rw-path">${esc(ev.target)}</span><span class="rw-dim rw-end">deleted · 214 lines</span></div></div>`
    B.move = () => `<div class="rw-file"><div class="rw-fhead">${RI.move}<span class="rw-path">server/src/journal.test.ts</span><span class="rw-dim">-&gt;</span><span class="rw-path">server/src/session-journal.test.ts</span></div></div>`
    B.questions = () => `<div class="rw-qs">
      <div class="rw-q"><b>Which journal do you mean?</b><div class="rw-opts"><span class="rw-opt" data-on>The session journal</span><span class="rw-opt">The workflow journal (wf_events)</span></div></div>
      <div class="rw-q"><b>What should the answer cover?</b> <span class="rw-badge">multi-select</span><div class="rw-opts"><span class="rw-opt" data-on>Where it merges</span><span class="rw-opt" data-on>Why not at append</span><span class="rw-opt">Compaction</span></div><div class="rw-free">${lab("Answer")}<span>Keep it short</span></div><div class="rw-free">${lab("Note")}<span>Asked before reading the code.</span></div></div></div>`
    const FINDINGS = [["replay.ts:88", "correctness", "fix", "replayFrom advances by row count"], ["thread-socket.ts:214", "correctness", "fix", "progress counts events, not seqs"], ["journal.ts:301", "style", "consider", "windowOf names rows where it means seqs"]]
    B.findings = () => `<div class="rw-finds">${FINDINGS.map(([f, c, v, s]) => `<div class="rw-find"><span class="rw-path">${f}</span><span class="rw-badge">${c}</span><span class="rw-badge" data-tone="${v === "fix" ? "bad" : ""}">${v}</span><span class="rw-p">${esc(s)}</span></div>`).join("")}</div>`
    B.plan = (ev) => {
      const full = on("rw-fs-" + ev.id)
      return `<div class="rw-planv"><div class="rw-fhead">${RI.plan}<span>Proposed plan</span><button class="rw-ib rw-end" ${flip("rw-fs-" + ev.id)} title="Full screen" aria-pressed="${full}">${X.full}</button></div>
        <div class="rw-prose rw-scroll${full ? " rw-full" : ""}"><ol><li>Read <code>coalescedPage</code> and its callers.</li><li>Explain why the merge is on the read path.</li><li>Point at the test that pins it.</li><li>Name what compaction would change.</li></ol></div></div>`
    }
    B.other = (ev) => {
      if (live(ev)) return `${lab("Output so far")}${o.skel("rows", 2)}`
      const agents = [["Audit journal readers", "done"], ["Review the cursor math", "done"], ["Check the e2e fixture", "running"]]
      return `<div class="rw-gen">${lab("Input")}${jsonPane({ task_id: "bg-7f3c", block: false })}${lab("Output")}<pre class="rw-pane">2 of 3 agents finished</pre>
        ${lab("Background task")}<div class="rw-task"><span>${agents.filter((a) => a[1] === "done").length}/${agents.length} agents finished</span><span class="rw-dots">${agents.map((a) => `<i data-s="${a[1]}" title="${esc(a[0])}"></i>`).join("")}</span></div>
        ${agents.filter((a) => a[1] === "done").map((a) => `<div class="rw-small"><b>${esc(a[0])}</b> <span class="rw-dim">· finished</span></div>`).join("")}${raw(ev, { tool: "TaskOutput", task_id: "bg-7f3c" }, { status: "running" })}</div>`
    }
    B.gap = () => `<div class="rw-kv">${[["Model writing", "9.1s"], ["First output", "2.4s"], ["Other", "0.5s"]].map(([k, v]) => `<span>${k}</span><b>${v}</b>`).join("")}</div>`
    const ERR = {
      error: { icon: I.alert, title: "The MCP server linear disconnected", reason: "EPIPE writing to the server's stdin", acts: ["Retry", "Retry (text only)", "Dismiss"] },
      warning: { icon: I.alert, title: "MCP server linear disconnected", reason: "Its tools are gone from this turn; the rest still work.", acts: ["Continue", "Dismiss"] },
      info: { icon: I.ask, title: "Linear reconnected", reason: "Its tools are back from the next turn.", acts: ["Dismiss"] },
      "not installed": { icon: I.alert, title: "linear-mcp is not installed", reason: "", install: "pnpm add -g @linear/mcp", acts: ["Open Agents settings"] },
    }
    B.error = (ev) => {
      const v = ui("rw-ev-" + ev.id, "warning")
      const e = ERR[v]
      const det = on("rw-ed-" + ev.id)
      return `<div class="rw-err" data-v="${v}">${seg("rw-ev-" + ev.id, Object.keys(ERR), v)}
        <div class="rw-errbox"><div class="rw-errtop">${e.icon}<b>${esc(e.title)}</b>${copyBtn("rw-cpe-" + ev.id)}</div>${e.reason ? `<p class="rw-p rw-dim">${esc(e.reason)}</p>` : ""}${e.install ? `<code class="rw-install">${esc(e.install)}</code>` : ""}
        ${fold("rw-ed-" + ev.id, "Show details", "Hide details")}${det ? `<pre class="rw-pane">Error: write EPIPE\n    at McpClient.send (mcp-client.ts:212)</pre>` : ""}
        <div class="rw-pills">${e.acts.map((a) => `<button class="rw-pill" data-ui="rw-ev-${ev.id}=info">${esc(a)}</button>`).join("")}</div></div></div>`
    }

    /* ── Agent prose: code with Copy, a table, a plan block, a generated view ── */
    const SNIPPET = ["export function compactTurn(log, turn) {", "  const runs = coalescedPage(log, turn.from, turn.to)", "  for (const run of runs) log.rewrite(run, run.lastSeq)", "}"]
    const OPENUI = 'root = Card([title, stats])\ntitle = Title("ship-change")\nstats = StatRow([Stat("Steps", "4/7"), Stat("Tokens", "244k"), Stat("Agents", "3"), Stat("Elapsed", "2:31")])'
    const STATS = [["Steps", "4/7"], ["Tokens", "244k"], ["Agents", "3"], ["Elapsed", "2:31"]]
    const PROSE_AT = { a5: "14:08", p1: "14:20", p2: "14:21", p3: "14:22", p4: "14:24" }
    const extraProse = (ev) => {
      const going = live(ev)
      if (ev.id === "a5") return `<div class="rw-table rw-mdtable" style="--cols:3"><span>Where</span><span>File</span><span>When</span><b><code>coalescedPage</code></b><b>session-journal.ts:140</b><b>on read</b><b><code>appendEvent</code></b><b>session-journal.ts:88</b><b>never merges</b><b><code>compactTurn</code></b><b>not yet written</b><b>after turn_ended</b></div>`
      if (ev.id === "p1") return `<div class="rw-cblock"><div class="rw-chead"><span>ts</span>${copyBtn("rw-cp-" + ev.id, "Copy code")}</div><pre class="rw-pane rw-code">${SNIPPET.map((l) => `<span class="rw-ln">${hl(l)}</span>`).join("")}</pre></div>`
      if (ev.id === "p2") return `<aside class="rw-pplan"><span class="rw-lab">Proposed plan</span><ol><li>Audit every reader that moves by row count (subagent).</li><li>Second read of the cursor math (ask Codex).</li><li>Run <code>ship-change</code> on what they find.</li></ol>${going ? '<i class="ax-caret"></i>' : ""}</aside>`
      if (ev.id === "p3") {
        const src = on("rw-src-" + ev.id)
        const shown = going ? STATS.slice(0, 2) : STATS
        return `<div class="rw-oui">${src ? `<pre class="rw-pane">${esc(OPENUI)}</pre>` : `<div class="rw-oui-card"><b>ship-change</b><div class="rw-stats">${shown.map(([k, v]) => `<div class="rw-stat"><span>${k}</span><b>${v}</b></div>`).join("")}${going ? `<div class="rw-stat">${o.skel("text", 1)}</div>` : ""}</div></div>`}
          <button class="rw-fold rw-small" ${flip("rw-src-" + ev.id)}>${src ? "View" : "View source"}</button></div>`
      }
      return ""
    }
    const baseProse = o.prose
    o.prose = (ev) => {
      const html = baseProse(ev)
      const going = live(ev)
      const menu = ui("rw-pm-" + ev.id)
      const meta = going ? "" : `<div class="rw-rowmeta">${PROSE_AT[ev.id] ? `<span class="vw-ts" title="Wed, Dec 9, 2026, ${PROSE_AT[ev.id]}">${PROSE_AT[ev.id]}</span>` : ""}<button class="rw-ib" data-ui="rw-pm-${ev.id}=${menu ? "" : "menu"}" title="More" aria-label="Row actions">${X.dots}</button>
        ${menu === "menu" ? `<div class="rw-menu" role="menu"><button role="menuitem" data-ui="rw-pm-${ev.id}=copied">${X.copy}Copy text</button></div>` : menu === "copied" ? '<span class="rw-dim">Copied</span>' : ""}</div>`
      const extra = extraProse(ev) + meta
      if (!extra) return html
      const at = html.lastIndexOf("</div>")
      return html.slice(0, at) + extra + html.slice(at)
    }
    const basePlan = o.plan
    o.plan = (t) => basePlan(t) + (t.plan.every((td) => td.done) ? `<div class="rw-alldone">${I.check}<span>All steps complete</span></div>` : "")

    /* ── The user's message: images, files, chips, the fold, the row actions ── */
    const IMAGES = ["replay-412.png", "trace.png", "journal-rows.png", "cursor.png", "seq-gaps.png", "compact.png", "old-log.png", "diff.png"]
    const mosaic = (t) => {
      const lb = on("rw-lb-" + t.id)
      const shown = IMAGES.slice(0, 6)
      return `<button class="rw-mosaic" ${flip("rw-lb-" + t.id)} aria-label="Open the images">${shown.map((name, i) => {
        const failed = i === 4
        const more = i === 5 ? IMAGES.length - 6 : 0
        return `<span class="rw-tile${failed ? " rw-failed" : ""}" title="${esc(failed ? name + " - the harness no longer has this file" : name)}">${failed ? X.imageOff : X.image}${more ? `<span class="rw-plus">+${more}</span>` : ""}</span>`
      }).join("")}</button>${lb ? `<div class="rw-lightbox"><div class="rw-lbimg">${X.image}<span>${esc(IMAGES[0])} · 1 of ${IMAGES.length}</span></div><button class="rw-ib" data-ui="rw-lb-${t.id}=" aria-label="Close">${I.x}</button></div>` : ""}`
    }
    const EXTRA_FILES = [
      { name: "replay-trace.log", meta: "log · 84 KB" },
      { name: "old-notes.md", meta: "the harness no longer has this file", failed: true },
      { name: "full-screen.png", meta: "large image - not kept", failed: true },
      { name: "fixture.json", meta: "json · 2.1 KB" },
      { name: "seq-412.txt", meta: "txt · 640 B" },
    ]
    const fileRow = (f, style) => `<span class="th-file rw-frow${f.failed ? " rw-failed" : ""}"${style ? ` style="${style}"` : ""}>${X.file}<span class="rw-fname">${esc(f.name)}</span><span class="rw-fmeta">${esc(f.meta)}</span>${f.failed ? "" : `<span class="rw-dl" title="Download">${X.down}</span>`}</span>`
    const ext = (name) => (name.split(".").pop() || "").toLowerCase()
    /* Keeps the composer's attachment names (`att-<n>`), so sending still morphs. */
    o.files = (list) => `<div class="th-files rw-files">${list.map((name, i) => fileRow({ name, meta: `${ext(name)} · 4.2 KB` }, h.vt("att-" + i, "morph"))).join("")}</div>`
    const LONG = "Constraints: a cursor equal to the run's last seq is already past the run and must not trigger a fresh replay. Keep seq gaps; never renumber. The compaction must not run under a held read, and the replay's progress is counted in seqs, never in events."
    const chips = (t) => `<span class="rw-chips"><button class="rw-chip" data-ui="rw-chp-${t.id}=paste" title="Pasted text #1 · 38 lines">${X.paste}Pasted text #1 · 38 lines</button><span class="rw-chip" title="Quote: ${esc(CHIP_PREVIEW.quote)}">${X.quote}compactedFrom &lt; cursor</span><button class="rw-chip" data-ui="rw-chp-${t.id}=file" title="server/src/session-journal.ts">${X.at}session-journal.ts</button></span>`
    const CHIP_PREVIEW = {
      paste: "FAIL  resume inside a compacted run\n      expected a replay from 0, got one from seq 412\n2 passed, 1 failed",
      quote: "A resume whose cursor lands inside a compacted run (compactedFrom < cursor) is answered as a fresh replay from 0.",
      file: "server/src/session-journal.ts\n140  export function coalescedPage(log, from, to) {\n141    const out = []",
    }
    const rewind = (t) => {
      const scope = ui("rw-rws-" + t.id, "both")
      const opts = [["both", "Conversation + files", "Fork the conversation back and restore the worktree to how it was when the turn began."], ["conversation", "Conversation only", "Keep the files as they are - only the conversation goes back."], ["files", "Files only", "Restore the worktree to how it was when the turn began - the transcript stays whole."]]
      return `<div class="rw-dialog" role="dialog" aria-label="Rewind"><b>Rewind to before Turn ${t.n}?</b><p class="rw-p"><span class="rw-dim">From</span> "${esc(t.user.slice(0, 80))}${t.user.length > 80 ? "…" : ""}" <span class="rw-dim">onward, everything is discarded.</span></p>
        <div class="rw-radios">${opts.map(([id, name, d]) => `<button class="rw-radio" role="radio" aria-checked="${scope === id}" data-ui="rw-rws-${t.id}=${id}"><i></i><span><b>${name}</b><span class="rw-dim">${d}</span></span></button>`).join("")}</div>
        <div class="rw-pills rw-endrow"><button class="ax-btn" data-ui="rw-um-${t.id}=">Cancel</button><button class="ax-btn rw-danger" data-ui="rw-um-${t.id}=rewound">${X.rewind}Rewind</button></div></div>`
    }
    o.bubble = (t) => {
      const more = on("rw-more-" + t.id)
      const um = ui("rw-um-" + t.id)
      const chip = ui("rw-chp-" + t.id)
      const rich = t.id === "b"
      const mf = on("rw-mf-" + t.id)
      return `<div class="u-msg rw-u">
        ${t.id === "a" ? mosaic(t) : ""}
        <div class="u-bubble" style="${o.msg(t)}"><span dir="auto">${esc(t.user)}</span>${rich ? `${chips(t)}<span class="rw-long${more ? " rw-open" : ""}">${esc(LONG)}</span><button class="rw-more" ${flip("rw-more-" + t.id)}>${more ? "Show less" : "Show more"}</button>` : ""}</div>
        ${rich && chip ? `<div class="rw-preview"><span class="rw-lab">Sent to the agent</span><pre class="rw-pane">${esc(CHIP_PREVIEW[chip] || "")}</pre></div>` : ""}
        ${t.files ? o.files(t.files) : ""}
        ${rich ? `<div class="th-files rw-files">${EXTRA_FILES.slice(0, mf ? 5 : 3).map((f) => fileRow(f)).join("")}${mf ? "" : `<button class="rw-fold rw-small" data-ui="rw-mf-${t.id}=1">Show 2 more files</button>`}</div>` : ""}
        <div class="u-meta">${t.classified ? o.classified(t.classified) : ""}<span class="vw-ts" title="Wed, Dec 9, 2026 · ${esc(t.at)}">${esc(t.at)}</span>
          <button class="rw-ib" data-ui="rw-um-${t.id}=${um === "menu" ? "" : "menu"}" title="More" aria-label="Row actions">${X.dots}</button></div>
        ${um === "menu" ? `<div class="rw-menu rw-menu-end" role="menu"><button role="menuitem" data-ui="rw-um-${t.id}=copied">${X.copy}Copy text</button><button role="menuitem" data-ui="rw-um-${t.id}=rewind">${X.rewind}Rewind to here</button><button role="menuitem" data-ui="rw-um-${t.id}=forked">${I.branch}Fork from here</button></div>` : ""}
        ${um === "rewind" ? rewind(t) : ""}
        ${um === "copied" || um === "forked" || um === "rewound" ? `<span class="rw-dim rw-small">${um === "copied" ? "Copied" : um === "forked" ? "Forked into a new thread" : "Rewound to before this turn"}</span>` : ""}
      </div>`
    }

    /* ── What the agent waits on: a permission, a question, a plan approval ── */
    const permCard = (ev, by, n0) => `<div class="rw-pcard">${by ? `<span class="rw-dim rw-small rw-by">${X.bot}Asked by ${esc(by)}</span>` : ""}
      <span class="q">${I.shield}<span>Permission needed: <code>${esc(ev.target)}</code></span></span>
      <div class="rw-raw vw-raw">${fold("rw-pin-" + ev.id + n0, "Raw input")}${on("rw-pin-" + ev.id + n0) ? jsonPane({ command: ev.target, cwd: "server" }) : ""}</div>
      <div class="rw-popts">${[["Allow once", "solid"], [`Always allow ${ev.k === "execute" ? "pnpm test:*" : "reads in server/"}`, ""], ["Reject", "quiet rw-far"]].map(([label, cls], i) => `<button class="ax-btn ${cls}" data-act="approve"><kbd>${n0 + i + 1}</kbd>${esc(label)}</button>`).join("")}</div></div>`
    o.perm = (ev) => {
      const v = flag("rwWait")
      if (v === "question") {
        const step = ui("rw-qs", "1")
        const pick = ui("rw-qa", "")
        const Q = step === "1"
          ? { q: "Which cursor should the resume test start from?", opts: ["Inside the compacted run (seq 412)", "At the run's last seq", "Past the run"], multi: false }
          : { q: "What else should run before the merge?", opts: ["Typecheck", "Resume e2e", "Lint"], multi: true }
        return `<div class="th-perm rw-perm" data-v="question"><span class="q">${I.ask}<span>Please answer the following questions.</span></span>
          <span class="rw-dots rw-steps">${["1", "2"].map((x) => `<i data-on="${x === step}"></i>`).join("")}</span>
          <b class="rw-qq">${esc(Q.q)}</b>${Q.multi ? '<span class="rw-dim rw-small">Choose as many as apply.</span>' : ""}
          <div class="rw-opts">${Q.opts.map((x, i) => `<button class="rw-opt" data-ui="rw-qa=${step}-${i}"${pick === step + "-" + i ? " data-on" : ""}>${esc(x)}</button>`).join("")}</div>
          <span class="rw-free rw-dim">Or type your own answer…</span>
          <div class="rw-popts">${step === "1" ? `<button class="ax-btn solid" data-ui="rw-qs=2">Next</button>` : `<button class="ax-btn" data-ui="rw-qs=1">Back</button><button class="ax-btn solid" data-act="approve">Submit</button>`}<button class="ax-btn quiet rw-far" data-act="approve">Don't answer</button></div></div>`
      }
      if (v === "plan approval") {
        const show = on("rw-pshow")
        return `<div class="th-perm rw-perm" data-v="plan"><span class="q">${RI.plan}<span>Plan ready for review</span></span>
          <div class="rw-prose rw-scroll${show ? " rw-full" : ""}"><ol><li>Add <code>compactTurn</code> beside <code>coalescedPage</code>.</li><li>Run the journal tests.</li><li>Guard the resume cursor with <code>compactedFrom &lt; cursor</code>.</li></ol></div>
          ${fold("rw-pshow", "Show the plan", "Hide the plan")}
          <div class="rw-popts"><button class="ax-btn solid" data-act="approve"><kbd>1</kbd>Approve</button><button class="ax-btn quiet rw-far" data-act="approve"><kbd>2</kbd>Reject</button></div></div>`
      }
      if (v === "grouped") {
        const other = { id: ev.id + "-g", k: "read", target: "Read server/src/replay.ts" }
        return `<div class="th-perm rw-perm" data-v="grouped"><span class="q">${I.shield}<span>2 permissions needed</span></span>${permCard(ev, "", 0)}${permCard(other, "Audit journal readers", 3)}
          <div class="rw-popts"><button class="ax-btn solid" data-act="approve">Allow all (2)</button><button class="ax-btn quiet rw-far" data-act="approve">Reject all (2)</button></div></div>`
      }
      return `<div class="th-perm rw-perm" data-v="permission">${permCard(ev, "", 0)}</div>`
    }

    /* ── A run's gate: approval, timer, signal ── */
    o.gate = (g) => {
      const kind = g.kind || "approval"
      if (kind === "timer") return `<div class="ax-gate rw-gate" data-kind="timer"><span class="q">${I.clock}<span>${esc(g.text)}</span></span><span class="rw-count">in ${esc(g.left)}</span></div>`
      if (kind === "signal") {
        const st = ui("rw-sig")
        return `<div class="ax-gate rw-gate" data-kind="signal"><span class="q">${X.send}<span>${esc(g.text)}</span></span>
          ${st === "sent" ? `<span class="rw-badge" data-tone="ok">received</span>` : `<button class="ax-btn" ${flip("rw-sig")}>Send signal</button>`}
          ${st === "1" ? `<div class="rw-popover rw-sigpop" role="dialog" aria-label="Send a signal"><b>Send a signal</b><label>${lab("Name")}<span class="rw-input">${esc(g.name)}</span></label><label>${lab("Value")}<span class="rw-input rw-mono">{ "sha": "9f2c1e0" }</span></label><div class="rw-pills rw-endrow"><button class="ax-btn quiet" data-ui="rw-sig=">Cancel</button><button class="ax-btn solid" data-ui="rw-sig=sent">Send</button></div></div>` : ""}</div>`
      }
      return `<div class="ax-gate rw-gate" data-kind="approval"><span class="q">${I.shield}<span>${esc(g.text)}</span></span><span class="rw-count" title="When it times out, the run fails">times out in 23:58</span>${g.options.map((x, i) => `<button class="ax-btn${i ? "" : " solid"}" data-act="approve">${esc(x)}</button>`).join("")}</div>`
    }

    /* ── Budgets: Tokens, Cost, Agents, Wall time; warning at 80%, over at 100% ──
       No page calls `h.runMore` yet, so an opened run's sections follow its budgets. */
    o.budgets = (run) => {
      const hit = flag("rwRun") === "budget hit" && run.status === "failed"
      const cost = { label: "Cost", reading: hit ? "$4.10 / $5.00" : "$1.24 / $5.00", ratio: hit ? 0.82 : 0.25 }
      const list = run.budgets.slice(0, 1).concat([cost], run.budgets.slice(1))
      return `<div class="ax-budgets" role="group" aria-label="Budgets">${list
        .map((m) => `<div class="ax-meter${m.ratio >= 1 ? " rw-over" : ""}"${m.ratio >= 0.8 ? " data-warn" : ""}><div class="top"><span>${esc(m.label)}</span><span>${esc(m.reading)}</span></div><div class="bar"><i style="width:${Math.min(100, Math.round(m.ratio * 100))}%"></i></div></div>`)
        .join("")}</div>` + (lastS && lastS.run ? o.runMore(lastS) : "")
    }

    /* ── What an opened run holds beyond its steps: sections, layouts, gates ── */
    const LOGS = ["run started · ship-change", "phase Plan · Outline the change", "phase Build · 3 steps in parallel", "Guard the resume cursor · attempt 2 of 3", "gate · Merge compaction into main?", "phase Verify · Typecheck", "Resume e2e · replay from 0"]
    const layout = (run, kind) => {
      const steps = run.steps
      if (kind === "board") return `<div class="rw-board">${run.phases.map((p) => `<div class="rw-col"><span class="rw-lab">${esc(p.name)} <em>${p.done}/${p.steps.length}</em></span>${p.steps.map((x) => `<div class="rw-card" data-s="${x.state}">${h.mark(x.state)}<span class="rw-grow">${esc(x.name)}</span></div>`).join("")}</div>`).join("")}</div>`
      if (kind === "list") return `<div class="rw-list">${steps.map((x) => `<div class="rw-lrow" data-s="${x.state}">${h.mark(x.state)}<span class="rw-grow">${esc(x.name)}</span><span class="rw-dim">${esc(x.phase)}</span><span class="ax-clock">${esc(x.clock)}</span></div>`).join("")}</div>`
      if (kind === "timeline") return `<div class="rw-timeline">${steps.map((x, i) => `<div class="rw-trow" data-s="${x.state}"><span class="rw-tn">${esc(x.name)}</span><span class="rw-track"><i style="left:${Math.min(80, i * 11)}%;width:${x.state === "pending" ? 0 : x.state === "done" ? 18 : 10}%"></i></span></div>`).join("")}</div>`
      if (kind === "flowchart") return `<div class="rw-flow">${run.phases.map((p, i) => `${i ? '<i class="rw-arrow"></i>' : ""}<div class="rw-node" data-s="${p.state}"><b>${esc(p.name)}</b><span>${plural(p.steps.length, "step", "steps")}${p.id === "review" ? " · gate" : ""}</span></div>`).join("")}</div>`
      const pick = ui("rw-rp")
      const sel = steps.find((x) => x.id === pick)
      const paused = !!(lastS && lastS.paused)
      return `<div class="rw-browse">${run.phases.map((p) => `<div class="rw-phase"><div class="rw-ph">${h.mark(p.state)}<b>${esc(p.name)}</b><span class="rw-dim">${p.done}/${p.steps.length}</span>${p.state === "running" ? `<button class="rw-ib" data-act="pause" title="${paused ? "Resume the workflow" : "Pause the workflow after the steps in flight"}">${paused ? I.play : I.pause}</button>` : ""}</div>
        <div class="rw-cards">${p.steps.map((x) => `<button class="rw-card" data-s="${x.state}" data-ui="rw-rp=${pick === x.id ? "" : x.id}" aria-pressed="${pick === x.id}">${h.mark(x.state)}<span class="rw-grow">${esc(x.name)}</span><span class="rw-dim">${x.state === "pending" ? "" : '<span class="vw-tok">12.4k · </span>'}${esc(x.clock)}</span></button>`).join("")}</div></div>`).join("")}
        ${sel ? `<div class="rw-stepbody">${h.mark(sel.state)}<b>${esc(sel.name)}</b><p class="rw-p rw-dim">${esc(sel.now || (sel.state === "done" ? "Done. Wrote the change; tests pass." : sel.state === "pending" ? "Waiting for the steps before it." : ""))}</p></div>` : ""}</div>`
    }
    o.runMore = (s) => {
      const run = s.run
      if (!run) return ""
      const sec = ui("rw-rs", "steps")
      const lay = ui("rw-rl", "browse")
      const logs = LOGS.slice(0, Math.min(LOGS.length, 2 + run.done))
      const resolved = []
      if (run.done >= 1) resolved.push(["timer", "Back off 4s before attempt 2", "fired"])
      if (run.steps.some((x) => x.id === "diff" && (x.state === "running" || x.state === "done"))) resolved.push(["approval", "Merge compaction into main?", "chose Approve"])
      if (run.done >= 6) resolved.push(["signal", "ci-green", "received"])
      if (!on("rw-rm")) return `<div class="rw-runmore">${fold("rw-rm", "Steps, state and logs")}</div>`
      return `<div class="rw-runmore">${fold("rw-rm", "Steps, state and logs")}
        <div class="rw-tabs" role="tablist">${[["steps", "Steps"], ["state", "State & artifacts"], ["logs", `Logs (${logs.length})`]].map(([id, label]) => `<button role="tab" aria-selected="${sec === id}" data-ui="rw-rs=${id}">${esc(label)}</button>`).join("")}</div>
        ${sec === "steps" ? `<div class="rw-tabs rw-sub" role="tablist">${["browse", "board", "list", "timeline", "flowchart"].map((id) => `<button role="tab" aria-selected="${lay === id}" data-ui="rw-rl=${id}">${id[0].toUpperCase() + id.slice(1)}</button>`).join("")}</div>${layout(run, lay)}`
          : sec === "state" ? (run.done >= 3 ? `${lab("State")}${jsonPane({ readers: 3, cursorGuard: "compactedFrom < cursor", attempt: 2 })}${lab("Artifacts")}<div class="rw-kv"><span>diff.patch</span><b>6.1 KB</b><span>readers.json</span><b>812 B</b></div>` : `<p class="rw-p rw-dim">Nothing saved yet.</p>`)
          : `<pre class="rw-pane rw-logs">${logs.map((l, i) => `<span class="rw-ln"><b>${i + 1}</b>${esc(l)}</span>`).join("")}</pre>`}
        <div class="rw-more2">${fold("rw-gates", `Gates (${resolved.length} resolved)`)}${on("rw-gates") ? (resolved.length ? resolved.map(([k, t, r]) => `<div class="rw-lrow"><span class="rw-badge">${k}</span><span class="rw-grow">${esc(t)}</span><span class="rw-dim">${r}</span></div>`).join("") : '<p class="rw-p rw-dim">None</p>') : ""}
          ${fold("rw-args", "Arguments")}${on("rw-args") ? `<div class="rw-form"><label>${lab("target *")}<span class="rw-input">server/src/journal.ts</span></label><label>${lab("maxAttempts")}<span class="rw-input">3</span></label><label>${lab("strict")}<span class="rw-switch" data-on></span></label><label>${lab("level")}<span class="rw-input">review</span></label><label>${lab("extra (json)")}<span class="rw-input rw-mono rw-invalid">{ "skip": }</span><span class="rw-errtext">That is not valid JSON.</span></label></div>` : ""}</div>
      </div>`
    }

    /* ── A worker, opened: facts, brief, transcript peek, report ── */
    const WFACTS = { audit: { sid: "7f3c2a1e", model: "fable-5" }, review: { sid: "c41d09b2", model: "gpt-5-codex" } }
    const REPORT = { audit: [["replay.ts:88", "replayFrom", "move by seq"], ["thread-socket.ts:214", "progress meter", "count seqs"], ["journal.ts:301", "windowOf", "move by seq"]] }
    o.workerBody = (a) => {
      const going = a.state === "running"
      const f = WFACTS[a.id] || { sid: "00000000", model: "fable-5" }
      const brief = on("rw-wb-" + a.id)
      const all = on("rw-we-" + a.id)
      const rawRep = on("rw-wr-" + a.id)
      const acts = a.acts || []
      const hidden = going && !all && acts.length > 3 ? acts.length - 3 : 0
      const shown = hidden ? acts.slice(-3) : acts
      const rep = REPORT[a.id]
      const stop = ui("rw-ws-" + a.id)
      return `<div class="th-wbody rw-wbody">
        <div class="rw-facts"><span title="Session id">${X.bot}${f.sid}</span><span>${esc(a.kind)}</span><span>${esc(f.model)}</span><span>in daedalus-harness</span><span class="vw-tok">${esc(a.tokens)} tokens</span></div>
        ${going && a.now ? `<div class="rw-activity shimmer">${esc(a.now)}</div>` : ""}
        <div>${lab("Brief")}<p class="ax-text${brief ? "" : " rw-clamp"}">${h.md(a.brief)}</p>${fold("rw-wb-" + a.id, "Show full brief", "Show less")}</div>
        <div class="rw-rail">${hidden ? `<button class="rw-fold rw-small" data-ui="rw-we-${a.id}=1">${hidden} earlier steps</button>` : ""}${shown.map((t, i) => {
          const k = /^Search/.test(t) ? "search" : "read"
          return `<div class="rw-railrow">${o.step({ id: a.id + "-t" + i, t: "step", k, title: k === "search" ? "Search" : "Read", target: t.replace(/^(Search|Read) /, ""), meta: "", state: going && i === shown.length - 1 ? "running" : "done" })}</div>`
        }).join("")}${going ? `<div class="rw-logo"><span class="rw-orb"></span><span class="shimmer">Working…</span></div>` : ""}</div>
        ${going ? "" : `<div>${lab("Report")}<button class="rw-fold rw-small" ${flip("rw-wr-" + a.id)}>${rawRep ? "Show formatted" : "Show raw JSON"}</button>
          ${rawRep ? jsonPane(rep ? { readers: rep.map(([at, name, fix]) => ({ at, name, fix })) } : { report: a.report })
          : rep ? `<div class="rw-table" style="--cols:3"><span>at</span><span>reader</span><span>fix</span>${rep.map((r) => r.map((c) => `<b>${esc(c)}</b>`).join("")).join("")}</div>` : `<p class="ax-text">${h.md(a.report)}</p>`}</div>`}
        <div class="th-wfoot">${o.ask(a)}<span class="spacer"></span>${going ? `<button class="ax-btn quiet" data-ui="rw-ws-${a.id}=1" title="Stop this subagent">${I.stop}${stop ? "Stopping…" : "Stop"}</button>` : ""}<button class="ax-btn">${I.open}Open thread</button></div>
      </div>`
    }
    /* The activity list pages draw inside a worker: its facts line follows it. */
    /* `acts` is the stage's own (`h.acts`): the story's helpers never had one. */
    const baseActs = o.acts || h.acts
    o.acts = (list, isLive) => {
      const a = lastS && lastS.agents ? lastS.agents.find((x) => x.acts === list) : null
      if (!a) return baseActs(list, isLive)
      const f = WFACTS[a.id] || {}
      return baseActs(list, isLive) + `<div class="rw-facts rw-small"><span>${X.bot}${esc(f.sid || "")}</span><span>${esc(f.model || "")}</span><span>in daedalus-harness</span>${isLive ? '<span class="shimmer">Working…</span>' : ""}</div>`
    }

    /* ── The turn's foot: time, tokens with their popover, sources ── */
    const TOK = {
      a: { inp: "5.1k", cache: "3.9k", out: "1.1k", pct: "64%", time: "21s", speed: "52 tok/s", first: "1.2s", cost: "$0.04", reqs: 3 },
      b: { inp: "33.8k", cache: "21.6k", out: "7.5k", pct: "64%", time: "2m 59s", speed: "41 tok/s", first: "1.4s", cost: "$0.31", reqs: 11 },
    }
    const sources = (t) => {
      const open = on("rw-srcs-" + t.id)
      const sites = [["sqlite.org", "read", "Write-Ahead Logging"], ["martinfowler.com", "cited", "Segmented Log"], ["kafka.apache.org", "cited", "Log Compaction"], ["github.com", "read", "rocksdb/wiki: Compaction"], ["postgresql.org", "read", "WAL Internals"]]
      return `<div class="rw-sources vw-src"><button class="rw-srchead" ${flip("rw-srcs-" + t.id)} aria-expanded="${open}"><span class="rw-lab">Sources</span><span class="rw-faces">${sites.slice(0, 3).map((s) => face(s[0])).join("")}<i>+2</i></span><span class="rw-grow">5 sites · 6 pages</span><span class="rw-dim rw-hide-n">1 search · 1 page read</span>${X.chev}</button>
        ${open ? `<div class="rw-sites">${sites.map(([host, how, title]) => `<div class="rw-site">${face(host)}<span class="rw-grow"><b>${esc(host)}</b> <span class="rw-dim">${esc(title)}</span></span><span class="rw-badge">${how}</span></div>`).join("")}</div>` : ""}</div>`
    }
    o.foot = (t) => {
      const k = TOK[t.id] || TOK.b
      const pop = on("rw-tk-" + t.id)
      const tab = ui("rw-tkt-" + t.id, "requests")
      const files = t.foot.files ? `<i></i><span>${plural(t.foot.files, "file", "files")} changed</span>` : ""
      return `<div class="th-foot rw-foot">${I.clock}<span title="Turn time">${esc(t.foot.dur)}</span><i></i><span>${plural(t.foot.steps, "step", "steps")}</span>${files}<i></i>
        <button class="rw-tokbtn vw-tok" ${flip("rw-tk-" + t.id)} aria-expanded="${pop}" title="This turn">${X.coins}<span>${esc(t.foot.tokens)}</span><span class="rw-dim rw-hide-n">· ${k.speed} · ${k.pct} cache</span></button>
        ${pop ? `<div class="rw-popover rw-tokpop vw-tok" role="dialog" aria-label="This turn"><div class="rw-pophead"><b>This turn</b><button class="rw-ib" data-ui="rw-tk-${t.id}=" aria-label="Close">${I.x}</button></div>
          <div class="rw-tabs rw-sub" role="tablist">${["requests", "time", "window"].map((x) => `<button role="tab" aria-selected="${tab === x}" data-ui="rw-tkt-${t.id}=${x}">${x[0].toUpperCase() + x.slice(1)}</button>`).join("")}</div>
          ${tab === "requests" ? `<div class="rw-kv"><span>Input</span><b>${k.inp}</b><span>Cache read</span><b>${k.cache}</b><span>Output</span><b>${k.out}</b><span>Billed tokens</span><b>${esc(t.foot.tokens)}</b><span>Requests</span><b>${k.reqs}</b><span>Cost</span><b>${k.cost}</b></div>`
            : tab === "time" ? `<div class="rw-kv"><span>Time</span><b>${k.time}</b><span>Speed</span><b>${k.speed}</b><span>First token</span><b>${k.first}</b><span>Model writing</span><b>62%</b><span>Running tools</span><b>31%</b></div>`
            : `<div class="rw-kv"><span>Window</span><b>${lastS ? lastS.context : 30}% of 200k</b><span>Cache</span><b>${k.pct}</b></div><span class="rw-dim rw-small">Window reading · split is the whole turn's</span>`}</div>` : ""}
      </div>${t.id === "a" ? sources(t) : ""}`
    }

    /* ── Suggestions under an answer, by kind ── */
    o.sugg = (t) => {
      const picked = ui("rw-pick-" + t.id)
      const more = on("rw-sm-" + t.id)
      const pick = (id) => `data-ui="rw-pick-${t.id}=${id}"`
      const files = ["server/src/replay.ts", "server/src/journal.ts", "docs/plans/journal-compaction.md", "server/src/session-journal.test.ts", "client/src/lib/thread-socket.ts", "CHANGELOG.md"]
      const cap = (icon, text) => `<span class="rw-cap">${icon}${esc(text)}</span>`
      const rest = on("rw-sx-" + t.id)
      return `<div class="th-sugg rw-sugg">
        <div class="rw-sg">${cap(I.spark, "Next")}<div class="rw-cards2">${t.sugg.map((x, i) => `<div class="rw-scard"><button class="rw-spick" ${pick("p" + i)}><kbd>${i + 1}</kbd><span>${esc(x)}</span></button><button class="rw-ib rw-fork" ${pick("f" + i)} title="Fork this thread at this answer and send it there">${I.branch}<span class="rw-hide-n">Fork &amp; send</span></button></div>`).join("")}</div></div>
        <div class="rw-sg">${cap(RI.shell, "Project commands")}<div class="rw-tilesrow"><button class="rw-tile2" ${pick("c0")}><code>pnpm test:session-journal</code></button><button class="rw-tile2" ${pick("c1")}><code>pnpm exec tsc --noEmit</code></button></div></div>
        ${rest ? `<div class="rw-sg">${cap(RI.message, "Reply")}<button class="rw-lrow rw-btnrow" ${pick("r0")}>Yes, merge it</button><button class="rw-lrow rw-btnrow" ${pick("r1")}>Not yet, rerun Verify first</button></div>
        <div class="rw-sg">${cap(X.file, "Files")}${files.slice(0, more ? 6 : 4).map((f, i) => `<button class="rw-lrow rw-btnrow" ${pick("x" + i)}><span class="rw-path">${esc(f)}</span></button>`).join("")}${more ? "" : `<button class="rw-fold rw-small" data-ui="rw-sm-${t.id}=1">2 more</button>`}</div>
        <div class="rw-sg">${cap(X.bot, "Ask another agent")}<div class="rw-lrow"><span class="ax-ask"><i>C</i>Codex · Default</span><span class="rw-grow">Review the compaction diff</span><button class="ax-btn" ${pick("a0")}>Ask now</button><button class="rw-ib" ${pick("cfg")} title="Configure">${I.gear}</button></div></div>` : ""}
        ${fold("rw-sx-" + t.id, "Replies, files and agents", "Fewer suggestions")}
        ${picked ? `<span class="rw-dim rw-small">${picked[0] === "f" ? "Forked this thread and sent it there" : picked === "a0" ? "Asked Codex · Default" : picked === "cfg" ? "Configure the ask: agent, profile, model" : "Filled into the composer"}</span>` : ""}
      </div>`
    }

    /* ── A setting a person changed: the gear row ── */
    const OLD = { effort: { high: "medium" } }
    const baseNotice = o.notice
    o.notice = (text) => {
      const m = /^(\w[\w ]*?) (?:set|changed) to (.+)$/.exec(String(text))
      if (!m) return baseNotice(text)
      const key = m[1].toLowerCase()
      const val = m[2]
      const was = (OLD[key] && OLD[key][val]) || (D.CONFIG[key] !== undefined && D.CONFIG[key] !== val ? D.CONFIG[key] : "")
      return `<div class="th-notice rw-cfg vw-note">${I.gear}<span>${esc(m[1])}</span>${was ? `<s>${esc(was)}</s>${X.chev}` : ""}<b>${esc(val)}</b></div>`
    }
    const delta = () => `<div class="th-notice rw-cfg vw-note">${I.gear}<span>MCP servers</span><span class="rw-add">+github</span><span class="rw-add">+linear</span><span class="rw-del">-figma</span><span class="rw-dim">2 unchanged</span></div>`
    const taskCard = (s) => {
      const bad = s.run.status === "failed"
      const open = on("rw-tn")
      return `<div class="rw-tasknote${bad ? " rw-bad" : ""}" role="status"><div class="rw-errtop">${bad ? I.alert : I.bell}<b>Background task finished</b><span class="rw-dim">ship-change</span></div>
        <span class="rw-dim rw-small">${s.run.done}/${s.run.total} steps · ${esc(s.run.clock)}<span class="vw-tok"> · 412k tokens</span></span>
        ${bad ? `<div class="rw-pills"><span class="rw-badge" data-tone="bad">Resume e2e failed</span><span class="rw-p">replay started at the cursor, expected 0</span></div>` : ""}
        ${fold("rw-tn", "Show result", "Hide result")}${open ? `<pre class="rw-pane">${esc(bad ? "Resume e2e: FAIL at seq 412" : "Typecheck: ok\nResume e2e: ok (replay from 0)")}</pre><span class="rw-dim rw-small rw-path">.daedalus/tasks/bg-7f3c/</span>` : ""}</div>`
    }
    const baseNotices = o.notices
    o.notices = (s) => {
      const out = [baseNotices(s)]
      if (s.run && s.run.status === "cancelled") {
        out.push(`<div class="th-notice rw-noteact"><span>Turn cancelled</span>${on("rw-cont") ? '<span class="rw-dim">Continuing…</span>' : `<button class="ax-btn" data-ui="rw-cont=1">Continue</button>`}</div>`)
      }
      if (s.beat >= 12 && s.run && s.run.settled) out.push(taskCard(s))
      if (s.beat >= 13) out.push(delta())
      return out.join("")
    }
  })
})()
