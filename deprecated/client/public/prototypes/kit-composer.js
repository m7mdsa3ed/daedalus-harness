/* ── kit-composer: the composer, whole ──
   Owns `TH.story.dock`. Starts from `TH.composer` and keeps its contracts: the
   page's `v.above` and `v.foot` slots, `h.banner(s)`, `h.panel(s)` above the card
   when a panel is open as a sheet, the card named `composer`, the typed text and
   each queued row named `msg-<id>`, attachments `att-<n>`, the staged card
   `staged`, the settings pill and its menu `cfg`, each panel reading
   `ind-<tab>` (absent while its panel is open), `data-act="next"` on send, and
   the story's `pick:`, `apply`, `cancel` actions.

   What the real composer adds on top, each reachable by a click inside it: the
   `+` menu and everything it opens, the strip above the card (one panel at a
   time, a tab rail when several items exist), the editor's own features, the
   voice key and the call bar that replaces the card, enhance, every run control,
   the "Up next" queue, the staged-settings tiles, every footer reading with its
   popover, the complete settings menu and the draft composer (`s.draft`).

   UI keys are all `cp-*` except the shared `cfg` and `panel`. Classic script,
   after `shared-thread.js`; no listeners, no timers. */
(function () {
  const I = TH.I
  const ic = TH.ic
  const D = TH.data
  const esc = TX.esc
  const md = (t) => esc(t).replace(/`([^`]+)`/g, "<code>$1</code>")
  const FENCE = "\u0060\u0060\u0060"

  /* ── Icons this kit adds ── */
  const C = {
    at: ic('<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>'),
    slash: ic('<path d="M15 4 9 20"/>'),
    code: ic('<path d="m8 8-4 4 4 4M16 8l4 4-4 4"/>'),
    hist: ic('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>'),
    target: ic('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>'),
    trash: ic('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'),
    folder: ic('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>'),
    camera: ic('<path d="M4 8h3l2-3h6l2 3h3v11H4Z"/><circle cx="12" cy="13" r="3.5"/>'),
    phone: ic('<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/>'),
    screen: ic('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'),
    caret: ic('<path d="m6 9 6 6 6-6"/>'),
    back: ic('<path d="m15 18-6-6 6-6"/>'),
    more: ic('<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>'),
    grow: ic('<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>'),
    shrink: ic('<path d="M4 14h6v6M20 10h-6V4M10 14l-7 7M14 10l7-7"/>'),
    film: ic('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 5v14M17 5v14M3 9h4M17 9h4M3 15h4M17 15h4"/>'),
    link: ic('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'),
    quote: ic('<path d="M7 7h4v4H7c0 3 1 4 3 5M14 7h4v4h-4c0 3 1 4 3 5"/>'),
    paste: ic('<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4V3h6v1M9 10h6M9 14h6M9 18h3"/>'),
    bookmark: ic('<path d="M6 3h12v18l-6-4-6 4Z"/><path d="M12 7v6M9 10h6"/>'),
    grip: ic('<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>'),
    pen: ic('<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
    crop: ic('<path d="M6 2v14a2 2 0 0 0 2 2h14M18 22V8a2 2 0 0 0-2-2H2"/>'),
    lock: ic('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
    peak: ic('<path d="M3 18 9 9l4 5 3-4 5 8Z"/>'),
    server: ic('<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>'),
    wand: ic('<path d="m4 20 11-11"/><path d="m14 4 1 2 2 1-2 1-1 2-1-2-2-1 2-1Z"/>'),
    tree: ic('<circle cx="6" cy="6" r="2"/><circle cx="18" cy="6" r="2"/><circle cx="12" cy="18" r="2"/><path d="M6 8v2a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8M12 12v4"/>'),
    book: ic('<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2Z"/><path d="M4 19V5"/>'),
    hat: ic('<path d="M3 15h18M6 15l1.5-8h9L18 15M9 19a3 3 0 0 0 6 0"/>'),
    tag: ic('<path d="M3 12V4h8l10 10-8 8Z"/><circle cx="7.5" cy="8.5" r="1.2"/>'),
    sliders: ic('<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>'),
  }

  /* ── The words this kit adds (the app's own wherever it has them) ── */
  const LONG =
    "Compact closed turns in the journal. After `turn_ended`, rewrite each run of streamed chunks as the one event a read would send, at the run's last seq, and drop the rest of the run's rows. Seq gets gaps and is never renumbered, so every reader has to move by seq, never by row count: audit `replayFrom`, the replay's progress meter and `windowOf`. A resume whose cursor lands inside a compacted run must be answered as a fresh replay from 0, and a cursor equal to the run's last seq is already past it. Never compact under a replay that holds `holdRead`. Prove it with an e2e that resumes at seq 412, inside a compacted run."
  const GHOST = " Then add a CHANGELOG line under Unreleased."
  const ENH =
    "Compact closed turns in the session journal: after each turn ends, rewrite its runs at their last seq. Then prove, with an e2e, that a resume whose cursor lands inside a compacted run replays from 0."
  const DICT = "move the progress meter to seq as well"
  const HIST = [
    ["Where does the journal get merged today?", "12m", "Journal compaction"],
    ["why does the replay start at the cursor and not at 0", "2h", "Resume bug"],
    ["add a regression test for compactTurn", "yesterday", "Journal compaction"],
    ["rename windowOf to seqWindow everywhere", "3d", "Reader audit"],
    ["write the CHANGELOG line for the peak indicator", "5d", "Peak pricing"],
  ]
  const GOAL = "Compact closed turns and keep every resume correct"
  const EXTRA_Q = { id: "cpq", kind: "msg", text: "then bump the API version if the replay shape changed", files: ["schema.diff"] }
  const NOTE_Q = { id: "cpn", kind: "task", text: "ship-change settled: 7 steps in 6:39" }
  const DEF = { profile: "Default", persona: "Refactorer", agent: "Daedalus Agent", sandbox: "workspace-write" }
  const LABEL = { model: "Model", effort: "Effort", mode: "Mode", profile: "Profile", persona: "Persona", agent: "Agent", sandbox: "Sandbox" }
  const PASTES = [
    { n: 1, lines: 48, chars: "2.1k", head: ["FAIL  resume inside a compacted run", "  expected a replay from 0, got one from seq 412", "  at replayFrom (replay.ts:88)"] },
    { n: 2, lines: 12, chars: "640", head: ['{ "cursor": 412, "compactedFrom": 398 }'] },
  ]
  const ATT_SETS = {
    1: [
      { n: "replay-trace.png", k: "img", st: "up", pct: 62, size: "1.2 MB" },
      { n: "cursor-diagram.png", k: "img", st: "ok", size: "640 KB" },
      { n: "acp-spec.html", k: "file", st: "ok", link: true, size: "88 KB" },
      { n: "trace.har", k: "file", st: "err", size: "9.8 MB" },
    ],
    2: [
      { n: "replay-trace.png", k: "img", st: "ok", size: "1.2 MB" },
      { n: "cursor-diagram.png", k: "img", st: "ok", size: "640 KB" },
      { n: "acp-spec.html", k: "file", st: "ok", link: true, size: "88 KB" },
      { n: "trace.har", k: "file", st: "ok", size: "9.8 MB" },
    ],
    lib: [{ n: "compaction-notes.md", k: "file", st: "ok", lib: true, size: "12 KB" }],
    rec: [{ n: "screen-recording.webm", k: "video", st: "ok", size: "4.1 MB", dur: "0:42" }],
  }
  /* What a change costs, as `lib/config-cost.ts` says it: [restarts, sentence]. */
  const COST = {
    profile: [true, "Restarts the agent. The prompt cache starts over on another provider."],
    model: [false, "No restart, but the prompt cache starts over: it is per model."],
    effort: [false, "No restart. Some providers drop the cached history when the thinking budget changes."],
    mode: [false, "No restart."],
    sandbox: [false, "No restart."],
    persona: [false, "No restart, and the prompt cache is kept: the change rides your next message."],
    mcp: [true, "Restarts the agent. The prompt cache starts over: the tool list heads the prompt."],
    tools: [true, "Restarts the agent. The prompt cache starts over: the tool list heads the prompt."],
    session: [true, "Restarts the agent. The prompt cache starts over: these are system-prompt text."],
    helpers: [true, "Restarts the agent. A new model for a role keeps the cache; adding or removing a role starts it over."],
  }
  const LOST = { profile: 1, model: 1, mcp: 1, tools: 1, session: 1 }
  /* What a running turn can take as it is; the rest waits for a spawn. */
  const STEERABLE = { model: 1, effort: 1, mode: 1, sandbox: 1 }
  const MODELS = [
    { id: "fable-5", detail: "200k context · $1.25 / $5.00 per Mtok", rec: true },
    { id: "fable-5-fast", detail: "200k context · $0.40 / $1.60 per Mtok" },
    { id: "opus-lite", detail: "100k context · $0.20 / $0.80 per Mtok" },
  ]
  const MODES = { Ask: "Asks before every edit and command", Auto: "Edits and runs, asks for risky commands", Plan: "Reads and plans, changes nothing" }
  const MCP = [
    { id: "harness", name: "Harness", status: "Built in", on: true },
    { id: "agents", name: "Agents", status: "Built-in", on: true, locked: "required by Daedalus Agent" },
    { id: "github", name: "GitHub", status: "Connected", on: true },
    { id: "bugsnag", name: "Bugsnag", status: "Needs authorization", on: false },
    { id: "clickup", name: "ClickUp", status: "Not checked yet", on: false },
  ]
  const SKILLS = [["design", "design-taste-frontend", true], ["art", "algorithmic-art", false], ["graph", "graphify", true]]
  const COMMANDS = [["changelog", "/changelog", true], ["reviewpr", "/review-pr", false]]
  const SUGGEST = [["followup", "Follow-up prompts", true], ["commands", "Project commands", true], ["replies", "Quick replies", true], ["files", "Files", false], ["ask", "Ask another agent", false]]
  const UIG = [["layout", "Layout", true], ["text", "Text", true], ["interactive", "Interactive", true], ["developer", "Developer", true], ["diagrams", "Diagrams", false], ["numbers", "Numbers", true], ["media", "Media", false]]
  const PROJECTS = [
    ["This server", ["daedalus-harness", "acp-sdk", "notes", "website", "infra-scripts", "design-system", "evals", "docs-site"]],
    ["studio-box", ["ml-evals", "render-farm"]],
  ]
  const REPOS = { "daedalus-harness": 1, "acp-sdk": 1, website: 1, "infra-scripts": 1, "design-system": 1, evals: 1, "docs-site": 1, "ml-evals": 1 }

  const clock = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`
  const span = (m) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`)
  const cap = (k) => LABEL[k] || k[0].toUpperCase() + k.slice(1)
  /* One key is a `data-ui`; several are one `cpui` action, so an opener can
     close what it replaces in the same click. */
  const set = (pairs) => {
    const keys = Object.keys(pairs)
    if (keys.length === 1) return `data-ui="${keys[0]}=${pairs[keys[0]]}"`
    return `data-act="cpui:${keys.map((k) => `${k}=${pairs[k]}`).join(";")}"`
  }
  const kbd = (t) => `<kbd class="cp-kbd">${esc(t)}</kbd>`

  /* ── What one paint of the composer knows ── */
  function ctx(s, v, h) {
    const u = (k, f) => h.ui(k, f === undefined ? "" : f)
    const f = s.flags || {}
    const x = { s, v, h, u, f, c: s.composer }
    x.conv = f.cpkind === "conversation"
    x.steerFirst = f.cpkind === "steer first"
    x.draft = !!s.draft
    x.open = u("panel")
    x.sheet = !!x.open && v.panels !== "side" && v.panels !== "own"
    x.cfg = u("cfg") === "1"
    x.m = x.cfg ? "" : u("cp-m")
    x.voice = u("cp-v")
    x.vm = u("cp-vm", "note")
    x.inCall = x.voice === "call" || x.voice === "call-muted"
    x.held = !!(s.tail && s.tail.kind === "held")
    x.pausedTurn = !!s.turnActive && u("cp-pz") === "1"
    x.still = x.held || x.pausedTurn || !!s.paused
    x.cur = (k) => (s.config[k] !== undefined ? s.config[k] : DEF[k])
    x.picked = (k) => (s.staged && s.staged[k] !== undefined ? s.staged[k] : x.cur(k))
    x.idleStarted = !x.draft && !s.turnActive
    x.project = x.draft ? (u("cp-ps") === "switched" ? "daedalus-harness" : u("cp-proj", "notes")) : "daedalus-harness"
    x.queue = queueOf(x)
    x.box = boxOf(x)
    x.att = attOf(x)
    x.pastes = x.box.fill === "chips" ? PASTES : []
    x.uploading = x.att.extra.some((a) => a.st === "up")
    x.readings = readingsOf(x)
    return x
  }

  /* ── The queue: what waits for the turn, at its foot ── */
  function queueOf(x) {
    const { s, u } = x
    const all = x.c.queue.map((q) => Object.assign({ kind: "msg" }, q))
    if (s.beat >= D.TURN_ENDS) all.push(EXTRA_Q)
    if (s.beat === D.NEXT_TURN) all.push(NOTE_Q)
    if (s.staged && s.turnActive && !x.draft) {
      all.push({ id: "cps", kind: "setting", text: Object.entries(s.staged).map(([k, val]) => `${cap(k)} to ${val}`).join(", ") })
    }
    x.edited = all.find((r) => r.kind === "msg" && r.id === u("cp-qe")) || null
    let rows = all.filter((r) => r.id !== u("cp-qx") && r !== x.edited)
    const msgs = rows.filter((r) => r.kind === "msg")
    /* Stop with an empty box takes the newest queued message back into it. */
    x.reclaimed = u("cp-rc") === "1" && s.turnActive && msgs.length && !x.edited ? msgs[msgs.length - 1] : null
    if (x.reclaimed) rows = rows.filter((r) => r !== x.reclaimed)
    return x.conv ? [] : rows
  }

  /* ── The box: what is typed, or why it waits ── */
  function boxOf(x) {
    const { u, f, h } = x
    const own = x.edited || x.reclaimed
    const fill = u("cp-t", f.cpbox === "long" ? "long" : f.cpbox === "loaded" ? "chips" : "")
    let base = own ? { id: own.id, text: own.text } : x.c.text
    if (fill === "clear") base = null
    const typed = (t) => `<span class="cp-typed" style="${h.vt("msg-" + t.id, "morph")}">${esc(t.text)}</span>`
    const out = (html, len, extra) => Object.assign({ fill, html, has: true, len }, extra)
    const trig = { mention: "@", slash: "/", bang: "!" }[x.m]
    if (trig) {
      const lead = x.m === "mention" && base ? typed(base) + " " : ""
      return out(`${lead}<span class="cp-tok">${trig}</span><i class="ax-caret"></i>`, (lead ? base.text.length : 0) + 1, { fill: "trigger" })
    }
    if (x.m === "walk") {
      const at = Math.min(+u("cp-wi", "0") || 0, HIST.length - 1)
      return out(esc(HIST[at][0]), HIST[at][0].length, { fill: "walk" })
    }
    const text = base ? base.text.length : 0
    switch (fill) {
      case "chips": {
        const lead = base ? typed(base) : esc("Check this against the spec")
        const atom = (a, icon, label, title) => `<span class="cp-atom" data-a="${a}" title="${esc(title)}">${icon}<span>${label}</span><i class="cp-ax" title="Remove">${I.x}</i></span>`
        const atoms = [
          atom("paste", C.paste, "Pasted text #1", "48 lines, 2.1k characters. Expand to edit it inline"),
          atom("quote", C.quote, "In coalescedPage (session-journal.ts:140)…", "In coalescedPage (session-journal.ts:140). An open turn's streamed chunks are merged when they are read"),
          atom("mention", C.at, "server/src/replay.ts", "server/src/replay.ts · 214 lines"),
          atom("link", C.link, "<b>Session setup</b> agentclientprotocol.com", "https://agentclientprotocol.com/protocol/session-setup"),
        ]
        return out(`${lead} ${atoms.join(" ")}`, text + 2240)
      }
      case "long":
        return out(`${md(LONG)}<span class="cp-ghost">${esc(GHOST)}</span><i class="ax-caret"></i>`, LONG.length, { ghost: true })
      case "long-acc":
        return out(`${md(LONG + GHOST)}<i class="ax-caret"></i>`, LONG.length + GHOST.length)
      case "code":
        return out(`<pre class="cp-code">${FENCE}ts\n<i class="ax-caret"></i>\n${FENCE}</pre>`, 8)
      case "hist": {
        const at = Math.min(+u("cp-hp", "0") || 0, HIST.length - 1)
        return out(esc(HIST[at][0]), HIST[at][0].length)
      }
      case "enhancing":
        return out(`<span class="cp-dim">${base ? typed(base) : esc(D.U_B)}</span>`, text || D.U_B.length, { enhancing: true })
      case "enh":
        return out(esc(ENH), ENH.length)
      case "dict":
        return out(`${base ? typed(base) + " " : ""}${esc(DICT)}`, text + DICT.length + 1)
      case "slash":
        return out(`<span class="cp-tok">/github:create_issue</span> <span class="cp-arg">&lt;title&gt; &lt;body&gt;</span>`, 21)
      case "bang":
        return out(`<span class="cp-tok">!pnpm test:session-journal</span><span class="cp-arg">runs in the project, not sent to the agent</span>`, 26)
      default:
        return base ? out(typed(base), text) : { fill, html: "", has: false, len: 0 }
    }
  }

  function attOf(x) {
    const st = x.u("cp-att", x.f.cpbox === "loaded" ? "1" : "")
    const none = st === "none" || x.box.fill === "clear" || x.conv
    return { st, story: none ? [] : x.c.files, extra: none ? [] : ATT_SETS[st] || [] }
  }

  /* ── The readings in the foot ── */
  function readingsOf(x) {
    const { s, u } = x
    if (x.conv) return []
    const out = []
    const g = u("cp-g")
    if (g && !x.draft) {
      const failed = !!s.run && s.run.status === "failed"
      const st = g === "paused" ? "Paused" : x.held || (s.beat >= 12 && failed) ? "Blocked" : s.beat >= 12 ? "Complete" : "Active"
      const tone = { Active: "run", Paused: "wait", Blocked: "bad", Complete: "done" }[st]
      out.push({ id: "goal", icon: C.target, label: `Goal · ${st}`, tone, title: `Goal, ${st}: ${GOAL}`, st })
    }
    const planned = s.turns.find((t) => t.plan && t.latest)
    if (planned && !x.draft) {
      const done = planned.plan.filter((td) => td.done).length
      out.push({ id: "todo", icon: `<span class="cp-ring" style="--p:${Math.round((done / planned.plan.length) * 100)}%"></span>`, label: `${done}/${planned.plan.length}`, title: "Checklist", plan: planned.plan })
    }
    const live = s.agents.filter((a) => a.state === "running").length + (s.run ? s.run.live.length : 0)
    if (s.agents.length && !x.draft) {
      out.push({ id: "agents", panel: "agents", icon: I.users, label: live ? `${live} agents running` : `${s.agents.length + (s.run ? 1 : 0)} agents`, count: live || "", tone: live ? "run" : "", title: "Agents" })
    }
    if ((s.changes.length || s.editing) && !x.draft) {
      out.push({ id: "changes", panel: "changes", icon: I.diff, label: s.changes.length ? `${s.changes.length} ${s.changes.length === 1 ? "file" : "files"}` : "…", count: s.changes.length || "", title: "Changes" })
    }
    if (!x.draft) out.push({ id: "repo", icon: I.branch, label: "main", title: "Branch: main · 3 uncommitted" })
    const pk = peakOf(x)
    if (pk) out.push({ id: "peak", icon: C.peak, label: pk.face, tone: pk.peak ? "warn" : "muted", title: `${pk.phase}: ${pk.face}`, pk })
    if (!x.draft) {
      const cx = contextOf(x)
      out.push({ id: "details", panel: "details", keep: true, icon: `<span class="cp-ring" data-warn="${cx.warn}" style="--p:${cx.pct}%"></span>`, label: cx.face, tone: cx.warn ? "warn" : "", title: "Context window", cx })
    }
    return out
  }

  function peakOf(x) {
    if (x.cur("model") === "opus-lite") return null
    const mins = 22 + 4 * x.s.beat
    const peak = mins >= 60
    const left = peak ? 120 - (mins - 60) : 60 - mins
    const hour = peak ? 14 : 13
    const now = `${hour}:${String(peak ? mins - 60 : mins).padStart(2, "0")}`
    return { peak, phase: peak ? "Peak" : "Off-peak", face: peak ? `Peak · ${span(left)} left` : `Peak in ${span(left)}`, now, hour, next: peak ? "16:00 (14:00 UTC)" : "14:00 (12:00 UTC)" }
  }

  function contextOf(x) {
    const { s } = x
    const tokens = s.context * 2000
    const win = x.cur("model") === "opus-lite" ? 100000 : 200000
    const pct = Math.min(100, Math.round((tokens / win) * 100))
    const none = s.calls === 0
    const est = s.beat === 1
    return { tokens, win, pct: none ? 0 : pct, none, est, warn: !none && pct >= 85, face: none ? "-" : `${est ? "~" : ""}${pct}%` }
  }

  /* ── The send cluster: the one right key for the state the thread is in ── */
  function keys(x) {
    const { s, box } = x
    const lock = s.opening ? "Opening this thread…" : ""
    const stop = () => {
      const back = !box.has && x.queue.some((r) => r.kind === "msg") && s.turnActive
      return `<button class="cp-k cp-stop" ${back ? 'data-ui="cp-rc=1"' : ""} title="${back ? "Stop the turn (Esc). The newest queued message comes back into the box" : "Stop the turn (Esc)"}">${I.stop}<span class="cp-lbl">Stop</span></button>`
    }
    if (box.has) {
      const why = lock || (x.uploading ? "Waiting for the upload to finish" : "")
      if (why) return `<button class="cp-send" disabled title="${esc(why)}">${I.up}</button>`
      if (s.turnActive && x.conv) return `<button class="cp-send" disabled title="One turn at a time">${I.up}</button>${stop()}`
      if (s.turnActive && (x.held || x.pausedTurn)) {
        return `<button class="cp-k solid" data-act="next" title="Add to the paused turn (Enter)">Steer</button>`
      }
      if (s.turnActive) {
        const q = `<button class="cp-k${x.steerFirst ? "" : " solid"}" data-act="next" title="Send after this turn (${x.steerFirst ? "Cmd+Enter" : "Enter"})">Queue</button>`
        const st = `<button class="cp-k${x.steerFirst ? " solid" : ""}" data-act="next" title="Steer: send this into the running turn without stopping it (${x.steerFirst ? "Enter" : "Cmd+Enter"})">Steer</button>`
        return x.steerFirst ? st + q : q + st
      }
      return `<button class="cp-send on" data-act="next" title="Send (Enter)">${I.up}</button>`
    }
    if (s.turnActive) {
      if (x.held) return `<button class="cp-k solid" data-act="clear" title="Continue the held turn">${I.play}<span class="cp-lbl">Continue</span></button>${stop()}`
      if (x.pausedTurn) return `<button class="cp-k solid" data-ui="cp-pz=" title="Resume the turn">${I.play}<span class="cp-lbl">Resume</span></button>${stop()}`
      return `${x.conv ? "" : `<button class="cp-k" data-ui="cp-pz=1" title="Pause at the next step">${I.pause}<span class="cp-lbl">Pause</span></button>`}${stop()}`
    }
    return `<button class="cp-send" disabled title="${esc(lock || "Nothing to send.")}">${I.up}</button>`
  }

  function voiceKey(x) {
    const v = x.voice
    const icon = x.vm === "call" ? C.phone : x.vm === "screen" ? C.screen : I.mic
    let act = ""
    let title = ""
    let st = ""
    if (x.vm === "note") {
      if (v === "listen") { act = 'data-ui="cp-v=trans"'; title = "Stop the note"; st = "listen" }
      else if (v === "trans") { act = set({ "cp-v": "", "cp-t": "dict" }); title = "Transcribing the note…"; st = "trans" }
      else { act = 'data-ui="cp-v=listen"'; title = "Take a voice note" }
    } else if (x.vm === "call") {
      if (x.draft) title = "Not available here"
      else { act = 'data-ui="cp-v=call"'; title = "Start a voice call" }
    } else if (v === "rec") { act = 'data-ui="cp-v=review"'; title = "Stop recording and attach it"; st = "listen" }
    else { act = 'data-ui="cp-v=rec"'; title = "Record the screen, attach it as a video" }
    const face = st === "trans" ? '<i class="ax-spin"></i>' : icon
    return `<span class="cp-voice" data-st="${st}"><button class="cp-key" ${act || "disabled"} title="${title}" aria-label="${title}">${face}</button><button class="cp-key cp-chev" ${set({ "cp-m": x.m === "voice" ? "" : "voice", cfg: "" })} title="Voice options" aria-label="Voice options">${C.caret}</button></span>`
  }

  function enhanceKey(x) {
    const b = x.box
    if (b.enhancing) return `<button class="cp-key cp-optk" data-st="busy" data-ui="cp-t=enh" title="Enhancing…" aria-label="Enhancing…"><i class="ax-spin"></i></button>`
    if (!b.has) return `<button class="cp-key cp-optk" disabled title="Enhance the prompt" aria-label="Enhance the prompt">${I.spark}</button>`
    return `<button class="cp-key cp-optk" data-ui="cp-t=enhancing" title="Enhance the prompt" aria-label="Enhance the prompt">${I.spark}</button>`
  }

  function placeholder(x) {
    const { s, u } = x
    const b = s.banner
    const lock = s.opening ? "Opening this thread…"
      : b && b.title === D.BANNERS["agent failed"].title ? "Starting the agent…"
      : b && b.title === D.BANNERS.archived.title ? "Waking the agent…"
      : u("cp-ap") === "1" && !s.turnActive ? "Applying your change…" : ""
    if (lock) return lock
    if (x.voice === "listen") return u("cp-de", "auto") === "auto" ? "Recording… stop to transcribe" : "Listening…"
    if (x.voice === "trans") return "Transcribing…"
    if (s.turnActive && (x.held || x.pausedTurn)) return "Add to the paused turn…"
    if (s.turnActive && !x.conv && !x.steerFirst) return "Queue a message…"
    return "Message the agent…"
  }

  /* ── The card ── */
  function card(x) {
    const { s, h, u, box } = x
    const c = x.c
    const expanded = u("cp-x") === "1"
    const sug = c.suggest && !u("cp-su") && !x.draft
      ? `<div class="cp-pile"><span class="cp-pi">${I.spark}</span><span class="cp-grow">Looks like a job for <b>${esc(c.suggest.persona)}</b> <span class="ax-dim">${esc(c.suggest.match)} match: ${esc(c.suggest.why)}</span></span><button class="cp-mini" data-ui="cp-su=use">Use</button><button class="cp-ib" data-ui="cp-su=x" aria-label="Dismiss">${I.x}</button></div>`
      : ""
    const meta = []
    if (box.ghost) meta.push(`<button class="cp-hint" data-ui="cp-t=long-acc" title="Take the completion (Tab)"><span class="cp-fine">${kbd("Tab")} to accept</span><span class="cp-coarse">Accept suggestion</span></button>`)
    if (box.enhancing) meta.push(`<span class="cp-note shimmer">Enhancing…</span>`)
    if (box.len >= 240) meta.push(`<span class="cp-len" title="Characters and estimated tokens">${box.len.toLocaleString("en-US")} chars · ~${Math.round(box.len / 4).toLocaleString("en-US")} tokens</span>`)
    if (box.has) meta.push(`<button class="cp-ib" data-ui="cp-x=${expanded ? "" : "1"}" title="${expanded ? "Collapse composer" : "Expand composer"}" aria-label="${expanded ? "Collapse composer" : "Expand composer"}">${expanded ? C.shrink : C.grow}</button>`)
    const run = s.turnActive ? (x.still ? "still" : "on") : ""
    return `
      <div class="composer-card cp-card" data-run="${run}" style="${h.vt("composer")}">
        ${sug}
        <div class="cp-edit">
          <button class="cp-key cp-plus" ${set({ "cp-m": x.m === "add" ? "" : "add", cfg: "" })} title="Add to the message" aria-label="Add to the message" aria-expanded="${x.m === "add"}">${I.plus}</button>
          <div class="cp-box" data-x="${expanded}" data-off="${!!s.opening}">
            <div class="cp-text">${box.has ? box.html : `<span class="cp-ph">${esc(placeholder(x))}</span>`}</div>
            ${meta.length ? `<div class="cp-meta">${meta.join("")}</div>` : ""}
          </div>
          <div class="cp-keys">${enhanceKey(x)}${voiceKey(x)}${keys(x)}</div>
        </div>
        ${foot(x)}
      </div>`
  }

  /* ── The foot: scope and settings on one side, readings on the other ── */
  function foot(x) {
    const { s, h, u, v } = x
    if (x.conv) return v.foot ? `<div class="ax-foot cp-foot"><span class="cp-spacer"></span>${v.foot(s, h)}</div>` : ""
    let scope
    if (x.draft) {
      const repo = !!REPOS[x.project]
      const wt = u("cp-wt") === "1"
      const showSug = x.project !== "daedalus-harness" && !u("cp-ps") && !u("cp-proj")
      scope = `
        <button class="cp-chip" ${set({ "cp-m": x.m === "proj" ? "" : "proj", cfg: "" })} title="Project (Alt+P)">${C.folder}<span class="cp-lbl">${esc(x.project === "none" ? "No project" : x.project)}</span>${C.caret}</button>
        ${repo ? `<button class="cp-chip" data-on="${wt}" data-ui="cp-wt=${wt ? "" : "1"}" title="Isolate in a git worktree">${C.tree}<span class="cp-lbl">${wt ? "Worktree" : "Isolate"}</span></button>` : ""}
        ${showSug ? `<span class="cp-psug" title="Your message names session-journal.ts, which lives in daedalus-harness">Looks like <b>daedalus-harness</b><button class="cp-mini" data-ui="cp-ps=switched">Switch</button><button class="cp-ib" data-ui="cp-ps=dismissed" aria-label="Dismiss the project suggestion">${I.x}</button></span>` : ""}`
    } else {
      scope = `<span class="cp-proj" title="Project"><span class="cp-mk">D</span><span class="cp-lbl">daedalus-harness</span></span>`
    }
    const meter = { low: 1, medium: 2, high: 3 }[x.cur("effort")] || 0
    const pill = x.cfg ? "" : `<button class="cp-cfgpill" data-ui="cfg=1" title="Thread settings (Alt+M)" style="${h.vt("cfg", "morph")}">${I.cpu}<span class="cp-pm">${esc(x.cur("model"))}</span><span class="cp-meter" data-l="${meter}"><i></i><i></i><i></i></span><span class="cp-lbl">${esc(x.cur("mode"))} · ${esc(x.cur("profile"))}</span></button>`
    const rds = x.readings.map((r) => reading(x, r)).join("")
    const folded = x.readings.filter((r) => !r.keep && !(r.panel && x.open === r.panel)).length
    return `
      <div class="ax-foot cp-foot">
        <span class="cp-scope">${scope}${pill}</span>
        <span class="cp-spacer"></span>
        ${v.foot ? v.foot(s, h) : ""}
        <span class="cp-rds">${rds}${folded ? `<button class="cp-rd cp-more" ${set({ "cp-m": x.m === "more" ? "" : "more", cfg: "" })} title="Thread readings" aria-label="Thread readings">${C.more}<span class="cp-bub">${folded}</span></button>` : ""}</span>
      </div>`
  }

  function reading(x, r) {
    if (r.panel && x.open === r.panel) return ""
    const popOpen = x.m === "pop-" + r.id
    /* A reading that opens a panel is that panel, shrunk; one that only opens a
       popover shares its name with the popover instead. */
    const name = r.panel ? "ind-" + r.panel : popOpen ? "" : "cp-r-" + r.id
    return `<button class="cp-rd" data-id="${r.id}"${r.keep ? " data-keep" : ""} data-tone="${r.tone || ""}" ${set({ "cp-m": popOpen ? "" : "pop-" + r.id, cfg: "" })} title="${esc(r.title)}" aria-expanded="${popOpen}"${name ? ` style="${x.h.vt(name, "morph")}"` : ""}>${r.icon}<span class="cp-lbl">${esc(r.label)}</span>${r.count ? `<span class="cp-bub">${r.count}</span>` : ""}</button>`
  }

  /* ── The strip above the card: one panel at a time ── */
  function strip(x) {
    const { u, h } = x
    const items = []
    const trans = { mention: ["Mention", C.at, "accent"], slash: ["Commands", C.slash, "accent"], bang: ["Project commands", I.exec, "accent"], walk: ["Earlier prompts", C.hist, "positive"] }[x.m]
    if (trans) items.push({ id: x.m, label: trans[0], icon: trans[1], tone: trans[2] })
    if (x.voice === "rec") items.push({ id: "rec", label: "Recording", icon: C.screen, tone: "caution" })
    const nAtt = x.att.story.length + x.att.extra.length
    if (nAtt) items.push({ id: "att", label: "Files", icon: I.clip, tone: "neutral", count: nAtt })
    if (x.pastes.length) items.push({ id: "paste", label: "Pastes", icon: C.paste, tone: "neutral", count: x.pastes.length })
    if (!items.length) return ""
    const active = trans ? items[0] : items.find((i) => i.id === u("cp-s")) || items[0]
    if (u("cp-so") === "1" && !trans) {
      return `<div class="cp-strip cp-stowed" style="${h.vt("cp-strip", "morph")}"><span class="cp-grow">${items.map((i) => `${i.icon}<span>${i.label}${i.count ? " " + i.count : ""}</span>`).join("")}</span><button class="cp-mini" data-ui="cp-so=">Show</button></div>`
    }
    const tab = (i) => (i === active ? "" : trans ? set({ "cp-m": "", "cp-s": i.id }) : `data-ui="cp-s=${i.id}"`)
    const rail = items.length > 1
      ? `<div class="cp-rail" role="tablist">${items.map((i) => `<button role="tab" data-tone="${i.tone}" aria-selected="${i === active}" ${tab(i)}>${i.icon}<span class="cp-lbl">${i.label}</span>${i.count ? `<span class="cp-bub">${i.count}</span>` : ""}</button>`).join("")}${trans ? "" : `<button class="cp-stow" data-ui="cp-so=1" title="Stow the strip" aria-label="Stow the strip">${C.caret}</button>`}</div>`
      : ""
    const body = { mention: mentionPanel, slash: slashPanel, bang: bangPanel, walk: walkPanel, rec: recPanel, att: attPanel, paste: pastePanel }[active.id](x)
    return `<section class="cp-strip" data-tone="${active.tone}" data-rail="${!!rail}" style="${h.vt("cp-strip", "morph")}">${rail}<div class="cp-sp">${body}</div></section>`
  }

  /* A completer: rows with an icon, a label, a hint, a description and a badge. */
  const completer = (title, sections, note) => `
    <div class="cp-comp">
      <div class="cp-ch"><b>${title}</b><span class="cp-fine cp-keyhint">${kbd("Up")}${kbd("Down")} move · ${kbd("Enter")} pick · ${kbd("Esc")} dismiss</span><button class="cp-ib" data-ui="cp-m=" aria-label="Dismiss">${I.x}</button></div>
      ${sections.map((sec) => `<div class="cp-sec">${sec.label ? `<span class="ax-lab">${sec.label}</span>` : ""}${sec.rows.map((r) => `
        <div class="cp-crow" data-active="${!!r.active}"><button class="cp-cmain" ${r.act}>${r.icon}<span class="cp-cl">${esc(r.label)}${r.hint ? ` <em>${esc(r.hint)}</em>` : ""}</span><span class="cp-cd">${esc(r.desc || "")}</span>${r.badge ? `<span class="cp-badge">${esc(r.badge)}</span>` : ""}${r.mark || ""}</button>${r.save ? `<button class="cp-ib" data-ui="cp-m=save-cmd" title="Save as project command" aria-label="Save as project command">${C.bookmark}</button>` : ""}</div>`).join("")}</div>`).join("")}
      ${note ? `<p class="cp-cnote">${note}</p>` : ""}
    </div>`

  function mentionPanel(x) {
    const k = x.u("cp-mk")
    const pick = set({ "cp-m": "", "cp-t": "chips" })
    const KINDS = [["", "All"], ["file", "file:"], ["thread", "thread:"], ["git", "git:"], ["mcp", "mcp:"], ["task", "task:"], ["run", "run:"], ["kb", "kb:"]]
    const SRC = {
      file: { label: "Files", rows: [["server/src/session-journal.ts", "modified"], ["server/src/journal.ts", "modified"], ["docs/plans/journal-compaction.md", ""]].map(([l, d]) => ({ icon: I.read, label: l, desc: d })) },
      thread: { label: "Threads", rows: [{ icon: C.hist, label: "Journal merge on read", hint: "thread", desc: "12m ago" }] },
      git: { label: "Git", rows: [{ icon: I.branch, label: "4f2a91c", hint: "commit", desc: "Coalesce open turns on read" }, { icon: I.branch, label: "compact-journal", hint: "branch", desc: "2 ahead of main" }, { icon: C.tag, label: "v0.41.0", hint: "tag", desc: "" }] },
      mcp: { label: "MCP", rows: [{ icon: C.server, label: "bugsnag://errors/latest", hint: "resource", desc: "attached as a file", badge: "Bugsnag" }, { icon: C.server, label: "github", hint: "server", desc: x.draft ? "links this server to the draft" : "MCP server" }] },
      task: { label: "Tasks and projects", rows: [{ icon: I.list, label: "Journal compaction", hint: "task", desc: "Board · In progress" }, { icon: C.folder, label: "acp-sdk", hint: "project", desc: "" }] },
      run: { label: "Runs, terminals, knowledge", rows: [{ icon: I.flow, label: "ship-change", hint: "run", desc: "workflow run" }, { icon: I.exec, label: "pnpm dev", hint: "term", desc: "terminal" }] },
    }
    const chips = `<div class="cp-kinds">${KINDS.map(([id, l]) => `<button aria-pressed="${k === id}" data-ui="cp-mk=${id}">${l}</button>`).join("")}</div>`
    let sections
    let note = ""
    if (k === "kb") { sections = []; note = "No matches" }
    else if (k && SRC[k]) { sections = [SRC[k]]; if (k === "file") note = "Searching files…" }
    else sections = [SRC.file, SRC.thread, SRC.git, SRC.mcp, SRC.task, SRC.run]
    sections = sections.map((sec, si) => ({ label: sec.label, rows: sec.rows.map((r, i) => Object.assign({ act: pick, active: si === 0 && i === 0 }, r)) }))
    return chips + completer("Mention", sections, note)
  }

  function slashPanel(x) {
    const pick = set({ "cp-m": "", "cp-t": "slash" })
    const sections = [
      { label: x.draft ? "Library commands" : "Commands", rows: [
        { icon: C.slash, label: "/compact", desc: "Summarise the conversation to free the window", badge: "Harness", active: true },
        { icon: C.slash, label: "/review", hint: "<focus>", desc: "Review the working tree" },
        { icon: C.slash, label: "/changelog", desc: "Add a CHANGELOG line for the staged diff" },
      ] },
    ]
    if (!x.conv) sections.push({ label: "MCP prompts", rows: [
      { icon: C.server, label: "/github:create_issue", hint: "<title> <body>", desc: "Fills the composer with the rendered prompt" },
      { icon: C.server, label: "/bugsnag:triage", hint: "<error id>", desc: "Triage one error" },
    ] })
    return completer("Commands", sections.map((sec) => ({ label: sec.label, rows: sec.rows.map((r) => Object.assign({ act: pick }, r)) })))
  }

  function bangPanel() {
    const pick = set({ "cp-m": "", "cp-t": "bang" })
    const shield = `<span class="cp-ask" title="Asks before running">${I.shield}</span>`
    return completer("Project commands", [
      { label: "Recent", rows: [
        { icon: I.exec, label: "pnpm test:session-journal", desc: "ran 4 times", save: true, active: true },
        { icon: I.exec, label: "pnpm exec tsc --noEmit", desc: "ran twice", save: true },
      ] },
      { label: "Project helpers", rows: [{ icon: I.exec, label: "Restart server", hint: "pnpm --dir server pm2:start", desc: "", mark: shield }] },
      { label: "package.json scripts", rows: [
        { icon: I.exec, label: "dev", hint: "server", desc: "tsx watch src/index.ts", save: true },
        { icon: I.exec, label: "test", hint: "server", desc: "node --test", save: true },
      ] },
    ].map((sec) => ({ label: sec.label, rows: sec.rows.map((r) => Object.assign({ act: pick }, r)) })))
  }

  function walkPanel(x) {
    const at = Math.min(+x.u("cp-wi", "0") || 0, HIST.length - 1)
    const oldest = at === HIST.length - 1
    return `
      <div class="cp-comp">
        <div class="cp-ch"><b>Earlier prompts</b><span class="ax-dim">${at + 1} of 212</span><span class="cp-fine cp-keyhint">${kbd("Up")} older · ${kbd("Down")} newer · ${kbd("Esc")} restores what you typed</span><button class="cp-ib" data-ui="cp-m=" aria-label="Restore what was typed">${I.x}</button></div>
        <div class="cp-sec">${HIST.map((p, i) => `<div class="cp-crow" data-active="${i === at}"><button class="cp-cmain" data-ui="cp-wi=${i}">${C.hist}<span class="cp-cl">${esc(p[0])}</span><span class="cp-cd">${esc(p[2])} · ${esc(p[1])}</span></button></div>`).join("")}</div>
        <p class="cp-cnote">${oldest ? "Oldest reached. Down walks back; past the newest, what you typed returns." : "Up again for an older one."}</p>
      </div>`
  }

  function recPanel(x) {
    return `
      <div class="cp-rec">
        <span class="cp-dot"></span><b>Recording screen</b><span class="ax-clock">${clock(42 + 3 * x.s.beat)}</span>
        <span class="cp-budget" title="Size budget"><span class="cp-bar"><i style="width:${16 + x.s.beat}%"></i></span><span class="ax-dim">${(4.1 + x.s.beat * 0.3).toFixed(1)} MB of 25 MB</span></span>
        <button class="cp-mini solid" data-ui="cp-v=review">${I.stop}Stop</button>
      </div>`
  }

  function attPanel(x) {
    const { h } = x
    const st = x.att.story.map((name, i) => `<span class="cp-fchip" data-st="ok" style="${h.vt("att-" + i, "morph")}">${I.clip}<span class="cp-fn">${esc(name)}</span><span class="cp-fs">24 KB</span></span>`)
    const ex = x.att.extra.map((a) => {
      if (a.k === "img" || a.k === "video") {
        const over = a.st === "up" ? `<span class="cp-upl"><span class="cp-ring" style="--p:${a.pct}%"></span><span>Uploading…</span></span>` : a.dur ? `<span class="cp-dur">${C.film}${a.dur}</span>` : ""
        return `<button class="cp-tile" data-st="${a.st}" data-k="${a.k}" ${a.st === "up" ? "disabled" : 'data-ui="cp-m=lightbox"'} title="${esc(a.n)} · ${a.size}">${over}<span class="cp-tn">${esc(a.n)}</span></button>`
      }
      if (a.st === "err") return `<span class="cp-fchip" data-st="err" title="Upload failed">${I.alert}<span class="cp-fn">${esc(a.n)}</span><span class="cp-fs">Upload failed</span><button class="cp-mini" data-ui="cp-att=2">${I.retry}Retry</button></span>`
      return `<span class="cp-fchip" data-st="ok">${a.link ? C.link : a.lib ? C.folder : I.clip}<span class="cp-fn">${esc(a.n)}</span><span class="cp-fs">${a.size}${a.link ? " · from a link" : a.lib ? " · library" : ""}</span></span>`
    })
    const n = st.length + ex.length
    const forecast = x.att.extra.some((a) => a.n === "trace.har")
      ? "Delivery: images go as image parts; trace.har is over the inline limit and goes as a file path."
      : "Delivery: everything here goes inline."
    return `
      <div class="cp-att">
        <div class="cp-ch"><b>${n} ${n === 1 ? "file" : "files"}</b><span class="ax-dim">${n > 2 ? "12.9 MB" : x.att.extra[0] ? x.att.extra[0].size : "24 KB"}</span><span class="cp-spacer"></span><button class="cp-mini" ${set({ "cp-att": "none", "cp-s": "" })}>Remove all</button></div>
        <div class="cp-tiles">${st.concat(ex).join("")}</div>
        <p class="cp-cnote">${forecast}</p>
      </div>`
  }

  function pastePanel(x) {
    const open = x.u("cp-pe")
    return `
      <div class="cp-att">
        <div class="cp-ch"><b>Pasted text</b><span class="ax-dim">long pastes park here and ride with the message</span></div>
        ${x.pastes.map((p) => `<div class="cp-paste"><span class="cp-pchip">${C.paste}<b>Pasted text #${p.n}</b><span class="ax-dim">${p.lines} lines · ${p.chars} chars</span><button class="cp-mini" data-ui="cp-pe=${open === String(p.n) ? "" : p.n}">${open === String(p.n) ? "Fold" : "Expand"}</button></span>${open === String(p.n) ? `<pre class="cp-pre">${esc(p.head.join("\n"))}</pre>` : ""}</div>`).join("")}
      </div>`
  }

  /* ── The queue, "Up next" ── */
  function upNext(x) {
    const { s, u, h } = x
    const rows = x.queue
    if (!rows.length || x.draft) return ""
    const open = u("cp-qf") === "open"
    const msgs = rows.filter((r) => r.kind === "msg")
    const picked = msgs.filter((r) => u("cp-qs-" + r.id) === "1")
    const idle = !s.turnActive
    const steerAt = u("cp-qst")
    let first = true
    const row = (r) => {
      if (r.kind === "setting") return `<div class="cp-qrow" data-k="setting"><span class="cp-qtag">Setting</span><span class="cp-qbody"><span class="cp-qt">${esc(r.text)}</span></span><span class="ax-dim cp-qwhen">Setting change, shown at the next step</span></div>`
      if (r.kind === "task") return `<div class="cp-qrow" data-k="task"><span class="cp-qtag">${I.bell}</span><span class="cp-qbody"><span class="cp-qt"><b>Background task finished</b> ${esc(r.text)}</span></span></div>`
      const label = first ? "Next" : "Queued"
      first = false
      const sel = u("cp-qs-" + r.id) === "1"
      const text = `<span class="cp-qt${open ? " open" : ""}" style="${h.vt("msg-" + r.id, "morph")}">${esc(r.text)}</span>`
      if (steerAt === r.id + ".now") return `<div class="cp-qrow" data-k="steered"><span class="cp-qtag">Steering</span><span class="cp-qbody">${text}</span><span class="cp-warn">${I.alert}Sent into the turn; it can't be taken back</span></div>`
      if (steerAt === r.id) return `<div class="cp-qrow" data-k="steering"><span class="cp-qtag">Steering in 5s</span><span class="cp-qbody">${text}</span><button class="cp-mini solid" data-ui="cp-qst=${r.id}.now">Steer now</button><button class="cp-mini" data-ui="cp-qst=" title="Keep it queued">Undo</button></div>`
      return `
        <div class="cp-qrow" data-k="msg" data-sel="${sel}">
          <span class="cp-grip" title="Drag to reorder">${C.grip}</span>
          <button class="cp-check" data-ui="cp-qs-${r.id}=${sel ? "" : "1"}" role="checkbox" aria-checked="${sel}" title="Select to send">${sel ? I.check : ""}</button>
          <span class="cp-qtag">${label}</span>
          <span class="cp-qbody">${text}${open && r.files ? `<span class="cp-qfiles">${r.files.map((n) => `<span class="cp-fchip" data-st="ok">${I.clip}<span class="cp-fn">${esc(n)}</span></span>`).join("")}</span>` : ""}</span>
          <span class="cp-qacts">
            ${s.turnActive ? `<button class="cp-mini" data-ui="cp-qst=${r.id}" title="Steer: send this into the running turn without stopping it">Steer</button>` : ""}
            <button class="cp-mini" ${idle ? 'data-act="cpsendnow"' : ""} title="${idle ? "Send this now" : "Stop the running turn and send this now"}">Send now</button>
            <button class="cp-ib" data-ui="cp-qe=${r.id}" title="Edit: back into the composer" aria-label="Edit">${C.pen}</button>
            <button class="cp-ib" data-ui="cp-qx=${r.id}" title="Remove from queue" aria-label="Remove from queue">${I.x}</button>
          </span>
        </div>`
    }
    return `
      <section class="cp-up" style="${h.vt("cp-up", "morph")}">
        <div class="cp-uh"><b>Up next</b><span class="ax-dim">${msgs.length}</span><span class="cp-spacer"></span>
          ${picked.length ? `<button class="cp-mini solid" ${idle ? 'data-act="cpsendnow"' : ""} title="Send selected">Send ${picked.length} selected</button>` : msgs.length > 1 ? `<button class="cp-mini" ${idle ? 'data-act="cpsendnow"' : ""} title="Send all">Send all</button>` : ""}
          <button class="cp-mini quiet" data-ui="cp-qf=${open ? "" : "open"}" title="${open ? "Fold every queued message" : "Open every queued message"}">${open ? "Fold all" : "Open all"}</button>
        </div>
        ${rows.map(row).join("")}
      </section>`
  }

  /* ── The staged settings: tiles, a cost line, and how they land ── */
  function stagedCard(x) {
    const { s, h } = x
    if (!s.staged || x.draft) return ""
    const ks = Object.keys(s.staged)
    const tiles = ks.map((k) => `<div class="cp-stile"><span class="ax-lab">${cap(k)}</span><span class="cp-sv"><s>${esc(x.cur(k))}</s>${I.next}<b>${esc(s.staged[k])}</b></span></div>`).join("")
    const restarts = ks.some((k) => COST[k] && COST[k][0])
    const lost = ks.some((k) => LOST[k])
    const costLine = `${restarts ? "Restarts the agent." : "No restart."} ${lost ? "The prompt cache starts over." : "The prompt cache is kept."}`
    const steer = ks.filter((k) => STEERABLE[k])
    let title = "Settings on next send"
    let note = "Applies on the next send. Apply now takes it now."
    let btn = `<button class="cp-mini solid" data-act="apply">Apply now</button>`
    if (s.turnActive && x.held) note = "Applies when the held turn continues. Apply now takes it now."
    else if (s.turnActive && steer.length) {
      title = "Steering in 8s"
      note = `Steering ${steer.map(cap).join(", ")} in 8s.${steer.length < ks.length ? " The rest applies on your next send." : ""}`
      btn = `<button class="cp-mini solid" data-act="apply">Steer now</button>`
    } else if (s.turnActive) {
      note = "Nothing here can be taken mid-turn. It applies on your next send."
      btn = ""
    }
    return `
      <section class="cp-staged" style="${h.vt("staged", "morph")}">
        <div class="cp-uh">${C.sliders}<b>${title}</b><span class="cp-spacer"></span>${btn}<button class="cp-mini quiet" data-act="cancel">Cancel</button></div>
        <div class="cp-stiles">${tiles}</div>
        <p class="cp-cnote">${note} <span class="cp-costline">${C.lock}${costLine}</span></p>
      </section>`
  }

  /* ── The voice call: a bar that replaces the card ── */
  function callBar(x) {
    const { s, h, v } = x
    const muted = x.voice === "call-muted"
    const writing = !!(s.live && s.live.writing)
    const label = muted ? "Muted" : s.turnActive ? (writing ? "Speaking" : "Waiting on the agent") : "Listening"
    const caption = s.turnActive && s.live && s.live.now ? `Agent: ${s.live.now}…` : "You: compact the closed turns, and prove the resume still works"
    return `
      <div class="cp-call" data-st="${muted ? "muted" : label === "Speaking" ? "speak" : "listen"}" style="${h.vt("composer")}">
        <span class="cp-wave" aria-hidden="true">${"<i></i>".repeat(7)}</span>
        <span class="cp-callmain"><b>${label}</b><span class="cp-caption">${esc(caption)}</span></span>
        <span class="ax-clock" title="Call length">${clock(24 + 13 * s.beat)}</span>
        <button class="cp-k" data-ui="cp-v=${muted ? "call" : "call-muted"}" title="${muted ? "Unmute microphone" : "Mute microphone"}">${I.mic}<span class="cp-lbl">${muted ? "Unmute" : "Mute"}</span></button>
        <button class="cp-k cp-end" data-ui="cp-v=" title="End voice call">${C.phone}<span class="cp-lbl">End call</span></button>
        ${v.foot ? `<span class="cp-callfoot">${v.foot(s, h)}</span>` : ""}
      </div>`
  }

  /* ── What floats over the card: a menu, a popover or a dialog ── */
  const pop = (x, name, kind, title, body, opts) => {
    const o = opts || {}
    return `<div class="cp-pop" data-kind="${kind}" style="${x.h.vt(name, "morph lift")}" role="${kind === "dialog" ? "dialog" : "menu"}">
      <div class="cp-ph">${o.back ? `<button class="cp-ib" ${o.back} aria-label="Back">${C.back}</button>` : ""}<b>${title}</b>${o.sub ? `<span class="ax-dim">${o.sub}</span>` : '<span class="cp-spacer"></span>'}<button class="cp-ib" ${o.close || 'data-ui="cp-m="'} aria-label="Close">${I.x}</button></div>
      ${body}
    </div>`
  }
  const item = (icon, label, act, extra) => `<button class="cp-mrow" ${act}>${icon}<span class="cp-ml">${label}</span>${extra || ""}</button>`

  function overlay(x) {
    const out = []
    const m = x.m
    const { u } = x
    if (m === "add") {
      const rows = []
      if (!x.conv) {
        rows.push(item(I.clip, "Attach files", set({ "cp-m": "", "cp-att": "1", "cp-s": "att" })))
        rows.push(item(C.folder, "From library", set({ "cp-m": "", "cp-att": "lib", "cp-s": "att" })))
        rows.push(`<span class="cp-coarse-only">${item(C.camera, "Take a photo", set({ "cp-m": "", "cp-att": "2", "cp-s": "att" }))}</span>`)
        rows.push('<i class="cp-sep"></i>')
      }
      rows.push(item(C.at, "Mention a file", 'data-ui="cp-m=mention"', kbd("@")))
      rows.push(item(C.slash, "Run a command", 'data-ui="cp-m=slash"', kbd("/")))
      if (!x.conv && x.project !== "none") rows.push(item(I.exec, "Run a project command", 'data-ui="cp-m=bang"', kbd("!")))
      rows.push(item(C.code, "Insert code block", set({ "cp-m": "", "cp-t": "code" })))
      rows.push(item(C.hist, "Earlier prompt", 'data-ui="cp-m=hist"', `${kbd("Up")}${I.next}`))
      if (!x.conv && !x.draft && !u("cp-g")) rows.push(item(C.target, "Set a goal", 'data-ui="cp-m=goal"'))
      if (x.box.has || x.att.story.length + x.att.extra.length) rows.push(`<i class="cp-sep"></i><span class="cp-danger">${item(C.trash, "Clear message", set({ "cp-m": "", "cp-t": "clear", "cp-att": "none" }))}</span>`)
      out.push(pop(x, "cp-m-add", "menu", "Add to the message", `<div class="cp-list">${rows.join("")}</div>`))
    } else if (m === "hist" || m === "hist-empty") {
      const q = u("cp-hq")
      const next = q === "" ? "journal" : q === "journal" ? "xyzzy" : ""
      const list = m === "hist-empty" ? [] : HIST.map((p, i) => [p, i]).filter(([p]) => !q || p[0].toLowerCase().includes(q))
      const body = m === "hist-empty"
        ? `<p class="cp-empty">Nothing sent yet.</p>`
        : `<button class="cp-search" data-ui="cp-hq=${next}" title="Search prompts">${I.searchIc}<span class="${q ? "" : "ax-dim"}">${q ? esc(q) : "Search your prompts"}</span></button>
           <div class="cp-list">${list.length ? list.map(([p, i]) => `<button class="cp-hrow" ${set({ "cp-m": "", "cp-t": "hist", "cp-hp": String(i) })}><span class="cp-ht">${esc(p[0])}</span><span class="ax-dim">${esc(p[2])} · ${esc(p[1])}</span></button>`).join("") : `<p class="cp-empty">No prompt matches that.</p>`}</div>
           <p class="cp-cnote">${list.length} shown of 212</p>
           <div class="cp-list"><i class="cp-sep"></i>${item(C.hist, "Walk them with the Up key", 'data-ui="cp-m=walk"', kbd("Up"))}<span class="cp-danger">${item(C.trash, "Clear history…", 'data-ui="cp-m=hist-clear"')}</span></div>`
      out.push(pop(x, "cp-m-hist", "menu", "Earlier prompt", body, { back: 'data-ui="cp-m=add"' }))
    } else if (m === "hist-clear") {
      out.push(pop(x, "cp-m-dlg", "dialog", "Clear prompt history?", `<p class="cp-dtext">This forgets all 212 prompts on every device. It cannot be undone.</p><div class="cp-dacts"><span class="cp-spacer"></span><button class="cp-mini" data-ui="cp-m=hist">Cancel</button><button class="cp-mini danger" data-ui="cp-m=hist-empty">Clear history</button></div>`))
    } else if (m === "goal" || m === "goal-replace") {
      out.push(pop(x, "cp-m-dlg", "dialog", m === "goal" ? "Set a goal" : "Replace goal", `
        <p class="cp-dtext">What should the agent keep working toward?</p>
        <div class="cp-field" aria-label="Goal objective"><span>${esc(GOAL)}</span><i class="ax-caret"></i></div>
        <div class="cp-dacts"><span class="ax-dim cp-count">${GOAL.length} / 4000 · ${kbd("Cmd")}${kbd("Enter")}</span><span class="cp-spacer"></span><button class="cp-mini" data-ui="cp-m=">Cancel</button><button class="cp-mini solid" ${set({ "cp-m": "", "cp-g": "active" })}>${m === "goal" ? "Set goal" : "Replace"}</button></div>`))
    } else if (m === "save-cmd") {
      out.push(pop(x, "cp-m-dlg", "dialog", "Save as project command", `
        <p class="cp-dtext">Offered first under <code>!</code> and in the project's Run menu.</p>
        <span class="cp-flabel">Name</span><div class="cp-field"><span class="ax-dim">Run the journal tests</span><i class="ax-caret"></i></div>
        <span class="cp-flabel">Command</span><div class="cp-field mono"><span>pnpm test:session-journal</span></div>
        <div class="cp-dacts"><span class="cp-spacer"></span><button class="cp-mini" data-ui="cp-m=bang">Cancel</button><button class="cp-mini solid" data-ui="cp-m=">${C.bookmark}Save command</button></div>`))
    } else if (m === "voice") {
      const vm = x.vm
      const opt = (id, icon, label, desc, off) => `<button class="cp-opt" role="menuitemradio" aria-checked="${vm === id}" ${off ? "disabled" : `data-ui="cp-vm=${id}"`}>${vm === id ? I.check : "<i></i>"}${icon}<span class="cp-ol"><b>${label}</b><em>${off ? "Not available here" : desc}</em></span></button>`
      let extra = ""
      if (vm === "note") {
        const de = u("cp-de", "auto")
        extra = `<span class="ax-lab">Dictation</span><div class="cp-seg">${[["auto", "Transcription model"], ["browser", "Browser speech"]].map(([id, l]) => `<button aria-pressed="${de === id}" data-ui="cp-de=${id}">${l}</button>`).join("")}</div>`
      }
      if (vm === "screen") {
        const q = u("cp-sq", "standard")
        const fps = u("cp-fps", "30")
        const au = u("cp-au", "on") === "on"
        extra = `
          <span class="ax-lab">Recording quality</span><div class="cp-seg">${[["high", "High", "2 min"], ["standard", "Standard", "6 min"], ["low", "Low", "15 min"]].map(([id, l, fit]) => `<button aria-pressed="${q === id}" data-ui="cp-sq=${id}">${l}<em>Fits ${fit}</em></button>`).join("")}</div>
          <span class="ax-lab">Frame rate</span><div class="cp-seg">${["30", "15"].map((id) => `<button aria-pressed="${fps === id}" data-ui="cp-fps=${id}">${id} fps</button>`).join("")}</div>
          <button class="cp-opt" role="menuitemcheckbox" aria-checked="${au}" data-ui="cp-au=${au ? "off" : "on"}"><span class="cp-sw"></span><span class="cp-ol"><b>Record audio</b><em>Tab or system sound, where the browser offers it</em></span></button>`
      }
      out.push(pop(x, "cp-m-voice", "menu", "Voice", `<div class="cp-list">${opt("note", I.mic, "Voice note", "Dictate into the message")}${opt("call", C.phone, "Voice call", "Talk to the agent, hands free", x.draft)}${opt("screen", C.screen, "Screen recording", "Record the screen, attach it as a video")}</div>${extra ? `<div class="cp-subset">${extra}</div>` : ""}`))
    } else if (m === "lightbox" || m === "imgedit") {
      const tool = u("cp-ie", "crop")
      const body = m === "lightbox"
        ? `<div class="cp-shot"><span>cursor-diagram.png · 1280 x 720</span></div><div class="cp-dacts"><span class="cp-spacer"></span><button class="cp-mini" data-ui="cp-m=imgedit">${C.pen}Crop, rotate, mark up</button></div>`
        : `<div class="cp-seg">${[["crop", C.crop, "Crop"], ["rotate", I.retry, "Rotate"], ["pen", C.pen, "Mark up"]].map(([id, icon, l]) => `<button aria-pressed="${tool === id}" data-ui="cp-ie=${id}">${icon}${l}</button>`).join("")}</div><div class="cp-shot" data-tool="${tool}"><span>cursor-diagram.png</span></div><div class="cp-dacts"><span class="cp-spacer"></span><button class="cp-mini" data-ui="cp-m=lightbox">Cancel</button><button class="cp-mini solid" data-ui="cp-m=">Done</button></div>`
      out.push(pop(x, "cp-m-dlg", "dialog", m === "lightbox" ? "cursor-diagram.png" : "Edit image", body))
    } else if (m === "proj" && x.draft) {
      const q = u("cp-pq")
      const cur = x.project
      const rows = PROJECTS.map(([server, list]) => {
        const hit = list.filter((p) => !q || p.includes(q))
        return hit.length ? `<span class="ax-lab">${server}</span>${hit.map((p) => `<button class="cp-opt" role="menuitemradio" aria-checked="${cur === p}" ${set({ "cp-proj": p, "cp-m": "" })}>${cur === p ? I.check : "<i></i>"}<span class="cp-ol"><b>${p}</b></span></button>`).join("")}` : ""
      }).join("")
      out.push(pop(x, "cp-m-proj", "menu", "Project", `
        <button class="cp-search" data-ui="cp-pq=${q ? "" : "evals"}">${I.searchIc}<span class="${q ? "" : "ax-dim"}">${q ? esc(q) : "Search projects"}</span></button>
        <div class="cp-list">${rows || `<p class="cp-empty">No match</p>`}<i class="cp-sep"></i><button class="cp-opt" role="menuitemradio" aria-checked="${cur === "none"}" ${set({ "cp-proj": "none", "cp-m": "" })}>${cur === "none" ? I.check : "<i></i>"}<span class="cp-ol"><b>No project</b></span></button>${item(I.plus, "New project…", 'data-ui="cp-m="')}</div>`, { sub: kbd("Alt+P") }))
    } else if (m === "more") {
      const rows = x.readings.filter((r) => !(r.panel && x.open === r.panel)).map((r) => item(r.icon, esc(r.title), `data-ui="cp-m=pop-${r.id}"`, `<span class="cp-mv">${esc(r.label)}</span>`)).join("")
      out.push(pop(x, "cp-m-more", "menu", "Thread readings", `<div class="cp-list">${rows}<i class="cp-sep"></i>${item(I.open, "Open in inspector", set({ panel: "details", "cp-m": "" }))}</div>`))
    } else if (m.indexOf("pop-") === 0) {
      const r = x.readings.find((y) => "pop-" + y.id === m)
      if (r && !(r.panel && x.open === r.panel)) out.push(popover(x, r))
    }
    const rv = x.voice
    if (rv === "review" || rv === "review-edit" || rv === "editing") out.push(review(x))
    return out.join("")
  }

  function review(x) {
    const v = x.voice
    const dirty = v === "review-edit"
    const body = v === "editing"
      ? `<div class="cp-shot" data-tool="video"><span>Applying the edit…</span></div><div class="cp-meterline"><span class="cp-bar"><i style="width:46%"></i></span><span class="ax-dim">Editing re-records the clip, so it takes as long as the part you keep.</span></div><div class="cp-dacts"><span class="cp-spacer"></span><button class="cp-mini" data-ui="cp-v=review-edit">Cancel</button></div>`
      : `<div class="cp-shot" data-tool="video"><span>${C.film}screen-recording.webm · 0:42</span></div>
         <span class="cp-flabel">Trim</span>
         <button class="cp-trim" data-ui="cp-v=review-edit" aria-label="Trim range"><span class="cp-trimsel" data-on="${dirty}"></span></button>
         <button class="cp-opt" role="menuitemcheckbox" aria-checked="${dirty}" data-ui="cp-v=${dirty ? "review" : "review-edit"}"><span class="cp-sw"></span><span class="cp-ol"><b>Mute audio</b><em>Drop the sound from the clip</em></span></button>
         <div class="cp-dacts">
           <button class="cp-mini quiet" data-ui="cp-v=">Discard</button>
           <button class="cp-mini" data-ui="cp-v=rec">Record again</button>
           <span class="cp-spacer"></span>
           ${dirty ? `<button class="cp-mini" data-ui="cp-v=editing">Apply edit</button><button class="cp-mini solid" disabled title="Apply edit first">Attach</button>` : `<button class="cp-mini solid" ${set({ "cp-v": "", "cp-att": "rec", "cp-s": "att" })}>Attach</button>`}
         </div>`
    return pop(x, "cp-dlg-review", "dialog", "Review screen recording", body, { close: 'data-ui="cp-v="' })
  }

  /* A reading's popover: one that also opens a panel offers it and carries a
     name of its own; one that does not shares the reading's name. */
  function popover(x, r) {
    const { s } = x
    const name = r.panel ? "cp-pop-" + r.id : "cp-r-" + r.id
    const kv = (rows) => `<div class="cp-kv">${rows.map(([k, val]) => `<span>${k}</span><b>${val}</b>`).join("")}</div>`
    let title = r.title
    let body = ""
    if (r.id === "goal") {
      title = `Goal · ${r.st}`
      const acts = r.st === "Paused" ? [["Resume", 'data-ui="cp-g=active"']] : r.st === "Complete" ? [] : [["Pause", 'data-ui="cp-g=paused"']]
      acts.push(["Replace", 'data-ui="cp-m=goal-replace"'], ["Clear", set({ "cp-g": "", "cp-m": "" })])
      body = `<p class="cp-dtext">${esc(GOAL)}</p>${kv([["Last check", s.beat >= 12 ? "the resume e2e passes" : "the resume test still fails at seq 412"], ["Iterations", String(1 + Math.floor(s.beat / 3))], ["Tokens / budget", `${12 + s.beat * 31}k / 500k`], ["Time", clock(40 + 18 * s.beat)]])}<div class="cp-dacts">${acts.map(([l, a]) => `<button class="cp-mini" ${a}>${l}</button>`).join("")}</div>`
    } else if (r.id === "todo") {
      body = `<div class="cp-list">${r.plan.map((td) => `<div class="cp-todo" data-done="${td.done}" data-active="${td.active}"><span class="cp-box2">${td.done ? I.check : ""}</span><span>${esc(td.text)}</span></div>`).join("")}</div>`
    } else if (r.id === "agents") {
      const live = s.agents.filter((a) => a.state === "running")
      const steps = s.run ? s.run.live : []
      const rows = live.map((a) => `<div class="cp-arow">${x.h.mark("running")}<span class="cp-grow"><b>${esc(a.title)}</b><span class="ax-dim">${esc(a.now || a.kind)}</span></span><span class="ax-clock">${a.clock}</span></div>`)
        .concat(steps.map((st) => `<div class="cp-arow">${x.h.mark(st.state)}<span class="cp-grow"><b>${esc(s.run.name)}</b><span class="ax-dim">${esc(st.name)}</span></span><span class="ax-clock">${st.clock}</span></div>`))
      body = `<div class="cp-list">${rows.length ? rows.join("") : `<p class="cp-empty">Nothing running. ${s.agents.length} handed off in this thread.</p>`}</div><div class="cp-dacts"><span class="cp-spacer"></span><button class="cp-mini" ${set({ panel: "agents", "cp-m": "" })}>${I.users}Open agents panel</button></div>`
      title = rows.length ? `${rows.length} agents running` : "Agents"
    } else if (r.id === "changes") {
      const add = s.changes.reduce((n, c) => n + c.add, 0)
      const del = s.changes.reduce((n, c) => n + c.del, 0)
      const st = (c) => (c.del === 0 && c.add > 40 ? "A" : "M")
      body = `<div class="cp-list">${s.changes.length ? s.changes.map((c) => `<div class="cp-frow"><span class="cp-am" data-a="${st(c)}">${st(c)}</span><span class="cp-grow cp-mono">${esc(c.file)}</span><span class="cp-add">+${c.add}</span><span class="cp-del">-${c.del}</span></div>`).join("") : `<p class="cp-empty">Writing the first edit…</p>`}</div><div class="cp-dacts"><span class="ax-dim">+${add} -${del} in the last writing turn</span><span class="cp-spacer"></span><button class="cp-mini" ${set({ panel: "changes", "cp-m": "" })}>${I.open}Open in inspector</button></div>`
      title = `${s.changes.length} ${s.changes.length === 1 ? "file" : "files"} changed`
    } else if (r.id === "repo") {
      body = `<div class="cp-list">
        <div class="cp-rrow" data-here="true">${I.branch}<span class="cp-grow"><b>daedalus-harness</b><span class="ax-dim">main · this thread</span></span><span class="cp-add">3 uncommitted</span></div>
        <div class="cp-rrow">${C.tree}<span class="cp-grow"><b>daedalus-harness</b><span class="ax-dim">compact-journal · worktree</span></span><span class="cp-add">+2</span></div>
        <div class="cp-rrow">${I.branch}<span class="cp-grow"><b>acp-sdk</b><span class="ax-dim">detached at 4f2a91c</span></span><span class="ax-dim">clean</span></div>
      </div><div class="cp-dacts"><span class="cp-spacer"></span><button class="cp-mini" data-ui="cp-m=">${I.branch}Open Source Control</button></div>`
      title = "Branches"
    } else if (r.id === "peak") {
      const pk = r.pk
      const cells = Array.from({ length: 24 }, (_, i) => {
        const hr = (pk.hour + i) % 24
        return `<i data-peak="${hr === 14 || hr === 15}"${i === 0 ? ' data-now="true"' : ""} title="${String(hr).padStart(2, "0")}:00"></i>`
      }).join("")
      body = `${kv([[pk.peak ? "Peak ends" : "Peak starts", pk.next], ["Per Mtok now", pk.peak ? "$2.50 in · $10.00 out" : "$1.25 in · $5.00 out (listed)"]])}
        <span class="ax-lab">Next 24 hours</span><div class="cp-day">${cells}</div><div class="cp-dayl"><span>${pk.now}</span><span>+12h</span><span>+24h</span></div>
        ${kv([["Windows", "weekdays 12:00-14:00 UTC, price x2"], ["Your clock", `${pk.now} · GMT+2`], ["Schedule zone", "UTC"]])}`
      title = `${pk.phase} · ${pk.face}`
    } else if (r.id === "details") {
      const cx = r.cx
      const subs = s.agents.map((a) => [esc(a.title), `${esc(a.tokens)} tokens`])
      body = `
        <div class="cp-meterline"><span class="ax-lab">Context window</span><span class="cp-bar" data-warn="${cx.warn}"><i style="width:${cx.pct}%"></i></span><span class="ax-dim">${cx.none ? "Not reported" : `${cx.est ? "~" : ""}${Math.round(cx.tokens / 1000)}k of ${cx.win / 1000}k · ${cx.pct}%${cx.est ? " · Size estimated" : ""}`}</span></div>
        ${cx.warn ? `<p class="cp-warn">${I.alert}Nearly full. Compact or start a new thread before the window runs out.</p>` : ""}
        ${kv([["Billed", `${(8.4 * Math.max(1, s.calls)).toFixed(1)}k in · ${(0.6 * s.calls).toFixed(1)}k out`], ["Cache hit", s.calls ? "71%" : "-"], ["Cost", `$${(0.07 * s.calls).toFixed(2)}`], ["Speed", s.calls ? "84 tok/s · first token 1.2s" : "-"], ["Between requests", s.calls ? "in tools 41s · retry backoff 0s" : "-"], ["Plan", "38% of the 5-hour window"]].concat(subs))}
        <div class="cp-dacts"><button class="cp-mini" ${set({ panel: "trace", "cp-m": "" })}>${I.activity}Open Trace panel</button><span class="cp-spacer"></span><button class="cp-mini" ${set({ panel: "details", "cp-m": "" })}>${I.open}Open in panel</button></div>`
      title = "Context window"
    }
    return pop(x, name, "pop", esc(title), body)
  }

  /* ── The settings menu: the pill it opened from, grown ── */
  const SUBS = { agent: "Agent", profile: "Profile", model: "Model", effort: "Effort", mode: "Mode", sandbox: "Sandbox", mcp: "MCP servers", tools: "Tools", persona: "Persona", ask: "Ask agents", helpers: "Helper models", session: "Session settings", asking: "Agent options" }
  function cfgMenu(x) {
    const sub = SUBS[x.u("cp-c")] ? x.u("cp-c") : ""
    const cost = sub && COST[sub] && x.idleStarted ? `<p class="cp-costline">${COST[sub][0] ? I.retry : C.lock}${COST[sub][1]}</p>` : ""
    return pop(x, "cfg", "menu", sub ? SUBS[sub] : x.draft ? "Start this thread with" : "Thread settings", cost + (sub ? cfgSub(x, sub) : cfgRoot(x)), {
      back: sub ? 'data-ui="cp-c="' : "", close: set({ cfg: "", "cp-c": "" }), sub: sub ? "" : x.draft ? "remembered for this draft" : "a pick is staged, then applied",
    })
  }

  function cfgRoot(x) {
    const { s, u } = x
    const row = (key, icon, label, value, costKey) => {
      const staged = s.staged && s.staged[key] !== undefined
      const restart = x.idleStarted && costKey && COST[costKey] && COST[costKey][0]
      return `<button class="cp-mrow" data-ui="cp-c=${key}">${icon}<span class="cp-ml">${label}</span><span class="cp-mv">${esc(value)}${staged ? " <em>staged</em>" : ""}</span>${restart ? `<span class="cp-cost" title="${esc(COST[costKey][1])}">${I.retry}</span>` : ""}${I.next}</button>`
    }
    const recent = [["fable-5-fast", "low", "Default"], ["opus-lite", "medium", "Work"], ["fable-5", "high", "Default"]]
      .map(([mo, ef, pr]) => `<button class="cp-mrow" data-act="cpsetup:model=${mo},effort=${ef},profile=${pr}">${C.hist}<span class="cp-ml">${mo} · ${ef}</span><span class="cp-mv">${pr}</span></button>`).join("")
    const on = (list, pfx) => list.filter(([id, , d]) => u(pfx + id, d ? "on" : "off") === "on").length
    const ui = u("cp-ug-layout", "on") === "on" ? `${on(UIG, "cp-ug-")} of ${UIG.length}` : "Off"
    return `<div class="cp-list">
      <span class="ax-lab">Recent${x.draft ? "" : " · this agent"} ${kbd("Alt+Shift+M")}</span>${recent}
      <i class="cp-sep"></i>
      ${x.draft ? row("agent", C.hat, "Agent", x.cur("agent")) : ""}
      ${row("profile", C.server, "Profile", x.picked("profile"), "profile")}
      ${row("model", I.cpu, "Model", x.picked("model"), "model")}
      ${row("effort", C.sliders, "Effort", x.picked("effort"), "effort")}
      <span class="ax-lab">Agent options</span>
      ${row("mode", I.shield, "Mode", x.picked("mode"), "mode")}
      ${row("sandbox", C.lock, "Sandbox", x.picked("sandbox"), "sandbox")}
      ${x.draft ? `<button class="cp-mrow" data-ui="cp-c=asking">${I.retry}<span class="cp-ml">Refresh options</span></button>` : ""}
      <span class="ax-lab">Tools</span>
      ${row("mcp", C.server, "MCP servers", `${MCP.filter((mc) => u("cp-mcp-" + mc.id, mc.on ? "on" : "off") === "on").length} of ${MCP.length}`, "mcp")}
      ${row("tools", C.book, "Skills and slash commands", `${on(SKILLS, "cp-tl-")} skills · ${on(COMMANDS, "cp-tl-")} commands`, "tools")}
      <i class="cp-sep"></i>
      ${row("persona", I.spark, "Persona", x.picked("persona"), "persona")}
      ${row("ask", I.users, "Ask agents", `Codex: ${u("cp-ask-codex", "Ask me")}`, "")}
      ${row("helpers", C.wand, "Helper models", u("cp-hm") === "rm" ? "2 roles" : u("cp-hm") === "add" ? "4 roles" : "3 roles", "helpers")}
      ${row("session", I.gear, "Session settings", `UI ${ui}`, "session")}
    </div>`
  }

  function cfgSub(x, sub) {
    const { u } = x
    const pickAct = (k, val) => (x.draft ? `data-act="cpdraftpick:${k}=${val}"` : x.cur(k) === val ? `data-act="cpunpick:${k}"` : `data-act="pick:${k}=${val}"`)
    const radio = (k, val, label, detail, badge) => {
      const on = x.picked(k) === val
      return `<button class="cp-opt" role="menuitemradio" aria-checked="${on}" ${pickAct(k, val)}>${on ? I.check : "<i></i>"}<span class="cp-ol"><b>${esc(label || val)}${badge ? ` <span class="cp-badge">${badge}</span>` : ""}</b>${detail ? `<em>${esc(detail)}</em>` : ""}</span>${x.cur(k) === val && !x.draft ? '<em class="cp-curr">current</em>' : ""}</button>`
    }
    const toggle = (key, label, def, detail, locked) => {
      const on = locked ? true : u(key, def ? "on" : "off") === "on"
      return `<button class="cp-opt" role="menuitemcheckbox" aria-checked="${on}" ${locked ? "disabled" : `data-ui="${key}=${on ? "off" : "on"}"`}><span class="cp-sw"></span><span class="cp-ol"><b>${esc(label)}</b>${detail ? `<em>${esc(detail)}</em>` : ""}</span>${locked ? C.lock : ""}</button>`
    }
    const later = x.draft ? "" : `<p class="cp-cnote">Applies on the next send.</p>`
    switch (sub) {
      case "agent":
        return `<div class="cp-list">${radio("agent", "Daedalus Agent", "", "The harness's own runtime")}${radio("agent", "Claude Code", "", "claude-agent-acp 0.104.0")}<button class="cp-opt" disabled><i></i><span class="cp-ol"><b>Codex</b><em>Not installed</em></span></button></div>`
      case "profile":
        return `<div class="cp-list">${radio("profile", "Default", "", "Daedalus gateway")}${radio("profile", "Work", "", "OpenRouter · 14 models")}${item(I.plus, "New profile…", 'data-ui="cp-c="')}</div>`
      case "model": {
        const q = u("cp-ms")
        const next = q === "" ? "fast" : q === "fast" ? "zz" : ""
        const list = MODELS.filter((mo) => !q || mo.id.includes(q))
        return `<button class="cp-search" data-ui="cp-ms=${next}">${I.searchIc}<span class="${q ? "" : "ax-dim"}">${q || "Search models"}</span></button>
          <div class="cp-list">${q ? "" : `<span class="ax-lab">Profile default · fable-5</span>`}${list.length ? list.map((mo) => radio("model", mo.id, "", mo.detail, mo.rec ? "Recommended" : "")).join("") : `<p class="cp-empty">No match</p>`}${item(I.plus, "Add model…", 'data-ui="cp-c="')}</div>`
      }
      case "effort":
        return `<div class="cp-list"><span class="ax-lab">Default effort · medium</span>${["low", "medium", "high"].map((e) => radio("effort", e, "", { low: "Fastest, least thinking", medium: "Balanced", high: "Most thinking, slowest" }[e])).join("")}</div>`
      case "mode":
        return `<div class="cp-list">${Object.entries(MODES).map(([mo, d]) => radio("mode", mo, "", d)).join("")}</div>`
      case "sandbox":
        return `<div class="cp-list">${[["read-only", "Reads only"], ["workspace-write", "Writes inside the project"], ["full-access", "No sandbox"]].map(([id, d]) => radio("sandbox", id, "", d)).join("")}</div>`
      case "asking":
        return `<div class="cp-list"><p class="cp-cnote shimmer">Asking Daedalus Agent what it supports</p>${x.h.skel("rows", 3)}</div>`
      case "mcp": {
        const pending = MCP.some((mc) => u("cp-mcp-" + mc.id) !== "" && (u("cp-mcp-" + mc.id) === "on") !== mc.on)
        const reset = MCP.reduce((o, mc) => Object.assign(o, { ["cp-mcp-" + mc.id]: "" }), {})
        const clear = MCP.filter((mc) => !mc.locked).reduce((o, mc) => Object.assign(o, { ["cp-mcp-" + mc.id]: "off" }), {})
        return `<div class="cp-list">${MCP.map((mc) => toggle("cp-mcp-" + mc.id, mc.name, mc.on, mc.locked || mc.status, !!mc.locked)).join("")}<i class="cp-sep"></i>
          ${pending && !x.draft ? item(I.x, "Cancel pending tool changes", set(reset)) : ""}
          ${item(C.trash, "Clear this thread's servers", set(clear))}
          ${item(I.gear, "Manage servers…", 'data-ui="cp-c="')}</div>${pending ? later : ""}`
      }
      case "tools":
        return `<div class="cp-list"><span class="ax-lab">Skills</span>${SKILLS.map(([id, l, d]) => toggle("cp-tl-" + id, l, d)).join("")}<span class="ax-lab">Slash commands</span>${COMMANDS.map(([id, l, d]) => toggle("cp-tl-" + id, l, d)).join("")}</div>${later}`
      case "persona":
        return `<div class="cp-list">${[["None", "No persona"], ["Refactorer", "Behaviour-preserving changes, with proof"], ["Reviewer", "Reads and critiques"], ["Writer", "Docs and prose"]].map(([p, d]) => radio("persona", p, "", d)).join("")}</div>`
      case "ask": {
        const row = (id, name, opts) => `<span class="ax-lab">${name}</span><div class="cp-seg">${opts.map((o) => `<button aria-pressed="${u("cp-ask-" + id, "Ask me") === o}" data-ui="cp-ask-${id}=${o}">${o}</button>`).join("")}</div>`
        return `<div class="cp-subset">${row("codex", "Codex", ["Ask me", "Default · gpt-5.1"])}${row("claude", "Claude Code", ["Ask me", "Work · sonnet"])}</div>`
      }
      case "helpers": {
        const hm = u("cp-hm")
        const roles = [["Title", "Session model"], ["Suggestions", "fable-5-fast", true], ["Decision", "Session model"]].filter((r) => !(hm === "rm" && r[0] === "Suggestions"))
        if (hm === "add") roles.push(["Enhance", "fable-5-fast", true])
        return `<div class="cp-list">${roles.map(([role, mo, rm]) => `<div class="cp-hrole"><span class="cp-ml">${role}</span><span class="cp-mv">${mo}</span>${rm ? `<button class="cp-mini quiet" data-ui="cp-hm=${role === "Enhance" ? "" : "rm"}">Remove</button>` : ""}</div>`).join("")}<i class="cp-sep"></i>${hm === "add" ? `<p class="cp-empty">Every role is assigned</p>` : item(I.plus, "Add helper model", 'data-ui="cp-hm=add"')}</div>`
      }
      case "session": {
        const master = u("cp-ug-layout", "on") === "on"
        return `<div class="cp-list"><span class="ax-lab">Suggestions</span>${SUGGEST.map(([id, l, d]) => toggle("cp-sg-" + id, l, d)).join("")}
          <span class="ax-lab">Draw answers as UI · ${master ? `${UIG.filter(([id, , d]) => u("cp-ug-" + id, d ? "on" : "off") === "on").length} of ${UIG.length}` : "Off"}</span>
          ${UIG.map(([id, l, d]) => (id === "layout" || master ? toggle("cp-ug-" + id, l, d, id === "layout" ? "Turns the whole lane on or off" : "") : `<button class="cp-opt" disabled><span class="cp-sw"></span><span class="cp-ol"><b>${l}</b></span></button>`)).join("")}</div>`
      }
      default:
        return ""
    }
  }

  /* ── The dock ── */
  function dock(s, v, h) {
    const x = ctx(s, v, h)
    return `
    <div class="dock"><div class="composer cp" data-conv="${x.conv}">
      ${s.banner ? h.banner(s) : ""}
      ${x.sheet ? h.panel(s) : ""}
      ${x.cfg ? cfgMenu(x) : ""}
      ${overlay(x)}
      ${v.above ? v.above(s, h) : ""}
      ${upNext(x)}
      ${stagedCard(x)}
      ${x.inCall ? "" : strip(x)}
      ${x.inCall ? callBar(x) : card(x)}
    </div></div>`
  }

  TH.story.dock = dock
  TH.story.keep.push("cp-vm", "cp-v", "cp-g", "cp-de", "cp-sq", "cp-fps", "cp-au", "cp-x", "cp-wt", "cp-ps", "cp-proj", "cp-so")
  TH.story.toggles.push(
    { id: "cpbox", key: "b", icon: I.clip, label: "Box", values: ["long", "loaded"], title: "What is in the composer: a long prompt with a completion at the caret, or a box loaded with attachments, pastes and inline chips" },
    { id: "cpkind", key: "u", icon: C.sliders, label: "Composer", values: ["steer first", "conversation"], title: "How the composer sends: steer first (a plain send steers, the chord queues), or a helper conversation with no queue, steer, attachments or project commands" },
  )
  const A = TH.story.actions
  /* Several ui keys in one click: an opener closes what it replaces. */
  A.cpui = (S, _, arg) => String(arg || "").split(";").forEach((p) => {
    const at = p.indexOf("=")
    if (at > 0) S.ui[p.slice(0, at)] = p.slice(at + 1)
  })
  A.cpunpick = (S, _, k) => {
    if (!S.flags.staged || S.flags.staged[k] === undefined) return
    const staged = Object.assign({}, S.flags.staged)
    delete staged[k]
    S.flags.staged = staged
  }
  /* A draft has nothing to stage: a pick is simply what it starts with. */
  A.cpdraftpick = (S, _, arg) => {
    const at = String(arg).indexOf("=")
    if (at > 0) S.flags.config = Object.assign({}, S.flags.config, { [arg.slice(0, at)]: arg.slice(at + 1) })
  }
  /* A Recent row switches profile, model and effort in one click: staged on a
     started thread, taken outright on a draft. */
  A.cpsetup = (S, _, arg) => {
    const pairs = String(arg || "").split(",").map((p) => p.split("=")).filter((p) => p.length === 2)
    if (TH.story.state(S).draft) {
      S.flags.config = Object.assign({}, S.flags.config, Object.fromEntries(pairs))
      return
    }
    const live = Object.assign({}, D.CONFIG, DEF, S.flags.config)
    const staged = Object.assign({}, S.flags.staged)
    pairs.forEach(([k, val]) => {
      if (live[k] === val) delete staged[k]
      else staged[k] = val
    })
    S.flags.staged = staged
  }
  /* Send now on a waiting queue: the queued message becomes the next turn. */
  A.cpsendnow = (S, setBeat) => S.beat >= D.TURN_ENDS && S.beat < D.NEXT_TURN && setBeat(D.NEXT_TURN)
  /* Apply on an idle thread costs a respawn, and the empty box says so. */
  const apply = A.apply
  A.apply = (S, setBeat, arg) => {
    const active = (S.beat >= 1 && S.beat < D.TURN_ENDS) || S.beat === D.NEXT_TURN
    apply(S, setBeat, arg)
    if (!active) S.ui["cp-ap"] = "1"
  }
})()
